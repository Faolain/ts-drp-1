module backgroundHostTurnUnclamped {
  // Decision row 285: a background walk's host turn (cooperative-work.ts: the slice turn of
  // backgroundCheckpoint, hostTurn behind yieldToHost and runInBackgroundLane, and the resume of a
  // deferral) is taken in the next host task without a timer clamp: Node's setImmediate, else a
  // MessageChannel task, else setTimeout(0) (the scheduleSeedTurn precedent in v3-live.ts).
  //
  // Before: every turn was setTimeout(0). Node clamps it to 1 ms and a browser to 4 ms once nested
  // five deep, so a turn with nothing else ready leaves the thread idle. A creator lull step takes
  // ~45 turns (29 slice turns + 15 host turns, measured in the long-room repro), and a local move
  // made in the step waits for all of it (row 118): ~24% of a 230 ms step was idle at 1x.
  // After: the turn still gives every ready timer and transport callback its task first (Node
  // runs the timers and poll phases between two check phases; a MessageChannel task queues behind
  // every task already queued), so the walk never holds the thread across two slices while host
  // work waits; it only stops leaving the thread idle when nothing is ready.
  //
  // Abstraction (time in units of 0.25 ms): one background step of SLICES slices of SLICE units;
  // after each slice a host turn. Host callbacks (a timer or transport arrival, HOST units each)
  // become ready at any time, up to MAX_HOST of them. One local move waits for the step (row 118:
  // no move runs inside a step); it waits from the step's start to its end.
  //
  //   turn kind      next slice may start when
  //   "immediate"    the ready host callbacks have run (no idle gap)            (the fix)
  //   "clamped"      the ready host callbacks have run AND CLAMP units passed   (before)
  //   "microtask"    at once, ready host callbacks still waiting                (mutant)
  //
  // Properties:
  //   hostServed   - a ready host callback never waits behind more than one background slice.
  //   noIdleInStep - the thread is never idle while the step is unfinished (so the move's wait is
  //                  the step's own work plus host work only).
  //   stepWork     - the step's slices are all run exactly once, in order.
  //   waitBound    - the move's wait never exceeds the step's work plus the host work run inside it.
  // Variants: init (immediate) keeps all; initClamped violates noIdleInStep and waitBound;
  // initMicrotask violates hostServed.
  pure val SLICES = 4
  pure val SLICE = 16       // 4 ms
  pure val HOST = 2         // 0.5 ms per host callback
  pure val MAX_HOST = 3
  pure val CLAMP = 4        // 1 ms (Node setTimeout(0))

  var kind: str
  var now: int
  var done: int             // slices run
  var inSlice: bool         // a slice task is running (atomic)
  var turnAt: int           // when the last turn was taken (start of the gap)
  var ready: int            // host callbacks ready and not run
  var arrived: int
  var hostRun: int          // host callback units run while the step was unfinished
  var slicesSinceReady: int // slices run since the oldest waiting callback became ready
  var idle: int             // idle units while the step was unfinished
  var finishedAt: int       // -1 until the step ends

  action initWith(k: str): bool = all {
    kind' = k, now' = 0, done' = 0, inSlice' = false, turnAt' = 0, ready' = 0, arrived' = 0,
    hostRun' = 0, slicesSinceReady' = 0, idle' = 0, finishedAt' = -1,
  }
  action init = initWith("immediate")
  action initClamped = initWith("clamped")
  action initMicrotask = initWith("microtask")

  // A host callback becomes ready (between tasks: JS runs one task at a time).
  action arrive = all {
    arrived < MAX_HOST,
    arrived' = arrived + 1,
    ready' = ready + 1,
    slicesSinceReady' = if (ready == 0) 0 else slicesSinceReady,
    kind' = kind, now' = now, done' = done, inSlice' = inSlice, turnAt' = turnAt, hostRun' = hostRun,
    idle' = idle, finishedAt' = finishedAt,
  }

  // The host runs one ready callback in its own task (the event loop serves ready host work
  // before the walk's next turn fires, except in the microtask mutant, where no turn is taken).
  action runHost = all {
    ready > 0,
    kind != "microtask" or done == SLICES,
    ready' = ready - 1,
    now' = now + HOST,
    hostRun' = if (done < SLICES) hostRun + HOST else hostRun,
    slicesSinceReady' = 0,
    kind' = kind, done' = done, inSlice' = inSlice, turnAt' = turnAt, arrived' = arrived,
    idle' = idle, finishedAt' = finishedAt,
  }

  // The walk's next slice starts once its turn allows it.
  val gapOver: bool = kind == "microtask" or (ready == 0 and (kind == "immediate" or now >= turnAt + CLAMP or done == 0))
  action runSlice = all {
    done < SLICES,
    gapOver,
    val t = now + SLICE
    all {
      now' = t,
      done' = done + 1,
      turnAt' = t,
      finishedAt' = if (done + 1 == SLICES) t else finishedAt,
    },
    slicesSinceReady' = if (ready > 0) slicesSinceReady + 1 else 0,
    kind' = kind, inSlice' = false, ready' = ready, arrived' = arrived, hostRun' = hostRun, idle' = idle,
  }

  // Nothing is ready and the walk's turn has not fired yet: the thread idles one unit.
  action idleTick = all {
    done < SLICES,
    ready == 0,
    not(gapOver),
    now' = now + 1,
    idle' = idle + 1,
    kind' = kind, done' = done, inSlice' = inSlice, turnAt' = turnAt, ready' = ready, arrived' = arrived,
    hostRun' = hostRun, slicesSinceReady' = slicesSinceReady, finishedAt' = finishedAt,
  }

  action stutter = all {
    done == SLICES, ready == 0,
    kind' = kind, now' = now, done' = done, inSlice' = inSlice, turnAt' = turnAt, ready' = ready,
    arrived' = arrived, hostRun' = hostRun, slicesSinceReady' = slicesSinceReady, idle' = idle,
    finishedAt' = finishedAt,
  }

  action step = any { arrive, runHost, runSlice, idleTick, stutter }

  val hostServed: bool = ready == 0 or slicesSinceReady <= 1
  val noIdleInStep: bool = idle == 0
  val stepWork: bool = done >= 0 and done <= SLICES and (finishedAt == -1 or done == SLICES)
  val waitBound: bool = finishedAt == -1 or finishedAt <= SLICES * SLICE + hostRun
  val safety: bool = hostServed and noIdleInStep and stepWork and waitBound

  // Witnesses (negated: a violation shows the state is reachable).
  val reachedHostInStep: bool = not(hostRun > 0 and finishedAt >= 0)
  val reachedQuietStep: bool = not(finishedAt == SLICES * SLICE)
}
