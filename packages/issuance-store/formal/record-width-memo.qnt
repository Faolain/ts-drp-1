module recordWidthMemo {
  // The unsigned width helpers (issuance-store retirement.ts unsignedRecordWidth, issuanceRetirementImageBound)
  // charge a record as: the known fields' canonical bytes, plus, per unknown field, its key's canonical
  // width and the charged value width. A key's width and the empty record's width are pure functions of
  // the key and the codec (canonical-key-width.ts), so they are memoized per key; the known fields'
  // bytes are data and are encoded on every call.
  //
  // Rules:
  //   memo    - the fix: per-key width memo (bounded); the empty record and each code-constant known record
  //             (the potential-row entry alternatives) once; a data known record is encoded every call.
  //   preFix  - every call encodes the known record and every unknown key (19c50fe1: +6 per sizing call).
  //   broken  - a tempting wider memo: the whole record width keyed by its unknown key set; it is served
  //             across a different known record (a cached value across a change of input).
  //
  // Invariants:
  //   widthExact     - every returned width is the codec width of the call's actual input (byte-identical);
  //   encodesBounded - total encodes <= distinct fields seen + calls with a non-empty known record + 1 (the
  //                    empty record once): a warm call with an empty known record encodes nothing;
  //   memoBounded    - the key memo never exceeds its bound.
  pure val KEYS = Set("digest", "sourceEpoch", "sources", "exactCanonicalAuthorityBytes", "sourceAuthorities")
  // Known records: 0 is {} (constant width), 1 and 2 are data records of different widths.
  pure val KNOWNS = Set(0, 1, 2, 3)
  // Code-constant known records: 0 is {} and 3 a fixed entry alternative (ISSUANCE_POTENTIAL_ENTRY_ALTERNATIVES).
  pure val CONSTS = Set(0, 3)
  pure val MEMO_BOUND = 5
  pure val VALUE = 9  // the charged width of each unknown field's value

  pure def codecKeyWidth(k: str): int = if (k == "digest") 7 else if (k == "sources") 8 else if (k == "sourceEpoch") 12
    else if (k == "sourceAuthorities") 18 else 29
  pure def codecKnownWidth(known: int): int = if (known == 0) 2 else if (known == 1) 11 else if (known == 2) 23 else 31
  pure def exact(known: int, names: Set[str]): int = names.fold(codecKnownWidth(known), (acc, k) => acc + codecKeyWidth(k) + VALUE)

  var rule: str
  var keyMemo: Set[str]
  var constMemo: Set[int]
  var recordMemo: Set[str] -> int
  var encodes: int
  var seen: Set[str]
  var dataCalls: int
  var lastReturned: int
  var lastExpected: int

  action initWith(r: str): bool = all {
    rule' = r, keyMemo' = Set(), constMemo' = Set(), recordMemo' = Map(), encodes' = 0, seen' = Set(), dataCalls' = 0,
    lastReturned' = 0, lastExpected' = 0,
  }
  action init = initWith("memo")
  action initPreFix = initWith("preFix")
  action initBroken = initWith("broken")

  action call(known: int, names: Set[str]): bool = {
    val expected = exact(known, names)
    val fresh = names.exclude(keyMemo)
    val knownEncodes = if (CONSTS.contains(known) and constMemo.contains(known)) 0 else 1
    all {
      seen' = seen.union(names),
      dataCalls' = dataCalls + (if (CONSTS.contains(known)) 0 else 1),
      lastExpected' = expected,
      rule' = rule,
      if (rule == "memo") all {
        encodes' = encodes + fresh.size() + knownEncodes,
        keyMemo' = if (keyMemo.union(names).size() <= MEMO_BOUND) keyMemo.union(names) else keyMemo,
        constMemo' = if (CONSTS.contains(known)) constMemo.union(Set(known)) else constMemo,
        recordMemo' = recordMemo,
        lastReturned' = expected,
      } else if (rule == "preFix") all {
        encodes' = encodes + names.size() + 1,
        keyMemo' = keyMemo, constMemo' = constMemo, recordMemo' = recordMemo,
        lastReturned' = expected,
      } else all {
        val hit = recordMemo.keys().contains(names)
        all {
          encodes' = encodes + (if (hit) 0 else names.size() + 1),
          recordMemo' = if (hit) recordMemo else recordMemo.put(names, expected),
          lastReturned' = if (hit) recordMemo.get(names) else expected,
          keyMemo' = keyMemo, constMemo' = constMemo,
        }
      },
    }
  }

  action step = {
    nondet known = KNOWNS.oneOf()
    nondet names = KEYS.powerset().oneOf()
    call(known, names)
  }

  val widthExact = lastReturned == lastExpected
  val encodesBounded = encodes <= seen.size() + dataCalls + CONSTS.size()
  val memoBounded = keyMemo.size() <= MEMO_BOUND
  val safety = widthExact and encodesBounded and memoBounded

  // Witnesses (expected to be violated: the state is reachable).
  val reachedWarmEmptyCall = not(encodes > 0 and constMemo.contains(0) and keyMemo.size() >= 2 and lastExpected > 2 + 2 * VALUE)
  val reachedDataCall = dataCalls < 2

  run memoWarmCallEncodesNothingTest = init
    .then(call(0, Set("digest", "sources")))
    .then(call(0, Set("digest", "sources")))
    .expect(encodes == 3 and safety)
  run memoDataRecordStillEncodedTest = init
    .then(call(1, Set("digest")))
    .then(call(2, Set("digest")))
    .expect(encodes == 3 and lastReturned == codecKnownWidth(2) + 7 + VALUE and safety)
  run memoConstantAlternativeOnceTest = init
    .then(call(3, Set("sourceEpoch", "digest")))
    .then(call(3, Set("sourceEpoch", "digest")))
    .expect(encodes == 3 and lastReturned == codecKnownWidth(3) + 12 + 7 + 2 * VALUE and safety)
  run preFixEncodesConstantAlternativeTest = initPreFix
    .then(call(3, Set()))
    .then(call(3, Set()))
    .then(call(3, Set()))
    .expect(encodes == 3 and not(encodesBounded))
  run preFixEncodesEveryKeyTest = initPreFix
    .then(call(0, Set("digest", "sources", "sourceEpoch", "exactCanonicalAuthorityBytes")))
    .then(call(0, Set("digest", "sources", "sourceEpoch", "exactCanonicalAuthorityBytes")))
    .expect(encodes == 10 and not(encodesBounded))
  run brokenServesAcrossKnownChangeTest = initBroken
    .then(call(1, Set("sourceEpoch")))
    .then(call(2, Set("sourceEpoch")))
    .expect(not(widthExact))
}
