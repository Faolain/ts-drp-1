module speculativePrepareLane {
  // The unheld recovery-pool preparation beside a local move that starts while it runs (issue #71;
  // creator-closed-rollback-data.ts speculativePreparationBoundary, cooperative-work.ts).
  //
  // The preparation is a background walk of STEPS steps. SQLite answers synchronously on Node, so the walk goes
  // on in one host task until a slice boundary gives the thread away. A local move registers as foreground work
  // when it starts and needs a host task of its own to finish. It may start in the walk's own task: that clears
  // the ambient lane, and the ambient boundary does not slice a lane-less task while foreground is registered
  // (it could be the foreground's own). host-foreground-priority.qnt covers the deferral itself, with the lane
  // given; maintenance-speculative-prepare-commit.qnt covers the held commit's witnesses. This model covers what
  // joins them: who keeps the lane, and what a walk does after a turn in which the plane moved on.
  //
  // Every action is one step of the walk inside its task, or one whole host task of something else.
  //
  // Properties:
  //   moveGetsThread - no move waits for more than one walk step per task the walk was given.
  //   noDoomedWork   - the walk runs no step once a move has changed what it sealed.
  //   noStaleCommit  - no preparation commits over a plane that changed after its seal.
  //   turnoverEnds   - a run is finite and ends with the turnover done, whatever the moves do.
  //
  // Inits (expected):
  //   init           - the fix: every property holds.
  //   initAmbient    - before the fix, the ambient boundary only: violates moveGetsThread.
  //   initNoRecheck  - mutant, no currency check after a turn: violates noDoomedWork.
  //   initNoWitness  - mutant, the held commit trusts the walk's own checks: violates noStaleCommit (a move
  //                    may land after the walk's last boundary).
  pure val STEPS = 4
  pure val MOVES = 2

  var keepsLane: bool   // the boundary was created in the lane and keeps it
  var rechecks: bool    // the walk rechecks its seal after every turn
  var witnesses: bool   // the held commit compares the sealed revision

  // The walk: queued (waits for a host task), deferred (behind the registered move), running (owns the current
  // host task), prepared, discarded, or done (the held step ran: a commit, or the full pass).
  var walk: str
  var left: int
  var lane: bool        // the ambient lane in the walk's current task
  var sealedRev: int
  var rev: int
  // The move: none, or registered and waiting for a host task.
  var pending: bool
  var movesLeft: int
  // Observations.
  var waited: int       // walk steps since the pending move could last have run
  var doomed: int
  var staleCommit: bool
  var discards: int
  var commits: int
  var tasks: int

  def hostFree: bool = walk != "running"

  val moveGetsThread = waited <= 1
  val noDoomedWork = doomed == 0
  val noStaleCommit = not(staleCommit)
  // At most: an entry, a task and a deferral per step, two tasks per move, and the held step.
  val turnoverEnds = tasks <= 3 * STEPS + 2 * MOVES + 3 and
    (walk == "done" or walk == "queued" or walk == "deferred" or walk == "running" or walk == "prepared" or
      walk == "discarded")
  val safety = moveGetsThread and noDoomedWork and noStaleCommit and turnoverEnds

  // Witnesses.
  val reachedMoveBetweenSlices = discards > 0 and walk == "done" and left > 0
  val reachedMoveAfterLastSlice = commits == 0 and discards == 0 and walk == "done"
  val reachedCommit = commits > 0

  action initWith(k: bool, r: bool, w: bool): bool = all {
    keepsLane' = k, rechecks' = r, witnesses' = w,
    walk' = "queued", left' = STEPS, lane' = false, sealedRev' = 0, rev' = 0,
    pending' = false, movesLeft' = MOVES,
    waited' = 0, doomed' = 0, staleCommit' = false, discards' = 0, commits' = 0, tasks' = 0,
  }
  action init = initWith(true, true, true)
  action initAmbient = initWith(false, true, true)
  action initNoRecheck = initWith(true, false, true)
  action initNoWitness = initWith(true, true, false)

  action keepRules = all { keepsLane' = keepsLane, rechecks' = rechecks, witnesses' = witnesses }

  // A move starts: in a task of its own, or inside the walk's task (it then clears the ambient lane).
  // The held step holds new moves behind its barrier, so none starts once the walk is done.
  action startMove: bool = all {
    not(pending), movesLeft > 0, walk != "done",
    pending' = true, movesLeft' = movesLeft - 1, waited' = 0, lane' = false,
    tasks' = if (hostFree) tasks + 1 else tasks,
    keepRules, walk' = walk, left' = left, sealedRev' = sealedRev, rev' = rev,
    doomed' = doomed, staleCommit' = staleCommit, discards' = discards, commits' = commits,
  }

  // The move finishes in a host task: it changes the plane and releases the walk deferred behind it.
  action finishMove: bool = all {
    pending, hostFree,
    pending' = false, rev' = rev + 1, waited' = 0, tasks' = tasks + 1,
    walk' = if (walk == "deferred") "queued" else walk,
    keepRules, left' = left, lane' = lane, sealedRev' = sealedRev, movesLeft' = movesLeft,
    doomed' = doomed, staleCommit' = staleCommit, discards' = discards, commits' = commits,
  }

  // The walk gets its host task: it defers behind a registered move, or continues after its recheck. The entry
  // task seals (the seal is what later rechecks compare with).
  action resumeWalk: bool = all {
    walk == "queued", hostFree,
    tasks' = tasks + 1,
    val entry = left == STEPS
    if (pending) all {
      walk' = "deferred", lane' = false, sealedRev' = sealedRev, discards' = discards, waited' = 0,
    } else if (not(entry) and rechecks and rev != sealedRev) all {
      walk' = "discarded", lane' = false, sealedRev' = sealedRev, discards' = discards + 1, waited' = 0,
    } else all {
      walk' = "running", lane' = true, sealedRev' = if (entry) rev else sealedRev, discards' = discards,
      waited' = 0,
    },
    keepRules, left' = left, rev' = rev, pending' = pending, movesLeft' = movesLeft,
    doomed' = doomed, staleCommit' = staleCommit, commits' = commits,
  }

  // One step of the walk, then its boundary: a new host task, unless the boundary cannot tell this task from the
  // foreground's.
  action walkStep: bool = all {
    walk == "running",
    val last = left == 1
    val slices = keepsLane or lane or not(pending)
    all {
      walk' = if (last) "prepared" else if (slices) "queued" else "running",
      left' = left - 1,
      lane' = if (slices) false else lane,
    },
    waited' = if (pending) waited + 1 else 0,
    doomed' = if (rev != sealedRev) doomed + 1 else doomed,
    keepRules, sealedRev' = sealedRev, rev' = rev, pending' = pending, movesLeft' = movesLeft,
    staleCommit' = staleCommit, discards' = discards, commits' = commits, tasks' = tasks,
  }

  // The held step: it drains the pending move first, then commits the preparation or runs the full pass.
  action heldStep: bool = all {
    walk == "prepared" or walk == "discarded", not(pending),
    val stale = rev != sealedRev
    val commit = walk == "prepared" and (not(witnesses) or not(stale))
    all {
      commits' = if (commit) commits + 1 else commits,
      staleCommit' = (staleCommit or (commit and stale)),
    },
    walk' = "done", tasks' = tasks + 1,
    keepRules, left' = left, lane' = lane, sealedRev' = sealedRev, rev' = rev, pending' = pending,
    movesLeft' = movesLeft, waited' = waited, doomed' = doomed, discards' = discards,
  }

  action step = any { startMove, finishMove, resumeWalk, walkStep, heldStep }

  // ---- Scenarios ----
  // The move starts in the walk's own task: the walk gives the thread up at its next boundary, the move
  // finishes, and the walk is discarded without another step.
  run testMoveInWalkTask =
    init.then(resumeWalk).then(startMove).then(walkStep).expect(walk == "queued" and waited == 1)
      .then(resumeWalk).expect(walk == "deferred")
      .then(finishMove).then(resumeWalk).expect(walk == "discarded" and left == STEPS - 1)
      .then(heldStep).expect(walk == "done" and commits == 0 and safety)
  // The same schedule before the fix: the walk keeps its task to the end.
  run testAmbientRunsToItsEnd =
    initAmbient.then(resumeWalk).then(startMove).then(walkStep).then(walkStep).then(walkStep).then(walkStep)
      .expect(walk == "prepared" and waited == STEPS and pending)
  // A move after the last boundary is caught by the held commit alone.
  run testMoveAfterLastBoundary =
    init.then(resumeWalk).then(walkStep).then(resumeWalk).then(walkStep).then(resumeWalk).then(walkStep)
      .then(resumeWalk).then(walkStep).expect(walk == "prepared")
      .then(startMove).then(finishMove).then(heldStep)
      .expect(walk == "done" and commits == 0 and discards == 0 and safety)
}
