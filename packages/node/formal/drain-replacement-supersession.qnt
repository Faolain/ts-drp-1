// MODEL (fix/drain-replacement-supersession, decision row 120): the settlement drain never carries an
// own move that a newer own move of the same identity supersedes, so the identity's settled value is the
// author's newest move that was not declined.
//
// Observed: browser Grid at 4x (diag leg gbi-diag4x-0012-1, block m-1). A member reissued a given-back
// stone (row 324), then placed the same block as sand (325). The epoch closed without both. The next
// install's drain carried the stone (324 -> 334) and stopped (rule R: its caller held a newer offer), so
// the sand row waited for the install after, whose drain replaced in sequence order: the sand (source
// 325 -> 336) before the stone (334 -> 344). The creator admitted 336, then the stone's next carrier 349:
// both replicas ended with the older stone (conservation failed).
//
// Facts taken from the code (packages/node/src/v3-room.ts):
//   - issue: the author's move gets a row at the next author sequence, in the order the author asked
//     (origin order); a move keeps its origin across every carrier row (replacement links, reissues).
//   - commit: the creator admits a member's rows of the current epoch in author-sequence order (a
//     member's sequences are contiguous), and each admitted row sets its identity's value (a later
//     placement replaces an earlier one), so the creator's value is the last admitted row's move.
//   - seal: the epoch closes; every carrier row it did not admit is displaced (an eligible plan entry).
//   - drain (drainSettlementOutbox, at the next install): replaces eligible entries in plan (source
//     sequence) order, each with a new row at the next sequence; rule R (the caller already holds a newer
//     offer) may stop it after any number of replacements, and the rest stay eligible for the next
//     install. A replacement carries its source's move unchanged.
//
// Variants (`mode`):
//   pre  (9b6200cbc) every eligible entry is replaced.
//   fix  an eligible entry whose move a newer own move of the same identity (a later origin, any carrier
//        issued) supersedes is declined (newerOwnMovesOf; the entry becomes `expire` + handedBack
//        "superseded", no record): it is never replaced again. The rest are replaced as before.
//
// Invariants:
//   settledNewest        once every move of an identity is settled (committed or declined), the creator's
//                        value of that identity is its newest own move that was not declined (pre:
//                        violated: the rule R split makes the older move's carrier sequence pass the newer
//                        move's source, and it commits after it);
//   newestNeverDeclined  a declined move has a newer issued move of its identity: the newest move of an
//                        identity is never declined (nothing the author last asked for is lost);
//   safety = both.
// Witnesses (violated = reachable): neverDeclined (fix), neverSettled.
//
// Commands (repo root; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   F=packages/node/formal/drain-replacement-supersession.qnt M=--main=drainReplacementSupersession
//   quint typecheck $F
//   quint test $F $M --match 'Test$'
//   quint run $F $M --init init --step step --invariant safety --max-samples 20000 --max-steps 14   # [ok]
//   quint run $F $M --init initPreFix --step step --invariant settledNewest ...                   # violation
//   quint verify $F $M --init init --step step --backend apalache --apalache-version=0.56.1 \
//     --max-steps=10 --invariants safety                                                           # [ok]
//   quint verify $F $M --init initPreFix ... --invariants settledNewest                            # violation
module drainReplacementSupersession {
  pure val NM = 3                      // moves the author asks for (move k has origin k)
  pure val MOVES = 1.to(NM)
  pure val IDS = Set("a", "b")         // displacement identities (Grid: block ids)
  pure val MAX_SEQ = 12

  var asked: int                       // moves asked so far (moves 1..asked are issued)
  var ident: int -> str                // each move's identity
  var status: int -> str               // "none" | "live" | "displaced" | "committed" | "declined"
  var carrier: int -> int              // each move's newest carrier row (author sequence)
  var nextSeq: int
  var value: str -> int                // the creator's value per identity (0: no own move admitted)
  var mode: str

  action initMode(m: str): bool = all {
    asked' = 0,
    ident' = MOVES.mapBy(_ => "a"),
    status' = MOVES.mapBy(_ => "none"),
    carrier' = MOVES.mapBy(_ => 0),
    nextSeq' = 1,
    value' = IDS.mapBy(_ => 0),
    mode' = m,
  }
  action init = initMode("fix")
  action initPreFix = initMode("pre")

  // A newer own move of the same identity has been issued (it has a carrier row).
  def superseded(m: int): bool =
    MOVES.exists(n => n > m and status.get(n) != "none" and ident.get(n) == ident.get(m))

  action issue(i: str): bool = all {
    asked < NM, nextSeq <= MAX_SEQ,
    val m = asked + 1
    all {
      asked' = m,
      ident' = ident.set(m, i),
      status' = status.set(m, "live"),
      carrier' = carrier.set(m, nextSeq),
      nextSeq' = nextSeq + 1,
      value' = value, mode' = mode,
    },
  }

  // The creator admits the member's next row of the epoch (author-sequence order).
  action commit(m: int): bool = all {
    status.get(m) == "live",
    MOVES.forall(n => (status.get(n) == "live" and n != m) implies carrier.get(n) > carrier.get(m)),
    status' = status.set(m, "committed"),
    value' = value.set(ident.get(m), m),
    asked' = asked, ident' = ident, carrier' = carrier, nextSeq' = nextSeq, mode' = mode,
  }

  // The epoch closes: every carrier row it did not admit is displaced.
  action seal: bool = all {
    MOVES.exists(m => status.get(m) == "live"),
    status' = MOVES.mapBy(m => if (status.get(m) == "live") "displaced" else status.get(m)),
    asked' = asked, ident' = ident, carrier' = carrier, nextSeq' = nextSeq, value' = value, mode' = mode,
  }

  // The next install's drain: (fix) declines every superseded eligible entry, then replaces the first
  // `k` of the rest in source-sequence order (rule R stops it there; k >= the number left: no stop).
  action drain(k: int): bool = all {
    MOVES.exists(m => status.get(m) == "displaced"),
    val declined = MOVES.filter(m => mode == "fix" and status.get(m) == "displaced" and superseded(m))
    val rest = MOVES.filter(m => status.get(m) == "displaced" and not(m.in(declined)))
    val rank = MOVES.mapBy(m => rest.filter(n => carrier.get(n) < carrier.get(m)).size())
    val replaced = rest.filter(m => rank.get(m) < k)
    all {
      nextSeq + replaced.size() <= MAX_SEQ + 1,
      status' = MOVES.mapBy(m =>
        if (m.in(declined)) "declined" else if (m.in(replaced)) "live" else status.get(m)),
      carrier' = MOVES.mapBy(m => if (m.in(replaced)) nextSeq + rank.get(m) else carrier.get(m)),
      nextSeq' = nextSeq + replaced.size(),
      asked' = asked, ident' = ident, value' = value, mode' = mode,
    },
  }

  action step = any {
    nondet i = IDS.oneOf()
    issue(i),
    nondet m = MOVES.oneOf()
    commit(m),
    seal,
    nondet k = 1.to(NM).oneOf()
    drain(k),
  }

  // The newest issued move of identity i that was not declined (0: none).
  def newestKept(i: str): int =
    MOVES.filter(m => status.get(m) != "none" and status.get(m) != "declined" and ident.get(m) == i)
      .fold(0, (acc, m) => if (m > acc) m else acc)
  def settledId(i: str): bool =
    MOVES.forall(m => ident.get(m) == i implies status.get(m).in(Set("none", "committed", "declined")))

  val settledNewest = IDS.forall(i => settledId(i) implies value.get(i) == newestKept(i))
  // A declined move always has a newer issued move of its identity: the newest is never declined.
  val newestNeverDeclined = MOVES.forall(m => (status.get(m) == "declined") implies superseded(m))
  val safety = settledNewest and newestNeverDeclined

  // Witnesses (violated = reachable).
  val neverDeclined = MOVES.forall(m => status.get(m) != "declined")
  val neverSettled = not(asked == NM and IDS.forall(i => settledId(i)))

  // The trace's shape: the older move (1) then the newer (2) of one block, both displaced; rule R carries
  // only the older; the next drain replaces in sequence order (2's source before 1's new carrier) and both
  // commit. Before the fix the older move settles.
  run preFixInvertsTest = initPreFix.then(issue("a")).then(issue("a")).then(seal)
    .then(all { assert(status.get(1) == "displaced" and status.get(2) == "displaced"), drain(1) })
    .then(all { assert(carrier.get(1) == 3 and status.get(2) == "displaced"), seal })
    .then(drain(3))
    .then(all { assert(carrier.get(2) == 4 and carrier.get(1) == 5), commit(2) })
    .then(commit(1))
    .then(all { assert(value.get("a") == 1 and not(settledNewest)), issue("b") })
  // The fix declines the older move at the first drain; the newer one is carried and settles.
  run fixDeclinesTest = init.then(issue("a")).then(issue("a")).then(seal)
    .then(all { assert(status.get(1) == "displaced"), drain(1) })
    .then(all { assert(status.get(1) == "declined" and carrier.get(2) == 3), commit(2) })
    .then(all { assert(value.get("a") == 2 and settledNewest and safety), issue("b") })
  // Another identity's move is never declined by this one's.
  run fixOtherIdentityTest = init.then(issue("a")).then(issue("b")).then(seal).then(drain(3))
    .then(all { assert(status.get(1) == "live" and status.get(2) == "live"), commit(1) })
    .then(commit(2))
    .then(all { assert(value.get("a") == 1 and value.get("b") == 2 and safety), issue("a") })
}
