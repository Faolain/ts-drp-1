module creatorLullPerPass {
  // Decision row 118: the creator's scheduled recovery-pool lull (creator-close.ts
  // maintainRecoveryPool) runs each bounded step (the ledger decision, then each maintenance
  // pass) in a readiness boundary of its own (v3-live.ts runCreatorOrdinaryReadinessMaintenance),
  // instead of one boundary for the whole lull.
  //
  // A boundary is deferrable: it enters only with no pending ingress (its availability check).
  // While a step runs, an arriving move queues FIFO behind it (enqueueV3Ingress; the received-
  // append consumer refuses while the step's maintenance job is held, and the move is retained as
  // pending ingress). Between two steps the job and the boundary are released, so the queued moves
  // are admitted, each with its provenance rechecked (G23), before the next step's boundary enters.
  // Each step seals its own census (a fresh close hold) and carries nothing but immutable syntax
  // and signed facts across a boundary (G10, G11).
  //
  // A seal (the next close) waiting behind the lull stops it at a step boundary only where that
  // close is clean (Track 50): the session's lull barrier keeps the close out between steps, so a
  // close never turns the pool over inline. The ledger decision alone gives no headroom; a pass does.
  //
  // Properties:
  //   boundedArrivalWait - an arrival is admitted before the next step boundary enters: no step
  //                        starts while a move that arrived before it is still queued.
  //   censusFixedInPass  - nothing is admitted while a step runs (its census is the one it sealed),
  //                        and the census in use was sealed at this step's own boundary.
  //   ingressG23         - every arrival is queued, admitted or refused (nothing dropped); admitted
  //                        moves are in arrival order; each was rechecked at admission, and only a
  //                        valid one is admitted.
  //   noInlineTurnover   - no close turns the pool over inline (Track 50).
  //   noUntypedRefusal   - no admission is refused with the close's untyped carrier-cap codec failure.
  //
  // The live journal between two steps (row 118, amended 2026-12-02): a pass can drain the journal
  // and still owe a fresh pass ("fresh-summary-required"). The drain is then held: complete but
  // unacknowledged, and every journal read also carries drainSource, the store's reconstruction of
  // the pre-drain journal from the read's own control, image and rows. The store admits an ordinary
  // append on a held drain (it fences only an incomplete one), and the next pass acknowledges it. A
  // held drain can be wide: its read, drainSource included, encodes past the close's per-carrier cap
  // (786,432 bytes) although each of its components fits. Row 118 releases the boundary after such a
  // pass, so the moves queued behind it are admitted against the held drain. Their acquisition
  // compares its journal membership readback. By components (closedJournalNativeObservationEqual)
  // that always completes; by one whole encode of the read (closedRetirementEqual) a wide read fails
  // untyped, and the move stays retained (pending ingress).
  //
  // Variants:
  //   initWholeLull        - the pre-fix lull: every step runs inside one boundary, so moves queued
  //                          during a pass wait for the whole lull (violates boundedArrivalWait).
  //   initCarryCensus      - mutant: a later step reuses the census sealed at the lull's first
  //                          boundary (violates censusFixedInPass).
  //   initAdmitMidPass     - mutant: an arrival is admitted while a step runs (violates
  //                          censusFixedInPass).
  //   initCloseBetweenSteps - mutant: the close may enter between two steps although the pool is
  //                          not clean (violates noInlineTurnover).
  //   initWholeEncode      - cand/int7-c5c: the membership readback compares one whole encode of the
  //                          read, so an admission against a wide held drain fails untyped (violates
  //                          noUntypedRefusal).
  //   initWholeLullWholeEncode - cand/int7-c5b: the whole encode under the one-boundary lull. No
  //                          admission meets a held drain, so noUntypedRefusal holds. (A seal's
  //                          pre-emption at a step boundary is modelled as leaving no drain held.)
  pure val STEPS = 4        // the ledger decision, then three passes
  pure val MAX_ARRIVALS = 3
  pure val MAX_CLOSES = 2

  type Mutants = { whole: bool, carryCensus: bool, admitMidPass: bool, closeBetweenSteps: bool, wholeEncode: bool }
  pure val SOUND: Mutants = { whole: false, carryCensus: false, admitMidPass: false, closeBetweenSteps: false, wholeEncode: false }

  var m: Mutants
  var lullActive: bool
  var stepsLeft: int          // steps of the current lull still to run
  var inStep: bool            // a step's boundary is held (a step runs)
  var stepStarts: int         // step boundaries entered so far (all lulls)
  var censusAt: int           // the step boundary at which the census in use was sealed
  var censusSize: int         // admitted moves when that census was sealed
  var queue: List[int]        // arrivals not yet admitted, FIFO
  var arrivedAt: int -> int   // arrival -> stepStarts at its arrival
  var valid: int -> bool      // arrival -> its provenance passes the admission recheck
  var admitted: List[int]
  var refused: Set[int]
  var rechecked: Set[int]
  var nextId: int
  var clean: bool             // a close now would need no turnover
  var sealWaiting: bool
  var closes: int
  var inlineTurnovers: int
  var midLullAdmissions: int  // moves admitted between two steps of a lull
  var passPreemptions: int    // lulls stopped by a waiting seal at a boundary after a pass
  var drainHeld: bool         // the live journal holds a complete, unacknowledged drain
  var drainWide: bool         // that drain's whole read encodes past the close's per-carrier cap
  var untypedRefusals: int    // admissions refused with the codec's untyped carrier-cap failure
  var wideDrainAdmissions: int // moves admitted (or refused at recheck) against a wide held drain

  action initWith(mu: Mutants): bool = all {
    m' = mu,
    // The adoption has just scheduled a lull; the pool is not yet clean for the next close.
    lullActive' = true,
    stepsLeft' = STEPS,
    inStep' = false,
    stepStarts' = 0,
    censusAt' = 0,
    censusSize' = 0,
    queue' = List(),
    arrivedAt' = Map(),
    valid' = Map(),
    admitted' = List(),
    refused' = Set(),
    rechecked' = Set(),
    nextId' = 0,
    clean' = false,
    sealWaiting' = false,
    closes' = 0,
    inlineTurnovers' = 0,
    midLullAdmissions' = 0,
    passPreemptions' = 0,
    drainHeld' = false,
    drainWide' = false,
    untypedRefusals' = 0,
    wideDrainAdmissions' = 0,
  }
  action init = initWith(SOUND)
  action initWholeLull = initWith({ ...SOUND, whole: true })
  action initCarryCensus = initWith({ ...SOUND, carryCensus: true })
  action initAdmitMidPass = initWith({ ...SOUND, admitMidPass: true })
  action initCloseBetweenSteps = initWith({ ...SOUND, closeBetweenSteps: true })
  action initWholeEncode = initWith({ ...SOUND, wholeEncode: true })
  action initWholeLullWholeEncode = initWith({ ...SOUND, whole: true, wholeEncode: true })

  action keepIngress = all {
    queue' = queue, arrivedAt' = arrivedAt, valid' = valid, admitted' = admitted,
    refused' = refused, rechecked' = rechecked, nextId' = nextId, midLullAdmissions' = midLullAdmissions,
    untypedRefusals' = untypedRefusals, wideDrainAdmissions' = wideDrainAdmissions,
  }
  action keepJournal = all { drainHeld' = drainHeld, drainWide' = drainWide }
  action keepClose = all {
    sealWaiting' = sealWaiting, closes' = closes, inlineTurnovers' = inlineTurnovers,
  }
  action keepCensus = all { stepStarts' = stepStarts, censusAt' = censusAt, censusSize' = censusSize }

  // A peer's move reaches the creator's ingress (any time; queued FIFO).
  action arrive = all {
    nextId < MAX_ARRIVALS,
    nondet ok = oneOf(Set(true, false))
    all {
      queue' = queue.append(nextId),
      arrivedAt' = arrivedAt.put(nextId, stepStarts),
      valid' = valid.put(nextId, ok),
      nextId' = nextId + 1,
    },
    admitted' = admitted, refused' = refused, rechecked' = rechecked, midLullAdmissions' = midLullAdmissions,
    untypedRefusals' = untypedRefusals, wideDrainAdmissions' = wideDrainAdmissions,
    m' = m, lullActive' = lullActive, stepsLeft' = stepsLeft, inStep' = inStep, clean' = clean,
    passPreemptions' = passPreemptions,
    keepCensus, keepClose, keepJournal,
  }

  // The head of the queue is admitted with its provenance rechecked (outside any step's boundary).
  // Its acquisition compares the journal membership readback: against a wide held drain, one whole
  // encode of the read fails untyped and the move stays retained at the head of the queue.
  action admit = all {
    not(inStep) or m.admitMidPass,
    queue.length() > 0,
    val id = queue[0]
    val untyped = (m.wholeEncode and drainHeld and drainWide)
    if (untyped) all {
      queue' = queue, rechecked' = rechecked, admitted' = admitted, refused' = refused,
      midLullAdmissions' = midLullAdmissions,
      untypedRefusals' = untypedRefusals + 1,
      wideDrainAdmissions' = wideDrainAdmissions,
    } else all {
      queue' = queue.slice(1, queue.length()),
      rechecked' = rechecked.union(Set(id)),
      admitted' = if (valid.get(id)) admitted.append(id) else admitted,
      refused' = if (valid.get(id)) refused else refused.union(Set(id)),
      midLullAdmissions' = if (lullActive) midLullAdmissions + 1 else midLullAdmissions,
      untypedRefusals' = untypedRefusals,
      wideDrainAdmissions' = if (drainHeld and drainWide) wideDrainAdmissions + 1 else wideDrainAdmissions,
    },
    arrivedAt' = arrivedAt, valid' = valid, nextId' = nextId,
    m' = m, lullActive' = lullActive, stepsLeft' = stepsLeft, inStep' = inStep, clean' = clean,
    passPreemptions' = passPreemptions,
    keepCensus, keepClose, keepJournal,
  }

  // The next step's deferrable boundary enters: no pending ingress, no clean close waiting. Its
  // step seals a fresh census (the carry-census mutant reuses the lull's first one).
  action enterStep = all {
    lullActive,
    not(inStep),
    stepsLeft > 0,
    queue.length() == 0,
    not(sealWaiting and clean),
    inStep' = true,
    stepStarts' = stepStarts + 1,
    censusAt' = if (m.carryCensus and stepsLeft < STEPS) censusAt else stepStarts + 1,
    censusSize' = if (m.carryCensus and stepsLeft < STEPS) censusSize else admitted.length(),
    m' = m, lullActive' = lullActive, stepsLeft' = stepsLeft, clean' = clean,
    passPreemptions' = passPreemptions,
    keepIngress, keepClose, keepJournal,
  }

  // The pre-fix lull: the next pass starts inside the same boundary (it still seals a fresh census;
  // nothing was admitted in between). A clean waiting close stops it here (Track 50).
  action nextStepInBoundary = all {
    m.whole,
    inStep,
    stepsLeft > 1,
    if (sealWaiting and clean) all {
      inStep' = false, lullActive' = false, stepsLeft' = 0,
      passPreemptions' = passPreemptions + 1,
      keepCensus,
    } else all {
      inStep' = true, lullActive' = true, stepsLeft' = stepsLeft - 1,
      stepStarts' = stepStarts + 1, censusAt' = stepStarts + 1, censusSize' = admitted.length(),
      passPreemptions' = passPreemptions,
    },
    // A step other than the ledger decision is a pass: it gives headroom.
    clean' = (clean or stepsLeft < STEPS),
    m' = m,
    // Inside the one boundary a drain a pass leaves is acknowledged by the next pass before any
    // admission (the pre-emption branch is modelled as leaving none held).
    keepIngress, keepClose, keepJournal,
  }

  // The running step completes and its boundary releases (the pre-fix lull releases only after
  // its last step).
  // A pass (not the ledger decision) acknowledges a held drain, and one that another pass follows
  // may leave a new drain held, wide or not. The lull's last pass leaves none.
  action finishStep = all {
    inStep,
    not(m.whole) or stepsLeft == 1,
    inStep' = false,
    stepsLeft' = stepsLeft - 1,
    lullActive' = (stepsLeft > 1),
    clean' = (clean or stepsLeft < STEPS),
    nondet leaves = oneOf(Set(true, false))
    nondet wide = oneOf(Set(true, false))
    val pass = (stepsLeft < STEPS)
    val holds = (pass and stepsLeft > 1 and leaves)
    all {
      drainHeld' = if (pass) holds else drainHeld,
      drainWide' = if (pass) (holds and wide) else drainWide,
    },
    m' = m, passPreemptions' = passPreemptions,
    keepCensus, keepIngress, keepClose,
  }

  // A waiting clean close stops the lull at a step boundary; the rest is owed (never the close's).
  action preempt = all {
    lullActive,
    not(inStep),
    stepsLeft < STEPS,
    sealWaiting,
    clean,
    lullActive' = false,
    stepsLeft' = 0,
    passPreemptions' = passPreemptions + 1,
    m' = m, inStep' = inStep, clean' = clean,
    keepCensus, keepIngress, keepClose, keepJournal,
  }

  // The policy requests the next seal; it waits behind the lull.
  action requestSeal = all {
    not(sealWaiting),
    closes < MAX_CLOSES,
    sealWaiting' = true,
    closes' = closes, inlineTurnovers' = inlineTurnovers,
    m' = m, lullActive' = lullActive, stepsLeft' = stepsLeft, inStep' = inStep, clean' = clean,
    passPreemptions' = passPreemptions,
    keepCensus, keepIngress, keepJournal,
  }

  // The close runs once no lull holds the session barrier (or, mutant, between two steps). An
  // unclean pool would be turned over inline. Its adoption schedules the next lull.
  action close = all {
    sealWaiting,
    not(inStep),
    not(lullActive) or m.closeBetweenSteps,
    sealWaiting' = false,
    closes' = closes + 1,
    inlineTurnovers' = if (clean) inlineTurnovers else inlineTurnovers + 1,
    clean' = false,
    lullActive' = true,
    stepsLeft' = STEPS,
    m' = m, inStep' = inStep, passPreemptions' = passPreemptions,
    keepCensus, keepIngress, keepJournal,
  }

  action stutter = all {
    m' = m, lullActive' = lullActive, stepsLeft' = stepsLeft, inStep' = inStep, clean' = clean,
    passPreemptions' = passPreemptions,
    keepCensus, keepIngress, keepClose, keepJournal,
  }

  action step = any { arrive, admit, enterStep, nextStepInBoundary, finishStep, preempt, requestSeal, close, stutter }

  // ---- properties ----

  val boundedArrivalWait: bool = queue.foldl(true, (acc, id) => acc and arrivedAt.get(id) == stepStarts)

  val censusFixedInPass: bool = inStep implies (admitted.length() == censusSize and censusAt == stepStarts)

  val handled: Set[int] = admitted.foldl(refused, (acc, id) => acc.union(Set(id)))
  val queued: Set[int] = queue.foldl(Set(), (acc, id) => acc.union(Set(id)))
  val ingressG23: bool = and {
    // nothing dropped, nothing handled twice
    0.to(nextId - 1).forall(id => queued.contains(id) != handled.contains(id)),
    admitted.length() + refused.size() + queue.length() == nextId,
    // FIFO
    admitted.indices().forall(i => i == 0 or admitted[i - 1] < admitted[i]),
    queue.indices().forall(i => i == 0 or queue[i - 1] < queue[i]),
    // provenance rechecked at admission
    handled.forall(id => rechecked.contains(id)),
    admitted.foldl(true, (acc, id) => acc and valid.get(id)),
    refused.forall(id => not(valid.get(id))),
  }

  val noInlineTurnover: bool = inlineTurnovers == 0

  val noUntypedRefusal: bool = untypedRefusals == 0

  val safety: bool = boundedArrivalWait and censusFixedInPass and ingressG23 and noInlineTurnover and noUntypedRefusal

  // ---- witnesses (each must be reached by the sound model) ----

  // A move admitted between two steps of a running lull (boundedArrivalWait is not vacuous).
  val reachedMidLullAdmission: bool = midLullAdmissions > 0
  // A waiting seal stopped the lull at a boundary after a pass, and its close ran clean.
  val reachedPassPreemption: bool = passPreemptions > 0 and closes > 0
  // A move refused at its admission recheck.
  val reachedRefusedAtRecheck: bool = refused.size() > 0
  // A second lull ran a step after a close (the census is resealed across lulls).
  val reachedSecondLullStep: bool = closes > 0 and inStep
  // A move was handled at admission against a wide held drain (noUntypedRefusal is not vacuous).
  val reachedWideDrainAdmission: bool = wideDrainAdmissions > 0
}
