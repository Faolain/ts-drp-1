// MODEL (perf/adoption-fence-quote, decision rows 313-316): exact equivalence of the adoption
// settlement-drain fence quote and immediate post-fence readiness against the cold path under
// G10, G11, G22, and noAdmissionBeforeReady.
//
// Facts taken from the code:
//   - packages/node/src/v3-room.ts (performCreatorSuccessorAdoption): while v3AdoptionIngressHeld
//     is active, runs adopt.drain (drainSettlementOutbox -> mandatory $drp.author-fence.v1) then
//     adopt.readiness (prepareCurrentCreatorOrdinaryReadiness), and only releases the ingress hold
//     after readiness succeeds.
//   - packages/node/src/internal/creator-closed-rollback-data.ts:
//     (1) acquireClosedData calls acquireRecoveryRoleCertificate (which reads, verifies and holds
//         snapshot targets for epochs n-1 and n-2) and then re-reads epochs n-1 and n-2 inside the
//         same held acquisition. Reusing the certificate's verified HeldTarget after a live
//         checkHeldTarget and full prepareCreatorClosedSnapshotEvidence avoids duplicate SQLite
//         reads while preserving exact snapshot/ACL/projection validation and proof charges.
//     (2) captureCreatorOrdinaryIssuanceProofSourceForFence computes closed-journal membership
//         prefixes under the held cold.proof; 1 ms later, chargeCreatorIssuanceMaintenanceQuote ->
//         readProspectiveCreatorMaintenancePrefixesForSizing -> readClosedJournalMembershipPrefixes
//         recomputed the exact same prefixes over the same held capture.journal. Carrying the
//         verified prefixes on the held ImportFrame (dropped on release/mutation) and re-checking
//         checkAvailable + checkCurrent + readImage equality before reuse eliminates duplicate
//         O(S * R) row decodes and Ed25519 verifications while remaining exact under foreign writes.
//     (3) Immediate adopt.readiness refreshes the fenceSource hint via fresh native reservations
//         and exact revision/byte checks before marking ordinaryTemplateReady and releasing the
//         adoption ingress hold.
//
// Existing models cited:
//   - successor-serving-tail-hold.qnt: adoption ingress hold keeps ordinary moves out until tail ends.
//   - maintenance-fold-memo.qnt: synchronous composition-scoped memoization with exact cold equivalence.
//   - creator-syntax-reader-exactness.qnt: exact-byte validation before any parsed reuse.
//
// Variants (`mode`; the fix has all flags false):
//   staleCarryAcrossForeignWrite  - reuses carried snapshot/prefix facts without live recheck after a foreign write;
//   underChargedProspectivePrefix - under-charges the prospective prefix reserve by 1 byte;
//   skipFenceReadinessRecheck     - skips post-fence journal revision verification at adopt.readiness;
//   admitBeforeReady              - admits an ordinary move before adopt.readiness completes;
//   noReuse                       - pre-fix path: duplicates snapshot target reads and membership prefix parses.
//
// Invariants:
//   servedExactInv         - every carried snapshot target and membership prefix matches the cold path (G10/G11);
//   exactChargeG22         - fence quote charges the exact prospective maintenance reserve (G22);
//   readinessCurrentG11    - adopt.readiness certifies the exact live post-fence journal revision (G11);
//   noAdmissionBeforeReady - no ordinary move is admitted before adopt.readiness completes and releases the hold;
//   noDuplicateWork        - a clean adoption fence quote performs zero duplicate target reads or prefix parses;
//   safety                 - conjunction of all five invariants.
module creatorAdoptionFenceQuote {
  pure val BASE_CHARGE = 10
  pure val MAX_REV = 5

  type Mode = {
    staleCarryAcrossForeignWrite: bool,
    underChargedProspectivePrefix: bool,
    skipFenceReadinessRecheck: bool,
    admitBeforeReady: bool,
    noReuse: bool
  }

  pure val FIXED: Mode = {
    staleCarryAcrossForeignWrite: false,
    underChargedProspectivePrefix: false,
    skipFenceReadinessRecheck: false,
    admitBeforeReady: false,
    noReuse: false
  }

  var mode: Mode
  var stage: str
  var ingressHold: bool
  var admittedOrdinary: bool
  var journalRev: int
  var snapshotRev: int
  var prefixWeight: int
  var carriedSnapRev: int
  var carriedPrefixRev: int
  var carriedPrefixWeight: int
  var fenceHintRev: int
  var chargePaid: int
  var coldRequiredCharge: int
  var readinessVerifiedRev: int
  var servedExact: bool
  var duplicateWork: int
  var foreignRefetched: bool

  action initWith(m: Mode): bool = all {
    mode' = m,
    stage' = "activated",
    ingressHold' = true,
    admittedOrdinary' = false,
    journalRev' = 1,
    snapshotRev' = 1,
    prefixWeight' = 4,
    carriedSnapRev' = -1,
    carriedPrefixRev' = -1,
    carriedPrefixWeight' = 0,
    fenceHintRev' = -1,
    chargePaid' = 0,
    coldRequiredCharge' = 0,
    readinessVerifiedRev' = -1,
    servedExact' = true,
    duplicateWork' = 0,
    foreignRefetched' = false
  }

  action init: bool = initWith(FIXED)
  action initStaleCarry: bool = initWith({ ...FIXED, staleCarryAcrossForeignWrite: true })
  action initUnderCharge: bool = initWith({ ...FIXED, underChargedProspectivePrefix: true })
  action initSkipReadinessRecheck: bool = initWith({ ...FIXED, skipFenceReadinessRecheck: true })
  action initAdmitBeforeReady: bool = initWith({ ...FIXED, admitBeforeReady: true })
  action initNoReuse: bool = initWith({ ...FIXED, noReuse: true })

  // Certificate acquires & verifies snapshot targets, then authenticate validates held targets
  // inside the same acquireClosedData lifetime.
  action acquireFenceProof: bool = all {
    stage == "activated",
    stage' = "acquired",
    carriedSnapRev' = snapshotRev,
    duplicateWork' = if (mode.noReuse) duplicateWork + 1 else duplicateWork,
    servedExact' = servedExact,
    mode' = mode,
    ingressHold' = ingressHold,
    admittedOrdinary' = admittedOrdinary,
    journalRev' = journalRev,
    snapshotRev' = snapshotRev,
    prefixWeight' = prefixWeight,
    carriedPrefixRev' = carriedPrefixRev,
    carriedPrefixWeight' = carriedPrefixWeight,
    fenceHintRev' = fenceHintRev,
    chargePaid' = chargePaid,
    coldRequiredCharge' = coldRequiredCharge,
    readinessVerifiedRev' = readinessVerifiedRev,
    foreignRefetched' = foreignRefetched
  }

  // Foreign write to journal or snapshot store can interleave before readiness completes.
  action foreignJournalWrite: bool = all {
    stage != "ready",
    if (stage == "fenceCommitted") (journalRev < MAX_REV) else (journalRev < MAX_REV - 1),
    journalRev' = journalRev + 1,
    prefixWeight' = prefixWeight + 3,
    mode' = mode,
    stage' = stage,
    ingressHold' = ingressHold,
    admittedOrdinary' = admittedOrdinary,
    snapshotRev' = snapshotRev,
    carriedSnapRev' = carriedSnapRev,
    carriedPrefixRev' = carriedPrefixRev,
    carriedPrefixWeight' = carriedPrefixWeight,
    fenceHintRev' = fenceHintRev,
    chargePaid' = chargePaid,
    coldRequiredCharge' = coldRequiredCharge,
    readinessVerifiedRev' = readinessVerifiedRev,
    servedExact' = servedExact,
    duplicateWork' = duplicateWork,
    foreignRefetched' = foreignRefetched
  }

  action foreignSnapshotWrite: bool = all {
    stage == "acquired",
    snapshotRev < MAX_REV,
    snapshotRev' = snapshotRev + 1,
    mode' = mode,
    stage' = stage,
    ingressHold' = ingressHold,
    admittedOrdinary' = admittedOrdinary,
    journalRev' = journalRev,
    prefixWeight' = prefixWeight,
    carriedSnapRev' = carriedSnapRev,
    carriedPrefixRev' = carriedPrefixRev,
    carriedPrefixWeight' = carriedPrefixWeight,
    fenceHintRev' = fenceHintRev,
    chargePaid' = chargePaid,
    coldRequiredCharge' = coldRequiredCharge,
    readinessVerifiedRev' = readinessVerifiedRev,
    servedExact' = servedExact,
    duplicateWork' = duplicateWork,
    foreignRefetched' = foreignRefetched
  }

  // captureCreatorOrdinaryIssuanceProofSourceForFence checks live custody (snapshot & journal),
  // computes membership prefixes once, and retains them on the held ImportFrame.
  action captureFenceSource: bool = {
    val snapCurrent = carriedSnapRev == snapshotRev
    val snapOk = snapCurrent or not(mode.staleCarryAcrossForeignWrite)
    val usedSnapRev = if (mode.staleCarryAcrossForeignWrite) carriedSnapRev else snapshotRev
    all {
      stage == "acquired",
      stage' = "fenceSourceCaptured",
      carriedSnapRev' = usedSnapRev,
      carriedPrefixRev' = journalRev,
      carriedPrefixWeight' = prefixWeight,
      servedExact' = (servedExact and (usedSnapRev == snapshotRev) and snapOk),
      foreignRefetched' = (foreignRefetched or not(snapCurrent)),
      mode' = mode,
      ingressHold' = ingressHold,
      admittedOrdinary' = admittedOrdinary,
      journalRev' = journalRev,
      snapshotRev' = snapshotRev,
      prefixWeight' = prefixWeight,
      fenceHintRev' = fenceHintRev,
      chargePaid' = chargePaid,
      coldRequiredCharge' = coldRequiredCharge,
      readinessVerifiedRev' = readinessVerifiedRev,
      duplicateWork' = duplicateWork
    }
  }

  // chargeCreatorIssuanceMaintenanceQuote -> readProspectiveCreatorMaintenancePrefixesForSizing:
  // re-verifies journal equality before reusing held-frame prefixes; falls back to cold on mismatch.
  action chargeFenceQuote: bool = {
    val prefixCurrent = carriedPrefixRev == journalRev
    val useCarried = not(mode.noReuse) and (mode.staleCarryAcrossForeignWrite or prefixCurrent)
    val usedWeight = if (useCarried) carriedPrefixWeight else prefixWeight
    val coldTotal = BASE_CHARGE + prefixWeight
    val rawTotal = BASE_CHARGE + usedWeight
    val paid = if (mode.underChargedProspectivePrefix) rawTotal - 1 else rawTotal
    all {
      stage == "fenceSourceCaptured",
      stage' = "fenceCharged",
      chargePaid' = paid,
      coldRequiredCharge' = coldTotal,
      servedExact' = (servedExact and (usedWeight == prefixWeight)),
      duplicateWork' = if (mode.noReuse and prefixCurrent) duplicateWork + 1 else duplicateWork,
      foreignRefetched' = (foreignRefetched or not(prefixCurrent)),
      mode' = mode,
      ingressHold' = ingressHold,
      admittedOrdinary' = admittedOrdinary,
      journalRev' = journalRev,
      snapshotRev' = snapshotRev,
      prefixWeight' = prefixWeight,
      carriedSnapRev' = carriedSnapRev,
      carriedPrefixRev' = carriedPrefixRev,
      carriedPrefixWeight' = carriedPrefixWeight,
      fenceHintRev' = fenceHintRev,
      readinessVerifiedRev' = readinessVerifiedRev
    }
  }

  // Fence commit writes the single author fence vertex and releases the held cold.proof frame.
  action commitFence: bool = all {
    stage == "fenceCharged",
    journalRev < MAX_REV,
    stage' = "fenceCommitted",
    journalRev' = journalRev + 1,
    carriedSnapRev' = -1,
    carriedPrefixRev' = -1,
    carriedPrefixWeight' = 0,
    fenceHintRev' = journalRev + 1,
    mode' = mode,
    ingressHold' = ingressHold,
    admittedOrdinary' = admittedOrdinary,
    snapshotRev' = snapshotRev,
    prefixWeight' = prefixWeight,
    chargePaid' = chargePaid,
    coldRequiredCharge' = coldRequiredCharge,
    readinessVerifiedRev' = readinessVerifiedRev,
    servedExact' = servedExact,
    duplicateWork' = duplicateWork,
    foreignRefetched' = foreignRefetched
  }

  // Immediate post-fence adopt.readiness refreshes the hint under fresh native reservations
  // (falling back to cold capture on mismatch) and releases the adoption ingress hold.
  action completeReadiness: bool = {
    val hintMatches = fenceHintRev == journalRev
    val verifiedRev = if (mode.skipFenceReadinessRecheck) fenceHintRev else journalRev
    all {
      stage == "fenceCommitted",
      stage' = "ready",
      ingressHold' = false,
      readinessVerifiedRev' = verifiedRev,
      servedExact' = (servedExact and (verifiedRev == journalRev)),
      foreignRefetched' = (foreignRefetched or not(hintMatches)),
      mode' = mode,
      admittedOrdinary' = admittedOrdinary,
      journalRev' = journalRev,
      snapshotRev' = snapshotRev,
      prefixWeight' = prefixWeight,
      carriedSnapRev' = carriedSnapRev,
      carriedPrefixRev' = carriedPrefixRev,
      carriedPrefixWeight' = carriedPrefixWeight,
      fenceHintRev' = fenceHintRev,
      chargePaid' = chargePaid,
      coldRequiredCharge' = coldRequiredCharge,
      duplicateWork' = duplicateWork
    }
  }

  // Ordinary admission is gated by readiness + released adoption ingress hold.
  action admitOrdinaryMove: bool = all {
    if (mode.admitBeforeReady) (stage != "ready" or not(ingressHold)) else (stage == "ready" and not(ingressHold)),
    admittedOrdinary' = true,
    mode' = mode,
    stage' = stage,
    ingressHold' = ingressHold,
    journalRev' = journalRev,
    snapshotRev' = snapshotRev,
    prefixWeight' = prefixWeight,
    carriedSnapRev' = carriedSnapRev,
    carriedPrefixRev' = carriedPrefixRev,
    carriedPrefixWeight' = carriedPrefixWeight,
    fenceHintRev' = fenceHintRev,
    chargePaid' = chargePaid,
    coldRequiredCharge' = coldRequiredCharge,
    readinessVerifiedRev' = readinessVerifiedRev,
    servedExact' = servedExact,
    duplicateWork' = duplicateWork,
    foreignRefetched' = foreignRefetched
  }

  action step: bool = any {
    acquireFenceProof,
    foreignJournalWrite,
    foreignSnapshotWrite,
    captureFenceSource,
    chargeFenceQuote,
    commitFence,
    completeReadiness,
    admitOrdinaryMove
  }

  // ---- Invariants ----
  val servedExactInv: bool = servedExact
  val exactChargeG22: bool =
    (stage == "fenceCharged" or stage == "fenceCommitted" or stage == "ready") implies (chargePaid == coldRequiredCharge)
  val readinessCurrentG11: bool =
    (stage == "ready") implies (readinessVerifiedRev == journalRev)
  val noAdmissionBeforeReady: bool =
    admittedOrdinary implies (stage == "ready" and not(ingressHold))
  val noDuplicateWork: bool = duplicateWork == 0

  val safety: bool =
    servedExactInv and exactChargeG22 and readinessCurrentG11 and noAdmissionBeforeReady and noDuplicateWork

  // ---- Witnesses ----
  val reachedReadyAndAdmitted: bool = stage == "ready" and admittedOrdinary
  val reachedForeignRefetchReady: bool = stage == "ready" and foreignRefetched

  // ---- Deterministic unit tests ----
  run cleanAdoptionFenceTest =
    init
      .then(acquireFenceProof)
      .then(captureFenceSource)
      .then(chargeFenceQuote)
      .then(commitFence)
      .then(completeReadiness)
      .then(admitOrdinaryMove)
      .expect(safety and reachedReadyAndAdmitted)

  run foreignWriteMidQuoteFallbackTest =
    init
      .then(acquireFenceProof)
      .then(foreignSnapshotWrite)
      .then(captureFenceSource)
      .then(foreignJournalWrite)
      .then(chargeFenceQuote)
      .then(commitFence)
      .then(foreignJournalWrite)
      .then(completeReadiness)
      .then(admitOrdinaryMove)
      .expect(safety and reachedForeignRefetchReady)

  run staleCarryMutantFailsTest =
    initStaleCarry
      .then(acquireFenceProof)
      .then(captureFenceSource)
      .then(foreignJournalWrite)
      .then(chargeFenceQuote)
      .expect(not(servedExactInv))

  run underChargeMutantFailsTest =
    initUnderCharge
      .then(acquireFenceProof)
      .then(captureFenceSource)
      .then(chargeFenceQuote)
      .expect(not(exactChargeG22))

  run skipReadinessRecheckMutantFailsTest =
    initSkipReadinessRecheck
      .then(acquireFenceProof)
      .then(captureFenceSource)
      .then(chargeFenceQuote)
      .then(commitFence)
      .then(foreignJournalWrite)
      .then(completeReadiness)
      .expect(not(readinessCurrentG11))

  run admitBeforeReadyMutantFailsTest =
    initAdmitBeforeReady
      .then(admitOrdinaryMove)
      .expect(not(noAdmissionBeforeReady))
}
