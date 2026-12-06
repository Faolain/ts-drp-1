// Exact canonical width accounting for the 6 maintenance observation carriers and
// exact-bytes-keyed preimage settlement-capacity memo (Vertical Slice E, Track 1b, rows 309-312):
//   - packages/node/src/internal/creator-closed-rollback-data.ts
//     (acquireCreatorOrdinaryIssuanceMaintenanceProof, closedObservationCarrierWidth,
//      per-seed static observation carrier cache, proofMaterialOwners.chargeObservationWidth)
//   - packages/node/src/v3-live.ts
//     (readOrdinarySettlementCapacity, readOrdinarySettlementIssuedPreimageFacts)
//
// Part A -- Observation carrier exact-width accounting (G22):
//   acquireCreatorOrdinaryIssuanceMaintenanceProof charges 6 observation carriers from
//   creatorIssuanceMaintenanceObservationCarriers:
//     - Carrier 0 (journal: { control, image, canonicalRows }): grows O(retained rows).
//       When preparedCapacityOnly holds and the source's obsolete observation-only journal
//       carrier was omitted from the fresh book (replaceableOmitted), no consumer of the
//       preparedCapacityOnly proof reads captureKnownMaterial/captureObservationOnlyMaterial,
//       and Carrier 0 is not in the book's exact-byte sequence table. Computing exact width via
//       closedObservationCarrierWidth (canonicalWidth under CLOSED_RETIREMENT_BYTES) and
//       charging proofMaterialOwners.chargeObservationWidth(width) performs 0 encodes, enforces
//       the exact CLOSED_RETIREMENT_BYTES.maxBytes cap and CREATOR_ORDINARY_PROOF_MAX_BYTES
//       budget, preserves knownBytes + unknownEncodedBytes == chargedBytes with unknownEncodedBytes
//       unchanged, and produces byte-identical G22 accounting to encoding Carrier 0.
//     - Carriers 1..5 (snapshot, ahe, floor, floorImage, snapshotInventory): already proven
//       canonically equal to seed's immutable detached copies before line 7207. Caching their
//       exact canonical encodings once per seed (WeakMap keyed by seed) performs 0 encodes on
//       subsequent moves while preserving exact deduplication in the book's sequences.
//   Without held reservation / preparedCapacityOnly / replaceableOmitted, Carrier 0 falls back
//   to full closedObservationCarrierBytes + chargeProofObservation.
//
// Part B -- Exact-bytes-keyed preimage settlement-capacity memo (G5/G10/G11):
//   readOrdinarySettlementCapacity loops over rows.issued and decodes each row's
//   canonicalPreimageBytes to extract pure facts (epoch, anchor validity, settlementSource
//   presence, author-fence operation tuple). Memoizing those immutable facts in a bounded cache
//   keyed strictly by exact canonicalPreimageBytes eliminates the O(issued) decode loop on
//   steady moves, never caches malformed/invalid bytes, and never returns stale facts if a row's
//   bytes change or mutate.
//
// Modes:
//   fix                    - the implementation.
//   full                   - pre-fix baseline: encodes all 6 carriers and decodes all issued rows
//                            on every move. Safe; violates carrierEncodesBounded and
//                            preimageDecodesBounded.
//   underChargeCarrierWidth - mutant: under-charges Carrier 0 width by 1 byte.
//                            Violates carrierAccountingSound.
//   skipMaxBytesCap        - mutant: omits the CLOSED_RETIREMENT_BYTES.maxBytes cap check on
//                            Carrier 0 width. Violates carrierCapSound.
//   stalePreimageCapacity  - mutant: keys the preimage memo by row slot instead of exact bytes.
//                            Violates preimageMemoSound after row mutation.
//   cacheMalformedPreimage - mutant: caches a fallback entry when malformed bytes are decoded.
//                            Violates noMalformedCached and preimageMemoSound.
module creatorCarrierWidthAndPreimageMemo {
  pure val NONE = -1
  pure val CARRIER_MAX_BYTES = 4
  pure val PROOF_MAX_BYTES = 10
  pure val BASE_CHARGED = 5
  pure val STATIC_CARRIER_WIDTH = 2
  pure val OVER_CAP_JOURNAL = 5
  pure val JOURNAL_VALS = Set(1, 2, 3, 4, 5)

  // Preimage byte encodings: 0..2 are valid (facts = value), 3 is malformed (refused).
  pure val MALFORMED_BYTES = 3
  pure val REFUSED = -2
  pure val VALID_PREIMAGES = Set(0, 1, 2)
  pure val ALL_PREIMAGES = Set(0, 1, 2, 3)
  pure val MEMO_CAP = 2
  pure val ROW_SLOTS = Set(0, 1)

  pure val MAX_SOURCES = 2
  pure val MAX_QUOTES = 4
  pure val MAX_SETTLE_READS = 4

  // Exact canonical width of a journal carrier (in bytes); > CARRIER_MAX_BYTES fails cap.
  pure def exactCanonicalWidth(v: int): int = v
  pure def fitsCarrierCap(v: int): bool = exactCanonicalWidth(v) <= CARRIER_MAX_BYTES

  // Oracle charge for Carrier 0 + static Carrier 1 (deduplicated against bookStaticPresent).
  // Returns new charged total, or REFUSED if carrier cap or proof budget exceeded.
  pure def oracleQuoteResult(journalVal: int, staticInBook: bool): int =
    val w0 = exactCanonicalWidth(journalVal)
    val w1 = if (staticInBook) 0 else STATIC_CARRIER_WIDTH
    if (w0 > CARRIER_MAX_BYTES) REFUSED
    else if (BASE_CHARGED + w0 + w1 > PROOF_MAX_BYTES) REFUSED
    else BASE_CHARGED + w0 + w1

  // Oracle decode of a single issued row's preimage bytes.
  pure def oracleDecodePreimage(bytesVal: int): int =
    if (bytesVal == MALFORMED_BYTES) REFUSED else bytesVal

  // State variables -- Part A (observation carriers)
  var mode: str
  var sourceId: int
  var seedStaticCached: bool
  var held: bool
  var preparedCapacityOnly: bool
  var replaceableOmitted: bool
  var staticInBook: bool
  var quotesRun: int
  var carrierEncodes: int
  var distinctSourcesCached: Set[int]
  var fallbackQuotes: int
  var carrierAccountingSoundFlag: bool
  var carrierCapSoundFlag: bool

  // State variables -- Part B (preimage settlement-capacity memo)
  var rowBytes: int -> int
  var memoByBytes: int -> int
  var memoBySlot: int -> int
  var settleReads: int
  var preimageDecodes: int
  var malformedReads: int
  var evictedMisses: int
  var distinctValidDecoded: Set[int]
  var preimageMemoSoundFlag: bool
  var noMalformedCachedFlag: bool

  // Reachability witnesses
  var reachedWidthChargeHit: bool
  var reachedCarrierOverCapRefused: bool
  var reachedProofBudgetRefused: bool
  var reachedPreimageMemoHit: bool
  var reachedPreimageMutationMiss: bool
  var reachedMalformedRefused: bool

  action initWith(m: str): bool = all {
    mode' = m,
    sourceId' = 0,
    seedStaticCached' = false,
    held' = false,
    preparedCapacityOnly' = true,
    replaceableOmitted' = true,
    staticInBook' = true,
    quotesRun' = 0,
    carrierEncodes' = 0,
    distinctSourcesCached' = Set(),
    fallbackQuotes' = 0,
    carrierAccountingSoundFlag' = true,
    carrierCapSoundFlag' = true,
    rowBytes' = Map(0 -> 0, 1 -> 1),
    memoByBytes' = Map(),
    memoBySlot' = Map(),
    settleReads' = 0,
    preimageDecodes' = 0,
    malformedReads' = 0,
    evictedMisses' = 0,
    distinctValidDecoded' = Set(),
    preimageMemoSoundFlag' = true,
    noMalformedCachedFlag' = true,
    reachedWidthChargeHit' = false,
    reachedCarrierOverCapRefused' = false,
    reachedProofBudgetRefused' = false,
    reachedPreimageMemoHit' = false,
    reachedPreimageMutationMiss' = false,
    reachedMalformedRefused' = false,
  }

  action init = initWith("fix")
  action initFull = initWith("full")
  action initUnderChargeCarrierWidth = initWith("underChargeCarrierWidth")
  action initSkipMaxBytesCap = initWith("skipMaxBytesCap")
  action initStalePreimageCapacity = initWith("stalePreimageCapacity")
  action initCacheMalformedPreimage = initWith("cacheMalformedPreimage")

  action unchangedCarrier = all {
    sourceId' = sourceId,
    seedStaticCached' = seedStaticCached,
    held' = held,
    preparedCapacityOnly' = preparedCapacityOnly,
    replaceableOmitted' = replaceableOmitted,
    staticInBook' = staticInBook,
    quotesRun' = quotesRun,
    carrierEncodes' = carrierEncodes,
    distinctSourcesCached' = distinctSourcesCached,
    fallbackQuotes' = fallbackQuotes,
    carrierAccountingSoundFlag' = carrierAccountingSoundFlag,
    carrierCapSoundFlag' = carrierCapSoundFlag,
    reachedWidthChargeHit' = reachedWidthChargeHit,
    reachedCarrierOverCapRefused' = reachedCarrierOverCapRefused,
    reachedProofBudgetRefused' = reachedProofBudgetRefused,
  }

  action unchangedPreimage = all {
    rowBytes' = rowBytes,
    memoByBytes' = memoByBytes,
    memoBySlot' = memoBySlot,
    settleReads' = settleReads,
    preimageDecodes' = preimageDecodes,
    malformedReads' = malformedReads,
    evictedMisses' = evictedMisses,
    distinctValidDecoded' = distinctValidDecoded,
    preimageMemoSoundFlag' = preimageMemoSoundFlag,
    noMalformedCachedFlag' = noMalformedCachedFlag,
    reachedPreimageMemoHit' = reachedPreimageMemoHit,
    reachedPreimageMutationMiss' = reachedPreimageMutationMiss,
    reachedMalformedRefused' = reachedMalformedRefused,
  }

  // ---- Part A actions: observation carrier width & per-seed static cache ----

  action openReservation(prepOnly: bool, replOmitted: bool, staticPresent: bool): bool = all {
    not(held),
    held' = true,
    preparedCapacityOnly' = prepOnly,
    replaceableOmitted' = replOmitted,
    staticInBook' = staticPresent,
    mode' = mode,
    sourceId' = sourceId,
    seedStaticCached' = seedStaticCached,
    quotesRun' = quotesRun,
    carrierEncodes' = carrierEncodes,
    distinctSourcesCached' = distinctSourcesCached,
    fallbackQuotes' = fallbackQuotes,
    carrierAccountingSoundFlag' = carrierAccountingSoundFlag,
    carrierCapSoundFlag' = carrierCapSoundFlag,
    reachedWidthChargeHit' = reachedWidthChargeHit,
    reachedCarrierOverCapRefused' = reachedCarrierOverCapRefused,
    reachedProofBudgetRefused' = reachedProofBudgetRefused,
    unchangedPreimage,
  }

  action releaseReservation: bool = all {
    held,
    held' = false,
    mode' = mode,
    sourceId' = sourceId,
    seedStaticCached' = seedStaticCached,
    preparedCapacityOnly' = preparedCapacityOnly,
    replaceableOmitted' = replaceableOmitted,
    staticInBook' = staticInBook,
    quotesRun' = quotesRun,
    carrierEncodes' = carrierEncodes,
    distinctSourcesCached' = distinctSourcesCached,
    fallbackQuotes' = fallbackQuotes,
    carrierAccountingSoundFlag' = carrierAccountingSoundFlag,
    carrierCapSoundFlag' = carrierCapSoundFlag,
    reachedWidthChargeHit' = reachedWidthChargeHit,
    reachedCarrierOverCapRefused' = reachedCarrierOverCapRefused,
    reachedProofBudgetRefused' = reachedProofBudgetRefused,
    unchangedPreimage,
  }

  action newSeed: bool = all {
    not(held),
    sourceId < MAX_SOURCES - 1,
    sourceId' = sourceId + 1,
    seedStaticCached' = false,
    mode' = mode,
    held' = held,
    preparedCapacityOnly' = preparedCapacityOnly,
    replaceableOmitted' = replaceableOmitted,
    staticInBook' = staticInBook,
    quotesRun' = quotesRun,
    carrierEncodes' = carrierEncodes,
    distinctSourcesCached' = distinctSourcesCached,
    fallbackQuotes' = fallbackQuotes,
    carrierAccountingSoundFlag' = carrierAccountingSoundFlag,
    carrierCapSoundFlag' = carrierCapSoundFlag,
    reachedWidthChargeHit' = reachedWidthChargeHit,
    reachedCarrierOverCapRefused' = reachedCarrierOverCapRefused,
    reachedProofBudgetRefused' = reachedProofBudgetRefused,
    unchangedPreimage,
  }

  action chargeObservationCarriers(journalVal: int): bool = all {
    quotesRun < MAX_QUOTES,
    val expected = oracleQuoteResult(journalVal, staticInBook)
    val canWidthPath = held and preparedCapacityOnly and replaceableOmitted
    val useFull = (mode == "full") or not(canWidthPath)
    // Carrier 0 width computed under mode:
    val rawW0 = exactCanonicalWidth(journalVal)
    val measuredW0 =
      if (useFull) rawW0
      else if (mode == "underChargeCarrierWidth") (if (rawW0 > 0) rawW0 - 1 else 0)
      else rawW0
    val capOk =
      if (useFull) (rawW0 <= CARRIER_MAX_BYTES)
      else if (mode == "skipMaxBytesCap") true
      else (measuredW0 <= CARRIER_MAX_BYTES)
    // Static Carrier 1 deduplicates identically against staticInBook:
    val w1 = if (staticInBook) 0 else STATIC_CARRIER_WIDTH
    val totalAfter = BASE_CHARGED + measuredW0 + w1
    val actual =
      if (not(capOk)) REFUSED
      else if (totalAfter > PROOF_MAX_BYTES) REFUSED
      else totalAfter
    // Accounting totals: knownBytes = BASE_CHARGED + w1 + obsWidth; unknownBytes stays 0.
    val obsWidth = if (useFull or actual == REFUSED) 0 else measuredW0
    val knownBytes = if (actual == REFUSED) BASE_CHARGED else (BASE_CHARGED + w1 + (if (useFull) measuredW0 else 0) + obsWidth)
    val totalsConsistent = (actual == REFUSED) or (knownBytes == actual)
    // Encodes performed:
    //   - full mode: 2 (journal + static)
    //   - fallback (!canWidthPath): 1 for journal + (0 if seedStaticCached else 1) for static
    //   - width path: 0 for journal + (0 if seedStaticCached else 1) for static
    val staticEnc = if (mode == "full") 1 else if (seedStaticCached) 0 else 1
    val journalEnc = if (useFull) 1 else 0
    val newCache = if (mode == "full") false else true
    val capRefusedExpected = not(fitsCarrierCap(journalVal))
    val capSound = if (capRefusedExpected) (actual == REFUSED) else true
    val accSound = (actual == expected) and totalsConsistent
    all {
      mode' = mode,
      sourceId' = sourceId,
      seedStaticCached' = newCache,
      held' = held,
      preparedCapacityOnly' = preparedCapacityOnly,
      replaceableOmitted' = replaceableOmitted,
      staticInBook' = staticInBook,
      quotesRun' = quotesRun + 1,
      carrierEncodes' = carrierEncodes + staticEnc + journalEnc,
      distinctSourcesCached' = if (newCache) distinctSourcesCached.union(Set(sourceId)) else distinctSourcesCached,
      fallbackQuotes' = if (not(canWidthPath)) fallbackQuotes + 1 else fallbackQuotes,
      carrierAccountingSoundFlag' = (carrierAccountingSoundFlag and accSound),
      carrierCapSoundFlag' = (carrierCapSoundFlag and capSound),
      reachedWidthChargeHit' = (reachedWidthChargeHit or (canWidthPath and not(useFull) and (actual != REFUSED))),
      reachedCarrierOverCapRefused' = (reachedCarrierOverCapRefused or (capRefusedExpected and (actual == REFUSED))),
      reachedProofBudgetRefused' = (reachedProofBudgetRefused or (not(capRefusedExpected) and (expected == REFUSED) and (actual == REFUSED))),
      unchangedPreimage,
    }
  }

  // ---- Part B actions: exact-bytes-keyed preimage settlement-capacity memo ----

  action mutateIssuedRow(slot: int, newBytes: int): bool = all {
    ROW_SLOTS.contains(slot),
    ALL_PREIMAGES.contains(newBytes),
    rowBytes' = rowBytes.set(slot, newBytes),
    mode' = mode,
    memoByBytes' = memoByBytes,
    memoBySlot' = memoBySlot,
    settleReads' = settleReads,
    preimageDecodes' = preimageDecodes,
    malformedReads' = malformedReads,
    evictedMisses' = evictedMisses,
    distinctValidDecoded' = distinctValidDecoded,
    preimageMemoSoundFlag' = preimageMemoSoundFlag,
    noMalformedCachedFlag' = noMalformedCachedFlag,
    reachedPreimageMemoHit' = reachedPreimageMemoHit,
    reachedPreimageMutationMiss' = reachedPreimageMutationMiss,
    reachedMalformedRefused' = reachedMalformedRefused,
    unchangedCarrier,
  }

  action evictPreimageMemo: bool = all {
    memoByBytes.keys().size() > 0,
    memoByBytes' = Map(),
    mode' = mode,
    rowBytes' = rowBytes,
    memoBySlot' = memoBySlot,
    settleReads' = settleReads,
    preimageDecodes' = preimageDecodes,
    malformedReads' = malformedReads,
    evictedMisses' = evictedMisses + memoByBytes.keys().size(),
    distinctValidDecoded' = distinctValidDecoded,
    preimageMemoSoundFlag' = preimageMemoSoundFlag,
    noMalformedCachedFlag' = noMalformedCachedFlag,
    reachedPreimageMemoHit' = reachedPreimageMemoHit,
    reachedPreimageMutationMiss' = reachedPreimageMutationMiss,
    reachedMalformedRefused' = reachedMalformedRefused,
    unchangedCarrier,
  }

  action readSettlementPreimageRow(slot: int): bool = all {
    settleReads < MAX_SETTLE_READS,
    ROW_SLOTS.contains(slot),
    val raw = rowBytes.get(slot)
    val expected = oracleDecodePreimage(raw)
    val byteHit = (mode != "full") and (mode != "stalePreimageCapacity") and memoByBytes.keys().contains(raw)
    val slotHit = (mode == "stalePreimageCapacity") and memoBySlot.keys().contains(slot)
    val isHit = byteHit or slotHit
    val actual =
      if (byteHit) memoByBytes.get(raw)
      else if (slotHit) memoBySlot.get(slot)
      else if (mode == "cacheMalformedPreimage" and raw == MALFORMED_BYTES) 0
      else expected
    val decodedNow = if (isHit) 0 else 1
    // Update exact-bytes memo (bounded by MEMO_CAP; never caches malformed unless mutant):
    val shouldCacheBytes =
      not(isHit) and (mode != "full") and (mode != "stalePreimageCapacity") and
      ((expected != REFUSED) or (mode == "cacheMalformedPreimage"))
    val capEvicted =
      if (shouldCacheBytes and memoByBytes.keys().size() >= MEMO_CAP) memoByBytes.keys().size()
      else 0
    val baseBytesMemo =
      if (capEvicted > 0) Map()
      else memoByBytes
    val nextMemoByBytes =
      if (shouldCacheBytes) baseBytesMemo.put(raw, actual)
      else memoByBytes
    val nextMemoBySlot =
      if ((mode == "stalePreimageCapacity") and not(slotHit) and (expected != REFUSED))
        memoBySlot.put(slot, actual)
      else memoBySlot
    val soundNow = (actual == expected)
    val noMalformedNow = not(nextMemoByBytes.keys().contains(MALFORMED_BYTES))
    val wasAlreadySeenValid = distinctValidDecoded.contains(raw)
    all {
      mode' = mode,
      rowBytes' = rowBytes,
      memoByBytes' = nextMemoByBytes,
      memoBySlot' = nextMemoBySlot,
      settleReads' = settleReads + 1,
      preimageDecodes' = preimageDecodes + decodedNow,
      malformedReads' = if (raw == MALFORMED_BYTES) malformedReads + 1 else malformedReads,
      evictedMisses' = evictedMisses + capEvicted,
      distinctValidDecoded' = if (not(isHit) and expected != REFUSED) distinctValidDecoded.union(Set(raw)) else distinctValidDecoded,
      preimageMemoSoundFlag' = (preimageMemoSoundFlag and soundNow),
      noMalformedCachedFlag' = (noMalformedCachedFlag and noMalformedNow),
      reachedPreimageMemoHit' = (reachedPreimageMemoHit or (isHit and soundNow)),
      reachedPreimageMutationMiss' = (reachedPreimageMutationMiss or (not(isHit) and (settleReads > 0) and (expected != REFUSED) and not(wasAlreadySeenValid))),
      reachedMalformedRefused' = (reachedMalformedRefused or ((raw == MALFORMED_BYTES) and (actual == REFUSED))),
      unchangedCarrier,
    }
  }

  action step = any {
    nondet prepOnly = oneOf(Set(true, false))
    nondet replOmitted = oneOf(Set(true, false))
    nondet staticPresent = oneOf(Set(true, false))
    openReservation(prepOnly, replOmitted, staticPresent),
    releaseReservation,
    newSeed,
    nondet jv = oneOf(JOURNAL_VALS)
    chargeObservationCarriers(jv),
    nondet s = oneOf(ROW_SLOTS)
    nondet nb = oneOf(ALL_PREIMAGES)
    mutateIssuedRow(s, nb),
    evictPreimageMemo,
    nondet s2 = oneOf(ROW_SLOTS)
    readSettlementPreimageRow(s2),
  }

  // ---- Safety and work-bound invariants ----
  val carrierAccountingSound = carrierAccountingSoundFlag
  val carrierCapSound = carrierCapSoundFlag
  val preimageMemoSound = preimageMemoSoundFlag
  val noMalformedCached = noMalformedCachedFlag
  val memoSizeBounded = memoByBytes.keys().size() <= MEMO_CAP

  val safety =
    carrierAccountingSound and carrierCapSound and
    preimageMemoSound and noMalformedCached and memoSizeBounded

  // In fix mode: at most 1 static encode per distinct source + 1 journal encode per fallback quote.
  val carrierEncodesBounded =
    carrierEncodes <= distinctSourcesCached.size() + fallbackQuotes

  // In fix mode: decodes <= distinct valid preimages + malformed reads + post-eviction re-decodes.
  val preimageDecodesBounded =
    preimageDecodes <= distinctValidDecoded.size() + malformedReads + evictedMisses

  // ---- Deterministic scenario tests ----

  run fixCarrierWidthZeroEncodesTest = {
    init
      .then(openReservation(true, true, true))
      .then(chargeObservationCarriers(2)) // caches static carrier once (1 encode), journal width (0 encodes)
      .then(chargeObservationCarriers(3)) // 0 encodes for both journal and static!
      .then(chargeObservationCarriers(4)) // 0 encodes!
      .then(all {
        assert(safety),
        assert(carrierEncodesBounded),
        assert(carrierEncodes == 1),
        assert(reachedWidthChargeHit),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run fixCarrierOverCapAndBudgetRefusedTest = {
    init
      .then(openReservation(true, true, false))
      .then(chargeObservationCarriers(OVER_CAP_JOURNAL)) // > CARRIER_MAX_BYTES -> refused
      .then(chargeObservationCarriers(4)) // 5 + 4 + 2 = 11 > 10 -> proof budget refused
      .then(releaseReservation)
      .then(openReservation(true, true, true))
      .then(chargeObservationCarriers(4)) // 5 + 4 + 0 = 9 <= 10 -> ok
      .then(all {
        assert(safety),
        assert(reachedCarrierOverCapRefused),
        assert(reachedProofBudgetRefused),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run fixPreimageMemoAndMutationTest = {
    init
      .then(readSettlementPreimageRow(0)) // miss -> decode (bytes=0)
      .then(readSettlementPreimageRow(1)) // miss -> decode (bytes=1)
      .then(readSettlementPreimageRow(0)) // hit -> 0 decodes
      .then(readSettlementPreimageRow(1)) // hit -> 0 decodes
      .then(all {
        assert(safety),
        assert(preimageDecodesBounded),
        assert(preimageDecodes == 2),
        assert(reachedPreimageMemoHit),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run fixPreimageMutationAndMalformedTest = {
    init
      .then(readSettlementPreimageRow(0)) // miss -> decode 0
      .then(mutateIssuedRow(0, 2))        // mutate bytes -> 2
      .then(readSettlementPreimageRow(0)) // miss -> decode 2 (not stale!)
      .then(mutateIssuedRow(0, MALFORMED_BYTES))
      .then(readSettlementPreimageRow(0)) // refused, never cached
      .then(all {
        assert(safety),
        assert(preimageDecodesBounded),
        assert(reachedPreimageMutationMiss),
        assert(reachedMalformedRefused),
        assert(noMalformedCached),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run fullViolatesBoundsTest = {
    initFull
      .then(openReservation(true, true, true))
      .then(chargeObservationCarriers(2))
      .then(chargeObservationCarriers(3))
      .then(readSettlementPreimageRow(0))
      .then(readSettlementPreimageRow(0))
      .then(all {
        assert(safety),
        assert(not(carrierEncodesBounded)),
        assert(not(preimageDecodesBounded)),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run underChargeCarrierWidthViolatesSoundTest = {
    initUnderChargeCarrierWidth
      .then(openReservation(true, true, true))
      .then(chargeObservationCarriers(2))
      .then(all {
        assert(not(carrierAccountingSound)),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run skipMaxBytesCapViolatesCapTest = {
    initSkipMaxBytesCap
      .then(openReservation(true, true, true))
      .then(chargeObservationCarriers(OVER_CAP_JOURNAL))
      .then(all {
        assert(not(carrierCapSound)),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run stalePreimageCapacityViolatesSoundTest = {
    initStalePreimageCapacity
      .then(readSettlementPreimageRow(0))
      .then(mutateIssuedRow(0, 2))
      .then(readSettlementPreimageRow(0))
      .then(all {
        assert(not(preimageMemoSound)),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }

  run cacheMalformedPreimageViolatesSoundTest = {
    initCacheMalformedPreimage
      .then(mutateIssuedRow(0, MALFORMED_BYTES))
      .then(readSettlementPreimageRow(0))
      .then(all {
        assert(not(noMalformedCached)),
        assert(not(preimageMemoSound)),
        unchangedCarrier,
        unchangedPreimage,
        mode' = mode,
      })
  }
}
