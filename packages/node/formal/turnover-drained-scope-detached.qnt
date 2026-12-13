module turnoverDrainedScopeDetached {
  // Track 50 T1 F3 (docs/realtime-latency/tracks/50-turnover-off-close): a steady received turnover
  // pass classifies its closed journal detached; a drained scope only ever means retain; a received
  // close's authority read under the held lifetime never authorizes a deletion by itself.
  //
  // Each pass captures the journal's complete image (scope headers and accepted entries) and
  // classifies every closed scope from it (creator-closed-rollback-data.ts
  // prepareClosedJournalDetails).
  //   - A scope with a carrier and an authority is collectible.
  //   - A scope with a non-local row stays retained ("unclassified").
  //   - A local scope with neither carrier nor authority needs the held fallback: native readiness
  //     and pages under the close lifetime. Its final whole-image currency check aborts the pass on a
  //     stale image.
  // The detached form (canPrepareClosedJournalDetails) runs only when no scope needs that fallback.
  //
  // An authority comes from the recovery role proofs, or, outside the recovery window, from the
  // scope's own kept received-close membership envelope. The held lifetime re-verifies that envelope
  // against the pinned genesis (readClosedJournalAuthority). Collection drains a scope's rows and
  // strips its carrier; its header stays.
  //
  // Step B (the installer) deletes only rows that are still there, and only after recomputing the
  // scope's authority from bytes it binds itself (G9: closedJournalHeaderAuthenticates). The image
  // and every carrier are untrusted (G5). An image may be stale, and envelope bytes may change between
  // the classifier's read and the install.
  //
  // Before the fix:
  //   - a drained scope (the image holds none of its entries) needed the held fallback, only for its
  //     readiness read to refuse;
  //   - a scope authenticated only by its received envelope also needed it, because only the held
  //     loop read that authority.
  // With the fix:
  //   - the image alone retains a drained scope as "empty";
  //   - the envelope authority is read under the same held lifetime, in the same pass as the image,
  //     and handed to the detached form.
  //
  // Properties:
  //   emptyRetains      - a scope classified "empty" loses nothing (G9; G14: absent receipt means retain).
  //   fromRows          - a scope whose captured image holds entries is classified from them, never
  //                       "empty" (nothing outlives the pass, G10).
  //   withinRows        - an install deletes no more of a scope's rows than its classification's image showed.
  //   collectAuthorized - every deleted row's scope is authorized at install time, by a role authority
  //                       or by its envelope as it verifies then (G9).
  //   steadyDetached    - a golden pass classifies detached. Golden means: fresh image; every scope is
  //                       drained, non-local, or has a carrier with a role or verifying envelope authority.
  //
  // Variants:
  //   init              - the fix: every property holds.
  //   initPreFix        - before the fix (drained scopes and envelope scopes need the held fallback): violates steadyDetached.
  //   initPreEnvelope   - drained fix only (envelope authority not read for the detached form): violates steadyDetached.
  //   initMemory        - mutant, "empty" remembered across passes: violates fromRows.
  //   initEmptyDeletes  - mutant, "empty" drains whatever the native scope still holds: violates emptyRetains.
  //   initTrustEnvelope - mutant, an envelope is trusted without verification and the installer trusts
  //                       the classifier: violates collectAuthorized.
  //   initNoRecheck     - mutant, the installer trusts the classifier's authority copy; an envelope changes
  //                       between the read and the install: violates collectAuthorized.
  pure val N = 2          // closed scopes
  pure val R = 2          // rows per closed scope
  pure val MAX_PASSES = 4

  type Mode = { drained: bool, capture: bool, memory: bool, emptyDeletes: bool, trustEnv: bool, recheck: bool }
  pure val FIX: Mode = { drained: true, capture: true, memory: false, emptyDeletes: false, trustEnv: false, recheck: true }
  pure val PREFIX: Mode = { drained: false, capture: false, memory: false, emptyDeletes: false, trustEnv: false, recheck: true }
  pure val PREENVELOPE: Mode = { drained: true, capture: false, memory: false, emptyDeletes: false, trustEnv: false, recheck: true }
  pure val MEMORY: Mode = { drained: true, capture: true, memory: true, emptyDeletes: false, trustEnv: false, recheck: true }
  pure val EMPTYDELETES: Mode = { drained: true, capture: true, memory: false, emptyDeletes: true, trustEnv: false, recheck: true }
  pure val TRUSTENV: Mode = { drained: true, capture: true, memory: false, emptyDeletes: false, trustEnv: true, recheck: false }
  pure val NORECHECK: Mode = { drained: true, capture: true, memory: false, emptyDeletes: false, trustEnv: false, recheck: false }

  var m: Mode
  var nrows: int -> int        // native accepted entries of each closed scope
  var carrier: int -> bool     // native closed membership carrier (stripped when the scope drains)
  var auth: int -> bool        // a recovery-role journal membership authority for the scope
  var env: int -> bool         // the carrier is a received-close membership envelope
  var envOk: int -> bool       // the envelope's current bytes verify against the pinned genesis
  var remote: int -> bool      // the scope holds a non-local row
  var img: int -> int          // the captured image's entries of each scope
  var fresh: bool              // the image equals the native journal
  var remembered: Set[int]     // mutant memory of "empty" scopes
  var passes: int
  var pending: bool            // a classification awaits its install
  var plan: int -> int         // rows the pending classification would collect per scope
  // Ghosts.
  var classified: bool         // the last pass produced a classification (the held fallback aborts on a stale image)
  var installed: bool          // the last step was an install
  var detached: bool
  var golden: bool
  var res: int -> str
  var deleted: int -> int
  var seenImg: int -> int
  var authorizedAtInstall: int -> bool
  var everDrained: Set[int]    // scopes some install drained

  action initWith(mo: Mode): bool = {
    nondet c = 0.to(N - 1).setOfMaps(Bool).oneOf()
    nondet a = 0.to(N - 1).setOfMaps(Bool).oneOf()
    nondet e = 0.to(N - 1).setOfMaps(Bool).oneOf()
    nondet ok = 0.to(N - 1).setOfMaps(Bool).oneOf()
    nondet r = 0.to(N - 1).setOfMaps(Bool).oneOf()
    initState(mo, c, a, e, ok, r)
  }
  action initState(mo: Mode, c: int -> bool, a: int -> bool, e: int -> bool, ok: int -> bool, r: int -> bool): bool = all {
    m' = mo,
    nrows' = 0.to(N - 1).mapBy(_ => R),
    carrier' = c, auth' = a, env' = e, envOk' = ok, remote' = r,
    img' = 0.to(N - 1).mapBy(_ => R),
    fresh' = true,
    remembered' = Set(), passes' = 0, pending' = false,
    plan' = 0.to(N - 1).mapBy(_ => 0),
    classified' = false, installed' = false, detached' = false, golden' = false,
    res' = 0.to(N - 1).mapBy(_ => "none"),
    deleted' = 0.to(N - 1).mapBy(_ => 0),
    seenImg' = 0.to(N - 1).mapBy(_ => 0),
    authorizedAtInstall' = 0.to(N - 1).mapBy(_ => true),
    everDrained' = Set(),
  }
  action init = initWith(FIX)
  action initPreFix = initWith(PREFIX)
  action initPreEnvelope = initWith(PREENVELOPE)
  action initMemory = initWith(MEMORY)
  action initEmptyDeletes = initWith(EMPTYDELETES)
  action initTrustEnvelope = initWith(TRUSTENV)
  action initNoRecheck = initWith(NORECHECK)

  action keepClassification = all {
    pending' = pending, plan' = plan, classified' = classified, detached' = detached, golden' = golden,
    res' = res, seenImg' = seenImg, remembered' = remembered,
  }
  action keepInstall = all {
    installed' = false, deleted' = deleted, authorizedAtInstall' = authorizedAtInstall, everDrained' = everDrained,
  }
  action keepStore = all {
    m' = m, nrows' = nrows, carrier' = carrier, auth' = auth, env' = env, remote' = remote, passes' = passes,
  }

  // A fresh capture of the complete journal image.
  action capture = all {
    not(pending), img' = nrows, fresh' = true, envOk' = envOk,
    keepStore, keepClassification, keepInstall,
  }

  // An untrusted or stale image (G5): any entry count for one scope, e.g. rows of a drained scope
  // reappearing in a later image, or a scope's entries missing from it.
  action tamper(s: int, v: int): bool = all {
    not(pending), img' = img.set(s, v), fresh' = (fresh and v == nrows.get(s)), envOk' = envOk,
    keepStore, keepClassification, keepInstall,
  }

  // The envelope bytes change (G5), e.g. between the classifier's authority read and the install.
  action rewriteEnvelope(s: int): bool = all {
    env.get(s), envOk' = envOk.set(s, false), img' = img, fresh' = fresh,
    keepStore, keepClassification, keepInstall,
  }

  // The held lifetime's authority read of a scope's received envelope (the mutant skips verification).
  def received(s: int): bool = carrier.get(s) and env.get(s) and (envOk.get(s) or m.trustEnv)
  def heldAuth(s: int): bool = auth.get(s) or received(s)
  def detAuth(s: int): bool = auth.get(s) or (m.capture and received(s))
  pure def proven(c: bool, a: bool, i: int): bool = c and a and i > 0

  // canPrepareClosedJournalDetails, per scope.
  def canPrep(s: int): bool =
    proven(carrier.get(s), detAuth(s), img.get(s)) or (remote.get(s) and img.get(s) > 0) or
    (m.drained and img.get(s) == 0 and not(carrier.get(s) and detAuth(s)))

  // One scope's result: the membership path, the non-local retention, the drained scope, the held pages.
  // "abort" is the held fallback's whole-image currency failure on a stale image.
  def resultOf(s: int, a: bool): str =
    if (m.memory and remembered.contains(s)) "empty"
    else if (proven(carrier.get(s), a, img.get(s))) "collect"
    else if (remote.get(s) and img.get(s) > 0) "unclassified"
    else if (img.get(s) == 0) (if (m.drained) "empty" else if (nrows.get(s) == 0) "refused" else "abort")
    else if (fresh) "held-collect" else "abort"

  def planOf(s: int, r: str): int =
    if (r == "collect" or r == "held-collect") img.get(s)
    else if (r == "empty" and m.emptyDeletes) R
    else 0

  // A scope is authorized at install time by a role authority or its envelope as it verifies now.
  def authorizedNow(s: int): bool = auth.get(s) or (carrier.get(s) and env.get(s) and envOk.get(s))

  // One reconciliation's classification over this pass's image (the authority read in the same held
  // lifetime as the image it is paired with).
  action classify = {
    val isDetached = 0.to(N - 1).forall(s => canPrep(s))
    val results = 0.to(N - 1).mapBy(s => resultOf(s, if (isDetached) detAuth(s) else heldAuth(s)))
    // The held fallback runs whenever the detached form is declined; it aborts on a stale image.
    val aborted = not(isDetached) and (not(fresh) or 0.to(N - 1).exists(s => results.get(s) == "abort"))
    all {
      not(pending), passes < MAX_PASSES,
      passes' = passes + 1,
      pending' = not(aborted),
      plan' = 0.to(N - 1).mapBy(s => if (aborted) 0 else planOf(s, results.get(s))),
      classified' = not(aborted),
      detached' = isDetached,
      golden' = (fresh and 0.to(N - 1).forall(s => img.get(s) == 0 or remote.get(s) or
        proven(carrier.get(s), authorizedNow(s), img.get(s)))),
      res' = results,
      seenImg' = img,
      remembered' = if (aborted) remembered else remembered.union(0.to(N - 1).filter(s => results.get(s) == "empty")),
      m' = m, nrows' = nrows, carrier' = carrier, auth' = auth, env' = env, envOk' = envOk, remote' = remote,
      img' = img, fresh' = fresh, keepInstall,
    }
  }

  // Step B: delete planned rows still present natively, after recomputing the scope's authority from the
  // bytes it binds (the mutants trust the classifier's copy). "empty" with the emptyDeletes mutant drains
  // whatever is there.
  action install = {
    val dels = 0.to(N - 1).mapBy(s =>
      if (plan.get(s) == 0) 0
      else if (res.get(s) == "empty") nrows.get(s)
      else if (m.recheck and not(authorizedNow(s))) 0
      else if (plan.get(s) < nrows.get(s)) plan.get(s) else nrows.get(s))
    val after = 0.to(N - 1).mapBy(s => nrows.get(s) - dels.get(s))
    all {
      pending,
      pending' = false,
      installed' = true,
      deleted' = dels,
      authorizedAtInstall' = 0.to(N - 1).mapBy(s => res.get(s) == "empty" or res.get(s) == "held-collect" or authorizedNow(s)),
      nrows' = after,
      carrier' = 0.to(N - 1).mapBy(s => carrier.get(s) and after.get(s) > 0),
      everDrained' = everDrained.union(0.to(N - 1).filter(s => after.get(s) == 0)),
      plan' = plan, classified' = classified, detached' = detached, golden' = golden, res' = res, seenImg' = seenImg,
      remembered' = remembered,
      m' = m, auth' = auth, env' = env, envOk' = envOk, remote' = remote, img' = img, fresh' = fresh, passes' = passes,
    }
  }

  action step = any {
    capture,
    classify,
    install,
    {
      nondet s = 0.to(N - 1).oneOf()
      nondet v = 0.to(R).oneOf()
      any { tamper(s, v), rewriteEnvelope(s) }
    },
  }

  val emptyRetains = installed implies 0.to(N - 1).forall(s => res.get(s) == "empty" implies deleted.get(s) == 0)
  val fromRows = classified implies 0.to(N - 1).forall(s => seenImg.get(s) > 0 implies res.get(s) != "empty")
  val withinRows = installed implies 0.to(N - 1).forall(s => deleted.get(s) <= seenImg.get(s))
  val collectAuthorized = installed implies 0.to(N - 1).forall(s => deleted.get(s) > 0 implies authorizedAtInstall.get(s))
  val steadyDetached = (classified and golden) implies detached
  val safety = emptyRetains and fromRows and withinRows and collectAuthorized and steadyDetached

  // Witnesses: a steady pass classifies a drained scope detached; a drained scope's rows reappear in a
  // later classified image; the installer refuses a planned collection whose envelope no longer verifies.
  val drainedDetached = classified and detached and 0.to(N - 1).exists(s => seenImg.get(s) == 0 and res.get(s) == "empty")
  val reappeared = classified and 0.to(N - 1).exists(s => everDrained.contains(s) and seenImg.get(s) > 0)
  val staleRefused = installed and 0.to(N - 1).exists(s => plan.get(s) > 0 and res.get(s) == "collect" and deleted.get(s) == 0)

  pure val ALL = 0.to(N - 1).mapBy(_ => true)
  pure val NONE = 0.to(N - 1).mapBy(_ => false)
  pure val FIRST = 0.to(N - 1).mapBy(s => s == 0)

  // Role authority: collected, drained, then retained as empty by a detached pass.
  run fixSteadyTest = initState(FIX, ALL, ALL, NONE, NONE, NONE).then(classify).then(install).then(capture).then(classify)
    .then(all { assert(safety and detached and res.get(0) == "empty"), install })
  // Envelope authority only (recipient scopes outside the recovery window): detached, collected.
  run fixEnvelopeTest = initState(FIX, ALL, NONE, ALL, ALL, NONE).then(classify)
    .then(all { assert(safety and detached and res.get(0) == "collect"), install })
    .then(all { assert(safety and deleted.get(0) == R), capture })
  run preEnvelopeHeldTest = initState(PREENVELOPE, ALL, NONE, ALL, ALL, NONE).then(classify)
    .then(all { assert(not(steadyDetached) and res.get(0) == "collect"), install })
  // The envelope changes between the classifier's read and the install: the installer refuses (G9).
  run fixEnvelopeRewriteTest = initState(FIX, ALL, NONE, ALL, ALL, NONE).then(classify).then(rewriteEnvelope(0)).then(install)
    .then(all { assert(safety and staleRefused and nrows.get(0) == R), capture })
  run noRecheckTest = initState(NORECHECK, ALL, NONE, ALL, ALL, NONE).then(classify).then(rewriteEnvelope(0)).then(install)
    .then(all { assert(not(collectAuthorized)), capture })
  run trustEnvelopeTest = initState(TRUSTENV, ALL, NONE, ALL, NONE, NONE).then(classify).then(install)
    .then(all { assert(not(collectAuthorized)), capture })
  // A drained scope whose rows reappear in a later (stale) image is classified from them.
  run fixReappearTest = initState(FIX, ALL, ALL, NONE, NONE, FIRST).then(classify).then(install).then(capture).then(classify)
    .then(install).then(tamper(0, R)).then(classify)
    .then(all { assert(safety and classified and res.get(0) == "unclassified"), install })
  // Before the fix the drained scope takes the held fallback, whose readiness refuses.
  run preFixHeldTest = initState(PREFIX, ALL, ALL, NONE, NONE, NONE).then(classify).then(install).then(capture).then(classify)
    .then(all { assert(not(steadyDetached) and res.get(0) == "refused"), install })
  run memoryTest = initState(MEMORY, ALL, ALL, NONE, NONE, FIRST).then(classify).then(install).then(capture).then(classify)
    .then(install).then(tamper(0, R)).then(classify).then(all { assert(not(fromRows)), install })
  // An image missing both scopes' entries (stale or untrusted) while the native rows are still there.
  run emptyDeletesTest = initState(EMPTYDELETES, NONE, NONE, NONE, NONE, NONE).then(tamper(0, 0)).then(tamper(1, 0)).then(classify)
    .then(install).then(all { assert(not(emptyRetains)), capture })
  run fixMissingEntriesTest = initState(FIX, NONE, NONE, NONE, NONE, NONE).then(tamper(0, 0)).then(tamper(1, 0)).then(classify)
    .then(install).then(all { assert(safety and detached and deleted.get(0) == 0 and nrows.get(0) == R), capture })
}
