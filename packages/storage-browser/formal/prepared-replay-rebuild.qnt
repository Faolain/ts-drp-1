// OPFS journal replay prepared in one read, across a failed install (PRs 165 and 167).
//
// A recovery reads the journal's readiness and its first page in ONE synchronous store read (the OPFS readReplay),
// then may yield before it consumes the page. packages/storage-node/formal/durable-pipelined-read.qnt shows that the
// page is the one a call placed right after readiness would answer. This model covers what that one leaves out:
//   - the retirement fence is part of the same read, so no read that starts after the fence prepares a page;
//   - the page is consumed only while the journal is as it was read (its revision, and the store neither closed nor
//     poisoned). Otherwise recovery reads the page again with the ordinary call, which refuses a fenced or closed
//     journal and answers the same rows after an append;
//   - an install that fails before it takes the native hold leaves the writer accepting moves. The retry saves them,
//     then rebuilds from its OWN prepared read, so an accepted rebuild holds every move accepted before it.
//
// Modes: "fixed" holds. Each other mode breaks the invariant named after it:
//   "unsaved"     - the retry rebuilds without the save (before PR 167)       [rebuildComplete]
//   "carriedPage" - the rebuild consumes the page of the earlier read         [rebuildComplete]
//   "unfenced"    - the prepared read skips the retirement control            [fencedRefused]
//   "unguarded"   - the page is consumed whatever happened since its read     [fencedRefused, closedRefused]
module preparedReplayRebuild {
  pure val MAX_MOVES = 3
  pure val NONE = -1

  var mode: str
  var accepted: int      // moves the writer accepted (its application shows them)
  var saved: int         // moves in the journal
  var revision: int      // the journal's revision: every committed write bumps it, a fence included
  var fenced: bool       // this scope is retired
  var closed: bool       // the journal store is closed; the issuance store may still answer
  var phase: str         // "live", "saved" (retry, before its read), "read", "rebuilt", "refused"
  var page: int          // rows of the prepared page; NONE: none
  var pageRevision: int  // the revision the page was read at
  var earlier: int       // rows of the page the previous read prepared (startup read an empty journal)
  var rebuilt: int       // rows of the rebuilt plane; NONE: none
  var used: str          // what the last consumption did: "none", "prepared", "reread" or "refused"
  var badFence: bool     // recovery accepted a page although the scope was retired when it consumed it
  var badClose: bool     // likewise for a closed store

  action initWith(m: str): bool = all {
    mode' = m, accepted' = 0, saved' = 0, revision' = 0, fenced' = false, closed' = false, phase' = "live",
    page' = NONE, pageRevision' = 0, earlier' = 0, rebuilt' = NONE, used' = "none",
    badFence' = false, badClose' = false,
  }
  action init = initWith("fixed")
  action initUnsaved = initWith("unsaved")
  action initCarried = initWith("carriedPage")
  action initUnfenced = initWith("unfenced")
  action initUnguarded = initWith("unguarded")

  action keepReplay = all {
    page' = page, pageRevision' = pageRevision, earlier' = earlier, rebuilt' = rebuilt, used' = used,
    badFence' = badFence, badClose' = badClose,
  }

  // The live writer accepts a move, saved later in the background; a failed install does not stop it.
  action acceptMove = all {
    phase == "live", accepted < MAX_MOVES,
    accepted' = accepted + 1,
    mode' = mode, saved' = saved, revision' = revision, fenced' = fenced, closed' = closed, phase' = phase, keepReplay,
  }
  action backgroundSave = all {
    phase == "live", not(closed), saved < accepted,
    saved' = accepted, revision' = revision + 1,
    mode' = mode, accepted' = accepted, fenced' = fenced, closed' = closed, phase' = phase, keepReplay,
  }
  // The retry saves before it retires the plane; a failed save leaves the plane live (no step).
  action retry = all {
    phase == "live", not(closed),
    val saves = mode != "unsaved" and saved < accepted
    all {
      saved' = if (saves) accepted else saved,
      revision' = if (saves) revision + 1 else revision,
    },
    phase' = "saved",
    mode' = mode, accepted' = accepted, fenced' = fenced, closed' = closed, keepReplay,
  }
  // One synchronous read: closed and retirement checks, readiness and the first page.
  action prepare = all {
    phase == "saved",
    val refused = closed or (fenced and mode != "unfenced")
    all {
      phase' = if (refused) "refused" else "read",
      page' = if (refused) NONE else if (mode == "carriedPage") earlier else saved,
      earlier' = if (refused) earlier else saved,
    },
    pageRevision' = revision,
    mode' = mode, accepted' = accepted, saved' = saved, revision' = revision, fenced' = fenced, closed' = closed,
    rebuilt' = rebuilt, used' = "none", badFence' = badFence, badClose' = badClose,
  }
  // After any yield. A page that is not current is read again; that call refuses a fenced or closed journal,
  // and otherwise answers the rows of the snapshot it is asked for, whatever was appended since.
  action consume = all {
    phase == "read",
    val current = mode == "unguarded" or (not(closed) and pageRevision == revision)
    val ok = current or not(closed or fenced)
    all {
      phase' = if (ok) "rebuilt" else "refused",
      rebuilt' = if (ok) page else NONE,
      used' = if (current) "prepared" else if (ok) "reread" else "refused",
      badFence' = (badFence or (ok and fenced)),
      badClose' = (badClose or (ok and closed)),
    },
    page' = NONE,
    mode' = mode, accepted' = accepted, saved' = saved, revision' = revision, fenced' = fenced, closed' = closed,
    pageRevision' = pageRevision, earlier' = earlier,
  }
  // The rebuilt plane goes live again and its next install may fail too.
  action resume = all {
    phase == "rebuilt",
    phase' = "live", rebuilt' = NONE,
    mode' = mode, accepted' = accepted, saved' = saved, revision' = revision, fenced' = fenced, closed' = closed,
    page' = page, pageRevision' = pageRevision, earlier' = earlier, used' = used,
    badFence' = badFence, badClose' = badClose,
  }
  // A write that leaves this scope's rows as they are (another scope's row, for example).
  action otherWrite = all {
    not(closed), revision < 8, revision' = revision + 1,
    mode' = mode, accepted' = accepted, saved' = saved, fenced' = fenced, closed' = closed, phase' = phase, keepReplay,
  }
  action fence = all {
    not(fenced), not(closed), fenced' = true, revision' = revision + 1,
    mode' = mode, accepted' = accepted, saved' = saved, closed' = closed, phase' = phase, keepReplay,
  }
  action close = all {
    not(closed), closed' = true,
    mode' = mode, accepted' = accepted, saved' = saved, revision' = revision, fenced' = fenced, phase' = phase,
    keepReplay,
  }
  action stutter = all {
    mode' = mode, accepted' = accepted, saved' = saved, revision' = revision, fenced' = fenced, closed' = closed,
    phase' = phase, keepReplay,
  }

  action step = any {
    acceptMove, backgroundSave, retry, prepare, consume, resume, otherWrite, fence, close, stutter
  }

  val rebuildComplete = phase == "rebuilt" implies rebuilt == accepted
  val fencedRefused = not(badFence)
  val closedRefused = not(badClose)
  val safety = rebuildComplete and fencedRefused and closedRefused

  val rebuiltWithMovesWitness = phase == "rebuilt" and rebuilt >= 2
  val rereadWitness = phase == "rebuilt" and used == "reread"
  val fencedAfterReadWitness = used == "refused" and fenced and not(closed)
  val closedAfterReadWitness = used == "refused" and closed and not(fenced)

  run failedInstallTest = initWith("fixed").then(acceptMove).then(retry).then(prepare).then(consume)
    .expect(phase == "rebuilt" and rebuilt == 1 and safety)
  run secondRebuildTest = initWith("fixed").then(retry).then(prepare).then(consume).then(resume).then(acceptMove)
    .then(retry).then(prepare).then(consume).expect(phase == "rebuilt" and rebuilt == 1 and safety)
  run otherWriteAfterReadTest = initWith("fixed").then(acceptMove).then(retry).then(prepare).then(otherWrite)
    .then(consume).expect(phase == "rebuilt" and used == "reread" and rebuilt == 1 and safety)
  run fenceAfterReadTest = initWith("fixed").then(acceptMove).then(retry).then(prepare).then(fence).then(consume)
    .expect(used == "refused" and phase == "refused" and safety)
  run fenceBeforeReadTest = initWith("fixed").then(acceptMove).then(retry).then(fence).then(prepare)
    .expect(phase == "refused" and safety)
  run closeAfterReadTest = initWith("fixed").then(acceptMove).then(retry).then(prepare).then(close).then(consume)
    .expect(used == "refused" and phase == "refused" and safety)
  run unsavedTest = initWith("unsaved").then(acceptMove).then(retry).then(prepare).then(consume)
    .expect(not(rebuildComplete))
  run carriedPageTest = initWith("carriedPage").then(acceptMove).then(retry).then(prepare).then(consume)
    .expect(not(rebuildComplete))
  run unfencedTest = initWith("unfenced").then(retry).then(fence).then(prepare).then(consume)
    .expect(not(fencedRefused))
  run unguardedFenceTest = initWith("unguarded").then(retry).then(prepare).then(fence).then(consume)
    .expect(not(fencedRefused))
  run unguardedCloseTest = initWith("unguarded").then(retry).then(prepare).then(close).then(consume)
    .expect(not(closedRefused))
}
