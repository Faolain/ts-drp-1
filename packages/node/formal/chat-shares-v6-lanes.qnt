// Vertical Slice H (Track 1c, rows 321-324; owner byte-budget condition): Chat v6 per-author chunked lanes.
//
// Why the state shape changes: with a flat `messages` array, every message copies O(window) pointers, scans O(window)
// for identity/conflict and reclaim (skipping light holders at or below their guarantee), and both `adoptSharedState`
// and `continueSharedCapture` walk O(window) rows.
//
// Per-author chunked lanes:
//   - The window is a sorted list of non-empty per-author lanes (`author`, `charge`, `rows: chunk[]`, `index: bucket[]`)
//     plus room-wide `seq` and `charges.total`.
//   - Each row in a chunk stores `[clientOperationId, displayTimeMs, text, seq]` (hoisting `author` onto the lane).
//   - LOCKED OWNER BYTE-BUDGET CONDITION: every row's charge is still its exact flat canonical record byte length
//     (including the hoisted `author` field bytes AB), so `charge` per lane, eviction order, retained message count,
//     and product semantics are 100% identical to v5 / flat-v6.
//   - Chunks inside a lane (chunk capacity K = 1 here; K = 16 in production) are shared frozen nodes with chunk-level
//     proofs in the capture continuation: appending to a lane's tail chunk leaves earlier chunks proved and untouched,
//     and every other author's lane stays proved and untouched.
//   - Identity lookup checks the author lane's hash bucket first (miss = absent without scan; hit scans only that lane;
//     ids 1 and 3 collide in bucket 1).
//   - Reclaim inspects lane heads only: departed lanes (guarantee == 0) first by lowest head `seq`, then holder lanes
//     above their guarantee (`charge > guarantee`) by lowest head `seq`.
//   - Authenticated snapshot import restores proved chunks; untrusted `migrationRecord` performs a full check/rebuild
//     and refuses corrupted lanes.
//
// Compact 3-slot (<= 2 retained) scalar-state encoding with CSE nondet bindings, clean `step` separated from mutant
// `step*` overrides, and an inductive invariant (`inductiveInv`) proving `safety` for all trace lengths.
module chatSharesV6Lanes {
  pure val AUTHORS = Set(1, 2)
  pure val IDS = Set(1, 2, 3)
  pure val SIZES = Set(2, 3) // exact flat row canonical bytes (includes AB = 1 for the hoisted author)
  pure val AB = 1
  pure val K = 1             // chunk capacity (1 row/chunk; up to 2 retained chunks per lane, 3 transient slots)

  pure def hashOf(d: int): int = if (d == 2) 2 else 1

  // Capacity configurations: (g1, g2, capBudget). g == 0 means the author has no share row (departed).
  // Config 2/3 model one holder (guarantee 2) alongside a departed author (guarantee 0) within budget 5.
  pure def cfgG1(c: int): int = if (c == 1) 2 else if (c == 2) 2 else if (c == 3) 0 else 1
  pure def cfgG2(c: int): int = if (c == 1) 2 else if (c == 2) 0 else if (c == 3) 2 else 1
  pure def cfgBudget(c: int): int = if (c == 4) 3 else 5

  // Flat reference window (up to 3 transient slots, <= 2 retained after reclaim).
  type F = {
    a1: int, a2: int, a3: int,
    d1: int, d2: int, d3: int,
    z1: int, z2: int, z3: int,
    n: int
  }
  pure val EMPTY_F: F = {
    a1: 0, a2: 0, a3: 0,
    d1: 0, d2: 0, d3: 0,
    z1: 0, z2: 0, z3: 0,
    n: 0
  }
  pure def fA(f: F, k: int): int = if (k == 1) f.a1 else if (k == 2) f.a2 else f.a3
  pure def fD(f: F, k: int): int = if (k == 1) f.d1 else if (k == 2) f.d2 else f.d3
  pure def fZ(f: F, k: int): int = if (k == 1) f.z1 else if (k == 2) f.z2 else f.z3
  pure def fCharge(f: F, a: int): int =
    (if (1 <= f.n and f.a1 == a) f.z1 else 0)
    + (if (2 <= f.n and f.a2 == a) f.z2 else 0)
    + (if (3 <= f.n and f.a3 == a) f.z3 else 0)
  pure def fTotal(f: F): int = fCharge(f, 1) + fCharge(f, 2)
  pure def fFind(f: F, a: int, d: int): int =
    if (1 <= f.n and f.a1 == a and f.d1 == d) 1
    else if (2 <= f.n and f.a2 == a and f.d2 == d) 2
    else if (3 <= f.n and f.a3 == a and f.d3 == d) 3
    else 0

  pure def rmv(i: int, k: int, n: int, cur: int, nxt: int): int = if (i < k) cur else if (i < n) nxt else 0
  pure def putAt(i: int, at: int, cur: int, v: int): int = if (i == at) v else cur

  pure def fRemove(f: F, k: int): F = {
    a1: rmv(1, k, f.n, f.a1, f.a2), a2: rmv(2, k, f.n, f.a2, f.a3), a3: rmv(3, k, f.n, f.a3, 0),
    d1: rmv(1, k, f.n, f.d1, f.d2), d2: rmv(2, k, f.n, f.d2, f.d3), d3: rmv(3, k, f.n, f.d3, 0),
    z1: rmv(1, k, f.n, f.z1, f.z2), z2: rmv(2, k, f.n, f.z2, f.z3), z3: rmv(3, k, f.n, f.z3, 0),
    n: f.n - 1,
  }
  pure def fAppend(f: F, a: int, d: int, z: int): F = {
    a1: putAt(1, f.n + 1, f.a1, a), a2: putAt(2, f.n + 1, f.a2, a), a3: putAt(3, f.n + 1, f.a3, a),
    d1: putAt(1, f.n + 1, f.d1, d), d2: putAt(2, f.n + 1, f.d2, d), d3: putAt(3, f.n + 1, f.d3, d),
    z1: putAt(1, f.n + 1, f.z1, z), z2: putAt(2, f.n + 1, f.z2, z), z3: putAt(3, f.n + 1, f.z3, z),
    n: f.n + 1,
  }
  pure def gOf(a: int, g1: int, g2: int): int = if (a == 1) g1 else g2
  pure def fDepAt(f: F, k: int, g1: int, g2: int): bool = k <= f.n and gOf(fA(f, k), g1, g2) == 0
  pure def fSurAt(f: F, k: int, g1: int, g2: int): bool = {
    val a = fA(f, k)
    val g = gOf(a, g1, g2)
    k <= f.n and g > 0 and fCharge(f, a) > g
  }
  pure def fPickDep(f: F, g1: int, g2: int): int =
    if (fDepAt(f, 1, g1, g2)) 1 else if (fDepAt(f, 2, g1, g2)) 2 else if (fDepAt(f, 3, g1, g2)) 3 else 0
  pure def fPickSur(f: F, g1: int, g2: int): int =
    if (fSurAt(f, 1, g1, g2)) 1 else if (fSurAt(f, 2, g1, g2)) 2 else if (fSurAt(f, 3, g1, g2)) 3 else 0
  pure def fReclaimOnce(f: F, g1: int, g2: int, budget: int): F = {
    if (fTotal(f) <= budget) f
    else {
      val dep = fPickDep(f, g1, g2)
      if (dep > 0) fRemove(f, dep)
      else {
        val sur = fPickSur(f, g1, g2)
        if (sur > 0) fRemove(f, sur) else f
      }
    }
  }

  // Per-author chunked lane (chunk 1: slot 1; chunk 2: slot 2..n; K = 1).
  type L = {
    n: int, c1: int,
    d1: int, d2: int, d3: int,
    z1: int, z2: int, z3: int,
    q1: int, q2: int, q3: int,
    c: int, h1: int, h2: int,
    pv1: bool, pt1: int, pv2: bool, pt2: int
  }
  pure val EMPTY_L: L = {
    n: 0, c1: 0,
    d1: 0, d2: 0, d3: 0,
    z1: 0, z2: 0, z3: 0,
    q1: 0, q2: 0, q3: 0,
    c: 0, h1: 0, h2: 0,
    pv1: true, pt1: 0, pv2: true, pt2: 0
  }
  pure def lD(l: L, k: int): int = if (k == 1) l.d1 else if (k == 2) l.d2 else l.d3
  pure def lZ(l: L, k: int): int = if (k == 1) l.z1 else if (k == 2) l.z2 else l.z3
  pure def lQ(l: L, k: int): int = if (k == 1) l.q1 else if (k == 2) l.q2 else l.q3
  pure def lChunk1Sum(l: L): int = if (1 <= l.c1) l.z1 else 0
  pure def lChunk2Sum(l: L): int =
    (if (2 <= l.n) l.z2 else 0) + (if (3 <= l.n) l.z3 else 0)
  pure def lSum(l: L): int = lChunk1Sum(l) + lChunk2Sum(l)
  pure def lHash(l: L, h: int): int =
    (if (1 <= l.n and hashOf(l.d1) == h) 1 else 0)
    + (if (2 <= l.n and hashOf(l.d2) == h) 1 else 0)
    + (if (3 <= l.n and hashOf(l.d3) == h) 1 else 0)
  pure def lFind(l: L, d: int): int =
    if (1 <= l.n and l.d1 == d) 1 else if (2 <= l.n and l.d2 == d) 2 else if (3 <= l.n and l.d3 == d) 3 else 0
  pure def bucket(l: L, h: int): int = if (h == 1) l.h1 else l.h2
  // Effective charge: exact flat row bytes (`fix`), or stored bytes with hoisted author once (`approxBudget`).
  pure def effCharge(l: L, approxBudget: bool): int =
    if (approxBudget and l.n > 1) l.c - AB * (l.n - 1) else l.c

  pure def lRemove(l: L, k: int, staleIndex: bool): L = {
    val h = hashOf(lD(l, k))
    val z = lZ(l, k)
    val n2 = l.n - 1
    val dropC1 = k == 1 and n2 > 0
    val c1Next = if (n2 == 0) 0 else 1
    val pv1Next = if (n2 == 0) true else if (dropC1) (if (n2 == 1) l.pv2 else false) else l.pv1
    val pt1Next = if (n2 == 0) 0 else if (dropC1) l.pt2 else l.pt1
    val pv2Next = if (n2 <= 1) true else false
    val pt2Next = if (n2 <= 1) 0 else l.pt2
    {
      n: n2, c1: c1Next,
      d1: rmv(1, k, l.n, l.d1, l.d2), d2: rmv(2, k, l.n, l.d2, l.d3), d3: rmv(3, k, l.n, l.d3, 0),
      z1: rmv(1, k, l.n, l.z1, l.z2), z2: rmv(2, k, l.n, l.z2, l.z3), z3: rmv(3, k, l.n, l.z3, 0),
      q1: rmv(1, k, l.n, l.q1, l.q2), q2: rmv(2, k, l.n, l.q2, l.q3), q3: rmv(3, k, l.n, l.q3, 0),
      c: l.c - z,
      h1: if (h == 1 and not(staleIndex)) l.h1 - 1 else l.h1,
      h2: if (h == 2 and not(staleIndex)) l.h2 - 1 else l.h2,
      pv1: pv1Next, pt1: pt1Next, pv2: pv2Next, pt2: pt2Next,
    }
  }
  pure def lAppend(l: L, d: int, z: int, q: int, mutateShared: bool): L = {
    val h = hashOf(d)
    val n2 = l.n + 1
    val toC1 = l.c1 < K
    val c1Next = if (toC1) 1 else l.c1
    val pv1Next = if (toC1) (mutateShared and l.pv1) else l.pv1
    val pv2Next = if (toC1) l.pv2 else (mutateShared and l.pv2)
    {
      n: n2, c1: c1Next,
      d1: putAt(1, n2, l.d1, d), d2: putAt(2, n2, l.d2, d), d3: putAt(3, n2, l.d3, d),
      z1: putAt(1, n2, l.z1, z), z2: putAt(2, n2, l.z2, z), z3: putAt(3, n2, l.z3, z),
      q1: putAt(1, n2, l.q1, q), q2: putAt(2, n2, l.q2, q), q3: putAt(3, n2, l.q3, q),
      c: l.c + z,
      h1: if (h == 1) l.h1 + 1 else l.h1,
      h2: if (h == 2) l.h2 + 1 else l.h2,
      pv1: pv1Next, pt1: l.pt1, pv2: pv2Next, pt2: l.pt2,
    }
  }
  pure def lProve(l: L): L = { ...l, pv1: true, pt1: lChunk1Sum(l), pv2: true, pt2: lChunk2Sum(l) }

  type S = { x: L, y: L }
  pure def lanesReclaimOnce(s: S, g1: int, g2: int, budget: int, staleIndex: bool, approxBudget: bool, wrongEvict: bool): S = {
    val cx = effCharge(s.x, approxBudget)
    val cy = effCharge(s.y, approxBudget)
    if (cx + cy <= budget) s
    else {
      val dx = s.x.n > 0 and g1 == 0
      val dy = s.y.n > 0 and g2 == 0
      val sx = s.x.n > 0 and g1 > 0 and cx > g1
      val sy = s.y.n > 0 and g2 > 0 and cy > g2
      if (not(wrongEvict) and (dx or dy)) {
        if (dx and (not(dy) or s.x.q1 < s.y.q1)) { ...s, x: lRemove(s.x, 1, staleIndex) }
        else { ...s, y: lRemove(s.y, 1, staleIndex) }
      } else {
        // Under wrongEvict, departed-first priority is ignored and any over-guarantee or departed lane competes by seq.
        val ex = if (wrongEvict) (dx or sx) else sx
        val ey = if (wrongEvict) (dy or sy) else sy
        if (not(ex or ey)) s
        else if (ex and (not(ey) or s.x.q1 < s.y.q1)) { ...s, x: lRemove(s.x, 1, staleIndex) }
        else { ...s, y: lRemove(s.y, 1, staleIndex) }
      }
    }
  }

  // Observational equivalence for <= 2 retained rows: direct merge check.
  pure def merged(s: S, w: F): bool =
    w.n == s.x.n + s.y.n and s.x.n <= 2 and s.y.n <= 2 and (
      if (w.n == 0) true
      else if (w.n == 1) (
        if (s.x.n == 1) (w.a1 == 1 and w.d1 == s.x.d1 and w.z1 == s.x.z1)
        else (w.a1 == 2 and w.d1 == s.y.d1 and w.z1 == s.y.z1)
      ) else (
        if (s.x.n == 2) (
          s.x.q1 < s.x.q2
          and w.a1 == 1 and w.d1 == s.x.d1 and w.z1 == s.x.z1
          and w.a2 == 1 and w.d2 == s.x.d2 and w.z2 == s.x.z2
        ) else if (s.y.n == 2) (
          s.y.q1 < s.y.q2
          and w.a1 == 2 and w.d1 == s.y.d1 and w.z1 == s.y.z1
          and w.a2 == 2 and w.d2 == s.y.d2 and w.z2 == s.y.z2
        ) else if (s.x.q1 < s.y.q1) (
          w.a1 == 1 and w.d1 == s.x.d1 and w.z1 == s.x.z1
          and w.a2 == 2 and w.d2 == s.y.d1 and w.z2 == s.y.z1
        ) else (
          s.y.q1 < s.x.q1
          and w.a1 == 2 and w.d1 == s.y.d1 and w.z1 == s.y.z1
          and w.a2 == 1 and w.d2 == s.x.d1 and w.z2 == s.x.z1
        )
      )
    )
  pure def indexOk(l: L): bool = l.h1 == lHash(l, 1) and l.h2 == lHash(l, 2)

  // Continuation work and total on one lane (chunk-level proof reuse).
  pure def lContTotal(l: L, fullCopy: bool): int = {
    val p1 = l.pv1 and not(fullCopy and l.c1 > 0)
    val p2 = l.pv2 and not(fullCopy and l.n > l.c1)
    (if (p1) l.pt1 else lChunk1Sum(l)) + (if (p2) l.pt2 else lChunk2Sum(l))
  }
  pure def lLookups(l: L, fullCopy: bool): int = {
    val p1 = l.pv1 and not(fullCopy and l.c1 > 0)
    val p2 = l.pv2 and not(fullCopy and l.n > l.c1)
    (if (p1) 0 else l.c1) + (if (p2) 0 else (l.n - l.c1))
  }
  pure def lAllowed(l: L): int = (if (l.pv1) 0 else l.c1) + (if (l.pv2) 0 else (l.n - l.c1))

  // Scalar state variables so Apalache can verify `inductiveInv` directly with zero existential set expansion.
  var f: F
  var xn: int
  var xd1: int
  var xd2: int
  var xz1: int
  var xz2: int
  var xq1: int
  var xq2: int
  var xc: int
  var xh1: int
  var xh2: int
  var xpt1: int
  var xpt2: int
  var yn: int
  var yd1: int
  var yd2: int
  var yz1: int
  var yz2: int
  var yq1: int
  var yq2: int
  var yc: int
  var yh1: int
  var yh2: int
  var ypt1: int
  var ypt2: int
  var capCfg: int      // 1..4 -> (g1, g2, capBudget)
  var nextSeq: int
  var lastOp: int      // 1 append, 2 retry, 3 refused, 4 capChange, 5 import/mig
  var flatBad: bool
  var chargeBad: bool
  var indexBad: bool
  var workBad: bool
  var memoBad: bool
  var anyBad: bool

  val curX: L = {
    n: xn, c1: if (xn == 0) 0 else 1,
    d1: xd1, d2: xd2, d3: 0,
    z1: xz1, z2: xz2, z3: 0,
    q1: xq1, q2: xq2, q3: 0,
    c: xc, h1: xh1, h2: xh2,
    pv1: true, pt1: xpt1, pv2: true, pt2: xpt2,
  }
  val curY: L = {
    n: yn, c1: if (yn == 0) 0 else 1,
    d1: yd1, d2: yd2, d3: 0,
    z1: yz1, z2: yz2, z3: 0,
    q1: yq1, q2: yq2, q3: 0,
    c: yc, h1: yh1, h2: yh2,
    pv1: true, pt1: ypt1, pv2: true, pt2: ypt2,
  }

  action init = all {
    f' = EMPTY_F,
    xn' = 0, xd1' = 0, xd2' = 0, xz1' = 0, xz2' = 0, xq1' = 0, xq2' = 0, xc' = 0, xh1' = 0, xh2' = 0, xpt1' = 0, xpt2' = 0,
    yn' = 0, yd1' = 0, yd2' = 0, yz1' = 0, yz2' = 0, yq1' = 0, yq2' = 0, yc' = 0, yh1' = 0, yh2' = 0, ypt1' = 0, ypt2' = 0,
    capCfg' = 1, nextSeq' = 1, lastOp' = 0,
    flatBad' = false, chargeBad' = false, indexBad' = false, workBad' = false, memoBad' = false, anyBad' = false,
  }

  action commitState(
    w: F, fd: int, s: S, ld: int, nCfg: int, q2: int,
    approxBudget: bool, fullCopy: bool
  ): bool = {
    val contTotal = lContTotal(s.x, fullCopy) + lContTotal(s.y, fullCopy)
    val lookups = lLookups(s.x, fullCopy) + lLookups(s.y, fullCopy)
    val allowed = lAllowed(s.x) + lAllowed(s.y)
    val fb = fd != ld or not(merged(s, w))
    val cb = effCharge(s.x, approxBudget) != fCharge(w, 1)
      or effCharge(s.y, approxBudget) != fCharge(w, 2)
      or effCharge(s.x, approxBudget) + effCharge(s.y, approxBudget) != fTotal(w)
    val ib = not(indexOk(s.x) and indexOk(s.y))
    val wb = lookups > allowed
    val mb = contTotal != fTotal(w)
    val px = lProve(s.x)
    val py = lProve(s.y)
    all {
      f' = w,
      xn' = px.n, xd1' = px.d1, xd2' = px.d2, xz1' = px.z1, xz2' = px.z2, xq1' = px.q1, xq2' = px.q2,
      xc' = px.c, xh1' = px.h1, xh2' = px.h2, xpt1' = px.pt1, xpt2' = px.pt2,
      yn' = py.n, yd1' = py.d1, yd2' = py.d2, yz1' = py.z1, yz2' = py.z2, yq1' = py.q1, yq2' = py.q2,
      yc' = py.c, yh1' = py.h1, yh2' = py.h2, ypt1' = py.pt1, ypt2' = py.pt2,
      capCfg' = nCfg, nextSeq' = q2, lastOp' = ld,
      flatBad' = (flatBad or fb),
      chargeBad' = (chargeBad or cb),
      indexBad' = (indexBad or ib),
      workBad' = (workBad or wb),
      memoBad' = (memoBad or mb),
      anyBad' = (anyBad or fb or cb or ib or wb or mb),
    }
  }

  action doMessage(
    a: int, d: int, z: int,
    approxBudget: bool, wrongEvict: bool, staleSeq: bool, staleIndex: bool,
    missNoScan: bool, mutateShared: bool, fullCopy: bool
  ): bool = {
    val g1 = cfgG1(capCfg)
    val g2 = cfgG2(capCfg)
    val capBudget = cfgBudget(capCfg)
    val g = gOf(a, g1, g2)
    val x = curX
    val y = curY
    // Flat reference (nondet CSE bindings prevent InlinePass exponential blowup in Apalache).
    val e = fFind(f, a, d)
    val fd = if (e > 0 and fZ(f, e) != z) 3 else if (e > 0) 2 else if (g == 0) 3 else 1
    nondet w0 = Set(if (fd == 3) f else if (fd == 2) fAppend(fRemove(f, e), a, d, z) else fAppend(f, a, d, z)).oneOf()
    nondet w1 = Set(fReclaimOnce(w0, g1, g2, capBudget)).oneOf()
    nondet w2 = Set(fReclaimOnce(w1, g1, g2, capBudget)).oneOf()
    // Lanes.
    val l = if (a == 1) x else y
    val hit = bucket(l, hashOf(d)) > 0
    val k = if (hit) lFind(l, d) else 0
    val ld = if (hit and missNoScan) 3 else if (k > 0 and lZ(l, k) != z) 3 else if (k > 0) 2 else if (g == 0) 3 else 1
    val q = if (ld == 2 and staleSeq) lQ(l, k) else nextSeq
    nondet l1 = Set(
      if (ld == 3) l
      else if (ld == 2) lAppend(lRemove(l, k, false), d, z, q, false)
      else lAppend(l, d, z, q, mutateShared)
    ).oneOf()
    nondet s0 = Set(if (a == 1) { x: l1, y: y } else { x: x, y: l1 }).oneOf()
    nondet s1 = Set(lanesReclaimOnce(s0, g1, g2, capBudget, staleIndex, approxBudget, wrongEvict)).oneOf()
    nondet s2 = Set(lanesReclaimOnce(s1, g1, g2, capBudget, staleIndex, approxBudget, wrongEvict)).oneOf()
    all {
      xn < 3, yn < 3,
      commitState(
        if (fd == 3) f else w2, fd,
        if (ld == 3) { x: x, y: y } else s2, ld,
        capCfg,
        if (ld == 3 or q != nextSeq) nextSeq else nextSeq + 1,
        approxBudget, fullCopy
      ),
    }
  }

  action doCapacityChange(
    cfg: int,
    approxBudget: bool, wrongEvict: bool, staleIndex: bool, fullCopy: bool
  ): bool = {
    val ng1 = cfgG1(cfg)
    val ng2 = cfgG2(cfg)
    val nb = cfgBudget(cfg)
    val x = curX
    val y = curY
    nondet w1 = Set(fReclaimOnce(f, ng1, ng2, nb)).oneOf()
    nondet w2 = Set(fReclaimOnce(w1, ng1, ng2, nb)).oneOf()
    nondet s1 = Set(lanesReclaimOnce({ x: x, y: y }, ng1, ng2, nb, staleIndex, approxBudget, wrongEvict)).oneOf()
    nondet s2 = Set(lanesReclaimOnce(s1, ng1, ng2, nb, staleIndex, approxBudget, wrongEvict)).oneOf()
    commitState(w2, 4, s2, 4, cfg, nextSeq, approxBudget, fullCopy)
  }

  // Snapshot import (corrupted = false: authenticated canonical bytes -> full restore) or migrationRecord
  // (corrupted = true: untrusted operation argument carrying a stale index / bad charge; fix refuses it,
  // skipMigCheck accepts it without rebuilding/validating).
  action doMigration(corrupted: bool, skipMigCheck: bool, approxBudget: bool, fullCopy: bool): bool = {
    val x = curX
    val y = curY
    val badX = if (x.n > 0) { ...x, h1: x.h1 + 1, c: x.c + 1 } else lAppend(EMPTY_L, 1, 2, nextSeq, false)
    val badXCorrupt = { ...badX, h1: badX.h1 + 1 }
    val acceptBad = corrupted and skipMigCheck
    val sNext = if (acceptBad) { x: badXCorrupt, y: y } else { x: x, y: y }
    val ld = if (corrupted and not(skipMigCheck)) 3 else 5
    val fd = if (corrupted) 3 else 5
    commitState(f, fd, sNext, ld, capCfg, nextSeq, approxBudget, fullCopy)
  }

  action stepWith(
    approxBudget: bool, wrongEvict: bool, staleSeq: bool, staleIndex: bool,
    skipMigCheck: bool, missNoScan: bool, mutateShared: bool, fullCopy: bool
  ): bool = any {
    {
      nondet a = AUTHORS.oneOf()
      nondet d = IDS.oneOf()
      nondet z = SIZES.oneOf()
      doMessage(a, d, z, approxBudget, wrongEvict, staleSeq, staleIndex, missNoScan, mutateShared, fullCopy)
    },
    {
      nondet cfg = Set(1, 2, 3, 4).oneOf()
      doCapacityChange(cfg, approxBudget, wrongEvict, staleIndex, fullCopy)
    },
    {
      nondet corrupted = Set(false, true).oneOf()
      doMigration(corrupted, skipMigCheck, approxBudget, fullCopy)
    },
  }

  // Clean production step (all mutant flags false literals -> constant-folded by Apalache).
  action step = stepWith(false, false, false, false, false, false, false, false)

  // Mutant step overrides (each enables exactly one bug).
  action stepApproximateByteBudget = stepWith(true, false, false, false, false, false, false, false)
  action stepWrongEvictionOrder    = stepWith(false, true, false, false, false, false, false, false)
  action stepStaleSeq              = stepWith(false, false, true, false, false, false, false, false)
  action stepStaleIdentityIndex    = stepWith(false, false, false, true, false, false, false, false)
  action stepSkipMigrationRebuild  = stepWith(false, false, false, false, true, false, false, false)
  action stepMissNoScan            = stepWith(false, false, false, false, false, true, false, false)
  action stepMutateShared          = stepWith(false, false, false, false, false, false, true, false)
  action stepFullCopy              = stepWith(false, false, false, false, false, false, false, true)

  val lanesEqualFlatWindow = not(flatBad)
  val budgetChargesExactRowBytes = not(chargeBad)
  val indexMatchesWindow = not(indexBad)
  val workBounded = not(workBad)
  val memoEqualsFull = not(memoBad)
  val safety = not(anyBad)

  // Inductive invariant: proves `safety` for all trace lengths in a single symbolic step, with zero existentials.
  pure def mergeToFlat(lx: L, ly: L): F = {
    if (lx.n == 0 and ly.n == 0) EMPTY_F
    else if (lx.n == 1 and ly.n == 0) { ...EMPTY_F, a1: 1, d1: lx.d1, z1: lx.z1, n: 1 }
    else if (lx.n == 0 and ly.n == 1) { ...EMPTY_F, a1: 2, d1: ly.d1, z1: ly.z1, n: 1 }
    else if (lx.n == 2 and ly.n == 0) { ...EMPTY_F, a1: 1, a2: 1, d1: lx.d1, d2: lx.d2, z1: lx.z1, z2: lx.z2, n: 2 }
    else if (lx.n == 0 and ly.n == 2) { ...EMPTY_F, a1: 2, a2: 2, d1: ly.d1, d2: ly.d2, z1: ly.z1, z2: ly.z2, n: 2 }
    else if (lx.q1 < ly.q1) { ...EMPTY_F, a1: 1, a2: 2, d1: lx.d1, d2: ly.d1, z1: lx.z1, z2: ly.z1, n: 2 }
    else { ...EMPTY_F, a1: 2, a2: 1, d1: ly.d1, d2: lx.d1, z1: ly.z1, z2: lx.z1, n: 2 }
  }
  val inductiveInv = all {
    flatBad == false,
    chargeBad == false,
    indexBad == false,
    workBad == false,
    memoBad == false,
    anyBad == false,
    capCfg.in(Set(1, 2, 3, 4)),
    lastOp.in(Set(0, 1, 2, 3, 4, 5)),
    nextSeq.in(Int),
    nextSeq >= 1,
    xn.in(Set(0, 1, 2)),
    yn.in(Set(0, 1, 2)),
    xn + yn <= 2,
    xd1.in(Set(0, 1, 2, 3)),
    xd2.in(Set(0, 1, 2, 3)),
    xz1.in(Set(0, 2, 3)),
    xz2.in(Set(0, 2, 3)),
    xq1.in(Int),
    xq2.in(Int),
    yd1.in(Set(0, 1, 2, 3)),
    yd2.in(Set(0, 1, 2, 3)),
    yz1.in(Set(0, 2, 3)),
    yz2.in(Set(0, 2, 3)),
    yq1.in(Int),
    yq2.in(Int),
    if (xn >= 1) (xd1.in(IDS) and xz1.in(SIZES) and 1 <= xq1 and xq1 < nextSeq) else (xd1 == 0 and xz1 == 0 and xq1 == 0),
    if (xn >= 2) (xd2.in(IDS) and xz2.in(SIZES) and xq1 < xq2 and xq2 < nextSeq and xd1 != xd2) else (xd2 == 0 and xz2 == 0 and xq2 == 0),
    if (yn >= 1) (yd1.in(IDS) and yz1.in(SIZES) and 1 <= yq1 and yq1 < nextSeq) else (yd1 == 0 and yz1 == 0 and yq1 == 0),
    if (yn >= 2) (yd2.in(IDS) and yz2.in(SIZES) and yq1 < yq2 and yq2 < nextSeq and yd1 != yd2) else (yd2 == 0 and yz2 == 0 and yq2 == 0),
    (xn >= 1 and yn >= 1) implies (xq1 != yq1),
    xc == xz1 + xz2,
    yc == yz1 + yz2,
    xc + yc <= cfgBudget(capCfg),
    xh1 == (if (xn >= 1 and hashOf(xd1) == 1) 1 else 0) + (if (xn >= 2 and hashOf(xd2) == 1) 1 else 0),
    xh2 == (if (xn >= 1 and hashOf(xd1) == 2) 1 else 0) + (if (xn >= 2 and hashOf(xd2) == 2) 1 else 0),
    yh1 == (if (yn >= 1 and hashOf(yd1) == 1) 1 else 0) + (if (yn >= 2 and hashOf(yd2) == 1) 1 else 0),
    yh2 == (if (yn >= 1 and hashOf(yd1) == 2) 1 else 0) + (if (yn >= 2 and hashOf(yd2) == 2) 1 else 0),
    xpt1 == xz1,
    xpt2 == xz2,
    ypt1 == yz1,
    ypt2 == yz2,
    f == mergeToFlat(curX, curY),
  }

  // Witnesses.
  val retried = lastOp == 2
  val refused = lastOp == 3
  val changedCapacity = lastOp == 4
  val migrated = lastOp == 5
  val twoChunks = xn > K or yn > K
  val reclaimedDepartedFirst = (cfgG1(capCfg) == 0 or cfgG2(capCfg) == 0) and f.n >= 2

  // Deterministic unit tests.
  run fixAppendChunkTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, false, false, false))
    .then(doMessage(1, 2, 2, false, false, false, false, false, false, false))
    .expect(safety and xn == 2 and xc == 4 and f.n == 2)

  run fixRetryTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, false, false, false))
    .then(doMessage(2, 1, 2, false, false, false, false, false, false, false))
    .then(doMessage(1, 1, 2, false, false, false, false, false, false, false))
    .expect(safety and f.a2 == 1 and xq1 == 3)

  run fixConflictTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, false, false, false))
    .then(doMessage(1, 1, 3, false, false, false, false, false, false, false))
    .expect(safety and refused)

  run fixDepartedFirstTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, false, false, false))
    .then(doMessage(2, 1, 2, false, false, false, false, false, false, false))
    .then(doCapacityChange(2, false, false, false, false))
    .then(doMessage(1, 2, 2, false, false, false, false, false, false, false))
    .expect(safety and xn == 2 and yn == 0 and f.n == 2)

  run approximateByteBudgetTest = init
    .then(doMessage(1, 1, 2, true, false, false, false, false, false, false))
    .then(doMessage(1, 2, 2, true, false, false, false, false, false, false))
    .expect(not(budgetChargesExactRowBytes))

  run wrongEvictionOrderTest = init
    .then(doMessage(1, 1, 2, false, true, false, false, false, false, false))
    .then(doMessage(2, 1, 2, false, true, false, false, false, false, false))
    .then(doCapacityChange(2, false, true, false, false))
    .then(doMessage(1, 2, 2, false, true, false, false, false, false, false))
    .expect(not(lanesEqualFlatWindow))

  run staleSeqTest = init
    .then(doMessage(1, 1, 2, false, false, true, false, false, false, false))
    .then(doMessage(2, 1, 2, false, false, true, false, false, false, false))
    .then(doMessage(1, 1, 2, false, false, true, false, false, false, false))
    .expect(not(lanesEqualFlatWindow))

  run staleIdentityIndexTest = init
    .then(doMessage(1, 1, 3, false, false, false, true, false, false, false))
    .then(doMessage(1, 2, 3, false, false, false, true, false, false, false))
    .expect(not(indexMatchesWindow))

  run skipMigrationRebuildTest = init
    .then(doMigration(true, true, false, false))
    .expect(not(indexMatchesWindow))

  run missNoScanTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, true, false, false))
    .then(doMessage(1, 3, 2, false, false, false, false, true, false, false))
    .expect(not(lanesEqualFlatWindow))

  run mutateSharedTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, false, true, false))
    .expect(not(memoEqualsFull))

  run fullCopyTest = init
    .then(doMessage(1, 1, 2, false, false, false, false, false, false, true))
    .then(doMessage(2, 1, 2, false, false, false, false, false, false, true))
    .expect(not(workBounded))
}
