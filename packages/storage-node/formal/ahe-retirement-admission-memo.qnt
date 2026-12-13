// Decision row 234: the AHE store's retirement-control admission (admitNodeRetirementControl: the complete bounded
// native image of one object, every generation record, promotion and blob, with its digest) is answered from the
// connection's exact-revision memo inside the coordinator's write transactions, as it already is in the read-only
// admission-image path (packages/storage-node/src/internal/create-scaffold.ts). A member's lull pass acquires the
// coordinator control about nine times and compares (writes) it two to three times; every acquisition and every
// compare re-read the whole image (about 1,100 SQL statements and every blob hash per pass) although nothing changed
// in between.
//
// One AHE connection. `img` is the admission-relevant data (generations, promotions, blobs, head) this connection
// sees; inside a write transaction it includes the transaction's own uncommitted writes. The revision is
// (total_changes, data_version): total_changes moves on every row this connection changes, and is NOT moved back by a
// rollback; data_version moves on every commit by another connection (sqlite-revision.ts).
//
// Operations (each is one synchronous native transaction unless noted):
//   acquire  - BEGIN IMMEDIATE, read the control and head, admit, COMMIT (no write: the control exists). The
//              read-only post-image readback after a compare is the same admission in a read transaction.
//   compare  - a write transaction in steps: cmpBegin (BEGIN IMMEDIATE and the first admission, before any write),
//              cmpMutate (optional: a native mutation such as a reclamation changes the image), cmpAfter (the
//              admission again, after the mutation), then cmpCommit (the control row update and COMMIT) or
//              cmpRollback (any refusal: ROLLBACK).
//   foreign  - another connection commits (the image may change); only between transactions (BEGIN IMMEDIATE
//              excludes writers for the transaction's lifetime, G12).
//
// Modes:
//   fix     - this row: an admission at a point with no own write yet in its transaction answers the result the memo
//             holds for the same exact revision, else loads it and remembers it; cmpAfter reuses the first admission
//             when the compare made no mutation (no write in between, same transaction), and reads in full after a
//             mutation without consulting or filling the memo.
//   full    - before this row: every admission reads the whole image. Safe; violates readsBounded.
//   stale   - mutant (stale proof): cmpAfter consults and fills the memo after the transaction's own mutation; a
//             rollback restores the image but not total_changes, so the remembered post-mutation image is served at
//             an equal revision: violates servedExact.
//   skip    - mutant (skipped re-check): cmpAfter reuses the first admission even after a mutation: violates
//             servedExact.
//   foreign - mutant (foreign write): the revision ignores data_version, so a foreign commit is not seen: violates
//             servedExact.
//
// Invariants:
//   servedExact  - every admission answer equals the whole read at that point (incremental == full);
//   readsBounded - whole reads never exceed one plus the revision-moving events (own writes and foreign commits:
//                  each costs at most one reload) plus the mutations (each also costs the compare's in-transaction
//                  re-check).
module aheRetirementAdmissionMemo {
  pure val MAX_IMG = 3
  pure val MAX_TC = 5
  pure val MAX_DV = 2
  pure val MAX_OPS = 8

  var mode: str
  var stage: str      // idle, cmp (first admission done, no write), mut (mutated), chk (second admission done)
  var img: int
  var imgBefore: int
  var tc: int
  var dv: int
  var memoHas: bool
  var memoTc: int
  var memoDv: int
  var memoVal: int
  var admitted: int
  var mutated: bool
  var changes: int
  var mutations: int
  var fulls: int
  var hits: int
  var ops: int
  var sound: bool

  action initWith(m: str): bool = all {
    mode' = m, stage' = "idle", img' = 0, imgBefore' = 0, tc' = 0, dv' = 0,
    memoHas' = false, memoTc' = 0, memoDv' = 0, memoVal' = 0, admitted' = 0, mutated' = false,
    changes' = 0, mutations' = 0, fulls' = 0, hits' = 0, ops' = 0, sound' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initStale = initWith("stale")
  action initSkip = initWith("skip")
  action initForeign = initWith("foreign")

  def revMatch: bool = memoHas and memoTc == tc and (mode == "foreign" or memoDv == dv)
  def memoUsed: bool = mode != "full"
  def hitNow: bool = memoUsed and revMatch
  // The answer of a memo-consulting admission now.
  def answer: int = if (hitNow) memoVal else img

  // A memo-consulting admission at a point with no own write in its transaction: stage and image unchanged.
  action admitHere(nextStage: str, keepAdmitted: bool): bool = all {
    stage' = nextStage,
    admitted' = if (keepAdmitted) answer else admitted,
    sound' = (sound and answer == img),
    fulls' = if (hitNow) fulls else fulls + 1,
    hits' = if (hitNow) hits + 1 else hits,
    memoHas' = (memoHas or memoUsed),
    memoTc' = if (memoUsed and not(hitNow)) tc else memoTc,
    memoDv' = if (memoUsed and not(hitNow)) dv else memoDv,
    memoVal' = if (memoUsed and not(hitNow)) img else memoVal,
  }

  action acquire = all {
    stage == "idle", ops < MAX_OPS,
    admitHere("idle", false),
    mode' = mode, img' = img, imgBefore' = imgBefore, tc' = tc, dv' = dv, mutated' = mutated,
    changes' = changes, mutations' = mutations, ops' = ops + 1,
  }

  action cmpBegin = all {
    stage == "idle", ops < MAX_OPS,
    admitHere("cmp", true),
    mode' = mode, img' = img, imgBefore' = img, tc' = tc, dv' = dv, mutated' = false,
    changes' = changes, mutations' = mutations, ops' = ops + 1,
  }

  // A native mutation inside the compare's transaction changes the image (and total_changes).
  action cmpMutate = all {
    stage == "cmp", img < MAX_IMG, tc < MAX_TC,
    mode' = mode, stage' = "mut", img' = img + 1, imgBefore' = imgBefore, tc' = tc + 1, dv' = dv,
    memoHas' = memoHas, memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal, admitted' = admitted,
    mutated' = true, changes' = changes + 1, mutations' = mutations + 1, fulls' = fulls, hits' = hits, ops' = ops, sound' = sound,
  }

  // The second admission: no mutation -> the first admission's result (same transaction, nothing written between).
  action cmpAfter = all {
    Set("cmp", "mut").contains(stage),
    mode' = mode, img' = img, imgBefore' = imgBefore, tc' = tc, dv' = dv,
    mutated' = mutated, changes' = changes, mutations' = mutations, ops' = ops,
    if (not(mutated) or mode == "skip") all {
      stage' = "chk", admitted' = admitted, sound' = (sound and admitted == img), fulls' = fulls, hits' = hits,
      memoHas' = memoHas, memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal,
    } else if (mode == "stale") admitHere("chk", false)
    else all {
      stage' = "chk", admitted' = admitted, sound' = sound, fulls' = fulls + 1, hits' = hits,
      memoHas' = memoHas, memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal,
    },
  }

  // The control row update and COMMIT: one more own row change.
  action cmpCommit = all {
    stage == "chk", tc < MAX_TC,
    mode' = mode, stage' = "idle", img' = img, imgBefore' = img, tc' = tc + 1, dv' = dv,
    memoHas' = memoHas, memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal, admitted' = admitted,
    mutated' = false, changes' = changes + 1, mutations' = mutations, fulls' = fulls, hits' = hits, ops' = ops, sound' = sound,
  }

  // A refusal at any step of the compare: ROLLBACK restores the image; total_changes keeps the rolled-back writes.
  action cmpRollback = all {
    Set("cmp", "mut", "chk").contains(stage),
    mode' = mode, stage' = "idle", img' = imgBefore, imgBefore' = imgBefore, tc' = tc, dv' = dv,
    memoHas' = memoHas, memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal, admitted' = admitted,
    mutated' = false, changes' = changes, mutations' = mutations, fulls' = fulls, hits' = hits, ops' = ops, sound' = sound,
  }

  // Another connection commits between transactions; the image may or may not change.
  action foreignCommit(changed: bool): bool = all {
    stage == "idle", dv < MAX_DV, img < MAX_IMG,
    mode' = mode, stage' = stage, img' = if (changed) img + 1 else img, imgBefore' = imgBefore, tc' = tc,
    dv' = dv + 1, memoHas' = memoHas, memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal,
    admitted' = admitted, mutated' = mutated, changes' = changes + 1, mutations' = mutations, fulls' = fulls, hits' = hits, ops' = ops,
    sound' = sound,
  }
  action foreign = { nondet changed = Set(true, false).oneOf() foreignCommit(changed) }

  action stutter = all {
    mode' = mode, stage' = stage, img' = img, imgBefore' = imgBefore, tc' = tc, dv' = dv, memoHas' = memoHas,
    memoTc' = memoTc, memoDv' = memoDv, memoVal' = memoVal, admitted' = admitted, mutated' = mutated,
    changes' = changes, mutations' = mutations, fulls' = fulls, hits' = hits, ops' = ops, sound' = sound,
  }

  action step = any { acquire, cmpBegin, cmpMutate, cmpAfter, cmpCommit, cmpRollback, foreign, stutter }

  val servedExact = sound
  val readsBounded = fulls <= 1 + changes + mutations
  val safety = servedExact

  // Witnesses: the memo answers after a commit by this connection, and after a rolled-back mutation it reloads.
  val hitAfterOwnCommit = hits >= 2 and changes >= 1 and safety
  val reloadAfterRollback = fulls >= 2 and hits >= 1 and img == imgBefore and tc >= 1 and stage == "idle" and safety

  // The pass's shape: acquire twice, compare (no mutation), acquire twice, compare, acquire four times.
  run passTest =
    init.then(acquire).then(acquire).then(cmpBegin).then(cmpAfter).then(cmpCommit).then(acquire).then(acquire)
      .then(cmpBegin).then(cmpAfter).then(cmpCommit).then(acquire).then(acquire)
      .expect(servedExact and fulls == 3 and hits == 5 and readsBounded)
  run fullPassReadsEveryTimeTest =
    initFull.then(acquire).then(acquire).then(cmpBegin).then(cmpAfter).then(cmpCommit).then(acquire)
      .expect(servedExact and fulls == 4 and not(readsBounded))
  run fixForeignCommitReloadsTest =
    init.then(acquire).then(foreignCommit(true)).then(acquire).expect(servedExact and fulls == 2 and hits == 0)
  run fixMutationReadsAfterInFullTest =
    init.then(cmpBegin).then(cmpMutate).then(cmpAfter).then(cmpRollback).then(acquire)
      .expect(servedExact and img == 0 and fulls == 3)
  run staleServesRolledBackImageTest =
    initStale.then(acquire).then(cmpBegin).then(cmpMutate).then(cmpAfter).then(cmpRollback).then(acquire)
      .expect(not(servedExact))
  run skipAcceptsMutatedImageTest =
    initSkip.then(cmpBegin).then(cmpMutate).then(cmpAfter).expect(not(servedExact))
  run foreignServesOldImageTest =
    initForeign.then(acquire).then(foreignCommit(true)).then(acquire).expect(not(servedExact))
}
