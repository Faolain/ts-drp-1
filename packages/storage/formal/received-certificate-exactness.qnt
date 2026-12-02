module receivedCertificateExactness {
  // Track 50 T1 F1b (a): opening a native received-certificate wrapper re-encodes only non-exact bytes.
  //
  // storage/src/snapshot-transfer.ts openReceivedCertificate decodes the stored wrapper bytes and
  // accepts them only in canonical form. Before the fix it proved that by re-encoding the decoded
  // record and comparing bytes, on every open (about 100 opens per steady received turnover pass).
  // The decoder already reports canonical form (decodeCanonicalExactness: an exact result implies
  // re-encoding reproduces the input; anything else keeps the comparison). With the fix an exact
  // input skips the re-encode and a non-exact input always re-encodes. Durable bytes are untrusted
  // (G5): an input may be canonical, decodable but non-canonical (e.g. a leading BOM the decoder
  // strips), or malformed.
  //
  // Abstraction: inputs CANON (canonical), LOOSE (decodes to the same record, not canonical form),
  // BAD (refused by the decoder). decode(CANON) = decode(LOOSE) = REC; encode(REC) = CANON; the
  // decoder reports exact only for CANON (the codec's contract).
  //
  // Properties:
  //   onlyCanonical   - an accepted wrapper is in canonical form (G5).
  //   sameVerdict     - every input gets the original algorithm's verdict.
  //   looseReencodes  - a decodable non-exact input is always re-encoded.
  //   exactNoReencode - an exact input is opened without a re-encode (the golden path).
  //
  // Variants:
  //   init           - the fix: every property holds.
  //   initPreFix     - before the fix (always re-encode): violates exactNoReencode only.
  //   initTrustParse - mutant, never re-encode (trust the parse alone): violates onlyCanonical.
  type Mode = { skipExact: bool, skipAll: bool }
  pure val FIX: Mode = { skipExact: true, skipAll: false }
  pure val PREFIX: Mode = { skipExact: false, skipAll: false }
  pure val TRUST: Mode = { skipExact: true, skipAll: true }
  pure val INPUTS = Set("CANON", "LOOSE", "BAD")

  pure def decodes(b: str): bool = b != "BAD"
  pure def exact(b: str): bool = b == "CANON"
  // encode(decode(b)) == b
  pure def roundTrips(b: str): bool = b == "CANON"
  // The original algorithm: decode, then re-encode and compare.
  pure def reference(b: str): bool = decodes(b) and roundTrips(b)

  var m: Mode
  var input: str
  var opened: bool       // ghost: an open happened
  var accepted: bool
  var reencoded: bool

  action initWith(mo: Mode): bool = all { m' = mo, input' = "CANON", opened' = false, accepted' = false, reencoded' = false }
  action init = initWith(FIX)
  action initPreFix = initWith(PREFIX)
  action initTrustParse = initWith(TRUST)

  action openWrapper(b: str): bool = {
    val skip = decodes(b) and (m.skipAll or (m.skipExact and exact(b)))
    val reenc = decodes(b) and not(skip)
    all {
      m' = m,
      input' = b,
      opened' = true,
      reencoded' = reenc,
      accepted' = (decodes(b) and (if (skip) true else roundTrips(b))),
    }
  }

  action step = { nondet b = INPUTS.oneOf() openWrapper(b) }

  val onlyCanonical = (opened and accepted) implies roundTrips(input)
  val sameVerdict = opened implies (accepted == reference(input))
  val looseReencodes = (opened and decodes(input) and not(exact(input))) implies reencoded
  val exactNoReencode = (opened and exact(input)) implies not(reencoded)
  val safety = onlyCanonical and sameVerdict and looseReencodes and exactNoReencode

  // Witnesses: a loose wrapper is opened (and refused); an exact wrapper is accepted.
  val looseOpened = opened and input == "LOOSE"
  val exactAccepted = opened and accepted and input == "CANON"

  run fixExactTest = init.then(openWrapper("CANON")).then(all { assert(safety and accepted and not(reencoded)), openWrapper("CANON") })
  run fixLooseTest = init.then(openWrapper("LOOSE")).then(all { assert(safety and not(accepted) and reencoded), openWrapper("CANON") })
  run fixBadTest = init.then(openWrapper("BAD")).then(all { assert(safety and not(accepted) and not(reencoded)), openWrapper("CANON") })
  run preFixReencodesTest = initPreFix.then(openWrapper("CANON"))
    .then(all { assert(not(exactNoReencode) and onlyCanonical and sameVerdict), openWrapper("CANON") })
  run trustParseTest = initTrustParse.then(openWrapper("LOOSE"))
    .then(all { assert(not(onlyCanonical) and not(sameVerdict)), openWrapper("CANON") })
}
