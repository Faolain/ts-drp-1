module replayFallbackLogicalTime {
  // A member kept playing while its install replayed the moves the closed epoch lost, and one new block was
  // refused ("malformed-input: v3 local issue operations are invalid"): two held moves had logical time 130 (a
  // browser leg with 16 competitors; tests/replay-fallback-logical-time-native.test.ts on the shipped code).
  //
  // Abstraction (one author's room clock during one install, v3-room.ts):
  //   clock    - the room's one logical-time counter. The settlement drain's replays and the new moves both take
  //              their numbers from it.
  //   phase    - the drain's replay chunk: ready (not out), out (numbered and handed to the plane; the drain
  //              awaits it), singles (it fell back; its rows go out one at a time), done.
  //   rows     - replay rows still to sign.
  //   numbers  - the numbers those rows have: none before the chunk is first sent.
  //   held     - new moves the install holds: each has its number, none is signed.
  //   signed   - every row signed, in author order. move == REPLAY for a replay.
  //   refused  - new moves refused at their issue.
  //   The held moves go out when the drain is done, in logical-time order (a tie in arrival order). The plane
  //   takes a run of moves only with strictly rising numbers: one that repeats the number before it is refused,
  //   and the moves after it are a run of their own.
  //
  // A chunk leaves "out" in one of four ways: all signed; refused by a moved plan and tried again (batch-retry);
  // not batchable (batch-unavailable, or batch-retry too often); or refused by the member's own admission before
  // a signature. The last two go to singles. Nothing was signed under the chunk's numbers in any but the first.
  //
  //   seen     - the highest number of a row accepted so far. One row of another author may arrive while the replays
  //              are out or between two singles; it raises the counter above itself.
  //
  // Rule (what a chunk that falls back does with its numbers):
  //   today  - the shipped code: the counter goes back to the chunk's first number, whoever took one since.
  //   keep   - the counter is never set back and each row keeps its number, whatever was accepted since.
  //   fix    - the counter goes back only while it still stands right after the chunk. Otherwise each row keeps its
  //            number, and takes a new one only if another author's row was accepted since.
  //
  // Not covered, before the fix or after: a single is numbered and signed in one step here. In the room the plane
  // picks its dependencies a little later, and another author's row (or a fence, which the room never sees) that
  // enters in between can be numbered above it. A held move has that exposure for as long as it is held.
  //
  // Out of scope: rows the plane inserts for itself (causal joins, sequence-block gaps) derive their time from the
  // move they precede, not from this counter; a session opened again starts from its current epoch's rows; and a
  // replay the member's admission refuses for good (it is handed back, and takes a number it does not use).
  //
  // Properties:
  //   numbersUnique  - no two operations of the author, signed or held, share a logical time.
  //   neverDropped   - a new move the room accepted is not refused at its issue.
  //   madeOrder      - new moves are signed in the order they were made (the last placement of a cell wins).
  //   replaysFirst   - a move made while the replays hold numbers has a higher number than each of them: it is
  //                    signed after them and depends on them. A fix that only left the chunk's numbers unused would
  //                    break this one. Not asked of a move made while they hold none (before the drain, or between
  //                    two singles of a chunk that gave its numbers back: the next single is numbered above it, as in
  //                    the shipped code), nor once another author's row arrived.
  //   singlesAbove   - a replay issued singly has a higher number than every row accepted before it was numbered.
  //
  // Inits (expected):
  //   init       - the fix: safety holds. Both witnesses are reached, so it is not vacuous: a move takes a number
  //                while a chunk that then falls back is out, and everything is signed at the end.
  //   initToday  - violates each of the first four properties.
  //   initKeep   - violates singlesAbove.
  pure val ROWS = 2
  pure val MAX_MOVES = 3
  pure val MAX_RETRIES = 2
  pure val REPLAY = -1

  type Issue = { move: int, time: int }

  var clock: int
  var phase: str
  var rows: int
  var numbers: List[int]
  var early: Set[int] // moves made while the replays held no numbers
  var held: Set[Issue]
  var signed: List[Issue]
  var refused: Set[int]
  var made: int
  var retries: int
  var lastReleased: int
  var movedWhileOut: bool
  var fellBackAfterMove: bool
  var seen: int
  var peerArrived: bool
  var stale: bool // another author's row was accepted since the replays were numbered
  var singleBelow: bool
  var rule: str

  action initWith(chosen: str): bool = all {
    clock' = 0,
    phase' = "ready",
    rows' = ROWS,
    numbers' = List(),
    early' = Set(),
    held' = Set(),
    signed' = List(),
    refused' = Set(),
    made' = 0,
    retries' = 0,
    lastReleased' = -1,
    movedWhileOut' = false,
    fellBackAfterMove' = false,
    seen' = -1,
    peerArrived' = false,
    stale' = false,
    singleBelow' = false,
    rule' = chosen,
  }
  action init = initWith("fix")
  action initToday = initWith("today")
  action initKeep = initWith("keep")

  // A new move during the install: it takes its number now and is held.
  action newMove = all {
    made < MAX_MOVES,
    phase != "done",
    held' = held.union(Set({ move: made, time: clock })),
    clock' = clock + 1,
    made' = made + 1,
    early' = if (numbers == List()) early.union(Set(made)) else early,
    movedWhileOut' = (movedWhileOut or phase == "out"),
    phase' = phase, rows' = rows, numbers' = numbers, signed' = signed, refused' = refused, retries' = retries,
    lastReleased' = lastReleased, fellBackAfterMove' = fellBackAfterMove, seen' = seen, peerArrived' = peerArrived,
    stale' = stale, singleBelow' = singleBelow, rule' = rule,
  }

  val usable = rule == "keep" or not(stale)

  // The chunk goes out: rows that have no usable number take one.
  action sendChunk = all {
    phase == "ready",
    phase' = "out",
    numbers' =
      if (numbers == List() or not(usable)) range(0, ROWS).foldl(List(), (acc, i) => acc.append(clock + i)) else numbers,
    clock' = if (numbers == List() or not(usable)) clock + ROWS else clock,
    movedWhileOut' = false,
    rows' = rows, held' = held, signed' = signed, refused' = refused, made' = made, retries' = retries, early' = early,
    lastReleased' = lastReleased, fellBackAfterMove' = fellBackAfterMove, seen' = seen, peerArrived' = peerArrived,
    stale' = (stale and usable), singleBelow' = singleBelow, rule' = rule,
  }

  action chunkSigned = all {
    phase == "out",
    phase' = "done",
    signed' = numbers.foldl(List(), (acc, time) => acc.append({ move: REPLAY, time: time })),
    rows' = 0,
    clock' = clock, numbers' = numbers, held' = held, refused' = refused, made' = made, retries' = retries,
    early' = early, lastReleased' = lastReleased, movedWhileOut' = movedWhileOut,
    fellBackAfterMove' = fellBackAfterMove, seen' = seen, peerArrived' = peerArrived,
    stale' = stale, singleBelow' = singleBelow, rule' = rule,
  }

  val givesBack = rule == "today" or (rule == "fix" and clock == numbers[0] + ROWS)
  action fallBackTo(target: str, tries: int): bool = all {
    phase == "out",
    phase' = target,
    clock' = if (givesBack) numbers[0] else clock,
    numbers' = if (givesBack) List() else numbers,
    fellBackAfterMove' = (fellBackAfterMove or movedWhileOut),
    retries' = tries,
    rows' = rows, held' = held, signed' = signed, refused' = refused, made' = made, early' = early,
    lastReleased' = lastReleased, movedWhileOut' = movedWhileOut, seen' = seen, peerArrived' = peerArrived,
    stale' = stale, singleBelow' = singleBelow, rule' = rule,
  }
  action chunkRetry = all { retries < MAX_RETRIES, fallBackTo("ready", retries + 1) }
  action chunkSingles = fallBackTo("singles", retries)

  action signSingle = all {
    phase == "singles",
    rows > 0,
    val fresh = numbers == List() or not(usable)
    val time = if (fresh) clock else numbers[ROWS - rows]
    all {
      signed' = signed.append({ move: REPLAY, time: time }),
      clock' = if (fresh) clock + 1 else clock,
      singleBelow' = (singleBelow or time <= seen),
      seen' = if (time > seen) time else seen,
    },
    rows' = rows - 1,
    phase' = if (rows == 1) "done" else "singles",
    numbers' = numbers, held' = held, refused' = refused, made' = made, retries' = retries, early' = early,
    lastReleased' = lastReleased, movedWhileOut' = movedWhileOut, fellBackAfterMove' = fellBackAfterMove,
    peerArrived' = peerArrived, stale' = stale, rule' = rule,
  }

  // Another author's row is accepted; it was numbered from that author's own counter.
  action peerRow = all {
    not(peerArrived),
    phase == "out" or phase == "singles",
    seen' = clock,
    clock' = clock + 1,
    peerArrived' = true,
    phase' = phase, rows' = rows, numbers' = numbers, held' = held, signed' = signed, refused' = refused,
    made' = made, retries' = retries, early' = early, lastReleased' = lastReleased, movedWhileOut' = movedWhileOut,
    fellBackAfterMove' = fellBackAfterMove, stale' = true, singleBelow' = singleBelow, rule' = rule,
  }

  // The install settled: the held moves go out, lowest number first.
  pure def before(a: Issue, b: Issue): bool = a.time < b.time or (a.time == b.time and a.move < b.move)
  action releaseHeld = all {
    phase == "done",
    held != Set(),
    nondet least = oneOf(held)
    all {
      held.forall(other => other == least or before(least, other)),
      signed' = if (least.time == lastReleased) signed else signed.append(least),
      refused' = if (least.time == lastReleased) refused.union(Set(least.move)) else refused,
      held' = held.exclude(Set(least)),
      lastReleased' = if (least.time == lastReleased) -1 else least.time,
    },
    clock' = clock, phase' = phase, rows' = rows, numbers' = numbers, made' = made, retries' = retries,
    early' = early, movedWhileOut' = movedWhileOut, fellBackAfterMove' = fellBackAfterMove, seen' = seen, peerArrived' = peerArrived,
    stale' = stale, singleBelow' = singleBelow, rule' = rule,
  }

  action stutter = all {
    clock' = clock, phase' = phase, rows' = rows, numbers' = numbers, held' = held, signed' = signed,
    refused' = refused, made' = made, retries' = retries, early' = early, lastReleased' = lastReleased,
    movedWhileOut' = movedWhileOut, fellBackAfterMove' = fellBackAfterMove, seen' = seen, peerArrived' = peerArrived,
    stale' = stale, singleBelow' = singleBelow, rule' = rule,
  }

  action step = any { newMove, sendChunk, chunkSigned, chunkRetry, chunkSingles, signSingle, peerRow, releaseHeld, stutter }

  val numbersUnique = and {
    signed.indices().forall(i => signed.indices().forall(j => i == j or signed[i].time != signed[j].time)),
    held.forall(a => held.forall(b => a.move == b.move or a.time != b.time)),
    signed.indices().forall(i => held.forall(b => signed[i].time != b.time)),
  }
  val neverDropped = refused == Set()
  val madeOrder = signed.indices().forall(i => signed.indices().forall(j =>
    i >= j or signed[i].move == REPLAY or signed[j].move == REPLAY or signed[i].move < signed[j].move))
  val replaysFirst = signed.indices().forall(i => signed.indices().forall(j =>
    signed[i].move != REPLAY or signed[j].move == REPLAY or peerArrived or early.contains(signed[j].move) or signed[i].time < signed[j].time))
  val singlesAbove = not(singleBelow)
  val safety = numbersUnique and neverDropped and madeOrder and replaysFirst and singlesAbove

  // Witnesses (each must be reached under init).
  val reachedMoveDuringFallback = fellBackAfterMove
  val reachedAllSigned = fellBackAfterMove and phase == "done" and held == Set() and signed.length() == ROWS + MAX_MOVES

  // The browser leg: the chunk takes 0 and 1, move 0 takes 2, the chunk falls back, and moves 1 and 2 come between
  // the singles. Set back to 0: move 1 gets 1 (signed before move 0) and move 2 gets 2 again (refused).
  run todayLegTest =
    initToday.then(sendChunk).then(newMove).then(chunkSingles).then(signSingle).then(newMove).then(newMove)
      .then(signSingle).then(releaseHeld).then(releaseHeld).then(releaseHeld)
      .expect(refused == Set(2) and signed.length() == 4 and signed[2].move == 1 and signed[3].move == 0)

  run fixLegTest =
    init.then(sendChunk).then(newMove).then(chunkSingles).then(signSingle).then(newMove).then(newMove)
      .then(signSingle).then(releaseHeld).then(releaseHeld).then(releaseHeld)
      .expect(refused == Set() and signed.length() == 5 and signed[2].move == 0 and signed[3].move == 1 and signed[4].move == 2)

  // Each try of a refused chunk hands the number after it out again.
  run todayRetryTest =
    initToday.then(sendChunk).then(newMove).then(chunkRetry).then(sendChunk).then(newMove).then(chunkSigned)
      .then(releaseHeld).then(releaseHeld)
      .expect(refused == Set(1))

  run fixRetryTest =
    init.then(sendChunk).then(newMove).then(chunkRetry).then(sendChunk).then(newMove).then(chunkSigned)
      .then(releaseHeld).then(releaseHeld)
      .expect(refused == Set() and signed.length() == 4)

  // With no new move while the chunk is out, both rules sign the rows at the same consecutive times (the creator's
  // byte quotes before a replay, and tests/app-rollover-drain-batch-crash-native.test.ts, count on that).
  run todayQuietTest =
    initToday.then(sendChunk).then(chunkSingles).then(signSingle).then(signSingle)
      .expect(numbersUnique and signed[0].time == 0 and signed[1].time == 1)

  run fixQuietTest =
    init.then(sendChunk).then(chunkSingles).then(signSingle).then(signSingle)
      .expect(numbersUnique and signed[0].time == 0 and signed[1].time == 1)

  // A new move while the chunk is out, then another author's row between the singles: the second single is numbered
  // above that row, not with the number it kept.
  run keepPeerTest =
    initKeep.then(sendChunk).then(newMove).then(chunkSingles).then(signSingle).then(peerRow).then(signSingle)
      .expect(singleBelow)

  run fixPeerTest =
    init.then(sendChunk).then(newMove).then(chunkSingles).then(signSingle).then(peerRow).then(signSingle)
      .then(releaseHeld)
      .expect(numbersUnique and singlesAbove and refused == Set() and signed.length() == 3)
}
