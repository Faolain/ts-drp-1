module speculativePrepareLane {
  // The recipient lull's unheld recovery-pool preparation beside foreground work that starts while it runs
  // (issue #71; v3-room.ts scheduleDrain and beforeAdmit, creator-closed-rollback-data.ts
  // prepareSpeculativeSnapshotRecoveryRoles, cooperative-work.ts backgroundCheckpoint).
  //
  // The preparation is a background walk of STEPS steps. SQLite answers synchronously on Node, so the walk goes
  // on in one host task until a slice boundary gives the thread away. Foreground work registers when it starts
  // and needs TURNS host tasks to finish. While it is registered the boundary does not slice: it cannot tell the
  // walk's task from the foreground's own. The work is either the room's own move, which changes what the walk
  // read, or that of another room of the process (a co-located creator is almost always at work), which does not.
  //
  // So the own move does not wait for slices: it aborts the walk, which stops at its next boundary. The walk
  // keeps its thread beside other rooms' work. host-foreground-priority.qnt covers a deferral itself;
  // maintenance-speculative-prepare-commit.qnt covers the held commit's witnesses.
  //
  // Every action is one step of the walk inside its task, or one whole host task of something else. Of two host
  // tasks that wait, neither runs twice before the other (`workRan`, `walkRan`).
  //
  // Properties:
  //   moveGetsThread - an own move waits for at most one walk step before each of its host tasks.
  //   walkGetsThread - the walk waits for at most one host task of other work between two of its steps, so a
  //                    turnover is not put off until the next install by a creator that is always at work. Its
  //                    entry may wait for the whole foreground (runInBackgroundLane).
  //   noDoomedWork   - the walk runs no step once the own move has changed what it sealed.
  //   noStaleCommit  - no preparation commits over a plane that changed after its seal.
  //   turnoverEnds   - a run is finite and ends with the turnover done, whatever the moves do.
  //
  // Inits (expected):
  //   init           - every property holds.
  //   initNoAbort    - the own move does not abort the walk (before #71): violates moveGetsThread.
  //   initDefers     - no abort; the walk slices beside registered work and each slice waits for it to finish:
  //                    violates walkGetsThread.
  //   initNoWitness  - mutant, the held commit trusts the abort: violates noStaleCommit (a move may land after
  //                    the walk's last boundary).
  pure val STEPS = 4
  pure val STARTS = 2
  pure val TURNS = 2

  var aborts: bool      // an own move aborts the walk
  var defers: bool      // the walk slices beside registered work, and each such turn waits for that work
  var witnesses: bool   // the held commit compares the sealed revision

  // The walk: queued (waits for a host task), deferred (behind the registered work), running (owns the current
  // host task), prepared, discarded, or done (the held step ran: a commit, or the full pass).
  var walk: str
  var left: int
  var aborted: bool
  var sealedRev: int
  var rev: int
  // The foreground work: the host tasks it still needs (0: none registered), and whether it is the own move.
  var pending: int
  var own: bool
  var startsLeft: int
  // Whose queued host task ran last while the other one waited.
  var workRan: bool
  var walkRan: bool
  // Observations.
  var waited: int       // walk steps since the pending own move could last have run
  var behind: int       // foreground tasks since the walk's last step
  var doomed: int
  var staleCommit: bool
  var discards: int
  var commits: int
  var tasks: int

  def hostFree: bool = walk != "running"
  def entry: bool = left == STEPS

  val moveGetsThread = waited <= 1
  val walkGetsThread = behind <= 1
  val noDoomedWork = doomed == 0
  val noStaleCommit = not(staleCommit)
  // At most: an entry with its deferral, a task per step, the starts and tasks of the work, and the held step.
  val turnoverEnds = tasks <= STEPS + (TURNS + 1) * STARTS + 4
  val safety = moveGetsThread and walkGetsThread and noDoomedWork and noStaleCommit and turnoverEnds

  // Witnesses.
  val reachedStoppedWalk = discards > 0 and walk == "done" and left > 0
  val reachedMoveAfterLastBoundary = commits == 0 and discards == 0 and walk == "done"
  val reachedCommit = commits > 0
  val reachedPreparedBesideOtherWork = walk == "prepared" and pending > 0 and not(own) and rev == sealedRev

  action initWith(a: bool, d: bool, w: bool): bool = all {
    aborts' = a, defers' = d, witnesses' = w,
    walk' = "queued", left' = STEPS, aborted' = false, sealedRev' = 0, rev' = 0,
    pending' = 0, own' = false, startsLeft' = STARTS, workRan' = false, walkRan' = false,
    waited' = 0, behind' = 0, doomed' = 0, staleCommit' = false, discards' = 0, commits' = 0, tasks' = 0,
  }
  action init = initWith(true, false, true)
  action initNoAbort = initWith(false, false, true)
  action initDefers = initWith(false, true, true)
  action initNoWitness = initWith(true, false, false)

  action keepRules = all { aborts' = aborts, defers' = defers, witnesses' = witnesses }

  // Foreground work starts: in a task of its own, or inside the walk's task. The held step holds new moves
  // behind its barrier, so none starts once the walk is done. An own move aborts a walk that has begun.
  action startWork(o: bool): bool = all {
    pending == 0, startsLeft > 0, walk != "done",
    pending' = TURNS, own' = o, startsLeft' = startsLeft - 1, waited' = 0,
    aborted' = (aborted or (o and aborts and not(entry and walk != "running"))),
    tasks' = if (hostFree) tasks + 1 else tasks,
    keepRules, walk' = walk, left' = left, sealedRev' = sealedRev, rev' = rev, behind' = behind,
    workRan' = workRan, walkRan' = walkRan,
    doomed' = doomed, staleCommit' = staleCommit, discards' = discards, commits' = commits,
  }

  // One host task of the work; its last one releases a walk deferred behind it, and an own move changes the plane.
  action runWork: bool = all {
    pending > 0, hostFree,
    // The walk's queued task runs before the work's next one.
    not(walk == "queued" and workRan),
    pending' = pending - 1, waited' = 0, tasks' = tasks + 1,
    rev' = if (pending == 1 and own) rev + 1 else rev,
    walk' = if (pending == 1 and walk == "deferred") "queued" else walk,
    behind' = if ((walk == "queued" or walk == "deferred") and not(entry)) behind + 1 else behind,
    workRan' = (walk == "queued"), walkRan' = false,
    keepRules, left' = left, aborted' = aborted, sealedRev' = sealedRev, own' = own, startsLeft' = startsLeft,
    doomed' = doomed, staleCommit' = staleCommit, discards' = discards, commits' = commits,
  }

  // The walk gets its host task: its entry (and, for initDefers, every slice) defers behind registered work.
  // The entry task seals.
  action resumeWalk: bool = all {
    walk == "queued", hostFree,
    // The work's queued task runs before the walk's next one.
    not(pending > 0 and walkRan),
    tasks' = tasks + 1,
    val waits = pending > 0 and (entry or defers)
    all {
      walk' = if (waits) "deferred" else if (aborted) "discarded" else "running",
      sealedRev' = if (not(waits) and entry) rev else sealedRev,
      discards' = if (not(waits) and aborted) discards + 1 else discards,
      walkRan' = (pending > 0 and not(waits)),
    },
    workRan' = false,
    keepRules, left' = left, aborted' = aborted, rev' = rev, pending' = pending, own' = own,
    startsLeft' = startsLeft, waited' = waited, behind' = behind,
    doomed' = doomed, staleCommit' = staleCommit, commits' = commits,
  }

  // One step of the walk, then its boundary: it stops when aborted, starts a new host task when it may slice, or
  // goes on in this one while foreground is registered.
  action walkStep: bool = all {
    walk == "running",
    val last = left == 1
    val stops = aborted and not(last)
    all {
      walk' = if (last) "prepared" else if (stops) "discarded" else if (defers or pending == 0) "queued" else "running",
      discards' = if (stops) discards + 1 else discards,
    },
    left' = left - 1,
    waited' = if (pending > 0 and own) waited + 1 else 0,
    doomed' = if (rev != sealedRev) doomed + 1 else doomed,
    behind' = 0, workRan' = false, walkRan' = (pending > 0),
    keepRules, aborted' = aborted, sealedRev' = sealedRev, rev' = rev, pending' = pending, own' = own,
    startsLeft' = startsLeft, staleCommit' = staleCommit, commits' = commits, tasks' = tasks,
  }

  // The held step: it drains the pending own move first, then commits the preparation or runs the full pass.
  action heldStep: bool = all {
    walk == "prepared" or walk == "discarded", pending == 0 or not(own),
    val stale = rev != sealedRev
    val commit = walk == "prepared" and (not(witnesses) or not(stale))
    all {
      commits' = if (commit) commits + 1 else commits,
      staleCommit' = (staleCommit or (commit and stale)),
    },
    walk' = "done", tasks' = tasks + 1,
    keepRules, left' = left, aborted' = aborted, sealedRev' = sealedRev, rev' = rev, pending' = pending,
    own' = own, startsLeft' = startsLeft, workRan' = workRan, walkRan' = walkRan, waited' = waited,
    behind' = behind, doomed' = doomed, discards' = discards,
  }

  action step = any { startWork(true), startWork(false), runWork, resumeWalk, walkStep, heldStep }

  // ---- Scenarios ----
  // The own move starts in the walk's task: the walk stops at its next boundary and the held step runs the pass.
  run testOwnMoveStopsTheWalk =
    init.then(resumeWalk).then(startWork(true)).then(walkStep).expect(walk == "discarded" and waited == 1)
      .then(runWork).then(runWork).then(heldStep).expect(walk == "done" and commits == 0 and safety)
  // The own move starts between two slices: the walk stops without another step.
  run testOwnMoveBetweenSlices =
    init.then(resumeWalk).then(walkStep).then(startWork(true)).then(resumeWalk)
      .expect(walk == "discarded" and left == STEPS - 1 and waited == 0)
  // Before the fix: the walk keeps its task to the end, already doomed, and the move waits for all of it.
  run testWithoutAbortTheMoveWaits =
    initNoAbort.then(resumeWalk).then(startWork(true)).then(walkStep).then(walkStep).then(walkStep).then(walkStep)
      .expect(walk == "prepared" and waited == STEPS and pending == TURNS)
  // Deferring slices: one slice of the walk waits for all of another room's work.
  run testDeferringSliceWaitsForOtherWork =
    initDefers.then(resumeWalk).then(startWork(false)).then(walkStep).then(runWork).then(resumeWalk)
      .expect(walk == "deferred" and pending == 1).then(runWork).expect(walk == "queued" and behind == TURNS)
  // Another room at work all along: the walk ends in its task and commits.
  run testCommitsBesideOtherWork =
    init.then(resumeWalk).then(startWork(false)).then(walkStep).then(walkStep).then(walkStep).then(walkStep)
      .expect(walk == "prepared" and pending == TURNS and behind == 0)
      .then(heldStep).expect(commits == 1 and safety)
  // A move after the last boundary is caught by the held commit alone.
  run testMoveAfterLastBoundary =
    init.then(resumeWalk).then(walkStep).then(resumeWalk).then(walkStep).then(resumeWalk).then(walkStep)
      .then(resumeWalk).then(walkStep).expect(walk == "prepared")
      .then(startWork(true)).then(runWork).then(runWork).then(heldStep)
      .expect(walk == "done" and commits == 0 and discards == 0 and safety)
}
