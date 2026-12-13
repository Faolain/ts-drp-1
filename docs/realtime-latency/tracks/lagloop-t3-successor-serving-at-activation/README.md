# Lag loop T3: serve the successor at activation (option A)

Branch `perf/t3-serve-at-activation`, rebased onto `cand/int7-c5c` (8dacd95b2, c5b plus row 118). Not merged, not
pushed. Decision row 117, which amends row 61 and the clause of row 72 that depends on it. Design:
[DESIGN.md](DESIGN.md). Model: `packages/node/formal/successor-serving-tail-hold.qnt`.

## Brief

The owner approved option A on 2026-12-02: serve and announce each new epoch's successor once the creator's
adoption has activated it, and hold the creator's ingress through the rest of the adoption. Before, the successor
was served only after the whole adoption ended. Expected: 2.4 to 3.3 s less offer lateness at the worst epoch at
4x Chromium. The 4x budget: the offer comes at most 4.0 s after the seal starts, on every epoch.

## Change

- **The hold is taken at activation.** The successor's live plane gets the readiness ingress hold (row 51's
  barrier) in the same synchronous step that makes it current, before any row can reach it. A row that arrives
  waits outside the plane's queue and outside pending ingress, counted against the bounded input pool, and enters
  in arrival order when the hold is released. Readiness inside the adoption reuses the adoption's hold instead of
  taking its own.
- **Serving opens at the projection commit.** The Adopted successor is durable by then (published, room head
  committed) and its projection is committed. At that point the creator exports the successor again, so the offer
  carries the reattachment checkpoint, and its material server starts answering. Requests held before that point
  are ended and the Writer retries them (row 72's retry). The offer goes to the new
  `adoptCreatorSuccessor({ onServing })` hook. The adoption's promise still settles after the tail.
- **The tail runs behind the hold**: publication, then the settlement drain and its fence, then readiness. The hold
  is released after readiness, and the predecessor close's stop follows. A failed tail is still the room's terminal
  failure. The plane's shutdown releases the hold, and the waiting rows are refused to delivery repair. The
  reopened room starts at the Adopted successor.
- **The rollover policy** (`examples/v3-room/src/rollover.ts`, used by Grid, Canvas and Chat) publishes the offer
  when `onServing` fires. When it does not fire, the policy exports after the adoption as before.
- **The creator's own moves are unchanged.** The room holds them for the adoption and never refuses them.

## Commits

| commit | what |
|---|---|
| d8f88c79a | Model, registered in `scripts/quint/manifest.json` (the hold checks and the expected violations) |
| 286efec0a | Design note |
| 9ac375581 | RED: `tests/t3-serve-at-activation-red.test.ts`; the row-60 option-C case un-skipped as a guard |
| 60b824f65 | Fix; `track-x-successor-serving-gate-red` moved to the row-117 rule |
| 53f7aa724 | Prettier and lint on the added lines |
| 054afba4c | Docs: row 117, this README, the Tracks row |
| d5905bb05 | Test only: the late-failure gate test's base breakage repaired (broken since f7e1f3a2d, before ec7d04fb) |
| e49fccaa2 | Test: the late-failure gate test follows row 117 (row 61's cases kept for an adoption without the hold) |
| 87d4eaf80 | Model: held material requests are ended and retried, never answered by the replaced serving, never lost |

## Results

Verification ran on my own boat boxes (bx_cta5w2bv, bx_ywfma6g8). Each chain held a box lock, and the box HEAD
was checked before and after every test; no run was tainted. Logs are in
`.logs/realtime-resume-2026-11-10/t3-option-a/` (verify-c5c*, abba-t3c5c*).

- **RED.** `t3-serve-at-activation-red`: 4 of 4 fail at 9ac375581 and pass at the fix. The option-C guard passes
  at both commits.
- **Row 118's RED** (`creator-lull-per-pass-ingress-native`) passes on top of this change (2 of 2).
- **Successor serving and adoption suites pass:** material retry, readiness ingress hold (including a new case
  that pins the adoption hold's holders), hold close, Track Z hold, fence single custody, adoption host turn, the
  sealed-successor refusal, reopen and SIGKILL cases, phase 6a adoption commit and activation, unpublished
  adoption, material refusal, session bound, state-limit race, offer-first, 0c1f5b0u replay, delivery 3 of 3, slow member, the Track 50 suites, and the 18 app-rollover suites (policy, delivery Grid, many
  Writers, handback, given-back, capacity and refusal cases) from spec-int7-c5b.
- **Every remaining failure fails the same way at base c5c 8dacd95b2 on the box:** app-observation-carrier-cap-native,
  r9 Grid outcome transfer (2 cases), the 0b0a staged handoff (2), tm2-native-pub (the same case and counts), the
  late-failure test, the readiness-hold maintenance case, phase 6a adoption (2), handle identity (1), local author
  (1), product (4), and the 0c1f5b0v callback contract (2).
- **tm2-native-pub** is unchanged by this branch.
- **t50 late-failure** had been broken since f7e1f3a2d (2026-10-23), so it was already broken at ec7d04fb: the
  adoption moved inside a try/finally for its retained-read pauses, and the copied source then named
  `successorReadPause` out of scope. d5905bb05 repairs that alone, with assertions unchanged; the test then
  passes against v3-room.ts of ec7d04fbc, c4, c5b and c5c. e49fccaa2 moves it to row 117:
  - for the creator's own adoption, a final stop failure is still terminal;
  - nothing is served after it;
  - the room stays at the Adopted successor;
  - a request held before activation is ended and retried, never answered from the replaced serving;
  - row 61's original cases stay for an adoption that takes no hold.
- **Source-copy sweep:** each of the 76 tests that copy v3-room.ts source ran on a box at the tip (87d4eaf80) and
  at base c5c. No other test is broken by the `adoptCreatorSuccessor(options?)` signature. Only two differ: readiness-ingress-hold
  (16 passed at the tip against 15 at base, from the new case) and late-failure (4 passed at the tip, 2 failed at base).
- **Quint:** coverage lists all 130 .qnt files. The model's checks pass, including Apalache. The precedence lint
  from tooling/quint-precedence-lint finds nothing in this model; its one finding is in
  given-back-own-row-origin.qnt, which this branch does not touch.
- **Lint:** the lines this branch adds have 0 problems. A repo-wide `pnpm lint` cannot exit 0 at the base either
  (65,056 problems at 8dacd95b2).

### 4x Chromium Grid ABBA, one box (bx_ywfma6g8)

A = 43f4b1d4 (this change; same tree as 53f7aa724 apart from lint). B = 8dacd95b2. Legs ran in the order
A1 B1 B2 A2 A3 B3. A leg is void when its mean steal is over 15%.

| leg | steal mean / peak | bench before / after (ms) | seal→offer p50 / p95 / max (s) | epochs > 4 s | install p50 (s) | member issues > 5 s | M→C mean (s), blocks | C→M p50 / mean (s) |
|---|---|---|---|---|---|---|---|---|
| A1 | 4.4% / 38% | 345 / 296 | 4.44 / 9.01 / 10.74 | 22 of 32 | 11.94 | 30 | 42.8, 113 | 3.2 / 5.7 |
| B1 | 5.9% / 43% | 416 / 406 | 6.15 / 12.80 / 19.37 | 30 of 34 | 9.45 | 31 | 74.2, 51 | > 10 (max 57.4) / 14.0 |
| B2 | 8.0% / 42% | 227 / 208 | 5.14 / 12.61 / 26.40 | 26 of 34 | 9.42 | 30 | 136.6, 46 | 9.4 / 11.0 |
| A2 | 9.9% / 39% | 255 / 230 | 4.14 / 11.83 / 15.03 | 15 of 30 | 8.77 | 28 | 28.2, 140 | 3.3 / 5.5 |
| A3 | 28.2% / 56% (void) | 267 / 283 | 4.76 / 28.75 / 30.88 | 18 of 31 | 13.92 | 30 | 79.2, 102 | 4.0 / 12.8 |
| B3 | 17.0% / 61% (void) | 228 / 297 | 11.36 / 38.02 / 56.97 | 34 of 34 | 16.54 | 30 | 270.1, 40 | > 10 (max 151.1) / 28.6 |

The M→C median was over 10 s in every leg. The micro-benchmark varied by 2x between legs (208 to 416 ms), so
the box is noisy even when its steal is low.

What it shows, valid legs only:
- **Seal to offer.** p50 is 1.0 to 1.7 s lower, and the max epoch 8.6 to 11.4 s lower (from 19.4 and 26.4 s to
  10.7 and 15.0 s). Epochs over 4 s fall from 26-30 to 15-22.
- **Members' blocks reach the creator about 2.5 times as often** (113 and 140 against 51 and 46), and arrive
  sooner on average.
- **The creator's blocks reach members 2 to 3 times faster** (C→M mean 5.5-5.7 s against 11.0-14.0 s).
- **Member install p50 is mixed** (8.8 to 11.9 s against 9.4 s).
- **Member issues over 5 s stay at 28-31** on both builds, so that gate fails at the base too.

**The 4x budget is not met.** 15 to 22 epochs per run still take more than 4 s, and the worst takes 10.7 to
15.0 s. Offers come sooner, but seal and activation (seal 3 to 5 s under load, plus activation) still exceed 4 s on
many epochs.

## Found and fixed during the work

- **The offer at activation came from the seal's serving, which lacks the reattachment checkpoint.** Members then
  got "checkpoint-not-adopted" until the install deadline (delivery and carrier-cap suites). Serving at
  activation now exports the successor again.
- **The gate-red test's "no later than adoption completion" bound did not hold.** The re-export ends held
  responses, and the Writer's retry answers about 50 ms after completion. That bound was my own addition and was
  removed; the row-117 rule (no response before the projection commit) stays.

## Decisions (orchestrator, 2026-12-02)

- **Row 72's late-stop clause.** Accepted as a direct consequence of option A, and recorded in row 117. The
  late-failure test follows it (e49fccaa2).
- **The serving-gate rule.** Accepted: no response before the adoption activates the successor and commits its
  projection.
- **Held requests are ended and retried.** Accepted. The late-failure test shows a held request is ended, never
  answered from the replaced serving. `track-x-successor-serving-gate-red` shows the Writer's install still
  completes. The model shows none is lost or answered from the replaced serving (87d4eaf80).
- **T3 rides batch c7**, after the c5 and c6 gates.

## Open items
- **app-observation-carrier-cap-native fails at c5c without this change** (the orchestrator is handling it). It passed once at c5b. Base c5c fails
  in 2 of 2 runs (the first at round 1), this branch at round 2, and the candidate below at round 2. One candidate fix, releasing the hold after the
  predecessor's stop, did not help and is not on the branch (kept in worktree `ts-drp-wt/t3-cand-stophold`).
- **The 4x budget is open.** The remainder is in the seal itself, not T3.
