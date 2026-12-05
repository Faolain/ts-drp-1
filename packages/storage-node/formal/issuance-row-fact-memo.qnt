// When the native issuance row census may reuse a row's canonical fact (width, depth flag, exact bytes) from an
// earlier read instead of encoding the row again (packages/storage-node/src/internal/node-issuance-store.ts,
// retirementRows and its per-connection row fact memo).
//
// Every census read parses each SQLite row into a census row and measures it (one canonical encode per row); a
// host's move reads the whole census at least twice, so the encodes per move grew with the retained history. The
// parsed row, so its fact, is a pure function of the row's stored column values. The memo keeps, per row key
// (table, author, sequence), the column values the fact was taken from and the fact; a later read reuses the fact only
// when EVERY stored column value is equal (bytes compared, nothing encoded) and the fact is no wider than this read's
// byte limit (a wider row is measured again so the refusal stays the encoder's own). Any other row is measured and
// remembered.
//
// One row key; its stored columns are (a, b) (b models a column that changes in place, such as an outbox row's
// publish state). The fact of a row is a pure function of (a, b); its width is a + b.
//
// Modes:
//   fix         - reuse only on equal columns (all of them) and a fact within the read's limit.
//   original    - no memo: every read measures every row (sound; violates unchangedUnmeasured).
//   keyOnly     - mutant (stale memo): reuse whenever the key matches.
//   someColumns - mutant (foreign write): compares column a only, so an in-place change of b is missed.
//   anyLimit    - mutant (wrong length): reuses a fact wider than the read's limit, so the encoder's refusal is lost.
//
// Invariants:
//   factSound           - every read's outcome (fact or refusal) equals a fresh measurement's;
//   unchangedUnmeasured - a read of a row unchanged since the remembered read measures nothing (cost).
module issuanceRowFactMemo {
  pure val MAX_WRITES = 3
  pure val MAX_READS = 4

  var mode: str
  var a: int
  var b: int
  var memoA: int           // remembered column values (-1: none)
  var memoB: int
  var memoFact: int        // remembered fact (the row's width a + b)
  var writes: int
  var reads: int
  var bad: bool            // a read answered a fact or refusal unequal to a fresh measurement
  var wasted: int          // reads that measured a row unchanged since the remembered read

  pure def fact(x: int, y: int): int = x + y

  action initWith(m: str): bool = all {
    mode' = m, a' = 1, b' = 1, memoA' = -1, memoB' = -1, memoFact' = 0, writes' = 0, reads' = 0, bad' = false, wasted' = 0,
  }
  action init = initWith("fix")
  action initOriginal = initWith("original")
  action initKeyOnly = initWith("keyOnly")
  action initSomeColumns = initWith("someColumns")
  action initAnyLimit = initWith("anyLimit")

  // A writer changes one column of the row in place (another connection, or this one).
  action writeA = all {
    writes < MAX_WRITES, a' = a + 1, writes' = writes + 1,
    mode' = mode, b' = b, memoA' = memoA, memoB' = memoB, memoFact' = memoFact, reads' = reads, bad' = bad, wasted' = wasted,
  }
  action writeB = all {
    writes < MAX_WRITES, b' = b + 1, writes' = writes + 1,
    mode' = mode, a' = a, memoA' = memoA, memoB' = memoB, memoFact' = memoFact, reads' = reads, bad' = bad, wasted' = wasted,
  }

  // A census read with byte limit `limit`: a fresh measurement refuses when the row is wider than the limit (outcome
  // -1), else answers its fact.
  action readWith(limit: int): bool = all {
    reads < MAX_READS,
    val fresh = if (fact(a, b) > limit) -1 else fact(a, b)
    val columnsMatch =
      if (mode == "keyOnly") memoA >= 0
      else if (mode == "someColumns") memoA >= 0 and memoA == a
      else memoA >= 0 and memoA == a and memoB == b
    val reuse = mode != "original" and columnsMatch and (mode == "anyLimit" or memoFact <= limit)
    val answered = if (reuse) memoFact else fresh
    val unchanged = memoA == a and memoB == b and memoFact <= limit
    all {
      bad' = (bad or answered != fresh),
      wasted' = if (not(reuse) and unchanged) wasted + 1 else wasted,
      // A measured row within the limit is remembered (a refusal remembers nothing).
      memoA' = (if (reuse or fresh < 0) memoA else a),
      memoB' = (if (reuse or fresh < 0) memoB else b),
      memoFact' = (if (reuse or fresh < 0) memoFact else fresh),
      reads' = reads + 1,
      mode' = mode, a' = a, b' = b, writes' = writes,
    },
  }
  action read = { nondet limit = 1.to(6).oneOf() readWith(limit) }

  action stutter = all {
    mode' = mode, a' = a, b' = b, memoA' = memoA, memoB' = memoB, memoFact' = memoFact, writes' = writes, reads' = reads,
    bad' = bad, wasted' = wasted,
  }

  action step = any { writeA, writeB, read, stutter }

  val factSound = not(bad)
  val unchangedUnmeasured = wasted == 0
  val safety = factSound

  run fixReusesUnchangedTest = init.then(readWith(6)).then(readWith(6))
    .expect(safety and unchangedUnmeasured)
  run fixMeasuresChangedTest = init.then(readWith(6)).then(writeB).then(readWith(6))
    .expect(safety and unchangedUnmeasured and memoB == 2)
  run fixWideRowRefusedTest = init.then(readWith(6)).then(readWith(1))
    .expect(safety)
  run originalMeasuresAllTest = initOriginal.then(readWith(6)).then(readWith(6))
    .expect(safety and not(unchangedUnmeasured))
  run keyOnlyStaleTest = initKeyOnly.then(readWith(6)).then(writeA).then(readWith(6))
    .expect(not(factSound))
  run someColumnsStaleTest = initSomeColumns.then(readWith(6)).then(writeB).then(readWith(6))
    .expect(not(factSound))
  run anyLimitLosesRefusalTest = initAnyLimit.then(readWith(6)).then(readWith(1))
    .expect(not(factSound))
}
