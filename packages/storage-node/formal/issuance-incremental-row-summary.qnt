// Migration-free S6: per-connection revision-bracketed incremental row summary for
// packages/storage-node/src/internal/node-issuance-store.ts (retirementRows, reserveUnsignedIntent,
// admitSign, #commitCandidate, compareAndMarkOutboxPublished, transactWriteSettlementPlan, #prunePrefix,
// readBoundedRecoveryCensus, readOutboxPage).
//
// Each SQLite connection (main `m` and parked issue writer `w`) maintains an in-memory summary of
// (lineages, issued, outbox, plans) bracketed by the connection's exact SQLite revision
// (total_changes, data_version, schema_version) and connection identity (connId, dropped on close/reopen).
//
// Own committed mutations (reserve, enter, commitCandidate, markPublished, writePlan, prune) compute the
// post-image delta functionally inside BEGIN IMMEDIATE, check that total_changes increased by the exact
// expected DML count and data_version/schema_version are unchanged, and publish the updated summary ONLY
// after COMMIT succeeds. After an own commit on `src`, a synchronous handoff to the idle peer connection
// `dst` on the same file checks `t2: revDst = connectionRevision(dst)` then `t3: connectionRevision(src) ==
// revSrcExpected`; only if `src`'s revision is unchanged (proving zero foreign commits between t1 and t3)
// does `dst` adopt the committed summary under `revDst`.
//
// Any foreign commit (data_version bump), DDL (schema_version bump), own rollback (total_changes bumps
// while DB state reverts; summary is dropped), unexpected total_changes delta, or close/reopen invalidates
// the summary and falls back cleanly to a fresh full SQLite retirementRows() scan (preserving G5, G9, G10,
// G11, G12, G19, G22).
//
// Modes:
//   fix                      - exact revision bracket + post-COMMIT updates + verified handoff + sorted order.
//   full                     - pre-fix baseline: full SQLite scan on every read. Safe; violates scansBounded.
//   missForeignWrite         - mutant: ignores data_version bump on foreign commit. Violates rowsExact.
//   keepSummaryAfterRollback - mutant: updates summary before COMMIT and keeps it after ROLLBACK. Violates rowsExact.
//   skipUpdateOnOwnCommit    - mutant: advances bracket on own commit without updating summary rows. Violates rowsExact.
//   wrongRowOrder            - mutant: appends newly inserted rows instead of preserving sorted (author, seq) order.
//                              Violates rowsExact.
//
// Invariants:
//   rowsExact    - every read on M or W returns exact same rows, sorted order, and retirement-image bound/digest
//                  as a fresh full SQLite retirementRows() scan.
//   scansBounded - wastedScans == 0 (zero unnecessary full scans on steady path).
//   safety       - rowsExact.
module issuanceIncrementalRowSummary {
  // Compact Apalache-friendly encoding of all 4 tables for 2 authors (0, 1):
  //   - lineages: l0, l1 encoded as state in 0..5:
  //       0 = absent, 1 = reserved(seq 0), 2 = entered(seq 0), 3 = committed(next=1), 4 = pruned(through=0)
  //   - issued/outbox ordered slots (k0, k1): author id (0 or 1) or -1 if empty (sorted ascending)
  //   - outbox published flags: pub0, pub1 (for author 0 / author 1 seq 0)
  //   - plans: planRev (-1 = absent, >= 0 = revision)
  type Rows = {
    l0: int,
    l1: int,
    k0: int,
    k1: int,
    pub0: bool,
    pub1: bool,
    planRev: int,
  }

  type Summary = {
    valid: bool,
    connId: int,
    bracketChanges: int,
    bracketDataVer: int,
    bracketSchemaVer: int,
    rows: Rows,
  }

  type ConnState = {
    connId: int,
    totalChanges: int,
    dataVer: int,
    seenDbVer: int,
    summary: Summary,
  }

  pure val EMPTY_ROWS: Rows = { l0: 0, l1: 0, k0: -1, k1: -1, pub0: false, pub1: false, planRev: -1 }
  pure val EMPTY_SUMMARY: Summary = {
    valid: false,
    connId: -1,
    bracketChanges: -1,
    bracketDataVer: -1,
    bracketSchemaVer: -1,
    rows: EMPTY_ROWS,
  }

  pure val MAX_EVENTS = 2

  pure def getLin(rows: Rows, a: int): int = if (a == 0) rows.l0 else rows.l1
  pure def setLin(rows: Rows, a: int, st: int): Rows =
    if (a == 0) { ...rows, l0: st } else { ...rows, l1: st }

  pure def isPub(rows: Rows, a: int): bool = if (a == 0) rows.pub0 else rows.pub1
  pure def setPub(rows: Rows, a: int, v: bool): Rows =
    if (a == 0) { ...rows, pub0: v } else { ...rows, pub1: v }

  pure def hasKey(rows: Rows, a: int): bool = rows.k0 == a or rows.k1 == a
  pure def keyCount(rows: Rows): int = (if (rows.k0 >= 0) 1 else 0) + (if (rows.k1 >= 0) 1 else 0)

  // Insert author key in sorted ascending order (or append out-of-order in wrongRowOrder mutant).
  pure def insertKey(rows: Rows, a: int, wrongOrder: bool): Rows =
    if (wrongOrder) {
      if (rows.k0 < 0) { ...rows, k0: a } else { ...rows, k1: a }
    } else {
      if (rows.k0 < 0) { ...rows, k0: a }
      else if (a < rows.k0) { ...rows, k0: a, k1: rows.k0 }
      else { ...rows, k1: a }
    }

  pure def removeKey(rows: Rows, a: int): Rows =
    if (rows.k0 == a) { ...rows, k0: rows.k1, k1: -1 }
    else if (rows.k1 == a) { ...rows, k1: -1 }
    else rows

  // Exact retirement-image row count bound across all 4 tables.
  pure def imageBound(rows: Rows): int =
    (if (rows.l0 > 0) 1 else 0) +
    (if (rows.l1 > 0) 1 else 0) +
    2 * keyCount(rows) +
    (if (rows.planRev >= 0) 1 else 0)

  // ---- SQLite connection revision model ----

  pure def refreshConn(c: ConnState, curDbVer: int): ConnState =
    if (c.seenDbVer == curDbVer) c
    else { ...c, dataVer: c.dataVer + 1, seenDbVer: curDbVer }

  pure def summaryMatches(m: str, c: ConnState, curSchemaVer: int): bool =
    c.summary.valid and
    c.summary.connId == c.connId and
    c.summary.bracketChanges == c.totalChanges and
    (m == "missForeignWrite" or c.summary.bracketDataVer == c.dataVer) and
    c.summary.bracketSchemaVer == curSchemaVer

  pure def makeSummary(c: ConnState, curSchemaVer: int, rows: Rows): Summary = {
    valid: true,
    connId: c.connId,
    bracketChanges: c.totalChanges,
    bracketDataVer: c.dataVer,
    bracketSchemaVer: curSchemaVer,
    rows: rows,
  }

  // Verified synchronous handoff (t1 -> t2 -> t3) from `src` (just committed at `curDbVer`) to `dst`.
  pure def handoff(
    m: str,
    src: ConnState,
    dst: ConnState,
    curDbVer: int,
    curSchemaVer: int
  ): { srcOut: ConnState, dstOut: ConnState } = {
    val dstRefreshed = refreshConn(dst, curDbVer)
    val srcRefreshed = refreshConn(src, curDbVer)
    val verified =
      src.summary.valid and
      srcRefreshed.totalChanges == src.summary.bracketChanges and
      (m == "missForeignWrite" or srcRefreshed.dataVer == src.summary.bracketDataVer) and
      curSchemaVer == src.summary.bracketSchemaVer
    if (verified)
      {
        srcOut: srcRefreshed,
        dstOut: { ...dstRefreshed, summary: makeSummary(dstRefreshed, curSchemaVer, src.summary.rows) },
      }
    else
      {
        srcOut: { ...srcRefreshed, summary: EMPTY_SUMMARY },
        dstOut: { ...dstRefreshed, summary: EMPTY_SUMMARY },
      }
  }

  // ---- State variables ----

  var mode: str
  var db: Rows
  var dbVer: int
  var schemaVer: int
  var nextConnId: int
  var mainConn: ConnState
  var writerConn: ConnState

  var fullScans: int
  var wastedScans: int
  var mNeedsScan: bool
  var wNeedsScan: bool
  var foreignCommits: int
  var rollbacks: int
  var reopens: int
  var unexpectedChanges: int
  var sound: bool

  // Witnesses
  var reachedHitM: bool
  var reachedHitW: bool
  var reachedForeignFallback: bool
  var reachedRollbackFallback: bool
  var reachedReopenFallback: bool
  var reachedPrune: bool
  var reachedMultiAuthorInsert: bool

  action initWith(m: str): bool = all {
    mode' = m,
    db' = EMPTY_ROWS,
    dbVer' = 0,
    schemaVer' = 1,
    nextConnId' = 2,
    mainConn' = { connId: 0, totalChanges: 0, dataVer: 1, seenDbVer: 0, summary: EMPTY_SUMMARY },
    writerConn' = { connId: 1, totalChanges: 0, dataVer: 1, seenDbVer: 0, summary: EMPTY_SUMMARY },
    fullScans' = 0,
    wastedScans' = 0,
    mNeedsScan' = true,
    wNeedsScan' = true,
    foreignCommits' = 0,
    rollbacks' = 0,
    reopens' = 0,
    unexpectedChanges' = 0,
    sound' = true,
    reachedHitM' = false,
    reachedHitW' = false,
    reachedForeignFallback' = false,
    reachedRollbackFallback' = false,
    reachedReopenFallback' = false,
    reachedPrune' = false,
    reachedMultiAuthorInsert' = false,
  }

  action init = initWith("fix")
  action initFull = initWith("full")
  action initMissForeignWrite = initWith("missForeignWrite")
  action initKeepSummaryAfterRollback = initWith("keepSummaryAfterRollback")
  action initSkipUpdateOnOwnCommit = initWith("skipUpdateOnOwnCommit")
  action initWrongRowOrder = initWith("wrongRowOrder")

  action unchangedMeta = all {
    mode' = mode,
    foreignCommits' = foreignCommits,
    rollbacks' = rollbacks,
    reopens' = reopens,
    unexpectedChanges' = unexpectedChanges,
    nextConnId' = nextConnId,
    schemaVer' = schemaVer,
  }

  action unchangedWitnesses = all {
    reachedHitM' = reachedHitM,
    reachedHitW' = reachedHitW,
    reachedForeignFallback' = reachedForeignFallback,
    reachedRollbackFallback' = reachedRollbackFallback,
    reachedReopenFallback' = reachedReopenFallback,
    reachedPrune' = reachedPrune,
    reachedMultiAuthorInsert' = reachedMultiAuthorInsert,
  }

  // ---- Read retirementRows() on mainConn (M) or writerConn (W) ----

  action readOn(which: str): bool = {
    val c0 = if (which == "M") mainConn else writerConn
    val c1 = refreshConn(c0, dbVer)
    val hit = mode != "full" and summaryMatches(mode, c1, schemaVer)
    val needs = if (which == "M") mNeedsScan else wNeedsScan
    val answered = if (hit) c1.summary.rows else db
    val exact = (answered == db and imageBound(answered) == imageBound(db))
    val c2 = if (hit) c1 else { ...c1, summary: makeSummary(c1, schemaVer, db) }
    all {
      unchangedMeta,
      db' = db,
      dbVer' = dbVer,
      mainConn' = (if (which == "M") c2 else mainConn),
      writerConn' = (if (which == "W") c2 else writerConn),
      fullScans' = (if (hit) fullScans else fullScans + 1),
      wastedScans' = (if (not(hit) and not(needs)) wastedScans + 1 else wastedScans),
      mNeedsScan' = (if (which == "M") false else mNeedsScan),
      wNeedsScan' = (if (which == "W") false else wNeedsScan),
      sound' = (sound and exact),
      reachedHitM' = (reachedHitM or (which == "M" and hit)),
      reachedHitW' = (reachedHitW or (which == "W" and hit)),
      reachedForeignFallback' = (reachedForeignFallback or (not(hit) and foreignCommits > 0)),
      reachedRollbackFallback' = (reachedRollbackFallback or (not(hit) and rollbacks > 0)),
      reachedReopenFallback' = (reachedReopenFallback or (not(hit) and reopens > 0)),
      reachedPrune' = reachedPrune,
      reachedMultiAuthorInsert' = reachedMultiAuthorInsert,
    }
  }
  action readM = readOn("M")
  action readW = readOn("W")

  // ---- Own committed mutations ----

  // 1. Reserve unsigned intent on writerConn (W): lineage 0 -> 1.
  action reserve(a: int): bool = {
    val w1 = refreshConn(writerConn, dbVer)
    val hit = mode != "full" and summaryMatches(mode, w1, schemaVer)
    val baseRows = if (hit) w1.summary.rows else db
    val exactRead = (baseRows == db and imageBound(baseRows) == imageBound(db))
    val newDb = setLin(db, a, 1)
    val newSumRows =
      if (mode == "skipUpdateOnOwnCommit") baseRows
      else setLin(baseRows, a, 1)
    val newDbVer = dbVer + 1
    val w2 = { ...w1, totalChanges: w1.totalChanges + 2, seenDbVer: newDbVer }
    val w3 = { ...w2, summary: makeSummary(w2, schemaVer, newSumRows) }
    all {
      getLin(db, a) == 0,
      unchangedMeta,
      db' = newDb,
      dbVer' = newDbVer,
      mainConn' = mainConn,
      writerConn' = w3,
      fullScans' = (if (hit) fullScans else fullScans + 1),
      wastedScans' = (if (not(hit) and not(wNeedsScan)) wastedScans + 1 else wastedScans),
      mNeedsScan' = true,
      wNeedsScan' = false,
      sound' = (sound and exactRead),
      reachedHitM' = reachedHitM,
      reachedHitW' = (reachedHitW or hit),
      reachedForeignFallback' = (reachedForeignFallback or (not(hit) and foreignCommits > 0)),
      reachedRollbackFallback' = (reachedRollbackFallback or (not(hit) and rollbacks > 0)),
      reachedReopenFallback' = (reachedReopenFallback or (not(hit) and reopens > 0)),
      reachedPrune' = reachedPrune,
      reachedMultiAuthorInsert' = reachedMultiAuthorInsert,
    }
  }

  // 2. Enter crypto phase on writerConn (W): lineage 1 -> 2.
  action enter(a: int): bool = {
    val w1 = refreshConn(writerConn, dbVer)
    val hadValid = mode != "full" and summaryMatches(mode, w1, schemaVer)
    val newDb = setLin(db, a, 2)
    val newDbVer = dbVer + 1
    val w2 = { ...w1, totalChanges: w1.totalChanges + 2, seenDbVer: newDbVer }
    val w3 =
      if (hadValid) {
        val nextRows =
          if (mode == "skipUpdateOnOwnCommit") w1.summary.rows
          else setLin(w1.summary.rows, a, 2)
        { ...w2, summary: makeSummary(w2, schemaVer, nextRows) }
      } else { ...w2, summary: EMPTY_SUMMARY }
    all {
      getLin(db, a) == 1,
      unchangedMeta,
      unchangedWitnesses,
      db' = newDb,
      dbVer' = newDbVer,
      mainConn' = mainConn,
      writerConn' = w3,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = true,
      wNeedsScan' = wNeedsScan,
      sound' = sound,
    }
  }

  // 3. Commit candidate on writerConn (W) + verified synchronous handoff to mainConn (M).
  action commitCandidate(a: int): bool = {
    val w1 = refreshConn(writerConn, dbVer)
    val hadValid = mode != "full" and summaryMatches(mode, w1, schemaVer)
    val newDb = insertKey(setLin(db, a, 3), a, false)
    val newDbVer = dbVer + 1
    val w2 = { ...w1, totalChanges: w1.totalChanges + 4, seenDbVer: newDbVer }
    val w3 =
      if (hadValid) {
        val nextRows =
          if (mode == "skipUpdateOnOwnCommit") w1.summary.rows
          else insertKey(setLin(w1.summary.rows, a, 3), a, mode == "wrongRowOrder")
        { ...w2, summary: makeSummary(w2, schemaVer, nextRows) }
      } else { ...w2, summary: EMPTY_SUMMARY }
    val handed = handoff(mode, w3, mainConn, newDbVer, schemaVer)
    val multiAuthor = (a == 0 and db.l1 >= 3)
    all {
      getLin(db, a) == 2,
      unchangedMeta,
      db' = newDb,
      dbVer' = newDbVer,
      mainConn' = handed.dstOut,
      writerConn' = handed.srcOut,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = wNeedsScan,
      wNeedsScan' = wNeedsScan,
      sound' = sound,
      reachedHitM' = reachedHitM,
      reachedHitW' = reachedHitW,
      reachedForeignFallback' = reachedForeignFallback,
      reachedRollbackFallback' = reachedRollbackFallback,
      reachedReopenFallback' = reachedReopenFallback,
      reachedPrune' = reachedPrune,
      reachedMultiAuthorInsert' = (reachedMultiAuthorInsert or multiAuthor),
    }
  }

  // 4. Mark outbox published on mainConn (M) + verified synchronous handoff back to writerConn (W).
  action markPublished(a: int): bool = {
    val m1 = refreshConn(mainConn, dbVer)
    val hadValid = mode != "full" and summaryMatches(mode, m1, schemaVer)
    val newDb = setPub(db, a, true)
    val newDbVer = dbVer + 1
    val m2 = { ...m1, totalChanges: m1.totalChanges + 2, seenDbVer: newDbVer }
    val m3 =
      if (hadValid) {
        val nextRows =
          if (mode == "skipUpdateOnOwnCommit") m1.summary.rows
          else setPub(m1.summary.rows, a, true)
        { ...m2, summary: makeSummary(m2, schemaVer, nextRows) }
      } else { ...m2, summary: EMPTY_SUMMARY }
    val handed = handoff(mode, m3, writerConn, newDbVer, schemaVer)
    all {
      hasKey(db, a),
      not(isPub(db, a)),
      unchangedMeta,
      unchangedWitnesses,
      db' = newDb,
      dbVer' = newDbVer,
      mainConn' = handed.srcOut,
      writerConn' = handed.dstOut,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = mNeedsScan,
      wNeedsScan' = mNeedsScan,
      sound' = sound,
    }
  }

  // 5. Write settlement plan on mainConn (M) + handoff to writerConn (W).
  action writePlan = {
    val m1 = refreshConn(mainConn, dbVer)
    val hadValid = mode != "full" and summaryMatches(mode, m1, schemaVer)
    val newDb = { ...db, planRev: db.planRev + 1 }
    val newDbVer = dbVer + 1
    val m2 = { ...m1, totalChanges: m1.totalChanges + 2, seenDbVer: newDbVer }
    val m3 =
      if (hadValid) {
        val nextRows =
          if (mode == "skipUpdateOnOwnCommit") m1.summary.rows
          else { ...m1.summary.rows, planRev: m1.summary.rows.planRev + 1 }
        { ...m2, summary: makeSummary(m2, schemaVer, nextRows) }
      } else { ...m2, summary: EMPTY_SUMMARY }
    val handed = handoff(mode, m3, writerConn, newDbVer, schemaVer)
    all {
      db.planRev < 1,
      unchangedMeta,
      unchangedWitnesses,
      db' = newDb,
      dbVer' = newDbVer,
      mainConn' = handed.srcOut,
      writerConn' = handed.dstOut,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = mNeedsScan,
      wNeedsScan' = mNeedsScan,
      sound' = sound,
    }
  }

  // 6. Prune published seq 0 on mainConn (M) + handoff to writerConn (W).
  action prune(a: int): bool = {
    val m1 = refreshConn(mainConn, dbVer)
    val hadValid = mode != "full" and summaryMatches(mode, m1, schemaVer)
    val newDb = setPub(removeKey(setLin(db, a, 4), a), a, false)
    val newDbVer = dbVer + 1
    val m2 = { ...m1, totalChanges: m1.totalChanges + 4, seenDbVer: newDbVer }
    val m3 =
      if (hadValid) {
        val nextRows =
          if (mode == "skipUpdateOnOwnCommit") m1.summary.rows
          else setPub(removeKey(setLin(m1.summary.rows, a, 4), a), a, false)
        { ...m2, summary: makeSummary(m2, schemaVer, nextRows) }
      } else { ...m2, summary: EMPTY_SUMMARY }
    val handed = handoff(mode, m3, writerConn, newDbVer, schemaVer)
    all {
      getLin(db, a) == 3,
      isPub(db, a),
      unchangedMeta,
      db' = newDb,
      dbVer' = newDbVer,
      mainConn' = handed.srcOut,
      writerConn' = handed.dstOut,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = mNeedsScan,
      wNeedsScan' = mNeedsScan,
      sound' = sound,
      reachedHitM' = reachedHitM,
      reachedHitW' = reachedHitW,
      reachedForeignFallback' = reachedForeignFallback,
      reachedRollbackFallback' = reachedRollbackFallback,
      reachedReopenFallback' = reachedReopenFallback,
      reachedPrune' = true,
      reachedMultiAuthorInsert' = reachedMultiAuthorInsert,
    }
  }

  // ---- Invalidation events ----

  // 7. Own rolled-back write on mainConn (M): DB state unchanged, totalChanges increments.
  action ownRollback = {
    val m1 = refreshConn(mainConn, dbVer)
    val mRolledBack = { ...m1, totalChanges: m1.totalChanges + 1 }
    val mOut =
      if (mode == "keepSummaryAfterRollback" and m1.summary.valid) {
        val leakedRows = { ...m1.summary.rows, planRev: db.planRev + 1 }
        { ...mRolledBack, summary: makeSummary(mRolledBack, schemaVer, leakedRows) }
      } else { ...mRolledBack, summary: EMPTY_SUMMARY }
    all {
      rollbacks < MAX_EVENTS,
      mode' = mode,
      db' = db,
      dbVer' = dbVer,
      schemaVer' = schemaVer,
      nextConnId' = nextConnId,
      mainConn' = mOut,
      writerConn' = writerConn,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = true,
      wNeedsScan' = wNeedsScan,
      foreignCommits' = foreignCommits,
      rollbacks' = rollbacks + 1,
      reopens' = reopens,
      unexpectedChanges' = unexpectedChanges,
      sound' = sound,
      unchangedWitnesses,
    }
  }

  // 8. Foreign connection commits a plan change (or DDL): bumps dbVer (and schemaVer on DDL).
  action foreignCommit(isDdl: bool): bool = {
    val newDb = if (isDdl) db else { ...db, planRev: db.planRev + 1 }
    all {
      foreignCommits < MAX_EVENTS,
      db.planRev < 2,
      mode' = mode,
      db' = newDb,
      dbVer' = dbVer + 1,
      schemaVer' = (if (isDdl) schemaVer + 1 else schemaVer),
      nextConnId' = nextConnId,
      mainConn' = mainConn,
      writerConn' = writerConn,
      fullScans' = fullScans,
      wastedScans' = wastedScans,
      mNeedsScan' = true,
      wNeedsScan' = true,
      foreignCommits' = foreignCommits + 1,
      rollbacks' = rollbacks,
      reopens' = reopens,
      unexpectedChanges' = unexpectedChanges,
      sound' = sound,
      unchangedWitnesses,
    }
  }

  // 9. Unexpected own total_changes delta on mainConn: drops summary.
  action unexpectedOwnChange = all {
    unexpectedChanges < MAX_EVENTS,
    mode' = mode,
    db' = db,
    dbVer' = dbVer,
    schemaVer' = schemaVer,
    nextConnId' = nextConnId,
    mainConn' = { ...mainConn, totalChanges: mainConn.totalChanges + 1, summary: EMPTY_SUMMARY },
    writerConn' = writerConn,
    fullScans' = fullScans,
    wastedScans' = wastedScans,
    mNeedsScan' = true,
    wNeedsScan' = wNeedsScan,
    foreignCommits' = foreignCommits,
    rollbacks' = rollbacks,
    reopens' = reopens,
    unexpectedChanges' = unexpectedChanges + 1,
    sound' = sound,
    unchangedWitnesses,
  }

  // 10. Close and reopen store (G5): fresh connections, empty summaries.
  action reopen = all {
    reopens < MAX_EVENTS,
    mode' = mode,
    db' = db,
    dbVer' = dbVer,
    schemaVer' = schemaVer,
    nextConnId' = nextConnId + 2,
    mainConn' = { connId: nextConnId, totalChanges: 0, dataVer: 1, seenDbVer: dbVer, summary: EMPTY_SUMMARY },
    writerConn' = { connId: nextConnId + 1, totalChanges: 0, dataVer: 1, seenDbVer: dbVer, summary: EMPTY_SUMMARY },
    fullScans' = fullScans,
    wastedScans' = wastedScans,
    mNeedsScan' = true,
    wNeedsScan' = true,
    foreignCommits' = foreignCommits,
    rollbacks' = rollbacks,
    reopens' = reopens + 1,
    unexpectedChanges' = unexpectedChanges,
    sound' = sound,
    unchangedWitnesses,
  }

  action stutter = all {
    unchangedMeta,
    unchangedWitnesses,
    db' = db,
    dbVer' = dbVer,
    mainConn' = mainConn,
    writerConn' = writerConn,
    fullScans' = fullScans,
    wastedScans' = wastedScans,
    mNeedsScan' = mNeedsScan,
    wNeedsScan' = wNeedsScan,
    sound' = sound,
  }

  action step = any {
    nondet w = Set("M", "W").oneOf() readOn(w),
    nondet a = Set(0, 1).oneOf() reserve(a),
    nondet a = Set(0, 1).oneOf() enter(a),
    nondet a = Set(0, 1).oneOf() commitCandidate(a),
    nondet a = Set(0, 1).oneOf() markPublished(a),
    writePlan,
    nondet a = Set(0, 1).oneOf() prune(a),
    ownRollback,
    nondet ddl = Set(false, true).oneOf() foreignCommit(ddl),
    unexpectedOwnChange,
    reopen,
  }

  // ---- Invariants ----

  val rowsExact = sound
  val scansBounded = wastedScans == 0
  val safety = rowsExact

  // ---- Deterministic run tests ----

  run fixSteadyIssueAndReadO1Test =
    init
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM).then(markPublished(0)).then(readM)
      .then(reserve(1)).then(enter(1)).then(commitCandidate(1))
      .then(readM).then(markPublished(1)).then(readM)
      .expect(safety and scansBounded and fullScans == 1 and reachedHitM and reachedHitW)

  run fixMultiAuthorSortedOrderTest =
    init
      .then(reserve(1)).then(enter(1)).then(commitCandidate(1))
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM).then(readW)
      .expect(safety and scansBounded and fullScans == 1 and reachedMultiAuthorInsert)

  run fixForeignCommitInvalidatesTest =
    init
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .then(foreignCommit(false))
      .then(readM)
      .expect(safety and scansBounded and reachedForeignFallback and fullScans == 2)

  run fixRollbackInvalidatesTest =
    init
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .then(ownRollback)
      .then(readM)
      .expect(safety and scansBounded and reachedRollbackFallback and fullScans == 2)

  run fixReopenInvalidatesTest =
    init
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .then(reopen)
      .then(readM)
      .expect(safety and scansBounded and reachedReopenFallback and fullScans == 2)

  run fixPruneAndWritePlanTest =
    init
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(markPublished(0))
      .then(writePlan)
      .then(prune(0))
      .then(readM).then(readW)
      .expect(safety and scansBounded and fullScans == 1 and reachedPrune)

  run fullViolatesScansBoundedTest =
    initFull
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM).then(readM).then(readM)
      .expect(safety and not(scansBounded))

  run missForeignWriteViolatesExactTest =
    initMissForeignWrite
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .then(foreignCommit(false))
      .then(readM)
      .expect(not(rowsExact))

  run keepSummaryAfterRollbackViolatesExactTest =
    initKeepSummaryAfterRollback
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .then(ownRollback)
      .then(readM)
      .expect(not(rowsExact))

  run skipUpdateOnOwnCommitViolatesExactTest =
    initSkipUpdateOnOwnCommit
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .expect(not(rowsExact))

  run wrongRowOrderViolatesExactTest =
    initWrongRowOrder
      .then(reserve(1)).then(enter(1)).then(commitCandidate(1))
      .then(reserve(0)).then(enter(0)).then(commitCandidate(0))
      .then(readM)
      .expect(not(rowsExact))
}
