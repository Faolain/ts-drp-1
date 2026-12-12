// The creator's successor material sessions after a member's pull completes (decision row 150;
// fix/gate-bounds-manifest-after-adoption). Sibling of member-successor-install.qnt (the member's
// side of the install).
//
// Facts the model takes from the code (packages/node/src/internal/creator-successor-transport.ts,
// createCreatorSuccessorMaterialServer; packages/node/src/snapshot-transfer.ts, the snapshot owner):
//   - A member's authenticated material request opens (or reopens) its serving session; the session
//     is what authorizes that member's manifest and chunk requests (authorization.authorForPeer).
//     A manifest or chunk request from a member with no session is refused.
//   - At most CAP sessions exist at once (SNAPSHOT_PULL_MAX_GLOBAL_SESSIONS = 4). A new requester
//     meeting a full table may take the place of an evictable session; otherwise it is refused and
//     retries by itself. An active session is never evicted.
//   - A session ends by its pull deadline (SNAPSHOT_PULL_TOTAL_MS) or the member's disconnect
//     (`expire` here); the member then needs a new material request, and it knows it.
//   - The snapshot owner reports a chunk as served once it has written it and closed the stream
//     (onServed). Served is not received: the stream can still fail on the member's side, and the
//     member then asks for that chunk again, or a peer asks for the manifest again. Neither side
//     tells the other its pull is complete.
//
// FIXED ("keep"): a session whose every chunk has been served is complete. It keeps authorizing
// its member until its deadline or disconnect, but holds no place against a new requester: a full
// table evicts a complete session first, else one idle for CREATOR_MATERIAL_SESSION_IDLE_MS.
// Broken controls:
//   "endOnComplete" the code before (3a6b0c75): serving the last chunk deletes the session, so the
//                   admitted member's next manifest or chunk request is refused although nothing
//                   took its place (tests/track-x-successor-serving-gate-bounds.test.ts case 1:
//                   "served after the adoption" is refused).
//   "holdComplete"  a complete session is kept but evictable only once idle (the code before
//                   3a6b0c75 held it until disconnect): a requester meeting a table of complete,
//                   recently active sessions is refused although none of them still needs its place.
module creatorMaterialSessionCompletion {
  pure val MEMBERS = Set("m1", "m2", "m3")
  pure val CAP = 2
  pure val CHUNKS = Set(0, 1)

  type Session = { live: bool, served: Set[int], idle: bool }

  var mode: str                    // keep | endOnComplete | holdComplete
  var sessions: str -> Session     // the server's table (a member has a session when `live`)
  var admitted: Set[str]           // members that hold a material response whose session they have not lost
  var evicted: Set[str]            // members whose session another requester took (they learn by a refusal)
  var refusedAdmitted: bool        // an admitted member's manifest or chunk request was refused
  var blockedByDone: bool          // a material request was refused while a complete session held a place
  var servedComplete: bool         // a manifest or chunk request was served on a complete session (witness)
  var last: str

  pure val NONE: Session = { live: false, served: Set(), idle: false }
  def holders: Set[str] = MEMBERS.filter(k => sessions.get(k).live)
  def has(m: str): bool = sessions.get(m).live
  def complete(s: Session): bool = s.live and CHUNKS.subseteq(s.served)
  def evictable(k: str): bool =
    if (mode == "keep") complete(sessions.get(k)) or sessions.get(k).idle else sessions.get(k).idle

  action initWith(m: str): bool = all {
    mode' = m, sessions' = MEMBERS.mapBy(_ => NONE), admitted' = Set(), evicted' = Set(),
    refusedAdmitted' = false, blockedByDone' = false, servedComplete' = false, last' = "init",
  }
  action init = initWith("keep")
  action initPreFix = initWith("endOnComplete")
  action initHoldComplete = initWith("holdComplete")

  // A member's authenticated material request (after the adoption; row 61's hold is not modelled).
  action materialRequest(m: str): bool = all {
    mode' = mode, refusedAdmitted' = refusedAdmitted, servedComplete' = servedComplete,
    val fresh = { live: true, served: Set(), idle: false }
    if (has(m) or holders.size() < CAP) all {
      sessions' = sessions.set(m, fresh), admitted' = admitted.union(Set(m)), evicted' = evicted.exclude(Set(m)),
      blockedByDone' = blockedByDone, last' = "admit",
    } else {
      val candidates = holders.filter(k => evictable(k))
      // Complete sessions go first (FIXED); the choice among equals is the server's (least recently active).
      val done = candidates.filter(k => complete(sessions.get(k)))
      val pool = if (mode == "keep" and done.size() > 0) done else candidates
      if (pool.size() > 0) {
        nondet victim = pool.oneOf()
        all {
          sessions' = sessions.set(victim, NONE).set(m, fresh),
          admitted' = admitted.exclude(Set(victim)).union(Set(m)),
          evicted' = evicted.union(Set(victim)).exclude(Set(m)),
          blockedByDone' = blockedByDone, last' = "admit-evict",
        }
      } else all {
        sessions' = sessions, admitted' = admitted, evicted' = evicted,
        blockedByDone' = (blockedByDone or holders.exists(k => complete(sessions.get(k)))),
        last' = "material-refused",
      }
    }
  }
  // A manifest request (or a chunk request that serves nothing new): served on a session, else refused.
  action manifestRequest(m: str): bool = all {
    if (has(m)) all {
      sessions' = sessions.setBy(m, s => { ...s, idle: false }), refusedAdmitted' = refusedAdmitted, last' = "manifest-served",
      servedComplete' = (servedComplete or complete(sessions.get(m))),
    } else all {
      sessions' = sessions, refusedAdmitted' = (refusedAdmitted or admitted.contains(m)), last' = "manifest-refused",
      servedComplete' = servedComplete,
    },
    admitted' = admitted, evicted' = evicted, blockedByDone' = blockedByDone, mode' = mode,
  }
  // A chunk request: served on a session (the owner then reports it, onServed), else refused. A
  // member may ask for a chunk again after its stream failed on its side.
  action chunkRequest(m: str, c: int): bool = all {
    if (has(m)) {
      val after = { live: true, served: sessions.get(m).served.union(Set(c)), idle: false }
      all {
        sessions' = if (mode == "endOnComplete" and complete(after)) sessions.set(m, NONE) else sessions.set(m, after),
        refusedAdmitted' = refusedAdmitted, last' = "chunk-served",
        servedComplete' = (servedComplete or complete(sessions.get(m))),
      }
    } else all {
      sessions' = sessions, refusedAdmitted' = (refusedAdmitted or admitted.contains(m)), last' = "chunk-refused",
      servedComplete' = servedComplete,
    },
    admitted' = admitted, evicted' = evicted, blockedByDone' = blockedByDone, mode' = mode,
  }
  // CREATOR_MATERIAL_SESSION_IDLE_MS passes with no request from the member.
  action idle(m: str): bool = all {
    has(m), not(sessions.get(m).idle),
    sessions' = sessions.setBy(m, s => { ...s, idle: true }), last' = "idle", servedComplete' = servedComplete,
    admitted' = admitted, evicted' = evicted, refusedAdmitted' = refusedAdmitted, blockedByDone' = blockedByDone, mode' = mode,
  }
  // The pull deadline passes or the member disconnects: both sides know the session is gone.
  action expire(m: str): bool = all {
    has(m) or admitted.contains(m),
    sessions' = sessions.set(m, NONE), admitted' = admitted.exclude(Set(m)), evicted' = evicted.exclude(Set(m)),
    last' = "expire", servedComplete' = servedComplete, refusedAdmitted' = refusedAdmitted, blockedByDone' = blockedByDone, mode' = mode,
  }
  // The evicted member's refusal tells it its session is gone (it asks for material again).
  action learnEvicted(m: str): bool = all {
    evicted.contains(m), evicted' = evicted.exclude(Set(m)), last' = "learn-evicted", servedComplete' = servedComplete,
    sessions' = sessions, admitted' = admitted, refusedAdmitted' = refusedAdmitted, blockedByDone' = blockedByDone, mode' = mode,
  }

  action step = {
    nondet m = MEMBERS.oneOf()
    nondet c = CHUNKS.oneOf()
    any { materialRequest(m), manifestRequest(m), chunkRequest(m, c), idle(m), expire(m), learnEvicted(m) }
  }

  // Safety 1: a member that holds a material response, whose session neither expired nor was taken
  // by another requester, is served every manifest and chunk request (a completed pull included).
  val admittedServed = not(refusedAdmitted)
  // Safety 2: a completed pull never keeps a new requester out.
  val completeNeverBlocks = not(blockedByDone)
  // Bookkeeping: the table never exceeds the ceiling, and every admitted member holds a session.
  val bounded = holders.size() <= CAP
  val admittedHeld = mode != "keep" or admitted.forall(m => has(m))
  val safety = admittedServed and completeNeverBlocks and bounded and admittedHeld
  // Hold witnesses (non-vacuity): a completed session serves its member again; a requester meeting
  // a full table takes a place.
  val witnessServedComplete = servedComplete
  val witnessEvict = last == "admit-evict"

  // Witnesses.
  // FIXED: m1 pulls both chunks, then asks for the manifest and chunk 1 again: both served.
  run keepServesAfterCompleteTest = init
    .then(materialRequest("m1")).then(chunkRequest("m1", 0)).then(chunkRequest("m1", 1))
    .then(all { assert(complete(sessions.get("m1"))), manifestRequest("m1") })
    .then(all { assert(last == "manifest-served"), chunkRequest("m1", 1) })
    .then(all { assert(last == "chunk-served" and safety), idle("m1") })
  // FIXED: m1 and m2 complete (and stay active); m3 takes a complete session's place at once.
  run keepEvictsCompleteFirstTest = init
    .then(materialRequest("m1")).then(chunkRequest("m1", 0)).then(chunkRequest("m1", 1))
    .then(materialRequest("m2")).then(chunkRequest("m2", 0))
    .then(materialRequest("m3"))
    .then(all { assert(last == "admit-evict" and evicted == Set("m1") and holders == Set("m2", "m3") and safety), learnEvicted("m1") })
  // The code before: the last chunk ends m1's session, and its manifest request is refused.
  run preFixRefusesAfterCompleteTest = initPreFix
    .then(materialRequest("m1")).then(chunkRequest("m1", 0)).then(chunkRequest("m1", 1))
    .then(all { assert(not(has("m1")) and admitted.contains("m1")), manifestRequest("m1") })
    .then(all { assert(last == "manifest-refused" and not(admittedServed)), idle("m1").fail() })
  // holdComplete: two complete, active sessions keep m3 out.
  run holdCompleteBlocksTest = initHoldComplete
    .then(materialRequest("m1")).then(chunkRequest("m1", 0)).then(chunkRequest("m1", 1))
    .then(materialRequest("m2")).then(chunkRequest("m2", 0)).then(chunkRequest("m2", 1))
    .then(materialRequest("m3"))
    .then(all { assert(last == "material-refused" and not(completeNeverBlocks)), idle("m1") })
}
