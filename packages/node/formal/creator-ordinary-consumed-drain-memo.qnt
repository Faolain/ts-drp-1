// When the consumed-drain candidates of a creator's ordinary source may be reused instead of derived again
// (packages/node/src/internal/creator-closed-rollback-data.ts, creatorOrdinaryJournalConsumedDrain; registered
// next to creator-ordinary-consumed-drain.qnt, which models which candidates are lawful). After a split lull step
// (row 118) the readiness capture holds the journal drain complete but unacknowledged; every move until the next
// capture compares its fresh journal control against the candidates live-journal's own transitions make of the
// source's DECODED control carriers and rows. Those candidates are a deterministic function of the source's own
// detached bytes (immutable syntax, G10), yet every move decoded the carriers and re-ran both transitions over the
// source's rows: 1.3-2.8 ms per move, three moves per mature epoch, growing with the drain plan and the rows.
//
// Two sources (0 and 1: e.g. a replaced readiness capture and its successor, or two rooms). Each source's journal
// is an integer (its exact control carriers and rows); its candidates are that same integer. A source object can
// be replaced by a new capture (a new object: a new generation), or its journal fields reassigned on the same
// object (a new field identity). The caller may overwrite the candidates it was given.
//
// Modes:
//   fix          - the implementation: candidates kept per source object (a WeakMap on the source's journal
//                  object), answered only while that object still holds the same control, carriers and rows
//                  objects; the kept candidates are frozen, so a caller cannot overwrite them.
//   derive       - the pre-fix rule: every consuming move derives. Safe; violates derivesBounded.
//   keyByObject  - broken: kept by the room's object id; another source (a later capture of the same room)
//                  answers the earlier source's candidates: violates candidatesMatch.
//   noFieldCheck - broken: kept per source object without checking its fields; a reassigned journal answers the
//                  old candidates: violates candidatesMatch.
//   aliased      - broken: the kept candidates are handed out mutable; a caller's overwrite reaches later
//                  moves: violates candidatesMatch.
//
// Invariants:
//   candidatesMatch - every consuming move compares against the candidates of its source's current journal;
//   derivesBounded  - derivations never exceed the distinct source journals that existed (two initial, plus one
//                     per replacement and per reassignment).
module creatorOrdinaryConsumedDrainMemo {
  pure val MAX_CHANGES = 3
  pure val MAX_MOVES = 8
  pure val VALUES = Set(0, 1, 2)
  pure val SOURCES = Set(0, 1)
  pure val TAMPERED = 9

  var mode: str
  var journal: int -> int     // each source's current journal bytes
  var gen: int -> int         // each source's object generation (a replacement is a new object)
  var fieldId: int -> int     // each source's journal field identity (a reassignment is a new identity)
  var keptGen: int -> int     // per memo slot: generation (-1: nothing)
  var keptField: int -> int   // per memo slot: field identity
  var kept: int -> int        // per memo slot: candidates
  var changes: int
  var moves: int
  var derivations: int
  var last: int               // the last move's candidates
  var matches: bool

  pure def slot(m: str, s: int): int = if (m == "keyByObject") 0 else s

  action initWith(m: str): bool = all {
    mode' = m, journal' = Map(0 -> 0, 1 -> 1), gen' = Map(0 -> 0, 1 -> 0), fieldId' = Map(0 -> 0, 1 -> 0),
    keptGen' = Map(0 -> -1, 1 -> -1), keptField' = Map(0 -> 0, 1 -> 0), kept' = Map(0 -> 0, 1 -> 0),
    changes' = 0, moves' = 0, derivations' = 0, last' = 0, matches' = true,
  }
  action init = initWith("fix")
  action initDerive = initWith("derive")
  action initKeyByObject = initWith("keyByObject")
  action initNoFieldCheck = initWith("noFieldCheck")
  action initAliased = initWith("aliased")

  // A new readiness capture replaces source s: a new object with new journal bytes.
  action replaceTo(s: int, v: int): bool = all {
    changes < MAX_CHANGES,
    journal' = journal.set(s, v), gen' = gen.set(s, gen.get(s) + 1), changes' = changes + 1,
    mode' = mode, fieldId' = fieldId, keptGen' = keptGen, keptField' = keptField, kept' = kept, moves' = moves,
    derivations' = derivations, last' = last, matches' = matches,
  }
  action replace = { nondet s = SOURCES.oneOf() nondet v = VALUES.oneOf() replaceTo(s, v) }

  // The same source object's journal fields reassigned (new control, carriers or rows objects).
  action reassignTo(s: int, v: int): bool = all {
    changes < MAX_CHANGES,
    journal' = journal.set(s, v), fieldId' = fieldId.set(s, fieldId.get(s) + 1), changes' = changes + 1,
    mode' = mode, gen' = gen, keptGen' = keptGen, keptField' = keptField, kept' = kept, moves' = moves,
    derivations' = derivations, last' = last, matches' = matches,
  }
  action reassign = { nondet s = SOURCES.oneOf() nondet v = VALUES.oneOf() reassignTo(s, v) }

  // A consuming move on source s: answer the kept candidates or derive them from the source's journal.
  action consume(s: int): bool = all {
    moves < MAX_MOVES,
    val k = slot(mode, s)
    val hit = (mode != "derive") and (keptGen.get(k) != -1) and
      (if (mode == "keyByObject") true else ((keptGen.get(k) == gen.get(s)) and
        ((mode == "noFieldCheck") or (keptField.get(k) == fieldId.get(s)))))
    val value = if (hit) kept.get(k) else journal.get(s)
    all {
      moves' = moves + 1,
      derivations' = if (hit) derivations else derivations + 1,
      keptGen' = if (hit or (mode == "derive")) keptGen else keptGen.set(k, gen.get(s)),
      keptField' = if (hit or (mode == "derive")) keptField else keptField.set(k, fieldId.get(s)),
      kept' = if (hit or (mode == "derive")) kept else kept.set(k, value),
      last' = value,
      matches' = (matches and (value == journal.get(s))),
      mode' = mode, journal' = journal, gen' = gen, fieldId' = fieldId, changes' = changes,
    },
  }
  action move = { nondet s = SOURCES.oneOf() consume(s) }

  // The caller overwrites the candidates it was given (frozen, except in the aliased mode).
  action tamperOn(s: int): bool = all {
    moves > 0,
    kept' = if (mode == "aliased") kept.set(slot(mode, s), TAMPERED) else kept,
    mode' = mode, journal' = journal, gen' = gen, fieldId' = fieldId, keptGen' = keptGen, keptField' = keptField,
    changes' = changes, moves' = moves, derivations' = derivations, last' = last, matches' = matches,
  }
  action tamper = { nondet s = SOURCES.oneOf() tamperOn(s) }

  action stutter = all {
    mode' = mode, journal' = journal, gen' = gen, fieldId' = fieldId, keptGen' = keptGen, keptField' = keptField,
    kept' = kept, changes' = changes, moves' = moves, derivations' = derivations, last' = last, matches' = matches,
  }

  action step = any { replace, reassign, move, tamper, stutter }

  val candidatesMatch = matches
  val derivesBounded = derivations <= 2 + changes
  val safety = candidatesMatch

  run fixDerivesOncePerSourceTest = init.then(consume(0)).then(consume(0)).then(consume(0))
    .expect((derivations == 1) and (last == 0) and candidatesMatch and derivesBounded)
  run fixSourcesApartTest = init.then(consume(0)).then(consume(1))
    .expect((derivations == 2) and (last == 1) and candidatesMatch)
  run fixReplacedSourceDerivesTest = init.then(consume(0)).then(replaceTo(0, 2)).then(consume(0))
    .expect((derivations == 2) and (last == 2) and candidatesMatch)
  run fixReassignedFieldsDeriveTest = init.then(consume(0)).then(reassignTo(0, 2)).then(consume(0))
    .expect((derivations == 2) and (last == 2) and candidatesMatch)
  run fixTamperIsolatedTest = init.then(consume(0)).then(tamperOn(0)).then(consume(0))
    .expect((last == 0) and candidatesMatch)
  run derivePaysPerMoveTest = initDerive.then(consume(0)).then(consume(0)).then(consume(0))
    .expect((derivations == 3) and not(derivesBounded) and candidatesMatch)
  run keyByObjectAnswersOtherSourceTest = initKeyByObject.then(consume(0)).then(consume(1))
    .expect((last == 0) and not(candidatesMatch))
  run noFieldCheckAnswersReassignedTest = initNoFieldCheck.then(consume(0)).then(reassignTo(0, 2)).then(consume(0))
    .expect((last == 0) and not(candidatesMatch))
  run aliasedTamperTest = initAliased.then(consume(0)).then(tamperOn(0)).then(consume(0))
    .expect((last == TAMPERED) and not(candidatesMatch))
}
