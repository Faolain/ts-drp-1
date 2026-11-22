// Folding the issuance reservation and its `entered` marker into one write (Track 49 B4 on the browser
// host, browser-issuance-store.ts #reserveEntered; slice 4 on Node after owner-currency S2). The
// batch path (transactIssueBatch) already writes its marker as entered in one transaction.
//
// One author lineage. `next` is the next ordinal; at most one pending intent, always at `next`.
// An intent is a payload (canonical preimage bytes) for that ordinal. Every action is one
// committed write transaction (or the crypto step); a process may stop (crash) between any two,
// and the owner may reopen (recover) at any point. Processes are anonymous: any process may act
// on the pending intent whose payload it carries (a SAME-intent retry), so multi-process
// interleavings are covered.
//
//   reserve(p)  - pending none: writes the intent for `next`. split: phase "prov" (no crypto may
//                 follow yet). fold/foldCancelEntered: phase "entered" in the same write.
//   enter(p)    - split only: prov(p) -> entered(p) (idempotent on entered(p)).
//   sign(p)     - crypto over (next, p), only when entered(p) is durable. The signature may escape
//                 at once (logged, sent, or kept by a crashed process).
//   record(p)   - commits the signed vertex for (next, p): pending cleared, next advances.
//   cancel      - a "prov" (code: "reserved") intent is released: no crypto can have run. The code
//                 lets only a live job that knows crypto never entered do this (node-issuance-store
//                 :2323); the model allows it at any time, a superset of behaviours.
//                 foldCancelEntered (broken control) also releases an "entered" intent.
// There is no burn in the code: a pending intent of either phase blocks every request with other
// bytes (:966 "unresolved") and is resumed by a SAME-intent retry from its durable bytes
// (v3-live "pending intent resume"); Ed25519 is deterministic, so a re-sign is the same signature.
// `burn` is kept below only as a disabled alternative (BURN = false).
//
// Invariants:
//   noEquivocation   - no ordinal has escaped signatures over two different payloads;
//   escapedAccounted - every escaped signature's ordinal is recorded, burned, or still held by an
//                      entered intent with that payload (a later retry can only re-sign it);
//   noHole           - every ordinal below `next` is recorded or burned (no hole stalls admission,
//                      settlement, or issuance retirement accounting);
//   writesBounded    - write transactions <= 2 per resolved ordinal, + 1 while one is open.
//                      split violates it (3 per issue); fold holds it.
module issuanceEnteredFold {
  pure val PAYLOADS = Set(1, 2)
  pure val MAX_ORD = 3
  pure val MAX_WRITES = 10
  pure val BURN = false

  var mode: str
  var nextOrd: int
  var phase: str            // "none" | "prov" | "entered"
  var payload: int          // of the pending intent (0 when none)
  var escaped: Set[(int, int)]
  var recorded: Set[(int, int)]
  var burned: Set[int]
  var writes: int

  action initWith(m: str): bool = all {
    mode' = m, nextOrd' = 0, phase' = "none", payload' = 0, escaped' = Set(), recorded' = Set(),
    burned' = Set(), writes' = 0,
  }
  action init = initWith("fold")
  action initSplit = initWith("split")
  action initBroken = initWith("foldCancelEntered")

  action keepLog = all { escaped' = escaped, recorded' = recorded, burned' = burned }

  action reserve(p: int): bool = all {
    phase == "none", nextOrd < MAX_ORD, writes < MAX_WRITES,
    phase' = if (mode == "split") "prov" else "entered", payload' = p,
    writes' = writes + 1, mode' = mode, nextOrd' = nextOrd, keepLog,
  }
  action enter(p: int): bool = all {
    mode == "split", (phase == "prov" or phase == "entered"), payload == p, writes < MAX_WRITES,
    phase' = "entered", writes' = writes + (if (phase == "prov") 1 else 0),
    mode' = mode, nextOrd' = nextOrd, payload' = payload, keepLog,
  }
  action sign(p: int): bool = all {
    phase == "entered", payload == p,
    escaped' = escaped.union(Set((nextOrd, p))),
    mode' = mode, nextOrd' = nextOrd, phase' = phase, payload' = payload, recorded' = recorded,
    burned' = burned, writes' = writes,
  }
  action record(p: int): bool = all {
    phase == "entered", payload == p, escaped.contains((nextOrd, p)), writes < MAX_WRITES,
    recorded' = recorded.union(Set((nextOrd, p))), nextOrd' = nextOrd + 1, phase' = "none", payload' = 0,
    writes' = writes + 1, mode' = mode, escaped' = escaped, burned' = burned,
  }
  action cancel: bool = all {
    (phase == "prov" or (mode == "foldCancelEntered" and phase == "entered")), writes < MAX_WRITES,
    phase' = "none", payload' = 0, writes' = writes + 1, mode' = mode, nextOrd' = nextOrd, keepLog,
  }
  action burn: bool = all {
    BURN, phase == "entered", writes < MAX_WRITES,
    burned' = burned.union(Set(nextOrd)), nextOrd' = nextOrd + 1, phase' = "none", payload' = 0,
    writes' = writes + 1, mode' = mode, escaped' = escaped, recorded' = recorded,
  }

  action step = any {
    nondet p = PAYLOADS.oneOf() any { reserve(p), enter(p), sign(p), record(p) },
    cancel,
    burn,
  }

  def recordedOrd(o: int): bool = recorded.exists(r => r._1 == o)

  val noEquivocation = escaped.forall(a => escaped.forall(b => a._1 != b._1 or a._2 == b._2))
  val escapedAccounted = escaped.forall(e =>
    recordedOrd(e._1) or burned.contains(e._1) or (e._1 == nextOrd and phase == "entered" and payload == e._2))
  val noHole = 0.to(nextOrd - 1).forall(o => recordedOrd(o) or burned.contains(o)) and
    not(burned.exists(o => recordedOrd(o)))
  val writesBounded = writes <= 2 * nextOrd + (if (phase == "none") 0 else 1)
  val safety = noEquivocation and escapedAccounted and noHole
  // Witnesses: an issue completes; an inherited entered intent is completed by a SAME-intent retry.
  val reachedIssued = nextOrd >= 1
  val reachedTwoIssued = nextOrd >= 2

  run foldIssuesInTwoWritesTest = init.then(reserve(1)).then(sign(1)).then(record(1))
    .expect(writes == 2 and nextOrd == 1 and safety and writesBounded)
  run splitIssuesInThreeWritesTest = initSplit.then(reserve(1)).then(enter(1)).then(sign(1)).then(record(1))
    .expect(writes == 3 and safety and not(writesBounded))
  run splitCancelsProvisionalTest = initSplit.then(reserve(1)).then(cancel).then(reserve(2)).then(enter(2))
    .expect(phase == "entered" and payload == 2 and safety)
  run foldResumesEnteredDebtTest = init.then(reserve(1)).then(sign(1)).then(sign(1)).then(record(1)).then(reserve(2))
    .expect(nextOrd == 1 and phase == "entered" and payload == 2 and safety)
  run otherBytesBlockedByDebtTest = init.then(reserve(1)).then(reserve(2)).fail()
  run sameIntentRetryResignsSameTest = init.then(reserve(1)).then(sign(1)).then(sign(1)).then(record(1))
    .expect(noEquivocation and recordedOrd(0))
  run brokenCancelEquivocatesTest = initBroken.then(reserve(1)).then(sign(1)).then(cancel).then(reserve(2)).then(sign(2))
    .expect(not(noEquivocation))
}
