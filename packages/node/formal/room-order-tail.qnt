// P3 (docs/realtime-latency/README.md row 184): the room carries its ordered accepted-vertex list across moves and
// takes only the appended tail, instead of re-ordering every accepted vertex of the epoch on every move
// (packages/node/src/v3-room.ts orderTail/stage/commit; packages/node/src/v3-live.ts
// readV3ApplicationProjectionOrderTail).
//
// The plane's projection order is a total order of the epoch's vertices. Within one derivation lineage it only
// grows by insertion (packages/node/formal/projection-order-delta.qnt): old vertices keep their relative order and a
// new vertex lands at its place, which may be before vertices already ordered (a concurrent vertex with a smaller
// hash). So each vertex has a fixed position key inside a lineage: `key` (a permutation of 1..4). A lineage ends
// when the plane derives its order in full (a changed control set, a replaced index): the keys may then be any
// permutation, and the plane names a new lineage.
//
// The room's full ordering is its accepted vertices sorted by key. The room keeps the carried list C (the ordered
// accepted vertices it last committed), the lineage it was validated in, and whether it holds a carry at all.
// A stage of new vertices (one, or a batch of two) does:
//   - drop refused vertices (the projection refused them; they are in the plane order but never accepted);
//   - if it holds a carry of the current lineage and every new accepted vertex keys after C's last vertex, the new
//     list is C followed by the new vertices in key order (work: one per new vertex);
//   - otherwise it rebuilds the full ordering (work: one per accepted vertex).
// An epoch change clears the accepted set and the carry. A reopen (a new session) recovers the accepted set, plus
// any vertices the plane holds that the old session had not committed, under a new plane registration (a new
// lineage); the carry is in memory only, so the new session starts without one.
//
// Modes:
//   fix              - as above.
//   full             - the pre-P3 rule: every stage rebuilds the full ordering. Safe; violates workBounded.
//   tailOnly         - appends the tail even when a new vertex keys before C's last vertex: violates orderEqualsFull.
//   tailUnsorted     - appends a batch in arrival order, not key order: violates orderEqualsFull.
//   ignoreLineage    - uses the carry after the plane re-derived its order (stale ranks): violates orderEqualsFull.
//   keepRefused      - appends a refused vertex to C: violates orderEqualsFull.
//   carryAcrossEpoch - keeps C across an epoch change: violates orderEqualsFull.
//   staleAfterReopen - keeps C across a reopen as if it were current: violates orderEqualsFull.
//
// Invariants:
//   orderEqualsFull - whenever the room holds a carry of the current lineage, C is exactly the accepted vertices in
//                     key order (and the room's per-move answer is C);
//   workBounded     - work never exceeds one per new vertex for a stage the carry can serve, plus one per accepted
//                     vertex for any other stage.
//
// Encoding (for Apalache; the semantics are those of the first version, 2a793c92e): vertex sets are fixed-domain
// boolean maps chosen per vertex (setOfMaps), never sets drawn from a powerset; the accepted count is a counter
// (accN) kept by each action instead of a filtered cardinality; the lineage's inverse key (kinv: position key ->
// vertex) is carried with the key, so the full ordering is one straight-line prefix count over the four key
// positions instead of a rank fold per position; C's last vertex (cLast) is carried instead of read back through
// C. orderEqualsFull compares C with that full ordering: with an injective key, "C's first cLen positions hold
// accepted vertices in strictly increasing key order, the rest are empty, and cLen is the accepted count" holds
// exactly when C equals the accepted vertices sorted by key. The simulator checks the carried values against their
// definitions (exactCarried).
module roomOrderTail {
  pure val IDS = Set(1, 2, 3, 4)
  pure val POS = Set(1, 2, 3, 4)
  pure val ID: int -> int = Map(1 -> 1, 2 -> 2, 3 -> 3, 4 -> 4)
  pure val REV: int -> int = Map(1 -> 4, 2 -> 3, 3 -> 2, 4 -> 1)
  pure val MIX: int -> int = Map(1 -> 2, 2 -> 4, 3 -> 1, 4 -> 3)
  pure val ALT: int -> int = Map(1 -> 3, 2 -> 1, 3 -> 4, 4 -> 2)
  // Some lineage key permutations (vertex -> position key), each with its inverse (position key -> vertex): identity,
  // reverse and two mixed orders (MIX and ALT are each other's inverse).
  pure val KEYS: Set[(int -> int, int -> int)] = Set((ID, ID), (REV, REV), (MIX, ALT), (ALT, MIX))
  pure val NOBODY: int -> bool = IDS.mapBy(_ => false)
  pure val EMPTY: int -> int = POS.mapBy(_ => 0)
  pure def b2i(b: bool): int = if (b) 1 else 0

  var mode: str
  var key: int -> int          // the current lineage's position keys
  var kinv: int -> int         // its inverse: position key -> vertex
  var lineage: int             // the plane's current derivation lineage
  var arrived: int -> bool     // staged at least once this epoch (accepted or refused)
  var refusedV: int -> bool    // vertices the projection refuses (fixed per epoch)
  var acc: int -> bool         // the room's accepted vertices
  var accN: int                // how many vertices are accepted
  var c: int -> int            // the carried list: position -> vertex (0 = empty)
  var cLen: int
  var cLast: int               // C's last vertex (0 = empty)
  var carry: bool              // the room holds a carry
  var carryLineage: int        // the lineage the carry was validated in
  var epoch: int
  var session: int
  var work: int
  var budget: int
  var lastPath: str            // "none", "fast", "full" (witnesses)

  // The full ordering: the accepted vertices in key order. The vertex at key position q is kinv(q); its rank among
  // the accepted vertices is the number of accepted vertices at key positions 1..q.
  pure def sorted(a: int -> bool, ki: int -> int): int -> int = {
    val a1 = a.get(ki.get(1))
    val a2 = a.get(ki.get(2))
    val a3 = a.get(ki.get(3))
    val a4 = a.get(ki.get(4))
    val n1 = b2i(a1)
    val n2 = n1 + b2i(a2)
    val n3 = n2 + b2i(a3)
    val n4 = n3 + b2i(a4)
    POS.mapBy(p =>
      if (a1 and n1 == p) ki.get(1) else if (a2 and n2 == p) ki.get(2) else if (a3 and n3 == p) ki.get(3)
      else if (a4 and n4 == p) ki.get(4) else 0)
  }
  // The last vertex of the full ordering (0 when nothing is accepted).
  pure def sortedLast(a: int -> bool, ki: int -> int): int =
    if (a.get(ki.get(4))) ki.get(4) else if (a.get(ki.get(3))) ki.get(3) else if (a.get(ki.get(2))) ki.get(2)
    else if (a.get(ki.get(1))) ki.get(1) else 0
  pure def countOf(a: int -> bool): int = b2i(a.get(1)) + b2i(a.get(2)) + b2i(a.get(3)) + b2i(a.get(4))
  pure def appendAt(cc: int -> int, at: int, v: int): int -> int = POS.mapBy(p => if (p == at) v else cc.get(p))
  pure def asMap(r: Set[int]): int -> bool = IDS.mapBy(v => r.contains(v))

  action initKeys(m: str, k: int -> int, ki: int -> int, r: int -> bool): bool = all {
    mode' = m, key' = k, kinv' = ki, lineage' = 0, arrived' = NOBODY, refusedV' = r,
    acc' = NOBODY, accN' = 0, c' = EMPTY, cLen' = 0, cLast' = 0, carry' = false, carryLineage' = 0,
    epoch' = 0, session' = 0, work' = 0, budget' = 0, lastPath' = "none",
  }
  action initWith(m: str): bool = {
    nondet kk = KEYS.oneOf()
    nondet r = IDS.setOfMaps(Set(false, true)).oneOf()
    initKeys(m, kk._1, kk._2, r)
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initTailOnly = initWith("tailOnly")
  action initTailUnsorted = initWith("tailUnsorted")
  action initIgnoreLineage = initWith("ignoreLineage")
  action initKeepRefused = initWith("keepRefused")
  action initCarryAcrossEpoch = initWith("carryAcrossEpoch")
  action initStaleAfterReopen = initWith("staleAfterReopen")

  // Stage a batch of new vertices x then y (y == 0 for a single vertex), in arrival order.
  action stageWith(x: int, y: int): bool = {
    val two = y != 0
    // The new accepted vertices of the batch (keepRefused also takes refused ones into C, never into acc).
    val xa = not(refusedV.get(x))
    val ya = two and not(refusedV.get(y))
    val xc = xa or mode == "keepRefused"
    val yc = two and (ya or mode == "keepRefused")
    val acc2 = IDS.mapBy(v => acc.get(v) or (v == x and xa) or (v == y and ya))
    val newN = b2i(xa) + b2i(ya)
    val accN2 = accN + newN
    val lastKey = if (cLen == 0) 0 else key.get(cLast)
    val after = (not(xc) or key.get(x) > lastKey) and (not(yc) or key.get(y) > lastKey)
    val usable = carry and (carryLineage == lineage or mode == "ignoreLineage")
    val fast = mode != "full" and usable and (after or mode == "tailOnly")
    // Fast: the tail in key order (tailUnsorted keeps arrival order).
    val yFirst = xc and yc and key.get(y) < key.get(x) and mode != "tailUnsorted"
    val first = if (yFirst) y else if (xc) x else y
    val second = if (yFirst) x else if (xc and yc) y else 0
    val tailN = b2i(xc) + b2i(yc)
    val c1 = if (tailN >= 1) appendAt(c, cLen + 1, first) else c
    val c2 = if (tailN >= 2) appendAt(c1, cLen + 2, second) else c1
    val eligible = carry and carryLineage == lineage and after
    all {
      IDS.contains(x), not(arrived.get(x)),
      not(two) or (IDS.contains(y) and y != x and not(arrived.get(y))),
      arrived' = IDS.mapBy(v => arrived.get(v) or v == x or v == y),
      acc' = acc2, accN' = accN2,
      if (fast) all {
        c' = c2, cLen' = cLen + tailN, cLast' = if (tailN >= 2) second else if (tailN == 1) first else cLast,
        work' = work + tailN, lastPath' = "fast",
      } else all {
        c' = sorted(acc2, kinv), cLen' = accN2, cLast' = sortedLast(acc2, kinv), work' = work + accN2,
        lastPath' = "full",
      },
      budget' = budget + (if (eligible) newN else accN2),
      carry' = true, carryLineage' = lineage,
      mode' = mode, key' = key, kinv' = kinv, lineage' = lineage, refusedV' = refusedV, epoch' = epoch,
      session' = session,
    }
  }
  action stage = {
    nondet x = IDS.oneOf()
    nondet y = IDS.union(Set(0)).oneOf()
    stageWith(x, y)
  }

  // The plane derives its order in full: a new lineage whose keys may be any permutation.
  action rederiveWith(k: int -> int, ki: int -> int): bool = all {
    lineage < 2,
    key' = k, kinv' = ki, lineage' = lineage + 1,
    mode' = mode, arrived' = arrived, refusedV' = refusedV, acc' = acc, accN' = accN, c' = c, cLen' = cLen,
    cLast' = cLast, carry' = carry, carryLineage' = carryLineage, epoch' = epoch, session' = session, work' = work,
    budget' = budget, lastPath' = "none",
  }
  action rederive = { nondet kk = KEYS.oneOf() rederiveWith(kk._1, kk._2) }

  // An epoch change: a new plane registration (new lineage), no accepted vertices, the carry cleared.
  action newEpochWith(k: int -> int, ki: int -> int, r: int -> bool): bool = all {
    epoch < 1,
    key' = k, kinv' = ki, lineage' = lineage + 1, arrived' = NOBODY, refusedV' = r, acc' = NOBODY, accN' = 0,
    epoch' = epoch + 1,
    if (mode == "carryAcrossEpoch")
      all { c' = c, cLen' = cLen, cLast' = cLast, carry' = carry, carryLineage' = lineage + 1 }
    else all { c' = EMPTY, cLen' = 0, cLast' = 0, carry' = false, carryLineage' = carryLineage },
    mode' = mode, session' = session, work' = work, budget' = budget, lastPath' = "none",
  }
  action newEpoch = {
    nondet kk = KEYS.oneOf()
    nondet r = IDS.setOfMaps(Set(false, true)).oneOf()
    newEpochWith(kk._1, kk._2, r)
  }

  // A reopen: the accepted set is recovered, plus the plane's uncommitted vertices `pending` (those not refused),
  // under a new registration. The new session holds no carry; staleAfterReopen keeps the old one as current.
  action reopenWith(pending: int -> bool): bool = all {
    session < 1,
    IDS.forall(v => not(pending.get(v) and arrived.get(v))),
    // A pending vertex has not arrived, so it is not accepted yet: the count grows by the pending ones not refused.
    val gained = IDS.mapBy(v => pending.get(v) and not(refusedV.get(v)))
    all {
      acc' = IDS.mapBy(v => acc.get(v) or gained.get(v)), accN' = accN + countOf(gained),
      arrived' = IDS.mapBy(v => arrived.get(v) or pending.get(v)),
      lineage' = lineage + 1, session' = session + 1,
      if (mode == "staleAfterReopen")
        all { c' = c, cLen' = cLen, cLast' = cLast, carry' = carry, carryLineage' = lineage + 1 }
      else all { c' = EMPTY, cLen' = 0, cLast' = 0, carry' = false, carryLineage' = carryLineage },
    },
    mode' = mode, key' = key, kinv' = kinv, refusedV' = refusedV, epoch' = epoch, work' = work, budget' = budget,
    lastPath' = "none",
  }
  action reopen = { nondet p = IDS.setOfMaps(Set(false, true)).oneOf() reopenWith(p) }

  action stutter = all {
    mode' = mode, key' = key, kinv' = kinv, lineage' = lineage, arrived' = arrived, refusedV' = refusedV, acc' = acc,
    accN' = accN, c' = c, cLen' = cLen, cLast' = cLast, carry' = carry, carryLineage' = carryLineage, epoch' = epoch,
    session' = session, work' = work, budget' = budget, lastPath' = lastPath,
  }
  action step = any { stage, rederive, newEpoch, reopen, stutter }

  val orderEqualsFull = (carry and carryLineage == lineage) implies (cLen == accN and c == sorted(acc, kinv))
  val workBounded = work <= budget
  val safety = orderEqualsFull and workBounded

  // The carried values equal their definitions (simulator check of the encoding): kinv inverts key, accN counts acc,
  // cLast is C's last filled position.
  val exactCarried = all {
    IDS.forall(v => kinv.get(key.get(v)) == v),
    accN == countOf(acc),
    if (cLen == 0) cLast == 0 else cLast == c.get(cLen),
  }

  // Witnesses (each must be reachable in fix mode).
  val fastAppended = lastPath == "fast" and cLen >= 2
  val lateRebuilt = lastPath == "full" and cLen >= 2 and carry
  val refusedSkipped = IDS.exists(v => arrived.get(v) and refusedV.get(v)) and cLen >= 1
  val epochChanged = epoch == 1 and cLen >= 1
  val reopened = session == 1 and cLen >= 1 and carry
  val rederived = lineage >= 1 and epoch == 0 and session == 0 and cLen >= 1 and carry

  // In-order moves are one unit of work each after the first stage seeds the carry.
  run fixInOrderTest = initKeys("fix", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(stageWith(3, 0)).expect(orderEqualsFull and work == 3 and lastPath == "fast" and exactCarried)
  // 3 keys before 2 under MIX? MIX: 1->2, 2->4, 3->1: 3 arrives after 2 but keys first: a full rebuild.
  run fixLateRebuildsTest = initKeys("fix", MIX, ALT, asMap(Set())).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(stageWith(3, 0))
    .expect(orderEqualsFull and lastPath == "full" and c.get(1) == 3 and workBounded and exactCarried)
  run fixBatchSortedTest = initKeys("fix", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(stageWith(3, 2))
    .expect(orderEqualsFull and lastPath == "fast" and c.get(2) == 2 and c.get(3) == 3 and exactCarried)
  run fixRefusedSkippedTest = initKeys("fix", ID, ID, asMap(Set(2))).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(stageWith(3, 0)).expect(orderEqualsFull and cLen == 2 and lastPath == "fast" and exactCarried)
  run fixEpochTest = initKeys("fix", ID, ID, asMap(Set())).then(stageWith(1, 0))
    .then(newEpochWith(MIX, ALT, asMap(Set()))).then(stageWith(2, 0))
    .expect(orderEqualsFull and cLen == 1 and lastPath == "full" and exactCarried)
  run fixReopenTest = initKeys("fix", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(reopenWith(asMap(Set(2))))
    .then(stageWith(3, 0)).expect(orderEqualsFull and cLen == 3 and lastPath == "full" and exactCarried)
  run fixRederiveTest = initKeys("fix", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(rederiveWith(ALT, MIX)).then(stageWith(3, 0))
    .expect(orderEqualsFull and lastPath == "full" and c.get(1) == 2 and exactCarried)
  run fullWorkTest = initKeys("full", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(stageWith(3, 0)).expect(orderEqualsFull and not(workBounded))
  run tailOnlyTest = initKeys("tailOnly", MIX, ALT, asMap(Set())).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(stageWith(3, 0)).expect(not(orderEqualsFull))
  run tailUnsortedTest = initKeys("tailUnsorted", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(stageWith(3, 2))
    .expect(not(orderEqualsFull))
  // ALT re-derives 2 before 1; 3 keys after 2, so a stale carry appends it to the wrong-order [1, 2].
  run ignoreLineageTest = initKeys("ignoreLineage", ID, ID, asMap(Set())).then(stageWith(1, 0)).then(stageWith(2, 0))
    .then(rederiveWith(ALT, MIX)).then(stageWith(3, 0)).expect(not(orderEqualsFull))
  run keepRefusedTest = initKeys("keepRefused", ID, ID, asMap(Set(2))).then(stageWith(1, 0)).then(stageWith(2, 0))
    .expect(not(orderEqualsFull))
  run carryAcrossEpochTest = initKeys("carryAcrossEpoch", ID, ID, asMap(Set())).then(stageWith(1, 0))
    .then(newEpochWith(ID, ID, asMap(Set()))).expect(not(orderEqualsFull))
  run staleAfterReopenTest = initKeys("staleAfterReopen", ID, ID, asMap(Set())).then(stageWith(1, 0))
    .then(reopenWith(asMap(Set(2)))).expect(not(orderEqualsFull))
}
