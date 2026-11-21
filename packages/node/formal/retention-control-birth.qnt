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
  //   domainsOnly - 09fc6929: step B's births are right, but the close's snapshot-turnover rule
  //               (currentCreatorMaintenanceRequiresSnapshotReceiptCapture) still recognizes a
  //               completed AHE fence of the previous epoch only by the participant domains the
  //               existing path's coordinator writes. Step B's fence has none, so the close right
  //               after a fence step B wrote first runs no turnover, and its issuance sizing has no
  //               preclose alternative for the first mature recovery certificate:
  //               MAINTENANCE_POST_ADOPTION_BRANCH_UNAVAILABLE (track-m/o/m2).
  //   everyFence - the turnover rule fires after every completed fence of the previous epoch,
  //               step B's included: the creator's close then turns over after every retention
  //               boundary (work on the rollover the retention path keeps off it).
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
  //   issuanceSizes   - the close right after the AHE control's first completed fence (the first
  //                     mature recovery certificate) turns over, so its issuance sizes. Before the
  //                     fix that first fence always came from the existing path (domains).
  //   closeWorkAsBefore - a close after a later step-B fence (not the first) does not turn over,
  //                     exactly as before the fix (the rollover keeps no extra work).

  pure val OWNERS = Set("ahe", "journal", "issuance")
  pure val MAX_BOUNDARY = 3

  type Mutants = { prefix: bool, separate: bool, putBirth: bool, domainsOnly: bool, everyFence: bool }
  pure val FIXED: Mutants = { prefix: false, separate: false, putBirth: false, domainsOnly: false, everyFence: false }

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
  // The AHE control's completed fence: "none", "classified" (the existing path's coordinator,
  // with participant domains) or "retention" (step B, no domains); how many completions it has
  // had (its sequence); the kind of its first fence; whether the close after the first fence
  // happened; whether a close's issuance sizing refused; whether a close after a later step-B
  // fence turned over.
  var aheFence: str
  var aheFences: int
  var firstFence: str
  var matured: bool
  var sizingRefused: bool
  var laterTurnover: bool
  var m: Mutants

  action initWith(mu: Mutants): bool = all {
    inc' = OWNERS.mapBy(o => 0), bornBy' = OWNERS.mapBy(o => "none"), through' = OWNERS.mapBy(o => -1),
    sameEpochDrain' = OWNERS.mapBy(o => false), nextInc' = 1,
    boundary' = 1, stage' = "idle", passes' = 0, refused' = false, seen' = OWNERS.mapBy(o => 0), ledger' = false,
    overwritten' = false, m' = mu,
    aheFence' = "none", aheFences' = 0, firstFence' = "none", matured' = false, sizingRefused' = false,
    laterTurnover' = false,
  }
  action init = initWith(FIXED)
  action initPrefix = initWith({ ...FIXED, prefix: true })
  action initSeparate = initWith({ ...FIXED, separate: true })
  action initPutBirth = initWith({ ...FIXED, putBirth: true })
  action initDomainsOnly = initWith({ ...FIXED, domainsOnly: true })
  action initEveryFence = initWith({ ...FIXED, everyFence: true })

  def absent(o: str): bool = inc.get(o) == 0
  def anyAbsent: bool = OWNERS.exists(o => absent(o))
  def anySameEpoch: bool = OWNERS.exists(o => sameEpochDrain.get(o))
  def owner(by: str): str = if (refused) "backstop" else by

  // The close's snapshot-turnover rule on the AHE control's completed fence of the previous
  // epoch. FIXED: the existing path's fence (domains), or the control's first fence whoever
  // wrote it (sequence 1: step B's birth fence takes the place of the existing path's).
  def turnover(mu: Mutants, fence: str, fences: int): bool =
    if (fence == "none") false
    else if (mu.everyFence) true
    else if (mu.domainsOnly) fence == "classified"
    else fence == "classified" or fences == 1

  // Frame for the fence variables.
  action fenceUnchanged: bool = all {
    aheFence' = aheFence, aheFences' = aheFences, firstFence' = firstFence, matured' = matured,
    sizingRefused' = sizingRefused, laterTurnover' = laterTurnover,
  }
  // A completion of the AHE control's fence by `kind`.
  action fenceCompleted(kind: str): bool = all {
    aheFence' = kind, aheFences' = aheFences + 1,
    firstFence' = if (aheFences == 0) kind else firstFence,
    matured' = matured, sizingRefused' = sizingRefused, laterTurnover' = laterTurnover,
  }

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
    fenceUnchanged,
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
    fenceUnchanged,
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
        fenceUnchanged,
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
        // Step B's AHE target: the completed kind-3 control, without participant domains.
        fenceCompleted("retention"),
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
    // Each existing pass completes the coordinator's fence with its participant domains.
    fenceCompleted("classified"),
  }

  // Another original owner creates a control at any time (the readiness job creates the
  // issuance control); never one that exists.
  action otherBirth(o: str): bool = all {
    absent(o),
    inc' = inc.set(o, nextInc + 1), bornBy' = bornBy.set(o, "other"), nextInc' = nextInc + 1,
    through' = through, sameEpochDrain' = sameEpochDrain, boundary' = boundary, stage' = stage, passes' = passes,
    refused' = refused, seen' = seen, ledger' = ledger, overwritten' = overwritten, m' = m,
    fenceUnchanged,
  }

  // The close of the boundary's epoch, its issuance first, then the next boundary (the next
  // epoch's lull). The close right after the AHE control's first fence meets the first mature
  // recovery certificate: its issuance sizes only through the preclose (turnover) alternative.
  action nextBoundary: bool = all {
    stage == "done", boundary < MAX_BOUNDARY,
    boundary' = boundary + 1, stage' = "idle", passes' = 0, refused' = false,
    sameEpochDrain' = OWNERS.mapBy(o => false),
    inc' = inc, bornBy' = bornBy, through' = through, nextInc' = nextInc, seen' = seen, ledger' = ledger,
    overwritten' = overwritten, m' = m,
    val turns = turnover(m, aheFence, aheFences)
    val firstSuccessor = aheFences > 0 and not(matured)
    all {
      aheFence' = aheFence, aheFences' = aheFences, firstFence' = firstFence,
      matured' = (matured or aheFences > 0),
      sizingRefused' = (sizingRefused or (firstSuccessor and not(turns))),
      laterTurnover' = (laterTurnover or (not(firstSuccessor) and aheFence == "retention" and turns)),
    },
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
  val issuanceSizes: bool = not(sizingRefused)
  val closeWorkAsBefore: bool = not(laterTurnover)
  val allSafety: bool = onePass and birthInStepB and noOverwrite and bornCompleted and issuanceSizes and closeWorkAsBefore

  // Witnesses (expected to be violated in FIXED: the states are reachable).
  val noStepBBirth: bool = OWNERS.forall(o => bornBy.get(o) != "stepB")
  val noBackstopBirth: bool = OWNERS.forall(o => bornBy.get(o) != "backstop")
  val noSecondLedgerBoundary: bool = not(boundary == 2 and stage == "done" and ledger and passes == 1)
  // The close after a first fence step B wrote sizes; a third boundary decides on step B.
  val noBirthFenceClose: bool = not(matured and firstFence == "retention" and not(sizingRefused))
  val noThirdLedgerBoundary: bool = not(boundary == 3 and stage == "done" and ledger and passes == 1)
}
