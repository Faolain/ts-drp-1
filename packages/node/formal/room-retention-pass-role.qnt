// Decision row 257 (c11 integration): which role a recovery-roles reconciliation pass records its room-retention
// facts under (reconcileSnapshotRecoveryRoles, packages/node/src/internal/creator-closed-rollback-data.ts).
//
// The role keys the room-retention ledger (its records, its open-verification seed, the shadow comparison and the
// boundary that decides from the ledger next). A pass recorded under the wrong role leaves that role's ledger empty,
// so its next boundary never decides from the ledger (every boundary takes the complete cold acquisition again), and
// its records sit under the other role.
//
// Passes (the callers of reconcileSnapshotRecoveryRoles):
//   creatorOneShot      reconcileCreatorSnapshotRecoveryRoles with the creator's trust: no drain flag.     -> creator
//   anonymousOneShot    the same entry without a trust.                                                     -> recipient
//   creatorMaintenance  createCreatorSnapshotRecoveryMaintenanceJob with the creator's trust (creator-close.ts):
//                       drains suppressed journal prefixes.                                                  -> creator
//   anonymousMaintenance the same job without a trust: drains.                                              -> recipient
//   receivedTurnover    reconcileCreatorReceivedSnapshotRecoveryRoles: drains and, since row 233, supplies its
//                       registration's current trust.                                                       -> recipient
//
// Modes (the role rule):
//   fix        row 257: recipient when the pass has no trust or says it is the received-turnover pass.
//   drainRule  row 233 as built: recipient when the pass has no trust or drains. The creator's maintenance job drains
//              too, so its facts go under "recipient": violates roleExact and creatorLedgerSeeded.
//   trustRule  before row 233: recipient exactly when the pass has no trust. Once the received pass supplies a trust
//              it is recorded as the creator: violates roleExact.
//
// Invariants:
//   roleExact            every recorded pass is under its own role;
//   creatorLedgerSeeded  once a creator pass with a trust ran, the creator's ledger holds a record (its next boundary
//                        can decide from the ledger).
module roomRetentionPassRole {
  pure val PASSES = Set("creatorOneShot", "anonymousOneShot", "creatorMaintenance", "anonymousMaintenance", "receivedTurnover")
  pure val MAX_PASSES = 6

  pure def hasTrust(p: str): bool = Set("creatorOneShot", "creatorMaintenance", "receivedTurnover").contains(p)
  pure def drains(p: str): bool = Set("creatorMaintenance", "anonymousMaintenance", "receivedTurnover").contains(p)
  pure def isReceived(p: str): bool = p == "receivedTurnover"
  pure def ownRole(p: str): str = if (Set("creatorOneShot", "creatorMaintenance").contains(p)) "creator" else "recipient"

  pure def roleUnder(m: str, p: str): str =
    if (m == "fix") (if (not(hasTrust(p)) or isReceived(p)) "recipient" else "creator")
    else if (m == "drainRule") (if (not(hasTrust(p)) or drains(p)) "recipient" else "creator")
    else (if (not(hasTrust(p))) "recipient" else "creator")

  var mode: str
  var passes: int
  var wrong: int
  var creatorRecords: int
  var creatorPassesRun: int
  var receivedRun: int

  action initWith(m: str): bool = all {
    mode' = m, passes' = 0, wrong' = 0, creatorRecords' = 0, creatorPassesRun' = 0, receivedRun' = 0,
  }
  action init = initWith("fix")
  action initDrainRule = initWith("drainRule")
  action initTrustRule = initWith("trustRule")

  action runPass(p: str): bool = all {
    passes < MAX_PASSES,
    mode' = mode,
    passes' = passes + 1,
    wrong' = if (roleUnder(mode, p) == ownRole(p)) wrong else wrong + 1,
    creatorRecords' = if (roleUnder(mode, p) == "creator") creatorRecords + 1 else creatorRecords,
    creatorPassesRun' = if (ownRole(p) == "creator") creatorPassesRun + 1 else creatorPassesRun,
    receivedRun' = if (isReceived(p)) receivedRun + 1 else receivedRun,
  }
  action pass = { nondet p = PASSES.oneOf() runPass(p) }

  action stutter = all {
    mode' = mode, passes' = passes, wrong' = wrong, creatorRecords' = creatorRecords,
    creatorPassesRun' = creatorPassesRun, receivedRun' = receivedRun,
  }

  action step = any { pass, stutter }

  val roleExact = wrong == 0
  val creatorLedgerSeeded = creatorPassesRun == 0 or creatorRecords >= 1
  val safety = roleExact and creatorLedgerSeeded

  val creatorAndRecipientBothRan = creatorPassesRun >= 1 and receivedRun >= 1 and safety
  val maintenanceSeedsCreator = creatorRecords >= 2 and receivedRun >= 1 and safety

  run fixMaintenanceIsCreatorTest =
    init.then(runPass("creatorMaintenance")).then(runPass("receivedTurnover"))
      .expect(safety and creatorRecords == 1)
  run fixEveryPassTest =
    init.then(runPass("creatorOneShot")).then(runPass("anonymousOneShot")).then(runPass("creatorMaintenance"))
      .then(runPass("anonymousMaintenance")).then(runPass("receivedTurnover"))
      .expect(safety and creatorRecords == 2 and wrong == 0)
  run drainRuleMaintenanceIsRecipientTest =
    initDrainRule.then(runPass("creatorMaintenance")).expect(not(roleExact) and not(creatorLedgerSeeded))
  run drainRuleReceivedIsRecipientTest =
    initDrainRule.then(runPass("receivedTurnover")).expect(roleExact)
  run trustRuleReceivedIsCreatorTest =
    initTrustRule.then(runPass("receivedTurnover")).expect(not(roleExact))
}
