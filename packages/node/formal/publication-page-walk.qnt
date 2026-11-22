module publicationPageWalk {
  // One pending-publication walk of a live plane (v3-live publishPendingPage over publishPending), in one
  // registration task. The outbox holds N rows after the walk's cursor, in author-sequence order:
  //   read   the walk reads the outbox from its cursor. Before the fix: one one-record page per row
  //          (publishPending per accepted row, each reading again from the cursor). The fix: ONE page of
  //          the rows, read once (PublicationPageSource), served to publishPending row by row.
  //   take   publishPending reaches the next row as read: a published or displaced row is skipped (the
  //          cursor passes it); a pending current row is checked against the plane's quarantine NOW (when
  //          the walk reaches it, synchronously before its send starts): a quarantined row is marked without
  //          a send, any other row is sent.
  //   send   the network send; it may fail. A failure ends the walk.
  //   mark   the exact compare-and-mark: pending -> published only if the stored row is still that pending
  //          row. A row the environment changed since the read (pruned, superseded) is not marked: the walk
  //          ends with its state unknown.
  // The environment quarantines a row or changes a stored row at any point while the walk runs (one event per run:
  // every claim needs at most one interference). Rows are only
  // read, sent and marked by this walk (one registration task; every other publisher is another task).
  //
  // Claims:
  //  - markAfterSend: every row the walk marks was sent first, or was quarantined when the walk reached it.
  //  - failureLeavesRest: after a failed send, that row and every later row stay unmarked by the walk.
  //  - quarantineFresh: no row is sent while the plane holds it quarantined at the moment the walk reaches it
  //    (the decision uses the plane's quarantine at take time, not the page read's).
  //  - exactMark: no stored row the environment changed is ever marked.
  //  - work: one outbox read per walk (stepPreFix reads once per row: violated).
  // Mutants: stepMarkBeforeSend, stepContinueAfterFailure, stepQuarantineAtRead, stepBlindMark.
  pure val N = 3
  pure val ROWS = 0.to(N - 1)

  // Stored rows: "pending", "published" or "changed" (pruned or superseded since any read).
  var stored: int -> str
  // Row kinds, fixed at init: "current" or "displaced".
  var kind: int -> str
  var quarantined: int -> bool
  // What the walk's page read saw (the fix reads once; before the fix, each row's own read).
  var seen: int -> str
  var seenQuarantine: int -> bool
  var sent: int -> bool
  var marked: int -> bool
  var cursor: int
  var reads: int
  // 0 before the read, 1 walking, 2 sending the cursor's row, 3 marking it, 9 done.
  var pc: int
  var skipSend: bool
  var failedAt: int
  var badMark: bool
  var badSend: bool
  var badCas: bool
  var outcome: str
  // Environment events so far (bounded: one interference per walk is enough for every claim).
  var envEvents: int

  val markAfterSend = not(badMark)
  val failureLeavesRest = ROWS.forall(j => j >= failedAt implies not(marked.get(j)))
  val quarantineFresh = not(badSend)
  val exactMark = not(badCas)
  val oneReadPerWalk = reads <= 1

  // Witnesses (expected violated: each path is reachable).
  val neverPublishedTwoFromOneRead = not(reads == 1 and ROWS.filter(i => marked.get(i) and sent.get(i)).size() >= 2)
  val neverFailed = outcome != "failed"
  val neverUnknown = outcome != "unknown"
  val neverQuarantineMarked = not(ROWS.exists(i => marked.get(i) and not(sent.get(i))))

  action init = all {
    nondet k = ROWS.setOfMaps(Set("current", "displaced")).oneOf()
    nondet s = ROWS.setOfMaps(Set("pending", "published")).oneOf()
    all {
      kind' = k, stored' = s, quarantined' = ROWS.mapBy(_ => false),
      seen' = ROWS.mapBy(_ => "none"), seenQuarantine' = ROWS.mapBy(_ => false),
      sent' = ROWS.mapBy(_ => false), marked' = ROWS.mapBy(_ => false),
      cursor' = 0, reads' = 0, pc' = 0, skipSend' = false, failedAt' = N,
      badMark' = false, badSend' = false, badCas' = false, outcome' = "running", envEvents' = 0,
    }
  }

  action unchangedWalk = all {
    seen' = seen, seenQuarantine' = seenQuarantine, sent' = sent, marked' = marked, cursor' = cursor, reads' = reads,
    pc' = pc, skipSend' = skipSend, failedAt' = failedAt, badMark' = badMark, badSend' = badSend, badCas' = badCas,
    outcome' = outcome,
  }

  // Environment: quarantine a row, or change a stored pending row, while the walk runs.
  action envQuarantine = all {
    pc < 9, envEvents < 1,
    nondet i = ROWS.oneOf()
    all { not(quarantined.get(i)), quarantined' = quarantined.set(i, true), stored' = stored, kind' = kind, envEvents' = envEvents + 1, unchangedWalk },
  }
  action envChange = all {
    pc < 9, envEvents < 1,
    nondet i = ROWS.oneOf()
    all { stored.get(i) == "pending", stored' = stored.set(i, "changed"), quarantined' = quarantined, kind' = kind, envEvents' = envEvents + 1,
      unchangedWalk },
  }

  // The page read (the fix: once, every row after the cursor).
  action readPage = all {
    pc == 0,
    seen' = stored, seenQuarantine' = quarantined, reads' = reads + 1, pc' = 1,
    stored' = stored, kind' = kind, quarantined' = quarantined, sent' = sent, marked' = marked, cursor' = cursor,
    skipSend' = skipSend, failedAt' = failedAt, badMark' = badMark, badSend' = badSend, badCas' = badCas, outcome' = outcome,
    envEvents' = envEvents,
  }
  // Before the fix: the walk reads each row on its own when it reaches it (one read per row).
  action readRow = all {
    pc == 0 or pc == 1, cursor < N, seen.get(cursor) == "none",
    seen' = seen.set(cursor, stored.get(cursor)), seenQuarantine' = seenQuarantine.set(cursor, quarantined.get(cursor)),
    reads' = reads + 1, pc' = 1,
    stored' = stored, kind' = kind, quarantined' = quarantined, sent' = sent, marked' = marked, cursor' = cursor,
    skipSend' = skipSend, failedAt' = failedAt, badMark' = badMark, badSend' = badSend, badCas' = badCas, outcome' = outcome,
    envEvents' = envEvents,
  }

  // Reaching the cursor's row as read. quarantineAtRead (mutant): decide from the read's quarantine.
  action take(quarantineAtRead: bool, markBeforeSend: bool): bool = all {
    pc == 1, cursor < N, seen.get(cursor) != "none",
    val r = cursor
    val skip = seen.get(r) != "pending" or kind.get(r) == "displaced"
    val q = if (quarantineAtRead) seenQuarantine.get(r) else quarantined.get(r)
    all {
      cursor' = if (skip) cursor + 1 else cursor,
      pc' = if (skip) 1 else if (q or markBeforeSend) 3 else 2,
      skipSend' = q,
      // A send starts synchronously at take: it is bad when the plane holds the row quarantined now.
      badSend' = (badSend or (not(skip) and not(q) and quarantined.get(r))),
      stored' = stored, kind' = kind, quarantined' = quarantined, seen' = seen, seenQuarantine' = seenQuarantine,
      sent' = sent, marked' = marked, reads' = reads, failedAt' = failedAt, badMark' = badMark, badCas' = badCas,
      outcome' = outcome, envEvents' = envEvents,
    },
  }
  // The send's outcome. continueAfterFailure (mutant): skip the failed row and go on.
  action sendRow(ok: bool, continueAfterFailure: bool, markBeforeSend: bool): bool = all {
    pc == 2,
    val r = cursor
    all {
      sent' = if (ok) sent.set(r, true) else sent,
      pc' = if (ok) (if (markBeforeSend) 1 else 3) else if (continueAfterFailure) 1 else 9,
      cursor' = if ((ok and markBeforeSend) or (not(ok) and continueAfterFailure)) cursor + 1 else cursor,
      // failedAt records the first failed send (N: none).
      failedAt' = if (ok or failedAt < N) failedAt else r,
      outcome' = if (ok or continueAfterFailure) outcome else "failed",
      stored' = stored, kind' = kind, quarantined' = quarantined, seen' = seen, seenQuarantine' = seenQuarantine,
      marked' = marked, reads' = reads, skipSend' = skipSend, badMark' = badMark, badSend' = badSend, badCas' = badCas,
      envEvents' = envEvents,
    },
  }
  // The exact compare-and-mark. blind (mutant): marks whatever is stored.
  action markRow(blind: bool, markBeforeSend: bool): bool = all {
    pc == 3,
    val r = cursor
    val exact = stored.get(r) == "pending"
    all {
      stored' = if (exact or blind) stored.set(r, "published") else stored,
      marked' = if (exact or blind) marked.set(r, true) else marked,
      badCas' = (badCas or (blind and not(exact))),
      badMark' = (badMark or ((exact or blind) and not(sent.get(r)) and not(skipSend))),
      pc' = if (exact or blind) (if (markBeforeSend and not(skipSend)) 2 else 1) else 9,
      cursor' = if ((exact or blind) and not(markBeforeSend and not(skipSend))) cursor + 1 else cursor,
      outcome' = if (exact or blind) outcome else "unknown",
      kind' = kind, quarantined' = quarantined, seen' = seen, seenQuarantine' = seenQuarantine, sent' = sent,
      reads' = reads, skipSend' = skipSend, failedAt' = failedAt, badSend' = badSend, envEvents' = envEvents,
    },
  }
  action finish = all {
    pc == 1, cursor == N,
    pc' = 9, outcome' = if (ROWS.exists(i => marked.get(i))) "published" else "empty",
    stored' = stored, kind' = kind, quarantined' = quarantined, seen' = seen, seenQuarantine' = seenQuarantine,
    sent' = sent, marked' = marked, cursor' = cursor, reads' = reads, skipSend' = skipSend, failedAt' = failedAt,
    badMark' = badMark, badSend' = badSend, badCas' = badCas, envEvents' = envEvents,
  }
  action done = all {
    pc == 9,
    stored' = stored, kind' = kind, quarantined' = quarantined, envEvents' = envEvents, unchangedWalk,
  }

  action walkStep(perRowRead: bool, quarantineAtRead: bool, markBeforeSend: bool, continueAfterFailure: bool, blind: bool): bool = any {
    all { (if (perRowRead) pc < 0 else pc >= 0), readPage },
    all { (if (perRowRead) pc >= 0 else pc < 0), readRow },
    take(quarantineAtRead, markBeforeSend),
    sendRow(true, continueAfterFailure, markBeforeSend),
    sendRow(false, continueAfterFailure, markBeforeSend),
    markRow(blind, markBeforeSend),
    finish,
  }
  action stepWith(perRowRead: bool, quarantineAtRead: bool, markBeforeSend: bool, continueAfterFailure: bool, blind: bool): bool = any {
    envQuarantine, envChange, walkStep(perRowRead, quarantineAtRead, markBeforeSend, continueAfterFailure, blind), done,
  }
  // The fix: one page read, every row decided when the walk reaches it, sent before its exact mark.
  action step = stepWith(false, false, false, false, false)
  // Before the fix: one read per row (publishPending per accepted row).
  action stepPreFix = stepWith(true, false, false, false, false)
  // Mutants.
  action stepMarkBeforeSend = stepWith(false, false, true, false, false)
  action stepContinueAfterFailure = stepWith(false, false, false, true, false)
  action stepQuarantineAtRead = stepWith(false, true, false, false, false)
  action stepBlindMark = stepWith(false, false, false, false, true)

  // Deterministic runs over three pending current rows.
  action initAllPending = all {
    kind' = ROWS.mapBy(_ => "current"), stored' = ROWS.mapBy(_ => "pending"), quarantined' = ROWS.mapBy(_ => false),
    seen' = ROWS.mapBy(_ => "none"), seenQuarantine' = ROWS.mapBy(_ => false),
    sent' = ROWS.mapBy(_ => false), marked' = ROWS.mapBy(_ => false),
    cursor' = 0, reads' = 0, pc' = 0, skipSend' = false, failedAt' = N,
    badMark' = false, badSend' = false, badCas' = false, outcome' = "running", envEvents' = 0,
  }
  action fixWalk = any { readPage, take(false, false), sendRow(true, false, false), markRow(false, false), finish }
  action preFixWalk = any { readRow, take(false, false), sendRow(true, false, false), markRow(false, false), finish }
  // read, then 3 x (take, send, mark), finish.
  run fixOneReadTest =
    initAllPending.then(fixWalk)
      .then(fixWalk).then(fixWalk).then(fixWalk)
      .then(fixWalk).then(fixWalk).then(fixWalk)
      .then(fixWalk).then(fixWalk).then(fixWalk)
      .then(fixWalk)
      .expect(outcome == "published" and reads == 1 and ROWS.forall(i => marked.get(i) and sent.get(i)))
  // 3 x (read, take, send, mark), finish.
  run preFixReadPerRowTest =
    initAllPending.then(preFixWalk).then(preFixWalk).then(preFixWalk).then(preFixWalk)
      .then(preFixWalk).then(preFixWalk).then(preFixWalk).then(preFixWalk)
      .then(preFixWalk).then(preFixWalk).then(preFixWalk).then(preFixWalk)
      .then(preFixWalk)
      .expect(outcome == "published" and reads == N)
  // The second row's send fails: the first is marked, the second and third stay pending.
  run failureLeavesRestTest =
    initAllPending.then(readPage)
      .then(take(false, false)).then(sendRow(true, false, false)).then(markRow(false, false))
      .then(take(false, false)).then(sendRow(false, false, false))
      .expect(outcome == "failed" and marked.get(0) and not(marked.get(1)) and not(marked.get(2))
        and stored.get(1) == "pending" and stored.get(2) == "pending")
  // A row quarantined after the page read is marked without a send when the walk reaches it.
  run quarantineAfterReadTest =
    initAllPending.then(readPage)
      .then(all { quarantined' = quarantined.set(0, true), stored' = stored, kind' = kind, envEvents' = 1, unchangedWalk })
      .then(take(false, false)).then(markRow(false, false))
      .expect(marked.get(0) and not(sent.get(0)) and quarantineFresh)
}
