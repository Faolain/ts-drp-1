// The local issue's sign admission (node-issuance-store #transactIssue) carries the issuance retirement rows it proved
// across its own reserve and entered phases, instead of re-reading them (delta program Q1, under D-Q).
//
// One private writer connection runs: BEGIN IMMEDIATE, a complete read of the rows (lineage phase, settlement plans,
// issued records, and anything else a statement could change), the reserve (which uses the rows as its prior rows,
// then writes), COMMIT, BEGIN IMMEDIATE, the entered write, COMMIT, BEGIN IMMEDIATE, and the final unsigned charge
// over the rows. Between a COMMIT and the next BEGIN another connection may commit (a row change, or DDL); SQLite then
// moves this connection's data_version. Inside a transaction no other connection writes, but one of this connection's
// own statements could change a row the phases do not account for (total_changes counts every such row change,
// triggers included, and rollbacks still count).
//
// The fix reads the rows once, records the bracket (data_version, total_changes), and at each later point checks
// data_version unchanged and total_changes equal to the bracket plus the phases' exact own changes; the rows it then
// uses are the read rows with only its own lineage phase applied. Settlement plans do not disable the bracket.
// A quoted issue (the read proves the creator's quote) refuses when the bracket fails, as it always has. An unquoted
// issue has no currency to keep: a failed bracket only drops the carried rows, and the next use reads in full and
// proves again.
//
// Modes:
//   fix           - as above.
//   full          - the pre-Q1 rule: the reserve and the charge read the rows in full. Safe; violates readsBounded.
//   noDataVersion - the bracket ignores data_version: a foreign commit in a gap is carried. Violates rowsSound.
//   noCountCheck  - the bracket ignores total_changes: an unaccounted own row change is carried. Violates rowsSound.
//   noDelta       - the carried rows do not apply the own phases. Violates rowsSound.
//
// Invariants:
//   rowsSound    - rows used by the reserve (its prior rows) and by the charge equal the actual rows at that point;
//   readsBounded - one complete read per issue, plus one per dropped carry.
module issuanceOwnPhaseRows {
  type Rows = { lineage: int, plans: int, issued: int, other: int }

  var mode: str
  var quoted: bool
  var stage: str          // idle, proved, reserved-gap, reserved, entered-gap, entered, charged, refused
  var actual: Rows
  var carried: Rows
  var valid: bool         // the carried rows still answer (unquoted issues drop them when the bracket fails)
  var dataVersion: int
  var changes: int
  var bracketVersion: int
  var bracketChanges: int
  var reads: int
  var drops: int
  var sound: bool

  pure val MAX_CHANGE = 2

  action initWith(m: str, q: bool): bool = all {
    mode' = m, quoted' = q, stage' = "idle",
    actual' = { lineage: 0, plans: 1, issued: 3, other: 0 },
    carried' = { lineage: 0, plans: 0, issued: 0, other: 0 }, valid' = false,
    dataVersion' = 0, changes' = 0, bracketVersion' = 0, bracketChanges' = 0, reads' = 0, drops' = 0, sound' = true,
  }
  action init = any { initWith("fix", true), initWith("fix", false) }
  action initQuoted = initWith("fix", true)
  action initUnquoted = initWith("fix", false)
  action initFull = initWith("full", true)
  action initNoDataVersion = initWith("noDataVersion", true)
  action initNoCountCheck = initWith("noCountCheck", true)
  action initNoDelta = initWith("noDelta", true)

  def bracketHolds: bool =
    (mode == "noDataVersion" or dataVersion == bracketVersion) and (mode == "noCountCheck" or changes == bracketChanges)

  action unchangedCounters = all {
    mode' = mode, quoted' = quoted, dataVersion' = dataVersion, changes' = changes, bracketVersion' = bracketVersion,
    bracketChanges' = bracketChanges,
  }
  action refuse = all {
    stage' = "refused", actual' = actual, carried' = carried, valid' = valid, reads' = reads, drops' = drops,
    sound' = sound,
  }

  action prove = all {
    stage == "idle", stage' = "proved", mode' = mode, quoted' = quoted, actual' = actual, dataVersion' = dataVersion,
    carried' = actual, valid' = true, bracketVersion' = dataVersion, bracketChanges' = changes, reads' = reads + 1,
    drops' = drops, sound' = sound, changes' = changes,
  }

  // An own phase: the bracket is checked first; the reserve uses the rows (its prior rows), the entered phase does
  // not. Each writes the lineage phase (2 row changes: the pending marker and the retirement bump) and commits.
  action phase(src: str, dst: str, lineage: int, usesRows: bool): bool = all {
    stage == src, mode' = mode, quoted' = quoted, dataVersion' = dataVersion,
    if (quoted and not(bracketHolds)) all {
      refuse, changes' = changes, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges,
    } else {
      val keepValid = valid and bracketHolds
      val readNow = usesRows and (mode == "full" or not(keepValid))
      val rows = if (readNow) actual else carried
      all {
        stage' = dst,
        sound' = (sound and (not(usesRows) or rows == actual)),
        reads' = if (readNow) reads + 1 else reads,
        // A use that read in full proves again: the bracket restarts from that read.
        valid' = (keepValid or readNow),
        drops' = if (valid and not(keepValid)) drops + 1 else drops,
        actual' = actual.with("lineage", lineage),
        carried' = if (mode == "noDelta") carried else rows.with("lineage", lineage),
        changes' = changes + 2,
        bracketChanges' = if (readNow) changes + 2 else bracketChanges + 2,
        bracketVersion' = if (readNow) dataVersion else bracketVersion,
      }
    },
  }
  action reserve = phase("proved", "reserved-gap", 1, true)
  action enter = phase("reserved", "entered-gap", 2, false)

  // BEGIN IMMEDIATE after a COMMIT.
  action begin(src: str, dst: str): bool = all {
    stage == src, unchangedCounters,
    if (quoted and not(bracketHolds)) refuse
    else all {
      stage' = dst, actual' = actual, carried' = carried, valid' = (valid and bracketHolds), reads' = reads,
      drops' = if (valid and not(bracketHolds)) drops + 1 else drops, sound' = sound,
    },
  }
  action beginReserved = begin("reserved-gap", "reserved")
  action beginEntered = begin("entered-gap", "entered")

  action charge = all {
    stage == "entered", unchangedCounters,
    if (quoted and not(bracketHolds)) refuse
    else {
      val keepValid = valid and bracketHolds
      val readNow = mode == "full" or not(keepValid)
      val rows = if (readNow) actual else carried
      all {
        stage' = "charged", actual' = actual, carried' = rows, valid' = keepValid,
        reads' = if (readNow) reads + 1 else reads, drops' = if (valid and not(keepValid)) drops + 1 else drops,
        sound' = (sound and rows == actual),
      }
    },
  }

  // The candidate commit ends this issue (its own rows: one issued record, the lineage advanced); the next issue
  // reads again. A refused issue also ends.
  action nextIssue = all {
    Set("charged", "refused").contains(stage), mode' = mode, quoted' = quoted, dataVersion' = dataVersion,
    stage' = "idle",
    actual' = if (stage == "charged") actual.with("lineage", 0).with("issued", actual.issued + 1) else actual,
    changes' = changes + 3, carried' = carried, valid' = false, bracketVersion' = bracketVersion,
    bracketChanges' = bracketChanges, reads' = 0, drops' = 0, sound' = sound,
  }

  pure def gap(st: str): bool = Set("idle", "reserved-gap", "entered-gap", "charged", "refused").contains(st)
  pure def inTransaction(st: str): bool = Set("proved", "reserved", "entered").contains(st)

  // Another connection commits in a gap: a plan, an issued record, another row, or DDL (no row: only data_version).
  action foreignCommit(which: str): bool = all {
    gap(stage), dataVersion < MAX_CHANGE + 1,
    mode' = mode, quoted' = quoted, stage' = stage, dataVersion' = dataVersion + 1, changes' = changes,
    actual' = if (which == "plans") actual.with("plans", actual.plans + 1)
      else if (which == "issued") actual.with("issued", actual.issued + 1)
      else if (which == "other") actual.with("other", actual.other + 1)
      else actual,
    carried' = carried, valid' = valid, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges,
    reads' = reads, drops' = drops, sound' = sound,
  }
  action schemaChange = foreignCommit("schema")
  action foreign = { nondet which = Set("plans", "issued", "other").oneOf() foreignCommit(which) }
  // One of this connection's own statements changes a row the phases do not account for.
  action extraOwnWrite = all {
    inTransaction(stage), actual.other < MAX_CHANGE,
    mode' = mode, quoted' = quoted, stage' = stage, dataVersion' = dataVersion, changes' = changes + 1,
    actual' = actual.with("other", actual.other + 1),
    carried' = carried, valid' = valid, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges,
    reads' = reads, drops' = drops, sound' = sound,
  }
  action stutter = all {
    mode' = mode, quoted' = quoted, stage' = stage, actual' = actual, carried' = carried, valid' = valid,
    dataVersion' = dataVersion, changes' = changes, bracketVersion' = bracketVersion, bracketChanges' = bracketChanges,
    reads' = reads, drops' = drops, sound' = sound,
  }
  action step = any {
    prove, reserve, beginReserved, enter, beginEntered, charge, nextIssue, foreign, schemaChange, extraOwnWrite, stutter,
  }

  val rowsSound = sound
  val readsBounded = reads <= 1 + drops
  val safety = rowsSound

  run clean = prove.then(reserve).then(beginReserved).then(enter).then(beginEntered).then(charge)

  run fixCleanIssueReadsOnceTest = initQuoted.then(clean).expect(stage == "charged" and reads == 1 and rowsSound)
  run fixUnquotedCleanIssueReadsOnceTest = initUnquoted.then(clean).expect(stage == "charged" and reads == 1 and rowsSound)
  run fixPlansCarriedTest = initQuoted.then(clean).then(nextIssue).then(clean)
    .expect(stage == "charged" and actual.plans == 1 and reads == 1 and rowsSound)
  run fixForeignCommitRefusesTest = initQuoted.then(prove).then(reserve).then(foreignCommit("plans")).then(beginReserved)
    .expect(stage == "refused" and rowsSound)
  run fixUnquotedForeignCommitReadsAgainTest = initUnquoted.then(prove).then(reserve).then(foreignCommit("plans"))
    .then(beginReserved).then(enter).then(beginEntered).then(charge)
    .expect(stage == "charged" and reads == 2 and drops == 1 and rowsSound and readsBounded)
  run fixSchemaChangeRefusesTest = initQuoted.then(prove).then(reserve).then(beginReserved).then(enter).then(schemaChange)
    .then(beginEntered).expect(stage == "refused" and rowsSound)
  run fixExtraOwnWriteRefusesTest = initQuoted.then(prove).then(extraOwnWrite).then(reserve)
    .expect(stage == "refused" and rowsSound)
  run fullReadsEveryUseTest = initFull.then(clean).expect(rowsSound and reads == 3 and not(readsBounded))
  run noDataVersionCarriesForeignTest = initNoDataVersion.then(prove).then(reserve).then(foreignCommit("issued"))
    .then(beginReserved).then(enter).then(beginEntered).then(charge).expect(not(rowsSound))
  run noCountCheckCarriesOwnExtraTest = initNoCountCheck.then(prove).then(reserve).then(beginReserved).then(extraOwnWrite)
    .then(enter).then(beginEntered).then(charge).expect(not(rowsSound))
  run noDeltaChargesStaleLineageTest = initNoDelta.then(clean).expect(not(rowsSound))
}
