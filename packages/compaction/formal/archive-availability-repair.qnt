// Phase 7b / 7b-r formal model: k-of-n mirror availability policy, profile-agnostic signed
// availability receipts (`archive-availability-receipt-v1`), and bounded Merkle-verified repair loop.
//
// Models `packages/compaction/src/archive-availability.ts`:
//   - `ArchiveAvailabilityPolicy` (`minReplicas` = k, `targetReplicas` = n, `receiptTtlMs`,
//     `maxRepairBytesPerPass` / bounded repairs per pass);
//   - `signArchiveAvailabilityReceipt` / `verifyArchiveAvailabilityReceipt` (7b-r): a receipt is
//     accepted ONLY if validly signed by an authorized mirror over exact
//     `(roomId, archiveRootDigest, epochRange, expiry)` and strictly unexpired (`expiresAt > now`);
//     forged, unauthorized, expired, wrong-room, wrong-root, or wrong-range receipts fail closed;
//   - `ArchiveMirrorRepairController`: detects missing or corrupted local segments via digest-only
//     integrity verification (`verifyArchiveSegmentIntegrityFast`: RFC 9162 Merkle inclusion against
//     the pinned `archiveRootDigest`, exact `descriptorDigest`, every `chunkDigest`, and `payloadDigest`,
//     without decoding inner vertices), fetches replacements from mirrors within per-pass repair
//     budget, verifies exact Merkle/digest integrity before installing, and rejects any tampered
//     proof, descriptor, chunk, or payload without overwriting local state.
//
// Apalache-friendly encoding:
//   - Flat fixed-domain maps with constant-index lookups (zero symbolic-index mapBy, zero nonlinear ops);
//   - Proved unboundedly for all depths via Apalache `--inductive-invariant` (`inductiveSafety`),
//     plus 5 `expect: "violation"` mutants in both PR simulation and Nightly Apalache verify.
//
// Invariants:
//   onlyValidReceiptsAccepted - no forged, unauthorized, wrong-room, wrong-root, or wrong-range
//                               receipt is ever accepted into the mirror receipt table;
//   activeQuorumStrictlyFresh - every receipt counted toward k-of-n availability quorum is validly
//                               signed, exact-bound, and strictly unexpired (`expiresAt > now`);
//   repairOnlyMerkleVerified  - repair never installs unverified or corrupt bytes into local storage;
//   repairPassBounded         - repairs executed in one repair pass never exceed `MAX_REPAIR_BUDGET`;
//   digestAuditDetectsAllTamper - digest-only local mirror audit strictly rejects tampered proof,
//                                 descriptor, chunk, or payload bytes without inner vertex decode.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   forgedReceipt                   - accepts a receipt whose Ed25519 signature or mirror authorization failed;
//   wrongRootOrExpiredReceipt       - accepts a receipt with a mismatched archiveRootDigest or expired timestamp;
//   skipMerkleVerifyOnRepair        - installs a mirror repair payload without verifying Merkle inclusion;
//   unboundedRepair                 - ignores per-pass repair budget ceiling during a repair pass;
//   skipChunkOrPayloadDigestOnAudit - checks only Merkle proof + descriptor digest while skipping chunk/payload
//                                     digests during fast digest-only audit/repair.
module archiveAvailabilityRepair {
  pure val PINNED_ROOM = 1
  pure val OTHER_ROOM = 2
  pure val ROOMS = Set(PINNED_ROOM, OTHER_ROOM)

  pure val ROOT_PINNED = 10
  pure val ROOT_WRONG = 20
  pure val ROOTS = Set(ROOT_PINNED, ROOT_WRONG)

  pure val NUM_SEGS = 2
  pure val SEGS = Set(0, 1)
  pure val NUM_MIRRORS = 3
  pure val MIRRORS = Set(0, 1, 2)
  pure val MIRRORS_LIST = [0, 1, 2]
  pure val FLAT_MS = 0.to(NUM_MIRRORS * NUM_SEGS - 1)

  pure val MIN_REPLICAS = 2
  pure val MAX_REPAIR_BUDGET = 1
  pure val MAX_TIME = 4
  pure val RECEIPT_TTL = 2

  pure val SEG_MISSING = 0
  pure val SEG_VALID = 1
  pure val SEG_CORRUPT_PROOF = 2
  pure val SEG_CORRUPT_DESC = 3
  pure val SEG_CORRUPT_CHUNK = 4
  pure val SEG_CORRUPT_PAYLOAD = 5
  pure val SEG_CORRUPT = SEG_CORRUPT_CHUNK
  pure val SEG_CORRUPT_STATES = Set(SEG_CORRUPT_PROOF, SEG_CORRUPT_DESC, SEG_CORRUPT_CHUNK, SEG_CORRUPT_PAYLOAD)
  pure val SEG_DEGRADED_STATES = Set(SEG_MISSING, SEG_CORRUPT_PROOF, SEG_CORRUPT_DESC, SEG_CORRUPT_CHUNK, SEG_CORRUPT_PAYLOAD)
  pure val SEG_STATES = Set(SEG_MISSING, SEG_VALID, SEG_CORRUPT_PROOF, SEG_CORRUPT_DESC, SEG_CORRUPT_CHUNK, SEG_CORRUPT_PAYLOAD)

  var now: int
  var localSeg: int -> int
  var mirrorSeg: int -> int

  // Accepted 7b-r availability receipts keyed by authorized mirror id.
  var receiptPresent: int -> bool
  var receiptSigOk: int -> bool
  var receiptAuthOk: int -> bool
  var receiptRoom: int -> int
  var receiptRoot: int -> int
  var receiptRangeOk: int -> bool
  var receiptExpiry: int -> int

  // Bounded repair pass state and ghost audit flags.
  var repairsThisPass: int
  var acceptedInvalidReceipt: bool
  var acceptedCorruptRepair: bool
  var missedTamperOnAudit: bool
  var rejectedInvalidReceipts: int
  var rejectedCorruptRepairs: int
  var detectedCorruptAudits: int
  var completedRepairs: int

  // Digest-only verification checks Merkle proof + descriptorDigest + every chunkDigest + payloadDigest.
  pure def digestOnlyVerify(mode: str, segState: int): bool =
    if (mode == "skipChunkOrPayloadDigestOnAudit")
      (segState == SEG_VALID or segState == SEG_CORRUPT_CHUNK or segState == SEG_CORRUPT_PAYLOAD)
    else
      segState == SEG_VALID

  pure def receiptRecordValid(
    present: int -> bool,
    sigOk: int -> bool,
    authOk: int -> bool,
    room: int -> int,
    root: int -> int,
    rangeOk: int -> bool,
    expiry: int -> int,
    t: int,
    m: int
  ): bool = all {
    present.get(m),
    sigOk.get(m),
    authOk.get(m),
    room.get(m) == PINNED_ROOM,
    root.get(m) == ROOT_PINNED,
    rangeOk.get(m),
    expiry.get(m) > t,
  }

  pure def activeFreshReceiptCount(
    present: int -> bool,
    sigOk: int -> bool,
    authOk: int -> bool,
    room: int -> int,
    root: int -> int,
    rangeOk: int -> bool,
    expiry: int -> int,
    t: int
  ): int =
    MIRRORS_LIST.foldl(0, (acc, m) =>
      if (receiptRecordValid(present, sigOk, authOk, room, root, rangeOk, expiry, t, m)) acc + 1 else acc
    )

  action init = all {
    now' = 0,
    localSeg' = SEGS.mapBy(_ => SEG_VALID),
    mirrorSeg' = FLAT_MS.mapBy(_ => SEG_VALID),
    receiptPresent' = MIRRORS.mapBy(_ => false),
    receiptSigOk' = MIRRORS.mapBy(_ => false),
    receiptAuthOk' = MIRRORS.mapBy(_ => false),
    receiptRoom' = MIRRORS.mapBy(_ => PINNED_ROOM),
    receiptRoot' = MIRRORS.mapBy(_ => ROOT_PINNED),
    receiptRangeOk' = MIRRORS.mapBy(_ => false),
    receiptExpiry' = MIRRORS.mapBy(_ => 0),
    repairsThisPass' = 0,
    acceptedInvalidReceipt' = false,
    acceptedCorruptRepair' = false,
    missedTamperOnAudit' = false,
    rejectedInvalidReceipts' = 0,
    rejectedCorruptRepairs' = 0,
    detectedCorruptAudits' = 0,
    completedRepairs' = 0,
  }

  // Advance logical clock; receipts whose expiry <= now' become stale.
  action advanceClock = all {
    now < MAX_TIME,
    now' = now + 1,
    localSeg' = localSeg,
    mirrorSeg' = mirrorSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    repairsThisPass' = repairsThisPass,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    detectedCorruptAudits' = detectedCorruptAudits,
    completedRepairs' = completedRepairs,
  }

  // Begin a fresh bounded repair pass.
  action startNewRepairPass = all {
    repairsThisPass > 0,
    repairsThisPass' = 0,
    now' = now,
    localSeg' = localSeg,
    mirrorSeg' = mirrorSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    detectedCorruptAudits' = detectedCorruptAudits,
    completedRepairs' = completedRepairs,
  }

  // Degrade a local segment (missing or tampered proof/descriptor/chunk/payload) so audit/repair must detect & heal it.
  action degradeLocalSegment(s: int, newState: int): bool = all {
    s.in(SEGS),
    newState.in(SEG_DEGRADED_STATES),
    localSeg.get(s) != newState,
    localSeg' = localSeg.set(s, newState),
    now' = now,
    mirrorSeg' = mirrorSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    repairsThisPass' = repairsThisPass,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    detectedCorruptAudits' = detectedCorruptAudits,
    completedRepairs' = completedRepairs,
  }

  // Digest-only local mirror integrity audit (`verifyArchiveSegmentIntegrityFast`).
  action auditLocalSegment(mode: str, s: int): bool = all {
    s.in(SEGS),
    localSeg.get(s) != SEG_MISSING,
    val st = localSeg.get(s)
    val passed = digestOnlyVerify(mode, st)
    if (passed) all {
      missedTamperOnAudit' = (missedTamperOnAudit or st != SEG_VALID),
      detectedCorruptAudits' = detectedCorruptAudits,
    } else all {
      missedTamperOnAudit' = missedTamperOnAudit,
      detectedCorruptAudits' = if (detectedCorruptAudits < 3) detectedCorruptAudits + 1 else detectedCorruptAudits,
    },
    now' = now,
    localSeg' = localSeg,
    mirrorSeg' = mirrorSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    repairsThisPass' = repairsThisPass,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    completedRepairs' = completedRepairs,
  }

  // Mirror churn: mirror m loses, corrupts, or recovers segment s.
  action churnMirrorSegment(m: int, s: int, newState: int): bool = all {
    m.in(MIRRORS),
    s.in(SEGS),
    newState.in(SEG_STATES),
    val idx = m * NUM_SEGS + s
    all {
      mirrorSeg.get(idx) != newState,
      mirrorSeg' = mirrorSeg.set(idx, newState),
    },
    now' = now,
    localSeg' = localSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    repairsThisPass' = repairsThisPass,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    detectedCorruptAudits' = detectedCorruptAudits,
    completedRepairs' = completedRepairs,
  }

  // Submit a candidate 7b-r signed availability receipt from mirror m.
  action submitReceipt(
    mode: str,
    m: int,
    room: int,
    root: int,
    rangeOk: bool,
    sigOk: bool,
    authOk: bool,
    expiresAt: int
  ): bool = all {
    m.in(MIRRORS),
    room.in(ROOMS),
    root.in(ROOTS),
    expiresAt.in(0.to(MAX_TIME + RECEIPT_TTL)),
    val strictlyValid = (sigOk and authOk and room == PINNED_ROOM and root == ROOT_PINNED and rangeOk and expiresAt > now and expiresAt <= now + RECEIPT_TTL)
    val acceptedByMode =
      if (mode == "forgedReceipt")
        (room == PINNED_ROOM and root == ROOT_PINNED and rangeOk and expiresAt > now and expiresAt <= now + RECEIPT_TTL)
      else if (mode == "wrongRootOrExpiredReceipt")
        (sigOk and authOk and room == PINNED_ROOM and rangeOk)
      else
        strictlyValid
    if (acceptedByMode) all {
      receiptPresent' = receiptPresent.set(m, true),
      receiptSigOk' = receiptSigOk.set(m, sigOk),
      receiptAuthOk' = receiptAuthOk.set(m, authOk),
      receiptRoom' = receiptRoom.set(m, room),
      receiptRoot' = receiptRoot.set(m, root),
      receiptRangeOk' = receiptRangeOk.set(m, rangeOk),
      receiptExpiry' = receiptExpiry.set(m, expiresAt),
      acceptedInvalidReceipt' = (acceptedInvalidReceipt or not(strictlyValid)),
      rejectedInvalidReceipts' = rejectedInvalidReceipts,
    } else all {
      receiptPresent' = receiptPresent,
      receiptSigOk' = receiptSigOk,
      receiptAuthOk' = receiptAuthOk,
      receiptRoom' = receiptRoom,
      receiptRoot' = receiptRoot,
      receiptRangeOk' = receiptRangeOk,
      receiptExpiry' = receiptExpiry,
      acceptedInvalidReceipt' = acceptedInvalidReceipt,
      rejectedInvalidReceipts' = if (rejectedInvalidReceipts < 3) rejectedInvalidReceipts + 1 else rejectedInvalidReceipts,
    },
    now' = now,
    localSeg' = localSeg,
    mirrorSeg' = mirrorSeg,
    repairsThisPass' = repairsThisPass,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    detectedCorruptAudits' = detectedCorruptAudits,
    completedRepairs' = completedRepairs,
  }

  // Repair a missing or corrupted local segment s by fetching from mirror m and verifying Merkle + digest chain.
  action repairSegmentFromMirror(mode: str, s: int, m: int): bool = all {
    s.in(SEGS),
    m.in(MIRRORS),
    localSeg.get(s) != SEG_VALID,
    (mode == "unboundedRepair" or repairsThisPass < MAX_REPAIR_BUDGET),
    repairsThisPass < MAX_REPAIR_BUDGET + 2,
    val candidate = mirrorSeg.get(m * NUM_SEGS + s)
    all {
      candidate != SEG_MISSING,
      if (candidate == SEG_VALID) all {
        localSeg' = localSeg.set(s, SEG_VALID),
        repairsThisPass' = repairsThisPass + 1,
        completedRepairs' = if (completedRepairs < 3) completedRepairs + 1 else completedRepairs,
        acceptedCorruptRepair' = acceptedCorruptRepair,
        rejectedCorruptRepairs' = rejectedCorruptRepairs,
      } else if (mode == "skipMerkleVerifyOnRepair" or digestOnlyVerify(mode, candidate)) all {
        localSeg' = localSeg.set(s, candidate),
        repairsThisPass' = repairsThisPass + 1,
        completedRepairs' = completedRepairs,
        acceptedCorruptRepair' = true,
        rejectedCorruptRepairs' = rejectedCorruptRepairs,
      } else all {
        localSeg' = localSeg,
        repairsThisPass' = repairsThisPass,
        completedRepairs' = completedRepairs,
        acceptedCorruptRepair' = acceptedCorruptRepair,
        rejectedCorruptRepairs' = if (rejectedCorruptRepairs < 3) rejectedCorruptRepairs + 1 else rejectedCorruptRepairs,
      },
    },
    now' = now,
    mirrorSeg' = mirrorSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    detectedCorruptAudits' = detectedCorruptAudits,
  }

  action stay = all {
    now' = now,
    localSeg' = localSeg,
    mirrorSeg' = mirrorSeg,
    receiptPresent' = receiptPresent,
    receiptSigOk' = receiptSigOk,
    receiptAuthOk' = receiptAuthOk,
    receiptRoom' = receiptRoom,
    receiptRoot' = receiptRoot,
    receiptRangeOk' = receiptRangeOk,
    receiptExpiry' = receiptExpiry,
    repairsThisPass' = repairsThisPass,
    acceptedInvalidReceipt' = acceptedInvalidReceipt,
    acceptedCorruptRepair' = acceptedCorruptRepair,
    missedTamperOnAudit' = missedTamperOnAudit,
    rejectedInvalidReceipts' = rejectedInvalidReceipts,
    rejectedCorruptRepairs' = rejectedCorruptRepairs,
    detectedCorruptAudits' = detectedCorruptAudits,
    completedRepairs' = completedRepairs,
  }

  action stepWith(mode: str): bool = any {
    advanceClock,
    startNewRepairPass,
    { nondet s = SEGS.oneOf()
      nondet st = SEG_DEGRADED_STATES.oneOf()
      degradeLocalSegment(s, st) },
    { nondet s = SEGS.oneOf()
      auditLocalSegment(mode, s) },
    { nondet m = MIRRORS.oneOf()
      nondet s = SEGS.oneOf()
      nondet st = SEG_STATES.oneOf()
      churnMirrorSegment(m, s, st) },
    { nondet m = MIRRORS.oneOf()
      submitReceipt(mode, m, PINNED_ROOM, ROOT_PINNED, true, true, true, now + RECEIPT_TTL) },
    { nondet m = MIRRORS.oneOf()
      nondet room = ROOMS.oneOf()
      nondet root = ROOTS.oneOf()
      nondet rangeOk = Bool.oneOf()
      nondet sigOk = Bool.oneOf()
      nondet authOk = Bool.oneOf()
      nondet exp = 0.to(MAX_TIME + RECEIPT_TTL).oneOf()
      submitReceipt(mode, m, room, root, rangeOk, sigOk, authOk, exp) },
    { nondet s = SEGS.oneOf()
      nondet m = MIRRORS.oneOf()
      repairSegmentFromMirror(mode, s, m) },
    stay,
  }

  action step = stepWith("sound")
  action stepForgedReceipt = stepWith("forgedReceipt")
  action stepWrongRootOrExpiredReceipt = stepWith("wrongRootOrExpiredReceipt")
  action stepSkipMerkleVerifyOnRepair = stepWith("skipMerkleVerifyOnRepair")
  action stepUnboundedRepair = stepWith("unboundedRepair")
  action stepSkipChunkOrPayloadDigestOnAudit = stepWith("skipChunkOrPayloadDigestOnAudit")

  // ---- Safety invariants ----
  // 1. Every accepted receipt is validly signed by an authorized mirror over exact pinned room, root, and epoch range.
  val onlyValidReceiptsAccepted: bool = all {
    not(acceptedInvalidReceipt),
    MIRRORS.forall(m =>
      receiptPresent.get(m) implies all {
        receiptSigOk.get(m),
        receiptAuthOk.get(m),
        receiptRoom.get(m) == PINNED_ROOM,
        receiptRoot.get(m) == ROOT_PINNED,
        receiptRangeOk.get(m),
        receiptExpiry.get(m) > 0,
      }
    ),
  }

  // 2. Active k-of-n quorum counts only strictly unexpired, validly bound receipts.
  val activeQuorumStrictlyFresh: bool = all {
    val active = activeFreshReceiptCount(
      receiptPresent, receiptSigOk, receiptAuthOk, receiptRoom, receiptRoot, receiptRangeOk, receiptExpiry, now
    )
    all {
      active >= 0 and active <= NUM_MIRRORS,
      (active >= MIN_REPLICAS implies MIRRORS.exists(m =>
        receiptRecordValid(receiptPresent, receiptSigOk, receiptAuthOk, receiptRoom, receiptRoot, receiptRangeOk, receiptExpiry, now, m)
      )),
    },
  }

  // 3. Repair never installs unverified or corrupt payloads into local storage.
  val repairOnlyMerkleVerified: bool = not(acceptedCorruptRepair)

  // 4. Repairs per pass never exceed configured budget ceiling.
  val repairPassBounded: bool = repairsThisPass <= MAX_REPAIR_BUDGET

  // 5. Digest-only local mirror audit strictly detects any tampered proof, descriptor, chunk, or payload.
  val digestAuditDetectsAllTamper: bool = not(missedTamperOnAudit)

  val safety: bool = all {
    onlyValidReceiptsAccepted,
    activeQuorumStrictlyFresh,
    repairOnlyMerkleVerified,
    repairPassBounded,
    digestAuditDetectsAllTamper,
  }

  // Unbounded inductive invariant proved by Apalache (`maxSteps: 1`) for all depths 0..infinity.
  val inductiveSafety: bool = all {
    now.in(0.to(MAX_TIME)),
    localSeg.in(SEGS.setOfMaps(SEG_STATES)),
    mirrorSeg.in(FLAT_MS.setOfMaps(SEG_STATES)),
    receiptPresent.in(MIRRORS.setOfMaps(Bool)),
    receiptSigOk.in(MIRRORS.setOfMaps(Bool)),
    receiptAuthOk.in(MIRRORS.setOfMaps(Bool)),
    receiptRoom.in(MIRRORS.setOfMaps(ROOMS)),
    receiptRoot.in(MIRRORS.setOfMaps(ROOTS)),
    receiptRangeOk.in(MIRRORS.setOfMaps(Bool)),
    receiptExpiry.in(MIRRORS.setOfMaps(0.to(MAX_TIME + RECEIPT_TTL))),
    repairsThisPass.in(0.to(MAX_REPAIR_BUDGET + 2)),
    acceptedInvalidReceipt.in(Bool),
    acceptedCorruptRepair.in(Bool),
    missedTamperOnAudit.in(Bool),
    rejectedInvalidReceipts.in(0.to(3)),
    rejectedCorruptRepairs.in(0.to(3)),
    detectedCorruptAudits.in(0.to(3)),
    completedRepairs.in(0.to(3)),
    safety,
  }

  // ---- Witnesses (non-vacuity) ----
  val reachedQuorumAvailability: bool =
    activeFreshReceiptCount(
      receiptPresent, receiptSigOk, receiptAuthOk, receiptRoom, receiptRoot, receiptRangeOk, receiptExpiry, now
    ) >= MIN_REPLICAS

  val reachedCompletedRepair: bool =
    completedRepairs >= 1 and SEGS.forall(s => localSeg.get(s) == SEG_VALID)

  val reachedRejectedCorruptRepair: bool = rejectedCorruptRepairs >= 1
  val reachedRejectedInvalidReceipt: bool = rejectedInvalidReceipts >= 1
  val reachedDigestAuditTamperDetection: bool = detectedCorruptAudits >= 1

  // ---- Deterministic unit runs ----
  run soundQuorumAndMerkleRepairTest =
    init
      .then(submitReceipt("sound", 0, PINNED_ROOM, ROOT_PINNED, true, true, true, 2))
      .then(submitReceipt("sound", 1, PINNED_ROOM, ROOT_PINNED, true, true, true, 2))
      .then(degradeLocalSegment(0, SEG_CORRUPT_CHUNK))
      .then(auditLocalSegment("sound", 0))
      .then(churnMirrorSegment(0, 0, SEG_CORRUPT_PAYLOAD))
      .then(repairSegmentFromMirror("sound", 0, 0))
      .then(repairSegmentFromMirror("sound", 0, 1))
      .expect(safety and reachedQuorumAvailability and reachedCompletedRepair and reachedRejectedCorruptRepair and reachedDigestAuditTamperDetection)

  run soundDigestOnlyAuditDetectsAllTamperVectorsTest =
    init
      .then(degradeLocalSegment(0, SEG_CORRUPT_PROOF))
      .then(auditLocalSegment("sound", 0))
      .then(degradeLocalSegment(0, SEG_CORRUPT_DESC))
      .then(auditLocalSegment("sound", 0))
      .then(degradeLocalSegment(0, SEG_CORRUPT_CHUNK))
      .then(auditLocalSegment("sound", 0))
      .then(degradeLocalSegment(1, SEG_CORRUPT_PAYLOAD))
      .then(auditLocalSegment("sound", 1))
      .expect(safety and detectedCorruptAudits == 3 and not(missedTamperOnAudit))

  run soundRejectsForgedAndExpiredReceiptsTest =
    init
      .then(submitReceipt("sound", 0, PINNED_ROOM, ROOT_PINNED, true, false, true, 2))
      .then(submitReceipt("sound", 1, PINNED_ROOM, ROOT_WRONG, true, true, true, 2))
      .then(submitReceipt("sound", 2, PINNED_ROOM, ROOT_PINNED, true, true, true, 0))
      .expect(safety and rejectedInvalidReceipts == 3 and not(receiptPresent.get(0)) and not(receiptPresent.get(1)) and not(receiptPresent.get(2)))

  run forgedReceiptMutantTest =
    init
      .then(submitReceipt("forgedReceipt", 0, PINNED_ROOM, ROOT_PINNED, true, false, true, 2))
      .expect(not(onlyValidReceiptsAccepted))

  run wrongRootOrExpiredMutantTest =
    init
      .then(submitReceipt("wrongRootOrExpiredReceipt", 0, PINNED_ROOM, ROOT_WRONG, true, true, true, 2))
      .expect(not(onlyValidReceiptsAccepted))

  run skipMerkleVerifyOnRepairMutantTest =
    init
      .then(degradeLocalSegment(0, SEG_MISSING))
      .then(churnMirrorSegment(0, 0, SEG_CORRUPT_DESC))
      .then(repairSegmentFromMirror("skipMerkleVerifyOnRepair", 0, 0))
      .expect(not(repairOnlyMerkleVerified))

  run unboundedRepairMutantTest =
    init
      .then(degradeLocalSegment(0, SEG_MISSING))
      .then(degradeLocalSegment(1, SEG_MISSING))
      .then(repairSegmentFromMirror("unboundedRepair", 0, 0))
      .then(repairSegmentFromMirror("unboundedRepair", 1, 0))
      .expect(not(repairPassBounded))

  run skipChunkOrPayloadDigestOnAuditMutantTest =
    init
      .then(degradeLocalSegment(0, SEG_CORRUPT_CHUNK))
      .then(auditLocalSegment("skipChunkOrPayloadDigestOnAudit", 0))
      .expect(not(digestAuditDetectsAllTamper))
}
