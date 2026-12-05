// When a remembered pure read may be answered without reading the rows again
// (packages/storage-node/src/internal/sqlite-revision.ts, RevisionReadMemo: probe, used by the snapshot
// store's admission reads in snapshot-transfer.ts with no read transaction; load, used inside a read
// transaction by the AHE retirement admission image in create-scaffold.ts readRetirementImagePoint, which every
// creator quote reads once and which changes only when the AHE file does).
//
// The file's content is an integer; every commit (by this connection or any other) changes it to
// any value and moves the connection's revision (total_changes, data_version, schema_version), here an
// integer bumped by every commit. A read transaction reads the content and the revision together and
// remembers (value, revision); end() discards it if the revision moved during use. A reopen is a new
// connection whose revision starts over, so an equal revision on two connections proves nothing (G11). A
// caller may overwrite the bytes it was handed (tamper).
//
// Modes:
//   fix          - the revision equal to the remembered one answers a private copy; else the original read
//                  runs (and remembers anew); a reopen starts with no memo.
//   txn          - the pre-fix rule: every read runs the original read. Safe; violates readTxBounded.
//   noRevision   - broken control: answers any remembered value without comparing revisions:
//                  violates answersCurrent after any commit.
//   keepOnReopen - broken (revision-only key): the memo outlives its connection and is keyed by the revision
//                  alone; after a reopen of a replaced file the restarted revision can equal the remembered one:
//                  violates answersCurrent.
//   aliased      - broken: hands out the remembered bytes themselves; a caller's overwrite reaches the next
//                  answer: violates answersCurrent.
//
// Invariants:
//   answersCurrent - every answer equals the file's content when it was given;
//   readTxBounded  - original reads never exceed one plus the commits and reopens.
module revisionProvenReadMemo {
  pure val MAX_COMMITS = 4
  pure val MAX_READS = 8
  pure val VALUES = Set(0, 1, 2)
  pure val TAMPERED = 9

  var mode: str
  var content: int
  var revision: int
  var memoValue: int
  var memoAt: int        // -1: nothing remembered
  var commits: int       // commits and reopens
  var reads: int
  var readTx: int
  var answer: int
  var answerCurrent: bool

  action initWith(m: str): bool = all {
    mode' = m, content' = 0, revision' = 0, memoValue' = 0, memoAt' = -1, commits' = 0, reads' = 0, readTx' = 0,
    answer' = 0, answerCurrent' = true,
  }
  action init = initWith("fix")
  action initTxn = initWith("txn")
  action initNoRevision = initWith("noRevision")
  action initKeepOnReopen = initWith("keepOnReopen")
  action initAliased = initWith("aliased")

  action commitTo(v: int): bool = all {
    commits < MAX_COMMITS,
    content' = v, revision' = revision + 1, commits' = commits + 1,
    mode' = mode, memoValue' = memoValue, memoAt' = memoAt, reads' = reads, readTx' = readTx, answer' = answer,
    answerCurrent' = answerCurrent,
  }
  action commit = { nondet v = VALUES.oneOf() commitTo(v) }

  // A new connection (possibly to a file replaced under the same path): its revision starts over.
  action reopenTo(v: int): bool = all {
    commits < MAX_COMMITS,
    content' = v, revision' = 0, commits' = commits + 1,
    memoAt' = if (mode == "keepOnReopen") memoAt else -1,
    mode' = mode, memoValue' = memoValue, reads' = reads, readTx' = readTx, answer' = answer,
    answerCurrent' = answerCurrent,
  }
  action reopen = { nondet v = VALUES.oneOf() reopenTo(v) }

  action read = all {
    reads < MAX_READS,
    val hit = (((mode == "fix") or (mode == "keepOnReopen") or (mode == "aliased")) and (memoAt == revision)) or
      ((mode == "noRevision") and (memoAt != -1))
    val value = if (hit) memoValue else content
    all {
      reads' = reads + 1,
      readTx' = if (hit) readTx else readTx + 1,
      memoValue' = if (hit or (mode == "txn")) memoValue else content,
      memoAt' = if (hit or (mode == "txn")) memoAt else revision,
      answer' = value,
      answerCurrent' = (value == content),
      mode' = mode, content' = content, revision' = revision, commits' = commits,
    },
  }

  // The caller overwrites the bytes the last read handed it (a private copy, except in the aliased mode).
  action tamper = all {
    reads > 0,
    memoValue' = if (mode == "aliased") TAMPERED else memoValue,
    mode' = mode, content' = content, revision' = revision, memoAt' = memoAt, commits' = commits, reads' = reads,
    readTx' = readTx, answer' = answer, answerCurrent' = answerCurrent,
  }

  action stutter = all {
    mode' = mode, content' = content, revision' = revision, memoValue' = memoValue, memoAt' = memoAt,
    commits' = commits, reads' = reads, readTx' = readTx, answer' = answer, answerCurrent' = answerCurrent,
  }

  action step = any { commit, reopen, read, tamper, stutter }

  val answersCurrent = answerCurrent
  val readTxBounded = readTx <= 1 + commits
  val safety = answersCurrent

  run fixAnswersFromMemoTest = init.then(read).then(read).then(read)
    .expect((readTx == 1) and answersCurrent and readTxBounded)
  run fixRereadsAfterCommitTest = init.then(read).then(commitTo(2)).then(read)
    .expect((readTx == 2) and (answer == 2) and answersCurrent)
  run fixRereadsAfterReopenTest = init.then(read).then(reopenTo(1)).then(read)
    .expect((readTx == 2) and (answer == 1) and answersCurrent)
  run fixTamperIsolatedTest = init.then(read).then(tamper).then(read)
    .expect((answer == 0) and (readTx == 1) and answersCurrent)
  run txnPaysPerReadTest = initTxn.then(read).then(read)
    .expect((readTx == 2) and not(readTxBounded) and answersCurrent)
  run noRevisionAnswersStaleTest = initNoRevision.then(read).then(commitTo(2)).then(read)
    .expect((answer == 0) and not(answersCurrent))
  run keepOnReopenAnswersStaleTest = initKeepOnReopen.then(read).then(reopenTo(2)).then(read)
    .expect((answer == 0) and not(answersCurrent))
  run aliasedTamperTest = initAliased.then(read).then(tamper).then(read)
    .expect((answer == TAMPERED) and not(answersCurrent))
}
