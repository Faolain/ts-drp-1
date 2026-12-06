// When an issuance retirement image may take a row's census fact (width, depth flag, exact bytes) in place of
// encoding the row again (packages/issuance-store/src/retirement.ts withIssuanceRetirementRowFacts, used by
// acquireRetirementControl in packages/storage-node/src/internal/node-issuance-store.ts).
//
// The transition's snapshot rows are private to its closure and never mutated (every transition function is pure).
// Their facts are indexed by row object; while a transition function runs (one synchronous call) every image it
// computes takes an indexed row's fact and measures any other row. A fact is a pure function of its row's content,
// so it equals a fresh measurement while that object is unchanged. A target keeps some snapshot row objects and
// drops or replaces others, so positions shift: facts are found by object, never by position.
//
// Objects 0..2 are the snapshot's private rows (contents 0, 10, 20); the target keeps rows 1 and 2 (row 0 retired),
// so target position i holds snapshot position i + 1. Object 3 is a row some caller holds (a census result it was
// handed) and may mutate at any time.
//
// Modes:
//   fix        - facts of the private rows only, found by object.
//   original   - no facts: every image measures every row (sound; violates keptRowsUnmeasured).
//   sharedRows - mutant (stale memo): the index also holds a row a caller holds and outlives the call, so a later image
//                takes that row's fact after the caller changed it.
//   byPosition - mutant (wrong row): facts are found by position in the snapshot's list.
//
// Invariants:
//   imageSound         - every fact an image took equals its row's current measurement;
//   keptRowsUnmeasured - an image of the target measures none of the snapshot rows it kept (cost).
module issuanceRetirementRowFactScope {
  pure val OBJECTS = 0.to(3)
  pure val MAX_MUTATIONS = 2
  pure val MAX_IMAGES = 3

  var mode: str
  var content: int -> int     // each row object's content
  var fact: int -> int        // the indexed fact of each object (-1: none)
  var mutations: int
  var images: int
  var bad: bool               // an image took a fact unequal to its row's content
  var keptMeasured: int       // kept snapshot rows an image measured again

  // Initial state: just after the snapshot's census took each row's fact. The index holds the private rows (and,
  // in sharedRows, the caller's row too); the original keeps none.
  action initWith(m: str): bool = all {
    mode' = m,
    content' = OBJECTS.mapBy(o => o * 10),
    fact' = (OBJECTS.mapBy(o => if (m == "original") -1 else if (o <= 2 or m == "sharedRows") o * 10 else -1)),
    mutations' = 0, images' = 0, bad' = false, keptMeasured' = 0,
  }
  action init = initWith("fix")
  action initOriginal = initWith("original")
  action initSharedRows = initWith("sharedRows")
  action initByPosition = initWith("byPosition")

  // A caller changes the row it holds (never a private snapshot row).
  action callerMutates = all {
    mutations < MAX_MUTATIONS,
    content' = content.set(3, content.get(3) + 1), mutations' = mutations + 1,
    mode' = mode, fact' = fact, images' = images, bad' = bad, keptMeasured' = keptMeasured,
  }

  // The fact an image takes for the row at `position` of a list whose objects are `objects`.
  def takenFact(objects: List[int], position: int): int =
    if (mode == "byPosition") (if (position <= 2) fact.get(position) else -1)
    else fact.get(objects[position])

  // One image over the target [1, 2] (target position i is snapshot position i + 1).
  action targetImage = all {
    images < MAX_IMAGES,
    val target = [1, 2]
    all {
      bad' = (bad or 0.to(1).exists(i => takenFact(target, i) >= 0 and takenFact(target, i) != content.get(target[i]))),
      keptMeasured' = keptMeasured + 0.to(1).filter(i => takenFact(target, i) < 0).size(),
      images' = images + 1,
      mode' = mode, content' = content, fact' = fact, mutations' = mutations,
    },
  }

  // An image over the caller's row (the index outlives the call in sharedRows).
  action sharedImage = all {
    images < MAX_IMAGES,
    val taken = fact.get(3)
    all {
      bad' = (bad or (taken >= 0 and taken != content.get(3))),
      images' = images + 1,
      mode' = mode, content' = content, fact' = fact, mutations' = mutations, keptMeasured' = keptMeasured,
    },
  }

  action stutter = all {
    mode' = mode, content' = content, fact' = fact, mutations' = mutations, images' = images, bad' = bad,
    keptMeasured' = keptMeasured,
  }

  action step = any { callerMutates, targetImage, sharedImage, stutter }
  val imageSound = not(bad)
  val keptRowsUnmeasured = keptMeasured == 0
  val safety = imageSound

  run fixTakesKeptFactsTest = init.then(targetImage)
    .expect(safety and keptRowsUnmeasured)
  run fixCallerRowMeasuredTest = init.then(callerMutates).then(sharedImage)
    .expect(safety)
  run originalMeasuresAllTest = initOriginal.then(targetImage)
    .expect(safety and not(keptRowsUnmeasured))
  run sharedRowsStaleTest = initSharedRows.then(callerMutates).then(sharedImage)
    .expect(not(imageSound))
  run byPositionWrongRowTest = initByPosition.then(targetImage)
    .expect(not(imageSound))
}
