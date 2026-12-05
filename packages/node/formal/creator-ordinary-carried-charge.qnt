// When an ordinary creator quote may pay its source's known material from a carried charge plan instead of
// charging every carrier into its fresh book again (packages/node/src/internal/creator-closed-rollback-data.ts,
// acquireCreatorOrdinaryIssuanceMaintenanceProof, the known-material stage; delta Q3, D-Q, owner G22 reading
// 2026-12-04). Every ordinary quote opens a fresh book holding the current AHE union (the reader's blobs) and the
// journal control encoding, then charges each of the source's known carriers into it with its uses (protected, native
// reader refs, snapshot scopes). The book's charge() finds an equal entry by scanning the whole book and comparing
// bytes, so the stage costs carriers x book size on every move (~125 carriers, ~8000 scans, ~550 byte compares, ~1
// ms at mature epochs), though the carriers are the source's immutable detached syntax and only the control changes.
//
// The carried plan is built once per source, from the plan's OWN private copies of the carriers (so no index is ever
// built over borrowed, mutable bytes): for each carrier its exact length, the earlier carrier it equals, and the
// source blob it equals. A quote then enrols the plan in one pass: a carrier equal to a reader blob merges its uses
// into that blob's entry (through the quote's own exact blob correspondence, sameSourceReader), one equal to this
// quote's control merges into the control's entry (an exact compare against the plan's private copies of that
// length), one equal to an earlier carrier merges into that carrier's entry, and the rest are pushed with their uses;
// the book pays the summed length of the pushed carriers. Each fresh book still pays the full amount (G22: the same
// amount from the carried byte length of an immutable, content-bound carrier; no refund).
//
// Uses: protected, one native reader ref (ref) and one snapshot scope (scope); each use holds the ref or scope or not,
// and a merge adds what the entry lacks (or). The one-ref/one-scope domain is the book's dedupe law in miniature: a
// second equal ref or scope adds nothing, exactly as the set union over {ref 0} and {scope 0} did; booleans keep
// Apalache's encoding small.
//
// Contents are small integers: 0 and 1 have length 1, 2 and 3 length 2 (equal length is never identity), DETACHED
// has length 0 (a detached or shrunk buffer). Two carriers, two source blobs; the reader returns the source blobs in
// either order (a quote whose reader differs is refused upstream by sameSourceReader in every mode).
//
// Modes:
//   fix            - the implementation: plan over private copies; per quote overlap with the reader blobs and the
//                    control, merge of every use, pushed carriers paid by their length.
//   full           - the pre-fix rule: every quote charges every carrier again. Sound; violates workBounded.
//   mutableCarrier - broken: the plan indexes the source's borrowed carrier objects; a later write to one reaches the
//                    book while the plan's dedupe facts stay old: violates quoteSound.
//   staleLength    - broken: the amount and entries carried from the previous quote's book are reused while the
//                    source is unchanged, though this quote's control encoding (its bytes and length) differs:
//                    violates quoteSound.
//   missedDedupe   - broken: every carrier is pushed and paid, even one equal to a reader blob, the control or an
//                    earlier carrier: violates quoteSound (amount too high, duplicate entries).
//   skippedUses    - broken: an overlapping carrier is deduplicated but its uses are not merged into the entry it
//                    equals (no protected promotion, native reader ref or snapshot scope): violates quoteSound.
//
// Invariants:
//   quoteSound   - every answered quote's book (each entry's bytes, protected flag, refs and scopes, in book order)
//                  and its charged amount equal the full recomputation over the source's captured carriers;
//   amountEqual  - the charged amount alone equals the full recomputation's (G22: the same full amount);
//   workBounded  - full recomputations never exceed the sources created (one exact dedupe per plan).
//
// Depth: newSource is bounded by MAX_SOURCES (2), quote by MAX_QUOTES (4) and write by MAX_WRITES (1), so every behaviour
// reaches its last state within 7 non-stutter steps (the diameter). The verify proves inductiveSafety (below), which
// holds at every depth; a bounded 12-step unrolling did not finish in 4 h (6 steps: 345-867 s). The nightly hold simulation (5000 x 20) takes ~950 s on a boat box (2026-12-04), so it names its own timeout.
module creatorOrdinaryCarriedCharge {
  type Use = { prot: bool, ref: bool, scope: bool }
  type Entry = { v: int, prot: bool, ref: bool, scope: bool }

  pure val NONE = -1
  pure val DETACHED = 4
  pure val CONTENTS = Set(0, 1, 2, 3)
  pure val CONTROLS = Set(NONE, 0, 1, 2, 3)
  pure val MAX_SOURCES = 2
  pure val MAX_QUOTES = 4
  pure val MAX_WRITES = 1

  pure def len(v: int): int = if (v == DETACHED) 0 else if (v < 2) 1 else 2

  // A book is a fixed-capacity function (2 blobs + control + 2 carriers) with its length: every fold below runs over a
  // constant range, the encoding Apalache checks at depth 12 (a variable-length List with append/replaceAt did not).
  pure val CAP = 5
  pure val EMPTY: Entry = { v: NONE, prot: false, ref: false, scope: false }
  type Book = { n: int, e: int -> Entry }
  pure val NO_BOOK: Book = { n: 0, e: range(0, CAP).foldl(Map(), (m, k) => m.put(k, EMPTY)) }

  pure def firstEntry(book: Book, v: int): int =
    range(0, CAP).foldl(NONE, (f, k) => if ((f == NONE) and (k < book.n) and (book.e.get(k).v == v)) k else f)
  pure def firstInt(values: List[int], v: int): int =
    range(0, NC).foldl(NONE, (f, k) => if ((f == NONE) and (values[k] == v)) k else f)
  pure def push(book: Book, entry: Entry): Book = { n: book.n + 1, e: book.e.set(book.n, entry) }
  pure def update(book: Book, k: int, entry: Entry): Book = { n: book.n, e: book.e.set(k, entry) }

  pure def mergeUse(e: Entry, u: Use): Entry =
    { v: e.v, prot: (e.prot or u.prot), ref: (e.ref or u.ref), scope: (e.scope or u.scope) }

  // The book's charge(): an equal entry (equal length AND equal bytes) takes the use; otherwise a new entry.
  pure def chargeOne(book: Book, v: int, u: Use): Book =
    val k = firstEntry(book, v)
    if (k == NONE) push(book, { v: v, prot: u.prot, ref: u.ref, scope: u.scope })
    else update(book, k, mergeUse(book.e.get(k), u))

  pure val OBS: Use = { prot: false, ref: false, scope: false }

  pure val NC = 2   // carriers per source (and blobs per source)

  // A fresh book: the reader's blobs (protected), then the journal control as an observation.
  pure def initialBook(blobs: List[int], control: int): Book =
    val b = range(0, NC).foldl(NO_BOOK, (acc, k) => push(acc, { v: blobs[k], prot: true, ref: false, scope: false }))
    if (control == NONE) b else chargeOne(b, control, OBS)

  pure def fullBook(blobs: List[int], control: int, cv: List[int], cu: List[Use]): Book =
    range(0, NC).foldl(initialBook(blobs, control), (acc, k) => chargeOne(acc, cv[k], cu[k]))

  pure def charged(book: Book): int = range(0, CAP).foldl(0, (t, k) => if (k < book.n) t + len(book.e.get(k).v) else t)

  // The plan's dedupe facts, computed once from the carriers it indexes.
  pure def planFirst(pv: List[int]): List[int] = List(NONE, if (pv[1] == pv[0]) 0 else NONE)
  pure def planBlob(pv: List[int], blobs: List[int]): List[int] = List(firstInt(blobs, pv[0]), firstInt(blobs, pv[1]))

  // The first reader blob whose proven source blob has source blob k's bytes.
  pure def readerOf(rb: List[int], sb: List[int], matched: List[int], k: int): int =
    range(0, NC).foldl(NONE, (acc, j) =>
      if ((acc == NONE) and (matched[j] != NONE) and (sb[matched[j]] == sb[k])) j else acc)

  // One quote's carried enrolment. bv: the bytes the book holds for each carrier (the plan's copies in fix mode).
  pure def carriedBook(m: str, rb: List[int], sb: List[int], control: int, bv: List[int], cu: List[Use],
      pFirst: List[int], pBlob: List[int], pCtl: List[int]): Book =
    val book0 = initialBook(rb, control)
    val ctlIdx = if (control == NONE) NONE else firstEntry(book0, control)
    // sameSourceReader's exact correspondence: reader blob j equals source blob matched[j].
    val matched = List(firstInt(sb, rb[0]), firstInt(sb, rb[1]))
    // at0: the entry carrier 0 landed on (the only earlier carrier a carrier can equal with two carriers).
    val r = range(0, NC).foldl({ book: book0, at0: NONE }, (st, i) =>
      val tgt =
        if (m == "missedDedupe") NONE
        else if ((pBlob[i] != NONE) and (readerOf(rb, sb, matched, pBlob[i]) != NONE)) readerOf(rb, sb, matched, pBlob[i])
        else if ((ctlIdx != NONE) and (pCtl[i] == control)) ctlIdx
        else if (pFirst[i] != NONE) st.at0
        else NONE
      val landed = if (tgt == NONE) st.book.n else tgt
      { book: if (tgt == NONE) push(st.book, { v: bv[i], prot: cu[i].prot, ref: cu[i].ref, scope: cu[i].scope })
          else update(st.book, tgt, if (m == "skippedUses") st.book.e.get(tgt) else mergeUse(st.book.e.get(tgt), cu[i])),
        at0: if (i == 0) landed else st.at0 })
    r.book

  var mode: str
  var captured: List[int]     // the source's carriers as captured and authenticated (immutable syntax)
  var borrowed: List[int]     // the source's carrier objects as some holder can write them
  var uses: List[Use]
  var sourceBlobs: List[int]
  var sources: int
  var planCopy: List[int]     // fix: the plan's private copies; mutableCarrier: unused (it reads borrowed)
  var pFirst: List[int]
  var pBlob: List[int]
  var lastBook: Book   // staleLength: the previous quote's book on this source
  var lastValid: bool
  var quotes: int
  var writes: int
  var fullRuns: int
  var sound: bool
  var amountOk: bool

  action initWith(m: str): bool = all {
    mode' = m, captured' = List(0, 2), borrowed' = List(0, 2),
    uses' = List({ prot: true, ref: false, scope: false }, { prot: false, ref: true, scope: false }),
    sourceBlobs' = List(0, 3), sources' = 1, planCopy' = List(0, 2),
    pFirst' = planFirst(List(0, 2)), pBlob' = planBlob(List(0, 2), List(0, 3)),
    lastBook' = NO_BOOK, lastValid' = false, quotes' = 0, writes' = 0,
    fullRuns' = if (m == "full") 0 else 1, sound' = true, amountOk' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initMutableCarrier = initWith("mutableCarrier")
  action initStaleLength = initWith("staleLength")
  action initMissedDedupe = initWith("missedDedupe")
  action initSkippedUses = initWith("skippedUses")

  // A new source capture (cold or readiness rebase): new carriers, uses and blobs; a new plan.
  action newSourceWith(c0: int, c1: int, u0: Use, u1: Use, b0: int, b1: int): bool = all {
    sources < MAX_SOURCES,
    captured' = List(c0, c1), borrowed' = List(c0, c1), uses' = List(u0, u1), sourceBlobs' = List(b0, b1),
    planCopy' = List(c0, c1), pFirst' = planFirst(List(c0, c1)), pBlob' = planBlob(List(c0, c1), List(b0, b1)),
    sources' = sources + 1, fullRuns' = if (mode == "full") fullRuns else fullRuns + 1,
    lastValid' = false, lastBook' = lastBook,
    mode' = mode, quotes' = quotes, writes' = writes, sound' = sound, amountOk' = amountOk,
  }
  action newSource = {
    nondet c0 = CONTENTS.oneOf() nondet c1 = CONTENTS.oneOf()
    nondet b0 = CONTENTS.oneOf() nondet b1 = CONTENTS.oneOf()
    nondet p0 = Set(true, false).oneOf() nondet p1 = Set(true, false).oneOf()
    nondet r0 = Set(true, false).oneOf() nondet r1 = Set(true, false).oneOf()
    nondet s0 = Set(true, false).oneOf() nondet s1 = Set(true, false).oneOf()
    newSourceWith(c0, c1, { prot: p0, ref: r0, scope: s0 }, { prot: p1, ref: r1, scope: s1 }, b0, b1)
  }

  // Someone writes one of the source's borrowed carrier objects (a new content, or a detached buffer).
  action writeCarrier(i: int, v: int): bool = all {
    writes < MAX_WRITES,
    borrowed' = borrowed.replaceAt(i, v), writes' = writes + 1,
    mode' = mode, captured' = captured, uses' = uses, sourceBlobs' = sourceBlobs, sources' = sources,
    planCopy' = planCopy, pFirst' = pFirst, pBlob' = pBlob, lastBook' = lastBook, lastValid' = lastValid,
    quotes' = quotes, fullRuns' = fullRuns, sound' = sound, amountOk' = amountOk,
  }
  action write = { nondet i = Set(0, 1).oneOf() nondet v = Set(0, 1, 2, 3, DETACHED).oneOf() writeCarrier(i, v) }

  // One ordinary quote: the reader returns the source blobs (reversed or not) and this move's journal control.
  action quoteWith(control: int, reversed: bool): bool = all {
    quotes < MAX_QUOTES,
    val rb = if (reversed) List(sourceBlobs[1], sourceBlobs[0]) else sourceBlobs
    val reference = fullBook(rb, control, captured, uses)
    val bv = if (mode == "mutableCarrier") borrowed else planCopy
    val answer =
      if (mode == "full") fullBook(rb, control, captured, uses)
      else if ((mode == "staleLength") and lastValid) lastBook
      else carriedBook(mode, rb, sourceBlobs, control, bv, uses, pFirst, pBlob, bv)
    all {
      quotes' = quotes + 1,
      fullRuns' = if (mode == "full") fullRuns + 1 else fullRuns,
      sound' = (sound and (answer == reference) and (charged(answer) == charged(reference))),
      amountOk' = (amountOk and (charged(answer) == charged(reference))),
      // Only staleLength reads a previous book; every other mode keeps none (so fix mode's state is the plan alone).
      lastBook' = if (mode == "staleLength") answer else lastBook, lastValid' = true,
      mode' = mode, captured' = captured, borrowed' = borrowed, uses' = uses, sourceBlobs' = sourceBlobs,
      sources' = sources, planCopy' = planCopy, pFirst' = pFirst, pBlob' = pBlob, writes' = writes,
    },
  }
  action quote = { nondet c = CONTROLS.oneOf() nondet r = Set(true, false).oneOf() quoteWith(c, r) }

  action stutter = all {
    mode' = mode, captured' = captured, borrowed' = borrowed, uses' = uses, sourceBlobs' = sourceBlobs,
    sources' = sources, planCopy' = planCopy, pFirst' = pFirst, pBlob' = pBlob, lastBook' = lastBook,
    lastValid' = lastValid, quotes' = quotes, writes' = writes, fullRuns' = fullRuns, sound' = sound,
    amountOk' = amountOk,
  }

  action step = any { newSource, write, quote, stutter }

  val quoteSound = sound
  val amountEqual = amountOk
  val workBounded = fullRuns <= sources
  val safety = quoteSound and amountEqual

  // Inductive invariant (fix mode): every state it admits satisfies safety and workBounded, init establishes it and
  // every step preserves it, so the carried quote equals the full recomputation at EVERY depth (Apalache checks one
  // step from an arbitrary admitted state; this replaces a bounded unrolling, which did not finish at 12 steps).
  // The plan's facts are functions of the captured carriers and source blobs; the borrowed carriers are arbitrary.
  // In Apalache's assignment form (each variable drawn from a set or equated to a function of drawn ones).
  pure def pairsOf(domain: Set[int]): Set[List[int]] = tuples(domain, domain).map(t => List(t._1, t._2))
  pure val USES: Set[Use] = tuples(Bool, Bool, Bool).map(t => { prot: t._1, ref: t._2, scope: t._3 })
  // inductiveFor(m) admits the same states in mode m. For every mutant mode the inductive step FAILS (the invariant is
  // not vacuous): a mutant's quote from an admitted state answers differently from the full recomputation.
  def inductiveFor(m: str): bool = all {
    mode == m,
    captured.in(pairsOf(CONTENTS)), borrowed.in(pairsOf(CONTENTS.union(Set(DETACHED)))), sourceBlobs.in(pairsOf(CONTENTS)),
    uses.in(tuples(USES, USES).map(t => List(t._1, t._2))),
    planCopy == captured, pFirst == planFirst(captured), pBlob == planBlob(captured, sourceBlobs),
    sources.in(1.to(MAX_SOURCES)), fullRuns == sources, quotes.in(0.to(MAX_QUOTES)), writes.in(0.to(MAX_WRITES)),
    lastBook == NO_BOOK, lastValid.in(Bool),
    sound == true, amountOk == true,
  }
  val inductiveSafety = inductiveFor("fix")
  val inductiveMutableCarrier = inductiveFor("mutableCarrier")
  val inductiveStaleLength = inductiveFor("staleLength")
  val inductiveMissedDedupe = inductiveFor("missedDedupe")
  val inductiveSkippedUses = inductiveFor("skippedUses")
  // The answer a quote with this control and reader order would give from the current state (tests).
  def answerNow(control: int, reversed: bool): Book =
    val rb = if (reversed) List(sourceBlobs[1], sourceBlobs[0]) else sourceBlobs
    val bv = if (mode == "mutableCarrier") borrowed else planCopy
    carriedBook(mode, rb, sourceBlobs, control, bv, uses, pFirst, pBlob, bv)

  // The initial source: carrier 0 equals source blob 0 (protected), carrier 1 (length 2) is an observation with a
  // native reader ref; source blob 1 has carrier 1's length but different bytes.
  run fixOverlapWithBlobTest = init.then(quoteWith(NONE, false))
    .expect(quoteSound and amountEqual and (charged(answerNow(NONE, false)) == 5) and (answerNow(NONE, false).n == 3))
  run fixReversedReaderTest = init.then(quoteWith(NONE, true)).expect(quoteSound and amountEqual)
  run fixControlEqualsCarrierTest = init.then(quoteWith(2, false))
    .expect(quoteSound and amountEqual and (answerNow(2, false).n == 3) and answerNow(2, false).e.get(2).ref)
  run fixControlChangesTest = init.then(quoteWith(1, false)).then(quoteWith(2, true)).then(quoteWith(NONE, false))
    .expect(quoteSound and amountEqual and workBounded)
  run fixWriteDoesNotReachPlanTest = init.then(writeCarrier(1, DETACHED)).then(quoteWith(NONE, false))
    .expect(quoteSound and amountEqual)
  run fixDuplicateCarriersTest = init
    .then(newSourceWith(2, 2, { prot: false, ref: true, scope: false }, { prot: true, ref: false, scope: true }, 1, 1))
    .then(quoteWith(2, true))
    .expect(quoteSound and amountEqual and workBounded)
  run fullPaysEveryQuoteTest = initFull.then(quoteWith(NONE, false)).then(quoteWith(1, false))
    .expect(quoteSound and not(workBounded))
  run mutableCarrierWriteReachesBookTest = initMutableCarrier.then(writeCarrier(1, DETACHED)).then(quoteWith(NONE, false))
    .expect(not(quoteSound) and not(amountEqual))
  run staleLengthAcrossControlTest = initStaleLength.then(quoteWith(NONE, false)).then(quoteWith(1, false))
    .expect(not(quoteSound) and not(amountEqual))
  run missedDedupeOverpaysTest = initMissedDedupe.then(quoteWith(NONE, false))
    .expect(not(quoteSound) and not(amountEqual))
  run skippedUsesLosesRefTest = initSkippedUses.then(quoteWith(2, false))
    .expect(not(quoteSound) and amountEqual)
}
