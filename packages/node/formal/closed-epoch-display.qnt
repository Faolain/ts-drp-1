// -*- mode: Bluespec; -*-
// Track 51 slice S5: a peer's move from a just-closed epoch is shown on arrival (display only).
//
// The presentation overlay shows a remote signed move before durable admission. Today it shows only
// what the active plane would queue: during the creator's own seal (admission shut) and after its
// adoption (a row anchored to the closed epoch fails the active plane's anchor) a peer's move is not
// shown until its author's replacement is durable, seconds later on a slow member. S5 authenticates
// such a row for display against the sealed creator plane it was signed for, only when that plane
// has not admitted it (so the row is outside the closed epoch's cut and not in the successor base),
// keeps the entry across the epoch change, and withdraws it: when the author's replacement lands
// (atomically with the durable commit; a partial replacement chunk trims the moves it carries), when
// the overlay's deadline passes (a refused or declined move), and never shows a withdrawn row again.
// A replacement that carries no settlement source (a re-issued move: same author, same operation) is
// recognised by its operation: its own signed copy withdraws the original in the same step.
// A replacement chunk that lands before the original's first copy is remembered: the copy then shows
// only the moves no chunk has carried yet.
//
// One display replica (the creator) and rows of two moves each. A row in the cut is admitted before
// the seal (durable); a row outside the cut arrives after the seal, possibly in several copies, and is
// carried later by its author's replacement, one move per chunk, unless the replacement is declined.
//
// Invariants: noDoubleShow (a move is never both shown and durable), noReShow (a withdrawn row stays
// withdrawn), refusedNeverStays (no row stays shown past the deadline), shownUntilDurable (an arrived
// row outside the cut shows every move that is not durable until its deadline).
// Modes: "s5" is the rule; "today" violates shownUntilDurable. Mutants: "noReplacementWithdraw" and
// "partialNoTrim" violate noDoubleShow, "showInCutCopy" (no admitted check) violates noDoubleShow,
// "noMemory" (a late copy re-shows a withdrawn row) violates noReShow, "noSignedSupersede" (the
// replacement's own signed copy is shown beside the original) violates noDoubleShow, "noTimeout" violates
// refusedNeverStays, "withdrawWholeOnChunk" and "rollbackAtEpochChange" violate shownUntilDurable.
module closedEpochDisplay {
	pure val ROWS = Set(0, 1, 2)
	pure val MOVES = Set(0, 1)
	pure val TIMEOUT = 4
	pure val MAX_COPIES = 2

	var mode: str
	// "open": the epoch admits. "sealed": the creator's seal began (admission shut). "next": the successor is live.
	var phase: str
	var inCut: int -> bool
	var copies: int -> int
	var shown: int -> Set[int]
	var durable: int -> Set[int]
	// The moves the overlay knows are durable through the author's replacement (a subset of durable).
	var replaced: int -> Set[int]
	// The moves of row r the replacement's own signed copy shows (a re-issued row is shown like any row).
	var shownRepl: int -> Set[int]
	var withdrawn: int -> bool
	var declined: int -> bool
	var timedOut: int -> bool
	var age: int -> int
	var everReplaced: bool

	action initMode(m: str): bool = all {
		mode' = m,
		phase' = "open",
		nondet cut = ROWS.setOfMaps(Set(true, false)).oneOf()
		inCut' = cut,
		copies' = ROWS.mapBy(_ => 0),
		shown' = ROWS.mapBy(_ => Set()),
		durable' = ROWS.mapBy(_ => Set()),
		replaced' = ROWS.mapBy(_ => Set()),
		shownRepl' = ROWS.mapBy(_ => Set()),
		withdrawn' = ROWS.mapBy(_ => false),
		declined' = ROWS.mapBy(_ => false),
		timedOut' = ROWS.mapBy(_ => false),
		age' = ROWS.mapBy(_ => 0),
		everReplaced' = false,
	}
	action init = initMode("s5")
	action initToday = initMode("today")
	action initNoReplacementWithdraw = initMode("noReplacementWithdraw")
	action initPartialNoTrim = initMode("partialNoTrim")
	action initShowInCutCopy = initMode("showInCutCopy")
	action initNoMemory = initMode("noMemory")
	action initNoTimeout = initMode("noTimeout")
	action initWithdrawWholeOnChunk = initMode("withdrawWholeOnChunk")
	action initRollbackAtEpochChange = initMode("rollbackAtEpochChange")
	action initNoSignedSupersede = initMode("noSignedSupersede")

	// A copy of row r reaches the display replica.
	action arrive(r: int): bool = all {
		copies.get(r) < MAX_COPIES,
		// A row in the cut was signed and delivered before the seal; outside the cut, after it.
		if (inCut.get(r)) copies.get(r) == 0 or phase != "open" else phase != "open",
		copies' = copies.setBy(r, c => c + 1),
		val firstInCut = inCut.get(r) and phase == "open"
		// The closed-epoch display path: the sealed plane has not admitted the row (outside the cut).
		val displayable = phase != "open" and (not(inCut.get(r)) or mode == "showInCutCopy") and mode != "today" and
			shown.get(r) == Set() and (not(withdrawn.get(r)) or mode == "noMemory") and replaced.get(r) != MOVES
		all {
			// A row in the cut is admitted durably on arrival (any shown copy is confirmed atomically).
			durable' = if (firstInCut) durable.set(r, MOVES) else durable,
			shown' = if (firstInCut) shown.set(r, Set())
				else if (displayable) shown.set(r, MOVES.exclude(replaced.get(r)))
				else shown,
			age' = if (displayable) age.set(r, 0) else age,
			withdrawn' = withdrawn, replaced' = replaced, shownRepl' = shownRepl,
			mode' = mode, phase' = phase, inCut' = inCut, declined' = declined, timedOut' = timedOut,
			everReplaced' = everReplaced,
		},
	}

	action seal = all {
		phase == "open",
		phase' = "sealed",
		mode' = mode, inCut' = inCut, copies' = copies, shown' = shown, durable' = durable, withdrawn' = withdrawn,
		declined' = declined, timedOut' = timedOut, age' = age, everReplaced' = everReplaced, replaced' = replaced, shownRepl' = shownRepl,
	}

	// The successor becomes live: the overlay's epoch change keeps the closed epoch's display entries.
	action epochChange = all {
		phase == "sealed",
		phase' = "next",
		val dropped = ROWS.filter(r => mode == "rollbackAtEpochChange" and shown.get(r) != Set())
		all {
			shown' = ROWS.mapBy(r => if (dropped.contains(r)) Set() else shown.get(r)),
			withdrawn' = ROWS.mapBy(r => withdrawn.get(r) or dropped.contains(r)),
		},
		mode' = mode, inCut' = inCut, copies' = copies, durable' = durable, replaced' = replaced, shownRepl' = shownRepl,
		declined' = declined, timedOut' = timedOut, age' = age, everReplaced' = everReplaced,
	}

	// One chunk of row r's replacement becomes durable in the successor epoch, carrying its next move.
	action replacementChunk(r: int): bool = all {
		phase == "next",
		not(inCut.get(r)),
		not(declined.get(r)),
		durable.get(r) != MOVES,
		val k = if (durable.get(r).contains(0)) 1 else 0
		val left = if (mode == "noReplacementWithdraw" or mode == "partialNoTrim" and durable.get(r).union(Set(k)) != MOVES)
				shown.get(r)
			else if (mode == "withdrawWholeOnChunk") Set()
			else shown.get(r).exclude(Set(k))
		all {
			durable' = durable.set(r, durable.get(r).union(Set(k))),
			replaced' = replaced.set(r, replaced.get(r).union(Set(k))),
			shownRepl' = shownRepl.set(r, shownRepl.get(r).exclude(Set(k))),
			shown' = shown.set(r, left),
			withdrawn' = withdrawn.set(r, withdrawn.get(r) or (shown.get(r) != Set() and left == Set())),
		},
		everReplaced' = true,
		mode' = mode, phase' = phase, inCut' = inCut, copies' = copies, declined' = declined,
		timedOut' = timedOut, age' = age,
	}

	// The replacement's signed copy (re-issued, no settlement source) reaches the display replica and is
	// shown; the overlay then knows those moves are carried and withdraws them from the original entry.
	action replacementSigned(r: int): bool = all {
		phase == "next",
		not(inCut.get(r)),
		not(declined.get(r)),
		shownRepl.get(r) == Set(),
		durable.get(r) != MOVES,
		val moves = MOVES.exclude(durable.get(r))
		val left = if (mode == "noSignedSupersede") shown.get(r) else shown.get(r).exclude(moves)
		all {
			shownRepl' = shownRepl.set(r, moves),
			replaced' = replaced.set(r, replaced.get(r).union(moves)),
			shown' = shown.set(r, left),
			withdrawn' = withdrawn.set(r, withdrawn.get(r) or (shown.get(r) != Set() and left == Set())),
		},
		mode' = mode, phase' = phase, inCut' = inCut, copies' = copies, durable' = durable,
		declined' = declined, timedOut' = timedOut, age' = age, everReplaced' = everReplaced,
	}

	// The author's replacement is refused or declined: no chunk will land.
	action decline(r: int): bool = all {
		not(inCut.get(r)),
		not(declined.get(r)),
		declined' = declined.set(r, true),
		mode' = mode, phase' = phase, inCut' = inCut, copies' = copies, shown' = shown, durable' = durable,
		withdrawn' = withdrawn, timedOut' = timedOut, age' = age, everReplaced' = everReplaced, replaced' = replaced, shownRepl' = shownRepl,
	}

	// Time passes; an entry past the overlay's deadline is rolled back and remembered.
	action tick = all {
		val expire = ROWS.filter(r => shown.get(r) != Set() and age.get(r) + 1 > TIMEOUT and mode != "noTimeout")
		all {
			age' = ROWS.mapBy(r => if (shown.get(r) != Set()) age.get(r) + 1 else age.get(r)),
			shown' = ROWS.mapBy(r => if (expire.contains(r)) Set() else shown.get(r)),
			withdrawn' = ROWS.mapBy(r => withdrawn.get(r) or expire.contains(r)),
			timedOut' = ROWS.mapBy(r => timedOut.get(r) or expire.contains(r)),
		},
		mode' = mode, phase' = phase, inCut' = inCut, copies' = copies, durable' = durable, replaced' = replaced, shownRepl' = shownRepl,
		declined' = declined, everReplaced' = everReplaced,
	}

	action step = any {
		nondet r = ROWS.oneOf()
		any { arrive(r), replacementChunk(r), replacementSigned(r), decline(r) },
		seal,
		epochChange,
		tick,
	}

	val noDoubleShow = ROWS.forall(r =>
		shown.get(r).intersect(durable.get(r).union(shownRepl.get(r))) == Set() and
		shownRepl.get(r).intersect(durable.get(r)) == Set())
	val noReShow = ROWS.forall(r => withdrawn.get(r) implies shown.get(r) == Set())
	val refusedNeverStays = ROWS.forall(r => shown.get(r) != Set() implies age.get(r) <= TIMEOUT)
	val shownUntilDurable = ROWS.forall(r =>
		(not(inCut.get(r)) and copies.get(r) > 0 and not(timedOut.get(r))) implies
			MOVES.forall(m => durable.get(r).contains(m) or shown.get(r).contains(m) or shownRepl.get(r).contains(m)))
	val all_ = noDoubleShow and noReShow and refusedNeverStays and shownUntilDurable

	// Witnesses.
	val someShownAfterEpochChange = phase == "next" and ROWS.exists(r => shown.get(r) != Set())
	val somePartlyReplaced = ROWS.exists(r => durable.get(r).size() == 1 and shown.get(r).size() == 1)
	val someWithdrawnByReplacement = everReplaced and ROWS.exists(r => withdrawn.get(r) and durable.get(r) == MOVES and not(inCut.get(r)))
	val someTimedOut = ROWS.exists(r => timedOut.get(r))
	val someWithdrawnBySignedCopy = ROWS.exists(r => withdrawn.get(r) and shownRepl.get(r) != Set())
}
