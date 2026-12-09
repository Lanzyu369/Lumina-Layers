"""Finite-backing spectral transport invariants and serialization boundaries."""
import copy

import numpy as np
import pytest

from core.backed_gradient_optics import BackedGradientOptics
from core.backed_gradient_six_stream import (
    _doubling_slab_rt_band,
    combine_single_with_rear,
    evaluate_stack_latent_xyz,
    hg_phase_matrices,
    load_six_stream_quadrature,
    material_eigen_system,
    slab_rt_from_eigen,
)
from core.backed_gradient_transport import (
    BackedGradientTransport,
    SPECTRAL_SIX_STREAM_MODEL_ID,
    _expand_material_spectra,
)
from core.errors import CoreValidationError


def model():
    coefficients = {
        "R": [*np.log([25., 20., 5., .1]), np.log(1.), 1., .7, 0., 565.],
        "Y": [*np.log([20., 8., .03, .02]), np.log(2.), 1., .7, 0., 565.],
        "B": [*np.log([.01, 1., 25., 25.]), np.log(1.), 1., .7, 0., 565.],
        "W": [np.log(.02), 0., np.log(1.), 1., .7],
        "K": [np.log(10.), .5, np.log(.05), 0., .7],
    }
    return BackedGradientTransport(coefficients, {"W": [96.65, 96.52, 101.25], "K": [.102, .080, .066]})


def test_same_material_five_layers_equal_continuous_overlay_for_each_real_backing():
    operator = model()
    for backing in ("W", "K"):
        for symbol in operator.fitted_materials:
            split = operator.predict_recipes([symbol * 5], backing)[0]
            continuous = operator.predict_backed(symbol, backing, .4)
            np.testing.assert_allclose(split, continuous, rtol=1e-11, atol=1e-10)


def test_bare_references_and_homogeneous_three_mm_controls_are_fixed_anchors():
    operator = model()
    for backing in ("W", "K"):
        for material in operator.fitted_materials:
            np.testing.assert_allclose(operator.predict_backed(material, backing, 0), operator.anchors[backing], atol=1e-10)
        readings = operator.predict_backed(backing, backing, np.array([.08, .16, .24, .32, .64, 1.28, 2.]))
        np.testing.assert_allclose(readings, np.tile(operator.anchors[backing], (7, 1)), atol=1e-10)
    assert operator.predict_backed("W", "W", .24)[2] > 100


def test_recipe_position_matches_visible_face_instead_of_per_recipe_correction():
    operator = model()
    forward = operator.predict_recipes(["RYBWW", "WWBYR", "RYYBB", "BBYYR"], "W")
    assert np.max(np.abs(forward[0] - forward[1])) > 1
    assert np.max(np.abs(forward[2] - forward[3])) > 1
    single = np.vstack([operator.predict_recipes([recipe], "W")[0] for recipe in ["RYBWW", "WWBYR", "RYYBB", "BBYYR"]])
    np.testing.assert_allclose(forward, single, rtol=1e-13, atol=1e-12)


def test_backing_decreases_by_overlay_thickness_and_can_change_recipe_predictions():
    operator = model()
    white = operator.predict_backed("R", "W", np.array([.08, .32, 2.]))
    black = operator.predict_backed("R", "K", np.array([.08, .32, 2.]))
    assert np.max(white[0] - black[0]) > 10
    assert np.max(white[-1] - black[-1]) < np.max(white[0] - black[0])
    assert np.isfinite(white).all() and np.isfinite(black).all()


def test_batched_samples_match_individual_predictions_for_both_backings_and_thicknesses():
    operator = model()
    materials = tuple(symbol for symbol in operator.fitted_materials for _ in range(2))
    backings = ("W", "K") * len(operator.fitted_materials)
    thicknesses = np.linspace(.08, 2., len(materials))
    batch = operator.predict_samples(materials, backings, thicknesses)
    single = np.array([operator.predict_backed(symbol, backing, d)
                       for symbol, backing, d in zip(materials, backings, thicknesses)])
    np.testing.assert_allclose(batch, single, atol=1e-11, rtol=1e-12)
    assert operator.predict_samples([], [], []).shape == (0, 3)
    with pytest.raises(CoreValidationError):
        operator.predict_samples(["R"], ["W", "K"], [.08])
    with pytest.raises(CoreValidationError):
        operator.predict_samples(["R"], ["W"], [float("inf")])


def test_explicit_recipe_backing_keeps_bare_three_mm_anchor_and_changes_actual_geometry():
    operator = model()
    recipe = ["RYBWW"]
    default = operator.predict_recipes(recipe, "W")
    explicit = operator.predict_recipes(recipe, "W", backing_mm=2.6)
    np.testing.assert_array_equal(default, explicit)
    changed = operator.predict_recipes(recipe, "W", backing_mm=1.)
    assert np.max(np.abs(changed - default)) > .01
    assert operator.total_mm == 3.
    np.testing.assert_allclose(operator.predict_backed("W", "W", .24), operator.anchors["W"], atol=1e-10)
    for thickness in [0., -.1, float("nan"), True]:
        with pytest.raises(CoreValidationError):
            operator.predict_recipes(recipe, "W", backing_mm=thickness)


def test_spectral_schema_roundtrip_is_independent_and_coefficients_are_immutable():
    operator = model()
    exported = operator.to_parameters()
    assert exported["family"] == "spectral_six_stream"
    assert exported["model_id"] == SPECTRAL_SIX_STREAM_MODEL_ID
    assert len(exported["materials"]["R"]) == 9
    assert len(exported["materials"]["W"]) == 5
    assert len(exported["materials"]["K"]) == 5
    assert "absorption_xyz" not in exported["materials"]["R"]
    restored = BackedGradientTransport.from_parameters(exported)
    codes = ["RYBWW", "WWBYR", "RYYBB", "BBYYR"]
    np.testing.assert_array_equal(restored.predict_recipes(codes, "W"), operator.predict_recipes(codes, "W"))
    with pytest.raises(CoreValidationError):
        BackedGradientOptics.from_parameters(exported)
    with pytest.raises(ValueError):
        operator.coefficients["W"][0] = 0
    with pytest.raises(ValueError):
        operator.anchors["K"][0] = 1


def test_no_surrogate_for_unmeasured_cmg_and_invalid_geometry_is_rejected():
    operator = model()
    with pytest.raises(CoreValidationError, match="not fitted"):
        operator.predict_backed("C", "W", .24)
    for thickness in [-.08, 3.08, float("nan")]:
        with pytest.raises(CoreValidationError):
            operator.predict_backed("R", "W", thickness)
    for codes in [[], ["RYBWW", "RYB"], ["RYYBC"]]:
        with pytest.raises(CoreValidationError):
            operator.predict_recipes(codes, "W")
    with pytest.raises(CoreValidationError):
        operator.predict_recipes(["R" * 38], "W")
    with pytest.raises(CoreValidationError):
        operator.predict_recipes(["RYBWW"], "W", True)


def test_restore_rejects_legacy_id_and_nonfinite_spectral_fields():
    exported = model().to_parameters()
    changed = copy.deepcopy(exported)
    changed["model_id"] = "backed_gradient_effective_two_flux/v1"
    with pytest.raises(CoreValidationError, match="Unsupported"):
        BackedGradientTransport.from_parameters(changed)
    changed = copy.deepcopy(exported)
    changed["materials"]["W"]["absorption_power"] = float("nan")
    with pytest.raises(CoreValidationError):
        BackedGradientTransport.from_parameters(changed)


@pytest.mark.parametrize("field,value", [
    ("surface_model", "different_surface"), ("internal_interfaces", "air_between_layers"),
    ("observation_mapping", "white_gain_per_material"), ("native_black_floor", False),
    ("native_black_floor", 1),
])
def test_restore_rejects_declared_observation_boundaries_it_cannot_reproduce(field, value):
    exported = model().to_parameters()
    exported[field] = value
    with pytest.raises(CoreValidationError, match="Unsupported"):
        BackedGradientTransport.from_parameters(exported)


def test_restore_rejects_missing_extra_or_ambiguous_coefficient_fields():
    exported = model().to_parameters()
    for change in ("missing_material", "extra_material", "extra_coefficient", "missing_coefficient"):
        changed = copy.deepcopy(exported)
        if change == "missing_material":
            changed["materials"].pop("R")
        elif change == "extra_material":
            changed["materials"]["C"] = dict(changed["materials"]["R"])
        elif change == "extra_coefficient":
            changed["materials"]["W"]["per_material_gain"] = 1.
        else:
            changed["materials"]["K"].pop("asymmetry_g")
        with pytest.raises(CoreValidationError):
            BackedGradientTransport.from_parameters(changed)
    changed = copy.deepcopy(exported)
    changed["materials"]["R"]["asymmetry_g"] = 1.1
    with pytest.raises(CoreValidationError):
        BackedGradientTransport.from_parameters(changed)


def test_zero_black_anchor_and_bright_white_are_preserved_after_whole_stack_mapping():
    payload = model().to_parameters()
    payload["reference_anchors"] = {"W": [101.25, 103.5, 109.125], "K": [0., 0., 0.]}
    operator = BackedGradientTransport.from_parameters(payload)
    for backing in ("W", "K"):
        expected = np.asarray(payload["reference_anchors"][backing])
        for material in operator.fitted_materials:
            np.testing.assert_allclose(operator.predict_backed(material, backing, 0), expected, atol=1e-10)
        np.testing.assert_allclose(operator.predict_recipes([backing * 5], backing)[0], expected, atol=1e-10)
    assert np.min(operator.predict_recipes(["WWWWW"], "W")) > 100
    predictions = operator.predict_recipes(["RYBWW", "WWBYR", "RYYBB", "BBYYR"], "K")
    assert np.isfinite(predictions).all()
    assert np.min(predictions) >= 0


def test_fixed_spectral_grid_and_xyz_weights_cannot_be_changed_by_a_fit():
    from core.lumina_box_spectral import load_box_spectral_basis

    basis = load_box_spectral_basis()
    np.testing.assert_array_equal(basis.wavelengths, np.arange(360., 835., 5.))
    np.testing.assert_array_equal(basis.anchors, np.linspace(450., 650., 4))
    assert basis.weights.shape == (3, 95)
    assert np.min(basis.weights) >= 0
    np.testing.assert_allclose(basis.weights.sum(axis=1), np.ones(3), atol=1e-12, rtol=0)
    for values in (basis.wavelengths, basis.anchors, basis.weights):
        assert not values.flags.writeable
        with pytest.raises(ValueError):
            values.flat[0] = 0


def test_six_stream_eigensolver_matches_expm_doubling_and_conserves_energy():
    quad = load_six_stream_quadrature()
    for g in (-0.3, 0.0, 0.5, 0.65, 0.85):
        pf, pb = hg_phase_matrices(g)
        np.testing.assert_allclose((pf + pb).sum(axis=1), 1.0, atol=1e-12, rtol=0.0)
        np.testing.assert_allclose((quad.quad_weights @ (pf + pb)) / quad.quad_weights, 1.0, atol=1e-12, rtol=0.0)

        # Physical absorption: eigensolver matches expm doubling to ~1e-9
        k_phys = np.full(len(quad.wavelengths_nm), 0.05, dtype=np.float64)
        s_band = np.full(len(quad.wavelengths_nm), 4.0, dtype=np.float64)
        eig = material_eigen_system(k_phys, s_band, g)
        r_eig, t_eig = slab_rt_from_eigen(eig, 0.32)
        for band in (0, 17, 34):
            r_expm, t_expm = _doubling_slab_rt_band(float(k_phys[band]), float(s_band[band]), pf, pb, 0.32)
            np.testing.assert_allclose(r_eig[band], r_expm, atol=1e-8, rtol=1e-8)
            np.testing.assert_allclose(t_eig[band], t_expm, atol=1e-8, rtol=1e-8)

        # Near-lossless energy conservation across all 6 streams for all allowed g including g=0.85
        k_zero = np.full(len(quad.wavelengths_nm), 1e-12, dtype=np.float64)
        s_high = np.full(len(quad.wavelengths_nm), 200.0, dtype=np.float64)
        eig_zero = material_eigen_system(k_zero, s_high, g)
        r_z, t_z = slab_rt_from_eigen(eig_zero, 3.0)
        flux = quad.flux_weights[None, None, :]
        col_conservation = (flux @ (r_z + t_z)).squeeze(1) / quad.flux_weights[None, :]
        np.testing.assert_allclose(col_conservation, 1.0, atol=1e-7, rtol=0.0)


def test_six_stream_high_g_lossless_strict_energy_conservation():
    quad = load_six_stream_quadrature()
    eye6 = np.eye(6, dtype=np.float64)
    for g in (0.65, 0.85):
        pf, pb = hg_phase_matrices(g)
        k_small = np.full(len(quad.wavelengths_nm), 1e-6, dtype=np.float64)
        s_high = np.full(len(quad.wavelengths_nm), 200.0, dtype=np.float64)
        eig = material_eigen_system(k_small, s_high, g)
        r_slab, t_slab = slab_rt_from_eigen(eig, 3.0)
        r_expm, t_expm = _doubling_slab_rt_band(1e-6, 200.0, pf, pb, 3.0)
        np.testing.assert_allclose(r_slab[0], r_expm, atol=1e-8, rtol=1e-8)
        np.testing.assert_allclose(t_slab[0], t_expm, atol=1e-8, rtol=1e-8)
        col_sum = (quad.flux_weights @ (r_slab[0] + t_slab[0])) / quad.flux_weights
        assert float(np.max(col_sum)) <= 1.0 + 1e-10
        assert float(np.min(col_sum)) >= 0.9999

        r_tot, t_to_rear = combine_single_with_rear(r_slab, t_slab)
        for inc in (quad.incident_45, quad.incident_0):
            r_front = 1.0 - float(np.sum(quad.flux_weights * inc))
            iu_top = np.linalg.solve(eye6 - r_tot[0] @ quad.r_internal_diag, r_tot[0] @ inc)
            i_down_top = inc + quad.r_internal * iu_top
            i_bot = t_to_rear[0] @ i_down_top
            r_emergent = float(np.sum(quad.flux_weights * quad.t_internal * iu_top))
            t_emergent = float(np.sum(quad.flux_weights * quad.t_internal * i_bot))
            total_out = r_front + r_emergent + t_emergent
            assert 0.9999 <= total_out <= 1.0 + 1e-7

    operator = model()
    k_r, s_r, g_r, eta_r, _, em_r = operator._spectra["R"]
    k_w, s_w, g_w, _, _, _ = operator._spectra["W"]
    eig_r = material_eigen_system(k_r, s_r, g_r)
    eig_w = material_eigen_system(k_w, s_w, g_w)
    for thickness in (.08, .16, .64):
        latent, _ = evaluate_stack_latent_xyz(
            [eig_r], [thickness], [eta_r], [em_r], eig_w, 3.0 - thickness,
        )
        expected = operator.anchors["K"] + (operator.anchors["W"] - operator.anchors["K"]) * (
            latent - operator._black_latent
        ) / (operator._white_latent - operator._black_latent)
        np.testing.assert_allclose(operator.predict_backed("R", "W", thickness), np.maximum(expected, 0.), atol=1e-9, rtol=1e-10)


def test_spectral_black_validation_and_wavelength_dependence():
    operator = model()
    k_spec, _, _, _, _, _ = operator._spectra["K"]
    quad = load_six_stream_quadrature()
    idx_450 = int(np.argmin(np.abs(quad.wavelengths_nm - 450.0)))
    idx_650 = int(np.argmin(np.abs(quad.wavelengths_nm - 650.0)))
    assert k_spec[idx_450] > k_spec[idx_650]
    with pytest.raises(CoreValidationError, match="needs 5 finite"):
        BackedGradientTransport(
            {**{s: list(operator.coefficients[s]) for s in operator.fitted_materials if s != "K"},
             "K": [np.log(10.), np.log(.05), 0., .7]},
            operator.anchors,
        )
    with pytest.raises(CoreValidationError, match="needs 9 finite"):
        BackedGradientTransport(
            {**{s: list(operator.coefficients[s]) for s in operator.fitted_materials if s != "R"},
             "R": [0., 0., 0., 0., 0., 0., .7]},
            operator.anchors,
        )


def test_six_stream_fluorescent_subdivision_is_exact_across_layer_splitting():
    coeffs = {
        "Y": [*np.log([20., 8., .03, .02]), np.log(2.), 1., .7, 0.6, 573.0],
        "W": [np.log(.02), 0., np.log(1.), 1., .7],
        "K": [np.log(10.), .5, np.log(.05), 0., .7],
    }
    op = BackedGradientTransport(coeffs, {"W": [96.65, 96.52, 101.25], "K": [.102, .080, .066]}, fitted_materials=("Y", "W", "K"))
    np.testing.assert_allclose(op.predict_recipes(["YYYYY"], "W"), op.predict_backed("Y", "W", 0.40)[None], atol=1e-12, rtol=0.0)
    assert op.predict_backed("Y", "W", 0.08)[1] > op.anchors["W"][1] - 5.0
    _abs, _scat, _g, eta, peak, em = _expand_material_spectra("color", np.asarray(coeffs["Y"], dtype=float))
    assert eta == pytest.approx(0.6) and peak == pytest.approx(573.0) and float(em.sum()) > 0.0
