"""Spectral 6-stream discrete-ordinates propagation for finite black/white backings.
有限黑白打印背板的分波段六流离散纵坐标辐射传输。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Mapping, Sequence

import numpy as np

from core.backed_gradient_optics import CORE_MATERIAL_SYMBOLS, MATERIAL_SYMBOLS
from core.backed_gradient_six_stream import (
    EigenSystemData,
    combine_single_with_rear,
    combine_two_with_rear,
    compute_emission_spectrum,
    evaluate_0_transmittance,
    evaluate_45_0_radiance,
    evaluate_stack_latent_xyz,
    load_six_stream_quadrature,
    material_eigen_system,
    slab_rt_from_eigen,
)
from core.errors import CoreValidationError

SPECTRAL_SIX_STREAM_MODEL_ID = "backed_gradient_spectral_six_stream_raw/v4"
SPECTRAL_SIX_STREAM_FAMILY = "spectral_six_stream"
SPECTRAL_PARAMETERIZATION_ID = "color_k4_fluo2_white_black_k_power_s_power_hg_g/v4"
SPECTRAL_BASIS_ID = "cie1931_d65_normalized_xyz_10nm_380_720/v4"
SPECTRAL_SURFACE_MODEL_ID = "fixed_n1p5_six_stream_air45_front_air0_rear/v4"
SPECTRAL_INTERNAL_INTERFACES_ID = "touching_no_air"
SPECTRAL_OBSERVATION_MAPPING_ID = "fixed_measured_bare_W3_K3_once/v1"

_LOG_LOWER = float(np.log(1e-6))
_LOG_UPPER = float(np.log(200.0))
_ABSORPTION_POWER_BOUNDS = (-4.0, 4.0)
_SCATTERING_POWER_BOUNDS = (0.0, 4.0)
_ASYMMETRY_G_BOUNDS = (-0.3, 0.85)
_FLUORESCENCE_YIELD_BOUNDS = (0.0, 1.2)
_FLUORESCENCE_PEAK_BOUNDS = (520.0, 620.0)

_COLOR_FIELDS = (
    "log_absorption_450_nm", "log_absorption_516_67_nm",
    "log_absorption_583_33_nm", "log_absorption_650_nm",
    "log_scattering_550_nm", "scattering_power", "asymmetry_g",
    "fluorescence_yield", "fluorescence_peak_nm",
)
_WHITE_FIELDS = (
    "log_absorption_550_nm", "absorption_power", "log_scattering_550_nm",
    "scattering_power", "asymmetry_g",
)
_BLACK_FIELDS = (
    "log_absorption_550_nm", "absorption_power", "log_scattering_550_nm",
    "scattering_power", "asymmetry_g",
)


def _parameter_fields(symbol: str) -> tuple[str, ...]:
    return _WHITE_FIELDS if symbol == "W" else _BLACK_FIELDS if symbol == "K" else _COLOR_FIELDS


def _field_bounds(name: str) -> tuple[float, float]:
    if name.startswith("log_"):
        return _LOG_LOWER, _LOG_UPPER
    if name == "absorption_power":
        return _ABSORPTION_POWER_BOUNDS
    if name == "scattering_power":
        return _SCATTERING_POWER_BOUNDS
    if name == "asymmetry_g":
        return _ASYMMETRY_G_BOUNDS
    if name == "fluorescence_yield":
        return _FLUORESCENCE_YIELD_BOUNDS
    if name == "fluorescence_peak_nm":
        return _FLUORESCENCE_PEAK_BOUNDS
    raise CoreValidationError(f"Unknown spectral parameter field {name!r}")


def _validate_coefficients(symbol: str, source: Sequence[float]) -> np.ndarray:
    fields = _parameter_fields(symbol)
    try:
        values = np.asarray(source, dtype=float).copy()
    except (TypeError, ValueError) as error:
        raise CoreValidationError(f"Spectral material {symbol} coefficients must be numeric") from error
    if values.shape != (len(fields),) or not np.isfinite(values).all():
        raise CoreValidationError(f"Spectral material {symbol} needs {len(fields)} finite coefficients")
    for value, name in zip(values, fields, strict=True):
        lower, upper = _field_bounds(name)
        if value < lower - 1e-10 or value > upper + 1e-10:
            raise CoreValidationError(f"Spectral material {symbol} coefficient {name} is outside its fixed bounds")
    values.setflags(write=False)
    return values


def _xyz(source: Sequence[float], label: str) -> np.ndarray:
    try:
        values = np.asarray(source, dtype=float).copy()
    except (TypeError, ValueError) as error:
        raise CoreValidationError(f"{label} XYZ readings must be numeric") from error
    if values.shape != (3,) or not np.isfinite(values).all() or np.any(values < 0):
        raise CoreValidationError(f"{label} must contain three finite nonnegative XYZ readings")
    values.setflags(write=False)
    return values


def _expand_material_spectra(
    kind: str, values: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, float, float, float, np.ndarray]:
    quad = load_six_stream_quadrature()
    ratio = quad.wavelength_ratio_550
    if kind in ("white", "black", "W", "K"):
        absorption = np.exp(values[0]) * ratio ** (-values[1])
        scattering_log, scattering_power, asymmetry_g = values[2:]
        eta = 0.0
        peak_nm = 565.0
    else:
        absorption = np.exp(quad.anchor_interpolation @ values[:4])
        scattering_log, scattering_power, asymmetry_g, eta, peak_nm = values[4:]
    scattering = np.exp(scattering_log) * ratio ** (-scattering_power)
    em_spec = compute_emission_spectrum(float(eta), float(peak_nm))
    absorption.setflags(write=False)
    scattering.setflags(write=False)
    em_spec.setflags(write=False)
    return absorption, scattering, float(asymmetry_g), float(eta), float(peak_nm), em_spec


@dataclass(frozen=True)
class BackedGradientTransport:
    """Propagate 6-stream spectral radiance before one measured-anchor map.
    先以六流离散纵坐标传播各波段光场（含斯托克斯位移荧光），再应用一次实测裸底映射。
    """

    coefficients: Mapping[str, Sequence[float]]
    anchors: Mapping[str, Sequence[float]]
    total_mm: float = 3.0
    fitted_materials: tuple[str, ...] = CORE_MATERIAL_SYMBOLS
    family: str = field(default=SPECTRAL_SIX_STREAM_FAMILY, init=False)
    _spectra: Mapping[str, tuple[np.ndarray, np.ndarray, float, float, float, np.ndarray]] = field(
        init=False, repr=False, compare=False,
    )
    _eigens: Mapping[str, EigenSystemData] = field(init=False, repr=False, compare=False)
    _white_latent: np.ndarray = field(init=False, repr=False, compare=False)
    _black_latent: np.ndarray = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        if (not isinstance(self.coefficients, Mapping) or not isinstance(self.anchors, Mapping)
                or isinstance(self.total_mm, bool) or not isinstance(self.total_mm, (int, float))
                or not np.isfinite(self.total_mm)
                or abs(self.total_mm - 3.0) > 1e-8):
            raise CoreValidationError("Spectral backed-gradient transport needs material coefficients and a three-mm sample")
        symbols = tuple(self.fitted_materials)
        if (len(set(symbols)) != len(symbols) or not {"W", "K"}.issubset(symbols)
                or any(symbol not in MATERIAL_SYMBOLS for symbol in symbols)
                or set(self.coefficients) != set(symbols)):
            raise CoreValidationError("Spectral coefficients must match unique fitted materials including W/K")
        coefficients = {symbol: _validate_coefficients(symbol, self.coefficients[symbol]) for symbol in symbols}
        try:
            anchors = {symbol: _xyz(self.anchors[symbol], f"Bare {symbol} anchor") for symbol in ("W", "K")}
        except KeyError as error:
            raise CoreValidationError("Both measured bare W/K anchors are required") from error
        if np.any(anchors["W"] <= anchors["K"]):
            raise CoreValidationError("Measured bare white XYZ must exceed bare black XYZ")
        spectra = {symbol: _expand_material_spectra(symbol, values) for symbol, values in coefficients.items()}
        eigens = {
            symbol: material_eigen_system(spec[0], spec[1], spec[2])
            for symbol, spec in spectra.items()
        }
        object.__setattr__(self, "coefficients", MappingProxyType(coefficients))
        object.__setattr__(self, "anchors", MappingProxyType(anchors))
        object.__setattr__(self, "fitted_materials", symbols)
        object.__setattr__(self, "_spectra", MappingProxyType(spectra))
        object.__setattr__(self, "_eigens", MappingProxyType(eigens))

        rw, tw = slab_rt_from_eigen(eigens["W"], float(self.total_mm))
        rk, tk = slab_rt_from_eigen(eigens["K"], float(self.total_mm))
        _, white = evaluate_45_0_radiance(combine_single_with_rear(rw, tw)[0])
        _, black = evaluate_45_0_radiance(combine_single_with_rear(rk, tk)[0])
        if not np.isfinite(white).all() or not np.isfinite(black).all() or np.any(white - black <= 1e-9):
            raise CoreValidationError("Spectral latent bare-white/black contrast is singular")
        white.setflags(write=False)
        black.setflags(write=False)
        object.__setattr__(self, "_white_latent", white)
        object.__setattr__(self, "_black_latent", black)

    def _report_latent(self, latent_xyz: np.ndarray) -> np.ndarray:
        white, black = self._white_latent, self._black_latent
        observed = self.anchors["K"] + (self.anchors["W"] - self.anchors["K"]) * (latent_xyz - black) / (white - black)
        return np.maximum(observed, 0.0)

    def predict_backed(self, material: str, backing: str,
                       overlay_mm: float | np.ndarray) -> np.ndarray:
        """Predict overlay d with its actual total-d printed backing in native percent XYZ."""
        if material not in self.fitted_materials:
            raise CoreValidationError("Material is not fitted in this spectral model")
        thickness = np.asarray(overlay_mm, dtype=float)
        if (backing not in ("W", "K") or not np.isfinite(thickness).all()
                or np.any(thickness < 0) or np.any(thickness > self.total_mm)):
            raise CoreValidationError("Backing must be W/K and overlay must remain within the complete sample")
        scalar = thickness.ndim == 0
        flat_d = np.atleast_1d(thickness.ravel())
        eig_mat = self._eigens[material]
        eig_bak = self._eigens[backing]
        _, _, _, eta, _, em_spec = self._spectra[material]
        if eta <= 1e-8:
            r_top, t_top = slab_rt_from_eigen(eig_mat, flat_d)
            r_bak, t_bak = slab_rt_from_eigen(eig_bak, float(self.total_mm) - flat_d)
            r_tot, _ = combine_two_with_rear(r_top, t_top, r_bak, t_bak)
            _, latent = evaluate_45_0_radiance(r_tot)
        else:
            latent = np.empty((len(flat_d), 3), dtype=np.float64)
            for idx, thick in enumerate(flat_d):
                if thick <= 0.0:
                    r_b, t_b = slab_rt_from_eigen(eig_bak, float(self.total_mm))
                    _, latent[idx] = evaluate_45_0_radiance(combine_single_with_rear(r_b, t_b)[0])
                elif thick >= float(self.total_mm):
                    latent[idx], _ = evaluate_stack_latent_xyz(
                        [eig_mat], [float(self.total_mm)], [eta], [em_spec], eig_bak, 0.0,
                    )
                else:
                    latent[idx], _ = evaluate_stack_latent_xyz(
                        [eig_mat], [float(thick)], [eta], [em_spec], eig_bak, float(self.total_mm) - float(thick),
                    )
        reported = self._report_latent(latent)
        if scalar:
            return reported[0]
        return reported.reshape(*thickness.shape, 3)

    def predict_transmittance_backed(
        self, material: str, backing: str, overlay_mm: float | np.ndarray,
    ) -> np.ndarray:
        """Predict 0-deg forward percent XYZ transmittance for backed gradient samples."""
        if material not in self.fitted_materials:
            raise CoreValidationError("Material is not fitted in this spectral model")
        thickness = np.asarray(overlay_mm, dtype=float)
        if (backing not in ("W", "K") or not np.isfinite(thickness).all()
                or np.any(thickness < 0) or np.any(thickness > self.total_mm)):
            raise CoreValidationError("Backing must be W/K and overlay must remain within the complete sample")
        scalar = thickness.ndim == 0
        flat_d = np.atleast_1d(thickness.ravel())
        r_top, t_top = slab_rt_from_eigen(self._eigens[material], flat_d)
        r_bak, t_bak = slab_rt_from_eigen(self._eigens[backing], float(self.total_mm) - flat_d)
        r_tot, t_tot = combine_two_with_rear(r_top, t_top, r_bak, t_bak)
        t_pct = evaluate_0_transmittance(r_tot, t_tot)
        if scalar:
            return t_pct[0]
        return t_pct.reshape(*thickness.shape, 3)

    def predict_samples(
        self, materials: Sequence[str], backings: Sequence[str],
        overlay_mm: Sequence[float] | np.ndarray,
        *,
        return_transmittance: bool = False,
    ) -> np.ndarray | tuple[np.ndarray, np.ndarray]:
        """Predict varied samples in one batched call."""
        symbols, rear_symbols = tuple(materials), tuple(backings)
        try:
            thicknesses = np.asarray(overlay_mm, dtype=float)
        except (TypeError, ValueError) as error:
            raise CoreValidationError("Batched sample thicknesses must be numeric") from error
        if (thicknesses.shape != (len(symbols),) or len(rear_symbols) != len(symbols)
                or not np.isfinite(thicknesses).all() or np.any(thicknesses < 0)
                or np.any(thicknesses > self.total_mm)
                or any(symbol not in self.fitted_materials for symbol in symbols)
                or any(symbol not in ("W", "K") for symbol in rear_symbols)):
            raise CoreValidationError("Batched samples need matching fitted materials, W/K backings, and valid thicknesses")
        if not symbols:
            empty = np.empty((0, 3))
            return (empty, np.empty((0, 3))) if return_transmittance else empty
        output_r = np.empty((len(symbols), 3), dtype=np.float64)
        output_t = np.empty((len(symbols), 3), dtype=np.float64) if return_transmittance else None
        for symbol in self.fitted_materials:
            for backing in ("W", "K"):
                indices = [
                    idx for idx, (mat, bak) in enumerate(zip(symbols, rear_symbols, strict=True))
                    if mat == symbol and bak == backing
                ]
                if indices:
                    ds = thicknesses[indices]
                    output_r[indices] = self.predict_backed(symbol, backing, ds)
                    if output_t is not None:
                        output_t[indices] = self.predict_transmittance_backed(symbol, backing, ds)
        return (output_r, output_t) if output_t is not None else output_r

    def predict_recipes(
        self, recipes_visible_to_back: Sequence[str], backing: str,
        layer_mm: float = 0.08, *, backing_mm: float | None = None,
    ) -> np.ndarray:
        """Compose touching layers from the backing toward the observed face (visible-to-back input)."""
        recipes = tuple(recipes_visible_to_back)
        if (not recipes or any(not isinstance(recipe, str) or not recipe for recipe in recipes)
                or len({len(recipe) for recipe in recipes}) != 1
                or any(code not in self.fitted_materials for recipe in recipes for code in recipe)):
            raise CoreValidationError("Recipes must have equal nonzero length and contain fitted materials")
        if isinstance(layer_mm, bool) or not np.isfinite(layer_mm) or layer_mm <= 0:
            raise CoreValidationError("Recipe layer thickness must be positive")
        actual_backing_mm = self.total_mm - len(recipes[0]) * layer_mm if backing_mm is None else backing_mm
        if (isinstance(actual_backing_mm, bool) or not isinstance(actual_backing_mm, (int, float))
                or not np.isfinite(actual_backing_mm) or actual_backing_mm <= 0 or backing not in ("W", "K")):
            raise CoreValidationError("A recipe must retain a positive W/K backing")

        from core.backed_gradient_material import FLUORESCENCE_MAX_STEP_MM
        from core.backed_gradient_recipe_kernel import predict_six_stream_batched

        symbols = list(self.fitted_materials)
        sym_to_idx = {symbol: idx for idx, symbol in enumerate(symbols)}
        rows = np.array([[sym_to_idx[ch] for ch in reversed(recipe)] for recipe in recipes], dtype=np.int64)
        eig_bak = self._eigens[backing]
        quad = load_six_stream_quadrature()

        if len(rows) >= 64:
            etas = np.array([self._spectra[sym][3] for sym in symbols], dtype=np.float64)
            ems = np.stack([self._spectra[sym][5] for sym in symbols])
            layer_rt = [slab_rt_from_eigen(self._eigens[sym], float(layer_mm)) for sym in symbols]
            layer_r = np.stack([item[0] for item in layer_rt])
            layer_t = np.stack([item[1] for item in layer_rt])
            sub_counts = np.array([
                max(1, int(np.ceil(float(layer_mm) / FLUORESCENCE_MAX_STEP_MM)))
                if (etas[idx] > 1e-8 and float(layer_mm) > FLUORESCENCE_MAX_STEP_MM) else 1
                for idx in range(len(symbols))
            ], dtype=np.int64)
            sub_rt = [slab_rt_from_eigen(self._eigens[sym], float(layer_mm) / int(sub_counts[idx])) for idx, sym in enumerate(symbols)]
            sub_r = np.stack([item[0] for item in sub_rt])
            sub_t = np.stack([item[1] for item in sub_rt])
            r_bak, t_bak = slab_rt_from_eigen(eig_bak, float(actual_backing_mm))
            base_r, _ = combine_single_with_rear(r_bak, t_bak)
            black = self.anchors["K"]
            gain = (self.anchors["W"] - black) / (self._white_latent - self._black_latent)
            compiled = predict_six_stream_batched(
                rows, layer_r, layer_t, sub_r, sub_t, sub_counts, base_r,
                quad.r_internal, float(quad.t_internal[-1]), quad.incident_45,
                quad.flux_weights, quad.weights_xyz, black, gain, self._black_latent,
                etas, ems, quad.blue_mask,
            )
            if compiled is not None:
                return compiled

        layer_ds = [float(layer_mm)] * len(recipes[0])
        output = np.empty((len(recipes), 3), dtype=np.float64)
        for row_idx, recipe in enumerate(recipes):
            order = list(reversed(recipe))
            eigs = [self._eigens[sym] for sym in order]
            etas_r = [self._spectra[sym][3] for sym in order]
            ems_r = [self._spectra[sym][5] for sym in order]
            latent, _ = evaluate_stack_latent_xyz(eigs, layer_ds, etas_r, ems_r, eig_bak, float(actual_backing_mm))
            output[row_idx] = self._report_latent(latent)
        return output

    def to_parameters(self) -> dict:
        """Export independent v4 6-stream spectral parameters."""
        span = self._white_latent - self._black_latent
        return {
            "family": self.family,
            "model_id": SPECTRAL_SIX_STREAM_MODEL_ID,
            "parameterization": SPECTRAL_PARAMETERIZATION_ID,
            "basis_id": SPECTRAL_BASIS_ID,
            "total_mm": self.total_mm,
            "fitted_materials": list(self.fitted_materials),
            "materials": {
                symbol: dict(zip(_parameter_fields(symbol), values.tolist(), strict=True))
                for symbol, values in self.coefficients.items()
            },
            "reference_anchors": {symbol: values.tolist() for symbol, values in self.anchors.items()},
            "surface_model": SPECTRAL_SURFACE_MODEL_ID,
            "internal_interfaces": SPECTRAL_INTERNAL_INTERFACES_ID,
            "observation_mapping": SPECTRAL_OBSERVATION_MAPPING_ID,
            "native_black_floor": True,
            "latent_reference_xyz": {"W": self._white_latent.tolist(), "K": self._black_latent.tolist()},
            "observation_scale_gain_pp": ((self.anchors["W"] - self.anchors["K"]) / span).tolist(),
        }

    @classmethod
    def from_parameters(cls, payload: Mapping) -> BackedGradientTransport:
        """Restore a validated v4 6-stream spectral transport model."""
        if (not isinstance(payload, Mapping) or payload.get("family") != SPECTRAL_SIX_STREAM_FAMILY
                or payload.get("model_id") != SPECTRAL_SIX_STREAM_MODEL_ID
                or payload.get("parameterization") != SPECTRAL_PARAMETERIZATION_ID
                or payload.get("basis_id") != SPECTRAL_BASIS_ID
                or payload.get("surface_model") != SPECTRAL_SURFACE_MODEL_ID
                or payload.get("internal_interfaces") != SPECTRAL_INTERNAL_INTERFACES_ID
                or payload.get("observation_mapping") != SPECTRAL_OBSERVATION_MAPPING_ID
                or payload.get("native_black_floor") is not True):
            raise CoreValidationError("Unsupported backed-gradient spectral parameter record")
        try:
            if not isinstance(payload["fitted_materials"], (list, tuple)) or not isinstance(payload["materials"], Mapping):
                raise CoreValidationError("Spectral materials must be declared explicitly")
            symbols = tuple(payload["fitted_materials"])
            if set(payload["materials"]) != set(symbols):
                raise CoreValidationError("Declared spectral materials do not match their coefficient records")
            if any(not isinstance(payload["materials"][symbol], Mapping)
                   or set(payload["materials"][symbol]) != set(_parameter_fields(symbol)) for symbol in symbols):
                raise CoreValidationError("Spectral material coefficient fields do not match this version")
            coefficients = {symbol: [payload["materials"][symbol][name] for name in _parameter_fields(symbol)] for symbol in symbols}
            return cls(coefficients, payload["reference_anchors"], float(payload["total_mm"]), symbols)
        except (KeyError, TypeError, ValueError) as error:
            raise CoreValidationError("Incomplete backed-gradient spectral coefficients") from error
