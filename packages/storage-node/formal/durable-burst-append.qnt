// Durability E, item 3 route C (design, decision row 203): a gossip burst's received rows appended in one worker call.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 8.
//
// Today each received row is its own plane FIFO job and its own journal appendAccepted: one worker round trip and one
// FULL commit (one fsync) per row. Route C hands the plane's run of consecutive plain received rows (no custody, no
// maintenance admission, not already accepted) to one journal call: one transaction, each row inside its own
// SAVEPOINT, one COMMIT, one reply carrying every row's outcome. The plane then runs each row's post-append steps in
// order, exactly as the per-row jobs would.
//
// This model checks the journal side: the batched call must answer, row by row, what the per-row calls answer, and it
// must acknowledge nothing before its COMMIT. Rows: each is valid (appended at the next sequence), a duplicate
// (idempotent, no write), or refused (no write). A crash before the COMMIT loses every staged row of the batch and
// the JS thread re-offers them by identity (idempotent), exactly as for a per-row call that died.
//
// Modes:
//   batched      - the fix: per-row savepoints, one COMMIT, acks only after it. Holds.
//   perRow       - the reference (today): one transaction and one ack per row. Holds.
//   allOrNothing - one refused row rolls the whole batch back: later valid rows are not appended [batchedEqualsPerRow].
//   ackEach      - each row is acknowledged as it is staged, before the batch's COMMIT [ackedDurable].
//
// Invariants:
//   batchedEqualsPerRow - when the call settles, the journal and every row's outcome equal the per-row reference.
//   ackedDurable        - an acknowledged row is durable.
module durableBurstAppend {
  pure val N = 3
  pure val ROWS = 0.to(N - 1)

  var mode: str
  var kind: int -> str      // per row: "valid", "dup", "refused" (chosen at init)
  var staged: int           // rows staged in the open transaction (batched) or rows done (perRow)
  var durable: int -> bool  // the row's journal entry is committed
  var stagedRow: int -> bool
  var acked: int -> bool
  var outcome: int -> str   // "", "appended", "idempotent", "refused"
  var settled: bool
  var crashed: bool

  // The per-row reference outcome of row i (rows do not depend on each other's refusal).
  pure def reference(k: str): str = if (k == "valid") "appended" else if (k == "dup") "idempotent" else "refused"

  action initKinds(m: str, k0: str, k1: str, k2: str): bool = all {
    mode' = m, kind' = Map(0 -> k0, 1 -> k1, 2 -> k2),
    staged' = 0, durable' = ROWS.mapBy(i => false), stagedRow' = ROWS.mapBy(i => false), acked' = ROWS.mapBy(i => false),
    outcome' = ROWS.mapBy(i => ""), settled' = false, crashed' = false,
  }
  pure val KINDS = Set("valid", "dup", "refused")
  action initWith(m: str): bool =
    nondet k0 = KINDS.oneOf()
    nondet k1 = KINDS.oneOf()
    nondet k2 = KINDS.oneOf()
    initKinds(m, k0, k1, k2)
  action init = initWith("batched")
  action initPerRow = initWith("perRow")
  action initAllOrNothing = initWith("allOrNothing")
  action initAckEach = initWith("ackEach")

  // The worker runs the next row of the call (inside its savepoint; perRow: its own transaction, committed and acked).
  action stageNext = all {
    not(settled), not(crashed), staged < N,
    val i = staged
    val k = kind.get(i)
    val refusedAll = mode == "allOrNothing" and k == "refused"
    all {
      staged' = if (refusedAll) N else staged + 1,
      stagedRow' = if (refusedAll) ROWS.mapBy(j => false) else stagedRow.set(i, k == "valid"),
      outcome' = if (refusedAll) ROWS.mapBy(j => "refused") else outcome.set(i, reference(k)),
      durable' = if (mode == "perRow" and k == "valid") durable.set(i, true) else durable,
      acked' = if (mode == "perRow" or mode == "ackEach") acked.set(i, true) else acked,
      settled' = (mode == "perRow" and staged + 1 == N),
    },
    mode' = mode, kind' = kind, crashed' = crashed,
  }
  // The batch's COMMIT and its one reply: every staged row durable, every row acknowledged with its outcome.
  action commitBatch = all {
    mode != "perRow", not(settled), not(crashed), staged == N,
    durable' = ROWS.mapBy(i => durable.get(i) or stagedRow.get(i)),
    acked' = ROWS.mapBy(i => true), settled' = true,
    mode' = mode, kind' = kind, staged' = staged, stagedRow' = stagedRow, outcome' = outcome, crashed' = crashed,
  }
  // The worker dies: the open transaction is discarded; committed rows stay.
  action crash = all {
    not(settled), not(crashed), crashed' = true, stagedRow' = ROWS.mapBy(i => false),
    mode' = mode, kind' = kind, staged' = staged, durable' = durable, acked' = acked, outcome' = outcome, settled' = settled,
  }

  // Nothing moves (the call settled or the worker died): keeps every bounded run enabled for the verifier.
  action stutter = all {
    mode' = mode, kind' = kind, staged' = staged, durable' = durable, stagedRow' = stagedRow, acked' = acked,
    outcome' = outcome, settled' = settled, crashed' = crashed,
  }

  action step = any { stageNext, commitBatch, crash, stutter }

  val batchedEqualsPerRow = settled implies ROWS.forall(i =>
    outcome.get(i) == reference(kind.get(i)) and durable.get(i) == (kind.get(i) == "valid"))
  val ackedDurable = ROWS.forall(i => (acked.get(i) and kind.get(i) == "valid") implies durable.get(i))
  val safety = batchedEqualsPerRow and ackedDurable

  val settledWithRefusalWitness = settled and ROWS.exists(i => kind.get(i) == "refused") and ROWS.exists(i => kind.get(i) == "valid")

  run batchedMixedTest = initKinds("batched", "valid", "refused", "valid").then(stageNext).then(stageNext).then(stageNext)
    .then(commitBatch).expect(settled and safety and durable.get(2) and not(durable.get(1)))
  run batchedCrashResolvesTest = initKinds("batched", "valid", "valid", "dup").then(stageNext).then(stageNext).then(crash)
    .expect(safety and not(durable.get(0)) and not(acked.get(0)))
  run perRowReferenceTest = initKinds("perRow", "valid", "refused", "valid").then(stageNext).then(stageNext).then(stageNext)
    .expect(settled and safety)
  run allOrNothingLosesValidTest = initKinds("allOrNothing", "valid", "refused", "valid").then(stageNext).then(stageNext)
    .then(commitBatch).expect(not(batchedEqualsPerRow))
  run ackEachBeforeCommitTest = initKinds("ackEach", "valid", "valid", "valid").then(stageNext).expect(not(ackedDurable))
}
