// MODEL: a creator that keeps an archive proves an ordinary message with the fast proof
// (creator-close.ts prepareCreatorIncrementalIssuanceMaintenanceQuote).
//
// The archive has CAP units. Closing an epoch appends its rows; the next epoch opens with a fence of FENCE
// units, which must fit too. A message is judged in steps, and the process can die between any two:
//   size     read the archive's position, size the epoch with this message plus the next fence;
//   reserve  the archive promises that space durably (the promise only grows within an epoch);
//   accept   the message is signed and written.
// A fast attempt that cannot reserve is declined to the slow proof, which sizes and reserves the same way with
// exact widths; the fast one may ask for up to SLACK more. A crash loses the attempt and keeps rows and promise.
//
// Invariants:
//   closable        the accepted rows and the next fence are covered by the promise;
//   promiseFits     the promise fits the archive's free space;
//   noStall         a close never finds the archive too full;
//   refusedOnlyFull a message is refused only when the slow proof's exact need, or what is already
//                   promised (at most SLACK more), does not fit.
// Variants:
//   acceptFirst     accepts when sized and reserves afterwards;
//   uncharged       sizes the epoch without the message being judged;
//   remembered      judges free space by the position read when the epoch before was open;
//   noFallback      refuses when the fast reservation does not fit, without asking the slow proof.
module creatorArchiveReserveAhead {
  pure val CAP = 9
  pure val FENCE = 1
  pure val SLACK = 1
  pure val MAX_EPOCH = 3
  type Mutants = { acceptFirst: bool, uncharged: bool, remembered: bool, noFallback: bool }
  pure val SOUND: Mutants = { acceptFirst: false, uncharged: false, remembered: false, noFallback: false }

  var epoch: int
  var used: int          // units the archive holds
  var seen: int          // the position a mutant remembers
  var rows: int          // accepted units of the open epoch
  var promise: int       // durable space for this epoch's rows and the next fence
  var stage: str         // "idle" | "sized" | "slow" | "reserved" | "owed"
  var msg: int           // the message being judged
  var ask: int           // what the attempt wants reserved
  var stalled: bool
  var badRefusal: bool
  var mutants: Mutants

  pure def max(a: int, b: int): int = if (a > b) a else b
  def exact: int = rows + FENCE + (if (mutants.uncharged) 0 else msg)
  def fits(n: int): bool = (if (mutants.remembered) seen else used) + max(promise, n) <= CAP

  action initWith(mu: Mutants): bool = all {
    epoch' = 0, used' = 0, seen' = 0, rows' = 0, promise' = FENCE, stage' = "idle", msg' = 0, ask' = 0,
    stalled' = false, badRefusal' = false, mutants' = mu,
  }
  action init = initWith(SOUND)
  action initAcceptFirst = initWith({ ...SOUND, acceptFirst: true })
  action initUncharged = initWith({ ...SOUND, uncharged: true })
  action initRemembered = initWith({ ...SOUND, remembered: true })
  action initNoFallback = initWith({ ...SOUND, noFallback: true })

  action keepArchive = all { epoch' = epoch, used' = used, seen' = seen, stalled' = stalled, mutants' = mutants }
  action clear = all { stage' = "idle", msg' = 0, ask' = 0 }

  action sizeWith(m: int, slack: int): bool = all {
    stage == "idle", not(stalled), stage' = "sized", msg' = m,
    ask' = rows + FENCE + slack + (if (mutants.uncharged) 0 else m),
    rows' = rows, promise' = promise, badRefusal' = badRefusal, keepArchive,
  }
  action judge = {
    nondet m = 1.to(2).oneOf()
    nondet slack = 0.to(SLACK).oneOf()
    sizeWith(m, slack)
  }
  action reserveFast: bool = all {
    stage == "sized", not(mutants.acceptFirst), keepArchive, rows' = rows,
    if (fits(ask)) all {
      promise' = max(promise, ask), stage' = "reserved", msg' = msg, ask' = ask, badRefusal' = badRefusal,
    } else if (mutants.noFallback) all {
      promise' = promise, clear, badRefusal' = (badRefusal or used + max(promise, rows + FENCE + msg) <= CAP),
    } else all {
      promise' = promise, stage' = "slow", msg' = msg, ask' = exact, badRefusal' = badRefusal,
    },
  }
  action reserveSlow: bool = all {
    stage == "slow", keepArchive, rows' = rows,
    if (fits(ask)) all {
      promise' = max(promise, ask), stage' = "reserved", msg' = msg, ask' = ask, badRefusal' = badRefusal,
    } else all {
      promise' = promise, clear, badRefusal' = (badRefusal or used + max(promise, rows + FENCE + msg) <= CAP),
    },
  }
  action accept: bool = all {
    stage == "reserved", rows' = rows + msg, promise' = promise, clear, badRefusal' = badRefusal, keepArchive,
  }
  // acceptFirst: the message is written, its reservation still owed.
  action acceptUnreserved: bool = all {
    mutants.acceptFirst, stage == "sized", rows' = rows + msg, stage' = "owed", msg' = 0, ask' = ask,
    promise' = promise, badRefusal' = badRefusal, keepArchive,
  }
  action reserveOwed: bool = all {
    stage == "owed", promise' = if (fits(ask)) max(promise, ask) else promise, rows' = rows, clear,
    badRefusal' = badRefusal, keepArchive,
  }
  // The process dies and reopens, or another check declines the attempt: a promise already made stays.
  action crash: bool = all {
    stage != "idle", clear, rows' = rows, promise' = promise, badRefusal' = badRefusal, keepArchive,
  }
  // The close appends the rows; the fence opens the next epoch with its own promise.
  action close: bool = all {
    stage == "idle", not(stalled), epoch < MAX_EPOCH, clear, mutants' = mutants, badRefusal' = badRefusal,
    if (used + rows + FENCE <= CAP) all {
      epoch' = epoch + 1, seen' = used, used' = used + rows, rows' = 0, promise' = FENCE, stalled' = false,
    } else all {
      epoch' = epoch, seen' = seen, used' = used, rows' = rows, promise' = promise, stalled' = true,
    },
  }
  action step = any { judge, reserveFast, reserveSlow, accept, acceptUnreserved, reserveOwed, crash, close }

  val closable = rows + FENCE <= promise
  val promiseFits = used + promise <= CAP
  val noStall = not(stalled)
  val refusedOnlyFull = not(badRefusal)
  val safety = and { closable, promiseFits, noStall, refusedOnlyFull }

  run fastMessageArchivedTest =
    init.then(sizeWith(2, 1)).then(reserveFast).then(accept).then(close)
      .expect(and { safety, used == 2, epoch == 1, promise == FENCE })
  run abandonedReservationTest =
    init.then(sizeWith(2, 1)).then(reserveFast).then(crash).expect(and { safety, rows == 0, promise == 4 })
      .then(sizeWith(1, 0)).then(reserveFast).then(accept).then(close).expect(and { safety, used == 1 })
  run fallbackAcceptsAtLimitTest =
    init.then(4.reps(_ => sizeWith(2, 0).then(reserveFast).then(accept)))
      .expect(and { safety, rows == 8, promise == CAP })
  run slackFallsBackTest =
    init.then(3.reps(_ => sizeWith(2, 0).then(reserveFast).then(accept)))
      .then(sizeWith(2, 1)).then(reserveFast).expect(stage == "slow")
      .then(reserveSlow).then(accept).then(close).expect(and { safety, used == 8 })
  run acceptFirstCrashTest =
    initAcceptFirst.then(sizeWith(2, 0)).then(acceptUnreserved).then(crash).expect(not(closable))
}
