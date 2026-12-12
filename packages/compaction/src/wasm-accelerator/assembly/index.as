// Coarse-Grained Bulk WASM Accelerator Entrypoint
// Exports:
//   - Bounded linear-memory scratch manager (`getScratchBase`, `ensureScratchBytes`)
//   - Deterministic RFC 1951 raw-deflate (`deflateRawFixedWasm`)
//   - Domain-separated SHA-256 for reconstructed archive vertices (`hashVertexPreimage32`)
//   - Coarse single-call columnar archive packer + deflate (`packColumnarSegmentWasm`, `getLastUncompressedBodyLen`)
//   - Coarse single-call strict `zip215: false` Ed25519 batch verifier (`verifyEd25519BatchWasm`)

import { initDeflateTables } from "./deflate-raw";
export { deflateRawFixedWasm, initDeflateTables } from "./deflate-raw";
export {
  getLastUncompressedBodyLen,
  MAX_WASM_PACK_RECORDS,
  PACK_ERR_DIGEST_MISMATCH,
  PACK_ERR_FALLBACK_TO_TS,
  PACK_ERR_INVALID_ARGS,
  PACK_ERR_MAX_DECOMP_EXCEEDED,
  packColumnarSegmentWasm,
} from "./columnar-pack";
export { hashVertexPreimage32 } from "./sha256";
export { MAX_WASM_ED25519_BATCH, verifyEd25519BatchWasm } from "./ed25519-batch";

// Hard ceiling on linear memory: 512 pages = 32 MiB (strictly enforces bounded linear-memory safety).
const MAX_LINEAR_MEMORY_PAGES: i32 = 512;
const PAGE_BYTES: i32 = 65536;

// Lazily anchored strictly AFTER all module-level StaticArray startup allocations in stub runtime.
let scratchBasePtr: usize = 0;

export function getScratchBase(): usize {
  if (scratchBasePtr == 0) {
    initDeflateTables();
    // Allocate a 64-byte guard after all startup StaticArrays; zero heap allocations occur after this.
    const top: usize = heap.alloc(64);
    scratchBasePtr = (top + 127) & ~(<usize>63);
  }
  return scratchBasePtr;
}

/**
 * Ensures at least `neededBytes` are available starting at `getScratchBase()` without exceeding
 * `maxAllowedBytes` or `MAX_LINEAR_MEMORY_PAGES` (32 MiB).
 * Returns the aligned scratch base pointer (> 0) on success, or `0` if bounds are exceeded.
 */
export function ensureScratchBytes(neededBytes: i32, maxAllowedBytes: i32): usize {
  if (neededBytes < 0 || maxAllowedBytes < 0 || neededBytes > maxAllowedBytes) {
    return 0;
  }
  const base: usize = getScratchBase();
  const endPos: u64 = <u64>base + <u64>neededBytes;
  const maxBytes: u64 = <u64>MAX_LINEAR_MEMORY_PAGES * <u64>PAGE_BYTES;
  if (endPos > maxBytes) {
    return 0;
  }
  const curPages: i32 = memory.size();
  const curBytes: u64 = <u64>curPages * <u64>PAGE_BYTES;
  if (endPos > curBytes) {
    const reqPages: i32 = <i32>((endPos + <u64>(PAGE_BYTES - 1)) / <u64>PAGE_BYTES);
    if (reqPages > MAX_LINEAR_MEMORY_PAGES) return 0;
    const prev: i32 = memory.grow(reqPages - curPages);
    if (prev < 0) return 0;
  }
  return base;
}
