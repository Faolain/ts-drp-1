// Wave 4 Rank 13 formal model: Coarse-grained bulk WASM accelerator equivalence & soundness
// (Columnar archive RFC 1951 deflate-raw + bulk batch Ed25519 strict `zip215: false` verifier).
//
// Models `packages/compaction/src/wasm-accelerator/`, `archive-columnar.ts`,
// `archive-availability.ts`, and `archive.ts`:
//   - Bit-exact cross-runtime determinism (`invBitExactDeflateParity`): for every segment input,
//     the coarse single-call WASM `deflateRaw` kernel produces the EXACT same byte array — and
//     therefore identical `chunkDigest`, `segmentDigest`, and RFC 9162 `archiveIndexRoot` — as
//     pure-TS `deflateRawPure`, falling back seamlessly to pure-TS when WASM is unavailable or
//     fails instantiation;
//   - Strict `zip215: false` non-malleability preservation (`invBatchVerifyStrictSoundness`):
//     every `(pubkey, sig)` entry in a batch MUST pass strict canonical point encoding (`y < p`,
//     canonical `x = 0` sign bit), small-order torsion exclusion, and canonical `S < L` pre-checks
//     BEFORE batch MSM verification. Batch acceptance holds ONLY when all N signatures are strictly
//     valid under `zip215: false`. On ANY batch failure (including 1 poisoned signature out of N),
//     mandatory per-signature strict fallback identifies the exact failing index/indices without
//     ever accepting a forged, malleable, or small-order signature;
//   - Bounded linear-memory safety (`invBoundedWasmScratchMemory`): WASM linear-memory scratch
//     allocation is strictly bounded against `MAX_INPUT_BYTES` / `MAX_BATCH_SIZE` BEFORE any
//     linear-memory copy or growth, defending against OOM / zip-bomb crashes.
//
// Apalache-friendly encoding:
//   - Flat fixed-domain maps, strictly base-separated linear commitments (zero nonlinear ops);
//   - Proved unboundedly for all depths via Apalache `--inductive-invariant` (`inductiveSafety`),
//     plus 4 `expect: "violation"` mutants in both PR simulation and Nightly Apalache verify.
//
// Invariants:
//   invBitExactDeflateParity       - WASM deflate-raw and pure-TS fallback produce identical digests & Merkle root;
//   invBatchVerifyStrictSoundness  - strict zip215:false pre-checks + exact fallback on batch reject;
//   invBoundedWasmScratchMemory    - WASM linear-memory scratch never exceeds configured caps.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   stepSkipNonMalleablePrecheckMutant - skips S < L / small-order pre-check -> breaks invBatchVerifyStrictSoundness;
//   stepAcceptOnBatchRejectMutant      - accepts batch without per-sig fallback -> breaks invBatchVerifyStrictSoundness;
//   stepDivergentDeflateOutputMutant   - WASM emits non-identical deflate bytes -> breaks invBitExactDeflateParity;
//   stepUnboundedWasmAllocMutant       - skips linear-memory cap check -> breaks invBoundedWasmScratchMemory.
module bulkWasmAcceleratorEquivalence {
  pure val SEGS = Set(0, 1, 2)
  pure val SEG_LIST = [0, 1, 2]
  pure val INPUT_VALS = Set(1, 2, 3)
  pure val VALID_INPUT_SIZES = Set(1, 2, 3)
  pure val ALL_INPUT_SIZES = Set(1, 2, 3, 4)
  pure val MAX_INPUT_BYTES = 3
  pure val MAX_BATCH_SIZE = 3
  pure val MAX_SCRATCH_UNITS = 3
  pure val ALL_BATCH_SIZES = Set(1, 2, 3, 4)

  // Signature classification for strict `zip215: false` batch verification.
  pure val SIG_VALID = 0
  pure val SIG_BAD_EQ = 1
  pure val SIG_MALLEABLE_S = 2
  pure val SIG_SMALL_ORDER = 3
  pure val SIG_KINDS = Set(0, 1, 2, 3)

  pure val EMPTY_ROOT = 1

  // Strictly injective linear abstractions for deterministic deflate-raw output & Merkle root.
  pure def pureDeflateOut(inp: int, sz: int): int = 10 * inp + sz

  pure def chunkDigestOf(s: int, deflateOut: int): int = 100 * s + deflateOut

  pure def merkleRootOf(committed: int -> bool, digests: int -> int): int =
    SEG_LIST.foldl(EMPTY_ROOT, (acc, s) =>
      if (committed.get(s)) (1000 * acc + digests.get(s)) else acc
    )

  pure def isStrictValidSig(k: int): bool = k == SIG_VALID

  pure def passesStrictPrecheck(k: int): bool =
    k != SIG_MALLEABLE_S and k != SIG_SMALL_ORDER

  pure def slotKind(slot: int, k0: int, k1: int, k2: int): int =
    if (slot == 0) k0 else if (slot == 1) k1 else k2

  // Runtime availability & bounded linear-memory scratch state.
  var wasmAvailable: bool
  var wasmScratchUnits: int

  // Committed archive segment parity state (actual vs pure-TS reference oracle).
  var segCommitted: int -> bool
  var segInputVal: int -> int
  var segInputSize: int -> int
  var segChunkDigest: int -> int
  var segPureDigest: int -> int
  var archiveIndexRoot: int
  var pureArchiveIndexRoot: int

  // Ghost safety violation flags & non-vacuity witness counters.
  var deflateParityBroken: bool
  var strictSoundnessBroken: bool
  var scratchBoundBroken: bool
  var wasmDeflateOkCount: int
  var tsFallbackOkCount: int
  var batchAcceptOkCount: int
  var batchPoisonFallbackCount: int
  var overLimitRejectedCount: int

  action init = all {
    wasmAvailable' = true,
    wasmScratchUnits' = 0,
    segCommitted' = SEGS.mapBy(_ => false),
    segInputVal' = SEGS.mapBy(_ => 0),
    segInputSize' = SEGS.mapBy(_ => 0),
    segChunkDigest' = SEGS.mapBy(_ => 0),
    segPureDigest' = SEGS.mapBy(_ => 0),
    archiveIndexRoot' = EMPTY_ROOT,
    pureArchiveIndexRoot' = EMPTY_ROOT,
    deflateParityBroken' = false,
    strictSoundnessBroken' = false,
    scratchBoundBroken' = false,
    wasmDeflateOkCount' = 0,
    tsFallbackOkCount' = 0,
    batchAcceptOkCount' = 0,
    batchPoisonFallbackCount' = 0,
    overLimitRejectedCount' = 0,
  }

  // Runtime environment toggle: models WASM enabled vs unavailable / instantiation failure fallback.
  action toggleWasmAvailability(avail: bool): bool = all {
    avail.in(Bool),
    wasmAvailable' = avail,
    wasmScratchUnits' = if (avail) wasmScratchUnits else 0,
    segCommitted' = segCommitted,
    segInputVal' = segInputVal,
    segInputSize' = segInputSize,
    segChunkDigest' = segChunkDigest,
    segPureDigest' = segPureDigest,
    archiveIndexRoot' = archiveIndexRoot,
    pureArchiveIndexRoot' = pureArchiveIndexRoot,
    deflateParityBroken' = deflateParityBroken,
    strictSoundnessBroken' = strictSoundnessBroken,
    scratchBoundBroken' = scratchBoundBroken,
    wasmDeflateOkCount' = wasmDeflateOkCount,
    tsFallbackOkCount' = tsFallbackOkCount,
    batchAcceptOkCount' = batchAcceptOkCount,
    batchPoisonFallbackCount' = batchPoisonFallbackCount,
    overLimitRejectedCount' = overLimitRejectedCount,
  }

  // Coarse-grained single-call segment deflate-raw (WASM slab when available, else pure-TS fallback).
  action compressSegment(mode: str, s: int, inp: int, sz: int): bool = all {
    s.in(SEGS),
    inp.in(INPUT_VALS),
    sz.in(ALL_INPUT_SIZES),
    not(segCommitted.get(s)),
    val overLimit = (sz > MAX_INPUT_BYTES)
    if (overLimit) {
      all {
        if (mode == "unboundedWasmAlloc" and wasmAvailable) {
          all {
            wasmScratchUnits' = sz,
            scratchBoundBroken' = true,
            overLimitRejectedCount' = overLimitRejectedCount,
          }
        } else {
          all {
            wasmScratchUnits' = wasmScratchUnits,
            scratchBoundBroken' = scratchBoundBroken,
            overLimitRejectedCount' =
              if (overLimitRejectedCount < 2) overLimitRejectedCount + 1 else overLimitRejectedCount,
          }
        },
        wasmAvailable' = wasmAvailable,
        segCommitted' = segCommitted,
        segInputVal' = segInputVal,
        segInputSize' = segInputSize,
        segChunkDigest' = segChunkDigest,
        segPureDigest' = segPureDigest,
        archiveIndexRoot' = archiveIndexRoot,
        pureArchiveIndexRoot' = pureArchiveIndexRoot,
        deflateParityBroken' = deflateParityBroken,
        strictSoundnessBroken' = strictSoundnessBroken,
        wasmDeflateOkCount' = wasmDeflateOkCount,
        tsFallbackOkCount' = tsFallbackOkCount,
        batchAcceptOkCount' = batchAcceptOkCount,
        batchPoisonFallbackCount' = batchPoisonFallbackCount,
      }
    } else {
      val pureOut = pureDeflateOut(inp, sz)
      val actualOut =
        if (wasmAvailable and mode == "divergentDeflateOutput") pureOut + 1
        else pureOut
      val pureDig = chunkDigestOf(s, pureOut)
      val actualDig = chunkDigestOf(s, actualOut)
      val nextCommitted = segCommitted.set(s, true)
      val nextChunkDigest = segChunkDigest.set(s, actualDig)
      val nextPureDigest = segPureDigest.set(s, pureDig)
      all {
        wasmAvailable' = wasmAvailable,
        wasmScratchUnits' = if (wasmAvailable) sz else 0,
        segCommitted' = nextCommitted,
        segInputVal' = segInputVal.set(s, inp),
        segInputSize' = segInputSize.set(s, sz),
        segChunkDigest' = nextChunkDigest,
        segPureDigest' = nextPureDigest,
        archiveIndexRoot' = merkleRootOf(nextCommitted, nextChunkDigest),
        pureArchiveIndexRoot' = merkleRootOf(nextCommitted, nextPureDigest),
        deflateParityBroken' = (deflateParityBroken or actualOut != pureOut),
        strictSoundnessBroken' = strictSoundnessBroken,
        scratchBoundBroken' = scratchBoundBroken,
        wasmDeflateOkCount' =
          if (wasmAvailable and actualOut == pureOut and wasmDeflateOkCount < 2)
            wasmDeflateOkCount + 1
          else wasmDeflateOkCount,
        tsFallbackOkCount' =
          if (not(wasmAvailable) and actualOut == pureOut and tsFallbackOkCount < 2)
            tsFallbackOkCount + 1
          else tsFallbackOkCount,
        batchAcceptOkCount' = batchAcceptOkCount,
        batchPoisonFallbackCount' = batchPoisonFallbackCount,
        overLimitRejectedCount' = overLimitRejectedCount,
      }
    },
  }

  // Coarse-grained single-call batch Ed25519 verification under strict `zip215: false` semantics
  // with mandatory per-signature fallback on any batch rejection.
  action verifySignatureBatch(mode: str, batchSize: int, k0: int, k1: int, k2: int): bool = all {
    batchSize.in(ALL_BATCH_SIZES),
    k0.in(SIG_KINDS),
    k1.in(SIG_KINDS),
    k2.in(SIG_KINDS),
    val overLimit = (batchSize > MAX_BATCH_SIZE)
    if (overLimit) {
      all {
        if (mode == "unboundedWasmAlloc" and wasmAvailable) {
          all {
            wasmScratchUnits' = batchSize,
            scratchBoundBroken' = true,
            overLimitRejectedCount' = overLimitRejectedCount,
          }
        } else {
          all {
            wasmScratchUnits' = wasmScratchUnits,
            scratchBoundBroken' = scratchBoundBroken,
            overLimitRejectedCount' =
              if (overLimitRejectedCount < 2) overLimitRejectedCount + 1 else overLimitRejectedCount,
          }
        },
        wasmAvailable' = wasmAvailable,
        segCommitted' = segCommitted,
        segInputVal' = segInputVal,
        segInputSize' = segInputSize,
        segChunkDigest' = segChunkDigest,
        segPureDigest' = segPureDigest,
        archiveIndexRoot' = archiveIndexRoot,
        pureArchiveIndexRoot' = pureArchiveIndexRoot,
        deflateParityBroken' = deflateParityBroken,
        strictSoundnessBroken' = strictSoundnessBroken,
        wasmDeflateOkCount' = wasmDeflateOkCount,
        tsFallbackOkCount' = tsFallbackOkCount,
        batchAcceptOkCount' = batchAcceptOkCount,
        batchPoisonFallbackCount' = batchPoisonFallbackCount,
      }
    } else {
      val activeSlots = SEGS.filter(i => i < batchSize)
      val allStrictValid = activeSlots.forall(i => isStrictValidSig(slotKind(i, k0, k1, k2)))
      val allPassPrecheck = activeSlots.forall(i => passesStrictPrecheck(slotKind(i, k0, k1, k2)))
      // Cofactored / un-prechecked batch equation could accept malleable S+L or small-order torsion points.
      val allPassCofactoredOnly = activeSlots.forall(i => slotKind(i, k0, k1, k2) != SIG_BAD_EQ)
      val batchAccepted =
        if (mode == "skipNonMalleablePrecheck") allPassCofactoredOnly
        else if (mode == "acceptOnBatchReject") true
        else (allPassPrecheck and allStrictValid)
      // On batch accept, all active entries are accepted; on batch reject, mandatory per-sig strict fallback runs.
      val soundnessMismatch =
        activeSlots.exists(i => {
          val k = slotKind(i, k0, k1, k2)
          val reported = if (batchAccepted) true else isStrictValidSig(k)
          reported != isStrictValidSig(k)
        })
      all {
        wasmAvailable' = wasmAvailable,
        wasmScratchUnits' = if (wasmAvailable) batchSize else 0,
        segCommitted' = segCommitted,
        segInputVal' = segInputVal,
        segInputSize' = segInputSize,
        segChunkDigest' = segChunkDigest,
        segPureDigest' = segPureDigest,
        archiveIndexRoot' = archiveIndexRoot,
        pureArchiveIndexRoot' = pureArchiveIndexRoot,
        deflateParityBroken' = deflateParityBroken,
        strictSoundnessBroken' = (strictSoundnessBroken or soundnessMismatch),
        scratchBoundBroken' = scratchBoundBroken,
        wasmDeflateOkCount' = wasmDeflateOkCount,
        tsFallbackOkCount' = tsFallbackOkCount,
        batchAcceptOkCount' =
          if (batchAccepted and allStrictValid and not(soundnessMismatch) and batchAcceptOkCount < 2)
            batchAcceptOkCount + 1
          else batchAcceptOkCount,
        batchPoisonFallbackCount' =
          if (not(batchAccepted) and not(allStrictValid) and not(soundnessMismatch) and batchPoisonFallbackCount < 2)
            batchPoisonFallbackCount + 1
          else batchPoisonFallbackCount,
        overLimitRejectedCount' = overLimitRejectedCount,
      }
    },
  }

  action stay = all {
    wasmAvailable' = wasmAvailable,
    wasmScratchUnits' = wasmScratchUnits,
    segCommitted' = segCommitted,
    segInputVal' = segInputVal,
    segInputSize' = segInputSize,
    segChunkDigest' = segChunkDigest,
    segPureDigest' = segPureDigest,
    archiveIndexRoot' = archiveIndexRoot,
    pureArchiveIndexRoot' = pureArchiveIndexRoot,
    deflateParityBroken' = deflateParityBroken,
    strictSoundnessBroken' = strictSoundnessBroken,
    scratchBoundBroken' = scratchBoundBroken,
    wasmDeflateOkCount' = wasmDeflateOkCount,
    tsFallbackOkCount' = tsFallbackOkCount,
    batchAcceptOkCount' = batchAcceptOkCount,
    batchPoisonFallbackCount' = batchPoisonFallbackCount,
    overLimitRejectedCount' = overLimitRejectedCount,
  }

  action stepWith(mode: str): bool = any {
    { nondet avail = Bool.oneOf()
      toggleWasmAvailability(avail) },
    { nondet s = SEGS.oneOf()
      nondet inp = INPUT_VALS.oneOf()
      nondet sz = ALL_INPUT_SIZES.oneOf()
      compressSegment(mode, s, inp, sz) },
    { nondet bs = ALL_BATCH_SIZES.oneOf()
      nondet k0 = SIG_KINDS.oneOf()
      nondet k1 = SIG_KINDS.oneOf()
      nondet k2 = SIG_KINDS.oneOf()
      verifySignatureBatch(mode, bs, k0, k1, k2) },
    stay,
  }

  action step = stepWith("sound")
  action stepSkipNonMalleablePrecheckMutant = stepWith("skipNonMalleablePrecheck")
  action stepAcceptOnBatchRejectMutant = stepWith("acceptOnBatchReject")
  action stepDivergentDeflateOutputMutant = stepWith("divergentDeflateOutput")
  action stepUnboundedWasmAllocMutant = stepWith("unboundedWasmAlloc")

  // ---- Safety invariants ----
  // 1. Bit-exact cross-runtime determinism for deflate-raw -> chunkDigest -> archiveIndexRoot.
  val invBitExactDeflateParity: bool = all {
    not(deflateParityBroken),
    archiveIndexRoot == pureArchiveIndexRoot,
    archiveIndexRoot == merkleRootOf(segCommitted, segChunkDigest),
    pureArchiveIndexRoot == merkleRootOf(segCommitted, segPureDigest),
    SEGS.forall(s =>
      segCommitted.get(s) implies all {
        segChunkDigest.get(s) == segPureDigest.get(s),
        segPureDigest.get(s) == chunkDigestOf(s, pureDeflateOut(segInputVal.get(s), segInputSize.get(s))),
      }
    ),
  }

  // 2. Strict `zip215: false` non-malleable batch verification soundness & exact fallback.
  val invBatchVerifyStrictSoundness: bool = not(strictSoundnessBroken)

  // 3. Strictly bounded WASM linear-memory scratch allocation.
  val invBoundedWasmScratchMemory: bool = all {
    not(scratchBoundBroken),
    wasmScratchUnits >= 0,
    wasmScratchUnits <= MAX_SCRATCH_UNITS,
  }

  val safety: bool = all {
    invBitExactDeflateParity,
    invBatchVerifyStrictSoundness,
    invBoundedWasmScratchMemory,
  }

  // Unbounded inductive invariant proved by Apalache (`maxSteps: 1`) for all depths 0..infinity.
  val inductiveSafety: bool = all {
    wasmAvailable.in(Bool),
    wasmScratchUnits.in(0.to(MAX_SCRATCH_UNITS)),
    segCommitted.in(SEGS.setOfMaps(Bool)),
    segInputVal.in(SEGS.setOfMaps(0.to(3))),
    segInputSize.in(SEGS.setOfMaps(0.to(MAX_INPUT_BYTES))),
    segChunkDigest.in(SEGS.setOfMaps(Int)),
    segPureDigest.in(SEGS.setOfMaps(Int)),
    archiveIndexRoot.in(Int),
    pureArchiveIndexRoot.in(Int),
    deflateParityBroken.in(Bool),
    strictSoundnessBroken.in(Bool),
    scratchBoundBroken.in(Bool),
    wasmDeflateOkCount.in(0.to(2)),
    tsFallbackOkCount.in(0.to(2)),
    batchAcceptOkCount.in(0.to(2)),
    batchPoisonFallbackCount.in(0.to(2)),
    overLimitRejectedCount.in(0.to(2)),
    SEGS.forall(s =>
      if (segCommitted.get(s)) all {
        segInputVal.get(s).in(INPUT_VALS),
        segInputSize.get(s).in(VALID_INPUT_SIZES),
      } else all {
        segInputVal.get(s) == 0,
        segInputSize.get(s) == 0,
        segChunkDigest.get(s) == 0,
        segPureDigest.get(s) == 0,
      }
    ),
    safety,
  }

  // ---- Non-vacuity witnesses ----
  val witnessWasmDeflateBitExactAndFallback: bool = all {
    wasmDeflateOkCount >= 1,
    tsFallbackOkCount >= 1,
  }

  val witnessBatchVerifyAllValidAndPoisonFallback: bool = all {
    batchAcceptOkCount >= 1,
    batchPoisonFallbackCount >= 1,
  }

  val witnessOverLimitRejected: bool = overLimitRejectedCount >= 1

  // ---- Deterministic unit runs ----
  run soundWasmDeflateAndFallbackParityTest =
    init
      .then(compressSegment("sound", 0, 1, 2))
      .then(toggleWasmAvailability(false))
      .then(compressSegment("sound", 1, 2, 3))
      .then(toggleWasmAvailability(true))
      .then(compressSegment("sound", 2, 3, 4))
      .expect(safety and witnessWasmDeflateBitExactAndFallback and witnessOverLimitRejected)

  run soundBatchVerifyAndPoisonFallbackTest =
    init
      .then(verifySignatureBatch("sound", 3, SIG_VALID, SIG_VALID, SIG_VALID))
      .then(verifySignatureBatch("sound", 3, SIG_VALID, SIG_BAD_EQ, SIG_VALID))
      .then(verifySignatureBatch("sound", 3, SIG_VALID, SIG_MALLEABLE_S, SIG_SMALL_ORDER))
      .then(verifySignatureBatch("sound", 4, SIG_VALID, SIG_VALID, SIG_VALID))
      .expect(safety and witnessBatchVerifyAllValidAndPoisonFallback and witnessOverLimitRejected)

  run skipNonMalleablePrecheckMutantTest =
    init
      .then(verifySignatureBatch("skipNonMalleablePrecheck", 2, SIG_VALID, SIG_MALLEABLE_S, SIG_VALID))
      .expect(not(invBatchVerifyStrictSoundness) and strictSoundnessBroken)

  run acceptOnBatchRejectMutantTest =
    init
      .then(verifySignatureBatch("acceptOnBatchReject", 2, SIG_VALID, SIG_BAD_EQ, SIG_VALID))
      .expect(not(invBatchVerifyStrictSoundness) and strictSoundnessBroken)

  run divergentDeflateOutputMutantTest =
    init
      .then(compressSegment("divergentDeflateOutput", 0, 1, 2))
      .expect(not(invBitExactDeflateParity) and deflateParityBroken)

  run unboundedWasmAllocMutantTest =
    init
      .then(compressSegment("unboundedWasmAlloc", 0, 1, 4))
      .expect(not(invBoundedWasmScratchMemory) and scratchBoundBroken)
}
