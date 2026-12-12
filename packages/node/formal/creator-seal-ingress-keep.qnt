// -*- mode: Bluespec; -*-
// Track 51 slice S1: the creator keeps the rows that arrive while it seals.
//
// The creator's close shuts application admission when its stage starts (blueprintClosing), and
// from then until its successor is the live plane every row that reaches it was dropped without a
// trace: authenticateV3Ingress handed it to collectLateIngress, which keeps nothing for a plane that
// is still current, and nothing for a plane whose close opened no same-epoch recovery carry. The
// fold then clears the plane's pending ingress (row 89: the close needs an empty pending ingress).
//
// S1 rule: a creator plane whose seal has started keeps every row that reaches it, as exact signed
// bytes, in a bounded FIFO outside its pending ingress (so row 89's empty-pending close still
// holds). A row past the bound is refused and its author named for repair, never dropped silently.
// The successor takes the FIFO once, in arrival order, when it becomes the live plane. What the
// successor does with those rows (carry-in, S2) is outside this model: here they are handed over
// exactly once and accounted for.
//
// The hand-over has two outcomes. A same-epoch recovery (the close failed and the plane is
// recovered at the same epoch and anchor) re-offers the kept rows through ordinary ingress, where
// they are admitted at their own epoch. An epoch change releases them: no plane admits a row outside
// its anchor's epoch (epochExact), and the author re-offers the move in the successor epoch. So S1
// changes nothing a member sees at an epoch change; in epoch-handoff-starvation.qnt it is the "today"
// mode (no transition of that model changes).
//
// Modes: "s1" is the rule; "today" is the code before it (violates noSilentDrop). Mutants:
// "keepInPending" keeps the rows as the plane's pending ingress (violates pendingEmptyAtFold),
// "handTwice" hands the FIFO without emptying it (violates handedOnce), "unbounded" keeps past the
// bound (violates keepBounded), "reofferAtEpochChange" admits the kept rows into the successor
// epoch (violates epochExact).
module creatorSealIngressKeep {
	pure val CAP = 3
	pure val EMAX = 3
	pure val NMAX = 12

	var mode: str
	var epoch: int
	// "open": admitting. "closing": the seal stage started (admission shut). "folded": the fold adopted.
	var phase: str
	var nextId: int
	var arrived: Set[int]
	// Rows the open plane admitted, and rows it holds as pending ingress (waiting for parents).
	var admitted: Set[int]
	// The epoch each row is anchored to (the epoch it was signed at) and the epoch it was admitted in.
	var anchorOf: int -> int
	var admittedIn: int -> int
	var pending: Set[int]
	// Pending rows the fold released (their authors re-offer them in the successor epoch).
	var released: Set[int]
	// The seal-time FIFO, the rows handed to successors (in hand-over order), and refusals named.
	var keep: List[int]
	var handed: List[int]
	var refusedNamed: Set[int]
	var silentDrop: Set[int]
	var everKept: bool
	var everRefused: bool

	pure def listSet(l: List[int]): Set[int] = l.foldl(Set(), (acc, x) => acc.union(Set(x)))
	pure def noDup(l: List[int]): bool = l.indices().forall(i => l.indices().forall(j => i == j or l[i] != l[j]))
	pure def increasing(l: List[int]): bool = l.indices().forall(i => i == 0 or l[i - 1] < l[i])

	action initMode(m: str): bool = all {
		mode' = m,
		epoch' = 0,
		phase' = "open",
		nextId' = 0,
		arrived' = Set(),
		admitted' = Set(),
		anchorOf' = Map(),
		admittedIn' = Map(),
		pending' = Set(),
		released' = Set(),
		keep' = List(),
		handed' = List(),
		refusedNamed' = Set(),
		silentDrop' = Set(),
		everKept' = false,
		everRefused' = false,
	}
	action init = initMode("s1")
	action initToday = initMode("today")
	action initKeepInPending = initMode("keepInPending")
	action initHandTwice = initMode("handTwice")
	action initUnbounded = initMode("unbounded")
	action initReofferAtEpochChange = initMode("reofferAtEpochChange")

	action unchangedSeal = all {
		mode' = mode, epoch' = epoch, phase' = phase, released' = released, handed' = handed,
	}

	// A row reaches the creator. Open: admitted or held as pending. Sealing: the rule under test.
	action arrive = all {
		nextId < NMAX,
		val r = nextId
		all {
			nextId' = r + 1,
			arrived' = arrived.union(Set(r)),
			anchorOf' = anchorOf.put(r, epoch),
			unchangedSeal,
			if (phase == "open") {
				nondet asPending = oneOf(Set(true, false))
				all {
					admitted' = if (asPending) admitted else admitted.union(Set(r)),
					admittedIn' = if (asPending) admittedIn else admittedIn.put(r, epoch),
					pending' = if (asPending) pending.union(Set(r)) else pending,
					keep' = keep, refusedNamed' = refusedNamed, silentDrop' = silentDrop,
					everKept' = everKept, everRefused' = everRefused,
				}
			} else if (mode == "today") all {
				admitted' = admitted, admittedIn' = admittedIn, pending' = pending, keep' = keep, refusedNamed' = refusedNamed,
				silentDrop' = silentDrop.union(Set(r)), everKept' = everKept, everRefused' = everRefused,
			} else if (mode == "keepInPending") all {
				admitted' = admitted, admittedIn' = admittedIn, pending' = pending.union(Set(r)), keep' = keep,
				refusedNamed' = refusedNamed, silentDrop' = silentDrop, everKept' = true, everRefused' = everRefused,
			} else if (keep.length() < CAP or mode == "unbounded") all {
				admitted' = admitted, admittedIn' = admittedIn, pending' = pending, keep' = keep.append(r), refusedNamed' = refusedNamed,
				silentDrop' = silentDrop, everKept' = true, everRefused' = everRefused,
			} else all {
				admitted' = admitted, admittedIn' = admittedIn, pending' = pending, keep' = keep, refusedNamed' = refusedNamed.union(Set(r)),
				silentDrop' = silentDrop, everKept' = everKept, everRefused' = true,
			},
		}
	}

	// A pending row's parents arrive: the open plane admits it.
	action admitPending = all {
		phase == "open",
		pending != Set(),
		nondet r = oneOf(pending)
		all {
			admitted' = admitted.union(Set(r)),
			pending' = pending.exclude(Set(r)),
			admittedIn' = admittedIn.put(r, epoch), anchorOf' = anchorOf,
			mode' = mode, epoch' = epoch, phase' = phase, nextId' = nextId, arrived' = arrived,
			released' = released, keep' = keep, handed' = handed, refusedNamed' = refusedNamed,
			silentDrop' = silentDrop, everKept' = everKept, everRefused' = everRefused,
		}
	}

	action seal = all {
		phase == "open",
		epoch < EMAX,
		phase' = "closing",
		anchorOf' = anchorOf, admittedIn' = admittedIn,
		mode' = mode, epoch' = epoch, nextId' = nextId, arrived' = arrived, admitted' = admitted,
		pending' = pending, released' = released, keep' = keep, handed' = handed,
		refusedNamed' = refusedNamed, silentDrop' = silentDrop, everKept' = everKept, everRefused' = everRefused,
	}

	// The fold adopts and releases the plane's pending ingress (row 89).
	action foldPlane = all {
		phase == "closing",
		phase' = "folded",
		anchorOf' = anchorOf, admittedIn' = admittedIn,
		released' = released.union(pending),
		pending' = if (mode == "keepInPending") pending else Set(),
		mode' = mode, epoch' = epoch, nextId' = nextId, arrived' = arrived, admitted' = admitted,
		keep' = keep, handed' = handed, refusedNamed' = refusedNamed, silentDrop' = silentDrop,
		everKept' = everKept, everRefused' = everRefused,
	}

	// The successor of the next epoch becomes the live plane and takes the FIFO once: the rows are
	// released (the mutant admits them in the successor epoch).
	action handoff = all {
		phase == "folded",
		phase' = "open",
		epoch' = epoch + 1,
		handed' = handed.concat(keep),
		keep' = if (mode == "handTwice") keep else List(),
		admitted' = if (mode == "reofferAtEpochChange") admitted.union(listSet(keep)) else admitted,
		admittedIn' = if (mode == "reofferAtEpochChange") listSet(keep).fold(admittedIn, (m, r) => m.put(r, epoch + 1))
			else admittedIn,
		anchorOf' = anchorOf,
		pending' = if (mode == "keepInPending") Set() else pending,
		released' = if (mode == "keepInPending") released.union(pending) else released,
		mode' = mode, nextId' = nextId, arrived' = arrived,
		refusedNamed' = refusedNamed, silentDrop' = silentDrop, everKept' = everKept, everRefused' = everRefused,
	}

	// The close failed: the plane is recovered at the same epoch and anchor and takes the FIFO once,
	// re-offering each row through ordinary ingress (admitted at its own epoch, deduplicated).
	action recoverSameEpoch = all {
		phase == "closing" or phase == "folded",
		phase' = "open",
		epoch' = epoch,
		handed' = handed.concat(keep),
		keep' = if (mode == "handTwice") keep else List(),
		admitted' = admitted.union(listSet(keep)),
		admittedIn' = listSet(keep).fold(admittedIn, (m, r) => m.put(r, epoch)),
		anchorOf' = anchorOf,
		// The recovery's own pending carry (plane-recovery-pending-carry.qnt) re-offers the plane's
		// pending rows; here they stay pending on the recovered plane.
		pending' = pending,
		released' = released,
		mode' = mode, nextId' = nextId, arrived' = arrived,
		refusedNamed' = refusedNamed, silentDrop' = silentDrop, everKept' = everKept, everRefused' = everRefused,
	}

	action stutter = all {
		anchorOf' = anchorOf, admittedIn' = admittedIn,
		mode' = mode, epoch' = epoch, phase' = phase, nextId' = nextId, arrived' = arrived,
		admitted' = admitted, pending' = pending, released' = released, keep' = keep, handed' = handed,
		refusedNamed' = refusedNamed, silentDrop' = silentDrop, everKept' = everKept, everRefused' = everRefused,
	}

	action step = any { arrive, admitPending, seal, foldPlane, handoff, recoverSameEpoch, stutter }

	// No row that reaches a sealing creator vanishes without a trace.
	val noSilentDrop = silentDrop == Set()
	// Every arrival is admitted, pending, released by the fold, kept, handed over, or refused by name.
	val accounted = arrived.forall(r =>
		admitted.contains(r) or pending.contains(r) or released.contains(r) or listSet(keep).contains(r) or
		listSet(handed).contains(r) or refusedNamed.contains(r) or silentDrop.contains(r))
	// Row 89: a folded plane holds no pending ingress.
	val pendingEmptyAtFold = phase == "folded" implies pending == Set()
	val keepBounded = keep.length() <= CAP
	// Each kept row is handed over once, in arrival order, and never also kept after its hand-over.
	val handedOnce = noDup(handed) and listSet(keep).intersect(listSet(handed)) == Set()
	val fifo = increasing(handed) and increasing(keep)
	// Kept rows never enter the closing plane's admission.
	val keptOutsidePlane = listSet(keep).intersect(admitted.union(pending)) == Set()
	// No row is admitted outside the epoch it is anchored to.
	val epochExact = admittedIn.keys().forall(r => admittedIn.get(r) == anchorOf.get(r))
	// Once handed over, the FIFO is empty while the plane admits again.
	val emptyWhileOpen = phase == "open" implies keep.length() == 0
	val all_ = epochExact and emptyWhileOpen and noSilentDrop and accounted and pendingEmptyAtFold and keepBounded and handedOnce and fifo and
		keptOutsidePlane

	// Witnesses (a trace reaches each).
	val someHanded = handed.length() > 0
	val someRefusedAtBound = everRefused
	val keptAtFold = phase == "folded" and keep.length() > 0
	val someReofferedAdmitted = handed.length() > 0 and listSet(handed).exists(r => admitted.contains(r))
}
