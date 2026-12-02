// MODEL (fix/given-back-inflight-setaside): a given-back or kept move is never signed after a newer move of
// its identity that was asked before its offer: a move in flight is newer than the move offered after it.
//
// Observed: Chromium Grid FPS run at 4x CPU on the own-move overlay over c5 (.logs/realtime-resume-2026-11-10/
// own-overlay-c5/diag4x-1-m16-trace.txt): m-16's stone placement was asked and held by the member's install;
// its older wood placement was given back and offered again while stone was in flight (its issue() had not
// resolved, so the policy's `latest` had nothing newer than wood); the install signed stone (row 196) and
// then wood (row 197). Both replicas showed the older wood placement for ~3 min 14 s until the record was
// declined.
//
// One member, one displacement identity (a Grid block id: a later placement replaces an earlier one).
// Facts taken from the code (examples/v3-room/src/rollover.ts, packages/node/src/v3-room.ts):
//   - `ask`: the page asks for placement k (k = its place in author order; newer = greater). Its issue()
//     is in flight until it resolves: the room's install holds a member's moves and signs them in the
//     order they were asked (holdIssue, logical time), so `queue` is the room's order and `land` signs its
//     head. A move offered again by the kept batch joins the same order.
//   - `land`: the head of the queue is signed; its issue() resolves and noteAccepted records it (`latest`:
//     the newest landed move of the session; a given-back move only when nothing is recorded).
//   - `refuse`: the head's issue() rejects before signing. A new or kept move refused for want of room is kept
//     (keep()); one refused otherwise is told to the page (dropped). A given-back move's record stays listed.
//   - `giveBack`: the settlement window gives a signed move back (a durable hand-back record).
//   - `offerGiven` / `offerKept`: the kept batch handles one listed record / one kept move (offerKept).
//       pre   (c5 93ee9e8ad) superseded only by a landed move: a given-back move by `latest` != itself,
//             a kept move by `latest` > it. Otherwise offered at once.
//       f519  (f51911d48) a kept move as fix; a given-back move is offered at once, and once it lands the
//             newest landed move is offered again after it (re-sign, then re-offer the newest).
//       fix   superseded by a landed move or by a newer move still kept; else, with a newer move of its
//             identity in flight, set aside (not offered); else offered.
//   - `settle`: a set-aside move is handled again (kept: the next batch judges it once more). The code
//     waits for the in-flight moves it was set aside behind; the model lets it return at any time, which
//     covers every interleaving (the next offer judges it again).
//
// Invariants:
//   noGivenBackAfterNewer  no given-back move is signed after a newer move of its identity asked before
//                          its offer (pre and f519: violated);
//   noKeptAfterNewer       no kept move offered again is signed after a newer move of its identity asked
//                          before its offer (pre: violated);
//   noOwnRevert            the last signed placement is the newest signed one: no replica goes back;
//   accounted              every given-back record is listed, set aside, in flight, signed again, or
//                          declined;
//   noneLost               every asked move is signed, in flight, kept, set aside, superseded, or told to
//                          the page (dropped);
//   safety = all five.
// Witnesses (violated = reachable): neverSetAside, neverDeclined, neverReissued, neverKeptLanded.
//
// Commands (repo root; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   F=packages/node/formal/given-back-inflight-setaside.qnt M=--main=givenBackInflightSetAside
//   quint typecheck $F
//   quint test $F $M --match 'Test$'
//   quint run $F $M --init init --step step --invariant safety --max-samples 20000 --max-steps 14        # [ok]
//   quint run $F $M --init initPreFix --step step --invariant noGivenBackAfterNewer ...                # violation
//   quint run $F $M --init initF519 --step step --invariant noGivenBackAfterNewer ...                  # violation
//   quint verify $F $M --init init --step step --backend apalache --apalache-version=0.56.1 \
//     --max-steps=10 --invariants safety                                                                # [ok]
module givenBackInflightSetAside {
  pure val NM = 3          // placements the page asks for
  pure val NONE = -1

  // A move offered to the room: its placement, how it was offered, and how many moves had been asked then.
  type Offer = { k: int, kind: str, at: int }   // kind: "new" | "given" | "kept"

  var asked: int
  var queue: List[Offer]   // offered, issue() in flight, in the room's (logical-time) order
  var signed: List[Offer]  // signed rows, in order
  var latest: int          // noteAccepted: the newest landed move of the session (NONE: none yet)
  var listed: Set[int]     // given-back records not yet handled
  var given: Set[int]      // ghost: every placement ever given back
  var reissued: Set[int]   // ghost: records consumed by a row signing the placement again
  var declined: Set[int]   // ghost: records declined as superseded
  var kept: Set[int]       // kept new moves
  var asideGiven: Set[int] // given-back moves set aside
  var asideKept: Set[int]  // kept moves set aside
  var superseded: Set[int] // ghost: kept moves reported superseded (never offered)
  var dropped: Set[int]    // ghost: moves refused and told to the page
  var mode: str

  def inFlightNewer(k: int): bool = queue.indices().exists(i => queue[i].kind != "given" and queue[i].k > k)
  def keptNewer(k: int): bool = kept.union(asideKept).exists(x => x > k)
  def signedMax: int = signed.foldl(NONE, (m, o) => if (o.k > m) o.k else m)
  def signedLast: int = if (signed.length() == 0) NONE else signed[signed.length() - 1].k
  def queuedKind(kind: str): Set[int] = queue.indices().filter(i => queue[i].kind == kind).map(i => queue[i].k)
  def signedNew: Set[int] = signed.indices().filter(i => signed[i].kind != "given").map(i => signed[i].k)

  action initWith(m: str): bool = all {
    asked' = 0, queue' = List(), signed' = List(), latest' = NONE, listed' = Set(), given' = Set(),
    reissued' = Set(), declined' = Set(), kept' = Set(), asideGiven' = Set(), asideKept' = Set(),
    superseded' = Set(), dropped' = Set(), mode' = m,
  }
  action init = initWith("fix")
  action initPreFix = initWith("pre")
  action initF519 = initWith("f519")

  action ask: bool = all {
    asked < NM,
    queue' = queue.append({ k: asked + 1, kind: "new", at: asked + 1 }), asked' = asked + 1,
    signed' = signed, latest' = latest, listed' = listed, given' = given, reissued' = reissued,
    declined' = declined, kept' = kept, asideGiven' = asideGiven, asideKept' = asideKept,
    superseded' = superseded, dropped' = dropped, mode' = mode,
  }

  action land: bool = all {
    queue.length() > 0,
    val h = queue.head()
    val newLatest = if (h.kind == "given") (if (latest == NONE) h.k else latest) else (if (h.k >= latest) h.k else latest)
    // f519: a given-back move landed after a newer landed move: the newest is offered again after it.
    val follow = mode == "f519" and h.kind == "given" and latest != NONE and latest > h.k
    all {
      signed' = signed.append(h),
      latest' = newLatest,
      queue' = if (follow) queue.tail().append({ k: latest, kind: "kept", at: asked }) else queue.tail(),
      reissued' = if (h.kind == "given") reissued.union(Set(h.k)) else reissued,
    },
    asked' = asked, listed' = listed, given' = given, declined' = declined, kept' = kept,
    asideGiven' = asideGiven, asideKept' = asideKept, superseded' = superseded, dropped' = dropped, mode' = mode,
  }

  action refuse(keep: bool): bool = all {
    queue.length() > 0,
    val h = queue.head()
    all {
      queue' = queue.tail(),
      listed' = if (h.kind == "given") listed.union(Set(h.k)) else listed,
      kept' = if (h.kind != "given" and keep) kept.union(Set(h.k)) else kept,
      dropped' = if (h.kind != "given" and not(keep)) dropped.union(Set(h.k)) else dropped,
    },
    asked' = asked, signed' = signed, latest' = latest, given' = given, reissued' = reissued,
    declined' = declined, asideGiven' = asideGiven, asideKept' = asideKept, superseded' = superseded, mode' = mode,
  }

  action giveBack(c: int): bool = all {
    signedNew.contains(c), not(given.contains(c)),
    listed' = listed.union(Set(c)), given' = given.union(Set(c)),
    asked' = asked, queue' = queue, signed' = signed, latest' = latest, reissued' = reissued,
    declined' = declined, kept' = kept, asideGiven' = asideGiven, asideKept' = asideKept,
    superseded' = superseded, dropped' = dropped, mode' = mode,
  }

  action offerGiven(c: int): bool = all {
    listed.contains(c),
    val byLanded = latest != NONE and latest != c
    val decline = if (mode == "fix") byLanded or keptNewer(c) else if (mode == "pre") byLanded else false
    val aside = mode == "fix" and not(decline) and inFlightNewer(c)
    all {
      listed' = listed.exclude(Set(c)),
      declined' = if (decline) declined.union(Set(c)) else declined,
      asideGiven' = if (aside) asideGiven.union(Set(c)) else asideGiven,
      queue' = if (decline or aside) queue else queue.append({ k: c, kind: "given", at: asked }),
    },
    asked' = asked, signed' = signed, latest' = latest, given' = given, reissued' = reissued, kept' = kept,
    asideKept' = asideKept, superseded' = superseded, dropped' = dropped, mode' = mode,
  }

  action offerKept(k: int): bool = all {
    kept.contains(k),
    val stale = if (mode == "pre") latest > k else latest > k or keptNewer(k)
    val aside = mode != "pre" and not(stale) and inFlightNewer(k)
    all {
      kept' = kept.exclude(Set(k)),
      superseded' = if (stale) superseded.union(Set(k)) else superseded,
      asideKept' = if (aside) asideKept.union(Set(k)) else asideKept,
      queue' = if (stale or aside) queue else queue.append({ k: k, kind: "kept", at: asked }),
    },
    asked' = asked, signed' = signed, latest' = latest, listed' = listed, given' = given, reissued' = reissued,
    declined' = declined, asideGiven' = asideGiven, dropped' = dropped, mode' = mode,
  }

  // A set-aside move is handled again: kept, so the next batch judges it once more.
  action settle(k: int): bool = all {
    asideGiven.contains(k) or asideKept.contains(k),
    asideGiven' = asideGiven.exclude(Set(k)), asideKept' = asideKept.exclude(Set(k)),
    listed' = if (asideGiven.contains(k)) listed.union(Set(k)) else listed,
    kept' = if (asideKept.contains(k)) kept.union(Set(k)) else kept,
    asked' = asked, queue' = queue, signed' = signed, latest' = latest, given' = given, reissued' = reissued,
    declined' = declined, superseded' = superseded, dropped' = dropped, mode' = mode,
  }

  action stutter: bool = all {
    asked' = asked, queue' = queue, signed' = signed, latest' = latest, listed' = listed, given' = given,
    reissued' = reissued, declined' = declined, kept' = kept, asideGiven' = asideGiven, asideKept' = asideKept,
    superseded' = superseded, dropped' = dropped, mode' = mode,
  }

  action step = {
    nondet c = 1.to(NM).oneOf()
    nondet keep = Set(true, false).oneOf()
    any { ask, land, refuse(keep), giveBack(c), offerGiven(c), offerKept(c), settle(c), stutter }
  }

  // A re-offered move of `kind` signed after a newer move asked before its offer.
  def signedAfterNewer(kind: str): bool =
    signed.indices().exists(j => signed[j].kind == kind and
      signed.indices().exists(i => i < j and signed[i].kind != "given" and
        signed[i].k > signed[j].k and signed[i].k <= signed[j].at))

  val noGivenBackAfterNewer = not(signedAfterNewer("given"))
  val noKeptAfterNewer = not(signedAfterNewer("kept"))
  val noOwnRevert = signedLast == signedMax
  val accounted = given == listed.union(asideGiven).union(queuedKind("given")).union(reissued).union(declined)
  val noneLost = 1.to(asked).forall(k =>
    signedNew.contains(k) or queuedKind("new").contains(k) or queuedKind("kept").contains(k) or kept.contains(k) or
    asideKept.contains(k) or superseded.contains(k) or dropped.contains(k))
  val safety = noGivenBackAfterNewer and noKeptAfterNewer and noOwnRevert and accounted and noneLost

  // Witnesses (violated = reachable).
  val neverSetAside = asideGiven.size() == 0
  val neverDeclined = declined.size() == 0
  val neverReissued = reissued.size() == 0
  val neverKeptLanded = signed.indices().forall(i => signed[i].kind != "kept")

  // The m-16 episode. Placement 1 lands; 2 is asked and held (in flight); 1 is given back and offered.
  // Before the fix it is offered at once and signed after 2.
  run preFixSignsAfterNewerTest = initWith("pre").then(ask).then(land).then(ask).then(giveBack(1))
    .then(all { assert(inFlightNewer(1) and latest == 1), offerGiven(1) })
    .then(land).then(land)
    .then(all { assert(signed.length() == 3 and signedLast == 1 and not(noGivenBackAfterNewer) and not(noOwnRevert)), stutter })
  // f51911d48: the same, then 2 offered again after it; the order is restored, the older row was signed.
  run f519SignsThenReoffersTest = initWith("f519").then(ask).then(land).then(ask).then(giveBack(1))
    .then(offerGiven(1)).then(land).then(land)
    .then(all { assert(not(noGivenBackAfterNewer) and queue.length() == 1 and queue.head().k == 2), land })
    .then(all { assert(noOwnRevert and not(noGivenBackAfterNewer) and signedLast == 2), stutter })
  // The fix: set aside while 2 is in flight; 2 lands; handled again, it is declined. Nothing older is signed.
  run fixSetsAsideThenDeclinesTest = initWith("fix").then(ask).then(land).then(ask).then(giveBack(1))
    .then(offerGiven(1))
    .then(all { assert(asideGiven == Set(1) and queue.length() == 1), land })
    .then(settle(1)).then(offerGiven(1))
    .then(all { assert(declined == Set(1) and signed.length() == 2 and safety), stutter })
  // The fix, the newer move refused for want of room (kept): the given-back move is declined, the kept move
  // lands later.
  run fixKeptNewerDeclinesTest = initWith("fix").then(ask).then(land).then(ask).then(giveBack(1))
    .then(offerGiven(1)).then(refuse(true)).then(settle(1)).then(offerGiven(1))
    .then(all { assert(declined == Set(1) and kept == Set(2)), offerKept(2) }).then(land)
    .then(all { assert(signedLast == 2 and safety), stutter })
  // The fix, the newer move refused and told to the page: the given-back move is offered and signed.
  run fixNewerDroppedOffersTest = initWith("fix").then(ask).then(land).then(ask).then(giveBack(1))
    .then(offerGiven(1)).then(refuse(false)).then(settle(1)).then(offerGiven(1)).then(land)
    .then(all { assert(reissued == Set(1) and signedLast == 1 and safety), stutter })
  // A kept move offered while a newer move is in flight: before the fix it is signed after it.
  run preFixKeptAfterNewerTest = initWith("pre").then(ask).then(refuse(true)).then(ask).then(offerKept(1))
    .then(land).then(land)
    .then(all { assert(not(noKeptAfterNewer) and not(noOwnRevert)), stutter })
  run fixKeptSetAsideTest = initWith("fix").then(ask).then(refuse(true)).then(ask).then(offerKept(1))
    .then(all { assert(asideKept == Set(1)), land }).then(settle(1)).then(offerKept(1))
    .then(all { assert(superseded == Set(1) and signed.length() == 1 and safety), stutter })
}
