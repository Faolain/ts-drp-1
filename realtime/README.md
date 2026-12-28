# Crimson on Boat · December 28, 2026 UTC

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Original campaign](../follow-up/) · [Pre-merge build](../premerge/) · [Raw evidence](evidence.tar.gz) · [Checksums](SHA256SUMS)

**The shared stop is explained, and an independent HUD bug is fixed in a draft. Real-time play remains conditional.** Three of seven fresh two-host runs passed all timing gates. With six competing CPU jobs sharing the game cores, both long sessions required more than a minute of catch-up. Separating cores eliminated that backlog in one long session but two matches still exceeded the browser latency budget. Keep #140 open.

The timing budget is 50 ms p95, 100 ms p99 and 200 ms maximum, separately for both seats. Long sessions check every match as well as the whole session. A world edit counts when both browsers verify every marker and the epoch. Waiting for a slow peer after play ends is a failure, even if the state later matches.

## Two actual machines

[PR #153](https://github.com/Faolain/ts-drp-1/pull/153) adds an opt-in test on top of [#148](https://github.com/Faolain/ts-drp-1/pull/148). Each player runs its own browser and native simulator. Game traffic went directly over IPv6 UDP between Boat VMs. No synthetic latency was applied. The hosts' geographic separation was unavailable. This does not establish long-distance Internet performance or physical screen latency.

| Test pair | Recorded, headless | Recorded, graphical | Fresh, graphical |
|---|---:|---:|---:|
| Four vCPUs per player, initial RTT 9.454 ms | 3/3 calibrated | 0/3 | — |
| Eight per player, initial RTT 2.438 ms | — | 3/3 | 3/6 |
| Replacement eight-core peer, initial RTT 0.772 ms | — | 0/1 | 0/1 |

One additional uncalibrated headless control was invalid for timing. All seven fresh sessions matched simulation and final frames. A successful replay is insufficient evidence for responsiveness during fresh play. In one failure, concurrent ping medians increased from about 2 to 31 ms while the sum of both control delivery times rose from 3.5 to 34.8 ms. Summing the two directions cancels a constant clock offset. The path recovered before the final route snapshot. The last replacement-peer fresh run overlapped lint work.

The first and last clock windows bound the uncertainty observed at those endpoints. A clock change in between could escape them. The newer test also rejects stale renderer logs by requiring that presentation follows both inputs and precedes the browser acknowledgement within the measured wall-clock uncertainty. See [the two-host evidence notes](wan.md) for the exact controls, failures and source patches. Address literals in published data are documentation placeholders.

## Sustained contention

We ran three 820-second sessions on separate eight-vCPU Linux Boat forks, each with six CPU-bound processes and two native renderers. Both players ran on one machine for each session. The WebRTC test added 1 ± 1 ms simulated delay in each direction. Two writers alternated 300 world edits at 2.6 s intervals. These are recorded simulation inputs. The fresh-input tests below used Playwright key, mouse and button events.

| Competing work | CPU busy | Both saw by end | Time past end | Native p95 | Browser p95 | Matches meeting both timing gates |
|---|---:|---:|---:|---:|---:|---:|
| Same priority, shared cores | 97.90% | 248/300 | 66.63 s | 78.89 ms | 89.8 ms | 0/25 |
| Background nice +8, shared cores | 97.68% | 242/300 | 143.25 s | 122.71 ms | 134.5 ms | 0/25 |
| Game on CPUs 2–7, workers on 0–1 | 78.67% | 300/300 | 0 s | 35.56 ms | 46.7 ms | 23/25 |

The table shows the slower seat's session p95 for each measure. **All three sessions failed.** All 25 pairs of final frame hashes matched in each session and the 300th edit eventually reached both players. The first two missed the real-time requirement by more than a minute. On separate cores, both players saw edit 300 by 781.458 s. Native timing passed every match. Browser p95 reached 51.9 ms in match 1 and 55.7 ms in match 21. Per-match checks caught what the session aggregate missed.

Core reservation limited the six competing jobs to two cores of throughput. It is a useful mitigation for controlled hosts and changes the amount of CPU the competitors can consume. The different machines also experienced different host conditions. These data cannot establish a causal effect size for priority or guarantee responsiveness on an overloaded device.

### How to verify

All three used [the pre-merge composition](../premerge/compose.sh), tree `bc40d05623189e9c987a1487d5450a1e1853c618`, and the same pinned Crimson build. The later change to the fresh movement script does not affect the recorded stream. Under `campaign/`, each run includes CPU counters, raw per-seat timestamps, sampled RGB hashes, the runner command and its exit status. Run these after extracting the archive, using Python 3.10 or later.

```sh
cd campaign
for profile in stress priority reserved; do
    python3 verify.py "$profile"
    python3 stages.py "$profile"
done
```

The verifier checks the stored results and reports failed gates as data. The actual Playwright logs and exit codes remain in each directory. Stage p95s are calculated separately, so they should not be added together. Each runner expects a disposable Boat fixture with the built checkout under `/home/user/review-stack`, the pinned installation and a graphical display. The runner checks the staged tree, starts only its own CPU workers and terminates them on exit.

### Fresh controls under CPU load

The separate [18-trial matrix](load.md) includes every result, including the stop under the old route. With six competing workers assigned to the first two CPUs and both players on the other six, one of three fresh trials passed. With two unrestricted workers, all three passed timing and two passed the framebuffer comparison. See `load/` for the original commands, CPU samples and audit logs.

## Why the viewers stopped at 1,988

The historical logs preserved hashes of the first 1,988 simulation steps on both viewers. They did not preserve the original control bytes. We recovered one input sequence from nearby trials that reproduces **all 1,988 hashes on both viewers**. In that replay Crimson recorded team death at tick 1,957. Both players had negative health by tick 1,987. At tick 1,988 the end sequence had finished, and the pinned driver rejected further simulation. The same thing happened for all nine combinations of holding and releasing the final controls.

This accounts for the shared stop without a discrepancy between peers. It does not turn the original recorded failure into a pass. The capture path in [#148](https://github.com/Faolain/ts-drp-1/pull/148) now preserves the driver error and the attempted inputs. A separate CPU trial on the earlier route captured the same failure mechanism at a different tick.

[The movement change](https://github.com/Faolain/ts-drp-1/commit/f7eaa64e5062940811051545f742268397a1d777) turns every two strides. Each player still produces 32 movement and fire cycles, 128 key and button transitions, and 32 aim changes over 2,050 ticks. All ten offline input schedules finished. In the isolated live trial the slower native p95 was 38.65 ms and both players survived. The overlapping trial failed on time. See `death/README.md`, `death/recover.py` and `death/trial.py` inside the archive.

## Same state, different XP display

[PR #154](https://github.com/Faolain/ts-drp-1/pull/154) fixes a rendering defect that state-only checks missed. In `load/unreserved3` the browser and native timing gates passed, both players matched all simulation checkpoints, and the final frame hashes differed. Two draw schedules reproduced 201 different color components in the XP display. At 1,951 ticks both counters showed 1,074. One renderer drew the next two steps individually and advanced by 88 then 80. The other rendered them together and advanced by 176. At the end both simulations held 2,338 XP, while the displays read 2,018 and 2,026.

Advance the pinned viewer's own XP animation on each omitted draw, then draw the last tick normally. The two original draw schedules matched an unbatched reference. A separate run with a batch spanning the end of the first game matched 4,100 simulation checkpoints, 4,075 displayed values and 18 sampled frames. No pixels were masked and no counter was forced to the final value. One new two-worker live test passed at 43.1 ms event-to-native p95 and 34.9 ms scheduled browser p95. Repeat this check when changing the pinned viewer because the adapter calls its private HUD API.

See `hud/` and `reference/` for the live run, baseline, diagnostic and fixed traces. The archive contains hashes, numeric inputs, timing data, reproduction scripts and selected logs. It excludes game assets, screenshots, private addresses and credentials.

On the separate long-run host we applied the movement change after the reserved campaign, yielding tree `55c0e82ed6f8f4bd9a02c5d10d39d81686f6565a`, and ran two additional fresh matches with the same CPU masks. Both failed. The first recorded event p95 of 53.97 ms on one seat. The second independently exposed the XP discrepancy. Replaying those inputs and draw schedules on the original code reproduced both final hashes. After [the XP fix](https://github.com/Faolain/ts-drp-1/commit/a66c52a1a223e295c5ac33aff37593fd55573b4b), tree `b7185fe9c3bdcbeae3168ddee7d3f16b58d7558d`, both draw schedules matched the unbatched reference at the end. This is a correctness replay, not a repeat of the live latency test. See `campaign/duo/` and [the HUD reproduction notes](hud.md).

## Clock corrections and publication

A failed [#138](https://github.com/Faolain/ts-drp-1/pull/138) CI test exposed a separate network timing problem. Restoring a simulated date during a one-second subscriber wait left the deadline about 18 days away. [The test change](https://github.com/Faolain/ts-drp-1/commit/f6f971489d6f875ab65011d3b6a388ae93a7b7ed) isolates the simulated clock to author allocation and checks exact range spacing on native stale reopens. [#152](https://github.com/Faolain/ts-drp-1/pull/152) uses elapsed time for the readiness wait. Both rollback cases failed before and passed after. The original global mock also completed in 4.17 s in a separate overlay. See `clock/`. The readiness bound does not cover the entire transport or shutdown.
