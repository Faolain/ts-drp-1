// A creator's rollover retried after a step that follows the close has failed.
//
// One rollover of epoch h, each step awaited by the host's one call:
//   close   the epoch's close: final once it returns, and refused for an epoch already closed;
//   serve   the sealed successor's export is read and served (the seal returns after it);
//   adopt   the successor is adopted: h advances.
// Any step can fail without a crash (its storage read failed, say). The rollover then rejects and the
// host calls it again from the start; nothing else moves the room. creator-close-crash-recovery.qnt
// covers a close that did not finish (its own retry); there a finished close is adopted next, so it
// cannot show what happens when serve or adopt fails.
//
// Rule under test (packages/node/src/v3-room.ts, sealEpochInFifo): the seal keeps the result of its
// finished close, and a retried seal of that epoch resumes from it, serving only if that is still owed.
// Mutants: recloseSealed (the retry closes again and is refused: the nightly's 61 refusals),
// forgetServe (the retry resumes but treats a failed serve as done).
module creatorSealedSuccessorRetry {
  pure val LAST_EPOCH = 4
  // Finitely many failures: a storage failure is an accident, not a state.
  pure val MAX_FAILURES = 3
  type Mutants = { recloseSealed: bool, forgetServe: bool }
  pure val SOUND: Mutants = { recloseSealed: false, forgetServe: false }

  var epoch: int
  var sealed: bool        // this epoch's close returned; its successor is not adopted yet
  var served: bool        // the sealed successor is served
  var at: str             // the host's call: "idle", "seal", "serve", "adopt"
  var closes: int         // finished closes of this epoch
  var refusals: int       // rollovers of this epoch refused because it is already closed
  var failures: int
  var adoptedUnserved: bool
  var mutants: Mutants

  action initWith(mu: Mutants): bool = all {
    epoch' = 0, sealed' = false, served' = false, at' = "idle", closes' = 0, refusals' = 0, failures' = 0,
    adoptedUnserved' = false, mutants' = mu,
  }
  action init = initWith(SOUND)
  action initRecloseSealed = initWith({ ...SOUND, recloseSealed: true })
  action initForgetServe = initWith({ ...SOUND, forgetServe: true })

  // The host's call begins, or begins again after a failure.
  action call: bool = all {
    at == "idle", epoch < LAST_EPOCH, at' = "seal",
    epoch' = epoch, sealed' = sealed, served' = served, closes' = closes, refusals' = refusals,
    failures' = failures, adoptedUnserved' = adoptedUnserved, mutants' = mutants,
  }
  action seal: bool = all {
    at == "seal",
    val refused = sealed and mutants.recloseSealed
    val skip = if (sealed) (if (served) true else mutants.forgetServe) else false
    all {
      at' = if (refused) "idle" else if (skip) "adopt" else "serve",
      closes' = if (sealed) closes else closes + 1,
      refusals' = if (refused) min(refusals + 1, 2) else refusals,
    },
    sealed' = true, epoch' = epoch, served' = served, failures' = failures,
    adoptedUnserved' = adoptedUnserved, mutants' = mutants,
  }
  action serve: bool = all {
    at == "serve", at' = "adopt", served' = true,
    epoch' = epoch, sealed' = sealed, closes' = closes, refusals' = refusals, failures' = failures,
    adoptedUnserved' = adoptedUnserved, mutants' = mutants,
  }
  action adopt: bool = all {
    at == "adopt", at' = "idle", epoch' = epoch + 1, sealed' = false, served' = false, closes' = 0, refusals' = 0,
    adoptedUnserved' = if (adoptedUnserved) true else not(served),
    failures' = failures, mutants' = mutants,
  }
  action stepFails: bool = all {
    at != "idle", failures < MAX_FAILURES, at' = "idle", failures' = failures + 1,
    epoch' = epoch, sealed' = sealed, served' = served, closes' = closes, refusals' = refusals,
    adoptedUnserved' = adoptedUnserved, mutants' = mutants,
  }
  action keep: bool = all {
    at' = at, failures' = failures, epoch' = epoch, sealed' = sealed, served' = served, closes' = closes,
    refusals' = refusals, adoptedUnserved' = adoptedUnserved, mutants' = mutants,
  }
  action step = any { call, seal, serve, adopt, stepFails }

  pure def min(a: int, b: int): int = if (a < b) a else b

  // An epoch is closed once, whatever failed after it.
  val closedOnce = closes <= 1
  // A closed epoch never refuses the rollover that would adopt its successor.
  val neverRefused = refusals == 0
  // The successor is served before it is adopted: a retry does not skip the step that failed.
  val servedBeforeAdopted = not(adoptedUnserved)
  val safety = if (not(closedOnce)) false else if (not(neverRefused)) false else servedBeforeAdopted

  // Witnesses the holding run must reach.
  val neverResumed = not(at == "adopt" and failures > 0 and closes == 1)
  val neverFinished = epoch < LAST_EPOCH

  run rollTest = init.then(call).then(seal).then(serve).then(adopt).then(all { assert(safety and epoch == 1), call })
  run serveFailsTest = init.then(call).then(seal).then(stepFails).then(all { assert(sealed and not(served)), call })
    .then(seal).then(all { assert(at == "serve"), serve }).then(adopt)
    .then(all { assert(safety and epoch == 1 and not(sealed)), call })
  run adoptFailsTest = init.then(call).then(seal).then(serve).then(stepFails).then(call).then(seal)
    .then(all { assert(at == "adopt" and closes == 1), adopt }).then(all { assert(safety and epoch == 1), call })
  run recloseSealedBrokenTest = initRecloseSealed.then(call).then(seal).then(stepFails).then(call).then(seal)
    .then(all { assert(sealed and refusals == 1 and at == "idle"), call }).then(seal)
    .then(all { assert(refusals == 2 and epoch == 0), keep })
  run forgetServeBrokenTest = initForgetServe.then(call).then(seal).then(stepFails).then(call).then(seal).then(adopt)
    .then(all { assert(not(servedBeforeAdopted)), keep })
}
