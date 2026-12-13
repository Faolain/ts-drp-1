module settlementFenceSequence {
  // policy-native "creator moves that overlap a failed close" failed at the overlay tip with "v3 author fence
  // does not match the issuance lineage" (2 of ~13 whole-file runs; caught by diag/pnf-fence-race-20261202,
  // run pnf4-diag-2: the fence read 32 while a 16-move batch was queued; the batch committed at 32 and the
  // fence was handed 33). The retried adoption failed terminally.
  //
  // Abstraction (one author's issuance lineage on one plane):
  //   lineageNext - the store's next author sequence (the lineage). Every local issue commits at `lineageNext` in
  //               its own slot of the plane's issue queue, which is FIFO and runs one slot at a time.
  //   queue     - the slots waiting: own moves (the author's ordinary issues, never held during its own
  //               adoption) and at most one settlement fence.
  //   fence     - the settlement drain's author fence: idle, read (its sequence chosen, not yet queued),
  //               queued, issued (committed), refused (its slot found another position).
  //   fenceRead - pre-fix only: the sequence the drain read for the fence before queueing it.
  //   An author fence's operation names its own sequence (fenceSequence == authorSequence); a slot that
  //   finds a different position refuses it (the native job's check), and the adoption fails.
  //
  // Mode:
  //   readInSlot - the fix: the fence's sequence is read in its own slot, so nothing can commit between the
  //                read and the fence's commit. Pre-fix (false) the drain reads the lineage before queueing,
  //                while own moves already queued or arriving take the positions ahead of it.
  //
  // Properties:
  //   fenceAtItsPosition - every fence that takes its slot carries the sequence of the position it commits
  //                        at (it is never refused for its sequence), under concurrent own moves.
  //   issuedAtOwnSequence - an issued fence was committed at its own sequence.
  //
  // Inits (expected):
  //   init       - the fix: safety holds; moveAheadOfReadFenceWitness is violated (own moves do queue
  //                ahead of a fence after its sequence is chosen, so the property is not vacuous).
  //   initPreFix - c5 / f19e7eae0: violates fenceAtItsPosition (a move queued before or after the read
  //                commits first).
  type Mode = { readInSlot: bool }
  pure val FIX: Mode = { readInSlot: true }
  pure val PREFIX: Mode = { readInSlot: false }
  pure val MAX_MOVES = 3

  type Slot = { isFence: bool, read: int }

  var lineageNext: int
  var queue: List[Slot]
  var fence: str
  var fenceRead: int
  var attemptSeq: int
  var attemptPos: int
  var moves: int
  var movedAheadAfterChoice: bool
  var m: Mode

  action initWith(mo: Mode): bool = all {
    lineageNext' = 1,
    queue' = List(),
    fence' = "idle",
    fenceRead' = -1,
    attemptSeq' = -1,
    attemptPos' = -1,
    moves' = 0,
    movedAheadAfterChoice' = false,
    m' = mo,
  }
  action init = initWith(FIX)
  action initPreFix = initWith(PREFIX)

  // An own move enters the queue (the author's own adoption does not hold it).
  action ownMove = all {
    moves < MAX_MOVES,
    queue' = queue.append({ isFence: false, read: -1 }),
    moves' = moves + 1,
    movedAheadAfterChoice' = (movedAheadAfterChoice or fence == "read"),
    lineageNext' = lineageNext, fence' = fence, fenceRead' = fenceRead, attemptSeq' = attemptSeq, attemptPos' = attemptPos, m' = m,
  }

  // The drain chooses the fence (pre-fix: reads the lineage now, before the fence has a slot).
  action chooseFence = all {
    fence == "idle",
    fence' = "read",
    fenceRead' = if (m.readInSlot) -1 else lineageNext,
    lineageNext' = lineageNext, queue' = queue, attemptSeq' = attemptSeq, attemptPos' = attemptPos, moves' = moves,
    movedAheadAfterChoice' = movedAheadAfterChoice, m' = m,
  }

  // The fence takes its place in the queue.
  action queueFence = all {
    fence == "read",
    fence' = "queued",
    queue' = queue.append({ isFence: true, read: fenceRead }),
    lineageNext' = lineageNext, fenceRead' = fenceRead, attemptSeq' = attemptSeq, attemptPos' = attemptPos, moves' = moves,
    movedAheadAfterChoice' = movedAheadAfterChoice, m' = m,
  }

  // The head slot runs. A move commits at `lineageNext`. The fence's sequence is read here under the fix, or is the
  // drain's earlier read pre-fix; it commits only at its own sequence, else it is refused.
  action runSlot = all {
    queue.length() > 0,
    val slot = queue.head()
    if (not(slot.isFence)) all {
      lineageNext' = lineageNext + 1,
      queue' = queue.tail(),
      fence' = fence, fenceRead' = fenceRead, attemptSeq' = attemptSeq, attemptPos' = attemptPos,
    } else {
      val seq = if (m.readInSlot) lineageNext else slot.read
      all {
        attemptSeq' = seq,
        attemptPos' = lineageNext,
        lineageNext' = if (seq == lineageNext) lineageNext + 1 else lineageNext,
        fence' = if (seq == lineageNext) "issued" else "refused",
        queue' = queue.tail(),
        fenceRead' = fenceRead,
      }
    },
    moves' = moves, movedAheadAfterChoice' = movedAheadAfterChoice, m' = m,
  }

  action stutter = all {
    lineageNext' = lineageNext, queue' = queue, fence' = fence, fenceRead' = fenceRead, attemptSeq' = attemptSeq,
    attemptPos' = attemptPos, moves' = moves, movedAheadAfterChoice' = movedAheadAfterChoice, m' = m,
  }

  action step = any { ownMove, chooseFence, queueFence, runSlot, stutter }

  val fenceAtItsPosition = (attemptSeq == -1) or (attemptSeq == attemptPos)
  val issuedAtOwnSequence = (fence != "issued") or (attemptSeq == attemptPos)
  val safety = fenceAtItsPosition and issuedAtOwnSequence
  // Witness (expected violated under init): an own move queued after the fence's sequence was chosen, and the
  // fence still issued.
  val moveAheadOfReadFenceWitness = not(movedAheadAfterChoice and fence == "issued")

  // The caught order: a move is queued, the drain chooses the fence, the fence queues behind it, both run.
  run preFixRefusedTest =
    initPreFix.then(ownMove).then(chooseFence).then(queueFence).then(runSlot).then(runSlot)
      .expect(fence == "refused" and attemptSeq == 1 and attemptPos == 2)

  run fixIssuedTest =
    init.then(ownMove).then(chooseFence).then(queueFence).then(runSlot).then(runSlot)
      .expect(fence == "issued" and attemptSeq == 2 and attemptPos == 2 and lineageNext == 3)

  // A move that arrives after the read but before the fence queues takes the position too (the RED's seam).
  run preFixMoveAfterReadTest =
    initPreFix.then(chooseFence).then(ownMove).then(queueFence).then(runSlot).then(runSlot)
      .expect(fence == "refused" and attemptSeq == 1 and attemptPos == 2)

  run fixMoveAfterReadTest =
    init.then(chooseFence).then(ownMove).then(queueFence).then(runSlot).then(runSlot)
      .expect(fence == "issued" and attemptSeq == 2 and lineageNext == 3)

  // With no own move in between, the pre-fix read was right (why the race is rare).
  run preFixQuietTest =
    initPreFix.then(chooseFence).then(queueFence).then(runSlot)
      .expect(fence == "issued" and attemptSeq == 1)
}
