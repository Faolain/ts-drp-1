// MODEL (R0, 2026-11-23): a member's completed recipient lull asks for retained history once, and only
// when its plane refused ingress since the last lull repair.
//
// Before: every completed lull step ("done", "maintained") called requestRetainedHistory(); on the
// shipped RoomNetwork that is the cold-join schedule, seven requests over 15 s, each a full targeted
// retained republish of the member's epoch journal to the creator plus a HISTORY_REQUEST the creator
// answers with its own republish (gate-inst-w1x-e1: 27 lulls x 7 = 189 of 252 s of member triggers).
// The lull's stated purpose is the arrivals its boundary made the bounded input pool refuse. Track AA's
// refused/capacity gaps repair those too; this model leaves Track AA out, so the lull's one conditional
// request alone must carry the liveness (the coordinator kept it as insurance).
//
// Rows: creator rows "c0", "c1" (the creator's own moves) and member rows "m0" (the member's own move).
// A request is answered both ways, as RoomNetwork #performRequest does: the creator sends what it holds
// (HISTORY_REQUEST) and the member republishes its retained epoch journal to the creator
// (publisher(creatorPeerId)), which carries every row the member holds, creator rows included.
// Creator restore (decision row 75, move-level supersession): a restored creator copy lacks rows of the
// open epoch that the member holds; resumeAfterSupersession needs them delivered (v3-room.ts
// "catch-up incomplete ... deliver them and retry"). The reconnect is a peer-connection request, not a
// lull, so R0 does not touch it. Rows nobody else holds are out of scope (G6: never healed).
//
// Variants:
//   init        R0: one request iff a refusal since the last lull repair;
//   initPreFix  the cold-join schedule after every completed lull (7 requests, refused or not);
//   initNoRepair  the lull asks nothing (dropping the lull's repair; Track AA not modelled).
// Invariants:
//   lullAsksOnlyAfterRefusal  a completed lull asked at most once, and only after a refusal (the fix);
//   quietConverged  once quiet (nothing on the wire, no request outstanding, no reconnect owed, no refusal
//                   since the last lull repair), the member holds every row the creator holds (the refused
//                   rows were repaired) and the creator holds every row the member holds (supersession
//                   recovery served after a restore);
//   safety = lullAsksOnlyAfterRefusal and quietConverged.
//
// Commands (repository root; F=$PWD/packages/node/formal/retained-lull-repair.qnt; export
// JAVA_HOME=/opt/homebrew/opt/openjdk@17 PATH=$JAVA_HOME/bin:$PATH):
//   npx quint typecheck $F
//   npx quint test $F --main retainedLullRepair --match 'Test$'
//   npx quint run $F --main retainedLullRepair --init init --step step --invariant safety --max-steps 20 --max-samples 20000
//     (--init initPreFix: [violation] lullAsksOnlyAfterRefusal; --init initNoRepair: [violation] quietConverged)
//   npx quint verify $F --main retainedLullRepair --init init --step step --invariants safety --backend apalache \
//     --apalache-version=0.56.1 --max-steps=8
module retainedLullRepair {
  pure val CROWS = Set("c0", "c1")
  pure val MROWS = Set("m0")
  pure val SCHEDULE = 7
  pure val CAP = 8
  type Mode = str  // "fixed" | "preFix" | "noRepair"

  var creatorRows: Set[str]     // rows the creator's current copy holds
  var memberRows: Set[str]      // rows the member's plane admitted
  var wire: Set[str]            // creator rows in flight to the member's gossip ingress
  var refusedSince: bool        // the member's plane refused a copy since its last lull repair (R0's signal)
  var outstanding: int          // retained requests the member sent and the network has not answered yet
  var lastLullAsks: int         // requests the last completed lull sent
  var lastLullRefused: bool     // whether a refusal preceded the last completed lull
  var restored: bool            // the creator copy was restored once
  var reconnectOwed: bool       // the restored creator's connection event has not raised its request yet
  var mode: Mode

  action initWith(m: Mode): bool = all {
    creatorRows' = Set(), memberRows' = Set(), wire' = Set(), refusedSince' = false, outstanding' = 0,
    lastLullAsks' = 0, lastLullRefused' = false, restored' = false, reconnectOwed' = false, mode' = m,
  }
  action init = initWith("fixed")
  action initPreFix = initWith("preFix")
  action initNoRepair = initWith("noRepair")

  action keepLull = all { lastLullAsks' = lastLullAsks, lastLullRefused' = lastLullRefused }
  action keepRestore = all { restored' = restored, reconnectOwed' = reconnectOwed }

  // The creator issues one of its moves and gossips it.
  action creatorIssue(r: str): bool = all {
    CROWS.contains(r), not(creatorRows.contains(r)),
    creatorRows' = creatorRows.union(Set(r)), wire' = wire.union(Set(r)),
    memberRows' = memberRows, refusedSince' = refusedSince, outstanding' = outstanding,
    keepLull, keepRestore, mode' = mode,
  }

  // The member issues its move; it reaches the creator (member-to-creator loss is the creator's side).
  action memberIssue(r: str): bool = all {
    MROWS.contains(r), not(memberRows.contains(r)),
    memberRows' = memberRows.union(Set(r)), creatorRows' = creatorRows.union(Set(r)),
    wire' = wire, refusedSince' = refusedSince, outstanding' = outstanding, keepLull, keepRestore, mode' = mode,
  }

  // A creator copy reaches the member's bounded input pool: admitted, or refused (the pool is full or a
  // boundary holds it). A refusal sets the signal at every refusal site (capture, gossip queue, carry).
  action deliver(r: str, admitted: bool): bool = all {
    wire.contains(r), wire' = wire.exclude(Set(r)),
    if (admitted) all { memberRows' = memberRows.union(Set(r)), refusedSince' = refusedSince }
    else all { memberRows' = memberRows, refusedSince' = true },
    creatorRows' = creatorRows, outstanding' = outstanding, keepLull, keepRestore, mode' = mode,
  }

  // The member's recipient lull completes ("done", "maintained") and asks for retained history.
  action lullDone: bool = {
    val asks = if (mode == "preFix") SCHEDULE else if (mode == "noRepair") 0 else if (refusedSince) 1 else 0
    all {
      lastLullAsks' = asks, lastLullRefused' = refusedSince, refusedSince' = false,
      outstanding' = if (outstanding + asks > CAP) CAP else outstanding + asks,
      creatorRows' = creatorRows, memberRows' = memberRows, wire' = wire, keepRestore, mode' = mode,
    }
  }

  // One request is answered both ways (HISTORY_REQUEST and the member's targeted republish).
  action answer: bool = all {
    outstanding > 0, outstanding' = outstanding - 1,
    memberRows' = memberRows.union(creatorRows), creatorRows' = creatorRows.union(memberRows),
    wire' = wire, refusedSince' = refusedSince, keepLull, keepRestore, mode' = mode,
  }

  // The creator copy is restored: it loses open-epoch rows the member holds (move-level supersession).
  action creatorRestore(lost: Set[str]): bool = all {
    not(restored), lost != Set(), lost.subseteq(creatorRows.intersect(memberRows)),
    creatorRows' = creatorRows.exclude(lost), restored' = true, reconnectOwed' = true,
    memberRows' = memberRows, wire' = wire.exclude(lost), refusedSince' = refusedSince, outstanding' = outstanding,
    keepLull, mode' = mode,
  }

  // The restored creator connects: the member's peer-connection request (not a lull).
  action reconnect: bool = all {
    reconnectOwed, reconnectOwed' = false, restored' = restored,
    outstanding' = if (outstanding + 1 > CAP) CAP else outstanding + 1,
    creatorRows' = creatorRows, memberRows' = memberRows, wire' = wire, refusedSince' = refusedSince,
    keepLull, mode' = mode,
  }

  action step = any {
    nondet r = CROWS.oneOf()
    creatorIssue(r),
    nondet r = MROWS.oneOf()
    memberIssue(r),
    nondet r = CROWS.oneOf()
    nondet a = Set(true, false).oneOf()
    deliver(r, a),
    lullDone,
    answer,
    nondet lost = CROWS.union(MROWS).powerset().oneOf()
    creatorRestore(lost),
    reconnect,
  }

  val lullAsksOnlyAfterRefusal: bool = lastLullAsks <= (if (lastLullRefused) 1 else 0)
  val quiet: bool = wire == Set() and outstanding == 0 and not(reconnectOwed) and not(refusedSince)
  val quietConverged: bool = quiet implies (creatorRows.subseteq(memberRows) and memberRows.subseteq(creatorRows))
  val safety: bool = lullAsksOnlyAfterRefusal and quietConverged

  // A refused creator move is repaired by the next lull's one request.
  run refusedRepairedTest = init
    .then(creatorIssue("c0")).then(deliver("c0", false))
    .then(lullDone).expect(lastLullAsks == 1 and outstanding == 1)
    .then(answer).expect(memberRows == Set("c0") and quiet and safety)

  // No refusal: the lull asks nothing.
  run quietLullAsksNothingTest = init
    .then(creatorIssue("c0")).then(deliver("c0", true))
    .then(lullDone).expect(lastLullAsks == 0 and outstanding == 0 and quiet and safety)

  // A restored creator regains the member's rows through the reconnect request; no lull is needed.
  run restoreServedTest = init
    .then(creatorIssue("c0")).then(deliver("c0", true)).then(memberIssue("m0"))
    .then(creatorRestore(Set("c0", "m0"))).expect(not(creatorRows.contains("c0")))
    .then(reconnect).then(answer).expect(creatorRows == Set("c0", "m0") and quiet and safety)

  // Before the fix: seven requests after a lull with no refusal.
  run preFixAsksSevenTest = initPreFix
    .then(creatorIssue("c0")).then(deliver("c0", true))
    .then(lullDone).expect(lastLullAsks == 7 and not(lullAsksOnlyAfterRefusal))

  // Dropping the lull's repair leaves a refused row unrepaired at a quiet point (no Track AA here).
  run noRepairLosesTest = initNoRepair
    .then(creatorIssue("c0")).then(deliver("c0", false))
    .then(lullDone).expect(quiet and not(quietConverged))
}
