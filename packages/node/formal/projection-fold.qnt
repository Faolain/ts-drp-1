// P1 (docs/realtime-latency/README.md row 181; docs/realtime-latency/tracks/51-p1-projection-fold): the room's
// projection after an accepted move is folded from the projection it last committed instead of re-projected from
// the epoch's authenticated base over every current-epoch operation (packages/node/src/v3-room.ts foldStaged/stage).
//
// The epoch's base is an integer; operations carry an order key (the room's projection order) and a value. The full
// projection folds apply over the base and every accepted operation in key order. apply is deliberately
// non-commutative, and refuses (throws, in the room) some (state, op) pairs: a refused op is dropped, exactly as the
// room's contained re-projection drops it. The room keeps the committed state S and the last folded key.
//   - A new op whose key is after the last folded key is one fold step on S.
//   - An op that sorts before it (a late concurrent arrival) replays from the base.
//   - A step that refuses replays from the base too: the full projection (and its contained re-projection)
//     decides what is dropped.
//   - An epoch change installs a new authenticated base (any value: a seal or a migration may differ from S) and
//     clears the carry.
//
// Modes:
//   fix               - as above.
//   full              - the pre-P1 rule: every move folds the base and all ops. Safe; violates applyBounded.
//   missOp            - a late op is dropped instead of replayed: violates incEqualsFull.
//   baseTwice         - a replay starts from S instead of the base (the base folded in twice): violates incEqualsFull.
//   appendLate        - a late op is applied at the end: violates incEqualsFull.
//   keepRefused       - a refused step's effect is kept in S: violates incEqualsFull.
//   carryAcrossEpoch  - an epoch change keeps S instead of the new base: violates incEqualsFull.
//
// Invariants:
//   incEqualsFull - after every move, S equals the full fold of the base and the accepted ops in key order;
//   applyBounded  - apply calls never exceed one per in-order accepted move plus a full replay per late or refused
//                   move.
module projectionFold {
  pure val KEYS = Set(1, 2, 3, 4)
  pure val VALUES = Set(1, 2)
  pure val BASES = Set(7, 10)
  pure val MOD = 97
  pure val MAX_MOVES = 4

  var mode: str
  var base: int
  // Accepted ops as a total function over KEYS: the value at a key, 0 when no op holds that key. A fixed-domain
  // function keeps the fold straight-line for Apalache (a set of pairs makes it fold over a symbolic set).
  var ops: int -> int
  var n: int                      // how many keys hold an op (the size of ops' support)
  var s: int
  var lastKey: int
  var applies: int
  var budget: int                 // the applies applyBounded allows
  var epoch: int

  // Refused when the state is divisible by 5 and the op's value is 2 (any deterministic rule will do).
  pure def refused(st: int, v: int): bool = st % 5 == 0 and v == 2
  // States stay in [0, MOD) and values are at most 2, so st * 3 + v < 3 * MOD and the reduction is two linear
  // comparisons (the same value as % MOD, without a symbolic modulus for the solver).
  pure def reduce(x: int): int = if (x >= 2 * MOD) x - 2 * MOD else if (x >= MOD) x - MOD else x
  pure def applyKeeping(st: int, v: int): int = reduce(st * 3 + v)
  pure def apply(st: int, v: int): int = if (refused(st, v)) st else applyKeeping(st, v)
  pure def applyAs(keeping: bool, st: int, v: int): int = if (keeping) applyKeeping(st, v) else apply(st, v)
  // Fold in key order over the bounded key range: one straight-line step per key that holds an op.
  pure val NONE: int -> int = KEYS.mapBy(_ => 0)
  pure def foldFrom(b: int, os: int -> int, keeping: bool): int =
    range(1, 5).foldl(b, (st, k) => if (os.get(k) > 0) applyAs(keeping, st, os.get(k)) else st)
  def full: int = foldFrom(base, ops, false)

  action initWith(m: str): bool = all {
    mode' = m, base' = 7, ops' = NONE, n' = 0, s' = 7, lastKey' = 0, applies' = 0, budget' = 0, epoch' = 0,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initMissOp = initWith("missOp")
  action initBaseTwice = initWith("baseTwice")
  action initAppendLate = initWith("appendLate")
  action initKeepRefused = initWith("keepRefused")
  action initCarryAcrossEpoch = initWith("carryAcrossEpoch")

  action acceptWith(k: int, v: int): bool = all {
    n < MAX_MOVES, ops.get(k) == 0,
    val nextOps = ops.set(k, v)
    val nextCount = n + 1
    val keeping = mode == "keepRefused"
    val inOrder = k > lastKey
    // The room folds only an in-order op whose step does not refuse; keepRefused never sees the refusal.
    val stepRefused = refused(s, v) and not(keeping)
    val folds = inOrder and not(stepRefused)
    all {
      ops' = nextOps,
      n' = nextCount,
      lastKey' = if (k > lastKey) k else lastKey,
      if (mode == "full") all { s' = foldFrom(base, nextOps, false), applies' = applies + nextCount }
      else if (folds) all { s' = applyAs(keeping, s, v), applies' = applies + 1 }
      else if (inOrder) all { s' = foldFrom(base, nextOps, keeping), applies' = applies + 1 + nextCount }
      else if (mode == "missOp") all { s' = s, applies' = applies }
      else if (mode == "appendLate") all { s' = applyAs(keeping, s, v), applies' = applies + 1 }
      else if (mode == "baseTwice") all { s' = foldFrom(s, nextOps, keeping), applies' = applies + nextCount }
      else all { s' = foldFrom(base, nextOps, keeping), applies' = applies + nextCount },
      budget' = if (folds) budget + 1 else if (inOrder) budget + 1 + nextCount else budget + nextCount,
    },
    mode' = mode, base' = base, epoch' = epoch,
  }
  action accept = { nondet k = KEYS.oneOf() nondet v = VALUES.oneOf() acceptWith(k, v) }

  // An epoch change: a new authenticated base, no current-epoch ops, and the carry cleared.
  action newEpochWith(b: int): bool = all {
    epoch < 1,
    base' = b, ops' = NONE, n' = 0, lastKey' = 0, epoch' = epoch + 1,
    s' = if (mode == "carryAcrossEpoch") s else b,
    applies' = applies, budget' = budget, mode' = mode,
  }
  action newEpoch = { nondet b = BASES.oneOf() newEpochWith(b) }
  action stutter = all {
    mode' = mode, base' = base, ops' = ops, n' = n, s' = s, lastKey' = lastKey, applies' = applies, budget' = budget,
    epoch' = epoch,
  }
  action step = any { accept, newEpoch, stutter }

  val incEqualsFull = s == full
  val applyBounded = applies <= budget
  val safety = incEqualsFull and applyBounded

  // Witnesses (each must be reachable in fix mode): a fold step, a late replay, a refused step, an epoch change.
  val foldedThree = n >= 3 and applies == n
  val lateReplayed = KEYS.exists(k => ops.get(k) > 0 and k < lastKey) and applies > n
  val refusedDropped = KEYS.exists(k => ops.get(k) == 2) and s == full and foldFrom(base, ops, true) != full
  val epochChanged = epoch == 1 and base != 7 and n >= 1

  run fixInOrderTest = init.then(acceptWith(1, 1)).then(acceptWith(2, 2)).then(acceptWith(3, 1))
    .expect(incEqualsFull and applies == 3 and applyBounded)
  run fixLateArrivalReplaysTest = init.then(acceptWith(1, 1)).then(acceptWith(3, 2)).then(acceptWith(2, 1))
    .expect(incEqualsFull and applies == 5 and applyBounded)
  run fullAppliesEverythingTest = initFull.then(acceptWith(1, 1)).then(acceptWith(2, 2)).then(acceptWith(3, 1))
    .expect(incEqualsFull and not(applyBounded))
  run missOpTest = initMissOp.then(acceptWith(1, 1)).then(acceptWith(3, 2)).then(acceptWith(2, 1)).expect(not(incEqualsFull))
  run baseTwiceTest = initBaseTwice.then(acceptWith(2, 1)).then(acceptWith(1, 1)).expect(not(incEqualsFull))
  run appendLateTest = initAppendLate.then(acceptWith(1, 1)).then(acceptWith(3, 2)).then(acceptWith(2, 1))
    .expect(not(incEqualsFull))
  // base 7 -> (1, 2): 23 -> (2, 1): 70, divisible by 5 -> (3, 2) is refused (the full fold stays 70); keepRefused
  // applies it anyway (18).
  run keepRefusedTest = initKeepRefused.then(acceptWith(1, 2)).then(acceptWith(2, 1)).then(acceptWith(3, 2))
    .expect(full == 70 and s == 18 and not(incEqualsFull))
  // The refused step replays in full (1 refused step + 3 replayed applies) and stays equal to the full fold.
  run fixRefusedStepReplaysTest = init.then(acceptWith(1, 2)).then(acceptWith(2, 1)).then(acceptWith(3, 2))
    .expect(full == 70 and incEqualsFull and applies == 6 and applyBounded)
  run fixEpochChangeTest = init.then(acceptWith(1, 1)).then(newEpochWith(10)).then(acceptWith(1, 1))
    .expect(incEqualsFull and s == 31 and applyBounded)
  run carryAcrossEpochTest = initCarryAcrossEpoch.then(acceptWith(1, 1)).then(newEpochWith(10)).then(acceptWith(1, 1))
    .expect(not(incEqualsFull))
}
