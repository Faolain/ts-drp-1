module turnoverPassExactBytes {
  // Track 50 T1 (docs/realtime-latency/tracks/50-turnover-off-close): one member's received turnover
  // pass parses each exact byte string once.
  //
  // A received turnover pass (creator-adoption.ts runReceivedRecoveryTurnoverPass: one sealed census,
  // one reconciliation) runs several steps over the same retained facts (generations, cuts, closed
  // journal scopes, recovery-role certificate): authentication, journal classification, retention
  // step A, the floor fence, step B. Every step reads each fact it relies on from native storage
  // itself (currency, G9/G11), and the bytes are untrusted (G5): they may differ between two reads
  // of the same fact, even inside one pass. Before the fix each read parses its bytes again
  // (tests/received-turnover-pass-exact-bytes-red.test.ts: about 6.0 of 6.4 MB decoded per pass are
  // repeats). With the fix the pass owns one parse memo keyed by the EXACT bytes: a read whose bytes
  // the pass already parsed takes that parse; every read still goes to the store and every check
  // and charge still runs. The memo is the pass's: it is empty when the pass begins and is dropped
  // when it ends, so parsed syntax never survives into another job (creator-snapshot-data.ts
  // createCreatorCanonicalSyntaxReader). Its entries are bounded; a full memo parses normally.
  //
  // Abstraction: facts 0..N-1; ver(f) is the fact's current bytes in the store (a rewrite makes new
  // bytes under the same key). A parse of (f, v) yields exactly (f, v). A memo entry remembers the
  // pass that parsed it.
  //
  // Properties:
  //   exactUse      - every read relies on the parse of exactly the bytes it read (G5).
  //   everyRead     - every use was read from the store in this pass (no currency reuse, G10/G11).
  //   passScoped    - no read takes a parse made by another pass (the reader's "never another job").
  //   memoBounded   - the memo never holds more than CAP entries (G21).
  //   onceParsed    - on the golden path (no rewrite in the pass, memo not full) no exact bytes are
  //                   parsed twice in one pass.
  //
  // Variants:
  //   init          - the fix (pass-scoped memo keyed by exact bytes): every property holds.
  //   initPreFix    - before the fix (no memo): violates onceParsed only.
  //   initById      - mutant, memo keyed by the fact, not its bytes: violates exactUse.
  //   initCrossPass - mutant, memo kept across passes: violates passScoped.
  pure val N = 3          // retained facts a pass relies on
  pure val STEPS = 3      // steps of one pass that each read every fact
  pure val CAP = 5        // memo entries (the bounded-read inventory; >= N so a golden pass never fills it)
  pure val MAXV = 2       // byte versions an adversary can write under one key
  pure val MAX_PASSES = 3

  type Mode = { memo: bool, byId: bool, crossPass: bool }
  pure val FIX: Mode = { memo: true, byId: false, crossPass: false }
  pure val PREFIX: Mode = { memo: false, byId: false, crossPass: false }
  pure val BYID: Mode = { memo: true, byId: true, crossPass: false }
  pure val CROSS: Mode = { memo: true, byId: false, crossPass: true }

  var m: Mode
  var ver: int -> int                 // the store: current bytes version of each fact
  var memo: Set[(int, int, int)]      // (fact, version or -1 for id keys, pass that parsed it)
  var memoVer: int -> int             // id keys: the version the fact's entry was parsed from
  var open: bool                      // a pass is running
  var pass: int                       // passes begun
  var reads: int                      // reads in the running pass
  var parsed: Set[(int, int)]         // ghost: exact bytes parsed in the running pass
  var golden: bool                    // ghost: no rewrite and no memo overflow in the running pass
  var reparsed: bool                    // ghost: some exact bytes were parsed twice in one golden pass
  var lastExact: bool                 // ghost: the last read relied on the parse of the bytes it read
  var lastScoped: bool                // ghost: the last read took no other pass's parse
  var uses: int                       // ghost: reads that relied on a parse in the running pass
  var storeReads: int                 // ghost: store reads in the running pass

  action initWith(mo: Mode): bool = all {
    m' = mo,
    ver' = 0.to(N - 1).mapBy(_ => 0),
    memo' = Set(),
    memoVer' = 0.to(N - 1).mapBy(_ => 0),
    open' = false, pass' = 0, reads' = 0,
    parsed' = Set(), golden' = true, reparsed' = false,
    lastExact' = true, lastScoped' = true, uses' = 0, storeReads' = 0,
  }
  action init = initWith(FIX)
  action initPreFix = initWith(PREFIX)
  action initById = initWith(BYID)
  action initCrossPass = initWith(CROSS)

  action begin = all {
    not(open), pass < MAX_PASSES,
    open' = true, pass' = pass + 1, reads' = 0,
    // The fix's memo is the pass's own: it starts empty. The cross-pass mutant keeps it.
    memo' = if (m.crossPass) memo else Set(),
    parsed' = Set(), golden' = true, uses' = 0, storeReads' = 0,
    m' = m, ver' = ver, memoVer' = memoVer, reparsed' = reparsed, lastExact' = lastExact, lastScoped' = lastScoped,
  }

  action end = all {
    open,
    open' = false,
    memo' = if (m.crossPass) memo else Set(),
    m' = m, ver' = ver, memoVer' = memoVer, pass' = pass, reads' = reads, parsed' = parsed, golden' = golden,
    reparsed' = reparsed, lastExact' = lastExact, lastScoped' = lastScoped, uses' = uses, storeReads' = storeReads,
  }

  // Untrusted durable bytes (G5): a fact's bytes change under the same key, also inside a pass.
  action rewriteFact(f: int): bool = {
    all {
      ver.get(f) < MAXV,
      ver' = ver.set(f, ver.get(f) + 1),
      golden' = false,
      m' = m, memo' = memo, memoVer' = memoVer, open' = open, pass' = pass, reads' = reads, parsed' = parsed,
      reparsed' = reparsed, lastExact' = lastExact, lastScoped' = lastScoped, uses' = uses, storeReads' = storeReads,
    }
  }

  pure def keyOf(mo: Mode, f: int, v: int): int = if (mo.byId) -1 else v

  // One step's read of one fact: read the current bytes from the store, then parse them or take the
  // memo's parse of the same key.
  action readFact(f: int): bool = {
    val v = ver.get(f)
    val k = keyOf(m, f, v)
    val hits = memo.filter(e => e._1 == f and e._2 == k)
    val hit = m.memo and hits.size() > 0
    // The version the relied-on parse came from: a hit uses its entry's (id keys: the recorded one).
    val usedVer = if (not(hit)) v else if (m.byId) memoVer.get(f) else v
    val scoped = not(hit) or hits.forall(e => e._3 == pass)
    val full = memo.size() >= CAP
    val enroll = m.memo and not(hit) and not(full)
    all {
      open, reads < STEPS * N,
      reads' = reads + 1,
      storeReads' = storeReads + 1,
      uses' = uses + 1,
      lastExact' = (usedVer == v),
      lastScoped' = scoped,
      parsed' = if (hit) parsed else parsed.union(Set((f, v))),
      reparsed' = (reparsed or (golden and not(hit) and parsed.contains((f, v)))),
      golden' = (golden and not(m.memo and not(hit) and full)),
      memo' = if (enroll) memo.filter(e => not(e._1 == f and e._2 == k)).union(Set((f, k, pass))) else memo,
      memoVer' = if (enroll) memoVer.set(f, v) else memoVer,
      m' = m, ver' = ver, open' = open, pass' = pass,
    }
  }

  action rewrite = { nondet f = 0.to(N - 1).oneOf() rewriteFact(f) }
  action read = { nondet f = 0.to(N - 1).oneOf() readFact(f) }
  action step = any { begin, end, rewrite, read }

  val exactUse = lastExact
  val everyRead = uses == storeReads
  val passScoped = lastScoped
  val memoBounded = memo.size() <= CAP
  val onceParsed = not(reparsed)
  val safety = exactUse and everyRead and passScoped and memoBounded and onceParsed

  // Witnesses: a pass reads a fact a second time (the case the memo serves), and a rewrite lands
  // inside a pass (the case the exact-byte key protects).
  val secondRead = reads > N
  val rewriteInPass = open and not(golden)

  run fixOnceTest = init.then(begin).then(readFact(0)).then(readFact(1)).then(readFact(0))
    .then(all { assert(safety and parsed.size() == 2 and storeReads == 3), end })
  run fixRewriteInPassTest = init.then(begin).then(readFact(0)).then(rewriteFact(0)).then(readFact(0))
    .then(all { assert(safety and parsed == Set((0, 0), (0, 1))), end })
  run preFixRepeatsTest = initPreFix.then(begin).then(readFact(0)).then(readFact(0))
    .then(all { assert(not(onceParsed) and exactUse and passScoped), end })
  run byIdStaleTest = initById.then(begin).then(readFact(0)).then(rewriteFact(0)).then(readFact(0))
    .then(all { assert(not(exactUse)), end })
  run crossPassTest = initCrossPass.then(begin).then(readFact(0)).then(end).then(begin).then(readFact(0))
    .then(all { assert(not(passScoped) and exactUse), end })
}
