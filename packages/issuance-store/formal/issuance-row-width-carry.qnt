// When the native issuance capacity widths may be served from per-row facts carried on the store connection instead of
// re-deriving every retained row on every move (issuance-store/src/retirement.ts issuanceOrdinaryFinishingCapacityWidths,
// fed by storage-node node-issuance-store.ts's carried retirement rows; delta Q4a, D-Q). Each move's ordinary capacity
// derivation classified, encoded and shaped every lineage, issued and outbox row again (and encoded and hashed the whole
// rows image, whose result was discarded), so the work grew with the rows retained in the epoch (~0.78 ms per move at
// 14 rows), though only the move's own rows changed.
//
// Rows are NOT immutable: an outbox row's publish state and a lineage's next ordinal change, and retirement drains rows.
// The carried table therefore keys each entry by the row's identity AND its exact content, and lives only on the
// connection that proved the rows: it is advanced by that connection's own COMMITTED delta (a new row, a changed row's
// new content, a drained row's removal) and is valid only while the connection's G11 bracket (data_version,
// total_changes) shows nothing but those own changes. A foreign commit, a reopen or a failed write drops it, and the
// next quote re-derives every row (the full recomputation) and rebuilds it.
//
// Rows are identities 0..2; a row's content is ABSENT or a small integer (a version: a status change is a new content);
// facts(content) is the deterministic per-row derivation (width, shape, row-local classification) of that exact content.
//
// Modes:
//   fix          - the implementation: own committed deltas advance the table (add, recompute on new content, drop);
//                  a foreign commit or reopen invalidates it; an invalid table is rebuilt by the full recomputation.
//   full         - the pre-fix rule: every quote re-derives every row. Sound; violates workBounded.
//   staleEntry   - broken: an own content change keeps the entry derived from the old content: violates quoteSound.
//   removedCounted - broken: a drained row's entry stays and is still counted: violates quoteSound.
//   missedOwnRow - broken: an own new row is not added to the table: violates quoteSound.
//   ignoreForeign - broken: the bracket checks only the own change count, so a foreign commit leaves the table valid:
//                  violates quoteSound.
//
// Invariants:
//   quoteSound  - every answered quote's per-row facts equal the full recomputation over the committed rows;
//   workBounded - full recomputations never exceed 1 + foreign commits + reopens (per-move work is the own delta).
module issuanceRowWidthCarry {
  pure val ABSENT = -1
  pure val NONE = -1
  pure val IDS = Set(0, 1, 2)
  pure val CONTENTS = Set(0, 1, 2)
  pure val MAX_WRITES = 5
  pure val MAX_QUOTES = 4

  pure def facts(c: int): int = if (c == ABSENT) NONE else 2 * c + 1
  pure def full(rows: int -> int): int -> int = IDS.mapBy(i => facts(rows.get(i)))

  var mode: str
  var committed: int -> int     // each identity's committed content (ABSENT when not retained)
  var carry: int -> int         // the carried facts per identity (NONE when the table holds no entry)
  var valid: bool               // the connection's bracket still shows only own committed changes
  var writes: int
  var quotes: int
  var foreign: int
  var reopens: int
  var fullRuns: int
  var sound: bool

  action initWith(m: str): bool = all {
    mode' = m, committed' = IDS.mapBy(i => if (i == 0) 0 else ABSENT), carry' = IDS.mapBy(i => NONE),
    valid' = false, writes' = 0, quotes' = 0, foreign' = 0, reopens' = 0, fullRuns' = 0, sound' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initStaleEntry = initWith("staleEntry")
  action initRemovedCounted = initWith("removedCounted")
  action initMissedOwnRow = initWith("missedOwnRow")
  action initIgnoreForeign = initWith("ignoreForeign")

  // One own committed write on the carrying connection: row i takes content c (ABSENT drains it). The table advances by
  // exactly this delta on COMMIT (a rolled-back write changes neither the rows nor the table).
  action ownCommit(i: int, c: int): bool = all {
    writes < MAX_WRITES, committed.get(i) != c,
    val before = committed.get(i)
    val entry =
      if (c == ABSENT) (if (mode == "removedCounted") carry.get(i) else NONE)
      else if (before == ABSENT) (if (mode == "missedOwnRow") carry.get(i) else facts(c))
      else (if (mode == "staleEntry") carry.get(i) else facts(c))
    all {
      committed' = committed.set(i, c),
      carry' = if (valid) carry.set(i, entry) else carry,
      writes' = writes + 1,
      mode' = mode, valid' = valid, quotes' = quotes, foreign' = foreign, reopens' = reopens, fullRuns' = fullRuns,
      sound' = sound,
    },
  }
  action ownRollback = all {
    writes < MAX_WRITES, writes' = writes + 1,
    mode' = mode, committed' = committed, carry' = carry, valid' = valid, quotes' = quotes, foreign' = foreign,
    reopens' = reopens, fullRuns' = fullRuns, sound' = sound,
  }
  // Another connection commits: the bracket's data_version moves (ignoreForeign misses it).
  action foreignCommit(i: int, c: int): bool = all {
    writes < MAX_WRITES, committed.get(i) != c,
    committed' = committed.set(i, c), valid' = ((mode == "ignoreForeign") and valid),
    writes' = writes + 1, foreign' = foreign + 1,
    mode' = mode, carry' = carry, quotes' = quotes, reopens' = reopens, fullRuns' = fullRuns, sound' = sound,
  }
  action reopen = all {
    writes < MAX_WRITES, valid' = false, carry' = IDS.mapBy(i => NONE), writes' = writes + 1, reopens' = reopens + 1,
    mode' = mode, committed' = committed, quotes' = quotes, foreign' = foreign, fullRuns' = fullRuns, sound' = sound,
  }
  // One ordinary quote's capacity widths.
  action quote = all {
    quotes < MAX_QUOTES,
    val reference = full(committed)
    val recompute = (mode == "full") or not(valid)
    val answer = if (recompute) reference else carry
    all {
      sound' = (sound and (answer == reference)),
      carry' = if (recompute) reference else carry,
      valid' = true,
      fullRuns' = if (recompute) fullRuns + 1 else fullRuns,
      quotes' = quotes + 1,
      mode' = mode, committed' = committed, writes' = writes, foreign' = foreign, reopens' = reopens,
    },
  }
  action stutter = all {
    mode' = mode, committed' = committed, carry' = carry, valid' = valid, writes' = writes, quotes' = quotes,
    foreign' = foreign, reopens' = reopens, fullRuns' = fullRuns, sound' = sound,
  }
  action step = any {
    { nondet i = IDS.oneOf() nondet c = Set(ABSENT, 0, 1, 2).oneOf() ownCommit(i, c) },
    ownRollback,
    { nondet i = IDS.oneOf() nondet c = Set(ABSENT, 0, 1, 2).oneOf() foreignCommit(i, c) },
    reopen,
    quote,
    stutter,
  }

  val quoteSound = sound
  val workBounded = fullRuns <= 1 + foreign + reopens
  val safety = quoteSound

  run fixIssueChangeDrainTest = init.then(quote).then(ownCommit(1, 0)).then(ownCommit(0, 1)).then(ownCommit(1, ABSENT))
    .then(quote).expect(quoteSound and workBounded and (fullRuns == 1))
  run fixForeignRebuildsTest = init.then(quote).then(foreignCommit(2, 1)).then(quote)
    .expect(quoteSound and workBounded and (fullRuns == 2))
  run fixReopenRebuildsTest = init.then(quote).then(reopen).then(ownCommit(1, 2)).then(quote)
    .expect(quoteSound and workBounded and (fullRuns == 2))
  run fixRollbackKeepsTableTest = init.then(quote).then(ownRollback).then(quote).expect(quoteSound and (fullRuns == 1))
  run fullRecomputesEveryQuoteTest = initFull.then(quote).then(quote).expect(quoteSound and not(workBounded))
  run staleEntryAfterStatusChangeTest = initStaleEntry.then(quote).then(ownCommit(0, 1)).then(quote).expect(not(quoteSound))
  run removedRowStillCountedTest = initRemovedCounted.then(quote).then(ownCommit(0, ABSENT)).then(quote).expect(not(quoteSound))
  run missedOwnNewRowTest = initMissedOwnRow.then(quote).then(ownCommit(1, 0)).then(quote).expect(not(quoteSound))
  run ignoredForeignCommitTest = initIgnoreForeign.then(quote).then(foreignCommit(0, 2)).then(quote).expect(not(quoteSound))
}
