// The live journal's retirement image after our own append, derived from the verified pre-image and the exact rows
// we wrote instead of scanning and capturing every row again (delta program Q1; D-Q, owner review before landing).
// Registered next to journal-image-memo.qnt (the verify-once memo this extends) and Q0's
// packages/node/formal/creator-ordinary-quote-state.qnt (the carried-quote bracket this applies to our own write).
//
// golden-path-guarantees.md:90 rules out "skipping fresh reads by caching verified state across stages". What is
// carried here is G11's form plus row 91's own-write delta: the post-image is the pre-image verified in the SAME
// BEGIN IMMEDIATE transaction plus exactly the rows that transaction wrote (read back by key), and it is installed as
// the connection's current image only AFTER the commit, under that connection's revision (total_changes moved by
// exactly our statements, data_version and schema_version unchanged). Anything else drops it and the next read scans.
//
// Rows of one object are (epoch, sequence) pairs, encoded epoch * 10 + sequence, scanned in that order (the scopes
// and accepted_entries ORDER BY); hdr is each epoch scope's next_journal_sequence. Our append to epoch e inserts the
// row (e, hdr[e]) in order, moves hdr[e] by one and bumps the retirement control: three row statements. The same
// transaction may also run one other own statement on an image row (an own retirement step deleting a row). A
// foreign connection may commit between our transactions (BEGIN IMMEDIATE excludes it inside them).
//
// Modes:
//   fix                - derived post-image installed after commit only when total_changes moved by exactly three
//                        statements per append and data_version and schema_version are unchanged; otherwise dropped.
//   full               - the pre-Q1 rule: the post-image and the readback scan every row. Safe; violates readsBounded.
//   appendAtEnd        - the derived image appends our row after every row instead of in scan order: violates
//                        imageSound (a later epoch's rows precede it).
//   staleHeader        - the derived image keeps the pre-image's scope header: violates imageSound.
//   noCountCheck       - installed without the exact statement count; an own extra row change in the same
//                        transaction is lost: violates imageSound.
//   installBeforeCommit - installed at our statement; a rollback leaves it installed under the moved total_changes:
//                        violates imageSound.
//   framesOverCeiling  - the derived entry keeps its rows' frames even when their total is over the frames' byte
//                        ceiling, where a full capture keeps none: a framed point read then answers from it instead of
//                        refusing (violates imageSound).
//
// Frames: a capture also keeps each row's frame for a later framed point read, only while the frames' total stays
// within their own byte ceiling (here: at most FRAME_CEIL rows); over it the capture is redone frameless and a framed
// read scans and refuses. Deriving needs the pre-image's frames: without them the append captures in full (counted
// as an invalidation: it happens only in the narrow band where the image fits and its frames do not).
//
// Invariants:
//   imageSound   - every read of the image (memo or scan) equals the committed rows and headers, and a framed read
//                  answers from frames only when a full framed capture of the committed rows would succeed;
//   readsBounded - scans never exceed one plus the invalidations (foreign commits, schema changes, rollbacks, extra
//                  own statements, an unframed pre-image) plus the framed reads refused over the frames' ceiling:
//                  our own appends cost no scan.
module journalOwnAppendImage {
  pure val MAX_OPS = 9
  pure val MAX_INVALIDATIONS = 2
  pure val MAX_SEQ = 3
  pure val EPOCHS = Set(0, 1)
  pure val FRAME_CEIL = 3

  var mode: str
  var rows: List[int]
  var hdr: int -> int
  var own: int
  var dv: int
  var schema: int
  // The connection's current image (memo) and the revision it is current at.
  var mHas: bool
  var mRows: List[int]
  var mHdr: int -> int
  var mOwn: int
  var mDv: int
  var mSchema: int
  var mFramed: bool       // the memo entry keeps its rows' frames
  // Our open BEGIN IMMEDIATE transaction.
  var txn: bool
  var wRows: List[int]
  var wHdr: int -> int
  var preRows: List[int]
  var preHdr: int -> int
  var preFramed: bool
  var added: List[int]
  var extra: bool
  var startOwn: int
  var startDv: int
  var startSchema: int
  var ops: int
  var invalidations: int
  var scans: int
  var refusals: int       // framed reads refused over the frames' ceiling (each scans: a refusal, not a move's cost)
  var sound: bool

  pure def insertSorted(l: List[int], x: int): List[int] = {
    val r = l.foldl({ out: List(), done: false }, (acc, y) =>
      if (not(acc.done) and x < y) { out: acc.out.append(x).append(y), done: true }
      else { out: acc.out.append(y), done: acc.done })
    if (r.done) r.out else r.out.append(x)
  }
  pure def dropFirst(l: List[int]): List[int] =
    l.foldl({ out: List(), first: true }, (acc, y) => if (acc.first) { out: acc.out, first: false }
      else { out: acc.out.append(y), first: false }).out
  pure def epochOf(row: int): int = row / 10
  pure def fits(l: List[int]): bool = l.length() <= FRAME_CEIL

  def current: bool = mHas and own == mOwn and dv == mDv and schema == mSchema

  action initWith(m: str): bool = all {
    mode' = m, rows' = [0, 10], hdr' = Map(0 -> 1, 1 -> 1), own' = 0, dv' = 0, schema' = 0,
    mHas' = false, mRows' = List(), mHdr' = Map(0 -> 0, 1 -> 0), mOwn' = 0, mDv' = 0, mSchema' = 0,
    txn' = false, wRows' = List(), wHdr' = Map(0 -> 0, 1 -> 0), preRows' = List(), preHdr' = Map(0 -> 0, 1 -> 0),
    mFramed' = false, preFramed' = false,
    added' = List(), extra' = false, startOwn' = 0, startDv' = 0, startSchema' = 0,
    ops' = 0, invalidations' = 0, scans' = 0, refusals' = 0, sound' = true,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initAppendAtEnd = initWith("appendAtEnd")
  action initStaleHeader = initWith("staleHeader")
  action initNoCountCheck = initWith("noCountCheck")
  action initInstallBeforeCommit = initWith("installBeforeCommit")
  action initFramesOverCeiling = initWith("framesOverCeiling")

  // BEGIN IMMEDIATE, then the pre-image: the memo when current, otherwise a scan (remembered at this revision).
  action begin: bool = all {
    not(txn), ops < MAX_OPS,
    val hit = current
    all {
      preRows' = if (hit) mRows else rows, preHdr' = if (hit) mHdr else hdr,
      preFramed' = if (hit) mFramed else fits(rows), mFramed' = if (hit) mFramed else fits(rows),
      scans' = if (hit) scans else scans + 1,
      mHas' = true, mRows' = if (hit) mRows else rows, mHdr' = if (hit) mHdr else hdr,
      mOwn' = own, mDv' = dv, mSchema' = schema,
      sound' = (sound and (not(hit) or (mRows == rows and mHdr == hdr))),
    },
    txn' = true, wRows' = rows, wHdr' = hdr, added' = List(), extra' = false,
    startOwn' = own, startDv' = dv, startSchema' = schema, ops' = ops + 1, refusals' = refusals,
    mode' = mode, rows' = rows, hdr' = hdr, own' = own, dv' = dv, schema' = schema, invalidations' = invalidations,
  }

  def derivedRows(l: List[int], adds: List[int]): List[int] =
    adds.foldl(l, (acc, x) => if (mode == "appendAtEnd") acc.append(x) else insertSorted(acc, x))
  def derivedHdr(h: int -> int, adds: List[int]): int -> int =
    if (mode == "staleHeader") h else adds.foldl(h, (acc, x) => acc.set(epochOf(x), acc.get(epochOf(x)) + 1))

  // Our append: insert the row, move the scope header, bump the control (three statements).
  action appendTo(e: int): bool = all {
    txn, wHdr.get(e) < MAX_SEQ, added.length() < 2, ops < MAX_OPS,
    val row = e * 10 + wHdr.get(e)
    all {
      wRows' = insertSorted(wRows, row), wHdr' = wHdr.set(e, wHdr.get(e) + 1), added' = added.append(row),
      own' = own + 3,
      if (mode == "installBeforeCommit")
        all { mHas' = true, mRows' = derivedRows(preRows, added.append(row)),
          mHdr' = derivedHdr(preHdr, added.append(row)), mOwn' = own + 3, mDv' = dv, mSchema' = schema,
          mFramed' = fits(derivedRows(preRows, added.append(row))) }
      else all { mHas' = mHas, mRows' = mRows, mHdr' = mHdr, mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema,
        mFramed' = mFramed },
    },
    ops' = ops + 1, refusals' = refusals,
    mode' = mode, rows' = rows, hdr' = hdr, dv' = dv, schema' = schema, txn' = txn, preRows' = preRows,
    preHdr' = preHdr, preFramed' = preFramed, extra' = extra, startOwn' = startOwn, startDv' = startDv,
    startSchema' = startSchema,
    invalidations' = invalidations, scans' = scans, sound' = sound,
  }
  action ownAppend = { nondet e = EPOCHS.oneOf() appendTo(e) }

  // Another own statement on an image row in the same transaction (an own retirement step deleting a row).
  action extraOwnWrite: bool = all {
    txn, not(extra), wRows.length() > 0, invalidations < MAX_INVALIDATIONS, ops < MAX_OPS,
    wRows' = dropFirst(wRows), own' = own + 1, extra' = true, invalidations' = invalidations + 1, ops' = ops + 1,
    refusals' = refusals,
    mode' = mode, rows' = rows, hdr' = hdr, dv' = dv, schema' = schema, mHas' = mHas, mRows' = mRows, mHdr' = mHdr,
    mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema, txn' = txn, wHdr' = wHdr, preRows' = preRows, preHdr' = preHdr,
    mFramed' = mFramed, preFramed' = preFramed, added' = added, startOwn' = startOwn, startDv' = startDv,
    startSchema' = startSchema, scans' = scans,
    sound' = sound,
  }

  // COMMIT, then (only after it) the derived post-image is installed when our revision proves it exact.
  action commit: bool = all {
    txn, ops < MAX_OPS,
    rows' = wRows, hdr' = wHdr, txn' = false, ops' = ops + 1, refusals' = refusals,
    val exact = (mode == "noCountCheck" or own == startOwn + 3 * added.length()) and dv == startDv and
      schema == startSchema
    // Deriving needs the pre-image's frames; without them the append captures in full (an invalidation).
    val unframed = exact and not(preFramed) and mode != "full" and mode != "installBeforeCommit"
    all {
      if (mode == "full" or mode == "installBeforeCommit")
        all { mHas' = mHas, mRows' = mRows, mHdr' = mHdr, mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema,
          mFramed' = mFramed }
      else if (exact and preFramed)
        all { mHas' = true, mRows' = derivedRows(preRows, added), mHdr' = derivedHdr(preHdr, added), mOwn' = own,
          mDv' = dv, mSchema' = schema,
          mFramed' = (mode == "framesOverCeiling" or fits(derivedRows(preRows, added))) }
      else all { mHas' = false, mRows' = mRows, mHdr' = mHdr, mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema,
        mFramed' = mFramed },
      invalidations' = if (unframed) invalidations + 1 else invalidations,
    },
    mode' = mode, own' = own, dv' = dv, schema' = schema, wRows' = wRows, wHdr' = wHdr, preRows' = preRows,
    preHdr' = preHdr, preFramed' = preFramed, added' = added, extra' = extra, startOwn' = startOwn,
    startDv' = startDv, startSchema' = startSchema, scans' = scans, sound' = sound,
  }

  // ROLLBACK: our statements are undone, total_changes stays moved.
  action rollback: bool = all {
    txn, invalidations < MAX_INVALIDATIONS, ops < MAX_OPS,
    txn' = false, invalidations' = invalidations + 1, ops' = ops + 1, refusals' = refusals,
    mode' = mode, rows' = rows, hdr' = hdr, own' = own, dv' = dv, schema' = schema, mHas' = mHas, mRows' = mRows,
    mHdr' = mHdr, mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema, wRows' = wRows, wHdr' = wHdr, preRows' = preRows,
    preHdr' = preHdr, mFramed' = mFramed, preFramed' = preFramed, added' = added, extra' = extra,
    startOwn' = startOwn, startDv' = startDv,
    startSchema' = startSchema, scans' = scans, sound' = sound,
  }

  // Another connection commits between our transactions: it appends to epoch 1 (data_version moves).
  action foreignCommit: bool = all {
    not(txn), hdr.get(1) < MAX_SEQ, invalidations < MAX_INVALIDATIONS, ops < MAX_OPS,
    rows' = insertSorted(rows, 10 + hdr.get(1)), hdr' = hdr.set(1, hdr.get(1) + 1), dv' = dv + 1,
    invalidations' = invalidations + 1, ops' = ops + 1, refusals' = refusals,
    mode' = mode, own' = own, schema' = schema, mHas' = mHas, mRows' = mRows, mHdr' = mHdr, mOwn' = mOwn,
    mDv' = mDv, mSchema' = mSchema, txn' = txn, wRows' = wRows, wHdr' = wHdr, preRows' = preRows, preHdr' = preHdr,
    mFramed' = mFramed, preFramed' = preFramed, added' = added, extra' = extra, startOwn' = startOwn,
    startDv' = startDv, startSchema' = startSchema, scans' = scans, sound' = sound,
  }

  // DDL (ours or foreign) between transactions: only schema_version moves.
  action schemaChange: bool = all {
    not(txn), invalidations < MAX_INVALIDATIONS, ops < MAX_OPS,
    schema' = schema + 1, invalidations' = invalidations + 1, ops' = ops + 1, refusals' = refusals,
    mode' = mode, rows' = rows, hdr' = hdr, own' = own, dv' = dv, mHas' = mHas, mRows' = mRows, mHdr' = mHdr,
    mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema, txn' = txn, wRows' = wRows, wHdr' = wHdr, preRows' = preRows,
    preHdr' = preHdr, mFramed' = mFramed, preFramed' = preFramed, added' = added, extra' = extra,
    startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema, scans' = scans, sound' = sound,
  }

  // A read of the image outside our transaction (the post-commit readback, custody, the next quote).
  action read: bool = all {
    not(txn), ops < MAX_OPS,
    val hit = current
    all {
      scans' = if (hit) scans else scans + 1,
      sound' = (sound and (not(hit) or (mRows == rows and mHdr == hdr))),
      mHas' = true, mRows' = if (hit) mRows else rows, mHdr' = if (hit) mHdr else hdr,
      mOwn' = own, mDv' = dv, mSchema' = schema, mFramed' = if (hit) mFramed else fits(rows),
    },
    ops' = ops + 1, refusals' = refusals,
    mode' = mode, rows' = rows, hdr' = hdr, own' = own, dv' = dv, schema' = schema, txn' = txn, wRows' = wRows,
    wHdr' = wHdr, preRows' = preRows, preHdr' = preHdr, preFramed' = preFramed, added' = added, extra' = extra,
    startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema, invalidations' = invalidations,
  }

  // A framed point read (readRetirementImage): it answers from the memo only when the memo is current and keeps its
  // frames; otherwise it scans, and a full framed capture over the frames' ceiling refuses (nothing is remembered).
  action framedRead: bool = all {
    not(txn), ops < MAX_OPS,
    val hit = current and mFramed
    all {
      scans' = if (hit) scans else scans + 1,
      sound' = (sound and (not(hit) or (mRows == rows and mHdr == hdr and fits(rows)))),
      if (hit or not(fits(rows)))
        all { mHas' = mHas, mRows' = mRows, mHdr' = mHdr, mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema,
          mFramed' = mFramed }
      else all { mHas' = true, mRows' = rows, mHdr' = hdr, mOwn' = own, mDv' = dv, mSchema' = schema,
        mFramed' = true },
    },
    ops' = ops + 1, refusals' = if ((current and mFramed) or fits(rows)) refusals else refusals + 1,
    mode' = mode, rows' = rows, hdr' = hdr, own' = own, dv' = dv, schema' = schema, txn' = txn, wRows' = wRows,
    wHdr' = wHdr, preRows' = preRows, preHdr' = preHdr, preFramed' = preFramed, added' = added, extra' = extra,
    startOwn' = startOwn, startDv' = startDv, startSchema' = startSchema, invalidations' = invalidations,
  }

  action stutter: bool = all {
    mode' = mode, rows' = rows, hdr' = hdr, own' = own, dv' = dv, schema' = schema, mHas' = mHas, mRows' = mRows,
    mHdr' = mHdr, mOwn' = mOwn, mDv' = mDv, mSchema' = mSchema, txn' = txn, wRows' = wRows, wHdr' = wHdr,
    preRows' = preRows, preHdr' = preHdr, added' = added, extra' = extra, startOwn' = startOwn, startDv' = startDv,
    startSchema' = startSchema, ops' = ops, refusals' = refusals, invalidations' = invalidations, scans' = scans,
    sound' = sound,
    mFramed' = mFramed, preFramed' = preFramed,
  }

  action step = any {
    begin, ownAppend, extraOwnWrite, commit, rollback, foreignCommit, schemaChange, read, framedRead, stutter,
  }

  val imageSound = sound
  val readsBounded = scans <= 1 + invalidations + refusals
  val safety = imageSound

  // Two own appends, each followed by the readback: one scan in all (the first pre-image).
  run fixOwnAppendsCostNoScanTest = init.then(begin).then(appendTo(0)).then(commit).then(read).then(begin)
    .then(appendTo(1)).then(commit).then(read).expect(scans == 1 and imageSound and rows == [0, 1, 10, 11])
  run fixForeignCommitScansTest = init.then(begin).then(appendTo(0)).then(commit).then(foreignCommit).then(read)
    .expect(scans == 2 and imageSound and readsBounded)
  run fixRollbackScansTest = init.then(begin).then(appendTo(0)).then(rollback).then(read)
    .expect(scans == 2 and imageSound and rows == [0, 10])
  run fixExtraOwnWriteScansTest = init.then(begin).then(appendTo(0)).then(extraOwnWrite).then(commit).then(read)
    .expect(scans == 2 and imageSound and rows == [1, 10])
  run fixSchemaChangeScansTest = init.then(begin).then(appendTo(0)).then(commit).then(schemaChange).then(read)
    .expect(scans == 2 and imageSound)
  run fullScansEveryReadbackTest = initFull.then(begin).then(appendTo(0)).then(commit).then(read).then(begin)
    .then(appendTo(0)).then(commit).then(read).expect(scans == 3 and not(readsBounded) and imageSound)
  run appendAtEndMisordersTest = initAppendAtEnd.then(begin).then(appendTo(0)).then(commit).then(read)
    .expect(not(imageSound))
  run staleHeaderAnswersOldHeaderTest = initStaleHeader.then(begin).then(appendTo(0)).then(commit).then(read)
    .expect(not(imageSound))
  run noCountCheckLosesOwnExtraTest = initNoCountCheck.then(begin).then(appendTo(0)).then(extraOwnWrite).then(commit)
    .then(read).expect(not(imageSound))
  run installBeforeCommitKeepsRolledBackTest = initInstallBeforeCommit.then(begin).then(appendTo(0)).then(rollback)
    .then(read).expect(not(imageSound))
  // The second append takes the rows over the frames' ceiling: the derived entry keeps no frames, so the framed read
  // scans (and refuses) while a frameless read still answers from the derived image.
  run fixFramesOverCeilingDroppedTest = init.then(begin).then(appendTo(0)).then(commit).then(begin).then(appendTo(0))
    .then(commit).then(read).then(framedRead).expect(scans == 2 and not(mFramed) and imageSound and readsBounded)
  // The next append's pre-image has no frames: it captures in full (an invalidation) and stays sound.
  run fixUnframedPreImageCapturesTest = init.then(begin).then(appendTo(0)).then(commit).then(begin).then(appendTo(0))
    .then(commit).then(begin).then(appendTo(1)).then(commit)
    .expect(invalidations == 1 and not(mHas) and imageSound and readsBounded)
  run framesOverCeilingAnswersFramedReadTest = initFramesOverCeiling.then(begin).then(appendTo(0)).then(commit)
    .then(begin).then(appendTo(0)).then(commit).then(framedRead).expect(not(imageSound))
}
