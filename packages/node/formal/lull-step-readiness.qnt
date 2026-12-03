// MODEL (perf/recovery-role-sizing-memo, decision row 122): every continued step of the creator's
// maintained lull ends with the readiness capture its last step already runs, so a move admitted between
// two steps is quoted from a prepared source; a prepared source is used only when the quote's own fresh
// native reads equal it, so a stale sizing can never be charged.
//
// Observed (per-move trace, Grid, Node SQLite, 4 rollovers): in an epoch whose prior cut carried recovery
// roles, every creator quote made during the maintained lull cost 400-1000 ms at 1x against 20-45 ms in
// other epochs, all CPU. The lull dropped the ordinary source at its start and only its last step captured
// a new one, so every quote between steps took the exact cold forecast.
//
// Facts taken from the code:
//   - creator-close.ts maintainRecoveryPool: the lull drops the source hint before any pass; each step is
//     one boundary (decision row 118); moves queued behind a step are admitted before the next step.
//   - v3-live.ts runCreatorOrdinaryReadinessMaintenance: the last step runs `after` (the readiness
//     capture); with this fix a continued step runs `afterStep` (the same capture), skipped while a close
//     waits (yieldTo).
//   - creator-close.ts maintenanceConsumer: a quote takes the prepared incremental path only when the
//     hint is prepared and the incremental proof acquisition (creator-closed-rollback-data.ts
//     acquireCreatorOrdinaryIssuanceMaintenanceProof, preparedCapacityOnly) finds the fresh native reads
//     equal to the hint's seed; otherwise it takes the exact forecast, whose re-prime has no readiness.
//   - a pass commits native retirement writes (the hint's seed no longer matches); while the lull's
//     journal drain is active, an admitted append changes the journal image the hint was captured from
//     (the drain check: "an ordinary append cannot run mid-drain"); after the lull the source follows
//     appends.
//
// State: `ver` is the native source version the hint must match; a hint records the version it was
// captured at. Variants (`mode`):
//   pre        (3569c5988) a continued step captures nothing.
//   fix        a continued step captures, unless a close waits; every prepared use rechecks the version.
//   norecheck  the fix's capture with the prepared path taken on the hint alone (no fresh comparison).
//   lazy       (decision row 130, amends row 122) a continued step arms the capture instead, unless a
//              close waits; the first quote after the step runs it (inside its own admitted job) and the
//              step's later quotes share it; a step no quote follows captures nothing.
//
// Invariants:
//   noStaleSizing      a quote charged on the prepared path used a hint captured at the current version
//                      (norecheck: violated, an admission after an in-lull append reuses the hint);
//   preparedAfterStep  the first quote after a step that captured (no close waiting), with no append in
//                      between, takes the prepared path (pre: violated, it takes the exact forecast);
//   noIdleCapture      no capture runs that no quote uses before the next step drops it (fix: violated, a
//                      step no move follows still captures; lazy: holds);
//   rolloverNeverMeetsStepCapture  a rollover that overlaps a continued step's end (this room's seal, or a
//                      co-located creator's rollover window) never meets a readiness capture running there
//                      (fix: violated. Row 122's afterStep checks for this room's waiting close only before
//                      it starts and runs the capture as background-lane work, a walk of many host turns:
//                      a seal requested meanwhile waits for it, and a co-located creator's rollover window
//                      gives it a host turn at each of its yields in every gap, past the window's one turn
//                      per gap (tests/creator-close-foreground-lane-native.test.ts, m11). Lazy: the step
//                      end only arms; the capture runs inside a move's admitted issuance job, which is
//                      registered foreground work. The last step's capture is unchanged in every mode);
//   safety = noStaleSizing; design = both; lazyDesign = design and noIdleCapture and rolloverNeverMeetsStepCapture.
// Witnesses (violated = reachable): neverPrepared, neverExactAfterAppend, lullNeverDone.
// (Row 130's creator-ordinary-consumed-drain.qnt refines the append-mid-drain abstraction: an append that
// consumes a complete held drain keeps the source, accepted only by live-journal's own transitions.)
//
// Commands (repo root; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   F=packages/node/formal/lull-step-readiness.qnt M=--main=lullStepReadiness
//   quint typecheck $F
//   quint test $F $M --match 'Test$'
//   quint run $F $M --init init --step step --invariant design --max-samples 20000 --max-steps 14      # [ok]
//   quint run $F $M --init initLazy --step step --invariant lazyDesign ...                            # [ok]
//   quint run $F $M --init init --step step --invariant noIdleCapture ...                             # violation
//   quint run $F $M --init initPreFix --step step --invariant preparedAfterStep ...                   # violation
//   quint run $F $M --init initNoRecheck --step step --invariant noStaleSizing ...                    # violation
//   quint verify $F $M --init init --step step --backend apalache --apalache-version=0.56.1 \
//     --max-steps=10 --invariants design                                                             # [ok]
module lullStepReadiness {
  pure val STEPS = 3                   // passes of one maintained lull (the last one completes it)
  pure val MAX_QUOTES = 4

  var mode: str
  var stepsLeft: int                   // lull steps still to run (0: the lull is done)
  var ver: int                         // native source version
  var hintPresent: bool
  var hintVer: int
  var appendsSinceStep: int            // admissions since the last step ended
  var stepWaited: bool                 // a close waited at the last step's end (its capture was skipped)
  var armed: bool                      // lazy: the last continued step armed its capture
  var captureUnused: bool              // a capture ran that no quote has used yet
  var idleCaptures: int                // captures dropped by the next step unused
  var rolloverMetCapture: bool         // a rollover overlapping a continued step's end met its capture
  var quotes: int
  // The last quote, for the invariants.
  var lastPath: str                    // "none" | "prepared" | "exact"
  var lastHintVer: int
  var lastVer: int
  var lastFirstAfterStep: bool         // it was the first admission after a step, which captured

  action initMode(m: str): bool = all {
    mode' = m,
    stepsLeft' = STEPS,
    ver' = 0,
    hintPresent' = false,              // dropped at the lull's start
    hintVer' = 0,
    appendsSinceStep' = 0,
    stepWaited' = false,
    armed' = false,
    captureUnused' = false,
    idleCaptures' = 0,
    rolloverMetCapture' = false,
    quotes' = 0,
    lastPath' = "none",
    lastHintVer' = 0,
    lastVer' = 0,
    lastFirstAfterStep' = false,
  }
  action init = initMode("fix")
  action initPreFix = initMode("pre")
  action initNoRecheck = initMode("norecheck")
  action initLazy = initMode("lazy")

  // One lull step: the hint is dropped before its passes, the passes commit (new version), then the
  // step's end captures: always for the last step (`after`), for a continued step only with the fix
  // (and its no-recheck variant) and only when no close waits (`afterStep`).
  // Lazy: a continued step only arms the capture (no close waiting); the last step captures as before.
  action runStep(waiting: bool): bool = all {
    stepsLeft > 0,
    val last = stepsLeft == 1
    val captures = last or (mode != "pre" and mode != "lazy" and not(waiting))
    all {
      stepsLeft' = stepsLeft - 1,
      ver' = ver + 1,
      hintPresent' = captures,
      hintVer' = if (captures) ver + 1 else hintVer,
      appendsSinceStep' = 0,
      stepWaited' = (waiting and not(last)),
      armed' = (mode == "lazy" and not(last) and not(waiting)),
      captureUnused' = captures,
      idleCaptures' = if (captureUnused) idleCaptures + 1 else idleCaptures,
      rolloverMetCapture' = rolloverMetCapture,
      mode' = mode, quotes' = quotes,
      lastPath' = lastPath, lastHintVer' = lastHintVer, lastVer' = lastVer, lastFirstAfterStep' = lastFirstAfterStep,
    },
  }

  // One admission between steps or after the lull: quoted, then appended. While the lull runs its drain
  // is active, so the append changes the version the hint was captured at; after the lull the source
  // follows appends. An exact quote's re-prime carries no readiness: the hint does not become prepared.
  // Lazy: with the capture armed and no hint, the quote first runs the capture at the current version
  // (once per step: the hint it leaves is shared by the step's later quotes).
  action quote: bool = all {
    quotes < MAX_QUOTES,
    stepsLeft < STEPS,                 // the lull's first step has run (moves queue behind it)
    val runsCapture = mode == "lazy" and armed and not(hintPresent)
    val present = hintPresent or runsCapture
    val seenVer = if (runsCapture) ver else hintVer
    val prepared = present and (mode == "norecheck" or seenVer == ver)
    all {
      quotes' = quotes + 1,
      lastPath' = if (prepared) "prepared" else "exact",
      lastHintVer' = seenVer,
      lastVer' = ver,
      lastFirstAfterStep' = (appendsSinceStep == 0 and not(stepWaited)),
      ver' = if (stepsLeft > 0) ver + 1 else ver,
      hintVer' = if (stepsLeft > 0 or not(prepared)) seenVer else ver,
      appendsSinceStep' = appendsSinceStep + 1,
      hintPresent' = present,
      armed' = armed,
      captureUnused' = false,
      mode' = mode, stepsLeft' = stepsLeft, stepWaited' = stepWaited, idleCaptures' = idleCaptures,
      rolloverMetCapture' = rolloverMetCapture,
    },
  }

  // A rollover (this room's seal, or a co-located creator's window) while the end of the step that just ran
  // is still running (no move admitted since). A continued step's in-slot capture (fix, norecheck) runs
  // there as background-lane work. The last step's capture is not modelled here (unchanged by row 130);
  // lazy only armed.
  action rolloverDuringStepEnd: bool = all {
    stepsLeft < STEPS, appendsSinceStep == 0, not(rolloverMetCapture),
    rolloverMetCapture' = ((mode == "fix" or mode == "norecheck") and captureUnused and stepsLeft > 0),
    mode' = mode, stepsLeft' = stepsLeft, ver' = ver, hintPresent' = hintPresent, hintVer' = hintVer,
    appendsSinceStep' = appendsSinceStep, stepWaited' = stepWaited, quotes' = quotes,
    armed' = armed, captureUnused' = captureUnused, idleCaptures' = idleCaptures,
    lastPath' = lastPath, lastHintVer' = lastHintVer, lastVer' = lastVer, lastFirstAfterStep' = lastFirstAfterStep,
  }

  // The run's end: the lull is done and the quote bound reached (keeps the bounded model deadlock free).
  action finished: bool = all {
    stepsLeft == 0, quotes >= MAX_QUOTES,
    mode' = mode, stepsLeft' = stepsLeft, ver' = ver, hintPresent' = hintPresent, hintVer' = hintVer,
    appendsSinceStep' = appendsSinceStep, stepWaited' = stepWaited, quotes' = quotes,
    armed' = armed, captureUnused' = captureUnused, idleCaptures' = idleCaptures,
    rolloverMetCapture' = rolloverMetCapture,
    lastPath' = lastPath, lastHintVer' = lastHintVer, lastVer' = lastVer, lastFirstAfterStep' = lastFirstAfterStep,
  }

  action step = any {
    nondet waiting = Set(true, false).oneOf()
    runStep(waiting),
    quote,
    rolloverDuringStepEnd,
    finished,
  }

  val noStaleSizing = lastPath == "prepared" implies lastHintVer == lastVer
  val preparedAfterStep = (lastPath != "none" and lastFirstAfterStep) implies lastPath == "prepared"
  val noIdleCapture = idleCaptures == 0
  val safety = noStaleSizing
  val design = noStaleSizing and preparedAfterStep
  val rolloverNeverMeetsStepCapture = not(rolloverMetCapture)
  val lazyDesign = design and noIdleCapture and rolloverNeverMeetsStepCapture

  // Witnesses (violated = reachable).
  val neverPrepared = lastPath != "prepared"
  val neverExactAfterAppend = not(lastPath == "exact" and not(lastFirstAfterStep))
  val lullNeverDone = stepsLeft > 0

  // Runs.
  run fixPreparedAfterStepTest =
    init.then(runStep(false)).then(quote)
      .then(all { assert(lastPath == "prepared"), assert(design), step })
  run fixAppendMidDrainTakesExactTest =
    init.then(runStep(false)).then(quote).then(quote)
      .then(all { assert(lastPath == "exact"), assert(design), step })
  run fixWaitingCloseSkipsCaptureTest =
    init.then(runStep(true)).then(quote)
      .then(all { assert(lastPath == "exact"), assert(design), step })
  run preFixExactAfterStepTest =
    initPreFix.then(runStep(false)).then(quote)
      .then(all { assert(lastPath == "exact"), assert(not(preparedAfterStep)), assert(safety), step })
  run lazyFirstQuoteCapturesTest =
    initLazy.then(runStep(false)).then(all { assert(not(hintPresent)), assert(armed), quote })
      .then(all { assert(lastPath == "prepared"), assert(lazyDesign), step })
  run lazyIdleStepCapturesNothingTest =
    initLazy.then(runStep(false)).then(runStep(false))
      .then(all { assert(idleCaptures == 0), assert(lazyDesign), step })
  run fixIdleStepCapturesTest =
    init.then(runStep(false)).then(runStep(false))
      .then(all { assert(idleCaptures == 1), assert(not(noIdleCapture)), assert(design), step })
  run lazyWaitingCloseSkipsCaptureTest =
    initLazy.then(runStep(true)).then(quote)
      .then(all { assert(lastPath == "exact"), assert(lazyDesign), step })
  run fixRolloverMeetsStepCaptureTest =
    init.then(runStep(false)).then(rolloverDuringStepEnd)
      .then(all { assert(rolloverMetCapture), assert(not(rolloverNeverMeetsStepCapture)), assert(design), step })
  run lazyRolloverNeverMeetsCaptureTest =
    initLazy.then(runStep(false)).then(rolloverDuringStepEnd)
      .then(all { assert(not(rolloverMetCapture)), assert(lazyDesign), step })
  run noRecheckStaleTest =
    initNoRecheck.then(runStep(false)).then(quote).then(quote)
      .then(all { assert(lastPath == "prepared"), assert(not(noStaleSizing)), step })
}
