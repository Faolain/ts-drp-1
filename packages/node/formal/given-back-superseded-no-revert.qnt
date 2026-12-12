// MODEL (fix/kept-move-superseded): a superseded given-back move never brings an older placement back on
// the member's own replica, and never waits behind the member's lag.
//
// Observed: Chromium Grid FPS gate at 4x CPU on ec7d04fb (.logs/realtime-resume-2026-11-10/permove-finish/
// runs/pmf/srcreuse-measure): 14-18 V3RoomKeptMoveSuperseded per run; member blocks end at an older
// placement in the creator's AND the member's own replica (placementsRefused 0); in one run the creator
// has the newest placement of m-21 and the member's own replica does not.
//
// One member, one displacement identity (a Grid block id: a later placement replaces an earlier one).
// Facts taken from the code (examples/v3-room/src/rollover.ts):
//   - The member's own replica applies its own accepted rows in author-sequence order, so the last
//     accepted placement is the one it shows. Every replica converges on the same order once the rows
//     are admitted, so a placement the member shows last is the one every replica ends on.
//   - `ask`: the player places the block (content k = its k-th placement, newer = greater); accepted.
//   - `giveBack`: the settlement window gives an accepted placement back (a durable hand-back record),
//     only while the member is behind ("not reaching the host": settlement unsettledEpochs >= window -
//     V3_ROOM_NOT_REACHING_HOST_MARGIN), which is when its rows miss the window.
//   - `offerGiven`: the kept batch handles one listed record (offerKept). Superseded: the session's newest
//     accepted placement of the identity is a different move (the `latest` map; after a reload, the room's
//     durable supersededBy).
//       pre  (ec7d04fb) the given-back placement is signed again with its record (only its row may
//            consume the record); the newer placement is then offered again as a NEW move, in a second
//            await (`reofferNewer`). That move takes what the epoch's budget leaves (keptRoomLeft); with
//            none left it is kept, and a kept new move is offered only when the member is not behind
//            (watchKept `fresh`).
//       fix  the record is declined (declineHandBack: one durable plan write, the record's backlog slot
//            is freed) and the move is reported superseded. Nothing older is signed, so nothing newer is
//            signed again.
//   - `offerKept`: a kept new move offered once the budget has room and the member is not behind.
//   - The budget (`room`) and the lag (`behind`) are the environment: either can change at any step.
//
// Invariants:
//   noOwnRevert   the member's own replica shows its newest accepted placement: no older placement is
//                 accepted after a newer one (pre: violated one step after a superseded given-back);
//   newestCarried the newest accepted placement is the last accepted row, or still to be offered
//                 (pending or kept): it is never lost;
//   accounted     every given-back record is listed, signed again, or declined as superseded;
//   safety = all three.
// Witnesses (violated = reachable): neverSuperseded, neverDeclined, neverKeptNewer (pre).
//
// Commands (repo root; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   F=packages/node/formal/given-back-superseded-no-revert.qnt M=--main=givenBackSupersededNoRevert
//   quint typecheck $F
//   quint test $F $M --match 'Test$'
//   quint run $F $M --init init --step step --invariant safety --max-samples 20000 --max-steps 14   # [ok]
//   quint run $F $M --init initPreFix --step step --invariant noOwnRevert ...                     # violation
//   quint verify $F $M --init init --step step --backend apalache --apalache-version=0.56.1 \
//     --max-steps=10 --invariants safety                                                           # [ok]
//   quint verify $F $M --init initPreFix ... --invariants noOwnRevert                              # violation
module givenBackSupersededNoRevert {
  pure val NM = 3          // placements the player asks for
  pure val NONE = -1

  var accepted: List[int]  // the member's accepted placements of the block, in author-sequence order
  var asked: int
  var listed: Set[int]     // given-back records (by the placement they carry), not yet handled
  var given: Set[int]      // ghost: every placement ever given back
  var reissued: Set[int]   // ghost: records consumed by a row signing the placement again
  var declined: Set[int]   // ghost: records declined as superseded
  var pending: int         // pre: the newer placement between the given-back's issue and its re-offer
  var kept: Set[int]       // pre: newer placements kept as new moves
  var room: bool           // the epoch's budget leaves a kept re-offer room (keptRoomLeft)
  var behind: bool         // the member is not reaching the host (notReachingHost)
  var mode: str

  def newest: int = accepted.foldl(NONE, (m, x) => if (x > m) x else m)
  def last: int = if (accepted.length() == 0) NONE else accepted[accepted.length() - 1]

  action initWith(m: str, r: bool, b: bool): bool = all {
    accepted' = List(), asked' = 0, listed' = Set(), given' = Set(), reissued' = Set(), declined' = Set(),
    pending' = NONE, kept' = Set(), mode' = m, room' = r, behind' = b,
  }
  action init = { nondet r = Set(true, false).oneOf() nondet b = Set(true, false).oneOf() initWith("fix", r, b) }
  action initPreFix = { nondet r = Set(true, false).oneOf() nondet b = Set(true, false).oneOf() initWith("pre", r, b) }

  // Every action also sets the environment for the next state (r, b): the epoch fills or a later epoch
  // opens; the member falls behind or catches up.
  action env(r: bool, b: bool): bool = all { room' = r, behind' = b }

  action ask(r: bool, b: bool): bool = all {
    asked < NM, pending == NONE,
    accepted' = accepted.append(asked + 1), asked' = asked + 1,
    listed' = listed, given' = given, reissued' = reissued, declined' = declined, pending' = pending,
    kept' = kept, mode' = mode, env(r, b),
  }

  // An accepted placement never given back yet, while the member is behind.
  action giveBack(c: int, r: bool, b: bool): bool = all {
    behind, pending == NONE, accepted.indices().exists(i => accepted[i] == c), not(given.contains(c)),
    listed' = listed.union(Set(c)), given' = given.union(Set(c)),
    accepted' = accepted, asked' = asked, reissued' = reissued, declined' = declined, pending' = pending,
    kept' = kept, mode' = mode, env(r, b),
  }

  // offerKept for one listed record; given-back moves are offered whatever the lag (they hold a record),
  // within what the epoch's budget leaves.
  action offerGiven(c: int, r: bool, b: bool): bool = all {
    listed.contains(c), pending == NONE, room,
    val n = newest
    val superseded = n != NONE and n != c
    if (superseded and mode == "fix") all {
      listed' = listed.exclude(Set(c)), declined' = declined.union(Set(c)),
      accepted' = accepted, reissued' = reissued, pending' = pending,
    } else all {
      listed' = listed.exclude(Set(c)), reissued' = reissued.union(Set(c)),
      accepted' = accepted.append(c), declined' = declined,
      pending' = if (superseded) n else NONE,
    },
    asked' = asked, given' = given, kept' = kept, mode' = mode, env(r, b),
  }

  // pre: the second await of offerKept: the newer placement offered again as a new move, or kept.
  action reofferNewer(r: bool, b: bool): bool = all {
    pending != NONE,
    if (room) all { accepted' = accepted.append(pending), kept' = kept }
    else all { accepted' = accepted, kept' = kept.union(Set(pending)) },
    pending' = NONE,
    asked' = asked, listed' = listed, given' = given, reissued' = reissued, declined' = declined, mode' = mode,
    env(r, b),
  }

  // pre: a kept new move, offered once the budget has room and the member reaches the host again. A kept
  // new move older than the newest accepted placement is not offered (superseded && !givenBack).
  action offerKept(k: int, r: bool, b: bool): bool = all {
    kept.contains(k), pending == NONE, room, not(behind),
    accepted' = if (k < newest) accepted else accepted.append(k), kept' = kept.exclude(Set(k)),
    pending' = pending, asked' = asked, listed' = listed, given' = given, reissued' = reissued,
    declined' = declined, mode' = mode, env(r, b),
  }

  action stutter(r: bool, b: bool): bool = all {
    accepted' = accepted, asked' = asked, listed' = listed, given' = given, reissued' = reissued,
    declined' = declined, pending' = pending, kept' = kept, mode' = mode, env(r, b),
  }

  action step = {
    nondet r = Set(true, false).oneOf()
    nondet b = Set(true, false).oneOf()
    nondet c = 1.to(NM).oneOf()
    any { ask(r, b), giveBack(c, r, b), offerGiven(c, r, b), reofferNewer(r, b), offerKept(c, r, b), stutter(r, b) }
  }

  val noOwnRevert = last == newest
  val newestCarried = newest == NONE or last == newest or pending == newest or kept.contains(newest)
  val accounted = given == listed.union(reissued).union(declined)
  val safety = noOwnRevert and newestCarried and accounted

  // Witnesses (violated = reachable).
  val neverSuperseded = declined.size() == 0 and pending == NONE and kept.size() == 0
  val neverDeclined = declined.size() == 0
  val neverKeptNewer = kept.size() == 0

  // Placements 1 and 2; 1 is given back while behind and offered with budget left. The fix declines it.
  run fixDeclinesTest = initWith("fix", true, true).then(ask(true, true)).then(ask(true, true))
    .then(giveBack(1, true, true))
    .then(all { assert(listed == Set(1)), offerGiven(1, true, true) })
    .then(all { assert(safety and accepted == List(1, 2) and declined == Set(1) and listed == Set()), stutter(true, true) })
  // The same before the fix: placement 1 is signed after 2 (the revert), then 2 again.
  run preFixRevertsTest = initWith("pre", true, true).then(ask(true, true)).then(ask(true, true))
    .then(giveBack(1, true, true)).then(offerGiven(1, true, true))
    .then(all { assert(accepted == List(1, 2, 1) and not(noOwnRevert) and newestCarried and pending == 2), reofferNewer(true, true) })
    .then(all { assert(accepted == List(1, 2, 1, 2) and noOwnRevert), stutter(true, true) })
  // Before the fix, with the budget spent after the given-back's issue, the newer placement is kept and
  // waits for the member to reach the host: the revert lasts while the member is behind.
  run preFixRevertLastsWhileBehindTest = initWith("pre", true, true).then(ask(true, true)).then(ask(true, true))
    .then(giveBack(1, true, true)).then(offerGiven(1, false, true)).then(reofferNewer(true, true))
    .then(all { assert(kept == Set(2) and accepted == List(1, 2, 1) and not(noOwnRevert)), stutter(true, true) })
    // Still behind: offerKept's guard (not(behind)) holds the newer placement back.
    .then(all { assert(behind and kept == Set(2) and not(noOwnRevert)), stutter(true, false) })
    .then(offerKept(2, true, false))
    .then(all { assert(accepted == List(1, 2, 1, 2) and noOwnRevert and kept == Set()), stutter(true, false) })
}
