// MODEL (perf/codec-decode-alloc): the creator syntax reader skips its canonical-record re-encode only when the
// entry's own decode proved default-limit canonicality.
//
// Facts taken from the code:
//   - createCreatorCanonicalSyntaxReader (packages/node/src/internal/creator-snapshot-data.ts) captures each
//     distinct input's bytes privately and decodes the capture once; every later read compares the supplied
//     bytes with the capture byte for byte and decodes afresh when they differ (a mutable wrapper rewritten in
//     place is a new entry).
//   - Its canonical-record reads (canonicalSelection, record, snapshot) check an entry once (recordChecked):
//     the decoded value must be a whole object and canonical. The original rule re-encodes the value and
//     compares bytes (canonicalCreatorDataRecord's decode-encode-compare).
//   - decodeCanonicalExactness (packages/canonical) decodes the same value with the same limits and errors and
//     reports `exact` = true only when re-encoding the untouched value with default limits is guaranteed to
//     reproduce the input; `false` means unknown (a leading BOM string, an unsafe integral float, or beyond a
//     default limit). The module's canonicalCreatorDataRecord already skips the re-encode when exact.
//
// Byte forms (one per distinct content): exact canonical record; canonical record whose decode cannot prove it
// (exact = false, re-encode reproduces); BOM string record and unsafe-integral-float record (decodable,
// re-encode differs or refuses); a decodable array; malformed bytes (decode throws).
//
// Variants (`mode`):
//   pre   (89dc6b383) every first check of an entry re-encodes;
//   fix   the check is `exact or re-encode equal`; the re-encode runs only when the decode did not prove it.
//
// Invariants:
//   answersOriginalRule  every canonical-record read answers decode ∧ object ∧ re-encode-equal on the bytes as
//                        they are at that read (both variants);
//   exactNeverReencoded  an entry whose decode proved exactness is never re-encoded (pre: violated);
//   safety = both.
//
// Commands (packages/node/formal; JAVA_HOME=$(brew --prefix openjdk@17), PATH=$JAVA_HOME/bin:$PATH):
//   quint typecheck creator-syntax-reader-exactness.qnt
//   quint test creator-syntax-reader-exactness.qnt --main=creatorSyntaxReaderExactness --match 'Test$'
//   quint run creator-syntax-reader-exactness.qnt --main=creatorSyntaxReaderExactness --init init --step step \
//     --invariant safety --max-samples 20000 --max-steps 12 --seed 7                                   # [ok]
//   quint run ... --init initPreFix ... --invariant exactNeverReencoded                               # violation
//   quint verify creator-syntax-reader-exactness.qnt --main=creatorSyntaxReaderExactness --init init \
//     --step step --backend apalache --apalache-version=0.56.1 --max-steps=8 --invariants safety       # [ok]
module creatorSyntaxReaderExactness {
  pure val FORMS = Set("exact", "unproven", "bom", "unsafeFloat", "array", "malformed")
  pure val SLOTS = Set(0, 1)

  // Codec facts per form (decodeCanonicalExactness and encodeCanonical).
  pure def decodes(f: str): bool = f != "malformed"
  pure def isObject(f: str): bool = decodes(f) and f != "array"
  pure def provedExact(f: str): bool = f == "exact"
  pure def reencodes(f: str): bool = f == "exact" or f == "unproven"
  // The original rule (decode, whole object, re-encode and compare bytes).
  pure def original(f: str): bool = decodes(f) and isObject(f) and reencodes(f)

  type Entry = { form: str, exact: bool, checked: bool, record: bool }

  var bytes: int -> str          // each candidate's current content
  var entries: int -> Entry      // the reader's capture per candidate (form "" = none)
  var lastRead: int              // the slot of the latest canonical-record read (-1 = none)
  var lastAnswer: bool           // its answer: a canonical whole record
  var exactReencodes: int        // ghost: re-encodes of entries whose decode proved exactness
  var refusedDecodable: bool     // ghost witness: a decodable record was refused
  var recheckedAfterRewrite: bool // ghost witness: a rewritten candidate was checked afresh
  var mode: str

  pure val NONE: Entry = { form: "", exact: false, checked: false, record: false }

  action initMode(m: str): bool = all {
    nondet a = FORMS.oneOf()
    nondet b = FORMS.oneOf()
    bytes' = Map(0 -> a, 1 -> b),
    entries' = Map(0 -> NONE, 1 -> NONE),
    lastRead' = -1, lastAnswer' = false, exactReencodes' = 0,
    refusedDecodable' = false, recheckedAfterRewrite' = false, mode' = m,
  }
  action init = initMode("fix")
  action initPreFix = initMode("pre")

  // A mutable candidate wrapper rewritten in place between reads.
  action rewrite(slot: int, f: str): bool = all {
    bytes.get(slot) != f,
    bytes' = bytes.set(slot, f),
    entries' = entries, lastRead' = lastRead, lastAnswer' = lastAnswer, exactReencodes' = exactReencodes,
    refusedDecodable' = refusedDecodable, recheckedAfterRewrite' = recheckedAfterRewrite, mode' = mode,
  }

  // canonicalSelection / record: read (reuse the capture only on an exact byte match), then the entry's
  // one-time canonical check.
  action canonicalRead(slot: int): bool = {
    val f = bytes.get(slot)
    val prior = entries.get(slot)
    val fresh = prior.form != f
    val entry = if (fresh) { form: f, exact: provedExact(f), checked: false, record: false } else prior
    val skip = mode == "fix" and entry.exact
    val runsEncode = not(entry.checked) and decodes(f) and isObject(f) and not(skip)
    val record = if (entry.checked) entry.record
                 else decodes(f) and isObject(f) and (skip or reencodes(f))
    all {
      entries' = entries.set(slot, { ...entry, checked: decodes(f), record: record }),
      lastRead' = slot, lastAnswer' = record,
      exactReencodes' = exactReencodes + (if (runsEncode and entry.exact) 1 else 0),
      refusedDecodable' = (refusedDecodable or (decodes(f) and isObject(f) and not(record))),
      recheckedAfterRewrite' = (recheckedAfterRewrite or (fresh and prior.form != "")),
      bytes' = bytes, mode' = mode,
    }
  }

  action step = any {
    nondet slot = SLOTS.oneOf()
    nondet f = FORMS.oneOf()
    rewrite(slot, f),
    nondet slot = SLOTS.oneOf()
    canonicalRead(slot),
  }

  // The latest read answered the original rule on the bytes as they were then (no rewrite after it).
  val answersOriginalRule: bool =
    lastRead < 0 or entries.get(lastRead).form != bytes.get(lastRead) or lastAnswer == original(bytes.get(lastRead))
  val exactNeverReencoded: bool = exactReencodes == 0
  val safety: bool = answersOriginalRule and exactNeverReencoded
  // Codec premise the skip relies on: a proved-exact decode re-encodes to its input.
  val exactImpliesReencodes: bool = FORMS.forall(f => provedExact(f) implies reencodes(f))

  // Witnesses (expected to be violated: the states are reachable).
  val neverRefusedDecodable: bool = not(refusedDecodable)
  val neverRecheckedAfterRewrite: bool = not(recheckedAfterRewrite)
  val neverAcceptedExact: bool = not(lastRead >= 0 and lastAnswer and bytes.get(lastRead) == "exact")

  run fixSkipsExactTest =
    init.then(all { bytes' = Map(0 -> "exact", 1 -> "bom"), entries' = entries, lastRead' = lastRead,
      lastAnswer' = lastAnswer, exactReencodes' = 0, refusedDecodable' = false,
      recheckedAfterRewrite' = false, mode' = mode })
      .then(canonicalRead(0)).expect(lastAnswer and exactReencodes == 0)
      .then(canonicalRead(1)).expect(not(lastAnswer) and safety)
      .then(rewrite(0, "unproven")).then(canonicalRead(0)).expect(lastAnswer and safety and recheckedAfterRewrite)

  run preFixReencodesExactTest =
    initPreFix.then(all { bytes' = Map(0 -> "exact", 1 -> "exact"), entries' = entries, lastRead' = lastRead,
      lastAnswer' = lastAnswer, exactReencodes' = 0, refusedDecodable' = false,
      recheckedAfterRewrite' = false, mode' = mode })
      .then(canonicalRead(0)).expect(lastAnswer and answersOriginalRule and not(exactNeverReencoded))
}
