module failedSaveKeepsMoves {
  // A write-behind move is signed and sent before it is saved, and issue() then accepts it. Until it is saved it is
  // owed: it waits in the plane's queue (v3-live.ts writeBehindUnsaved). This model covers what a failed save does to
  // the owed moves.
  //
  // A save takes the owed moves, and writes the issuance store and the journal: in one transaction (atomic), or one
  // after the other (separate stores, a page without a room worker). A failed write of a separate store may still have
  // landed: its answer was lost. An atomic save commits in this process, and is assumed to report a failure only
  // when it rolled back (otherwise its repeat is refused, and close() rejects and reports). A full device halts admission and is retried, but only for an atomic save. Any other failure halts for
  // good. One save runs at a time, and moves go on during it. Moves are issued one at a time.
  //
  // A full device, or a move refused during it, ends the number block. The next move then first signs a gap record for
  // every number that is not saved.
  //
  // Properties:
  //   neverDropped   - an accepted move is saved in both stores, being saved, or still owed.
  //   closeHonest    - close() succeeds only when every accepted move is saved.
  //   retryWorks     - a save that repeats a failed one succeeds once the stores work.
  //   numbersOnce    - a number is signed for one move, and no gap record covers an accepted move.
  //   haltJustified  - a halt for good has another cause than one failed signature on a full device.
  //   reported       - after close(), an accepted move is saved or was reported.
  //
  // Inits (all with either store layout):
  //   init            - the fix: every property holds.
  //   initDropsPrefix - before: an important action takes the owed moves out, and a failure of the separate stores
  //                     loses them (violates neverDropped and closeHonest).
  //   initRefusesSaved - before: the issuance store refuses a repeated row, so a save that failed between the two
  //                     stores can never be repeated (violates retryWorks).
  //   initSignHalts   - before: a failed signature on a full device halts for good and ends the retry
  //                     (violates haltJustified).
  //   initCloseEarly  - before: close() joins one save and does not see the next one (violates closeHonest).
  //   initGapFirst    - before: the gap record is signed before the owed moves are saved (violates numbersOnce).
  //   initSignsRefused - before: a move over the room's limits is signed, then refused, and its number is used again
  //                     (violates numbersOnce).
  //   initKeepsBlock  - rejected: refusing the move without ending its block signs the number again
  //                     (violates numbersOnce).
  //   initSilent      - before PR 175: a lasting failure is not reported (violates reported).
  //
  // Not modelled: a crash (reserved-sequence-blocks.qnt), the gap record's own number and save, and the order and the
  // exact bytes of the saved rows (the store tests).
  pure val FREE = 0
  pure val FULL = 1
  pure val LASTING = 2

  type Mode = { atomic: bool, dropsPrefix: bool, refusesSaved: bool, signHalts: bool, closeEarly: bool, gapFirst: bool,
                signsRefused: bool, keepsBlock: bool, silent: bool }
  pure val FIX: Mode = { atomic: true, dropsPrefix: false, refusesSaved: false, signHalts: false, closeEarly: false,
                         gapFirst: false, signsRefused: false, keepsBlock: false, silent: false }

  // signing and sending: the number of the one move being issued, or -1. ended: the next move owes a gap record.
  // split: a save failed after one of the two stores. repeated: a save of those moves then succeeded.
  type S = {
    next: int, signing: int, sending: int, wasFull: bool, ended: bool, signed: Set[int], twice: bool, gap: Set[int],
    accepted: Set[int], owed: Set[int], saving: Set[int], issued: Set[int], journaled: Set[int],
    halt: int, otherCause: bool, told: Set[int], stuck: bool, split: bool, repeated: bool, closed: bool, closeOk: bool,
  }
  var mode: Mode
  var s: S

  action startOn(m: Mode, atomic: bool): bool = all {
    mode' = { ...m, atomic: atomic },
    s' = { next: 0, signing: -1, sending: -1, wasFull: false, ended: false, signed: Set(), twice: false, gap: Set(),
           accepted: Set(), owed: Set(), saving: Set(), issued: Set(), journaled: Set(),
           halt: FREE, otherCause: false, told: Set(), stuck: false, split: false, repeated: false,
           closed: false, closeOk: false },
  }
  action start(m: Mode): bool = {
    nondet atomic = Set(true, false).oneOf()
    startOn(m, atomic)
  }
  action init = start(FIX)
  action initDropsPrefix = start({ ...FIX, dropsPrefix: true })
  action initRefusesSaved = start({ ...FIX, refusesSaved: true })
  action initSignHalts = start({ ...FIX, signHalts: true })
  action initCloseEarly = start({ ...FIX, closeEarly: true })
  action initGapFirst = start({ ...FIX, gapFirst: true })
  action initSignsRefused = start({ ...FIX, signsRefused: true })
  action initKeepsBlock = start({ ...FIX, keepsBlock: true })
  action initSilent = start({ ...FIX, silent: true })

  // How the stores answer one save: which writes landed, and whether a refusal was for storage.
  type Answer = { ok: bool, issued: bool, journaled: bool, full: bool }
  pure val OK: Answer = { ok: true, issued: true, journaled: true, full: false }
  pure val DEVICE_FULL: Answer = { ok: false, issued: false, journaled: false, full: true }
  pure val FAILED: Answer = { ok: false, issued: false, journaled: false, full: false }
  pure val LANDED: Answer = { ok: false, issued: true, journaled: true, full: false }
  pure val JOURNAL_FAILED: Answer = { ok: false, issued: true, journaled: false, full: false }
  pure def answers(m: Mode): Set[Answer] =
    if (m.atomic) Set(OK, DEVICE_FULL, FAILED) else Set(OK, DEVICE_FULL, FAILED, LANDED, JOURNAL_FAILED)

  pure def take(x: S): S = { ...x, saving: x.owed, owed: Set() }
  // The save of `saving` ends.
  pure def settle(m: Mode, x: S, a: Answer): S = {
    // The issuance store of before refuses a batch that starts with a saved row, whatever the device does.
    val refused = m.refusesSaved and not(m.atomic) and x.saving.intersect(x.issued) != Set()
    val landed = { ...x, saving: Set(),
                         issued: if (a.issued and not(refused)) x.issued.union(x.saving) else x.issued,
                         journaled: if (a.journaled and not(refused)) x.journaled.union(x.saving) else x.journaled }
    if (a.ok and not(refused))
      { ...landed, repeated: x.repeated or (x.split and x.saving.intersect(x.issued) != Set()),
                   ended: x.ended or (x.halt == FULL and x.owed == Set()),
                   halt: if (x.halt == FULL and x.owed == Set()) FREE else x.halt }
    else {
      val back = { ...landed, owed: x.saving.union(x.owed),
                              split: x.split or (a.issued and not(a.journaled) and not(refused)) }
      if (a.full and m.atomic and x.halt != LASTING and not(refused))
        { ...back, halt: FULL, wasFull: x.wasFull or x.signing >= 0 }
      else
        { ...back, halt: LASTING, otherCause: true, stuck: x.stuck or (a.ok and refused),
                   told: if (m.silent) x.told else x.told.union(back.owed) }
    }
  }

  val idle = s.signing < 0 and s.sending < 0
  // A move takes the next number, and its signing starts. After an ended block the gap record comes first, and before it
  // the owed moves are saved.
  action begin = all {
    not(s.closed), s.halt == FREE, idle, s.next < 4,
    not(s.ended) or mode.gapFirst or (s.owed == Set() and s.saving == Set()),
    s' = { ...s, signing: s.next, wasFull: false, ended: false,
                 gap: if (s.ended) s.gap.union(0.to(s.next - 1).exclude(s.issued)) else s.gap,
                 signed: s.signed.union(Set(s.next)), twice: s.twice or s.signed.contains(s.next) },
    mode' = mode,
  }
  // A move over the room's limits is refused before it is signed.
  action refuse = all {
    not(s.closed), s.halt == FREE, idle, s.next < 4, not(s.ended),
    s' = if (mode.signsRefused) { ...s, signed: s.signed.union(Set(s.next)), twice: s.twice or s.signed.contains(s.next) }
      else s,
    mode' = mode,
  }
  // The signature arrives and the move is sent, or the move is refused. A full device during the signing may also have
  // ended the block, and then an arrived signature is refused like a failed one.
  action endWith(arrives: bool): bool = {
    val spansFull = s.wasFull or s.halt == FULL
    all {
      not(s.closed), s.signing >= 0,
      s' = if (arrives) { ...s, signing: -1, sending: s.signing, next: s.next + 1 }
        else if (spansFull and s.halt != LASTING and not(mode.signHalts))
          (if (mode.keepsBlock) { ...s, signing: -1 } else { ...s, signing: -1, next: s.next + 1, ended: true })
        else { ...s, signing: -1, halt: LASTING, otherCause: s.otherCause or not(spansFull) },
      mode' = mode,
    }
  }
  action end = {
    nondet arrives = Set(true, false).oneOf()
    endWith(arrives)
  }
  // The send ends: issue() accepts the move, and it is owed.
  action accept = all {
    not(s.closed), s.sending >= 0,
    s' = { ...s, sending: -1, accepted: s.accepted.union(Set(s.sending)), owed: s.owed.union(Set(s.sending)) },
    mode' = mode,
  }
  // The timer, a retry or an explicit save starts one.
  action startSave = all { not(s.closed), s.saving == Set(), s.owed != Set(), s' = take(s), mode' = mode }
  action endSaveWith(a: Answer): bool = all { not(s.closed), s.saving != Set(), s' = settle(mode, s, a), mode' = mode }
  action endSave = {
    nondet a = answers(mode).oneOf()
    endSaveWith(a)
  }
  // An important action saves the owed moves before its own row, which this model does not follow.
  action important = {
    nondet a = answers(mode).oneOf()
    val after = settle(mode, take(s), a)
    all {
      not(s.closed), s.halt == FREE, idle, s.saving == Set(), s.owed != Set(),
      s' = if (mode.dropsPrefix and not(mode.atomic) and not(a.ok)) { ...after, owed: Set() } else after,
      mode' = mode,
    }
  }
  // close() joins the move being issued and the running save, then saves what is owed. A refused close reports it.
  action closeWith(a: Answer): bool = {
    val after = if (s.owed == Set()) s else settle(mode, take(s), a)
    all {
      not(s.closed), idle, s.saving == Set() or (mode.closeEarly and s.owed == Set()),
      s' = { ...after, closed: true, closeOk: after.owed == Set(),
                       told: if (mode.silent) after.told else after.told.union(after.owed) },
      mode' = mode,
    }
  }
  action close = {
    nondet a = answers(mode).oneOf()
    closeWith(a)
  }
  action done = all { s.closed, s' = s, mode' = mode }
  action step = any { begin, refuse, end, accept, startSave, endSave, important, close, done }

  val saved = s.issued.intersect(s.journaled)
  val neverDropped = s.accepted.subseteq(saved.union(s.owed).union(s.saving))
  val closeHonest = (s.closed and s.closeOk) implies s.accepted.subseteq(saved)
  val retryWorks = not(s.stuck)
  val numbersOnce = not(s.twice) and s.gap.intersect(s.accepted) == Set()
  val haltJustified = (s.halt == LASTING) implies s.otherCause
  val reported = (s.closed and not(s.closeOk)) implies s.accepted.subseteq(saved.union(s.told))
  val safety = and { neverDropped, closeHonest, retryWorks, numbersOnce, haltJustified, reported }

  // Reached: a save that failed between the two stores was repeated and succeeded.
  val repeatedSplitSave = s.repeated

  action check(p: bool): bool = all { assert(p), s' = s, mode' = mode }
  action move = begin.then(endWith(true)).then(accept)
  action saveWith(a: Answer): bool = startSave.then(endSaveWith(a))

  // Move 1's signature fails on a full device: only move 1 is refused, the retry saves move 0, and move 2 follows after
  // a gap record for number 1.
  run signatureFailsOnFullDeviceTest =
    startOn(FIX, true).then(move).then(begin).then(saveWith(DEVICE_FULL)).then(endWith(false))
      .then(check(s.halt == FULL and s.owed == Set(0))).then(saveWith(OK)).then(check(s.halt == FREE))
      .then(move).then(saveWith(OK)).then(check(safety and saved == Set(0, 2) and s.gap == Set(1)))

  // Move 1 is being sent while the device is full and recovers: it is saved before the gap record, which covers nothing.
  run sendAcrossFullDeviceTest =
    startOn(FIX, true).then(move).then(begin).then(endWith(true)).then(saveWith(DEVICE_FULL)).then(saveWith(OK))
      .then(accept).then(saveWith(OK)).then(move)
      .then(check(safety and s.accepted == Set(0, 1, 2) and s.gap == Set()))

  run gapWaitsForTheOwedMoveTest =
    startOn(FIX, true).then(move).then(begin).then(endWith(true)).then(saveWith(DEVICE_FULL)).then(saveWith(OK))
      .then(accept).then(begin.fail())

  // The issuance write lands and the journal write fails: the repeat saves both moves.
  run repeatAfterHalfSaveTest =
    startOn(FIX, false).then(move).then(move).then(saveWith(JOURNAL_FAILED))
      .then(check(s.owed == Set(0, 1) and s.issued == Set(0, 1) and s.journaled == Set())).then(saveWith(OK))
      .then(check(safety and s.owed == Set() and saved == Set(0, 1) and s.repeated))

  // Move 1's save starts when move 0's save ends: close() waits for it too.
  run closeWaitsForTheNextSaveTest =
    startOn(FIX, false).then(move).then(startSave).then(move).then(endSaveWith(OK)).then(startSave)
      .then(closeWith(OK).fail())
}
