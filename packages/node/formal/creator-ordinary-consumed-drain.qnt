// -*- mode: Bluespec; -*-
// The creator's ordinary source across a consumed journal drain (delta program A1b, decision row 130;
// packages/node/src/internal/creator-closed-rollback-data.ts acquireCreatorOrdinaryIssuanceMaintenanceProof,
// creatorOrdinaryJournalConsumedDrain; packages/live-journal/src/retirement.ts
// acknowledgeJournalRetirementDrainControl, advanceJournalRetirementMutationControl).
//
// A split ordinary lull (row 118) runs a journal drain across its steps, and moves are admitted between
// the steps. A readiness capture between steps sees the drain held: complete (its cursor at the end),
// not yet acknowledged. The first genuine mutation after it consumes the drain: the drain record and the
// owed list go, and the witnesses of the drain's prefix scopes and the owed scopes are shed
// (journalRetirementMutationShedScopes); or an acknowledgement first makes the prefix scopes (and any
// leaked witness) owed, and the mutation sheds those. Before this slice, a source captured with a drain compared the
// journal for exact equality ("an ordinary append cannot run mid-drain"), so every move after the
// first in that step took the full (cold) composition.
//
// The fix: when the source's drain is complete (its cursor at the end of its plan, read from the decoded
// native control) and the present control has none, the source accepts exactly the controls
// live-journal's own transitions produce from the source's control: the mutation, or the
// acknowledgement (over the source's own rows) then the mutation, each with its own shed scopes. The old
// headers must equal the source's in that shed form, old rows must survive, and new rows are
// authenticated as before. Anything else (a drain still running, an acknowledgement not yet followed by
// a mutation, any other change) keeps the original refusal: the move re-primes, as before.
//
// Abstraction: old scopes 1..3; the drain's prefix scopes are {1, 2}; scope 3 is retained. A header
// keeps its closed-membership witness until a mutation sheds it. Scope 3 may be a leaked witness (an
// empty header that still holds it, `leak`): the acknowledgement over the image's rows makes it owed
// too. `completed` stands for the rest of the control (the retirement decision). `intact` tracks
// whether the old rows outside the drain plan survived since the capture; the plan's own items are
// covered by the cursor (in the code the byte-exact old-row comparison also covers them, so the cursor
// check is defense in depth). `genuine` (the specification) holds when the present journal is one the
// capture reaches by acknowledgement and mutation alone, derived from the transitions with the real
// cursor and the image's own rows; `acked` marks an acknowledgement not yet followed by a mutation.
//
// Modes:
//   fix        - the consumed-drain candidates above, each with its exact shed scopes.
//   incomplete - BROKEN: the candidates are derived without the cursor check (a source captured while
//                the drain still ran accepts the drained journal).
//   ackRows    - BROKEN: the acknowledgement is derived over rows other than the source's (none), so a
//                leaked witness is not owed (violates ordinary: the genuine shed of scope 3 refuses).
//   exact      - pre-fix: a source captured with a drain requires the exact control and headers
//                (violates ordinary: the genuine first mutation already refuses).
//   anyControl - BROKEN: accepts any drain-free control at a higher revision (ignores the decision).
//   overShed   - BROKEN: the old headers need only have shed at least the transition's scopes (a foreign
//                shed of the retained scope's witness passes).
//   priorShed  - BROKEN: a mutation sheds only the owed list (the shed rule for a source with no drain),
//                not the held drain's prefix scopes (violates ordinary: the genuine first mutation refuses).
module creatorOrdinaryConsumedDrain {
  pure val OLD = Set(1, 2, 3)
  pure val PREFIX = Set(1, 2)
  pure val MAX_REV = 6

  type Control = {drain: str, owed: Set[int], completed: int, rev: int}
  type Seed = {present: bool, control: Control, witness: Set[int], rows: int}
  type Candidate = {control: Control, shed: Set[int]}

  var mode: str
  var control: Control
  var witness: Set[int]
  var rows: int
  var seed: Seed
  var intact: bool
  var quoted: bool
  var accepted: bool
  var leak: bool
  var acked: bool

  pure val START: Control = {drain: "running", owed: Set(), completed: 0, rev: 0}
  pure val NO_SEED: Seed = {present: false, control: START, witness: Set(), rows: 0}

  // live-journal's transitions (the actual control functions).
  pure def ack(c: Control, leaked: bool): Control =
    {drain: "none", owed: c.owed.union(PREFIX).union(if (leaked) Set(3) else Set()), completed: c.completed, rev: c.rev + 1}
  pure def mutate(c: Control): Control = {drain: "none", owed: Set(), completed: c.completed, rev: c.rev + 1}
  // journalRetirementMutationShedScopes: a held drain's prefix scopes and the owed list.
  pure def mutationShed(c: Control): Set[int] = c.owed.union(if (c.drain == "none") Set() else PREFIX)

  // The candidate present controls (and their shed scopes) the source accepts in each mode.
  pure def candidates(m: str, c: Control, leaked: bool): Set[Candidate] = {
    val k = if (m == "incomplete" and c.drain == "running") {...c, drain: "complete"} else c
    val acked = ack(k, if (m == "ackRows") false else leaked)
    if (k.drain == "complete" and m != "exact")
      Set({control: k, shed: Set()},
        {control: mutate(k), shed: if (m == "priorShed") k.owed else mutationShed(k)},
        {control: mutate(acked), shed: mutationShed(acked)})
    else if (c.drain == "none")
      // The existing shed rule: a mutation sheds the source's owed scopes.
      Set({control: c, shed: Set()}, {control: mutate(c), shed: mutationShed(c)})
    else Set({control: c, shed: Set()})
  }

  pure def sameControl(m: str, present: Control, expected: Control): bool =
    if (m == "anyControl" and expected.drain == "none")
      present.drain == "none" and present.owed == expected.owed and present.rev >= expected.rev
    else
      present.drain == expected.drain and present.owed == expected.owed and present.completed == expected.completed and
        present.rev >= expected.rev

  pure def accepts(m: str, s: Seed, present: Control, presentWitness: Set[int], presentRows: int, rowsIntact: bool, leaked: bool): bool =
    rowsIntact and presentRows >= s.rows and
      // A drain still in the source and in the present journal compares exactly (rows included).
      (if (s.control.drain != "none" and present.drain != "none") present == s.control and presentWitness == s.witness and presentRows == s.rows
       else candidates(m, s.control, leaked).exists(k => sameControl(m, present, k.control) and
         (if (m == "overShed") presentWitness.subseteq(s.witness.exclude(k.shed)) else presentWitness == s.witness.exclude(k.shed))))

  action initMode(m: str): bool = {
    nondet leaked = Set(true, false).oneOf()
    all {
      mode' = m, control' = START, witness' = OLD, rows' = 0, seed' = NO_SEED, intact' = true,
      quoted' = false, accepted' = false, leak' = leaked, acked' = false,
    }
  }
  action initWith(m: str, leaked: bool): bool = all {
    mode' = m, control' = START, witness' = OLD, rows' = 0, seed' = NO_SEED, intact' = true,
    quoted' = false, accepted' = false, leak' = leaked, acked' = false,
  }
  action initLeak(m: str): bool = initWith(m, true)
  action initNoLeak(m: str): bool = initWith(m, false)
  action init = initMode("fix")
  action initExact = initMode("exact")
  action initAnyControl = initMode("anyControl")
  action initOverShed = initMode("overShed")
  action initPriorShed = initMode("priorShed")
  action initIncomplete = initMode("incomplete")
  action initAckRows = initMode("ackRows")

  action keepQuote = all { quoted' = false, accepted' = false, leak' = leak }

  // The lull's pass advances the drain to its end (removing the prefix rows a source may hold).
  action drainStep: bool = all {
    control.drain == "running", control.rev < MAX_REV,
    control' = {...control, drain: "complete", rev: control.rev + 1},
   
    mode' = mode, witness' = witness, rows' = rows, seed' = seed, intact' = intact, acked' = acked, keepQuote,
  }
  // A readiness capture between steps.
  action capture: bool = all {
    seed' = {present: true, control: control, witness: witness, rows: rows}, intact' = true, acked' = false,
    mode' = mode, control' = control, witness' = witness, rows' = rows, keepQuote,
  }
  // The acknowledgement of a completed drain.
  action acknowledge: bool = all {
    control.drain == "complete", control.rev < MAX_REV,
    control' = ack(control, leak), acked' = true,
    mode' = mode, witness' = witness, rows' = rows, seed' = seed, intact' = intact, keepQuote,
  }
  // A genuine append (allowed once the drain is complete): sheds the owed scopes' witnesses.
  action appendMove: bool = all {
    control.drain != "running", control.rev < MAX_REV, rows < 3,
    control' = mutate(control), witness' = witness.exclude(mutationShed(control)), rows' = rows + 1, acked' = false,
    mode' = mode, seed' = seed, intact' = intact, keepQuote,
  }
  // Foreign changes: another decision, or a shed the transitions did not make.
  action foreignDecision: bool = all {
    control.rev < MAX_REV,
    control' = {...control, completed: control.completed + 1, rev: control.rev + 1},
   
    mode' = mode, witness' = witness, rows' = rows, seed' = seed, intact' = intact, acked' = acked, keepQuote,
  }
  action foreignShed(s: int): bool = all {
    witness.contains(s), control.rev < MAX_REV,
    witness' = witness.exclude(Set(s)), control' = {...control, rev: control.rev + 1},
   
    mode' = mode, rows' = rows, seed' = seed, intact' = intact, acked' = acked, keepQuote,
  }
  // An ordinary quote acquires the source against the present journal.
  action quote: bool = all {
    seed.present,
    quoted' = true, accepted' = accepts(mode, seed, control, witness, rows, intact, leak),
    mode' = mode, control' = control, witness' = witness, rows' = rows, seed' = seed, intact' = intact,
    leak' = leak, acked' = acked,
  }

  action step = {
    nondet s = OLD.oneOf()
    any { drainStep, capture, acknowledge, appendMove, foreignDecision, foreignShed(s), quote }
  }

  // The specification, from live-journal's transitions with the real cursor and the image's own rows:
  // the journals a source's capture reaches by acknowledgement and mutation alone.
  pure def reached(s: Seed, present: Control, presentWitness: Set[int], presentRows: int, rowsIntact: bool, leaked: bool): bool = {
    val c = s.control
    val results: Set[Candidate] =
      if (c.drain == "running") Set({control: c, shed: Set()})
      else if (c.drain == "complete") Set({control: c, shed: Set()}, {control: mutate(c), shed: mutationShed(c)},
        {control: ack(c, leaked), shed: Set()}, {control: mutate(ack(c, leaked)), shed: mutationShed(ack(c, leaked))})
      else Set({control: c, shed: Set()}, {control: mutate(c), shed: mutationShed(c)})
    rowsIntact and presentRows >= s.rows and (c.drain != "running" or presentRows == s.rows) and
      results.exists(r => present.drain == r.control.drain and present.owed == r.control.owed and
        present.completed == r.control.completed and present.rev >= r.control.rev and presentWitness == s.witness.exclude(r.shed))
  }
  val genuine = seed.present and reached(seed, control, witness, rows, intact, leak)
  // The source accepts only a journal its own capture reaches by acknowledgement and mutation.
  val safety = (quoted and accepted) implies genuine
  // The delta: a source reached only by those transitions is accepted (the move takes the ordinary path),
  // except right after an acknowledgement no mutation has followed yet (that quote re-primes, as before).
  val ordinary = (quoted and genuine and not(acked)) implies accepted
  // Witnesses (violated in simulation: reachable).
  val reachedConsumedQuote = not(quoted and accepted and mode == "fix" and seed.control.drain == "complete" and control.drain == "none")
  val reachedAckThenAppend = not(quoted and accepted and mode == "fix" and seed.control.drain == "complete" and
    control.rev >= seed.control.rev + 2 and witness != seed.witness)

  run fixFirstAppendTest =
    init.then(drainStep).then(capture).then(appendMove).then(quote).expect(accepted and safety and ordinary)
  run fixAckThenAppendsTest =
    initLeak("fix").then(drainStep).then(capture).then(acknowledge).then(appendMove).then(appendMove).then(quote)
      .expect(accepted and witness == Set() and safety)
  run fixAckAloneRefusedTest =
    init.then(drainStep).then(capture).then(acknowledge).then(quote).expect(not(accepted) and safety and ordinary)
  run fixRunningDrainRefusedTest =
    init.then(capture).then(drainStep).then(appendMove).then(quote).expect(not(accepted) and safety)
  run incompleteAcceptsADrainThatRanAfterTheCaptureTest =
    initIncomplete.then(capture).then(drainStep).then(appendMove).then(quote).expect(not(safety))
  run ackRowsMissesTheLeakedWitnessTest =
    initLeak("ackRows").then(drainStep).then(capture).then(acknowledge).then(appendMove).then(quote).expect(not(ordinary))
  run fixForeignDecisionRefusedTest =
    init.then(drainStep).then(capture).then(appendMove).then(foreignDecision).then(quote).expect(not(accepted))
  run fixForeignShedRefusedTest =
    initNoLeak("fix").then(drainStep).then(capture).then(acknowledge).then(appendMove).then(foreignShed(3)).then(quote).expect(not(accepted))
  run exactRefusesTheFirstAppendTest =
    initExact.then(drainStep).then(capture).then(appendMove).then(quote).expect(not(ordinary))
  run anyControlAcceptsAForeignDecisionTest =
    initAnyControl.then(drainStep).then(capture).then(appendMove).then(foreignDecision).then(quote).expect(not(safety))
  run overShedAcceptsAForeignShedTest =
    initNoLeak("overShed").then(drainStep).then(capture).then(appendMove).then(foreignShed(3)).then(quote).expect(not(safety))
  run priorShedRefusesTheFirstAppendTest =
    initPriorShed.then(drainStep).then(capture).then(appendMove).then(quote).expect(not(ordinary))
}
