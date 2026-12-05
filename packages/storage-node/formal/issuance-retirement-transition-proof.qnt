// When an issuance retirement transition may skip re-reading its source rows inside its write transaction
// (packages/storage-node/src/internal/node-issuance-store.ts, acquireRetirementControl).
//
// acquireRetirementControl takes a snapshot (rows, image digest, control) in a read transaction on the store's
// connection. Its transition later begins a write transaction (BEGIN IMMEDIATE) and, before any write, must know that
// the rows are still the snapshot's: the original re-reads every row and recomputes two image digests (the source,
// and the target from the fresh rows). The fix records the connection's revision (total_changes, data_version,
// schema_version: G11) inside the snapshot's read transaction, bound to that connection object, and reads it again
// right after BEGIN IMMEDIATE: equal on the same connection proves no row changed (no commit by any other connection,
// no own change, no schema change), so rows == snapshot rows and the target equals the expected target computed from
// them. Otherwise it re-reads, exactly as before. The readback after COMMIT stays a full read (it checks that the
// writes realized the target, which no revision can prove), so it is not modeled here.
//
// Rows are an integer content version; any commit gives new content. Revision per connection: dv (other
// connections' commits observed), tc (own changes), sv (schema). A reopen gives a new connection whose counters can
// equal an old one's.
//
// Modes:
//   fix          - the implementation.
//   full         - the original: every transition re-reads and every commit reads back (safe; violates readsBounded).
//   outsideTxn   - mutant (stale memo): the revision is read after the snapshot's read transaction ended, so a commit
//                  can land between the rows and the revision.
//   noRecheck    - mutant (skipped re-check): trusts the snapshot without reading the revision in the write txn.
//   noDataVersion- mutant (foreign write): compares only total_changes and the schema.
//   anyConnection- mutant: compares revisions across connections (a reopened connection's counters).
//
// Invariants:
//   rowsSound     - a transition that skipped its re-read used rows equal to the store's at BEGIN;
//   readsBounded  - re-reads happen only when something changed since the snapshot (cost).
module issuanceRetirementTransitionProof {
  pure val MAX_WRITES = 3
  pure val MAX_OPS = 6

  var mode: str
  var rows: int           // the store's current row content
  var conn: int           // the store's current connection object
  var dv: int             // that connection's data_version
  var tc: int             // that connection's total_changes
  var sv: int             // schema_version
  var snapRows: int       // the snapshot's rows (-1: none)
  var snapConn: int
  var snapDv: int
  var snapTc: int
  var snapSv: int
  var pendingRead: bool   // outsideTxn: rows read, revision not yet recorded
  var writes: int
  var ops: int
  var changedSinceSnap: bool
  var rereads: int
  var needlessRereads: int
  var skippedBad: bool    // a skipped re-read used rows unequal to the store's

  action initWith(m: str): bool = all {
    mode' = m, rows' = 0, conn' = 0, dv' = 0, tc' = 0, sv' = 0,
    snapRows' = -1, snapConn' = 0, snapDv' = 0, snapTc' = 0, snapSv' = 0, pendingRead' = false,
    writes' = 0, ops' = 0, changedSinceSnap' = false, rereads' = 0, needlessRereads' = 0, skippedBad' = false,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initOutsideTxn = initWith("outsideTxn")
  action initNoRecheck = initWith("noRecheck")
  action initNoDataVersion = initWith("noDataVersion")
  action initAnyConnection = initWith("anyConnection")

  action keepProof = all {
    mode' = mode, snapRows' = snapRows, snapConn' = snapConn, snapDv' = snapDv, snapTc' = snapTc, snapSv' = snapSv,
    rereads' = rereads, needlessRereads' = needlessRereads, skippedBad' = skippedBad,
  }

  // The snapshot's read transaction: rows and (except outsideTxn) the revision, in one snapshot.
  action snapshot = all {
    ops < MAX_OPS, not(pendingRead),
    snapRows' = rows, snapConn' = conn,
    snapDv' = dv, snapTc' = tc, snapSv' = sv,
    pendingRead' = (mode == "outsideTxn"),
    changedSinceSnap' = false, ops' = ops + 1,
    mode' = mode, rows' = rows, conn' = conn, dv' = dv, tc' = tc, sv' = sv, writes' = writes,
    rereads' = rereads, needlessRereads' = needlessRereads, skippedBad' = skippedBad,
  }
  // outsideTxn only: the revision is read after the read transaction ended.
  action recordLate = all {
    pendingRead, snapDv' = dv, snapTc' = tc, snapSv' = sv, pendingRead' = false,
    mode' = mode, rows' = rows, conn' = conn, dv' = dv, tc' = tc, sv' = sv, snapRows' = snapRows, snapConn' = snapConn,
    writes' = writes, ops' = ops, changedSinceSnap' = changedSinceSnap, rereads' = rereads,
    needlessRereads' = needlessRereads, skippedBad' = skippedBad,
  }

  // Any other connection commits: new rows, this connection's data_version moves.
  action foreignWrite = all {
    writes < MAX_WRITES, rows' = rows + 1, dv' = dv + 1, writes' = writes + 1, changedSinceSnap' = true,
    conn' = conn, tc' = tc, sv' = sv, pendingRead' = pendingRead, ops' = ops, keepProof,
  }
  // This connection commits another change (another operation on the store).
  action ownWrite = all {
    writes < MAX_WRITES, rows' = rows + 1, tc' = tc + 1, writes' = writes + 1, changedSinceSnap' = true,
    conn' = conn, dv' = dv, sv' = sv, pendingRead' = pendingRead, ops' = ops, keepProof,
  }
  action schemaChange = all {
    writes < MAX_WRITES, sv' = sv + 1, writes' = writes + 1, changedSinceSnap' = true,
    rows' = rows, conn' = conn, dv' = dv, tc' = tc, pendingRead' = pendingRead, ops' = ops, keepProof,
  }
  // The store reopens its connection; a new connection's counters start again (and may equal the old ones).
  action reopen = all {
    writes < MAX_WRITES, conn' = conn + 1, dv' = 0, tc' = 0, writes' = writes + 1, changedSinceSnap' = true,
    rows' = rows, sv' = sv, pendingRead' = pendingRead, ops' = ops, keepProof,
  }

  // The transition: BEGIN IMMEDIATE, the revision proof, the source rows (snapshot or re-read), the transaction's k own
  // changes, COMMIT. The snapshot stays (a later transition on it must see its own earlier commit and re-read).
  action transitionWith(k: int): bool = all {
    ops < MAX_OPS, snapRows >= 0, not(pendingRead),
    val sameConn = mode == "anyConnection" or snapConn == conn
    val proven = mode != "full" and sameConn and (mode == "noRecheck" or
      ((mode == "noDataVersion" or snapDv == dv) and snapTc == tc and snapSv == sv))
    val used = if (proven) snapRows else rows
    all {
      rows' = rows + 1, tc' = tc + k,
      skippedBad' = (skippedBad or (proven and used != rows)),
      rereads' = if (proven) rereads else rereads + 1,
      needlessRereads' = if (not(proven) and not(changedSinceSnap)) needlessRereads + 1 else needlessRereads,
      changedSinceSnap' = true, ops' = ops + 1,
      mode' = mode, conn' = conn, dv' = dv, sv' = sv, writes' = writes, pendingRead' = false,
      snapRows' = snapRows, snapConn' = snapConn, snapDv' = snapDv, snapTc' = snapTc, snapSv' = snapSv,
    },
  }
  action transition = { nondet k = 1.to(2).oneOf() transitionWith(k) }

  action stutter = all {
    rows' = rows, conn' = conn, dv' = dv, tc' = tc, sv' = sv, pendingRead' = pendingRead, writes' = writes, ops' = ops,
    changedSinceSnap' = changedSinceSnap, keepProof,
  }

  action step = any { snapshot, recordLate, foreignWrite, ownWrite, schemaChange, reopen, transition, stutter }

  val rowsSound = not(skippedBad)
  val readsBounded = needlessRereads == 0
  val safety = rowsSound

  run fixSkipsWhenUnchangedTest = init.then(snapshot).then(transition)
    .expect(rereads == 0 and safety and readsBounded)
  run fixRereadsAfterOwnTransitionTest = init.then(snapshot).then(transition).then(transition)
    .expect(rereads == 1 and safety and readsBounded)
  run fixRereadsAfterForeignTest = init.then(snapshot).then(foreignWrite).then(transition)
    .expect(rereads == 1 and safety and readsBounded)
  run fixRereadsAfterOwnWriteTest = init.then(snapshot).then(ownWrite).then(transition)
    .expect(rereads == 1 and safety)
  run fixRereadsAfterSchemaTest = init.then(snapshot).then(schemaChange).then(transition)
    .expect(rereads == 1 and safety)
  run fixRereadsAfterReopenTest = init.then(snapshot).then(reopen).then(transition)
    .expect(rereads == 1 and safety)
  run fullRereadsAlwaysTest = initFull.then(snapshot).then(transition)
    .expect(rereads == 1 and not(readsBounded) and safety)
  run outsideTxnStaleTest = initOutsideTxn.then(snapshot).then(foreignWrite).then(recordLate).then(transition)
    .expect(not(rowsSound))
  run noRecheckStaleTest = initNoRecheck.then(snapshot).then(ownWrite).then(transition)
    .expect(not(rowsSound))
  run noDataVersionForeignTest = initNoDataVersion.then(snapshot).then(foreignWrite).then(transition)
    .expect(not(rowsSound))
  run anyConnectionReopenTest = initAnyConnection.then(snapshot).then(ownWrite).then(reopen).then(transition)
    .expect(not(rowsSound))
}
