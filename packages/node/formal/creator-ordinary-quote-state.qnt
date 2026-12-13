// When a creator's ordinary quote may answer from a quote state carried across moves instead of re-proving every
// source image (delta program D-Q, slice Q0; coordinator 2026-12-03: GO to build, owner review before landing).
// Registered next to revision-proven-read-memo.qnt and ahe-role-revision-currency.qnt.
//
// golden-path-guarantees.md:90 rules out "skipping fresh reads by caching verified state across stages" (G5, G10,
// G11). The carried state Q is lawful only in G11's form plus row 91's own-write delta: for each store, the same
// connection's revision (total_changes, data_version, schema_version) proves that nothing changed since Q was proven,
// or that the only change is our own committed write, whose exact delta was applied to Q in that write's
// transaction, after its commit. Anything else (a foreign commit, a rollback, a schema change, a reopen) drops or
// refuses Q for that store, and the next quote re-proves it in full.
//
// Two stores (0: the live journal, 1: the native issuance), each a SQLite file with one connection of ours. A
// store's committed bytes are an integer 0..3. Our connection's revision of a store:
//   own    - total_changes: moves on every row statement of ours, at the statement, even if it later rolls back;
//   dv     - data_version: moves when ANOTHER connection commits (never for our own commits);
//   schema - schema_version: moves on any DDL, ours or foreign (total_changes does not count DDL);
// a reopen is a new connection: own and dv start over (schema is in the file and persists).
// Our write to a store is a transaction: begin, one row statement (its delta: the bytes plus one), then commit or
// rollback. A foreign writer may commit between our statement and our commit (modelled pessimistically: our commit
// still lands, over the bytes our statement computed).
//
// Modes:
//   fix                       - Q[k] answers only while our revision of store k equals the revision Q[k] was proven
//                               at. Our commit advances Q[k] by its own delta only when Q[k] was current at the
//                               transaction's begin and, at commit, data_version and schema_version are unchanged
//                               and total_changes moved by exactly our one statement; otherwise Q[k] is dropped. A
//                               rollback, a reopen or a schema change drops Q[k].
//   full                      - the pre-D-Q rule: every quote re-proves every store. Safe; violates readsBounded.
//   missedOwnDelta            - our commit advances Q[k]'s revision but not its bytes: violates quoteSound.
//   ignoreForeign             - the bracket compares total_changes and schema_version only, not data_version; a
//                               foreign commit is accepted: violates quoteSound.
//   advanceBeforeCommit       - Q[k] advances at our statement, before the commit; a rollback leaves it advanced:
//                               violates quoteSound.
//   noSchema                  - the bracket ignores schema_version; our own DDL (which moves neither total_changes
//                               nor data_version) is accepted: violates quoteSound.
//   revisionAcrossConnections - Q[k] survives a reopen and its revision is compared with the new connection's,
//                               which starts over: violates quoteSound.
//
// Invariants:
//   quoteSound  - every quote's answer for every store equals that store's committed bytes;
//   readsBounded - full re-proofs of a store never exceed two (one first proof per store) plus the invalidations
//                  (foreign commits, rollbacks, schema changes, reopens): our own committed moves cost no re-proof.
module creatorOrdinaryQuoteState {
  pure val MAX_OPS = 10
  pure val MAX_INVALIDATIONS = 3
  pure val VALUES = Set(0, 1, 2, 3)
  pure val STORES = Set(0, 1)
  pure val NONE = -1

  var mode: str
  var committed: int -> int
  var own: int -> int
  var dv: int -> int
  var schema: int -> int
  // The carried quote state per store: bytes and the revision they were proven at (qOwn == NONE: absent).
  var qValue: int -> int
  var qOwn: int -> int
  var qDv: int -> int
  var qSchema: int -> int
  // Our open write transaction per store.
  var txn: int -> bool
  var stmt: int -> bool      // its row statement ran
  var pending: int -> int    // the bytes its statement wrote
  var startOwn: int -> int
  var startDv: int -> int
  var startSchema: int -> int
  var startCurrent: int -> bool  // Q[k] was current at the transaction's begin
  var ops: int
  var invalidations: int
  var reads: int
  var sound: bool

  pure def same(m: str, o: int, d: int, s: int, qo: int, qd: int, qs: int): bool =
    (qo != NONE) and (o == qo) and ((m == "ignoreForeign") or (d == qd)) and ((m == "noSchema") or (s == qs))

  pure val ZERO = Map(0 -> 0, 1 -> 0)
  pure val NO = Map(0 -> NONE, 1 -> NONE)
  pure val OFF = Map(0 -> false, 1 -> false)

  action initWith(m: str): bool = all {
    mode' = m, committed' = Map(0 -> 0, 1 -> 1), own' = ZERO, dv' = ZERO, schema' = ZERO,
    qValue' = ZERO, qOwn' = NO, qDv' = ZERO, qSchema' = ZERO,
    txn' = OFF, stmt' = OFF, pending' = ZERO, startOwn' = ZERO, startDv' = ZERO, startSchema' = ZERO,
    startCurrent' = OFF, ops' = 0, invalidations' = 0, reads' = 0, sound' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initMissedOwnDelta = initWith("missedOwnDelta")
  action initIgnoreForeign = initWith("ignoreForeign")
  action initAdvanceBeforeCommit = initWith("advanceBeforeCommit")
  action initNoSchema = initWith("noSchema")
  action initRevisionAcrossConnections = initWith("revisionAcrossConnections")

  // One quote: per store, the carried state answers when the bracket holds; otherwise a full re-proof.
  action quote = all {
    ops < MAX_OPS, not(txn.get(0)), not(txn.get(1)),
    val hit0 = (mode != "full") and same(mode, own.get(0), dv.get(0), schema.get(0), qOwn.get(0), qDv.get(0), qSchema.get(0))
    val hit1 = (mode != "full") and same(mode, own.get(1), dv.get(1), schema.get(1), qOwn.get(1), qDv.get(1), qSchema.get(1))
    val a0 = if (hit0) qValue.get(0) else committed.get(0)
    val a1 = if (hit1) qValue.get(1) else committed.get(1)
    all {
      sound' = (sound and (a0 == committed.get(0)) and (a1 == committed.get(1))),
      reads' = reads + (if (hit0) 0 else 1) + (if (hit1) 0 else 1),
      qValue' = Map(0 -> a0, 1 -> a1),
      qOwn' = Map(0 -> own.get(0), 1 -> own.get(1)),
      qDv' = Map(0 -> dv.get(0), 1 -> dv.get(1)),
      qSchema' = Map(0 -> schema.get(0), 1 -> schema.get(1)),
      ops' = ops + 1,
      mode' = mode, committed' = committed, own' = own, dv' = dv, schema' = schema, txn' = txn, stmt' = stmt,
      pending' = pending, startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema,
      startCurrent' = startCurrent, invalidations' = invalidations,
    },
  }

  action beginOn(k: int): bool = all {
    ops < MAX_OPS, not(txn.get(k)),
    txn' = txn.set(k, true), stmt' = stmt.set(k, false),
    startOwn' = startOwn.set(k, own.get(k)), startDv' = startDv.set(k, dv.get(k)),
    startSchema' = startSchema.set(k, schema.get(k)),
    startCurrent' = startCurrent.set(k, same("fix", own.get(k), dv.get(k), schema.get(k), qOwn.get(k), qDv.get(k), qSchema.get(k))),
    ops' = ops + 1,
    mode' = mode, committed' = committed, own' = own, dv' = dv, schema' = schema, qValue' = qValue, qOwn' = qOwn,
    qDv' = qDv, qSchema' = qSchema, pending' = pending, invalidations' = invalidations, reads' = reads,
    sound' = sound,
  }
  action begin = { nondet k = STORES.oneOf() beginOn(k) }

  // Our one row statement: total_changes moves now, even if the transaction later rolls back.
  action statementOn(k: int): bool = all {
    txn.get(k), not(stmt.get(k)),
    val v = (committed.get(k) + 1) % 4
    all {
      stmt' = stmt.set(k, true), pending' = pending.set(k, v), own' = own.set(k, own.get(k) + 1),
      // advanceBeforeCommit: Q follows the statement, before the commit decides.
      qValue' = if ((mode == "advanceBeforeCommit") and startCurrent.get(k)) qValue.set(k, v) else qValue,
      qOwn' = if ((mode == "advanceBeforeCommit") and startCurrent.get(k)) qOwn.set(k, own.get(k) + 1) else qOwn,
      mode' = mode, committed' = committed, dv' = dv, schema' = schema, qDv' = qDv, qSchema' = qSchema, txn' = txn,
      startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema, startCurrent' = startCurrent, ops' = ops,
      invalidations' = invalidations, reads' = reads, sound' = sound,
    },
  }
  action statement = { nondet k = STORES.oneOf() statementOn(k) }

  action commitOn(k: int): bool = all {
    txn.get(k), stmt.get(k),
    val exact = startCurrent.get(k) and (dv.get(k) == startDv.get(k)) and (schema.get(k) == startSchema.get(k)) and
      (own.get(k) == (startOwn.get(k) + 1))
    val advance = ((mode == "fix") or (mode == "missedOwnDelta") or (mode == "ignoreForeign") or (mode == "noSchema") or
      (mode == "revisionAcrossConnections")) and exact
    all {
      committed' = committed.set(k, pending.get(k)),
      txn' = txn.set(k, false), stmt' = stmt.set(k, false),
      qValue' = if (advance and (mode != "missedOwnDelta")) qValue.set(k, pending.get(k)) else qValue,
      qOwn' = if (advance) qOwn.set(k, own.get(k))
        else if ((mode == "advanceBeforeCommit") or (mode == "full")) qOwn else qOwn.set(k, NONE),
      mode' = mode, own' = own, dv' = dv, schema' = schema, qDv' = qDv, qSchema' = qSchema, pending' = pending,
      startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema, startCurrent' = startCurrent, ops' = ops,
      invalidations' = invalidations, reads' = reads, sound' = sound,
    },
  }
  action commit = { nondet k = STORES.oneOf() commitOn(k) }

  // A failed write: the transaction rolls back (total_changes stays moved); Q[k] is dropped.
  action rollbackOn(k: int): bool = all {
    txn.get(k), invalidations < MAX_INVALIDATIONS,
    txn' = txn.set(k, false), stmt' = stmt.set(k, false),
    qOwn' = if (mode == "advanceBeforeCommit") qOwn else qOwn.set(k, NONE),
    invalidations' = invalidations + 1,
    mode' = mode, committed' = committed, own' = own, dv' = dv, schema' = schema, qValue' = qValue, qDv' = qDv,
    qSchema' = qSchema, pending' = pending, startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema,
    startCurrent' = startCurrent, ops' = ops, reads' = reads, sound' = sound,
  }
  action rollback = { nondet k = STORES.oneOf() rollbackOn(k) }

  // Another connection commits new bytes (possibly while our transaction is open): our data_version moves.
  action foreignTo(k: int, v: int): bool = all {
    invalidations < MAX_INVALIDATIONS,
    committed' = committed.set(k, v), dv' = dv.set(k, dv.get(k) + 1), invalidations' = invalidations + 1,
    mode' = mode, own' = own, schema' = schema, qValue' = qValue, qOwn' = qOwn, qDv' = qDv, qSchema' = qSchema,
    txn' = txn, stmt' = stmt, pending' = pending, startOwn' = startOwn, startDv' = startDv,
    startSchema' = startSchema, startCurrent' = startCurrent, ops' = ops, reads' = reads, sound' = sound,
  }
  action foreign = { nondet k = STORES.oneOf() nondet v = VALUES.oneOf() foreignTo(k, v) }

  // Our own DDL (e.g. a table rebuilt): only schema_version moves, yet the bytes change. Q[k] is dropped.
  action schemaChangeOn(k: int): bool = all {
    not(txn.get(k)), invalidations < MAX_INVALIDATIONS,
    committed' = committed.set(k, (committed.get(k) + 2) % 4), schema' = schema.set(k, schema.get(k) + 1),
    invalidations' = invalidations + 1,
    qOwn' = if (mode == "noSchema") qOwn else qOwn.set(k, NONE),
    mode' = mode, own' = own, dv' = dv, qValue' = qValue, qDv' = qDv, qSchema' = qSchema, txn' = txn, stmt' = stmt,
    pending' = pending, startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema,
    startCurrent' = startCurrent, ops' = ops, reads' = reads, sound' = sound,
  }
  action schemaChange = { nondet k = STORES.oneOf() schemaChangeOn(k) }

  // A reopen of store k (a new connection): its revision starts over; Q[k] goes with the old connection.
  action reopenOn(k: int): bool = all {
    not(txn.get(k)), invalidations < MAX_INVALIDATIONS,
    own' = own.set(k, 0), dv' = dv.set(k, 0), invalidations' = invalidations + 1,
    qOwn' = if (mode == "revisionAcrossConnections") qOwn else qOwn.set(k, NONE),
    mode' = mode, committed' = committed, schema' = schema, qValue' = qValue, qDv' = qDv, qSchema' = qSchema,
    txn' = txn, stmt' = stmt, pending' = pending, startOwn' = startOwn, startDv' = startDv,
    startSchema' = startSchema, startCurrent' = startCurrent, ops' = ops, reads' = reads, sound' = sound,
  }
  action reopen = { nondet k = STORES.oneOf() reopenOn(k) }

  action stutter = all {
    mode' = mode, committed' = committed, own' = own, dv' = dv, schema' = schema, qValue' = qValue, qOwn' = qOwn,
    qDv' = qDv, qSchema' = qSchema, txn' = txn, stmt' = stmt, pending' = pending, startOwn' = startOwn,
    startDv' = startDv, startSchema' = startSchema, startCurrent' = startCurrent, ops' = ops,
    invalidations' = invalidations, reads' = reads, sound' = sound,
  }

  action step = any { quote, begin, statement, commit, rollback, foreign, schemaChange, reopen, stutter }

  val quoteSound = sound
  val readsBounded = reads <= 2 + invalidations
  val safety = quoteSound

  run fixOwnMovesCostNoReadTest = init.then(quote).then(beginOn(0)).then(statementOn(0)).then(commitOn(0))
    .then(beginOn(1)).then(statementOn(1)).then(commitOn(1)).then(quote).then(beginOn(0)).then(statementOn(0))
    .then(commitOn(0)).then(quote)
    .expect((reads == 2) and quoteSound and readsBounded)
  run fixForeignCommitRereadsTest = init.then(quote).then(foreignTo(0, 3)).then(quote)
    .expect((reads == 3) and quoteSound and readsBounded)
  run fixForeignBetweenWriteAndCommitDropsTest = init.then(quote).then(beginOn(0)).then(statementOn(0))
    .then(foreignTo(0, 3)).then(commitOn(0)).then(quote)
    .expect((qOwn.get(0) == own.get(0)) and (reads == 3) and quoteSound)
  run fixRollbackRereadsTest = init.then(quote).then(beginOn(0)).then(statementOn(0)).then(rollbackOn(0)).then(quote)
    .expect((reads == 3) and quoteSound and readsBounded)
  run fixSchemaChangeRereadsTest = init.then(quote).then(schemaChangeOn(0)).then(quote)
    .expect((reads == 3) and quoteSound and readsBounded)
  run fixReopenRereadsTest = init.then(quote).then(foreignTo(0, 3)).then(reopenOn(0)).then(quote)
    .expect(quoteSound and readsBounded)
  run fullReadsEveryQuoteTest = initFull.then(quote).then(quote).then(quote)
    .expect((reads == 6) and not(readsBounded) and quoteSound)
  run missedOwnDeltaAnswersStaleTest = initMissedOwnDelta.then(quote).then(beginOn(0)).then(statementOn(0))
    .then(commitOn(0)).then(quote)
    .expect(not(quoteSound))
  run ignoreForeignAnswersStaleTest = initIgnoreForeign.then(quote).then(foreignTo(0, 3)).then(quote)
    .expect(not(quoteSound))
  run advanceBeforeCommitAnswersRolledBackTest = initAdvanceBeforeCommit.then(quote).then(beginOn(0))
    .then(statementOn(0)).then(rollbackOn(0)).then(quote)
    .expect(not(quoteSound))
  run noSchemaAnswersStaleTest = initNoSchema.then(quote).then(schemaChangeOn(0)).then(quote)
    .expect(not(quoteSound))
  run revisionAcrossConnectionsAnswersStaleTest = initRevisionAcrossConnections.then(quote).then(foreignTo(0, 3))
    .then(reopenOn(0)).then(quote)
    .expect(not(quoteSound))
}
