// When the native issuance capacity widths may return the whole answer remembered from an earlier call instead of
// running the widths body again (issuance-store/src/retirement.ts issuanceOrdinaryFinishingCapacityWidths; delta Q4b,
// D-Q). After Q4a (issuance-row-width-carry.qnt) a call reuses each unchanged row's facts, but the body still rebuilds
// every phase width, shape and plan resource from them: ~0.4-0.6 ms per call, paid again on every received move although
// a received move leaves the issuing author's census and the call's inputs exactly as they were.
//
// The answer is a deterministic function of the call's whole input: the census rows in order (each row's facts are a
// function of its exact content; Q4a reuses a facts value only for identical content and derives a NEW value
// otherwise), the plans' exact canonical bytes, and every other input field (scope, control, counts, byte bounds, fence
// counts, custody geometry, and which optional fields are present). The remembered answer is keyed by all of it: the
// sequence of facts values per row kind (so order, membership and every row's content), the plans' bytes, and an exact
// encoding of the other fields. It is returned only when every part is equal (the verified-once rule), so any writer,
// any connection and any reopen are sound with no invalidation.
//
// Rows are identities 0..1 with content ABSENT or a small integer; ord is the census order of the two rows; p stands
// for the non-row inputs. answerOf is the body: injective in (rows, ord, p).
//
// Modes:
//   fix           - the implementation: return the remembered answer iff rows, order and inputs all equal its key.
//   full          - the pre-fix rule: every call runs the body. Sound; violates workBounded.
//   paramsIgnored - broken: the key omits the non-row inputs: violates answerSound.
//   orderIgnored  - broken: the key compares the rows as a set, not in census order: violates answerSound.
//   presenceKeyed - broken: the key compares which rows are present, not their content: violates answerSound.
//
// Invariants:
//   answerSound - every call's answer equals the body over the committed rows, order and inputs;
//   workBounded - a call runs the body only when its input differs from the remembered key (or none is remembered).
module issuanceWidthsAnswerCarry {
  pure val ABSENT = -1
  pure val NONE = -1
  pure val IDS = Set(0, 1)
  pure val MAX_WRITES = 5
  pure val MAX_QUOTES = 4

  pure def answerOf(r0: int, r1: int, ord: int, p: int): int = (((r0 + 2) * 5 + (r1 + 2)) * 2 + ord) * 2 + p

  var mode: str
  var committed: int -> int  // each identity's committed content (ABSENT when not retained)
  var ord: int               // census order: 0 = (row 0, row 1), 1 = (row 1, row 0)
  var p: int                 // the call's non-row inputs
  var held: bool             // whether an answer is remembered
  var keyRows: int -> int    // the remembered key: rows' content, order and inputs
  var keyOrd: int
  var keyP: int
  var answer: int            // the remembered answer
  var writes: int
  var quotes: int
  var sound: bool
  var bounded: bool

  action initWith(m: str): bool = all {
    mode' = m, committed' = IDS.mapBy(i => if (i == 0) 0 else ABSENT), ord' = 0, p' = 0, held' = false,
    keyRows' = IDS.mapBy(i => NONE), keyOrd' = NONE, keyP' = NONE, answer' = NONE, writes' = 0, quotes' = 0,
    sound' = true, bounded' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initParamsIgnored = initWith("paramsIgnored")
  action initOrderIgnored = initWith("orderIgnored")
  action initPresenceKeyed = initWith("presenceKeyed")

  action unchangedMemo = all {
    held' = held, keyRows' = keyRows, keyOrd' = keyOrd, keyP' = keyP, answer' = answer, mode' = mode,
    quotes' = quotes, sound' = sound, bounded' = bounded,
  }
  // Any committed write by any connection or process (ABSENT drains the row). The memo is not told.
  action commit(i: int, c: int): bool = all {
    writes < MAX_WRITES, committed.get(i) != c, committed' = committed.set(i, c), ord' = ord, p' = p,
    writes' = writes + 1, unchangedMemo,
  }
  // The census arrives in another order (a different read plan or a new author sorting first).
  action reorder = all {
    writes < MAX_WRITES, ord' = 1 - ord, committed' = committed, p' = p, writes' = writes + 1, unchangedMemo,
  }
  // The caller's other inputs change (a fence count, custody geometry, control revision, an optional field).
  action setInputs = all {
    writes < MAX_WRITES, p' = 1 - p, committed' = committed, ord' = ord, writes' = writes + 1, unchangedMemo,
  }
  // A reopen or restart forgets the remembered answer.
  action reopen = all {
    writes < MAX_WRITES, held' = false, keyRows' = IDS.mapBy(i => NONE), keyOrd' = NONE, keyP' = NONE, answer' = NONE,
    writes' = writes + 1, mode' = mode, committed' = committed, ord' = ord, p' = p, quotes' = quotes, sound' = sound,
    bounded' = bounded,
  }

  pure def presence(c: int): int = if (c == ABSENT) 0 else 1
  // Whether the remembered key answers this call, per mode.
  def hit: bool =
    held and (
      if (mode == "full") false
      else if (mode == "paramsIgnored") (keyRows == committed and keyOrd == ord)
      else if (mode == "orderIgnored") (keyRows == committed and keyP == p)
      else if (mode == "presenceKeyed")
        (IDS.forall(i => presence(keyRows.get(i)) == presence(committed.get(i))) and keyOrd == ord and keyP == p)
      else (keyRows == committed and keyOrd == ord and keyP == p))
  def sameInput: bool = held and keyRows == committed and keyOrd == ord and keyP == p

  action quote = all {
    quotes < MAX_QUOTES,
    val reference = answerOf(committed.get(0), committed.get(1), ord, p)
    val given = if (hit) answer else reference
    all {
      sound' = (sound and given == reference),
      bounded' = (bounded and (hit or not(sameInput))),
      held' = true,
      keyRows' = if (hit) keyRows else committed,
      keyOrd' = if (hit) keyOrd else ord,
      keyP' = if (hit) keyP else p,
      answer' = given,
      quotes' = quotes + 1,
      mode' = mode, committed' = committed, ord' = ord, p' = p, writes' = writes,
    },
  }
  action stutter = all {
    committed' = committed, ord' = ord, p' = p, writes' = writes, unchangedMemo,
  }
  action step = any {
    { nondet i = IDS.oneOf() nondet c = Set(ABSENT, 0, 1, 2).oneOf() commit(i, c) },
    reorder,
    setInputs,
    reopen,
    quote,
    stutter,
  }

  val answerSound = sound
  val workBounded = bounded
  val safety = answerSound

  run fixUnchangedReturnsRememberedTest = init.then(quote).then(quote).expect(answerSound and workBounded)
  run fixRowChangeRecomputesTest = init.then(quote).then(commit(0, 2)).then(commit(1, 1)).then(quote)
    .expect(answerSound and workBounded)
  run fixInputsReorderReopenTest = init.then(quote).then(setInputs).then(quote).then(reorder).then(quote).then(reopen)
    .then(quote).expect(answerSound and workBounded)
  run fullRunsBodyEveryCallTest = initFull.then(quote).then(quote).expect(answerSound and not(workBounded))
  run paramsIgnoredAfterInputChangeTest = initParamsIgnored.then(quote).then(setInputs).then(quote)
    .expect(not(answerSound))
  run orderIgnoredAfterReorderTest = initOrderIgnored.then(commit(1, 1)).then(quote).then(reorder).then(quote)
    .expect(not(answerSound))
  run presenceKeyedAfterContentChangeTest = initPresenceKeyed.then(quote).then(commit(0, 2)).then(quote)
    .expect(not(answerSound))
}
