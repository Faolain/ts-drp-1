module recipientLullReceivedWait {
  // Decision row 118 bounds how long a move waits during a recovery-pool lull: a move that arrives during a
  // lull step queues behind that step only and is admitted before the next step's boundary enters.
  //
  // Gossip reaches a plane through the topic message queue (packages/message-queue/src/message-queue.ts
  // runFanoutLoop): one fan-out loop per topic hands each message to the plane's handler and awaits it, and
  // the handler (v3-live activateV3LivePlane, subscribeActivationQueue -> enqueueV3Ingress) resolves only
  // when that message's ingress job has settled. So the topic hands the plane one arrival at a time: a
  // message waits upstream of the plane FIFO until the previous message's job has run.
  //
  // A lull step enters the plane FIFO as one slot (runCreatorReceivedRecoveryMaintenance's queue task). The
  // creator's lull requests its next step only once the plane is ingress-settled (no ingress job queued or
  // running: creator-close.ts, CREATOR_LULL_STEP_DEFERRAL_BOUND_MS), so the arrivals queued during a step
  // are all admitted first. The recipient lull (v3-room recipientLullStep through internal/lull-passes.ts)
  // requested its next step at once: the next slot entered while the second arrival still waited in the
  // topic queue for the first one's job, so that arrival waited a second step, the third a third, and so on
  // (measured: 3 rows gossiped mid step 1 waited 1, 2, 2 steps of a 2-step lull). The fix (decision row
  // 198): the lull pass scheduler (internal/lull-passes.ts) admits every step after a lull's first only
  // once the session's plane is ingress-settled, checked at a host turn boundary, polled every 10 ms, for
  // at most 2 s: mode "settled" (the same rule as the creator's lull).
  //
  // Modes (the recipient lull's step loop and the topic handler):
  //   "today"    - the next step is requested as soon as the previous one ends; the handler waits for the job.
  //   "settled"  - option (b): the next step is requested only once the plane is ingress-settled (no message
  //                job queued or running on the plane and, the topic handing over at once when the prior job
  //                settles, none waiting in the topic queue), as the creator's lull already does.
  //   "entered"  - option (a): the handler resolves once the message's job has entered the plane FIFO, so the
  //                topic hands every arrival over at once; the step loop is unchanged.
  //   "planeOnly"- mutant of (b): the step loop checks only the plane's ingress jobs, at a moment when the
  //                topic has not yet handed over the arrival behind a job that just settled (a check in the
  //                same microtask burst as the settle, not at a host turn boundary as the creator's 10 ms
  //                poll is): the slot enters and that arrival is handed over behind it.
  // The 2 s deferral bound of the creator's rule (after which the next step enters anyway) is outside this
  // model: it bounds a lull under a continuous stream, where row 118's bound is already given up.
  //
  // Invariants: oneStep (a received move waits for at most one lull step: the step running when it
  // arrived, or the next one if it arrived between steps), order (messages are admitted in arrival order).
  // "today" (before the fix) and "planeOnly" violate oneStep; "settled" (the fix) holds safety; "entered"
  // (option (a), not built) holds safety too and is kept for comparison (enteredWaitsOneStepTest).
  pure val M = 3
  pure val MSGS = 0.to(M - 1)
  pure val STEPS = 3
  pure val NONE = -1
  // message states
  pure val M_NONE = 0
  pure val M_TOPIC = 1      // in the topic message queue, not yet handed to the plane
  pure val M_PLANE = 2      // its ingress job is queued in the plane FIFO
  pure val M_DONE = 3       // its ingress job ran (admitted)
  // lull states
  pure val L_GAP = 0        // between steps: no slot in the plane FIFO
  pure val L_QUEUED = 1     // the step's slot waits in the plane FIFO
  pure val L_RUNNING = 2    // the step's slot runs
  pure val L_DONE = 3

  var ms: int -> int
  var ticket: int -> int
  var waited: int -> int    // lull steps a message waited for (running when it arrived, or started before it ran)
  var arrived: int
  var handed: int
  var lull: int
  var slotTicket: int
  var stepsLeft: int
  var nextTicket: int
  var doneSeq: int          // admissions so far
  var orderBad: bool

  val oneStep = MSGS.forall(m => waited.get(m) <= 1)
  val order = not(orderBad)
  val safety = oneStep and order

  // Witnesses.
  val waitedOne = MSGS.exists(m => waited.get(m) == 1 and ms.get(m) == M_DONE)
  val allAdmittedAfterLull = lull == L_DONE and MSGS.forall(m => ms.get(m) == M_DONE)

  def handlerFree(mode: str): bool = mode == "entered" or MSGS.forall(m => ms.get(m) != M_PLANE)
  def planeHead(m: int): bool =
    ms.get(m) == M_PLANE and MSGS.forall(q => ms.get(q) == M_PLANE implies ticket.get(m) <= ticket.get(q)) and
      (lull != L_QUEUED or ticket.get(m) < slotTicket) and lull != L_RUNNING
  def settledFor(mode: str): bool =
    if (mode == "settled") MSGS.forall(m => ms.get(m) != M_PLANE and ms.get(m) != M_TOPIC)
    else if (mode == "planeOnly") MSGS.forall(m => ms.get(m) != M_PLANE)
    else true

  action init = all {
    ms' = MSGS.mapBy(_ => M_NONE), ticket' = MSGS.mapBy(_ => NONE), waited' = MSGS.mapBy(_ => 0),
    arrived' = 0, handed' = 0, lull' = L_RUNNING, slotTicket' = 0, stepsLeft' = STEPS - 1, nextTicket' = 1,
    doneSeq' = 0, orderBad' = false,
  }

  // A gossip arrival joins the topic queue; one arriving during a running step waits for that step. The
  // arrival, the topic's hand-off to a free handler and the job's entry run in one microtask burst of the
  // network callback, so an arrival the handler can take enters the plane FIFO at once.
  action arrive(mode: str): bool = all {
    arrived < M,
    val enters = handed == arrived and handlerFree(mode)
    all {
      ms' = ms.set(arrived, if (enters) M_PLANE else M_TOPIC),
      ticket' = if (enters) ticket.set(arrived, nextTicket) else ticket,
      nextTicket' = if (enters) nextTicket + 1 else nextTicket,
      handed' = if (enters) handed + 1 else handed,
    },
    waited' = if (lull == L_RUNNING) waited.set(arrived, 1) else waited,
    arrived' = arrived + 1,
    lull' = lull, slotTicket' = slotTicket, stepsLeft' = stepsLeft, doneSeq' = doneSeq, orderBad' = orderBad,
  }

  // The topic hands its oldest message to the plane handler, which enqueues its job in the plane FIFO. Only
  // the planeOnly mutant ever reaches this as a step of its own (see admit).
  action hand(mode: str): bool = all {
    handed < arrived,
    handlerFree(mode),
    ms' = ms.set(handed, M_PLANE), ticket' = ticket.set(handed, nextTicket), nextTicket' = nextTicket + 1,
    handed' = handed + 1,
    waited' = waited, arrived' = arrived, lull' = lull, slotTicket' = slotTicket, stepsLeft' = stepsLeft,
    doneSeq' = doneSeq, orderBad' = orderBad,
  }

  // The plane runs the message job at its FIFO head (authentication and admission) and settles it. The
  // settle resolves the handler, and the fan-out loop hands the topic's next message over in the same
  // microtask burst, before any host turn: a check at a host turn boundary never sees the gap. The planeOnly
  // mutant's check runs inside that burst, so for it the hand-off is a step of its own (hand).
  action admit(mode: str): bool = all {
    nondet m = MSGS.oneOf()
    val handNext = handed < arrived and mode != "planeOnly" and
      (mode == "entered" or MSGS.forall(q => q == m or ms.get(q) != M_PLANE))
    all {
      planeHead(m),
      ms' = MSGS.mapBy(q => if (q == m) M_DONE else if (handNext and q == handed) M_PLANE else ms.get(q)),
      ticket' = if (handNext) ticket.set(handed, nextTicket) else ticket,
      nextTicket' = if (handNext) nextTicket + 1 else nextTicket,
      handed' = if (handNext) handed + 1 else handed,
      doneSeq' = doneSeq + 1,
      orderBad' = (orderBad or doneSeq != m),
    },
    waited' = waited, arrived' = arrived, lull' = lull, slotTicket' = slotTicket, stepsLeft' = stepsLeft,
  }

  // The lull requests its next step: the step's slot enters the plane FIFO.
  action requestStep(mode: str): bool = all {
    lull == L_GAP, stepsLeft > 0, settledFor(mode),
    lull' = L_QUEUED, slotTicket' = nextTicket, nextTicket' = nextTicket + 1, stepsLeft' = stepsLeft - 1,
    ms' = ms, ticket' = ticket, waited' = waited, arrived' = arrived, handed' = handed, doneSeq' = doneSeq,
    orderBad' = orderBad,
  }

  // The step's slot reaches the FIFO head and runs: every unadmitted arrival waits for it.
  action startStep = all {
    lull == L_QUEUED,
    MSGS.forall(m => ms.get(m) == M_PLANE implies slotTicket < ticket.get(m)),
    lull' = L_RUNNING,
    waited' = MSGS.mapBy(m => if (ms.get(m) == M_TOPIC or ms.get(m) == M_PLANE) waited.get(m) + 1 else waited.get(m)),
    ms' = ms, ticket' = ticket, arrived' = arrived, handed' = handed, slotTicket' = slotTicket,
    stepsLeft' = stepsLeft, nextTicket' = nextTicket, doneSeq' = doneSeq, orderBad' = orderBad,
  }

  action endStep = all {
    lull == L_RUNNING,
    lull' = if (stepsLeft == 0) L_DONE else L_GAP,
    ms' = ms, ticket' = ticket, waited' = waited, arrived' = arrived, handed' = handed, slotTicket' = slotTicket,
    stepsLeft' = stepsLeft, nextTicket' = nextTicket, doneSeq' = doneSeq, orderBad' = orderBad,
  }

  action stay = all {
    ms' = ms, ticket' = ticket, waited' = waited, arrived' = arrived, handed' = handed, lull' = lull,
    slotTicket' = slotTicket, stepsLeft' = stepsLeft, nextTicket' = nextTicket, doneSeq' = doneSeq,
    orderBad' = orderBad,
  }

  action stepToday = any { arrive("today"), hand("today"), admit("today"), requestStep("today"), startStep, endStep, stay }
  action stepSettled = any { arrive("settled"), hand("settled"), admit("settled"), requestStep("settled"), startStep, endStep, stay }
  action stepEntered = any { arrive("entered"), hand("entered"), admit("entered"), requestStep("entered"), startStep, endStep, stay }
  action stepPlaneOnly = any { arrive("planeOnly"), hand("planeOnly"), admit("planeOnly"), requestStep("planeOnly"), startStep, endStep, stay }

  // Today: two arrivals during step 1; the first is handed over and queued behind step 1; step 1 ends and
  // the next step is requested before the first job runs, so the second, still in the topic queue, is
  // handed over behind step 2 and waits two steps (the measured trace).
  run todayWaitsTwoStepsTest =
    init.then(arrive("today")).then(arrive("today")).then(endStep).then(requestStep("today")).then(admit("today"))
      .then(startStep)
      .then(all { assert(waited.get(1) == 2 and not(oneStep)), stay })

  // Option (b): the next step waits until the plane is ingress-settled; both arrivals wait one step.
  run settledWaitsOneStepTest =
    init.then(arrive("settled")).then(arrive("settled")).then(endStep).then(admit("settled"))
      .then(admit("settled")).then(requestStep("settled")).then(startStep)
      .then(all { assert(MSGS.forall(m => waited.get(m) <= 1) and doneSeq == 2 and safety), stay })

  // Mutant planeOnly: the check runs right after the first job settles, before the topic hands the second over.
  run planeOnlyWaitsTwoStepsTest =
    init.then(arrive("planeOnly")).then(arrive("planeOnly")).then(endStep).then(admit("planeOnly"))
      .then(requestStep("planeOnly")).then(hand("planeOnly")).then(startStep)
      .then(all { assert(waited.get(1) == 2 and not(oneStep)), stay })

  // Option (a): every arrival enters the plane FIFO at once and runs right after the step it arrived in.
  run enteredWaitsOneStepTest =
    init.then(arrive("entered")).then(arrive("entered")).then(endStep)
      .then(requestStep("entered")).then(admit("entered")).then(admit("entered")).then(startStep)
      .then(all { assert(waited.get(0) == 1 and waited.get(1) == 1 and doneSeq == 2 and safety), stay })
}
