#![forbid(unsafe_code)]

use crate::decode::sigmoid;
use crate::error::{VisionModelError, VisionModelErrorCode, VisionResult};
use crate::ops::{Activation, Epilogue};
#[cfg(all(feature = "wasm", target_arch = "wasm32", target_feature = "simd128"))]
use crate::wasm::dot_i8_panel_nr8_simd128;

pub(crate) const MR: usize = 8;
pub(crate) const NR: usize = 8;
const MC_BLOCK: usize = 16;

#[derive(Clone, Debug)]
pub(crate) struct PackedGemmF32 {
    pub(crate) k_active: usize,
    pub(crate) k_pad: usize,
    pub(crate) n_blocks_per_group: usize,
    pub(crate) weights: Vec<f32>,
}

#[derive(Clone, Debug)]
pub(crate) struct PackedGemmI8 {
    pub(crate) k_blocks4: usize,
    pub(crate) n_blocks: usize,
    pub(crate) scales_pad: Vec<f32>,
    pub(crate) weights: Vec<i8>,
}

pub(crate) struct PackGemmSpec<'weights> {
    pub(crate) groups: usize,
    pub(crate) in_channels: usize,
    pub(crate) kernel_h: usize,
    pub(crate) kernel_w: usize,
    pub(crate) out_channels: usize,
    pub(crate) prepacked_nr8_k4: bool,
    pub(crate) scales: &'weights [f32],
    pub(crate) weights: &'weights [i8],
}

#[derive(Clone, Copy)]
pub(crate) struct GemmRunSpec<'data> {
    pub(crate) bias_pad: &'data [f32],
    pub(crate) epilogue: Epilogue,
    pub(crate) k_active: usize,
    pub(crate) k_pad: usize,
    pub(crate) n_blocks: usize,
    pub(crate) out_c_pad: usize,
    pub(crate) out_channels: usize,
    pub(crate) out_col_offset: usize,
    pub(crate) residual: Option<&'data [f32]>,
    pub(crate) w_packed: &'data [f32],
}

pub(crate) struct GemmI8RunSpec<'data> {
    pub(crate) bias_pad: &'data [f32],
    pub(crate) epilogue: Epilogue,
    pub(crate) in_c_pad: usize,
    pub(crate) out_c_pad: usize,
    pub(crate) out_channels: usize,
    pub(crate) packed: &'data PackedGemmI8,
    pub(crate) residual: Option<&'data [f32]>,
}

#[inline]
#[must_use]
pub(crate) const fn pad16(value: usize) -> usize {
    let rem = value & 15_usize;
    if rem == 0 {
        value
    } else {
        value.saturating_add(16_usize.saturating_sub(rem))
    }
}

#[inline]
#[must_use]
pub(crate) const fn pad8(value: usize) -> usize {
    let rem = value & 7_usize;
    if rem == 0 {
        value
    } else {
        value.saturating_add(8_usize.saturating_sub(rem))
    }
}

#[inline]
#[must_use]
pub(crate) const fn pad4(value: usize) -> usize {
    let rem = value & 3_usize;
    if rem == 0 {
        value
    } else {
        value.saturating_add(4_usize.saturating_sub(rem))
    }
}

#[inline]
#[must_use]
pub(crate) fn apply_activation(val: f32, activation: Activation) -> f32 {
    match activation {
        Activation::None => val,
        Activation::Relu6 => val.clamp(0.0, 6.0),
        Activation::Sigmoid => sigmoid(val),
        Activation::HardSwish => val * ((val + 3.0).clamp(0.0, 6.0) * (1.0 / 6.0)),
        Activation::HardSigmoid => (val + 3.0).clamp(0.0, 6.0) * (1.0 / 6.0),
        Activation::SiLU => val * sigmoid(val),
    }
}

#[inline]
#[must_use]
pub(crate) fn apply_epilogue_val(val: f32, epilogue: Epilogue) -> f32 {
    let scaled = if epilogue.has_affine {
        val * epilogue.act_scale + epilogue.act_shift
    } else {
        val
    };
    apply_activation(scaled, epilogue.activation)
}

#[inline]
pub(crate) fn fma_val(acc: f32, lhs: f32, rhs: f32) -> f32 {
    #[cfg(target_feature = "fma")]
    {
        lhs.mul_add(rhs, acc)
    }
    #[cfg(not(target_feature = "fma"))]
    {
        acc + lhs * rhs
    }
}

fn read_weight_i8(spec: &PackGemmSpec<'_>, oc: usize, tap: usize, ic_in_group: usize) -> i8 {
    let groups = spec.groups.max(1);
    let in_per_group = spec.in_channels.checked_div(groups).unwrap_or(0);
    let kernel_area = spec.kernel_h.saturating_mul(spec.kernel_w);
    let k_dim = in_per_group.saturating_mul(kernel_area);
    let k_idx = if kernel_area == 1 {
        ic_in_group
    } else {
        ic_in_group.saturating_mul(kernel_area).saturating_add(tap)
    };

    if spec.prepacked_nr8_k4 {
        let k_blocks4 = pad4(k_dim).checked_div(4).unwrap_or(0);
        let nb = oc.checked_div(NR).unwrap_or(0);
        let nr = oc.checked_rem(NR).unwrap_or(0);
        let kb = k_idx.checked_div(4).unwrap_or(0);
        let kr = k_idx.checked_rem(4).unwrap_or(0);
        let panel_off = nb
            .saturating_mul(k_blocks4)
            .saturating_add(kb)
            .saturating_mul(32);
        let idx = panel_off
            .saturating_add(nr.saturating_mul(4))
            .saturating_add(kr);
        spec.weights.get(idx).copied().unwrap_or(0)
    } else {
        let idx = oc.saturating_mul(k_dim).saturating_add(k_idx);
        spec.weights.get(idx).copied().unwrap_or(0)
    }
}

pub(crate) fn pack_gemm_f32(spec: &PackGemmSpec<'_>) -> VisionResult<PackedGemmF32> {
    let groups = spec.groups.max(1);
    let in_per_group = spec.in_channels.checked_div(groups).unwrap_or(0);
    let out_per_group = spec.out_channels.checked_div(groups).unwrap_or(0);
    let kernel_area = spec.kernel_h.saturating_mul(spec.kernel_w);
    let k_per_tap_pad = if groups == 1 {
        pad16(in_per_group)
    } else {
        pad4(in_per_group)
    };
    let k_pad = pad4(kernel_area.saturating_mul(k_per_tap_pad));
    let k_active = if kernel_area == 1 && groups == 1 {
        pad4(in_per_group)
    } else {
        k_pad
    };
    let n_pad_group = if groups == 1 {
        pad16(out_per_group)
    } else {
        pad8(out_per_group)
    };
    let n_blocks_per_group = n_pad_group.checked_div(NR).unwrap_or(0);
    let total = groups
        .checked_mul(n_blocks_per_group)
        .and_then(|val| val.checked_mul(k_active))
        .and_then(|val| val.checked_mul(NR))
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "packed gemm f32 weight size overflow",
            )
        })?;

    let mut packed = vec![0.0_f32; total];
    let group_stride = n_blocks_per_group
        .saturating_mul(k_active)
        .saturating_mul(NR);
    let block_stride = k_active.saturating_mul(NR);

    for grp in 0..groups {
        let oc_base = grp.saturating_mul(out_per_group);
        let grp_off = grp.saturating_mul(group_stride);
        for nb in 0..n_blocks_per_group {
            let nb_off = grp_off.saturating_add(nb.saturating_mul(block_stride));
            for nr in 0..NR {
                let local_oc = nb.saturating_mul(NR).saturating_add(nr);
                if local_oc >= out_per_group {
                    continue;
                }
                let oc = oc_base.saturating_add(local_oc);
                let scale_oc = spec.scales.get(oc).copied().unwrap_or(0.0);
                for tap in 0..kernel_area {
                    let k_tap_base = tap.saturating_mul(k_per_tap_pad);
                    for ic in 0..in_per_group {
                        let quant = read_weight_i8(spec, oc, tap, ic);
                        let wf = f32::from(quant) * scale_oc;
                        let k_slot = k_tap_base.saturating_add(ic);
                        let dst_idx = nb_off
                            .saturating_add(k_slot.saturating_mul(NR))
                            .saturating_add(nr);
                        if let Some(slot) = packed.get_mut(dst_idx) {
                            *slot = wf;
                        }
                    }
                }
            }
        }
    }

    Ok(PackedGemmF32 {
        k_active,
        k_pad,
        n_blocks_per_group,
        weights: packed,
    })
}

pub(crate) fn pack_gemm_i8_nr8_k4(spec: &PackGemmSpec<'_>) -> VisionResult<PackedGemmI8> {
    let kernel_area = spec.kernel_h.saturating_mul(spec.kernel_w);
    let k_dim = spec.in_channels.saturating_mul(kernel_area);
    let k_pad = pad4(k_dim);
    let k_blocks4 = k_pad.checked_div(4).unwrap_or(0);
    let n_pad = pad16(spec.out_channels);
    let n_blocks = n_pad.checked_div(NR).unwrap_or(0);
    let total = n_blocks
        .checked_mul(k_blocks4)
        .and_then(|val| val.checked_mul(32))
        .ok_or_else(|| {
            VisionModelError::new(
                VisionModelErrorCode::ModelCorrupt,
                "packed gemm i8 panel size overflow",
            )
        })?;

    let mut weights = vec![0_i8; total];
    for nb in 0..n_blocks {
        for kb in 0..k_blocks4 {
            let panel_off = nb
                .saturating_mul(k_blocks4)
                .saturating_add(kb)
                .saturating_mul(32);
            for nr in 0..NR {
                let oc = nb.saturating_mul(NR).saturating_add(nr);
                if oc >= spec.out_channels {
                    continue;
                }
                for kr in 0..4_usize {
                    let k_idx = kb.saturating_mul(4).saturating_add(kr);
                    if k_idx >= k_dim {
                        continue;
                    }
                    let (tap, ic) = if kernel_area == 1 {
                        (0, k_idx)
                    } else {
                        (
                            k_idx.checked_div(spec.in_channels).unwrap_or(0),
                            k_idx.checked_rem(spec.in_channels).unwrap_or(0),
                        )
                    };
                    let val = read_weight_i8(spec, oc, tap, ic);
                    let dst_idx = panel_off
                        .saturating_add(nr.saturating_mul(4))
                        .saturating_add(kr);
                    if let Some(slot) = weights.get_mut(dst_idx) {
                        *slot = val;
                    }
                }
            }
        }
    }

    let mut scales_pad = vec![0.0_f32; n_pad];
    for (dst, &src) in scales_pad.iter_mut().zip(spec.scales.iter()) {
        *dst = src;
    }

    Ok(PackedGemmI8 {
        k_blocks4,
        n_blocks,
        scales_pad,
        weights,
    })
}

#[inline]
fn fma_row_8(acc: &mut [f32; 8], scalar: f32, weight: &[f32; 8]) {
    for (dst, &w_val) in acc.iter_mut().zip(weight.iter()) {
        *dst = fma_val(*dst, scalar, w_val);
    }
}

#[cfg(not(target_feature = "avx"))]
#[inline]
fn gemm_kernel_4x8(
    rows: [&[f32]; 4],
    w_panel: &[f32],
    bias8: [f32; NR],
    k_active: usize,
) -> [[f32; NR]; 4] {
    let mut c0 = bias8;
    let mut c1 = bias8;
    let mut c2 = bias8;
    let mut c3 = bias8;

    let (w_steps, _) = w_panel.as_chunks::<8>();
    let r0 = rows[0].get(..k_active).unwrap_or(&[]);
    let r1 = rows[1].get(..k_active).unwrap_or(&[]);
    let r2 = rows[2].get(..k_active).unwrap_or(&[]);
    let r3 = rows[3].get(..k_active).unwrap_or(&[]);

    for (w8, (((&a0, &a1), &a2), &a3)) in w_steps
        .iter()
        .zip(r0.iter().zip(r1.iter()).zip(r2.iter()).zip(r3.iter()))
    {
        fma_row_8(&mut c0, a0, w8);
        fma_row_8(&mut c1, a1, w8);
        fma_row_8(&mut c2, a2, w8);
        fma_row_8(&mut c3, a3, w8);
    }

    [c0, c1, c2, c3]
}

#[inline]
fn gemm_kernel_8x8(
    rows: &[&[f32]; MR],
    w_panel: &[f32],
    bias8: [f32; NR],
    k_active: usize,
) -> [[f32; NR]; MR] {
    #[cfg(target_feature = "avx")]
    {
        let mut c0 = bias8;
        let mut c1 = bias8;
        let mut c2 = bias8;
        let mut c3 = bias8;
        let mut c4 = bias8;
        let mut c5 = bias8;
        let mut c6 = bias8;
        let mut c7 = bias8;

        let (w_steps, _) = w_panel.as_chunks::<8>();
        let r0 = rows[0].get(..k_active).unwrap_or(&[]);
        let r1 = rows[1].get(..k_active).unwrap_or(&[]);
        let r2 = rows[2].get(..k_active).unwrap_or(&[]);
        let r3 = rows[3].get(..k_active).unwrap_or(&[]);
        let r4 = rows[4].get(..k_active).unwrap_or(&[]);
        let r5 = rows[5].get(..k_active).unwrap_or(&[]);
        let r6 = rows[6].get(..k_active).unwrap_or(&[]);
        let r7 = rows[7].get(..k_active).unwrap_or(&[]);

        let iter_a = r0
            .iter()
            .zip(r1.iter())
            .zip(r2.iter())
            .zip(r3.iter())
            .zip(r4.iter())
            .zip(r5.iter())
            .zip(r6.iter())
            .zip(r7.iter());

        for (w8, (((((((&a0, &a1), &a2), &a3), &a4), &a5), &a6), &a7)) in w_steps.iter().zip(iter_a)
        {
            fma_row_8(&mut c0, a0, w8);
            fma_row_8(&mut c1, a1, w8);
            fma_row_8(&mut c2, a2, w8);
            fma_row_8(&mut c3, a3, w8);
            fma_row_8(&mut c4, a4, w8);
            fma_row_8(&mut c5, a5, w8);
            fma_row_8(&mut c6, a6, w8);
            fma_row_8(&mut c7, a7, w8);
        }

        [c0, c1, c2, c3, c4, c5, c6, c7]
    }
    #[cfg(not(target_feature = "avx"))]
    {
        let top = gemm_kernel_4x8(
            [rows[0], rows[1], rows[2], rows[3]],
            w_panel,
            bias8,
            k_active,
        );
        let bot = gemm_kernel_4x8(
            [rows[4], rows[5], rows[6], rows[7]],
            w_panel,
            bias8,
            k_active,
        );
        [
            top[0], top[1], top[2], top[3], bot[0], bot[1], bot[2], bot[3],
        ]
    }
}

#[inline]
fn gemm_kernel_1x8(row: &[f32], w_panel: &[f32], bias8: [f32; NR], k_active: usize) -> [f32; NR] {
    let mut acc = bias8;
    let (w_steps, _) = w_panel.as_chunks::<8>();
    let r0 = row.get(..k_active).unwrap_or(&[]);

    for (w8, &a0) in w_steps.iter().zip(r0.iter()) {
        fma_row_8(&mut acc, a0, w8);
    }

    acc
}

#[inline(never)]
fn apply_slow_activation_slice(dst: &mut [f32], src: &[f32], activation: Activation) {
    for (slot, &val) in dst.iter_mut().zip(src.iter()) {
        *slot = apply_activation(val, activation);
    }
}

#[inline(never)]
fn write_tile_8_general(
    dst: &mut [f32],
    res: Option<&[f32]>,
    acc: [f32; NR],
    epilogue: Epilogue,
    write_len: usize,
) {
    let Some(dst_valid) = dst.get_mut(..write_len) else {
        return;
    };
    if let Some(res_slice) = res
        && let Some(res_valid) = res_slice.get(..write_len)
    {
        for ((out_slot, &acc_val), &res_val) in
            dst_valid.iter_mut().zip(acc.iter()).zip(res_valid.iter())
        {
            *out_slot = apply_epilogue_val(acc_val + res_val, epilogue);
        }
    } else {
        for (out_slot, &acc_val) in dst_valid.iter_mut().zip(acc.iter()) {
            *out_slot = apply_epilogue_val(acc_val, epilogue);
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[cfg_attr(not(target_arch = "wasm32"), inline)]
fn write_tile_8(
    dst: &mut [f32],
    res: Option<&[f32]>,
    acc: [f32; NR],
    epilogue: Epilogue,
    valid_cols: usize,
) {
    let write_len = valid_cols.min(NR);
    if write_len == NR && !epilogue.has_affine {
        let Some(dst8) = dst.get_mut(..NR) else {
            return;
        };
        let vals = if let Some(res_slice) = res
            && let Some(res8) = res_slice.get(..NR)
        {
            let mut sum = [0.0_f32; NR];
            for ((slot, &acc_val), &res_val) in sum.iter_mut().zip(acc.iter()).zip(res8.iter()) {
                *slot = acc_val + res_val;
            }
            sum
        } else {
            acc
        };
        match epilogue.activation {
            Activation::None => dst8.copy_from_slice(&vals),
            Activation::Relu6 => {
                for (slot, &val) in dst8.iter_mut().zip(vals.iter()) {
                    *slot = val.clamp(0.0, 6.0);
                }
            }
            Activation::Sigmoid
            | Activation::HardSwish
            | Activation::HardSigmoid
            | Activation::SiLU => apply_slow_activation_slice(dst8, &vals, epilogue.activation),
        }
        return;
    }

    write_tile_8_general(dst, res, acc, epilogue, write_len);
}

fn read_bias8(bias_pad: &[f32], col_base: usize) -> [f32; NR] {
    let mut out = [0.0_f32; NR];
    if let Some(slice) = bias_pad.get(col_base..col_base.saturating_add(NR)) {
        out.copy_from_slice(slice);
    }
    out
}

#[cfg(target_feature = "avx")]
#[inline]
fn gemm_kernel_4x16(
    rows: [&[f32]; 4],
    w_lo: &[f32],
    w_hi: &[f32],
    bias_lo: [f32; NR],
    bias_hi: [f32; NR],
    k_active: usize,
) -> ([[f32; NR]; 4], [[f32; NR]; 4]) {
    let mut lo0 = bias_lo;
    let mut lo1 = bias_lo;
    let mut lo2 = bias_lo;
    let mut lo3 = bias_lo;
    let mut hi0 = bias_hi;
    let mut hi1 = bias_hi;
    let mut hi2 = bias_hi;
    let mut hi3 = bias_hi;

    let (wl_steps, _) = w_lo.as_chunks::<8>();
    let (wh_steps, _) = w_hi.as_chunks::<8>();
    let r0 = rows[0].get(..k_active).unwrap_or(&[]);
    let r1 = rows[1].get(..k_active).unwrap_or(&[]);
    let r2 = rows[2].get(..k_active).unwrap_or(&[]);
    let r3 = rows[3].get(..k_active).unwrap_or(&[]);

    let iter_a = r0.iter().zip(r1.iter()).zip(r2.iter()).zip(r3.iter());
    for ((wl, wh), (((&a0, &a1), &a2), &a3)) in wl_steps.iter().zip(wh_steps.iter()).zip(iter_a) {
        fma_row_8(&mut lo0, a0, wl);
        fma_row_8(&mut hi0, a0, wh);
        fma_row_8(&mut lo1, a1, wl);
        fma_row_8(&mut hi1, a1, wh);
        fma_row_8(&mut lo2, a2, wl);
        fma_row_8(&mut hi2, a2, wh);
        fma_row_8(&mut lo3, a3, wl);
        fma_row_8(&mut hi3, a3, wh);
    }

    ([lo0, lo1, lo2, lo3], [hi0, hi1, hi2, hi3])
}

#[cfg(target_feature = "avx")]
fn run_gemm_f32_rows_nr16(
    input_rows: &[f32],
    num_rows: usize,
    out_buf: &mut [f32],
    spec: &GemmRunSpec<'_>,
) {
    let k_pad = spec.k_pad;
    let k_active = spec.k_active;
    let out_stride = spec.out_c_pad;
    let panel_len = k_active.saturating_mul(NR);

    let mut row_start = 0_usize;
    while row_start < num_rows {
        let block_rows = MC_BLOCK.min(num_rows.saturating_sub(row_start));
        let full_4 = block_rows.checked_div(4).unwrap_or(0);
        let tail_rows = block_rows.checked_rem(4).unwrap_or(0);
        let pair_count = spec.n_blocks.checked_div(2).unwrap_or(0);

        for nb_pair in 0..pair_count {
            let nb_lo = nb_pair.saturating_mul(2);
            let nb_hi = nb_lo.saturating_add(1);
            let off_lo = nb_lo.saturating_mul(panel_len);
            let off_hi = nb_hi.saturating_mul(panel_len);
            let (Some(w_lo), Some(w_hi)) = (
                spec.w_packed.get(off_lo..off_lo.saturating_add(panel_len)),
                spec.w_packed.get(off_hi..off_hi.saturating_add(panel_len)),
            ) else {
                continue;
            };
            let col_lo = nb_lo.saturating_mul(NR);
            let col_hi = nb_hi.saturating_mul(NR);
            let out_col_lo = spec.out_col_offset.saturating_add(col_lo);
            let out_col_hi = spec.out_col_offset.saturating_add(col_hi);
            let bias_lo = read_bias8(spec.bias_pad, col_lo);
            let bias_hi = read_bias8(spec.bias_pad, col_hi);
            let valid_lo = spec.out_channels.saturating_sub(col_lo).min(NR);
            let valid_hi = spec.out_channels.saturating_sub(col_hi).min(NR);

            for tile_idx in 0..full_4 {
                let m0 = row_start.saturating_add(tile_idx.saturating_mul(4));
                let in_base = m0.saturating_mul(k_pad);
                let Some(in_block) =
                    input_rows.get(in_base..in_base.saturating_add(4_usize.saturating_mul(k_pad)))
                else {
                    continue;
                };
                let (r0, rem1) = in_block.split_at(k_pad);
                let (r1, rem2) = rem1.split_at(k_pad);
                let (r2, r3) = rem2.split_at(k_pad);
                let (acc_lo, acc_hi) =
                    gemm_kernel_4x16([r0, r1, r2, r3], w_lo, w_hi, bias_lo, bias_hi, k_active);
                for (local_r, (&row_lo, &row_hi)) in acc_lo.iter().zip(acc_hi.iter()).enumerate() {
                    let row_off = m0.saturating_add(local_r).saturating_mul(out_stride);
                    let off_l = row_off.saturating_add(out_col_lo);
                    let res_l = spec.residual.and_then(|buf| buf.get(off_l..));
                    if let Some(dst_l) = out_buf.get_mut(off_l..) {
                        write_tile_8(dst_l, res_l, row_lo, spec.epilogue, valid_lo);
                    }
                    let off_h = row_off.saturating_add(out_col_hi);
                    let res_h = spec.residual.and_then(|buf| buf.get(off_h..));
                    if let Some(dst_h) = out_buf.get_mut(off_h..) {
                        write_tile_8(dst_h, res_h, row_hi, spec.epilogue, valid_hi);
                    }
                }
            }

            let tail_base = row_start.saturating_add(full_4.saturating_mul(4));
            for tail_idx in 0..tail_rows {
                let row_idx = tail_base.saturating_add(tail_idx);
                let in_off = row_idx.saturating_mul(k_pad);
                let Some(row_slice) = input_rows.get(in_off..in_off.saturating_add(k_pad)) else {
                    continue;
                };
                let acc_l = gemm_kernel_1x8(row_slice, w_lo, bias_lo, k_active);
                let acc_h = gemm_kernel_1x8(row_slice, w_hi, bias_hi, k_active);
                let row_off = row_idx.saturating_mul(out_stride);
                let off_l = row_off.saturating_add(out_col_lo);
                let res_l = spec.residual.and_then(|buf| buf.get(off_l..));
                if let Some(dst_l) = out_buf.get_mut(off_l..) {
                    write_tile_8(dst_l, res_l, acc_l, spec.epilogue, valid_lo);
                }
                let off_h = row_off.saturating_add(out_col_hi);
                let res_h = spec.residual.and_then(|buf| buf.get(off_h..));
                if let Some(dst_h) = out_buf.get_mut(off_h..) {
                    write_tile_8(dst_h, res_h, acc_h, spec.epilogue, valid_hi);
                }
            }
        }
        row_start = row_start.saturating_add(block_rows);
    }
}

#[inline(never)]
pub(crate) fn run_gemm_f32_rows(
    input_rows: &[f32],
    num_rows: usize,
    out_buf: &mut [f32],
    spec: &GemmRunSpec<'_>,
) {
    #[cfg(target_feature = "avx")]
    if spec.n_blocks.checked_rem(2) == Some(0) {
        run_gemm_f32_rows_nr16(input_rows, num_rows, out_buf, spec);
        return;
    }

    let k_pad = spec.k_pad;
    let k_active = spec.k_active;
    let out_stride = spec.out_c_pad;
    let panel_len = k_active.saturating_mul(NR);

    let mut row_start = 0_usize;
    while row_start < num_rows {
        let block_rows = MC_BLOCK.min(num_rows.saturating_sub(row_start));
        let full_8 = block_rows.checked_div(MR).unwrap_or(0);
        let tail_rows = block_rows.checked_rem(MR).unwrap_or(0);

        for nb in 0..spec.n_blocks {
            let panel_off = nb.saturating_mul(panel_len);
            let Some(w_panel) = spec
                .w_packed
                .get(panel_off..panel_off.saturating_add(panel_len))
            else {
                continue;
            };
            let local_col = nb.saturating_mul(NR);
            let col_off = spec.out_col_offset.saturating_add(local_col);
            let bias8 = read_bias8(spec.bias_pad, local_col);
            let valid_cols = spec.out_channels.saturating_sub(local_col).min(NR);

            for tile_idx in 0..full_8 {
                let m0 = row_start.saturating_add(tile_idx.saturating_mul(MR));
                let in_base = m0.saturating_mul(k_pad);
                let Some(in_block) =
                    input_rows.get(in_base..in_base.saturating_add(MR.saturating_mul(k_pad)))
                else {
                    continue;
                };
                let (r0, rem1) = in_block.split_at(k_pad);
                let (r1, rem2) = rem1.split_at(k_pad);
                let (r2, rem3) = rem2.split_at(k_pad);
                let (r3, rem4) = rem3.split_at(k_pad);
                let (r4, rem5) = rem4.split_at(k_pad);
                let (r5, rem6) = rem5.split_at(k_pad);
                let (r6, r7) = rem6.split_at(k_pad);
                let acc =
                    gemm_kernel_8x8(&[r0, r1, r2, r3, r4, r5, r6, r7], w_panel, bias8, k_active);

                for (local_r, row_acc) in acc.iter().enumerate() {
                    let out_off = m0
                        .saturating_add(local_r)
                        .saturating_mul(out_stride)
                        .saturating_add(col_off);
                    let res_slice = spec.residual.and_then(|buf| buf.get(out_off..));
                    if let Some(dst_slice) = out_buf.get_mut(out_off..) {
                        write_tile_8(dst_slice, res_slice, *row_acc, spec.epilogue, valid_cols);
                    }
                }
            }

            let tail_base = row_start.saturating_add(full_8.saturating_mul(MR));
            for tail_idx in 0..tail_rows {
                let row_idx = tail_base.saturating_add(tail_idx);
                let in_off = row_idx.saturating_mul(k_pad);
                let Some(row_slice) = input_rows.get(in_off..in_off.saturating_add(k_pad)) else {
                    continue;
                };
                let acc = gemm_kernel_1x8(row_slice, w_panel, bias8, k_active);
                let out_off = row_idx.saturating_mul(out_stride).saturating_add(col_off);
                let res_slice = spec.residual.and_then(|buf| buf.get(out_off..));
                if let Some(dst_slice) = out_buf.get_mut(out_off..) {
                    write_tile_8(dst_slice, res_slice, acc, spec.epilogue, valid_cols);
                }
            }
        }

        row_start = row_start.saturating_add(block_rows);
    }
}

#[inline]
#[cfg(not(all(feature = "wasm", target_arch = "wasm32", target_feature = "simd128")))]
fn dot_i8_panel_nr8(a_row: &[i8], w_panel: &[i8], k_blocks4: usize) -> [i32; NR] {
    let mut acc = [0_i32; NR];
    let (a_quads, _) = a_row.as_chunks::<4>();
    let (w_panels, _) = w_panel.as_chunks::<32>();
    for (a4, w32) in a_quads.iter().zip(w_panels.iter()).take(k_blocks4) {
        let a0 = i32::from(a4[0]);
        let a1 = i32::from(a4[1]);
        let a2 = i32::from(a4[2]);
        let a3 = i32::from(a4[3]);
        let (w_rows, _) = w32.as_chunks::<4>();
        for (dst, w4) in acc.iter_mut().zip(w_rows.iter()) {
            let p0 = a0.saturating_mul(i32::from(w4[0]));
            let p1 = a1.saturating_mul(i32::from(w4[1]));
            let p2 = a2.saturating_mul(i32::from(w4[2]));
            let p3 = a3.saturating_mul(i32::from(w4[3]));
            let dot = p0.saturating_add(p1).saturating_add(p2).saturating_add(p3);
            *dst = dst.saturating_add(dot);
        }
    }
    acc
}

#[inline]
#[cfg(all(feature = "wasm", target_arch = "wasm32", target_feature = "simd128"))]
fn dot_i8_panel_nr8(a_row: &[i8], w_panel: &[i8], k_blocks4: usize) -> [i32; NR] {
    dot_i8_panel_nr8_simd128(a_row, w_panel, k_blocks4)
}

#[inline]
const fn quantize_f32_to_i8(val: f32) -> i8 {
    let clamped = val.clamp(-127.0, 127.0).round();
    #[expect(
        clippy::cast_possible_truncation,
        reason = "clamped and rounded f32 in [-127.0, 127.0] fits exactly in i8"
    )]
    #[expect(
        clippy::as_conversions,
        reason = "Rust std has no infallible f32-to-i8 conversion after clamping"
    )]
    {
        clamped as i8
    }
}

pub(crate) fn run_gemm_i8_rows(
    input_rows: &[f32],
    num_rows: usize,
    i8_scratch: &mut [i8],
    out_buf: &mut [f32],
    spec: &GemmI8RunSpec<'_>,
) {
    let k_blocks4 = spec.packed.k_blocks4;
    let k_len = k_blocks4.saturating_mul(4);
    let panel_len = k_blocks4.saturating_mul(32);
    let out_stride = spec.out_c_pad;

    for row_idx in 0..num_rows {
        let in_off = row_idx.saturating_mul(spec.in_c_pad);
        let Some(src_row) = input_rows.get(in_off..in_off.saturating_add(k_len)) else {
            continue;
        };
        let mut max_abs = 0.0_f32;
        for &val in src_row {
            let abs_v = val.abs();
            if abs_v > max_abs {
                max_abs = abs_v;
            }
        }
        let act_q_scale = (max_abs * (1.0 / 127.0)).max(1e-8);
        let inv_q_scale = 1.0 / act_q_scale;
        if let Some(q_row) = i8_scratch.get_mut(..k_len) {
            for (dst, &src) in q_row.iter_mut().zip(src_row.iter()) {
                *dst = quantize_f32_to_i8(src * inv_q_scale);
            }
            for nb in 0..spec.packed.n_blocks {
                let panel_off = nb.saturating_mul(panel_len);
                let Some(w_panel) = spec
                    .packed
                    .weights
                    .get(panel_off..panel_off.saturating_add(panel_len))
                else {
                    continue;
                };
                let col_off = nb.saturating_mul(NR);
                let valid_cols = spec.out_channels.saturating_sub(col_off).min(NR);
                let dots = dot_i8_panel_nr8(q_row, w_panel, k_blocks4);
                let bias8 = read_bias8(spec.bias_pad, col_off);
                let scales8 = read_bias8(&spec.packed.scales_pad, col_off);
                let mut acc = [0.0_f32; NR];
                for (((dst_val, &dot_i32), &sc_val), &b_val) in acc
                    .iter_mut()
                    .zip(dots.iter())
                    .zip(scales8.iter())
                    .zip(bias8.iter())
                {
                    #[expect(
                        clippy::cast_precision_loss,
                        reason = "i32 dot accumulator dequantizes to f32 for inference epilogue"
                    )]
                    #[expect(
                        clippy::as_conversions,
                        reason = "Rust std has no infallible i32-to-f32 conversion"
                    )]
                    let dot_f = dot_i32 as f32;
                    *dst_val = dot_f * (act_q_scale * sc_val) + b_val;
                }
                let out_off = row_idx.saturating_mul(out_stride).saturating_add(col_off);
                let res_slice = spec.residual.and_then(|buf| buf.get(out_off..));
                if let Some(dst_slice) = out_buf.get_mut(out_off..) {
                    write_tile_8(dst_slice, res_slice, acc, spec.epilogue, valid_cols);
                }
            }
        }
    }
}
