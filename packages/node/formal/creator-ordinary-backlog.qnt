// -*- mode: Bluespec; -*-
// The creator's ordinary (incremental) quote over a backlog of pending received appends (delta
// program A1b, decision row 130; packages/node/src/v3-live.ts sealCreatorOrdinaryIssuanceRuntime,
// packages/node/src/creator-close.ts prepareCreatorIncrementalIssuanceMaintenanceQuote and the
// ordinary runtime capacity widths). Builds on creator-pending-ingress-census.qnt (pending roots are
// carried in the census at their retained charge).
//
// During a split ordinary lull (row 118), moves that arrive during a step queue as pending ingress
// and drain after it. Before this slice, the ordinary seal required the backlog to be empty for a
// local issue, or to hold only the append being quoted for a received one; a quote with any other
// backlog took the full (cold) composition. Option A: the ordinary seal and sizing take a backlog of k
// pending received appends.
//
// The full composition charges the census: a base, the pending roots' array (its header and every
// root at its retained width) and the quoted move's own row. The ordinary quote adds the backlog to
// the single-append form: the header of the k-root array and the sum of the k roots' single-append
// widths. Its bound must equal the full composition's charge exactly, so it refuses exactly when the
// full composition would. The hold captures the backlog it sized; any change to the backlog before
// the effect (a drain admitting the head, a new arrival: a foreign commit to the runtime) makes the
// hold stale, and the effect refuses (the caller quotes again).
//
// Abstraction: appends have ids 1..4 and widths 1..3; at most 3 pending (the pending bound); the
// header of the roots array is 1 byte below 3 roots and 2 bytes from 3 (a varuint width step). The
// quoted move is local (self = 0, its own row width given) or a pending received append (self = its
// id; its row is its width).
//
// Modes (each quote answers both the ordinary bound and the full composition's charge):
//   fix     - header(k) + the sum over the k pending roots, once each; the hold rechecks its backlog.
//   double  - BROKEN: a received quote counts its own append twice (as the quoted append and as a
//             backlog root).
//   drop    - BROKEN: the single-append form: only the quoted append's root is counted, the rest of
//             the backlog not at all.
//   header  - BROKEN: the header is taken as the single-append header whatever k is.
//   stale   - BROKEN: the effect reuses the quote after the backlog changed (no recheck), so a drain
//             or arrival between quote and effect is not charged.
//   cold    - pre-fix: any backlog other than the quoted append takes the full composition (exact,
//             but not the ordinary path: violates backlogOrdinary).
module creatorOrdinaryBacklog {
  pure val IDS = Set(1, 2, 3, 4)
  pure val WIDTHS = Set(1, 2, 3)
  pure val MAX_PENDING = 3
  pure val CAP = 10
  pure val BASE = 1

  type Pending = {id: int, w: int}
  type Quote = {present: bool, self: int, selfW: int, snapshot: List[Pending], charge: int, refused: bool, ordinary: bool}

  var mode: str
  var pending: List[Pending]
  var used: Set[int]
  var quote: Quote
  var quoted: bool
  var lastFull: int
  var committed: bool
  var commitCharge: int        // the full composition's charge of the state the effect commits on
  var commitRefused: bool      // whether the full composition refuses that state

  pure val NO_QUOTE: Quote = {present: false, self: 0, selfW: 0, snapshot: List(), charge: 0, refused: false, ordinary: false}

  pure def header(k: int): int = if (k == 0) 0 else if (k < 3) 1 else 2
  pure def sumW(l: List[Pending]): int = l.foldl(0, (acc, p) => acc + p.w)
  pure def ids(l: List[Pending]): Set[int] = l.indices().map(i => l[i].id)
  // The full composition's charge: base, the roots array, the quoted move's own row.
  pure def full(l: List[Pending], selfW: int): int = BASE + header(l.length()) + sumW(l) + selfW
  // The single-append form (pre-fix ordinary bound): no root, or only the quoted append's root.
  pure def single(l: List[Pending], self: int, selfW: int): int =
    if (self == 0) BASE + selfW else BASE + header(1) + selfW + selfW
  // The ordinary bound in each mode.
  pure def ordinaryBound(m: str, l: List[Pending], self: int, selfW: int): int =
    if (m == "double" and self != 0) BASE + header(l.length()) + sumW(l) + selfW + selfW
    else if (m == "drop") single(l, self, selfW)
    else if (m == "header") BASE + (if (l.length() == 0) 0 else header(1)) + sumW(l) + selfW
    else BASE + header(l.length()) + sumW(l) + selfW
  // Pre-fix: the ordinary seal takes no backlog beyond the quoted append.
  pure def sealAccepts(m: str, l: List[Pending], self: int): bool =
    if (m == "cold") (if (self == 0) l.length() == 0 else l.length() == 1) else true

  action initMode(m: str): bool = all {
    mode' = m, pending' = List(), used' = Set(), quote' = NO_QUOTE, quoted' = false, lastFull' = 0,
    committed' = false, commitCharge' = 0, commitRefused' = false,
  }
  action init = initMode("fix")
  action initDouble = initMode("double")
  action initDrop = initMode("drop")
  action initHeader = initMode("header")
  action initStale = initMode("stale")
  action initCold = initMode("cold")

  action unchangedQuoteState = all {
    quoted' = false, lastFull' = lastFull, committed' = false, commitCharge' = commitCharge, commitRefused' = commitRefused,
  }

  // A received append arrives and queues behind the step (pending ingress).
  action arrive(id: int, w: int): bool = all {
    not(used.contains(id)), pending.length() < MAX_PENDING,
    pending' = pending.append({id: id, w: w}), used' = used.union(Set(id)),
    mode' = mode, quote' = quote, unchangedQuoteState,
  }

  // The drain admits the head of the backlog (a commit the held quote did not make).
  action drain: bool = all {
    pending.length() > 0,
    pending' = pending.slice(1, pending.length()),
    mode' = mode, used' = used, quote' = quote, unchangedQuoteState,
  }

  // The creator quotes a move: a local issue (self 0, its row width) or a pending received append.
  action quoteMove(self: int, selfW: int): bool = {
    val ok = if (self == 0) WIDTHS.contains(selfW) else ids(pending).contains(self) and
      pending.select(p => p.id == self).foldl(0, (acc, p) => acc + p.w) == selfW
    val charge = full(pending, selfW)
    val accepts = sealAccepts(mode, pending, self)
    val bound = if (accepts) ordinaryBound(mode, pending, self, selfW) else charge
    all {
      ok,
      quote' = {present: true, self: self, selfW: selfW, snapshot: pending, charge: bound, refused: bound > CAP, ordinary: accepts},
      quoted' = true, lastFull' = charge,
      mode' = mode, pending' = pending, used' = used,
      committed' = false, commitCharge' = commitCharge, commitRefused' = commitRefused,
    }
  }

  // The effect of an admitted quote. The fix's hold rechecks that the backlog is the one it sized.
  action commit: bool = all {
    quote.present, not(quote.refused),
    mode == "stale" or quote.snapshot == pending,
    quote.self == 0 or ids(pending).contains(quote.self),
    commitCharge' = full(pending, quote.selfW), commitRefused' = full(pending, quote.selfW) > CAP,
    committed' = true,
    pending' = if (quote.self == 0) pending else pending.select(p => p.id != quote.self),
    quote' = NO_QUOTE, quoted' = false, lastFull' = lastFull,
    mode' = mode, used' = used,
  }

  action step = {
    nondet id = IDS.oneOf()
    nondet w = WIDTHS.oneOf()
    nondet self = IDS.union(Set(0)).oneOf()
    any { arrive(id, w), drain, quoteMove(self, w), commit }
  }

  // The ordinary bound equals the full composition's charge, so it refuses exactly when the full
  // composition would.
  val boundExact = quoted implies (quote.charge == lastFull and quote.refused == (lastFull > CAP))
  // No effect commits on a state the full composition refuses.
  val commitSound = committed implies not(commitRefused)
  val safety = boundExact and commitSound
  // The delta: a quote over a backlog takes the ordinary path (pre-fix: the full composition).
  val backlogOrdinary = (quoted and quote.snapshot.length() >= 2) implies quote.ordinary
  // Witnesses (violated in simulation: reachable).
  val reachedBacklogQuote = not(quoted and mode == "fix" and quote.snapshot.length() >= 2 and not(quote.refused))
  val reachedBacklogCommit = not(committed and mode == "fix" and commitCharge > BASE + 4)

  run fixBacklogOfThreeTest =
    init.then(arrive(1, 3)).then(arrive(2, 2)).then(arrive(3, 1)).then(quoteMove(0, 2))
      .expect(boundExact and quote.charge == 1 + 2 + 6 + 2 and quote.ordinary)
  run fixReceivedInBacklogTest =
    init.then(arrive(1, 2)).then(arrive(2, 3)).then(quoteMove(2, 3)).then(commit)
      .expect(boundExact and commitSound and pending == List({id: 1, w: 2}))
  run fixRefusesExactlyLikeFullTest =
    init.then(arrive(1, 3)).then(arrive(2, 3)).then(arrive(3, 3)).then(quoteMove(0, 2))
      .expect(boundExact and quote.refused)
  run fixStaleHoldRefusesTest =
    init.then(arrive(1, 1)).then(quoteMove(0, 2)).then(arrive(2, 3)).then(arrive(3, 3))
      .then(commit).fail()
  run doubleCountsTheAppendTwiceTest =
    initDouble.then(arrive(1, 2)).then(arrive(2, 3)).then(quoteMove(2, 3)).expect(not(boundExact))
  run dropMissesTheBacklogTest =
    initDrop.then(arrive(1, 3)).then(arrive(2, 3)).then(quoteMove(0, 2)).expect(not(boundExact))
  run headerStepIsChargedTest =
    initHeader.then(arrive(1, 1)).then(arrive(2, 1)).then(arrive(3, 1)).then(quoteMove(0, 1)).expect(not(boundExact))
  run staleBacklogAfterForeignCommitTest =
    initStale.then(arrive(1, 1)).then(quoteMove(0, 2)).then(arrive(2, 3)).then(arrive(3, 3))
      .then(commit).expect(not(commitSound))
  run coldTakesFullCompositionTest =
    initCold.then(arrive(1, 2)).then(arrive(2, 2)).then(quoteMove(0, 1)).expect(boundExact and not(backlogOrdinary))
}
