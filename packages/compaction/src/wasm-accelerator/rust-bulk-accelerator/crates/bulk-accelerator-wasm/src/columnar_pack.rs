#![forbid(unsafe_code)]

use alloc::vec;
use alloc::vec::Vec;
use ts_drp_rfc1951::DeterministicDeflater;

use crate::sha256::hash_vertex_preimage32;

pub const PACK_ERR_INVALID_ARGS: i32 = -1;
pub const PACK_ERR_FALLBACK_TO_TS: i32 = -2;
pub const PACK_ERR_DIGEST_MISMATCH: i32 = -3;
pub const PACK_ERR_MAX_DECOMP_EXCEEDED: i32 = -4;

pub const MAX_WASM_PACK_RECORDS: usize = 4096;
const MAX_DICT_ENTRIES: usize = 4096;
const HASH_CAP: usize = 8192; // power of 2, >= 2 * MAX_WASM_PACK_RECORDS
const HASH_MASK: usize = HASH_CAP - 1;
const MAX_TOTAL_DEPS: usize = 16384;

const MAX_SAFE_I64: i64 = 9_007_199_254_740_991;
const MIN_SAFE_I64: i64 = -9_007_199_254_740_991;
const MAX_CANONICAL_DEPTH: usize = 128;
const MAX_CANONICAL_ITEMS: usize = 1_000_000;

const FLAG_HAS_SETTLEMENT_SOURCE: u8 = 0x01;
const AUTHOR_TAG_HEX32: u8 = 0x01;
const AUTHOR_TAG_UTF8: u8 = 0x02;
const CODEC_DEFLATE_RAW: u8 = 0x01;

// Exact encoded keys in `drp-canonical-profile-1` order:
// 05 04 "kind" + 05 0a "drp-vertex" + 05 05 "epoch"
const HDR_KIND_AND_EPOCH_KEY: [u8; 25] = [
    0x05, 0x04, 0x6b, 0x69, 0x6e, 0x64, 0x05, 0x0a, 0x64, 0x72, 0x70, 0x2d, 0x76, 0x65, 0x72,
    0x74, 0x65, 0x78, 0x05, 0x05, 0x65, 0x70, 0x6f, 0x63, 0x68,
];
// 05 06 "anchor" + 05 40 (string len 64)
const KEY_ANCHOR_AND_STR64: [u8; 10] = [0x05, 0x06, 0x61, 0x6e, 0x63, 0x68, 0x6f, 0x72, 0x05, 0x40];
// 05 06 "author" + 05 (string tag)
const KEY_AUTHOR_AND_STR: [u8; 9] = [0x05, 0x06, 0x61, 0x75, 0x74, 0x68, 0x6f, 0x72, 0x05];
// 05 08 "objectId"
const KEY_OBJECT_ID: [u8; 10] = [0x05, 0x08, 0x6f, 0x62, 0x6a, 0x65, 0x63, 0x74, 0x49, 0x64];
// 05 09 "operation"
const KEY_OPERATION: [u8; 11] = [0x05, 0x09, 0x6f, 0x70, 0x65, 0x72, 0x61, 0x74, 0x69, 0x6f, 0x6e];
// 05 0b "logicalTime" + 03 (integer tag)
const KEY_LOGICAL_TIME_AND_INT: [u8; 14] = [
    0x05, 0x0b, 0x6c, 0x6f, 0x67, 0x69, 0x63, 0x61, 0x6c, 0x54, 0x69, 0x6d, 0x65, 0x03,
];
// 05 0c "dependencies" + 07 (array tag)
const KEY_DEPENDENCIES_AND_ARR: [u8; 15] = [
    0x05, 0x0c, 0x64, 0x65, 0x70, 0x65, 0x6e, 0x64, 0x65, 0x6e, 0x63, 0x69, 0x65, 0x73, 0x07,
];
// 05 0d "protocolMajor" + 03 06 (integer 3 -> zigzag(3)=6) + 05 0e "authorSequence" + 03 (integer tag)
const KEY_PROTO_MAJOR_AND_AUTHOR_SEQ_INT: [u8; 34] = [
    0x05, 0x0d, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x63, 0x6f, 0x6c, 0x4d, 0x61, 0x6a, 0x6f, 0x72,
    0x03, 0x06, 0x05, 0x0e, 0x61, 0x75, 0x74, 0x68, 0x6f, 0x72, 0x53, 0x65, 0x71, 0x75, 0x65,
    0x6e, 0x63, 0x65, 0x03,
];
// 05 10 "settlementSource"
const KEY_SETTLEMENT_SOURCE: [u8; 18] = [
    0x05, 0x10, 0x73, 0x65, 0x74, 0x74, 0x6c, 0x65, 0x6d, 0x65, 0x6e, 0x74, 0x53, 0x6f, 0x75,
    0x72, 0x63, 0x65,
];
// "drp-columnar-v1\0" (16 bytes)
const COLUMNAR_MAGIC: [u8; 16] = [
    0x64, 0x72, 0x70, 0x2d, 0x63, 0x6f, 0x6c, 0x75, 0x6d, 0x6e, 0x61, 0x72, 0x2d, 0x76, 0x31, 0x00,
];

pub struct RecordInput<'a> {
    pub preimage: &'a [u8],
    pub expected_digest: [u8; 32],
}

pub struct PackSegmentMeta<'a> {
    pub max_decompressed_bytes: usize,
    pub start_ordinal: i64,
    pub epoch: i64,
    pub object_id: &'a [u8],
    pub enc_epoch: &'a [u8],
    pub enc_object_id: &'a [u8],
}

/// Strict UTF-8 validation without BOM using `core::str::from_utf8`.
/// Returns UTF-16 code-unit count, or `None` if invalid UTF-8 or UTF-8 BOM is present.
#[inline]
fn validate_strict_utf8_no_bom(bytes: &[u8]) -> Option<usize> {
    if bytes.len() >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf {
        return None;
    }
    let s = core::str::from_utf8(bytes).ok()?;
    Some(s.encode_utf16().count())
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

fn parse_hex64_to_32(hex: &[u8]) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = hex_nibble(hex[i << 1])?;
        let lo = hex_nibble(hex[(i << 1) + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

#[inline]
fn hash32_key(key: &[u8; 32]) -> usize {
    let w0 = u32::from_le_bytes([key[0], key[1], key[2], key[3]]);
    let w1 = u32::from_le_bytes([key[4], key[5], key[6], key[7]]);
    let h = w0 ^ w1.wrapping_mul(2_654_435_761);
    ((h ^ (h >> 16)) as usize) & HASH_MASK
}

#[inline]
fn hash_bytes_key(bytes: &[u8]) -> usize {
    let mut h: u32 = 2_166_136_261;
    for &b in bytes {
        h ^= b as u32;
        h = h.wrapping_mul(16_777_619);
    }
    ((h ^ (h >> 16)) as usize) & HASH_MASK
}

struct CanonicalReader<'a> {
    buf: &'a [u8],
    pos: usize,
    items: usize,
}

impl<'a> CanonicalReader<'a> {
    #[inline]
    fn new(buf: &'a [u8], initial_items: usize) -> Self {
        Self {
            buf,
            pos: 0,
            items: initial_items,
        }
    }

    #[inline]
    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    #[inline]
    fn read_exact_match(&mut self, expected: &[u8]) -> bool {
        let Some(slice) = self.buf.get(self.pos..self.pos + expected.len()) else {
            return false;
        };
        if slice != expected {
            return false;
        }
        self.pos += expected.len();
        true
    }

    #[inline]
    fn read_slice(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        let slice = self.buf.get(self.pos..end)?;
        self.pos = end;
        Some(slice)
    }

    fn read_varuint(&mut self) -> Option<u64> {
        let mut result: u64 = 0;
        let mut shift: u32 = 0;
        for i in 0..8 {
            let b = *self.buf.get(self.pos)?;
            self.pos += 1;
            if i > 0 && b == 0 {
                return None; // non-minimal
            }
            if i == 7 && ((b & 0x80) != 0 || (b & 0x7f) > 0x0f) {
                return None; // > 53 bits
            }
            result |= ((b & 0x7f) as u64) << shift;
            if (b & 0x80) == 0 {
                if result > MAX_SAFE_I64 as u64 {
                    return None;
                }
                return Some(result);
            }
            shift += 7;
        }
        None
    }

    fn read_zigzag(&mut self) -> Option<i64> {
        let mut result: u64 = 0;
        let mut shift: u32 = 0;
        for i in 0..9 {
            let b = *self.buf.get(self.pos)?;
            self.pos += 1;
            if i > 0 && b == 0 {
                return None; // non-minimal
            }
            if i == 8 && ((b & 0x80) != 0 || (b & 0x7f) > 0x01) {
                return None;
            }
            result |= ((b & 0x7f) as u64) << shift;
            if (b & 0x80) == 0 {
                let signed = if (result & 1) == 0 {
                    (result >> 1) as i64
                } else {
                    -(((result + 1) >> 1) as i64)
                };
                if !(MIN_SAFE_I64..=MAX_SAFE_I64).contains(&signed) {
                    return None;
                }
                return Some(signed);
            }
            shift += 7;
        }
        None
    }

    fn validate_canonical_value(&mut self, depth: usize) -> bool {
        if depth > MAX_CANONICAL_DEPTH {
            return false;
        }
        self.items = self.items.saturating_add(1);
        if self.items > MAX_CANONICAL_ITEMS {
            return false;
        }
        let Some(&tag) = self.buf.get(self.pos) else {
            return false;
        };
        self.pos += 1;

        match tag {
            0x00 | 0x01 | 0x02 => true,
            0x03 => self.read_zigzag().is_some(),
            0x05 => {
                let Some(slen_u64) = self.read_varuint() else {
                    return false;
                };
                let Ok(slen) = usize::try_from(slen_u64) else {
                    return false;
                };
                let Some(sbytes) = self.read_slice(slen) else {
                    return false;
                };
                validate_strict_utf8_no_bom(sbytes).is_some()
            }
            0x06 => {
                let Some(blen_u64) = self.read_varuint() else {
                    return false;
                };
                let Ok(blen) = usize::try_from(blen_u64) else {
                    return false;
                };
                self.read_slice(blen).is_some()
            }
            0x07 => {
                let Some(alen_u64) = self.read_varuint() else {
                    return false;
                };
                let Ok(alen) = usize::try_from(alen_u64) else {
                    return false;
                };
                if alen > MAX_CANONICAL_ITEMS.saturating_sub(self.items) {
                    return false;
                }
                self.items += alen;
                for _ in 0..alen {
                    if !self.validate_canonical_value(depth + 1) {
                        return false;
                    }
                }
                true
            }
            0x08 => {
                let Some(olen_u64) = self.read_varuint() else {
                    return false;
                };
                let Ok(olen) = usize::try_from(olen_u64) else {
                    return false;
                };
                let Some(olen2) = olen.checked_mul(2) else {
                    return false;
                };
                if olen2 > MAX_CANONICAL_ITEMS.saturating_sub(self.items) {
                    return false;
                }
                self.items += olen2;
                let mut prev_key: Option<&[u8]> = None;
                for _ in 0..olen {
                    let key_start = self.pos;
                    if self.buf.get(self.pos).copied() != Some(0x05) {
                        return false;
                    }
                    self.items = self.items.saturating_add(1);
                    if self.items > MAX_CANONICAL_ITEMS || depth + 1 > MAX_CANONICAL_DEPTH {
                        return false;
                    }
                    self.pos += 1;
                    let Some(klen_u64) = self.read_varuint() else {
                        return false;
                    };
                    let Ok(klen) = usize::try_from(klen_u64) else {
                        return false;
                    };
                    let Some(kbytes) = self.read_slice(klen) else {
                        return false;
                    };
                    if validate_strict_utf8_no_bom(kbytes).is_none() {
                        return false;
                    }
                    let key_encoded = &self.buf[key_start..self.pos];
                    if let Some(prev) = prev_key {
                        if prev >= key_encoded {
                            return false;
                        }
                    }
                    prev_key = Some(key_encoded);
                    if !self.validate_canonical_value(depth + 1) {
                        return false;
                    }
                }
                true
            }
            // Exotic tags (0x04 Float64, 0x09..=0x0e Map/Set/TypedArray) fall back cleanly to pure-TS.
            _ => false,
        }
    }
}

struct SliceWriter<'a> {
    buf: &'a mut [u8],
    pos: usize,
    overflow: bool,
}

impl<'a> SliceWriter<'a> {
    #[inline]
    fn new(buf: &'a mut [u8]) -> Self {
        Self {
            buf,
            pos: 0,
            overflow: false,
        }
    }

    #[inline]
    fn write_u8(&mut self, v: u8) {
        if self.pos >= self.buf.len() {
            self.overflow = true;
            return;
        }
        self.buf[self.pos] = v;
        self.pos += 1;
    }

    #[inline]
    fn write_bytes(&mut self, src: &[u8]) {
        if src.len() > self.buf.len().saturating_sub(self.pos) {
            self.overflow = true;
            return;
        }
        if !src.is_empty() {
            self.buf[self.pos..self.pos + src.len()].copy_from_slice(src);
            self.pos += src.len();
        }
    }

    fn write_varuint64(&mut self, mut v: u64) {
        while v >= 0x80 {
            if self.pos >= self.buf.len() {
                self.overflow = true;
                return;
            }
            self.buf[self.pos] = ((v & 0x7f) as u8) | 0x80;
            self.pos += 1;
            v >>= 7;
        }
        if self.pos >= self.buf.len() {
            self.overflow = true;
            return;
        }
        self.buf[self.pos] = v as u8;
        self.pos += 1;
    }

    #[inline]
    fn write_zigzag64(&mut self, value: i64) {
        let u: u64 = if value >= 0 {
            (value as u64) << 1
        } else {
            (value.unsigned_abs() << 1) - 1
        };
        self.write_varuint64(u);
    }

    fn write_rle_u32(&mut self, arr: &[u32]) {
        let n = arr.len();
        let mut i = 0usize;
        while i < n && !self.overflow {
            let v = arr[i];
            let mut run = 1usize;
            while i + run < n && arr[i + run] == v {
                run += 1;
            }
            if run >= 2 {
                self.write_zigzag64(run as i64);
                self.write_varuint64(v as u64);
                i += run;
            } else {
                let start = i;
                i += 1;
                while i < n {
                    if i + 1 < n && arr[i] == arr[i + 1] {
                        break;
                    }
                    i += 1;
                }
                let lit_count = i - start;
                self.write_zigzag64(-(lit_count as i64));
                for &val in &arr[start..i] {
                    if self.overflow {
                        break;
                    }
                    self.write_varuint64(val as u64);
                }
            }
        }
    }

    fn write_rle_i64(&mut self, arr: &[i64]) {
        let n = arr.len();
        let mut i = 0usize;
        while i < n && !self.overflow {
            let v = arr[i];
            let mut run = 1usize;
            while i + run < n && arr[i + run] == v {
                run += 1;
            }
            if run >= 2 {
                self.write_zigzag64(run as i64);
                self.write_zigzag64(v);
                i += run;
            } else {
                let start = i;
                i += 1;
                while i < n {
                    if i + 1 < n && arr[i] == arr[i + 1] {
                        break;
                    }
                    i += 1;
                }
                let lit_count = i - start;
                self.write_zigzag64(-(lit_count as i64));
                for &val in &arr[start..i] {
                    if self.overflow {
                        break;
                    }
                    self.write_zigzag64(val);
                }
            }
        }
    }
}

enum AuthorEntry<'a> {
    Hex32([u8; 32]),
    Utf8(&'a [u8]),
}

/// Safe bounds-checked columnar archive segment packer (`drp-columnar-v1`) + audited `sha2`
/// vertex preimage digest authentication + deterministic `miniz_oxide` RFC 1951 deflate-raw.
///
/// Returns `(framed_len, uncompressed_body_len)` on success, or negative `PACK_ERR_*` code.
pub fn pack_columnar_segment<'a>(
    meta: &PackSegmentMeta<'a>,
    records: &[RecordInput<'a>],
    body_scratch: &mut [u8],
    out: &mut [u8],
    deflater: &mut DeterministicDeflater,
) -> Result<(usize, usize), i32> {
    let count = records.len();
    if count == 0
        || count > MAX_WASM_PACK_RECORDS
        || meta.max_decompressed_bytes == 0
        || meta.start_ordinal < 0
        || meta.epoch < 0
        || body_scratch.len() < meta.max_decompressed_bytes
    {
        return Err(PACK_ERR_FALLBACK_TO_TS);
    }

    let Some(obj_id_utf16) = validate_strict_utf8_no_bom(meta.object_id) else {
        return Err(PACK_ERR_FALLBACK_TO_TS);
    };
    if obj_id_utf16 == 0 || obj_id_utf16 > 1024 {
        return Err(PACK_ERR_FALLBACK_TO_TS);
    }

    let mut anchor_dict: Vec<[u8; 32]> = Vec::new();
    let mut anchor_ht = vec![-1i32; HASH_CAP];

    let mut author_dict: Vec<(&'a [u8], AuthorEntry<'a>)> = Vec::new();
    let mut author_ht = vec![-1i32; HASH_CAP];
    let mut last_author_seq: Vec<Option<i64>> = Vec::new();

    let mut ext_dep_dict: Vec<[u8; 32]> = Vec::new();
    let mut ext_dep_ht = vec![-1i32; HASH_CAP];

    let mut rec_digest_ht = vec![-1i32; HASH_CAP];

    let mut col_anchor_idx: Vec<u32> = Vec::with_capacity(count);
    let mut col_author_idx: Vec<u32> = Vec::with_capacity(count);
    let mut col_author_seq_delta: Vec<i64> = Vec::with_capacity(count);
    let mut col_logical_time_delta: Vec<i64> = Vec::with_capacity(count);
    let mut col_dep_count: Vec<u32> = Vec::with_capacity(count);
    let mut col_dep_refs: Vec<u32> = Vec::with_capacity(count);
    let mut col_ops: Vec<&'a [u8]> = Vec::with_capacity(count);
    let mut col_op_len: Vec<u32> = Vec::with_capacity(count);
    let mut col_settle_presence: Vec<u32> = Vec::with_capacity(count);
    let mut col_settles: Vec<&'a [u8]> = Vec::new();

    let mut prev_logical_time: i64 = 0;
    let mut has_any_settlement = false;
    let mut running_lower_bound = 16usize.saturating_add(meta.object_id.len());

    for (i, rec) in records.iter().enumerate() {
        let pre = rec.preimage;
        if pre.is_empty() || pre.len() > meta.max_decompressed_bytes {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // 1. Authenticate vertexDigest == SHA-256(VERTEX_DOMAIN_PREFIX || u64be(pre.len()) || pre)
        let computed = hash_vertex_preimage32(pre);
        if computed != rec.expected_digest {
            return Err(PACK_ERR_DIGEST_MISMATCH);
        }

        // 2. Direct binary canonical registered-vertex parser & exactness validator
        if pre.len() < 2 || pre[0] != 0x08 {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let field_count = pre[1];
        if field_count != 10 && field_count != 11 {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        let mut reader = CanonicalReader::new(pre, 1 + (field_count as usize) * 4);
        reader.pos = 2;

        // kind + "drp-vertex" + epoch key + encEpoch
        if !reader.read_exact_match(&HDR_KIND_AND_EPOCH_KEY)
            || !reader.read_exact_match(meta.enc_epoch)
        {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // anchor key + 05 40 + 64-char hex digest
        if !reader.read_exact_match(&KEY_ANCHOR_AND_STR64) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let Some(anchor_hex) = reader.read_slice(64) else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        let Some(anchor_bytes) = parse_hex64_to_32(anchor_hex) else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };

        // Intern anchor into anchor_dict
        let mut a_slot = hash32_key(&anchor_bytes);
        let anchor_idx: usize = loop {
            let idx = anchor_ht[a_slot];
            if idx == -1 {
                if anchor_dict.len() >= MAX_DICT_ENTRIES {
                    return Err(PACK_ERR_FALLBACK_TO_TS);
                }
                let new_idx = anchor_dict.len();
                anchor_dict.push(anchor_bytes);
                anchor_ht[a_slot] = new_idx as i32;
                break new_idx;
            }
            if anchor_dict[idx as usize] == anchor_bytes {
                break idx as usize;
            }
            a_slot = (a_slot + 1) & HASH_MASK;
        };

        // author key + 05 + varuint + strict UTF-8 no-BOM
        if !reader.read_exact_match(&KEY_AUTHOR_AND_STR) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let Some(author_len_u64) = reader.read_varuint() else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        let Ok(author_len) = usize::try_from(author_len_u64) else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        if author_len == 0 || author_len > 3072 {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let Some(author_slice) = reader.read_slice(author_len) else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        let Some(author_utf16) = validate_strict_utf8_no_bom(author_slice) else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        if author_utf16 == 0 || author_utf16 > 1024 {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // Intern author into author_dict
        let mut au_slot = hash_bytes_key(author_slice);
        let author_idx: usize = loop {
            let idx = author_ht[au_slot];
            if idx == -1 {
                if author_dict.len() >= MAX_DICT_ENTRIES {
                    return Err(PACK_ERR_FALLBACK_TO_TS);
                }
                let new_idx = author_dict.len();
                let entry = match parse_hex64_to_32(author_slice) {
                    Some(raw32) => AuthorEntry::Hex32(raw32),
                    None => AuthorEntry::Utf8(author_slice),
                };
                author_dict.push((author_slice, entry));
                last_author_seq.push(None);
                author_ht[au_slot] = new_idx as i32;
                break new_idx;
            }
            if author_dict[idx as usize].0 == author_slice {
                break idx as usize;
            }
            au_slot = (au_slot + 1) & HASH_MASK;
        };

        // objectId key + exact encObjectId
        if !reader.read_exact_match(&KEY_OBJECT_ID) || !reader.read_exact_match(meta.enc_object_id) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // operation key + canonical TAG_OBJECT
        if !reader.read_exact_match(&KEY_OPERATION) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let op_start = reader.pos;
        if pre.get(op_start).copied() != Some(0x08) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        if !reader.validate_canonical_value(1) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let op_slice = &pre[op_start..reader.pos];

        // logicalTime key + TAG_INT + zigzag >= 1
        if !reader.read_exact_match(&KEY_LOGICAL_TIME_AND_INT) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let Some(logical_time) = reader.read_zigzag() else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        if logical_time < 1 {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // dependencies key + TAG_ARRAY + varuint(depCount >= 1) + strictly sorted 64-char hex digests
        if !reader.read_exact_match(&KEY_DEPENDENCIES_AND_ARR) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let Some(dep_count_u64) = reader.read_varuint() else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        let Ok(dep_count) = usize::try_from(dep_count_u64) else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        if dep_count == 0
            || col_dep_refs.len().saturating_add(dep_count) > MAX_TOTAL_DEPS
            || dep_count.saturating_mul(2) > MAX_CANONICAL_ITEMS.saturating_sub(reader.items)
        {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        reader.items += dep_count * 2;
        if dep_count.saturating_mul(66) > reader.remaining() {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        let mut prev_dep_hex: Option<&[u8]> = None;
        for _ in 0..dep_count {
            let Some(dep_entry) = reader.read_slice(66) else {
                return Err(PACK_ERR_FALLBACK_TO_TS);
            };
            if dep_entry[0] != 0x05 || dep_entry[1] != 0x40 {
                return Err(PACK_ERR_FALLBACK_TO_TS);
            }
            let dep_hex = &dep_entry[2..66];
            let Some(dep_bytes) = parse_hex64_to_32(dep_hex) else {
                return Err(PACK_ERR_FALLBACK_TO_TS);
            };
            if let Some(prev) = prev_dep_hex {
                if prev >= dep_hex {
                    return Err(PACK_ERR_FALLBACK_TO_TS);
                }
            }
            prev_dep_hex = Some(dep_hex);

            if dep_bytes == anchor_bytes {
                col_dep_refs.push(0);
            } else {
                // Check prior records in rec_digest_ht
                let mut r_slot = hash32_key(&dep_bytes);
                let mut back_idx: Option<usize> = None;
                loop {
                    let idx = rec_digest_ht[r_slot];
                    if idx == -1 {
                        break;
                    }
                    let u_idx = idx as usize;
                    if records[u_idx].expected_digest == dep_bytes {
                        back_idx = Some(u_idx);
                        break;
                    }
                    r_slot = (r_slot + 1) & HASH_MASK;
                }
                if let Some(bi) = back_idx {
                    if bi < i {
                        let back_offset = i - bi;
                        col_dep_refs.push(((back_offset << 1) - 1) as u32);
                    } else {
                        // Unreachable because only indices < i are inserted, fall through cleanly.
                        return Err(PACK_ERR_FALLBACK_TO_TS);
                    }
                } else {
                    // Intern into ext_dep_dict
                    let mut e_slot = hash32_key(&dep_bytes);
                    let ext_idx: usize = loop {
                        let idx = ext_dep_ht[e_slot];
                        if idx == -1 {
                            if ext_dep_dict.len() >= MAX_DICT_ENTRIES {
                                return Err(PACK_ERR_FALLBACK_TO_TS);
                            }
                            let new_idx = ext_dep_dict.len();
                            ext_dep_dict.push(dep_bytes);
                            ext_dep_ht[e_slot] = new_idx as i32;
                            break new_idx;
                        }
                        if ext_dep_dict[idx as usize] == dep_bytes {
                            break idx as usize;
                        }
                        e_slot = (e_slot + 1) & HASH_MASK;
                    };
                    col_dep_refs.push(((ext_idx + 1) << 1) as u32);
                }
            }
        }

        // protocolMajor == 3 + authorSequence key + TAG_INT + zigzag >= 0
        if !reader.read_exact_match(&KEY_PROTO_MAJOR_AND_AUTHOR_SEQ_INT) {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }
        let Some(author_seq) = reader.read_zigzag() else {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        };
        if author_seq < 0 {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // Optional settlementSource (fieldCount == 11)
        let settle_len: usize;
        if field_count == 11 {
            if !reader.read_exact_match(&KEY_SETTLEMENT_SOURCE) {
                return Err(PACK_ERR_FALLBACK_TO_TS);
            }
            let s_start = reader.pos;
            if pre.get(s_start).copied() != Some(0x08) {
                return Err(PACK_ERR_FALLBACK_TO_TS);
            }
            if !reader.validate_canonical_value(1) {
                return Err(PACK_ERR_FALLBACK_TO_TS);
            }
            let s_slice = &pre[s_start..reader.pos];
            settle_len = s_slice.len();
            has_any_settlement = true;
            col_settle_presence.push(1);
            col_settles.push(s_slice);
        } else {
            settle_len = 0;
            col_settle_presence.push(0);
        }

        if reader.pos != pre.len() {
            return Err(PACK_ERR_FALLBACK_TO_TS);
        }

        // Check lower bound against maxDecompressedBytes (same early-reject as pure-TS)
        running_lower_bound = running_lower_bound
            .saturating_add(op_slice.len())
            .saturating_add(settle_len);
        if running_lower_bound > meta.max_decompressed_bytes {
            return Err(PACK_ERR_MAX_DECOMP_EXCEEDED);
        }

        // Record columns
        col_anchor_idx.push(anchor_idx as u32);
        col_author_idx.push(author_idx as u32);
        let prev_seq = last_author_seq[author_idx].unwrap_or(0);
        col_author_seq_delta.push(author_seq - prev_seq);
        last_author_seq[author_idx] = Some(author_seq);

        col_logical_time_delta.push(logical_time - prev_logical_time);
        prev_logical_time = logical_time;

        col_dep_count.push(dep_count as u32);
        col_ops.push(op_slice);
        col_op_len.push(op_slice.len() as u32);

        // Insert (expected_digest -> i) into rec_digest_ht (latest index wins if duplicate, matching Map.set)
        let mut ins_slot = hash32_key(&rec.expected_digest);
        loop {
            let existing = rec_digest_ht[ins_slot];
            if existing == -1 {
                rec_digest_ht[ins_slot] = i as i32;
                break;
            }
            if records[existing as usize].expected_digest == rec.expected_digest {
                rec_digest_ht[ins_slot] = i as i32;
                break;
            }
            ins_slot = (ins_slot + 1) & HASH_MASK;
        }
    }

    // 3. Serialize uncompressed `drp-columnar-v1` body into `body_scratch[..max_decompressed_bytes]`
    let body_cap = meta.max_decompressed_bytes;
    let uncompressed_len = {
        let mut w = SliceWriter::new(&mut body_scratch[..body_cap]);
        w.write_u8(if has_any_settlement {
            FLAG_HAS_SETTLEMENT_SOURCE
        } else {
            0
        });
        w.write_varuint64(count as u64);
        w.write_varuint64(meta.start_ordinal as u64);
        w.write_varuint64(meta.epoch as u64);
        w.write_varuint64(meta.object_id.len() as u64);
        w.write_bytes(meta.object_id);

        // Anchor dict
        w.write_varuint64(anchor_dict.len() as u64);
        for a in &anchor_dict {
            if w.overflow {
                break;
            }
            w.write_bytes(a);
        }

        // Author dict
        w.write_varuint64(author_dict.len() as u64);
        for (_, entry) in &author_dict {
            if w.overflow {
                break;
            }
            match entry {
                AuthorEntry::Hex32(raw32) => {
                    w.write_u8(AUTHOR_TAG_HEX32);
                    w.write_bytes(raw32);
                }
                AuthorEntry::Utf8(utf8) => {
                    w.write_u8(AUTHOR_TAG_UTF8);
                    w.write_varuint64(utf8.len() as u64);
                    w.write_bytes(utf8);
                }
            }
        }

        // External dep dict
        w.write_varuint64(ext_dep_dict.len() as u64);
        for ext in &ext_dep_dict {
            if w.overflow {
                break;
            }
            w.write_bytes(ext);
        }

        // Columns
        w.write_rle_u32(&col_anchor_idx);
        w.write_rle_u32(&col_author_idx);
        w.write_rle_i64(&col_author_seq_delta);
        w.write_rle_i64(&col_logical_time_delta);
        w.write_rle_u32(&col_dep_count);
        w.write_rle_u32(&col_dep_refs);
        w.write_rle_u32(&col_op_len);
        for op in &col_ops {
            if w.overflow {
                break;
            }
            w.write_bytes(op);
        }
        if has_any_settlement {
            w.write_rle_u32(&col_settle_presence);
            for settle in &col_settles {
                if w.overflow {
                    break;
                }
                w.write_varuint64(settle.len() as u64);
                w.write_bytes(settle);
            }
        }

        if w.overflow || w.pos > body_cap {
            return Err(PACK_ERR_MAX_DECOMP_EXCEEDED);
        }
        w.pos
    };

    // 4. Write framed header + deterministic `miniz_oxide` deflate-raw into `out`
    let hdr_len = {
        let mut hw = SliceWriter::new(out);
        hw.write_bytes(&COLUMNAR_MAGIC);
        hw.write_u8(CODEC_DEFLATE_RAW);
        hw.write_varuint64(uncompressed_len as u64);
        if hw.overflow {
            return Err(PACK_ERR_INVALID_ARGS);
        }
        hw.pos
    };

    let Some(deflated_len) =
        deflater.deflate_raw_into(&body_scratch[..uncompressed_len], &mut out[hdr_len..])
    else {
        return Err(PACK_ERR_INVALID_ARGS);
    };

    Ok((hdr_len + deflated_len, uncompressed_len))
}
