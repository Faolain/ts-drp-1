// -*- mode: Bluespec; -*-
// Copies of a row waiting in a busy creator's input queue.
//
// Peers re-offer every row the creator has not admitted. The queue is bounded (SLOTS). A copy whose exact
// bytes (signature included) are already waiting joins that job and takes no slot; its entry leaves when the
// job's check begins, or when the job ends without one (a failed barrier). Row 0's forged copy (kind 1) has
// the same content and a bad signature.
//
// Modes: sound; everyCopy (the old rule: each copy takes a slot); byContent (copies are matched without
// their signature: a forged copy stands in for the genuine row); entryKept (the entry stays after a job
// that ended without a check: every later copy is dropped).
module creatorArrivalCopies {
  pure val SLOTS = 3
  pure val ROWS = Set(0, 1, 2)
  // A copy is its row and whether it is forged. Only row 0 is ever forged.
  type Copy = { row: int, forged: bool }
  type Mode = { everyCopy: bool, byContent: bool, entryKept: bool }
  pure val SOUND: Mode = { everyCopy: false, byContent: false, entryKept: false }
  pure val COPIES: Set[Copy] = Set({ row: 0, forged: true }, { row: 0, forged: false },
    { row: 1, forged: false }, { row: 2, forged: false })

  var mode: Mode
  var queue: List[Copy]
  var entries: Set[Copy]
  var admitted: Set[int]
  // A genuine copy was turned away because every slot was taken, while the queue held a repeat.
  var crowdedOut: bool
  // A genuine copy joined although no genuine copy of its row was waiting.
  var swallowed: bool

  action start(m: Mode): bool = all {
    mode' = m, queue' = [], entries' = Set(), admitted' = Set(), crowdedOut' = false, swallowed' = false,
  }
  action init = start(SOUND)
  action initEveryCopy = start({ ...SOUND, everyCopy: true })
  action initByContent = start({ ...SOUND, byContent: true })
  action initEntryKept = start({ ...SOUND, entryKept: true })

  def waits(c: Copy): bool = queue.indices().exists(i => queue[i] == c)
  def repeats: bool = queue.indices().exists(i => queue.indices().exists(j => i != j and queue[i] == queue[j]))
  def joins(c: Copy): bool =
    not(mode.everyCopy) and entries.exists(e => if (mode.byContent) e.row == c.row else e == c)

  action arrive(c: Copy): bool = all {
    not(admitted.contains(c.row)),
    mode' = mode, admitted' = admitted,
    if (joins(c)) all {
      queue' = queue, entries' = entries, crowdedOut' = crowdedOut,
      swallowed' = (swallowed or (not(c.forged) and not(waits(c)))),
    } else if (queue.length() >= SLOTS) all {
      queue' = queue, entries' = entries, swallowed' = swallowed,
      crowdedOut' = (crowdedOut or (not(c.forged) and repeats)),
    } else all {
      queue' = queue.append(c), entries' = entries.union(Set(c)),
      crowdedOut' = crowdedOut, swallowed' = swallowed,
    }
  }

  // The head job's check: a genuine row is admitted, a forged one refused.
  action check = all {
    queue.length() > 0,
    admitted' = if (queue.head().forged) admitted else admitted.union(Set(queue.head().row)),
    entries' = entries.exclude(Set(queue.head())),
    queue' = queue.tail(),
    mode' = mode, crowdedOut' = crowdedOut, swallowed' = swallowed,
  }

  // The head job ends without a check.
  action endUnchecked = all {
    queue.length() > 0,
    entries' = if (mode.entryKept) entries else entries.exclude(Set(queue.head())),
    queue' = queue.tail(),
    mode' = mode, admitted' = admitted, crowdedOut' = crowdedOut, swallowed' = swallowed,
  }

  action step = any {
    { nondet c = COPIES.oneOf() arrive(c) },
    check,
    endUnchecked,
  }

  // Repeats never crowd out a genuine row.
  val noCrowding = not(crowdedOut)
  // A genuine copy joins only a genuine copy of its row that is still waiting.
  val noSwallow = not(swallowed)
  // The queue stays bounded.
  val bounded = queue.length() <= SLOTS
  val all_ = noCrowding and noSwallow and bounded

  pure val GENUINE: Copy = { row: 0, forged: false }
  pure val FORGED: Copy = { row: 0, forged: true }
  run joinTest = init.then(3.reps(_ => arrive(GENUINE))).then(all {
    assert(queue.length() == 1), arrive({ row: 1, forged: false }) }).expect(queue.length() == 2 and all_)
  run forgedFirstTest = init.then(arrive(FORGED)).then(arrive(GENUINE)).then(check).then(check)
    .expect(admitted.contains(0) and all_)
  run failedThenAgainTest = init.then(arrive(GENUINE)).then(endUnchecked).then(arrive(GENUINE)).then(check)
    .expect(admitted.contains(0) and all_)
}
