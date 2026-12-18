"""Property-based tests for ColorMerger.build_merge_map() consistency.

**Validates: Requirements 7.1, 7.2**

Property 9: Color merge map consistency
For all merge_map = build_merge_map(palette, threshold, max_distance),
  for all (src, tgt) in merge_map:
    src != tgt                          (source and target differ)
    tgt not in low_usage_colors         (target is a high-usage color)
    (tgt, src) not in merge_map         (no cycles / reverse mappings)
"""

from __future__ import annotations

from typing import List, Tuple

import numpy as np
import hypothesis.strategies as st
import pytest
from hypothesis import given, settings

from core.color_merger import ColorMerger
from core.color_science import cam16_ucs_distance, srgb_to_cam16_ucs


# ---------------------------------------------------------------------------
# Helper: RGB to LAB conversion using OpenCV
# ---------------------------------------------------------------------------



# ---------------------------------------------------------------------------
# Hypothesis strategy: random palette with 2-10 unique colors
# ---------------------------------------------------------------------------

@st.composite
def st_palette(draw: st.DrawFn) -> List[dict]:
    """Generate a random color palette with 2-10 unique colors."""
    n = draw(st.integers(min_value=2, max_value=10))
    colors: List[Tuple[int, int, int]] = []
    for _ in range(n):
        r = draw(st.integers(0, 255))
        g = draw(st.integers(0, 255))
        b = draw(st.integers(0, 255))
        colors.append((r, g, b))

    # Deduplicate
    unique_colors = list(dict.fromkeys(colors))
    if len(unique_colors) < 2:
        alt = ((unique_colors[0][0] + 128) % 256,
               unique_colors[0][1],
               unique_colors[0][2])
        unique_colors.append(alt)

    # Random percentages, normalized to sum to 100
    raw_pcts = [
        draw(st.floats(min_value=0.1, max_value=100.0, allow_nan=False, allow_infinity=False))
        for _ in unique_colors
    ]
    total = sum(raw_pcts)
    pcts = [p / total * 100.0 for p in raw_pcts]

    palette: List[dict] = []
    for (r, g, b), pct in zip(unique_colors, pcts):
        palette.append({
            "hex": f"#{r:02x}{g:02x}{b:02x}",
            "color": (r, g, b),
            "percentage": round(pct, 2),
            "count": max(1, int(pct * 10)),
        })
    return palette


# ---------------------------------------------------------------------------
# Property 9 test
# ---------------------------------------------------------------------------

class TestMergeMapConsistency:
    """Property 9: merge_map structural invariants."""

    @given(
        palette=st_palette(),
        threshold_percent=st.floats(min_value=0.1, max_value=5.0,
                                    allow_nan=False, allow_infinity=False),
        max_distance=st.floats(min_value=5.0, max_value=50.0,
                               allow_nan=False, allow_infinity=False),
    )
    @settings(max_examples=200)
    def test_merge_map_invariants(
        self,
        palette: List[dict],
        threshold_percent: float,
        max_distance: float,
    ) -> None:
        """**Validates: Requirements 7.1, 7.2**

        For every (src, tgt) in merge_map:
          1. src != tgt
          2. tgt is NOT a low-usage color
          3. No reverse mapping (tgt, src) exists (no cycles)
        """
        merger = ColorMerger(srgb_to_cam16_ucs)
        merge_map = merger.build_merge_map(palette, threshold_percent, max_distance)

        # Clamped threshold (same logic as build_merge_map)
        clamped_threshold = max(0.1, min(5.0, threshold_percent))
        low_usage = set(merger.identify_low_usage_colors(palette, clamped_threshold))

        for src, tgt in merge_map.items():
            # 1. Source and target must differ
            assert src != tgt, (
                f"Source equals target: {src} -> {tgt}"
            )

            # 2. Target must NOT be a low-usage color
            assert tgt not in low_usage, (
                f"Target {tgt} is in low_usage set {low_usage}"
            )

            # 3. No reverse mapping (no cycles)
            assert merge_map.get(tgt) != src, (
                f"Cycle detected: {src} -> {tgt} and {tgt} -> {src}"
            )


def _scaled_rgb_coordinates(rgb_array: np.ndarray) -> np.ndarray:
    """Small deterministic coordinate space for exact boundary/tie fixtures."""
    return np.asarray(rgb_array, dtype=np.float64) * 0.5


def _entry(rgb: Tuple[int, int, int], percentage: float) -> dict:
    return {
        "hex": f"#{rgb[0]:02x}{rgb[1]:02x}{rgb[2]:02x}",
        "color": rgb,
        "percentage": percentage,
    }


def test_color_merger_uses_ucs_distance_and_phase_3a_default() -> None:
    merger = ColorMerger(srgb_to_cam16_ucs)
    color1 = (255, 0, 0)
    color2 = (240, 10, 20)

    expected = float(cam16_ucs_distance(
        srgb_to_cam16_ucs(np.array([color1], dtype=np.uint8)),
        srgb_to_cam16_ucs(np.array([color2], dtype=np.uint8)),
    )[0])

    assert merger.DEFAULT_MAX_DISTANCE == 10.0
    assert merger.calculate_color_distance(color1, color2) == expected


def test_merge_target_equal_distance_prefers_usage_and_includes_threshold() -> None:
    merger = ColorMerger(_scaled_rgb_coordinates)
    source = _entry((20, 0, 0), 0.4)
    lower = _entry((0, 0, 0), 40.0)
    higher_usage = _entry((40, 0, 0), 59.6)
    palette = [source, lower, higher_usage]

    # Both targets are exactly 10 units away; the inclusive boundary accepts
    # both, and the higher-usage target wins the equal-distance tie.
    assert merger.find_merge_target(source["hex"], palette, 10.0, {source["hex"]}) == higher_usage["hex"]
    assert merger.find_merge_target(source["hex"], palette, 9.999, {source["hex"]}) is None


def test_merge_map_does_not_chain_through_other_low_usage_colors() -> None:
    merger = ColorMerger(_scaled_rgb_coordinates)
    high = _entry((0, 0, 0), 99.0)
    near_high = _entry((20, 0, 0), 0.4)
    tail = _entry((40, 0, 0), 0.6)

    merge_map = merger.build_merge_map(
        [high, near_high, tail], threshold_percent=1.0, max_distance=15.0
    )

    # tail -> near_high -> high would be a transitive chain through a color
    # that is itself removed. Only the direct high-usage merge is legal.
    assert merge_map == {near_high["hex"]: high["hex"]}


def test_merge_quality_has_10_5_ucs_half_life() -> None:
    merger = ColorMerger(_scaled_rgb_coordinates)
    target = _entry((0, 0, 0), 99.5)
    source = _entry((21, 0, 0), 0.5)
    merge_map = {source["hex"]: target["hex"]}

    quality = merger.calculate_quality_metric(
        [target, source], [_entry(target["color"], 100.0)], merge_map
    )

    assert quality == pytest.approx(50.0)
