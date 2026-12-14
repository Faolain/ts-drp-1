#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

use alloc::boxed::Box;
use alloc::vec;
use alloc::vec::Vec;
use miniz_oxide::deflate::core::{
    compress, create_comp_flags_from_zip_params, CompressionStrategy, CompressorOxide, TDEFLFlush,
    TDEFLStatus,
};
use miniz_oxide::inflate::core::{decompress, inflate_flags, DecompressorOxide};
use miniz_oxide::inflate::TINFLStatus;

/// Deterministic RFC 1951 compression level used across all runtimes.
pub const DETERMINISTIC_DEFLATE_LEVEL: i32 = 6;

/// Inflate error codes shared across WASM FFI boundaries.
pub const INFLATE_ERR_INVALID_ARGS: i32 = -1;
pub const INFLATE_ERR_MAX_OUTPUT_EXCEEDED: i32 = -2;
pub const INFLATE_ERR_TRAILING_DATA: i32 = -3;
pub const INFLATE_ERR_INVALID_STREAM: i32 = -4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InflateError {
    MaxOutputExceeded,
    TrailingData,
    InvalidStream,
}

impl InflateError {
    #[inline]
    pub fn code(self) -> i32 {
        match self {
            InflateError::MaxOutputExceeded => INFLATE_ERR_MAX_OUTPUT_EXCEEDED,
            InflateError::TrailingData => INFLATE_ERR_TRAILING_DATA,
            InflateError::InvalidStream => INFLATE_ERR_INVALID_STREAM,
        }
    }
}

/// Reusable deterministic `miniz_oxide` compressor state (avoids ~180 KiB heap churn per call).
pub struct DeterministicDeflater {
    compressor: Box<CompressorOxide>,
}

impl DeterministicDeflater {
    pub fn new() -> Self {
        let flags = create_comp_flags_from_zip_params(
            DETERMINISTIC_DEFLATE_LEVEL,
            -15, // negative window_bits = raw RFC 1951 deflate (no zlib header/trailer)
            CompressionStrategy::Default as i32,
        );
        Self {
            compressor: Box::new(CompressorOxide::new(flags)),
        }
    }

    /// Deterministically compresses `input` as raw RFC 1951 deflate directly into `out`.
    /// Returns the number of compressed bytes written, or `None` if `out` is too small.
    pub fn deflate_raw_into(&mut self, input: &[u8], out: &mut [u8]) -> Option<usize> {
        if input.is_empty() {
            if out.len() < 2 {
                return None;
            }
            out[0] = 0x03;
            out[1] = 0x00;
            return Some(2);
        }

        self.compressor.reset();
        let mut in_pos = 0usize;
        let mut out_pos = 0usize;
        loop {
            let (status, in_consumed, out_written) = compress(
                &mut self.compressor,
                &input[in_pos..],
                &mut out[out_pos..],
                TDEFLFlush::Finish,
            );
            in_pos += in_consumed;
            out_pos += out_written;
            match status {
                TDEFLStatus::Done => return Some(out_pos),
                TDEFLStatus::Okay => {
                    if out_pos >= out.len() || (in_consumed == 0 && out_written == 0) {
                        return None;
                    }
                }
                _ => return None,
            }
        }
    }

    /// Deterministically compresses `input` as raw RFC 1951 deflate into a freshly allocated `Vec<u8>`.
    pub fn deflate_raw_to_vec(&mut self, input: &[u8]) -> Vec<u8> {
        if input.is_empty() {
            return vec![0x03, 0x00];
        }
        let stored_max = input
            .len()
            .saturating_add((input.len() / 65_535).saturating_add(1).saturating_mul(5))
            .saturating_add(64);
        let mut out = vec![0u8; stored_max];
        if let Some(written) = self.deflate_raw_into(input, &mut out) {
            out.truncate(written);
            return out;
        }
        // Fallback grow if a tiny input needs a few extra bytes beyond the initial estimate.
        let mut cap = stored_max.saturating_mul(2).max(256);
        loop {
            out.resize(cap, 0);
            if let Some(written) = self.deflate_raw_into(input, &mut out) {
                out.truncate(written);
                return out;
            }
            cap = cap.saturating_mul(2);
        }
    }
}

impl Default for DeterministicDeflater {
    fn default() -> Self {
        Self::new()
    }
}

/// Strictly bounded RFC 1951 raw-deflate decompressor:
/// - Enforces `max_out` BEFORE allocating or writing beyond `max_out` (zip-bomb safe).
/// - Rejects any trailing bytes (including concatenated multi-member streams) while
///   allowing ignored RFC 1951 alignment padding bits in the final byte.
/// - Rejects truncated streams and invalid/reserved Huffman symbols.
pub fn inflate_raw_bounded_to_vec(
    input: &[u8],
    max_out: usize,
) -> Result<Vec<u8>, InflateError> {
    if input.is_empty() {
        return Err(InflateError::InvalidStream);
    }

    let mut decomp = Box::new(DecompressorOxide::new());
    let initial_cap = if max_out == 0 {
        0
    } else {
        let hint = input.len().saturating_mul(2).max(256);
        hint.min(max_out)
    };
    let mut out = vec![0u8; initial_cap];
    let mut in_pos = 0usize;
    let mut out_pos = 0usize;
    let flags = inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF;

    loop {
        let (status, in_consumed, out_written) = decompress(
            &mut decomp,
            &input[in_pos..],
            &mut out[..],
            out_pos,
            flags,
        );
        in_pos += in_consumed;
        out_pos += out_written;

        match status {
            TINFLStatus::Done => {
                if in_pos != input.len() {
                    return Err(InflateError::TrailingData);
                }
                out.truncate(out_pos);
                return Ok(out);
            }
            TINFLStatus::HasMoreOutput => {
                if out.len() >= max_out {
                    return Err(InflateError::MaxOutputExceeded);
                }
                let next_len = out.len().max(256).saturating_mul(2).min(max_out);
                out.resize(next_len, 0);
            }
            TINFLStatus::NeedsMoreInput
            | TINFLStatus::FailedCannotMakeProgress
            | TINFLStatus::Failed
            | TINFLStatus::BadParam
            | TINFLStatus::Adler32Mismatch => {
                return Err(InflateError::InvalidStream);
            }
        }
    }
}

/// Strictly bounded RFC 1951 raw-deflate decompressor writing directly into a caller-provided
/// `out` slice of length `max_out`. Never allocates output buffers on the heap.
pub fn inflate_raw_bounded_into(
    input: &[u8],
    out: &mut [u8],
) -> Result<usize, InflateError> {
    if input.is_empty() {
        return Err(InflateError::InvalidStream);
    }

    let mut decomp = Box::new(DecompressorOxide::new());
    let flags = inflate_flags::TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF;
    let (status, in_consumed, out_written) = decompress(&mut decomp, input, out, 0, flags);

    match status {
        TINFLStatus::Done => {
            if in_consumed != input.len() {
                return Err(InflateError::TrailingData);
            }
            Ok(out_written)
        }
        TINFLStatus::HasMoreOutput => Err(InflateError::MaxOutputExceeded),
        TINFLStatus::NeedsMoreInput
        | TINFLStatus::FailedCannotMakeProgress
        | TINFLStatus::Failed
        | TINFLStatus::BadParam
        | TINFLStatus::Adler32Mismatch => Err(InflateError::InvalidStream),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_determinism() {
        let mut def = DeterministicDeflater::new();
        let samples: [&[u8]; 4] = [
            b"",
            b"a",
            b"hello columnar archive! hello columnar archive! hello columnar archive!",
            &[0x41u8; 70_000],
        ];
        for sample in samples {
            let c1 = def.deflate_raw_to_vec(sample);
            let c2 = def.deflate_raw_to_vec(sample);
            assert_eq!(c1, c2);
            let restored = inflate_raw_bounded_to_vec(&c1, sample.len()).unwrap();
            assert_eq!(restored, sample);
            if !sample.is_empty() {
                assert_eq!(
                    inflate_raw_bounded_to_vec(&c1, sample.len() - 1),
                    Err(InflateError::MaxOutputExceeded)
                );
            }
        }
    }

    #[test]
    fn rejects_zip_bomb_trailing_truncated_and_reserved_symbols() {
        let mut def = DeterministicDeflater::new();
        // 4 MiB zeros zip-bomb rejected under 4 KiB cap
        let bomb = vec![0u8; 4 * 1024 * 1024];
        let compressed = def.deflate_raw_to_vec(&bomb);
        assert!(compressed.len() < 8192);
        assert_eq!(
            inflate_raw_bounded_to_vec(&compressed, 4096),
            Err(InflateError::MaxOutputExceeded)
        );

        // Trailing garbage byte rejected
        let valid = def.deflate_raw_to_vec(b"payload");
        let mut trailing = valid.clone();
        trailing.push(0xab);
        assert_eq!(
            inflate_raw_bounded_to_vec(&trailing, 1024),
            Err(InflateError::TrailingData)
        );

        // Multi-member stream rejected
        let mut multi = valid.clone();
        multi.extend_from_slice(&valid);
        assert_eq!(
            inflate_raw_bounded_to_vec(&multi, 1024),
            Err(InflateError::TrailingData)
        );

        // Truncated stream rejected
        assert_eq!(
            inflate_raw_bounded_to_vec(&valid[..valid.len() - 1], 1024),
            Err(InflateError::InvalidStream)
        );

        // Non-zero alignment padding bits in final byte accepted (empty fixed block = 0x03, 0xfc)
        assert_eq!(inflate_raw_bounded_to_vec(&[0x03, 0xfc], 16), Ok(vec![]));
        assert_eq!(inflate_raw_bounded_to_vec(&[0x03, 0xfc], 0), Ok(vec![]));

        // Empty non-final fixed block followed by final stored block
        let two_block = [0x02, 0x04, 1, 0, 0xfe, 0xff, 65];
        assert_eq!(inflate_raw_bounded_to_vec(&two_block, 1), Ok(vec![65]));
        let mut two_block_trailing = two_block.to_vec();
        two_block_trailing.push(0);
        assert_eq!(
            inflate_raw_bounded_to_vec(&two_block_trailing, 1),
            Err(InflateError::TrailingData)
        );

        // Reserved fixed literal/length 286 and reserved distances 30 and 31 rejected
        assert_eq!(
            inflate_raw_bounded_to_vec(&[0x1b, 3, 0], 1),
            Err(InflateError::InvalidStream)
        );
        for second in [0x3eu8, 0x7eu8] {
            assert_eq!(
                inflate_raw_bounded_to_vec(&[3, second, 0], 1),
                Err(InflateError::InvalidStream)
            );
        }
    }
}
