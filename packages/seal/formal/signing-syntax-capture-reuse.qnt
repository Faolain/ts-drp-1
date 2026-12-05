// When a signing image's syntax capture may reuse the parse of an earlier capture
// (packages/seal/src/internal/seal-vote-intent.ts, captureSigningRetirementDataImage; every creator quote's
// signing borrow captures the image it read, and an unchanged image parses the same exact bytes again).
//
// Rows are an integer here (their exact bytes). A capture parses its rows into syntax (here: the same integer)
// and delivers copies; a caller may overwrite the bytes it was delivered. Reuse is sound only when the new rows
// equal the earlier ones byte for byte and nothing delivered aliases the reused parse.
//
// Modes:
//   fix         - the implementation: reuse the parse kept for this object only when the rows compare equal
//                 byte for byte; delivered bytes are copies, so a caller's overwrite never reaches the parse.
//   parse       - the pre-fix rule: every capture parses. Safe; violates parsesBounded (the per-move cost).
//   keyByObject - broken: reuses the kept parse for the same object without comparing the rows; violates
//                 captureMatchesRows after the image changes.
//   aliased     - broken: delivers the kept parse's own bytes; a caller's overwrite alters later captures:
//                 violates captureMatchesRows.
//
// Invariants:
//   captureMatchesRows - every capture's syntax equals the rows it was given;
//   parsesBounded      - parses never exceed one plus the image changes.
module signingSyntaxCaptureReuse {
  pure val MAX_CHANGES = 3
  pure val MAX_CAPTURES = 8
  pure val VALUES = Set(0, 1, 2)
  pure val TAMPERED = 9

  var mode: str
  var rows: int          // the exact rows the next capture is given (the current image)
  var keptRows: int      // rows the kept parse was made from (-1: none)
  var keptSyntax: int    // the kept parse
  var changes: int
  var captures: int
  var parses: int
  var syntax: int        // the last capture's syntax
  var matches: bool

  action initWith(m: str): bool = all {
    mode' = m, rows' = 0, keptRows' = -1, keptSyntax' = 0, changes' = 0, captures' = 0, parses' = 0, syntax' = 0,
    matches' = true,
  }
  action init = initWith("fix")
  action initParse = initWith("parse")
  action initKeyByObject = initWith("keyByObject")
  action initAliased = initWith("aliased")

  action changeTo(v: int): bool = all {
    changes < MAX_CHANGES, (v != rows),
    rows' = v, changes' = changes + 1,
    mode' = mode, keptRows' = keptRows, keptSyntax' = keptSyntax, captures' = captures, parses' = parses,
    syntax' = syntax, matches' = matches,
  }
  action change = { nondet v = VALUES.oneOf() changeTo(v) }

  action capture = all {
    captures < MAX_CAPTURES,
    val reuse = (keptRows != -1) and (if (mode == "keyByObject") true else if (mode == "parse") false else (keptRows == rows))
    val value = if (reuse) keptSyntax else rows
    all {
      captures' = captures + 1,
      parses' = if (reuse) parses else parses + 1,
      keptRows' = if (reuse) keptRows else rows,
      keptSyntax' = if (reuse) keptSyntax else rows,
      syntax' = value,
      matches' = (value == rows),
      mode' = mode, rows' = rows, changes' = changes,
    },
  }

  // A caller overwrites the bytes the last capture delivered (copies, except in the aliased mode).
  action tamper = all {
    captures > 0,
    keptSyntax' = if (mode == "aliased") TAMPERED else keptSyntax,
    mode' = mode, rows' = rows, keptRows' = keptRows, changes' = changes, captures' = captures, parses' = parses,
    syntax' = syntax, matches' = matches,
  }

  action stutter = all {
    mode' = mode, rows' = rows, keptRows' = keptRows, keptSyntax' = keptSyntax, changes' = changes,
    captures' = captures, parses' = parses, syntax' = syntax, matches' = matches,
  }

  action step = any { change, capture, tamper, stutter }

  val captureMatchesRows = matches
  val parsesBounded = parses <= 1 + changes
  val safety = captureMatchesRows

  run fixReusesUnchangedTest = init.then(capture).then(capture).then(capture)
    .expect((parses == 1) and captureMatchesRows and parsesBounded)
  run fixReparsesChangedTest = init.then(capture).then(changeTo(2)).then(capture)
    .expect((parses == 2) and (syntax == 2) and captureMatchesRows)
  run fixTamperIsolatedTest = init.then(capture).then(tamper).then(capture)
    .expect((syntax == 0) and captureMatchesRows)
  run parsePaysPerCaptureTest = initParse.then(capture).then(capture)
    .expect((parses == 2) and not(parsesBounded) and captureMatchesRows)
  run keyByObjectStaleTest = initKeyByObject.then(capture).then(changeTo(1)).then(capture)
    .expect((syntax == 0) and not(captureMatchesRows))
  run aliasedTamperTest = initAliased.then(capture).then(tamper).then(capture)
    .expect((syntax == TAMPERED) and not(captureMatchesRows))
}
