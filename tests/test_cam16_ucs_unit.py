"""Unit tests for CIE CAM16-UCS perceptual uniform color space conversions and search."""

from __future__ import annotations

import numpy as np
import pytest

from core.cam16_ucs import (
    cam16_ucs_distance,
    exact_cam16_ucs_best_indices,
    lab_to_cam16_ucs,
)
from core.color_science import relative_xyz_to_cam16_ucs, relative_xyz_to_xyz_d65_10deg


def test_cie_1964_white_and_red() -> None:
    np.testing.assert_allclose(
        relative_xyz_to_xyz_d65_10deg(np.ones(3)), [94.811, 100, 107.304]
    )
    np.testing.assert_allclose(
        relative_xyz_to_cam16_ucs(np.ones(3)), [100, 0, 0], atol=1e-11
    )
    # The previous 2 degree model gives J'=59.44534 for sRGB red.
    from core.color_science import srgb_to_cam16_ucs

    red = srgb_to_cam16_ucs(np.array([255, 0, 0], np.uint8))
    np.testing.assert_allclose(red, [59.4365676, 47.1368668, 24.44256602], atol=1e-7)


def test_cam16_ucs_white_black_and_neutral_axis() -> None:
    neutrals = np.array(
        [[0.0, 0.0, 0.0], [25.0, 0.0, 0.0], [50.0, 0.0, 0.0], [100.0, 0.0, 0.0]],
        dtype=np.float64,
    )
    ucs = lab_to_cam16_ucs(neutrals)
    np.testing.assert_allclose(ucs[0], [0.0, 0.0, 0.0], atol=1e-12)
    np.testing.assert_allclose(ucs[-1], [100.0, 0.0, 0.0], atol=1e-10)
    np.testing.assert_allclose(ucs[:, 1:], 0.0, atol=1e-12)
    assert np.all(np.diff(ucs[:, 0]) > 0.0)


@pytest.mark.parametrize("row_count", [7, 20_000])
def test_cam16_ucs_numba_matches_numpy_across_gamut(row_count: int) -> None:
    rng = np.random.default_rng(2026)
    base = np.array(
        [
            [0.0, 0.0, 0.0],
            [100.0, 0.0, 0.0],
            [53.2, 80.1, 67.2],
            [32.3, 79.2, -107.9],
            [60.3, 98.2, -60.8],
            [12.0, -90.0, 85.0],
            [-5.0, -180.0, 180.0],
        ],
        dtype=np.float64,
    )
    if row_count <= len(base):
        lab = base[:row_count]
    else:
        extra = rng.uniform(
            [0.0, -120.0, -120.0], [100.0, 120.0, 120.0], (row_count - len(base), 3)
        )
        lab = np.vstack([base, extra])

    numba_f64 = lab_to_cam16_ucs(lab, dtype=np.float64, prefer_numba=True)
    numpy_f64 = lab_to_cam16_ucs(lab, dtype=np.float64, prefer_numba=False)
    np.testing.assert_allclose(numba_f64, numpy_f64, atol=1e-10, rtol=1e-10)
    assert np.all(np.isfinite(numba_f64))

    shaped = lab[:6].reshape(2, 3, 3)
    shaped_ucs = lab_to_cam16_ucs(shaped, dtype=np.float32)
    assert shaped_ucs.shape == (2, 3, 3)
    assert shaped_ucs.dtype == np.float32


def test_exact_cam16_ucs_best_indices_matches_numpy_and_tie_breaks() -> None:
    rng = np.random.default_rng(7)
    candidates = rng.uniform([0.0, -60.0, -60.0], [100.0, 60.0, 60.0], (512, 3))
    targets = np.array([[50.0, 10.0, -20.0], [20.0, -5.0, 15.0], [80.0, 0.0, 0.0]])
    candidates[9] = targets[0]
    candidates[300] = targets[0]

    expected_dist = cam16_ucs_distance(targets[:, None, :], candidates[None, :, :])
    expected_idx = np.argmin(expected_dist, axis=1)

    numba_idx, numba_dist = exact_cam16_ucs_best_indices(
        targets, candidates, prefer_numba=True
    )
    numpy_idx, numpy_dist = exact_cam16_ucs_best_indices(
        targets, candidates, prefer_numba=False
    )

    np.testing.assert_array_equal(numba_idx, expected_idx)
    np.testing.assert_array_equal(numpy_idx, expected_idx)
    assert numba_idx[0] == 9
    np.testing.assert_allclose(
        numba_dist, expected_dist[np.arange(len(targets)), expected_idx], atol=1e-12
    )
    np.testing.assert_allclose(numpy_dist, numba_dist, atol=1e-12)

    empty_idx, empty_dist = exact_cam16_ucs_best_indices(np.empty((0, 3)), candidates)
    assert empty_idx.shape == (0,)
    assert empty_dist.shape == (0,)


def test_cam16_ucs_rejects_invalid_shape_or_dtype() -> None:
    with pytest.raises(ValueError, match="trailing dimension 3"):
        lab_to_cam16_ucs(np.zeros((4, 2)))
    with pytest.raises(ValueError, match="float32 or float64"):
        lab_to_cam16_ucs(np.zeros((4, 3)), dtype=np.int32)
