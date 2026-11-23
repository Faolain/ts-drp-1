module publicationPageWalk {
  // The pending-publication walk of a live plane (v3-live publishPending), as registration tasks that
  // interleave with the plane's other work. Every task holds the plane's one serial gate, so the issue,
  // ingress and settlement tasks of the plane run only between publication tasks.
  //
  // The outbox holds rows in author-sequence order. The environment appends rows between tasks (an issue
  // task), quarantines rows and changes stored rows at any time, and resets the cursor between tasks (a
  // reused predecessor registration).
  //
  // One publication task:
  //   obtain  the next row after the cursor. The fix: from a page of up to P rows cached on the
  //           registration, served only while the cache is aligned with the cursor (its next row is the
  //           row after the cursor). An empty or misaligned cache is replaced by one outbox read from the
  //           cursor; a read that finds nothing ends the task empty. Before the fix, every row was read
  //           on its own (a page of one row).
  //   take    publishPending reaches the row as read: a published or displaced row is passed (the cursor
  //           moves past it and the same task obtains the next row); a pending current row is checked
  //           against the plane's quarantine when the walk reaches it: a quarantined row is marked
  //           without a send, any other row is sent.
  //   send    the network send; a failure ends the task and drops the cache.
  //   mark    the exact compare-and-mark; a changed stored row is not marked, ends the task and drops
  //           the cache. A marked row ends the task: one row per task.
  //
  // Claims:
  //  - markAfterSend: no row is marked before its send succeeded, unless quarantined when reached.
  //  - quarantineFresh: the quarantine decision is the plane's when the walk reaches the row.
  //  - exactMark: a stored row the environment changed is never marked.
  //  - noSkip: the cursor never passes a pending current row it did not mark.
  //  - drained: when a task finds the outbox empty, no present current row is still pending.
  //  - oneRowPerTask: no task marks more than one row (the gate is held for at most one send).
  //  - readsBounded: outbox reads that found rows are at most one per P rows consumed (and one ahead),
  //    plus one per append, cache drop and cursor reset (stepPreFix, one read per row, violates it).
  //  - noPrunedServe: a task never takes a row the store no longer holds. The environment prunes a prefix
  //    of closed-epoch rows: the prefix that D109d reclamation, creator successor cleanup and retirement
  //    remove. The walk classifies a closed-epoch row as displaced or historical, never current, and a
  //    row of the plane's own epoch (current) is never pruned while the plane is live; here every row
  //    in a pruned prefix is "displaced". In the code every prune is ordered between publication tasks:
  //    reclamation is a registration task, creator cleanup runs before the successor handle exists. A
  //    task ends by marking a current row (or empty, or failed, which drops the cache), so at a task
  //    boundary every cached row follows a current row and no prefix of closed-epoch rows reaches it
  //    (step). A prune in the middle of a task
  //    (stepPruneMidTask) can remove the row a task already read, with or without the cache: the cache
  //    relies on that ordering, as the one-row read does.
  //    A cursor reset (a reused predecessor) also drops the cache, as reclaimV3RuntimeKernel does.
  // Mutants: stepPruneMidTask (a prune is not ordered with publication tasks), stepWholePage (the unmerged 1ac7419cd walk: a task keeps publishing the page),
  // stepStaleEmpty (an exhausted cache answers empty without reading), stepUnkeyedCache (the cache is
  // served without the cursor check and kept after a failure), stepMarkBeforeSend, stepQuarantineAtRead,
  // stepBlindMark.
  pure val N = 4
  pure val P = 2
  pure val ROWS = 0.to(N - 1)

  var present: int -> bool
  // "pending", "published" or "changed" (pruned or superseded after a read).
  var stored: int -> str
  var kind: int -> str
  var quarantined: int -> bool
  // What the read that filled the cache saw, per row.
  var seen: int -> str
  var seenQuarantine: int -> bool
  // The cached rows [cacheFrom, cacheTo); exhausted: the read that filled it returned fewer than its limit.
  var cacheFrom: int
  var cacheTo: int
  var exhausted: bool
  var cursor: int
  var cur: int
  // 0 between tasks, 1 obtaining, 4 taking, 2 sending, 3 marking.
  var pc: int
  var skipSend: bool
  var taskMarks: int
  var sent: int -> bool
  var marked: int -> bool
  var reads: int
  var emptyReads: int
  var consumed: int
  var appends: int
  var drops: int
  var resets: int
  var envEvents: int
  var lastEmpty: bool
  var overOne: bool
  var badMark: bool
  var badSend: bool
  var badCas: bool
  var badSkip: bool
  // Rows below prunedTo are pruned: no read returns them and the store no longer holds them.
  var prunedTo: int
  var badPruned: bool

  val markAfterSend = not(badMark)
  val quarantineFresh = not(badSend)
  val exactMark = not(badCas)
  val noSkip = not(badSkip)
  val noPrunedServe = not(badPruned)
  val drained = lastEmpty implies ROWS.forall(i => (present.get(i) and kind.get(i) == "current") implies stored.get(i) != "pending")
  val oneRowPerTask = not(overOne)
  // The read in flight (its first row not yet consumed) is the one allowed ahead.
  val readsBounded = reads - emptyReads <= consumed / P + 1 + appends + drops + resets
  val safety = markAfterSend and quarantineFresh and exactMark and noSkip and drained and noPrunedServe

  // Witnesses (expected violated: each path is reachable).
  val neverTwoMarkedFromOneRead = not(reads == 1 and ROWS.filter(i => marked.get(i)).size() >= 2)
  val neverDrained = not(lastEmpty and ROWS.exists(i => marked.get(i)))
  val neverAppendPublished = not(appends > 0 and ROWS.exists(i => marked.get(i)) and lastEmpty)
  val neverQuarantineMarked = not(ROWS.exists(i => marked.get(i) and not(sent.get(i))))
  val neverPrunedThenPublished = not(prunedTo > 0 and ROWS.exists(i => i >= prunedTo and marked.get(i)))

  pure def minInt(a: int, b: int): int = if (a < b) a else b
  // The first index at or after `from` with no row (N when every row from there is present).
  def firstAbsent(p: int -> bool, from: int): int =
    ROWS.filter(i => i >= from and not(p.get(i))).fold(N, (m, i) => minInt(m, i))

  action initWith(pr: int -> bool, k: int -> str): bool = all {
    present' = pr, stored' = ROWS.mapBy(_ => "pending"), kind' = k, quarantined' = ROWS.mapBy(_ => false),
    seen' = ROWS.mapBy(_ => "none"), seenQuarantine' = ROWS.mapBy(_ => false),
    cacheFrom' = 0, cacheTo' = 0, exhausted' = false, cursor' = 0, cur' = 0, pc' = 0, skipSend' = false, taskMarks' = 0,
    sent' = ROWS.mapBy(_ => false), marked' = ROWS.mapBy(_ => false),
    reads' = 0, emptyReads' = 0, consumed' = 0, appends' = 0, drops' = 0, resets' = 0, envEvents' = 0,
    lastEmpty' = false, overOne' = false, badMark' = false, badSend' = false, badCas' = false, badSkip' = false,
    prunedTo' = 0, badPruned' = false,
  }
  action init = all {
    nondet n = 0.to(N).oneOf()
    nondet k = ROWS.setOfMaps(Set("current", "displaced")).oneOf()
    initWith(ROWS.mapBy(i => i < n), k),
  }
  action initAllCurrent = initWith(ROWS.mapBy(i => i < 3), ROWS.mapBy(_ => "current"))

  action keepRows = all { present' = present, stored' = stored, kind' = kind, quarantined' = quarantined, prunedTo' = prunedTo }
  action keepCache = all { seen' = seen, seenQuarantine' = seenQuarantine, cacheFrom' = cacheFrom, cacheTo' = cacheTo, exhausted' = exhausted }
  action keepFlags = all { lastEmpty' = lastEmpty, overOne' = overOne, badMark' = badMark, badSend' = badSend, badCas' = badCas, badSkip' = badSkip, badPruned' = badPruned }
  action keepWalk = all { cursor' = cursor, cur' = cur, pc' = pc, skipSend' = skipSend, taskMarks' = taskMarks, sent' = sent, marked' = marked }
  action keepCounts = all {
    reads' = reads, emptyReads' = emptyReads, consumed' = consumed, appends' = appends, drops' = drops, resets' = resets,
    envEvents' = envEvents,
  }

  // Environment.
  action envQuarantine = all {
    envEvents < 2,
    nondet i = ROWS.oneOf()
    all {
      present.get(i), not(quarantined.get(i)),
      quarantined' = quarantined.set(i, true), present' = present, stored' = stored, kind' = kind, prunedTo' = prunedTo,
      keepCache, keepWalk, keepFlags,
      reads' = reads, emptyReads' = emptyReads, consumed' = consumed, appends' = appends, drops' = drops, resets' = resets,
      envEvents' = envEvents + 1,
    },
  }
  action envChange = all {
    envEvents < 2,
    nondet i = ROWS.oneOf()
    all {
      present.get(i), stored.get(i) == "pending",
      stored' = stored.set(i, "changed"), present' = present, kind' = kind, quarantined' = quarantined, prunedTo' = prunedTo,
      keepCache, keepWalk, keepFlags,
      reads' = reads, emptyReads' = emptyReads, consumed' = consumed, appends' = appends, drops' = drops, resets' = resets,
      envEvents' = envEvents + 1,
    },
  }
  // An issue task appends the next row (the gate is free: between publication tasks).
  action appendAs(k: str): bool = all {
    pc == 0, envEvents < 2, firstAbsent(present, 0) < N,
    val i = firstAbsent(present, 0)
    all {
      present' = present.set(i, true), stored' = stored.set(i, "pending"), kind' = kind.set(i, k), quarantined' = quarantined,
      prunedTo' = prunedTo,
      keepCache, keepWalk,
      lastEmpty' = false, overOne' = overOne, badMark' = badMark, badSend' = badSend, badCas' = badCas, badSkip' = badSkip,
      badPruned' = badPruned,
      reads' = reads, emptyReads' = emptyReads, consumed' = consumed, appends' = appends + 1, drops' = drops, resets' = resets,
      envEvents' = envEvents + 1,
    },
  }
  action envAppend = any { appendAs("current"), appendAs("displaced") }
  // A reused predecessor registration starts its cursor again (between tasks).
  action envReset = all {
    pc == 0, envEvents < 2, cursor > 0,
    cursor' = 0, cur' = cur, pc' = pc, skipSend' = skipSend, taskMarks' = taskMarks, sent' = sent, marked' = marked,
    keepRows, keepFlags,
    seen' = seen, seenQuarantine' = seenQuarantine, cacheFrom' = cacheFrom, cacheTo' = cacheFrom, exhausted' = exhausted,
    reads' = reads, emptyReads' = emptyReads, consumed' = consumed, appends' = appends, drops' = drops, resets' = resets + 1,
    envEvents' = envEvents + 1,
  }

  // The store prunes the closed-epoch prefix [0, t): every row in it is displaced (a current row, of the
  // plane's own epoch, is never pruned). midTask false: only between publication tasks (the code's
  // ordering); true: at any point of a task.
  action envPrune(midTask: bool): bool = all {
    pc == 0 or midTask, envEvents < 2,
    nondet t = 1.to(N).oneOf()
    all {
      t > prunedTo,
      ROWS.forall(i => i < t implies (present.get(i) and kind.get(i) == "displaced")),
      prunedTo' = t, present' = present, stored' = stored, kind' = kind, quarantined' = quarantined,
      keepCache, keepWalk, keepFlags,
      reads' = reads, emptyReads' = emptyReads, consumed' = consumed, appends' = appends, drops' = drops, resets' = resets,
      envEvents' = envEvents + 1,
    },
  }

  action startTask = all {
    pc == 0,
    pc' = 1, taskMarks' = 0, cursor' = cursor, cur' = cur, skipSend' = skipSend, sent' = sent, marked' = marked,
    keepRows, keepCache, keepCounts, keepFlags,
  }

  // Obtain the next row. pageSize 1 is the pre-fix read per row. aligned false (mutant): the cache is
  // served whatever the cursor. staleEmpty (mutant): an exhausted, emptied cache answers empty.
  action obtain(pageSize: int, aligned: bool, staleEmpty: bool): bool = all {
    pc == 1,
    val servable = cacheFrom < cacheTo and (cacheFrom == cursor or not(aligned))
    // A read from the cursor returns no pruned row.
    val start = if (prunedTo > cursor) prunedTo else cursor
    val upTo = minInt(firstAbsent(present, start), start + pageSize)
    all {
      if (servable) all {
        // Served from the cache: the row taken is the cache's next row; a misaligned serve moves the cursor.
        cur' = cacheFrom, cacheFrom' = cacheFrom + 1, cacheTo' = cacheTo, exhausted' = exhausted,
        seen' = seen, seenQuarantine' = seenQuarantine, pc' = 4,
        badSkip' = (badSkip or ROWS.exists(j => j >= cursor and j < cacheFrom and present.get(j) and kind.get(j) == "current" and stored.get(j) == "pending")),
        reads' = reads, emptyReads' = emptyReads, lastEmpty' = lastEmpty,
      } else if (staleEmpty and exhausted and cacheFrom == cacheTo and reads > 0) all {
        // The mutant answers empty without reading.
        cur' = cur, cacheFrom' = cacheFrom, cacheTo' = cacheTo, exhausted' = exhausted,
        seen' = seen, seenQuarantine' = seenQuarantine, pc' = 0, badSkip' = badSkip,
        reads' = reads, emptyReads' = emptyReads, lastEmpty' = true,
      } else if (upTo <= start) all {
        // One read from the cursor found nothing: the task ends empty.
        cur' = cur, cacheFrom' = cursor, cacheTo' = cursor, exhausted' = true,
        seen' = seen, seenQuarantine' = seenQuarantine, pc' = 0, badSkip' = badSkip,
        reads' = reads + 1, emptyReads' = emptyReads + 1, lastEmpty' = true,
      } else all {
        // One read from the cursor fills the cache with rows [start, upTo) and serves the first.
        cur' = start, cacheFrom' = start + 1, cacheTo' = upTo, exhausted' = upTo - start < pageSize,
        seen' = ROWS.mapBy(i => if (i >= start and i < upTo) stored.get(i) else seen.get(i)),
        seenQuarantine' = ROWS.mapBy(i => if (i >= start and i < upTo) quarantined.get(i) else seenQuarantine.get(i)),
        pc' = 4, badSkip' = (badSkip or ROWS.exists(j => j >= cursor and j < start and present.get(j) and kind.get(j) == "current" and stored.get(j) == "pending")),
        reads' = reads + 1, emptyReads' = emptyReads, lastEmpty' = lastEmpty,
      },
      cursor' = cursor, skipSend' = skipSend, taskMarks' = taskMarks, sent' = sent, marked' = marked,
      keepRows,
      consumed' = consumed, appends' = appends, drops' = drops, resets' = resets, envEvents' = envEvents,
      overOne' = overOne, badMark' = badMark, badSend' = badSend, badCas' = badCas, badPruned' = badPruned,
    },
  }

  // Reach the taken row. quarantineAtRead (mutant): decide from the read's quarantine.
  action take(quarantineAtRead: bool, markBeforeSend: bool): bool = all {
    pc == 4,
    val r = cur
    val skip = seen.get(r) != "pending" or kind.get(r) == "displaced"
    val q = if (quarantineAtRead) seenQuarantine.get(r) else quarantined.get(r)
    all {
      cursor' = if (skip) r + 1 else r,
      consumed' = if (skip) consumed + 1 else consumed,
      pc' = if (skip) 1 else if (q or markBeforeSend) 3 else 2,
      skipSend' = q,
      badSend' = (badSend or (not(skip) and not(q) and quarantined.get(r))),
      // The store no longer holds a pruned row: reaching it (its issued-record check) fails the task.
      badPruned' = (badPruned or r < prunedTo),
      cur' = cur, taskMarks' = taskMarks, sent' = sent, marked' = marked,
      keepRows, keepCache,
      reads' = reads, emptyReads' = emptyReads, appends' = appends, drops' = drops, resets' = resets, envEvents' = envEvents,
      lastEmpty' = lastEmpty, overOne' = overOne, badMark' = badMark, badCas' = badCas, badSkip' = badSkip,
    },
  }

  // The send. keepOnFailure (mutant): the cache survives a failure.
  action send(ok: bool, keepOnFailure: bool, markBeforeSend: bool): bool = all {
    pc == 2,
    sent' = if (ok) sent.set(cur, true) else sent,
    pc' = if (not(ok)) 0 else if (markBeforeSend) 0 else 3,
    cursor' = if (ok and markBeforeSend) cur + 1 else cursor,
    consumed' = if (ok and markBeforeSend) consumed + 1 else consumed,
    cacheTo' = if (ok or keepOnFailure) cacheTo else cacheFrom,
    drops' = if (ok or keepOnFailure) drops else drops + 1,
    cur' = cur, skipSend' = skipSend, taskMarks' = taskMarks, marked' = marked,
    keepRows, seen' = seen, seenQuarantine' = seenQuarantine, cacheFrom' = cacheFrom, exhausted' = exhausted,
    reads' = reads, emptyReads' = emptyReads, appends' = appends, resets' = resets, envEvents' = envEvents, keepFlags,
  }

  // The exact compare-and-mark. blind (mutant): marks whatever is stored. wholePage (mutant): the task
  // goes on to the next row. markBeforeSend (mutant): marks, then sends.
  action mark(blind: bool, wholePage: bool, markBeforeSend: bool): bool = all {
    pc == 3,
    val r = cur
    val exact = stored.get(r) == "pending"
    val ok = exact or blind
    val sendNext = markBeforeSend and not(skipSend)
    all {
      stored' = if (ok) stored.set(r, "published") else stored,
      marked' = if (ok) marked.set(r, true) else marked,
      badCas' = (badCas or (blind and not(exact))),
      badMark' = (badMark or (ok and not(sent.get(r)) and not(skipSend))),
      taskMarks' = if (ok) taskMarks + 1 else taskMarks,
      overOne' = (overOne or (ok and taskMarks + 1 > 1)),
      cursor' = if (ok and not(sendNext)) r + 1 else cursor,
      consumed' = if (ok and not(sendNext)) consumed + 1 else consumed,
      pc' = if (not(ok)) 0 else if (sendNext) 2 else if (wholePage) 1 else 0,
      cacheTo' = if (ok) cacheTo else cacheFrom,
      drops' = if (ok) drops else drops + 1,
      present' = present, kind' = kind, quarantined' = quarantined, prunedTo' = prunedTo,
      seen' = seen, seenQuarantine' = seenQuarantine, cacheFrom' = cacheFrom, exhausted' = exhausted,
      cur' = cur, skipSend' = skipSend, sent' = sent,
      reads' = reads, emptyReads' = emptyReads, appends' = appends, resets' = resets, envEvents' = envEvents,
      lastEmpty' = lastEmpty, badSend' = badSend, badSkip' = badSkip, badPruned' = badPruned,
    },
  }

  action stepWith(pageSize: int, aligned: bool, keepOnFailure: bool, staleEmpty: bool, wholePage: bool,
                  quarantineAtRead: bool, markBeforeSend: bool, blind: bool): bool = any {
    envQuarantine, envChange, envAppend, envReset, envPrune(false), startTask,
    obtain(pageSize, aligned, staleEmpty),
    take(quarantineAtRead, markBeforeSend),
    send(true, keepOnFailure, markBeforeSend),
    send(false, keepOnFailure, markBeforeSend),
    mark(blind, wholePage, markBeforeSend),
  }
  // The fix: one row per task from a page cached on the registration, aligned with the cursor.
  action step = stepWith(P, true, false, false, false, false, false, false)
  // Before the fix: one outbox read per row.
  action stepPreFix = stepWith(1, true, false, false, false, false, false, false)
  // Mutants.
  action stepWholePage = stepWith(P, true, false, false, true, false, false, false)
  action stepStaleEmpty = stepWith(P, true, false, true, false, false, false, false)
  action stepUnkeyedCache = stepWith(P, false, true, false, false, false, false, false)
  action stepMarkBeforeSend = stepWith(P, true, false, false, false, false, true, false)
  action stepQuarantineAtRead = stepWith(P, true, false, false, false, true, false, false)
  action stepBlindMark = stepWith(P, true, false, false, false, false, false, true)
  // A prune not ordered with publication tasks: with the cache, and with the one-row read.
  action stepPruneMidTask = any { step, envPrune(true) }
  action stepPreFixPruneMidTask = any { stepPreFix, envPrune(true) }

  // Deterministic runs over three present pending current rows (P = 2).
  action fixTask = any { startTask, obtain(P, true, false), take(false, false), send(true, false, false), mark(false, false, false) }
  action preFixTask = any { startTask, obtain(1, true, false), take(false, false), send(true, false, false), mark(false, false, false) }
  // 3 rows x (start, obtain, take, send, mark) + (start, obtain empty) = 17 steps.
  run fixCachedTest =
    initAllCurrent.then(17.reps(_ => fixTask))
      .expect(lastEmpty and reads == 3 and emptyReads == 1 and ROWS.forall(i => i < 3 implies marked.get(i)) and not(overOne))
  run preFixReadPerRowTest =
    initAllCurrent.then(17.reps(_ => preFixTask))
      .expect(lastEmpty and reads == 4 and emptyReads == 1 and not(overOne))
  // A row appended after a short page was read and consumed is read and published before the empty answer.
  run appendAfterReadTest =
    initWith(ROWS.mapBy(i => i < 1), ROWS.mapBy(_ => "current"))
      .then(5.reps(_ => fixTask))
      .then(appendAs("current"))
      .then(7.reps(_ => fixTask))
      .expect(lastEmpty and marked.get(0) and marked.get(1) and drained)
  // Two displaced rows and a current row: the first task passes the displaced rows from one page and
  // publishes row 2; the closed-epoch prefix [0, 2) is pruned between tasks; the next task appends nothing,
  // reads from the cursor and ends empty. No pruned row is taken.
  run pruneBetweenTasksTest =
    initWith(ROWS.mapBy(i => i < 3), ROWS.mapBy(i => if (i < 2) "displaced" else "current"))
      .then(startTask).then(obtain(P, true, false)).then(take(false, false)).then(obtain(P, true, false))
      .then(take(false, false)).then(obtain(P, true, false)).then(take(false, false))
      .then(send(true, false, false)).then(mark(false, false, false))
      .then(envPrune(false))
      .then(startTask).then(obtain(P, true, false))
      .expect(marked.get(2) and lastEmpty and noPrunedServe and noSkip)
  // A failed send drops the cache; the next task reads again from the failed row and publishes it.
  run failureRetriedTest =
    initAllCurrent.then(startTask).then(obtain(P, true, false)).then(take(false, false)).then(send(false, false, false))
      .then(5.reps(_ => fixTask))
      .expect(marked.get(0) and cursor == 1 and drops == 1 and reads == 2 and noSkip)
}
