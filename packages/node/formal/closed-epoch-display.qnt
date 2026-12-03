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
// Memo first: a copy of a row the overlay already shows or has withdrawn is skipped before its signature
// is checked (a re-delivery costs O(1), not a verify). The memo holds only rows a verified copy put there,
// keyed by the row itself, so a skipped copy is one that verify-every-delivery would show nothing for:
// the two paths show the same rows (memoEquivalent). A copy may be forged (same row, bad signature).
// Index first: a copy of a row the sealed plane's admitted index holds (a row in the cut, admitted on its first
// copy) is refused as "admitted" before its signature check too. The index is keyed by the exact preimage
// digest, which binds the anchor, so a verified copy of an indexed row could only be refused "admitted".
//
// One display replica (the creator) and rows of two moves each. A row in the cut is admitted before
// the seal (durable); a row outside the cut arrives after the seal, possibly in several copies, and is
// carried later by its author's replacement, one move per chunk, unless the replacement is declined.
//
// Invariants: noDoubleShow (a move is never both shown and durable), noReShow (a withdrawn row stays
// withdrawn), refusedNeverStays (no row stays shown past the deadline), shownUntilDurable (an arrived
// row outside the cut shows every move that is not durable until its deadline), memoEquivalent (no copy the
// memo skips is one verify-every-delivery would have shown).
// Modes: "s5" is the rule; "today" violates shownUntilDurable. Mutants: "noReplacementWithdraw" and
// "partialNoTrim" violate noDoubleShow, "showInCutCopy" (no admitted check) violates noDoubleShow,
// "noMemory" (a late copy re-shows a withdrawn row) violates noReShow, "noSignedSupersede" (the
// replacement's own signed copy is shown beside the original) violates noDoubleShow, "noTimeout" violates
// refusedNeverStays, "withdrawWholeOnChunk" and "rollbackAtEpochChange" violate shownUntilDurable,
// "memoUnverified" (a forged copy enters the memo before any verify) violates shownUntilDurable, "memoByAuthor"
// (the memo keyed by author, not by row) violates memoEquivalent, "indexByAuthor" (the index check skips a row
// the index does not hold because its author has an indexed row) violates memoEquivalent. "verifyEach" (every
// copy verified) and "memoOnly" (memo first, index after the verify) hold all.
module closedEpochDisplay {
	pure val ROWS = Set(0, 1, 2)
	pure val MOVES = Set(0, 1)
	pure val TIMEOUT = 4
	pure val MAX_COPIES = 2
	// Rows 0 and 2 share an author.
	pure def author(r: int): int = r % 2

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
	// Genuine copies arrived (copies counts forged ones too).
	var gcopies: int -> int
	// Display-path arrivals and the signature checks they cost.
	var displayArrivals: int -> int
	var verifies: int -> int
	// Some copy the memo skipped would have been shown by verify-every-delivery.
	var skippedShow: bool
	// Copies the admitted index skipped (the memo did not).
	var indexSkips: int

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
		gcopies' = ROWS.mapBy(_ => 0),
		displayArrivals' = ROWS.mapBy(_ => 0),
		verifies' = ROWS.mapBy(_ => 0),
		skippedShow' = false,
		indexSkips' = 0,
	}
	// The sealed plane's admitted index holds row q: a row in the cut, admitted on its first copy.
	def indexed(q: int): bool = inCut.get(q) and durable.get(q) == MOVES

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
	action initVerifyEach = initMode("verifyEach")
	action initMemoUnverified = initMode("memoUnverified")
	action initMemoByAuthor = initMode("memoByAuthor")
	action initMemoOnly = initMode("memoOnly")
	action initIndexByAuthor = initMode("indexByAuthor")

	// A copy of row r reaches the display replica.
	action arrive(r: int, genuine: bool): bool = all {
		copies.get(r) < MAX_COPIES,
		// A row in the cut was signed and delivered before the seal; outside the cut, after it. Forged copies
		// matter only to the display path (after the seal).
		if (inCut.get(r)) copies.get(r) == 0 or phase != "open" else phase != "open",
		genuine or phase != "open",
		copies' = copies.setBy(r, c => c + 1),
		gcopies' = if (genuine) gcopies.setBy(r, c => c + 1) else gcopies,
		val firstInCut = inCut.get(r) and phase == "open"
		val displayPath = phase != "open"
		// What a verified copy would show: the sealed plane has not admitted the row (outside the cut).
		val verifiedShowable = displayPath and (not(inCut.get(r)) or mode == "showInCutCopy") and mode != "today" and
			shown.get(r) == Set() and (not(withdrawn.get(r)) or mode == "noMemory") and replaced.get(r) != MOVES
		// The memo, consulted before the signature check.
		val memoHit = displayPath and (
			if (mode == "today" or mode == "verifyEach" or mode == "noMemory") false
			else if (mode == "memoUnverified") copies.get(r) > 0
			else if (mode == "memoByAuthor")
				ROWS.exists(q => author(q) == author(r) and (shown.get(q) != Set() or withdrawn.get(q)))
			else shown.get(r) != Set() or withdrawn.get(r))
		// The sealed plane's admitted index, consulted before the signature check (not in the modes that have no
		// admitted check or no index-first step).
		val indexHit = displayPath and (
			if (mode == "today" or mode == "verifyEach" or mode == "noMemory" or mode == "memoOnly" or mode == "showInCutCopy") false
			else if (mode == "indexByAuthor") ROWS.exists(q => author(q) == author(r) and indexed(q))
			else indexed(r))
		val skip = memoHit or indexHit
		val displayable = not(skip) and genuine and verifiedShowable
		all {
			displayArrivals' = if (displayPath) displayArrivals.setBy(r, v => v + 1) else displayArrivals,
			verifies' = if (displayPath and not(skip)) verifies.setBy(r, v => v + 1) else verifies,
			indexSkips' = if (indexHit and not(memoHit)) indexSkips + 1 else indexSkips,
			skippedShow' = (skippedShow or (skip and genuine and verifiedShowable)),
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
		gcopies' = gcopies, displayArrivals' = displayArrivals, verifies' = verifies, skippedShow' = skippedShow, indexSkips' = indexSkips,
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
		gcopies' = gcopies, displayArrivals' = displayArrivals, verifies' = verifies, skippedShow' = skippedShow, indexSkips' = indexSkips,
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
		gcopies' = gcopies, displayArrivals' = displayArrivals, verifies' = verifies, skippedShow' = skippedShow, indexSkips' = indexSkips,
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
		gcopies' = gcopies, displayArrivals' = displayArrivals, verifies' = verifies, skippedShow' = skippedShow, indexSkips' = indexSkips,
	}

	// The author's replacement is refused or declined: no chunk will land.
	action decline(r: int): bool = all {
		not(inCut.get(r)),
		not(declined.get(r)),
		declined' = declined.set(r, true),
		mode' = mode, phase' = phase, inCut' = inCut, copies' = copies, shown' = shown, durable' = durable,
		withdrawn' = withdrawn, timedOut' = timedOut, age' = age, everReplaced' = everReplaced, replaced' = replaced, shownRepl' = shownRepl,
		gcopies' = gcopies, displayArrivals' = displayArrivals, verifies' = verifies, skippedShow' = skippedShow, indexSkips' = indexSkips,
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
		gcopies' = gcopies, displayArrivals' = displayArrivals, verifies' = verifies, skippedShow' = skippedShow, indexSkips' = indexSkips,
	}

	action step = any {
		nondet r = ROWS.oneOf()
		nondet genuine = Set(true, false).oneOf()
		any { arrive(r, genuine), replacementChunk(r), replacementSigned(r), decline(r) },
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
		(not(inCut.get(r)) and gcopies.get(r) > 0 and not(timedOut.get(r))) implies
			MOVES.forall(m => durable.get(r).contains(m) or shown.get(r).contains(m) or shownRepl.get(r).contains(m)))
	val memoEquivalent = not(skippedShow)
	val all_ = noDoubleShow and noReShow and refusedNeverStays and shownUntilDurable and memoEquivalent

	// Witnesses.
	val someShownAfterEpochChange = phase == "next" and ROWS.exists(r => shown.get(r) != Set())
	val somePartlyReplaced = ROWS.exists(r => durable.get(r).size() == 1 and shown.get(r).size() == 1)
	val someWithdrawnByReplacement = everReplaced and ROWS.exists(r => withdrawn.get(r) and durable.get(r) == MOVES and not(inCut.get(r)))
	val someTimedOut = ROWS.exists(r => timedOut.get(r))
	val someWithdrawnBySignedCopy = ROWS.exists(r => withdrawn.get(r) and shownRepl.get(r) != Set())
	// A re-delivered known row skipped its signature check; a forged copy was refused.
	val someVerifySaved = ROWS.exists(r => verifies.get(r) < displayArrivals.get(r))
	val someIndexSkip = indexSkips > 0
	val someForgedRefused = ROWS.exists(r => copies.get(r) > gcopies.get(r) and phase != "open")
}
