"""Derive legacy-compatible material archives from Lumina Box captures.
从 Lumina Box 采集派生旧版兼容耗材档案。
"""

from __future__ import annotations

import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import Any, Mapping, Sequence
from uuid import uuid4

import numpy as np

from core.backed_gradient_material import BackedGradientReference
from core.backed_gradient_store import THICKNESSES_MM
from core.errors import CoreProcessingError, CoreValidationError
from core.km_xyz import km_relative_xyz_to_linear_srgb
from core.single_stage.material_calibration import _fit_component as _fit_legacy_channel
from core.single_stage.material_calibration import _linear_to_srgb_uint8

COMPAT_SOURCE_KIND = "lumina_box_xyz_derived"
COMPAT_NAME_SUFFIX = "（Box 兼容）"
_MISSING = "Compatibility readings are incomplete"
_BASE_UNAVAILABLE = "Compatibility base readings are unavailable"
_WRITE_LOCK = RLock()


def _xyz_percent(raw: Any) -> np.ndarray:
    try:
        values = np.asarray(raw, dtype=np.float64)
    except (TypeError, ValueError) as error:
        raise CoreValidationError("A reading needs finite nonnegative XYZ values") from error
    if values.shape != (3,) or not np.isfinite(values).all() or np.any(values < 0):
        raise CoreValidationError("A reading needs finite nonnegative XYZ values")
    return values


def _document_bare(document: Mapping[str, Any]) -> np.ndarray | None:
    snapshot = document.get("snapshot")
    candidates: list[Any] = []
    if isinstance(snapshot, Mapping):
        candidates.append(snapshot.get("bare_xyz"))
    candidates.append(document.get("bare_xyz"))
    for candidate in candidates:
        if candidate is not None:
            try:
                return _xyz_percent(candidate)
            except CoreValidationError:
                return None
    return None


def _reference_anchors(snapshot: Mapping[str, Any]) -> dict[str, np.ndarray] | None:
    reference = snapshot.get("reference")
    if not isinstance(reference, Mapping) or not reference.get("anchors"):
        return None
    try:
        anchors = BackedGradientReference.from_dict(reference).anchors
        return {role: np.asarray(anchors[role], dtype=np.float64) for role in ("W", "K")}
    except CoreValidationError:
        return None


def _workflow(snapshot: Mapping[str, Any]) -> Mapping[str, Any]:
    export = snapshot.get("capture_export")
    if isinstance(export, Mapping):
        dataset = export.get("dataset")
        if isinstance(dataset, Mapping):
            workflow = dataset.get("workflow")
            if isinstance(workflow, Mapping):
                return workflow
    return {}


def _validate_anchors(anchors: Mapping[str, np.ndarray]) -> dict[str, np.ndarray]:
    try:
        white = _xyz_percent(anchors["W"])
        black = _xyz_percent(anchors["K"])
    except (KeyError, CoreValidationError) as error:
        raise CoreValidationError(_BASE_UNAVAILABLE) from error
    if np.any(white <= black):
        raise CoreValidationError(_BASE_UNAVAILABLE)
    return {"W": white, "K": black}


def _resolve_backing_anchors(snapshot: Mapping[str, Any]) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """Resolve bare white/black readings bound at capture time.
    解析采集时绑定的黑白裸片读数。
    """
    workflow = _workflow(snapshot)
    ids = snapshot.get("backing_material_ids") or workflow.get("backing_material_ids") or {}
    if ids:
        documents = [doc for doc in snapshot.get("backing_documents", []) if isinstance(doc, Mapping)]
        anchors: dict[str, np.ndarray] = {}
        sources: dict[str, Any] = {}
        for role in ("W", "K"):
            material_id = ids.get(role)
            version_candidates: list[str] = []
            for field in ("capture_backing_material_versions", "backing_material_versions"):
                for source in (snapshot, workflow):
                    versions = source.get(field) or {}
                    if isinstance(versions, Mapping) and versions.get(role) and versions[role] not in version_candidates:
                        version_candidates.append(str(versions[role]))
            if material_id is None or not version_candidates:
                # Without the capture-time version the matching bare piece
                # cannot be determined; never substitute another version.
                raise CoreValidationError(_BASE_UNAVAILABLE)
            document = None
            for version in version_candidates:
                document = next((doc for doc in documents
                                 if doc.get("material_id") == material_id and doc.get("version_id") == version
                                 and doc.get("role") in (None, role)), None)
                if document is not None:
                    break
            bare = _document_bare(document) if document is not None else None
            if bare is None:
                raise CoreValidationError(_BASE_UNAVAILABLE)
            anchors[role] = bare
            sources[role] = {"material_id": material_id, "version_id": document.get("version_id")}
        return _validate_anchors(anchors), sources
    if snapshot.get("backing_components") or workflow.get("backing_components"):
        # Custom backing components without capture-time identities cannot be
        # replaced by the shared reference anchors of different materials.
        raise CoreValidationError(_BASE_UNAVAILABLE)
    anchors = _reference_anchors(snapshot)
    if anchors is None:
        raise CoreValidationError(_BASE_UNAVAILABLE)
    reference = snapshot.get("reference") or {}
    return _validate_anchors(anchors), {"shared_reference_id": reference.get("reference_id")}


def _opposite_anchor(snapshot: Mapping[str, Any], opposite: str) -> tuple[np.ndarray, dict[str, Any]]:
    expected_id = snapshot.get("opposite_material_id")
    expected_version = snapshot.get("opposite_version_id")
    explicit = snapshot.get("opposite")
    candidates: list[Mapping[str, Any]] = []
    if isinstance(explicit, Mapping):
        candidates.append(explicit)
    candidates.extend(doc for doc in snapshot.get("backing_documents", []) or [] if isinstance(doc, Mapping))
    for candidate in candidates:
        if candidate is not explicit and expected_id is None and expected_version is None:
            # A role-only document cannot be tied to this capture's opposite
            # backing; never guess another backing's bare piece.
            continue
        if expected_id is not None and candidate.get("material_id") != expected_id:
            continue
        if expected_version is not None and candidate.get("version_id") != expected_version:
            continue
        if candidate.get("role") not in (None, opposite):
            continue
        bare = _document_bare(candidate)
        if bare is not None:
            return bare, {"material_id": candidate.get("material_id"),
                          "version_id": candidate.get("version_id")}
    raise CoreValidationError(_BASE_UNAVAILABLE)


def _canonical_rows(snapshot: Mapping[str, Any]) -> tuple[dict[tuple[str, float], np.ndarray], list[Any]]:
    coated: dict[tuple[str, float], np.ndarray] = {}
    bare_rows: list[Any] = []
    for raw in snapshot.get("samples", []) or []:
        if not isinstance(raw, Mapping):
            continue
        if raw.get("sample_role", "coated") == "bare_backing":
            bare_rows.append(raw)
            continue
        if raw.get("sample_role", "coated") != "coated":
            continue
        backing = raw.get("backing")
        try:
            thickness = float(raw["overlay_mm"])
        except (KeyError, TypeError, ValueError):
            continue
        canonical = next((value for value in THICKNESSES_MM if abs(value - thickness) < 1e-6), None)
        if backing not in ("W", "K") or canonical is None or (backing, canonical) in coated:
            continue
        try:
            coated[(backing, canonical)] = _xyz_percent(raw.get("reflectance_percent_xyz"))
        except CoreValidationError:
            continue
    return coated, bare_rows


def compat_observations(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """Assemble seven-thickness white/black curves plus the zero-thickness bases.
    组装七档黑白底曲线与零厚度底色读数。

    Args:
        snapshot: Material or backing-material capture snapshot.（耗材或背板采集快照。）
    Returns:
        Thicknesses, percent-XYZ curves, anchors and provenance.（厚度、曲线、底色与来源。）
    """
    symbol = str(snapshot.get("material_symbol") or snapshot.get("role") or "")
    coated, bare_rows = _canonical_rows(snapshot)
    thicknesses = np.array([0.0, *THICKNESSES_MM], dtype=np.float64)
    own_side = symbol in ("W", "K") and any(backing == symbol for backing, _ in coated)
    if symbol in ("W", "K") and not own_side:
        # A backing material itself: its own-side curve is the solid material,
        # so every thickness reads as its bare piece.
        opposite = "K" if symbol == "W" else "W"
        own_bare_raw = snapshot.get("bare_xyz")
        if own_bare_raw is None and bare_rows:
            own_bare_raw = bare_rows[0].get("reflectance_percent_xyz")
        missing = [f"{opposite}/{thickness:.2f}" for thickness in THICKNESSES_MM
                   if (opposite, thickness) not in coated]
        if own_bare_raw is None:
            missing.append(f"{symbol}/bare")
        if missing:
            raise CoreValidationError(_MISSING + "; missing " + ", ".join(missing))
        own_bare = _xyz_percent(own_bare_raw)
        opposite_anchor, opposite_source = _opposite_anchor(snapshot, opposite)
        anchors = _validate_anchors({symbol: own_bare, opposite: opposite_anchor})
        sources = {symbol: {"bare_piece": True}, opposite: opposite_source}
        curves = {
            symbol: np.stack([own_bare] * len(thicknesses)),
            opposite: np.stack([anchors[opposite], *[coated[(opposite, t)] for t in THICKNESSES_MM]]),
        }
    else:
        missing = [f"{backing}/{thickness:.2f}" for backing in ("W", "K") for thickness in THICKNESSES_MM
                   if (backing, thickness) not in coated]
        if missing:
            raise CoreValidationError(_MISSING + "; missing " + ", ".join(missing))
        anchors, sources = _resolve_backing_anchors(snapshot)
        curves = {
            role: np.stack([anchors[role], *[coated[(role, t)] for t in THICKNESSES_MM]])
            for role in ("W", "K")
        }
    provenance = {
        "kind": COMPAT_SOURCE_KIND,
        "dataset_id": snapshot.get("dataset_id"),
        "dataset_revision": snapshot.get("dataset_revision"),
        "input_hash": snapshot.get("input_hash"),
        "material_symbol": symbol or None,
        "backing_sources": sources,
    }
    return {"thicknesses": thicknesses, "white_percent": curves["W"], "black_percent": curves["K"],
            "anchors": anchors, "provenance": provenance}


def fit_compat_parameters(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """Fit legacy per-channel parameters from a capture snapshot.
    由采集快照拟合旧管线逐通道参数。
    """
    observations = compat_observations(snapshot)
    thicknesses = observations["thicknesses"]
    white = km_relative_xyz_to_linear_srgb(np.asarray(observations["white_percent"], dtype=np.float64) / 100.0)
    black = km_relative_xyz_to_linear_srgb(np.asarray(observations["black_percent"], dtype=np.float64) / 100.0)
    fitted = np.array([
        _fit_legacy_channel(thicknesses, white[:, channel], black[:, channel])[:4]
        for channel in range(3)
    ]).T
    energy, absorption, white_base, black_base = fitted
    name = str(snapshot.get("name") or "material").strip() or "material"
    return {
        "material_name": name,
        "display_name": f"{name}{COMPAT_NAME_SUFFIX}",
        "brand": snapshot.get("brand") or None,
        "material_type": snapshot.get("material_type") or None,
        "E": energy, "k": absorption, "white": white_base, "black": black_base,
        "provenance": observations["provenance"],
    }


def _clean_text(value: Any) -> str | None:
    text = str(value).strip() if isinstance(value, str) else None
    return text or None


def _sanitize(value: str) -> str:
    cleaned = "".join("_" if char in '\\/:*?"<>|' else char for char in str(value)).strip().strip(". ")
    return cleaned or "material"


def _write_json(path: Path, payload: Mapping[str, Any]) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def _summary(root: Path, directory: Path, payload: Mapping[str, Any]) -> dict[str, Any]:
    summary = payload.get("material_summary") or {}
    source = payload.get("source") or {}
    return {
        "material_name": payload.get("material_name") or directory.name,
        "directory_name": directory.resolve().relative_to(root.resolve()).as_posix(),
        "brand": payload.get("brand"),
        "material_type": payload.get("material_type"),
        "profile_kind": payload.get("profile_kind") or "stage_a",
        "source_kind": source.get("kind") if isinstance(source, Mapping) else None,
        "created_at": payload.get("created_at"),
        "updated_at": payload.get("updated_at") or payload.get("created_at"),
        "estimated_rgb": summary.get("estimated_rgb") or [],
        "material_file_url": None,
    }


def _find_reusable(root: Path, provenance: Mapping[str, Any]) -> dict[str, Any] | None:
    from core.material_lut_synthesis import load_material_params

    for path in sorted(root.rglob("material.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(payload, dict):
            continue
        source = payload.get("source") or {}
        if not isinstance(source, Mapping) or source.get("kind") != COMPAT_SOURCE_KIND:
            continue
        if (source.get("dataset_id") != provenance.get("dataset_id")
                or source.get("material_symbol") != provenance.get("material_symbol")
                or source.get("input_hash") != provenance.get("input_hash")):
            continue
        directory = path.parent
        try:
            load_material_params(directory.resolve().relative_to(root).as_posix(), materials_dir=str(root))
        except Exception:
            continue
        return _summary(root, directory, payload)
    return None


def save_compat_archive(snapshot: Mapping[str, Any], *, materials_dir: str | Path) -> dict[str, Any]:
    """Create or reuse the compatible archive for one capture snapshot.
    为一份采集快照创建兼容档案，相同源数据复用已有产物。

    Args:
        snapshot: Material or backing-material capture snapshot.（采集快照。）
        materials_dir: Material library root.（耗材库根目录。）
    Returns:
        Saved archive summary plus whether an existing archive was reused.
        （已存档案摘要及是否复用已有档案。）
    """
    from core.material_lut_synthesis import load_material_params

    fitted = fit_compat_parameters(snapshot)
    root = Path(materials_dir).expanduser().resolve()
    with _WRITE_LOCK:
        root.mkdir(parents=True, exist_ok=True)
        reusable = _find_reusable(root, fitted["provenance"])
        if reusable is not None:
            return {"material": reusable, "reused": True}
        display_name = fitted["display_name"]
        energy = np.asarray(fitted["E"], dtype=np.float64)
        absorption = np.asarray(fitted["k"], dtype=np.float64)
        white = np.asarray(fitted["white"], dtype=np.float64).tolist()
        black = np.asarray(fitted["black"], dtype=np.float64).tolist()
        created_at = datetime.now(timezone.utc).isoformat()
        params_payload = {
            "param_type": "stage_A", "meta": {"schema_version": "1.0", "source": COMPAT_SOURCE_KIND},
            "parameters": {"channels": [{"channel_index": 0, "color_name": display_name,
                                         "E": energy.tolist(), "k": absorption.tolist()}],
                           "substrates": [{"substrate_id": "white", "C0": white},
                                          {"substrate_id": "black", "C0": black}]},
            "fitted_substrates": {"white": {"C0": white}, "black": {"C0": black}},
            "source": fitted["provenance"],
        }
        material_payload = {
            "schema_version": "1.1", "kind": "lumina_stage_a_material", "profile_kind": "stage_a",
            "optical_model": "beer_lambert/v1", "material_name": display_name,
            "brand": fitted["brand"], "material_type": fitted["material_type"],
            "stage_a_params_file": "stage_A_parameters.json",
            "material_summary": {"estimated_rgb": _linear_to_srgb_uint8(energy.reshape(1, 3))[0].tolist(),
                                 "estimated_k": absorption.tolist()},
            "source": fitted["provenance"], "created_at": created_at, "updated_at": created_at,
        }
        brand = _clean_text(fitted["brand"])
        parent = root / _sanitize(brand) if brand else root
        parent.mkdir(parents=True, exist_ok=True)
        stem = _sanitize(display_name)
        target = parent / stem
        counter = 2
        while target.exists():
            target = parent / f"{stem}-{counter}"
            counter += 1
        staged = parent / f".{stem}.compat-staging-{uuid4().hex}"
        try:
            staged.mkdir(parents=True)
            _write_json(staged / "stage_A_parameters.json", params_payload)
            _write_json(staged / "material.json", material_payload)
            staged.rename(target)
        except BaseException:
            shutil.rmtree(staged, ignore_errors=True)
            raise
        try:
            loaded = load_material_params(target.resolve().relative_to(root).as_posix(), materials_dir=str(root))
            np.testing.assert_allclose(loaded.E, energy)
            np.testing.assert_allclose(loaded.k, absorption)
            np.testing.assert_allclose(loaded.C0_white, white)
        except Exception as error:
            shutil.rmtree(target, ignore_errors=True)
            raise CoreProcessingError("The compatible archive could not be verified after saving") from error
        return {"material": _summary(root, target, material_payload), "reused": False}
