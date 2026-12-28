# How long does a rollover take?

28 December 2026 UTC · [Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Historical benchmarks](HISTORY.md) · [PR and issue index, including every #60–79 item](EVIDENCE.md) · [Raw measurements and scripts](evidence.tar.gz) · [Checksums](SHA256SUMS)

**The long tail predates the current game integration.** On the same machine, the version immediately before [#67](https://github.com/Faolain/ts-drp-1/pull/67) took 6.42 seconds for one rollover. On #67 one took 6.72 seconds. Both passed the original end-to-end test. Neither build required that a rollover finish in frame time. All ten durable blocks converged, both players resumed movement, and the next local placements on #67 took only 6.5 and 4.2 ms in that very same run.

There is evidence of genuine historical performance loss between c18 and c20 and partial recovery afterward. The more recent comparison below does **not** establish a new general regression on main. It also cannot rule out a slowdown for a particular stage, app, network or rare tail. Even the same implementation can take seconds under pressure.

## Same-machine Arena replay

One eight-vCPU Linux Boat VM, Chromium 161, two real WebGL players, worker-backed storage and the original local WebRTC fixtures. Three successful first-epoch runs per build. The test source was identical after normalizing two relay ports. The two added log points do not change the test's actions or timeouts. Each checkout used its own frozen dependencies and the same browser binary. The oldest build used an earlier Playwright. Two setup failures before any measurements are retained in the archive. We fixed the missing Grid import and native relay dependency and reran both starts.

Medians in ms without additional CPU competitors. The range is the observed minimum and maximum for the creator timer.

| Checkout | Creator rollover | Range | Both epochs observed | Next creator issue | Next member issue |
| --- | ---: | ---: | ---: | ---: | ---: |
| [#15 c21](https://github.com/Faolain/ts-drp-1/commit/12d1eb35b) | 1,373 | 1,313–1,417 | 2,431 | 85.7 | 123.6 |
| [#63, before #67](https://github.com/Faolain/ts-drp-1/commit/7f5396ac3) | 1,306 | 1,059–6,417 | 1,910 | 81.2 | 147.9 |
| [#67](https://github.com/Faolain/ts-drp-1/commit/1e7d01d54) | 1,273 | 818–6,716 | 2,477 | 6.5 | 5.9 |
| [#75, first parent of #73](https://github.com/Faolain/ts-drp-1/commit/587f3820c) | 923 | 837–1,172 | 1,519 | 5.3 | 8.6 |
| [#73](https://github.com/Faolain/ts-drp-1/commit/f8867cd70) | 810 | 809–854 | 1,442 | 6.2 | 10.7 |
| [Main at verification](https://github.com/Faolain/ts-drp-1/commit/aa2a7721b) | 803 | 583–834 | 1,774 | 7.9 | 13.0 |

The [creator clock](https://github.com/Faolain/ts-drp-1/blob/aa2a7721b/examples/threejs-arena/src/arena-room.ts) includes waiting for outstanding policy work, sealing, export, creator adoption and announcement. The [second clock](https://github.com/Faolain/ts-drp-1/blob/aa2a7721b/examples/threejs-arena/e2e/threejs-arena.spec.ts#L288-L357) ends after Playwright has polled both epochs. It includes IPC and polling delay. The difference between those medians is not a measure of installation work. The next placements occur after another 300 ms movement and telemetry checks.

Main took 331 ms longer at the median for both polls than #73. Its individual values were 1,019, 1,774 and 1,811 ms. With just three observations it would be premature to call that a regression. The test checks for no **additional** ephemeral authority mismatches after settling. Six of the 18 successful runs recorded nonzero cumulative counters, including all three on main. The counters did not increase after settling. There was no durable divergence.

### Same test with six competing CPU workers

In nine further runs we started six normal-priority CPU-bound processes before each test, rotated the build order and retained the same Chromium binary and checks. Each row is three runs, in ms. All nine converged. Under pressure the creator medians exceed a second on each build.

| Build | Median creator | Median both observed | Range for both | Next creator issue | Next member issue |
| --- | ---: | ---: | ---: | ---: | ---: |
| #67 | 1,706 | 3,131 | 2,185–4,228 | 12.5 | 12.4 |
| #73 | 1,719 | 3,312 | 2,885–3,806 | 10.0 | 24.0 |
| Main | 1,403 | 2,408 | 2,224–4,330 | 12.1 | 37.7 |

The median both-peer ordering reverses between idle and loaded runs. Main has the slowest individual loaded handoff at 4.33 seconds. Its member placements after the handoff took 9.4, 65.5 and 37.7 ms. Treat the spread as an unresolved performance problem. These first-epoch samples cannot determine p99 behavior over hundreds of epochs.

## What the millisecond claims cover

- [#67](https://github.com/Faolain/ts-drp-1/pull/67) removed repeated waits for subscribers. The historical 1.8 ms figure was a solo block issue. The before/after comparison above independently confirms a major improvement in the next two-player placements.
- [#71](https://github.com/Faolain/ts-drp-1/issues/71) caught a Writer waiting for background preparation. [#73](https://github.com/Faolain/ts-drp-1/pull/73) cut median first moves from 143 to 68 ms at epoch 4 and 118 to 37 ms at epoch 5. Its regression test checks SQL work and progress. We timed that interruption on main eight times. Medians were 90.43 and 17.91 ms. All eight original tests passed. Differences in harness, source maps and host preclude a direct timing comparison to the old table. Each run also emitted 78 ingress warnings, retained as counts in the Writer evidence.
- Some actual rollover stages did fall into the hundreds of milliseconds. Grid Track Z paused moves during rollover and measured seal 2,798 → 278 ms and member install 1,722 → 308 ms, while creator adoption went from 392 to 439 ms. The stages can overlap. In 900 archived Chat epochs the member started installing before the creator finished adopting every time.
- The [previous long run](https://github.com/Faolain/ts-drp-1/tree/30a77ece819f542ef8148441b07e6f020cd9c4c8/realtime-followup) scheduled a new edit every 2.6 seconds, forced a seal for every edit and waited for both peers before starting the next. Under six competitors the median from actual issue start to both confirmations was 2.84 seconds. **114.45 seconds was the worst delay before a scheduled edit could even start**. At the match deadline 275/300 edits were confirmed. Finishing the backlog took another 30.66 seconds. The 114 seconds measure accumulated waiting, not one rollover.

## Live input and the shipped world policy

[Draft #166](https://github.com/Faolain/ts-drp-1/pull/166) adds a separate fresh-input scenario. Both players move, turn, aim, fire and release throughout a 32.8-second match. They alternate placing 48 distinct durable cells every 500 ms. Each action runs on its own deadline without awaiting another player's confirmation. The game controls are fresh Playwright gestures. World placements call the real Arena bridge with aim-dependent height. They are test actions, not extra native Crimson gameplay features. The world uses the shipped automatic policy. A separate fixed-roster input room checkpoints once before play.

Times in ms. HUD p95 measures scheduled tick to browser readiness. Event p95 measures the slower player's key and fire events to remote native draw completion. World edit timing begins at the browser call and ends when that call has returned and both UI projections have shown the cell. The upper frame-time budgets are 50/100/200 ms at p95/p99/max.

| 48-edit match | HUD p95 | Event p95 | Edit p95 | Slowest edit | Timing verdict |
|---|---:|---:|---:|---:|---|
| Initial, idle | 33.0 | 37.74 | 118.8 | 175.4 | Pass |
| Initial, six competitors | 57.6 | 58.56 | 1328.1 | 3084.5 | Fail |
| Combined fixes, six competitors | 65.7 | 60.47 | 2106.8 | 3460.4 | Fail |
| Combined plus #158 sprite cache, six competitors | 68.9 | 68.44 | 1625.5 | 3362.3 | Fail |

Across these runs every match agreed on all 2,050 checkpoints, result, final framebuffer, and all 48 placements. In the initial loaded match the creator's edit appeared at the member in 272 ms at p95. Going the other way took 2,333 ms at p95. The two seats were already asymmetric when idle, at 26 and 174 ms. These are first projections for 24 unique edits per direction, not disk commit times.

The initial tree uses the branch list in the archived compose.sh through #156. The revised tree adds #161, #163, #164 and #165, with #145's storage callback in the shared binding helper. All 30 focused tests passed together. The last trial also enables the opt-in sprite cache from #158. One match per condition cannot establish a causal improvement. No latency threshold changed.

[Draft #162](https://github.com/Faolain/ts-drp-1/pull/162) provides the native comparison. It replayed the captured input pairs through two native viewers at the original cadence. All four pairs matched all 2,050 states, result and common pixel hashes. Direct replay passed four times. Live WebRTC passed both idle trials and failed both loaded trials. Under six competitors live event-to-draw p95 was 55.93 and 76.80 ms against 28.87 and 37.83 ms for replay. This removes browser scheduling, transport and durable work together. It does not isolate the cost of ts-drp alone.

## What to fix next

A ten-edit profile showed 4,218 creator and 3,754 member synchronous storage writes. Of those, 1,790 and 1,566 wrote just four bytes. Creator median wall time was 3.6 ms for four bytes and 3.7 ms for 8 KiB. This includes operating system waits. The next storage experiment should count writes per confirmed epoch and preserve commit, crash and full-disk behavior. The evidence points to write count, even though reducing redundant reads also helps individual operations.

The scheduling prototype reduced the median diagnostic delay from 7.3 to 5.3 ms. Player control p95 worsened in that single pair from 28.2 to 39.0 ms. It stays an experiment. A shorter internal wait alone does not demonstrate a player benefit.

| Draft | Reproduction and verification |
|---|---|
| [#161](https://github.com/Faolain/ts-drp-1/pull/161) | Keep a single returned move through an author fence. Red on the policy double, then 59 tests passed and one skipped. Native reachability of that refusal remains unconfirmed. |
| [#163](https://github.com/Faolain/ts-drp-1/pull/163) | Reuse overlapping reads within one recovered head. The interleaved SQLite experiment reduced blob reads 80 → 46 and stage plus publication median 36.0 → 28.4 ms with substantial host variation. |
| [#164](https://github.com/Faolain/ts-drp-1/pull/164) | Share successor activation and release the replacement if close binding throws. A native fault left a live replacement on main. 101 tests passed, including restart, full disk and recipient retry. The integration with [#145](https://github.com/Faolain/ts-drp-1/pull/145) must preserve its storage notification in the shared binding helper. |
| [#165](https://github.com/Faolain/ts-drp-1/pull/165) | Use one readiness snapshot for the first OPFS replay page. SQL lookups fell from four to two in an injected SQLite fixture. Verified stale tokens after retirement. Stacked on #163. |

These were local WebRTC and emulated-delay runs. Native render completion excludes monitor scanout. Physical WAN, sustained contention and repeated 300-rollover graphical acceptance remain open. The new short test does not replace the endurance, process-death or storage-exhaustion tests.
