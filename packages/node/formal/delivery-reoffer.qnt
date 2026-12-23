// -*- mode: Bluespec; -*-
// Track 51 follow-ups (d)-(f): retained repair re-offers only what the receiver can still admit, and a copy
// whose verdict the receiver already reached costs it no signature check.
//
// Two peers (0 the creator, 1 a member), each with a live plane per epoch: `has` is the plane's admitted rows
// (closed under dependencies: a row is admitted only after them), `memo` its final-verdict memo. A row reaches
// the other peer by its author's publish; a copy may be dropped transiently (a bound, a hold, a closing gate)
// or refused for good (its epoch is not the receiver's: the plane's anchor differs).
//
// Retained repair (production: room-network HISTORY_REQUEST, v3-live republishRetained). A peer asks the other
// with its summary: its plane's epoch (anchor) and admitted rows (its frontier: the rows and their ancestors).
// The answer re-offers the answering plane's journal rows the summary does not hold, and nothing when the epochs
// differ. The summary names frontiers only: the requester's current one and the ones it had earlier (its
// checkpoints, `log`: a frontier per admission, its admitted rows in order). The answering peer resolves a
// frontier only where it admitted its heads, so for a requester holding rows it lacks the current frontier
// covers nothing there, and an earlier one, from before the first such row, covers what the requester held
// then (`prior`). The rows the requester admitted since are re-offered (`excused`, fewer than its admissions
// since; production thins the checkpoints to two per power-of-two spacing, recordRetainedCheckpoint: fewer
// than four times those). Such a requester is asked back at once ("reply", answered only; this replaces
// its blind push of its whole journal). The receiver checks its index (admitted rows) and its memo (exact
// copies whose authentication it refused) before the signature check.
//
// Mixed builds (track 51 h): a peer is "new" or "old" (before track 51 f: answers only the plain request,
// drops a summarized one, pushes its journal blind with each request it makes, checks signatures first).
// A new peer summarizes only to a peer it knows, on the live connection, understands a summary (its
// identify advertised the marker, or it sent a summarized request); every other request is today's plain
// request with the blind push. A restart on an old build drops the connection: capability is relearned.
//
// Modes (init*): proposal (the fix, peers on either build; proposalNew: both new); summaryToOld (a summary
// to any peer); capabilityKept (capability survives a reconnect to a downgraded peer); rangeOffByOne (the
// owed rows' range read starts one sequence late); staleBoundary (an answer reuses its boundary for a requester
// without checking that the requester's summary still covers what it covered); frozenBoundary (the boundary is
// not extended by the rows journaled since it was kept); sameIgnoresTips (an answer treats the requester as holding
// every row here when its heads are known here, instead of when it holds every frontier row here); sameAtArrival (that
// is decided when the request arrives, and used by the answer after rows were admitted here in between);
// today (full answer, blind push, signature check first); finalOnAnyDrop (a
// transient drop recorded in the memo); contentMsgId (the network drops a re-send as a duplicate of an earlier
// copy by content id); anchorIgnored (the answer ignores the summary's epoch); noAskBack (no blind push and no
// ask-back); noCheckpoints (the summary is the current frontier only); verifyFirst (sender fixed, receiver
// checks signatures first); compactShift (a retirement compacts the journal's sequences while the plane keeps its
// boundaries).
//
// Retirement (retirePrefix): in process, the retirement drain deletes a prefix of the live plane's journal rows; the
// scope's sequences stay (gaps), the registration and its boundaries stay, and appends continue after them.
//
// Invariants: noLostRow (no admissible copy refused by the memo, no owed row left out of an answer),
// boundedCopies (no answer re-offers a row of another epoch, or one the requester held before its first row the
// answering peer lacks: a requester the answering peer is caught up with is answered exactly), receiverCapped
// (no signature check for a copy whose verdict is final at the receiver), exchangeComplete (rows a requester
// holds that the answering peer lacks are asked for in the same exchange), rangeEqualsWalk (a summarized
// answer's sequence-range read returns exactly the rows the prefix walk would), deltaEqualsScan (an answer's owed
// sequences, from its boundary for the requester, equal the full scan of the journal). boundedCopies and the
// excused count apply to summarized answers; a plain answer (to or from an old peer) is today's.
module deliveryReoffer {
	pure val PEERS = Set(0, 1)
	// Rows 0 and 1 the creator's, 2 and 3 the member's (3 on the creator's 1), all epoch 0 but 4 (epoch 1).
	pure val ROWS = Set(0, 1, 2, 3, 4)
	// Dependency-before-child order.
	pure val ORDER = [0, 1, 2, 3, 4]
	// The empty row set, typed (Apalache cannot type a bare `Set()` passed on).
	pure val NO_ROWS: Set[int] = ROWS.filter(_ => false)
	// One row as a row set (Apalache: a singleton of a nondet row cannot be passed on as `Set(r)`).
	pure def only(r: int): Set[int] = ROWS.filter(x => x == r)
	pure val MEMO_BOUND = 2
	pure val MAX_REQUESTS = 5

	pure def author(r: int): int = if (r <= 1) 0 else 1
	pure def epochOf(r: int): int = if (r == 4) 1 else 0
	pure def deps(r: int): Set[int] = if (r == 1) Set(0) else if (r == 3) Set(1) else Set()
	pure def ancestors(r: int): Set[int] = if (r == 1) Set(0) else if (r == 3) Set(0, 1) else Set()
	pure def other(p: int): int = 1 - p
	// A journal entry: a row id, or `-1 - r` once row r's journal row was retired (deleted by the retirement drain).
	// Retirement keeps the scope's sequences (production: accepted_entries rows are deleted, next_journal_sequence,
	// the readiness rowCount, never moves back), so a retired row leaves a gap at its sequence.
	pure def rowAt(v: int): int = if (v < 0) -1 - v else v
	pure def retiredIn(l: List[int]): Set[int] = l.indices().filter(i => l[i] < 0).map(i => rowAt(l[i]))
	pure def decoded(l: List[int]): List[int] = l.foldl(List(), (acc, v) => acc.append(rowAt(v)))
	// A plane's frontier: its rows no row of it depends on.
	pure def headsOf(rows: Set[int]): Set[int] = rows.filter(r => not(rows.exists(c => ancestors(c).contains(r))))
	// The rows a frontier resolves to at a plane holding `journal`: its heads held there and their ancestors.
	pure def resolved(heads: Set[int], journal: Set[int]): Set[int] =
		journal.filter(r => heads.exists(h => journal.contains(h) and (h == r or ancestors(h).contains(r))))

	// Whether a requester that admitted `seen` holds every frontier row of a plane that admitted `journal`.
	pure def holdsFrontier(seen: Set[int], journal: Set[int]): bool =
		headsOf(journal).forall(h => headsOf(seen).contains(h))

	// The rows of `log`'s longest prefix held in `journal`: what an earlier frontier of the requester resolves to.
	pure def heldPrefix(log: List[int], journal: Set[int]): Set[int] =
		log.indices().filter(j => log.indices().forall(k => k > j or journal.contains(log[k]))).map(j => log[j])

	// summarized: the request carries the summary (a plain request is answered with the whole journal).
	// Track 51 (g): the rows a summarized answer reads by journal sequence. `log` is the answering plane's
	// journal in sequence order (a row is journaled as it is admitted); `owedIdx` the sequences its summary
	// cover leaves owed; each run is read from `afterSequence: start - 1` (rangeOffByOne: from `start`, so
	// every row comes from one sequence later).
	pure def rangeRows(log: List[int], owedIdx: Set[int], shift: int): Set[int] =
		owedIdx.filter(i => i + shift < log.length()).map(i => log[i + shift])

	// arrivedSame: whether the requester held every frontier row of the answering plane when the request arrived.
	// The answer waits for its read turn, and rows can be admitted there before it: only sameAtArrival uses this.
	type Request = {
		to: int, from: int, epoch: int, seen: Set[int], log: List[int], kind: str, summarized: bool, arrivedSame: bool
	}

	// Track 51 (i): an answering plane's boundary for one requester (two peers: one per answering peer). `upTo`:
	// the journal length at its last summarized answer to it; `owed`: the sequences below `upTo` that answer left
	// owed; `heads`: the heads the requester's summary listed then (its frontier and the checkpoints it
	// resolves to here). The next answer reuses it only on the same plane, and only while each of those heads
	// is still listed by the new summary or covered by it (covered rows stay covered: a cover is closed under
	// ancestry, and a listed head covers what it covered); it then checks the owed sequences and the rows
	// journaled since. Only the heads the new summary dropped need a lookup.
	type Boundary = { set: bool, epoch: int, upTo: int, owed: Set[int], heads: Set[int] }
	type Delta = { b: int -> Boundary, mismatch: bool, reused: bool, reset: bool }
	pure val NO_BOUNDARY: Boundary = { set: false, epoch: 0, upTo: 0, owed: ROWS.filter(_ => false), heads: NO_ROWS }

	// Builds (track 51 h): "new" understands a summarized request; "old" (before track 51 f) answers only
	// the plain request, drops a summarized one, pushes its journal blind with each request it makes and
	// checks signatures first.
	pure val ALL_NEW: int -> str = PEERS.mapBy(_ => "new")
	pure val MIXED: Set[int -> str] = Set(ALL_NEW, ALL_NEW.set(0, "old"), ALL_NEW.set(1, "old"), PEERS.mapBy(_ => "old"))
	type Acc = {
		has: int -> Set[int], log: int -> List[int], memo: int -> Set[int], dropped: int -> Set[int], everSent: int -> Set[int],
		lost: int, verifyFinal: int, memoHits: int, repaired: bool
	}

	var mode: str
	var version: int -> str
	// capable(p): p knows, on the live connection, that the other peer understands a summary (its identify
	// advertised the marker, or it sent p a summarized request). Cleared when the connection drops.
	var capable: int -> bool
	var epoch: int -> int
	var has: int -> Set[int]
	var log: int -> List[int]
	var memo: int -> Set[int]
	var dropped: int -> Set[int]
	var everSent: int -> Set[int]
	var published: Set[int]
	var queue: Set[Request]
	var requests: int
	var wasted: int
	var verifyFinal: int
	var lost: int
	var unpushed: int
	var excused: int
	var memoHits: int
	var repaired: bool
	var askedBack: bool
	var emptyAnswer: bool
	var otherEpochSkip: bool
	var legacyServed: bool
	var rangeMismatch: bool
	var delta: Delta

	action initMode(m: str): bool = all {
		mode' = m,
		nondet v = (if (m == "today") Set(PEERS.mapBy(_ => "old"))
			else if (m == "proposal" or m == "summaryToOld" or m == "capabilityKept") MIXED
			else Set(ALL_NEW)).oneOf()
		all { version' = v, capable' = PEERS.mapBy(p => v.get(other(p)) == "new") },
		epoch' = PEERS.mapBy(_ => 0), has' = PEERS.mapBy(_ => Set()), log' = PEERS.mapBy(_ => List()), memo' = PEERS.mapBy(_ => Set()),
		dropped' = PEERS.mapBy(_ => Set()), everSent' = PEERS.mapBy(_ => Set()),
		published' = Set(), queue' = Set(), requests' = 0,
		wasted' = 0, verifyFinal' = 0, lost' = 0, unpushed' = 0, excused' = 0, memoHits' = 0,
		repaired' = false, askedBack' = false, emptyAnswer' = false, otherEpochSkip' = false, legacyServed' = false,
		rangeMismatch' = false,
		delta' = { b: PEERS.mapBy(_ => NO_BOUNDARY), mismatch: false, reused: false, reset: false },
	}
	// proposal: each peer on either build; proposalNew: both on this build.
	action init = initMode("proposal")
	action initNew = initMode("proposalNew")
	action initToday = initMode("today")
	action initFinalOnAnyDrop = initMode("finalOnAnyDrop")
	action initContentMsgId = initMode("contentMsgId")
	action initAnchorIgnored = initMode("anchorIgnored")
	action initNoAskBack = initMode("noAskBack")
	action initVerifyFirst = initMode("verifyFirst")
	action initNoCheckpoints = initMode("noCheckpoints")
	action initSummaryToOld = initMode("summaryToOld")
	action initCapabilityKept = initMode("capabilityKept")
	action initRangeOffByOne = initMode("rangeOffByOne")
	action initStaleBoundary = initMode("staleBoundary")
	action initFrozenBoundary = initMode("frozenBoundary")
	action initSameIgnoresTips = initMode("sameIgnoresTips")
	action initSameAtArrival = initMode("sameAtArrival")
	// compactShift: a retirement compacts the journal (later rows move to lower sequences) while the plane keeps
	// its boundaries: the boundary's positions then name other rows.
	action initCompactShift = initMode("compactShift")

	// Whether p's next request carries its summary.
	def summarizes(p: int): bool = version.get(p) == "new" and (mode == "summaryToOld" or capable.get(p))

	// A receiver on this build checks its index and memo before the signature check.
	def fastReceiver(p: int): bool = mode != "today" and mode != "verifyFirst" and version.get(p) == "new"

	def current: Acc = {
		has: has, log: log, memo: memo, dropped: dropped, everSent: everSent,
		lost: lost, verifyFinal: verifyFinal, memoHits: memoHits, repaired: repaired
	}

	def remember(a: Acc, p: int, r: int): Acc =
		if (fastReceiver(p) and a.memo.get(p).size() < MEMO_BOUND) { ...a, memo: a.memo.set(p, a.memo.get(p).union(Set(r))) }
		else a

	// One copy of r reaches peer p (drop: a transient drop there). `repair`: the copy is a re-send.
	def arrive(acc: Acc, p: int, r: int, drop: bool, repair: bool): Acc =
		val otherEpoch = epochOf(r) != epoch.get(p)
		val held = acc.has.get(p).contains(r)
		val known = acc.memo.get(p).contains(r)
		val skipped = fastReceiver(p) and (held or known)
		val checked = { ...acc,
			everSent: acc.everSent.set(p, acc.everSent.get(p).union(Set(r))),
			verifyFinal: if (not(skipped) and (held or known) and version.get(p) == "new") acc.verifyFinal + 1 else acc.verifyFinal,
			memoHits: if (skipped and known) acc.memoHits + 1 else acc.memoHits }
		val droppedAcc = { ...checked, dropped: checked.dropped.set(p, checked.dropped.get(p).union(Set(r))) }
		val admittedAcc = { ...checked, has: checked.has.set(p, checked.has.get(p).union(Set(r))),
			log: checked.log.set(p, checked.log.get(p).append(r)),
			repaired: checked.repaired or (repair and checked.dropped.get(p).contains(r)) }
		if (held) checked
		else if (otherEpoch) remember(checked, p, r)
		else if (known and fastReceiver(p)) { ...checked, lost: checked.lost + 1 }
		else if (drop or not(deps(r).subseteq(acc.has.get(p))))
			(if (mode == "finalOnAnyDrop") remember(droppedAcc, p, r) else droppedAcc)
		else admittedAcc

	def arriveAll(acc: Acc, p: int, rows: Set[int], drops: Set[int], repair: bool): Acc =
		ORDER.foldl(acc, (a, row) => if (rows.contains(row)) arrive(a, p, row, drops.contains(row), repair) else a)

	action commit(acc: Acc): bool = all {
		has' = acc.has, log' = acc.log, memo' = acc.memo, dropped' = acc.dropped, everSent' = acc.everSent,
		lost' = acc.lost, verifyFinal' = acc.verifyFinal, memoHits' = acc.memoHits, repaired' = acc.repaired,
	}

	action publish(r: int): bool = all {
		val a = author(r)
		all {
			not(published.contains(r)), epochOf(r) == epoch.get(a), deps(r).subseteq(has.get(a)),
			nondet drop = Set(true, false).oneOf()
			val own = { ...current, has: has.set(a, has.get(a).union(Set(r))), log: log.set(a, log.get(a).append(r)) }
			commit(arriveAll(own, other(a), only(r), if (drop) only(r) else NO_ROWS, false)),
			published' = published.union(Set(r)),
		},
		mode' = mode, epoch' = epoch, queue' = queue, requests' = requests, wasted' = wasted, unpushed' = unpushed,
		excused' = excused, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip, legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = delta,
		version' = version, capable' = capable,
	}

	// The creator adopts the next epoch; the member installs it after. A new plane: empty rows, empty memo.
	action advance(p: int): bool = all {
		if (p == 0) epoch.get(0) == 0 else epoch.get(1) < epoch.get(0),
		epoch' = epoch.set(p, epoch.get(p) + 1),
		has' = has.set(p, Set()), log' = log.set(p, List()), memo' = memo.set(p, Set()), dropped' = dropped.set(p, Set()),
		mode' = mode, everSent' = everSent, published' = published, queue' = queue, requests' = requests,
		wasted' = wasted, verifyFinal' = verifyFinal, lost' = lost, unpushed' = unpushed, excused' = excused,
		memoHits' = memoHits, repaired' = repaired, askedBack' = askedBack, emptyAnswer' = emptyAnswer,
		otherEpochSkip' = otherEpochSkip, legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, version' = version, capable' = capable,
		// A new plane: its boundaries are bound to the old one.
		delta' = { ...delta, b: delta.b.set(p, NO_BOUNDARY) },
	}

	// p (re)identifies the other peer on the live connection: it learns what that peer's build advertises.
	action identify(p: int): bool = all {
		capable' = capable.set(p, version.get(other(p)) == "new"),
		mode' = mode, version' = version, epoch' = epoch, has' = has, log' = log, memo' = memo, dropped' = dropped,
		everSent' = everSent, published' = published, queue' = queue, requests' = requests, wasted' = wasted,
		verifyFinal' = verifyFinal, lost' = lost, unpushed' = unpushed, excused' = excused, memoHits' = memoHits,
		repaired' = repaired, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip, legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = delta,
	}

	// p restarts on an old build under the same peer id (its rows are durable, its memo is not); the
	// connection drops, so neither side keeps what it knew about the other (capabilityKept: the other does),
	// and requests in flight on it are gone (the reconnect schedule asks again: `request`).
	action restartOld(p: int): bool = all {
		version.get(p) == "new",
		version' = version.set(p, "old"),
		capable' = if (mode == "capabilityKept") capable.set(p, false) else PEERS.mapBy(_ => false),
		memo' = memo.set(p, Set()),
		queue' = queue.filter(r => r.to != p and r.from != p),
		mode' = mode, epoch' = epoch, has' = has, log' = log, dropped' = dropped,
		everSent' = everSent, published' = published, requests' = requests, wasted' = wasted,
		verifyFinal' = verifyFinal, lost' = lost, unpushed' = unpushed, excused' = excused, memoHits' = memoHits,
		repaired' = repaired, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip, legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = delta,
	}

	// Track 51 (i): p restarts with its storage lost, on the same build, epoch and peer id (a fresh replica): it
	// holds nothing, so its next summary covers less than its last one. The connection drops (capability is
	// relearned) and requests in flight on it are gone. The restart is a new process, so p's plane registration,
	// and with it the boundaries it kept as an answering peer (registration.retainedAnswerBoundaries, in memory),
	// are new: none survives.
	action wipe(p: int): bool = all {
		requests < MAX_REQUESTS,
		requests' = requests + 1,
		has.get(p).size() > 0,
		has' = has.set(p, Set()), log' = log.set(p, List()), memo' = memo.set(p, Set()), dropped' = dropped.set(p, Set()),
		capable' = PEERS.mapBy(_ => false),
		queue' = queue.filter(r => r.to != p and r.from != p),
		mode' = mode, version' = version, epoch' = epoch, everSent' = everSent, published' = published, wasted' = wasted,
		verifyFinal' = verifyFinal, lost' = lost, unpushed' = unpushed, excused' = excused, memoHits' = memoHits,
		repaired' = repaired, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip,
		legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = { ...delta, b: delta.b.set(p, NO_BOUNDARY) },
	}

	// In process, on the live plane (same registration, same index, its boundaries kept): the retirement drain
	// deletes the journal rows of a prefix of p's journal. The rows stay admitted (the index); their content is
	// carried by the retirement image, outside retained repair, so a retired row is not owed by an answer. The
	// scope's sequences are kept (a gap per retired row); appends continue after the last sequence.
	// compactShift: the journal is compacted instead (the rows after the prefix move down to sequence 0; the
	// model keeps the retired entries after them, so it still knows which rows were retired).
	action retirePrefix(p: int, k: int): bool = all {
		val l = log.get(p)
		val gapped = range(0, l.length()).foldl(List(), (acc, i) => acc.append(if (i < k and l[i] >= 0) -1 - l[i] else l[i]))
		all {
			// Only the case that matters to retained repair is explored: a plane that already keeps a boundary (it
			// answered a summarized request), retiring once.
			delta.b.get(p).set, l.indices().forall(i => l[i] >= 0),
			k >= 1, k <= l.length(),
			log' = log.set(p,
				if (mode == "compactShift") l.slice(k, l.length()).concat(gapped.slice(0, k))
				else gapped),
		},
		mode' = mode, version' = version, capable' = capable, epoch' = epoch, has' = has, memo' = memo, dropped' = dropped,
		everSent' = everSent, published' = published, queue' = queue, requests' = requests, wasted' = wasted,
		verifyFinal' = verifyFinal, lost' = lost, unpushed' = unpushed, excused' = excused, memoHits' = memoHits,
		repaired' = repaired, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip,
		legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = delta,
	}

	// p asks the other peer. A new p summarizes only to a peer it knows understands a summary (summaryToOld:
	// to any peer); a plain request also pushes p's whole journal blind (today's request). A new peer
	// receiving a summary with a head of p it lacks asks p back at once with its own summary.
	action request(p: int): bool = all {
		requests < MAX_REQUESTS,
		requests' = requests + 1,
		val q = other(p)
		val summarized = summarizes(p)
		val lacks = epoch.get(p) == epoch.get(q) and not(has.get(p).subseteq(has.get(q)))
		val askBack = summarized and version.get(q) == "new" and lacks and mode != "noAskBack"
		all {
			queue' = queue.union(Set({ to: q, from: p, epoch: epoch.get(p), seen: has.get(p), log: decoded(log.get(p)), kind: "ask",
				summarized: summarized, arrivedSame: holdsFrontier(has.get(p), has.get(q)) })).union(
				if (askBack) Set({ to: p, from: q, epoch: epoch.get(q), seen: has.get(q), log: decoded(log.get(q)), kind: "reply",
					summarized: true, arrivedSame: holdsFrontier(has.get(q), has.get(p)) })
				else Set()),
			unpushed' = if (summarized and lacks and mode == "noAskBack") unpushed + 1 else unpushed,
		},
		nondet drops = ROWS.powerset().oneOf()
		if (not(summarizes(p))) commit(arriveAll(current, other(p), has.get(p).exclude(retiredIn(log.get(p))), drops, true))
		else all {
			has' = has, log' = log, memo' = memo, dropped' = dropped, everSent' = everSent,
			lost' = lost, verifyFinal' = verifyFinal, memoHits' = memoHits, repaired' = repaired,
		},
		mode' = mode, epoch' = epoch, published' = published, wasted' = wasted, excused' = excused,
		askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip, legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = delta,
		version' = version, capable' = capable,
	}

	// A copy of a published row reaches p again by another route (a gossip relay, a peer's own repair rule):
	// the receiver's memo and index cap what any route costs.
	action stray(p: int, r: int): bool = all {
		requests < MAX_REQUESTS,
		published.contains(r),
		requests' = requests + 1,
		commit(arriveAll(current, p, only(r), NO_ROWS, false)),
		mode' = mode, epoch' = epoch, published' = published, queue' = queue, wasted' = wasted, unpushed' = unpushed,
		excused' = excused, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip, legacyServed' = legacyServed, rangeMismatch' = rangeMismatch, delta' = delta,
		version' = version, capable' = capable,
	}

	// The answering peer serves one request at once: a plain request with its whole journal, a summarized
	// one with what the requester's frontiers resolve to here. An old peer drops a summarized request: the
	// rows it owes the requester, and the requester's rows it lacks (not pushed: the request was
	// summarized), are lost to this exchange.
	action answer(q: Request): bool = all {
		queue.contains(q),
		val responder = q.to
		val requester = q.from
		val journal = has.get(responder)
		val sameEpoch = q.epoch == epoch.get(responder)
		val prior = heldPrefix(q.log, journal)
		val covered = resolved(headsOf(q.seen), journal).union(if (mode == "noCheckpoints") NO_ROWS else prior)
		val dropped = q.summarized and version.get(responder) == "old"
		val responderLog = log.get(responder)
		// The journal rows still held (a retired row's journal row is gone; it is not owed by retained repair).
		val live = journal.exclude(retiredIn(responderLog))
		// A sequence's kept digest names the row journaled there (production caches it from the first read).
		val owedIdx = responderLog.indices().filter(i => not(covered.contains(rowAt(responderLog[i]))))
		// The prefix walk (every journal row, covered ones skipped) and the sequence-range read.
		val walk = live.exclude(covered)
		val ranges = not(dropped) and q.summarized and mode != "today" and (mode == "anchorIgnored" or sameEpoch)
		// Track 51 (i): the owed sequences from the boundary kept for this requester: the sequences it left owed
		// and the rows journaled since, when the boundary is this plane's and the new summary still covers its
		// heads; otherwise the full scan.
		val b = delta.b.get(responder)
		val usable = b.set and b.epoch == epoch.get(responder) and b.upTo <= responderLog.length()
		val listed = headsOf(q.seen).union(headsOf(prior))
		val regressed = not(b.heads.forall(h => listed.contains(h) or covered.contains(h)))
		val reuse = usable and (mode == "staleBoundary" or not(regressed))
		val since = responderLog.indices().filter(i => i >= b.upTo and mode != "frozenBoundary")
		val candidates = if (reuse) b.owed.union(since) else responderLog.indices()
		// A requester whose frontier holds every frontier row of this plane holds every row it admitted: the
		// owed sequences are the journal rows not admitted here (none in this model), whatever its boundary.
		// Judged now, not when the request arrived (sameAtArrival): a row admitted here since is owed.
		// sameIgnoresTips: decided from the requester's heads being known here instead.
		val sameFrontier =
			if (mode == "sameIgnoresTips") headsOf(q.seen).forall(h => journal.contains(h))
			else if (mode == "sameAtArrival") q.arrivedSame
			else holdsFrontier(q.seen, journal)
		val deltaIdx =
			if (sameFrontier) responderLog.indices().filter(i => not(journal.contains(rowAt(responderLog[i]))))
			else candidates.filter(i => not(covered.contains(rowAt(responderLog[i]))))
		val read = rangeRows(responderLog, deltaIdx, if (mode == "rangeOffByOne") 1 else 0)
		// An owed sequence whose row was retired reads short (production: page.rows.length differs, the read is
		// unsure) and the answer walks the journal instead.
		val ranged = if (read.exists(v => v < 0)) walk else read
		val picks =
			if (dropped) NO_ROWS
			else if (mode == "today" or not(q.summarized)) live
			else if (mode == "anchorIgnored" or sameEpoch) ranged
			else NO_ROWS
		val unsent =
			if (dropped) q.seen.filter(r => epochOf(r) == epoch.get(responder) and not(journal.contains(r))) else NO_ROWS
		val delivered = if (mode == "contentMsgId") picks.exclude(everSent.get(requester)) else picks
		val owed = live.filter(r =>
			sameEpoch and epoch.get(requester) == q.epoch and not(q.seen.contains(r)) and not(has.get(requester).contains(r)))
		val omitted = owed.exclude(delivered)
		all {
			nondet drops = ROWS.powerset().oneOf()
			val after = arriveAll(current, requester, delivered, drops, true)
			commit({ ...after, lost: after.lost + omitted.size() + unsent.size() }),
			queue' = queue.exclude(Set(q)),
			// Copies of final rows count against a summarized answer (and today's whole-journal answer); a
			// plain answer to or from a peer not known to understand a summary is today's, by design.
			wasted' = if (q.summarized or mode == "today") wasted + picks.filter(r => epochOf(r) != q.epoch or prior.contains(r)).size()
				else wasted,
			excused' = if (q.summarized)
					excused + picks.filter(r => epochOf(r) == q.epoch and q.seen.contains(r) and not(prior.contains(r))).size()
				else excused,
			// A summarized request is the secondary signal: its sender understands a summary.
			capable' = if (q.summarized and not(dropped)) capable.set(responder, true) else capable,
			rangeMismatch' = (rangeMismatch or (ranges and ranged != walk)),
			delta' = if (ranges) {
					b: delta.b.set(responder,
						{ set: true, epoch: epoch.get(responder), upTo: responderLog.length(), owed: deltaIdx, heads: listed }),
					mismatch: delta.mismatch or deltaIdx != owedIdx,
					reused: delta.reused or (reuse and b.upTo > 0 and deltaIdx.size() > 0),
					reset: delta.reset or (usable and regressed),
				}
				else delta,
			legacyServed' = (legacyServed or (not(q.summarized) and delivered.size() > 0 and
				(version.get(responder) == "old" or version.get(requester) == "old"))),
			askedBack' = (askedBack or (q.kind == "reply" and delivered.size() > 0)),
			emptyAnswer' = (emptyAnswer or (sameEpoch and journal.size() > 0 and picks.size() == 0)),
			otherEpochSkip' = (otherEpochSkip or (not(sameEpoch) and journal.size() > 0 and picks.size() == 0)),
		},
		mode' = mode, epoch' = epoch, published' = published, requests' = requests, unpushed' = unpushed,
		version' = version,
	}

	action step = any {
		nondet r = ROWS.oneOf()
		publish(r),
		nondet p = PEERS.oneOf()
		any { advance(p), request(p), identify(p), restartOld(p), wipe(p) },
		nondet p = PEERS.oneOf()
		nondet r = ROWS.oneOf()
		stray(p, r),
		nondet q = queue.oneOf()
		answer(q),
		nondet p = PEERS.oneOf()
		nondet k = 1.to(3).oneOf()
		retirePrefix(p, k),
	}

	val noLostRow = lost == 0
	val boundedCopies = wasted == 0
	val receiverCapped = verifyFinal == 0
	val exchangeComplete = unpushed == 0
	val rangeEqualsWalk = not(rangeMismatch)
	val deltaEqualsScan = not(delta.mismatch)
	val all_ = noLostRow and boundedCopies and receiverCapped and exchangeComplete and rangeEqualsWalk and deltaEqualsScan

	val someTransientRepaired = repaired
	val someMemoHit = memoHits > 0
	val someAskBack = askedBack
	val someEmptyAnswer = emptyAnswer
	val someOtherEpochSkip = otherEpochSkip
	val someExcused = excused > 0
	val someLegacyServed = legacyServed
	val someBoundaryReused = delta.reused
	val someBoundaryReset = delta.reset
	val someRetired = PEERS.exists(p => retiredIn(log.get(p)).size() > 0)
	// A plane that retired a prefix while keeping its boundary, and a boundary was reused (the in-process case).
	val someRetiredReuse = someRetired and delta.reused
}
