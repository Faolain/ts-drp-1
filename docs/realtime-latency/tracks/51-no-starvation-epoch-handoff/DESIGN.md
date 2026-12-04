# No starvation at the epoch handoff (design, no code)

Status: design for the owner's decision. Branch `design/no-starvation-epoch-handoff`, from `cand/int7-c6` 1cadffa97.
Model: [`packages/node/formal/epoch-handoff-starvation.qnt`](../../../../packages/node/formal/epoch-handoff-starvation.qnt)
(registered in `scripts/quint/manifest.json`). Evidence: `<evidence>` = `.logs/realtime-resume-2026-11-10/no-starvation/`
(RESUME.md, model-runs/, trace/, tools/). Prior work: `.logs/realtime-resume-2026-11-10/member-issue-install-wait/`
(LAG-LOOP.md, B1-DESIGN.md, L3-L4.md, FRONTIER.md) and `creator-frontier/RESUME.md` Findings 1-2.

The owner's bar (2026-12-03): phone speed or a slow CPU must never cause a clog. A slower CPU may make work take
linearly longer, never queueing, starvation or seconds of lag. A budget ("installs must finish within X s") is not an
answer, because a slower phone breaks any fixed budget. This note gives the structural answer. Cutting install costs is
a separate track (`perf/recovery-role-sizing-memo`); nothing here depends on it, and it still helps.

## 1. The property that turns a slow member into starvation

**A member's row can be admitted only inside a window whose length is "creator period minus member install time",
and nothing in the system keeps that window positive.** Three rules together create it:

1. **The row is bound to one epoch.** The creator authenticates a received row only when its anchor equals the anchor
   of the creator's open plane: `if (preimage.anchor !== input.expectedAnchor) return undefined;`
   (`packages/protocol-v3/src/index.ts:3836`), with `expectedAnchor = payload.provenance.anchorDigest`
   (`packages/node/src/v3-live.ts:8317`, called by the live ingress at `v3-live.ts:8833`). The refusal is logged as
   `::v3-ingress not-authenticated` (`v3-live.ts:8846`). A row that arrives while the creator seals its epoch meets
   the closing plane, whose pending ingress is released at the fold (row 89), so it is displaced too.
2. **A member can sign at an epoch only after installing it, and nothing else moves its rows forward.** Moves made
   during an install are held for the whole install (`v3-room.ts:6640-6668`). A displaced row reaches the creator
   only through the member's own next install, which replays it (the settlement drain). Rule R
   (`v3-room.ts:1986-1995`) leaves replacements for the next install when the reached epoch is already closed.
   Rule C (`carryHeldIssues`, `v3-room.ts:6701-6720`, decided at `v3-room.ts:11205-11217`) carries held moves to the
   next install once; a move carried once goes out into the closed epoch and is displaced.
3. **The creator's cadence ignores member progress.** The creator seals when any author reaches 7 admitted moves, or
   after 30 s idle (`examples/v3-room/src/rollover.ts:714-719` `overBudget`, `721-787` `roll`;
   `examples/grid/src/rollover.ts:19`). Member installs are not an input.

So member rows for epoch e are admitted only between the member's install end and the creator's next seal start
(`window = next seal start − install end`). **When the window is negative, it is negative for every row, so
throughput drops from all to zero. It does not degrade in proportion.** Every refused row then makes the next install
longer (L3 in L3-L4.md: replays, inline turnover over classified scopes, outbox scan, dependency custody). That keeps
the window negative after the cause has gone. The regime is absorbing: in gate-dsfix4x-0113-1 the creator admits zero
member rows for 30 epochs while input continues, and the backlog commits only after play stops.

It is not only a 4x problem. In the c6 leg gate-g80-b2 (1x, unthrottled, steal 0.2%), one slow creator epoch
(epoch 5's seal took 4.1 s, publish 4.6 s after seal start) pushes 1x member installs to 2.0-3.1 s against a 3.5-4.9 s
period. The windows are then 0.4, 0.2, -0.1, -0.3, -0.3 and 0.3 s at epochs 5-10, and the creator refuses 7-24 member
rows per epoch there. It takes 6 epochs to recover. Member block → creator render is p50 2.1 s, p95 9.1 s, max 33 s, and
the leg fails the hard render gate. The passing leg g80-b1 has windows of 1.0-2.9 s, but the creator still refuses 1-19
member rows in most epochs (the blind window at each seal), and member → creator render is p50 1.4 s, p95 3.7 s
(`<evidence>/g80-epoch-refusals.txt`, tool `tools/epoch-refusals.py`).

Note on the tool: `epoch-timeline.py`'s `creatorMemberCommits` column reads only `*-omo-diag.jsonl`. Current gate
legs (gate-g80-*) do not write that file, so its 0 means "no data", not "no commits". `epoch-refusals.py` counts the
creator's not-authenticated refusals per epoch instead.

Targeted measurement (bx_z4g6j79f, native move trace from `fix/creator-frontier-stall` 3569c5988, whole process on
one core, 10x = 9 busy loops on that core, steal 0.00%; `<evidence>/trace/ns-node-{1x,10x}`):

| stage | 1x | 10x |
|---|---|---|
| member install | 0.29-0.44 s | 3.3-3.7 s |
| creator seal / adopt | 0.15-0.20 / 0.25-0.33 s | 1.6-1.7 / 2.7-3.0 s |
| writer move mid-seal or mid-adopt: refused not-authenticated, then visible only via its replacement | 15-16 refusals, 0.77-1.16 s | 15-16 refusals, 8.1-10.5 s |
| writer move mid-install: install hold | 0.29 s | 3.3 s |
| steady writer move admitted at the creator | 30-85 ms | 0.3-0.9 s |

Each stage scales about linearly with CPU. The harness sequences rollovers after installs, so it cannot enter the race.
The model covers the race. In the browser, installs are 3-10x the native ones (0.98 s at 1x in gate-hp3, 2.7-10 s at
4x), which puts a 4-10x phone past the cliff.

## 2. Options

The target property: under any member speed, a member with continuous input has a row admitted within K epochs, the
backlog stays bounded, and a move waits at most a time linear in the member's speed. Each option is checked against
G1-G28 (`specs/bounded-storage-lifecycle/golden-path-guarantees.md`), with G10, G11, G21 and G22 in full.

### O1. Carry-in: the creator admits a late row anchored to one of its last K closed epochs

**What changes.**
- (a) The creator keeps, for each of its last K closed epochs, the signed anchor, the sealed per-author frontier of
  the cut and the ACL digest. Those are signed facts, about 1 KB per epoch.
- (b) A received row whose anchor is one of those epochs is authenticated against that epoch: signature, the author
  authorized at the source epoch and at the current one, and every dependency in that epoch's cut or already
  carried. That is the existing portable-settlement-source check (`v3-live.ts:6737-7080`), which already
  authenticates a row against its source epoch's signed anchor preimage.
- (c) The row must lie outside every later cut (its author sequence is above the sealed frontiers) and must be next in
  its author's sequence (contiguous).
- (d) The creator then admits it into the open epoch through a **creator carry-in row** (a new control operation,
  `$drp.carry-in.v1`). The carry-in row is signed at the current anchor and embeds the member's exact signed row
  bytes plus their source reference. It is batched: one carry-in row per creator issue slot, at most 16 rows and
  64 KiB.
- (e) Rows that arrive while the creator seals are kept for the successor instead of released (row 89 changes for
  rows anchored to the closing epoch). They go through the bounded FIFO that same-epoch recovery already uses
  (`collectLateIngress` / `reofferCarriedRow`, `v3-live.ts:9330-9395`, model `plane-recovery-pending-carry.qnt`).
- (f) The member's settlement plan treats "carried by the creator, in a signed cut" as terminal for that row. It
  replays a row only from an install whose target is past the row's anchor + K, when the installed cuts show whether
  the row was carried (the replay horizon).

**Safety argument.**
- *No forgery or replay:* the row's own signature is verified at its own anchor, which must lie on the creator's own
  chain within K. A row from another lineage, a restore or a fork is refused (G17).
- *No double admission:* the author sequence is above every sealed frontier, the creator keeps a carried ledger keyed
  by author and sequence, and the member's replay horizon never replays a row the creator may still carry. The model's
  `exactlyOnce` fails without the horizon.
- *Author order:* contiguity, plus the sealing plane's arrivals carried ahead of later ones. The model's `contiguous`
  fails when they are released as today. Track 46 is unchanged: replacements keep their origin, and row 120's
  supersession still applies.
- *Current authority:* a member removed at e+1 cannot inject an e row into e+1, because the current ACL is checked
  too.

| Guarantee | Why it holds under O1 |
|---|---|
| G10 | Only signed facts outlive their epoch: anchors, frontiers and ACL digests. No native currency is carried. |
| G11 | The carried ledger and the retained-anchor set are read and written inside the creator's existing admission transaction, as received appends are today. |
| G21 | K = 3 epochs. At most `maxEpochVertices` carried rows per author per epoch. Carry-in row cap 16 rows / 64 KiB. Sealing FIFO bounded by the existing carry `maxEntries` / `maxBytes`. All are reviewed limits. |
| G22 | Each embedded source pays its own verification charge (operation-local, no refund). The reservation precedes the carry-in row's signature. |
| G25 | A new control operation: rooms opt in through a room parameter, and older builds refuse such a room, so the change fails closed. |
| G7, G14, G27 | Retirement gains one R5-chain clause: an outside row is collectible once a carry-in row naming it is in a later signed cut (census-proven, as R5-chain row 65). |
| G26 | No check is relaxed. The anchor check gains a second accepted anchor set, each anchor checked exactly. |

**Extra work and bytes.** Creator: one signature check plus a frontier lookup per late row (about 1 ms at 1x), and one
creator issue per batch. Bytes per carried row: the original row plus about 100 B of reference (0.4-0.7 KB for a Grid
placement). Late rows exist only near seals and for lagging members. In steady state there are none.

**Cold join.** A joiner from a snapshot of a later epoch never reads carry-in rows. A joiner that replays the open
epoch verifies the embedded rows against the last K anchors, which the snapshot then carries (K × about 1 KB).

**A 10x member.** Its rows are admitted on arrival, or at the creator's next adopt, as long as its plane is within K
epochs. It no longer displaces rows, so its installs stay at the short step: L3's feedback is cut. But its moves are
still held for its whole install (3.3 s native, 10+ s in the browser at 10x). In the model, O1 alone holds
noStarvation and backlogBounded at 1x, 4x and 10x, and fails holdShort (a held move waits the whole install).

**Representation alternative (O1b).** Members sign rows against an anchor window ("valid through base + K") and every
peer admits them directly, with no creator row. That avoids creator issuance capacity, but changes the vertex format
and every rule that assumes "row anchor = scope" (journal scopes, census classification, R5 retirement). The blast
radius is much larger. O1a is recommended.

### O2. Light install: the member keeps signing until the install's signing-critical tail

**What changes.** (O2a) While an install receives, fetches and stages, the member keeps signing on its installed
plane. Only the switch holds moves: activation plus the author fence. Measured, that tail (`adopt.stage +
adopt.activate + settle.fence`) is 0.28 s of a 0.98 s install at 1x (gate-hp3-w1x) and 0.86 s of 2.68 s at 4x
(gate-fx-c5d-w4) (`tools/install-split.py`). (O2b) Alternatively, or as well, show the move to peers over the
ephemeral or overlay plane until it is durable. That is visibility only.

**Safety argument.**
- G12: still one native issuance custody. The old plane signs until the fence, the fence is signed under the same
  custody, and nothing is signed on the old lineage after its fence (G17).
- G3: author order is kept, because new rows go after the fence, as today.

**Extra work and bytes.** None.

**Cold join.** None.

**A 10x member.** On its own, O2a makes things worse. Rows signed on the old plane during the install are anchored to
an epoch the creator has closed, so they are displaced, and the loop runs faster. The model's `narrow` mode fails
backlogBounded and noStarvation at 4x. O2a is safe only together with O1. O2b improves what peers see, not durable
admission or the backlog. Owner decision 1 keeps placements durable, and decision 12 defers the pending preview.

### O3. Seal cadence paced by member install acknowledgements, with a bound

**What changes.** The creator delays its seal until each active member acks its install, up to a bound T.

**Safety argument.** None needed.

**Extra work and bytes.** One small ack message per member per epoch.

**Cold join.** None.

**Why it fails.**
- G2 and the owner's bar: the creator's own budget (7 moves per epoch, set by its issuance image ceiling of about 38
  rows over 3 epochs) is spent before the slow member acks, so the creator's moves wait, and through them every fast
  player's. One slow phone clogs the room.
- With any bound T below the slow install, the 10x member still starves.
- A hostile member can stall seals up to T.

**A 10x member.** It still starves, and the creator is held as well. Model `ackPaced`: fails creatorNotHeld,
noStarvation, backlogBounded and waitLinear at 10x. **Rejected.**

### O4. Incremental install: cost proportional to the delta

**What changes.** The fixed tolls go: the inline turnover, dependency custody, and the outbox scan over the kept
backlog. Install cost then follows the rows that changed.

**Safety argument.** As in the cost tracks.

**Extra work and bytes.** Less work.

**Cold join.** None.

**A 10x member.** It is still a race: the window `P − W − install(s)` goes negative at a larger s, and rows are still
displaced at every seal. Model `incr` (every install at the short minimum, no L3 step): fails noStarvation and
waitLinear at 10x. **Worth doing, but it is a budget, not the fix.** It is being done elsewhere.

### Rejected variant: sign ahead on the offer

The member signs at the newest offer's anchor before installing it. That removes install time from the race
altogether. But local admission (the application state limit, row 96, and the ACL) would run against a state the
member has not computed. A row the creator then refuses leaves a gap in the author's sequence. This is the only design
with no speed ceiling at all. It needs its own protocol design (admission against the predecessor state plus a
creator-side typed "displaced" outcome), so it is recorded and not proposed.

### Options table

| Option | Cuts which link | 1x | 4x | 10x | G2 / owner bar | Protocol change | Size |
|---|---|---|---|---|---|---|---|
| today | none | waits up to 20 s, holds 3 s | starves | starves | violated | none | none |
| O1 carry-in alone | anchor equality, L3 feedback | holds | holds; hold = whole install | holds; hold = whole install | backlog ok; moves wait the install | new control op (G25) | L |
| O2a narrow hold alone | install hold | worse | starves | starves | violated | none | S |
| O2b ephemeral preview | none (visibility) | display only | display only | display only | backlog unchanged | none | S |
| O3 ack-paced cadence | creator cadence | creator held | creator held | starves, creator held | violated | ack message | M |
| O4 incremental install | install time (budget) | holds | holds | starves | budget | none | L (elsewhere) |
| **O1 + O2a (recommended)** | anchor equality, L3, install hold | holds | holds | holds (K = 3) | holds | new control op (G25) | L |

## 3. Model

`packages/node/formal/epoch-handoff-starvation.qnt`, module `epochHandoffStarvation`.

**Abstraction.** One step is 0.5 s at the creator, so an install can span several creator epochs. The model's state
is:
- the creator: open phase 3-9 s, then seal + adopt + export 0.5-4.5 s;
- the member: installed epoch, an install of target and remaining time, held moves;
- the member's backlog of displaced rows, and the rows the creator keeps while it seals;
- the rows carried into each creator epoch.

Install times at member speed s:
- short: s × 0.5-1 s;
- long (4 or more replays, L3): s × 1.5-3 s;
- signing tail: 0.5 / 1 / 2.5 s at 1x / 4x / 10x.

Input is continuous and open loop: at most 2 moves/s, at least one every 1.5 s. Modes: today, carry (O1), narrow
(O2a), rec (O1 + O2a + stale-plane hold + replay horizon), incr (O4), ackPaced (O3), and two mutants of rec. K = 3.

**Invariants.**
- `safety`: backlogBounded (backlog + held + kept ≤ 64, `V3_ROOM_LOCAL_BACKLOG_LIMIT`), noLoss, exactlyOnce,
  contiguous.
- `noStarvation`: a member with pending input has a row admitted within 4 creator epochs.
- `waitLinear`: the oldest pending move has waited at most the creator's blind window + one short install at speed
  s + the signing tail.
- `holdShort`: while the member is within K epochs, a held move waits only for the signing tail.
- `creatorNotHeld`: one slow member never holds the creator.

Simulation, seed 7, 500 samples × 240 steps (2 min of play), plus 2000 × 480 for the deep rows
(`<evidence>/model-runs/final`, `final-deep`). "holds" means no violation was found.

| init | safety | noStarvation | waitLinear | holdShort | creatorNotHeld |
|---|---|---|---|---|---|
| initToday1 | holds (2000 × 480) | holds (2000 × 480) | **violated** | **violated** | holds |
| initToday4 | **violated** (backlog) | **violated** | **violated** | **violated** | holds |
| initToday10 | **violated** (backlog) | **violated** | **violated** | **violated** | holds |
| initCarry (O1; 1, 4, 10x) | holds | holds (2000 × 480) | holds | **violated** | holds |
| initNarrow4 (O2a) | **violated** (backlog) | **violated** | **violated** | **violated** | holds |
| initIncr10 (O4) | holds | **violated** | **violated** | **violated** | holds |
| initAckPaced10 (O3) | **violated** (backlog) | **violated** | **violated** | **violated** | **violated** |
| **init (rec; 1, 4, 10x)** | **holds (2000 × 480, all_)** | **holds** | **holds** | **holds** | **holds** |
| initRec1 / initRec4 / initRec10 | holds | holds | holds | holds | holds |
| initRec10K2 (K = 2) | holds | **violated** | **violated** | holds | holds |
| initRecEager (mutant) | **violated** (exactlyOnce) | holds | holds | holds | holds |
| initRecDropRetained (mutant) | **violated** (contiguous, backlog) | **violated** | **violated** | holds | holds |

Worst waits found (`<evidence>/model-runs/bounds-final.txt`, 500 × 240):
- rec: worst pending move 5 s at 1x, 6 s at 4x, 10 s at 10x; worst hold 1 s, 1 s and 10 s. The 10x hold is the
  stale-plane case: one 10x install spans K epochs, so the member holds for that install (one install at its own
  speed, linear, never a queue). While the member is within K, holds stay at the signing tail (holdShort holds).
- today: 20 s at 1x (holds up to 3 s); unbounded at 4x (holds up to 24 s).
- O1 alone at 4x: 10 s, with holds up to 4 s (the whole install).

**What the residual of rec is.** The remaining worst case is a row made while the creator seals: it waits for the
creator's adopt (the model's W, up to 4.5 s). That is the creator's own cut time. It does not depend on the member,
and it shrinks with row 117 (serve and announce at activation) and the creator seal/adopt work. The member's own share
is the signing tail, linear in its speed.

**What K buys.** K = 2 holds at 1x and 4x but starves at 10x: one 10x install spans more than 2 short epochs, a row
lands beyond K, and L3's feedback returns. K = 3 holds at 10x. The condition is
`K ≥ 1 + install(s) / shortest epoch`. K = 3 is the deepest that keeps `K + 1 ≤ V3_SETTLEMENT_OWN_WINDOW_EPOCHS`
(4), so a row the creator did not carry is still replayed inside its window. Beyond that, a member needs a wider
window or the sign-ahead design above.

Apalache 0.56.1: `verify` of `safety` for `init` at depth 6: no violation (729 s; manifest, nightly). quint-ci: the
15 checks of this file pass (`run --filter epoch-handoff`); `coverage` lists all 146 files; `lint` 146 files, 0
findings.

## 4. Recommendation

**O1 + O2a: admit late rows at the creator, then stop holding moves for the whole install.** O1 removes the cliff and
the feedback: a late row costs the creator one check and is admitted, and the member never replays it. O2a then
shrinks the member's wait from the whole install to the switch, which is safe only because O1 carries the rows the old
plane signs. Neither alone meets the bar (model rows `initCarry`, `initNarrow4`).

Two rules come with it:
- **Stale plane.** Once the newest offer is K epochs past the member's plane, the member holds instead of signing rows
  the creator could not carry. An install that ends more than K epochs behind keeps its held moves for the next
  install.
- **Replay horizon.** The member replays only rows whose carry is decided.

Rule C and rule R stay as the fallback beyond K.

**What the owner must decide.**
1. **Protocol addition (G25).** A creator-signed carry-in row that embeds a member's late row. New rooms opt in through
   a room parameter; existing rooms keep today's behaviour. The alternative O1b (anchor-window rows, no creator rows)
   has a larger blast radius.
2. **Carry depth K = 3**, the deepest the settlement window of 4 allows. It covers a member whose single install spans
   up to about 2 creator epochs: about 7-10 s at Grid's 3.5-5 s epochs, which is a 10x phone at today's 1x install
   cost. A slower device needs a wider settlement window, or the sign-ahead design.
3. **Creator issuance capacity.** Carry-in rows count against the creator's own issuance image (the reason Grid's
   budget is 7). With one batched carry-in row per creator issue slot, Grid's per-author budget may need to drop from
   7 to 6. That needs a measurement on `tests/app-rollover-ceiling-native.test.ts` before the number is fixed.
4. **Display (optional slice S5).** Peers show a row anchored within K on arrival through the presentation overlay
   (display only, G3; row 9 amended). Rows of a just-closed epoch are the ones the overlay cannot show today. This is
   what the hard render gate (decision 10) measures.

## 5. RED test shapes

1. **Starvation (native, `tests/no-starvation-slow-member-native.test.ts`).**
   - Setup: creator + Writer, Node SQLite, the shipped rollover policy with budget 2 moves. The Writer's install is
     delayed by an injected hook in its receive step, longer than the creator's period. The Writer places every
     250 ms.
   - RED: over 6 creator epochs the creator admits 0 Writer rows and logs not-authenticated for each.
   - GREEN: a Writer row is admitted in every epoch, and the backlog stays ≤ 8.
2. **Blind window.**
   - Setup: a Writer move issued mid-seal and one mid-adopt.
   - RED: refused not-authenticated, visible only after the next install's replay (0.8-1.2 s at 1x, 8-10 s at 10x in
     the trace).
   - GREEN: admitted at the creator's adopt through a carry-in row; creator admission ≤ adopt end + one admission.
3. **Exactly once.**
   - Setup: a row carried into epoch e+1 while the Writer installs e+1's predecessor offer.
   - GREEN: the Writer's plan marks the row carried and never replays it; the move is in the state once.
   - Mutant: replay at the next install, and the move is applied twice (model `initRecEager`).
4. **Contiguity.**
   - Setup: rows kept while the creator seals.
   - GREEN: carried ahead of a later row of the same anchor.
   - Mutant: release them as today (row 89) and carry the later row; the author sequence has a gap (model
     `initRecDropRetained`).
5. **Narrow hold.**
   - Setup: a move issued during the Writer's receive step.
   - GREEN: signed on the old plane and carried. The install's hold span (`room.wait.install-hold` in the move trace)
     is no longer than activate + fence.
6. **Bounds (G21, G22).** A row anchored K+1 back is refused carry-in and replayed. A carry-in row over 16 rows or
   64 KiB splits. The carried ledger never exceeds K epochs. Each embedded source is charged.
7. **Downgrade (G25).** An older build refuses a room with carry-in enabled, and refuses a carry-in row typed, with no
   state change.

## 6. Slice plan

| Slice | Content | Size |
|---|---|---|
| S0 | REDs 1-2 on c6; this model's safety part as a protocol model (exactly once, contiguity) | 2 days |
| S1 | Creator keeps rows that arrive while it seals, for the successor (bounded FIFO; the close's empty-pending-ingress requirement of row 89 still holds because the rows leave the closing plane) | 2-3 days, ~400 lines |
| S2 | Carry-in: K retained anchors/frontiers/ACL digests, verification through the portable-source path, `$drp.carry-in.v1` creator row, batching, carried ledger, room parameter (G25), REDs 6-7 | 1-1.5 weeks, ~1000 lines |
| S3 | Member settlement: terminal "carried" plan state (G16, closed enumeration as row 120), the R5-chain clause, the replay horizon; RED 3 | 1 week, ~600 lines |
| S4 | Narrow hold + stale-plane hold + stale release; rule C/R only beyond K; REDs 4-5 | 3-5 days, ~400 lines |
| S5 | Overlay shows rows anchored within K on arrival (display only) | 1-2 days, ~150 lines |
| S6 | Gate: Grid 1x (g80-type) and 4x browser legs, member issue and M→C render against the hard render gate | 1 day of box time |

S1 and S5 are independent of the protocol decision and can start first. S2 and S3 land together, because carry-in
without the plan state causes duplicate replays. S4 comes after S2/S3, since alone it makes things worse.
