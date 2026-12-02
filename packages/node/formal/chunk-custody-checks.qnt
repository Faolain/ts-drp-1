module chunkCustodyChecks {
  // A batched drain chunk (issueReplacementBatch) under its one native replacement custody:
  //   read        the chunk's recovery census (one read for every row)
  //   context     every row's sign context, derived from that census. With the shared census a row's
  //               derivation reads nothing and awaits nothing; only its custody checks await.
  //               Before the fix: two custody checks per row (ownedReplacementSignContext).
  //               The fix: ONE custody check right after the read (chunkReplacementSignContexts).
  //   derive      the synchronous derivation of every row's context (no await: nothing interleaves)
  //   transaction the batched transaction (transactIssueBatch): per row, a custody check, then its signature.
  //               A refusal here has entered the transaction (the plane halts until recovery).
  // Custody (the AHE head, every held reservation, the whole-floor image) is lost by the environment at any
  // await. It only moves forward: a newer head, a released or preempted reservation, a later floor image never
  // return to the checked state (lost is absorbing). The mutant stepRegain lets it come back.
  //
  // Claims:
  //  - safety: every signature uses a context derived from a census read while custody was held, and is
  //    preceded by a successful custody check made after the previous row's signature (or after the read).
  //  - decision boundary (noTransactionWithLostCensus): a census read after custody was lost never enters the
  //    transaction: it is refused before it, as the per-row checks refused it. A chunk check made BEFORE the
  //    read (stepCheckBeforeRead) lets it in (refused only inside the transaction, after the plane's entry).
  //  - work: at most one custody check before the transaction (stepPreFix makes two per row: violated).
  //  - the per-row check inside the transaction stays (stepNoRowCheck violates safety), and custody's
  //    monotonicity is load-bearing (stepRegain violates safety and the decision boundary).
  pure val N = 3

  // 0 start, 1 read, 2 context checks, 3 derive, 4 transaction, 9 done.
  var pc: int
  var custody: bool
  var censusHeld: bool
  var ctx: int
  var row: int
  var checkedSinceSign: bool
  // The current row's own check inside the transaction was made.
  var rowChecked: bool
  var entered: bool
  var preChecks: int
  var badSign: bool
  var outcome: str

  val safety = not(badSign)
  val noTransactionWithLostCensus = entered implies censusHeld
  val boundedPreTransactionChecks = preChecks <= 1

  // Witnesses (expected violated: each path is reachable).
  val neverAccepted = outcome != "accepted"
  val neverRefusedBefore = outcome != "refused-before"
  val neverRefusedInside = outcome != "refused-inside"

  action init = all {
    pc' = 0, custody' = true, censusHeld' = false, ctx' = 0, row' = 0, checkedSinceSign' = false, rowChecked' = false,
    entered' = false, preChecks' = 0, badSign' = false, outcome' = "running",
  }

  action lose = all {
    pc < 9, custody,
    custody' = false,
    pc' = pc, censusHeld' = censusHeld, ctx' = ctx, row' = row, checkedSinceSign' = checkedSinceSign, rowChecked' = rowChecked,
    entered' = entered, preChecks' = preChecks, badSign' = badSign, outcome' = outcome,
  }
  action regain = all {
    pc < 9, not(custody),
    custody' = true,
    pc' = pc, censusHeld' = censusHeld, ctx' = ctx, row' = row, checkedSinceSign' = checkedSinceSign, rowChecked' = rowChecked,
    entered' = entered, preChecks' = preChecks, badSign' = badSign, outcome' = outcome,
  }

  // One chunk step. perRowContextChecks: before the fix (two per row); else one after the read, or, with
  // checkBeforeRead, one before it. rowCheck: the per-row check inside the transaction.
  // A custody check: on success the chunk goes on to `next`, else it ends refused with `refusal`.
  action custodyCheck(target: int, refusal: str, counted: bool, nextCtx: int): bool = all {
    pc' = if (custody) target else 9,
    outcome' = if (custody) outcome else refusal,
    preChecks' = if (counted) preChecks + 1 else preChecks,
    checkedSinceSign' = custody, rowChecked' = custody,
    ctx' = nextCtx,
    custody' = custody, censusHeld' = censusHeld, row' = row, entered' = entered, badSign' = badSign,
  }
  action advance(target: int): bool = all {
    pc' = target,
    custody' = custody, censusHeld' = censusHeld, ctx' = ctx, row' = row, checkedSinceSign' = checkedSinceSign, rowChecked' = rowChecked,
    entered' = entered, preChecks' = preChecks, badSign' = badSign, outcome' = outcome,
  }
  action readCensus = all {
    pc == 1,
    pc' = 2, censusHeld' = custody, checkedSinceSign' = false, rowChecked' = rowChecked,
    custody' = custody, ctx' = ctx, row' = row, entered' = entered, preChecks' = preChecks, badSign' = badSign, outcome' = outcome,
  }
  action deriveAndEnter = all {
    pc == 3,
    pc' = 4, entered' = true, rowChecked' = false,
    custody' = custody, censusHeld' = censusHeld, ctx' = ctx, row' = row, checkedSinceSign' = checkedSinceSign,
    preChecks' = preChecks, badSign' = badSign, outcome' = outcome,
  }
  action signRow = all {
    pc == 4,
    badSign' = (badSign or not(censusHeld) or not(checkedSinceSign)),
    checkedSinceSign' = false, rowChecked' = false,
    row' = row + 1,
    pc' = if (row + 1 == N) 9 else 4,
    outcome' = if (row + 1 == N) "accepted" else outcome,
    custody' = custody, censusHeld' = censusHeld, ctx' = ctx, entered' = entered, preChecks' = preChecks,
  }
  action chunkStep(perRowContextChecks: bool, checkBeforeRead: bool, rowCheck: bool): bool = any {
    all { pc == 0, (if (checkBeforeRead) pc >= 0 else pc < 0), custodyCheck(1, "refused-before", true, ctx) },
    all { pc == 0, (if (checkBeforeRead) pc < 0 else pc >= 0), advance(1) },
    readCensus,
    all { pc == 2, (if (checkBeforeRead) pc >= 0 else pc < 0), advance(3) },
    all { pc == 2, (if (checkBeforeRead) pc < 0 else pc >= 0), (if (perRowContextChecks) pc >= 0 else pc < 0),
      custodyCheck(if (ctx + 1 == 2 * N) 3 else 2, "refused-before", true, ctx + 1) },
    all { pc == 2, (if (checkBeforeRead) pc < 0 else pc >= 0), (if (perRowContextChecks) pc < 0 else pc >= 0), custodyCheck(3, "refused-before", true, ctx) },
    deriveAndEnter,
    all { pc == 4, (if (rowCheck) pc >= 0 else pc < 0), not(rowChecked), custodyCheck(4, "refused-inside", false, ctx) },
    all { pc == 4, (if (rowCheck) rowChecked else pc >= 0), signRow },
  }

  // A finished chunk stays finished.
  action finished = all {
    pc == 9,
    pc' = pc, custody' = custody, censusHeld' = censusHeld, ctx' = ctx, row' = row, checkedSinceSign' = checkedSinceSign, rowChecked' = rowChecked,
    entered' = entered, preChecks' = preChecks, badSign' = badSign, outcome' = outcome,
  }

  action stepWith(perRowContextChecks: bool, checkBeforeRead: bool, rowCheck: bool, mayRegain: bool): bool = any {
    lose, all { (if (mayRegain) pc >= 0 else pc < 0), regain }, chunkStep(perRowContextChecks, checkBeforeRead, rowCheck), finished,
  }
  // The fix: one check after the read; the per-row check inside the transaction.
  action step = stepWith(false, false, true, false)
  // Before the fix: two checks per row while deriving the contexts.
  action stepPreFix = stepWith(true, false, true, false)
  // Mutants.
  action stepCheckBeforeRead = stepWith(false, true, true, false)
  action stepNoRowCheck = stepWith(false, false, false, false)
  action stepRegain = stepWith(false, false, true, true)

  // Deterministic runs.
  action fixStep = chunkStep(false, false, true)
  action preFixStep = chunkStep(true, false, true)
  // start, read, check, derive, then N x (check, sign).
  run fixOneCheckTest =
    init.then(fixStep).then(fixStep).then(fixStep).then(fixStep)
      .then(fixStep).then(fixStep).then(fixStep).then(fixStep).then(fixStep).then(fixStep)
      .expect(outcome == "accepted" and preChecks == 1 and safety)
  run preFixTwoChecksPerRowTest =
    init.then(preFixStep).then(preFixStep)
      .then(preFixStep).then(preFixStep).then(preFixStep).then(preFixStep).then(preFixStep).then(preFixStep)
      .then(preFixStep)
      .then(preFixStep).then(preFixStep).then(preFixStep).then(preFixStep).then(preFixStep).then(preFixStep)
      .expect(outcome == "accepted" and preChecks == 2 * N and safety)
  run lossBeforeReadRefusedBeforeTest =
    init.then(lose).then(fixStep).then(fixStep).then(fixStep)
      .expect(outcome == "refused-before" and not(entered))
  run lossAfterCheckRefusedInsideTest =
    init.then(fixStep).then(fixStep).then(fixStep).then(lose).then(fixStep).then(fixStep)
      .expect(outcome == "refused-inside" and entered and safety)
}
