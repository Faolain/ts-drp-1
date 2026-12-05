// P track (row 183 amendment, admission): the Chat shares native admission policy
// (examples/chat/src/v3-chat-shares.ts createShippingChatSharesAdmissionPolicy) checks every reservation's joined
// window (committed work plus the reservation) by delta instead of re-capturing it. Before this, each `reserve`
// recomputed every window charge with a canonical encode per message and then captured the whole joined state again
// (encode, decode, re-capture): work in proportion to the window on every reservation, four reservations per move.
//
// The policy keeps an admission account for its committed window: the window's total and per-author charges, updated
// by each committed reservation's delta, and each message's size from the capture memo keyed by the frozen message
// node (a proved node keeps its measured size; a node is immutable, so its size cannot go stale). A reservation's
// joined window is the account plus the reservation's own steps: its new message is measured and checked (the only
// new row), and reclaim subtracts the memo sizes of the messages it evicts. The commit re-derives the reservation's
// steps against the account as it then stands (another reservation may have committed in between), inside the held
// admission transaction; it never installs the joined account computed at reserve time.
//
// Model: window slots 1..5 (oldest first) of author, identity, canonical size and the memo's size for the slot's node
// (ms); two authors; reclaim evicts the oldest message while the total exceeds the budget (the reclaim rule's charge
// details are chatSharesV6Charges' law; here eviction order is what matters). Two reservation slots can be pending at
// once. The full path recomputes the joined window's total and charges from the true sizes.
//
// Modes (mutants):
//   fix            - as above.
//   full           - the pre-change policy: re-captures every row of the joined window (violates workBounded).
//   staleMemo      - the size memo is keyed by message identity instead of node: a message evicted and later re-sent
//                    under the same identity with another size keeps the old size (violates joinedEqualsFull).
//   skippedRecheck - the commit installs the joined account computed at reserve time instead of re-deriving it against
//                    the account as it stands at commit (violates accountEqualsFull once another reservation committed
//                    in between).
//   keepsDeparted  - an author whose last message leaves keeps its (zero) entry in the account's author map, so the map
//                    grows with every author the room ever saw (violates authorsBounded).
//
// Invariants (carried monitors, set at the step):
//   joinedEqualsFull  - every reservation's joined total and charges equal their full recomputation;
//   accountEqualsFull - the committed account equals the full recomputation of the committed window;
//   workBounded       - a reservation checks only its own new row;
//   authorsBounded    - the account's author map (k1, k2: whether each author has an entry) holds exactly the authors
//                       with a message in the window, in every joined and committed account.
module chatSharesAdmissionDelta {
  pure val POS = Set(1, 2, 3, 4, 5)
  pure val AUTHORS = Set(1, 2)
  pure val IDS = Set(1, 2)
  pure val SIZES = Set(1, 2)
  pure val SLOTS = Set(1, 2)
  pure val KEYS = Set(11, 12, 21, 22)
  pure val BUDGET = 4
  pure val EMPTY: int -> int = POS.mapBy(_ => 0)

  pure def slotSz(sz: int -> int, n: int, i: int): int = if (i <= n) sz.get(i) else 0
  pure def sumOf(sz: int -> int, n: int): int =
    slotSz(sz, n, 1) + slotSz(sz, n, 2) + slotSz(sz, n, 3) + slotSz(sz, n, 4) + slotSz(sz, n, 5)
  pure def slotOf(au: int -> int, sz: int -> int, n: int, i: int, a: int): int = if (i <= n and au.get(i) == a) sz.get(i) else 0
  pure def chargeOf(au: int -> int, sz: int -> int, n: int, a: int): int =
    slotOf(au, sz, n, 1, a) + slotOf(au, sz, n, 2, a) + slotOf(au, sz, n, 3, a) + slotOf(au, sz, n, 4, a)
    + slotOf(au, sz, n, 5, a)
  pure def removeFirst(w: int -> int, n: int): int -> int = POS.mapBy(i => if (i < n) w.get(i + 1) else 0)
  pure def moveLast(w: int -> int, n: int, k: int, v: int): int -> int =
    POS.mapBy(i => if (i < k) w.get(i) else if (i < n) w.get(i + 1) else if (i == n) v else 0)
  pure def sameAt(au: int -> int, id: int -> int, n: int, a: int, d: int, i: int): bool = i <= n and au.get(i) == a and id.get(i) == d
  pure def findId(au: int -> int, id: int -> int, n: int, a: int, d: int): int =
    if (sameAt(au, id, n, a, d, 1)) 1 else if (sameAt(au, id, n, a, d, 2)) 2 else if (sameAt(au, id, n, a, d, 3)) 3
    else if (sameAt(au, id, n, a, d, 4)) 4 else if (sameAt(au, id, n, a, d, 5)) 5 else 0
  pure def keyOf(a: int, d: int): int = a * 10 + d

  // A joined window: true sizes (sz), the memo's sizes (ms), the delta path's account (t, h1, h2) and the full path's
  // total (tf); bad records a reclaim decision on which the two paths differ.
  type J = {
    au: int -> int, id: int -> int, sz: int -> int, ms: int -> int, n: int, t: int, h1: int, h2: int, k1: bool, k2: bool,
    tf: int, bad: bool
  }
  // keep: an author's entry stays when its charge reaches zero (keepsDeparted).
  pure def evict(j: J, keep: bool): J = {
    val over = j.t > BUDGET
    val bad = j.bad or over != (j.tf > BUDGET)
    if (not(over)) { ...j, bad: bad }
    else {
      val a = j.au.get(1)
      val m = j.ms.get(1)
      {
        au: removeFirst(j.au, j.n), id: removeFirst(j.id, j.n), sz: removeFirst(j.sz, j.n), ms: removeFirst(j.ms, j.n),
        n: j.n - 1, t: j.t - m, h1: if (a == 1) j.h1 - m else j.h1, h2: if (a == 2) j.h2 - m else j.h2,
        k1: if (a == 1) keep or j.h1 - m != 0 else j.k1, k2: if (a == 2) keep or j.h2 - m != 0 else j.k2,
        tf: j.tf - j.sz.get(1), bad: bad,
      }
    }
  }
  pure def exactJ(j: J): bool =
    not(j.bad) and j.t == j.tf and j.tf == sumOf(j.sz, j.n) and j.h1 == chargeOf(j.au, j.sz, j.n, 1)
    and j.h2 == chargeOf(j.au, j.sz, j.n, 2)
  pure def authorsJ(j: J): bool =
    j.k1 == (chargeOf(j.au, j.sz, j.n, 1) > 0) and j.k2 == (chargeOf(j.au, j.sz, j.n, 2) > 0)

  var mode: str
  // The committed window and its account.
  var cau: int -> int
  var cid: int -> int
  var csz: int -> int
  var cms: int -> int
  var cn: int
  var ct: int
  var c1: int
  var c2: int
  var ck1: bool
  var ck2: bool
  var byId: int -> int      // staleMemo's memo, keyed by identity
  // Pending reservations: their message and the joined account computed at reserve time.
  var pOn: int -> bool
  var pAu: int -> int
  var pId: int -> int
  var pSz: int -> int
  var pT: int -> int
  var p1: int -> int
  var p2: int -> int
  var lastOp: int           // 1 reserved, 2 refused, 3 committed, 4 released
  var lastEvicted: bool
  var joinBad: bool
  var accBad: bool
  var workBad: bool
  var authBad: bool
  var anyBad: bool          // the four monitors' disjunction: safety is one invariant (one Apalache check per state)

  action initWith(m: str): bool = all {
    mode' = m, cau' = EMPTY, cid' = EMPTY, csz' = EMPTY, cms' = EMPTY, cn' = 0, ct' = 0, c1' = 0, c2' = 0,
    ck1' = false, ck2' = false, byId' = KEYS.mapBy(_ => -1), pOn' = SLOTS.mapBy(_ => false), pAu' = SLOTS.mapBy(_ => 0), pId' = SLOTS.mapBy(_ => 0),
    pSz' = SLOTS.mapBy(_ => 0), pT' = SLOTS.mapBy(_ => 0), p1' = SLOTS.mapBy(_ => 0), p2' = SLOTS.mapBy(_ => 0),
    lastOp' = 0, lastEvicted' = false, joinBad' = false, accBad' = false, workBad' = false, authBad' = false,
    anyBad' = false,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initStaleMemo = initWith("staleMemo")
  action initSkippedRecheck = initWith("skippedRecheck")
  action initKeepsDeparted = initWith("keepsDeparted")

  // The joined window of the committed state plus message (a, d, z), before reclaim. The new row is measured; under
  // staleMemo an identity the memo remembers is taken as proved with the remembered size.
  pure def joinedOf(md: str, ids: int -> int, au: int -> int, id: int -> int, sz: int -> int, ms: int -> int, n: int,
                    t: int, h1: int, h2: int, k1: bool, k2: bool, a: int, d: int, z: int): J = {
    val e = findId(au, id, n, a, d)
    // The memo key (a commit evaluates this for every slot before its pOn guard; an empty slot has a = d = 0, which
    // is no key: it reads a real key and is never used).
    val mk = if (a > 0 and d > 0) keyOf(a, d) else 11
    val used = if (md == "staleMemo" and a > 0 and d > 0 and ids.get(mk) >= 0) ids.get(mk) else z
    val k = if (e > 0) e else 1
    // The next slot (a stale memo can keep the window over its true budget; the caller then refuses at 5 held).
    val at = if (n < 5) n + 1 else 5
    if (e > 0)
      { au: moveLast(au, n, k, a), id: moveLast(id, n, k, d), sz: moveLast(sz, n, k, z), ms: moveLast(ms, n, k, ms.get(k)),
        n: n, t: t, h1: h1, h2: h2, k1: k1, k2: k2, tf: sumOf(sz, n), bad: false }
    else
      { au: au.set(at, a), id: id.set(at, d), sz: sz.set(at, z), ms: ms.set(at, used), n: n + 1,
        t: t + used, h1: if (a == 1) h1 + used else h1, h2: if (a == 2) h2 + used else h2, k1: k1 or a == 1,
        k2: k2 or a == 2, tf: sumOf(sz, n) + z, bad: false }
  }
  pure def conflictOf(au: int -> int, id: int -> int, sz: int -> int, n: int, a: int, d: int, z: int): bool = {
    val e = findId(au, id, n, a, d)
    e > 0 and sz.get(if (e > 0) e else 1) != z
  }

  action reserve(p: int, a: int, d: int, z: int): bool = {
    val pendingConflict = SLOTS.exists(q => pOn.get(q) and pAu.get(q) == a and pId.get(q) == d and pSz.get(q) != z)
    val refuse = conflictOf(cau, cid, csz, cn, a, d, z) or pendingConflict
    val keep = mode == "keepsDeparted"
    nondet j0 = Set(joinedOf(mode, byId, cau, cid, csz, cms, cn, ct, c1, c2, ck1, ck2, a, d, z)).oneOf()
    nondet j1 = Set(evict(j0, keep)).oneOf()
    nondet j2 = Set(evict(j1, keep)).oneOf()
    val checks = 1 + (if (mode == "full") cn else 0)
    all {
      not(pOn.get(p)), cn < 5,
      pOn' = if (refuse) pOn else pOn.set(p, true),
      pAu' = pAu.set(p, a), pId' = pId.set(p, d), pSz' = pSz.set(p, z),
      pT' = pT.set(p, j2.t), p1' = p1.set(p, j2.h1), p2' = p2.set(p, j2.h2),
      lastOp' = if (refuse) 2 else 1, lastEvicted' = false,
      joinBad' = (joinBad or (not(refuse) and not(exactJ(j2)))),
      workBad' = (workBad or (not(refuse) and checks > 1)),
      authBad' = (authBad or (not(refuse) and not(authorsJ(j2)))),
      anyBad' = (anyBad or (not(refuse) and (not(exactJ(j2)) or checks > 1 or not(authorsJ(j2))))),
      mode' = mode, cau' = cau, cid' = cid, csz' = csz, cms' = cms, cn' = cn, ct' = ct, c1' = c1, c2' = c2, ck1' = ck1,
      ck2' = ck2, byId' = byId, accBad' = accBad,
    }
  }

  // The commit re-derives the reservation's steps against the committed account as it stands now.
  action commit(p: int): bool = {
    val a = pAu.get(p)
    val d = pId.get(p)
    val z = pSz.get(p)
    val keep = mode == "keepsDeparted"
    nondet j0 = Set(joinedOf(mode, byId, cau, cid, csz, cms, cn, ct, c1, c2, ck1, ck2, a, d, z)).oneOf()
    nondet j1 = Set(evict(j0, keep)).oneOf()
    nondet j2 = Set(evict(j1, keep)).oneOf()
    val stale = mode == "skippedRecheck"
    val nt = if (stale) pT.get(p) else j2.t
    val n1 = if (stale) p1.get(p) else j2.h1
    val n2 = if (stale) p2.get(p) else j2.h2
    val exactAcc = nt == sumOf(j2.sz, j2.n) and n1 == chargeOf(j2.au, j2.sz, j2.n, 1) and n2 == chargeOf(j2.au, j2.sz, j2.n, 2)
    all {
      pOn.get(p), cn < 5,
      cau' = j2.au, cid' = j2.id, csz' = j2.sz, cms' = j2.ms, cn' = j2.n, ct' = nt, c1' = n1, c2' = n2, ck1' = j2.k1,
      ck2' = j2.k2,
      // The memo remembers every committed row's size: by node (the slot's ms), or by identity under staleMemo.
      byId' = KEYS.mapBy(k =>
        if (1 <= j2.n and keyOf(j2.au.get(1), j2.id.get(1)) == k) j2.ms.get(1)
        else if (2 <= j2.n and keyOf(j2.au.get(2), j2.id.get(2)) == k) j2.ms.get(2)
        else if (3 <= j2.n and keyOf(j2.au.get(3), j2.id.get(3)) == k) j2.ms.get(3)
        else if (4 <= j2.n and keyOf(j2.au.get(4), j2.id.get(4)) == k) j2.ms.get(4)
        else if (5 <= j2.n and keyOf(j2.au.get(5), j2.id.get(5)) == k) j2.ms.get(5) else byId.get(k)),
      pOn' = pOn.set(p, false),
      lastOp' = 3, lastEvicted' = j2.n <= cn,
      accBad' = (accBad or not(exactAcc)),
      authBad' = (authBad or not(authorsJ(j2))),
      anyBad' = (anyBad or not(exactAcc) or not(authorsJ(j2))),
      mode' = mode, pAu' = pAu, pId' = pId, pSz' = pSz, pT' = pT, p1' = p1, p2' = p2, joinBad' = joinBad, workBad' = workBad,
    }
  }

  action release(p: int): bool = all {
    pOn.get(p),
    pOn' = pOn.set(p, false), lastOp' = 4, lastEvicted' = false,
    mode' = mode, cau' = cau, cid' = cid, csz' = csz, cms' = cms, cn' = cn, ct' = ct, c1' = c1, c2' = c2, ck1' = ck1,
    ck2' = ck2, byId' = byId, pAu' = pAu, pId' = pId, pSz' = pSz, pT' = pT, p1' = p1, p2' = p2, joinBad' = joinBad,
    accBad' = accBad, workBad' = workBad, authBad' = authBad, anyBad' = anyBad,
  }

  action step = any {
    { nondet p = SLOTS.oneOf() nondet a = AUTHORS.oneOf() nondet d = IDS.oneOf() nondet z = SIZES.oneOf() reserve(p, a, d, z) },
    { nondet p = SLOTS.oneOf() commit(p) },
    { nondet p = SLOTS.oneOf() release(p) },
  }

  val joinedEqualsFull = not(joinBad)
  val accountEqualsFull = not(accBad)
  val workBounded = not(workBad)
  val authorsBounded = not(authBad)
  val safety = not(anyBad)

  // Witnesses.
  val bothPending = pOn.get(1) and pOn.get(2)
  val committedEvicting = lastOp == 3 and lastEvicted
  val refusedConflict = lastOp == 2

  run fixReserveCommitTest = init.then(reserve(1, 1, 1, 1)).then(commit(1)).expect(safety and cn == 1 and ct == 1)
  run fixConcurrentTest = init
    .then(reserve(1, 1, 1, 2)).then(reserve(2, 2, 1, 2)).then(commit(2)).then(commit(1))
    .expect(safety and cn == 2 and ct == 4 and c1 == 2 and c2 == 2)
  run fixEvictTest = init
    .then(reserve(1, 1, 1, 2)).then(commit(1)).then(reserve(1, 2, 1, 2)).then(commit(1))
    .then(reserve(1, 1, 2, 1)).then(commit(1))
    .expect(safety and cn == 2 and ct == 3 and cau.get(1) == 2 and ck1 and ck2)
  run fixRetryTest = init
    .then(reserve(1, 1, 1, 1)).then(commit(1)).then(reserve(1, 2, 1, 1)).then(commit(1))
    .then(reserve(1, 1, 1, 1)).then(commit(1))
    .expect(safety and cau.get(2) == 1 and ct == 2)
  run fixConflictTest = init
    .then(reserve(1, 1, 1, 1)).then(commit(1)).then(reserve(1, 1, 1, 2))
    .expect(safety and not(pOn.get(1)) and lastOp == 2)
  run fullTest = initFull
    .then(reserve(1, 1, 1, 1)).then(commit(1)).then(reserve(1, 2, 1, 1))
    .expect(not(workBounded))
  run staleMemoTest = initStaleMemo
    .then(reserve(1, 1, 1, 1)).then(commit(1)).then(reserve(1, 1, 2, 2)).then(commit(1))
    .then(reserve(1, 2, 1, 2)).then(commit(1)).then(reserve(1, 1, 1, 2))
    .expect(not(joinedEqualsFull))
  // Author 1's only message is evicted: the fix drops its entry, keepsDeparted keeps it.
  run fixDepartedTest = init
    .then(reserve(1, 1, 1, 2)).then(commit(1)).then(reserve(1, 2, 1, 2)).then(commit(1))
    .then(reserve(1, 2, 2, 1)).then(commit(1))
    .expect(safety and cn == 2 and not(ck1) and ck2)
  run keepsDepartedTest = initKeepsDeparted
    .then(reserve(1, 1, 1, 2)).then(commit(1)).then(reserve(1, 2, 1, 2)).then(commit(1))
    .then(reserve(1, 2, 2, 1)).then(commit(1))
    .expect(not(authorsBounded))
  run skippedRecheckTest = initSkippedRecheck
    .then(reserve(1, 1, 1, 1)).then(reserve(2, 2, 1, 1)).then(commit(2)).then(commit(1))
    .expect(not(accountEqualsFull))
}
