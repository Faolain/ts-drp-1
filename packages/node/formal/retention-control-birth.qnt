module retentionControlBirth {
  // Track 47 (ii): who creates a room owner's retirement control on the retention path.
  //
  // A room host's maintenance boundary (one creator lull) closes one epoch. Stage 1 (slice 14b,
  // creator-closed-rollback-data.ts) acquires every owner's facts, plans one decision and applies
  // it: step A fences the floor; step B is ONE strict room transaction that re-plans the decision
  // from the rows it reads, requires the planned decision digest (every owner's control base
  // included) and only then writes every owner's deletes and its completed control. A refusal
  // aborts step B whole and the boundary runs the existing (original) path, the backstop.
  //
  // Owner controls are created lazily: the original path creates each one in its own
  // transaction the first time it acquires it (acquireRetirementControl). Other original owners
  // (the creator's readiness job creates the issuance control) can create one at any time.
  //
  // Rules compared (Mutants):
  //   FIXED     - step B creates every control the decision saw absent, in its own transaction:
  //               the decision's base for an absent control is the absence digest (never a row
  //               digest), so a control created between planning and step B changes the decision
  //               digest and step B refuses (`add`, never `put`, for the creation).
  //   prefix    - the code before the fix: stage 1 declines a boundary with an absent control
  //               ("ahe-birth": births stay on the existing path). The original path's first pass
  //               creates the controls and completes drains based on this same epoch, and every
  //               later pass declines again ("journal-same-epoch", "signing-same-epoch").
  //   separate  - the controls are created in a transaction of their own before step B (outside
  //               step B's atomicity), then step B completes them.
  //   putBirth  - step B creates with an unconditional write and an absent base that does not
  //               fold into the decision, so a control created after planning is overwritten.
  //
  // Invariants:
  //   onePass         - a boundary that stage 1 did not refuse (no step-B refusal) runs at most
  //                     one pass (no multi-pass fallback).
  //   birthInStepB    - a control is created only by a committed step B (which completes it in
  //                     the same transaction), by another original owner, or by the original path
  //                     after step B refused (the backstop). Creation outside step B fails.
  //   noOverwrite     - a control, once created, is never replaced by another creation (its
  //                     incarnation is stable).
  //   bornCompleted   - a control step B created is completed through the boundary it created it in.

  pure val OWNERS = Set("ahe", "journal", "issuance")
  pure val MAX_BOUNDARY = 2

  type Mutants = { prefix: bool, separate: bool, putBirth: bool }
  pure val FIXED: Mutants = { prefix: false, separate: false, putBirth: false }

  // Per owner: incarnation (0: absent), who created it, the epoch it is completed through
  // (-1: never), and whether an original drain based on the current epoch completed.
  var inc: str -> int
  var bornBy: str -> str          // "none" | "stepB" | "backstop" | "other" | "outside"
  var through: str -> int
  var sameEpochDrain: str -> bool
  var nextInc: int
  // The boundary: epoch, stage ("idle" | "planned" | "born" | "original" | "done"), passes run,
  // whether step B refused, what the plan saw, and whether the ledger holds facts.
  var boundary: int
  var stage: str
  var passes: int
  var refused: bool
  var seen: str -> int
  var ledger: bool
  var overwritten: bool
  var m: Mutants

  action initWith(mu: Mutants): bool = all {
    inc' = OWNERS.mapBy(o => 0), bornBy' = OWNERS.mapBy(o => "none"), through' = OWNERS.mapBy(o => -1),
    sameEpochDrain' = OWNERS.mapBy(o => false), nextInc' = 1,
    boundary' = 1, stage' = "idle", passes' = 0, refused' = false, seen' = OWNERS.mapBy(o => 0), ledger' = false,
    overwritten' = false, m' = mu,
  }
  action init = initWith(FIXED)
  action initPrefix = initWith({ ...FIXED, prefix: true })
  action initSeparate = initWith({ ...FIXED, separate: true })
  action initPutBirth = initWith({ ...FIXED, putBirth: true })

  def absent(o: str): bool = inc.get(o) == 0
  def anyAbsent: bool = OWNERS.exists(o => absent(o))
  def anySameEpoch: bool = OWNERS.exists(o => sameEpochDrain.get(o))
  def owner(by: str): str = if (refused) "backstop" else by

  // Stage 1 (or the ledger boundary) plans one decision from the controls it reads.
  action plan: bool = all {
    stage == "idle" or stage == "original",
    boundary <= MAX_BOUNDARY,
    passes < 4,
    passes' = passes + 1,
    seen' = inc,
    if (refused or (m.prefix and anyAbsent) or anySameEpoch)
      // Declined: the existing path runs this pass (stage stays "original").
      all { stage' = "original" }
    else
      all { stage' = if (m.separate and anyAbsent) "born" else "planned" },
    inc' = inc, bornBy' = bornBy, through' = through, sameEpochDrain' = sameEpochDrain, nextInc' = nextInc,
    boundary' = boundary, refused' = refused, ledger' = ledger, overwritten' = overwritten, m' = m,
  }

  // `separate`: the absent controls are created in their own transaction before step B.
  action separateBirth: bool = all {
    stage == "born",
    val created = OWNERS.filter(o => absent(o))
    all {
      inc' = OWNERS.mapBy(o => if (created.contains(o)) nextInc + 1 else inc.get(o)),
      bornBy' = OWNERS.mapBy(o => if (created.contains(o)) "outside" else bornBy.get(o)),
      seen' = OWNERS.mapBy(o => if (created.contains(o)) nextInc + 1 else seen.get(o)),
      nextInc' = nextInc + 1,
    },
    stage' = "planned",
    through' = through, sameEpochDrain' = sameEpochDrain, boundary' = boundary, passes' = passes, refused' = refused,
    ledger' = ledger, overwritten' = overwritten, m' = m,
  }

  // Step B: one strict room transaction. It re-reads every control; a control that differs from
  // the one planned (created, or advanced, since) changes the decision digest and refuses.
  action stepB: bool = all {
    stage == "planned",
    val stale = OWNERS.exists(o => inc.get(o) != seen.get(o) and not(m.putBirth and seen.get(o) == 0))
    if (stale)
      all {
        refused' = true, stage' = "original",
        inc' = inc, bornBy' = bornBy, through' = through, nextInc' = nextInc, overwritten' = overwritten, ledger' = false,
      }
    else
      val created = OWNERS.filter(o => seen.get(o) == 0)
      all {
        inc' = OWNERS.mapBy(o => if (created.contains(o)) nextInc + 1 else inc.get(o)),
        bornBy' = OWNERS.mapBy(o => if (created.contains(o)) "stepB" else bornBy.get(o)),
        through' = OWNERS.mapBy(o => boundary),
        nextInc' = nextInc + 1,
        overwritten' = (overwritten or created.exists(o => inc.get(o) != 0)),
        refused' = refused, stage' = "done", ledger' = true,
      },
    sameEpochDrain' = sameEpochDrain, boundary' = boundary, passes' = passes, seen' = seen, m' = m,
  }

  // One pass of the existing path: it creates every absent control (each in its own
  // transaction), and its journal and signing work completes drains based on this epoch. It
  // completes the boundary once no drain of this epoch is left to resume.
  action originalPass: bool = all {
    stage == "original",
    val created = OWNERS.filter(o => absent(o))
    all {
      inc' = OWNERS.mapBy(o => if (created.contains(o)) nextInc + 1 else inc.get(o)),
      bornBy' = OWNERS.mapBy(o => if (created.contains(o)) owner("outside") else bornBy.get(o)),
      nextInc' = nextInc + 1,
    },
    if (anySameEpoch)
      all { through' = OWNERS.mapBy(o => boundary), sameEpochDrain' = OWNERS.mapBy(o => false), stage' = "done" }
    else
      all { through' = through, sameEpochDrain' = OWNERS.mapBy(o => o == "journal"), stage' = "original" },
    boundary' = boundary, passes' = passes, refused' = refused, seen' = seen, ledger' = false, overwritten' = overwritten, m' = m,
  }

  // Another original owner creates a control at any time (the readiness job creates the
  // issuance control); never one that exists.
  action otherBirth(o: str): bool = all {
    absent(o),
    inc' = inc.set(o, nextInc + 1), bornBy' = bornBy.set(o, "other"), nextInc' = nextInc + 1,
    through' = through, sameEpochDrain' = sameEpochDrain, boundary' = boundary, stage' = stage, passes' = passes,
    refused' = refused, seen' = seen, ledger' = ledger, overwritten' = overwritten, m' = m,
  }

  // The next boundary (the next epoch's lull).
  action nextBoundary: bool = all {
    stage == "done", boundary < MAX_BOUNDARY,
    boundary' = boundary + 1, stage' = "idle", passes' = 0, refused' = false,
    sameEpochDrain' = OWNERS.mapBy(o => false),
    inc' = inc, bornBy' = bornBy, through' = through, nextInc' = nextInc, seen' = seen, ledger' = ledger,
    overwritten' = overwritten, m' = m,
  }

  action step = any {
    plan, separateBirth, stepB, originalPass, nextBoundary,
    nondet o = OWNERS.oneOf()
    otherBirth(o),
  }

  val onePass: bool = refused or passes <= 1
  val birthInStepB: bool = OWNERS.forall(o => bornBy.get(o) != "outside")
  val noOverwrite: bool = not(overwritten)
  val bornCompleted: bool = OWNERS.forall(o => bornBy.get(o) == "stepB" implies through.get(o) >= 1)
  val allSafety: bool = onePass and birthInStepB and noOverwrite and bornCompleted

  // Witnesses (expected to be violated in FIXED: the states are reachable).
  val noStepBBirth: bool = OWNERS.forall(o => bornBy.get(o) != "stepB")
  val noBackstopBirth: bool = OWNERS.forall(o => bornBy.get(o) != "backstop")
  val noSecondLedgerBoundary: bool = not(boundary == 2 and stage == "done" and ledger and passes == 1)
}
