module censusClassificationCell {
  // A creator close hold's recovery census (readCreatorRecoveryDependencyCensus) is a pure function of
  // its inputs: the complete native census, the outbox pages, the replay rows, pending ingress, rebase
  // state, the hold's active sources and the bound registration context. The hold is sealed with one
  // census; every later check must decide exactly as a complete census would (equal to the sealed one, or
  // stale).
  //
  // Two cells may answer a check without classifying again (prepareCreatorUnchangedHeldCensusRead):
  // - the hold cell (no lease): it reads every input afresh and reuses the classification only when all of
  //   them equal the classified ones. A changed native census or replay row is stale; anything else runs
  //   the complete census, which re-captures the cell.
  // - a lease cell: inside one issuance lease the native census and the pages cannot change (the lease's
  //   native exclusion). Its storage probe is currency for that lease only; the replay, pending ingress,
  //   rebase state and context are compared on every check.
  // Pages carry rows the classification does not depend on (foreign objects): `foreign` models them.
  //
  // Cell eligibility (c7: 4d310b78e, e0240d427; creatorCellKeyedActiveSources, censusBytesEligible):
  // - Active sources (a drain's batched preparation, an owned issue). `srcStore` is fixed for the hold:
  //   0 = none, 1 = every source an own-object row read through the registration's own issuance store,
  //   2 = a displaced object's row read through another store. Store 1 is ELIGIBLE: the source's row is in
  //   the own store's complete native census, which the cell compares byte for byte, and the cell keys the
  //   source's own row bytes (`srcRow`: digest, preimage, signature; mutable byte leaves) as carriers.
  //   Store 2 is INELIGIBLE: its row (`otherRow`) lives in a store the cell never reads, and that store is
  //   outside the issuance lease's exclusion, so every check is the complete census.
  // - Pending ingress is KEYED, not refused: the captured set by identity, count and byte total
  //   (`pending`), plus each entry's evidence bytes (`pendingEvidence`, mutable byte leaves live() does not
  //   see) compared with copies taken when the cell was prepared.
  // The old rule (before c7) refused the cell whenever an active source or pending ingress was present.
  // It is safe but pays the complete census where the new rule may not: `eligibleCellAnswers` encodes the
  // new rule, and the old rule (stepOldRule) violates it.
  //
  // Mutants: the hold cell skipping the page comparison, or the pending-ingress comparison; a lease cell
  // whose probe is used in another lease (crossLeaseProbe); a foreign-store source keyed like an own one
  // (stepForeignKeyed); an own source whose row bytes are not keyed (stepSourceUnkeyed); pending keyed by
  // identity only (stepPendingIdentityOnly); the old eligibility rule (stepOldRule). Each violates an
  // invariant below.
  pure val VALUES = Set(0, 1)
  pure val STORES = Set(0, 1, 2)
  pure val NONE = -1
  pure val LEASES = Set(0, 1, 2)

  type Inputs = { native: int, pages: int, foreign: int, replay: int, pending: int, pendingEvidence: int, rebase: int,
    context: int, srcStore: int, srcRow: int, otherRow: int }
  type Census = { native: int, pages: int, replay: int, pending: int, pendingEvidence: int, rebase: int, context: int,
    srcStore: int, srcRow: int, otherRow: int }
  // The census authenticates each pending root from its evidence bytes and carries each active source's row;
  // a store-2 source's row is read from that other store.
  pure def classify(i: Inputs): Census =
    { native: i.native, pages: i.pages, replay: i.replay, pending: i.pending,
      pendingEvidence: if (i.pending == 0) NONE else i.pendingEvidence, rebase: i.rebase, context: i.context,
      srcStore: i.srcStore, srcRow: if (i.srcStore == 0) NONE else i.srcRow,
      otherRow: if (i.srcStore == 2) i.otherRow else NONE }

  // Which holds may have a cell. "new" is c7's rule; "old" refuses any active source or pending ingress;
  // "foreignKeyed" (mutant) also admits a displaced object's row read through another store.
  pure def eligible(rule: str, i: Inputs): bool =
    if (rule == "old") i.srcStore == 0 and i.pending == 0
    else if (rule == "foreignKeyed") true
    else i.srcStore != 2
  pure def newRuleEligible(i: Inputs): bool = eligible("new", i)

  var inputs: Inputs
  var sealed: Census
  var lease: int
  var nextLease: int
  var holdCell: Inputs
  var holdCellValid: bool
  var leaseCell: { lease: int, at: Inputs }
  var leaseCellValid: bool
  // The last check: what it saw, what it answered, and how.
  var lastSeen: Inputs
  var lastOk: bool
  var lastPath: str
  // The last check found a cell captured from exactly the inputs it saw, for a hold the new rule admits.
  var lastCellExact: bool

  // Safety: every check answers as the complete census over the inputs it saw would.
  val exactDecision = lastOk == (classify(lastSeen) == sealed)
  pure def reusePath(p: str): bool = p == "hold-reuse-unheld" or p == "hold-reuse-leased" or p == "lease-reuse"
  // The new rule's refusal side: a hold it does not admit is never answered by a cell.
  val ineligibleComplete = not(reusePath(lastPath) and not(newRuleEligible(lastSeen)))
  // The new rule's admission side: an admitted hold whose cell holds exactly the inputs a check sees never
  // pays the complete census (an active own-store source or keyed pending ingress included).
  val eligibleCellAnswers = not(lastPath == "complete" and lastCellExact)
  val safety = exactDecision and ineligibleComplete

  // Witnesses (existential coverage, expected to be violated).
  val noHoldReuseUnheld = not(lastPath == "hold-reuse-unheld")
  val noHoldReuseLeased = not(lastPath == "hold-reuse-leased")
  val noLeaseReuse = not(lastPath == "lease-reuse")
  val noRecapture = not(lastPath == "complete" and lastOk)
  val noStale = lastOk
  // Witnesses (reached when true): the cell answers for an own-store active source, for held pending
  // ingress, and a store-2 source runs the complete census.
  val keyedSourceReused = reusePath(lastPath) and lastSeen.srcStore == 1
  val keyedPendingReused = reusePath(lastPath) and lastSeen.pending != 0
  val foreignSourceComplete = lastPath == "complete" and lastOk and lastSeen.srcStore == 2

  action init = {
    nondet native = VALUES.oneOf()
    nondet pages = VALUES.oneOf()
    nondet foreign = VALUES.oneOf()
    nondet pending = VALUES.oneOf()
    nondet pendingEvidence = VALUES.oneOf()
    nondet srcStore = STORES.oneOf()
    nondet srcRow = VALUES.oneOf()
    nondet otherRow = VALUES.oneOf()
    val i = { native: native, pages: pages, foreign: foreign, replay: 0, pending: pending, pendingEvidence: pendingEvidence,
      rebase: 0, context: 0, srcStore: srcStore, srcRow: srcRow, otherRow: otherRow }
    all {
      inputs' = i, sealed' = classify(i), lease' = NONE, nextLease' = 0,
      // The seal's own complete census captures the hold cell (sealCreatorRecoveryDependencies); an
      // ineligible hold never gets one (censusBytesEligible). Every variant starts from the cell the new
      // rule captures and applies its own rule at each check.
      holdCell' = i, holdCellValid' = newRuleEligible(i),
      leaseCell' = { lease: NONE, at: i }, leaseCellValid' = false,
      lastSeen' = i, lastOk' = true, lastPath' = "seal", lastCellExact' = false,
    }
  }

  // Outside a lease anything may change; inside one, the native census and the pages cannot. The other
  // store (a store-2 source's row) is outside the lease's exclusion. The active source set is fixed for
  // the hold, but its row bytes and the pending evidence bytes are mutable leaves.
  action mutate = {
    nondet which = Set("native", "pages", "foreign", "replay", "pending", "pendingEvidence", "rebase", "context",
      "srcRow", "otherRow").oneOf()
    nondet v = VALUES.oneOf()
    all {
      lease == NONE or not(Set("native", "pages", "foreign").contains(which)),
      inputs' = if (which == "native") inputs.with("native", v) else if (which == "pages") inputs.with("pages", v)
        else if (which == "foreign") inputs.with("foreign", v) else if (which == "replay") inputs.with("replay", v)
        else if (which == "pending") inputs.with("pending", v)
        else if (which == "pendingEvidence") inputs.with("pendingEvidence", v)
        else if (which == "rebase") inputs.with("rebase", v)
        else if (which == "srcRow") inputs.with("srcRow", v) else if (which == "otherRow") inputs.with("otherRow", v)
        else inputs.with("context", v),
      lease' = lease, nextLease' = nextLease, sealed' = sealed, holdCell' = holdCell, holdCellValid' = holdCellValid,
      leaseCell' = leaseCell, leaseCellValid' = leaseCellValid, lastSeen' = lastSeen, lastOk' = lastOk, lastPath' = lastPath,
      lastCellExact' = lastCellExact,
    }
  }

  // A new lease starts without a currency cell; releasing a lease revokes its cell (ownIssuanceReservation,
  // child.release). crossLease keeps the old cell across leases (the mutant).
  action openLease(crossLease: bool): bool = all {
    lease == NONE, LEASES.contains(nextLease),
    lease' = nextLease, nextLease' = nextLease + 1,
    leaseCellValid' = (crossLease and leaseCellValid), leaseCell' = leaseCell,
    inputs' = inputs, sealed' = sealed, holdCell' = holdCell, holdCellValid' = holdCellValid,
    lastSeen' = lastSeen, lastOk' = lastOk, lastPath' = lastPath, lastCellExact' = lastCellExact,
  }
  action closeLease(crossLease: bool): bool = all {
    lease != NONE, lease' = NONE, nextLease' = nextLease,
    leaseCellValid' = (crossLease and leaseCellValid), leaseCell' = leaseCell,
    inputs' = inputs, sealed' = sealed, holdCell' = holdCell, holdCellValid' = holdCellValid,
    lastSeen' = lastSeen, lastOk' = lastOk, lastPath' = lastPath, lastCellExact' = lastCellExact,
  }

  // The fields a cell compares on every use, besides its currency for the native census and pages: the
  // replay, rebase state, context, the active source set and its keyed row bytes, and the pending set with
  // its evidence bytes. keySource = false skips the source row bytes; pendingBytes = false compares the
  // pending set by identity only. Neither cell ever reads the other store.
  pure def ambientSame(a: Inputs, b: Inputs, comparePending: bool, keySource: bool, pendingBytes: bool): bool =
    a.replay == b.replay and a.rebase == b.rebase and a.context == b.context and a.srcStore == b.srcStore and
    (not(keySource) or a.srcRow == b.srcRow) and
    (not(comparePending) or (a.pending == b.pending and (not(pendingBytes) or a.pendingEvidence == b.pendingEvidence)))

  action check(comparePages: bool, comparePending: bool, crossLease: bool, rule: str, keySource: bool, pendingBytes: bool): bool =
    val now = inputs
    val complete = classify(now) == sealed
    val admit = eligible(rule, now)
    // The lease probe answers "unchanged" for its own lease (the native exclusion); crossLease trusts it anywhere.
    val probeCurrent = leaseCellValid and lease != NONE and (crossLease or leaseCell.lease == lease)
    val leaseHit = admit and probeCurrent and ambientSame(leaseCell.at, now, true, keySource, pendingBytes)
    val holdSame = admit and holdCellValid and holdCell.native == now.native and
      (not(comparePages) or (holdCell.pages == now.pages and holdCell.foreign == now.foreign)) and
      ambientSame(holdCell, now, comparePending, keySource, pendingBytes)
    val holdStale = holdCellValid and (holdCell.native != now.native or holdCell.replay != now.replay)
    // For eligibleCellAnswers: the cell (or the live lease cell) was captured from exactly these inputs.
    val cellExact = newRuleEligible(now) and ((holdCellValid and holdCell == now) or
      (leaseCellValid and lease != NONE and leaseCell.lease == lease and leaseCell.at == now))
    if (leaseHit) all {
      lastSeen' = now, lastOk' = true, lastPath' = "lease-reuse", lastCellExact' = cellExact,
      holdCell' = holdCell, holdCellValid' = holdCellValid, leaseCell' = leaseCell, leaseCellValid' = leaseCellValid,
    } else if (holdSame) all {
      lastSeen' = now, lastOk' = true, lastPath' = if (lease == NONE) "hold-reuse-unheld" else "hold-reuse-leased",
      lastCellExact' = cellExact,
      holdCell' = holdCell, holdCellValid' = holdCellValid,
      // Under a lease the cell's actual complete read captures that lease's own probe.
      leaseCell' = if (lease == NONE) leaseCell else { lease: lease, at: holdCell },
      leaseCellValid' = (leaseCellValid or lease != NONE),
    } else if (holdStale) all {
      lastSeen' = now, lastOk' = false, lastPath' = "hold-stale", lastCellExact' = cellExact,
      holdCell' = holdCell, holdCellValid' = holdCellValid, leaseCell' = leaseCell, leaseCellValid' = leaseCellValid,
    } else all {
      // The complete census; a success re-captures the hold cell (and the lease cell under a lease), for a
      // hold the variant's rule admits.
      lastSeen' = now, lastOk' = complete, lastPath' = "complete", lastCellExact' = cellExact,
      holdCell' = if (complete and admit) now else holdCell, holdCellValid' = (holdCellValid or (complete and admit)),
      leaseCell' = if (complete and admit and lease != NONE) { lease: lease, at: now } else leaseCell,
      leaseCellValid' = (leaseCellValid or (complete and admit and lease != NONE)),
    }

  action checkStep(comparePages: bool, comparePending: bool, crossLease: bool, rule: str, keySource: bool,
    pendingBytes: bool): bool = all {
    check(comparePages, comparePending, crossLease, rule, keySource, pendingBytes),
    inputs' = inputs, sealed' = sealed, lease' = lease, nextLease' = nextLease,
  }

  action stepWith(comparePages: bool, comparePending: bool, crossLease: bool, rule: str, keySource: bool,
    pendingBytes: bool): bool = any {
    mutate, openLease(crossLease), closeLease(crossLease),
    checkStep(comparePages, comparePending, crossLease, rule, keySource, pendingBytes),
  }
  action step = stepWith(true, true, false, "new", true, true)
  action stepIgnorePages = stepWith(false, true, false, "new", true, true)
  action stepIgnorePending = stepWith(true, false, false, "new", true, true)
  action stepCrossLeaseProbe = stepWith(true, true, true, "new", true, true)
  // c7 eligibility mutants.
  action stepOldRule = stepWith(true, true, false, "old", true, true)
  action stepForeignKeyed = stepWith(true, true, false, "foreignKeyed", true, true)
  action stepSourceUnkeyed = stepWith(true, true, false, "new", false, true)
  action stepPendingIdentityOnly = stepWith(true, true, false, "new", true, false)
}
