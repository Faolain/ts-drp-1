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
  // Observations.
  var bad: bool
  var localImages: int
  var localChecks: int
  var changedUnderLock: bool

  action initWith(m: str): bool = all {
    mode' = m, ver' = 0, held' = false, holdVer' = 0, token' = -1, poisoned' = false, dead' = false, deathVer' = 0,
    deathToken' = -1, deathPoisoned' = false, posts' = 0, grant' = false, snap' = false, snapVer' = 0, snapTok' = -1,
    quiet' = false, pureInflight' = false, pureOk' = true, knowsDead' = false, bad' = false, localImages' = 0,
    localChecks' = 0, changedUnderLock' = false,
  }
  action init = initWith("fix")
  action initRemote = initWith("remote")
  action initIgnorePosts = initWith("ignorePosts")
  action initNoReleaseDrop = initWith("noReleaseDrop")
  action initPureBlind = initWith("pureBlind")
  action initSplitHold = initWith("splitHold")

  action keepFile = all {
    ver' = ver, held' = held, holdVer' = holdVer, token' = token, poisoned' = poisoned, dead' = dead,
    deathVer' = deathVer, deathToken' = deathToken, deathPoisoned' = deathPoisoned,
  }
  action keepJs = all {
    posts' = posts, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
    pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead,
  }
  action keepObs = all {
    bad' = bad, localImages' = localImages, localChecks' = localChecks, changedUnderLock' = changedUnderLock,
  }

  // A local answer is allowed (the fix's rule; the mutants weaken one condition each).
  def eligible: bool = mode != "remote" and grant and snap and not(knowsDead) and not(pureInflight) and quiet

  // The native image answer now (or at the death): ok with the file version under the lock, never when poisoned or
  // after the lock was released.
  def nativeImageOk(v: int): bool =
    if (dead) not(deathPoisoned) and deathVer == v
    else held and not(poisoned) and ver == v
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
    },
    poisoned' = poisoned, dead' = dead, deathVer' = deathVer, deathToken' = deathToken, deathPoisoned' = deathPoisoned,
    mode' = mode, pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
  }
  // A pure read (readiness, readPage, ...): its reply arrives later; it poisons only when it answers a failure.
  action jsPure = all {
    not(dead), not(pureInflight), posts < MAXP,
    nondet ok = Set(false, true).oneOf()
    all { poisoned' = (poisoned or not(ok)), pureOk' = ok },
    posts' = posts + 1, pureInflight' = true,
    ver' = ver, held' = held, holdVer' = holdVer, token' = token, dead' = dead, deathVer' = deathVer,
    deathToken' = deathToken, deathPoisoned' = deathPoisoned,
    mode' = mode, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
    knowsDead' = knowsDead, keepObs,
  }
  action jsPureReply = all {
    pureInflight, pureInflight' = false,
    quiet' = (quiet and (pureOk or mode == "pureBlind")),
    mode' = mode, keepFile, posts' = posts, grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok,
    pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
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
    pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
  }
  // readRetirementImage (same object): local from the snapshot, or posted (the reply re-arms the snapshot).
  action jsImage = all {
    if (eligible) all {
      bad' = (bad or not(nativeImageOk(snapVer))), localImages' = localImages + 1, localChecks' = localChecks,
      changedUnderLock' = changedUnderLock, keepFile, keepJs,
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
    },
    mode' = mode,
  }
  // The snapshot probe's checkCurrent: local success, or posted (a read: no worker state change).
  action jsCheck = all {
    snapTok >= 0,
    if (eligible) all {
      bad' = (bad or not(nativeCheckOk(snapTok))), localChecks' = localChecks + 1, localImages' = localImages,
      changedUnderLock' = changedUnderLock, keepFile, keepJs,
    } else all {
      not(dead), posts < MAXP, posts' = posts + 1, keepFile,
      grant' = grant, snap' = snap, snapVer' = snapVer, snapTok' = snapTok, quiet' = quiet,
      pureInflight' = pureInflight, pureOk' = pureOk, knowsDead' = knowsDead, keepObs,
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
  }

  // ---- Environment ----------------------------------------------------------------------------------------------

  // A writer (this process's own, after the hold, or a foreign connection) commits; never while the lock is held.
  action writer = all {
    not(held), ver' = ver + 1,
    changedUnderLock' = changedUnderLock,
    held' = held, holdVer' = holdVer, token' = token, poisoned' = poisoned, dead' = dead, deathVer' = deathVer,
    deathToken' = deathToken, deathPoisoned' = deathPoisoned,
    mode' = mode, keepJs, bad' = bad, localImages' = localImages, localChecks' = localChecks,
  }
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
  }
  action stutter = all { mode' = mode, keepFile, keepJs, keepObs }

  action step = any { jsAcquire, jsPure, jsPureReply, jsOther, jsImage, jsCheck, jsRelease, writer, die, learnDeath, stutter }

  val localExact = not(bad)
  val lockExcludes = held implies ver == holdVer
  val safety = localExact and lockExcludes

  val localImageWitness = localImages > 0
  val localCheckWitness = localChecks > 0
  val localAfterDeathWitness = localChecks > 0 and dead and not(knowsDead)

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
  run noReleaseDropStaleTest = initWith("noReleaseDrop").then(jsAcquire).then(jsRelease).then(writer).then(jsImage)
    .expect(not(localExact))
}
