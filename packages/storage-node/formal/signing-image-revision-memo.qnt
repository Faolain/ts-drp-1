// When a signing native image read may answer from the image a previous read transaction loaded
// (packages/storage-node/src/internal/signing-database.ts, readImageMemoized; used by
// signing-retirement.ts readSqliteSigningImage for every acquisition: creator quotes borrow the signing
// dependencies once per move).
//
// The image is an integer here. The connection's revision (total_changes, data_version, schema_version)
// moves on every own change, rolled back or not, and on every other connection's commit. An own write
// inside a write transaction is visible to that transaction only and moves the revision at once; its
// rollback restores the committed image and does NOT move the revision back. A reopen is a new connection
// whose revision starts over, so an equal revision text on two connections proves nothing (G11).
//
// Modes:
//   fix          - the implementation: a read transaction (never a writing one) answers the image remembered
//                  by this connection at this exact revision, else loads it and remembers it; a reopen
//                  starts with no memo.
//   txn          - the pre-fix rule: every read loads the whole image. Safe; violates loadsBounded (the
//                  per-move cost that grows with the signing rows).
//   noRevision   - broken: answers any remembered image without comparing revisions; violates
//                  answersCommitted after another connection's commit.
//   keepOnReopen - broken: the memo outlives its connection; after a reopen of a replaced file the
//                  restarted revision can equal the remembered one: violates answersCommitted.
//   writeTxn     - broken: also remembers inside a writing transaction; after the rollback the revision
//                  is unchanged and the memo answers the rolled-back image: violates answersCommitted.
//
// Invariants:
//   answersCommitted - every read outside a write transaction answers the committed image;
//   loadsBounded     - whole-image loads outside write transactions never exceed one plus the changes (own
//                      writes, other commits, reopens).
module signingImageRevisionMemo {
  pure val MAX_CHANGES = 4
  pure val MAX_READS = 8
  pure val VALUES = Set(0, 1, 2)

  var mode: str
  var committed: int     // the committed image
  var visible: int       // what the open write transaction sees (= committed outside one)
  var writing: bool      // a write transaction is open on this connection
  var revision: int
  var memoValue: int
  var memoAt: int        // -1: nothing remembered
  var changes: int       // own writes, other commits and reopens
  var reads: int
  var loads: int
  var writeLoads: int    // loads inside a write transaction (that transaction's own view; never remembered)
  var answer: int
  var answerCommitted: bool

  action initWith(m: str): bool = all {
    mode' = m, committed' = 0, visible' = 0, writing' = false, revision' = 0, memoValue' = 0, memoAt' = -1,
    changes' = 0, reads' = 0, loads' = 0, writeLoads' = 0, answer' = 0, answerCommitted' = true,
  }
  action init = initWith("fix")
  action initTxn = initWith("txn")
  action initNoRevision = initWith("noRevision")
  action initKeepOnReopen = initWith("keepOnReopen")
  action initWriteTxn = initWith("writeTxn")

  action unchangedReads = all {
    reads' = reads, loads' = loads, writeLoads' = writeLoads, answer' = answer, answerCommitted' = answerCommitted,
  }

  // Another connection commits (never while this connection holds a write transaction).
  action otherCommitTo(v: int): bool = all {
    changes < MAX_CHANGES, not(writing),
    committed' = v, visible' = v, revision' = revision + 1, changes' = changes + 1,
    mode' = mode, writing' = writing, memoValue' = memoValue, memoAt' = memoAt,
    unchangedReads,
  }
  action otherCommit = { nondet v = VALUES.oneOf() otherCommitTo(v) }

  // This connection opens a write transaction and writes: the revision moves at once.
  action ownWriteTo(v: int): bool = all {
    changes < MAX_CHANGES, not(writing),
    writing' = true, visible' = v, revision' = revision + 1, changes' = changes + 1,
    mode' = mode, committed' = committed, memoValue' = memoValue, memoAt' = memoAt,
    unchangedReads,
  }
  action ownWrite = { nondet v = VALUES.oneOf() ownWriteTo(v) }

  action ownCommit = all {
    writing,
    writing' = false, committed' = visible,
    mode' = mode, visible' = visible, revision' = revision, memoValue' = memoValue, memoAt' = memoAt, changes' = changes,
    unchangedReads,
  }

  // Rollback restores the committed image; total_changes does not move back.
  action ownRollback = all {
    writing,
    writing' = false, visible' = committed,
    mode' = mode, committed' = committed, revision' = revision, memoValue' = memoValue, memoAt' = memoAt, changes' = changes,
    unchangedReads,
  }

  // A new connection (possibly to a file replaced under the same path): its revision starts over.
  action reopenTo(v: int): bool = all {
    changes < MAX_CHANGES, not(writing),
    committed' = v, visible' = v, revision' = 0, changes' = changes + 1,
    memoValue' = memoValue, memoAt' = if (mode == "keepOnReopen") memoAt else -1,
    mode' = mode, writing' = writing,
    unchangedReads,
  }
  action reopen = { nondet v = VALUES.oneOf() reopenTo(v) }

  // One whole-image read inside a transaction (the open write transaction, if any).
  action read = all {
    reads < MAX_READS,
    val hit = ((mode == "noRevision") and (memoAt != -1)) or
      (((mode == "fix") or (mode == "keepOnReopen")) and not(writing) and (memoAt == revision)) or
      ((mode == "writeTxn") and (memoAt == revision))
    val remember = not(hit) and (mode != "txn") and (not(writing) or (mode == "writeTxn"))
    val value = if (hit) memoValue else visible
    all {
      reads' = reads + 1,
      loads' = if (hit) loads else loads + 1,
      writeLoads' = if (not(hit) and writing) writeLoads + 1 else writeLoads,
      memoValue' = if (remember) visible else memoValue,
      memoAt' = if (remember) revision else memoAt,
      answer' = value,
      answerCommitted' = (writing or (value == committed)),
      mode' = mode, committed' = committed, visible' = visible, writing' = writing, revision' = revision,
      changes' = changes,
    },
  }

  action stutter = all {
    mode' = mode, committed' = committed, visible' = visible, writing' = writing, revision' = revision,
    memoValue' = memoValue, memoAt' = memoAt, changes' = changes, unchangedReads,
  }

  action step = any { otherCommit, ownWrite, ownCommit, ownRollback, reopen, read, stutter }

  val answersCommitted = answerCommitted
  val loadsBounded = loads - writeLoads <= 1 + changes
  val safety = answersCommitted

  run fixAnswersFromMemoTest = init.then(read).then(read).then(read)
    .expect((loads == 1) and answersCommitted and loadsBounded)
  run fixReloadsAfterOtherCommitTest = init.then(read).then(otherCommitTo(2)).then(read)
    .expect((loads == 2) and (answer == 2) and answersCommitted)
  run fixReloadsAfterRollbackTest = init.then(read).then(ownWriteTo(2)).then(read).then(ownRollback).then(read)
    .expect((answer == 0) and answersCommitted)
  run fixReloadsAfterReopenTest = init.then(read).then(reopenTo(1)).then(read)
    .expect((answer == 1) and answersCommitted)
  run txnLoadsPerReadTest = initTxn.then(read).then(read)
    .expect((loads == 2) and not(loadsBounded) and answersCommitted)
  run noRevisionAnswersStaleTest = initNoRevision.then(read).then(otherCommitTo(2)).then(read)
    .expect((answer == 0) and not(answersCommitted))
  run keepOnReopenAnswersStaleTest = initKeepOnReopen.then(read).then(reopenTo(2)).then(read)
    .expect((answer == 0) and not(answersCommitted))
  run writeTxnAnswersRolledBackTest = initWriteTxn.then(ownWriteTo(2)).then(read).then(ownRollback).then(read)
    .expect((answer == 2) and not(answersCommitted))
}
