module journalDrainAckMembership {
  // Track 50, rejoin leak (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md).
  //
  // A closed journal scope keeps its closed membership witness (closed_membership_bytes) while a
  // consumer of that epoch's completion still needs it. Once its last consumer is gone, a turnover
  // drains the scope's accepted entries (a drain plan prefix) and the completed drain's prefix
  // headers shed the witness. Two turnovers reach the same completed drain:
  //   - an install's received turnover leaves the completed drain in the control; the install's
  //     next genuine journal mutation (an append or a membership write) advances the control and,
  //     in that advance, sheds every completed prefix header's witness (advanceJournalMutation);
  //   - a member lull's settling passes acknowledge the completed drain instead
  //     (acknowledgeCompletedDrain), which advances the control and drops the drain record, so a
  //     further pass decides afresh on the drained journal (it releases the member's own issued
  //     rows of the drained scope in this epoch).
  // The acknowledgement sheds nothing, so with the drain record gone and the scope's entries already
  // drained, no later plan names the scope and its witness stays for good (the root cause).
  //
  // The acknowledgement must also keep the journal image: it is the terminal step of the completed
  // workflow, and a further pass under the same stored source requires the journal image to equal
  // the source's (installClosedRetirementSource journalNative, checkSourceImage). Shedding in the
  // acknowledgement (7999dc875, reverted in 7d77e9c0a) broke that: floor-stale, rooms stopped.
  //
  // Abstraction: one closed scope, one step per epoch. In each epoch the member lull's settle passes
  // and the install (its turnover, then its genuine mutations) both run, in either order. The last
  // consumer may go at the start of any epoch.
  //   gone   - the completion's last consumer is gone.
  //   rows   - the scope still holds accepted entries (only then can a drain plan name it).
  //   drain  - the control holds a completed drain (an active drain is not observable between
  //            turnovers: each turnover drains to completion).
  //   owed   - candidate B only: the control keeps the completed prefixes the next mutation sheds.
  //   member - the witness is present.
  //
  // Properties:
  //   released          - once the consumer is gone, the witness is gone within K epochs, whatever
  //                       order the settle passes and the install run in.
  //   noEarly           - the witness is never shed while a consumer still needs it.
  //   ackKeepsImage     - no acknowledgement changes the journal image.
  //   noExtraHold       - the settle passes never leave their completed drain unacknowledged (the
  //                       member's own issued rows of a drained scope are released in that epoch).
  //   drainIntact       - while the control holds a completed drain, its prefix headers keep the
  //                       bytes they had when it completed: a pass reconstructs the drain's source
  //                       from the residual frames plus the plan's retired items, and that image must
  //                       equal the plan's sourceImage (deriveDrainSource), and the plan carries no
  //                       header witness.
  //
  // Inits (expected; quint run and quint verify):
  //   initCurrent  - the code before candidate B: violates released (the lull acknowledges first).
  //   initAckSheds - rejected (7999dc875): the acknowledgement sheds: violates ackKeepsImage.
  //   initDrainSheds  - candidate A: the drain's completing batch sheds its prefix headers' witness
  //                     (in the residual image the acknowledgement keeps): violates drainIntact.
  //   initOwed     - candidate B (landed): the acknowledgement keeps the completed prefixes in the
  //                  control (owedScopes) and the next genuine mutation sheds them: every property holds.
  //                  The owed list's bound (7, LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX: beginDrain refuses
  //                  a drain whose acknowledgement would owe more) and a record written before B (it owes
  //                  nothing and releases on its next mutation) are TS-tested on both native journals
  //                  (tests/journal-drain-ack-owed.test.ts), not modelled here: one scope.
  //   initAckDefers - candidate C: settle passes skip the acknowledgement while a completed prefix
  //                   holds a witness: violates noExtraHold.
  //   initEager    - mutant, a lull sheds the witness without a completed drain: violates noEarly.
  pure val K = 2

  type Mode = { ackSheds: bool, drainSheds: bool, owe: bool, ackDefers: bool, eager: bool }
  pure val CURRENT: Mode = { ackSheds: false, drainSheds: false, owe: false, ackDefers: false, eager: false }

  type S = { gone: bool, rows: bool, drain: bool, owed: bool, member: bool, ackChanged: bool, held: bool,
             broken: bool }

  var mode: Mode
  var s: S
  var epochs: int

  action start(m: Mode): bool = all {
    mode' = m,
    s' = { gone: false, rows: true, drain: false, owed: false, member: true, ackChanged: false, held: false,
           broken: false },
    epochs' = 0,
  }
  action initCurrent = start(CURRENT)
  action initAckSheds = start({ ...CURRENT, ackSheds: true })
  action initDrainSheds = start({ ...CURRENT, drainSheds: true })
  action initOwed = start({ ...CURRENT, owe: true })
  action initAckDefers = start({ ...CURRENT, ackDefers: true })
  action initEager = start({ ...CURRENT, eager: true })

  // A turnover drains a collectible scope to completion (candidate A sheds in that batch).
  pure def drainStep(m: Mode, x: S): S =
    // A completed drain the control still holds whose prefix header already changed: every pass
    // until the acknowledgement or the next mutation rebuilds its source from that header (sticky).
    if (x.gone and x.rows) { ...x, rows: false, drain: true, broken: x.broken or (m.drainSheds and x.member),
                             member: if (m.drainSheds) false else x.member }
    else x

  // The member lull's settle passes: drain, then acknowledge the completed drain.
  pure def lull(m: Mode, x: S): S = {
    val d = drainStep(m, x)
    val eager = if (m.eager) { ...d, member: false } else d
    if (not(eager.drain)) eager
    else if (m.ackDefers and eager.member) { ...eager, held: true }
    else if (m.ackSheds) { ...eager, drain: false, member: false, ackChanged: eager.ackChanged or eager.member }
    else if (m.owe) { ...eager, drain: false, owed: eager.owed or eager.member }
    else { ...eager, drain: false }
  }

  // The install: its turnover drains (and leaves the completed drain), then its genuine mutation
  // advances the control, shedding a completed drain's prefix headers (and, B, the owed ones).
  pure def install(m: Mode, x: S): S = {
    val d = drainStep(m, x)
    if (d.drain or d.owed) { ...d, drain: false, owed: false, member: false } else d
  }

  action epoch = {
    nondet goes = Set(true, false).oneOf()
    nondet lullFirst = Set(true, false).oneOf()
    val x = { ...s, gone: s.gone or goes }
    val after = if (lullFirst) install(mode, lull(mode, x)) else lull(mode, install(mode, x))
    all {
      s' = after,
      epochs' = if (x.gone) epochs + 1 else epochs,
      mode' = mode,
    }
  }

  action step = epoch

  val released = (s.gone and epochs > K) implies not(s.member)
  val noEarly = not(s.member) implies s.gone
  val ackKeepsImage = not(s.ackChanged)
  val noExtraHold = not(s.held)
  val drainIntact = not(s.broken)
  val safety = and { released, noEarly, ackKeepsImage, noExtraHold, drainIntact }
}
