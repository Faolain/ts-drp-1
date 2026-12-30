// A creator's next epoch, prepared in the generation store before the room's head may move, when a store refuses the
// write that follows or the process dies there.
//
// One adoption, on the generation store (one row per id, each naming the row it is based on) and the room's head
// (a second store):
//   stage   the next epoch is prepared under an id: Complete, based on the row the generation head stands on;
//   begin   the room's head records the change it begins (refused: the attempt ends, the row stays);
//   take    the generation head takes the row: Adopted, its base Superseded (refused: the attempt ends);
//   clean   the clean-up of closed epochs explains every row by the head's lineage, refuses a store with another, and
//           removes what lies before the two rows the head can still roll back to.
// The process may die between any two writes, and the room is opened again from what is stored: a prepared epoch
// is begun and taken before the room admits a move, then the clean-up runs. So every attempt of one epoch prepares the
// same content: that is assumed here, and checked on the disks of tests/creator-refused-head-reopen-native.test.ts.
// Also assumed: one writer (the stores' locks and the session's one adoption), and a prepared epoch written in one
// transaction (every native store's batch), so none is stored half.
//
// Rule under test (packages/node/src/creator-adoption-commit.ts, preparedSuccessor): a retry takes up the row with its
// own base and content that an earlier attempt prepared.
// Mutants: prepareAgain (each retry prepares another row: the rooms that never opened again), freshContent (a retry
// may decide other content, so it finds no row of its own), dropBase (the clean-up also removes the rows the head rolls
// back to).
module creatorRefusedHeadRetry {
  pure val IDS = 1.to(6)
  pure val LAST_EPOCH = 4
  // Finitely many: a refusal and a crash are accidents, not states.
  pure val MAX_REFUSALS = 3
  pure val MAX_CRASHES = 2
  type Row = { state: str, base: int, content: int }
  pure val NONE: Row = { state: "none", base: 0, content: 0 }
  type Mutants = { prepareAgain: bool, freshContent: bool, dropBase: bool }
  pure val SOUND: Mutants = { prepareAgain: false, freshContent: false, dropBase: false }

  var rows: int -> Row
  var current: int         // the row the generation head names
  var epoch: int
  var begun: bool          // the room's head recorded the change and not yet its end
  var at: str              // "closed", "open", "staged", "begun", "taken", "refused"
  var refusals: int
  var crashes: int
  var mutants: Mutants

  def present(id: int): bool = if (id == 0) false else rows.get(id).state != "none"
  val stored = IDS.filter(id => present(id))
  def baseOf(id: int): int = if (id == 0) 0 else rows.get(id).base
  // The content this attempt decides: the epoch's own, however often it is tried.
  val decided = if (mutants.freshContent) 1 + refusals + crashes else 1
  val own = IDS.filter(id =>
    if (rows.get(id).state != "Complete") false
    else if (rows.get(id).base != current) false
    else rows.get(id).content == decided)
  val back = baseOf(current)
  val back2 = baseOf(back)
  val lineage = Set(current, back, back2, baseOf(back2))
  val explained = stored.subseteq(lineage)

  action initWith(mu: Mutants): bool = all {
    rows' = IDS.mapBy(id => if (id == 1) { state: "Adopted", base: 0, content: 0 } else NONE),
    current' = 1, epoch' = 0, begun' = false, at' = "open", refusals' = 0, crashes' = 0, mutants' = mu,
  }
  action init = initWith(SOUND)
  action initPrepareAgain = initWith({ ...SOUND, prepareAgain: true })
  action initFreshContent = initWith({ ...SOUND, freshContent: true })
  action initDropBase = initWith({ ...SOUND, dropBase: true })

  action accidents: bool = all { refusals' = refusals, crashes' = crashes, mutants' = mutants }
  action stores: bool = all { rows' = rows, current' = current, epoch' = epoch, begun' = begun }

  action stage: bool = all {
    at == "open", epoch < LAST_EPOCH, at' = "staged",
    if (own != Set() and not(mutants.prepareAgain)) rows' = rows
    else {
      nondet id = IDS.filter(other => not(present(other))).oneOf()
      rows' = rows.set(id, { state: "Complete", base: current, content: decided })
    },
    current' = current, epoch' = epoch, begun' = begun, accidents,
  }
  action begin: bool = all {
    at == "staged", at' = "begun", begun' = true, rows' = rows, current' = current, epoch' = epoch, accidents,
  }
  // The generation head takes a row prepared on it: this attempt's, or after a crash the one the open finds.
  action take: bool = all {
    at == "begun",
    val prepared = IDS.filter(id => rows.get(id).state == "Complete" and rows.get(id).base == current)
    all {
      prepared != Set(),
      nondet id = prepared.oneOf()
      all {
        rows' = rows.setBy(id, row => { ...row, state: "Adopted" }).setBy(current, row => { ...row, state: "Superseded" }),
        current' = id,
      },
    },
    epoch' = epoch + 1, at' = "taken", begun' = begun, accidents,
  }
  action clean: bool = all {
    at == "taken", begun' = false,
    val kept = if (mutants.dropBase) Set(current) else Set(current, back, back2)
    if (explained) all {
      rows' = IDS.mapBy(id =>
        if (not(kept.contains(id))) NONE
        else if (id == back2) { ...rows.get(id), base: 0 }
        else rows.get(id)),
      at' = "open",
    } else all { rows' = rows, at' = "refused" },
    current' = current, epoch' = epoch, accidents,
  }
  // A store refuses a write: the attempt ends and the open room tries again; past the room's head it is a pending
  // change, which only an open finishes.
  action refuse: bool = all {
    refusals < MAX_REFUSALS, refusals' = refusals + 1, crashes' = crashes, mutants' = mutants, stores,
    at' = if (at == "staged") "open" else if (at == "begun") "closed" else "never",
    if (at == "staged") true else at == "begun",
  }
  action crash: bool = all {
    if (at == "refused") false else at != "closed",
    crashes < MAX_CRASHES, crashes' = crashes + 1, refusals' = refusals, mutants' = mutants, stores, at' = "closed",
  }
  action open: bool = all {
    at == "closed", stores, accidents,
    // An epoch found prepared on the head is begun (again) before anything else; then the clean-up runs again.
    val prepared = IDS.exists(id => rows.get(id).state == "Complete" and rows.get(id).base == current)
    at' = if (prepared) "staged" else if (epoch > 0) "taken" else "open",
  }
  action keep: bool = all { at' = at, stores, accidents }
  action step = any { stage, begin, take, clean, refuse, crash, open }

  // A room whose accepted moves are intact always opens and goes on.
  val alwaysOpens = at != "refused"
  // No attempt leaves a second prepared epoch behind.
  val onePrepared = IDS.filter(id => rows.get(id).state == "Complete").size() <= 1
  // The clean-up removes neither the head's row nor the two it rolls back to.
  val referencedStays =
    if (not(present(current))) false else if (back == 0) true
    else if (not(present(back))) false else if (back2 == 0) true else present(back2)
  val safety = if (not(alwaysOpens)) false else if (not(onePrepared)) false else referencedStays

  // Witnesses the holding run must reach.
  val neverRetried = not(epoch > 0 and refusals > 1)
  val neverReopened = not(epoch > 0 and crashes > 1 and at == "open")
  val neverFinished = epoch < LAST_EPOCH

  // One whole adoption.
  run adopt = init.then(stage).then(begin).then(take).then(clean)
  run rollTest = adopt.then(stage).then(begin).then(take).then(clean).then(stage).then(begin).then(take)
    .then(all { assert(stored.size() == 4), clean })
    .then(all { assert(safety and stored.size() == 3 and epoch == 3), keep })
  run refusedTwiceTest = init.then(stage).then(refuse).then(stage).then(refuse).then(stage)
    .then(all { assert(stored.size() == 2), begin }).then(take).then(clean)
    .then(all { assert(safety and at == "open"), keep })
  run crashAfterStageTest = init.then(stage).then(crash).then(open)
    .then(all { assert(at == "staged" and stored.size() == 2), begin }).then(take).then(clean)
    .then(all { assert(safety and at == "open" and epoch == 1), keep })
  run crashAfterBeginTest = init.then(stage).then(begin).then(crash).then(open)
    .then(all { assert(at == "staged" and begun), begin }).then(take).then(crash).then(open).then(clean)
    .then(all { assert(safety and epoch == 1 and not(begun)), keep })
  // The recovery's own write of the room's head is refused as well.
  run refusedRecoveryTest = init.then(stage).then(crash).then(open).then(refuse).then(stage)
    .then(all { assert(stored.size() == 2), begin }).then(take).then(clean)
    .then(all { assert(safety and at == "open"), keep })
  run prepareAgainBrokenTest = initPrepareAgain.then(stage).then(refuse).then(stage).then(begin).then(take).then(clean)
    .then(all { assert(not(alwaysOpens)), keep })
  run freshContentBrokenTest = initFreshContent.then(stage).then(refuse).then(stage).then(begin).then(take).then(clean)
    .then(all { assert(not(alwaysOpens)), keep })
  run dropBaseBrokenTest = initDropBase.then(stage).then(begin).then(take).then(clean)
    .then(all { assert(not(referencedStays)), keep })
}
