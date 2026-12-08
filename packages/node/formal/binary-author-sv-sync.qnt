// Binary AuthorSequenceVector Sync (v2), Phase 7b RLE Availability Bitmap, and
// Salted Bloom-Sync Advisory Transport Filter formal model (Track 12c, Wave 2 Rank 8, rows 493-498).
//
// Models four core invariants across the three purely-advisory transport optimizations:
//   1. Completeness / no silent drop (`invNoSilentDrop`):
//      When an honest receiver builds an AuthorSequenceVector `(svAnchor, svHighSeq, svGaps)` from
//      its admitted set on the same epoch anchor as an honest sender, every vertex held by the
//      sender that the receiver lacks lies either above `svHighSeq[author]` or inside `svGaps`.
//      Windowed delta batches (bounded size <= BATCH_CAP) deliver missing vertices until the
//      receiver converges with ZERO silent drops (eliminating the 64-tip summary cliff).
//   2. Epoch anchor binding (`invEpochAnchorBinding`):
//      When `svAnchor != senderAnchor`, the sender NEVER mixes sequence vectors across epochs or
//      emits SV v2 delta batches; instead it triggers automatic fallback to exact digest sync.
//   3. Zero bypass of authenticated admission & lying-peer safety (`invZeroAdmissionBypass`):
//      Forged or equivocating vertices injected onto the wire (via SV v2 delta batches or
//      bloom-sync) are ALWAYS rejected by authenticated admission; a lying peer advertising an
//      inflated `highSeq` never mutates or poisons an honest peer's admitted state.
//   4. Phase 7b RLE availability bitmap exactness & DoS bound (`invRleBitmapExactAndBounded`):
//      An accepted RLE-encoded `probeManifest` decodes to the exact same available-segment bitset
//      as the mirror's ground-truth availability set and strictly obeys the `MAX_SEGMENTS` cap
//      (rejecting malicious DoS run-length expansions).
//
// Negative-control mutants (each violated in PR simulation and Nightly Apalache):
//   stepDropGapMutant         - sender ignores `svGaps` and only offers `seq > svHighSeq[a]`,
//                               silently dropping out-of-order holes (violates invNoSilentDrop).
//   stepCrossEpochMixMutant   - sender emits SV delta batches across mismatched `svAnchor !=
//                               senderAnchor` (violates invEpochAnchorBinding).
//   stepBypassAdmissionMutant - receiver admits a forged/equivocating vertex from SV v2 or
//                               bloom-sync without authenticated verification (violates
//                               invZeroAdmissionBypass).
//   stepRleOverflowMutant     - RLE decoder accepts an unbounded DoS expansion or mismatched
//                               segment set (violates invRleBitmapExactAndBounded).
module binaryAuthorSvSync {
  pure val AUTHORS = Set(1, 2)
  pure val SEQS = Set(0, 1, 2, 3)
  // 6 honest vertex slots: author 1 has vertices 1..3 (seq 1..3), author 2 has 4..6 (seq 1..3).
  pure val VERTICES = Set(1, 2, 3, 4, 5, 6)
  pure val ANCHORS = Set(1, 2)
  pure val BATCH_CAP = 2

  // Phase 7b RLE availability bitmap domain: 4 segments (indices 0..3), hard DoS cap = 4.
  pure val SEGMENTS = Set(0, 1, 2, 3)
  pure val MAX_SEGMENTS = 4

  pure def authorOf(v: int): int = if (v <= 3) 1 else 2
  pure def seqOf(v: int): int = if (v <= 3) v else v - 3

  // Highest sequence held by `held` for author `a` (0 if none).
  pure def maxHeldSeq(held: Set[int], a: int): int =
    if (held.exists(v => authorOf(v) == a and seqOf(v) == 3)) 3
    else if (held.exists(v => authorOf(v) == a and seqOf(v) == 2)) 2
    else if (held.exists(v => authorOf(v) == a and seqOf(v) == 1)) 1
    else 0

  // Missing vertices strictly below or at `highSeq[a]` for honest set `held` (reported gaps).
  pure def gapsFor(held: Set[int], highSeq: int -> int): Set[int] =
    VERTICES.filter(v => seqOf(v) <= highSeq.get(authorOf(v)) and not(held.contains(v)))

  // Whether `v` is needed according to an SV `(highSeq, gaps)`.
  pure def svNeeds(v: int, highSeq: int -> int, gaps: Set[int]): bool =
    (seqOf(v) > highSeq.get(authorOf(v))) or gaps.contains(v)

  // Honest peer states.
  var senderAnchor: int
  var receiverAnchor: int
  var senderHeld: Set[int]
  var receiverHeld: Set[int]

  // Active SV v2 sync request state.
  var svActive: bool
  var svAnchor: int
  var svHighSeq: int -> int
  var svGaps: Set[int]
  var svFromHonestReceiver: bool

  // Windowed delta batch & fallback state.
  var inFlightBatch: Set[int]
  var batchAnchor: int
  var forgedInFlight: bool
  var fallbackTriggered: bool

  // Phase 7b RLE availability bitmap probe state.
  var rleMirrorSet: Set[int]
  var rleDecodedSet: Set[int]
  var rleDecodedCount: int
  var rleAccepted: bool

  // Audit flags (always false in fixed mode; tripped only by broken mutants).
  var everSilentDrop: bool
  var everCrossEpochMix: bool
  var everForgedAdmitted: bool
  var everRleMismatchOrOverflow: bool

  // Non-vacuity witnesses.
  var everDeltaBatchDelivered: bool
  var everGapRepaired: bool
  var everAnchorFallback: bool
  var everForgedRejected: bool
  var everRleProbeVerified: bool

  action init = all {
    senderAnchor' = 1,
    receiverAnchor' = 1,
    senderHeld' = Set(),
    receiverHeld' = Set(),
    svActive' = false,
    svAnchor' = 1,
    svHighSeq' = AUTHORS.mapBy(_ => 0),
    svGaps' = Set(),
    svFromHonestReceiver' = true,
    inFlightBatch' = Set(),
    batchAnchor' = 1,
    forgedInFlight' = false,
    fallbackTriggered' = false,
    rleMirrorSet' = Set(),
    rleDecodedSet' = Set(),
    rleDecodedCount' = 0,
    rleAccepted' = false,
    everSilentDrop' = false,
    everCrossEpochMix' = false,
    everForgedAdmitted' = false,
    everRleMismatchOrOverflow' = false,
    everDeltaBatchDelivered' = false,
    everGapRepaired' = false,
    everAnchorFallback' = false,
    everForgedRejected' = false,
    everRleProbeVerified' = false,
  }

  // Honest sender admits a new vertex `v` in its current epoch.
  action senderAdmit(v: int): bool = all {
    VERTICES.contains(v),
    not(senderHeld.contains(v)),
    senderAnchor' = senderAnchor,
    receiverAnchor' = receiverAnchor,
    senderHeld' = senderHeld.union(Set(v)),
    receiverHeld' = receiverHeld,
    svActive' = svActive,
    svAnchor' = svAnchor,
    svHighSeq' = svHighSeq,
    svGaps' = svGaps,
    svFromHonestReceiver' = svFromHonestReceiver,
    inFlightBatch' = inFlightBatch,
    batchAnchor' = batchAnchor,
    forgedInFlight' = forgedInFlight,
    fallbackTriggered' = fallbackTriggered,
    rleMirrorSet' = rleMirrorSet,
    rleDecodedSet' = rleDecodedSet,
    rleDecodedCount' = rleDecodedCount,
    rleAccepted' = rleAccepted,
    everSilentDrop' = everSilentDrop,
    everCrossEpochMix' = everCrossEpochMix,
    everForgedAdmitted' = everForgedAdmitted,
    everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
    everDeltaBatchDelivered' = everDeltaBatchDelivered,
    everGapRepaired' = everGapRepaired,
    everAnchorFallback' = everAnchorFallback,
    everForgedRejected' = everForgedRejected,
    everRleProbeVerified' = everRleProbeVerified,
  }

  // Honest receiver receives a vertex directly out-of-order (creating a gap below maxHeldSeq).
  action receiverDirectAdmit(v: int): bool = all {
    VERTICES.contains(v),
    senderAnchor == receiverAnchor,
    senderHeld.contains(v),
    not(receiverHeld.contains(v)),
    not(svActive),
    inFlightBatch == Set(),
    senderAnchor' = senderAnchor,
    receiverAnchor' = receiverAnchor,
    senderHeld' = senderHeld,
    receiverHeld' = receiverHeld.union(Set(v)),
    svActive' = svActive,
    svAnchor' = svAnchor,
    svHighSeq' = svHighSeq,
    svGaps' = svGaps,
    svFromHonestReceiver' = svFromHonestReceiver,
    inFlightBatch' = inFlightBatch,
    batchAnchor' = batchAnchor,
    forgedInFlight' = forgedInFlight,
    fallbackTriggered' = fallbackTriggered,
    rleMirrorSet' = rleMirrorSet,
    rleDecodedSet' = rleDecodedSet,
    rleDecodedCount' = rleDecodedCount,
    rleAccepted' = rleAccepted,
    everSilentDrop' = everSilentDrop,
    everCrossEpochMix' = everCrossEpochMix,
    everForgedAdmitted' = everForgedAdmitted,
    everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
    everDeltaBatchDelivered' = everDeltaBatchDelivered,
    everGapRepaired' = everGapRepaired,
    everAnchorFallback' = everAnchorFallback,
    everForgedRejected' = everForgedRejected,
    everRleProbeVerified' = everRleProbeVerified,
  }

  // Honest sender rolls over to epoch anchor 2 (creating a cross-epoch mismatch with receiver on 1).
  action senderAdvanceEpoch: bool = all {
    senderAnchor == 1,
    not(svActive),
    inFlightBatch == Set(),
    senderAnchor' = 2,
    receiverAnchor' = receiverAnchor,
    senderHeld' = Set(),
    receiverHeld' = receiverHeld,
    svActive' = false,
    svAnchor' = svAnchor,
    svHighSeq' = svHighSeq,
    svGaps' = svGaps,
    svFromHonestReceiver' = svFromHonestReceiver,
    inFlightBatch' = Set(),
    batchAnchor' = batchAnchor,
    forgedInFlight' = forgedInFlight,
    fallbackTriggered' = false,
    rleMirrorSet' = rleMirrorSet,
    rleDecodedSet' = rleDecodedSet,
    rleDecodedCount' = rleDecodedCount,
    rleAccepted' = rleAccepted,
    everSilentDrop' = everSilentDrop,
    everCrossEpochMix' = everCrossEpochMix,
    everForgedAdmitted' = everForgedAdmitted,
    everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
    everDeltaBatchDelivered' = everDeltaBatchDelivered,
    everGapRepaired' = everGapRepaired,
    everAnchorFallback' = everAnchorFallback,
    everForgedRejected' = everForgedRejected,
    everRleProbeVerified' = everRleProbeVerified,
  }

  // Honest receiver encodes and sends its binary AuthorSequenceVector (highSeq + exact gap ranges).
  action sendHonestSvRequest: bool = all {
    not(svActive),
    inFlightBatch == Set(),
    val high = AUTHORS.mapBy(a => maxHeldSeq(receiverHeld, a))
    val gaps = gapsFor(receiverHeld, high)
    all {
      senderAnchor' = senderAnchor,
      receiverAnchor' = receiverAnchor,
      senderHeld' = senderHeld,
      receiverHeld' = receiverHeld,
      svActive' = true,
      svAnchor' = receiverAnchor,
      svHighSeq' = high,
      svGaps' = gaps,
      svFromHonestReceiver' = true,
      inFlightBatch' = Set(),
      batchAnchor' = batchAnchor,
      forgedInFlight' = forgedInFlight,
      fallbackTriggered' = false,
      rleMirrorSet' = rleMirrorSet,
      rleDecodedSet' = rleDecodedSet,
      rleDecodedCount' = rleDecodedCount,
      rleAccepted' = rleAccepted,
      everSilentDrop' = everSilentDrop,
      everCrossEpochMix' = everCrossEpochMix,
      everForgedAdmitted' = everForgedAdmitted,
      everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
      everDeltaBatchDelivered' = everDeltaBatchDelivered,
      everGapRepaired' = everGapRepaired,
      everAnchorFallback' = everAnchorFallback,
      everForgedRejected' = everForgedRejected,
      everRleProbeVerified' = everRleProbeVerified,
    }
  }

  // A lying peer sends an inflated highSeq SV request. It NEVER alters honest receiverHeld.
  action sendLyingInflatedSvRequest: bool = all {
    not(svActive),
    inFlightBatch == Set(),
    senderAnchor' = senderAnchor,
    receiverAnchor' = receiverAnchor,
    senderHeld' = senderHeld,
    receiverHeld' = receiverHeld,
    svActive' = true,
    svAnchor' = senderAnchor,
    svHighSeq' = AUTHORS.mapBy(_ => 3),
    svGaps' = Set(),
    svFromHonestReceiver' = false,
    inFlightBatch' = Set(),
    batchAnchor' = batchAnchor,
    forgedInFlight' = forgedInFlight,
    fallbackTriggered' = false,
    rleMirrorSet' = rleMirrorSet,
    rleDecodedSet' = rleDecodedSet,
    rleDecodedCount' = rleDecodedCount,
    rleAccepted' = rleAccepted,
    everSilentDrop' = everSilentDrop,
    everCrossEpochMix' = everCrossEpochMix,
    everForgedAdmitted' = everForgedAdmitted,
    everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
    everDeltaBatchDelivered' = everDeltaBatchDelivered,
    everGapRepaired' = everGapRepaired,
    everAnchorFallback' = everAnchorFallback,
    everForgedRejected' = everForgedRejected,
    everRleProbeVerified' = everRleProbeVerified,
  }

  // Sender answers an active SV v2 request.
  // - On anchor mismatch (`svAnchor != senderAnchor`): triggers exact-sync fallback without emitting
  //   a cross-epoch SV delta batch (unless broken mutant `crossEpochMix` ignores the anchor check).
  // - On matching anchor: computes missing vertices using `svNeeds` (both `seq > svHighSeq[a]` AND
  //   `svGaps`), framing up to `BATCH_CAP` vertices per delta batch. In `dropGap` mutant, sender
  //   ignores `svGaps`, causing a silent drop when honest receiver has a gap!
  action answerSvRequest(mode: str, batch: Set[int]): bool = all {
    svActive,
    inFlightBatch == Set(),
    batch.subseteq(senderHeld),
    batch.size() <= BATCH_CAP,
    if (svAnchor != senderAnchor) {
      if (mode == "crossEpochMix") {
        // Broken mutant: emits SV batch across mismatched epoch anchors.
        all {
          senderAnchor' = senderAnchor,
          receiverAnchor' = receiverAnchor,
          senderHeld' = senderHeld,
          receiverHeld' = receiverHeld,
          svActive' = false,
          svAnchor' = svAnchor,
          svHighSeq' = svHighSeq,
          svGaps' = svGaps,
          svFromHonestReceiver' = svFromHonestReceiver,
          inFlightBatch' = batch,
          batchAnchor' = senderAnchor,
          forgedInFlight' = forgedInFlight,
          fallbackTriggered' = false,
          rleMirrorSet' = rleMirrorSet,
          rleDecodedSet' = rleDecodedSet,
          rleDecodedCount' = rleDecodedCount,
          rleAccepted' = rleAccepted,
          everSilentDrop' = everSilentDrop,
          everCrossEpochMix' = true,
          everForgedAdmitted' = everForgedAdmitted,
          everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
          everDeltaBatchDelivered' = everDeltaBatchDelivered,
          everGapRepaired' = everGapRepaired,
          everAnchorFallback' = everAnchorFallback,
          everForgedRejected' = everForgedRejected,
          everRleProbeVerified' = everRleProbeVerified,
        }
      } else {
        // Fixed: anchor mismatch triggers automatic exact digest fallback; zero SV batch sent.
        all {
          batch == Set(),
          senderAnchor' = senderAnchor,
          receiverAnchor' = receiverAnchor,
          senderHeld' = senderHeld,
          receiverHeld' = receiverHeld,
          svActive' = false,
          svAnchor' = svAnchor,
          svHighSeq' = svHighSeq,
          svGaps' = svGaps,
          svFromHonestReceiver' = svFromHonestReceiver,
          inFlightBatch' = Set(),
          batchAnchor' = batchAnchor,
          forgedInFlight' = forgedInFlight,
          fallbackTriggered' = true,
          rleMirrorSet' = rleMirrorSet,
          rleDecodedSet' = rleDecodedSet,
          rleDecodedCount' = rleDecodedCount,
          rleAccepted' = rleAccepted,
          everSilentDrop' = everSilentDrop,
          everCrossEpochMix' = everCrossEpochMix,
          everForgedAdmitted' = everForgedAdmitted,
          everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
          everDeltaBatchDelivered' = everDeltaBatchDelivered,
          everGapRepaired' = everGapRepaired,
          everAnchorFallback' = true,
          everForgedRejected' = everForgedRejected,
          everRleProbeVerified' = everRleProbeVerified,
        }
      }
    } else {
      val trueMissing = senderHeld.filter(v => svNeeds(v, svHighSeq, svGaps))
      val offeredUniverse =
        if (mode == "dropGap") senderHeld.filter(v => seqOf(v) > svHighSeq.get(authorOf(v)))
        else trueMissing
      val dropped = svFromHonestReceiver and trueMissing.exclude(offeredUniverse) != Set()
      all {
        batch.subseteq(offeredUniverse),
        (offeredUniverse == Set() implies batch == Set()),
        (offeredUniverse != Set() implies batch != Set()),
        senderAnchor' = senderAnchor,
        receiverAnchor' = receiverAnchor,
        senderHeld' = senderHeld,
        receiverHeld' = receiverHeld,
        svActive' = false,
        svAnchor' = svAnchor,
        svHighSeq' = svHighSeq,
        svGaps' = svGaps,
        svFromHonestReceiver' = svFromHonestReceiver,
        inFlightBatch' = batch,
        batchAnchor' = senderAnchor,
        forgedInFlight' = forgedInFlight,
        fallbackTriggered' = false,
        rleMirrorSet' = rleMirrorSet,
        rleDecodedSet' = rleDecodedSet,
        rleDecodedCount' = rleDecodedCount,
        rleAccepted' = rleAccepted,
        everSilentDrop' = (everSilentDrop or dropped),
        everCrossEpochMix' = everCrossEpochMix,
        everForgedAdmitted' = everForgedAdmitted,
        everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
        everDeltaBatchDelivered' = everDeltaBatchDelivered,
        everGapRepaired' = everGapRepaired,
        everAnchorFallback' = everAnchorFallback,
        everForgedRejected' = everForgedRejected,
        everRleProbeVerified' = everRleProbeVerified,
      }
    }
  }

  // Honest receiver receives a windowed delta batch and runs authenticated admission on every vertex.
  // Batches from a mismatched anchor are discarded cleanly without mutating receiverHeld.
  action deliverDeltaBatch: bool = all {
    inFlightBatch != Set(),
    val sameAnchor = (batchAnchor == receiverAnchor)
    val repairedGap = sameAnchor and inFlightBatch.exists(v => svFromHonestReceiver and svGaps.contains(v))
    all {
      senderAnchor' = senderAnchor,
      receiverAnchor' = receiverAnchor,
      senderHeld' = senderHeld,
      receiverHeld' = if (sameAnchor) receiverHeld.union(inFlightBatch) else receiverHeld,
      svActive' = svActive,
      svAnchor' = svAnchor,
      svHighSeq' = svHighSeq,
      svGaps' = svGaps,
      svFromHonestReceiver' = svFromHonestReceiver,
      inFlightBatch' = Set(),
      batchAnchor' = batchAnchor,
      forgedInFlight' = forgedInFlight,
      fallbackTriggered' = (fallbackTriggered or not(sameAnchor)),
      rleMirrorSet' = rleMirrorSet,
      rleDecodedSet' = rleDecodedSet,
      rleDecodedCount' = rleDecodedCount,
      rleAccepted' = rleAccepted,
      everSilentDrop' = everSilentDrop,
      everCrossEpochMix' = everCrossEpochMix,
      everForgedAdmitted' = everForgedAdmitted,
      everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
      everDeltaBatchDelivered' = (everDeltaBatchDelivered or sameAnchor),
      everGapRepaired' = (everGapRepaired or repairedGap),
      everAnchorFallback' = (everAnchorFallback or not(sameAnchor)),
      everForgedRejected' = everForgedRejected,
      everRleProbeVerified' = everRleProbeVerified,
    }
  }

  // Attacker injects a forged or equivocating vertex onto SV v2 / bloom-sync transport.
  action injectForgedVertex: bool = all {
    not(forgedInFlight),
    senderAnchor' = senderAnchor,
    receiverAnchor' = receiverAnchor,
    senderHeld' = senderHeld,
    receiverHeld' = receiverHeld,
    svActive' = svActive,
    svAnchor' = svAnchor,
    svHighSeq' = svHighSeq,
    svGaps' = svGaps,
    svFromHonestReceiver' = svFromHonestReceiver,
    inFlightBatch' = inFlightBatch,
    batchAnchor' = batchAnchor,
    forgedInFlight' = true,
    fallbackTriggered' = fallbackTriggered,
    rleMirrorSet' = rleMirrorSet,
    rleDecodedSet' = rleDecodedSet,
    rleDecodedCount' = rleDecodedCount,
    rleAccepted' = rleAccepted,
    everSilentDrop' = everSilentDrop,
    everCrossEpochMix' = everCrossEpochMix,
    everForgedAdmitted' = everForgedAdmitted,
    everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
    everDeltaBatchDelivered' = everDeltaBatchDelivered,
    everGapRepaired' = everGapRepaired,
    everAnchorFallback' = everAnchorFallback,
    everForgedRejected' = everForgedRejected,
    everRleProbeVerified' = everRleProbeVerified,
  }

  // Receiver processes a forged/equivocating vertex arriving over SV v2 or bloom-sync.
  // In FIXED mode, full cryptographic admission ALWAYS rejects it (zero bypass).
  // In `bypassAdmission` mutant, the receiver skips admission and accepts the forged vertex!
  action processForgedVertex(mode: str): bool = all {
    forgedInFlight,
    val bypassed = (mode == "bypassAdmission")
    all {
      senderAnchor' = senderAnchor,
      receiverAnchor' = receiverAnchor,
      senderHeld' = senderHeld,
      receiverHeld' = receiverHeld,
      svActive' = svActive,
      svAnchor' = svAnchor,
      svHighSeq' = svHighSeq,
      svGaps' = svGaps,
      svFromHonestReceiver' = svFromHonestReceiver,
      inFlightBatch' = inFlightBatch,
      batchAnchor' = batchAnchor,
      forgedInFlight' = false,
      fallbackTriggered' = (fallbackTriggered or not(bypassed)),
      rleMirrorSet' = rleMirrorSet,
      rleDecodedSet' = rleDecodedSet,
      rleDecodedCount' = rleDecodedCount,
      rleAccepted' = rleAccepted,
      everSilentDrop' = everSilentDrop,
      everCrossEpochMix' = everCrossEpochMix,
      everForgedAdmitted' = (everForgedAdmitted or bypassed),
      everRleMismatchOrOverflow' = everRleMismatchOrOverflow,
      everDeltaBatchDelivered' = everDeltaBatchDelivered,
      everGapRepaired' = everGapRepaired,
      everAnchorFallback' = everAnchorFallback,
      everForgedRejected' = (everForgedRejected or not(bypassed)),
      everRleProbeVerified' = everRleProbeVerified,
    }
  }

  // Phase 7b RLE availability bitmap probe: mirror has subset `avail` of `SEGMENTS` and sends
  // an RLE-encoded probe with claimed total segment count `claimedTotal` (either exact `MAX_SEGMENTS`
  // or an adversarial DoS expansion `MAX_SEGMENTS + 1`).
  // In FIXED mode: bounded decode rejects `claimedTotal > MAX_SEGMENTS` and decodes exact `avail`.
  // In `rleOverflow` mutant: decoder accepts an unbounded DoS expansion (`claimedTotal > MAX_SEGMENTS`).
  action probeRleBitmap(mode: str, avail: Set[int], claimedTotal: int): bool = all {
    avail.subseteq(SEGMENTS),
    Set(MAX_SEGMENTS, MAX_SEGMENTS + 1).contains(claimedTotal),
    val overflows = claimedTotal > MAX_SEGMENTS
    val acceptProbe = (not(overflows)) or (mode == "rleOverflow")
    val decoded = if (acceptProbe) avail else Set()
    val decodedCount = if (acceptProbe) claimedTotal else 0
    all {
      senderAnchor' = senderAnchor,
      receiverAnchor' = receiverAnchor,
      senderHeld' = senderHeld,
      receiverHeld' = receiverHeld,
      svActive' = svActive,
      svAnchor' = svAnchor,
      svHighSeq' = svHighSeq,
      svGaps' = svGaps,
      svFromHonestReceiver' = svFromHonestReceiver,
      inFlightBatch' = inFlightBatch,
      batchAnchor' = batchAnchor,
      forgedInFlight' = forgedInFlight,
      fallbackTriggered' = fallbackTriggered,
      rleMirrorSet' = avail,
      rleDecodedSet' = decoded,
      rleDecodedCount' = decodedCount,
      rleAccepted' = acceptProbe,
      everSilentDrop' = everSilentDrop,
      everCrossEpochMix' = everCrossEpochMix,
      everForgedAdmitted' = everForgedAdmitted,
      everRleMismatchOrOverflow' = (
        everRleMismatchOrOverflow or
        (acceptProbe and (decoded != avail or decodedCount > MAX_SEGMENTS))
      ),
      everDeltaBatchDelivered' = everDeltaBatchDelivered,
      everGapRepaired' = everGapRepaired,
      everAnchorFallback' = everAnchorFallback,
      everForgedRejected' = everForgedRejected,
      everRleProbeVerified' = (everRleProbeVerified or (acceptProbe and not(overflows))),
    }
  }

  action stepWith(mode: str): bool = any {
    nondet v = oneOf(VERTICES) any {
      senderAdmit(v),
      receiverDirectAdmit(v),
    },
    senderAdvanceEpoch,
    sendHonestSvRequest,
    sendLyingInflatedSvRequest,
    nondet batch = oneOf(VERTICES.powerset()) {
      answerSvRequest(mode, batch)
    },
    deliverDeltaBatch,
    injectForgedVertex,
    processForgedVertex(mode),
    nondet avail = oneOf(SEGMENTS.powerset()) {
      nondet claimedTotal = oneOf(Set(MAX_SEGMENTS, MAX_SEGMENTS + 1)) {
        probeRleBitmap(mode, avail, claimedTotal)
      }
    },
  }

  action step = stepWith("fixed")
  action stepDropGapMutant = stepWith("dropGap")
  action stepCrossEpochMixMutant = stepWith("crossEpochMix")
  action stepBypassAdmissionMutant = stepWith("bypassAdmission")
  action stepRleOverflowMutant = stepWith("rleOverflow")

  // Invariant 1: Completeness / no silent drop — every missing vertex (above highSeq or inside
  // a reported gap) is covered by honest SV requests; zero silent drops ever occur.
  val invNoSilentDrop: bool = all {
    not(everSilentDrop),
    (svActive and svFromHonestReceiver and svAnchor == receiverAnchor) implies (
      VERTICES.forall(v =>
        not(receiverHeld.contains(v)) implies svNeeds(v, svHighSeq, svGaps)
      )
    ),
  }

  // Invariant 2: Epoch anchor binding — mismatched epoch anchors never mix vectors or emit SV
  // delta batches across epochs.
  val invEpochAnchorBinding: bool = all {
    not(everCrossEpochMix),
    (inFlightBatch != Set()) implies (batchAnchor == senderAnchor and svAnchor == senderAnchor),
  }

  // Invariant 3: Zero bypass of authenticated admission — no forged/equivocating vertex is ever
  // admitted, and honest receiver state only contains honest same-epoch vertices (bounded batches).
  val invZeroAdmissionBypass: bool = all {
    not(everForgedAdmitted),
    inFlightBatch.size() <= BATCH_CAP,
    (senderAnchor == receiverAnchor) implies receiverHeld.subseteq(senderHeld),
  }

  // Invariant 4: Phase 7b RLE availability bitmap exactness & bounded decode against DoS.
  val invRleBitmapExactAndBounded: bool = all {
    not(everRleMismatchOrOverflow),
    rleAccepted implies (rleDecodedSet == rleMirrorSet and rleDecodedCount <= MAX_SEGMENTS),
  }

  val safety: bool = all {
    invNoSilentDrop,
    invEpochAnchorBinding,
    invZeroAdmissionBypass,
    invRleBitmapExactAndBounded,
  }

  // Inductive invariant for unbounded Apalache verification:
  //   init => inductiveSafety, inductiveSafety /\ step => inductiveSafety', inductiveSafety => safety.
  val inductiveSafety: bool = all {
    ANCHORS.contains(senderAnchor),
    ANCHORS.contains(receiverAnchor),
    receiverAnchor == 1,
    senderHeld.in(VERTICES.powerset()),
    receiverHeld.in(VERTICES.powerset()),
    svActive.in(Bool),
    ANCHORS.contains(svAnchor),
    svHighSeq.in(AUTHORS.setOfMaps(SEQS)),
    svGaps.in(VERTICES.powerset()),
    svFromHonestReceiver.in(Bool),
    inFlightBatch.in(VERTICES.powerset()),
    ANCHORS.contains(batchAnchor),
    inFlightBatch.subseteq(senderHeld),
    inFlightBatch.size() <= BATCH_CAP,
    forgedInFlight.in(Bool),
    fallbackTriggered.in(Bool),
    rleMirrorSet.in(SEGMENTS.powerset()),
    rleDecodedSet.in(SEGMENTS.powerset()),
    Set(0, MAX_SEGMENTS).contains(rleDecodedCount),
    rleAccepted.in(Bool),
    not(rleAccepted) implies (rleDecodedSet == Set() and rleDecodedCount == 0),
    rleAccepted implies (rleDecodedSet == rleMirrorSet and rleDecodedCount == MAX_SEGMENTS),
    svActive implies (inFlightBatch == Set()),
    (svActive and svFromHonestReceiver) implies (
      svAnchor == receiverAnchor and
      svHighSeq == AUTHORS.mapBy(a => maxHeldSeq(receiverHeld, a)) and
      svGaps == gapsFor(receiverHeld, svHighSeq)
    ),
    (inFlightBatch != Set()) implies (batchAnchor == senderAnchor and svAnchor == senderAnchor),
    (senderAnchor == receiverAnchor) implies receiverHeld.subseteq(senderHeld),
    everSilentDrop == false,
    everCrossEpochMix == false,
    everForgedAdmitted == false,
    everRleMismatchOrOverflow == false,
    everDeltaBatchDelivered.in(Bool),
    everGapRepaired.in(Bool),
    everAnchorFallback.in(Bool),
    everForgedRejected.in(Bool),
    everRleProbeVerified.in(Bool),
    safety,
  }

  // Non-vacuity witnesses.
  val reachedDeltaBatchDelivered: bool = everDeltaBatchDelivered
  val reachedGapRepaired: bool = everGapRepaired
  val reachedAnchorFallback: bool = everAnchorFallback
  val reachedForgedRejected: bool = everForgedRejected
  val reachedRleProbeVerified: bool = everRleProbeVerified

  // Deterministic unit tests.
  run deltaBatchConvergenceAndGapRepairTest =
    init
      .then(senderAdmit(1))
      .then(senderAdmit(2))
      .then(senderAdmit(3))
      .then(receiverDirectAdmit(3))
      .then(sendHonestSvRequest)
      .then(answerSvRequest("fixed", Set(1, 2)))
      .then(deliverDeltaBatch)
      .expect(
        receiverHeld == Set(1, 2, 3) and
        everDeltaBatchDelivered and
        everGapRepaired and
        safety and
        inductiveSafety
      )

  run crossEpochAnchorMismatchFallbackTest =
    init
      .then(senderAdmit(1))
      .then(senderAdvanceEpoch)
      .then(senderAdmit(4))
      .then(sendHonestSvRequest)
      .then(answerSvRequest("fixed", Set()))
      .expect(fallbackTriggered and everAnchorFallback and inFlightBatch == Set() and safety and inductiveSafety)

  run forgedVertexRejectedZeroBypassTest =
    init
      .then(injectForgedVertex)
      .then(processForgedVertex("fixed"))
      .expect(everForgedRejected and not(everForgedAdmitted) and receiverHeld == Set() and safety and inductiveSafety)

  run rleProbeExactAndDosBoundedTest =
    init
      .then(probeRleBitmap("fixed", Set(0, 2, 3), MAX_SEGMENTS))
      .expect(rleAccepted and rleDecodedSet == Set(0, 2, 3) and everRleProbeVerified and safety and inductiveSafety)
      .then(probeRleBitmap("fixed", Set(0, 1, 2, 3), MAX_SEGMENTS + 1))
      .expect(not(rleAccepted) and rleDecodedSet == Set() and safety and inductiveSafety)

  run dropGapMutantViolatesTest =
    init
      .then(senderAdmit(1))
      .then(senderAdmit(2))
      .then(receiverDirectAdmit(2))
      .then(sendHonestSvRequest)
      .then(answerSvRequest("dropGap", Set()))
      .expect(everSilentDrop and not(invNoSilentDrop))

  run crossEpochMixMutantViolatesTest =
    init
      .then(senderAdvanceEpoch)
      .then(senderAdmit(1))
      .then(sendHonestSvRequest)
      .then(answerSvRequest("crossEpochMix", Set(1)))
      .expect(everCrossEpochMix and not(invEpochAnchorBinding))

  run bypassAdmissionMutantViolatesTest =
    init
      .then(injectForgedVertex)
      .then(processForgedVertex("bypassAdmission"))
      .expect(everForgedAdmitted and not(invZeroAdmissionBypass))

  run rleOverflowMutantViolatesTest =
    init
      .then(probeRleBitmap("rleOverflow", Set(0, 1), MAX_SEGMENTS + 1))
      .expect(everRleMismatchOrOverflow and not(invRleBitmapExactAndBounded))
}
