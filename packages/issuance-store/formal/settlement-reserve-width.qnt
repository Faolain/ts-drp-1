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
  pure def record(entries: str -> int): int = entries.keys().fold(1 + vw(entries.keys().size()), (acc, k) => acc + kw(k) + entries.get(k))
  pure def sourceEntries(r: Row): str -> int = {
    val ordinary = Map("author" -> AUTHOR, "objectId" -> OBJECT_ID, "authorSequence" -> intW(r.seq),
      "canonicalPreimageBytes" -> bytesW(r.preLen), "digest" -> bytesW(DIGEST))
    val signed = if (r.signed) ordinary.put("signature", bytesW(SIGNATURE)) else ordinary
    if (r.extra) signed.put("x-extra", EXTRA_VALUE) else signed
  }
  pure def codecSource(r: Row): int = record(sourceEntries(r))
  pure def codecOutbox(r: Row): int = record(Map("author" -> AUTHOR, "objectId" -> OBJECT_ID, "authorSequence" -> intW(r.seq),
    "digest" -> bytesW(DIGEST), "publishState" -> PUBLISHED))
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

  pure def sumRows(rs: int -> Row, count: int, f: Row => int): int = 0.to(count - 1).fold(0, (acc, i) => acc + f(rs.get(i)))

  var rule: str
  var rows: int -> Row
  var n: int
  var charged: int
  var expected: int
  var encodes: int
  var fallbacks: int

  action initWith(r: str): bool = all {
    rule' = r, rows' = Map(), n' = 0, charged' = 0, expected' = 0, encodes' = 0, fallbacks' = 0,
  }
  action init = initWith("fix")
  action initPreFix = initWith("preFix")
  action initUnderCharge = initWith("underCharge")
  action initNoGuard = initWith("noGuard")

  // The epoch gains one own row (the move), and the move's admission charges every row of the epoch.
  action admitMove(row: Row): bool = {
    val rs = rows.put(n, row)
    val count = n + 1
    all {
      n < MAX_ROWS,
      rule' = rule,
      rows' = rs,
      n' = count,
      charged' = FIXED + sumRows(rs, count, r => chargedRow(rule, r)),
      expected' = FIXED + sumRows(rs, count, r => expectedRow(r)),
      encodes' = (if (rule == "preFix") 0 else SCOPE_ENCODES) + sumRows(rs, count, r => encodesRow(rule, r)),
      fallbacks' = sumRows(rs, count, r => if (rule != "noGuard" and rule != "preFix" and r.extra) 1 else 0),
    }
  }

  action step = {
    nondet signed = Set(true, false).oneOf()
    nondet preLen = Set(10, 127, 128, 16383, 16384).oneOf()
    nondet seq = Set(0, 63, 64, 8191, 8192).oneOf()
    nondet extra = Set(true, false).oneOf()
    admitMove({ signed: signed, preLen: preLen, seq: seq, extra: extra })
  }

  val reserveExact = charged == expected
  val encodesBounded = encodes <= SCOPE_ENCODES + 2 * fallbacks
  val safety = reserveExact and encodesBounded

  // Witnesses (expected to be violated: the state is reachable).
  val reachedDeepEpoch = n < MAX_ROWS
  val reachedMixedRows = not(n >= 2 and rows.get(0).signed != rows.get(1).signed)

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
