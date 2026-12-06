// Phase 7a formal model: bounded verified demand-paging and hot-window edit/tombstone overlay.
//
// Models a cold-joining client paging immutable archived segments from untrusted peers/mirrors
// under a certified `archiveIndexRoot` (G5), enforcing a bounded page cache (`<= MAX_CACHE_PAGES`,
// G1/G21) and a deterministic hot-window edit/tombstone overlay bridging Track W2 Chat v6 to
// archived pages so edits and tombstones in the hot overlay override archived plaintext identically
// to full replay and never resurrect tombstoned messages.
//
// Invariants:
//   pageCacheBounded              - client page cache cardinality never exceeds MAX_CACHE_PAGES (G1/G21);
//   everyLoadedPageMerkleVerified - no untrusted/corrupted/wrong-root segment ever enters cache or
//                                   rendered view (G5);
//   overlayOverridesArchived      - visible state of every loaded archived message reflects the latest
//                                   hot-window edit/tombstone overlay identically to full replay, and
//                                   tombstoned items are never resurrected;
//   coldJoinTransferBounded       - cold join fetches O(hot + requestedPages) without downloading
//                                   unrequested archive history.
//
// Mutants (each must violate its target invariant in both PR simulation and Apalache verify):
//   unboundedPageCache   - inserts a newly loaded page without evicting when cache is at MAX_CACHE_PAGES;
//   unverifiedPageAccept - accepts a corrupted or wrong-root segment without Merkle inclusion verification;
//   staleEditOverlay     - renders raw archived plaintext instead of applying the hot-window edit overlay;
//   resurrectTombstone   - renders archived or edited plaintext for a message tombstoned in the hot overlay.
module archiveVerifiedPaging {
  pure val NUM_PAGES = 4
  pure val PAGES = 0.to(NUM_PAGES - 1)
  pure val PAGES_LIST = [0, 1, 2, 3]
  pure val MAX_CACHE_PAGES = 2
  pure val CERTIFIED_ROOT = 1
  pure val WRONG_ROOT = 2
  pure val ORIG_VAL = 1
  pure val EDIT_VALS = Set(2, 3)
  pure val TOMBSTONE = -1
  pure val UNLOADED = 0

  // Hot-window overlay state per archived message/page.
  pure val OV_NONE = 0
  pure val OV_EDIT = 1
  pure val OV_TOMBSTONE = 2

  // Ground truth immutable archived plaintext & full-replay visible state.
  var archivedVal: int -> int
  var fullReplayVal: int -> int

  // Hot snapshot state received at cold join (updated live as room edits/tombstones arrive).
  var coldJoinDone: bool
  var clientArchiveRoot: int
  var overlayKind: int -> int
  var overlayVal: int -> int

  // Demand-paging request and transfer accounting (O(hot + requestedPages)).
  var pendingReq: int -> bool
  var totalRequests: int
  var downloadedPages: int
  var downloadedUnrequested: bool
  var rejectedBadPages: int

  // Bounded client page cache + rendered visible view.
  var cachePresent: int -> bool
  var cacheArchivedVal: int -> int
  var cacheVerified: int -> bool
  var visibleVal: int -> int

  pure def cacheCount(cp: int -> bool): int =
    PAGES_LIST.foldl(0, (acc, p) => if (cp.get(p)) acc + 1 else acc)

  pure def applyOverlay(rawVal: int, kind: int, ovVal: int): int =
    if (kind == OV_TOMBSTONE) TOMBSTONE
    else if (kind == OV_EDIT) ovVal
    else rawVal

  action init = all {
    archivedVal' = PAGES.mapBy(_ => ORIG_VAL),
    fullReplayVal' = PAGES.mapBy(_ => ORIG_VAL),
    coldJoinDone' = false,
    clientArchiveRoot' = 0,
    overlayKind' = PAGES.mapBy(_ => OV_NONE),
    overlayVal' = PAGES.mapBy(_ => 0),
    pendingReq' = PAGES.mapBy(_ => false),
    totalRequests' = 0,
    downloadedPages' = 0,
    downloadedUnrequested' = false,
    rejectedBadPages' = 0,
    cachePresent' = PAGES.mapBy(_ => false),
    cacheArchivedVal' = PAGES.mapBy(_ => UNLOADED),
    cacheVerified' = PAGES.mapBy(_ => false),
    visibleVal' = PAGES.mapBy(_ => UNLOADED),
  }

  // Cold join downloads ONLY the hot snapshot (hot window + overlay + certified archiveIndexRoot):
  // zero archived pages are downloaded at join time.
  action coldJoin: bool = all {
    not(coldJoinDone),
    coldJoinDone' = true,
    clientArchiveRoot' = CERTIFIED_ROOT,
    archivedVal' = archivedVal, fullReplayVal' = fullReplayVal,
    overlayKind' = overlayKind, overlayVal' = overlayVal,
    pendingReq' = pendingReq, totalRequests' = totalRequests,
    downloadedPages' = downloadedPages, downloadedUnrequested' = downloadedUnrequested,
    rejectedBadPages' = rejectedBadPages,
    cachePresent' = cachePresent, cacheArchivedVal' = cacheArchivedVal,
    cacheVerified' = cacheVerified, visibleVal' = visibleVal,
  }

  // User/UI explicitly requests an uncached archived page `p`.
  action requestPage(p: int): bool = all {
    coldJoinDone,
    p.in(PAGES),
    not(cachePresent.get(p)),
    not(pendingReq.get(p)),
    pendingReq' = pendingReq.set(p, true),
    totalRequests' = totalRequests + 1,
    archivedVal' = archivedVal, fullReplayVal' = fullReplayVal,
    coldJoinDone' = coldJoinDone, clientArchiveRoot' = clientArchiveRoot,
    overlayKind' = overlayKind, overlayVal' = overlayVal,
    downloadedPages' = downloadedPages, downloadedUnrequested' = downloadedUnrequested,
    rejectedBadPages' = rejectedBadPages,
    cachePresent' = cachePresent, cacheArchivedVal' = cacheArchivedVal,
    cacheVerified' = cacheVerified, visibleVal' = visibleVal,
  }

  // Untrusted peer/mirror serves candidate bytes for page `p`.
  // `proofValid` models RFC 9162 Merkle inclusion against `clientArchiveRoot` and exact content hash.
  action loadPage(
    p: int,
    evictP: int,
    candVal: int,
    candRoot: int,
    mode: str
  ): bool = all {
    coldJoinDone,
    p.in(PAGES),
    evictP.in(PAGES),
    pendingReq.get(p),
    not(cachePresent.get(p)),
    val merkleOk = (candRoot == clientArchiveRoot and candVal == archivedVal.get(p))
    if (not(merkleOk) and mode != "unverifiedPageAccept") all {
      // Sound protocol rejects corrupted or wrong-root candidate before cache or view entry (G5).
      rejectedBadPages' = rejectedBadPages + 1,
      pendingReq' = pendingReq,
      downloadedPages' = downloadedPages,
      cachePresent' = cachePresent,
      cacheArchivedVal' = cacheArchivedVal,
      cacheVerified' = cacheVerified,
      visibleVal' = visibleVal,
    } else {
      val needEvict = cacheCount(cachePresent) >= MAX_CACHE_PAGES
      val doEvict = needEvict and mode != "unboundedPageCache"
      val rendered =
        if (mode == "staleEditOverlay" and overlayKind.get(p) == OV_EDIT) candVal
        else if (mode == "resurrectTombstone" and overlayKind.get(p) == OV_TOMBSTONE) candVal
        else applyOverlay(candVal, overlayKind.get(p), overlayVal.get(p))
      all {
        (doEvict implies (cachePresent.get(evictP) and evictP != p)),
        pendingReq' = pendingReq.set(p, false),
        downloadedPages' = downloadedPages + 1,
        rejectedBadPages' = rejectedBadPages,
        cachePresent' = PAGES.mapBy(q =>
          if (q == p) true else if (doEvict and q == evictP) false else cachePresent.get(q)
        ),
        cacheArchivedVal' = PAGES.mapBy(q =>
          if (q == p) candVal else if (doEvict and q == evictP) UNLOADED else cacheArchivedVal.get(q)
        ),
        cacheVerified' = PAGES.mapBy(q =>
          if (q == p) merkleOk else if (doEvict and q == evictP) false else cacheVerified.get(q)
        ),
        visibleVal' = PAGES.mapBy(q =>
          if (q == p) rendered else if (doEvict and q == evictP) UNLOADED else visibleVal.get(q)
        ),
      }
    },
    archivedVal' = archivedVal, fullReplayVal' = fullReplayVal,
    coldJoinDone' = coldJoinDone, clientArchiveRoot' = clientArchiveRoot,
    overlayKind' = overlayKind, overlayVal' = overlayVal,
    totalRequests' = totalRequests, downloadedUnrequested' = downloadedUnrequested,
  }

  // Hot-window edit operation targeting archived message `p`.
  // A tombstoned item is never resurrected by a later edit (tombstone dominates).
  action applyEdit(p: int, newVal: int, mode: str): bool = all {
    p.in(PAGES),
    newVal.in(EDIT_VALS),
    val alreadyDeleted = overlayKind.get(p) == OV_TOMBSTONE
    if (alreadyDeleted) {
      if (mode == "resurrectTombstone") all {
        // Mutant: resurrects a tombstoned message on edit!
        overlayKind' = overlayKind.set(p, OV_EDIT),
        overlayVal' = overlayVal.set(p, newVal),
        fullReplayVal' = fullReplayVal,
        visibleVal' = if (cachePresent.get(p)) visibleVal.set(p, newVal) else visibleVal,
      } else all {
        // Sound protocol: tombstone is absorbing, never resurrected.
        overlayKind' = overlayKind,
        overlayVal' = overlayVal,
        fullReplayVal' = fullReplayVal,
        visibleVal' = visibleVal,
      }
    } else all {
      overlayKind' = overlayKind.set(p, OV_EDIT),
      overlayVal' = overlayVal.set(p, newVal),
      fullReplayVal' = fullReplayVal.set(p, newVal),
      visibleVal' = if (cachePresent.get(p)) {
        if (mode == "staleEditOverlay") visibleVal else visibleVal.set(p, newVal)
      } else visibleVal,
    },
    archivedVal' = archivedVal, coldJoinDone' = coldJoinDone,
    clientArchiveRoot' = clientArchiveRoot, pendingReq' = pendingReq,
    totalRequests' = totalRequests, downloadedPages' = downloadedPages,
    downloadedUnrequested' = downloadedUnrequested, rejectedBadPages' = rejectedBadPages,
    cachePresent' = cachePresent, cacheArchivedVal' = cacheArchivedVal, cacheVerified' = cacheVerified,
  }

  // Hot-window tombstone (deletion) targeting archived message `p`.
  action applyTombstone(p: int): bool = all {
    p.in(PAGES),
    overlayKind' = overlayKind.set(p, OV_TOMBSTONE),
    overlayVal' = overlayVal.set(p, TOMBSTONE),
    fullReplayVal' = fullReplayVal.set(p, TOMBSTONE),
    visibleVal' = if (cachePresent.get(p)) visibleVal.set(p, TOMBSTONE) else visibleVal,
    archivedVal' = archivedVal, coldJoinDone' = coldJoinDone,
    clientArchiveRoot' = clientArchiveRoot, pendingReq' = pendingReq,
    totalRequests' = totalRequests, downloadedPages' = downloadedPages,
    downloadedUnrequested' = downloadedUnrequested, rejectedBadPages' = rejectedBadPages,
    cachePresent' = cachePresent, cacheArchivedVal' = cacheArchivedVal, cacheVerified' = cacheVerified,
  }

  action stay = all {
    archivedVal' = archivedVal, fullReplayVal' = fullReplayVal,
    coldJoinDone' = coldJoinDone, clientArchiveRoot' = clientArchiveRoot,
    overlayKind' = overlayKind, overlayVal' = overlayVal,
    pendingReq' = pendingReq, totalRequests' = totalRequests,
    downloadedPages' = downloadedPages, downloadedUnrequested' = downloadedUnrequested,
    rejectedBadPages' = rejectedBadPages,
    cachePresent' = cachePresent, cacheArchivedVal' = cacheArchivedVal,
    cacheVerified' = cacheVerified, visibleVal' = visibleVal,
  }

  action stepWith(mode: str): bool = any {
    coldJoin,
    { nondet p = PAGES.oneOf()
      requestPage(p) },
    { nondet p = PAGES.oneOf()
      nondet evictP = PAGES.oneOf()
      nondet candVal = Set(ORIG_VAL, 9).oneOf()
      nondet candRoot = Set(CERTIFIED_ROOT, WRONG_ROOT).oneOf()
      loadPage(p, evictP, candVal, candRoot, mode) },
    { nondet p = PAGES.oneOf()
      nondet v = EDIT_VALS.oneOf()
      applyEdit(p, v, mode) },
    { nondet p = PAGES.oneOf()
      applyTombstone(p) },
    stay,
  }

  action step = stepWith("sound")
  action stepUnboundedPageCache = stepWith("unboundedPageCache")
  action stepUnverifiedPageAccept = stepWith("unverifiedPageAccept")
  action stepStaleEditOverlay = stepWith("staleEditOverlay")
  action stepResurrectTombstone = stepWith("resurrectTombstone")

  // ---- Safety invariants ----
  // 1. Client page cache cardinality never exceeds MAX_CACHE_PAGES (G1/G21).
  val pageCacheBounded: bool = cacheCount(cachePresent) <= MAX_CACHE_PAGES

  // 2. Every cached/rendered page passed Merkle inclusion verification against certified archiveIndexRoot (G5).
  val everyLoadedPageMerkleVerified: bool =
    PAGES.forall(p => cachePresent.get(p) implies (cacheVerified.get(p) and cacheArchivedVal.get(p) == archivedVal.get(p)))

  // 3. Visible state of every loaded archived message reflects the latest hot-window edit/tombstone
  //    overlay identically to full replay, and never resurrects a tombstoned item.
  val overlayOverridesArchived: bool =
    PAGES.forall(p => cachePresent.get(p) implies all {
      visibleVal.get(p) == fullReplayVal.get(p),
      (overlayKind.get(p) == OV_TOMBSTONE implies visibleVal.get(p) == TOMBSTONE),
    })

  // 4. Cold join fetches O(hot + requestedPages) without downloading unrequested history.
  val coldJoinTransferBounded: bool = all {
    not(downloadedUnrequested),
    downloadedPages <= totalRequests,
    (not(coldJoinDone) implies downloadedPages == 0),
  }

  val safety: bool = all {
    pageCacheBounded,
    everyLoadedPageMerkleVerified,
    overlayOverridesArchived,
    coldJoinTransferBounded,
  }

  // Inductive invariant (Apalache --inductive-invariant, maxSteps: 1): proves `safety` at ALL depths 0..inf.
  val inductiveSafety: bool = all {
    archivedVal == PAGES.mapBy(_ => ORIG_VAL),
    fullReplayVal.in(PAGES.setOfMaps(Set(ORIG_VAL, 2, 3, TOMBSTONE))),
    coldJoinDone.in(Bool),
    clientArchiveRoot.in(Set(0, CERTIFIED_ROOT)),
    overlayKind.in(PAGES.setOfMaps(Set(OV_NONE, OV_EDIT, OV_TOMBSTONE))),
    overlayVal.in(PAGES.setOfMaps(Set(0, 2, 3, TOMBSTONE))),
    pendingReq.in(PAGES.setOfMaps(Bool)),
    totalRequests.in(Int),
    totalRequests >= 0,
    downloadedPages.in(Int),
    downloadedPages >= 0,
    downloadedUnrequested.in(Bool),
    rejectedBadPages.in(Int),
    rejectedBadPages >= 0,
    cachePresent.in(PAGES.setOfMaps(Bool)),
    cacheArchivedVal.in(PAGES.setOfMaps(Set(UNLOADED, ORIG_VAL))),
    cacheVerified.in(PAGES.setOfMaps(Bool)),
    visibleVal.in(PAGES.setOfMaps(Set(UNLOADED, ORIG_VAL, 2, 3, TOMBSTONE))),
    // Structural strengthening for induction:
    (coldJoinDone implies clientArchiveRoot == CERTIFIED_ROOT),
    (not(coldJoinDone) implies all {
      clientArchiveRoot == 0,
      totalRequests == 0,
      downloadedPages == 0,
      PAGES.forall(p => not(pendingReq.get(p)) and not(cachePresent.get(p))),
    }),
    downloadedPages + cacheCount(pendingReq) <= totalRequests,
    PAGES.forall(p => all {
      (overlayKind.get(p) == OV_NONE implies fullReplayVal.get(p) == archivedVal.get(p)),
      (overlayKind.get(p) == OV_EDIT implies (overlayVal.get(p).in(EDIT_VALS) and fullReplayVal.get(p) == overlayVal.get(p))),
      (overlayKind.get(p) == OV_TOMBSTONE implies (overlayVal.get(p) == TOMBSTONE and fullReplayVal.get(p) == TOMBSTONE)),
    }),
    safety,
  }

  // ---- Witnesses (non-vacuity) ----
  val reachedEvictionWithFullCache = cacheCount(cachePresent) == MAX_CACHE_PAGES and downloadedPages >= MAX_CACHE_PAGES + 1
  val reachedRejectedBadPage = rejectedBadPages > 0
  val reachedEditedArchivedPage = PAGES.exists(p => cachePresent.get(p) and overlayKind.get(p) == OV_EDIT and visibleVal.get(p) == overlayVal.get(p))
  val reachedTombstonedArchivedPage = PAGES.exists(p => cachePresent.get(p) and overlayKind.get(p) == OV_TOMBSTONE and visibleVal.get(p) == TOMBSTONE)

  // ---- Deterministic unit runs ----
  run soundDemandPagingEvictionAndOverlayTest =
    init
      .then(applyEdit(0, 2, "sound"))
      .then(applyTombstone(1))
      .then(coldJoin)
      .then(requestPage(0))
      .then(loadPage(0, 0, 9, WRONG_ROOT, "sound")) // corrupted/wrong-root rejected
      .then(loadPage(0, 0, ORIG_VAL, CERTIFIED_ROOT, "sound"))
      .then(requestPage(1))
      .then(loadPage(1, 0, ORIG_VAL, CERTIFIED_ROOT, "sound"))
      .then(requestPage(2))
      .then(loadPage(2, 0, ORIG_VAL, CERTIFIED_ROOT, "sound")) // evicts page 0
      .expect(safety and cacheCount(cachePresent) == 2 and visibleVal.get(1) == TOMBSTONE and rejectedBadPages == 1)

  run unboundedPageCacheTest =
    init
      .then(coldJoin)
      .then(requestPage(0)).then(loadPage(0, 0, ORIG_VAL, CERTIFIED_ROOT, "unboundedPageCache"))
      .then(requestPage(1)).then(loadPage(1, 0, ORIG_VAL, CERTIFIED_ROOT, "unboundedPageCache"))
      .then(requestPage(2)).then(loadPage(2, 0, ORIG_VAL, CERTIFIED_ROOT, "unboundedPageCache"))
      .expect(not(pageCacheBounded))

  run unverifiedPageAcceptTest =
    init
      .then(coldJoin)
      .then(requestPage(0))
      .then(loadPage(0, 0, 9, WRONG_ROOT, "unverifiedPageAccept"))
      .expect(not(everyLoadedPageMerkleVerified))

  run staleEditOverlayTest =
    init
      .then(applyEdit(0, 2, "staleEditOverlay"))
      .then(coldJoin)
      .then(requestPage(0))
      .then(loadPage(0, 0, ORIG_VAL, CERTIFIED_ROOT, "staleEditOverlay"))
      .expect(not(overlayOverridesArchived))

  run resurrectTombstoneTest =
    init
      .then(applyTombstone(0))
      .then(coldJoin)
      .then(requestPage(0))
      .then(loadPage(0, 0, ORIG_VAL, CERTIFIED_ROOT, "resurrectTombstone"))
      .expect(not(overlayOverridesArchived))
}
