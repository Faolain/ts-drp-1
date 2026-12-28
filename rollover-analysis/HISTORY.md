# How long has rollover taken?

Historical review through 28 December 2026 UTC · [Evidence, source revisions and reproduction steps](EVIDENCE.md)

**Seconds were visible in the earlier measurements.** In the first published two-player Arena test, issuing a creator block took 3.7–12.5 ms and the creator's first manual rollover took **730.5 ms**. On the c21 OPFS benchmark, the same creator timer read **1,046.1 ms**. The test checked the member separately after the timer returned. Older Grid and Chat runs also recorded member installation alone taking seconds.

**Some earlier speedups were real, and some slowdowns were recorded.** The browser benchmarks deteriorated from c18 to c20. Later fixes recovered part of that performance. No historical measurement here shows a two-player handoff completing in a few milliseconds. A smaller regression in an individual stage remains possible.

## Which timer ran?

| Term | Start and stop | Relevant code |
| --- | --- | --- |
| Arena block issue | The room's issue call for one placement. It can wait if the room is busy. Many edits share an epoch. | [#67 worker](https://github.com/Faolain/ts-drp-1/blob/1e7d01d541a501dd9c8ce21ad222fafe685d34f0/examples/threejs-arena/src/arena-room.ts#L567-L582) |
| Seal, adoption, publication, install | Different calls. The creator closes an epoch, activates the next one and announces it. A member installs the offered successor. Some of this work can overlap. | [Stage probes](https://github.com/Faolain/ts-drp-1/blob/12d1eb35b00f03e119ecdd58df650f991eaae28d/tests/fixtures/realtime-probe/served-rollover-observation.ts#L32-L68) |
| Old Arena `rolloverMs` | On the creator, wait for settled work, seal, export, adopt, publish. The test polls both epochs afterwards. | [Timer](https://github.com/Faolain/ts-drp-1/blob/12d1eb35b00f03e119ecdd58df650f991eaae28d/examples/threejs-arena/src/arena-room.ts#L617-L644) and [test](https://github.com/Faolain/ts-drp-1/blob/12d1eb35b00f03e119ecdd58df650f991eaae28d/examples/threejs-arena/e2e/threejs-arena.spec.ts#L251-L309) |
| #148 Arena `rolloverMs` | Same outer creator boundary, with announcement starting as soon as the activated successor is available. The call waits for adoption and publication. | [Timer](https://github.com/Faolain/ts-drp-1/blob/f7eaa64e5062940811051545f742268397a1d777/examples/threejs-arena/src/arena-room.ts#L583-L611) and [overlap](https://github.com/Faolain/ts-drp-1/blob/f7eaa64e5062940811051545f742268397a1d777/examples/threejs-arena/src/rollover.ts#L25-L42) |
| Edit to both in Crimson | Start a placement. On a member edit, wait for the creator to see the block. Force a manual rollover and then poll both replicas for the epoch and every marker. Includes driver, polling and projection work. | [Endurance driver](https://github.com/Faolain/ts-drp-1/blob/f7eaa64e5062940811051545f742268397a1d777/tests/fixtures/crimson/endurance.ts#L55-L120) |
| Scheduled edit to both | Add any time waiting for earlier edits to complete. This workload issues one change at a time, even if the next 2.6 s deadline has passed. | [Timing definitions](https://github.com/Faolain/ts-drp-1/blob/30a77ece819f542ef8148441b07e6f020cd9c4c8/realtime-followup/edit-comparison.txt) |

The 50/100/200 ms game thresholds apply to p95/p99/max input or playback timing. The older 5,000 ms member limit counted the worst **issue** overlapping a rollover window extended by 1 s. A green gate could coexist with seconds of installation. See [the window computation](https://github.com/Faolain/ts-drp-1/blob/12d1eb35b00f03e119ecdd58df650f991eaae28d/tests/browser-app-fps.pw.ts#L1078-L1112) and [the game conditions](https://github.com/Faolain/ts-drp-1/blob/30a77ece819f542ef8148441b07e6f020cd9c4c8/realtime-followup/README.md#L31-L42).

## What the first browser campaigns measured

[PR #15](https://github.com/Faolain/ts-drp-1/pull/15) contains several distinct implementations and experiments.

- [Track Z](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/tracks/36-track-z-room-database-default/RESULT.md#L421-L476) compared the old layout with a room database and scheduled cleanup. In Chromium, with moves paused for rollovers, Grid medians over epochs 5–16 changed from 2,798 to 278 ms for seal and 1,722 to 308 ms for install. Adoption took 392 and 439 ms. Chat went from 3,233 to 266 ms for seal, 1,774 to 266 ms for install and 818 to 933 ms for adoption. Moving cleanup off the close path left real work elsewhere.
- [Track U](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/tracks/31-track-u-lull-seal-and-heap/RESULT.md#L15-L35) examined a suspected slowdown from the verified-fact ledger. Across 21 paired Grid trials with maintenance between epochs, the median ratios were 0.98 for seal and 1.03 for adoption. That study found no consistent penalty for this particular change.
- [Track T3](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/tracks/lagloop-t3-successor-serving-at-activation/README.md#L85-L112) tested earlier announcement under 4× Chromium slowdown. The two valid baseline runs had seal-to-offer medians of 6.15 and 5.14 s, versus 4.44 and 4.14 s with the change. Member install medians still spanned 8.77–11.94 s. Two additional runs exceeded the host-steal limit. These stressed Grid numbers have a different workload from Arena.
- [Track 7b](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L390) measured the first native writer move **25 ms after** installation. At epoch 4 it fell from 200.15 ms to 11.15–14.59 ms in isolation. One stress run took 70.22 ms. This explains how a genuine millisecond improvement could coexist with a long rollover.

### Two-player Arena, first manual rollover

Each observation below times the creator. The WebGL test first converged multiple blocks, then rolled epoch 0 to 1, checked both peers and placed two more blocks. The ten-block final count includes those two. These are individual observations. The historical runs provide no endurance percentiles for this timer.

| Stage in #15 | Creator elapsed, ms | Evidence and conditions |
| --- | ---: | --- |
| Initial demo and c17 | 730.5 and 1,074.9 | [Original IndexedDB test](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L370), [c17](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L403) |
| c18 [bac4533f7](https://github.com/Faolain/ts-drp-1/commit/bac4533f7c0d730dbf1ee5acdb22da936767bf73) | 761.3 and 969.3 | [Two records](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c18/ts-drp-browser-measurements-c18.json#L2690-L2860), 0.13% and 0.12% CPU steal. Arena passed twice. A separate host migration case failed in each suite. |
| c19 [94e363e20](https://github.com/Faolain/ts-drp-1/commit/94e363e208bd1454c93b81d1a859cbd6fd72e4ba) | 807.9 and 1,003.7 | [Wave 1 integration](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L452) |
| c20 [da7f761ef](https://github.com/Faolain/ts-drp-1/commit/da7f761ef374c5025cbe50e84eb940039f7b1eb4) | 3,391.7 | [IndexedDB record](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c20/ts-drp-browser-measurements-c20.json#L4934), 13.69% CPU steal. A [separate integration test](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L484) measured 1,502.5 ms. |
| c21 [12d1eb35b](https://github.com/Faolain/ts-drp-1/commit/12d1eb35b00f03e119ecdd58df650f991eaae28d) | 1,046.1 | [OPFS record](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c21/ts-drp-browser-measurements-c21.json#L296-L349), 0.025% CPU steal. [Earlier OPFS checks](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L491) measured 976.3–1,139.0 ms. |
| Track 14a [a13967f1f](https://github.com/Faolain/ts-drp-1/commit/a13967f1fd759f75765616ff6f95e723f985ff21), part of c22 | 1,130.8 | [OPFS batching verification](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L514-L516) |

The [98.3 ms c18 reading](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c18/ts-drp-browser-measurements-c18.json#L2917-L2950) came after a sole-leader handoff, closure of the original creator and a single remaining block. That path calls the separate host migration seal. The same probe measured 1,074.7 ms after backup failover.

### Chromium worker stages in the 30-epoch gate

Values are **p50 in milliseconds** for each stage. Each cell reads **seal / adoption / install**. The [histogram](https://github.com/Faolain/ts-drp-1/blob/12d1eb35b00f03e119ecdd58df650f991eaae28d/tests/fixtures/realtime-probe/page-probe.ts#L531-L585) reports bucket upper bounds capped at the maximum, with 100 ms steps above 500 ms through 10 s. Do not sum the columns.

| Build | Grid | Chat | Canvas |
| --- | ---: | ---: | ---: |
| [c17 IndexedDB](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L405) | 400 / 800 / 1,300 | 420 / 900 / 1,400 | 320 / 900 / 320 |
| [c18 IndexedDB](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c18/README.md#L54-L61) | 230 / 600 / 800 | 260 / 490 / 700 | 210 / 600 / 220 |
| [c19 IndexedDB](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L453) | 800 / 1,300 / 2,200 | 700 / 1,200 / 2,000 | 600 / 1,300 / 470 |
| [c20 IndexedDB](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c20/README.md#L244-L256) | 1,500 / 2,100 / 4,000 | 1,500 / 2,000 / 3,100 | 900 / 2,100 / 800 |
| [c21 OPFS](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c21/ts-drp-browser-measurements-c21.json#L57-L141) | 800 / 900 / 1,900 | 430 / 900 / 1,600 | 400 / 900 / 582 |
| [Track 14a OPFS](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L516) | 600 / 800 / 1,500 | 400 / 900 / 1,500 | 340 / 800 / 450 |

The [c20 report](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/production-hardening/benchmarks-c20/README.md#L270) called out a regression. Chromium Grid had 3.60% CPU steal compared with 0.05% across the c18 browser leg. Even Firefox Grid at 0.96% steal showed install p50 rising from 2.3 to 5.0 s. Queue errors appeared alongside the slowdown. Those runs changed code, host and operating conditions together.

A [matched Grid storage comparison](https://github.com/Faolain/ts-drp-1/blob/6687e73bf90a6183b2e90d31dc0c6887fee83485/docs/realtime-latency/README.md#L487-L490) on the same host with zero reported steal is stronger evidence. With the queue fix in place, Chromium **mean** seal/adoption/install fell from 862.8/1,606.9/2,711.1 ms on IndexedDB to 628.9/793.0/1,493.5 ms on OPFS. Subsequent batching and read caching reduced Firefox Grid install p50 from 4,000 to 3,400 ms and the observed count of over-five-second member issue windows from 11 to zero. A successful gate still allowed a multi-second install.

### Why subsequent millisecond figures are different

- [#18's eight raw runs](https://github.com/Faolain/ts-drp-1/blob/70bd5435b4eb97b61c7ba67a73c8b054af34a60a/docs/production-hardening/benchmarks-wave4/implementation/rooms.jsonl) used 64 writers across eight native processes on SQLite. In the four production runs, per-run seal medians ranged from 170 to 224 ms, adoption from 465 to 562 ms and the full writer install wave from 4.18 to 4.81 s. The [10.6% gain](https://github.com/Faolain/ts-drp-1/blob/70bd5435b4eb97b61c7ba67a73c8b054af34a60a/docs/production-hardening/benchmarks-wave4/implementation/README.md#L5-L17) refers to total workload duration.
- [#61](https://github.com/Faolain/ts-drp-1/issues/61) timed local storage transactions. [#67](https://github.com/Faolain/ts-drp-1/pull/67) removed repeated one-second waits on solo sends. Its [1.8 ms median](https://github.com/Faolain/ts-drp-1/blob/1e7d01d541a501dd9c8ce21ad222fafe685d34f0/examples/threejs-arena/e2e/indefinite-run-3d.spec.ts#L71-L125) covers 105 individual block issues with five automatic rollovers. The epoch check happens separately. Its [3.9/3.1 ms Richtext medians](https://github.com/Faolain/ts-drp-1/blob/1e7d01d541a501dd9c8ce21ad222fafe685d34f0/examples/richtext-editor/e2e/indefinite-run.spec.ts#L147-L241) likewise time edits.
- [#64](https://github.com/Faolain/ts-drp-1/pull/64) and [#70](https://github.com/Faolain/ts-drp-1/pull/70) changed unstable timing assertions to work counts and relative CPU bounds. A 32-row install took 2–11 s. [#71](https://github.com/Faolain/ts-drp-1/issues/71) exposed a missed interleaving in the first move after rollover. [#73](https://github.com/Faolain/ts-drp-1/pull/73) cut epoch 4 and 5 first-move medians from 143/118 to 68/37 ms. [Every item from #60 to #79](EVIDENCE.md#every-issue-and-pull-request-from-60-through-79) is indexed separately.
- [#39](https://github.com/Faolain/ts-drp-1/pull/39) added a creator archive to Chat. [#82](https://github.com/Faolain/ts-drp-1/pull/82) found that from epoch 5, cleanup that excluded archived rooms fell back onto the close path. Moving eligible cleanup to the background cut **native Chat close median from 2,617 to 520 ms** across five runs. [#85](https://github.com/Faolain/ts-drp-1/pull/85) then sped up message admission. These changes address Chat archive costs. Arena uses a different workload.

## What the newer traces add

### Chat

For each of the three 300-epoch Chromium 161 runs, I matched the four stage records by successor epoch. In all 900, member installation began before creator adoption ended. The final column measures each epoch directly from seal start until the last recorded stage ended. Times are nearest-rank **p50 / p95 in ms** from timestamps, before histogram rounding.

| [Source archives](EVIDENCE.md#public-raw-records) | Seal | Adoption | Member install | Elapsed handoff |
| --- | ---: | ---: | ---: | ---: |
| Initial #147 composition | 871.8 / 1,897.9 | 759.6 / 1,021.3 | 1,500.9 / 2,017.7 | 2,704.5 / 3,874.9 |
| Worker and rendering update | 875.2 / 1,864.3 | 797.3 / 1,090.0 | 1,508.0 / 2,080.9 | 2,771.1 / 4,084.9 |
| Follow-up | 675.0 / 1,370.7 | 613.8 / 842.9 | 1,207.6 / 1,686.8 | 2,141.0 / 3,105.8 |

The [second run](https://github.com/Faolain/ts-drp-1/blob/47d3a70d94f17e0644bef4aff750142ce18f4632/REPORT.md#L38-L42) had a 5,858.3 ms maximum handoff. The [follow-up](https://github.com/Faolain/ts-drp-1/blob/8bbe6c6392786f9a5c9aa6ded559b05c5d910239/follow-up/README.md#L80) passed all 15 checks, with a 4,187.6 ms maximum handoff. Its maximum local member display wait of 4,061 ms and remote wait of 6,245 ms use different start and end events. Earlier Chat benchmarks had different history, writer shares, browser versions and durations. These trials do not isolate the cost of any one change.

### Crimson with the durable Arena room

Each row contains 300 alternating edits in a single 820-second session. Each forces a rollover. Times are nearest-rank **p50 / p95 in ms**, pooling both writers within a run. Counts show how many reached both replicas before the game ended. The selected traces include failures. [Reproduction and archive paths](EVIDENCE.md#public-raw-records) identify every source.

| Run | Creator rollover | Edit to both | By 820 s |
| --- | ---: | ---: | ---: |
| [#148](https://github.com/Faolain/ts-drp-1/blob/47d3a70d94f17e0644bef4aff750142ce18f4632/REPORT.md#L77-L85), 5 ms, final HUD | 369.2 / 905.0 | 605.1 / 1,281.2 | 300 |
| Same build, 1 ms, host contention | 508.1 / 2,361.5 | 677.8 / 3,545.7 | 300 |
| Same build, 1 ms, independent pass | 694.1 / 1,231.3 | 941.6 / 1,638.8 | 300 |
| [#149/#150 follow-up](https://github.com/Faolain/ts-drp-1/blob/8bbe6c6392786f9a5c9aa6ded559b05c5d910239/follow-up/README.md#L28-L43), graphical | 488.8 / 626.6 | 652.6 / 859.7 | 300 |
| [Earlier integration](https://github.com/Faolain/ts-drp-1/blob/148eb5dca64a71d212d0e5672c394d0cb0e3956d/realtime/README.md#L23-L33), six competing jobs | 2,024.9 / 2,507.9 | 3,156.6 / 3,958.2 | 248 |
| Same integration, competing jobs at nice +8 | 1,720.0 / 4,000.5 | 2,668.1 / 5,862.6 | 242 |
| Same integration, separate cores | 940.4 / 1,205.8 | 1,309.4 / 1,589.5 | 300 |
| [Pipeline prototype](https://github.com/Faolain/ts-drp-1/blob/172a3282fb3ee75641da8fa25ac2df1f36ee1d57/pipeline/README.md), 1 ms | 553.3 / 1,016.6 | 758.9 / 1,336.1 | 300 |
| [#155 fixture](https://github.com/Faolain/ts-drp-1/blob/30a77ece819f542ef8148441b07e6f020cd9c4c8/realtime-followup/earlier.txt), no added jobs | 844.9 / 2,199.0 | 1,142.2 / 3,742.0 | 300 |
| [#156–158 combination](https://github.com/Faolain/ts-drp-1/blob/30a77ece819f542ef8148441b07e6f020cd9c4c8/realtime-followup/under-load.txt), six competing jobs | 1,807.7 / 2,789.9 | 2,840.0 / 4,296.3 | 275 |

The first three runs used [690309d0c](https://github.com/Faolain/ts-drp-1/commit/690309d0cf308aed9f9327821a0e6d8688247c50). In the second one, 300 edits finished but the maximum delay **before starting** was 35.783 s. The three earlier six-job runs used separate VMs. The latest two ran on different hosts and different trees. The first had 6.93% CPU steal and the second spent 98.89% of CPU time busy, with 0.16% steal. In the latter, the median edit exceeded the 2,600 ms arrival interval, and the longest wait before starting was 114.453 s. That wait represents accumulated scheduled work. A [separate snapshot negotiation stall](https://github.com/Faolain/ts-drp-1/pull/149) also occurred in this series and should be analyzed separately from routine service times.

## What can be concluded

The old campaigns **did measure multi-second stages and stalls**. They left a gap in the characterization of sustained, forced, cross-replica handoffs during active play. The newer tests expose the backlog when those handoffs cannot keep up. A formal regression estimate needs the same fixture, app format, writer count, storage, browser, host load, cadence and timer boundaries on both revisions. The strongest historical source for the original Arena creator timer is [c21](https://github.com/Faolain/ts-drp-1/commit/12d1eb35b00f03e119ecdd58df650f991eaae28d). [#48](https://github.com/Faolain/ts-drp-1/commit/920571a9c4bb1f9c09fb22fd6aed22fe80d70e78) is the later comparison point after the zone schema changed. The [#67 merge](https://github.com/Faolain/ts-drp-1/commit/1e7d01d541a501dd9c8ce21ad222fafe685d34f0) includes the OPFS recovery fix needed for longer write-behind tests. Treat an older build that stops making progress as a failed run, and report how far it got.
