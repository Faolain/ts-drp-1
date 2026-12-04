// Row 183 (owner decision #29): an opted-in blueprint reducer takes the library's held state frozen, instead of a
// whole-state clone, and the library adopts what it returns by copying only the nodes the reducer made
// (proposed, not built: owner decision pending on the design note's section 5 options; design note
// .logs/realtime-resume-2026-11-10/delta-program/design/reducer-clone.md).
//
// The state is two subtrees, a and b (small integers standing for their canonical values). An operation is applied by
// a reducer of one of five behaviours, chosen per call:
//   pure    - returns a new a' = a + v and shares b (the honest, non-mutating reducer);
//   mutate  - writes a := a + v into its input, then returns that input (a mutating reducer);
//   retain  - like pure, but keeps a reference to the a' node it returned and later writes through it;
//   unstable- returns an a' node whose reads differ (a getter or Proxy): the first read gives a + v, later reads a + 2v;
//   oversize- returns a state whose canonical size is over the limit (the clone's decode refuses it).
// The reference is today's clone path: the reducer gets a fresh copy, the library keeps a canonical copy of what it
// returned (read once), and an over-limit state is refused. The shared path (fix):
//   - the input is the held state, frozen: a write throws, and a throwing call is re-run on the clone path;
//   - adoption copies every node the reducer made (read once) and keeps branded library nodes as they are;
//   - the size limit is checked on sizes computed for the new nodes and cached for the kept ones.
//
// Modes (mutants):
//   fix             - as above.
//   clone           - the pre-#29 rule: both clones every call. Safe; violates workBounded.
//   unfrozen        - the held state is handed over unfrozen: a mutating reducer changes it (violates isolation).
//   keepReducerNode - adoption keeps the reducer's own new node instead of copying it (violates isolation: a
//                     retained write later changes the held state).
//   trustUnbranded  - adoption treats an unbranded node as already adopted, so an unstable node is kept and read
//                     again later (violates resultEqualsClone).
//   staleSize       - the limit check reuses the cached size of a node the reducer replaced (violates
//                     resultEqualsClone: an over-limit state is accepted).
//
// Invariants:
//   resultEqualsClone - the shared path's held state and refusals equal the clone path's after every step;
//   isolation         - the shared path's held state changes only when a call commits its adopted result;
//   workBounded       - copy work per call is at most the nodes the reducer made (1) plus a clone fallback when the
//                       reducer threw on the frozen input (2 subtrees).
module reducerSharedState {
  pure val LIMIT = 6
  pure val VS = Set(1, 2)

  var mode: str
  // Clone path (the reference).
  var refA: int
  var refB: int
  var refRefused: int
  // Shared path.
  var shA: int
  var shB: int
  var shRefused: int
  var committedA: int          // what the shared path last committed (isolation)
  var committedB: int
  // A retained reference from an earlier call: "none", "reducer" (the reducer's own node), "held" (a library node).
  var retained: str
  // An unstable node the shared path kept (trustUnbranded): it reads differently on a later read.
  var unstableKept: bool
  var unstableV: int
  var work: int
  var budget: int
  var calls: int
  var lastBehaviour: str

  // The canonical size of a state: one per unit of each subtree (any monotone measure will do).
  pure def stateSize(a: int, b: int): int = a + b

  action initWith(m: str): bool = all {
    mode' = m, refA' = 1, refB' = 1, refRefused' = 0, shA' = 1, shB' = 1, shRefused' = 0, committedA' = 1,
    committedB' = 1, retained' = "none", unstableKept' = false, unstableV' = 0, work' = 0, budget' = 0, calls' = 0,
    lastBehaviour' = "none",
  }
  action init = initWith("fix")
  action initClone = initWith("clone")
  action initUnfrozen = initWith("unfrozen")
  action initKeepReducerNode = initWith("keepReducerNode")
  action initTrustUnbranded = initWith("trustUnbranded")
  action initStaleSize = initWith("staleSize")

  action callWith(behaviour: str, v: int): bool = {
    // Clone path: the reducer's answer from a copy, read once, refused over the limit.
    val outA = if (behaviour == "oversize") refA + LIMIT else refA + v
    val refOver = stateSize(outA, refB) > LIMIT
    // Shared path.
    val frozen = mode != "unfrozen"
    // A mutating reducer throws on a frozen input, and the call re-runs on the clone path (same answer as the
    // reference). Unfrozen, its write lands in the held state before it returns.
    val fellBack = behaviour == "mutate" and frozen
    val shOutA = if (behaviour == "oversize") shA + LIMIT else shA + v
    // staleSize: the limit check uses the cached (old) size of subtree a.
    val checkedSize = if (mode == "staleSize") stateSize(shA, shB) else stateSize(shOutA, shB)
    val shOver = checkedSize > LIMIT
    val copied = if (mode == "clone" or fellBack) 2 else 1
    all {
      calls < 4,
      refA' = if (refOver) refA else outA,
      refB' = refB,
      refRefused' = refRefused + (if (refOver) 1 else 0),
      // Unfrozen + mutate: the held a is written during the call; the commit then keeps it (no clone of input).
      shA' = if (shOver) (if (behaviour == "mutate" and not(frozen)) shOutA else shA) else shOutA,
      shB' = shB,
      shRefused' = shRefused + (if (shOver) 1 else 0),
      committedA' = if (shOver) committedA else shOutA,
      committedB' = shB,
      // The retained reference after this call.
      retained' = if (behaviour == "retain" and not(shOver))
                    (if (mode == "keepReducerNode") "held" else "reducer")
                  else retained,
      unstableKept' = (behaviour == "unstable" and mode == "trustUnbranded" and not(shOver)),
      unstableV' = v,
      work' = work + copied,
      budget' = budget + (if (fellBack) 2 else 1),
      calls' = calls + 1,
      lastBehaviour' = behaviour,
      mode' = mode,
    }
  }
  action call = {
    nondet b = Set("pure", "mutate", "retain", "unstable", "oversize").oneOf()
    nondet v = VS.oneOf()
    callWith(b, v)
  }

  // Between calls: the reducer writes through a reference it retained, and an unstable node the library kept is
  // read again (its later reads differ).
  action laterWith(w: int): bool = all {
    retained != "none" or unstableKept,
    shA' = if (retained == "held") shA + w else if (unstableKept) shA + unstableV else shA,
    retained' = "none", unstableKept' = false,
    mode' = mode, refA' = refA, refB' = refB, refRefused' = refRefused, shB' = shB, shRefused' = shRefused,
    committedA' = committedA, committedB' = committedB, unstableV' = unstableV, work' = work, budget' = budget,
    calls' = calls, lastBehaviour' = "later",
  }
  action later = { nondet w = VS.oneOf() laterWith(w) }

  action stutter = all {
    mode' = mode, refA' = refA, refB' = refB, refRefused' = refRefused, shA' = shA, shB' = shB,
    shRefused' = shRefused, committedA' = committedA, committedB' = committedB, retained' = retained,
    unstableKept' = unstableKept, unstableV' = unstableV, work' = work, budget' = budget, calls' = calls,
    lastBehaviour' = lastBehaviour,
  }
  action step = any { call, later, stutter }

  val resultEqualsClone = shA == refA and shB == refB and shRefused == refRefused
  val isolation = shA == committedA and shB == committedB
  val workBounded = work <= budget
  val safety = resultEqualsClone and isolation and workBounded

  // Witnesses (fix mode).
  val sharedTwice = calls >= 2 and work == calls
  val mutateFellBack = lastBehaviour == "mutate" and work >= calls + 1
  val retainedHarmless = lastBehaviour == "later" and calls >= 1
  val oversizeRefused = shRefused >= 1

  run fixPureTest = init.then(callWith("pure", 1)).then(callWith("pure", 2))
    .expect(safety and work == 2 and shA == 4)
  run fixMutateFallsBackTest = init.then(callWith("mutate", 1)).expect(safety and work == 2 and shA == 2)
  run fixRetainTest = init.then(callWith("retain", 1)).then(laterWith(2)).expect(safety and shA == 2)
  run fixUnstableTest = init.then(callWith("unstable", 1)).expect(safety and shA == 2 and not(unstableKept))
  run fixOversizeTest = init.then(callWith("oversize", 1)).expect(safety and shRefused == 1 and shA == 1)
  run cloneWorkTest = initClone.then(callWith("pure", 1)).expect(resultEqualsClone and not(workBounded))
  run unfrozenMutatedRefusedTest = initUnfrozen.then(callWith("pure", 2)).then(callWith("pure", 2))
    .then(callWith("mutate", 2)).expect(not(isolation))
  run keepReducerNodeTest = initKeepReducerNode.then(callWith("retain", 1)).then(laterWith(2)).expect(not(isolation))
  run trustUnbrandedTest = initTrustUnbranded.then(callWith("unstable", 1)).then(laterWith(1))
    .expect(not(resultEqualsClone))
  // 1 -> 3 -> 5 -> 7: the third step is over the limit (7 + 1 > 6), but the stale size (5 + 1) passes it.
  run staleSizeTest = initStaleSize.then(callWith("pure", 2)).then(callWith("pure", 2)).then(callWith("pure", 2))
    .expect(not(resultEqualsClone))
}
