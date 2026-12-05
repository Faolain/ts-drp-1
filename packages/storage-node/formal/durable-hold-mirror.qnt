// Durability E, item 3 route A (decision row 201): a proven read reservation's check() answered on the JS thread.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 8.
//
// The live journal runs in the durable worker (row 200). A read reservation (a native BEGIN IMMEDIATE held across
// awaits, then ROLLBACK) is a worker capability, and each check() was one message each way: about 15 of a move's 39
// worker round trips. Once a hold's first check proved it inside its open native transaction, a later check reads
// only state that changes on a few worker events (released, the owner closed or revoked, the native transaction
// lost, a stale session): the private connection runs no statement but ROLLBACK (delta Q2/Q5,
// held-exclusion-currency.qnt). So the JS thread may answer such a check itself, from a grant the worker sends with
// the acquisition's reply, provided:
//   (1) the worker posts a push ("unhold") for every state-changing event of a granted hold at the moment it happens,
//       so on the one ordered port the push precedes every later reply;
//   (2) the JS thread drops the grant, synchronously, when it posts the hold's release or its store's close (the
//       inline store revoked synchronously on those calls), and when it learns of the worker's death;
//   (3) a grant is accepted only from the acquisition's reply, never after the JS thread posted a revocation.
// A check answered locally answers only success; any other case posts the native check, so every failure keeps its
// exact native error.
//
// What "the local answer equals the native answer" means across threads: a native check posted now would run in
// the worker after every message the JS thread posted before it, and its answer must be consistent with every
// message the JS thread has already received. A local success is exact when there is such a placement: the JS
// thread posted no revocation of the hold, and it received no message the worker posted after the hold was revoked
// (then a native check placed just before the revocation answers success, consistent with everything seen).
//
// Worker death is a revocation with no push: SQLite discards the transaction and releases the lock with the thread.
// Nothing is posted after a death, so a local success between the death and the JS thread's exit event is still
// placed before the death, and it certifies exactly what a native check would have: every reply already received was
// produced under the hold (a later read through the dead worker is rejected, never answered).
//
// Modes:
//   remote           - the head before A: every check is one message (never granted). Holds.
//   fix              - route A as above. Holds.
//   latePush         - the worker posts the push some time after the event (for example after the operation that
//                      caused it replied): a later reply overtakes it [localPlaced].
//   noSyncInvalidate - the JS thread keeps the grant until the push arrives, after it posted the hold's release
//                      [localAfterOwnRevoke].
//   grantAfterRevoke - the grant rides on the first proven check's reply instead of the acquisition's, and the JS
//                      thread accepts it although it posted the release while that check was in flight
//                      [localAfterOwnRevoke]. (The fix grants from the acquisition reply only: its first check ran
//                      inside acquire, so no JS call can precede it.)
//   dropAllOnClose   - the head before row 251: ANY store's close drops every grant (the closeOther action below
//                      too). Holds; it only posts checks it need not.
//   wrongStore       - row 251's per-store drop keyed to the wrong store: the hold's own store's close keeps the
//                      grant and another store's close drops it [localAfterOwnRevoke].
//
// Row 251 (closeOther): the JS thread may close ANOTHER store of the same worker (for example a second handle on the
// same journal file, opened and closed by a successor export) while this hold is granted. Each store has its own
// read reservation owner, so this hold is a native transaction on a connection that store's close neither ends nor
// changes: the worker's hold state is unchanged and no push is due. The fix keeps the grant across that close (and
// with it the row 204 snapshot, which answers only while its grant stands); the closed store's own grants drop.
//
// Invariants:
//   localPlaced         - no local success after the JS thread received a message the worker posted after the
//                         hold's revocation (or death).
//   localAfterOwnRevoke - no local success after the JS thread posted the hold's release or the store's close.
//   readsUnderHold      - (a control) a read reply received before a local success was produced under the hold.
module durableHoldMirror {
  pure val MAXQ = 6        // messages each way, 0..MAXQ-1

  // Worker -> JS messages: k = "acq" (acquisition reply; g: carries a grant), "read", "check" (ok: native success;
  // g: the reply also carries a grant, grantAfterRevoke only), "unhold" (the push), "done" (release/close reply).
  type Msg = { k: str, ok: bool, g: bool, under: bool }
  pure val NOMSG: Msg = { k: "", ok: false, g: false, under: false }

  var mode: str
  // JS -> worker requests in posting order: "acquire", "read", "check", "release", "close".
  var req: int -> str
  var jsPosted: int
  var wTaken: int
  // The worker's state.
  var wHold: str           // "none", "held", "revoked"
  var wDead: bool
  var pendingPush: bool    // latePush: a revocation's push not yet posted
  var revokedAt: int       // messages the worker had posted when the hold was revoked (-1: never)
  var out: int -> Msg
  var posted: int
  // The JS thread's state.
  var recv: int
  var hasHold: bool        // the acquisition's reply arrived ok
  var acquiring: bool
  var grant: bool
  var ownRevoke: bool      // the JS thread posted the hold's release or the store's close
  var knowsDead: bool
  var badRead: bool        // a read reply produced outside the hold was received
  // Observations.
  var localOk: int
  var notPlaced: bool
  var afterOwnRevoke: bool
  var readBeforeLocalBad: bool
  var otherClosed: bool    // the JS thread posted another store's close (row 251)
  var localAfterOther: bool

  pure val IDX = 0.to(MAXQ - 1)

  action initWith(m: str): bool = all {
    mode' = m, req' = IDX.mapBy(i => ""), jsPosted' = 0, wTaken' = 0,
    wHold' = "none", wDead' = false, pendingPush' = false, revokedAt' = -1, out' = IDX.mapBy(i => NOMSG), posted' = 0,
    recv' = 0, hasHold' = false, acquiring' = false, grant' = false, ownRevoke' = false, knowsDead' = false,
    badRead' = false, localOk' = 0, notPlaced' = false, afterOwnRevoke' = false, readBeforeLocalBad' = false,
    otherClosed' = false, localAfterOther' = false,
  }
  action init = initWith("fix")
  action initRemote = initWith("remote")
  action initLatePush = initWith("latePush")
  action initNoSyncInvalidate = initWith("noSyncInvalidate")
  action initGrantAfterRevoke = initWith("grantAfterRevoke")
  action initDropAllOnClose = initWith("dropAllOnClose")
  action initWrongStore = initWith("wrongStore")

  action keepWorker = all {
    wTaken' = wTaken, wHold' = wHold, wDead' = wDead, pendingPush' = pendingPush, revokedAt' = revokedAt,
    out' = out, posted' = posted,
  }
  action keepObs = all {
    localOk' = localOk, notPlaced' = notPlaced, afterOwnRevoke' = afterOwnRevoke, readBeforeLocalBad' = readBeforeLocalBad,
    localAfterOther' = localAfterOther, otherClosed' = otherClosed,
  }

  // ---- JS thread ---------------------------------------------------------------------------------------------------

  action jsPost(k: str): bool = all {
    jsPosted < MAXQ,
    req' = req.set(jsPosted, k), jsPosted' = jsPosted + 1,
  }
  action jsAcquire = all {
    not(hasHold), not(acquiring), not(ownRevoke), jsPost("acquire"), acquiring' = true,
    mode' = mode, keepWorker, keepObs, recv' = recv, hasHold' = hasHold, grant' = grant, ownRevoke' = ownRevoke,
    knowsDead' = knowsDead, badRead' = badRead,
  }
  action jsRead = all {
    hasHold, not(ownRevoke), jsPost("read"),
    mode' = mode, keepWorker, keepObs, recv' = recv, hasHold' = hasHold, acquiring' = acquiring, grant' = grant,
    ownRevoke' = ownRevoke, knowsDead' = knowsDead, badRead' = badRead,
  }
  // check(): answered locally while granted (success only), otherwise posted.
  action jsCheck = all {
    hasHold,
    if (grant and mode != "remote") all {
      localOk' = localOk + 1,
      notPlaced' = (notPlaced or (revokedAt >= 0 and recv > revokedAt)),
      afterOwnRevoke' = (afterOwnRevoke or ownRevoke),
      readBeforeLocalBad' = (readBeforeLocalBad or badRead),
      localAfterOther' = (localAfterOther or otherClosed), otherClosed' = otherClosed,
      req' = req, jsPosted' = jsPosted,
    } else all { jsPost("check"), keepObs },
    mode' = mode, keepWorker, recv' = recv, hasHold' = hasHold, acquiring' = acquiring, grant' = grant,
    ownRevoke' = ownRevoke, knowsDead' = knowsDead, badRead' = badRead,
  }
  // The hold's release or the store's close: the inline store revoked synchronously, so the fix drops the grant now.
  action jsRevoke(k: str): bool = all {
    hasHold, not(ownRevoke), jsPost(k), ownRevoke' = true,
    grant' = (if (mode == "noSyncInvalidate" or (mode == "wrongStore" and k == "close")) grant else false),
    mode' = mode, keepWorker, keepObs, recv' = recv, hasHold' = hasHold, acquiring' = acquiring,
    knowsDead' = knowsDead, badRead' = badRead,
  }
  action jsReceive = all {
    recv < posted,
    val m = out.get(recv)
    all {
      recv' = recv + 1,
      hasHold' = (if (m.k == "acq") m.ok else hasHold),
      acquiring' = (if (m.k == "acq") false else acquiring),
      grant' = (
        if (m.k == "unhold") false
        else if (m.k == "acq") m.ok and m.g and not(ownRevoke) and not(knowsDead)
        else if (m.k == "check" and m.g) (mode == "grantAfterRevoke" or not(ownRevoke)) and not(knowsDead)
        else grant),
      badRead' = (badRead or (m.k == "read" and not(m.under))),
    },
    mode' = mode, keepWorker, keepObs, req' = req, jsPosted' = jsPosted, ownRevoke' = ownRevoke, knowsDead' = knowsDead,
  }
  // Row 251: another store's close. The fix keeps this hold's grant; the head before it dropped every grant; the
  // wrongStore mutant drops this one (the drop it owed its own store's close).
  // Enabled (and in the step) only in the modes row 251 is about; the push-timing mutants involve no other store.
  action jsCloseOther = all {
    ROW251_MODES.contains(mode),
    not(otherClosed), jsPost("closeOther"), otherClosed' = true,
    grant' = (if (mode == "dropAllOnClose" or mode == "wrongStore") false else grant),
    localOk' = localOk, notPlaced' = notPlaced, afterOwnRevoke' = afterOwnRevoke,
    readBeforeLocalBad' = readBeforeLocalBad, localAfterOther' = localAfterOther,
    mode' = mode, keepWorker, recv' = recv, hasHold' = hasHold, acquiring' = acquiring,
    ownRevoke' = ownRevoke, knowsDead' = knowsDead, badRead' = badRead,
  }
  // The worker's exit event (die()): every grant is dropped, and every later call is rejected.
  action jsObserveDeath = all {
    wDead, not(knowsDead), knowsDead' = true, grant' = false,
    mode' = mode, keepWorker, keepObs, req' = req, jsPosted' = jsPosted, recv' = recv, hasHold' = hasHold,
    acquiring' = acquiring, ownRevoke' = ownRevoke, badRead' = badRead,
  }

  // ---- worker ------------------------------------------------------------------------------------------------------

  // Revoke the hold now: the fix posts the push in the same step (before any later reply); latePush defers it.
  def revokedOut(o: int -> Msg, p: int): int -> Msg = o.set(p, { k: "unhold", ok: true, g: false, under: false })
  action wTake = all {
    not(wDead), wTaken < jsPosted, posted < MAXQ - 1,
    val k = req.get(wTaken)
    val held = wHold == "held"
    val grantsAtAcquire = mode != "remote" and mode != "grantAfterRevoke"
    val revoking = (k == "release" or k == "close") and held
    val pushNow = revoking and mode != "latePush"
    val reply: Msg =
      if (k == "acquire") { k: "acq", ok: wHold == "none", g: grantsAtAcquire and wHold == "none", under: false }
      else if (k == "read") { k: "read", ok: held, g: false, under: held }
      else if (k == "check") { k: "check", ok: held, g: held and mode == "grantAfterRevoke", under: held }
      else { k: "done", ok: true, g: false, under: false }
    all {
      wTaken' = wTaken + 1,
      wHold' = (if (k == "acquire" and wHold == "none") "held" else if (revoking) "revoked" else wHold),
      revokedAt' = (if (revoking) posted else revokedAt),
      pendingPush' = (pendingPush or (revoking and mode == "latePush")),
      // The push (when posted now) precedes the operation's own reply.
      out' = (if (pushNow) revokedOut(out, posted).set(posted + 1, reply) else out.set(posted, reply)),
      posted' = posted + (if (pushNow) 2 else 1),
    },
    mode' = mode, wDead' = wDead, keepObs, req' = req, jsPosted' = jsPosted, recv' = recv, hasHold' = hasHold,
    acquiring' = acquiring, grant' = grant, ownRevoke' = ownRevoke, knowsDead' = knowsDead, badRead' = badRead,
  }
  // A worker-side event that ends the hold with no JS call (the owner revoked by a later step of a close, a loss).
  action wRevokeAsync = all {
    not(wDead), wHold == "held", posted < MAXQ,
    wHold' = "revoked", revokedAt' = posted,
    pendingPush' = (mode == "latePush"),
    out' = (if (mode == "latePush") out else revokedOut(out, posted)),
    posted' = posted + (if (mode == "latePush") 0 else 1),
    mode' = mode, wTaken' = wTaken, wDead' = wDead, keepObs, req' = req, jsPosted' = jsPosted, recv' = recv,
    hasHold' = hasHold, acquiring' = acquiring, grant' = grant, ownRevoke' = ownRevoke, knowsDead' = knowsDead,
    badRead' = badRead,
  }
  action wLatePush = all {
    not(wDead), pendingPush, posted < MAXQ,
    pendingPush' = false, out' = revokedOut(out, posted), posted' = posted + 1,
    mode' = mode, wTaken' = wTaken, wHold' = wHold, wDead' = wDead, revokedAt' = revokedAt, keepObs, req' = req,
    jsPosted' = jsPosted, recv' = recv, hasHold' = hasHold, acquiring' = acquiring, grant' = grant,
    ownRevoke' = ownRevoke, knowsDead' = knowsDead, badRead' = badRead,
  }
  // Worker death: the lock goes with the thread; nothing is posted after it.
  action wDeath = all {
    not(wDead), wDead' = true,
    wHold' = (if (wHold == "held") "revoked" else wHold),
    revokedAt' = (if (wHold == "held") posted else revokedAt),
    pendingPush' = false,
    mode' = mode, wTaken' = wTaken, out' = out, posted' = posted, keepObs, req' = req, jsPosted' = jsPosted,
    recv' = recv, hasHold' = hasHold, acquiring' = acquiring, grant' = grant, ownRevoke' = ownRevoke,
    knowsDead' = knowsDead, badRead' = badRead,
  }

  // The push-timing mutants (latePush, noSyncInvalidate, grantAfterRevoke) step exactly as before row 251: an extra
  // branch in their `any`, even a disabled one, shifts the simulator's seeded walk and their pr-tier counterexamples
  // went stale (2026-12-05).
  pure val ROW251_MODES = Set("fix", "remote", "dropAllOnClose", "wrongStore")
  action step = if (ROW251_MODES.contains(mode)) any {
    jsAcquire, jsRead, jsCheck, jsRevoke("release"), jsRevoke("close"), jsCloseOther, jsReceive, jsObserveDeath,
    wTake, wRevokeAsync, wLatePush, wDeath,
  } else any {
    jsAcquire, jsRead, jsCheck, jsRevoke("release"), jsRevoke("close"), jsReceive, jsObserveDeath,
    wTake, wRevokeAsync, wLatePush, wDeath,
  }

  val localPlaced = not(notPlaced)
  val localAfterOwnRevoke = not(afterOwnRevoke)
  val readsUnderHold = not(readBeforeLocalBad)
  val safety = localPlaced and localAfterOwnRevoke and readsUnderHold

  // Witnesses (some trace reaches each): the fix answers locally, still answers after a death it has not yet seen,
  // and receives a push.
  val localAnsweredWitness = localOk > 0
  val localAfterDeathWitness = localOk > 0 and wDead
  val pushReceivedWitness = revokedAt >= 0 and recv > revokedAt and not(grant) and hasHold
  // Row 251: the fix answers a check locally after another store's close.
  val localAfterOtherCloseWitness = localAfterOther

  run acquireGrantsTest = init.then(jsAcquire).then(wTake).then(jsReceive).then(jsCheck).then(jsCheck)
    .expect(localOk == 2 and jsPosted == 1 and safety)
  run remoteNeverGrantsTest = initRemote.then(jsAcquire).then(wTake).then(jsReceive).then(jsCheck)
    .expect(localOk == 0 and jsPosted == 2 and safety)
  run releaseDropsGrantTest = init.then(jsAcquire).then(wTake).then(jsReceive).then(jsRevoke("release")).then(jsCheck)
    .expect(localOk == 0 and jsPosted == 3 and safety)
  run pushPrecedesLaterReplyTest = init.then(jsAcquire).then(wTake).then(jsReceive).then(jsRead).then(wRevokeAsync)
    .then(wTake).then(jsReceive).then(jsReceive).then(jsCheck)
    .expect(localOk == 0 and not(grant) and safety)
  run deathKeepsPlacementTest = init.then(jsAcquire).then(wTake).then(jsReceive).then(wDeath).then(jsCheck)
    .then(jsObserveDeath).then(jsCheck).expect(localOk == 1 and safety)
  run latePushOvertakenTest = initLatePush.then(jsAcquire).then(wTake).then(jsReceive).then(jsRead).then(wRevokeAsync)
    .then(wTake).then(jsReceive).then(jsCheck).expect(not(localPlaced))
  run noSyncInvalidateTest = initNoSyncInvalidate.then(jsAcquire).then(wTake).then(jsReceive).then(jsRevoke("release"))
    .then(jsCheck).expect(not(localAfterOwnRevoke))
  run otherCloseKeepsGrantTest = init.then(jsAcquire).then(wTake).then(jsReceive).then(jsCloseOther).then(wTake)
    .then(jsReceive).then(jsCheck).expect(localOk == 1 and localAfterOther and jsPosted == 2 and safety)
  run dropAllOnClosePostsTest = initDropAllOnClose.then(jsAcquire).then(wTake).then(jsReceive).then(jsCloseOther)
    .then(jsCheck).expect(localOk == 0 and jsPosted == 3 and safety)
  run wrongStoreTest = initWrongStore.then(jsAcquire).then(wTake).then(jsReceive).then(jsRevoke("close")).then(jsCheck)
    .expect(not(localAfterOwnRevoke))
  run grantAfterRevokeTest = initGrantAfterRevoke.then(jsAcquire).then(wTake).then(jsReceive).then(jsCheck)
    .then(jsRevoke("release")).then(wTake).then(wTake).then(jsReceive).then(jsCheck)
    .expect(not(localAfterOwnRevoke))
}
