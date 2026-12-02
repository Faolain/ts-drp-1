module prepareTurnCensusChecks {
  // A drain's batched preparation turn (prepareReplacements -> withActiveRebaseDependencies with a source
  // batch). The drain classified its rows earlier (readRebaseOutbox). The turn:
  //   seal         the hold's complete recovery census: it authenticates every active source afresh under
  //                the CURRENT trust (a revoked author's source does not authenticate: the seal refuses)
  //   borrow       a hold check (lifetime.borrowDependencies)
  //   outerBegin   the turn's checkWhile opens with a hold check
  //   innerBegin   (before the fix) the preparation's nested checkWhile opens with a hold check
  //   derive       the synchronous, effect-free derivation of every source's disposition
  //   innerEnd     (before the fix) the nested checkWhile closes with a hold check
  //   outerEnd     the turn's checkWhile closes with a hold check; only then do the decisions leave the turn
  // The turn holds its native reservations (issuance, journal and image stores) from before the seal to
  // after outerEnd: no writer may change those stores. In-memory registration state (graph version, index,
  // pending ingress, rebase state, displaced source) may change at any await; it only moves forward (a
  // version, a fresh frozen object), as does a revocation (a later trust). Store writes carry a revision,
  // so the stores never return to an earlier state either.
  //
  // A hold check is the complete census (classify everything again, equal to the sealed census or refused),
  // or, after the fix, the hold's unchanged-census cell: it reuses the seal's classification only when the
  // native census and the outbox pages (store), the bound trust context (trust) and the live binding (mem)
  // are all equal to what the seal classified; otherwise it is the complete census.
  //
  // Claims:
  //  - safety: an accepted turn derived from exactly the sealed state, which authenticated.
  //  - (a) dropping the nested pair: the outer pair, under the same reservation, refuses every change the
  //    nested pair would have caught, even if a writer could bypass the reservation and write between the
  //    outer begin and the derivation (stepFixWriter holds; stepNoOuterEnd, which drops the closing check
  //    too, violates).
  //  - (b) the cell: a changed page byte or a revocation after the seal still refuses; a cell that skips
  //    either comparison violates (stepIgnorePagesWriter, stepIgnoreTrust).
  //  - work: an accepted turn classified once, at the seal. Before the fix (every check complete, nested
  //    pair present) it classified six times (stepPreFix violates boundedClassification).
  pure val MAXV = 2
  type Snap = { store: int, mem: int, trust: int }
  // The drain classified its sources under trust 0. Any later trust is a revocation of their author.
  pure def authentic(t: int): bool = t == 0

  // Turn phases: 0 seal, 1 borrow, 2 outerBegin, 3 innerBegin, 4 derive, 5 innerEnd, 6 outerEnd, 7 done.
  var pc: int
  var store: int
  var mem: int
  var trust: int
  var sealedSnap: Snap
  var cell: Snap
  var cellValid: bool
  var derived: Snap
  var outcome: str
  var completes: int
  var writeBeforeDerive: bool
  var lastPath: str

  val now: Snap = { store: store, mem: mem, trust: trust }

  val safety = outcome == "accepted" implies (derived == sealedSnap and authentic(derived.trust))
  val noAcceptAfterWriteBeforeDerive = not(writeBeforeDerive and outcome == "accepted")
  val boundedClassification = outcome == "accepted" implies completes <= 1

  // Witnesses (expected violated: each path is reachable).
  val neverAccepted = outcome != "accepted"
  val neverRefusedAfterSeal = not(outcome == "refused" and completes >= 2)
  val neverReused = lastPath != "reuse"
  val neverWriteBeforeDeriveRefused = not(writeBeforeDerive and outcome == "refused")

  action init = all {
    pc' = 0, store' = 0, mem' = 0, trust' = 0,
    sealedSnap' = { store: 0, mem: 0, trust: 0 }, cell' = { store: 0, mem: 0, trust: 0 }, cellValid' = false,
    derived' = { store: -1, mem: -1, trust: -1 }, outcome' = "running", completes' = 0,
    writeBeforeDerive' = false, lastPath' = "init",
  }

  action unchangedTurn = all {
    pc' = pc, sealedSnap' = sealedSnap, cell' = cell, cellValid' = cellValid, derived' = derived,
    outcome' = outcome, completes' = completes, lastPath' = lastPath,
  }

  // Before the seal any store may change (the drain classified, the turn has not reserved yet). During the
  // turn a store write needs a writer that bypasses the reservation (writesDuringTurn).
  action storeWrite(bypass: bool): bool = all {
    pc < 7, store < MAXV, if (bypass) true else pc == 0,
    store' = store + 1, mem' = mem, trust' = trust,
    writeBeforeDerive' = (writeBeforeDerive or pc == 3 or pc == 4),
    unchangedTurn,
  }
  action memWrite = all {
    pc < 7, mem < MAXV, mem' = mem + 1, store' = store, trust' = trust,
    writeBeforeDerive' = (writeBeforeDerive or pc == 3 or pc == 4),
    unchangedTurn,
  }
  action revoke = all {
    pc < 7, trust < MAXV, trust' = trust + 1, store' = store, mem' = mem,
    writeBeforeDerive' = (writeBeforeDerive or pc == 3 or pc == 4),
    unchangedTurn,
  }

  pure def nextPc(p: int, inner: bool): int =
    if (p == 2 and not(inner)) 4 else if (p == 4 and not(inner)) 6 else p + 1

  // One hold check: the cell when it may answer, else the complete census.
  action holdCheck(inner: bool, reuse: bool, comparePages: bool, compareTrust: bool): bool =
    val hit = reuse and cellValid and (not(comparePages) or now.store == cell.store) and
      (not(compareTrust) or now.trust == cell.trust) and now.mem == cell.mem
    val ok = now == sealedSnap and authentic(now.trust)
    if (hit) all {
      pc' = nextPc(pc, inner), outcome' = outcome, completes' = completes, lastPath' = "reuse",
      cell' = cell, cellValid' = cellValid,
    } else all {
      pc' = if (ok) nextPc(pc, inner) else 7, outcome' = if (ok) outcome else "refused",
      completes' = completes + 1, lastPath' = "complete",
      cell' = if (ok) now else cell, cellValid' = (cellValid or (ok and reuse)),
    }

  action turnStep(inner: bool, reuse: bool, comparePages: bool, compareTrust: bool, outerEnd: bool): bool =
    // The seal: always the complete census, under the current trust.
    val sealOk = authentic(trust)
    all {
      pc < 7, store' = store, mem' = mem, trust' = trust, writeBeforeDerive' = writeBeforeDerive,
      if (pc == 0) all {
        pc' = if (sealOk) 1 else 7, outcome' = if (sealOk) "running" else "refused", completes' = completes + 1,
        sealedSnap' = now, cell' = now, cellValid' = (sealOk and reuse), derived' = derived, lastPath' = "seal",
      } else if (pc == 4) all {
        pc' = nextPc(4, inner), derived' = now, sealedSnap' = sealedSnap, cell' = cell, cellValid' = cellValid,
        outcome' = outcome, completes' = completes, lastPath' = "derive",
      } else if (pc == 6 and not(outerEnd)) all {
        pc' = 7, outcome' = "running", derived' = derived, sealedSnap' = sealedSnap, cell' = cell, cellValid' = cellValid,
        completes' = completes, lastPath' = "no-outer-end",
      } else all {
        holdCheck(inner, reuse, comparePages, compareTrust),
        derived' = derived, sealedSnap' = sealedSnap,
      },
    }

  // The turn's last successful check releases the decisions.
  action accept = all {
    pc == 7, outcome == "running",
    outcome' = "accepted",
    pc' = pc, store' = store, mem' = mem, trust' = trust, sealedSnap' = sealedSnap, cell' = cell, cellValid' = cellValid,
    derived' = derived, completes' = completes, writeBeforeDerive' = writeBeforeDerive, lastPath' = lastPath,
  }

  // A finished turn stays finished.
  action finished = all {
    pc == 7, outcome != "running",
    pc' = pc, store' = store, mem' = mem, trust' = trust, sealedSnap' = sealedSnap, cell' = cell, cellValid' = cellValid,
    derived' = derived, outcome' = outcome, completes' = completes, writeBeforeDerive' = writeBeforeDerive, lastPath' = lastPath,
  }

  action stepWith(inner: bool, reuse: bool, comparePages: bool, compareTrust: bool, outerEnd: bool, writesDuringTurn: bool): bool = any {
    storeWrite(writesDuringTurn), memWrite, revoke, turnStep(inner, reuse, comparePages, compareTrust, outerEnd), accept, finished,
  }
  // The fix: no nested pair, the cell with its full equality key.
  action step = stepWith(false, true, true, true, true, false)
  // The fix against a writer that bypasses the turn's reservation.
  action stepFixWriter = stepWith(false, true, true, true, true, true)
  // Before the fix: the nested pair and every check complete.
  action stepPreFix = stepWith(true, false, true, true, true, false)
  // Mutants.
  action stepIgnorePagesWriter = stepWith(false, true, false, true, true, true)
  action stepIgnoreTrust = stepWith(false, true, true, false, true, false)
  action stepNoOuterEnd = stepWith(false, true, true, true, false, true)

  // Deterministic runs.
  action fixTurn = turnStep(false, true, true, true, true)
  action preFixTurn = turnStep(true, false, true, true, true)
  run fixClassifiesOnceTest =
    init.then(fixTurn).then(fixTurn).then(fixTurn).then(fixTurn).then(fixTurn).then(accept)
      .expect(outcome == "accepted" and completes == 1 and safety)
  run preFixClassifiesSixTimesTest =
    init.then(preFixTurn).then(preFixTurn).then(preFixTurn).then(preFixTurn).then(preFixTurn).then(preFixTurn).then(preFixTurn).then(accept)
      .expect(outcome == "accepted" and completes == 6)
  run revocationBeforeSealRefusedTest =
    init.then(revoke).then(fixTurn).expect(outcome == "refused" and completes == 1)
  run revocationAfterSealRefusedTest =
    init.then(fixTurn).then(fixTurn).then(revoke).then(fixTurn).expect(outcome == "refused" and completes == 2)
  run pageWriteBeforeDeriveRefusedTest =
    init.then(fixTurn).then(fixTurn).then(fixTurn).then(storeWrite(true)).then(fixTurn).then(fixTurn)
      .expect(outcome == "refused" and writeBeforeDerive and derived.store == 1)
}
