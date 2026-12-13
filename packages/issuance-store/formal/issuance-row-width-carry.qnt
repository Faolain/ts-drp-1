// When the native issuance capacity widths may be served from per-row facts remembered from an earlier call instead of
// re-deriving every retained row on every move (issuance-store/src/retirement.ts issuanceOrdinaryFinishingCapacityWidths;
// delta Q4a, D-Q). Each move's ordinary capacity derivation classified, encoded and shaped every lineage, issued and
// outbox row again (and encoded and hashed the whole rows image, whose result was discarded), so the work grew with the
// rows retained in the epoch (~0.78 ms per move at 14 rows), though only the move's own rows changed.
//
// Rows are NOT immutable: an outbox row's publish state and a lineage's next ordinal change, and retirement drains rows.
// The census reaches the widths as a fresh decoded copy on every move, so no store revision or object identity can say
// which rows are unchanged. The remembered table therefore keys each entry by the row's identity AND keeps the exact
// content the facts were derived from (the verified-once rule: a result is reused only for identical input, so nothing
// needs invalidating for soundness). A call compares each row with its entry: equal content reuses the facts, different
// or new content derives them again (and replaces the entry), and entries for rows the call no longer retains are
// dropped. Any writer (own, foreign, another process) and any reopen are therefore sound without a bracket.
//
// Rows are identities 0..2; a row's content is ABSENT or a small integer (a version: a status change is a new content);
// facts(content) is the deterministic per-row derivation (width, shape, row-local classification) of that exact content.
// sizeOf(content) is a projection of it (a byte length): contents 0 and 2 have the same size.
//
// Modes:
//   fix            - the implementation: equal content reuses, other content re-derives, unseen entries drop.
//   full           - the pre-fix rule: every call re-derives every row. Sound; violates workBounded.
//   staleEntry     - broken: an entry is reused by identity alone (content not compared): violates quoteSound.
//   lengthKeyed    - broken: content compared by its size only (byte lengths, not bytes): violates quoteSound.
//   removedCounted - broken: an entry for a row the call no longer retains is still answered: violates quoteSound.
//   missedOwnRow   - broken: a row with no entry is skipped instead of derived: violates quoteSound.
//
// Invariants:
//   quoteSound  - every answered call's per-row facts equal the full recomputation over the committed rows;
//   workBounded - every call derives at most the rows whose content changed since the previous call, or since a
//                 reopen emptied the table (the delta).
module issuanceRowWidthCarry {
  pure val ABSENT = -1
  pure val NONE = -1
  pure val IDS = Set(0, 1, 2)
  pure val MAX_WRITES = 5
  pure val MAX_QUOTES = 4

  pure def facts(c: int): int = if (c == ABSENT) NONE else 2 * c + 1
  pure def sizeOf(c: int): int = if (c == ABSENT) NONE else c % 2
  pure def full(rows: int -> int): int -> int = IDS.mapBy(i => facts(rows.get(i)))

  var mode: str
  var committed: int -> int     // each identity's committed content (ABSENT when not retained)
  var key: int -> int           // the content each entry's facts were derived from (NONE when the table holds no entry)
  var carry: int -> int         // the remembered facts per identity (NONE when the table holds no entry)
  var previous: int -> int      // each identity's content at the previous call (ABSENT before the first, after a reopen)
  var writes: int
  var quotes: int
  var sound: bool
  var bounded: bool

  action initWith(m: str): bool = all {
    mode' = m, committed' = IDS.mapBy(i => if (i == 0) 0 else ABSENT), key' = IDS.mapBy(i => NONE),
    carry' = IDS.mapBy(i => NONE), previous' = IDS.mapBy(i => ABSENT), writes' = 0, quotes' = 0, sound' = true,
    bounded' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initStaleEntry = initWith("staleEntry")
  action initLengthKeyed = initWith("lengthKeyed")
  action initRemovedCounted = initWith("removedCounted")
  action initMissedOwnRow = initWith("missedOwnRow")

  // Any committed write, by this process's writer or any other connection or process: row i takes content c (ABSENT
  // drains it). The table is not told: it only ever answers for content equal to its entry's.
  action commit(i: int, c: int): bool = all {
    writes < MAX_WRITES, committed.get(i) != c,
    committed' = committed.set(i, c), writes' = writes + 1,
    mode' = mode, key' = key, carry' = carry, previous' = previous, quotes' = quotes, sound' = sound, bounded' = bounded,
  }
  // A reopen (or a process restart) starts from an empty table: nothing is remembered, so every row is new to it.
  action reopen = all {
    writes < MAX_WRITES, key' = IDS.mapBy(i => NONE), carry' = IDS.mapBy(i => NONE), previous' = IDS.mapBy(i => ABSENT),
    writes' = writes + 1, mode' = mode, committed' = committed, quotes' = quotes, sound' = sound, bounded' = bounded,
  }

  // Whether call-time row content c may reuse the entry derived from content k.
  pure def reusable(m: str, k: int, c: int): bool =
    if (m == "full") false
    else if (m == "staleEntry") k != NONE
    else if (m == "lengthKeyed") (k != NONE and sizeOf(k) == sizeOf(c))
    else k == c

  // One ordinary call's capacity widths over the committed rows.
  action quote = all {
    quotes < MAX_QUOTES,
    val reference = full(committed)
    val present = IDS.filter(i => committed.get(i) != ABSENT)
    val reused = present.filter(i => reusable(mode, key.get(i), committed.get(i)))
    val derived = if (mode == "missedOwnRow") present.filter(i => (key.get(i) != NONE and not(reused.contains(i))))
      else present.filter(i => not(reused.contains(i)))
    val skipped = present.filter(i => (not(reused.contains(i)) and not(derived.contains(i))))
    val changed = present.filter(i => committed.get(i) != previous.get(i))
    val keepGone = (mode == "removedCounted")
    all {
      sound' = (sound and (IDS.mapBy(i =>
        if (reused.contains(i)) carry.get(i)
        else if (derived.contains(i)) facts(committed.get(i))
        else if (skipped.contains(i)) NONE
        else if (keepGone) carry.get(i)
        else NONE) == reference)),
      bounded' = (bounded and (derived.size() <= changed.size())),
      key' = IDS.mapBy(i =>
        if (derived.contains(i)) committed.get(i)
        else if (reused.contains(i)) key.get(i)
        else if (skipped.contains(i)) NONE
        else if (keepGone) key.get(i)
        else NONE),
      carry' = IDS.mapBy(i =>
        if (derived.contains(i)) facts(committed.get(i))
        else if (reused.contains(i)) carry.get(i)
        else if (skipped.contains(i)) NONE
        else if (keepGone) carry.get(i)
        else NONE),
      previous' = committed,
      quotes' = quotes + 1,
      mode' = mode, committed' = committed, writes' = writes,
    },
  }
  action stutter = all {
    mode' = mode, committed' = committed, key' = key, carry' = carry, previous' = previous, writes' = writes,
    quotes' = quotes, sound' = sound, bounded' = bounded,
  }
  action step = any {
    { nondet i = IDS.oneOf() nondet c = Set(ABSENT, 0, 1, 2).oneOf() commit(i, c) },
    reopen,
    quote,
    stutter,
  }

  val quoteSound = sound
  val workBounded = bounded
  val safety = quoteSound

  run fixIssueChangeDrainTest = init.then(quote).then(commit(1, 0)).then(commit(0, 1)).then(commit(1, ABSENT))
    .then(quote).expect(quoteSound and workBounded)
  run fixForeignContentChangeTest = init.then(quote).then(commit(0, 2)).then(commit(2, 1)).then(quote)
    .expect(quoteSound and workBounded)
  run fixReopenRederivesTest = init.then(quote).then(reopen).then(commit(1, 2)).then(quote)
    .expect(quoteSound and workBounded)
  run fixUnchangedReusesTest = init.then(quote).then(quote).expect(quoteSound and workBounded)
  run fullRecomputesEveryQuoteTest = initFull.then(quote).then(quote).expect(quoteSound and not(workBounded))
  run staleEntryAfterStatusChangeTest = initStaleEntry.then(quote).then(commit(0, 1)).then(quote).expect(not(quoteSound))
  run lengthKeyedSameSizeChangeTest = initLengthKeyed.then(quote).then(commit(0, 2)).then(quote).expect(not(quoteSound))
  run removedRowStillCountedTest = initRemovedCounted.then(quote).then(commit(0, ABSENT)).then(quote).expect(not(quoteSound))
  run missedOwnNewRowTest = initMissedOwnRow.then(quote).then(commit(1, 0)).then(quote).expect(not(quoteSound))
}
