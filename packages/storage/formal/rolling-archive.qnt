// MODEL: a creator archive that deletes its oldest epochs to stay within its budget
// (packages/storage-node/src/archive.ts and packages/storage-browser/src/archive.ts, whenFull "delete-oldest"),
// against the messages, closes, readers and crashes that go on meanwhile.
//
// An archived epoch weighs what its messages weigh, 1 to MAX units; the next epoch's fence weighs FENCE. Before a
// message is signed the archive promises, durably, the space for the epoch with that message and for the fence.
// If that does not fit, the same transaction deletes the oldest epochs it has to. A background trim deletes ahead
// of need. A close appends the epoch in steps (begin, write, commit) and then reads that newest epoch once more to
// adopt its successor, again after a crash if it has to. Each action is one durable transaction; the process can
// die between any two. A reader reads a fixed range of pages, and nothing is deleted while it is open.
//
// The budget is the least the store allows: the newest epoch, the open one and the next fence always fit.
//
// Invariants:
//   noGap        exactly the epochs from the oldest kept one to the newest are stored;
//   withinBudget what is stored and what is promised fit the budget;
//   promiseKept  the open epoch's accepted messages and the next fence are covered by the promise;
//   newestKept   the newest epoch is stored, so an interrupted close can always finish;
//   readerServed an open reader finds every page of its range;
//   neverStops   no message and no close is ever refused for want of space.
// Variants:
//   deletesNewest  may delete the newest epoch too;
//   splitDeletion  deletes an epoch's pages in one transaction and notes it in another;
//   underReader    deletes while a reader is open;
//   breaksPromise  makes room for the archive's epochs only, forgetting what it promised;
//   tooSmall       accepts a budget one unit below the least.
module rollingArchive {
  pure val MAX = 2
  pure val FENCE = 1
  pure val LEAST = 5            // newest epoch (2) + open epoch (2) + fence (1)
  pure val HEADROOM = 1
  pure val MAX_EPOCH = 4
  pure def epochs(first: int, last: int): Set[int] = 0.to(5).filter(e => first <= e and e <= last)
  type Mutants = { deletesNewest: bool, splitDeletion: bool, underReader: bool, breaksPromise: bool, tooSmall: bool }
  pure val SOUND: Mutants =
    { deletesNewest: false, splitDeletion: false, underReader: false, breaksPromise: false, tooSmall: false }

  // Durable.
  var closed: int                 // archived epochs: 0 to closed - 1
  var kept: int                 // the oldest epoch the archive says it keeps
  var stored: Set[int]          // the epochs whose pages are there
  var weight: int -> int
  var rows: int                 // accepted units of the open epoch
  var promise: int
  var phase: str                // "open" | "writing" | "written" | "archived" (its successor not adopted yet)
  // This process.
  var reserved: int             // the message whose space is promised and which is not signed yet
  var reader: { open: bool, first: int, end: int }
  // Observations.
  var stopped: bool
  var lost: bool
  var mutants: Mutants

  pure def max(a: int, b: int): int = if (a > b) a else b
  def budget: int = if (mutants.tooSmall) LEAST - 1 else LEAST
  def weightFrom(first: int): int = stored.filter(e => e >= first).fold(0, (sum, e) => sum + weight.get(e))
  def deletable: int = if (mutants.deletesNewest) closed else max(closed - 1, 0)
  def blocked: bool = reader.open and not(mutants.underReader)
  def counted(need: int): int = if (mutants.breaksPromise) 0 else need
  def fits(first: int, need: int): bool = weightFrom(first) + counted(need) <= budget

  action initWith(mu: Mutants): bool = all {
    closed' = 0, kept' = 0, stored' = Set(), weight' = 0.to(MAX_EPOCH).mapBy(_ => 0), rows' = 0, promise' = FENCE,
    phase' = "open", reserved' = 0, reader' = { open: false, first: 0, end: 0 }, stopped' = false, lost' = false,
    mutants' = mu,
  }
  action init = initWith(SOUND)
  action initDeletesNewest = initWith({ ...SOUND, deletesNewest: true })
  action initSplitDeletion = initWith({ ...SOUND, splitDeletion: true })
  action initUnderReader = initWith({ ...SOUND, underReader: true })
  action initBreaksPromise = initWith({ ...SOUND, breaksPromise: true })
  action initTooSmall = initWith({ ...SOUND, tooSmall: true })

  action same = all { reader' = reader, lost' = lost, mutants' = mutants }
  // Deletes every epoch before `first`.
  action deleteBefore(first: int): bool = all {
    stored' = stored.filter(e => e >= first), kept' = if (mutants.splitDeletion) kept else first, weight' = weight,
  }

  action reserveFor(m: int): bool = all {
    phase == "open", reserved == 0, rows + m <= MAX, closed <= MAX_EPOCH, closed' = closed, rows' = rows, phase' = phase,
    same,
    val need = max(promise, rows + m + FENCE)
    val enough = epochs(kept, deletable).filter(first => fits(first, need))
    if (enough == Set()) all {
      // Nothing left to delete: the room has stopped for good.
      stopped' = true, deleteBefore(kept), promise' = promise, reserved' = 0,
    } else {
      val first = enough.fold(deletable, (least, e) => if (e < least) e else least)
      all {
        first == kept or not(blocked),
        deleteBefore(first), promise' = need, reserved' = m, stopped' = stopped,
      }
    },
  }
  action reserve = {
    nondet m = 1.to(MAX).oneOf()
    reserveFor(m)
  }
  action sign: bool = all {
    reserved > 0, rows' = rows + reserved, reserved' = 0, closed' = closed, kept' = kept, stored' = stored,
    weight' = weight, promise' = promise, phase' = phase, stopped' = stopped, same,
  }
  // The archive's own background deletion, one epoch at a time.
  action trim: bool = all {
    kept < deletable, not(blocked), weightFrom(kept) + counted(promise) > budget - HEADROOM,
    deleteBefore(kept + 1), closed' = closed, rows' = rows, promise' = promise, phase' = phase, reserved' = reserved,
    stopped' = stopped, same,
  }
  // splitDeletion: the second transaction.
  action noteDeletion: bool = all {
    mutants.splitDeletion, kept < closed, not(stored.contains(kept)), kept' = kept + 1, stored' = stored,
    weight' = weight, closed' = closed, rows' = rows, promise' = promise, phase' = phase, reserved' = reserved,
    stopped' = stopped, same,
  }
  action advance(before: str, after: str): bool = all {
    phase == before, reserved == 0, phase' = after, closed' = closed, kept' = kept, stored' = stored, weight' = weight,
    rows' = rows, promise' = promise, reserved' = 0, stopped' = stopped, same,
  }
  action begin = all { rows > 0, closed <= MAX_EPOCH, advance("open", "writing") }
  action write = advance("writing", "written")
  // The messages' space turns from promised into stored; the next fence's stays promised.
  action commit: bool = all {
    phase == "written", not(blocked), phase' = "archived", stored' = stored.union(Set(closed)),
    weight' = weight.set(closed, rows), closed' = closed + 1, kept' = kept, rows' = 0, promise' = promise - rows,
    reserved' = 0, stopped' = stopped, same,
  }
  action adopt: bool = all {
    phase == "archived", phase' = "open", lost' = (lost or not(stored.contains(closed - 1))), closed' = closed,
    kept' = kept, stored' = stored, weight' = weight, rows' = rows, promise' = promise, reserved' = 0,
    stopped' = stopped, reader' = reader, mutants' = mutants,
  }
  action setReader(view: { open: bool, first: int, end: int }): bool = all {
    reader' = view, closed' = closed, kept' = kept, stored' = stored, weight' = weight, rows' = rows,
    promise' = promise, phase' = phase, reserved' = reserved, stopped' = stopped, lost' = lost, mutants' = mutants,
  }
  action openReader = all { not(reader.open), closed > 0, setReader({ open: true, first: kept, end: closed }) }
  action closeReader = all { reader.open, setReader({ open: false, first: 0, end: 0 }) }
  // The process dies: everything durable stays, a promise included.
  action crash: bool = all {
    reader' = { open: false, first: 0, end: 0 }, reserved' = 0, closed' = closed, kept' = kept, stored' = stored,
    weight' = weight, rows' = rows, promise' = promise, phase' = phase, stopped' = stopped, lost' = lost,
    mutants' = mutants,
  }
  action step = any {
    reserve, sign, trim, noteDeletion, begin, write, commit, adopt, openReader, closeReader, crash,
  }

  val noGap = stored == epochs(kept, closed - 1)
  val withinBudget = weightFrom(kept) + promise <= budget
  val promiseKept = rows + FENCE <= promise
  val newestKept = not(lost) and (closed == 0 or stored.contains(closed - 1))
  val readerServed = reader.open implies epochs(reader.first, reader.end - 1).subseteq(stored)
  val neverStops = not(stopped)
  val safety = and { noGap, withinBudget, promiseKept, newestKept, readerServed, neverStops }

  // One epoch of `m` units, closed and adopted.
  run epochOf(m: int): bool =
    reserveFor(m).then(sign).then(begin).then(write).then(commit).then(adopt)

  run goesOnPastItsBudgetTest =
    init.then(5.reps(_ => epochOf(2))).expect(and { safety, closed == 5, kept == 3 })
  run messageDeletesWhatItNeedsTest =
    init.then(epochOf(2)).then(epochOf(2)).expect(kept == 0)
      .then(reserveFor(1)).expect(and { safety, kept == 1, promise == 2 })
  run crashInsideACloseTest =
    init.then(epochOf(2)).then(reserveFor(2)).then(sign).then(begin).then(crash).then(write).then(commit).then(crash)
      .then(trim).then(adopt).expect(and { safety, closed == 2, kept == 1 })
  run abandonedPromiseTest =
    init.then(epochOf(2)).then(reserveFor(2)).then(crash).expect(and { safety, promise == 3, rows == 0 })
      .then(reserveFor(1)).then(sign).expect(safety)
  run readerHoldsDeletionTest =
    init.then(epochOf(2)).then(epochOf(2)).then(openReader).expect(readerServed)
      .then(reserveFor(1)).fail()
  run splitDeletionLeavesAGapTest =
    initSplitDeletion.then(epochOf(2)).then(epochOf(2)).then(trim).then(crash).expect(not(noGap))
}
