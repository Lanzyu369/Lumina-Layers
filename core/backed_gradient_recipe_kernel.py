"""Compiled 6-stream spectral RTE propagation for batch recipe evaluation.
用于批量配方预测的编译六流光谱辐射传输核函数。
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os

import numpy as np

try:
    from numba import njit
except ImportError:  # pragma: no cover - optional acceleration
    njit = None


def _mat6_mul(a: np.ndarray, b: np.ndarray, out: np.ndarray) -> None:
    for i in range(6):
        for j in range(6):
            acc = 0.0
            for k in range(6):
                acc += a[i, k] * b[k, j]
            out[i, j] = acc


def _solve6_mat(mat: np.ndarray, rhs: np.ndarray) -> bool:
    """Solve mat @ X = rhs in-place (6x6, partial pivoting). Returns False if singular."""
    for col in range(6):
        piv = col
        best = abs(mat[col, col])
        for row in range(col + 1, 6):
            val = abs(mat[row, col])
            if val > best:
                best = val
                piv = row
        if best <= 1e-30:
            return False
        if piv != col:
            for j in range(col, 6):
                tmp = mat[col, j]
                mat[col, j] = mat[piv, j]
                mat[piv, j] = tmp
            for j in range(6):
                tmp = rhs[col, j]
                rhs[col, j] = rhs[piv, j]
                rhs[piv, j] = tmp
        inv_diag = 1.0 / mat[col, col]
        for row in range(col + 1, 6):
            fac = mat[row, col] * inv_diag
            for j in range(col + 1, 6):
                mat[row, j] -= fac * mat[col, j]
            for j in range(6):
                rhs[row, j] -= fac * rhs[col, j]
    for col in range(5, -1, -1):
        inv_diag = 1.0 / mat[col, col]
        for j in range(6):
            acc = rhs[col, j]
            for k in range(col + 1, 6):
                acc -= mat[col, k] * rhs[k, j]
            rhs[col, j] = acc * inv_diag
    return True


def _solve6_vec(mat: np.ndarray, rhs: np.ndarray) -> bool:
    """Solve mat @ x = rhs in-place (6x6, 6-vector). Returns False if singular."""
    for col in range(6):
        piv = col
        best = abs(mat[col, col])
        for row in range(col + 1, 6):
            val = abs(mat[row, col])
            if val > best:
                best = val
                piv = row
        if best <= 1e-30:
            return False
        if piv != col:
            for j in range(col, 6):
                tmp = mat[col, j]
                mat[col, j] = mat[piv, j]
                mat[piv, j] = tmp
            tmp = rhs[col]
            rhs[col] = rhs[piv]
            rhs[piv] = tmp
        inv_diag = 1.0 / mat[col, col]
        for row in range(col + 1, 6):
            fac = mat[row, col] * inv_diag
            for j in range(col + 1, 6):
                mat[row, j] -= fac * mat[col, j]
            rhs[row] -= fac * rhs[col]
    for col in range(5, -1, -1):
        inv_diag = 1.0 / mat[col, col]
        acc = rhs[col]
        for k in range(col + 1, 6):
            acc -= mat[col, k] * rhs[k]
        rhs[col] = acc * inv_diag
    return True


def _combine6(
    r_top: np.ndarray,
    t_top: np.ndarray,
    r_below: np.ndarray,
    out: np.ndarray,
    work_rhs: np.ndarray,
    work_tmp: np.ndarray,
    work_mat: np.ndarray,
) -> bool:
    """Compute r_top + t_top @ r_below @ solve(I - r_top @ r_below, t_top) into out."""
    for i in range(6):
        for j in range(6):
            acc = 0.0
            for k in range(6):
                acc += r_top[i, k] * r_below[k, j]
            work_mat[i, j] = (1.0 if i == j else 0.0) - acc
            work_rhs[i, j] = t_top[i, j]
    if not _solve6_mat(work_mat, work_rhs):
        return False
    _mat6_mul(r_below, work_rhs, work_tmp)
    for i in range(6):
        for j in range(6):
            acc = r_top[i, j]
            for k in range(6):
                acc += t_top[i, k] * work_tmp[k, j]
            out[i, j] = acc
    return True


def _eval_top_iu6(
    r_tot: np.ndarray,
    r_in: np.ndarray,
    inc45: np.ndarray,
    iu_out: np.ndarray,
    work_mat: np.ndarray,
) -> bool:
    """Solve (I - r_tot @ diag(r_in)) @ iu_out = r_tot @ inc45."""
    for i in range(6):
        acc = 0.0
        for k in range(6):
            acc += r_tot[i, k] * inc45[k]
            work_mat[i, k] = (1.0 if i == k else 0.0) - r_tot[i, k] * r_in[k]
        iu_out[i] = acc
    return _solve6_vec(work_mat, iu_out)


def _predict_six_stream(
    recipes: np.ndarray,
    layer_r: np.ndarray,
    layer_t: np.ndarray,
    sub_r: np.ndarray,
    sub_t: np.ndarray,
    sub_counts: np.ndarray,
    base_r: np.ndarray,
    r_in: np.ndarray,
    t_in_last: float,
    inc45: np.ndarray,
    flux_w: np.ndarray,
    weights: np.ndarray,
    black: np.ndarray,
    gain: np.ndarray,
    latent_black: np.ndarray,
    fluo_eta: np.ndarray,
    fluo_em: np.ndarray,
    blue_mask: np.ndarray,
) -> np.ndarray:
    n_rec = recipes.shape[0]
    n_layers = recipes.shape[1]
    n_mat = layer_r.shape[0]
    n_band = base_r.shape[0]
    output = np.zeros((n_rec, 3), dtype=np.float64)
    if n_rec == 0:
        return output

    has_fluo_rec = np.zeros(n_rec, dtype=np.uint8)
    max_sc = 1
    for m in range(n_mat):
        if sub_counts[m] > max_sc:
            max_sc = sub_counts[m]
    max_steps = n_layers * max_sc if n_layers > 0 else 1

    first_fluo_col = np.full(n_rec, -1, dtype=np.int64)
    for r in range(n_rec):
        for col in range(n_layers):
            if fluo_eta[recipes[r, col]] > 1e-8:
                first_fluo_col[r] = col
                has_fluo_rec[r] = 1
                break

    depth = 0
    prefix_count = 1
    while depth < n_layers and depth < 4:
        next_count = prefix_count * n_mat
        if next_count > min(4096, n_rec):
            break
        prefix_count = next_count
        depth += 1

    col_codes = np.zeros((n_rec, depth + 1), dtype=np.int64)
    for r in range(n_rec):
        code = 0
        col_codes[r, 0] = 0
        for col in range(depth):
            code = code * n_mat + recipes[r, col]
            col_codes[r, col + 1] = code

    level_off = np.zeros(depth + 2, dtype=np.int64)
    sz = 1
    for lv in range(depth + 1):
        level_off[lv + 1] = level_off[lv] + sz
        sz *= n_mat
    tables = np.empty((level_off[depth + 1], 6, 6), dtype=np.float64)

    a_blue = np.zeros((n_rec, max_steps), dtype=np.float64)
    wr = np.empty((6, 6), dtype=np.float64)
    wt = np.empty((6, 6), dtype=np.float64)
    wm = np.empty((6, 6), dtype=np.float64)
    cur = np.empty((6, 6), dtype=np.float64)
    nxt = np.empty((6, 6), dtype=np.float64)
    iu_v = np.empty(6, dtype=np.float64)
    ip = np.empty(6, dtype=np.float64)
    ip_bot = np.empty(6, dtype=np.float64)
    v_ab = np.empty(6, dtype=np.float64)
    v_be = np.empty(6, dtype=np.float64)
    slots = np.empty(max_steps, dtype=np.int64)
    rb_all = np.empty((max_steps + 1, 6, 6), dtype=np.float64)

    band_has_em = np.zeros(n_band, dtype=np.uint8)
    for b in range(n_band):
        for m in range(n_mat):
            if fluo_eta[m] > 1e-8 and fluo_em[m, b] > 1e-6:
                band_has_em[b] = 1
                break

    for band in range(n_band):
        tables[0] = base_r[band]
        for lv in range(depth):
            p0 = level_off[lv]
            p1 = level_off[lv + 1]
            cnt = p1 - p0
            for idx in range(cnt * n_mat):
                _combine6(
                    layer_r[idx % n_mat, band], layer_t[idx % n_mat, band],
                    tables[p0 + idx // n_mat], tables[p1 + idx], wr, wt, wm,
                )
        w0 = weights[0, band]
        w1 = weights[1, band]
        w2 = weights[2, band]
        is_blue = blue_mask[band] > 0.0
        has_em = (not is_blue) and (band_has_em[band] != 0)
        off_d = level_off[depth]

        for r in range(n_rec):
            if has_fluo_rec[r] == 0:
                if depth == n_layers:
                    _eval_top_iu6(tables[off_d + col_codes[r, depth]], r_in, inc45, iu_v, wm)
                else:
                    cur[:, :] = tables[off_d + col_codes[r, depth]]
                    for col in range(depth, n_layers):
                        mi = recipes[r, col]
                        _combine6(layer_r[mi, band], layer_t[mi, band], cur, nxt, wr, wt, wm)
                        cur[:, :] = nxt
                    _eval_top_iu6(cur, r_in, inc45, iu_v, wm)
                rad = t_in_last * iu_v[5]
            else:
                fc = first_fluo_col[r]
                pre = fc if fc < depth else depth
                for k in range(pre + 1):
                    rb_all[k, :, :] = tables[level_off[k] + col_codes[r, k]]
                n_steps = pre
                for col in range(pre, n_layers):
                    mi = recipes[r, col]
                    cnt = sub_counts[mi]
                    for _ in range(cnt):
                        slots[n_steps] = mi
                        _combine6(
                            sub_r[mi, band], sub_t[mi, band], rb_all[n_steps],
                            rb_all[n_steps + 1], wr, wt, wm,
                        )
                        n_steps += 1
                _eval_top_iu6(rb_all[n_steps], r_in, inc45, iu_v, wm)
                rad = t_in_last * iu_v[5]
                if is_blue:
                    f_ab = 0.0
                    for i in range(6):
                        ip[i] = inc45[i] + r_in[i] * iu_v[i]
                        f_ab += flux_w[i] * (ip[i] - iu_v[i])
                    for step in range(n_steps - 1, pre - 1, -1):
                        mi = slots[step]
                        r_lay = sub_r[mi, band]
                        t_lay = sub_t[mi, band]
                        r_bel = rb_all[step]
                        for i in range(6):
                            for j in range(6):
                                acc = 0.0
                                for k in range(6):
                                    acc += r_bel[i, k] * r_lay[k, j]
                                wm[i, j] = (1.0 if i == j else 0.0) - acc
                        for i in range(6):
                            acc = 0.0
                            for k in range(6):
                                acc += t_lay[i, k] * ip[k]
                            ip_bot[i] = acc
                        _solve6_vec(wm, ip_bot)
                        f_be = 0.0
                        for i in range(6):
                            acc = 0.0
                            for k in range(6):
                                acc += r_bel[i, k] * ip_bot[k]
                            f_be += flux_w[i] * (ip_bot[i] - acc)
                        df = f_ab - f_be
                        if df > 0.0:
                            a_blue[r, step] += df
                        for i in range(6):
                            ip[i] = ip_bot[i]
                        f_ab = f_be
                elif has_em:
                    for i in range(6):
                        for j in range(6):
                            wm[i, j] = (1.0 if i == j else 0.0) - rb_all[n_steps, j, i] * r_in[i]
                        v_ab[i] = t_in_last if i == 5 else 0.0
                    _solve6_vec(wm, v_ab)
                    for step in range(n_steps - 1, pre - 1, -1):
                        mi = slots[step]
                        r_lay = sub_r[mi, band]
                        t_lay = sub_t[mi, band]
                        r_bel = rb_all[step]
                        for i in range(6):
                            for j in range(6):
                                acc = 0.0
                                for k in range(6):
                                    acc += r_bel[j, k] * r_lay[k, i]
                                wm[i, j] = (1.0 if i == j else 0.0) - acc
                        for i in range(6):
                            acc = 0.0
                            for k in range(6):
                                acc += t_lay[k, i] * v_ab[k]
                            v_be[i] = acc
                        _solve6_vec(wm, v_be)
                        eta = fluo_eta[mi]
                        ab = a_blue[r, step]
                        if eta > 1e-8 and ab > 0.0:
                            wt_s = 0.0
                            wb_s = 0.0
                            for i in range(6):
                                st = 1.0
                                sb = 1.0
                                for k in range(6):
                                    st += rb_all[step + 1, i, k]
                                    sb += r_bel[i, k]
                                wt_s += v_ab[i] * (0.5 * st)
                                wb_s += v_be[i] * (0.5 * sb)
                            rad += eta * ab * fluo_em[mi, band] * (0.5 * (wt_s + wb_s))
                        for i in range(6):
                            v_ab[i] = v_be[i]
            output[r, 0] += rad * w0
            output[r, 1] += rad * w1
            output[r, 2] += rad * w2

    for r in range(n_rec):
        for ch in range(3):
            val = black[ch] + gain[ch] * (output[r, ch] - latent_black[ch])
            output[r, ch] = val if val > 0.0 else 0.0
    return output


def _evaluate_backed_single_fluo(
    r_top_full: np.ndarray,
    t_top_full: np.ndarray,
    sub_r: np.ndarray,
    sub_t: np.ndarray,
    n_sub: int,
    base_r: np.ndarray,
    r_in: np.ndarray,
    t_in_last: float,
    inc45: np.ndarray,
    flux_w: np.ndarray,
    weights_xyz: np.ndarray,
    eta: float,
    em_spec: np.ndarray,
    blue_mask: np.ndarray,
) -> np.ndarray:
    """Evaluate one fluorescent slab on a backing in Numba using exact adjoint Stokes transport."""
    n_band = base_r.shape[0]
    rad_spec = np.zeros(n_band, dtype=np.float64)
    done_band = np.zeros(n_band, dtype=np.uint8)
    a_blue = np.zeros(n_sub, dtype=np.float64)
    rb_all = np.empty((n_sub + 1, 6, 6), dtype=np.float64)
    wr = np.empty((6, 6), dtype=np.float64)
    wt = np.empty((6, 6), dtype=np.float64)
    wm = np.empty((6, 6), dtype=np.float64)
    iu_v = np.empty(6, dtype=np.float64)
    ip = np.empty(6, dtype=np.float64)
    ip_bot = np.empty(6, dtype=np.float64)
    v_ab = np.empty(6, dtype=np.float64)
    v_be = np.empty(6, dtype=np.float64)

    # Pass 1: blue absorption profile & elastic radiance for blue_mask bands
    for b in range(n_band):
        if blue_mask[b] <= 0.0:
            continue
        rb_all[0, :, :] = base_r[b]
        r_lay = sub_r[b]
        t_lay = sub_t[b]
        for step in range(n_sub):
            _combine6(r_lay, t_lay, rb_all[step], rb_all[step + 1], wr, wt, wm)
        _eval_top_iu6(rb_all[n_sub], r_in, inc45, iu_v, wm)
        rad_spec[b] = t_in_last * iu_v[5]
        done_band[b] = 1

        f_ab = 0.0
        for i in range(6):
            ip[i] = inc45[i] + r_in[i] * iu_v[i]
            f_ab += flux_w[i] * (ip[i] - iu_v[i])
        for step in range(n_sub - 1, -1, -1):
            r_bel = rb_all[step]
            for i in range(6):
                for j in range(6):
                    acc = 0.0
                    for k in range(6):
                        acc += r_bel[i, k] * r_lay[k, j]
                    wm[i, j] = (1.0 if i == j else 0.0) - acc
            for i in range(6):
                acc = 0.0
                for k in range(6):
                    acc += t_lay[i, k] * ip[k]
                ip_bot[i] = acc
            _solve6_vec(wm, ip_bot)
            f_be = 0.0
            for i in range(6):
                acc = 0.0
                for k in range(6):
                    acc += r_bel[i, k] * ip_bot[k]
                f_be += flux_w[i] * (ip_bot[i] - acc)
            df = f_ab - f_be
            if df > 0.0:
                a_blue[step] += df
            for i in range(6):
                ip[i] = ip_bot[i]
            f_ab = f_be

    # Pass 2: elastic + fluorescent adjoint radiance for emitting bands
    for b in range(n_band):
        if em_spec[b] <= 1e-12:
            continue
        rb_all[0, :, :] = base_r[b]
        r_lay = sub_r[b]
        t_lay = sub_t[b]
        for step in range(n_sub):
            _combine6(r_lay, t_lay, rb_all[step], rb_all[step + 1], wr, wt, wm)
        if done_band[b] == 0:
            _eval_top_iu6(rb_all[n_sub], r_in, inc45, iu_v, wm)
            rad_spec[b] = t_in_last * iu_v[5]
            done_band[b] = 1

        for i in range(6):
            for j in range(6):
                wm[i, j] = (1.0 if i == j else 0.0) - rb_all[n_sub, j, i] * r_in[i]
            v_ab[i] = t_in_last if i == 5 else 0.0
        _solve6_vec(wm, v_ab)
        for step in range(n_sub - 1, -1, -1):
            r_bel = rb_all[step]
            for i in range(6):
                for j in range(6):
                    acc = 0.0
                    for k in range(6):
                        acc += r_bel[j, k] * r_lay[k, i]
                    wm[i, j] = (1.0 if i == j else 0.0) - acc
            for i in range(6):
                acc = 0.0
                for k in range(6):
                    acc += t_lay[k, i] * v_ab[k]
                v_be[i] = acc
            _solve6_vec(wm, v_be)
            ab = a_blue[step]
            if eta > 1e-8 and ab > 0.0:
                wt_s = 0.0
                wb_s = 0.0
                for i in range(6):
                    st = 1.0
                    sb = 1.0
                    for k in range(6):
                        st += rb_all[step + 1, i, k]
                        sb += r_bel[i, k]
                    wt_s += v_ab[i] * (0.5 * st)
                    wb_s += v_be[i] * (0.5 * sb)
                rad_spec[b] += eta * ab * em_spec[b] * (0.5 * (wt_s + wb_s))
            for i in range(6):
                v_ab[i] = v_be[i]

    # Pass 3: remaining passive bands use single full-thickness adding step
    r_tot_band = np.empty((6, 6), dtype=np.float64)
    for b in range(n_band):
        if done_band[b] != 0:
            continue
        _combine6(r_top_full[b], t_top_full[b], base_r[b], r_tot_band, wr, wt, wm)
        _eval_top_iu6(r_tot_band, r_in, inc45, iu_v, wm)
        rad_spec[b] = t_in_last * iu_v[5]

    out = np.zeros(3, dtype=np.float64)
    for ch in range(3):
        acc = 0.0
        for b in range(n_band):
            acc += weights_xyz[ch, b] * rad_spec[b]
        out[ch] = acc
    return out


if njit is not None:
    _mat6_mul = njit(inline="always")(_mat6_mul)
    _solve6_mat = njit(inline="always")(_solve6_mat)
    _solve6_vec = njit(inline="always")(_solve6_vec)
    _combine6 = njit(inline="always")(_combine6)
    _eval_top_iu6 = njit(inline="always")(_eval_top_iu6)
    predict_six_stream_compiled = njit(cache=True, nogil=True)(_predict_six_stream)
    evaluate_backed_single_fluo_compiled = njit(cache=True, nogil=True)(_evaluate_backed_single_fluo)
else:
    predict_six_stream_compiled = None
    evaluate_backed_single_fluo_compiled = None


def predict_six_stream_batched(
    recipes: np.ndarray,
    layer_r: np.ndarray,
    layer_t: np.ndarray,
    sub_r: np.ndarray,
    sub_t: np.ndarray,
    sub_counts: np.ndarray,
    base_r: np.ndarray,
    r_in: np.ndarray,
    t_in_last: float,
    inc45: np.ndarray,
    flux_w: np.ndarray,
    weights: np.ndarray,
    black: np.ndarray,
    gain: np.ndarray,
    latent_black: np.ndarray,
    fluo_eta: np.ndarray,
    fluo_em: np.ndarray,
    blue_mask: np.ndarray,
) -> np.ndarray | None:
    """Run compiled 6-stream kernel across worker threads when Numba is available.
    Numba 可用时使用多线程批量调用六流编译核函数；不可用时返回 None。
    """
    kernel = predict_six_stream_compiled
    if kernel is None:
        return None
    if len(recipes) < 2048:
        return kernel(
            recipes, layer_r, layer_t, sub_r, sub_t, sub_counts, base_r,
            r_in, t_in_last, inc45, flux_w, weights, black, gain, latent_black,
            fluo_eta, fluo_em, blue_mask,
        )
    workers = min(max(1, os.cpu_count() or 1), 8, max(1, len(recipes) // 1024))
    if workers <= 1:
        return kernel(
            recipes, layer_r, layer_t, sub_r, sub_t, sub_counts, base_r,
            r_in, t_in_last, inc45, flux_w, weights, black, gain, latent_black,
            fluo_eta, fluo_em, blue_mask,
        )
    chunks = np.array_split(recipes, workers)
    with ThreadPoolExecutor(max_workers=workers) as executor:
        parts = list(executor.map(
            lambda ch: kernel(
                ch, layer_r, layer_t, sub_r, sub_t, sub_counts, base_r,
                r_in, t_in_last, inc45, flux_w, weights, black, gain, latent_black,
                fluo_eta, fluo_em, blue_mask,
            ),
            chunks,
        ))
    return np.vstack(parts)
