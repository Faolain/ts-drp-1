# Direct two-host Crimson measurements

28 December 2026 UTC. Each pair of separate 8-vCPU Boat hosts ran Chromium and an 800 × 600 native renderer apiece, with four software rendering threads per window. Each browser sent its own freshly sampled controls through a separate ts-drp input room over direct WebRTC UDP. Its local simulator used loopback. The durable world stayed open through four scheduled edits. There was no added network impairment. Neither host disclosed a geographic region. Public IPv6 addresses have been replaced consistently with documentation examples. Hardware input and display scanout are outside the measurement.

The same seats, origin, rendering settings, direct candidate checks, original 16 ms deadlines and 50 / 100 / 200 ms p95 / p99 / max limits apply throughout. The fresh event check times each of 128 key or button transitions per player from the Chromium event to the opposite native frame. It also checks a conservative upper estimate using both endpoint clock samples. The separate browser budget runs from the scheduled tick to the animation frame acknowledging the native draw. The audit checks every engine state, final result and final framebuffer. Earlier interrupted cases retain incomplete controls and initial clock samples. There is no successful route or simulation claim for an interrupted case.

## Source and order

The premerge combined source tree was `bc40d05623189e9c987a1487d5450a1e1853c618`. The game checkout was `807a1347e75cb13d5a6b861b86f1fe02a8bc05cd`. Both machines used Node 24, the pinned game environment, the split configuration and the software browser HUD. See the two-machine setup in `docs/crimson-remote.md` at `51e28b9bb`. The table records incremental test changes. Tree IDs cover the tracked combined input including the listed test changes. The controller also used `loopback.patch` to bind the two signal relays locally. Delays in the two controlled cases affect setup only.

| Trials | Incremental change | Test tree |
|---|---|---|
| baseline and baseline-repeat | Apply remote.patch and xp.patch to the combined source, incorporating #153 and #154 in tests and examples | b34141d118cd8646a05196cd95f341c18983f2ab |
| pipeline | Add pipe.patch | 801c553b43c72f16a772e55bc7de2dcb16d63957 |
| before-delay | Add before-delay.patch to pipeline for a 31 s wait before input enrollment | Same pipeline tree with diagnostic patch |
| after-delay | Add order.patch to pipeline, then use after-delay.patch for the same wait | 02991f9b27b0302ddb4b65738cebfa8913120835 with diagnostic patch |
| scheduler | Add scheduler.patch to the reordered setup without the diagnostic wait | 7a1877b887de6f24daffea152627b0bee16f4aaf |

One baseline stalled at the first checkpoint assertion. After 429 captures both browsers had one marker, but the host reported epoch 2 and the member epoch 1. A controlled 31 s wait reproduced the same mismatch. Finishing input enrollment before opening the world passed with the same wait, all 2,050 steps and four correct seals. This demonstrates a mechanism for the original failure. The original run did not trace the exact cause. The order change was committed as `946b7f63a` on top of #153.

Two of three pipeline trials passed. The third had a worst fresh p95 estimate of 39.958 ms and an upper estimate of 50.046 ms, failing the unchanged gate. Its affected sender needed 24.8 ms at p95 to sample a keyboard or button event. The scheduled capture timer was 15.2 ms late at p95 on the event ticks for that sender. The scheduler experiment gives that work user-blocking priority while retaining absolute deadlines and ordinary timers as a fallback.

## Reading the evidence

Each directory holds the browser timing and raw local render records. The small text logs retain timing and outcome lines. RTT probes ran every 200 ms and are associated by the controller's UTC timestamps. The two-way delivery sum cancels constant inter-host clock offset. It includes work before and after the network. Single-direction estimates have clock uncertainty. Clock samples bracket the start and end of each match, leaving unobserved drift between the samples possible.

The summary shows worst-seat p95 / p99 / max for each metric in milliseconds. The detailed arrays show p50 / p95 / p99 / max. Event capture measures time until sampling. Slip measures lateness against the original scheduled tick. Simulation includes waiting for the previous draw and time to hand off to the local engine. HUD measures the interval from native draw completion to the next observed browser frame. Individual stage percentiles are not additive.


## Two pairs and CPU pressure

The files under `pair-a` cover the initial connection. One attempt to start the scheduler series exceeded the 180 s test limit before collecting the initial probes. The control connection had sent about 47 MB including 1.6 MB of retransmissions after 96 s. We interrupted the next startup and skipped the third. No player result is assigned to the failed startup. Its `scheduler-ping.log` contains the prolonged RTT increase to about 44 ms. We subsequently started the same fixture from each local checkout with `member-vite.sh`, retaining controller signaling and the private browser-control connection. The test no longer forwarded development modules across the measured link. The `priority` trials repeated the scheduler experiment in this configuration.

Both machines in a second independent pair, `pair-b`, used the same local fixture configuration. All trials named `full`, `loaded`, `final`, `contended` or `mesa6` used the same complete pipeline revision and inputs-first ordering. Starting with the baseline source, add only `full.patch`, excluding docs/game-replay.md. The resulting tracked tree is `9127eee51609ac1339ba6ca1d5ca0c6114270d83`. It contains the final pipeline implementation instead of the initial pipe.patch, and already includes the enrollment ordering. It does not use scheduler.patch.

| Directory | Meaning |
|---|---|
| pair-a/full and pair-b/final | Three fresh sessions per pair without artificial CPU competition |
| pair-a/loaded and pair-b/contended | Three fresh sessions per pair with six normal-priority competitors on each 8-vCPU host |
| pair-b/mesa6 | No competitors, six software rendering threads on the member, four on the host |

`load.py` launched six CPU-only loops per host without pinning, changing priorities or reserving CPU. It checked each process's nice level and sampled kernel counters every second. The pressure runs started after the workers were active and ended before stopping them. `cpu.txt` shows actual competitor core use and machine occupancy during play from `cpu.py`. On shared hardware, background contention and renderer speed may vary independently of the injected stress. These sessions cover a fixed two-player match, not long endurance or a representative Internet sample.

The trial table in each `gates.csv` gives the observed p95 ICMP RTT, both directional point estimates of input delivery and the upper event allowance for each receiving seat. The other timing columns report the worse seat at each percentile. Since these can differ per metric, do not add the two worst values to reproduce a particular seat's upper estimate. `upper1 p95` alone means that seat 1 exceeded the limit only when endpoint uncertainty was included. Other gate failures are listed explicitly. All comparisons use the unrounded values.

Run the verifier scripts within each directory, as shown for pair B.

```sh
python3 gates.py final contended mesa6
python3 verify.py final contended mesa6
python3 stages.py final contended mesa6
python3 cpu.py contended
python3 causal.py
```

For pair A use the trial names in gates.csv, omitting the interrupted scheduler startup for calculations that need complete samples. `replay.txt` extracts results from the independent fresh auditor for every completed match, including timing failures. To rerun the audit use the pinned game's working directory and Python environment and pass absolute paths to the included audit.py and a fresh.json. The fresh auditor exits nonzero on a missed timing limit even after state and pixel verification.

## Observed outcomes

Of the 22 completed sessions, 15 ran on pair A and seven on pair B. All 22 verified stable direct host-to-host UDP in both directions and matched 2,050 ticks, four edits, player outcomes and the final framebuffer within each match. Ten passed all timing checks across the different builds. The two incomplete epoch cases and the separate development server startup failure are excluded from these counts.

The final build ran 13 sessions, including the separate rendering experiment. It met the original timing limits twice in six normally loaded runs and zero times in six CPU pressure runs. No session exceeded the p99 or maximum limits. All timing failures involved the 50 ms p95 limit.

| Pair and configuration | Passed | ICMP p95 range (ms) | What missed p95 |
|---|---|---|---|
| A, normal | 2/3 | 11.2–11.7 | One upper estimate reached 50.621 ms with clock uncertainty included |
| A, pressure | 0/3 | 11.8–13.2 | One missed HUD and fresh event latency, two missed only the upper estimate |
| B, normal | 0/3 | 0.770–1.360 | Member HUD and fresh events |
| B, pressure | 0/3 | 0.691–12.600 | Member HUD and fresh events |
| B, six member rendering threads | 0/1 | 11.700 | Member HUD and fresh events |

Across pressure trials the six competing jobs used 5.796–5.962 cores per host. Even without that pressure, pair B's member took 28.315–32.608 ms at p95 for the simulation stage including local waiting, then 17.156–19.899 ms at p95 for rendering. Its estimated message delivery p95 was 3.675–4.434 ms. Increasing the member rendering threads did not bring this pair within budget. RTT also changed, so that comparison cannot isolate thread count.

Pair B had some negative one-way delivery point estimates, down to −2.684 ms, within the clock uncertainty. These values show why the one-way estimates cannot resolve small packet delays. They remain visible in verify.txt. The scheduled browser checks use local elapsed time. Every native presentation was consistent with the local ordering of control availability and browser acknowledgement within measured wall-clock uncertainty. For a per-run breakdown see gates.csv and each pair's stages.txt.
