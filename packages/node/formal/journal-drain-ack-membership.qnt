module journalDrainAckMembership {
  // Track 50, rejoin leak (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md).
  //
  // A closed journal scope keeps its closed membership witness (closed_membership_bytes) while a
  // consumer of that epoch's completion still needs it. Once its last consumer is gone, a turnover
  // drains the scope's accepted entries (a drain plan prefix), and the completed drain's prefix
  // headers shed the witness. Two turnovers reach the same completed drain:
  //   - an install's received turnover leaves the completed drain in the control; the install's
  //     next genuine journal mutation (an append or a membership write) advances the control and,
  //     in that advance, sheds every completed prefix header's witness (advanceJournalMutation);
  //   - a member lull's settling passes acknowledge the completed drain instead
  //     (acknowledgeCompletedDrain), which advances the control and drops the drain record.
  // Before the fix the acknowledgement shed nothing. With the drain record gone and the scope's
  // entries already drained, no later plan names the scope, so its witness stayed for good.
  //
  // Abstraction: one closed scope. A round is one lull or one install (in any order, any number).
  //   gone   - the completion's last consumer is gone (it may happen at any time, once).
  //   rows   - the scope still holds accepted entries (only then can a drain plan name it).
  //   drain  - the control's drain record: "none" or "complete" (a turnover drains to completion
  //            within its own round, so an active drain is not observable between rounds).
  //   member - the witness is present.
  //
  // Properties:
  //   released  - once the consumer is gone, the witness is gone within K rounds, whatever order
  //               the lull's settle passes and the install's turnover run in.
  //   noEarly   - the witness is never shed while a consumer still needs it.
  //
  // Inits (expected):
  //   init           - the fix (the acknowledgement sheds, as the append's advance does): holds.
  //   initUnfixed    - before the fix: violates released (a lull acknowledges first).
  //   initNoAppend   - mutant, an append's advance sheds nothing: violates released.
  //   initEager      - mutant, a lull sheds the witness without a completed drain: violates noEarly.
  //   ackWitness is violated under init (a lull acknowledgement that sheds is reachable).
  pure val K = 2

  type Mode = { ackSheds: bool, appendSheds: bool, eager: bool }
  pure val FIX: Mode = { ackSheds: true, appendSheds: true, eager: false }

  var mode: Mode
  var gone: bool
  var rows: bool
  var drain: str
  var member: bool
  var rounds: int
  var ackShed: bool

  action start(m: Mode): bool = all {
    mode' = m,
    gone' = false,
    rows' = true,
    drain' = "none",
    member' = true,
    rounds' = 0,
    ackShed' = false,
  }
  action init = start(FIX)
  action initUnfixed = start({ ...FIX, ackSheds: false })
  action initNoAppend = start({ ...FIX, appendSheds: false })
  action initEager = start({ ...FIX, eager: true })

  // Rounds counted from the moment the last consumer is gone.
  pure def nextRounds(g: bool, r: int): int = if (g) r + 1 else r

  action consumerGone = all {
    not(gone),
    gone' = true,
    rows' = rows, drain' = drain, member' = member, rounds' = rounds, mode' = mode, ackShed' = ackShed,
  }

  // A member lull: its settling passes drain a collectible scope to completion, then acknowledge
  // any completed drain (the drain record leaves the control).
  action lull = {
    val drains = gone and rows
    val completed = drains or drain == "complete"
    all {
      rows' = if (drains) false else rows,
      drain' = "none",
      member' = if (mode.eager) false
                else if (completed and mode.ackSheds) false
                else member,
      ackShed' = (ackShed or (completed and mode.ackSheds and member)),
      rounds' = nextRounds(gone, rounds),
      gone' = gone, mode' = mode,
    }
  }

  // An install: its received turnover drains a collectible scope to completion and leaves the
  // completed drain; the install's next genuine mutation advances the control, shedding the
  // completed prefix headers' witness.
  action install = {
    val drains = gone and rows
    val completed = drains or drain == "complete"
    all {
      rows' = if (drains) false else rows,
      drain' = "none",
      member' = if (completed and mode.appendSheds) false else member,
      ackShed' = ackShed,
      rounds' = nextRounds(gone, rounds),
      gone' = gone, mode' = mode,
    }
  }

  action step = any { consumerGone, lull, install }

  val released = (gone and rounds > K) implies not(member)
  val noEarly = not(member) implies gone
  val ackWitness = not(ackShed)
}
