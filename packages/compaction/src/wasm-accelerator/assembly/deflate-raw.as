// Deterministic RFC 1951 raw-deflate (LZ77 bounded hash-chain + fixed Huffman + stored fallback).
// Produces 100% BIT-FOR-BIT IDENTICAL bytes to `deflateRawPure` in `archive-columnar.ts`.

const HASH_BUCKETS: i32 = 8192;
const HASH_MASK: i32 = 0x1fff;
const WIN_SIZE: i32 = 32768;
const WIN_MASK: i32 = 0x7fff;
const MAX_CHAIN: i32 = 12;

const HEAD_TABLE = new StaticArray<i32>(HASH_BUCKETS);
const PREV_TABLE = new StaticArray<i32>(WIN_SIZE);

const FIXED_LIT_CODES = new StaticArray<u16>(288);
const FIXED_LIT_BITS = new StaticArray<u8>(288);
const FIXED_DIST_CODES = new StaticArray<u8>(30);

const LENGTH_BASE_INIT: StaticArray<u16> = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA_INIT: StaticArray<u8> = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE_INIT: StaticArray<u16> = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const DIST_EXTRA_INIT: StaticArray<u8> = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

const LENGTH_BASE = new StaticArray<u16>(29);
const LENGTH_EXTRA = new StaticArray<u8>(29);
const LEN_TO_IDX = new StaticArray<u8>(259);

const DIST_BASE = new StaticArray<u16>(30);
const DIST_EXTRA = new StaticArray<u8>(30);
const DIST_SMALL_IDX = new StaticArray<u8>(513);
const DIST_LARGE_IDX = new StaticArray<u8>(256);

let tablesInitialized: bool = false;

function reverseBits(code: u32, len: i32): u32 {
  let rev: u32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    rev = (rev << 1) | ((code >>> i) & 1);
  }
  return rev;
}

export function initDeflateTables(): void {
  if (tablesInitialized) return;
  tablesInitialized = true;

  for (let i: i32 = 0; i <= 143; i++) {
    unchecked(FIXED_LIT_CODES[i] = <u16>reverseBits(<u32>(0x30 + i), 8));
    unchecked(FIXED_LIT_BITS[i] = 8);
  }
  for (let i: i32 = 144; i <= 255; i++) {
    unchecked(FIXED_LIT_CODES[i] = <u16>reverseBits(<u32>(0x190 + (i - 144)), 9));
    unchecked(FIXED_LIT_BITS[i] = 9);
  }
  for (let i: i32 = 256; i <= 279; i++) {
    unchecked(FIXED_LIT_CODES[i] = <u16>reverseBits(<u32>(i - 256), 7));
    unchecked(FIXED_LIT_BITS[i] = 7);
  }
  for (let i: i32 = 280; i <= 287; i++) {
    unchecked(FIXED_LIT_CODES[i] = <u16>reverseBits(<u32>(0xc0 + (i - 280)), 8));
    unchecked(FIXED_LIT_BITS[i] = 8);
  }

  for (let i: i32 = 0; i < 30; i++) {
    unchecked(FIXED_DIST_CODES[i] = <u8>reverseBits(<u32>i, 5));
  }

  // Length base & extra tables (RFC 1951 §3.2.5)
  for (let i: i32 = 0; i < 29; i++) {
    unchecked(LENGTH_BASE[i] = LENGTH_BASE_INIT[i]);
    unchecked(LENGTH_EXTRA[i] = LENGTH_EXTRA_INIT[i]);
  }
  for (let len: i32 = 3; len <= 258; len++) {
    let idx: i32 = 0;
    while (idx + 1 < 29 && <i32>unchecked(LENGTH_BASE[idx + 1]) <= len) idx++;
    unchecked(LEN_TO_IDX[len] = <u8>idx);
  }

  // Distance base & extra tables (RFC 1951 §3.2.5)
  for (let i: i32 = 0; i < 30; i++) {
    unchecked(DIST_BASE[i] = DIST_BASE_INIT[i]);
    unchecked(DIST_EXTRA[i] = DIST_EXTRA_INIT[i]);
  }
  for (let d: i32 = 1; d <= 512; d++) {
    let idx: i32 = 0;
    while (idx + 1 < 30 && <i32>unchecked(DIST_BASE[idx + 1]) <= d) idx++;
    unchecked(DIST_SMALL_IDX[d] = <u8>idx);
  }
  for (let k: i32 = 0; k < 256; k++) {
    const d: i32 = (k << 7) + 1;
    let idx: i32 = 0;
    while (idx + 1 < 30 && <i32>unchecked(DIST_BASE[idx + 1]) <= d) idx++;
    unchecked(DIST_LARGE_IDX[k] = <u8>idx);
  }
}

@inline
function distToIdx(dist: i32): i32 {
  if (dist <= 512) return <i32>unchecked(DIST_SMALL_IDX[dist]);
  return <i32>unchecked(DIST_LARGE_IDX[(dist - 1) >> 7]);
}

function writeStoredBlocks(inPtr: usize, inLen: i32, outPtr: usize, outCap: i32): i32 {
  const blockMax: i32 = 65535;
  const blockCount: i32 = inLen == 0 ? 1 : (inLen + blockMax - 1) / blockMax;
  const totalOut: i32 = inLen + blockCount * 5;
  if (totalOut > outCap) return -1;

  let inPos: i32 = 0;
  let outPos: i32 = 0;
  for (let b: i32 = 0; b < blockCount; b++) {
    const rem: i32 = inLen - inPos;
    const len: i32 = rem < blockMax ? rem : blockMax;
    const isFinal: u8 = b == blockCount - 1 ? 1 : 0;
    store<u8>(outPtr + <usize>outPos, isFinal);
    outPos++;
    store<u8>(outPtr + <usize>outPos, <u8>(len & 0xff));
    outPos++;
    store<u8>(outPtr + <usize>outPos, <u8>((len >>> 8) & 0xff));
    outPos++;
    const nlen: i32 = (~len) & 0xffff;
    store<u8>(outPtr + <usize>outPos, <u8>(nlen & 0xff));
    outPos++;
    store<u8>(outPtr + <usize>outPos, <u8>((nlen >>> 8) & 0xff));
    outPos++;
    if (len > 0) {
      memory.copy(outPtr + <usize>outPos, inPtr + <usize>inPos, <usize>len);
      inPos += len;
      outPos += len;
    }
  }
  return outPos;
}

/**
 * Coarse single-call deterministic RFC 1951 deflate-raw.
 * Returns compressed byte length (>= 0) or negative on buffer overflow.
 */
export function deflateRawFixedWasm(inPtr: usize, inLen: i32, outPtr: usize, outCap: i32): i32 {
  if (inLen < 0 || outCap < 2) return -1;
  if (inLen == 0) {
    store<u8>(outPtr, 0x03);
    store<u8>(outPtr + 1, 0x00);
    return 2;
  }

  initDeflateTables();

  const blockCount: i32 = (inLen + 65534) / 65535;
  const storedMaxSize: i32 = inLen + blockCount * 5;
  if (outCap < storedMaxSize) return -1;

  // Fill HEAD and PREV with -1 (0xffffffff) in two bulk WASM memory.fill instructions.
  const headBase: usize = changetype<usize>(HEAD_TABLE);
  const prevBase: usize = changetype<usize>(PREV_TABLE);
  memory.fill(headBase, 0xff, <usize>(HASH_BUCKETS << 2));
  memory.fill(prevBase, 0xff, <usize>(WIN_SIZE << 2));

  let outPos: i32 = 0;
  let bitBuf: u32 = 3; // BFINAL=1 (1 bit) | BTYPE=01 (2 bits) = 0b011
  let bitCount: i32 = 3;

  let pos: i32 = 0;
  while (pos < inLen) {
    let bestLen: i32 = 0;
    let bestDist: i32 = 0;

    if (pos + 2 < inLen) {
      const b0: i32 = <i32>load<u8>(inPtr + <usize>pos);
      const b1: i32 = <i32>load<u8>(inPtr + <usize>(pos + 1));
      const b2: i32 = <i32>load<u8>(inPtr + <usize>(pos + 2));
      const h: i32 = ((b0 << 10) ^ (b1 << 5) ^ b2) & HASH_MASK;
      let candidate: i32 = load<i32>(headBase + <usize>(h << 2));
      store<i32>(prevBase + <usize>((pos & WIN_MASK) << 2), candidate);
      store<i32>(headBase + <usize>(h << 2), pos);

      const rem: i32 = inLen - pos;
      const maxMatch: i32 = rem < 258 ? rem : 258;
      let chain: i32 = 0;

      while (candidate >= 0 && chain < MAX_CHAIN) {
        const dist: i32 = pos - candidate;
        if (dist < 1 || dist > 32768) break;

        if (
          (bestLen == 0 || load<u8>(inPtr + <usize>(candidate + bestLen)) == load<u8>(inPtr + <usize>(pos + bestLen))) &&
          <i32>load<u8>(inPtr + <usize>candidate) == b0 &&
          <i32>load<u8>(inPtr + <usize>(candidate + 1)) == b1 &&
          <i32>load<u8>(inPtr + <usize>(candidate + 2)) == b2
        ) {
          let m: i32 = 3;
          while (m < maxMatch && load<u8>(inPtr + <usize>(candidate + m)) == load<u8>(inPtr + <usize>(pos + m))) {
            m++;
          }
          if (m > bestLen) {
            bestLen = m;
            bestDist = dist;
            if (bestLen == maxMatch) break;
          }
        }
        const nextCand: i32 = load<i32>(prevBase + <usize>((candidate & WIN_MASK) << 2));
        if (nextCand >= candidate) break;
        candidate = nextCand;
        chain++;
      }
    }

    if (bestLen >= 3) {
      const lIdx: i32 = <i32>unchecked(LEN_TO_IDX[bestLen]);
      const litSym: i32 = 257 + lIdx;
      bitBuf |= (<u32>unchecked(FIXED_LIT_CODES[litSym])) << bitCount;
      bitCount += <i32>unchecked(FIXED_LIT_BITS[litSym]);
      while (bitCount >= 8) {
        if (outPos >= storedMaxSize) {
          return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
        }
        store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
        outPos++;
        bitBuf >>>= 8;
        bitCount -= 8;
      }

      const lExtra: i32 = <i32>unchecked(LENGTH_EXTRA[lIdx]);
      if (lExtra > 0) {
        bitBuf |= (<u32>(bestLen - <i32>unchecked(LENGTH_BASE[lIdx]))) << bitCount;
        bitCount += lExtra;
        while (bitCount >= 8) {
          if (outPos >= storedMaxSize) {
            return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
          }
          store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
          outPos++;
          bitBuf >>>= 8;
          bitCount -= 8;
        }
      }

      const dIdx: i32 = distToIdx(bestDist);
      bitBuf |= (<u32>unchecked(FIXED_DIST_CODES[dIdx])) << bitCount;
      bitCount += 5;
      while (bitCount >= 8) {
        if (outPos >= storedMaxSize) {
          return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
        }
        store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
        outPos++;
        bitBuf >>>= 8;
        bitCount -= 8;
      }

      const dExtra: i32 = <i32>unchecked(DIST_EXTRA[dIdx]);
      if (dExtra > 0) {
        bitBuf |= (<u32>(bestDist - <i32>unchecked(DIST_BASE[dIdx]))) << bitCount;
        bitCount += dExtra;
        while (bitCount >= 8) {
          if (outPos >= storedMaxSize) {
            return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
          }
          store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
          outPos++;
          bitBuf >>>= 8;
          bitCount -= 8;
        }
      }

      const end: i32 = pos + bestLen;
      const limitK: i32 = inLen - 2;
      const hashEnd: i32 = end < limitK ? end : limitK;
      for (let k: i32 = pos + 1; k < hashEnd; k++) {
        const hk: i32 = (
          ((<i32>load<u8>(inPtr + <usize>k)) << 10) ^
          ((<i32>load<u8>(inPtr + <usize>(k + 1))) << 5) ^
          (<i32>load<u8>(inPtr + <usize>(k + 2)))
        ) & HASH_MASK;
        const prevH: i32 = load<i32>(headBase + <usize>(hk << 2));
        store<i32>(prevBase + <usize>((k & WIN_MASK) << 2), prevH);
        store<i32>(headBase + <usize>(hk << 2), k);
      }
      pos = end;
    } else {
      const lit: i32 = <i32>load<u8>(inPtr + <usize>pos);
      pos++;
      bitBuf |= (<u32>unchecked(FIXED_LIT_CODES[lit])) << bitCount;
      bitCount += <i32>unchecked(FIXED_LIT_BITS[lit]);
      while (bitCount >= 8) {
        if (outPos >= storedMaxSize) {
          return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
        }
        store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
        outPos++;
        bitBuf >>>= 8;
        bitCount -= 8;
      }
    }
  }

  // Emit EOB symbol 256 (7 bits, value 0)
  bitBuf |= (<u32>unchecked(FIXED_LIT_CODES[256])) << bitCount;
  bitCount += <i32>unchecked(FIXED_LIT_BITS[256]);
  while (bitCount >= 8) {
    if (outPos >= storedMaxSize) {
      return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
    }
    store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
    outPos++;
    bitBuf >>>= 8;
    bitCount -= 8;
  }
  if (bitCount > 0) {
    if (outPos >= storedMaxSize) {
      return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
    }
    store<u8>(outPtr + <usize>outPos, <u8>(bitBuf & 0xff));
    outPos++;
  }

  if (outPos <= storedMaxSize) {
    return outPos;
  }
  return writeStoredBlocks(inPtr, inLen, outPtr, outCap);
}
