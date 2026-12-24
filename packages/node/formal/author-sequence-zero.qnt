// What an author's sequence 0 is.
//
// A genesis Writer's sequence 0 is its signed genesis bootstrap, at epoch 0: no application move,
// authenticated by the pinned genesis and never settled or replaced. A member made a Writer after
// genesis has no bootstrap: its sequence 0 is its first move, at the epoch it issued it in.
//
// At each install the settlement scan replaces the author's displaced moves (their epoch closed
// without them) and the recovery census refuses an older displaced move that nothing settled. An
// install that removes the author authenticates each admitted row: the bootstrap by the pinned
// genesis, every other row by the signed frontier that covers it.
//   SOUND: only a sequence 0 of epoch 0 is a bootstrap.
//   Broken controls:
//     scanSkipsZero   - the scan takes every sequence 0 for a bootstrap: a promoted Writer's first
//                       move that missed its Cut is never replaced, and every later install refuses.
//     coverSkipsZero  - the frontier covers no sequence 0: a promoted Writer whose first move was
//                       admitted can never install its removal.
//     scanSkipsNone   - the over-correction: the scan replaces a genesis bootstrap like a move.
module authorSequenceZero {
  pure val MAX_EPOCH = 5
  pure val MAX_SEQ = 8

  type Mutants = { scanSkipsZero: bool, coverSkipsZero: bool, scanSkipsNone: bool }
  pure val SOUND: Mutants = { scanSkipsZero: false, coverSkipsZero: false, scanSkipsNone: false }

  // An own row. settled: a replacement of it was issued (it carries the move on).
  type Row = { seq: int, kind: str, epoch: int, admitted: bool, settled: bool }

  var mu: Mutants
  var epoch: int
  var rows: Set[Row]
  var nextSeq: int
  var phase: str          // "live" | "removed" | "refused"

  // Genesis Writer at epoch 0 with its bootstrap, or a Writer promoted at a later epoch.
  action initWith(m: Mutants): bool = {
    nondet genesis = Set(true, false).oneOf()
    all {
      mu' = m, phase' = "live",
      epoch' = if (genesis) 0 else 2,
      nextSeq' = if (genesis) 1 else 0,
      rows' = if (genesis) Set({ seq: 0, kind: "bootstrap", epoch: 0, admitted: false, settled: false }) else Set(),
    }
  }
  action init = initWith(SOUND)
  action initScanSkipsZero = initWith({ ...SOUND, scanSkipsZero: true })
  action initCoverSkipsZero = initWith({ ...SOUND, coverSkipsZero: true })
  action initScanSkipsNone = initWith({ ...SOUND, scanSkipsNone: true })

  action issue: bool = all {
    phase == "live", nextSeq < MAX_SEQ,
    rows' = rows.union(Set({ seq: nextSeq, kind: "move", epoch: epoch, admitted: false, settled: false })),
    nextSeq' = nextSeq + 1, mu' = mu, epoch' = epoch, phase' = phase,
  }

  // The creator admits a row of the open epoch, in the author's order within it.
  action admit(r: Row): bool = all {
    phase == "live", r.epoch == epoch, not(r.admitted),
    rows.forall(p => p.epoch != epoch or p.seq >= r.seq or p.admitted),
    rows' = rows.exclude(Set(r)).union(Set({ ...r, admitted: true })),
    mu' = mu, epoch' = epoch, nextSeq' = nextSeq, phase' = phase,
  }

  def open(r: Row): bool = not(r.admitted) and not(r.settled)
  def bootstrap(r: Row): bool = r.seq == 0 and r.epoch == 0
  def scanSkips(r: Row): bool =
    if (mu.scanSkipsZero) r.seq == 0 else not(mu.scanSkipsNone) and bootstrap(r)

  // The creator seals and the member installs the successor.
  action install: bool = {
    val unsettled = rows.exists(r => r.kind == "move" and r.epoch < epoch and open(r))
    val displaced = rows.filter(r => open(r) and not(scanSkips(r)))
    val replaced = displaced.fold(Set(), (all_, r) =>
      all_.union(Set({ ...r, seq: nextSeq + displaced.filter(p => p.seq < r.seq).size(), epoch: epoch + 1 })))
    all {
      phase == "live", epoch < MAX_EPOCH, nextSeq + displaced.size() <= MAX_SEQ,
      mu' = mu,
      if (unsettled) all { phase' = "refused", epoch' = epoch, rows' = rows, nextSeq' = nextSeq }
      else all {
        phase' = "live", epoch' = epoch + 1, nextSeq' = nextSeq + displaced.size(),
        rows' = rows.exclude(displaced).union(displaced.map(r => { ...r, settled: true })).union(replaced),
      },
    }
  }

  // The creator removes the author: the install authenticates each of its admitted rows.
  action remove: bool = {
    val covered = rows.forall(r => not(r.admitted) or bootstrap(r) or not(mu.coverSkipsZero) or r.seq != 0)
    all {
      phase == "live", epoch < MAX_EPOCH,
      phase' = if (covered) "removed" else "refused",
      mu' = mu, epoch' = epoch, rows' = rows, nextSeq' = nextSeq,
    }
  }

  action step = any {
    issue,
    nondet r = rows.oneOf()
    admit(r),
    install,
    remove,
  }

  // No install refuses.
  val followsRoom: bool = phase != "refused"
  // A move whose epoch closed without it is carried on by a replacement.
  val noLostMove: bool = rows.forall(r => r.kind != "move" or r.epoch >= epoch or not(open(r)))
  // The genesis bootstrap is never re-offered as a move.
  val bootstrapOnce: bool = rows.forall(r => r.kind != "bootstrap" or r.seq == 0)
  val safety: bool = followsRoom and noLostMove and bootstrapOnce

  action promoted(m: Mutants): bool = all {
    mu' = m, phase' = "live", epoch' = 2, nextSeq' = 0, rows' = Set(),
  }
  pure val FIRST: Row = { seq: 0, kind: "move", epoch: 2, admitted: false, settled: false }
  run firstMoveMissesCutTest = promoted(SOUND)
    .then(issue).then(install).then(install)
    .expect(phase == "live" and safety and rows.exists(r => r.kind == "move" and r.epoch == epoch))
  run firstMoveThenRemovedTest = promoted(SOUND)
    .then(issue).then(admit(FIRST)).then(install).then(remove)
    .expect(phase == "removed" and safety)
  run scanSkipsZeroWedgesTest = promoted({ ...SOUND, scanSkipsZero: true })
    .then(issue).then(install).expect(phase == "live" and not(noLostMove))
    .then(install).expect(phase == "refused")
  run coverSkipsZeroWedgesTest = promoted({ ...SOUND, coverSkipsZero: true })
    .then(issue).then(admit(FIRST)).then(install).then(remove)
    .expect(phase == "refused")
}
