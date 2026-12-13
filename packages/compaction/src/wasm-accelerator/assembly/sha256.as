// FIPS 180-4 SHA-256 in AssemblyScript WASM with zero allocations.
// Used by the coarse-grained columnar archive packer to authenticate vertex preimage digests
// (`hashDomain("ts-drp/vertex/v3", preimage)`) inside a single WASM call.

const SHA256_K: StaticArray<u32> = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

// "DRP\0" + u32be(16) + "ts-drp/vertex/v3" (24 bytes)
const VERTEX_DOMAIN_PREFIX: StaticArray<u8> = [
  0x44, 0x52, 0x50, 0x00, 0x00, 0x00, 0x00, 0x10,
  0x74, 0x73, 0x2d, 0x64, 0x72, 0x70, 0x2f, 0x76,
  0x65, 0x72, 0x74, 0x65, 0x78, 0x2f, 0x76, 0x33,
];

const SHA256_W = new StaticArray<u32>(64);
const SHA256_BLOCK = new StaticArray<u8>(64);
const SHA256_STATE = new StaticArray<u32>(8);

@inline
function loadU32BE(ptr: usize): u32 {
  return bswap<u32>(load<u32>(ptr));
}

@inline
function storeU32BE(ptr: usize, v: u32): void {
  store<u32>(ptr, bswap<u32>(v));
}

function sha256Compress(blockPtr: usize): void {
  for (let i: i32 = 0; i < 16; i++) {
    unchecked(SHA256_W[i] = loadU32BE(blockPtr + <usize>(i << 2)));
  }
  for (let i: i32 = 16; i < 64; i++) {
    const w15: u32 = unchecked(SHA256_W[i - 15]);
    const w2: u32 = unchecked(SHA256_W[i - 2]);
    const s0: u32 = rotr<u32>(w15, 7) ^ rotr<u32>(w15, 18) ^ (w15 >>> 3);
    const s1: u32 = rotr<u32>(w2, 17) ^ rotr<u32>(w2, 19) ^ (w2 >>> 10);
    unchecked(SHA256_W[i] = unchecked(SHA256_W[i - 16]) + s0 + unchecked(SHA256_W[i - 7]) + s1);
  }

  let a: u32 = unchecked(SHA256_STATE[0]);
  let b: u32 = unchecked(SHA256_STATE[1]);
  let c: u32 = unchecked(SHA256_STATE[2]);
  let d: u32 = unchecked(SHA256_STATE[3]);
  let e: u32 = unchecked(SHA256_STATE[4]);
  let f: u32 = unchecked(SHA256_STATE[5]);
  let g: u32 = unchecked(SHA256_STATE[6]);
  let h: u32 = unchecked(SHA256_STATE[7]);

  for (let i: i32 = 0; i < 64; i++) {
    const S1: u32 = rotr<u32>(e, 6) ^ rotr<u32>(e, 11) ^ rotr<u32>(e, 25);
    const ch: u32 = (e & f) ^ ((~e) & g);
    const temp1: u32 = h + S1 + ch + unchecked(SHA256_K[i]) + unchecked(SHA256_W[i]);
    const S0: u32 = rotr<u32>(a, 2) ^ rotr<u32>(a, 13) ^ rotr<u32>(a, 22);
    const maj: u32 = (a & b) ^ (a & c) ^ (b & c);
    const temp2: u32 = S0 + maj;

    h = g;
    g = f;
    f = e;
    e = d + temp1;
    d = c;
    c = b;
    b = a;
    a = temp1 + temp2;
  }

  unchecked(SHA256_STATE[0] += a);
  unchecked(SHA256_STATE[1] += b);
  unchecked(SHA256_STATE[2] += c);
  unchecked(SHA256_STATE[3] += d);
  unchecked(SHA256_STATE[4] += e);
  unchecked(SHA256_STATE[5] += f);
  unchecked(SHA256_STATE[6] += g);
  unchecked(SHA256_STATE[7] += h);
}

/**
 * Computes SHA-256(VERTEX_DOMAIN_PREFIX || u64be(preimageLen) || preimage[0..preimageLen))
 * into 32 bytes at `out32Ptr`.
 */
export function hashVertexPreimage32(preimagePtr: usize, preimageLen: i32, out32Ptr: usize): void {
  unchecked(SHA256_STATE[0] = 0x6a09e667);
  unchecked(SHA256_STATE[1] = 0xbb67ae85);
  unchecked(SHA256_STATE[2] = 0x3c6ef372);
  unchecked(SHA256_STATE[3] = 0xa54ff53a);
  unchecked(SHA256_STATE[4] = 0x510e527f);
  unchecked(SHA256_STATE[5] = 0x9b05688c);
  unchecked(SHA256_STATE[6] = 0x1f83d9ab);
  unchecked(SHA256_STATE[7] = 0x5be0cd19);

  const blkPtr: usize = changetype<usize>(SHA256_BLOCK);
  // First 32 bytes of block 0: 24-byte domain prefix + 8-byte u64be(preimageLen)
  memory.copy(blkPtr, changetype<usize>(VERTEX_DOMAIN_PREFIX), 24);
  storeU32BE(blkPtr + 24, 0);
  storeU32BE(blkPtr + 28, <u32>preimageLen);

  let pos: i32 = 0;
  let bufLen: i32 = 32;

  if (preimageLen >= 32) {
    memory.copy(blkPtr + 32, preimagePtr, 32);
    sha256Compress(blkPtr);
    pos = 32;
    bufLen = 0;
    while (pos + 64 <= preimageLen) {
      sha256Compress(preimagePtr + <usize>pos);
      pos += 64;
    }
  }

  const rem: i32 = preimageLen - pos;
  if (rem > 0) {
    memory.copy(blkPtr + <usize>bufLen, preimagePtr + <usize>pos, <usize>rem);
    bufLen += rem;
  }

  // Padding
  store<u8>(blkPtr + <usize>bufLen, 0x80);
  bufLen++;
  if (bufLen > 56) {
    memory.fill(blkPtr + <usize>bufLen, 0, <usize>(64 - bufLen));
    sha256Compress(blkPtr);
    bufLen = 0;
  }
  memory.fill(blkPtr + <usize>bufLen, 0, <usize>(56 - bufLen));

  const totalBits: u64 = (<u64>(preimageLen + 32)) << 3;
  storeU32BE(blkPtr + 56, <u32>(totalBits >>> 32));
  storeU32BE(blkPtr + 60, <u32>(totalBits & 0xffffffff));
  sha256Compress(blkPtr);

  for (let i: i32 = 0; i < 8; i++) {
    storeU32BE(out32Ptr + <usize>(i << 2), unchecked(SHA256_STATE[i]));
  }
}
