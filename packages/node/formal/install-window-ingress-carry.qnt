module installWindowIngressCarry {
  // A member's successor install closes its current plane (blueprintClosing, the received transition)
  // before the successor plane exists. Today every arrival in that window is refused unread
  // (v3-live enqueueCapturedV3Ingress: "an install still drops") and comes back only through repair:
  // measured 4.2-5.4 s publish -> visible for those moves (legs ldef-a1/a2) against a 14-15 ms median.
  //
  // Design (install carry): the room opens a carry on the closing plane when the install begins. While
  // it is open, a window arrival's exact bytes join the carry (no authentication, no admission, no verdict
  // on the closing plane), up to a bound (entries and bytes). The carry is bound to the successor in the
  // same turn as the successor's registration (the way decision row 117's hold is taken) and re-offered
  // there in arrival order, ahead of any later arrival, each row through the successor's ordinary capture,
  // authentication and admission, behind whatever ingress hold the successor holds (row 117 adoption hold,
  // row 51 readiness hold). A row past the bound, or every row of a carry whose install fails, is refused
  // and named to delivery repair exactly as today.
  //
  // Phases: "open" (old plane live), "closing" (install window: old plane closing, no successor),
  // "activated" (successor registered, behind its ingress hold if it has one), "ready" (successor Adopted
  // and its holds released: it admits), "failed" (the install ended without a successor).
  // The successor's FIFO is a ticket order: a row entering it takes the next ticket and the successor
  // admits the queued copy with the lowest ticket (maps and counters only, so Apalache stays fast).
  //
  // Invariants: noLoss (no arrived row is discarded: each is admitted, queued, carried or named to repair),
  // order (rows that did not come back through repair are first admitted in arrival order), exactlyOnce
  // (no row is admitted twice), noEarlyAdmit (nothing is admitted before the successor is ready, nothing by
  // the closing plane), bounded (the carry never exceeds BOUND), visibility (a row not refused at the bound
  // is visible within VIS_BOUND ticks of its arrival: the install's own duration plus one).
  // Mutants: stepDrop (today) violates visibility; stepAdmitEarly violates noEarlyAdmit; stepUnbounded
  // violates bounded; stepReofferLate (the carry re-offered at readiness, behind later arrivals) violates
  // order; stepReofferTwice (re-offered at activation and again at readiness) violates exactlyOnce;
  // stepSilent (an overflow or a failed install's carry discarded without repair) violates noLoss.
  // A successor revoked before it admits a re-offered carried row (its FIFO copy meets a revoked plane)
  // names the row to repair (revoke); stepSilentRevoke (the copy dropped silently there) violates noLoss.
  pure val N = 4
  pure val ROWS = 0.to(N - 1)
  pure val BOUND = 2
  pure val INSTALL_MAX = 3
  pure val REPAIR = 5
  pure val VIS_BOUND = INSTALL_MAX + 1
  pure val MAXT = 12
  pure val NONE = -1

  var phase: str
  var t: int
  var installStart: int
  var sent: int              // rows arrive in send order: row r is the r-th arrival
  var arrivedAt: int -> int
  var admittedAt: int -> int // first admission
  var st: int -> str         // "none", "old", "carry", "queue", "admitted", "repair", "lost"
  var carried: int -> bool   // the row joined the carry
  var again: int -> bool     // the row will be re-offered once more at readiness (mutant only)
  var ticket: int -> int
  var copies: int -> int     // queued copies of the row in the successor's FIFO
  var admits: int -> int
  var firstSeq: int -> int
  var seq: int
  var nextTicket: int
  var carryCount: int
  var repaired: int -> bool
  // Named to repair outside the visibility bound: refused at the bound (a row never carried) or, for a
  // carried row, re-offered to a successor revoked before admitting it.
  var overflowed: int -> bool
  var revokedOnce: bool      // a successor was revoked before admitting re-offered carried rows
  var repairDue: int -> int
  var earlyAdmit: bool

  val queued = ROWS.exists(r => st.get(r) == "queue")
  val bounded = carryCount <= BOUND
  val noEarlyAdmit = not(earlyAdmit)
  val noLoss = ROWS.forall(r => st.get(r) != "lost")
  val order = ROWS.forall(i => ROWS.forall(j =>
    (i < j and admits.get(i) > 0 and admits.get(j) > 0 and not(repaired.get(i)) and not(repaired.get(j))) implies
      firstSeq.get(i) < firstSeq.get(j)))
  val exactlyOnce = ROWS.forall(r => admits.get(r) <= 1)
  val visibility = ROWS.forall(r => (admits.get(r) > 0 and not(overflowed.get(r))) implies
    admittedAt.get(r) - arrivedAt.get(r) <= VIS_BOUND)
  val safety = bounded and noEarlyAdmit and noLoss and order and exactlyOnce and visibility

  // Witnesses (reached when true).
  val carriedAdmitted = ROWS.exists(r => carried.get(r) and admits.get(r) > 0)
  val overflowRepaired = ROWS.exists(r => overflowed.get(r) and not(carried.get(r)) and admits.get(r) > 0)
  val failedNamedToRepair = phase == "failed" and ROWS.exists(r => carried.get(r) and st.get(r) == "repair")
  val revokedRepaired = revokedOnce and ROWS.exists(r => overflowed.get(r) and carried.get(r) and admits.get(r) > 0)

  action init = all {
    phase' = "open", t' = 0, installStart' = NONE, sent' = 0,
    arrivedAt' = ROWS.mapBy(_ => NONE), admittedAt' = ROWS.mapBy(_ => NONE), st' = ROWS.mapBy(_ => "none"),
    carried' = ROWS.mapBy(_ => false), again' = ROWS.mapBy(_ => false), ticket' = ROWS.mapBy(_ => NONE),
    copies' = ROWS.mapBy(_ => 0), admits' = ROWS.mapBy(_ => 0), firstSeq' = ROWS.mapBy(_ => NONE), seq' = 0,
    nextTicket' = 0, carryCount' = 0, repaired' = ROWS.mapBy(_ => false), overflowed' = ROWS.mapBy(_ => false),
    repairDue' = ROWS.mapBy(_ => NONE), earlyAdmit' = false, revokedOnce' = false,
  }

  action unchangedQueue = all {
    ticket' = ticket, copies' = copies, admits' = admits, firstSeq' = firstSeq, seq' = seq, nextTicket' = nextTicket,
    admittedAt' = admittedAt, earlyAdmit' = earlyAdmit,
  }

  action unchangedArrivals = all {
    sent' = sent, arrivedAt' = arrivedAt, carried' = carried, repaired' = repaired, overflowed' = overflowed,
    revokedOnce' = revokedOnce,
  }

  // Time passes. The install ends (activates or fails) within INSTALL_MAX ticks of its start and the
  // successor's holds release within the same span; a ready successor admits its queue before time moves.
  action tick = all {
    t < MAXT,
    not(Set("closing", "activated").contains(phase) and t - installStart >= INSTALL_MAX),
    not(phase == "ready" and queued),
    t' = t + 1,
    phase' = phase, installStart' = installStart, st' = st, again' = again, carryCount' = carryCount,
    repairDue' = repairDue, unchangedQueue, unchangedArrivals,
  }

  // Nothing left to do: the trace stays where it is.
  action idle = all {
    t == MAXT,
    phase' = phase, t' = t, installStart' = installStart, st' = st, again' = again, carryCount' = carryCount,
    repairDue' = repairDue, unchangedQueue, unchangedArrivals,
  }

  action beginInstall = all {
    phase == "open",
    phase' = "closing", installStart' = t,
    t' = t, st' = st, again' = again, carryCount' = carryCount, repairDue' = repairDue, unchangedQueue,
    unchangedArrivals,
  }

  // One arrival. mode: "carry" (design), "drop" (today), "unbounded" (no bound), "silent" (overflow discarded).
  action arrive(mode: str): bool = all {
    sent < N,
    val r = sent
    val full = carryCount >= BOUND
    val toCarry = phase == "closing" and (mode == "unbounded" or (mode != "drop" and not(full)))
    val refused = (phase == "closing" and not(toCarry)) or phase == "failed"
    val enters = phase == "activated" or phase == "ready"
    all {
      sent' = sent + 1,
      arrivedAt' = arrivedAt.set(r, t),
      st' = st.set(r, if (phase == "open") "old" else if (toCarry) "carry"
        else if (refused and mode == "silent") "lost" else if (refused) "repair" else "queue"),
      carried' = carried.set(r, toCarry),
      carryCount' = if (toCarry) carryCount + 1 else carryCount,
      overflowed' = overflowed.set(r, refused and full and phase == "closing" and mode != "drop"),
      repairDue' = repairDue.set(r, if (refused) t + REPAIR else NONE),
      admittedAt' = if (phase == "open") admittedAt.set(r, t) else admittedAt,
      ticket' = if (enters) ticket.set(r, nextTicket) else ticket,
      copies' = if (enters) copies.set(r, 1) else copies,
      nextTicket' = if (enters) nextTicket + 1 else nextTicket,
    },
    phase' = phase, t' = t, installStart' = installStart, again' = again, repaired' = repaired,
    admits' = admits, firstSeq' = firstSeq, seq' = seq, earlyAdmit' = earlyAdmit, revokedOnce' = revokedOnce,
  }

  // The successor registers; the carry is bound to it in the same turn. reoffer: "now" (design: carried rows
  // take tickets in arrival order ahead of every later arrival), "late" (they wait for readiness), "twice"
  // (re-offered now and again at readiness).
  action activate(reoffer: str): bool = all {
    phase == "closing",
    phase' = "activated",
    st' = if (reoffer == "late") st else ROWS.mapBy(r => if (st.get(r) == "carry") "queue" else st.get(r)),
    ticket' = if (reoffer == "late") ticket
      else ROWS.mapBy(r => if (st.get(r) == "carry") nextTicket + r else ticket.get(r)),
    copies' = if (reoffer == "late") copies else ROWS.mapBy(r => if (st.get(r) == "carry") 1 else copies.get(r)),
    nextTicket' = if (reoffer == "late") nextTicket else nextTicket + N,
    carryCount' = if (reoffer == "late") carryCount else 0,
    again' = if (reoffer == "twice") ROWS.mapBy(r => st.get(r) == "carry") else again,
    t' = t, installStart' = installStart, repairDue' = repairDue, admits' = admits, firstSeq' = firstSeq,
    seq' = seq, admittedAt' = admittedAt, earlyAdmit' = earlyAdmit, unchangedArrivals,
  }

  // The install ends without a successor: the carry is refused and named to repair (silent: discarded).
  action failInstall(mode: str): bool = all {
    phase == "closing",
    phase' = "failed", carryCount' = 0,
    st' = ROWS.mapBy(r => if (st.get(r) != "carry") st.get(r) else if (mode == "silent") "lost" else "repair"),
    repairDue' = ROWS.mapBy(r => if (st.get(r) == "carry") t + REPAIR else repairDue.get(r)),
    t' = t, installStart' = installStart, again' = again, unchangedQueue, unchangedArrivals,
  }

  // The successor's ingress holds release (for a member with no hold, in the activation turn). A late
  // re-offer's rows take tickets now, behind the arrivals queued since activation; a second re-offer adds
  // another copy of each carried row.
  action becomeReady = all {
    phase == "activated",
    phase' = "ready",
    st' = ROWS.mapBy(r => if (st.get(r) == "carry") "queue" else st.get(r)),
    ticket' = ROWS.mapBy(r => if (st.get(r) == "carry") nextTicket + r
      else if (again.get(r)) nextTicket + N + r else ticket.get(r)),
    copies' = ROWS.mapBy(r => if (st.get(r) == "carry") 1 else if (again.get(r)) copies.get(r) + 1 else copies.get(r)),
    nextTicket' = nextTicket + N + N,
    carryCount' = 0, again' = ROWS.mapBy(_ => false),
    t' = t, installStart' = installStart, repairDue' = repairDue, admits' = admits, firstSeq' = firstSeq,
    seq' = seq, admittedAt' = admittedAt, earlyAdmit' = earlyAdmit, unchangedArrivals,
  }

  // The successor authenticates and admits its lowest-ticket queued row. early = before its holds release.
  action admit(early: bool): bool = all {
    queued,
    phase == "ready" or (early and phase == "activated"),
    nondet r = ROWS.filter(r => st.get(r) == "queue" and
      ROWS.forall(q => st.get(q) == "queue" implies ticket.get(r) <= ticket.get(q))).oneOf()
    val first = admits.get(r) == 0
    val more = copies.get(r) > 1
    all {
      admits' = admits.set(r, admits.get(r) + 1),
      admittedAt' = if (first) admittedAt.set(r, t) else admittedAt,
      firstSeq' = if (first) firstSeq.set(r, seq) else firstSeq,
      seq' = seq + 1,
      copies' = copies.set(r, copies.get(r) - 1),
      st' = st.set(r, if (more) "queue" else "admitted"),
      ticket' = if (more) ticket.set(r, nextTicket) else ticket,
      nextTicket' = if (more) nextTicket + 1 else nextTicket,
      earlyAdmit' = (earlyAdmit or phase != "ready"),
    },
    phase' = phase, t' = t, installStart' = installStart, again' = again, carryCount' = carryCount,
    repairDue' = repairDue, unchangedArrivals,
  }

  // The successor is revoked (once) while re-offered carried rows still wait unadmitted in its FIFO
  // (before its holds release; once ready it admits its queue before time moves): each such copy meets
  // the revoked plane and is refused and named to repair on the topic's next plane (mode "carry"), or
  // dropped silently (mode "silent", the mutant). The queue then stands for that next plane.
  action revoke(mode: str): bool = all {
    phase == "activated",
    not(revokedOnce),
    ROWS.exists(r => carried.get(r) and st.get(r) == "queue" and admits.get(r) == 0),
    val hit = ROWS.filter(r => carried.get(r) and st.get(r) == "queue" and admits.get(r) == 0)
    all {
      st' = ROWS.mapBy(r => if (not(hit.contains(r))) st.get(r) else if (mode == "silent") "lost" else "repair"),
      copies' = ROWS.mapBy(r => if (hit.contains(r)) 0 else copies.get(r)),
      repairDue' = ROWS.mapBy(r => if (hit.contains(r)) t + REPAIR else repairDue.get(r)),
      overflowed' = ROWS.mapBy(r => hit.contains(r) or overflowed.get(r)),
    },
    revokedOnce' = true,
    phase' = phase, t' = t, installStart' = installStart, again' = again, carryCount' = carryCount,
    ticket' = ticket, admits' = admits, firstSeq' = firstSeq, seq' = seq, nextTicket' = nextTicket,
    admittedAt' = admittedAt, earlyAdmit' = earlyAdmit,
    sent' = sent, arrivedAt' = arrivedAt, carried' = carried, repaired' = repaired,
  }

  // Delivery repair brings a refused row back to the successor once its repair delay has passed.
  action redeliver = all {
    phase == "activated" or phase == "ready",
    ROWS.exists(r => st.get(r) == "repair" and repairDue.get(r) <= t),
    nondet r = ROWS.filter(r => st.get(r) == "repair" and repairDue.get(r) <= t).oneOf()
    all {
      st' = st.set(r, "queue"), repaired' = repaired.set(r, true), ticket' = ticket.set(r, nextTicket),
      copies' = copies.set(r, 1), nextTicket' = nextTicket + 1,
    },
    phase' = phase, t' = t, installStart' = installStart, again' = again, carryCount' = carryCount,
    repairDue' = repairDue, admits' = admits, firstSeq' = firstSeq, seq' = seq, admittedAt' = admittedAt,
    earlyAdmit' = earlyAdmit, sent' = sent, arrivedAt' = arrivedAt, carried' = carried, overflowed' = overflowed,
    revokedOnce' = revokedOnce,
  }

  // One step of each variant (Quint cannot infer a step action that takes its variant as parameters).
  action step = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(false), redeliver, revoke("carry"),
  }
  action stepSilentRevoke = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(false), redeliver, revoke("silent"),
  }
  action stepDrop = any {
    tick, idle, beginInstall, arrive("drop"), activate("now"), failInstall("drop"), becomeReady,
    admit(false), redeliver,
  }
  action stepAdmitEarly = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(true), redeliver,
  }
  action stepUnbounded = any {
    tick, idle, beginInstall, arrive("unbounded"), activate("now"), failInstall("unbounded"), becomeReady,
    admit(false), redeliver,
  }
  action stepReofferLate = any {
    tick, idle, beginInstall, arrive("carry"), activate("late"), failInstall("carry"), becomeReady,
    admit(false), redeliver,
  }
  action stepReofferTwice = any {
    tick, idle, beginInstall, arrive("carry"), activate("twice"), failInstall("carry"), becomeReady,
    admit(false), redeliver,
  }
  action stepSilent = any {
    tick, idle, beginInstall, arrive("silent"), activate("now"), failInstall("silent"), becomeReady,
    admit(false), redeliver,
  }

  // Two moves in the install window are carried and first admitted in arrival order as soon as the
  // successor is ready, ahead of a move that arrived after activation.
  run windowMovesCarriedTest =
    init.then(beginInstall).then(arrive("carry")).then(arrive("carry")).then(tick).then(activate("now"))
      .then(arrive("carry")).then(becomeReady).then(admit(false)).then(admit(false)).then(admit(false))
      .then(all {
        assert(firstSeq.get(0) == 0 and firstSeq.get(1) == 1 and firstSeq.get(2) == 2 and safety and carriedAdmitted),
        tick,
      })

  // Today: the same move is refused and comes back only through repair, past the visibility bound.
  run windowMoveDroppedTest =
    init.then(beginInstall).then(arrive("drop")).then(tick).then(activate("now")).then(becomeReady)
      .then(tick).then(tick).then(tick).then(tick).then(redeliver).then(admit(false))
      .then(all { assert(not(visibility) and noLoss), tick })

  // Past the bound a window arrival is refused and named to repair, as today; the carried ones are not.
  run overflowNamedToRepairTest =
    init.then(beginInstall).then(arrive("carry")).then(arrive("carry")).then(arrive("carry"))
      .then(all { assert(st.get(2) == "repair" and overflowed.get(2) and carryCount == 2 and safety), tick })

  // A successor revoked before admitting a carried row names it to repair; repair brings it back.
  run revokedNamedToRepairTest =
    init.then(beginInstall).then(arrive("carry")).then(tick).then(activate("now")).then(revoke("carry"))
      .then(all { assert(st.get(0) == "repair" and overflowed.get(0) and revokedOnce and noLoss and safety), tick })
      .then(becomeReady).then(tick).then(tick).then(tick).then(tick).then(redeliver).then(admit(false))
      .then(all { assert(revokedRepaired and safety), tick })

  // A failed install names its whole carry to repair; nothing is admitted by the closing plane.
  run failedInstallNamesCarryTest =
    init.then(beginInstall).then(arrive("carry")).then(failInstall("carry"))
      .then(all { assert(failedNamedToRepair and ROWS.forall(r => admits.get(r) == 0) and safety), tick })
}
