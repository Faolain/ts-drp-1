// A slow member against a creator that rolls on its own cadence: when does the member's input stop reaching the
// creator altogether (starvation), and which structural change keeps it proportional to the member's speed?
// Design model for docs/realtime-latency/tracks/51-no-starvation-epoch-handoff/DESIGN.md; no code implements the
// "carry" family yet. Sibling of slow-member-follow.qnt (rule C, rule R: which install a held or displaced move
// waits for) and of the log-only lag-loop model (.logs member-issue-install-wait/lag-loop.qnt: one step per epoch).
// This one steps time (one step = 0.5 s at the creator) so an install may span several creator epochs.
//
// Facts the model takes from the code (cand/int7-c6 1cadffa97):
//  - Anchor equality. The creator authenticates a received row only when its anchor is the plane's own anchor
//    (protocol-v3 index.ts:3836; expectedAnchor = payload.provenance.anchorDigest, v3-live.ts:8317), otherwise
//    `::v3-ingress not-authenticated` (v3-live.ts:8846). A row arriving while the creator seals its anchor's epoch
//    meets the closing plane, whose pending ingress is released at the fold (row 89): the author re-offers it.
//    Either way the row is displaced, and only the member's own later install replays it (its settlement drain).
//  - A member signs at the epoch it has installed. While an install owns the plane every move is held
//    (v3-room.ts:6640-6668) and released when the install settles.
//  - Rule C (v3-room.ts:6701-6720, 11205-11217): an install that reached an epoch for which a newer offer is
//    already known carries its held moves to the next install, once; a move carried once goes out (displaced).
//  - Rule R (v3-room.ts:1986-1995): the drain does not sign replacements into a closed epoch; they wait for the
//    next install.
//  - L3: an install that replays 4 or more rows is LONG (receive turnover, outbox scan and prepare over the kept
//    backlog; member-issue-install-wait/L3-L4.md). Today's member installs the newest offer it knows (F1).
//  - Cadence. The creator seals once any author has 7 admitted moves in the epoch, or after an idle period
//    (examples/v3-room/src/rollover.ts:714-787, grid/src/rollover.ts:19). Member install progress is no input.
//
// Ranges (0.5 s units). Creator open phase O 6..18 (3-9 s: 3.5-5 s epochs in the 1x gate leg gate-g80-*, 8-11 s at
// 4x); seal + adopt + export W 1..9 (0.5-4.5 s; 4.6 s in g80-b2's slow epoch 5). Member install at speed s:
// SHORT s*(1..2), LONG s*(3..6) (1x: 0.5-1 s and 1.5-3 s; 4x: 2-4 s and 6-12 s, the measured 2.0-3.9 and 6.3-9.1 s).
// The signing-critical tail of an install (stage, activate, fence: 0.28 s of 0.98 s at 1x, 0.86 s of 2.68 s at 4x,
// tools/install-split.py) is SW(s) units. Input: continuous, open loop, at most 2 moves/s, at least one per 1.5 s.
//
// Modes (each a structural option of the design note):
//  "today"     the code above.
//  "carry"     O1 alone: the creator admits a row anchored to one of its last K (3) closed epochs into the open epoch
//              (carry-in), and keeps rows that arrive while it seals (pending ingress) for the successor instead of
//              releasing them. Rule C and rule R are dropped (a row signed into a closed epoch within K is carried).
//  "narrow"    O2a alone: the member keeps signing on its installed plane until the install's signing-critical
//              tail; only that tail holds moves. No carry-in.
//  "rec"       the recommendation: carry + narrow, plus two rules. Stale plane: once the newest offer the member
//              knows is K or more epochs past its plane, it holds instead of signing rows the creator could not
//              carry; an install that ends more than K epochs behind keeps its held moves for the next one.
//              Replay horizon: the member replays a displaced row only from an install whose target is past
//              the row's anchor + K, when the cuts it has installed show whether the creator carried it.
//  "incr"      O4 alone: every install costs the SHORT minimum (no fixed toll, no L3 step); otherwise today.
//  "ackPaced"  O3 alone: the creator holds its seal (bounded by TACK) until the member has installed its epoch.
// Mutants of "rec": "recEager" replays at the next install (today's timing), so a row the creator carried into an
// epoch the member has not installed yet is applied twice; "recDropRetained" releases the sealing plane's pending
// ingress as today (row 89) while carrying later rows of the same anchor, an author-sequence gap.
module epochHandoffStarvation {
  pure val LIMIT = 64
  // Starvation bound, in creator epochs (V3_SETTLEMENT_OWN_WINDOW_EPOCHS = 4).
  pure val KS = 4
  pure val WMAX = 9
  pure val TACK = 8

  var mode: str
  var s: int
  var kDepth: int
  var now: int
  // Creator.
  var cEpoch: int
  var cPhase: str
  var cLeft: int
  var cHeldTotal: int
  // Member.
  var mEpoch: int
  var inst: bool
  var iTarget: int
  var iLeft: int
  var held: int
  var hSince: int
  var hStale: bool
  var heldCarried: bool
  var backlog: int
  var bSince: int
  var bAnchor: int
  var dispAtM: int
  var sinceIssue: int
  // At the creator: rows kept while it seals (carry modes), and the carried rows per creator epoch.
  var retained: int
  var rSince: int
  var rAnchor: int
  var rAtM: int
  var carried: int -> int
  // Accounting.
  var nextLt: int
  var admitted: int
  var doubled: int
  var gap: bool
  var starveFrom: int

  pure def carryMode(m: str): bool = Set("carry", "rec", "recEager", "recDropRetained").contains(m)
  pure def narrowMode(m: str): bool = Set("narrow", "rec", "recEager", "recDropRetained").contains(m)
  pure def recMode(m: str): bool = Set("rec", "recEager", "recDropRetained").contains(m)
  pure def cget(m: int -> int, e: int): int = if (m.keys().contains(e)) m.get(e) else 0
  pure def sw(sp: int): int = if (sp <= 1) 1 else if (sp <= 4) 2 else 5
  pure def minI(a: int, b: int): int = if (a < b) a else b
  pure def maxI(a: int, b: int): int = if (a > b) a else b
  // Where a row signed at anchor a lands when it reaches the creator (epoch ce, phase ph).
  pure def land(m: str, a: int, ce: int, ph: str, k: int): str =
    if (not(carryMode(m))) (if (ph == "open" and a == ce) "admit" else "displace")
    else if (ph == "open") (if (a == ce) "admit" else if (ce - a <= k) "carry" else "displace")
    else (if (ce + 1 - a <= k) "retain" else "displace")

  val pending = backlog + held + retained
  val oldest = minI(if (backlog > 0) bSince else now, minI(if (held > 0) hSince else now, if (retained > 0) rSince else now))

  // Safety.
  val backlogBounded = pending <= LIMIT
  val noLoss = nextLt == admitted + pending
  val exactlyOnce = doubled == 0
  val contiguous = not(gap)
  val safety = backlogBounded and noLoss and exactlyOnce and contiguous
  // Progress, as invariants over the elapsed time (no fairness needed: the input is continuous by construction).
  // A member with pending input has a row admitted within KS creator epochs.
  val noStarvation = pending == 0 or cEpoch - starveFrom <= KS
  // The oldest pending move waits at most the creator's blind window plus one SHORT install at the member's speed
  // plus the signing tail: linear in s, never a queue.
  val waitLinear = now - oldest <= WMAX + 2 * s + sw(s) + 2
  // While the member keeps within K epochs of the creator, a held move waits only for the signing tail.
  val holdShort = held == 0 or hStale or now - hSince <= sw(s) + 1
  // One slow member never holds the creator past its own budget.
  val creatorNotHeld = cHeldTotal == 0
  val progress = noStarvation and waitLinear and holdShort and creatorNotHeld
  val all_ = safety and progress

  // Witnesses (each must be reached by the hold check: quint --witnesses counts traces where it becomes true).
  val someCarried = carried.keys().exists(e => carried.get(e) > 0)
  val multiEpochInstall = inst and iTarget + 2 <= cEpoch
  val staleHold = held > 0 and hStale

  action initWith(m: str, sp: int, k: int): bool = all {
    mode' = m, s' = sp, kDepth' = k, now' = 0,
    cEpoch' = 1, cPhase' = "open", cLeft' = 6, cHeldTotal' = 0,
    mEpoch' = 1, inst' = false, iTarget' = 1, iLeft' = 0, held' = 0, hSince' = 0, hStale' = false,
    heldCarried' = false, backlog' = 0, bSince' = 0, bAnchor' = 0, dispAtM' = 0, sinceIssue' = 3,
    retained' = 0, rSince' = 0, rAnchor' = 0, rAtM' = 0, carried' = Map(),
    nextLt' = 0, admitted' = 0, doubled' = 0, gap' = false, starveFrom' = 1,
  }
  action initSpeeds(m: str): bool = { nondet sp = Set(1, 4, 10).oneOf() initWith(m, sp, 3) }
  // The recommendation at member speeds 1x, 4x and 10x.
  action init = initSpeeds("rec")
  action initRec1 = initWith("rec", 1, 3)
  action initRec4 = initWith("rec", 4, 3)
  action initRec10 = initWith("rec", 10, 3)
  // Carry depth K = 3 everywhere else: K + 1 = V3_SETTLEMENT_OWN_WINDOW_EPOCHS, so a row the creator did not carry is
  // still replayed inside its window. K = 2 is too shallow at 10x: one install spans more than K epochs.
  action initRecK2 = { nondet sp = Set(1, 4, 10).oneOf() initWith("rec", sp, 2) }
  action initRec10K2 = initWith("rec", 10, 2)
  action initToday = initSpeeds("today")
  action initToday1 = initWith("today", 1, 3)
  action initToday4 = initWith("today", 4, 3)
  action initToday10 = initWith("today", 10, 3)
  action initCarry = initSpeeds("carry")
  action initCarry4 = initWith("carry", 4, 3)
  action initNarrow4 = initWith("narrow", 4, 3)
  action initIncr10 = initWith("incr", 10, 3)
  action initAckPaced = initSpeeds("ackPaced")
  action initAckPaced10 = initWith("ackPaced", 10, 3)
  action initRecEager = initSpeeds("recEager")
  action initRecDropRetained = initSpeeds("recDropRetained")

  action tick = {
    nondet w = 1.to(WMAX).oneOf()
    nondet o = 6.to(18).oneOf()
    nondet bShort = 1.to(2).oneOf()
    nondet bLong = 3.to(6).oneOf()
    nondet want = Set(true, false).oneOf()
    // 1. Creator.
    val ackHold = mode == "ackPaced" and cPhase == "open" and cLeft == 1 and mEpoch < cEpoch and cHeldTotal < TACK
    val toSeal = cPhase == "open" and cLeft == 1 and not(ackHold)
    val toAdopt = cPhase == "seal" and cLeft == 1
    val ce1 = if (toAdopt) cEpoch + 1 else cEpoch
    val ph1 = if (toSeal) "seal" else if (toAdopt) "open" else cPhase
    val cl1 = if (toSeal) w else if (toAdopt) o else if (ackHold) 1 else cLeft - 1
    // The newest offer the member knows: published at the adoption.
    val offer1 = ce1
    // Kept rows at the adoption: carried, or (out of K, or the mutant) released to their author: displaced.
    val rIn = toAdopt and retained > 0
    val rCarry = rIn and mode != "recDropRetained" and ce1 - rAnchor <= kDepth
    val rDrop = rIn and not(rCarry)
    val a1 = admitted + (if (rCarry) retained else 0)
    val car1 = if (rCarry) carried.put(ce1, cget(carried, ce1) + retained) else carried
    val b1 = backlog + (if (rDrop) retained else 0)
    val bS1 = if (rDrop) (if (backlog > 0) minI(bSince, rSince) else rSince) else bSince
    val bA1 = if (rDrop) maxI(bAnchor, mEpoch) else bAnchor
    val dM1 = dispAtM + (if (rDrop) rAtM else 0)
    val r1 = if (rIn) 0 else retained
    val rA1 = if (rIn) 0 else rAtM
    // 2. Member install: end, then start (same step allowed).
    val ending = inst and iLeft == 1
    val t = iTarget
    val mE2 = if (ending) t else mEpoch
    // The install's fence declares every own row of the planes it left: no gap for later rows.
    val dM2 = if (ending) 0 else dM1
    val rA2 = if (ending) 0 else rA1
    //    Replays: rule R (today) / the replay horizon (rec).
    val replayable = if (mode == "rec" or mode == "recDropRetained") t > bA1 + kDepth else true
    val rep = if (ending and b1 > 0 and replayable) b1 else 0
    val unseen = if (ending and mode == "recEager") car1.keys().filter(e => e >= t).fold(0, (acc, e) => acc + cget(car1, e)) else 0
    val repLand = land(mode, t, ce1, ph1, kDepth)
    val repIn = rep > 0 and (repLand == "admit" or repLand == "carry")
    val repKeep = rep > 0 and repLand == "retain"
    val dupIn = unseen > 0 and (repLand == "admit" or repLand == "carry")
    val a2 = a1 + (if (repIn) rep else 0)
    val car2 = if (dupIn) car1.keys().fold(car1, (mp, e) => if (e >= t) mp.put(e, 0) else mp)
               else if (repIn and repLand == "carry") car1.put(ce1, cget(car1, ce1) + rep) else car1
    val d2 = doubled + (if (dupIn) unseen else 0)
    val b2 = if (repIn or repKeep) 0 else b1
    val r2 = r1 + (if (repKeep) rep else 0)
    val rS2 = if (repKeep) (if (r1 > 0) rSince else bS1) else rSince
    val rAn2 = if (repKeep) (if (r1 > 0) minI(rAnchor, t) else t) else rAnchor
    //    Held moves. Today: rule C. Carry modes: signed at the reached epoch.
    val newerQueued = offer1 > t
    val carryAgain = ending and held > 0 and not(carryMode(mode)) and newerQueued and not(heldCarried)
    // rec: an install that reached an epoch already more than K behind the creator (it spanned more than K
    // epochs) keeps its held moves for the next install instead of signing rows the creator cannot carry.
    val staleRelease = ending and held > 0 and recMode(mode) and ce1 - t > kDepth
    val release = ending and held > 0 and not(carryAgain) and not(staleRelease)
    val relLand = land(mode, t, ce1, ph1, kDepth)
    val relIn = release and (relLand == "admit" or relLand == "carry")
    val relKeep = release and relLand == "retain"
    val relOut = release and relLand == "displace"
    val a3 = a2 + (if (relIn) held else 0)
    val car3 = if (relIn and relLand == "carry") car2.put(ce1, cget(car2, ce1) + held) else car2
    val r3 = r2 + (if (relKeep) held else 0)
    val rS3 = if (relKeep) (if (r2 > 0) rS2 else hSince) else rS2
    val rAn3 = if (relKeep) (if (r2 > 0) minI(rAn2, t) else t) else rAn2
    val rAM3 = rA2 + (if (relKeep) held else 0) + (if (repKeep) rep else 0)
    val b3 = b2 + (if (relOut) held else 0)
    val bS3 = if (relOut) (if (b2 > 0) bS1 else hSince) else bS1
    val bA3 = if (relOut) maxI(if (b2 > 0) bA1 else 0, t) else (if (b2 > 0) bA1 else 0)
    val dM3 = dM2 + (if (relOut) held else 0)
    val h3 = if (release) 0 else held
    val hc3 = if (carryAgain) true else if (release) false else heldCarried
    val hSt3 = if (staleRelease) true else hStale
    //    Start: the newest offer (F1). LONG when it will replay 4 or more rows (L3).
    val idle2 = not(inst) or ending
    val starting = idle2 and offer1 > mE2
    val long = mode != "incr" and b3 >= 4
    val d = s * (if (mode == "incr") 1 else if (long) bLong else bShort)
    val inst3 = if (starting) true else if (ending) false else inst
    val iT3 = if (starting) offer1 else iTarget
    val iL3 = if (starting) d else if (inst and not(ending)) iLeft - 1 else 0
    // 3. Member input.
    val issue = sinceIssue >= 3 or (want and sinceIssue >= 1)
    val stalePlane = recMode(mode) and offer1 - mE2 >= kDepth
    val holdNow = if (narrowMode(mode)) inst3 and (iL3 <= sw(s) or stalePlane)
                  else inst3 or (hc3 and h3 > 0)
    val toHold = issue and holdNow
    val signed = issue and not(holdNow)
    val sLand = land(mode, mE2, ce1, ph1, kDepth)
    val sIn = signed and (sLand == "admit" or sLand == "carry")
    val sKeep = signed and sLand == "retain"
    val sOut = signed and sLand == "displace"
    val pend3 = b3 + h3 + r3
    val a4 = a3 + (if (sIn) 1 else 0)
    val pend4 = pend3 + (if (issue) 1 else 0) - (if (sIn) 1 else 0)
    all {
      mode' = mode, s' = s, kDepth' = kDepth, now' = now + 1,
      cEpoch' = ce1, cPhase' = ph1, cLeft' = cl1, cHeldTotal' = cHeldTotal + (if (ackHold) 1 else 0),
      mEpoch' = mE2, inst' = inst3, iTarget' = iT3, iLeft' = iL3,
      held' = h3 + (if (toHold) 1 else 0),
      hSince' = if (toHold and h3 == 0) now else hSince,
      hStale' = if (toHold and h3 == 0) stalePlane else hSt3,
      heldCarried' = hc3,
      backlog' = b3 + (if (sOut) 1 else 0),
      bSince' = if (sOut and b3 == 0) now else bS3,
      bAnchor' = if (sOut) maxI(if (b3 > 0) bA3 else 0, mE2) else bA3,
      dispAtM' = dM3 + (if (sOut) 1 else 0),
      sinceIssue' = if (issue) 0 else sinceIssue + 1,
      retained' = r3 + (if (sKeep) 1 else 0),
      rSince' = if (sKeep and r3 == 0) now else rS3,
      rAnchor' = if (sKeep) (if (r3 > 0) minI(rAn3, mE2) else mE2) else rAn3,
      rAtM' = rAM3 + (if (sKeep) 1 else 0),
      carried' = if (sIn and sLand == "carry") car3.put(ce1, cget(car3, ce1) + 1) else car3,
      nextLt' = nextLt + (if (issue) 1 else 0),
      admitted' = a4,
      doubled' = d2,
      gap' = (gap or (sIn and dM3 > 0)),
      starveFrom' = if (a4 > admitted or pending == 0 or pend4 == 0) ce1 else starveFrom,
    }
  }
  action step = tick
}
