"""Real SQLite receipts for interrupted stack-sample saves."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from core.lumina_box_stack_samples import StackSampleConflictError, StackSampleStore


def test_replayed_stack_save_survives_restart_without_duplication_or_rebinding(tmp_path: Path) -> None:
    payload = {
        "capture_id": "scope", "recipe_top_to_bottom": "RYBWYY", "material_batch": "A",
        "received_at": "2026-12-12T00:00:00Z",
        "measurement": {
            "protocol": "lumina-box", "version": 2, "type": "measurement",
            "mode": "auto", "measurement_id": "device-boot-1", "thickness_mm": 0.08,
            "reflectance_xyz": [103.25, 22, 23], "transmittance_xyz": [0, 31, 32],
        },
    }
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: StackSampleStore(tmp_path).save(payload), range(8)))
    assert sum(not duplicate for _, duplicate in results) == 1
    record = results[0][0]
    assert record["device_measurement"] == payload["measurement"]
    store = StackSampleStore(tmp_path)
    assert store.save(payload) == (record, True)
    assert store.list() == [record]
    with pytest.raises(StackSampleConflictError):
        store.save({**payload, "material_batch": "B"})
    store.delete(record["record_id"])
    with pytest.raises(StackSampleConflictError):
        store.save(payload)
    assert store.list() == []
