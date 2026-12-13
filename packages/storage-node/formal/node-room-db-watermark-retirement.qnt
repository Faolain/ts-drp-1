// -*- mode: Bluespec; -*-
//
// Model-first proof for Track 3c (Node SQLite Slice 14b Single-DB Watermark Retirement).
//
// Proves:
//   G5  - Durable store bytes are untrusted; cold reopen reverifies durable facts before trusting ledger state.
//   G8  - Watermark / ledger row alone is NEVER deletion authority.
//   G9  - Each physical owner rechecks its own monotone facts transactionally inside BEGIN IMMEDIATE before deletion.
//   G12 - Native SQLite BEGIN IMMEDIATE excludes concurrent writers while Step B executes.
//   G14/G15 - Single SQLite BEGIN IMMEDIATE synchronous=FULL transaction commits multi-owner retirement atomically
//             (old XOR new on SIGKILL at any point).
//   G16 - Strict durability (WAL + synchronous=FULL) everywhere.
//   G18 - Protected epochs (current head + two usable rollbacks) are never deleted.
//   G25 - Legacy 6-file directory fails closed with V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE; never dual authority.
module nodeRoomDbWatermarkRetirement {
  pure val OWNERS: Set[str] = Set("ahe", "snapshot", "journal", "issuance", "signing")
  pure val ALL_EPOCHS: Set[int] = Set(0, 1, 2)
  pure val PROTECTED_EPOCHS: Set[int] = Set(1, 2)
  pure val COLLECTIBLE_EPOCH: int = 0

  pure def uniformEpochs(epochs: Set[int]): str -> Set[int] =
    OWNERS.mapBy(_ => epochs)

  pure def uniformWatermark(mark: int): str -> int =
    OWNERS.mapBy(_ => mark)

  pure def uniformRecheck(checked: bool): str -> bool =
    OWNERS.mapBy(_ => checked)

  // Disk & directory state
  var legacySixFilePresent: bool
  var roomDbCreated: bool
  var roomDbSyncFull: bool
  var durableTampered: bool

  // Committed durable state in the single SQLite room database
  var ownerEpochs: str -> Set[int]
  var ownerWatermark: str -> int

  // Separate host floor database (Step A)
  var floorFencedThrough: int

  // In-memory session & verified-fact ledger state
  var sessionOpen: bool
  var ledgerVerified: bool
  var ledgerTrustedThrough: int
  var plannedDigestValid: bool
  var plannedThrough: int

  // Active SQLite BEGIN IMMEDIATE transaction (Step B)
  var txActive: bool
  var txStagedEpochs: str -> Set[int]
  var txStagedWatermark: str -> int
  var ownerFactRechecked: str -> bool

  // Violation flags (stay false in the clean protocol; triggered by mutants)
  var dualAuthorityOpened: bool
  var deletedWithoutVerifiedFacts: bool
  var deletedWithoutOwnerRecheck: bool
  var trustedAfterColdReopenWithoutVerify: bool
  var partialCrashObserved: bool
  var deletedProtectedEpoch: bool

  action init = all {
    legacySixFilePresent' = false,
    roomDbCreated' = false,
    roomDbSyncFull' = false,
    durableTampered' = false,
    ownerEpochs' = uniformEpochs(ALL_EPOCHS),
    ownerWatermark' = uniformWatermark(-1),
    floorFencedThrough' = -1,
    sessionOpen' = false,
    ledgerVerified' = false,
    ledgerTrustedThrough' = -1,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    txActive' = false,
    txStagedEpochs' = uniformEpochs(ALL_EPOCHS),
    txStagedWatermark' = uniformWatermark(-1),
    ownerFactRechecked' = uniformRecheck(false),
    dualAuthorityOpened' = false,
    deletedWithoutVerifiedFacts' = false,
    deletedWithoutOwnerRecheck' = false,
    trustedAfterColdReopenWithoutVerify' = false,
    partialCrashObserved' = false,
    deletedProtectedEpoch' = false,
  }

  // A directory may already contain a legacy 6-file room before single-DB mode is attempted.
  action seedLegacySixFile = all {
    not(roomDbCreated),
    not(sessionOpen),
    not(legacySixFilePresent),
    legacySixFilePresent' = true,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    plannedDigestValid' = plannedDigestValid,
    plannedThrough' = plannedThrough,
    txActive' = txActive,
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    ownerFactRechecked' = ownerFactRechecked,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // Clean open: refuses legacy 6-file directory fail-closed (G25); cold open starts unverified (G5).
  action openRoomDb = all {
    not(sessionOpen),
    not(txActive),
    if (legacySixFilePresent) all {
      // Fail closed with V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE; zero files created.
      roomDbCreated' = roomDbCreated,
      roomDbSyncFull' = roomDbSyncFull,
      sessionOpen' = false,
    } else all {
      roomDbCreated' = true,
      roomDbSyncFull' = true,
      sessionOpen' = true,
    },
    legacySixFilePresent' = legacySixFilePresent,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    ledgerVerified' = false,
    ledgerTrustedThrough' = -1,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    txActive' = false,
    txStagedEpochs' = ownerEpochs,
    txStagedWatermark' = ownerWatermark,
    ownerFactRechecked' = uniformRecheck(false),
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // G5: Cold reopen reverifies durable facts before trusting ledger state.
  action verifyOnOpen = all {
    sessionOpen,
    not(ledgerVerified),
    not(txActive),
    if (durableTampered) all {
      // Fail closed on tampered durable bytes.
      sessionOpen' = false,
      ledgerVerified' = false,
      ledgerTrustedThrough' = -1,
    } else all {
      sessionOpen' = true,
      ledgerVerified' = true,
      ledgerTrustedThrough' = COLLECTIBLE_EPOCH,
    },
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    txActive' = false,
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    ownerFactRechecked' = uniformRecheck(false),
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // Step 1 read-only plan over verified facts (no writes).
  action planDecision = all {
    sessionOpen,
    ledgerVerified,
    not(txActive),
    not(durableTampered),
    ledgerTrustedThrough == COLLECTIBLE_EPOCH,
    ownerWatermark.get("ahe") < COLLECTIBLE_EPOCH,
    plannedDigestValid' = true,
    plannedThrough' = COLLECTIBLE_EPOCH,
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    txActive' = txActive,
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    ownerFactRechecked' = ownerFactRechecked,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // Step A: separate floor DB records monotone fence before any room write.
  action fenceFloorStepA = all {
    sessionOpen,
    ledgerVerified,
    plannedDigestValid,
    not(txActive),
    plannedThrough > floorFencedThrough,
    floorFencedThrough' = plannedThrough,
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    plannedDigestValid' = plannedDigestValid,
    plannedThrough' = plannedThrough,
    txActive' = txActive,
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    ownerFactRechecked' = ownerFactRechecked,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // Step B begin: native SQLite BEGIN IMMEDIATE on the single room DB (G12, G16).
  action beginApplyStepB = all {
    sessionOpen,
    ledgerVerified,
    plannedDigestValid,
    floorFencedThrough == plannedThrough,
    plannedThrough == COLLECTIBLE_EPOCH,
    not(txActive),
    roomDbSyncFull,
    txActive' = true,
    txStagedEpochs' = ownerEpochs,
    txStagedWatermark' = ownerWatermark,
    ownerFactRechecked' = uniformRecheck(false),
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    plannedDigestValid' = plannedDigestValid,
    plannedThrough' = plannedThrough,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // G9: Inside BEGIN IMMEDIATE, each physical owner rechecks its own monotone facts & digest before staging its delete.
  action recheckOwnerInTx(owner: str): bool = all {
    txActive,
    owner.in(OWNERS),
    not(ownerFactRechecked.get(owner)),
    if (durableTampered or plannedThrough > ledgerTrustedThrough or plannedThrough.in(PROTECTED_EPOCHS)) all {
      // Fail closed & roll back whole transaction with zero writes.
      txActive' = false,
      plannedDigestValid' = false,
      plannedThrough' = -1,
      txStagedEpochs' = ownerEpochs,
      txStagedWatermark' = ownerWatermark,
      ownerFactRechecked' = uniformRecheck(false),
    } else all {
      txActive' = true,
      plannedDigestValid' = plannedDigestValid,
      plannedThrough' = plannedThrough,
      txStagedEpochs' = txStagedEpochs.set(owner, txStagedEpochs.get(owner).exclude(Set(plannedThrough))),
      txStagedWatermark' = txStagedWatermark.set(owner, plannedThrough),
      ownerFactRechecked' = ownerFactRechecked.set(owner, true),
    },
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // Step B commit: ONE atomic SQLite synchronous=FULL COMMIT applies all 5 owners' deletes + watermarks together.
  action commitApplyStepB = all {
    txActive,
    roomDbSyncFull,
    not(durableTampered),
    ledgerVerified,
    OWNERS.forall(o => ownerFactRechecked.get(o)),
    ownerEpochs' = txStagedEpochs,
    ownerWatermark' = txStagedWatermark,
    txActive' = false,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    ownerFactRechecked' = uniformRecheck(false),
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // SIGKILL at any point: SQLite WAL rolls back any uncommitted BEGIN IMMEDIATE; volatile session/ledger vanishes.
  action crashSigkill = all {
    sessionOpen or txActive,
    sessionOpen' = false,
    ledgerVerified' = false,
    ledgerTrustedThrough' = -1,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    txActive' = false,
    txStagedEpochs' = ownerEpochs,
    txStagedWatermark' = ownerWatermark,
    ownerFactRechecked' = uniformRecheck(false),
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  // Adversary tampers durable bytes on disk outside BEGIN IMMEDIATE (G12 prevents tampering during active tx).
  action tamperDurableOnDisk = all {
    roomDbCreated,
    not(txActive),
    not(durableTampered),
    durableTampered' = true,
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    plannedDigestValid' = plannedDigestValid,
    plannedThrough' = plannedThrough,
    txActive' = txActive,
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    ownerFactRechecked' = ownerFactRechecked,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  action step = any {
    seedLegacySixFile,
    openRoomDb,
    verifyOnOpen,
    planDecision,
    fenceFloorStepA,
    beginApplyStepB,
    nondet o = OWNERS.oneOf()
    recheckOwnerInTx(o),
    commitApplyStepB,
    crashSigkill,
    tamperDurableOnDisk,
  }

  // =========================================================================
  // Mutants (must violate their respective invariants in PR & Apalache!)
  // =========================================================================

  // Mutant 1 (G5/G8): Trusts durable watermark / unverified ledger after cold reopen as deletion authority.
  action mutantWatermarkAsAuthority = all {
    sessionOpen,
    not(ledgerVerified),
    not(txActive),
    ownerEpochs' = uniformEpochs(ALL_EPOCHS.exclude(Set(COLLECTIBLE_EPOCH))),
    ownerWatermark' = uniformWatermark(COLLECTIBLE_EPOCH),
    deletedWithoutVerifiedFacts' = true,
    trustedAfterColdReopenWithoutVerify' = true,
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    plannedDigestValid' = plannedDigestValid,
    plannedThrough' = plannedThrough,
    txActive' = txActive,
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    ownerFactRechecked' = ownerFactRechecked,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  action stepWatermarkAsAuthority = any {
    step,
    mutantWatermarkAsAuthority,
  }

  // Mutant 2 (G9): Commits Step B without every physical owner rechecking its own facts inside BEGIN IMMEDIATE.
  action mutantSkipOwnerRecheck = all {
    txActive,
    roomDbSyncFull,
    not(OWNERS.forall(o => ownerFactRechecked.get(o))),
    ownerEpochs' = uniformEpochs(ALL_EPOCHS.exclude(Set(plannedThrough))),
    ownerWatermark' = uniformWatermark(plannedThrough),
    txActive' = false,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    deletedWithoutOwnerRecheck' = true,
    ownerFactRechecked' = uniformRecheck(false),
    txStagedEpochs' = txStagedEpochs,
    txStagedWatermark' = txStagedWatermark,
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    floorFencedThrough' = floorFencedThrough,
    sessionOpen' = sessionOpen,
    ledgerVerified' = ledgerVerified,
    ledgerTrustedThrough' = ledgerTrustedThrough,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  action stepSkipOwnerRecheck = any {
    step,
    mutantSkipOwnerRecheck,
  }

  // Mutant 3 (G14/G15): Writes owner deletions non-atomically (one owner at a time) so SIGKILL leaves partial delete.
  action mutantPartialDeleteOnCrash = all {
    txActive,
    ownerFactRechecked.get("ahe"),
    not(ownerFactRechecked.get("signing")),
    ownerEpochs' = ownerEpochs.set("ahe", ownerEpochs.get("ahe").exclude(Set(plannedThrough))),
    ownerWatermark' = ownerWatermark.set("ahe", plannedThrough),
    partialCrashObserved' = true,
    sessionOpen' = false,
    ledgerVerified' = false,
    ledgerTrustedThrough' = -1,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    txActive' = false,
    txStagedEpochs' = ownerEpochs,
    txStagedWatermark' = ownerWatermark,
    ownerFactRechecked' = uniformRecheck(false),
    legacySixFilePresent' = legacySixFilePresent,
    roomDbCreated' = roomDbCreated,
    roomDbSyncFull' = roomDbSyncFull,
    durableTampered' = durableTampered,
    floorFencedThrough' = floorFencedThrough,
    dualAuthorityOpened' = dualAuthorityOpened,
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  action stepPartialDeleteOnCrash = any {
    step,
    mutantPartialDeleteOnCrash,
  }

  // Mutant 4 (G25): Opens single-DB room mode on a directory with existing legacy 6-file stores without refusing.
  action mutantOpenLegacyWithoutRefusal = all {
    legacySixFilePresent,
    not(sessionOpen),
    roomDbCreated' = true,
    roomDbSyncFull' = true,
    sessionOpen' = true,
    dualAuthorityOpened' = true,
    legacySixFilePresent' = legacySixFilePresent,
    durableTampered' = durableTampered,
    ownerEpochs' = ownerEpochs,
    ownerWatermark' = ownerWatermark,
    floorFencedThrough' = floorFencedThrough,
    ledgerVerified' = false,
    ledgerTrustedThrough' = -1,
    plannedDigestValid' = false,
    plannedThrough' = -1,
    txActive' = false,
    txStagedEpochs' = ownerEpochs,
    txStagedWatermark' = ownerWatermark,
    ownerFactRechecked' = uniformRecheck(false),
    deletedWithoutVerifiedFacts' = deletedWithoutVerifiedFacts,
    deletedWithoutOwnerRecheck' = deletedWithoutOwnerRecheck,
    trustedAfterColdReopenWithoutVerify' = trustedAfterColdReopenWithoutVerify,
    partialCrashObserved' = partialCrashObserved,
    deletedProtectedEpoch' = deletedProtectedEpoch,
  }

  action stepOpenLegacyWithoutRefusal = any {
    step,
    mutantOpenLegacyWithoutRefusal,
  }

  // =========================================================================
  // Safety Invariants & Inductive Invariant
  // =========================================================================

  val invNoWatermarkAsAuthority: bool = not(deletedWithoutVerifiedFacts)
  val invColdReopenReverifies: bool = not(trustedAfterColdReopenWithoutVerify)
  val invOwnerRecheckBeforeDelete: bool = not(deletedWithoutOwnerRecheck)
  val invAtomicOldXorNew: bool = and {
    not(partialCrashObserved),
    OWNERS.forall(o1 => OWNERS.forall(o2 =>
      ownerWatermark.get(o1) == ownerWatermark.get(o2) and
      ownerEpochs.get(o1) == ownerEpochs.get(o2)
    )),
  }
  val invNoDualAuthority: bool = not(dualAuthorityOpened) and not(legacySixFilePresent and roomDbCreated)
  val invStrictDurability: bool = roomDbCreated implies roomDbSyncFull
  val invProtectedNeverDeleted: bool = and {
    not(deletedProtectedEpoch),
    OWNERS.forall(o => PROTECTED_EPOCHS.subseteq(ownerEpochs.get(o))),
  }

  val safety: bool = and {
    invNoWatermarkAsAuthority,
    invColdReopenReverifies,
    invOwnerRecheckBeforeDelete,
    invAtomicOldXorNew,
    invNoDualAuthority,
    invStrictDurability,
    invProtectedNeverDeleted,
  }

  pure val BOOL_SET: Set[bool] = Set(false, true)
  pure val MARK_SET: Set[int] = Set(-1, COLLECTIBLE_EPOCH)
  pure val EPOCH_SETS: Set[Set[int]] = Set(ALL_EPOCHS, PROTECTED_EPOCHS)

  val typeOK: bool = and {
    legacySixFilePresent.in(BOOL_SET),
    roomDbCreated.in(BOOL_SET),
    roomDbSyncFull.in(BOOL_SET),
    durableTampered.in(BOOL_SET),
    ownerEpochs.in(OWNERS.setOfMaps(EPOCH_SETS)),
    ownerWatermark.in(OWNERS.setOfMaps(MARK_SET)),
    floorFencedThrough.in(MARK_SET),
    sessionOpen.in(BOOL_SET),
    ledgerVerified.in(BOOL_SET),
    ledgerTrustedThrough.in(MARK_SET),
    plannedDigestValid.in(BOOL_SET),
    plannedThrough.in(MARK_SET),
    txActive.in(BOOL_SET),
    txStagedEpochs.in(OWNERS.setOfMaps(EPOCH_SETS)),
    txStagedWatermark.in(OWNERS.setOfMaps(MARK_SET)),
    ownerFactRechecked.in(OWNERS.setOfMaps(BOOL_SET)),
    dualAuthorityOpened == false,
    deletedWithoutVerifiedFacts == false,
    deletedWithoutOwnerRecheck == false,
    trustedAfterColdReopenWithoutVerify == false,
    partialCrashObserved == false,
    deletedProtectedEpoch == false,
  }

  val inductiveSafety: bool = and {
    typeOK,
    safety,
    sessionOpen implies (roomDbCreated and roomDbSyncFull and not(legacySixFilePresent)),
    ledgerVerified implies (sessionOpen and ledgerTrustedThrough == COLLECTIBLE_EPOCH),
    plannedDigestValid implies (sessionOpen and ledgerVerified and plannedThrough == COLLECTIBLE_EPOCH),
    txActive implies (
      sessionOpen and
      ledgerVerified and
      plannedDigestValid and
      roomDbSyncFull and
      plannedThrough == COLLECTIBLE_EPOCH and
      floorFencedThrough == COLLECTIBLE_EPOCH and
      OWNERS.forall(o =>
        if (ownerFactRechecked.get(o))
          txStagedWatermark.get(o) == COLLECTIBLE_EPOCH and
          txStagedEpochs.get(o) == ownerEpochs.get(o).exclude(Set(COLLECTIBLE_EPOCH))
        else
          txStagedWatermark.get(o) == ownerWatermark.get(o) and
          txStagedEpochs.get(o) == ownerEpochs.get(o)
      )
    ),
    OWNERS.forall(o =>
      (ownerWatermark.get(o) == -1 and ownerEpochs.get(o) == ALL_EPOCHS) or
      (ownerWatermark.get(o) == COLLECTIBLE_EPOCH and ownerEpochs.get(o) == PROTECTED_EPOCHS)
    ),
    (not(roomDbCreated)) implies (not(durableTampered)),
  }

  // Witnesses (non-vacuity)
  val witnessAtomicCommit: bool =
    OWNERS.forall(o => ownerWatermark.get(o) == COLLECTIBLE_EPOCH and ownerEpochs.get(o) == PROTECTED_EPOCHS)

  val witnessLegacyRefused: bool =
    legacySixFilePresent and not(roomDbCreated) and not(sessionOpen)

  val witnessTamperBlocked: bool =
    durableTampered and not(sessionOpen) and not(txActive)

  // Deterministic run tests
  run happySingleTxRetirementTest =
    init
      .then(openRoomDb)
      .then(verifyOnOpen)
      .then(planDecision)
      .then(fenceFloorStepA)
      .then(beginApplyStepB)
      .then(recheckOwnerInTx("snapshot"))
      .then(recheckOwnerInTx("journal"))
      .then(recheckOwnerInTx("signing"))
      .then(recheckOwnerInTx("ahe"))
      .then(recheckOwnerInTx("issuance"))
      .then(commitApplyStepB)
      .expect(safety and witnessAtomicCommit)

  run midTxSigkillRollsBackAtomicallyTest =
    init
      .then(openRoomDb)
      .then(verifyOnOpen)
      .then(planDecision)
      .then(fenceFloorStepA)
      .then(beginApplyStepB)
      .then(recheckOwnerInTx("snapshot"))
      .then(recheckOwnerInTx("ahe"))
      .then(crashSigkill)
      .expect(safety and OWNERS.forall(o => ownerWatermark.get(o) == -1 and ownerEpochs.get(o) == ALL_EPOCHS))

  run legacySixFileRefusedTest =
    init
      .then(seedLegacySixFile)
      .then(openRoomDb)
      .expect(safety and witnessLegacyRefused)

  run tamperRefusedOnReopenTest =
    init
      .then(openRoomDb)
      .then(crashSigkill)
      .then(tamperDurableOnDisk)
      .then(openRoomDb)
      .then(verifyOnOpen)
      .expect(safety and witnessTamperBlocked)

  run mutantWatermarkAsAuthorityViolatesTest =
    init
      .then(openRoomDb)
      .then(mutantWatermarkAsAuthority)
      .expect(not(invNoWatermarkAsAuthority) and not(invColdReopenReverifies))

  run mutantSkipOwnerRecheckViolatesTest =
    init
      .then(openRoomDb)
      .then(verifyOnOpen)
      .then(planDecision)
      .then(fenceFloorStepA)
      .then(beginApplyStepB)
      .then(recheckOwnerInTx("ahe"))
      .then(mutantSkipOwnerRecheck)
      .expect(not(invOwnerRecheckBeforeDelete))

  run mutantPartialDeleteOnCrashViolatesTest =
    init
      .then(openRoomDb)
      .then(verifyOnOpen)
      .then(planDecision)
      .then(fenceFloorStepA)
      .then(beginApplyStepB)
      .then(recheckOwnerInTx("ahe"))
      .then(mutantPartialDeleteOnCrash)
      .expect(not(invAtomicOldXorNew))

  run mutantOpenLegacyWithoutRefusalViolatesTest =
    init
      .then(seedLegacySixFile)
      .then(mutantOpenLegacyWithoutRefusal)
      .expect(not(invNoDualAuthority))
}
