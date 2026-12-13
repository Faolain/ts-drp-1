module poolLullSlicing {
  // Track 50, residual (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md): the
  // recovery-pool lull sliced into bounded host tasks (cooperative-work.ts backgroundCheckpoint,
  // storage-node host-slice.ts afterBackgroundSlice and the store entry boundaries).
  //
  // On Node, SQLite answers synchronously, so an awaited native call resumes the walk in the same
  // microtask drain: before the fix a lull pass (its reads, its decision, its transaction) and often
  // several passes ran in one host task (up to 270 ms measured), starving 20-30 Hz movement. The fix
  // starts the walk's next native operation after a host turn once the lane's slice is spent, but
  // only between complete native operations, never inside a transaction. The slice was 8 ms (half
  // the task bound); a garbage-collection pause (5 to 9 ms measured on Node) landing in the last step
  // of a full slice outlasted the bound, so the slice is now 4 ms (a quarter of the bound).
  //
  // Abstraction (one lull of one role, time in units of about 2 ms, one native operation each):
  //   A pass is R reads (each a native operation; the last one decides from the generations it
  //   observes), then a transaction of W native operations that commits the pass (one generation
  //   retired). The lull plans g0 - FLOOR passes. A seal may be requested at any host turn (JS runs
  //   one task at a time, so nothing arrives inside a task); foreground work runs at every host turn.
  //   Preemption is decided at a pass boundary (unchanged by the fix): a waiting seal whose close is
  //   clean (g <= CLOSE_LIMIT) stops the lull.
  //   Host turns: at a pass boundary (both rules), and, sliced, before an operation once the task
  //   has run SLICE units, unless that operation is inside the open transaction.
  //   A garbage-collection pause of up to GC units may land in any operation, at most once per host
  //   task (a scavenge is triggered by allocation, which one task's few operations do not repeat).
  //   GC is 4 units (8 ms). In real time the worst task is a prefix under the slice (4 ms) plus one
  //   step (up to 6.5 ms) plus a pause, so a step and pause above 12 ms together can still outlast
  //   the bound (a 9 ms pause on the 6.5 ms transaction); the model does not cover that residual.
  //
  // Properties:
  //   taskBound     - no host task of the lull runs longer than BOUND (16 ms: half a 30 Hz tick).
  //   atomic        - no foreground task runs while a pass's transaction is open.
  //   noDup, noLost - every pass before the cursor committed exactly once, none more than once.
  //   sameDecisions - every pass decides from exactly the generations the unsliced lull observes
  //                   (g0 - i at pass i), so capacity decisions are unchanged.
  //   sameEnd       - a finished lull ends at g0 - plan, a preempted one at the prefix it committed.
  //   noSealWaits   - no pass starts while a seal waits and its close is clean.
  //   sealBounded   - a waiting seal whose close is clean waits at most the rest of one pass.
  //
  // Inits (expected):
  //   init          - the fix (sliced, preemption): every property holds.
  //   initUnsliced  - before the fix (host turns only at pass boundaries): violates taskBound only.
  //   initSlice8    - the 8 ms slice (SLICE8 units): violates taskBound only (a pause in the last
  //                   operation of a full slice, or in the transaction it starts).
  //   initNoGc      - the 8 ms slice without pauses: every property holds (what the 8 ms slice
  //                   was sized for).
  //   initMidTxn    - mutant, yields inside the transaction: violates atomic.
  //   initDrop      - mutant, a sliced continuation resumes at the same operation of the next pass:
  //                   violates noLost and sameDecisions.
  //   initDup       - mutant, a boundary continuation replays the previous pass: violates noDup.
  //   initNoPreempt - mutant, the sliced lull no longer preempts: violates noSealWaits.
  //   sliceWitness is violated under init (a lull sliced mid-pass that finishes is reachable).
  pure val R = 6
  pure val W = 3
  pure val SLICE = 2
  pure val SLICE8 = 4
  pure val BOUND = 8
  pure val GC = 4
  pure val FLOOR = 3
  pure val MAX_G = 7
  pure val CLOSE_LIMIT = 5

  type Mode = { slice: bool, midTxn: bool, drop: bool, dup: bool, preempt: bool, sliceUnits: int, gc: bool }
  pure val FIX: Mode = { slice: true, midTxn: false, drop: false, dup: false, preempt: true, sliceUnits: SLICE,
                         gc: true }

  var mode: Mode
  var g0: int
  var g: int
  var pass: int
  // 0 = pass boundary; 1..R-1 = next read; R..R+W-1 = next transaction operation.
  var op: int
  var task: int
  var maxTask: int
  var applied: int -> int
  var decided: int -> int
  var sealWaiting: bool
  var sealWaitUnits: int
  var state: str
  var fgInTxn: bool
  var passStartedWhileSealWaiting: bool
  var midPassTurns: int
  var gcInTask: bool

  pure def plan(g0v: int): int = if (g0v > FLOOR) g0v - FLOOR else 0
  // The transaction is open between its first and its last operation.
  def insideTxn: bool = op > R and op < R + W
  def clean: bool = g <= CLOSE_LIMIT
  def sliceDue: bool = mode.slice and task >= mode.sliceUnits and (mode.midTxn or not(insideTxn))

  action initWith(m: Mode): bool = all {
    mode' = m,
    nondet g0v = FLOOR.to(MAX_G).oneOf()
    nondet seal = Set(true, false).oneOf()
    all {
      g0' = g0v,
      g' = g0v,
      sealWaiting' = seal,
    },
    pass' = 0,
    op' = 0,
    task' = 0,
    maxTask' = 0,
    applied' = 0.to(MAX_G + 1).mapBy(_ => 0),
    decided' = Map(),
    sealWaitUnits' = 0,
    state' = "running",
    fgInTxn' = false,
    passStartedWhileSealWaiting' = false,
    midPassTurns' = 0,
    gcInTask' = false,
  }
  action init = initWith(FIX)
  action initUnsliced = initWith({ ...FIX, slice: false })
  action initSlice8 = initWith({ ...FIX, sliceUnits: SLICE8 })
  action initNoGc = initWith({ ...FIX, sliceUnits: SLICE8, gc: false })
  action initMidTxn = initWith({ ...FIX, midTxn: true })
  action initDrop = initWith({ ...FIX, drop: true })
  action initDup = initWith({ ...FIX, dup: true })
  action initNoPreempt = initWith({ ...FIX, preempt: false })

  // A waiting seal pre-empts at a pass boundary when its close is clean.
  action preemptAtBoundary = all {
    state == "running",
    op == 0,
    mode.preempt,
    sealWaiting,
    clean,
    state' = "preempted",
    mode' = mode, g0' = g0, g' = g, pass' = pass, op' = op, task' = task, maxTask' = maxTask,
    applied' = applied, decided' = decided, sealWaiting' = sealWaiting, sealWaitUnits' = sealWaitUnits,
    fgInTxn' = fgInTxn, passStartedWhileSealWaiting' = passStartedWhileSealWaiting,
    midPassTurns' = midPassTurns, gcInTask' = gcInTask,
  }

  action finish = all {
    state == "running",
    op == 0,
    pass >= plan(g0),
    not(mode.preempt and sealWaiting and clean),
    state' = "done",
    mode' = mode, g0' = g0, g' = g, pass' = pass, op' = op, task' = task, maxTask' = maxTask,
    applied' = applied, decided' = decided, sealWaiting' = sealWaiting, sealWaitUnits' = sealWaitUnits,
    fgInTxn' = fgInTxn, passStartedWhileSealWaiting' = passStartedWhileSealWaiting,
    midPassTurns' = midPassTurns, gcInTask' = gcInTask,
  }

  // One native operation, in the current host task (a pause may land in it).
  action runOp = all {
    state == "running",
    not(sliceDue),
    op != 0 or (pass < plan(g0) and not(mode.preempt and sealWaiting and clean)),
    nondet pause = (if (mode.gc and not(gcInTask)) Set(0, GC) else Set(0)).oneOf()
    val ran = task + 1 + pause
    val last = op == R + W - 1
    all {
      task' = ran,
      maxTask' = if (ran > maxTask) ran else maxTask,
      sealWaitUnits' = if (sealWaiting and clean) sealWaitUnits + 1 else sealWaitUnits,
      passStartedWhileSealWaiting' = (passStartedWhileSealWaiting or (op == 0 and sealWaiting and clean)),
      decided' = if (op == R - 1) decided.put(pass, g) else decided,
      g' = if (last) g - 1 else g,
      applied' = if (last) applied.set(pass, applied.get(pass) + 1) else applied,
      pass' = if (last) pass + 1 else pass,
      op' = if (last) 0 else op + 1,
      gcInTask' = (gcInTask or pause > 0),
    },
    mode' = mode, g0' = g0, sealWaiting' = sealWaiting, state' = state, fgInTxn' = fgInTxn,
    midPassTurns' = midPassTurns,
  }

  // A host turn: foreground work runs and a seal may be requested. At a pass boundary (both
  // rules) or, sliced, once the slice is spent.
  action hostTurn = all {
    state == "running",
    task > 0,
    op == 0 or sliceDue,
    nondet seal = Set(true, false).oneOf()
    sealWaiting' = (sealWaiting or seal),
    task' = 0,
    gcInTask' = false,
    fgInTxn' = (fgInTxn or insideTxn),
    midPassTurns' = if (op != 0) midPassTurns + 1 else midPassTurns,
    // Mutants: a sliced continuation that resumes at the same operation of the next pass (the rest
    // of this pass dropped), or a boundary continuation that replays the previous pass.
    pass' = if (mode.drop and op != 0 and op < R) pass + 1 else if (mode.dup and op == 0 and pass > 0) pass - 1 else pass,
    op' = op,
    mode' = mode, g0' = g0, g' = g, maxTask' = maxTask, applied' = applied, decided' = decided,
    sealWaitUnits' = sealWaitUnits, state' = state,
    passStartedWhileSealWaiting' = passStartedWhileSealWaiting,
  }

  action stutter = all {
    state != "running",
    mode' = mode, g0' = g0, g' = g, pass' = pass, op' = op, task' = task, maxTask' = maxTask,
    applied' = applied, decided' = decided, sealWaiting' = sealWaiting, sealWaitUnits' = sealWaitUnits,
    state' = state, fgInTxn' = fgInTxn, passStartedWhileSealWaiting' = passStartedWhileSealWaiting,
    midPassTurns' = midPassTurns, gcInTask' = gcInTask,
  }

  action step = any { preemptAtBoundary, finish, runOp, hostTurn, stutter }

  val taskBound = maxTask <= BOUND
  val atomic = not(fgInTxn)
  val noDup = applied.keys().forall(i => applied.get(i) <= 1)
  val noLost = 0.to(MAX_G).forall(i => i < pass implies applied.get(i) == 1)
  val sameDecisions = decided.keys().forall(i => decided.get(i) == g0 - i)
  val sameEnd = and {
    state == "done" implies (pass == plan(g0) and g == g0 - plan(g0)),
    state == "preempted" implies g == g0 - pass,
  }
  val noSealWaits = not(passStartedWhileSealWaiting)
  val sealBounded = sealWaitUnits <= R + W
  val safetyButBound = and { atomic, noDup, noLost, sameDecisions, sameEnd, noSealWaits, sealBounded }
  val safety = and { taskBound, safetyButBound }
  val sliceWitness = not(state == "done" and midPassTurns > 0 and plan(g0) > 1)
}
