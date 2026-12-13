#![no_std]

extern crate alloc;

use alloc::alloc::{alloc, dealloc, Layout};
use core::slice;
use ed25519_zebra::{batch, Signature, VerificationKeyBytes};
use rand_chacha::{rand_core::SeedableRng, ChaCha12Rng};

#[global_allocator]
static ALLOCATOR: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic_handler(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Hard ceiling on signatures verified in a single coarse WASM batch call.
const MAX_BATCH_COUNT: usize = 4096;
/// Hard ceiling on single buffer allocation or total message bytes per call (16 MiB).
const MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;
/// Entry struct layout: signature (64 B) + public_key (32 B) + msg_ptr (u32 LE) + msg_len (u32 LE).
const ENTRY_SIZE: usize = 104;
/// Seed size for ChaCha12Rng (32 bytes supplied by host WebCrypto CSPRNG).
const SEED_SIZE: usize = 32;
/// Fixed buffer alignment for host-allocated transfer slabs.
const BUF_ALIGN: usize = 8;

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

/// Verifies a batch of `count` Ed25519 signatures using audited `ed25519_zebra::batch::Verifier`.
///
/// Returns:
/// - `1` if the entire batch verified cleanly under ZIP-215 cofactored batch verification;
/// - `0` if verification failed (invalid signature, off-curve point, or non-canonical scalar);
/// - `-1` if any pointer, count, length, or region overlap check failed.
#[no_mangle]
pub extern "C" fn verify_ed25519_batch(entries_ptr: usize, count: usize, seed_ptr: usize) -> i32 {
    if count == 0 || count > MAX_BATCH_COUNT {
        return -1;
    }
    let mem_bytes = linear_memory_bytes();
    let Some(entries_len) = count.checked_mul(ENTRY_SIZE) else {
        return -1;
    };
    let Some((entries_start, entries_end)) = checked_range(entries_ptr, entries_len, mem_bytes) else {
        return -1;
    };
    let Some((seed_start, seed_end)) = checked_range(seed_ptr, SEED_SIZE, mem_bytes) else {
        return -1;
    };
    if ranges_overlap(entries_start, entries_end, seed_start, seed_end) {
        return -1;
    }

    // SAFETY: verified non-null, non-overlapping, and strictly within linear memory bounds.
    let entries = unsafe { slice::from_raw_parts(entries_start as *const u8, entries_len) };
    let seed_slice = unsafe { slice::from_raw_parts(seed_start as *const u8, SEED_SIZE) };
    let Ok(seed32): Result<[u8; 32], _> = seed_slice.try_into() else {
        return -1;
    };

    // Validate all message pointers & lengths before queuing into the batch verifier.
    let mut total_msg_bytes: usize = 0;
    for i in 0..count {
        let base = i * ENTRY_SIZE;
        let msg_ptr = u32::from_le_bytes([
            entries[base + 96],
            entries[base + 97],
            entries[base + 98],
            entries[base + 99],
        ]) as usize;
        let msg_len = u32::from_le_bytes([
            entries[base + 100],
            entries[base + 101],
            entries[base + 102],
            entries[base + 103],
        ]) as usize;
        let Some(next_total) = total_msg_bytes.checked_add(msg_len) else {
            return -1;
        };
        if next_total > MAX_BUFFER_BYTES {
            return -1;
        }
        total_msg_bytes = next_total;
        if msg_len == 0 {
            if msg_ptr > mem_bytes {
                return -1;
            }
            continue;
        }
        let Some((msg_start, msg_end)) = checked_range(msg_ptr, msg_len, mem_bytes) else {
            return -1;
        };
        if ranges_overlap(msg_start, msg_end, entries_start, entries_end)
            || ranges_overlap(msg_start, msg_end, seed_start, seed_end)
        {
            return -1;
        }
    }

    let mut verifier = batch::Verifier::new();
    for i in 0..count {
        let base = i * ENTRY_SIZE;
        let Ok(sig_bytes): Result<[u8; 64], _> = entries[base..base + 64].try_into() else {
            return -1;
        };
        let Ok(vk_bytes): Result<[u8; 32], _> = entries[base + 64..base + 96].try_into() else {
            return -1;
        };
        let msg_ptr = u32::from_le_bytes([
            entries[base + 96],
            entries[base + 97],
            entries[base + 98],
            entries[base + 99],
        ]) as usize;
        let msg_len = u32::from_le_bytes([
            entries[base + 100],
            entries[base + 101],
            entries[base + 102],
            entries[base + 103],
        ]) as usize;
        let msg: &[u8] = if msg_len == 0 {
            &[]
        } else {
            // SAFETY: pre-validated above as non-null, in-bounds, and disjoint from entries & seed.
            unsafe { slice::from_raw_parts(msg_ptr as *const u8, msg_len) }
        };
        let vk = VerificationKeyBytes::from(vk_bytes);
        let sig = Signature::from(sig_bytes);
        verifier.queue((vk, sig, msg));
    }

    let rng = ChaCha12Rng::from_seed(seed32);
    match verifier.verify(rng) {
        Ok(()) => 1,
        Err(_) => 0,
    }
}
