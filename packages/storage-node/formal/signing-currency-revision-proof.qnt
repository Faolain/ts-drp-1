// When a signing native read's currency check may skip its read transaction
// (packages/storage-node/src/internal/signing-database.ts, #checkCurrency).
//
// The check proves the database still carries this owner's incarnation and the supported schema. A
// read transaction proves it at the revision it reads and records that revision as the memo. The
// revision (total_changes, data_version, schema_version on one connection) changes on every row or
// schema change by any connection; here it is an integer bumped by every change, and a change may
// make the incarnation or schema wrong (or right again).
//
// Modes:
//   fix        - the implementation: read the revision without a transaction; equal to the memo,
//                accept with no transaction; else run the transaction (accept and memo only if valid).
//   txn        - the pre-fix rule: every check runs the transaction. Safe; one read transaction per
//                check: violates readTxBounded (the per-move cost).
//   noRevision - broken control: trusts any memo without comparing revisions. Accepts a database
//                whose incarnation or schema changed since: violates acceptsOnlyCurrent.
//
// Invariants:
//   acceptsOnlyCurrent - an accepted check saw a valid incarnation and schema at that moment;
//   readTxBounded      - read transactions never exceed one plus the changes plus the refused checks
//                        (cost: an unchanged database is proven by its revision).
module signingCurrencyRevisionProof {
  pure val MAX_CHANGES = 4
  pure val MAX_CHECKS = 8

  var mode: str
  var revision: int
  var valid: bool        // incarnation and schema are this owner's, now
  var memoAt: int        // revision a transaction proved valid (-1: none)
  var changes: int
  var checks: int
  var readTx: int
  var refused: int       // checks refused (an invalid database is re-proven every time)
  var accepted: bool     // the last check accepted
  var acceptedValid: bool // the database was valid when the last check accepted

  action initWith(m: str): bool = all {
    mode' = m, revision' = 0, valid' = true, memoAt' = -1, changes' = 0, checks' = 0, readTx' = 0, refused' = 0,
    accepted' = false, acceptedValid' = true,
  }
  action init = initWith("fix")
  action initTxn = initWith("txn")
  action initNoRevision = initWith("noRevision")

  // Any connection commits: the revision moves; validity may change either way.
  action changeTo(v: bool): bool = all {
    changes < MAX_CHANGES,
    revision' = revision + 1, valid' = v, changes' = changes + 1,
    mode' = mode, memoAt' = memoAt, checks' = checks, readTx' = readTx, refused' = refused, accepted' = accepted,
    acceptedValid' = acceptedValid,
  }
  action change = { nondet v = Set(true, false).oneOf() changeTo(v) }

  action check = all {
    checks < MAX_CHECKS,
    val proven = (mode == "fix" and memoAt == revision) or (mode == "noRevision" and memoAt != -1)
    all {
      checks' = checks + 1,
      readTx' = if (proven) readTx else readTx + 1,
      accepted' = (proven or valid),
      refused' = if (proven or valid) refused else refused + 1,
      acceptedValid' = valid,
      memoAt' = if (not(proven) and valid) revision else memoAt,
      mode' = mode, revision' = revision, valid' = valid, changes' = changes,
    },
  }

  action stutter = all {
    mode' = mode, revision' = revision, valid' = valid, memoAt' = memoAt, changes' = changes, checks' = checks,
    readTx' = readTx, refused' = refused, accepted' = accepted, acceptedValid' = acceptedValid,
  }

  action step = any { change, check, stutter }

  val acceptsOnlyCurrent = accepted implies acceptedValid
  val readTxBounded = readTx <= 1 + changes + refused
  val safety = acceptsOnlyCurrent

  run fixProvesByRevisionTest = init.then(check).then(check).then(check)
    .expect(readTx == 1 and accepted and safety and readTxBounded)
  run fixReprovesAfterChangeTest = init.then(check).then(changeTo(false)).then(check)
    .expect(readTx == 2 and not(accepted) and safety)
  run txnPaysPerCheckTest = initTxn.then(check).then(check)
    .expect(readTx == 2 and not(readTxBounded) and safety)
  run noRevisionAcceptsStaleTest = initNoRevision.then(check).then(changeTo(false)).then(check)
    .expect(accepted and not(acceptedValid) and not(acceptsOnlyCurrent))
}
