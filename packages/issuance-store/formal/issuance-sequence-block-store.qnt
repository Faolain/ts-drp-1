// SB2 issuance-store sequence-block reservation, G22 pre-charged capacity, dense-modulo-gap
// watermark (`issuedThrough`), corruption latch soundness, and format-version fail-closed downgrade
// protection (Owner #35, Track 2b SB2).
//
// Models one `(objectId, author)` issuance store scope across block reservations, in-memory
// write-behind signing, atomic `flushIssued`, crash/restart, atomic `issueGapAndReserve`,
// `adoptIssued`, `pruneNext`, `readIssued` corruption-latch checks, and older-reader open attempts.
//
// Encoding: flat `int -> bool` / `int -> int` maps, zero `.filter().oneOf()`, O(1) incremental
// scalar capacity deltas (`dUsedBytes`, `dReservedCap`, `dAbandCap`, `mUsedBytes`), and an
// inductive invariant (`inductiveSafety`, `maxSteps: 1`) proving `safety` for unbounded depth in
// Apalache while PR/nightly simulator `hold` also checks `accountingExact` and all 3 witnesses.
//
// Invariants (`safety`):
//   capacityWithinBound     - durable bytes + open-tail reservation + abandoned-range adoption slack <= CAP.
//   flushNeverFailsCapacity - a flush of rows signed inside a reserved block never fails for capacity (G22).
//   noSequenceReuse         - no sequence number is ever signed more than once across any crash/restart (G16/G17).
//   noFalseLatchOnGap       - readIssued never latches corruption on gap-covered or open-tail sequences.
//   corruptMissingRowLatches- readIssued always latches on an unexplained missing row below issuedThrough.
//   oldStoreFailsClosed     - a v6 reader never opens a store whose format version was bumped to v7 (G16/G25).
//   watermarkOrder          - dPruned < dThru <= dNext (G19).
//   schemaMonotonic         - once a block is reserved, schemaVer stays V_NEW (never downgrades).
//
// Mutants (clean `step` has zero mutant branches; each mutant overrides 1 action):
//   stepLatchOnGap              - readIssued latches on gap/abandoned sequences (violates noFalseLatchOnGap).
//   stepFlushCapacityFail       - reserveBlock under-charges G22 capacity so flush overflows CAP (violates flushNeverFailsCapacity).
//   stepOldStoreFailsOpen       - v6 reader opens a v7 store (violates oldStoreFailsClosed).
//   stepReuseReservedAfterCrash - restart resumes cursor at dThru instead of dNext (violates noSequenceReuse).
//   stepMissingRowPasses        - readIssued fails to latch on an unexplained missing row (violates corruptMissingRowLatches).

module issuanceSequenceBlockStore {
  pure val BLOCK = 2
  pure val MAX_SEQ = 5
  pure val SEQS = 0.to(MAX_SEQ)
  pure val NONE = -1
  pure val ROW_W = 3
  pure val GAP_W = 1
  pure val CAP = 12
  pure val V_OLD = 6
  pure val V_NEW = 7

  pure val NOSEQ: int -> bool = SEQS.mapBy(s => false)
  pure val ZEROS: int -> int = SEQS.mapBy(s => 0)

  // Durable store state.
  var schemaVer: int
  var dNext: int
  var dThru: int
  var dPruned: int
  var dRows: int -> bool
  var dRowW: int -> int
  var dGapCov: int -> bool
  var dAband: int -> bool
  var dUsedBytes: int
  var dReservedCap: int
  var dAbandCap: int

  // Process memory state (lost on crash).
  var up: bool
  var mNext: int
  var mHi: int
  var mRows: int -> bool
  var mRowW: int -> int
  var mUsedBytes: int
  var recovering: bool

  // Fault injection and safety monitors.
  var corruptMissing: int -> bool
  var everSigned: int -> bool
  var reusedSeq: bool
  var flushCapFailed: bool
  var falseLatchOnGap: bool
  var missedCorruptLatch: bool
  var oldReaderOpenedNew: bool
  var hasAdopted: bool
  var hasPrunedGap: bool
  var hasCorruptLatch: bool

  pure def openTailCap(thru: int, nxt: int): int =
    if (thru < nxt) (nxt - thru) * ROW_W + GAP_W else 0

  pure def sumMap(f: int -> int): int =
    SEQS.fold(0, (acc, s) => acc + f.get(s))

  pure def abandSlack(ab: int -> bool, rows: int -> bool): int =
    SEQS.fold(0, (acc, s) => acc + (if (ab.get(s) and not(rows.get(s))) ROW_W else 0))

  action init: bool = all {
    schemaVer' = V_OLD,
    dNext' = 0,
    dThru' = 0,
    dPruned' = NONE,
    dRows' = NOSEQ,
    dRowW' = ZEROS,
    dGapCov' = NOSEQ,
    dAband' = NOSEQ,
    dUsedBytes' = 0,
    dReservedCap' = 0,
    dAbandCap' = 0,
    up' = true,
    mNext' = 0,
    mHi' = 0,
    mRows' = NOSEQ,
    mRowW' = ZEROS,
    mUsedBytes' = 0,
    recovering' = false,
    corruptMissing' = NOSEQ,
    everSigned' = NOSEQ,
    reusedSeq' = false,
    flushCapFailed' = false,
    falseLatchOnGap' = false,
    missedCorruptLatch' = false,
    oldReaderOpenedNew' = false,
    hasAdopted' = false,
    hasPrunedGap' = false,
    hasCorruptLatch' = false,
  }

  action keepDurable: bool = all {
    schemaVer' = schemaVer,
    dNext' = dNext,
    dThru' = dThru,
    dPruned' = dPruned,
    dRows' = dRows,
    dRowW' = dRowW,
    dGapCov' = dGapCov,
    dAband' = dAband,
    dUsedBytes' = dUsedBytes,
    dReservedCap' = dReservedCap,
    dAbandCap' = dAbandCap,
  }

  action keepMem: bool = all {
    up' = up,
    mNext' = mNext,
    mHi' = mHi,
    mRows' = mRows,
    mRowW' = mRowW,
    mUsedBytes' = mUsedBytes,
    recovering' = recovering,
  }

  action keepMon: bool = all {
    corruptMissing' = corruptMissing,
    everSigned' = everSigned,
    reusedSeq' = reusedSeq,
    flushCapFailed' = flushCapFailed,
    falseLatchOnGap' = falseLatchOnGap,
    missedCorruptLatch' = missedCorruptLatch,
    oldReaderOpenedNew' = oldReaderOpenedNew,
    hasAdopted' = hasAdopted,
    hasPrunedGap' = hasPrunedGap,
    hasCorruptLatch' = hasCorruptLatch,
  }

  // Reserve a block of BLOCK sequences in one durable commit, bumping schemaVer to V_NEW
  // and pre-charging G22 capacity for BLOCK widest rows + 1 gap record.
  action reserveBlockFix: bool = all {
    up,
    not(recovering),
    mNext == mHi,
    dThru == dNext,
    dNext + BLOCK <= MAX_SEQ,
    val needed = BLOCK * ROW_W + GAP_W
    all {
      dUsedBytes + dAbandCap + needed <= CAP,
      schemaVer' = V_NEW,
      dNext' = dNext + BLOCK,
      dReservedCap' = needed,
      mNext' = dNext,
      mHi' = dNext + BLOCK,
      dThru' = dThru,
      dPruned' = dPruned,
      dRows' = dRows,
      dRowW' = dRowW,
      dGapCov' = dGapCov,
      dAband' = dAband,
      dUsedBytes' = dUsedBytes,
      dAbandCap' = dAbandCap,
      up' = up,
      mRows' = mRows,
      mRowW' = mRowW,
      mUsedBytes' = mUsedBytes,
      recovering' = recovering,
      keepMon,
    },
  }

  // Sign a normal move from memory inside [mNext, mHi) with zero storage writes.
  action signFromBlockAt(w: int): bool = all {
    up,
    not(recovering),
    mNext < mHi,
    mNext <= MAX_SEQ,
    all {
      mRows' = mRows.set(mNext, true),
      mRowW' = mRowW.set(mNext, w),
      mUsedBytes' = mUsedBytes + w,
      mNext' = mNext + 1,
      everSigned' = everSigned.set(mNext, true),
      reusedSeq' = (reusedSeq or everSigned.get(mNext)),
      up' = up,
      mHi' = mHi,
      recovering' = recovering,
      keepDurable,
      corruptMissing' = corruptMissing,
      flushCapFailed' = flushCapFailed,
      falseLatchOnGap' = falseLatchOnGap,
      missedCorruptLatch' = missedCorruptLatch,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
      hasCorruptLatch' = hasCorruptLatch,
    },
  }

  action signFromBlock: bool = {
    nondet w = Set(1, ROW_W).oneOf()
    signFromBlockAt(w)
  }

  // Atomically flush all unsaved in-memory rows [dThru, mNext) into durable storage and advance dThru.
  action flushIssued: bool = all {
    up,
    not(recovering),
    dThru < mNext,
    val nextRows = SEQS.mapBy(s => if (dThru <= s and s < mNext) true else dRows.get(s))
    val nextRowW = SEQS.mapBy(s => if (dThru <= s and s < mNext) mRowW.get(s) else dRowW.get(s))
    val nextUsed = dUsedBytes + mUsedBytes
    val nextRes = openTailCap(mNext, dNext)
    all {
      dRows' = nextRows,
      dRowW' = nextRowW,
      dThru' = mNext,
      dUsedBytes' = nextUsed,
      dReservedCap' = nextRes,
      flushCapFailed' = (flushCapFailed or (nextUsed + nextRes + dAbandCap > CAP)),
      mRows' = NOSEQ,
      mRowW' = ZEROS,
      mUsedBytes' = 0,
      schemaVer' = schemaVer,
      dNext' = dNext,
      dPruned' = dPruned,
      dGapCov' = dGapCov,
      dAband' = dAband,
      dAbandCap' = dAbandCap,
      up' = up,
      mNext' = mNext,
      mHi' = mHi,
      recovering' = recovering,
      corruptMissing' = corruptMissing,
      everSigned' = everSigned,
      reusedSeq' = reusedSeq,
      falseLatchOnGap' = falseLatchOnGap,
      missedCorruptLatch' = missedCorruptLatch,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
      hasCorruptLatch' = hasCorruptLatch,
    },
  }

  action crash: bool = all {
    up,
    up' = false,
    mNext' = 0,
    mHi' = 0,
    mRows' = NOSEQ,
    mRowW' = ZEROS,
    mUsedBytes' = 0,
    recovering' = false,
    keepDurable,
    keepMon,
  }

  // Clean restart: skips past the whole reserved block `dNext` and flags recovery when `dThru < dNext`.
  action restartFix: bool = all {
    not(up),
    up' = true,
    mNext' = dNext,
    mHi' = dNext,
    mRows' = NOSEQ,
    mRowW' = ZEROS,
    mUsedBytes' = 0,
    recovering' = (dThru < dNext),
    keepDurable,
    keepMon,
  }

  // Atomic commit of the `$drp.author-gap.v1` record at `dNext` covering `[dThru, dNext)`,
  // optionally reserving the next block `[dNext + 1, dNext + 1 + BLOCK)` in the same transaction
  // when space and sequence bounds allow.
  action issueGapAndReserve: bool = all {
    up,
    recovering,
    dThru < dNext,
    dNext <= MAX_SEQ,
    val nextGapCov = SEQS.mapBy(s => dGapCov.get(s) or (dThru <= s and s < dNext))
    val nextAband = SEQS.mapBy(s => dAband.get(s) or (dThru <= s and s < dNext))
    val nextRows = dRows.set(dNext, true)
    val nextRowW = dRowW.set(dNext, GAP_W)
    val nextUsed = dUsedBytes + GAP_W
    val nextAbandCap = dAbandCap + (dNext - dThru) * ROW_W
    val nextBlockCost = BLOCK * ROW_W + GAP_W
    val canReserve = (dNext + 1 + BLOCK <= MAX_SEQ) and (nextUsed + nextAbandCap + nextBlockCost <= CAP)
    val newNext = if (canReserve) dNext + 1 + BLOCK else dNext + 1
    val newRes = if (canReserve) nextBlockCost else 0
    all {
      dRows' = nextRows,
      dRowW' = nextRowW,
      dGapCov' = nextGapCov,
      dAband' = nextAband,
      dThru' = dNext + 1,
      dNext' = newNext,
      dUsedBytes' = nextUsed,
      dReservedCap' = newRes,
      dAbandCap' = nextAbandCap,
      mNext' = dNext + 1,
      mHi' = newNext,
      recovering' = false,
      everSigned' = everSigned.set(dNext, true),
      reusedSeq' = (reusedSeq or everSigned.get(dNext)),
      flushCapFailed' = (flushCapFailed or (nextUsed + newRes + nextAbandCap > CAP)),
      schemaVer' = schemaVer,
      dPruned' = dPruned,
      up' = up,
      mRows' = mRows,
      mRowW' = mRowW,
      mUsedBytes' = mUsedBytes,
      corruptMissing' = corruptMissing,
      falseLatchOnGap' = falseLatchOnGap,
      missedCorruptLatch' = missedCorruptLatch,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
      hasCorruptLatch' = hasCorruptLatch,
    },
  }

  // Adopt an authenticated own row inside an abandoned range, exact bytes, within pre-charged slack.
  action adoptAt(s: int, w: int): bool = all {
    up,
    dAband.get(s),
    not(dRows.get(s)),
    s > dPruned,
    s < dThru,
    val nextRows = dRows.set(s, true)
    val nextRowW = dRowW.set(s, w)
    val nextUsed = dUsedBytes + w
    val nextAbandCap = dAbandCap - ROW_W
    all {
      dRows' = nextRows,
      dRowW' = nextRowW,
      dUsedBytes' = nextUsed,
      dAbandCap' = nextAbandCap,
      flushCapFailed' = (flushCapFailed or (nextUsed + dReservedCap + nextAbandCap > CAP)),
      hasAdopted' = true,
      schemaVer' = schemaVer,
      dNext' = dNext,
      dThru' = dThru,
      dPruned' = dPruned,
      dGapCov' = dGapCov,
      dAband' = dAband,
      dReservedCap' = dReservedCap,
      keepMem,
      corruptMissing' = corruptMissing,
      everSigned' = everSigned,
      reusedSeq' = reusedSeq,
      falseLatchOnGap' = falseLatchOnGap,
      missedCorruptLatch' = missedCorruptLatch,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasPrunedGap' = hasPrunedGap,
      hasCorruptLatch' = hasCorruptLatch,
    },
  }

  action adoptIssued: bool = {
    nondet s = SEQS.oneOf()
    nondet w = Set(1, ROW_W).oneOf()
    adoptAt(s, w)
  }

  // Prune the next settled sequence `t = dPruned + 1 < dThru`, advancing over both rows and gap-covered numbers.
  action pruneNext: bool = all {
    up,
    not(recovering),
    val t = dPruned + 1
    all {
      t < dThru,
      t <= MAX_SEQ,
      not(corruptMissing.get(t)),
      val dropRowW = dRowW.get(t)
      val dropAband = if (dAband.get(t) and not(dRows.get(t))) ROW_W else 0
      all {
        dPruned' = t,
        dRows' = dRows.set(t, false),
        dRowW' = dRowW.set(t, 0),
        dAband' = dAband.set(t, false),
        dUsedBytes' = dUsedBytes - dropRowW,
        dAbandCap' = dAbandCap - dropAband,
        hasPrunedGap' = (hasPrunedGap or dGapCov.get(t)),
        schemaVer' = schemaVer,
        dNext' = dNext,
        dThru' = dThru,
        dGapCov' = dGapCov,
        dReservedCap' = dReservedCap,
        keepMem,
        corruptMissing' = corruptMissing,
        everSigned' = everSigned,
        reusedSeq' = reusedSeq,
        flushCapFailed' = flushCapFailed,
        falseLatchOnGap' = falseLatchOnGap,
        missedCorruptLatch' = missedCorruptLatch,
        oldReaderOpenedNew' = oldReaderOpenedNew,
        hasAdopted' = hasAdopted,
        hasCorruptLatch' = hasCorruptLatch,
      },
    },
  }

  // Simulate unexplained on-disk loss of a committed non-gap row below dThru (above dPruned).
  action injectCorruptMissingAt(s: int): bool = all {
    up,
    s > dPruned,
    s < dThru,
    dRows.get(s),
    not(dGapCov.get(s)),
    not(corruptMissing.get(s)),
    dRows' = dRows.set(s, false),
    dRowW' = dRowW.set(s, 0),
    dUsedBytes' = dUsedBytes - dRowW.get(s),
    corruptMissing' = corruptMissing.set(s, true),
    schemaVer' = schemaVer,
    dNext' = dNext,
    dThru' = dThru,
    dPruned' = dPruned,
    dGapCov' = dGapCov,
    dAband' = dAband,
    dReservedCap' = dReservedCap,
    dAbandCap' = dAbandCap,
    keepMem,
    everSigned' = everSigned,
    reusedSeq' = reusedSeq,
    flushCapFailed' = flushCapFailed,
    falseLatchOnGap' = falseLatchOnGap,
    missedCorruptLatch' = missedCorruptLatch,
    oldReaderOpenedNew' = oldReaderOpenedNew,
    hasAdopted' = hasAdopted,
    hasPrunedGap' = hasPrunedGap,
    hasCorruptLatch' = hasCorruptLatch,
  }

  action injectCorruptMissing: bool = {
    nondet s = SEQS.oneOf()
    injectCorruptMissingAt(s)
  }

  // Clean readIssued latch rule: exempts gap-covered ranges and the open reservation tail [dThru, dNext),
  // while latching corruption on any unexplained missing row below dThru above dPruned.
  action readIssuedFixAt(s: int): bool = all {
    up,
    val missingConsumed = s < dNext and s > dPruned and not(dRows.get(s))
    val exempt = dGapCov.get(s) or (s >= dThru and s < dNext)
    val latched = missingConsumed and not(exempt)
    all {
      falseLatchOnGap' = (falseLatchOnGap or (latched and exempt)),
      missedCorruptLatch' = (missedCorruptLatch or (corruptMissing.get(s) and not(latched))),
      hasCorruptLatch' = (hasCorruptLatch or (corruptMissing.get(s) and latched)),
      keepDurable,
      keepMem,
      corruptMissing' = corruptMissing,
      everSigned' = everSigned,
      reusedSeq' = reusedSeq,
      flushCapFailed' = flushCapFailed,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
    },
  }

  action readIssuedFix: bool = {
    nondet s = SEQS.oneOf()
    readIssuedFixAt(s)
  }

  // Older v6 reader attempting to open the store: fails closed whenever schemaVer > V_OLD.
  action oldReaderOpenFix: bool = all {
    val accepted = (schemaVer == V_OLD)
    all {
      oldReaderOpenedNew' = (oldReaderOpenedNew or (accepted and schemaVer == V_NEW)),
      keepDurable,
      keepMem,
      corruptMissing' = corruptMissing,
      everSigned' = everSigned,
      reusedSeq' = reusedSeq,
      flushCapFailed' = flushCapFailed,
      falseLatchOnGap' = falseLatchOnGap,
      missedCorruptLatch' = missedCorruptLatch,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
      hasCorruptLatch' = hasCorruptLatch,
    },
  }

  action stutter: bool = all { keepDurable, keepMem, keepMon }

  action step: bool = any {
    reserveBlockFix,
    signFromBlock,
    flushIssued,
    crash,
    restartFix,
    issueGapAndReserve,
    adoptIssued,
    pruneNext,
    injectCorruptMissing,
    readIssuedFix,
    oldReaderOpenFix,
    stutter,
  }

  // ---- Mutants (each breaks exactly 1 action) ----------------------------------------------------------

  // Mutant 1: readIssued latches corruption even on gap-covered or open-tail sequences.
  action readIssuedLatchOnGapAt(s: int): bool = all {
    up,
    val missingConsumed = s < dNext and s > dPruned and not(dRows.get(s))
    val exempt = dGapCov.get(s) or (s >= dThru and s < dNext)
    val latched = missingConsumed
    all {
      falseLatchOnGap' = (falseLatchOnGap or (latched and exempt)),
      missedCorruptLatch' = (missedCorruptLatch or (corruptMissing.get(s) and not(latched))),
      hasCorruptLatch' = (hasCorruptLatch or (corruptMissing.get(s) and latched)),
      keepDurable,
      keepMem,
      corruptMissing' = corruptMissing,
      everSigned' = everSigned,
      reusedSeq' = reusedSeq,
      flushCapFailed' = flushCapFailed,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
    },
  }

  action stepLatchOnGap: bool = any {
    reserveBlockFix,
    signFromBlock,
    flushIssued,
    crash,
    restartFix,
    issueGapAndReserve,
    adoptIssued,
    pruneNext,
    injectCorruptMissing,
    { nondet s = SEQS.oneOf() readIssuedLatchOnGapAt(s) },
    oldReaderOpenFix,
    stutter,
  }

  // Mutant 2: reserveBlock under-charges G22 capacity (checks only GAP_W, not BLOCK * ROW_W + GAP_W),
  // letting a later flushIssued fail for capacity.
  action reserveBlockUndercharge: bool = all {
    up,
    not(recovering),
    mNext == mHi,
    dThru == dNext,
    dNext + BLOCK <= MAX_SEQ,
    dUsedBytes + dAbandCap + GAP_W <= CAP,
    schemaVer' = V_NEW,
    dNext' = dNext + BLOCK,
    dReservedCap' = GAP_W,
    mNext' = dNext,
    mHi' = dNext + BLOCK,
    dThru' = dThru,
    dPruned' = dPruned,
    dRows' = dRows,
    dRowW' = dRowW,
    dGapCov' = dGapCov,
    dAband' = dAband,
    dUsedBytes' = dUsedBytes,
    dAbandCap' = dAbandCap,
    up' = up,
    mRows' = mRows,
    mRowW' = mRowW,
    mUsedBytes' = mUsedBytes,
    recovering' = recovering,
    keepMon,
  }

  action stepFlushCapacityFail: bool = any {
    reserveBlockUndercharge,
    signFromBlock,
    flushIssued,
    crash,
    restartFix,
    issueGapAndReserve,
    adoptIssued,
    pruneNext,
    injectCorruptMissing,
    readIssuedFix,
    oldReaderOpenFix,
    stutter,
  }

  // Mutant 3: older v6 reader fails open on a v7 sequence-block store.
  action oldReaderFailsOpen: bool = all {
    oldReaderOpenedNew' = (oldReaderOpenedNew or (schemaVer == V_NEW)),
    keepDurable,
    keepMem,
    corruptMissing' = corruptMissing,
    everSigned' = everSigned,
    reusedSeq' = reusedSeq,
    flushCapFailed' = flushCapFailed,
    falseLatchOnGap' = falseLatchOnGap,
    missedCorruptLatch' = missedCorruptLatch,
    hasAdopted' = hasAdopted,
    hasPrunedGap' = hasPrunedGap,
    hasCorruptLatch' = hasCorruptLatch,
  }

  action stepOldStoreFailsOpen: bool = any {
    reserveBlockFix,
    signFromBlock,
    flushIssued,
    crash,
    restartFix,
    issueGapAndReserve,
    adoptIssued,
    pruneNext,
    injectCorruptMissing,
    readIssuedFix,
    oldReaderFailsOpen,
    stutter,
  }

  // Mutant 4: restart resumes signing at dThru instead of skipping past dNext.
  action restartReuse: bool = all {
    not(up),
    up' = true,
    mNext' = dThru,
    mHi' = dNext,
    mRows' = NOSEQ,
    mRowW' = ZEROS,
    mUsedBytes' = 0,
    recovering' = false,
    keepDurable,
    keepMon,
  }

  action stepReuseReservedAfterCrash: bool = any {
    reserveBlockFix,
    signFromBlock,
    flushIssued,
    crash,
    restartReuse,
    issueGapAndReserve,
    adoptIssued,
    pruneNext,
    injectCorruptMissing,
    readIssuedFix,
    oldReaderOpenFix,
    stutter,
  }

  // Mutant 5: readIssued over-exempts missing rows below dThru so real corruption passes unlatched.
  action readIssuedMissingPassesAt(s: int): bool = all {
    up,
    val latched = false
    all {
      falseLatchOnGap' = falseLatchOnGap,
      missedCorruptLatch' = (missedCorruptLatch or (corruptMissing.get(s) and not(latched))),
      hasCorruptLatch' = hasCorruptLatch,
      keepDurable,
      keepMem,
      corruptMissing' = corruptMissing,
      everSigned' = everSigned,
      reusedSeq' = reusedSeq,
      flushCapFailed' = flushCapFailed,
      oldReaderOpenedNew' = oldReaderOpenedNew,
      hasAdopted' = hasAdopted,
      hasPrunedGap' = hasPrunedGap,
    },
  }

  action stepMissingRowPasses: bool = any {
    reserveBlockFix,
    signFromBlock,
    flushIssued,
    crash,
    restartFix,
    issueGapAndReserve,
    adoptIssued,
    pruneNext,
    injectCorruptMissing,
    { nondet s = SEQS.oneOf() readIssuedMissingPassesAt(s) },
    oldReaderOpenFix,
    stutter,
  }

  // ---- Invariants --------------------------------------------------------------------------------------

  val capacityWithinBound = dUsedBytes + dReservedCap + dAbandCap <= CAP
  val flushNeverFailsCapacity = not(flushCapFailed)
  val noSequenceReuse = not(reusedSeq)
  val noFalseLatchOnGap = not(falseLatchOnGap)
  val corruptMissingRowLatches = not(missedCorruptLatch)
  val oldStoreFailsClosed = not(oldReaderOpenedNew)
  val watermarkOrder = dPruned < dThru and dThru <= dNext
  val schemaMonotonic = (dNext == 0) or (schemaVer == V_NEW)
  val accountingExact = dUsedBytes == sumMap(dRowW) and dAbandCap == abandSlack(dAband, dRows) and mUsedBytes == sumMap(mRowW)

  val safety = all {
    capacityWithinBound,
    flushNeverFailsCapacity,
    noSequenceReuse,
    noFalseLatchOnGap,
    corruptMissingRowLatches,
    oldStoreFailsClosed,
    watermarkOrder,
    schemaMonotonic,
  }

  // Inductive invariant proving `safety` + `accountingExact` for unbounded depth (`maxSteps: 1`).
  // Every state variable is assigned a finite domain before use (Apalache assignment discipline).
  val inductiveSafety: bool = and {
    schemaVer.in(Set(V_OLD, V_NEW)),
    dNext.in(0.to(MAX_SEQ + 1)),
    dThru.in(0.to(dNext)),
    dPruned.in(NONE.to(dThru - 1)),
    dRows.in(SEQS.setOfMaps(Bool)),
    dRowW.in(SEQS.setOfMaps(0.to(ROW_W))),
    dGapCov.in(SEQS.setOfMaps(Bool)),
    dAband.in(SEQS.setOfMaps(Bool)),
    dUsedBytes == sumMap(dRowW),
    dReservedCap == openTailCap(dThru, dNext),
    dAbandCap == abandSlack(dAband, dRows),
    up.in(Bool),
    recovering.in(Bool),
    mNext.in(0.to(MAX_SEQ + 1)),
    mHi.in(0.to(MAX_SEQ + 1)),
    mRows.in(SEQS.setOfMaps(Bool)),
    mRowW.in(SEQS.setOfMaps(0.to(ROW_W))),
    mUsedBytes == sumMap(mRowW),
    corruptMissing.in(SEQS.setOfMaps(Bool)),
    everSigned.in(SEQS.setOfMaps(Bool)),
    reusedSeq == false,
    flushCapFailed == false,
    falseLatchOnGap == false,
    missedCorruptLatch == false,
    oldReaderOpenedNew == false,
    hasAdopted.in(Bool),
    hasPrunedGap.in(Bool),
    hasCorruptLatch.in(Bool),
    safety,
    if (up and not(recovering)) and {
      dThru <= mNext,
      mNext <= mHi,
      mHi <= dNext,
      SEQS.forall(s => mRows.get(s) == (dThru <= s and s < mNext)),
      SEQS.forall(s => s >= mNext implies not(everSigned.get(s))),
    } else and {
      if (up) (mNext == dNext and mHi == dNext and dThru < dNext) else (mNext == 0 and mHi == 0 and not(recovering)),
      SEQS.forall(s => not(mRows.get(s))),
    },
    SEQS.forall(s => s >= dNext implies not(everSigned.get(s))),
    SEQS.forall(s => not(dRows.get(s)) implies dRowW.get(s) == 0),
    SEQS.forall(s => not(mRows.get(s)) implies mRowW.get(s) == 0),
    SEQS.forall(s => s >= dThru implies (not(dRows.get(s)) and not(dGapCov.get(s)) and not(dAband.get(s)) and not(corruptMissing.get(s)))),
    SEQS.forall(s => s <= dPruned implies (not(dRows.get(s)) and not(dAband.get(s)) and not(corruptMissing.get(s)))),
    SEQS.forall(s => dAband.get(s) implies dGapCov.get(s)),
    SEQS.forall(s => corruptMissing.get(s) implies (s > dPruned and s < dThru and not(dRows.get(s)) and not(dGapCov.get(s)))),
  }

  // ---- Witnesses ---------------------------------------------------------------------------------------
  val witnessAdopted = hasAdopted
  val witnessPrunedGap = hasPrunedGap
  val witnessCorruptLatch = hasCorruptLatch

  // ---- Unit tests --------------------------------------------------------------------------------------
  run happyReserveSignFlushTest = init
    .then(reserveBlockFix)
    .then(signFromBlockAt(ROW_W))
    .then(signFromBlockAt(1))
    .then(flushIssued)
    .then(oldReaderOpenFix)
    .expect(safety and accountingExact and dThru == 2 and dNext == 2 and schemaVer == V_NEW)

  run crashGapAdoptPruneTest = init
    .then(reserveBlockFix)
    .then(signFromBlockAt(ROW_W))
    .then(crash)
    .then(restartFix)
    .then(readIssuedFixAt(0))
    .then(issueGapAndReserve)
    .then(readIssuedFixAt(0))
    .then(adoptAt(0, ROW_W))
    .then(pruneNext)
    .then(pruneNext)
    .then(pruneNext)
    .expect(safety and accountingExact and hasAdopted and hasPrunedGap and dPruned == 2)

  run corruptRowLatchesTest = init
    .then(reserveBlockFix)
    .then(signFromBlockAt(ROW_W))
    .then(flushIssued)
    .then(injectCorruptMissingAt(0))
    .then(readIssuedFixAt(0))
    .expect(safety and accountingExact and hasCorruptLatch)

  run mutantLatchOnGapTest = init
    .then(reserveBlockFix)
    .then(readIssuedLatchOnGapAt(0))
    .expect(not(noFalseLatchOnGap))

  run mutantFlushCapacityFailTest = init
    .then(reserveBlockUndercharge)
    .then(signFromBlockAt(ROW_W))
    .then(signFromBlockAt(ROW_W))
    .then(flushIssued)
    .then(reserveBlockUndercharge)
    .then(signFromBlockAt(ROW_W))
    .then(flushIssued)
    .expect(not(flushNeverFailsCapacity))

  run mutantOldStoreFailsOpenTest = init
    .then(reserveBlockFix)
    .then(oldReaderFailsOpen)
    .expect(not(oldStoreFailsClosed))

  run mutantReuseAfterCrashTest = init
    .then(reserveBlockFix)
    .then(signFromBlockAt(ROW_W))
    .then(crash)
    .then(restartReuse)
    .then(signFromBlockAt(1))
    .expect(not(noSequenceReuse))

  run mutantMissingRowPassesTest = init
    .then(reserveBlockFix)
    .then(signFromBlockAt(ROW_W))
    .then(flushIssued)
    .then(injectCorruptMissingAt(0))
    .then(readIssuedMissingPassesAt(0))
    .expect(not(corruptMissingRowLatches))
}
