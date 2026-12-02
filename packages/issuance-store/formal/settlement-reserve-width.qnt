module settlementReserveWidth {
  // A settlement Writer's admission (issuance-store retirement.ts issuanceSettlementReplacementReserveCharge)
  // charges, per own row of the move's epoch, the row's canonical width, its outbox row's canonical width
  // ({author, objectId, authorSequence, digest, publishState: "published"}), a signature when the row is still
  // unsigned, and constant replacement terms; plus a fixed fence/plan part. The rows were encoded as a whole a
  // moment earlier (unsignedRowsWidth: every row under the same codec limits), so a row's width follows from the
  // codec's width rules (settlement-reserve-width.ts): a record is its tag, its entry count's varuint and its
  // entries; a key and the scope strings are measured, an integer is tag + varuint(2n), bytes are
  // tag + varuint(length) + length. A row whose fields are not exactly the expected set falls back to encoding.
  //
  // Here the codec's width (`codec*`) is built field by field from the row's actual entries; the fix's
  // arithmetic (`fix*`) is the module's: a precomputed base per field set plus the variable terms.
  //
  // Rules:
  //   fix         - arithmetic for rows with exactly the expected fields; any other row is encoded (fallback);
  //                 the scope strings are encoded once per call.
  //   preFix      - every row and its outbox row are encoded (2 encodes per row of the epoch).
  //   underCharge - a mutant: a signed row is charged at the unsigned base (its signature entry forgotten).
  //   noGuard     - a mutant: no field-set guard; a row with an extra field is charged as an expected one.
  //
  // Invariants:
  //   reserveExact   - the reserve charge equals the sum, over the epoch's rows, of each row's actual width plus
  //                    its outbox row's width plus the row's other reserve terms, plus the fixed part (G21/G22:
  //                    the charge is byte-identical to the encoding charge);
  //   encodesBounded - a charge encodes at most the two scope strings plus 2 per fallback row: never a number of
  //                    encodes that grows with the epoch's ordinary rows.
  pure val MAX_ROWS = 4
  // Incremental encoding (Apalache budget): an admission charges every row of the epoch, and a row never changes
  // once admitted, so the charge over n+1 rows is the charge over the first n plus the new row's terms. The state
  // keeps those running sums instead of the rows (only the first two rows' signedness, for the mixed-rows witness).
  pure val DIGEST = 32
  pure val SIGNATURE = 64
  pure val AUTHOR = 66      // a 64-character author: tag + varuint(64) + 64
  pure val OBJECT_ID = 20
  pure val PUBLISHED = 11   // "published": tag + varuint(9) + 9
  pure val EXTRA_VALUE = 5  // an unexpected field's value width
  pure val UNSIGNED_SIG = 76  // the reserve's signature term for a still-unsigned row
  pure val PER_ROW = 900    // plan entry, scalar widening, dependencies (constants, same in every rule)
  pure val FIXED = 3000     // the fence pair and the absent plan row
  pure val SCOPE_ENCODES = 2

  type Row = { signed: bool, preLen: int, seq: int, extra: bool }

  pure def vw(v: int): int = if (v < 128) 1 else if (v < 16384) 2 else 3
  pure def intW(n: int): int = 1 + vw(2 * n)
  pure def bytesW(len: int): int = 1 + vw(len) + len
  pure def kw(k: str): int =
    if (k == "author") 8 else if (k == "objectId") 10 else if (k == "authorSequence") 16
    else if (k == "canonicalPreimageBytes") 24 else if (k == "digest") 8 else if (k == "signature") 11
    else if (k == "publishState") 14 else 9

  // The codec: a record of the row's actual entries.
  // A record's entries as a list of (key, value width) with a presence flag (a fixed-length list keeps the
  // encoding cheap for Apalache); the record is its tag, its present-entry count's varuint and each present entry.
  // Each entry carries its key's measured width (kw of the key string), its value's width and a presence flag.
  pure def record(entries: List[(int, int, bool)]): int = {
    val count = entries.foldl(0, (acc, e) => if (e._3) acc + 1 else acc)
    entries.foldl(1 + vw(count), (acc, e) => if (e._3) acc + e._1 + e._2 else acc)
  }
  pure val KW_AUTHOR = kw("author")
  pure val KW_OBJECT_ID = kw("objectId")
  pure val KW_SEQUENCE = kw("authorSequence")
  pure val KW_PREIMAGE = kw("canonicalPreimageBytes")
  pure val KW_DIGEST = kw("digest")
  pure val KW_SIGNATURE = kw("signature")
  pure val KW_PUBLISH = kw("publishState")
  pure val KW_EXTRA = kw("x-extra")
  pure def sourceEntries(r: Row): List[(int, int, bool)] = [
    (KW_AUTHOR, AUTHOR, true), (KW_OBJECT_ID, OBJECT_ID, true), (KW_SEQUENCE, intW(r.seq), true),
    (KW_PREIMAGE, bytesW(r.preLen), true), (KW_DIGEST, bytesW(DIGEST), true),
    (KW_SIGNATURE, bytesW(SIGNATURE), r.signed), (KW_EXTRA, EXTRA_VALUE, r.extra),
  ]
  pure def codecSource(r: Row): int = record(sourceEntries(r))
  pure def codecOutbox(r: Row): int = record([(KW_AUTHOR, AUTHOR, true), (KW_OBJECT_ID, OBJECT_ID, true),
    (KW_SEQUENCE, intW(r.seq), true), (KW_DIGEST, bytesW(DIGEST), true), (KW_PUBLISH, PUBLISHED, true)])
  pure def reserveTerms(r: Row): int = (if (r.signed) 0 else UNSIGNED_SIG) + PER_ROW
  pure def expectedRow(r: Row): int = codecSource(r) + codecOutbox(r) + reserveTerms(r)

  // The fix's arithmetic: bases precomputed per field set.
  pure val SCOPE_PART = kw("author") + AUTHOR + kw("objectId") + OBJECT_ID + kw("authorSequence")
  pure val BASE5 = 1 + vw(5) + SCOPE_PART + kw("canonicalPreimageBytes") + kw("digest")
  pure val BASE6 = 1 + vw(6) + SCOPE_PART + kw("canonicalPreimageBytes") + kw("digest") + kw("signature")
  pure val OUTBOX_BASE = 1 + vw(5) + SCOPE_PART + kw("digest") + kw("publishState") + PUBLISHED
  pure def fixSource(r: Row, signedBase: int): int =
    (if (r.signed) signedBase + bytesW(SIGNATURE) else BASE5) + intW(r.seq) + bytesW(r.preLen) + bytesW(DIGEST)
  pure def fixOutbox(r: Row): int = OUTBOX_BASE + intW(r.seq) + bytesW(DIGEST)

  pure def chargedRow(rule: str, r: Row): int =
    if (rule == "preFix" or (rule != "noGuard" and r.extra)) expectedRow(r)
    else fixSource(r, if (rule == "underCharge") BASE5 else BASE6) + fixOutbox(r) + reserveTerms(r)
  pure def encodesRow(rule: str, r: Row): int = if (rule == "preFix" or (rule != "noGuard" and r.extra)) 2 else 0

  var rule: str
  var firstSigned: bool
  var secondSigned: bool
  var n: int
  var charged: int
  var expected: int
  var encodes: int
  var fallbacks: int

  action initWith(r: str): bool = all {
    rule' = r, firstSigned' = false, secondSigned' = false, n' = 0, charged' = FIXED, expected' = FIXED,
    encodes' = if (r == "preFix") 0 else SCOPE_ENCODES, fallbacks' = 0,
  }
  action init = initWith("fix")
  action initPreFix = initWith("preFix")
  action initUnderCharge = initWith("underCharge")
  action initNoGuard = initWith("noGuard")

  // The epoch gains one own row (the move), and the move's admission charges every row of the epoch.
  action admitMove(row: Row): bool = all {
    n < MAX_ROWS,
    rule' = rule,
    firstSigned' = if (n == 0) row.signed else firstSigned,
    secondSigned' = if (n == 1) row.signed else secondSigned,
    n' = n + 1,
    charged' = charged + chargedRow(rule, row),
    expected' = expected + expectedRow(row),
    encodes' = encodes + encodesRow(rule, row),
    fallbacks' = fallbacks + (if (rule != "noGuard" and rule != "preFix" and row.extra) 1 else 0),
  }

  action step = {
    nondet signed = Set(true, false).oneOf()
    // Each varuint class on both sides of each boundary (bytesW(len); intW(seq) = 1 + vw(2 * seq)), plus a small value.
    nondet preLen = Set(10, 127, 128, 16383, 16384).oneOf()
    nondet seq = Set(0, 63, 64, 8191, 8192).oneOf()
    nondet extra = Set(true, false).oneOf()
    admitMove({ signed: signed, preLen: preLen, seq: seq, extra: extra })
  }

  val reserveExact = charged == expected
  val encodesBounded = encodes <= SCOPE_ENCODES + 2 * fallbacks
  val safety = reserveExact and encodesBounded

  // Inductive form (Apalache --inductive-invariant): every admission adds the row's charge and its codec width to
  // the two sums, and 2 encodes exactly when it adds a fallback; so these hold after any number of admissions.
  def inductiveFor(r: str): bool = all {
    rule == r,
    n.in(0.to(MAX_ROWS)), firstSigned.in(Bool), secondSigned.in(Bool), fallbacks.in(0.to(n)),
    charged.in(Int), expected == charged,
    encodes.in(Int), encodes <= SCOPE_ENCODES + 2 * fallbacks,
  }
  val inductiveSafety = inductiveFor("fix")
  val inductivePreFix = inductiveFor("preFix")

  // Witnesses (expected to be violated: the state is reachable).
  val reachedDeepEpoch = n < MAX_ROWS
  val reachedMixedRows = not(n >= 2 and firstSigned != secondSigned)

  pure val ORDINARY = { signed: true, preLen: 128, seq: 64, extra: false }
  run fixDeepEpochConstantEncodesTest = init
    .then(admitMove(ORDINARY)).then(admitMove(ORDINARY)).then(admitMove({ ...ORDINARY, signed: false })).then(admitMove(ORDINARY))
    .expect(encodes == SCOPE_ENCODES and safety)
  run fixVaruintClassesExactTest = init
    .then(admitMove({ signed: false, preLen: 127, seq: 63, extra: false }))
    .then(admitMove({ signed: true, preLen: 16384, seq: 8192, extra: false }))
    .expect(safety)
  run fixExtraFieldFallsBackTest = init
    .then(admitMove({ ...ORDINARY, extra: true }))
    .expect(encodes == SCOPE_ENCODES + 2 and safety)
  run preFixEncodesTwicePerRowTest = initPreFix
    .then(admitMove(ORDINARY)).then(admitMove(ORDINARY))
    .expect(encodes == 4 and reserveExact and not(encodesBounded))
  run underChargeSignedRowTest = initUnderCharge
    .then(admitMove(ORDINARY))
    .expect(not(reserveExact))
  run noGuardExtraFieldTest = initNoGuard
    .then(admitMove({ ...ORDINARY, extra: true }))
    .expect(not(reserveExact))
}
