#![no_std]

extern crate alloc;

mod columnar_pack;
mod sha256;

use alloc::vec::Vec;
use core::slice;
use ts_drp_rfc1951::{
    inflate_raw_bounded_to_vec, DeterministicDeflater, INFLATE_ERR_INVALID_ARGS,
};

use crate::columnar_pack::{
    pack_columnar_segment, PackSegmentMeta, RecordInput, MAX_WASM_PACK_RECORDS,
    PACK_ERR_FALLBACK_TO_TS, PACK_ERR_INVALID_ARGS,
};
use crate::sha256::hash_vertex_preimage32;

#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic_handler(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Hard ceiling on linear memory: 512 pages = 32 MiB.
const MAX_LINEAR_MEMORY_BYTES: usize = 512 * 65536;
/// Hard ceiling on scratch slab growth: 24 MiB (leaves headroom for dlmalloc & compressor state).
const MAX_SCRATCH_BYTES: usize = 24 * 1024 * 1024;
/// Hard ceiling on bounded inflate input/output via WASM.
const MAX_INFLATE_BYTES: usize = 16 * 1024 * 1024;

static mut SCRATCH: Vec<u8> = Vec::new();
static mut DEFLATER: Option<DeterministicDeflater> = None;
static mut LAST_INFLATE_RESULT: Vec<u8> = Vec::new();
static mut LAST_UNCOMPRESSED_BODY_LEN: i32 = 0;

#[inline]
fn linear_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0).saturating_mul(65536)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        usize::MAX
    }
}

#[inline]
fn ranges_overlap(a_start: usize, a_end: usize, b_start: usize, b_end: usize) -> bool {
    a_start < b_end && b_start < a_end
}

#[inline]
fn checked_range(ptr: usize, len: usize, mem_bytes: usize) -> Option<(usize, usize)> {
    if len == 0 {
        return if ptr <= mem_bytes { Some((ptr, ptr)) } else { None };
    }
    if ptr == 0 {
        return None;
    }
    let end = ptr.checked_add(len)?;
    if end > mem_bytes {
        return None;
    }
    Some((ptr, end))
}

#[inline]
fn get_deflater() -> &'static mut DeterministicDeflater {
    // SAFETY: WASM execution is single-threaded.
    unsafe {
        let slot = &mut *core::ptr::addr_of_mut!(DEFLATER);
        slot.get_or_insert_with(DeterministicDeflater::new)
    }
}

/// Ensures at least `needed_bytes` are available in the `dlmalloc`-owned scratch buffer
/// without exceeding `max_allowed_bytes` or `MAX_SCRATCH_BYTES`.
/// Returns an 8-byte-aligned scratch base pointer (> 0) on success, or `0` if bounds are exceeded.
#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn ensureScratchBytes(needed_bytes: i32, max_allowed_bytes: i32) -> usize {
    if needed_bytes < 0 || max_allowed_bytes < 0 || needed_bytes > max_allowed_bytes {
        return 0;
    }
    let needed = needed_bytes as usize;
    let max_allowed = (max_allowed_bytes as usize).min(MAX_SCRATCH_BYTES);
    if needed > max_allowed {
        return 0;
    }
    let alloc_len = needed.max(64).saturating_add(64);
    if alloc_len > MAX_LINEAR_MEMORY_BYTES {
        return 0;
    }
    // SAFETY: WASM execution is single-threaded; SCRATCH is owned by dlmalloc so it never
    // collides with compressor or columnar_pack heap allocations.
    unsafe {
        let scratch = &mut *core::ptr::addr_of_mut!(SCRATCH);
        if scratch.len() < alloc_len {
            if scratch.try_reserve_exact(alloc_len - scratch.len()).is_err() {
                return 0;
            }
            scratch.resize(alloc_len, 0);
        }
        let raw_ptr = scratch.as_mut_ptr() as usize;
        // Align to 64-byte boundary within the allocated buffer.
        (raw_ptr + 63) & !63usize
    }
}

#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn getScratchBase() -> usize {
    ensureScratchBytes(64, MAX_SCRATCH_BYTES as i32)
}

#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn getLastUncompressedBodyLen() -> i32 {
    // SAFETY: WASM execution is single-threaded.
    unsafe { *core::ptr::addr_of!(LAST_UNCOMPRESSED_BODY_LEN) }
}

/// Computes audited FIPS 180-4 SHA-256(`VERTEX_DOMAIN_PREFIX || u64be(preimage_len) || preimage`)
/// into 32 bytes at `out32_ptr`.
#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn hashVertexPreimage32(preimage_ptr: usize, preimage_len: i32, out32_ptr: usize) {
    if preimage_len < 0 {
        return;
    }
    let len = preimage_len as usize;
    let mem_bytes = linear_memory_bytes();
    let Some((in_start, in_end)) = checked_range(preimage_ptr, len, mem_bytes) else {
        return;
    };
    let Some((out_start, out_end)) = checked_range(out32_ptr, 32, mem_bytes) else {
        return;
    };
    if ranges_overlap(in_start, in_end, out_start, out_end) {
        return;
    }
    let preimage: &[u8] = if len == 0 {
        &[]
    } else {
        // SAFETY: verified non-null, in-bounds, and disjoint from output.
        unsafe { slice::from_raw_parts(in_start as *const u8, len) }
    };
    let digest = hash_vertex_preimage32(preimage);
    // SAFETY: verified non-null, 32 bytes in-bounds, and disjoint from input.
    let out = unsafe { slice::from_raw_parts_mut(out_start as *mut u8, 32) };
    out.copy_from_slice(&digest);
}

/// Coarse single-call deterministic RFC 1951 deflate-raw powered by audited `miniz_oxide`.
/// Returns compressed byte length (>= 0) or negative on invalid arguments / buffer overflow.
#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn deflateRawFixedWasm(
    in_ptr: usize,
    in_len: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    if in_len < 0 || out_cap < 2 {
        return -1;
    }
    let in_len_u = in_len as usize;
    let out_cap_u = out_cap as usize;
    let mem_bytes = linear_memory_bytes();
    let Some((in_start, in_end)) = checked_range(in_ptr, in_len_u, mem_bytes) else {
        return -1;
    };
    let Some((out_start, out_end)) = checked_range(out_ptr, out_cap_u, mem_bytes) else {
        return -1;
    };
    if ranges_overlap(in_start, in_end, out_start, out_end) {
        return -1;
    }
    let input: &[u8] = if in_len_u == 0 {
        &[]
    } else {
        // SAFETY: verified non-null, in-bounds, and disjoint from output.
        unsafe { slice::from_raw_parts(in_start as *const u8, in_len_u) }
    };
    // SAFETY: verified non-null, in-bounds, and disjoint from input.
    let out = unsafe { slice::from_raw_parts_mut(out_start as *mut u8, out_cap_u) };
    let deflater = get_deflater();
    match deflater.deflate_raw_into(input, out) {
        Some(written) if written <= i32::MAX as usize => written as i32,
        _ => -1,
    }
}

/// Strictly bounded RFC 1951 raw-deflate decompressor powered by audited `miniz_oxide`.
/// Stores output in `LAST_INFLATE_RESULT` (read via `getLastInflateResultPtr()`).
/// Returns decompressed byte length (>= 0) or negative `INFLATE_ERR_*` status code.
#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn inflateRawBoundedWasm(in_ptr: usize, in_len: i32, max_out: i32) -> i32 {
    if in_len <= 0 || max_out < 0 {
        return INFLATE_ERR_INVALID_ARGS;
    }
    let in_len_u = in_len as usize;
    let max_out_u = max_out as usize;
    if in_len_u > MAX_INFLATE_BYTES || max_out_u > MAX_INFLATE_BYTES {
        return INFLATE_ERR_INVALID_ARGS;
    }
    let mem_bytes = linear_memory_bytes();
    let Some((in_start, _in_end)) = checked_range(in_ptr, in_len_u, mem_bytes) else {
        return INFLATE_ERR_INVALID_ARGS;
    };
    // SAFETY: verified non-null and strictly in-bounds of linear memory.
    let input = unsafe { slice::from_raw_parts(in_start as *const u8, in_len_u) };
    match inflate_raw_bounded_to_vec(input, max_out_u) {
        Ok(decompressed) => {
            let len = decompressed.len();
            if len > i32::MAX as usize {
                return INFLATE_ERR_INVALID_ARGS;
            }
            // SAFETY: WASM execution is single-threaded.
            unsafe {
                *core::ptr::addr_of_mut!(LAST_INFLATE_RESULT) = decompressed;
            }
            len as i32
        }
        Err(err) => err.code(),
    }
}

#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn getLastInflateResultPtr() -> usize {
    // SAFETY: WASM execution is single-threaded.
    unsafe {
        let res = &*core::ptr::addr_of!(LAST_INFLATE_RESULT);
        res.as_ptr() as usize
    }
}

#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn clearLastInflateResult() {
    // SAFETY: WASM execution is single-threaded.
    unsafe {
        let res = &mut *core::ptr::addr_of_mut!(LAST_INFLATE_RESULT);
        res.clear();
        if res.capacity() > 256 * 1024 {
            res.shrink_to(0);
        }
    }
}

/// Coarse single-call columnar archive segment packer (`drp-columnar-v1`) + audited `sha2`
/// digest authentication + deterministic `miniz_oxide` deflate-raw.
#[no_mangle]
#[allow(non_snake_case)]
pub extern "C" fn packColumnarSegmentWasm(
    meta_ptr: usize,
    rec_table_ptr: usize,
    body_scratch_ptr: usize,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    if out_cap <= 0 {
        return PACK_ERR_INVALID_ARGS;
    }
    let out_cap_u = out_cap as usize;
    let mem_bytes = linear_memory_bytes();

    let Some((meta_start, meta_end)) = checked_range(meta_ptr, 48, mem_bytes) else {
        return PACK_ERR_INVALID_ARGS;
    };
    // SAFETY: verified 48 bytes in-bounds.
    let meta_bytes = unsafe { slice::from_raw_parts(meta_start as *const u8, 48) };

    let count_i32 = i32::from_le_bytes([meta_bytes[0], meta_bytes[1], meta_bytes[2], meta_bytes[3]]);
    let max_decomp_i32 =
        i32::from_le_bytes([meta_bytes[4], meta_bytes[5], meta_bytes[6], meta_bytes[7]]);
    let start_ordinal = i64::from_le_bytes([
        meta_bytes[8],
        meta_bytes[9],
        meta_bytes[10],
        meta_bytes[11],
        meta_bytes[12],
        meta_bytes[13],
        meta_bytes[14],
        meta_bytes[15],
    ]);
    let epoch = i64::from_le_bytes([
        meta_bytes[16],
        meta_bytes[17],
        meta_bytes[18],
        meta_bytes[19],
        meta_bytes[20],
        meta_bytes[21],
        meta_bytes[22],
        meta_bytes[23],
    ]);
    let object_id_ptr =
        u32::from_le_bytes([meta_bytes[24], meta_bytes[25], meta_bytes[26], meta_bytes[27]])
            as usize;
    let object_id_len_i32 =
        i32::from_le_bytes([meta_bytes[28], meta_bytes[29], meta_bytes[30], meta_bytes[31]]);
    let enc_epoch_ptr =
        u32::from_le_bytes([meta_bytes[32], meta_bytes[33], meta_bytes[34], meta_bytes[35]])
            as usize;
    let enc_epoch_len_i32 =
        i32::from_le_bytes([meta_bytes[36], meta_bytes[37], meta_bytes[38], meta_bytes[39]]);
    let enc_object_id_ptr =
        u32::from_le_bytes([meta_bytes[40], meta_bytes[41], meta_bytes[42], meta_bytes[43]])
            as usize;
    let enc_object_id_len_i32 =
        i32::from_le_bytes([meta_bytes[44], meta_bytes[45], meta_bytes[46], meta_bytes[47]]);

    if count_i32 < 1
        || (count_i32 as usize) > MAX_WASM_PACK_RECORDS
        || max_decomp_i32 < 1
        || object_id_len_i32 < 1
        || enc_epoch_len_i32 < 1
        || enc_object_id_len_i32 < 1
    {
        return PACK_ERR_FALLBACK_TO_TS;
    }

    let count = count_i32 as usize;
    let max_decomp = max_decomp_i32 as usize;
    let object_id_len = object_id_len_i32 as usize;
    let enc_epoch_len = enc_epoch_len_i32 as usize;
    let enc_object_id_len = enc_object_id_len_i32 as usize;

    let Some(rec_table_len) = count.checked_mul(40) else {
        return PACK_ERR_INVALID_ARGS;
    };
    let Some((rec_start, rec_end)) = checked_range(rec_table_ptr, rec_table_len, mem_bytes) else {
        return PACK_ERR_INVALID_ARGS;
    };
    let Some((body_start, body_end)) = checked_range(body_scratch_ptr, max_decomp, mem_bytes)
    else {
        return PACK_ERR_INVALID_ARGS;
    };
    let Some((out_start, out_end)) = checked_range(out_ptr, out_cap_u, mem_bytes) else {
        return PACK_ERR_INVALID_ARGS;
    };
    let Some((obj_start, obj_end)) = checked_range(object_id_ptr, object_id_len, mem_bytes) else {
        return PACK_ERR_INVALID_ARGS;
    };
    let Some((ep_start, ep_end)) = checked_range(enc_epoch_ptr, enc_epoch_len, mem_bytes) else {
        return PACK_ERR_INVALID_ARGS;
    };
    let Some((eobj_start, eobj_end)) =
        checked_range(enc_object_id_ptr, enc_object_id_len, mem_bytes)
    else {
        return PACK_ERR_INVALID_ARGS;
    };

    // Ensure mutable output buffers (`body_scratch`, `out`) are strictly disjoint from each other
    // and from all input metadata/tables.
    if ranges_overlap(body_start, body_end, out_start, out_end) {
        return PACK_ERR_INVALID_ARGS;
    }
    for (r_s, r_e) in [
        (meta_start, meta_end),
        (rec_start, rec_end),
        (obj_start, obj_end),
        (ep_start, ep_end),
        (eobj_start, eobj_end),
    ] {
        if ranges_overlap(body_start, body_end, r_s, r_e)
            || ranges_overlap(out_start, out_end, r_s, r_e)
        {
            return PACK_ERR_INVALID_ARGS;
        }
    }

    // SAFETY: all input slices verified non-null, in-bounds, and disjoint from mutable outputs.
    let object_id = unsafe { slice::from_raw_parts(obj_start as *const u8, object_id_len) };
    let enc_epoch = unsafe { slice::from_raw_parts(ep_start as *const u8, enc_epoch_len) };
    let enc_object_id = unsafe { slice::from_raw_parts(eobj_start as *const u8, enc_object_id_len) };
    let rec_table = unsafe { slice::from_raw_parts(rec_start as *const u8, rec_table_len) };

    let mut records = Vec::with_capacity(count);
    for i in 0..count {
        let row = &rec_table[i * 40..(i + 1) * 40];
        let pre_ptr = u32::from_le_bytes([row[0], row[1], row[2], row[3]]) as usize;
        let pre_len_i32 = i32::from_le_bytes([row[4], row[5], row[6], row[7]]);
        if pre_len_i32 <= 0 {
            return PACK_ERR_FALLBACK_TO_TS;
        }
        let pre_len = pre_len_i32 as usize;
        let Some((p_start, p_end)) = checked_range(pre_ptr, pre_len, mem_bytes) else {
            return PACK_ERR_INVALID_ARGS;
        };
        if ranges_overlap(p_start, p_end, body_start, body_end)
            || ranges_overlap(p_start, p_end, out_start, out_end)
        {
            return PACK_ERR_INVALID_ARGS;
        }
        let mut expected_digest = [0u8; 32];
        expected_digest.copy_from_slice(&row[8..40]);
        // SAFETY: verified non-null, in-bounds, and disjoint from mutable outputs.
        let preimage = unsafe { slice::from_raw_parts(p_start as *const u8, pre_len) };
        records.push(RecordInput {
            preimage,
            expected_digest,
        });
    }

    // SAFETY: verified non-null, in-bounds, and mutually disjoint from all inputs and each other.
    let body_scratch = unsafe { slice::from_raw_parts_mut(body_start as *mut u8, max_decomp) };
    let out = unsafe { slice::from_raw_parts_mut(out_start as *mut u8, out_cap_u) };

    let meta = PackSegmentMeta {
        max_decompressed_bytes: max_decomp,
        start_ordinal,
        epoch,
        object_id,
        enc_epoch,
        enc_object_id,
    };
    let deflater = get_deflater();

    match pack_columnar_segment(&meta, &records, body_scratch, out, deflater) {
        Ok((framed_len, uncompressed_len)) => {
            if framed_len > i32::MAX as usize || uncompressed_len > i32::MAX as usize {
                return PACK_ERR_INVALID_ARGS;
            }
            // SAFETY: WASM execution is single-threaded.
            unsafe {
                *core::ptr::addr_of_mut!(LAST_UNCOMPRESSED_BODY_LEN) = uncompressed_len as i32;
            }
            framed_len as i32
        }
        Err(code) => code,
    }
}
