// Durability E, minimum trips (decision rows 205 and 206): a replay's readiness and its first page in one worker
// turn, and recovery pages of many rows.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 9.
//
// A journal replay is readiness({scope}) (row count and a snapshot token), then readPage({afterSequence, limit,
// scope, snapshot}) until every row is read; a page whose token is no longer the journal's answers "stale". At the
// replay sites the JS thread runs only synchronous checks between the readiness reply and the first page call, so in
// the sequential program nothing of this thread can run between the two; a writer of another flow or a foreign
// connection may still commit between them. Row 205 posts one call, readReplay, and the worker runs readiness and
// then the first page as its continuation inside the same worker turn (no message is dispatched between them) and
// replies with both. That is the sequential schedule in which no writer committed between the two calls: always a
// legal schedule, so every outcome of the pipelined form is an outcome of the sequential form, and the JS thread then
// consumes the shipped page only for the exact arguments it would have posted (otherwise it posts the page).
//
// Row 206: recovery read its rows one per page (limit 1), so its round trips grew with the rows. It now reads pages
// of up to 128 rows under the same snapshot token; the cursor check moves from each row to each page (the page's
// 1..limit rows are the next sequences and its nextSequence is its last sequence while rows remain, or null at the
// end; a store may answer a shorter page than asked). Without a writer both
// forms read exactly the snapshot's rows and accept; with a writer each form either reads exactly the snapshot's rows
// or answers stale (never a mixed list).
//
// Modes:
//   pipelined     - the fix: readiness then the first page in one worker turn; later pages posted. Holds.
//   sequential    - the reference: every call its own message, writers may commit between any two. Holds.
//   reordered     - the worker runs the shipped page before the readiness it belongs to [adjacent].
//   splitTurn     - the continuation runs in a later worker turn, after a dispatched writer [adjacent: a batch that
//                   splits what must be one turn].
//   lostContinuation - the worker replies readiness without the page and the JS thread takes the replay as complete
//                   [complete].
//   oldCursor     - recovery pages of many rows checked with the one-row cursor rule [noSpuriousReject].
//
// Invariants:
//   adjacent          - a shipped first page equals the page a call placed right after its readiness would answer.
//   complete          - a finished replay holds exactly the snapshot's rows, or answered stale.
//   noSpuriousReject  - without a writer since readiness, a finished replay accepts.
module durablePipelinedRead {
  pure val MAXN = 4        // rows in the journal (bound)

  var mode: str
  var limit: int           // page size: 1 (old recovery) or 2 (many rows; 128 in the code)
  var n: int               // rows committed in the scope
  var ver: int             // the journal's version (a commit bumps it)
  // The replay (JS thread).
  var phase: str           // "idle", "posted", "reading", "done", "stale"
  var snapN: int           // readiness: row count
  var snapVer: int         // readiness: snapshot token
  var got: int             // rows taken so far
  var wroteSince: bool     // a writer committed after the readiness (ghost)
  var accepted: bool
  // The shipped first page (pipelined): rows and whether it was answered under the readiness token.
  var shipped: bool
  var shipRows: int
  var shipOk: bool
  var badAdjacent: bool

  action initWith(m: str, l: int): bool = all {
    mode' = m, limit' = l, n' = 0, ver' = 0, phase' = "idle", snapN' = 0, snapVer' = 0, got' = 0, wroteSince' = false,
    accepted' = false, shipped' = false, shipRows' = 0, shipOk' = false, badAdjacent' = false,
  }
  action init = initWith("pipelined", 2)
  action initOne = initWith("pipelined", 1)
  action initSequential = initWith("sequential", 2)
  action initReordered = initWith("reordered", 2)
  action initSplitTurn = initWith("splitTurn", 2)
  action initLost = initWith("lostContinuation", 2)
  action initOldCursor = initWith("oldCursor", 2)

  pure def min2(a: int, b: int): int = if (a < b) a else b

  // A writer commits a row (another flow's write or a foreign connection), at any time.
  action writer = all {
    n < MAXN, n' = n + 1, ver' = ver + 1, wroteSince' = (phase == "reading" or phase == "posted" or wroteSince),
    mode' = mode, limit' = limit, phase' = phase, snapN' = snapN, snapVer' = snapVer, got' = got, accepted' = accepted,
    shipped' = shipped, shipRows' = shipRows, shipOk' = shipOk, badAdjacent' = badAdjacent,
  }

  // The worker answers readiness (pipelined: with its first page in the same turn).
  action readiness = all {
    phase == "idle",
    val first = min2(limit, n)
    // reordered: the page was read at the previous version (before a commit the readiness then saw): one row fewer.
    val pageRows = if (mode == "reordered" and n > 0) first - 1 else first
    val pipelined = mode == "pipelined" or mode == "reordered" or mode == "lostContinuation"
    all {
      phase' = if (mode == "splitTurn") "posted" else "reading",
      snapN' = n, snapVer' = ver, got' = 0, wroteSince' = false,
      shipped' = (pipelined and mode != "lostContinuation" and n > 0),
      shipRows' = pageRows, shipOk' = true,
      // The page a call placed right after this readiness answers: ok with min(limit, n) rows.
      badAdjacent' = (badAdjacent or (pipelined and mode != "lostContinuation" and n > 0 and pageRows != first)),
    },
    mode' = mode, limit' = limit, n' = n, ver' = ver, accepted' = accepted,
  }
  // splitTurn: the continuation runs in a later turn, after any writer dispatched meanwhile.
  action lateContinuation = all {
    phase == "posted",
    val rows = min2(limit, snapN)
    all {
      phase' = "reading", shipped' = snapN > 0,
      shipOk' = ver == snapVer, shipRows' = if (ver == snapVer) rows else 0,
      badAdjacent' = (badAdjacent or (snapN > 0 and ver != snapVer)),
    },
    mode' = mode, limit' = limit, n' = n, ver' = ver, snapN' = snapN, snapVer' = snapVer, got' = got,
    wroteSince' = wroteSince, accepted' = accepted,
  }
  // The JS thread takes the next page: the shipped one (first page, exact arguments), or a posted one.
  // A posted page may be short (1..want rows: a store may stop early; its cursor says where), never empty.
  // pageWith(short) is the page answered with `short` rows when posted; run tests pin it, `page` chooses it.
  action pageWith(short: int): bool = all {
    phase == "reading",
    val want = min2(limit, snapN - got)
    val useShipped = shipped and got == 0
    val ok = if (useShipped) shipOk else ver == snapVer
    val rows = if (useShipped) shipRows else if (ok) short else 0
    // The cursor check: the page holds the next 1..want sequences and its nextSequence is its last (or null at the
    // end). oldCursor applies the one-row rule (nextSequence equals the first row's sequence) to every page.
    val cursorOk = if (mode == "oldCursor") rows <= 1 else true
    if (snapN == 0 or (mode == "lostContinuation" and got == 0)) all {
      phase' = "done", accepted' = true, got' = got,
      shipped' = shipped, shipRows' = shipRows, shipOk' = shipOk,
    } else if (not(ok)) all {
      phase' = "stale", accepted' = false, got' = got,
      shipped' = false, shipRows' = shipRows, shipOk' = shipOk,
    } else if (not(cursorOk) or rows < 1 or rows > want) all {
      phase' = "done", accepted' = false, got' = got,
      shipped' = false, shipRows' = shipRows, shipOk' = shipOk,
    } else all {
      got' = got + rows,
      phase' = if (got + rows >= snapN) "done" else "reading",
      accepted' = got + rows >= snapN,
      shipped' = false, shipRows' = shipRows, shipOk' = shipOk,
    },
    mode' = mode, limit' = limit, n' = n, ver' = ver, snapN' = snapN, snapVer' = snapVer, wroteSince' = wroteSince,
    badAdjacent' = badAdjacent,
  }
  action page = {
    val want = min2(limit, snapN - got)
    nondet short = 1.to(if (want < 1) 1 else want).oneOf()
    pageWith(short)
  }
  action stutter = all {
    mode' = mode, limit' = limit, n' = n, ver' = ver, phase' = phase, snapN' = snapN, snapVer' = snapVer, got' = got,
    wroteSince' = wroteSince, accepted' = accepted, shipped' = shipped, shipRows' = shipRows, shipOk' = shipOk,
    badAdjacent' = badAdjacent,
  }

  action step = any { writer, readiness, lateContinuation, page, stutter }

  val adjacent = not(badAdjacent)
  val complete = (phase == "done" and accepted) implies got == snapN
  val noSpuriousReject = (phase == "done" and not(wroteSince)) implies accepted
  val safety = adjacent and complete and noSpuriousReject

  val acceptedWitness = phase == "done" and accepted and snapN >= 3
  val staleWitness = phase == "stale"

  run pipelinedOneTripTest = initWith("pipelined", 2).then(writer).then(writer).then(readiness).then(page)
    .expect(phase == "done" and accepted and got == 2 and safety)
  run writerAfterShippedTest = initWith("pipelined", 2).then(writer).then(writer).then(writer).then(readiness)
    .then(page).then(writer).then(page).expect(phase == "stale" and safety)
  run oneRowPagesTest = initWith("pipelined", 1).then(writer).then(writer).then(readiness).then(page).then(page)
    .expect(phase == "done" and accepted and safety)
  run shortPageTest = initWith("pipelined", 2).then(writer).then(writer).then(writer).then(readiness).then(page)
    .then(pageWith(1)).expect(phase == "done" and accepted and got == 3 and safety)
  run reorderedTest = initWith("reordered", 2).then(writer).then(writer).then(readiness).expect(not(adjacent))
  run splitTurnTest = initWith("splitTurn", 2).then(writer).then(readiness).then(writer).then(lateContinuation)
    .expect(not(adjacent))
  run lostTest = initWith("lostContinuation", 2).then(writer).then(readiness).then(page).expect(not(complete))
  // A full two-row page (the store answers the whole limit) is the one the one-row cursor rule rejects.
  run oldCursorTest = initWith("oldCursor", 2).then(writer).then(writer).then(readiness).then(pageWith(2))
    .expect(not(noSpuriousReject))
}
