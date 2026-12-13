# Pool turnover off the rollover path in continued play (design)

Status: implemented, with lull slicing and the default-on scheduled lull. Branch `fix/turnover-off-close`, from `fix/retention-first-maintenance`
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

**Owner decision (flagged here, then approved 2026-11-22 and implemented, see the last section):**
whether the SDK should default `recoveryPoolScheduledLull` to true on every host (Node included),
with `false` as the opt-out. Without it, a Node-hosted application that lulls less than once per
close keeps one in-close turnover per two closes. Changing the default changes the lull cadence of
every native fixture that drives its own explicit lulls (Track M, canvas-chat-lull).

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
- **Residual (found at 19c8e14c4, addressed below).** One of two continued-play app runs at
  19c8e14c4 without marks failed a baseline receive window. The window got 19 receives against more
  than 25 expected. A policy rollover had landed just before that window, so the per-close lull
  started after the adoption ran inside the 1 s window. Its 25 to 80 ms tasks, and one of 265 ms,
  held the 10 ms ephemeral timer.
  - The rerun had no rollover before a window. It passed, with 0 in-close turnovers and at least 90
    receives in every window.
  - Before this track, the lull ran only at the harness's explicit maintenance step, so it never fell
    in a measured window.

## Slicing the lull into host tasks (coordinator follow-up, 2026-11-22)

Goal: no single lull task blocks the event loop long enough to starve the ephemeral timer.

### Budget

Profile M moves at 20 to 30 Hz. The budget is no host task over **16 ms**, half a 30 Hz tick
(`BACKGROUND_TASK_BOUND_MS`). The lane's slice is **4 ms** (`BACKGROUND_SLICE_MS`, a74389978; it was
8 ms until then). That leaves room for one indivisible step after the slice is spent (the longest
native transaction measured was 6.5 ms) plus a garbage-collection pause landing in it (5 to 9 ms on
Node). At 8 ms, a pause in a full slice's last step outlasted the bound; see "Item 1 at the tip".

### Attribution: what the 265 ms task was

The lull's wall time was never one large computation. Node's SQLite binding (`DatabaseSync`) answers
synchronously, so an awaited native call resumes in the same microtask drain. A whole chain of
native reads, decodes and authentications, often several retirement passes, then ran in one host
task. IndexedDB yields per request, so the browser never had this shape.

Profiles (`.logs/realtime-resume-2026-11-10/tooc-slice/lullprof1..4`, attribution by `lull-tasks.py`)
put the long tasks in:

- the recovery-role readback (`acquireRecoveryRoleCertificate` → `openNativeCheckpointRecoveryRoleReadback`),
  one material after another;
- the closed-journal details (`prepareClosedJournalDetails`), one scope after another;
- the excluded-generation authentication and the reconcile reads (signing summaries and details,
  journal headers, the generation source);
- the store entries: issuance, journal, room head, snapshot transfer and signing retirement.

### Design

- `packages/node/src/internal/cooperative-work.ts`, `backgroundCheckpoint()`. While a background walk
  is active and its slice (4 ms; 8 ms before a74389978) is spent, it returns a plain `setTimeout(0)` turn. The turn is a
  macrotask, so timers and I/O run. It does not wait behind foreground work, and the lane is restored
  after the turn. Otherwise it returns undefined and the walk continues in the same task.
  - Counters (`readBackgroundLaneCounts`): `slices`, `slicesOverBound` (over 16 ms), `longestSliceMs`
    and `sliceTurns`.
- The walk awaits the checkpoint only **between** complete native operations:
  - at each store entry, through storage-node `host-slice.ts` `afterBackgroundSlice`;
  - per material in the recovery-role readback: a generator drives it, the sync driver keeps the old
    sync API, and `openCreatorSnapshotRecoveryRoleReadbackSliced` yields between steps;
  - per scope and before the membership prefix in the journal details;
  - per selected generation in the excluded-generation authentication;
  - before each reconcile read;
  - in signing retirement, after the release and before each write transaction.
- Never inside a transaction. The issuance CAS takes no turn between its COMMIT and its readback.
- The decisions, their inputs and the pass order are unchanged. Pre-emption still decides at pass
  boundaries.

### Evidence

- **RED** c8fc802f7, `tests/creator-lull-slice-native.test.ts`. It runs the shipped canvas and chat
  rooms' lulls (canvas-chat-lull long room, 8 epochs, a probe per lull). The assertion: no lull host
  task is longer than 16 ms.
  - The room database is on tmpfs (`/dev/shm`). WAL commits at `synchronous=FULL` measured p99 10 to
    66 ms, max 72 ms on the box, and an fsync is indivisible. The test measures scheduling, not the
    disk.
  - Continued play gains a deterministic case for the shape of the failed run: a rollover right
    before a measured window, then the window's maximum timer gap at most 26 ms, and at least one
    background turn taken.
- **Quint** 873b2e101, `packages/node/formal/pool-lull-slicing.qnt`. It checks: the same end state,
  the same capacity decisions, still pre-empts, and no lost or duplicated pass.
  - `init` (the fix) holds every property.
  - `initUnsliced` violates only `taskBound`.
  - The mutants violate what they should: yielding mid-transaction breaks `atomic`; dropping a pass
    breaks `noLost` and `sameDecisions`; replaying one breaks `noDup`; no pre-emption breaks
    `noSealWaits`.
  - Results: run 15/15 at 70 steps, verify 9/9 at 30 steps
    (`.logs/realtime-resume-2026-11-10/pool-lull-slicing-quint/`).
  - CI (`scripts/quint/manifest.json`, nightly) verifies `init` at 20 steps, not 30, to fit the 1800 s nightly budget.
- **Fix** 253bf58b0. On the box, tmpfs, unprofiled (`tooc-slice/runs/`, `lull-summary.py`):

  | | Creator lull longest task | Creator tasks over 16 ms per lull | Recipient lull longest task | Lull wall (creator) |
  |---|---|---|---|---|
  | RED c8fc802f7 | 25.8 to 44.0 ms | 16 to 26 | 85.7 to 138.5 ms | 0.80 to 1.05 s |
  | Fix 253bf58b0 (3 runs) | 11.2 to 20.6 ms; most lulls under 16 | 0 to 3 | 10.6 to 21.7 ms; most under 16 | 0.80 to 1.39 s |

  The lull's wall time is about the same: slicing moves the work into more tasks, not less.

  Continued play, the deterministic rollover-before-window case, on disk:

  | | Max timer gap | Receives in the window |
  |---|---|---|
  | RED | 34.6 ms | 180 |
  | Fix | 29.7 ms | 152 |

  The failed run at the base got 19 receives in that window.

### What remains over 16 ms (open)

Both slice REDs still fail at the fix, by a small margin: 1 to 3 tasks of 16 to 22 ms in some lulls.
Each one is a single synchronous call with no native operation inside to yield at:

- `buildCreatorOrdinaryFinishingResourceProgramForSizing`, inside
  `prepareCreatorOrdinarySourceReadinessForSizing`: 12 to 20 ms in one call (lullprof3, lullprof4). It
  is owned by the MiB track. Splitting it needs the coordinator's approval. The fix only takes a turn
  before each call, in the callers.
- V8 garbage-collection pauses of 5 to 9 ms inside an otherwise short task.
- Occasional `authenticateRole` and certificate decoding of one large role.
- On disk, a `synchronous=FULL` WAL commit (up to 72 ms measured). This is indivisible and outside
  any scheduling fix.

The continued-play window gap at the fix, 29.7 ms against 26, is the same CPU-bound tasks of 16 to
20 ms.

### Slicing the readiness sizing build (coordinator approval, 2026-11-22)

The coordinator approved slicing `buildCreatorOrdinaryFinishingResourceProgramForSizing` on this
branch. Its decisions, its early returns and the program it compiles are unchanged.

- RED b4ca78802, corrected by 4e61ccd48 (`creator-closed-rollback-proof-accounting.test.ts`,
  "readiness-local journal geometry ownership"):
  - the readiness owner drives the build in stages, with a background slice turn between two of
    them (none when no turn is due);
  - a frame revoked at that turn stops the build there: no later stage, nothing published, and the
    final check still runs;
  - the real build is a generator with at least 16 bare yields, each a statement of its own try
    block or of the block that seals the program, and never inside a nested function or loop.

  The correction: the RED took the function's first try statement, which is the observer's.
- Model bc65986a0, `sizing-build-slicing.qnt`, with logs in
  `.logs/realtime-resume-2026-11-10/sizing-build-slicing-quint`:
  - the fix holds `taskBound`, `noDup`, `noLost`, `sameDecisions`, `sameEnd`, `noStageAfterRevoke`
    and `noPublishRevoked`;
  - unsliced (before the fix) and a coarse stage each violate only `taskBound`;
  - the mutants (a live read, a dropped stage, a replayed stage, no revocation check) each violate
    their property.
- Fix 391ad34e4. The build is a generator of its stages: 31 bare yields between complete statements.
  - The scalar caller runs every stage in one call (`runCreatorOrdinarySizingStages`): no await, and
    the same try boundary.
  - Readiness preparation calls `backgroundCheckpoint()` between stages, then stops if the frame was
    revoked.
  - Input is captured before the first stage, and the compiler belongs to the build, so no stage
    reads state that another task writes.

### Item 1 at the tip: the 16 ms RED (2026-11-22)

The bound (16 ms) and the RED (`tests/creator-lull-slice-native.test.ts`) are unchanged. The two boxes
differ: h2 (AMD Ryzen 9 9950X) shows little CPU steal; r1 (AMD EPYC 4585PX) shows about nine times as
much (`/proc/stat` steal 118,864 against 13,513 ticks over the same uptime), and stolen time inside a
task counts toward its length. h2 is the idle box below.

**At 4e61ccd48 (8 ms slice), h2, 5 runs: 3 of 10 cases pass.** The long tasks were 16 to 25 ms (up to
34 ms profiled). Each was a slice prefix of up to 8 ms plus one indivisible step, often with a 5 to
9 ms collection pause in it (`tooc-slice/tooc-slice-prof2/attr-*.txt`): a recovery-role readback
material (about 9 ms), the protected role observation (`authenticateRole`), the signing summary
classification, `openCreatorSnapshotRecoverySourceTrust` in `acquireClosedData`, a signing retirement
acquire, the retirement intent's `prepareBound`, and the sizing build stage.

**Smaller slices, a74389978 (4 ms).** The coordinator's direction for the pauses: smaller slices, not
a different bound.

Counted as the RED counts (maintained lulls from epoch 5):

| Box, slice | Runs | Cases passing | Tasks over 16 ms, all runs | Longest | Median lull wall, creator / recipient |
|---|---|---|---|---|---|
| h2, 8 ms (4e61ccd48) | 5 | 3 of 10 | 43 | 28.3 ms | 1,072 / 739 ms |
| h2, 4 ms (constant patched) | 3 | 5 of 6 | 1 | 16.1 ms | 1,110 / 762 ms |
| h2, 4 ms (a74389978) | 5 | 8 of 10 | 5, all in the recipient's lulls | 19.3 ms | 1,036 / 653 ms |
| r1, 8 ms | 2 | 1 of 4 | 12 | 27.1 ms | 1,040 / 626 ms |
| r1, 4 ms (constant patched) | 3 | 2 of 6 | 20 | 28.6 ms | 1,344 / 1,006 ms |

Logs: `tooc-slice/slice4-exp/` (patched constant on both boxes) and `tooc-slice/tooc-slice4c/` (h2 at
a74389978). On h2 the lull's wall time is unchanged. The model (`pool-lull-slicing.qnt`, now with a
pause of up to 8 ms in any operation, once per task) holds every property at 4 ms and violates
`taskBound` only at 8 ms with pauses (`initSlice8`); at 8 ms without pauses it holds (`initNoGc`),
which is what the 8 ms slice was sized for. In real time the worst task is a prefix under 4 ms plus
one step plus a pause, so a step and a pause above 12 ms together can still outlast the bound. Run
12/12 and verify 12/12 as expected (`.logs/realtime-resume-2026-11-10/pool-lull-slicing-quint/slice4-gc/`).
The sizing-build model takes the 4 ms slice too; its coarse mutant's stage had to grow to 15 units
to stay a counterexample (3ee916295; run 13/13 and verify 13/13,
`.logs/realtime-resume-2026-11-10/sizing-build-slicing-quint/slice4/`).

**The protected role observation, 7b677672e (RED) and 73fcd37d1 (fix).** Profiles at a74389978 (h2,
`tooc-slice4c/prof1..3`, `attr-*.txt`) put the two longest remaining tasks (42 and 34 ms profiled) in
`observeCreatorProtectedRecoveryRoles`, in a member lull: after the bounded read, the role image
selection (6.6 ms profiled) and both role authentications (12 ms) ran in one host task, with up to
15 ms of collection on top. The fix takes a background slice checkpoint before the selection and
before each authentication. Every step still reads the image the bounded read captured (its
transaction is committed before it returns), and the final currency check and floor re-read are
unchanged, so a write during a turn refuses the observation (`ahe-stale`, `floor-stale`), as it
already could across the observation's native awaits on the browser. Outside a background walk the
checkpoint returns undefined and nothing changes. The rest of the profiled tasks over 16 ms were
single steps of 16.5 to 20 ms profiled with a large collection share (`reconcileSnapshotRecoveryRoles`,
`prepareClosedJournalMembershipPrefix`, one readback material).

- RED 7b677672e (`creator-closed-rollback-proof-accounting.test.ts`, "protected recovery role
  observation slices between its steps"): a checkpoint is the statement right before the selection
  and before each authentication.
- Model `role-observation-slicing.qnt`: the fix holds `taskBound`, `noDup`, `noLost`, `sameResult` and
  `noStalePublish`; unsliced and a mutant without the turn between the two authentications violate
  `taskBound` only; an authentication reading the live image violates `sameResult`; no final checks
  violates `noStalePublish`. Run 12/12 and verify 12/12 as expected
  (`.logs/realtime-resume-2026-11-10/role-observation-slicing-quint/`).
- The RED fails at 7b677672e and passes at 73fcd37d1 (h2, `tooc-role1`: the whole file, 363 tests).

**The retained cuts in closed data acquisition, 50b2253fd (RED) and d493320bd (fix).** At 73fcd37d1,
h2 (`tooc-role1`, a quiet hour: creator lull median 956 ms) passed 11 of 12 cases over 6 runs, with
one task of 16.4 ms. The profiles there had a single task over 16 ms: `acquireClosedData` opening
every retained cut's source trust (`openCreatorSnapshotRecoverySourceTrust`) in one task (16.5 ms
profiled, no collection). The fix takes a checkpoint before each cut. Each opening reads the
captured bounded read, and the acquisition's final `checkWhile` (currency, then the floor) is
unchanged. The model above names this loop as the same shape (`initPaired` is its pre-fix form).
The RED fails at 50b2253fd and passes at d493320bd (h2, `tooc-cut1`, 363 tests).

**The RED at the tip (d493320bd): it does not pass reliably.** The box got slower after the quiet
hour (creator lull median 1,028 to 2,013 ms against 956), with little extra steal:

| Run set (h2 unless noted) | Commit | Cases passing | Tasks over 16 ms |
|---|---|---|---|
| `tooc-role1`, 6 runs, quiet hour | 73fcd37d1 | 11 of 12 | 1 (16.4 ms) |
| `tooc-abcut` A, 3 runs, paired | 73fcd37d1 | 2 of 6 | 12; longest per failing lull 16.0 to 22.9 ms |
| `tooc-abcut` B, 3 runs, paired | d493320bd | 3 of 6 | 6; longest per failing lull 17.9 to 22.7 ms |
| `tooc-tip2`, 6 runs | d493320bd | 4 of 12 | 9, 16.3 to 25.0 ms |
| r1 `tooc-s2ab`, 4 ms, 3 runs, paired | d493320bd | 1 of 6 | 16, up to 23.6 ms |
| r1 `tooc-s2ab`, 2 ms slice (patched), 3 runs, paired | d493320bd | 1 of 6 | 12, up to 31.4 ms |

(`tooc-cut1` at d493320bd, 6 runs, failed every run during a steal burst on h2: about 6,400 steal
ticks in 5 minutes. The paired `tooc-abcut` was run to separate it, and showed no difference between
73fcd37d1 and d493320bd. Its `status.txt` records `rc=0` for every run by a script error; the
results above are read from the logs.)

Attribution of what is left: the failing tasks are single, scattered, in both roles and both rooms,
16 to 25 ms. The profile hook records only tasks of 16 ms or more, and profiled runs produce fewer
of them than plain runs (the profiled runs at 73fcd37d1 had one), so the remaining steps cannot be
named from profiles. They fit the model's residual: a prefix under 4 ms, one step between two
checkpoints (up to about 8 ms), and a collection pause, plus host noise on these boxes. A 2 ms slice
does not help (r1 paired above), so smaller slices are not the lever. Splitting further means
finding and cutting steps below the profiler's floor, many of them in code other tracks own. This
item is blocked short of a reliable pass.

**Golden path at the tip (Grid continued play, app mode, 30 epochs, on disk, h2).** Three runs at
d493320bd (`tooc-slice/tooc-tip2/cp`), then a paired run against 7b6d204b8, the ph6 B commit
(`tooc-slice/tooc-cpab`):

| Run | Commit | Result | Timer gap p95 / p99 / max | Worst member rollover issue | Stalls of 500 ms or more |
|---|---|---|---|---|---|
| tip1 | d493320bd | pass | 31.8 / 56.3 / 943.9 ms | 159 ms | (stalls not kept) |
| tip2 | d493320bd | pass | 31.4 / 56.3 / 886.2 ms | 826 ms | (stalls not kept) |
| tip3 | d493320bd | pass | 30.8 / 49.1 / 2,383.8 ms | 116 ms | (stalls not kept) |
| B1 | 7b6d204b8 | pass | 35.6 / 53.6 / 1,662.4 ms | 158 ms | 10 |
| T1 | d493320bd | pass | 30.8 / 50.2 / 1,517.9 ms | 1,418 ms | 9 |
| B2 | 7b6d204b8 | pass | 36.1 / 54.0 / 494.4 ms | 860 ms | 0 |
| T2 | d493320bd | pass | 29.2 / 45.1 / 163.2 ms | 700 ms | 0 |

ph6 B on the same box earlier had p95 40 to 41 ms, p99 69 to 74 ms, max 329 to 428 ms. Every run
passes. The tip's p95 and p99 are lower than the paired base's. The maxima are not from this branch:
the stall probe puts each long gap in a process that was off CPU (a 1.5 to 2.4 s gap with 18 to 76 ms
of CPU and file-system writes), the base had them too in the same hour (B1), and they come and go
together (B2 and T2 have none). That is the box's disk in that hour, the synchronous WAL commit
below.

**fsync.** In the RED the room database is on tmpfs, so no fsync is measured. On disk, the WAL commit's
fsync (`synchronous=FULL`, p99 10 to 66 ms, up to 72 ms on the box) runs inside the host task of the
transaction it commits: a native transaction runs BEGIN to COMMIT synchronously in one task, and the
lull takes its slice turn only at the store entry, before BEGIN, never between BEGIN and COMMIT. So
the fsync lands inside the lull's slice turns, not in a separate commit. What a turn could still move
is the slice prefix before the transaction: the store entry's checkpoint already starts a new task
once the slice (now 4 ms) is spent, so at most 4 ms precede the transaction. The fsync itself stays
indivisible; moving it off the event loop needs a durability change (an asynchronous commit or
`synchronous=NORMAL`), which this track does not make.

### Item 1: naming the steps between 4 and 16 ms (coordinator direction, 2026-11-22)

The bound and the RED are unchanged. Diag branch `diag/tooc-attr4` (b411b3e7d, never merge) lowers the
profile hook's floor to 4 ms (`LULL_PROFILE_FLOOR_MS`), adds a GC observer per lull and, with
`LULL_HEAP=1`, a sampling heap profile per lull. One fresh box (`tooc-attr4a`: 6 CPU-profiled runs, 3
heap runs, steal 0.02 to 0.17% per run). Scripts `tooc-slice/attr4.py` and `heap4.py`; outputs in
`tooc-slice/tooc-attr4a/` (`attr4-steps.txt`, `gc-in-tasks.txt`, `heap4-alloc.txt`,
`heap4-codec-callers*.txt`).

18,107 tasks fell between 4 and 16 ms, most of them slice-bounded at 4 to 5 ms. A task's step is the
deepest first-party frame holding at least half of its samples. Steps with a tail over 8 ms:

| Step (file:function) | Tasks >= 8 ms | >= 12 ms | Max ms | Owner |
|---|---|---|---|---|
| no single first-party majority (SQLite get/all/prepare, canonical writeValue/encode/decode, GC, hashDomain) | 107 | 20 | 15.8 | spread |
| `node/src/internal/creator-closed-rollback-data.ts:acquireRecoveryRoleCertificate` | 96 | 4 | 14.4 | other track |
| `node/src/internal/creator-transition-advance.ts:nativeCheckpointRecoveryRoleReadbackSteps` | 77 | 2 | 13.7 | other track |
| `node/src/internal/creator-closed-rollback-data.ts:acquireClosedData` | 54 | 0 | 10.8 | other track |
| `node/src/v3-live.ts:readCreatorRecoveryDependencyCensus` | 41 | 2 | 12.7 | other track |
| `storage-node/src/internal/create-scaffold.ts:compareControl` | 40 | 1 | 12.6 | other track |
| `node/src/internal/creator-closed-rollback-data.ts:observeCreatorProtectedRecoveryRoles` | 29 | 0 | 11.8 | other track (sliced here, 73fcd37d1) |
| `storage-node/src/internal/host-slice.ts:afterBackgroundSlice` | 28 | 0 | 11.7 | this track's boundary; the operation after the turn is the caller's |
| `node/src/internal/creator-closed-rollback-data.ts:classifyClosedSigningSummaries` | 17 | 1 | 12.3 | other track |
| `node/src/internal/creator-closed-rollback-data.ts:authenticateRole` | 14 | 0 | 10.2 | other track |
| `node/src/internal/creator-transition-advance.ts:openCreatorSnapshotRecoveryRoleReadbackOwned` | 10 | 0 | 11.2 | other track |
| `node/src/internal/creator-closed-rollback-data.ts:(anon)` | 9 | 0 | 10.4 | other track |

What this track owns stays under 9 ms: the staged sizing build
(`buildCreatorOrdinaryFinishingResourceProgramForSizing` max 8.1 ms,
`prepareCreatorOrdinarySourceReadinessForSizing` 8.6 ms) and the slice boundary above, whose long
tasks are the callers' native operations. Nothing owned is left to slice. Of the 97 profiled tasks of
16 ms or more, almost all are the probe itself (`probedLull` and profiler start, 0 to 2 samples); the
real ones are `reconcileSnapshotRecoveryRoles` (17.0 ms) and a creator-closed-rollback-data closure
(16.6 ms).

**GC.** A collection pause sits inside 90% of the 12 to 16 ms tasks (40% of their time) and 71% of the
8 to 12 ms tasks, mostly scavenges (368 minor, 39 incremental, 10 weak-callback in tasks of 8 ms or
more). Per maintained lull (132 lulls): about 33 collections and 35 ms of pauses (creator median
41 ms over a median 1,095 ms lull); the longest pause per lull has median 1.9 ms, p90 7.8 ms, worst
15.9 ms. Allocation per maintained lull (heap runs): creator median 617 MB, recipient 375 MB; the
canonical codec allocates 235 MB of it. Nearest first-party callers of that codec allocation (MB per
lull): `creator-transition-advance.ts` `uniqueCreatorTransitionCandidate` (via `record`) 31.4,
`creator-closed-rollback-data.ts` closures 18.6, `creator-snapshot-data.ts`
`canonicalCreatorDataRecordByExactness` 18.5, `protocol-v3` `decodeCanonicalWithExactness` 13.8,
`closedRetirementEqual` 11.7, `seal` `signing-storage-codec` `check` 8.7, `seal-vote-intent`
`readSigningRetirementDataImage` 8.4 (21.0 inclusive). The largest single one is about 5% of the
creator's allocation: `uniqueCreatorTransitionCandidate` decodes every candidate in full when no
syntax reader is passed, and most of its roughly 85 call sites (in files other tracks own) pass
none. No one step
allocates heavily enough to change the pause profile alone, so no allocation change is made here;
the list goes to the coordinator. The probe's own `turn` closure allocates 27 MB per lull (an
artifact of the diag branch).

**The RED, unprofiled, at d6e1e000b (diag tree, hooks off), fresh box, per-run steal.** Two batches
of 8 (`tooc-slice/tooc-red4a`, `tooc-red4b`; `red4.py`). Steal over 2% marks a run noisy:

| | Runs | Pass | Failing runs: worst task |
|---|---|---|---|
| quiet (steal <= 2%) | 14 | 5 | 16 to 68 ms |
| noisy (steal > 2%) | 2 | 0 | 35, 37 ms |

The quiet runs split cleanly by how much CPU the same test took. Seven runs used 4,400 to 5,700
jiffies (36 to 46 s): 5 pass, and the 2 failures are one task each (18 ms, 16.x ms). Seven used
8,600 to 12,800 jiffies (67 to 99 s) for the same work, with steal 0.9 to 1.8% and a load average
near 1 (nothing else ran in the box): none pass, with 4 to 16 lulls over the bound per run. So the
failures follow the box's effective CPU speed in that window, which steal only partly reports.

## Scheduled lull on by default on every host (owner decision, 2026-11-22)

`recoveryPoolScheduledLull` now defaults to true in the SDK (`v3-room.ts`: `!== false`), not only in
the browser binding. An application can still pass `false`.

- RED 67be51f27 (`tests/scheduled-lull-default-native.test.ts`): a Node SQLite session created without
  the option schedules one lull per close on both roles, and an explicit `false` still opts out.
- Fix 3ba2bafd9.
- The Quint models are unchanged. `pool-turnover-off-close.qnt` and `scheduled-lull-export-order.qnt`
  model a session whose scheduler exists. The default only decides whether a session gets one, which
  is outside both models' state.
- `tests/track-z-scheduled-lull-readiness-hold.test.ts` exercised an unscheduled Writer. It now passes
  `false` explicitly for the Writer.
- The continued-play harness option for app mode is now redundant. It is kept, with a note, and
  harness mode now runs with the default too.

### What the default changed in other tests

- Fixtures that drive every lull themselves now pass `false` (a86f7cb3c): Track M's
  room-retention and settlement rooms, and the canvas-chat long room unless a test asks for the
  default. With the default on, an explicit lull in an epoch whose scheduled lull already settled
  returns that settled result, so those fixtures saw one lull fewer than they drive. Track Z's
  default room keeps the default, and its two cases now assert one scheduled lull per epoch per role
  (dc0a7907c).
- The full suite found four more of the same kind (7ece9f656). Each passes at 870f4a36c and failed
  only under the default:
  - recipient-lull-reopen-close and its four-epoch variant;
  - member-install-after-lull-turnover (chat-membership-shares gains `scheduledLull: false`);
  - member-lull-turnover-cost (track-m-apps `openRole` gains `scheduledLull: false` per role);
  - creator-pending-bootstrap-turnover. Its substitution cases write the recipient's issuance
    database through a raw connection with no writer gate, which met the lull's native read
    reservation (`BEGIN IMMEDIATE`) held across a slice turn.
- Two fixes for regressions from the slicing, found by the full suite rather than by the default:
  - 11214eed5: the proof-accounting test evaluates source with an explicit import map, which lacked
    `backgroundCheckpoint`.
  - d3931fcc8: the fresh-process 6a harnesses wrap the stores in a `Proxy`. An ES `#private` method
    called with the proxy as receiver throws, so the store entries that `afterBackgroundSlice` defers
    failed there. They are TypeScript `private` methods now. Behaviour and Quint are unchanged.
- One harness collision, found in the phase-mark ABAB (B1 of `tooc-ph3`, "database is locked" in
  `sqliteFileCensus`), fixed by 6a3260c98. The continued-play and endurance censuses read every
  `.sqlite` file of a room directory, including the snapshot dependency coordination files. A
  dependency file's exclusive mode is an open `BEGIN EXCLUSIVE` in DELETE journal mode.
  `acquireDependencyLocks` holds it across `schedule()`, which now takes a background turn once the
  slice is spent, so the census in a timer task met a held lock. The census now records
  `#held-exclusive` for a held dependency lock and still fails on any other busy file
  (`tests/native-directory-census-held-lock.test.ts`).
  - The product side needs no change. In the same process, a foreground shared acquisition that
    meets a held exclusion refuses with `recovery-full`. The browser host already does the same.
    On Node, before slicing, the two could not interleave inside one lull.

### Full suite against the base

One full `pnpm test` per side on the same box, JSON reporter
(`.logs/realtime-resume-2026-11-10/tooc-full1`): base 870f4a36c has 1,498 failed tests in 311 files,
d3931fcc8 has 1,542 in 330. The 45 new failures are all classified:

- Opt-outs and harness fixes listed above (7ece9f656, 6a3260c98) and below.
- 1a4fac9b4: two more source-evaluating harnesses in `packages/node/tests`
  (`creator-journal-classification-compound`, `creator-readiness-source-upgrade`) lacked
  `backgroundCheckpoint` in their import maps, like 11214eed5.
- 2e7b8fa2a: the p4 parity governance case forbids the live-journal owner files from naming
  `@ts-drp/node`. `live-journal.ts` now takes its slice turn through `host-slice.ts`
  (`backgroundSliceTurn`). The other five governance cases fail identically at the base.
- b03b18ede:
  - The canvas and recipient long-room issuance-retention tests drive both roles' lulls after a
    census that opens a second issuance handle, so they opt out.
  - `creator-maintenance-host-turn` interrupts its own explicit lull, so it opts out.
  - `member-received-install-pending-ingress` tests an install that runs its received turnover,
    so it opts out via a new `readinessHoldRoom` option.
  - The Track X delivery read (`publishedAfter`) opened a second issuance connection while the
    scheduled lull's native read reservation held the writer, and admission failed busy. It now
    waits on the in-process writer gate (`awaitNativeWriterFree`, 10 s), as the room's own writers
    do. This fixed `track-x-received-outside-journal-red`, `track-x-replaced-source-journal-refusal`
    and `room-state-legacy-bound` without an opt-out.
- Pass alone (load): `phase-3a1b-p4-node-live-journal-red`, `track-aa-retained-replay-owner`.
- `creator-lull-slice` (this track's RED) failed under the suite's parallel load: 17 to 30 ms
  tasks, one to three per run. It measures wall time, and the suite runs many workers per core.
- `creator-rejoin-recovery-composition`, "releases completion ...: false": a real retention
  difference under the default, below.

A guard experiment (diag `diag/tooc-writer-guard`: no slice turn while this thread holds a native
writer) did not fix the issuance-admission collisions. The holder spans other genuine host turns
too, so the collisions come from the default, not from slicing alone.

### Rejoin completion release under the default (fixed: candidate B, 2026-11-22)

`creator-rejoin-recovery-composition`, "releases completion after its final consumer ...: false",
expects the revoked member's epoch-2 closed membership to be `missing` at epoch 11. Under the
default it is `present`. Probes on diag `diag/tooc-rejoin-probe` (box runs `tooc-rejoin-p1` and
`tooc-rejoin-p2`):

| Scheduled lull | Result | Membership before an explicit lull | Explicit lulls at epoch 11 |
|---|---|---|---|
| both roles (default) | fails 3 of 3 | `present` | `maintained` 3 times; it never converges or releases |
| both off | passes 2 of 2 | `missing` | `maintained`, then `not-needed` |
| creator off only | passes | `missing` | `not-needed` |
| member off only | passes | `missing` | `maintained`, then `not-needed` |

With both lulls on, the member's lull runs settling passes (`recipient-lull-turnover-settle`,
settled) at epochs 5, 7 and 9, before each skip install's own turnover. With the creator's lull
off, the member's lull is not due at 5 and 7. With the member's lull off, only the installs'
turnovers run. Either way the epoch-2 membership is released. So a member's settling lull passes,
when they run before the install's turnover, leave the epoch-2 closed membership retained. Later
lulls run passes each time and release nothing. This is a real retention difference, not a timing
race. The test is not opted out.

**The base has it.** At 870f4a36c with the lull forced on (diag `diag/tooc-rejoin-base`), the case
fails 3 of 3; forced off, it passes 2 of 2. Browser hosts, whose binding already defaulted the lull
on, have the leak today. This track's slicing did not introduce it.

**Root cause.** A completed drain's prefix headers shed their closed membership witness only when the
next genuine journal mutation (an append or a membership write) advances a control that still holds
the completed drain (`advanceJournalMutation` on Node, `advanceRetirementControl` in the browser). A
member lull's settle passes acknowledge their completed drain (`acknowledgeCompletedDrain`). The
acknowledgement drops the drain record and sheds nothing. When the lull runs before the install's
turnover, the epoch-2 scope's entries are already drained, the drain record is gone, and no later
plan names the scope, so its witness is kept for good. The install's own turnover leaves its
completed drain for its next append, which sheds it. That is why either lull alone, or neither,
releases it.

Instrumented probe (diag `diag/tooc-rejoin-probe` 1caa0ff60, box runs `tooc-rejoin-p3-none` and
`-p3-creator`, `.logs/realtime-resume-2026-11-10/tooc-rejoin/`): with both lulls on, the member
lull's settle passes ran at epochs 3, 5 (2 passes), 7 (3) and 9 (3). At epoch 9 the first pass drained
the epoch-2 scope (journal detail before `[2]`, after `[]`) and acknowledged it, and the install's
turnover then ran without naming it. With the creator's lull off, the installs cut the member's lulls
short, the installs' turnovers did the drains, and the membership was `missing`.

**No recurring lull work.** The three explicit lulls that answered `maintained` at epoch 11 ran no
pass. With the scheduled lull on, an explicit lull in an epoch the scheduled lull already settled
returns that lull's result (one lull per epoch when scheduled). The probe recorded no pass for them;
the scheduled lull at epoch 11 ran one pass and settled. The leak is retained bytes (one witness per
drained scope whose drain a lull acknowledged first), not repeated work.

**First fix reverted.** 7999dc875 (RED a357834e3, model cb371f4c9) shed the witness in the
acknowledgement itself. That changes the journal image, and the acknowledgement must keep it: it is
the terminal step of the completed workflow, and a further pass under the same stored source (same
decision and source proof digests, drain gone) requires the journal image to equal the source's
(`installClosedRetirementSource`, `journalNative`, `checkSourceImage`). Box run `tooc-ackfix1` at
7999dc875: 12 of 24 suites failed, with `floor-stale` (`RETIREMENT_SOURCE_IMAGE`) and rooms that
stopped (`v3 plane is not accepting new application operations`, `blueprint epoch was already
folded`). The same suites pass at cb371f4c9 (`tooc-ackbase2`) and again after the revert 7d77e9c0a
(`tooc-sz1`).

**Candidates.** `packages/node/formal/journal-drain-ack-membership.qnt` (revised) models one closed
scope over epochs, each with a settle lull and an install in either order:

| Init | released | noEarly | ackKeepsImage | noExtraHold | drainIntact |
|---|---|---|---|---|---|
| current code | **violated** | holds | holds | holds | holds |
| shed in the acknowledgement (7999dc875) | holds | holds | **violated** | holds | holds |
| A: the drain's completing batch sheds | holds | holds | holds | holds | **violated** |
| B: the acknowledgement keeps the completed prefixes owed in the control; the next genuine mutation sheds them | holds | holds | holds | holds | holds |
| C: settle passes skip the acknowledgement while a completed prefix holds a witness | holds | holds | holds | **violated** | holds |
| mutant: a lull sheds without a completed drain | holds | **violated** | holds | holds | holds |

- `drainIntact`: while the control holds a completed drain, a pass rebuilds the drain's source from
  the residual frames plus the plan's retired items, and that image must equal the plan's
  `sourceImage` (`deriveDrainSource`). The plan carries no header witness, so A cannot shed before
  the drain record leaves.
- `noExtraHold`: C is the behaviour before the settle acknowledgement. The member's own issued rows
  of a drained scope then stay protected for one more epoch (the settlement-window problem the settle
  acknowledgement fixed). A scope drains once its completion's last consumer is gone, which is also
  when its witness is still there to shed, so C would skip the acknowledgement in exactly the cases
  that matter (not measured beyond the rejoin case).
- B is the only candidate that keeps every property. It changes the journal retirement control
  (a list of owed scopes that survives the acknowledgement) in `live-journal` and both adapters, and
  the control's width in the readiness sizing, which belongs to the MiB track. That needs the
  coordinator's decision.

**Fix: candidate B (coordinator approval 2026-11-22; RED 4c1609164, fix ec6044018).**

- The control-2 record gains an optional `owedScopes` key, present only when non-empty, so every
  record written before B is byte-identical. The acknowledgement keeps the image, drops the drain
  and records owed = sorted distinct (owed + the plan's prefix scopes) minus its retired empty
  headers. A genuine mutation (an append or a membership write) sheds the drain's prefixes plus the
  owed scopes and clears the list (`journalRetirementMutationShedScopes`, the same on Node and in the
  browser).
- The bound is 7 owed scopes (`LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX`, the AHE object generation
  limit). Capture refuses more. `beginDrain` refuses a drain whose acknowledgement would owe more
  (retirement-transition, observer site `owed-bound`) before anything is written; the room's next
  genuine mutation clears the list and the drain is retried.
- Frozen surfaces: none. No protocol-v3 package digest covers `live-journal`, no frozen-surface test
  pins the control, and it is never on a wire (a local native record). Spec 14a's journal mark row
  (`control-1 | 2`) is unchanged: the mark is still the completed control.
- Backward compatibility: a pre-B record decodes as owing nothing, and the room works and releases a
  pre-B completed drain on its next mutation (RED, both adapters). Older code reading a B record with
  the key rejects it as malformed, which fails closed (G16). G25: the record is read and written
  only under the same native CAS as before. No schema change; the control byte ceiling (2,097,152)
  is unchanged because the image bound dominates.
- G22: readiness charges the control with its owed list at the bound, never the observed one
  (`journalRetirementOwedSizingControl` in the readiness geometry and the finishing program's
  journal base fields; `journalRetirementOwedSizingMargin` on the window's native control bound).
  Property test: 400 random controls, every owed count 0 to 7, sized >= written for the full control
  and for the native carrier.
- Limitation: witnesses a pre-B acknowledgement already leaked are recorded nowhere, so B cannot
  shed them; they stay retained. New acknowledgements no longer leak.
- Evidence: the RED (`tests/journal-drain-ack-owed.test.ts`) fails 6 of 8 at d6e1e000b (the two
  passes are the pre-B guards) and passes 8 of 8 with B. `creator-rejoin-recovery-composition-native`
  passes 15 of 15 with B, including "releases completion ...: false", under the default. The model
  (`journal-drain-ack-membership.qnt`): quint run and verify give counterexamples for the base
  (`released`) and the reverted fix (`ackKeepsImage`) and hold for B
  (`.logs/realtime-resume-2026-11-10/journal-drain-ack-quint/b-impl-01/`). Regression batch with B,
  27 files, all pass (`journal-drain-ack-quint/b5-reg2/status.txt`).
- Golden path with B (Grid continued play, app mode, 30 epochs, on disk, one box, steal 0.02%,
  `journal-drain-ack-quint/b5-cp`): 3 of 3 pass, 0 in-close turnovers, at least 91 receives in every
  window; lull-step timer gaps p50 15.5, p95 35.3, p99 49.5, max 174.2 ms (baseline-before steps p99
  17.4, max 30.7 ms). Comparable to the tip without B (p99 45 to 56 ms above).

### Co-located lulls overlap (open)

With the default on, a creator's lull and a member's lull in the same process run at the same time.
Each slice stays within 16 ms, but the two walks' `setTimeout(0)` turns resume in the same timers
phase, so one event-loop iteration can run one slice of each, back to back: 16 to 38 ms in the slice
test's co-located rooms (`tooc-slice/runs/tooc-ddiag1`, `verify-tooc-ddiag2`, `verify-tooc-ddiag3`).
In a real deployment each peer is its own process, and continued play (one process per role) does
not have this shape.

A single FIFO pump that resumes one background turn per iteration (`setImmediate`, diag branch
`diag/tooc-default-slice`, draft model `background-slice-iteration.qnt`) made it worse, not better,
and was dropped.

Slice turns also do not wait behind registered foreground work, unlike `hostTurn("background")`.
Before slicing the whole chain held the foreground anyway. The foreground-issue test counts only
`createWorkCheckpoint` turns and fails identically at the base ("expected 0 > 20").

### Event loop during lulls, continued play

Grid continued play, app mode, 30 epochs, timer gaps (`cp-lull.py`) in the steps that carry a lull:

| Run | p50 | p95 | p99 | max | Receive-window failures |
|---|---|---|---|---|---|
| Before slicing, 19c8e14c4 (the failed run) | 29.8 ms | 95.1 ms | 185.9 ms | 456.5 ms | 1 of 2 runs |
| Fix + default 3ba2bafd9, on disk, 5 runs (`tooc-cp5`) | 17.2 ms | 40.2 ms | 58.5 ms | 116.9 ms | 0 of 5 |
| Fix + default 3ba2bafd9, tmpfs (`tooc-shm2`) | 15.4 ms | 35.8 ms | 48.6 ms | 81.5 ms | 0 |
| Final 6a3260c98, on disk, 5 runs, second box (`tooc-cp6`) | 18.8 ms | 45.8 ms | 76.1 ms | 298.6 ms | 0 of 5 |

All five runs on disk pass, with 0 in-close turnovers and at least 42 receives in every window. About
4% of slices run over 16 ms (506 of 13,225 on disk). The steps without a lull (baseline-before) have
p99 19.7 ms and max 38.2 ms. The remaining tail on disk is the WAL fsync
and the CPU-bound calls listed above; on tmpfs the max drops from 116.9 to 81.5 ms.

The final batch (`tooc-cp6`, steal mean 1.1%) also passes 5/5 with 0 in-close turnovers, and every
window gets at least 33 receives. Its tail is heavier, and its lulls ran about 40% more slices per run
(3,768 against 2,645 on average). The 298.6 ms gap is in an explicit `maintenance-5` step. The
largest gaps overall, up to 770 ms, fall in transition steps (the close and the adoption), outside
this track's slicing. Baseline-before steps: p99 25.2 ms, max 68.7 ms.

### Phase-mark ABAB and Chromium gate, slicing plus default

- **ABAB.** Grid continued play, app mode, 30 epochs, one box. A is 15f12c23 on c3 with phase
  marks (db664b840). B is the same plus this track up to the default (diag branch
  `diag/tooc-slice-phases`, never merge). Results in `.logs/realtime-resume-2026-11-10/tooc-abab/tooc-ph3`
  and `tooc-ph4`. Steal mean 2.3% and 1.7%, no stalled windows.

  | Run | Result | Rollover windows p50 / p95 / max | In-close turnovers |
  |---|---|---|---|
  | ph3 A1 | pass | 801 / 2299 / 4630 ms | 13 |
  | ph3 B1 | census collision (fixed by 6a3260c98, above) | n/a | n/a |
  | ph3 A2 | pass | 2766 / 5859 / 7232 ms | 13 |
  | ph3 B2 | pass | 506 / 833 / 913 ms | 0 |
  | ph4 A1 | **fail**: receive window, 22 receives against more than 25 | 2111 / 4294 / 5566 ms | 14 |
  | ph4 B1 | **fail**: `followRollover`, writer epoch 6 against creator 7 (below) | n/a | n/a |
  | ph4 A2 | pass | 1349 / 4317 / 6956 ms | 13 |
  | ph4 B2 | pass | 636 / 1211 / 1337 ms | 0 |

  The B windows match the pre-slicing fix (445 to 634 ms p50, 829 to 875 ms max). The lull's wall
  time is unchanged by slicing: maintained creator lulls take a median of 2.45 s (ph3 B2), against
  2.29 and 3.05 s before slicing.
- **ph4 B1 (open).** The member's install of one rollover took 10.8 s, while the median is about
  1 s and the longest of 98 installs in seven other sliced runs is 2.05 s. During it, the
  creator's scheduled lull ran for 7.3 s in the same process, against a median of 2.45 s. The
  process was CPU-bound throughout: 13.3 s of CPU in 10.8 s of wall, timer gaps p50 25 ms, max
  272 ms. Meanwhile the creator's policy rolled over again on the Writer's settled moves (budget
  trigger). When the Writer reached the epoch `followRollover` had waited for, the creator was one
  epoch ahead, and the equality check failed. `followRollover` is off limits, so it is unchanged.
  This is the co-located overlap above in its worst form: a creator lull and a member install
  share one event loop, and slice turns do not wait behind foreground work.
- **ph6 (one more ABAB pair, coordinator item 5).** Same A (db664b840). B is 7b6d204b8 (this track
  through the default and its harness fixes). One box, steal sampled
  (`.logs/realtime-resume-2026-11-10/tooc-abab/tooc-ph6`).

  | Run | Result | Rollover windows over 3 s | In-close turnovers | Creator lulls maintained |
  |---|---|---|---|---|
  | A1 | pass (305 s) | 12 of 31 (max 7,457 ms) | 8 | 14 |
  | B1 | pass (227 s) | 0 of 30 | 0 | 27 |
  | A2 | pass (268 s) | 10 of 30 (max 6,698 ms) | 7 | 13 |
  | B2 | pass (229 s) | 0 of 30 | 0 | 27 |

  B did not fail `followRollover` again and A never failed, so there was nothing to investigate.
  ph4 B1 stays a single occurrence.
- **Chromium gate ×2**, 30 epochs, c3 plus 15f12c23 plus this track up to the default (diag
  branch `diag/tooc-c3-slice` 2af3b6445): both runs pass, with 0/0 missing. Member issue p50/p95 is
  96 ms / 1.7 s and 93 ms / 1.8 s, creator frame p99 19 ms, steal 0.4%
  (`gate-tooc-slice-cr1`). The base, 15f12c23 on c3, failed both of its runs earlier (above).

## A reopen's first close (decision row 116, 2026-12-02)

Continued play at 100 epochs reopens at epoch 30, so a close follows the reopen. This track's
30-epoch validation reopened at the very end, so no close ever did. At cand/int7-c5 that first close
turned the pool over inline with `resume: true` on every run.

- **Why.** The lull before the reopen completed a turnover at the epoch's boundary. The token that
  tells the close "already done" is process local (G10), so the reopen loses it. The reopened
  session finds the turnover receipt, and the close kept a copy of it taken when it bound. Nothing
  lulled after a reopen, and a lull with no pool pressure answered "not-needed".
- **Fix.** A reopen whose activation finds a resume the next close would owe requests the epoch's
  lull at open. That lull counts the close's resume rule as work and hands over the token. The close
  reads the receipt live. Other opens request nothing.
- **Trade-off.** Such a reopen may run one extra lull in that epoch (row 116; row 70's one lull per
  epoch otherwise stands). It does the turnover the close would otherwise do inline.
- **Model.** `packages/node/formal/pool-turnover-reopen.qnt`.
- **Open item.** A quiet reopen between an adoption and the lull it requested loses that lull, and
  the next close turns the pool over inline on pressure. This is present at c5 and recorded in the
  model as `initReopenWhileHeld`. It is a follow-up.

## The creator lull admits arrivals per step (decision row 118, 2026-12-02)

Continued play in app mode settled ~3x slower after a rollover at cand/int7-c5 than at c4 on the
same box (40 epochs: p50 3.6 s at c4, 10.5 s at c5b). c4 ran no scheduled lull in continued play;
d0d9c28a9 turned this track's per-close lull on there (default on every host since row 101).

- **Why.** The creator's lull ran as one deferrable readiness boundary: the ledger decision, every
  bounded pass and the capture. The Writer's replayed moves reach the creator at the Writer's
  install, which falls inside that lull, and G23 queues them FIFO behind the whole boundary: 3 to
  7 s per transition, and again on the rollover those moves trigger. Turning the lull off at the c5b
  tip brought settle back to c4's level and brought the in-close turnover back (this track's check
  failed), so the lull's single boundary was the hold.
- **Fix.** Each bounded step of an ordinary creator lull runs in a boundary of its own, as the
  recipient lull's steps already do. A move that arrives during a step waits for that step only; the
  lull releases its maintenance job between steps, the retained moves are admitted with their full
  checks, and the next step's deferrable boundary enters only with no pending ingress. The
  transport's queue hands the plane one arrival at a time (the next once the prior one's job
  settles), so the lull requests the next step only once no ingress job is queued or running, or
  after 2 s; a first cut without this admitted one arrival per gap between steps. Each pass
  seals its own census; between steps the passes keep only immutable syntax and signed evidence
  (G10, G11). The capture runs in the last step's slot. A resume run stays one boundary.
- **This track's rules are kept.** A waiting seal still stops the lull at a step boundary only where
  its close is clean, and the session's lull barrier keeps the close out between two steps, so the
  close never turns the pool over inline. A step that cannot enter within 2 s (or that another close
  owner pre-empts) ends the lull with the rest owed, as a pre-empted lull does.
- **G23 is unchanged.** Arrivals still queue FIFO, nothing is dropped, provenance is rechecked at
  admission; the queue is per step instead of per lull. `readinessIngressHold` is untouched.
- **Cost.** A lull with arrivals takes longer end to end (the admitted moves run between its steps);
  creator local issues still wait for the whole lull behind `poolMaintenanceBarrier` (unchanged,
  a possible follow-up).
- **Model.** `packages/node/formal/creator-lull-per-pass.qnt`: the whole-lull boundary violates
  `boundedArrivalWait`; the per-step lull keeps it with `censusFixedInPass`, `ingressG23` and
  `noInlineTurnover`.
- **Evidence.** Box bx_rf23teek: the RED fails at 464ff0bea and passes at 390b60cd4 and 7fb0ec820 (rows admitted with 0 later steps; lulls 3.1-4.5 s, admission 1.4-2.1 s after delivery); creator-lull-preempt, scheduled-lull-default, track-z readiness-hold, journal-drain-ack-owed, creator-lull-reopen-resume, track-z-room-database-default, native-directory-census-held-lock and the node recovery-pool suites pass (.logs/realtime-resume-2026-11-10/settle-b/tests). Continued play (Grid, app mode, same box bx_rf23teek, steal 0.6-4.2%): settle p50 at the fix 4.5, 3.7 and 5.6 s against c4 7e16ee276 3.5 and 5.8 s and c5b 36fd306a4 9.8 s (6 transitions over 10 s); a 100-epoch run at the fix passes (settle p50 4.6 s, max 8.4 s); every run at the fix passes, including Track 50's no-inline-turnover assertion (.logs/realtime-resume-2026-11-10/settle-b/runs/rf-*).

### Amendment: an arrival between two steps can meet a held drain (2026-12-02)

- **Regression.** At cand/int7-c5c the carrier-cap room (`tests/app-observation-carrier-cap-native.test.ts`) failed
  with "canonical value exceeds byte limit", where c5b passed. The journal carrier did not grow between steps.
  The per-step cut released the boundary after a pass that drained the live journal but still owed a fresh pass
  (`fresh-summary-required`). That leaves a held drain: complete and unacknowledged, with every read also
  carrying `drainSource`, the store's reconstruction of the pre-drain journal.
- **How the room stopped.** The arrivals admitted between the steps ran the ordinary acquisition. Its journal
  membership readback compared one encode of the whole read, `drainSource` included, and that went past the
  close's 786,432-byte per-carrier cap and failed untyped. The move stayed retained, and the next step waited out
  its 2 s bound. The lull then ended with the drain owed, and every later acquisition (the creator's own move
  included) failed the same way.
- **Fix.** The store admits an append on a held drain (it fences only an incomplete drain), and the close's other
  journal readbacks already compare a read by its components. That readback now does the same
  (`closedJournalNativeObservationEqual`). The comparison is exactly as strict, because `drainSource` is a
  function of the compared fields. The ordinary path's fresh current-image check still compares one whole
  encode (it runs only on a missing or stale probe, and no traced run hit it); that is an open follow-up.
- **Rejected: fencing the step boundary while a drain is held.** It passes the carrier-cap room, but a move
  queued behind the draining pass then waits one more step. `tests/creator-lull-per-pass-ingress-native.test.ts`
  fails (epochs 4-8 each wait 1 later step), which gives back part of this row's benefit.
- **Model.** `packages/node/formal/creator-lull-per-pass.qnt`: `noUntypedRefusal` (in `safety`) holds, with
  witness `reachedWideDrainAdmission`. The c5c whole-encode readback (`initWholeEncode`) violates it. Under the
  one-boundary lull (`initWholeLullWholeEncode`, c5b) it holds, because no admission meets a held drain.
- **Evidence.** RED 373ab1ddd, model dc8f74ec4, fix 9cda7f940 (branch fix/settle-per-pass-carrier-cap). Boxes bx_fh7w34pn
  and bx_mcsqdxnz: the RED fails at itself (product code of cand/int7-c5c) with the byte-limit refusal and passes at the fix. The carrier-cap
  room passes 3 of 3 at the fix. The ingress test, the producer suite (71/71) and proof accounting (364/364) pass. The one
  carrier-cap failure on an earlier head was a read-only "creator unreachable" connection flap.
  `track-x-readiness-ingress-hold-red` fails at base as well. Fast-check against f19e7eae0 passes (0 need attention; 25
  chronic failures also fail at base). Continued play (box bx_fh7w34pn, steal 0.1-0.3%): settle p50/p95 at the fix 3.5/6.9 s
  and 3.1/6.5 s, against a68890836 at 5.5/9.0 s and 2.4/6.0 s (.logs/realtime-resume-2026-11-10/settle-cc).

## Received turnover pass cost: open items (2026-12-02)

The exact-byte decode scope (F1, `perf/turnover-pass-exact-bytes`), the exact received-certificate
open (F1b (a), `perf/turnover-pass-exact-encodes`) and the drained-scope plus received-authority
detached classification (F3, this branch) landed as candidates. What stays open:

- **F1b (b)/(c) dropped.** Checking carried issuance-row or retirement-image bytes with the exact
  decoder costs 0.65 to 0.82 times the encode it would replace, out of about 10 ms per pass.
- **x6 dropped.** A member's closed scope whose journal rows lie outside the creator's Cut needs
  the held settled-source (R5) and installed-floor (R5b) reads; detaching the rest of that held
  classification saves about 56 ms per held pass (lap 288 ms median, R5 206 ms, detached 38 ms).
- **R5 settled-source facts can regress.** `settledLocalSourceFacts` depends on prunable issued
  rows, the current registration, own-epoch fences and the settlement plan, so any detached use of
  them needs an installer recheck (G9), not a monotonicity argument.
- **Stage-1 received-authority read parked.** Stage-1 reconciliation still declines at x3 for
  envelope-authenticated scopes (epochs 25 to 30 in the 4x Grid leg); the expected gain is small.
- **R5 read cost.** The settled-source reads take about 200 ms per held member pass, the first pass
  of each epoch; a possible future track.
