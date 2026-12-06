// Durability E, item 6 (decision row 202): the journal's retirement-control birth write runs in the worker's writer
// FIFO. Design note: .logs/realtime-resume-2026-11-10/delta-program/design/durable-off-thread.md section 8.
//
// acquireRetirementControl first reads the object's retirement image and control in a read transaction (WAL: never
// blocked). When no control exists yet it writes one (BEGIN IMMEDIATE on the store connection), rechecking inside
// that transaction that there is still no control and the image is the one it read, then reads it back. In the worker
// (row 200) another room flow's read reservation can be open on the same file (every journal await is a task boundary
// there), and the birth's BEGIN IMMEDIATE then runs SQLite's busy handler on the worker thread: it sleeps the only
// thread that could run the holder's ROLLBACK, for the whole busy budget, and fails.
//
// The fix: the birth write (the whole synchronous BEGIN IMMEDIATE .. readback section) is a writer of the store's FIFO:
// granted at once when nothing holds or waits (the same turn as the read: exactly the old behaviour), otherwise after
// the holder's ROLLBACK. Its own recheck decides at grant time: a changed image or an existing control is the store's
// existing "retirement-stale" refusal. The FIFO's assumption is the base's own (no holder waits for a later journal
// writer before it releases; on the JS thread such a write failed SQLITE_BUSY after busy_timeout).
//
// Modes:
//   fix       - the birth parks in the FIFO behind a hold and runs after the ROLLBACK, with its recheck. Holds.
//   sleep     - the head before: the birth's BEGIN IMMEDIATE runs at once; behind a hold the worker sleeps in the
//               busy handler and the birth fails [workerNeverSleeps, birthNotRefusedByHold].
//   noRecheck - the parked birth writes at grant time without its recheck: a control is born although a writer
//               queued ahead changed the image, or another birth already wrote one [bornOverReadImage].
//
// Invariants:
//   workerNeverSleeps     - the worker thread never runs a native write into a held reservation.
//   noWriteUnderHold      - no birth commits while a reservation is held (G12).
//   bornOverReadImage     - a control is born only over the image its read validated, and at most once.
//   birthNotRefusedByHold - a birth is never refused only because another flow's hold was open when it arrived.
module durableBirthGate {
  pure val MAXV = 3

  var mode: str
  var held: bool           // another room flow's read reservation (BEGIN IMMEDIATE on its private connection)
  var holds: int           // holds taken (bound)
  var image: int           // the object's retirement image version (journal writes advance it)
  var control: int         // births committed
  var bornImage: int       // the image a committed birth was born over (-1: none)
  var birth: str           // "idle", "read", "parked", "done", "stale", "busy"
  var readImage: int       // the image the birth's read transaction saw
  var appendParked: bool   // a journal write parked in the FIFO ahead of the birth
  var slept: bool
  var underHold: bool
  var wrongImage: bool
  var refusedByHold: bool

  action initWith(m: str): bool = all {
    mode' = m, held' = false, holds' = 0, image' = 0, control' = 0, bornImage' = -1, birth' = "idle", readImage' = 0,
    appendParked' = false, slept' = false, underHold' = false, wrongImage' = false, refusedByHold' = false,
  }
  action init = initWith("fix")
  action initSleep = initWith("sleep")
  action initNoRecheck = initWith("noRecheck")

  action keepFlags = all { slept' = slept, underHold' = underHold, wrongImage' = wrongImage, refusedByHold' = refusedByHold }

  // The birth write at grant time (fix and noRecheck), or at once (sleep).
  action commitBirth(recheck: bool): bool = all {
    val ok = not(recheck) or (control == 0 and image == readImage)
    all {
      birth' = if (ok) "done" else "stale",
      control' = if (ok) control + 1 else control,
      bornImage' = if (ok) image else bornImage,
      underHold' = (underHold or (ok and held)),
      wrongImage' = (wrongImage or (ok and (image != readImage or control > 0))),
      slept' = slept, refusedByHold' = refusedByHold,
    },
  }

  // Another flow takes its reservation (FIFO: only when no writer waits ahead of it).
  action flowAcquire = all {
    not(held), holds < 2, birth != "parked", not(appendParked), held' = true, holds' = holds + 1,
    mode' = mode, image' = image, control' = control, bornImage' = bornImage, birth' = birth, readImage' = readImage,
    appendParked' = appendParked, keepFlags,
  }
  // Its ROLLBACK, then the FIFO grants the parked writers in arrival order: the append (queued first), then the birth.
  action flowRelease = all {
    held, held' = false, holds' = holds, mode' = mode, appendParked' = false, readImage' = readImage,
    val img = if (appendParked) image + 1 else image
    if (birth == "parked") all {
      image' = img,
      val ok = mode == "noRecheck" or (control == 0 and img == readImage)
      all {
        birth' = if (ok) "done" else "stale",
        control' = if (ok) control + 1 else control,
        bornImage' = if (ok) img else bornImage,
        wrongImage' = (wrongImage or (ok and (img != readImage or control > 0))),
        underHold' = underHold, slept' = slept, refusedByHold' = refusedByHold,
      },
    } else all { image' = img, birth' = birth, control' = control, bornImage' = bornImage, keepFlags },
  }
  // A journal write (another flow's append): at once when free, else parked behind the hold.
  action journalAppend = all {
    image < MAXV, not(appendParked),
    if (held) all { appendParked' = true, image' = image } else all { appendParked' = false, image' = image + 1 },
    mode' = mode, held' = held, holds' = holds, control' = control, bornImage' = bornImage, birth' = birth,
    readImage' = readImage, keepFlags,
  }
  // acquireRetirementControl's read transaction (never blocked) finds no control.
  action birthRead = all {
    birth == "idle", control == 0, birth' = "read", readImage' = image,
    mode' = mode, held' = held, holds' = holds, image' = image, control' = control, bornImage' = bornImage,
    appendParked' = appendParked, keepFlags,
  }
  // The birth write is attempted (the same job as the read, unless the read's turn ended first).
  action birthWrite = all {
    birth == "read",
    mode' = mode, held' = held, holds' = holds, image' = image, readImage' = readImage, appendParked' = appendParked,
    if (mode == "sleep" and held) all {
      // BEGIN IMMEDIATE meets the held reservation: the busy handler sleeps this thread, then SQLITE_BUSY.
      birth' = "busy", control' = control, bornImage' = bornImage,
      slept' = true, refusedByHold' = true, underHold' = underHold, wrongImage' = wrongImage,
    } else if (mode != "sleep" and (held or appendParked)) all {
      birth' = "parked", control' = control, bornImage' = bornImage, keepFlags,
    } else commitBirth(true),
  }

  // Nothing moves (the run's flows are over): keeps every bounded run enabled for the verifier.
  action stutter = all {
    mode' = mode, held' = held, holds' = holds, image' = image, control' = control, bornImage' = bornImage, birth' = birth,
    readImage' = readImage, appendParked' = appendParked, keepFlags,
  }

  action step = any { flowAcquire, flowRelease, journalAppend, birthRead, birthWrite, stutter }

  val workerNeverSleeps = not(slept)
  val noWriteUnderHold = not(underHold)
  val bornOverReadImage = not(wrongImage) and control <= 1
  val birthNotRefusedByHold = not(refusedByHold)
  val safety = workerNeverSleeps and noWriteUnderHold and bornOverReadImage and birthNotRefusedByHold

  val bornAfterParkWitness = control == 1 and holds > 0 and bornImage > 0
  val staleAfterParkWitness = birth == "stale"

  run freeBirthAtOnceTest = init.then(birthRead).then(birthWrite).expect(control == 1 and bornImage == 0 and safety)
  run parkedBirthAfterRollbackTest = init.then(flowAcquire).then(birthRead).then(birthWrite).then(flowRelease)
    .expect(control == 1 and birth == "done" and not(held) and safety)
  run parkedBehindAppendStaleTest = init.then(flowAcquire).then(birthRead).then(journalAppend).then(birthWrite).then(flowRelease)
    .expect(control == 0 and birth == "stale" and image == 1 and safety)
  run sleepBehindHoldTest = initSleep.then(flowAcquire).then(birthRead).then(birthWrite)
    .expect(not(workerNeverSleeps) and not(birthNotRefusedByHold))
  run noRecheckBornOverChangedImageTest = initNoRecheck.then(flowAcquire).then(birthRead).then(journalAppend).then(birthWrite)
    .then(flowRelease).expect(not(bornOverReadImage))
}
