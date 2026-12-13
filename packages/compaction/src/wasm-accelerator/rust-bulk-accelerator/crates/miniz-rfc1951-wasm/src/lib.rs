#![no_std]

extern crate alloc;

use alloc::alloc::{alloc, dealloc, Layout};
use alloc::vec::Vec;
use core::slice;
use ts_drp_rfc1951::{
    inflate_raw_bounded_to_vec, DeterministicDeflater, INFLATE_ERR_INVALID_ARGS,
};

#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic_handler(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Hard ceiling on a single buffer allocation (16 MiB).
const MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const BUF_ALIGN: usize = 8;

static mut DEFLATER: Option<DeterministicDeflater> = None;
static mut LAST_RESULT: Vec<u8> = Vec::new();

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

#[no_mangle]
pub extern "C" fn alloc_buf(len: usize) -> *mut u8 {
    if len == 0 || len > MAX_BUFFER_BYTES {
        return core::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, BUF_ALIGN) else {
        return core::ptr::null_mut();
    };
    // SAFETY: layout has non-zero size and power-of-two alignment.
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn free_buf(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 || len > MAX_BUFFER_BYTES || ((ptr as usize) & (BUF_ALIGN - 1)) != 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, BUF_ALIGN) {
        // SAFETY: caller passes a pointer and length previously returned by `alloc_buf`.
        unsafe { dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn last_result_ptr() -> usize {
    // SAFETY: WASM execution is single-threaded.
    unsafe {
        let res = &*core::ptr::addr_of!(LAST_RESULT);
        res.as_ptr() as usize
    }
}

#[no_mangle]
pub extern "C" fn clear_last_result() {
    // SAFETY: WASM execution is single-threaded.
    unsafe {
        let res = &mut *core::ptr::addr_of_mut!(LAST_RESULT);
        res.clear();
        if res.capacity() > 256 * 1024 {
            res.shrink_to(0);
        }
    }
}

/// Deterministically compresses `in_ptr[0..in_len)` with RFC 1951 raw-deflate (`miniz_oxide`).
/// Stores output in `LAST_RESULT` (read via `last_result_ptr()`), returning output length >= 0 or < 0 on error.
#[no_mangle]
pub extern "C" fn deflate_raw_wasm(in_ptr: usize, in_len: usize) -> i32 {
    if in_len > MAX_BUFFER_BYTES {
        return -1;
    }
    let mem_bytes = linear_memory_bytes();
    let Some((start, _end)) = checked_range(in_ptr, in_len, mem_bytes) else {
        return -1;
    };
    let input: &[u8] = if in_len == 0 {
        &[]
    } else {
        // SAFETY: verified non-null and strictly in-bounds of linear memory.
        unsafe { slice::from_raw_parts(start as *const u8, in_len) }
    };

    // SAFETY: WASM execution is single-threaded; deflater is lazily initialized once.
    let deflater = unsafe {
        let slot = &mut *core::ptr::addr_of_mut!(DEFLATER);
        slot.get_or_insert_with(DeterministicDeflater::new)
    };
    let compressed = deflater.deflate_raw_to_vec(input);
    let len = compressed.len();
    if len > i32::MAX as usize {
        return -1;
    }
    // SAFETY: WASM execution is single-threaded.
    unsafe {
        *core::ptr::addr_of_mut!(LAST_RESULT) = compressed;
    }
    len as i32
}

/// Strictly bounded RFC 1951 raw-deflate decompressor (`miniz_oxide`).
/// Enforces `max_out` before over-allocation and rejects trailing bytes & invalid streams.
/// Stores output in `LAST_RESULT` (read via `last_result_ptr()`), returning output length >= 0
/// or a negative `INFLATE_ERR_*` code.
#[no_mangle]
pub extern "C" fn inflate_raw_bounded_wasm(in_ptr: usize, in_len: usize, max_out: usize) -> i32 {
    if in_len == 0 || in_len > MAX_BUFFER_BYTES || max_out > MAX_BUFFER_BYTES {
        return INFLATE_ERR_INVALID_ARGS;
    }
    let mem_bytes = linear_memory_bytes();
    let Some((start, _end)) = checked_range(in_ptr, in_len, mem_bytes) else {
        return INFLATE_ERR_INVALID_ARGS;
    };
    // SAFETY: verified non-null and strictly in-bounds of linear memory.
    let input = unsafe { slice::from_raw_parts(start as *const u8, in_len) };

    match inflate_raw_bounded_to_vec(input, max_out) {
        Ok(decompressed) => {
            let len = decompressed.len();
            if len > i32::MAX as usize {
                return INFLATE_ERR_INVALID_ARGS;
            }
            // SAFETY: WASM execution is single-threaded.
            unsafe {
                *core::ptr::addr_of_mut!(LAST_RESULT) = decompressed;
            }
            len as i32
        }
        Err(err) => err.code(),
    }
}
