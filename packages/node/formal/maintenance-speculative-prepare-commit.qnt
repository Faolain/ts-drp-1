// MODEL (Vertical Slice G, Track 3b — Row 286 Option 1, Slice 1): Speculative Lull Prepare
// Outside Hold + Exact-Revision Commit Inside Hold.
//
// Today, every creator lull maintenance step runs its entire read + authenticate + classify +
// retirement decision planning + two-phase commit inside poolMaintenanceBarrier and
// runOrdinaryReadinessMaintenance (blueprintClosing = true), blocking creator local moves for
// ~260-686 ms per step.
//
// With speculative prepare + exact-revision commit:
//   1. `prepare` runs outside `inHold` (poolMaintenanceBarrier open, blueprintClosing = false,
//      zero durable writes), while concurrent `localMove` and `foreignWrite` continue freely.
//      It pays one fresh G22 proof book and records exact pre-commit witnesses `(prepForeignRev,
//      prepLocalRev)` across all watched owners and the runtime/issuance census.
//   2. `enterHoldAndCheck` enters `inHold` (`censusFixedInCommit`, native read reservations G11/G12
//      block concurrent local moves and foreign writes), captures the held revisions, and compares
//      every witness for exact equality.
//   3. `commitPrepared` runs ONLY when every witness matched under the hold, executing the short
//      two-phase commit (weight 1 inside the hold instead of prepare + commit = 3).
//   4. `fallbackHeldStep` runs when ANY witness differed: zero writes come from the speculative
//      plan, the speculative proof book is discarded with NO refund (G22), and the full held step
//      pays a brand-new proof book and commits atomically inside the same held boundary (bounded
//      fallback guarantees liveness / no starvation).
//   5. `crash` may occur at any point: a crash during `prepare` leaves zero durable writes; a
//      crash during two-phase commit rolls back or resumes atomically without a partial stale
//      write on disk.
//
// Variants (`mode`):
//   "fix"                       - speculative prepare outside hold + exact witness check inside
//                                 hold + zero-write fallback with fresh proof book.
//   "preFixHold"                - baseline: holds `inHold` during prepare + commit (violates
//                                 `noHoldDuringPrepare` and `boundedLocalWaitWhenClean`).
//   "commitWithoutRevCheck"     - mutant: skips revision check under hold (violates
//                                 `noWriteOnStaleRevision` and `commitMatchesHeldDecision`).
//   "ownMoveBlind"              - mutant: checks foreign writes only, ignores intervening local
//                                 moves / census changes (violates `noWriteOnStaleRevision` and
//                                 `commitMatchesHeldDecision`).
//   "reuseProofBudgetOnRetry"   - mutant: refunds/reuses speculative proof book on fallback retry
//                                 (violates `proofBudgetExact`).
//   "partialWriteBeforeRecheck" - mutant: writes a partial durable mutation during prepare before
//                                 witness recheck (violates `noWriteOnStaleRevision` and
//                                 `crashAtomicity`).
module maintenanceSpeculativePrepareCommit {
  pure val MAX_STEPS = 2
  pure val MAX_ENV = 2

  var mode: str
  var phase: str               // "idle" | "preparing" | "prepared" | "inHold" | "checkedMatch" | "checkedMismatch" | "committing" | "crashed"
  var inHold: bool             // poolMaintenanceBarrier + blueprintClosing + native read reservations held
  var foreignRev: int          // durable revision bumped by foreign writers (AHE/floor/snapshot/signing)
  var localRev: int            // durable revision bumped by own local moves / admitted ingress (journal/issuance/census)
  var prepForeignRev: int      // witness foreign revision captured during prepare
  var prepLocalRev: int        // witness local/census revision captured during prepare
  var holdForeignRev: int      // revision observed upon entering hold (censusFixedInCommit)
  var holdLocalRev: int        // local/census revision observed upon entering hold
  var holdWeight: int          // work units executed while inHold for the current step (prepare=2, commit=1)
  var booksCharged: int        // G22 proof books charged by the algorithm
  var booksOwed: int           // exact fresh derivations executed (prepare + fallback; never refunded)
  var partialWrite: bool       // uncommitted durable write written before recheck (must always be false in fix)
  var stepsCompleted: int
  var envEvents: int
  var speculativeCommits: int
  var fallbackCommits: int
  var movesDuringPrepare: int
  var cleanStepOverBudget: bool
  var decisionMismatchBad: bool
  var staleWriteBad: bool
  var censusDriftInCommitBad: bool
  var crashAtomicityBad: bool

  action initMode(m: str): bool = all {
    mode' = m,
    phase' = "idle",
    inHold' = false,
    foreignRev' = 0,
    localRev' = 0,
    prepForeignRev' = 0,
    prepLocalRev' = 0,
    holdForeignRev' = 0,
    holdLocalRev' = 0,
    holdWeight' = 0,
    booksCharged' = 0,
    booksOwed' = 0,
    partialWrite' = false,
    stepsCompleted' = 0,
    envEvents' = 0,
    speculativeCommits' = 0,
    fallbackCommits' = 0,
    movesDuringPrepare' = 0,
    cleanStepOverBudget' = false,
    decisionMismatchBad' = false,
    staleWriteBad' = false,
    censusDriftInCommitBad' = false,
    crashAtomicityBad' = false,
  }

  action init = initMode("fix")
  action initPreFixHold = initMode("preFixHold")
  action initCommitWithoutRevCheck = initMode("commitWithoutRevCheck")
  action initOwnMoveBlind = initMode("ownMoveBlind")
  action initReuseProofBudgetOnRetry = initMode("reuseProofBudgetOnRetry")
  action initPartialWriteBeforeRecheck = initMode("partialWriteBeforeRecheck")

  action keepRevs = all {
    foreignRev' = foreignRev,
    localRev' = localRev,
    prepForeignRev' = prepForeignRev,
    prepLocalRev' = prepLocalRev,
    holdForeignRev' = holdForeignRev,
    holdLocalRev' = holdLocalRev,
  }

  action keepCounters = all {
    booksCharged' = booksCharged,
    booksOwed' = booksOwed,
    stepsCompleted' = stepsCompleted,
    envEvents' = envEvents,
    speculativeCommits' = speculativeCommits,
    fallbackCommits' = fallbackCommits,
    movesDuringPrepare' = movesDuringPrepare,
  }

  action keepFlags = all {
    cleanStepOverBudget' = cleanStepOverBudget,
    decisionMismatchBad' = decisionMismatchBad,
    staleWriteBad' = staleWriteBad,
    censusDriftInCommitBad' = censusDriftInCommitBad,
    crashAtomicityBad' = crashAtomicityBad,
  }

  // Concurrent local move or admitted remote ingress: allowed whenever NOT inHold.
  action localMove: bool = all {
    not(inHold),
    phase != "crashed",
    envEvents < MAX_ENV,
    val duringPrep = (phase == "preparing" or phase == "prepared")
    all {
      mode' = mode,
      phase' = phase,
      inHold' = inHold,
      foreignRev' = foreignRev,
      localRev' = localRev + 1,
      prepForeignRev' = prepForeignRev,
      prepLocalRev' = prepLocalRev,
      holdForeignRev' = holdForeignRev,
      holdLocalRev' = holdLocalRev,
      holdWeight' = holdWeight,
      booksCharged' = booksCharged,
      booksOwed' = booksOwed,
      partialWrite' = partialWrite,
      stepsCompleted' = stepsCompleted,
      envEvents' = envEvents + 1,
      speculativeCommits' = speculativeCommits,
      fallbackCommits' = fallbackCommits,
      movesDuringPrepare' = if (duringPrep) movesDuringPrepare + 1 else movesDuringPrepare,
      cleanStepOverBudget' = cleanStepOverBudget,
      decisionMismatchBad' = decisionMismatchBad,
      // If a partial write already landed before recheck and a concurrent move mutated localRev,
      // the on-disk partial write is now stale relative to the durable state.
      staleWriteBad' = (staleWriteBad or partialWrite),
      censusDriftInCommitBad' = censusDriftInCommitBad,
      crashAtomicityBad' = crashAtomicityBad,
    },
  }

  // Concurrent foreign writer mutating another watched owner: allowed whenever NOT inHold (G12).
  action foreignWrite: bool = all {
    not(inHold),
    phase != "crashed",
    envEvents < MAX_ENV,
    all {
      mode' = mode,
      phase' = phase,
      inHold' = inHold,
      foreignRev' = foreignRev + 1,
      localRev' = localRev,
      prepForeignRev' = prepForeignRev,
      prepLocalRev' = prepLocalRev,
      holdForeignRev' = holdForeignRev,
      holdLocalRev' = holdLocalRev,
      holdWeight' = holdWeight,
      booksCharged' = booksCharged,
      booksOwed' = booksOwed,
      partialWrite' = partialWrite,
      stepsCompleted' = stepsCompleted,
      envEvents' = envEvents + 1,
      speculativeCommits' = speculativeCommits,
      fallbackCommits' = fallbackCommits,
      movesDuringPrepare' = movesDuringPrepare,
      cleanStepOverBudget' = cleanStepOverBudget,
      decisionMismatchBad' = decisionMismatchBad,
      staleWriteBad' = (staleWriteBad or partialWrite),
      censusDriftInCommitBad' = censusDriftInCommitBad,
      crashAtomicityBad' = crashAtomicityBad,
    },
  }

  // Begin speculative prepare: captures pre-commit witnesses and pays one fresh G22 proof book.
  // In "fix" (and all non-preFixHold modes), inHold stays false so local moves flow freely.
  action startPrepare: bool = all {
    phase == "idle",
    stepsCompleted < MAX_STEPS,
    val holdsNow = (mode == "preFixHold")
    all {
      mode' = mode,
      phase' = "preparing",
      inHold' = holdsNow,
      foreignRev' = foreignRev,
      localRev' = localRev,
      prepForeignRev' = foreignRev,
      prepLocalRev' = localRev,
      holdForeignRev' = if (holdsNow) foreignRev else holdForeignRev,
      holdLocalRev' = if (holdsNow) localRev else holdLocalRev,
      holdWeight' = if (holdsNow) 2 else 0,
      booksCharged' = booksCharged + 1,
      booksOwed' = booksOwed + 1,
      partialWrite' = partialWrite,
      stepsCompleted' = stepsCompleted,
      envEvents' = envEvents,
      speculativeCommits' = speculativeCommits,
      fallbackCommits' = fallbackCommits,
      movesDuringPrepare' = movesDuringPrepare,
      keepFlags,
    },
  }

  // Finish speculative prepare: pure read/authenticate/classify finishes with zero writes (except
  // mutant `partialWriteBeforeRecheck`, which writes a partial durable mutation before recheck).
  action finishPrepare: bool = all {
    phase == "preparing",
    val writesEarly = (mode == "partialWriteBeforeRecheck")
    val alreadyStale = (prepForeignRev != foreignRev or prepLocalRev != localRev)
    all {
      mode' = mode,
      phase' = "prepared",
      inHold' = inHold,
      keepRevs,
      holdWeight' = holdWeight,
      keepCounters,
      partialWrite' = (partialWrite or writesEarly),
      cleanStepOverBudget' = cleanStepOverBudget,
      decisionMismatchBad' = decisionMismatchBad,
      staleWriteBad' = (staleWriteBad or (writesEarly and alreadyStale)),
      censusDriftInCommitBad' = censusDriftInCommitBad,
      crashAtomicityBad' = crashAtomicityBad,
    },
  }

  // Enter hold (poolMaintenanceBarrier + blueprintClosing + native read reservations G11/G12)
  // and check exact witness revisions against current held revisions.
  action enterHoldAndCheck: bool = all {
    phase == "prepared",
    val exactMatch = (prepForeignRev == foreignRev and prepLocalRev == localRev)
    val accepted =
      if (mode == "commitWithoutRevCheck") true
      else if (mode == "ownMoveBlind") (prepForeignRev == foreignRev)
      else exactMatch
    all {
      mode' = mode,
      phase' = if (accepted) "checkedMatch" else "checkedMismatch",
      inHold' = true,
      foreignRev' = foreignRev,
      localRev' = localRev,
      prepForeignRev' = prepForeignRev,
      prepLocalRev' = prepLocalRev,
      holdForeignRev' = foreignRev,
      holdLocalRev' = localRev,
      holdWeight' = holdWeight,
      keepCounters,
      partialWrite' = partialWrite,
      keepFlags,
    },
  }

  // Execute the short two-phase commit inside the hold when the witness matched.
  action commitPrepared: bool = all {
    phase == "checkedMatch",
    inHold,
    val exactMatch = (prepForeignRev == foreignRev and prepLocalRev == localRev)
    val censusFixed = (holdForeignRev == foreignRev and holdLocalRev == localRev)
    val totalHoldWeight = holdWeight + 1
    all {
      mode' = mode,
      phase' = "idle",
      inHold' = false,
      foreignRev' = foreignRev,
      localRev' = localRev,
      prepForeignRev' = 0,
      prepLocalRev' = 0,
      holdForeignRev' = holdForeignRev,
      holdLocalRev' = holdLocalRev,
      holdWeight' = 0,
      booksCharged' = booksCharged,
      booksOwed' = booksOwed,
      partialWrite' = false,
      stepsCompleted' = stepsCompleted + 1,
      envEvents' = envEvents,
      speculativeCommits' = speculativeCommits + 1,
      fallbackCommits' = fallbackCommits,
      movesDuringPrepare' = movesDuringPrepare,
      // A clean speculative step (exactMatch) must hold local moves only for commit (weight <= 1).
      cleanStepOverBudget' = (cleanStepOverBudget or (exactMatch and totalHoldWeight > 1)),
      decisionMismatchBad' = (decisionMismatchBad or not(exactMatch)),
      staleWriteBad' = (staleWriteBad or not(exactMatch)),
      censusDriftInCommitBad' = (censusDriftInCommitBad or not(censusFixed)),
      crashAtomicityBad' = crashAtomicityBad,
    },
  }

  // Fallback inside the same held boundary after witness mismatch: zero writes from speculative
  // plan, discard speculative book with NO refund (G22), pay a fresh proof book, derive fresh
  // decision from held revisions, and commit atomically.
  action fallbackHeldStep: bool = all {
    phase == "checkedMismatch",
    inHold,
    val censusFixed = (holdForeignRev == foreignRev and holdLocalRev == localRev)
    val paysFreshBook = (mode != "reuseProofBudgetOnRetry")
    all {
      mode' = mode,
      phase' = "idle",
      inHold' = false,
      foreignRev' = foreignRev,
      localRev' = localRev,
      prepForeignRev' = 0,
      prepLocalRev' = 0,
      holdForeignRev' = holdForeignRev,
      holdLocalRev' = holdLocalRev,
      holdWeight' = 0,
      booksCharged' = if (paysFreshBook) booksCharged + 1 else booksCharged,
      booksOwed' = booksOwed + 1,
      partialWrite' = false,
      stepsCompleted' = stepsCompleted + 1,
      envEvents' = envEvents,
      speculativeCommits' = speculativeCommits,
      fallbackCommits' = fallbackCommits + 1,
      movesDuringPrepare' = movesDuringPrepare,
      cleanStepOverBudget' = cleanStepOverBudget,
      decisionMismatchBad' = decisionMismatchBad,
      staleWriteBad' = (staleWriteBad or partialWrite),
      censusDriftInCommitBad' = (censusDriftInCommitBad or not(censusFixed)),
      crashAtomicityBad' = crashAtomicityBad,
    },
  }

  // Process crash at any point: leaves zero partial un-intent writes on disk.
  action crash: bool = all {
    phase != "crashed",
    phase != "idle",
    all {
      mode' = mode,
      phase' = "crashed",
      inHold' = false,
      keepRevs,
      holdWeight' = 0,
      keepCounters,
      partialWrite' = partialWrite,
      cleanStepOverBudget' = cleanStepOverBudget,
      decisionMismatchBad' = decisionMismatchBad,
      staleWriteBad' = staleWriteBad,
      censusDriftInCommitBad' = censusDriftInCommitBad,
      crashAtomicityBad' = (crashAtomicityBad or partialWrite),
    },
  }

  action stay: bool = all {
    mode' = mode,
    phase' = phase,
    inHold' = inHold,
    keepRevs,
    holdWeight' = holdWeight,
    keepCounters,
    partialWrite' = partialWrite,
    keepFlags,
  }

  action step = any {
    localMove,
    foreignWrite,
    startPrepare,
    finishPrepare,
    enterHoldAndCheck,
    commitPrepared,
    fallbackHeldStep,
    crash,
    stay,
  }

  // Invariants
  val commitMatchesHeldDecision = not(decisionMismatchBad)
  val noWriteOnStaleRevision = not(staleWriteBad)
  val censusFixedInCommit = (
    not(censusDriftInCommitBad) and
    ((phase == "checkedMatch" or phase == "checkedMismatch") implies
      (inHold and holdForeignRev == foreignRev and holdLocalRev == localRev))
  )
  val noHoldDuringPrepare = ((phase == "preparing" or phase == "prepared") implies not(inHold))
  val proofBudgetExact = (booksCharged == booksOwed)
  val crashAtomicity = not(crashAtomicityBad)
  val boundedLocalWaitWhenClean = not(cleanStepOverBudget)

  val safety = (
    commitMatchesHeldDecision and
    noWriteOnStaleRevision and
    censusFixedInCommit and
    noHoldDuringPrepare and
    proofBudgetExact and
    crashAtomicity and
    boundedLocalWaitWhenClean
  )

  // Witnesses (positive reachability properties checked by hold)
  val reachedSpeculativeCommit = (speculativeCommits >= 1 and safety)
  val reachedFallbackCommit = (fallbackCommits >= 1 and safety)
  val reachedMoveDuringPrepare = (movesDuringPrepare >= 1 and safety)
  val reachedCleanCrash = (phase == "crashed" and crashAtomicity and safety)

  // Unit tests (deterministic traces)
  run cleanSpeculativeCommitTest =
    init
      .then(startPrepare)
      .then(all { assert(not(inHold)), finishPrepare })
      .then(enterHoldAndCheck)
      .then(all { assert(phase == "checkedMatch"), commitPrepared })
      .then(all { assert(speculativeCommits == 1), assert(safety), stay })

  run localMoveDuringPrepareTriggersFallbackTest =
    init
      .then(startPrepare)
      .then(localMove)
      .then(finishPrepare)
      .then(enterHoldAndCheck)
      .then(all { assert(phase == "checkedMismatch"), fallbackHeldStep })
      .then(all { assert(fallbackCommits == 1), assert(booksCharged == 2), assert(safety), stay })

  run foreignWriteDuringPrepareTriggersFallbackTest =
    init
      .then(startPrepare)
      .then(finishPrepare)
      .then(foreignWrite)
      .then(enterHoldAndCheck)
      .then(all { assert(phase == "checkedMismatch"), fallbackHeldStep })
      .then(all { assert(fallbackCommits == 1), assert(booksCharged == 2), assert(safety), stay })

  run crashDuringPrepareIsAtomicTest =
    init
      .then(startPrepare)
      .then(finishPrepare)
      .then(crash)
      .then(all { assert(crashAtomicity), assert(safety), stay })

  run preFixHoldViolatesNoHoldDuringPrepareTest =
    initPreFixHold
      .then(startPrepare)
      .then(all { assert(not(noHoldDuringPrepare)), finishPrepare })
      .then(enterHoldAndCheck)
      .then(commitPrepared)
      .then(all { assert(not(boundedLocalWaitWhenClean)), stay })

  run commitWithoutRevCheckMutantViolatesTest =
    initCommitWithoutRevCheck
      .then(startPrepare)
      .then(foreignWrite)
      .then(finishPrepare)
      .then(enterHoldAndCheck)
      .then(commitPrepared)
      .then(all { assert(not(noWriteOnStaleRevision)), assert(not(commitMatchesHeldDecision)), stay })

  run ownMoveBlindMutantViolatesTest =
    initOwnMoveBlind
      .then(startPrepare)
      .then(localMove)
      .then(finishPrepare)
      .then(enterHoldAndCheck)
      .then(commitPrepared)
      .then(all { assert(not(noWriteOnStaleRevision)), assert(not(commitMatchesHeldDecision)), stay })

  run reuseProofBudgetOnRetryMutantViolatesTest =
    initReuseProofBudgetOnRetry
      .then(startPrepare)
      .then(localMove)
      .then(finishPrepare)
      .then(enterHoldAndCheck)
      .then(fallbackHeldStep)
      .then(all { assert(not(proofBudgetExact)), stay })

  run partialWriteBeforeRecheckMutantViolatesTest =
    initPartialWriteBeforeRecheck
      .then(startPrepare)
      .then(finishPrepare)
      .then(crash)
      .then(all { assert(not(crashAtomicity)), stay })
}
