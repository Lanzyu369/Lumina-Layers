"""Unit tests for isolated_pixel_cleanup logging contract.

Validates: P2-C - `merged_count` is omitted when it equals `isolated_count`.
"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np
from PIL import Image


def test_high_fidelity_cleanup_preserves_disconnected_black_and_white(tmp_path: Path) -> None:
    from config import ModelingMode
    from core.image_processing import LuminaImageProcessor

    rgba = np.zeros((5, 7, 4), dtype=np.uint8)
    rgba[1, 1] = [0, 0, 0, 255]
    rgba[3, 5] = [255, 255, 255, 255]
    path = tmp_path / "islands.png"
    Image.fromarray(rgba).save(path)
    lut = tmp_path / "gray.npy"
    np.save(lut, np.linspace(0, 255, 32, dtype=np.uint8)[:, None].repeat(3, axis=1))
    processor = LuminaImageProcessor(str(lut), "BW")
    processor.enable_cleanup = True
    result = processor.process_image(str(path), 0.7, ModelingMode.HIGH_FIDELITY, 2, smooth_sigma=0)
    visible = rgba[..., 3] != 0
    np.testing.assert_array_equal(result["matched_rgb"][visible], rgba[visible, :3])
    assert len(np.unique(result["material_matrix"][visible], axis=0)) == 2
    assert np.all(result["material_matrix"][~visible] == -1)


def test_only_visible_neighbors_detect_and_vote_for_target_ownership() -> None:
    from core.isolated_pixel_cleanup import cleanup_isolated_pixels_with_target_map

    # The center shares a stack with transparent pixels. Its only visible
    # neighbors agree on a different one, so it must adopt their whole record.
    stacks = np.zeros((3, 3, 2), dtype=np.int32)
    stacks[0, :2] = [1, 2]
    visible = np.zeros((3, 3), dtype=bool)
    visible[0, :2] = visible[1, 1] = True
    rgb = np.zeros((3, 3, 3), dtype=np.uint8)
    rgb[0, :2] = [21, 30, 49]
    target = rgb + 10
    out, recipes, targets = cleanup_isolated_pixels_with_target_map(
        stacks, rgb, target, mask=visible
    )
    for actual, source in ((out, rgb), (recipes, stacks), (targets, target)):
        np.testing.assert_array_equal(actual[1, 1], source[0, 0])
        np.testing.assert_array_equal(actual[~visible], source[~visible])


def _build_minimal_inputs():
    """Build a 3x3 RGB image with a single isolated pixel surrounded by uniform color."""
    rgb_arr = np.full((3, 3, 3), 200, dtype=np.uint8)
    rgb_arr[1, 1] = (50, 50, 50)
    material_matrix = np.zeros((3, 3, 1), dtype=np.int32)
    material_matrix[1, 1, 0] = 1
    lut_rgb = np.array([[200, 200, 200], [50, 50, 50]], dtype=np.uint8)
    ref_stacks = np.array([[0], [1]], dtype=np.int32)
    return rgb_arr, material_matrix, lut_rgb, ref_stacks


def test_isolated_pixels_cleaned_omits_merged_count_when_all_merged(caplog):
    """When every isolated pixel is merged, merged_count must not be present."""
    from core import isolated_pixel_cleanup

    rgb_arr, material_matrix, lut_rgb, ref_stacks = _build_minimal_inputs()
    target_logger = isolated_pixel_cleanup._log
    target_logger.addHandler(caplog.handler)
    caplog.set_level(logging.INFO, logger=target_logger.name)
    try:
        isolated_pixel_cleanup.cleanup_isolated_pixels(material_matrix, rgb_arr, lut_rgb, ref_stacks)
    finally:
        target_logger.removeHandler(caplog.handler)

    records = [
        record
        for record in caplog.records
        if getattr(record, "event", None) == "isolated_pixels_cleaned"
    ]
    assert len(records) == 1
    record = records[0]
    assert getattr(record, "isolated_count") >= 1
    assert getattr(record, "isolated_count") == record.__dict__.get(
        "merged_count", getattr(record, "isolated_count")
    )
    assert "merged_count" not in record.__dict__
