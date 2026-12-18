"""Behavior at the OpenCV/large K boundary and on antialiased fills."""

import numpy as np
import pytest

from core.color_science import srgb_to_cam16_ucs
from core.pipeline.p03_core_processing import _snap_svg_to_fill_palette
from core.pipeline.processing_ops import kmeans_quantizer as quantizer


@pytest.mark.parametrize("k", [1, 256, 257, 1024, 8192])
@pytest.mark.parametrize("masked", [True, False])
def test_thin_image_uses_real_visible_members_and_repeats_without_cache(
    k: int, masked: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(quantizer, "KMEANS_PIXEL_THRESHOLD", 100)
    image = np.random.default_rng(7).integers(256, size=(1, 10000, 3), dtype=np.uint8)
    mask = np.ones(image.shape[:2], dtype=bool)
    if masked:
        mask[:, ::10] = False
    kwargs = dict(n_colors=k, mask=mask if masked else None, seed=32)
    out = quantizer.quantize_colors(image, **kwargs)
    quantizer._kmeans_cache.clear()
    np.testing.assert_array_equal(out, quantizer.quantize_colors(image, **kwargs))
    np.testing.assert_array_equal(out[~mask], image[~mask])
    palette = set(map(tuple, out[mask]))
    assert 1 <= len(palette) <= k
    assert palette <= set(map(tuple, image[mask]))
    if k == 1:
        points = srgb_to_cam16_ucs(image[mask])
        nearest = np.linalg.norm(points - points.mean(axis=0), axis=1).argmin()
        np.testing.assert_array_equal(out[mask][0], image[mask][nearest])


def test_neutral_gradient_and_empty_selection() -> None:
    image = np.repeat(np.arange(256, dtype=np.uint8)[None, :, None], 3, axis=2)
    empty = np.zeros(image.shape[:2], dtype=bool)
    np.testing.assert_array_equal(quantizer.quantize_colors(image, 1, mask=empty), image)
    np.testing.assert_array_equal(quantizer.quantize_colors(image, 257), image)
    out = quantizer.quantize_colors(image, 16)
    assert np.linalg.norm(srgb_to_cam16_ucs(out)[..., 1:], axis=-1).max() < 0.5


@pytest.mark.parametrize("k", [1, 256, 257, 1024])
def test_masked_lut_fits_repeat_with_duplicate_rows(k: int) -> None:
    rng = np.random.default_rng(13)
    lut = rng.integers(256, size=(1100, 3), dtype=np.uint8)
    lut[-1] = lut[0]
    image = lut.reshape(-1, 1, 3)
    mask = np.ones(image.shape[:2], bool)
    mask[::20] = False
    kwargs = dict(lut_ucs=srgb_to_cam16_ucs(lut), lut_rgb=lut, use_lut_constrained=True)
    out = quantizer.quantize_colors(image, k, mask=mask, **kwargs)
    quantizer._kmeans_cache.clear()
    np.testing.assert_array_equal(out, quantizer.quantize_colors(image, k, mask=mask, **kwargs))
    np.testing.assert_array_equal(out[~mask], image[~mask])
    palette = set(map(tuple, out[mask]))
    assert 1 <= len(palette) <= k
    assert palette <= set(map(tuple, lut))


@pytest.mark.parametrize("k", [256, 257, 1024])
def test_rare_saturated_strokes_survive_frequency_sampling(k: int) -> None:
    image = np.random.default_rng(8).integers(100, 151, size=(320, 320, 3), dtype=np.uint8)
    image[12:15, 78] = [255, 0, 0]
    image[150, 201] = [0, 0, 255]
    out = quantizer.quantize_colors(image, k)
    np.testing.assert_array_equal(out[12:15, 78], image[12:15, 78])
    np.testing.assert_array_equal(out[150, 201], image[150, 201])


def test_svg_small_flat_fills_and_perceptual_edge_snap() -> None:
    image = np.zeros((200, 200, 3), dtype=np.uint8)
    image[:, 100:] = 255
    image[10:190, 4] = [0, 0, 255]
    image[12:14, 7:9] = [255, 0, 0]
    image[0, 100] = 120  # J' > 50, closer to black in encoded RGB
    out = _snap_svg_to_fill_palette(
        rgb_arr=image, mask_transparent=np.zeros(image.shape[:2], bool), quantize_budget=4
    )
    np.testing.assert_array_equal(out[0, 100], [255, 255, 255])
    np.testing.assert_array_equal(out[10:190, 4], image[10:190, 4])
    np.testing.assert_array_equal(out[12:14, 7:9], image[12:14, 7:9])
