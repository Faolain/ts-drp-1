// Track 2f SB8 (Owner #35, decision rows 216-221):
// Settlement frontier gap-stepping (`deriveCreatorAuthorSettlementFrontier`) and creator
// issuance retirement boundary density (`deriveCreatorIssuanceRetirementBoundary`) under
// `$drp.author-gap.v1` records and open sequence-block reservation tails.
//
// Proves:
//   1. `frontierPassesAdmittedGap`: the settlement frontier steps over
//      `slots.has(next) || gapCovered(next)`, so a genuine admitted `$drp.author-gap.v1`
//      covering `[from, to)` lets the frontier cross the abandoned range cleanly without stalling.
//   2. `frontierNeverSkipsUnexplained`: the frontier NEVER jumps past an unexplained hole that
//      has neither an admitted row nor a covering gap record.
//   3. `gapNeverVoidsAdmitted`: admitting a `$drp.author-gap.v1` record covering `[from, to)`
//      NEVER removes or voids any row already admitted inside `[from, to)` (late genuine rows
//      inside `[from, to)` remain admitted and valid).
//   4. `retirementDenseModuloGaps`: the creator's issuance retirement boundary accepts durable
//      prefixes that are dense modulo committed gap records plus an open reservation tail
//      `[issuedThrough, next)` without stalling retirement/pruning after crashes.
//
// Mutants (each violates in both PR simulator and Apalache verify):
//   - stepFrontierStopsAtGap: frontier walks only `slots.has(next)` and ignores `gapCovered(next)`
//     (violates `frontierPassesAdmittedGap`).
//   - stepFrontierSkipsUnexplained: frontier jumps over an unexplained missing slot without a gap
//     record (violates `frontierNeverSkipsUnexplained`).
//   - stepGapVoidsAdmitted: admitting a gap record clears admitted rows inside `[from, to)`
//     (violates `gapNeverVoidsAdmitted`).
module settlementGapFrontier {
  pure val MAX_SLOT = 6
  pure val SLOTS = 0.to(MAX_SLOT)
  pure val NONE = -1

  pure val NO_BOOL: int -> bool = SLOTS.mapBy(_ => false)
  pure val NO_INT: int -> int = SLOTS.mapBy(_ => NONE)

  // Settlement frontier state (creator's epoch graph for one author).
  var admitted: int -> bool
  var wasAdmitted: int -> bool
  var gapCov: int -> bool
  var gapAt: int -> bool
  var gapFrom: int -> int
  var gapTo: int -> int
  var frontier: int

  // Creator own issuance retirement boundary state.
  var ownIssued: int -> bool
  var ownGapCov: int -> bool
  var ownIssuedThrough: int
  var ownNext: int
  var retiredThrough: int

  // Safety monitors.
  var frontierStalledAtGap: bool
  var frontierSkippedHole: bool
  var voidedAdmitted: bool
  var retirementStalledOnGap: bool

  pure def computeFrontier(adm: int -> bool, cov: int -> bool): int =
    range(0, MAX_SLOT + 1).foldl(-1, (acc, s) =>
      if (acc == s - 1 and (adm.get(s) or cov.get(s))) s else acc
    )

  action init: bool = all {
    admitted' = NO_BOOL,
    wasAdmitted' = NO_BOOL,
    gapCov' = NO_BOOL,
    gapAt' = NO_BOOL,
    gapFrom' = NO_INT,
    gapTo' = NO_INT,
    frontier' = -1,
    ownIssued' = NO_BOOL,
    ownGapCov' = NO_BOOL,
    ownIssuedThrough' = 0,
    ownNext' = 0,
    retiredThrough' = -1,
    frontierStalledAtGap' = false,
    frontierSkippedHole' = false,
    voidedAdmitted' = false,
    retirementStalledOnGap' = false,
  }

  // Admit an authenticated vertex at slot `s` (may arrive in order, out of order, or inside a gap).
  action admitRow: bool = {
    nondet s = SLOTS.oneOf()
    val nextAdm = admitted.set(s, true)
    all {
      not(admitted.get(s)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(s, true),
      frontier' = computeFrontier(nextAdm, gapCov),
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  // Admit a genuine `$drp.author-gap.v1 { from, to }` at slot `gSeq` (`0 <= from < to <= gSeq`).
  // Never voids any already-admitted row in `[from, to)`, and steps frontier over `admitted || gapCov`.
  action admitGapRecord: bool = {
    nondet gLo = SLOTS.oneOf()
    nondet gHi = 1.to(MAX_SLOT).oneOf()
    nondet gSeq = SLOTS.oneOf()
    val nextAdm = admitted.set(gSeq, true)
    val nextCov = SLOTS.mapBy(s => gapCov.get(s) or (s >= gLo and s < gHi))
    all {
      gLo < gHi,
      gHi <= gSeq,
      not(admitted.get(gSeq)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(gSeq, true),
      gapCov' = nextCov,
      gapAt' = gapAt.set(gSeq, true),
      gapFrom' = gapFrom.set(gSeq, gLo),
      gapTo' = gapTo.set(gSeq, gHi),
      frontier' = computeFrontier(nextAdm, nextCov),
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  // Creator reserves a sequence block `[ownIssuedThrough, end)`.
  action ownReserveBlock: bool = {
    nondet end = 1.to(MAX_SLOT + 1).oneOf()
    all {
      ownIssuedThrough == ownNext,
      ownNext < end,
      ownNext' = end,
      admitted' = admitted,
      wasAdmitted' = wasAdmitted,
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      frontier' = frontier,
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  // Creator commits/flushes the next own row at `ownIssuedThrough` inside its active block.
  action ownCommitRow: bool = {
    val s = ownIssuedThrough
    all {
      ownIssuedThrough < ownNext,
      s <= MAX_SLOT,
      ownIssued' = ownIssued.set(s, true),
      ownIssuedThrough' = s + 1,
      admitted' = admitted,
      wasAdmitted' = wasAdmitted,
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      frontier' = frontier,
      ownGapCov' = ownGapCov,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  // Creator crashes with open reservation `[ownIssuedThrough, ownNext)` and recovers via
  // `issueGapAndReserve`: marks `[ownIssuedThrough, ownNext)` gap-covered and commits gap at `ownNext`.
  action ownCrashAndGap: bool = {
    val lo = ownIssuedThrough
    val hi = ownNext
    all {
      lo < hi,
      hi <= MAX_SLOT,
      ownGapCov' = SLOTS.mapBy(s => ownGapCov.get(s) or (s >= lo and s < hi)),
      ownIssued' = ownIssued.set(hi, true),
      ownIssuedThrough' = hi + 1,
      ownNext' = hi + 1,
      admitted' = admitted,
      wasAdmitted' = wasAdmitted,
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      frontier' = frontier,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  // Creator derives its issuance retirement boundary across durable rows + gap-covered ranges,
  // accepting any open reservation tail `[ownIssuedThrough, ownNext)`.
  action ownRetireBoundary: bool = all {
    ownIssuedThrough > 0,
    retiredThrough < ownIssuedThrough - 1,
    SLOTS.forall(s => s < ownIssuedThrough implies (ownIssued.get(s) or ownGapCov.get(s))),
    retiredThrough' = ownIssuedThrough - 1,
    admitted' = admitted,
    wasAdmitted' = wasAdmitted,
    gapCov' = gapCov,
    gapAt' = gapAt,
    gapFrom' = gapFrom,
    gapTo' = gapTo,
    frontier' = frontier,
    ownIssued' = ownIssued,
    ownGapCov' = ownGapCov,
    ownIssuedThrough' = ownIssuedThrough,
    ownNext' = ownNext,
    frontierStalledAtGap' = frontierStalledAtGap,
    frontierSkippedHole' = frontierSkippedHole,
    voidedAdmitted' = voidedAdmitted,
    retirementStalledOnGap' = retirementStalledOnGap,
  }

  action step: bool = any {
    admitRow,
    admitGapRecord,
    ownReserveBlock,
    ownCommitRow,
    ownCrashAndGap,
    ownRetireBoundary,
  }

  // ---- Mutant actions ----

  // Mutant 1: frontier walks only `admitted` and ignores `gapCov`, stalling at any gap!
  action badAdmitGapFrontierStops: bool = {
    nondet gLo = SLOTS.oneOf()
    nondet gHi = 1.to(MAX_SLOT).oneOf()
    nondet gSeq = SLOTS.oneOf()
    val nextAdm = admitted.set(gSeq, true)
    val nextCov = SLOTS.mapBy(s => gapCov.get(s) or (s >= gLo and s < gHi))
    val badFront = computeFrontier(nextAdm, NO_BOOL)
    val trueFront = computeFrontier(nextAdm, nextCov)
    all {
      gLo < gHi,
      gHi <= gSeq,
      not(admitted.get(gSeq)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(gSeq, true),
      gapCov' = nextCov,
      gapAt' = gapAt.set(gSeq, true),
      gapFrom' = gapFrom.set(gSeq, gLo),
      gapTo' = gapTo.set(gSeq, gHi),
      frontier' = badFront,
      frontierStalledAtGap' = (frontierStalledAtGap or badFront < trueFront),
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action stepFrontierStopsAtGap: bool = any {
    admitRow,
    badAdmitGapFrontierStops,
    ownReserveBlock,
    ownCommitRow,
    ownCrashAndGap,
    ownRetireBoundary,
  }

  // Mutant 2: frontier skips over an unexplained missing slot without any covering gap record!
  action badAdmitRowSkipsHole: bool = {
    nondet s = SLOTS.oneOf()
    val nextAdm = admitted.set(s, true)
    val trueFront = computeFrontier(nextAdm, gapCov)
    val badFront = if (s > trueFront) s else trueFront
    all {
      not(admitted.get(s)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(s, true),
      frontier' = badFront,
      frontierSkippedHole' = (frontierSkippedHole or badFront > trueFront),
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action stepFrontierSkipsUnexplained: bool = any {
    badAdmitRowSkipsHole,
    admitGapRecord,
    ownReserveBlock,
    ownCommitRow,
    ownCrashAndGap,
    ownRetireBoundary,
  }

  // Mutant 3: admitting a gap record voids/deletes rows already admitted inside `[from, to)`!
  action badGapVoidsAdmitted: bool = {
    nondet gLo = SLOTS.oneOf()
    nondet gHi = 1.to(MAX_SLOT).oneOf()
    nondet gSeq = SLOTS.oneOf()
    val hadAdmittedInRange = SLOTS.exists(s => s >= gLo and s < gHi and admitted.get(s))
    val nextAdm = SLOTS.mapBy(s =>
      if (s == gSeq) true
      else if (s >= gLo and s < gHi) false
      else admitted.get(s)
    )
    val nextCov = SLOTS.mapBy(s => gapCov.get(s) or (s >= gLo and s < gHi))
    all {
      gLo < gHi,
      gHi <= gSeq,
      not(admitted.get(gSeq)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(gSeq, true),
      gapCov' = nextCov,
      gapAt' = gapAt.set(gSeq, true),
      gapFrom' = gapFrom.set(gSeq, gLo),
      gapTo' = gapTo.set(gSeq, gHi),
      frontier' = computeFrontier(nextAdm, nextCov),
      voidedAdmitted' = (voidedAdmitted or hadAdmittedInRange),
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action stepGapVoidsAdmitted: bool = any {
    admitRow,
    badGapVoidsAdmitted,
    ownReserveBlock,
    ownCommitRow,
    ownCrashAndGap,
    ownRetireBoundary,
  }

  // ---- Safety invariants ----
  val frontierPassesAdmittedGap: bool =
    not(frontierStalledAtGap) and
    frontier == computeFrontier(admitted, gapCov)

  val frontierNeverSkipsUnexplained: bool =
    not(frontierSkippedHole) and
    SLOTS.forall(s => s <= frontier implies (admitted.get(s) or gapCov.get(s)))

  val gapNeverVoidsAdmitted: bool =
    not(voidedAdmitted) and
    SLOTS.forall(s => wasAdmitted.get(s) implies admitted.get(s))

  val retirementDenseModuloGaps: bool =
    not(retirementStalledOnGap) and
    ownIssuedThrough <= ownNext and
    retiredThrough < ownIssuedThrough and
    SLOTS.forall(s => s < ownIssuedThrough implies (ownIssued.get(s) or ownGapCov.get(s)))

  val safety: bool =
    frontierPassesAdmittedGap and
    frontierNeverSkipsUnexplained and
    gapNeverVoidsAdmitted and
    retirementDenseModuloGaps

  val inductiveSafety: bool = and {
    // Apalache inductive-invariant variable assignments (every state variable assigned before use).
    admitted.in(SLOTS.setOfMaps(Bool)),
    wasAdmitted == admitted,
    gapCov.in(SLOTS.setOfMaps(Bool)),
    gapAt.in(SLOTS.setOfMaps(Bool)),
    gapFrom.in(SLOTS.setOfMaps(NONE.to(MAX_SLOT))),
    gapTo.in(SLOTS.setOfMaps(NONE.to(MAX_SLOT))),
    frontier == computeFrontier(admitted, gapCov),
    ownIssued.in(SLOTS.setOfMaps(Bool)),
    ownGapCov.in(SLOTS.setOfMaps(Bool)),
    ownNext.in(0.to(MAX_SLOT + 1)),
    ownIssuedThrough.in(0.to(ownNext)),
    retiredThrough.in(NONE.to(ownIssuedThrough - 1)),
    frontierStalledAtGap == false,
    frontierSkippedHole == false,
    voidedAdmitted == false,
    retirementStalledOnGap == false,
    // Relational inductive invariants.
    SLOTS.forall(s =>
      gapAt.get(s) implies (
        admitted.get(s) and
        0 <= gapFrom.get(s) and
        gapFrom.get(s) < gapTo.get(s) and
        gapTo.get(s) <= s
      )
    ),
    SLOTS.forall(s =>
      s < ownIssuedThrough implies (ownIssued.get(s) or ownGapCov.get(s))
    ),
    SLOTS.forall(s =>
      s >= ownIssuedThrough implies (not(ownIssued.get(s)) and not(ownGapCov.get(s)))
    ),
  }

  // ---- Witnesses ----
  val witnessFrontierCrossedGap: bool =
    SLOTS.exists(s => gapCov.get(s) and not(admitted.get(s)) and frontier > s)
  val witnessAdmittedInsideGapKept: bool =
    SLOTS.exists(s => gapCov.get(s) and admitted.get(s))
  val witnessRetiredWithGapAndTail: bool =
    SLOTS.exists(s => ownGapCov.get(s) and s <= retiredThrough) and ownIssuedThrough < ownNext

  // ---- Deterministic helpers for unit tests ----
  action admitRowAt(s: int): bool = {
    val nextAdm = admitted.set(s, true)
    all {
      not(admitted.get(s)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(s, true),
      frontier' = computeFrontier(nextAdm, gapCov),
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action admitGapAt(gLo: int, gHi: int, gSeq: int): bool = {
    val nextAdm = admitted.set(gSeq, true)
    val nextCov = SLOTS.mapBy(s => gapCov.get(s) or (s >= gLo and s < gHi))
    all {
      gLo < gHi,
      gHi <= gSeq,
      not(admitted.get(gSeq)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(gSeq, true),
      gapCov' = nextCov,
      gapAt' = gapAt.set(gSeq, true),
      gapFrom' = gapFrom.set(gSeq, gLo),
      gapTo' = gapTo.set(gSeq, gHi),
      frontier' = computeFrontier(nextAdm, nextCov),
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action badAdmitGapFrontierStopsAt(gLo: int, gHi: int, gSeq: int): bool = {
    val nextAdm = admitted.set(gSeq, true)
    val nextCov = SLOTS.mapBy(s => gapCov.get(s) or (s >= gLo and s < gHi))
    val badFront = computeFrontier(nextAdm, NO_BOOL)
    val trueFront = computeFrontier(nextAdm, nextCov)
    all {
      gLo < gHi,
      gHi <= gSeq,
      not(admitted.get(gSeq)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(gSeq, true),
      gapCov' = nextCov,
      gapAt' = gapAt.set(gSeq, true),
      gapFrom' = gapFrom.set(gSeq, gLo),
      gapTo' = gapTo.set(gSeq, gHi),
      frontier' = badFront,
      frontierStalledAtGap' = (frontierStalledAtGap or badFront < trueFront),
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierSkippedHole' = frontierSkippedHole,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action badAdmitRowSkipsHoleAt(s: int): bool = {
    val nextAdm = admitted.set(s, true)
    val trueFront = computeFrontier(nextAdm, gapCov)
    val badFront = if (s > trueFront) s else trueFront
    all {
      not(admitted.get(s)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(s, true),
      frontier' = badFront,
      frontierSkippedHole' = (frontierSkippedHole or badFront > trueFront),
      gapCov' = gapCov,
      gapAt' = gapAt,
      gapFrom' = gapFrom,
      gapTo' = gapTo,
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      voidedAdmitted' = voidedAdmitted,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  action badGapVoidsAdmittedAt(gLo: int, gHi: int, gSeq: int): bool = {
    val hadAdmittedInRange = SLOTS.exists(s => s >= gLo and s < gHi and admitted.get(s))
    val nextAdm = SLOTS.mapBy(s =>
      if (s == gSeq) true
      else if (s >= gLo and s < gHi) false
      else admitted.get(s)
    )
    val nextCov = SLOTS.mapBy(s => gapCov.get(s) or (s >= gLo and s < gHi))
    all {
      gLo < gHi,
      gHi <= gSeq,
      not(admitted.get(gSeq)),
      admitted' = nextAdm,
      wasAdmitted' = wasAdmitted.set(gSeq, true),
      gapCov' = nextCov,
      gapAt' = gapAt.set(gSeq, true),
      gapFrom' = gapFrom.set(gSeq, gLo),
      gapTo' = gapTo.set(gSeq, gHi),
      frontier' = computeFrontier(nextAdm, nextCov),
      voidedAdmitted' = (voidedAdmitted or hadAdmittedInRange),
      ownIssued' = ownIssued,
      ownGapCov' = ownGapCov,
      ownIssuedThrough' = ownIssuedThrough,
      ownNext' = ownNext,
      retiredThrough' = retiredThrough,
      frontierStalledAtGap' = frontierStalledAtGap,
      frontierSkippedHole' = frontierSkippedHole,
      retirementStalledOnGap' = retirementStalledOnGap,
    }
  }

  // ---- Unit tests ----
  run happyGapFrontierTest = {
    init
      .then(admitRowAt(0))
      .then(admitRowAt(1))
      .then(admitGapAt(1, 3, 3))
      .then(admitRowAt(4))
      .expect(safety and frontier == 4 and witnessFrontierCrossedGap and witnessAdmittedInsideGapKept)
  }

  action ownReserveTo(end: int): bool = all {
    ownIssuedThrough == ownNext,
    ownNext < end,
    end <= MAX_SLOT + 1,
    ownNext' = end,
    admitted' = admitted,
    wasAdmitted' = wasAdmitted,
    gapCov' = gapCov,
    gapAt' = gapAt,
    gapFrom' = gapFrom,
    gapTo' = gapTo,
    frontier' = frontier,
    ownIssued' = ownIssued,
    ownGapCov' = ownGapCov,
    ownIssuedThrough' = ownIssuedThrough,
    retiredThrough' = retiredThrough,
    frontierStalledAtGap' = frontierStalledAtGap,
    frontierSkippedHole' = frontierSkippedHole,
    voidedAdmitted' = voidedAdmitted,
    retirementStalledOnGap' = retirementStalledOnGap,
  }

  run happyOwnGapRetireWithTailTest = {
    init
      .then(ownReserveTo(3))
      .then(ownCrashAndGap)
      .then(ownReserveTo(6))
      .then(ownRetireBoundary)
      .expect(safety and witnessRetiredWithGapAndTail)
  }

  run mutantFrontierStopsAtGapTest = {
    init
      .then(admitRowAt(0))
      .then(badAdmitGapFrontierStopsAt(1, 3, 3))
      .expect(not(frontierPassesAdmittedGap))
  }

  run mutantFrontierSkipsUnexplainedTest = {
    init
      .then(admitRowAt(0))
      .then(badAdmitRowSkipsHoleAt(2))
      .expect(not(frontierNeverSkipsUnexplained))
  }

  run mutantGapVoidsAdmittedTest = {
    init
      .then(admitRowAt(1))
      .then(badGapVoidsAdmittedAt(0, 3, 3))
      .expect(not(gapNeverVoidsAdmitted))
  }
}
