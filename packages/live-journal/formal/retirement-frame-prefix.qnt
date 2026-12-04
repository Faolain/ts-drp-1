module retirementFramePrefix {
  // Prefix check memo of journalRetirementImageOfCapturedFrames
  // (packages/live-journal/src/retirement.ts), delta program S4, decision row 128.
  //
  // The image of a subset of one capture's frames is assembled from each frame's
  // own row syntax. Each frame must BEGIN with the encoder's bytes of
  // [table, key]; the check encodes that prefix and compares it with the frame's
  // first bytes. A source-bound append splices two new frames into the verified
  // preimage's frames, so without a memo every retained frame is re-encoded on
  // every append (O(journal) encodes per move).
  //
  // The memo remembers, per frame object, the (table, key) it last PASSED
  // against and the prefix bytes that check encoded (a failing check leaves it). A later check of the SAME
  // frame object against an EQUAL (table, key) of primitive values reuses those
  // prefix bytes and compares them with the frame's CURRENT first bytes, without
  // encoding. Frames are mutable byte arrays, so the byte comparison is what
  // keeps the answer exact if a caller changed a frame after its first check.
  //
  // Abstraction: KEYS stand for (table, key) values; a frame's first bytes are
  // `lead(f)`, which is either some key's encoded prefix (that key) or GARBAGE.
  // `encode(k) == k`. The full check of (f, k) is lead(f) == k.
  //
  // Three memos observe every check side by side:
  //  - exact:    key equal AND cached prefix == current lead   -> SOUND
  //  - identity: a cached frame passes again with its key, without
  //              comparing bytes                                -> BROKEN
  //  - keyless:  a cached frame passes for ANY key whose check
  //              compares the cached prefix with its lead       -> BROKEN
  // and `none` (pre-fix: no memo) re-encodes every frame on every check.
  pure val FRAMES = Set(0, 1, 2)
  pure val KEYS = Set(0, 1, 2)
  pure val GARBAGE = 9
  type Cached = {present: bool, key: int, prefix: int}
  pure val NONE: Cached = {present: false, key: 0, prefix: 0}

  var lead: int -> int
  var exactMemo: int -> Cached
  var identityMemo: int -> Cached
  var keylessMemo: int -> Cached
  var noneEncodes: int
  // Frames that passed a full check against a key and were not rewritten since.
  var passed: int -> Cached
  // The last check: frame, key, and each memo's answer and whether it encoded.
  var last: {checked: bool, recheck: bool, frame: int, key: int, full: bool,
    exact: bool, exactEncoded: bool, identity: bool, keyless: bool, noneEncoded: bool}

  pure def fullCheck(leads: int -> int, f: int, k: int): bool = leads.get(f) == k

  // One memo's answer for (f, k): [answer, encoded, memo after].
  pure def exactAnswer(m: int -> Cached, leads: int -> int, f: int, k: int): (bool, bool, int -> Cached) = {
    val c = m.get(f)
    if (c.present and c.key == k) (leads.get(f) == c.prefix, false, m)
    else if (leads.get(f) == k) (true, true, m.set(f, {present: true, key: k, prefix: k}))
    else (false, true, m)
  }
  pure def identityAnswer(m: int -> Cached, leads: int -> int, f: int, k: int): (bool, int -> Cached) = {
    val c = m.get(f)
    if (c.present and c.key == k) (true, m)
    else if (leads.get(f) == k) (true, m.set(f, {present: true, key: k, prefix: k}))
    else (false, m)
  }
  pure def keylessAnswer(m: int -> Cached, leads: int -> int, f: int, k: int): (bool, int -> Cached) = {
    val c = m.get(f)
    if (c.present) (leads.get(f) == c.prefix, m)
    else (leads.get(f) == k, m.set(f, {present: true, key: k, prefix: k}))
  }

  action init = all {
    lead' = FRAMES.mapBy(f => f),
    exactMemo' = FRAMES.mapBy(_ => NONE),
    identityMemo' = FRAMES.mapBy(_ => NONE),
    keylessMemo' = FRAMES.mapBy(_ => NONE),
    noneEncodes' = 0,
    passed' = FRAMES.mapBy(_ => NONE),
    last' = {checked: false, recheck: false, frame: 0, key: 0, full: false,
      exact: false, exactEncoded: false, identity: false, keyless: false, noneEncoded: false},
  }

  action check(f: int, k: int): bool = {
    val e = exactAnswer(exactMemo, lead, f, k)
    val i = identityAnswer(identityMemo, lead, f, k)
    val n = keylessAnswer(keylessMemo, lead, f, k)
    all {
      exactMemo' = e._3,
      identityMemo' = i._2,
      keylessMemo' = n._2,
      noneEncodes' = noneEncodes + 1,
      lead' = lead,
      passed' = if (fullCheck(lead, f, k)) passed.set(f, {present: true, key: k, prefix: k}) else passed,
      last' = {checked: true, recheck: passed.get(f).present and passed.get(f).key == k,
        frame: f, key: k, full: fullCheck(lead, f, k),
        exact: e._1, exactEncoded: e._2, identity: i._1, keyless: n._1, noneEncoded: true},
    }
  }

  // A caller rewrites a frame's first bytes after it was checked.
  action mutate(f: int, written: int): bool = all {
    lead' = lead.set(f, written),
    exactMemo' = exactMemo, identityMemo' = identityMemo, keylessMemo' = keylessMemo,
    noneEncodes' = noneEncodes,
    passed' = passed.set(f, NONE),
    last' = last.with("checked", false),
  }

  action step = any {
    nondet f = FRAMES.oneOf()
    nondet k = KEYS.oneOf()
    check(f, k),
    nondet f = FRAMES.oneOf()
    nondet written = KEYS.union(Set(GARBAGE)).oneOf()
    mutate(f, written),
  }

  // The implementation answers exactly the full check.
  val exactIsFull = last.checked implies last.exact == last.full
  val identityIsFull = last.checked implies last.identity == last.full
  val keylessIsFull = last.checked implies last.keyless == last.full
  // A frame re-checked, unchanged, against the key it passed with encodes nothing.
  val exactRecheckFree = last.checked and last.recheck implies not(last.exactEncoded)
  val noneRecheckFree = last.checked and last.recheck implies not(last.noneEncoded)
  val safety = exactIsFull and exactRecheckFree

  // Witnesses (expected to be violated by simulation: the states are reachable).
  val reachedMemoHit = not(last.checked and not(last.exactEncoded))
  val reachedMutatedRefusal = not(last.checked and not(last.exactEncoded) and not(last.exact))

  run recheckIsFreeTest = init.then(check(1, 1)).then(check(1, 1))
    .expect(last.exact and not(last.exactEncoded) and last.noneEncoded and noneEncodes == 2)
  run mutatedFrameRefusedTest = init.then(check(1, 1)).then(mutate(1, GARBAGE)).then(check(1, 1))
    .expect(not(last.exact) and not(last.full) and not(last.exactEncoded))
  run otherKeyEncodesTest = init.then(check(1, 1)).then(check(1, 2))
    .expect(not(last.exact) and last.exactEncoded and exactMemo.get(1).key == 1)
  run identityMemoBrokenTest = init.then(check(1, 1)).then(mutate(1, GARBAGE)).then(check(1, 1))
    .expect(last.identity and not(last.full))
  run keylessMemoBrokenTest = init.then(check(1, 1)).then(mutate(1, 2)).then(check(1, 2))
    .expect(not(last.keyless) and last.full)
  run noMemoReencodesTest = init.then(check(0, 0)).then(check(0, 0)).then(check(0, 0))
    .expect(noneEncodes == 3 and last.noneEncoded and not(last.exactEncoded))
}
