// MODEL (fix/given-back-inflight-setaside): a given-back or kept move is never signed after a newer move of
// its identity that was asked before its offer (a move in flight is newer than the move offered after it),
// and a superseded older move exits typed, only for a newer move of its own declared identity.
//
// Observed: Chromium Grid FPS run at 4x CPU on the own-move overlay over c5 (.logs/realtime-resume-2026-11-10/
// own-overlay-c5/diag4x-1-m16-trace.txt): m-16's stone placement was asked and held by the member's install;
// its older wood placement was given back and offered again while stone was in flight (its issue() had not
// resolved, so the policy's `latest` had nothing newer than wood); the install signed stone (row 196) and
// then wood (row 197). Both replicas showed the older wood placement for ~3 min 14 s until the record was
// declined.
//
// One member; each move has a displacement identity: 0 is "none declared" (the policy's input.identity is
// absent, as for Canvas strokes and Chat messages, or returns undefined), 1 and 2 are Grid block ids (a
// later placement of a block replaces an earlier one). A move is named by its place k in author order
// (the k-th move asked; newer = greater).
// Facts taken from the code (examples/v3-room/src/rollover.ts, packages/node/src/v3-room.ts):
//   - `ask(i)`: the page asks for a move of identity i. Its issue() is in flight until it resolves: the
//     room's install holds a member's moves and signs them in the order they were asked (holdIssue, logical
//     time), so `queue` is the room's order and `land` signs its head. A move offered again by the kept
//     batch joins the same order.
//   - `land`: the head of the queue is signed; its issue() resolves and noteAccepted records it. `latestOf(i)`
//     is the newest landed move of identity i (the policy's `latest`; nothing for identity 0).
//   - `refuse(keep)`: the head's issue() rejects before signing. A new move refused for want of room is
//     kept (keep()); one refused otherwise is told to the page (dropped: the page's own issue() rejects).
//     A kept move offered again is never dropped (offerOne keeps it again on every refusal), and a
//     given-back move's record stays listed.
//   - `giveBack(c)`: the settlement window gives a signed move back (a durable hand-back record).
//   - `offerGiven(c)` / `offerKept(k)`: the kept batch handles one listed record / one kept move
//     (offerKept). Only a declared identity is ever judged (identityOf undefined: supersededBy finds no
//     newer move, inFlightNewer is empty; the room's durable supersededBy for identity 0 can only name the
//     same stroke or message, its clientOperationId, which sameMove excludes):
//       pre   (c5 93ee9e8ad) superseded only by a landed move: a given-back move by latestOf != itself,
//             a kept move by latestOf > it. Otherwise offered at once.
//       f519  (f51911d48) a kept move as fix; a given-back move is offered at once, and once it lands the
//             newest landed move is offered again after it (re-sign, then re-offer the newest).
//       fix   superseded by a landed move or by a newer new move still kept (kept or set aside); else,
//             with a newer move of its identity in flight, set aside (signs nothing); else offered. A
//             superseded move exits typed: `superseded` (a kept move) or `declined` (a given-back record),
//             each reported as V3RoomKeptMoveSuperseded with the newer move.
//   - `settle(k)`: a set-aside move is handled again (kept: the next batch judges it once more). The code
//     waits for the in-flight moves it was set aside behind; the model lets it return at any time, which
//     covers every interleaving (the next offer judges it again).
//
// Invariants:
//   noGivenBackAfterNewer  no given-back move is signed after a newer move of its identity asked before
//                          its offer (pre and f519: violated);
//   noKeptAfterNewer       no kept move offered again is signed after a newer move of its identity asked
//                          before its offer (pre: violated);
//   noOwnRevert            per declared identity, the last signed move is the newest signed one;
//   newestLands            per declared identity, the newest move not told to the page is never superseded
//                          and is signed, in flight, kept or set aside; once nothing is pending it is the
//                          identity's last signed move (pre: violated);
//   accounted              every given-back record is listed, set aside, in flight, signed again, or
//                          declined;
//   noLoss                 every asked move of every identity is signed, in flight, kept, set aside,
//                          superseded, or told to the page (dropped);
//   typedExit              every superseded move and every declined record has a newer move of its own
//                          declared identity: identity 0 (Canvas, Chat) is never judged superseded;
//   safety = all seven.
// Witnesses (violated = reachable): neverSetAside, neverDeclined, neverReissued, neverKeptLanded,
// neverKeptByKept (an older kept move superseded by a newer kept move).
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
  pure val NM = 3          // moves the page asks for
  pure val NI = 2          // declared identities 1..NI; 0 is none declared
  pure val NONE = -1

  // A move offered to the room: its place, how it was offered, and how many moves had been asked then.
  type Offer = { k: int, kind: str, at: int }   // kind: "new" | "given" | "kept"

  var asked: int
  var ids: List[int]       // ids[k - 1]: the identity of move k
  var queue: List[Offer]   // offered, issue() in flight, in the room's (logical-time) order
  var signed: List[Offer]  // signed rows, in order
  var listed: Set[int]     // given-back records not yet handled
  var given: Set[int]      // ghost: every move ever given back
  var reissued: Set[int]   // ghost: records consumed by a row signing the move again
  var declined: Set[int]   // ghost: records declined as superseded (typed exit)
  var kept: Set[int]       // kept new moves
  var asideGiven: Set[int] // given-back moves set aside
  var asideKept: Set[int]  // kept moves set aside
  var superseded: Set[int] // ghost: kept moves reported superseded, never offered (typed exit)
  var keptByKept: Set[int] // ghost: of those, superseded by a newer kept move (the widened judgement)
  var dropped: Set[int]    // ghost: moves refused and told to the page
  var mode: str

  def idOf(k: int): int = if (k >= 1 and k <= ids.length()) ids[k - 1] else 0
  def sameId(a: int, b: int): bool = idOf(a) != 0 and idOf(a) == idOf(b)
  def latestOf(i: int): int =
    if (i == 0) NONE else signed.foldl(NONE, (m, o) => if (o.kind != "given" and idOf(o.k) == i and o.k > m) o.k else m)
  def inFlightNewer(k: int): bool =
    queue.indices().exists(j => queue[j].kind != "given" and sameId(queue[j].k, k) and queue[j].k > k)
  def keptNewerOf(k: int): Set[int] = kept.union(asideKept).filter(x => sameId(x, k) and x > k)
  def keptNewer(k: int): bool = keptNewerOf(k).size() > 0
  def signedOf(i: int): List[Offer] = signed.select(o => idOf(o.k) == i)
  def signedMaxOf(i: int): int = signedOf(i).foldl(NONE, (m, o) => if (o.k > m) o.k else m)
  def signedLastOf(i: int): int = { val s = signedOf(i) if (s.length() == 0) NONE else s[s.length() - 1].k }
  def queuedKind(kind: str): Set[int] = queue.indices().filter(j => queue[j].kind == kind).map(j => queue[j].k)
  def signedNew: Set[int] = signed.indices().filter(j => signed[j].kind != "given").map(j => signed[j].k)
  def newestOf(i: int): int = 1.to(NM).filter(k => k <= asked and idOf(k) == i and not(dropped.contains(k))).fold(NONE, (m, k) => if (k > m) k else m)
  def quiescent: bool = queue.length() == 0 and kept.size() == 0 and asideKept.size() == 0 and asideGiven.size() == 0 and listed.size() == 0

  action initWith(m: str): bool = all {
    asked' = 0, ids' = List(), queue' = List(), signed' = List(), listed' = Set(), given' = Set(),
    reissued' = Set(), declined' = Set(), kept' = Set(), asideGiven' = Set(), asideKept' = Set(),
    superseded' = Set(), keptByKept' = Set(), dropped' = Set(), mode' = m,
  }
  action init = initWith("fix")
  action initPreFix = initWith("pre")
  action initF519 = initWith("f519")

  action ask(i: int): bool = all {
    asked < NM,
    queue' = queue.append({ k: asked + 1, kind: "new", at: asked + 1 }), asked' = asked + 1, ids' = ids.append(i),
    signed' = signed, listed' = listed, given' = given, reissued' = reissued,
    declined' = declined, kept' = kept, asideGiven' = asideGiven, asideKept' = asideKept,
    superseded' = superseded, keptByKept' = keptByKept, dropped' = dropped, mode' = mode,
  }

  action land: bool = all {
    queue.length() > 0,
    val h = queue.head()
    val last = latestOf(idOf(h.k))
    // f519: a given-back move landed after a newer landed move: the newest is offered again after it.
    val follow = mode == "f519" and h.kind == "given" and last != NONE and last > h.k
    all {
      signed' = signed.append(h),
      queue' = if (follow) queue.tail().append({ k: last, kind: "kept", at: asked }) else queue.tail(),
      reissued' = if (h.kind == "given") reissued.union(Set(h.k)) else reissued,
    },
    asked' = asked, ids' = ids, listed' = listed, given' = given, declined' = declined, kept' = kept,
    asideGiven' = asideGiven, asideKept' = asideKept, superseded' = superseded, keptByKept' = keptByKept,
    dropped' = dropped, mode' = mode,
  }

  action refuse(keep: bool): bool = all {
    queue.length() > 0,
    val h = queue.head()
    all {
      queue' = queue.tail(),
      listed' = if (h.kind == "given") listed.union(Set(h.k)) else listed,
      kept' = if (h.kind == "kept" or (h.kind == "new" and keep)) kept.union(Set(h.k)) else kept,
      dropped' = if (h.kind == "new" and not(keep)) dropped.union(Set(h.k)) else dropped,
    },
    asked' = asked, ids' = ids, signed' = signed, given' = given, reissued' = reissued,
    declined' = declined, asideGiven' = asideGiven, asideKept' = asideKept, superseded' = superseded,
    keptByKept' = keptByKept, mode' = mode,
  }

  action giveBack(c: int): bool = all {
    signedNew.contains(c), not(given.contains(c)),
    listed' = listed.union(Set(c)), given' = given.union(Set(c)),
    asked' = asked, ids' = ids, queue' = queue, signed' = signed, reissued' = reissued,
    declined' = declined, kept' = kept, asideGiven' = asideGiven, asideKept' = asideKept,
    superseded' = superseded, keptByKept' = keptByKept, dropped' = dropped, mode' = mode,
  }

  action offerGiven(c: int): bool = all {
    listed.contains(c),
    val last = latestOf(idOf(c))
    val byLanded = last != NONE and last != c
    val decline = if (mode == "fix") byLanded or keptNewer(c) else if (mode == "pre") byLanded else false
    val aside = mode == "fix" and not(decline) and inFlightNewer(c)
    all {
      listed' = listed.exclude(Set(c)),
      declined' = if (decline) declined.union(Set(c)) else declined,
      asideGiven' = if (aside) asideGiven.union(Set(c)) else asideGiven,
      queue' = if (decline or aside) queue else queue.append({ k: c, kind: "given", at: asked }),
    },
    asked' = asked, ids' = ids, signed' = signed, given' = given, reissued' = reissued, kept' = kept,
    asideKept' = asideKept, superseded' = superseded, keptByKept' = keptByKept, dropped' = dropped, mode' = mode,
  }

  action offerKept(k: int): bool = all {
    kept.contains(k),
    val byLanded = latestOf(idOf(k)) > k
    val byKept = mode != "pre" and keptNewer(k)
    val stale = byLanded or byKept
    val aside = mode != "pre" and not(stale) and inFlightNewer(k)
    all {
      kept' = kept.exclude(Set(k)),
      superseded' = if (stale) superseded.union(Set(k)) else superseded,
      keptByKept' = if (byKept and not(byLanded)) keptByKept.union(Set(k)) else keptByKept,
      asideKept' = if (aside) asideKept.union(Set(k)) else asideKept,
      queue' = if (stale or aside) queue else queue.append({ k: k, kind: "kept", at: asked }),
    },
    asked' = asked, ids' = ids, signed' = signed, listed' = listed, given' = given, reissued' = reissued,
    declined' = declined, asideGiven' = asideGiven, dropped' = dropped, mode' = mode,
  }

  // A set-aside move is handled again: kept, so the next batch judges it once more.
  action settle(k: int): bool = all {
    asideGiven.contains(k) or asideKept.contains(k),
    asideGiven' = asideGiven.exclude(Set(k)), asideKept' = asideKept.exclude(Set(k)),
    listed' = if (asideGiven.contains(k)) listed.union(Set(k)) else listed,
    kept' = if (asideKept.contains(k)) kept.union(Set(k)) else kept,
    asked' = asked, ids' = ids, queue' = queue, signed' = signed, given' = given, reissued' = reissued,
    declined' = declined, superseded' = superseded, keptByKept' = keptByKept, dropped' = dropped, mode' = mode,
  }

  action stutter: bool = all {
    asked' = asked, ids' = ids, queue' = queue, signed' = signed, listed' = listed, given' = given,
    reissued' = reissued, declined' = declined, kept' = kept, asideGiven' = asideGiven, asideKept' = asideKept,
    superseded' = superseded, keptByKept' = keptByKept, dropped' = dropped, mode' = mode,
  }

  action step = {
    nondet c = 1.to(NM).oneOf()
    nondet i = 0.to(NI).oneOf()
    nondet keep = Set(true, false).oneOf()
    any { ask(i), land, refuse(keep), giveBack(c), offerGiven(c), offerKept(c), settle(c), stutter }
  }

  // A re-offered move of `kind` signed after a newer move of its identity asked before its offer.
  def signedAfterNewer(kind: str): bool =
    signed.indices().exists(j => signed[j].kind == kind and
      signed.indices().exists(i => i < j and signed[i].kind != "given" and sameId(signed[i].k, signed[j].k) and
        signed[i].k > signed[j].k and signed[i].k <= signed[j].at))

  val noGivenBackAfterNewer = not(signedAfterNewer("given"))
  val noKeptAfterNewer = not(signedAfterNewer("kept"))
  val noOwnRevert = 1.to(NI).forall(i => signedLastOf(i) == signedMaxOf(i))
  val newestLands = 1.to(NI).forall(i => {
    val n = newestOf(i)
    n == NONE or (not(superseded.contains(n)) and
      (signedNew.contains(n) or queuedKind("new").contains(n) or queuedKind("kept").contains(n) or
        kept.contains(n) or asideKept.contains(n)) and
      (not(quiescent) or signedLastOf(i) == n))
  })
  val accounted = given == listed.union(asideGiven).union(queuedKind("given")).union(reissued).union(declined)
  val noLoss = 1.to(NM).forall(k => k > asked or
    signedNew.contains(k) or queuedKind("new").contains(k) or queuedKind("kept").contains(k) or kept.contains(k) or
    asideKept.contains(k) or superseded.contains(k) or dropped.contains(k))
  val typedExit = superseded.union(declined).forall(k => idOf(k) != 0 and 1.to(NM).exists(n => n <= asked and sameId(n, k) and n > k))
  val safety = noGivenBackAfterNewer and noKeptAfterNewer and noOwnRevert and newestLands and accounted and noLoss and typedExit

  // Witnesses (violated = reachable).
  val neverSetAside = asideGiven.size() == 0
  val neverDeclined = declined.size() == 0
  val neverReissued = reissued.size() == 0
  val neverKeptLanded = signed.indices().forall(j => signed[j].kind != "kept")
  val neverKeptByKept = keptByKept.size() == 0

  // The m-16 episode. Move 1 (block 1) lands; 2 (block 1) is asked and held (in flight); 1 is given back
  // and offered. Before the fix it is offered at once and signed after 2.
  run preFixSignsAfterNewerTest = initWith("pre").then(ask(1)).then(land).then(ask(1)).then(giveBack(1))
    .then(all { assert(inFlightNewer(1) and latestOf(1) == 1), offerGiven(1) })
    .then(land).then(land)
    .then(all { assert(signed.length() == 3 and signedLastOf(1) == 1 and not(noGivenBackAfterNewer) and not(noOwnRevert)), stutter })
  // f51911d48: the same, then 2 offered again after it; the order is restored, the older row was signed.
  run f519SignsThenReoffersTest = initWith("f519").then(ask(1)).then(land).then(ask(1)).then(giveBack(1))
    .then(offerGiven(1)).then(land).then(land)
    .then(all { assert(not(noGivenBackAfterNewer) and queue.length() == 1 and queue.head().k == 2), land })
    .then(all { assert(noOwnRevert and not(noGivenBackAfterNewer) and signedLastOf(1) == 2), stutter })
  // The fix: set aside while 2 is in flight; 2 lands; handled again, it is declined. Nothing older is signed.
  run fixSetsAsideThenDeclinesTest = initWith("fix").then(ask(1)).then(land).then(ask(1)).then(giveBack(1))
    .then(offerGiven(1))
    .then(all { assert(asideGiven == Set(1) and queue.length() == 1), land })
    .then(settle(1)).then(offerGiven(1))
    .then(all { assert(declined == Set(1) and signed.length() == 2 and safety), stutter })
  // A move of another block in flight never holds a given-back move back.
  run fixOtherBlockInFlightTest = initWith("fix").then(ask(1)).then(land).then(ask(2)).then(giveBack(1))
    .then(offerGiven(1))
    .then(all { assert(asideGiven == Set() and queue.length() == 2), land }).then(land)
    .then(all { assert(reissued == Set(1) and safety), stutter })
  // The fix, the newer move refused for want of room (kept): the given-back move is declined, the kept move
  // lands later.
  run fixKeptNewerDeclinesTest = initWith("fix").then(ask(1)).then(land).then(ask(1)).then(giveBack(1))
    .then(offerGiven(1)).then(refuse(true)).then(settle(1)).then(offerGiven(1))
    .then(all { assert(declined == Set(1) and kept == Set(2)), offerKept(2) }).then(land)
    .then(all { assert(signedLastOf(1) == 2 and safety), stutter })
  // The fix, the newer move refused and told to the page: the given-back move is offered and signed.
  run fixNewerDroppedOffersTest = initWith("fix").then(ask(1)).then(land).then(ask(1)).then(giveBack(1))
    .then(offerGiven(1)).then(refuse(false)).then(settle(1)).then(offerGiven(1)).then(land)
    .then(all { assert(reissued == Set(1) and signedLastOf(1) == 1 and safety), stutter })
  // A kept move offered while a newer move is in flight: before the fix it is signed after it.
  run preFixKeptAfterNewerTest = initWith("pre").then(ask(1)).then(refuse(true)).then(ask(1)).then(offerKept(1))
    .then(land).then(land)
    .then(all { assert(not(noKeptAfterNewer) and not(noOwnRevert) and not(newestLands)), stutter })
  run fixKeptSetAsideTest = initWith("fix").then(ask(1)).then(refuse(true)).then(ask(1)).then(offerKept(1))
    .then(all { assert(asideKept == Set(1)), land }).then(settle(1)).then(offerKept(1))
    .then(all { assert(superseded == Set(1) and signed.length() == 1 and safety), stutter })
  // The widened judgement: an older kept placement of a block with a newer kept placement of it is
  // superseded (typed) and never signed; the newer one lands. Before, it was signed and then overwritten.
  run fixOlderKeptByNewerKeptTest = initWith("fix").then(ask(1)).then(refuse(true)).then(ask(1)).then(refuse(true))
    .then(offerKept(1))
    .then(all { assert(superseded == Set(1) and keptByKept == Set(1) and kept == Set(2)), offerKept(2) }).then(land)
    .then(all { assert(signed.length() == 1 and signedLastOf(1) == 2 and quiescent and safety), stutter })
  run preFixOlderKeptSignedThenOverwrittenTest = initWith("pre").then(ask(1)).then(refuse(true)).then(ask(1))
    .then(refuse(true)).then(offerKept(1)).then(land).then(offerKept(2)).then(land)
    .then(all { assert(signed.length() == 2 and signedLastOf(1) == 2 and superseded == Set()), stutter })
  // No identity declared (Canvas, Chat): two kept moves are both signed; nothing is judged superseded.
  run undeclaredNeverSupersededTest = initWith("fix").then(ask(0)).then(refuse(true)).then(ask(0)).then(refuse(true))
    .then(offerKept(1)).then(land).then(offerKept(2)).then(land)
    .then(all { assert(signed.length() == 2 and superseded == Set() and safety), stutter })
}
