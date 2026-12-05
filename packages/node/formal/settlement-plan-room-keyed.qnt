// MODEL (fix/settle-custody-room-keyed, decision row 119): a settlement plan keys an entry by its row's
// room and sequence, never by the sequence alone.
//
// Observed: tests/app-rollover-delivery-grid-migrated-native.test.ts at 5c0e1d465 (and ec7d04fbc,
// 93ee9e8ad), 7 of 50 box runs of diag ac43c641f: the redirected Writer refused every offer from about
// epoch 3 (APP_ROLLOVER_MIGRATED_TIMEOUT). Each receive threw "creator source custody plan conflicts"
// (v3-live retainCreatorAcceptedSourceCustody) on its own current fence at sequence 2, because the plan
// held the source room's row 2 as an inherited entry. Every failure had that one signature.
//
// Facts taken from the code:
//   - A Writer that followed a migration live keeps one settlement plan for its target scope. The
//     migration carries each of its source-room rows still pending at the redirect into that plan: an
//     inherited entry (inheritance.sourceObjectId = the source room), or an external one (sourceObjectId).
//   - Its own target lineage restarts at author sequence 0, so its own rows reach the source rows' ordinals.
//   - A receive's custody writes the closing epoch's own current fence as an entry (`expire`, its source
//     context, no room). It looks the row's entry up first and refuses one whose digest is not the row's.
//   - The room merge (v3-room mergedSettlementPlan) looks a scanned own row's entry up the same way and
//     refuses one that differs ("v3 room settlement plan source differs").
//   - The store (issuance-store copySettlementPlan) holds one entry per plan key, in ascending key order.
//
// Variants (`mode`):
//   pre   (.. 5c0e1d465) the plan key is the sequence alone: custody and the merge find the source room's
//         entry for an own row at its ordinal and refuse; the store refuses two entries at one ordinal.
//   fix   the plan key is (room, sequence), room = sourceObjectId ?? inheritance.sourceObjectId (undefined
//         for an own row); the store orders by sequence, the own row first, then rooms.
//
// Invariants:
//   custodyAccepted  no own fence's custody is refused (pre: violated, the migrated Grid shape);
//   mergeAccepted    no merge of an own displaced row is refused (pre: violated);
//   storeAccepted    no plan write is refused for a shared key (pre: violated when lookups are room-keyed
//                    but the store is not; here the lookups refuse first);
//   entryIsItsRow    each row's lookup finds only its own entry;
//   safety = all four.
//
// Commands (packages/node/formal; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   quint typecheck settlement-plan-room-keyed.qnt
//   quint test settlement-plan-room-keyed.qnt --main=settlementPlanRoomKeyed --match 'Test$'
//   quint run settlement-plan-room-keyed.qnt --main=settlementPlanRoomKeyed --init init --step step \
//     --invariant safety --max-samples 20000 --max-steps 10 --seed 7                                # [ok]
//   quint run ... --init initPreFix ... --invariant custodyAccepted                                # violation
//   quint verify settlement-plan-room-keyed.qnt --main=settlementPlanRoomKeyed --init init --step step \
//     --backend apalache --apalache-version=0.56.1 --max-steps=8 --invariants safety                # [ok]
module settlementPlanRoomKeyed {
  pure val SEQS = 0.to(1)
  pure val MAX_SEQ = 1
  pure val OWN = "own"
  pure val SOURCE = "source"

  // An entry is written for one row: its room and sequence (its digest is that row's).
  type Row = { room: str, seq: int }

  var mode: str
  var redirected: bool
  var plan: Set[Row]          // the target scope's entries, each by the row it was written for
  var ownNext: int            // the next own target author sequence (the lineage restarts at 0)
  var custodyRefused: bool    // "creator source custody plan conflicts"
  var mergeRefused: bool      // "v3 room settlement plan source differs"
  var storeRefused: bool      // the store refused the plan write

  action initMode(m: str): bool = all {
    mode' = m, redirected' = false, plan' = Set(), ownNext' = 0,
    custodyRefused' = false, mergeRefused' = false, storeRefused' = false,
  }
  action init = initMode("fix")
  action initPreFix = initMode("pre")

  // The plan key: pre, the sequence alone; fix, the row's room and sequence.
  def key(r: Row): (str, int) = if (mode == "pre") ("", r.seq) else (r.room, r.seq)
  def lookup(r: Row): Set[Row] = plan.filter(e => key(e) == key(r))
  def storeAccepts(p: Set[Row]): bool = p.forall(a => p.forall(b => a == b or key(a) != key(b)))
  def healthy: bool = not(custodyRefused) and not(mergeRefused) and not(storeRefused)

  // The redirect: the migration carries the source-room rows still pending (any subset) into the plan.
  action redirectWith(pending: Set[int]): bool = all {
    not(redirected),
    plan' = pending.map(s => { room: SOURCE, seq: s }),
    redirected' = true,
    mode' = mode, ownNext' = ownNext,
    custodyRefused' = custodyRefused, mergeRefused' = mergeRefused, storeRefused' = storeRefused,
  }
  action redirect: bool = {
    nondet pending = SEQS.powerset().oneOf()
    redirectWith(pending)
  }

  // The Writer issues its next own target row (a move or a fence).
  action issueOwn: bool = all {
    redirected, healthy, ownNext <= MAX_SEQ,
    ownNext' = ownNext + 1,
    mode' = mode, redirected' = redirected, plan' = plan,
    custodyRefused' = custodyRefused, mergeRefused' = mergeRefused, storeRefused' = storeRefused,
  }

  // Write one own row's entry after its lookup: a found entry for another row refuses (custody or merge),
  // the row's own entry is kept, and otherwise the store takes the new entry or refuses the plan.
  def conflictFor(s: int): bool = lookup({ room: OWN, seq: s }).exists(e => e != { room: OWN, seq: s })
  def heldFor(s: int): bool = plan.contains({ room: OWN, seq: s })
  def storeTakes(s: int): bool = storeAccepts(plan.union(Set({ room: OWN, seq: s })))
  action writeOwn(s: int, isCustody: bool): bool = all {
    redirected, healthy, s < ownNext,
    custodyRefused' = (custodyRefused or (isCustody and conflictFor(s))),
    mergeRefused' = (mergeRefused or (not(isCustody) and conflictFor(s))),
    storeRefused' = (storeRefused or (not(conflictFor(s)) and not(heldFor(s)) and not(storeTakes(s)))),
    plan' = (if (conflictFor(s) or heldFor(s) or not(storeTakes(s))) plan else plan.union(Set({ room: OWN, seq: s }))),
    mode' = mode, redirected' = redirected, ownNext' = ownNext,
  }

  // A receive's custody of the closing epoch's own current fence.
  action custody: bool = {
    nondet s = SEQS.oneOf()
    writeOwn(s, true)
  }
  // An install's merge of an own displaced row (a fence that missed its Cut, or a move).
  action mergeOwn: bool = {
    nondet s = SEQS.oneOf()
    writeOwn(s, false)
  }

  action step = any { redirect, issueOwn, custody, mergeOwn }

  val custodyAccepted = not(custodyRefused)
  val mergeAccepted = not(mergeRefused)
  val storeAccepted = not(storeRefused)
  val entryIsItsRow = Set(OWN, SOURCE).forall(room => SEQS.forall(s =>
    lookup({ room: room, seq: s }).forall(e => e == { room: room, seq: s })))
  val safety = custodyAccepted and mergeAccepted and storeAccepted and entryIsItsRow

  // Witness (violated = reachable): an own row and a source-room row share an ordinal in one plan.
  val noSharedOrdinal = not(SEQS.exists(s => plan.contains({ room: OWN, seq: s }) and plan.contains({ room: SOURCE, seq: s })))

  // The migrated Grid shape (diag ac43c641f, there at ordinal 2): the source row at the last ordinal is
  // pending at the redirect; the Writer issues its own fences up to that ordinal; the receive's custody of
  // the last one.
  run fixCustodyBesideInheritedTest = initMode("fix").then(redirectWith(Set(1))).then(issueOwn).then(issueOwn)
    .then(writeOwn(1, true))
    .then(all { assert(safety and plan == Set({ room: OWN, seq: 1 }, { room: SOURCE, seq: 1 })), issueOwn.fail() })
  run preFixCustodyConflictTest = initMode("pre").then(redirectWith(Set(1))).then(issueOwn).then(issueOwn)
    .then(writeOwn(1, true))
    .then(all { assert(custodyRefused and not(custodyAccepted) and not(entryIsItsRow)), issueOwn.fail() })
  run preFixMergeSourceDiffersTest = initMode("pre").then(redirectWith(Set(0))).then(issueOwn)
    .then(writeOwn(0, false))
    .then(all { assert(mergeRefused and not(mergeAccepted)), issueOwn.fail() })
  run fixMergeBesideInheritedTest = initMode("fix").then(redirectWith(Set(0, 1))).then(issueOwn).then(issueOwn)
    .then(writeOwn(1, false)).then(writeOwn(0, true))
    .then(all { assert(safety and not(noSharedOrdinal) and plan.size() == 4), writeOwn(0, false) })
}
