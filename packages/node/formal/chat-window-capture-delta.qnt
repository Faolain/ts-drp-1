// P2 (docs/realtime-latency/README.md row 182): the shipping Chat window format continues its state capture from the
// projection the room holds (examples/chat/src/v3-chat-window.ts continueShippingChatWindowCapture) instead of
// re-capturing the whole window through its canonical bytes on every fold step.
//
// A window is three slots; a slot holds a message (identity, author, text) or nothing (identity 0). A message's
// canonical size is a function of its content. The full capture accepts a window when its identities are unique and
// every author's charge (the sum of its messages' sizes) is within that author's ceiling; it returns the window and
// the charges. The continuation holds the last accepted window (its memo: each message and its measured size) and
// that window's ceilings. For the next window:
//   - A changed capacity goes to the full capture.
//   - A message equal in every field to a memo message with the same identity keeps the memo's size; any other
//     message is measured (one encode).
//   - Identities, charges and ceilings are checked over the whole window.
// The reducer may hand the capture any window: messages kept, evicted, reordered, edited under the same identity,
// repeated, or new; and the capacity may change.
//
// Modes:
//   fix               - as above.
//   full              - measures every message on every step. Safe; violates workBounded.
//   reuseById         - reuses a memo size by identity alone (an edited text keeps its old size): violates
//                       deltaEqualsFull.
//   skipUnique        - does not check that reused messages' identities are unique: violates deltaEqualsFull.
//   staleCapacity     - keeps the memo's ceilings after a capacity change: violates deltaEqualsFull.
//   chargesFromMemo   - charges the memo's totals plus the new messages (an evicted message stays charged):
//                       violates deltaEqualsFull.
//
// Invariants:
//   deltaEqualsFull - the continuation accepts exactly when the full capture does, with the same charges (and the
//                     same window: the slots are the input's in both);
//   workBounded     - the continuation measures at most the messages the memo did not prove.
module chatWindowCaptureDelta {
  pure val SLOTS = Set(1, 2, 3)
  pure val IDS = Set(0, 1, 2, 3)
  pure val AUTHORS = Set(1, 2)
  pure val TEXTS = Set(1, 2, 3)
  pure val CEILINGS = Set(3, 5, 7)

  var mode: str
  // The memo: the last accepted window, slot by slot (identity 0: empty), and its ceilings.
  var mid: int -> int
  var mau: int -> int
  var mtx: int -> int
  var pc1: int
  var pc2: int
  // The last step's outcome.
  var fOk: bool
  var dOk: bool
  var fc1: int
  var fc2: int
  var dc1: int
  var dc2: int
  var encodes: int
  var unproved: int

  pure def bytesOf(text: int): int = text + 1
  pure val EMPTY: int -> int = SLOTS.mapBy(_ => 0)

  // The memo proves slot s of the next window when some memo slot holds the same identity (and, unless reuseById,
  // the same author and text).
  pure def provedBy(m: str, id: int, au: int, tx: int, xid: int -> int, xau: int -> int, xtx: int -> int): bool =
    id > 0 and SLOTS.exists(j => xid.get(j) == id and (m == "reuseById" or (xau.get(j) == au and xtx.get(j) == tx)))
  // The size the continuation charges for a proved message: the memo's measured size of that identity.
  pure def memoSize(id: int, xid: int -> int, xtx: int -> int): int =
    SLOTS.fold(0, (acc, j) => if (xid.get(j) == id) bytesOf(xtx.get(j)) else acc)
  pure def unique(id: int -> int): bool =
    SLOTS.forall(a => SLOTS.forall(b => a == b or id.get(a) == 0 or id.get(a) != id.get(b)))
  pure def chargeWith(author: int, id: int -> int, au: int -> int, sz: int -> int): int =
    SLOTS.fold(0, (acc, s) => if (id.get(s) > 0 and au.get(s) == author) acc + sz.get(s) else acc)
  pure def charge(author: int, id: int -> int, au: int -> int, tx: int -> int): int =
    chargeWith(author, id, au, SLOTS.mapBy(s => bytesOf(tx.get(s))))

  action initWith(m: str): bool = all {
    mode' = m, mid' = EMPTY, mau' = SLOTS.mapBy(_ => 1), mtx' = SLOTS.mapBy(_ => 1), pc1' = 5, pc2' = 5,
    fOk' = true, dOk' = true, fc1' = 0, fc2' = 0, dc1' = 0, dc2' = 0, encodes' = 0, unproved' = 0,
  }
  action init = initWith("fix")
  action initFull = initWith("full")
  action initReuseById = initWith("reuseById")
  action initSkipUnique = initWith("skipUnique")
  action initStaleCapacity = initWith("staleCapacity")
  action initChargesFromMemo = initWith("chargesFromMemo")

  action captureWith(id: int -> int, au: int -> int, tx: int -> int, c1: int, c2: int): bool = {
    // The full capture.
    val f1 = charge(1, id, au, tx)
    val f2 = charge(2, id, au, tx)
    val fullOk = unique(id) and f1 <= c1 and f2 <= c2
    // The continuation.
    val sameCapacity = c1 == pc1 and c2 == pc2
    val delegated = not(sameCapacity) and mode != "staleCapacity"
    val proved = SLOTS.mapBy(s => provedBy(mode, id.get(s), au.get(s), tx.get(s), mid, mau, mtx))
    val sizeOf = SLOTS.mapBy(s => if (proved.get(s)) memoSize(id.get(s), mid, mtx) else bytesOf(tx.get(s)))
    val newSizes = SLOTS.mapBy(s => if (proved.get(s)) 0 else bytesOf(tx.get(s)))
    val d1 = if (mode == "chargesFromMemo") charge(1, mid, mau, mtx) + chargeWith(1, id, au, newSizes) else chargeWith(1, id, au, sizeOf)
    val d2 = if (mode == "chargesFromMemo") charge(2, mid, mau, mtx) + chargeWith(2, id, au, newSizes) else chargeWith(2, id, au, sizeOf)
    val uniqueChecked =
      if (mode == "skipUnique")
        SLOTS.forall(a => SLOTS.forall(b => a == b or id.get(a) == 0 or proved.get(a) or proved.get(b) or id.get(a) != id.get(b)))
      else unique(id)
    val e1 = if (mode == "staleCapacity") pc1 else c1
    val e2 = if (mode == "staleCapacity") pc2 else c2
    val contOk = uniqueChecked and d1 <= e1 and d2 <= e2
    val measured = SLOTS.filter(s => id.get(s) > 0 and (mode == "full" or not(proved.get(s)))).size()
    val notProved = SLOTS.filter(s => id.get(s) > 0 and not(provedBy("fix", id.get(s), au.get(s), tx.get(s), mid, mau, mtx))).size()
    all {
      fOk' = fullOk,
      fc1' = f1,
      fc2' = f2,
      dOk' = if (delegated) fullOk else contOk,
      dc1' = if (delegated) f1 else d1,
      dc2' = if (delegated) f2 else d2,
      encodes' = if (delegated) 0 else measured,
      unproved' = if (delegated) 0 else notProved,
      // The room keeps the accepted window as its next memo; a refused step leaves the memo where it was.
      mid' = if (fullOk) id else mid,
      mau' = if (fullOk) au else mau,
      mtx' = if (fullOk) tx else mtx,
      pc1' = if (fullOk) c1 else pc1,
      pc2' = if (fullOk) c2 else pc2,
      mode' = mode,
    }
  }

  action step = {
    nondet i1 = IDS.oneOf()
    nondet i2 = IDS.oneOf()
    nondet i3 = IDS.oneOf()
    nondet a1 = AUTHORS.oneOf()
    nondet a2 = AUTHORS.oneOf()
    nondet a3 = AUTHORS.oneOf()
    nondet t1 = TEXTS.oneOf()
    nondet t2 = TEXTS.oneOf()
    nondet t3 = TEXTS.oneOf()
    nondet c1 = CEILINGS.oneOf()
    nondet c2 = CEILINGS.oneOf()
    captureWith(Map(1 -> i1, 2 -> i2, 3 -> i3), Map(1 -> a1, 2 -> a2, 3 -> a3), Map(1 -> t1, 2 -> t2, 3 -> t3), c1, c2)
  }

  val deltaEqualsFull = dOk == fOk and (not(fOk) or (dc1 == fc1 and dc2 == fc2))
  val workBounded = encodes <= unproved
  val safety = deltaEqualsFull and workBounded

  // Witnesses (the simulator reaches each; `quint run --invariant not(...)`).
  val reusedSome = fOk and dOk and unproved < SLOTS.filter(s => mid.get(s) > 0).size()
  val refusedOverCeiling = not(fOk) and unique(mid)

  // Runs.
  pure def w(a: int, b: int, c: int): int -> int = Map(1 -> a, 2 -> b, 3 -> c)
  run fixKeepsAndAppendsTest = init
    .then(captureWith(w(1, 2, 0), w(1, 2, 1), w(1, 1, 1), 5, 5))
    .then(captureWith(w(1, 2, 3), w(1, 2, 1), w(1, 1, 2), 5, 5))
    .expect(fOk and dOk and dc1 == 5 and encodes == 1 and unproved == 1)
  run fixEvictedIsNotChargedTest = init
    .then(captureWith(w(1, 2, 0), w(1, 1, 1), w(1, 1, 1), 5, 5))
    .then(captureWith(w(2, 3, 0), w(1, 1, 1), w(1, 2, 1), 5, 5))
    .expect(fOk and dOk and dc1 == 5 and encodes == 1)
  run fixEditedTextIsMeasuredTest = init
    .then(captureWith(w(1, 0, 0), w(1, 1, 1), w(1, 1, 1), 3, 3))
    .then(captureWith(w(1, 0, 0), w(1, 1, 1), w(3, 1, 1), 3, 3))
    .expect(not(fOk) and not(dOk) and encodes == 1)
  run fixCapacityChangeDelegatesTest = init
    .then(captureWith(w(1, 2, 0), w(1, 1, 1), w(1, 1, 1), 5, 5))
    .then(captureWith(w(1, 2, 0), w(1, 1, 1), w(1, 1, 1), 3, 5))
    .expect(not(fOk) and not(dOk) and encodes == 0)
  run fullMeasuresEverythingTest = initFull
    .then(captureWith(w(1, 2, 0), w(1, 2, 1), w(1, 1, 1), 5, 5))
    .then(captureWith(w(1, 2, 0), w(1, 2, 1), w(1, 1, 1), 5, 5))
    .expect(deltaEqualsFull and not(workBounded))
  run reuseByIdTest = initReuseById
    .then(captureWith(w(1, 0, 0), w(1, 1, 1), w(1, 1, 1), 3, 3))
    .then(captureWith(w(1, 0, 0), w(1, 1, 1), w(3, 1, 1), 3, 3))
    .expect(not(deltaEqualsFull))
  run skipUniqueTest = initSkipUnique
    .then(captureWith(w(1, 0, 0), w(1, 1, 1), w(1, 1, 1), 7, 7))
    .then(captureWith(w(1, 1, 0), w(1, 1, 1), w(1, 1, 1), 7, 7))
    .expect(not(deltaEqualsFull))
  run staleCapacityTest = initStaleCapacity
    .then(captureWith(w(1, 2, 0), w(1, 1, 1), w(1, 1, 1), 5, 5))
    .then(captureWith(w(1, 2, 0), w(1, 1, 1), w(1, 1, 1), 3, 5))
    .expect(not(deltaEqualsFull))
  run chargesFromMemoTest = initChargesFromMemo
    .then(captureWith(w(1, 2, 0), w(1, 1, 1), w(1, 1, 1), 5, 5))
    .then(captureWith(w(2, 3, 0), w(1, 1, 1), w(1, 2, 1), 5, 5))
    .expect(not(deltaEqualsFull))
}
