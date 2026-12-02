# Lag loop T3: serve the successor at activation, with the adoption tail behind an ingress hold

Status: design for review. Model only (`packages/node/formal/successor-serving-tail-hold.qnt`). No product
code until the owner decides row 61.

## Problem

In a real-time game the member's moves made in the creator's seal-to-offer window are displaced. The member
replaces them at its next install, which makes that install long, and a long install carries into the next
epoch: the lag loop. The window's length is the offer lateness W. With W at 2-3 s, the lag-loop model's frontier
(lag-loop.qnt) puts the LONG budget at 9-9.5 s and the leftover abstraction never enters the regime. Today W is
4.5-7.5 s at 4x.

Measured at 4x (diag/c5d-prepdep 5b4191cb, seal start to adopt end; the offer follows about 0.1 s later):

| leg | p50 | p95 | max | epochs over 4 s |
|---|---|---|---|---|
| gate loop e1 | 4.99 | 5.65 | 5.81 | 24/28 |
| gate loop e2 | 4.53 | 7.37 | 7.52 | 19/29 |

Most of it is the adoption tail that runs after the successor plane is active:
- publishAccepted plus the settlement drain, whose fence quotes a complete census: about 1.7-1.8 s at p50.
- Ordinary readiness: about 0.4 s.

The successor material is served, and the offer published, only after that tail (decision row 61), so all of
it is offer lateness.

Moving serving to activation, by subtracting the publishAcceptedDrain and readiness laps from each real
epoch:

| leg | p50 (s) | max (s) | epochs over 4 s |
|---|---|---|---|
| gate loop e1 | 4.99 → 2.74 | 5.81 → 3.46 | 24 → 0 |
| gate loop e2 | 4.53 → 2.64 | 7.52 → 4.22 | 19 → 3 |

That puts W in the model's 2-3 s band. Other levers are smaller or not lawful:
- Readiness alone off the serving gate: -0.5 to -0.9 s.
- Fence cold-quote reuse of the close's reads: breaks G11 (creator-fence-single-custody.qnt).
- Seal reacquireSources: conflicts with G12.

The stability margin today is thin. In a same-day 2+2 ABBA at a fixed 3 s member placement schedule (4x, builds
13facc7e and 5b4191cb), the two boxes behaved differently:
- Box bx_du9agqrr is about 35% slower single-threaded than the other (node sha256 micro-benchmark: 341-360 ms
  against 259 ms) and had steal bursts up to 40%. It ran away on both builds. Epochs 1-7 looked normal; from
  epoch 8-10, epochs stretched from 11 s to 20-49 s and installs averaged 6.5-8.9 s.
- The other box stayed at about 11 s epochs and 3.0-3.2 s installs on both builds.

A cadence that is stable on one box is unstable on a modestly slower one, so W has to come down with margin, not
just below the edge.

Row 61's rationale was "No shipped page or harness needs a Writer to receive successor material before
adoption, so the guard costs no latency." With play during rollovers, the guard costs most of W.

## The order today (packages/node/src/v3-room.ts)

1. performCreatorSuccessorAdoption:
   - verify, stage, beginRoomHeadAdvance
   - publishStagedCreatorSuccessorAdoption: the generation is Adopted
   - commitRoomHeadAdvance
   - activateCreatorSuccessorAdoption: the successor plane is current and its topic is bound
   - predecessor deactivate, bindCurrentCreatorClose
   - installSuccessorProjectionBase, commitSuccessorProjection
   - then the TAIL: publishAccepted, drainRebaseOutbox (the fence), prepareCurrentCreatorOrdinaryReadiness,
     predecessorClose.stop
2. A tail failure is the room's terminal failure (terminalFailure, shutdown).
3. adoptCreatorSuccessor resolves after the tail. Only then does successorAdopted() hold. That predicate
   requires creatorSuccessorAdoptionTask === undefined, so it gates the material server
   (holdUntilSuccessorAdopted).
4. The rollover policy (examples/v3-room/src/rollover.ts roll) exports and publishes the offer after
   adoptCreatorSuccessor resolves.

The known limit at tests/track-x-play-through-rollover-red.test.ts:298-313 (row 60, option C) is what happens
when a Writer reaches the successor plane before the tail. Its row lands on the plane before the fence, as
pending ingress, and perturbs the fence's census. The fix that comment names is option A: the readiness ingress
hold taken atomically when the successor registration activates, held through the tail, released on every path.

## Proposed order (option A)

Creator, inside performCreatorSuccessorAdoption:
1. Activation takes the hold atomically. activateCreatorSuccessorAdoption creates the successor registration with
   readinessIngressHold already set (an activation option), before its topic is bound, so no arrival can reach the
   plane between activation and the hold. It is the existing row-51 mechanism (holdV3IngressForReadiness):
   - an arrival is captured (captureBeforeBarrier) and waits on the barrier outside the plane's FIFO and outside
     pending ingress, charged to the bounded input pool;
   - after the release it enters the FIFO in arrival order and goes through ordinary capture, authentication and
     admission.
2. Serving opens once the projection is committed (commitSuccessorProjection), while the hold is held.
   - The serving predicate becomes "activated successor projection committed and (hold held or adoption
     settled)".
   - The adoption's serving release (releaseSuccessorServingHolds) also fires at that point.
3. The offer is exported and published at that point. adoptCreatorSuccessor gains an "activated" signal (a second
   promise, or an onSuccessorActivated hook) that the rollover policy awaits before exportCreatorSuccessor and
   publishSuccessor. exportCreatorSuccessor reads the Adopted generation, which is durable by then. The settled
   promise still resolves after the tail.
4. The tail runs unchanged under the hold: publishAccepted, the drain with its fence, then readiness.
   - Readiness nests: prepareCreatorOrdinaryReadiness sees the adoption's hold and does not take its own.
     Today holdV3IngressForReadiness throws when a hold exists, so it gains an "owned by the enclosing
     adoption" path.
5. The hold is released on every path:
   - success, after readiness and before predecessorClose.stop;
   - terminal failure, with the plane's shutdown (the barrier resolves and the jobs see a revoked plane);
   - room close.

Member: unchanged. It installs while the creator's tail runs. Its rows wait in the creator's input pool and are
admitted, in order, after the release.

Creator's own moves: unchanged. The room holds them for the adoption (releaseHeldIssues runs when
adoptCreatorSuccessor settles), so they are held, never refused.
- The hold must NOT be built from pending ingress plus drainingPendingIngress.
  prospectiveCreatorRuntimeCensusOverhead (v3-live.ts:22331) refuses a creator local append while
  drainingPendingIngress is set, so the creator's own moves and its settlement fence would fail.
- The model makes this an explicit mode ("pendingHold") with the invariant creatorOwnMovesAccepted.

## Failure paths and G15/G17 (a failed tail resumes forward)

- **Before serving opens:** an activation failure (activated.ok false), a close-rebind failure (failCloseRebind),
  or a session close before the projection commit. Same as today: no member can have the successor material.
- **Tail failure** (publishAccepted, drain, fence or readiness throws) after serving opened. Today this is the
  room's terminal failure, and that does not change:
  - the plane shuts down;
  - the hold is released with it;
  - the rows waiting in the input pool are refused to delivery repair, as a revoked plane's jobs are today, and
    stay undelivered moves of the member, which offers them again;
  - nothing is half-admitted (G23).
- **The Adopted generation is durable before serving opens:**
  - publishStaged and the room-head commit both precede activation;
  - the reopened room therefore starts at that successor, never at the predecessor or at another successor;
  - it runs its startup tail (startup publishAccepted, drain and readiness, rebasePromise) under the startup
    order of row 51.
- **A member that installed the successor** during the failed tail installed exactly the generation the creator
  resumes, so G15 and G17 hold: forward-only generations, no rollback of an installed successor.
- **Serving on the reopened room:** it still waits for startupServingReady, as today. A member that already
  installed does not need it, and one that did not install waits as it does today.
- **To confirm in code before building:** an Adopted generation whose tail failed always reopens forward. Two
  places need checking:
  - recoverSettlementOwner and the startup path when openedRoomHeadState.pending is null and stable names the
    successor (the room-head commit precedes activation);
  - that no repair path re-runs the predecessor's close.

  The model's tailFail and reopenForward assume exactly this, with the invariants noRollback and
  servedIsAdopted.

## Bounds (G21)

- The pool is the existing bounded input pool.
- At 4x a member places a block every 0.4-3 s, and movement is ephemeral (owner decision 2026-11-21). A 2-3 s
  tail therefore holds well under ten rows.
- An arrival over the bound is refused with a typed retryable error and named to delivery repair (the existing
  InputCaptureCapacityError path), not dropped.

## RED

1. **Un-skip** the fixture-only case at tests/track-x-play-through-rollover-red.test.ts:313. A Writer that
   installs and plays before the creator's tail ends must leave the creator live, and every Writer row must be
   admitted after the tail.
2. **Timing and work** (native, tests/app-rollover-* shape):
   - the creator's successor material is served, and the offer published, before the adoption's settle.fence
     stage starts;
   - the creator's fence census counts 0 received rows (no row admitted or pending on the successor plane
     before the fence quotes);
   - the creator's settled adoption resolves after its readiness.

   At the RED commit the offer is published after readiness, so (2) fails.

## Model

`packages/node/formal/successor-serving-tail-hold.qnt`, registered in scripts/quint/manifest.json.

Modes:
- "today"
- "fix" (option A)
- "noHold" (serve at activation with no hold)
- "pendingHold" (hold arrivals as pending ingress under drainingPendingIngress)

Invariants:
- fenceCensusUnperturbed
- creatorOwnMovesAccepted
- noLoss
- order
- poolBounded
- holdScope
- noRollback
- servedIsAdopted
- servingOpenWhileTailRuns (latency)

Checks:
- step (fix) holds all of them.
- stepToday holds safety and violates servingOpenWhileTailRuns.
- stepNoHold violates fenceCensusUnperturbed.
- stepPendingHold violates creatorOwnMovesAccepted.

Runs cover serving during the tail, today's order, the two mutants, a failed tail that reopens forward, and a
stop that returns pooled rows.

Results on bx_du9agqrr (quint 0.32.0, seed 7, 2000 samples, 24 steps):
- The 7 runs pass.
- step holds all ten invariants and reaches all seven witnesses.
- stepToday holds safety and violates servingOpenWhileTailRuns.
- stepNoHold violates fenceCensusUnperturbed.
- stepPendingHold violates creatorOwnMovesAccepted.

## G rules

| rule | effect |
|---|---|
| G2, G3, G28 | A Writer is never deaf: its rows wait and are admitted, or are refused with a retryable error to delivery repair. |
| G5 | Unchanged. |
| G11 | The fence's census is the one its custody priced: no received row enters the plane before it (fenceCensusUnperturbed). |
| G12 | The hold orders ingress, it does not exclude native writers. Native exclusion is unchanged. |
| G15, G17 | Serving opens only after the Adopted generation is durable, and a failed tail reopens forward at it. |
| G21 | The existing bounded input pool. |
| G22 | The fence's charge and census bytes are unchanged. |
| G23 | FIFO, nothing dropped, every row through full admission and rechecked provenance after the release. |
| G26 | Unchanged. |

## Decision needed (owner)

Amend row 61 so that the successor material server answers once the creator has activated the adopted successor
and committed its projection, with the successor plane's ingress held until the adoption tail (publication,
settlement drain, readiness) completes. Today it answers only after the tail.

The storage-level exports stay as recorded.
