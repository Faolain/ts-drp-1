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
  //
  // Leaked witnesses (fix/browser-readback-fence, item 2). A store whose acknowledgement was written
  // before B kept the witness of a drained scope and owes nothing, so no later plan or owed list names
  // it (initLegacy: gone, no rows, witness present, nothing owed). Releasing it needs another scope's
  // drain: `other` is another closed scope whose entries a turnover drains (its consumer goes at the
  // start of any epoch); `mine` says the completed drain's plan names this scope. With `release`, an
  // acknowledgement also owes every leaked witness it finds in the journal image: the header keeps its
  // witness, no rows and a next sequence above zero (here: gone, not rows, member), and the completed
  // checkpoint refuses it. The next genuine mutation sheds it as any owed scope.
  //   ackReleases - no acknowledgement leaves a leaked witness un-owed.
  //   initLegacy        - B as landed, from the leaked state: violates ackReleases.
  //   initLegacyRelease - B plus the release, from the leaked state: ackReleases, noEarly,
  //                       ackKeepsImage, noExtraHold and drainIntact hold (released is not claimed: an
  //                       acknowledgement needs another drain and a lull that runs before the install).
  //   initOwedRelease   - B plus the release from the start: every property holds.
  pure val K = 2

  type Mode = { ackSheds: bool, drainSheds: bool, owe: bool, ackDefers: bool, eager: bool, release: bool }
  pure val CURRENT: Mode = { ackSheds: false, drainSheds: false, owe: false, ackDefers: false, eager: false,
                             release: false }

  type S = { gone: bool, rows: bool, drain: bool, owed: bool, member: bool, ackChanged: bool, held: bool,
             broken: bool, other: bool, mine: bool, leakAcked: bool }

  var mode: Mode
  var s: S
  var epochs: int

  pure val FRESH: S = { gone: false, rows: true, drain: false, owed: false, member: true, ackChanged: false,
                        held: false, broken: false, other: false, mine: false, leakAcked: false }
  action startFrom(m: Mode, x: S): bool = all { mode' = m, s' = x, epochs' = 0 }
  action start(m: Mode): bool = startFrom(m, FRESH)
  action initCurrent = start(CURRENT)
  action initAckSheds = start({ ...CURRENT, ackSheds: true })
  action initDrainSheds = start({ ...CURRENT, drainSheds: true })
  action initOwed = start({ ...CURRENT, owe: true })
  action initAckDefers = start({ ...CURRENT, ackDefers: true })
  action initEager = start({ ...CURRENT, eager: true })
  pure val LEAKED: S = { ...FRESH, gone: true, rows: false }
  action initLegacy = startFrom({ ...CURRENT, owe: true }, LEAKED)
  action initLegacyRelease = startFrom({ ...CURRENT, owe: true, release: true }, LEAKED)
  action initOwedRelease = start({ ...CURRENT, owe: true, release: true })

  // This scope's witness, drained and named by nothing (no completed plan names it, nothing owes it).
  pure def leaked(x: S): bool = x.gone and not(x.rows) and x.member and not(x.owed) and not(x.drain and x.mine)

  // A turnover drains a collectible scope to completion (candidate A sheds in that batch).
  pure def drainStep(m: Mode, x: S): S =
    // A completed drain the control still holds whose prefix header already changed: every pass
    // until the acknowledgement or the next mutation rebuilds its source from that header (sticky).
    if (x.gone and x.rows) { ...x, rows: false, drain: true, mine: true, other: false,
                             broken: x.broken or (m.drainSheds and x.member),
                             member: if (m.drainSheds) false else x.member }
    // Another scope's entries only: a completed drain whose plan does not name this scope.
    else if (x.other and not(x.drain)) { ...x, other: false, drain: true, mine: false }
    else x

  // The acknowledgement: the drain record goes; B owes the plan's scope; the release owes a leak.
  pure def acknowledge(m: Mode, x: S): S = {
    val owesMine = m.owe and x.mine and x.member
    val owesLeak = m.release and leaked(x)
    val after = { ...x, drain: false, mine: false, owed: x.owed or owesMine or owesLeak }
    { ...after, leakAcked: x.leakAcked or leaked(after) }
  }

  // The member lull's settle passes: drain, then acknowledge the completed drain.
  pure def lull(m: Mode, x: S): S = {
    val d = drainStep(m, x)
    val eager = if (m.eager) { ...d, member: false } else d
    if (not(eager.drain)) eager
    else if (m.ackDefers and eager.member and eager.mine) { ...eager, held: true }
    else if (m.ackSheds and eager.mine) { ...eager, drain: false, mine: false, member: false,
                                          ackChanged: eager.ackChanged or eager.member }
    else acknowledge(m, eager)
  }

  // The install: its turnover drains (and leaves the completed drain), then its genuine mutation
  // advances the control, shedding a completed drain's prefix headers (and, B, the owed ones).
  pure def install(m: Mode, x: S): S = {
    val d = drainStep(m, x)
    if (d.drain or d.owed)
      { ...d, drain: false, mine: false, owed: false, member: d.member and not((d.drain and d.mine) or d.owed) }
    else d
  }

  action epoch = {
    nondet goes = Set(true, false).oneOf()
    nondet lullFirst = Set(true, false).oneOf()
    nondet otherGoes = Set(true, false).oneOf()
    val x = { ...s, gone: s.gone or goes, other: s.other or otherGoes }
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
  val ackReleases = not(s.leakAcked)
  val safety = and { released, noEarly, ackKeepsImage, noExtraHold, drainIntact, ackReleases }
  val legacySafety = and { noEarly, ackKeepsImage, noExtraHold, drainIntact, ackReleases }

  // The leak, an epoch in which another scope drains and the lull runs first, then the next epoch's install.
  run legacyLeakKeptTest = initLegacy.then(all { s' = lull(mode, { ...s, other: true }), mode' = mode, epochs' = epochs })
    .then(all { assert(s.member and not(s.owed) and not(ackReleases)), s' = s, mode' = mode, epochs' = epochs })
  run legacyReleaseTest = initLegacyRelease.then(all { s' = lull(mode, { ...s, other: true }), mode' = mode, epochs' = epochs })
    .then(all { assert(s.owed and ackReleases), s' = install(mode, s), mode' = mode, epochs' = epochs })
    .then(all { assert(not(s.member) and not(s.owed) and legacySafety), s' = s, mode' = mode, epochs' = epochs })
  // A witness still needed (consumer present) is never owed by the release.
  run releaseKeepsNeededTest = initOwedRelease.then(all { s' = lull(mode, { ...s, other: true }), mode' = mode, epochs' = epochs })
    .then(all { assert(s.member and not(s.owed) and safety), s' = s, mode' = mode, epochs' = epochs })
}
