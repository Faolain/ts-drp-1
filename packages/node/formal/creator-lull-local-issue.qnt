module creatorLullLocalIssue {
  // Decision row 118 (amended): the creator's own moves and its scheduled recovery-pool lull.
  //
  // The lull (creator-close.ts maintainRecoveryPool) runs each bounded step (the ledger decision,
  // then each maintenance pass) in a readiness boundary of its own (row 118). A local move
  // (v3-room.ts issue) waits at the session's issue barrier (poolMaintenanceBarrier) while the lull
  // owns it, then queues for the issue drain, which issues it on the plane.
  //
  // Pre-fix (cand/int7-c6 afbeff0ca): the lull holds the barrier from its first step to its end, so
  // a move issued mid-lull waits for every later step (found in the m78 endurance gate: the creator's
  // move issued ~5 s after a rollover took 1.6-2.0 s, grid p99 1.6-1.7 s).
  // Fix: the barrier holds from the lull's start (which joins the moves already let through)
  // through its first step. Between two steps (every boundary and the maintenance job released)
  // the lull opens it (admitLocalIssues), and before it requests the next step's boundary it holds
  // it again and joins every move let through (holdLocalIssues), so no move is issued inside a step
  // and none waits behind a later step.
  //
  // Received moves (the Writer's) queue FIFO behind a step and are admitted between steps (row 118).
  // A step seals its own census; nothing may change it while the step runs (G10, G11). A waiting
  // seal stops the lull at a step boundary only where its close is clean (Track 50).
  //
  // Properties:
  //   boundedLocalWait  - a local move waits for the step in flight only: no step starts while a
  //                       move issued before that step's start still waits at the barrier.
  //   censusFixedInStep - nothing is issued or admitted while a step runs (the census it sealed is
  //                       the plane's state), and that census was sealed at this step's boundary.
  //   localConserved    - every local move is waiting, issuing or issued (nothing dropped), and
  //                       moves are issued in the order they were made.
  //   noInlineTurnover  - no close turns the pool over inline (Track 50).
  //
  // Variants:
  //   initWholeBarrier - the pre-fix lull: the barrier is held from the lull's start to its end
  //                      (violates boundedLocalWait).
  //   initNoJoin       - mutant: the next step's boundary is requested without joining the moves let
  //                      through, so one is issued inside the step (violates censusFixedInStep).
  pure val STEPS = 4        // the ledger decision, then three passes
  pure val MAX_LOCAL = 3
  pure val MAX_ARRIVALS = 2
  pure val MAX_CLOSES = 2

  type Mutants = { wholeBarrier: bool, noJoin: bool }
  pure val SOUND: Mutants = { wholeBarrier: false, noJoin: false }

  var m: Mutants
  var lullActive: bool        // a lull is scheduled or running (until its last step ends)
  var started: bool           // the lull has started (its barrier armed, its first step entered)
  var stepsLeft: int
  var inStep: bool
  var barrierOpen: bool       // the session's issue barrier lets local moves through
  var stepStarts: int
  var censusAt: int           // the step boundary at which the census in use was sealed
  var censusSize: int         // plane mutations (issued + admitted) when that census was sealed
  var mutations: int          // local moves issued + received moves admitted
  var waiting: List[int]      // local moves at the barrier, in the order they were made
  var madeAt: int -> int      // local move -> stepStarts when it was made
  var issuing: List[int]      // let through the barrier, queued for / in the issue drain
  var issued: List[int]
  var nextLocal: int
  var queue: int              // received moves queued behind a step
  var arrivals: int
  var clean: bool
  var sealWaiting: bool
  var closes: int
  var inlineTurnovers: int
  var midLullIssues: int      // local moves issued while a lull was active (between its steps)

  action initWith(mu: Mutants): bool = all {
    m' = mu,
    // The adoption has just scheduled a lull; it has not started, so moves pass freely.
    lullActive' = true,
    started' = false,
    stepsLeft' = STEPS,
    inStep' = false,
    barrierOpen' = true,
    stepStarts' = 0,
    censusAt' = 0,
    censusSize' = 0,
    mutations' = 0,
    waiting' = List(),
    madeAt' = Map(),
    issuing' = List(),
    issued' = List(),
    nextLocal' = 0,
    queue' = 0,
    arrivals' = 0,
    clean' = false,
    sealWaiting' = false,
    closes' = 0,
    inlineTurnovers' = 0,
    midLullIssues' = 0,
  }
  action init = initWith(SOUND)
  action initWholeBarrier = initWith({ ...SOUND, wholeBarrier: true })
  action initNoJoin = initWith({ ...SOUND, noJoin: true })

  action keepLocal = all {
    waiting' = waiting, madeAt' = madeAt, issuing' = issuing, issued' = issued, nextLocal' = nextLocal,
    midLullIssues' = midLullIssues,
  }
  action keepIngress = all { queue' = queue, arrivals' = arrivals }
  action keepClose = all { sealWaiting' = sealWaiting, closes' = closes, inlineTurnovers' = inlineTurnovers }
  action keepCensus = all { stepStarts' = stepStarts, censusAt' = censusAt, censusSize' = censusSize }
  action keepLull = all {
    lullActive' = lullActive, started' = started, stepsLeft' = stepsLeft, inStep' = inStep, clean' = clean,
  }

  // The player makes a move (any time). It passes the barrier at once when no lull owns it and no
  // earlier move still waits (a released barrier wakes its waiters before any later move arrives).
  action makeLocal = all {
    nextLocal < MAX_LOCAL,
    val through = (not(lullActive) or not(started) or barrierOpen) and waiting.length() == 0
    all {
      waiting' = if (through) waiting else waiting.append(nextLocal),
      issuing' = if (through) issuing.append(nextLocal) else issuing,
    },
    madeAt' = madeAt.put(nextLocal, stepStarts),
    nextLocal' = nextLocal + 1,
    issued' = issued, midLullIssues' = midLullIssues, mutations' = mutations,
    m' = m, barrierOpen' = barrierOpen,
    keepLull, keepCensus, keepIngress, keepClose,
  }

  // Waiting moves pass an open (or released) barrier, in order.
  action passBarrier = all {
    waiting.length() > 0,
    not(lullActive) or not(started) or barrierOpen,
    issuing' = waiting.foldl(issuing, (acc, id) => acc.append(id)),
    waiting' = List(),
    madeAt' = madeAt, issued' = issued, nextLocal' = nextLocal, midLullIssues' = midLullIssues,
    mutations' = mutations,
    m' = m, barrierOpen' = barrierOpen,
    keepLull, keepCensus, keepIngress, keepClose,
  }

  // The issue drain issues the head move on the plane (a plane mutation).
  action issueOne = all {
    issuing.length() > 0,
    issued' = issued.append(issuing[0]),
    issuing' = issuing.slice(1, issuing.length()),
    mutations' = mutations + 1,
    midLullIssues' = if (lullActive and started) midLullIssues + 1 else midLullIssues,
    waiting' = waiting, madeAt' = madeAt, nextLocal' = nextLocal,
    m' = m, barrierOpen' = barrierOpen,
    keepLull, keepCensus, keepIngress, keepClose,
  }

  // A received move reaches ingress (queued FIFO; row 118).
  action arrive = all {
    arrivals < MAX_ARRIVALS,
    queue' = queue + 1,
    arrivals' = arrivals + 1,
    mutations' = mutations,
    m' = m, barrierOpen' = barrierOpen,
    keepLocal, keepLull, keepCensus, keepClose,
  }

  // A queued received move is admitted outside any step (row 118).
  action admitRemote = all {
    queue > 0,
    not(inStep),
    queue' = queue - 1,
    mutations' = mutations + 1,
    arrivals' = arrivals,
    m' = m, barrierOpen' = barrierOpen,
    keepLocal, keepLull, keepCensus, keepClose,
  }

  // The lull starts (v3-room maintainRecoveryPool): it arms the barrier, joins the moves already let
  // through, and its first step's boundary enters (deferrable: no queued ingress). The point reads in
  // between admit nothing and the barrier is held, so the step seals the plane's state.
  action startLull = all {
    lullActive,
    not(started),
    queue == 0,
    issuing.length() == 0,
    started' = true,
    inStep' = true,
    barrierOpen' = false,
    stepStarts' = stepStarts + 1,
    censusAt' = stepStarts + 1,
    censusSize' = mutations,
    mutations' = mutations,
    m' = m, lullActive' = lullActive, stepsLeft' = stepsLeft, clean' = clean,
    keepLocal, keepIngress, keepClose,
  }

  // A later step's boundary enters. Fix: the barrier holds again first and the moves it let
  // through are joined (holdLocalIssues); the no-join mutant skips the join. The boundary is
  // deferrable (no queued ingress) and a clean waiting close stops the lull instead.
  action enterStep = all {
    lullActive,
    started,
    not(inStep),
    stepsLeft > 0,
    queue == 0,
    not(sealWaiting and clean),
    // The moves an open barrier woke have passed it (they resume before the lull's next host turn).
    not(barrierOpen) or waiting.length() == 0,
    m.noJoin or issuing.length() == 0,
    inStep' = true,
    barrierOpen' = false,
    stepStarts' = stepStarts + 1,
    censusAt' = stepStarts + 1,
    censusSize' = mutations,
    mutations' = mutations,
    m' = m, lullActive' = lullActive, started' = started, stepsLeft' = stepsLeft, clean' = clean,
    keepLocal, keepIngress, keepClose,
  }

  // The step completes and its boundary releases. Fix: the barrier opens until the next step is
  // requested (admitLocalIssues); the pre-fix lull keeps it held until the lull ends.
  action finishStep = all {
    inStep,
    inStep' = false,
    stepsLeft' = stepsLeft - 1,
    lullActive' = stepsLeft > 1,
    started' = started,
    barrierOpen' = (stepsLeft > 1 and not(m.wholeBarrier)),
    clean' = (clean or stepsLeft < STEPS),
    mutations' = mutations,
    m' = m,
    keepCensus, keepLocal, keepIngress, keepClose,
  }

  // A waiting clean close stops the lull at a step boundary; the rest is owed (Track 50).
  action preempt = all {
    lullActive,
    started,
    not(inStep),
    stepsLeft < STEPS,
    sealWaiting,
    clean,
    lullActive' = false,
    started' = started,
    stepsLeft' = 0,
    barrierOpen' = false,
    inStep' = inStep, clean' = clean, mutations' = mutations,
    m' = m,
    keepCensus, keepLocal, keepIngress, keepClose,
  }

  action requestSeal = all {
    not(sealWaiting),
    closes < MAX_CLOSES,
    sealWaiting' = true,
    closes' = closes, inlineTurnovers' = inlineTurnovers,
    mutations' = mutations, m' = m, barrierOpen' = barrierOpen,
    keepLull, keepCensus, keepLocal, keepIngress,
  }

  // The close runs once no lull is active; its adoption schedules the next lull.
  action close = all {
    sealWaiting,
    not(inStep),
    not(lullActive),
    // The barrier's release woke every waiting move before the close was admitted.
    waiting.length() == 0,
    sealWaiting' = false,
    closes' = closes + 1,
    inlineTurnovers' = if (clean) inlineTurnovers else inlineTurnovers + 1,
    clean' = false,
    lullActive' = true,
    started' = false,
    stepsLeft' = STEPS,
    barrierOpen' = true,
    inStep' = inStep, mutations' = mutations, m' = m,
    keepCensus, keepLocal, keepIngress,
  }

  action stutter = all {
    m' = m, barrierOpen' = barrierOpen, mutations' = mutations,
    keepLull, keepCensus, keepLocal, keepIngress, keepClose,
  }

  action step = any {
    makeLocal, passBarrier, issueOne, arrive, admitRemote, startLull, enterStep, finishStep, preempt, requestSeal,
    close, stutter,
  }

  // ---- properties ----

  val boundedLocalWait: bool = waiting.foldl(true, (acc, id) => acc and madeAt.get(id) == stepStarts)

  val censusFixedInStep: bool = inStep implies (mutations == censusSize and censusAt == stepStarts)

  val inOrder: List[int] = issued.concat(issuing).concat(waiting)
  val localConserved: bool = and {
    inOrder.length() == nextLocal,
    inOrder.indices().forall(i => inOrder[i] == i),
  }

  val noInlineTurnover: bool = inlineTurnovers == 0

  val safety: bool = boundedLocalWait and censusFixedInStep and localConserved and noInlineTurnover

  // ---- witnesses (each must be reached by the sound model) ----

  // A local move issued between two steps of a running lull (boundedLocalWait is not vacuous).
  val reachedMidLullIssue: bool = midLullIssues > 0
  // A local move waited at the barrier while a step ran.
  val reachedWaitBehindStep: bool = inStep and waiting.length() > 0
  // A received move and a local move both landed mid-lull, and a later step still ran.
  val reachedMixedGap: bool = midLullIssues > 0 and arrivals > 0 and queue == 0 and inStep
  // A close ran after a lull and the next lull is under way.
  val reachedCloseAfterLull: bool = closes > 0 and lullActive
}
