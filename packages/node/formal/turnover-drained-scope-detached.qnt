module turnoverDrainedScopeDetached {
  // Track 50 T1 F3 (docs/realtime-latency/tracks/50-turnover-off-close): a steady received turnover
  // pass classifies its closed journal detached, and a drained scope only ever means retain.
  //
  // Each pass captures the journal's complete image (scope headers and accepted entries) and
  // classifies every closed scope from it (creator-closed-rollback-data.ts
  // prepareClosedJournalDetails). A scope is collectible through its closed membership carrier and
  // authority, a scope with a non-local row stays retained ("unclassified"), and a local scope with
  // neither carrier nor authority needs the held fallback: native readiness and pages under the close
  // lifetime, whose final whole-image currency check aborts the pass on a stale image. The detached
  // form (canPrepareClosedJournalDetails) runs only when no scope needs that fallback. Collection
  // drains a scope's rows and strips its carrier; its header stays. Before the fix a drained scope
  // (the image holds none of its entries) needed the fallback, so every later steady pass was held,
  // only for the scope's readiness read to refuse (retained). With the fix the image alone retains
  // it as "empty". Deletion is always rechecked against the native rows (G9: step B deletes only rows
  // that are still there), and the image is untrusted and may be stale (G5): "empty" is never a
  // terminal state, and every pass classifies from its own image (G10: nothing outlives the pass).
  //
  // Properties:
  //   emptyRetains   - a scope classified "empty" loses nothing in that pass (G9, G14: absent = retain).
  //   fromRows       - a scope whose captured image holds entries is classified from them, never "empty".
  //   withinRows     - a pass deletes no more of a scope's rows than its image showed (and G9's recheck).
  //   steadyDetached - a golden pass (fresh image; every scope drained, membership-proven or non-local)
  //                    classifies detached.
  //
  // Variants:
  //   init             - the fix: every property holds.
  //   initPreFix       - before the fix (a drained scope needs the held fallback): violates steadyDetached.
  //   initMemory       - mutant, "empty" remembered across passes: violates fromRows.
  //   initEmptyDeletes - mutant, "empty" drains whatever the native scope still holds: violates emptyRetains.
  pure val N = 2          // closed scopes
  pure val R = 2          // rows per closed scope
  pure val MAX_PASSES = 4

  type Mode = { fix: bool, memory: bool, emptyDeletes: bool }
  pure val FIX: Mode = { fix: true, memory: false, emptyDeletes: false }
  pure val PREFIX: Mode = { fix: false, memory: false, emptyDeletes: false }
  pure val MEMORY: Mode = { fix: true, memory: true, emptyDeletes: false }
  pure val EMPTYDELETES: Mode = { fix: true, memory: false, emptyDeletes: true }

  var m: Mode
  var nrows: int -> int        // native accepted entries of each closed scope
  var carrier: int -> bool     // native closed membership carrier (stripped when the scope drains)
  var auth: int -> bool        // the pass's journal membership authority for the scope
  var remote: int -> bool      // the scope holds a non-local row
  var img: int -> int          // the captured image's entries of each scope
  var fresh: bool              // the image equals the native journal
  var remembered: Set[int]     // mutant memory of "empty" scopes
  var passes: int
  // Ghosts of the last pass.
  var classified: bool         // it produced a classification (the held fallback aborts on a stale image)
  var detached: bool
  var golden: bool
  var res: int -> str
  var deleted: int -> int
  var seenImg: int -> int
  var everDrained: Set[int]    // scopes some pass drained

  action initWith(mo: Mode): bool = {
    nondet c = 0.to(N - 1).setOfMaps(Bool).oneOf()
    nondet a = 0.to(N - 1).setOfMaps(Bool).oneOf()
    nondet r = 0.to(N - 1).setOfMaps(Bool).oneOf()
    all {
      m' = mo,
      nrows' = 0.to(N - 1).mapBy(_ => R),
      carrier' = c, auth' = a, remote' = r,
      img' = 0.to(N - 1).mapBy(_ => R),
      fresh' = true,
      remembered' = Set(), passes' = 0,
      classified' = false, detached' = false, golden' = false,
      res' = 0.to(N - 1).mapBy(_ => "none"),
      deleted' = 0.to(N - 1).mapBy(_ => 0),
      seenImg' = 0.to(N - 1).mapBy(_ => 0),
      everDrained' = Set(),
    }
  }
  action init = initWith(FIX)
  action initPreFix = initWith(PREFIX)
  action initMemory = initWith(MEMORY)
  action initEmptyDeletes = initWith(EMPTYDELETES)

  action keepGhosts = all {
    classified' = classified, detached' = detached, golden' = golden, res' = res, deleted' = deleted,
    seenImg' = seenImg, everDrained' = everDrained,
  }

  // A fresh capture of the complete journal image.
  action capture = all {
    img' = nrows, fresh' = true,
    m' = m, nrows' = nrows, carrier' = carrier, auth' = auth, remote' = remote, remembered' = remembered,
    passes' = passes, keepGhosts,
  }

  // An untrusted or stale image (G5): any entry count for one scope, e.g. rows of a drained scope
  // reappearing in a later image, or a scope's entries missing from it.
  action tamper(s: int, v: int): bool = all {
    img' = img.set(s, v), fresh' = (fresh and v == nrows.get(s)),
    m' = m, nrows' = nrows, carrier' = carrier, auth' = auth, remote' = remote, remembered' = remembered,
    passes' = passes, keepGhosts,
  }

  pure def proven(c: bool, a: bool, i: int): bool = c and a and i > 0

  // canPrepareClosedJournalDetails, per scope.
  def canPrep(s: int): bool =
    proven(carrier.get(s), auth.get(s), img.get(s)) or (remote.get(s) and img.get(s) > 0) or
    (m.fix and img.get(s) == 0 and not(carrier.get(s) and auth.get(s)))

  // One scope's result: the membership path, the non-local retention, the drained scope, the held pages.
  // "abort" is the held fallback's whole-image currency failure on a stale image.
  def resultOf(s: int): str =
    if (m.memory and remembered.contains(s)) "empty"
    else if (proven(carrier.get(s), auth.get(s), img.get(s))) "collect"
    else if (remote.get(s) and img.get(s) > 0) "unclassified"
    else if (img.get(s) == 0) (if (m.fix) "empty" else if (nrows.get(s) == 0) "refused" else "abort")
    else if (fresh) "held-collect" else "abort"

  def deletes(s: int, r: str): int =
    if (r == "collect") (if (img.get(s) < nrows.get(s)) img.get(s) else nrows.get(s))
    else if (r == "held-collect") nrows.get(s)
    else if (r == "empty" and m.emptyDeletes) nrows.get(s)
    else 0

  // One reconciliation: classify every scope from this pass's image, then step B drains the
  // collectible rows it still finds natively.
  action classify = {
    val results = 0.to(N - 1).mapBy(s => resultOf(s))
    val isDetached = 0.to(N - 1).forall(s => canPrep(s))
    // The held fallback runs whenever the detached form is declined; it aborts on a stale image.
    val aborted = not(isDetached) and (not(fresh) or 0.to(N - 1).exists(s => results.get(s) == "abort"))
    val dels = 0.to(N - 1).mapBy(s => if (aborted) 0 else deletes(s, results.get(s)))
    val after = 0.to(N - 1).mapBy(s => nrows.get(s) - dels.get(s))
    all {
      passes < MAX_PASSES,
      passes' = passes + 1,
      classified' = not(aborted),
      detached' = isDetached,
      golden' = (fresh and 0.to(N - 1).forall(s => img.get(s) == 0 or proven(carrier.get(s), auth.get(s), img.get(s)) or remote.get(s))),
      res' = results,
      deleted' = dels,
      seenImg' = img,
      nrows' = after,
      carrier' = 0.to(N - 1).mapBy(s => carrier.get(s) and after.get(s) > 0),
      everDrained' = everDrained.union(0.to(N - 1).filter(s => after.get(s) == 0)),
      remembered' = if (aborted) remembered else remembered.union(0.to(N - 1).filter(s => results.get(s) == "empty")),
      m' = m, auth' = auth, remote' = remote, img' = img, fresh' = fresh,
    }
  }

  action step = any {
    capture,
    classify,
    nondet s = 0.to(N - 1).oneOf()
    nondet v = 0.to(R).oneOf()
    tamper(s, v),
  }

  val emptyRetains = classified implies 0.to(N - 1).forall(s => res.get(s) == "empty" implies deleted.get(s) == 0)
  val fromRows = classified implies 0.to(N - 1).forall(s => seenImg.get(s) > 0 implies res.get(s) != "empty")
  val withinRows = classified implies 0.to(N - 1).forall(s => deleted.get(s) <= seenImg.get(s))
  val steadyDetached = (classified and golden) implies detached
  val safety = emptyRetains and fromRows and withinRows and steadyDetached

  // Witnesses: a steady pass classifies a drained scope detached; a drained scope's rows reappear
  // in a later classified image.
  val drainedDetached = classified and detached and 0.to(N - 1).exists(s => seenImg.get(s) == 0 and res.get(s) == "empty")
  val reappeared = classified and 0.to(N - 1).exists(s => everDrained.contains(s) and seenImg.get(s) > 0)

  // Fixed starts for the runs: every scope's carrier and authority (ca), and whether scope 0 holds a
  // non-local row (rem).
  action initLocal(mo: Mode, ca: bool, rem: bool): bool = all {
    m' = mo,
    nrows' = 0.to(N - 1).mapBy(_ => R),
    carrier' = 0.to(N - 1).mapBy(_ => ca), auth' = 0.to(N - 1).mapBy(_ => ca),
    remote' = 0.to(N - 1).mapBy(s => rem and s == 0),
    img' = 0.to(N - 1).mapBy(_ => R), fresh' = true,
    remembered' = Set(), passes' = 0,
    classified' = false, detached' = false, golden' = false,
    res' = 0.to(N - 1).mapBy(_ => "none"), deleted' = 0.to(N - 1).mapBy(_ => 0),
    seenImg' = 0.to(N - 1).mapBy(_ => 0), everDrained' = Set(),
  }

  // Collected through its carrier and authority, drained, then retained as empty by a detached pass.
  run fixSteadyTest = initLocal(FIX, true, false).then(classify).then(capture).then(classify)
    .then(all { assert(safety and detached and res.get(0) == "empty" and deleted.get(0) == 0), capture })
  // A drained scope whose rows reappear in a later (stale) image is classified from them.
  run fixReappearTest = initLocal(FIX, true, true).then(classify).then(capture).then(classify).then(tamper(0, R))
    .then(classify).then(all { assert(safety and classified and res.get(0) == "unclassified"), capture })
  // Before the fix the drained scope takes the held fallback, whose readiness refuses.
  run preFixHeldTest = initLocal(PREFIX, true, false).then(classify).then(capture).then(classify)
    .then(all { assert(not(steadyDetached) and res.get(0) == "refused" and emptyRetains), capture })
  run memoryTest = initLocal(MEMORY, true, true).then(classify).then(capture).then(classify).then(tamper(0, R))
    .then(classify).then(all { assert(not(fromRows)), capture })
  // An image missing both scopes' entries (stale or untrusted) while the native rows are still there.
  run emptyDeletesTest = initLocal(EMPTYDELETES, false, false).then(tamper(0, 0)).then(tamper(1, 0)).then(classify)
    .then(all { assert(not(emptyRetains)), capture })
  run fixMissingEntriesTest = initLocal(FIX, false, false).then(tamper(0, 0)).then(tamper(1, 0)).then(classify)
    .then(all { assert(safety and detached and deleted.get(0) == 0 and nrows.get(0) == R), capture })
}
