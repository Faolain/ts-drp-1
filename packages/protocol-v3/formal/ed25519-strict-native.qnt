module ed25519StrictNative {
  // E1 (acceptance profile ts-drp-ed25519-acceptance-v2; docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md):
  // protocol-v3 verifies Ed25519 through packages/protocol-v3/src/internal/ed25519-strict-native.ts, which must answer
  // exactly what noble 2.2.0 `ed25519.verify(sig, msg, pub, { zip215: false })` answers (accept, refuse, or throw), with
  // the host's native engine (Node/OpenSSL) as the fast path for honest signatures.
  //
  // Abstraction: a signature is a class of flags. wellFormed (64/32 byte arrays; otherwise noble throws), nonCanonical
  // (y >= p, or x = 0 with the sign bit, for A or R), sHigh (S >= L), smallA (A of small order), onCurve (A and R
  // decode), cofactorless and cofactored (the two verification equations). The cofactorless equation implies the
  // cofactored one; points that do not decode satisfy neither. noble accepts exactly a well-formed, canonical, S < L,
  // not-small-order-A, decodable signature whose cofactored equation holds.
  //
  // The native engine's contract (what the differential corpus evidences for OpenSSL): a native accept implies a
  // well-formed, decodable, S < L signature whose cofactorless equation holds over the raw bytes. Nothing else is
  // assumed: it may accept a small-order A or a leniently decoded non-canonical A, and it may refuse, throw, or be absent
  // for any input.
  //
  // Properties:
  //   agree      - the wrapper's answer is noble's (G3, G26: every peer accepts the same set).
  //   fastAccept - the native path only ever answers accept (a refusal is never trusted).
  //   honestFast - an honest signature the engine accepts is answered on the fast path, without noble's cost.
  //
  // Variants:
  //   init               - the fix: pre-check, native accept, noble for everything else. Every property holds.
  //   initNobleOnly      - before E1 (noble alone): holds agree, violates honestFast.
  //   initNoPrecheck     - mutant, accept on a native accept with no pre-check: violates agree (small-order A).
  //   initTrustRefusal   - mutant, trust a native refusal: violates agree (cofactored-only, or a flaky native refusal).
  type Sig = {
    wellFormed: bool, nonCanonical: bool, sHigh: bool, smallA: bool, onCurve: bool, cofactorless: bool, cofactored: bool
  }
  pure val NATIVE = Set("accept", "refuse", "error", "absent")
  pure val B = Set(true, false)
  pure val HONEST: Sig = {
    wellFormed: true, nonCanonical: false, sHigh: false, smallA: false, onCurve: true, cofactorless: true, cofactored: true
  }

  pure def consistent(s: Sig): bool = and {
    s.cofactorless implies s.cofactored,
    not(s.onCurve) implies (not(s.cofactorless) and not(s.cofactored)),
  }
  pure def nativeAllowed(s: Sig, n: str): bool =
    (n == "accept") implies (s.wellFormed and s.onCurve and not(s.sHigh) and s.cofactorless)
  pure def noble(s: Sig): str =
    if (not(s.wellFormed)) "throw"
    else if (s.nonCanonical or s.sHigh or s.smallA or not(s.onCurve) or not(s.cofactored)) "refuse"
    else "accept"
  pure def precheck(s: Sig): bool = s.nonCanonical or s.sHigh or s.smallA
  pure def honest(s: Sig): bool = s == HONEST

  var mode: str
  var sig: Sig
  var native: str
  var answer: str   // "none" before the first verification
  var path: str     // "none" | "noble" | "pre" | "native" | "nativeRefuse"

  /** The wrapper's (answer, path) in each mode. */
  pure def wrap(m: str, s: Sig, n: str): (str, str) =
    if (m == "nobleOnly" or not(s.wellFormed)) (noble(s), "noble")
    else if (m != "noPrecheck" and precheck(s)) ("refuse", "pre")
    else if (n == "accept") ("accept", "native")
    else if (m == "trustRefusal" and n == "refuse") ("refuse", "nativeRefuse")
    else (noble(s), "noble")

  action initWith(m: str): bool = all { mode' = m, sig' = HONEST, native' = "absent", answer' = "none", path' = "none" }
  action init = initWith("fix")
  action initNobleOnly = initWith("nobleOnly")
  action initNoPrecheck = initWith("noPrecheck")
  action initTrustRefusal = initWith("trustRefusal")

  action verify(s: Sig, n: str): bool = all {
    consistent(s),
    nativeAllowed(s, n),
    val r = wrap(mode, s, n)
    all { answer' = r._1, path' = r._2 },
    mode' = mode,
    sig' = s,
    native' = n,
  }

  action step = {
    nondet wellFormed = B.oneOf()
    nondet nonCanonical = B.oneOf()
    nondet sHigh = B.oneOf()
    nondet smallA = B.oneOf()
    nondet onCurve = B.oneOf()
    nondet cofactorless = B.oneOf()
    nondet cofactored = B.oneOf()
    nondet n = NATIVE.oneOf()
    verify({
      wellFormed: wellFormed, nonCanonical: nonCanonical, sHigh: sHigh, smallA: smallA, onCurve: onCurve,
      cofactorless: cofactorless, cofactored: cofactored
    }, n)
  }

  val verified = answer != "none"
  val agree = verified implies (answer == noble(sig))
  val fastAccept = (path == "native") implies (answer == "accept")
  val honestFast = (verified and honest(sig) and native == "accept") implies (path == "native")
  val safety = agree and fastAccept and honestFast

  // Witnesses: a cofactored-only signature (torsion) is accepted on the noble fallback; a small-order A that the
  // native engine would accept is pre-refused; an honest signature takes the fast path; noble's throw is kept.
  val cofactoredOnlyFallback = verified and sig.cofactored and not(sig.cofactorless) and answer == "accept" and path == "noble"
  val smallAPreRefused = verified and sig.smallA and native == "accept" and path == "pre"
  val honestOnFastPath = verified and honest(sig) and path == "native"
  val malformedThrows = verified and answer == "throw"

  pure val SMALL_A: Sig = { ...HONEST, smallA: true }
  pure val TORSION: Sig = { ...HONEST, cofactorless: false }
  pure val MALFORMED: Sig = { ...HONEST, wellFormed: false }

  run fixHonestFastTest = init.then(verify(HONEST, "accept")).expect(safety and path == "native" and answer == "accept")
  run fixSmallAPreRefusedTest = init.then(verify(SMALL_A, "accept")).expect(safety and path == "pre" and answer == "refuse")
  run fixTorsionFallbackTest = init.then(verify(TORSION, "refuse")).expect(safety and path == "noble" and answer == "accept")
  run fixNativeErrorTest = init.then(verify(HONEST, "error")).expect(safety and path == "noble" and answer == "accept")
  run fixMalformedThrowsTest = init.then(verify(MALFORMED, "absent")).expect(safety and answer == "throw")
  run nobleOnlySlowTest = initNobleOnly.then(verify(HONEST, "accept")).expect(agree and not(honestFast))
  run noPrecheckSplitsTest = initNoPrecheck.then(verify(SMALL_A, "accept")).expect(answer == "accept" and not(agree))
  run trustRefusalTorsionTest = initTrustRefusal.then(verify(TORSION, "refuse")).expect(answer == "refuse" and not(agree))
  run trustRefusalFlakyTest = initTrustRefusal.then(verify(HONEST, "refuse")).expect(answer == "refuse" and not(agree))
}
