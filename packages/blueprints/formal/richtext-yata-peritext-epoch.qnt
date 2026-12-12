// -*- mode: Bluespec; -*-
//
// Model-first unbounded inductive proof for Track 13c (Wave 3 Rank 12) + Track 14b (Wave 4 Item #2):
// Native Epoch-Compacted YATA/RGA + Peritext Rich-Text Blueprint (`v3-richtext.v1`)
// with Envelope-Authenticated Compact Wire Ops & Incremental YATA Cursor Cache.
//
// Proves inductively for all depths (infinity) in Apalache:
//   1. `invStrongEventualConsistency`: Any two replicas applying the same set of
//      active-epoch YATA/RGA text ops (verbose v1 or compact wire format, inserts + deletes)
//      and Peritext mark ops in any causal delivery order derive identical YATA item order,
//      identical visible text length, and identical active Peritext marks.
//   2. `invZeroTombstonesAfterCompaction`: Hard epoch compaction (`compactEpoch`)
//      flattens all non-deleted items into clean `baseTextLen` + canonical merged
//      `baseMarkStart..baseMarkEnd` spans with strictly 0 tombstones and exact
//      visible-length and mark equivalence to pre-compaction state.
//   3. `invPeritextMarkBoundsValid`: All compacted Peritext mark spans stay
//      strictly within `[0, baseTextLen]`, non-empty (`start < end`), and valid.
//   4. `invDisplacedRebaseConvergent`: Displaced edits authored against epoch E
//      arriving after epoch E+1 compacted rebase deterministically onto E+1's
//      compacted base so all replicas converge identically within `[0, baseTextLen]`.
//   5. `invCompactAuthorEnvelopeBound`: Compact op decoding (`decodeCompactOp`)
//      derives author strictly from the authenticated Ed25519 vertex envelope
//      (`row.author`), making author spoofing impossible while preserving exact SEC
//      equivalence across verbose, compact, and mixed-format streams.
//   6. `invCursorCacheEquivalence`: Using the incremental YATA cursor cache on
//      local/remote apply (falling back to exact lookup whenever `originLeft` or
//      `originRight` misses the cursor, on concurrent conflict, or after epoch
//      compaction) ALWAYS yields bit-exact document order identical to cold fold.
module richtextYataPeritextEpoch {
  // Active-epoch YATA item universe:
  //   item 1: author 0, originLeft=0, originRight=99 (concurrent with item 2)
  //   item 2: author 1, originLeft=0, originRight=99 (concurrent with item 1; tie-break 1 < 2)
  //   item 3: author 0, originLeft=1, originRight=99 (causally depends on item 1; sits right after 1, before 2)
  pure val ITEM_IDS: Set[int] = Set(1, 2, 3)
  pure val ITEM_POWERSET: Set[Set[int]] = ITEM_IDS.powerset()
  pure val SLOT_VALS: Set[int] = Set(0, 1, 2, 3)
  pure val AUTHOR_OPT_SET: Set[int] = Set(-1, 0, 1)

  // Active-epoch Peritext mark ops:
  //   markOp 1: addMark(bold, full active span, opId=1)
  //   markOp 2: removeMark(bold, prefix [0,1), opId=2 > 1)
  pure val MARK_OPS: Set[int] = Set(1, 2)
  pure val MARK_POWERSET: Set[Set[int]] = MARK_OPS.powerset()

  pure val EPOCH_SET: Set[int] = Set(0, 1, 2)
  pure val LEN_SET: Set[int] = Set(0, 1, 2, 3, 4, 5, 6)
  pure val BOUND_OPT_SET: Set[int] = Set(-1, 0, 1, 2, 3, 4, 5, 6)
  pure val TOMB_SET: Set[int] = Set(0, 1, 2, 3)
  pure val DISP_EPOCH_SET: Set[int] = Set(-1, 0, 1)
  pure val BOOL_SET: Set[bool] = Set(false, true)

  // Canonical item metadata (author and YATA originLeft).
  pure def itemAuthor(itemId: int): int =
    if (itemId == 2) 1 else 0

  pure def itemOriginLeft(itemId: int): int =
    if (itemId == 3) 1 else 0

  // Envelope-authenticated compact op decoder: binds decoded author strictly to the
  // authenticated vertex envelope `envelopeAuthor` (omitting redundant inline author).
  pure def decodeCompactOpAuthor(envelopeAuthor: int): int =
    envelopeAuthor

  pure def compactEnvelopeAdmits(itemId: int, envelopeAuthor: int): bool =
    itemId.in(ITEM_IDS) and envelopeAuthor == itemAuthor(itemId)

  // Incremental YATA cursor fast-path predicate:
  // A cached cursor hint `cursorItem` is eligible for O(1) adjacent integration ONLY when
  // `cursorItem` is still live in `applied` AND matches `itemOriginLeft(itemId)`.
  // Any miss (cursor invalidated by compaction, different originLeft, or concurrent shift)
  // MUST fall back to exact YATA lookup (`yataSlot0/1/2`).
  pure def cursorMatchesOriginLeft(applied: Set[int], cursorItem: int, itemId: int): bool = and {
    cursorItem != 0,
    applied.contains(cursorItem),
    itemOriginLeft(itemId) == cursorItem,
  }

  // Canonical YATA ordering over any causally closed subset of ITEM_IDS.
  // Because item 3 has originLeft=1 and originRight=99 while item 2 has originLeft=0,
  // YATA places item 3 immediately after item 1 and before item 2: canonical total order is 1 < 3 < 2.
  pure def yataSlot0(applied: Set[int]): int =
    if (applied.contains(1)) 1
    else if (applied.contains(2)) 2
    else 0

  pure def yataSlot1(applied: Set[int]): int =
    if (applied.contains(1) and applied.contains(3)) 3
    else if (applied.contains(1) and applied.contains(2)) 2
    else 0

  pure def yataSlot2(applied: Set[int]): int =
    if (applied.contains(1) and applied.contains(2) and applied.contains(3)) 2
    else 0

  // Cursor-accelerated slot placement when `cursorMatchesOriginLeft(applied, cursorItem, itemId)` holds:
  // item 3 attaches immediately right of cursor item 1 (slot 1), shifting any concurrent item 2 to slot 2.
  pure def cursorFastSlot0(applied: Set[int], s0: int, itemId: int): int =
    if (itemId == 3 and applied.contains(1)) s0 else yataSlot0(applied.union(Set(itemId)))

  pure def cursorFastSlot1(applied: Set[int], itemId: int): int =
    if (itemId == 3 and applied.contains(1)) 3 else yataSlot1(applied.union(Set(itemId)))

  pure def cursorFastSlot2(applied: Set[int], s1: int, itemId: int): int =
    if (itemId == 3 and applied.contains(1)) s1 else yataSlot2(applied.union(Set(itemId)))

  // Causal admissibility for active-epoch items: item 3 requires originLeft=1 to be present.
  pure def causallyClosed(applied: Set[int]): bool =
    applied.contains(3) implies applied.contains(1)

  // Visible active-epoch character count (run-length 1 per modeled item, minus tombstoned items).
  pure def visibleActiveCount(applied: Set[int], deleted: Set[int]): int =
    applied.exclude(deleted).size()

  // Total visible length = baseTextLen + active non-deleted items (capped at 6 by epoch cap).
  pure def visibleDocLen(bLen: int, applied: Set[int], deleted: Set[int]): int =
    if (bLen + visibleActiveCount(applied, deleted) > 6) 6
    else bLen + visibleActiveCount(applied, deleted)

  // Deterministic Peritext mark resolution at epoch state:
  //   - If removeMark (2) is applied and docLen > 1, bold covers [1, docLen) when addMark (1) is present.
  //   - If addMark (1) is applied without removeMark (2) and docLen > 0, bold covers [0, docLen).
  //   - Otherwise falls back to existing compacted baseMark clamped strictly to [0, docLen].
  pure def resolvedMarkStart(bStart: int, bEnd: int, docLen: int, marks: Set[int]): int =
    if (docLen == 0) -1
    else if (marks.contains(1) and marks.contains(2)) (if (docLen > 1) 1 else -1)
    else if (marks.contains(1)) 0
    else if (marks.contains(2)) (if (bStart >= 0 and bEnd > 1 and docLen > 1) (if (bStart > 1) bStart else 1) else -1)
    else if (bStart >= 0 and bStart < bEnd and bStart < docLen) bStart
    else -1

  pure def resolvedMarkEnd(bStart: int, bEnd: int, docLen: int, marks: Set[int]): int =
    if (docLen == 0) -1
    else if (marks.contains(1) and marks.contains(2)) (if (docLen > 1) docLen else -1)
    else if (marks.contains(1)) docLen
    else if (marks.contains(2)) (
      if (bStart >= 0 and bEnd > 1 and docLen > 1) (if (bEnd <= docLen) bEnd else docLen) else -1
    )
    else if (bStart >= 0 and bStart < bEnd and bStart < docLen) (if (bEnd <= docLen) bEnd else docLen)
    else -1

  // Deterministic displaced-edit rebase onto compacted epoch base length.
  pure def rebasePos(origPos: int, bLen: int): int =
    if (origPos < 0) 0
    else if (origPos > bLen) bLen
    else origPos

  // ============================================================================
  // STATE VARIABLES
  // ============================================================================

  // Compacted epoch snapshot state (shared authenticated base of current epoch).
  var epoch: int
  var baseTextLen: int
  var baseMarkStart: int
  var baseMarkEnd: int
  var baseTombstones: int
  var lastCompactedFromVisibleLen: int
  var lastCompactedFromMarkStart: int
  var lastCompactedFromMarkEnd: int
  var compactedEver: bool

  // Replica 1 active-epoch state + incremental cursor cache + compact wire audit state.
  var r1Applied: Set[int]
  var r1Deleted: Set[int]
  var r1Marks: Set[int]
  var r1S0: int
  var r1S1: int
  var r1S2: int
  var r1CursorItem: int
  var r1LastEnvAuthor: int
  var r1LastDecodedAuthor: int
  var r1UsedCompact: bool
  var r1CursorHitEver: bool

  // Replica 2 active-epoch state + incremental cursor cache + compact wire audit state.
  var r2Applied: Set[int]
  var r2Deleted: Set[int]
  var r2Marks: Set[int]
  var r2S0: int
  var r2S1: int
  var r2S2: int
  var r2CursorItem: int
  var r2LastEnvAuthor: int
  var r2LastDecodedAuthor: int
  var r2UsedVerbose: bool
  var r2CursorFallbackEver: bool

  // Displaced offline edit authored against an earlier epoch and rebased into a newer epoch.
  var displacedEpoch: int
  var displacedOrigPos: int
  var r1RebasedPos: int
  var r2RebasedPos: int

  // ============================================================================
  // INITIAL STATE
  // ============================================================================

  action init = all {
    epoch' = 0,
    baseTextLen' = 0,
    baseMarkStart' = -1,
    baseMarkEnd' = -1,
    baseTombstones' = 0,
    lastCompactedFromVisibleLen' = 0,
    lastCompactedFromMarkStart' = -1,
    lastCompactedFromMarkEnd' = -1,
    compactedEver' = false,
    r1Applied' = Set(),
    r1Deleted' = Set(),
    r1Marks' = Set(),
    r1S0' = 0,
    r1S1' = 0,
    r1S2' = 0,
    r1CursorItem' = 0,
    r1LastEnvAuthor' = -1,
    r1LastDecodedAuthor' = -1,
    r1UsedCompact' = false,
    r1CursorHitEver' = false,
    r2Applied' = Set(),
    r2Deleted' = Set(),
    r2Marks' = Set(),
    r2S0' = 0,
    r2S1' = 0,
    r2S2' = 0,
    r2CursorItem' = 0,
    r2LastEnvAuthor' = -1,
    r2LastDecodedAuthor' = -1,
    r2UsedVerbose' = false,
    r2CursorFallbackEver' = false,
    displacedEpoch' = -1,
    displacedOrigPos' = -1,
    r1RebasedPos' = -1,
    r2RebasedPos' = -1,
  }

  // ============================================================================
  // HONEST PROTOCOL ACTIONS
  // ============================================================================

  // Replica 1 applies a verbose v1 YATA insert item using cursor fast-path when matched, else exact YATA lookup.
  action r1Insert(itemId: int): bool = all {
    itemId.in(ITEM_IDS),
    not(r1Applied.contains(itemId)),
    (itemId != 3) or r1Applied.contains(1),
    val nextApplied = r1Applied.union(Set(itemId))
    val hit = cursorMatchesOriginLeft(r1Applied, r1CursorItem, itemId)
    all {
      r1Applied' = nextApplied,
      r1S0' = if (hit) cursorFastSlot0(r1Applied, r1S0, itemId) else yataSlot0(nextApplied),
      r1S1' = if (hit) cursorFastSlot1(r1Applied, itemId) else yataSlot1(nextApplied),
      r1S2' = if (hit) cursorFastSlot2(r1Applied, r1S1, itemId) else yataSlot2(nextApplied),
      r1CursorItem' = itemId,
      r1CursorHitEver' = (r1CursorHitEver or hit),
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1Deleted' = r1Deleted,
      r1Marks' = r1Marks,
      r2Applied' = r2Applied,
      r2Deleted' = r2Deleted,
      r2Marks' = r2Marks,
      r2S0' = r2S0,
      r2S1' = r2S1,
      r2S2' = r2S2,
      r2CursorItem' = r2CursorItem,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      epoch' = epoch,
      baseTextLen' = baseTextLen,
      baseMarkStart' = baseMarkStart,
      baseMarkEnd' = baseMarkEnd,
      baseTombstones' = baseTombstones,
      lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
      lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
      lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
      compactedEver' = compactedEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = r1RebasedPos,
      r2RebasedPos' = r2RebasedPos,
    }
  }

  // Replica 1 decodes & applies an envelope-authenticated compact wire insert op (author bound strictly to envelopeAuthor).
  action r1InsertCompact(itemId: int, envAuthor: int): bool = all {
    compactEnvelopeAdmits(itemId, envAuthor),
    not(r1Applied.contains(itemId)),
    (itemId != 3) or r1Applied.contains(1),
    val decodedAuthor = decodeCompactOpAuthor(envAuthor)
    val nextApplied = r1Applied.union(Set(itemId))
    val hit = cursorMatchesOriginLeft(r1Applied, r1CursorItem, itemId)
    all {
      r1Applied' = nextApplied,
      r1S0' = if (hit) cursorFastSlot0(r1Applied, r1S0, itemId) else yataSlot0(nextApplied),
      r1S1' = if (hit) cursorFastSlot1(r1Applied, itemId) else yataSlot1(nextApplied),
      r1S2' = if (hit) cursorFastSlot2(r1Applied, r1S1, itemId) else yataSlot2(nextApplied),
      r1CursorItem' = itemId,
      r1CursorHitEver' = (r1CursorHitEver or hit),
      r1LastEnvAuthor' = envAuthor,
      r1LastDecodedAuthor' = decodedAuthor,
      r1UsedCompact' = true,
      r1Deleted' = r1Deleted,
      r1Marks' = r1Marks,
      r2Applied' = r2Applied,
      r2Deleted' = r2Deleted,
      r2Marks' = r2Marks,
      r2S0' = r2S0,
      r2S1' = r2S1,
      r2S2' = r2S2,
      r2CursorItem' = r2CursorItem,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      epoch' = epoch,
      baseTextLen' = baseTextLen,
      baseMarkStart' = baseMarkStart,
      baseMarkEnd' = baseMarkEnd,
      baseTombstones' = baseTombstones,
      lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
      lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
      lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
      compactedEver' = compactedEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = r1RebasedPos,
      r2RebasedPos' = r2RebasedPos,
    }
  }

  // Replica 2 applies a verbose v1 YATA insert item using cursor fast-path when matched, falling back on miss.
  action r2Insert(itemId: int): bool = all {
    itemId.in(ITEM_IDS),
    not(r2Applied.contains(itemId)),
    (itemId != 3) or r2Applied.contains(1),
    val nextApplied = r2Applied.union(Set(itemId))
    val hit = cursorMatchesOriginLeft(r2Applied, r2CursorItem, itemId)
    val fallbackOnNonEmpty = not(hit) and r2CursorItem != 0
    all {
      r2Applied' = nextApplied,
      r2S0' = if (hit) cursorFastSlot0(r2Applied, r2S0, itemId) else yataSlot0(nextApplied),
      r2S1' = if (hit) cursorFastSlot1(r2Applied, itemId) else yataSlot1(nextApplied),
      r2S2' = if (hit) cursorFastSlot2(r2Applied, r2S1, itemId) else yataSlot2(nextApplied),
      r2CursorItem' = itemId,
      r2UsedVerbose' = true,
      r2CursorFallbackEver' = (r2CursorFallbackEver or fallbackOnNonEmpty),
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2Deleted' = r2Deleted,
      r2Marks' = r2Marks,
      r1Applied' = r1Applied,
      r1Deleted' = r1Deleted,
      r1Marks' = r1Marks,
      r1S0' = r1S0,
      r1S1' = r1S1,
      r1S2' = r1S2,
      r1CursorItem' = r1CursorItem,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      epoch' = epoch,
      baseTextLen' = baseTextLen,
      baseMarkStart' = baseMarkStart,
      baseMarkEnd' = baseMarkEnd,
      baseTombstones' = baseTombstones,
      lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
      lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
      lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
      compactedEver' = compactedEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = r1RebasedPos,
      r2RebasedPos' = r2RebasedPos,
    }
  }

  // Replica 2 decodes & applies an envelope-authenticated compact wire insert op.
  action r2InsertCompact(itemId: int, envAuthor: int): bool = all {
    compactEnvelopeAdmits(itemId, envAuthor),
    not(r2Applied.contains(itemId)),
    (itemId != 3) or r2Applied.contains(1),
    val decodedAuthor = decodeCompactOpAuthor(envAuthor)
    val nextApplied = r2Applied.union(Set(itemId))
    val hit = cursorMatchesOriginLeft(r2Applied, r2CursorItem, itemId)
    val fallbackOnNonEmpty = not(hit) and r2CursorItem != 0
    all {
      r2Applied' = nextApplied,
      r2S0' = if (hit) cursorFastSlot0(r2Applied, r2S0, itemId) else yataSlot0(nextApplied),
      r2S1' = if (hit) cursorFastSlot1(r2Applied, itemId) else yataSlot1(nextApplied),
      r2S2' = if (hit) cursorFastSlot2(r2Applied, r2S1, itemId) else yataSlot2(nextApplied),
      r2CursorItem' = itemId,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = (r2CursorFallbackEver or fallbackOnNonEmpty),
      r2LastEnvAuthor' = envAuthor,
      r2LastDecodedAuthor' = decodedAuthor,
      r2Deleted' = r2Deleted,
      r2Marks' = r2Marks,
      r1Applied' = r1Applied,
      r1Deleted' = r1Deleted,
      r1Marks' = r1Marks,
      r1S0' = r1S0,
      r1S1' = r1S1,
      r1S2' = r1S2,
      r1CursorItem' = r1CursorItem,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      epoch' = epoch,
      baseTextLen' = baseTextLen,
      baseMarkStart' = baseMarkStart,
      baseMarkEnd' = baseMarkEnd,
      baseTombstones' = baseTombstones,
      lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
      lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
      lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
      compactedEver' = compactedEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = r1RebasedPos,
      r2RebasedPos' = r2RebasedPos,
    }
  }

  // Replica 1 tombstones an already-applied active-epoch item.
  action r1Delete(itemId: int): bool = all {
    itemId.in(ITEM_IDS),
    r1Applied.contains(itemId),
    not(r1Deleted.contains(itemId)),
    r1Deleted' = r1Deleted.union(Set(itemId)),
    r1Applied' = r1Applied,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    r2Applied' = r2Applied,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    r1RebasedPos' = r1RebasedPos,
    r2RebasedPos' = r2RebasedPos,
  }

  // Replica 2 tombstones an already-applied active-epoch item.
  action r2Delete(itemId: int): bool = all {
    itemId.in(ITEM_IDS),
    r2Applied.contains(itemId),
    not(r2Deleted.contains(itemId)),
    r2Deleted' = r2Deleted.union(Set(itemId)),
    r2Applied' = r2Applied,
    r2Marks' = r2Marks,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    r1RebasedPos' = r1RebasedPos,
    r2RebasedPos' = r2RebasedPos,
  }

  // Replica 1 applies a Peritext mark operation (addMark=1 or removeMark=2).
  action r1ApplyMark(m: int): bool = all {
    m.in(MARK_OPS),
    not(r1Marks.contains(m)),
    r1Marks' = r1Marks.union(Set(m)),
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    r2Applied' = r2Applied,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    r1RebasedPos' = r1RebasedPos,
    r2RebasedPos' = r2RebasedPos,
  }

  // Replica 2 applies a Peritext mark operation (addMark=1 or removeMark=2).
  action r2ApplyMark(m: int): bool = all {
    m.in(MARK_OPS),
    not(r2Marks.contains(m)),
    r2Marks' = r2Marks.union(Set(m)),
    r2Applied' = r2Applied,
    r2Deleted' = r2Deleted,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    r1RebasedPos' = r1RebasedPos,
    r2RebasedPos' = r2RebasedPos,
  }

  // Author an offline edit anchored to current epoch E (may be displaced by a subsequent epoch cut).
  action authorDisplacedEdit(pos: int): bool = all {
    epoch < 2,
    displacedEpoch == -1,
    pos.in(LEN_SET),
    pos <= baseTextLen + visibleActiveCount(r1Applied, r1Deleted),
    displacedEpoch' = epoch,
    displacedOrigPos' = pos,
    r1RebasedPos' = -1,
    r2RebasedPos' = -1,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    r2Applied' = r2Applied,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
  }

  // Hard epoch compaction: flattens converged active-epoch YATA items and Peritext marks
  // into flat `baseTextLen` + canonical merged `[baseMarkStart, baseMarkEnd)` with 0 tombstones,
  // and cleanly resets both replicas' incremental cursor caches (`0`).
  action compactEpoch = all {
    epoch < 2,
    r1Applied == r2Applied,
    r1Deleted == r2Deleted,
    r1Marks == r2Marks,
    r1RebasedPos == -1,
    r2RebasedPos == -1,
    val visLen = visibleDocLen(baseTextLen, r1Applied, r1Deleted)
    val nextMStart = resolvedMarkStart(baseMarkStart, baseMarkEnd, visLen, r1Marks)
    val nextMEnd = resolvedMarkEnd(baseMarkStart, baseMarkEnd, visLen, r1Marks)
    all {
      epoch' = epoch + 1,
      baseTextLen' = visLen,
      baseMarkStart' = nextMStart,
      baseMarkEnd' = nextMEnd,
      baseTombstones' = 0,
      lastCompactedFromVisibleLen' = visLen,
      lastCompactedFromMarkStart' = nextMStart,
      lastCompactedFromMarkEnd' = nextMEnd,
      compactedEver' = true,
      r1Applied' = Set(),
      r1Deleted' = Set(),
      r1Marks' = Set(),
      r1S0' = 0,
      r1S1' = 0,
      r1S2' = 0,
      r1CursorItem' = 0,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      r2Applied' = Set(),
      r2Deleted' = Set(),
      r2Marks' = Set(),
      r2S0' = 0,
      r2S1' = 0,
      r2S2' = 0,
      r2CursorItem' = 0,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = -1,
      r2RebasedPos' = -1,
    }
  }

  // Replica 1 deterministically rebases a displaced edit from epoch E < current epoch onto compacted base.
  action r1RebaseDisplacedOp = all {
    displacedEpoch >= 0,
    epoch > displacedEpoch,
    r1RebasedPos == -1,
    r1RebasedPos' = rebasePos(displacedOrigPos, baseTextLen),
    r2RebasedPos' = r2RebasedPos,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    r2Applied' = r2Applied,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
  }

  // Replica 2 deterministically rebases a displaced edit from epoch E < current epoch onto compacted base.
  action r2RebaseDisplacedOp = all {
    displacedEpoch >= 0,
    epoch > displacedEpoch,
    r2RebasedPos == -1,
    r2RebasedPos' = rebasePos(displacedOrigPos, baseTextLen),
    r1RebasedPos' = r1RebasedPos,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    r2Applied' = r2Applied,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r2S0' = r2S0,
    r2S1' = r2S1,
    r2S2' = r2S2,
    r2CursorItem' = r2CursorItem,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
  }

  action step = any {
    nondet itemId = ITEM_IDS.oneOf()
    r1Insert(itemId),
    nondet itemId = ITEM_IDS.oneOf()
    r1InsertCompact(itemId, itemAuthor(itemId)),
    nondet itemId = ITEM_IDS.oneOf()
    r2Insert(itemId),
    nondet itemId = ITEM_IDS.oneOf()
    r2InsertCompact(itemId, itemAuthor(itemId)),
    nondet itemId = ITEM_IDS.oneOf()
    r1Delete(itemId),
    nondet itemId = ITEM_IDS.oneOf()
    r2Delete(itemId),
    nondet m = MARK_OPS.oneOf()
    r1ApplyMark(m),
    nondet m = MARK_OPS.oneOf()
    r2ApplyMark(m),
    nondet pos = LEN_SET.oneOf()
    authorDisplacedEdit(pos),
    compactEpoch,
    r1RebaseDisplacedOp,
    r2RebaseDisplacedOp,
  }

  // ============================================================================
  // MUTANTS (each breaks its targeted safety invariant)
  // ============================================================================

  // Mutant 1: Replica 2 breaks concurrent YATA tie by arrival order (appending 1 after 2) -> diverges from Replica 1.
  action mutantNonCommutativeTieBreak = all {
    r2Applied == Set(2),
    r2S0 == 2,
    r2Applied' = Set(1, 2),
    r2S0' = 2,
    r2S1' = 1,
    r2S2' = 0,
    r2CursorItem' = 1,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    r1RebasedPos' = r1RebasedPos,
    r2RebasedPos' = r2RebasedPos,
  }

  // Mutant 2: Hard epoch compaction fails to discard tombstones and retains them in the compacted snapshot.
  action mutantRetainTombstoneOnCompact = all {
    epoch < 2,
    r1Applied == r2Applied,
    r1Deleted == r2Deleted,
    r1Marks == r2Marks,
    r1Deleted.size() > 0,
    r1RebasedPos == -1,
    r2RebasedPos == -1,
    val visLen = visibleDocLen(baseTextLen, r1Applied, r1Deleted)
    val nextMStart = resolvedMarkStart(baseMarkStart, baseMarkEnd, visLen, r1Marks)
    val nextMEnd = resolvedMarkEnd(baseMarkStart, baseMarkEnd, visLen, r1Marks)
    all {
      epoch' = epoch + 1,
      baseTextLen' = visLen,
      baseMarkStart' = nextMStart,
      baseMarkEnd' = nextMEnd,
      baseTombstones' = r1Deleted.size(),
      lastCompactedFromVisibleLen' = visLen,
      lastCompactedFromMarkStart' = nextMStart,
      lastCompactedFromMarkEnd' = nextMEnd,
      compactedEver' = true,
      r1Applied' = Set(),
      r1Deleted' = Set(),
      r1Marks' = Set(),
      r1S0' = 0,
      r1S1' = 0,
      r1S2' = 0,
      r1CursorItem' = 0,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      r2Applied' = Set(),
      r2Deleted' = Set(),
      r2Marks' = Set(),
      r2S0' = 0,
      r2S1' = 0,
      r2S2' = 0,
      r2CursorItem' = 0,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = -1,
      r2RebasedPos' = -1,
    }
  }

  // Mutant 3: Compaction persists a Peritext mark end past `baseTextLen` without clamping deleted text.
  action mutantInvalidMarkBounds = all {
    epoch < 2,
    r1Applied == r2Applied,
    r1Deleted == r2Deleted,
    r1Marks == r2Marks,
    r1Marks.contains(1),
    r1Deleted.size() > 0,
    r1RebasedPos == -1,
    r2RebasedPos == -1,
    val visLen = visibleDocLen(baseTextLen, r1Applied, r1Deleted)
    val unClampedEnd = if (visLen + 1 <= 6) visLen + 1 else 6
    all {
      visLen < 6,
      epoch' = epoch + 1,
      baseTextLen' = visLen,
      baseMarkStart' = 0,
      baseMarkEnd' = unClampedEnd,
      baseTombstones' = 0,
      lastCompactedFromVisibleLen' = visLen,
      lastCompactedFromMarkStart' = 0,
      lastCompactedFromMarkEnd' = unClampedEnd,
      compactedEver' = true,
      r1Applied' = Set(),
      r1Deleted' = Set(),
      r1Marks' = Set(),
      r1S0' = 0,
      r1S1' = 0,
      r1S2' = 0,
      r1CursorItem' = 0,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      r2Applied' = Set(),
      r2Deleted' = Set(),
      r2Marks' = Set(),
      r2S0' = 0,
      r2S1' = 0,
      r2S2' = 0,
      r2CursorItem' = 0,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = -1,
      r2RebasedPos' = -1,
    }
  }

  // Mutant 4: Replica 2 uses a non-deterministic / local-skewed rebase offset diverging from Replica 1.
  action mutantNonDeterministicRebase = all {
    displacedEpoch >= 0,
    epoch > displacedEpoch,
    r2RebasedPos == -1,
    baseTextLen > 0,
    val honest = rebasePos(displacedOrigPos, baseTextLen)
    val skewed = if (honest == 0) 1 else honest - 1
    all {
      r2RebasedPos' = skewed,
      r1RebasedPos' = r1RebasedPos,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      epoch' = epoch,
      baseTextLen' = baseTextLen,
      baseMarkStart' = baseMarkStart,
      baseMarkEnd' = baseMarkEnd,
      baseTombstones' = baseTombstones,
      lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
      lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
      lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
      compactedEver' = compactedEver,
      r1Applied' = r1Applied,
      r1Deleted' = r1Deleted,
      r1Marks' = r1Marks,
      r1S0' = r1S0,
      r1S1' = r1S1,
      r1S2' = r1S2,
      r1CursorItem' = r1CursorItem,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      r2Applied' = r2Applied,
      r2Deleted' = r2Deleted,
      r2Marks' = r2Marks,
      r2S0' = r2S0,
      r2S1' = r2S1,
      r2S2' = r2S2,
      r2CursorItem' = r2CursorItem,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
    }
  }

  // Mutant 5: Hard epoch compaction discards valid active formatting (`baseMarkStart' = -1, baseMarkEnd' = -1`).
  action mutantDropMarkOnCompact = all {
    epoch < 2,
    r1Applied == r2Applied,
    r1Deleted == r2Deleted,
    r1Marks == r2Marks,
    r1RebasedPos == -1,
    r2RebasedPos == -1,
    val visLen = visibleDocLen(baseTextLen, r1Applied, r1Deleted)
    val nextMStart = resolvedMarkStart(baseMarkStart, baseMarkEnd, visLen, r1Marks)
    val nextMEnd = resolvedMarkEnd(baseMarkStart, baseMarkEnd, visLen, r1Marks)
    all {
      nextMStart >= 0,
      nextMStart < nextMEnd,
      epoch' = epoch + 1,
      baseTextLen' = visLen,
      baseMarkStart' = -1,
      baseMarkEnd' = -1,
      baseTombstones' = 0,
      lastCompactedFromVisibleLen' = visLen,
      lastCompactedFromMarkStart' = nextMStart,
      lastCompactedFromMarkEnd' = nextMEnd,
      compactedEver' = true,
      r1Applied' = Set(),
      r1Deleted' = Set(),
      r1Marks' = Set(),
      r1S0' = 0,
      r1S1' = 0,
      r1S2' = 0,
      r1CursorItem' = 0,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      r2Applied' = Set(),
      r2Deleted' = Set(),
      r2Marks' = Set(),
      r2S0' = 0,
      r2S1' = 0,
      r2S2' = 0,
      r2CursorItem' = 0,
      r2LastEnvAuthor' = r2LastEnvAuthor,
      r2LastDecodedAuthor' = r2LastDecodedAuthor,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = -1,
      r2RebasedPos' = -1,
    }
  }

  // Mutant 6 (Track 14b): Replica 2 blindly trusts a stale cursor (pointing at item 2) when item 3
  // (whose originLeft=1) arrives, misplacing item 3 at slot 2 after item 2 (`1, 2, 3`) instead of `1, 3, 2`!
  action mutantStaleCursorMisplace = all {
    r2Applied == Set(1, 2),
    r2CursorItem == 2,
    r2S0 == 1,
    r2S1 == 2,
    r2Applied' = Set(1, 2, 3),
    r2S0' = 1,
    r2S1' = 2,
    r2S2' = 3,
    r2CursorItem' = 3,
    r2LastEnvAuthor' = r2LastEnvAuthor,
    r2LastDecodedAuthor' = r2LastDecodedAuthor,
    r2UsedVerbose' = r2UsedVerbose,
    r2CursorFallbackEver' = r2CursorFallbackEver,
    r2Deleted' = r2Deleted,
    r2Marks' = r2Marks,
    r1Applied' = r1Applied,
    r1Deleted' = r1Deleted,
    r1Marks' = r1Marks,
    r1S0' = r1S0,
    r1S1' = r1S1,
    r1S2' = r1S2,
    r1CursorItem' = r1CursorItem,
    r1LastEnvAuthor' = r1LastEnvAuthor,
    r1LastDecodedAuthor' = r1LastDecodedAuthor,
    r1UsedCompact' = r1UsedCompact,
    r1CursorHitEver' = r1CursorHitEver,
    epoch' = epoch,
    baseTextLen' = baseTextLen,
    baseMarkStart' = baseMarkStart,
    baseMarkEnd' = baseMarkEnd,
    baseTombstones' = baseTombstones,
    lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
    lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
    lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
    compactedEver' = compactedEver,
    displacedEpoch' = displacedEpoch,
    displacedOrigPos' = displacedOrigPos,
    r1RebasedPos' = r1RebasedPos,
    r2RebasedPos' = r2RebasedPos,
  }

  // Mutant 7 (Track 14b): Compact op decoder fails to bind decoded author to authenticated vertex
  // envelope (`envAuthor = 1` submits spoofed item 1 claiming `decodedAuthor = 0`).
  action mutantCompactAuthorSpoof = all {
    not(r2Applied.contains(1)),
    val nextApplied = r2Applied.union(Set(1))
    all {
      r2Applied' = nextApplied,
      r2S0' = yataSlot0(nextApplied),
      r2S1' = yataSlot1(nextApplied),
      r2S2' = yataSlot2(nextApplied),
      r2CursorItem' = 1,
      r2LastEnvAuthor' = 1,
      r2LastDecodedAuthor' = 0,
      r2UsedVerbose' = r2UsedVerbose,
      r2CursorFallbackEver' = r2CursorFallbackEver,
      r2Deleted' = r2Deleted,
      r2Marks' = r2Marks,
      r1Applied' = r1Applied,
      r1Deleted' = r1Deleted,
      r1Marks' = r1Marks,
      r1S0' = r1S0,
      r1S1' = r1S1,
      r1S2' = r1S2,
      r1CursorItem' = r1CursorItem,
      r1LastEnvAuthor' = r1LastEnvAuthor,
      r1LastDecodedAuthor' = r1LastDecodedAuthor,
      r1UsedCompact' = r1UsedCompact,
      r1CursorHitEver' = r1CursorHitEver,
      epoch' = epoch,
      baseTextLen' = baseTextLen,
      baseMarkStart' = baseMarkStart,
      baseMarkEnd' = baseMarkEnd,
      baseTombstones' = baseTombstones,
      lastCompactedFromVisibleLen' = lastCompactedFromVisibleLen,
      lastCompactedFromMarkStart' = lastCompactedFromMarkStart,
      lastCompactedFromMarkEnd' = lastCompactedFromMarkEnd,
      compactedEver' = compactedEver,
      displacedEpoch' = displacedEpoch,
      displacedOrigPos' = displacedOrigPos,
      r1RebasedPos' = r1RebasedPos,
      r2RebasedPos' = r2RebasedPos,
    }
  }

  action stepNonCommutativeTieBreakMutant = any { step, mutantNonCommutativeTieBreak }
  action stepRetainTombstoneOnCompactMutant = any { step, mutantRetainTombstoneOnCompact }
  action stepInvalidMarkBoundsMutant = any { step, mutantInvalidMarkBounds }
  action stepNonDeterministicRebaseMutant = any { step, mutantNonDeterministicRebase }
  action stepDropMarkOnCompactMutant = any { step, mutantDropMarkOnCompact }
  action stepStaleCursorMisplaceMutant = any { step, mutantStaleCursorMisplace }
  action stepCompactAuthorSpoofMutant = any { step, mutantCompactAuthorSpoof }

  // ============================================================================
  // SAFETY INVARIANTS & UNBOUNDED INDUCTIVE INVARIANT
  // ============================================================================

  val invStrongEventualConsistency: bool = and {
    (r1Applied == r2Applied) implies (r1S0 == r2S0 and r1S1 == r2S1 and r1S2 == r2S2),
    (r1Applied == r2Applied and r1Deleted == r2Deleted) implies (
      visibleDocLen(baseTextLen, r1Applied, r1Deleted) == visibleDocLen(baseTextLen, r2Applied, r2Deleted)
    ),
    (r1Applied == r2Applied and r1Deleted == r2Deleted and r1Marks == r2Marks) implies (
      resolvedMarkStart(baseMarkStart, baseMarkEnd, visibleDocLen(baseTextLen, r1Applied, r1Deleted), r1Marks) ==
        resolvedMarkStart(baseMarkStart, baseMarkEnd, visibleDocLen(baseTextLen, r2Applied, r2Deleted), r2Marks) and
      resolvedMarkEnd(baseMarkStart, baseMarkEnd, visibleDocLen(baseTextLen, r1Applied, r1Deleted), r1Marks) ==
        resolvedMarkEnd(baseMarkStart, baseMarkEnd, visibleDocLen(baseTextLen, r2Applied, r2Deleted), r2Marks)
    ),
  }

  val invZeroTombstonesAfterCompaction: bool = and {
    baseTombstones == 0,
    compactedEver implies (
      baseTextLen == lastCompactedFromVisibleLen and
      baseMarkStart == lastCompactedFromMarkStart and
      baseMarkEnd == lastCompactedFromMarkEnd
    ),
  }

  val invPeritextMarkBoundsValid: bool =
    (baseMarkStart == -1 and baseMarkEnd == -1) or
    (baseMarkStart >= 0 and baseMarkStart < baseMarkEnd and baseMarkEnd <= baseTextLen)

  val invDisplacedRebaseConvergent: bool = and {
    (r1RebasedPos >= 0) implies (
      displacedEpoch >= 0 and epoch > displacedEpoch and
      r1RebasedPos == rebasePos(displacedOrigPos, baseTextLen) and
      r1RebasedPos >= 0 and r1RebasedPos <= baseTextLen
    ),
    (r2RebasedPos >= 0) implies (
      displacedEpoch >= 0 and epoch > displacedEpoch and
      r2RebasedPos == rebasePos(displacedOrigPos, baseTextLen) and
      r2RebasedPos >= 0 and r2RebasedPos <= baseTextLen
    ),
    (r1RebasedPos >= 0 and r2RebasedPos >= 0) implies (r1RebasedPos == r2RebasedPos),
  }

  val invCompactAuthorEnvelopeBound: bool = and {
    r1LastEnvAuthor == r1LastDecodedAuthor,
    r2LastEnvAuthor == r2LastDecodedAuthor,
  }

  val invCursorCacheEquivalence: bool = and {
    (r1CursorItem == 0) or r1Applied.contains(r1CursorItem),
    (r2CursorItem == 0) or r2Applied.contains(r2CursorItem),
    r1S0 == yataSlot0(r1Applied),
    r1S1 == yataSlot1(r1Applied),
    r1S2 == yataSlot2(r1Applied),
    r2S0 == yataSlot0(r2Applied),
    r2S1 == yataSlot1(r2Applied),
    r2S2 == yataSlot2(r2Applied),
  }

  val safety: bool = and {
    invStrongEventualConsistency,
    invZeroTombstonesAfterCompaction,
    invPeritextMarkBoundsValid,
    invDisplacedRebaseConvergent,
    invCompactAuthorEnvelopeBound,
    invCursorCacheEquivalence,
  }

  val typeOK: bool = and {
    epoch.in(EPOCH_SET),
    baseTextLen.in(LEN_SET),
    baseMarkStart.in(BOUND_OPT_SET),
    baseMarkEnd.in(BOUND_OPT_SET),
    baseTombstones.in(TOMB_SET),
    lastCompactedFromVisibleLen.in(LEN_SET),
    lastCompactedFromMarkStart.in(BOUND_OPT_SET),
    lastCompactedFromMarkEnd.in(BOUND_OPT_SET),
    compactedEver.in(BOOL_SET),
    r1Applied.in(ITEM_POWERSET),
    r1Deleted.in(ITEM_POWERSET),
    r1Marks.in(MARK_POWERSET),
    r1S0.in(SLOT_VALS),
    r1S1.in(SLOT_VALS),
    r1S2.in(SLOT_VALS),
    r1CursorItem.in(SLOT_VALS),
    r1LastEnvAuthor.in(AUTHOR_OPT_SET),
    r1LastDecodedAuthor.in(AUTHOR_OPT_SET),
    r1UsedCompact.in(BOOL_SET),
    r1CursorHitEver.in(BOOL_SET),
    r2Applied.in(ITEM_POWERSET),
    r2Deleted.in(ITEM_POWERSET),
    r2Marks.in(MARK_POWERSET),
    r2S0.in(SLOT_VALS),
    r2S1.in(SLOT_VALS),
    r2S2.in(SLOT_VALS),
    r2CursorItem.in(SLOT_VALS),
    r2LastEnvAuthor.in(AUTHOR_OPT_SET),
    r2LastDecodedAuthor.in(AUTHOR_OPT_SET),
    r2UsedVerbose.in(BOOL_SET),
    r2CursorFallbackEver.in(BOOL_SET),
    displacedEpoch.in(DISP_EPOCH_SET),
    displacedOrigPos.in(BOUND_OPT_SET),
    r1RebasedPos.in(BOUND_OPT_SET),
    r2RebasedPos.in(BOUND_OPT_SET),
  }

  val inductiveSafety: bool = and {
    typeOK,
    safety,
    causallyClosed(r1Applied),
    causallyClosed(r2Applied),
    r1Deleted.subseteq(r1Applied),
    r2Deleted.subseteq(r2Applied),
    (displacedEpoch == -1) implies (displacedOrigPos == -1 and r1RebasedPos == -1 and r2RebasedPos == -1),
    (displacedEpoch >= 0) implies (displacedEpoch <= epoch and displacedOrigPos >= 0),
    (epoch == 0) implies (not(compactedEver) and baseTextLen == 0 and baseMarkStart == -1 and baseMarkEnd == -1),
  }

  // ============================================================================
  // NON-VACUITY WITNESSES
  // ============================================================================

  val witnessConcurrentYataConverged: bool = and {
    r1Applied == Set(1, 2, 3),
    r2Applied == Set(1, 2, 3),
    r1S0 == 1 and r1S1 == 3 and r1S2 == 2,
    r2S0 == 1 and r2S1 == 3 and r2S2 == 2,
  }

  val witnessZeroTombstoneCompaction: bool = and {
    compactedEver,
    epoch >= 1,
    baseTombstones == 0,
    baseTextLen >= 1,
  }

  val witnessCompactedPeritextMark: bool = and {
    compactedEver,
    baseMarkStart >= 0,
    baseMarkStart < baseMarkEnd,
    baseMarkEnd <= baseTextLen,
  }

  val witnessDisplacedRebaseConverged: bool = and {
    displacedEpoch >= 0,
    epoch > displacedEpoch,
    r1RebasedPos >= 0,
    r2RebasedPos >= 0,
    r1RebasedPos == r2RebasedPos,
  }

  val witnessCompactOpMixedStreamConverged: bool = and {
    r1UsedCompact,
    r2UsedVerbose,
    r1Applied == Set(1, 2, 3),
    r2Applied == Set(1, 2, 3),
    r1S0 == r2S0 and r1S1 == r2S1 and r1S2 == r2S2,
  }

  val witnessCursorHitAndFallback: bool = and {
    r1CursorHitEver,
    r2CursorFallbackEver,
    r1Applied == Set(1, 2, 3),
    r2Applied == Set(1, 2, 3),
    r1S0 == 1 and r1S1 == 3 and r1S2 == 2,
    r2S0 == 1 and r2S1 == 3 and r2S2 == 2,
  }

  // ============================================================================
  // UNIT RUN TESTS (PR tier)
  // ============================================================================

  run concurrentYataDifferentDeliveryOrdersConvergeTest =
    init
      .then(r1Insert(1))
      .then(r1Insert(2))
      .then(r1Insert(3))
      .then(r2Insert(2))
      .then(r2Insert(1))
      .then(r2Insert(3))
      .then(all {
        assert(invStrongEventualConsistency),
        assert(witnessConcurrentYataConverged),
        init,
      })

  run epochCompactionZeroTombstonesAndPeritextMarkTest =
    init
      .then(r1Insert(1))
      .then(r1Insert(2))
      .then(r1Delete(1))
      .then(r1ApplyMark(1))
      .then(r2Insert(2))
      .then(r2Insert(1))
      .then(r2Delete(1))
      .then(r2ApplyMark(1))
      .then(compactEpoch)
      .then(all {
        assert(invZeroTombstonesAfterCompaction),
        assert(invPeritextMarkBoundsValid),
        assert(witnessZeroTombstoneCompaction),
        assert(witnessCompactedPeritextMark),
        assert(baseTextLen == 1 and baseMarkStart == 0 and baseMarkEnd == 1 and baseTombstones == 0),
        assert(r1CursorItem == 0 and r2CursorItem == 0),
        init,
      })

  run displacedEditRebaseAcrossEpochCutConvergesTest =
    init
      .then(r1Insert(1))
      .then(r1Insert(2))
      .then(r2Insert(1))
      .then(r2Insert(2))
      .then(authorDisplacedEdit(2))
      .then(r1Delete(2))
      .then(r2Delete(2))
      .then(compactEpoch)
      .then(r1RebaseDisplacedOp)
      .then(r2RebaseDisplacedOp)
      .then(all {
        assert(invDisplacedRebaseConvergent),
        assert(witnessDisplacedRebaseConverged),
        assert(r1RebasedPos == 1 and r2RebasedPos == 1),
        init,
      })

  run compactOpMixedStreamConvergesTest =
    init
      .then(r1InsertCompact(1, 0))
      .then(r1InsertCompact(3, 0))
      .then(r1InsertCompact(2, 1))
      .then(r2Insert(2))
      .then(r2Insert(1))
      .then(r2Insert(3))
      .then(all {
        assert(invCompactAuthorEnvelopeBound),
        assert(invStrongEventualConsistency),
        assert(witnessCompactOpMixedStreamConverged),
        init,
      })

  run cursorFastPathAndFallbackEquivalenceTest =
    init
      .then(r1Insert(1))
      .then(r1Insert(3))
      .then(r1Insert(2))
      .then(r2Insert(1))
      .then(r2Insert(2))
      .then(r2Insert(3))
      .then(all {
        assert(invCursorCacheEquivalence),
        assert(invStrongEventualConsistency),
        assert(witnessCursorHitAndFallback),
        init,
      })

  run mutantNonCommutativeTieBreakViolatesTest =
    init
      .then(r1Insert(1))
      .then(r1Insert(2))
      .then(r2Insert(2))
      .then(mutantNonCommutativeTieBreak)
      .then(all {
        assert(not(invStrongEventualConsistency)),
        init,
      })

  run mutantRetainTombstoneOnCompactViolatesTest =
    init
      .then(r1Insert(1))
      .then(r1Delete(1))
      .then(r2Insert(1))
      .then(r2Delete(1))
      .then(mutantRetainTombstoneOnCompact)
      .then(all {
        assert(not(invZeroTombstonesAfterCompaction)),
        init,
      })

  run mutantInvalidMarkBoundsViolatesTest =
    init
      .then(r1Insert(1))
      .then(r1Insert(2))
      .then(r1Delete(2))
      .then(r1ApplyMark(1))
      .then(r2Insert(1))
      .then(r2Insert(2))
      .then(r2Delete(2))
      .then(r2ApplyMark(1))
      .then(mutantInvalidMarkBounds)
      .then(all {
        assert(not(invPeritextMarkBoundsValid)),
        init,
      })

  run mutantNonDeterministicRebaseViolatesTest =
    init
      .then(r1Insert(1))
      .then(r2Insert(1))
      .then(authorDisplacedEdit(1))
      .then(compactEpoch)
      .then(r1RebaseDisplacedOp)
      .then(mutantNonDeterministicRebase)
      .then(all {
        assert(not(invDisplacedRebaseConvergent)),
        init,
      })

  run mutantDropMarkOnCompactViolatesTest =
    init
      .then(r1Insert(1))
      .then(r1ApplyMark(1))
      .then(r2Insert(1))
      .then(r2ApplyMark(1))
      .then(mutantDropMarkOnCompact)
      .then(all {
        assert(not(invZeroTombstonesAfterCompaction)),
        init,
      })

  run mutantStaleCursorMisplaceViolatesTest =
    init
      .then(r2Insert(1))
      .then(r2Insert(2))
      .then(mutantStaleCursorMisplace)
      .then(all {
        assert(not(invCursorCacheEquivalence)),
        init,
      })

  run mutantCompactAuthorSpoofViolatesTest =
    init
      .then(mutantCompactAuthorSpoof)
      .then(all {
        assert(not(invCompactAuthorEnvelopeBound)),
        init,
      })
}
