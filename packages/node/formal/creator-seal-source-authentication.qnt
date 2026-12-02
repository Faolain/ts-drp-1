// MODEL (perf/seal-source-reuse, Track 49): a seal's later source acquisition reuses the earlier acquisition's pure
// authentication results only for byte-identical inputs, within one close.
//
// Facts taken from the code:
//   - creator-close.ts close() creates one authentication replay (createCreatorCloseAuthenticationReplay) and
//     disposes it when that close settles (success, failure or abort). acquireSource hands it to every source
//     acquisition of the close, with the acquisition's purpose as its lane.
//   - acquireClosedData begins one session per acquisition; the acquisition's pure openers (pin, checkpoint,
//     successor and settlement-source trust, recovery source trust, checkpoint point/attachment, role
//     readback) go through it. Every native read, exclusion, state, currency and floor check is outside it
//     and runs on every acquisition.
//   - A session replays only the previous SUCCESSFUL session of the same lane: a call is a hit only when an
//     earlier record of the same opener has an identical input (every byte compared against the record's
//     private copy, every scalar equal, every capability input the same genuine object). Otherwise the opener
//     runs. A failed acquisition discards every record of the close.
//
// Abstraction: one opener; an input is a small integer standing for its exact bytes; `verify` is the opener's
// deterministic result. The source rows may be mutated between the two acquisitions (`mutate`). `digest` is a
// lossy summary (collides), used only by the hash-only variant.
//
// Variants (`mode`):
//   pre       (5fa74dade) every acquisition authenticates afresh;
//   fix       a hit requires the full input to be identical;
//   hashOnly  a hit requires only equal digests (what the order rules out: "a hash alone is not enough").
//
// Invariants:
//   answersFresh            every acquisition's result equals a fresh authentication of its own input (all
//                           variants but hashOnly);
//   hitRequiresIdentical    an acquisition that authenticated nothing saw exactly the bytes the earlier
//                           successful acquisition authenticated;
//   changedForcesFresh      a mutated input is authenticated afresh;
//   discardedOnFailure      after a failed first acquisition nothing is remembered;
//   closeScoped             a close starts with nothing remembered;
//   authenticatedOnce       a seal over unchanged rows authenticates its source once (pre: violated);
//   safety = all of the above.
//
// Commands (packages/node/formal; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   quint typecheck creator-seal-source-authentication.qnt
//   quint test creator-seal-source-authentication.qnt --main=creatorSealSourceAuthentication --match 'Test$'
//   quint run creator-seal-source-authentication.qnt --main=creatorSealSourceAuthentication --init init \
//     --step step --invariant safety --witnesses replayed mutatedThenFresh --max-samples 20000 --max-steps 12 --seed 7  # [ok]
//   quint run ... --init initPreFix --invariant authenticatedOnce                                     # violation
//   quint run ... --init initHashOnly --invariant answersFresh                                        # violation
module creatorSealSourceAuthentication {
  pure val INPUTS = Set(0, 1, 2, 3)
  pure def verify(k: int): int = (k * 3 + 1) % 5
  pure def digest(k: int): int = k % 2

  // phase: 0 close open, nothing acquired; 1 first acquisition ended; 2 second acquisition ended; 3 close ended
  var phase: int
  var rows: int                       // the source rows' exact bytes now
  var memo: Set[(int, int)]           // remembered (input, result) records, private copies
  var firstInput: int
  var firstOk: bool
  var opens: int                      // authentication opens in this seal
  var secondOpens: int
  var secondInput: int
  var secondResult: int
  var mode: str

  action initMode(m: str): bool = {
    nondet r = INPUTS.oneOf()
    all {
      phase' = 0, rows' = r, memo' = Set(), firstInput' = -1, firstOk' = false, opens' = 0,
      secondOpens' = 0, secondInput' = -1, secondResult' = -1, mode' = m,
    }
  }
  action init = initMode("fix")
  action initPreFix = initMode("pre")
  action initHashOnly = initMode("hashOnly")

  // The first acquisition authenticates afresh; it may fail (native refusal, abort) after authenticating.
  action acquireFirst(ok: bool): bool = all {
    phase == 0,
    phase' = 1, firstInput' = rows, firstOk' = ok, opens' = opens + 1,
    memo' = if (ok and mode != "pre") Set((rows, verify(rows))) else Set(),
    rows' = rows, secondOpens' = secondOpens, secondInput' = secondInput, secondResult' = secondResult, mode' = mode,
  }

  // A source row changes between the two acquisitions (the native membership write cannot do this; the
  // model lets anything happen).
  action mutate(r: int): bool = all {
    phase == 1, r != rows,
    rows' = r,
    phase' = phase, memo' = memo, firstInput' = firstInput, firstOk' = firstOk, opens' = opens,
    secondOpens' = secondOpens, secondInput' = secondInput, secondResult' = secondResult, mode' = mode,
  }

  action acquireSecond: bool = {
    val hits = memo.filter(rec => if (mode == "hashOnly") digest(rec._1) == digest(rows) else rec._1 == rows)
    val hit = mode != "pre" and hits != Set()
    val result = if (hit) hits.fold(-1, (acc, rec) => rec._2) else verify(rows)
    all {
      phase == 1,
      phase' = 2, secondInput' = rows, secondResult' = result,
      secondOpens' = if (hit) 0 else 1, opens' = opens + (if (hit) 0 else 1),
      memo' = if (hit) memo else Set((rows, verify(rows))),
      rows' = rows, firstInput' = firstInput, firstOk' = firstOk, mode' = mode,
    }
  }

  // The close settles: its replay is disposed. A new close starts from nothing.
  action endClose: bool = all {
    phase == 2 or phase == 1,
    phase' = 3, memo' = Set(),
    rows' = rows, firstInput' = firstInput, firstOk' = firstOk, opens' = opens,
    secondOpens' = secondOpens, secondInput' = secondInput, secondResult' = secondResult, mode' = mode,
  }
  action newClose: bool = all {
    phase == 3,
    phase' = 0, opens' = 0, secondOpens' = 0, firstInput' = -1, firstOk' = false, secondInput' = -1,
    secondResult' = -1, memo' = memo, rows' = rows, mode' = mode,
  }

  action step = any {
    nondet ok = Set(true, false).oneOf()
    acquireFirst(ok),
    nondet r = INPUTS.oneOf()
    mutate(r),
    acquireSecond,
    endClose,
    newClose,
  }

  val answersFresh: bool = phase != 2 or secondResult == verify(secondInput)
  val hitRequiresIdentical: bool = phase != 2 or secondOpens == 1 or (firstOk and secondInput == firstInput)
  val changedForcesFresh: bool = phase != 2 or secondInput == firstInput or secondOpens == 1
  val discardedOnFailure: bool = phase != 1 or firstOk or memo == Set()
  val closeScoped: bool = phase != 0 or memo == Set()
  val authenticatedOnce: bool = phase != 2 or not(firstOk) or secondInput != firstInput or opens == 1
  val safety: bool = answersFresh and hitRequiresIdentical and changedForcesFresh and discardedOnFailure and
    closeScoped and authenticatedOnce

  // Witnesses (states the hold check must reach, so it is not vacuous).
  val replayed: bool = phase == 2 and secondOpens == 0
  val mutatedThenFresh: bool = phase == 2 and secondInput != firstInput and secondOpens == 1

  run fixReplaysUnchangedTest =
    init.then(all { phase' = 0, rows' = 2, memo' = Set(), firstInput' = -1, firstOk' = false, opens' = 0,
      secondOpens' = 0, secondInput' = -1, secondResult' = -1, mode' = mode })
      .then(acquireFirst(true)).then(acquireSecond)
      .expect(opens == 1 and secondOpens == 0 and secondResult == verify(2) and safety)
      .then(endClose).then(newClose).expect(memo == Set() and closeScoped)

  run fixMutatedRowMissesTest =
    init.then(all { phase' = 0, rows' = 2, memo' = Set(), firstInput' = -1, firstOk' = false, opens' = 0,
      secondOpens' = 0, secondInput' = -1, secondResult' = -1, mode' = mode })
      .then(acquireFirst(true)).then(mutate(3)).then(acquireSecond)
      .expect(opens == 2 and secondOpens == 1 and secondResult == verify(3) and safety)

  run preFixAuthenticatesTwiceTest =
    initPreFix.then(all { phase' = 0, rows' = 1, memo' = Set(), firstInput' = -1, firstOk' = false, opens' = 0,
      secondOpens' = 0, secondInput' = -1, secondResult' = -1, mode' = mode })
      .then(acquireFirst(true)).then(acquireSecond)
      .expect(opens == 2 and answersFresh and not(authenticatedOnce))

  run hashOnlyAnswersWrongTest =
    initHashOnly.then(all { phase' = 0, rows' = 0, memo' = Set(), firstInput' = -1, firstOk' = false, opens' = 0,
      secondOpens' = 0, secondInput' = -1, secondResult' = -1, mode' = mode })
      .then(acquireFirst(true)).then(mutate(2)).then(acquireSecond)
      .expect(secondOpens == 0 and not(answersFresh))
}
