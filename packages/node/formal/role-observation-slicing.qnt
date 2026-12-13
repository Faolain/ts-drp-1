module roleObservationSlicing {
  // Track 50, item 1 (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md): the protected
  // recovery role observation (observeCreatorProtectedRecoveryRoles) sliced between its steps.
  //
  // A member lull's settle pass observes the protected recovery roles: it acquires a bounded read of
  // the AHE store, selects the protected role image, then authenticates the current role and, when
  // a pending adoption exists, the pending one (authenticateRole), and finally rechecks the read's
  // currency and re-reads the floor (floor-stale when either moved). On Node the store answers
  // synchronously, so after the bounded read the selection and both authentications ran in one host
  // task: 33 to 42 ms profiled at the 4 ms slice (tooc-slice4c prof2: the read 4.6 ms, the
  // selection 6.6 ms, the authentications 12 ms, and a pause of up to 15 ms of collection on top).
  // The fix takes a background slice turn (backgroundCheckpoint) before the selection and before
  // each authentication. Every step still reads the image the bounded read captured, and the final
  // currency and floor checks are unchanged, so a write in a turn only refuses the observation, as
  // it already did across the observation's native awaits on the browser.
  //
  // The same shape covers closed data acquisition's retained-cut loop (acquireClosedData): each cut's
  // source trust opening reads the captured bounded read, and the acquisition's final checks
  // (checkWhile: currency, then the floor) are unchanged. The fix takes a checkpoint before each
  // cut; initPaired (two steps after the read with no turn between them) is its pre-fix shape.
  //
  // Abstraction (time in units of about 2 ms, as pool-lull-slicing.qnt): the steps are the bounded
  // read (2 units), the selection (3), the current authentication (3) and, when pending, the pending
  // authentication (3). A turn is taken at a checkpoint once the task has run SLICE units (4 ms).
  // A collection pause of up to GC units (8 ms) may land in any step, once per host task. At a host
  // turn foreground work may write the store (the image moves) or the floor.
  //
  // Properties:
  //   taskBound       - no host task of the observation runs longer than BOUND (16 ms).
  //   noDup, noLost   - every step before the cursor ran exactly once, in order.
  //   sameResult      - a published observation is the one the captured image determines.
  //   noStalePublish  - an observation is published only if the store image and the floor at the
  //                     final checks are the captured ones.
  //
  // Inits (expected; quint run and quint verify):
  //   init            - the fix: every property holds.
  //   initUnsliced    - before the fix (no turn after the bounded read): violates taskBound only.
  //   initPaired      - mutant, no turn between the two authentications: violates taskBound only.
  //   initLiveRead    - mutant, an authentication reads the live image: violates sameResult.
  //   initNoFinal     - mutant, no final currency and floor checks: violates noStalePublish.
  //   sliceWitness is violated under init (an observation that turned and published is reachable).
  pure val SLICE = 2
  pure val BOUND = 8
  pure val GC = 4
  // Steps: 0 the bounded read, 1 the selection, 2 the current authentication, 3 the pending one.
  pure val STEPS = 4

  type Mode = { slice: bool, paired: bool, liveRead: bool, final: bool }
  pure val FIX: Mode = { slice: true, paired: false, liveRead: false, final: true }

  pure def cost(i: int): int = if (i == 0) 2 else 3
  // A checkpoint before this step (none before the bounded read, which is a store entry of its own).
  pure def checkpointBefore(m: Mode, i: int): bool =
    m.slice and i >= 1 and not(m.paired and i == 3)
  // A step's contribution to the observation, from the image it reads.
  pure def contribution(i: int, image: int): int = image * (i + 1)

  var mode: Mode
  var pending: bool
  var image: int
  var floor: int
  var captured: int
  var capturedFloor: int
  var cursor: int
  var task: int
  var maxTask: int
  var gcInTask: bool
  var ran: int -> int
  var acc: int
  var state: str
  var published: bool
  var turns: int
  var publishedImage: int
  var publishedFloor: int

  pure def last(p: bool): int = if (p) STEPS else STEPS - 1
  pure def expected(p: bool, img: int): int =
    0.to(STEPS - 1).fold(0, (s, i) => if (i < last(p)) s + contribution(i, img) else s)

  action initWith(m: Mode): bool = all {
    mode' = m,
    nondet p = Set(true, false).oneOf()
    nondet img = Set(1, 2).oneOf()
    all { pending' = p, image' = img, captured' = img },
    floor' = 0,
    capturedFloor' = 0,
    cursor' = 0,
    task' = 0,
    maxTask' = 0,
    gcInTask' = false,
    ran' = 0.to(STEPS).mapBy(_ => 0),
    acc' = 0,
    state' = "running",
    published' = false,
    turns' = 0,
    publishedImage' = 0,
    publishedFloor' = 0,
  }
  action init = initWith(FIX)
  action initUnsliced = initWith({ ...FIX, slice: false })
  action initPaired = initWith({ ...FIX, paired: true })
  action initLiveRead = initWith({ ...FIX, liveRead: true })
  action initNoFinal = initWith({ ...FIX, final: false })

  def turnDue: bool = cursor < last(pending) and checkpointBefore(mode, cursor) and task >= SLICE

  // One step, in the current host task (a pause may land in it).
  action runStep = all {
    state == "running",
    cursor < last(pending),
    not(turnDue),
    nondet pause = (if (not(gcInTask)) Set(0, GC) else Set(0)).oneOf()
    val read = if (mode.liveRead and cursor >= 2) image else captured
    val t = task + cost(cursor) + pause
    all {
      task' = t,
      maxTask' = if (t > maxTask) t else maxTask,
      gcInTask' = (gcInTask or pause > 0),
      ran' = ran.set(cursor, ran.get(cursor) + 1),
      acc' = acc + contribution(cursor, read),
      cursor' = cursor + 1,
    },
    mode' = mode, pending' = pending, image' = image, floor' = floor, captured' = captured,
    capturedFloor' = capturedFloor, state' = state, published' = published, turns' = turns,
    publishedImage' = publishedImage, publishedFloor' = publishedFloor,
  }

  // A background slice turn at a checkpoint: foreground may write the store or the floor.
  action hostTurn = all {
    state == "running",
    turnDue,
    nondet write = Set(true, false).oneOf()
    nondet moveFloor = Set(true, false).oneOf()
    all {
      image' = if (write) 3 - image else image,
      floor' = if (moveFloor) floor + 1 else floor,
    },
    task' = 0,
    gcInTask' = false,
    turns' = turns + 1,
    mode' = mode, pending' = pending, captured' = captured, capturedFloor' = capturedFloor, cursor' = cursor,
    maxTask' = maxTask, ran' = ran, acc' = acc, state' = state, published' = published,
    publishedImage' = publishedImage, publishedFloor' = publishedFloor,
  }

  // The final currency check and floor re-read (async: after the last step's task).
  action finish = all {
    state == "running",
    cursor == last(pending),
    val fresh = image == captured and floor == capturedFloor
    val ok = fresh or not(mode.final)
    all {
      state' = if (ok) "published" else "refused",
      published' = ok,
      publishedImage' = image,
      publishedFloor' = floor,
    },
    mode' = mode, pending' = pending, image' = image, floor' = floor, captured' = captured,
    capturedFloor' = capturedFloor, cursor' = cursor, task' = task, maxTask' = maxTask, gcInTask' = gcInTask,
    ran' = ran, acc' = acc, turns' = turns,
  }

  action stutter = all {
    state != "running",
    mode' = mode, pending' = pending, image' = image, floor' = floor, captured' = captured,
    capturedFloor' = capturedFloor, cursor' = cursor, task' = task, maxTask' = maxTask, gcInTask' = gcInTask,
    ran' = ran, acc' = acc, state' = state, published' = published, turns' = turns,
    publishedImage' = publishedImage, publishedFloor' = publishedFloor,
  }

  action step = any { runStep, hostTurn, finish, stutter }

  val taskBound = maxTask <= BOUND
  val noDup = ran.keys().forall(i => ran.get(i) <= 1)
  val noLost = 0.to(STEPS - 1).forall(i => i < cursor implies ran.get(i) == 1)
  val sameResult = published implies acc == expected(pending, captured)
  val noStalePublish = published implies (publishedImage == captured and publishedFloor == capturedFloor)
  val safetyButBound = and { noDup, noLost, sameResult, noStalePublish }
  val safety = and { taskBound, safetyButBound }
  val sliceWitness = not(published and turns > 0)
}
