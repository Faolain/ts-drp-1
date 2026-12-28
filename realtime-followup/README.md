# Real-time game trials and PR fixes · December 28, 2026 UTC

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Previous 300-edit and two-host trials](../pipeline/) · [Measurements and reproduction scripts](evidence.tar.gz) · [Checksums](SHA256SUMS)

**Keep the real-time release gate open.** The combined changes passed all four short matches without competing jobs. With six competing jobs, one of six short matches passed. The 25-match stress test preserved game state but finished 25 edits after play had ended.

## Fresh inputs with the combined changes

Each 32.8 s trial uses two Chromium players and native 800 × 600 viewers on a single eight-vCPU Boat host. The players move, turn, aim and press and release the fire button, with 128 key or button transitions per player. Controls use ts-drp WebRTC. Four durable edits must be verified on both players during the match. Independent replay checks every tick, both final results and the final framebuffer. The network adds 1 ms delay and 1 ms jitter. The timing limits remain 50 ms p95, 100 ms p99 and 200 ms maximum for each player.

The table uses the slower seat for each metric. Latencies and edits are in ms. HUD latency starts at the scheduled tick and ends on the acknowledging browser frame. Event latency starts at the browser event and ends when the other native viewer finishes drawing. It excludes hardware input and monitor scanout. A suffix of 6 means six normal-priority CPU competitors throughout the trial. CPU steal is the percentage of virtual CPU time unavailable to the VM. Competing cores shows the measured CPU consumption of those jobs.

- **combo** uses the combined sources in [compose.sh](compose.sh) through [#156](https://github.com/Faolain/ts-drp-1/pull/156), including [#155](https://github.com/Faolain/ts-drp-1/pull/155).
- **inc** and **again** add the production code from [#157](https://github.com/Faolain/ts-drp-1/pull/157). Two runs per condition show variability.
- **cache**, **repeat** and **third** additionally opt both viewers into [#158](https://github.com/Faolain/ts-drp-1/pull/158). The cache is off by default.

| Trial | Verdict | HUD p95 | Input to draw p95 | CPU steal % | Competing cores | Longest edit | Edits |
|---|---|---:|---:|---:|---:|---:|---:|
| combo0 | pass | 37.5 | 43.41 | 0.28 | 0.0 | 850 | 4 |
| combo6 | fail | 59.4 | 57.21 | 0.09 | 5.62 | 2025 | 4 |
| inc6 | fail | 58.3 | 55.68 | 0.09 | 5.64 | 2276 | 4 |
| inc0 | pass | 30.8 | 42.16 | 0.1 | 0.0 | 702 | 4 |
| again0 | pass | 28.1 | 34.78 | 0.15 | 0.0 | 705 | 4 |
| again6 | fail | 62.3 | 62.85 | 0.06 | 5.65 | 1887 | 4 |
| cache6 | pass | 44.4 | 45.73 | 0.06 | 5.81 | 1484 | 4 |
| cache0 | pass | 26.2 | 28.49 | 0.04 | 0.0 | 685 | 4 |
| repeat6 | fail | 51.6 | 46.31 | 0.07 | 5.76 | 1646 | 4 |
| third6 | fail | 53.1 | 56.47 | 0.09 | 5.74 | 1910 | 4 |

All ten trials matched 2,050 engine states and the final framebuffer, preserved 128 transitions per player and confirmed all four edits. **Four of four** trials without added jobs met every timing limit. **One of six** with added jobs passed. That one pass used the optional cache, but its two repeats missed at least one p95 limit, including a 51.6 ms browser reading with an on-time 46.31 ms input-to-draw p95. Compare the verdicts with the independent replay in the archive. Replay alone does not evaluate the browser display limit.

## 25-match endurance

A single campaign comprises 51,250 recorded ticks per player and 300 alternating durable changes due 2.6 seconds apart. The game runs for 820 seconds. The test fails if an edit starts one full interval late, confirmation remains pending after play, a state or frame diverges or any individual match misses a timing gate. The two campaigns used different hosts and source trees. Do not interpret the change between them as a controlled effect.

The [first campaign](earlier.txt) used the #155 fixture with the prior integration stack. It ran without artificial CPU load. Both players confirmed all 300 edits by 792.87 s, and all 25 final frames matched. However, the worst edit started **47.65 seconds late**. Match 18 saw CPU steal reach 37.76%. Only 20 of 25 matches met the native timing limits per player, and the browser counts were 18 and 17. This is why we retain both the end-of-match and the per-edit deadlines.

The [six-job campaign](under-load.txt) combined #156, the production code from #157 and the optional viewer cache from #158. Both players matched all 51,250 recorded ticks and all 25 final frames. **Only 275 edits were confirmed during play.** The last 25 finished 30.66 seconds after the game ended. One edit waited 114.45 seconds to start. Both browser displays missed the per-match limits in all 25 matches. Native presentation met the limits in 5 and 8 matches respectively. See [every match](per-match.csv).

This host spent 98.89% of its CPU time busy, with 0.16% CPU steal. Six normal-priority loops consumed an average of 5.25 of the eight vCPUs. There were no reserved cores. For creator edits, the median time from starting a change until both players confirmed it was 2.78 s. For member edits, it was 2.95 s. Both exceed the 2.6 s arrival interval. The creator's rollover step alone took a median 1.98 s and 1.67 s respectively. The [edit breakdown](edit-comparison.txt) separates scheduling delay from the work of applying and observing a change.

This stress test intentionally forces a seal after **each** edit and waits for both players before issuing the next one. At the worst point 46 scheduled changes were awaiting confirmation, including those still waiting for the test to submit them. These delays quantify the test workload. They are not the response times of ordinary individual writes, nor are they measurements of the transport queue. The next performance work should target the cost of sealing, adopting and verifying successors during play, and repeat the test with one player per machine.

## Independent experiments

- [Directory checks](worker.md) on the creator's input worker yielded between records. Across two baseline and two changed Chromium probes, all 12,000 inputs arrived. The two baseline probes recorded eight creator timer gaps over 20 ms, all near discovery. The two changed probes had none. One changed run still had a 122.5 ms first-tick arrival. The standalone build passed 99 focused tests, type checking, lint and formatting. An earlier shortcut was rejected in review because connecting every known writer cannot rule out a late replica.
- [WebRTC routes](route.md) now return no peers for a closed route, including when another route keeps the underlying link alive. The Node 24 signaling fixture allows EventTarget to manage listeners. All 142 tests, builds, type checks, lint and formatting passed on Node 22 and 24. The isolated throughput benchmark verified all 240,000 deliveries per version and runtime. It measures publishing cost, separate from browser response time.
- [Browser timing](hud.md) covered eight completed matches, all passing on that host. No scheduling experiment consistently improved both HUD and native response time. A development reload interrupted one additional attempt. No browser scheduling patch was adopted.
- [Sprite rendering](native.md) compared all 2,050 reference frames byte for byte. Caching saved 17.66% of CPU time inside the creature drawing function in one alternating comparison. On a heavily oversubscribed VM all four separate live trials missed at least one gate. Keep optimized measurements separate from default gameplay.

- [CPU placement](placement.md) compared five six-worker trials on a separate host, with the sprite cache enabled. All five matched both players' states and final pictures, yet none passed the timing limits. Assigning each software rendering worker a separate CPU also reduced the CPU time available to background jobs. These settings remain experimental and are excluded from the PRs.

## Cross-host timing

[Draft #159](https://github.com/Faolain/ts-drp-1/pull/159) checks browser clock uncertainty using a separate direct WebRTC exchange between the existing controller samples. It leaves the fixed start and all latency thresholds intact. The bounds allow asymmetric routes and assume offsets are stable during each burst. All 22 complete archived trials retain their original bounds. Seven unit checks passed.

The clock probe ran between two Boat hosts over an approximately 21 ms path. The full game did not become ready within the existing timeout on the much slower forwarded control link. Three single-host runs exercised timing and correctly failed the two-machine requirement. There is no new successful WAN gameplay result. Keep this draft separate until there is one.

## CI follow-up

[Chat #147](https://github.com/Faolain/ts-drp-1/pull/147) now uses resolved promises in four test stubs. The previously failing lint shard passed on Boat with zero errors and 6,836 existing warnings. The three affected browser tests, strict TypeScript and focused lint passed.

[Linux shard 1 of 28 on #137](https://github.com/Faolain/ts-drp-1/actions/runs/52187870962/job/161380395882) lost 775 seconds of a 15-minute job to checkout. The other completed checkouts took 12 to 22 seconds. A Boat run at the same source tree initially had an offline package installation failure. Keeping the temporary working directory on the same filesystem as pnpm's store allowed all eight files to finish with 499 tests passing and two gated tests skipped. [GitHub rerun](https://github.com/Faolain/ts-drp-1/actions/runs/52187870962/job/161534267863) requested. No GitHub checks were waived except the earlier macOS exception. No new merges.

[The #139 test timeout](https://github.com/Faolain/ts-drp-1/actions/runs/52197044266/job/161409842786) did not reproduce on Boat. [Draft #160](https://github.com/Faolain/ts-drp-1/pull/160) independently reduces stack captures in the projection cost test from 1,889 to 528. All 56 moves still run and the same two windows are measured. All 48 cross-checks agreed. Both the original and modified shards passed 300 tests with 14 skips each. Standalone wall times varied, so there is no demonstrated general speedup or evidence tying the original timeout to #139's recovery code.

## Reproduction

Check `shasum -a 256 -c SHA256SUMS` and extract the [raw archive](evidence.tar.gz) in a separate directory. Its README explains the source trees, measurements, raw evidence, failed trials and commands for each test. Source and log times are UTC. No game data, browser profiles or remote credentials are included.
