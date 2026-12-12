module successorServingTailHold {
  // Lag loop T3, "option A" (tests/track-x-play-through-rollover-red.test.ts, decision rows 51, 60 and 61).
  //
  // The creator's rollover: seal, then adoptCreatorSuccessor. Adoption stages the successor, publishes it
  // (publishStaged: the generation is Adopted, durable forward state), activates the successor plane, and
  // then runs the TAIL on that plane: publishAccepted and the settlement drain (whose fence quotes a complete
  // census of the plane), then ordinary readiness. Today the successor material is served, and the offer
  // published, only after the tail (row 61). A member cannot install the successor before that, so the
  // creator's whole tail (1.7-3.3 s at 4x) is offer lateness, and the member's moves made in it are displaced.
  //
  // Option A: serve and announce at activation. The successor plane takes a readiness-style ingress hold
  // (row 51: arrivals wait outside the plane's FIFO and outside its pending ingress, charged to the bounded
  // input pool) atomically at activation, keeps it through the tail, and releases it on every path. The
  // member installs while the creator's tail runs; its rows wait in the pool and are admitted in order,
  // through full admission, after the release.
  //
  // Modes (stepWith):
  //   "today"        serving opens after the tail; a hold covers readiness only (holdV3IngressForReadiness).
  //   "fix"          option A.
  //   "noHold"       serve at activation without the hold (the naive change).
  //   "answerReplaced"  option A, but activation lets the material requests the seal's serving held be
  //                  answered by that replaced serving instead of ending them.
  //   "pendingHold"  serve at activation, but hold arrivals as the plane's pending ingress while
  //                  drainingPendingIngress is set. prospectiveCreatorRuntimeCensusOverhead refuses a creator
  //                  local append while drainingPendingIngress is set, so the creator's own moves fail.
  //   "releaseAtFence"  option A, but the hold ends at the drain's fence instead of when readiness ends (mutant:
  //                  rows are admitted while readiness runs; every invariant above noAdmissionBeforeReady holds).
  //   "custodyAtStop"   option A, but the predecessor close keeps its source custody until its stop (mutant: the
  //                  world the orphan T3 follow-up assumed; the code rules it out, see predCustody).
  //
  // Invariants:
  //   fenceCensusUnperturbed   no received row is admitted to, or retained as pending ingress on, the
  //                            successor plane before the fence has quoted its census (the fence's census is
  //                            the one the seal-to-adoption custody priced; G11, G22).
  //   creatorOwnMovesAccepted  a creator local append during the tail is never refused (G2, G3, G28).
  //   noLoss                   every row the member sent is admitted, waiting in the pool or as pending
  //                            ingress, or returned to the member when the room stops (G23).
  //   order                    rows are admitted in the order they were sent (G23, FIFO).
  //   poolBounded              the input pool never exceeds its bound (G21).
  //   holdScope                the hold exists only while the tail runs: released on success, on stop and
  //                            never carried past readiness.
  //   noRollback               once activated, the creator never returns to the predecessor (G15, G17).
  //   servingOpenWhileTailRuns (latency) while the tail runs, the successor is served. Fails on "today".
  //   noAnswerFromReplaced     a material request the seal's serving held before activation is never answered
  //                            by that serving once activation replaced it (row 117: the activated serving's
  //                            export ends the replaced serving's held responses). Fails on "answerReplaced".
  //   noRequestLost            every material request is held, waiting for the Writer's retry (row 72), served,
  //                            or returned to the Writer when the room stops (G23).
  //   noAdmissionBeforeReady   no received row is admitted while the tail runs, before readiness ends (active,
  //                            tail, readiness: the fence census and the row 51 readiness reservations). holdScope
  //                            is only the converse; without this, a hold released at the fence passed safety.
  //                            Fails on "releaseAtFence".
  //   noAdmissionUnderPredecessorCustody  no received row is admitted while the predecessor close still holds its
  //                            source custody. Fails on "custodyAtStop".
  //
  // The predecessor close (t3-release-order analysis, c7 f3cd7a25c; guard test
  // packages/node/tests/t3-predecessor-custody-before-admission.test.ts): activateCreatorSuccessorLive joins the
  // predecessor close's source custody (releaseCreatorCloseHeaderCustody) before it activates the successor plane
  // and takes the hold, and terminalizes the predecessor close (releaseDependencies, lifecycle
  // "successor-adopted") before it returns; the predecessor plane is deactivated before the hold is released.
  // predCustody is therefore released in the activate step. performCreatorSuccessorAdoption releases the hold when
  // readiness ends and only then runs predecessorClose.stop() (predecessorStop below): admitting a held row between
  // the release and that stop is allowed (row 117), and is not part of the forbidden window.
  //
  // A failed tail resumes forward (G15, G17). Today a tail failure is the room's terminal failure
  // (performCreatorSuccessorAdoption: terminalFailure, shutdown): the hold is released with the plane and
  // waiting rows go back to the member as undelivered moves. The Adopted generation (publishStaged, then the
  // room head commit, both before activation and so before serving opens) is durable, so the reopened room
  // starts at that successor and runs its startup tail (startup publishAccepted, drain and readiness) under
  // the same hold. The member installed exactly that successor: it never meets a creator back at the
  // predecessor or at a different successor.

  pure val MAXROWS = 3
  pure val CAP = 2
  pure val MAXFAIL = 1
  pure val MAXREQ = 2

  // Creator phases: "sealed", "staged" (publishStaged: Adopted), "active" (successor plane activated),
  // "tail" (publishAccepted and the drain's fence), "readiness", "done", "failed" (terminal tail failure,
  // before the reopen), "closed".
  var phase: str
  var served: bool
  var hold: bool
  var drainFlag: bool
  var activatedOnce: bool
  var fenceDone: bool
  var fencePerturbed: bool
  var localRefused: bool
  var localDuringTail: bool
  var writerInstalled: bool
  var sent: int
  var pool: List[int]
  var pendingOnPlane: List[int]
  var admitted: List[int]
  var returned: int
  var failures: int
  var resumed: bool
  // Material requests (row 61, row 72, row 117): held by the seal's serving before the successor is served,
  // ended and waiting for the Writer's install to retry, served, or returned when the room stops.
  var requests: int
  var heldRequests: int
  var retryingRequests: int
  var servedRequests: int
  var returnedRequests: int
  var answeredFromReplaced: bool
  // The predecessor close: its source custody, whether its stop has run, and ghost flags for admissions.
  var predCustody: bool
  var predStopped: bool
  var admittedBeforeReady: bool
  var admittedUnderCustody: bool

  pure def tailRunning(p: str): bool = p == "active" or p == "tail" or p == "readiness"
  pure def increasing(l: List[int]): bool = l.indices().forall(i => i == 0 or l[i - 1] < l[i])

  val fenceCensusUnperturbed = not(fencePerturbed)
  val creatorOwnMovesAccepted = not(localRefused)
  val noLoss = sent == length(admitted) + length(pool) + length(pendingOnPlane) + returned
  val order = increasing(admitted)
  val poolBounded = length(pool) <= CAP
  val holdScope = hold implies tailRunning(phase)
  val noRollback = activatedOnce implies (phase != "sealed" and phase != "staged")
  // What a reopened room serves and runs is the successor the member may already have installed.
  val servedIsAdopted = served implies activatedOnce
  val servingOpenWhileTailRuns = (phase == "tail" or phase == "readiness") implies served
  val noAnswerFromReplaced = not(answeredFromReplaced)
  val noRequestLost = requests == heldRequests + retryingRequests + servedRequests + returnedRequests
  val noAdmissionBeforeReady = not(admittedBeforeReady)
  val noAdmissionUnderPredecessorCustody = not(admittedUnderCustody)
  val safety = fenceCensusUnperturbed and creatorOwnMovesAccepted and noLoss and order and poolBounded and holdScope and
    noRollback and servedIsAdopted and noAnswerFromReplaced and noRequestLost and noAdmissionBeforeReady and
    noAdmissionUnderPredecessorCustody

  // Witnesses (expected violated: each path is reachable).
  val neverAdmittedAfterRelease = not(phase == "done" and length(admitted) >= 1)
  val neverServedDuringTail = not(served and phase == "tail")
  val neverInstalledDuringTail = not(writerInstalled and tailRunning(phase))
  val neverPooled = length(pool) == 0
  val neverResumed = not(resumed)
  val neverLocalDuringTail = not(localDuringTail)
  val neverReturned = returned == 0
  val neverRequestServed = servedRequests == 0
  val neverRequestRetried = retryingRequests == 0
  val neverAdmittedBeforePredecessorStop = not(phase == "done" and not(predStopped) and length(admitted) >= 1)

  action init = all {
    phase' = "sealed", served' = false, hold' = false, drainFlag' = false, activatedOnce' = false,
    fenceDone' = false, fencePerturbed' = false, localRefused' = false, localDuringTail' = false,
    writerInstalled' = false, sent' = 0, pool' = List(), pendingOnPlane' = List(), admitted' = List(), returned' = 0,
    failures' = 0, resumed' = false,
    requests' = 0, heldRequests' = 0, retryingRequests' = 0, servedRequests' = 0, returnedRequests' = 0,
    answeredFromReplaced' = false,
    predCustody' = true, predStopped' = false, admittedBeforeReady' = false, admittedUnderCustody' = false,
  }

  action keepRequests = all {
    requests' = requests, heldRequests' = heldRequests, retryingRequests' = retryingRequests,
    servedRequests' = servedRequests, returnedRequests' = returnedRequests, answeredFromReplaced' = answeredFromReplaced,
  }

  action keepAdmission = all { admittedBeforeReady' = admittedBeforeReady, admittedUnderCustody' = admittedUnderCustody }
  action keepPred = all { predCustody' = predCustody, predStopped' = predStopped, keepAdmission }
  // A received row is admitted in this step.
  action noteAdmission = all {
    predCustody' = predCustody, predStopped' = predStopped,
    admittedBeforeReady' = (admittedBeforeReady or tailRunning(phase)),
    admittedUnderCustody' = (admittedUnderCustody or predCustody),
  }
  action keepRows = all { sent' = sent, pool' = pool, pendingOnPlane' = pendingOnPlane, admitted' = admitted, returned' = returned }
  action keepFlags = all {
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, keepPred,
  }

  // publishStaged: the successor generation is Adopted (durable).
  action publishStaged = all {
    phase == "sealed", phase' = "staged",
    served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows, keepFlags,
    keepRequests,
  }

  // Activation (with the projection). Option A takes the hold and opens serving in the same step: no
  // arrival can reach the activated plane between them. The predecessor close's source custody is joined inside
  // the activation (header custody before the plane activates, terminalizeSource before it returns): released
  // here, except in the "custodyAtStop" mutant, where it lasts until the predecessor's stop.
  action activate(mode: str): bool = all {
    phase == "staged", phase' = "active", activatedOnce' = true,
    served' = (mode != "today"),
    hold' = (mode == "fix" or mode == "answerReplaced" or mode == "pendingHold" or mode == "releaseAtFence" or
      mode == "custodyAtStop"),
    drainFlag' = (mode == "pendingHold"),
    keepRows,
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed,
    predCustody' = (predCustody and mode == "custodyAtStop"), predStopped' = predStopped, keepAdmission,
    // Serving at activation exports the successor again: the replaced (seal's) serving's held responses end,
    // and the Writer's install retries them (row 72). "answerReplaced" answers them from the replaced serving.
    // Today the seal's serving keeps holding them until the adoption settles.
    requests' = requests, returnedRequests' = returnedRequests,
    heldRequests' = if (mode == "today") heldRequests else 0,
    retryingRequests' = if (mode == "today" or mode == "answerReplaced") retryingRequests else retryingRequests + heldRequests,
    servedRequests' = if (mode == "answerReplaced") servedRequests + heldRequests else servedRequests,
    answeredFromReplaced' = (answeredFromReplaced or (mode == "answerReplaced" and heldRequests > 0)),
  }

  // publishAccepted and the settlement drain start on the activated plane.
  action tailStart = all {
    phase == "active", phase' = "tail",
    served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows, keepFlags,
    keepRequests,
  }

  // The drain's fence quotes its complete census of the plane. "releaseAtFence" (mutant) ends the hold here.
  action fenceWith(mode: str): bool = all {
    phase == "tail", phase' = "readiness", fenceDone' = true,
    served' = served, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, keepPred,
    // Today: readiness takes its own hold (holdV3IngressForReadiness) as it starts.
    hold' = if (mode == "releaseAtFence") false else (hold or not(served)),
    keepRequests,
  }
  action fence = fenceWith("fix")

  // Readiness completes; the hold is released and serving opens if it was not open.
  action readinessDone = all {
    phase == "readiness", phase' = "done", served' = true, hold' = false, drainFlag' = false,
    activatedOnce' = activatedOnce, keepRows, keepFlags,
    // The adoption settles: the requests still held are released and answered by the serving that holds them,
    // now adopted (today; under option A none is held by then).
    requests' = requests, retryingRequests' = retryingRequests, returnedRequests' = returnedRequests,
    heldRequests' = 0, servedRequests' = servedRequests + heldRequests, answeredFromReplaced' = answeredFromReplaced,
  }

  // performCreatorSuccessorAdoption runs predecessorClose.stop() after the release: the old epoch's seal actor
  // stops. A held row may be admitted before it (row 117); the predecessor close owns no plane and, outside
  // "custodyAtStop", no source custody by then.
  action predecessorStop = all {
    phase == "done", not(predStopped), predStopped' = true, predCustody' = false, keepAdmission,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, keepRequests,
  }

  // A tail step fails: the room's terminal failure. The plane and its hold go; waiting rows go back to the
  // member as undelivered moves (it offers them again after the creator is back).
  action tailFail = all {
    tailRunning(phase), failures < MAXFAIL,
    phase' = "failed", failures' = failures + 1, resumed' = resumed,
    served' = served, hold' = false, drainFlag' = false, activatedOnce' = activatedOnce,
    sent' = sent, admitted' = admitted, pool' = List(), pendingOnPlane' = List(),
    returned' = returned + length(pool) + length(pendingOnPlane),
    fenceDone' = false, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, keepPred,
    // Serving closes with the terminal failure: a held request ends and the Writer's install retries it
    // against the reopened room (row 72).
    requests' = requests, heldRequests' = 0, retryingRequests' = retryingRequests + heldRequests,
    servedRequests' = servedRequests, returnedRequests' = returnedRequests, answeredFromReplaced' = answeredFromReplaced,
  }
  // The room reopens at the Adopted successor (never the predecessor) and runs its startup tail under the
  // same hold. The reopened process has no predecessor close: no custody, nothing left to stop.
  action reopenForward(mode: str): bool = all {
    phase == "failed", phase' = "active", resumed' = true,
    served' = served,
    hold' = (mode == "fix" or mode == "pendingHold" or mode == "releaseAtFence" or mode == "custodyAtStop"),
    drainFlag' = (mode == "pendingHold"),
    activatedOnce' = activatedOnce, keepRows,
    fenceDone' = false, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, keepRequests,
    predCustody' = false, predStopped' = true, keepAdmission,
  }

  // The room stops at any point after activation: the hold is released and pooled rows go back to the
  // member as undelivered moves (re-offered later), never admitted half-way and never dropped.
  action stop = all {
    tailRunning(phase) or phase == "done", phase' = "closed",
    served' = served, hold' = false, drainFlag' = false, activatedOnce' = activatedOnce,
    sent' = sent, admitted' = admitted, pool' = List(), pendingOnPlane' = List(),
    returned' = returned + length(pool) + length(pendingOnPlane), keepFlags,
    // The room stops: held and retrying requests go back to the Writer (its install ends; it follows the
    // newest offer, row 72).
    requests' = requests, heldRequests' = 0, retryingRequests' = 0, servedRequests' = servedRequests,
    returnedRequests' = returnedRequests + heldRequests + retryingRequests, answeredFromReplaced' = answeredFromReplaced,
  }

  // The member installs the successor once it is served.
  action writerInstall = all {
    served, not(writerInstalled), phase != "closed", phase != "failed", writerInstalled' = true,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    failures' = failures, resumed' = resumed, keepRequests, keepPred,
  }

  // A member row reaches the creator's successor plane. Under the hold it waits in the input pool (a full
  // pool is backpressure: the row stays with the member), or, in "pendingHold", as pending ingress. Without
  // the hold it is admitted; before the fence that perturbs the fence's census.
  action writerSend(mode: str): bool =
    val row = sent + 1
    all {
      writerInstalled, sent < MAXROWS, phase != "closed", phase != "failed",
      if (hold and mode == "pendingHold") all {
        pendingOnPlane' = pendingOnPlane.append(row), pool' = pool, admitted' = admitted,
        fencePerturbed' = (fencePerturbed or not(fenceDone)), keepPred,
      } else if (hold) all {
        length(pool) < CAP, pool' = pool.append(row), pendingOnPlane' = pendingOnPlane, admitted' = admitted,
        fencePerturbed' = fencePerturbed, keepPred,
      } else all {
        // Rows that waited go first (FIFO): a new row is admitted only when nothing waits.
        length(pool) == 0, length(pendingOnPlane) == 0,
        admitted' = admitted.append(row), pool' = pool, pendingOnPlane' = pendingOnPlane,
        fencePerturbed' = (fencePerturbed or (tailRunning(phase) and not(fenceDone))), noteAdmission,
      },
      sent' = row, returned' = returned,
      phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce,
      fenceDone' = fenceDone, localRefused' = localRefused, localDuringTail' = localDuringTail,
      writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, keepRequests,
    }

  // After the release, waiting rows are admitted one per step, in order, through full admission.
  action drainWaiting = all {
    not(hold), phase != "closed", phase != "failed", length(pool) > 0 or length(pendingOnPlane) > 0,
    if (length(pendingOnPlane) > 0) all {
      admitted' = admitted.append(head(pendingOnPlane)), pendingOnPlane' = tail(pendingOnPlane), pool' = pool,
    } else all {
      admitted' = admitted.append(head(pool)), pool' = tail(pool), pendingOnPlane' = pendingOnPlane,
    },
    sent' = sent, returned' = returned,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce,
    fenceDone' = fenceDone, fencePerturbed' = (fencePerturbed or (tailRunning(phase) and not(fenceDone))),
    localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, keepRequests, noteAdmission,
  }

  // The creator's own move while the tail runs: a local append on the activated plane.
  action creatorLocalMove = all {
    tailRunning(phase),
    localRefused' = (localRefused or drainFlag), localDuringTail' = true,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, writerInstalled' = writerInstalled,
    failures' = failures, resumed' = resumed, keepRequests, keepPred,
  }

  // A Writer that has the offer asks the creator for the successor material before the successor is served:
  // the seal's serving holds the request (row 61).
  action writerRequest = all {
    not(served), requests < MAXREQ, phase != "closed", phase != "failed",
    requests' = requests + 1, heldRequests' = heldRequests + 1, retryingRequests' = retryingRequests,
    servedRequests' = servedRequests, returnedRequests' = returnedRequests, answeredFromReplaced' = answeredFromReplaced,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    keepFlags,
  }

  // The Writer's install retries an ended request (row 72); the current serving answers it.
  action writerRetry = all {
    served, retryingRequests > 0, phase != "closed", phase != "failed",
    requests' = requests, heldRequests' = heldRequests, retryingRequests' = retryingRequests - 1,
    servedRequests' = servedRequests + 1, returnedRequests' = returnedRequests, answeredFromReplaced' = answeredFromReplaced,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    keepFlags,
  }

  action finished = all {
    phase == "closed" or (phase == "done" and length(pool) == 0 and length(pendingOnPlane) == 0 and sent == MAXROWS),
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows, keepFlags,
    keepRequests,
  }

  action stepWith(mode: str): bool = any {
    publishStaged, activate(mode), tailStart, fenceWith(mode), readinessDone, predecessorStop, tailFail,
    reopenForward(mode), stop, writerInstall, writerSend(mode), drainWaiting, creatorLocalMove, writerRequest, writerRetry,
    finished,
  }
  action step = stepWith("fix")
  action stepToday = stepWith("today")
  action stepNoHold = stepWith("noHold")
  action stepPendingHold = stepWith("pendingHold")
  action stepAnswerReplaced = stepWith("answerReplaced")
  action stepReleaseAtFence = stepWith("releaseAtFence")
  action stepCustodyAtStop = stepWith("custodyAtStop")

  // Deterministic runs.
  run fixServesDuringTailTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(creatorLocalMove).then(fence).then(writerSend("fix")).then(readinessDone).then(drainWaiting).then(drainWaiting)
      .expect(safety and admitted == [1, 2] and phase == "done")
  run todayServesAfterTailTest =
    init.then(publishStaged).then(activate("today")).then(tailStart).then(fence).then(readinessDone).then(writerInstall)
      .then(writerSend("today")).expect(safety and admitted == [1])
  run todayLateServingViolatesLatencyTest =
    init.then(publishStaged).then(activate("today")).then(tailStart).expect(not(servingOpenWhileTailRuns))
  run noHoldPerturbsFenceTest =
    init.then(publishStaged).then(activate("noHold")).then(writerInstall).then(tailStart).then(writerSend("noHold"))
      .expect(not(fenceCensusUnperturbed))
  run pendingHoldRefusesCreatorMoveTest =
    init.then(publishStaged).then(activate("pendingHold")).then(tailStart).then(creatorLocalMove)
      .expect(not(creatorOwnMovesAccepted))
  run failedTailResumesForwardTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(tailFail).then(reopenForward("fix")).then(tailStart).then(writerSend("fix")).then(fence).then(readinessDone)
      .then(drainWaiting)
      .expect(safety and phase == "done" and resumed and returned == 1 and admitted == [2])
  run heldRequestEndedAndRetriedTest =
    init.then(writerRequest).then(publishStaged).then(activate("fix")).then(tailStart).then(writerRetry)
      .expect(safety and servedRequests == 1 and heldRequests == 0 and retryingRequests == 0 and phase == "tail")
  run answerReplacedViolatesTest =
    init.then(writerRequest).then(publishStaged).then(activate("answerReplaced"))
      .expect(not(noAnswerFromReplaced))
  run todayHeldRequestServedAtSettleTest =
    init.then(writerRequest).then(publishStaged).then(activate("today")).then(tailStart).then(fence).then(readinessDone)
      .expect(safety and servedRequests == 1)
  run failedTailRetriesHeldRequestTest =
    init.then(writerRequest).then(publishStaged).then(activate("fix")).then(tailStart).then(tailFail)
      .then(reopenForward("fix")).then(writerRetry)
      .expect(safety and servedRequests == 1 and resumed)
  run stopReturnsPooledRowsTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(stop).expect(safety and returned == 1 and not(hold))
  // Row 117: a held row admitted after the release, before the predecessor close's stop, is safe.
  run admitBeforePredecessorStopTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(fence).then(readinessDone).then(drainWaiting).then(predecessorStop)
      .expect(safety and admitted == [1] and predStopped and not(predCustody))
  // The gap this closes: a hold ended at the fence admits while readiness runs, and every other invariant holds.
  run releaseAtFenceViolatesTest =
    init.then(publishStaged).then(activate("releaseAtFence")).then(writerInstall).then(tailStart)
      .then(writerSend("releaseAtFence")).then(fenceWith("releaseAtFence")).then(drainWaiting)
      .expect(not(noAdmissionBeforeReady) and fenceCensusUnperturbed and noLoss and order and holdScope and
        phase == "readiness")
  // The world the orphan T3 follow-up assumed: custody until the stop makes row 117's release order unsafe.
  run custodyAtStopViolatesTest =
    init.then(publishStaged).then(activate("custodyAtStop")).then(writerInstall).then(tailStart)
      .then(writerSend("custodyAtStop")).then(fence).then(readinessDone).then(drainWaiting)
      .expect(not(noAdmissionUnderPredecessorCustody) and noAdmissionBeforeReady)
}
