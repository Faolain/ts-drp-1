module creatorOrdinarySourceShed {
  // int7 c6, the canvas long-room regression (fix/readback-shed-keeps-source).
  //
  // The leaked-witness release (41caf7f1e, journal-drain-ack-membership.qnt `release`): a drain
  // acknowledgement owes every closed membership witness its journal leaked, and the next genuine
  // journal mutation sheds it (advanceJournalRetirementMutationControl drops the owed list,
  // clearCompletedMembership drops each owed header's witness). The creator's journal leaks witnesses
  // in play, so its reopen acknowledgement owes them, and the creator's first move after the reopen is
  // that genuine mutation.
  //
  // The creator's ordinary issuance source is captured (primed) at the reopen, over the journal as it
  // is then: the control with its owed list and the owed headers with their witness. Each later
  // ordinary quote re-acquires a fresh proof and requires the present journal to CORRESPOND to the
  // source: the control equal but for a grown revision, and every closed frame byte-exact (only the
  // current scope's header and its new rows may differ; an accepted append the source itself served
  // is followed through its pending geometry). A miss drops the source and re-primes it without
  // readiness, so every later quote until the next lifecycle boundary is the cold recovery census.
  //
  // Root cause: the correspondence did not know the shed. The first move's quote hits, its append sheds
  // the owed witnesses, and the next quote finds a control without the owed list and headers without
  // their witness: a "foreign" change, so the source is lost and the creator goes cold.
  //
  // Abstraction: one leaked closed scope and the creator's current scope.
  //   owed, witness - the present journal: the control owes the scope; its header keeps the witness.
  //   rows          - accepted rows of the current scope (only the creator's own quotes append here).
  //   src           - the source's captured journal: owed, witness, rows (rows follow each accepted
  //                   append the source served, as the pending geometry does).
  //   acked         - the reopen acknowledgement has run (it owes the leak, then primes the source).
  //   cold          - an ordinary quote fell back to the cold census with no foreign change.
  //   foreign       - a journal change the source did not serve (an append through another path)
  //                   happened since the source was primed; only then may a quote miss.
  //
  // Modes:
  //   follows - the fix: the correspondence compares the source's journal after the shed a genuine
  //             mutation makes (creatorOrdinaryJournalShedScopes: the present control owes nothing
  //             while the source's owed; the control without its owed list, those headers through
  //             journalRetirementShedRows), everything else exactly as before.
  //   release - the acknowledgement owes the leaked witness (41caf7f1e). Without it nothing is owed,
  //             nothing is shed, and the source never misses, but the witness stays for good.
  //
  // Properties:
  //   sourceKept - no ordinary quote falls back to the cold census without a foreign change.
  //   released   - once the creator has moved after the acknowledgement, the leaked witness is gone
  //                and nothing is owed (the leaked-witness release still happens).
  //   noForeign  - a source that corresponds never hides a real difference: whenever the source is
  //                accepted, the present journal is the source's own after at most the shed.
  //
  // Inits (quint run, quint verify):
  //   initPreFix    - release without follows (fd7b67a7e, c6 d27e3091f): violates sourceKept (the
  //                   second move after the reopen goes cold).
  //   initNoRelease - follows without release (the code before 41caf7f1e): violates released.
  //   init          - the fix (release and follows): every property holds.
  //   initLax       - mutant, the correspondence accepts any control that no longer owes (it skips
  //                   the frame comparison): violates noForeign (a foreign append passes as the shed).
  type Mode = { follows: bool, release: bool, lax: bool }
  type Journal = { owed: bool, witness: bool, rows: int }

  var mode: Mode
  var j: Journal
  var src: Journal
  var primed: bool
  var acked: bool
  var moves: int
  var cold: bool
  var foreign: bool
  var hiddenDiff: bool

  // The leaked state before the reopen: the witness is present, drained, and nothing owes it.
  pure val LEAKED: Journal = { owed: false, witness: true, rows: 0 }

  action startWith(m: Mode): bool = all {
    mode' = m, j' = LEAKED, src' = LEAKED, primed' = false, acked' = false, moves' = 0, cold' = false,
    foreign' = false, hiddenDiff' = false,
  }
  action init = startWith({ follows: true, release: true, lax: false })
  action initPreFix = startWith({ follows: false, release: true, lax: false })
  action initNoRelease = startWith({ follows: true, release: false, lax: false })
  action initLax = startWith({ follows: true, release: true, lax: true })

  // What a genuine mutation leaves of a journal: no owed list, no owed header's witness.
  pure def shedOf(x: Journal): Journal = { ...x, owed: false, witness: x.witness and not(x.owed) }

  // The fresh proof's correspondence between the source and the present journal.
  pure def corresponds(m: Mode, s: Journal, x: Journal): bool = or {
    // Mutant: any present control that owes nothing passes once the source owed (rows unchecked).
    and { m.lax, s.owed, not(x.owed) },
    and {
      s.rows == x.rows,
      or {
        s == x,
        and { m.follows, s.owed, not(x.owed), shedOf(s) == x },
      },
    },
  }

  // The reopen: the acknowledgement (owes the leak with `release`, image unchanged), then the
  // source is primed over the journal as it now is.
  action reopen = all {
    not(acked),
    val after = { ...j, owed: j.owed or (mode.release and j.witness) }
    all {
      j' = after, src' = after, primed' = true, acked' = true, foreign' = false,
      mode' = mode, moves' = moves, cold' = cold, hiddenDiff' = hiddenDiff,
    },
  }

  // One ordinary quote and its accepted append (a creator move or a received Writer move): a
  // genuine mutation, so it sheds what the control owes.
  action move = all {
    primed,
    val hit = corresponds(mode, src, j)
    val after = { ...shedOf(j), rows: j.rows + 1 }
    all {
      j' = after,
      // A hit follows the accepted append (the pending geometry); a miss re-primes without readiness,
      // which is the cold census; the re-primed source corresponds again from here (but stays cold).
      src' = if (hit) { ...src, rows: src.rows + 1 } else after,
      cold' = (cold or (not(hit) and not(foreign))),
      foreign' = (foreign and hit),
      // A hit must never accept a present journal that is not the source's own after the shed.
      hiddenDiff' = (hiddenDiff or (hit and (foreign or not(src == j or shedOf(src) == j)))),
      primed' = primed, acked' = acked, mode' = mode, moves' = moves + 1,
    },
  }

  // A journal mutation the source did not serve: it appends (and, being genuine, sheds what is owed).
  action foreignAppend = all {
    primed, moves < 3,
    j' = { ...shedOf(j), rows: j.rows + 1 }, foreign' = true,
    src' = src, primed' = primed, acked' = acked, mode' = mode, moves' = moves, cold' = cold,
    hiddenDiff' = hiddenDiff,
  }

  action step = any { reopen, move, foreignAppend }

  val sourceKept = not(cold)
  val released = (acked and moves > 0) implies not(j.owed or j.witness)
  val noForeign = not(hiddenDiff)
  val safety = and { sourceKept, released, noForeign }
  // The code before 41caf7f1e never sheds the leak: the witness stays (released is not claimed).
  val keepSafety = and { sourceKept, noForeign }
  // A run reaches the second move after the reopen (the move the pre-fix code takes cold).
  val secondMove = moves >= 2

  // The c6 trace: the reopen owes the leak, the first move hits and sheds, the second goes cold.
  run preFixGoesColdTest = initPreFix.then(reopen).then(move)
    .then(all { assert(not(cold) and not(j.owed) and not(j.witness) and src.owed), move })
    .then(all { assert(cold and not(sourceKept)), j' = j, src' = src, primed' = primed, acked' = acked,
                mode' = mode, moves' = moves, cold' = cold, foreign' = foreign, hiddenDiff' = hiddenDiff })
  // The fix: the same moves stay incremental, and the leaked witness is released by the first.
  run fixKeepsSourceTest = init.then(reopen).then(move).then(move).then(move)
    .then(all { assert(safety and not(j.witness) and moves == 3), j' = j, src' = src, primed' = primed,
                acked' = acked, mode' = mode, moves' = moves, cold' = cold, foreign' = foreign, hiddenDiff' = hiddenDiff })
  // Without the release nothing is shed: the source is kept but the witness stays.
  run noReleaseKeepsWitnessTest = initNoRelease.then(reopen).then(move).then(move)
    .then(all { assert(keepSafety and j.witness and not(released)), j' = j, src' = src, primed' = primed,
                acked' = acked, mode' = mode, moves' = moves, cold' = cold, foreign' = foreign, hiddenDiff' = hiddenDiff })
}
