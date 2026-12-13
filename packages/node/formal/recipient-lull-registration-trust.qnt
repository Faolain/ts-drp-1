module recipientLullRegistrationTrust {
  // Decision row 233: the recipient's received-turnover pass consumes its registration's current
  // trust, the same capability that already binds the pass's sealed close hold, instead of first
  // deriving that trust from durable bytes with a preliminary acquisition outside the hold. The
  // creator's lull already passes its registration's trust (creator-close.ts). The question this
  // model answers: does it change which trust the pass relies on?
  //
  // Before (mode "derive"): after the seal, the pass reads the durable chain outside the hold
  // (preliminary acquisition), authenticates it and derives the current trust. That trust must name
  // the same (object, epoch, anchor) the sealed hold is bound to (resolveRecoveryCloseHold refuses
  // otherwise). Inside the held native transaction it re-checks the preliminary source is current
  // (held.checkCurrent) and runs the complete protected acquisition.
  //
  // After (mode "trust"): the trust is the sealing registration's capability (source.currentTrust,
  // the same snapshot that resolved the hold). It is genuine (minted from verified signatures;
  // resolveSealRecoveryTrust), names the hold's binding, and the pre-hold floor read must equal it.
  // Inside the held native transaction the complete protected acquisition (all Cut/QC/ACL/snapshot
  // openings over fresh durable bytes, G5) must expose that same latest epoch and anchor, or the
  // pass refuses (chain-invalid); the hold's lifetime and the source are re-checked before commit
  // (G11). Nothing is carried across passes (G10/G22): each pass seals, holds and acquires afresh.
  //
  // Environment (all outside the native hold; a held transaction excludes writers, G12):
  //   foreign writes - another connection advances the chain, writes a different signed anchor at the
  //                    same epoch, or writes bytes that do not authenticate (G5);
  //   supersede      - a newer adoption replaces the registration (chain and registration advance);
  //   revoke         - the registration closes; its boundary's holds are released (any time).
  //
  // Modes:
  //   "derive"     - before this row (holds safety: the baseline the fix is compared with).
  //   "trust"      - this row (holds safety).
  //   "stale"      - mutant: the registration trust is consumed with no comparison against the durable
  //                  chain at all (stale registration trust after a foreign write; trustCurrent).
  //   "outside"    - mutant: the trust is compared only with the floor read before the hold, never
  //                  inside it (trust taken outside the hold; trustCurrent, checkedInHold).
  //   "revoked"    - mutant: the hold's lifetime is not re-checked, so a revoked registration's pass
  //                  still commits (liveAtCommit).
  //   "superseded" - mutant: the trust is read from the registration when the pass reconciles, not from
  //                  the registration that sealed the hold, and is not resolved against the hold
  //                  (a superseded registration's trust; boundToHold).
  //
  // Invariants (flags set at the commit, evaluated for every commit of every pass):
  //   trustCurrent  - the trust used equals the authenticated durable head at the commit, which is
  //                   exactly the trust the derive path relies on there (sameAsToday).
  //   boundToHold   - the trust used is the trust the sealed census (close hold) is bound to.
  //   checkedInHold - the trust was compared with the authenticated durable head inside the held
  //                   transaction, with no write after the comparison.
  //   liveAtCommit  - the hold (and so the sealing registration) was live at the commit.
  //   noNewAcceptance - a commit happens only where the derive path would also accept: authenticated
  //                   durable head equal to the hold's binding, hold live.
  pure val EMAX = 3
  pure val MAXW = 2
  pure val PASSES = 2
  pure val P_IDLE = 0
  pure val P_SEALED = 1
  pure val P_PRE = 2
  pure val P_HELD = 3
  pure val P_ACQ = 4
  pure val P_DONE = 5
  pure val P_REFUSED = 6

  var durE: int          // durable chain head: epoch, anchor, and whether its bytes authenticate
  var durA: int
  var durOk: bool
  var regE: int          // the registration's current trust (genuine capability), live, generation
  var regA: int
  var regLive: bool
  var regGen: int
  var holdE: int         // the sealed close hold's trust binding and custody
  var holdA: int
  var holdLive: bool
  var trE: int           // the trust the pass consumes
  var trA: int
  var checked: bool      // ghost: trust == authenticated durable head, compared inside the hold
  var phase: int
  var passes: int
  var events: int
  var commits: int
  var refusals: int
  var currentBad: bool
  var holdBad: bool
  var uncheckedBad: bool
  var liveBad: bool
  var acceptBad: bool

  val trustCurrent = not(currentBad)
  val boundToHold = not(holdBad)
  val checkedInHold = not(uncheckedBad)
  val liveAtCommit = not(liveBad)
  val noNewAcceptance = not(acceptBad)
  val sameAsToday = trustCurrent and boundToHold and noNewAcceptance
  val safety = trustCurrent and boundToHold and checkedInHold and liveAtCommit and noNewAcceptance

  // Witnesses.
  val commitAfterWrite = commits >= 1 and events >= 1 and safety
  val refusedThenCommitted = refusals >= 1 and commits >= 1 and safety

  def held(p: int): bool = p == P_HELD or p == P_ACQ

  action init = all {
    durE' = 1, durA' = 0, durOk' = true,
    regE' = 1, regA' = 0, regLive' = true, regGen' = 0,
    holdE' = 0, holdA' = 0, holdLive' = false,
    trE' = 0, trA' = 0, checked' = false,
    phase' = P_IDLE, passes' = 0, events' = 0, commits' = 0, refusals' = 0,
    currentBad' = false, holdBad' = false, uncheckedBad' = false, liveBad' = false, acceptBad' = false,
  }

  action keepDur = all { durE' = durE, durA' = durA, durOk' = durOk }
  action keepReg = all { regE' = regE, regA' = regA, regLive' = regLive, regGen' = regGen }
  action keepHold = all { holdE' = holdE, holdA' = holdA, holdLive' = holdLive }
  action keepPass = all { trE' = trE, trA' = trA, checked' = checked, phase' = phase, passes' = passes,
    commits' = commits, refusals' = refusals }
  action keepFlags = all { currentBad' = currentBad, holdBad' = holdBad, uncheckedBad' = uncheckedBad,
    liveBad' = liveBad, acceptBad' = acceptBad }

  // A foreign connection writes the durable chain (never while a pass holds its native exclusions).
  action foreignWrite(kind: str, a: int): bool = all {
    not(held(phase)), events < MAXW,
    if (kind == "advance") all { durE < EMAX, durE' = durE + 1, durA' = a, durOk' = true }
    else if (kind == "fork") all { durE' = durE, durA' = 1 - durA, durOk' = true }
    else all { durE' = durE, durA' = durA, durOk' = false },
    events' = events + 1, checked' = false,
    trE' = trE, trA' = trA, phase' = phase, passes' = passes, commits' = commits, refusals' = refusals,
    keepReg, keepHold, keepFlags,
  }

  // A newer adoption replaces the registration (its own write advances the chain).
  action supersede(a: int): bool = all {
    not(held(phase)), events < MAXW, durE < EMAX,
    durE' = durE + 1, durA' = a, durOk' = true,
    regE' = durE + 1, regA' = a, regLive' = regLive, regGen' = regGen + 1,
    events' = events + 1, checked' = false,
    trE' = trE, trA' = trA, phase' = phase, passes' = passes, commits' = commits, refusals' = refusals,
    keepHold, keepFlags,
  }

  // The registration closes; its boundary's holds are released (asynchronously, at any time).
  action revoke = all {
    events < MAXW, regLive,
    regLive' = false, holdLive' = false,
    events' = events + 1,
    regE' = regE, regA' = regA, regGen' = regGen, holdE' = holdE, holdA' = holdA,
    keepDur, keepPass, keepFlags,
  }

  // The pass's boundary: the live registration seals its census; the hold is bound to the
  // registration's trust. The trust mode takes the trust from this same registration snapshot.
  action seal(mode: str): bool = all {
    phase == P_IDLE, passes < PASSES, regLive,
    holdE' = regE, holdA' = regA, holdLive' = true,
    trE' = if (mode == "derive" or mode == "superseded") 0 else regE,
    trA' = if (mode == "derive" or mode == "superseded") 0 else regA,
    phase' = P_SEALED, passes' = passes + 1, checked' = false,
    events' = events, commits' = commits, refusals' = refusals,
    keepDur, keepReg, keepFlags,
  }

  action refuse = all {
    phase' = P_REFUSED, refusals' = refusals + 1,
    trE' = trE, trA' = trA, checked' = checked, passes' = passes, commits' = commits,
  }

  // Before the hold. derive: the preliminary acquisition authenticates the durable chain, derives
  // the trust, and that trust must resolve the sealed hold. trust/outside: the floor read must equal
  // the consumed trust. superseded: reads the registration now and skips the hold resolution.
  // stale: no comparison.
  action preHold(mode: str): bool = all {
    phase == P_SEALED,
    if (mode == "derive")
      if (durOk and durE == holdE and durA == holdA)
        all { trE' = durE, trA' = durA, phase' = P_PRE, checked' = false,
          passes' = passes, commits' = commits, refusals' = refusals }
      else refuse
    else if (mode == "superseded")
      if (regE == durE and regA == durA)
        all { trE' = regE, trA' = regA, phase' = P_PRE, checked' = false,
          passes' = passes, commits' = commits, refusals' = refusals }
      else refuse
    else if (mode == "stale")
      all { phase' = P_PRE, trE' = trE, trA' = trA, checked' = false,
        passes' = passes, commits' = commits, refusals' = refusals }
    else
      if (durE == trE and durA == trA and trE == holdE and trA == holdA)
        all { phase' = P_PRE, trE' = trE, trA' = trA, checked' = false,
          passes' = passes, commits' = commits, refusals' = refusals }
      else refuse,
    events' = events, keepDur, keepReg, keepHold, keepFlags,
  }

  // Every native exclusion starts (writers now queue behind the hold).
  action acquireHold = all {
    phase == P_PRE,
    phase' = P_HELD,
    trE' = trE, trA' = trA, checked' = checked, passes' = passes, commits' = commits, refusals' = refusals,
    events' = events, keepDur, keepReg, keepHold, keepFlags,
  }

  // The complete protected acquisition over fresh durable bytes inside the hold. It authenticates
  // (G5). derive: the preliminary source must still be current (held.checkCurrent). trust: the
  // acquisition's latest epoch and anchor must equal the consumed trust (chain-invalid otherwise).
  // The hold's lifetime is checked (revoked skips it). stale/outside skip the trust comparison.
  action acquire(mode: str): bool = all {
    phase == P_HELD,
    val authentic = durOk
    val live = mode == "revoked" or holdLive
    val compares = not(mode == "stale" or mode == "outside")
    val equal = durE == trE and durA == trA
    if (authentic and live and (not(compares) or equal))
      all { phase' = P_ACQ, checked' = (compares and equal),
        trE' = trE, trA' = trA, passes' = passes, commits' = commits, refusals' = refusals }
    else refuse,
    events' = events, keepDur, keepReg, keepHold, keepFlags,
  }

  // Reconcile and commit, after re-checking the hold's lifetime and the source (G11).
  action commit(mode: str): bool = all {
    phase == P_ACQ,
    val live = mode == "revoked" or holdLive
    if (live) all {
      currentBad' = (currentBad or not(durOk) or trE != durE or trA != durA),
      holdBad' = (holdBad or trE != holdE or trA != holdA),
      uncheckedBad' = (uncheckedBad or not(checked)),
      liveBad' = (liveBad or not(holdLive)),
      acceptBad' = (acceptBad or not(durOk and durE == holdE and durA == holdA and holdLive)),
      phase' = P_DONE, commits' = commits + 1,
      trE' = trE, trA' = trA, checked' = checked, passes' = passes, refusals' = refusals,
    } else all { refuse, keepFlags },
    events' = events, keepDur, keepReg, keepHold,
  }

  // The pass ends; its hold is released. The next pass starts from nothing (G10, G22).
  action release = all {
    phase == P_DONE or phase == P_REFUSED,
    phase' = P_IDLE, holdLive' = false, holdE' = holdE, holdA' = holdA, checked' = false,
    trE' = trE, trA' = trA, passes' = passes, commits' = commits, refusals' = refusals,
    events' = events, keepDur, keepReg, keepFlags,
  }

  action stay = all { events' = events, keepDur, keepReg, keepHold, keepPass, keepFlags }

  action stepMode(mode: str): bool = {
    nondet kind = Set("advance", "fork", "junk").oneOf()
    nondet a = Set(0, 1).oneOf()
    any { foreignWrite(kind, a), supersede(a), revoke, seal(mode), preHold(mode), acquireHold,
      acquire(mode), commit(mode), release, stay }
  }
  action stepDerive = stepMode("derive")
  action stepTrust = stepMode("trust")
  action stepStale = stepMode("stale")
  action stepOutside = stepMode("outside")
  action stepRevoked = stepMode("revoked")
  action stepSuperseded = stepMode("superseded")

  // Quiet chain: the trust path commits with the very trust the derive path derives.
  run trustCommitsSameTrustTest =
    init.then(seal("trust")).then(preHold("trust")).then(acquireHold).then(acquire("trust")).then(commit("trust"))
      .then(all { assert(safety and commits == 1 and trE == durE and trA == durA), stay })

  run deriveCommitsTest =
    init.then(seal("derive")).then(preHold("derive")).then(acquireHold).then(acquire("derive")).then(commit("derive"))
      .then(all { assert(safety and commits == 1 and trE == 1), stay })

  // A foreign write between the floor read and the hold: the trust path refuses inside the hold.
  run trustRefusesWriteBeforeHoldTest =
    init.then(seal("trust")).then(preHold("trust")).then(foreignWrite("advance", 1)).then(acquireHold)
      .then(acquire("trust")).then(all { assert(phase == P_REFUSED and safety), stay })

  // Mutant outside: the same write is missed and the pass commits a stale trust.
  run outsideCommitsStaleTest =
    init.then(seal("outside")).then(preHold("outside")).then(foreignWrite("advance", 1)).then(acquireHold)
      .then(acquire("outside")).then(commit("outside"))
      .then(all { assert(not(trustCurrent) and not(checkedInHold)), stay })

  // Mutant stale: a write after the seal; no comparison at all.
  run staleCommitsStaleTest =
    init.then(seal("stale")).then(foreignWrite("fork", 0)).then(preHold("stale")).then(acquireHold)
      .then(acquire("stale")).then(commit("stale"))
      .then(all { assert(not(trustCurrent)), stay })

  // Mutant revoked: the registration closes inside the pass; the pass still commits.
  run revokedCommitsTest =
    init.then(seal("revoked")).then(preHold("revoked")).then(acquireHold).then(revoke)
      .then(acquire("revoked")).then(commit("revoked"))
      .then(all { assert(not(liveAtCommit)), stay })

  // ... while the trust path refuses.
  run trustRefusesRevokedTest =
    init.then(seal("trust")).then(preHold("trust")).then(acquireHold).then(revoke)
      .then(acquire("trust")).then(all { assert(phase == P_REFUSED and safety), stay })

  // Mutant superseded: a newer adoption after the seal; the fresh registration trust matches the new
  // chain but not the census the hold sealed.
  run supersededCommitsTest =
    init.then(seal("superseded")).then(supersede(1)).then(preHold("superseded")).then(acquireHold)
      .then(acquire("superseded")).then(commit("superseded"))
      .then(all { assert(not(boundToHold)), stay })

  // ... while the trust path refuses at the floor read.
  run trustRefusesSupersededTest =
    init.then(seal("trust")).then(supersede(1)).then(preHold("trust"))
      .then(all { assert(phase == P_REFUSED and safety), stay })

  // Two passes, a write between them: the second pass seals with the superseding registration.
  run trustSecondPassAfterSupersedeTest =
    init.then(seal("trust")).then(preHold("trust")).then(acquireHold).then(acquire("trust")).then(commit("trust"))
      .then(release).then(supersede(1)).then(seal("trust")).then(preHold("trust")).then(acquireHold)
      .then(acquire("trust")).then(commit("trust"))
      .then(all { assert(safety and commits == 2 and trE == 2), stay })
}
