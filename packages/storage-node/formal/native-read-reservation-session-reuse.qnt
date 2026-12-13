// Native read reservation: which owners keep their idle private connection, and why a session-bound owner does not
// (packages/storage-node/src/internal/native-read-reservation.ts, SqliteNativeReadReservationOwner; delta program C1).
//
// nativeReadReservationReuse (native-read-reservation-reuse.qnt) covers the file identity rule of an owner that keeps
// its idle connection. Before C1 only the signing database opted in; the live journal opened a fresh private
// connection for every acquisition (one per move) and closed it on release. C1 opts the live journal in.
//
// An owner is constructed with a disposable session or without one. Without one (the ordinary room, the golden path)
// it reserves no session handle, and an opted-in owner keeps its cleanly released connection idle: the next
// acquisition reuses it while the path still names the file it opened, and enforces custody on it again exactly as
// on a fresh open.
//
// With a session, every open connection is accounted with the session as a native handle (reserveNativeHandle), and
// those handles are a bounded capacity of the whole local-session account (LocalSessionCatalog.reserveHandle:
// `handles` lock slots, LOCAL_SESSION_HANDLE_CAPACITY when none is free). A profile is sized for handles taken while
// a reservation is held. An idle connection is an open native handle, so it must either stay accounted (and then hold
// a capacity slot for the session's whole life, which a profile sized for held reservations does not provide) or be
// released (and then the session under-counts its native handles). Neither is allowed, so a session-bound owner keeps
// the fresh open per acquisition.
//
// Files are integers; the path names one file, or 0 when the store is lost (a fresh open of a lost store fails).
//
// Modes:
//   fix               - as above: an owner without a session keeps its idle connection, a session-bound one does not.
//   fresh             - pre-C1 for the live journal: every acquisition opens, every release closes. Safe; violates
//                       opensBounded.
//   sessionReuse      - a session-bound owner keeps its idle connection with its handle reserved: a capacity slot is
//                       held while no reservation is (violates capacityOnlyWhileHeld).
//   idleFreesHandle   - a session-bound owner keeps its idle connection but releases its handle: the session
//                       under-counts native handles (violates handlesAccounted).
//   reuseSkipsCustody - reuses the idle connection without enforcing custody again (violates heldUnderCustody).
//   reuseSkipsBegin   - a reused connection keeps no writer exclusion of its own (no fresh BEGIN IMMEDIATE, as if the
//                       idle connection's earlier exclusion still held): an independent fence writer commits while
//                       the reservation is held (violates fenceExcluded).
//
// Invariants:
//   handlesAccounted      - a session-bound owner's session accounts exactly its open connections (held plus idle); an
//                           owner without a session accounts none;
//   capacityOnlyWhileHeld - a session capacity slot is taken only while a reservation is held;
//   noHandleAfterClose    - after the owner's close it holds no connection and no handle;
//   noAcquireAfterRevoke  - no reservation is acquired after the session is revoked;
//   heldUnderCustody      - a held reservation was acquired while custody of the file held;
//   exclusionOnNamedFile  - a held reservation excludes writers on the file the path named when it was acquired;
//   opensBounded          - for an owner without a session, fresh opens never exceed one plus the path and custody
//                           changes;
//   fenceExcluded         - no independent writer (the room head's fence writer) commits on the file a held
//                           reservation names, whether its connection was opened fresh or reused after sitting idle
//                           across fence writes.
module nativeReadReservationSessionReuse {
  pure val MAX_FILES = 3
  pure val MAX_ACQUIRES = 6
  pure val MAX_CHANGES = 3

  var mode: str
  var bound: bool          // the owner was constructed with a disposable session
  var path: int
  var nextFile: int
  var changes: int
  var idle: int            // the file the idle connection opened (0: none)
  var held: int            // the file the held reservation excludes on (0: none)
  var heldPath: int
  var handles: int         // native handles the session accounts for this owner
  var current: bool        // the session is current (not revoked)
  var custody: bool        // custody of the file the path names holds
  var heldCustody: bool    // custody held when the current reservation was acquired
  var acquiredRevoked: bool
  var opens: int
  var acquires: int
  var closed: bool
  var excluding: bool      // the held reservation took its own BEGIN IMMEDIATE (writer exclusion) on its connection
  var fenceWrites: int
  var fenceUnderHold: bool // an independent writer committed while a reservation was held on that file

  action initWith(m: str, b: bool): bool = all {
    mode' = m, bound' = b, path' = 1, nextFile' = 2, changes' = 0, idle' = 0, held' = 0, heldPath' = 0, handles' = 0,
    current' = true, custody' = true, heldCustody' = true, acquiredRevoked' = false, opens' = 0, acquires' = 0,
    closed' = false, excluding' = false, fenceWrites' = 0, fenceUnderHold' = false,
  }
  action init = any { initWith("fix", false), initWith("fix", true) }
  action initFree = initWith("fix", false)
  action initBound = initWith("fix", true)
  action initFresh = initWith("fresh", false)
  action initSessionReuse = initWith("sessionReuse", true)
  action initIdleFreesHandle = initWith("idleFreesHandle", true)
  action initReuseSkipsCustody = initWith("reuseSkipsCustody", false)
  action initReuseSkipsBegin = initWith("reuseSkipsBegin", false)

  // Whether a cleanly released connection is kept idle.
  def keepsIdle(m: str, b: bool): bool =
    if (m == "fix" or m == "reuseSkipsCustody" or m == "reuseSkipsBegin") not(b)
    else m == "sessionReuse" or m == "idleFreesHandle"

  // The handle an idle connection still holds with the session.
  def idleHandleOf(m: str, b: bool, i: int): int = if (b and i != 0 and m != "idleFreesHandle") 1 else 0

  action keepWorld = all {
    mode' = mode, bound' = bound, path' = path, nextFile' = nextFile, changes' = changes, current' = current,
    custody' = custody, fenceWrites' = fenceWrites, fenceUnderHold' = fenceUnderHold,
  }

  // One acquisition. A session-bound owner asserts the session current first (session.enter) and refuses before
  // touching anything. The idle connection is reused only while the path still names its file, and custody is
  // enforced on it again (a refusal closes it and releases any handle). A stale idle connection is closed and the
  // fresh open decides; a fresh open of a lost store, or without custody, holds nothing.
  action acquire = all {
    not(closed), held == 0, acquires < MAX_ACQUIRES, keepWorld,
    val revokedRefuse = bound and not(current)
    val identityOk = idle != 0 and idle == path
    val custodyOk = custody or mode == "reuseSkipsCustody"
    val idleHandle = idleHandleOf(mode, bound, idle)
    val newHandle = if (bound) 1 else 0
    if (revokedRefuse) all {
      held' = 0, heldPath' = 0, idle' = idle, handles' = handles, opens' = opens, acquires' = acquires + 1,
      heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, closed' = closed, excluding' = false,
    } else if (identityOk and custodyOk) all {
      held' = idle, heldPath' = path, idle' = 0, handles' = handles - idleHandle + newHandle, opens' = opens,
      acquires' = acquires + 1, heldCustody' = custody, acquiredRevoked' = (acquiredRevoked or (bound and not(current))),
      closed' = closed, excluding' = (mode != "reuseSkipsBegin"),
    } else if (identityOk) all {
      held' = 0, heldPath' = 0, idle' = 0, handles' = handles - idleHandle, opens' = opens, acquires' = acquires + 1,
      heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, closed' = closed, excluding' = false,
    } else if (custody and path != 0) all {
      held' = path, heldPath' = path, idle' = 0, handles' = handles - idleHandle + newHandle, opens' = opens + 1,
      acquires' = acquires + 1, heldCustody' = custody, acquiredRevoked' = acquiredRevoked, closed' = closed,
      excluding' = true,
    } else all {
      held' = 0, heldPath' = 0, idle' = 0, handles' = handles - idleHandle, opens' = opens, acquires' = acquires + 1,
      heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, closed' = closed, excluding' = false,
    },
  }

  // A clean release: an owner that keeps idle connections keeps this one (an empty idle slot, not closed); otherwise
  // it closes the connection and releases its handle.
  action release = all {
    held != 0, keepWorld,
    val keep = keepsIdle(mode, bound) and not(closed) and idle == 0
    val heldHandle = if (bound) 1 else 0
    all {
      idle' = if (keep) held else idle,
      handles' = handles - heldHandle + (if (keep) idleHandleOf(mode, bound, held) else 0),
      held' = 0, heldPath' = 0, opens' = opens, acquires' = acquires, heldCustody' = heldCustody,
      acquiredRevoked' = acquiredRevoked, closed' = closed, excluding' = false,
    },
  }

  action replace = all {
    nextFile <= MAX_FILES, changes < MAX_CHANGES,
    path' = nextFile, nextFile' = nextFile + 1, changes' = changes + 1,
    mode' = mode, bound' = bound, current' = current, custody' = custody, idle' = idle, held' = held,
    heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked,
    opens' = opens, acquires' = acquires, closed' = closed, excluding' = excluding, fenceWrites' = fenceWrites,
    fenceUnderHold' = fenceUnderHold,
  }
  action toggleCustody = all {
    changes < MAX_CHANGES,
    custody' = not(custody), changes' = changes + 1,
    mode' = mode, bound' = bound, path' = path, nextFile' = nextFile, current' = current, idle' = idle, held' = held,
    heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked,
    opens' = opens, acquires' = acquires, closed' = closed, excluding' = excluding, fenceWrites' = fenceWrites,
    fenceUnderHold' = fenceUnderHold,
  }
  action revoke = all {
    bound, current, current' = false,
    mode' = mode, bound' = bound, path' = path, nextFile' = nextFile, changes' = changes, custody' = custody,
    idle' = idle, held' = held, heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody,
    acquiredRevoked' = acquiredRevoked, opens' = opens, acquires' = acquires, closed' = closed,
    excluding' = excluding, fenceWrites' = fenceWrites, fenceUnderHold' = fenceUnderHold,
  }

  // An independent fence writer on the file the path names (the room head's account fence; any foreign writer). It
  // commits unless a held reservation on that file excludes writers; an idle connection holds no lock.
  action fenceWrite = all {
    path != 0, fenceWrites < MAX_CHANGES,
    val blocked = held != 0 and held == path and excluding
    all {
      fenceWrites' = if (blocked) fenceWrites else fenceWrites + 1,
      fenceUnderHold' = (fenceUnderHold or (not(blocked) and held != 0 and held == path)),
    },
    mode' = mode, bound' = bound, path' = path, nextFile' = nextFile, changes' = changes, current' = current,
    custody' = custody, idle' = idle, held' = held, heldPath' = heldPath, handles' = handles,
    heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked, opens' = opens, acquires' = acquires,
    closed' = closed, excluding' = excluding,
  }

  // The owner's close (the session's closeOwners for a session-bound owner): the idle connection and its handle, then
  // any held reservation.
  action close = all {
    not(closed), keepWorld,
    val heldHandle = if (bound and held != 0) 1 else 0
    all {
      closed' = true, idle' = 0, held' = 0, heldPath' = 0,
      handles' = handles - idleHandleOf(mode, bound, idle) - heldHandle,
      opens' = opens, acquires' = acquires, heldCustody' = heldCustody, acquiredRevoked' = acquiredRevoked,
      excluding' = false,
    },
  }

  action stutter = all {
    keepWorld, idle' = idle, held' = held, heldPath' = heldPath, handles' = handles, heldCustody' = heldCustody,
    acquiredRevoked' = acquiredRevoked, opens' = opens, acquires' = acquires, closed' = closed,
    excluding' = excluding,
  }
  action step = any { acquire, release, replace, toggleCustody, revoke, close, fenceWrite, stutter }

  val handlesAccounted =
    handles == (if (bound) (if (idle != 0) 1 else 0) + (if (held != 0) 1 else 0) else 0)
  val capacityOnlyWhileHeld = handles <= (if (held != 0) 1 else 0)
  val noHandleAfterClose = closed implies (idle == 0 and held == 0 and handles == 0)
  val noAcquireAfterRevoke = not(acquiredRevoked)
  val heldUnderCustody = held != 0 implies heldCustody
  val exclusionOnNamedFile = held != 0 implies held == heldPath
  val opensBounded = not(bound) implies opens <= 1 + changes
  val fenceExcluded = not(fenceUnderHold)
  val safety = handlesAccounted and capacityOnlyWhileHeld and noHandleAfterClose and noAcquireAfterRevoke and
    heldUnderCustody and exclusionOnNamedFile and fenceExcluded

  run freeReusesTest = initFree.then(acquire).then(release).then(acquire).then(release).then(acquire)
    .expect(opens == 1 and held == 1 and handles == 0 and safety and opensBounded)
  run freeIdleHoldsNoHandleTest = initFree.then(acquire).then(release).expect(idle == 1 and handles == 0 and safety)
  run freeCloseClosesIdleTest = initFree.then(acquire).then(release).then(close).expect(idle == 0 and safety)
  run freeCustodyLostRefusesTest = initFree.then(acquire).then(release).then(toggleCustody).then(acquire)
    .expect(held == 0 and idle == 0 and safety)
  run freeReopensAfterReplaceTest = initFree.then(acquire).then(release).then(replace).then(acquire)
    .expect(opens == 2 and held == 2 and safety and opensBounded)
  run boundOpensPerAcquisitionTest = initBound.then(acquire).then(release).then(acquire)
    .expect(opens == 2 and handles == 1 and idle == 0 and safety)
  run boundReleaseFreesCapacityTest = initBound.then(acquire).then(release).expect(handles == 0 and idle == 0 and safety)
  run boundRevokedRefusesTest = initBound.then(acquire).then(release).then(revoke).then(acquire)
    .expect(held == 0 and handles == 0 and safety)
  run freshOpensPerAcquisitionTest = initFresh.then(acquire).then(release).then(acquire)
    .expect(opens == 2 and not(opensBounded) and safety)
  run sessionReuseHoldsCapacityTest = initSessionReuse.then(acquire).then(release)
    .expect(handlesAccounted and not(capacityOnlyWhileHeld))
  run idleFreesHandleTest = initIdleFreesHandle.then(acquire).then(release).expect(not(handlesAccounted))
  // The idle connection is reused across a committed fence write, and the reused reservation excludes the next one.
  run freeReuseAcrossFenceWriteTest = initFree.then(acquire).then(fenceWrite).then(release).then(fenceWrite)
    .then(acquire).then(fenceWrite).expect(opens == 1 and fenceWrites == 1 and held == 1 and safety and opensBounded)
  run reuseSkipsBeginAdmitsFenceTest = initReuseSkipsBegin.then(acquire).then(release).then(fenceWrite).then(acquire)
    .then(fenceWrite).expect(not(fenceExcluded))
  run reuseSkipsCustodyTest = initReuseSkipsCustody.then(acquire).then(release).then(toggleCustody).then(acquire)
    .expect(not(heldUnderCustody))
}
