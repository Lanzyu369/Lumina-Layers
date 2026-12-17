from __future__ import annotations

from typing import Iterable

import numpy as np

from core.color_science.delta_e import delta_e_2000
from core.color_science.spaces import (
    WHITE_D50_2DEG as WHITE_D50,
    WHITE_D65_2DEG as WHITE_D65,
    RGB_TO_XYZ_D65_2DEG as RGB_TO_XYZ_D65,
    XYZ_D65_TO_RGB_2DEG as XYZ_D65_TO_RGB,
    unit_srgb_to_linear as srgb_to_linear,
    linear_to_srgb,
    adapt_xyz_white_2deg as adapt_xyz_white,
    xyz_to_lab_2deg as xyz_to_lab,
    lab_to_xyz_2deg as lab_to_xyz,
    linear_srgb_to_xyz_2deg as linear_srgb_to_xyz,
    xyz_to_linear_srgb_2deg as xyz_to_linear_srgb,
    linear_srgb_to_lab_2deg as linear_srgb_to_lab,
    lab_to_linear_srgb_2deg as lab_to_linear_srgb,
)


# The bundled D50/D65 Lab tables do not declare an observer. Preserve the
# existing Bradford and sRGB reference convention throughout this path.
COLORCHECKER_OBSERVER = "CIE 1931 2deg"


__all__ = [
    "delta_e_2000",
    "WHITE_D50",
    "WHITE_D65",
    "RGB_TO_XYZ_D65",
    "XYZ_D65_TO_RGB",
    "srgb_to_linear",
    "linear_to_srgb",
    "adapt_xyz_white",
    "xyz_to_lab",
    "lab_to_xyz",
    "linear_srgb_to_xyz",
    "xyz_to_linear_srgb",
    "linear_srgb_to_lab",
    "lab_to_linear_srgb",
    "COLORCHECKER_OBSERVER",
    "delta_e_76",
    "delta_e_94",
    "delta_lch",
    "summarize_values",
    "gray_patch_metrics",
    "ciede2000_sample_pairs",
]


def delta_e_76(lab1: np.ndarray, lab2: np.ndarray) -> np.ndarray:
    return np.linalg.norm(np.asarray(lab1, dtype=np.float64) - np.asarray(lab2, dtype=np.float64), axis=-1)


def delta_e_94(lab1: np.ndarray, lab2: np.ndarray, *, graphic_arts: bool = True) -> np.ndarray:
    arr1 = np.asarray(lab1, dtype=np.float64)
    arr2 = np.asarray(lab2, dtype=np.float64)
    k_l = 1.0
    k_1 = 0.045 if graphic_arts else 0.048
    k_2 = 0.015 if graphic_arts else 0.014
    d_l = arr1[..., 0] - arr2[..., 0]
    c1 = np.sqrt(arr1[..., 1] ** 2 + arr1[..., 2] ** 2)
    c2 = np.sqrt(arr2[..., 1] ** 2 + arr2[..., 2] ** 2)
    d_c = c1 - c2
    d_a = arr1[..., 1] - arr2[..., 1]
    d_b = arr1[..., 2] - arr2[..., 2]
    d_h_sq = np.maximum(d_a ** 2 + d_b ** 2 - d_c ** 2, 0.0)
    s_l = 1.0
    s_c = 1.0 + k_1 * c1
    s_h = 1.0 + k_2 * c1
    return np.sqrt((d_l / (k_l * s_l)) ** 2 + (d_c / s_c) ** 2 + d_h_sq / (s_h ** 2))


def delta_lch(lab1: np.ndarray, lab2: np.ndarray) -> dict[str, np.ndarray]:
    arr1 = np.asarray(lab1, dtype=np.float64)
    arr2 = np.asarray(lab2, dtype=np.float64)
    c1 = np.sqrt(arr1[..., 1] ** 2 + arr1[..., 2] ** 2)
    c2 = np.sqrt(arr2[..., 1] ** 2 + arr2[..., 2] ** 2)
    d_l = arr2[..., 0] - arr1[..., 0]
    d_c = c2 - c1
    h1 = np.arctan2(arr1[..., 2], arr1[..., 1])
    h2 = np.arctan2(arr2[..., 2], arr2[..., 1])
    d_hue = h2 - h1
    d_hue = np.where(d_hue > np.pi, d_hue - 2.0 * np.pi, d_hue)
    d_hue = np.where(d_hue < -np.pi, d_hue + 2.0 * np.pi, d_hue)
    d_h = 2.0 * np.sqrt(np.maximum(c1 * c2, 0.0)) * np.sin(d_hue / 2.0)
    d_h = np.where((c1 * c2) == 0.0, 0.0, d_h)
    return {"delta_l": d_l, "delta_c": d_c, "delta_h": d_h}


def summarize_values(values: Iterable[float]) -> dict[str, float | None]:
    arr = np.asarray([float(v) for v in values], dtype=np.float64)
    if arr.size == 0:
        return {"mean": None, "median": None, "p95": None, "max": None}
    return {
        "mean": round(float(np.mean(arr)), 4),
        "median": round(float(np.median(arr)), 4),
        "p95": round(float(np.percentile(arr, 95)), 4),
        "max": round(float(np.max(arr)), 4),
    }


def gray_patch_metrics(lab_values: np.ndarray, patch_indices: Iterable[int]) -> dict[str, object]:
    labs = np.asarray(lab_values, dtype=np.float64)
    indices = [int(i) for i in patch_indices]
    if labs.size == 0:
        return {
            "patch_indices": indices,
            "a_abs_max": None,
            "b_abs_max": None,
            "ab_abs_mean": None,
            "l_monotonic": None,
        }
    l_values = labs[:, 0]
    return {
        "patch_indices": indices,
        "a_abs_max": round(float(np.max(np.abs(labs[:, 1]))), 4),
        "b_abs_max": round(float(np.max(np.abs(labs[:, 2]))), 4),
        "ab_abs_mean": round(float(np.mean(np.hypot(labs[:, 1], labs[:, 2]))), 4),
        "l_monotonic": bool(np.all(np.diff(l_values) <= 1e-6) or np.all(np.diff(l_values) >= -1e-6)),
        "l_values": [round(float(v), 4) for v in l_values.tolist()],
    }


def ciede2000_sample_pairs() -> list[tuple[list[float], list[float], float]]:
    return [
        ([50.0000, 2.6772, -79.7751], [50.0000, 0.0000, -82.7485], 2.0425),
        ([50.0000, 3.1571, -77.2803], [50.0000, 0.0000, -82.7485], 2.8615),
        ([50.0000, 2.8361, -74.0200], [50.0000, 0.0000, -82.7485], 3.4412),
        ([50.0000, -1.3802, -84.2814], [50.0000, 0.0000, -82.7485], 1.0000),
    ]
