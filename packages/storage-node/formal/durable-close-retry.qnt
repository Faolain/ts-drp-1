// Durability E (decision rows 277-280): an interrupted creator close is retried in the same session until it
// succeeds, each of its durable writes committed exactly once, and an in-process storage failure injected "at the
// first native write after the close's scope reaches recovery retention" lands on exactly that write whichever
// thread runs it.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 11.
//
// The close's durable writes, in program order (indices):
//   0 retained   - the close's snapshot scope reaches recovery retention (JS thread, snapshot store).
//   1 membership - the closed membership CAS record (the live journal: since row 200 it runs in the durable worker).
//   2 evidence   - the seal actor's evidence record (JS thread). Its failure is AMBIGUOUS_OUTCOME by design: the
//                  actor cannot know whether the write landed, so it turns terminal and only a reopen resolves it.
//   3 head       - the successor head (JS thread); then the successor is adopted.
// A failed close past staging sets the interrupted-close gate (ordinary admission refused, close-pending) and the
// session's own retry runs the same close again on the same scope: a write already committed is found committed
// (CAS / exact-scope reuse) and not written again.
//
// The fault injector (creator-close-crash-recovery-native, in-process cases): "once" fails the first write after
// write 0 committed; "persistent" keeps failing that same write until the window clears.
//
// Modes (how the injector sees the writes):
//   gate   - the fix: the durable worker pauses each statement until the JS thread's hook decided it
//            (gateDurableWorkerStatements), so the hook sees the writes of both threads in their true order. Holds.
//   jsOnly - the bug as found: the hook patches node:sqlite on the JS thread only, so the worker's membership write
//            escapes it and the fault lands on the evidence write; the actor turns terminal and every retry fails
//            before any write [faultOnTarget, noDeadAttempt]. Persistent: one failure, then dead retries.
//   posted - a fault rule posted to the worker from the JS hook (faultDurableWorkerSql) when write 0 commits: the
//            worker may run the membership write before the rule arrives [faultOnTarget].
//
// Invariants:
//   exactlyOnce     - no write committed twice; an adopted close committed every write exactly once.
//   faultOnTarget   - the injected fault lands only on write 1, the first write after write 0.
//   noDeadAttempt   - every retry reaches the faulted write or completes (none fails before writing anything).
//   noInterruptedWork - no ordinary work is admitted while the interrupted close is pending.
module durableCloseRetry {
  pure val N = 4
  pure val THREAD = ["js", "worker", "js", "js"]
  pure val EVIDENCE = 2
  pure val MAXA = 7

  var mode: str
  var fault: str             // "once" or "persistent"
  var failing: bool          // persistent: the window is still open
  var armDelivered: bool     // posted: the worker has the rule
  var committed: List[int]   // commits per write
  var cursor: int              // the running attempt's next write; -1 when no attempt runs
  var target: int            // the write the fault was decided on; -1 before any
  var actorTerminal: bool
  var pending: bool          // the interrupted-close gate
  var attempts: int
  var failures: int          // injected faults
  var dead: int              // attempts that failed before reaching any write
  var adopted: bool
  var admittedInterrupted: bool

  action initWith(m: str, f: str): bool = all {
    mode' = m, fault' = f, failing' = true, armDelivered' = false, committed' = [0, 0, 0, 0], cursor' = -1,
    target' = -1, actorTerminal' = false, pending' = false, attempts' = 0, failures' = 0, dead' = 0,
    adopted' = false, admittedInterrupted' = false,
  }
  action initMode(m: str): bool = {
    nondet f = Set("once", "persistent").oneOf()
    initWith(m, f)
  }
  action init = initMode("gate")
  action initJsOnly = initMode("jsOnly")
  action initPosted = initMode("posted")

  // The harness's sealEpoch (attempt 1) or the session's own retry (the gate is set, backing off).
  action startAttempt = all {
    not(adopted), cursor == -1, attempts < MAXA, attempts == 0 or pending,
    cursor' = 0, attempts' = attempts + 1,
    mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, committed' = committed,
    target' = target, actorTerminal' = actorTerminal, pending' = pending, failures' = failures, dead' = dead,
    adopted' = adopted, admittedInterrupted' = admittedInterrupted,
  }

  // Whether the injector sees write i now.
  def seen(i: int): bool =
    if (mode == "gate") true
    else if (mode == "jsOnly") THREAD[i] == "js"
    else THREAD[i] == "js" or armDelivered
  def faultHere(i: int): bool =
    committed[0] == 1 and seen(i) and (target == -1 or (fault == "persistent" and failing and target == i))

  // The attempt ends failed: past staging the gate is set (the retry runs on the same scope).
  action failAttempt(isFault: bool, terminal: bool): bool = all {
    cursor' = -1, pending' = true, actorTerminal' = terminal,
    failures' = if (isFault) failures + 1 else failures,
    dead' = if (isFault) dead else dead + 1,
    target' = if (isFault and target == -1) cursor else target,
    mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, committed' = committed,
    attempts' = attempts, adopted' = adopted, admittedInterrupted' = admittedInterrupted,
  }

  // The running attempt reaches write `cursor`.
  action execWrite = all {
    cursor >= 0, cursor < N,
    if (actorTerminal and cursor >= EVIDENCE)
      // The terminal actor refuses at once (AMBIGUOUS_OUTCOME): this attempt writes nothing.
      failAttempt(false, true)
    else if (committed[cursor] >= 1)
      // Committed by an earlier attempt: found (CAS / exact scope), not written again.
      all {
        cursor' = cursor + 1,
        mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, committed' = committed,
        target' = target, actorTerminal' = actorTerminal, pending' = pending, attempts' = attempts,
        failures' = failures, dead' = dead, adopted' = adopted, admittedInterrupted' = admittedInterrupted,
      }
    else if (faultHere(cursor))
      failAttempt(true, cursor == EVIDENCE)
    else
      all {
        committed' = committed.replaceAt(cursor, committed[cursor] + 1), cursor' = cursor + 1,
        mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, target' = target,
        actorTerminal' = actorTerminal, pending' = pending, attempts' = attempts, failures' = failures,
        dead' = dead, adopted' = adopted, admittedInterrupted' = admittedInterrupted,
      },
  }

  // All writes done: the successor is adopted and the gate retires with the closed registration.
  action adopt = all {
    cursor == N,
    cursor' = -1, adopted' = true, pending' = false,
    mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, committed' = committed,
    target' = target, actorTerminal' = actorTerminal, attempts' = attempts, failures' = failures, dead' = dead,
    admittedInterrupted' = admittedInterrupted,
  }

  // posted: the rule reaches the worker (any time after write 0 committed).
  action deliverArm = all {
    mode == "posted", committed[0] == 1, not(armDelivered),
    armDelivered' = true,
    mode' = mode, fault' = fault, failing' = failing, committed' = committed, cursor' = cursor, target' = target,
    actorTerminal' = actorTerminal, pending' = pending, attempts' = attempts, failures' = failures, dead' = dead,
    adopted' = adopted, admittedInterrupted' = admittedInterrupted,
  }

  // persistent: the window closes after at least one injected failure.
  action clearFault = all {
    fault == "persistent", failing, failures >= 1,
    failing' = false,
    mode' = mode, fault' = fault, armDelivered' = armDelivered, committed' = committed, cursor' = cursor,
    target' = target, actorTerminal' = actorTerminal, pending' = pending, attempts' = attempts,
    failures' = failures, dead' = dead, adopted' = adopted, admittedInterrupted' = admittedInterrupted,
  }

  // Ordinary work offered (the creator's own issue, a member's append): refused while the gate is set.
  action offer = all {
    attempts >= 1, not(adopted),
    admittedInterrupted' = (admittedInterrupted or (not(pending) and failures + dead >= 1)),
    mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, committed' = committed,
    cursor' = cursor, target' = target, actorTerminal' = actorTerminal, pending' = pending, attempts' = attempts,
    failures' = failures, dead' = dead, adopted' = adopted,
  }

  action stutter = all {
    mode' = mode, fault' = fault, failing' = failing, armDelivered' = armDelivered, committed' = committed,
    cursor' = cursor, target' = target, actorTerminal' = actorTerminal, pending' = pending, attempts' = attempts,
    failures' = failures, dead' = dead, adopted' = adopted, admittedInterrupted' = admittedInterrupted,
  }

  action step = any { startAttempt, execWrite, adopt, deliverArm, clearFault, offer, stutter }

  val exactlyOnce =
    0.to(N - 1).forall(i => committed[i] <= 1) and (adopted implies 0.to(N - 1).forall(i => committed[i] == 1))
  val faultOnTarget = target == -1 or target == 1
  val noDeadAttempt = dead == 0
  val noInterruptedWork = not(admittedInterrupted)
  val safety = exactlyOnce and faultOnTarget and noDeadAttempt and noInterruptedWork

  val retriedWitness = adopted and failures >= 1
  val persistentWitness = adopted and fault == "persistent" and failures >= 3

  // Drives attempts until adoption or the bound: each attempt runs its writes to the end.
  action writeOrIdle = if (cursor >= 0 and cursor < N) execWrite else stutter
  action attemptToEnd = startAttempt.then(writeOrIdle).then(writeOrIdle).then(writeOrIdle).then(writeOrIdle)

  run gateOnceTest =
    initWith("gate", "once").then(attemptToEnd)
      .then(all { target == 1, failures == 1, pending, not(actorTerminal), committed == [1, 0, 0, 0], stutter })
      .then(startAttempt).then(execWrite).then(execWrite).then(execWrite).then(execWrite).then(adopt)
      .expect(adopted and committed == [1, 1, 1, 1] and failures == 1 and safety)
  run gatePersistentTest =
    initWith("gate", "persistent").then(attemptToEnd).then(attemptToEnd).then(attemptToEnd)
      .then(all { failures == 3, dead == 0, stutter }).then(clearFault)
      .then(startAttempt).then(execWrite).then(execWrite).then(execWrite).then(execWrite).then(adopt)
      .expect(adopted and failures == 3 and committed == [1, 1, 1, 1] and safety)
  run gateRefusesWorkTest =
    initWith("gate", "once").then(attemptToEnd).then(offer).expect(pending and noInterruptedWork)
  // The bug as found: the fault lands on the evidence write, the actor is terminal, the retry is dead.
  run jsOnlyStuckTest =
    initWith("jsOnly", "persistent").then(attemptToEnd).then(attemptToEnd)
      .then(all { target == EVIDENCE, actorTerminal, committed == [1, 1, 0, 0], stutter })
      .then(startAttempt).then(execWrite).then(execWrite).then(execWrite)
      .expect(failures == 1 and dead == 2 and pending and not(adopted) and not(faultOnTarget) and not(noDeadAttempt))
  run postedEscapesTest =
    initWith("posted", "once").then(startAttempt).then(execWrite).then(execWrite).then(execWrite)
      .expect(target == EVIDENCE and not(faultOnTarget))
}
