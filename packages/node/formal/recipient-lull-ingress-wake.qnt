module recipientLullIngressWake {
  // A member's recipient lull step runs only at an exact deferrable boundary
  // (runCreatorReceivedRecoveryMaintenance available()): among its terms, the plane holds no pending ingress
  // (an authenticated row waiting for a missing parent) and runs no pending-ingress drain. A step that finds
  // the boundary unavailable defers with nothing run.
  //
  // Measured (measure/rc-lull-defer, legs ldef-a1/a2): at every round change a child row queued behind lull
  // pass 1 is authenticated ahead of its re-delivered parents, sits in pending ingress for 46-75 ms, and the
  // next step defers on exactly that term. The room then retried after a fixed LULL_RETRY_MS (500 ms), idle
  // for ~0.45 s on a boundary that was already available.
  //
  // Fix: a step deferred on the transient ingress terms waits on a plane signal that fires when pending
  // ingress is empty and no drain runs (registered with an atomic check of that condition), with the 500 ms
  // timer kept as a backstop; whichever comes first wakes it. The woken step re-checks the whole boundary.
  //
  // Time is in ticks; the backstop is BACKSTOP ticks (one tick ~ the time a woken step takes to be admitted).
  // `idle` counts ticks the lull spends waiting while its boundary is available.
  //
  // Invariants:
  // - boundaryExact: no step ever runs while pending ingress is held or drained (unchanged exactness).
  // - idleBound: the lull never waits more than IDLE_MAX ticks on an available boundary.
  // Mutants: stepFixedTimer (today: timer only) and stepLostWake (waiter registered without the atomic check,
  // after the condition may already have cleared; the backstop still wakes it, late) violate idleBound;
  // stepNoRecheck (a woken step runs without re-checking the boundary) violates boundaryExact.
  pure val MAX = 2
  pure val BACKSTOP = 4
  pure val IDLE_MAX = 1
  pure val NONE = -1

  var pending: int      // rows in pending ingress (each waiting for a parent)
  var inflight: int     // their parents' ingress jobs still queued in the plane FIFO
  var draining: bool    // drainPendingIngress running
  var lull: str         // "due" (a step is to be admitted), "waiting", "done"
  var waiter: str       // "none", "unregistered" (mutant gap), "armed"
  var timer: int        // backstop ticks left, NONE when unarmed
  var idle: int
  var ranUnavailable: bool
  var steps: int

  pure def availableOf(p: int, d: bool): bool = p == 0 and not(d)
  val available = availableOf(pending, draining)

  val boundaryExact = not(ranUnavailable)
  val idleBound = idle <= IDLE_MAX
  val safety = boundaryExact and idleBound

  // Witnesses (reached when true).
  val deferredThenSettled = lull == "done" and steps >= 2
  val wokeBySignal = lull == "due" and timer != NONE and steps >= 1

  action init = all {
    pending' = 0, inflight' = 0, draining' = false, lull' = "due", waiter' = "none", timer' = NONE, idle' = 0,
    ranUnavailable' = false, steps' = 0,
  }

  // The plane's signal: fires when the transient ingress terms clear, waking an armed waiter.
  pure def signalled(w: str, p: int, d: bool): bool = w == "armed" and availableOf(p, d)

  // A child row arrives ahead of its parent (re-delivered behind it): authenticated, held as pending.
  action orphanArrives = all {
    pending < MAX, not(draining),
    pending' = pending + 1, inflight' = inflight + 1,
    draining' = draining, lull' = lull, waiter' = waiter, timer' = timer, idle' = idle,
    ranUnavailable' = ranUnavailable, steps' = steps,
  }
  // A parent is admitted; the last one starts the drain of the held rows.
  action parentAdmitted = all {
    inflight > 0,
    inflight' = inflight - 1, draining' = (inflight == 1),
    pending' = pending, lull' = lull, waiter' = waiter, timer' = timer, idle' = idle,
    ranUnavailable' = ranUnavailable, steps' = steps,
  }
  // The drain admits every held row and ends; the signal fires if a waiter is armed.
  action drainEnds = all {
    draining, inflight == 0,
    pending' = 0, draining' = false, inflight' = inflight,
    lull' = if (signalled(waiter, 0, false)) "due" else lull,
    waiter' = if (signalled(waiter, 0, false)) "none" else waiter,
    timer' = timer, idle' = idle, ranUnavailable' = ranUnavailable, steps' = steps,
  }

  // A due step is admitted. recheck = false runs it without the boundary check (mutant). On deferral:
  // mode "signal" arms the waiter with the atomic check, "late" leaves it to a later registration (mutant),
  // "timer" arms only the timer (today). Every mode arms the backstop.
  action stepAttempt(recheck: bool, mode: str): bool = all {
    lull == "due",
    if (available or not(recheck)) all {
      lull' = "done", ranUnavailable' = (ranUnavailable or not(available)), waiter' = "none", timer' = NONE,
    } else all {
      lull' = "waiting", ranUnavailable' = ranUnavailable,
      waiter' = if (mode == "signal") "armed" else if (mode == "late") "unregistered" else "none",
      timer' = BACKSTOP,
    },
    steps' = steps + 1,
    pending' = pending, inflight' = inflight, draining' = draining, idle' = 0,
  }
  // Mutant gap: the waiter is registered later without checking the condition; one that already cleared
  // never fires again.
  action registerLate = all {
    waiter == "unregistered",
    waiter' = "armed",
    pending' = pending, inflight' = inflight, draining' = draining, lull' = lull, timer' = timer, idle' = idle,
    ranUnavailable' = ranUnavailable, steps' = steps,
  }
  // Time passes only while no step is due (a woken step is admitted at once). The backstop fires at 0.
  action tick = all {
    lull != "due", waiter != "unregistered",
    timer' = if (timer == NONE) NONE else if (timer <= 1) NONE else timer - 1,
    lull' = if (lull == "waiting" and timer != NONE and timer <= 1) "due" else lull,
    waiter' = if (lull == "waiting" and timer != NONE and timer <= 1) "none" else waiter,
    idle' = if (lull == "waiting" and available) idle + 1 else 0,
    pending' = pending, inflight' = inflight, draining' = draining, ranUnavailable' = ranUnavailable, steps' = steps,
  }

  action stepWith(recheck: bool, mode: str): bool = any {
    orphanArrives, parentAdmitted, drainEnds, stepAttempt(recheck, mode), registerLate, tick,
  }
  action step = stepWith(true, "signal")
  action stepFixedTimer = stepWith(true, "timer")
  action stepLostWake = stepWith(true, "late")
  action stepNoRecheck = stepWith(false, "signal")

  // The measured case: the child queued ahead of its parent; the step defers, the parent lands, the drain
  // ends, and the signal wakes the step at once.
  run orphanAtBoundarySettlesOnSignalTest =
    init.then(orphanArrives).then(stepAttempt(true, "signal")).then(parentAdmitted).then(drainEnds)
      .then(all { assert(lull == "due" and idle == 0), stepAttempt(true, "signal") })
      .then(all { assert(lull == "done" and boundaryExact and steps == 2), tick })

  // Today: the same case waits on the timer while the boundary is available.
  run orphanAtBoundaryFixedTimerIdlesTest =
    init.then(orphanArrives).then(stepAttempt(true, "timer")).then(parentAdmitted).then(drainEnds)
      .then(tick).then(tick)
      .then(all { assert(lull == "waiting" and idle == 2 and not(idleBound)), tick })
}
