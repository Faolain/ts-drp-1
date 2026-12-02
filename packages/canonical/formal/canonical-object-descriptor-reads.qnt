// How the canonical encoders read a plain object's own properties
// (packages/canonical/src/internal/codec.ts: ownDataProperties, used by writeValue and encodeInternal).
//
// The bytes are sorted, so key order never reaches them; it is observable only through caller
// code: Proxy traps, which nested value is traversed (and therefore which error wins) first. The
// v1 contract, from Object.keys(Object.getOwnPropertyDescriptors(value)), is:
//   1. one [[OwnPropertyKeys]] (the key list a Proxy returns, symbols included, in any order);
//   2. one [[GetOwnProperty]] per listed key, in list order, all before any value is traversed;
//   3. values traversed in ordinary-object enumeration order: canonical array indices ascending,
//      then the other string keys in list order; symbols are read in step 2 and then ignored.
//
// Keys: "0" "2" "10" are canonical array indices; "b" "a" "01" are not; "S" is a symbol.
// The object's key list is chosen one key at a time (every list of up to MAX_KEYS distinct keys).
//
// Modes:
//   fix      - the implementation: one key list, then one descriptor read per key in list order,
//              then traversal in ordinary order (re-sorted only when a list is out of order).
//   table    - the pre-fix rule: one descriptor TABLE per object (getOwnPropertyDescriptors), then
//              its Object.keys order. Same observations; one table build per object (the cost).
//   rawOrder - broken: traverses in list order (skips the re-sort). A Proxy listing "b" before
//              "0" (or "10" before "2") sees values traversed out of v1 order.
//   lazy     - broken: reads each descriptor just before traversing its value, in traversal
//              order. A nested value's traps run before later descriptors are read.
//
// Invariants:
//   readsInListOrder   - descriptor reads follow the key list exactly (symbols included);
//   readsBeforeValues  - no value is traversed before every descriptor is read;
//   ordinaryTraversal  - the values traversed so far are a prefix of the ordinary order;
//   noDescriptorTable  - no descriptor table is built (cost).
module canonicalObjectDescriptorReads {
  pure val ALL_KEYS = Set("0", "2", "10", "b", "a", "01", "S")
  pure val INDEX_ASCENDING = ["0", "2", "10"]
  pure val MAX_KEYS = 4

  pure def isIndex(key: str): bool = Set("0", "2", "10").contains(key)
  pure def isString(key: str): bool = key != "S"
  pure def hasKey(ownKeys: List[str], key: str): bool = ownKeys.foldl(false, (found, k) => found or k == key)
  pure def ordinary(ownKeys: List[str]): List[str] =
    INDEX_ASCENDING.select(k => hasKey(ownKeys, k)).concat(ownKeys.select(k => isString(k) and not(isIndex(k))))
  pure def stringsInListOrder(ownKeys: List[str]): List[str] = ownKeys.select(k => isString(k))
  pure def prefixOf(prefix: List[str], whole: List[str]): bool =
    prefix.length() <= whole.length() and prefix == whole.slice(0, prefix.length())

  var mode: str
  var ownKeys: List[str]        // what [[OwnPropertyKeys]] returns
  var listing: bool          // the key list is still being chosen
  var reads: List[str]       // [[GetOwnProperty]] calls, in order
  var traversed: List[str]   // values traversed, in order
  var tables: int            // descriptor tables built

  action initWith(m: str): bool = all {
    mode' = m, ownKeys' = [], listing' = true, reads' = [], traversed' = [], tables' = 0,
  }
  action init = initWith("fix")
  action initTable = initWith("table")
  action initRawOrder = initWith("rawOrder")
  action initLazy = initWith("lazy")

  action unchangedButTraversal = all { mode' = mode, ownKeys' = ownKeys, listing' = listing }

  // Choose the object's key list one key at a time, then stop.
  action addKey = all {
    listing, ownKeys.length() < MAX_KEYS,
    nondet key = ALL_KEYS.filter(k => not(hasKey(ownKeys, k))).oneOf()
    all { ownKeys' = ownKeys.append(key), mode' = mode, listing' = listing, reads' = reads, traversed' = traversed, tables' = tables },
  }
  action finishKeys = all {
    listing,
    listing' = false, mode' = mode, ownKeys' = ownKeys, reads' = reads, traversed' = traversed, tables' = tables,
  }

  // The pre-fix table build: every descriptor read at once, in list order.
  action buildTable = all {
    not(listing), mode == "table", tables == 0,
    reads' = ownKeys, tables' = tables + 1, traversed' = traversed, unchangedButTraversal,
  }

  // One descriptor read, in list order (fix, rawOrder).
  action readNext = all {
    not(listing), mode == "fix" or mode == "rawOrder", reads.length() < ownKeys.length(),
    reads' = reads.append(ownKeys[reads.length()]), tables' = tables, traversed' = traversed, unchangedButTraversal,
  }

  // Traverse the next value: after all reads, in each mode's order.
  action traverseNext = all {
    not(listing), mode != "lazy", reads.length() == ownKeys.length(), mode != "table" or tables == 1,
    val order = if (mode == "rawOrder") stringsInListOrder(ownKeys) else ordinary(ownKeys)
    all {
      traversed.length() < order.length(),
      traversed' = traversed.append(order[traversed.length()]), reads' = reads, tables' = tables, unchangedButTraversal,
    },
  }

  // The lazy control: read a descriptor just before traversing its value.
  action lazyNext = all {
    not(listing), mode == "lazy",
    val order = ordinary(ownKeys)
    all {
      traversed.length() < order.length(),
      val key = order[traversed.length()]
      all { reads' = reads.append(key), traversed' = traversed.append(key), tables' = tables, unchangedButTraversal },
    },
  }

  action stutter = all {
    mode' = mode, ownKeys' = ownKeys, listing' = listing, reads' = reads, traversed' = traversed, tables' = tables,
  }

  action step = any { addKey, finishKeys, buildTable, readNext, traverseNext, lazyNext, stutter }

  val readsInListOrder = prefixOf(reads, ownKeys)
  val readsBeforeValues = traversed.length() > 0 implies reads.length() == ownKeys.length()
  val ordinaryTraversal = prefixOf(traversed, ordinary(ownKeys))
  val noDescriptorTable = tables == 0
  val safety = readsInListOrder and readsBeforeValues and ordinaryTraversal

  // Witnesses.
  action listOf(ks: List[str]): bool = all {
    mode' = mode, ownKeys' = ks, listing' = false, reads' = reads, traversed' = traversed, tables' = tables,
  }
  run fixReordersProxyListTest = init.then(listOf(["b", "10", "S", "2"]))
    .then(readNext).then(readNext).then(readNext).then(readNext)
    .then(traverseNext).then(traverseNext).then(traverseNext)
    .expect(reads == ["b", "10", "S", "2"] and traversed == ["2", "10", "b"] and safety and noDescriptorTable)
  run tableObservesTheSameTest = initTable.then(listOf(["b", "10", "S", "2"])).then(buildTable)
    .then(traverseNext).then(traverseNext).then(traverseNext)
    .expect(reads == ["b", "10", "S", "2"] and traversed == ["2", "10", "b"] and safety and not(noDescriptorTable))
  run rawOrderBreaksTest = initRawOrder.then(listOf(["b", "0"])).then(readNext).then(readNext).then(traverseNext)
    .expect(traversed == ["b"] and not(ordinaryTraversal))
  run lazyBreaksTest = initLazy.then(listOf(["a", "b"])).then(lazyNext)
    .expect(traversed == ["a"] and not(readsBeforeValues))
}
