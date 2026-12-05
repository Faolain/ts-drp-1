// Durability E, trips that follow the retirement state machine (decision rows 260-262): a retirement control read's
// release answered on the JS thread, and the next acquisition of the same control taken by the worker as the
// continuation of the event that precedes it.
// Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 10.
//
// The closed-epoch retirement sequencer works on one-use control reads: acquireRetirementControl (a fresh native
// read of the control and image, delivered as a view), at most one CAS member on that view (prepareFence,
// commitPrepared, beginDrain, drainBatch, acknowledgeCompletedDrain, abortPrepared), then the view's release. After a
// CAS it always takes a fresh readback with a new acquisition, and it reads and releases unused views between steps.
// Through the durable worker every one of these was a round trip, per step, per retired epoch, per pass.
//
// Row 260: the store's control-read release is pure (it marks the view released and joins its CAS, which has
// settled once the CAS reply arrived; it never fails and touches no file). The JS host answers it at once when no
// member call on the view is in flight, marks the view's rows unreadable, and sends the release to the worker
// without a reply, ahead of every later message (one ordered port), so a later member call on the view answers
// "released" exactly as before.
// Rows 261/262: the acquisition that follows is a pure read of the store. The worker runs it, without the birth
// write, right after the CAS settled (261: its result is posted ahead of the CAS's own reply, so the JS side holds
// it when the reply arrives and the next acquisition waits for nothing) or when an unused view's release arrives
// (262), in the same worker turn, and ships the result. The JS host consumes it only for the same member called the same way with the same
// arguments, and only when no message that can change the store was posted since the trigger and no call was in
// flight when the trigger was posted: the worker then ran nothing between the trigger and the point where a posted
// acquisition would run, so the answer is the one a posted acquisition returns. Otherwise it is discarded and the
// acquisition is posted.
//
// Modes:
//   fast            - the fix. Holds.
//   sequential      - the reference: every member call and release posted. Holds.
//   releaseInflight - a release answered locally while a CAS on its view is still in the worker [releaseJoined].
//   noForward       - a local release is never sent to the worker [releasedExact].
//   keepRows        - a local release leaves the view's rows readable on the JS side [rowsExact].
//   noSeq           - a speculation consumed although another call was posted after its trigger [specFresh].
//   noQuiet         - a speculation consumed although a call was in flight when its trigger was posted [specFresh].
//   specBirth       - the speculation runs the control's birth write when no control exists [noSpecWrite].
//
// Invariants:
//   releaseJoined - a release resolves only after its view's CAS settled in the worker.
//   releasedExact - a member call posted after the view's release answers "released".
//   rowsExact     - with nothing in flight on a delivered view, its rows are readable on the JS side iff it is
//                   unused and unreleased (what the store's readExactCanonicalRows answers).
//   specFresh     - a consumed speculation equals what a posted acquisition placed at the consumption would answer
//                   (writes of foreign connections, which have no channel to this thread, aside).
//   noSpecWrite   - a speculation never writes the store.
module durableControlRead {
  // Host -> worker: "acq" (posted acquisition of view v), "cas" (a CAS member on v; spec: its continuation is
  // shipped as view sv), "rel" (posted release), "fire" (row 260 local release; spec: row 262 trigger, view sv),
  // "env" (another flow's journal write).
  type Msg = { k: str, v: int, sv: int, spec: bool, afterRel: bool }
  // Worker -> host: "acq", "cas", "rel", "env" replies and "spec" (a: control, b: image of the shipped view).
  type Rep = { k: str, v: int, a: int, b: int, ok: bool, declined: bool }
  type Worker = { ctl: int, img: int, asyncEnv: bool, state: int -> str, cap: int -> (int, int) }
  type Host = {
    postSeq: int, inFlight: int, calls: int -> int, alive: int -> bool, used: int -> bool, released: int -> bool,
    delivered: int -> bool,
  }
  type Slot = { on: bool, seq: int, quiet: bool, arrived: bool, declined: bool, view: int, a: int, b: int }
  type Js = { pc: int, waiting: str, cur: int, nextView: int, lateDone: bool }
  type Ghost = {
    expA: int, expB: int, expKnown: bool, foreign: bool, badSpec: bool, badJoin: bool, badReleased: bool,
    specWrote: bool, consumed: int, instant: int,
  }

  // The program: acquire, CAS, release (a step and its readback), then two unused views (inspect, readState).
  pure val PROG = ["acq", "cas", "rel", "acq", "rel", "acq", "rel"]
  pure val VIEWS = 1.to(8)
  pure val MAXIMG = 2

  var mode: str
  var w: Worker
  var q: List[Msg]
  var r: List[Rep]
  var h: Host
  var s: Slot
  var js: Js
  var g: Ghost

  pure def fastFamily(m: str): bool = m != "sequential"
  pure def callMsgs(l: List[Msg]): int = l.foldl(0, (n, m) => if (m.k == "fire") n else n + 1)
  pure def casPendingFor(l: List[Msg], v: int): bool = l.foldl(false, (b, m) => b or (m.k == "cas" and m.v == v))
  pure def msgFor(l: List[Msg], v: int): bool = l.foldl(false, (b, m) => b or (m.v == v and m.k != "fire"))
  pure def repFor(l: List[Rep], v: int): bool = l.foldl(false, (b, p) => b or (p.v == v and p.k != "spec"))
  pure val SLOT0: Slot = { on: false, seq: 0, quiet: false, arrived: false, declined: false, view: 0, a: 0, b: 0 }

  action initWith(m: str): bool = all {
    mode' = m,
    w' = { ctl: 0, img: 0, asyncEnv: false, state: VIEWS.mapBy(_ => "none"), cap: VIEWS.mapBy(_ => (0, 0)) },
    q' = List(), r' = List(),
    h' = {
      postSeq: 0, inFlight: 0, calls: VIEWS.mapBy(_ => 0), alive: VIEWS.mapBy(_ => false),
      used: VIEWS.mapBy(_ => false), released: VIEWS.mapBy(_ => false), delivered: VIEWS.mapBy(_ => false),
    },
    s' = SLOT0,
    js' = { pc: 0, waiting: "", cur: 0, nextView: 1, lateDone: false },
    g' = {
      expA: 0, expB: 0, expKnown: false, foreign: false, badSpec: false, badJoin: false, badReleased: false,
      specWrote: false, consumed: 0, instant: 0,
    },
  }
  action init = initWith("fast")
  action initSequential = initWith("sequential")
  action initReleaseInflight = initWith("releaseInflight")
  action initNoForward = initWith("noForward")
  action initKeepRows = initWith("keepRows")
  action initNoSeq = initWith("noSeq")
  action initNoQuiet = initWith("noQuiet")
  action initSpecBirth = initWith("specBirth")

  // ---- Worker -----------------------------------------------------------------------------------------------------
  // A posted acquisition (it may run the birth write: a control is created when none exists).
  pure def doAcq(wk: Worker, m: Msg): (Worker, List[Rep]) =
    val c = if (wk.ctl == -1) 0 else wk.ctl
    Tup({ ...wk, ctl: c, state: wk.state.set(m.v, "fresh"), cap: wk.cap.set(m.v, (c, wk.img)) },
        [{ k: "acq", v: m.v, a: c, b: wk.img, ok: true, declined: false }])

  // A CAS member: refused on a released view; otherwise it commits iff the store still holds the view's capture.
  // Row 261: with spec, the next acquisition runs as its continuation in the same worker turn (no birth needed: the
  // control exists once a view of it was delivered; a deleted one declines, as in the release trigger), and its
  // "spec" is posted ahead of the CAS's own reply (one ordered port), so it is on the JS side when the reply is.
  pure def doCas(wk: Worker, m: Msg): (Worker, List[Rep]) =
    val rel = wk.state.get(m.v) == "released"
    val ok = not(rel) and wk.cap.get(m.v) == (wk.ctl, wk.img)
    val c = if (ok) wk.ctl + 1 else wk.ctl
    val used = if (rel) wk.state else wk.state.set(m.v, "used")
    val runs = m.spec and c != -1
    val reply = { k: "cas", v: m.v, a: c, b: wk.img, ok: ok, declined: false }
    if (runs)
      ({ ...wk, ctl: c, state: used.set(m.sv, "fresh"), cap: wk.cap.set(m.sv, (c, wk.img)) },
       [{ k: "spec", v: m.sv, a: c, b: wk.img, ok: true, declined: false }, reply])
    else if (m.spec)
      ({ ...wk, ctl: c, state: used }, [{ k: "spec", v: m.sv, a: 0, b: 0, ok: false, declined: true }, reply])
    else ({ ...wk, ctl: c, state: used }, [reply])

  // Row 260: the release, no reply. Row 262: an unused view's release triggers the next acquisition, which never
  // runs the birth write (specBirth: it does).
  pure def doFire(wk: Worker, m: Msg, md: str): (Worker, List[Rep], bool) =
    val unused = wk.state.get(m.v) == "fresh"
    val birth = wk.ctl == -1
    val runs = m.spec and unused and (not(birth) or md == "specBirth")
    val c = if (runs and birth) 0 else wk.ctl
    val released = wk.state.set(m.v, "released")
    if (runs)
      ({ ...wk, ctl: c, state: released.set(m.sv, "fresh"), cap: wk.cap.set(m.sv, (c, wk.img)) },
       [{ k: "spec", v: m.sv, a: c, b: wk.img, ok: true, declined: false }], birth)
    else if (m.spec)
      ({ ...wk, state: released }, [{ k: "spec", v: m.sv, a: 0, b: 0, ok: false, declined: true }], false)
    else ({ ...wk, state: released }, [], false)

  action workerStep = all {
    q.length() > 0,
    val m = q.head()
    all {
      if (m.k == "acq") {
        val out = doAcq(w, m)
        all { w' = out._1, r' = r.concat(out._2), g' = g }
      } else if (m.k == "cas") {
        val out = doCas(w, m)
        // releasedExact: a member call posted after the JS released the view must find it released here.
        all {
          w' = out._1, r' = r.concat(out._2),
          g' = { ...g, badReleased: g.badReleased or (m.afterRel and w.state.get(m.v) != "released") },
        }
      } else if (m.k == "rel") all {
        w' = { ...w, state: w.state.set(m.v, "released") },
        r' = r.append({ k: "rel", v: m.v, a: 0, b: 0, ok: true, declined: false }), g' = g,
      } else if (m.k == "fire") {
        val out = doFire(w, m, mode)
        all { w' = out._1, r' = r.concat(out._2), g' = { ...g, specWrote: g.specWrote or out._3 } }
      } else all {
        // Another flow's write, committed in this turn.
        w' = { ...w, img: w.img + 1 }, r' = r.append({ k: "env", v: 0, a: 0, b: 0, ok: true, declined: false }),
        g' = g,
      },
      q' = q.tail(),
    },
    mode' = mode, h' = h, s' = s, js' = js,
  }

  // Another flow's write dispatched now and committing in a later worker turn (a store member that awaits midway).
  action workerDispatchAsync = all {
    q.length() > 0, q.head().k == "env", not(w.asyncEnv),
    w' = { ...w, asyncEnv: true }, q' = q.tail(),
    mode' = mode, r' = r, h' = h, s' = s, js' = js, g' = g,
  }
  action asyncCommit = all {
    w.asyncEnv,
    w' = { ...w, asyncEnv: false, img: w.img + 1 },
    r' = r.append({ k: "env", v: 0, a: 0, b: 0, ok: true, declined: false }),
    mode' = mode, q' = q, h' = h, s' = s, js' = js, g' = g,
  }

  // A foreign connection deletes the control while a release travels (the design must not rely on foreign writers).
  action foreignReset = all {
    q.length() > 0, q.head().k == "fire", w.ctl != -1, not(g.foreign),
    w' = { ...w, ctl: -1 }, g' = { ...g, foreign: true },
    mode' = mode, q' = q, r' = r, h' = h, s' = s, js' = js,
  }

  // ---- Host: take a reply -----------------------------------------------------------------------------------------
  action hostReply = all {
    r.length() > 0,
    val p = r.head()
    val isCall = p.k == "acq" or p.k == "cas" or p.k == "rel" or p.k == "env"
    val forSlot = p.k == "spec" and s.on and p.v == s.view
    val deliverSpec = forSlot and js.waiting == "spec"
    val specOk = deliverSpec and not(p.declined)
    val acqDone = (p.k == "acq" and js.waiting == "acq" and p.v == js.nextView - 1) or specOk
    val ownDone = acqDone or (p.k == "cas" and js.waiting == "cas" and p.v == js.cur) or
      (p.k == "rel" and js.waiting == "rel" and p.v == js.cur)
    val repost = deliverSpec and p.declined
    all {
      r' = r.tail(),
      h' = {
        ...h,
        inFlight: if (isCall) h.inFlight - 1 else if (repost) h.inFlight + 1 else h.inFlight,
        postSeq: if (repost) h.postSeq + 1 else h.postSeq,
        calls: if (p.k == "cas" or p.k == "rel") h.calls.set(p.v, h.calls.get(p.v) - 1) else h.calls,
        // A reply's `alive`: a delivered view is readable; a CAS uses its view.
        alive: if (p.k == "acq" or specOk) h.alive.set(p.v, true) else if (p.k == "cas") h.alive.set(p.v, false) else h.alive,
        delivered: if (p.k == "acq" or specOk) h.delivered.set(p.v, true) else h.delivered,
      },
      // A speculation for the current slot is kept (or delivered to a waiting acquisition); any other is discarded.
      s' = if (deliverSpec) SLOT0 else if (forSlot) { ...s, arrived: true, declined: p.declined, a: p.a, b: p.b } else s,
      g' = {
        ...g,
        badSpec: g.badSpec or (specOk and not(g.foreign) and not(g.expKnown and p.a == g.expA and p.b == g.expB)),
        consumed: if (specOk) g.consumed + 1 else g.consumed,
      },
      js' = {
        ...js,
        cur: if (acqDone) p.v else js.cur,
        pc: if (ownDone) js.pc + 1 else js.pc,
        waiting: if (ownDone) "" else if (repost) "acq" else js.waiting,
      },
      // A declined speculation: the acquisition is posted now (its view id was reserved at the decision).
      q' = if (repost) q.append({ k: "acq", v: js.nextView - 1, sv: 0, spec: false, afterRel: false }) else q,
    },
    mode' = mode, w' = w,
  }

  // ---- The JS program ---------------------------------------------------------------------------------------------
  // An acquisition: the slot's speculation when consumable, else posted. The ghost records what a posted
  // acquisition placed here would answer: the current store, valid only when no call message waits and no write is
  // in the worker (otherwise the posted acquisition would see their effects).
  action jsAcquire = all {
    js.waiting == "", js.pc < PROG.length(), PROG[js.pc] == "acq", js.nextView < 8,
    val consumable = fastFamily(mode) and s.on and (mode == "noSeq" or s.seq == h.postSeq) and h.inFlight == 0 and
      (mode == "noQuiet" or s.quiet)
    val known = callMsgs(q) == 0 and not(w.asyncEnv)
    if (consumable and s.arrived and not(s.declined)) all {
      js' = { ...js, cur: s.view, pc: js.pc + 1 }, s' = SLOT0,
      h' = { ...h, alive: h.alive.set(s.view, true), delivered: h.delivered.set(s.view, true) },
      g' = {
        ...g, consumed: g.consumed + 1, instant: g.instant + 1,
        badSpec: g.badSpec or (not(g.foreign) and not(known and s.a == w.ctl and s.b == w.img)),
      },
      q' = q,
    } else if (consumable and not(s.arrived)) all {
      js' = { ...js, waiting: "spec", nextView: js.nextView + 1 }, s' = s, h' = h,
      g' = { ...g, expA: w.ctl, expB: w.img, expKnown: known }, q' = q,
    } else all {
      q' = q.append({ k: "acq", v: js.nextView, sv: 0, spec: false, afterRel: false }),
      h' = { ...h, postSeq: h.postSeq + 1, inFlight: h.inFlight + 1 },
      js' = { ...js, waiting: "acq", nextView: js.nextView + 1 }, s' = SLOT0, g' = g,
    },
    mode' = mode, w' = w, r' = r,
  }

  // The view's CAS. In the fix it is a trigger (row 261): the slot records the post and whether it was quiet.
  action jsCas = all {
    js.waiting == "", js.pc < PROG.length(), PROG[js.pc] == "cas", js.cur > 0, js.nextView < 8,
    val fast = fastFamily(mode)
    all {
      q' = q.append({ k: "cas", v: js.cur, sv: js.nextView, spec: fast, afterRel: h.released.get(js.cur) }),
      h' = {
        ...h, postSeq: h.postSeq + 1, inFlight: h.inFlight + 1, calls: h.calls.set(js.cur, h.calls.get(js.cur) + 1),
        used: h.used.set(js.cur, true),
      },
      s' = if (fast) { ...SLOT0, on: true, seq: h.postSeq + 1, quiet: h.inFlight == 0, view: js.nextView } else SLOT0,
      js' = { ...js, waiting: "cas", nextView: js.nextView + 1 },
    },
    mode' = mode, w' = w, r' = r, g' = g,
  }

  // A release: local (row 260) when no member call on the view is in flight, else posted. `during` releases while
  // the program still waits for its CAS (a concurrent release; the program's own release step is then a no-op).
  action releaseWith(during: bool): bool = all {
    if (during) (js.waiting == "cas" and not(h.released.get(js.cur)))
    else (js.waiting == "" and js.pc < PROG.length() and PROG[js.pc] == "rel"),
    js.cur > 0, js.nextView < 8,
    val v = js.cur
    val local = fastFamily(mode) and (h.calls.get(v) == 0 or mode == "releaseInflight")
    val trigger = local and not(h.used.get(v)) and h.inFlight == 0 and mode != "noForward"
    if (h.released.get(v)) all {
      js' = { ...js, pc: js.pc + 1 }, q' = q, h' = h, s' = s, g' = g,
    } else if (local) all {
      // Resolved now: the CAS on this view must have settled in the worker (no CAS message for it still queued).
      g' = { ...g, badJoin: g.badJoin or casPendingFor(q, v) },
      h' = {
        ...h, released: h.released.set(v, true), alive: h.alive.set(v, mode == "keepRows" and h.alive.get(v)),
      },
      q' = if (mode == "noForward") q else q.append({ k: "fire", v: v, sv: js.nextView, spec: trigger, afterRel: false }),
      // Row 262: an unused view's local release is a trigger (no message that changes the store is posted).
      s' = if (trigger) { ...SLOT0, on: true, seq: h.postSeq, quiet: true, view: js.nextView } else s,
      js' = { ...js, pc: if (during) js.pc else js.pc + 1, nextView: if (trigger) js.nextView + 1 else js.nextView },
    } else all {
      q' = q.append({ k: "rel", v: v, sv: 0, spec: false, afterRel: false }),
      h' = {
        ...h, postSeq: h.postSeq + 1, inFlight: h.inFlight + 1, calls: h.calls.set(v, h.calls.get(v) + 1),
        released: h.released.set(v, true), alive: h.alive.set(v, false),
      },
      js' = { ...js, waiting: if (during) js.waiting else "rel" }, s' = SLOT0, g' = g,
    },
    mode' = mode, w' = w, r' = r,
  }
  action jsRelease = releaseWith(false)
  action jsReleaseDuringCas = releaseWith(true)

  // A member call on a view the program already released (a caller error the store answers "released").
  action jsLateCall = all {
    not(js.lateDone), js.cur > 0, h.released.get(js.cur), h.calls.get(js.cur) == 0,
    q' = q.append({ k: "cas", v: js.cur, sv: 0, spec: false, afterRel: true }),
    h' = { ...h, postSeq: h.postSeq + 1, inFlight: h.inFlight + 1, calls: h.calls.set(js.cur, h.calls.get(js.cur) + 1) },
    js' = { ...js, lateDone: true }, s' = SLOT0,
    mode' = mode, w' = w, r' = r, g' = g,
  }

  // Another flow posts a journal write (any time).
  action envPost = all {
    w.img < MAXIMG, callMsgs(q) < 4,
    q' = q.append({ k: "env", v: 0, sv: 0, spec: false, afterRel: false }),
    h' = { ...h, postSeq: h.postSeq + 1, inFlight: h.inFlight + 1 },
    mode' = mode, w' = w, r' = r, s' = s, js' = js, g' = g,
  }

  action stutter = all { mode' = mode, w' = w, q' = q, r' = r, h' = h, s' = s, js' = js, g' = g }

  action step = any {
    workerStep, workerDispatchAsync, asyncCommit, foreignReset, hostReply, jsAcquire, jsCas, jsRelease,
    jsReleaseDuringCas, jsLateCall, envPost, stutter,
  }

  // ---- Properties -------------------------------------------------------------------------------------------------
  val releaseJoined = not(g.badJoin)
  val releasedExact = not(g.badReleased)
  val rowsExact = VIEWS.forall(v =>
    (h.delivered.get(v) and h.calls.get(v) == 0 and not(msgFor(q, v)) and not(repFor(r, v))) implies
      (h.alive.get(v) == not(h.used.get(v) or h.released.get(v))))
  val specFresh = not(g.badSpec)
  val noSpecWrite = not(g.specWrote)
  val safety = releaseJoined and releasedExact and rowsExact and specFresh and noSpecWrite

  val consumedWitness = g.consumed >= 2
  // A speculation already on the JS side when its acquisition is called (no wait at all).
  val instantWitness = g.instant >= 2
  val doneWitness = js.pc == PROG.length()

  // ---- Runs -------------------------------------------------------------------------------------------------------
  // The fix, quiet: acquire, CAS (its continuation shipped), local release, the readback consumed, an unused
  // release (its continuation shipped), the next acquisition consumed.
  run fastQuietTest = init
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(jsRelease).then(workerStep).then(jsAcquire)
    .then(jsRelease).then(workerStep).then(hostReply).then(jsAcquire)
    .then(jsRelease)
    .expect(g.consumed == 2 and g.instant == 2 and js.pc == PROG.length() and safety)
  // Another flow's write posted after the CAS: the shipped readback is discarded and the acquisition posted.
  run writeAfterTriggerTest = init
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(envPost).then(workerStep).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .expect(g.consumed == 0 and js.waiting == "acq" and safety)
  // A deleted control: the release trigger declines and the posted acquisition runs the birth.
  run declinedBirthTest = init
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .then(jsRelease).then(foreignReset).then(workerStep).then(workerStep).then(hostReply).then(jsAcquire)
    .expect(g.consumed == 1 and js.waiting == "acq" and safety)
  // The sequential reference posts every release.
  run sequentialTest = initSequential
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply)
    .then(jsRelease).then(workerStep).then(hostReply)
    .expect(g.consumed == 0 and js.pc == 3 and safety)
  run noSeqTest = initNoSeq
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(envPost).then(workerStep).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .expect(not(specFresh))
  run noQuietTest = initNoQuiet
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(envPost).then(workerDispatchAsync)
    .then(jsCas).then(workerStep).then(asyncCommit).then(hostReply).then(hostReply).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .expect(not(specFresh))
  run quietGuardTest = init
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(envPost).then(workerDispatchAsync)
    .then(jsCas).then(workerStep).then(asyncCommit).then(hostReply).then(hostReply).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .expect(g.consumed == 0 and js.waiting == "acq" and safety)
  run releaseInflightTest = initReleaseInflight
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(jsReleaseDuringCas)
    .expect(not(releaseJoined))
  run noForwardTest = initNoForward
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(jsRelease).then(jsLateCall).then(workerStep)
    .expect(not(releasedExact))
  run keepRowsTest = initKeepRows
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .then(jsRelease)
    .expect(not(rowsExact))
  run specBirthTest = initSpecBirth
    .then(jsAcquire).then(workerStep).then(hostReply)
    .then(jsCas).then(workerStep).then(hostReply).then(hostReply)
    .then(jsRelease).then(jsAcquire)
    .then(jsRelease).then(foreignReset).then(workerStep).then(workerStep)
    .expect(not(noSpecWrite))
}
