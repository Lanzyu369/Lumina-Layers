"""Independent component propagation must preserve the retained v3 results."""
from copy import deepcopy
from itertools import product

import numpy as np
import pytest

from core import backed_gradient_fitting_v2 as legacy
from core.backed_gradient_material import (
    BackedGradientComponent, BackedGradientReference, BackedGradientMaterialModel,
    component_from_parameters, reference_from_parameters,
)
from core.backed_gradient_smooth import BackedGradientSmoothTransport
from core.errors import CoreValidationError


@pytest.fixture
def original():
    symbols = ("R", "Y", "B", "W", "K")
    vector = legacy._initial(symbols, 0)
    return BackedGradientSmoothTransport(
        {symbol: vector[part] for symbol, part in legacy._slices(symbols).items()},
        {"W": [97., 98., 96.], "K": [.01, .02, 0.]},
    )


def test_components_preserve_all_material_thickness_predictions(original):
    parameters = original.to_parameters()
    reference = reference_from_parameters(parameters)
    model = BackedGradientMaterialModel(reference)
    for symbol in original.fitted_materials:
        component = component_from_parameters(parameters, symbol)
        for backing in ("W", "K"):
            thickness = np.array([0., .08, .16, .24, .32, .64, 1.28, 2., 3.])
            np.testing.assert_allclose(model.predict_backed(component, backing, thickness),
                                       original.predict_backed(symbol, backing, thickness), atol=1e-12, rtol=0.)


def test_indexed_recipes_keep_layer_order_and_physics_across_batch_boundaries(original):
    parameters = original.to_parameters()
    symbols = original.fitted_materials
    reference = reference_from_parameters(parameters)
    model = BackedGradientMaterialModel(reference)
    components = [component_from_parameters(parameters, symbol) for symbol in symbols]
    recipes = ["RYBWW", "WWBYR", "RYYBB", "BBYYR"] * 513
    indices = np.array([[symbols.index(symbol) for symbol in recipe[::-1]] for recipe in recipes])
    for backing in ("W", "K"):
        np.testing.assert_allclose(
            model.predict_recipes(components, indices, .08, backing=components[symbols.index(backing)], backing_mm=2.6),
            original.predict_recipes(recipes, backing), atol=1e-12, rtol=0.,
        )
    predicted = model.predict_recipes(components, indices[:2], .08, backing=reference.white, backing_mm=2.6)
    assert not np.allclose(predicted[0], predicted[1])


def test_same_kind_materials_and_other_backing_are_independent(original):
    parameters = original.to_parameters()
    reference = reference_from_parameters(parameters)
    before = reference.to_dict()
    red = component_from_parameters(parameters, "R")
    other_red = BackedGradientComponent("color", (0., 1., 2., 3., 1., 1., .6, 0., 565.))
    other_white = BackedGradientComponent("white", (-3., 1., 2., 1., .6))
    model = BackedGradientMaterialModel(reference)
    predicted = model.predict_recipes([red, other_red, other_white], np.array([[0, 0], [1, 1], [2, 2]]), .08,
                                       backing=other_red, backing_mm=1.12)
    assert np.unique(predicted, axis=0).shape == (3, 3)
    assert reference.to_dict() == before
    homogeneous = model.predict_recipes([other_white], np.zeros((1, 10), dtype=int), .08,
                                          backing=other_white, backing_mm=2.2)
    np.testing.assert_allclose(homogeneous[0], model.predict_backed(other_white, "W", 3.), atol=1e-12, rtol=0.)


def test_reference_and_components_roundtrip_without_mutating_source(original):
    source = {"input_hash": "original", "samples": [{"xyz": [0., 101., 105.]}]}
    reference = reference_from_parameters(original.to_parameters(), source=source)
    source["samples"].clear()
    restored = BackedGradientReference.from_dict(reference.to_dict())
    assert len(restored.source["samples"]) == 1
    assert restored.to_dict() == reference.to_dict()
    assert BackedGradientComponent.from_dict(reference.white.to_dict()) == reference.white
    with pytest.raises(CoreValidationError):
        BackedGradientComponent("color", (1., 2.))
    bad = deepcopy(reference.to_dict())
    bad["anchors"]["W"][0] = 0.
    with pytest.raises(CoreValidationError):
        BackedGradientReference.from_dict(bad)


def test_native_zero_and_over_100_are_not_clipped(original):
    payload = original.to_parameters()
    payload["reference_anchors"] = {"W": [105., 103., 110.], "K": [0., 0., 0.]}
    reference = reference_from_parameters(payload)
    model = BackedGradientMaterialModel(reference)
    np.testing.assert_allclose(model.predict_backed(reference.white, "W", .24), [105., 103., 110.], atol=1e-12)
    np.testing.assert_allclose(model.predict_backed(reference.black, "K", .24), [0., 0., 0.], atol=1e-12)


def test_explicit_original_backings_preserve_all_1024_recipes(original):
    reference = reference_from_parameters(original.to_parameters())
    model = BackedGradientMaterialModel(reference, {"W": reference.white.to_dict(), "K": reference.black.to_dict()})
    palette = "RYBW"
    components = [component_from_parameters(original.to_parameters(), symbol) for symbol in palette]
    recipes = ["".join(values) for values in product(palette, repeat=5)]
    indices = np.array([[palette.index(symbol) for symbol in recipe[::-1]] for recipe in recipes])
    for backing in ("W", "K"):
        result = model.predict_recipes(components, indices, .08, backing=model.backings[backing], backing_mm=2.6)
        np.testing.assert_allclose(result, original.predict_recipes(recipes, backing), atol=1e-12, rtol=0.)


def test_selected_generic_backings_change_propagation_without_reanchoring_xyz(original):
    reference = reference_from_parameters(original.to_parameters())
    before = reference.to_dict()
    actual_white = BackedGradientComponent("color", (-3., -3.5, -4., -4.5, .8, .4, .65, 0., 565.))
    actual_black = BackedGradientComponent("color", (2., 2.5, 3., 3.5, -2., .4, .65, 0., 565.))
    coating = component_from_parameters(original.to_parameters(), "R")
    changed = BackedGradientMaterialModel(reference, {"W": actual_white, "K": actual_black})
    unchanged = BackedGradientMaterialModel(reference)
    for role, backing in changed.backings.items():
        actual = changed.predict_backed(coating, role, .16)
        expected = unchanged.predict_recipes([coating], np.array([[0]]), .16, backing=backing, backing_mm=2.84)[0]
        np.testing.assert_array_equal(actual, expected)
        assert not np.allclose(actual, unchanged.predict_backed(coating, role, .16))
    for component in (reference.white, reference.black, actual_white, actual_black):
        np.testing.assert_allclose(changed.predict_backed(component, "W", 3.),
                                   unchanged.predict_backed(component, "W", 3.), atol=1e-12, rtol=0.)
    assert reference.to_dict() == before
    assert not np.allclose(changed.predict_backed(actual_white, "W", 3.), reference.anchors["W"])


def test_actual_backings_require_both_materials(original):
    reference = reference_from_parameters(original.to_parameters())
    with pytest.raises(CoreValidationError, match="actual white and black"):
        BackedGradientMaterialModel(reference, {"W": reference.white})


@pytest.mark.parametrize("layer_count", [0, 5, 8, 10])
@pytest.mark.parametrize("backing_symbol", ["W", "K", "R"])
def test_compiled_recipes_match_numpy_fallback(original, monkeypatch, layer_count, backing_symbol):
    from core import backed_gradient_material as material_mod

    parameters = original.to_parameters()
    reference = reference_from_parameters(parameters)
    model = BackedGradientMaterialModel(reference)
    fluo = BackedGradientComponent("color", (*np.log([20., 8., .03, .02]), np.log(2.), 1., .7, 0.6, 573.0))
    components = [component_from_parameters(parameters, symbol) for symbol in original.fitted_materials] + [fluo]
    backing = components[original.fitted_materials.index(backing_symbol)]
    recipes = np.random.default_rng(725).integers(0, len(components), (257, layer_count))
    actual = model.predict_recipes(components, recipes, .08, backing=backing, backing_mm=1.2)
    monkeypatch.setattr(material_mod, "predict_six_stream_batched", None)
    expected = model.predict_recipes(components, recipes, .08, backing=backing, backing_mm=1.2)
    np.testing.assert_allclose(actual, expected, rtol=1e-11, atol=1e-11)


def test_predict_backed_matches_predict_recipes_for_passive_and_fluorescent_components(original):
    parameters = original.to_parameters()
    reference = reference_from_parameters(parameters)
    model = BackedGradientMaterialModel(reference)
    passive = component_from_parameters(parameters, "R")
    fluo = BackedGradientComponent("color", (*np.log([20., 8., .03, .02]), np.log(2.), 1., .7, 0.55, 575.0))
    for comp in (passive, fluo):
        for role, backing in (("W", reference.white), ("K", reference.black)):
            for d in (.08, .32):
                p_backed = model.predict_backed(comp, role, d)
                p_recipe = model.predict_recipes([comp], np.array([[0]], dtype=np.int32), d, backing=backing, backing_mm=3.0 - d)[0]
                np.testing.assert_allclose(p_backed, p_recipe, rtol=1e-11, atol=1e-10)
    # 5x0.08 mm == 1x0.40 mm even with strong fluorescence
    split = model.predict_recipes([fluo], np.zeros((1, 5), dtype=np.int32), .08, backing=reference.white, backing_mm=2.6)[0]
    single = model.predict_backed(fluo, "W", .40)
    np.testing.assert_allclose(split, single, rtol=1e-12, atol=1e-12)


def test_kynix_v4_black_and_white_archives_accurately_model_thin_black():
    from pathlib import Path
    from core.backed_gradient_archive import load_backed_gradient_archive
    from core.backed_gradient_material import _spectra
    from core.backed_gradient_six_stream import load_six_stream_quadrature
    from core.backed_gradient_smooth import SPECTRAL_SMOOTH_MODEL_ID
    from core.colorchecker.color_metrics import delta_e_2000
    from core.km_xyz import km_relative_xyz_to_lab

    kynix_dir = Path(__file__).resolve().parents[1] / "materials" / "LuminaBox" / "KYNIX"
    if not (kynix_dir / "PETG白色").is_dir() or not (kynix_dir / "PETG黑色").is_dir():
        pytest.skip("KYNIX archives unavailable")
    w_main, _w_meas, w_fit = load_backed_gradient_archive(kynix_dir / "PETG白色")
    k_main, k_meas, k_fit = load_backed_gradient_archive(kynix_dir / "PETG黑色")
    assert w_main["optical_model"] == k_main["optical_model"] == SPECTRAL_SMOOTH_MODEL_ID

    black_comp = BackedGradientComponent.from_dict(k_fit["component"])
    k_abs, _, _, _, _, _ = _spectra(black_comp)
    quad = load_six_stream_quadrature()
    idx_450 = int(np.argmin(np.abs(quad.wavelengths_nm - 450.0)))
    idx_650 = int(np.argmin(np.abs(quad.wavelengths_nm - 650.0)))
    assert k_abs[idx_450] > k_abs[idx_650]

    ref = BackedGradientReference.from_dict(k_fit["reference"])
    model = BackedGradientMaterialModel(ref)
    kw_008 = next(s for s in k_meas["samples"] if s["backing"] == "W" and abs(float(s["overlay_mm"]) - 0.08) < 1e-6)
    pred = model.predict_backed(black_comp, "W", 0.08)
    obs = np.asarray(kw_008["reflectance_percent_xyz"], dtype=float)
    de00 = float(delta_e_2000(km_relative_xyz_to_lab(obs / 100.0)[None], km_relative_xyz_to_lab(pred / 100.0)[None])[0])
    assert de00 < 3.0
