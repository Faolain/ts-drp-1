// FIPS 180-4 SHA-512 in AssemblyScript WASM with zero allocations.
// Used by the coarse-grained batch Ed25519 verifier to compute `SHA-512(R || A || M)`.

const SHA512_K: StaticArray<u64> = [
  0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc,
  0x3956c25bf348b538, 0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118,
  0xd807aa98a3030242, 0x12835b0145706fbe, 0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2,
  0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235, 0xc19bf174cf692694,
  0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65,
  0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5,
  0x983e5152ee66dfab, 0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4,
  0xc6e00bf33da88fc2, 0xd5a79147930aa725, 0x06ca6351e003826f, 0x142929670a0e6e70,
  0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed, 0x53380d139d95b3df,
  0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
  0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30,
  0xd192e819d6ef5218, 0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8,
  0x19a4c116b8d2d0c8, 0x1e376c085141ab53, 0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8,
  0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373, 0x682e6ff3d6b2b8a3,
  0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec,
  0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b,
  0xca273eceea26619c, 0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178,
  0x06f067aa72176fba, 0x0a637dc5a2c898a6, 0x113f9804bef90dae, 0x1b710b35131c471b,
  0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc, 0x431d67c49c100d4c,
  0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817,
];

const SHA512_W = new StaticArray<u64>(80);
const SHA512_BLK = new StaticArray<u8>(128);
const SHA512_H = new StaticArray<u64>(8);

@inline
function loadU64BE(ptr: usize): u64 {
  return bswap<u64>(load<u64>(ptr));
}

@inline
function storeU64BE(ptr: usize, v: u64): void {
  store<u64>(ptr, bswap<u64>(v));
}

function sha512Compress(blockPtr: usize): void {
  for (let i: i32 = 0; i < 16; i++) {
    unchecked(SHA512_W[i] = loadU64BE(blockPtr + <usize>(i << 3)));
  }
  for (let i: i32 = 16; i < 80; i++) {
    const w15: u64 = unchecked(SHA512_W[i - 15]);
    const w2: u64 = unchecked(SHA512_W[i - 2]);
    const s0: u64 = rotr<u64>(w15, 1) ^ rotr<u64>(w15, 8) ^ (w15 >>> 7);
    const s1: u64 = rotr<u64>(w2, 19) ^ rotr<u64>(w2, 61) ^ (w2 >>> 6);
    unchecked(SHA512_W[i] = unchecked(SHA512_W[i - 16]) + s0 + unchecked(SHA512_W[i - 7]) + s1);
  }

  let a: u64 = unchecked(SHA512_H[0]);
  let b: u64 = unchecked(SHA512_H[1]);
  let c: u64 = unchecked(SHA512_H[2]);
  let d: u64 = unchecked(SHA512_H[3]);
  let e: u64 = unchecked(SHA512_H[4]);
  let f: u64 = unchecked(SHA512_H[5]);
  let g: u64 = unchecked(SHA512_H[6]);
  let h: u64 = unchecked(SHA512_H[7]);

  for (let i: i32 = 0; i < 80; i++) {
    const S1: u64 = rotr<u64>(e, 14) ^ rotr<u64>(e, 18) ^ rotr<u64>(e, 41);
    const ch: u64 = (e & f) ^ ((~e) & g);
    const temp1: u64 = h + S1 + ch + unchecked(SHA512_K[i]) + unchecked(SHA512_W[i]);
    const S0: u64 = rotr<u64>(a, 28) ^ rotr<u64>(a, 34) ^ rotr<u64>(a, 39);
    const maj: u64 = (a & b) ^ (a & c) ^ (b & c);
    const temp2: u64 = S0 + maj;

    h = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  unchecked(SHA512_H[0] += a);
  unchecked(SHA512_H[1] += b);
  unchecked(SHA512_H[2] += c);
  unchecked(SHA512_H[3] += d);
  unchecked(SHA512_H[4] += e);
  unchecked(SHA512_H[5] += f);
  unchecked(SHA512_H[6] += g);
  unchecked(SHA512_H[7] += h);
}

/**
 * Computes SHA-512(r32 || a32 || msg[0..msgLen)) into 64 bytes at `out64Ptr`.
 */
export function sha512Ed25519Challenge(r32Ptr: usize, a32Ptr: usize, msgPtr: usize, msgLen: i32, out64Ptr: usize): void {
  unchecked(SHA512_H[0] = 0x6a09e667f3bcc908);
  unchecked(SHA512_H[1] = 0xbb67ae8584caa73b);
  unchecked(SHA512_H[2] = 0x3c6ef372fe94f82b);
  unchecked(SHA512_H[3] = 0xa54ff53a5f1d36f1);
  unchecked(SHA512_H[4] = 0x510e527fade682d1);
  unchecked(SHA512_H[5] = 0x9b05688c2b3e6c1f);
  unchecked(SHA512_H[6] = 0x1f83d9abfb41bd6b);
  unchecked(SHA512_H[7] = 0x5be0cd19137e2179);

  const blkPtr: usize = changetype<usize>(SHA512_BLK);
  memory.copy(blkPtr, r32Ptr, 32);
  memory.copy(blkPtr + 32, a32Ptr, 32);

  let pos: i32 = 0;
  let bufLen: i32 = 64;

  if (msgLen >= 64) {
    memory.copy(blkPtr + 64, msgPtr, 64);
    sha512Compress(blkPtr);
    pos = 64;
    bufLen = 0;
    while (pos + 128 <= msgLen) {
      sha512Compress(msgPtr + <usize>pos);
      pos += 128;
    }
  }

  const rem: i32 = msgLen - pos;
  if (rem > 0) {
    memory.copy(blkPtr + <usize>bufLen, msgPtr + <usize>pos, <usize>rem);
    bufLen += rem;
  }

  store<u8>(blkPtr + <usize>bufLen, 0x80);
  bufLen++;
  if (bufLen > 112) {
    memory.fill(blkPtr + <usize>bufLen, 0, <usize>(128 - bufLen));
    sha512Compress(blkPtr);
    bufLen = 0;
  }
  memory.fill(blkPtr + <usize>bufLen, 0, <usize>(112 - bufLen));

  const totalBits: u64 = (<u64>(msgLen + 64)) << 3;
  storeU64BE(blkPtr + 112, 0);
  storeU64BE(blkPtr + 120, totalBits);
  sha512Compress(blkPtr);

  for (let i: i32 = 0; i < 8; i++) {
    storeU64BE(out64Ptr + <usize>(i << 3), unchecked(SHA512_H[i]));
  }
}
