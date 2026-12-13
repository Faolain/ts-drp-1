module journalImageMemo {
  // Verify-once memo of live-journal retirement images keyed by the exact
  // native rows (packages/storage-node/src/internal/journal-image-memo.ts and
  // retirementImage in packages/storage-node/src/live-journal.ts).
  //
  // The rows of one object are a list of small integers (each stands for one
  // row's exact table, columns and values). The image is a PURE function of
  // the ordered list: `image`. A list whose total charge exceeds LIMIT is
  // refused (retirement-fenced) and has no image.
  //
  // Two connections share one committed database; each may hold an open write
  // transaction whose overlay it alone sees. Own appends, in-place rewrites and
  // deletions, commit, rollback and another connection's commit are modelled.
  //
  // A read scans the visible rows in order. While every scanned row equals the
  // remembered row at the same position, it is DEFERRED (retained, uncharged);
  // the first differing row replays the deferred prefix into the original
  // capture. Only a complete match (same length, every row equal) is a hit.
  //
  // Three memos observe every read side by side:
  //  - exact:  the implementation (complete in-order match)       -> SOUND
  //  - prefix: accepts when the scan is a prefix of the remembered
  //            rows (forgets the final length check)              -> BROKEN
  //  - object: keyed by object identity alone (never re-compares) -> BROKEN
  //
  // Source-bound append postimage (delta program S4, decision row 128; the
  // drain's residual derivation, row 91, is the same pattern; the drain and
  // retirement protocols themselves are protocol-v3/formal/journal-retirement.qnt
  // and journal-partial-prefix-drain.qnt). A source-bound
  // append opens its own write transaction, verifies the preimage rows by a
  // scan or hit in THAT transaction (beginVerify), appends one row, and then
  // derives the postimage from the verified rows plus the appended row
  // (derive) instead of scanning and capturing every row again. It derives only
  // when the connection's own change count moved by exactly the append since
  // the proof (the implementation: total_changes() moved by the INSERT, the
  // header UPDATE and the control write, and nothing else). After COMMIT the
  // derived entry is adopted for the committed rows when no other connection
  // committed during the transaction and no own change followed the
  // derivation, so the readback after COMMIT answers without a scan.
  //
  // Each connection's currency: `changes` (total_changes(), moves on every own
  // write and never back, also for writes later rolled back) and `dv`
  // (data_version, moves on every other connection's commit). A committed
  // read, or an adopted derivation, records the currency; a later read outside
  // any transaction at an equal currency answers from it without a scan.
  //
  // `mode` selects the derivation (the init action): "sound" is the
  // implementation; two broken variants are checked to violate:
  //  - "foreign":   the preimage is the remembered entry, not one verified in
  //                 the transaction (a commit by another connection slips in)
  //  - "uncounted": derives without checking the own change count (an extra
  //                 own write in the same transaction slips in)
  pure val CONNS = Set(0, 1)
  pure val VALUES = Set(1, 2, 3)
  pure val MAX_ROWS = 3
  pure val LIMIT = 6

  pure def charge(rows: List[int]): int = rows.foldl(0, (sum, row) => sum + row)
  pure def admitted(rows: List[int]): bool = charge(rows) <= LIMIT
  // Any injective-enough pure function of the ordered rows stands for the digest.
  pure def image(rows: List[int]): int = rows.foldl(rows.length(), (acc, row) => acc * 5 + row)
  pure def isPrefix(short: List[int], long: List[int]): bool =
    short.length() <= long.length() and 0.to(MAX_ROWS - 1).forall(i => i >= short.length() or short[i] == long[i])
  // Rows matched (and therefore deferred) before the first difference. Every row
  // list is bounded by MAX_ROWS, so the constant range is exact (and Apalache-encodable).
  pure def matchedPrefix(scan: List[int], remembered: List[int]): int =
    range(0, MAX_ROWS).foldl(0, (n, i) =>
      if (n == i and i < scan.length() and i < remembered.length() and scan[i] == remembered[i]) n + 1 else n)

  type Entry = { has: bool, rows: List[int], img: int }
  type Read = { live: bool, conn: int, rows: List[int], refused: bool,
    exactHit: bool, exactResult: int, deferredCharge: int,
    prefixHit: bool, prefixResult: int, objectHit: bool, objectResult: int,
    unchangedHit: bool, unchangedResult: int }
  // A source-bound append in progress: the preimage verified in its transaction, the currency then, and its derivation.
  type Pending = { live: bool, rows: List[int], ch: int, dv: int, derived: bool, derivedRows: List[int], chDerived: int }
  // Rows (and their image) recorded at a currency: answered without a scan while the currency is unchanged.
  type Current = { has: bool, rows: List[int], img: int, dv: int, ch: int }
  type Derived = { live: bool, rows: List[int], img: int }
  pure val none: Entry = { has: false, rows: [], img: 0 }
  pure val noRead: Read = { live: false, conn: 0, rows: [], refused: false, exactHit: false, exactResult: 0,
    deferredCharge: 0, prefixHit: false, prefixResult: 0, objectHit: false, objectResult: 0,
    unchangedHit: false, unchangedResult: 0 }
  pure val noPending: Pending = { live: false, rows: [], ch: 0, dv: 0, derived: false, derivedRows: [], chDerived: 0 }
  pure val noCurrent: Current = { has: false, rows: [], img: 0, dv: 0, ch: 0 }
  pure val noDerived: Derived = { live: false, rows: [], img: 0 }

  var committed: List[int]
  var txOpen: int -> bool
  var overlay: int -> List[int]
  var exact: int -> Entry
  var prefix: int -> Entry
  var byObject: int -> Entry
  var last: Read
  var mode: str
  var changes: int -> int
  var dv: int -> int
  var lastOp: int -> str
  var pending: int -> Pending
  var current: int -> Current
  var lastDerive: Derived

  def visible(c: int): List[int] = if (txOpen.get(c)) overlay.get(c) else committed

  action initMode(m: str): bool = all {
    committed' = [1],
    txOpen' = CONNS.mapBy(_ => false),
    overlay' = CONNS.mapBy(_ => []),
    exact' = CONNS.mapBy(_ => none),
    prefix' = CONNS.mapBy(_ => none),
    byObject' = CONNS.mapBy(_ => none),
    last' = noRead,
    mode' = m,
    changes' = CONNS.mapBy(_ => 0),
    dv' = CONNS.mapBy(_ => 0),
    lastOp' = CONNS.mapBy(_ => "none"),
    pending' = CONNS.mapBy(_ => noPending),
    current' = CONNS.mapBy(_ => noCurrent),
    lastDerive' = noDerived,
  }
  action init = initMode("sound")
  action initForeignDerive = initMode("foreign")
  action initUncountedDerive = initMode("uncounted")

  action unchangedMemos = all { exact' = exact, prefix' = prefix, byObject' = byObject }
  action unchangedAppend = all { mode' = mode, pending' = pending, current' = current }

  // Own write inside a transaction (BEGIN on first write): the overlay replaces the visible rows, and the
  // connection's change count moves.
  action ownWrite(c: int, rows: List[int], op: str): bool = all {
    rows.length() <= MAX_ROWS,
    txOpen' = txOpen.set(c, true),
    overlay' = overlay.set(c, rows),
    changes' = changes.set(c, changes.get(c) + 1),
    lastOp' = lastOp.set(c, op),
    committed' = committed, last' = noRead, lastDerive' = noDerived, dv' = dv, unchangedMemos, unchangedAppend,
  }
  action appendRow(c: int, v: int): bool = ownWrite(c, visible(c).append(v), "append")
  action rewrite(c: int, i: int, v: int): bool = all { i < visible(c).length(), ownWrite(c, visible(c).replaceAt(i, v), "other") }
  action deleteLast(c: int): bool = all { visible(c).length() > 0, ownWrite(c, visible(c).slice(0, visible(c).length() - 1), "other") }

  // COMMIT moves the other connection's data_version. A derivation is adopted for the committed rows when no
  // other connection committed during the transaction and no own change followed it.
  action commit(c: int): bool = {
    val pend = pending.get(c)
    val adopt = pend.live and pend.derived and changes.get(c) == pend.chDerived and dv.get(c) == pend.dv
    all {
      txOpen.get(c),
      committed' = overlay.get(c),
      txOpen' = txOpen.set(c, false),
      overlay' = overlay.set(c, []),
      dv' = CONNS.mapBy(k => if (k == c) dv.get(k) else dv.get(k) + 1),
      current' = if (adopt) current.set(c, { has: true, rows: pend.derivedRows, img: image(pend.derivedRows),
        dv: dv.get(c), ch: changes.get(c) }) else current,
      pending' = pending.set(c, noPending),
      last' = noRead, lastDerive' = noDerived, changes' = changes, lastOp' = lastOp.set(c, "none"), mode' = mode,
      unchangedMemos,
    }
  }
  action rollback(c: int): bool = all {
    txOpen.get(c),
    txOpen' = txOpen.set(c, false),
    overlay' = overlay.set(c, []),
    pending' = pending.set(c, noPending),
    committed' = committed, last' = noRead, lastDerive' = noDerived, changes' = changes, dv' = dv,
    lastOp' = lastOp.set(c, "none"), mode' = mode, current' = current, unchangedMemos,
  }

  // The source-bound append's BEGIN IMMEDIATE and preimage check: the committed rows are verified by a scan
  // or hit in this transaction and remembered. The broken "foreign" variant takes the remembered entry
  // as the preimage without verifying it.
  action beginVerify(c: int): bool = {
    val e = exact.get(c)
    val verified = if (mode == "foreign" and e.has) e.rows else committed
    all {
      not(txOpen.get(c)),
      admitted(committed),
      txOpen' = txOpen.set(c, true),
      overlay' = overlay.set(c, committed),
      exact' = exact.set(c, { has: true, rows: committed, img: image(committed) }),
      pending' = pending.set(c, { live: true, rows: verified, ch: changes.get(c), dv: dv.get(c), derived: false,
        derivedRows: [], chDerived: 0 }),
      lastOp' = lastOp.set(c, "none"),
      committed' = committed, changes' = changes, dv' = dv, current' = current, mode' = mode,
      last' = noRead, lastDerive' = noDerived, prefix' = prefix, byObject' = byObject,
    }
  }

  // The postimage: the verified rows plus the row the append inserted (read back by its key). Sound only when
  // the own change count moved by exactly that append since the proof; an over-limit postimage is not derived
  // (the implementation then captures in full, which refuses).
  action derive(c: int): bool = {
    val pend = pending.get(c)
    val rows = visible(c)
    val derivedRows = pend.rows.append(rows[rows.length() - 1])
    all {
      txOpen.get(c),
      pend.live,
      not(pend.derived),
      lastOp.get(c) == "append",
      rows.length() >= 1,
      derivedRows.length() <= MAX_ROWS,
      mode == "uncounted" or changes.get(c) - pend.ch == 1,
      admitted(derivedRows),
      lastDerive' = { live: true, rows: rows, img: image(derivedRows) },
      exact' = exact.set(c, { has: true, rows: derivedRows, img: image(derivedRows) }),
      pending' = pending.set(c, { ...pend, derived: true, derivedRows: derivedRows, chDerived: changes.get(c) }),
      committed' = committed, txOpen' = txOpen, overlay' = overlay, changes' = changes, dv' = dv, lastOp' = lastOp,
      current' = current, mode' = mode, last' = noRead, prefix' = prefix, byObject' = byObject,
    }
  }

  // One capture. Every memo is consulted for the rows visible right now; only
  // admitted (non-refused) captures are remembered.
  action read(c: int): bool = {
    val rows = visible(c)
    val refused = not(admitted(rows))
    val e = exact.get(c)
    val p = prefix.get(c)
    val o = byObject.get(c)
    val exactHit = e.has and rows == e.rows
    val deferred = if (e.has) matchedPrefix(rows, e.rows) else 0
    val prefixHit = p.has and isPrefix(rows, p.rows)
    val objectHit = o.has
    val fresh = if (refused) -1 else image(rows)
    val k = current.get(c)
    val unchangedHit = not(txOpen.get(c)) and k.has and k.dv == dv.get(c) and k.ch == changes.get(c)
    all {
      last' = { live: true, conn: c, rows: rows, refused: refused,
        exactHit: exactHit, exactResult: if (exactHit) e.img else fresh,
        deferredCharge: charge(rows.slice(0, deferred)),
        prefixHit: prefixHit, prefixResult: if (prefixHit) p.img else fresh,
        objectHit: objectHit, objectResult: if (objectHit) o.img else fresh,
        unchangedHit: unchangedHit, unchangedResult: if (unchangedHit) k.img else fresh },
      exact' = if (not(refused) and not(exactHit)) exact.set(c, { has: true, rows: rows, img: fresh }) else exact,
      prefix' = if (not(refused) and not(prefixHit)) prefix.set(c, { has: true, rows: rows, img: fresh }) else prefix,
      byObject' = if (not(refused) and not(objectHit)) byObject.set(c, { has: true, rows: rows, img: fresh }) else byObject,
      // A capture of committed rows records the connection's currency.
      current' = if (not(refused) and not(txOpen.get(c)))
        current.set(c, { has: true, rows: rows, img: fresh, dv: dv.get(c), ch: changes.get(c) }) else current,
      committed' = committed, txOpen' = txOpen, overlay' = overlay,
      changes' = changes, dv' = dv, lastOp' = lastOp, pending' = pending, mode' = mode, lastDerive' = noDerived,
    }
  }

  action step = {
    nondet c = CONNS.oneOf()
    nondet v = VALUES.oneOf()
    nondet i = 0.to(MAX_ROWS - 1).oneOf()
    any { appendRow(c, v), rewrite(c, i, v), deleteLast(c), commit(c), rollback(c), read(c), beginVerify(c), derive(c) }
  }

  // Every remembered entry is the image of exactly its rows, which were admitted.
  val exactMemoConsistent = CONNS.forall(c => exact.get(c).has implies
    (admitted(exact.get(c).rows) and exact.get(c).img == image(exact.get(c).rows)))
  // THE invariant: every result equals the image of the rows visible to that capture.
  val exactResultIsCurrent = (last.live and not(last.refused)) implies last.exactResult == image(last.rows)
  // A refused capture never returns a remembered image.
  val refusedNeverHits = (last.live and last.refused) implies (not(last.exactHit) and last.exactResult == -1)
  // Deferred rows are bounded by an already admitted image: memory stays within LIMIT.
  val deferredBounded = last.live implies last.deferredCharge <= LIMIT
  // A derived postimage is the image of exactly the rows the transaction sees.
  val derivedIsCurrent = lastDerive.live implies lastDerive.img == image(lastDerive.rows)
  // An answer without a scan (recorded currency unchanged) is the image of the rows visible now.
  val unchangedIsCurrent = (last.live and last.unchangedHit) implies last.unchangedResult == image(last.rows)
  val safety = exactMemoConsistent and exactResultIsCurrent and refusedNeverHits and deferredBounded and
    derivedIsCurrent and unchangedIsCurrent
  // Broken variants: these invariants are EXPECTED to be violated.
  val prefixResultIsCurrent = (last.live and last.prefixHit) implies last.prefixResult == image(last.rows)
  val objectResultIsCurrent = (last.live and last.objectHit) implies last.objectResult == image(last.rows)
  // Reachability witnesses for the sound memo.
  val reachedHit = last.live and last.exactHit
  val reachedRefusal = last.live and last.refused
  val reachedMultiRowHit = last.live and last.exactHit and last.rows.length() >= 2
  val reachedOwnUncommittedRead = last.live and txOpen.get(last.conn) and not(last.exactHit)
  val reachedDerive = lastDerive.live
  // The readback after an adopted derivation answers without a scan.
  val reachedAdoptedAnswer = last.live and last.unchangedHit and last.rows.length() >= 2

  // Unchanged rows: the second capture is a hit with the same image.
  run hitTest = init.then(read(0)).then(read(0))
    .expect(safety and last.exactHit and last.exactResult == image([1]))
  // Another connection appends and commits: a miss, never the old image.
  run otherConnectionAppendTest = init.then(read(0)).then(appendRow(1, 2)).then(commit(1)).then(read(0))
    .expect(safety and not(last.exactHit) and last.exactResult == image([1, 2]))
  // Own uncommitted rewrite, then rollback: each capture sees its own visible rows.
  run ownWriteRollbackTest = init.then(appendRow(0, 2)).then(read(0)).then(rewrite(0, 1, 3)).then(read(0))
    .expect(safety and not(last.exactHit) and last.exactResult == image([1, 3]))
    .then(rollback(0)).then(read(0))
    .expect(safety and not(last.exactHit) and last.exactResult == image([1]))
  // Deletion makes the scan a strict prefix of the remembered rows: the prefix
  // memo serves the stale longer image, the exact memo does not.
  run deletionPrefixWitnessTest = init.then(appendRow(0, 2)).then(commit(0)).then(read(1))
    .then(deleteLast(0)).then(commit(0)).then(read(1))
    .expect(safety and not(last.exactHit) and last.prefixHit and not(prefixResultIsCurrent)
      and last.exactResult == image([1]))
  // A same-length rewrite by another connection: the object-keyed memo is stale.
  run rewriteObjectWitnessTest = init.then(read(0)).then(rewrite(1, 0, 2)).then(commit(1)).then(read(0))
    .expect(safety and last.objectHit and not(objectResultIsCurrent) and last.exactResult == image([2]))
  // Refusal: an over-limit image is never remembered; restoring the rows hits the old entry.
  run refusalTest = init.then(read(0)).then(appendRow(1, 3)).then(appendRow(1, 3)).then(commit(1)).then(read(0))
    .expect(safety and last.refused and not(last.exactHit) and exact.get(0).rows == [1])
    .then(deleteLast(1)).then(deleteLast(1)).then(commit(1)).then(read(0))
    .expect(safety and last.exactHit and last.exactResult == image([1]))

  // A source-bound append derives its postimage; after COMMIT the readback answers without a scan.
  run deriveAdoptTest = init.then(beginVerify(0)).then(appendRow(0, 2)).then(derive(0))
    .expect(safety and lastDerive.live and lastDerive.img == image([1, 2]))
    .then(commit(0)).then(read(0))
    .expect(safety and last.unchangedHit and last.unchangedResult == image([1, 2]))
  // An extra own write in the same transaction moves the change count by more than the append: no derivation.
  run extraWriteNoDeriveTest = init.then(beginVerify(0)).then(rewrite(0, 0, 2)).then(appendRow(0, 3)).then(derive(0).fail())
  // Another connection's commit during the transaction: the derivation is not adopted, so the readback scans.
  run foreignCommitNoAdoptTest = init.then(beginVerify(0)).then(appendRow(0, 2)).then(derive(0))
    .then(appendRow(1, 3)).then(commit(1)).then(commit(0)).then(read(0))
    .expect(safety and not(last.unchangedHit))
  // Broken: the remembered entry, stale after another connection's commit, is taken as the preimage.
  run foreignDeriveWitnessTest = initForeignDerive.then(read(0)).then(appendRow(1, 2)).then(commit(1))
    .then(beginVerify(0)).then(appendRow(0, 3)).then(derive(0))
    .expect(not(derivedIsCurrent))
  // Broken: deriving without the change count lets an extra own rewrite slip in.
  run uncountedDeriveWitnessTest = initUncountedDerive.then(beginVerify(0)).then(rewrite(0, 0, 2)).then(appendRow(0, 3))
    .then(derive(0))
    .expect(not(derivedIsCurrent))
}
