// The local issue's sign admission (node-issuance-store #transactIssue) carries the issuance retirement rows it proved
// across its own reserve and entered phases, instead of re-reading them (delta program Q1, under D-Q).
//
// One private writer connection runs: BEGIN IMMEDIATE, a complete read that proves the quote (the rows: lineage
// phase, settlement plans, issued records, and anything else a statement could change), the reserve write, COMMIT,
// BEGIN IMMEDIATE, the entered write, COMMIT, BEGIN IMMEDIATE, and the final unsigned charge over the rows. Between
// a COMMIT and the next BEGIN another connection may commit (a row change, or DDL); SQLite then moves this
// connection's data_version. Inside a transaction no other connection writes, but one of this connection's own
// statements could change a row the phases do not account for (total_changes counts every such row change, triggers
// included, and rollbacks still count).
//
// The fix proves the rows once, records the bracket (data_version, total_changes), and at each later phase checks
// data_version unchanged and total_changes equal to the bracket plus the phases' exact own changes; the rows it then
// uses are the proved rows with only its own lineage phase applied. Settlement plans do not disable the bracket.
//
// Modes:
//   fix           - as above.
//   full          - the pre-Q1 rule: every phase and the charge read the rows in full. Safe; violates readsBounded.
//   noDataVersion - the bracket ignores data_version: a foreign commit in a gap is carried. Violates rowsSound.
//   noCountCheck  - the bracket ignores total_changes: an unaccounted own row change is carried. Violates rowsSound.
//   noDelta       - the carried rows do not apply the own phases. Violates rowsSound.
//
// Invariants:
//   rowsSound    - rows used by the reserve (its prior rows) and by the charge equal the actual rows at that point;
//   readsBounded - one complete read per issue.
module issuanceOwnPhaseRows {
  type Rows = { lineage: int, plans: int, issued: int, other: int }

  var mode: str
  var stage: str          // idle, proved, reserved-gap, reserved, entered-gap, entered, charged, refused
  var actual: Rows
  var carried: Rows
  var dataVersion: int
  var changes: int
  var bracketVersion: int
  var bracketChanges: int
  var reads: int
  var sound: bool

  pure val MAX_CHANGE = 2

  action initWith(m: str): bool = all {
    mode' = m, stage' = "idle",
    actual' = { lineage: 0, plans: 1, issued: 3, other: 0 },
    carried' = { lineage: 0, plans: 0, issued: 0, other: 0 },
    dataVersion' = 0, changes' = 0, bracketVersion' = 0, bracketChanges' = 0, reads' = 0, sound' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initNoDataVersion = initWith("noDataVersion")
  action initNoCountCheck = initWith("noCountCheck")
  action initNoDelta = initWith("noDelta")

  def bracketHolds: bool =
    (mode == "noDataVersion" or dataVersion == bracketVersion) and (mode == "noCountCheck" or changes == bracketChanges)
  // The rows a phase uses: re-read in full (full mode), or the carried rows.
  def used: Rows = if (mode == "full") actual else carried
  def usedReads: int = if (mode == "full") reads + 1 else reads

  action keep = all { actual' = actual, dataVersion' = dataVersion, mode' = mode }

  action prove = all {
    stage == "idle", stage' = "proved", keep,
    carried' = actual, bracketVersion' = dataVersion, bracketChanges' = changes, reads' = reads + 1, sound' = sound,
    changes' = changes,
  }

  // An own phase: at its start the bracket must hold (else refused); it uses the rows (the reserve's prior rows),
  // writes the lineage phase (2 row changes: the pending marker and the retirement bump), and commits.
  action phase(src: str, dst: str, lineage: int): bool = all {
    stage == src, mode' = mode, dataVersion' = dataVersion,
    if (not(bracketHolds)) all {
      stage' = "refused", actual' = actual, carried' = carried, changes' = changes,
      bracketVersion' = bracketVersion, bracketChanges' = bracketChanges, reads' = reads, sound' = sound,
    } else all {
      stage' = dst,
      sound' = (sound and used == actual),
      reads' = usedReads,
      actual' = actual.with("lineage", lineage),
      carried' = if (mode == "noDelta") used else used.with("lineage", lineage),
      changes' = changes + 2, bracketChanges' = bracketChanges + 2, bracketVersion' = bracketVersion,
    },
  }
  action reserve = phase("proved", "reserved-gap", 1)
  action enter = phase("reserved", "entered-gap", 2)

  // BEGIN IMMEDIATE after a COMMIT: the bracket is checked again before anything is used.
  action begin(src: str, dst: str): bool = all {
    stage == src, keep, changes' = changes, carried' = carried, bracketVersion' = bracketVersion,
    bracketChanges' = bracketChanges, reads' = reads, sound' = sound,
    stage' = if (bracketHolds) dst else "refused",
  }
  action beginReserved = begin("reserved-gap", "reserved")
  action beginEntered = begin("entered-gap", "entered")

  action charge = all {
    stage == "entered", keep, changes' = changes, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges,
    if (not(bracketHolds)) all { stage' = "refused", carried' = carried, reads' = reads, sound' = sound }
    else all { stage' = "charged", carried' = used, reads' = usedReads, sound' = (sound and used == actual) },
  }

  // The candidate commit ends this issue (its own rows: one issued record, the lineage advanced); the next issue
  // proves again. A refused issue also ends.
  action nextIssue = all {
    Set("charged", "refused").contains(stage), mode' = mode, dataVersion' = dataVersion, stage' = "idle",
    actual' = if (stage == "charged") actual.with("lineage", 0).with("issued", actual.issued + 1) else actual,
    changes' = changes + 3, carried' = carried, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges,
    reads' = 0, sound' = sound,
  }

  pure def gap(st: str): bool = Set("idle", "reserved-gap", "entered-gap", "charged", "refused").contains(st)
  pure def inTransaction(st: str): bool = Set("proved", "reserved", "entered").contains(st)

  // Another connection commits in a gap: a plan, an issued record, another row, or DDL (no row: only data_version).
  action foreignCommit(which: str): bool = all {
    gap(stage), dataVersion < MAX_CHANGE + 1,
    mode' = mode, stage' = stage, dataVersion' = dataVersion + 1, changes' = changes,
    actual' = if (which == "plans") actual.with("plans", actual.plans + 1)
      else if (which == "issued") actual.with("issued", actual.issued + 1)
      else if (which == "other") actual.with("other", actual.other + 1)
      else actual,
    carried' = carried, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges, reads' = reads, sound' = sound,
  }
  action schemaChange = foreignCommit("schema")
  // One of this connection's own statements changes a row the phases do not account for.
  action extraOwnWrite = all {
    inTransaction(stage), actual.other < MAX_CHANGE,
    mode' = mode, stage' = stage, dataVersion' = dataVersion, changes' = changes + 1,
    actual' = actual.with("other", actual.other + 1),
    carried' = carried, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges, reads' = reads, sound' = sound,
  }
  action stutter = all {
    mode' = mode, stage' = stage, actual' = actual, carried' = carried, dataVersion' = dataVersion, changes' = changes,
    bracketVersion' = bracketVersion, bracketChanges' = bracketChanges, reads' = reads, sound' = sound,
  }
  action foreign = { nondet which = Set("plans", "issued", "other").oneOf() foreignCommit(which) }
  action step = any { prove, reserve, beginReserved, enter, beginEntered, charge, nextIssue, foreign, schemaChange, extraOwnWrite, stutter }

  val rowsSound = sound
  val readsBounded = reads <= 1
  val safety = rowsSound

  run clean = prove.then(reserve).then(beginReserved).then(enter).then(beginEntered).then(charge)

  run fixCleanIssueReadsOnceTest = init.then(clean).expect(stage == "charged" and reads == 1 and rowsSound)
  run fixPlansCarriedTest = init.then(clean).then(nextIssue).then(clean)
    .expect(stage == "charged" and actual.plans == 1 and reads == 1 and rowsSound)
  run fixForeignCommitRefusesTest = init.then(prove).then(reserve).then(foreignCommit("plans")).then(beginReserved)
    .expect(stage == "refused" and rowsSound)
  run fixSchemaChangeRefusesTest = init.then(prove).then(reserve).then(beginReserved).then(enter).then(schemaChange)
    .then(beginEntered).expect(stage == "refused" and rowsSound)
  run fixExtraOwnWriteRefusesTest = init.then(prove).then(extraOwnWrite).then(reserve).expect(stage == "refused" and rowsSound)
  run fullReadsEveryPhaseTest = initFull.then(clean).expect(rowsSound and reads == 4 and not(readsBounded))
  run noDataVersionCarriesForeignTest = initNoDataVersion.then(prove).then(reserve).then(foreignCommit("issued"))
    .then(beginReserved).then(enter).expect(not(rowsSound))
  run noCountCheckCarriesOwnExtraTest = initNoCountCheck.then(prove).then(reserve).then(beginReserved).then(extraOwnWrite)
    .then(enter).expect(not(rowsSound))
  run noDeltaChargesStaleLineageTest = initNoDelta.then(clean).expect(not(rowsSound))
}
