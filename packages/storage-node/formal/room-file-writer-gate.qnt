// Who waits for whom among the in-process writers of one room database (src/internal/room-database.ts).
//
// All owners of a room write one file (the "room" file). An owner's write also takes its owner's lock file, always in
// the order ahe < issuance < journal < signing < room. Some hold what they took across awaits: an issue across its
// signature, a read reservation (its owner's lock only) across its reader's work, a retirement across its sections.
// Whoever holds registers with the in-process gate (native-writer-gate-wakeup.qnt models one file's waits and their
// budget; here the budget is left out, so a wait that only the budget could end shows as a deadlock).
//
// The steps kept apart: each stage of a write (the files it takes in one frame, once the gate shows all of them free),
// and the release. A synchronous frame is one step.
//
// Modes:
//   together     - an issue takes and registers its lock and the room file in one frame. A write waits for its lock and
//                  the room file together, holding neither; one that holds a lock already (a journal control's birth, the
//                  single-commit coordinator, a retirement) waits for the room file, which comes last. Holds.
//   unregistered - before: the issue registered its lock only. Another owner's write sees a free room file and
//                  begins under the issue's reservation, sleeping the thread the signature needs [threadNeverSleeps].
//   selfWait     - the issue looks at the gate again before its own commit, and finds itself [noDeadlock].
//   roomFirst    - a retirement takes the room file before the owners' locks, against a birth that holds the journal's
//                  lock and waits for the room file [noDeadlock].
//
// Invariants:
//   threadNeverSleeps - no write begins while another in-process connection holds the room file's reservation.
//   exclusive         - no two hold one file.
//   noDeadlock        - no group of waiters in which each waits for a file that one of the group holds.
//   roomIsLast        - nobody waits while it holds the room file.
// Temporal: everyWriteEnds - every operation ends.
//
// Exhaustive (quint verify --backend tlc, on a copy without the runs and the violating inits, which QNT409 refuses):
// together keeps safety and everyWriteEnds over its whole state space, 697,659 distinct states, depth 20;
// unregistered, selfWait and roomFirst each violate safety.
module roomFileWriterGate {
  pure val OWNERS = Set("ahe", "issuance", "journal", "signing")
  pure val ROOM = "room"
  pure val ISSUES = Set("issue A", "issue B")
  pure val ACTORS = ISSUES.union(Set("ahe write", "journal write", "signing write", "journal birth",
    "snapshot write", "coordinator", "issuance reservation", "journal reservation", "retirement"))
  // These keep what they took last until a later frame; the others write and release within the frame of that take.
  pure val ACROSS = ISSUES.union(Set("issuance reservation", "journal reservation", "retirement"))

  // The files an operation takes, stage by stage; it keeps them all until it ends.
  pure def stages(m: str, a: str): List[Set[str]] =
    if (ISSUES.contains(a)) (if (m == "selfWait") [Set("issuance", ROOM), Set(ROOM)] else [Set("issuance", ROOM)])
    else if (a == "ahe write") [Set("ahe", ROOM)]
    else if (a == "journal write") [Set("journal", ROOM)]
    else if (a == "signing write") [Set("signing", ROOM)] // the rule its stores must follow too (issue #53)
    else if (a == "journal birth") [Set("journal"), Set(ROOM)]
    else if (a == "snapshot write") [Set(ROOM)]
    else if (a == "coordinator") [Set("issuance", "journal"), Set(ROOM)]
    else if (a == "issuance reservation") [Set("issuance")]
    else if (a == "journal reservation") [Set("journal")]
    else if (m == "roomFirst") [Set(ROOM), OWNERS]
    else [OWNERS, Set(ROOM)]

  var mode: str
  var state: str -> str       // "idle", "waiting", "holding", "ended" or "slept"
  var stage: str -> int       // stages taken
  var held: str -> Set[str]   // files whose native reservation it has

  action initWith(m: str): bool = all {
    mode' = m,
    state' = ACTORS.mapBy(_ => "idle"),
    stage' = ACTORS.mapBy(_ => 0),
    held' = ACTORS.mapBy(_ => Set()),
  }
  action init = initWith("together")
  action initUnregistered = initWith("unregistered")
  action initSelfWait = initWith("selfWait")
  action initRoomFirst = initWith("roomFirst")

  // What the gate shows. It counts holders and does not know who asks.
  def registered(a: str): Set[str] =
    if (mode == "unregistered" and ISSUES.contains(a)) held.get(a).exclude(Set(ROOM)) else held.get(a)
  val gate = ACTORS.map(a => registered(a)).flatten()
  def needs(a: str): Set[str] = stages(mode, a)[stage.get(a)]
  def staged(a: str): bool = stage.get(a) < stages(mode, a).length()

  action enter(a: str, s: str): bool =
    all { state' = state.set(a, s), stage' = stage, held' = held, mode' = mode }

  // One frame: look at every file of the next stage; wait, or take them all.
  action take(a: str): bool = all {
    Set("idle", "waiting", "holding").contains(state.get(a)), staged(a),
    val busy = needs(a).intersect(gate) != Set()
    val taken = ACTORS.exclude(Set(a)).exists(b => held.get(b).intersect(needs(a)) != Set())
    val last = stage.get(a) + 1 == stages(mode, a).length()
    if (busy) all { state.get(a) != "waiting", enter(a, "waiting") }
    else if (taken) enter(a, "slept")
    else all {
      state' = state.set(a, if (last and not(ACROSS.contains(a))) "ended" else "holding"),
      held' = held.set(a, if (last and not(ACROSS.contains(a))) Set() else held.get(a).union(needs(a))),
      stage' = stage.set(a, stage.get(a) + 1), mode' = mode,
    },
  }

  // The signature, the reader's work or the retirement's sections are done: release everything.
  action finish(a: str): bool = all {
    state.get(a) == "holding", not(staged(a)),
    state' = state.set(a, "ended"), held' = held.set(a, Set()), stage' = stage, mode' = mode,
  }

  // Everything is over: the only state in which nothing is left to do.
  action rest = all {
    ACTORS.forall(a => Set("ended", "slept").contains(state.get(a))),
    state' = state, stage' = stage, held' = held, mode' = mode,
  }

  action step = {
    nondet a = ACTORS.oneOf()
    any { take(a), finish(a), rest }
  }

  def those(s: str): Set[str] = ACTORS.filter(a => state.get(a) == s)

  val threadNeverSleeps = those("slept") == Set()
  val exclusive = tuples(ACTORS, ACTORS).forall(((a, b)) => a == b or held.get(a).intersect(held.get(b)) == Set())
  // The largest such group: drop whoever waits for nobody in it, once per actor (each round drops one or changes nothing).
  val stuck = ACTORS.fold(those("waiting"), (group, _) =>
    group.filter(a => group.exists(b => registered(b).intersect(needs(a)) != Set())))
  val noDeadlock = stuck == Set()
  val roomIsLast = those("waiting").forall(a => not(held.get(a).contains(ROOM)))
  val safety = threadNeverSleeps and exclusive and noDeadlock and roomIsLast

  temporal everyWriteEnds = weakFair(step, (mode, state, stage, held)) implies
    eventually(ACTORS.forall(a => state.get(a) == "ended"))

  val issueHeldWhileOwnersWaitWitness = and {
    ISSUES.exists(a => state.get(a) == "holding"),
    state.get("ahe write") == "waiting", state.get("journal write") == "waiting",
  }
  val waitsHoldingItsLockWitness = those("waiting").exists(a => held.get(a) != Set())
  val lockAndRoomHeldApartWitness = and {
    state.get("journal write") == "waiting", held.get("journal reservation") != Set(),
    ISSUES.exists(a => state.get(a) == "holding"),
  }
  val allEndedWitness = those("ended") == ACTORS

  run ownersWaitForTheSignatureTest = init.then(take("issue A")).then(take("ahe write")).then(take("journal write"))
    .expect(state.get("ahe write") == "waiting" and state.get("journal write") == "waiting" and safety)
    .then(finish("issue A")).then(take("journal write")).then(take("ahe write"))
    .expect(state.get("ahe write") == "ended" and state.get("journal write") == "ended" and safety)
  run otherFileTakenDuringTheWaitTest = init.then(take("journal reservation")).then(take("journal write"))
    .then(take("issue A")).then(finish("journal reservation"))
    .expect(state.get("journal write") == "waiting" and needs("journal write").intersect(gate) == Set(ROOM) and safety)
  run retirementBehindBirthBehindIssueTest = init.then(take("journal birth")).then(take("issue A"))
    .then(take("journal birth")).then(take("retirement"))
    .expect(held.get("journal birth") == Set("journal") and state.get("retirement") == "waiting" and safety)
    .then(finish("issue A")).then(take("journal birth")).then(take("retirement")).then(take("retirement"))
    .expect(held.get("retirement") == OWNERS.union(Set(ROOM)) and safety)
  run unregisteredIssueSleepsTheThreadTest = initUnregistered.then(take("issue A")).then(take("ahe write"))
    .expect(state.get("ahe write") == "slept" and not(threadNeverSleeps))
  run issueWaitsForItselfTest = initSelfWait.then(take("issue A")).then(take("issue A"))
    .expect(state.get("issue A") == "waiting" and not(noDeadlock))
  run roomFirstDeadlocksTest = initRoomFirst.then(take("journal birth")).then(take("retirement"))
    .then(take("journal birth")).then(take("retirement")).expect(not(noDeadlock))
}
