module projectionOrderDelta {
  // Incremental application projection order of one plane (delta program S5,
  // decision row 129; packages/node/src/v3-live.ts readV3ApplicationProjectionOrder
  // and packages/compaction/src/linearize.ts topologicalOrder). Related models:
  // packages/protocol-v3/formal/current-fence-projection.qnt and
  // source-age-projection.qnt (what the projection keeps), not its order.
  //
  // The order of an epoch graph is its minimum-hash Kahn order: the anchor first,
  // then repeatedly the smallest hash whose dependencies are all placed. The
  // derivation also validates every vertex (its canonical domain, kind, scope,
  // dependencies) and checks that each vertex's direct dependencies are pairwise
  // causally unrelated (the antichain rule); any failure refuses the order.
  //
  // A move appends one vertex v that no vertex depends on (a sink: dependencies
  // name only vertices already in the graph). The incremental derivation keeps
  // the previous order and, for v alone: validates v, checks v's dependencies
  // pairwise, and inserts v at the first position k after its last dependency p
  // whose vertex hashes above v (or at the end). Why that is the Kahn order: v
  // becomes ready right after p is placed and never makes another vertex ready;
  // from then on min-Kahn places v exactly when v is below every other ready
  // vertex, i.e. before the first later vertex of the old order above v. A sink
  // changes no ancestry among the old vertices, so their antichain verdicts and
  // validation stand. A refused order is always derived again in full.
  //
  // Hashes are the vertex ids 0..5 (0 is the anchor); vertices arrive in any
  // order of ids, so arrival order and hash order differ.
  //
  // Memos observed side by side (each answers the same reads):
  //  - delta:    insert after p at the first larger hash          -> SOUND
  //  - append:   always appends v                                 -> BROKEN
  //  - next:     inserts v right after p                          -> BROKEN
  //  - unchecked: never checks v's dependencies pairwise          -> BROKEN
  //  - unvalidated: never validates v                             -> BROKEN
  pure val IDS = Set(1, 2, 3, 4, 5)
  pure val N = 6

  type Graph = int -> Set[int]

  var graph: Graph
  // Vertices whose own validation fails (arbitrary, chosen at arrival).
  var invalid: Set[int]
  var deltaOrder: List[int]
  var deltaOk: bool
  var deltaValidated: Set[int]
  var appendOrder: List[int]
  var nextOrder: List[int]
  var uncheckedOk: bool
  var unvalidatedOk: bool

  // Ancestors of v (all vertices reachable through dependencies), by N rounds of closure.
  pure def ancestors(g: Graph, v: int): Set[int] =
    0.to(N).fold(g.get(v), (acc, _) => acc.union(acc.fold(Set(), (s, a) => s.union(g.get(a)))))
  pure def related(g: Graph, a: int, b: int): bool =
    a == b or ancestors(g, a).contains(b) or ancestors(g, b).contains(a)
  pure def depsAntichain(g: Graph, v: int): bool =
    g.get(v).forall(a => g.get(v).forall(b => a == b or not(related(g, a, b))))

  // Minimum-hash Kahn order of the whole graph.
  pure def kahnMin(g: Graph): List[int] = {
    val placed = 0.to(N).fold(List(), (order, _) => {
      val done = order.foldl(Set(), (s, x) => s.union(Set(x)))
      val ready = g.keys().filter(x => not(done.contains(x)) and g.get(x).subseteq(done))
      if (ready == Set()) order else order.append(ready.fold(N, (m, x) => if (x < m) x else m))
    })
    placed
  }
  // The full derivation: the order when every vertex is valid and every antichain holds.
  pure def fullOk(g: Graph, bad: Set[int]): bool =
    g.keys().forall(x => not(bad.contains(x)) and depsAntichain(g, x))

  pure def indexOf(order: List[int], x: int): int =
    order.indices().fold(-1, (found, i) => if (order[i] == x) i else found)
  pure def lastDep(order: List[int], deps: Set[int]): int =
    deps.fold(-1, (m, d) => { val i = indexOf(order, d) if (i > m) i else m })
  pure def insertAt(order: List[int], k: int, v: int): List[int] =
    order.slice(0, k).append(v).concat(order.slice(k, order.length()))
  // The delta rule: the first position after p whose vertex hashes above v, else the end.
  pure def deltaInsert(order: List[int], deps: Set[int], v: int): List[int] = {
    val p = lastDep(order, deps)
    val later = order.indices().filter(i => i > p and order[i] > v)
    val k = later.fold(order.length(), (m, i) => if (i < m) i else m)
    insertAt(order, k, v)
  }
  pure def nextInsert(order: List[int], deps: Set[int], v: int): List[int] =
    insertAt(order, lastDep(order, deps) + 1, v)

  // Application ranks exclude the anchor. Width 2 reaches promotion and repeated
  // splits in this small graph. Block IDs are stable but are not ordered by rank.
  pure val WIDTH = 2
  type Ranks = { slots: int -> int, starts: int -> int }
  var ranks: Ranks

  pure def flat(order: List[int]): Ranks =
    { slots: order.indices().fold(Map(), (m, i) => m.put(order[i], i)), starts: Map() }
  pure def rank(r: Ranks, v: int): int = {
    val slot = r.slots.get(v)
    if (r.starts.keys() == Set()) slot else r.starts.get(slot / WIDTH) + (slot % WIDTH)
  }
  pure def updateRanks(r: Ranks, old: List[int], grown: List[int], v: int): Ranks = {
    val at = indexOf(grown, v)
    val n = old.length()
    if (r.starts.keys() == Set() and n - at < WIDTH) flat(grown)
    else {
      // Promotion leaves every old slot untouched. Select the displaced vertex's
      // block (last block for append) and advance each later block start once.
      val starts = if (r.starts.keys() != Set()) r.starts
        else old.indices().map(i => i / WIDTH).mapBy(id => id * WIDTH)
      val id = r.slots.get(old[if (at == n) n - 1 else at]) / WIDTH
      val first = starts.get(id)
      val later = starts.keys().filter(j => starts.get(j) > first)
      val shifted = starts.keys().mapBy(j => starts.get(j) + (if (later.contains(j)) 1 else 0))
      val end = later.fold(n + 1, (m, j) => if (shifted.get(j) < m) shifted.get(j) else m)
      val split = end - first > WIDTH
      val right = first + WIDTH / 2
      val rightId = starts.keys().size()
      val slots = grown.indices().fold(r.slots, (m, i) =>
        if (i >= end) m
        else if (split and i >= right) m.put(grown[i], rightId * WIDTH + i - right)
        else if (i >= at) m.put(grown[i], id * WIDTH + i - first)
        else m)
      { slots: slots, starts: if (split) shifted.put(rightId, right) else shifted }
    }
  }

  action init = all {
    ranks' = flat(List()),
    graph' = Map(0 -> Set()),
    invalid' = Set(),
    deltaOrder' = List(0), deltaOk' = true, deltaValidated' = Set(0),
    appendOrder' = List(0), nextOrder' = List(0),
    uncheckedOk' = true, unvalidatedOk' = true,
  }

  // One move appends v with nonempty dependencies among the present vertices.
  action appendVertex(v: int, deps: Set[int], bad: bool): bool = {
    val g2 = graph.put(v, deps)
    val bad2 = if (bad) invalid.union(Set(v)) else invalid
    val full = fullOk(g2, bad2)
    val grown = if (deltaOk) deltaInsert(deltaOrder, deps, v) else kahnMin(g2)
    all {
      not(graph.keys().contains(v)), deps != Set(), deps.subseteq(graph.keys()),
      graph' = g2,
      invalid' = bad2,
      // A refused memo is derived again in full; otherwise only v is judged.
      deltaOk' = if (deltaOk) not(bad) and depsAntichain(g2, v) else full,
      deltaOrder' = grown,
      ranks' = if (deltaOk) updateRanks(ranks, deltaOrder.tail(), grown.tail(), v) else flat(grown.tail()),
      deltaValidated' = if (deltaOk) deltaValidated.union(Set(v)) else g2.keys(),
      appendOrder' = appendOrder.append(v),
      nextOrder' = nextInsert(nextOrder, deps, v),
      uncheckedOk' = if (uncheckedOk) not(bad) else full,
      unvalidatedOk' = if (unvalidatedOk) depsAntichain(g2, v) else full,
    }
  }

  // Every id used: the epoch is complete and nothing changes.
  action complete = all {
    IDS.subseteq(graph.keys()),
    graph' = graph, invalid' = invalid, ranks' = ranks,
    deltaOrder' = deltaOrder, deltaOk' = deltaOk, deltaValidated' = deltaValidated,
    appendOrder' = appendOrder, nextOrder' = nextOrder,
    uncheckedOk' = uncheckedOk, unvalidatedOk' = unvalidatedOk,
  }

  action step = any {
    nondet v = IDS.oneOf()
    nondet deps = graph.keys().powerset().oneOf()
    nondet bad = Set(false, false, true).oneOf()
    appendVertex(v, deps, bad),
    complete,
  }

  // The delta memo answers exactly the full derivation.
  val deltaIsKahn = deltaOrder == kahnMin(graph)
  val deltaOkIsFull = deltaOk == fullOk(graph, invalid)
  val deltaValidatedAll = deltaValidated == graph.keys()
  val ranksExact = ranks.slots.keys() == graph.keys().exclude(Set(0)) and
    deltaOrder.tail().indices().forall(i => rank(ranks, deltaOrder.tail()[i]) == i)
  val safety = deltaIsKahn and deltaOkIsFull and deltaValidatedAll and ranksExact
  // Broken memos.
  val appendIsKahn = appendOrder == kahnMin(graph)
  val nextIsKahn = nextOrder == kahnMin(graph)
  val uncheckedIsFull = uncheckedOk == fullOk(graph, invalid)
  val unvalidatedIsFull = unvalidatedOk == fullOk(graph, invalid)
  // Witnesses (violated by simulation: the states are reachable).
  val reachedMiddleInsert = not(deltaOk and deltaOrder != appendOrder)
  val reachedRefusal = not(not(deltaOk) and graph.keys().size() > 2)

  run middleInsertTest = init.then(appendVertex(3, Set(0), false)).then(appendVertex(1, Set(0), false))
    .expect(deltaOrder == List(0, 1, 3) and deltaIsKahn and appendOrder == List(0, 3, 1) and not(appendIsKahn))
    // Insert into the first of two full blocks. Promotion and split coincide, so
    // the new block (id 2) must precede the shifted block (id 1).
    .then(appendVertex(4, Set(0), false)).then(appendVertex(5, Set(0), false))
    .then(appendVertex(2, Set(0), false))
    .expect(ranksExact and ranks.starts == Map(0 -> 0, 1 -> 3, 2 -> 1))
  run afterLastDependencyTest = init.then(appendVertex(5, Set(0), false)).then(appendVertex(2, Set(5), false))
    .expect(deltaOrder == List(0, 5, 2) and deltaIsKahn)
  run nextIsBrokenTest = init.then(appendVertex(1, Set(0), false)).then(appendVertex(4, Set(0), false))
    .then(appendVertex(2, Set(0), false))
    .expect(deltaOrder == List(0, 1, 2, 4) and nextOrder == List(0, 2, 4, 1) and not(nextIsKahn) and deltaIsKahn)
  run relatedDependenciesRefusedTest = init.then(appendVertex(1, Set(0), false)).then(appendVertex(2, Set(0, 1), false))
    .expect(not(deltaOk) and deltaOkIsFull and uncheckedOk and not(uncheckedIsFull))
  run invalidVertexRefusedTest = init.then(appendVertex(1, Set(0), true))
    .expect(not(deltaOk) and deltaOkIsFull and unvalidatedOk and not(unvalidatedIsFull))
}
