// Row 183 amendment (coordinator ruling under owner rule #28): Chat blueprint v6 (examples/chat/shares-v6-blueprint)
// carries its window charges in the replicated state and updates them by each operation's delta, and the shares
// capture continuation (examples/chat/src/v3-chat-shares.ts continueShippingChatSharesCapture) proves a message row
// once per frozen message node. Before this, every operation re-validated every held message and recomputed every
// charge (the reducer cannot memo: it runs sandboxed), and every fold step re-checked every kept row.
//
// The window is an ordered list of messages (oldest first), each with an author, an identity, a canonical size and the
// node (object) that holds it. Share rows name the holders; the budget depends on the row count and each holder's
// guarantee is the equal split. Operations:
//   message(au, id, sz) - a new message by a holder is appended; an exact retry (same identity and content) moves its
//                         message to the end; a conflicting retry or a non-holder is refused. Then reclaim: while the
//                         window is over budget, the oldest message of an author without a row (departed) leaves, or,
//                         when there is none, the oldest message of a holder above its guarantee.
//   capacity(rows)      - an admin's share update installs new rows (the budget can shrink), then reclaim.
//   migration(record)   - an inherited state replaces the (empty) window. The record is an operation argument, not a
//                         held state: it is checked in full (identities unique, carried charges equal to their
//                         recomputation, within the budget), or refused.
//   snapshot            - a digest-authenticated import: the held state becomes exactly an honest replica's state
//                         (the digest binds the bytes, carried charges included), in fresh nodes.
//   write(i, sz)        - a retained reference writes into the message node at window position i after it was
//                         captured (only possible on an unfrozen node).
//
// The reference is the full path (the reducer before this change, and the debug cross-check's full capture): the held
// state is re-validated on every operation and every charge is recomputed from the messages. The delta path (fix):
//   - the held state is a reducer output, the authenticated genesis or a digest-authenticated import: it is not
//     re-checked; the operation checks only its own new message;
//   - the state carries total and per-holder charges, updated by each append, removal and row change (a row added for
//     an author with messages in the window takes that author's sum, which exists only when departed bytes do);
//   - the migration record keeps its full check;
//   - the projection's capture memo is keyed by frozen message nodes (immutable): a known node keeps its measured size;
//     a new node is measured and its identity checked against the window; the carried charges are compared with the
//     sizes. A node is a message record instance: a new message, a migration row and a snapshot row are fresh nodes;
//     a retry or a removal moves nodes. The memo entry of a node rides in its record (`ms`, -1 when unknown), which is
//     a node-keyed map that Apalache can check (nodes never return once they leave the window).
//
// Modes (mutants):
//   fix                - as above.
//   full               - the pre-fix reducer (re-checks every held row on every operation). Safe; violates
//                        workBounded.
//   staleMemo          - the capture memo is keyed by message identity instead of node: a message evicted and later
//                        re-sent under the same identity with other content keeps the old size (violates
//                        memoEqualsFull).
//   unfrozenKey        - the capture memo takes unfrozen nodes as keys: a later write into such a node keeps its old
//                        size (violates memoEqualsFull).
//   missedDelta        - reclaim lowers the total but not the removed message's holder charge (violates
//                        carriedEqualsFull).
//   skipMigrationCheck - the migration record's state is trusted like a held state (violates carriedEqualsFull: a
//                        record with wrong carried charges is installed).
//
// Invariants:
//   agree             - the delta path refuses exactly when the full path does and holds the same window and rows;
//   carriedEqualsFull - the carried total and per-holder charges equal their recomputation from the window;
//   memoEqualsFull    - the capture continuation accepts exactly when the full capture does, with the same total;
//   workBounded       - an operation checks at most its own new rows (its message, or the record's rows).
module chatSharesV6Delta {
  // ms: the capture memo's entry for this node (its measured size, or -1).
  type Msg = { au: int, id: int, sz: int, nd: int, ms: int }
  type St = { w: int -> Msg, n: int, total: int, held: int -> int, ok: bool }
  // A migration record: two messages (or one twice), with carried charges, honest or not.
  type MigRec = { a: Msg, b: Msg, n: int, total: int, h1: int, h2: int }

  pure val POS = 1.to(6)
  pure val AUTHORS = Set(1, 2, 3)
  pure val IDS = Set(1, 2)
  pure val SIZES = Set(1, 2)
  pure val ROWSETS = Set(Set(1, 2), Set(1), Set(2, 3))
  pure val MAXN = 40
  pure val KEYS = Set(11, 12, 21, 22, 31, 32)
  pure val NONE: Msg = { au: 0, id: 0, sz: 0, nd: 0, ms: -1 }
  pure val EMPTYW: int -> Msg = POS.mapBy(_ => NONE)
  pure val ZERO: int -> int = AUTHORS.mapBy(_ => 0)

  pure def budgetOf(rows: Set[int]): int = if (rows.size() == 1) 6 else 4
  pure def guaranteeOf(rows: Set[int]): int = budgetOf(rows) / rows.size()
  pure def keyOf(m: Msg): int = m.au * 10 + m.id
  pure def sumW(w: int -> Msg, n: int): int = POS.fold(0, (acc, i) => if (i <= n) acc + w.get(i).sz else acc)
  pure def chargeW(w: int -> Msg, n: int, a: int): int =
    POS.fold(0, (acc, i) => if (i <= n and w.get(i).au == a) acc + w.get(i).sz else acc)
  pure def minIdx(s: Set[int]): int = s.fold(0, (acc, i) => if (acc == 0 or i < acc) i else acc)
  pure def removeAt(w: int -> Msg, n: int, k: int): int -> Msg =
    POS.mapBy(i => if (i < k) w.get(i) else if (i < n) w.get(i + 1) else NONE)
  pure def sameContent(a: int -> Msg, an: int, b: int -> Msg, bn: int): bool =
    an == bn and POS.forall(i => i > an or (a.get(i).au == b.get(i).au and a.get(i).id == b.get(i).id and a.get(i).sz == b.get(i).sz))
  pure def uniqueW(w: int -> Msg, n: int): bool =
    POS.forall(i => POS.forall(j => i == j or i > n or j > n or keyOf(w.get(i)) != keyOf(w.get(j))))
  pure def heldOk(st: St, rows: Set[int]): bool =
    st.total == sumW(st.w, st.n) and rows.forall(a => st.held.get(a) == chargeW(st.w, st.n, a))
  pure def chargeSized(w: int -> Msg, n: int, sizes: int -> int, a: int): int =
    POS.fold(0, (acc, i) => if (i <= n and w.get(i).au == a) acc + sizes.get(i) else acc)
  pure def recomputed(w: int -> Msg, n: int, rows: Set[int]): int -> int =
    AUTHORS.mapBy(a => if (rows.contains(a)) chargeW(w, n, a) else 0)

  // One reclaim step of the full path: charges recomputed from the window.
  pure def reclaimFull(st: St, rows: Set[int]): St =
    if (not(st.ok) or sumW(st.w, st.n) <= budgetOf(rows)) st
    else {
      val dep = minIdx(POS.filter(i => i <= st.n and not(rows.contains(st.w.get(i).au))))
      val sur = minIdx(POS.filter(i => i <= st.n and rows.contains(st.w.get(i).au)
                                   and chargeW(st.w, st.n, st.w.get(i).au) > guaranteeOf(rows)))
      val idx = if (dep > 0) dep else sur
      if (idx == 0) { ...st, ok: false }
      else { ...st, w: removeAt(st.w, st.n, idx), n: st.n - 1 }
    }
  // One reclaim step of the delta path: carried charges; departed bytes are the total less the holders' charges.
  pure def reclaimDelta(st: St, rows: Set[int], missed: bool): St =
    if (not(st.ok) or st.total <= budgetOf(rows)) st
    else {
      val departed = st.total - rows.fold(0, (acc, a) => acc + st.held.get(a))
      val dep = if (departed > 0) minIdx(POS.filter(i => i <= st.n and not(rows.contains(st.w.get(i).au)))) else 0
      val sur = minIdx(POS.filter(i => i <= st.n and rows.contains(st.w.get(i).au)
                                   and st.held.get(st.w.get(i).au) > guaranteeOf(rows)))
      val idx = if (dep > 0) dep else sur
      if (idx == 0) { ...st, ok: false }
      else {
        val m = st.w.get(idx)
        { ...st, w: removeAt(st.w, st.n, idx), n: st.n - 1, total: st.total - m.sz,
          held: if (rows.contains(m.au) and not(missed)) st.held.set(m.au, st.held.get(m.au) - m.sz) else st.held }
      }
    }
  // Reclaim runs until the window fits; three steps always suffice here (an append adds at most 2 over the budget,
  // and a row change shrinks the budget by at most 2; every message is at least 1).
  pure def reclaimFullAll(st: St, rows: Set[int]): St = {
    val r = reclaimFull(reclaimFull(reclaimFull(st, rows), rows), rows)
    if (r.ok and sumW(r.w, r.n) > budgetOf(rows)) { ...r, ok: false } else r
  }
  pure def reclaimDeltaAll(st: St, rows: Set[int], missed: bool): St = {
    val r = reclaimDelta(reclaimDelta(reclaimDelta(st, rows, missed), rows, missed), rows, missed)
    if (r.ok and r.total > budgetOf(rows)) { ...r, ok: false } else r
  }

  // The migration records the model offers.
  pure val REC_OK: MigRec = {
    a: { au: 1, id: 1, sz: 2, nd: 0, ms: -1 }, b: { au: 2, id: 1, sz: 1, nd: 0, ms: -1 }, n: 2, total: 3, h1: 2, h2: 1
  }
  pure val RECORDS: Set[MigRec] = Set(
    REC_OK,
    { ...REC_OK, total: 2 },
    { ...REC_OK, h1: 1, h2: 2 },
    { a: { au: 1, id: 1, sz: 1, nd: 0, ms: -1 }, b: { au: 1, id: 1, sz: 1, nd: 0, ms: -1 }, n: 2, total: 2, h1: 2, h2: 0 }
  )

  var mode: str
  var rows: Set[int]
  var ref: St
  var del: St
  var refRefused: bool
  var delRefused: bool
  var nextNode: int
  var rowChecks: int
  var newRows: int
  // staleMemo's capture memo, keyed by identity (au * 10 + id) instead of node; the node-keyed memo rides in `Msg.ms`.
  var memoById: int -> int
  var pOk: bool
  var fOk: bool
  var pTotal: int
  var fTotal: int

  action initWith(m: str): bool = all {
    mode' = m,
    rows' = Set(1, 2),
    ref' = { w: EMPTYW, n: 0, total: 0, held: ZERO, ok: true },
    del' = { w: EMPTYW, n: 0, total: 0, held: ZERO, ok: true },
    refRefused' = false,
    delRefused' = false,
    nextNode' = 1,
    rowChecks' = 0,
    newRows' = 0,
    memoById' = KEYS.mapBy(_ => -1),
    pOk' = true,
    fOk' = true,
    pTotal' = 0,
    fTotal' = 0,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initStaleMemo = initWith("staleMemo")
  action initUnfrozenKey = initWith("unfrozenKey")
  action initMissedDelta = initWith("missedDelta")
  action initSkipMigrationCheck = initWith("skipMigrationCheck")

  // The projection's capture of the delta path's state (after every committed operation): the memo hit of each row,
  // the size it uses, and the window with every row's node now known.
  pure def provedAt(md: str, byId: int -> int, st: St, i: int): bool =
    i <= st.n and (if (md == "staleMemo") byId.get(keyOf(st.w.get(i))) >= 0 else st.w.get(i).ms >= 0)
  pure def sizeAt(md: str, byId: int -> int, st: St, i: int): int =
    if (not(provedAt(md, byId, st, i))) st.w.get(i).sz
    else if (md == "staleMemo") byId.get(keyOf(st.w.get(i)))
    else st.w.get(i).ms
  action captureWith(st: St, r: Set[int]): bool = {
    val sizeOf = POS.mapBy(i => sizeAt(mode, memoById, st, i))
    val pt = POS.fold(0, (acc, i) => if (i <= st.n) acc + sizeOf.get(i) else acc)
    // A new row's identity is checked against the whole window; known rows came unique from the prior capture.
    val newUnique = POS.forall(i => i > st.n or provedAt(mode, memoById, st, i) or
      POS.forall(j => j == i or j > st.n or keyOf(st.w.get(j)) != keyOf(st.w.get(i))))
    val ft = sumW(st.w, st.n)
    all {
      pTotal' = pt,
      fTotal' = ft,
      pOk' = (newUnique and pt <= budgetOf(r) and st.total == pt and r.forall(a => st.held.get(a) == chargeSized(st.w, st.n, sizeOf, a))),
      fOk' = (uniqueW(st.w, st.n) and ft <= budgetOf(r) and heldOk(st, r)),
      // Every row of the captured window is now known: by node (fix: adopted nodes are frozen; unfrozenKey takes any
      // node, which is what lets a later write go unnoticed), or by identity (staleMemo).
      del' = { ...st, w: POS.mapBy(i => if (i <= st.n) { ...st.w.get(i), ms: sizeOf.get(i) } else st.w.get(i)) },
      memoById' = KEYS.mapBy(k =>
        if (POS.exists(i => i <= st.n and keyOf(st.w.get(i)) == k))
          sizeOf.get(minIdx(POS.filter(i => i <= st.n and keyOf(st.w.get(i)) == k)))
        else memoById.get(k)),
    }
  }

  // Commits both paths' results (a refusal keeps the prior state) and captures the delta path's state.
  action commitWith(r2: Set[int], rNext: St, dNext: St, checks: int, fresh: int, nodes: int): bool = {
    val rOk = rNext.ok
    val dOk = dNext.ok
    val dKept = if (dOk) dNext else del
    all {
      ref' = if (rOk) rNext else ref,
      refRefused' = not(rOk),
      delRefused' = not(dOk),
      rows' = if (rOk) r2 else rows,
      nextNode' = nextNode + nodes,
      rowChecks' = checks,
      newRows' = fresh,
      mode' = mode,
      captureWith(dKept, if (dOk) r2 else rows),
    }
  }

  action message(au: int, id: int, sz: int): bool = {
    val m = { au: au, id: id, sz: sz, nd: nextNode, ms: -1 }
    // Full path.
    val rIdx = minIdx(POS.filter(i => i <= ref.n and keyOf(ref.w.get(i)) == keyOf(m)))
    val rNext =
      if (rIdx > 0)
        (if (ref.w.get(rIdx).sz != sz) { ...ref, ok: false }
         else { ...ref, w: removeAt(ref.w, ref.n, rIdx).set(ref.n, ref.w.get(rIdx)) })
      else if (not(rows.contains(au))) { ...ref, ok: false }
      else reclaimFullAll({ ...ref, w: ref.w.set(ref.n + 1, m), n: ref.n + 1 }, rows)
    // Delta path: the held state is not re-checked; charges move by the delta.
    val dIdx = minIdx(POS.filter(i => i <= del.n and keyOf(del.w.get(i)) == keyOf(m)))
    val dNext =
      if (dIdx > 0)
        (if (del.w.get(dIdx).sz != sz) { ...del, ok: false }
         else { ...del, w: removeAt(del.w, del.n, dIdx).set(del.n, del.w.get(dIdx)) })
      else if (not(rows.contains(au))) { ...del, ok: false }
      else reclaimDeltaAll({ ...del, w: del.w.set(del.n + 1, m), n: del.n + 1, total: del.total + sz,
                             held: del.held.set(au, del.held.get(au) + sz) }, rows, mode == "missedDelta")
    all {
      del.n < 5,
      commitWith(rows, rNext, dNext, 1 + (if (mode == "full") del.n else 0), 1, 1),
    }
  }

  action capacity(r2: Set[int]): bool = {
    val rNext = reclaimFullAll(ref, r2)
    val departed = del.total - rows.fold(0, (acc, a) => acc + del.held.get(a))
    val held2 = AUTHORS.mapBy(a =>
      if (not(r2.contains(a))) 0
      else if (rows.contains(a)) del.held.get(a)
      else if (departed > 0) chargeW(del.w, del.n, a)
      else 0)
    val dNext = reclaimDeltaAll({ ...del, held: held2 }, r2, mode == "missedDelta")
    commitWith(r2, rNext, dNext, if (mode == "full") del.n else 0, 0, 0)
  }

  action migration(rec: MigRec): bool = {
    val w = EMPTYW.set(1, { ...rec.a, nd: nextNode, ms: -1 }).set(2, { ...rec.b, nd: nextNode + 1, ms: -1 })
    val held = AUTHORS.mapBy(a => if (a == 1) rec.h1 else if (a == 2) rec.h2 else 0)
    val candidate: St = { w: w, n: rec.n, total: rec.total, held: held, ok: true }
    val checked = uniqueW(w, rec.n) and heldOk(candidate, rows) and rec.total <= budgetOf(rows)
    val rNext = if (ref.n == 0 and checked) candidate else { ...ref, ok: false }
    val dNext = if (del.n == 0 and (checked or mode == "skipMigrationCheck")) candidate else { ...del, ok: false }
    commitWith(rows, rNext, dNext, if (mode == "skipMigrationCheck") 0 else rec.n, rec.n, 2)
  }

  // A digest-authenticated import of an honest replica's state (the full path's), in fresh nodes.
  action snapshot: bool = {
    val w = POS.mapBy(i => if (i <= ref.n) { ...ref.w.get(i), nd: nextNode + i, ms: -1 } else NONE)
    val st: St = { w: w, n: ref.n, total: sumW(ref.w, ref.n), held: recomputed(ref.w, ref.n, rows), ok: true }
    commitWith(rows, ref, st, 0, 0, 6)
  }

  // A retained write into a captured message node: a frozen (adopted) node refuses it; only unfrozenKey's nodes take it.
  action write(i: int, sz: int): bool = all {
    mode == "unfrozenKey",
    i <= del.n,
    del' = { ...del, w: del.w.set(i, { ...del.w.get(i), sz: sz }) },
    mode' = mode, rows' = rows, ref' = ref, refRefused' = refRefused, delRefused' = delRefused, nextNode' = nextNode,
    rowChecks' = 0, newRows' = 0, memoById' = memoById, pOk' = pOk, fOk' = fOk, pTotal' = pTotal, fTotal' = fTotal,
  }

  action step = all {
    nextNode + 6 <= MAXN,
    any {
      { nondet au = AUTHORS.oneOf() nondet id = IDS.oneOf() nondet sz = SIZES.oneOf() message(au, id, sz) },
      { nondet r2 = ROWSETS.oneOf() capacity(r2) },
      { nondet rec = RECORDS.oneOf() migration(rec) },
      snapshot,
      { nondet i = POS.oneOf() nondet sz = SIZES.oneOf() write(i, sz) },
    },
  }

  val agree = refRefused == delRefused and sameContent(ref.w, ref.n, del.w, del.n)
  val carriedEqualsFull = heldOk(del, rows)
  val memoEqualsFull = pOk == fOk and (not(fOk) or pTotal == fTotal)
  val workBounded = rowChecks <= newRows
  val safety = agree and carriedEqualsFull and memoEqualsFull and workBounded

  // Witnesses (the simulator reaches each; `quint run --invariant not(...)`).
  val reclaimedSurplus = del.n >= 3 and del.total == budgetOf(rows)
  val migrationRefused = delRefused and del.n == 0 and nextNode > 1
  val departedKept = del.n > 0 and POS.exists(i => i <= del.n and not(rows.contains(del.w.get(i).au)))

  // Runs.
  run fixAppendReclaimTest = init
    .then(message(1, 1, 1)).then(message(1, 2, 2)).then(message(2, 1, 2))
    .expect(safety and del.n == 2 and del.total == 4 and del.held.get(1) == 2 and del.held.get(2) == 2)
  run fixRetryTest = init
    .then(message(1, 1, 1)).then(message(2, 1, 1)).then(message(1, 1, 1))
    .expect(safety and del.w.get(2).au == 1 and del.total == 2)
  run fixConflictTest = init
    .then(message(1, 1, 1)).then(message(1, 1, 2))
    .expect(safety and delRefused and del.n == 1)
  run fixDepartedFirstTest = init
    .then(message(1, 1, 2)).then(message(2, 1, 2)).then(capacity(Set(2, 3))).then(message(3, 1, 2))
    .expect(safety and del.n == 2 and del.w.get(1).au == 2)
  run fixReturningHolderTest = init
    .then(message(1, 1, 2)).then(capacity(Set(2, 3))).then(capacity(Set(1, 2)))
    .expect(safety and del.held.get(1) == 2)
  run fixMigrationTest = init.then(migration(REC_OK)).expect(safety and del.n == 2 and del.total == 3)
  run fixMigrationRefusedTest = init.then(migration({ ...REC_OK, total: 2 })).expect(safety and delRefused)
  run fixSnapshotTest = init
    .then(message(1, 1, 1)).then(snapshot).then(message(2, 1, 2))
    .expect(safety and del.total == 3)
  run fullTest = initFull.then(message(1, 1, 1)).then(message(2, 1, 1)).expect(not(workBounded))
  run staleMemoTest = initStaleMemo
    .then(message(1, 1, 1)).then(message(1, 2, 2)).then(message(2, 1, 2)).then(message(1, 1, 2))
    .expect(not(memoEqualsFull))
  run unfrozenKeyTest = initUnfrozenKey
    .then(message(1, 1, 1)).then(write(1, 2)).then(message(2, 1, 1))
    .expect(not(memoEqualsFull))
  run missedDeltaTest = initMissedDelta
    .then(message(1, 1, 1)).then(message(1, 2, 2)).then(message(2, 1, 2))
    .expect(not(carriedEqualsFull))
  run skipMigrationCheckTest = initSkipMigrationCheck
    .then(migration({ ...REC_OK, total: 2 }))
    .expect(not(carriedEqualsFull))
}
