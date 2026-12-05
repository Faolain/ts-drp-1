// fix/replay-queue-yield (rows 246-249). The creator's retained-replay reads (v3-live.ts republishRetained
// `read`) are jobs on the plane's registration FIFO: each stream (one retained publication: a targeted
// answer or a broadcast round) enqueues one read, waits for its reply, sends the row, then enqueues its
// next read. A FIFO job starts when its predecessor settles (predecessor.then(task)), and node:sqlite
// answers in the caller's task, so before the fix every job queued behind another ran in the same host
// turn. A burst (streams parked on a seal's closing phase and resumed together, or several targets asking
// at once) made one host turn do every queued job: creator-seal-adopt-host-turn-native's first seal saw
// ~1,000 retained-read statements in one turn on top of the seal's own (1,815 against its 1,600 bound).
//
// The fix: a read job, once it holds its FIFO turn, first yields a host turn (yieldToHost), and only then
// checks the read phase and takes native custody. Only a job that may proceed to custody yields: a phase
// already closing at entry pauses at once (no turn, no custody), so a seal's FIFO drain does not wait a
// turn per queued read. (Unavailable and retired phases refuse the same way; they are terminal refusals
// with no custody and are not modelled. Diag 12-05: refused retained queries that still spent a turn
// each stretched an adoption from 12-18 host turns to 571 and 7,227.) The model keeps the FIFO, the streams, the closing phase
// (a closing phase pauses a job before custody; the stream re-enqueues the same read after the phase ends)
// and host turns, and checks that the yielding queue serves the same replies in the same order as the
// unbounded one (each stream's replies are its reads in order, none lost or repeated; the FIFO serves
// jobs in their enqueue order), takes no custody while closing, and runs at most one job per host turn.
//
// Steps: `step` is the fix; `todayStep` is the pre-fix queue (it keeps every order invariant and breaks
// only the turn bound); each `broken*` step removes one guard of the fix.
module retainedReplayReadTurns {
  pure val STREAMS = Set(1, 2, 3)
  pure val ROWS = 2           // reads per stream (row reads of its replay)
  pure val MAX_CLOSES = 2     // seal closing phases in one run
  pure val TURN_BOUND = 1     // retained read jobs per host turn
  pure val JOBS = tuples(STREAMS, 0.to(ROWS - 1))

  type Job = (int, int)       // (stream, read index)
  type Mutants = {
    noYield: bool,           // pre-fix: a job runs in the turn its predecessor settled in
    dropJob: bool,           // a job leaves the FIFO and its stream moves on without a reply
    reorder: bool,           // a yielded job other than the FIFO head runs first
    duplicate: bool,         // a served job's stream does not move to its next read
    checkBeforeYield: bool,  // the phase is checked only before the yield, custody taken after it
    yieldAlways: bool,       // a job yields even when its phase already refuses custody
  }
  pure val FIX: Mutants = { noYield: false, dropJob: false, reorder: false, duplicate: false, checkBeforeYield: false,
    yieldAlways: false }

  var queue: List[Job]      // the registration FIFO's retained read jobs, head first
  var headState: str        // "idle" | "yielding" (holds its FIFO turn, timer pending) | "ready" (timer fired)
  var nextRead: int -> int  // each stream's next read index
  var queued: Set[int]      // streams with a job in the FIFO
  var parked: List[int]     // streams waiting for the closing phase to end, in await order
  var phase: str            // "open" | "closing"
  var closes: int
  var served: List[Job]     // replies, in service order
  var enqAt: Job -> int     // when each job was (last) enqueued
  var servedAt: Job -> int  // when each job was served (-1: not yet)
  var clock: int
  var turnJobs: int         // retained read jobs run in the current host turn
  var maxTurnJobs: int
  var custodyWhileClosing: bool
  var turnForRefused: bool  // a job spent a host turn although its phase refused custody at entry

  action init = all {
    queue' = List(),
    headState' = "idle",
    nextRead' = STREAMS.mapBy(_ => 0),
    queued' = Set(),
    parked' = List(),
    phase' = "open",
    closes' = 0,
    served' = List(),
    enqAt' = JOBS.mapBy(_ => -1),
    servedAt' = JOBS.mapBy(_ => -1),
    clock' = 0,
    turnJobs' = 0,
    maxTurnJobs' = 0,
    custodyWhileClosing' = false,
    turnForRefused' = false,
  }

  pure def isParked(p: List[int], s: int): bool = p.indices().exists(k => p[k] == s)

  // A stream with reads left asks for its next one (its previous reply was sent). A closing phase parks
  // it before the FIFO (the `read` loop awaits phase.ready).
  action enqueue(s: int): bool = all {
    nextRead.get(s) < ROWS,
    not(queued.contains(s)),
    not(isParked(parked, s)),
    if (phase == "closing") all {
      parked' = parked.append(s),
      queue' = queue, queued' = queued, enqAt' = enqAt, clock' = clock,
    } else all {
      queue' = queue.append((s, nextRead.get(s))),
      queued' = queued.union(Set(s)),
      enqAt' = enqAt.set((s, nextRead.get(s)), clock),
      clock' = clock + 1,
      parked' = parked,
    },
    headState' = headState, nextRead' = nextRead, phase' = phase, closes' = closes, served' = served,
    servedAt' = servedAt, turnJobs' = turnJobs, maxTurnJobs' = maxTurnJobs, custodyWhileClosing' = custodyWhileClosing,
    turnForRefused' = turnForRefused,
  }

  // Serve job j at queue position k: custody, the read, the reply. The stream moves to its next read.
  action serve(m: Mutants, k: int): bool = {
    val j = queue[k]
    all {
      queue' = queue.slice(0, k).concat(queue.slice(k + 1, queue.length())),
      queued' = queued.exclude(Set(j._1)),
      served' = if (m.dropJob) served else served.append(j),
      servedAt' = if (m.dropJob) servedAt else servedAt.set(j, clock),
      nextRead' = if (m.duplicate) nextRead else nextRead.set(j._1, j._2 + 1),
      clock' = clock + 1,
      turnJobs' = turnJobs + 1,
      maxTurnJobs' = if (turnJobs + 1 > maxTurnJobs) turnJobs + 1 else maxTurnJobs,
      custodyWhileClosing' = (custodyWhileClosing or phase == "closing"),
      headState' = "idle",
      parked' = parked, phase' = phase, closes' = closes, enqAt' = enqAt, turnForRefused' = turnForRefused,
    }
  }

  // The head job sees a closing phase before custody: it leaves the FIFO and its stream parks, keeping
  // the same read index (no reply, no custody).
  action pause: bool = all {
    queue' = queue.tail(),
    queued' = queued.exclude(Set(queue.head()._1)),
    parked' = parked.append(queue.head()._1),
    headState' = "idle",
    nextRead' = nextRead, phase' = phase, closes' = closes, served' = served, enqAt' = enqAt,
    servedAt' = servedAt, clock' = clock, turnJobs' = turnJobs, maxTurnJobs' = maxTurnJobs,
    custodyWhileClosing' = custodyWhileClosing, turnForRefused' = turnForRefused,
  }

  action unchangedQueueSide: bool = all {
    queue' = queue, queued' = queued, parked' = parked, nextRead' = nextRead, served' = served, enqAt' = enqAt,
    servedAt' = servedAt, clock' = clock, custodyWhileClosing' = custodyWhileClosing,
  }

  // The FIFO head takes its turn (its predecessor settled, in this host turn).
  action enter(m: Mutants): bool = all {
    queue.length() > 0,
    headState == "idle",
    if (m.noYield) {
      // Pre-fix: phase check, custody and the read run now, in the predecessor's host turn.
      if (phase == "closing") pause else serve(m, 0)
    } else if (phase == "closing" and not(m.yieldAlways)) pause
    else all {
      headState' = "yielding",
      turnForRefused' = (turnForRefused or phase == "closing"),
      unchangedQueueSide, phase' = phase, closes' = closes, turnJobs' = turnJobs, maxTurnJobs' = maxTurnJobs,
    },
  }

  // The yielded job's timer fired: it resumes at the start of its own host turn and checks the phase
  // there (the fix), then takes custody and reads.
  action resume(m: Mutants): bool = all {
    headState == "ready",
    if (not(m.checkBeforeYield) and phase == "closing") pause
    else if (m.reorder and queue.length() > 1) serve(m, queue.length() - 1)
    else serve(m, 0),
  }

  // A host turn boundary (the event loop's check phase): the turn's job count restarts, and a pending
  // yield timer fires in the new turn.
  action hostTurn: bool = all {
    turnJobs' = 0,
    headState' = if (headState == "yielding") "ready" else headState,
    queue' = queue, queued' = queued, parked' = parked, nextRead' = nextRead, served' = served, enqAt' = enqAt,
    servedAt' = servedAt, clock' = clock, custodyWhileClosing' = custodyWhileClosing, phase' = phase,
    closes' = closes, maxTurnJobs' = maxTurnJobs, turnForRefused' = turnForRefused,
  }

  // The seal sets its closing phase synchronously, in any turn (a yielding head is still in the FIFO).
  action beginClose: bool = all {
    phase == "open",
    closes < MAX_CLOSES,
    phase' = "closing",
    closes' = closes + 1,
    unchangedQueueSide, headState' = headState, turnJobs' = turnJobs, maxTurnJobs' = maxTurnJobs,
    turnForRefused' = turnForRefused,
  }

  // The closing phase ends (sealed or restored): every parked stream resumes in the same microtask drain
  // and enqueues its read, in await order. This is the burst.
  action endClose: bool = all {
    phase == "closing",
    phase' = "open",
    parked' = List(),
    queue' = parked.foldl(queue, (q, s) => q.append((s, nextRead.get(s)))),
    queued' = queued.union(parked.foldl(Set(), (acc, s) => acc.union(Set(s)))),
    enqAt' = parked.indices().fold(enqAt, (acc, k) => acc.set((parked[k], nextRead.get(parked[k])), clock + k)),
    clock' = clock + parked.length(),
    headState' = headState, nextRead' = nextRead, served' = served, servedAt' = servedAt, closes' = closes,
    turnJobs' = turnJobs, maxTurnJobs' = maxTurnJobs, custodyWhileClosing' = custodyWhileClosing,
    turnForRefused' = turnForRefused,
  }

  val allServed = STREAMS.forall(s => nextRead.get(s) == ROWS) and queue.length() == 0

  action finished: bool = all {
    allServed,
    unchangedQueueSide, headState' = headState, phase' = phase, closes' = closes, turnJobs' = turnJobs,
    maxTurnJobs' = maxTurnJobs, turnForRefused' = turnForRefused,
  }

  action stepWith(m: Mutants): bool = any {
    nondet s = oneOf(STREAMS)
    enqueue(s),
    enter(m),
    resume(m),
    hostTurn,
    beginClose,
    endClose,
    finished,
  }

  action step = stepWith(FIX)
  action todayStep = stepWith(FIX.with("noYield", true))
  action brokenUnboundedTurn = todayStep
  action brokenDropJob = stepWith(FIX.with("dropJob", true))
  action brokenReorder = stepWith(FIX.with("reorder", true))
  action brokenDuplicate = stepWith(FIX.with("duplicate", true))
  action brokenCheckBeforeYield = stepWith(FIX.with("checkBeforeYield", true))
  action brokenYieldAlways = stepWith(FIX.with("yieldAlways", true))

  // Each stream's replies are exactly its reads 0..nextRead-1, in order: nothing lost, repeated or reordered.
  val streamRepliesExact = and {
    served.indices().forall(k => served[k]._2 == served.indices().filter(i => i < k and served[i]._1 == served[k]._1).size()),
    STREAMS.forall(s => served.indices().filter(k => served[k]._1 == s).size() == nextRead.get(s)),
  }
  // The FIFO serves jobs in the order they were enqueued, as the unbounded queue does.
  val fifoOrder = JOBS.forall(a => JOBS.forall(b =>
    (servedAt.get(a) >= 0 and servedAt.get(b) >= 0 and enqAt.get(a) < enqAt.get(b)) implies servedAt.get(a) < servedAt.get(b)))
  // No custody (no read, no reply) while a seal's closing phase holds.
  val noCustodyWhileClosing = not(custodyWhileClosing)
  // Bounded work per host turn.
  val boundedTurn = turnJobs <= TURN_BOUND
  // A job whose phase refuses custody at the FIFO head spends no host turn (a seal's or an adoption's
  // FIFO work never waits a turn per refused read).
  val noTurnForRefused = not(turnForRefused)
  val sameReplies = streamRepliesExact and fifoOrder
  val safety = sameReplies and noCustodyWhileClosing and boundedTurn and noTurnForRefused

  // Witnesses (a `hold` check must reach each one): every read served after a seal, the three-stream
  // burst in the FIFO, and a seal closing while the head was yielding.
  val reachedAllServed = allServed and closes > 0 and served.length() == STREAMS.size() * ROWS
  val reachedBurst = queue.length() == STREAMS.size() and closes > 0
  val reachedPauseInsideYield = headState == "ready" and phase == "closing"

  // Deterministic runs.
  run oneStreamTest =
    init
      .then(enqueue(1)).then(enter(FIX)).then(hostTurn).then(resume(FIX))
      .then(enqueue(1)).then(enter(FIX)).then(hostTurn).then(resume(FIX))
      .then(all { assert(served == List((1, 0), (1, 1)) and maxTurnJobs == 1), hostTurn })

  // Three streams parked by a seal resume together; the fix serves them one per host turn, in await order.
  run burstOnePerTurnTest =
    init
      .then(beginClose).then(enqueue(1)).then(enqueue(2)).then(enqueue(3)).then(endClose)
      .then(all { assert(queue == List((1, 0), (2, 0), (3, 0))), enter(FIX) })
      .then(hostTurn).then(resume(FIX)).then(enter(FIX))
      .then(all { assert(headState == "yielding" and turnJobs == 1), hostTurn })
      .then(resume(FIX)).then(enter(FIX)).then(hostTurn).then(resume(FIX))
      .then(all { assert(served == List((1, 0), (2, 0), (3, 0)) and maxTurnJobs == 1 and safety), hostTurn })

  // The same burst on the pre-fix queue: the same replies in the same order, all in one host turn.
  run burstTodayTest =
    init
      .then(beginClose).then(enqueue(1)).then(enqueue(2)).then(enqueue(3)).then(endClose)
      .then(enter(FIX.with("noYield", true))).then(enter(FIX.with("noYield", true))).then(enter(FIX.with("noYield", true)))
      .then(all { assert(served == List((1, 0), (2, 0), (3, 0)) and sameReplies and turnJobs == 3 and not(boundedTurn)), hostTurn })

  // A seal closes while the head is yielding: after its turn the head pauses without custody, and its
  // stream re-reads the same row once the phase ends.
  run pauseInsideYieldTest =
    init
      .then(enqueue(1)).then(enter(FIX)).then(beginClose).then(hostTurn).then(resume(FIX))
      .then(all { assert(served == List() and parked == List(1) and not(custodyWhileClosing)), endClose })
      .then(enter(FIX)).then(hostTurn).then(resume(FIX))
      .then(all { assert(served == List((1, 0)) and safety), hostTurn })

  // A job that reaches the FIFO head while a seal is already closing pauses at once: no host turn, no custody.
  run pauseAtEntryTest =
    init
      .then(enqueue(1)).then(beginClose).then(enter(FIX))
      .then(all { assert(headState == "idle" and parked == List(1) and queue == List() and served == List()), hostTurn })

  // Checking the phase only before the yield takes custody inside the seal's closing phase.
  run checkBeforeYieldTest =
    init
      .then(enqueue(1)).then(enter(FIX.with("checkBeforeYield", true))).then(beginClose).then(hostTurn)
      .then(resume(FIX.with("checkBeforeYield", true)))
      .then(all { assert(custodyWhileClosing and not(noCustodyWhileClosing)), hostTurn })
}
