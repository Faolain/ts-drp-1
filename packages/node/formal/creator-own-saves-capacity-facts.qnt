// When the creator may keep its remembered capacity facts over a save of its own moves (write-behind, SB4).
//
// For every member move the creator proves that the room can still be maintained. It remembers the facts of that
// proof: which rows it covers, and numbers added up over them (here: charge). The next proof reads every store
// again and compares the rows with the facts; only the added-up numbers are taken from the facts. Without facts, or
// after a mismatch, it captures everything again, at a cost that grows with the room.
//
// The creator's own moves are admitted first and saved later, in batches. A batch is one transaction; a failed one
// puts its rows back and is tried again. A received move is admitted only when nothing is unsaved. An own row
// charges 2, a received row 1.
//
// Modes:
//   fix            - a committed batch carries the facts over exactly its rows, only when the facts end just before
//                    the batch's first row, in the graph and in the journal. A failed batch drops the facts.
//   dropOnSave     - the rule before: every save drops the facts. Safe; violates savesCostNoCapture.
//   versionOnly    - a save moves the facts' version but not their numbers: violates quoteSound.
//   keepOnFailure  - the facts move before the commit decides, a failed batch keeps them, and the retry does not
//                    compare where they end: the batch is counted twice: violates quoteSound.
//   trustPostimage - the facts take the batch's postimage, and nobody compares the rows it holds with the rows the
//                    facts cover: a row that another connection wrote is never counted: violates quoteSound.
//
// Invariants:
//   quoteSound         - a proof that used the facts used the charge of exactly the saved rows;
//   savesCostNoCapture - the captures never exceed the first one plus one for each foreign write, failed save and
//                        seal: a saved own move costs none.
module creatorOwnSavesCapacityFacts {
  pure val MAX_OPS = 10
  pure val MAX_INVALIDATIONS = 3
  pure val MAX_UNSAVED = 3
  pure val OWN = 2
  pure val RECEIVED = 1

  var mode: str
  // The live graph: admitted rows of this epoch. The last `unsaved` of them are not in the journal yet.
  var graph: int
  var unsaved: int
  // The journal: its rows, their charge, and its image (every committed write makes a new one).
  var rows: int
  var charge: int
  var image: int
  // The facts: the graph version, the rows and the charge they cover, and the image they expect.
  var present: bool
  var factGraph: int
  var factRows: int
  var factCharge: int
  var factImage: int
  var halted: bool        // a batch failed; only its retry may run
  var ops: int
  var invalidations: int
  var captures: int
  var sound: bool

  action initWith(m: str): bool = all {
    mode' = m, graph' = 0, unsaved' = 0, rows' = 0, charge' = 0, image' = 0, present' = false, factGraph' = 0,
    factRows' = 0, factCharge' = 0, factImage' = 0, halted' = false, ops' = 0, invalidations' = 0, captures' = 0,
    sound' = true,
  }
  action init = initWith("fix")
  action initDropOnSave = initWith("dropOnSave")
  action initVersionOnly = initWith("versionOnly")
  action initKeepOnFailure = initWith("keepOnFailure")
  action initTrustPostimage = initWith("trustPostimage")

  action sameStore = all { rows' = rows, charge' = charge, image' = image }
  action sameFacts = all {
    present' = present, factGraph' = factGraph, factRows' = factRows, factCharge' = factCharge, factImage' = factImage,
  }

  // The creator admits and sends its own move. It is not saved yet; the facts now end before it.
  action issue = all {
    ops < MAX_OPS, not(halted), unsaved < MAX_UNSAVED,
    graph' = graph + 1, unsaved' = unsaved + 1, ops' = ops + 1,
    sameStore, sameFacts, mode' = mode, halted' = halted, invalidations' = invalidations, captures' = captures,
    sound' = sound,
  }

  // One batch commits its first n unsaved rows.
  action saveRows(n: int): bool = all {
    n > 0, n <= unsaved,
    val from = graph - unsaved
    val follows = present and (factGraph == from) and (factRows == rows)
    val carries = if (mode == "fix") follows
      else if (mode == "dropOnSave") false
      else if (mode == "keepOnFailure") present
      else present and (factGraph == from)
    all {
      rows' = rows + n, charge' = charge + OWN * n, image' = image + 1, unsaved' = unsaved - n,
      present' = carries,
      factGraph' = if (carries) from + n else factGraph,
      factRows' = if (carries) factRows + n else factRows,
      factCharge' = if (carries and (mode != "versionOnly")) factCharge + OWN * n else factCharge,
      factImage' = if (carries) image + 1 else factImage,
      halted' = false,
      mode' = mode, graph' = graph, ops' = ops, invalidations' = invalidations, captures' = captures, sound' = sound,
    },
  }
  action save = { nondet n = 1.to(MAX_UNSAVED).oneOf() saveRows(n) }

  // A batch of n rows fails and rolls back; its rows stay unsaved and the room waits for the retry.
  action failRows(n: int): bool = all {
    n > 0, n <= unsaved, invalidations < MAX_INVALIDATIONS,
    present' = ((mode == "keepOnFailure") and present),
    factGraph' = factGraph, factRows' = factRows, factImage' = factImage,
    factCharge' = if ((mode == "keepOnFailure") and present) factCharge + OWN * n else factCharge,
    halted' = true, invalidations' = invalidations + 1,
    sameStore, mode' = mode, graph' = graph, unsaved' = unsaved, ops' = ops, captures' = captures, sound' = sound,
  }
  action failSave = { nondet n = 1.to(MAX_UNSAVED).oneOf() failRows(n) }

  // Another connection writes: a row, or only a header or control. No fact follows it.
  action foreignWrite(n: int): bool = all {
    invalidations < MAX_INVALIDATIONS,
    rows' = rows + n, charge' = charge + RECEIVED * n, image' = image + 1, invalidations' = invalidations + 1,
    sameFacts, mode' = mode, graph' = graph, unsaved' = unsaved, halted' = halted, ops' = ops, captures' = captures,
    sound' = sound,
  }
  action foreign = { nondet n = Set(0, 1).oneOf() foreignWrite(n) }

  // A member's move: the proof, from the facts or from a new capture, and then the move's own strict append.
  action receive = all {
    ops < MAX_OPS, not(halted), unsaved == 0,
    val sameRows = (mode == "trustPostimage") or (factRows == rows)
    val hit = present and (factGraph == graph) and (factImage == image) and sameRows
    val used = if (hit) factCharge else charge
    all {
      sound' = (sound and (used == charge)),
      captures' = captures + (if (hit) 0 else 1),
      graph' = graph + 1, rows' = rows + 1, charge' = charge + RECEIVED, image' = image + 1,
      present' = true, factGraph' = graph + 1, factRows' = (if (hit) factRows else rows) + 1,
      factCharge' = used + RECEIVED, factImage' = image + 1,
      ops' = ops + 1, mode' = mode, unsaved' = unsaved, halted' = halted, invalidations' = invalidations,
    },
  }

  // The epoch ends: a new graph and a new journal scope. The facts go with the old plane.
  action seal = all {
    not(halted), unsaved == 0, invalidations < MAX_INVALIDATIONS,
    graph' = 0, rows' = 0, charge' = 0, image' = image + 1, present' = false, factGraph' = 0, factRows' = 0,
    factCharge' = 0, factImage' = 0, invalidations' = invalidations + 1,
    mode' = mode, unsaved' = unsaved, halted' = halted, ops' = ops, captures' = captures, sound' = sound,
  }

  action stutter = all {
    sameStore, sameFacts, mode' = mode, graph' = graph, unsaved' = unsaved, halted' = halted, ops' = ops,
    invalidations' = invalidations, captures' = captures, sound' = sound,
  }

  action step = any { issue, save, failSave, foreign, receive, seal, stutter }

  val quoteSound = sound
  val savesCostNoCapture = captures <= 1 + invalidations
  val safety = quoteSound and savesCostNoCapture

  run fixSavesCostNoCaptureTest = init.then(receive).then(issue).then(saveRows(1)).then(receive).then(issue)
    .then(issue).then(issue).then(saveRows(2)).then(saveRows(1)).then(receive)
    .expect((captures == 1) and present and (factCharge == charge) and safety)
  run fixFailedSaveCapturesOnceTest = init.then(receive).then(issue).then(issue).then(failRows(2)).then(saveRows(2))
    .then(receive)
    .expect((captures == 2) and safety)
  run fixForeignRowBeforeSaveCapturesTest = init.then(receive).then(issue).then(foreignWrite(1)).then(saveRows(1))
    .then(receive)
    .expect((captures == 2) and safety)
  run fixSealCapturesTest = init.then(receive).then(issue).then(saveRows(1)).then(seal).then(receive)
    .expect((captures == 2) and safety)
  run dropOnSaveCapturesTest = initDropOnSave.then(receive).then(issue).then(saveRows(1)).then(receive)
    .expect((captures == 2) and quoteSound and not(savesCostNoCapture))
  run versionOnlyMissesTheSaveTest = initVersionOnly.then(receive).then(issue).then(saveRows(1)).then(receive)
    .expect(not(quoteSound))
  run keepOnFailureCountsTwiceTest = initKeepOnFailure.then(receive).then(issue).then(failRows(1)).then(saveRows(1))
    .then(receive)
    .expect(not(quoteSound))
  run trustPostimageMissesForeignRowTest = initTrustPostimage.then(receive).then(issue).then(foreignWrite(1))
    .then(saveRows(1)).then(receive)
    .expect(not(quoteSound))
}
