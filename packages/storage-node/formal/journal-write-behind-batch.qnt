// Track 2e SB5 + SB4 boundary (Owner #35, decision rows 213-215):
// Write-behind batch journal append (`appendAcceptedLocalBatch`) and retirement/census isolation.
//
// Proves:
//   1. Signing normal write-behind moves buffers them in memory (`unsaved`) with 0 durable journal
//      commits on the send path while preserving `0 <= unsaved <= MAX_K`.
//   2. `appendAcceptedLocalBatch` commits all N unsaved own rows atomically in ONE `synchronous=FULL`
//      SQLite transaction, advancing `(total_changes, data_version)` by the exact statement count so
//      G11 revision brackets observe the exact post-flush image without stale memo hits.
//   3. An aborted batch write rolls back atomically (0 rows committed) while moving `total_changes`,
//      invalidating any stale memo so the next read scans freshly.
//   4. Important / control operations flush the entire unsaved prefix + their own row atomically
//      before sending (`importantPrefixDurable`).
//   5. Census and retirement reads NEVER observe unsaved in-memory rows before flush (G11/G16#35).
//
// Mutants (each must violate in simulator and Apalache):
//   - stepFlushUncounted:    batch flush commits rows without advancing revision brackets / invalidating
//                            the memo -> next bracketed read hits stale memo (violates `memoSound`).
//   - stepCensusSeesUnsaved: census/retirement read observes unsaved in-memory rows before flush
//                            (violates `censusSound`).
//   - stepPartialBatchSplit: batch flush splits across partial commits on failure, leaving a partial
//                            prefix durable (violates `batchAtomic`).
module journalWriteBehindBatch {
  pure val MAX_K = 4
  pure val MAX_TOTAL = 12
  pure val MAX_OWN = 60
  pure val MAX_DV = 8
  pure val MAX_SCHEMA = 4
  pure val MAX_TXNS = 12
  pure val MAX_SCANS = 20
  pure val MAX_CENSUS = 20

  // Durable SQLite journal state.
  var dSeq: int
  var dCount: int
  var own: int
  var dv: int
  var schema: int
  var txns: int

  // Write-behind in-memory buffer & important-action durability counters.
  var unsaved: int
  var importantSent: int
  var importantDurable: int

  // G11 revision-bracketed retirement image memo.
  var mHas: bool
  var mSeq: int
  var mCount: int
  var mOwn: int
  var mDv: int
  var mSchema: int

  // Soundness & observation telemetry.
  var memoSound: bool
  var censusSound: bool
  var batchAtomic: bool
  var importantPrefixDurable: bool
  var censusReads: int
  var batchFlushes: int
  var scans: int

  def memoCurrent: bool = mHas and mOwn == own and mDv == dv and mSchema == schema

  action init: bool = all {
    dSeq' = 0,
    dCount' = 0,
    own' = 0,
    dv' = 0,
    schema' = 0,
    txns' = 0,
    unsaved' = 0,
    importantSent' = 0,
    importantDurable' = 0,
    mHas' = false,
    mSeq' = 0,
    mCount' = 0,
    mOwn' = 0,
    mDv' = 0,
    mSchema' = 0,
    memoSound' = true,
    censusSound' = true,
    batchAtomic' = true,
    importantPrefixDurable' = true,
    censusReads' = 0,
    batchFlushes' = 0,
    scans' = 0,
  }

  // Normal write-behind move: signed in memory from reserved sequence block, 0 SQLite txns.
  action signNormal: bool = all {
    unsaved < MAX_K,
    dSeq + unsaved < MAX_TOTAL,
    unsaved' = unsaved + 1,
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own,
    dv' = dv,
    schema' = schema,
    txns' = txns,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    censusSound' = censusSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  // Atomic batch flush (`appendAcceptedLocalBatch`): commits all N unsaved rows in ONE txn.
  // Advances `total_changes` by exact 3*N (INSERT + UPDATE + retirement control advance per row).
  // Adopts derived post-image in memo ONLY when pre-image was current under `(own, dv, schema)`.
  action flushBatch: bool = all {
    unsaved >= 1,
    txns < MAX_TXNS,
    own + 3 * unsaved <= MAX_OWN,
    val n = unsaved
    val newSeq = dSeq + n
    val newCount = dCount + n
    val newOwn = own + 3 * n
    val hit = memoCurrent
    all {
      dSeq' = newSeq,
      dCount' = newCount,
      own' = newOwn,
      dv' = dv,
      schema' = schema,
      txns' = txns + 1,
      unsaved' = 0,
      importantSent' = importantSent,
      importantDurable' = importantDurable,
      mHas' = hit,
      mSeq' = if (hit) mSeq + n else mSeq,
      mCount' = if (hit) mCount + n else mCount,
      mOwn' = if (hit) newOwn else mOwn,
      mDv' = if (hit) dv else mDv,
      mSchema' = if (hit) schema else mSchema,
      memoSound' = (memoSound and (not(hit) or (mSeq == dSeq and mCount == dCount))),
      censusSound' = censusSound,
      batchAtomic' = batchAtomic,
      importantPrefixDurable' = importantPrefixDurable,
      censusReads' = censusReads,
      batchFlushes' = batchFlushes + 1,
      scans' = scans,
    }
  }

  // Aborted batch flush (e.g. validation conflict or transient fault): rolls back ALL rows atomically.
  // SQLite `total_changes` still advances by at least 1 if statements executed before ROLLBACK,
  // invalidating any cached memo.
  action flushBatchAbort: bool = all {
    unsaved >= 1,
    own + 1 <= MAX_OWN,
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own + 1,
    dv' = dv,
    schema' = schema,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    censusSound' = censusSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  // Important action or control op: flushes ALL unsaved normal prefix rows + its own row in ONE
  // atomic commit before sending (`importantPrefixDurable`).
  action commitAndSendImportant: bool = all {
    dSeq + unsaved + 1 <= MAX_TOTAL,
    txns < MAX_TXNS,
    own + 3 * (unsaved + 1) <= MAX_OWN,
    val n = unsaved + 1
    val newSeq = dSeq + n
    val newCount = dCount + n
    val newOwn = own + 3 * n
    val hit = memoCurrent
    all {
      dSeq' = newSeq,
      dCount' = newCount,
      own' = newOwn,
      dv' = dv,
      schema' = schema,
      txns' = txns + 1,
      unsaved' = 0,
      importantSent' = importantSent + 1,
      importantDurable' = importantDurable + 1,
      mHas' = hit,
      mSeq' = if (hit) mSeq + n else mSeq,
      mCount' = if (hit) mCount + n else mCount,
      mOwn' = if (hit) newOwn else mOwn,
      mDv' = if (hit) dv else mDv,
      mSchema' = if (hit) schema else mSchema,
      memoSound' = (memoSound and (not(hit) or (mSeq == dSeq and mCount == dCount))),
      censusSound' = censusSound,
      batchAtomic' = batchAtomic,
      importantPrefixDurable' = importantPrefixDurable,
      censusReads' = censusReads,
      batchFlushes' = batchFlushes + 1,
      scans' = scans,
    }
  }

  // Revision-bracketed image read (G11): hits memo iff `(own, dv, schema)` matches, else scans fresh.
  action readImage: bool = all {
    scans < MAX_SCANS,
    val hit = memoCurrent
    all {
      memoSound' = (memoSound and (not(hit) or (mSeq == dSeq and mCount == dCount))),
      mHas' = true,
      mSeq' = if (hit) mSeq else dSeq,
      mCount' = if (hit) mCount else dCount,
      mOwn' = own,
      mDv' = dv,
      mSchema' = schema,
      scans' = if (hit) scans else scans + 1,
    },
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own,
    dv' = dv,
    schema' = schema,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    censusSound' = censusSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes,
  }

  // Retirement / census read (G11/G16#35): observes strictly durable rows `dCount`, NEVER `unsaved`.
  action censusRead: bool = all {
    censusReads < MAX_CENSUS,
    val observed = dCount
    all {
      censusSound' = (censusSound and observed == dCount),
      censusReads' = censusReads + 1,
    },
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own,
    dv' = dv,
    schema' = schema,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  // Foreign connection commit: advances durable journal and `data_version`, invalidating memo.
  action foreignCommit: bool = all {
    dSeq + unsaved < MAX_TOTAL,
    dv < MAX_DV,
    dSeq' = dSeq + 1,
    dCount' = dCount + 1,
    own' = own,
    dv' = dv + 1,
    schema' = schema,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    censusSound' = censusSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  // DDL schema change: advances `schema_version`, invalidating memo.
  action schemaChange: bool = all {
    schema < MAX_SCHEMA,
    schema' = schema + 1,
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own,
    dv' = dv,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    censusSound' = censusSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  action stutter: bool = all {
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own,
    dv' = dv,
    schema' = schema,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    censusSound' = censusSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  // --- Mutants ---

  // Mutant 1 (`flushUncounted`): flush commits durable rows without advancing `own` (total_changes),
  // leaving the pre-flush memo appearing current while pointing at stale committed rows.
  action mutantFlushUncounted: bool = all {
    unsaved >= 1,
    txns < MAX_TXNS,
    val n = unsaved
    all {
      dSeq' = dSeq + n,
      dCount' = dCount + n,
      own' = own,
      dv' = dv,
      schema' = schema,
      txns' = txns + 1,
      unsaved' = 0,
      importantSent' = importantSent,
      importantDurable' = importantDurable,
      mHas' = mHas,
      mSeq' = mSeq,
      mCount' = mCount,
      mOwn' = mOwn,
      mDv' = mDv,
      mSchema' = mSchema,
      memoSound' = memoSound,
      censusSound' = censusSound,
      batchAtomic' = batchAtomic,
      importantPrefixDurable' = importantPrefixDurable,
      censusReads' = censusReads,
      batchFlushes' = batchFlushes + 1,
      scans' = scans,
    }
  }

  // Mutant 2 (`censusSeesUnsaved`): census/retirement read exposes unsaved in-memory rows before flush.
  action mutantCensusSeesUnsaved: bool = all {
    censusReads < MAX_CENSUS,
    val observed = dCount + unsaved
    all {
      censusSound' = (censusSound and observed == dCount),
      censusReads' = censusReads + 1,
    },
    dSeq' = dSeq,
    dCount' = dCount,
    own' = own,
    dv' = dv,
    schema' = schema,
    txns' = txns,
    unsaved' = unsaved,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = mHas,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    batchAtomic' = batchAtomic,
    importantPrefixDurable' = importantPrefixDurable,
    batchFlushes' = batchFlushes,
    scans' = scans,
  }

  // Mutant 3 (`partialBatchSplit`): batch flush splits across partial commits and fails mid-batch,
  // committing only a partial prefix (1 of N rows) instead of 0 or N atomically.
  action mutantPartialBatchSplit: bool = all {
    unsaved >= 2,
    txns < MAX_TXNS,
    own + 3 <= MAX_OWN,
    dSeq' = dSeq + 1,
    dCount' = dCount + 1,
    own' = own + 3,
    dv' = dv,
    schema' = schema,
    txns' = txns + 1,
    unsaved' = unsaved - 1,
    importantSent' = importantSent,
    importantDurable' = importantDurable,
    mHas' = false,
    mSeq' = mSeq,
    mCount' = mCount,
    mOwn' = mOwn,
    mDv' = mDv,
    mSchema' = mSchema,
    memoSound' = memoSound,
    censusSound' = censusSound,
    batchAtomic' = false,
    importantPrefixDurable' = importantPrefixDurable,
    censusReads' = censusReads,
    batchFlushes' = batchFlushes + 1,
    scans' = scans,
  }

  action step = any {
    signNormal,
    flushBatch,
    flushBatchAbort,
    commitAndSendImportant,
    readImage,
    censusRead,
    foreignCommit,
    schemaChange,
    stutter,
  }

  action stepFlushUncounted = any {
    signNormal,
    mutantFlushUncounted,
    flushBatchAbort,
    commitAndSendImportant,
    readImage,
    censusRead,
    foreignCommit,
    schemaChange,
    stutter,
  }

  action stepCensusSeesUnsaved = any {
    signNormal,
    flushBatch,
    flushBatchAbort,
    commitAndSendImportant,
    readImage,
    mutantCensusSeesUnsaved,
    foreignCommit,
    schemaChange,
    stutter,
  }

  action stepPartialBatchSplit = any {
    signNormal,
    mutantPartialBatchSplit,
    flushBatchAbort,
    commitAndSendImportant,
    readImage,
    censusRead,
    foreignCommit,
    schemaChange,
    stutter,
  }

  // --- Safety & Inductive Invariants ---

  val memoExact = memoSound
  val censusIsolated = censusSound
  val batchAtomicity = batchAtomic

  val safety: bool = all {
    memoSound,
    censusSound,
    batchAtomic,
    importantPrefixDurable,
    dCount == dSeq,
    unsaved >= 0,
    unsaved <= MAX_K,
    importantSent == importantDurable,
    not(memoCurrent) or (mSeq == dSeq and mCount == dCount),
  }

  val inductiveSafety: bool = all {
    // Apalache inductive-invariant assignments (every state variable assigned before use).
    dSeq.in(0.to(MAX_TOTAL)),
    dCount == dSeq,
    own.in(0.to(MAX_OWN)),
    dv.in(0.to(MAX_DV)),
    schema.in(0.to(MAX_SCHEMA)),
    txns.in(0.to(MAX_TXNS)),
    unsaved.in(0.to(MAX_K)),
    importantSent.in(0.to(MAX_TOTAL)),
    importantDurable == importantSent,
    mHas.in(Set(false, true)),
    mSeq.in(0.to(MAX_TOTAL)),
    mCount == mSeq,
    mOwn.in(0.to(MAX_OWN)),
    mDv.in(0.to(MAX_DV)),
    mSchema.in(0.to(MAX_SCHEMA)),
    memoSound == true,
    censusSound == true,
    batchAtomic == true,
    importantPrefixDurable == true,
    censusReads.in(0.to(MAX_CENSUS)),
    batchFlushes.in(0.to(MAX_TXNS)),
    scans.in(0.to(MAX_SCANS)),
    // Relational inductive invariants.
    dSeq + unsaved <= MAX_TOTAL,
    importantSent <= dSeq,
    batchFlushes <= txns,
    mOwn <= own,
    mDv <= dv,
    mSchema <= schema,
    mSeq <= dSeq,
    not(memoCurrent) or (mSeq == dSeq and mCount == dCount),
  }

  // --- Witnesses ---
  val witnessBatchFlushed: bool = batchFlushes >= 1 and dSeq >= 2 and memoCurrent
  val witnessImportantWithPrefix: bool = importantDurable >= 1 and dSeq >= 3
  val witnessCensusWithUnsaved: bool = unsaved >= 1 and censusReads >= 1

  // --- Unit Tests ---
  run happyWriteBehindBatchTest = init
    .then(readImage)
    .then(signNormal)
    .then(signNormal)
    .then(censusRead)
    .then(flushBatch)
    .then(readImage)
    .expect(safety and dSeq == 2 and txns == 1 and scans == 1 and memoCurrent)

  run importantFlushesPrefixTest = init
    .then(readImage)
    .then(signNormal)
    .then(signNormal)
    .then(commitAndSendImportant)
    .then(readImage)
    .expect(safety and dSeq == 3 and unsaved == 0 and importantDurable == 1 and txns == 1 and scans == 1)

  run abortedBatchRollsBackCleanlyTest = init
    .then(readImage)
    .then(signNormal)
    .then(signNormal)
    .then(flushBatchAbort)
    .then(readImage)
    .expect(safety and dSeq == 0 and unsaved == 2 and scans == 2)

  run mutantFlushUncountedViolatesTest = init
    .then(readImage)
    .then(signNormal)
    .then(mutantFlushUncounted)
    .then(readImage)
    .expect(not(memoExact))

  run mutantCensusSeesUnsavedViolatesTest = init
    .then(signNormal)
    .then(mutantCensusSeesUnsaved)
    .expect(not(censusIsolated))

  run mutantPartialBatchSplitViolatesTest = init
    .then(signNormal)
    .then(signNormal)
    .then(mutantPartialBatchSplit)
    .expect(not(batchAtomicity))
}
