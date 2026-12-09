"""Independent material components using 6-stream spectral RTE optical physics.
独立耗材组件，使用第四版六流离散纵坐标黑白底光谱传输。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from functools import lru_cache
import hashlib
import json
from types import MappingProxyType
from typing import Any, Literal, Mapping, Sequence

import numpy as np

from core.backed_gradient_recipe_kernel import evaluate_backed_single_fluo_compiled, predict_six_stream_batched
from core.backed_gradient_six_stream import (
    EigenSystemData,
    FLUORESCENCE_MAX_STEP_MM,
    combine_single_with_rear,
    combine_two_with_rear,
    evaluate_0_transmittance,
    evaluate_45_0_radiance,
    evaluate_stack_latent_xyz,
    load_six_stream_quadrature,
    material_eigen_system,
    slab_rt_from_eigen,
)
from core.backed_gradient_smooth import BackedGradientSmoothTransport, SPECTRAL_SMOOTH_MODEL_ID
from core.backed_gradient_transport import _expand_material_spectra, _validate_coefficients
from core.errors import CoreValidationError

BACKED_GRADIENT_PROTOCOL_ID = "lumina_box_backed_gradient/v1"
_KIND_SYMBOL = {"color": "R", "white": "W", "black": "K"}


@dataclass(frozen=True)
class BackedGradientComponent:
    """One material's coefficients, independent of palette slot or backing role.
    单个耗材的系数，与调色板槽位和背板身份无关。
    """

    kind: Literal["color", "white", "black"]
    coefficients: tuple[float, ...]

    def __post_init__(self) -> None:
        if self.kind not in _KIND_SYMBOL:
            raise CoreValidationError("Choose a color, white, or black material")
        values = _validate_coefficients(_KIND_SYMBOL[self.kind], self.coefficients)
        object.__setattr__(self, "coefficients", tuple(float(value) for value in values))

    def to_dict(self) -> dict[str, Any]:
        """Serialize one portable component."""
        return {"kind": self.kind, "coefficients": list(self.coefficients)}

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> BackedGradientComponent:
        """Restore one component."""
        try:
            return cls(payload["kind"], tuple(payload["coefficients"]))
        except (KeyError, TypeError, ValueError) as error:
            raise CoreValidationError("Invalid backed-gradient material coefficients") from error


@dataclass(frozen=True)
class BackedGradientReference:
    """Reusable physical backings and a common measured observation scale.
    可复用的实体背板和共同实测观测尺度。
    """

    reference_id: str
    white: BackedGradientComponent
    black: BackedGradientComponent
    anchors: Mapping[str, Sequence[float]]
    source: Mapping[str, Any] = field(default_factory=dict, compare=False, hash=False)

    def __post_init__(self) -> None:
        if not self.reference_id or self.white.kind != "white" or self.black.kind != "black":
            raise CoreValidationError("A backing calibration needs its saved white and black materials")
        try:
            anchors = {key: tuple(float(v) for v in self.anchors[key]) for key in ("W", "K")}
            values = np.asarray([anchors["W"], anchors["K"]])
        except (KeyError, TypeError, ValueError) as error:
            raise CoreValidationError("A backing calibration needs both bare XYZ references") from error
        if (values.shape != (2, 3) or not np.isfinite(values).all() or np.any(values < 0)
                or np.any(values[0] <= values[1])):
            raise CoreValidationError("Bare white XYZ must exceed finite nonnegative bare black XYZ")
        object.__setattr__(self, "anchors", MappingProxyType(anchors))
        object.__setattr__(self, "source", MappingProxyType(json.loads(json.dumps(dict(self.source), allow_nan=False))))

    def to_dict(self) -> dict[str, Any]:
        """Export a self-contained calibration."""
        return {
            "schema_version": "1.0",
            "model_id": SPECTRAL_SMOOTH_MODEL_ID,
            "reference_id": self.reference_id,
            "white": self.white.to_dict(),
            "black": self.black.to_dict(),
            "anchors": {key: list(value) for key, value in self.anchors.items()},
            "source": json.loads(json.dumps(dict(self.source), allow_nan=False)),
        }

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> BackedGradientReference:
        """Restore the saved physical calibration."""
        try:
            if payload["model_id"] != SPECTRAL_SMOOTH_MODEL_ID or payload["schema_version"] != "1.0":
                raise CoreValidationError("Unsupported backed-gradient calibration")
            return cls(
                payload["reference_id"],
                BackedGradientComponent.from_dict(payload["white"]),
                BackedGradientComponent.from_dict(payload["black"]),
                payload["anchors"],
                payload.get("source", {}),
            )
        except (KeyError, TypeError, ValueError) as error:
            raise CoreValidationError("Incomplete backed-gradient calibration") from error


def reference_from_parameters(
    parameters: Mapping[str, Any], *, source: Mapping[str, Any] | None = None,
) -> BackedGradientReference:
    """Freeze the W/K calibration of an existing complete v4 result."""
    model = BackedGradientSmoothTransport.from_parameters(parameters)
    white = BackedGradientComponent("white", tuple(model.coefficients["W"]))
    black = BackedGradientComponent("black", tuple(model.coefficients["K"]))
    anchors = {key: values.tolist() for key, values in model.anchors.items()}
    identity = {"model_id": SPECTRAL_SMOOTH_MODEL_ID, "white": white.to_dict(), "black": black.to_dict(), "anchors": anchors}
    digest = hashlib.sha256(json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    provenance = dict(source or {})
    provenance.setdefault("calibration_stage", "joint")
    provenance.setdefault("established", True)
    return BackedGradientReference(digest, white, black, anchors, provenance)


def component_from_parameters(parameters: Mapping[str, Any], material_symbol: str) -> BackedGradientComponent:
    """Extract a material without refitting."""
    model = BackedGradientSmoothTransport.from_parameters(parameters)
    if material_symbol not in model.coefficients:
        raise CoreValidationError("Material is missing from the saved fit")
    kind = "white" if material_symbol == "W" else "black" if material_symbol == "K" else "color"
    return BackedGradientComponent(kind, tuple(model.coefficients[material_symbol]))


@lru_cache(maxsize=256)
def _spectra(component: BackedGradientComponent) -> tuple[np.ndarray, np.ndarray, float, float, float, np.ndarray]:
    values = np.asarray(component.coefficients, dtype=np.float64)
    return _expand_material_spectra(component.kind, values)


@lru_cache(maxsize=256)
def _cached_eigen(component: BackedGradientComponent) -> EigenSystemData:
    absorption, scattering, asymmetry_g, _, _, _ = _spectra(component)
    return material_eigen_system(absorption, scattering, asymmetry_g)


@lru_cache(maxsize=256)
def _cached_slab_rt(
    component: BackedGradientComponent, shape: tuple[int, ...], values: tuple[float, ...],
) -> tuple[np.ndarray, np.ndarray]:
    eig = _cached_eigen(component)
    thickness = np.asarray(values, dtype=np.float64).reshape(shape)
    r_mat, t_mat = slab_rt_from_eigen(eig, thickness)
    r_mat.setflags(write=False)
    t_mat.setflags(write=False)
    return r_mat, t_mat


def _slab_rt(component: BackedGradientComponent, thickness: float | np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    values = np.asarray(thickness, dtype=float)
    return _cached_slab_rt(component, values.shape, tuple(values.ravel()))


class BackedGradientMaterialModel:
    """Compose independently saved materials by slot with one shared observation map.
    按槽位组合独立耗材，只应用一次共同观测映射。
    """

    def __init__(
        self, reference: BackedGradientReference,
        backings: Mapping[str, BackedGradientComponent | Mapping[str, Any]] | None = None,
    ) -> None:
        self.reference = reference
        if backings is None:
            actual_backings = {"W": reference.white, "K": reference.black}
        else:
            if not isinstance(backings, Mapping) or set(backings) != {"W", "K"}:
                raise CoreValidationError("Choose the actual white and black backing materials")
            actual_backings = {
                role: value if isinstance(value, BackedGradientComponent) else BackedGradientComponent.from_dict(value)
                for role, value in backings.items()
            }
        self.backings = MappingProxyType(actual_backings)
        self._reporter = BackedGradientSmoothTransport(
            {"W": reference.white.coefficients, "K": reference.black.coefficients},
            reference.anchors, fitted_materials=("W", "K"),
        )
        self._backing_rt_cache: dict[tuple[str, tuple[int, ...], tuple[float, ...]], tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
        self._backed_pred_cache: dict[tuple[BackedGradientComponent, str, tuple[float, ...]], np.ndarray] = {}
        self._backed_trans_cache: dict[tuple[BackedGradientComponent, str, tuple[float, ...]], np.ndarray] = {}

    def _backing_slab_and_rear(
        self, backing: str, overlay_thickness: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        key = (backing, overlay_thickness.shape, tuple(overlay_thickness.ravel()))
        if key not in self._backing_rt_cache:
            material = self.backings[backing]
            r_bak, t_bak = _slab_rt(material, 3.0 - overlay_thickness)
            r_rear, t_rear = combine_single_with_rear(r_bak, t_bak)
            self._backing_rt_cache[key] = (r_bak, t_bak, r_rear, t_rear)
        return self._backing_rt_cache[key]

    def predict_backed(
        self, component: BackedGradientComponent, backing: str,
        overlay_mm: float | np.ndarray,
    ) -> np.ndarray:
        """Predict an overlay on its actual three-minus-overlay backing in native percent XYZ."""
        thickness = np.asarray(overlay_mm, dtype=float)
        if backing not in ("W", "K") or not np.isfinite(thickness).all() or np.any(thickness < 0) or np.any(thickness > 3.0):
            raise CoreValidationError("Overlay thickness must remain within the three-mm black/white sample")
        scalar = thickness.ndim == 0
        flat_d = np.atleast_1d(thickness.ravel())
        cache_key = (component, backing, tuple(float(x) for x in flat_d))
        cached = self._backed_pred_cache.get(cache_key)
        if cached is not None:
            return cached[0].copy() if scalar else cached.reshape(*thickness.shape, 3).copy()
        _, _, _, eta, _, em_spec = _spectra(component)
        if eta <= 1e-8:
            r_top, t_top = _slab_rt(component, flat_d)
            r_bak, t_bak, _, _ = self._backing_slab_and_rear(backing, flat_d)
            r_tot, _ = combine_two_with_rear(r_top, t_top, r_bak, t_bak)
            _, latent = evaluate_45_0_radiance(r_tot)
        elif evaluate_backed_single_fluo_compiled is not None:
            quad = load_six_stream_quadrature()
            t_in_last = float(quad.t_internal[-1])
            r_top_all, t_top_all = _slab_rt(component, flat_d)
            _, _, r_rear_all, _ = self._backing_slab_and_rear(backing, flat_d)
            latent = np.empty((len(flat_d), 3), dtype=np.float64)
            for idx, thick in enumerate(flat_d):
                thick_f = float(thick)
                if thick_f <= 0.0:
                    _, latent[idx] = evaluate_45_0_radiance(r_rear_all[idx])
                else:
                    n_sub = (
                        max(1, int(np.ceil(thick_f / FLUORESCENCE_MAX_STEP_MM)))
                        if thick_f > FLUORESCENCE_MAX_STEP_MM else 1
                    )
                    sub_r, sub_t = _slab_rt(component, thick_f / n_sub)
                    latent[idx] = evaluate_backed_single_fluo_compiled(
                        r_top_all[idx], t_top_all[idx], sub_r, sub_t, n_sub,
                        r_rear_all[idx], quad.r_internal, t_in_last,
                        quad.incident_45, quad.flux_weights, quad.weights_xyz,
                        float(eta), em_spec, quad.blue_mask,
                    )
        else:
            eig_top = _cached_eigen(component)
            eig_bak = _cached_eigen(self.backings[backing])
            latent = np.empty((len(flat_d), 3), dtype=np.float64)
            for idx, thick in enumerate(flat_d):
                if thick <= 0.0:
                    r_b, t_b = slab_rt_from_eigen(eig_bak, 3.0)
                    _, latent[idx] = evaluate_45_0_radiance(combine_single_with_rear(r_b, t_b)[0])
                else:
                    latent[idx], _ = evaluate_stack_latent_xyz(
                        [eig_top], [float(thick)], [eta], [em_spec], eig_bak, 3.0 - float(thick),
                    )
        reported = self._reporter._report_latent(latent)
        if len(self._backed_pred_cache) >= 256:
            self._backed_pred_cache.clear()
        stored = reported.copy()
        stored.setflags(write=False)
        self._backed_pred_cache[cache_key] = stored
        if scalar:
            return reported[0]
        return reported.reshape(*thickness.shape, 3)

    def predict_backed_with_transmittance(
        self, component: BackedGradientComponent, backing: str,
        overlay_mm: float | np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Predict both 45:0 reflectance and 0-deg transmittance percent XYZ."""
        thickness = np.asarray(overlay_mm, dtype=float)
        if backing not in ("W", "K") or not np.isfinite(thickness).all() or np.any(thickness < 0) or np.any(thickness > 3.0):
            raise CoreValidationError("Overlay thickness must remain within the three-mm black/white sample")
        scalar = thickness.ndim == 0
        flat_d = np.atleast_1d(thickness.ravel())
        cache_key = (component, backing, tuple(float(x) for x in flat_d))
        refl_cached = self._backed_pred_cache.get(cache_key)
        trans_cached = self._backed_trans_cache.get(cache_key)
        if refl_cached is not None and trans_cached is not None:
            if scalar:
                return refl_cached[0].copy(), trans_cached[0].copy()
            return refl_cached.reshape(*thickness.shape, 3).copy(), trans_cached.reshape(*thickness.shape, 3).copy()

        _, _, _, eta, _, _ = _spectra(component)
        if eta <= 1e-8:
            r_top, t_top = _slab_rt(component, flat_d)
            r_bak, t_bak, _, _ = self._backing_slab_and_rear(backing, flat_d)
            r_tot, t_tot = combine_two_with_rear(r_top, t_top, r_bak, t_bak)
            _, latent = evaluate_45_0_radiance(r_tot)
            refl = self._reporter._report_latent(latent)
            trans = evaluate_0_transmittance(r_tot, t_tot)
            if len(self._backed_pred_cache) >= 256:
                self._backed_pred_cache.clear()
            r_store = refl.copy()
            r_store.setflags(write=False)
            self._backed_pred_cache[cache_key] = r_store
        else:
            refl_out = self.predict_backed(component, backing, thickness)
            refl = np.atleast_2d(refl_out.reshape(-1, 3))
            r_top, t_top = _slab_rt(component, flat_d)
            r_bak, t_bak, _, _ = self._backing_slab_and_rear(backing, flat_d)
            r_tot, t_tot = combine_two_with_rear(r_top, t_top, r_bak, t_bak)
            trans = evaluate_0_transmittance(r_tot, t_tot)

        if len(self._backed_trans_cache) >= 256:
            self._backed_trans_cache.clear()
        t_store = trans.copy()
        t_store.setflags(write=False)
        self._backed_trans_cache[cache_key] = t_store
        if scalar:
            return refl[0].copy(), trans[0].copy()
        return refl.reshape(*thickness.shape, 3).copy(), trans.reshape(*thickness.shape, 3).copy()

    def predict_recipes(
        self, materials: Sequence[BackedGradientComponent], recipes: np.ndarray,
        layer_mm: float, *, backing: BackedGradientComponent, backing_mm: float,
    ) -> np.ndarray:
        """Predict bottom-to-top recipes (first column adjacent to backing)."""
        rows = np.asarray(recipes)
        if (rows.ndim != 2 or rows.dtype.kind not in "iu" or not materials
                or np.any(rows < 0) or np.any(rows >= len(materials))):
            raise CoreValidationError("Recipes must contain valid material slot indices")
        rows = rows.astype(np.int64, copy=False)
        if not np.isfinite([layer_mm, backing_mm]).all() or layer_mm <= 0 or backing_mm <= 0:
            raise CoreValidationError("Printed layer and backing thickness must be positive")
        if len(rows) == 0:
            return np.empty((0, 3), dtype=np.float64)

        reporter = self._reporter
        quad = load_six_stream_quadrature()
        specs = [_spectra(material) for material in materials]
        eigs = [_cached_eigen(material) for material in materials]
        etas = np.array([spec[3] for spec in specs], dtype=np.float64)
        ems = np.stack([spec[5] for spec in specs])
        eig_bak = _cached_eigen(backing)

        if len(rows) >= 64 and predict_six_stream_batched is not None:
            layer_rt = [_slab_rt(material, float(layer_mm)) for material in materials]
            layer_r = np.stack([item[0] for item in layer_rt])
            layer_t = np.stack([item[1] for item in layer_rt])
            sub_counts = np.array([
                max(1, int(np.ceil(float(layer_mm) / FLUORESCENCE_MAX_STEP_MM)))
                if (etas[idx] > 1e-8 and float(layer_mm) > FLUORESCENCE_MAX_STEP_MM) else 1
                for idx in range(len(materials))
            ], dtype=np.int64)
            sub_rt = [_slab_rt(material, float(layer_mm) / int(sub_counts[idx])) for idx, material in enumerate(materials)]
            sub_r = np.stack([item[0] for item in sub_rt])
            sub_t = np.stack([item[1] for item in sub_rt])
            r_bak, t_bak = _slab_rt(backing, float(backing_mm))
            base_r, _ = combine_single_with_rear(r_bak, t_bak)
            black = reporter.anchors["K"]
            gain = (reporter.anchors["W"] - black) / (reporter._white_latent - reporter._black_latent)
            compiled = predict_six_stream_batched(
                rows, layer_r, layer_t, sub_r, sub_t, sub_counts, base_r,
                quad.r_internal, float(quad.t_internal[-1]), quad.incident_45,
                quad.flux_weights, quad.weights_xyz, black, gain, reporter._black_latent,
                etas, ems, quad.blue_mask,
            )
            if compiled is not None:
                return compiled

        layer_ds = [float(layer_mm)] * rows.shape[1]
        output = np.empty((len(rows), 3), dtype=np.float64)
        for row_idx in range(len(rows)):
            recipe_row = rows[row_idx]
            row_eigs = [eigs[int(idx)] for idx in recipe_row]
            row_etas = [float(etas[int(idx)]) for idx in recipe_row]
            row_ems = [ems[int(idx)] for idx in recipe_row]
            latent, _ = evaluate_stack_latent_xyz(row_eigs, layer_ds, row_etas, row_ems, eig_bak, float(backing_mm))
            output[row_idx] = reporter._report_latent(latent)
        return output
