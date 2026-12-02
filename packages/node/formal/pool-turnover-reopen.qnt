module poolTurnoverReopen {
  // Continued play at cand/int7-c5 (Grid gate, app mode, 100 epochs): the creator's first close
  // after a persisted reopen turned the recovery pool over inline, every run, with `resume: true`
  // and no pool pressure. Companion of pool-turnover-off-close.qnt (Track 50), which models one
  // process and so never loses the early-turnover token or meets a reopen's receipt.
  //
  // Abstraction (one creator, golden path, one lull per close):
  //   pressure - the pool needs a turnover (capacity or scopes). On the golden path every close of
  //              a mature pool leaves it (a turnover buys exactly one clean close, B = 2); a close
  //              below the lull's floor (an immature pool) leaves none.
  //   done     - DURABLE: a retirement completed at this epoch's boundary (the retirement control's
  //              completed.throughEpoch + 1 == currentEpoch).
  //   active   - DURABLE: an unfinished retirement intent (a death inside a turnover).
  //   receipt  - the reconstruction request a reopen finds at a completed boundary (the snapshot
  //              pool's turnover receipt; v3-live registration.retirementReconstruction). Discharged
  //              only by the same original reconstruction completing at a readiness boundary.
  //   seen     - the close's view of that receipt (V3CreatorCloseRegistration.retirementReconstruction).
  //              Pre-fix it is a copy taken when the close binds at open, never cleared.
  //   token    - PROCESS LOCAL: this process's lull consumed `done` at this epoch's boundary
  //              (captureCreatorEarlyTurnoverToken). A reopen loses it (G10).
  //   held     - a lull is requested ahead of the next lifecycle admission (Track Z's held lull:
  //              every later admission, a seal included, requests it first).
  //   lulls    - lulls run in this epoch, across reopens (Track Z, row 70: one per epoch).
  //   owedReopen - a reopen in this epoch found a retirement its next close would resume.
  //   The close's resume rule (creatorCloseRetirementResumeRequired): its view of a receipt, an
  //   active intent, or done without the token. The close turns the pool over INLINE on pressure or
  //   on its resume rule. The lull reads the same view (creator-close.ts).
  //
  // Mode (pre-fix = PREFIX, all false):
  //   openLull    - a reopened creator session whose activation found a retirement its next close
  //                 would resume (receipt, completion at this boundary, or active intent) requests a
  //                 held lull, as adoption and install do.
  //   openAlways  - (a wrong fix, the first cut of this one) every open requests the held lull, owed
  //                 or not.
  //   resumeWork  - the lull counts the close's resume rule as work: it runs the original
  //                 reconciliation boundary (which resumes an active intent, discharges a receipt,
  //                 or consumes `done`) and only then hands the close its token.
  //   liveReceipt - the close reads the receipt live, so a discharged receipt stays discharged.
  //   shortcut    - (a wrong fix) the open hands the close a token from the durable control alone,
  //                 without running any boundary.
  //   reopenWhileHeld - (scope) a quiet reopen (no death) may land between an adoption and the held
  //                 lull it requested. The reopen loses that lull and owes no resume, so the next
  //                 close turns the pool over inline on pressure. Present at c5 (no open lull at all), not
  //                 continued play's defect, and left open: initReopenWhileHeld records it. Every
  //                 other init reopens only once no held lull is pending, or by a death (a death
  //                 inside the running lull is a reopen while it is held).
  //
  // Properties:
  //   noInCloseTurnover - on the golden path no close turns the pool over inline.
  //   tokenSound        - a token is never held over an unfinished intent or an undischarged
  //                       receipt (the close's resume rule stays the backstop, G9/G14).
  //   oneLullPerEpoch   - at most one lull per epoch, unless a reopen in it owed the close a resume
  //                       (that lull takes the close's own resume off the close).
  //
  // Inits (expected):
  //   init          - the fix (openLull, resumeWork, liveReceipt): safety holds.
  //   initPreFix    - c5: violates noInCloseTurnover (reopen, then the close resumes inline).
  //   initOpenOnly  - a lull at open that treats only pressure as work: violates noInCloseTurnover
  //                   (it answers "not-needed" and hands no token).
  //   initStaleView - the lull resumes, but the close keeps its copy of the receipt: violates
  //                   noInCloseTurnover (measured on the box before the live view).
  //   initShortcut  - a token from the control alone: violates tokenSound.
  //   initOpenAlways - every open requests a lull: violates oneLullPerEpoch (an immature epoch's
  //                   lull, a reopen, a second lull; track-z-room-database-default on the box).
  //   initReopenWhileHeld - the fix with quiet reopens between an adoption and its lull: violates
  //                   noInCloseTurnover (the residual gap above).
  //   reopenWitness is violated under init (a reopen on the golden path is reachable, so
  //   noInCloseTurnover is not vacuous there).
  type Mode = { openLull: bool, resumeWork: bool, liveReceipt: bool, shortcut: bool, openAlways: bool, reopenWhileHeld: bool }
  pure val FIX: Mode = { openLull: true, resumeWork: true, liveReceipt: true, shortcut: false, openAlways: false, reopenWhileHeld: false }
  pure val PREFIX: Mode = { openLull: false, resumeWork: false, liveReceipt: false, shortcut: false, openAlways: false, reopenWhileHeld: false }

  var pressure: bool
  var done: bool
  var active: bool
  var receipt: bool
  var seen: bool
  var token: bool
  var held: bool
  var inlineTurnover: bool
  var reopened: bool
  var lulls: int
  var owedReopen: bool
  var m: Mode

  // Warm start: right after the epoch's lull turned the pool over at its boundary.
  action initWith(mo: Mode): bool = all {
    pressure' = false,
    done' = true,
    active' = false,
    receipt' = false,
    seen' = false,
    token' = true,
    held' = false,
    inlineTurnover' = false,
    reopened' = false,
    lulls' = 1,
    owedReopen' = false,
    m' = mo,
  }
  action init = initWith(FIX)
  action initPreFix = initWith(PREFIX)
  action initOpenOnly = initWith({ openLull: true, resumeWork: false, liveReceipt: true, shortcut: false, openAlways: false, reopenWhileHeld: false })
  action initStaleView = initWith({ openLull: true, resumeWork: true, liveReceipt: false, shortcut: false, openAlways: false, reopenWhileHeld: false })
  action initShortcut = initWith({ openLull: true, resumeWork: false, liveReceipt: true, shortcut: true, openAlways: false, reopenWhileHeld: false })
  action initOpenAlways = initWith({ openLull: true, resumeWork: true, liveReceipt: true, shortcut: false, openAlways: true, reopenWhileHeld: false })
  action initReopenWhileHeld = initWith({ openLull: true, resumeWork: true, liveReceipt: true, shortcut: false, openAlways: false, reopenWhileHeld: true })

  // The close's (and its lull's) view of the receipt.
  val view = if (m.liveReceipt) receipt else seen
  pure def resumeRule(hasReceipt: bool, isActive: bool, isDone: bool, hasToken: bool): bool =
    hasReceipt or isActive or (isDone and not(hasToken))

  // The held lull runs (maintainRecoveryPool). With pressure it turns the pool over: the original
  // reconciliation resumes any active intent or receipt, completes at this boundary, and the token
  // follows. Without pressure it is "not-needed", unless resumeWork counts the close's resume rule
  // as work: then the same original reconciliation runs and the token follows.
  action runLull = all {
    held,
    val works = pressure or (m.resumeWork and resumeRule(view, active, done, token))
    all {
      held' = false,
      pressure' = if (works) false else pressure,
      done' = if (works) true else done,
      active' = if (works) false else active,
      receipt' = if (works) false else receipt,
      // A copy is never cleared by the boundary that discharged the receipt.
      seen' = seen,
      token' = if (works) true else token,
      lulls' = lulls + 1,
      inlineTurnover' = inlineTurnover, reopened' = reopened, owedReopen' = owedReopen, m' = m,
    }
  }

  // The process dies or closes and the session reopens from its persisted stores. A death inside
  // a turnover leaves an unfinished intent; a completed boundary leaves its receipt. The token and
  // any held lull are process local.
  action reopenWith(dies: bool): bool = {
    // The activation halts on what the next close would resume.
    val owed = active or dies or receipt or done
    all {
      active' = (active or dies),
      receipt' = (receipt or done or dies),
      seen' = (receipt or done or dies),
      // A shortcut open takes a token from the durable completed control alone.
      token' = (m.shortcut and done),
      held' = (m.openLull and (m.openAlways or owed)),
      reopened' = true,
      owedReopen' = (owedReopen or owed),
      pressure' = pressure, done' = done, inlineTurnover' = inlineTurnover, lulls' = lulls, m' = m,
    }
  }
  action reopen = { nondet dies = Bool.oneOf() all { m.reopenWhileHeld or not(held) or dies, reopenWith(dies) } }

  // The close, admitted once no held lull is ahead of it. A new epoch: the boundary's completion,
  // its receipt and the token are no longer this epoch's. The adoption requests the next held lull.
  // A mature pool leaves pressure; an immature one (below the lull's floor) none.
  action closeWith(mature: bool): bool = all {
    not(held),
    val turnsOver = pressure or resumeRule(view, active, done, token)
    all {
      inlineTurnover' = (inlineTurnover or turnsOver),
      pressure' = mature,
      done' = false,
      active' = false,
      receipt' = false,
      seen' = false,
      token' = false,
      held' = true,
      lulls' = 0,
      owedReopen' = false,
      reopened' = reopened, m' = m,
    }
  }
  action close = closeWith(true)
  action closeAny = { nondet mature = Bool.oneOf() closeWith(mature) }

  action step = any { runLull, reopen, closeAny }

  val noInCloseTurnover = not(inlineTurnover)
  val tokenSound = not(token and (active or receipt))
  val oneLullPerEpoch = lulls <= 1 or owedReopen
  val safety = noInCloseTurnover and tokenSound and oneLullPerEpoch
  // Witness (expected violated under init).
  val reopenWitness = not(reopened)

  // Deterministic runs (quint test).
  run preFixResumesInlineTest =
    initPreFix.then(reopenWith(false)).then(close).then(all { assert(inlineTurnover), step })
  run staleViewResumesInlineTest =
    initStaleView.then(reopenWith(false)).then(runLull).then(close).then(all { assert(inlineTurnover), step })
  run fixReopenCloseCleanTest =
    init.then(reopenWith(false)).then(runLull).then(close).then(all { assert(not(inlineTurnover)), step })
  run openAlwaysSecondLullTest =
    initOpenAlways.then(closeWith(false)).then(runLull).then(reopenWith(false)).then(runLull)
      .then(all { assert(not(oneLullPerEpoch)), step })
  run fixImmatureReopenNoLullTest =
    init.then(closeWith(false)).then(runLull).then(reopenWith(false))
      .then(all { assert(not(held) and oneLullPerEpoch), step })
  run reopenWhileHeldInlineTest =
    initReopenWhileHeld.then(close).then(reopenWith(false)).then(close)
      .then(all { assert(inlineTurnover), step })
  run fixDeathResumedByLullTest =
    init.then(reopenWith(true)).then(runLull).then(all { assert(not(active) and token and not(receipt)), step })
}
