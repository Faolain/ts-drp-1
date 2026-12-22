// The in-process writer gate of one SQLite file (src/internal/native-writer-gate.ts): what a waiter may conclude
// from its wake-up.
//
// A holder (a read reservation, an issue's signing connection) keeps BEGIN IMMEDIATE across awaits. A writer that
// meets it waits for its release without blocking the thread. One release settles every waiter's promise, and each
// caller resumes some microtasks later, in any order and with any newcomer in between. A writer that begins while
// another holds makes SQLite's busy handler sleep the only thread that could release the holder, for the whole
// busy_timeout, and is refused.
//
// The steps kept apart: the release (settles the waits), the look at the gate that decides "free", and the write.
// A synchronous frame is one step.
//
// Modes:
//   recheck  - nativeWriterWaits: the caller looks at the gate again in the very frame in which it begins, and waits
//              again within the rest of its one budget if someone holds. Holds.
//   trust    - before: the gate looked in its own async frame and the caller began a step later on that answer
//              [threadNeverSleeps].
//   restart  - the look is repeated, but every wait gets a fresh budget [waitWithinBudget].
//   wakeOne  - a release wakes one waiter only, who is trusted to hold and release: one that throws, closes or
//              writes synchronously leaves those behind it waiting on a free file until their budget ends
//              [waiterHasAWake].
//
// Invariants:
//   threadNeverSleeps      - no writer begins while another holds.
//   waitWithinBudget       - all of one writer's waits together stay within its budget.
//   refusedOnlyAfterBudget - a writer is refused busy only once its whole budget passed.
//   waiterHasAWake         - someone holds whenever someone waits, so a release is still to come (or the budget ends).
// Temporal: everyWriterEnds - every writer ends by writing, by its refusal, or by leaving on its own.
//
// Exhaustive (quint verify --backend tlc, on a copy without the runs and the pre-fix inits, which QNT409 refuses):
// recheck keeps safety and everyWriterEnds over its whole state space, 132,212 distinct states, depth 19; trust,
// restart and wakeOne each violate safety.
module nativeWriterGateWakeup {
  pure val WRITERS = Set(1, 2, 3, 4)
  pure val BUDGET = 2
  pure val OVER = Set("wrote", "refused", "closed", "left", "slept")

  var mode: str
  // "idle", "waiting" (its promise is pending), "settled" (woken, not resumed), "free" (trust: told free, not begun),
  // "holding", or over: "wrote", "refused", "closed", "left" (threw or gave up after its wake-up), "slept"
  var state: int -> str
  var budget: int -> int   // time left of a writer's one wait bound
  var waited: int -> int   // time it really waited
  var waits: int -> int    // waits it made
  var closing: Set[int]    // writers whose owner closed

  action initWith(m: str): bool = all {
    mode' = m,
    state' = WRITERS.mapBy(_ => "idle"),
    budget' = WRITERS.mapBy(_ => BUDGET),
    waited' = WRITERS.mapBy(_ => 0),
    waits' = WRITERS.mapBy(_ => 0),
    closing' = Set(),
  }
  action init = initWith("recheck")
  action initTrust = initWith("trust")
  action initRestart = initWith("restart")
  action initWakeOne = initWith("wakeOne")

  def those(s: str): Set[int] = WRITERS.filter(w => state.get(w) == s)
  val held = those("holding") != Set()

  // Where a writer that begins now ends up: it holds across awaits, or its write is one synchronous transaction.
  def begun(across: bool): str = if (held) "slept" else if (across) "holding" else "wrote"

  action keepWaits = all { budget' = budget, waited' = waited, waits' = waits }
  action enter(w: int, s: str): bool = all { state' = state.set(w, s), keepWaits, closing' = closing, mode' = mode }
  action wait(w: int): bool = all {
    state' = state.set(w, "waiting"),
    waits' = waits.setBy(w, n => n + 1),
    budget' = if (mode == "restart") budget.set(w, BUDGET) else budget,
    waited' = waited, closing' = closing, mode' = mode,
  }

  // A writer arrives. Uncontended it looks and begins in one frame.
  action arrive(w: int, across: bool): bool = all {
    state.get(w) == "idle",
    if (held) wait(w) else enter(w, begun(across)),
  }

  // The holder's ROLLBACK and release.
  action release(w: int, chosen: int): bool = all {
    state.get(w) == "holding",
    val woken = if (mode == "wakeOne") those("waiting").filter(v => v == chosen) else those("waiting")
    all {
      woken != Set() or those("waiting") == Set(),
      state' = WRITERS.mapBy(v => if (v == w) "wrote" else if (woken.contains(v)) "settled" else state.get(v)),
    },
    keepWaits, closing' = closing, mode' = mode,
  }

  // The gate looks for a woken waiter, in a frame of its own (trust only).
  action decide(w: int): bool = all {
    mode == "trust", state.get(w) == "settled",
    if (not(held)) enter(w, "free") else if (budget.get(w) == 0) enter(w, "refused") else wait(w),
  }

  // The caller resumes: first its owner's own checks, then the gate again (but trust), then its write.
  action resume(w: int, leaves: bool, across: bool): bool = all {
    state.get(w) == (if (mode == "trust") "free" else "settled"),
    if (closing.contains(w)) enter(w, "closed")
    else if (mode != "trust" and held) (if (budget.get(w) == 0) enter(w, "refused") else wait(w))
    else enter(w, if (leaves) "left" else begun(across)),
  }

  action close(w: int): bool = all {
    Set("waiting", "settled", "free").contains(state.get(w)), not(closing.contains(w)),
    closing' = closing.union(Set(w)), state' = state, keepWaits, mode' = mode,
  }

  // Time passes between tasks: no microtask is due, and no timer is overdue.
  action tick = all {
    those("waiting") != Set(), those("settled").union(those("free")) == Set(),
    those("waiting").forall(w => budget.get(w) > 0),
    budget' = WRITERS.mapBy(w => if (state.get(w) == "waiting") budget.get(w) - 1 else budget.get(w)),
    waited' = WRITERS.mapBy(w => if (state.get(w) == "waiting") waited.get(w) + 1 else waited.get(w)),
    waits' = waits, state' = state, closing' = closing, mode' = mode,
  }
  action expire(w: int): bool = all { state.get(w) == "waiting", budget.get(w) == 0, enter(w, "settled") }

  // Every writer is over: the only state in which nothing is left to do.
  action rest = all {
    WRITERS.forall(w => OVER.contains(state.get(w))),
    state' = state, keepWaits, closing' = closing, mode' = mode,
  }

  action step = {
    nondet w = WRITERS.oneOf()
    nondet chosen = WRITERS.oneOf()
    nondet across = Set(true, false).oneOf()
    nondet leaves = Set(true, false).oneOf()
    any { arrive(w, across), release(w, chosen), decide(w), resume(w, leaves, across), close(w), tick, expire(w), rest }
  }

  val threadNeverSleeps = those("slept") == Set()
  val waitWithinBudget = WRITERS.forall(w => waited.get(w) <= BUDGET)
  val refusedOnlyAfterBudget = those("refused").forall(w => waited.get(w) >= BUDGET)
  val waiterHasAWake = those("waiting") != Set() implies held
  val safety = threadNeverSleeps and waitWithinBudget and refusedOnlyAfterBudget and waiterHasAWake

  temporal everyWriterEnds = weakFair(step, (mode, state, budget, waited, waits, closing)) implies
    eventually(WRITERS.forall(w => OVER.contains(state.get(w))))

  // The race itself: two woken waiters, one of which holds again while the other has yet to resume.
  val heldAgainBeforeResumeWitness = held and those("settled") != Set()
  val waitedTwiceThenBeganWitness = those("wrote").union(those("holding")).exists(w => waits.get(w) >= 2)
  val refusedWitness = those("refused") != Set()
  val closedWhileOthersWaitWitness = those("closed") != Set() and those("waiting") != Set()
  val leftThenAnotherWroteWitness = those("left") != Set() and those("wrote").exists(w => waits.get(w) >= 1)

  // A holder with two waiters, released.
  action wakeTwo = arrive(1, true).then(arrive(2, true)).then(arrive(3, false)).then(release(1, 2))

  run uncontendedBeginsAtOnceTest = init.then(arrive(1, true)).expect(state.get(1) == "holding" and waits.get(1) == 0)
  run secondWaiterWaitsAgainTest = init.then(wakeTwo).then(resume(2, false, true)).then(resume(3, false, false))
    .expect(state.get(3) == "waiting" and safety)
    .then(release(2, 3)).then(resume(3, false, false)).expect(state.get(3) == "wrote" and safety)
  run newcomerBeforeResumeTest = init.then(wakeTwo).then(arrive(4, true)).then(resume(2, false, true))
    .expect(state.get(2) == "waiting" and safety)
  run trustedAnswerSleepsTest = initTrust.then(wakeTwo).then(decide(2)).then(decide(3)).then(resume(2, false, true))
    .then(resume(3, false, false)).expect(state.get(3) == "slept" and not(threadNeverSleeps))
  run budgetSpansWaitsTest = init.then(arrive(1, true)).then(arrive(2, true)).then(arrive(3, true)).then(tick)
    .then(release(1, 2)).then(resume(2, false, true)).then(resume(3, false, true)).then(tick).then(expire(3))
    .then(resume(3, false, true)).expect(state.get(3) == "refused" and waited.get(3) == BUDGET and safety)
  run restartedBudgetOverrunsTest = initRestart.then(arrive(1, true)).then(arrive(2, true)).then(arrive(3, true))
    .then(tick).then(release(1, 2)).then(resume(2, false, true)).then(resume(3, false, true)).then(tick).then(tick)
    .expect(not(waitWithinBudget))
  run closedWaiterStrandsNobodyTest = init.then(wakeTwo).then(close(2)).then(resume(2, false, true))
    .then(resume(3, false, false)).expect(state.get(2) == "closed" and state.get(3) == "wrote" and safety)
  run wakeOneStrandsTest = initWakeOne.then(wakeTwo).then(resume(2, true, true))
    .expect(state.get(2) == "left" and state.get(3) == "waiting" and not(waiterHasAWake))
}
