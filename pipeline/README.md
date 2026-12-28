# Crimson input latency and merge review · December 28, 2026 UTC

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Earlier game results and tick 1,988 investigation](../realtime/) · [Raw measurements and scripts](evidence.tar.gz) · [Checksums](SHA256SUMS)

**Hold the performance drafts.** The input setup fix is reproducible, but the measurements do not support a blanket claim of real-time play. A correct final picture can arrive too late.

Two Chromium players move, turn, aim, press and release fire. Each sends fresh controls through the ts-drp WebRTC room to the other player. A separate durable room handles alternating world edits. Independent native playback checks the 2,050 states and result. Both 800 × 600 native renderers must agree on the final frame. Each short match lasts 32.8 seconds and has 128 key or button transitions per player and four world edits. The recorded endurance session uses 25 matches with reference checkpoints. Tests use the pinned game at `807a1347e75cb13d5a6b861b86f1fe02a8bc05cd`, local installed graphics and silent playback.

Each player must meet **50 ms p95, 100 ms p99 and 200 ms maximum**, using unrounded values. Event latency ends when the remote native draw covering the event finishes. The HUD check starts at the original 16 ms tick deadline and ends at the browser frame after confirmation. A single draw can cover several ticks, each charged against its own deadline. The long test checks every match independently, with separate native and browser measurements. These tests exclude physical input hardware and monitor scanout.

## Two machines

[The two-host tests in #153](https://github.com/Faolain/ts-drp-1/pull/153) use separate eight-vCPU Boat machines, each with a browser and a native viewer. All 22 completed sessions across the variants verified direct UDP, all 2,050 states and matching final frames. Hosts were on public IPv6 with unknown geographic separation. This does not establish long-distance Internet performance. The final runs served the same development bundle locally on each host after one 180-second setup timeout.

A controlled 31-second wait during input enrollment reproduced an extra idle world rollover. The viewers reached only 417 and 419 ticks. Starting the input room first in [946b7f63a](https://github.com/Faolain/ts-drp-1/commit/946b7f63a888a90e62da1b37969a9d70e25ce35f) passed the same delay with all four edits and 2,050 ticks. A long stall after world enrollment can still trigger its idle timer. The test retains the epoch check.

| Final pipeline | No added work | Six competing jobs per host |
|---|---:|---:|
| Pair A | 2/3 passed | 0/3 passed |
| Pair B | 0/3 passed | 0/3 passed |

On A the one unloaded miss had an event estimate of 41.2 ms p95 and an upper bound of 50.62 ms. Two loaded runs also missed only after the clock allowance. B missed the HUD limit even with sub-millisecond round trips in some trials. A separate six-thread rendering trial failed. A priority scheduling experiment passed three times on A but did not consistently reduce sampling delay. We left that experiment out of the PR. See [two-host measurements](wan.md).

## Shared host and CPU contention

The lab used eight vCPUs and software rendering with both players on one machine. The table gives the slower player's p95 in ms for each metric. All eight independent replays matched every state, result and final frame. All eight failed latency. The last column measures CPU time the hypervisor took away from the guest during gameplay.

| Run | Competing jobs | Input to draw | Scheduled tick to HUD | CPU steal |
|---|---:|---:|---:|---:|
| First pipeline | 6 | 110.33 | 102.1 | 7.79% |
| Control | 6 | 129.80 | 120.2 | 12.58% |
| Control | 4 | 100.31 | 107.4 | 18.73% |
| First pipeline | 4 | 95.42 | 90.5 | 13.85% |
| Refined queue | 2 | 56.70 | 59.8 | 12.24% |
| Final A | 0 | 50.79 | 51.6 | 11.89% |
| Final B | 0 | 50.32 | 47.9 | 11.51% |
| Final C | 0 | 51.40 | 49.1 | 4.37% |

The pipeline sometimes allowed more frames to be presented, but host scheduling varied too much to attribute the difference to code alone. Two earlier setup attempts overlapped a code reload and each other. They were excluded before the sequential comparison. The final three trials ran at about 61 draws per second, yet each missed the event budget.

A separate eight-vCPU host ran **11 trials with six normal-priority CPU competitors** and low CPU steal. All 11 matched every state and final frame and confirmed all four edits during play. None passed all timing limits. Pinning each software rendering worker to a different CPU gave event p95s of 51.66, 54.94 and 60.98 ms versus 97.11 and 85.03 ms for the controls. The Linux-specific experiment stays in the evidence folder. See [the contention report](contention.md).

## Endurance

The first pipeline prototype completed **25 consecutive matches, 51,250 ticks per player and 300 alternating world edits** on one eight-vCPU host. Both players confirmed the last edit at 781.074 seconds of 820. There were no pending edits at the end. The maximum delay starting an edit was 10 ms. Confirmation by both peers took 1.336 s p95 and at most 1.893 s. All 25 final frame hashes matched. Both renderers checked every state and result.

**The campaign failed the browser latency check in match 3.** Native p95 was 43.36 and 43.98 ms. The corresponding browser values were 55.8 and 55.2 ms. That match also had the highest CPU steal, 3.15%, and p95 waits of 21.81 and 21.23 ms between receiving controls and starting a draw. Correlation alone cannot establish the cause. The other 24 matches passed on both displays. Whole-session browser p95s of 34.9 and 35.0 ms hide this miss.

Six competitors shared one CPU. The game was restricted to the other seven, with 1 ms simulated delay and 1 ms jitter. This is a capacity reservation trial. Three consecutive passes, unrestricted contention and a comparable campaign on separate machines remain open. This experiment used the first pipeline prototype. It does not certify the final PR head or the separate five-app endurance goal.

## Merge review

- [#145](https://github.com/Faolain/ts-drp-1/pull/145) now schedules quota retries through the existing owner. The same source audit failed before the fix and passed afterward. A native disk-full test observes one 1-second timer, then one 2-second timer after another automatic failure and none after recovery. The final four-file run passed 43 tests with one expected skip.
- [#150](https://github.com/Faolain/ts-drp-1/pull/150) now waits for policy settlement in the publication test. The old assertion failed under controlled backoff on both the PR and its parent. All 32 targeted tests passed after the change. The [#151](https://github.com/Faolain/ts-drp-1/pull/151) oracle passed three unchanged repeats. The original CI delay remains unexplained.
- [#148](https://github.com/Faolain/ts-drp-1/pull/148) is the base for [#153](https://github.com/Faolain/ts-drp-1/pull/153) and the per-tick XP fix in [#154](https://github.com/Faolain/ts-drp-1/pull/154). [#155](https://github.com/Faolain/ts-drp-1/pull/155) stacks the bounded input queue on those changes. The final combined lab code passed ten focused tests, the headless split-room browser replay, type checks, both linters and formatting. The fresh graphical limits above still fail.
- [#156](https://github.com/Faolain/ts-drp-1/pull/156) cut CPU work on established routes. Against main, throughput rose 26.8% for one recipient and 6.8% for four. All 142 focused tests passed on Node 22. A frozen EventTarget fixture failed on Node 24. In three paired browser comparisons all 18,000 ticks arrived. Slower-direction p99 changed from 18.3 to 27.3, 10.9 to 17.0 and 22.0 to 17.4 ms. The median worst tick rose from 38.4 to 47.2 ms. See [transport results](transport.md). There is no consistent browser latency benefit.

At review time every candidate still had pending non-macOS CI. The macOS waiver does not cover a cancelled Linux test on [#137](https://github.com/Faolain/ts-drp-1/pull/137). Recheck current heads before merging. No new merges in this batch.

## Evidence

Use `shasum -a 256 -c SHA256SUMS`, then unpack `evidence.tar.gz` in a separate directory. See its README and individual experiment folders for the frozen source trees, commands, raw timings, failed checks and audit results. The integration tree predates the test change to #150 and the follow-up quota fix to #145. Game assets and private endpoints are excluded.
