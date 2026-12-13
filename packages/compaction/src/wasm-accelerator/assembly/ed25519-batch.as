// Coarse single-call Ed25519 batch verifier (strict `zip215: false` pre-check + ref10 GF(2^255-19)
// + extended twisted Edwards signed-window Pippenger MSM + public-key deduplication).
//
// Soundness contract:
// 1. Every entry (R_i, S_i, A_i) MUST pass strict canonical byte checks BEFORE any curve op:
//      - y < p = 2^255 - 19 and !(x == 0 && sign == 1) for BOTH A_i and R_i;
//      - 0 <= S_i < L = 2^252 + 27742317777372353535851937790883648493;
//      - Neither A_i nor R_i is any of the 8 small-order torsion points.
// 2. Every R_i and unique A_j is strictly decompressed onto Curve25519 (rejecting off-curve encodings).
// 3. Checks the cofactorless randomized batch equation with CSPRNG 128-bit z_i (supplied by host):
//      sum_i [z_i] R_i + sum_j [ (sum_{i: A_i = A_j} z_i * h_i) mod L ] A_j + [L - (sum_i z_i * S_i mod L)] B == O
//    Returns `1` ONLY if every pre-check passed, every point decompressed strictly, AND Q == O.
//    Returns `0` on ANY failure so the host MUST run mandatory per-signature strict fallback.

import { sha512Ed25519Challenge } from "./sha512";

export const MAX_WASM_ED25519_BATCH: i32 = 4096;

// ============================================================================
// Strict Byte-Level Non-Malleability & Small-Order Pre-Check (`zip215: false`)
// ============================================================================

const P_LE: StaticArray<u8> = [
  0xed, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
];

const L_LE: StaticArray<u8> = [
  0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
];

// The 8 small-order torsion points on Ed25519 (strict canonical encodings, 8 * 32 = 256 bytes).
const SMALL_ORDER_PTS: StaticArray<u8> = [
  // 0: (0, 1)
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  // 1: (0, -1)
  0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
  // 2: (sqrt(-1), 0)
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  // 3: (-sqrt(-1), 0)
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80,
  // 4..7: 4 order-8 torsion points
  0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10, 0x67, 0x0f,
  0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0x7a,
  0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10, 0x67, 0x0f,
  0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0xfa,
  0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef, 0x98, 0xf0,
  0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x05,
  0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef, 0x98, 0xf0,
  0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x85,
];

// Canonical RFC 8032 encoding of Ed25519 basepoint B (y = 4/5 mod p, positive x).
const BASEPOINT_BYTES: StaticArray<u8> = [
  0x58, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
  0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
];

@inline
function compareLe32(ptr: usize, limit: StaticArray<u8>, topMask: u8): i32 {
  for (let i: i32 = 31; i >= 0; i--) {
    const v: u8 = i == 31 ? (load<u8>(ptr + 31) & topMask) : load<u8>(ptr + <usize>i);
    const b: u8 = unchecked(limit[i]);
    if (v != b) return v < b ? -1 : 1;
  }
  return 0;
}

@inline
function eq32(a: usize, b: usize): bool {
  return (
    load<u64>(a) == load<u64>(b) &&
    load<u64>(a + 8) == load<u64>(b + 8) &&
    load<u64>(a + 16) == load<u64>(b + 16) &&
    load<u64>(a + 24) == load<u64>(b + 24)
  );
}

function isSmallOrderPoint(ptr: usize): bool {
  const base: usize = changetype<usize>(SMALL_ORDER_PTS);
  for (let i: i32 = 0; i < 8; i++) {
    if (eq32(ptr, base + <usize>(i << 5))) return true;
  }
  return false;
}

function pointEncodingRefused(ptr: usize): bool {
  if (compareLe32(ptr, P_LE, 0x7f) >= 0) return true;
  if ((load<u8>(ptr + 31) & 0x80) == 0) return false;
  let yIsOne: bool = load<u8>(ptr) == 1;
  let yIsPMinusOne: bool = load<u8>(ptr) == 0xec;
  for (let i: i32 = 1; i < 31 && (yIsOne || yIsPMinusOne); i++) {
    const b: u8 = load<u8>(ptr + <usize>i);
    yIsOne = yIsOne && b == 0;
    yIsPMinusOne = yIsPMinusOne && b == 0xff;
  }
  const top: u8 = load<u8>(ptr + 31) & 0x7f;
  return (yIsOne && top == 0) || (yIsPMinusOne && top == 0x7f);
}

function strictPrecheckEntry(sigPtr: usize, pubPtr: usize): bool {
  if (pointEncodingRefused(pubPtr) || pointEncodingRefused(sigPtr)) return false;
  if (compareLe32(sigPtr + 32, L_LE, 0xff) >= 0) return false;
  if (isSmallOrderPoint(pubPtr) || isSmallOrderPoint(sigPtr)) return false;
  return true;
}

// ============================================================================
// Ref10 GF(2^255 - 19) Field Arithmetic (10 signed i32 limbs, radix 2^25.5)
// Each field element occupies 40 bytes (10 * i32) at a raw linear-memory ptr.
// ============================================================================

const FE_D: StaticArray<i32> = [
  -10913610, 13857413, -15372611, 6949391, 114729, -8787816, -6275908, -3247719, -18696448, -12055116,
];
const FE_D2: StaticArray<i32> = [
  -21827239, -5839606, -30745221, 13898782, 229458, 15978800, -12551817, -6495438, 29715968, 9444199,
];
const FE_SQRTM1: StaticArray<i32> = [
  -32595792, -7943725, 9377950, 3500415, 12389472, -272473, -25146209, -2005654, 326686, 11406482,
];

@inline
function feLoad(p: usize, i: i32): i32 {
  return load<i32>(p + <usize>(i << 2));
}

@inline
function feStore(p: usize, i: i32, v: i32): void {
  store<i32>(p + <usize>(i << 2), v);
}

@inline
function feZero(h: usize): void {
  memory.fill(h, 0, 40);
}

@inline
function feOne(h: usize): void {
  memory.fill(h, 0, 40);
  store<i32>(h, 1);
}

@inline
function feCopy(h: usize, f: usize): void {
  memory.copy(h, f, 40);
}

@inline
function feAdd(h: usize, f: usize, g: usize): void {
  for (let i: i32 = 0; i < 10; i++) {
    feStore(h, i, feLoad(f, i) + feLoad(g, i));
  }
}

@inline
function feSub(h: usize, f: usize, g: usize): void {
  for (let i: i32 = 0; i < 10; i++) {
    feStore(h, i, feLoad(f, i) - feLoad(g, i));
  }
}

@inline
function feNeg(h: usize, f: usize): void {
  for (let i: i32 = 0; i < 10; i++) {
    feStore(h, i, -feLoad(f, i));
  }
}

@inline
function load3(p: usize): i64 {
  return (<i64>load<u8>(p)) | ((<i64>load<u8>(p + 1)) << 8) | ((<i64>load<u8>(p + 2)) << 16);
}

@inline
function load4(p: usize): i64 {
  return (
    (<i64>load<u8>(p)) |
    ((<i64>load<u8>(p + 1)) << 8) |
    ((<i64>load<u8>(p + 2)) << 16) |
    ((<i64>load<u8>(p + 3)) << 24)
  );
}

function feFromBytes(h: usize, s: usize): void {
  let h0: i64 = load4(s);
  let h1: i64 = load3(s + 4) << 6;
  let h2: i64 = load3(s + 7) << 5;
  let h3: i64 = load3(s + 10) << 3;
  let h4: i64 = load3(s + 13) << 2;
  let h5: i64 = load4(s + 16);
  let h6: i64 = load3(s + 20) << 7;
  let h7: i64 = load3(s + 23) << 5;
  let h8: i64 = load3(s + 26) << 4;
  let h9: i64 = (load3(s + 29) & 0x7fffff) << 2;

  let carry: i64;
  carry = (h9 + (1 << 24)) >> 25; h0 += carry * 19; h9 -= carry << 25;
  carry = (h1 + (1 << 24)) >> 25; h2 += carry; h1 -= carry << 25;
  carry = (h3 + (1 << 24)) >> 25; h4 += carry; h3 -= carry << 25;
  carry = (h5 + (1 << 24)) >> 25; h6 += carry; h5 -= carry << 25;
  carry = (h7 + (1 << 24)) >> 25; h8 += carry; h7 -= carry << 25;
  carry = (h0 + (1 << 25)) >> 26; h1 += carry; h0 -= carry << 26;
  carry = (h2 + (1 << 25)) >> 26; h3 += carry; h2 -= carry << 26;
  carry = (h4 + (1 << 25)) >> 26; h5 += carry; h4 -= carry << 26;
  carry = (h6 + (1 << 25)) >> 26; h7 += carry; h6 -= carry << 26;
  carry = (h8 + (1 << 25)) >> 26; h9 += carry; h8 -= carry << 26;

  feStore(h, 0, <i32>h0); feStore(h, 1, <i32>h1); feStore(h, 2, <i32>h2); feStore(h, 3, <i32>h3); feStore(h, 4, <i32>h4);
  feStore(h, 5, <i32>h5); feStore(h, 6, <i32>h6); feStore(h, 7, <i32>h7); feStore(h, 8, <i32>h8); feStore(h, 9, <i32>h9);
}

function feToBytes(s: usize, h: usize): void {
  let h0: i32 = feLoad(h, 0); let h1: i32 = feLoad(h, 1); let h2: i32 = feLoad(h, 2); let h3: i32 = feLoad(h, 3); let h4: i32 = feLoad(h, 4);
  let h5: i32 = feLoad(h, 5); let h6: i32 = feLoad(h, 6); let h7: i32 = feLoad(h, 7); let h8: i32 = feLoad(h, 8); let h9: i32 = feLoad(h, 9);

  let q: i32 = (19 * h9 + (1 << 24)) >> 25;
  q = (h0 + q) >> 26;
  q = (h1 + q) >> 25;
  q = (h2 + q) >> 26;
  q = (h3 + q) >> 25;
  q = (h4 + q) >> 26;
  q = (h5 + q) >> 25;
  q = (h6 + q) >> 26;
  q = (h7 + q) >> 25;
  q = (h8 + q) >> 26;
  q = (h9 + q) >> 25;

  h0 += 19 * q;
  let carry: i32;
  carry = h0 >> 26; h1 += carry; h0 -= carry << 26;
  carry = h1 >> 25; h2 += carry; h1 -= carry << 25;
  carry = h2 >> 26; h3 += carry; h2 -= carry << 26;
  carry = h3 >> 25; h4 += carry; h3 -= carry << 25;
  carry = h4 >> 26; h5 += carry; h4 -= carry << 26;
  carry = h5 >> 25; h6 += carry; h5 -= carry << 25;
  carry = h6 >> 26; h7 += carry; h6 -= carry << 26;
  carry = h7 >> 25; h8 += carry; h7 -= carry << 25;
  carry = h8 >> 26; h9 += carry; h8 -= carry << 26;
  carry = h9 >> 25; h9 -= carry << 25;

  store<u8>(s + 0, <u8>(h0 & 0xff));
  store<u8>(s + 1, <u8>((h0 >> 8) & 0xff));
  store<u8>(s + 2, <u8>((h0 >> 16) & 0xff));
  store<u8>(s + 3, <u8>(((h0 >> 24) | (h1 << 2)) & 0xff));
  store<u8>(s + 4, <u8>((h1 >> 6) & 0xff));
  store<u8>(s + 5, <u8>((h1 >> 14) & 0xff));
  store<u8>(s + 6, <u8>(((h1 >> 22) | (h2 << 3)) & 0xff));
  store<u8>(s + 7, <u8>((h2 >> 5) & 0xff));
  store<u8>(s + 8, <u8>((h2 >> 13) & 0xff));
  store<u8>(s + 9, <u8>(((h2 >> 21) | (h3 << 5)) & 0xff));
  store<u8>(s + 10, <u8>((h3 >> 3) & 0xff));
  store<u8>(s + 11, <u8>((h3 >> 11) & 0xff));
  store<u8>(s + 12, <u8>(((h3 >> 19) | (h4 << 6)) & 0xff));
  store<u8>(s + 13, <u8>((h4 >> 2) & 0xff));
  store<u8>(s + 14, <u8>((h4 >> 10) & 0xff));
  store<u8>(s + 15, <u8>((h4 >> 18) & 0xff));
  store<u8>(s + 16, <u8>(h5 & 0xff));
  store<u8>(s + 17, <u8>((h5 >> 8) & 0xff));
  store<u8>(s + 18, <u8>((h5 >> 16) & 0xff));
  store<u8>(s + 19, <u8>(((h5 >> 24) | (h6 << 1)) & 0xff));
  store<u8>(s + 20, <u8>((h6 >> 7) & 0xff));
  store<u8>(s + 21, <u8>((h6 >> 15) & 0xff));
  store<u8>(s + 22, <u8>(((h6 >> 23) | (h7 << 3)) & 0xff));
  store<u8>(s + 23, <u8>((h7 >> 5) & 0xff));
  store<u8>(s + 24, <u8>((h7 >> 13) & 0xff));
  store<u8>(s + 25, <u8>(((h7 >> 21) | (h8 << 4)) & 0xff));
  store<u8>(s + 26, <u8>((h8 >> 4) & 0xff));
  store<u8>(s + 27, <u8>((h8 >> 12) & 0xff));
  store<u8>(s + 28, <u8>(((h8 >> 20) | (h9 << 6)) & 0xff));
  store<u8>(s + 29, <u8>((h9 >> 2) & 0xff));
  store<u8>(s + 30, <u8>((h9 >> 10) & 0xff));
  store<u8>(s + 31, <u8>((h9 >> 18) & 0xff));
}

const FE_TMP_BYTES = new StaticArray<u8>(32);

function feIsZero(f: usize): bool {
  const bp: usize = changetype<usize>(FE_TMP_BYTES);
  feToBytes(bp, f);
  return (load<u64>(bp) | load<u64>(bp + 8) | load<u64>(bp + 16) | load<u64>(bp + 24)) == 0;
}

function feMul(h: usize, f: usize, g: usize): void {
  const f0: i64 = <i64>feLoad(f, 0); const f1: i64 = <i64>feLoad(f, 1); const f2: i64 = <i64>feLoad(f, 2);
  const f3: i64 = <i64>feLoad(f, 3); const f4: i64 = <i64>feLoad(f, 4); const f5: i64 = <i64>feLoad(f, 5);
  const f6: i64 = <i64>feLoad(f, 6); const f7: i64 = <i64>feLoad(f, 7); const f8: i64 = <i64>feLoad(f, 8);
  const f9: i64 = <i64>feLoad(f, 9);

  const g0: i64 = <i64>feLoad(g, 0); const g1: i64 = <i64>feLoad(g, 1); const g2: i64 = <i64>feLoad(g, 2);
  const g3: i64 = <i64>feLoad(g, 3); const g4: i64 = <i64>feLoad(g, 4); const g5: i64 = <i64>feLoad(g, 5);
  const g6: i64 = <i64>feLoad(g, 6); const g7: i64 = <i64>feLoad(g, 7); const g8: i64 = <i64>feLoad(g, 8);
  const g9: i64 = <i64>feLoad(g, 9);

  const g1_19: i64 = 19 * g1; const g2_19: i64 = 19 * g2; const g3_19: i64 = 19 * g3;
  const g4_19: i64 = 19 * g4; const g5_19: i64 = 19 * g5; const g6_19: i64 = 19 * g6;
  const g7_19: i64 = 19 * g7; const g8_19: i64 = 19 * g8; const g9_19: i64 = 19 * g9;

  const f1_2: i64 = 2 * f1; const f3_2: i64 = 2 * f3; const f5_2: i64 = 2 * f5;
  const f7_2: i64 = 2 * f7; const f9_2: i64 = 2 * f9;

  let h0: i64 = f0 * g0 + f1_2 * g9_19 + f2 * g8_19 + f3_2 * g7_19 + f4 * g6_19 + f5_2 * g5_19 + f6 * g4_19 + f7_2 * g3_19 + f8 * g2_19 + f9_2 * g1_19;
  let h1: i64 = f0 * g1 + f1 * g0 + f2 * g9_19 + f3 * g8_19 + f4 * g7_19 + f5 * g6_19 + f6 * g5_19 + f7 * g4_19 + f8 * g3_19 + f9 * g2_19;
  let h2: i64 = f0 * g2 + f1_2 * g1 + f2 * g0 + f3_2 * g9_19 + f4 * g8_19 + f5_2 * g7_19 + f6 * g6_19 + f7_2 * g5_19 + f8 * g4_19 + f9_2 * g3_19;
  let h3: i64 = f0 * g3 + f1 * g2 + f2 * g1 + f3 * g0 + f4 * g9_19 + f5 * g8_19 + f6 * g7_19 + f7 * g6_19 + f8 * g5_19 + f9 * g4_19;
  let h4: i64 = f0 * g4 + f1_2 * g3 + f2 * g2 + f3_2 * g1 + f4 * g0 + f5_2 * g9_19 + f6 * g8_19 + f7_2 * g7_19 + f8 * g6_19 + f9_2 * g5_19;
  let h5: i64 = f0 * g5 + f1 * g4 + f2 * g3 + f3 * g2 + f4 * g1 + f5 * g0 + f6 * g9_19 + f7 * g8_19 + f8 * g7_19 + f9 * g6_19;
  let h6: i64 = f0 * g6 + f1_2 * g5 + f2 * g4 + f3_2 * g3 + f4 * g2 + f5_2 * g1 + f6 * g0 + f7_2 * g9_19 + f8 * g8_19 + f9_2 * g7_19;
  let h7: i64 = f0 * g7 + f1 * g6 + f2 * g5 + f3 * g4 + f4 * g3 + f5 * g2 + f6 * g1 + f7 * g0 + f8 * g9_19 + f9 * g8_19;
  let h8: i64 = f0 * g8 + f1_2 * g7 + f2 * g6 + f3_2 * g5 + f4 * g4 + f5_2 * g3 + f6 * g2 + f7_2 * g1 + f8 * g0 + f9_2 * g9_19;
  let h9: i64 = f0 * g9 + f1 * g8 + f2 * g7 + f3 * g6 + f4 * g5 + f5 * g4 + f6 * g3 + f7 * g2 + f8 * g1 + f9 * g0;

  let carry: i64;
  carry = (h0 + (1 << 25)) >> 26; h1 += carry; h0 -= carry << 26;
  carry = (h4 + (1 << 25)) >> 26; h5 += carry; h4 -= carry << 26;
  carry = (h1 + (1 << 24)) >> 25; h2 += carry; h1 -= carry << 25;
  carry = (h5 + (1 << 24)) >> 25; h6 += carry; h5 -= carry << 25;
  carry = (h2 + (1 << 25)) >> 26; h3 += carry; h2 -= carry << 26;
  carry = (h6 + (1 << 25)) >> 26; h7 += carry; h6 -= carry << 26;
  carry = (h3 + (1 << 24)) >> 25; h4 += carry; h3 -= carry << 25;
  carry = (h7 + (1 << 24)) >> 25; h8 += carry; h7 -= carry << 25;
  carry = (h4 + (1 << 25)) >> 26; h5 += carry; h4 -= carry << 26;
  carry = (h8 + (1 << 25)) >> 26; h9 += carry; h8 -= carry << 26;
  carry = (h9 + (1 << 24)) >> 25; h0 += carry * 19; h9 -= carry << 25;
  carry = (h0 + (1 << 25)) >> 26; h1 += carry; h0 -= carry << 26;

  feStore(h, 0, <i32>h0); feStore(h, 1, <i32>h1); feStore(h, 2, <i32>h2); feStore(h, 3, <i32>h3); feStore(h, 4, <i32>h4);
  feStore(h, 5, <i32>h5); feStore(h, 6, <i32>h6); feStore(h, 7, <i32>h7); feStore(h, 8, <i32>h8); feStore(h, 9, <i32>h9);
}

function feSqN(h: usize, f: usize, n: i32): void {
  let f0: i64 = <i64>feLoad(f, 0); let f1: i64 = <i64>feLoad(f, 1); let f2: i64 = <i64>feLoad(f, 2);
  let f3: i64 = <i64>feLoad(f, 3); let f4: i64 = <i64>feLoad(f, 4); let f5: i64 = <i64>feLoad(f, 5);
  let f6: i64 = <i64>feLoad(f, 6); let f7: i64 = <i64>feLoad(f, 7); let f8: i64 = <i64>feLoad(f, 8);
  let f9: i64 = <i64>feLoad(f, 9);

  // Keep the limbs in locals across repeated squarings. Retain i32 truncation
  // between iterations to match the single-square load/store semantics.
  do {
    const f0_2: i64 = 2 * f0; const f1_2: i64 = 2 * f1; const f2_2: i64 = 2 * f2;
    const f3_2: i64 = 2 * f3; const f4_2: i64 = 2 * f4; const f5_2: i64 = 2 * f5;
    const f6_2: i64 = 2 * f6; const f7_2: i64 = 2 * f7;

    const f5_38: i64 = 38 * f5; const f6_19: i64 = 19 * f6; const f7_38: i64 = 38 * f7;
    const f8_19: i64 = 19 * f8; const f9_38: i64 = 38 * f9;

    let h0: i64 = f0 * f0 + f1_2 * f9_38 + f2_2 * f8_19 + f3_2 * f7_38 + f4_2 * f6_19 + f5 * f5_38;
    let h1: i64 = f0_2 * f1 + f2 * f9_38 + f3_2 * f8_19 + f4 * f7_38 + f5_2 * f6_19;
    let h2: i64 = f0_2 * f2 + f1_2 * f1 + f3_2 * f9_38 + f4_2 * f8_19 + f5_2 * f7_38 + f6 * f6_19;
    let h3: i64 = f0_2 * f3 + f1_2 * f2 + f4 * f9_38 + f5_2 * f8_19 + f6 * f7_38;
    let h4: i64 = f0_2 * f4 + f1_2 * f3_2 + f2 * f2 + f5_2 * f9_38 + f6_2 * f8_19 + f7 * f7_38;
    let h5: i64 = f0_2 * f5 + f1_2 * f4 + f2_2 * f3 + f6 * f9_38 + f7_2 * f8_19;
    let h6: i64 = f0_2 * f6 + f1_2 * f5_2 + f2_2 * f4 + f3_2 * f3 + f7_2 * f9_38 + f8 * f8_19;
    let h7: i64 = f0_2 * f7 + f1_2 * f6 + f2_2 * f5 + f3_2 * f4 + f8 * f9_38;
    let h8: i64 = f0_2 * f8 + f1_2 * f7_2 + f2_2 * f6 + f3_2 * f5_2 + f4 * f4 + f9 * f9_38;
    let h9: i64 = f0_2 * f9 + f1_2 * f8 + f2_2 * f7 + f3_2 * f6 + f4_2 * f5;

    let carry: i64;
    carry = (h0 + (1 << 25)) >> 26; h1 += carry; h0 -= carry << 26;
    carry = (h4 + (1 << 25)) >> 26; h5 += carry; h4 -= carry << 26;
    carry = (h1 + (1 << 24)) >> 25; h2 += carry; h1 -= carry << 25;
    carry = (h5 + (1 << 24)) >> 25; h6 += carry; h5 -= carry << 25;
    carry = (h2 + (1 << 25)) >> 26; h3 += carry; h2 -= carry << 26;
    carry = (h6 + (1 << 25)) >> 26; h7 += carry; h6 -= carry << 26;
    carry = (h3 + (1 << 24)) >> 25; h4 += carry; h3 -= carry << 25;
    carry = (h7 + (1 << 24)) >> 25; h8 += carry; h7 -= carry << 25;
    carry = (h4 + (1 << 25)) >> 26; h5 += carry; h4 -= carry << 26;
    carry = (h8 + (1 << 25)) >> 26; h9 += carry; h8 -= carry << 26;
    carry = (h9 + (1 << 24)) >> 25; h0 += carry * 19; h9 -= carry << 25;
    carry = (h0 + (1 << 25)) >> 26; h1 += carry; h0 -= carry << 26;

    f0 = <i32>h0; f1 = <i32>h1; f2 = <i32>h2; f3 = <i32>h3; f4 = <i32>h4;
    f5 = <i32>h5; f6 = <i32>h6; f7 = <i32>h7; f8 = <i32>h8; f9 = <i32>h9;
  } while (--n > 0);
  feStore(h, 0, <i32>f0); feStore(h, 1, <i32>f1); feStore(h, 2, <i32>f2); feStore(h, 3, <i32>f3); feStore(h, 4, <i32>f4);
  feStore(h, 5, <i32>f5); feStore(h, 6, <i32>f6); feStore(h, 7, <i32>f7); feStore(h, 8, <i32>f8); feStore(h, 9, <i32>f9);
}

@inline
function feSq(h: usize, f: usize): void {
  feSqN(h, f, 1);
}

const POW_T0 = new StaticArray<i32>(10);
const POW_T1 = new StaticArray<i32>(10);
const POW_T2 = new StaticArray<i32>(10);

// Computes out = z^((p - 5) / 8) = z^(2^252 - 3) mod p.
function fePow22523(out: usize, z: usize): void {
  const t0: usize = changetype<usize>(POW_T0);
  const t1: usize = changetype<usize>(POW_T1);
  const t2: usize = changetype<usize>(POW_T2);

  feSq(t0, z);
  feSq(t1, t0);
  feSq(t1, t1);
  feMul(t1, z, t1);
  feMul(t0, t0, t1);
  feSq(t0, t0);
  feMul(t0, t1, t0);
  feSqN(t1, t0, 5);
  feMul(t0, t1, t0);
  feSqN(t1, t0, 10);
  feMul(t1, t1, t0);
  feSqN(t2, t1, 20);
  feMul(t1, t2, t1);
  feSqN(t1, t1, 10);
  feMul(t0, t1, t0);
  feSqN(t1, t0, 50);
  feMul(t1, t1, t0);
  feSqN(t2, t1, 100);
  feMul(t1, t2, t1);
  feSqN(t1, t1, 50);
  feMul(t0, t1, t0);
  feSq(t0, t0);
  feSq(t0, t0);
  feMul(out, t0, z);
}

// ============================================================================
// Extended Twisted Edwards Points: (X, Y, Z, T) = 4 * 40 = 160 bytes
// ============================================================================
const PT_STRIDE: usize = 160;
const OFF_X: usize = 0;
const OFF_Y: usize = 40;
const OFF_Z: usize = 80;
const OFF_T: usize = 120;

const DECOMP_U = new StaticArray<i32>(10);
const DECOMP_V = new StaticArray<i32>(10);
const DECOMP_V3 = new StaticArray<i32>(10);
const DECOMP_VXX = new StaticArray<i32>(10);
const DECOMP_CHK = new StaticArray<i32>(10);

function geSetIdentity(p: usize): void {
  feZero(p + OFF_X);
  feOne(p + OFF_Y);
  feOne(p + OFF_Z);
  feZero(p + OFF_T);
}

// Strict decompression to affine (x,y,2dT,T), implicit Z = 1. Returns false if off-curve or non-canonical.
function geFromBytesStrict(p: usize, sPtr: usize): bool {
  const px: usize = p + OFF_X;
  const py: usize = p + OFF_Y;
  const pz: usize = p + OFF_Z;
  const pt: usize = p + OFF_T;

  feFromBytes(py, sPtr);
  feOne(pz);

  const u: usize = changetype<usize>(DECOMP_U);
  const v: usize = changetype<usize>(DECOMP_V);
  const v3: usize = changetype<usize>(DECOMP_V3);
  const vxx: usize = changetype<usize>(DECOMP_VXX);
  const chk: usize = changetype<usize>(DECOMP_CHK);

  feSq(u, py);
  feMul(v, u, changetype<usize>(FE_D));
  feSub(u, u, pz); // u = y^2 - 1
  feAdd(v, v, pz); // v = d*y^2 + 1

  feSq(v3, v);
  feMul(v3, v3, v); // v3 = v^3
  feSq(px, v3);
  feMul(px, px, v);
  feMul(px, px, u); // px = u * v^7

  fePow22523(px, px); // px = (u * v^7)^((p-5)/8)
  feMul(px, px, v3);
  feMul(px, px, u); // px = u * v^3 * (u * v^7)^((p-5)/8)

  feSq(vxx, px);
  feMul(vxx, vxx, v);
  feSub(chk, vxx, u); // v * x^2 - u
  if (!feIsZero(chk)) {
    feAdd(chk, vxx, u); // v * x^2 + u
    if (!feIsZero(chk)) return false; // off-curve!
    feMul(px, px, changetype<usize>(FE_SQRTM1));
  }

  const xBytes: usize = changetype<usize>(FE_TMP_BYTES);
  feToBytes(xBytes, px);
  const xIsZero: bool = (load<u64>(xBytes) | load<u64>(xBytes + 8) | load<u64>(xBytes + 16) | load<u64>(xBytes + 24)) == 0;
  const sign: u8 = (load<u8>(sPtr + 31) >>> 7) & 1;
  if (xIsZero && sign != 0) return false;
  if ((load<u8>(xBytes) & 1) != sign) {
    feNeg(px, px);
  }
  feMul(pt, px, py);
  // Store affine (x,y,2dT,T). Only geAddMixed and geCopyAffine consume this format.
  feMul(pz, pt, changetype<usize>(FE_D2));
  return true;
}

const GE_T1 = new StaticArray<i32>(10);
const GE_T2 = new StaticArray<i32>(10);
const GE_A = new StaticArray<i32>(10);
const GE_B = new StaticArray<i32>(10);
const GE_C = new StaticArray<i32>(10);
const GE_D = new StaticArray<i32>(10);
const GE_E = new StaticArray<i32>(10);
const GE_F = new StaticArray<i32>(10);
const GE_G = new StaticArray<i32>(10);
const GE_H = new StaticArray<i32>(10);

// Complete unified extended addition: out = p1 + p2 (aliasing out == p1 supported!).
function geAdd(out: usize, p1: usize, p2: usize): void {
  const t1: usize = changetype<usize>(GE_T1);
  const t2: usize = changetype<usize>(GE_T2);
  const A: usize = changetype<usize>(GE_A);
  const B: usize = changetype<usize>(GE_B);
  const C: usize = changetype<usize>(GE_C);
  const D: usize = changetype<usize>(GE_D);
  const E: usize = changetype<usize>(GE_E);
  const F: usize = changetype<usize>(GE_F);
  const G: usize = changetype<usize>(GE_G);
  const H: usize = changetype<usize>(GE_H);

  feSub(t1, p1 + OFF_Y, p1 + OFF_X);
  feSub(t2, p2 + OFF_Y, p2 + OFF_X);
  feMul(A, t1, t2);

  feAdd(t1, p1 + OFF_Y, p1 + OFF_X);
  feAdd(t2, p2 + OFF_Y, p2 + OFF_X);
  feMul(B, t1, t2);

  feMul(t1, p1 + OFF_T, changetype<usize>(FE_D2));
  feMul(C, t1, p2 + OFF_T);

  feMul(t1, p1 + OFF_Z, p2 + OFF_Z);
  feAdd(D, t1, t1);

  feSub(E, B, A);
  feSub(F, D, C);
  feAdd(G, D, C);
  feAdd(H, B, A);

  feMul(out + OFF_X, E, F);
  feMul(out + OFF_Y, G, H);
  feMul(out + OFF_T, E, H);
  feMul(out + OFF_Z, F, G);
}

// Complete unified mixed addition (Z2 == 1) with optional negation of p2: out = p1 + (neg ? -p2 : p2).
function geAddMixed(out: usize, p1: usize, p2: usize, neg: bool): void {
  const t1: usize = changetype<usize>(GE_T1);
  const t2: usize = changetype<usize>(GE_T2);
  const A: usize = changetype<usize>(GE_A);
  const B: usize = changetype<usize>(GE_B);
  const C: usize = changetype<usize>(GE_C);
  const D: usize = changetype<usize>(GE_D);
  const E: usize = changetype<usize>(GE_E);
  const F: usize = changetype<usize>(GE_F);
  const G: usize = changetype<usize>(GE_G);
  const H: usize = changetype<usize>(GE_H);

  feSub(t1, p1 + OFF_Y, p1 + OFF_X);
  if (neg) feAdd(t2, p2 + OFF_Y, p2 + OFF_X);
  else feSub(t2, p2 + OFF_Y, p2 + OFF_X);
  feMul(A, t1, t2);

  feAdd(t1, p1 + OFF_Y, p1 + OFF_X);
  if (neg) feSub(t2, p2 + OFF_Y, p2 + OFF_X);
  else feAdd(t2, p2 + OFF_Y, p2 + OFF_X);
  feMul(B, t1, t2);

  feMul(C, p1 + OFF_T, p2 + OFF_Z); // p2 is affine with cached 2dT
  if (neg) feNeg(C, C);

  feAdd(D, p1 + OFF_Z, p1 + OFF_Z);

  feSub(E, B, A);
  feSub(F, D, C);
  feAdd(G, D, C);
  feAdd(H, B, A);

  feMul(out + OFF_X, E, F);
  feMul(out + OFF_Y, G, H);
  feMul(out + OFF_T, E, H);
  feMul(out + OFF_Z, F, G);
}

// Extended doubling: out = 2 * p1 (aliasing out == p1 supported!).
function geDouble(out: usize, p1: usize): void {
  const A: usize = changetype<usize>(GE_A);
  const B: usize = changetype<usize>(GE_B);
  const C: usize = changetype<usize>(GE_C);
  const D: usize = changetype<usize>(GE_D);
  const E: usize = changetype<usize>(GE_E);
  const F: usize = changetype<usize>(GE_F);
  const G: usize = changetype<usize>(GE_G);
  const H: usize = changetype<usize>(GE_H);
  const t1: usize = changetype<usize>(GE_T1);

  feSq(A, p1 + OFF_X);
  feSq(B, p1 + OFF_Y);
  feSq(t1, p1 + OFF_Z);
  feAdd(C, t1, t1);
  feNeg(D, A);
  feAdd(t1, p1 + OFF_X, p1 + OFF_Y);
  feSq(E, t1);
  feSub(E, E, A);
  feSub(E, E, B);
  feAdd(G, D, B);
  feSub(F, G, C);
  feSub(H, D, B);

  feMul(out + OFF_X, E, F);
  feMul(out + OFF_Y, G, H);
  feMul(out + OFF_T, E, H);
  feMul(out + OFF_Z, F, G);
}

function geCopyAffine(out: usize, p: usize, neg: bool): void {
  if (!neg) {
    memory.copy(out, p, PT_STRIDE);
    feOne(out + OFF_Z);
    return;
  }
  feNeg(out + OFF_X, p + OFF_X);
  feCopy(out + OFF_Y, p + OFF_Y);
  feOne(out + OFF_Z);
  feNeg(out + OFF_T, p + OFF_T);
}

function geIsIdentity(p: usize): bool {
  if (!feIsZero(p + OFF_X)) return false;
  const diff: usize = changetype<usize>(GE_T1);
  feSub(diff, p + OFF_Y, p + OFF_Z);
  return feIsZero(diff);
}

// ============================================================================
// Scalar Arithmetic mod L (Barrett reduction over unsigned 32-bit limbs)
// ============================================================================

const L_U32: StaticArray<u32> = [
  0x5cf5d3ed, 0x5812631a, 0xa2f79cd6, 0x14def9de, 0x0, 0x0, 0x0, 0x10000000,
];
const MU_U32: StaticArray<u32> = [
  0x0a2c131b, 0xed9ce5a3, 0x086329a7, 0x2106215d, 0xffffffeb, 0xffffffff, 0xffffffff, 0xffffffff, 0xf,
];

const SC_PROD16 = new StaticArray<u32>(16);
const SC_QPROD18 = new StaticArray<u32>(18);
const SC_QL9 = new StaticArray<u32>(9);
const SC_R9 = new StaticArray<u32>(9);

function scLoadU32(bytesPtr: usize, out8: StaticArray<u32>): void {
  for (let i: i32 = 0; i < 8; i++) {
    const p: usize = bytesPtr + <usize>(i << 2);
    unchecked(
      out8[i] =
        (<u32>load<u8>(p)) |
        ((<u32>load<u8>(p + 1)) << 8) |
        ((<u32>load<u8>(p + 2)) << 16) |
        ((<u32>load<u8>(p + 3)) << 24)
    );
  }
}

function scStoreU32(bytesPtr: usize, src8: StaticArray<u32>): void {
  for (let i: i32 = 0; i < 8; i++) {
    const v: u32 = unchecked(src8[i]);
    const p: usize = bytesPtr + <usize>(i << 2);
    store<u8>(p, <u8>(v & 0xff));
    store<u8>(p + 1, <u8>((v >>> 8) & 0xff));
    store<u8>(p + 2, <u8>((v >>> 16) & 0xff));
    store<u8>(p + 3, <u8>((v >>> 24) & 0xff));
  }
}

// Reduces 16-limb unsigned integer in SC_PROD16 mod L into out8 (8 u32 limbs).
function scReduceProd16ModL(out8: StaticArray<u32>): void {
  // qHat = ((SC_PROD16 >> 224) * MU_U32) >> 288
  // SC_PROD16 >> 224 = words 7..15 (9 words)
  memory.fill(changetype<usize>(SC_QPROD18), 0, 18 * 4);
  for (let i: i32 = 0; i < 9; i++) {
    const ai: u64 = <u64>unchecked(SC_PROD16[7 + i]);
    let carry: u64 = 0;
    for (let j: i32 = 0; j < 9; j++) {
      const idx: i32 = i + j;
      const t: u64 = <u64>unchecked(SC_QPROD18[idx]) + ai * <u64>unchecked(MU_U32[j]) + carry;
      unchecked(SC_QPROD18[idx] = <u32>t);
      carry = t >>> 32;
    }
    if (i + 9 < 18) unchecked(SC_QPROD18[i + 9] = <u32>carry);
  }

  // qHat is SC_QPROD18[9..17] (9 words); compute low 9 words of qHat * L
  memory.fill(changetype<usize>(SC_QL9), 0, 9 * 4);
  for (let i: i32 = 0; i < 9; i++) {
    const qi: u64 = <u64>unchecked(SC_QPROD18[9 + i]);
    if (qi == 0) continue;
    let carry: u64 = 0;
    const jMax: i32 = 9 - i < 8 ? 9 - i : 8;
    for (let j: i32 = 0; j < jMax; j++) {
      const idx: i32 = i + j;
      const t: u64 = <u64>unchecked(SC_QL9[idx]) + qi * <u64>unchecked(L_U32[j]) + carry;
      unchecked(SC_QL9[idx] = <u32>t);
      carry = t >>> 32;
    }
    if (i + jMax < 9) {
      unchecked(SC_QL9[i + jMax] += <u32>carry);
    }
  }

  // r = (SC_PROD16[0..8] - SC_QL9[0..8]) mod 2^288
  let borrow: i64 = 0;
  for (let i: i32 = 0; i < 9; i++) {
    const diff: i64 = <i64>unchecked(SC_PROD16[i]) - <i64>unchecked(SC_QL9[i]) - borrow;
    if (diff < 0) {
      unchecked(SC_R9[i] = <u32>(diff + 0x100000000));
      borrow = 1;
    } else {
      unchecked(SC_R9[i] = <u32>diff);
      borrow = 0;
    }
  }

  // Conditional subtract L (executes at most twice by Barrett's bound: 0 <= q_true - qHat <= 2 for all x < 2^512)
  for (let iter: i32 = 0; iter < 2; iter++) {
    let ge: bool = unchecked(SC_R9[8]) != 0;
    if (!ge) {
      ge = true;
      for (let i: i32 = 7; i >= 0; i--) {
        const rv: u32 = unchecked(SC_R9[i]);
        const lv: u32 = unchecked(L_U32[i]);
        if (rv != lv) {
          ge = rv > lv;
          break;
        }
      }
    }
    if (!ge) break;
    let b: i64 = 0;
    for (let i: i32 = 0; i < 9; i++) {
      const lv: i64 = i < 8 ? <i64>unchecked(L_U32[i]) : 0;
      const d: i64 = <i64>unchecked(SC_R9[i]) - lv - b;
      if (d < 0) {
        unchecked(SC_R9[i] = <u32>(d + 0x100000000));
        b = 1;
      } else {
        unchecked(SC_R9[i] = <u32>d);
        b = 0;
      }
    }
  }

  for (let i: i32 = 0; i < 8; i++) {
    unchecked(out8[i] = unchecked(SC_R9[i]));
  }
}

// Reduces 64-byte little-endian integer at `bytes64Ptr` mod L into `out8`.
function scReduce64(bytes64Ptr: usize, out8: StaticArray<u32>): void {
  for (let i: i32 = 0; i < 16; i++) {
    const p: usize = bytes64Ptr + <usize>(i << 2);
    unchecked(
      SC_PROD16[i] =
        (<u32>load<u8>(p)) |
        ((<u32>load<u8>(p + 1)) << 8) |
        ((<u32>load<u8>(p + 2)) << 16) |
        ((<u32>load<u8>(p + 3)) << 24)
    );
  }
  scReduceProd16ModL(out8);
}

// Computes acc = (acc + z128 * b256) mod L where z128 has 4 u32 words and b256 has 8 u32 words.
function scMul128AddModL(acc8: StaticArray<u32>, zPtr: usize, b8: StaticArray<u32>): void {
  memory.fill(changetype<usize>(SC_PROD16), 0, 16 * 4);
  for (let i: i32 = 0; i < 8; i++) {
    unchecked(SC_PROD16[i] = unchecked(acc8[i]));
  }
  for (let i: i32 = 0; i < 4; i++) {
    const zp: usize = zPtr + <usize>(i << 2);
    const zi: u64 =
      (<u64>load<u8>(zp)) |
      ((<u64>load<u8>(zp + 1)) << 8) |
      ((<u64>load<u8>(zp + 2)) << 16) |
      ((<u64>load<u8>(zp + 3)) << 24);
    let carry: u64 = 0;
    for (let j: i32 = 0; j < 8; j++) {
      const idx: i32 = i + j;
      const t: u64 = <u64>unchecked(SC_PROD16[idx]) + zi * <u64>unchecked(b8[j]) + carry;
      unchecked(SC_PROD16[idx] = <u32>t);
      carry = t >>> 32;
    }
    let k: i32 = i + 8;
    while (carry != 0 && k < 16) {
      const t: u64 = <u64>unchecked(SC_PROD16[k]) + carry;
      unchecked(SC_PROD16[k] = <u32>t);
      carry = t >>> 32;
      k++;
    }
  }
  scReduceProd16ModL(acc8);
}

// Computes out = (L - a) mod L (for a < L).
function scNegModL(out8: StaticArray<u32>, a8: StaticArray<u32>): void {
  let allZero: bool = true;
  for (let i: i32 = 0; i < 8; i++) {
    if (unchecked(a8[i]) != 0) allZero = false;
  }
  if (allZero) {
    for (let i: i32 = 0; i < 8; i++) unchecked(out8[i] = 0);
    return;
  }
  let borrow: i64 = 0;
  for (let i: i32 = 0; i < 8; i++) {
    const d: i64 = <i64>unchecked(L_U32[i]) - <i64>unchecked(a8[i]) - borrow;
    if (d < 0) {
      unchecked(out8[i] = <u32>(d + 0x100000000));
      borrow = 1;
    } else {
      unchecked(out8[i] = <u32>d);
      borrow = 0;
    }
  }
}

// ============================================================================
// Signed-Window Pippenger MSM Scratch & Public-Key Deduplication Tables
// ============================================================================

const PIPP_HALF: i32 = 128; // signed digits in [-128..127] -> bucket indices 1..128
const BUCKETS_BYTES: i32 = (PIPP_HALF + 1) * 160; // 129 * 160 = 20,640 bytes
const PIPP_BUCKETS = new StaticArray<u8>(BUCKETS_BYTES);
const PIPP_BUCKET_USED = new StaticArray<u8>(PIPP_HALF + 1);

const PIPP_TOTAL = new StaticArray<u8>(160);
const PIPP_RUNNING = new StaticArray<u8>(160);
const PIPP_WINSUM = new StaticArray<u8>(160);
const BASEPOINT_GE = new StaticArray<u8>(160);
let basepointInitialized: bool = false;

const PK_HT_CAP: i32 = 8192;
const PK_HT_MASK: i32 = PK_HT_CAP - 1;
const PK_HT = new StaticArray<i32>(PK_HT_CAP);
const PK_ORIG_PTR = new StaticArray<u32>(MAX_WASM_ED25519_BATCH);

const SC_TMP_H = new StaticArray<u32>(8);
const SC_TMP_S = new StaticArray<u32>(8);
const SC_S_SUM = new StaticArray<u32>(8);
const SC_NEG_S_SUM = new StaticArray<u32>(8);
const SC_ACC_A = new StaticArray<u32>(8);
const SHA_OUT64 = new StaticArray<u8>(64);

// R coefficients have at most 128 bits. Above them only A and B remain,
// so tune the signed Pippenger window separately for the two ranges.
// Width 4..8 keeps signed digits in i8 and in the original scratch slab.
// Thresholds are empirical (docs/production-hardening/benchmarks-wave4/batch).
@inline
function windowBits(points: i32): i32 {
  return points < 32 ? 4 : points < 96 ? 5 : points < 240 ? 6 : points < 640 ? 7 : 8;
}

// Consume little-endian bits once, preserving the carry even across the width change.
// rawBits + carryIn = signedDigit + (carryOut << bits), digit in [-half, half).
function recodeWindows(
  scalar: usize, byteLen: i32, digits: usize,
  lowCount: i32, count: i32, lowBits: i32, highBits: i32
): void {
  let carry: i32 = 0;
  let offset: i32 = 0;
  let pending: i32 = 0;
  let have: i32 = 0;
  for (let k: i32 = 0; k < count; ++k) {
    const bits = k < lowCount ? lowBits : highBits;
    if (have < bits) {
      if (offset < byteLen) pending |= <i32>load<u8>(scalar + <usize>(offset++)) << have;
      have += 8;
    }
    const raw = (pending & ((1 << bits) - 1)) + carry;
    carry = (raw + (1 << (bits - 1))) >> bits;
    store<i8>(digits + <usize>k, <i8>(raw - (carry << bits)));
    pending >>>= bits;
    have -= bits;
  }
}

@inline
function hashPubKey32(ptr: usize, seed: u32): i32 {
  const h: u32 = ((load<u32>(ptr) ^ seed) * 2654435761) ^ ((load<u32>(ptr + 4) ^ (seed >>> 16)) * 2246822519);
  return <i32>((h ^ (h >>> 16)) & <u32>PK_HT_MASK);
}

/**
 * Coarse single-call strict `zip215: false` Ed25519 batch verifier.
 *
 * Slab layout:
 * - `count`: number of signatures in `1..MAX_WASM_ED25519_BATCH`
 * - `entriesPtr`: `count * 120` bytes per entry:
 *     [0..64)   signature (R || S)
 *     [64..96)  publicKey (A)
 *     [96..112) randomizer z_i (16 bytes CSPRNG; host guarantees z_i != 0)
 *     [112..116) msgPtr (u32)
 *     [116..120) msgLen (i32)
 * - `workPtr`: dynamic linear-memory scratch of size `>= count * 456 + 256` bytes:
 *     - Decompressed R points: `count * 160` bytes
 *     - Decompressed unique A points: `uniqueA * 160` bytes (allocated up to `count * 160`)
 *     - Combined scalar bytes for unique A: `count * 32` bytes
 *     - Signed i8 digits for R (<=33 in 36 B) and unique A or B (<=64 in 68 B)
 *
 * Returns:
 *   `1`  -> ALL `count` signatures strictly verified (`zip215: false` + cofactorless equation)
 *   `0`  -> batch rejected (at least one entry failed pre-check, decompression, or batch MSM; host MUST run per-sig fallback)
 *  `-1`  -> invalid arguments / bounds exceeded
 */
export function verifyEd25519BatchWasm(count: i32, entriesPtr: usize, workPtr: usize): i32 {
  if (count < 1 || count > MAX_WASM_ED25519_BATCH) return -1;

  // Validate linear-memory bounds and non-overlap of entries & scratch regions before any memory access.
  const memBytes: u64 = <u64>memory.size() * 65536;
  const entriesStart: u64 = <u64>entriesPtr;
  const workStart: u64 = <u64>workPtr;
  const entriesEnd: u64 = entriesStart + <u64>count * 120;
  const workEnd: u64 = workStart + <u64>count * 456 + 68;
  if (entriesStart == 0 || workStart == 0 || entriesEnd > memBytes || workEnd > memBytes) return -1;
  if (!(entriesEnd <= workStart || workEnd <= entriesStart)) return -1;

  if (!basepointInitialized) {
    if (!geFromBytesStrict(changetype<usize>(BASEPOINT_GE), changetype<usize>(BASEPOINT_BYTES))) {
      return -1;
    }
    basepointInitialized = true;
  }

  // Partition workPtr into clean aligned regions (no dynamic heap allocations!)
  const rPointsBase: usize = workPtr; // count * 160
  const aPointsBase: usize = rPointsBase + <usize>count * PT_STRIDE; // <= count * 160
  const aScalarsBase: usize = aPointsBase + <usize>count * PT_STRIDE; // <= count * 32
  const rDigitsBase: usize = aScalarsBase + <usize>count * 32; // count * 36
  const aDigitsBase: usize = rDigitsBase + <usize>count * 36; // <= (count + 1) * 68

  // Clear public-key deduplication hash table (keyed with per-call CSPRNG z_0 to prevent hash-flooding)
  memory.fill(changetype<usize>(PK_HT), 0xff, <usize>(PK_HT_CAP << 2));
  for (let i: i32 = 0; i < 8; i++) unchecked(SC_S_SUM[i] = 0);
  const pkHashSeed: u32 = load<u32>(entriesPtr + 96);

  let uniqueA: i32 = 0;
  const shaOutPtr: usize = changetype<usize>(SHA_OUT64);

  // Pass 1: Strict pre-check ALL entries BEFORE any MSM, decompress R_i and unique A_j,
  // compute challenges h_i = SHA-512(R_i || A_i || M_i) mod L, and accumulate s_sum and c_j.
  for (let i: i32 = 0; i < count; i++) {
    const ePtr: usize = entriesPtr + <usize>(i * 120);
    const sigPtr: usize = ePtr;
    const pubPtr: usize = ePtr + 64;
    const zPtr: usize = ePtr + 96;
    const msgPtr: usize = <usize>load<u32>(ePtr + 112);
    const msgLen: i32 = load<i32>(ePtr + 116);
    if (msgLen < 0) return 0;
    const msgStart: u64 = <u64>msgPtr;
    const msgEnd: u64 = msgStart + <u64>msgLen;
    if (msgEnd > memBytes) return -1;
    if (msgLen > 0 && !(msgEnd <= workStart || workEnd <= msgStart)) return -1;

    // Non-zero 128-bit CSPRNG randomizer required
    if ((load<u64>(zPtr) | load<u64>(zPtr + 8)) == 0) return 0;

    // 1. Strict `zip215: false` byte pre-check (non-malleable S < L, canonical R & A, no small-order A or R)
    if (!strictPrecheckEntry(sigPtr, pubPtr)) return 0;

    // 2. Strict canonical decompression of R_i
    if (!geFromBytesStrict(rPointsBase + <usize>i * PT_STRIDE, sigPtr)) return 0;

    // 3. Deduplicate A_i and decompress unique A_j once
    let slot: i32 = hashPubKey32(pubPtr, pkHashSeed);
    let aIdx: i32 = -1;
    while (true) {
      const idx: i32 = unchecked(PK_HT[slot]);
      if (idx == -1) {
        aIdx = uniqueA++;
        unchecked(PK_ORIG_PTR[aIdx] = <u32>pubPtr);
        unchecked(PK_HT[slot] = aIdx);
        if (!geFromBytesStrict(aPointsBase + <usize>aIdx * PT_STRIDE, pubPtr)) return 0;
        memory.fill(aScalarsBase + <usize>(aIdx << 5), 0, 32);
        break;
      }
      if (eq32(<usize>unchecked(PK_ORIG_PTR[idx]), pubPtr)) {
        aIdx = idx;
        break;
      }
      slot = (slot + 1) & PK_HT_MASK;
    }

    // 4. Challenge h_i = SHA-512(R_i || A_i || M_i) mod L
    sha512Ed25519Challenge(sigPtr, pubPtr, msgPtr, msgLen, shaOutPtr);
    scReduce64(shaOutPtr, SC_TMP_H);

    // 5. Accumulate c[aIdx] = (c[aIdx] + z_i * h_i) mod L
    const cPtr: usize = aScalarsBase + <usize>(aIdx << 5);
    scLoadU32(cPtr, SC_ACC_A);
    scMul128AddModL(SC_ACC_A, zPtr, SC_TMP_H);
    scStoreU32(cPtr, SC_ACC_A);

    // 6. Accumulate s_sum = (s_sum + z_i * S_i) mod L
    scLoadU32(sigPtr + 32, SC_TMP_S);
    scMul128AddModL(SC_S_SUM, zPtr, SC_TMP_S);
  }

  const lowBits = windowBits(count + uniqueA + 1);
  const highBits = windowBits(uniqueA + 1);
  // Widths 4..8 cover 130..136 bits for R and >=254 bits overall. Even with
  // incoming carry the final R digit is <= 2^(lowBits-2) + 1. A and B are
  // reduced mod L = 2^252 + O(2^125), so their last digit is <= 2^(highBits-2) + 1.
  // Both fit below half the radix, leaving no carry beyond the scratch slots.
  const lowCount = (128 / lowBits) + 1;
  const windows = lowCount + (253 - lowCount * lowBits) / highBits + 1;
  for (let i: i32 = 0; i < count; i++) {
    const zPtr = entriesPtr + <usize>(i * 120 + 96);
    recodeWindows(zPtr, 16, rDigitsBase + <usize>(i * 36), lowCount, lowCount, lowBits, highBits);
  }
  for (let j: i32 = 0; j < uniqueA; j++) {
    recodeWindows(aScalarsBase + <usize>(j << 5), 32, aDigitsBase + <usize>(j * 68), lowCount, windows, lowBits, highBits);
  }

  // Recode (-s_sum mod L) for basepoint B at slot `uniqueA`
  scNegModL(SC_NEG_S_SUM, SC_S_SUM);
  const bScalarBytes: usize = changetype<usize>(FE_TMP_BYTES);
  scStoreU32(bScalarBytes, SC_NEG_S_SUM);
  recodeWindows(bScalarBytes, 32, aDigitsBase + <usize>(uniqueA * 68), lowCount, windows, lowBits, highBits);

  // Pass 2: Signed-window Pippenger MSM from highest to lowest window
  // Computes Q = sum [z_i]R_i + sum [c_j]A_j + [-s_sum]B.
  const totalPtr: usize = changetype<usize>(PIPP_TOTAL);
  const runningPtr: usize = changetype<usize>(PIPP_RUNNING);
  const winSumPtr: usize = changetype<usize>(PIPP_WINSUM);
  const bucketsBase: usize = changetype<usize>(PIPP_BUCKETS);
  const usedBase: usize = changetype<usize>(PIPP_BUCKET_USED);
  const basePtPtr: usize = changetype<usize>(BASEPOINT_GE);

  geSetIdentity(totalPtr);

  for (let w: i32 = windows - 1; w >= 0; w--) {
    const width = w < lowCount ? lowBits : highBits;
    const half = 1 << (width - 1);
    // Horner evaluation shifts by the width of the digit about to be added.
    if (w < windows - 1) {
      for (let d: i32 = 0; d < width; d++) {
        geDouble(totalPtr, totalPtr);
      }
    }

    memory.fill(usedBase, 0, <usize>(half + 1));

    // Accumulate R_i in the lower windows
    if (w < lowCount) {
      for (let i: i32 = 0; i < count; i++) {
        const digit: i32 = <i32>load<i8>(rDigitsBase + <usize>(i * 36 + w));
        if (digit == 0) continue;
        const neg: bool = digit < 0;
        const bIdx: i32 = neg ? -digit : digit;
        const bPtr: usize = bucketsBase + <usize>bIdx * PT_STRIDE;
        const rPtr: usize = rPointsBase + <usize>i * PT_STRIDE;
        if (load<u8>(usedBase + <usize>bIdx) == 0) {
          store<u8>(usedBase + <usize>bIdx, 1);
          geCopyAffine(bPtr, rPtr, neg);
        } else {
          geAddMixed(bPtr, bPtr, rPtr, neg);
        }
      }
    }

    // Accumulate unique A_j
    for (let j: i32 = 0; j < uniqueA; j++) {
      const digit: i32 = <i32>load<i8>(aDigitsBase + <usize>(j * 68 + w));
      if (digit == 0) continue;
      const neg: bool = digit < 0;
      const bIdx: i32 = neg ? -digit : digit;
      const bPtr: usize = bucketsBase + <usize>bIdx * PT_STRIDE;
      const aPtr: usize = aPointsBase + <usize>j * PT_STRIDE;
      if (load<u8>(usedBase + <usize>bIdx) == 0) {
        store<u8>(usedBase + <usize>bIdx, 1);
        geCopyAffine(bPtr, aPtr, neg);
      } else {
        geAddMixed(bPtr, bPtr, aPtr, neg);
      }
    }

    // Accumulate basepoint B (digit at slot uniqueA)
    const bDigit: i32 = <i32>load<i8>(aDigitsBase + <usize>(uniqueA * 68 + w));
    if (bDigit != 0) {
      const neg: bool = bDigit < 0;
      const bIdx: i32 = neg ? -bDigit : bDigit;
      const bPtr: usize = bucketsBase + <usize>bIdx * PT_STRIDE;
      if (load<u8>(usedBase + <usize>bIdx) == 0) {
        store<u8>(usedBase + <usize>bIdx, 1);
        geCopyAffine(bPtr, basePtPtr, neg);
      } else {
        geAddMixed(bPtr, bPtr, basePtPtr, neg);
      }
    }

    // Pippenger running-sum reduction: sum_{b=1..half} b * bucket[b]
    let hasAny: bool = false;
    for (let b: i32 = half; b >= 1; b--) {
      if (load<u8>(usedBase + <usize>b) != 0) {
        const bPtr: usize = bucketsBase + <usize>b * PT_STRIDE;
        if (!hasAny) {
          memory.copy(runningPtr, bPtr, PT_STRIDE);
          memory.copy(winSumPtr, bPtr, PT_STRIDE);
          hasAny = true;
          continue;
        }
        geAdd(runningPtr, runningPtr, bPtr);
      }
      if (hasAny) {
        geAdd(winSumPtr, winSumPtr, runningPtr);
      }
    }
    if (hasAny) {
      geAdd(totalPtr, totalPtr, winSumPtr);
    }
  }

  return geIsIdentity(totalPtr) ? 1 : 0;
}
