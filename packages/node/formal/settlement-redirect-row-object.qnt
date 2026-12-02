// MODEL (fix/settle-plan-source-differs-2): on a redirected session, a settlement entry names the room of
// its own row, never the session's migration source.
//
// Observed: tests/app-rollover-delivery-grid-migrated-native.test.ts at cand/int7-c5 93ee9e8ad and at
// ec7d04fbc, about half the runs: the redirected Writer's install threw "v3 room settlement plan source
// differs" (v3-room.ts mergedSettlementPlan); every later install refused with it.
//
// Facts taken from the code:
//   - A Writer that followed a migration live runs a redirected session. Its room is the target; the
//     session keeps the source room's invite (sourceMaterial) for life.
//   - Its first target plane scans the source room's rows (the displaced source's own native store,
//     readRebaseOutbox crossSource). Every later plane scans the target's own rows.
//   - An entry for a source-room row names that room (sourceObjectId); an own row's entry names none.
//     The replacement owner (v3-live prepareReplacement) refuses an entry whose sourceObjectId is not
//     the row's room when the row is external, or is present when the row is the plane's own.
//   - A receive's custody (retainCreatorAcceptedSourceCustody) writes an own fence of the closing epoch
//     as `expire` with its source context and no room. The fence may still miss that epoch's Cut: the
//     next install's scan then meets it frontier-displaced.
//   - mergedSettlementPlan refuses a prior entry whose room differs from the one it derives now.
//
// Rows: S, a source-room move (scanned once, by the first target plane); F, an own target fence (custody
// writes its entry at a receive; it may miss its Cut); M, an own target move that is displaced.
//
// Variants (`mode`):
//   pre   (ec7d04fbc .. 93ee9e8ad .. f19e7eae0) the merge names the source room for every entry of a
//         session that holds a source invite: F's custody entry (no room) is refused once F is scanned,
//         and M's entry names the source room, so its replacement is refused.
//   fix   the scan carries each row's room (present only for the displaced source's external rows) and
//         the merge names exactly that.
//
// Invariants:
//   neverRefused        no merge is refused (pre: violated through F);
//   entryNamesRowRoom   every entry names its own row's room (pre: violated through F's merge or M);
//   replacementAccepted no replacement of an own move is refused for its entry's room (pre: violated);
//   safety = all three.
//
// Commands (packages/node/formal; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   quint typecheck settlement-redirect-row-object.qnt
//   quint test settlement-redirect-row-object.qnt --main=settlementRedirectRowObject --match 'Test$'
//   quint run settlement-redirect-row-object.qnt --main=settlementRedirectRowObject --init init \
//     --step step --invariant safety --max-samples 20000 --max-steps 12 --seed 7                   # [ok]
//   quint run ... --init initPreFix ... --invariant neverRefused                                  # violation
//   quint verify settlement-redirect-row-object.qnt --main=settlementRedirectRowObject --init init \
//     --step step --backend apalache --apalache-version=0.56.1 --max-steps=8 --invariants safety   # [ok]
//   quint verify ... --init initPreFix ... --invariants neverRefused                              # violation
module settlementRedirectRowObject {
  pure val ROWS = Set("S", "F", "M")
  pure val NONE = "none"
  pure val SOURCE = "source"

  // The room a row lives in: S in the migration's source room, F and M in the target (own).
  pure def rowRoom(r: str): str = if (r == "S") SOURCE else NONE

  var mode: str
  var crossScanned: bool          // the first target plane's scan (source-room rows) has run
  var entry: str -> str           // the plan's entries: row -> the room the entry names (absent: no entry)
  var fenceDisplaced: bool        // F missed its epoch's Cut
  var moveIssued: bool            // M was issued (and displaced)
  var refused: bool               // a merge was refused ("settlement plan source differs")
  var replacementRefused: bool    // M's replacement was refused for its entry's room
  var replaced: bool              // M was replaced

  action initMode(m: str): bool = all {
    mode' = m, crossScanned' = false, entry' = Map(), fenceDisplaced' = false, moveIssued' = false,
    refused' = false, replacementRefused' = false, replaced' = false,
  }
  action init = initMode("fix")
  action initPreFix = initMode("pre")

  // The room the merge names for a scanned row: pre, the session's source invite (always present on a
  // redirected session); fix, the row's own room as the scan reports it.
  def derivedRoom(r: str): str = if (mode == "pre") SOURCE else rowRoom(r)

  // One merge over the scanned rows (mergedSettlementPlan): a prior entry naming another room refuses
  // the whole merge; otherwise each scanned row's entry is kept or written.
  action mergeScan(scanned: Set[str]): bool =
    if (scanned.exists(r => entry.keys().contains(r) and entry.get(r) != derivedRoom(r))) all {
      refused' = true,
      entry' = entry,
    } else all {
      refused' = false,
      entry' = scanned.fold(entry, (acc, r) => if (acc.keys().contains(r)) acc else acc.put(r, derivedRoom(r))),
    }

  // The first target plane: it scans the source room's rows.
  action firstInstall: bool = all {
    not(refused), not(crossScanned),
    mergeScan(Set("S")),
    crossScanned' = true,
    mode' = mode, fenceDisplaced' = fenceDisplaced, moveIssued' = moveIssued,
    replacementRefused' = replacementRefused, replaced' = replaced,
  }

  // A receive's custody of the closing epoch's own fence: `expire`, its source context, no room.
  action custodyFence: bool = all {
    not(refused), crossScanned, not(entry.keys().contains("F")),
    entry' = entry.put("F", NONE),
    mode' = mode, crossScanned' = crossScanned, fenceDisplaced' = fenceDisplaced, moveIssued' = moveIssued,
    refused' = refused, replacementRefused' = replacementRefused, replaced' = replaced,
  }

  // The fence misses its epoch's Cut (it reached the creator after the close).
  action fenceMissesCut: bool = all {
    not(refused), entry.keys().contains("F"), not(fenceDisplaced),
    fenceDisplaced' = true,
    mode' = mode, crossScanned' = crossScanned, entry' = entry, moveIssued' = moveIssued,
    refused' = refused, replacementRefused' = replacementRefused, replaced' = replaced,
  }

  // The Writer issues an own move on the target and it is displaced.
  action issueMove: bool = all {
    not(refused), crossScanned, not(moveIssued),
    moveIssued' = true,
    mode' = mode, crossScanned' = crossScanned, entry' = entry, fenceDisplaced' = fenceDisplaced,
    refused' = refused, replacementRefused' = replacementRefused, replaced' = replaced,
  }

  // A later target plane: it scans the target's own displaced rows.
  def laterScan: Set[str] =
    (if (fenceDisplaced) Set("F") else Set()).union(if (moveIssued and not(replaced)) Set("M") else Set())
  action laterInstall: bool = all {
    not(refused), crossScanned, laterScan != Set(),
    mergeScan(laterScan),
    mode' = mode, crossScanned' = crossScanned, fenceDisplaced' = fenceDisplaced, moveIssued' = moveIssued,
    replacementRefused' = replacementRefused, replaced' = replaced,
  }

  // M's replacement: the owner requires the entry to name M's own room (none: M is the plane's own row).
  action replaceMove: bool = all {
    not(refused), entry.keys().contains("M"), not(replaced), not(replacementRefused),
    replaced' = (entry.get("M") == rowRoom("M")),
    replacementRefused' = (entry.get("M") != rowRoom("M")),
    mode' = mode, crossScanned' = crossScanned, entry' = entry, fenceDisplaced' = fenceDisplaced,
    moveIssued' = moveIssued, refused' = refused,
  }

  action step = any { firstInstall, custodyFence, fenceMissesCut, issueMove, laterInstall, replaceMove }

  val neverRefused = not(refused)
  val entryNamesRowRoom = ROWS.forall(r => entry.keys().contains(r) implies entry.get(r) == rowRoom(r))
  val replacementAccepted = not(replacementRefused)
  val safety = neverRefused and entryNamesRowRoom and replacementAccepted

  // Witness (violated = reachable): the own move is replaced on the redirected session.
  val neverReplaced = not(replaced)

  // The migrated Grid shape (diagr-12): the first target plane, custody of the fence at the next receive,
  // the fence misses its Cut, the next install scans it.
  run fixKeepsCustodyFenceTest = initMode("fix").then(firstInstall).then(custodyFence).then(fenceMissesCut)
    .then(laterInstall)
    .then(all { assert(not(refused) and entry.get("F") == NONE and entry.get("S") == SOURCE and safety), issueMove })
  run preFixRefusesCustodyFenceTest = initMode("pre").then(firstInstall).then(custodyFence).then(fenceMissesCut)
    .then(laterInstall)
    .then(all { assert(refused and not(neverRefused)), firstInstall.fail() })
  // An own displaced move: pre names the source room and its replacement is refused; fix replaces it.
  run preFixMoveNamesSourceTest = initMode("pre").then(firstInstall).then(issueMove).then(laterInstall)
    .then(all { assert(entry.get("M") == SOURCE and not(entryNamesRowRoom)), replaceMove })
    .then(all { assert(replacementRefused and not(replaced)), laterInstall })
  run fixReplacesOwnMoveTest = initMode("fix").then(firstInstall).then(issueMove).then(laterInstall)
    .then(replaceMove)
    .then(all { assert(replaced and safety), custodyFence })
}
