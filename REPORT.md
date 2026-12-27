# ts-drp real-time and recovery verification on Boat

27 December 2026 · [Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140)

**One complete graphical session passed without catch-up.** On the final draft with simulated 1 ± 1 ms UDP delay, both players met all three limits on all 25 matches, in the game and in the browser. All 300 world edits were confirmed before the end of play. Three fresh-input diagnostic repeats passed after one unexplained early stop. Separate runs missed timing during CPU contention, and two Chat sends exceeded five seconds. Keep the release open until the results are repeatable.

## What constitutes a pass

Every seat must receive the correct remote controls, check each engine state and outcome and meet the same scheduled response limits in every match and overall. The limits are 50 ms at p95, 100 ms at p99, and 200 ms for the worst tick. Timing starts at the original 16 ms tick deadline and ends on the first browser animation frame after verified simulation. In graphical tests the simulation also waits for the native renderer. In the separate 32.8-second fresh-input test, an independent driver reconstructs the game from the captured controls. Each key and button transition is timed from its browser event timestamp through the other player's native draw. The browser and game run on the same VM clock. These measurements exclude physical input hardware and display scanout.

The endurance check plays 25 recorded matches back to back. The browsers, network and workers stay connected for 820 seconds. Game state restarts between matches. The two players alternate 300 edits to the durable world, due every 2.6 seconds, using the last remote aim. Both check every cell after each seal. **Anything still pending at the end of play fails.** A start delayed by one full interval also fails. Aggregate p95 alone cannot establish a pass.

## Changes under test

Seven Astra Medium agents and the coordinating runner used dedicated Boat machines. The baseline was [#144 at 4d65a45](https://github.com/Faolain/ts-drp-1/tree/4d65a45bdaf4922f43824c0ddafe3c4709c2f96c), tree `bf55bf0244a372e0b80eb7462bdcf7b3a6c13b62`. The game was [banteg/crimson at 807a134](https://github.com/banteg/crimson/tree/807a1347e75cb13d5a6b861b86f1fe02a8bc05cd). Each draft targets #144. Runs tested the relevant patches in stages. No single artifact represents all four PRs with every final revision.

| Draft | Branch | User-visible change |
|---|---|---|
| [#145](https://github.com/Faolain/ts-drp-1/pull/145) | `fix/room-storage-retry` | Bound speculative write reservations across crashes. Pause Richtext during an atomic quota failure and resume saving the same pending changes after space returns. |
| [#146](https://github.com/Faolain/ts-drp-1/pull/146) | `fix/room-rejoin-subscriptions` | Restore subscriptions on the replacement connection, listen before joining and skip active relay probes on creator recovery. |
| [#147](https://github.com/Faolain/ts-drp-1/pull/147) | `fix/chat-retention-rendering` | Reconcile the order of concurrently sent messages before eviction, reuse immutable history and existing DOM rows, verify each attempted send on both pages. |
| [#148](https://github.com/Faolain/ts-drp-1/pull/148) | `perf/crimson-realtime` | Announce activated successors during adoption, schedule input on time, repair dropped gestures, verify native graphics and enforce continuous-play checks. |

The [reproduction guide](https://github.com/Faolain/ts-drp-1/blob/perf/crimson-realtime/docs/game-replay.md) includes setup, shared and split rooms, graphical input tests and the network delay script. Each local simulator talks only to its browser over a loopback socket. The two clients exchange input through ts-drp WebRTC. The split configuration requires a fixed roster with a separate input membership. The world can save edits without pausing the input worker. Separate input-room enrollment took another 1.391–1.467 s in the 20 ms runs, excluding its connection setup.

## Crimson

- Three fresh-input two-window runs passed using 8 vCPUs with software OpenGL. The worst direction recorded 49.35 ms p95 and a 69.83 ms maximum from key or button event to native presentation. The test checked 768 transitions and 192 pointer moves across the runs. With a simulated 5 ± 1 ms per direction, the fresh test recorded 37.32 ms p95 and 42.05 ms maximum. The scheduled browser p95 was 30.6 ms.
- On one 4-vCPU VM at 20 ± 4 ms per direction the shared room missed the p95 target on three short runs, 51.6 / 50.1 / 50.7 ms. Split passed 3/3 with 47.4 / 47.4 / 48.1 ms. A different VM passed three earlier shared runs, so these numbers are an observed margin in this setup. They do not establish timing on the open Internet.
- With three CPU competitors on four vCPUs, only 225 edits finished during play. The last edit completed 156.294 s late. Only 15/25 matches passed all response limits despite matching every simulation state. The VM measured 96.28% busy and 3% steal. This remains a failing configuration.

## Recovery and long sessions

**Arena.** The original member lost its ability to place cells on the third renderer crash despite rejoining. The repaired run confirmed 610 placements, all 300 seals, a reload and four confirmed renderer crashes. Both identities and all cells survived. Each player wrote 305 times. Sampled storage remained at 2,004,440 and 1,996,198 bytes from seal 50 to 300. The storage patch passed 37 tests in seven suites. The separate reconnect check measured 430–440 ms for new edits after resubscription, compared with approximately six seconds during the previous verification. The committed six-epoch scenario exercises the reconnect fix on its own. The 300 run used an instrumented variant with the storage and reconnect fixes. The reservation change prevents new buildup. A store that already exceeds its limits may still need separate recovery.

**Richtext.** With the storage and early queue changes, two users completed 904 accepted edits and 300 seals, including a reload at 290 and renderer crashes at 295 and 298, with zero browser errors. The server still logged four missed successor messages to a relay. Filtering the active relay eliminated them in a short repeat. All 17 direct-message tests and three combined Richtext browser cases passed. The focused browser test forced an application SQLite write failure using an origin quota override. After restoring space the same pending rows were saved, and editing resumed without a reload. During the long run only a separate storage probe failed under the late quota override. Whole-device exhaustion and death while an edit remains unsaved need further coverage.

**Chat.** Three retention regressions failed on the baseline. All 22 final archive and privacy tests and four browser cases passed. The first combined 300 run rendered 3,002 sends on both devices and retained matching 2,000-row histories. The measurements missed two limits. Creator rollover frames above 50 ms were 4.455 per thousand against four, and four member issue windows exceeded 5 s. The worker and renderer follow-up reuses frozen displays, reads current privacy state, avoids rebuilding unchanged prefixes and counts attempted sends. A negative control inflated one side to 22 attempted sends against 21 observed. The strengthened test failed even though both final histories matched. It lost zero frame records out of 11,546 per page.

**Second Chat run.** Every one of 2,954 attempts appeared on both clients. The pair retained the same 665 creator and 1,335 member messages without duplicates. Both observed stage sequences covered 1–300. A separate member delivery counter reported 298, so the sequence check is the stronger evidence. No probe samples dropped. Rollover frame p99 reached 25/28 ms. **14/15 numeric checks passed.** Member Enter-to-local-display exceeded 5 seconds at epochs 93 and 299, measuring 5.630 s and 5.007 s. The corresponding seal-to-install intervals lasted 5.858 and 4.774 s. Neither page reported long tasks or slow frames in those windows. The data associates the waits with handoffs but does not establish the specific cause.

Two shorter diagnostic runs confirmed all 383 and 299 sends. In all 67 cases above 800 ms, local issue completed 47–126 ms after member installation. Of these, 54 went directly through the held queue and 13 retried after an admission refusal. The retries started at least 450 ms before installation finished. A 28-install sample had median 1,252 ms overall, including 928 ms adoption and a nested 545 ms settlement step. All 94 settlement rows drained in 30 batches without a retry. Neither probe reproduced a delay above 5 s. Shortening the polling interval alone would leave the installation wait. The change preserves authorization, settlement and ordering before showing a message as accepted.
## Continuous Crimson results

These are slower-seat whole-session values in milliseconds. We also verified the thresholds for each of the 25 matches. Every complete run below confirmed 300 world edits and 51,250 simulation checkpoints per player. The initial graphics and software HUD rows preceded early Arena publication. The 5 ms diagnostic repeat logged the individual delivery and adoption steps. The 8 ms repeat had no added worker instrumentation.

| Condition | p95 | p99 | Worst tick | Matches passing | Final confirmation |
|---|---:|---:|---:|---:|---:|
| Headless 5 ± 1 ms, original browser compositor | 29.7 | 34.3 | 439.2 | 24/25 | 781.131 s |
| Headless 5 ± 1 ms, software HUD with stage logging | 29.5 | 34.2 | 96.3 | 25/25 | 781.478 s |
| Headless 8 ± 2 ms, original browser compositor | 34.2 | 38.5 | 477.7 | 24/25 | 781.376 s |
| Headless 8 ± 2 ms, software HUD | 33.9 | 37.8 | 108.8 | 25/25 | 781.384 s |
| Two Raylib windows, original browser compositor | 27.9 | 46.5 | 339.0 | 23/25 | 780.976 s |
| Two windows, software HUD and four Mesa workers per game | 34.5 | 49.2 | 97.9 | 24/25 | 781.344 s |
| Two windows, early announcement and three Mesa workers | 51.4 | 61.7 | 118.4 | 15/25 | 780.681 s |

Two other 5 ms trials and one intermediate 8 ms trial failed before the end. The member stayed at epochs 2, 71 and 203 when the creator was one ahead. The diagnostic 5 ms repeat completed with a maximum start lag of 5.9 ms. At 8 ms the maximum start lag was 5.2 ms. **The successful repeats do not explain or rule out the earlier stalls.** There is also a distinction between controls and durable changes. Confirming an edit on both devices took 1.49 s p95 at 5 ms and 1.68 s p95 at 8 ms. Real-time movement, aim and fire use the separate ephemeral channel.

## Combined verification

The local integration branch `fix/boat-realtime-games` at `13ace2788` combines the code in [4631e2e](https://github.com/Faolain/ts-drp-1/commit/4631e2e7a), [032174c](https://github.com/Faolain/ts-drp-1/commit/032174cbb), [7f2e7d9](https://github.com/Faolain/ts-drp-1/commit/7f2e7d954) and [8494ff6](https://github.com/Faolain/ts-drp-1/commit/8494ff627). Its 46 changed files were applied together to the pinned Boat tree. Frozen dependency installation, storage and Node builds, 104 tests across 15 suites with two child-mode skips, a real 5 ms split-room browser replay (29.6 ms scheduled p95, 72.2 ms worst tick), and the six-epoch WebGL Arena test passed. The latter used 22 placements, a reload and four crashes. See `root/controlled8/check-*.log`. Long trials were separate supervised runs of the respective patches. No PRs were merged.

The prior verification covered Canvas and Grid. This pass did not repeat either app's 300 test. Three consecutive fault-inclusive trials per app, direct WAN routes, sustained CPU saturation and physical display latency remain outside the demonstrated passing envelope.

## Graphical delivery and the separate browser display

The intermediate 8494ff627 tree used separate rooms, the software browser HUD and two 800 × 600 game windows. On an eight-vCPU VM, fresh controls passed at **35.71 / 39.92 / 40.22 ms** from browser key or button event to native presentation. Scheduled browser timing was 27.8 / 36.6 / 50.9 ms.

The local-link long run matched all 51,250 checkpoints per player and 25 final frame pairs. It failed timing in nine matches, with worst directional scheduled values of 57.6 / 74.6 / 204.1 ms. Despite confirming all edits by 780.654 s, 57 edits started at least one interval late. The backlog peaked at 18.102 s on edit 32. Of the first 31 edit cycles, 27 took more than 2.6 seconds. Those cycles averaged 3.175 s, including 2.045 s in the creator rollover. Mean CPU steal was 8.82% in that period and 0.79% for the next 29 edits. Both input channels reported zero drops. The backlog cleared by edit 62. This is a failed run under the real-time requirement.

On a separate eight-vCPU host with 5 ± 1 ms of UDP delay, the identical draft achieved **25/25 matches on the native displays and 24/25 in the browser**. The native displays measured 26.65 / 38.07 / 75.83 ms. The browser measured 38.3 / 49.7 / 244.9 ms. Both players confirmed the last of 300 edits by 780.585 s and no edit started more than 6.3 ms late. One browser stall in match four failed the gate. On tick 6,593 both native windows presented in 15–16 ms, and both browser status displays took approximately 245 ms. Fresh key and button events reached the remote native renderer at 38.51 / 42.68 / 46.30 ms. Each direction verified all states, end-of-match pixels and control histories. Both test windows used one VM clock with shaped UDP.

Based on these results, we now check game draw completion independently from the next browser frame in every recorded match. The software HUD option also removes Arena's forced SwiftShader settings and disables GPU acceleration in Chromium. Neither test limit changed. The game renderer is unchanged.

### Graphical results on 690309d0c

Both profiles used the same [published tree](https://github.com/Faolain/ts-drp-1/tree/690309d0c), eight-vCPU Boat host, 800 × 600 native graphics, four Mesa threads per game and separate input room. Durations are the worst p95 / p99 / maximum across the two seats in milliseconds. The 25-match session uses the recorded co-op stream. The separate 32.8 s trial uses independent live keyboard and mouse actions driven through Chromium. The 50 / 100 / 200 ms limits apply to each player.

With 5 ± 1 ms of UDP delay, both game windows passed **25/25**. Scheduled native presentation measured 23.34 / 34.33 / 83.13 ms. The browser HUD measured 35.3 / 45.0 / 91.7 ms and passed 24/25. Match 14 missed p95 at 52.0 and 50.3 ms. All 300 edits converged by 780.728 s. The worst start lag was 8.2 ms and edit-to-both confirmation took 1.281 s p95. The fresh run passed its browser timing and state checks, but one seat needed 51.83 ms p95 for key and button events to reach the native renderer. This profile fails the full requirement.


With 1 ± 1 ms per direction, the first fresh test passed at 47.28 / 55.89 / 56.89 ms for key and button events. The long run failed. The native windows passed 21/25 matches and the browser displays passed 18/25. Near the end one minute averaged 21.1% CPU steal. The largest start delay reached 35.783 s. The final edit arrived by 812.968 s. Recording zero pending at 820 s would miss that backlog. None of the failed trials were discarded.


**An independent 1 ± 1 ms graphical run passed all 25 matches and 300 rollovers on the exact same build.** Both seats met every limit, from each original deadline to native presentation and the following browser frame. All 51,250 states per seat and all 25 final frame pairs agreed. Native p95 / p99 / maximum was 25.97 / 37.25 / 87.96 ms and browser timing was 36.7 / 48.1 / 93.8 ms. The last world edit was confirmed by 781.768 s, leaving 38.232 s in the session. Maximum edit start lag was 10.1 ms. The p95 from edit start to durable confirmation on both clients was 1.639 s, so the game uses ephemeral controls for movement and firing.

The separate fresh-input run on that machine stopped on both clients at tick 2,043 of 2,050. The first 2,043 state hashes match. No terminal result was verified. This failed the test. The upstream viewer catches playback exceptions internally, so the original logs cannot distinguish an early terminal outcome from another playback error. Keep it separate from the continuous pass.

All three diagnostic repeats then passed on the same host. The only additional code logged an exception from the game step and rethrew it. The first stop did not recur and remains unexplained. Each repeat had 2,050 freshly simulated states, 256 key/button transitions and 64 pointer moves across the two seats. The worst event-to-native p95 / p99 / maximum across repeats was 41.57 / 47.86 / 50.26 ms. These repeats do not turn the earlier failure into a pass.

Reproduce with the [graphical setup](https://github.com/Faolain/ts-drp-1/blob/690309d0c/docs/game-replay.md) in the private Linux network namespace. Set CRIMSON_ROOT and CRIMSON_ASSETS_DIR to the pinned checkout and installed graphics directory. The two cases run separately.

```sh
export LP_NUM_THREADS=4 CRIMSON_GRAPHICS=1 CRIMSON_SPLIT=1 CRIMSON_SOFTWARE_HUD=1
export CRIMSON_DELAY_MS=1 CRIMSON_JITTER_MS=1
CRIMSON_MATCHES=25 bash scripts/test-crimson-delay.sh --output=test-results/long
CRIMSON_FRESH=1 bash scripts/test-crimson-delay.sh --output=test-results/fresh
```

The final integration worktree includes the latest timing assertions and browser settings in local commit `2cbbaf6b6`. Only the test, its configuration and its documentation changed after the combined unit and restart run. The 5 ms and LAN graphical trials used the complete final #148 tree `fc23c2e468eed06fafbdfaee0d4ea395d24a73e7`, with its separate #144 base. Final TypeScript, ESLint and formatting checks passed. The raw test data excludes textures, game files and audio.

## Rechecking the numbers

Extract `evidence.tar.gz`. The `root` folder holds combined tests, headless measurements and the controlled graphical trials. The `graphics/evidence` folder holds earlier and parallel runs. The `arena`, `chat`, `render`, `contention`, `wan` and `richtext` directories hold the corresponding reports, test copies and failure evidence. The archive omits a Chat baseline log flagged by the credential filter. It retains the regression report.

```sh
python3 summarize.py root/{shaped,finalhud,ideal-lan,lan-replication}/continuous/*/input-timing.json
python3 renderer.py root/{shaped,finalhud,ideal-lan,lan-replication}/continuous/*/input-timing.json
```

The first command checks both confirmation counts and per-match browser timing. The second recomputes the scheduled native and browser latency per seat, checking all 25 paired framebuffer digests. Each draw covers every tick since the preceding draw. Run these commands in a shell with brace expansion.
