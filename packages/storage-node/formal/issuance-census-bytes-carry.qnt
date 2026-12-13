// Exact canonical bytes carry for DurableIssuanceRecoveryCensus and verify-once memo
// for rawLineage pending_unsigned (Vertical Slice A, rows 293-296):
//   - packages/storage-node/src/internal/node-issuance-store.ts
//     (readBoundedRecoveryCensus, captureRecoveryCensusCurrentProbe, #readCarriedCensusBytes, rawLineage)
//   - packages/node/src/v3-live.ts (readNativeIssuance, captureNativeIssuanceCurrentProbe)
//   - packages/node/src/internal/creator-closed-rollback-data.ts (closedWarmSourceBytes(nativeIssuance))
//
// Census exact-bytes carry:
//   Inside a held native read reservation, readBoundedRecoveryCensus reads the database at
//   the connection's exact SQLite revision (total_changes, data_version, schema_version) and
//   enrolls a private baseline copy without eagerly encoding canonical bytes.
//   captureRecoveryCensusCurrentProbe checks the held reservation and structural equality
//   against the enrolled baseline (0 encodes) and publishes a token-only probe referencing
//   store-owned carried state cleared on release/close.
//   closedWarmSourceBytes(nativeIssuance) asks the probe for carried exact canonical bytes
//   under CLOSED_RETIREMENT_BYTES: the store checks the held reservation, exact SQLite
//   revision bracket, and structural equality of observation against baseline; on hit (either
//   within the same hold or the connection's 1-entry exact-revision cache) it returns a private
//   copy of the exact bytes (or "exceeded" if over CLOSED_RETIREMENT_BYTES.maxBytes, preserving
//   G22), else encodes once under those exact limits. Reopen/close drops all connection state
//   (preserving G10 and G11). Any observation mutation or unheld call falls back fail-closed.
//
// rawLineage pending_unsigned verify-once memo:
//   Verification of rawPending (decode -> captureIssuancePendingUnsignedIntent -> re-encode ->
//   exact byte compare) is a pure function of (scope, exact rawPending bytes). A bounded LRU
//   keyed by exact raw bytes stores only valid verified intents (never refusals), checks the
//   scope on hit, and returns a fresh detached copy (preserving G5).
//
// Modes:
//   fix                    - the implementation.
//   full                   - pre-fix baseline: 3x census encodes per move, no rawLineage memo.
//                            Safe; violates encodesBounded and pendingVerificationsBounded.
//   staleCarrierBytes      - mutant: reuses carried bytes across revision change or reopen
//                            without checking connection/revision/baseline. Violates censusBytesSound.
//   missedRowMutation      - mutant: skips observation==baseline equality in probe/carry.
//                            Violates probeSound and censusBytesSound.
//   underChargedWidth      - mutant: skips the CLOSED_RETIREMENT_BYTES.maxBytes cap check on
//                            carried bytes. Violates widthCapSound.
//   unverifiedPendingBytes - mutant: keys rawLineage memo by row address instead of exact raw
//                            bytes. Violates pendingLineageSound.
module issuanceCensusBytesCarry {
  pure val MAX_REV = 4
  pure val MAX_LEASE = 4
  pure val MAX_CONN = 2
  pure val OVER_CAP_VAL = 3
  pure val OVER_CAP_BYTES = -1
  pure val NONE = -1
  pure val CORRUPT_PENDING = 2
  pure val REFUSED = -2
  pure val ROW_ADDR_KEY = 0

  pure def canonicalEncode(v: int): int =
    if (v == OVER_CAP_VAL) OVER_CAP_BYTES else v

  pure def fullVerifyPending(blob: int, scope: int): int =
    if (blob == NONE) NONE
    else if (blob == scope and (scope == 0 or scope == 1)) scope
    else REFUSED

  var mode: str
  var connId: int
  var dbVal: int
  var dbRev: int
  var held: bool
  var leaseId: int
  var hasObserved: bool
  var observedVal: int
  var enrolledLease: int
  var enrolledRev: int
  var enrolledBaseline: int
  var enrolledConsumed: bool
  var carriedLease: int
  var carriedRev: int
  var carriedBaseline: int
  var carriedEncoded: bool
  var carriedBytes: int
  var lastConn: int
  var lastRev: int
  var lastBaseline: int
  var lastBytes: int
  var encodes: int
  var distinctChargedRevs: Set[int]
  var fallbackEncodes: int
  var probeSoundFlag: bool
  var censusBytesSoundFlag: bool
  var widthCapSoundFlag: bool

  var pendingBlob: int
  var pendingMemo: int -> int
  var pendingVerifications: int
  var pendingInvalidReads: int
  var pendingDistinctValid: Set[int]
  var pendingSoundFlag: bool

  var reachedCarriedHit: bool
  var reachedCrossHoldHit: bool
  var reachedMutationRefused: bool
  var reachedOverCapRefused: bool
  var reachedPendingHit: bool
  var reachedPendingInvalidRefused: bool

  action initWith(m: str): bool = all {
    mode' = m,
    connId' = 0,
    dbVal' = 0,
    dbRev' = 0,
    held' = false,
    leaseId' = 0,
    hasObserved' = false,
    observedVal' = 0,
    enrolledLease' = -1,
    enrolledRev' = -1,
    enrolledBaseline' = 0,
    enrolledConsumed' = false,
    carriedLease' = -1,
    carriedRev' = -1,
    carriedBaseline' = 0,
    carriedEncoded' = false,
    carriedBytes' = 0,
    lastConn' = -1,
    lastRev' = -1,
    lastBaseline' = 0,
    lastBytes' = 0,
    encodes' = 0,
    distinctChargedRevs' = Set(),
    fallbackEncodes' = 0,
    probeSoundFlag' = true,
    censusBytesSoundFlag' = true,
    widthCapSoundFlag' = true,
    pendingBlob' = NONE,
    pendingMemo' = Map(),
    pendingVerifications' = 0,
    pendingInvalidReads' = 0,
    pendingDistinctValid' = Set(),
    pendingSoundFlag' = true,
    reachedCarriedHit' = false,
    reachedCrossHoldHit' = false,
    reachedMutationRefused' = false,
    reachedOverCapRefused' = false,
    reachedPendingHit' = false,
    reachedPendingInvalidRefused' = false,
  }

  action init = initWith("fix")
  action initFull = initWith("full")
  action initStaleCarrierBytes = initWith("staleCarrierBytes")
  action initMissedRowMutation = initWith("missedRowMutation")
  action initUnderChargedWidth = initWith("underChargedWidth")
  action initUnverifiedPendingBytes = initWith("unverifiedPendingBytes")

  action unchangedPending = all {
    pendingBlob' = pendingBlob,
    pendingMemo' = pendingMemo,
    pendingVerifications' = pendingVerifications,
    pendingInvalidReads' = pendingInvalidReads,
    pendingDistinctValid' = pendingDistinctValid,
    pendingSoundFlag' = pendingSoundFlag,
    reachedPendingHit' = reachedPendingHit,
    reachedPendingInvalidRefused' = reachedPendingInvalidRefused,
  }

  action unchangedCensus = all {
    connId' = connId,
    dbVal' = dbVal,
    dbRev' = dbRev,
    held' = held,
    leaseId' = leaseId,
    hasObserved' = hasObserved,
    observedVal' = observedVal,
    enrolledLease' = enrolledLease,
    enrolledRev' = enrolledRev,
    enrolledBaseline' = enrolledBaseline,
    enrolledConsumed' = enrolledConsumed,
    carriedLease' = carriedLease,
    carriedRev' = carriedRev,
    carriedBaseline' = carriedBaseline,
    carriedEncoded' = carriedEncoded,
    carriedBytes' = carriedBytes,
    lastConn' = lastConn,
    lastRev' = lastRev,
    lastBaseline' = lastBaseline,
    lastBytes' = lastBytes,
    encodes' = encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
  }

  action acquireLease = all {
    not(held),
    leaseId < MAX_LEASE,
    mode' = mode,
    connId' = connId,
    dbVal' = dbVal,
    dbRev' = dbRev,
    held' = true,
    leaseId' = leaseId + 1,
    hasObserved' = hasObserved,
    observedVal' = observedVal,
    enrolledLease' = -1,
    enrolledRev' = -1,
    enrolledBaseline' = 0,
    enrolledConsumed' = false,
    carriedLease' = -1,
    carriedRev' = -1,
    carriedBaseline' = 0,
    carriedEncoded' = false,
    carriedBytes' = 0,
    lastConn' = lastConn,
    lastRev' = lastRev,
    lastBaseline' = lastBaseline,
    lastBytes' = lastBytes,
    encodes' = encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
    unchangedPending,
  }

  action releaseLease = all {
    held,
    mode' = mode,
    connId' = connId,
    dbVal' = dbVal,
    dbRev' = dbRev,
    held' = false,
    leaseId' = leaseId,
    hasObserved' = hasObserved,
    observedVal' = observedVal,
    enrolledLease' = -1,
    enrolledRev' = -1,
    enrolledBaseline' = 0,
    enrolledConsumed' = false,
    carriedLease' = -1,
    carriedRev' = -1,
    carriedBaseline' = 0,
    carriedEncoded' = false,
    carriedBytes' = 0,
    lastConn' = lastConn,
    lastRev' = lastRev,
    lastBaseline' = lastBaseline,
    lastBytes' = lastBytes,
    encodes' = encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
    unchangedPending,
  }

  // Foreign or own write commits when no native read reservation is held.
  action commitCensusTo(nextVal: int): bool = all {
    not(held),
    dbRev < MAX_REV,
    mode' = mode,
    connId' = connId,
    dbVal' = nextVal,
    dbRev' = dbRev + 1,
    held' = held,
    leaseId' = leaseId,
    hasObserved' = hasObserved,
    observedVal' = observedVal,
    enrolledLease' = enrolledLease,
    enrolledRev' = enrolledRev,
    enrolledBaseline' = enrolledBaseline,
    enrolledConsumed' = enrolledConsumed,
    carriedLease' = carriedLease,
    carriedRev' = carriedRev,
    carriedBaseline' = carriedBaseline,
    carriedEncoded' = carriedEncoded,
    carriedBytes' = carriedBytes,
    lastConn' = lastConn,
    lastRev' = lastRev,
    lastBaseline' = lastBaseline,
    lastBytes' = lastBytes,
    encodes' = encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
    unchangedPending,
  }

  action commitCensus = {
    nondet nextVal = Set(0, 1, 2, OVER_CAP_VAL).oneOf()
    commitCensusTo(nextVal)
  }

  // Store close + reopen: new connection drops all connection-local census state (G10/G11).
  // In staleCarrierBytes mutant, lastBytes is erroneously kept across reopen.
  action reopenStore = all {
    not(held),
    connId < MAX_CONN,
    mode' = mode,
    connId' = connId + 1,
    dbVal' = dbVal,
    dbRev' = dbRev,
    held' = false,
    leaseId' = leaseId,
    hasObserved' = false,
    observedVal' = 0,
    enrolledLease' = -1,
    enrolledRev' = -1,
    enrolledBaseline' = 0,
    enrolledConsumed' = false,
    carriedLease' = -1,
    carriedRev' = -1,
    carriedBaseline' = 0,
    carriedEncoded' = false,
    carriedBytes' = 0,
    lastConn' = if (mode == "staleCarrierBytes") lastConn else -1,
    lastRev' = if (mode == "staleCarrierBytes") lastRev else -1,
    lastBaseline' = if (mode == "staleCarrierBytes") lastBaseline else 0,
    lastBytes' = if (mode == "staleCarrierBytes") lastBytes else 0,
    encodes' = encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
    unchangedPending,
  }

  // readBoundedRecoveryCensus: inside a held lease, enrolls baseline with 0 encodes (fix),
  // or encodes eagerly (+1) in full mode.
  action readCensus = all {
    held,
    mode' = mode,
    connId' = connId,
    dbVal' = dbVal,
    dbRev' = dbRev,
    held' = held,
    leaseId' = leaseId,
    hasObserved' = true,
    observedVal' = dbVal,
    enrolledLease' = leaseId,
    enrolledRev' = dbRev,
    enrolledBaseline' = dbVal,
    enrolledConsumed' = false,
    carriedLease' = carriedLease,
    carriedRev' = carriedRev,
    carriedBaseline' = carriedBaseline,
    carriedEncoded' = carriedEncoded,
    carriedBytes' = carriedBytes,
    lastConn' = lastConn,
    lastRev' = lastRev,
    lastBaseline' = lastBaseline,
    lastBytes' = lastBytes,
    encodes' = if (mode == "full") encodes + 1 else encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
    unchangedPending,
  }

  // Adversarial caller mutates their returned observation object in JS memory.
  action mutateObservedTo(tampered: int): bool = all {
    hasObserved,
    tampered != observedVal,
    mode' = mode,
    connId' = connId,
    dbVal' = dbVal,
    dbRev' = dbRev,
    held' = held,
    leaseId' = leaseId,
    hasObserved' = hasObserved,
    observedVal' = tampered,
    enrolledLease' = enrolledLease,
    enrolledRev' = enrolledRev,
    enrolledBaseline' = enrolledBaseline,
    enrolledConsumed' = enrolledConsumed,
    carriedLease' = carriedLease,
    carriedRev' = carriedRev,
    carriedBaseline' = carriedBaseline,
    carriedEncoded' = carriedEncoded,
    carriedBytes' = carriedBytes,
    lastConn' = lastConn,
    lastRev' = lastRev,
    lastBaseline' = lastBaseline,
    lastBytes' = lastBytes,
    encodes' = encodes,
    distinctChargedRevs' = distinctChargedRevs,
    fallbackEncodes' = fallbackEncodes,
    probeSoundFlag' = probeSoundFlag,
    censusBytesSoundFlag' = censusBytesSoundFlag,
    widthCapSoundFlag' = widthCapSoundFlag,
    reachedCarriedHit' = reachedCarriedHit,
    reachedCrossHoldHit' = reachedCrossHoldHit,
    reachedMutationRefused' = reachedMutationRefused,
    reachedOverCapRefused' = reachedOverCapRefused,
    unchangedPending,
  }

  action mutateObserved = {
    nondet tampered = Set(0, 1, 2, OVER_CAP_VAL).oneOf()
    mutateObservedTo(tampered)
  }

  // captureRecoveryCensusCurrentProbe: verifies held lease + structural equality (0 encodes in fix).
  action captureProbe = all {
    held,
    hasObserved,
    enrolledLease == leaseId,
    not(enrolledConsumed),
    val matches = (mode == "missedRowMutation") or (observedVal == enrolledBaseline)
    val accepted = matches
    all {
      mode' = mode,
      connId' = connId,
      dbVal' = dbVal,
      dbRev' = dbRev,
      held' = held,
      leaseId' = leaseId,
      hasObserved' = hasObserved,
      observedVal' = observedVal,
      enrolledLease' = enrolledLease,
      enrolledRev' = enrolledRev,
      enrolledBaseline' = enrolledBaseline,
      enrolledConsumed' = if (accepted) true else enrolledConsumed,
      carriedLease' = if (accepted) leaseId else carriedLease,
      carriedRev' = if (accepted) dbRev else carriedRev,
      carriedBaseline' = if (accepted) enrolledBaseline else carriedBaseline,
      carriedEncoded' = if (accepted) false else carriedEncoded,
      carriedBytes' = if (accepted) 0 else carriedBytes,
      lastConn' = lastConn,
      lastRev' = lastRev,
      lastBaseline' = lastBaseline,
      lastBytes' = lastBytes,
      encodes' = if (mode == "full") encodes + 1 else encodes,
      distinctChargedRevs' = distinctChargedRevs,
      fallbackEncodes' = fallbackEncodes,
      probeSoundFlag' = (probeSoundFlag and (not(accepted) or (observedVal == dbVal and dbRev == enrolledRev))),
      censusBytesSoundFlag' = censusBytesSoundFlag,
      widthCapSoundFlag' = widthCapSoundFlag,
      reachedCarriedHit' = reachedCarriedHit,
      reachedCrossHoldHit' = reachedCrossHoldHit,
      reachedMutationRefused' = (reachedMutationRefused or (not(accepted) and observedVal != enrolledBaseline)),
      reachedOverCapRefused' = reachedOverCapRefused,
      unchangedPending,
    },
  }

  // closedWarmSourceBytes(nativeIssuance): reuses carried exact bytes under held lease +
  // exact SQLite revision bracket + structural equality against baseline; enforces G22 cap.
  action chargeWarmSource = all {
    hasObserved,
    val exactExpected = canonicalEncode(observedVal)
    val carryEligible =
      mode != "full" and
      held and
      carriedLease == leaseId and
      carriedRev == dbRev and
      ((mode == "missedRowMutation") or (observedVal == carriedBaseline))
    val sameHoldHit = carryEligible and carriedEncoded
    val crossHoldHit =
      carryEligible and not(sameHoldHit) and lastConn != -1 and (
        (mode == "staleCarrierBytes") or
        (lastConn == connId and lastRev == dbRev and lastBaseline == carriedBaseline)
      )
    val rawResult =
      if (sameHoldHit) carriedBytes
      else if (crossHoldHit) lastBytes
      else if (carryEligible) canonicalEncode(carriedBaseline)
      else canonicalEncode(observedVal)
    // underChargedWidth mutant skips the CLOSED_RETIREMENT_BYTES.maxBytes cap check on carried bytes.
    val admittedOverCap = carryEligible and rawResult == OVER_CAP_BYTES and mode == "underChargedWidth"
    val finalOutcome = if (admittedOverCap) 0 else rawResult
    val didEncode = not(sameHoldHit) and not(crossHoldHit)
    val revTag = connId * 10 + dbRev
    all {
      mode' = mode,
      connId' = connId,
      dbVal' = dbVal,
      dbRev' = dbRev,
      held' = held,
      leaseId' = leaseId,
      hasObserved' = hasObserved,
      observedVal' = observedVal,
      enrolledLease' = enrolledLease,
      enrolledRev' = enrolledRev,
      enrolledBaseline' = enrolledBaseline,
      enrolledConsumed' = enrolledConsumed,
      carriedLease' = carriedLease,
      carriedRev' = carriedRev,
      carriedBaseline' = carriedBaseline,
      carriedEncoded' = if (carryEligible) true else carriedEncoded,
      carriedBytes' = if (carryEligible) rawResult else carriedBytes,
      lastConn' = if (carryEligible and didEncode) connId else lastConn,
      lastRev' = if (carryEligible and didEncode) dbRev else lastRev,
      lastBaseline' = if (carryEligible and didEncode) carriedBaseline else lastBaseline,
      lastBytes' = if (carryEligible and didEncode) rawResult else lastBytes,
      encodes' = if (didEncode) encodes + 1 else encodes,
      distinctChargedRevs' = if (carryEligible) distinctChargedRevs.union(Set(revTag)) else distinctChargedRevs,
      fallbackEncodes' = if (not(carryEligible)) fallbackEncodes + 1 else fallbackEncodes,
      probeSoundFlag' = probeSoundFlag,
      censusBytesSoundFlag' = (censusBytesSoundFlag and (finalOutcome == exactExpected)),
      widthCapSoundFlag' = (widthCapSoundFlag and (observedVal != OVER_CAP_VAL or finalOutcome == OVER_CAP_BYTES)),
      reachedCarriedHit' = (reachedCarriedHit or sameHoldHit),
      reachedCrossHoldHit' = (reachedCrossHoldHit or crossHoldHit),
      reachedMutationRefused' = reachedMutationRefused,
      reachedOverCapRefused' = (reachedOverCapRefused or (observedVal == OVER_CAP_VAL and finalOutcome == OVER_CAP_BYTES)),
      unchangedPending,
    },
  }

  // rawLineage: writes to pending_unsigned (valid scope 0, valid scope 1, corrupt 2, or cleared NONE).
  action writePendingTo(blob: int): bool = all {
    mode' = mode,
    pendingBlob' = blob,
    pendingMemo' = pendingMemo,
    pendingVerifications' = pendingVerifications,
    pendingInvalidReads' = pendingInvalidReads,
    pendingDistinctValid' = pendingDistinctValid,
    pendingSoundFlag' = pendingSoundFlag,
    reachedPendingHit' = reachedPendingHit,
    reachedPendingInvalidRefused' = reachedPendingInvalidRefused,
    unchangedCensus,
  }

  action writePending = {
    nondet blob = Set(NONE, 0, 1, CORRUPT_PENDING).oneOf()
    writePendingTo(blob)
  }

  // rawLineage read for a given scope (0 or 1).
  action readRawLineageFor(scope: int): bool = all {
    val expected = fullVerifyPending(pendingBlob, scope)
    val key = if (mode == "unverifiedPendingBytes") ROW_ADDR_KEY else pendingBlob
    val useMemo = (mode != "full") and (pendingBlob != NONE)
    val hit = useMemo and pendingMemo.keys().contains(key)
    val result =
      if (pendingBlob == NONE) NONE
      else if (hit) (if (pendingMemo.get(key) == scope) scope else REFUSED)
      else expected
    val didVerify = (pendingBlob != NONE) and not(hit)
    val verifiedValid = didVerify and (expected != REFUSED)
    val verifiedInvalid = didVerify and (expected == REFUSED)
    all {
      mode' = mode,
      pendingBlob' = pendingBlob,
      pendingMemo' = if (verifiedValid and mode != "full") pendingMemo.put(key, expected) else pendingMemo,
      pendingVerifications' = if (didVerify) pendingVerifications + 1 else pendingVerifications,
      pendingInvalidReads' = if (verifiedInvalid) pendingInvalidReads + 1 else pendingInvalidReads,
      pendingDistinctValid' = if (verifiedValid) pendingDistinctValid.union(Set(pendingBlob)) else pendingDistinctValid,
      pendingSoundFlag' = (pendingSoundFlag and (result == expected)),
      reachedPendingHit' = (reachedPendingHit or (hit and result == scope)),
      reachedPendingInvalidRefused' = (reachedPendingInvalidRefused or (result == REFUSED)),
      unchangedCensus,
    },
  }

  action readRawLineage = {
    nondet scope = Set(0, 1).oneOf()
    readRawLineageFor(scope)
  }

  action step = any {
    acquireLease,
    releaseLease,
    commitCensus,
    reopenStore,
    readCensus,
    mutateObserved,
    captureProbe,
    chargeWarmSource,
    writePending,
    readRawLineage,
  }

  // Safety invariants (G5, G10, G11, G22)
  val probeSound = probeSoundFlag
  val censusBytesSound = censusBytesSoundFlag
  val widthCapSound = widthCapSoundFlag
  val pendingLineageSound = pendingSoundFlag
  val safety = probeSound and censusBytesSound and widthCapSound and pendingLineageSound

  // Work bounds
  val encodesBounded = encodes <= distinctChargedRevs.size() + fallbackEncodes
  val pendingVerificationsBounded = pendingVerifications <= pendingDistinctValid.size() + pendingInvalidReads

  // Deterministic unit tests
  run fixSameAndCrossHoldCarryTest =
    init
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource).then(chargeWarmSource)
      .expect(encodes == 1 and reachedCarriedHit and safety and encodesBounded)
      .then(releaseLease)
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource)
      .expect(encodes == 1 and reachedCrossHoldHit and safety and encodesBounded)

  run fixCommitAndReopenInvalidateTest =
    init
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource).then(releaseLease)
      .then(commitCensusTo(1))
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource).then(releaseLease)
      .expect(encodes == 2 and safety and encodesBounded)
      .then(reopenStore)
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource)
      .expect(encodes == 3 and safety and encodesBounded)

  run fixMutationRefusedTest =
    init
      .then(acquireLease).then(readCensus).then(mutateObservedTo(2)).then(captureProbe)
      .expect(reachedMutationRefused and not(enrolledConsumed) and safety)
      .then(chargeWarmSource)
      .expect(safety and encodesBounded)

  run fixOverCapRefusedTest =
    init
      .then(commitCensusTo(OVER_CAP_VAL))
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource)
      .expect(reachedOverCapRefused and safety and widthCapSound and encodesBounded)

  run fixPendingVerifyOnceTest =
    init
      .then(writePendingTo(0)).then(readRawLineageFor(0)).then(readRawLineageFor(0))
      .expect(pendingVerifications == 1 and reachedPendingHit and pendingLineageSound and pendingVerificationsBounded)
      .then(readRawLineageFor(1))
      .expect(reachedPendingInvalidRefused and pendingLineageSound)
      .then(writePendingTo(CORRUPT_PENDING)).then(readRawLineageFor(0))
      .expect(pendingLineageSound and pendingVerificationsBounded)

  run fullViolatesBoundsTest =
    initFull
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource)
      .expect(encodes == 3 and safety and not(encodesBounded))

  run staleCarrierBytesViolatesSoundTest =
    initStaleCarrierBytes
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource).then(releaseLease)
      .then(commitCensusTo(1))
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource)
      .expect(not(censusBytesSound))

  run missedRowMutationViolatesSoundTest =
    initMissedRowMutation
      .then(acquireLease).then(readCensus).then(mutateObservedTo(2)).then(captureProbe).then(chargeWarmSource)
      .expect(not(probeSound) and not(censusBytesSound))

  run underChargedWidthViolatesCapTest =
    initUnderChargedWidth
      .then(commitCensusTo(OVER_CAP_VAL))
      .then(acquireLease).then(readCensus).then(captureProbe).then(chargeWarmSource)
      .expect(not(widthCapSound))

  run unverifiedPendingBytesViolatesPendingTest =
    initUnverifiedPendingBytes
      .then(writePendingTo(0)).then(readRawLineageFor(0))
      .then(writePendingTo(CORRUPT_PENDING)).then(readRawLineageFor(0))
      .expect(not(pendingLineageSound))
}
