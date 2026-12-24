// A member that is not a Writer (a Grid referee) stops following the room.
//
// Every enrolled member issues one author fence per epoch, Writer or not; only a Writer issues moves.
// An install whose successor does not make the member a Writer puts the member's own row of the closed
// epoch in custody, and every later install re-authenticates each held row under the ACL of the epoch
// that admitted it. A member outside the successor's ACL is also asked whether it holds any such row at
// all (the custodian gate: historical issuance, plane recovery and the cold reopen each ask it).
// Both checks asked for a Writer of the row's epoch. The fence of a referee epoch fails both, so the
// member installs one more epoch and never another, and reopening asks the same question again.
//
// Rule under test: custody of a row follows the rule that admitted it. A Writer of the row's epoch keeps
// any row; an enrolled non-Writer keeps its own author fence; nobody else keeps anything. The gate asks
// for enrolment in the row's epoch. Custody grants no write: moves are admitted from the current ACL.
//   SOUND: that rule at both checks.
//   Broken controls:
//     base       - the shipped checks: both ask for a Writer.
//     writerGate - only the row check is fixed: a removed member whose Writer rows are retired holds
//                  nothing but referee fences, and the gate refuses it.
//     anyRow     - the row check asks for enrolment only: a move a referee signed for itself is kept.
module memberFenceCustody {
  pure val MAX_EPOCH = 5
  pure val ROLES = Set("writer", "referee", "none")

  type Mutants = { writerRow: bool, writerGate: bool, anyRow: bool }
  pure val SOUND: Mutants = { writerRow: false, writerGate: false, anyRow: false }

  // An own row of a closed epoch. role: the member's role in the row's epoch.
  type Row = { epoch: int, kind: str, role: str }

  var mu: Mutants
  var epoch: int          // the epoch the member's client is in
  var role: str           // the member's role there
  var held: Set[Row]      // own rows, of the current epoch and in custody
  var admitted: Set[Row]  // own rows the room admitted
  var refused: Set[Row]   // the held rows that stopped the last install
  var gated: bool         // the custodian gate stopped it

  action initWith(m: Mutants): bool = all {
    mu' = m, epoch' = 0, role' = "writer", held' = Set({ epoch: 0, kind: "fence", role: "writer" }),
    admitted' = Set({ epoch: 0, kind: "fence", role: "writer" }), refused' = Set(), gated' = false,
  }
  action init = initWith(SOUND)
  action initBase = initWith({ ...SOUND, writerRow: true, writerGate: true })
  action initWriterGate = initWith({ ...SOUND, writerGate: true })
  action initAnyRow = initWith({ ...SOUND, anyRow: true })

  def running: bool = refused == Set() and not(gated)
  pure def rowAuthorized(m: Mutants, r: Row): bool =
    r.role == "writer" or (not(m.writerRow) and r.role == "referee" and (r.kind == "fence" or m.anyRow))
  pure def custodian(m: Mutants, r: Row): bool =
    r.role == "writer" or (not(m.writerGate) and r.role == "referee")

  // The member signs a move. The room admits it only from a Writer of the current epoch; a client that is
  // not one can still have signed the row into its own store.
  action move: bool = {
    val row = { epoch: epoch, kind: "move", role: role }
    all {
      running,
      role != "none",
      held' = held.union(Set(row)),
      admitted' = if (role == "writer") admitted.union(Set(row)) else admitted,
      mu' = mu, epoch' = epoch, role' = role, refused' = refused, gated' = gated,
    }
  }

  // The creator closes the epoch with this member in role `target`; the member installs the successor, or
  // reopens into it (the same checks). `retired`: held rows retirement released before.
  action install(target: str, retired: Set[Row]): bool = {
    val kept = held.exclude(retired)
    val bad = kept.filter(r => r.epoch < epoch and not(rowAuthorized(mu, r)))
    // The row of the epoch being closed is authenticated by the live plane, not from custody.
    val stopped = target == "none" and kept != Set() and not(kept.exists(r => custodian(mu, r)))
    val fence = { epoch: epoch + 1, kind: "fence", role: target }
    all {
      running,
      epoch < MAX_EPOCH,
      retired.forall(r => r.epoch < epoch),
      if (bad != Set() or stopped) all {
        refused' = bad, gated' = stopped, held' = kept, epoch' = epoch, role' = role, admitted' = admitted,
      } else all {
        refused' = refused, gated' = gated, epoch' = epoch + 1, role' = target,
        held' = if (target == "none") kept else kept.union(Set(fence)),
        admitted' = if (target == "none") admitted else admitted.union(Set(fence)),
      },
      mu' = mu,
    }
  }

  action step = any {
    move,
    nondet target = ROLES.oneOf()
    nondet retired = held.powerset().oneOf()
    install(target, retired),
  }

  // Only a row the room never admitted can stop the member from following it.
  val follows: bool = not(gated) and refused.forall(r => not(admitted.contains(r)))
  // Nothing a non-Writer signed is carried past its epoch, except its author fence.
  val onlyAdmittedKept: bool = held.forall(r => r.epoch >= epoch - 1 or admitted.contains(r))
  val safety: bool = follows and onlyAdmittedKept

  // Reached: a member outside the ACL that holds only referee fences, and one made referee again after that.
  val reachedRemovedWithRefereeFence: bool =
    role == "none" and epoch > 2 and held != Set() and held.forall(r => r.role == "referee")
  val reachedReadded: bool =
    role == "referee" and epoch > 3 and held.exists(r => r.role == "referee" and r.epoch < epoch - 1)

  // Removed from every role and made referee again (the reported case), and simply left a referee.
  run readdedRefereeFollowsTest = init
    .then(install("referee", Set())).then(install("none", Set())).then(install("referee", Set()))
    .then(install("referee", Set()))
    .expect(epoch == 4 and safety)
  run baseStopsReaddedRefereeTest = initBase
    .then(install("referee", Set())).then(install("none", Set())).then(install("referee", Set()))
    .expect(epoch == 2 and not(follows))
  run baseStopsRefereeTest = initBase
    .then(install("referee", Set())).then(install("referee", Set())).then(install("referee", Set()))
    .expect(epoch == 2 and not(follows))
  run writerGateStopsRemovedRefereeTest = initWriterGate
    .then(install("referee", Set())).then(install("referee", Set({ epoch: 0, kind: "fence", role: "writer" })))
    .then(install("none", Set()))
    .expect(epoch == 2 and gated and not(follows))
  run ownMoveOfRefereeRefusedTest = init
    .then(install("referee", Set())).then(move).then(install("referee", Set())).then(install("referee", Set()))
    .expect(epoch == 2 and refused == Set({ epoch: 1, kind: "move", role: "referee" }) and safety)
  run anyRowKeepsMoveTest = initAnyRow
    .then(install("referee", Set())).then(move).then(install("referee", Set())).then(install("referee", Set()))
    .expect(epoch == 3 and not(onlyAdmittedKept))
}
