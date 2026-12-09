"""Independent backing identities and immutable captured versions.
独立背板身份与不可变采集版本。
"""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import sqlite3
from typing import Any
from uuid import uuid4

from core.backed_gradient_material import BackedGradientComponent, BackedGradientReference
from core.backed_gradient_store import (
    DATASET_KIND, MATERIAL_SYMBOLS, BackedGradientConflictError, BackedGradientNotFoundError, BackedGradientStore,
    THICKNESSES_MM, _digest, _json, _now, _text, _uuid, _xyz, capture_slot, normalize_gradient_capture,
)
from core.errors import CoreError, CoreValidationError


def _opposite(role: str) -> str:
    if role not in ("W", "K"):
        raise CoreValidationError("Choose a white or black backing material.")
    return "K" if role == "W" else "W"


def create_black_white_pair(store: BackedGradientStore, payload: dict) -> dict:
    """Create two mutually linked captures in one transaction.
    在同一事务中创建互相关联的黑白耗材采集。

    Args:
        store: Capture storage.（采集存储。）
        payload: White and black material identities.（黑白耗材身份。）
    Returns:
        White capture, with its partner already registered.（已关联黑色耗材的白色采集。）
    """
    identities = {role: payload[key] for role, key in (("W", "white"), ("K", "black"))}
    if (identities["W"]["name"].strip(), identities["W"].get("brand", "").strip()) == (
            identities["K"]["name"].strip(), identities["K"].get("brand", "").strip()):
        raise CoreValidationError("Give the white and black materials distinct names.")
    ids = {role: str(uuid4()) for role in identities}
    datasets, documents = {}, {}
    for role, identity in identities.items():
        opposite = _opposite(role)
        workflow = {"kind": "backing_material", "material_symbol": role, "role": role,
                    "backing_material_id": ids[role], "opposite_material_id": ids[opposite]}
        dataset = store._new_dataset({**identity, "materials": {key: item["name"] for key, item in identities.items()}},
                                     workflow=workflow)
        datasets[role] = dataset
        documents[role] = {"material_id": ids[role], "role": role,
                           **{key: dataset[key] for key in ("name", "brand", "material_type", "dataset_id", "created_at", "updated_at")},
                           "active_dataset_id": dataset["dataset_id"], "opposite_material_id": ids[opposite], "status": "draft"}
    with store._connection(write=True) as connection:
        for role in identities:
            connection.execute("INSERT INTO gradient_datasets VALUES (?,?)", (datasets[role]["dataset_id"], _json(datasets[role])))
            connection.execute("INSERT INTO gradient_backing_materials VALUES (?,?)", (ids[role], _json(documents[role])))
        return store._read_dataset(connection, datasets["W"]["dataset_id"])


def _hydrated_backing_document(
    main: dict[str, Any],
    measurements: dict[str, Any],
    fit: dict[str, Any],
    *,
    material_id: str,
    opposite_material_id: str | None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    role = main["material_symbol"]
    component = BackedGradientComponent.from_dict(fit["component"])
    reference = BackedGradientReference.from_dict(fit["reference"])
    companion_docs: list[dict[str, Any]] = []
    embedded_match: dict[str, Any] | None = None
    for raw_doc in measurements.get("backing_documents", []):
        if not isinstance(raw_doc, dict):
            continue
        if (raw_doc.get("material_id") and raw_doc.get("version_id")
                and isinstance(raw_doc.get("snapshot"), dict)
                and raw_doc.get("role") in ("W", "K")
                and raw_doc.get("status") in ("ready", "measured")):
            companion_docs.append(deepcopy(raw_doc))
            if (raw_doc.get("material_id") == material_id
                    and raw_doc.get("role") == role
                    and raw_doc.get("status") == "ready"
                    and raw_doc.get("reference_id") == reference.reference_id):
                embedded_match = deepcopy(raw_doc)
    if embedded_match is not None:
        embedded_match.setdefault("updated_at", str(main.get("updated_at") or _now()))
        embedded_match.setdefault("active_dataset_id", embedded_match.get("dataset_id"))
        return embedded_match, companion_docs

    dataset_id = str(
        main.get("capture_dataset_id")
        or measurements.get("dataset_id")
        or fit.get("dataset_id")
        or uuid4()
    )
    name = _text(main.get("material_name") or measurements.get("name") or role, "name", 200, required=True)
    brand = str(main.get("brand") or measurements.get("brand") or "")
    material_type = str(main.get("material_type") or measurements.get("material_type") or "")
    bare_raw = measurements.get("bare_xyz")
    if bare_raw is None:
        bare_raw = reference.anchors[role]
    bare_xyz = _xyz(bare_raw)
    snapshot = deepcopy(measurements)
    snapshot.setdefault("material_id", material_id)
    snapshot.setdefault("role", role)
    snapshot.setdefault("material_symbol", role)
    snapshot.setdefault("dataset_id", dataset_id)
    snapshot.setdefault("bare_xyz", deepcopy(bare_xyz))
    resolved_opposite = opposite_material_id or measurements.get("opposite_material_id")
    if resolved_opposite is not None:
        try:
            resolved_opposite = _uuid(resolved_opposite)
        except CoreValidationError:
            resolved_opposite = None
    if resolved_opposite is not None:
        snapshot.setdefault("opposite_material_id", resolved_opposite)

    document: dict[str, Any] = {
        "material_id": material_id,
        "role": role,
        "name": name,
        "brand": brand,
        "material_type": material_type,
        "dataset_id": dataset_id,
        "snapshot": snapshot,
        "bare_xyz": bare_xyz,
        "status": "ready",
        "created_at": str(main.get("created_at") or _now()),
        "component": component.to_dict(),
        "reference": reference.to_dict(),
        "reference_id": reference.reference_id,
        "fit": deepcopy(fit),
    }
    if resolved_opposite is not None:
        document["opposite_material_id"] = resolved_opposite
    document["version_id"] = _digest(document)
    document["updated_at"] = str(main.get("updated_at") or _now())
    document["active_dataset_id"] = dataset_id
    return document, companion_docs


def sync_backing_materials_from_archives(store: BackedGradientStore) -> int:
    """Hydrate missing ready W/K backing materials and references from disk archives.
    从磁盘档案补充 SQLite 中缺失的已完成黑白背板与标定参考，不覆盖已有记录。

    Args:
        store: Capture storage.（采集存储。）
    Returns:
        Number of newly registered backing or reference records.（新写入的背板或参考记录数。）
    """
    if not store.root.is_dir():
        return 0
    candidates: list[tuple[Path, dict[str, Any], str, str]] = []
    seen_ids: set[str] = set()
    for path in sorted(store.root.rglob("material.json")):
        if path.is_symlink() or any(part.startswith(".") for part in path.relative_to(store.root).parts):
            continue
        try:
            main = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(main, dict):
            continue
        if (main.get("acquisition_source") != DATASET_KIND
                or main.get("material_symbol") not in ("W", "K")
                or main.get("status") not in ("complete", "ready")
                or not main.get("backing_material_id")):
            continue
        try:
            material_id = _uuid(main["backing_material_id"])
        except CoreValidationError:
            continue
        reference_id = main.get("reference_id")
        if not isinstance(reference_id, str) or not reference_id.strip():
            continue
        if material_id in seen_ids:
            continue
        seen_ids.add(material_id)
        candidates.append((path.parent, main, material_id, reference_id))
    if not candidates:
        return 0

    existing_materials: set[str] = set()
    existing_references: set[str] = set()
    if store.database.is_file():
        with store._connection() as connection:
            existing_materials = {
                row[0] for row in connection.execute("SELECT material_id FROM gradient_backing_materials")
            }
            existing_references = {
                row[0] for row in connection.execute("SELECT reference_id FROM gradient_references")
            }
    missing = [
        item for item in candidates
        if item[2] not in existing_materials or item[3] not in existing_references
    ]
    if not missing:
        return 0

    from core.backed_gradient_archive import load_backed_gradient_archive
    from core.backed_gradient_product_store import _save_backing_reference

    by_ref_and_role = {
        (reference_id, main["material_symbol"]): material_id
        for _, main, material_id, reference_id in candidates
    }
    hydrated_entries: list[tuple[dict[str, Any], list[dict[str, Any]]]] = []
    for directory, main, material_id, reference_id in missing:
        try:
            loaded_main, measurements, fit = load_backed_gradient_archive(directory, main)
            opposite_id = by_ref_and_role.get((reference_id, _opposite(loaded_main["material_symbol"])))
            hydrated_entries.append(_hydrated_backing_document(
                loaded_main, measurements, fit,
                material_id=material_id, opposite_material_id=opposite_id,
            ))
        except (CoreError, OSError, ValueError, TypeError, KeyError):
            continue
    if not hydrated_entries:
        return 0

    inserted = 0
    with store._connection(write=True) as connection:
        for document, companion_docs in hydrated_entries:
            ref_id = document["reference_id"]
            if connection.execute("SELECT 1 FROM gradient_references WHERE reference_id=?", (ref_id,)).fetchone() is None:
                _save_backing_reference(connection, document["reference"], document["name"])
                inserted += 1
            for companion in companion_docs:
                connection.execute(
                    "INSERT OR IGNORE INTO gradient_backing_material_versions VALUES (?,?,?)",
                    (companion["version_id"], companion["material_id"], _json(companion)),
                )
            connection.execute(
                "INSERT OR IGNORE INTO gradient_backing_material_versions VALUES (?,?,?)",
                (document["version_id"], document["material_id"], _json(document)),
            )
            cursor = connection.execute(
                "INSERT OR IGNORE INTO gradient_backing_materials VALUES (?,?)",
                (document["material_id"], _json(document)),
            )
            inserted += cursor.rowcount
    return inserted


def _legacy_capture_row(record: Any, dataset_id: str) -> tuple[dict[str, Any], str] | None:
    if not isinstance(record, dict) or record.get("dataset_id") != dataset_id:
        return None
    try:
        _uuid(record.get("record_id"))
        copy = deepcopy(record)
        copy.pop("selected", None)
        context = copy.get("capture_context") if isinstance(copy.get("capture_context"), dict) else {}
        body: dict[str, Any] = {
            key: copy.get(key)
            for key in ("capture_id", "material_symbol", "backing", "sample_role", "overlay_mm", "sample_name", "notes")
        }
        body["received_at"] = context.get("original_received_at", copy.get("received_at"))
        source = copy.get("source")
        if source == "device":
            body["measurement"] = copy.get("device_measurement")
        elif source == "manual":
            body.update(
                reflectance_percent_xyz=copy.get("reflectance_percent_xyz"),
                measurement_id=copy.get("measurement_id"),
            )
        else:
            return None
        normalized = normalize_gradient_capture(body)
        return copy, _digest({"dataset_id": dataset_id, **normalized})
    except (CoreError, ValueError, TypeError, KeyError):
        return None


def hydrate_dataset_from_archives(store: BackedGradientStore, dataset_id: str) -> bool:
    """Hydrate one missing capture dataset, its captures, and selections from disk archives.
    从磁盘档案按需恢复缺失的采集数据集、读数记录与选中槽位，不覆盖已有记录。

    Args:
        store: Capture storage.（采集存储。）
        dataset_id: Target capture dataset UUID.（目标采集数据集 UUID。）
    Returns:
        True if the dataset was hydrated into SQLite.（若已写入 SQLite 则返回 True。）
    """
    identity = _uuid(dataset_id)
    if not store.root.is_dir():
        return False

    matching_paths: list[tuple[Path, dict[str, Any]]] = []
    for path in sorted(store.root.rglob("material.json")):
        if path.is_symlink() or any(part.startswith(".") for part in path.relative_to(store.root).parts):
            continue
        try:
            main = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(main, dict) or main.get("acquisition_source") != DATASET_KIND:
            continue
        archived_dataset_id = main.get("capture_dataset_id")
        if archived_dataset_id is not None and archived_dataset_id != identity:
            continue
        matching_paths.append((path.parent, main))
    if not matching_paths:
        return False

    from core.backed_gradient_archive import load_backed_gradient_archive
    from core.backed_gradient_product_store import _save_backing_reference
    from core.backed_gradient_transfer import _prepare

    prepared_exports: list[tuple[tuple[int, str, str], dict[str, Any], list[tuple[dict[str, Any], str, str | None]], dict[str, str]]] = []
    legacy_entries: list[tuple[tuple[int, str, str], dict[str, Any], dict[str, Any], dict[str, Any]]] = []
    references_to_save: list[tuple[dict[str, Any], str]] = []
    backing_docs_to_save: list[dict[str, Any]] = []

    def _freshness_key(main: dict[str, Any], measurements: dict[str, Any], ds: dict[str, Any] | None = None) -> tuple[int, str, str]:
        rev = ds.get("revision") if isinstance(ds, dict) else measurements.get("dataset_revision")
        revision = int(rev) if isinstance(rev, int) and not isinstance(rev, bool) else -1
        updated = str((ds.get("updated_at") if isinstance(ds, dict) and ds.get("updated_at") else None) or main.get("updated_at") or "")
        created = str((ds.get("created_at") if isinstance(ds, dict) and ds.get("created_at") else None) or main.get("created_at") or "")
        return (revision, updated, created)

    for directory, main in matching_paths:
        try:
            loaded_main, measurements, fit = load_backed_gradient_archive(directory, main)
        except (CoreError, OSError, ValueError, TypeError, KeyError):
            continue
        meas_dataset_id = measurements.get("dataset_id") or fit.get("dataset_id") or loaded_main.get("capture_dataset_id")
        if meas_dataset_id != identity:
            continue
        if isinstance(fit.get("reference"), dict):
            ref_name = str(loaded_main.get("material_name") or measurements.get("name") or "Hydrated backing")
            references_to_save.append((fit["reference"], ref_name))
        for raw_doc in (*measurements.get("backing_documents", []), *fit.get("backing_documents", [])):
            if (isinstance(raw_doc, dict)
                    and raw_doc.get("material_id") and raw_doc.get("version_id")
                    and isinstance(raw_doc.get("snapshot"), dict)
                    and raw_doc.get("role") in ("W", "K")
                    and raw_doc.get("status") in ("ready", "measured")):
                backing_docs_to_save.append(deepcopy(raw_doc))
        export_doc = measurements.get("capture_export")
        if isinstance(export_doc, dict):
            try:
                ds, rows, selection = _prepare(export_doc, allow_independent_backing=True)
                if ds["dataset_id"] == identity:
                    prepared_exports.append((_freshness_key(loaded_main, measurements, ds), ds, rows, selection))
                    continue
            except (CoreError, ValueError, TypeError, KeyError):
                pass
        legacy_entries.append((_freshness_key(loaded_main, measurements), loaded_main, measurements, fit))

    if not prepared_exports and not legacy_entries:
        return False

    # Sort newest first so higher dataset_revision / updated_at wins selections and deletions.
    prepared_exports.sort(key=lambda item: item[0], reverse=True)
    legacy_entries.sort(key=lambda item: item[0], reverse=True)

    dataset_doc: dict[str, Any] | None = None
    capture_rows: list[tuple[dict[str, Any], str, str | None]] = []
    selections: dict[str, str] = {}
    deleted_record_ids: set[str] = set()

    if prepared_exports:
        dataset_doc = deepcopy(prepared_exports[0][1])
        seen_export_ids: set[str] = set()
        for _, _, rows, _ in prepared_exports:
            for record, digest, deleted_at in rows:
                record_id = record["record_id"]
                if deleted_at is not None:
                    deleted_record_ids.add(record_id)
                if record_id not in seen_export_ids:
                    seen_export_ids.add(record_id)
                    capture_rows.append((record, digest, deleted_at))
        for _, _, _, selection in prepared_exports:
            for slot, record_id in selection.items():
                if record_id not in deleted_record_ids:
                    selections.setdefault(slot, record_id)

    if legacy_entries:
        _, first_main, first_meas, _ = legacy_entries[0]
        first_context: dict[str, Any] = {}
        for _, _, meas, _ in legacy_entries:
            history = meas.get("capture_history") or meas.get("samples") or []
            if history and isinstance(history[0], dict) and isinstance(history[0].get("capture_context"), dict):
                first_context = history[0]["capture_context"]
                break
        if dataset_doc is None:
            brand = str(first_context.get("brand") or first_meas.get("brand") or first_main.get("brand") or "")
            material_type = str(first_context.get("material_type") or first_meas.get("material_type") or first_main.get("material_type") or "PETG")
            batch = str(first_context.get("batch") or "")
            materials = first_context.get("materials")
            if not isinstance(materials, dict) or not materials:
                materials = {symbol: symbol for symbol in MATERIAL_SYMBOLS}
            calibration_context = first_context.get("calibration_context")
            if not isinstance(calibration_context, dict):
                calibration_context = {
                    "white_reference_mm": 3.0,
                    "black_reference_mm": 3.0,
                    "diffuser_removed": True,
                    "black_reference_material": "K",
                }
            revisions = [
                int(meas["dataset_revision"])
                for _, _, meas, _ in legacy_entries
                if isinstance(meas.get("dataset_revision"), int) and meas["dataset_revision"] >= 0
            ]
            created_candidates = [str(main["created_at"]) for _, main, _, _ in legacy_entries if main.get("created_at")]
            updated_candidates = [str(main["updated_at"]) for _, main, _, _ in legacy_entries if main.get("updated_at")]
            now = _now()
            name = f"{brand} {material_type}".strip() or str(first_main.get("material_name") or identity)
            dataset_doc = {
                "schema_version": "1.0",
                "kind": DATASET_KIND,
                "dataset_id": identity,
                "name": name,
                "brand": brand,
                "material_type": material_type,
                "batch": batch,
                "notes": str(first_meas.get("notes") or ""),
                "materials": deepcopy(materials),
                "created_at": min(created_candidates) if created_candidates else now,
                "updated_at": max(updated_candidates) if updated_candidates else now,
                "revision": max(revisions) if revisions else 0,
                "total_mm": 3.0,
                "observation_face": str(first_context.get("observation_face") or "bed_contact"),
                "thicknesses_mm": list(THICKNESSES_MM),
                "calibration_context": deepcopy(calibration_context),
            }

        seen_record_ids: set[str] = {row[0]["record_id"] for row in capture_rows}
        for _, _, meas, fit in legacy_entries:
            selected_ids = {
                str(rid) for rid in meas.get("selected_record_ids", []) if isinstance(rid, str)
            }
            raw_records: list[Any] = [
                *meas.get("capture_history", []),
                *meas.get("samples", []),
            ]
            ref_source = fit.get("reference", {}).get("source", {})
            if isinstance(ref_source, dict) and ref_source.get("dataset_id") == identity:
                raw_records.extend(ref_source.get("capture_history", []))
            for raw_record in raw_records:
                parsed = _legacy_capture_row(raw_record, identity)
                if parsed is None:
                    continue
                record, digest = parsed
                record_id = record["record_id"]
                if record_id not in seen_record_ids:
                    seen_record_ids.add(record_id)
                    capture_rows.append((record, digest, None))
                if record_id not in deleted_record_ids and (
                    record_id in selected_ids or (
                        isinstance(raw_record, dict)
                        and raw_record.get("selected") is True
                        and raw_record.get("sample_role") == "bare_backing"
                    )
                ):
                    selections.setdefault(capture_slot(record), record_id)

    if dataset_doc is None:
        return False

    # Synthesize fallback version records for any workflow-bound backing versions missing from backing_documents.
    known_versions = {(doc["material_id"], doc["version_id"]) for doc in backing_docs_to_save}
    workflow = dataset_doc.get("workflow", {}) if isinstance(dataset_doc.get("workflow"), dict) else {}
    wf_ids = workflow.get("backing_material_ids", {}) if isinstance(workflow.get("backing_material_ids"), dict) else {}
    wf_versions = workflow.get("backing_material_versions", {}) if isinstance(workflow.get("backing_material_versions"), dict) else {}
    wf_components = workflow.get("backing_components", {}) if isinstance(workflow.get("backing_components"), dict) else {}
    wf_materials = workflow.get("backing_materials", {}) if isinstance(workflow.get("backing_materials"), dict) else {}
    wf_ref_wrapper = workflow.get("backing_reference", {}) if isinstance(workflow.get("backing_reference"), dict) else {}
    wf_ref = wf_ref_wrapper.get("reference") if isinstance(wf_ref_wrapper.get("reference"), dict) else None
    if wf_ref is not None:
        for role in ("W", "K"):
            mat_id = wf_ids.get(role)
            ver_id = wf_versions.get(role)
            comp = wf_components.get(role)
            if not (mat_id and ver_id and isinstance(comp, dict)) or (mat_id, ver_id) in known_versions:
                continue
            meta = wf_materials.get(role) if isinstance(wf_materials.get(role), dict) else {}
            anchors = wf_ref.get("anchors", {}) if isinstance(wf_ref.get("anchors"), dict) else {}
            fallback_doc = {
                "material_id": mat_id,
                "version_id": ver_id,
                "role": role,
                "name": str(meta.get("name") or role),
                "brand": str(meta.get("brand") or dataset_doc.get("brand") or ""),
                "material_type": str(meta.get("material_type") or dataset_doc.get("material_type") or ""),
                "dataset_id": identity,
                "active_dataset_id": identity,
                "snapshot": {"material_id": mat_id, "role": role, "material_symbol": role, "dataset_id": identity},
                "bare_xyz": deepcopy(anchors.get(role, [0.0, 0.0, 0.0])),
                "status": "ready",
                "created_at": str(dataset_doc.get("created_at") or _now()),
                "updated_at": str(dataset_doc.get("updated_at") or _now()),
                "component": deepcopy(comp),
                "reference": deepcopy(wf_ref),
                "reference_id": str(wf_ref.get("reference_id") or workflow.get("reference_id") or ""),
            }
            backing_docs_to_save.append(fallback_doc)
            known_versions.add((mat_id, ver_id))

    with store._connection(write=True) as connection:
        for ref_payload, ref_name in references_to_save:
            ref_id = ref_payload.get("reference_id")
            if ref_id and connection.execute("SELECT 1 FROM gradient_references WHERE reference_id=?", (ref_id,)).fetchone() is None:
                _save_backing_reference(connection, ref_payload, ref_name)
        for doc in backing_docs_to_save:
            doc.setdefault("updated_at", str(dataset_doc.get("updated_at") or _now()))
            doc.setdefault("active_dataset_id", doc.get("dataset_id", identity))
            if doc.get("status") == "ready" and isinstance(doc.get("reference"), dict):
                ref_id = doc["reference"].get("reference_id")
                if ref_id and connection.execute("SELECT 1 FROM gradient_references WHERE reference_id=?", (ref_id,)).fetchone() is None:
                    _save_backing_reference(connection, doc["reference"], str(doc.get("name") or doc["role"]))
            connection.execute(
                "INSERT OR IGNORE INTO gradient_backing_material_versions VALUES (?,?,?)",
                (doc["version_id"], doc["material_id"], _json(doc)),
            )
            connection.execute(
                "INSERT OR IGNORE INTO gradient_backing_materials VALUES (?,?)",
                (doc["material_id"], _json(doc)),
            )
        connection.execute(
            "INSERT OR IGNORE INTO gradient_datasets VALUES (?,?)",
            (identity, _json(dataset_doc)),
        )
        for record, digest, deleted_at in capture_rows:
            connection.execute(
                "INSERT OR IGNORE INTO gradient_captures VALUES (?,?,?,?,?,?,?)",
                (record["record_id"], identity, record["capture_id"], record["measurement_id"], digest, _json(record), deleted_at),
            )
        for slot, record_id in selections.items():
            connection.execute(
                "INSERT OR IGNORE INTO gradient_selections VALUES (?,?,?)",
                (identity, slot, record_id),
            )
    return True


def list_backing_materials(store: BackedGradientStore) -> list[dict]:
    """List independently registered black/white materials.
    列出独立登记的黑白耗材。

    Args:
        store: Capture storage.（采集存储。）
    Returns:
        Current material entities.（当前背板实体。）
    """
    sync_backing_materials_from_archives(store)
    projected = {}
    with store._connection() as connection:
        for (raw,) in connection.execute("SELECT document FROM gradient_backing_materials ORDER BY rowid"):
            document = json.loads(raw)
            projected[document["material_id"]] = document
    return list(projected.values())


def get_backing_material(store: BackedGradientStore, material_id: str, *, version_id: str | None = None) -> dict:
    """Read a backing or one immutable saved version. / 读取背板或指定不可变版本。

    Args:
        store: Capture storage.（采集存储。）
        material_id: Stable backing identity.（稳定背板身份。）
        version_id: Optional frozen version.（可选固定版本。）
    Returns:
        Self-contained backing document.（自包含背板资料。）
    """
    identity = _uuid(material_id)
    def _lookup() -> Any:
        with store._connection() as connection:
            if version_id:
                return connection.execute(
                    "SELECT document FROM gradient_backing_material_versions WHERE material_id=? AND version_id=?",
                    (identity, version_id),
                ).fetchone()
            return connection.execute(
                "SELECT document FROM gradient_backing_materials WHERE material_id=?",
                (identity,),
            ).fetchone()

    row = _lookup()
    if row is None and sync_backing_materials_from_archives(store) > 0:
        row = _lookup()
    if row:
        return json.loads(row[0])
    raise BackedGradientNotFoundError("The backing material was not found.")


def create_backing_material_dataset(store: BackedGradientStore, payload: dict) -> dict:
    """Start a black/white material against its registered opposite material.
    基于已登记的另一侧耗材开始黑白耗材采集。

    Args:
        store: Capture storage.（采集存储。）
        payload: Own identity and selected opposite material.（自身身份及选定的另一侧耗材。）
    Returns:
        Empty independent capture dataset.（空的独立采集表。）
    """
    role = payload.get("role")
    opposite_role = _opposite(role)
    identity = {key: payload[key] for key in ("name", "brand", "material_type", "batch", "notes") if key in payload}
    identity["name"] = _text(identity.get("name"), "name", 200, required=True)
    existing = get_backing_material(store, payload["material_id"]) if payload.get("material_id") else None
    if existing and existing["role"] != role:
        raise BackedGradientConflictError("A backing material cannot change its white/black role.")
    material_id = existing["material_id"] if existing else str(uuid4())
    opposite_id = payload.get("opposite_material_id") or (existing or {}).get("opposite_material_id")
    if not opposite_id:
        raise CoreValidationError("Create the first black and white materials together.")
    opposite = get_backing_material(store, opposite_id)
    if opposite["role"] != opposite_role:
        raise CoreValidationError("Choose a backing of the opposite role.")
    if existing is None and opposite["status"] != "ready":
        raise CoreValidationError("Complete the opposite material profile before adding another material.")
    identity["materials"] = {role: identity["name"], opposite_role: opposite["name"]}
    workflow = {"kind": "backing_material", "material_symbol": role, "role": role,
                "backing_material_id": material_id, "opposite_material_id": opposite["material_id"]}
    if opposite.get("version_id") and opposite["status"] == "ready":
        workflow["opposite_version_id"] = opposite["version_id"]
    dataset = store._create(identity, workflow=workflow)
    document = deepcopy(existing) if existing else {
        "material_id": material_id, "role": role, "name": identity["name"],
        "brand": dataset["brand"], "material_type": dataset["material_type"],
        "status": "draft", "dataset_id": dataset["dataset_id"], "created_at": _now(),
    }
    document.update(active_dataset_id=dataset["dataset_id"], updated_at=_now())
    if not existing or not existing.get("version_id"):
        document.update(opposite_material_id=opposite["material_id"], name=identity["name"],
                        brand=dataset["brand"], material_type=dataset["material_type"])
    with store._connection(write=True) as connection:
        connection.execute("INSERT OR REPLACE INTO gradient_backing_materials VALUES (?,?)",
                           (document["material_id"], _json(document)))
    return dataset


def backing_material_snapshot(store: BackedGradientStore, dataset_id: str) -> dict[str, Any]:
    """Freeze seven cross-backed samples and this material's bare three-mm piece.
    冻结七张异底样片及该耗材自己的三毫米裸片。

    Args:
        store: Capture storage.（采集存储。）
        dataset_id: Independent backing capture.（独立背板采集身份。）
    Returns:
        Own measurements and the selected opposite backing.（自身读数和选定对侧背板。）
    """
    dataset = store.get(dataset_id)
    workflow = dataset.get("workflow", {})
    if workflow.get("kind") != "backing_material":
        raise CoreValidationError("Choose an independent backing capture.")
    role = workflow["material_symbol"]
    opposite_role = _opposite(role)
    selected = [row for row in dataset["captures"] if row["selected"]]
    samples = [row for row in selected if row["sample_role"] == "coated" and row["material_symbol"] == role and row["backing"] == opposite_role]
    bare = next((row for row in selected if row["sample_role"] == "bare_backing" and row["material_symbol"] == role), None)
    present = {row["overlay_mm"] for row in samples}
    # Name the side explicitly: coated gaps are this role on the opposite backing;
    # the bare gap is this role's own solid piece. (e.g. "K/0.64", "W/bare" for a white role.)
    missing = [f"{opposite_role}/{thickness:.2f}" for thickness in THICKNESSES_MM if thickness not in present]
    if bare is None:
        missing.append(f"{role}/bare")
    if missing:
        raise CoreValidationError("Complete the missing backing readings: " + ", ".join(missing))
    opposite = get_backing_material(store, workflow["opposite_material_id"], version_id=workflow.get("opposite_version_id"))
    snapshot = {
        "material_id": workflow["backing_material_id"], "role": role, "material_symbol": role,
        "dataset_id": dataset_id, "dataset_revision": dataset["revision"],
        **{key: dataset[key] for key in ("name", "brand", "material_type", "notes")},
        "opposite_material_id": opposite["material_id"], "opposite_version_id": opposite.get("version_id"),
        "opposite": opposite, "samples": deepcopy([*samples, bare]), "bare_xyz": deepcopy(bare["reflectance_percent_xyz"]),
        "reference_anchors": {role: deepcopy(bare["reflectance_percent_xyz"])},
        "capture_history": deepcopy(dataset["captures"]), "capture_export": store.export(dataset_id),
        "selected_record_ids": sorted(row["record_id"] for row in [*samples, bare]),
        "conditions": {"total_mm": 3., "observation_face": "bed_contact", "diffuser_removed": True},
    }
    if opposite["status"] == "ready":
        snapshot.update(reference=deepcopy(opposite["reference"]), opposite_component=deepcopy(opposite["component"]))
    snapshot["input_hash"] = _digest(snapshot)
    return snapshot


def save_backing_material_result(store: BackedGradientStore, snapshot: dict, result: dict | None) -> dict:
    """Save this material independently, preserving earlier immutable versions.
    单独保存这种背板，并保留之前的不可变版本。

    Args:
        store: Capture storage.（采集存储。）
        snapshot: Frozen own readings.（固定自身读数。）
        result: Component/reference fit, or None to save measured data.（组件与观测标定，或仅保存读数。）
    Returns:
        Saved independent backing version.（独立背板的新版本。）
    """
    return save_backing_material_results(store, [(snapshot, result)])[0]


def _prepare_backing_material_result(store: BackedGradientStore, snapshot: dict, result: dict | None) -> dict:
    material_id = _uuid(snapshot["material_id"])
    role = snapshot["role"]
    _opposite(role)
    previous = get_backing_material(store, material_id)
    if previous["role"] != role:
        raise BackedGradientConflictError("The backing capture belongs to a different material role.")
    frozen = {key: deepcopy(value) for key, value in snapshot.items() if key != "opposite"}
    document = {key: deepcopy(snapshot[key]) for key in ("material_id", "role", "name", "brand", "material_type", "dataset_id", "opposite_material_id")}
    document.update(snapshot=frozen, bare_xyz=_xyz(snapshot["bare_xyz"]),
                    status="ready" if result is not None else "measured", created_at=previous["created_at"])
    if result is not None:
        component = BackedGradientComponent.from_dict(result["component"])
        reference = BackedGradientReference.from_dict(result["reference"])
        document.update(component=component.to_dict(), reference=reference.to_dict(),
                        reference_id=reference.reference_id, fit=deepcopy(result))
    document["version_id"] = _digest(document)
    return document


def save_backing_material_results(store: BackedGradientStore, entries: list[tuple[dict, dict | None]]) -> list[dict]:
    """Publish independent results together in one transaction.
    在同一个事务中发布多份独立背板结果。

    Args:
        store: Capture storage.（采集存储。）
        entries: Frozen measurements and optional fitted results.（固定读数及可选拟合结果。）
    Returns:
        Saved versions in input order.（按输入顺序返回的已保存版本。）
    """
    documents = [_prepare_backing_material_result(store, snapshot, result) for snapshot, result in entries]
    if len({document["material_id"] for document in documents}) != len(documents):
        raise CoreValidationError("Publish only one result per backing material in a transaction.")
    with store._connection(write=True) as connection:
        return _write_backing_material_results(connection, documents)


def _write_backing_material_results(connection: sqlite3.Connection, documents: list[dict], *,
                                    expected_current_versions: dict[str, str] | None = None) -> list[dict]:
    from core.backed_gradient_product_store import _save_backing_reference

    saved = []
    for document in documents:
        old = connection.execute("SELECT document FROM gradient_backing_material_versions WHERE version_id=?",
                                 (document["version_id"],)).fetchone()
        if old:
            saved.append(json.loads(old[0]))
            continue
        if document["status"] == "ready":
            _save_backing_reference(connection, document["reference"], document["name"])
        document.update(updated_at=_now(), active_dataset_id=document["dataset_id"])
        connection.execute("INSERT INTO gradient_backing_material_versions VALUES (?,?,?)",
                           (document["version_id"], document["material_id"], _json(document)))
        current = connection.execute("SELECT document FROM gradient_backing_materials WHERE material_id=?",
                                     (document["material_id"],)).fetchone()
        previous = json.loads(current[0]) if current else {}
        if (expected_current_versions is None
                or previous.get("version_id") == expected_current_versions.get(document["material_id"])):
            current_document = deepcopy(document)
            if expected_current_versions is not None and current:
                current_document["active_dataset_id"] = previous.get("active_dataset_id", document["dataset_id"])
            connection.execute("INSERT OR REPLACE INTO gradient_backing_materials VALUES (?,?)",
                               (document["material_id"], _json(current_document)))
        saved.append(document)
    return saved


def backing_versions_for_reference(store: BackedGradientStore, reference: dict) -> dict[str, dict]:
    """Resolve the initial backing identities to models at one observation version.
    将首建背板身份解析到指定观测版本下的模型。

    Args:
        store: Capture storage.（采集存储。）
        reference: Initial calibration or its joint refinement.（初建标定或其联合完善版本。）
    Returns:
        Immutable W/K backing documents.（不可变黑白背板版本。）
    """
    identities = reference.get("source", {}).get("backing_material_ids", {})
    if set(identities) != {"W", "K"}:
        raise CoreValidationError("The observation reference is missing its original backing identities.")
    found = {}
    with store._connection() as connection:
        for role, identity in identities.items():
            rows = connection.execute(
                "SELECT document FROM gradient_backing_material_versions WHERE material_id=? ORDER BY rowid DESC",
                (identity,),
            )
            found[role] = None
            for (raw,) in rows:
                item = json.loads(raw)
                if item.get("reference_id") == reference["reference_id"]:
                    found[role] = item
                    break
    if any(item is None for item in found.values()):
        raise CoreValidationError("The selected calibration is missing a matching backing model version. Re-export the material from the source computer with its backing records, then import it again.")
    return found


def backing_selection(store: BackedGradientStore, white_id: str, black_id: str) -> dict:
    """Freeze independent actual backings using their common observation scale.
    使用共同观测尺度冻结独立选择的实际黑白背板。

    Args:
        store: Capture storage.（采集存储。）
        white_id: White material identity.（白背板身份。）
        black_id: Black material identity.（黑背板身份。）
    Returns:
        Capture workflow fields.（采集流程字段。）
    """
    pair = {"W": get_backing_material(store, white_id), "K": get_backing_material(store, black_id)}
    if any(item["role"] != role or item["status"] != "ready" for role, item in pair.items()):
        raise CoreValidationError("Select a completed white backing and a completed black backing.")
    if pair["W"]["reference_id"] != pair["K"]["reference_id"]:
        raise CoreValidationError("The selected backings use different measurement calibrations. Recollect one against the other backing.")
    return {"reference_id": pair["W"]["reference_id"],
            "backing_material_ids": {role: item["material_id"] for role, item in pair.items()},
            "backing_material_versions": {role: item["version_id"] for role, item in pair.items()},
            "backing_components": {role: deepcopy(item["component"]) for role, item in pair.items()},
            "backing_materials": {role: {key: deepcopy(item[key]) for key in ("material_id", "version_id", "name", "brand", "material_type", "role")} for role, item in pair.items()}}
