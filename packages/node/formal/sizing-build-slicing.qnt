module sizingBuildSlicing {
  // Track 50, item 4 (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md): the creator
  // lull's readiness sizing build (buildCreatorOrdinaryFinishingResourceProgramForSizing) sliced
  // between its stages.
  //
  // Before the fix the build ran as one synchronous call inside readiness preparation: 15 to 20 ms
  // of record/combine/codec work in one host task of the creator lull. The fix makes the build a
  // generator of its stages (a bare yield between two complete statements). Readiness preparation
  // drives it and, once the lane's slice is spent, takes a background host turn between two stages,
  // then stops if the frame was revoked meanwhile. The scalar caller runs every stage in one call.
  // All input is captured by the caller before the first stage and the compiler is the build's own.
  //
  // Abstraction (one build, time in units of about 1 ms):
  //   The build is N stages with costs COST(i). It may decline at a stage (returns no program), and
  //   the decision depends only on the input the stage reads. The task that enters the build has
  //   already run PRE units. Host turns: between stages, once the task has run SLICE units. At a
  //   turn foreground work runs: it may change the live source state (never the captured input) and
  //   it may revoke the frame. A finished build publishes only if the frame is alive at the end
  //   (the owner's final check, unchanged).
  //
  // Properties:
  //   taskBound          - no host task of the build runs longer than BOUND (16 ms, half a 30 Hz
  //                        tick). It holds because every stage costs at most BOUND - SLICE + 1.
  //   noDup, noLost      - every stage before the cursor ran exactly once, in order.
  //   sameDecisions      - the build declines exactly where the unsliced build declines.
  //   sameEnd            - a finished build's result is the unsliced result.
  //   noStageAfterRevoke - no stage runs once the frame has been revoked at a turn.
  //   noPublishRevoked   - a revoked frame never publishes.
  //
  // Inits (expected):
  //   init            - the fix: every property holds.
  //   initUnsliced    - before the fix (no turn inside the build): violates taskBound only.
  //   initCoarse      - mutant, one stage costs more than BOUND - SLICE + 1 (15 units at the 4 ms
  //                     slice): violates taskBound only.
  //   initLiveRead    - mutant, a stage reads the live source state instead of the captured input:
  //                     violates sameEnd and sameDecisions.
  //   initDrop        - mutant, a continuation after a turn skips a stage: violates noLost, sameEnd
  //                     and sameDecisions (a skipped stage may be the one that declines).
  //   initDup         - mutant, a continuation after a turn replays the previous stage: violates noDup
  //                     (and noLost and sameEnd: the replayed stage counts twice).
  //   initNoRevoke    - mutant, no frame check after a turn: violates noStageAfterRevoke.
  //   sliceWitness is violated under init (a build that turned mid-way and finished is reachable).
  pure val N = 6
  pure val SLICE = 4
  pure val BOUND = 16
  pure val NO_DECLINE = N

  type Mode = { slice: bool, coarse: bool, liveRead: bool, drop: bool, dup: bool, revokeCheck: bool }
  pure val FIX: Mode = { slice: true, coarse: false, liveRead: false, drop: false, dup: false, revokeCheck: true }

  // Stage costs: the build's total (17) is over BOUND; each stage is at most BOUND - SLICE + 1 = 13
  // (the lane's slice is 4 ms, cooperative-work.ts BACKGROUND_SLICE_MS), except the coarse mutant's
  // stage 2 (15: a turn is due only once SLICE has run, so the task that reaches stage 2 may already
  // hold stage 1, 2 units, and 2 + 15 is over BOUND).
  pure def cost(m: Mode, i: int): int =
    if (m.coarse and i == 2) 15
    else if (i == 1) 2 else 3

  // A stage's contribution and its decline decision, from the input value it reads.
  pure def contribution(i: int, input: int): int = input * (i + 1)
  pure def declines(i: int, input: int, declineAt: int): bool = i == declineAt and input == 1

  var mode: Mode
  var captured: int
  var live: int
  var declineAt: int
  var stage: int
  var task: int
  var maxTask: int
  var ran: int -> int
  var acc: int
  var declinedAt: int
  var alive: bool
  var revokedAt: int
  var stageAfterRevoke: bool
  var state: str
  var published: bool
  var turns: int

  // The unsliced build's result and decision on the captured input.
  pure def firstDecline(input: int, d: int): int = if (d < N and input == 1) d else NO_DECLINE
  pure def expected(input: int, d: int): int =
    0.to(N - 1).fold(0, (s, i) => if (i < firstDecline(input, d)) s + contribution(i, input) else s)

  def sliceDue: bool = mode.slice and task >= SLICE

  action initWith(m: Mode): bool = all {
    mode' = m,
    nondet input = Set(1, 2).oneOf()
    nondet d = 0.to(N).oneOf()
    nondet pre = 0.to(SLICE).oneOf()
    all {
      captured' = input,
      live' = input,
      declineAt' = d,
      task' = pre,
      maxTask' = pre,
    },
    stage' = 0,
    ran' = 0.to(N).mapBy(_ => 0),
    acc' = 0,
    declinedAt' = NO_DECLINE,
    alive' = true,
    revokedAt' = -1,
    stageAfterRevoke' = false,
    state' = "running",
    published' = false,
    turns' = 0,
  }
  action init = initWith(FIX)
  action initUnsliced = initWith({ ...FIX, slice: false })
  action initCoarse = initWith({ ...FIX, coarse: true })
  action initLiveRead = initWith({ ...FIX, liveRead: true })
  action initDrop = initWith({ ...FIX, drop: true })
  action initDup = initWith({ ...FIX, dup: true })
  action initNoRevoke = initWith({ ...FIX, revokeCheck: false })

  // One complete stage, in the current host task.
  action runStage = all {
    state == "running",
    stage < N,
    not(sliceDue),
    val input = if (mode.liveRead) live else captured
    val ranTask = task + cost(mode, stage)
    val stop = declines(stage, input, declineAt)
    all {
      task' = ranTask,
      maxTask' = if (ranTask > maxTask) ranTask else maxTask,
      ran' = ran.set(stage, ran.get(stage) + 1),
      stageAfterRevoke' = (stageAfterRevoke or not(alive)),
      acc' = if (stop) acc else acc + contribution(stage, input),
      declinedAt' = if (stop) stage else declinedAt,
      stage' = stage + 1,
      state' = if (stop) "declined" else state,
    },
    mode' = mode, captured' = captured, live' = live, declineAt' = declineAt, alive' = alive,
    revokedAt' = revokedAt, published' = published, turns' = turns,
  }

  // The last stage returned: the owner's final check publishes only for a live frame.
  action finish = all {
    state == "running",
    stage == N,
    state' = "done",
    published' = alive,
    mode' = mode, captured' = captured, live' = live, declineAt' = declineAt, stage' = stage,
    task' = task, maxTask' = maxTask, ran' = ran, acc' = acc, declinedAt' = declinedAt,
    alive' = alive, revokedAt' = revokedAt, stageAfterRevoke' = stageAfterRevoke, turns' = turns,
  }

  // A background host turn between two stages: foreground work may change the live source state
  // and may revoke the frame. The owner then stops at a revoked frame.
  action hostTurn = all {
    state == "running",
    stage < N,
    sliceDue,
    nondet write = Set(1, 2).oneOf()
    nondet revoke = Set(true, false).oneOf()
    val nowAlive = alive and not(revoke)
    all {
      live' = write,
      alive' = nowAlive,
      revokedAt' = if (alive and not(nowAlive)) stage else revokedAt,
      state' = if (mode.revokeCheck and not(nowAlive)) "stopped" else state,
      // Mutants: a continuation that skips a stage, or one that replays the previous stage.
      stage' = if (mode.drop) stage + 1 else if (mode.dup and stage > 0) stage - 1 else stage,
    },
    task' = 0,
    turns' = turns + 1,
    mode' = mode, captured' = captured, declineAt' = declineAt, maxTask' = maxTask, ran' = ran,
    acc' = acc, declinedAt' = declinedAt, stageAfterRevoke' = stageAfterRevoke, published' = published,
  }

  action stutter = all {
    state != "running",
    mode' = mode, captured' = captured, live' = live, declineAt' = declineAt, stage' = stage,
    task' = task, maxTask' = maxTask, ran' = ran, acc' = acc, declinedAt' = declinedAt,
    alive' = alive, revokedAt' = revokedAt, stageAfterRevoke' = stageAfterRevoke, state' = state,
    published' = published, turns' = turns,
  }

  action step = any { runStage, finish, hostTurn, stutter }

  val taskBound = maxTask <= BOUND
  val noDup = ran.keys().forall(i => ran.get(i) <= 1)
  val noLost = 0.to(N - 1).forall(i => i < stage implies ran.get(i) == 1)
  val sameDecisions = and {
    state == "declined" implies declinedAt == firstDecline(captured, declineAt),
    state == "done" implies firstDecline(captured, declineAt) == NO_DECLINE,
  }
  val sameEnd = (state == "done" or state == "declined") implies acc == expected(captured, declineAt)
  val noStageAfterRevoke = not(stageAfterRevoke)
  val noPublishRevoked = published implies alive
  val safety = and { taskBound, noDup, noLost, sameDecisions, sameEnd, noStageAfterRevoke, noPublishRevoked }
  val safetyButBound = and { noDup, noLost, sameDecisions, sameEnd, noStageAfterRevoke, noPublishRevoked }
  val sliceWitness = not(state == "done" and turns > 0 and published)
}
