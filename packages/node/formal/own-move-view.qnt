// MODEL (docs/realtime-latency/tracks/47-own-move-overlay): an accepted move its room has not declined is
// always in its author's view, from the call until it settles, across any number of rollovers and a reload;
// and the view never shows anything the author or another peer already replaced for good.
//
// Observed on the shipped behaviour: a rollover seals the epoch without a member's accepted row. The
// successor's projection is published before the settlement drain signs the move again, so the move leaves
// its author's screen until then (median 2.1 s with 16 CPU competitors).
//
// One member, one block (Grid: the later row of a block id replaces the earlier one). The member's v-th
// placement is v; the k-th placement of the other peers is PEER + k. Facts from the code
// (packages/node/src/v3-room.ts, internal/own-move-overlay.ts, examples/v3-room/src/rollover.ts):
//   - The authoritative projection folds the creator-authenticated base and then the epoch's rows in order;
//     the last row wins. A new row depends on every row its author holds, so it sorts after them (clock).
//   - `accept`: the room accepts a new placement as a row. `keep`: the policy keeps it (never accepted).
//     `offerKept`: a kept placement is offered: accepted, or superseded by a newer accepted one.
//   - `peerWrite`: another peer's row. `reach`: a creator row depends on the member's newest row and so on
//     all its rows before it. `install`: the epoch closes; reached rows are the base, the others are
//     displaced, and the authoritative projection is published before the drain.
//   - `replace`: the drain signs a displaced placement again, unless a newer own row exists (row 120).
//     `giveBack`: the settlement window hands it back (a durable record). `reissue`: the application offers
//     it again with its record. `decline`: the application declines the record. `expire`: the drain ends a
//     displaced placement for good, reported.
//   - `reload`: the session is opened again: kept placements are gone (policy memory), the ledger is rebuilt
//     from the plan, the rebase outbox and the epoch's rows.
//   - The view ("fix"): the authoritative projection, then the newest of the held placements that are in no
//     row, unless a newer own placement settled; then the newest kept placement newer than all of those.
//
// Mutants: "pre" renders the authoritative projection; "inPlace" shows a held placement where its first row
// was, below rows that came later (another peer's); "lingers" is not told of a decline; "noSettle" keeps a
// settled placement; "keptOnTop" shows a kept placement over a newer accepted one; "noHydrate" opens empty.
//
// Commands (repo root):
//   F=packages/node/formal/own-move-view.qnt M=--main=ownMoveView
//   quint test $F $M --match 'Test$'
//   quint run $F $M --init init --step step --invariant safety --max-samples 20000 --max-steps 16
//   quint verify $F $M --init init --step step --backend apalache --apalache-version=0.56.1 \
//     --max-steps=8 --invariants safety
module ownMoveView {
  pure val NM = 3      // own placements
  pure val NP = 2      // other peers' placements
  pure val PEER = 100

  type Row = { at: int, v: int, reached: bool }

  var asked: int
  var peers: int
  var clock: int
  var base: { at: int, v: int }    // v 0: none
  var rows: Set[Row]
  var firstAt: int -> int          // where an own placement's first row was (inPlace)
  // Durable: the displaced rows and the unconsumed hand-back records.
  var displaced: Set[int]
  var records: Set[int]
  // Memory: the ledger's held placements, and the policy's kept ones.
  var ledger: Set[int]
  var kept: Set[int]
  // Ghosts.
  var accepted: Set[int]
  var landed: Set[int]             // own placements in a base
  var declined: Set[int]
  var ended: Set[int]              // left for good, reported
  var mode: str

  pure def maxOf(s: Set[int]): int = s.fold(0, (m, x) => if (x > m) x else m)
  pure def own(v: int): bool = v > 0 and v < PEER

  val inRows: Set[int] = rows.map(r => r.v).filter(v => own(v))
  // Accepted and neither declined nor ended: the author still has it.
  val alive: Set[int] = accepted.exclude(declined).exclude(ended)
  val newestAlive: int = maxOf(alive)
  // The authoritative projection's placement, with its order.
  val top: { at: int, v: int } = rows.fold(base, (m, r) => if (r.at > m.at) { at: r.at, v: r.v } else m)

  // The held placement the view adds: the newest one, if no newer own placement is in a row or settled.
  val heldShown: int =
    val held = ledger.exclude(inRows)
    val newest = maxOf(held)
    if (newest > maxOf(inRows.union(if (mode == "noSettle") Set() else landed))) newest else 0
  val keptShown: int =
    val newest = maxOf(kept)
    if (mode == "keptOnTop" or newest > maxOf(accepted)) newest else 0
  val view: int =
    if (mode == "pre") top.v
    else if (keptShown > 0) keptShown
    else if (heldShown == 0) top.v
    else if (mode == "inPlace" and firstAt.get(heldShown) < top.at) top.v
    else heldShown

  action initWith(m: str): bool = all {
    asked' = 0, peers' = 0, clock' = 0, base' = { at: 0, v: 0 }, rows' = Set(), firstAt' = 1.to(NM).mapBy(_ => 0),
    displaced' = Set(), records' = Set(), ledger' = Set(), kept' = Set(), accepted' = Set(), landed' = Set(),
    declined' = Set(), ended' = Set(), mode' = m,
  }
  action init = initWith("fix")
  action initPre = initWith("pre")
  action initInPlace = initWith("inPlace")
  action initLingers = initWith("lingers")
  action initNoSettle = initWith("noSettle")
  action initKeptOnTop = initWith("keptOnTop")
  action initNoHydrate = initWith("noHydrate")

  // v becomes this epoch's last row.
  action rowOf(v: int): bool = all {
    clock' = clock + 1,
    rows' = rows.union(Set({ at: clock + 1, v: v, reached: false })),
    firstAt' = if (firstAt.get(v) == 0) firstAt.set(v, clock + 1) else firstAt,
    ledger' = ledger.union(Set(v)),
    accepted' = accepted.union(Set(v)),
  }
  action noRow = all {
    clock' = clock, rows' = rows, firstAt' = firstAt, ledger' = ledger, accepted' = accepted,
  }

  action accept: bool = all {
    asked < NM, asked' = asked + 1, rowOf(asked + 1),
    peers' = peers, base' = base, displaced' = displaced, records' = records, kept' = kept, landed' = landed,
    declined' = declined, ended' = ended, mode' = mode,
  }

  action keep: bool = all {
    asked < NM, asked' = asked + 1, kept' = kept.union(Set(asked + 1)), noRow,
    peers' = peers, base' = base, displaced' = displaced, records' = records, landed' = landed,
    declined' = declined, ended' = ended, mode' = mode,
  }

  action offerKept(v: int): bool = all {
    kept.contains(v), kept' = kept.exclude(Set(v)),
    if (v > maxOf(accepted)) all { rowOf(v), ended' = ended } else all { noRow, ended' = ended.union(Set(v)) },
    asked' = asked, peers' = peers, base' = base, displaced' = displaced, records' = records, landed' = landed,
    declined' = declined, mode' = mode,
  }

  action peerWrite: bool = all {
    peers < NP, peers' = peers + 1, clock' = clock + 1,
    rows' = rows.union(Set({ at: clock + 1, v: PEER + peers + 1, reached: true })),
    asked' = asked, base' = base, firstAt' = firstAt, displaced' = displaced, records' = records, ledger' = ledger,
    kept' = kept, accepted' = accepted, landed' = landed, declined' = declined, ended' = ended, mode' = mode,
  }

  action reach(v: int): bool = all {
    rows.exists(r => r.v == v and not(r.reached)),
    val at = rows.filter(r => r.v == v).fold(0, (m, r) => if (r.at > m) r.at else m)
    rows' = rows.map(r => if (r.at <= at) { ...r, reached: true } else r),
    asked' = asked, peers' = peers, clock' = clock, base' = base, firstAt' = firstAt, displaced' = displaced,
    records' = records, ledger' = ledger, kept' = kept, accepted' = accepted, landed' = landed,
    declined' = declined, ended' = ended, mode' = mode,
  }

  action install: bool = all {
    rows.size() > 0,
    val sealed = rows.filter(r => r.reached)
    val settled = sealed.map(r => r.v).filter(v => own(v))
    all {
      base' = sealed.fold(base, (m, r) => if (r.at > m.at) { at: r.at, v: r.v } else m),
      displaced' = displaced.union(inRows.exclude(settled)),
      ledger' = if (mode == "noSettle") ledger else ledger.exclude(settled),
      landed' = landed.union(settled),
    },
    rows' = Set(),
    asked' = asked, peers' = peers, clock' = clock, firstAt' = firstAt, records' = records, kept' = kept,
    accepted' = accepted, declined' = declined, ended' = ended, mode' = mode,
  }

  // The drain, oldest first; a displaced placement a newer own row replaced ends (reported).
  action replace(v: int): bool = all {
    displaced.contains(v), displaced.forall(d => d >= v), displaced' = displaced.exclude(Set(v)),
    if (v > maxOf(inRows.union(landed))) all { rowOf(v), ended' = ended }
    else all {
      ended' = ended.union(Set(v)), ledger' = ledger.exclude(Set(v)),
      clock' = clock, rows' = rows, firstAt' = firstAt, accepted' = accepted,
    },
    asked' = asked, peers' = peers, base' = base, records' = records, kept' = kept, landed' = landed,
    declined' = declined, mode' = mode,
  }

  action giveBack(v: int): bool = all {
    displaced.contains(v), displaced' = displaced.exclude(Set(v)), records' = records.union(Set(v)), noRow,
    asked' = asked, peers' = peers, base' = base, kept' = kept, landed' = landed, declined' = declined,
    ended' = ended, mode' = mode,
  }

  action reissue(v: int): bool = all {
    records.contains(v), v == newestAlive, records' = records.exclude(Set(v)), rowOf(v),
    asked' = asked, peers' = peers, base' = base, displaced' = displaced, kept' = kept, landed' = landed,
    declined' = declined, ended' = ended, mode' = mode,
  }

  action decline(v: int): bool = all {
    records.contains(v), records' = records.exclude(Set(v)), declined' = declined.union(Set(v)),
    ledger' = if (mode == "lingers") ledger else ledger.exclude(Set(v)),
    asked' = asked, peers' = peers, clock' = clock, base' = base, rows' = rows, firstAt' = firstAt,
    displaced' = displaced, kept' = kept, accepted' = accepted, landed' = landed, ended' = ended, mode' = mode,
  }

  action expire(v: int): bool = all {
    displaced.contains(v), displaced' = displaced.exclude(Set(v)), ended' = ended.union(Set(v)),
    ledger' = ledger.exclude(Set(v)),
    asked' = asked, peers' = peers, clock' = clock, base' = base, rows' = rows, firstAt' = firstAt,
    records' = records, kept' = kept, accepted' = accepted, landed' = landed, declined' = declined, mode' = mode,
  }

  action reload: bool = all {
    kept' = Set(),
    ledger' = if (mode == "noHydrate") Set() else displaced.union(records).union(inRows),
    asked' = asked, peers' = peers, clock' = clock, base' = base, rows' = rows, firstAt' = firstAt,
    displaced' = displaced, records' = records, accepted' = accepted, landed' = landed, declined' = declined,
    ended' = ended, mode' = mode,
  }

  action step = {
    nondet v = 1.to(NM).oneOf()
    any {
      accept, keep, offerKept(v), peerWrite, reach(v), install, replace(v), giveBack(v), reissue(v), decline(v),
      expire(v), reload,
    }
  }

  // The author's newest accepted, undeclined placement: shown as pending while no row and no base carries it
  // (or a newer kept one over it); from then on it stands in the authoritative order like any other row.
  val acceptedMoveVisible =
    newestAlive == 0 or inRows.union(landed).contains(newestAlive) or view == newestAlive or kept.contains(view)
  // An own placement on the screen is never older than one the author still has.
  val noOlderOverNewer = not(own(view)) or view >= newestAlive
  val noVisibleAfterDecline = not(declined.contains(view))
  // Once every own placement settled or left, and none is kept, the view is the authoritative projection:
  // no stale overlay hides another peer's newer placement.
  val settledViewIsAuthoritative =
    not(kept.size() == 0 and alive.subseteq(inRows.union(landed))) or view == top.v
  val safety = and {
    acceptedMoveVisible, noOlderOverNewer, noVisibleAfterDecline, settledViewIsAuthoritative,
  }

  // Witnesses (violated = reachable).
  val neverDisplacedTwice = not(displaced.exists(v => firstAt.get(v) > 0 and clock > firstAt.get(v) + 1 and base.v > PEER))
  val neverOverPeer = not(view == heldShown and heldShown > 0 and top.v > PEER)
  val neverDeclined = declined.size() == 0

  // The gap: accepted, the epoch closes without the row, and the author's screen loses it until the drain.
  run preGapTest = initWith("pre").then(accept)
    .then(all { assert(view == 1), install })
    .then(all { assert(view == 0 and not(acceptedMoveVisible)), replace(1) })
    .then(all { assert(view == 1 and acceptedMoveVisible), peerWrite })
  run twoRolloversTest = initWith("fix").then(accept).then(install)
    .then(all { assert(view == 1 and safety), replace(1) })
    .then(all { assert(view == 1 and safety), install })
    .then(all { assert(view == 1 and safety), replace(1) })
    .then(all { assert(view == 1 and safety), reach(1) }).then(install)
    .then(all { assert(view == 1 and ledger == Set() and safety), peerWrite })
    .then(all { assert(view == PEER + 1 and safety), accept })
  // Two displaced placements return one at a time: the newer one stays on the screen throughout.
  run oneAtATimeTest = initWith("fix").then(accept).then(accept).then(install)
    .then(all { assert(view == 2 and safety), replace(1) })
    .then(all { assert(view == 2 and top.v == 1 and safety), replace(2) })
    .then(all { assert(view == 2 and top.v == 2 and safety), peerWrite })
  // Another peer writes the block during the gap: signed again, the own placement sorts after it.
  run peerDuringGapTest = initWith("fix").then(accept).then(install).then(peerWrite)
    .then(all { assert(view == 1 and top.v == PEER + 1 and safety), replace(1) })
    .then(all { assert(view == 1 and top.v == 1 and safety), peerWrite })
    .then(all { assert(view == PEER + 2 and safety), accept })
  run inPlaceTest = initWith("inPlace").then(accept).then(install).then(peerWrite)
    .then(all { assert(view == PEER + 1 and not(acceptedMoveVisible)), replace(1) })
    .then(all { assert(view == 1), reload })
  run declineTest = initWith("fix").then(accept).then(install).then(giveBack(1))
    .then(all { assert(view == 1 and safety), decline(1) })
    .then(all { assert(view == 0 and safety), accept })
  run lingersTest = initWith("lingers").then(accept).then(install).then(giveBack(1)).then(decline(1))
    .then(all { assert(view == 1 and not(noVisibleAfterDecline)), accept })
  // The newer placement is declined: the older one the author still has shows again.
  run declinedNewerTest = initWith("fix").then(accept).then(accept).then(install).then(giveBack(2)).then(decline(2))
    .then(all { assert(view == 1 and safety), replace(1) })
    .then(all { assert(view == 1 and safety), accept })
  run noSettleTest = initWith("noSettle").then(accept).then(reach(1)).then(install).then(peerWrite)
    .then(all { assert(view == 1 and not(settledViewIsAuthoritative)), accept })
  run keptTest = initWith("fix").then(keep)
    .then(all { assert(view == 1 and safety), accept })
    .then(all { assert(view == 2 and safety), offerKept(1) })
    .then(all { assert(view == 2 and ended == Set(1) and safety), accept })
  run keptOnTopTest = initWith("keptOnTop").then(keep).then(accept)
    .then(all { assert(view == 1 and not(noOlderOverNewer)), offerKept(1) })
    .then(all { assert(view == 2), accept })
  run reloadTest = initWith("fix").then(accept).then(install).then(reload)
    .then(all { assert(view == 1 and safety), replace(1) })
    .then(all { assert(view == 1 and safety), accept })
  run noHydrateTest = initWith("noHydrate").then(accept).then(install).then(reload)
    .then(all { assert(view == 0 and not(acceptedMoveVisible)), replace(1) })
}
