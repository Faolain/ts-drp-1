// Native read reservation: when an owner may reuse its idle private connection
// (packages/storage-node/src/internal/native-read-reservation.ts, SqliteNativeReadReservationOwner).
//
// A reservation is a no-change BEGIN IMMEDIATE on a private connection: SQLite's writer exclusion
// over the file that connection opened. It is worth something only while that file is the one the
// owner's path names (the file every other writer of the store opens). Files are integers; the path
// names one file, or 0 when the store is lost. A replacement makes the path name a fresh file; a
// loss makes it name none.
//
// Modes:
//   fix        - the implementation: a cleanly released connection is kept idle; the next acquisition
//                reuses it only while the path still names the file it opened (device and inode),
//                else closes it and opens fresh, which refuses a lost store; close() closes it.
//   fresh      - the pre-fix rule (and the rule every owner that does not opt in keeps): every
//                acquisition opens (and every release closes) a connection. Safe, but one open per
//                acquisition: violates opensBounded (the per-move cost).
//   noIdentity - broken control: reuses the idle connection without the identity check. After a
//                replacement it holds exclusion on the old file (violates exclusionOnNamedFile); after
//                a loss it "reserves" a store that no longer exists instead of refusing.
//   swallowAtClose - broken control: the fix's reuse, but the owner's close drops a native close
//                failure of the idle connection (violates noLostCloseFailure).
//
// Close failures (owner decision 2026-12-03, decision row 121): an owner that keeps its connection idle
// closes nothing at a release, so a native close failure can no longer be a release's rejection. It must
// still surface: the idle connection is closed by the owner's close (or by the acquisition that finds the
// path names another file), and that close's failure is that operation's rejection. The pre-fix rule
// closes at every release and surfaces the failure there; a release or a held reservation joined by the
// owner's close surfaces it the same way, so only the owner's close of the idle connection is at stake.
//
// Invariants:
//   exclusionOnNamedFile - a held reservation excludes writers on exactly the file the path named
//                          when it was acquired (a lost store is refused, never reserved);
//   noIdleAfterClose     - no connection outlives the owner's close;
//   opensBounded         - fresh opens never exceed one plus the path changes (cost: reuse);
//   noLostCloseFailure   - every native close failure surfaces as the rejection of the operation that
//                          closed the connection (none is dropped).
module nativeReadReservationReuse {
  pure val MAX_FILES = 3      // replacements are bounded so the state space is finite
  pure val MAX_ACQUIRES = 6

  var mode: str
  var path: int       // the file the path names now (0: lost)
  var nextFile: int   // the next fresh file id
  var changes: int    // replacements and losses so far
  var idle: int       // the file the idle connection opened (0: none)
  var held: int       // the file the held reservation excludes on (0: none held)
  var heldPath: int   // the file the path named when the held reservation was acquired
  var opens: int      // fresh opens
  var acquires: int   // acquisition attempts
  var closed: bool
  var lostFailures: int  // native close failures no operation surfaced

  action initWith(m: str): bool = all {
    mode' = m, path' = 1, nextFile' = 2, changes' = 0, idle' = 0, held' = 0, heldPath' = 0, opens' = 0,
    acquires' = 0, closed' = false, lostFailures' = 0,
  }
  action init = initWith("fix")
  action initFresh = initWith("fresh")
  action initNoIdentity = initWith("noIdentity")
  action initSwallowAtClose = initWith("swallowAtClose")
  // The fix's reuse rule; the swallow control differs only at the owner's close.
  pure def keepsIdentity(m: str): bool = m == "fix" or m == "swallowAtClose"

  // One acquisition. A fresh open of a lost store (path 0) fails: nothing is held.
  action acquire = all {
    not(closed), held == 0, acquires < MAX_ACQUIRES,
    val reuse = idle != 0 and (mode == "noIdentity" or (keepsIdentity(mode) and idle == path))
    val target = if (reuse) idle else path
    all {
      held' = target, heldPath' = path,
      opens' = if (reuse or path == 0) opens else opens + 1,
      idle' = 0,
      acquires' = acquires + 1,
      mode' = mode, path' = path, nextFile' = nextFile, changes' = changes, closed' = closed,
      lostFailures' = lostFailures,
    },
  }

  // A clean release: the fix (and the broken control) keep the connection idle; the pre-fix rule closes it.
  action release = all {
    held != 0,
    idle' = if (mode == "fresh" or closed or idle != 0) idle else held,
    held' = 0, heldPath' = 0,
    mode' = mode, path' = path, nextFile' = nextFile, changes' = changes, opens' = opens, acquires' = acquires,
    closed' = closed, lostFailures' = lostFailures,
  }

  // The path names a fresh file (the old one survives elsewhere).
  action replace = all {
    nextFile <= MAX_FILES,
    path' = nextFile, nextFile' = nextFile + 1, changes' = changes + 1,
    mode' = mode, idle' = idle, held' = held, heldPath' = heldPath, opens' = opens, acquires' = acquires,
    closed' = closed, lostFailures' = lostFailures,
  }

  // The store is lost: the path names no file.
  action lose = all {
    path != 0, changes < MAX_FILES,
    path' = 0, changes' = changes + 1,
    mode' = mode, nextFile' = nextFile, idle' = idle, held' = held, heldPath' = heldPath, opens' = opens,
    acquires' = acquires, closed' = closed, lostFailures' = lostFailures,
  }

  // close(): revoke, close the idle connection (the fix), then release any held reservation. A native
  // close of the idle connection may fail; the fix rejects close() with it, the swallow control drops it.
  action closeWith(fails: bool): bool = all {
    not(closed),
    closed' = true, idle' = 0, held' = 0, heldPath' = 0,
    lostFailures' = if (idle != 0 and fails and mode == "swallowAtClose") lostFailures + 1 else lostFailures,
    mode' = mode, path' = path, nextFile' = nextFile, changes' = changes, opens' = opens, acquires' = acquires,
  }
  action close = { nondet fails = Set(false, true).oneOf() closeWith(fails) }

  action stutter = all {
    mode' = mode, path' = path, nextFile' = nextFile, changes' = changes, idle' = idle, held' = held,
    heldPath' = heldPath, opens' = opens, acquires' = acquires, closed' = closed, lostFailures' = lostFailures,
  }

  action step = any { acquire, release, replace, lose, close, stutter }

  val exclusionOnNamedFile = held != 0 implies held == heldPath
  val noIdleAfterClose = closed implies idle == 0
  val opensBounded = opens <= 1 + changes
  val noLostCloseFailure = lostFailures == 0
  val safety = exclusionOnNamedFile and noIdleAfterClose and noLostCloseFailure

  // Witnesses (tests): the fix reuses across acquisitions, reopens after a replacement, refuses a loss;
  // the pre-fix rule opens per acquisition; the broken control reserves the old file.
  run fixReusesTest = init.then(acquire).then(release).then(acquire).then(release).then(acquire)
    .expect(opens == 1 and held == 1 and safety and opensBounded)
  run fixReopensAfterReplaceTest = init.then(acquire).then(release).then(replace).then(acquire)
    .expect(opens == 2 and held == 2 and heldPath == 2 and safety and opensBounded)
  run fixRefusesLostTest = init.then(acquire).then(release).then(lose).then(acquire)
    .expect(held == 0 and idle == 0 and opens == 1 and safety)
  run fixClosesIdleTest = init.then(acquire).then(release).then(close).expect(idle == 0 and safety)
  run fixSurfacesIdleCloseFailureTest = init.then(acquire).then(release).then(closeWith(true))
    .expect(idle == 0 and safety)
  run swallowLosesIdleCloseFailureTest = initSwallowAtClose.then(acquire).then(release).then(closeWith(true))
    .expect(not(noLostCloseFailure))
  run freshOpensPerAcquisitionTest = initFresh.then(acquire).then(release).then(acquire)
    .expect(opens == 2 and not(opensBounded) and safety)
  run noIdentityReservesOldFileTest = initNoIdentity.then(acquire).then(release).then(replace).then(acquire)
    .expect(held == 1 and heldPath == 2 and not(exclusionOnNamedFile))
}
