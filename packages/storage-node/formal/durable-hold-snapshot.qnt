// Durability E, minimum trips (decision row 204): reads under a granted hold answered from the hold's snapshot.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 9.
//
// A journal read reservation (a hold: BEGIN IMMEDIATE on the worker's private connection, held across awaits, then
// ROLLBACK) excludes every writer of the file: SQLite's writer lock excludes foreign connections, and the worker's
// writer FIFO parks this process's own writers until the ROLLBACK. So while a hold stands the file does not change,
// and any read placed anywhere inside the hold answers the same. Route A (row 201, durable-hold-mirror.qnt) already
// answers the hold's own check() on the JS thread from a grant. Row 204 adds:
//   (1) the worker reads the retirement image inside the same worker turn that acquired the hold (after BEGIN
//       IMMEDIATE, before the acquisition reply) and ships it, with its captured probe, in that reply;
//   (2) the JS thread answers readRetirementImage (same object) and the probe's checkCurrent locally, success only,
//       while the hold's grant stands and the store is "quiet": no call posted on the store since the snapshot other
//       than pure reads (readiness, readPage, the signed-anchor, anchor-preimage and closed-membership reads), no pure
//       read in flight, and none answered anything but ok (a pure read changes no image or lease state and poisons
//       the store only when it answers a failure);
//   (3) everything else is posted, so every failure keeps its exact native answer.
// A posted readRetirementImage under the grant re-arms the snapshot from its reply.
// Row 208 adds (4): a pure read posted while the snapshot answers (grant, snapshot, quiet) whose reply is ok is kept
// in the snapshot's memo; the same read (same member, same arguments) is answered from the memo while the snapshot
// still answers. The file is frozen and the store quiet, so the native read now answers what it answered then. A
// re-armed snapshot starts an empty memo; a read posted before the snapshot (outside the held transaction) is never
// kept.
//
// The worker here runs each posted call when it is posted (its effects are in the worker state at once); replies
// to pure reads arrive later. A local answer is exact when it equals what the same call posted now would answer:
// the worker state at this moment, or, after the worker's death the JS thread has not yet learned of, the state at
// the death (nothing is posted after a death, so the call is placed before it, as in route A).
//
// Modes:
//   fix          - (1)-(3). Holds.
//   remote       - the head before row 204: every image read and probe check is posted. Holds.
//   ignorePosts  - a non-pure call posted under the hold does not end the snapshot [localExact: stale game-thread
//                  read: the call changed the held image token or poisoned the store].
//   noReleaseDrop - the JS thread keeps answering after it posted the hold's release; a writer then commits
//                  [localExact: stale game-thread read].
//   pureBlind    - a pure read that answered a failure (it poisoned the store) does not end the snapshot [localExact].
//   splitHold    - the shipped image is read outside the held transaction (before the BEGIN IMMEDIATE), so a writer
//                  can commit between the read and the lock [localExact: a batch that splits a transaction].
//   memoPreGrant - (row 208) a pure read posted before the snapshot (its answer may predate the lock: a writer can
//                  commit between it and the acquisition) is kept in the memo [localExact: stale game-thread read].
//
// Row 252 (revision seed): the worker brackets each pure read with the store connection's revision (SQLite
// data_version, total_changes and schema_version, read before the read and after it settles; attached only when the
// two are equal, so no connection committed while it read), and reads the same revision in a granted acquisition's
// own turn, under the lock. A pure read answered ok BEFORE the acquisition whose revision equals the acquisition's
// read exactly the state the hold froze (data_version moves on every other connection's commit, total_changes on every
// own change), so the host seeds the new snapshot's memo with it. Here the revision is the file version ver; own-
// connection commits are counted apart (ownVer) for the mutant.
//   seedNoRevision - a pre-acquisition read seeds the memo without the revision comparison [localExact].
//   ownBlind       - the revision misses own-connection commits (data_version alone: it moves only on OTHER
//                    connections' commits), so an own write between the read and the lock goes unseen [localExact].
//
// Invariants:
//   localExact  - every local answer equals the native answer at a valid placement.
//   lockExcludes - (control) the file never changes while the worker holds the lock.
module durableHoldSnapshot {
  pure val MAXP = 6        // posted calls (bound)

  var mode: str
  // The worker and the file.
  var ver: int             // committed version of the journal file (every write bumps it)
  var held: bool           // the worker's private connection holds the writer lock (a hold)
  var holdVer: int         // ver when the lock was taken
  var token: int           // the worker's held retirement image token (-1: none)
  var poisoned: bool
  var dead: bool
  var deathVer: int
  var deathToken: int
  var deathPoisoned: bool
  // The JS thread.
  var posts: int
  var grant: bool          // route A: the hold's grant stands
  var snap: bool           // a shipped image snapshot is held
  var snapVer: int
  var snapTok: int
  var quiet: bool          // no non-pure call posted since the snapshot, and no pure read answered a failure
  var pureInflight: bool
  var pureOk: bool
  var knowsDead: bool
  // Row 208: the snapshot's generation (each snapshot taken or re-armed), its pure-read memo (an ok answer at memoVer),
  // and the in-flight pure read's posting version and generation (-1: posted while the snapshot did not answer).
  var gen: int
  var memo: bool
  var memoVer: int
  var pureVer: int
  var pureGen: int
  // Row 252: own-connection commits (ownVer), the in-flight read's revision, and the last ok pure read received
  // (seen: its answer reflects seenVer, its revision seenRev).
  var ownVer: int
  var pureRev: int
  var seen: bool
  var seenVer: int
  var seenRev: int
  // Observations.
  var bad: bool
  var localImages: int
  var localChecks: int
  var localReads: int
  var changedUnderLock: bool

  action initWith(m: str): bool = all {
    mode' = m, ver' = 0, held' = false, holdVer' = 0, token' = -1, poisoned' = false, dead' = false, deathVer' = 0,
    deathToken' = -1, deathPoisoned' = false, posts' = 0, grant' = false, snap' = false, snapVer' = 0, snapTok' = -1,
    quiet' = false, pureInflight' = false, pureOk' = true, knowsDead' = false, bad' = false, localImages' = 0,
    localChecks' = 0, changedUnderLock' = false, gen' = 0, memo' = false, memoVer' = 0, pureVer' = 0, pureGen' = -1,
    localReads' = 0, ownVer' = 0, pureRev' = 0, seen' = false, seenVer' = 0, seenRev' = 0,
  }
  action init = initWith("fix")
  action initRemote = initWith("remote")
  action initIgnorePosts = initWith("ignorePosts")
  action initNoReleaseDrop = initWith("noReleaseDrop")
  action initPureBlind = initWith("pureBlind")
  action initSplitHold = initWith("splitHold")
  action initMemoPreGrant = initWith("memoPreGrant")
  action initSeedNoRevision = initWith("seedNoRevision")
  action initOwnBlind = initWith("ownBlind")

  action keepFile = all {
    ver' = ver, held' = held, holdVer' = holdVer, token' = token, poisoned' = poisoned, dead' = dead,
    deathVer' = deathVer, deathToken' = deathToken, deathPoisoned' = deathPoisoned,
  }
  action keepJs = all {
    posts' = posts, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
    pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, keepMemo, gen' = gen,
  }
  action keepMemo = all { memo' = memo, memoVer' = memoVer, pureVer' = pureVer, pureGen' = pureGen, keepSeed }
  action keepSeed = all { ownVer' = ownVer, pureRev' = pureRev, seen' = seen, seenVer' = seenVer, seenRev' = seenRev }
  // Row 252: the revision the worker reads at file version v with o own-connection commits (ownBlind: data_version
  // alone, blind to own commits).
  def revisionAt(v: int, o: int): int = if (mode == "ownBlind") v - o else v
  action keepObs = all {
    bad' = bad, localImages' = localImages, localChecks' = localChecks, localReads' = localReads,
    changedUnderLock' = changedUnderLock,
  }

  // A local answer is allowed (the fix's rule; the mutants weaken one condition each).
  def eligible: bool = mode != "remote" and grant and snap and not(knowsDead) and not(pureInflight) and quiet

  // The native image answer now (or at the death): ok with the file version under the lock, never when poisoned or
  // after the lock was released.
  def nativeImageOk(v: int): bool =
    if (dead) not(deathPoisoned) and deathVer == v
    else held and not(poisoned) and ver == v
  // A pure read's native answer now (or at the death): ok over the file version v unless the store is poisoned.
  def nativePureOk(v: int): bool =
    if (dead) not(deathPoisoned) and deathVer == v
    else not(poisoned) and ver == v
  def nativeCheckOk(t: int): bool =
    if (dead) not(deathPoisoned) and deathToken == t
    else held and not(poisoned) and token == t

  // ---- JS thread (each call is run by the worker when posted) ----------------------------------------------------

  // Acquire: BEGIN IMMEDIATE (waits for no writer here), the first check, and (fix) the image read in the same turn.
  action jsAcquire = all {
    not(held), not(grant), not(dead), posts < MAXP,
    // splitHold: a writer may commit between the image read and the lock.
    nondet raced = Set(false, true).oneOf()
    val lead = mode == "splitHold" and raced
    all {
      ver' = if (lead) ver + 1 else ver,
      held' = true, holdVer' = if (lead) ver + 1 else ver,
      token' = posts + 1,
      posts' = posts + 1, grant' = true,
      // The image read in the acquisition's turn fails on a poisoned store: no snapshot then.
      snap' = (mode != "remote" and not(poisoned)), snapVer' = ver, snapTok' = posts + 1, quiet' = true,
      // Row 252: the new snapshot's memo is seeded with the last ok read received before the acquisition whose
      // revision equals the revision read under the lock (seedNoRevision: whatever it is).
      val seeds = mode != "remote" and not(poisoned) and seen and
        (mode == "seedNoRevision" or seenRev == revisionAt(if (lead) ver + 1 else ver, ownVer))
      all { memo' = seeds, memoVer' = if (seeds) seenVer else memoVer },
    },
    poisoned' = poisoned, dead' = dead, deathVer' = deathVer, deathToken' = deathToken, deathPoisoned' = deathPoisoned,
    mode' = mode, pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
    gen' = gen + 1, pureVer' = pureVer, pureGen' = pureGen, keepSeed,
  }
  // A pure read (readiness, readPage, ...): its reply arrives later; it poisons only when it answers a failure.
  action jsPureWith(ok: bool): bool = all {
    not(dead), not(pureInflight), posts < MAXP,
    poisoned' = (poisoned or not(ok)), pureOk' = ok,
    posts' = posts + 1, pureInflight' = true,
    ver' = ver, held' = held, holdVer' = holdVer, token' = token, dead' = dead, deathVer' = deathVer,
    deathToken' = deathToken, deathPoisoned' = deathPoisoned,
    mode' = mode, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
    knowsDead' = knowsDead, keepObs,
    // Row 208: the read's posting version, and its snapshot generation when the snapshot answered at the post.
    pureVer' = ver, pureGen' = if (grant and snap and quiet and not(knowsDead)) gen else -1,
    gen' = gen, memo' = memo, memoVer' = memoVer,
    // Row 252: the read's bracketed revision (the model runs the read at its post, so no commit falls inside it).
    pureRev' = revisionAt(ver, ownVer), ownVer' = ownVer, seen' = seen, seenVer' = seenVer, seenRev' = seenRev,
  }
  action jsPure = {
    nondet ok = Set(false, true).oneOf()
    jsPureWith(ok)
  }
  action jsPureReply = all {
    pureInflight, pureInflight' = false,
    quiet' = (quiet and (pureOk or mode == "pureBlind")),
    mode' = mode, keepFile, posts' = posts, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok,
    pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
    // Row 208: an ok reply of a read posted under this snapshot (memoPreGrant: of any read) enters the memo while the
    // snapshot still answers.
    val record = pureOk and grant and snap and quiet and not(knowsDead) and (pureGen == gen or mode == "memoPreGrant")
    all { memo' = (memo or record), memoVer' = if (record) pureVer else memoVer },
    gen' = gen, pureVer' = pureVer, pureGen' = pureGen,
    // Row 252: an ok reply is the host's latest seed candidate (its answer at pureVer, its revision pureRev).
    seen' = (if (pureOk) true else seen), seenVer' = if (pureOk) pureVer else seenVer,
    seenRev' = if (pureOk) pureRev else seenRev, ownVer' = ownVer, pureRev' = pureRev,
  }
  // Row 208: the same pure read again, answered from the memo while the snapshot answers.
  action jsPureLocal = all {
    eligible, memo,
    bad' = (bad or not(nativePureOk(memoVer))), localReads' = localReads + 1, localImages' = localImages,
    localChecks' = localChecks, changedUnderLock' = changedUnderLock, keepFile, keepJs, mode' = mode,
  }
  // Any other call on the store (an image of another object, a control read, a write attempt): it may change the
  // held image token and may poison.
  action jsOther = all {
    not(dead), posts < MAXP,
    nondet retoken = Set(false, true).oneOf()
    nondet ok = Set(false, true).oneOf()
    all { token' = if (retoken) posts + 1 else token, poisoned' = (poisoned or not(ok)) },
    posts' = posts + 1, quiet' = (mode == "ignorePosts" and quiet),
    ver' = ver, held' = held, holdVer' = holdVer, dead' = dead, deathVer' = deathVer, deathToken' = deathToken,
    deathPoisoned' = deathPoisoned,
    mode' = mode, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, pureInflight' = pureInflight,
    pureOk' = pureOk, knowsDead' = knowsDead, keepObs, keepMemo, gen' = gen,
  }
  // readRetirementImage (same object): local from the snapshot, or posted (the reply re-arms the snapshot).
  action jsImage = all {
    if (eligible) all {
      bad' = (bad or not(nativeImageOk(snapVer))), localImages' = localImages + 1, localChecks' = localChecks,
      localReads' = localReads, changedUnderLock' = changedUnderLock, keepFile, keepJs,
    } else all {
      not(dead), posts < MAXP, posts' = posts + 1,
      // The worker reuses its basis (same token) or reads afresh under the lock.
      val tok = if (token >= 0) token else posts + 1
      all {
        token' = if (held) tok else token,
        snap' = (held and grant and mode != "remote" and not(poisoned) and not(pureInflight)),
        snapVer' = ver, snapTok' = tok, quiet' = true,
      },
      ver' = ver, held' = held, holdVer' = holdVer, poisoned' = poisoned, dead' = dead, deathVer' = deathVer,
      deathToken' = deathToken, deathPoisoned' = deathPoisoned,
      grant' = grant, pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
      // A re-armed snapshot starts an empty memo.
      gen' = gen + 1, memo' = false, memoVer' = memoVer, pureVer' = pureVer, pureGen' = pureGen, keepSeed,
    },
    mode' = mode,
  }
  // The snapshot probe's checkCurrent: local success, or posted (a read: no worker state change).
  action jsCheck = all {
    snapTok >= 0,
    if (eligible) all {
      bad' = (bad or not(nativeCheckOk(snapTok))), localChecks' = localChecks + 1, localImages' = localImages,
      localReads' = localReads, changedUnderLock' = changedUnderLock, keepFile, keepJs,
    } else all {
      not(dead), posts < MAXP, posts' = posts + 1, keepFile,
      grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
      pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, keepObs, keepMemo, gen' = gen,
    },
    mode' = mode,
  }
  // The hold's release: the worker's ROLLBACK; route A drops the grant synchronously (noReleaseDrop does not).
  action jsRelease = all {
    held, grant, not(dead), posts < MAXP, posts' = posts + 1,
    held' = false, grant' = (mode == "noReleaseDrop"), snap' = (mode == "noReleaseDrop" and snap), token' = -1,
    ver' = ver, holdVer' = holdVer, poisoned' = poisoned, dead' = dead, deathVer' = deathVer, deathToken' = deathToken,
    deathPoisoned' = deathPoisoned,
    mode' = mode, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet, pureInflight' = pureInflight,
    pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
    memo' = (mode == "noReleaseDrop" and memo), memoVer' = memoVer, pureVer' = pureVer, pureGen' = pureGen, gen' = gen,
    keepSeed,
  }

  // ---- Environment ----------------------------------------------------------------------------------------------

  // A writer (this process's own, after the hold, or a foreign connection) commits; never while the lock is held.
  // Row 252: own (the store's own connection: moves total_changes) or foreign (moves data_version).
  action writerWith(own: bool): bool = all {
    not(held), ver' = ver + 1,
    changedUnderLock' = changedUnderLock,
    held' = held, holdVer' = holdVer, token' = token, poisoned' = poisoned, dead' = dead, deathVer' = deathVer,
    deathToken' = deathToken, deathPoisoned' = deathPoisoned,
    mode' = mode, bad' = bad, localImages' = localImages, localChecks' = localChecks, localReads' = localReads,
    posts' = posts, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
    pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, gen' = gen,
    memo' = memo, memoVer' = memoVer, pureVer' = pureVer, pureGen' = pureGen,
    ownVer' = if (own) ownVer + 1 else ownVer, pureRev' = pureRev, seen' = seen, seenVer' = seenVer, seenRev' = seenRev,
  }
  // The fix explores both kinds. Every other mode draws nothing here, so the pre-252 mutants keep their seeded walks
  // (a new draw shifted them and their pr-tier counterexamples went stale, 2026-12-05); ownBlind's environment
  // commits on the store's own connection only (the commits it is blind to), seedNoRevision's on a foreign one.
  action writer = if (mode == "fix") {
    nondet own = Set(false, true).oneOf()
    writerWith(own)
  } else writerWith(mode == "ownBlind")
  // The worker dies: SQLite releases the lock with the thread; nothing is posted after it.
  action die = all {
    not(dead), dead' = true, held' = false, deathVer' = ver, deathToken' = token, deathPoisoned' = poisoned,
    ver' = ver, holdVer' = holdVer, token' = token, poisoned' = poisoned,
    mode' = mode, keepJs, keepObs,
  }
  action learnDeath = all {
    dead, not(knowsDead), knowsDead' = true, grant' = false, snap' = false,
    mode' = mode, keepFile, posts' = posts, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
    pureInflight' = pureInflight, pureOk' = pureOk, keepObs,
    memo' = false, memoVer' = memoVer, pureVer' = pureVer, pureGen' = pureGen, gen' = gen, keepSeed,
  }
  action stutter = all { mode' = mode, keepFile, keepJs, keepObs }

  action step = any {
    jsAcquire, jsPure, jsPureReply, jsPureLocal, jsOther, jsImage, jsCheck, jsRelease, writer, die, learnDeath, stutter
  }

  val localExact = not(bad)
  val lockExcludes = held implies ver == holdVer
  val safety = localExact and lockExcludes

  val localImageWitness = localImages > 0
  val localCheckWitness = localChecks > 0
  val localAfterDeathWitness = localChecks > 0 and dead and not(knowsDead)
  val localReadWitness = localReads > 0

  run acquireThenLocalTest = initWith("fix").then(jsAcquire).then(jsImage).then(jsCheck).then(jsCheck)
    .expect(localImages == 1 and localChecks == 2 and posts == 1 and safety)
  run pureOkKeepsSnapshotTest = initWith("fix").then(jsAcquire).then(jsPure).then(jsPureReply).then(jsCheck)
    .expect(safety and (pureOk implies localChecks == 1) and (not(pureOk) implies localChecks == 0))
  run otherEndsSnapshotTest = initWith("fix").then(jsAcquire).then(jsOther).then(jsCheck)
    .expect(localChecks == 0 and posts == 3 and safety)
  run releaseThenWriterTest = initWith("fix").then(jsAcquire).then(jsRelease).then(writer)
    .expect(not(grant) and not(snap) and safety)
  run remotePostsAllTest = initWith("remote").then(jsAcquire).then(jsImage).then(jsCheck)
    .expect(localImages == 0 and localChecks == 0 and posts == 3 and safety)
  run memoHitTest = initWith("fix").then(jsAcquire).then(jsPureWith(true)).then(jsPureReply).then(jsPureLocal)
    .expect(localReads == 1 and posts == 2 and safety)
  run preGrantNotKeptTest = initWith("fix").then(jsPureWith(true)).then(writer).then(jsAcquire).then(jsPureReply)
    .expect(not(memo) and safety)
  run memoPreGrantStaleTest = initWith("memoPreGrant").then(jsPureWith(true)).then(writer).then(jsAcquire)
    .then(jsPureReply).then(jsPureLocal).expect(not(localExact))
  // Row 252.
  run seedHitTest = initWith("fix").then(jsPureWith(true)).then(jsPureReply).then(jsAcquire).then(jsPureLocal)
    .expect(localReads == 1 and posts == 2 and safety)
  run seedAfterWriterNotKeptTest = initWith("fix").then(jsPureWith(true)).then(jsPureReply).then(writerWith(true))
    .then(jsAcquire).expect(not(memo) and safety)
  run seedNoRevisionStaleTest = initWith("seedNoRevision").then(jsPureWith(true)).then(jsPureReply)
    .then(writerWith(false)).then(jsAcquire).then(jsPureLocal).expect(not(localExact))
  run ownBlindStaleTest = initWith("ownBlind").then(jsPureWith(true)).then(jsPureReply).then(writerWith(true))
    .then(jsAcquire).then(jsPureLocal).expect(not(localExact))
  run ownBlindForeignSeenTest = initWith("ownBlind").then(jsPureWith(true)).then(jsPureReply).then(writerWith(false))
    .then(jsAcquire).expect(not(memo) and safety)
  run noReleaseDropStaleTest = initWith("noReleaseDrop").then(jsAcquire).then(jsRelease).then(writer).then(jsImage)
    .expect(not(localExact))
}
