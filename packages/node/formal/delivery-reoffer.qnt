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
// differ. A requester holding rows the answering peer lacks is asked back ("reply", answered only), which
// replaces the requester's blind push of its whole journal. The receiver checks its index (admitted rows) and
// its memo (exact copies whose authentication it refused) before the signature check.
//
// Modes (init*): proposal (the fix); today (full answer, blind push, signature check first); finalOnAnyDrop (a
// transient drop recorded in the memo); contentMsgId (the network drops a re-send as a duplicate of an earlier
// copy by content id); anchorIgnored (the answer ignores the summary's epoch); noAskBack (no blind push and no
// ask-back); verifyFirst (sender fixed, receiver checks signatures first).
//
// Invariants: noLostRow (no admissible copy refused by the memo, no owed row left out of an answer),
// boundedCopies (no answer re-offers a row the summary shows final: held, or of another epoch), receiverCapped
// (no signature check for a copy whose verdict is final at the receiver), exchangeComplete (rows a requester
// holds that the answering peer lacks are asked for in the same exchange).
module deliveryReoffer {
	pure val PEERS = Set(0, 1)
	pure val ROWS = Set(0, 1, 2, 3)
	// Dependency-before-child order.
	pure val ORDER = [0, 1, 2, 3]
	pure val MEMO_BOUND = 2
	pure val MAX_REQUESTS = 5

	pure def author(r: int): int = if (r <= 1) 0 else 1
	pure def epochOf(r: int): int = if (r == 3) 1 else 0
	pure def deps(r: int): Set[int] = if (r == 1) Set(0) else Set()
	pure def other(p: int): int = 1 - p

	type Request = { to: int, from: int, epoch: int, seen: Set[int], kind: str }
	type Acc = {
		has: int -> Set[int], memo: int -> Set[int], dropped: int -> Set[int], everSent: int -> Set[int],
		lost: int, verifyFinal: int, memoHits: int, repaired: bool
	}

	var mode: str
	var epoch: int -> int
	var has: int -> Set[int]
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
	var memoHits: int
	var repaired: bool
	var askedBack: bool
	var emptyAnswer: bool
	var otherEpochSkip: bool

	action initMode(m: str): bool = all {
		mode' = m,
		epoch' = PEERS.mapBy(_ => 0), has' = PEERS.mapBy(_ => Set()), memo' = PEERS.mapBy(_ => Set()),
		dropped' = PEERS.mapBy(_ => Set()), everSent' = PEERS.mapBy(_ => Set()),
		published' = Set(), queue' = Set(), requests' = 0,
		wasted' = 0, verifyFinal' = 0, lost' = 0, unpushed' = 0, memoHits' = 0,
		repaired' = false, askedBack' = false, emptyAnswer' = false, otherEpochSkip' = false,
	}
	action init = initMode("proposal")
	action initToday = initMode("today")
	action initFinalOnAnyDrop = initMode("finalOnAnyDrop")
	action initContentMsgId = initMode("contentMsgId")
	action initAnchorIgnored = initMode("anchorIgnored")
	action initNoAskBack = initMode("noAskBack")
	action initVerifyFirst = initMode("verifyFirst")

	def fastReceiver: bool = mode != "today" and mode != "verifyFirst"

	def current: Acc = {
		has: has, memo: memo, dropped: dropped, everSent: everSent,
		lost: lost, verifyFinal: verifyFinal, memoHits: memoHits, repaired: repaired
	}

	def remember(a: Acc, p: int, r: int): Acc =
		if (fastReceiver and a.memo.get(p).size() < MEMO_BOUND) { ...a, memo: a.memo.set(p, a.memo.get(p).union(Set(r))) }
		else a

	// One copy of r reaches peer p (drop: a transient drop there). `repair`: the copy is a re-send.
	def arrive(acc: Acc, p: int, r: int, drop: bool, repair: bool): Acc =
		val otherEpoch = epochOf(r) != epoch.get(p)
		val held = acc.has.get(p).contains(r)
		val known = acc.memo.get(p).contains(r)
		val skipped = fastReceiver and (held or known)
		val checked = { ...acc,
			everSent: acc.everSent.set(p, acc.everSent.get(p).union(Set(r))),
			verifyFinal: if (not(skipped) and (held or known)) acc.verifyFinal + 1 else acc.verifyFinal,
			memoHits: if (skipped and known) acc.memoHits + 1 else acc.memoHits }
		val droppedAcc = { ...checked, dropped: checked.dropped.set(p, checked.dropped.get(p).union(Set(r))) }
		val admittedAcc = { ...checked, has: checked.has.set(p, checked.has.get(p).union(Set(r))),
			repaired: checked.repaired or (repair and checked.dropped.get(p).contains(r)) }
		if (held) checked
		else if (otherEpoch) remember(checked, p, r)
		else if (known and fastReceiver) { ...checked, lost: checked.lost + 1 }
		else if (drop or not(deps(r).subseteq(acc.has.get(p))))
			(if (mode == "finalOnAnyDrop") remember(droppedAcc, p, r) else droppedAcc)
		else admittedAcc

	def arriveAll(acc: Acc, p: int, rows: Set[int], drops: Set[int], repair: bool): Acc =
		ORDER.foldl(acc, (a, r) => if (rows.contains(r)) arrive(a, p, r, drops.contains(r), repair) else a)

	action commit(acc: Acc): bool = all {
		has' = acc.has, memo' = acc.memo, dropped' = acc.dropped, everSent' = acc.everSent,
		lost' = acc.lost, verifyFinal' = acc.verifyFinal, memoHits' = acc.memoHits, repaired' = acc.repaired,
	}

	action publish(r: int): bool = all {
		val a = author(r)
		all {
			not(published.contains(r)), epochOf(r) == epoch.get(a), deps(r).subseteq(has.get(a)),
			nondet drop = Set(true, false).oneOf()
			val own = { ...current, has: has.set(a, has.get(a).union(Set(r))) }
			commit(arriveAll(own, other(a), Set(r), if (drop) Set(r) else Set(), false)),
			published' = published.union(Set(r)),
		},
		mode' = mode, epoch' = epoch, queue' = queue, requests' = requests, wasted' = wasted, unpushed' = unpushed,
		askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip,
	}

	// The creator adopts the next epoch; the member installs it after. A new plane: empty rows, empty memo.
	action advance(p: int): bool = all {
		if (p == 0) epoch.get(0) == 0 else epoch.get(1) < epoch.get(0),
		epoch' = epoch.set(p, epoch.get(p) + 1),
		has' = has.set(p, Set()), memo' = memo.set(p, Set()), dropped' = dropped.set(p, Set()),
		mode' = mode, everSent' = everSent, published' = published, queue' = queue, requests' = requests,
		wasted' = wasted, verifyFinal' = verifyFinal, lost' = lost, unpushed' = unpushed, memoHits' = memoHits,
		repaired' = repaired, askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip,
	}

	// p asks the other peer, with its summary. Today's request also pushes p's whole journal blind.
	action request(p: int): bool = all {
		requests < MAX_REQUESTS,
		requests' = requests + 1,
		queue' = queue.union(Set({ to: other(p), from: p, epoch: epoch.get(p), seen: has.get(p), kind: "ask" })),
		nondet drops = ROWS.powerset().oneOf()
		if (mode == "today") commit(arriveAll(current, other(p), has.get(p), drops, true))
		else all {
			has' = has, memo' = memo, dropped' = dropped, everSent' = everSent,
			lost' = lost, verifyFinal' = verifyFinal, memoHits' = memoHits, repaired' = repaired,
		},
		mode' = mode, epoch' = epoch, published' = published, wasted' = wasted, unpushed' = unpushed,
		askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip,
	}

	// A copy of a published row reaches p again by another route (a gossip relay, a peer's own repair rule):
	// the receiver's memo and index cap what any route costs.
	action stray(p: int, r: int): bool = all {
		requests < MAX_REQUESTS,
		published.contains(r),
		requests' = requests + 1,
		commit(arriveAll(current, p, Set(r), Set(), false)),
		mode' = mode, epoch' = epoch, published' = published, queue' = queue, wasted' = wasted, unpushed' = unpushed,
		askedBack' = askedBack, emptyAnswer' = emptyAnswer, otherEpochSkip' = otherEpochSkip,
	}

	// The answering peer serves one request: re-offers, and (for "ask") asks back.
	action answer(q: Request): bool = all {
		queue.contains(q),
		val responder = q.to
		val requester = q.from
		val journal = has.get(responder)
		val sameEpoch = q.epoch == epoch.get(responder)
		val picks =
			if (mode == "today") journal
			else if (mode == "anchorIgnored" or sameEpoch) journal.exclude(q.seen)
			else Set()
		val delivered = if (mode == "contentMsgId") picks.exclude(everSent.get(requester)) else picks
		val finalHere = picks.filter(r => q.seen.contains(r) or epochOf(r) != q.epoch)
		val owed = journal.filter(r =>
			sameEpoch and epoch.get(requester) == q.epoch and not(q.seen.contains(r)) and not(has.get(requester).contains(r)))
		val omitted = owed.exclude(delivered)
		val lacks = sameEpoch and not(q.seen.subseteq(journal))
		val askBack = q.kind == "ask" and lacks and mode != "today" and mode != "noAskBack"
		nondet drops = ROWS.powerset().oneOf()
		val after = arriveAll(current, requester, delivered, drops, true)
		all {
			commit({ ...after, lost: after.lost + omitted.size() }),
			queue' = queue.exclude(Set(q)).union(
				if (askBack) Set({ to: requester, from: responder, epoch: epoch.get(responder), seen: journal, kind: "reply" })
				else Set()),
			wasted' = wasted + finalHere.size(),
			unpushed' = if (q.kind == "ask" and lacks and mode == "noAskBack") unpushed + 1 else unpushed,
			askedBack' = (askedBack or (q.kind == "reply" and delivered.size() > 0)),
			emptyAnswer' = (emptyAnswer or (sameEpoch and journal.size() > 0 and picks.size() == 0)),
			otherEpochSkip' = (otherEpochSkip or (not(sameEpoch) and journal.size() > 0 and picks.size() == 0)),
		},
		mode' = mode, epoch' = epoch, published' = published, requests' = requests,
	}

	action step = any {
		nondet r = ROWS.oneOf()
		publish(r),
		nondet p = PEERS.oneOf()
		any { advance(p), request(p) },
		nondet p = PEERS.oneOf()
		nondet r = ROWS.oneOf()
		stray(p, r),
		nondet q = queue.oneOf()
		answer(q),
	}

	val noLostRow = lost == 0
	val boundedCopies = wasted == 0
	val receiverCapped = verifyFinal == 0
	val exchangeComplete = unpushed == 0
	val all_ = noLostRow and boundedCopies and receiverCapped and exchangeComplete

	val someTransientRepaired = repaired
	val someMemoHit = memoHits > 0
	val someAskBack = askedBack
	val someEmptyAnswer = emptyAnswer
	val someOtherEpochSkip = otherEpochSkip
}
