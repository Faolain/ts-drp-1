// When the AHE bounded recovery-role read and its currency check may be answered by the AHE connection's exact
// revision instead of a whole native read (packages/storage-node/src/internal/create-scaffold.ts:
// acquireBoundedRecoveryRoleRead and the role reader's checkCurrency, packages/storage/src/internal/bounded-read.ts;
// every creator quote acquires the role read and checks its currency twice). Registered next to
// revision-proven-read-memo.qnt, which models the plain memo; this adds the held reader, its currency check and
// the borrowed carriers (R2, extended to the AHE role read and currency check: coordinator 2026-12-03).
//
// Two role reads (keys 0 and 1: distinct prepared inputs) over one AHE file. Each key's image (head, generations,
// closures, blobs) is an integer. The connection's revision (total_changes, data_version, schema_version) moves on
// every committed change by this or another connection; a reopen is a new connection whose revision starts over
// (G11: a revision proves nothing across connections). A held role read lends its blobs to the caller (borrowed
// carriers), which may overwrite one (tamper); the reader's own sweep hashes every borrowed carrier against its
// reference digest.
//
// Modes:
//   fix             - the implementation: an acquisition answers the image remembered for THIS key by this
//                     connection at this exact revision, else loads it; a currency check whose revision equals the
//                     acquisition's answers current after the borrowed-carrier sweep, without a whole read; any
//                     other revision runs the whole read and compares, and a whole read that finds the image
//                     unchanged moves the proven revision to its own. A reopen starts with no memo.
//   full            - the pre-fix rule: every acquisition loads, every check runs the whole read. Safe; violates
//                     readsBounded (the per-move cost that grows with retained generations).
//   staleCurrency   - broken: a check answers current without comparing revisions; violates checkSound after a
//                     commit.
//   keepOnReopen    - broken: the memo and the acquisition revision outlive their connection; after a reopen of a
//                     replaced file the restarted revision can equal the old one: violates checkSound and
//                     acquireSound.
//   revisionOnlyKey - broken: the memo is keyed by the revision alone; another key's remembered image answers this
//                     key's acquisition: violates acquireSound.
//   skipIntact      - broken: the revision path also skips the borrowed-carrier sweep; accepts an overwritten blob:
//                     violates checkSound.
//
// Invariants:
//   acquireSound - every acquisition lends the committed image of its own key;
//   checkSound   - a check that answers current saw the committed image equal to the acquisition's and every
//                  borrowed carrier intact;
//   readsBounded - whole native reads (loading acquisitions and whole-read checks) never exceed two plus three times
//                  the changes (one first load per key; each change costs at most one whole check of the held read
//                  and one reload per key).
module aheRoleRevisionCurrency {
  pure val MAX_CHANGES = 3
  pure val MAX_OPS = 8
  pure val VALUES = Set(0, 1, 2)
  pure val KEYS = Set(0, 1)

  var mode: str
  var images: int -> int    // committed image per key
  var revision: int
  var memo: int -> int      // remembered image per memo slot
  var memoAt: int -> int    // revision per memo slot (-1: nothing)
  var held: bool
  var heldKey: int
  var baseline: int         // the image the held read lent
  var acquiredAt: int       // the revision at its acquisition (-1: none)
  var intact: bool          // every borrowed carrier still holds the lent bytes
  var changes: int
  var ops: int
  var reads: int
  var acquiredOk: bool
  var sound: bool

  // The memo slot a key uses: its own, or one shared slot when keyed by the revision alone.
  pure def slot(m: str, k: int): int = if (m == "revisionOnlyKey") 0 else k

  action initWith(m: str): bool = all {
    mode' = m, images' = Map(0 -> 0, 1 -> 1), revision' = 0, memo' = Map(0 -> 0, 1 -> 0),
    memoAt' = Map(0 -> -1, 1 -> -1), held' = false, heldKey' = 0, baseline' = 0, acquiredAt' = -1, intact' = true,
    changes' = 0, ops' = 0, reads' = 0, acquiredOk' = true, sound' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initStaleCurrency = initWith("staleCurrency")
  action initKeepOnReopen = initWith("keepOnReopen")
  action initRevisionOnlyKey = initWith("revisionOnlyKey")
  action initSkipIntact = initWith("skipIntact")

  action commitTo(k: int, v: int): bool = all {
    changes < MAX_CHANGES,
    images' = images.set(k, v), revision' = revision + 1, changes' = changes + 1,
    mode' = mode, memo' = memo, memoAt' = memoAt, held' = held, heldKey' = heldKey, baseline' = baseline,
    acquiredAt' = acquiredAt, intact' = intact, ops' = ops, reads' = reads, acquiredOk' = acquiredOk, sound' = sound,
  }
  action commit = { nondet k = KEYS.oneOf() nondet v = VALUES.oneOf() commitTo(k, v) }

  action reopenTo(k: int, v: int): bool = all {
    changes < MAX_CHANGES,
    images' = images.set(k, v), revision' = 0, changes' = changes + 1,
    memoAt' = if (mode == "keepOnReopen") memoAt else Map(0 -> -1, 1 -> -1),
    acquiredAt' = if (mode == "keepOnReopen") acquiredAt else -1,
    mode' = mode, memo' = memo, held' = held, heldKey' = heldKey, baseline' = baseline, intact' = intact, ops' = ops,
    reads' = reads, acquiredOk' = acquiredOk, sound' = sound,
  }
  action reopen = { nondet k = KEYS.oneOf() nondet v = VALUES.oneOf() reopenTo(k, v) }

  action acquireKey(k: int): bool = all {
    ops < MAX_OPS, not(held),
    val s = slot(mode, k)
    val hit = (mode != "full") and (memoAt.get(s) == revision)
    val value = if (hit) memo.get(s) else images.get(k)
    all {
      held' = true, heldKey' = k, baseline' = value, acquiredAt' = revision, intact' = true,
      memo' = if (mode == "full") memo else memo.set(s, value),
      memoAt' = if (mode == "full") memoAt else memoAt.set(s, revision),
      reads' = if (hit) reads else reads + 1, ops' = ops + 1,
      acquiredOk' = (acquiredOk and (value == images.get(k))),
      mode' = mode, images' = images, revision' = revision, changes' = changes, sound' = sound,
    },
  }
  action acquire = { nondet k = KEYS.oneOf() acquireKey(k) }

  action tamper = all {
    held,
    intact' = false,
    mode' = mode, images' = images, revision' = revision, memo' = memo, memoAt' = memoAt, held' = held,
    heldKey' = heldKey, baseline' = baseline, acquiredAt' = acquiredAt, changes' = changes, ops' = ops, reads' = reads,
    acquiredOk' = acquiredOk, sound' = sound,
  }

  // One currency check of the held read; a refused check releases it (the quote re-acquires).
  action check = all {
    ops < MAX_OPS, held,
    val byRevision = (mode == "staleCurrency") or ((mode != "full") and (acquiredAt == revision))
    val current = if (byRevision) ((mode == "skipIntact") or intact)
      else ((images.get(heldKey) == baseline) and intact)
    all {
      sound' = (sound and (not(current) or ((images.get(heldKey) == baseline) and intact))),
      reads' = if (byRevision) reads else reads + 1,
      held' = current, ops' = ops + 1,
      // A whole read that finds the image unchanged proves it at this revision, in the same read transaction.
      acquiredAt' = if (not(byRevision) and current) revision else acquiredAt,
      mode' = mode, images' = images, revision' = revision, memo' = memo, memoAt' = memoAt, heldKey' = heldKey,
      baseline' = baseline, intact' = intact, changes' = changes, acquiredOk' = acquiredOk,
    },
  }

  action release = all {
    held,
    held' = false,
    mode' = mode, images' = images, revision' = revision, memo' = memo, memoAt' = memoAt, heldKey' = heldKey,
    baseline' = baseline, acquiredAt' = acquiredAt, intact' = intact, changes' = changes, ops' = ops, reads' = reads,
    acquiredOk' = acquiredOk, sound' = sound,
  }

  action stutter = all {
    mode' = mode, images' = images, revision' = revision, memo' = memo, memoAt' = memoAt, held' = held,
    heldKey' = heldKey, baseline' = baseline, acquiredAt' = acquiredAt, intact' = intact, changes' = changes,
    ops' = ops, reads' = reads, acquiredOk' = acquiredOk, sound' = sound,
  }

  action step = any { commit, reopen, acquire, tamper, check, release, stutter }

  val acquireSound = acquiredOk
  val checkSound = sound
  val readsBounded = reads <= 2 + 3 * changes
  val safety = acquireSound and checkSound

  run fixQuotesWithoutReadingTest = init.then(acquireKey(0)).then(check).then(check).then(release)
    .then(acquireKey(0)).then(check)
    .expect((reads == 1) and safety and readsBounded and held)
  run fixRefusesAfterCommitTest = init.then(acquireKey(0)).then(commitTo(0, 2)).then(check)
    .expect(not(held) and (reads == 2) and safety)
  run fixRefusesTamperTest = init.then(acquireKey(0)).then(tamper).then(check)
    .expect(not(held) and safety)
  run fixReloadsAfterReopenTest = init.then(acquireKey(0)).then(release).then(reopenTo(0, 2)).then(acquireKey(0))
    .then(check)
    .expect((baseline == 2) and held and safety)
  run fixKeysApartTest = init.then(acquireKey(0)).then(release).then(acquireKey(1))
    .expect((baseline == 1) and (reads == 2) and safety)
  run fullReadsEveryTimeTest = initFull.then(acquireKey(0)).then(check).then(check).then(check)
    .expect((reads == 4) and not(readsBounded) and safety)
  run staleCurrencyAcceptsStaleTest = initStaleCurrency.then(acquireKey(0)).then(commitTo(0, 2)).then(check)
    .expect(held and not(checkSound))
  run keepOnReopenAcceptsStaleTest = initKeepOnReopen.then(acquireKey(0)).then(reopenTo(0, 2)).then(check)
    .expect(held and not(checkSound))
  run revisionOnlyKeyAnswersOtherKeyTest = initRevisionOnlyKey.then(acquireKey(0)).then(release).then(acquireKey(1))
    .expect((baseline == 0) and not(acquireSound))
  run skipIntactAcceptsTamperTest = initSkipIntact.then(acquireKey(0)).then(tamper).then(check)
    .expect(held and not(checkSound))
}
