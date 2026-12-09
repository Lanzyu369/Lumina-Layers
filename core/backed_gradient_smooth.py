"""Fixed smoothness and fluorescence priors over 6-stream spectral RTE physics.
在六流离散纵坐标光谱物理上固定弱吸收对数曲率与非荧光零点惩罚。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Mapping, Sequence

import numpy as np

from core.backed_gradient_transport import (
    BackedGradientTransport,
    SPECTRAL_SIX_STREAM_FAMILY,
    SPECTRAL_SIX_STREAM_MODEL_ID,
)
from core.errors import CoreValidationError

SPECTRAL_SMOOTH_FAMILY = "spectral_six_stream_smooth"
SPECTRAL_SMOOTH_MODEL_ID = "backed_gradient_spectral_six_stream/v4"
SPECTRAL_SMOOTH_OBJECTIVE_ID = "backed_gradient_six_stream_xyz_lab_t_smooth/v4"
SPECTRAL_CURVATURE_WEIGHT = 0.003
SPECTRAL_FLUORESCENCE_WEIGHT = 0.08
_REGULARIZATION = {
    "kind": "second_difference_log_absorption_four_nodes_and_fluorescence_yield",
    "weight": SPECTRAL_CURVATURE_WEIGHT,
    "fluorescence_weight": SPECTRAL_FLUORESCENCE_WEIGHT,
    "applies_to": "color_materials_only",
    "white_black_penalized": False,
    "additional_free_parameters": 0,
}


def spectral_curvature_residual(coefficients: Mapping[str, Sequence[float]]) -> np.ndarray:
    """Return fixed log-absorption curvature + fluorescence sparsity residuals for colored materials.
    返回已拟合彩色材料的固定加权吸收对数二阶差分与荧光稀疏惩罚残差。
    """
    if not isinstance(coefficients, Mapping):
        raise CoreValidationError("Spectral curvature coefficients must be a material mapping")
    penalties = []
    for symbol, source in coefficients.items():
        if symbol in ("W", "K"):
            continue
        try:
            values = np.asarray(source, dtype=float)
        except (TypeError, ValueError) as error:
            raise CoreValidationError("Colored spectral curvature coefficients must be numeric") from error
        if values.shape != (9,) or not np.isfinite(values).all():
            raise CoreValidationError("Colored spectral curvature needs nine finite material coefficients")
        penalties.append(SPECTRAL_CURVATURE_WEIGHT * np.diff(values[:4], n=2))
        penalties.append(np.array([SPECTRAL_FLUORESCENCE_WEIGHT * values[7]], dtype=np.float64))
    return np.concatenate(penalties) if penalties else np.empty(0)


@dataclass(frozen=True)
class BackedGradientSmoothTransport(BackedGradientTransport):
    """Version the v4 regularized 6-stream spectral policy."""

    family: str = field(default=SPECTRAL_SMOOTH_FAMILY, init=False)

    def curvature_residual(self) -> np.ndarray:
        """Return the immutable fitting regularization residuals."""
        return spectral_curvature_residual(self.coefficients)

    def to_parameters(self) -> dict:
        """Export v4 regularized 6-stream parameter payload."""
        payload = super().to_parameters()
        payload.update(
            model_id=SPECTRAL_SMOOTH_MODEL_ID,
            objective_id=SPECTRAL_SMOOTH_OBJECTIVE_ID,
            regularization=dict(_REGULARIZATION),
        )
        return payload

    @classmethod
    def from_parameters(cls, payload: Mapping) -> BackedGradientSmoothTransport:
        """Restore and validate v4 regularized 6-stream model."""
        policy = payload.get("regularization") if isinstance(payload, Mapping) else None
        policy_matches = (
            isinstance(policy, Mapping)
            and set(policy) == set(_REGULARIZATION)
            and all(type(policy[key]) is type(expected) and policy[key] == expected
                    for key, expected in _REGULARIZATION.items())
        )
        if (not isinstance(payload, Mapping) or payload.get("family") != SPECTRAL_SMOOTH_FAMILY
                or payload.get("model_id") != SPECTRAL_SMOOTH_MODEL_ID
                or payload.get("objective_id") != SPECTRAL_SMOOTH_OBJECTIVE_ID
                or not policy_matches):
            raise CoreValidationError("Unsupported fixed smooth-spectral fitting policy")
        legacy = dict(payload)
        legacy.update(family=SPECTRAL_SIX_STREAM_FAMILY, model_id=SPECTRAL_SIX_STREAM_MODEL_ID)
        restored = BackedGradientTransport.from_parameters(legacy)
        return cls(restored.coefficients, restored.anchors, restored.total_mm, restored.fitted_materials)
