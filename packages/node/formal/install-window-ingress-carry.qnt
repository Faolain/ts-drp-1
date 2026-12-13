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
  // and named to delivery repair exactly as today. A successor revoked before it admits a re-offered
  // carried row (its FIFO copy meets a revoked plane) names the row to repair.
  //
  // Phases: "open" (old plane live), "closing" (install window: old plane closing, no successor),
  // "activated" (successor registered, behind its ingress hold if it has one), "ready" (successor Adopted
  // and its holds released: it admits), "failed" (the install ended without a successor).
  // The successor's FIFO is a ticket order: a row entering it takes the next ticket and the successor
  // admits the queued copy with the lowest ticket.
  //
  // Invariants: noLoss (no arrived row is discarded: each is admitted, queued, carried or named to repair),
  // order (rows that did not come back through repair are first admitted in arrival order), exactlyOnce
  // (no row is admitted twice), noEarlyAdmit (nothing is admitted before the successor is ready, nothing by
  // the closing plane), bounded (the carry never exceeds BOUND), visibility (a row not refused at the bound
  // and not revoked is visible within VIS_BOUND ticks of its arrival: the install's own duration plus one).
  // Mutants: stepDrop (today) violates visibility; stepAdmitEarly violates noEarlyAdmit; stepUnbounded
  // violates bounded; stepReofferLate (the carry re-offered at readiness, behind later arrivals) violates
  // order; stepReofferTwice (a carried row re-offered a second time, so a second copy is queued behind its
  // first admission) violates exactlyOnce; stepSilent (an overflow or a failed install's carry discarded
  // without repair) violates noLoss; stepSilentRevoke (a revoked successor's carried copy dropped silently)
  // violates noLoss.
  //
  // Encoding (for Apalache). The semantics are those of 121b54812, whose depth-12 verify held in 3521 s of
  // its 3600 s budget; only the encoding changed, the way P1's projection-fold and c9's room-order-tail
  // models were shrunk (this encoding holds depth 12 in 1314-1626 s (two boxes)):
  //   - Every per-row value is a fixed-domain map over ROWS (arrival time, state, route, FIFO ticket). No set
  //     is built by filter, and no choice is drawn from a filtered set: admit and redeliver take a row of
  //     ROWS and guard it.
  //   - Phases, row states and routes are integer codes (K_*), not strings, and membership tests are
  //     comparisons, not Set(...).contains.
  //   - route merges the old carried / overflowed / repaired flags and the revoked bookkeeping into one
  //     per-row value, fixed when the row's path is decided: K_DIRECT (old plane, or queued after
  //     activation), K_CARRY (carried), K_OVER (refused at the bound), K_REFUSED (refused, not exempt:
  //     today's drop, an arrival after a failed install), K_FAILED (carried, then refused by the failed
  //     install), K_REVOKED (carried, then refused by the revoked successor). carried = carry|failed|revoked;
  //     visibility-exempt = over|revoked. A row of any route but direct or carry reaches the FIFO only
  //     through redeliver, so "came back through repair" (order's exemption) is a route other than direct or
  //     carry for every admitted row.
  //   - order, visibility and exactlyOnce are monitors set at an admission (orderBad, visBad, onceBad),
  //     not predicates over per-row admission counts, sequence numbers and times. The originals are
  //     monotone: a row's first admission, its route and its arrival time never change afterwards, so each
  //     original predicate turns false in exactly the state where its monitor turns true. order fails when a
  //     row r is first admitted while a later row of route direct|carry is already admitted (lastDirect, the
  //     highest such row, is carried as a counter); visibility fails when a non-exempt row is first admitted
  //     more than VIS_BOUND ticks after it arrived; exactlyOnce fails at a second admission.
  //   - noLoss is a monitor too (lostBad, set where a row becomes "lost"), not a predicate over every row's
  //     state: a lost row never changes state again. This was the largest single saving: Apalache re-checks
  //     each invariant conjunct a transition touches after every transition, and the per-row form was the
  //     slowest of those checks.
  //   - A row admitted once is K_ADMITTED, or K_AGAIN when the re-offer-twice mutant queued a second copy of
  //     it: the mutant is a mode of admit (a carried row's first admission queues it again at the back), not
  //     a per-row copy count or a state flag.
  //   - There is no per-row repair deadline: a row refused on arrival is due REPAIR ticks after it arrived,
  //     a revoked row REPAIR ticks after the (single) revoke (revokedAt), and a failed install's rows are
  //     never re-delivered (the failed phase is final). The install's deadline is carried (installEnd).
  // The simulator checks the carried values against their definitions (exactCarried).
  // State codes (ints, one code space; each variable uses its own subset).
  pure val K_NONE = 0
  pure val K_OPEN = 1
  pure val K_CLOSING = 2
  pure val K_ACTIVATED = 3
  pure val K_READY = 4
  pure val K_FAILED = 5
  pure val K_OLD = 6
  pure val K_CARRY = 7
  pure val K_QUEUE = 8
  pure val K_AGAIN = 9
  pure val K_ADMITTED = 10
  pure val K_REPAIR = 11
  pure val K_LOST = 12
  pure val K_DIRECT = 13
  pure val K_OVER = 14
  pure val K_REFUSED = 15
  pure val K_REVOKED = 16
  pure val N = 4
  pure val ROWS = 0.to(N - 1)
  pure val BOUND = 2
  pure val INSTALL_MAX = 3
  pure val REPAIR = 5
  pure val VIS_BOUND = INSTALL_MAX + 1
  pure val MAXT = 12
  pure val NONE = -1

  var phase: int
  var t: int
  var installEnd: int        // the tick by which the install ends (activates or fails) and holds release
  var sent: int              // rows arrive in send order: row r is the r-th arrival
  var arrivedAt: int -> int
  var st: int -> int         // K_NONE, K_OLD, K_CARRY, K_QUEUE, K_AGAIN, K_ADMITTED, K_REPAIR, K_LOST
  var route: int -> int      // K_NONE, K_DIRECT, K_CARRY, K_OVER, K_REFUSED, K_FAILED, K_REVOKED
  var ticket: int -> int
  var nextTicket: int
  var carryCount: int
  var revokedAt: int
  var earlyAdmit: bool
  var orderBad: bool
  var lastDirect: int        // the highest row first admitted not through repair (order's monitor)
  var visBad: bool
  var onceBad: bool
  var lostBad: bool          // a row was lost (noLoss's monitor)

  def queuedRow(r: int): bool = st.get(r) == K_QUEUE or st.get(r) == K_AGAIN
  def admittedRow(r: int): bool = st.get(r) == K_ADMITTED or st.get(r) == K_AGAIN
  def carriedRow(r: int): bool = route.get(r) == K_CARRY or route.get(r) == K_FAILED or route.get(r) == K_REVOKED
  def exempt(r: int): bool = route.get(r) == K_OVER or route.get(r) == K_REVOKED
  def viaRepair(r: int): bool = not(route.get(r) == K_DIRECT or route.get(r) == K_CARRY)
  def repairDue(r: int): int = (if (route.get(r) == K_REVOKED) revokedAt else arrivedAt.get(r)) + REPAIR

  val queued = ROWS.exists(r => queuedRow(r))
  val bounded = carryCount <= BOUND
  val noEarlyAdmit = not(earlyAdmit)
  val noLoss = not(lostBad)
  val order = not(orderBad)
  val exactlyOnce = not(onceBad)
  val visibility = not(visBad)
  val safety = bounded and noEarlyAdmit and noLoss and order and exactlyOnce and visibility

  // The carried values against their definitions (simulator only).
  val exactCarried = all {
    carryCount == ROWS.filter(r => st.get(r) == K_CARRY).size(),
    ROWS.forall(r => (r < sent) iff (st.get(r) != K_NONE)),
    ROWS.forall(r => (st.get(r) == K_NONE) iff (route.get(r) == K_NONE)),
    ROWS.forall(r => st.get(r) == K_CARRY implies route.get(r) == K_CARRY),
    ROWS.forall(r => st.get(r) == K_OLD implies route.get(r) == K_DIRECT),
    ROWS.forall(r => st.get(r) == K_AGAIN implies route.get(r) == K_CARRY),
    lastDirect == ROWS.fold(NONE, (m, r) => if (admittedRow(r) and not(viaRepair(r)) and r > m) r else m),
    ROWS.forall(r => (st.get(r) == K_REPAIR and phase != K_FAILED) implies route.get(r) != K_FAILED),
    (revokedAt != NONE) iff ROWS.exists(r => route.get(r) == K_REVOKED),
    lostBad iff ROWS.exists(r => st.get(r) == K_LOST),
    ROWS.forall(r => queuedRow(r) implies ticket.get(r) != NONE),
    ROWS.forall(i => ROWS.forall(j => (i != j and queuedRow(i) and queuedRow(j)) implies
      ticket.get(i) != ticket.get(j))),
  }

  // Witnesses (reached when true).
  val carriedAdmitted = ROWS.exists(r => carriedRow(r) and admittedRow(r))
  val overflowRepaired = ROWS.exists(r => route.get(r) == K_OVER and admittedRow(r))
  val failedNamedToRepair = phase == K_FAILED and ROWS.exists(r => route.get(r) == K_FAILED and st.get(r) == K_REPAIR)
  val revokedRepaired = ROWS.exists(r => route.get(r) == K_REVOKED and admittedRow(r))

  action init = all {
    phase' = K_OPEN, t' = 0, installEnd' = NONE, sent' = 0,
    arrivedAt' = ROWS.mapBy(_ => NONE), st' = ROWS.mapBy(_ => K_NONE), route' = ROWS.mapBy(_ => K_NONE),
    ticket' = ROWS.mapBy(_ => NONE), nextTicket' = 0, carryCount' = 0, revokedAt' = NONE, lostBad' = false,
    earlyAdmit' = false, orderBad' = false, lastDirect' = NONE, visBad' = false, onceBad' = false,
  }

  action unchangedAdmission = all {
    earlyAdmit' = earlyAdmit, orderBad' = orderBad, lastDirect' = lastDirect, visBad' = visBad, onceBad' = onceBad,
  }

  action unchangedRows = all {
    sent' = sent, arrivedAt' = arrivedAt, st' = st, route' = route, ticket' = ticket, nextTicket' = nextTicket,
    carryCount' = carryCount, revokedAt' = revokedAt, lostBad' = lostBad,
  }

  // Time passes. The install ends (activates or fails) within INSTALL_MAX ticks of its start and the
  // successor's holds release within the same span; a ready successor admits its queue before time moves.
  action tick = all {
    t < MAXT,
    not((phase == K_CLOSING or phase == K_ACTIVATED) and t >= installEnd),
    not(phase == K_READY and queued),
    t' = t + 1,
    phase' = phase, installEnd' = installEnd, unchangedRows, unchangedAdmission,
  }

  // Nothing left to do: the trace stays where it is.
  action idle = all {
    t == MAXT,
    phase' = phase, t' = t, installEnd' = installEnd, unchangedRows, unchangedAdmission,
  }

  action beginInstall = all {
    phase == K_OPEN,
    phase' = K_CLOSING, installEnd' = t + INSTALL_MAX,
    t' = t, unchangedRows, unchangedAdmission,
  }

  // One arrival. mode: "carry" (design), "drop" (today), "unbounded" (no bound), "silent" (overflow discarded).
  action arrive(mode: str): bool = all {
    sent < N,
    val r = sent
    val full = carryCount >= BOUND
    val toCarry = phase == K_CLOSING and (mode == "unbounded" or (mode != "drop" and not(full)))
    val refused = (phase == K_CLOSING and not(toCarry)) or phase == K_FAILED
    val over = refused and full and phase == K_CLOSING and mode != "drop"
    val enters = phase == K_ACTIVATED or phase == K_READY
    all {
      sent' = sent + 1,
      arrivedAt' = arrivedAt.set(r, t),
      st' = st.set(r, if (phase == K_OPEN) K_OLD else if (toCarry) K_CARRY
        else if (refused and mode == "silent") K_LOST else if (refused) K_REPAIR else K_QUEUE),
      route' = route.set(r, if (toCarry) K_CARRY else if (over) K_OVER else if (refused) K_REFUSED else K_DIRECT),
      carryCount' = if (toCarry) carryCount + 1 else carryCount,
      ticket' = if (enters) ticket.set(r, nextTicket) else ticket,
      nextTicket' = if (enters) nextTicket + 1 else nextTicket,
      lostBad' = (lostBad or (refused and mode == "silent")),
    },
    phase' = phase, t' = t, installEnd' = installEnd, revokedAt' = revokedAt, unchangedAdmission,
  }

  // The successor registers; the carry is bound to it in the same turn. reoffer: "now" (design: carried rows
  // take tickets in arrival order ahead of every later arrival), "late" (they wait for readiness).
  action activate(reoffer: str): bool = all {
    phase == K_CLOSING,
    phase' = K_ACTIVATED,
    st' = if (reoffer == "late") st else ROWS.mapBy(r => if (st.get(r) == K_CARRY) K_QUEUE else st.get(r)),
    ticket' = if (reoffer == "late") ticket
      else ROWS.mapBy(r => if (st.get(r) == K_CARRY) nextTicket + r else ticket.get(r)),
    nextTicket' = if (reoffer == "late") nextTicket else nextTicket + N,
    carryCount' = if (reoffer == "late") carryCount else 0,
    t' = t, installEnd' = installEnd, sent' = sent, arrivedAt' = arrivedAt, route' = route,
    revokedAt' = revokedAt, lostBad' = lostBad, unchangedAdmission,
  }

  // The install ends without a successor: the carry is refused and named to repair (silent: discarded).
  action failInstall(mode: str): bool = all {
    phase == K_CLOSING,
    phase' = K_FAILED, carryCount' = 0,
    st' = ROWS.mapBy(r => if (st.get(r) != K_CARRY) st.get(r) else if (mode == "silent") K_LOST else K_REPAIR),
    route' = ROWS.mapBy(r => if (st.get(r) == K_CARRY) K_FAILED else route.get(r)),
    lostBad' = (lostBad or (mode == "silent" and carryCount > 0)),
    t' = t, installEnd' = installEnd, sent' = sent, arrivedAt' = arrivedAt, ticket' = ticket,
    nextTicket' = nextTicket, revokedAt' = revokedAt, unchangedAdmission,
  }

  // The successor's ingress holds release (for a member with no hold, in the activation turn). A late
  // re-offer's rows take tickets now, behind the arrivals queued since activation.
  action becomeReady = all {
    phase == K_ACTIVATED,
    phase' = K_READY,
    st' = ROWS.mapBy(r => if (st.get(r) == K_CARRY) K_QUEUE else st.get(r)),
    ticket' = ROWS.mapBy(r => if (st.get(r) == K_CARRY) nextTicket + r else ticket.get(r)),
    nextTicket' = nextTicket + N,
    carryCount' = 0,
    t' = t, installEnd' = installEnd, sent' = sent, arrivedAt' = arrivedAt, route' = route,
    revokedAt' = revokedAt, lostBad' = lostBad, unchangedAdmission,
  }

  // The successor authenticates and admits its lowest-ticket queued row. early = before its holds release;
  // twice = the re-offer-twice mutant: a carried row's first admission queues a second copy at the back.
  action admit(early: bool, twice: bool): bool = all {
    phase == K_READY or (early and phase == K_ACTIVATED),
    nondet r = ROWS.oneOf()
    val first = st.get(r) == K_QUEUE
    val more = twice and first and route.get(r) == K_CARRY
    all {
      queuedRow(r),
      ROWS.forall(q => queuedRow(q) implies ticket.get(r) <= ticket.get(q)),
      st' = st.set(r, if (more) K_AGAIN else K_ADMITTED),
      ticket' = if (more) ticket.set(r, nextTicket) else ticket,
      nextTicket' = if (more) nextTicket + 1 else nextTicket,
      earlyAdmit' = (earlyAdmit or phase != K_READY),
      onceBad' = (onceBad or not(first)),
      orderBad' = (orderBad or (first and not(viaRepair(r)) and lastDirect > r)),
      lastDirect' = if (first and not(viaRepair(r)) and r > lastDirect) r else lastDirect,
      visBad' = (visBad or (first and not(exempt(r)) and t - arrivedAt.get(r) > VIS_BOUND)),
    },
    phase' = phase, t' = t, installEnd' = installEnd, sent' = sent, arrivedAt' = arrivedAt, route' = route,
    carryCount' = carryCount, revokedAt' = revokedAt, lostBad' = lostBad,
  }

  // The successor is revoked (once) while re-offered carried rows still wait unadmitted in its FIFO
  // (before its holds release; once ready it admits its queue before time moves): each such copy meets
  // the revoked plane and is refused and named to repair on the topic's next plane (mode "carry"), or
  // dropped silently (mode "silent", the mutant). The queue then stands for that next plane.
  action revoke(mode: str): bool = all {
    phase == K_ACTIVATED,
    revokedAt == NONE,
    ROWS.exists(r => route.get(r) == K_CARRY and st.get(r) == K_QUEUE),
    st' = ROWS.mapBy(r => if (route.get(r) == K_CARRY and st.get(r) == K_QUEUE)
      (if (mode == "silent") K_LOST else K_REPAIR) else st.get(r)),
    route' = ROWS.mapBy(r => if (route.get(r) == K_CARRY and st.get(r) == K_QUEUE) K_REVOKED else route.get(r)),
    revokedAt' = t,
    lostBad' = (lostBad or mode == "silent"),
    phase' = phase, t' = t, installEnd' = installEnd, sent' = sent, arrivedAt' = arrivedAt, ticket' = ticket,
    nextTicket' = nextTicket, carryCount' = carryCount, unchangedAdmission,
  }

  // Delivery repair brings a refused row back to the successor once its repair delay has passed.
  action redeliver = all {
    phase == K_ACTIVATED or phase == K_READY,
    nondet r = ROWS.oneOf()
    all {
      st.get(r) == K_REPAIR,
      repairDue(r) <= t,
      st' = st.set(r, K_QUEUE), ticket' = ticket.set(r, nextTicket), nextTicket' = nextTicket + 1,
    },
    phase' = phase, t' = t, installEnd' = installEnd, sent' = sent, arrivedAt' = arrivedAt, route' = route,
    carryCount' = carryCount, revokedAt' = revokedAt, lostBad' = lostBad, unchangedAdmission,
  }

  // One step of each variant (Quint cannot infer a step action that takes its variant as parameters).
  action step = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(false, false), redeliver, revoke("carry"),
  }
  action stepSilentRevoke = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(false, false), redeliver, revoke("silent"),
  }
  action stepDrop = any {
    tick, idle, beginInstall, arrive("drop"), activate("now"), failInstall("drop"), becomeReady,
    admit(false, false), redeliver,
  }
  action stepAdmitEarly = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(true, false), redeliver,
  }
  action stepUnbounded = any {
    tick, idle, beginInstall, arrive("unbounded"), activate("now"), failInstall("unbounded"), becomeReady,
    admit(false, false), redeliver,
  }
  action stepReofferLate = any {
    tick, idle, beginInstall, arrive("carry"), activate("late"), failInstall("carry"), becomeReady,
    admit(false, false), redeliver,
  }
  action stepReofferTwice = any {
    tick, idle, beginInstall, arrive("carry"), activate("now"), failInstall("carry"), becomeReady,
    admit(false, true), redeliver,
  }
  action stepSilent = any {
    tick, idle, beginInstall, arrive("silent"), activate("now"), failInstall("silent"), becomeReady,
    admit(false, false), redeliver,
  }

  // Two moves in the install window are carried and first admitted in arrival order as soon as the
  // successor is ready, ahead of a move that arrived after activation.
  run windowMovesCarriedTest =
    init.then(beginInstall).then(arrive("carry")).then(arrive("carry")).then(tick).then(activate("now"))
      .then(arrive("carry")).then(becomeReady).then(admit(false, false))
      .then(all {
        assert(st.get(0) == K_ADMITTED and st.get(1) == K_QUEUE and st.get(2) == K_QUEUE),
        admit(false, false),
      })
      .then(all { assert(st.get(1) == K_ADMITTED and st.get(2) == K_QUEUE), admit(false, false) })
      .then(all {
        assert(ROWS.forall(r => r < 3 implies st.get(r) == K_ADMITTED) and safety and exactCarried and carriedAdmitted),
        tick,
      })

  // Today: the same move is refused and comes back only through repair, past the visibility bound.
  run windowMoveDroppedTest =
    init.then(beginInstall).then(arrive("drop")).then(tick).then(activate("now")).then(becomeReady)
      .then(tick).then(tick).then(tick).then(tick).then(redeliver).then(admit(false, false))
      .then(all { assert(not(visibility) and noLoss and exactCarried), tick })

  // Past the bound a window arrival is refused and named to repair, as today; the carried ones are not.
  run overflowNamedToRepairTest =
    init.then(beginInstall).then(arrive("carry")).then(arrive("carry")).then(arrive("carry"))
      .then(all {
        assert(st.get(2) == K_REPAIR and route.get(2) == K_OVER and carryCount == 2 and safety and exactCarried),
        tick,
      })

  // A successor revoked before admitting a carried row names it to repair; repair brings it back.
  run revokedNamedToRepairTest =
    init.then(beginInstall).then(arrive("carry")).then(tick).then(activate("now")).then(revoke("carry"))
      .then(all { assert(st.get(0) == K_REPAIR and route.get(0) == K_REVOKED and noLoss and safety), tick })
      .then(becomeReady).then(tick).then(tick).then(tick).then(tick).then(redeliver).then(admit(false, false))
      .then(all { assert(revokedRepaired and safety and exactCarried), tick })

  // A failed install names its whole carry to repair; nothing is admitted by the closing plane.
  run failedInstallNamesCarryTest =
    init.then(beginInstall).then(arrive("carry")).then(failInstall("carry"))
      .then(all { assert(failedNamedToRepair and ROWS.forall(r => not(admittedRow(r))) and safety), tick })
}
