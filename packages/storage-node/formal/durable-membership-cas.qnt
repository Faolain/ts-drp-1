// Durability E, minimum trips (decision row 208): the closed-membership image read and its recordClosedMembership CAS
// posted as one durable operation.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 9.
//
// Two sites (the creator's close, a member's received close) read the journal's retirement image and then write the
// closed membership with recordClosedMembership({..., expectedNativeImage}) whose expected image is computed from that
// read alone (its digest and its control's canonical bytes); the JS thread runs nothing else between them. Row 208
// posts one call: the worker reads the image (as the posted read does) and, when it answered ok, runs the store's
// ordered recordClosedMembership with the expected image derived from that answer, then replies with both outcomes.
// The record still waits in the store's writer FIFO and still carries the CAS, so a writer that commits between the
// read and the record (another flow's queued writer, a foreign connection) is refused exactly as in the two-call
// form. The only schedule removed is "something of this JS thread runs between the two calls", and nothing does.
//
// Modes:
//   fused      - the fix: read, then the CAS record as its continuation (no JS turn between). Holds.
//   sequential - the reference: two posted calls with a JS turn between. Holds.
//   noCas      - the continuation records without the expected image (it is "always current" in one call)
//                [casHolds: a writer queued ahead of the record changes the image and the record still lands].
//   early      - the continuation's image is one read before the call was posted (a cached answer)
//                [fresh: the read must be placed after the post].
//
// Invariants:
//   casHolds - a recorded membership was committed on exactly the image its expected image was read from.
//   fresh    - the image the expected image comes from was read no earlier than the call's post.
module durableMembershipCas {
  pure val MAXV = 4

  var mode: str
  var ver: int          // the journal's retirement image version (a writer bumps it)
  var phase: str        // "idle", "posted", "read", "ready" (sequential: the JS turn ran), "done"
  var postVer: int      // ver when the call was posted
  var expVer: int       // the version the expected image was read from
  var recVer: int       // the version the record committed on
  var outcome: str      // "", "recorded", "refused", "imageFailed"

  action initWith(m: str): bool = all {
    mode' = m, ver' = 0, phase' = "idle", postVer' = 0, expVer' = 0, recVer' = -1, outcome' = "",
  }
  action init = initWith("fused")
  action initSequential = initWith("sequential")
  action initNoCas = initWith("noCas")
  action initEarly = initWith("early")

  // Another flow's writer or a foreign connection commits (any time; in the worker it may be queued ahead of the
  // record in the writer FIFO).
  action writer = all {
    ver < MAXV, ver' = ver + 1,
    mode' = mode, phase' = phase, postVer' = postVer, expVer' = expVer, recVer' = recVer, outcome' = outcome,
  }
  action post = all {
    phase == "idle", phase' = "posted", postVer' = ver,
    mode' = mode, ver' = ver, expVer' = expVer, recVer' = recVer, outcome' = outcome,
  }
  // The image read (the worker's, at its place in the store's order). It may answer a failure: nothing is recorded.
  action imageReadWith(ok: bool): bool = all {
    phase == "posted",
    phase' = if (ok) "read" else "done",
    outcome' = if (ok) outcome else "imageFailed",
    // early: an answer cached before the post (version 0 here, before any writer).
    expVer' = if (mode == "early") 0 else ver,
    mode' = mode, ver' = ver, postVer' = postVer, recVer' = recVer,
  }
  action imageRead = {
    nondet ok = Set(true, false).oneOf()
    imageReadWith(ok)
  }
  // sequential only: the JS turn between the reply and the record's post (it runs only synchronous checks).
  action jsTurn = all {
    mode == "sequential", phase == "read", phase' = "ready",
    mode' = mode, ver' = ver, postVer' = postVer, expVer' = expVer, recVer' = recVer, outcome' = outcome,
  }
  // The ordered record (after any writer queued ahead of it): the CAS compares the expected image with the current.
  action record = all {
    if (mode == "sequential") phase == "ready" else phase == "read",
    val lands = mode == "noCas" or ver == expVer
    all {
      phase' = "done", outcome' = if (lands) "recorded" else "refused", recVer' = if (lands) ver else recVer,
    },
    mode' = mode, ver' = ver, postVer' = postVer, expVer' = expVer,
  }
  action stutter = all {
    mode' = mode, ver' = ver, phase' = phase, postVer' = postVer, expVer' = expVer, recVer' = recVer,
    outcome' = outcome,
  }
  action step = any { writer, post, imageRead, jsTurn, record, stutter }

  val casHolds = outcome == "recorded" implies recVer == expVer
  val fresh = (phase == "read" or phase == "ready" or (phase == "done" and outcome != "imageFailed")) implies expVer >= postVer
  val safety = casHolds and fresh

  val recordedWitness = outcome == "recorded"
  val refusedWitness = outcome == "refused"

  run fusedRecordsTest = initWith("fused").then(writer).then(post).then(imageReadWith(true)).then(record)
    .expect(outcome == "recorded" and safety)
  run writerBetweenRefusedTest = initWith("fused").then(post).then(imageReadWith(true)).then(writer).then(record)
    .expect(outcome == "refused" and safety)
  run imageFailureTest = initWith("fused").then(post).then(imageReadWith(false))
    .expect(outcome == "imageFailed" and phase == "done" and safety)
  run noCasTest = initWith("noCas").then(post).then(imageReadWith(true)).then(writer).then(record)
    .expect(not(casHolds))
  run earlyTest = initWith("early").then(writer).then(post).then(imageReadWith(true)).expect(not(fresh))
}
