// Phase 7b / 7b-r formal model: committed availability policy, mirror receipts, repair loop,
// Phase 6b as sole physical deletion authority, and cold-join authenticated bootstrap pin (G6/G24).
//
// Models:
//   - Committed availability policy (`minRollbackGenerations = 2`, `minLocalCopies = 1`, and
//     `policyMinMirrors in {0, 1}`, covering both the `local-only` profile from `maintenance.ts:299`
//     and a mirrored profile);
//   - Profile-agnostic signed availability receipts (7b-r): invalid/forged/wrongly-bound receipts
//     fail closed with `RECEIPT_INVALID` before retention arithmetic or release mutation;
//   - Mirror churn and repair loop: mirrors may lose copies under churn and recover via repair;
//     physical deletion refuses whenever local copies + valid mirror receipts fail policy or
//     usable rollback generations would drop below `MIN_ROLLBACK_GENS`;
//   - `releaseRollbackGeneration` updates logical release state only after receipt + head/policy/revision
//     atomic recheck; Phase 6b remains the sole physical deletion authority;
//   - Cold-join authenticated bootstrap pin (G6/G24): refuses stale/lowered pins below trusted floor,
//     and distinguishes missing/withheld certified segments (`FETCH_UNAVAILABLE`) from uncommitted
//     epochs (`FETCH_UNCOMMITTED`) without ever silently forging empty history.
//
// Invariants:
//   neverPruneBeforeAvailable                - physical deletion refuses whenever local copies + valid
//                                              mirror receipts fail policy or rollback generations < floor;
//   certifiedUnavailableDistinctFromUncommitted - missing/withheld certified segments fail closed as
//                                                 unavailable, never silently forging empty history;
//   noStalePinRollback                       - cold-joiner never accepts a stale/lowered bootstrap pin
//                                              below its trusted floor (G6/G24);
//   phase6bSolePhysicalDeleter               - releaseRollbackGeneration never physically deletes directly,
//                                              and invalid receipts are rejected before retention arithmetic.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   pruneBeforeAvailable       - Phase 6b deletes without checking availability policy or rollback floor;
//   stalePinRollback           - cold-joiner accepts a bootstrap pin below trusted floor;
//   unverifiedMirrorReceipt    - accepts a forged/invalid receipt into retention arithmetic;
//   releaseDeletesDirectly     - releaseRollbackGeneration physically deletes directly without Phase 6b;
//   forgeEmptyOnMissingSegment - cold-joiner forges empty history when a certified segment is unavailable.
module archiveColdJoinPin {
  pure val MAX_EPOCHS = 5
  pure val EPOCHS = 0.to(MAX_EPOCHS - 1)
  pure val EPOCHS_LIST = [0, 1, 2, 3, 4]
  pure val NUM_MIRRORS = 2
  pure val MIRRORS = 0.to(NUM_MIRRORS - 1)
  pure val MIRRORS_LIST = [0, 1]
  pure val FLAT_EM = 0.to(MAX_EPOCHS * NUM_MIRRORS - 1)
  pure val MIN_ROLLBACK_GENS = 2
  pure val MIN_LOCAL_COPIES = 1
  pure val NONE = -1

  // Fetch outcomes for cold-join segment reads.
  pure val FETCH_NONE = 0
  pure val FETCH_OK = 1
  pure val FETCH_UNAVAILABLE = 2
  pure val FETCH_UNCOMMITTED = 3
  pure val FETCH_FORGED_EMPTY = 4

  // Committed availability policy (fixed at genesis/cut).
  var policyMinMirrors: int
  var policyRev: int

  // Room head and certified epochs.
  var activeHeadEpoch: int
  var headRev: int
  var epochCertified: int -> bool

  // Physical storage & mirror availability state per epoch.
  var genPresent: int -> bool        // rollback generation bytes still physically on disk
  var localArchiveCopy: int -> bool  // local immutable archive/snapshot copy present
  var mirrorCopy: int -> bool        // flat (e * NUM_MIRRORS + m) -> mirror holds segment bytes
  var mirrorReceipt: int -> bool     // flat (e * NUM_MIRRORS + m) -> valid verified receipt held

  // 7b-r logical release state vs Phase 6b sole physical deletion authority.
  var logicalReleased: int -> bool
  var physicallyDeleted: int -> bool
  var phase6bAuthorized: int -> bool
  var deletedByRelease: bool
  var acceptedInvalidReceipt: bool
  var rejectedInvalidReceipts: int

  // Snapshot of availability & rollback counts observed at the exact moment of physical deletion.
  var prunedLocalOk: int -> bool
  var prunedMirrorsOk: int -> bool
  var prunedRollbackCount: int -> int

  // Cold-join authenticated bootstrap pin & segment fetch state (G6/G24).
  var trustedPinFloor: int
  var joinerTrustedFloor: int
  var joinerAcceptedPin: int
  var joinerMaxAcceptedPin: int
  var acceptedStalePin: bool
  var fetchOutcome: int -> int

  // ---- Pure helpers ----
  pure def validReceiptsFor(mr: int -> bool, e: int): int =
    MIRRORS_LIST.foldl(0, (acc, m) => if (mr.get(e * NUM_MIRRORS + m)) acc + 1 else acc)

  pure def liveMirrorCopiesFor(mc: int -> bool, e: int): int =
    MIRRORS_LIST.foldl(0, (acc, m) => if (mc.get(e * NUM_MIRRORS + m)) acc + 1 else acc)

  pure def retainedSupersededCount(gp: int -> bool, headEp: int): int =
    EPOCHS_LIST.foldl(0, (acc, e) => if (e < headEp and gp.get(e)) acc + 1 else acc)

  pure def policySatisfiedFor(
    e: int,
    headEp: int,
    cert: int -> bool,
    gp: int -> bool,
    lac: int -> bool,
    mc: int -> bool,
    mr: int -> bool,
    minMirrors: int
  ): bool = all {
    cert.get(e),
    e < headEp,
    gp.get(e),
    retainedSupersededCount(gp, headEp) > MIN_ROLLBACK_GENS,
    (if (lac.get(e)) 1 else 0) >= MIN_LOCAL_COPIES,
    validReceiptsFor(mr, e) >= minMirrors,
    liveMirrorCopiesFor(mc, e) >= minMirrors,
  }

  action initWith(minMirrors: int): bool = all {
    policyMinMirrors' = minMirrors,
    policyRev' = 1,
    activeHeadEpoch' = 0,
    headRev' = 1,
    epochCertified' = EPOCHS.mapBy(e => e == 0),
    genPresent' = EPOCHS.mapBy(e => e == 0),
    localArchiveCopy' = EPOCHS.mapBy(e => e == 0),
    mirrorCopy' = FLAT_EM.mapBy(_ => false),
    mirrorReceipt' = FLAT_EM.mapBy(_ => false),
    logicalReleased' = EPOCHS.mapBy(_ => false),
    physicallyDeleted' = EPOCHS.mapBy(_ => false),
    phase6bAuthorized' = EPOCHS.mapBy(_ => false),
    deletedByRelease' = false,
    acceptedInvalidReceipt' = false,
    rejectedInvalidReceipts' = 0,
    prunedLocalOk' = EPOCHS.mapBy(_ => true),
    prunedMirrorsOk' = EPOCHS.mapBy(_ => true),
    prunedRollbackCount' = EPOCHS.mapBy(_ => MIN_ROLLBACK_GENS),
    trustedPinFloor' = 0,
    joinerTrustedFloor' = 0,
    joinerAcceptedPin' = NONE,
    joinerMaxAcceptedPin' = NONE,
    acceptedStalePin' = false,
    fetchOutcome' = EPOCHS.mapBy(_ => FETCH_NONE),
  }

  // Nondeterministically verify BOTH local-only (minMirrorReceipts=0) and mirrored (minMirrorReceipts=1).
  action init = {
    nondet minMirrors = Set(0, 1).oneOf()
    initWith(minMirrors)
  }

  // Advance room head by certifying the next epoch (produces durable generation + local archive copy).
  action advanceEpoch: bool = all {
    activeHeadEpoch + 1 < MAX_EPOCHS,
    val nxt = activeHeadEpoch + 1
    all {
      activeHeadEpoch' = nxt,
      headRev' = headRev + 1,
      epochCertified' = epochCertified.set(nxt, true),
      genPresent' = genPresent.set(nxt, true),
      localArchiveCopy' = localArchiveCopy.set(nxt, true),
      trustedPinFloor' = nxt,
      fetchOutcome' = fetchOutcome.set(nxt, FETCH_NONE),
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    joinerTrustedFloor' = joinerTrustedFloor, joinerAcceptedPin' = joinerAcceptedPin,
    joinerMaxAcceptedPin' = joinerMaxAcceptedPin, acceptedStalePin' = acceptedStalePin,
  }

  // Replicate a certified epoch's archive segment to mirror `m` and verify its signed receipt (7b-r).
  // When `receiptValid` is false (forged/malformed/wrong-epoch/bad-sig), sound protocol rejects with
  // RECEIPT_INVALID before touching retention state; mutant `unverifiedMirrorReceipt` accepts it!
  action submitMirrorReceipt(e: int, m: int, receiptValid: bool, mode: str): bool = all {
    e.in(EPOCHS),
    m.in(MIRRORS),
    epochCertified.get(e),
    val idx = e * NUM_MIRRORS + m
    if (not(receiptValid)) {
      if (mode == "unverifiedMirrorReceipt") all {
        mirrorReceipt' = mirrorReceipt.set(idx, true),
        acceptedInvalidReceipt' = true,
        rejectedInvalidReceipts' = rejectedInvalidReceipts,
        mirrorCopy' = mirrorCopy,
      } else all {
        // Reject with RECEIPT_INVALID before any arithmetic or state mutation.
        mirrorReceipt' = mirrorReceipt,
        acceptedInvalidReceipt' = acceptedInvalidReceipt,
        rejectedInvalidReceipts' = rejectedInvalidReceipts + 1,
        mirrorCopy' = mirrorCopy,
      }
    } else all {
      // Valid signed artifact-bound receipt requires a genuine copy (from local or another live mirror).
      (localArchiveCopy.get(e) or liveMirrorCopiesFor(mirrorCopy, e) > 0),
      mirrorCopy' = mirrorCopy.set(idx, true),
      mirrorReceipt' = mirrorReceipt.set(idx, true),
      acceptedInvalidReceipt' = acceptedInvalidReceipt,
      rejectedInvalidReceipts' = rejectedInvalidReceipts,
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, localArchiveCopy' = localArchiveCopy,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  // Mirror churn: mirror `m` loses its copy of epoch `e` (and its live receipt is invalidated on challenge).
  action mirrorChurn(e: int, m: int): bool = all {
    e.in(EPOCHS),
    m.in(MIRRORS),
    val idx = e * NUM_MIRRORS + m
    all {
      mirrorCopy.get(idx),
      mirrorCopy' = mirrorCopy.set(idx, false),
      mirrorReceipt' = mirrorReceipt.set(idx, false),
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, localArchiveCopy' = localArchiveCopy,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  // Hostile/storage outage: local archive copy for a certified epoch becomes unavailable/withheld
  // (models missing/withheld segment under a certified archiveIndexRoot during cold join).
  action withholdLocalArchive(e: int): bool = all {
    e.in(EPOCHS),
    epochCertified.get(e),
    localArchiveCopy.get(e),
    localArchiveCopy' = localArchiveCopy.set(e, false),
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  // 7b-r `releaseRollbackGeneration`: after canonical receipt verification and atomic recheck of
  // head/policy/revision + usable rollback facts, updates LOGICAL release state ONLY (never deletes).
  // Mutant `releaseDeletesDirectly` physically deletes the generation directly inside release!
  action releaseRollbackGeneration(e: int, obsHeadRev: int, obsPolicyRev: int, mode: str): bool = all {
    e.in(EPOCHS),
    obsHeadRev == headRev,
    obsPolicyRev == policyRev,
    not(logicalReleased.get(e)),
    policySatisfiedFor(e, activeHeadEpoch, epochCertified, genPresent, localArchiveCopy, mirrorCopy, mirrorReceipt, policyMinMirrors),
    if (mode == "releaseDeletesDirectly") all {
      logicalReleased' = logicalReleased.set(e, true),
      genPresent' = genPresent.set(e, false),
      physicallyDeleted' = physicallyDeleted.set(e, true),
      deletedByRelease' = true,
      phase6bAuthorized' = phase6bAuthorized,
      prunedLocalOk' = prunedLocalOk.set(e, localArchiveCopy.get(e)),
      prunedMirrorsOk' = prunedMirrorsOk.set(e, validReceiptsFor(mirrorReceipt, e) >= policyMinMirrors),
      prunedRollbackCount' = prunedRollbackCount.set(e, retainedSupersededCount(genPresent, activeHeadEpoch) - 1),
    } else all {
      logicalReleased' = logicalReleased.set(e, true),
      genPresent' = genPresent,
      physicallyDeleted' = physicallyDeleted,
      deletedByRelease' = deletedByRelease,
      phase6bAuthorized' = phase6bAuthorized,
      prunedLocalOk' = prunedLocalOk,
      prunedMirrorsOk' = prunedMirrorsOk,
      prunedRollbackCount' = prunedRollbackCount,
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    localArchiveCopy' = localArchiveCopy, mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  // Phase 6b sole physical deletion authority: atomically rechecks logical release + availability policy +
  // minimum usable rollback floor before physically reclaiming generation `e`.
  // Mutant `pruneBeforeAvailable` skips the availability & rollback floor checks!
  action phase6bPhysicalDelete(e: int, mode: str): bool = all {
    e.in(EPOCHS),
    epochCertified.get(e),
    e < activeHeadEpoch,
    genPresent.get(e),
    val polOk = policySatisfiedFor(e, activeHeadEpoch, epochCertified, genPresent, localArchiveCopy, mirrorCopy, mirrorReceipt, policyMinMirrors)
    val allowed = if (mode == "pruneBeforeAvailable") true else (logicalReleased.get(e) and polOk)
    all {
      allowed,
      genPresent' = genPresent.set(e, false),
      physicallyDeleted' = physicallyDeleted.set(e, true),
      phase6bAuthorized' = phase6bAuthorized.set(e, true),
      prunedLocalOk' = prunedLocalOk.set(e, (if (localArchiveCopy.get(e)) 1 else 0) >= MIN_LOCAL_COPIES),
      prunedMirrorsOk' = prunedMirrorsOk.set(e, (validReceiptsFor(mirrorReceipt, e) >= policyMinMirrors and liveMirrorCopiesFor(mirrorCopy, e) >= policyMinMirrors)),
      prunedRollbackCount' = prunedRollbackCount.set(e, retainedSupersededCount(genPresent, activeHeadEpoch) - 1),
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    localArchiveCopy' = localArchiveCopy, mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  // Cold-joiner syncs its independently authenticated floor from the account/application pin provider.
  action syncJoinerFloor: bool = all {
    joinerTrustedFloor < trustedPinFloor,
    joinerTrustedFloor' = trustedPinFloor,
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, localArchiveCopy' = localArchiveCopy,
    mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, joinerAcceptedPin' = joinerAcceptedPin,
    joinerMaxAcceptedPin' = joinerMaxAcceptedPin, acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  // Cold-join authenticated bootstrap pin acceptance (G6/G24).
  // Sound protocol refuses any offered pin below `joinerTrustedFloor` (or below prior accepted pin).
  // Mutant `stalePinRollback` accepts a stale/lowered pin below `joinerTrustedFloor`!
  action coldJoinBootstrap(offeredPin: int, mode: str): bool = all {
    offeredPin.in(EPOCHS),
    epochCertified.get(offeredPin),
    val pinFresh = (offeredPin >= joinerTrustedFloor and (joinerMaxAcceptedPin == NONE or offeredPin >= joinerMaxAcceptedPin))
    val accept = if (mode == "stalePinRollback") true else pinFresh
    all {
      accept,
      joinerAcceptedPin' = offeredPin,
      joinerTrustedFloor' = if (offeredPin > joinerTrustedFloor) offeredPin else joinerTrustedFloor,
      joinerMaxAcceptedPin' = if (joinerMaxAcceptedPin == NONE or offeredPin > joinerMaxAcceptedPin) offeredPin else joinerMaxAcceptedPin,
      acceptedStalePin' = (acceptedStalePin or not(pinFresh)),
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, localArchiveCopy' = localArchiveCopy,
    mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, fetchOutcome' = fetchOutcome,
  }

  // Cold-join segment fetch: distinguishes available certified segments (`FETCH_OK`), missing/withheld
  // certified segments (`FETCH_UNAVAILABLE`), and uncommitted epochs (`FETCH_UNCOMMITTED`).
  // Mutant `forgeEmptyOnMissingSegment` returns `FETCH_FORGED_EMPTY` instead of failing closed!
  action coldJoinFetchSegment(e: int, mode: str): bool = all {
    e.in(EPOCHS),
    joinerAcceptedPin != NONE,
    val hasAnyCopy = (localArchiveCopy.get(e) or liveMirrorCopiesFor(mirrorCopy, e) > 0)
    val outcome =
      if (not(epochCertified.get(e))) FETCH_UNCOMMITTED
      else if (hasAnyCopy) FETCH_OK
      else if (mode == "forgeEmptyOnMissingSegment") FETCH_FORGED_EMPTY
      else FETCH_UNAVAILABLE
    all {
      fetchOutcome' = fetchOutcome.set(e, outcome),
    },
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, localArchiveCopy' = localArchiveCopy,
    mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
  }

  action stay = all {
    policyMinMirrors' = policyMinMirrors, policyRev' = policyRev,
    activeHeadEpoch' = activeHeadEpoch, headRev' = headRev, epochCertified' = epochCertified,
    genPresent' = genPresent, localArchiveCopy' = localArchiveCopy,
    mirrorCopy' = mirrorCopy, mirrorReceipt' = mirrorReceipt,
    logicalReleased' = logicalReleased, physicallyDeleted' = physicallyDeleted,
    phase6bAuthorized' = phase6bAuthorized, deletedByRelease' = deletedByRelease,
    acceptedInvalidReceipt' = acceptedInvalidReceipt, rejectedInvalidReceipts' = rejectedInvalidReceipts,
    prunedLocalOk' = prunedLocalOk, prunedMirrorsOk' = prunedMirrorsOk,
    prunedRollbackCount' = prunedRollbackCount,
    trustedPinFloor' = trustedPinFloor, joinerTrustedFloor' = joinerTrustedFloor,
    joinerAcceptedPin' = joinerAcceptedPin, joinerMaxAcceptedPin' = joinerMaxAcceptedPin,
    acceptedStalePin' = acceptedStalePin,
    fetchOutcome' = fetchOutcome,
  }

  action stepWith(mode: str): bool = any {
    advanceEpoch,
    { nondet e = EPOCHS.oneOf()
      nondet m = MIRRORS.oneOf()
      nondet valid = Set(true, false).oneOf()
      submitMirrorReceipt(e, m, valid, mode) },
    { nondet e = EPOCHS.oneOf()
      nondet m = MIRRORS.oneOf()
      mirrorChurn(e, m) },
    { nondet e = EPOCHS.oneOf()
      withholdLocalArchive(e) },
    { nondet e = EPOCHS.oneOf()
      releaseRollbackGeneration(e, headRev, policyRev, mode) },
    { nondet e = EPOCHS.oneOf()
      phase6bPhysicalDelete(e, mode) },
    syncJoinerFloor,
    { nondet pin = EPOCHS.oneOf()
      coldJoinBootstrap(pin, mode) },
    { nondet e = EPOCHS.oneOf()
      coldJoinFetchSegment(e, mode) },
    stay,
  }

  action step = stepWith("sound")
  action stepPruneBeforeAvailable = stepWith("pruneBeforeAvailable")
  action stepStalePinRollback = stepWith("stalePinRollback")
  action stepUnverifiedMirrorReceipt = stepWith("unverifiedMirrorReceipt")
  action stepReleaseDeletesDirectly = stepWith("releaseDeletesDirectly")
  action stepForgeEmptyOnMissingSegment = stepWith("forgeEmptyOnMissingSegment")

  // ---- Safety invariants ----
  // 1. Physical deletion never occurs before availability policy (local copies + valid mirror receipts)
  //    is satisfied, nor if usable rollback generations would drop below MIN_ROLLBACK_GENS.
  val neverPruneBeforeAvailable: bool = all {
    EPOCHS.forall(e => physicallyDeleted.get(e) implies all {
      epochCertified.get(e),
      e < activeHeadEpoch,
      prunedLocalOk.get(e),
      prunedMirrorsOk.get(e),
      prunedRollbackCount.get(e) >= MIN_ROLLBACK_GENS,
    }),
    (activeHeadEpoch >= MIN_ROLLBACK_GENS implies
      retainedSupersededCount(genPresent, activeHeadEpoch) >= MIN_ROLLBACK_GENS),
  }

  // 2. Missing/withheld certified segments fail closed as FETCH_UNAVAILABLE, strictly distinct from
  //    uncommitted epochs (`FETCH_UNCOMMITTED`), and never silently forge empty history.
  val certifiedUnavailableDistinctFromUncommitted: bool =
    EPOCHS.forall(e => all {
      fetchOutcome.get(e) != FETCH_FORGED_EMPTY,
      fetchOutcome.get(e) == FETCH_UNAVAILABLE implies epochCertified.get(e),
      fetchOutcome.get(e) == FETCH_UNCOMMITTED implies not(epochCertified.get(e)),
      fetchOutcome.get(e) == FETCH_OK implies epochCertified.get(e),
    })

  // 3. Cold-joiner never accepts a stale/lowered bootstrap pin below trusted floor (G6/G24).
  val noStalePinRollback: bool = all {
    not(acceptedStalePin),
    (joinerAcceptedPin == NONE or joinerAcceptedPin >= joinerMaxAcceptedPin),
  }

  // 4. Phase 6b is sole physical deletion authority; releaseRollbackGeneration only updates logical
  //    release state, and invalid receipts are rejected with RECEIPT_INVALID before arithmetic.
  val phase6bSolePhysicalDeleter: bool = all {
    not(deletedByRelease),
    not(acceptedInvalidReceipt),
    EPOCHS.forall(e => physicallyDeleted.get(e) implies (phase6bAuthorized.get(e) and logicalReleased.get(e))),
  }

  val safety: bool = all {
    neverPruneBeforeAvailable,
    certifiedUnavailableDistinctFromUncommitted,
    noStalePinRollback,
    phase6bSolePhysicalDeleter,
  }

  // Inductive invariant (Apalache --inductive-invariant, maxSteps: 1): proves `safety` at ALL depths 0..inf.
  val inductiveSafety: bool = all {
    policyMinMirrors.in(Set(0, 1)),
    policyRev == 1,
    activeHeadEpoch.in(EPOCHS),
    headRev.in(Int),
    headRev >= 1,
    epochCertified.in(EPOCHS.setOfMaps(Bool)),
    genPresent.in(EPOCHS.setOfMaps(Bool)),
    localArchiveCopy.in(EPOCHS.setOfMaps(Bool)),
    mirrorCopy.in(FLAT_EM.setOfMaps(Bool)),
    mirrorReceipt.in(FLAT_EM.setOfMaps(Bool)),
    logicalReleased.in(EPOCHS.setOfMaps(Bool)),
    physicallyDeleted.in(EPOCHS.setOfMaps(Bool)),
    phase6bAuthorized.in(EPOCHS.setOfMaps(Bool)),
    deletedByRelease.in(Bool),
    acceptedInvalidReceipt.in(Bool),
    rejectedInvalidReceipts.in(Int),
    rejectedInvalidReceipts >= 0,
    prunedLocalOk.in(EPOCHS.setOfMaps(Bool)),
    prunedMirrorsOk.in(EPOCHS.setOfMaps(Bool)),
    prunedRollbackCount.in(EPOCHS.setOfMaps(0.to(MAX_EPOCHS))),
    trustedPinFloor.in(EPOCHS),
    joinerTrustedFloor.in(EPOCHS),
    joinerAcceptedPin.in(Set(NONE).union(EPOCHS)),
    joinerMaxAcceptedPin.in(Set(NONE).union(EPOCHS)),
    acceptedStalePin.in(Bool),
    fetchOutcome.in(EPOCHS.setOfMaps(Set(FETCH_NONE, FETCH_OK, FETCH_UNAVAILABLE, FETCH_UNCOMMITTED, FETCH_FORGED_EMPTY))),
    // Structural strengthening for induction:
    EPOCHS.forall(e => epochCertified.get(e) == (e <= activeHeadEpoch)),
    genPresent.get(activeHeadEpoch),
    EPOCHS.forall(e => e > activeHeadEpoch implies all {
      not(genPresent.get(e)),
      not(physicallyDeleted.get(e)),
      not(logicalReleased.get(e)),
      not(localArchiveCopy.get(e)),
    }),
    (activeHeadEpoch < MIN_ROLLBACK_GENS implies
      EPOCHS.forall(e => e < activeHeadEpoch implies genPresent.get(e))),
    trustedPinFloor == activeHeadEpoch,
    joinerTrustedFloor <= trustedPinFloor,
    ((joinerAcceptedPin == NONE) == (joinerMaxAcceptedPin == NONE)),
    (joinerAcceptedPin != NONE implies all {
      joinerAcceptedPin <= activeHeadEpoch,
      joinerMaxAcceptedPin <= activeHeadEpoch,
      joinerMaxAcceptedPin <= joinerTrustedFloor,
    }),
    safety,
  }

  // ---- Witnesses (non-vacuity) ----
  val reachedSafePhysicalPrune = EPOCHS.exists(e => physicallyDeleted.get(e))
  val reachedCertifiedUnavailable = EPOCHS.exists(e => fetchOutcome.get(e) == FETCH_UNAVAILABLE)
  val reachedRejectedInvalidReceipt = rejectedInvalidReceipts > 0
  val reachedColdJoinBootstrap = joinerAcceptedPin >= 1

  // ---- Deterministic unit runs ----
  run soundMirroredReleaseAndPhase6bPruneTest =
    initWith(1)
      .then(advanceEpoch) // head = 1
      .then(advanceEpoch) // head = 2
      .then(advanceEpoch) // head = 3 (3 superseded: 0, 1, 2 > MIN_ROLLBACK_GENS = 2)
      .then(submitMirrorReceipt(0, 0, false, "sound")) // invalid receipt -> RECEIPT_INVALID
      .then(submitMirrorReceipt(0, 0, true, "sound"))  // valid receipt on mirror 0
      .then(releaseRollbackGeneration(0, 4, 1, "sound"))
      .then(phase6bPhysicalDelete(0, "sound"))
      .expect(safety and physicallyDeleted.get(0) and rejectedInvalidReceipts == 1)

  run soundChurnAndCertifiedUnavailableTest =
    initWith(1)
      .then(advanceEpoch)
      .then(submitMirrorReceipt(0, 0, true, "sound"))
      .then(mirrorChurn(0, 0))
      .then(withholdLocalArchive(0))
      .then(coldJoinBootstrap(1, "sound"))
      .then(coldJoinFetchSegment(0, "sound"))
      .then(coldJoinFetchSegment(2, "sound"))
      .expect(safety and fetchOutcome.get(0) == FETCH_UNAVAILABLE and fetchOutcome.get(2) == FETCH_UNCOMMITTED)

  run pruneBeforeAvailableTest =
    initWith(1)
      .then(advanceEpoch)
      .then(phase6bPhysicalDelete(0, "pruneBeforeAvailable"))
      .expect(not(neverPruneBeforeAvailable))

  run stalePinRollbackTest =
    initWith(0)
      .then(advanceEpoch)
      .then(advanceEpoch)
      .then(syncJoinerFloor)
      .then(coldJoinBootstrap(0, "stalePinRollback"))
      .expect(not(noStalePinRollback))

  run unverifiedMirrorReceiptTest =
    initWith(1)
      .then(submitMirrorReceipt(0, 0, false, "unverifiedMirrorReceipt"))
      .expect(not(phase6bSolePhysicalDeleter))

  run releaseDeletesDirectlyTest =
    initWith(0)
      .then(advanceEpoch)
      .then(advanceEpoch)
      .then(advanceEpoch)
      .then(releaseRollbackGeneration(0, 4, 1, "releaseDeletesDirectly"))
      .expect(not(phase6bSolePhysicalDeleter))

  run forgeEmptyOnMissingSegmentTest =
    initWith(0)
      .then(withholdLocalArchive(0))
      .then(coldJoinBootstrap(0, "sound"))
      .then(coldJoinFetchSegment(0, "forgeEmptyOnMissingSegment"))
      .expect(not(certifiedUnavailableDistinctFromUncommitted))
}
