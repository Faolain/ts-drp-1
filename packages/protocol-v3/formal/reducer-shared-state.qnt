// Row 183 (owner decisions #29 and #30): a blueprint declared under the shared-state runtime profile (b1, in the
// governed blueprint artifact profile) takes the library's held state frozen, instead of a whole-state clone, and the
// library adopts what it returns by copying only the nodes the reducer made (b2 entry point; design note
// .logs/realtime-resume-2026-11-10/delta-program/design/reducer-clone.md).
//
// The state is two subtrees, a and b (small integers standing for their canonical values). An operation is applied by
// a reducer of one of nine behaviours, chosen per call:
//   pure      - returns a new a' = a + v and shares b (the honest, non-mutating reducer);
//   mutate    - writes a := a + v into its input, then returns that input (a mutating reducer);
//   retain    - like pure, but keeps a reference to the a' node it returned and later writes through it;
//   unstable  - returns an a' node whose reads differ (a getter or Proxy): the first read gives a + v, later reads a + 2v;
//   oversize  - returns a state whose canonical size is over the limit (the clone's decode refuses it);
//   introspect- branches on whether its input is frozen (a write caught in try/catch): a + v if frozen, else a + 2v;
//   dup       - returns one new node N in both positions (a' = b' = N);
//   identity  - branches on whether its input's two subtrees are one object: a + 2v if they are, else a + v.
//   drift     - returns a' = a + v as a value the codec does not round-trip stably (a string led by two U+FEFF: each
//               decode strips one), so every later clone of it reads one less (a + v - 1).
//
// The reference is the clone path under the same runtime profile: the reducer gets a fresh copy, frozen (the profile
// freezes the input on every path), the library keeps a canonical copy of what it returned (read once, so a node held
// twice comes back as two nodes), and an over-limit state or a throwing reducer is refused. The shared path (fix):
//   - the input is the held state, frozen: a write throws and the reducer is refused, as on the clone path;
//   - adoption copies every node the reducer made (read once) and keeps branded library nodes as they are;
//   - a node that the result holds in two positions is copied for the second one (the held state is always a tree);
//   - the size limit is checked on sizes computed for the new nodes and cached for the kept ones;
//   - a value the codec does not round-trip stably is never adopted: that state stays unbranded (the clone path's own
//     result), so the next call clones it, as the clone path does, at the cost of a whole-state copy.
// So a reducer that branches on frozenness or on node identity sees the same input on every path and every peer:
// the profile leaves it nothing to observe.
//
// Modes (mutants):
//   fix             - as above.
//   clone           - the pre-#29 rule: both clones every call. Safe; violates workBounded.
//   unfrozen        - the held state is handed over unfrozen: a mutating reducer changes it (violates isolation).
//   unfrozenClone   - the clone path does not freeze its copy for a shared-profile blueprint (the profile is not applied
//                     on every path): an introspecting reducer answers differently there (violates resultEqualsClone).
//   oldPeer         - mixed versions: a peer built before the shared-state runtime profile accepts the artifact
//                     instead of refusing it at preparation, and runs it on its clone path without the rule (an
//                     unfrozen copy): a mutating reducer succeeds there and is refused here (violates
//                     resultEqualsClone). The fix: the artifact declares the profile, and an old build refuses an
//                     unknown runtime profile before it runs anything, so it never holds a state for the room.
//   keepAlias       - adoption keeps a node the result holds twice: an identity-branching reducer then answers
//                     differently from a peer that decoded the same state (violates resultEqualsClone).
//   keepReducerNode - adoption keeps the reducer's own new node instead of copying it (violates isolation: a
//                     retained write later changes the held state).
//   trustUnbranded  - adoption treats an unbranded node as already adopted, so an unstable node is kept and read
//                     again later (violates resultEqualsClone).
//   staleSize       - the limit check reuses the cached size of a node the reducer replaced (violates
//                     resultEqualsClone: an over-limit state is accepted).
//   brandDrift      - adoption brands a value the codec does not round-trip stably (the once-decoded copy), so the
//                     next call hands the reducer that copy while the clone path hands it a second clone (violates
//                     resultEqualsClone).
//
// Invariants:
//   resultEqualsClone - the shared path's held state and refusals equal the clone path's after every step;
//   isolation         - the shared path's held state changes only when a call commits its adopted result;
//   workBounded       - copy work per call is at most the nodes the reducer made (1, or 2 when one is held twice),
//                       plus a whole-state copy (2) when the result or the input is not stable under the codec.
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
  var shAliased: bool          // the held state holds one node in both positions
  var committedA: int          // what the shared path last committed (isolation)
  var committedB: int
  // A retained reference from an earlier call: "none", "reducer" (the reducer's own node), "held" (a library node).
  var retained: str
  // An unstable node the shared path kept (trustUnbranded): it reads differently on a later read.
  var unstableKept: bool
  var unstableV: int
  // Whether each path's held a is a value that drifts under the codec (a later clone reads one less).
  var refDrifting: bool
  var shDrifting: bool
  var work: int
  var budget: int
  var calls: int
  var lastBehaviour: str

  // The canonical size of a state: one per unit of each subtree (any monotone measure will do).
  pure def stateSize(a: int, b: int): int = a + b

  action initWith(m: str): bool = all {
    mode' = m, refA' = 1, refB' = 1, refRefused' = 0, shA' = 1, shB' = 1, shRefused' = 0, shAliased' = false,
    committedA' = 1, committedB' = 1, retained' = "none", unstableKept' = false, unstableV' = 0, work' = 0,
    budget' = 0, calls' = 0, lastBehaviour' = "none", refDrifting' = false, shDrifting' = false,
  }
  action init = initWith("fix")
  action initClone = initWith("clone")
  action initUnfrozen = initWith("unfrozen")
  action initUnfrozenClone = initWith("unfrozenClone")
  action initOldPeer = initWith("oldPeer")
  action initKeepAlias = initWith("keepAlias")
  action initKeepReducerNode = initWith("keepReducerNode")
  action initTrustUnbranded = initWith("trustUnbranded")
  action initStaleSize = initWith("staleSize")
  action initBrandDrift = initWith("brandDrift")

  action callWith(behaviour: str, v: int): bool = {
    // Clone path: the reducer's answer from a frozen copy (unless the unfrozenClone mutant), read once.
    val refFrozen = mode != "unfrozenClone" and mode != "oldPeer"
    val refThrows = behaviour == "mutate" and refFrozen
    // The clone path clones its held state on every call: a drifting value reads one less.
    val refIn = if (refDrifting) refA - 1 else refA
    val refOutA = if (behaviour == "oversize") refIn + LIMIT
                  else if (behaviour == "introspect" and not(refFrozen)) refIn + 2 * v
                  else refIn + v
    val refOutB = if (behaviour == "dup") refOutA else refB
    val refOver = refThrows or stateSize(refOutA, refOutB) > LIMIT
    // Shared path.
    val shFrozen = mode != "unfrozen"
    val shThrows = behaviour == "mutate" and shFrozen
    // An unbranded (drifting) held value is cloned on the way in, as the clone path clones it; brandDrift kept it.
    val shRecloned = shDrifting and mode != "brandDrift"
    val shIn = if (shRecloned) shA - 1 else shA
    val shOutA = if (behaviour == "oversize") shIn + LIMIT
                 else if (behaviour == "introspect" and not(shFrozen)) shIn + 2 * v
                 else if (behaviour == "identity" and shAliased) shIn + 2 * v
                 else shIn + v
    val shOutB = if (behaviour == "dup") shOutA else shB
    // staleSize: the limit check uses the cached (old) sizes of the subtrees the reducer replaced.
    val checkedSize = if (mode == "staleSize") stateSize(shIn, shB) else stateSize(shOutA, shOutB)
    val shOver = shThrows or checkedSize > LIMIT
    // A drifting result (unless branded by the mutant) and a recloned input each cost a whole-state copy.
    val driftCopy = (if (behaviour == "drift" and mode != "brandDrift") 2 else 0) + (if (shRecloned) 2 else 0)
    val copied = (if (mode == "clone") 2 else if (behaviour == "dup" and mode != "keepAlias") 2 else 1) + driftCopy
    all {
      calls < 4,
      refA' = if (refOver) refA else refOutA,
      refB' = if (refOver) refB else refOutB,
      refRefused' = refRefused + (if (refOver) 1 else 0),
      // Unfrozen + mutate: the held a is written during the call, before the result is judged.
      shA' = if (shOver) (if (behaviour == "mutate" and not(shFrozen)) shOutA else shA) else shOutA,
      refDrifting' = if (refOver) refDrifting else behaviour == "drift",
      shDrifting' = if (shOver) shDrifting else behaviour == "drift",
      shB' = if (shOver) shB else shOutB,
      shRefused' = shRefused + (if (shOver) 1 else 0),
      shAliased' = if (shOver) shAliased else (behaviour == "dup" and mode == "keepAlias"),
      committedA' = if (shOver) committedA else shOutA,
      committedB' = if (shOver) committedB else shOutB,
      // The retained reference after this call.
      retained' = if (behaviour == "retain" and not(shOver))
                    (if (mode == "keepReducerNode") "held" else "reducer")
                  else retained,
      unstableKept' = (behaviour == "unstable" and mode == "trustUnbranded" and not(shOver)),
      unstableV' = v,
      work' = work + copied,
      budget' = budget + (if (behaviour == "dup") 2 else 1) + (if (behaviour == "drift") 2 else 0)
        + (if (shDrifting) 2 else 0),
      calls' = calls + 1,
      lastBehaviour' = behaviour,
      mode' = mode,
    }
  }
  action call = {
    nondet b = Set("pure", "mutate", "retain", "unstable", "oversize", "introspect", "dup", "identity", "drift").oneOf()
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
    shAliased' = shAliased, committedA' = committedA, committedB' = committedB, unstableV' = unstableV,
    work' = work, budget' = budget, calls' = calls, lastBehaviour' = "later", refDrifting' = refDrifting,
    shDrifting' = shDrifting,
  }
  action later = { nondet w = VS.oneOf() laterWith(w) }

  action stutter = all {
    mode' = mode, refA' = refA, refB' = refB, refRefused' = refRefused, shA' = shA, shB' = shB,
    shRefused' = shRefused, shAliased' = shAliased, committedA' = committedA, committedB' = committedB,
    retained' = retained, unstableKept' = unstableKept, unstableV' = unstableV, work' = work, budget' = budget,
    calls' = calls, lastBehaviour' = lastBehaviour, refDrifting' = refDrifting, shDrifting' = shDrifting,
  }
  action step = any { call, later, stutter }

  val resultEqualsClone = shA == refA and shB == refB and shRefused == refRefused
  val isolation = shA == committedA and shB == committedB
  val workBounded = work <= budget
  val safety = resultEqualsClone and isolation and workBounded

  // Witnesses (fix mode).
  val sharedTwice = calls >= 2 and work == calls
  val mutateRefused = lastBehaviour == "mutate" and shRefused >= 1
  val retainedHarmless = lastBehaviour == "later" and calls >= 1
  val oversizeRefused = shRefused >= 1
  val introspected = lastBehaviour == "introspect" and calls >= 1
  val dupCopied = lastBehaviour == "dup" and shA == shB and shA > 1 and not(shAliased)
  val identityChecked = lastBehaviour == "identity" and calls >= 2
  val driftRecloned = lastBehaviour != "drift" and calls >= 2 and not(shDrifting) and refA == shA and work > calls

  run fixPureTest = init.then(callWith("pure", 1)).then(callWith("pure", 2))
    .expect(safety and work == 2 and shA == 4)
  run fixMutateRefusedTest = init.then(callWith("mutate", 1))
    .expect(safety and work == 1 and shA == 1 and shRefused == 1)
  run fixRetainTest = init.then(callWith("retain", 1)).then(laterWith(2)).expect(safety and shA == 2)
  run fixUnstableTest = init.then(callWith("unstable", 1)).expect(safety and shA == 2 and not(unstableKept))
  run fixOversizeTest = init.then(callWith("oversize", 1)).expect(safety and shRefused == 1 and shA == 1)
  run fixIntrospectTest = init.then(callWith("introspect", 1)).expect(safety and shA == 2)
  run fixDupIdentityTest = init.then(callWith("dup", 1)).then(callWith("identity", 1))
    .expect(safety and shA == 3 and shB == 2 and not(shAliased) and work == 3)
  run cloneWorkTest = initClone.then(callWith("pure", 1)).expect(resultEqualsClone and not(workBounded))
  run unfrozenMutatedRefusedTest = initUnfrozen.then(callWith("pure", 2)).then(callWith("pure", 2))
    .then(callWith("mutate", 2)).expect(not(isolation))
  run unfrozenCloneTest = initUnfrozenClone.then(callWith("introspect", 1)).expect(not(resultEqualsClone))
  run oldPeerTest = initOldPeer.then(callWith("mutate", 1)).expect(not(resultEqualsClone))
  run keepAliasTest = initKeepAlias.then(callWith("dup", 1)).then(callWith("identity", 1))
    .expect(not(resultEqualsClone))
  run keepReducerNodeTest = initKeepReducerNode.then(callWith("retain", 1)).then(laterWith(2)).expect(not(isolation))
  run trustUnbrandedTest = initTrustUnbranded.then(callWith("unstable", 1)).then(laterWith(1))
    .expect(not(resultEqualsClone))
  // 1 -> 3 -> 5 -> 7: the third step is over the limit (7 + 1 > 6), but the stale size (5 + 1) passes it.
  // drift then pure: both paths clone the drifting value on the way in (1 -> 2, read as 1, -> 2).
  run fixDriftTest = init.then(callWith("drift", 1)).then(callWith("pure", 1))
    .expect(safety and shA == 2 and refA == 2 and not(shDrifting))
  run brandDriftTest = initBrandDrift.then(callWith("drift", 1)).then(callWith("pure", 1))
    .expect(not(resultEqualsClone))
  run staleSizeTest = initStaleSize.then(callWith("pure", 2)).then(callWith("pure", 2)).then(callWith("pure", 2))
    .expect(not(resultEqualsClone))
}
