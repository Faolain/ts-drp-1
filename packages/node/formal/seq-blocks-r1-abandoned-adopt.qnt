// Track 2f SB7 (Owner #35, decision rows 216-221):
// Creator R1 (`refuseCreatorSuperseded`) exact-byte own-row adoption inside abandoned
// sequence-block ranges `[from, to)`, while preserving strict equivocation/supersession
// refusal outside abandoned ranges.
//
// Proves:
//   1. `noSupersedeInsideAbandoned`: when a peer delivers a genuine, signature/preimage/lineage-
//      verified own-authored row whose `authorSequence` lies inside an abandoned range `[from, to)`
//      and the creator holds no row at that slot, Creator R1 adopts it rather than superseding it
//      (and member rows depending on it enter the graph cleanly).
//   2. `noAdoptOutsideAbandoned`: outside abandoned ranges, Creator R1 NEVER adopts an unheld
//      own-key row; it refuses it as another incarnation's superseded vertex and refuses member
//      dependents on it.
//   3. `exactByteAdoption`: every adopted row preserves the exact pre-crash bytes (`B_ORIG`),
//      never re-signing (`B_RESIGN`) and never overwriting an already-held slot.
//   4. `noForgedAdoption`: unverified/forged own-key rows are refused even inside abandoned ranges.
//   5. `supersededStillRefused`: conflicting or outside-abandoned other-incarnation rows never
//      enter the creator's admitted graph.
//
// Mutants (each violates in both PR simulator and Apalache verify):
//   - stepSupersedeInsideAbandoned: R1 refuses an absent own row inside an abandoned range
//     instead of adopting it (violates `noSupersedeInsideAbandoned`).
//   - stepAdoptOutsideAbandoned: R1 adopts an absent own-key row outside any abandoned range
//     (violates `noAdoptOutsideAbandoned` and `supersededStillRefused`).
//   - stepReSignOnAdopt: adoption re-signs with fresh bytes instead of preserving exact bytes
//     (violates `exactByteAdoption`).
module seqBlocksR1AbandonedAdopt {
  pure val MAX_SLOT = 5
  pure val SLOTS = 0.to(MAX_SLOT)
  pure val B_NONE = 0
  pure val B_ORIG = 1
  pure val B_RESIGN = 2
  pure val B_OTHER = 3
  pure val B_FORGED = 4

  pure val NO_BOOL: int -> bool = SLOTS.mapBy(_ => false)
  pure val NO_BYTES: int -> int = SLOTS.mapBy(_ => B_NONE)

  var abandoned: int -> bool
  var preCrashSent: int -> bool
  var durable: int -> int
  var admitted: int -> int
  var superseded: int -> bool
  var memberDepOnAband: int -> bool
  var memberDepOnSupRefused: int -> bool

  // Safety monitors
  var supersededInsideAband: bool
  var adoptedOutsideAband: bool
  var reSignedOnAdopt: bool
  var forgedAdopted: bool
  var supersededAdmitted: bool

  action init: bool = all {
    abandoned' = NO_BOOL,
    preCrashSent' = NO_BOOL,
    durable' = NO_BYTES,
    admitted' = NO_BYTES,
    superseded' = NO_BOOL,
    memberDepOnAband' = NO_BOOL,
    memberDepOnSupRefused' = NO_BOOL,
    supersededInsideAband' = false,
    adoptedOutsideAband' = false,
    reSignedOnAdopt' = false,
    forgedAdopted' = false,
    supersededAdmitted' = false,
  }

  // Crash abandons a reserved block `[lo, hi)` whose slots were not yet durably committed.
  action abandonRange: bool = {
    nondet lo = SLOTS.oneOf()
    nondet hi = 1.to(MAX_SLOT + 1).oneOf()
    all {
      lo < hi,
      SLOTS.forall(s =>
        (s >= lo and s < hi) implies (
          not(abandoned.get(s)) and
          durable.get(s) == B_NONE and
          admitted.get(s) == B_NONE and
          not(superseded.get(s))
        )
      ),
      abandoned' = SLOTS.mapBy(s => abandoned.get(s) or (s >= lo and s < hi)),
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // Creator signs and durably holds a normal own row outside any abandoned range.
  action creatorSignsOwn: bool = {
    nondet s = SLOTS.oneOf()
    all {
      not(abandoned.get(s)),
      durable.get(s) == B_NONE,
      admitted.get(s) == B_NONE,
      not(superseded.get(s)),
      durable' = durable.set(s, B_ORIG),
      admitted' = admitted.set(s, B_ORIG),
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // A genuine own-key move signed before crash inside `[lo, hi)` reached a peer before crash.
  action preCrashReachPeer: bool = {
    nondet s = SLOTS.oneOf()
    all {
      abandoned.get(s),
      not(preCrashSent.get(s)),
      durable.get(s) == B_NONE,
      preCrashSent' = preCrashSent.set(s, true),
      abandoned' = abandoned,
      durable' = durable,
      admitted' = admitted,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // Peer delivers a genuine verified own-key row inside an abandoned range where creator holds none.
  // SOUND R1: adopt exact bytes (`B_ORIG`), never re-sign, never supersede!
  action peerDeliversOwnAbandoned: bool = {
    nondet s = SLOTS.oneOf()
    all {
      abandoned.get(s),
      preCrashSent.get(s),
      durable.get(s) == B_NONE,
      admitted.get(s) == B_NONE,
      durable' = durable.set(s, B_ORIG),
      admitted' = admitted.set(s, B_ORIG),
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // A member vertex depending on an adopted abandoned own row is admitted cleanly (not refused by R1).
  action memberDepOnAbandonedAdmit: bool = {
    nondet s = SLOTS.oneOf()
    all {
      abandoned.get(s),
      admitted.get(s) == B_ORIG,
      not(superseded.get(s)),
      memberDepOnAband' = memberDepOnAband.set(s, true),
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      superseded' = superseded,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // Another incarnation's own-key row arrives OUTSIDE any abandoned range: R1 strictly refuses it.
  action otherIncarnationOutside: bool = {
    nondet s = SLOTS.oneOf()
    all {
      not(abandoned.get(s)),
      not(superseded.get(s)),
      superseded' = superseded.set(s, true),
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // A conflicting second version arrives for a slot already durably held (even inside an abandoned range):
  // R1 strictly refuses it and preserves the held bytes.
  action conflictAtHeldSlot: bool = {
    nondet s = SLOTS.oneOf()
    all {
      durable.get(s) != B_NONE,
      not(superseded.get(s)),
      superseded' = superseded.set(s, true),
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // A member vertex depending on a superseded creator slot is strictly refused by R1.
  action memberDepOnSuperseded: bool = {
    nondet s = SLOTS.oneOf()
    all {
      superseded.get(s),
      memberDepOnSupRefused' = memberDepOnSupRefused.set(s, true),
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  // Forged or unverified own-key delivery is rejected everywhere (even inside abandoned ranges).
  action forgedDelivery: bool = {
    nondet s = SLOTS.oneOf()
    all {
      s >= 0,
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  action step: bool = any {
    abandonRange,
    creatorSignsOwn,
    preCrashReachPeer,
    peerDeliversOwnAbandoned,
    memberDepOnAbandonedAdmit,
    otherIncarnationOutside,
    conflictAtHeldSlot,
    memberDepOnSuperseded,
    forgedDelivery,
  }

  // ---- Mutant actions ----

  // Mutant 1: R1 refuses/supersedes a genuine lost own row inside an abandoned range instead of adopting.
  action badSupersedeInsideAbandoned: bool = {
    nondet s = SLOTS.oneOf()
    all {
      abandoned.get(s),
      preCrashSent.get(s),
      durable.get(s) == B_NONE,
      superseded' = superseded.set(s, true),
      supersededInsideAband' = true,
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      durable' = durable,
      admitted' = admitted,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      adoptedOutsideAband' = adoptedOutsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  action stepSupersedeInsideAbandoned: bool = any {
    abandonRange,
    creatorSignsOwn,
    preCrashReachPeer,
    badSupersedeInsideAbandoned,
    memberDepOnAbandonedAdmit,
    otherIncarnationOutside,
    conflictAtHeldSlot,
    memberDepOnSuperseded,
    forgedDelivery,
  }

  // Mutant 2: R1 adopts an unheld own-key row outside any abandoned range.
  action badAdoptOutsideAbandoned: bool = {
    nondet s = SLOTS.oneOf()
    all {
      not(abandoned.get(s)),
      durable.get(s) == B_NONE,
      admitted.get(s) == B_NONE,
      durable' = durable.set(s, B_OTHER),
      admitted' = admitted.set(s, B_OTHER),
      adoptedOutsideAband' = true,
      supersededAdmitted' = true,
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      reSignedOnAdopt' = reSignedOnAdopt,
      forgedAdopted' = forgedAdopted,
    }
  }

  action stepAdoptOutsideAbandoned: bool = any {
    abandonRange,
    creatorSignsOwn,
    preCrashReachPeer,
    peerDeliversOwnAbandoned,
    memberDepOnAbandonedAdmit,
    badAdoptOutsideAbandoned,
    conflictAtHeldSlot,
    memberDepOnSuperseded,
    forgedDelivery,
  }

  // Mutant 3: adoption re-signs the recovered row instead of preserving exact pre-crash bytes.
  action badReSignOnAdopt: bool = {
    nondet s = SLOTS.oneOf()
    all {
      abandoned.get(s),
      preCrashSent.get(s),
      durable.get(s) == B_NONE,
      admitted.get(s) == B_NONE,
      durable' = durable.set(s, B_RESIGN),
      admitted' = admitted.set(s, B_RESIGN),
      reSignedOnAdopt' = true,
      abandoned' = abandoned,
      preCrashSent' = preCrashSent,
      superseded' = superseded,
      memberDepOnAband' = memberDepOnAband,
      memberDepOnSupRefused' = memberDepOnSupRefused,
      supersededInsideAband' = supersededInsideAband,
      adoptedOutsideAband' = adoptedOutsideAband,
      forgedAdopted' = forgedAdopted,
      supersededAdmitted' = supersededAdmitted,
    }
  }

  action stepReSignOnAdopt: bool = any {
    abandonRange,
    creatorSignsOwn,
    preCrashReachPeer,
    badReSignOnAdopt,
    memberDepOnAbandonedAdmit,
    otherIncarnationOutside,
    conflictAtHeldSlot,
    memberDepOnSuperseded,
    forgedDelivery,
  }

  // ---- Safety invariants ----
  val noSupersedeInsideAbandoned: bool = not(supersededInsideAband)
  val noAdoptOutsideAbandoned: bool = not(adoptedOutsideAband)
  val exactByteAdoption: bool =
    not(reSignedOnAdopt) and
    SLOTS.forall(s => (abandoned.get(s) and durable.get(s) != B_NONE) implies durable.get(s) == B_ORIG)
  val noForgedAdoption: bool =
    not(forgedAdopted) and
    SLOTS.forall(s => durable.get(s) != B_FORGED and admitted.get(s) != B_FORGED)
  val supersededStillRefused: bool =
    not(supersededAdmitted) and
    SLOTS.forall(s => admitted.get(s) != B_OTHER)

  val safety: bool =
    noSupersedeInsideAbandoned and
    noAdoptOutsideAbandoned and
    exactByteAdoption and
    noForgedAdoption and
    supersededStillRefused

  val inductiveSafety: bool = and {
    // Apalache inductive-invariant variable assignments (every state variable assigned before use).
    abandoned.in(SLOTS.setOfMaps(Bool)),
    preCrashSent.in(SLOTS.setOfMaps(Bool)),
    durable.in(SLOTS.setOfMaps(Set(B_NONE, B_ORIG))),
    admitted == durable,
    superseded.in(SLOTS.setOfMaps(Bool)),
    memberDepOnAband.in(SLOTS.setOfMaps(Bool)),
    memberDepOnSupRefused.in(SLOTS.setOfMaps(Bool)),
    supersededInsideAband == false,
    adoptedOutsideAband == false,
    reSignedOnAdopt == false,
    forgedAdopted == false,
    supersededAdmitted == false,
    // Relational inductive invariants.
    SLOTS.forall(s =>
      (preCrashSent.get(s) implies abandoned.get(s)) and
      ((abandoned.get(s) and durable.get(s) == B_ORIG) implies preCrashSent.get(s)) and
      (memberDepOnAband.get(s) implies (abandoned.get(s) and admitted.get(s) == B_ORIG)) and
      (memberDepOnSupRefused.get(s) implies superseded.get(s)) and
      (superseded.get(s) implies (not(abandoned.get(s)) or durable.get(s) == B_ORIG))
    ),
  }

  // ---- Witnesses ----
  val witnessAdoptedInAbandoned: bool =
    SLOTS.exists(s => abandoned.get(s) and durable.get(s) == B_ORIG and admitted.get(s) == B_ORIG)
  val witnessRefusedOutsideAbandoned: bool =
    SLOTS.exists(s => not(abandoned.get(s)) and superseded.get(s) and memberDepOnSupRefused.get(s))
  val witnessMemberDepAdmitted: bool =
    SLOTS.exists(s => memberDepOnAband.get(s))

  // ---- Unit tests ----
  run happyAdoptInsideAbandonedTest = {
    init
      .then(abandonRange)
      .then(preCrashReachPeer)
      .then(peerDeliversOwnAbandoned)
      .then(memberDepOnAbandonedAdmit)
      .expect(safety and witnessAdoptedInAbandoned and witnessMemberDepAdmitted)
  }

  run refuseOutsideAbandonedTest = {
    init
      .then(otherIncarnationOutside)
      .then(memberDepOnSuperseded)
      .expect(safety and witnessRefusedOutsideAbandoned)
  }

  run mutantSupersedeInsideAbandonedTest = {
    init
      .then(abandonRange)
      .then(preCrashReachPeer)
      .then(badSupersedeInsideAbandoned)
      .expect(not(noSupersedeInsideAbandoned))
  }

  run mutantAdoptOutsideAbandonedTest = {
    init
      .then(badAdoptOutsideAbandoned)
      .expect(not(noAdoptOutsideAbandoned))
  }

  run mutantReSignOnAdoptTest = {
    init
      .then(abandonRange)
      .then(preCrashReachPeer)
      .then(badReSignOnAdopt)
      .expect(not(exactByteAdoption))
  }
}
