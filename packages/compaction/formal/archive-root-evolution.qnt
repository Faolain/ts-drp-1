// Phase 7a formal model: append-only Merkle archive root evolution and observational equivalence.
//
// Models closed-epoch archive segment production (`packages/compaction/src/archive.ts`:
// `produceClosedEpochArchive`, `appendArchiveIndex`, `deriveClosedEpochArchiveAppend`) and
// CutValue binding (`packages/protocol-v3/src/internal/creator-archive-append.ts`:
// `CreatorArchiveAppendBinding`, `archiveAppendMatchesCut`).
//
// Every closed epoch splits its hot records into one or more immutable content-addressed segments,
// appends their descriptor leaves to the RFC 9162 Merkle accumulator without truncating or mutating
// prior leaves, and binds the resulting `targetArchiveIndexRoot` (chained to `previousArchiveIndexRoot`)
// into the epoch's certified `CutValue`. Replaying the archived prefix segments in contiguous leaf
// order followed by the current hot epoch window is observationally identical to replaying the full
// genesis-to-present log.
//
// Apalache-friendly encoding:
//   - Flat fixed-domain maps with constant-index lookups (zero symbolic-index mapBy, zero nonlinear ops);
//   - Separate per-epoch leaf maps (`cutLeaf0`, `cutLeaf1`, `cutLeaf2`) for O(1) commit update;
//   - Proved BOTH exhaustively by BMC (depth 10) AND inductively for all depths (`inductiveSafety`).
//
// Invariants:
//   rootAppendOnlyMonotonic         - every committed cut's `archiveIndexRoot` binds its exact leaf
//                                     sequence, chains `previousArchiveIndexRoot` from the prior epoch,
//                                     and extends prior epochs' leaves with zero truncation or mutation;
//   noEquivocatedArchiveRoot        - at most one certified `archiveIndexRoot` per epoch height;
//   compactedEqualsArchivalReplay   - contiguous leaf replay of archived segments plus hotEpoch is
//                                     record-for-record identical to FullReplay(0..fullLen-1), so
//                                     Fold(archivedPrefix, hotEpoch) == FullReplay(0..currentEpoch)
//                                     for every deterministic reducer Fold;
//   segmentCommittedBeforeReference - every leaf referenced by any committed cut corresponds to an
//                                     immutable segment produced and committed before reference.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   equivocatedArchiveRoot - certifies a second distinct archiveIndexRoot at an already-certified epoch;
//   truncatedHistory       - drops prior prefix leaves when committing a new epoch cut;
//   uncommittedSegment     - references an unproduced/uncommitted segment id in the certified archive root;
//   skipCutBinding         - commits a CutValue whose archiveIndexRoot omits the newly appended leaves.
module archiveRootEvolution {
  pure val MAX_EPOCHS = 3
  pure val MAX_SEGS = 4
  pure val MAX_RECORDS = 5
  pure val EPOCHS = 0.to(MAX_EPOCHS - 1)
  pure val SEGS = 1.to(MAX_SEGS)
  pure val LEAF_IDXS = 0.to(MAX_SEGS - 1)
  pure val LEAF_IDXS_LIST = [0, 1, 2, 3]
  pure val ORDS = 0.to(MAX_RECORDS - 1)
  pure val VALS = Set(1, 2, 3)
  pure val NONE = 0
  pure val EMPTY_ROOT = 1

  // Collision-free RFC 9162 append-only root commitment over leaf segment ids in 1..MAX_SEGS (linear base-7).
  pure def merkleRootOfTree(tree: int -> int, sz: int): int =
    LEAF_IDXS_LIST.foldl(EMPTY_ROOT, (acc, idx) =>
      if (idx < sz) (7 * acc + tree.get(idx)) else acc
    )

  pure def leavesAtEpoch(l0: int -> int, l1: int -> int, l2: int -> int, e: int): int -> int =
    if (e == 0) l0 else if (e == 1) l1 else l2

  // Authoritative full genesis-to-present message log (oracle for observational equivalence).
  var fullLog: int -> int
  var fullLen: int

  // Active epoch hot buffer (records admitted since the last committed cut).
  var currentEpoch: int
  var hotStart: int
  var hotEnd: int
  var hotBuf: int -> int

  // Immutable content-addressed archive segments produced by `produceClosedEpochArchive`.
  var nextSegId: int
  var segCommitted: int -> bool
  var segStart: int -> int
  var segEnd: int -> int
  var segEpoch: int -> int
  // Immutable archived copy per ordinal (every ordinal is archived by at most one immutable segment).
  var segOwner: int -> int
  var segRecordVal: int -> int

  // Staged segments produced for `currentEpoch`, awaiting `commitEpochCut`.
  var stagedEnd: int
  var stagedCount: int
  var stagedSegs: int -> int

  // Live committed archive index accumulator (RFC 9162 leaves).
  var activeIndexSize: int
  var activeTree: int -> int
  var activeRoot: int

  // Certified CutValue archive bindings per epoch height (0, 1, 2).
  var cutCount: int -> int
  var cutRoot: int -> int
  var cutPrevRoot: int -> int
  var cutIndexSize: int -> int
  var cutLeaf0: int -> int
  var cutLeaf1: int -> int
  var cutLeaf2: int -> int

  action init = all {
    fullLog' = ORDS.mapBy(_ => 0),
    fullLen' = 0,
    currentEpoch' = 0,
    hotStart' = 0,
    hotEnd' = 0,
    hotBuf' = ORDS.mapBy(_ => 0),
    nextSegId' = 1,
    segCommitted' = SEGS.mapBy(_ => false),
    segStart' = SEGS.mapBy(_ => 0),
    segEnd' = SEGS.mapBy(_ => 0),
    segEpoch' = SEGS.mapBy(_ => -1),
    segOwner' = ORDS.mapBy(_ => NONE),
    segRecordVal' = ORDS.mapBy(_ => 0),
    stagedEnd' = 0,
    stagedCount' = 0,
    stagedSegs' = LEAF_IDXS.mapBy(_ => NONE),
    activeIndexSize' = 0,
    activeTree' = LEAF_IDXS.mapBy(_ => NONE),
    activeRoot' = EMPTY_ROOT,
    cutCount' = EPOCHS.mapBy(_ => 0),
    cutRoot' = EPOCHS.mapBy(_ => EMPTY_ROOT),
    cutPrevRoot' = EPOCHS.mapBy(_ => EMPTY_ROOT),
    cutIndexSize' = EPOCHS.mapBy(_ => 0),
    cutLeaf0' = LEAF_IDXS.mapBy(_ => NONE),
    cutLeaf1' = LEAF_IDXS.mapBy(_ => NONE),
    cutLeaf2' = LEAF_IDXS.mapBy(_ => NONE),
  }

  // Admit a new record into the active hot epoch (also recorded in the full oracle log).
  action admitHotRecord(v: int): bool = all {
    currentEpoch < MAX_EPOCHS,
    fullLen < MAX_RECORDS,
    v.in(VALS),
    fullLog' = fullLog.set(fullLen, v),
    fullLen' = fullLen + 1,
    hotBuf' = hotBuf.set(hotEnd, v),
    hotEnd' = hotEnd + 1,
    currentEpoch' = currentEpoch,
    hotStart' = hotStart,
    nextSegId' = nextSegId,
    segCommitted' = segCommitted,
    segStart' = segStart,
    segEnd' = segEnd,
    segEpoch' = segEpoch,
    segOwner' = segOwner,
    segRecordVal' = segRecordVal,
    stagedEnd' = stagedEnd,
    stagedCount' = stagedCount,
    stagedSegs' = stagedSegs,
    activeIndexSize' = activeIndexSize,
    activeTree' = activeTree,
    activeRoot' = activeRoot,
    cutCount' = cutCount,
    cutRoot' = cutRoot,
    cutPrevRoot' = cutPrevRoot,
    cutIndexSize' = cutIndexSize,
    cutLeaf0' = cutLeaf0,
    cutLeaf1' = cutLeaf1,
    cutLeaf2' = cutLeaf2,
  }

  // Produce one immutable archive segment covering a contiguous non-empty prefix [stagedEnd .. splitEnd)
  // of the current epoch's unsegmented hot records.
  action produceSegment(splitEnd: int): bool = all {
    currentEpoch < MAX_EPOCHS,
    stagedEnd < hotEnd,
    splitEnd > stagedEnd,
    splitEnd <= hotEnd,
    nextSegId <= MAX_SEGS,
    activeIndexSize + stagedCount < MAX_SEGS,
    val sid = nextSegId
    all {
      nextSegId' = sid + 1,
      segCommitted' = segCommitted.set(sid, true),
      segStart' = segStart.set(sid, stagedEnd),
      segEnd' = segEnd.set(sid, splitEnd),
      segEpoch' = segEpoch.set(sid, currentEpoch),
      segOwner' = ORDS.mapBy(i => if (i >= stagedEnd and i < splitEnd) sid else segOwner.get(i)),
      segRecordVal' = ORDS.mapBy(i => if (i >= stagedEnd and i < splitEnd) hotBuf.get(i) else segRecordVal.get(i)),
      stagedEnd' = splitEnd,
      stagedSegs' = stagedSegs.set(stagedCount, sid),
      stagedCount' = stagedCount + 1,
    },
    fullLog' = fullLog,
    fullLen' = fullLen,
    currentEpoch' = currentEpoch,
    hotStart' = hotStart,
    hotEnd' = hotEnd,
    hotBuf' = hotBuf,
    activeIndexSize' = activeIndexSize,
    activeTree' = activeTree,
    activeRoot' = activeRoot,
    cutCount' = cutCount,
    cutRoot' = cutRoot,
    cutPrevRoot' = cutPrevRoot,
    cutIndexSize' = cutIndexSize,
    cutLeaf0' = cutLeaf0,
    cutLeaf1' = cutLeaf1,
    cutLeaf2' = cutLeaf2,
  }

  // Close `currentEpoch`, append its staged segments to the RFC 9162 archive index, and certify the
  // CutValue with `CreatorArchiveAppendBinding` (`archiveAppendMatchesCut`).
  action commitEpochCut(mode: str): bool = all {
    currentEpoch < MAX_EPOCHS,
    stagedCount >= 1,
    stagedEnd == hotEnd,
    cutCount.get(currentEpoch) == 0,
    val e = currentEpoch
    val prevRoot = activeRoot
    val newSize = if (mode == "truncatedHistory" and activeIndexSize > 0) stagedCount else activeIndexSize + stagedCount
    val newTree = LEAF_IDXS.mapBy(idx =>
      if (mode == "truncatedHistory" and activeIndexSize > 0) {
        if (idx < stagedCount) stagedSegs.get(idx) else NONE
      } else if (idx < activeIndexSize) activeTree.get(idx)
      else if (idx < activeIndexSize + stagedCount) stagedSegs.get(idx - activeIndexSize)
      else NONE
    )
    val computedRoot = merkleRootOfTree(newTree, newSize)
    val boundRoot = if (mode == "skipCutBinding") prevRoot else computedRoot
    all {
      activeIndexSize' = newSize,
      activeTree' = newTree,
      activeRoot' = boundRoot,
      cutCount' = cutCount.set(e, cutCount.get(e) + 1),
      cutRoot' = cutRoot.set(e, boundRoot),
      cutPrevRoot' = cutPrevRoot.set(e, prevRoot),
      cutIndexSize' = cutIndexSize.set(e, newSize),
      cutLeaf0' = if (e == 0) newTree else cutLeaf0,
      cutLeaf1' = if (e == 1) newTree else cutLeaf1,
      cutLeaf2' = if (e == 2) newTree else cutLeaf2,
      currentEpoch' = e + 1,
      hotStart' = hotEnd,
      stagedCount' = 0,
      stagedSegs' = LEAF_IDXS.mapBy(_ => NONE),
    },
    fullLog' = fullLog,
    fullLen' = fullLen,
    hotEnd' = hotEnd,
    hotBuf' = hotBuf,
    nextSegId' = nextSegId,
    segCommitted' = segCommitted,
    segStart' = segStart,
    segEnd' = segEnd,
    segEpoch' = segEpoch,
    segOwner' = segOwner,
    segRecordVal' = segRecordVal,
    stagedEnd' = stagedEnd,
  }

  // Mutant action: certify a second distinct archiveIndexRoot at an already-certified epoch height.
  action mutateEquivocate(e: int): bool = all {
    e.in(EPOCHS),
    cutCount.get(e) == 1,
    cutCount' = cutCount.set(e, 2),
    cutRoot' = cutRoot.set(e, cutRoot.get(e) + 1),
    fullLog' = fullLog, fullLen' = fullLen, currentEpoch' = currentEpoch,
    hotStart' = hotStart, hotEnd' = hotEnd, hotBuf' = hotBuf,
    nextSegId' = nextSegId, segCommitted' = segCommitted, segStart' = segStart,
    segEnd' = segEnd, segEpoch' = segEpoch, segOwner' = segOwner, segRecordVal' = segRecordVal,
    stagedEnd' = stagedEnd, stagedCount' = stagedCount, stagedSegs' = stagedSegs,
    activeIndexSize' = activeIndexSize, activeTree' = activeTree, activeRoot' = activeRoot,
    cutPrevRoot' = cutPrevRoot, cutIndexSize' = cutIndexSize,
    cutLeaf0' = cutLeaf0, cutLeaf1' = cutLeaf1, cutLeaf2' = cutLeaf2,
  }

  // Mutant action: reference an uncommitted segment id directly in a committed epoch cut.
  action mutateUncommittedSegment: bool = all {
    currentEpoch < MAX_EPOCHS,
    nextSegId <= MAX_SEGS,
    activeIndexSize < MAX_SEGS,
    cutCount.get(currentEpoch) == 0,
    val e = currentEpoch
    val sid = nextSegId
    val newSize = activeIndexSize + 1
    val newTree = activeTree.set(activeIndexSize, sid)
    val computedRoot = merkleRootOfTree(newTree, newSize)
    all {
      activeIndexSize' = newSize,
      activeTree' = newTree,
      activeRoot' = computedRoot,
      cutCount' = cutCount.set(e, 1),
      cutRoot' = cutRoot.set(e, computedRoot),
      cutPrevRoot' = cutPrevRoot.set(e, activeRoot),
      cutIndexSize' = cutIndexSize.set(e, newSize),
      cutLeaf0' = if (e == 0) newTree else cutLeaf0,
      cutLeaf1' = if (e == 1) newTree else cutLeaf1,
      cutLeaf2' = if (e == 2) newTree else cutLeaf2,
      currentEpoch' = e + 1,
    },
    fullLog' = fullLog, fullLen' = fullLen, hotStart' = hotStart, hotEnd' = hotEnd, hotBuf' = hotBuf,
    nextSegId' = nextSegId, segCommitted' = segCommitted, segStart' = segStart,
    segEnd' = segEnd, segEpoch' = segEpoch, segOwner' = segOwner, segRecordVal' = segRecordVal,
    stagedEnd' = stagedEnd, stagedCount' = stagedCount, stagedSegs' = stagedSegs,
  }

  action stay = all {
    fullLog' = fullLog, fullLen' = fullLen, currentEpoch' = currentEpoch,
    hotStart' = hotStart, hotEnd' = hotEnd, hotBuf' = hotBuf,
    nextSegId' = nextSegId, segCommitted' = segCommitted, segStart' = segStart,
    segEnd' = segEnd, segEpoch' = segEpoch, segOwner' = segOwner, segRecordVal' = segRecordVal,
    stagedEnd' = stagedEnd, stagedCount' = stagedCount, stagedSegs' = stagedSegs,
    activeIndexSize' = activeIndexSize, activeTree' = activeTree, activeRoot' = activeRoot,
    cutCount' = cutCount, cutRoot' = cutRoot, cutPrevRoot' = cutPrevRoot,
    cutIndexSize' = cutIndexSize, cutLeaf0' = cutLeaf0, cutLeaf1' = cutLeaf1, cutLeaf2' = cutLeaf2,
  }

  action stepWith(mode: str): bool = any {
    { nondet v = VALS.oneOf()
      admitHotRecord(v) },
    { nondet splitEnd = 1.to(MAX_RECORDS).oneOf()
      produceSegment(splitEnd) },
    commitEpochCut(mode),
    all { mode == "equivocatedArchiveRoot",
      nondet e = EPOCHS.oneOf()
      mutateEquivocate(e) },
    all { mode == "uncommittedSegment", mutateUncommittedSegment },
    stay,
  }

  action step = stepWith("sound")
  action stepEquivocatedArchiveRoot = stepWith("equivocatedArchiveRoot")
  action stepTruncatedHistory = stepWith("truncatedHistory")
  action stepUncommittedSegment = stepWith("uncommittedSegment")
  action stepSkipCutBinding = stepWith("skipCutBinding")

  // ---- Safety invariants ----
  // 1. Every committed cut's archiveIndexRoot matches its Merkle leaf commitment, chains from the prior
  //    epoch's committed root, and strictly extends prior epochs' leaves with zero truncation or mutation.
  val rootAppendOnlyMonotonic: bool = all {
    cutCount.get(0) > 0 implies all {
      cutRoot.get(0) == merkleRootOfTree(cutLeaf0, cutIndexSize.get(0)),
      cutPrevRoot.get(0) == EMPTY_ROOT,
    },
    cutCount.get(1) > 0 implies all {
      cutRoot.get(1) == merkleRootOfTree(cutLeaf1, cutIndexSize.get(1)),
      cutCount.get(0) > 0,
      cutPrevRoot.get(1) == cutRoot.get(0),
      cutIndexSize.get(0) <= cutIndexSize.get(1),
      LEAF_IDXS.forall(idx => idx < cutIndexSize.get(0) implies cutLeaf0.get(idx) == cutLeaf1.get(idx)),
    },
    cutCount.get(2) > 0 implies all {
      cutRoot.get(2) == merkleRootOfTree(cutLeaf2, cutIndexSize.get(2)),
      cutCount.get(1) > 0,
      cutPrevRoot.get(2) == cutRoot.get(1),
      cutIndexSize.get(1) <= cutIndexSize.get(2),
      LEAF_IDXS.forall(idx => idx < cutIndexSize.get(1) implies cutLeaf1.get(idx) == cutLeaf2.get(idx)),
    },
  }

  // 2. At most one certified archiveIndexRoot per epoch height.
  val noEquivocatedArchiveRoot: bool = EPOCHS.forall(e => cutCount.get(e) <= 1)

  // 3. Observational equivalence: contiguous replay of committed archived prefix leaves followed by
  //    the active hot epoch reproduces FullReplay(0..fullLen-1) record-for-record without gaps or loss.
  val compactedEqualsArchivalReplay: bool = all {
    hotEnd == fullLen,
    if (activeIndexSize == 0) hotStart == 0
    else all {
      val firstSid = activeTree.get(0)
      val lastSid = activeTree.get(activeIndexSize - 1)
      all {
        firstSid >= 1 and firstSid <= MAX_SEGS and segCommitted.get(firstSid) and segStart.get(firstSid) == 0,
        lastSid >= 1 and lastSid <= MAX_SEGS and segCommitted.get(lastSid) and segEnd.get(lastSid) == hotStart,
      },
      LEAF_IDXS.forall(idx =>
        idx < activeIndexSize implies {
          val sid = activeTree.get(idx)
          all {
            sid >= 1 and sid <= MAX_SEGS and segCommitted.get(sid),
            segStart.get(sid) < segEnd.get(sid),
            (idx > 0 implies {
              val prevSid = activeTree.get(idx - 1)
              prevSid >= 1 and prevSid <= MAX_SEGS and segEnd.get(prevSid) == segStart.get(sid)
            }),
            ORDS.forall(i =>
              (i >= segStart.get(sid) and i < segEnd.get(sid)) implies
                (segOwner.get(i) == sid and segRecordVal.get(i) == fullLog.get(i))
            ),
          }
        }
      ),
    },
    ORDS.forall(i =>
      (i >= hotStart and i < hotEnd) implies hotBuf.get(i) == fullLog.get(i)
    ),
  }

  // 4. Every leaf referenced by any committed cut corresponds to a produced immutable segment digest.
  val segmentCommittedBeforeReference: bool = all {
    cutCount.get(0) > 0 implies LEAF_IDXS.forall(idx =>
      idx < cutIndexSize.get(0) implies (cutLeaf0.get(idx) >= 1 and cutLeaf0.get(idx) <= MAX_SEGS and segCommitted.get(cutLeaf0.get(idx)))
    ),
    cutCount.get(1) > 0 implies LEAF_IDXS.forall(idx =>
      idx < cutIndexSize.get(1) implies (cutLeaf1.get(idx) >= 1 and cutLeaf1.get(idx) <= MAX_SEGS and segCommitted.get(cutLeaf1.get(idx)))
    ),
    cutCount.get(2) > 0 implies LEAF_IDXS.forall(idx =>
      idx < cutIndexSize.get(2) implies (cutLeaf2.get(idx) >= 1 and cutLeaf2.get(idx) <= MAX_SEGS and segCommitted.get(cutLeaf2.get(idx)))
    ),
  }

  val safety: bool = all {
    rootAppendOnlyMonotonic,
    noEquivocatedArchiveRoot,
    compactedEqualsArchivalReplay,
    segmentCommittedBeforeReference,
  }

  // Inductive invariant (Apalache --inductive-invariant, maxSteps: 1): proves `safety` at ALL depths 0..inf.
  val inductiveSafety: bool = all {
    fullLog.in(ORDS.setOfMaps(Set(0, 1, 2, 3))),
    fullLen.in(0.to(MAX_RECORDS)),
    currentEpoch.in(0.to(MAX_EPOCHS)),
    hotStart.in(0.to(MAX_RECORDS)),
    hotEnd.in(0.to(MAX_RECORDS)),
    hotBuf.in(ORDS.setOfMaps(Set(0, 1, 2, 3))),
    nextSegId.in(1.to(MAX_SEGS + 1)),
    segCommitted.in(SEGS.setOfMaps(Bool)),
    segStart.in(SEGS.setOfMaps(0.to(MAX_RECORDS))),
    segEnd.in(SEGS.setOfMaps(0.to(MAX_RECORDS))),
    segEpoch.in(SEGS.setOfMaps(Set(-1, 0, 1, 2))),
    segOwner.in(ORDS.setOfMaps(0.to(MAX_SEGS))),
    segRecordVal.in(ORDS.setOfMaps(Set(0, 1, 2, 3))),
    stagedEnd.in(0.to(MAX_RECORDS)),
    stagedCount.in(0.to(MAX_SEGS)),
    stagedSegs.in(LEAF_IDXS.setOfMaps(0.to(MAX_SEGS))),
    activeIndexSize.in(0.to(MAX_SEGS)),
    activeTree.in(LEAF_IDXS.setOfMaps(0.to(MAX_SEGS))),
    activeRoot.in(Int),
    cutCount.in(EPOCHS.setOfMaps(0.to(2))),
    cutRoot.in(EPOCHS.setOfMaps(Int)),
    cutPrevRoot.in(EPOCHS.setOfMaps(Int)),
    cutIndexSize.in(EPOCHS.setOfMaps(0.to(MAX_SEGS))),
    cutLeaf0.in(LEAF_IDXS.setOfMaps(0.to(MAX_SEGS))),
    cutLeaf1.in(LEAF_IDXS.setOfMaps(0.to(MAX_SEGS))),
    cutLeaf2.in(LEAF_IDXS.setOfMaps(0.to(MAX_SEGS))),
    // Structural strengthening for induction:
    hotStart <= stagedEnd,
    stagedEnd <= hotEnd,
    activeIndexSize + stagedCount <= MAX_SEGS,
    nextSegId == activeIndexSize + stagedCount + 1,
    SEGS.forall(sid => segCommitted.get(sid) == (sid < nextSegId)),
    EPOCHS.forall(e => cutCount.get(e) == (if (e < currentEpoch) 1 else 0)),
    activeRoot == merkleRootOfTree(activeTree, activeIndexSize),
    (currentEpoch == 0 implies (activeIndexSize == 0 and activeRoot == EMPTY_ROOT)),
    (currentEpoch == 1 implies (cutIndexSize.get(0) == activeIndexSize and cutRoot.get(0) == activeRoot and LEAF_IDXS.forall(i => cutLeaf0.get(i) == activeTree.get(i)))),
    (currentEpoch == 2 implies (cutIndexSize.get(1) == activeIndexSize and cutRoot.get(1) == activeRoot and LEAF_IDXS.forall(i => cutLeaf1.get(i) == activeTree.get(i)))),
    (currentEpoch == 3 implies (cutIndexSize.get(2) == activeIndexSize and cutRoot.get(2) == activeRoot and LEAF_IDXS.forall(i => cutLeaf2.get(i) == activeTree.get(i)))),
    LEAF_IDXS.forall(idx =>
      if (idx < activeIndexSize) all {
        activeTree.get(idx) >= 1 and activeTree.get(idx) < nextSegId,
        segEnd.get(activeTree.get(idx)) <= hotStart,
      } else activeTree.get(idx) == NONE
    ),
    (stagedCount == 0 implies stagedEnd == hotStart),
    (stagedCount > 0 implies all {
      stagedSegs.get(0) >= 1 and stagedSegs.get(0) < nextSegId and segStart.get(stagedSegs.get(0)) == hotStart,
      stagedSegs.get(stagedCount - 1) >= 1 and stagedSegs.get(stagedCount - 1) < nextSegId and segEnd.get(stagedSegs.get(stagedCount - 1)) == stagedEnd,
      LEAF_IDXS.forall(idx =>
        idx < stagedCount implies {
          val sid = stagedSegs.get(idx)
          all {
            sid >= 1 and sid < nextSegId,
            segStart.get(sid) < segEnd.get(sid),
            segStart.get(sid) >= hotStart and segEnd.get(sid) <= stagedEnd,
            (idx > 0 implies segEnd.get(stagedSegs.get(idx - 1)) == segStart.get(sid)),
            ORDS.forall(i =>
              (i >= segStart.get(sid) and i < segEnd.get(sid)) implies
                (segOwner.get(i) == sid and segRecordVal.get(i) == fullLog.get(i))
            ),
          }
        }
      ),
    }),
    safety,
  }

  // ---- Witnesses (non-vacuity) ----
  val reachedMultiEpochArchive = currentEpoch >= 2 and activeIndexSize >= 2
  val reachedMultiSegmentEpoch = currentEpoch >= 1 and activeIndexSize >= 2 and hotEnd > hotStart
  val reachedFullThreeEpochChain = currentEpoch == MAX_EPOCHS and activeIndexSize >= 3

  // ---- Deterministic unit runs ----
  run soundMultiEpochReplayTest =
    init
      .then(admitHotRecord(1))
      .then(admitHotRecord(2))
      .then(produceSegment(1))
      .then(produceSegment(2))
      .then(commitEpochCut("sound"))
      .then(admitHotRecord(3))
      .then(produceSegment(3))
      .then(commitEpochCut("sound"))
      .then(admitHotRecord(2))
      .expect(safety and currentEpoch == 2 and activeIndexSize == 3 and hotEnd == 4 and hotStart == 3)

  run equivocatedArchiveRootTest =
    init
      .then(admitHotRecord(1))
      .then(produceSegment(1))
      .then(commitEpochCut("sound"))
      .then(mutateEquivocate(0))
      .expect(not(noEquivocatedArchiveRoot))

  run truncatedHistoryTest =
    init
      .then(admitHotRecord(1))
      .then(produceSegment(1))
      .then(commitEpochCut("truncatedHistory"))
      .then(admitHotRecord(2))
      .then(produceSegment(2))
      .then(commitEpochCut("truncatedHistory"))
      .expect(not(rootAppendOnlyMonotonic) and not(compactedEqualsArchivalReplay))

  run uncommittedSegmentTest =
    init
      .then(mutateUncommittedSegment)
      .expect(not(segmentCommittedBeforeReference))

  run skipCutBindingTest =
    init
      .then(admitHotRecord(1))
      .then(produceSegment(1))
      .then(commitEpochCut("skipCutBinding"))
      .expect(not(rootAppendOnlyMonotonic))
}
