// Native read reservation of a session-bound owner: when it may keep and reuse its idle private connection
// (packages/storage-node/src/internal/native-read-reservation.ts, SqliteNativeReadReservationOwner; delta program C1).
//
// nativeReadReservationReuse (native-read-reservation-reuse.qnt) covers the file identity rule for owners without a
// disposable session. A session-bound owner (the live journal, the issuance store, the room head) also accounts every
// native handle with its session (reserveNativeHandle), re-enforces the session's custody of the file on every
// acquisition (enforceNativeLocalSessionFile), and must refuse once its session is revoked. Before C1 it opened a
// fresh connection per acquisition and closed it on release, so the accounting was trivially per acquisition.
//
// The fix keeps a cleanly released connection idle together with its handle reservation: the session still accounts
// that handle while it is idle, and the owner's close (the session's closeOwners) closes it and releases the handle.
// Every acquisition asserts the session current first, takes the idle connection only while the path still names the
// file it opened, and enforces custody on it again, exactly as on a fresh open.
//
// Files are integers; the path names one file, or 0 when the store is lost (a fresh open of a lost store fails).
//
// Modes:
//   fix               - as above.
//   fresh             - pre-C1: open per acquisition, close (and release the handle) per release. Safe; violates
//                       opensBounded.
//   idleFreesHandle   - keeps the connection idle but releases its handle: the session under-counts native handles
//                       (violates handlesAccounted).
//   closeLeaksHandle  - the owner's close closes the idle connection but keeps its handle reserved (violates
//                       noHandleAfterClose).
//   reuseAfterRevoke  - reuses the idle connection without asserting the session current (violates
//                       noAcquireAfterRevoke).
//   reuseSkipsCustody - reuses the idle connection without enforcing custody again (violates heldUnderCustody).
//
// Invariants:
//   handlesAccounted     - the session accounts exactly the owner's open connections (held plus idle);
//   noHandleAfterClose   - after the owner's close it holds no connection and no handle;
//   noAcquireAfterRevoke - no reservation is acquired after the session is revoked;
//   heldUnderCustody     - a held reservation was acquired while the session held custody of the file;
//   exclusionOnNamedFile - a held reservation excludes writers on the file the path named when it was acquired;
//   opensBounded         - fresh opens never exceed one plus the path and custody changes.
module nativeReadReservationSessionReuse {
  pure val MAX_FILES = 3
  pure val MAX_ACQUIRES = 6
  pure val MAX_CHANGES = 3

  var mode: str
  var path: int
  var nextFile: int
  var changes: int
  var idle: int            // the file the idle connection opened (0: none)
  var held: int            // the file the held reservation excludes on (0: none)
  var heldPath: int
  var handles: int         // native handles the session accounts for this owner
  var current: bool        // the session is current (not revoked)
  var custody: bool        // the session holds custody of the file the path names
  var heldCustody: bool    // custody held when the current reservation was acquired
  var acquiredRevoked: bool
  var opens: int
  var acquires: int
  var closed: bool

  action initWith(m: str): bool = all {
    mode' = m, path' = 1, nextFile' = 2, changes' = 0, idle' = 0, held' = 0, heldPath' = 0, handles' = 0,
    current' = true, custody' = true, heldCustody' = true, acquiredRevoked' = false, opens' = 0, acquires' = 0,
    closed' = false,
  }
  action init = initWith("fix")
  action initFresh = initWith("fresh")
  action initIdleFreesHandle = initWith("idleFreesHandle")
  action initCloseLeaksHandle = initWith("closeLeaksHandle")
  action initReuseAfterRevoke = initWith("reuseAfterRevoke")
  action initReuseSkipsCustody = initWith("reuseSkipsCustody")

  action keepWorld = all { mode' = mode, path' = path, nextFile' = nextFile, changes' = changes, current' = current, custody' = custody }

  // One acquisition. It asserts the session current first: a revoked session refuses before touching anything. The
  // idle connection is reused only while the path still names its file, and custody is enforced on it again (a
  // custody refusal closes it and releases its handle). A stale idle connection is closed (handle released) and the
  // fresh open decides; a fresh open of a lost store, or without custody, holds nothing.
  action acquire = all {
    not(closed), held == 0, acquires < MAX_ACQUIRES, keepWorld,
    val revokedRefuse = not(current) and mode != "reuseAfterRevoke"
    val identityOk = idle != 0 and idle == path
    val custodyOk = custody or mode == "reuseSkipsCustody"
    val idleHandle = if (idle != 0 and mode != "idleFreesHandle") 1 else 0
    if (revokedRefuse) all {
      held' = 0, heldPath' = 0, idle' = idle, handles' = handles, opens' = opens, acquires' = acquires + 1,
      heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, closed' = closed,
    } else if (identityOk and custodyOk) all {
      held' = idle, heldPath' = path, idle' = 0, handles' = handles, opens' = opens, acquires' = acquires + 1,
      heldCustody' = custody, acquiredRevoked' = (acquiredRevoked or not(current)), closed' = closed,
    } else if (identityOk) all {
      held' = 0, heldPath' = 0, idle' = 0, handles' = handles - idleHandle, opens' = opens, acquires' = acquires + 1,
      heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, closed' = closed,
    } else if (current and custody and path != 0) all {
      held' = path, heldPath' = path, idle' = 0, handles' = handles - idleHandle + 1, opens' = opens + 1,
      acquires' = acquires + 1, heldCustody' = custody, acquiredRevoked' = acquiredRevoked, closed' = closed,
    } else all {
      held' = 0, heldPath' = 0, idle' = 0, handles' = handles - idleHandle, opens' = opens, acquires' = acquires + 1,
      heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, closed' = closed,
    },
  }

  // A clean release: the fix keeps the connection (and its handle) idle; the pre-C1 rule closes both.
  action release = all {
    held != 0, keepWorld,
    val keep = mode != "fresh" and not(closed) and idle == 0
    all {
      idle' = if (keep) held else idle,
      handles' = if (keep and mode != "idleFreesHandle") handles else handles - 1,
      held' = 0, heldPath' = 0, opens' = opens, acquires' = acquires, heldCustody' = heldCustody,
      acquiredRevoked' = acquiredRevoked, closed' = closed,
    },
  }

  action replace = all {
    nextFile <= MAX_FILES, changes < MAX_CHANGES,
    path' = nextFile, nextFile' = nextFile + 1, changes' = changes + 1,
    mode' = mode, current' = current, custody' = custody, idle' = idle, held' = held, heldPath' = heldPath,
    handles' = handles, heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, opens' = opens,
    acquires' = acquires, closed' = closed,
  }
  action toggleCustody = all {
    changes < MAX_CHANGES,
    custody' = not(custody), changes' = changes + 1,
    mode' = mode, path' = path, nextFile' = nextFile, current' = current, idle' = idle, held' = held,
    heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked,
    opens' = opens, acquires' = acquires, closed' = closed,
  }
  action revoke = all {
    current, current' = false,
    mode' = mode, path' = path, nextFile' = nextFile, changes' = changes, custody' = custody, idle' = idle,
    held' = held, heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody,
    acquiredRevoked' = acquiredRevoked, opens' = opens, acquires' = acquires, closed' = closed,
  }

  // The owner's close (the session's closeOwners): the idle connection and its handle, then any held reservation.
  action close = all {
    not(closed), keepWorld,
    val idleHandle = if (idle != 0 and mode != "idleFreesHandle" and mode != "closeLeaksHandle") 1 else 0
    val heldHandle = if (held != 0) 1 else 0
    all {
      closed' = true, idle' = 0, held' = 0, heldPath' = 0, handles' = handles - idleHandle - heldHandle,
      opens' = opens, acquires' = acquires, heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked,
    },
  }

  action stutter = all {
    keepWorld, idle' = idle, held' = held, heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody,
    acquiredRevoked' = acquiredRevoked, opens' = opens, acquires' = acquires, closed' = closed,
  }
  action step = any { acquire, release, replace, toggleCustody, revoke, close, stutter }

  val handlesAccounted = handles == (if (idle != 0) 1 else 0) + (if (held != 0) 1 else 0)
  val noHandleAfterClose = closed implies (idle == 0 and held == 0 and handles == 0)
  val noAcquireAfterRevoke = not(acquiredRevoked)
  val heldUnderCustody = held != 0 implies heldCustody
  val exclusionOnNamedFile = held != 0 implies held == heldPath
  val opensBounded = opens <= 1 + changes
  val safety = handlesAccounted and noHandleAfterClose and noAcquireAfterRevoke and heldUnderCustody and
    exclusionOnNamedFile

  run fixReusesTest = init.then(acquire).then(release).then(acquire).then(release).then(acquire)
    .expect(opens == 1 and held == 1 and handles == 1 and safety and opensBounded)
  run fixIdleKeepsHandleTest = init.then(acquire).then(release).expect(idle == 1 and handles == 1 and safety)
  run fixCloseReleasesIdleTest = init.then(acquire).then(release).then(close).expect(handles == 0 and safety)
  run fixRevokedRefusesTest = init.then(acquire).then(release).then(revoke).then(acquire)
    .expect(held == 0 and idle == 1 and handles == 1 and safety)
  run fixRevokedCloseReleasesTest = init.then(acquire).then(release).then(revoke).then(acquire).then(close)
    .expect(handles == 0 and safety)
  run fixCustodyLostRefusesTest = init.then(acquire).then(release).then(toggleCustody).then(acquire)
    .expect(held == 0 and handles == 0 and safety)
  run fixReopensAfterReplaceTest = init.then(acquire).then(release).then(replace).then(acquire)
    .expect(opens == 2 and held == 2 and handles == 1 and safety and opensBounded)
  run freshOpensPerAcquisitionTest = initFresh.then(acquire).then(release).then(acquire)
    .expect(opens == 2 and not(opensBounded) and safety)
  run idleFreesHandleTest = initIdleFreesHandle.then(acquire).then(release).expect(not(handlesAccounted))
  run closeLeaksHandleTest = initCloseLeaksHandle.then(acquire).then(release).then(close).expect(not(noHandleAfterClose))
  run reuseAfterRevokeTest = initReuseAfterRevoke.then(acquire).then(release).then(revoke).then(acquire)
    .expect(not(noAcquireAfterRevoke))
  run reuseSkipsCustodyTest = initReuseSkipsCustody.then(acquire).then(release).then(toggleCustody).then(acquire)
    .expect(not(heldUnderCustody))
}
