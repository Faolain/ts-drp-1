// When a check of a held native read reservation may answer without a statement (delta program Q2/Q5;
// packages/storage-node/src/internal/native-read-reservation.ts `check`, and
// packages/storage-node/src/internal/signing-database.ts `acquireNativeRead(...).check`).
//
// A native read reservation is a BEGIN IMMEDIATE transaction on its own private connection: SQLite's writer
// lock on the file. While it is held, no connection (this process or another) can commit to the file, so
// the file's revision (total_changes, data_version, schema_version as any connection reads it) cannot move.
// The original check runs, on every call, one statement on the reservation connection (proving the
// transaction is still open) and, for the signing store, the currency check on the store's own connection
// (one revision statement; on a miss a read transaction that re-proves the incarnation).
//
// The fix: the first check after an acquisition runs both, exactly as before. Each later check in the SAME
// hold answers from the native transaction state of the reservation connection (sqlite3_get_autocommit,
// node's `isTransaction`, no statement) and the JS release/revoke flags; the signing check also reuses the
// currency its first check proved in that hold. A new hold proves again.
//
// State: `held` is the JS view (acquired, not released); `native` is whether the reservation connection's
// transaction is actually open. `lose` models the transaction ending without the owner (it cannot happen
// without a statement on that connection; modelled so that the check must read the native state).
// Foreign commits (any other connection; they may change the incarnation) are possible only when no
// native transaction holds the writer lock.
//
// Modes:
//   fix               - the implementation.
//   full              - the pre-fix rule: every check runs both statements. Safe; violates probesBounded.
//   keepAcrossHolds   - broken control: the proven currency is kept across a release and re-acquisition, so
//                       a foreign commit between the holds is missed: violates acceptsOnlyCurrent.
//   jsFlagOnly        - broken control: later checks trust the JS flags, not the native transaction state;
//                       after a lost transaction a foreign commit is accepted: violates acceptsOnlyCurrent.
//   ownWriteKeeps     - broken control: a write by our own store connection during the hold (impossible in SQLite:
//                       its BEGIN IMMEDIATE meets the reservation's writer lock and fails SQLITE_BUSY; modelled
//                       anyway, conservatively) keeps the hold's proof: violates acceptsOnlyCurrent. The fix drops
//                       the proof when our own write transaction begins, whether or not it commits.
//   noExclusion       - model control: foreign commits may land while the transaction is open (as if the
//                       reservation were not a native writer lock). With the fix this violates
//                       acceptsOnlyCurrent, which shows the reuse rests on native exclusion (G12), not timing.
//
// Invariants:
//   acceptsOnlyCurrent - an accepted check saw a valid incarnation, the revision it was proven at, and an
//                        open native transaction, at that moment;
//   probesBounded      - statements never exceed two per acquisition, two per refused check and two per commit.
module heldExclusionCurrency {
  pure val MAX_ACQUIRES = 3
  pure val MAX_CHECKS = 8
  pure val MAX_COMMITS = 3

  var mode: str
  var revision: int
  var valid: bool          // the file carries this owner's incarnation and schema, now
  var held: bool           // JS: acquired and not released
  var native: bool         // the reservation connection's transaction is open
  var hold: int            // acquisitions so far (identity of the current hold)
  var provenHold: int      // hold whose first check proved currency (-1: none)
  var provenAt: int        // revision that proof read
  var acquires: int
  var checks: int
  var commits: int
  var probes: int          // statements run by checks
  var refused: int
  var accepted: bool       // the last check accepted
  var acceptedCurrent: bool // valid, unchanged since proven, and natively held when the last check accepted

  action initWith(m: str): bool = all {
    mode' = m, revision' = 0, valid' = true, held' = false, native' = false, hold' = 0, provenHold' = -1,
    provenAt' = -1, acquires' = 0, checks' = 0, commits' = 0, probes' = 0, refused' = 0, accepted' = false,
    acceptedCurrent' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initKeepAcrossHolds = initWith("keepAcrossHolds")
  action initJsFlagOnly = initWith("jsFlagOnly")
  action initNoExclusion = initWith("noExclusion")
  action initOwnWriteKeeps = initWith("ownWriteKeeps")

  action unchangedCounters = all {
    mode' = mode, acquires' = acquires, checks' = checks, commits' = commits, probes' = probes,
    refused' = refused, accepted' = accepted, acceptedCurrent' = acceptedCurrent,
  }

  // BEGIN IMMEDIATE succeeds only while no other transaction holds the writer lock (modelled: always, since
  // foreign writers are not modelled as holding it across steps).
  action acquire = all {
    not(held), acquires < MAX_ACQUIRES,
    held' = true, native' = true, hold' = hold + 1, acquires' = acquires + 1,
    provenHold' = if (mode == "keepAcrossHolds") provenHold else -1,
    provenAt' = provenAt, revision' = revision, valid' = valid,
    mode' = mode, checks' = checks, commits' = commits, probes' = probes, refused' = refused,
    accepted' = accepted, acceptedCurrent' = acceptedCurrent,
  }

  action release = all {
    held,
    held' = false, native' = false,
    hold' = hold, provenHold' = provenHold, provenAt' = provenAt, revision' = revision, valid' = valid,
    unchangedCounters,
  }

  // The native transaction ends without the owner's release (abstract; see the header).
  action lose = all {
    native,
    native' = false,
    held' = held, hold' = hold, provenHold' = provenHold, provenAt' = provenAt, revision' = revision, valid' = valid,
    unchangedCounters,
  }

  // Another connection commits; only possible while no native writer lock is held.
  action foreignCommitTo(v: bool): bool = all {
    commits < MAX_COMMITS,
    not(native) or mode == "noExclusion",
    revision' = revision + 1, valid' = v, commits' = commits + 1,
    held' = held, native' = native, hold' = hold, provenHold' = provenHold, provenAt' = provenAt,
    mode' = mode, acquires' = acquires, checks' = checks, probes' = probes, refused' = refused,
    accepted' = accepted, acceptedCurrent' = acceptedCurrent,
  }
  action foreignCommit = { nondet v = Set(true, false).oneOf() foreignCommitTo(v) }

  // Our own store connection writes (and commits), allowed even during the hold (see ownWriteKeeps). The fix
  // treats it as a currency change: the hold's proof is dropped, so the next check proves again.
  action ownWriteTo(v: bool): bool = all {
    commits < MAX_COMMITS,
    revision' = revision + 1, valid' = v, commits' = commits + 1,
    provenHold' = if (mode == "ownWriteKeeps") provenHold else -1,
    held' = held, native' = native, hold' = hold, provenAt' = provenAt,
    mode' = mode, acquires' = acquires, checks' = checks, probes' = probes, refused' = refused,
    accepted' = accepted, acceptedCurrent' = acceptedCurrent,
  }
  action ownWrite = { nondet v = Set(true, false).oneOf() ownWriteTo(v) }

  action check = all {
    held, checks < MAX_CHECKS,
    // A later check in a proven hold answers without statements (fix and its broken controls).
    val reuses = mode != "full" and provenHold != -1 and (provenHold == hold or mode == "keepAcrossHolds")
    // Native transaction state as the reuse sees it: fix reads it natively; jsFlagOnly trusts `held`.
    val nativeSeen = if (mode == "jsFlagOnly") held else native
    val ok = if (reuses) nativeSeen else (native and valid)
    all {
      checks' = checks + 1,
      probes' = if (reuses) probes else probes + 2,
      accepted' = ok,
      refused' = if (ok) refused else refused + 1,
      acceptedCurrent' = (valid and native and (reuses implies revision == provenAt)),
      provenHold' = if (not(reuses) and ok) hold else provenHold,
      provenAt' = if (not(reuses) and ok) revision else provenAt,
      mode' = mode, revision' = revision, valid' = valid, held' = held, native' = native, hold' = hold,
      acquires' = acquires, commits' = commits,
    },
  }

  action stutter = all {
    revision' = revision, valid' = valid, held' = held, native' = native, hold' = hold, provenHold' = provenHold,
    provenAt' = provenAt, unchangedCounters,
  }

  action step = any { acquire, release, lose, foreignCommit, ownWrite, check, stutter }

  val acceptsOnlyCurrent = accepted implies acceptedCurrent
  // A dropped proof (own write) costs one more proving check: bounded by the commits as well.
  val probesBounded = probes <= 2 * acquires + 2 * refused + 2 * commits
  val safety = acceptsOnlyCurrent

  run fixOneProofPerHoldTest = init.then(acquire).then(check).then(check).then(check).then(check)
    .expect(probes == 2 and accepted and safety and probesBounded)
  run fixReprovesEachHoldTest = init.then(acquire).then(check).then(release).then(foreignCommitTo(false))
    .then(acquire).then(check)
    .expect(probes == 4 and not(accepted) and safety and probesBounded)
  run fixLostTransactionRefusedTest = init.then(acquire).then(check).then(lose).then(check)
    .expect(not(accepted) and safety)
  run fullPaysPerCheckTest = initFull.then(acquire).then(check).then(check).then(check)
    .expect(probes == 6 and not(probesBounded) and safety)
  run keepAcrossHoldsAcceptsStaleTest = initKeepAcrossHolds.then(acquire).then(check).then(release)
    .then(foreignCommitTo(false)).then(acquire).then(check)
    .expect(accepted and not(acceptsOnlyCurrent))
  run jsFlagOnlyAcceptsAfterLossTest = initJsFlagOnly.then(acquire).then(check).then(lose)
    .then(foreignCommitTo(false)).then(check)
    .expect(accepted and not(acceptsOnlyCurrent))
  run fixOwnWriteDuringHoldReprovesTest = init.then(acquire).then(check).then(ownWriteTo(false)).then(check)
    .expect(probes == 4 and not(accepted) and safety and probesBounded)
  run ownWriteKeepsAcceptsStaleTest = initOwnWriteKeeps.then(acquire).then(check).then(ownWriteTo(false)).then(check)
    .expect(accepted and not(acceptsOnlyCurrent))
  run noExclusionShowsWhyTest = initNoExclusion.then(acquire).then(check).then(foreignCommitTo(false)).then(check)
    .expect(accepted and not(acceptsOnlyCurrent))
}
