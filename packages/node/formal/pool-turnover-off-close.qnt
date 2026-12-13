module poolTurnoverOffClose {
  // Track 50 (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md): the creator's
  // recovery-pool lull (creator-close.ts maintainRecoveryPool) against the creator's close (its
  // inline pool turnover) and the room's lifecycle FIFO (v3-room.ts enqueueLifetimeTransition), on
  // the golden path of a real-time game. Ported from pool-turnover-reserve.qnt (78c27d649, not
  // merged), with the early-turnover token added.
  //
  // Abstraction (one creator; AHE generations, recovery scopes and the turnover token only):
  //   g - the creator object's AHE generations (AHE_BOUNDED_READ_LIMITS.maxObjectGenerations = 7).
  //   s - the snapshot store's recovery scopes (limits.maxRecoveryScopes = 4).
  //   t - a lull pass completed a retirement at this epoch's boundary and the close has not been
  //       handed its early-turnover token yet. The close's resume rule
  //       (creatorCloseRetirementResumeRequired) then reruns the original reconciliation inline.
  //   The close turns the pool over INLINE when g > max - 2, s >= max, or its resume rule holds.
  //   Measured on the box (verify-poolturn2, Node SQLite, shipped Canvas): a turnover leaves
  //   2 scopes and 5 generations (the planner drains to max - 2), and every close adds one scope
  //   and up to two generations (B = 2). So a turnover buys exactly one clean close: covering two
  //   closes needs a floor of max - 4 = 3, the protected generations alone, which the band rarely
  //   allows.
  //   A lull is a sequence of passes (one generation each; the scope turnover with the first),
  //   then its finish: the token, then the readiness capture. A seal requested meanwhile is admitted
  //   behind the lull in the FIFO.
  //
  // Golden path: every lull the application or the session runs covers at most two closes (the
  // continued-play cadence, or the per-close scheduled lull); every close adds at most two
  // generations. Off the golden path every bound still holds through the close's inline turnover.
  //
  // Properties:
  //   bounds            - g <= 7 and s <= 4 in every reachable state (G1/G21; every path).
  //   noInCloseTurnover - on the golden path no close turns the pool over inline.
  //   noSealWaits       - no lull pass or finish starts while a seal waits and its close would be
  //                       clean (the bounded slice: the seal waits for the step in flight and the
  //                       passes its own close would otherwise run, nothing more).
  //
  // Mode (pre-fix = PREFIX, all false):
  //   reserve  - drain to max - 3 (950c80e8's reserve floor), best effort below max - 2.
  //   preempt  - at a pass boundary or before the finish, a waiting seal stops the lull when its
  //              close would be clean (closeClean: the close's own triggers, resume rule included).
  //   owe      - a preempted lull is owed: requested again right behind the next export.
  //   perClose - every adoption requests one held lull right behind its export and ahead of any
  //              later seal (Track Z's scheduled lull; the shipped browser binding's default).
  //   token    - a preempted lull still hands the close its early-turnover token.
  //
  // Inits (expected):
  //   init              - PERCLOSE (the fix): safety holds.
  //   initBroken        - PREFIX, continued-play app mode before the fix (one lull per two closes):
  //                       violates noInCloseTurnover and noSealWaits.
  //   initReserve       - 950c80e8: violates noInCloseTurnover (max - 3 covers one close at B = 2).
  //   initPerCloseOnly  - the per-close lull without preemption (the browser before the fix):
  //                       violates noSealWaits.
  //   initNoToken       - PERCLOSE whose preemption drops the token: violates noInCloseTurnover
  //                       (the close resumes the completed retirement inline).
  //   goldenPreemptWitness is violated under init (a lull preempted on the golden path is
  //   reachable, so noInCloseTurnover is not vacuous there).
  pure val MAX_GEN = 7
  pure val CLOSE_LIMIT = MAX_GEN - 2
  pure val RESERVE_FLOOR = MAX_GEN - 3
  pure val SACRED = 3
  pure val MAX_SCOPES = 4
  pure val TURNOVER_SCOPES = 2

  type Mode = { reserve: bool, preempt: bool, owe: bool, perClose: bool, token: bool }
  pure val PERCLOSE: Mode = { reserve: false, preempt: true, owe: true, perClose: true, token: true }
  pure val PREFIX: Mode = { reserve: false, preempt: false, owe: false, perClose: false, token: false }

  var g: int
  var s: int
  var t: bool
  var lull: str               // "idle" | "running"
  var stage: str              // "drain" | "finish" (meaningful while lull == "running")
  var sealWaiting: bool
  var owed: bool
  var sinceLull: int          // closes since a lull last started (capped at 3)
  var golden: bool
  var inlineOnGolden: bool
  var sealWaited: bool
  var preemptedOnGolden: bool
  var m: Mode

  pure def target(mo: Mode): int = if (mo.reserve) RESERVE_FLOOR else CLOSE_LIMIT
  pure def pressure(mo: Mode, gens: int, scopes: int): bool = scopes >= MAX_SCOPES or gens > target(mo)
  // The close's own triggers, with the token the lull hands it (closeClean in creator-close.ts).
  pure def clean(gens: int, scopes: int): bool = gens <= CLOSE_LIMIT and scopes < MAX_SCOPES

  // Warm start: right after a lull that drained to the close's threshold.
  action initWith(mo: Mode): bool = all {
    g' = CLOSE_LIMIT,
    s' = TURNOVER_SCOPES,
    t' = false,
    lull' = "idle",
    stage' = "drain",
    sealWaiting' = false,
    owed' = false,
    sinceLull' = 0,
    golden' = true,
    inlineOnGolden' = false,
    sealWaited' = false,
    preemptedOnGolden' = false,
    m' = mo,
  }
  action init = initWith(PERCLOSE)
  action initBroken = initWith(PREFIX)
  action initReserve = initWith({ reserve: true, preempt: true, owe: true, perClose: false, token: true })
  action initPerCloseOnly = initWith({ reserve: false, preempt: false, owe: false, perClose: true, token: false })
  action initNoToken = initWith({ reserve: false, preempt: true, owe: true, perClose: true, token: false })

  // The application's explicit lull (maintainRecoveryPool). In the FIFO it queues behind a waiting
  // seal, so it starts only when none waits. "not-needed" without pressure.
  action startLull = all {
    lull == "idle", not(owed), not(sealWaiting), sinceLull >= 1,
    lull' = if (pressure(m, g, s)) "running" else "idle",
    stage' = "drain",
    sinceLull' = 0,
    g' = g, s' = s, t' = t, sealWaiting' = sealWaiting, owed' = owed, golden' = golden,
    inlineOnGolden' = inlineOnGolden, sealWaited' = sealWaited, preemptedOnGolden' = preemptedOnGolden, m' = m,
  }

  // The held lull (owed or per-close), admitted right behind the export: a later seal's admission
  // requests it first, so it always starts before the next close.
  action startOwed = all {
    lull == "idle", owed,
    owed' = false,
    lull' = if (pressure(m, g, s)) "running" else "idle",
    stage' = "drain",
    sinceLull' = 0,
    g' = g, s' = s, t' = t, sealWaiting' = sealWaiting, golden' = golden,
    inlineOnGolden' = inlineOnGolden, sealWaited' = sealWaited, preemptedOnGolden' = preemptedOnGolden, m' = m,
  }

  // At a boundary: a waiting seal stops the lull when its close would be clean. The token is read
  // and handed over first when the mode says so.
  action preempt = all {
    lull == "running", m.preempt, sealWaiting, clean(g, s),
    lull' = "idle",
    owed' = (owed or m.owe),
    t' = if (m.token) false else t,
    preemptedOnGolden' = (preemptedOnGolden or golden),
    g' = g, s' = s, stage' = stage, sealWaiting' = sealWaiting, sinceLull' = sinceLull, golden' = golden,
    inlineOnGolden' = inlineOnGolden, sealWaited' = sealWaited, m' = m,
  }

  pure def mayContinue(mo: Mode, waiting: bool, gens: int, scopes: int): bool =
    not(mo.preempt and waiting and clean(gens, scopes))

  // One maintenance pass: one generation and the scope turnover; it completes a retirement at this
  // epoch's boundary (t). Above the close's limit the planner's rule applies; in the reserve band it
  // is best effort.
  action drainPass = all {
    lull == "running", stage == "drain", g > target(m), mayContinue(m, sealWaiting, g, s),
    any {
      all { g > CLOSE_LIMIT, g' = g - 1, stage' = "drain", golden' = golden },
      all { g <= CLOSE_LIMIT, g > SACRED, g' = g - 1, stage' = "drain", golden' = golden },
      // The band holds no eligible generation: the drain ends, nothing refused.
      all { g <= CLOSE_LIMIT, g' = g, stage' = "finish", golden' = false },
    },
    s' = if (s < TURNOVER_SCOPES) s else TURNOVER_SCOPES,
    t' = true,
    sealWaited' = (sealWaited or (sealWaiting and clean(g, s))),
    lull' = lull, sealWaiting' = sealWaiting, owed' = owed, sinceLull' = sinceLull,
    inlineOnGolden' = inlineOnGolden, preemptedOnGolden' = preemptedOnGolden, m' = m,
  }

  // The drain reached its target: the scope turnover still applies (a pass), then the finish.
  action drainDone = all {
    lull == "running", stage == "drain", g <= target(m), mayContinue(m, sealWaiting, g, s),
    stage' = "finish",
    s' = if (s < TURNOVER_SCOPES) s else TURNOVER_SCOPES,
    t' = true,
    sealWaited' = (sealWaited or (sealWaiting and clean(g, s))),
    g' = g, lull' = lull, sealWaiting' = sealWaiting, owed' = owed, sinceLull' = sinceLull,
    golden' = golden, inlineOnGolden' = inlineOnGolden, preemptedOnGolden' = preemptedOnGolden, m' = m,
  }

  // The finish: the early-turnover token, then the readiness capture.
  action finish = all {
    lull == "running", stage == "finish", mayContinue(m, sealWaiting, g, s),
    lull' = "idle",
    t' = false,
    sealWaited' = (sealWaited or (sealWaiting and clean(g, s))),
    g' = g, s' = s, stage' = stage, sealWaiting' = sealWaiting, owed' = owed, sinceLull' = sinceLull,
    golden' = golden, inlineOnGolden' = inlineOnGolden, preemptedOnGolden' = preemptedOnGolden, m' = m,
  }

  // The rollover policy requests a seal at any time (budget, idle, silence, capacity timers).
  action requestSeal = all {
    not(sealWaiting),
    sealWaiting' = true,
    g' = g, s' = s, t' = t, lull' = lull, stage' = stage, owed' = owed, sinceLull' = sinceLull,
    golden' = golden, inlineOnGolden' = inlineOnGolden, sealWaited' = sealWaited,
    preemptedOnGolden' = preemptedOnGolden, m' = m,
  }

  // The close runs once the FIFO reaches it: no lull running and no held lull ahead of it.
  action close = all {
    sealWaiting, lull == "idle", not(owed),
    nondet births = Set(1, 2).oneOf()
    val turnsOver = not(clean(g, s)) or t
    val onPath = golden and sinceLull < 2
    all {
      inlineOnGolden' = (inlineOnGolden or (turnsOver and onPath)),
      golden' = onPath,
      g' = (if (turnsOver) (if (g < CLOSE_LIMIT) g else CLOSE_LIMIT) else g) + births,
      s' = (if (turnsOver) TURNOVER_SCOPES else s) + 1,
      // A new epoch: an earlier boundary's completion is no longer this epoch's.
      t' = false,
      sinceLull' = if (sinceLull < 3) sinceLull + 1 else 3,
      sealWaiting' = false,
      // perClose: the adoption requests the next lull, held behind its export.
      owed' = (owed or m.perClose),
      lull' = lull, stage' = stage, sealWaited' = sealWaited, preemptedOnGolden' = preemptedOnGolden, m' = m,
    }
  }

  action step = any { startLull, startOwed, preempt, drainPass, drainDone, finish, requestSeal, close }

  val bounds = g <= MAX_GEN and s <= MAX_SCOPES and g >= 0 and s >= 0
  val noInCloseTurnover = not(inlineOnGolden)
  val noSealWaits = not(sealWaited)
  val safety = bounds and noInCloseTurnover and noSealWaits
  // Witness (expected violated under init): a lull preempted on the golden path.
  val goldenPreemptWitness = not(preemptedOnGolden)
}
