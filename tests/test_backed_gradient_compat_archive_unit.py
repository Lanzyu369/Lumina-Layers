"""Legacy-compatible archives derived from Lumina Box captures."""

import json
from copy import deepcopy
from pathlib import Path
from uuid import uuid4

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routers.backed_gradient import get_gradient_store, router
from core import backed_gradient_fitting_v2 as legacy
from core.backed_gradient_backing_store import backing_material_snapshot, get_backing_material
from core.backed_gradient_compat_archive import (
    compat_observations, fit_compat_parameters, save_compat_archive,
)
from core.backed_gradient_material import reference_from_parameters
from core.backed_gradient_product_store import create_material_dataset, save_backing_reference
from core.backed_gradient_smooth import BackedGradientSmoothTransport
from core.backed_gradient_store import BackedGradientStore, THICKNESSES_MM
from core.errors import CoreValidationError
from core.material_lut_synthesis import load_material_params

URL = "/api/extractor/lumina-box/backed-gradient"
WHITE_ANCHOR = [95.0, 96.0, 94.0]
BLACK_ANCHOR = [3.0, 3.0, 4.0]


def _curve(anchor, asymptote=(30.0, 10.0, 12.0), rates=(1.2, 3.0, 3.0)):
    return {
        thickness: [round(a + (c - a) * float(np.exp(-rate * thickness)), 6)
                    for a, c, rate in zip(asymptote, anchor, rates)]
        for thickness in THICKNESSES_MM
    }


def _rows(symbol="R"):
    rows = []
    for backing, anchor in (("W", WHITE_ANCHOR), ("K", BLACK_ANCHOR)):
        for thickness, xyz in _curve(anchor).items():
            rows.append({"material_symbol": symbol, "backing": backing, "overlay_mm": thickness,
                         "sample_role": "coated", "reflectance_percent_xyz": xyz})
    return rows


def _snapshot(**overrides):
    snapshot = {
        "dataset_id": "dataset-compat-1", "dataset_revision": 3, "input_hash": "hash-1",
        "name": "PETG Red", "brand": "Example", "material_type": "PETG", "material_symbol": "R",
        "samples": _rows(),
        "backing_material_ids": {"W": "white-1", "K": "black-1"},
        "backing_material_versions": {"W": "white-v1", "K": "black-v1"},
        "backing_documents": [
            {"material_id": "white-1", "version_id": "white-v1", "role": "W",
             "snapshot": {"bare_xyz": WHITE_ANCHOR}},
            {"material_id": "black-1", "version_id": "black-v1", "role": "K",
             "snapshot": {"bare_xyz": BLACK_ANCHOR}},
        ],
    }
    snapshot.update(overrides)
    return snapshot


def _reference_dict():
    vector = legacy._initial(("W", "K"), 0)
    operator = BackedGradientSmoothTransport(
        {symbol: vector[part] for symbol, part in legacy._slices(("W", "K")).items()},
        {"W": [97.0, 98.0, 100.5], "K": [0.0, 0.0, 0.0]}, fitted_materials=("W", "K"),
    )
    return reference_from_parameters(operator.to_parameters(), source={"test": "compat"}).to_dict()


def _backing_snapshot(role):
    opposite = "K" if role == "W" else "W"
    own_anchor = WHITE_ANCHOR if role == "W" else BLACK_ANCHOR
    opposite_anchor = BLACK_ANCHOR if role == "W" else WHITE_ANCHOR
    samples = [
        {"material_symbol": role, "backing": opposite, "overlay_mm": thickness,
         "sample_role": "coated", "reflectance_percent_xyz": xyz}
        for thickness, xyz in _curve(opposite_anchor).items()
    ]
    return {
        "dataset_id": f"backing-{role}", "dataset_revision": 2, "input_hash": f"hash-{role}",
        "name": "White PETG" if role == "W" else "Black PETG", "brand": "Example",
        "material_type": "PETG", "material_symbol": role, "role": role,
        "bare_xyz": own_anchor, "samples": samples,
        "opposite": {"material_id": f"opp-{opposite}", "version_id": f"opp-v1",
                     "snapshot": {"bare_xyz": opposite_anchor}},
    }


@pytest.fixture
def client_and_store(tmp_path):
    store = BackedGradientStore(tmp_path)
    app = FastAPI()
    app.include_router(router, prefix="/api/extractor")
    app.dependency_overrides[get_gradient_store] = lambda: store
    with TestClient(app) as client:
        yield client, store


def _api_material(client, store, reference_pair):
    dataset = create_material_dataset(store, {
        "name": "PETG Red", "brand": "Example", "material_type": "PETG",
        "white_backing_id": reference_pair["W"]["material_id"],
        "black_backing_id": reference_pair["K"]["material_id"],
    })
    for row in _rows():
        store.save_capture(dataset["dataset_id"], {
            "capture_id": str(uuid4()), "measurement_id": str(uuid4()),
            "material_symbol": "material", "backing": row["backing"], "sample_role": "coated",
            "overlay_mm": row["overlay_mm"], "reflectance_percent_xyz": row["reflectance_percent_xyz"],
        })
    return dataset


def _projected_pair(store):
    from tests.support.black_white_materials import register_black_white

    return register_black_white(store, _reference_dict())

# Prototype regression fixture: Inslogic PLA red archive converted by the isolated
# prototype; expected values are its stage_A_parameters.json output.
PROTOTYPE_ROWS = [{'backing': 'K', 'overlay_mm': 0.08, 'reflectance_percent_xyz': [1.867706, 1.612493, 1.68363]}, {'backing': 'K', 'overlay_mm': 0.16, 'reflectance_percent_xyz': [2.937099, 2.349631, 2.376822]}, {'backing': 'K', 'overlay_mm': 0.24, 'reflectance_percent_xyz': [3.885697, 2.771826, 2.534413]}, {'backing': 'K', 'overlay_mm': 0.32, 'reflectance_percent_xyz': [4.645708, 3.190011, 2.596062]}, {'backing': 'K', 'overlay_mm': 0.64, 'reflectance_percent_xyz': [7.69234, 4.725726, 2.80675]}, {'backing': 'K', 'overlay_mm': 1.28, 'reflectance_percent_xyz': [11.977738, 6.667121, 3.012374]}, {'backing': 'K', 'overlay_mm': 2.0, 'reflectance_percent_xyz': [14.674814, 7.880314, 3.354575]}, {'backing': 'W', 'overlay_mm': 0.08, 'reflectance_percent_xyz': [68.309113, 52.382164, 39.73914]}, {'backing': 'W', 'overlay_mm': 0.16, 'reflectance_percent_xyz': [54.108948, 35.97823, 20.894138]}, {'backing': 'W', 'overlay_mm': 0.24, 'reflectance_percent_xyz': [45.736946, 27.260286, 11.787606]}, {'backing': 'W', 'overlay_mm': 0.32, 'reflectance_percent_xyz': [40.056553, 22.133295, 7.255702]}, {'backing': 'W', 'overlay_mm': 0.64, 'reflectance_percent_xyz': [30.389795, 15.337025, 4.129986]}, {'backing': 'W', 'overlay_mm': 1.28, 'reflectance_percent_xyz': [23.40597, 11.711831, 3.880974]}, {'backing': 'W', 'overlay_mm': 2.0, 'reflectance_percent_xyz': [20.54427, 10.528399, 4.069064]}]
PROTOTYPE_ANCHORS = {'K': [0.604092, 0.588779, 0.478098], 'W': [105.641602, 106.294823, 106.472801]}
PROTOTYPE_EXPECTED = {'E': [0.34823970569016244, 0.017797675395787665, 0.031877317916734337], 'k': [0.8878167082070877, 11.845358358356256, 11.796347808475335], 'white': [1.0, 1.0, 1.0], 'black': [0.006960217897013416, 0.0056966372178020724, 0.004621797007445433]}


def test_prototype_archive_values_are_reproduced_and_loadable(tmp_path):
    snapshot = _snapshot(
        name="PLA红色", brand="Inslogic", material_type="PLA",
        samples=[{**row, "material_symbol": "R"} for row in PROTOTYPE_ROWS],
        backing_documents=[
            {"material_id": "white-1", "version_id": "white-v1", "role": "W",
             "snapshot": {"bare_xyz": PROTOTYPE_ANCHORS["W"]}},
            {"material_id": "black-1", "version_id": "black-v1", "role": "K",
             "snapshot": {"bare_xyz": PROTOTYPE_ANCHORS["K"]}},
        ],
    )
    fitted = fit_compat_parameters(snapshot)
    np.testing.assert_allclose(fitted["E"], PROTOTYPE_EXPECTED["E"], atol=0, rtol=0)
    np.testing.assert_allclose(fitted["k"], PROTOTYPE_EXPECTED["k"], atol=0, rtol=0)
    np.testing.assert_allclose(fitted["white"], PROTOTYPE_EXPECTED["white"], atol=0, rtol=0)
    np.testing.assert_allclose(fitted["black"], PROTOTYPE_EXPECTED["black"], atol=0, rtol=0)

    saved = save_compat_archive(snapshot, materials_dir=tmp_path)
    assert saved["reused"] is False
    assert saved["material"]["material_name"] == "PLA红色（Box 兼容）"
    loaded = load_material_params(saved["material"]["directory_name"], materials_dir=str(tmp_path))
    np.testing.assert_allclose(loaded.E, PROTOTYPE_EXPECTED["E"])
    np.testing.assert_allclose(loaded.k, PROTOTYPE_EXPECTED["k"])
    np.testing.assert_allclose(loaded.C0_white, PROTOTYPE_EXPECTED["white"])
    params_file = json.loads(
        (tmp_path / saved["material"]["directory_name"] / "stage_A_parameters.json").read_text(encoding="utf-8"))
    np.testing.assert_allclose(params_file["fitted_substrates"]["white"]["C0"], PROTOTYPE_EXPECTED["white"])
    np.testing.assert_allclose(params_file["fitted_substrates"]["black"]["C0"], PROTOTYPE_EXPECTED["black"])
    payload = json.loads(
        (tmp_path / saved["material"]["directory_name"] / "material.json").read_text(encoding="utf-8"))
    capture = payload["source_capture"]
    assert capture["xyz_unit"] == "percent"
    assert capture["bare_readings_percent_xyz"] == PROTOTYPE_ANCHORS
    assert capture["bare_readings_percent_xyz"]["W"][0] > 100
    assert {(row["backing"], float(row["overlay_mm"])): row["reflectance_percent_xyz"]
            for row in capture["readings"]} == {
        (row["backing"], float(row["overlay_mm"])): row["reflectance_percent_xyz"]
        for row in PROTOTYPE_ROWS}


def test_shared_reference_anchors_are_used_without_bound_materials():
    reference = _reference_dict()
    snapshot = _snapshot(backing_material_ids=None, backing_material_versions=None, backing_documents=[],
                         reference=reference)
    observations = compat_observations(snapshot)
    np.testing.assert_allclose(observations["anchors"]["W"], reference["anchors"]["W"])
    np.testing.assert_allclose(observations["anchors"]["K"], reference["anchors"]["K"])


@pytest.mark.parametrize("role", ["W", "K"])
def test_backing_material_itself_uses_its_bare_piece_for_its_own_side(tmp_path, role):
    snapshot = _backing_snapshot(role)
    observations = compat_observations(snapshot)
    own = observations["white_percent"] if role == "W" else observations["black_percent"]
    own_anchor = WHITE_ANCHOR if role == "W" else BLACK_ANCHOR
    np.testing.assert_allclose(own, [own_anchor] * 8)

    saved = save_compat_archive(snapshot, materials_dir=tmp_path)
    loaded = load_material_params(saved["material"]["directory_name"], materials_dir=str(tmp_path))
    assert np.all(loaded.k > 0)


def test_missing_one_thickness_is_rejected():
    snapshot = _snapshot(samples=_rows()[:-1])
    with pytest.raises(CoreValidationError, match="Compatibility readings are incomplete"):
        fit_compat_parameters(snapshot)


def test_missing_backing_bare_piece_is_rejected():
    snapshot = _backing_snapshot("W")
    snapshot["samples"] = snapshot["samples"][:-1]
    with pytest.raises(CoreValidationError, match="Compatibility readings are incomplete"):
        fit_compat_parameters(snapshot)


@pytest.mark.parametrize("documents", [[], [
    {"material_id": "white-1", "version_id": "white-OTHER", "role": "W", "snapshot": {"bare_xyz": WHITE_ANCHOR}},
    {"material_id": "black-1", "version_id": "black-v1", "role": "K", "snapshot": {"bare_xyz": BLACK_ANCHOR}},
]])
def test_unavailable_bound_backing_readings_are_rejected(documents):
    snapshot = _snapshot(backing_documents=documents)
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_no_bound_materials_and_no_reference_is_rejected():
    snapshot = _snapshot(backing_material_ids=None, backing_material_versions=None, backing_documents=[])
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_opposite_bare_unavailable_for_backing_material_is_rejected():
    snapshot = _backing_snapshot("K")
    snapshot.pop("opposite")
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


# --- Anchor fallback regressions: an undeterminable bare anchor must fail
# explicitly instead of silently substituting another backing/version. ---

def test_bound_backing_without_capture_versions_is_not_matched_by_material_id_only():
    # Documents exist for the right materials but no capture-time version is
    # recorded anywhere, so the matching bare piece cannot be determined.
    snapshot = _snapshot(backing_material_versions=None)
    snapshot.pop("capture_backing_material_versions", None)
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_bound_backing_missing_one_role_version_is_rejected():
    snapshot = _snapshot(backing_material_versions={"W": "white-v1"})
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_custom_backing_components_without_ids_do_not_use_shared_reference_anchors():
    snapshot = _snapshot(
        backing_material_ids=None, backing_material_versions=None, backing_documents=[],
        reference=_reference_dict(),
        backing_components={"W": {"kind": "white", "coefficients": [0.0] * 5},
                            "K": {"kind": "black", "coefficients": [0.0] * 5}},
    )
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_opposite_role_only_document_is_not_substituted_for_bound_opposite():
    snapshot = _backing_snapshot("W")
    snapshot.pop("opposite")
    snapshot["opposite_material_id"] = "opp-K"
    snapshot["opposite_version_id"] = "opp-v1"
    snapshot["backing_documents"] = [{
        "material_id": "someone-else", "version_id": "opp-v1", "role": "K",
        "snapshot": {"bare_xyz": BLACK_ANCHOR},
    }]
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_opposite_document_with_mismatched_identity_is_rejected():
    snapshot = _backing_snapshot("W")
    snapshot["opposite_material_id"] = "opp-K"
    snapshot["opposite_version_id"] = "opp-v1"
    snapshot["opposite"] = {**snapshot["opposite"], "material_id": "other-material"}
    with pytest.raises(CoreValidationError, match="Compatibility base readings are unavailable"):
        fit_compat_parameters(snapshot)


def test_opposite_anchor_found_by_exact_bound_identity_in_documents():
    snapshot = _backing_snapshot("W")
    snapshot.pop("opposite")
    snapshot["opposite_material_id"] = "opp-K"
    snapshot["opposite_version_id"] = "opp-v1"
    snapshot["backing_documents"] = [{
        "material_id": "opp-K", "version_id": "opp-v1", "role": "K",
        "snapshot": {"bare_xyz": BLACK_ANCHOR},
    }]
    observations = compat_observations(snapshot)
    np.testing.assert_allclose(observations["anchors"]["K"], BLACK_ANCHOR)


def test_shared_reference_chain_saves_and_loads_with_legacy_loader(tmp_path):
    reference = _reference_dict()
    snapshot = _snapshot(backing_material_ids=None, backing_material_versions=None,
                         backing_documents=[], reference=reference)
    fitted = fit_compat_parameters(snapshot)
    saved = save_compat_archive(snapshot, materials_dir=tmp_path)
    assert saved["reused"] is False
    assert saved["material"]["source_kind"] == "lumina_box_xyz_derived"
    loaded = load_material_params(saved["material"]["directory_name"], materials_dir=str(tmp_path))
    np.testing.assert_allclose(loaded.E, fitted["E"])
    np.testing.assert_allclose(loaded.k, fitted["k"])
    np.testing.assert_allclose(loaded.C0_white, fitted["white"])
    params_file = json.loads(
        (tmp_path / saved["material"]["directory_name"] / "stage_A_parameters.json").read_text(encoding="utf-8"))
    np.testing.assert_allclose(params_file["fitted_substrates"]["black"]["C0"], fitted["black"])


# --- Prototype conversion lock: all ten converted archives plus the two
# conversion exclusions, self-contained in tests/fixtures/. Expected values
# come from the isolated prototype's stage_A_parameters.json outputs; the
# repository conversion reproduced them exactly, so the tolerance below
# (rtol=1e-9, atol=1e-12) only absorbs platform floating-point noise. ---

_PROTOTYPE_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "backed_gradient_compat_prototype.json").read_text(encoding="utf-8")
)


def _prototype_snapshot(entry):
    samples = [{**row, "material_symbol": "R", "sample_role": "coated"} for row in entry["rows"]]
    overrides = {"name": entry["material_name"], "brand": entry["brand"],
                 "material_type": entry["material_type"], "samples": samples}
    if entry["anchor_mode"] == "bound":
        overrides["backing_material_ids"] = {role: entry["backing_sources"][role]["material_id"] for role in ("W", "K")}
        overrides["backing_material_versions"] = {role: entry["backing_sources"][role]["version_id"] for role in ("W", "K")}
        overrides["backing_documents"] = [
            {"material_id": entry["backing_sources"][role]["material_id"],
             "version_id": entry["backing_sources"][role]["version_id"], "role": role,
             "snapshot": {"bare_xyz": entry["anchors"][role]}} for role in ("W", "K")]
    else:
        reference = _reference_dict()
        reference["anchors"] = entry["anchors"]
        reference["reference_id"] = entry["backing_sources"]["W"]["shared_reference_id"]
        overrides.update(backing_material_ids=None, backing_material_versions=None,
                         backing_documents=[], reference=reference)
    return _snapshot(**overrides)


@pytest.mark.parametrize("entry", [e for e in _PROTOTYPE_FIXTURE["entries"] if not e.get("excluded")],
                         ids=lambda e: e["material_name"])
def test_all_ten_prototype_conversions_match_expected_parameters(entry):
    fitted = fit_compat_parameters(_prototype_snapshot(entry))
    for field in ("E", "k", "white", "black"):
        np.testing.assert_allclose(fitted[field], entry["expected"][field], rtol=1e-9, atol=1e-12)


@pytest.mark.parametrize("entry", [e for e in _PROTOTYPE_FIXTURE["entries"] if e.get("excluded")],
                         ids=lambda e: e["material_name"])
def test_prototype_conversion_exclusions_are_rejected_as_incomplete(entry):
    assert entry["exclusion_reason"] == (
        "Complete this material's seven black-backed and seven white-backed readings")
    present = {(row["backing"], float(row["overlay_mm"])) for row in entry["present_rows"]}
    snapshot = _snapshot(
        samples=[{**row, "material_symbol": "R", "sample_role": "coated"} for row in entry["present_rows"]])
    with pytest.raises(CoreValidationError, match="Compatibility readings are incomplete") as caught:
        fit_compat_parameters(snapshot)
    expected_missing = {
        f"{backing}/{thickness:.2f}"
        for backing in ("W", "K") for thickness in THICKNESSES_MM
        if (backing, thickness) not in present
    }
    message = str(caught.value)
    for token in expected_missing:
        assert token in message


def _saved_material_payload(root, saved):
    return json.loads(
        (Path(root) / saved["material"]["directory_name"] / "material.json").read_text(encoding="utf-8"))


def _readings_by_slot(capture):
    return {(row["backing"], float(row["overlay_mm"])): row["reflectance_percent_xyz"]
            for row in capture["readings"]}


def test_source_capture_matches_snapshot_raw_rows_and_conditions(tmp_path):
    conditions = {"total_mm": 3.0, "observation_face": "bed_contact", "diffuser_removed": True}
    snapshot = _snapshot(conditions=conditions)
    fitted = fit_compat_parameters(snapshot)
    saved = save_compat_archive(snapshot, materials_dir=tmp_path)

    payload = _saved_material_payload(tmp_path, saved)
    capture = payload["source_capture"]
    assert capture["schema_version"] == "1.0"
    assert capture["xyz_unit"] == "percent"
    assert capture["conditions"] == conditions
    assert capture["backing_binding"] == {
        "W": {"material_id": "white-1", "version_id": "white-v1"},
        "K": {"material_id": "black-1", "version_id": "black-v1"},
    }
    assert capture["bare_readings_percent_xyz"] == {"W": WHITE_ANCHOR, "K": BLACK_ANCHOR}
    assert len(capture["readings"]) == 14
    assert _readings_by_slot(capture) == {
        (row["backing"], float(row["overlay_mm"])): row["reflectance_percent_xyz"]
        for row in snapshot["samples"]}

    loaded = load_material_params(saved["material"]["directory_name"], materials_dir=str(tmp_path))
    np.testing.assert_allclose(loaded.E, fitted["E"])
    np.testing.assert_allclose(loaded.k, fitted["k"])
    np.testing.assert_allclose(loaded.C0_white, fitted["white"])
    params_file = json.loads(
        (tmp_path / saved["material"]["directory_name"] / "stage_A_parameters.json").read_text(encoding="utf-8"))
    np.testing.assert_allclose(params_file["fitted_substrates"]["black"]["C0"], fitted["black"])


def test_source_capture_omits_conditions_when_snapshot_has_none(tmp_path):
    saved = save_compat_archive(_snapshot(), materials_dir=tmp_path)
    capture = _saved_material_payload(tmp_path, saved)["source_capture"]
    assert "conditions" not in capture
    assert len(capture["readings"]) == 14


@pytest.mark.parametrize("role", ["W", "K"])
def test_backing_self_source_capture_has_only_real_opposite_readings(tmp_path, role):
    opposite = "K" if role == "W" else "W"
    own_anchor = WHITE_ANCHOR if role == "W" else BLACK_ANCHOR
    opposite_anchor = BLACK_ANCHOR if role == "W" else WHITE_ANCHOR
    snapshot = _backing_snapshot(role)
    coated_rows = list(snapshot["samples"])
    # Real backing snapshots also carry the bare-piece row among the samples;
    # it belongs in bare_readings, never as an (own-side) coated reading.
    snapshot["samples"] = [*coated_rows, {
        "material_symbol": role, "backing": role, "overlay_mm": 0.0,
        "sample_role": "bare_backing", "reflectance_percent_xyz": own_anchor}]

    saved = save_compat_archive(snapshot, materials_dir=tmp_path)
    capture = _saved_material_payload(tmp_path, saved)["source_capture"]
    assert capture["bare_readings_percent_xyz"] == {role: own_anchor, opposite: opposite_anchor}
    assert len(capture["readings"]) == 7
    assert {row["backing"] for row in capture["readings"]} == {opposite}
    assert _readings_by_slot(capture) == {
        (row["backing"], float(row["overlay_mm"])): row["reflectance_percent_xyz"]
        for row in coated_rows}
    assert capture["backing_binding"][opposite] == {
        "material_id": f"opp-{opposite}", "version_id": "opp-v1"}
    assert capture["backing_binding"][role] == {"bare_piece": True}


def test_same_source_reuses_and_new_revision_saves_separately(tmp_path):
    first = save_compat_archive(_snapshot(), materials_dir=tmp_path)
    material_path = tmp_path / first["material"]["directory_name"] / "material.json"
    bytes_before = material_path.read_bytes()
    again = save_compat_archive(_snapshot(), materials_dir=tmp_path)
    assert again["reused"] is True
    assert again["material"]["directory_name"] == first["material"]["directory_name"]
    assert material_path.read_bytes() == bytes_before
    assert len(list(tmp_path.rglob("material.json"))) == 1

    revised = _snapshot(dataset_revision=4, input_hash="hash-2")
    second = save_compat_archive(revised, materials_dir=tmp_path)
    assert second["reused"] is False
    assert second["material"]["directory_name"] != first["material"]["directory_name"]
    assert (tmp_path / first["material"]["directory_name"] / "material.json").is_file()
    assert (tmp_path / second["material"]["directory_name"] / "material.json").is_file()


def test_stock_archive_without_source_capture_is_upgraded_in_place(tmp_path):
    from core.single_stage.material_library import list_saved_stage_a_material_archives

    conditions = {"total_mm": 3.0, "observation_face": "bed_contact", "diffuser_removed": True}
    snapshot = _snapshot(conditions=conditions)
    first = save_compat_archive(snapshot, materials_dir=tmp_path)
    directory = tmp_path / first["material"]["directory_name"]
    material_path = directory / "material.json"
    params_path = directory / "stage_A_parameters.json"
    # Simulate a stock archive generated before source_capture existed.
    stock_payload = json.loads(material_path.read_text(encoding="utf-8"))
    created_at = stock_payload["created_at"]
    del stock_payload["source_capture"]
    material_path.write_text(json.dumps(stock_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    params_bytes_before = params_path.read_bytes()
    loaded_before = load_material_params(first["material"]["directory_name"], materials_dir=str(tmp_path))
    black_before = json.loads(params_bytes_before)["fitted_substrates"]["black"]["C0"]
    directories_before = sorted(p.parent.name for p in tmp_path.rglob("material.json") if p.parent.is_dir())

    upgraded = save_compat_archive(snapshot, materials_dir=tmp_path)
    assert upgraded["reused"] is False
    assert upgraded["material"]["directory_name"] == first["material"]["directory_name"]
    assert upgraded["material"]["material_name"] == first["material"]["material_name"]
    assert sorted(p.parent.name for p in tmp_path.rglob("material.json") if p.parent.is_dir()) == directories_before
    listed = [item for item in list_saved_stage_a_material_archives(materials_dir=str(tmp_path))
              if item["directory_name"] == first["material"]["directory_name"]]
    assert len(listed) == 1
    assert "source_capture" not in listed[0]

    payload = json.loads(material_path.read_text(encoding="utf-8"))
    assert payload["created_at"] == created_at
    capture = payload["source_capture"]
    assert capture["conditions"] == conditions
    assert capture["bare_readings_percent_xyz"] == {"W": WHITE_ANCHOR, "K": BLACK_ANCHOR}
    assert len(capture["readings"]) == 14
    assert _readings_by_slot(capture) == {
        (row["backing"], float(row["overlay_mm"])): row["reflectance_percent_xyz"]
        for row in snapshot["samples"]}
    assert params_path.read_bytes() == params_bytes_before
    loaded_after = load_material_params(first["material"]["directory_name"], materials_dir=str(tmp_path))
    np.testing.assert_allclose(loaded_after.E, loaded_before.E, atol=0, rtol=0)
    np.testing.assert_allclose(loaded_after.k, loaded_before.k, atol=0, rtol=0)
    np.testing.assert_allclose(loaded_after.C0_white, loaded_before.C0_white, atol=0, rtol=0)
    assert json.loads(params_path.read_bytes())["fitted_substrates"]["black"]["C0"] == black_before

    again = save_compat_archive(snapshot, materials_dir=tmp_path)
    assert again["reused"] is True
    assert again["material"]["directory_name"] == first["material"]["directory_name"]


def test_zip_round_trip_preserves_source_capture(tmp_path, monkeypatch):
    from core.single_stage import material_files
    from core.single_stage.material_library import (
        export_saved_stage_a_material_archives,
        import_saved_stage_a_material_archives,
        list_saved_stage_a_material_archives,
    )

    (tmp_path / "import-temp").mkdir()
    monkeypatch.setattr(material_files, "TEMP_DIR", str(tmp_path / "import-temp"))
    conditions = {"total_mm": 3.0, "observation_face": "bed_contact", "diffuser_removed": True}
    snapshot = _snapshot(conditions=conditions)
    fitted = fit_compat_parameters(snapshot)
    source_root = tmp_path / "source_materials"
    saved = save_compat_archive(snapshot, materials_dir=source_root)
    capture_before = _saved_material_payload(source_root, saved)["source_capture"]

    package_path = tmp_path / "compat.zip"
    export_saved_stage_a_material_archives(
        directory_names=[saved["material"]["directory_name"]],
        materials_dir=str(source_root), output_path=str(package_path))
    import_root = tmp_path / "imported_materials"
    imported = import_saved_stage_a_material_archives(
        archive_path=str(package_path), materials_dir=str(import_root))
    assert imported.imported_materials[0]["directory_name"] == saved["material"]["directory_name"]

    payload = json.loads(
        (import_root / saved["material"]["directory_name"] / "material.json").read_text(encoding="utf-8"))
    assert payload["source_capture"] == capture_before
    loaded = load_material_params(saved["material"]["directory_name"], materials_dir=str(import_root))
    np.testing.assert_allclose(loaded.E, fitted["E"])
    np.testing.assert_allclose(loaded.k, fitted["k"])
    np.testing.assert_allclose(loaded.C0_white, fitted["white"])
    listed = list_saved_stage_a_material_archives(materials_dir=str(import_root))
    assert len(listed) == 1
    assert "source_capture" not in listed[0]


def test_same_name_conflict_saves_to_unique_directory_without_overwriting(tmp_path):
    occupied = tmp_path / "Example" / "PETG Red（Box 兼容）"
    occupied.mkdir(parents=True)
    sentinel = {"material_name": "Existing other profile", "source": {"kind": "other"}}
    (occupied / "material.json").write_text(json.dumps(sentinel), encoding="utf-8")

    saved = save_compat_archive(_snapshot(), materials_dir=tmp_path)
    assert saved["material"]["directory_name"] != "Example/PETG Red（Box 兼容）"
    assert json.loads((occupied / "material.json").read_text(encoding="utf-8")) == sentinel
    load_material_params(saved["material"]["directory_name"], materials_dir=str(tmp_path))


def test_api_generates_from_completed_material_capture(client_and_store):
    client, store = client_and_store
    pair = _projected_pair(store)
    dataset = _api_material(client, store, pair)

    response = client.post(f"{URL}/datasets/{dataset['dataset_id']}/compat-archive")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["reused"] is False
    assert payload["material"]["material_name"].endswith("（Box 兼容）")
    directory = store.root / payload["material"]["directory_name"]
    material = json.loads((directory / "material.json").read_text(encoding="utf-8"))
    assert material["source"]["dataset_id"] == dataset["dataset_id"]
    loaded = load_material_params(payload["material"]["directory_name"], materials_dir=str(store.root))
    assert np.all(loaded.k > 0)

    again = client.post(f"{URL}/datasets/{dataset['dataset_id']}/compat-archive")
    assert again.status_code == 200, again.text
    assert again.json()["reused"] is True
    assert again.json()["material"]["directory_name"] == payload["material"]["directory_name"]


def test_api_generates_from_backing_material_capture(client_and_store):
    client, store = client_and_store
    pair = _projected_pair(store)
    white = get_backing_material(store, pair["W"]["material_id"])
    response = client.post(f"{URL}/datasets/{white['dataset_id']}/compat-archive")
    assert response.status_code == 200, response.text
    assert response.json()["material"]["material_name"].endswith("（Box 兼容）")


def test_api_rejects_incomplete_capture(client_and_store):
    client, store = client_and_store
    pair = _projected_pair(store)
    dataset = create_material_dataset(store, {
        "name": "PETG Red", "brand": "Example",
        "white_backing_id": pair["W"]["material_id"], "black_backing_id": pair["K"]["material_id"],
    })
    response = client.post(f"{URL}/datasets/{dataset['dataset_id']}/compat-archive")
    assert response.status_code == 422, response.text
    assert "missing" in response.text.lower()


def test_api_rejects_unknown_dataset(client_and_store):
    client, _store = client_and_store
    response = client.post(f"{URL}/datasets/{uuid4()}/compat-archive")
    assert response.status_code == 404, response.text
