"""CIE CAM16-UCS perceptual uniform color space (Li et al. 2017 / CIE 248:2022).

CIE CAM16-UCS 感知均匀色彩空间（D65 2° 标准观察者参考环境）。
Provides vectorized NumPy and GIL-free Numba transformations from CIELAB to
CAM16-UCS ``(J', a', b')`` plus deterministic Euclidean nearest-neighbor search.
"""

from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from core.task_parallelism import (
    resolve_task_parallelism_plan,
    task_parallelism_worker_scope,
)
from core.task_parallelism_runtime import current_demand_snapshot_path

try:
    from numba import njit
    from numba.core.errors import NumbaError

    _NUMBA_AVAILABLE = True
except ImportError:  # pragma: no cover - exercised when Numba is unavailable
    _NUMBA_AVAILABLE = False
    NumbaError = RuntimeError  # type: ignore[misc, assignment]

    def njit(*args, **_kwargs):
        """Return a no-op decorator when Numba is not installed."""
        if args and callable(args[0]):
            return args[0]
        return lambda function: function


# CIE D65 2° white point (matching D65_2_WHITE_XYZ * 100 in core.km_xyz).
_XW = 95.047
_YW = 100.0
_ZW = 108.883

# CIE reference viewing conditions: 1000 lx, 20% gray background, avg surround.
_YB = 20.0
_LA = 1000.0 / math.pi * 0.2
_C_SURR = 0.69
_NC = 1.0

# M16 chromatic adaptation / cone-response matrix (Li et al. 2017).
_M16_00, _M16_01, _M16_02 = 0.401288, 0.650173, -0.051461
_M16_10, _M16_11, _M16_12 = -0.250268, 1.204414, 0.045854
_M16_20, _M16_21, _M16_22 = -0.002079, 0.048952, 0.953127

_RGB_W_R = _M16_00 * _XW + _M16_01 * _YW + _M16_02 * _ZW
_RGB_W_G = _M16_10 * _XW + _M16_11 * _YW + _M16_12 * _ZW
_RGB_W_B = _M16_20 * _XW + _M16_21 * _YW + _M16_22 * _ZW

# Full chromatic adaptation (D = 1.0) so D65 neutrals map to exact a' = b' = 0.
_DR = 100.0 / _RGB_W_R
_DG = 100.0 / _RGB_W_G
_DB = 100.0 / _RGB_W_B

_K_A = 1.0 / (5.0 * _LA + 1.0)
_K_A4 = _K_A**4
_FL = (
    0.2 * _K_A4 * (5.0 * _LA)
    + 0.1 * ((1.0 - _K_A4) ** 2) * ((5.0 * _LA) ** (1.0 / 3.0))
)
_FL_100 = _FL / 100.0
_FL_025 = _FL**0.25

_N_BG = _YB / _YW
_Z_BG = 1.48 + math.sqrt(_N_BG)
_NBB = 0.725 * (_N_BG**-0.2)
_NCB = _NBB
_POW_A = _C_SURR * _Z_BG
_ALPHA_SCALE = (1.64 - (0.29**_N_BG)) ** 0.73
_T_COEFF = (50000.0 / 13.0) * _NC * _NCB

_RAW_W_X = _FL**0.42
_RAW_W = 400.0 * _RAW_W_X / (_RAW_W_X + 27.13) + 0.1
_AW = (2.0 * _RAW_W + _RAW_W + 0.05 * _RAW_W - 0.305) * _NBB

_LAB_DELTA = 6.0 / 29.0
_LAB_DELTA_2_3 = 3.0 * _LAB_DELTA * _LAB_DELTA
_LAB_OFFSET = 4.0 / 29.0

_CONVERT_CHUNK_SIZE = 131_072
_SEARCH_CHUNK_SIZE = 65_536
_MIN_PARALLEL_CONVERT_ITEMS = 16_384
_MIN_PARALLEL_SEARCH_COMPARISONS = 10_000


@njit(nogil=True, fastmath=False, cache=True)
def _lab_to_cam16_ucs_numba_block(
    lab_flat: np.ndarray,
    out_flat: np.ndarray,
    start: int,
    end: int,
) -> None:
    for i in range(start, end):
        lightness = float(lab_flat[i, 0])
        a_lab = float(lab_flat[i, 1])
        b_lab = float(lab_flat[i, 2])

        fy = (lightness + 16.0) / 116.0
        fx = fy + a_lab / 500.0
        fz = fy - b_lab / 200.0

        xr = fx * fx * fx if fx > _LAB_DELTA else _LAB_DELTA_2_3 * (fx - _LAB_OFFSET)
        yr = fy * fy * fy if fy > _LAB_DELTA else _LAB_DELTA_2_3 * (fy - _LAB_OFFSET)
        zr = fz * fz * fz if fz > _LAB_DELTA else _LAB_DELTA_2_3 * (fz - _LAB_OFFSET)

        x = xr * _XW
        y = yr * _YW
        z = zr * _ZW

        r = (_M16_00 * x + _M16_01 * y + _M16_02 * z) * _DR
        g = (_M16_10 * x + _M16_11 * y + _M16_12 * z) * _DG
        b = (_M16_20 * x + _M16_21 * y + _M16_22 * z) * _DB

        xr1 = (_FL_100 * abs(r)) ** 0.42
        xg1 = (_FL_100 * abs(g)) ** 0.42
        xb1 = (_FL_100 * abs(b)) ** 0.42

        ra = (400.0 * xr1 / (xr1 + 27.13) if r >= 0.0 else -400.0 * xr1 / (xr1 + 27.13)) + 0.1
        ga = (400.0 * xg1 / (xg1 + 27.13) if g >= 0.0 else -400.0 * xg1 / (xg1 + 27.13)) + 0.1
        ba = (400.0 * xb1 / (xb1 + 27.13) if b >= 0.0 else -400.0 * xb1 / (xb1 + 27.13)) + 0.1

        ca = ra - (12.0 / 11.0) * ga + (1.0 / 11.0) * ba
        cb = (ra + ga - 2.0 * ba) / 9.0
        cab = math.sqrt(ca * ca + cb * cb)

        achromatic = (2.0 * ra + ga + 0.05 * ba - 0.305) * _NBB
        lightness_j = 0.0 if achromatic <= 0.0 else 100.0 * ((achromatic / _AW) ** _POW_A)
        j_prime = 1.7 * lightness_j / (1.0 + 0.007 * lightness_j)

        u = ra + ga + (21.0 / 20.0) * ba
        if cab <= 1e-12 or u <= 1e-12 or lightness_j <= 0.0:
            out_flat[i, 0] = j_prime
            out_flat[i, 1] = 0.0
            out_flat[i, 2] = 0.0
            continue

        hue = math.atan2(cb, ca)
        if hue < 0.0:
            hue += 2.0 * math.pi
        eccentricity = 0.25 * (math.cos(hue + 2.0) + 3.8)
        t_val = (_T_COEFF * eccentricity * cab) / u
        alpha = (t_val**0.9) * _ALPHA_SCALE
        chroma = alpha * math.sqrt(lightness_j / 100.0)
        colorfulness = chroma * _FL_025
        m_prime = math.log(1.0 + 0.0228 * colorfulness) / 0.0228

        out_flat[i, 0] = j_prime
        out_flat[i, 1] = m_prime * math.cos(hue)
        out_flat[i, 2] = m_prime * math.sin(hue)


def _lab_to_cam16_ucs_numpy_chunk(lab_chunk: np.ndarray) -> np.ndarray:
    arr = np.asarray(lab_chunk, dtype=np.float64)
    lightness = arr[:, 0]
    a_lab = arr[:, 1]
    b_lab = arr[:, 2]

    fy = (lightness + 16.0) / 116.0
    fx = fy + a_lab / 500.0
    fz = fy - b_lab / 200.0

    xr = np.where(fx > _LAB_DELTA, fx**3, _LAB_DELTA_2_3 * (fx - _LAB_OFFSET))
    yr = np.where(yr_cond := (fy > _LAB_DELTA), fy**3, _LAB_DELTA_2_3 * (fy - _LAB_OFFSET))
    del yr_cond
    zr = np.where(fz > _LAB_DELTA, fz**3, _LAB_DELTA_2_3 * (fz - _LAB_OFFSET))

    x = xr * _XW
    y = yr * _YW
    z = zr * _ZW

    r = (_M16_00 * x + _M16_01 * y + _M16_02 * z) * _DR
    g = (_M16_10 * x + _M16_11 * y + _M16_12 * z) * _DG
    b = (_M16_20 * x + _M16_21 * y + _M16_22 * z) * _DB

    xr1 = (_FL_100 * np.abs(r)) ** 0.42
    xg1 = (_FL_100 * np.abs(g)) ** 0.42
    xb1 = (_FL_100 * np.abs(b)) ** 0.42

    ra = np.where(r >= 0.0, 400.0 * xr1 / (xr1 + 27.13), -400.0 * xr1 / (xr1 + 27.13)) + 0.1
    ga = np.where(g >= 0.0, 400.0 * xg1 / (xg1 + 27.13), -400.0 * xg1 / (xg1 + 27.13)) + 0.1
    ba = np.where(b >= 0.0, 400.0 * xb1 / (xb1 + 27.13), -400.0 * xb1 / (xb1 + 27.13)) + 0.1

    ca = ra - (12.0 / 11.0) * ga + (1.0 / 11.0) * ba
    cb = (ra + ga - 2.0 * ba) / 9.0
    cab = np.hypot(ca, cb)

    achromatic = (2.0 * ra + ga + 0.05 * ba - 0.305) * _NBB
    lightness_j = np.where(
        achromatic > 0.0,
        100.0 * (np.maximum(achromatic, 0.0) / _AW) ** _POW_A,
        0.0,
    )
    j_prime = 1.7 * lightness_j / (1.0 + 0.007 * lightness_j)

    u = ra + ga + (21.0 / 20.0) * ba
    valid = (cab > 1e-12) & (u > 1e-12) & (lightness_j > 0.0)

    hue = np.mod(np.arctan2(cb, ca), 2.0 * math.pi)
    eccentricity = 0.25 * (np.cos(hue + 2.0) + 3.8)
    safe_u = np.where(valid, u, 1.0)
    t_val = np.where(valid, (_T_COEFF * eccentricity * cab) / safe_u, 0.0)
    alpha = (np.maximum(t_val, 0.0) ** 0.9) * _ALPHA_SCALE
    chroma = alpha * np.sqrt(np.maximum(lightness_j, 0.0) / 100.0)
    colorfulness = chroma * _FL_025
    m_prime = np.where(valid, np.log1p(0.0228 * colorfulness) / 0.0228, 0.0)

    out = np.empty((arr.shape[0], 3), dtype=np.float64)
    out[:, 0] = j_prime
    out[:, 1] = np.where(valid, m_prime * np.cos(hue), 0.0)
    out[:, 2] = np.where(valid, m_prime * np.sin(hue), 0.0)
    return out


def _lab_to_cam16_ucs_numba_run(lab_flat: np.ndarray, out_flat: np.ndarray) -> None:
    count = lab_flat.shape[0]
    if count < _MIN_PARALLEL_CONVERT_ITEMS:
        with task_parallelism_worker_scope():
            _lab_to_cam16_ucs_numba_block(lab_flat, out_flat, 0, count)
        return

    plan = resolve_task_parallelism_plan(
        "material",
        work_items=count,
        work_units=count * 40,
        min_parallel_work_units=_MIN_PARALLEL_CONVERT_ITEMS * 40,
        hard_max_workers=None,
        outer_demand=1 if current_demand_snapshot_path() is None else None,
    )
    workers = min(plan.workers, max(1, count // _MIN_PARALLEL_CONVERT_ITEMS))
    if workers <= 1:
        with task_parallelism_worker_scope():
            _lab_to_cam16_ucs_numba_block(lab_flat, out_flat, 0, count)
        return

    edges = np.linspace(0, count, workers + 1, dtype=np.int64)

    def _run_slice(start: int, end: int) -> None:
        with task_parallelism_worker_scope():
            _lab_to_cam16_ucs_numba_block(lab_flat, out_flat, start, end)

    with ThreadPoolExecutor(max_workers=workers) as executor:
        futures = [
            executor.submit(_run_slice, int(edges[k]), int(edges[k + 1]))
            for k in range(workers)
        ]
        for future in futures:
            future.result()


def lab_to_cam16_ucs(
    lab: np.ndarray,
    *,
    dtype: np.dtype | type = np.float64,
    prefer_numba: bool = True,
) -> np.ndarray:
    """Convert CIELAB coordinates to CAM16-UCS ``(J', a', b')``.
    将 CIELAB 坐标转换为 CAM16-UCS ``(J', a', b')`` 感知均匀空间坐标。
    """
    arr = np.asarray(lab)
    if arr.ndim < 1 or arr.shape[-1] != 3:
        raise ValueError(f"lab must have trailing dimension 3, got shape {arr.shape}")
    out_dtype = np.dtype(dtype)
    if out_dtype not in (np.dtype(np.float32), np.dtype(np.float64)):
        raise ValueError(f"dtype must be float32 or float64, got {out_dtype}")

    if arr.size == 0:
        return np.empty(arr.shape, dtype=out_dtype)

    leading_shape = arr.shape[:-1]
    flat = np.ascontiguousarray(arr.reshape(-1, 3))
    out_flat = np.empty_like(flat, dtype=out_dtype)

    if prefer_numba and _NUMBA_AVAILABLE:
        try:
            _lab_to_cam16_ucs_numba_run(flat, out_flat)
            return out_flat.reshape(*leading_shape, 3)
        except (NumbaError, RuntimeError, ValueError, TypeError):
            pass

    for start in range(0, flat.shape[0], _CONVERT_CHUNK_SIZE):
        end = min(start + _CONVERT_CHUNK_SIZE, flat.shape[0])
        out_flat[start:end] = _lab_to_cam16_ucs_numpy_chunk(flat[start:end]).astype(
            out_dtype,
            copy=False,
        )
    return out_flat.reshape(*leading_shape, 3)


def cam16_ucs_distance(ucs1: np.ndarray, ucs2: np.ndarray) -> np.ndarray:
    """Compute Euclidean distance in CAM16-UCS space.
    计算 CAM16-UCS 空间中的欧几里得色差距离。
    """
    a = np.asarray(ucs1, dtype=np.float64)
    b = np.asarray(ucs2, dtype=np.float64)
    return np.linalg.norm(a - b, axis=-1)


@njit(nogil=True, fastmath=False, cache=True)
def _exact_cam16_ucs_numba_kernel(
    targets: np.ndarray,
    candidates: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    target_count = len(targets)
    candidate_count = len(candidates)
    indices = np.full(target_count, -1, dtype=np.int64)
    distances = np.full(target_count, np.inf, dtype=np.float64)

    for i in range(target_count):
        tj = float(targets[i, 0])
        ta = float(targets[i, 1])
        tb = float(targets[i, 2])
        best_idx = -1
        best_sq = np.inf
        for j in range(candidate_count):
            dj = tj - float(candidates[j, 0])
            da = ta - float(candidates[j, 1])
            db = tb - float(candidates[j, 2])
            sq = dj * dj + da * da + db * db
            if sq < best_sq:
                best_sq = sq
                best_idx = j
                if sq == 0.0:
                    break
        indices[i] = best_idx
        distances[i] = math.sqrt(best_sq) if best_idx >= 0 else np.inf
    return indices, distances


def _exact_cam16_ucs_numba_block(
    targets: np.ndarray,
    candidates: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    with task_parallelism_worker_scope():
        return _exact_cam16_ucs_numba_kernel(targets, candidates)


def exact_cam16_ucs_best_indices(
    target_ucs: np.ndarray,
    candidate_ucs: np.ndarray,
    *,
    prefer_numba: bool = True,
) -> tuple[np.ndarray, np.ndarray]:
    """Find exact Euclidean nearest neighbors in CAM16-UCS with first-tie order.
    在 CAM16-UCS 空间中执行确定性最近邻查找（平局保留最小索引）。
    """
    targets = np.asarray(target_ucs, dtype=np.float64)
    candidates = np.asarray(candidate_ucs)
    if targets.ndim != 2 or targets.shape[1] != 3:
        raise ValueError("target_ucs must have shape (T, 3)")
    if candidates.ndim != 2 or candidates.shape[1] != 3:
        raise ValueError("candidate_ucs must have shape (K, 3)")

    target_count = targets.shape[0]
    candidate_count = candidates.shape[0]
    if target_count == 0:
        return np.empty((0,), dtype=np.int64), np.empty((0,), dtype=np.float64)
    if candidate_count == 0:
        return (
            np.full(target_count, -1, dtype=np.int64),
            np.full(target_count, np.inf, dtype=np.float64),
        )

    if prefer_numba and _NUMBA_AVAILABLE:
        try:
            plan = resolve_task_parallelism_plan(
                "material",
                work_items=target_count,
                work_units=target_count * candidate_count,
                min_parallel_work_units=_MIN_PARALLEL_SEARCH_COMPARISONS,
                hard_max_workers=None,
                outer_demand=1 if current_demand_snapshot_path() is None else None,
            )
            if plan.workers <= 1:
                return _exact_cam16_ucs_numba_block(targets, candidates)
            blocks = np.array_split(targets, plan.workers)
            with ThreadPoolExecutor(max_workers=plan.workers) as executor:
                futures = [
                    executor.submit(_exact_cam16_ucs_numba_block, block, candidates)
                    for block in blocks
                ]
                results = [future.result() for future in futures]
            return (
                np.concatenate([item[0] for item in results]),
                np.concatenate([item[1] for item in results]),
            )
        except (NumbaError, RuntimeError, ValueError, TypeError):
            pass

    best_indices = np.full(target_count, -1, dtype=np.int64)
    best_sq = np.full(target_count, np.inf, dtype=np.float64)
    rows_per_chunk = max(1, min(_SEARCH_CHUNK_SIZE, 1_048_576 // max(1, target_count)))
    for start in range(0, candidate_count, rows_per_chunk):
        end = min(start + rows_per_chunk, candidate_count)
        chunk = np.asarray(candidates[start:end], dtype=np.float64)
        diff = targets[:, None, :] - chunk[None, :, :]
        sq = np.sum(diff * diff, axis=2)
        local_indices = np.argmin(sq, axis=1)
        local_sq = sq[np.arange(target_count), local_indices]
        improved = local_sq < best_sq
        best_sq[improved] = local_sq[improved]
        best_indices[improved] = start + local_indices[improved]
    return best_indices, np.sqrt(best_sq)
