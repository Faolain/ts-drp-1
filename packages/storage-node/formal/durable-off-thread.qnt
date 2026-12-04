// Durable stores off the JS thread (durability option E, owner approved 2026-12-04; design note
// .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md). node:sqlite runs every fsync
// on the thread that owns the connection, so the native stores move, whole, into one durable worker
// thread. The JS thread keeps a proxy that implements the same async store contracts and posts one
// message per store operation. This model checks the thread split, not the store logic.
//
// Modelled:
// - Durable state (survives every crash): one live-journal file (journal sequence -> move, next
//   sequence) and one issuance lineage slot (0 none, 10+b entered with bytes b, 20+b committed).
//   Every commit is synchronous=FULL (options A and C are excluded), so a commit is durable when it
//   returns; sign-commit-crash.qnt carries the NORMAL variants.
// - The JS thread posts store operations; the worker keeps one FIFO queue per store (journal,
//   issuance) and runs each operation as ONE native transaction in one atomic step. Operations of
//   different stores complete in any order. A completed operation's reply is staged, then posted
//   (two steps, so a crash can fall between the commit and the reply).
// - Journal: `append(m)` is the received move's commit, idempotent by digest (a re-append of a
//   present move writes nothing). `close` joins the queue in FIFO order and may fail natively.
// - Issuance, option B (reserve and entered merged into one FULL commit) under a held writer
//   session: `admit(b)` writes the entered intent (or resumes the durable one), commits it FULL and
//   keeps BEGIN IMMEDIATE held in the worker; the JS thread signs the bytes the reply names; then
//   `commit` writes the candidate on the held session and releases it. The held session spans two
//   messages, but its native lock never leaves the worker and its one write is one message.
// - A foreign writer (another process) commits journal rows whenever no worker transaction is open.
// - Crashes, at any step: a worker-thread death (queues, staged replies and the held session die;
//   SQLite discards the open transaction and releases its locks, measured in proto/rt.mjs; replies
//   already posted may still be queued for the JS thread) and a process crash (all memory gone).
//   After a worker death every outstanding operation has an unknown outcome; the JS thread drops
//   messages of a dead session, resolves unknown operations from durable state by their own identity
//   (re-append the same move, which is idempotent; re-admit, which resumes the entered intent), and a
//   close that died with its worker rejects.
//
// Properties:
//   ackedDurable      - the JS thread acknowledges a move only once its journal row is durable.
//   escapedBound      - every escaped signature has a durable entered or committed intent with its bytes.
//   noDoubleIssue     - never two different byte strings signed for the one sequence.
//   publishedDurable  - a local move is published only once its candidate is durably committed.
//   journalUnique     - no move holds two journal rows (no double apply).
//   noLostCloseFailure - a native close failure is never reported as a clean close (rule C1).
//   closeJoins        - a clean close is observed only after every earlier journal operation replied.
//
// Mutants, each violating the property in brackets:
//   ackBeforeDurable  - the proxy resolves an operation when it posts it [ackedDurable, escapedBound].
//   splitTxn          - the journal append is split across two worker messages: one reads the next
//                       sequence and ends its transaction, the next writes at that sequence [ackedDurable].
//   fifoMatch         - the proxy matches each reply to its oldest outstanding operation instead of by
//                       operation id, while stores complete out of order [escapedBound, ackedDurable].
//   swallowClose      - the proxy reports a failed native close as clean [noLostCloseFailure].
module durableOffThread {
  pure val MOVES = Set(1, 2)
  pure val BYTES = Set(1, 2)
  pure val JSEQ = 3          // journal sequences 0..JSEQ-1
  pure val FOREIGN = 9       // the foreign writer's move
  pure val MAX_OPS = 8       // operation ids 0..MAX_OPS-1
  pure val MAX_CRASHES = 2

  type Op = { id: int, k: str, m: int, q: int }
  type Rep = { id: int, k: str, s: int, m: int, q: int, ok: bool }
  type Durable = { journal: int -> int, nextJ: int, iss: int }
  type Worker = { qJ: List[Op], qI: List[Op], staged: List[Rep], lockI: int, closed: bool }
  type Js = { out: List[Op], unknown: Set[Op], issuing: bool, nextOp: int, closing: bool, closeResult: str }
  type Obs = { acked: Set[int], escaped: Set[int], published: Set[int], closeFailed: bool }

  var mode: str
  var d: Durable
  var w: Worker
  var ch: List[Rep]          // worker -> JS thread replies, in posting order (dead sessions' may remain)
  var js: Js
  var obs: Obs               // what the room or its peers have already seen; survives crashes
  var session: int
  var crashes: int

  pure val NO_LOCK = -1
  pure val freshWorker: Worker = { qJ: List(), qI: List(), staged: List(), lockI: NO_LOCK, closed: false }
  pure def freshJs(firstOp: int): Js =
    { out: List(), unknown: Set(), issuing: false, nextOp: firstOp, closing: false, closeResult: "" }

  pure def inJournal(dd: Durable, m: int): bool = 0.to(JSEQ - 1).exists(j => dd.journal.get(j) == m)
  pure def journalKind(k: str): bool = k == "append" or k == "read" or k == "write"
  pure def carries(ops: Set[Op], m: int): bool = ops.exists(o => journalKind(o.k) and o.m == m)
  pure def listToSet(l: List[Op]): Set[Op] = l.foldl(Set(), (s, o) => s.union(Set(o)))
  pure def indexOf(l: List[Op], id: int): int = l.indices().fold(-1, (acc, i) => if (l[i].id == id) i else acc)
  pure def removeAt(l: List[Op], i: int): List[Op] = l.slice(0, i).concat(l.slice(i + 1, l.length()))

  action initWith(m: str): bool = all {
    mode' = m,
    d' = { journal: Map(0 -> 0, 1 -> 0, 2 -> 0), nextJ: 0, iss: 0 },
    w' = freshWorker,
    ch' = List(),
    js' = freshJs(0),
    obs' = { acked: Set(), escaped: Set(), published: Set(), closeFailed: false },
    session' = 0,
    crashes' = 0,
  }
  action init = initWith("sound")
  action initAckBeforeDurable = initWith("ackBeforeDurable")
  action initSplitTxn = initWith("splitTxn")
  action initFifoMatch = initWith("fifoMatch")
  action initSwallowClose = initWith("swallowClose")

  // ---- JS thread -------------------------------------------------------------------------------

  // A received move: post its journal append (the split mutant posts the first half).
  action jsAppend(m: int): bool = all {
    not(js.closing), js.nextOp < MAX_OPS, not(obs.acked.contains(m)),
    not(carries(listToSet(js.out), m)), not(carries(js.unknown, m)),
    val op = { id: js.nextOp, k: if (mode == "splitTxn") "read" else "append", m: m, q: 0 }
    all {
      w' = w.with("qJ", w.qJ.append(op)),
      js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1),
      obs' = (if (mode == "ackBeforeDurable") obs.with("acked", obs.acked.union(Set(m))) else obs),
    },
    mode' = mode, d' = d, ch' = ch, session' = session, crashes' = crashes,
  }

  // A local move: post the issuance admission for bytes b (the optimistic proxy signs at once).
  action jsAdmit(b: int): bool = all {
    not(js.issuing), js.nextOp < MAX_OPS, js.unknown.forall(o => journalKind(o.k)),
    val op = { id: js.nextOp, k: "admit", m: b, q: 0 }
    all {
      w' = w.with("qI", w.qI.append(op)),
      js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1).with("issuing", true),
      obs' = (if (mode == "ackBeforeDurable") obs.with("escaped", obs.escaped.union(Set(b))) else obs),
    },
    mode' = mode, d' = d, ch' = ch, session' = session, crashes' = crashes,
  }

  // Store close: joins the journal queue.
  action jsClose: bool = all {
    not(js.closing), js.nextOp < MAX_OPS,
    val op = { id: js.nextOp, k: "close", m: 0, q: 0 }
    all {
      w' = w.with("qJ", w.qJ.append(op)),
      js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1).with("closing", true),
    },
    mode' = mode, d' = d, ch' = ch, obs' = obs, session' = session, crashes' = crashes,
  }

  // The room resolves every unknown outcome from durable state by the operation's own identity:
  // the move is re-appended (idempotent) and the issue re-admitted (resumed), both by the actions above.
  action jsResolveUnknown: bool = all {
    js.unknown != Set(),
    js' = js.with("unknown", Set()),
    mode' = mode, d' = d, w' = w, ch' = ch, obs' = obs, session' = session, crashes' = crashes,
  }

  // The proxy's effect of reply `rep` delivered to operation `op` (`rest`: the outstanding list without it).
  action deliver(rep: Rep, op: Op, rest: List[Op]): bool = all {
    ch' = ch.tail(),
    mode' = mode, d' = d, session' = session, crashes' = crashes,
    if (op.k == "append" or op.k == "write") all {
      w' = w,
      js' = js.with("out", rest),
      obs' = (if (rep.ok) obs.with("acked", obs.acked.union(Set(op.m))) else obs),
    } else if (op.k == "read") all {
      val follow = { id: js.nextOp, k: "write", m: op.m, q: rep.q }
      all {
        (if (rep.ok) w' = w.with("qJ", w.qJ.append(follow)) else w' = w),
        js' = (if (rep.ok) js.with("out", rest.append(follow)).with("nextOp", js.nextOp + 1) else js.with("out", rest)),
      },
      obs' = obs,
    } else if (op.k == "admit") all {
      // The JS thread signs the bytes the admission names: they are durable as an entered intent.
      val bytes = if (rep.k == "admitted") rep.m else op.m
      val follow = { id: js.nextOp, k: "commit", m: bytes, q: op.id }
      all {
        (if (rep.ok) w' = w.with("qI", w.qI.append(follow)) else w' = w),
        js' = (if (rep.ok) js.with("out", rest.append(follow)).with("nextOp", js.nextOp + 1)
               else js.with("out", rest).with("issuing", false)),
        obs' = (if (rep.ok) obs.with("escaped", obs.escaped.union(Set(bytes))) else obs),
      }
    } else if (op.k == "commit") all {
      w' = w,
      js' = js.with("out", rest).with("issuing", false),
      obs' = (if (rep.ok) obs.with("published", obs.published.union(Set(op.m))) else obs),
    } else all {
      // close
      w' = w,
      js' = js.with("out", rest).with("closeResult", if (rep.ok or mode == "swallowClose") "ok" else "failed"),
      obs' = obs,
    },
  }

  action dropReply: bool = all {
    ch' = ch.tail(),
    mode' = mode, d' = d, w' = w, js' = js, obs' = obs, session' = session, crashes' = crashes,
  }

  // The proxy handles the oldest posted reply: a dead session's is dropped; otherwise it completes the
  // operation with the reply's id (the mutant: the oldest outstanding operation).
  action jsHandle: bool = all {
    ch.length() > 0,
    val rep = ch.head()
    val idx = if (mode == "fifoMatch") (if (js.out.length() > 0) 0 else -1) else indexOf(js.out, rep.id)
    if (rep.s != session or idx < 0) dropReply
    else deliver(rep, js.out[idx], removeAt(js.out, idx)),
  }

  // ---- durable worker ----------------------------------------------------------------------------

  // One journal operation: ONE native transaction, committed FULL, in one atomic step.
  pure def journalEffect(dd: Durable, op: Op, closed: bool): (Durable, bool, int) =
    if (closed) (dd, false, 0)
    else if (op.k == "append")
      (if (inJournal(dd, op.m)) (dd, true, 0)
       else if (dd.nextJ < JSEQ) (dd.with("journal", dd.journal.set(dd.nextJ, op.m)).with("nextJ", dd.nextJ + 1), true, 0)
       else (dd, false, 0))
    else if (op.k == "read") (dd, dd.nextJ < JSEQ, dd.nextJ)
    else if (op.k == "write")
      (if (op.q < JSEQ)
         (dd.with("journal", dd.journal.set(op.q, op.m)).with("nextJ", if (dd.nextJ > op.q) dd.nextJ else op.q + 1), true, 0)
       else (dd, false, 0))
    else (dd, true, 0) // close: no row change

  action wRunJWith(closeFails: bool): bool = all {
    w.qJ.length() > 0,
    val op = w.qJ.head()
    val r = journalEffect(d, op, w.closed)
    val isClose = op.k == "close"
    val ok = if (isClose) not(w.closed) and not(closeFails) else r._2
    all {
      d' = r._1,
      w' = w.with("qJ", w.qJ.tail())
            .with("staged", w.staged.append({ id: op.id, k: "done", s: session, m: op.m, q: r._3, ok: ok }))
            .with("closed", w.closed or isClose),
      obs' = (if (isClose and not(w.closed) and closeFails) obs.with("closeFailed", true) else obs),
    },
    mode' = mode, ch' = ch, js' = js, session' = session, crashes' = crashes,
  }
  action wRunJ = { nondet closeFails = Set(false, true).oneOf() wRunJWith(closeFails) }

  pure def stageI(wk: Worker, op: Op, s: int, ok: bool, k: str, m: int): List[Rep] =
    wk.staged.append({ id: op.id, k: k, s: s, m: m, q: 0, ok: ok })

  // One issuance operation. `admit` commits the entered intent FULL (option B) or resumes the durable one,
  // and keeps the writer session held; `commit` writes the candidate on that held session only.
  action wRunI: bool = all {
    w.qI.length() > 0,
    val op = w.qI.head()
    if (op.k == "admit") all {
      w.lockI == NO_LOCK,
      if (d.iss >= 20) all {
        d' = d, w' = w.with("qI", w.qI.tail()).with("staged", stageI(w, op, session, false, "refused", 0)),
      } else if (d.iss >= 10) all {
        d' = d, w' = w.with("qI", w.qI.tail()).with("staged", stageI(w, op, session, true, "admitted", d.iss - 10)).with("lockI", op.id),
      } else all {
        d' = d.with("iss", 10 + op.m),
        w' = w.with("qI", w.qI.tail()).with("staged", stageI(w, op, session, true, "admitted", op.m)).with("lockI", op.id),
      },
    } else all {
      // commit
      if (w.lockI == op.q and d.iss == 10 + op.m) all {
        d' = d.with("iss", 20 + op.m),
        w' = w.with("qI", w.qI.tail()).with("staged", stageI(w, op, session, true, "committed", op.m)).with("lockI", NO_LOCK),
      } else all {
        d' = d,
        w' = w.with("qI", w.qI.tail()).with("staged", stageI(w, op, session, false, "refused", 0))
              .with("lockI", if (w.lockI == op.q) NO_LOCK else w.lockI),
      },
    },
    mode' = mode, ch' = ch, js' = js, obs' = obs, session' = session, crashes' = crashes,
  }

  action wPost: bool = all {
    w.staged.length() > 0,
    ch' = ch.append(w.staged.head()),
    w' = w.with("staged", w.staged.tail()),
    mode' = mode, d' = d, js' = js, obs' = obs, session' = session, crashes' = crashes,
  }

  // Another process commits a journal row; native exclusion: worker operations are atomic steps.
  action foreignAppend: bool = all {
    not(inJournal(d, FOREIGN)), d.nextJ < JSEQ,
    d' = d.with("journal", d.journal.set(d.nextJ, FOREIGN)).with("nextJ", d.nextJ + 1),
    mode' = mode, w' = w, ch' = ch, js' = js, obs' = obs, session' = session, crashes' = crashes,
  }

  // ---- crashes -----------------------------------------------------------------------------------

  // The worker thread dies: its queues, staged replies and held session die; the open transaction is
  // discarded and its locks released. Outstanding operations become unknown; a pending close rejects.
  action workerCrash: bool = all {
    crashes < MAX_CRASHES,
    w' = freshWorker,
    js' = js.with("out", List()).with("unknown", js.unknown.union(listToSet(js.out))).with("issuing", false)
           .with("closeResult", if (js.out.indices().exists(i => js.out[i].k == "close")) "failed" else js.closeResult),
    session' = session + 1, crashes' = crashes + 1,
    mode' = mode, d' = d, ch' = ch, obs' = obs,
  }

  // The process dies: all memory is lost; durable state (FULL commits) survives.
  action processCrash: bool = all {
    crashes < MAX_CRASHES,
    w' = freshWorker, ch' = List(), js' = freshJs(js.nextOp),
    obs' = obs.with("closeFailed", false),
    session' = session + 1, crashes' = crashes + 1,
    mode' = mode, d' = d,
  }

  action step = any {
    nondet m = MOVES.oneOf() jsAppend(m),
    nondet b = BYTES.oneOf() jsAdmit(b),
    jsClose, jsResolveUnknown, jsHandle,
    wRunJ, wRunI, wPost, foreignAppend,
    workerCrash, processCrash,
  }

  // ---- properties --------------------------------------------------------------------------------

  val ackedDurable = obs.acked.forall(m => inJournal(d, m))
  val escapedBound = obs.escaped.forall(b => d.iss == 10 + b or d.iss == 20 + b)
  val noDoubleIssue = obs.escaped.forall(a => obs.escaped.forall(b => a == b))
  val publishedDurable = obs.published.forall(b => d.iss == 20 + b)
  val journalUnique = MOVES.forall(m => 0.to(JSEQ - 1).forall(i => 0.to(JSEQ - 1).forall(j =>
    i == j or d.journal.get(i) != m or d.journal.get(j) != m)))
  val noLostCloseFailure = not(js.closeResult == "ok" and obs.closeFailed)
  val closeJoins = js.closeResult == "ok" implies js.out.indices().forall(i => not(journalKind(js.out[i].k)))
  val safety = and {
    ackedDurable, escapedBound, noDoubleIssue, publishedDurable, journalUnique, noLostCloseFailure, closeJoins,
  }

  // Witnesses (reachability of the interesting outcomes under the sound proxy).
  val publishedWitness = obs.published != Set()
  val ackedBothWitness = obs.acked == MOVES
  val resumedAfterCrashWitness = crashes > 0 and obs.published != Set()
  val closeFailureSurfacedWitness = js.closeResult == "failed"

  // ---- runs ----------------------------------------------------------------------------------------

  // A received move: one message, acked after its durable commit.
  run appendAckedAfterCommitTest = init.then(jsAppend(1)).then(wRunJWith(false)).then(wPost).then(jsHandle)
    .expect(obs.acked == Set(1) and inJournal(d, 1) and safety)
  // A local move under option B: admit (entered FULL, session held), sign, commit on the held session.
  run issueHeldSessionTest = init.then(jsAdmit(1)).then(wRunI).then(wPost).then(jsHandle).then(wRunI).then(wPost)
    .then(jsHandle).expect(obs.published == Set(1) and obs.escaped == Set(1) and d.iss == 21 and w.lockI == NO_LOCK and safety)
  // The held session excludes nothing it should not: a received move commits while the issue is held.
  run appendDuringHeldIssueTest = init.then(jsAdmit(1)).then(wRunI).then(jsAppend(2)).then(wRunJWith(false))
    .then(wPost).then(wPost).then(jsHandle).then(jsHandle).expect(obs.acked == Set(2) and obs.escaped == Set(1) and safety)
  // The worker dies after the entered commit, before its reply: the retry with other bytes resumes the
  // durable intent, so the one signature is over the durable bytes.
  run workerDeathResumesEnteredTest = init.then(jsAdmit(1)).then(wRunI).then(workerCrash).then(jsResolveUnknown)
    .then(jsAdmit(2)).then(wRunI).then(wPost).then(jsHandle).then(wRunI).then(wPost).then(jsHandle)
    .expect(obs.published == Set(1) and obs.escaped == Set(1) and safety)
  // A reply the dead worker had posted is dropped; the move's retry is idempotent.
  run staleReplyDroppedRetryIdempotentTest = init.then(jsAppend(1)).then(wRunJWith(false)).then(wPost).then(workerCrash)
    .then(jsHandle).then(jsResolveUnknown).then(jsAppend(1)).then(wRunJWith(false)).then(wPost).then(jsHandle)
    .expect(obs.acked == Set(1) and journalUnique and safety)
  // Close joins the queue and surfaces a native close failure (rule C1).
  run closeFailureSurfacesTest = init.then(jsAppend(1)).then(jsClose).then(wRunJWith(false)).then(wRunJWith(true))
    .then(wPost).then(wPost).then(jsHandle).then(jsHandle).expect(js.closeResult == "failed" and obs.acked == Set(1) and safety)
  run closeDiesWithWorkerRejectsTest = init.then(jsClose).then(workerCrash).expect(js.closeResult == "failed" and safety)
  // Mutants.
  run ackBeforeDurableLosesAckTest = initAckBeforeDurable.then(jsAppend(1)).then(processCrash).expect(not(ackedDurable))
  run ackBeforeDurableUnboundSignatureTest = initAckBeforeDurable.then(jsAdmit(1)).then(workerCrash)
    .expect(not(escapedBound))
  run splitTxnLosesAckedMoveTest = initSplitTxn.then(jsAppend(1)).then(jsAppend(2)).then(wRunJWith(false))
    .then(wRunJWith(false)).then(wPost).then(wPost).then(jsHandle).then(jsHandle).then(wRunJWith(false)).then(wPost)
    .then(jsHandle).then(wRunJWith(false)).expect(obs.acked == Set(1) and not(ackedDurable))
  run fifoMatchSignsUnboundTest = initFifoMatch.then(jsAdmit(1)).then(jsAppend(1)).then(wRunJWith(false)).then(wPost)
    .then(jsHandle).expect(not(escapedBound))
  run swallowCloseLosesFailureTest = initSwallowClose.then(jsClose).then(wRunJWith(true)).then(wPost).then(jsHandle)
    .expect(not(noLostCloseFailure))
}
