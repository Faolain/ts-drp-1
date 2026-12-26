module verifiedImageCache {
  // Verify-once caching of native retirement controls, admitted images and
  // blob digests (packages/storage/src/internal/exact-bytes-memo.ts and its
  // users). Durable rows hold byte strings, abstracted as small integers. The
  // verification of a byte string (decode + canonical re-encode, a content
  // digest, an image digest) is a PURE function of those bytes: `verify`.
  //
  // Two connections share one committed database. Each may hold an open
  // transaction overlay. Writes, commit, rollback, reopen, another
  // connection's commit, poison and session revocation are all modelled.
  //
  // Four caches observe every read side by side:
  //  - exact:    keyed by the exact bytes (THE implementation; process-global)
  //  - revFixed: keyed by (row, data_version, total_changes, rollback epoch)
  //              per connection; sound only because rollback bumps the epoch
  //  - revNaive: keyed by (row, data_version, total_changes) per connection,
  //              i.e. no rollback invalidation  -> BROKEN (stale after rollback)
  //  - byRow:    keyed by row identity alone (e.g. blob digest / object id,
  //              never re-checking bytes)       -> BROKEN (stale after a write)
  // The invariant for each cache: every hit equals verify(current bytes).
  //
  // Both revision-keyed caches are modelled by each row's newest entry. That loses no hit: data_version,
  // total_changes and the rollback epoch only grow until a reopen, which also clears the cache, so once a
  // connection has moved past a key it never asks for that key again.
  //
  // `inductiveSafety` (Apalache, --inductive-invariant) proves safety at every depth and for every value of the
  // counters: init satisfies it, every step keeps it, and it implies safety.
  pure val CONNS = Set(0, 1)
  pure val ROWS = Set("control", "image", "blob")
  pure val BYTES = Set(1, 2, 3)
  // A byte string that fails verification (noncanonical / corrupt): 3.
  pure def valid(b: int): bool = b != 3
  // Any pure function of the bytes stands for the verification result.
  pure def verify(b: int): int = if (valid(b)) 10 * b + 7 else -1
  // Nothing written, or nothing retained: neither a byte string nor a verification result.
  pure val NONE = 0
  pure val KEPT = Set(NONE).union(BYTES.filter(b => valid(b)).map(b => verify(b)))
  pure val SLOTS = tuples(CONNS, ROWS)
  pure val CACHES = Set("exact", "revFixed", "revNaive", "byRow")

  type Read = { live: bool, conn: int, row: str, bytes: int, refused: bool }

  var committed: str -> int
  var txOpen: int -> bool
  var txWrites: (int, str) -> int
  // data_version as observed per connection: bumped by OTHER connections' commits.
  var dataVersion: int -> int
  // total_changes per connection: bumped by own writes, never by rollback.
  var totalChanges: int -> int
  // rollback epoch per connection (the fix for revision keys).
  var rollbackEpoch: int -> int
  var poisoned: int -> bool
  var revoked: int -> bool
  var exact: int -> int
  // Per connection and row: the retained result and the revision it is keyed by.
  var revFixed: (int, str) -> int
  var fixedDv: (int, str) -> int
  var fixedTc: (int, str) -> int
  var fixedEpoch: (int, str) -> int
  var revNaive: (int, str) -> int
  var naiveDv: (int, str) -> int
  var naiveTc: (int, str) -> int
  var byRow: str -> int
  // The last read, and per cache whether it hit and what it answered.
  var last: Read
  var hit: str -> bool
  var result: str -> int

  pure val noRead: Read = { live: false, conn: 0, row: "control", bytes: 1, refused: false }

  def visible(c: int, r: str): int =
    if (txOpen.get(c) and txWrites.get((c, r)) != NONE) txWrites.get((c, r)) else committed.get(r)

  action init = all {
    committed' = ROWS.mapBy(_ => 1),
    txOpen' = CONNS.mapBy(_ => false),
    txWrites' = SLOTS.mapBy(_ => NONE),
    dataVersion' = CONNS.mapBy(_ => 0),
    totalChanges' = CONNS.mapBy(_ => 0),
    rollbackEpoch' = CONNS.mapBy(_ => 0),
    poisoned' = CONNS.mapBy(_ => false),
    revoked' = CONNS.mapBy(_ => false),
    exact' = BYTES.mapBy(_ => NONE),
    revFixed' = SLOTS.mapBy(_ => NONE), fixedDv' = SLOTS.mapBy(_ => 0),
    fixedTc' = SLOTS.mapBy(_ => 0), fixedEpoch' = SLOTS.mapBy(_ => 0),
    revNaive' = SLOTS.mapBy(_ => NONE), naiveDv' = SLOTS.mapBy(_ => 0), naiveTc' = SLOTS.mapBy(_ => 0),
    byRow' = ROWS.mapBy(_ => NONE),
    clearLast,
  }

  action clearLast = all {
    last' = noRead, hit' = CACHES.mapBy(_ => false), result' = CACHES.mapBy(_ => NONE),
  }

  action unchangedRevisionKeys = all {
    fixedDv' = fixedDv, fixedTc' = fixedTc, fixedEpoch' = fixedEpoch, naiveDv' = naiveDv, naiveTc' = naiveTc,
  }

  action unchangedCaches = all {
    exact' = exact, revFixed' = revFixed, revNaive' = revNaive, byRow' = byRow, unchangedRevisionKeys,
  }

  // Own write inside a transaction (BEGIN on first write).
  action write(c: int, r: str, b: int): bool = all {
    not(poisoned.get(c)), not(revoked.get(c)),
    txOpen' = txOpen.set(c, true),
    txWrites' = txWrites.set((c, r), b),
    totalChanges' = totalChanges.set(c, totalChanges.get(c) + 1),
    committed' = committed, dataVersion' = dataVersion, rollbackEpoch' = rollbackEpoch,
    poisoned' = poisoned, revoked' = revoked, clearLast,
    unchangedCaches,
  }

  // COMMIT publishes the overlay; every OTHER connection's data_version moves.
  action commit(c: int): bool = all {
    txOpen.get(c),
    committed' = ROWS.mapBy(r => visible(c, r)),
    txOpen' = txOpen.set(c, false),
    txWrites' = SLOTS.mapBy(((o, r)) => if (o == c) NONE else txWrites.get((o, r))),
    dataVersion' = CONNS.mapBy(o => if (o == c) dataVersion.get(o) else dataVersion.get(o) + 1),
    totalChanges' = totalChanges, rollbackEpoch' = rollbackEpoch,
    poisoned' = poisoned, revoked' = revoked, clearLast,
    unchangedCaches,
  }

  // ROLLBACK discards the overlay; total_changes does NOT go back.
  action rollback(c: int): bool = rollbackAt(c, rollbackEpoch.get(c) + 1)
  action rollbackAt(c: int, epoch: int): bool = all {
    txOpen.get(c),
    txOpen' = txOpen.set(c, false),
    txWrites' = SLOTS.mapBy(((o, r)) => if (o == c) NONE else txWrites.get((o, r))),
    rollbackEpoch' = rollbackEpoch.set(c, epoch),
    committed' = committed, dataVersion' = dataVersion, totalChanges' = totalChanges,
    poisoned' = poisoned, revoked' = revoked, clearLast,
    unchangedCaches,
  }

  // Close and reopen: a new connection, new per-connection caches, healthy owner.
  // The exact cache is process-global and deliberately survives reopen.
  action reopen(c: int): bool = all {
    txOpen' = txOpen.set(c, false),
    txWrites' = SLOTS.mapBy(((o, r)) => if (o == c) NONE else txWrites.get((o, r))),
    dataVersion' = dataVersion.set(c, 0),
    totalChanges' = totalChanges.set(c, 0),
    rollbackEpoch' = rollbackEpoch.set(c, 0),
    poisoned' = poisoned.set(c, false),
    revoked' = revoked.set(c, false),
    revFixed' = SLOTS.mapBy(((o, r)) => if (o == c) NONE else revFixed.get((o, r))),
    revNaive' = SLOTS.mapBy(((o, r)) => if (o == c) NONE else revNaive.get((o, r))),
    committed' = committed, exact' = exact, byRow' = byRow, unchangedRevisionKeys, clearLast,
  }

  action revoke(c: int): bool = all {
    revoked' = revoked.set(c, true),
    committed' = committed, txOpen' = txOpen, txWrites' = txWrites, dataVersion' = dataVersion,
    totalChanges' = totalChanges, rollbackEpoch' = rollbackEpoch, poisoned' = poisoned,
    clearLast, unchangedCaches,
  }

  // A read: state checks first (never cached), then each cache is consulted
  // for the bytes currently visible to this connection. Only successful
  // verifications are retained; a failed verification poisons the owner.
  action read(c: int, r: str): bool = {
    val b = visible(c, r)
    val at = (c, r)
    val refused = poisoned.get(c) or revoked.get(c)
    val v = verify(b)
    val exactHit = not(refused) and exact.get(b) != NONE
    val naiveCurrent = revNaive.get(at) != NONE and naiveDv.get(at) == dataVersion.get(c) and
      naiveTc.get(at) == totalChanges.get(c)
    val fixedCurrent = revFixed.get(at) != NONE and fixedDv.get(at) == dataVersion.get(c) and
      fixedTc.get(at) == totalChanges.get(c) and fixedEpoch.get(at) == rollbackEpoch.get(c)
    val revNaiveHit = not(refused) and naiveCurrent
    val revFixedHit = not(refused) and fixedCurrent
    val byRowHit = not(refused) and byRow.get(r) != NONE
    val keep = not(refused) and valid(b)
    val keepFixed = keep and not(revFixedHit)
    val keepNaive = keep and not(revNaiveHit)
    all {
      last' = { live: true, conn: c, row: r, bytes: b, refused: refused },
      hit' = Map("exact" -> exactHit, "revFixed" -> revFixedHit, "revNaive" -> revNaiveHit, "byRow" -> byRowHit),
      result' = Map("exact" -> (if (exactHit) exact.get(b) else v), "revFixed" -> (if (revFixedHit) revFixed.get(at) else v),
        "revNaive" -> (if (revNaiveHit) revNaive.get(at) else v), "byRow" -> (if (byRowHit) byRow.get(r) else v)),
      exact' = if (keep and not(exactHit)) exact.set(b, v) else exact,
      revFixed' = if (keepFixed) revFixed.set(at, v) else revFixed,
      fixedDv' = if (keepFixed) fixedDv.set(at, dataVersion.get(c)) else fixedDv,
      fixedTc' = if (keepFixed) fixedTc.set(at, totalChanges.get(c)) else fixedTc,
      fixedEpoch' = if (keepFixed) fixedEpoch.set(at, rollbackEpoch.get(c)) else fixedEpoch,
      revNaive' = if (keepNaive) revNaive.set(at, v) else revNaive,
      naiveDv' = if (keepNaive) naiveDv.set(at, dataVersion.get(c)) else naiveDv,
      naiveTc' = if (keepNaive) naiveTc.set(at, totalChanges.get(c)) else naiveTc,
      byRow' = if (keep and not(byRowHit)) byRow.set(r, v) else byRow,
      poisoned' = if (not(refused) and not(valid(b))) poisoned.set(c, true) else poisoned,
      committed' = committed, txOpen' = txOpen, txWrites' = txWrites, dataVersion' = dataVersion,
      totalChanges' = totalChanges, rollbackEpoch' = rollbackEpoch, revoked' = revoked,
    }
  }

  action step = {
    nondet c = CONNS.oneOf()
    nondet r = ROWS.oneOf()
    nondet b = BYTES.oneOf()
    any { write(c, r, b), commit(c), rollback(c), reopen(c), revoke(c), read(c, r) }
  }

  // Mutant: a rollback that leaves the epoch where it was. The fixed key is then the naive one.
  action stepNoEpochBump = {
    nondet c = CONNS.oneOf()
    nondet r = ROWS.oneOf()
    nondet b = BYTES.oneOf()
    any { write(c, r, b), commit(c), rollbackAt(c, rollbackEpoch.get(c)), reopen(c), revoke(c), read(c, r) }
  }

  // Every retained exact entry is the verification of exactly its key bytes.
  val exactCacheConsistent = BYTES.forall(b => exact.get(b) == NONE or (exact.get(b) == verify(b) and valid(b)))
  // A refused read (poisoned or revoked) never returns any cached result.
  val refusedNeverHits = last.refused.implies(CACHES.forall(k => not(hit.get(k))))
  def hitIsCurrent(cache: str): bool = (last.live and hit.get(cache)).implies(result.get(cache) == verify(last.bytes))
  // THE invariant: every exact-bytes hit equals the verification of the current bytes.
  val exactHitIsCurrent = hitIsCurrent("exact")
  val revFixedHitIsCurrent = hitIsCurrent("revFixed")
  val safety = exactCacheConsistent and refusedNeverHits and exactHitIsCurrent and revFixedHitIsCurrent

  // A retained revision-keyed entry never lies ahead of its connection, and at its own revision it is current.
  val fixedEntriesCurrent = SLOTS.forall(((c, r)) => revFixed.get((c, r)) == NONE or and {
    fixedDv.get((c, r)) <= dataVersion.get(c),
    fixedTc.get((c, r)) <= totalChanges.get(c),
    fixedEpoch.get((c, r)) <= rollbackEpoch.get(c),
    (fixedDv.get((c, r)) == dataVersion.get(c) and fixedTc.get((c, r)) == totalChanges.get(c) and
      fixedEpoch.get((c, r)) == rollbackEpoch.get(c)).implies(revFixed.get((c, r)) == verify(visible(c, r))),
  })
  val inductiveSafety = all {
    // Every state variable gets its domain first (Apalache starts the step check from any such state).
    committed.in(ROWS.setOfMaps(BYTES)),
    txOpen.in(CONNS.setOfMaps(Bool)),
    txWrites.in(SLOTS.setOfMaps(BYTES.union(Set(NONE)))),
    dataVersion.in(CONNS.setOfMaps(Int)),
    totalChanges.in(CONNS.setOfMaps(Int)),
    rollbackEpoch.in(CONNS.setOfMaps(Int)),
    poisoned.in(CONNS.setOfMaps(Bool)),
    revoked.in(CONNS.setOfMaps(Bool)),
    exact.in(BYTES.setOfMaps(KEPT)),
    revFixed.in(SLOTS.setOfMaps(KEPT)),
    fixedDv.in(SLOTS.setOfMaps(Int)),
    fixedTc.in(SLOTS.setOfMaps(Int)),
    fixedEpoch.in(SLOTS.setOfMaps(Int)),
    revNaive.in(SLOTS.setOfMaps(KEPT)),
    naiveDv.in(SLOTS.setOfMaps(Int)),
    naiveTc.in(SLOTS.setOfMaps(Int)),
    byRow.in(ROWS.setOfMaps(KEPT)),
    last.in(tuples(Bool, CONNS, ROWS, BYTES, Bool).map(((live, conn, row, bytes, refused)) =>
      { live: live, conn: conn, row: row, bytes: bytes, refused: refused })),
    hit.in(CACHES.setOfMaps(Bool)),
    result.in(CACHES.setOfMaps(KEPT.union(BYTES.map(b => verify(b))))),
    safety, fixedEntriesCurrent,
  }
  // Broken variants: these invariants are EXPECTED to be violated.
  val revNaiveHitIsCurrent = hitIsCurrent("revNaive")
  val byRowHitIsCurrent = hitIsCurrent("byRow")
  // Existential reachability targets for the sound cache.
  val reachedExactHit = last.live and hit.get("exact")
  val reachedHitAfterReopen = last.live and hit.get("exact") and totalChanges.get(last.conn) == 0 and committed.get(last.row) != 1

  // Same bytes across write -> commit -> other connection: a sound hit.
  run hitAcrossConnectionsTest = init.then(write(0, "control", 2)).then(commit(0))
    .then(read(0, "control")).then(read(1, "control"))
    .expect(safety and hit.get("exact") and result.get("exact") == verify(2))
  // Another connection's commit changes the bytes: miss, never the old result.
  run otherConnectionWriteTest = init.then(read(1, "blob")).then(write(0, "blob", 2)).then(commit(0))
    .then(read(1, "blob")).expect(safety and not(hit.get("exact")) and result.get("exact") == verify(2)
      and hit.get("byRow") and result.get("byRow") != verify(2))
  // Rollback: the exact cache stays current; the naive revision key serves the
  // rolled-back bytes (stale hit), the fixed revision key does not.
  run rollbackStaleWitnessTest = init.then(write(0, "control", 2)).then(read(0, "control"))
    .then(rollback(0)).then(read(0, "control"))
    .expect(safety and last.bytes == 1 and hit.get("revNaive") and result.get("revNaive") == verify(2)
      and not(revNaiveHitIsCurrent) and not(hit.get("revFixed")) and result.get("exact") == verify(1))
  // Poison: corrupt bytes are never retained; a poisoned owner never hits.
  run poisonTest = init.then(write(1, "image", 3)).then(commit(1)).then(read(0, "image"))
    .expect(safety and poisoned.get(0) and exact.get(3) == NONE)
    .then(read(0, "image")).expect(safety and last.refused and not(hit.get("exact")))
  // Revocation and reopen: refused while revoked; reopen re-reads current bytes.
  run revokeReopenTest = init.then(read(0, "control")).then(revoke(0)).then(read(0, "control"))
    .expect(safety and last.refused and not(hit.get("exact")))
    .then(write(1, "control", 2)).then(commit(1)).then(reopen(0)).then(read(0, "control"))
    .expect(safety and result.get("exact") == verify(2) and not(hit.get("exact")))
}
