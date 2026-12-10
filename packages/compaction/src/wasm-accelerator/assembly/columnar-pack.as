// Coarse single-call WASM columnar archive segment packer (`drp-columnar-v1`) + in-place
// deterministic RFC 1951 deflate-raw.
//
// Guarantees 100% BIT-FOR-BIT IDENTICAL `contentChunk` bytes to `encodeColumnarArchiveSegmentChunks`
// in `packages/compaction/src/archive-columnar.ts`. Returns `ERR_FALLBACK_TO_TS (-2)` on any
// non-standard vertex shape, exotic canonical tag (Float64/Map/Set/TypedArray), or UTF-8 BOM so
// the pure-TS path handles every edge case and error message identically.

import { deflateRawFixedWasm } from "./deflate-raw";
import { hashVertexPreimage32 } from "./sha256";

export const PACK_ERR_INVALID_ARGS: i32 = -1;
export const PACK_ERR_FALLBACK_TO_TS: i32 = -2;
export const PACK_ERR_DIGEST_MISMATCH: i32 = -3;
export const PACK_ERR_MAX_DECOMP_EXCEEDED: i32 = -4;

const MAX_SAFE_I64: i64 = 9007199254740991;
const MIN_SAFE_I64: i64 = -9007199254740991;
const MAX_CANONICAL_DEPTH: i32 = 128;
const MAX_CANONICAL_ITEMS: i32 = 1000000;

const FLAG_HAS_SETTLEMENT_SOURCE: u8 = 0x01;
const AUTHOR_TAG_HEX32: u8 = 0x01;
const AUTHOR_TAG_UTF8: u8 = 0x02;
const CODEC_DEFLATE_RAW: u8 = 0x01;

// Exact encoded keys in `drp-canonical-profile-1` order:
// 05 04 "kind" + 05 0a "drp-vertex" + 05 05 "epoch"
const HDR_KIND_AND_EPOCH_KEY: StaticArray<u8> = [
  0x05, 0x04, 0x6b, 0x69, 0x6e, 0x64,
  0x05, 0x0a, 0x64, 0x72, 0x70, 0x2d, 0x76, 0x65, 0x72, 0x74, 0x65, 0x78,
  0x05, 0x05, 0x65, 0x70, 0x6f, 0x63, 0x68,
];
// 05 06 "anchor" + 05 40 (string len 64)
const KEY_ANCHOR_AND_STR64: StaticArray<u8> = [
  0x05, 0x06, 0x61, 0x6e, 0x63, 0x68, 0x6f, 0x72, 0x05, 0x40,
];
// 05 06 "author" + 05 (string tag)
const KEY_AUTHOR_AND_STR: StaticArray<u8> = [
  0x05, 0x06, 0x61, 0x75, 0x74, 0x68, 0x6f, 0x72, 0x05,
];
// 05 08 "objectId"
const KEY_OBJECT_ID: StaticArray<u8> = [
  0x05, 0x08, 0x6f, 0x62, 0x6a, 0x65, 0x63, 0x74, 0x49, 0x64,
];
// 05 09 "operation"
const KEY_OPERATION: StaticArray<u8> = [
  0x05, 0x09, 0x6f, 0x70, 0x65, 0x72, 0x61, 0x74, 0x69, 0x6f, 0x6e,
];
// 05 0b "logicalTime" + 03 (integer tag)
const KEY_LOGICAL_TIME_AND_INT: StaticArray<u8> = [
  0x05, 0x0b, 0x6c, 0x6f, 0x67, 0x69, 0x63, 0x61, 0x6c, 0x54, 0x69, 0x6d, 0x65, 0x03,
];
// 05 0c "dependencies" + 07 (array tag)
const KEY_DEPENDENCIES_AND_ARR: StaticArray<u8> = [
  0x05, 0x0c, 0x64, 0x65, 0x70, 0x65, 0x6e, 0x64, 0x65, 0x6e, 0x63, 0x69, 0x65, 0x73, 0x07,
];
// 05 0d "protocolMajor" + 03 06 (integer 3 -> zigzag(3)=6) + 05 0e "authorSequence" + 03 (integer tag)
const KEY_PROTO_MAJOR_AND_AUTHOR_SEQ_INT: StaticArray<u8> = [
  0x05, 0x0d, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x63, 0x6f, 0x6c, 0x4d, 0x61, 0x6a, 0x6f, 0x72,
  0x03, 0x06,
  0x05, 0x0e, 0x61, 0x75, 0x74, 0x68, 0x6f, 0x72, 0x53, 0x65, 0x71, 0x75, 0x65, 0x6e, 0x63, 0x65,
  0x03,
];
// 05 10 "settlementSource"
const KEY_SETTLEMENT_SOURCE: StaticArray<u8> = [
  0x05, 0x10, 0x73, 0x65, 0x74, 0x74, 0x6c, 0x65, 0x6d, 0x65, 0x6e, 0x74, 0x53, 0x6f, 0x75, 0x72, 0x63, 0x65,
];
// "drp-columnar-v1\0" (16 bytes)
const COLUMNAR_MAGIC: StaticArray<u8> = [
  0x64, 0x72, 0x70, 0x2d, 0x63, 0x6f, 0x6c, 0x75, 0x6d, 0x6e, 0x61, 0x72, 0x2d, 0x76, 0x31, 0x00,
];

// Scratch buffers for a single segment (bounded: max 4096 records per WASM call; larger falls back cleanly to TS).
export const MAX_WASM_PACK_RECORDS: i32 = 4096;
const MAX_DICT_ENTRIES: i32 = 4096;
const HASH_CAP: i32 = 8192; // power of 2, >= 2 * MAX_WASM_PACK_RECORDS
const HASH_MASK: i32 = HASH_CAP - 1;
const MAX_TOTAL_DEPS: i32 = 16384;

// Reusable static tables (zero allocation per call)
const COMPUTED_DIGEST = new StaticArray<u8>(32);
const TMP_HASH32 = new StaticArray<u8>(32);

const ANCHOR_DICT = new StaticArray<u8>(MAX_DICT_ENTRIES * 32);
const ANCHOR_HT = new StaticArray<i32>(HASH_CAP);

const AUTHOR_PTRS = new StaticArray<u32>(MAX_DICT_ENTRIES);
const AUTHOR_LENS = new StaticArray<u32>(MAX_DICT_ENTRIES);
const AUTHOR_IS_HEX32 = new StaticArray<u8>(MAX_DICT_ENTRIES);
const AUTHOR_HEX32_DATA = new StaticArray<u8>(MAX_DICT_ENTRIES * 32);
const AUTHOR_HT = new StaticArray<i32>(HASH_CAP);
const LAST_AUTHOR_SEQ = new StaticArray<i64>(MAX_DICT_ENTRIES);
const HAS_LAST_AUTHOR_SEQ = new StaticArray<u8>(MAX_DICT_ENTRIES);

const EXT_DEP_DICT = new StaticArray<u8>(MAX_DICT_ENTRIES * 32);
const EXT_DEP_HT = new StaticArray<i32>(HASH_CAP);

const REC_DIGEST_HT = new StaticArray<i32>(HASH_CAP);

const COL_ANCHOR_IDX = new StaticArray<i32>(MAX_WASM_PACK_RECORDS);
const COL_AUTHOR_IDX = new StaticArray<i32>(MAX_WASM_PACK_RECORDS);
const COL_AUTHOR_SEQ_DELTA = new StaticArray<i64>(MAX_WASM_PACK_RECORDS);
const COL_LOGICAL_TIME_DELTA = new StaticArray<i64>(MAX_WASM_PACK_RECORDS);
const COL_DEP_COUNT = new StaticArray<i32>(MAX_WASM_PACK_RECORDS);
const COL_DEP_REFS = new StaticArray<i32>(MAX_TOTAL_DEPS);
const COL_OP_PTR = new StaticArray<u32>(MAX_WASM_PACK_RECORDS);
const COL_OP_LEN = new StaticArray<i32>(MAX_WASM_PACK_RECORDS);
const COL_SETTLE_PRESENCE = new StaticArray<i32>(MAX_WASM_PACK_RECORDS);
const COL_SETTLE_PTR = new StaticArray<u32>(MAX_WASM_PACK_RECORDS);
const COL_SETTLE_LEN = new StaticArray<i32>(MAX_WASM_PACK_RECORDS);

let lastUncompressedBodyLen: i32 = 0;

export function getLastUncompressedBodyLen(): i32 {
  return lastUncompressedBodyLen;
}

@inline
function memEq(a: usize, b: usize, len: i32): bool {
  let i: i32 = 0;
  while (i + 8 <= len) {
    if (load<u64>(a + <usize>i) != load<u64>(b + <usize>i)) return false;
    i += 8;
  }
  while (i < len) {
    if (load<u8>(a + <usize>i) != load<u8>(b + <usize>i)) return false;
    i++;
  }
  return true;
}

@inline
function memEq32(a: usize, b: usize): bool {
  return (
    load<u64>(a) == load<u64>(b) &&
    load<u64>(a + 8) == load<u64>(b + 8) &&
    load<u64>(a + 16) == load<u64>(b + 16) &&
    load<u64>(a + 24) == load<u64>(b + 24)
  );
}

@inline
function compareMem(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): i32 {
  const minLen: i32 = aLen < bLen ? aLen : bLen;
  for (let i: i32 = 0; i < minLen; i++) {
    const ba: u8 = load<u8>(aPtr + <usize>i);
    const bb: u8 = load<u8>(bPtr + <usize>i);
    if (ba != bb) return ba < bb ? -1 : 1;
  }
  if (aLen == bLen) return 0;
  return aLen < bLen ? -1 : 1;
}

const HEX_LUT = new StaticArray<i8>(256);
let hexLutInit: bool = false;

function initHexLut(): void {
  if (hexLutInit) return;
  hexLutInit = true;
  memory.fill(changetype<usize>(HEX_LUT), 0xff, 256);
  for (let c: i32 = 0x30; c <= 0x39; c++) unchecked(HEX_LUT[c] = <i8>(c - 0x30));
  for (let c: i32 = 0x61; c <= 0x66; c++) unchecked(HEX_LUT[c] = <i8>(c - 0x61 + 10));
}

function parseHex64To32(hexPtr: usize, out32Ptr: usize): bool {
  const lutBase: usize = changetype<usize>(HEX_LUT);
  for (let i: i32 = 0; i < 32; i++) {
    const hi: i32 = <i32>load<i8>(lutBase + <usize>load<u8>(hexPtr + <usize>(i << 1)));
    const lo: i32 = <i32>load<i8>(lutBase + <usize>load<u8>(hexPtr + <usize>((i << 1) + 1)));
    if ((hi | lo) < 0) return false;
    store<u8>(out32Ptr + <usize>i, <u8>((hi << 4) | lo));
  }
  return true;
}

@inline
function hash32Key(ptr: usize): i32 {
  const h: u32 = load<u32>(ptr) ^ (load<u32>(ptr + 4) * 2654435761);
  return <i32>((h ^ (h >>> 16)) & <u32>HASH_MASK);
}

function hashBytesKey(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261;
  for (let i: i32 = 0; i < len; i++) {
    h ^= <u32>load<u8>(ptr + <usize>i);
    h *= 16777619;
  }
  return <i32>((h ^ (h >>> 16)) & <u32>HASH_MASK);
}

// Validates strict UTF-8 without BOM; returns UTF-16 code-unit count, or -1 if invalid / BOM present.
function validateStrictUtf8NoBom(ptr: usize, len: i32): i32 {
  if (len >= 3 && load<u8>(ptr) == 0xef && load<u8>(ptr + 1) == 0xbb && load<u8>(ptr + 2) == 0xbf) {
    return -1; // BOM triggers pure-TS exactness path
  }
  let i: i32 = 0;
  let utf16Len: i32 = 0;
  while (i < len) {
    const b0: u32 = <u32>load<u8>(ptr + <usize>i);
    if (b0 < 0x80) {
      i++;
      utf16Len++;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len) return -1;
      const b1: u32 = <u32>load<u8>(ptr + <usize>(i + 1));
      if ((b1 & 0xc0) != 0x80) return -1;
      i += 2;
      utf16Len++;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) return -1;
      const b1: u32 = <u32>load<u8>(ptr + <usize>(i + 1));
      const b2: u32 = <u32>load<u8>(ptr + <usize>(i + 2));
      if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80) return -1;
      if (b0 == 0xe0 && b1 < 0xa0) return -1; // overlong
      if (b0 == 0xed && b1 >= 0xa0) return -1; // UTF-16 surrogate
      i += 3;
      utf16Len++;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) return -1;
      const b1: u32 = <u32>load<u8>(ptr + <usize>(i + 1));
      const b2: u32 = <u32>load<u8>(ptr + <usize>(i + 2));
      const b3: u32 = <u32>load<u8>(ptr + <usize>(i + 3));
      if ((b1 & 0xc0) != 0x80 || (b2 & 0xc0) != 0x80 || (b3 & 0xc0) != 0x80) return -1;
      if (b0 == 0xf0 && b1 < 0x90) return -1; // overlong
      if (b0 == 0xf4 && b1 > 0x8f) return -1; // > U+10FFFF
      i += 4;
      utf16Len += 2;
    } else {
      return -1;
    }
  }
  return utf16Len;
}

// Reader cursor state for canonical validation (avoids object allocations)
let rBuf: usize = 0;
let rEnd: i32 = 0;
let rPos: i32 = 0;
let rItems: i32 = 0;
let rLastU64: u64 = 0;
let rLastI64: i64 = 0;

function readCanonicalVarUint(): bool {
  let result: u64 = 0;
  let shift: u64 = 0;
  for (let i: i32 = 0; i < 8; i++) {
    if (rPos >= rEnd) return false;
    const b: u8 = load<u8>(rBuf + <usize>rPos);
    rPos++;
    if (i > 0 && b == 0) return false; // non-minimal
    if (i == 7 && ((b & 0x80) != 0 || (b & 0x7f) > 0x0f)) return false; // > 53 bits
    result |= (<u64>(b & 0x7f)) << shift;
    if ((b & 0x80) == 0) {
      if (result > <u64>MAX_SAFE_I64) return false;
      rLastU64 = result;
      return true;
    }
    shift += 7;
  }
  return false;
}

function readCanonicalZigZag(): bool {
  let result: u64 = 0;
  let shift: u64 = 0;
  for (let i: i32 = 0; i < 9; i++) {
    if (rPos >= rEnd) return false;
    const b: u8 = load<u8>(rBuf + <usize>rPos);
    rPos++;
    if (i > 0 && b == 0) return false; // non-minimal
    if (i == 8 && ((b & 0x80) != 0 || (b & 0x7f) > 0x01)) return false;
    result |= (<u64>(b & 0x7f)) << shift;
    if ((b & 0x80) == 0) {
      const signed: i64 = (result & 1) == 0 ? <i64>(result >>> 1) : -<i64>((result + 1) >>> 1);
      if (signed < MIN_SAFE_I64 || signed > MAX_SAFE_I64) return false;
      rLastI64 = signed;
      return true;
    }
    shift += 7;
  }
  return false;
}

function validateCanonicalValue(depth: i32): bool {
  if (depth > MAX_CANONICAL_DEPTH) return false;
  rItems++;
  if (rItems > MAX_CANONICAL_ITEMS) return false;
  if (rPos >= rEnd) return false;

  const tag: u8 = load<u8>(rBuf + <usize>rPos);
  rPos++;

  if (tag == 0x00 || tag == 0x01 || tag == 0x02) {
    return true;
  }
  if (tag == 0x03) {
    return readCanonicalZigZag();
  }
  if (tag == 0x05) {
    if (!readCanonicalVarUint()) return false;
    const slen: i32 = <i32>rLastU64;
    if (slen < 0 || slen > rEnd - rPos) return false;
    if (validateStrictUtf8NoBom(rBuf + <usize>rPos, slen) < 0) return false;
    rPos += slen;
    return true;
  }
  if (tag == 0x06) {
    if (!readCanonicalVarUint()) return false;
    const blen: i32 = <i32>rLastU64;
    if (blen < 0 || blen > rEnd - rPos) return false;
    rPos += blen;
    return true;
  }
  if (tag == 0x07) {
    if (!readCanonicalVarUint()) return false;
    const alen: i32 = <i32>rLastU64;
    if (alen < 0 || alen > MAX_CANONICAL_ITEMS - rItems) return false;
    rItems += alen;
    for (let i: i32 = 0; i < alen; i++) {
      if (!validateCanonicalValue(depth + 1)) return false;
    }
    return true;
  }
  if (tag == 0x08) {
    if (!readCanonicalVarUint()) return false;
    const olen: i32 = <i32>rLastU64;
    if (olen < 0 || olen * 2 > MAX_CANONICAL_ITEMS - rItems) return false;
    rItems += olen * 2;
    let prevKeyStart: i32 = -1;
    let prevKeyLen: i32 = 0;
    for (let i: i32 = 0; i < olen; i++) {
      const keyStart: i32 = rPos;
      if (rPos >= rEnd || load<u8>(rBuf + <usize>rPos) != 0x05) return false;
      rItems++;
      if (rItems > MAX_CANONICAL_ITEMS) return false;
      if (depth + 1 > MAX_CANONICAL_DEPTH) return false;
      rPos++;
      if (!readCanonicalVarUint()) return false;
      const klen: i32 = <i32>rLastU64;
      if (klen < 0 || klen > rEnd - rPos) return false;
      if (validateStrictUtf8NoBom(rBuf + <usize>rPos, klen) < 0) return false;
      rPos += klen;
      const keyTotalLen: i32 = rPos - keyStart;
      if (prevKeyStart >= 0) {
        if (compareMem(rBuf + <usize>prevKeyStart, prevKeyLen, rBuf + <usize>keyStart, keyTotalLen) >= 0) {
          return false;
        }
      }
      prevKeyStart = keyStart;
      prevKeyLen = keyTotalLen;
      if (!validateCanonicalValue(depth + 1)) return false;
    }
    return true;
  }
  // Exotic tags (0x04 Float64, 0x09..0x0e Map/Set/TypedArray) fall back cleanly to pure-TS.
  return false;
}

// Body writer state
let wPtr: usize = 0;
let wPos: i32 = 0;
let wCap: i32 = 0;
let wOverflow: bool = false;

@inline
function wU8(v: u8): void {
  if (wPos >= wCap) {
    wOverflow = true;
    return;
  }
  store<u8>(wPtr + <usize>wPos, v);
  wPos++;
}

@inline
function wBytes(src: usize, len: i32): void {
  if (len > wCap - wPos) {
    wOverflow = true;
    return;
  }
  if (len > 0) {
    memory.copy(wPtr + <usize>wPos, src, <usize>len);
    wPos += len;
  }
}

function wVarUint64(value: u64): void {
  let v: u64 = value;
  while (v >= 0x80) {
    if (wPos >= wCap) {
      wOverflow = true;
      return;
    }
    store<u8>(wPtr + <usize>wPos, <u8>((v & 0x7f) | 0x80));
    wPos++;
    v >>>= 7;
  }
  if (wPos >= wCap) {
    wOverflow = true;
    return;
  }
  store<u8>(wPtr + <usize>wPos, <u8>v);
  wPos++;
}

@inline
function wZigZag64(value: i64): void {
  const u: u64 = value >= 0 ? (<u64>value << 1) : ((<u64>(-value) << 1) - 1);
  wVarUint64(u);
}

function wRleUintI32(arr: StaticArray<i32>, n: i32): void {
  let i: i32 = 0;
  while (i < n && !wOverflow) {
    const v: i32 = unchecked(arr[i]);
    let run: i32 = 1;
    while (i + run < n && unchecked(arr[i + run]) == v) run++;
    if (run >= 2) {
      wZigZag64(<i64>run);
      wVarUint64(<u64>v);
      i += run;
    } else {
      const start: i32 = i;
      i++;
      while (i < n) {
        if (i + 1 < n && unchecked(arr[i]) == unchecked(arr[i + 1])) break;
        i++;
      }
      const litCount: i32 = i - start;
      wZigZag64(-<i64>litCount);
      for (let k: i32 = start; k < i && !wOverflow; k++) {
        wVarUint64(<u64>unchecked(arr[k]));
      }
    }
  }
}

function wRleSignedI64(arr: StaticArray<i64>, n: i32): void {
  let i: i32 = 0;
  while (i < n && !wOverflow) {
    const v: i64 = unchecked(arr[i]);
    let run: i32 = 1;
    while (i + run < n && unchecked(arr[i + run]) == v) run++;
    if (run >= 2) {
      wZigZag64(<i64>run);
      wZigZag64(v);
      i += run;
    } else {
      const start: i32 = i;
      i++;
      while (i < n) {
        if (i + 1 < n && unchecked(arr[i]) == unchecked(arr[i + 1])) break;
        i++;
      }
      const litCount: i32 = i - start;
      wZigZag64(-<i64>litCount);
      for (let k: i32 = start; k < i && !wOverflow; k++) {
        wZigZag64(unchecked(arr[k]));
      }
    }
  }
}

/**
 * Coarse single-call columnar segment packer + deterministic RFC 1951 deflate-raw.
 *
 * Slab layout:
 * - `metaPtr`: 48-byte metadata header:
 *     [0..4)   count (i32)
 *     [4..8)   maxDecompressedBytes (i32)
 *     [8..16)  startOrdinal (i64)
 *     [16..24) epoch (i64)
 *     [24..28) objectIdPtr (u32)
 *     [28..32) objectIdLen (i32)
 *     [32..36) encEpochPtr (u32)
 *     [36..40) encEpochLen (i32)
 *     [40..44) encObjectIdPtr (u32)
 *     [44..48) encObjectIdLen (i32)
 * - `recTablePtr`: `count * 40` bytes:
 *     [0..4)   preimagePtr (u32)
 *     [4..8)   preimageLen (i32)
 *     [8..40)  expectedVertexDigest32 (32 raw bytes)
 * - `bodyScratchPtr`: buffer of size `maxDecompressedBytes` for uncompressed `drp-columnar-v1` body
 * - `outPtr` / `outCap`: output buffer for framed `contentChunk` (`>= maxDecompressedBytes + 64`)
 *
 * Returns framed `contentChunk` byte length (>= 0), or negative status code.
 */
export function packColumnarSegmentWasm(
  metaPtr: usize,
  recTablePtr: usize,
  bodyScratchPtr: usize,
  outPtr: usize,
  outCap: i32
): i32 {
  const count: i32 = load<i32>(metaPtr);
  const maxDecompressedBytes: i32 = load<i32>(metaPtr + 4);
  const startOrdinal: i64 = load<i64>(metaPtr + 8);
  const epoch: i64 = load<i64>(metaPtr + 16);
  const objectIdPtr: usize = <usize>load<u32>(metaPtr + 24);
  const objectIdLen: i32 = load<i32>(metaPtr + 28);
  const encEpochPtr: usize = <usize>load<u32>(metaPtr + 32);
  const encEpochLen: i32 = load<i32>(metaPtr + 36);
  const encObjectIdPtr: usize = <usize>load<u32>(metaPtr + 40);
  const encObjectIdLen: i32 = load<i32>(metaPtr + 44);

  if (count < 1 || count > MAX_WASM_PACK_RECORDS || maxDecompressedBytes < 1) {
    return PACK_ERR_FALLBACK_TO_TS;
  }
  const objIdUtf16: i32 = validateStrictUtf8NoBom(objectIdPtr, objectIdLen);
  if (objIdUtf16 < 1 || objIdUtf16 > 1024) {
    return PACK_ERR_FALLBACK_TO_TS;
  }
  initHexLut();

  // Clear hash tables with -1 (0xff) in bulk
  memory.fill(changetype<usize>(ANCHOR_HT), 0xff, <usize>(HASH_CAP << 2));
  memory.fill(changetype<usize>(AUTHOR_HT), 0xff, <usize>(HASH_CAP << 2));
  memory.fill(changetype<usize>(EXT_DEP_HT), 0xff, <usize>(HASH_CAP << 2));
  memory.fill(changetype<usize>(REC_DIGEST_HT), 0xff, <usize>(HASH_CAP << 2));
  memory.fill(changetype<usize>(HAS_LAST_AUTHOR_SEQ), 0, <usize>MAX_DICT_ENTRIES);

  const anchorDictBase: usize = changetype<usize>(ANCHOR_DICT);
  const extDepDictBase: usize = changetype<usize>(EXT_DEP_DICT);
  const authorHexBase: usize = changetype<usize>(AUTHOR_HEX32_DATA);
  const computedDigBase: usize = changetype<usize>(COMPUTED_DIGEST);
  const tmpHashBase: usize = changetype<usize>(TMP_HASH32);

  let anchorDictLen: i32 = 0;
  let authorDictLen: i32 = 0;
  let extDepDictLen: i32 = 0;
  let totalDepRefs: i32 = 0;
  let prevLogicalTime: i64 = 0;
  let hasAnySettlement: bool = false;
  let settleCount: i32 = 0;
  let runningLowerBound: i32 = 16 + objectIdLen;

  for (let i: i32 = 0; i < count; i++) {
    const recOff: usize = recTablePtr + <usize>(i * 40);
    const prePtr: usize = <usize>load<u32>(recOff);
    const preLen: i32 = load<i32>(recOff + 4);
    const expDigPtr: usize = recOff + 8;

    if (preLen <= 0 || preLen > maxDecompressedBytes) {
      return PACK_ERR_FALLBACK_TO_TS;
    }

    // 1. Authenticate vertexDigest == SHA-256(VERTEX_DOMAIN_PREFIX || u64be(preLen) || preimage)
    hashVertexPreimage32(prePtr, preLen, computedDigBase);
    if (!memEq32(computedDigBase, expDigPtr)) {
      return PACK_ERR_DIGEST_MISMATCH;
    }

    // 2. Direct binary canonical registered-vertex parser & exactness validator
    rBuf = prePtr;
    rEnd = preLen;
    rPos = 0;

    if (preLen < 2 || load<u8>(prePtr) != 0x08) return PACK_ERR_FALLBACK_TO_TS;
    const fieldCount: u8 = load<u8>(prePtr + 1);
    if (fieldCount != 10 && fieldCount != 11) return PACK_ERR_FALLBACK_TO_TS;
    // Account for enclosing vertex object + keys + scalar fields before validating nested operation/settlement.
    rItems = 1 + (<i32>fieldCount) * 4;
    rPos = 2;

    // kind + "drp-vertex" + epoch key
    if (rEnd - rPos < 25 + encEpochLen) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(HDR_KIND_AND_EPOCH_KEY), 25)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 25;
    if (!memEq(prePtr + <usize>rPos, encEpochPtr, encEpochLen)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += encEpochLen;

    // anchor key + 05 40 + 64-char hex digest
    if (rEnd - rPos < 74) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_ANCHOR_AND_STR64), 10)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 10;
    if (!parseHex64To32(prePtr + <usize>rPos, tmpHashBase)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 64;

    // Intern anchor into ANCHOR_DICT
    let aSlot: i32 = hash32Key(tmpHashBase);
    let anchorIdx: i32 = -1;
    while (true) {
      const idx: i32 = unchecked(ANCHOR_HT[aSlot]);
      if (idx == -1) {
        if (anchorDictLen >= MAX_DICT_ENTRIES) return PACK_ERR_FALLBACK_TO_TS;
        anchorIdx = anchorDictLen++;
        memory.copy(anchorDictBase + <usize>(anchorIdx << 5), tmpHashBase, 32);
        unchecked(ANCHOR_HT[aSlot] = anchorIdx);
        break;
      }
      if (memEq32(anchorDictBase + <usize>(idx << 5), tmpHashBase)) {
        anchorIdx = idx;
        break;
      }
      aSlot = (aSlot + 1) & HASH_MASK;
    }
    const anchorEntryPtr: usize = anchorDictBase + <usize>(anchorIdx << 5);

    // author key + 05 + varuint + strict UTF-8
    if (rEnd - rPos < 9) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_AUTHOR_AND_STR), 9)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 9;
    if (!readCanonicalVarUint()) return PACK_ERR_FALLBACK_TO_TS;
    const authorLen: i32 = <i32>rLastU64;
    if (authorLen < 1 || authorLen > 3072 || authorLen > rEnd - rPos) return PACK_ERR_FALLBACK_TO_TS;
    const authorPtr: usize = prePtr + <usize>rPos;
    const authorUtf16: i32 = validateStrictUtf8NoBom(authorPtr, authorLen);
    if (authorUtf16 < 1 || authorUtf16 > 1024) return PACK_ERR_FALLBACK_TO_TS;
    rPos += authorLen;

    // Intern author into AUTHOR_DICT
    let auSlot: i32 = hashBytesKey(authorPtr, authorLen);
    let authorIdx: i32 = -1;
    while (true) {
      const idx: i32 = unchecked(AUTHOR_HT[auSlot]);
      if (idx == -1) {
        if (authorDictLen >= MAX_DICT_ENTRIES) return PACK_ERR_FALLBACK_TO_TS;
        authorIdx = authorDictLen++;
        unchecked(AUTHOR_PTRS[authorIdx] = <u32>authorPtr);
        unchecked(AUTHOR_LENS[authorIdx] = <u32>authorLen);
        if (authorLen == 64 && parseHex64To32(authorPtr, authorHexBase + <usize>(authorIdx << 5))) {
          unchecked(AUTHOR_IS_HEX32[authorIdx] = 1);
        } else {
          unchecked(AUTHOR_IS_HEX32[authorIdx] = 0);
        }
        unchecked(AUTHOR_HT[auSlot] = authorIdx);
        break;
      }
      if (<i32>unchecked(AUTHOR_LENS[idx]) == authorLen && memEq(<usize>unchecked(AUTHOR_PTRS[idx]), authorPtr, authorLen)) {
        authorIdx = idx;
        break;
      }
      auSlot = (auSlot + 1) & HASH_MASK;
    }

    // objectId key + exact encObjectId
    if (rEnd - rPos < 10 + encObjectIdLen) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_OBJECT_ID), 10)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 10;
    if (!memEq(prePtr + <usize>rPos, encObjectIdPtr, encObjectIdLen)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += encObjectIdLen;

    // operation key + canonical TAG_OBJECT
    if (rEnd - rPos < 12) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_OPERATION), 11)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 11;
    const opStart: i32 = rPos;
    if (load<u8>(prePtr + <usize>opStart) != 0x08) return PACK_ERR_FALLBACK_TO_TS;
    if (!validateCanonicalValue(1)) return PACK_ERR_FALLBACK_TO_TS;
    const opLen: i32 = rPos - opStart;

    // logicalTime key + TAG_INT + zigzag >= 1
    if (rEnd - rPos < 15) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_LOGICAL_TIME_AND_INT), 14)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 14;
    if (!readCanonicalZigZag()) return PACK_ERR_FALLBACK_TO_TS;
    const logicalTime: i64 = rLastI64;
    if (logicalTime < 1) return PACK_ERR_FALLBACK_TO_TS;

    // dependencies key + TAG_ARRAY + varuint(depCount >= 1) + strictly sorted 64-char hex digests
    if (rEnd - rPos < 16) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_DEPENDENCIES_AND_ARR), 15)) return PACK_ERR_FALLBACK_TO_TS;
    rPos += 15;
    if (!readCanonicalVarUint()) return PACK_ERR_FALLBACK_TO_TS;
    const depCount: i32 = <i32>rLastU64;
    if (depCount < 1 || totalDepRefs + depCount > MAX_TOTAL_DEPS) return PACK_ERR_FALLBACK_TO_TS;
    if (depCount * 2 > MAX_CANONICAL_ITEMS - rItems) return PACK_ERR_FALLBACK_TO_TS;
    rItems += depCount * 2;
    if (depCount * 66 > rEnd - rPos) return PACK_ERR_FALLBACK_TO_TS;

    let prevDepHexPtr: usize = 0;
    for (let d: i32 = 0; d < depCount; d++) {
      if (load<u8>(prePtr + <usize>rPos) != 0x05 || load<u8>(prePtr + <usize>(rPos + 1)) != 0x40) {
        return PACK_ERR_FALLBACK_TO_TS;
      }
      const depHexPtr: usize = prePtr + <usize>(rPos + 2);
      if (!parseHex64To32(depHexPtr, tmpHashBase)) return PACK_ERR_FALLBACK_TO_TS;
      if (prevDepHexPtr != 0 && compareMem(prevDepHexPtr, 64, depHexPtr, 64) >= 0) {
        return PACK_ERR_FALLBACK_TO_TS;
      }
      prevDepHexPtr = depHexPtr;
      rPos += 66;

      if (memEq32(tmpHashBase, anchorEntryPtr)) {
        unchecked(COL_DEP_REFS[totalDepRefs++] = 0);
      } else {
        // Check prior records in REC_DIGEST_HT
        let rSlot: i32 = hash32Key(tmpHashBase);
        let backIdx: i32 = -1;
        while (true) {
          const idx: i32 = unchecked(REC_DIGEST_HT[rSlot]);
          if (idx == -1) break;
          const priorDigPtr: usize = recTablePtr + <usize>(idx * 40) + 8;
          if (memEq32(priorDigPtr, tmpHashBase)) {
            backIdx = idx;
            break;
          }
          rSlot = (rSlot + 1) & HASH_MASK;
        }
        if (backIdx >= 0 && backIdx < i) {
          const backOffset: i32 = i - backIdx;
          unchecked(COL_DEP_REFS[totalDepRefs++] = (backOffset << 1) - 1);
        } else {
          // Intern into EXT_DEP_DICT
          let eSlot: i32 = hash32Key(tmpHashBase);
          let extIdx: i32 = -1;
          while (true) {
            const idx: i32 = unchecked(EXT_DEP_HT[eSlot]);
            if (idx == -1) {
              if (extDepDictLen >= MAX_DICT_ENTRIES) return PACK_ERR_FALLBACK_TO_TS;
              extIdx = extDepDictLen++;
              memory.copy(extDepDictBase + <usize>(extIdx << 5), tmpHashBase, 32);
              unchecked(EXT_DEP_HT[eSlot] = extIdx);
              break;
            }
            if (memEq32(extDepDictBase + <usize>(idx << 5), tmpHashBase)) {
              extIdx = idx;
              break;
            }
            eSlot = (eSlot + 1) & HASH_MASK;
          }
          unchecked(COL_DEP_REFS[totalDepRefs++] = (extIdx + 1) << 1);
        }
      }
    }

    // protocolMajor == 3 + authorSequence key + TAG_INT + zigzag >= 0
    if (rEnd - rPos < 35) return PACK_ERR_FALLBACK_TO_TS;
    if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_PROTO_MAJOR_AND_AUTHOR_SEQ_INT), 34)) {
      return PACK_ERR_FALLBACK_TO_TS;
    }
    rPos += 34;
    if (!readCanonicalZigZag()) return PACK_ERR_FALLBACK_TO_TS;
    const authorSeq: i64 = rLastI64;
    if (authorSeq < 0) return PACK_ERR_FALLBACK_TO_TS;

    // Optional settlementSource (fieldCount == 11)
    let settleLen: i32 = 0;
    if (fieldCount == 11) {
      if (rEnd - rPos < 19) return PACK_ERR_FALLBACK_TO_TS;
      if (!memEq(prePtr + <usize>rPos, changetype<usize>(KEY_SETTLEMENT_SOURCE), 18)) return PACK_ERR_FALLBACK_TO_TS;
      rPos += 18;
      const sStart: i32 = rPos;
      if (load<u8>(prePtr + <usize>sStart) != 0x08) return PACK_ERR_FALLBACK_TO_TS;
      if (!validateCanonicalValue(1)) return PACK_ERR_FALLBACK_TO_TS;
      settleLen = rPos - sStart;
      hasAnySettlement = true;
      unchecked(COL_SETTLE_PRESENCE[i] = 1);
      unchecked(COL_SETTLE_PTR[settleCount] = <u32>(prePtr + <usize>sStart));
      unchecked(COL_SETTLE_LEN[settleCount] = settleLen);
      settleCount++;
    } else {
      unchecked(COL_SETTLE_PRESENCE[i] = 0);
    }

    if (rPos != rEnd) return PACK_ERR_FALLBACK_TO_TS;

    // Check lower bound against maxDecompressedBytes (same early-reject as pure-TS)
    runningLowerBound += opLen + settleLen;
    if (runningLowerBound > maxDecompressedBytes) {
      return PACK_ERR_MAX_DECOMP_EXCEEDED;
    }

    // Record columns
    unchecked(COL_ANCHOR_IDX[i] = anchorIdx);
    unchecked(COL_AUTHOR_IDX[i] = authorIdx);
    const prevSeq: i64 = unchecked(HAS_LAST_AUTHOR_SEQ[authorIdx]) != 0 ? unchecked(LAST_AUTHOR_SEQ[authorIdx]) : 0;
    unchecked(COL_AUTHOR_SEQ_DELTA[i] = authorSeq - prevSeq);
    unchecked(LAST_AUTHOR_SEQ[authorIdx] = authorSeq);
    unchecked(HAS_LAST_AUTHOR_SEQ[authorIdx] = 1);

    unchecked(COL_LOGICAL_TIME_DELTA[i] = logicalTime - prevLogicalTime);
    prevLogicalTime = logicalTime;

    unchecked(COL_DEP_COUNT[i] = depCount);
    unchecked(COL_OP_PTR[i] = <u32>(prePtr + <usize>opStart));
    unchecked(COL_OP_LEN[i] = opLen);

    // Insert (expDigPtr -> i) into REC_DIGEST_HT (latest index wins if duplicate, matching Map.set)
    let insSlot: i32 = hash32Key(expDigPtr);
    while (true) {
      const existing: i32 = unchecked(REC_DIGEST_HT[insSlot]);
      if (existing == -1) {
        unchecked(REC_DIGEST_HT[insSlot] = i);
        break;
      }
      const existingDigPtr: usize = recTablePtr + <usize>(existing * 40) + 8;
      if (memEq32(existingDigPtr, expDigPtr)) {
        unchecked(REC_DIGEST_HT[insSlot] = i);
        break;
      }
      insSlot = (insSlot + 1) & HASH_MASK;
    }
  }

  // 3. Serialize uncompressed `drp-columnar-v1` body into `bodyScratchPtr`
  wPtr = bodyScratchPtr;
  wPos = 0;
  wCap = maxDecompressedBytes;
  wOverflow = false;

  wU8(hasAnySettlement ? FLAG_HAS_SETTLEMENT_SOURCE : 0);
  wVarUint64(<u64>count);
  wVarUint64(<u64>startOrdinal);
  wVarUint64(<u64>epoch);
  wVarUint64(<u64>objectIdLen);
  wBytes(objectIdPtr, objectIdLen);

  // Anchor dict
  wVarUint64(<u64>anchorDictLen);
  wBytes(anchorDictBase, anchorDictLen << 5);

  // Author dict
  wVarUint64(<u64>authorDictLen);
  for (let i: i32 = 0; i < authorDictLen && !wOverflow; i++) {
    if (unchecked(AUTHOR_IS_HEX32[i]) != 0) {
      wU8(AUTHOR_TAG_HEX32);
      wBytes(authorHexBase + <usize>(i << 5), 32);
    } else {
      wU8(AUTHOR_TAG_UTF8);
      const aLen: i32 = <i32>unchecked(AUTHOR_LENS[i]);
      wVarUint64(<u64>aLen);
      wBytes(<usize>unchecked(AUTHOR_PTRS[i]), aLen);
    }
  }

  // External dep dict
  wVarUint64(<u64>extDepDictLen);
  wBytes(extDepDictBase, extDepDictLen << 5);

  // Columns
  wRleUintI32(COL_ANCHOR_IDX, count);
  wRleUintI32(COL_AUTHOR_IDX, count);
  wRleSignedI64(COL_AUTHOR_SEQ_DELTA, count);
  wRleSignedI64(COL_LOGICAL_TIME_DELTA, count);
  wRleUintI32(COL_DEP_COUNT, count);
  wRleUintI32(COL_DEP_REFS, totalDepRefs);
  wRleUintI32(COL_OP_LEN, count);
  for (let i: i32 = 0; i < count && !wOverflow; i++) {
    wBytes(<usize>unchecked(COL_OP_PTR[i]), unchecked(COL_OP_LEN[i]));
  }
  if (hasAnySettlement) {
    wRleUintI32(COL_SETTLE_PRESENCE, count);
    for (let i: i32 = 0; i < settleCount && !wOverflow; i++) {
      const sLen: i32 = unchecked(COL_SETTLE_LEN[i]);
      wVarUint64(<u64>sLen);
      wBytes(<usize>unchecked(COL_SETTLE_PTR[i]), sLen);
    }
  }

  if (wOverflow || wPos > maxDecompressedBytes) {
    return PACK_ERR_MAX_DECOMP_EXCEEDED;
  }

  const uncompressedLen: i32 = wPos;
  lastUncompressedBodyLen = uncompressedLen;

  // 4. Write framed header + in-place deterministic deflate-raw into `outPtr`
  wPtr = outPtr;
  wPos = 0;
  wCap = outCap;
  wOverflow = false;

  wBytes(changetype<usize>(COLUMNAR_MAGIC), 16);
  wU8(CODEC_DEFLATE_RAW);
  wVarUint64(<u64>uncompressedLen);
  if (wOverflow) return PACK_ERR_INVALID_ARGS;

  const hdrLen: i32 = wPos;
  const deflatedLen: i32 = deflateRawFixedWasm(bodyScratchPtr, uncompressedLen, outPtr + <usize>hdrLen, outCap - hdrLen);
  if (deflatedLen < 0) return PACK_ERR_INVALID_ARGS;

  return hdrLen + deflatedLen;
}
