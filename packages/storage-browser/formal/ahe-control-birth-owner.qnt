// MODEL (fix/retention-owner-control-governed): the AHE retirement control row of a room database has
// one writer, its owner (src/internal/retirement-control.ts), and one birth.
//
// Observed: cand/int7-c5 (93ee9e8a) fails idb-ownership-controls, phase-2d2a-idb-adapter-governance-red and
// corrective-clean-checkout-red with "ahe-reclamation.ts: IDB call add is not allowed for owner". 09fc6929
// (Track 47 (ii)) made retention step B create an absent AHE control itself; ahe-reclamation.ts issued the
// birth as a raw `IDBObjectStore.add` on the control row. The raw-IDB ownership checker gives each owner
// module its own closed set of IndexedDB calls; ahe-reclamation's set has no `add`. The control row's
// writer is retirement-control.ts (writeBrowserRetirementControl: `add` for a birth, `put` otherwise),
// the writer the original acquisition (idb-adapter.ts) already uses for the same birth.
//
// Facts taken from the code:
//   - Two paths can create the control: the original acquisition (idb-adapter.ts, its own transaction)
//     and retention step B (aheRetentionSection, ONE strict room transaction).
//   - Readwrite IndexedDB transactions over the same store never interleave: each runs from its first
//     read to its commit with the store to itself (`lock`).
//   - Step B plans outside its transaction (step A / the plan read, `bPlan`), then inside its transaction
//     re-reads the control and refuses when the row differs from the plan's (the decision digest: the
//     absent base is roomRetentionControlDigest(null), never a row digest).
//   - A birth written with `add` fails the transaction when the row exists (ConstraintError: nothing of
//     the transaction is written); a `put` replaces it.
//
// Rules compared (Mutants):
//   FIXED     step B hands its birth (and every control write) to the owner: writeBrowserRetirementControl
//             `add`, after the in-transaction re-read.
//   rawAdd    93ee9e8a: the same `add`, issued by ahe-reclamation.ts on the raw store. Its semantics equal
//             FIXED's; it breaks the ownership rule only.
//   putBirth  the birth is a `put` after the in-transaction re-read (a get-then-put inside the one
//             transaction).
//   split     the birth decides on the plan's absence read only (no in-transaction re-read, i.e. the
//             absence read and the write are in different transactions) and still uses the owner's `add`.
//   splitPut  split, with `put`.
//
// Invariants:
//   governedCalls every raw call on the control row is one its module's ownership allowlist grants
//                (tests/fixtures/idb-ownership-checker.ts): retirement-control may `add` and `put`,
//                ahe-reclamation only `put`. So a birth (`add`) is issued only by the owner.
//   oneBirth     the control is born at most once (a born control's incarnation never changes).
//   noOverwrite  no birth replaces a control that exists (one born concurrently by the other path).
//   safety = all three.
// Expected: FIXED, putBirth and split hold safety (putBirth: inside one transaction a get-then-put is the
// same as `add`; split: `add` is what refuses a stale absence); rawAdd violates governedCalls only; splitPut
// violates noOverwrite and oneBirth.
// Witnesses (violated = reachable in FIXED): neverStepBBirth, neverOriginalBirth, neverStepBRefused.
//
// Commands (repo root; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH for verify):
//   F=packages/storage-browser/formal/ahe-control-birth-owner.qnt M=--main=aheControlBirthOwner
//   quint typecheck $F
//   quint test $F $M --match 'Test$'
//   quint run $F $M --init init --step step --invariant safety --max-samples 20000 --max-steps 12      # [ok]
//   quint run $F $M --init initRawAdd --step step --invariant governedCalls ...                        # violation
//   quint run $F $M --init initSplitPut --step step --invariant noOverwrite ...                        # violation
module aheControlBirthOwner {
  type Mutants = { rawAdd: bool, putBirth: bool, split: bool }
  pure val FIXED: Mutants = { rawAdd: false, putBirth: false, split: false }
  pure val OWNER = "retirement-control"
  pure val RECLAIMER = "ahe-reclamation"

  var row: int               // the control row: 0 absent, else its incarnation
  var nextInc: int
  var lock: str              // "none" | "orig" | "stepB": the readwrite transaction holding the store
  var origSeen: int          // the original acquisition's in-transaction read (-1: not in a transaction)
  var bPhase: str            // "idle" | "planned" | "txn" | "done"
  var bPlanSeen: int         // step B's plan read (outside its transaction)
  var bTxnSeen: int          // step B's in-transaction re-read
  var calls: Set[(str, str)] // ghost: (module, raw call) issued on the control row
  var births: int            // ghost: births that took effect
  var overwrites: int        // ghost: births that replaced an existing control
  var bornBy: str            // ghost: "none" | "orig" | "stepB"
  var refused: bool          // ghost: step B refused (stale decision or ConstraintError)
  var m: Mutants

  action initWith(mu: Mutants): bool = all {
    row' = 0, nextInc' = 1, lock' = "none", origSeen' = -1, bPhase' = "idle", bPlanSeen' = -1, bTxnSeen' = -1,
    calls' = Set(), births' = 0, overwrites' = 0, bornBy' = "none", refused' = false, m' = mu,
  }
  action init = initWith(FIXED)
  action initRawAdd = initWith({ ...FIXED, rawAdd: true })
  action initPutBirth = initWith({ ...FIXED, putBirth: true })
  action initSplit = initWith({ ...FIXED, split: true })
  action initSplitPut = initWith({ ...FIXED, split: true, putBirth: true })

  // A birth write by `who` with `add` (fails when the row exists) or `put` (replaces it). Returns
  // whether the write took effect through the primed variables.
  action birthWrite(who: str, replace: bool, by: str): bool = all {
    calls' = calls.union(Set((who, if (replace) "put" else "add"))),
    if (row != 0 and not(replace))
      // ConstraintError: the transaction aborts, nothing of it is written.
      all { row' = row, nextInc' = nextInc, births' = births, overwrites' = overwrites, bornBy' = bornBy,
        refused' = (refused or by == "stepB") }
    else
      all { row' = nextInc, nextInc' = nextInc + 1, births' = births + 1,
        overwrites' = if (row != 0) overwrites + 1 else overwrites, bornBy' = by, refused' = refused },
  }

  // The original acquisition: one readwrite transaction; it reads the control and creates it when
  // absent through the owner (`add`), else advances it in place (`put`, same incarnation).
  action origBegin: bool = all {
    lock == "none", origSeen == -1,
    lock' = "orig", origSeen' = row,
    row' = row, nextInc' = nextInc, bPhase' = bPhase, bPlanSeen' = bPlanSeen, bTxnSeen' = bTxnSeen,
    calls' = calls, births' = births, overwrites' = overwrites, bornBy' = bornBy, refused' = refused, m' = m,
  }
  action origWrite: bool = all {
    lock == "orig",
    lock' = "none", origSeen' = -1,
    if (origSeen == 0) birthWrite(OWNER, false, "orig")
    else all { calls' = calls.union(Set((OWNER, "put"))), row' = row, nextInc' = nextInc, births' = births,
      overwrites' = overwrites, bornBy' = bornBy, refused' = refused },
    bPhase' = bPhase, bPlanSeen' = bPlanSeen, bTxnSeen' = bTxnSeen, m' = m,
  }

  // Step B's plan read, outside its transaction.
  action bPlan: bool = all {
    bPhase == "idle",
    bPhase' = "planned", bPlanSeen' = row,
    row' = row, nextInc' = nextInc, lock' = lock, origSeen' = origSeen, bTxnSeen' = bTxnSeen,
    calls' = calls, births' = births, overwrites' = overwrites, bornBy' = bornBy, refused' = refused, m' = m,
  }
  // Step B's one strict transaction: re-read, then (unless refused) its control write.
  action bBegin: bool = all {
    bPhase == "planned", lock == "none",
    lock' = "stepB", bPhase' = "txn", bTxnSeen' = row,
    row' = row, nextInc' = nextInc, origSeen' = origSeen, bPlanSeen' = bPlanSeen,
    calls' = calls, births' = births, overwrites' = overwrites, bornBy' = bornBy, refused' = refused, m' = m,
  }
  action bWrite: bool = all {
    bPhase == "txn", lock == "stepB",
    lock' = "none", bPhase' = "done",
    val who = if (m.rawAdd) RECLAIMER else OWNER
    // The decision's control base: the in-transaction read (FIXED) or only the plan's (split).
    val stale = not(m.split) and bTxnSeen != bPlanSeen
    if (stale)
      all { refused' = true, row' = row, nextInc' = nextInc, calls' = calls, births' = births,
        overwrites' = overwrites, bornBy' = bornBy }
    else if (bPlanSeen == 0) birthWrite(who, m.putBirth, "stepB")
    else all { calls' = calls.union(Set((who, "put"))), row' = row, nextInc' = nextInc, births' = births,
      overwrites' = overwrites, bornBy' = bornBy, refused' = refused },
    origSeen' = origSeen, bPlanSeen' = bPlanSeen, bTxnSeen' = bTxnSeen, m' = m,
  }

  // The next boundary: step B may plan again.
  action bNext: bool = all {
    bPhase == "done",
    bPhase' = "idle", bPlanSeen' = -1, bTxnSeen' = -1,
    row' = row, nextInc' = nextInc, lock' = lock, origSeen' = origSeen,
    calls' = calls, births' = births, overwrites' = overwrites, bornBy' = bornBy, refused' = refused, m' = m,
  }

  action step = any { origBegin, origWrite, bPlan, bBegin, bWrite, bNext }

  pure val GRANTED = Set((OWNER, "add"), (OWNER, "put"), (RECLAIMER, "put"))
  val governedCalls: bool = calls.subseteq(GRANTED)
  val oneBirth: bool = births <= 1
  val noOverwrite: bool = overwrites == 0
  val safety: bool = governedCalls and oneBirth and noOverwrite

  // Witnesses (expected to be violated in FIXED: the states are reachable).
  val neverStepBBirth: bool = bornBy != "stepB"
  val neverOriginalBirth: bool = bornBy != "orig"
  val neverStepBRefused: bool = not(refused and bornBy == "orig")

  // The interleaving that matters: step B plans on an absent control, the original acquisition then
  // creates it, and step B's transaction runs.
  run fixedRefusesConcurrentBirthTest =
    initWith(FIXED).then(bPlan).then(origBegin).then(origWrite).then(bBegin).then(bWrite)
      .expect(refused and births == 1 and overwrites == 0 and bornBy == "orig" and safety)
  run fixedBirthByOwnerTest =
    initWith(FIXED).then(bPlan).then(bBegin).then(bWrite)
      .expect(bornBy == "stepB" and births == 1 and safety)
  run rawAddBreaksOwnershipOnlyTest =
    initWith({ ...FIXED, rawAdd: true }).then(bPlan).then(bBegin).then(bWrite)
      .expect(bornBy == "stepB" and births == 1 and oneBirth and noOverwrite and not(governedCalls))
  run splitAddRefusesTest =
    initWith({ ...FIXED, split: true }).then(bPlan).then(origBegin).then(origWrite).then(bBegin).then(bWrite)
      .expect(refused and births == 1 and overwrites == 0 and safety)
  run splitPutOverwritesTest =
    initWith({ ...FIXED, split: true, putBirth: true }).then(bPlan).then(origBegin).then(origWrite)
      .then(bBegin).then(bWrite)
      .expect(births == 2 and overwrites == 1 and bornBy == "stepB" and not(noOverwrite) and not(oneBirth))
}
