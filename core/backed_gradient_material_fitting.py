"""Single-material and group fitting against reusable black/white calibration.
使用可复用黑白背板标定拟合单个耗材与背板组。
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import replace
import hashlib
import json
import time
from typing import Any, Callable, Mapping, Sequence

import numpy as np
from scipy.optimize import least_squares
from scipy.optimize._numdiff import approx_derivative, group_columns

from core import backed_gradient_fitting_v2 as joint
from core.backed_gradient_material import (
    BackedGradientComponent,
    BackedGradientMaterialModel,
    BackedGradientReference,
    reference_from_parameters,
)
from core.backed_gradient_smooth import (
    SPECTRAL_CURVATURE_WEIGHT,
    SPECTRAL_FLUORESCENCE_WEIGHT,
    SPECTRAL_SMOOTH_MODEL_ID,
    SPECTRAL_SMOOTH_OBJECTIVE_ID,
)
from core.backed_gradient_store import THICKNESSES_MM
from core.colorchecker.color_metrics import delta_e_2000
from core.errors import CoreValidationError
from core.km_xyz import km_relative_xyz_to_lab, km_relative_xyz_to_srgb_uint8

MATERIAL_FIT_ALGORITHM_ID = "backed_gradient_single_material_fixed_reference/v4"
REFERENCE_FIT_ALGORITHM_ID = "backed_gradient_shared_backing_calibration/v4"
GROUP_FIT_ALGORITHM_ID = "backed_gradient_incremental_joint_materials/v4"
_LAB_RESIDUAL_WEIGHT = 0.4


def _source(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    return {
        key: deepcopy(snapshot[key])
        for key in (
            "dataset_id", "dataset_revision", "input_hash", "name", "brand", "material_type", "notes",
            "material_symbol", "material_kind", "selected_record_ids",
            "backing_role",
            "backing_components", "backing_material_ids", "backing_material_id", "opposite_material_id",
            "backing_material_versions", "capture_backing_material_versions", "backing_documents",
            "opposite_component", "observation_reference_id",
        )
        if key in snapshot
    }


def _versioned_reference(reference: BackedGradientReference) -> BackedGradientReference:
    identity = json.dumps(
        {"parameters": reference.reference_id, "source": dict(reference.source)},
        sort_keys=True, separators=(",", ":"), allow_nan=False,
    )
    return replace(reference, reference_id=hashlib.sha256(identity.encode("utf-8")).hexdigest())


def _extract_transmittance_xyz(row: Mapping[str, Any]) -> np.ndarray | None:
    raw = row.get("transmittance_percent_xyz")
    if raw is None:
        device = row.get("device_measurement")
        if isinstance(device, Mapping):
            raw = device.get("transmittance_xyz")
    if raw is None:
        return None
    try:
        values = np.asarray(raw, dtype=float)
    except (TypeError, ValueError):
        return None
    if values.shape != (3,) or not np.isfinite(values).all() or np.any(values < 0.0):
        return None
    return values


def _bare_white_transmittance(rows: Sequence[Mapping[str, Any]]) -> np.ndarray | None:
    readings = []
    for row in rows:
        if row.get("material_symbol") != "W" or row.get("backing") != "W":
            continue
        trans = _extract_transmittance_xyz(row)
        if trans is not None:
            readings.append(trans)
    if not readings:
        return None
    return np.mean(np.stack(readings), axis=0)


def _rows(snapshot: Mapping[str, Any]) -> list[dict[str, Any]]:
    rows = []
    seen = set()
    for raw in snapshot.get("samples", []):
        if raw.get("sample_role", "coated") != "coated":
            continue
        try:
            backing = raw["backing"]
            thickness = float(raw["overlay_mm"])
            observed = np.asarray(raw["reflectance_percent_xyz"], dtype=float)
        except (KeyError, TypeError, ValueError) as error:
            raise CoreValidationError("A material reading needs backing, thickness, and XYZ") from error
        canonical = next((value for value in THICKNESSES_MM if abs(value - thickness) < 1e-6), None)
        key = backing, canonical
        if (backing not in ("W", "K") or canonical is None or key in seen
                or observed.shape != (3,) or not np.isfinite(observed).all() or np.any(observed < 0)):
            raise CoreValidationError("Choose one finite XYZ reading per black/white thickness")
        seen.add(key)
        rows.append({**raw, "overlay_mm": canonical, "reflectance_percent_xyz": observed.tolist()})
    if seen != {(backing, thickness) for backing in ("W", "K") for thickness in THICKNESSES_MM}:
        raise CoreValidationError("Complete this material's seven black-backed and seven white-backed readings")
    return rows


def _predict(
    model: BackedGradientMaterialModel,
    component: BackedGradientComponent,
    rows: Sequence[Mapping[str, Any]],
) -> np.ndarray:
    output = np.empty((len(rows), 3), dtype=np.float64)
    for backing in ("W", "K"):
        indices = [index for index, row in enumerate(rows) if row["backing"] == backing]
        if indices:
            thicknesses = np.array([rows[index]["overlay_mm"] for index in indices], dtype=np.float64)
            output[indices] = model.predict_backed(component, backing, thicknesses)
    return output


def _predict_with_transmittance(
    model: BackedGradientMaterialModel,
    component: BackedGradientComponent,
    rows: Sequence[Mapping[str, Any]],
    trans_indices: Sequence[int],
) -> tuple[np.ndarray, np.ndarray]:
    if not trans_indices:
        return _predict(model, component, rows), np.empty((0, 3), dtype=np.float64)
    thicknesses = np.array([rows[index]["overlay_mm"] for index in trans_indices], dtype=np.float64)
    _, trans = model.predict_backed_with_transmittance(component, "W", thicknesses)
    refl = _predict(model, component, rows)
    return refl, trans


def _seed_symbol(kind: str, symbol: str) -> str:
    if kind == "white":
        return "W"
    if kind == "black":
        return "K"
    return symbol if symbol in joint._SEED_ABSORPTION else "material"


def _component_initial(symbol: str, seed: int) -> np.ndarray:
    if symbol != "material":
        return joint._initial((symbol,), seed)
    # Neutral starts cover different absorption strengths without assigning a hue.
    absorption, scattering, power, asymmetry = ((0.3, 4.0, 0.3, 0.35), (3.0, 1.5, 0.8, 0.15))[seed % 2]
    return np.array(
        [np.log(absorption)] * 4 + [np.log(scattering), power, asymmetry, 0.0, 565.0],
        dtype=np.float64,
    )


def _fit_component(
    model: BackedGradientMaterialModel,
    kind: str,
    symbol: str,
    rows: list[dict[str, Any]],
    deadline: float,
) -> tuple[BackedGradientComponent, bool, list[dict[str, Any]]]:
    seed_symbol = _seed_symbol(kind, symbol)
    lower, upper = joint._bounds((seed_symbol,))
    observed = np.asarray([row["reflectance_percent_xyz"] for row in rows], dtype=np.float64)
    observed_lab = km_relative_xyz_to_lab(observed / 100.0)

    trans_indices: list[int] = []
    trans_obs: list[np.ndarray] = []
    trans_weights: list[float] = []
    for idx, row in enumerate(rows):
        if row["backing"] != "W":
            continue
        t_val = _extract_transmittance_xyz(row)
        if t_val is None:
            continue
        trans_indices.append(idx)
        trans_obs.append(t_val)
        if row.get("sample_role") == "bare_backing" or abs(float(row["overlay_mm"]) - 3.0) < 1e-6:
            trans_weights.append(0.04)
        elif kind == "black":
            trans_weights.append(0.02)
        else:
            trans_weights.append(0.015)

    trans_obs_arr = np.stack(trans_obs) if trans_obs else np.empty((0, 3), dtype=np.float64)
    trans_scale = (
        np.maximum(trans_obs_arr, 0.3 if kind == "black" else 0.5)
        if trans_obs else np.empty((0, 3), dtype=np.float64)
    )
    trans_weight_arr = np.asarray(trans_weights, dtype=np.float64)[:, None] if trans_weights else np.empty((0, 1))
    n_res = 2 * observed.size + len(trans_indices) * 3 + (3 if kind == "color" else 0)

    def residual(values: np.ndarray) -> np.ndarray:
        joint.shared._deadline_check(deadline)
        try:
            component = BackedGradientComponent(kind, tuple(values))
            pred_r, pred_t = _predict_with_transmittance(model, component, rows, trans_indices)
            parts = [((pred_r - observed) / 100.0).ravel()]
            pred_lab = km_relative_xyz_to_lab(pred_r / 100.0)
            parts.append((_LAB_RESIDUAL_WEIGHT * (pred_lab - observed_lab) / 100.0).ravel())
            if trans_indices:
                parts.append((trans_weight_arr * (pred_t - trans_obs_arr) / trans_scale).ravel())
            if kind == "color":
                coeffs = component.coefficients
                parts.append(SPECTRAL_CURVATURE_WEIGHT * np.diff(coeffs[:4], n=2))
                parts.append(np.array([SPECTRAL_FLUORESCENCE_WEIGHT * coeffs[7]], dtype=np.float64))
            return np.concatenate(parts)
        except (CoreValidationError, FloatingPointError, np.linalg.LinAlgError):
            return np.full(n_res, 10.0, dtype=np.float64)

    attempts = []
    solutions = []
    for seed in range(2):
        x0 = np.clip(_component_initial(seed_symbol, seed), lower, upper)
        if kind == "color":
            lb7, ub7 = lower[:7], upper[:7]
            sp7 = ub7 - lb7
            u7_0 = np.clip((x0[:7] - lb7) / sp7, 0.0, 1.0)

            def residual_passive(u: np.ndarray) -> np.ndarray:
                cand = x0.copy()
                cand[:7] = lb7 + u * sp7
                cand[7], cand[8] = 0.0, 565.0
                return residual(cand)

            fit1 = least_squares(
                residual_passive, u7_0, bounds=(np.zeros(7), np.ones(7)),
                x_scale="jac", max_nfev=150, ftol=1e-7, xtol=1e-7, gtol=1e-7,
            )
            x1 = x0.copy()
            x1[:7] = lb7 + fit1.x * sp7
            x1[7], x1[8] = 0.0, 565.0

            sp9 = upper - lower
            x1_fluo = x1.copy()
            if float(np.max(observed)) > 95.0:
                x1_fluo[7], x1_fluo[8] = 0.1, 570.0
            u9_0 = np.clip((x1_fluo - lower) / sp9, 0.0, 1.0)
            fit2 = least_squares(
                lambda u: residual(lower + u * sp9), u9_0, bounds=(np.zeros(9), np.ones(9)),
                x_scale="jac", max_nfev=150, ftol=1e-7, xtol=1e-7, gtol=1e-7,
            )
            if fit2.cost < fit1.cost:
                best_cost, best_x, best_ok, total_nfev = (
                    float(2.0 * fit2.cost), lower + fit2.x * sp9, bool(fit2.success), int(fit1.nfev + fit2.nfev),
                )
            else:
                best_cost, best_x, best_ok, total_nfev = (
                    float(2.0 * fit1.cost), x1, bool(fit1.success), int(fit1.nfev + fit2.nfev),
                )
            attempts.append({"converged": best_ok, "nfev": total_nfev, "objective": best_cost})
            solutions.append((best_cost, BackedGradientComponent(kind, tuple(best_x)), best_ok))
        else:
            sp = upper - lower
            u0 = np.clip((x0 - lower) / sp, 0.0, 1.0)
            fit = least_squares(
                lambda u: residual(lower + u * sp), u0, bounds=(np.zeros_like(u0), np.ones_like(u0)),
                x_scale="jac", max_nfev=150, ftol=1e-7, xtol=1e-7, gtol=1e-7,
            )
            obj = float(2.0 * fit.cost)
            attempts.append({"converged": bool(fit.success), "nfev": int(fit.nfev), "objective": obj})
            solutions.append((obj, BackedGradientComponent(kind, tuple(lower + fit.x * sp)), bool(fit.success)))
    _objective, component, converged = min(solutions, key=lambda item: item[0])
    return component, converged, attempts


def _summary(rows: Sequence[Mapping[str, Any]], predicted: np.ndarray) -> dict[str, Any]:
    observed = np.asarray([row["reflectance_percent_xyz"] for row in rows], dtype=np.float64)
    residual = predicted - observed
    des = delta_e_2000(km_relative_xyz_to_lab(observed / 100.0), km_relative_xyz_to_lab(predicted / 100.0))
    return {
        "rmse_pp": float(np.sqrt(np.mean(residual ** 2))),
        "channel_rmse_pp": np.sqrt(np.mean(residual ** 2, axis=0)).tolist(),
        "max_abs_error_pp": float(np.max(np.abs(residual))),
        "mean_delta_e00": float(np.mean(des)),
        "max_delta_e00": float(np.max(des)),
    }


def fit_backed_gradient_material(
    snapshot: Mapping[str, Any],
    reference: BackedGradientReference | Mapping[str, Any],
    *,
    progress: Callable[[str, float], None] | None = None,
    time_budget_seconds: float = 180.0,
) -> dict[str, Any]:
    """Fit all fourteen material readings against a frozen shared reference."""
    if not np.isfinite(time_budget_seconds) or time_budget_seconds <= 0:
        raise CoreValidationError("Fitting time allowance must be positive")
    reference = reference if isinstance(reference, BackedGradientReference) else BackedGradientReference.from_dict(reference)
    rows = _rows(snapshot)
    symbol = str(snapshot.get("material_symbol", "material"))
    kind = str(snapshot.get("material_kind") or ("white" if symbol == "W" else "black" if symbol == "K" else "color"))
    if kind not in ("white", "black", "color"):
        raise CoreValidationError("Choose a color, white, or black material")
    callback = progress or (lambda _stage, _fraction: None)
    deadline = time.monotonic() + time_budget_seconds
    model = BackedGradientMaterialModel(reference, snapshot.get("backing_components"))
    callback("fitting", 0.03)
    component, converged, attempts = _fit_component(model, kind, symbol, rows, deadline)
    predicted = _predict(model, component, rows)
    folds, held_predictions, held_rows = [], [], []
    for index, thickness in enumerate(THICKNESSES_MM):
        callback("checking", 0.2 + 0.7 * index / len(THICKNESSES_MM))
        training = [row for row in rows if row["overlay_mm"] != thickness]
        held = [row for row in rows if row["overlay_mm"] == thickness]
        folded, fold_converged, _attempts = _fit_component(model, kind, symbol, training, deadline)
        forecast = _predict(model, folded, held)
        folds.append({
            "held_overlay_mm": thickness,
            "converged": fold_converged,
            "training_record_ids": [row.get("record_id") for row in training],
            "held_record_ids": [row.get("record_id") for row in held],
            "predicted_percent_xyz": forecast.tolist(),
            **_summary(held, forecast),
        })
        held_rows.extend(held)
        held_predictions.extend(forecast)
    estimate = model.predict_backed(component, "W", 3.0)
    callback("complete", 1.0)
    return {
        "schema_version": "1.0",
        "kind": "lumina_box_backed_gradient_material_fit",
        **_source(snapshot),
        "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
        "algorithm_id": MATERIAL_FIT_ALGORITHM_ID,
        "objective_id": SPECTRAL_SMOOTH_OBJECTIVE_ID,
        "component": component.to_dict(),
        "reference": reference.to_dict(),
        "status": "complete" if converged else "not_converged",
        "converged": converged,
        "attempts": attempts,
        "estimated_rgb": km_relative_xyz_to_srgb_uint8(estimate / 100.0).tolist(),
        "estimated_xyz": (estimate / 100.0).tolist(),
        **_summary(rows, predicted),
        "sample_predictions": [
            {
                "record_id": row.get("record_id"),
                "backing": row["backing"],
                "overlay_mm": row["overlay_mm"],
                "measured_percent_xyz": row["reflectance_percent_xyz"],
                "predicted_percent_xyz": values.tolist(),
            }
            for row, values in zip(rows, predicted, strict=True)
        ],
        "cv": {
            "reference_fixed": True,
            "whole_thickness_paired": True,
            "converged": all(fold["converged"] for fold in folds),
            "folds": folds,
            **_summary(held_rows, np.asarray(held_predictions)),
        },
    }


def fit_backed_gradient_reference(
    snapshot: Mapping[str, Any],
    *,
    progress: Callable[[str, float], None] | None = None,
    time_budget_seconds: float = 300.0,
) -> dict[str, Any]:
    """Initialize W/K strengths before sequential material collection refines them."""
    if not np.isfinite(time_budget_seconds) or time_budget_seconds <= 0:
        raise CoreValidationError("Fitting time allowance must be positive")
    prepared = joint.shared._prepare(dict(snapshot), True)
    if set(prepared.present) != {"W", "K"}:
        raise CoreValidationError("A backing calibration contains only its white and black materials")
    expected = {(symbol, thickness) for symbol in ("W", "K") for thickness in THICKNESSES_MM}
    if {(row["material_symbol"], row["overlay_mm"]) for row in prepared.training} != expected:
        raise CoreValidationError("Complete all seven white-on-black and black-on-white samples")
    bare_w_trans = _bare_white_transmittance(prepared.controls)
    callback = progress or (lambda _stage, _fraction: None)
    deadline = time.monotonic() + time_budget_seconds
    callback("fitting", 0.02)
    operator, attempts = _reference_initialization(
        prepared, prepared.training, deadline, bare_white_transmittance=bare_w_trans,
    )
    folds, held_rows, held_predictions = [], [], []
    for index, thickness in enumerate(THICKNESSES_MM):
        callback("checking", 0.2 + 0.7 * index / len(THICKNESSES_MM))
        training = [row for row in prepared.training if row["overlay_mm"] != thickness]
        held = [row for row in prepared.training if row["overlay_mm"] == thickness]
        controls = [row for row in prepared.controls if row["overlay_mm"] != thickness]
        fold_model, _attempts = _reference_initialization(
            prepared, training, deadline, bare_white_transmittance=_bare_white_transmittance(controls),
        )
        forecast = joint._predict(fold_model, held)
        folds.append({
            "held_overlay_mm": thickness,
            "converged": bool(joint._best_attempt(_attempts)["success"]),
            **_summary(held, forecast),
        })
        held_rows.extend(held)
        held_predictions.extend(forecast)
    cv = {
        "folds": folds,
        "converged": all(fold["converged"] for fold in folds),
        **_summary(held_rows, np.asarray(held_predictions)),
    }
    predicted = joint._predict(operator, prepared.training)
    source = {
        **_source(snapshot),
        "samples": deepcopy(snapshot["samples"]),
        "backing_samples": deepcopy(snapshot["samples"]),
        "backing_id": snapshot.get("dataset_id"),
        "materials": {symbol: snapshot.get("materials", {}).get(symbol, symbol) for symbol in ("W", "K")},
        "capture_history": deepcopy(snapshot.get("capture_history", [])),
        "calibration_stage": "bootstrap",
        "established": True,
    }
    reference = _versioned_reference(reference_from_parameters(operator.to_parameters(), source=source))
    best = joint._best_attempt(attempts)
    callback("complete", 1.0)
    return {
        "schema_version": "1.0",
        "kind": "lumina_box_backed_gradient_reference_fit",
        **_source(snapshot),
        "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
        "algorithm_id": REFERENCE_FIT_ALGORITHM_ID,
        "objective_id": SPECTRAL_SMOOTH_OBJECTIVE_ID,
        "reference": reference.to_dict(),
        "status": "complete" if best["success"] else "not_converged",
        "converged": bool(best["success"]),
        "attempts": attempts,
        "cv": cv,
        **_summary(prepared.training, predicted),
    }


def _reference_initialization(
    prepared: joint.shared._Prepared,
    rows: list[dict[str, Any]],
    deadline: float,
    *,
    bare_white_transmittance: np.ndarray | None = None,
) -> tuple[joint.BackedGradientTransport, list[dict[str, Any]]]:
    slices = joint._slices(prepared.present)
    observed_r = np.asarray([row["reflectance_percent_xyz"] for row in rows], dtype=np.float64)
    observed_lab = km_relative_xyz_to_lab(observed_r / 100.0)
    kw_indices = [idx for idx, row in enumerate(rows) if row["material_symbol"] == "K" and row["backing"] == "W"]
    kw_t_idx = []
    kw_t_obs = []
    for idx in kw_indices:
        t_val = _extract_transmittance_xyz(rows[idx])
        if t_val is not None:
            kw_t_idx.append(idx)
            kw_t_obs.append(t_val)
    kw_t_arr = np.stack(kw_t_obs) if kw_t_obs else np.empty((0, 3), dtype=np.float64)
    kw_t_scale = np.maximum(kw_t_arr, 0.3) if kw_t_obs else np.empty((0, 3), dtype=np.float64)
    bare_w_scale = np.maximum(bare_white_transmittance, 0.5) if bare_white_transmittance is not None else None
    n_res = 2 * observed_r.size + len(kw_t_idx) * 3 + (3 if bare_white_transmittance is not None else 0)

    low, high = joint._bounds(prepared.present)
    k_start = slices["K"].start
    high[k_start + 2] = min(float(high[k_start + 2]), float(np.log(1.0)))
    low[k_start + 4] = max(float(low[k_start + 4]), 0.0)
    span = high - low

    def residual(values: np.ndarray) -> np.ndarray:
        joint.shared._deadline_check(deadline)
        try:
            model = joint._operator(prepared, values, smooth=True)
            pred_r = joint._predict(model, rows)
            parts = [
                ((pred_r - observed_r) / 100.0).ravel(),
                (_LAB_RESIDUAL_WEIGHT * (km_relative_xyz_to_lab(pred_r / 100.0) - observed_lab) / 100.0).ravel(),
            ]
            if kw_t_idx:
                pred_kt = model.predict_transmittance_backed(
                    "K", "W", np.array([rows[i]["overlay_mm"] for i in kw_t_idx], dtype=np.float64),
                )
                parts.append((0.02 * (pred_kt - kw_t_arr) / kw_t_scale).ravel())
            if bare_white_transmittance is not None:
                pred_wt = model.predict_transmittance_backed("W", "W", 3.0)
                parts.append((0.04 * (pred_wt - bare_white_transmittance) / bare_w_scale).ravel())
            return np.concatenate(parts)
        except (CoreValidationError, FloatingPointError, np.linalg.LinAlgError):
            return np.full(n_res, 10.0, dtype=np.float64)

    attempts, candidates = [], []
    for seed in range(2):
        v0 = np.clip(joint._initial(prepared.present, seed), low, high)
        u0 = np.clip((v0 - low) / span, 0.0, 1.0)
        sol = least_squares(
            lambda u: residual(low + u * span), u0,
            bounds=(np.zeros_like(u0), np.ones_like(u0)), x_scale="jac",
            max_nfev=150, ftol=1e-7, xtol=1e-7, gtol=1e-7,
        )
        vector = low + sol.x * span
        model = joint._operator(prepared, vector, smooth=True)
        rmse = _summary(rows, joint._predict(model, rows))["rmse_pp"]
        objective = float(2.0 * sol.cost)
        status = {"success": bool(sol.success), "nfev": int(sol.nfev), "message": str(sol.message)}
        attempts.append({"seed": seed, **status, "rmse_pp": rmse, "regularized_objective_sse": objective})
        candidates.append((objective, model))
    return min(candidates, key=lambda item: item[0])[1], attempts


class _GroupProblem:
    def __init__(self, snapshot: Mapping[str, Any]) -> None:
        self.reference = BackedGradientReference.from_dict(snapshot["reference"])
        self.materials = list(snapshot["materials"])
        if not self.materials:
            raise CoreValidationError("A joint fit needs at least one collected material")
        self.keys = [f"{entry['dataset_id']}:{entry['material_symbol']}" for entry in self.materials]
        if len(set(self.keys)) != len(self.keys):
            raise CoreValidationError("Each material may appear only once in a backing group")
        self.backing_samples = list(snapshot["backing_samples"])
        prepared = joint.shared._prepare(
            {
                "reference_anchors": dict(self.reference.anchors),
                "conditions": {"total_mm": 3.0, "observation_face": "bed_contact", "diffuser_removed": True},
                "samples": self.backing_samples,
            },
            True,
        )
        expected = {(symbol, thickness) for symbol in ("W", "K") for thickness in THICKNESSES_MM}
        if {(row["material_symbol"], row["overlay_mm"]) for row in prepared.training} != expected:
            raise CoreValidationError("A backing group needs all seven opposite-backing samples")
        self.backing_rows = prepared.training
        self.material_rows = [_rows(entry) for entry in self.materials]
        self.rows = [*self.backing_rows, *(row for rows in self.material_rows for row in rows)]
        self.material_indices = np.array(
            [-1] * len(self.backing_rows)
            + [index for index, rows in enumerate(self.material_rows) for _row in rows],
            dtype=int,
        )
        self.seed_symbols = ["W", "K"]
        self.slices: list[slice] = []
        self.kinds: list[str] = []
        self.backing_roles: list[str | None] = []
        self._working_reference_key: tuple[float, ...] | None = None
        self._working_model: BackedGradientMaterialModel | None = None
        offset = 10
        for entry in self.materials:
            symbol = entry["material_symbol"]
            kind = entry.get("material_kind") or ("white" if symbol == "W" else "black" if symbol == "K" else "color")
            role = entry.get("backing_role")
            if role not in (None, "W", "K") or (role is not None and kind != ("white" if role == "W" else "black")):
                raise CoreValidationError("A shared backing material must retain its white or black role")
            self.backing_roles.append(role)
            if kind not in ("white", "black", "color"):
                raise CoreValidationError("Unsupported material parameter family")
            seed = _seed_symbol(kind, symbol)
            size = 5 if kind in ("white", "black") else 9
            self.kinds.append(kind)
            if role is not None:
                self.slices.append(slice(0, 5) if role == "W" else slice(5, 10))
            else:
                self.slices.append(slice(offset, offset + size))
                self.seed_symbols.append(seed)
                offset += size
        bounds = [joint._bounds((symbol,)) for symbol in self.seed_symbols]
        self.bounds = tuple(np.concatenate([bound[index] for bound in bounds]) for index in range(2))
        self.observed = np.asarray([row["reflectance_percent_xyz"] for row in self.rows], dtype=np.float64)
        self.observed_lab = km_relative_xyz_to_lab(self.observed / 100.0)
        self.training_indices = np.flatnonzero(
            np.array([index == -1 or self.backing_roles[index] is None for index in self.material_indices])
        )

        # Extract optional W-backed transmittance observations aligned by row index.
        self.row_transmittance: list[np.ndarray | None] = []
        self.row_t_weight = np.zeros(len(self.rows), dtype=np.float64)
        for row_idx, row in enumerate(self.rows):
            if row["backing"] != "W":
                self.row_transmittance.append(None)
                continue
            t_val = _extract_transmittance_xyz(row)
            self.row_transmittance.append(t_val)
            if t_val is not None:
                mat_i = int(self.material_indices[row_idx])
                is_black = (mat_i == -1 and row["material_symbol"] == "K") or (
                    mat_i >= 0 and self.kinds[mat_i] == "black"
                )
                self.row_t_weight[row_idx] = 0.02 if is_black else 0.015

        control_pool = [
            *self.backing_samples,
            *(self.reference.source.get("samples", []) if isinstance(self.reference.source, Mapping) else ()),
            *(self.reference.source.get("backing_samples", []) if isinstance(self.reference.source, Mapping) else ()),
            *snapshot.get("backing_controls", []),
        ]
        self.bare_white_transmittance = _bare_white_transmittance(control_pool)
        self.bare_white_t_scale = (
            np.maximum(self.bare_white_transmittance, 0.5)
            if self.bare_white_transmittance is not None else None
        )

    def operator(self, vector: np.ndarray) -> tuple[BackedGradientMaterialModel, list[BackedGradientComponent]]:
        reference_key = tuple(vector[:10])
        if reference_key != self._working_reference_key:
            reference = BackedGradientReference(
                "working",
                BackedGradientComponent("white", tuple(vector[:5])),
                BackedGradientComponent("black", tuple(vector[5:10])),
                self.reference.anchors,
            )
            self._working_model = BackedGradientMaterialModel(reference)
            self._working_reference_key = reference_key
        model = self._working_model
        return model, [
            BackedGradientComponent(kind, tuple(vector[part]))
            for kind, part in zip(self.kinds, self.slices, strict=True)
        ]

    def predict(
        self, vector: np.ndarray, indices: np.ndarray, *, with_transmittance: bool = False,
    ) -> np.ndarray | tuple[np.ndarray, np.ndarray]:
        model, components = self.operator(vector)
        predicted = np.empty((len(indices), 3), dtype=np.float64)
        pred_t = np.zeros((len(indices), 3), dtype=np.float64) if with_transmittance else None
        for material_index in range(-1, len(self.materials)):
            positions = np.flatnonzero(self.material_indices[indices] == material_index)
            if not positions.size:
                continue
            selected_rows = [self.rows[int(indices[position])] for position in positions]
            if material_index >= 0:
                if pred_t is not None:
                    w_pos = [i for i, row in enumerate(selected_rows) if self.row_transmittance[int(indices[positions[i]])] is not None]
                    pr, pt = _predict_with_transmittance(model, components[material_index], selected_rows, w_pos)
                    predicted[positions] = pr
                    if w_pos:
                        pred_t[positions[w_pos]] = pt
                else:
                    predicted[positions] = _predict(model, components[material_index], selected_rows)
            else:
                for symbol, component in (("W", model.reference.white), ("K", model.reference.black)):
                    own = [i for i, row in enumerate(selected_rows) if row["material_symbol"] == symbol]
                    if not own:
                        continue
                    own_rows = [selected_rows[i] for i in own]
                    if pred_t is not None:
                        w_pos = [
                            i for i, row in enumerate(own_rows)
                            if self.row_transmittance[int(indices[positions[own[i]]])] is not None
                        ]
                        pr, pt = _predict_with_transmittance(model, component, own_rows, w_pos)
                        predicted[positions[own]] = pr
                        if w_pos:
                            pred_t[positions[[own[i] for i in w_pos]]] = pt
                    else:
                        predicted[positions[own]] = _predict(model, component, own_rows)
        return (predicted, pred_t) if pred_t is not None else predicted

    def residual(self, vector: np.ndarray, rows: np.ndarray) -> np.ndarray:
        t_pos = np.flatnonzero(self.row_t_weight[rows] > 0.0)
        if t_pos.size or self.bare_white_transmittance is not None:
            pred_r, pred_t = self.predict(vector, rows, with_transmittance=True)
        else:
            pred_r = self.predict(vector, rows)
            pred_t = None
        parts = [
            ((pred_r - self.observed[rows]) / 100.0).ravel(),
            (_LAB_RESIDUAL_WEIGHT * (km_relative_xyz_to_lab(pred_r / 100.0) - self.observed_lab[rows]) / 100.0).ravel(),
        ]
        if t_pos.size and pred_t is not None:
            obs_t = np.stack([self.row_transmittance[int(rows[p])] for p in t_pos])
            weights_t = self.row_t_weight[rows[t_pos]][:, None]
            scale_t = np.where(weights_t > 0.018, np.maximum(obs_t, 0.3), np.maximum(obs_t, 0.5))
            parts.append((weights_t * (pred_t[t_pos] - obs_t) / scale_t).ravel())
        if self.bare_white_transmittance is not None:
            model, _ = self.operator(vector)
            _, pred_wt = model.predict_backed_with_transmittance(model.reference.white, "W", 3.0)
            parts.append((0.04 * (pred_wt - self.bare_white_transmittance) / self.bare_white_t_scale).ravel())
        for kind, part in zip(self.kinds, self.slices, strict=True):
            if kind == "color":
                parts.append(SPECTRAL_CURVATURE_WEIGHT * np.diff(vector[part][:4], n=2))
                parts.append(np.array([SPECTRAL_FLUORESCENCE_WEIGHT * vector[part][7]], dtype=np.float64))
        return np.concatenate(parts)

    def optimize(
        self, initial: np.ndarray, rows: np.ndarray, coordinates: np.ndarray,
        deadline: float, evaluations: int = 250, tol: float = 1e-6,
    ) -> tuple[np.ndarray, Any]:
        lb, ub = self.bounds[0][coordinates], self.bounds[1][coordinates]
        span = ub - lb
        u0 = np.clip((initial[coordinates] - lb) / span, 0.0, 1.0)
        unit_bounds = (np.zeros_like(u0), np.ones_like(u0))
        pattern = self.jacobian_pattern(rows)[:, coordinates]
        structure = (pattern, group_columns(pattern))
        n_res = int(pattern.shape[0])

        def residual(u_values: np.ndarray) -> np.ndarray:
            joint.shared._deadline_check(deadline)
            vector = initial.copy()
            vector[coordinates] = lb + u_values * span
            try:
                return self.residual(vector, rows)
            except (CoreValidationError, FloatingPointError, np.linalg.LinAlgError):
                return np.full(n_res, 10.0, dtype=np.float64)

        def jacobian(u_values: np.ndarray) -> np.ndarray:
            return approx_derivative(residual, u_values, method="2-point", bounds=unit_bounds, sparsity=structure).toarray()

        fit = least_squares(
            residual, u0, bounds=unit_bounds, jac=jacobian,
            x_scale="jac", max_nfev=evaluations, ftol=tol, xtol=tol, gtol=tol,
        )
        vector = initial.copy()
        vector[coordinates] = lb + fit.x * span
        return vector, fit

    def jacobian_pattern(self, rows: np.ndarray) -> np.ndarray:
        t_pos = np.flatnonzero(self.row_t_weight[rows] > 0.0)
        bare_w_count = 3 if self.bare_white_transmittance is not None else 0
        prior_count = 3 * self.kinds.count("color")
        n_r = len(rows) * 3
        n_t = len(t_pos) * 3
        total_rows = 2 * n_r + n_t + bare_w_count + prior_count
        pattern = np.zeros((total_rows, len(self.bounds[0])), dtype=bool)
        # Reflectance XYZ and Lab depend on W+K (:10) and owning independent material.
        pattern[: 2 * n_r, :10] = True
        if n_t:
            pattern[2 * n_r : 2 * n_r + n_t, :10] = True
        if bare_w_count:
            pattern[2 * n_r + n_t : 2 * n_r + n_t + bare_w_count, :5] = True

        for index, (kind, part) in enumerate(zip(self.kinds, self.slices, strict=True)):
            if self.backing_roles[index] is not None:
                continue
            positions = np.flatnonzero(self.material_indices[rows] == index)
            if positions.size:
                data_positions = (positions[:, None] * 3 + np.arange(3)).ravel()
                pattern[data_positions, part] = True
                pattern[n_r + data_positions, part] = True
            t_local = np.flatnonzero(self.material_indices[rows[t_pos]] == index)
            if t_local.size:
                t_rows = 2 * n_r + (t_local[:, None] * 3 + np.arange(3)).ravel()
                pattern[t_rows, part] = True

        prior_row = 2 * n_r + n_t + bare_w_count
        for kind, part in zip(self.kinds, self.slices, strict=True):
            if kind == "color":
                pattern[prior_row : prior_row + 2, part.start : part.start + 4] = True
                pattern[prior_row + 2, part.start + 7] = True
                prior_row += 3
        return pattern

    def fit(
        self, rows: np.ndarray, deadline: float, *, tol: float = 1e-6, joint_evaluations: int = 250,
    ) -> tuple[np.ndarray, list[dict[str, Any]]]:
        attempts, candidates = [], []
        for seed in range(2):
            vector = np.concatenate([_component_initial(symbol, seed) for symbol in self.seed_symbols])
            backing_rows = rows[self.material_indices[rows] == -1]
            vector, _fit = self.optimize(vector, backing_rows, np.array([2, 5, 6]), deadline, 30, tol=tol)
            vector, _fit = self.optimize(vector, backing_rows, np.arange(10), deadline, 80, tol=tol)
            for index, part in enumerate(self.slices):
                if self.backing_roles[index] is not None:
                    continue
                own = rows[self.material_indices[rows] == index]
                vector, _fit = self.optimize(vector, own, np.arange(part.start, part.stop), deadline, 60, tol=tol)
            vector, fit = self.optimize(vector, rows, np.arange(len(vector)), deadline, joint_evaluations, tol=tol)
            attempts.append({"converged": bool(fit.success), "nfev": int(fit.nfev), "objective": float(2.0 * fit.cost)})
            candidates.append((float(2.0 * fit.cost), vector))
        return min(candidates, key=lambda item: item[0])[1], attempts


def fit_backed_gradient_material_group(
    snapshot: Mapping[str, Any],
    *,
    progress: Callable[[str, float], None] | None = None,
    time_budget_seconds: float = 600.0,
) -> dict[str, Any]:
    """Refine a backing group as individually collected materials become available."""
    if not np.isfinite(time_budget_seconds) or time_budget_seconds <= 0:
        raise CoreValidationError("Fitting time allowance must be positive")
    problem = _GroupProblem(snapshot)
    callback = progress or (lambda _stage, _fraction: None)
    deadline = time.monotonic() + time_budget_seconds
    indices = np.arange(len(problem.rows))
    callback("fitting", 0.02)
    vector, attempts = problem.fit(problem.training_indices, deadline)
    model, components = problem.operator(vector)
    forecast = problem.predict(vector, indices)
    folds = []
    held_predictions = np.empty_like(forecast)
    for index, thickness in enumerate(THICKNESSES_MM):
        callback("checking", 0.2 + 0.7 * index / len(THICKNESSES_MM))
        mask = np.asarray([row["overlay_mm"] == thickness for row in problem.rows])
        held_vector, fold_attempts = problem.fit(
            problem.training_indices[~mask[problem.training_indices]], deadline,
        )
        held_predictions[mask] = problem.predict(held_vector, indices[mask])
        scored = problem.training_indices[mask[problem.training_indices]]
        folds.append({
            "held_overlay_mm": thickness,
            "attempts": fold_attempts,
            "converged": bool(min(fold_attempts, key=lambda attempt: attempt["objective"])["converged"]),
            **_summary([problem.rows[position] for position in scored], held_predictions[scored]),
            "training_record_ids": [
                problem.rows[position].get("record_id")
                for position in problem.training_indices if not mask[position]
            ],
            "held_record_ids": [
                row.get("record_id") for row, held in zip(problem.rows, mask, strict=True) if held
            ],
        })
    original_source = dict(problem.reference.source)
    independent_materials = {key for key, kind in zip(problem.keys, problem.kinds, strict=True) if kind == "color"}
    source = {
        **original_source,
        "backing_id": original_source.get("backing_id") or original_source.get("dataset_id") or problem.reference.reference_id,
        "group_input_hash": snapshot.get("input_hash"),
        "backing_samples": deepcopy(problem.backing_samples),
        "material_inputs": [{**_source(entry), "samples": deepcopy(entry["samples"])} for entry in problem.materials],
        "calibration_stage": "joint",
        "established": len(independent_materials) >= 3,
        "established_role": "prefer_fixed_reference_for_subsequent_fits_not_accuracy_acceptance",
    }
    reference = _versioned_reference(reference_from_parameters(model._reporter.to_parameters(), source=source))
    converged = min(attempts, key=lambda attempt: attempt["objective"])["converged"]
    fits = {}
    for index, (entry, component, key) in enumerate(zip(problem.materials, components, problem.keys, strict=True)):
        positions = np.flatnonzero(problem.material_indices == index)
        rows = problem.material_rows[index]
        estimate = model.predict_backed(component, "W", 3.0) / 100.0
        fits[key] = {
            "schema_version": "1.0",
            "kind": "lumina_box_backed_gradient_material_fit",
            **_source(entry),
            "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
            "algorithm_id": GROUP_FIT_ALGORITHM_ID,
            "objective_id": SPECTRAL_SMOOTH_OBJECTIVE_ID,
            "component": component.to_dict(),
            "reference": reference.to_dict(),
            "converged": converged,
            "status": "complete" if converged else "not_converged",
            "estimated_xyz": estimate.tolist(),
            "estimated_rgb": km_relative_xyz_to_srgb_uint8(estimate).tolist(),
            **_summary(rows, forecast[positions]),
            "sample_predictions": [
                {
                    "record_id": row.get("record_id"),
                    "backing": row["backing"],
                    "overlay_mm": row["overlay_mm"],
                    "measured_percent_xyz": row["reflectance_percent_xyz"],
                    "predicted_percent_xyz": values.tolist(),
                }
                for row, values in zip(rows, forecast[positions], strict=True)
            ],
            "cv": {
                "reference_fixed": False,
                "whole_thickness_paired": True,
                "folds": folds,
                "converged": all(fold["converged"] for fold in folds),
                **_summary(rows, held_predictions[positions]),
            },
        }
    callback("complete", 1.0)
    return {
        "kind": "lumina_box_backed_gradient_group_fit",
        "algorithm_id": GROUP_FIT_ALGORITHM_ID,
        "input_hash": snapshot.get("input_hash"),
        "reference": reference.to_dict(),
        "material_fits": fits,
        "status": "complete" if converged else "not_converged",
        "converged": converged,
        "attempts": attempts,
        "cv": {
            "reference_fixed": False,
            "whole_thickness_paired": True,
            "folds": folds,
            "converged": all(fold["converged"] for fold in folds),
            **_summary(
                [problem.rows[index] for index in problem.training_indices],
                held_predictions[problem.training_indices],
            ),
        },
        **_summary(
            [problem.rows[index] for index in problem.training_indices],
            forecast[problem.training_indices],
        ),
    }
