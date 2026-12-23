// Reserved author-sequence blocks (owner decisions #34 and #35, 2026-12-04; design
// .logs/realtime-resume-2026-11-10/seq-blocks/DESIGN.md). Model first, no product code.
//
// Today every own move commits its sequence and its signed row durably BEFORE it is sent (issuance intent
// `reserved`, `entered`, the signed candidate, the journal own row; G16). A crash that forgot a sent signed row
// would let the device sign that (author, sequence) again with different bytes: equivocation.
//
// The design: the device durably reserves a block of sequence numbers once (the lineage's `next` jumps by BLOCK
// in one commit). NORMAL moves (the actions the app lists in host-local writeBehindOperationActions) are signed
// from memory inside the block, sent, and written behind: a later flush commits them, at idle, at K unsaved moves
// or when the oldest unsaved move is T old, whichever comes first. IMPORTANT actions (every unlisted action: a
// trade, a fence, a settlement replacement, the gap record itself) stay save-then-send, and their commit also
// flushes every unsaved own row below them (the prefix flush): a local issue depends on the plane's tips, so an
// important row above a lost normal row would wait for a dependency nobody can supply. After a crash the device
// restarts at the durable `next` (past the whole block) and never reuses a number. It signs one gap record
// (save-then-send) that explains the abandoned range [lo, seq): "I will never sign these numbers; rows of mine
// that exist there are genuine". Nothing is voided: a late row of the abandoned range is still admitted. The
// device re-adopts its own rows that peers hold (exact bytes, never re-signed).
//
// Decision #35 (2026-12-04), all encoded here:
//   G16 for normal moves - a normal move survives if it reached the host (the creator) before its epoch closed:
//     directly, via a peer (the relay), or re-adopted by its author from a peer and re-offered. Otherwise it is
//     given up, like a move below a fence: the host never admits a row of a closed epoch. Numbers are never reused.
//     (reachedHostSurvives, givenUpFinal, admittedRecoverable, noReuse.)
//   Classification - normal (write-behind) vs important (save-then-send with the prefix flush). (importantDurable,
//     importantPrefix.)
//   Rollout - the rule is a per-epoch room parameter: a new room has it on; an existing room switches on only at an
//     epoch boundary (closeEpoch), and only when every member supports it. An old reader fails closed: it is refused
//     at install into a room whose current epoch has the rule on (room-parameters extension registry). A device
//     writes behind only in an epoch it has installed whose rule is on. (oldReaderFailsClosed, behindOnlyWhenOn.)
//   Limits - BLOCK numbers per block; at most K unsaved moves, each at most T ticks old (the product limits are 64,
//     16 and 1 s; the model scales them to 3, 2 and 2 ticks in the unified module so a crash can land inside a partly
//     used block, at the move bound and at the age bound). (writeBehindBound.)
//
// 5-Point Apalache Encoding Shrink (Vertical Slice B / Track 2a, rows 297-300):
//   (1) Normalized Row representation: eliminated the 7 duplicated `int -> Row` maps (`dAt`, `mAt`, `netAt`, `rAt`,
//       `aAt`, `reached`, `firstSig`) by storing row metadata once in flat `int -> int` maps (`rKind`, `rInc`, `rLo`,
//       `rDep`, `rEp`; `rKind(s) == 0` means unsigned) + flat `int -> bool` location maps (`inD`, `inM`, `inNet`,
//       `inR`, `inA`, `wasReached`).
//   (2) Eliminated all 6 `.filter(...).oneOf()` calls: `deliver`, `drop`, `relayCopy`, `relayDeliver`, `reoffer`,
//       `adopt` pick directly from constant `SEQS.oneOf()` with explicit guards inside each `*At` action.
//   (3) Converted the 4 quantified `SEQS.forall` invariants (`gapResolved`, `admittedRecoverable`,
//       `reachedHostSurvives`, `reservationBound`) into O(1) scalar monitors (`aTop <= devLiveThru`,
//       `not(up) or not(admitUnrec)`, `not(reachedLost)`, `maxSigned < dNext`), with `carriedExact` proving exact
//       equivalence to the quantified formulas in PR/nightly simulator `hold` runs.
//   (4) Removed `var mode: str` mutant ITE leakage from `step`: clean `step` has zero mutant branches; each of the
//       11 mutants overrides only its 1 broken action (`step<Mutant>`).
//   (5) Decomposed Apalache verification into 3 orthogonal verification modules while keeping the full unified
//       module (`reservedSequenceBlocks`) for simulator tests (27), witnesses (10), `carriedExact`, and all 12 mutant
//       `violate` checks:
//         - `reservedSequenceBlocksRollout`: rollout & epoch boundary (`oldReaderFailsClosed`, `behindOnlyWhenOn`,
//           `givenUpFinal`) + 4 mutants — proved inductively (`inductiveRollout`, `maxSteps: 1`).
//         - `reservedSequenceBlocksBounds`: K/T write-behind bounds, prefix flush & reservation bound
//           (`writeBehindBound`, `importantDurable`, `importantPrefix`, `reservationBound`) + 3 mutants — proved
//           inductively (`inductiveBounds`, `maxSteps: 1`).
//         - `reservedSequenceBlocksCore`: core crash / block / gap / relay / adoption safety (`noEquivocation`,
//           `noReuse`, `recoveredExact`, `gapResolved`, `admittedRecoverable`, `reachedHostSurvives`) + 5 mutant
//           checks (`MAX_EP = 0`, `BLOCK = 2`, `MAX_SEQ = 4`, two full blocks `[0,2)`, `[2,4)` + slot 4) — bounded
//           Apalache verification at depth 10 + all mutant violations at tight depth (6-8).
//
// Verified results on bx_q3wsdzpr (Quint 0.32.0, Apalache 0.56.1, JDK 17; rows 297-300 — recorded here and in
// commit message rather than docs/realtime-latency/README.md since this branch predates rows 181-296):
//   - coverage: 176/176 .qnt files, 0 problems; lint: 176 files, 0 findings, 0 errors, self-test ok.
//   - PR tier (`quint-ci run --tier pr --filter reserved-sequence-blocks`): 15/15 PASS, wall 75s
//     (typecheck 5.7s, 27 tests 11.3s, hold 10000x25 with safety+carriedExact+10 witnesses 75.2s, 12 violates 4.1-6.0s).
//   - Nightly tier (`quint-ci run --tier nightly --filter reserved-sequence-blocks`): 30/30 PASS, wall 1182s
//     (hold 100000x25 671.8s; Rollout inductive hold 17.2s + 4 mutants 11.0-11.7s; Bounds inductive hold 13.8s +
//     3 mutants 11.2-11.5s; Core safetyCore depth-10 hold 975.0s + 5 mutants 15.4-26.1s). Prior unshrunk encoding
//     at c6b340be0 stalled at State 7 after ~85 min without completing depth 10 or any mutant verify.
//
// Mutants (11 broken actions, 12 mutant checks — every mutant violates in the simulator and in Apalache):
//   stepReuseAfterCrash        restart resumes the block at dThru (violates noReuse and noEquivocation).
//   stepImportantBeforeDurable important action signed and sent from memory (violates importantDurable).
//   stepReSignRecovered        recovered own row re-signed instead of adopted exact bytes (violates recoveredExact).
//   stepUnexplainedGap         restart skips the block without owing a gap record (violates gapResolved).
//   stepNoPrefixFlush          important action commits only itself, not unsaved rows below (violates importantPrefix).
//   stepGapVoidsAdmitted       host treats a gap record as voiding admitted rows in range (violates reachedHostSurvives).
//   stepLateAdmit              host admits a row of a closed epoch (violates givenUpFinal).
//   stepNoFlushBound           write-behind ignores the K move and T age bounds (violates writeBehindBound).
//   stepOldReaderFailsOpen     old reader ignores unknown room parameter and joins rule room (violates oldReaderFailsClosed).
//   stepSwitchWithOldMember    room switches rule on at boundary with an old member present (violates oldReaderFailsClosed).
//   stepSwitchBeforeBoundary   device writes behind on host epoch rule before installing epoch (violates behindOnlyWhenOn).
//   stepGapTooEarly            gap record starts at the last saved row (violates gapCoversOnlyUnsaved).
//   stepGapTooLate             gap record starts after the first unsaved number (violates nothingUnexplained).
//
// What a test may assume while the save timer runs (2026-12-22). The idle flush fires 10 ms after a normal move, so
// on a loaded host it saves some moves before a crash, and it commits while a later move is being signed:
//   gapExact - after a crash the gap record starts at the FIRST UNSAVED number, wherever that is in the block. It
//     covers no saved row and leaves no number below the saved frontier unexplained. "The gap starts at the block
//     base" (oldGapStartsAtBlockBase) is false: the clean step violates it.
//   sendNeedsNoCommit (module reservedSequenceBlocksSend) - a normal move below the bound K waits for no commit
//     before it is sent. "No commit happens during a move" (oldNoCommitDuringMove) is false: the clean step
//     violates it.

module reservedSequenceBlocks {
  pure val MAX_SEQ = 7
  pure val BLOCK = 3
  pure val K = 2
  pure val T = 2
  pure val MAX_EP = 1
  pure val NONE = -1
  pure val SEQS = 0.to(MAX_SEQ)
  pure val EPS = 0.to(MAX_EP)
  // Row kinds: 0 = not signed, 1 = normal move, 2 = important action, 3 = gap record.
  pure val K0 = 0
  pure val KN = 1
  pure val KI = 2
  pure val KG = 3

  pure val NOSEQ: int -> bool = SEQS.mapBy(s => false)
  pure val NOINT: int -> int = SEQS.mapBy(s => NONE)
  pure val NOKIND: int -> int = SEQS.mapBy(s => K0)

  var up: bool
  var inc: int
  var crashes: int
  // Durable device state.
  var dNext: int
  var dThru: int
  var dTip: int
  var dEp: int
  var inD: int -> bool
  var dAdopted: int -> bool
  var dCov: int -> bool
  // Process memory (lost by crash).
  var inM: int -> bool
  var mCount: int
  var age: int
  var mNext: int
  var mHi: int
  var mTip: int
  var recovering: bool
  var recLo: int
  var minM: int
  var maxM: int
  // Normalized row metadata (write-once per sequence on first signature).
  var rKind: int -> int
  var rInc: int -> int
  var rLo: int -> int
  var rDep: int -> int
  var rEp: int -> int
  // Network, relay, and host state.
  var inNet: int -> bool
  var inR: int -> bool
  var inA: int -> bool
  var aTop: int
  var aCov: int -> bool
  var wasReached: int -> bool
  // Room rollout state.
  var epoch: int
  var ruleAt: int -> bool
  var relayIn: bool
  var relayNew: bool
  // O(1) scalar safety monitors and witness flags.
  var equivocated: bool
  var reused: bool
  var impLost: bool
  var prefixBroken: bool
  var adoptBad: bool
  var lateAdmitted: bool
  var behindOff: bool
  var maxSigned: int
  var reachedLost: bool
  var mOutsideBlock: bool
  var admitOutsideDur: bool
  var admitUnrec: bool
  var devLiveThru: int
  var viaPeer: bool
  var viaRelay: bool
  var recoveredAdmitted: bool

  pure def maxOf(a: int, b: int): int = if (a > b) a else b
  pure def minOf(a: int, b: int): int = if (a < b) a else b

  def abandoned(s: int): bool = dCov.get(s) or (recovering and recLo <= s and s < dNext)
  def depOk(s: int): bool = if (rDep.get(s) == NONE) true else inA.get(rDep.get(s))
  def held(s: int): bool = inD.get(s) or inM.get(s)
  def devLive(s: int): bool =
    inD.get(s) or inM.get(s) or dCov.get(s) or ((not(up) or recovering) and dThru <= s and s < dNext)
  def slotLive(s: int): bool =
    devLive(s) or inA.get(s) or aCov.get(s) or inNet.get(s) or inR.get(s)

  // ---- initial states -----------------------------------------------------------------------------------------
  action initRoom(r0: bool, rn: bool): bool = all {
    up' = true, inc' = 0, crashes' = 0,
    dNext' = 0, dThru' = 0, dTip' = NONE, dEp' = 0, inD' = NOSEQ, dAdopted' = NOSEQ, dCov' = NOSEQ,
    inM' = NOSEQ, mCount' = 0, age' = 0, mNext' = 0, mHi' = 0, mTip' = NONE, recovering' = false, recLo' = NONE,
    minM' = MAX_SEQ + 1, maxM' = NONE,
    rKind' = NOKIND, rInc' = NOINT, rLo' = NOINT, rDep' = NOINT, rEp' = NOINT,
    inNet' = NOSEQ, inR' = NOSEQ, inA' = NOSEQ, aTop' = NONE, aCov' = NOSEQ, wasReached' = NOSEQ,
    epoch' = 0, ruleAt' = EPS.mapBy(e => r0), relayIn' = false, relayNew' = rn,
    equivocated' = false, reused' = false, impLost' = false, prefixBroken' = false,
    adoptBad' = false, lateAdmitted' = false, behindOff' = false,
    maxSigned' = NONE, reachedLost' = false, mOutsideBlock' = false, admitOutsideDur' = false,
    admitUnrec' = false, devLiveThru' = 0,
    viaPeer' = false, viaRelay' = false, recoveredAdmitted' = false,
  }
  action init: bool = {
    nondet r0 = Set(true, false).oneOf()
    nondet rn = Set(true, false).oneOf()
    initRoom(r0, rn)
  }
  action initOn: bool = initRoom(true, true)

  // ---- frame helpers --------------------------------------------------------------------------------------------
  action keepDur: bool = all {
    dNext' = dNext, dThru' = dThru, dTip' = dTip, dEp' = dEp, inD' = inD, dAdopted' = dAdopted, dCov' = dCov,
  }
  action keepMem: bool = all {
    inM' = inM, mCount' = mCount, age' = age, mNext' = mNext, mHi' = mHi, mTip' = mTip,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
  }
  action keepProc: bool = all { up' = up, inc' = inc, crashes' = crashes }
  action keepMeta: bool = all {
    rKind' = rKind, rInc' = rInc, rLo' = rLo, rDep' = rDep, rEp' = rEp,
    equivocated' = equivocated, reused' = reused, maxSigned' = maxSigned,
  }
  action keepNet: bool = all { inNet' = inNet, inR' = inR }
  action keepHost: bool = all {
    inA' = inA, aTop' = aTop, aCov' = aCov, wasReached' = wasReached, reachedLost' = reachedLost,
    lateAdmitted' = lateAdmitted, viaPeer' = viaPeer, recoveredAdmitted' = recoveredAdmitted,
  }
  action keepRoom: bool = all { epoch' = epoch, ruleAt' = ruleAt, relayIn' = relayIn, relayNew' = relayNew }
  action keepFlags: bool = all {
    impLost' = impLost, prefixBroken' = prefixBroken, adoptBad' = adoptBad, behindOff' = behindOff, viaRelay' = viaRelay,
  }
  action keepMon: bool = all {
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, devLiveThru' = devLiveThru,
  }

  // Record a signature at sequence s. First signature stores metadata; any second signature checks equivocation/reuse.
  action recordSig(s: int, kind: int, incVal: int, lo: int, dep: int, ep: int): bool = all {
    rKind' = if (rKind.get(s) == K0) rKind.set(s, kind) else rKind,
    rInc' = if (rKind.get(s) == K0) rInc.set(s, incVal) else rInc,
    rLo' = if (rKind.get(s) == K0) rLo.set(s, lo) else rLo,
    rDep' = if (rKind.get(s) == K0) rDep.set(s, dep) else rDep,
    rEp' = if (rKind.get(s) == K0) rEp.set(s, ep) else rEp,
    equivocated' = (equivocated or (rKind.get(s) != K0 and (
      rKind.get(s) != kind or rInc.get(s) != incVal or rLo.get(s) != lo or rDep.get(s) != dep or rEp.get(s) != ep))),
    reused' = (reused or (rKind.get(s) != K0 and rInc.get(s) != incVal)),
    maxSigned' = maxOf(maxSigned, s),
  }

  // ---- clean device actions (fix) ------------------------------------------------------------------------------
  action reserveWith(useRule: bool): bool = all {
    up, not(recovering), useRule, mNext == mHi, dNext == mHi, dNext < MAX_SEQ,
    dNext' = dNext + BLOCK, mHi' = dNext + BLOCK,
    dThru' = dThru, dTip' = dTip, dEp' = dEp, inD' = inD, dAdopted' = dAdopted, dCov' = dCov,
    inM' = inM, mCount' = mCount, age' = age, mNext' = mNext, mTip' = mTip,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    keepProc, keepMeta, keepNet, keepHost, keepRoom, keepFlags, keepMon,
  }
  action reserve: bool = reserveWith(ruleAt.get(dEp))

  action signNormalCore(useRule: bool, enforceBound: bool): bool = all {
    up, not(recovering), useRule, mNext < mHi, mNext < MAX_SEQ, (not(enforceBound) or mCount < K),
    inM' = inM.set(mNext, true), inNet' = inNet.set(mNext, true),
    recordSig(mNext, KN, inc, NONE, mTip, dEp),
    mCount' = mCount + 1, age' = age, mNext' = mNext + 1, mTip' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo,
    minM' = if (mCount == 0) mNext else minOf(minM, mNext),
    maxM' = maxOf(maxM, mNext),
    devLiveThru' = if (devLiveThru == mNext) mNext + 1 else devLiveThru,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec,
    behindOff' = (behindOff or not(ruleAt.get(dEp))),
    impLost' = impLost, prefixBroken' = prefixBroken, adoptBad' = adoptBad, viaRelay' = viaRelay,
    inR' = inR, keepDur, keepProc, keepHost, keepRoom,
  }
  action signNormal: bool = signNormalCore(ruleAt.get(dEp), true)

  action signDurableWith(kind: int, useRule: bool): bool = all {
    up, not(recovering), mNext < MAX_SEQ,
    if (useRule) mNext < mHi else mNext == dNext,
    recordSig(mNext, kind, inc, NONE, mTip, dEp),
    inNet' = inNet.set(mNext, true),
    inM' = NOSEQ, mCount' = 0, age' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    inD' = SEQS.mapBy(s => inD.get(s) or inM.get(s) or s == mNext),
    dThru' = mNext + 1,
    dTip' = maxOf(dTip, mNext),
    dNext' = if (useRule) dNext else mNext + 1,
    mHi' = if (useRule) mHi else mNext + 1,
    devLiveThru' = if (devLiveThru == mNext) mNext + 1 else devLiveThru,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec,
    mNext' = mNext + 1, mTip' = mNext, recovering' = recovering, recLo' = recLo,
    dEp' = dEp, dAdopted' = dAdopted, dCov' = dCov,
    keepFlags, inR' = inR, keepProc, keepHost, keepRoom,
  }
  action signImportant: bool = signDurableWith(KI, ruleAt.get(dEp))
  action signNormalSaved: bool = all { not(ruleAt.get(dEp)), signDurableWith(KN, ruleAt.get(dEp)) }

  action flush: bool = all {
    up, mCount > 0,
    inD' = SEQS.mapBy(s => inD.get(s) or inM.get(s)),
    inM' = NOSEQ, mCount' = 0, age' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    dThru' = maxOf(dThru, mNext),
    dTip' = maxOf(dTip, mTip),
    dNext' = dNext, dEp' = dEp, dAdopted' = dAdopted, dCov' = dCov,
    mNext' = mNext, mHi' = mHi, mTip' = mTip, recovering' = recovering, recLo' = recLo,
    keepProc, keepMeta, keepNet, keepHost, keepRoom, keepFlags, keepMon,
  }

  action tick: bool = all {
    up, mCount > 0, age < T,
    age' = age + 1,
    inM' = inM, mCount' = mCount, mNext' = mNext, mHi' = mHi, mTip' = mTip,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    keepDur, keepProc, keepMeta, keepNet, keepHost, keepRoom, keepFlags, keepMon,
  }

  action crash: bool = all {
    up,
    up' = false, inM' = NOSEQ, mCount' = 0, age' = 0, mNext' = NONE, mHi' = NONE, mTip' = NONE,
    recovering' = false, recLo' = NONE, minM' = MAX_SEQ + 1, maxM' = NONE,
    crashes' = crashes + 1, inc' = inc,
    devLiveThru' = if (devLiveThru >= dThru and minM >= dThru) maxOf(devLiveThru, dNext)
      else minOf(devLiveThru, minOf(dThru, minM)),
    mOutsideBlock' = (mOutsideBlock or (mCount > 0 and (minM < dThru or maxM >= dNext))),
    admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec,
    keepDur, keepMeta, keepNet, keepHost, keepRoom, keepFlags,
  }

  action restart: bool = all {
    not(up),
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, age' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dNext, mHi' = dNext, recovering' = dThru < dNext, recLo' = dThru,
    admitUnrec' = (admitUnrec or admitOutsideDur or mOutsideBlock),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur, devLiveThru' = devLiveThru,
    crashes' = crashes, keepDur, keepMeta, keepNet, keepHost, keepRoom, keepFlags,
  }

  action signGap: bool = all {
    up, recovering, dNext < MAX_SEQ,
    inD' = inD.set(dNext, true), inNet' = inNet.set(dNext, true),
    recordSig(dNext, KG, inc, recLo, mTip, dEp),
    dCov' = SEQS.mapBy(t => dCov.get(t) or (recLo <= t and t < dNext)),
    dNext' = dNext + BLOCK, dThru' = dNext + 1, dTip' = dNext, mNext' = dNext + 1, mHi' = dNext + BLOCK,
    mTip' = dNext, recovering' = false, recLo' = NONE,
    devLiveThru' = if (recLo <= dThru and devLiveThru >= dNext) maxOf(devLiveThru, dNext + 1)
      else minOf(devLiveThru, dThru),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec,
    dEp' = dEp, dAdopted' = dAdopted, inM' = inM, mCount' = mCount, age' = age, minM' = minM, maxM' = maxM,
    inR' = inR, keepProc, keepHost, keepRoom, keepFlags,
  }

  action adoptAt(s: int, fromRelay: bool): bool = all {
    up,
    if (fromRelay) inR.get(s) else inA.get(s),
    abandoned(s), not(inD.get(s)), not(inM.get(s)),
    inD' = inD.set(s, true), dAdopted' = dAdopted.set(s, true),
    dTip' = if (rEp.get(s) == dEp) maxOf(dTip, s) else dTip,
    mTip' = if (rEp.get(s) == dEp) maxOf(mTip, s) else mTip,
    adoptBad' = (adoptBad or equivocated),
    viaRelay' = (viaRelay or fromRelay),
    dNext' = dNext, dThru' = dThru, dEp' = dEp, dCov' = dCov,
    inM' = inM, mCount' = mCount, age' = age, mNext' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    impLost' = impLost, prefixBroken' = prefixBroken, behindOff' = behindOff,
    keepProc, keepMeta, keepNet, keepHost, keepRoom, keepMon,
  }

  action reofferAt(s: int): bool = all {
    up, held(s), not(inA.get(s)), not(inNet.get(s)),
    inNet' = inNet.set(s, true), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepHost, keepRoom, keepFlags, keepMon,
  }

  action install: bool = all {
    up, not(recovering), mCount == 0, dEp < epoch,
    dEp' = epoch, dTip' = NONE, mTip' = NONE,
    dNext' = dNext, dThru' = dThru, inD' = inD, dAdopted' = dAdopted, dCov' = dCov,
    inM' = inM, mCount' = mCount, age' = age, mNext' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    keepProc, keepMeta, keepNet, keepHost, keepRoom, keepFlags, keepMon,
  }

  // ---- clean host and network actions (fix) --------------------------------------------------------------------
  action admitFix(s: int, fromRelay: bool): bool = {
    val ok = not(inA.get(s)) and rEp.get(s) == epoch
    if (ok) all {
      inA' = inA.set(s, true),
      aTop' = maxOf(aTop, s),
      aCov' = if (rKind.get(s) == KG) SEQS.mapBy(t => aCov.get(t) or (rLo.get(s) <= t and t < s)) else aCov,
      wasReached' = wasReached.set(s, true),
      reachedLost' = reachedLost,
      mOutsideBlock' = mOutsideBlock,
      admitOutsideDur' = (admitOutsideDur or (not(up) and not(inD.get(s)) and not(dCov.get(s))
        and not(dThru <= s and s < dNext))),
      admitUnrec' = (admitUnrec or (up and not(inD.get(s)) and not(inM.get(s)) and not(abandoned(s)))),
      devLiveThru' = devLiveThru,
      lateAdmitted' = lateAdmitted,
      viaPeer' = (viaPeer or fromRelay),
      recoveredAdmitted' = (recoveredAdmitted or dAdopted.get(s)),
    } else all { keepHost, keepMon }
  }

  action deliverAt(s: int): bool = all {
    inNet.get(s), depOk(s), admitFix(s, false),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepRoom, keepFlags,
  }

  action relayCopyAt(s: int): bool = all {
    relayIn, inNet.get(s), not(inR.get(s)),
    inR' = inR.set(s, true), inNet' = inNet,
    keepDur, keepMem, keepProc, keepMeta, keepHost, keepRoom, keepFlags, keepMon,
  }

  action relayDeliverAt(s: int): bool = all {
    relayIn, inR.get(s), not(inA.get(s)), depOk(s), admitFix(s, true),
    keepNet, keepDur, keepMem, keepProc, keepMeta, keepRoom, keepFlags,
  }

  action dropAt(s: int): bool = all {
    inNet.get(s),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepHost, keepRoom, keepFlags, keepMon,
  }

  action closeEpochWith(turnOn: bool): bool = all {
    epoch < MAX_EP,
    val mayOn = not(relayIn) or relayNew
    all {
      ruleAt' = ruleAt.set(epoch + 1, ruleAt.get(epoch) or (turnOn and mayOn)),
      epoch' = epoch + 1, relayIn' = relayIn, relayNew' = relayNew,
    },
    keepDur, keepMem, keepProc, keepMeta, keepNet, keepHost, keepFlags, keepMon,
  }

  action join: bool = all {
    not(relayIn), (relayNew or not(ruleAt.get(epoch))),
    relayIn' = true, epoch' = epoch, ruleAt' = ruleAt, relayNew' = relayNew,
    keepDur, keepMem, keepProc, keepMeta, keepNet, keepHost, keepFlags, keepMon,
  }

  // ---- clean nondeterministic actions (zero .filter().oneOf()) -------------------------------------------------
  action deliver: bool = { nondet s = SEQS.oneOf(); deliverAt(s) }
  action drop: bool = { nondet s = SEQS.oneOf(); dropAt(s) }
  action relayCopy: bool = { nondet s = SEQS.oneOf(); relayCopyAt(s) }
  action relayDeliver: bool = { nondet s = SEQS.oneOf(); relayDeliverAt(s) }
  action reoffer: bool = { nondet s = SEQS.oneOf(); reofferAt(s) }
  action adopt: bool = {
    nondet s = SEQS.oneOf()
    nondet fromRelay = Set(true, false).oneOf()
    adoptAt(s, fromRelay)
  }
  action closeEpoch: bool = { nondet on = Set(true, false).oneOf(); closeEpochWith(on) }

  action step: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restart, signGap, adopt, reoffer,
    install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // ---- mutant broken actions (each overrides only 1 action; zero mode leakage into step) -----------------------
  // Mutant 1: reuseAfterCrash
  action restartReuseAfterCrash: bool = all {
    not(up),
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, age' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dThru, mHi' = dNext, recovering' = false, recLo' = NONE,
    admitUnrec' = (admitUnrec or admitOutsideDur or mOutsideBlock
      or SEQS.exists(s => inA.get(s) and not(inD.get(s)) and not(dCov.get(s)))),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    devLiveThru' = minOf(devLiveThru, dThru),
    crashes' = crashes, keepDur, keepMeta, keepNet, keepHost, keepRoom, keepFlags,
  }
  action stepReuseAfterCrash: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restartReuseAfterCrash, signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // Mutant 2: importantBeforeDurable
  action signImportantBeforeDurable: bool = all {
    up, not(recovering), mNext < MAX_SEQ,
    if (ruleAt.get(dEp)) mNext < mHi else mNext == dNext,
    recordSig(mNext, KI, inc, NONE, mTip, dEp),
    inNet' = inNet.set(mNext, true),
    inM' = inM.set(mNext, true), mCount' = mCount + 1, age' = age,
    minM' = if (mCount == 0) mNext else minOf(minM, mNext),
    maxM' = maxOf(maxM, mNext),
    dNext' = if (ruleAt.get(dEp)) dNext else mNext + 1,
    mHi' = if (ruleAt.get(dEp)) mHi else mNext + 1,
    devLiveThru' = if (devLiveThru == mNext) mNext + 1 else devLiveThru,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec,
    impLost' = true,
    prefixBroken' = (prefixBroken or mCount > 0),
    adoptBad' = adoptBad, behindOff' = behindOff, viaRelay' = viaRelay,
    mNext' = mNext + 1, mTip' = mNext, recovering' = recovering, recLo' = recLo,
    dThru' = dThru, dTip' = dTip, dEp' = dEp, inD' = inD, dAdopted' = dAdopted, dCov' = dCov,
    inR' = inR, keepProc, keepHost, keepRoom,
  }
  action stepImportantBeforeDurable: bool = any {
    reserve, signNormal, signNormalSaved, signImportantBeforeDurable, flush, tick, crash, restart, signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // Mutant 3: reSignRecovered
  action adoptAtReSign(s: int, fromRelay: bool): bool = all {
    up,
    if (fromRelay) inR.get(s) else inA.get(s),
    abandoned(s), not(inD.get(s)), not(inM.get(s)),
    inD' = inD.set(s, true), dAdopted' = dAdopted.set(s, true),
    dTip' = if (rEp.get(s) == dEp) maxOf(dTip, s) else dTip,
    mTip' = if (rEp.get(s) == dEp) maxOf(mTip, s) else mTip,
    adoptBad' = (adoptBad or rInc.get(s) != inc),
    recordSig(s, rKind.get(s), inc, rLo.get(s), rDep.get(s), rEp.get(s)),
    viaRelay' = (viaRelay or fromRelay),
    dNext' = dNext, dThru' = dThru, dEp' = dEp, dCov' = dCov,
    inM' = inM, mCount' = mCount, age' = age, mNext' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    impLost' = impLost, prefixBroken' = prefixBroken, behindOff' = behindOff,
    keepProc, keepNet, keepHost, keepRoom, keepMon,
  }
  action adoptReSign: bool = {
    nondet s = SEQS.oneOf()
    nondet fromRelay = Set(true, false).oneOf()
    adoptAtReSign(s, fromRelay)
  }
  action stepReSignRecovered: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restart, signGap, adoptReSign, reoffer,
    install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // Mutant 4: unexplainedGap
  action restartUnexplainedGap: bool = all {
    not(up),
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, age' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dNext, mHi' = dNext, recovering' = false, recLo' = NONE,
    admitUnrec' = (admitUnrec or admitOutsideDur or mOutsideBlock
      or SEQS.exists(s => inA.get(s) and not(inD.get(s)) and not(dCov.get(s)))),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    devLiveThru' = minOf(devLiveThru, dThru),
    crashes' = crashes, keepDur, keepMeta, keepNet, keepHost, keepRoom, keepFlags,
  }
  action stepUnexplainedGap: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restartUnexplainedGap, signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // Mutant 5: noPrefixFlush
  action signImportantNoPrefixFlush: bool = all {
    up, not(recovering), mNext < MAX_SEQ,
    if (ruleAt.get(dEp)) mNext < mHi else mNext == dNext,
    recordSig(mNext, KI, inc, NONE, mTip, dEp),
    inNet' = inNet.set(mNext, true),
    inM' = inM, mCount' = mCount, age' = age, minM' = minM, maxM' = maxM,
    inD' = inD.set(mNext, true),
    dThru' = dThru,
    dTip' = maxOf(dTip, mNext),
    dNext' = if (ruleAt.get(dEp)) dNext else mNext + 1,
    mHi' = if (ruleAt.get(dEp)) mHi else mNext + 1,
    devLiveThru' = if (devLiveThru == mNext) mNext + 1 else devLiveThru,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec,
    impLost' = impLost,
    prefixBroken' = (prefixBroken or mCount > 0),
    adoptBad' = adoptBad, behindOff' = behindOff, viaRelay' = viaRelay,
    mNext' = mNext + 1, mTip' = mNext, recovering' = recovering, recLo' = recLo,
    dEp' = dEp, dAdopted' = dAdopted, dCov' = dCov,
    inR' = inR, keepProc, keepHost, keepRoom,
  }
  action stepNoPrefixFlush: bool = any {
    reserve, signNormal, signNormalSaved, signImportantNoPrefixFlush, flush, tick, crash, restart, signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // Mutant 6: gapVoidsAdmitted
  action admitGapVoids(s: int, fromRelay: bool): bool = {
    val ok = not(inA.get(s)) and rEp.get(s) == epoch
    if (ok) {
      val isGap = rKind.get(s) == KG
      val lo = rLo.get(s)
      all {
        inA' = if (isGap)
            SEQS.mapBy(t => if (t == s) true else if (lo <= t and t < s and rKind.get(t) != KG) false else inA.get(t))
          else inA.set(s, true),
        aTop' = maxOf(aTop, s),
        aCov' = if (isGap) SEQS.mapBy(t => aCov.get(t) or (lo <= t and t < s)) else aCov,
        wasReached' = wasReached.set(s, true),
        reachedLost' = (reachedLost or (isGap and SEQS.exists(t => lo <= t and t < s and rKind.get(t) != KG and wasReached.get(t)))),
        mOutsideBlock' = mOutsideBlock,
        admitOutsideDur' = (admitOutsideDur or (not(up) and not(inD.get(s)) and not(dCov.get(s))
          and not(dThru <= s and s < dNext))),
        admitUnrec' = (admitUnrec or (up and not(inD.get(s)) and not(inM.get(s)) and not(abandoned(s)))),
        devLiveThru' = devLiveThru,
        lateAdmitted' = lateAdmitted,
        viaPeer' = (viaPeer or fromRelay),
        recoveredAdmitted' = (recoveredAdmitted or dAdopted.get(s)),
      }
    } else all { keepHost, keepMon }
  }
  action deliverAtGapVoids(s: int): bool = all {
    inNet.get(s), depOk(s), admitGapVoids(s, false),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepRoom, keepFlags,
  }
  action relayDeliverAtGapVoids(s: int): bool = all {
    relayIn, inR.get(s), not(inA.get(s)), depOk(s), admitGapVoids(s, true),
    keepNet, keepDur, keepMem, keepProc, keepMeta, keepRoom, keepFlags,
  }
  action deliverGapVoids: bool = { nondet s = SEQS.oneOf(); deliverAtGapVoids(s) }
  action relayDeliverGapVoids: bool = { nondet s = SEQS.oneOf(); relayDeliverAtGapVoids(s) }
  action stepGapVoidsAdmitted: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restart, signGap, adopt, reoffer,
    install, deliverGapVoids, relayCopy, relayDeliverGapVoids, drop, closeEpoch, join,
  }

  // Mutant 7: lateAdmit
  action admitLate(s: int, fromRelay: bool): bool = {
    val ok = not(inA.get(s))
    if (ok) all {
      inA' = inA.set(s, true),
      aTop' = maxOf(aTop, s),
      aCov' = if (rKind.get(s) == KG) SEQS.mapBy(t => aCov.get(t) or (rLo.get(s) <= t and t < s)) else aCov,
      wasReached' = wasReached.set(s, true),
      reachedLost' = reachedLost,
      mOutsideBlock' = mOutsideBlock,
      admitOutsideDur' = (admitOutsideDur or (not(up) and not(inD.get(s)) and not(dCov.get(s))
        and not(dThru <= s and s < dNext))),
      admitUnrec' = (admitUnrec or (up and not(inD.get(s)) and not(inM.get(s)) and not(abandoned(s)))),
      devLiveThru' = devLiveThru,
      lateAdmitted' = (lateAdmitted or rEp.get(s) != epoch),
      viaPeer' = (viaPeer or fromRelay),
      recoveredAdmitted' = (recoveredAdmitted or dAdopted.get(s)),
    } else all { keepHost, keepMon }
  }
  action deliverAtLate(s: int): bool = all {
    inNet.get(s), depOk(s), admitLate(s, false),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepRoom, keepFlags,
  }
  action relayDeliverAtLate(s: int): bool = all {
    relayIn, inR.get(s), not(inA.get(s)), depOk(s), admitLate(s, true),
    keepNet, keepDur, keepMem, keepProc, keepMeta, keepRoom, keepFlags,
  }
  action deliverLate: bool = { nondet s = SEQS.oneOf(); deliverAtLate(s) }
  action relayDeliverLate: bool = { nondet s = SEQS.oneOf(); relayDeliverAtLate(s) }
  action stepLateAdmit: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restart, signGap, adopt, reoffer,
    install, deliverLate, relayCopy, relayDeliverLate, drop, closeEpoch, join,
  }

  // Mutant 8: noFlushBound
  action signNormalNoBound: bool = signNormalCore(ruleAt.get(dEp), false)
  action tickNoBound: bool = all {
    up, mCount > 0,
    age' = age + 1,
    inM' = inM, mCount' = mCount, mNext' = mNext, mHi' = mHi, mTip' = mTip,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    keepDur, keepProc, keepMeta, keepNet, keepHost, keepRoom, keepFlags, keepMon,
  }
  action stepNoFlushBound: bool = any {
    reserve, signNormalNoBound, signNormalSaved, signImportant, flush, tickNoBound, crash, restart, signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // Mutant 9: oldReaderFailsOpen
  action joinOldFailsOpen: bool = all {
    not(relayIn),
    relayIn' = true, epoch' = epoch, ruleAt' = ruleAt, relayNew' = relayNew,
    keepDur, keepMem, keepProc, keepMeta, keepNet, keepHost, keepFlags, keepMon,
  }
  action stepOldReaderFailsOpen: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restart, signGap, adopt, reoffer,
    install, deliver, relayCopy, relayDeliver, drop, closeEpoch, joinOldFailsOpen,
  }

  // Mutant 10: switchWithOldMember
  action closeEpochSwitchWithOld(turnOn: bool): bool = all {
    epoch < MAX_EP,
    ruleAt' = ruleAt.set(epoch + 1, ruleAt.get(epoch) or turnOn),
    epoch' = epoch + 1, relayIn' = relayIn, relayNew' = relayNew,
    keepDur, keepMem, keepProc, keepMeta, keepNet, keepHost, keepFlags, keepMon,
  }
  action closeEpochWithOld: bool = { nondet on = Set(true, false).oneOf(); closeEpochSwitchWithOld(on) }
  action stepSwitchWithOldMember: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restart, signGap, adopt, reoffer,
    install, deliver, relayCopy, relayDeliver, drop, closeEpochWithOld, join,
  }

  // Mutant 11: switchBeforeBoundary
  action reserveBeforeBoundary: bool = reserveWith(ruleAt.get(epoch))
  action signNormalBeforeBoundary: bool = signNormalCore(ruleAt.get(epoch), true)
  action signImportantBeforeBoundary: bool = signDurableWith(KI, ruleAt.get(epoch))
  action signNormalSavedBeforeBoundary: bool = all { not(ruleAt.get(epoch)), signDurableWith(KN, ruleAt.get(epoch)) }
  action stepSwitchBeforeBoundary: bool = any {
    reserveBeforeBoundary, signNormalBeforeBoundary, signNormalSavedBeforeBoundary, signImportantBeforeBoundary,
    flush, tick, crash, restart, signGap, adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop,
    closeEpoch, join,
  }

  // Mutants 12 and 13: the gap record's lower end is off by one, in each direction.
  action restartWithGapFrom(lo: int): bool = all {
    not(up), dThru < dNext, 0 <= lo, lo < dNext,
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, age' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dNext, mHi' = dNext, recovering' = true, recLo' = lo,
    crashes' = crashes, keepDur, keepMeta, keepNet, keepHost, keepRoom, keepFlags, keepMon,
  }
  action stepGapTooEarly: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restartWithGapFrom(dThru - 1), signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }
  action stepGapTooLate: bool = any {
    reserve, signNormal, signNormalSaved, signImportant, flush, tick, crash, restartWithGapFrom(dThru + 1), signGap,
    adopt, reoffer, install, deliver, relayCopy, relayDeliver, drop, closeEpoch, join,
  }

  // ---- O(1) invariants (13 safety invariants) ------------------------------------------------------------------
  val noEquivocation: bool = not(equivocated)
  val noReuse: bool = not(reused)
  val importantDurable: bool = not(impLost)
  val importantPrefix: bool = not(prefixBroken)
  val recoveredExact: bool = not(adoptBad)
  val gapResolved: bool = aTop <= devLiveThru
  val admittedRecoverable: bool = not(up) or not(admitUnrec)
  val reachedHostSurvives: bool = not(reachedLost)
  val givenUpFinal: bool = not(lateAdmitted)
  val writeBehindBound: bool = mCount <= K and age <= T
  val oldReaderFailsClosed: bool = not(relayIn and not(relayNew) and ruleAt.get(epoch))
  val behindOnlyWhenOn: bool = not(behindOff)
  val reservationBound: bool = dThru <= dNext and (up implies (mNext <= mHi and mHi <= dNext)) and maxSigned < dNext
  val safety: bool = noEquivocation and noReuse and importantDurable and importantPrefix and recoveredExact
    and gapResolved and admittedRecoverable and reachedHostSurvives and givenUpFinal and writeBehindBound
    and oldReaderFailsClosed and behindOnlyWhenOn and reservationBound

  // Quantified definitions checked against the O(1) scalar monitors in PR/nightly simulator hold runs.
  val gapResolvedQ: bool = SEQS.forall(s => s < aTop implies slotLive(s))
  val admittedRecoverableQ: bool = SEQS.forall(s =>
    inA.get(s) implies (inD.get(s) or inM.get(s) or not(up) or abandoned(s)))
  val reachedHostSurvivesQ: bool = SEQS.forall(s => wasReached.get(s) implies inA.get(s))
  val reservationBoundQ: bool = dThru <= dNext and (up implies (mNext <= mHi and mHi <= dNext))
    and SEQS.forall(s => rKind.get(s) != K0 implies s < dNext)

  // The gap record's exact extent (see the header). A covered number that holds a row got it back later, by
  // adoption of the exact bytes: it was not saved when the gap was signed.
  val gapCoversOnlyUnsaved: bool = SEQS.forall(s => dCov.get(s) implies (not(inD.get(s)) or dAdopted.get(s)))
  val nothingUnexplained: bool = SEQS.forall(s => s < dThru implies (inD.get(s) or dCov.get(s)))
  val gapStartsAtFirstUnsaved: bool = SEQS.forall(g => (inD.get(g) and rKind.get(g) == KG) implies
    SEQS.forall(s => and {
      (s < rLo.get(g)) implies (inD.get(s) or dCov.get(s)),
      (rLo.get(g) <= s and s < g) implies (dCov.get(s) and (not(inD.get(s)) or dAdopted.get(s))),
    }))
  val gapExact: bool = gapCoversOnlyUnsaved and nothingUnexplained and gapStartsAtFirstUnsaved

  // The assumption the SIGKILL recovery tests once made: nothing of the block was saved before the crash, so every
  // gap record covers its whole block. False: the CLEAN step violates it.
  val oldGapStartsAtBlockBase: bool = SEQS.forall(g => (inD.get(g) and rKind.get(g) == KG) implies
    rLo.get(g) == g - BLOCK)

  val carriedExact: bool = and {
    mCount == SEQS.fold(0, (acc, s) => if (inM.get(s)) acc + 1 else acc),
    minM == (if (mCount == 0) MAX_SEQ + 1 else SEQS.fold(MAX_SEQ + 1, (acc, s) => if (inM.get(s) and s < acc) s else acc)),
    maxM == (if (mCount == 0) NONE else SEQS.fold(NONE, (acc, s) => if (inM.get(s) and s > acc) s else acc)),
    SEQS.forall(s => dCov.get(s) == SEQS.exists(g => inD.get(g) and rKind.get(g) == KG and rLo.get(g) <= s and s < g)),
    SEQS.forall(s => aCov.get(s) == SEQS.exists(g => inA.get(g) and rKind.get(g) == KG and rLo.get(g) <= s and s < g)),
    SEQS.forall(s => inM.get(s) implies (rKind.get(s) != K0 and minM <= s and s <= maxM)),
    SEQS.forall(s => rKind.get(s) != K0 implies s <= maxSigned),
    maxSigned == NONE or rKind.get(maxSigned) != K0,
    SEQS.forall(s => s < devLiveThru implies devLive(s)),
    gapResolved == gapResolvedQ,
    admittedRecoverable == admittedRecoverableQ,
    reachedHostSurvives == reachedHostSurvivesQ,
    reservationBound == reservationBoundQ,
  }

  // ---- witnesses (all 13 must be reached by the hold run) ------------------------------------------------------
  val gapAdmitted: bool = SEQS.exists(s => inA.get(s) and rKind.get(s) == KG)
  val adoptedAfterCrash: bool = SEQS.exists(s => dAdopted.get(s))
  val genuineRowInGap: bool = SEQS.exists(s => inA.get(s) and rKind.get(s) != KG and aCov.get(s))
  val importantAfterCrash: bool = SEQS.exists(s => inA.get(s) and rKind.get(s) == KI and rInc.get(s) > 0)
  val twoCrashes: bool = crashes >= 2 and gapAdmitted
  val viaPeerAdmitted: bool = viaPeer
  val recoveredByAuthor: bool = recoveredAdmitted
  val switchedThenBehind: bool = not(ruleAt.get(0)) and ruleAt.get(MAX_EP)
    and SEQS.exists(s => inA.get(s) and rKind.get(s) == KN and rEp.get(s) == MAX_EP)
  val oldMemberKeptOff: bool = relayIn and not(relayNew) and epoch == MAX_EP
  val boundsReached: bool = mCount == K and age == T
  // The gap record of a block with 0, 1 or 2 rows saved before the crash.
  def gapAfterSaved(n: int): bool = SEQS.exists(g => inD.get(g) and rKind.get(g) == KG and rLo.get(g) == g - BLOCK + n)
  val gapAfterNoneSaved: bool = gapAfterSaved(0)
  val gapAfterOneSaved: bool = gapAfterSaved(1)
  val gapAfterTwoSaved: bool = gapAfterSaved(2)

  // ---- tests (all 32 deterministic runs) -----------------------------------------------------------------------
  run fixSkipsBlockTest = initOn.then(reserve).then(signNormal).then(crash).then(restart)
    .expect(mNext == BLOCK and recovering and recLo == 0)
    .then(signGap).expect(safety and carriedExact and dNext == 2 * BLOCK and mNext == BLOCK + 1)
  run fixGapExplainsTest = initOn.then(reserve).then(signNormal).then(dropAt(0)).then(crash).then(restart)
    .then(signGap).then(deliverAt(BLOCK)).expect(safety and carriedExact and gapAdmitted)
  run fixAdoptExactTest = initOn.then(reserve).then(signNormal).then(deliverAt(0)).then(crash).then(restart)
    .then(adoptAt(0, false)).expect(safety and carriedExact and dAdopted.get(0) and inD.get(0) and inA.get(0))
  run fixImportantFlushesPrefixTest = initOn.then(reserve).then(signNormal).then(signImportant)
    .expect(safety and carriedExact and mCount == 0 and dThru == 2)
  run fixRecoveringBlocksSigningTest = initOn.then(reserve).then(signNormal).then(crash).then(restart).then(signNormal)
    .fail()
  run fixRecoveredViaPeerTest = initOn.then(join).then(reserve).then(signNormal).then(relayCopyAt(0)).then(dropAt(0))
    .then(crash).then(restart).then(signGap).then(adoptAt(0, true)).then(reofferAt(0)).then(deliverAt(0))
    .expect(safety and carriedExact and recoveredByAuthor and inA.get(0) and inD.get(0))
  run fixViaPeerTest = initOn.then(join).then(reserve).then(signNormal).then(relayCopyAt(0)).then(dropAt(0))
    .then(relayDeliverAt(0)).expect(safety and carriedExact and viaPeerAdmitted)
  run fixMoveBoundTest = initOn.then(reserve).then(signNormal).then(signNormal).then(signNormal).fail()
  run fixFlushAtBoundTest = initOn.then(reserve).then(signNormal).then(signNormal).then(flush).then(signNormal)
    .expect(safety and carriedExact and mCount == 1 and dThru == 2)
  run fixAgeBoundTest = initOn.then(reserve).then(signNormal).then(tick).then(tick).then(tick).fail()
  run fixGivenUpAfterCloseTest = initOn.then(reserve).then(signNormal).then(closeEpochWith(false)).then(deliverAt(0))
    .expect(safety and carriedExact and not(inA.get(0)))
  run fixOffRoomSavesTest = initRoom(false, true).then(signNormalSaved)
    .expect(safety and carriedExact and dThru == 1 and dNext == 1 and mCount == 0).then(reserve).fail()
  run fixSwitchAtBoundaryTest = initRoom(false, true).then(join).then(closeEpochWith(true))
    .expect(ruleAt.get(1)).then(signNormal).fail()
  run fixSwitchThenBehindTest = initRoom(false, true).then(join).then(closeEpochWith(true)).then(install)
    .then(reserve).then(signNormal).then(deliverAt(0)).expect(safety and carriedExact and switchedThenBehind)
  run fixOldReaderRefusedTest = initRoom(true, false).then(join).fail()
  run fixOldMemberKeepsOffTest = initRoom(false, false).then(join).then(closeEpochWith(true))
    .expect(safety and carriedExact and not(ruleAt.get(1)) and oldMemberKeptOff)
  run fixGapAfterNoneSavedTest = initOn.then(reserve).then(signNormal).then(signNormal).then(crash).then(restart)
    .then(signGap).expect(safety and gapExact and rLo.get(BLOCK) == 0 and oldGapStartsAtBlockBase)
  run fixGapAfterOneSavedTest = initOn.then(reserve).then(signNormal).then(flush).then(signNormal).then(crash)
    .then(restart).then(signGap).expect(safety and gapExact and rLo.get(BLOCK) == 1 and not(oldGapStartsAtBlockBase))
  run fixGapAfterTwoSavedTest = initOn.then(reserve).then(signNormal).then(signNormal).then(flush).then(signNormal)
    .then(crash).then(restart).then(signGap)
    .expect(safety and gapExact and rLo.get(BLOCK) == 2 and not(oldGapStartsAtBlockBase))
  run gapTooEarlyTest = initOn.then(reserve).then(signNormal).then(flush).then(signNormal).then(crash)
    .then(restartWithGapFrom(dThru - 1)).then(signGap)
    .expect(not(gapCoversOnlyUnsaved) and not(gapStartsAtFirstUnsaved) and nothingUnexplained)
  run gapTooLateTest = initOn.then(reserve).then(signNormal).then(flush).then(signNormal).then(crash)
    .then(restartWithGapFrom(dThru + 1)).then(signGap)
    .expect(not(nothingUnexplained) and not(gapStartsAtFirstUnsaved) and gapCoversOnlyUnsaved)
  run reuseAfterCrashTest = initOn.then(reserve).then(signNormal).then(crash)
    .then(restartReuseAfterCrash).then(signNormal).expect(not(noReuse) and not(noEquivocation))
  run importantBeforeDurableTest = initOn.then(reserve).then(signImportantBeforeDurable)
    .expect(not(importantDurable))
  run reSignRecoveredTest = initOn.then(reserve).then(signNormal).then(deliverAt(0))
    .then(crash).then(restart).then(adoptAtReSign(0, false)).expect(not(recoveredExact) and not(noEquivocation))
  run unexplainedGapTest = initOn.then(reserve).then(signNormal).then(dropAt(0))
    .then(crash).then(restartUnexplainedGap).then(reserve).then(signNormal).then(deliverAt(BLOCK))
    .expect(not(gapResolved) and not(gapResolvedQ))
  run noPrefixFlushTest = initOn.then(reserve).then(signNormal).then(signImportantNoPrefixFlush)
    .expect(not(importantPrefix))
  run gapVoidsAdmittedTest = initOn.then(reserve).then(signNormal).then(deliverAt(0))
    .then(crash).then(restart).then(signGap).then(deliverAtGapVoids(BLOCK))
    .expect(not(reachedHostSurvives) and not(reachedHostSurvivesQ))
  run lateAdmitTest = initOn.then(reserve).then(signNormal).then(closeEpochWith(false))
    .then(deliverAtLate(0)).expect(not(givenUpFinal))
  run noFlushBoundTest = initOn.then(reserve).then(signNormalNoBound).then(signNormalNoBound)
    .then(signNormalNoBound).expect(not(writeBehindBound))
  run oldReaderFailsOpenTest = initRoom(true, false).then(joinOldFailsOpen)
    .expect(not(oldReaderFailsClosed))
  run switchWithOldMemberTest = initRoom(false, false).then(join).then(closeEpochSwitchWithOld(true))
    .expect(not(oldReaderFailsClosed))
  run switchBeforeBoundaryTest = initRoom(false, true).then(closeEpochWith(true)).then(reserveBeforeBoundary)
    .then(signNormalBeforeBoundary).expect(not(behindOnlyWhenOn))
}

// ==============================================================================================================
// The send of a normal move, opened into its two halves (signed, then sent), next to the idle flush, which starts and
// commits on its own timer. The unified module signs and sends in one step, so it cannot say what may happen between.
// One block, no crash (the unified module covers crashes). Moves are numbered 0, 1, 2, ...: number mNext is the open
// move, [0, dThru) are saved, [dThru, mNext) are sent and unsaved.
// Covers: sendNeedsNoCommit (proved inductively). Mutant: stepSendAwaitsFlush.
// ==============================================================================================================
module reservedSequenceBlocksSend {
  pure val BLOCK = 6
  pure val K = 2
  pure val NONE = -1

  var dThru: int
  var mNext: int
  var signed: bool
  // Upper end of the rows the running idle flush saves, or NONE while none runs.
  var flushTo: int
  // Commits that landed since the open (or last) move was signed, by who needed them.
  var awaitedCommits: int
  var idleCommits: int

  action init: bool = all {
    dThru' = 0, mNext' = 0, signed' = false, flushTo' = NONE, awaitedCommits' = 0, idleCommits' = 0,
  }

  // The bound K is the one place a normal move waits for a flush, and it waits before it is signed.
  action sign: bool = all {
    not(signed), mNext < BLOCK, mNext - dThru < K,
    signed' = true, awaitedCommits' = 0, idleCommits' = 0,
    dThru' = dThru, mNext' = mNext, flushTo' = flushTo,
  }
  // Sent whether or not a flush is running, and queued as unsaved only now.
  action send: bool = all {
    signed,
    signed' = false, mNext' = mNext + 1,
    dThru' = dThru, flushTo' = flushTo, awaitedCommits' = awaitedCommits, idleCommits' = idleCommits,
  }
  action flushStart: bool = all {
    flushTo == NONE, dThru < mNext,
    flushTo' = mNext,
    dThru' = dThru, mNext' = mNext, signed' = signed, awaitedCommits' = awaitedCommits, idleCommits' = idleCommits,
  }
  action flushCommit: bool = all {
    flushTo != NONE,
    dThru' = flushTo, flushTo' = NONE,
    idleCommits' = if (signed) idleCommits + 1 else idleCommits,
    mNext' = mNext, signed' = signed, awaitedCommits' = awaitedCommits,
  }
  action step: bool = any { sign, send, flushStart, flushCommit }

  // Mutant: a signed move waits for the running flush, and only then is it sent.
  action awaitFlush: bool = all {
    signed, flushTo != NONE,
    dThru' = flushTo, flushTo' = NONE, awaitedCommits' = awaitedCommits + 1,
    mNext' = mNext, signed' = signed, idleCommits' = idleCommits,
  }
  action sendAfterFlush: bool = all { flushTo == NONE, send }
  action stepSendAwaitsFlush: bool = any { sign, sendAfterFlush, flushStart, awaitFlush }

  // No normal move below the bound waits for a commit between its signature and its send ...
  val sendNeedsNoCommit: bool = awaitedCommits == 0
  // ... and the open move itself is not among the saved rows, or among those the running flush saves.
  val openMoveUnsaved: bool = dThru <= mNext and flushTo <= mNext
  val safetySend: bool = sendNeedsNoCommit and openMoveUnsaved and mNext - dThru <= K

  // The assumption the 0-commit tests once made by counting every COMMIT in the process during a move. False: the
  // CLEAN step violates it, by the idle flush of earlier moves.
  val oldNoCommitDuringMove: bool = signed implies awaitedCommits + idleCommits == 0

  val inductiveSend: bool = and {
    dThru.in(0.to(BLOCK)), mNext.in(0.to(BLOCK)), signed.in(Bool), flushTo.in(NONE.to(BLOCK)),
    awaitedCommits == 0, idleCommits.in(0.to(BLOCK)),
    dThru <= mNext, mNext - dThru <= K,
    flushTo != NONE implies (dThru < flushTo and flushTo <= mNext),
    // A move is signed below the bound, and each flush that commits before its send saves at least one earlier row.
    signed implies (mNext < BLOCK and mNext - dThru + idleCommits < K),
  }

  // Witness: a flush that ran while a move was signed committed before that move was sent.
  val flushedDuringMove: bool = signed and idleCommits > 0
  val sentWhileFlushRuns: bool = flushTo != NONE and mNext > flushTo

  run fixSendDuringFlushTest = init.then(sign).then(send).then(flushStart).then(sign).then(send)
    .expect(safetySend and sentWhileFlushRuns and dThru == 0)
  run fixFlushDuringMoveTest = init.then(sign).then(send).then(sign).then(flushStart).then(flushCommit)
    .expect(safetySend and flushedDuringMove and not(oldNoCommitDuringMove)).then(send).expect(safetySend and dThru == 1)
  run fixBoundWaitsBeforeSigningTest = init.then(sign).then(send).then(sign).then(send).then(sign).fail()
  run fixFlushOpensBoundTest = init.then(sign).then(send).then(sign).then(send).then(flushStart).then(flushCommit)
    .then(sign).then(send).expect(safetySend and dThru == 2 and mNext == 3)
  run sendAwaitsFlushTest = init.then(sign).then(send).then(flushStart).then(sign).then(awaitFlush)
    .expect(not(sendNeedsNoCommit))
  run sendBlockedByFlushTest = init.then(sign).then(send).then(flushStart).then(sign).then(sendAfterFlush).fail()
}

// ==============================================================================================================
// Verification Module 1: Rollout & Epoch Boundary (proved inductively for all depths via inductiveRollout).
// Covers: oldReaderFailsClosed, behindOnlyWhenOn, givenUpFinal
// Mutants: stepOldReaderFailsOpen, stepSwitchWithOldMember, stepSwitchBeforeBoundary, stepLateAdmit
// ==============================================================================================================
module reservedSequenceBlocksRollout {
  pure val MAX_EP = 1
  pure val K = 2
  pure val EPS = 0.to(MAX_EP)

  var epoch: int
  var dEp: int
  var ruleAt: int -> bool
  var hasInflightEp: int -> bool
  var relayIn: bool
  var relayNew: bool
  var up: bool
  var recovering: bool
  var mCount: int
  var lateAdmitted: bool
  var behindOff: bool

  action init: bool = {
    nondet r0 = Set(true, false).oneOf()
    nondet rn = Set(true, false).oneOf()
    all {
      epoch' = 0, dEp' = 0,
      ruleAt' = EPS.mapBy(e => r0),
      hasInflightEp' = EPS.mapBy(e => false),
      relayIn' = false, relayNew' = rn,
      up' = true, recovering' = false, mCount' = 0,
      lateAdmitted' = false, behindOff' = false,
    }
  }

  action keepRoom: bool = all { epoch' = epoch, ruleAt' = ruleAt, relayIn' = relayIn, relayNew' = relayNew }
  action keepDev: bool = all { dEp' = dEp, up' = up, recovering' = recovering, mCount' = mCount }
  action keepFlags: bool = all { lateAdmitted' = lateAdmitted, behindOff' = behindOff }

  action join: bool = all {
    not(relayIn), (relayNew or not(ruleAt.get(epoch))),
    relayIn' = true, epoch' = epoch, ruleAt' = ruleAt, relayNew' = relayNew,
    hasInflightEp' = hasInflightEp, keepDev, keepFlags,
  }

  action closeEpoch: bool = {
    nondet turnOn = Set(true, false).oneOf()
    val mayOn = not(relayIn) or relayNew
    all {
      epoch < MAX_EP,
      ruleAt' = ruleAt.set(epoch + 1, ruleAt.get(epoch) or (turnOn and mayOn)),
      epoch' = epoch + 1, relayIn' = relayIn, relayNew' = relayNew,
      hasInflightEp' = hasInflightEp, keepDev, keepFlags,
    }
  }

  action install: bool = all {
    up, not(recovering), mCount == 0, dEp < epoch,
    dEp' = epoch, up' = up, recovering' = recovering, mCount' = mCount,
    hasInflightEp' = hasInflightEp, keepRoom, keepFlags,
  }

  action signNormal: bool = all {
    up, not(recovering), ruleAt.get(dEp), mCount < K,
    mCount' = mCount + 1,
    hasInflightEp' = hasInflightEp.set(dEp, true),
    behindOff' = (behindOff or not(ruleAt.get(dEp))),
    lateAdmitted' = lateAdmitted,
    dEp' = dEp, up' = up, recovering' = recovering, keepRoom,
  }

  action signDurable: bool = all {
    up, not(recovering),
    mCount' = 0,
    hasInflightEp' = hasInflightEp.set(dEp, true),
    dEp' = dEp, up' = up, recovering' = recovering, keepRoom, keepFlags,
  }

  action flush: bool = all {
    up, mCount > 0, mCount' = 0,
    dEp' = dEp, up' = up, recovering' = recovering, hasInflightEp' = hasInflightEp, keepRoom, keepFlags,
  }

  action crash: bool = all {
    up, up' = false, mCount' = 0, recovering' = false,
    dEp' = dEp, hasInflightEp' = hasInflightEp, keepRoom, keepFlags,
  }

  action restart: bool = {
    nondet needGap = Set(true, false).oneOf()
    all {
      not(up), up' = true, mCount' = 0, recovering' = needGap,
      dEp' = dEp, hasInflightEp' = hasInflightEp, keepRoom, keepFlags,
    }
  }

  action signGap: bool = all {
    up, recovering, recovering' = false,
    hasInflightEp' = hasInflightEp.set(dEp, true),
    dEp' = dEp, up' = up, mCount' = mCount, keepRoom, keepFlags,
  }

  action deliver: bool = {
    nondet e = EPS.oneOf()
    nondet stillMore = Set(true, false).oneOf()
    all {
      hasInflightEp.get(e),
      hasInflightEp' = hasInflightEp.set(e, stillMore),
      lateAdmitted' = (lateAdmitted or (e == epoch and e != epoch)),
      behindOff' = behindOff,
      keepRoom, keepDev,
    }
  }

  action step: bool = any {
    join, closeEpoch, install, signNormal, signDurable, flush, crash, restart, signGap, deliver,
  }

  // ---- mutants ------------------------------------------------------------------------------------------------
  action joinOldFailsOpen: bool = all {
    not(relayIn),
    relayIn' = true, epoch' = epoch, ruleAt' = ruleAt, relayNew' = relayNew,
    hasInflightEp' = hasInflightEp, keepDev, keepFlags,
  }
  action stepOldReaderFailsOpen: bool = any {
    joinOldFailsOpen, closeEpoch, install, signNormal, signDurable, flush, crash, restart, signGap, deliver,
  }

  action closeEpochSwitchWithOld: bool = {
    nondet turnOn = Set(true, false).oneOf()
    all {
      epoch < MAX_EP,
      ruleAt' = ruleAt.set(epoch + 1, ruleAt.get(epoch) or turnOn),
      epoch' = epoch + 1, relayIn' = relayIn, relayNew' = relayNew,
      hasInflightEp' = hasInflightEp, keepDev, keepFlags,
    }
  }
  action stepSwitchWithOldMember: bool = any {
    join, closeEpochSwitchWithOld, install, signNormal, signDurable, flush, crash, restart, signGap, deliver,
  }

  action signNormalBeforeBoundary: bool = all {
    up, not(recovering), ruleAt.get(epoch), mCount < K,
    mCount' = mCount + 1,
    hasInflightEp' = hasInflightEp.set(dEp, true),
    behindOff' = (behindOff or not(ruleAt.get(dEp))),
    lateAdmitted' = lateAdmitted,
    dEp' = dEp, up' = up, recovering' = recovering, keepRoom,
  }
  action stepSwitchBeforeBoundary: bool = any {
    join, closeEpoch, install, signNormalBeforeBoundary, signDurable, flush, crash, restart, signGap, deliver,
  }

  action deliverLate: bool = {
    nondet e = EPS.oneOf()
    nondet stillMore = Set(true, false).oneOf()
    all {
      hasInflightEp.get(e),
      hasInflightEp' = hasInflightEp.set(e, stillMore),
      lateAdmitted' = (lateAdmitted or e != epoch),
      behindOff' = behindOff,
      keepRoom, keepDev,
    }
  }
  action stepLateAdmit: bool = any {
    join, closeEpoch, install, signNormal, signDurable, flush, crash, restart, signGap, deliverLate,
  }

  // ---- invariants & inductive invariant -----------------------------------------------------------------------
  val oldReaderFailsClosed: bool = not(relayIn and not(relayNew) and ruleAt.get(epoch))
  val behindOnlyWhenOn: bool = not(behindOff)
  val givenUpFinal: bool = not(lateAdmitted)
  val safetyRollout: bool = oldReaderFailsClosed and behindOnlyWhenOn and givenUpFinal

  val inductiveRollout: bool = and {
    epoch.in(EPS),
    dEp.in(0.to(epoch)),
    ruleAt.in(EPS.setOfMaps(Bool)),
    hasInflightEp.in(EPS.setOfMaps(Bool)),
    relayIn.in(Bool),
    relayNew.in(Bool),
    up.in(Bool),
    recovering.in(Bool),
    mCount.in(0.to(K)),
    lateAdmitted.in(Bool),
    behindOff.in(Bool),
    oldReaderFailsClosed,
    behindOnlyWhenOn,
    givenUpFinal,
  }
}

// ==============================================================================================================
// Verification Module 2: K/T Write-Behind Bounds, Prefix Flush & Reservation Bound
// (proved inductively for all depths via inductiveBounds).
// Covers: writeBehindBound, importantDurable, importantPrefix, reservationBound
// Mutants: stepNoFlushBound, stepImportantBeforeDurable, stepNoPrefixFlush
// ==============================================================================================================
module reservedSequenceBlocksBounds {
  pure val MAX_SEQ = 7
  pure val BLOCK = 3
  pure val K = 2
  pure val T = 2
  pure val NONE = -1
  pure val MAX_HI = MAX_SEQ + BLOCK

  var up: bool
  var ruleOn: bool
  var dNext: int
  var dThru: int
  var mNext: int
  var mHi: int
  var mCount: int
  var age: int
  var recovering: bool
  var recLo: int
  var maxSigned: int
  var impLost: bool
  var prefixBroken: bool

  pure def maxOf(a: int, b: int): int = if (a > b) a else b

  action init: bool = {
    nondet r0 = Set(true, false).oneOf()
    all {
      up' = true, ruleOn' = r0,
      dNext' = 0, dThru' = 0, mNext' = 0, mHi' = 0, mCount' = 0, age' = 0,
      recovering' = false, recLo' = NONE, maxSigned' = NONE,
      impLost' = false, prefixBroken' = false,
    }
  }

  action keepFlags: bool = all { impLost' = impLost, prefixBroken' = prefixBroken }

  action reserve: bool = all {
    up, not(recovering), ruleOn, mNext == mHi, dNext == mHi, dNext < MAX_SEQ,
    dNext' = dNext + BLOCK, mHi' = dNext + BLOCK,
    up' = up, ruleOn' = ruleOn, dThru' = dThru, mNext' = mNext, mCount' = mCount, age' = age,
    recovering' = recovering, recLo' = recLo, maxSigned' = maxSigned, keepFlags,
  }

  action signNormal: bool = all {
    up, not(recovering), ruleOn, mNext < mHi, mNext < MAX_SEQ, mCount < K,
    mCount' = mCount + 1, mNext' = mNext + 1, maxSigned' = maxOf(maxSigned, mNext),
    up' = up, ruleOn' = ruleOn, dNext' = dNext, dThru' = dThru, mHi' = mHi, age' = age,
    recovering' = recovering, recLo' = recLo, keepFlags,
  }

  action signImportant: bool = all {
    up, not(recovering), mNext < MAX_SEQ,
    if (ruleOn) mNext < mHi else mNext == dNext,
    mCount' = 0, age' = 0, dThru' = mNext + 1,
    dNext' = if (ruleOn) dNext else mNext + 1,
    mHi' = if (ruleOn) mHi else mNext + 1,
    mNext' = mNext + 1, maxSigned' = maxOf(maxSigned, mNext),
    up' = up, ruleOn' = ruleOn, recovering' = recovering, recLo' = recLo, keepFlags,
  }

  action signNormalSaved: bool = all {
    up, not(recovering), not(ruleOn), mNext < MAX_SEQ, mNext == dNext,
    mCount' = 0, age' = 0, dThru' = mNext + 1, dNext' = mNext + 1, mHi' = mNext + 1,
    mNext' = mNext + 1, maxSigned' = maxOf(maxSigned, mNext),
    up' = up, ruleOn' = ruleOn, recovering' = recovering, recLo' = recLo, keepFlags,
  }

  action flush: bool = all {
    up, mCount > 0, mCount' = 0, age' = 0, dThru' = maxOf(dThru, mNext),
    up' = up, ruleOn' = ruleOn, dNext' = dNext, mNext' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo, maxSigned' = maxSigned, keepFlags,
  }

  action tick: bool = all {
    up, mCount > 0, age < T, age' = age + 1,
    up' = up, ruleOn' = ruleOn, dNext' = dNext, dThru' = dThru, mNext' = mNext, mHi' = mHi,
    mCount' = mCount, recovering' = recovering, recLo' = recLo, maxSigned' = maxSigned, keepFlags,
  }

  action crash: bool = all {
    up, up' = false, mCount' = 0, age' = 0, mNext' = NONE, mHi' = NONE, recovering' = false, recLo' = NONE,
    ruleOn' = ruleOn, dNext' = dNext, dThru' = dThru, maxSigned' = maxSigned, keepFlags,
  }

  action restart: bool = all {
    not(up), up' = true, mCount' = 0, age' = 0, mNext' = dNext, mHi' = dNext,
    recovering' = dThru < dNext, recLo' = dThru,
    ruleOn' = ruleOn, dNext' = dNext, dThru' = dThru, maxSigned' = maxSigned, keepFlags,
  }

  action signGap: bool = all {
    up, recovering, dNext < MAX_SEQ,
    maxSigned' = maxOf(maxSigned, dNext),
    dNext' = dNext + BLOCK, dThru' = dNext + 1, mNext' = dNext + 1, mHi' = dNext + BLOCK,
    recovering' = false, recLo' = NONE,
    up' = up, ruleOn' = ruleOn, mCount' = mCount, age' = age, keepFlags,
  }

  action installOn: bool = all {
    up, not(recovering), mCount == 0, not(ruleOn), ruleOn' = true,
    up' = up, dNext' = dNext, dThru' = dThru, mNext' = mNext, mHi' = mHi,
    mCount' = mCount, age' = age, recovering' = recovering, recLo' = recLo, maxSigned' = maxSigned, keepFlags,
  }

  action step: bool = any {
    reserve, signNormal, signImportant, signNormalSaved, flush, tick, crash, restart, signGap, installOn,
  }

  // ---- mutants ------------------------------------------------------------------------------------------------
  action signNormalNoBound: bool = all {
    up, not(recovering), ruleOn, mNext < mHi, mNext < MAX_SEQ,
    mCount' = mCount + 1, mNext' = mNext + 1, maxSigned' = maxOf(maxSigned, mNext),
    up' = up, ruleOn' = ruleOn, dNext' = dNext, dThru' = dThru, mHi' = mHi, age' = age,
    recovering' = recovering, recLo' = recLo, keepFlags,
  }
  action tickNoBound: bool = all {
    up, mCount > 0, age' = age + 1,
    up' = up, ruleOn' = ruleOn, dNext' = dNext, dThru' = dThru, mNext' = mNext, mHi' = mHi,
    mCount' = mCount, recovering' = recovering, recLo' = recLo, maxSigned' = maxSigned, keepFlags,
  }
  action stepNoFlushBound: bool = any {
    reserve, signNormalNoBound, signImportant, signNormalSaved, flush, tickNoBound, crash, restart, signGap, installOn,
  }

  action signImportantBeforeDurable: bool = all {
    up, not(recovering), mNext < MAX_SEQ,
    if (ruleOn) mNext < mHi else mNext == dNext,
    mCount' = mCount + 1, age' = age, dThru' = dThru,
    dNext' = if (ruleOn) dNext else mNext + 1,
    mHi' = if (ruleOn) mHi else mNext + 1,
    mNext' = mNext + 1, maxSigned' = maxOf(maxSigned, mNext),
    impLost' = true,
    prefixBroken' = (prefixBroken or mCount > 0),
    up' = up, ruleOn' = ruleOn, recovering' = recovering, recLo' = recLo,
  }
  action stepImportantBeforeDurable: bool = any {
    reserve, signNormal, signImportantBeforeDurable, signNormalSaved, flush, tick, crash, restart, signGap, installOn,
  }

  action signImportantNoPrefixFlush: bool = all {
    up, not(recovering), mNext < MAX_SEQ,
    if (ruleOn) mNext < mHi else mNext == dNext,
    mCount' = mCount, age' = age, dThru' = dThru,
    dNext' = if (ruleOn) dNext else mNext + 1,
    mHi' = if (ruleOn) mHi else mNext + 1,
    mNext' = mNext + 1, maxSigned' = maxOf(maxSigned, mNext),
    impLost' = impLost,
    prefixBroken' = (prefixBroken or mCount > 0),
    up' = up, ruleOn' = ruleOn, recovering' = recovering, recLo' = recLo,
  }
  action stepNoPrefixFlush: bool = any {
    reserve, signNormal, signImportantNoPrefixFlush, signNormalSaved, flush, tick, crash, restart, signGap, installOn,
  }

  // ---- invariants & inductive invariant -----------------------------------------------------------------------
  val writeBehindBound: bool = mCount <= K and age <= T
  val importantDurable: bool = not(impLost)
  val importantPrefix: bool = not(prefixBroken)
  val reservationBound: bool = dThru <= dNext and (up implies (mNext <= mHi and mHi <= dNext)) and maxSigned < dNext
  val safetyBounds: bool = writeBehindBound and importantDurable and importantPrefix and reservationBound

  val inductiveBounds: bool = and {
    up.in(Bool),
    ruleOn.in(Bool),
    recovering.in(Bool),
    dNext.in(0.to(MAX_HI)),
    dThru.in(0.to(dNext)),
    mCount.in(0.to(K)),
    age.in(0.to(T)),
    maxSigned.in(NONE.to(dNext - 1)),
    recLo.in(NONE.to(dNext)),
    if (up) and {
      mHi.in(0.to(dNext)),
      mNext.in(0.to(mHi)),
      recovering implies (mNext == dNext and mHi == dNext),
    } else and {
      mHi == NONE,
      mNext == NONE,
      not(recovering),
    },
    impLost.in(Bool),
    prefixBroken.in(Bool),
    not(impLost),
    not(prefixBroken),
  }
}

// ==============================================================================================================
// Verification Module 3: Core Crash / Block / Gap / Relay / Adoption Safety
// Single epoch (MAX_EP = 0, rule on), BLOCK = 2, MAX_SEQ = 4 (two full blocks [0,2), [2,4) + slot 4 for
// post-crash gap/move). Flat normalized maps, zero .filter().oneOf(), O(1) scalar/boolean monitors, zero mode ITEs.
// Covers: noEquivocation, noReuse, recoveredExact, gapResolved, admittedRecoverable, reachedHostSurvives
// Mutants: stepReuseAfterCrash (noReuse, noEquivocation), stepReSignRecovered, stepUnexplainedGap,
//          stepGapVoidsAdmitted
// ==============================================================================================================
module reservedSequenceBlocksCore {
  pure val MAX_SEQ = 4
  pure val BLOCK = 2
  pure val K = 2
  pure val NONE = -1
  pure val SEQS = 0.to(MAX_SEQ)
  pure val K0 = 0
  pure val KN = 1
  pure val KI = 2
  pure val KG = 3

  pure val NOSEQ: int -> bool = SEQS.mapBy(s => false)
  pure val NOINT: int -> int = SEQS.mapBy(s => NONE)
  pure val NOKIND: int -> int = SEQS.mapBy(s => K0)

  var up: bool
  var inc: int
  // Durable device state.
  var dNext: int
  var dThru: int
  var dTip: int
  var inD: int -> bool
  var dCov: int -> bool
  // Process memory.
  var inM: int -> bool
  var mCount: int
  var mNext: int
  var mHi: int
  var mTip: int
  var recovering: bool
  var recLo: int
  var minM: int
  var maxM: int
  // Normalized row metadata (4 flat int maps over 5 slots = 20 SMT ints).
  var rKind: int -> int
  var rInc: int -> int
  var rLo: int -> int
  var rDep: int -> int
  // Network, relay (always joined), and host state.
  var inNet: int -> bool
  var inR: int -> bool
  var inA: int -> bool
  var aTop: int
  // O(1) scalar/boolean safety monitors.
  var equivocated: bool
  var reused: bool
  var adoptBad: bool
  var reachedLost: bool
  var mOutsideBlock: bool
  var admitOutsideDur: bool
  var admitUnrec: bool
  var devLiveThru: int

  pure def maxOf(a: int, b: int): int = if (a > b) a else b
  pure def minOf(a: int, b: int): int = if (a < b) a else b

  def abandoned(s: int): bool = dCov.get(s) or (recovering and recLo <= s and s < dNext)
  def depOk(s: int): bool = if (rDep.get(s) == NONE) true else inA.get(rDep.get(s))
  def held(s: int): bool = inD.get(s) or inM.get(s)

  action init: bool = all {
    up' = true, inc' = 0,
    dNext' = 0, dThru' = 0, dTip' = NONE, inD' = NOSEQ, dCov' = NOSEQ,
    inM' = NOSEQ, mCount' = 0, mNext' = 0, mHi' = 0, mTip' = NONE, recovering' = false, recLo' = NONE,
    minM' = MAX_SEQ + 1, maxM' = NONE,
    rKind' = NOKIND, rInc' = NOINT, rLo' = NOINT, rDep' = NOINT,
    inNet' = NOSEQ, inR' = NOSEQ, inA' = NOSEQ, aTop' = NONE,
    equivocated' = false, reused' = false, adoptBad' = false, reachedLost' = false,
    mOutsideBlock' = false, admitOutsideDur' = false, admitUnrec' = false, devLiveThru' = 0,
  }

  action keepDur: bool = all { dNext' = dNext, dThru' = dThru, dTip' = dTip, inD' = inD, dCov' = dCov }
  action keepMem: bool = all {
    inM' = inM, mCount' = mCount, mNext' = mNext, mHi' = mHi, mTip' = mTip,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
  }
  action keepProc: bool = all { up' = up, inc' = inc }
  action keepMeta: bool = all {
    rKind' = rKind, rInc' = rInc, rLo' = rLo, rDep' = rDep, equivocated' = equivocated, reused' = reused,
  }
  action keepNet: bool = all { inNet' = inNet, inR' = inR }
  action keepHost: bool = all { inA' = inA, aTop' = aTop, reachedLost' = reachedLost }
  action keepMon: bool = all {
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, devLiveThru' = devLiveThru, adoptBad' = adoptBad,
  }

  action recordSig(s: int, kind: int, incVal: int, lo: int, dep: int): bool = all {
    rKind' = if (rKind.get(s) == K0) rKind.set(s, kind) else rKind,
    rInc' = if (rKind.get(s) == K0) rInc.set(s, incVal) else rInc,
    rLo' = if (rKind.get(s) == K0) rLo.set(s, lo) else rLo,
    rDep' = if (rKind.get(s) == K0) rDep.set(s, dep) else rDep,
    equivocated' = (equivocated or (rKind.get(s) != K0 and (
      rKind.get(s) != kind or rInc.get(s) != incVal or rLo.get(s) != lo or rDep.get(s) != dep))),
    reused' = (reused or (rKind.get(s) != K0 and rInc.get(s) != incVal)),
  }

  action reserve: bool = all {
    up, not(recovering), mNext == mHi, dNext == mHi, dNext < MAX_SEQ,
    dNext' = dNext + BLOCK, mHi' = dNext + BLOCK,
    dThru' = dThru, dTip' = dTip, inD' = inD, dCov' = dCov,
    inM' = inM, mCount' = mCount, mNext' = mNext, mTip' = mTip,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    keepProc, keepMeta, keepNet, keepHost, keepMon,
  }

  action signNormal: bool = all {
    up, not(recovering), mNext < mHi, mNext < MAX_SEQ, mCount < K,
    inM' = inM.set(mNext, true), inNet' = inNet.set(mNext, true),
    recordSig(mNext, KN, inc, NONE, mTip),
    mCount' = mCount + 1, mNext' = mNext + 1, mTip' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo,
    minM' = if (mCount == 0) mNext else minOf(minM, mNext),
    maxM' = maxOf(maxM, mNext),
    devLiveThru' = if (devLiveThru == mNext) mNext + 1 else devLiveThru,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, adoptBad' = adoptBad,
    inR' = inR, keepDur, keepProc, keepHost,
  }

  action signImportant: bool = all {
    up, not(recovering), mNext < mHi, mNext < MAX_SEQ,
    recordSig(mNext, KI, inc, NONE, mTip),
    inNet' = inNet.set(mNext, true),
    inM' = NOSEQ, mCount' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    inD' = SEQS.mapBy(s => inD.get(s) or inM.get(s) or s == mNext),
    dThru' = mNext + 1, dTip' = maxOf(dTip, mNext),
    dNext' = dNext, mHi' = mHi, mNext' = mNext + 1, mTip' = mNext,
    recovering' = recovering, recLo' = recLo, dCov' = dCov,
    devLiveThru' = if (devLiveThru == mNext) mNext + 1 else devLiveThru,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, adoptBad' = adoptBad,
    inR' = inR, keepProc, keepHost,
  }

  action flush: bool = all {
    up, mCount > 0,
    inD' = SEQS.mapBy(s => inD.get(s) or inM.get(s)),
    inM' = NOSEQ, mCount' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    dThru' = maxOf(dThru, mNext), dTip' = maxOf(dTip, mTip),
    dNext' = dNext, dCov' = dCov,
    mNext' = mNext, mHi' = mHi, mTip' = mTip, recovering' = recovering, recLo' = recLo,
    keepProc, keepMeta, keepNet, keepHost, keepMon,
  }

  action crash: bool = all {
    up,
    up' = false, inM' = NOSEQ, mCount' = 0, mNext' = NONE, mHi' = NONE, mTip' = NONE,
    recovering' = false, recLo' = NONE, minM' = MAX_SEQ + 1, maxM' = NONE, inc' = inc,
    devLiveThru' = if (devLiveThru >= dThru and minM >= dThru) maxOf(devLiveThru, dNext)
      else minOf(devLiveThru, minOf(dThru, minM)),
    mOutsideBlock' = (mOutsideBlock or (mCount > 0 and (minM < dThru or maxM >= dNext))),
    admitOutsideDur' = admitOutsideDur, admitUnrec' = admitUnrec, adoptBad' = adoptBad,
    keepDur, keepMeta, keepNet, keepHost,
  }

  action restart: bool = all {
    not(up),
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dNext, mHi' = dNext, recovering' = dThru < dNext, recLo' = dThru,
    admitUnrec' = (admitUnrec or admitOutsideDur or mOutsideBlock),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    devLiveThru' = devLiveThru, adoptBad' = adoptBad,
    keepDur, keepMeta, keepNet, keepHost,
  }

  action signGap: bool = all {
    up, recovering, dNext < MAX_SEQ,
    inD' = inD.set(dNext, true), inNet' = inNet.set(dNext, true),
    recordSig(dNext, KG, inc, recLo, mTip),
    dCov' = SEQS.mapBy(t => dCov.get(t) or (recLo <= t and t < dNext)),
    dNext' = dNext + BLOCK, dThru' = dNext + 1, dTip' = dNext, mNext' = dNext + 1, mHi' = dNext + BLOCK,
    mTip' = dNext, recovering' = false, recLo' = NONE,
    devLiveThru' = if (recLo <= dThru and devLiveThru >= dNext) maxOf(devLiveThru, dNext + 1)
      else minOf(devLiveThru, dThru),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, adoptBad' = adoptBad,
    inM' = inM, mCount' = mCount, minM' = minM, maxM' = maxM,
    inR' = inR, keepProc, keepHost,
  }

  action adoptAt(s: int): bool = all {
    up, (inR.get(s) or inA.get(s)),
    abandoned(s), not(inD.get(s)), not(inM.get(s)),
    inD' = inD.set(s, true),
    dTip' = maxOf(dTip, s), mTip' = maxOf(mTip, s),
    adoptBad' = (adoptBad or equivocated),
    dNext' = dNext, dThru' = dThru, dCov' = dCov,
    inM' = inM, mCount' = mCount, mNext' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, devLiveThru' = devLiveThru,
    keepProc, keepMeta, keepNet, keepHost,
  }

  action reofferAt(s: int): bool = all {
    up, held(s), not(inA.get(s)), not(inNet.get(s)),
    inNet' = inNet.set(s, true), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepHost, keepMon,
  }

  action admitFix(s: int): bool = all {
    not(inA.get(s)),
    inA' = inA.set(s, true),
    aTop' = maxOf(aTop, s),
    reachedLost' = reachedLost,
    mOutsideBlock' = mOutsideBlock,
    admitOutsideDur' = (admitOutsideDur or (not(up) and not(inD.get(s)) and not(dCov.get(s))
      and not(dThru <= s and s < dNext))),
    admitUnrec' = (admitUnrec or (up and not(inD.get(s)) and not(inM.get(s)) and not(abandoned(s)))),
    devLiveThru' = devLiveThru, adoptBad' = adoptBad,
  }

  action deliverAt(s: int): bool = all {
    inNet.get(s), depOk(s), admitFix(s),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta,
  }

  action relayCopyAt(s: int): bool = all {
    inNet.get(s), not(inR.get(s)),
    inR' = inR.set(s, true), inNet' = inNet,
    keepDur, keepMem, keepProc, keepMeta, keepHost, keepMon,
  }

  action relayDeliverAt(s: int): bool = all {
    inR.get(s), depOk(s), admitFix(s),
    keepNet, keepDur, keepMem, keepProc, keepMeta,
  }

  action dropAt(s: int): bool = all {
    inNet.get(s),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta, keepHost, keepMon,
  }

  action deliver: bool = { nondet s = SEQS.oneOf(); deliverAt(s) }
  action drop: bool = { nondet s = SEQS.oneOf(); dropAt(s) }
  action relayCopy: bool = { nondet s = SEQS.oneOf(); relayCopyAt(s) }
  action relayDeliver: bool = { nondet s = SEQS.oneOf(); relayDeliverAt(s) }
  action reoffer: bool = { nondet s = SEQS.oneOf(); reofferAt(s) }
  action adopt: bool = { nondet s = SEQS.oneOf(); adoptAt(s) }

  action step: bool = any {
    reserve, signNormal, signImportant, flush, crash, restart, signGap, adopt, reoffer,
    deliver, relayCopy, relayDeliver, drop,
  }

  // ---- mutants (each overrides only 1 action) ------------------------------------------------------------------
  action restartReuseAfterCrash: bool = all {
    not(up),
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dThru, mHi' = dNext, recovering' = false, recLo' = NONE,
    admitUnrec' = (admitUnrec or admitOutsideDur or mOutsideBlock
      or SEQS.exists(s => inA.get(s) and not(inD.get(s)) and not(dCov.get(s)))),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    devLiveThru' = minOf(devLiveThru, dThru), adoptBad' = adoptBad,
    keepDur, keepMeta, keepNet, keepHost,
  }
  action stepReuseAfterCrash: bool = any {
    reserve, signNormal, signImportant, flush, crash, restartReuseAfterCrash, signGap, adopt, reoffer,
    deliver, relayCopy, relayDeliver, drop,
  }

  action adoptAtReSign(s: int): bool = all {
    up, (inR.get(s) or inA.get(s)),
    abandoned(s), not(inD.get(s)), not(inM.get(s)),
    inD' = inD.set(s, true),
    dTip' = maxOf(dTip, s), mTip' = maxOf(mTip, s),
    adoptBad' = (adoptBad or rInc.get(s) != inc),
    recordSig(s, rKind.get(s), inc, rLo.get(s), rDep.get(s)),
    dNext' = dNext, dThru' = dThru, dCov' = dCov,
    inM' = inM, mCount' = mCount, mNext' = mNext, mHi' = mHi,
    recovering' = recovering, recLo' = recLo, minM' = minM, maxM' = maxM,
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    admitUnrec' = admitUnrec, devLiveThru' = devLiveThru,
    keepProc, keepNet, keepHost,
  }
  action adoptReSign: bool = { nondet s = SEQS.oneOf(); adoptAtReSign(s) }
  action stepReSignRecovered: bool = any {
    reserve, signNormal, signImportant, flush, crash, restart, signGap, adoptReSign, reoffer,
    deliver, relayCopy, relayDeliver, drop,
  }

  action restartUnexplainedGap: bool = all {
    not(up),
    up' = true, inc' = inc + 1, inM' = NOSEQ, mCount' = 0, minM' = MAX_SEQ + 1, maxM' = NONE,
    mTip' = dTip, mNext' = dNext, mHi' = dNext, recovering' = false, recLo' = NONE,
    admitUnrec' = (admitUnrec or admitOutsideDur or mOutsideBlock
      or SEQS.exists(s => inA.get(s) and not(inD.get(s)) and not(dCov.get(s)))),
    mOutsideBlock' = mOutsideBlock, admitOutsideDur' = admitOutsideDur,
    devLiveThru' = minOf(devLiveThru, dThru), adoptBad' = adoptBad,
    keepDur, keepMeta, keepNet, keepHost,
  }
  action stepUnexplainedGap: bool = any {
    reserve, signNormal, signImportant, flush, crash, restartUnexplainedGap, signGap, adopt, reoffer,
    deliver, relayCopy, relayDeliver, drop,
  }

  action admitGapVoids(s: int): bool = all {
    not(inA.get(s)),
    val isGap = rKind.get(s) == KG
    val lo = rLo.get(s)
    all {
      inA' = if (isGap)
          SEQS.mapBy(t => if (t == s) true else if (lo <= t and t < s and rKind.get(t) != KG) false else inA.get(t))
        else inA.set(s, true),
      aTop' = maxOf(aTop, s),
      reachedLost' = (reachedLost or (isGap and SEQS.exists(t => lo <= t and t < s and rKind.get(t) != KG and inA.get(t)))),
      mOutsideBlock' = mOutsideBlock,
      admitOutsideDur' = (admitOutsideDur or (not(up) and not(inD.get(s)) and not(dCov.get(s))
        and not(dThru <= s and s < dNext))),
      admitUnrec' = (admitUnrec or (up and not(inD.get(s)) and not(inM.get(s)) and not(abandoned(s)))),
      devLiveThru' = devLiveThru, adoptBad' = adoptBad,
    },
  }
  action deliverAtGapVoids(s: int): bool = all {
    inNet.get(s), depOk(s), admitGapVoids(s),
    inNet' = inNet.set(s, false), inR' = inR,
    keepDur, keepMem, keepProc, keepMeta,
  }
  action relayDeliverAtGapVoids(s: int): bool = all {
    inR.get(s), depOk(s), admitGapVoids(s),
    keepNet, keepDur, keepMem, keepProc, keepMeta,
  }
  action deliverGapVoids: bool = { nondet s = SEQS.oneOf(); deliverAtGapVoids(s) }
  action relayDeliverGapVoids: bool = { nondet s = SEQS.oneOf(); relayDeliverAtGapVoids(s) }
  action stepGapVoidsAdmitted: bool = any {
    reserve, signNormal, signImportant, flush, crash, restart, signGap, adopt, reoffer,
    deliverGapVoids, relayCopy, relayDeliverGapVoids, drop,
  }

  // ---- O(1) core safety invariants -----------------------------------------------------------------------------
  val noEquivocation: bool = not(equivocated)
  val noReuse: bool = not(reused)
  val recoveredExact: bool = not(adoptBad)
  val gapResolved: bool = aTop <= devLiveThru
  val admittedRecoverable: bool = not(up) or not(admitUnrec)
  val reachedHostSurvives: bool = not(reachedLost)
  val safetyCore: bool = noEquivocation and noReuse and recoveredExact
    and gapResolved and admittedRecoverable and reachedHostSurvives
}
