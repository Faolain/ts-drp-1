# Pool turnover off the rollover path in continued play (design)

Status: design, before code. Branch `fix/turnover-off-close`, from `fix/retention-first-maintenance`
15f12c238 (which this track does not change).

## The finding

Grid continued play, app mode, 30 epochs, ABAB (coordinator, bx_33jetwpv; data in
`.logs/realtime-resume-2026-11-10/permove-finish/runs/pmf/phases2/`, `phase-table.py`):

| Run | Windows p50 / p95 / max (ms) | In-close turnovers | Mean turnover (ms) | Seals queued behind a lull |
|---|---|---|---|---|
| A1 (c3 + marks) | 2491 / 6488 / 7862 | 13 of 30 | 3667 | 0 |
| B1 (c3 + 15f12c23 + marks) | 2190 / 9131 / 9476 | 12 of 30 | 3816 | 2 (7507, 7815 ms) |
| A2 | 4041 / 9255 / 9872 | 12 of 31 | 3474 | 4 (6765 to 7982 ms) |
| B2 | 2740 / 3690 / 3737 | 18 of 30 | 2215 | 0 |

## Q1: why the turnover still happens in the close on B

**Trigger.** The close's own capacity trigger: `generations > maxObjectGenerations - 2`
(creator-close.ts, `capacityMaintenance`). In B1, 11 of 12 in-close turnovers report
`capacityMaintenance: true` with 3 of 4 recovery scopes. The other one (e4) is the scope trigger
(4 of 4), the first time the pool fills.

**Parity.** The second close after each lull. Measured on the Node SQLite host
(`.logs/realtime-resume-2026-11-10/verify-poolturn2/`):

- A turnover, inline or in a lull, leaves 5 generations and 2 scopes. The planner drains only down to
  `max - 2` (`classifyClosedGenerationSource`, `roomRetentionGenerationUnits`).
- Every close adds 2 generations and 1 scope (B = 2).
- The close checks the state before it adds its own: the state after the previous close and adoption.

So a turnover buys exactly one clean close: 5 → close (clean) → 7 → close (7 > 5, turns over inline).
The harness runs one explicit maintenance step per iteration and the app's policy usually rolls over
twice per iteration (the policy rollover, then the follow rollover during maintenance). So every
second close turns over inline: closes 6, 9, 11, 13, 15, 17, and any close right after an inline
turnover with no lull in between (e17 → e18).

**Why the scheduled lull did not pre-empt it.** It never ran. The per-epoch scheduled lull
(`recoveryPoolScheduledLull`, Track Z) is opt-in in the SDK. The shipped browser binding turns it on
for every new room (`examples/v3-room/src/index.ts`, `recoveryPoolScheduledLull ?? true`, the owner's
choice of 2026-10-21). The Node continued-play harness opens its sessions through
`creatorDeliveryRoom` with the SDK defaults and does not pass the option. So app mode measured a lull
cadence that no shipped Grid page runs: one lull per two closes. With B = 2, one lull per two closes
cannot keep the turnover out of the close at any drain depth the band allows (Quint below).

**Why A and B are the same.** 15f12c23 changes the room-retention ledger path (the browser room
database). The Node SQLite host runs the bounded passes (`reconcileCreatorBoundedRecoveryMaintenance`),
which 15f12c23 does not touch.

**Why the seal waited about 7.5 s.** The rollover policy can request a seal at any time (move
budget). When it does while the creator's lull runs, the seal is admitted behind the whole lull in the
lifecycle FIFO: every remaining pass, the early-turnover token, and the readiness capture
(`prepareOrdinaryNativeMetadataForReadiness`, `captureCreatorOrdinarySourceWithoutForecast`), which
the waiting close does not use. On bx_33jetwpv a lull takes 5 to 10 s.

**Experiment E1** (my box bx_tkjkk4bt, `diag/tooc-e1-scheduled` = B + the harness passing
`recoveryPoolScheduledLull: true` in app mode only; logs `.logs/realtime-resume-2026-11-10/tooc-e1/`):
30 of 30 windows short, 0 in-close turnovers, 0 seals queued, windows p50 530 / p95 777 / max 784 ms.
27 maintained lulls of 2.2 to 3.3 s. This box is about three times faster than bx_33jetwpv. The time from
a lull's end to the next seal request alternates between about 3000 ms and 440 to 730 ms. The short
one is the follow rollover. On a box where the lull takes 5 to 10 s, that seal lands mid-lull, which is
the queue wait seen in A2 and B1.

## Options considered

1. **Earlier scheduling with a reserve floor (max − 3, 950c80e8).** Rejected, falsified on the box. To
   cover two closes, the lull would need `max - 2 - (N - 1) * B = 3` generations: the three protected
   generations alone (G18), which the band rarely allows. max − 3 covers one close at B = 2. It also
   moves selection below the planner's own `max - 2` rule into a best-effort band, which changes
   classification inputs and pre-close sizing (G21/G22 below). Quint `initReserve` violates
   `noInCloseTurnover`.
2. **Lull slicing ("stepped lull", Track 47).** Shelved there. One continuation per lull and a
   re-prime of about 250 ms make the stepped wait longer than the coupled one. It does not address
   the cadence either.
3. **One lull per close, and pre-emption at safe boundaries (chosen).** Quint `init` (PERCLOSE) is
   the only placement found that keeps every bound and takes the turnover off the rollover path.

## Design

### (a) One lull per close in the continued-play shape

The per-epoch scheduled lull, held behind the export (Track Z, `scheduled-lull-export-order.qnt`),
is the mechanism. The work is the same turnover the close would run, at the same threshold, moved to
right after the adoption. Continued-play app mode opens its sessions with the shipped binding's
default (`recoveryPoolScheduledLull: true`). This is harness fidelity: app mode stands for the Grid
pages, and the pages run with it on.

**Owner decision (flagged, not implemented):** whether the SDK should default
`recoveryPoolScheduledLull` to true on every host (Node included), with `false` as the opt-out. Today a
Node-hosted application that lulls less than once per close keeps one in-close turnover per two
closes. Changing the default changes the lull cadence of every native fixture that drives its own
explicit lulls (Track M, canvas-chat-lull), so it needs the owner's approval.

### (b) A waiting seal pre-empts the lull at a safe boundary

- v3-room counts creator closes that are requested and not yet started (`sealsWaiting`, inside
  `sealEpochNow`), and passes `yieldTo: () => sealsWaiting > 0` to `maintainCreatorRecoveryPool`.
- The lull checks `yieldTo()` at every boundary:
  - before each bounded maintenance pass (`reconcileCreatorBoundedRecoveryMaintenance`, between
    passes, after the previous pass joined its readers and effects);
  - before the ledger decision (one atomic step B; it is never split);
  - before the readiness capture.
- It stops there only when the waiting close would be clean, by exactly the close's own triggers
  (`closeClean`):
  - generations ≤ max − 2;
  - recovery scopes < max;
  - the close's resume rule false (no active intent, no pending reconciliation or reconstruction, and
    a completed control byte-equal to the early-turnover token the lull hands it).
  Never on a resume run (`requireClosedWorkflowCompletion`).
- A pre-empted lull still captures the early-turnover token (one control read), so the close's resume
  rule sees the completion as consumed. It skips the readiness capture and keeps no partial hint. With
  no work done, the prior hint is restored, as for a deferred boundary.
- It returns `{kind: "maintained", preempted: true}`. The session owes the rest: it requests a held
  lull after the next adoption. That lull is held like the scheduled one: the export goes ahead, and
  every other admission requests it first. With the scheduled lull on, that epoch's scheduled lull is
  the owed one.

**The bounded slice.** From a seal's request, the seal waits for at most:

- the lull step already in flight (one bounded pass, or the capture if it had started); and
- the passes the close would otherwise run inline to become clean.

It never waits for a pass, a ledger decision or a capture that starts while it waits and the close
is already clean. That is the model's `noSealWaits`.

### (c) Observation

Observation only, via `__warmProofEvent` like the other proof events, so the RED can count:

- `creator-close-inline-turnover`: the close's triggers, scopes and generations.
- `recovery-pool-lull-step`: the lull step (`pass`, `ledger` or `capture`) and whether the waiting
  close would be clean at its start. The point reads run only with an observer installed.

## G-analysis (G1–G28)

The design moves no sizing work across a threshold and adds no deletion path. The lull runs the same
original boundary maintenance at the same `max - 2` rule. Pre-emption only stops a lull early, at a
boundary where every prior step completed and joined.

- **G1, G21 (bounded work).** `maxMaintenancePasses` is unchanged. Pre-emption adds at most one
  `closeClean` (three point reads) per boundary, and the boundaries are bounded by the passes plus
  two. `sealsWaiting` counts FIFO admissions, which are already bounded. The owed lull is at most one
  per epoch (the scheduled lull's once-per-epoch rule).
- **G22 (sizing and proof budget).** No sizing read, charge or budget changes, and
  `CLOSED_RETIREMENT_BYTES` stays 786,432. The per-close lull runs exactly the reconciliation the
  close's inline turnover ran per close, sized by the same code from the same state. Only the time
  moves, from inside the close to right after the adoption. The close's own sizing then sees the
  post-turnover state, as it already does after any maintained lull today (the scheduled lull ships
  on in the browser). Rejected option 1 would have changed sizing: it selects below `max - 2`. A
  pre-empted lull never reserves or charges anything for the steps it skips. No refund is involved,
  because no reservation precedes a skipped step.
- **G7 (one decision owner).** Same planner, same decisions. Pre-emption is scheduling and decides
  nothing. `closeClean` is a point observation, never deletion authority.
- **G9, G14, G15 (resumable intent, crash atomicity).** Stopping happens only between completed
  passes and only when the resume rule is false, so never inside an intent or a step B transaction. A
  crash anywhere leaves what the passes left. The close's durable resume rule is the backstop, as
  before.
- **G10 (what outlives a stage).** The token is the existing process-local early-turnover token. It
  is captured from the control read after the boundary released. The close re-reads its own triggers.
- **G18 (protected set).** The floor is the planner's own. The three protected generations are
  untouched.
- **G23 (ingress during a lull).** Unchanged. Arrivals queue FIFO, and the pre-empted lull still
  resumes pending ingress in its `finally`.
- **G2, G3, G4.** Backpressure and the close are unchanged. A held owed lull is cancelled when the
  session closes (`heldLulls.cancel()`).
- **G26.** No safety rule is relaxed for latency. The close's inline turnover stays the hard-cap
  backstop off the golden path.
- **G28.** Native evidence on a box (Node SQLite), plus the Chromium gate.
- **G5, G6, G8, G11–G13, G16, G17, G19, G20, G24, G25, G27.** Not touched. No stored bytes, locks,
  durability modes, issuance rows, snapshot lifetimes, floors, migrations or app-specific rules are
  involved.

## Verification plan

- **RED** (count-based, deterministic):
  - continued-play app mode: zero in-close turnovers over the mature epochs;
  - a canvas-chat-lull native test: a seal requested inside the lull's first retirement pass; zero
    lull steps start after the request while the close is clean, and the close turns nothing over.
- **Quint:** `packages/node/formal/pool-turnover-off-close.qnt`. PERCLOSE passes; PREFIX, reserve and
  perClose-only violate; a mutant that pre-empts without handing over the token violates
  `noInCloseTurnover`.
- **Box (my own, at most 2):** the RED red before and green after; the touched suites; the phase-mark
  ABAB (15f12c23-on-c3 against fix-on-c3) with steal recorded; the Chromium gate.

## Results (2026-11-22, boxes, Node SQLite and Chromium)

- **RED before the fix.**
  - The pre-empt case fails at 22c4f6452: on raced epochs 6, 8 and 10 the lull ran a capture step the
    close did not need, and the seal waited 0.98 to 1.4 s.
  - Continued play in app mode at 22c4f6452 has 13 in-close turnovers. All are capacity
    turnovers at g = 7, s = 3.
- **Green at 19c8e14c4.**
  - The pre-empt case passes 3/3. A raced seal waits only for the passes its own close needs
    (0 clean steps after the request; the capture is skipped). It waits about 1.0 to 1.15 s.
  - The touched suites pass. Two cases fail identically at the base 15f12c238 and are not caused by
    this track: tz-roomdb (recipient epoch 5) and trackx-gate (`successorReadPause` stub).
- **Phase-mark ABAB.** Grid continued play, app mode, 30 epochs, one box, steal mean 0.2%.
  A is 15f12c23 on c3; B is the fix on c3.

  | Run | Rollover windows p50 / p95 / max | In-close turnovers | Seals queued ≥ 100 ms |
  |---|---|---|---|
  | A1 | 1721 / 3109 / 3631 ms | 15 | 1 |
  | B1 | 445 / 567 / 829 ms | 0 | 0 |
  | A2 | 2338 / 5175 / 5407 ms | 15 | 3 |
  | B2 | 634 / 865 / 875 ms | 0 | 0 |

- **Chromium gate, 30 epochs, two runs per side.**
  - Fix on c3 (steal 0.3%): both runs pass, with 0/0 missing.
  - 15f12c23 on c3: both runs fail "member issues above 5000 ms in a rollover window", with 6
    issues (steal 1.3%) and 16 issues (steal 10.8%).
- **Residual.** One of two continued-play app runs at 19c8e14c4 without marks failed a
  baseline receive window. The window got 19 receives against more than 25 expected. A policy
  rollover had landed just before that window, so the per-close lull started after the adoption ran
  inside the 1 s window. Its 25 to 80 ms tasks, and one of 265 ms, held the 10 ms ephemeral timer.
  The rerun had no rollover before a window. It passed, with 0 in-close turnovers and at least 90
  receives in every window.
  - Before this track, the lull ran only at the harness's explicit maintenance step, so it never fell
    in a measured window.
  - The lull's work is unchanged: about 2 to 3.5 s of wall time per close, in tasks up to about 300 ms.
    Slicing that work finer is outside this track and is left open.
