module successorServingTailHold {
  // Lag loop T3, "option A" (tests/track-x-play-through-rollover-red.test.ts, decision rows 51, 60 and 61).
  //
  // The creator's rollover: seal, then adoptCreatorSuccessor. Adoption stages the successor, publishes it
  // (publishStaged: the generation is Adopted, durable forward state), activates the successor plane, and
  // then runs the TAIL on that plane: publishAccepted and the settlement drain (whose fence quotes a complete
  // census of the plane), then ordinary readiness, then the predecessor close's stop (it releases that
  // close's custody of its sources). Today the successor material is served, and the offer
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
  //   "releaseAtReadiness"  option A with the hold released when readiness completes, before the
  //                  predecessor's stop (the first cut, 60b824f65): rows are admitted while the predecessor
  //                  close still holds its sources, which no row ever met before row 117.
  //   "pendingHold"  serve at activation, but hold arrivals as the plane's pending ingress while
  //                  drainingPendingIngress is set. prospectiveCreatorRuntimeCensusOverhead refuses a creator
  //                  local append while drainingPendingIngress is set, so the creator's own moves fail.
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
  //                            never carried past the predecessor's stop.
  //   noAdmissionInTail        no received row is admitted to the successor plane while any tail step runs,
  //                            the predecessor's stop included: as before row 117, the first received row
  //                            meets a successor whose predecessor close has stopped. Fails on
  //                            "releaseAtReadiness" (its rows met a predecessor close still holding its
  //                            sources: journal carriers past the close's cap, app-observation-carrier-cap).
  //   noRollback               once activated, the creator never returns to the predecessor (G15, G17).
  //   servingOpenWhileTailRuns (latency) while the tail runs, the successor is served. Fails on "today".
  //   noAnswerFromReplaced     a material request the seal's serving held before activation is never answered
  //                            by that serving once activation replaced it (row 117: the activated serving's
  //                            export ends the replaced serving's held responses). Fails on "answerReplaced".
  //   noRequestLost            every material request is held, waiting for the Writer's retry (row 72), served,
  //                            or returned to the Writer when the room stops (G23).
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
  // "tail" (publishAccepted and the drain's fence), "readiness", "predStop" (the predecessor close's stop),
  // "done", "failed" (terminal tail failure, the predecessor's stop included, before the reopen), "closed".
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
  var admittedInTail: bool

  pure def tailRunning(p: str): bool = p == "active" or p == "tail" or p == "readiness" or p == "predStop"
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
  val servingOpenWhileTailRuns = (phase == "tail" or phase == "readiness" or phase == "predStop") implies served
  val noAnswerFromReplaced = not(answeredFromReplaced)
  val noRequestLost = requests == heldRequests + retryingRequests + servedRequests + returnedRequests
  val noAdmissionInTail = not(admittedInTail)
  val safety = fenceCensusUnperturbed and creatorOwnMovesAccepted and noLoss and order and poolBounded and holdScope and
    noRollback and servedIsAdopted and noAnswerFromReplaced and noRequestLost and noAdmissionInTail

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

  action init = all {
    phase' = "sealed", served' = false, hold' = false, drainFlag' = false, activatedOnce' = false,
    fenceDone' = false, fencePerturbed' = false, localRefused' = false, localDuringTail' = false,
    writerInstalled' = false, sent' = 0, pool' = List(), pendingOnPlane' = List(), admitted' = List(), returned' = 0,
    failures' = 0, resumed' = false, admittedInTail' = false,
    requests' = 0, heldRequests' = 0, retryingRequests' = 0, servedRequests' = 0, returnedRequests' = 0,
    answeredFromReplaced' = false,
  }

  action keepRequests = all {
    requests' = requests, heldRequests' = heldRequests, retryingRequests' = retryingRequests,
    servedRequests' = servedRequests, returnedRequests' = returnedRequests, answeredFromReplaced' = answeredFromReplaced,
  }

  action keepRows = all { sent' = sent, pool' = pool, pendingOnPlane' = pendingOnPlane, admitted' = admitted, returned' = returned }
  action keepFlags = all {
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, admittedInTail' = admittedInTail,
  }

  // publishStaged: the successor generation is Adopted (durable).
  action publishStaged = all {
    phase == "sealed", phase' = "staged",
    served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows, keepFlags,
    keepRequests,
  }

  // Activation (with the projection). Option A takes the hold and opens serving in the same step: no
  // arrival can reach the activated plane between them.
  action activate(mode: str): bool = all {
    phase == "staged", phase' = "active", activatedOnce' = true,
    served' = (mode != "today"),
    hold' = (mode == "fix" or mode == "answerReplaced" or mode == "releaseAtReadiness" or mode == "pendingHold"),
    drainFlag' = (mode == "pendingHold"),
    keepRows, keepFlags,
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

  // The drain's fence quotes its complete census of the plane.
  action fence = all {
    phase == "tail", phase' = "readiness", fenceDone' = true,
    served' = served, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, admittedInTail' = admittedInTail,
    // Today: readiness takes its own hold (holdV3IngressForReadiness) as it starts.
    hold' = (hold or not(served)),
    keepRequests,
  }

  // Readiness completes; the predecessor close's stop starts. Option A keeps its hold; today's readiness
  // hold, and the "releaseAtReadiness" cut's adoption hold, end here.
  action readinessDone(mode: str): bool = all {
    phase == "readiness", phase' = "predStop", served' = served,
    hold' = (hold and (mode == "fix" or mode == "answerReplaced" or mode == "pendingHold")), drainFlag' = drainFlag,
    activatedOnce' = activatedOnce, keepRows, keepFlags,
    keepRequests,
  }

  // The predecessor close has stopped: the adoption is complete. The hold is released, and serving opens
  // if it was not open (today).
  action predecessorStopped = all {
    phase == "predStop", phase' = "done", served' = true, hold' = false, drainFlag' = false,
    activatedOnce' = activatedOnce, keepRows, keepFlags,
    // The adoption settles: the requests still held are released and answered by the serving that holds them,
    // now adopted (today; under option A none is held by then).
    requests' = requests, retryingRequests' = retryingRequests, returnedRequests' = returnedRequests,
    heldRequests' = 0, servedRequests' = servedRequests + heldRequests, answeredFromReplaced' = answeredFromReplaced,
  }

  // A tail step fails: the room's terminal failure. The plane and its hold go; waiting rows go back to the
  // member as undelivered moves (it offers them again after the creator is back). A failed predecessor stop
  // is terminal too: the hold stays until the failed room's plane is deactivated (its shutdown or close),
  // which returns the waiting rows the same way.
  action tailFail = all {
    tailRunning(phase), failures < MAXFAIL,
    phase' = "failed", failures' = failures + 1, resumed' = resumed,
    served' = served, hold' = false, drainFlag' = false, activatedOnce' = activatedOnce,
    sent' = sent, admitted' = admitted, pool' = List(), pendingOnPlane' = List(),
    returned' = returned + length(pool) + length(pendingOnPlane),
    fenceDone' = false, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, admittedInTail' = admittedInTail,
    // Serving closes with the terminal failure: a held request ends and the Writer's install retries it
    // against the reopened room (row 72).
    requests' = requests, heldRequests' = 0, retryingRequests' = retryingRequests + heldRequests,
    servedRequests' = servedRequests, returnedRequests' = returnedRequests, answeredFromReplaced' = answeredFromReplaced,
  }
  // The room reopens at the Adopted successor (never the predecessor) and runs its startup tail under the
  // same hold.
  action reopenForward(mode: str): bool = all {
    phase == "failed", phase' = "active", resumed' = true,
    served' = served, hold' = (mode == "fix" or mode == "releaseAtReadiness" or mode == "pendingHold"),
    drainFlag' = (mode == "pendingHold"),
    activatedOnce' = activatedOnce, keepRows,
    fenceDone' = false, fencePerturbed' = fencePerturbed, localRefused' = localRefused, localDuringTail' = localDuringTail,
    writerInstalled' = writerInstalled, failures' = failures, keepRequests, admittedInTail' = admittedInTail,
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
    failures' = failures, resumed' = resumed, keepRequests, admittedInTail' = admittedInTail,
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
        fencePerturbed' = (fencePerturbed or not(fenceDone)), admittedInTail' = admittedInTail,
      } else if (hold) all {
        length(pool) < CAP, pool' = pool.append(row), pendingOnPlane' = pendingOnPlane, admitted' = admitted,
        fencePerturbed' = fencePerturbed, admittedInTail' = admittedInTail,
      } else all {
        // Rows that waited go first (FIFO): a new row is admitted only when nothing waits.
        length(pool) == 0, length(pendingOnPlane) == 0,
        admitted' = admitted.append(row), pool' = pool, pendingOnPlane' = pendingOnPlane,
        fencePerturbed' = (fencePerturbed or (tailRunning(phase) and not(fenceDone))),
        admittedInTail' = (admittedInTail or tailRunning(phase)),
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
    writerInstalled' = writerInstalled, failures' = failures, resumed' = resumed, keepRequests,
    admittedInTail' = (admittedInTail or tailRunning(phase)),
  }

  // The creator's own move while the tail runs: a local append on the activated plane.
  action creatorLocalMove = all {
    tailRunning(phase),
    localRefused' = (localRefused or drainFlag), localDuringTail' = true,
    phase' = phase, served' = served, hold' = hold, drainFlag' = drainFlag, activatedOnce' = activatedOnce, keepRows,
    fenceDone' = fenceDone, fencePerturbed' = fencePerturbed, writerInstalled' = writerInstalled,
    failures' = failures, resumed' = resumed, keepRequests, admittedInTail' = admittedInTail,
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
    publishStaged, activate(mode), tailStart, fence, readinessDone(mode), predecessorStopped, tailFail,
    reopenForward(mode), stop,
    writerInstall, writerSend(mode), drainWaiting, creatorLocalMove, writerRequest, writerRetry, finished,
  }
  action step = stepWith("fix")
  action stepToday = stepWith("today")
  action stepNoHold = stepWith("noHold")
  action stepPendingHold = stepWith("pendingHold")
  action stepAnswerReplaced = stepWith("answerReplaced")
  action stepReleaseAtReadiness = stepWith("releaseAtReadiness")

  // Deterministic runs.
  run fixServesDuringTailTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(creatorLocalMove).then(fence).then(writerSend("fix")).then(readinessDone("fix")).then(predecessorStopped)
      .then(drainWaiting).then(drainWaiting)
      .expect(safety and admitted == [1, 2] and phase == "done")
  run todayServesAfterTailTest =
    init.then(publishStaged).then(activate("today")).then(tailStart).then(fence).then(readinessDone("today"))
      .then(predecessorStopped).then(writerInstall)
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
      .then(tailFail).then(reopenForward("fix")).then(tailStart).then(writerSend("fix")).then(fence)
      .then(readinessDone("fix")).then(predecessorStopped).then(drainWaiting)
      .expect(safety and phase == "done" and resumed and returned == 1 and admitted == [2])
  run heldRequestEndedAndRetriedTest =
    init.then(writerRequest).then(publishStaged).then(activate("fix")).then(tailStart).then(writerRetry)
      .expect(safety and servedRequests == 1 and heldRequests == 0 and retryingRequests == 0 and phase == "tail")
  run answerReplacedViolatesTest =
    init.then(writerRequest).then(publishStaged).then(activate("answerReplaced"))
      .expect(not(noAnswerFromReplaced))
  run todayHeldRequestServedAtSettleTest =
    init.then(writerRequest).then(publishStaged).then(activate("today")).then(tailStart).then(fence).then(readinessDone("today"))
      .then(predecessorStopped).expect(safety and servedRequests == 1)
  run failedTailRetriesHeldRequestTest =
    init.then(writerRequest).then(publishStaged).then(activate("fix")).then(tailStart).then(tailFail)
      .then(reopenForward("fix")).then(writerRetry)
      .expect(safety and servedRequests == 1 and resumed)
  run releaseAtReadinessAdmitsBeforeStopTest =
    init.then(publishStaged).then(activate("releaseAtReadiness")).then(writerInstall).then(tailStart)
      .then(writerSend("releaseAtReadiness")).then(fence).then(readinessDone("releaseAtReadiness")).then(drainWaiting)
      .expect(not(noAdmissionInTail) and phase == "predStop")
  run failedPredecessorStopReturnsPooledRowsTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(fence).then(readinessDone("fix")).then(tailFail)
      .expect(safety and returned == 1 and not(hold) and admitted == [])
  run stopReturnsPooledRowsTest =
    init.then(publishStaged).then(activate("fix")).then(writerInstall).then(tailStart).then(writerSend("fix"))
      .then(stop).expect(safety and returned == 1 and not(hold))
}
