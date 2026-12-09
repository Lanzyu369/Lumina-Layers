"""Six-stream discrete-ordinates spectral radiative transfer for backed gradients.

六通道离散纵坐标光谱辐射传输模型（3条全内反射流 + 3条逃逸锥 Gauss-Radau 流），
用于有限厚度的实体黑白/彩色打印层组。内部层直接相接，仅在顶面（45°入射 / 0°观测）
与底面（0°透射出射）应用 n=1.5 Fresnel 塑料/空气边界。
"""
from __future__ import annotations

from functools import lru_cache
from typing import NamedTuple, Sequence

import numpy as np
from scipy.linalg import expm
from scipy.special import roots_jacobi

from core.lumina_box_spectral import load_box_spectral_basis
from core.lumina_box_transport import _fresnel

PLASTIC_REFRACTIVE_INDEX: float = 1.5
INCIDENCE_DEGREES: float = 45.0
SPECTRAL_BAND_MIN_NM: float = 380.0
SPECTRAL_BAND_MAX_NM: float = 720.0
SPECTRAL_BAND_STEP_NM: float = 10.0
FLUORESCENCE_BLUE_CUTOFF_NM: float = 500.0
FLUORESCENCE_WIDTH_NM: float = 40.0
FLUORESCENCE_MAX_STEP_MM: float = 0.04
_LEGENDRE_ORDER: int = 20


class SixStreamQuadrature(NamedTuple):
    """Frozen 35-band and 6-stream optical quadrature constants.
    冻结的 35 波段与六流光学求积常数。
    """

    wavelengths_nm: np.ndarray
    wavelength_ratio_550: np.ndarray
    anchor_interpolation: np.ndarray
    weights_xyz: np.ndarray
    blue_mask: np.ndarray
    emission_mask: np.ndarray
    mu: np.ndarray
    quad_weights: np.ndarray
    flux_weights: np.ndarray
    r_internal: np.ndarray
    t_internal: np.ndarray
    r_internal_diag: np.ndarray
    incident_45: np.ndarray
    incident_0: np.ndarray
    legendre_polynomials: np.ndarray


class EigenSystemData(NamedTuple):
    """Cached spectral eigendecomposition for one homogeneous material.
    单个均匀材料的缓存光谱特征分解。
    """

    absorption: np.ndarray
    scattering: np.ndarray
    asymmetry_g: float
    eigenvalues: np.ndarray
    forward_modes: np.ndarray
    forward_modes_inv: np.ndarray
    infinite_reflection_modes: np.ndarray


@lru_cache(maxsize=1)
def load_six_stream_quadrature() -> SixStreamQuadrature:
    """Build and freeze the 35-band / 6-stream (3 TIR + 3 escape-cone) quadrature.
    构建并冻结 35 波段 / 六流（3 条全内反射 + 3 条逃逸锥 Gauss-Radau）求积常数。
    """
    basis = load_box_spectral_basis()
    full_wl = basis.wavelengths
    sub_idx = np.flatnonzero(
        (full_wl >= SPECTRAL_BAND_MIN_NM)
        & (full_wl <= SPECTRAL_BAND_MAX_NM)
        & (np.isclose(np.mod(full_wl - SPECTRAL_BAND_MIN_NM, SPECTRAL_BAND_STEP_NM), 0.0))
    )
    sub_wl = full_wl[sub_idx].copy()
    proj = np.zeros((len(full_wl), len(sub_wl)), dtype=np.float64)
    for idx_full, wv in enumerate(full_wl):
        if wv <= sub_wl[0]:
            proj[idx_full, 0] = 1.0
        elif wv >= sub_wl[-1]:
            proj[idx_full, -1] = 1.0
        else:
            pos = int(np.searchsorted(sub_wl, wv)) - 1
            frac = (wv - sub_wl[pos]) / (sub_wl[pos + 1] - sub_wl[pos])
            proj[idx_full, pos] = 1.0 - frac
            proj[idx_full, pos + 1] = frac
    weights_xyz = (basis.weights @ proj).copy()
    interp = basis.interpolation(basis.anchors)[sub_idx].copy()
    wl_ratio = (sub_wl / 550.0).copy()
    blue_mask = (sub_wl <= FLUORESCENCE_BLUE_CUTOFF_NM).astype(np.float64)
    emission_mask = (sub_wl > FLUORESCENCE_BLUE_CUTOFF_NM).astype(np.float64)

    mu_crit = float(np.sqrt(1.0 - 1.0 / (PLASTIC_REFRACTIVE_INDEX ** 2)))
    xt, wt = np.polynomial.legendre.leggauss(3)
    mu_tir = 0.5 * mu_crit * (xt + 1.0)
    w_tir = 0.5 * mu_crit * wt

    xr, wr = roots_jacobi(2, 1, 0)
    xe = np.append(xr, 1.0)
    we = np.append(wr / (1.0 - xr), 2.0 / 9.0)
    mu_esc = 0.5 * (1.0 - mu_crit) * xe + 0.5 * (1.0 + mu_crit)
    w_esc = 0.5 * (1.0 - mu_crit) * we

    mu = np.concatenate([mu_tir, mu_esc])
    quad_w = np.concatenate([w_tir, w_esc])
    flux_w = mu * quad_w

    r_internal = np.asarray(_fresnel(PLASTIC_REFRACTIVE_INDEX, 1.0, mu), dtype=np.float64).copy()
    t_internal = (1.0 - r_internal).copy()
    r_internal_diag = np.diag(r_internal).copy()

    mu_ext_45 = float(np.cos(np.radians(INCIDENCE_DEGREES)))
    mu_in_45 = float(np.sqrt(1.0 - (1.0 - mu_ext_45 ** 2) / (PLASTIC_REFRACTIVE_INDEX ** 2)))
    esc_pos = max(0, min(len(mu_esc) - 2, int(np.searchsorted(mu_esc, mu_in_45)) - 1))
    alpha = (mu_in_45 - mu_esc[esc_pos]) / (mu_esc[esc_pos + 1] - mu_esc[esc_pos])
    t45 = 1.0 - float(_fresnel(1.0, PLASTIC_REFRACTIVE_INDEX, mu_ext_45))
    incident_45 = np.zeros(len(mu), dtype=np.float64)
    incident_45[3 + esc_pos] = t45 * (1.0 - alpha) / flux_w[3 + esc_pos]
    incident_45[3 + esc_pos + 1] = t45 * alpha / flux_w[3 + esc_pos + 1]

    t0 = 1.0 - float(_fresnel(1.0, PLASTIC_REFRACTIVE_INDEX, 1.0))
    incident_0 = np.zeros(len(mu), dtype=np.float64)
    incident_0[-1] = t0 / flux_w[-1]

    pl = np.zeros((_LEGENDRE_ORDER + 1, len(mu)), dtype=np.float64)
    pl[0] = 1.0
    pl[1] = mu
    for order in range(1, _LEGENDRE_ORDER):
        pl[order + 1] = ((2 * order + 1) * mu * pl[order] - order * pl[order - 1]) / (order + 1)

    arrays = (
        sub_wl, wl_ratio, interp, weights_xyz, blue_mask, emission_mask,
        mu, quad_w, flux_w, r_internal, t_internal, r_internal_diag,
        incident_45, incident_0, pl,
    )
    for arr in arrays:
        arr.setflags(write=False)
    return SixStreamQuadrature(*arrays)


def hg_phase_matrices(asymmetry_g: float) -> tuple[np.ndarray, np.ndarray]:
    """Compute doubly-conservative forward/backward Henyey-Greenstein phase matrices.
    计算经对称 Sinkhorn 缩放的六流 Henyey-Greenstein 前向与后向散射相矩阵（同时满足各向同性不变性与严格通量守恒）。
    """
    quad = load_six_stream_quadrature()
    orders = np.arange(_LEGENDRE_ORDER + 1, dtype=np.float64)
    coeffs = (2.0 * orders + 1.0) * (float(asymmetry_g) ** orders)
    signs = (-1.0) ** orders
    pl = quad.legendre_polynomials
    w = quad.quad_weights
    cf = np.maximum(0.5 * ((pl.T * coeffs) @ pl), 0.0)
    cb = np.maximum(0.5 * ((pl.T * (coeffs * signs)) @ pl), 0.0)
    c_tot = cf + cb
    diag = np.ones(len(w), dtype=np.float64)
    for _ in range(64):
        row = c_tot @ (diag * w)
        step = 1.0 / np.sqrt(np.maximum(diag * row, 1e-30))
        diag *= step
        if float(np.max(np.abs(step - 1.0))) < 1e-14:
            break
    scale = np.outer(diag, diag)
    return (cf * scale) * w[None, :], (cb * scale) * w[None, :]


def compute_emission_spectrum(eta: float, peak_nm: float) -> np.ndarray:
    """Normalized Stokes-shifted fluorescence emission spectrum above cutoff.
    归一化后的斯托克斯位移荧光发射光谱（截止波长以上）。
    """
    quad = load_six_stream_quadrature()
    if eta <= 1e-8:
        return np.zeros_like(quad.wavelengths_nm)
    em = np.exp(-0.5 * ((quad.wavelengths_nm - float(peak_nm)) / FLUORESCENCE_WIDTH_NM) ** 2)
    em = em * quad.emission_mask
    total = float(np.sum(em))
    if total <= 1e-12:
        return np.zeros_like(quad.wavelengths_nm)
    return em / total


def material_eigen_system(
    absorption: np.ndarray,
    scattering: np.ndarray,
    asymmetry_g: float,
) -> EigenSystemData:
    """Eigendecompose the 6-stream slab differential operator across all bands.
    对全部 35 波段的六流平板微分算子进行特征分解（与厚度无关）。
    """
    quad = load_six_stream_quadrature()
    k = np.asarray(absorption, dtype=np.float64).copy()
    s = np.asarray(scattering, dtype=np.float64).copy()
    pf, pb = hg_phase_matrices(asymmetry_g)
    inv_mu = 1.0 / quad.mu
    eye6 = np.eye(len(quad.mu), dtype=np.float64)
    a_mat = (
        -(k + s)[:, None, None] * eye6[None, :, :]
        + s[:, None, None] * pf[None, :, :]
    ) * inv_mu[None, :, None]
    b_mat = (s[:, None, None] * pb[None, :, :]) * inv_mu[None, :, None]
    a_minus_b = a_mat - b_mat
    a_plus_b = a_mat + b_mat
    vals, vecs = np.linalg.eig(a_minus_b @ a_plus_b)
    lam = np.sqrt(np.maximum(np.real(vals), 1e-30))
    vecs = np.real(vecs)
    w_modes = (a_plus_b @ vecs) / lam[:, None, :]
    p_modes = 0.5 * (vecs - w_modes)
    q_modes = 0.5 * (vecs + w_modes)
    try:
        p_inv = np.linalg.inv(p_modes)
        x_modes = p_inv @ q_modes
        if not (np.isfinite(p_inv).all() and np.isfinite(x_modes).all()):
            p_inv = np.empty_like(p_modes)
            p_inv[:] = np.nan
            x_modes = p_inv
    except np.linalg.LinAlgError:
        p_inv = np.empty_like(p_modes)
        p_inv[:] = np.nan
        x_modes = p_inv

    k.setflags(write=False)
    s.setflags(write=False)
    for arr in (lam, p_modes, p_inv, x_modes):
        arr.setflags(write=False)
    return EigenSystemData(k, s, float(asymmetry_g), lam, p_modes, p_inv, x_modes)


def _doubling_slab_rt_band(k: float, s: float, pf: np.ndarray, pb: np.ndarray, d: float) -> tuple[np.ndarray, np.ndarray]:
    """Matrix-exponential doubling fallback for degenerate eigenbases."""
    quad = load_six_stream_quadrature()
    n = len(quad.mu)
    if d <= 0.0:
        return np.zeros((n, n), dtype=np.float64), np.eye(n, dtype=np.float64)
    inv_mu = 1.0 / quad.mu
    eye_n = np.eye(n, dtype=np.float64)
    a_mat = (-(k + s) * eye_n + s * pf) * inv_mu[:, None]
    b_mat = (s * pb) * inv_mu[:, None]
    generator = np.block([[a_mat, b_mat], [-b_mat, -a_mat]])
    magnitude = max(float(np.max(np.abs(generator))) * d / 0.2, 1.0)
    steps = max(0, int(np.ceil(np.log2(magnitude))))
    dt = d / (2 ** steps)
    transfer = expm(generator * dt)
    p_b, q_b = transfer[:n, :n], transfer[:n, n:]
    r_b, s_b = transfer[n:, :n], transfer[n:, n:]
    s_inv = np.linalg.inv(s_b)
    r_mat = -s_inv @ r_b
    t_mat = p_b + q_b @ r_mat
    for _ in range(steps):
        inv = np.linalg.inv(eye_n - r_mat @ r_mat)
        r_mat = r_mat + t_mat @ r_mat @ inv @ t_mat
        t_mat = t_mat @ inv @ t_mat
    return r_mat, t_mat


def slab_rt_from_eigen(
    eig_data: EigenSystemData,
    thicknesses_mm: float | np.ndarray | Sequence[float],
) -> tuple[np.ndarray, np.ndarray]:
    """Evaluate 6-stream (R, T) matrices for one material at arbitrary thicknesses.
    计算单一材料在任意厚度集合下的六流透反射矩阵 (R, T)。
    """
    thickness = np.asarray(thicknesses_mm, dtype=np.float64)
    scalar = thickness.ndim == 0
    flat_d = np.atleast_1d(thickness.ravel())
    bands = len(eig_data.absorption)
    n = 6
    eye6 = np.eye(n, dtype=np.float64)

    if np.isfinite(eig_data.forward_modes_inv).all() and np.isfinite(eig_data.infinite_reflection_modes).all():
        exp_val = np.exp(-flat_d[:, None, None] * eig_data.eigenvalues[None, :, :])
        xe = eig_data.infinite_reflection_modes[None, :, :, :] * exp_val[:, :, None, :]
        denom = eye6[None, None, :, :] - xe @ xe
        try:
            d_inv = np.linalg.inv(denom)
            r_out = (
                eig_data.forward_modes[None]
                @ (eig_data.infinite_reflection_modes[None] - exp_val[:, :, :, None] * xe)
                @ d_inv
                @ eig_data.forward_modes_inv[None]
            )
            e_diag = exp_val[:, :, :, None] * eye6[None, None, :, :]
            t_out = (
                eig_data.forward_modes[None]
                @ (e_diag - eig_data.infinite_reflection_modes[None] @ xe)
                @ d_inv
                @ eig_data.forward_modes_inv[None]
            )
            if np.isfinite(r_out).all() and np.isfinite(t_out).all():
                if scalar:
                    return r_out[0], t_out[0]
                return r_out.reshape(*thickness.shape, bands, n, n), t_out.reshape(*thickness.shape, bands, n, n)
        except np.linalg.LinAlgError:
            pass

    pf, pb = hg_phase_matrices(eig_data.asymmetry_g)
    r_out = np.empty((len(flat_d), bands, n, n), dtype=np.float64)
    t_out = np.empty_like(r_out)
    for d_idx, thick in enumerate(flat_d):
        for b_idx in range(bands):
            r_mat, t_mat = _doubling_slab_rt_band(
                float(eig_data.absorption[b_idx]),
                float(eig_data.scattering[b_idx]),
                pf,
                pb,
                float(thick),
            )
            r_out[d_idx, b_idx] = r_mat
            t_out[d_idx, b_idx] = t_mat
    if scalar:
        return r_out[0], t_out[0]
    return r_out.reshape(*thickness.shape, bands, n, n), t_out.reshape(*thickness.shape, bands, n, n)


def combine_rt_onto_r(r_top: np.ndarray, t_top: np.ndarray, r_below: np.ndarray) -> np.ndarray:
    """Combine symmetric upper slab (R_top, T_top) onto lower stack reflectance R_below.
    将上层对称矩阵 (R_top, T_top) 叠加到下层反射矩阵 R_below 上。
    """
    eye6 = np.eye(6, dtype=np.float64)
    solved = np.linalg.solve(eye6 - r_top @ r_below, t_top)
    return r_top + t_top @ r_below @ solved


def combine_two_with_rear(
    r_top: np.ndarray,
    t_top: np.ndarray,
    r_bak: np.ndarray,
    t_bak: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Combine top layer + backing layer + rear plastic/air boundary.
    组合上层、背板层及背面塑料-空气界面，返回顶面总反射与通向背面的透射分布。
    """
    quad = load_six_stream_quadrature()
    eye6 = np.eye(6, dtype=np.float64)
    inv_br = np.linalg.inv(eye6 - r_bak @ quad.r_internal_diag)
    r_bak_rear = r_bak + t_bak @ quad.r_internal_diag @ inv_br @ t_bak
    t_bak_rear = inv_br @ t_bak
    inv_12 = np.linalg.inv(eye6 - r_top @ r_bak_rear)
    r_tot = r_top + t_top @ r_bak_rear @ inv_12 @ t_top
    t_tot = t_bak_rear @ inv_12 @ t_top
    return r_tot, t_tot


def combine_single_with_rear(r_slab: np.ndarray, t_slab: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Attach the rear plastic/air Fresnel boundary onto one homogeneous slab."""
    quad = load_six_stream_quadrature()
    eye6 = np.eye(6, dtype=np.float64)
    inv_r = np.linalg.inv(eye6 - r_slab @ quad.r_internal_diag)
    r_tot = r_slab + t_slab @ quad.r_internal_diag @ inv_r @ t_slab
    t_tot = inv_r @ t_slab
    return r_tot, t_tot


def evaluate_45_0_radiance(r_tot: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Compute latent 45:0 exit radiance spectrum and integrated XYZ response.
    计算 45:0 出射辐亮度光谱及积分后的潜在 XYZ 响应。
    """
    quad = load_six_stream_quadrature()
    eye6 = np.eye(6, dtype=np.float64)
    rhs = r_tot @ quad.incident_45
    iu_top = np.linalg.solve(eye6 - r_tot @ quad.r_internal_diag, rhs[..., None])[..., 0]
    rad_spec = quad.t_internal[-1] * iu_top[..., -1]
    return rad_spec, rad_spec @ quad.weights_xyz.T


def evaluate_0_transmittance(r_tot: np.ndarray, t_to_rear: np.ndarray) -> np.ndarray:
    """Compute total 0-deg forward transmittance into air as XYZ percentage (0..100).
    计算 0 度正入射透射入空气的总百分比 XYZ 响应。
    """
    quad = load_six_stream_quadrature()
    eye6 = np.eye(6, dtype=np.float64)
    inc0 = np.broadcast_to(quad.incident_0, r_tot.shape[:-1])[..., None]
    i0 = np.linalg.solve(eye6 - quad.r_internal_diag @ r_tot, inc0)[..., 0]
    i_rear = (t_to_rear @ i0[..., None])[..., 0]
    t_spec = np.sum(quad.flux_weights * quad.t_internal * i_rear, axis=-1)
    return (t_spec @ quad.weights_xyz.T) * 100.0


def evaluate_stack_latent_xyz(
    layer_eigen: Sequence[EigenSystemData],
    layer_thicknesses_mm: Sequence[float],
    layer_eta: Sequence[float],
    layer_em_spectra: Sequence[np.ndarray],
    backing_eigen: EigenSystemData,
    backing_mm: float,
    *,
    return_transmittance: bool = False,
) -> tuple[np.ndarray, np.ndarray | None]:
    """Evaluate exact 6-stream N-layer stack reflectance (with Stokes fluorescence).
    计算完整 N 层叠层的六流潜在 XYZ 反射率（含精确伴随斯托克斯位移荧光）。
    """
    quad = load_six_stream_quadrature()
    eye6 = np.eye(6, dtype=np.float64)
    has_fluo = any(eta > 1e-8 for eta in layer_eta)

    sub_r: list[np.ndarray] = []
    sub_t: list[np.ndarray] = []
    sub_eta: list[float] = []
    sub_em: list[np.ndarray] = []
    rt_cache: dict[tuple[int, float], tuple[np.ndarray, np.ndarray]] = {}

    for eig, d_mm, eta, em in zip(layer_eigen, layer_thicknesses_mm, layer_eta, layer_em_spectra, strict=True):
        n_sub = max(1, int(np.ceil(d_mm / FLUORESCENCE_MAX_STEP_MM))) if (eta > 1e-8 and d_mm > FLUORESCENCE_MAX_STEP_MM) else 1
        step_d = float(d_mm) / n_sub
        key = (id(eig), round(step_d, 12))
        if key not in rt_cache:
            rt_cache[key] = slab_rt_from_eigen(eig, step_d)
        r_mat, t_mat = rt_cache[key]
        for _ in range(n_sub):
            sub_r.append(r_mat)
            sub_t.append(t_mat)
            sub_eta.append(float(eta))
            sub_em.append(em)

    r_bak, t_bak = slab_rt_from_eigen(backing_eigen, float(backing_mm))
    r_b0, t_b0 = combine_single_with_rear(r_bak, t_bak)
    rb_all: list[np.ndarray] = [r_b0]
    for r_mat, t_mat in zip(sub_r, sub_t, strict=True):
        rb_all.append(combine_rt_onto_r(r_mat, t_mat, rb_all[-1]))

    r_tot = rb_all[-1]
    iu_top = np.linalg.solve(eye6 - r_tot @ quad.r_internal_diag, (r_tot @ quad.incident_45)[..., None])[..., 0]
    rad_spec = quad.t_internal[-1] * iu_top[..., -1]

    if has_fluo and sub_r:
        ip = quad.incident_45 + quad.r_internal * iu_top
        f_above = np.sum(quad.flux_weights * (ip - iu_top), axis=-1)
        e_view = np.zeros(6, dtype=np.float64)
        e_view[-1] = quad.t_internal[-1]
        m_top_t = np.swapaxes(eye6 - r_tot @ quad.r_internal_diag, -1, -2)
        v_above = np.linalg.solve(m_top_t, np.broadcast_to(e_view, (len(quad.wavelengths_nm), 6))[..., None])[..., 0]
        ones6 = np.ones(6, dtype=np.float64)

        for idx_l in range(len(sub_r) - 1, -1, -1):
            r_lay, t_lay, r_below = sub_r[idx_l], sub_t[idx_l], rb_all[idx_l]
            d_down = np.linalg.inv(eye6 - r_below @ r_lay)
            ip_bot = (d_down @ (t_lay @ ip[..., None]))[..., 0]
            iu_bot = (r_below @ ip_bot[..., None])[..., 0]
            f_below = np.sum(quad.flux_weights * (ip_bot - iu_bot), axis=-1)
            a_blue = float(np.sum(np.maximum(f_above - f_below, 0.0) * quad.blue_mask))
            v_below = (np.swapaxes(d_down, -1, -2) @ (np.swapaxes(t_lay, -1, -2) @ v_above[..., None]))[..., 0]
            eta_l = sub_eta[idx_l]
            if eta_l > 1e-8 and a_blue > 0.0:
                w_top = np.sum(v_above * (0.5 * (ones6[None, :] + (rb_all[idx_l + 1] @ ones6))), axis=-1)
                w_bot = np.sum(v_below * (0.5 * (ones6[None, :] + (r_below @ ones6))), axis=-1)
                rad_spec = rad_spec + eta_l * a_blue * sub_em[idx_l] * (0.5 * (w_top + w_bot))
            ip = ip_bot
            f_above = f_below
            v_above = v_below

    latent_xyz = rad_spec @ quad.weights_xyz.T
    if not return_transmittance:
        return latent_xyz, None
    t_tot = t_b0
    for r_mat, t_mat, r_below in zip(sub_r, sub_t, rb_all[:-1], strict=True):
        inv_l = np.linalg.inv(eye6 - r_mat @ r_below)
        t_tot = t_tot @ inv_l @ t_mat
    return latent_xyz, evaluate_0_transmittance(r_tot, t_tot)
