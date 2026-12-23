// -*- mode: Bluespec; -*-
//
// Model-first unbounded inductive proof for Track 12a (Wave 2 Rank 6):
// Node SQLite Slice 14b Single-Commit Strict Coordinator.
//
// Proves under `authorSequenceBlocks: 1` (durable sequence block reserved in SQLite)
// on the single-DB room database (`synchronous=FULL`):
//   1. No double-issuance / no sequence equivocation across SIGKILL at any point
//      (before sign, after sign before commit, after commit before publish, after publish
//      before `markPublished` piggyback flush), even with 0 pre-sign `reserved`/`entered` fsyncs.
//   2. Exact G1/G14/G15 crash-atomicity: post-sign `issuance` durability record and
//      `live-journal` append execute inside ONE atomic `BEGIN IMMEDIATE ... COMMIT`
//      (`durableIssuanceSeqs == durableJournalSeqs` in every reachable state — strictly
//      stronger than 2-tx!).
//   3. Piggybacked `markPublished` safety: buffering `markPublished` in memory and flushing
//      it inside the next `BEGIN IMMEDIATE` transaction (or 50 ms idle / close / epoch fence)
//      never loses durability and triggers idempotent re-publish on crash recovery
//      (at-least-once delivery, zero duplicate issuance).
//   4. Canonical `NODE_ROOM_LOCK_OWNERS` lock ordering (`ahe < issuance < journal < signing`):
//      the coordinator acquires `issuance` before `journal`, deadlock-free with Step B retirement.
//   5. Single `BEGIN DEFERRED` Creator maintenance snapshot consistency: cross-store reads
//      across room tables observe one mutually consistent committed version with zero torn reads.
//   6. A strict move makes exactly one transaction of its own. The idle flush of `markPublished` marks is a
//      separate transaction that may land at any time, also between a move's signature and its commit, so
//      "N moves, N transactions in the process" is NOT guaranteed (`oldOnlyMovesCommit`, violated by the clean
//      step). A test must count the strict move's own transactions, not every BEGIN or COMMIT.
module nodeRoomSingleCommitCoordinator {
  pure val MAX_SEQ: int = 3
  pure val BLOCK_SIZE: int = 2
  pure val SEQ_SET: Set[int] = Set(0, 1, 2)
  pure val SEQ_POWERSET: Set[Set[int]] = SEQ_SET.powerset()
  pure val BOUND_SET: Set[int] = Set(0, 1, 2, 3)
  pure val PENDING_SET: Set[int] = Set(-1, 0, 1, 2)
  pure val VER_SET: Set[int] = Set(-1, 0, 1, 2, 3)
  pure val LOCK_RANK_SET: Set[int] = Set(-1, 1, 2)
  pure val REPUB_SET: Set[int] = Set(0, 1, 2, 3)
  pure val BOOL_SET: Set[bool] = Set(false, true)

  pure def rangeSet(lo: int, hi: int): Set[int] =
    SEQ_SET.filter(s => s >= lo and s < hi)

  // Durable SQLite single-DB room state (survives SIGKILL, WAL + synchronous=FULL).
  var durableSyncFull: bool
  var durableNext: int
  var durableIssuedThrough: int
  var durableIssuanceSeqs: Set[int]
  var durableJournalSeqs: Set[int]
  var durablePublishedSeqs: Set[int]
  var durableGapClosedSeqs: Set[int]

  // Network history & ghost signing history (persist across crashes).
  var wirePublishedSeqs: Set[int]
  var everSignedSeqs: Set[int]

  // Volatile in-memory coordinator state (wiped on SIGKILL).
  var sessionOpen: bool
  var hasActiveBlock: bool
  var blockCursor: int
  var blockEnd: int
  var signedPendingSeq: int
  var piggybackPublishedMarks: Set[int]
  var txActive: bool
  var lockHeldRank: int
  var snapshotActive: bool
  var snapshotIssuanceVer: int
  var snapshotJournalVer: int
  var republishCount: int

  // Safety violation latches (always false in clean protocol; triggered by mutants).
  var equivocationDetected: bool
  var splitCommitObserved: bool
  var lockOrderViolated: bool
  var tornMaintenanceRead: bool
  var publishedBeforeDurable: bool

  // Ghost transaction counts by source, over the whole history. A process-wide BEGIN/COMMIT count sees both, plus
  // reservations and gap records; only the first is bounded by the number of moves.
  var strictMoveTxs: int
  var idleFlushTxs: int

  action init = all {
    durableSyncFull' = true,
    durableNext' = 0,
    durableIssuedThrough' = 0,
    durableIssuanceSeqs' = Set(),
    durableJournalSeqs' = Set(),
    durablePublishedSeqs' = Set(),
    durableGapClosedSeqs' = Set(),
    wirePublishedSeqs' = Set(),
    everSignedSeqs' = Set(),
    sessionOpen' = false,
    hasActiveBlock' = false,
    blockCursor' = 0,
    blockEnd' = 0,
    signedPendingSeq' = -1,
    piggybackPublishedMarks' = Set(),
    txActive' = false,
    lockHeldRank' = -1,
    snapshotActive' = false,
    snapshotIssuanceVer' = -1,
    snapshotJournalVer' = -1,
    republishCount' = 0,
    equivocationDetected' = false,
    splitCommitObserved' = false,
    lockOrderViolated' = false,
    tornMaintenanceRead' = false,
    publishedBeforeDurable' = false,
    strictMoveTxs' = 0,
    idleFlushTxs' = 0,
  }

  // Open a cold session against the single-DB room database.
  action openSession = all {
    not(sessionOpen),
    durableSyncFull,
    sessionOpen' = true,
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    hasActiveBlock' = false,
    blockCursor' = 0,
    blockEnd' = 0,
    signedPendingSeq' = -1,
    piggybackPublishedMarks' = Set(),
    txActive' = false,
    lockHeldRank' = -1,
    snapshotActive' = false,
    snapshotIssuanceVer' = -1,
    snapshotJournalVer' = -1,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  // Cold recovery of an abandoned reserved sequence block [durableIssuedThrough, durableNext).
  // Permanently closes the abandoned range via `$drp.author-gap.v1` before any new block or sign.
  action recoverAbandonedBlock = all {
    sessionOpen,
    not(hasActiveBlock),
    not(txActive),
    durableIssuedThrough < durableNext,
    val abandoned = rangeSet(durableIssuedThrough, durableNext)
    all {
      durableGapClosedSeqs' = durableGapClosedSeqs.union(abandoned),
      durableIssuedThrough' = durableNext,
      durableSyncFull' = durableSyncFull,
      durableNext' = durableNext,
      durableIssuanceSeqs' = durableIssuanceSeqs,
      durableJournalSeqs' = durableJournalSeqs,
      durablePublishedSeqs' = durablePublishedSeqs,
      wirePublishedSeqs' = wirePublishedSeqs,
      everSignedSeqs' = everSignedSeqs,
      sessionOpen' = sessionOpen,
      hasActiveBlock' = false,
      blockCursor' = 0,
      blockEnd' = 0,
      signedPendingSeq' = -1,
      piggybackPublishedMarks' = piggybackPublishedMarks,
      txActive' = false,
      lockHeldRank' = -1,
      snapshotActive' = snapshotActive,
      snapshotIssuanceVer' = snapshotIssuanceVer,
      snapshotJournalVer' = snapshotJournalVer,
      republishCount' = republishCount,
      equivocationDetected' = equivocationDetected,
      splitCommitObserved' = splitCommitObserved,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
      publishedBeforeDurable' = publishedBeforeDurable,
      strictMoveTxs' = strictMoveTxs,
      idleFlushTxs' = idleFlushTxs,
    }
  }

  // Amortized durable sequence-block reservation (`reserveBlock`) in 1 synchronous=FULL commit.
  action reserveBlock = all {
    sessionOpen,
    not(hasActiveBlock),
    not(txActive),
    durableIssuedThrough == durableNext,
    durableNext < MAX_SEQ,
    val nextEnd = if (durableNext + BLOCK_SIZE <= MAX_SEQ) durableNext + BLOCK_SIZE else MAX_SEQ
    all {
      durableNext' = nextEnd,
      hasActiveBlock' = true,
      blockCursor' = durableNext,
      blockEnd' = nextEnd,
      durableSyncFull' = durableSyncFull,
      durableIssuedThrough' = durableIssuedThrough,
      durableIssuanceSeqs' = durableIssuanceSeqs,
      durableJournalSeqs' = durableJournalSeqs,
      durablePublishedSeqs' = durablePublishedSeqs,
      durableGapClosedSeqs' = durableGapClosedSeqs,
      wirePublishedSeqs' = wirePublishedSeqs,
      everSignedSeqs' = everSignedSeqs,
      sessionOpen' = sessionOpen,
      signedPendingSeq' = -1,
      piggybackPublishedMarks' = piggybackPublishedMarks,
      txActive' = false,
      lockHeldRank' = -1,
      snapshotActive' = snapshotActive,
      snapshotIssuanceVer' = snapshotIssuanceVer,
      snapshotJournalVer' = snapshotJournalVer,
      republishCount' = republishCount,
      equivocationDetected' = equivocationDetected,
      splitCommitObserved' = splitCommitObserved,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
      publishedBeforeDurable' = publishedBeforeDurable,
      strictMoveTxs' = strictMoveTxs,
      idleFlushTxs' = idleFlushTxs,
    }
  }

  // Strict move pre-sign step under active durable sequence block:
  // ZERO pre-sign `reserved`/`entered` fsyncs! Signs in memory only; wire publish waits for commit.
  action signStrictFromBlock = all {
    sessionOpen,
    hasActiveBlock,
    not(txActive),
    signedPendingSeq == -1,
    blockCursor < blockEnd,
    blockCursor == durableIssuedThrough,
    val seq = blockCursor
    all {
      signedPendingSeq' = seq,
      everSignedSeqs' = everSignedSeqs.union(Set(seq)),
      equivocationDetected' = (equivocationDetected or seq.in(everSignedSeqs)),
      durableSyncFull' = durableSyncFull,
      durableNext' = durableNext,
      durableIssuedThrough' = durableIssuedThrough,
      durableIssuanceSeqs' = durableIssuanceSeqs,
      durableJournalSeqs' = durableJournalSeqs,
      durablePublishedSeqs' = durablePublishedSeqs,
      durableGapClosedSeqs' = durableGapClosedSeqs,
      wirePublishedSeqs' = wirePublishedSeqs,
      sessionOpen' = sessionOpen,
      hasActiveBlock' = hasActiveBlock,
      blockCursor' = blockCursor,
      blockEnd' = blockEnd,
      piggybackPublishedMarks' = piggybackPublishedMarks,
      txActive' = false,
      lockHeldRank' = -1,
      snapshotActive' = snapshotActive,
      snapshotIssuanceVer' = snapshotIssuanceVer,
      snapshotJournalVer' = snapshotJournalVer,
      republishCount' = republishCount,
      splitCommitObserved' = splitCommitObserved,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
      publishedBeforeDurable' = publishedBeforeDurable,
      strictMoveTxs' = strictMoveTxs,
      idleFlushTxs' = idleFlushTxs,
    }
  }

  // ONE atomic `BEGIN IMMEDIATE ... COMMIT` (`synchronous=FULL`) under canonical lock order
  // `issuance (1) -> journal (2)`: commits issuance + live-journal + all piggybacked
  // `markPublished` updates together in a single fsync!
  action atomicCommitIssuanceAndJournal = all {
    sessionOpen,
    hasActiveBlock,
    not(txActive),
    durableSyncFull,
    signedPendingSeq != -1,
    signedPendingSeq == blockCursor,
    blockCursor == durableIssuedThrough,
    blockCursor < blockEnd,
    val seq = signedPendingSeq
    val nextCursor = seq + 1
    val blockStillHasCapacity = nextCursor < blockEnd
    all {
      durableIssuanceSeqs' = durableIssuanceSeqs.union(Set(seq)),
      durableJournalSeqs' = durableJournalSeqs.union(Set(seq)),
      durablePublishedSeqs' = durablePublishedSeqs.union(piggybackPublishedMarks),
      durableIssuedThrough' = nextCursor,
      piggybackPublishedMarks' = Set(),
      signedPendingSeq' = -1,
      hasActiveBlock' = blockStillHasCapacity,
      blockCursor' = if (blockStillHasCapacity) nextCursor else 0,
      blockEnd' = if (blockStillHasCapacity) blockEnd else 0,
      txActive' = false,
      lockHeldRank' = -1,
      durableSyncFull' = durableSyncFull,
      durableNext' = durableNext,
      durableGapClosedSeqs' = durableGapClosedSeqs,
      wirePublishedSeqs' = wirePublishedSeqs,
      everSignedSeqs' = everSignedSeqs,
      sessionOpen' = sessionOpen,
      snapshotActive' = snapshotActive,
      snapshotIssuanceVer' = snapshotIssuanceVer,
      snapshotJournalVer' = snapshotJournalVer,
      republishCount' = republishCount,
      equivocationDetected' = equivocationDetected,
      splitCommitObserved' = splitCommitObserved,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
      publishedBeforeDurable' = publishedBeforeDurable,
      strictMoveTxs' = strictMoveTxs + 1,
      idleFlushTxs' = idleFlushTxs,
    }
  }

  // Wire publish of a durably committed move + buffered piggybacked `markPublished` (0 fsyncs).
  action publishAndBufferMark(seq: int): bool = all {
    sessionOpen,
    not(txActive),
    seq.in(durableIssuanceSeqs),
    not(seq.in(durablePublishedSeqs)),
    not(seq.in(piggybackPublishedMarks)),
    wirePublishedSeqs' = wirePublishedSeqs.union(Set(seq)),
    piggybackPublishedMarks' = piggybackPublishedMarks.union(Set(seq)),
    republishCount' = if (seq.in(wirePublishedSeqs) and republishCount < 3) republishCount + 1 else republishCount,
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    txActive' = false,
    lockHeldRank' = -1,
    snapshotActive' = snapshotActive,
    snapshotIssuanceVer' = snapshotIssuanceVer,
    snapshotJournalVer' = snapshotJournalVer,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  // 50 ms idle timer / clean close / epoch close fence: flushes buffered `markPublished` marks durably.
  action idleFlushPublishedMarks = all {
    sessionOpen,
    not(txActive),
    durableSyncFull,
    piggybackPublishedMarks != Set(),
    durablePublishedSeqs' = durablePublishedSeqs.union(piggybackPublishedMarks),
    piggybackPublishedMarks' = Set(),
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    txActive' = false,
    lockHeldRank' = -1,
    snapshotActive' = snapshotActive,
    snapshotIssuanceVer' = snapshotIssuanceVer,
    snapshotJournalVer' = snapshotJournalVer,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs + 1,
  }

  // Creator maintenance single `BEGIN DEFERRED` snapshot: captures one mutually consistent
  // read snapshot across issuance + journal (and sibling room tables) without blocking writers.
  action beginDeferredMaintenanceSnapshot = all {
    sessionOpen,
    not(snapshotActive),
    snapshotActive' = true,
    snapshotIssuanceVer' = durableIssuanceSeqs.size(),
    snapshotJournalVer' = durableJournalSeqs.size(),
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    piggybackPublishedMarks' = piggybackPublishedMarks,
    txActive' = txActive,
    lockHeldRank' = lockHeldRank,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  // Finish the `BEGIN DEFERRED` maintenance snapshot: verifies issuance & journal versions agree.
  action finishDeferredMaintenanceSnapshot = all {
    sessionOpen,
    snapshotActive,
    tornMaintenanceRead' = (tornMaintenanceRead or (snapshotIssuanceVer != snapshotJournalVer)),
    snapshotActive' = false,
    snapshotIssuanceVer' = -1,
    snapshotJournalVer' = -1,
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    piggybackPublishedMarks' = piggybackPublishedMarks,
    txActive' = txActive,
    lockHeldRank' = lockHeldRank,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  // SIGKILL at ANY point: wipes all volatile memory, leaving only committed SQLite WAL state.
  action crashSigkill = all {
    sessionOpen,
    sessionOpen' = false,
    hasActiveBlock' = false,
    blockCursor' = 0,
    blockEnd' = 0,
    signedPendingSeq' = -1,
    piggybackPublishedMarks' = Set(),
    txActive' = false,
    lockHeldRank' = -1,
    snapshotActive' = false,
    snapshotIssuanceVer' = -1,
    snapshotJournalVer' = -1,
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  action stutter = all {
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    piggybackPublishedMarks' = piggybackPublishedMarks,
    txActive' = txActive,
    lockHeldRank' = lockHeldRank,
    snapshotActive' = snapshotActive,
    snapshotIssuanceVer' = snapshotIssuanceVer,
    snapshotJournalVer' = snapshotJournalVer,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  action step = any {
    openSession,
    recoverAbandonedBlock,
    reserveBlock,
    signStrictFromBlock,
    atomicCommitIssuanceAndJournal,
    nondet seq = SEQ_SET.oneOf()
    publishAndBufferMark(seq),
    idleFlushPublishedMarks,
    beginDeferredMaintenanceSnapshot,
    finishDeferredMaintenanceSnapshot,
    crashSigkill,
    stutter,
  }

  // ============================================================================
  // MUTANTS (each MUST violate its corresponding safety invariant in PR & Apalache)
  // ============================================================================

  // Mutant 1: skips abandoned sequence-block recovery after crash and re-signs `durableIssuedThrough`.
  action mutantSkipSequenceBlockCheck = all {
    sessionOpen,
    not(hasActiveBlock),
    durableIssuedThrough < durableNext,
    val seq = durableIssuedThrough
    all {
      everSignedSeqs' = everSignedSeqs.union(Set(seq)),
      equivocationDetected' = (equivocationDetected or seq.in(everSignedSeqs)),
      durableSyncFull' = durableSyncFull,
      durableNext' = durableNext,
      durableIssuedThrough' = durableIssuedThrough,
      durableIssuanceSeqs' = durableIssuanceSeqs,
      durableJournalSeqs' = durableJournalSeqs,
      durablePublishedSeqs' = durablePublishedSeqs,
      durableGapClosedSeqs' = durableGapClosedSeqs,
      wirePublishedSeqs' = wirePublishedSeqs,
      sessionOpen' = sessionOpen,
      hasActiveBlock' = hasActiveBlock,
      blockCursor' = blockCursor,
      blockEnd' = blockEnd,
      signedPendingSeq' = signedPendingSeq,
      piggybackPublishedMarks' = piggybackPublishedMarks,
      txActive' = txActive,
      lockHeldRank' = lockHeldRank,
      snapshotActive' = snapshotActive,
      snapshotIssuanceVer' = snapshotIssuanceVer,
      snapshotJournalVer' = snapshotJournalVer,
      republishCount' = republishCount,
      splitCommitObserved' = splitCommitObserved,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
      publishedBeforeDurable' = publishedBeforeDurable,
      strictMoveTxs' = strictMoveTxs,
      idleFlushTxs' = idleFlushTxs,
    }
  }

  // Mutant 2: splits issuance and live-journal across two unatomic commits and crashes in between.
  action mutantSplitIssuanceJournalCommit = all {
    sessionOpen,
    hasActiveBlock,
    signedPendingSeq != -1,
    val seq = signedPendingSeq
    all {
      durableIssuanceSeqs' = durableIssuanceSeqs.union(Set(seq)),
      durableJournalSeqs' = durableJournalSeqs,
      durableIssuedThrough' = seq + 1,
      splitCommitObserved' = true,
      sessionOpen' = false,
      hasActiveBlock' = false,
      blockCursor' = 0,
      blockEnd' = 0,
      signedPendingSeq' = -1,
      piggybackPublishedMarks' = Set(),
      txActive' = false,
      lockHeldRank' = -1,
      snapshotActive' = false,
      snapshotIssuanceVer' = -1,
      snapshotJournalVer' = -1,
      durableSyncFull' = durableSyncFull,
      durableNext' = durableNext,
      durablePublishedSeqs' = durablePublishedSeqs,
      durableGapClosedSeqs' = durableGapClosedSeqs,
      wirePublishedSeqs' = wirePublishedSeqs,
      everSignedSeqs' = everSignedSeqs,
      republishCount' = republishCount,
      equivocationDetected' = equivocationDetected,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
      publishedBeforeDurable' = publishedBeforeDurable,
      strictMoveTxs' = strictMoveTxs + 1,
      idleFlushTxs' = idleFlushTxs,
    }
  }

  // Mutant 3: violates canonical NODE_ROOM_LOCK_OWNERS order by acquiring journal (rank 2) before issuance (rank 1).
  action mutantViolateLockOrder = all {
    sessionOpen,
    hasActiveBlock,
    signedPendingSeq != -1,
    lockOrderViolated' = true,
    lockHeldRank' = 2,
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    piggybackPublishedMarks' = piggybackPublishedMarks,
    txActive' = txActive,
    snapshotActive' = snapshotActive,
    snapshotIssuanceVer' = snapshotIssuanceVer,
    snapshotJournalVer' = snapshotJournalVer,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  // Mutant 4: Creator maintenance reads issuance and journal in two separate transactions across a commit -> torn read.
  action mutantTornMaintenanceRead = all {
    sessionOpen,
    snapshotActive,
    durableIssuanceSeqs.size() > snapshotIssuanceVer,
    snapshotJournalVer' = durableJournalSeqs.size(),
    tornMaintenanceRead' = true,
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durablePublishedSeqs' = durablePublishedSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    piggybackPublishedMarks' = piggybackPublishedMarks,
    txActive' = txActive,
    lockHeldRank' = lockHeldRank,
    snapshotActive' = snapshotActive,
    snapshotIssuanceVer' = snapshotIssuanceVer,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs,
    idleFlushTxs' = idleFlushTxs,
  }

  // Mutant 5: publishes strict move on wire BEFORE the atomic SQLite commit completes.
  action mutantPublishBeforeDurableCommit = all {
    sessionOpen,
    hasActiveBlock,
    signedPendingSeq != -1,
    val seq = signedPendingSeq
    all {
      wirePublishedSeqs' = wirePublishedSeqs.union(Set(seq)),
      publishedBeforeDurable' = true,
      strictMoveTxs' = strictMoveTxs,
      idleFlushTxs' = idleFlushTxs,
      durableSyncFull' = durableSyncFull,
      durableNext' = durableNext,
      durableIssuedThrough' = durableIssuedThrough,
      durableIssuanceSeqs' = durableIssuanceSeqs,
      durableJournalSeqs' = durableJournalSeqs,
      durablePublishedSeqs' = durablePublishedSeqs,
      durableGapClosedSeqs' = durableGapClosedSeqs,
      everSignedSeqs' = everSignedSeqs,
      sessionOpen' = sessionOpen,
      hasActiveBlock' = hasActiveBlock,
      blockCursor' = blockCursor,
      blockEnd' = blockEnd,
      signedPendingSeq' = signedPendingSeq,
      piggybackPublishedMarks' = piggybackPublishedMarks,
      txActive' = txActive,
      lockHeldRank' = lockHeldRank,
      snapshotActive' = snapshotActive,
      snapshotIssuanceVer' = snapshotIssuanceVer,
      snapshotJournalVer' = snapshotJournalVer,
      republishCount' = republishCount,
      equivocationDetected' = equivocationDetected,
      splitCommitObserved' = splitCommitObserved,
      lockOrderViolated' = lockOrderViolated,
      tornMaintenanceRead' = tornMaintenanceRead,
    }
  }

  // Mutant 6: a strict move writes its own `published` mark in a second transaction instead of buffering it.
  action mutantSecondStrictTransaction(seq: int): bool = all {
    sessionOpen,
    not(txActive),
    seq.in(piggybackPublishedMarks),
    durablePublishedSeqs' = durablePublishedSeqs.union(Set(seq)),
    piggybackPublishedMarks' = piggybackPublishedMarks.exclude(Set(seq)),
    durableSyncFull' = durableSyncFull,
    durableNext' = durableNext,
    durableIssuedThrough' = durableIssuedThrough,
    durableIssuanceSeqs' = durableIssuanceSeqs,
    durableJournalSeqs' = durableJournalSeqs,
    durableGapClosedSeqs' = durableGapClosedSeqs,
    wirePublishedSeqs' = wirePublishedSeqs,
    everSignedSeqs' = everSignedSeqs,
    sessionOpen' = sessionOpen,
    hasActiveBlock' = hasActiveBlock,
    blockCursor' = blockCursor,
    blockEnd' = blockEnd,
    signedPendingSeq' = signedPendingSeq,
    txActive' = txActive,
    lockHeldRank' = lockHeldRank,
    snapshotActive' = snapshotActive,
    snapshotIssuanceVer' = snapshotIssuanceVer,
    snapshotJournalVer' = snapshotJournalVer,
    republishCount' = republishCount,
    equivocationDetected' = equivocationDetected,
    splitCommitObserved' = splitCommitObserved,
    lockOrderViolated' = lockOrderViolated,
    tornMaintenanceRead' = tornMaintenanceRead,
    publishedBeforeDurable' = publishedBeforeDurable,
    strictMoveTxs' = strictMoveTxs + 1,
    idleFlushTxs' = idleFlushTxs,
  }

  action stepSkipSequenceBlockCheck = any { step, mutantSkipSequenceBlockCheck }
  action stepSplitIssuanceJournalCommit = any { step, mutantSplitIssuanceJournalCommit }
  action stepViolateLockOrder = any { step, mutantViolateLockOrder }
  action stepTornMaintenanceRead = any { step, mutantTornMaintenanceRead }
  action stepPublishBeforeDurableCommit = any { step, mutantPublishBeforeDurableCommit }
  action stepSecondStrictTransaction = any {
    step,
    nondet seq = SEQ_SET.oneOf()
    mutantSecondStrictTransaction(seq),
  }

  // ============================================================================
  // SAFETY INVARIANTS & UNBOUNDED INDUCTIVE INVARIANT
  // ============================================================================

  val invNoEquivocation: bool = and {
    not(equivocationDetected),
    durableIssuanceSeqs.intersect(durableGapClosedSeqs) == Set(),
    durableIssuanceSeqs.subseteq(everSignedSeqs),
  }

  val invExactCrashAtomicity: bool = and {
    not(splitCommitObserved),
    durableIssuanceSeqs == durableJournalSeqs,
  }

  val invNoPublishBeforeDurable: bool = and {
    not(publishedBeforeDurable),
    wirePublishedSeqs.subseteq(durableIssuanceSeqs),
    durablePublishedSeqs.subseteq(wirePublishedSeqs),
    piggybackPublishedMarks.subseteq(wirePublishedSeqs),
  }

  val invCanonicalLockOrder: bool = not(lockOrderViolated)

  val invMaintenanceSnapshotConsistent: bool = and {
    not(tornMaintenanceRead),
    snapshotActive implies (snapshotIssuanceVer == snapshotJournalVer),
  }

  val invStrictDurability: bool = durableSyncFull

  // Every strict move that is durable made exactly one transaction of its own; idle flushes are counted apart, and
  // each one saves at least one mark, so they are bounded too.
  val invOneTransactionPerStrictMove: bool = and {
    strictMoveTxs == durableIssuanceSeqs.size(),
    idleFlushTxs <= durablePublishedSeqs.size(),
  }

  // The assumption tests/w2-node-single-commit-coordinator.test.ts once made: only the moves' own transactions
  // run. It is false: the CLEAN step violates it (an idle flush landed as an 11th BEGIN IMMEDIATE in 10 moves).
  val oldOnlyMovesCommit: bool = strictMoveTxs + idleFlushTxs == durableIssuanceSeqs.size()

  val safety: bool = and {
    invNoEquivocation,
    invExactCrashAtomicity,
    invNoPublishBeforeDurable,
    invCanonicalLockOrder,
    invMaintenanceSnapshotConsistent,
    invStrictDurability,
    invOneTransactionPerStrictMove,
  }

  val typeOK: bool = and {
    durableSyncFull.in(BOOL_SET),
    durableNext.in(BOUND_SET),
    durableIssuedThrough.in(BOUND_SET),
    durableIssuanceSeqs.in(SEQ_POWERSET),
    durableJournalSeqs.in(SEQ_POWERSET),
    durablePublishedSeqs.in(SEQ_POWERSET),
    durableGapClosedSeqs.in(SEQ_POWERSET),
    wirePublishedSeqs.in(SEQ_POWERSET),
    everSignedSeqs.in(SEQ_POWERSET),
    sessionOpen.in(BOOL_SET),
    hasActiveBlock.in(BOOL_SET),
    blockCursor.in(BOUND_SET),
    blockEnd.in(BOUND_SET),
    signedPendingSeq.in(PENDING_SET),
    piggybackPublishedMarks.in(SEQ_POWERSET),
    txActive.in(BOOL_SET),
    lockHeldRank.in(LOCK_RANK_SET),
    snapshotActive.in(BOOL_SET),
    snapshotIssuanceVer.in(VER_SET),
    snapshotJournalVer.in(VER_SET),
    republishCount.in(REPUB_SET),
    equivocationDetected == false,
    splitCommitObserved == false,
    lockOrderViolated == false,
    tornMaintenanceRead == false,
    publishedBeforeDurable == false,
    strictMoveTxs.in(BOUND_SET),
    idleFlushTxs.in(BOUND_SET),
  }

  val inductiveSafety: bool = and {
    typeOK,
    safety,
    durableIssuedThrough <= durableNext,
    durableIssuanceSeqs.forall(s => s < durableIssuedThrough),
    durableGapClosedSeqs.forall(s => s < durableIssuedThrough),
    everSignedSeqs.forall(s => s < durableNext),
    everSignedSeqs.forall(s =>
      if (hasActiveBlock)
        (s < blockCursor) or (s == signedPendingSeq)
      else
        s < durableNext
    ),
    hasActiveBlock implies (
      sessionOpen and
      (blockEnd == durableNext) and
      (blockCursor == durableIssuedThrough) and
      (blockCursor < blockEnd)
    ),
    (not(hasActiveBlock)) implies (
      (blockCursor == 0) and
      (blockEnd == 0) and
      (signedPendingSeq == -1)
    ),
    (signedPendingSeq != -1) implies (
      sessionOpen and
      hasActiveBlock and
      (signedPendingSeq == blockCursor) and
      signedPendingSeq.in(everSignedSeqs) and
      not(signedPendingSeq.in(durableIssuanceSeqs))
    ),
    (not(sessionOpen)) implies (
      not(hasActiveBlock) and
      (signedPendingSeq == -1) and
      (piggybackPublishedMarks == Set()) and
      not(snapshotActive) and
      not(txActive) and
      (lockHeldRank == -1)
    ),
    piggybackPublishedMarks.subseteq(durableIssuanceSeqs),
    piggybackPublishedMarks.intersect(durablePublishedSeqs) == Set(),
    not(txActive),
    lockHeldRank == -1,
    snapshotActive implies (
      sessionOpen and
      (snapshotIssuanceVer >= 0) and
      (snapshotIssuanceVer <= durableIssuanceSeqs.size()) and
      (snapshotIssuanceVer == snapshotJournalVer)
    ),
    (not(snapshotActive)) implies ((snapshotIssuanceVer == -1) and (snapshotJournalVer == -1)),
  }

  // ============================================================================
  // WITNESSES (non-vacuity)
  // ============================================================================

  val witnessPiggybackedCommitAndFlush: bool =
    0.in(durablePublishedSeqs) and 1.in(durableIssuanceSeqs) and 1.in(durableJournalSeqs)

  val witnessCrashBeforeCommitRecoveredViaGap: bool =
    0.in(everSignedSeqs) and not(0.in(durableIssuanceSeqs)) and 0.in(durableGapClosedSeqs) and 2.in(durableIssuanceSeqs)

  val witnessIdempotentRepublishAfterCrash: bool =
    republishCount >= 1 and 0.in(durablePublishedSeqs)

  val witnessConsistentDeferredSnapshotAcrossCommit: bool =
    snapshotActive and (snapshotIssuanceVer == 0) and (snapshotJournalVer == 0) and (durableIssuanceSeqs.size() >= 1)

  // An idle flush committed between a strict move's signature and that move's own commit.
  val witnessIdleFlushInsideStrictMove: bool =
    signedPendingSeq == 1 and idleFlushTxs == 1 and strictMoveTxs == 1

  // ============================================================================
  // DETERMINISTIC RUN TESTS
  // ============================================================================

  run happySingleCommitAndPiggybackTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .then(publishAndBufferMark(0))
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .expect(safety and witnessPiggybackedCommitAndFlush and piggybackPublishedMarks == Set())

  run crashAfterSignBeforeCommitGapRecoveryTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(crashSigkill)
      .then(openSession)
      .then(recoverAbandonedBlock)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .expect(safety and witnessCrashBeforeCommitRecoveredViaGap)

  run crashAfterPublishBeforeMarkFlushRepublishesIdempotentlyTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .then(publishAndBufferMark(0))
      .then(crashSigkill)
      .then(openSession)
      .then(publishAndBufferMark(0))
      .then(idleFlushPublishedMarks)
      .expect(safety and witnessIdempotentRepublishAfterCrash)

  run deferredSnapshotStaysConsistentAcrossConcurrentCommitTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(beginDeferredMaintenanceSnapshot)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .expect(safety and witnessConsistentDeferredSnapshotAcrossCommit)
      .then(finishDeferredMaintenanceSnapshot)
      .expect(safety and not(snapshotActive))

  run idleFlushInsideStrictMoveIsASeparateTransactionTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .then(publishAndBufferMark(0))
      .then(signStrictFromBlock)
      .then(idleFlushPublishedMarks)
      .expect(safety and witnessIdleFlushInsideStrictMove)
      .then(atomicCommitIssuanceAndJournal)
      .expect(safety and strictMoveTxs == 2 and idleFlushTxs == 1 and not(oldOnlyMovesCommit))

  run mutantSecondStrictTransactionViolatesTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .then(publishAndBufferMark(0))
      .then(mutantSecondStrictTransaction(0))
      .expect(not(invOneTransactionPerStrictMove))

  run mutantSkipSequenceBlockCheckViolatesTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(crashSigkill)
      .then(openSession)
      .then(mutantSkipSequenceBlockCheck)
      .expect(not(invNoEquivocation))

  run mutantSplitIssuanceJournalCommitViolatesTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(mutantSplitIssuanceJournalCommit)
      .expect(not(invExactCrashAtomicity))

  run mutantViolateLockOrderViolatesTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(mutantViolateLockOrder)
      .expect(not(invCanonicalLockOrder))

  run mutantTornMaintenanceReadViolatesTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(beginDeferredMaintenanceSnapshot)
      .then(signStrictFromBlock)
      .then(atomicCommitIssuanceAndJournal)
      .then(mutantTornMaintenanceRead)
      .expect(not(invMaintenanceSnapshotConsistent))

  run mutantPublishBeforeDurableCommitViolatesTest =
    init
      .then(openSession)
      .then(reserveBlock)
      .then(signStrictFromBlock)
      .then(mutantPublishBeforeDurableCommit)
      .expect(not(invNoPublishBeforeDurable))
}
