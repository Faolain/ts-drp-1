// The admission oracle of tests/creator-retirement-crash-native.test.ts: is its verdict sound (a
// correct product passes) and complete (a product that loses or re-admits a move across the
// restart fails)? This models the TEST's accounting against the product's observable facts; the
// product rules themselves are the ones other models prove (exactly-once and re-offer dedupe:
// member-received-close-pending-release.qnt, carried-move-path.qnt; crash keeps every durable row:
// creator-close-crash-recovery.qnt).
//
// Facts taken from the code (diagnosed 2026-12-04, crash-rootcause RESUME):
//   - The kill is a SIGKILL of the whole process (test :296): the member writer dies too. A member
//     move whose issue() had not settled is either committed in the writer's outbox (its row survives)
//     or never signed (gone; losing it is allowed: it was never acknowledged).
//   - The test pushes a move id BEFORE awaiting writer.issue() (test :313-314), so the death record
//     lists an in-flight move as if it were acknowledged (diag1: edges 2-5 died "issuing:block-1-3",
//     no block-1-3 row in the writer's outbox; the test then timed out waiting for it).
//   - The reopened room replays the open epoch's durable journal through commit() and fires
//     onAcceptedVertex for each row (packages/node/src/v3-room.ts:5146, :6157, :5078); the fixture's
//     acceptedVertices list is fresh per process (long-room-core.ts:589, :771-786). So a row admitted
//     in the still-open epoch before the kill is listed again after the reopen with its ORIGINAL
//     digest (diag2: block-1-3, seq 9, epoch 4, same digest, the only block-1-3 vertex).
//   - The Grid state keeps blocks as a set by id, so a durable-state read cannot show a double.
//
// Rows are ints: row = move * 2 + kind (kind 0: the move's original row, 1: a replacement row of
// the same move). Admission identity is the row (its digest).
//
// Oracles (fixed at init):
//   BAD    the shipped test: expected = every move id pushed (death ids + post-reopen ids); count =
//          [id in the reopened durable state] + listed rows carrying the id; every count must be 1.
//   FIXED  expected = acknowledged moves (issue settled before the kill), the in-flight move iff its
//          row is in the writer's outbox at the reopen (else 0: never admitted, never in state), and
//          every post-reopen move; count = [id durable at the reopen AND no replayed row carries it]
//          + DISTINCT listed rows carrying the id; plus: every acknowledged move has a writer row,
//          and every replayed row is a writer row of a durable move.
// Product variants (fixed at init):
//   SOUND        the product as diagnosed (exactly once, nothing acknowledged lost).
//   MUT_DOUBLE   after the reopen, a replacement row of an already admitted move is admitted too
//                (re-admission across the restart, the noDedupe hazard).
//   MUT_LOSE     after the reopen, an acknowledged move's row is never admitted (lost).
//
// Properties: oracleSound (finished, product correct => the oracle passes), oracleComplete
// (finished, product wrong => the oracle fails). BAD violates oracleSound twice: the in-flight kill
// (badInflightTest) and the open-epoch replay (badReplayTest). Scope: a double that happens wholly
// before the kill inside an epoch that closed before it is invisible to any durable-state read; the
// test's pre-kill record covers it only when recorded, so MUT_DOUBLE re-admits after the reopen.
module creatorCrashAdmissionAccounting {
  pure val MOVES = 0.to(2)
  pure val ROWS = 0.to(5)

  // Member issue phases.
  pure val NONE = 0
  pure val FLIGHT = 1     // issue() called, row not committed
  pure val COMMITTED = 2  // row durable in the writer's outbox, issue() not settled
  pure val ACKED = 3      // issue() settled
  pure val UNSIGNED = 4   // died in flight: no row exists, ever

  pure val BAD = 0
  pure val FIXED = 1

  pure val SOUND = 0
  pure val MUT_DOUBLE = 1
  pure val MUT_LOSE = 2

  pure def orig(m: int): int = m * 2
  pure def repl(m: int): int = m * 2 + 1
  pure def moveOf(r: int): int = r / 2
  pure def rowsOf(m: int, rows: Set[int]): Set[int] = rows.filter(r => r / 2 == m)
  pure def movesOf(rows: Set[int]): Set[int] = rows.map(r => r / 2)

  type State = {
    oracle: int,
    product: int,
    phase: int -> int,
    preCrash: Set[int],        // moves pushed before the kill (the death record's ids)
    post: Set[int],            // moves issued after the reopen
    writerRows: Set[int],      // rows the writer signed durably
    admitted: Set[int],        // rows the creator admitted (product truth)
    openRows: Set[int],        // rows admitted in the creator's open epoch
    dropped: Set[int],         // MUT_LOSE: moves whose row is never admitted
    crashed: bool,
    deathResolved: Set[int],   // moves whose issue() settled before the kill
    outboxAtReopen: Set[int],  // the writer's durable rows read at the reopen
    durableAtReopen: Set[int], // move ids in the reopened creator's durable state
    replayedAtOpen: Set[int],  // rows listed right after the reopen (the replay)
    listed: Set[int],          // rows the fixture lists in the current process
    finished: bool,
  }

  var s: State

  action initWith(oracle: int, product: int): bool = s' = {
    oracle: oracle,
    product: product,
    phase: MOVES.mapBy(_ => NONE),
    preCrash: Set(),
    post: Set(),
    writerRows: Set(),
    admitted: Set(),
    openRows: Set(),
    dropped: Set(),
    crashed: false,
    deathResolved: Set(),
    outboxAtReopen: Set(),
    durableAtReopen: Set(),
    replayedAtOpen: Set(),
    listed: Set(),
    finished: false,
  }
  action init = initWith(FIXED, SOUND)
  action initBad = initWith(BAD, SOUND)
  action initDouble = initWith(FIXED, MUT_DOUBLE)
  action initLose = initWith(FIXED, MUT_LOSE)
  action initBadDouble = initWith(BAD, MUT_DOUBLE)

  // The driver pushes the id, then calls issue() (test :313-314).
  action issueStart(m: int): bool = all {
    not(s.finished), s.phase.get(m) == NONE,
    s' = { ...s,
      phase: s.phase.set(m, FLIGHT),
      preCrash: if (s.crashed) s.preCrash else s.preCrash.union(Set(m)),
      post: if (s.crashed) s.post.union(Set(m)) else s.post,
    },
  }

  action issueCommit(m: int): bool = all {
    s.phase.get(m) == FLIGHT,
    s' = { ...s, phase: s.phase.set(m, COMMITTED), writerRows: s.writerRows.union(Set(orig(m))) },
  }

  // issue() settles; after the kill only a post-reopen issue can settle (the old call died).
  action issueResolve(m: int): bool = all {
    s.phase.get(m) == COMMITTED, not(s.crashed) or s.post.contains(m),
    s' = { ...s, phase: s.phase.set(m, ACKED) },
  }

  // The creator admits a signed row; a re-delivered copy of an admitted move is deduplicated.
  action admit(m: int): bool = all {
    not(s.finished), s.writerRows.contains(orig(m)), rowsOf(m, s.admitted) == Set(), not(s.dropped.contains(m)),
    s' = { ...s,
      admitted: s.admitted.union(Set(orig(m))),
      openRows: s.openRows.union(Set(orig(m))),
      listed: s.listed.union(Set(orig(m))),
    },
  }

  action close: bool = all {
    not(s.finished), s.openRows != Set(),
    s' = { ...s, openRows: Set() },
  }

  // SIGKILL of the whole process, then the reopen: durable rows stay, an in-flight issue that
  // never committed is gone, and the room replays the open epoch's admitted rows.
  action crash: bool = all {
    not(s.crashed),
    s' = { ...s,
      crashed: true,
      phase: MOVES.mapBy(m => if (s.phase.get(m) == FLIGHT) UNSIGNED else s.phase.get(m)),
      deathResolved: MOVES.filter(m => s.phase.get(m) == ACKED),
      outboxAtReopen: s.writerRows,
      durableAtReopen: movesOf(s.admitted),
      replayedAtOpen: s.openRows,
      listed: s.openRows,
    },
  }

  action doubleAdmit(m: int): bool = all {
    s.product == MUT_DOUBLE, s.crashed, not(s.finished),
    s.admitted.contains(orig(m)), not(s.admitted.contains(repl(m))),
    s' = { ...s,
      writerRows: s.writerRows.union(Set(repl(m))),
      admitted: s.admitted.union(Set(repl(m))),
      openRows: s.openRows.union(Set(repl(m))),
      listed: s.listed.union(Set(repl(m))),
    },
  }

  action drop(m: int): bool = all {
    s.product == MUT_LOSE, s.crashed, not(s.finished),
    s.phase.get(m) == ACKED, rowsOf(m, s.admitted) == Set(), not(s.dropped.contains(m)),
    s' = { ...s, dropped: s.dropped.union(Set(m)) },
  }

  // The test's final read: after the reopen, every post-reopen issue settled and the product
  // delivered every signed row it will deliver (fairness).
  action finish: bool = all {
    s.crashed, not(s.finished),
    s.post.forall(m => s.phase.get(m) == ACKED),
    MOVES.forall(m => (s.writerRows.contains(orig(m)) and not(s.dropped.contains(m))) implies rowsOf(m, s.admitted) != Set()),
    s' = { ...s, finished: true },
  }

  action stutter: bool = all { s.finished, s' = s }

  action step = any {
    nondet m = MOVES.oneOf()
    any { issueStart(m), issueCommit(m), issueResolve(m), admit(m), doubleAdmit(m), drop(m) },
    close,
    crash,
    finish,
    stutter,
  }

  // ---- Product truth ----
  val exactlyOnce: bool = MOVES.forall(m => rowsOf(m, s.admitted).size() <= 1)
  val noLoss: bool = MOVES.forall(m => s.writerRows.contains(orig(m)) implies rowsOf(m, s.admitted) != Set())
  val noResurrection: bool = MOVES.forall(m => s.phase.get(m) == UNSIGNED implies rowsOf(m, s.admitted) == Set())
  val productOk: bool = exactlyOnce and noLoss and noResurrection

  // ---- The oracles (observations only) ----
  val pushed: Set[int] = s.preCrash.union(s.post)
  def badCount(m: int): int = (if (s.durableAtReopen.contains(m)) 1 else 0) + rowsOf(m, s.listed).size()
  val badVerdict: bool = pushed.forall(m => badCount(m) == 1)

  def fixedExpected(m: int): int =
    if (s.post.contains(m) or s.deathResolved.contains(m)) 1
    else if (s.outboxAtReopen.contains(orig(m))) 1
    else 0
  def fixedCount(m: int): int =
    (if (s.durableAtReopen.contains(m) and rowsOf(m, s.replayedAtOpen) == Set()) 1 else 0) + rowsOf(m, s.listed).size()
  val acknowledgedHaveRows: bool = s.deathResolved.subseteq(movesOf(s.outboxAtReopen))
  val replayIdentity: bool = s.replayedAtOpen.subseteq(s.outboxAtReopen) and movesOf(s.replayedAtOpen).subseteq(s.durableAtReopen)
  val fixedVerdict: bool = acknowledgedHaveRows and replayIdentity and pushed.forall(m => fixedCount(m) == fixedExpected(m))

  val verdict: bool = if (s.oracle == BAD) badVerdict else fixedVerdict

  // ---- Invariants ----
  val oracleSound: bool = (s.finished and productOk) implies verdict
  val oracleComplete: bool = (s.finished and not(productOk)) implies not(verdict)
  val all_: bool = oracleSound and oracleComplete

  // ---- Witnesses ----
  val someFinishedOk: bool = s.finished and productOk
  val someReplayCounted: bool = s.finished and s.replayedAtOpen != Set()
  val someInflightUnsigned: bool = s.finished and MOVES.exists(m => s.phase.get(m) == UNSIGNED and s.preCrash.contains(m))
  val someCommittedInflightLands: bool =
    s.finished and MOVES.exists(m => s.preCrash.contains(m) and s.phase.get(m) == COMMITTED and rowsOf(m, s.admitted) != Set())
  val someCaught: bool = s.finished and not(productOk) and not(verdict)

  // ---- Tests ----
  // Diag1 (edges 2-5): the kill lands inside writer.issue(block-1-3); the row never commits.
  run badInflightTest = initBad
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0)).then(admit(0)).then(close)
    .then(issueStart(1))
    .then(crash)
    .then(issueStart(2)).then(issueCommit(2)).then(issueResolve(2)).then(admit(2))
    .then(finish)
    .then(all { assert(productOk and not(badVerdict) and not(oracleSound)), stutter })
  // Diag2: block-1-3 admitted in the still-open epoch, then the kill; the reopen replays it.
  run badReplayTest = initBad
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0)).then(admit(0))
    .then(crash)
    .then(finish)
    .then(all { assert(productOk and badCount(0) == 2 and not(oracleSound)), stutter })
  // The same two runs pass the FIXED oracle.
  run fixedInflightTest = init
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0)).then(admit(0)).then(close)
    .then(issueStart(1))
    .then(crash)
    .then(issueStart(2)).then(issueCommit(2)).then(issueResolve(2)).then(admit(2))
    .then(finish)
    .then(all { assert(productOk and fixedVerdict and fixedExpected(1) == 0), stutter })
  run fixedReplayTest = init
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0)).then(admit(0))
    .then(crash)
    .then(finish)
    .then(all { assert(productOk and fixedVerdict and fixedCount(0) == 1), stutter })
  // A committed but unsettled move at the kill must land once after the reopen.
  run fixedCommittedInflightTest = init
    .then(issueStart(0)).then(issueCommit(0))
    .then(crash)
    .then(admit(0))
    .then(finish)
    .then(all { assert(productOk and fixedExpected(0) == 1 and fixedVerdict), stutter })
  // Mutants: a re-admission across the restart and a lost acknowledged move fail FIXED.
  run fixedCatchesDoubleTest = initDouble
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0)).then(admit(0))
    .then(crash)
    .then(doubleAdmit(0))
    .then(finish)
    .then(all { assert(not(productOk) and not(fixedVerdict) and fixedCount(0) == 2), stutter })
  run fixedCatchesLoseTest = initLose
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0))
    .then(crash)
    .then(drop(0))
    .then(finish)
    .then(all { assert(not(productOk) and not(fixedVerdict)), stutter })
  // BAD also fails this double (count 2), but it cannot tell it from the replay of one admission.
  run badDoubleCountsTest = initBadDouble
    .then(issueStart(0)).then(issueCommit(0)).then(issueResolve(0)).then(admit(0)).then(close)
    .then(crash)
    .then(doubleAdmit(0))
    .then(finish)
    .then(all { assert(not(productOk) and badCount(0) == 2), stutter })
}
