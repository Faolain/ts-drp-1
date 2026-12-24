// Ephemeral Compact Header v4 & Dual-Mode v3/v4 Interoperability formal model
// (Track 12d, Wave 2 Rank 9, rows 499-504).
//
// Models authority-bound ephemeral frames carrying the opt-in Compact Header v4 wire format
// (`version = 4`, 1 B flags with delivery class + optional HAS_PREV_CONTEXT_TAG bit, pre-computed
// 32 B SHA-256 `contextTag = H(domain || objectId || epoch || anchorDigest || aclDigest)`,
// optional 32 B `prevContextTag` during adjacent-epoch rollovers, canonical LEB128 varint `epoch`,
// `start` and `seq`, 1 B key length, and elided `payloadLength` derived from remaining frame bytes)
// alongside full-header v2/v3 frames in dual-mode receivers.
//
// Safety invariants (all proved inductively for all depths via `inductiveSafety` in Apalache):
//   invContextIsolation           - every delivered frame (v3 or v4) binds exact (objectId, epoch,
//                                   anchor/ACL branch) matching a context the receiver itself
//                                   installed (current or adjacent previous). Cross-room or foreign-
//                                   branch frames are NEVER delivered.
//   invEpochAndAcl                - every delivered frame comes from an authorized writer under the
//                                   receiver's CURRENT epoch ACL (a sender removed at epoch >= 1 is
//                                   immediately refused) and lies within the 1-epoch adjacent window.
//   invMonotoneSeqAndFloor        - per-sender context floor never regresses across epoch rollovers
//                                   and sequenced frames strictly advance the watermark of their start
//                                   (replayed or stale sequences are refused).
//   invRestartHeard               - a sender that starts again (page reload, reopened channel) counts
//                                   from 1 again; its first frame is never refused because of what an
//                                   earlier start of it sent, while frames of the earlier start still
//                                   are not delivered twice. The bound on how many starts a receiver
//                                   keeps is not modelled (packages/ephemeral/tests/sender-restart.test.ts).
//   invBoundedPayload             - elided v4 payload length (derived from remaining frame bytes) is
//                                   always bounded by MAX_PAYLOAD (zero DoS bypass).
//   invDualModeInteroperability   - dual-mode receivers accept both v3 and v4 frames from mixed peers
//                                   with exact delivery-class preservation and identical state rules.
//
// Negative-control mutants (each violated in PR simulation and Nightly Apalache):
//   stepNoObjectBinding           - v4 contextTag omits objectId (violates invContextIsolation).
//   stepPrevAcl                   - behind-epoch frame checks previous epoch ACL (violates invEpochAndAcl).
//   stepNoSeqMonotone             - skips monotone sequence watermark check on v4 (violates invMonotoneSeqAndFloor).
//   stepSharedWatermark           - one watermark for all starts of a sender (violates invRestartHeard).
//   stepUnboundedElidedPayload    - skips maxMessageBytes check on elided v4 payload (violates invBoundedPayload).
//   stepNoFloor                   - drops per-sender context floor check (violates invMonotoneSeqAndFloor).
//   stepMisdecodeV4Flags          - fails to mask HAS_PREV_CONTEXT_TAG bit when decoding v4 delivery class
//                                   (violates invDualModeInteroperability).
module ephemeralCompactV4 {
  // Peers: 0 = creator, 1 = continuing writer, 2 = writer removed at epoch >= 1.
  pure val PEERS = Set(0, 1, 2)
  pure val OBJECTS = Set(0, 1)
  pure val EPOCHS = Set(0, 1, 2)
  pure val BRANCHES = Set(0, 1)
  // Wire versions: 3 = legacy v2/v3 header, 4 = compact v4 header.
  pure val VERSIONS = Set(3, 4)
  // Delivery classes: 1 = unreliable-unordered, 2 = unreliable-sequenced, 3 = reliable-unordered.
  pure val CLASSES = Set(1, 2, 3)
  pure val SEQS = Set(0, 1, 2, 3)
  // Payload sizes: 0..1 are within MAX_PAYLOAD (1); 2 exceeds MAX_PAYLOAD.
  pure val MAX_PAYLOAD = 1
  pure val PAYLOADS = Set(0, 1, 2)
  pure val FLOORS = Set(-1, 0, 1, 2)
  // A sender starts once or twice; each of its starts numbers its frames separately.
  pure val STARTS = Set(0, 1)
  pure val STREAMS = Set(0, 1, 2, 3, 4, 5)
  pure def streamOf(sender: int, start: int): int = sender * 2 + start

  // Peer 2 is a writer only in epoch 0; epoch >= 1 removes peer 2 from the ACL.
  pure def writers(e: int): Set[int] = if (e == 0) Set(0, 1, 2) else Set(0, 1)

  pure def noFloors: int -> int = PEERS.mapBy(_ => -1)
  pure def zeroSeqs: int -> int = STREAMS.mapBy(_ => 0)
  pure def noWatermarkEpochs: int -> int = STREAMS.mapBy(_ => -1)

  // Per-peer installed authority state.
  // Peers 0 and 1 reside in object 0 (room A); peer 2 also starts in object 0, while forged or
  // cross-room frames may originate from object 1 (room B).
  var peerObj: int -> int                  // peer -> installed objectId (0 or 1)
  var installedEpoch: int -> int           // peer -> installed honest epoch (0..2)
  var hasPrev: int -> bool                 // peer -> holds immediately preceding epoch (epoch - 1)
  var senderFloor: int -> (int -> int)     // receiver -> sender -> highest matched receiver epoch (-1..2)
  var watermarkSeq: int -> (int -> int)    // receiver -> stream -> highest delivered seq in current floor (0..3)
  var watermarkEpoch: int -> (int -> int)  // receiver -> stream -> tag epoch of watermarkSeq (-1..2)

  // Audit flags (always false in fixed mode; tripped only by broken mutants).
  var everContextLeak: bool
  var everAclViolation: bool
  var everMonotoneViolation: bool
  var everPayloadOverLimit: bool
  var everClassMismatch: bool
  var everRestartSilenced: bool

  // Non-vacuity witnesses.
  var everV3Delivered: bool
  var everV4SteadyDelivered: bool
  var everV4RolloverDelivered: bool
  var everSeqMonotoneAdvanced: bool
  var everRestartHeard: bool
  var everCrossRoomRefused: bool

  action init = all {
    peerObj' = PEERS.mapBy(_ => 0),
    installedEpoch' = PEERS.mapBy(_ => 0),
    hasPrev' = PEERS.mapBy(_ => false),
    senderFloor' = PEERS.mapBy(_ => noFloors),
    watermarkSeq' = PEERS.mapBy(_ => zeroSeqs),
    watermarkEpoch' = PEERS.mapBy(_ => noWatermarkEpochs),
    everContextLeak' = false,
    everAclViolation' = false,
    everMonotoneViolation' = false,
    everPayloadOverLimit' = false,
    everClassMismatch' = false,
    everRestartSilenced' = false,
    everV3Delivered' = false,
    everV4SteadyDelivered' = false,
    everV4RolloverDelivered' = false,
    everSeqMonotoneAdvanced' = false,
    everRestartHeard' = false,
    everCrossRoomRefused' = false,
  }

  // ---- Lifecycle transitions ---------------------------------------------------------------

  // Peer `p` installs the next adjacent epoch (creator leads; members catch up to creator).
  action installNext(p: int): bool = all {
    PEERS.contains(p),
    val cur = installedEpoch.get(p)
    val target = cur + 1
    all {
      target <= 2,
      if (p == 0) true else target <= installedEpoch.get(0),
      writers(target).contains(p),
      installedEpoch' = installedEpoch.set(p, target),
      hasPrev' = hasPrev.set(p, true),
      // Prune floors and watermarks older than target - 1 (outside adjacent window).
      senderFloor' = senderFloor.set(p, PEERS.mapBy(s =>
        if (senderFloor.get(p).get(s) < target - 1) -1 else senderFloor.get(p).get(s)
      )),
      watermarkSeq' = watermarkSeq.set(p, STREAMS.mapBy(s =>
        if (watermarkEpoch.get(p).get(s) < target - 1) 0 else watermarkSeq.get(p).get(s)
      )),
      watermarkEpoch' = watermarkEpoch.set(p, STREAMS.mapBy(s =>
        if (watermarkEpoch.get(p).get(s) < target - 1) -1 else watermarkEpoch.get(p).get(s)
      )),
      peerObj' = peerObj,
      everContextLeak' = everContextLeak,
      everAclViolation' = everAclViolation,
      everMonotoneViolation' = everMonotoneViolation,
      everPayloadOverLimit' = everPayloadOverLimit,
      everClassMismatch' = everClassMismatch,
      everRestartSilenced' = everRestartSilenced,
      everV3Delivered' = everV3Delivered,
      everV4SteadyDelivered' = everV4SteadyDelivered,
      everV4RolloverDelivered' = everV4RolloverDelivered,
      everSeqMonotoneAdvanced' = everSeqMonotoneAdvanced,
      everRestartHeard' = everRestartHeard,
      everCrossRoomRefused' = everCrossRoomRefused,
    }
  }

  // Peer `p` switches to another room object (non-adjacent authority change drops window/floors/watermarks).
  action switchRoom(p: int, newObj: int): bool = all {
    PEERS.contains(p),
    OBJECTS.contains(newObj),
    newObj != peerObj.get(p),
    peerObj' = peerObj.set(p, newObj),
    installedEpoch' = installedEpoch.set(p, 0),
    hasPrev' = hasPrev.set(p, false),
    senderFloor' = senderFloor.set(p, noFloors),
    watermarkSeq' = watermarkSeq.set(p, zeroSeqs),
    watermarkEpoch' = watermarkEpoch.set(p, noWatermarkEpochs),
    everContextLeak' = everContextLeak,
    everAclViolation' = everAclViolation,
    everMonotoneViolation' = everMonotoneViolation,
    everPayloadOverLimit' = everPayloadOverLimit,
    everClassMismatch' = everClassMismatch,
    everRestartSilenced' = everRestartSilenced,
    everV3Delivered' = everV3Delivered,
    everV4SteadyDelivered' = everV4SteadyDelivered,
    everV4RolloverDelivered' = everV4RolloverDelivered,
    everSeqMonotoneAdvanced' = everSeqMonotoneAdvanced,
    everRestartHeard' = everRestartHeard,
    everCrossRoomRefused' = everCrossRoomRefused,
  }

  // ---- Receive (dual-mode v3 / compact v4) -------------------------------------------------

  // Wire-level delivery-class encoding and decoding for v3 vs compact v4:
  //   - v3 carries `dclass` (1..3) directly in inner header byte 1.
  //   - v4 packs `flags = dclass + (if (hasPrevTag) 4 else 0)` into byte 1 (bits 0..1 = class, bit 2 = HAS_PREV).
  // In FIXED mode, the decoder masks bits 0..1 (`wireFlags % 4`) for v4 and reads `wireFlags` for v3.
  // In `misdecodeV4Flags` mutant, the v4 decoder forgets to strip bit 2 (`HAS_PREV_CONTEXT_TAG`),
  // misclassifying rollover v4 frames (`wireFlags = dclass + 4 != dclass`).
  pure def encodeWireClassFlags(version: int, dclass: int, hasPrevTag: bool): int =
    if (version == 4) dclass + (if (hasPrevTag) 4 else 0) else dclass

  pure def decodeWireClassFlags(mode: str, version: int, wireFlags: int): int =
    if (version == 4) (if (mode == "misdecodeV4Flags") wireFlags else wireFlags % 4) else wireFlags

  // Context tag match predicate:
  // In FIXED mode, v4 `contextTag = H(domain || objectId || epoch || anchor || acl)` binds objectId,
  // epoch, and honest branch (0). In `noObjectBinding` mutant, v4 ignores objectId on tag comparison.
  def tagMatchesContext(
    mode: str,
    version: int,
    fObj: int,
    fEpoch: int,
    fBranch: int,
    rObj: int,
    rEpoch: int
  ): bool = {
    val objOk = if (mode == "noObjectBinding" and version == 4) true else fObj == rObj
    objOk and fEpoch == rEpoch and fBranch == 0
  }

  action receiveFrame(
    mode: str,
    r: int,
    sender: int,
    version: int,
    dclass: int,
    fObj: int,
    fEpoch: int,
    fBranch: int,
    hasPrevTag: bool,
    prevBranch: int,
    seq: int,
    payloadLen: int,
    start: int
  ): bool = all {
    PEERS.contains(r),
    PEERS.contains(sender),
    sender != r,
    VERSIONS.contains(version),
    CLASSES.contains(dclass),
    OBJECTS.contains(fObj),
    EPOCHS.contains(fEpoch),
    BRANCHES.contains(fBranch),
    BRANCHES.contains(prevBranch),
    SEQS.contains(seq),
    PAYLOADS.contains(payloadLen),
    STARTS.contains(start),
    // Wire codec validity invariants enforced before authority matching:
    // - adjacent previous context tag requires fEpoch >= 1
    // - sequenced class (2) requires seq >= 1; unordered classes (1, 3) require seq == 0
    (not(hasPrevTag) or fEpoch >= 1),
    (if (dclass == 2) seq >= 1 else seq == 0),
    val rObj = peerObj.get(r)
    val rEpoch = installedEpoch.get(r)
    val rHasPrev = hasPrev.get(r)
    // Context tag matching: exact current, ahead via prevContextTag, or behind via receiver's previous context.
    val exact = tagMatchesContext(mode, version, fObj, fEpoch, fBranch, rObj, rEpoch)
    val ahead = not(exact) and hasPrevTag and tagMatchesContext(mode, version, fObj, fEpoch - 1, prevBranch, rObj, rEpoch)
    val behind = not(exact) and not(ahead) and rHasPrev and tagMatchesContext(mode, version, fObj, fEpoch, fBranch, rObj, rEpoch - 1)
    val ctxMatched = exact or ahead or behind
    val matchedEpoch = if (behind) rEpoch - 1 else rEpoch
    // Payload bound check (elided payloadLength derived from frame remainder).
    val payloadOk = if (mode == "unboundedElidedPayload" and version == 4) true else payloadLen <= MAX_PAYLOAD
    // ACL check: FIXED checks receiver's CURRENT epoch writers; `prevAcl` mutant checks rEpoch - 1 for behind frames.
    val aclOk = if (mode == "prevAcl" and behind) writers(rEpoch - 1).contains(sender) else writers(rEpoch).contains(sender)
    // Per-sender floor check.
    val prevFloor = senderFloor.get(r).get(sender)
    val floorOk = if (mode == "noFloor") true else matchedEpoch >= prevFloor
    // Advancing floor retires watermarks from earlier contexts (< matchedEpoch).
    val advancing = prevFloor != -1 and matchedEpoch > prevFloor
    val stream = streamOf(sender, start)
    val otherStream = streamOf(sender, 1 - start)
    def isRetired(st: int): bool = {
      val wmEpoch = watermarkEpoch.get(r).get(st)
      advancing and wmEpoch != -1 and wmEpoch < matchedEpoch
    }
    def liveSeq(st: int): int = if (isRetired(st)) 0 else watermarkSeq.get(r).get(st)
    val prevWmSeq = liveSeq(stream)
    val otherWmSeq = liveSeq(otherStream)
    // Monotone sequence check for sequenced frames.
    val seqOk = if (dclass != 2) true
                else if (mode == "noSeqMonotone" and version == 4) true
                else if (mode == "sharedWatermark" and otherWmSeq > prevWmSeq) seq > otherWmSeq
                else seq > prevWmSeq
    val accepted = payloadOk and aclOk and ctxMatched and floorOk and seqOk
    // True safety ground-truth checks (independent of mutant flags).
    val trueCtxOk =
      (fObj == rObj and fEpoch == rEpoch and fBranch == 0) or
      (hasPrevTag and fObj == rObj and fEpoch - 1 == rEpoch and prevBranch == 0) or
      (rHasPrev and fObj == rObj and fEpoch == rEpoch - 1 and fBranch == 0)
    val trueAclOk = writers(rEpoch).contains(sender) and (fEpoch >= rEpoch - 1) and (fEpoch <= rEpoch + 1)
    val trueMonotoneOk = (matchedEpoch >= prevFloor) and (dclass != 2 or seq > prevWmSeq)
    val truePayloadOk = payloadLen <= MAX_PAYLOAD
    // Receiver state updates upon acceptance.
    val nextFloor = if (accepted and matchedEpoch > prevFloor) matchedEpoch else prevFloor
    val delivered = accepted and dclass == 2
    val nextWmSeqs = watermarkSeq.get(r)
      .set(stream, if (delivered) seq else if (accepted) prevWmSeq else watermarkSeq.get(r).get(stream))
      .set(otherStream, if (accepted) otherWmSeq else watermarkSeq.get(r).get(otherStream))
    def keptEpoch(st: int): int =
      if (accepted and isRetired(st)) -1 else watermarkEpoch.get(r).get(st)
    val nextWmEpochs = watermarkEpoch.get(r)
      .set(stream, if (delivered) fEpoch else keptEpoch(stream))
      .set(otherStream, keptEpoch(otherStream))
    // A start none of whose frames was delivered yet, in a frame with nothing else to object to.
    val newStart = dclass == 2 and prevWmSeq == 0 and otherWmSeq >= seq
    val heardOtherwise = payloadOk and aclOk and ctxMatched and floorOk
    // Dual-mode wire encoding & independent decoding of delivery class (v3 byte vs v4 packed flags).
    val wireFlags = encodeWireClassFlags(version, dclass, hasPrevTag)
    val decodedClass = decodeWireClassFlags(mode, version, wireFlags)
    all {
      peerObj' = peerObj,
      installedEpoch' = installedEpoch,
      hasPrev' = hasPrev,
      senderFloor' = senderFloor.set(r, senderFloor.get(r).set(sender, nextFloor)),
      watermarkSeq' = watermarkSeq.set(r, nextWmSeqs),
      watermarkEpoch' = watermarkEpoch.set(r, nextWmEpochs),
      everContextLeak' = (everContextLeak or (accepted and not(trueCtxOk))),
      everAclViolation' = (everAclViolation or (accepted and not(trueAclOk))),
      everMonotoneViolation' = (everMonotoneViolation or (accepted and not(trueMonotoneOk))),
      everPayloadOverLimit' = (everPayloadOverLimit or (accepted and not(truePayloadOk))),
      everClassMismatch' = (everClassMismatch or (accepted and decodedClass != dclass)),
      everRestartSilenced' = (everRestartSilenced or (newStart and heardOtherwise and not(accepted))),
      everV3Delivered' = (everV3Delivered or (accepted and version == 3)),
      everV4SteadyDelivered' = (everV4SteadyDelivered or (accepted and version == 4 and not(hasPrevTag) and exact)),
      everV4RolloverDelivered' = (everV4RolloverDelivered or (accepted and version == 4 and (ahead or behind))),
      everSeqMonotoneAdvanced' = (everSeqMonotoneAdvanced or (accepted and version == 4 and dclass == 2 and prevWmSeq >= 1 and seq > prevWmSeq)),
      everRestartHeard' = (everRestartHeard or (newStart and accepted)),
      everCrossRoomRefused' = (everCrossRoomRefused or (not(accepted) and version == 4 and fObj != rObj)),
    }
  }

  action honestReceive(mode: str): bool = {
    nondet r = oneOf(PEERS)
    nondet sender = oneOf(PEERS)
    nondet version = oneOf(VERSIONS)
    nondet dclass = oneOf(CLASSES)
    nondet seq = oneOf(SEQS)
    nondet start = oneOf(STARTS)
    nondet payloadLen = oneOf(Set(0, 1))
    receiveFrame(
      mode,
      r,
      sender,
      version,
      dclass,
      peerObj.get(sender),
      installedEpoch.get(sender),
      0,
      hasPrev.get(sender),
      0,
      seq,
      payloadLen,
      start
    )
  }

  action forgedReceive(mode: str): bool = {
    nondet r = oneOf(PEERS)
    nondet sender = oneOf(PEERS)
    nondet version = oneOf(VERSIONS)
    nondet dclass = oneOf(CLASSES)
    nondet fObj = oneOf(OBJECTS)
    nondet fEpoch = oneOf(EPOCHS)
    nondet fBranch = oneOf(BRANCHES)
    nondet hasPrevTag = oneOf(Set(false, true))
    nondet prevBranch = oneOf(BRANCHES)
    nondet seq = oneOf(SEQS)
    nondet start = oneOf(STARTS)
    nondet payloadLen = oneOf(PAYLOADS)
    receiveFrame(mode, r, sender, version, dclass, fObj, fEpoch, fBranch, hasPrevTag, prevBranch, seq, payloadLen, start)
  }

  action stepWith(mode: str): bool = any {
    nondet p = oneOf(PEERS) installNext(p),
    nondet p = oneOf(PEERS)
    nondet newObj = oneOf(OBJECTS)
    switchRoom(p, newObj),
    honestReceive(mode),
    forgedReceive(mode),
  }

  action step = stepWith("fixed")
  action stepNoObjectBinding = stepWith("noObjectBinding")
  action stepPrevAcl = stepWith("prevAcl")
  action stepNoSeqMonotone = stepWith("noSeqMonotone")
  action stepSharedWatermark = stepWith("sharedWatermark")
  action stepUnboundedElidedPayload = stepWith("unboundedElidedPayload")
  action stepNoFloor = stepWith("noFloor")
  action stepMisdecodeV4Flags = stepWith("misdecodeV4Flags")

  // ---- Safety invariants -------------------------------------------------------------------

  val invContextIsolation: bool = not(everContextLeak)
  val invEpochAndAcl: bool = not(everAclViolation)
  val invMonotoneSeqAndFloor: bool = all {
    not(everMonotoneViolation),
    PEERS.forall(r => PEERS.forall(s => senderFloor.get(r).get(s) <= installedEpoch.get(r))),
  }
  val invRestartHeard: bool = not(everRestartSilenced)
  val invBoundedPayload: bool = not(everPayloadOverLimit)
  val invDualModeInteroperability: bool = not(everClassMismatch)

  val safety: bool = all {
    invContextIsolation,
    invEpochAndAcl,
    invMonotoneSeqAndFloor,
    invRestartHeard,
    invBoundedPayload,
    invDualModeInteroperability,
  }

  // Inductive invariant for unbounded Apalache verification (init => I, I /\ step => I', I => safety).
  val inductiveSafety: bool = all {
    peerObj.in(setOfMaps(PEERS, OBJECTS)),
    installedEpoch.in(setOfMaps(PEERS, EPOCHS)),
    hasPrev.in(setOfMaps(PEERS, Bool)),
    senderFloor.in(setOfMaps(PEERS, setOfMaps(PEERS, FLOORS))),
    watermarkSeq.in(setOfMaps(PEERS, setOfMaps(STREAMS, SEQS))),
    watermarkEpoch.in(setOfMaps(PEERS, setOfMaps(STREAMS, FLOORS))),
    PEERS.forall(r => PEERS.forall(s => senderFloor.get(r).get(s) <= installedEpoch.get(r))),
    PEERS.forall(r => hasPrev.get(r) implies installedEpoch.get(r) >= 1),
    everContextLeak == false,
    everAclViolation == false,
    everMonotoneViolation == false,
    everPayloadOverLimit == false,
    everClassMismatch == false,
    everRestartSilenced == false,
    everV3Delivered.in(Bool),
    everV4SteadyDelivered.in(Bool),
    everV4RolloverDelivered.in(Bool),
    everSeqMonotoneAdvanced.in(Bool),
    everRestartHeard.in(Bool),
    everCrossRoomRefused.in(Bool),
    safety,
  }

  // ---- Non-vacuity witnesses ---------------------------------------------------------------

  val reachedV4SteadyDeliver: bool = everV4SteadyDelivered
  val reachedV4RolloverDeliver: bool = everV4RolloverDelivered
  val reachedDualModeV3AndV4: bool = everV3Delivered and everV4SteadyDelivered
  val reachedSeqMonotoneAdvance: bool = everSeqMonotoneAdvanced
  val reachedRestartHeard: bool = everRestartHeard
  val reachedCrossRoomRefusal: bool = everCrossRoomRefused

  // ---- Deterministic unit tests ------------------------------------------------------------

  run v4SteadyAndMonotoneSeqTest =
    init
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 1, 1, 0))
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 2, 1, 0))
      // Stale replay seq=2 must be refused, leaving watermark at 2 and safety intact.
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 2, 1, 0))
      .expect(
        everV4SteadyDelivered and
        everSeqMonotoneAdvanced and
        watermarkSeq.get(1).get(streamOf(0, 0)) == 2 and
        safety and inductiveSafety
      )

  run restartedSenderHeardTest =
    init
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 3, 1, 0))
      // The reloaded page counts from 1 again and is heard at once.
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 1, 1, 1))
      // Neither start's frames are taken twice.
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 3, 1, 0))
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 0, 0, false, 0, 1, 1, 1))
      .expect(
        everRestartHeard and
        watermarkSeq.get(1).get(streamOf(0, 0)) == 3 and
        watermarkSeq.get(1).get(streamOf(0, 1)) == 1 and
        safety and inductiveSafety
      )

  run sharedWatermarkMutantViolatesTest =
    init
      .then(receiveFrame("sharedWatermark", 1, 0, 4, 2, 0, 0, 0, false, 0, 3, 1, 0))
      .then(receiveFrame("sharedWatermark", 1, 0, 4, 2, 0, 0, 0, false, 0, 1, 1, 1))
      .expect(not(invRestartHeard))

  run v4RolloverContinuityAndDualModeTest =
    init
      // Creator installs epoch 1; sends v4 with prevContextTag to lagging member 1 (still on epoch 0).
      .then(installNext(0))
      .then(receiveFrame("fixed", 1, 0, 4, 2, 0, 1, 0, true, 0, 1, 1, 0))
      // Lagging member 1 sends v3 frame (epoch 0) to creator 0 (epoch 1, hasPrev=true) -> dual-mode!
      .then(receiveFrame("fixed", 0, 1, 3, 2, 0, 0, 0, false, 0, 1, 1, 0))
      .expect(
        everV4RolloverDelivered and
        everV3Delivered and
        safety and inductiveSafety
      )

  run crossRoomContextIsolationTest =
    init
      // Frame tagged for object 1 arrives at receiver in object 0 -> refused.
      .then(receiveFrame("fixed", 1, 0, 4, 2, 1, 0, 0, false, 0, 1, 1, 0))
      .expect(everCrossRoomRefused and watermarkSeq.get(1).get(0) == 0 and safety and inductiveSafety)

  run removedSenderRefusedAfterInstallTest =
    init
      .then(installNext(0))
      // Peer 2 was removed at epoch 1; behind-epoch frame at epoch 0 is refused under current ACL.
      .then(receiveFrame("fixed", 0, 2, 4, 2, 0, 0, 0, false, 0, 1, 1, 0))
      .expect(watermarkSeq.get(0).get(streamOf(2, 0)) == 0 and safety and inductiveSafety)

  run noObjectBindingMutantViolatesTest =
    init
      .then(receiveFrame("noObjectBinding", 1, 0, 4, 2, 1, 0, 0, false, 0, 1, 1, 0))
      .expect(not(invContextIsolation))

  run prevAclMutantViolatesTest =
    init
      .then(installNext(0))
      .then(receiveFrame("prevAcl", 0, 2, 4, 2, 0, 0, 0, false, 0, 1, 1, 0))
      .expect(not(invEpochAndAcl))

  run noSeqMonotoneMutantViolatesTest =
    init
      .then(receiveFrame("noSeqMonotone", 1, 0, 4, 2, 0, 0, 0, false, 0, 2, 1, 0))
      .then(receiveFrame("noSeqMonotone", 1, 0, 4, 2, 0, 0, 0, false, 0, 1, 1, 0))
      .expect(not(invMonotoneSeqAndFloor))

  run unboundedElidedPayloadMutantViolatesTest =
    init
      .then(receiveFrame("unboundedElidedPayload", 1, 0, 4, 2, 0, 0, 0, false, 0, 1, 2, 0))
      .expect(not(invBoundedPayload))

  run noFloorMutantViolatesTest =
    init
      .then(installNext(0))
      .then(installNext(1))
      // Creator 0 accepts member 1 under epoch 1 (floor becomes 1).
      .then(receiveFrame("noFloor", 0, 1, 4, 1, 0, 1, 0, false, 0, 0, 1, 0))
      // Then an old epoch-0 frame from member 1 arrives; without floor check it is wrongly accepted!
      .then(receiveFrame("noFloor", 0, 1, 4, 1, 0, 0, 0, false, 0, 0, 1, 0))
      .expect(not(invMonotoneSeqAndFloor))

  run misdecodeV4FlagsMutantViolatesTest =
    init
      .then(installNext(0))
      // Rollover v4 frame (hasPrevTag = true) packs flags = dclass + 4; omitting bitmask misclassifies delivery class!
      .then(receiveFrame("misdecodeV4Flags", 1, 0, 4, 2, 0, 1, 0, true, 0, 1, 1, 0))
      .expect(not(invDualModeInteroperability))
}
