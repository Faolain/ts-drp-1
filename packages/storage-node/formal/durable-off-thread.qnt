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
//   reservedExcludes  - (S1, row 200) a read reservation is a worker capability: its native writer lock
//                       lives on the worker's connection, and a successful check() proves no foreign
//                       writer committed since acquire. The JS thread holds only a session-scoped id; a
//                       dead session's capability is poisoned locally and never answers.
//
// Mutants, each violating the property in brackets:
//   ackBeforeDurable  - the proxy resolves an operation when it posts it [ackedDurable, escapedBound].
//   splitTxn          - the journal append is split across two worker messages: one reads the next
//                       sequence and ends its transaction, the next writes at that sequence [ackedDurable].
//   fifoMatch         - the proxy matches each reply to its oldest outstanding operation instead of by
//                       operation id, while stores complete out of order [escapedBound, ackedDurable].
//   swallowClose      - the proxy reports a failed native close as clean [noLostCloseFailure].
//   checkCached       - the proxy answers a reservation's check() locally (it holds a capability id)
//                       instead of posting the native check, so after a worker death released the lock a
//                       foreign write lands under a "held" reservation [reservedExcludes].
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
  type Worker = { qJ: List[Op], qI: List[Op], staged: List[Rep], lockI: int, closed: bool, resv: bool }
  type Js = { out: List[Op], unknown: Set[Op], issuing: bool, nextOp: int, closing: bool, closeResult: str,
              resvS: int, resvForeign: bool, closeId: int }
  type Obs = { acked: Set[int], escaped: Set[int], published: Set[int], closeFailed: bool, torn: bool, checked: bool }

  var mode: str
  var d: Durable
  var w: Worker
  var ch: List[Rep]          // worker -> JS thread replies, in posting order (dead sessions' may remain)
  var js: Js
  var obs: Obs               // what the room or its peers have already seen; survives crashes
  var session: int
  var crashes: int

  pure val NO_LOCK = -1
  pure val freshWorker: Worker = { qJ: List(), qI: List(), staged: List(), lockI: NO_LOCK, closed: false, resv: false }
  pure def freshJs(firstOp: int): Js =
    { out: List(), unknown: Set(), issuing: false, nextOp: firstOp, closing: false, closeResult: "", resvS: -1, resvForeign: false, closeId: -1 }

  pure def inJournal(dd: Durable, m: int): bool = 0.to(JSEQ - 1).exists(j => dd.journal.get(j) == m)
  pure def journalKind(k: str): bool = k == "append" or k == "read" or k == "write"
  pure def reservationKind(k: str): bool = k == "acquire" or k == "check" or k == "release"
  pure def storeKind(k: str): bool = journalKind(k) or reservationKind(k)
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
    obs' = { acked: Set(), escaped: Set(), published: Set(), closeFailed: false, torn: false, checked: false },
    session' = 0,
    crashes' = 0,
  }
  action init = initWith("sound")
  action initAckBeforeDurable = initWith("ackBeforeDurable")
  action initSplitTxn = initWith("splitTxn")
  action initFifoMatch = initWith("fifoMatch")
  action initSwallowClose = initWith("swallowClose")
  action initCheckCached = initWith("checkCached")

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
      js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1).with("closing", true).with("closeId", js.nextOp),
    },
    mode' = mode, d' = d, ch' = ch, obs' = obs, session' = session, crashes' = crashes,
  }

  // ---- read reservation (S1): a worker capability; the JS thread holds a session-scoped id ----
  pure def outstanding(l: List[Op], k: str): bool = l.indices().exists(i => l[i].k == k)
  action jsAcquire: bool = all {
    not(js.closing), js.nextOp < MAX_OPS, js.resvS == -1, not(outstanding(js.out, "acquire")),
    val op = { id: js.nextOp, k: "acquire", m: 0, q: 0 }
    all {
      w' = w.with("qJ", w.qJ.append(op)),
      js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1),
    },
    mode' = mode, d' = d, ch' = ch, obs' = obs, session' = session, crashes' = crashes,
  }
  // check(): a message running today's native check on the worker connection. A dead session's
  // capability is poisoned: it never answers ok and the room drops it. (Mutant: answered locally.)
  action jsCheck: bool = all {
    js.resvS != -1, js.nextOp < MAX_OPS, not(outstanding(js.out, "check")), not(outstanding(js.out, "release")),
    if (mode == "checkCached") all {
      // The room's reads under its "held" reservation see the actual durable state.
      obs' = obs.with("checked", true).with("torn", obs.torn or (inJournal(d, FOREIGN) != js.resvForeign)),
      w' = w, js' = js,
    } else if (js.resvS != session) all {
      js' = js.with("resvS", -1), w' = w, obs' = obs,
    } else all {
      val op = { id: js.nextOp, k: "check", m: 0, q: 0 }
      all {
        w' = w.with("qJ", w.qJ.append(op)),
        js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1),
        obs' = obs,
      }
    },
    mode' = mode, d' = d, ch' = ch, session' = session, crashes' = crashes,
  }
  action jsRelease: bool = all {
    js.resvS != -1, js.nextOp < MAX_OPS, not(outstanding(js.out, "release")),
    if (js.resvS != session) all {
      js' = js.with("resvS", -1), w' = w,
    } else all {
      val op = { id: js.nextOp, k: "release", m: 0, q: 0 }
      all {
        w' = w.with("qJ", w.qJ.append(op)),
        js' = js.with("out", js.out.append(op)).with("nextOp", js.nextOp + 1),
      }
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
    } else if (op.k == "acquire") all {
      w' = w,
      js' = (if (rep.ok) js.with("out", rest).with("resvS", rep.s).with("resvForeign", rep.q == 1) else js.with("out", rest)),
      obs' = obs,
    } else if (op.k == "check") all {
      w' = w,
      js' = js.with("out", rest),
      obs' = (if (rep.ok) obs.with("checked", true).with("torn", obs.torn or ((rep.q == 1) != js.resvForeign)) else obs),
    } else if (op.k == "release") all {
      w' = w,
      js' = js.with("out", rest).with("resvS", -1),
      obs' = obs,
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
    else (dd, true, 0) // close and reservation operations: no row change

  action wRunJWith(closeFails: bool): bool = all {
    w.qJ.length() > 0,
    val op = w.qJ.head()
    val r = journalEffect(d, op, w.closed)
    val isClose = op.k == "close"
    val foreignNow = if (inJournal(d, FOREIGN)) 1 else 0
    // acquire takes the native writer (BEGIN IMMEDIATE on the worker connection); check runs the native
    // check (ok only while this worker holds it); release (and close, which joins it) gives it back.
    val ok = if (isClose) not(w.closed) and not(closeFails)
             else if (op.k == "acquire") not(w.closed) and not(w.resv)
             else if (op.k == "check") not(w.closed) and w.resv
             else if (op.k == "release") true
             else r._2
    val resv = if (op.k == "acquire") (w.resv or ok) else if (op.k == "release" or isClose) false else w.resv
    all {
      d' = r._1,
      w' = w.with("qJ", w.qJ.tail())
            .with("staged", w.staged.append({ id: op.id, k: "done", s: session, m: op.m,
                                              q: if (reservationKind(op.k)) foreignNow else r._3, ok: ok }))
            .with("closed", w.closed or isClose).with("resv", resv),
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
    not(inJournal(d, FOREIGN)), d.nextJ < JSEQ, not(w.resv),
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
    jsClose, jsResolveUnknown, jsHandle, jsAcquire, jsCheck, jsRelease,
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
  // Operations posted after the close (a lease released after its store closed) are not joined by it.
  val closeJoins = js.closeResult == "ok" implies js.out.indices().forall(i => not(storeKind(js.out[i].k) and js.out[i].id < js.closeId))
  val reservedExcludes = not(obs.torn)
  val safety = and {
    ackedDurable, escapedBound, noDoubleIssue, publishedDurable, journalUnique, noLostCloseFailure, closeJoins,
    reservedExcludes,
  }

  // Witnesses (reachability of the interesting outcomes under the sound proxy).
  val publishedWitness = obs.published != Set()
  val ackedBothWitness = obs.acked == MOVES
  val resumedAfterCrashWitness = crashes > 0 and obs.published != Set()
  val closeFailureSurfacedWitness = js.closeResult == "failed"
  val checkedWitness = obs.checked and crashes > 0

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
  // S1: a reservation held in the worker excludes the foreign writer; its check proves it.
  run reservationCheckedTest = init.then(jsAcquire).then(wRunJWith(false)).then(wPost).then(jsHandle).then(jsCheck)
    .then(wRunJWith(false)).then(wPost).then(jsHandle)
    .expect(obs.checked and js.resvS == 0 and w.resv and safety)
  // The worker dies holding it: teardown releases the lock, the foreign writer lands, and the dead
  // session's capability is poisoned (never checked ok); a fresh acquire holds the new state.
  run deadReservationPoisonedTest = init.then(jsAcquire).then(wRunJWith(false)).then(wPost).then(jsHandle)
    .then(workerCrash).then(foreignAppend).then(jsCheck).then(jsAcquire).then(wRunJWith(false)).then(wPost).then(jsHandle)
    .then(jsCheck).then(wRunJWith(false)).then(wPost).then(jsHandle)
    .expect(obs.checked and js.resvS == 1 and js.resvForeign and safety)
  run checkCachedTornTest = initCheckCached.then(jsAcquire).then(wRunJWith(false)).then(wPost).then(jsHandle)
    .then(workerCrash).then(foreignAppend).then(jsCheck).expect(not(reservedExcludes))
  run swallowCloseLosesFailureTest = initSwallowClose.then(jsClose).then(wRunJWith(true)).then(wPost).then(jsHandle)
    .expect(not(noLostCloseFailure))
}

// Interleaving (S1 follow-up, coordinator 2026-12-04). On the JS thread every native store call
// settled before control left the caller's job: a room flow's whole read reservation (acquire, its
// checks and reads, release) and every journal write ran without another macrotask in between, so
// room flows never met each other's holds. Through the worker each journal await is a message
// round trip, a real task boundary: other room work (another reservation flow, maintenance, ingress
// appends) and a foreign process run between any two of a flow's journal awaits. This module models
// exactly that: one step per message hop, with every other actor enabled between them.
//
// Modelled: reservation flows (a replay turn, maintenance capture) each acquire, check and release
// the journal's read reservation; ingress posts journal appends; a foreign process commits when no
// native writer holds the file. The worker handles messages in arrival order. The reservation is
// BEGIN IMMEDIATE on the journal's private connection; a journal write is a synchronous BEGIN
// IMMEDIATE ... COMMIT on the store connection, so a write that meets a reservation held on the
// same (worker) thread runs SQLite's busy handler, which sleeps the thread that alone could release
// it, and fails SQLITE_BUSY after busy_timeout (the native-writer-gate's reason to exist).
//
// Modes:
//   inline      - the base: each flow's hold and each append is one atomic step (no yield inside).
//   busy        - the worker as first built (f75c92095..37c139e7d): a second acquisition is refused
//                 NATIVE_READ_RESERVATION_BUSY by the owner's single slot, and a write runs at once.
//   timedWait   - af8f6dcb9: acquisitions wait FIFO for the previous hold, each for at most the busy
//                 budget (an untimed model: the bound may expire at any point of a hold), then try
//                 the owner, which refuses while the hold is open; writes still run at once.
//   fifo        - the fix: ONE in-worker FIFO of journal writers (reservation acquisitions and write
//                 operations); none starts while an earlier one holds the file in this thread, and the
//                 next is granted only after the holder's native ROLLBACK. No timer, no refusal.
//   grantEarly  - control: the FIFO grants the next acquisition when the release message arrives,
//                 before the native ROLLBACK ran (a JS lock standing in for the native one).
//
// Properties:
//   singleHolder      - G12: at most one native writer reservation on the file at a time.
//   exclusionHolds    - G12: no commit (own or foreign) lands while a reservation is held, so a
//                       held flow's checks and reads see one state.
//   noRoomBusy        - no room flow is refused NATIVE_READ_RESERVATION_BUSY and no journal write
//                       fails SQLITE_BUSY against this thread's own reservation (the base never did).
//   workerNeverSleeps - the durable thread never runs a native write into its own held reservation.
//   fifoOrder         - writers are granted in arrival order (no starvation of ingress appends).
// Assumption (the base's own): no holder awaits a later journal writer before it releases. A nested
// acquisition on the base was refused at once by the owner's single slot, so no shipped path does it.
// Encoding (for Apalache; the semantics are those of 970a51148's list/set version): every set over writer ids is a
// fixed-domain int -> bool map (hold, releasing, journal); the worker's inbox and its parked queue are consecutive
// sequence numbers (msgT: the id's one outstanding message, numbered by n.sent; parkT: its place in the parked
// queue, numbered by n.parkIn, 0 = not parked), so the head is the id numbered one past what was taken (n.taken,
// n.parkOut) and no list or minimum is kept. Each id has at most one outstanding message (a room flow awaits each
// reply before its next journal call), so one number per id is exact. The granted/arrived lists are replaced by
// arrival and grant numbers (arrT by n.arr, grantT by n.grant) and one carried flag (obs.overtook: the k-th grant
// is not the k-th arrival), which is exactly "granted is a prefix of arrived". singleHolder and noSelfWait are straight-line expressions over the four acquirers; nothing folds and
// no invariant quantifies.
// Status encoding (durability E, item 4 of the coordinator ruling 2026-12-05): each id's JS-side phase and its posted,
// not yet handled reply are ONE small integer status `st` (named constants below; no strings, no arithmetic on them),
// and the id's outstanding message is implied: its kind is its status's wait phase (acq, chk, rel, app) and it is
// outstanding exactly when its send number is the inbox head (msgT = n.taken + 1; numbers are consecutive and every
// earlier message was taken). The transition relation is the string version's, state for state.
module durableOffThreadInterleave {
  pure val FLOWS = Set(1, 2)       // reservation flows
  pure val APPENDS = Set(11, 12)   // ingress appends (writer ids)
  pure val NESTED = Set(21, 22)    // a flow's nested acquisition of the same journal while it holds (flow n - 20)
  pure val ACQS = Set(1, 2, 21, 22)

  // Per-id status: phase, and for a wait phase the reply posted for it and not yet handled.
  pure val IDLE = 0
  pure val ACQ_WAIT = 1
  pure val ACQ_OK = 2
  pure val ACQ_BUSY = 3
  pure val CHK_WAIT = 4
  pure val CHK_OK = 5
  pure val CHK_LOST = 6
  pure val REL_WAIT = 7
  pure val REL_OK = 8
  pure val APP_WAIT = 9
  pure val APP_OK = 10
  pure val APP_BUSY = 11
  pure val DONE = 12
  // The phase acqWait (any reply), the phase chkWait (any reply), a posted reply.
  pure def inAcq(s: int): bool = s == ACQ_WAIT or s == ACQ_OK or s == ACQ_BUSY
  pure def inChk(s: int): bool = s == CHK_WAIT or s == CHK_OK or s == CHK_LOST
  pure def replied(s: int): bool =
    s == ACQ_OK or s == ACQ_BUSY or s == CHK_OK or s == CHK_LOST or s == REL_OK or s == APP_OK or s == APP_BUSY

  type Obs = { busy: bool, appendBusy: bool, slept: bool, torn: bool, lost: bool, nestedBusy: bool, nestedLate: bool,
               borrowed: bool, overtook: bool }

  var mode: str
  var hold: int -> bool          // the worker's native reservation holders (ACQS)
  var releasing: int -> bool     // release message taken, native ROLLBACK not yet run (ACQS)
  var msgT: int -> int           // the send number (n.sent) of the id's last message; 0 = never sent
  var parkT: int -> int          // parked behind a holder: its place in the parked queue (n.parkIn; 0 = not parked)
  var arrT: int -> int           // the id's arrival number at the worker (n.arr; 0 = not arrived)
  var grantT: int -> int         // its grant number (n.grant; 0 = not granted)
  var n: { sent: int, taken: int, arr: int, parkIn: int, parkOut: int, grant: int }  // sequence counters
  var journal: int -> bool       // committed appends (APPENDS)
  var foreignDone: bool          // another process committed
  var st: int -> int             // per writer id: phase and unhandled reply (the constants above)
  var foreignSince: int -> bool  // a commit landed since this flow's grant
  var obs: Obs

  pure val IDS = Set(1, 2, 11, 12, 21, 22)
  pure def isFlow(i: int): bool = FLOWS.contains(i)
  pure def isAcq(i: int): bool = ACQS.contains(i)
  pure def parentOf(x: int): int = x - 20
  pure val NOOBS: Obs = { busy: false, appendBusy: false, slept: false, torn: false, lost: false, nestedBusy: false,
                          nestedLate: false, borrowed: false, overtook: false }
  pure def b2i(b: bool): int = if (b) 1 else 0

  action initWith(m: str): bool = all {
    mode' = m,
    hold' = ACQS.mapBy(_ => false), releasing' = ACQS.mapBy(_ => false),
    msgT' = IDS.mapBy(_ => 0), parkT' = IDS.mapBy(_ => 0),
    arrT' = IDS.mapBy(_ => 0), grantT' = IDS.mapBy(_ => 0),
    n' = { sent: 0, taken: 0, arr: 0, parkIn: 0, parkOut: 0, grant: 0 },
    journal' = APPENDS.mapBy(_ => false), foreignDone' = false,
    st' = IDS.mapBy(_ => IDLE),
    foreignSince' = FLOWS.mapBy(_ => false),
    obs' = NOOBS,
  }
  action init = initWith("fifoOwned")
  action initFifo = initWith("fifo")
  action initFifoBorrow = initWith("fifoBorrow")
  action initFifoBorrowMissed = initWith("fifoBorrowMissed")
  action initInline = initWith("inline")
  action initBusy = initWith("busy")
  action initTimedWait = initWith("timedWait")
  action initGrantEarly = initWith("grantEarly")

  pure def strictFifo(m: str): bool = m == "fifo" or m == "fifoOwned" or m == "fifoBorrow" or m == "fifoBorrowMissed"
  pure def queued(m: str): bool = m == "timedWait" or m == "grantEarly" or strictFifo(m)
  pure def gatedWrites(m: str): bool = m == "grantEarly" or strictFifo(m)
  // fifoBorrow: the hold is an explicit handle the holder passes down; a nested need borrows it and never
  // acquires again (no message, no worker knowledge of flows). fifoBorrowMissed: one path still re-acquires.
  pure def borrows(m: str, x: int): bool = m == "fifoBorrow" or (m == "fifoBorrowMissed" and x == 21)

  val anyHolder = hold.get(1) or hold.get(2) or hold.get(21) or hold.get(22)
  val anyParked = parkT.get(1) > 0 or parkT.get(2) > 0 or parkT.get(11) > 0 or parkT.get(12) > 0 or parkT.get(21) > 0 or
    parkT.get(22) > 0
  // Granting i now breaks arrival order: it is not the next arrival in grant order (an earlier arrival is parked,
  // or was refused/expired after arriving).
  def outOfOrder(i: int): bool = arrT.get(i) != n.grant + 1

  // Unchanged-variable groups.
  action keepWorker: bool = all {
    hold' = hold, releasing' = releasing, parkT' = parkT, arrT' = arrT, grantT' = grantT, journal' = journal,
    foreignDone' = foreignDone,
  }

  // ---- base: the whole hold, or the whole append, is one job --------------------------------------
  // A nested acquisition inside the hold meets the owner's single slot: refused at once (the base's form).
  action inlineHold(f: int, nested: bool): bool = all {
    mode == "inline", st.get(f) == IDLE, not(anyHolder),
    st' = (if (nested) st.set(f, DONE).set(f + 20, DONE) else st.set(f, DONE)),
    arrT' = arrT.set(f, n.arr + 1), grantT' = grantT.set(f, n.grant + 1), n' = n.with("arr", n.arr + 1).with("grant", n.grant + 1),
    hold' = hold, releasing' = releasing, parkT' = parkT, journal' = journal, foreignDone' = foreignDone,
    msgT' = msgT,
    foreignSince' = foreignSince, obs' = (if (nested) obs.with("nestedBusy", true) else obs), mode' = mode,
  }
  action inlineAppend(a: int): bool = all {
    mode == "inline", st.get(a) == IDLE, not(anyHolder),
    st' = st.set(a, DONE),
    journal' = journal.set(a, true),
    arrT' = arrT.set(a, n.arr + 1), grantT' = grantT.set(a, n.grant + 1), n' = n.with("arr", n.arr + 1).with("grant", n.grant + 1),
    hold' = hold, releasing' = releasing, parkT' = parkT, foreignDone' = foreignDone, msgT' = msgT,
    foreignSince' = FLOWS.mapBy(f => foreignSince.get(f) or hold.get(f)),
    obs' = obs, mode' = mode,
  }

  // ---- JS thread: every journal await is a hop ----------------------------------------------------
  // Posts i's next message; its kind is the wait status it enters.
  action post(i: int, wait: int): bool = all {
    msgT' = msgT.set(i, n.sent + 1), n' = n.with("sent", n.sent + 1),
    st' = st.set(i, wait),
    keepWorker,
    foreignSince' = foreignSince, obs' = obs, mode' = mode,
  }
  action flowStart(f: int): bool = all { mode != "inline", st.get(f) == IDLE, post(f, ACQ_WAIT) }
  action appendStart(a: int): bool = all { mode != "inline", st.get(a) == IDLE, post(a, APP_WAIT) }
  // While it holds, a flow acquires the same journal again (creator-close: the seal hold, then the maintenance
  // proof's own journal reservation); it waits for that answer before it releases.
  action nestedStart(x: int): bool = all {
    mode != "inline", st.get(x) == IDLE, inChk(st.get(parentOf(x))),
    if (borrows(mode, x)) all {
      // The borrowed view runs under the parent's native hold; its release leaves that hold to the parent.
      st' = st.set(x, DONE), obs' = obs.with("borrowed", true),
      keepWorker, msgT' = msgT, n' = n, foreignSince' = foreignSince, mode' = mode,
    } else post(x, ACQ_WAIT),
  }

  // The room's continuation after a reply: the next journal await, or the end of the flow.
  action handle(i: int): bool = all {
    val s = st.get(i)
    all {
      replied(s),
      if (s == ACQ_BUSY or s == APP_BUSY) all {
        st' = st.set(i, DONE),
        obs' = if (isFlow(i)) obs.with("busy", true) else if (NESTED.contains(i)) obs.with("nestedBusy", true) else obs.with("appendBusy", true),
        keepWorker, msgT' = msgT, n' = n, foreignSince' = foreignSince, mode' = mode,
      } else if (s == ACQ_OK) all {
        msgT' = msgT.set(i, n.sent + 1), n' = n.with("sent", n.sent + 1),
        st' = st.set(i, CHK_WAIT),
        keepWorker, foreignSince' = foreignSince, obs' = obs, mode' = mode,
      } else if (s == CHK_OK or s == CHK_LOST) all {
        not(isFlow(i)) or not(inAcq(st.get(i + 20))),
        msgT' = msgT.set(i, n.sent + 1), n' = n.with("sent", n.sent + 1),
        st' = st.set(i, REL_WAIT),
        keepWorker, foreignSince' = foreignSince, obs' = (if (s == CHK_LOST) obs.with("lost", true) else obs), mode' = mode,
      } else all {
        st' = st.set(i, DONE),
        keepWorker, msgT' = msgT, n' = n, foreignSince' = foreignSince, obs' = obs, mode' = mode,
      },
    },
  }

  // ---- durable worker: messages in arrival order --------------------------------------------------
  // The inbox head: the message numbered one past the last one taken (numbers are consecutive, so it is outstanding).
  def inboxHead(i: int): bool = msgT.get(i) == n.taken + 1
  // The parked queue's head: the parked id numbered one past the last one that left the queue.
  def parkedHead(i: int): bool = parkT.get(i) > 0 and parkT.get(i) == n.parkOut + 1

  action wReceive(i: int): bool = all {
    inboxHead(i),
    val s = st.get(i)
    val nt = n.with("taken", n.taken + 1)
    val na = nt.with("arr", n.arr + 1)
    val waiting = anyHolder or anyParked
    all {
      msgT' = msgT,
      if (s == ACQ_WAIT) (
        if (mode == "fifoOwned" and NESTED.contains(i) and hold.get(parentOf(i))) all {
          // The holder's own nested acquisition: refused at once, as the owner's single slot did (needs the flow).
          // It never joins the queue, so it is not an arrival the order property waits for.
          keepWorker, n' = nt, st' = st.set(i, ACQ_BUSY), obs' = obs, foreignSince' = foreignSince,
        } else if (queued(mode) and waiting) all {
          parkT' = parkT.set(i, n.parkIn + 1), arrT' = arrT.set(i, n.arr + 1), n' = na.with("parkIn", n.parkIn + 1),
          hold' = hold, releasing' = releasing, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
          // A nested acquisition parked behind its own parent's hold waits forever (noSelfWait).
          st' = st, foreignSince' = foreignSince, obs' = obs,
        } else if (anyHolder) all {
          // busy: the owner's single slot refuses at once.
          arrT' = arrT.set(i, n.arr + 1), n' = na,
          hold' = hold, releasing' = releasing, parkT' = parkT, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
          st' = st.set(i, ACQ_BUSY), obs' = obs, foreignSince' = foreignSince,
        } else all {
          hold' = hold.set(i, true), arrT' = arrT.set(i, n.arr + 1), grantT' = grantT.set(i, n.grant + 1),
          n' = na.with("grant", n.grant + 1),
          releasing' = releasing, parkT' = parkT, journal' = journal, foreignDone' = foreignDone,
          st' = st.set(i, ACQ_OK), obs' = (if (n.arr != n.grant) obs.with("overtook", true) else obs),
          foreignSince' = (if (isFlow(i)) foreignSince.set(i, false) else foreignSince),
        }
      ) else if (s == APP_WAIT) (
        if (gatedWrites(mode) and waiting) all {
          parkT' = parkT.set(i, n.parkIn + 1), arrT' = arrT.set(i, n.arr + 1), n' = na.with("parkIn", n.parkIn + 1),
          hold' = hold, releasing' = releasing, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
          st' = st, obs' = obs, foreignSince' = foreignSince,
        } else if (anyHolder) all {
          // The store connection's BEGIN IMMEDIATE meets this thread's own reservation: the busy handler
          // sleeps the worker for busy_timeout (nothing else runs, so the holder cannot release), then fails.
          arrT' = arrT.set(i, n.arr + 1), n' = na,
          hold' = hold, releasing' = releasing, parkT' = parkT, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
          st' = st.set(i, APP_BUSY), obs' = obs.with("slept", true), foreignSince' = foreignSince,
        } else all {
          journal' = journal.set(i, true), arrT' = arrT.set(i, n.arr + 1), grantT' = grantT.set(i, n.grant + 1),
          n' = na.with("grant", n.grant + 1),
          hold' = hold, releasing' = releasing, parkT' = parkT, foreignDone' = foreignDone,
          st' = st.set(i, APP_OK), obs' = (if (n.arr != n.grant) obs.with("overtook", true) else obs),
          foreignSince' = foreignSince,
        }
      ) else if (s == CHK_WAIT) all {
        keepWorker, n' = nt,
        st' = st.set(i, if (isAcq(i) and hold.get(i) and not(releasing.get(i))) CHK_OK else CHK_LOST),
        obs' = (if (isFlow(i) and hold.get(i) and foreignSince.get(i)) obs.with("torn", true) else obs),
        foreignSince' = foreignSince,
      } else all {
        // REL_WAIT: the release message; its native ROLLBACK is the next worker step (wRollback).
        releasing' = releasing.set(i, true),
        hold' = hold, parkT' = parkT, arrT' = arrT, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
        n' = nt, st' = st, obs' = obs, foreignSince' = foreignSince,
      },
    },
    mode' = mode,
  }

  action wRollback(f: int): bool = all {
    releasing.get(f),
    releasing' = releasing.set(f, false), hold' = hold.set(f, false),
    parkT' = parkT, arrT' = arrT, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
    msgT' = msgT, n' = n,
    st' = st.set(f, REL_OK),
    obs' = obs, foreignSince' = foreignSince, mode' = mode,
  }

  // The next parked writer starts once no reservation is held (grantEarly: once the holder's release
  // message arrived, before its ROLLBACK).
  action wGrant(i: int): bool = all {
    queued(mode), parkedHead(i),
    if (mode == "grantEarly")
      (not(hold.get(1)) or releasing.get(1)) and (not(hold.get(2)) or releasing.get(2)) and
      (not(hold.get(21)) or releasing.get(21)) and (not(hold.get(22)) or releasing.get(22))
    else not(anyHolder),
    all {
      parkT' = parkT.set(i, 0), grantT' = grantT.set(i, n.grant + 1),
      n' = n.with("parkOut", n.parkOut + 1).with("grant", n.grant + 1),
      if (isAcq(i)) all { hold' = hold.set(i, true), journal' = journal, st' = st.set(i, ACQ_OK) }
      else all { hold' = hold, journal' = journal.set(i, true), st' = st.set(i, APP_OK) },
      foreignSince' = (if (isFlow(i)) foreignSince.set(i, false) else foreignSince),
      obs' = (if (outOfOrder(i)) obs.with("overtook", true) else obs),
    },
    releasing' = releasing, arrT' = arrT, foreignDone' = foreignDone, msgT' = msgT,
    mode' = mode,
  }

  // timedWait: a parked acquisition's busy-budget timer fires while the hold is still open; it then
  // tries the owner, whose single slot refuses it.
  action wTimeout(i: int): bool = all {
    mode == "timedWait", parkedHead(i), anyHolder, isAcq(i),
    parkT' = parkT.set(i, 0),
    st' = st.set(i, ACQ_BUSY),
    hold' = hold, releasing' = releasing, arrT' = arrT, grantT' = grantT, journal' = journal, foreignDone' = foreignDone,
    msgT' = msgT, n' = n.with("parkOut", n.parkOut + 1),
    obs' = (if (NESTED.contains(i)) obs.with("nestedLate", true) else obs), foreignSince' = foreignSince,
    mode' = mode,
  }

  // Another process commits whenever no native writer holds the file.
  action foreignCommit: bool = all {
    not(anyHolder), not(foreignDone),
    foreignDone' = true,
    foreignSince' = FLOWS.mapBy(f => true),
    hold' = hold, releasing' = releasing, parkT' = parkT, arrT' = arrT, grantT' = grantT, journal' = journal,
    msgT' = msgT, n' = n,
    st' = st, obs' = obs, mode' = mode,
  }

  action step = any {
    nondet f = FLOWS.oneOf() any { nondet nested = Set(false, true).oneOf() inlineHold(f, nested), flowStart(f) },
    nondet x = NESTED.oneOf() nestedStart(x),
    nondet a = APPENDS.oneOf() any { inlineAppend(a), appendStart(a) },
    nondet h = FLOWS.oneOf() wRollback(h),
    nondet i = IDS.oneOf() any { handle(i), wReceive(i), wGrant(i), wTimeout(i) },
    foreignCommit,
  }

  // The same transition relation restricted to what can move in fifoBorrow mode, for Apalache: inlineHold,
  // inlineAppend (mode inline) and wTimeout (mode timedWait) are disabled by their mode guards, and a nested id
  // never reaches the worker there (it borrows: no message, reply or park; borrowNestedSilent pins that in the
  // simulator on the full step), so its handle/wReceive/wGrant are disabled too. Every enabled disjunct is kept.
  action stepBorrow = any {
    nondet f = FLOWS.oneOf() flowStart(f),
    nondet x = NESTED.oneOf() nestedStart(x),
    nondet a = APPENDS.oneOf() appendStart(a),
    nondet h = FLOWS.oneOf() wRollback(h),
    nondet i = Set(1, 2, 11, 12).oneOf() any { handle(i), wReceive(i), wGrant(i) },
    foreignCommit,
  }

  // ---- properties --------------------------------------------------------------------------------
  // fifoBorrow: a nested id never has worker-facing state (stepBorrow's restriction is exact): it never sends, never
  // has a reply, never parks and never holds.
  val borrowNestedSilent = mode != "fifoBorrow" or (msgT.get(21) == 0 and msgT.get(22) == 0 and not(replied(st.get(21))) and
    not(replied(st.get(22))) and parkT.get(21) == 0 and parkT.get(22) == 0 and not(hold.get(21)) and not(hold.get(22)))
  val singleHolder = b2i(hold.get(1)) + b2i(hold.get(2)) + b2i(hold.get(21)) + b2i(hold.get(22)) <= 1
  val exclusionHolds = not(obs.torn)
  val noRoomBusy = not(obs.busy) and not(obs.appendBusy)
  val workerNeverSleeps = not(obs.slept)
  // Every granted writer was granted in the order it arrived (no overtaking of a parked writer).
  val fifoOrder = not(queued(mode)) or not(obs.overtook)
  // The holder's nested acquisition never waits behind its own hold (it would wait forever) ...
  val noSelfWait = not((parkT.get(21) > 0 and hold.get(1)) or (parkT.get(22) > 0 and hold.get(2)))
  // ... and is refused at once, as on the base, not after a bound expired.
  val nestedRefusedAtOnce = not(obs.nestedLate)
  // A held flow's check never finds its reservation lost.
  val noLost = not(obs.lost)
  val interleaveSafety = and { singleHolder, exclusionHolds, noRoomBusy, workerNeverSleeps, fifoOrder, noSelfWait, nestedRefusedAtOnce, noLost }

  val allDone = IDS.forall(i => st.get(i) == DONE)
  val borrowedWitness = obs.borrowed and allDone
  val bothFlowsHeldWitness = grantT.get(1) > 0 and grantT.get(2) > 0
  val appendParkedWitness = parkT.get(11) > 0 or parkT.get(12) > 0
  val allDoneWitness = allDone and journal.get(11) and journal.get(12)

  // ---- runs ----------------------------------------------------------------------------------------
  // The runs name the id that is the inbox head or the parked head at each worker step.
  // Two flows whose holds overlap in time: the first-built worker refuses the second.
  run busySecondFlowRefusedTest = initBusy.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(flowStart(2))
    .then(wReceive(1)).then(wReceive(2)).then(handle(2)).expect(not(noRoomBusy) and singleHolder)
  // An ingress append arrives during a hold: the worker sleeps in the busy handler and the append fails.
  run busyAppendSleepsTest = initBusy.then(flowStart(1)).then(wReceive(1)).then(appendStart(11)).then(wReceive(11))
    .expect(not(workerNeverSleeps))
  // af8f6dcb9's bounded wait still refuses when the bound expires during the hold, and its writes still sleep.
  run timedWaitExpiresTest = initTimedWait.then(flowStart(1)).then(wReceive(1)).then(flowStart(2)).then(wReceive(2))
    .then(wTimeout(2)).then(handle(2)).expect(not(noRoomBusy))
  run timedWaitAppendSleepsTest = initTimedWait.then(flowStart(1)).then(wReceive(1)).then(appendStart(11)).then(wReceive(11))
    .expect(not(workerNeverSleeps))
  // The fix: the second flow and the append park behind the hold and run, in arrival order, after its ROLLBACK.
  run fifoParksAndGrantsTest = init.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(flowStart(2)).then(wReceive(1))
    .then(appendStart(11)).then(wReceive(2)).then(wReceive(11)).then(handle(1)).then(wReceive(1)).then(wRollback(1)).then(handle(1))
    .then(wGrant(2)).then(handle(2)).then(wReceive(2)).then(handle(2)).then(wReceive(2)).then(wRollback(2)).then(handle(2))
    .then(wGrant(11)).then(handle(11))
    .expect(st.get(1) == DONE and st.get(2) == DONE and st.get(11) == DONE and grantT.get(1) > 0 and
            grantT.get(1) < grantT.get(2) and grantT.get(2) < grantT.get(11) and grantT.get(12) == 0 and
            grantT.get(21) == 0 and grantT.get(22) == 0 and interleaveSafety)
  // The shipped creator path: the holder acquires the same journal again. FIFO without the flow parks it
  // behind its own hold (forever: the grid-migrated hang); the bounded wait refuses it only after the bound;
  // with the flow known (fifoOwned) it is refused at once, as on the base.
  run fifoNestedSelfWaitTest = initFifo.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(nestedStart(21)).then(wReceive(1))
    .then(wReceive(21)).expect(not(noSelfWait))
  run timedWaitNestedLateTest = initTimedWait.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(nestedStart(21))
    .then(wReceive(1)).then(wReceive(21)).then(wTimeout(21)).expect(not(nestedRefusedAtOnce))
  run fifoOwnedNestedRefusedTest = init.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(nestedStart(21)).then(wReceive(1))
    .then(wReceive(21)).then(handle(21)).then(handle(1)).then(wReceive(1)).then(wRollback(1)).then(handle(1))
    .expect(obs.nestedBusy and st.get(1) == DONE and interleaveSafety)
  // The fix: the nested need borrows the holder's handle; the one-path-missed mutant still self-waits.
  run fifoBorrowNestedTest = initFifoBorrow.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(nestedStart(21))
    .then(wReceive(1)).then(handle(1)).then(wReceive(1)).then(wRollback(1)).then(handle(1))
    .expect(obs.borrowed and st.get(1) == DONE and st.get(21) == DONE and interleaveSafety)
  run fifoBorrowMissedSelfWaitTest = initFifoBorrowMissed.then(flowStart(2)).then(wReceive(2)).then(handle(2)).then(nestedStart(22))
    .then(wReceive(2)).then(wReceive(22)).expect(not(noSelfWait))
  run grantEarlyTwoHoldersTest = initGrantEarly.then(flowStart(1)).then(wReceive(1)).then(handle(1)).then(flowStart(2))
    .then(wReceive(1)).then(wReceive(2)).then(handle(1)).then(wReceive(1)).then(wGrant(2)).expect(not(singleHolder))
}
