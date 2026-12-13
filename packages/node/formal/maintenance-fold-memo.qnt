// MODEL (perf/delta-compose-trie, delta program A1, decision row 127): the prospective maintenance composition measures each deep-frozen
// subtree once per composition and reuses that width; every other subtree is folded in full.
//
// Facts taken from the code (packages/node/src/internal/creator-closed-rollback-data.ts):
//   - maintenanceCanonicalWidth(value, primitiveWidth) is a pure fold: one item per visited node, a running item count
//     (refused past 65,536), a running decoded-item count (refused past 65,536 once an expanded atom was seen), a depth
//     bound (128), and the canonical width = tag + varuint(count) + the children's widths. The width of a leaf depends on
//     the primitive width function (the syntax reader's, the capacity fold's widened integers, or a template
//     compiler's leaf widths).
//   - composeProspectiveCreatorMaintenancePrefixesForSizing is synchronous (no await, no callback escape). It measures the
//     same objects many times: the per-schedule participant controls, preparations, drain plans and generation sources
//     (86% of the folded items in a 6-epoch Chat long room were inside a subtree already folded in that composition).
//   - Plain objects created by the composition stay mutable unless frozen. A frozen object with only data properties and
//     a plain prototype cannot change; a Uint8Array's length can change only by a transfer, which no synchronous
//     composition step performs.
//
// Existing models at this site (read and cited):
//   - creator-syntax-reader-exactness.qnt: the composition's syntax reader reuses a decode only while the supplied
//     bytes equal its private capture; this memo likewise reuses only what cannot have changed, and keys widths by
//     the primitive width function the way that reader keys decodes by bytes.
//   - creator-lull-per-pass.qnt, sizing-build-slicing.qnt: each lull step and the template build run their sizing
//     synchronously inside one boundary with caller-captured input; nothing here crosses a step or a slice, so both
//     stay as modelled (G10, G11: nothing outlives the quote).
//   - journal-owed-shed-plan-width.qnt: the drain plan's width is measured over the capture as the episode leaves it;
//     a frozen plan is measured once per composition and reused for every batch, with the same refusal.
//
// The fix: one memo per outer composition, keyed by (primitive width function, object identity), holding (width, items,
// decoded items, depth below, expanded) of a subtree whose every object is frozen. A hit applies the counts only when no
// bound can trip inside the subtree from the current running counts; otherwise the subtree is folded in full, so a
// refusal happens at the same node with the same message. The memo is dropped when the outer composition returns.
//
// Here: containers A = [x, y] and B = [z, bytes]; TOP = [A, B]. Leaf values are small integers; `bytes` is a byte
// leaf whose length may change only between compositions. A measure call takes a root, a primitive width ("syntax"
// or "capacity") and the running item count at the root (the root nested inside a larger fold). The item bound is
// MAX_ITEMS. Mutations (a property assignment) apply only to unfrozen containers.
//
// Variants (`mode`; the fix is all false):
//   memoMutable    - an unfrozen subtree is remembered too: after a property assignment the stale width is served;
//   skipBound      - a hit applies its counts without the bound check: a fold that must refuse returns a width;
//   sharePrimitive - one memo for every primitive width function: a capacity fold is served a syntax width;
//   outlive        - the memo survives the composition: a byte leaf whose length changed in between is served stale;
//   noMemo         - the pre-fix rule: every occurrence is folded in full (violates noFrozenRefold).
//
// Invariants:
//   servedExact    - every measure answers exactly the full fold of the subtree as it is at that call: the same refusal
//                    or the same width and item count;
//   noFrozenRefold - within one composition and one primitive width, no deep-frozen container is folded twice when the
//                    bound allows a hit;
//   safety = both.
//
// Commands (packages/node/formal; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   quint typecheck maintenance-fold-memo.qnt
//   quint test maintenance-fold-memo.qnt --main=maintenanceFoldMemo --match 'Test$'
//   quint run maintenance-fold-memo.qnt --main=maintenanceFoldMemo --init init --step step --invariant safety \
//     --max-samples 20000 --max-steps 10 --seed 7                                                        # [ok]
//   quint run ... --init initMemoMutable ... --invariant servedExact                                       # violation
//   quint verify maintenance-fold-memo.qnt --main=maintenanceFoldMemo --init init --step step \
//     --backend apalache --apalache-version=0.56.1 --max-steps=8 --invariants safety                       # [ok]
module maintenanceFoldMemo {
  pure val MAX_ITEMS = 8
  pure val MAX_MEASURES = 6
  pure val CONTAINERS = Set("A", "B", "TOP")
  pure val PRIMITIVES = Set("syntax", "capacity")
  pure val VALUES = Set(1, 200)
  pure val HEADER = 2

  type Mode = { memoMutable: bool, skipBound: bool, sharePrimitive: bool, outlive: bool, noMemo: bool }
  pure val FIXED: Mode = { memoMutable: false, skipBound: false, sharePrimitive: false, outlive: false, noMemo: false }
  type Entry = { width: int, items: int }
  // A fold outcome: ok with the width and the running item count after the subtree, or a refusal.
  type Fold = { ok: bool, width: int, after: int }
  pure val REFUSED: Fold = { ok: false, width: 0, after: 0 }

  var mode: Mode
  var x: int
  var y: int
  var z: int
  var bytesLength: int
  var frozen: Set[str]
  var composing: bool
  var memo: (str, str) -> Entry      // (primitive key, container) -> entry
  var foldedHere: Set[(str, str)]     // (primitive, deep-frozen container) folded in full during this composition
  var measures: int
  var refolds: int
  var hits: int
  var lastOk: bool
  var lastServed: Fold
  var lastTruth: Fold

  // ---- The pure fold (the original rule) ----
  pure def leaf(p: str, v: int): int = if (p == "capacity") 9 else if (v < 128) 2 else 3
  pure def bytesWidth(n: int): int = 1 + 1 + n
  // Visiting one node at running count c: refused past MAX_ITEMS.
  pure def visit(c: int): int = c + 1
  pure def leafFold(c: int, w: int, acc: Fold): Fold =
    if (not(acc.ok)) acc else if (visit(acc.after) > MAX_ITEMS) REFUSED
    else { ok: true, width: acc.width + w, after: visit(acc.after) }

  def contentA(p: str): (int, int) = (leaf(p, x), leaf(p, y))
  def contentB(p: str): (int, int) = (leaf(p, z), bytesWidth(bytesLength))

  // Full fold of a two-leaf container at running count c.
  pure def pairFold(c: int, w1: int, w2: int): Fold =
    if (visit(c) > MAX_ITEMS) REFUSED
    else leafFold(c, w2, leafFold(c, w1, { ok: true, width: HEADER, after: visit(c) }))

  def fullA(p: str, c: int): Fold = pairFold(c, contentA(p)._1, contentA(p)._2)
  def fullB(p: str, c: int): Fold = pairFold(c, contentB(p)._1, contentB(p)._2)
  pure def child(acc: Fold, sub: Fold): Fold =
    if (not(acc.ok) or not(sub.ok)) REFUSED else { ok: true, width: acc.width + sub.width, after: sub.after }
  def fullTop(p: str, c: int): Fold =
    if (visit(c) > MAX_ITEMS) REFUSED
    else {
      val a = fullA(p, visit(c))
      val b = if (a.ok) fullB(p, a.after) else REFUSED
      child(child({ ok: true, width: HEADER, after: visit(c) }, a), b)
    }
  def truth(r: str, p: str, c: int): Fold =
    if (r == "A") fullA(p, c) else if (r == "B") fullB(p, c) else fullTop(p, c)

  // ---- The memoized fold ----
  // Deep-frozen: the container and, for TOP, both children. Byte leaves never block (no transfer while composing).
  def eligible(n: str): bool =
    if (n == "TOP") frozen.contains("TOP") and frozen.contains("A") and frozen.contains("B") else frozen.contains(n)
  def key(p: str): str = if (mode.sharePrimitive) "any" else p
  def remembers(n: str): bool = not(mode.noMemo) and (mode.memoMutable or eligible(n))
  // One container occurrence at running count c: a hit within the bound, else the full fold.
  def occurrence(n: str, p: str, c: int, full: Fold): (Fold, bool) =
    if (not(mode.noMemo) and memo.keys().contains((key(p), n))) {
      val e = memo.get((key(p), n))
      if (mode.skipBound or c + e.items <= MAX_ITEMS) ({ ok: true, width: e.width, after: c + e.items }, true)
      else (full, false)
    } else (full, false)

  // The memoized answer for a root, with the containers it folded in full and the entries it records.
  def served(r: str, p: str, c: int): Fold =
    if (r == "A") occurrence("A", p, c, fullA(p, c))._1
    else if (r == "B") occurrence("B", p, c, fullB(p, c))._1
    else {
      val topHit = occurrence("TOP", p, c, REFUSED)
      if (topHit._2) topHit._1
      else if (visit(c) > MAX_ITEMS) REFUSED
      else {
        val a = occurrence("A", p, visit(c), fullA(p, visit(c)))._1
        val b = if (a.ok) occurrence("B", p, a.after, fullB(p, a.after))._1 else REFUSED
        child(child({ ok: true, width: HEADER, after: visit(c) }, a), b)
      }
    }
  // Containers folded in full by this call (those met without a hit), with the running count at each.
  def foldedBy(r: str, p: str, c: int): Set[(str, int)] =
    if (r == "A") (if (occurrence("A", p, c, REFUSED)._2) Set() else Set(("A", c)))
    else if (r == "B") (if (occurrence("B", p, c, REFUSED)._2) Set() else Set(("B", c)))
    else if (occurrence("TOP", p, c, REFUSED)._2) Set()
    else if (visit(c) > MAX_ITEMS) Set(("TOP", c))
    else {
      val a = occurrence("A", p, visit(c), fullA(p, visit(c)))
      val b = if (a._1.ok) occurrence("B", p, a._1.after, fullB(p, a._1.after)) else (REFUSED, true)
      Set(("TOP", c)).union(if (a._2) Set() else Set(("A", visit(c))))
        .union(if (b._2 or not(a._1.ok)) Set() else Set(("B", a._1.after)))
    }
  // A completed full fold of an occurrence records (width, items) when remembered.
  def entryOf(n: str, p: str): Entry =
    val f = if (n == "A") fullA(p, 0) else if (n == "B") fullB(p, 0) else fullTop(p, 0)
    { width: f.width, items: f.after }

  // ---- Init ----
  action initWith(m: Mode): bool = all {
    nondet f = CONTAINERS.powerset().oneOf()
    frozen' = f,
    mode' = m, x' = 1, y' = 1, z' = 200, bytesLength' = 4, composing' = false, memo' = Map(), foldedHere' = Set(),
    measures' = 0, refolds' = 0, hits' = 0, lastOk' = false, lastServed' = REFUSED, lastTruth' = REFUSED,
  }
  action init = initWith(FIXED)
  action initMemoMutable = initWith({ ...FIXED, memoMutable: true })
  action initSkipBound = initWith({ ...FIXED, skipBound: true })
  action initSharePrimitive = initWith({ ...FIXED, sharePrimitive: true })
  action initOutlive = initWith({ ...FIXED, outlive: true })
  action initNoMemo = initWith({ ...FIXED, noMemo: true })
  // Fixed frozen sets for the tests.
  action initFrozen(m: Mode, f: Set[str]): bool = all {
    frozen' = f,
    mode' = m, x' = 1, y' = 1, z' = 200, bytesLength' = 4, composing' = false, memo' = Map(), foldedHere' = Set(),
    measures' = 0, refolds' = 0, hits' = 0, lastOk' = false, lastServed' = REFUSED, lastTruth' = REFUSED,
  }

  action keepData = all { x' = x, y' = y, z' = z, bytesLength' = bytesLength, frozen' = frozen }
  action keepOutcome = all {
    measures' = measures, refolds' = refolds, hits' = hits, lastOk' = lastOk, lastServed' = lastServed, lastTruth' = lastTruth,
  }

  // ---- Composition boundaries ----
  action begin = all {
    not(composing),
    composing' = true, memo' = if (mode.outlive) memo else Map(), foldedHere' = Set(),
    mode' = mode, keepData, keepOutcome,
  }
  action finish = all {
    composing,
    composing' = false, memo' = if (mode.outlive) memo else Map(), foldedHere' = Set(),
    mode' = mode, keepData, keepOutcome,
  }

  // ---- Mutations ----
  // A property assignment inside the synchronous composition, only on an unfrozen container.
  action assignA(v: int): bool = all {
    composing, not(frozen.contains("A")),
    x' = v,
    y' = y, z' = z, bytesLength' = bytesLength, frozen' = frozen,
    mode' = mode, composing' = composing, memo' = memo, foldedHere' = foldedHere, keepOutcome,
  }
  action assignB(v: int): bool = all {
    composing, not(frozen.contains("B")),
    z' = v,
    x' = x, y' = y, bytesLength' = bytesLength, frozen' = frozen,
    mode' = mode, composing' = composing, memo' = memo, foldedHere' = foldedHere, keepOutcome,
  }
  // A container is frozen (Object.freeze after construction); it never thaws.
  action freeze(n: str): bool = all {
    not(frozen.contains(n)),
    frozen' = frozen.union(Set(n)),
    x' = x, y' = y, z' = z, bytesLength' = bytesLength,
    mode' = mode, composing' = composing, memo' = memo, foldedHere' = foldedHere, keepOutcome,
  }
  // A byte leaf's length changes only between compositions (a transfer after an await).
  action transferBytes(n: int): bool = all {
    not(composing),
    bytesLength' = n,
    x' = x, y' = y, z' = z, frozen' = frozen,
    mode' = mode, composing' = composing, memo' = memo, foldedHere' = foldedHere, keepOutcome,
  }

  // ---- Measuring ----
  action measure(r: str, p: str, c: int): bool = all {
    composing, measures < MAX_MEASURES,
    val t = truth(r, p, c)
    val s = served(r, p, c)
    val full = foldedBy(r, p, c)
    // Full folds of a deep-frozen container already folded in this composition with this primitive, where a hit was
    // in bound at the running count it met.
    val again = full.filter(o => eligible(o._1) and foldedHere.contains((p, o._1)) and
      o._2 + entryOf(o._1, p).items <= MAX_ITEMS)
    val recorded = full.map(o => o._1).filter(n => remembers(n))
    all {
      memo' = recorded.fold(memo, (m, n) => m.put((key(p), n), entryOf(n, p))),
      foldedHere' = foldedHere.union(full.filter(o => eligible(o._1)).map(o => (p, o._1))),
      measures' = measures + 1,
      refolds' = refolds + again.size(),
      hits' = if (full.exists(o => o._1 == r)) hits else hits + 1,
      lastOk' = true, lastServed' = s, lastTruth' = t,
      mode' = mode, composing' = composing, keepData,
    },
  }

  action step = any {
    begin, finish,
    nondet v = VALUES.oneOf() assignA(v),
    nondet v = VALUES.oneOf() assignB(v),
    nondet n = Set(4, 0).oneOf() transferBytes(n),
    nondet n = CONTAINERS.oneOf() freeze(n),
    nondet r = CONTAINERS.oneOf() nondet p = PRIMITIVES.oneOf() nondet c = Set(0, 3, 5).oneOf() measure(r, p, c),
  }

  val servedExact = not(lastOk) or lastServed == lastTruth
  val noFrozenRefold = refolds == 0
  val safety = servedExact and noFrozenRefold

  val reachedHit = hits > 0
  val reachedBoundFallback = lastOk and not(lastTruth.ok)

  // ---- Tests ----
  pure val ALL = Set("A", "B", "TOP")
  run frozenHitTest =
    // TOP's fold meets A (folded by the first call) at running count 1 and reuses it: no refold. The repeated TOP is a
    // root hit.
    initFrozen(FIXED, ALL).then(begin).then(measure("A", "syntax", 0)).then(measure("TOP", "syntax", 0))
      .then(measure("TOP", "syntax", 0))
      .expect(hits == 1 and refolds == 0 and lastServed.ok and safety)

  run boundFallsBackTest =
    // A at running count 0 is remembered (3 items); at running count 6 it would pass MAX_ITEMS: the full fold refuses.
    initFrozen(FIXED, ALL).then(begin).then(measure("A", "syntax", 0)).then(measure("A", "syntax", 6))
      .expect(not(lastTruth.ok) and servedExact and refolds == 0)

  run mutableIsRefoldedTest =
    initFrozen(FIXED, Set()).then(begin).then(measure("A", "syntax", 0)).then(assignA(200)).then(measure("A", "syntax", 0))
      .expect(hits == 0 and safety)

  run memoMutableServesStaleTest =
    initFrozen({ ...FIXED, memoMutable: true }, Set()).then(begin).then(measure("A", "syntax", 0)).then(assignA(200))
      .then(measure("A", "syntax", 0))
      .expect(not(servedExact))

  run skipBoundServesRefusedTest =
    initFrozen({ ...FIXED, skipBound: true }, ALL).then(begin).then(measure("A", "syntax", 0)).then(measure("A", "syntax", 6))
      .expect(not(servedExact))

  run sharePrimitiveServesOtherWidthTest =
    initFrozen({ ...FIXED, sharePrimitive: true }, ALL).then(begin).then(measure("A", "syntax", 0))
      .then(measure("A", "capacity", 0))
      .expect(not(servedExact))

  run outliveServesTransferredTest =
    initFrozen({ ...FIXED, outlive: true }, ALL).then(begin).then(measure("B", "syntax", 0)).then(finish)
      .then(transferBytes(0)).then(begin).then(measure("B", "syntax", 0))
      .expect(not(servedExact))

  run noMemoRefoldsTest =
    initFrozen({ ...FIXED, noMemo: true }, ALL).then(begin).then(measure("A", "syntax", 0)).then(measure("A", "syntax", 0))
      .expect(servedExact and not(noFrozenRefold))
}
