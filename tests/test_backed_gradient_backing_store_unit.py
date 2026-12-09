"""Independent backing records retain raw data and observation-scale identity."""
from copy import deepcopy
from uuid import uuid4

import pytest

from core import backed_gradient_fitting_v2 as legacy
from core.backed_gradient_backing_store import (
    create_black_white_pair, backing_material_snapshot, backing_selection, create_backing_material_dataset,
    get_backing_material, list_backing_materials, save_backing_material_result, save_backing_material_results,
)
from core.backed_gradient_material import reference_from_parameters
from core.backed_gradient_product_store import create_material_dataset, material_snapshot, save_backing_reference
from core.backed_gradient_smooth import BackedGradientSmoothTransport
from core.backed_gradient_store import BackedGradientStore, THICKNESSES_MM
from core.errors import CoreValidationError


@pytest.fixture
def store(tmp_path):
    return BackedGradientStore(tmp_path)


@pytest.fixture
def reference():
    initial = legacy._initial(("W", "K"), 0)
    model = BackedGradientSmoothTransport({"W": initial[:5], "K": initial[5:]},
                                         {"W": [97., 98., 96.], "K": [0., 0., 0.]}, fitted_materials=("W", "K"))
    return reference_from_parameters(model.to_parameters(), source={"dataset_id": str(uuid4()),
        "materials": {"W": "Original White", "K": "Original Black"}, "brand": "First", "material_type": "PETG"}).to_dict()


def _capture(store, dataset, *, bare=(100.5, 99., 98.)):
    role = dataset["workflow"]["material_symbol"]
    opposite = "K" if role == "W" else "W"
    for index, thickness in enumerate(THICKNESSES_MM):
        store.save_capture(dataset["dataset_id"], {
            "capture_id": str(uuid4()), "measurement_id": str(uuid4()),
            "material_symbol": role, "backing": opposite, "sample_role": "coated",
            "overlay_mm": thickness, "reflectance_percent_xyz": [index, index + 1, index + 2],
        })
    store.save_capture(dataset["dataset_id"], {
        "capture_id": str(uuid4()), "measurement_id": str(uuid4()),
        "material_symbol": role, "backing": role, "sample_role": "bare_backing",
        "overlay_mm": 0., "reflectance_percent_xyz": list(bare),
    })


def _projected(store, reference):
    from tests.support.black_white_materials import register_black_white
    return register_black_white(store, reference)


def test_registered_materials_keep_their_parameters_without_virtual_projections(store, reference):
    before = deepcopy(reference)
    pair = _projected(store, reference)
    assert pair["W"]["name"] == "Original White"
    assert pair["K"]["name"] == "Original Black"
    for role, name in (("W", "white"), ("K", "black")):
        item = pair[role]
        assert item["component"] == reference[name]
        assert item["reference"] == before
        assert get_backing_material(store, item["material_id"], version_id=item["version_id"]) == item
    with store._connection() as connection:
        assert connection.execute("SELECT COUNT(*) FROM gradient_backing_materials").fetchone()[0] == 2


def test_first_backing_can_be_saved_before_opposite_is_measured(store):
    dataset = create_black_white_pair(store, {"white": {"name": "White A", "brand": "A"}, "black": {"name": "Black B"}})
    profiles = {row["role"]: row for row in list_backing_materials(store)}
    assert len(profiles) == 2 and profiles["K"]["status"] == "draft"
    assert store.get(profiles["K"]["dataset_id"])["captures"] == []
    _capture(store, dataset)
    snapshot = backing_material_snapshot(store, dataset["dataset_id"])
    assert len(snapshot["samples"]) == 8 and len(snapshot["capture_history"]) == 8
    assert snapshot["bare_xyz"][0] == 100.5
    assert snapshot["samples"][0]["reflectance_percent_xyz"][0] == 0
    saved = save_backing_material_result(store, snapshot, None)
    assert saved["status"] == "measured"
    assert saved["snapshot"]["capture_export"]["dataset"]["captures"] == snapshot["capture_export"]["dataset"]["captures"]
    assert get_backing_material(store, profiles["K"]["material_id"])["status"] == "draft"
    assert save_backing_material_result(store, snapshot, None) == saved


def test_second_backing_resumes_registered_identity_and_can_read_first_full_measurements(store):
    first = create_black_white_pair(store, {"white": {"name": "White A"}, "black": {"name": "Black B"}})
    _capture(store, first)
    white = save_backing_material_result(store, backing_material_snapshot(store, first["dataset_id"]), None)
    second = create_backing_material_dataset(store, {"name": "Black B", "role": "K", "material_id": white["opposite_material_id"]})
    _capture(store, second, bare=(0., 0., 0.))
    black = backing_material_snapshot(store, second["dataset_id"])
    assert black["opposite"]["version_id"] == white["version_id"]
    assert len(black["opposite"]["snapshot"]["samples"]) == 8
    assert len(list_backing_materials(store)) == 2
    # The first capture began against a placeholder, so it can now resolve the measured counterpart.
    save_backing_material_result(store, black, None)
    assert backing_material_snapshot(store, first["dataset_id"])["opposite"]["status"] == "measured"


def test_recollection_keeps_old_version_available_and_updates_only_own_entity(store, reference):
    pair = _projected(store, reference)
    dataset = create_backing_material_dataset(store, {"name": "Independent White", "role": "W",
        "opposite_material_id": pair["K"]["material_id"]})
    _capture(store, dataset)
    snapshot = backing_material_snapshot(store, dataset["dataset_id"])
    first = save_backing_material_result(store, snapshot, {"component": reference["white"], "reference": reference})
    new_capture = create_backing_material_dataset(store, {"name": "Independent White", "role": "W", "material_id": first["material_id"]})
    current = get_backing_material(store, first["material_id"])
    assert current["status"] == "ready" and current["dataset_id"] == first["dataset_id"]
    assert current["active_dataset_id"] == new_capture["dataset_id"]
    _capture(store, new_capture, bare=(98., 99., 99.))
    second = save_backing_material_result(store, backing_material_snapshot(store, new_capture["dataset_id"]),
                                         {"component": reference["white"], "reference": reference})
    assert first["version_id"] != second["version_id"]
    assert get_backing_material(store, first["material_id"], version_id=first["version_id"]) == first
    assert get_backing_material(store, pair["K"]["material_id"])["component"] == reference["black"]


def test_selected_physical_backings_are_frozen_separately_from_observation_reference(store, reference):
    pair = _projected(store, reference)
    white_capture = create_backing_material_dataset(store, {"name": "White from another brand", "role": "W",
        "brand": "Another", "opposite_material_id": pair["K"]["material_id"]})
    _capture(store, white_capture)
    component = deepcopy(reference["white"])
    component["coefficients"][2] += .2
    white = save_backing_material_result(store, backing_material_snapshot(store, white_capture["dataset_id"]),
                                        {"component": component, "reference": reference})
    material = create_material_dataset(store, {"name": "Orange", "white_backing_id": white["material_id"],
                                               "black_backing_id": pair["K"]["material_id"]})
    for backing in ("W", "K"):
        for thickness in THICKNESSES_MM:
            store.save_capture(material["dataset_id"], {"capture_id": str(uuid4()), "measurement_id": str(uuid4()),
                "material_symbol": "material", "backing": backing, "sample_role": "coated", "overlay_mm": thickness,
                "reflectance_percent_xyz": [10., 20., 30.]})
    frozen = material_snapshot(store, material["dataset_id"])
    assert frozen["backing_components"]["W"] == component
    assert frozen["reference"]["white"] == reference["white"]
    assert frozen["backing_material_versions"]["W"] == white["version_id"]
    assert frozen["reference_id"] == reference["reference_id"]


def test_opposite_and_selection_require_correct_roles_and_complete_models(store, reference):
    pair = _projected(store, reference)
    with pytest.raises(CoreValidationError, match="opposite role"):
        create_backing_material_dataset(store, {"name": "White", "role": "W", "opposite_material_id": pair["W"]["material_id"]})
    dataset = create_black_white_pair(store, {"white": {"name": "White"}, "black": {"name": "Unmeasured black"}})
    draft = get_backing_material(store, dataset["workflow"]["backing_material_id"])
    with pytest.raises(CoreValidationError, match="completed"):
        backing_selection(store, draft["material_id"], pair["K"]["material_id"])
    with pytest.raises(CoreValidationError) as excinfo:
        backing_material_snapshot(store, dataset["dataset_id"])
    # White role with no captures: every coated step is on the black opposite, bare is its own piece.
    assert str(excinfo.value) == (
        "Complete the missing backing readings: "
        + ", ".join([*(f"K/{thickness:.2f}" for thickness in THICKNESSES_MM), "W/bare"]))


def test_missing_snapshot_errors_name_backing_side_and_thickness(store):
    """Compat-panel contract: errors carry '<side>/<step>' the frontend renders verbatim."""
    from core.backed_gradient_product_store import _require_pairs

    present = [{"material_symbol": "material", "backing": backing, "overlay_mm": thickness}
               for backing in ("W", "K") for thickness in THICKNESSES_MM
               if (backing, thickness) not in (("W", 0.08), ("K", 2.00))]
    with pytest.raises(CoreValidationError) as excinfo:
        _require_pairs(present, ("material",), controls=True)
    assert str(excinfo.value) == "Complete the missing readings: W/0.08, K/2.00"

    def capture(dataset, *, coated, bare):
        role = dataset["workflow"]["material_symbol"]
        opposite = "K" if role == "W" else "W"
        for thickness in THICKNESSES_MM:
            if thickness in coated:
                store.save_capture(dataset["dataset_id"], {
                    "capture_id": str(uuid4()), "measurement_id": str(uuid4()),
                    "material_symbol": role, "backing": opposite, "sample_role": "coated",
                    "overlay_mm": thickness, "reflectance_percent_xyz": [1., 2., 3.]})
        if bare:
            store.save_capture(dataset["dataset_id"], {
                "capture_id": str(uuid4()), "measurement_id": str(uuid4()),
                "material_symbol": role, "backing": role, "sample_role": "bare_backing",
                "overlay_mm": 0., "reflectance_percent_xyz": [100., 99., 98.]})
        return role, opposite

    dataset = create_black_white_pair(store, {"white": {"name": "White A"}, "black": {"name": "Black B"}})
    _role, opposite = capture(dataset, coated=[t for t in THICKNESSES_MM if t != .64], bare=True)
    with pytest.raises(CoreValidationError) as excinfo:
        backing_material_snapshot(store, dataset["dataset_id"])
    assert str(excinfo.value) == f"Complete the missing backing readings: {opposite}/0.64"

    other = create_black_white_pair(store, {"white": {"name": "White C"}, "black": {"name": "Black D"}})
    role2, _ = capture(other, coated=list(THICKNESSES_MM), bare=False)
    with pytest.raises(CoreValidationError) as excinfo:
        backing_material_snapshot(store, other["dataset_id"])
    assert str(excinfo.value) == f"Complete the missing backing readings: {role2}/bare"


def test_different_observation_scales_cannot_be_silently_mixed(store, reference):
    original = _projected(store, reference)
    other = deepcopy(reference)
    other["reference_id"] = "independent-observation-calibration"
    other["source"]["dataset_id"] = str(uuid4())
    other["anchors"]["W"][0] += 1.
    other["source"]["materials"] = {"W": "Other White", "K": "Other Black"}
    white = _projected(store, other)["W"]
    with pytest.raises(CoreValidationError, match="different measurement calibrations"):
        backing_selection(store, white["material_id"], original["K"]["material_id"])


def test_new_observation_reference_does_not_create_duplicate_backing_entities(store, reference):
    reference["source"]["independent_backings"] = True
    save_backing_reference(store, reference, "New independent calibration")
    assert list_backing_materials(store) == []


def test_measured_opposite_can_become_ready_without_recreating_waiting_capture(store, reference):
    first = create_black_white_pair(store, {"white": {"name": "White A"}, "black": {"name": "Black B"}})
    _capture(store, first)
    white_snapshot = backing_material_snapshot(store, first["dataset_id"])
    white = save_backing_material_result(store, white_snapshot, None)
    second = create_backing_material_dataset(store, {"name": "Black B", "role": "K", "material_id": white["opposite_material_id"]})
    assert "opposite_version_id" not in second["workflow"]
    _capture(store, second, bare=(0., 0., 0.))
    ready = save_backing_material_result(store, white_snapshot, {"component": reference["white"], "reference": reference})
    resumed = backing_material_snapshot(store, second["dataset_id"])
    assert resumed["opposite"]["version_id"] == ready["version_id"]
    assert resumed["reference"] == reference and resumed["opposite_component"] == reference["white"]


def test_bootstrap_publication_rolls_back_both_materials_if_second_write_fails(store, reference, monkeypatch):
    from core import backed_gradient_product_store as product_store

    white_capture = create_black_white_pair(store, {"white": {"name": "White A"}, "black": {"name": "Black B"}})
    _capture(store, white_capture)
    white_snapshot = backing_material_snapshot(store, white_capture["dataset_id"])
    white = save_backing_material_result(store, white_snapshot, None)
    black_capture = create_backing_material_dataset(store, {"name": "Black B", "role": "K", "material_id": white["opposite_material_id"]})
    _capture(store, black_capture, bare=(0., 0., 0.))
    black_snapshot = backing_material_snapshot(store, black_capture["dataset_id"])
    black = save_backing_material_result(store, black_snapshot, None)
    entries = [(white_snapshot, {"component": reference["white"], "reference": reference}),
               (black_snapshot, {"component": reference["black"], "reference": reference})]
    original = product_store._save_backing_reference
    calls = 0

    def fail_second(connection, payload, name):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise CoreValidationError("Injected second publication failure")
        return original(connection, payload, name)

    monkeypatch.setattr(product_store, "_save_backing_reference", fail_second)
    with pytest.raises(CoreValidationError, match="second publication"):
        save_backing_material_results(store, entries)
    assert get_backing_material(store, white["material_id"]) == white
    assert get_backing_material(store, black["material_id"]) == black
    with store._connection() as connection:
        assert connection.execute("SELECT COUNT(*) FROM gradient_backing_material_versions").fetchone()[0] == 2
        assert connection.execute("SELECT COUNT(*) FROM gradient_references").fetchone()[0] == 0
    monkeypatch.setattr(product_store, "_save_backing_reference", original)
    saved = save_backing_material_results(store, entries)
    assert [item["status"] for item in saved] == ["ready", "ready"]
    assert save_backing_material_results(store, entries) == saved


def _write_backing_archive(root, reference, *, role: str, name: str, brand: str = "KYNIX",
                           material_type: str = "PETG", backing_material_id: str | None = None):
    from core.backed_gradient_archive import save_backed_gradient_material_archive
    from core.backed_gradient_smooth import SPECTRAL_SMOOTH_MODEL_ID

    component = reference["white"] if role == "W" else reference["black"]
    dataset_id = reference.get("source", {}).get("dataset_id") or str(uuid4())
    material_id = backing_material_id or str(uuid4())
    measurements = {
        "dataset_id": dataset_id,
        "dataset_revision": 12,
        "input_hash": f"hash-{role}",
        "name": role,
        "brand": brand,
        "material_type": material_type,
        "notes": "",
        "material_symbol": role,
        "material_kind": "white" if role == "W" else "black",
        "backing_material_id": material_id,
        "reference": deepcopy(reference),
        "reference_id": reference["reference_id"],
        "samples": [],
        "capture_history": [],
        "selected_record_ids": [],
    }
    fit = {
        "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
        "dataset_id": dataset_id,
        "dataset_revision": 12,
        "input_hash": f"hash-{role}",
        "material_symbol": role,
        "material_kind": "white" if role == "W" else "black",
        "component": deepcopy(component),
        "reference": deepcopy(reference),
        "status": "complete",
        "converged": True,
        "rmse_pp": 0.5,
    }
    return save_backed_gradient_material_archive(
        material_name=name,
        brand=brand,
        material_type=material_type,
        measurement_payload=measurements,
        fit_payload=fit,
        materials_dir=str(root / "LuminaBox"),
    ), material_id


def test_hydrates_ready_backing_archives_into_empty_store_and_allows_material_dataset(tmp_path, reference):
    from core.backed_gradient_backing_store import sync_backing_materials_from_archives
    from core.backed_gradient_product_store import list_backing_references

    _, white_id = _write_backing_archive(tmp_path, reference, role="W", name="PETG白色")
    _, black_id = _write_backing_archive(tmp_path, reference, role="K", name="PETG黑色")

    fresh_store = BackedGradientStore(tmp_path)
    assert not fresh_store.database.exists()

    listed = list_backing_materials(fresh_store)
    by_role = {item["role"]: item for item in listed}
    assert set(by_role) == {"W", "K"}
    assert by_role["W"]["material_id"] == white_id and by_role["W"]["status"] == "ready"
    assert by_role["K"]["material_id"] == black_id and by_role["K"]["status"] == "ready"
    assert by_role["W"]["opposite_material_id"] == black_id
    assert by_role["K"]["opposite_material_id"] == white_id
    assert by_role["W"]["reference_id"] == reference["reference_id"]
    assert by_role["K"]["reference_id"] == reference["reference_id"]

    # Idempotent: repeated calls do not insert or overwrite existing SQLite records.
    assert sync_backing_materials_from_archives(fresh_store) == 0
    assert list_backing_materials(fresh_store) == listed

    refs = list_backing_references(fresh_store)
    assert len(refs) == 1 and refs[0]["reference_id"] == reference["reference_id"]

    # Creating a new material dataset and freezing a snapshot for fitting works end-to-end.
    material = create_material_dataset(fresh_store, {
        "name": "Hydrated Orange",
        "brand": "KYNIX",
        "material_type": "PETG",
        "white_backing_id": white_id,
        "black_backing_id": black_id,
    })
    assert material["workflow"]["reference_id"] == reference["reference_id"]
    assert material["workflow"]["backing_components"]["W"] == reference["white"]
    assert material["workflow"]["backing_components"]["K"] == reference["black"]
    for backing in ("W", "K"):
        for thickness in THICKNESSES_MM:
            fresh_store.save_capture(material["dataset_id"], {
                "capture_id": str(uuid4()),
                "measurement_id": str(uuid4()),
                "material_symbol": "material",
                "backing": backing,
                "sample_role": "coated",
                "overlay_mm": thickness,
                "reflectance_percent_xyz": [15.0, 25.0, 35.0],
            })
    frozen = material_snapshot(fresh_store, material["dataset_id"])
    assert frozen["reference_id"] == reference["reference_id"]
    assert len(frozen["backing_documents"]) == 2
    assert {doc["material_id"] for doc in frozen["backing_documents"]} == {white_id, black_id}


def test_hydration_ignores_invalid_corrupted_and_non_backing_archives(tmp_path, reference):
    import json
    from core.backed_gradient_backing_store import sync_backing_materials_from_archives

    _, white_id = _write_backing_archive(tmp_path, reference, role="W", name="Valid White")
    saved_corrupt, _ = _write_backing_archive(tmp_path, reference, role="K", name="Tampered Black")
    # Corrupt sidecar so SHA-256 integrity check fails in load_backed_gradient_archive.
    (tmp_path / "LuminaBox" / "KYNIX" / "Tampered Black" / "lumina_box_backed_gradient_parameters.json").write_text(
        "{}", encoding="utf-8"
    )
    assert saved_corrupt.archive_path

    # Bad JSON material.json
    bad_dir = tmp_path / "LuminaBox" / "Broken"
    bad_dir.mkdir(parents=True)
    (bad_dir / "material.json").write_text("{not-json", encoding="utf-8")

    # Non-backing color archive (no backing_material_id, symbol R)
    color_dir = tmp_path / "LuminaBox" / "KYNIX" / "Red"
    color_dir.mkdir(parents=True)
    (color_dir / "material.json").write_text(json.dumps({
        "acquisition_source": "lumina_box_backed_gradient",
        "material_symbol": "R",
        "status": "complete",
        "reference_id": reference["reference_id"],
    }), encoding="utf-8")

    # Legacy non-backed-gradient archive
    legacy_dir = tmp_path / "LuminaBox" / "LegacyWhite"
    legacy_dir.mkdir(parents=True)
    (legacy_dir / "material.json").write_text(json.dumps({
        "acquisition_source": "lumina_box",
        "material_name": "Legacy",
        "status": "complete",
    }), encoding="utf-8")

    fresh_store = BackedGradientStore(tmp_path)
    listed = list_backing_materials(fresh_store)
    assert len(listed) == 1
    assert listed[0]["material_id"] == white_id
    assert listed[0]["role"] == "W"
    assert listed[0]["status"] == "ready"
    assert sync_backing_materials_from_archives(fresh_store) == 0


def test_store_get_hydrates_shared_legacy_dataset_and_single_material_export_from_archives(tmp_path, reference):
    from core.backed_gradient_archive import save_backed_gradient_material_archive
    from core.backed_gradient_backing_store import hydrate_dataset_from_archives
    from core.backed_gradient_smooth import SPECTRAL_SMOOTH_MODEL_ID
    from core.backed_gradient_store import BackedGradientNotFoundError, _now

    # 1. Build a real single-material capture_export archive in a source store, then copy only the archive to fresh root.
    src_store = BackedGradientStore(tmp_path / "src")
    pair = _projected(src_store, reference)
    mat_ds = create_material_dataset(src_store, {
        "name": "Hydrated Cyan",
        "brand": "KYNIX",
        "material_type": "PETG",
        "white_backing_id": pair["W"]["material_id"],
        "black_backing_id": pair["K"]["material_id"],
    })
    for backing in ("W", "K"):
        for thickness in THICKNESSES_MM:
            src_store.save_capture(mat_ds["dataset_id"], {
                "capture_id": str(uuid4()),
                "measurement_id": str(uuid4()),
                "material_symbol": "material",
                "backing": backing,
                "sample_role": "coated",
                "overlay_mm": thickness,
                "reflectance_percent_xyz": [20.0, 30.0, 40.0],
            })
    snap = material_snapshot(src_store, mat_ds["dataset_id"])
    fresh_root = tmp_path / "fresh"
    save_backed_gradient_material_archive(
        material_name="Hydrated Cyan",
        brand="KYNIX",
        material_type="PETG",
        measurement_payload=snap,
        fit_payload={
            "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
            "dataset_id": snap["dataset_id"],
            "dataset_revision": snap["dataset_revision"],
            "input_hash": snap["input_hash"],
            "material_symbol": "material",
            "material_kind": "color",
            "component": deepcopy(reference["white"]),
            "reference": deepcopy(reference),
            "status": "complete",
            "converged": True,
        },
        materials_dir=str(fresh_root / "LuminaBox"),
    )

    # 2. Also write two legacy archives (no capture_export) sharing one capture_dataset_id.
    shared_id = str(uuid4())
    now = _now()
    for role, name in (("W", "Shared White"), ("R", "Shared Red")):
        records = []
        selected_ids = []
        for backing in ("W", "K"):
            for thickness in THICKNESSES_MM:
                rid = str(uuid4())
                selected_ids.append(rid)
                records.append({
                    "record_id": rid,
                    "dataset_id": shared_id,
                    "capture_id": str(uuid4()),
                    "measurement_id": str(uuid4()),
                    "material_symbol": role,
                    "backing": backing,
                    "sample_role": "coated",
                    "overlay_mm": thickness,
                    "backing_mm": round(3.0 - thickness, 2),
                    "total_mm": 3.0,
                    "reflectance_percent_xyz": [10.0, 20.0, 30.0],
                    "device_measurement": None,
                    "source": "manual",
                    "received_at": now,
                    "created_at": now,
                    "sample_name": "",
                    "notes": "",
                    "selected": True,
                    "capture_context": {
                        "brand": "KYNIX",
                        "material_type": "PETG",
                        "batch": "",
                        "materials": {s: s for s in "RYBWKCMG"},
                        "calibration_context": {
                            "white_reference_mm": 3.0,
                            "black_reference_mm": 3.0,
                            "diffuser_removed": True,
                            "black_reference_material": "K",
                        },
                        "observation_face": "bed_contact",
                        "original_received_at": now,
                    },
                })
        save_backed_gradient_material_archive(
            material_name=name,
            brand="KYNIX",
            material_type="PETG",
            measurement_payload={
                "dataset_id": shared_id,
                "dataset_revision": 28,
                "input_hash": f"shared-{role}",
                "name": role,
                "brand": "KYNIX",
                "material_type": "PETG",
                "notes": "",
                "material_symbol": role,
                "material_kind": "white" if role == "W" else "color",
                "reference": deepcopy(reference),
                "reference_id": reference["reference_id"],
                "samples": records,
                "capture_history": records,
                "selected_record_ids": selected_ids,
            },
            fit_payload={
                "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
                "dataset_id": shared_id,
                "dataset_revision": 28,
                "input_hash": f"shared-{role}",
                "material_symbol": role,
                "material_kind": "white" if role == "W" else "color",
                "component": deepcopy(reference["white"]),
                "reference": deepcopy(reference),
                "status": "complete",
                "converged": True,
            },
            materials_dir=str(fresh_root / "LuminaBox"),
        )

    fresh_store = BackedGradientStore(fresh_root)
    assert not fresh_store.database.exists()

    # Single-material export hydrates on store.get()
    restored_mat = fresh_store.get(mat_ds["dataset_id"])
    assert len(restored_mat["captures"]) == 14
    assert len(restored_mat["selected_capture_ids"]) == 14
    assert restored_mat["workflow"]["kind"] == "material"

    # Shared legacy dataset merges captures & selections from both W and R archives
    restored_shared = fresh_store.get(shared_id)
    assert len(restored_shared["captures"]) == 28
    assert len(restored_shared["selected_capture_ids"]) == 28
    assert sum(1 for k in restored_shared["selected_capture_ids"] if k.startswith("W:")) == 14
    assert sum(1 for k in restored_shared["selected_capture_ids"] if k.startswith("R:")) == 14

    # Idempotent: re-hydrating does not duplicate captures or overwrite existing SQLite rows
    assert hydrate_dataset_from_archives(fresh_store, shared_id) is True
    assert len(fresh_store.get(shared_id)["captures"]) == 28

    # Missing dataset still raises BackedGradientNotFoundError
    with pytest.raises(BackedGradientNotFoundError):
        fresh_store.get(str(uuid4()))


def test_hydrated_capture_export_resolves_bound_backing_versions_for_material_snapshot(tmp_path, reference):
    from core.backed_gradient_archive import save_backed_gradient_material_archive
    from core.backed_gradient_backing_store import sync_backing_materials_from_archives
    from core.backed_gradient_smooth import SPECTRAL_SMOOTH_MODEL_ID

    src_store = BackedGradientStore(tmp_path / "src")
    pair = _projected(src_store, reference)
    mat_ds = create_material_dataset(src_store, {
        "name": "Bound Green",
        "brand": "KYNIX",
        "material_type": "PETG",
        "white_backing_id": pair["W"]["material_id"],
        "black_backing_id": pair["K"]["material_id"],
    })
    for backing in ("W", "K"):
        for thickness in THICKNESSES_MM:
            src_store.save_capture(mat_ds["dataset_id"], {
                "capture_id": str(uuid4()),
                "measurement_id": str(uuid4()),
                "material_symbol": "material",
                "backing": backing,
                "sample_role": "coated",
                "overlay_mm": thickness,
                "reflectance_percent_xyz": [18.0, 28.0, 38.0],
            })
    snap = material_snapshot(src_store, mat_ds["dataset_id"])

    # Fresh library has W/K archives without embedded backing_documents (different version_id when synced)
    # plus the color archive whose capture_export binds the original backing_material_versions.
    fresh_root = tmp_path / "fresh"
    _write_backing_archive(fresh_root, reference, role="W", name="PETG白色", backing_material_id=pair["W"]["material_id"])
    _write_backing_archive(fresh_root, reference, role="K", name="PETG黑色", backing_material_id=pair["K"]["material_id"])
    save_backed_gradient_material_archive(
        material_name="Bound Green",
        brand="KYNIX",
        material_type="PETG",
        measurement_payload=snap,
        fit_payload={
            "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
            "dataset_id": snap["dataset_id"],
            "dataset_revision": snap["dataset_revision"],
            "input_hash": snap["input_hash"],
            "material_symbol": "material",
            "material_kind": "color",
            "component": deepcopy(reference["white"]),
            "reference": deepcopy(reference),
            "status": "complete",
            "converged": True,
        },
        materials_dir=str(fresh_root / "LuminaBox"),
    )

    fresh_store = BackedGradientStore(fresh_root)
    sync_backing_materials_from_archives(fresh_store)
    hydrated_ds = fresh_store.get(mat_ds["dataset_id"])
    assert hydrated_ds["workflow"]["backing_material_versions"] == {
        "W": pair["W"]["version_id"],
        "K": pair["K"]["version_id"],
    }
    restored_snap = material_snapshot(fresh_store, mat_ds["dataset_id"])
    assert len(restored_snap["backing_documents"]) == 2
    assert {doc["version_id"] for doc in restored_snap["backing_documents"]} == {
        pair["W"]["version_id"],
        pair["K"]["version_id"],
    }


def test_hydration_prefers_newer_archive_revision_and_respects_deleted_readings(tmp_path, reference):
    from core.backed_gradient_archive import save_backed_gradient_material_archive
    from core.backed_gradient_smooth import SPECTRAL_SMOOTH_MODEL_ID

    src_store = BackedGradientStore(tmp_path / "src")
    pair = _projected(src_store, reference)
    mat_ds = create_material_dataset(src_store, {
        "name": "Revised Material",
        "brand": "KYNIX",
        "material_type": "PETG",
        "white_backing_id": pair["W"]["material_id"],
        "black_backing_id": pair["K"]["material_id"],
    })
    old_record_id = None
    for backing in ("W", "K"):
        for thickness in THICKNESSES_MM:
            rec, _, _ = src_store.save_capture(mat_ds["dataset_id"], {
                "capture_id": str(uuid4()),
                "measurement_id": str(uuid4()),
                "material_symbol": "material",
                "backing": backing,
                "sample_role": "coated",
                "overlay_mm": thickness,
                "reflectance_percent_xyz": [12.0, 22.0, 32.0],
            })
            if backing == "W" and thickness == THICKNESSES_MM[0]:
                old_record_id = rec["record_id"]
    assert old_record_id is not None
    older_snap = material_snapshot(src_store, mat_ds["dataset_id"])

    # Delete the old W:0.08 reading and capture a newer replacement reading.
    src_store.delete_capture(mat_ds["dataset_id"], old_record_id)
    new_rec, _, _ = src_store.save_capture(mat_ds["dataset_id"], {
        "capture_id": str(uuid4()),
        "measurement_id": str(uuid4()),
        "material_symbol": "material",
        "backing": "W",
        "sample_role": "coated",
        "overlay_mm": THICKNESSES_MM[0],
        "reflectance_percent_xyz": [55.0, 65.0, 75.0],
    })
    new_record_id = new_rec["record_id"]
    newer_snap = material_snapshot(src_store, mat_ds["dataset_id"])
    assert newer_snap["dataset_revision"] > older_snap["dataset_revision"]

    # Save older archive with a name that sorts BEFORE the newer archive alphabetically.
    fresh_root = tmp_path / "fresh"
    for archive_name, snap in (("AAA_Older", older_snap), ("ZZZ_Newer", newer_snap)):
        save_backed_gradient_material_archive(
            material_name=archive_name,
            brand="KYNIX",
            material_type="PETG",
            measurement_payload=snap,
            fit_payload={
                "optical_model_id": SPECTRAL_SMOOTH_MODEL_ID,
                "dataset_id": snap["dataset_id"],
                "dataset_revision": snap["dataset_revision"],
                "input_hash": snap["input_hash"],
                "material_symbol": "material",
                "material_kind": "color",
                "component": deepcopy(reference["white"]),
                "reference": deepcopy(reference),
                "status": "complete",
                "converged": True,
            },
            materials_dir=str(fresh_root / "LuminaBox"),
        )

    fresh_store = BackedGradientStore(fresh_root)
    restored = fresh_store.get(mat_ds["dataset_id"])
    assert restored["revision"] == newer_snap["dataset_revision"]
    slot = f"material:W:{THICKNESSES_MM[0]:.2f}"
    assert restored["selected_capture_ids"][slot] == new_record_id
    assert old_record_id not in {row["record_id"] for row in restored["captures"]}
    assert new_record_id in {row["record_id"] for row in restored["captures"]}
