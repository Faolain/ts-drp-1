# Established WebRTC route throughput

## Standalone check

On Linux with eight virtual CPUs, Node 22.23.2 and pnpm 10.24.0, both packages built, ESLint and Prettier passed, both typechecks passed and all 142 focused tests passed. See `main.log`. The checkout used main at `aa2a7721b31846822bd7a6f29444dfc2be205e98` (tree `ba56471a58a597d95c43f45cd5c0a88b9c316b9b`) plus `transport.patch` (tree `7a617592bb6747b77d06f63d25cedca8abcc6537`).

| Recipients | Before, publishes/s | After, publishes/s | Change | Pairs faster | Median CPU time per publish, before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 45,025 | 57,098 | +26.8% | 16 of 16 | 12.48 → 9.87 µs |
| 4 | 12,866 | 13,736 | +6.8% | 11 of 16 | 44.39 → 40.82 µs |

The benchmark uses the real Node ephemeral adapter, channel and raw route implementation with controlled signaling, roster and data channels from the repository's WebRTC test fixture. It sends 28-byte unreliable sequenced controls over established links. It checks both sender acceptance and each remote raw route's receive counter. Both versions delivered every expected route frame, including warm-up, for 120,000 one-peer sends plus 30,000 four-peer sends per version. The total was 240,000 deliveries per version.

The benchmark process and one competing Python loop share CPU 6. Twenty rounds alternate the order of the old and new implementations in one process. Each round performs 6,000 deliveries per version. The first four rounds warm up the process. Each pair in `results` gives process CPU and elapsed wall time in microseconds per publication. Throughput uses the reciprocal of median elapsed time. These are controlled transport measurements. They omit a physical network, browser IPC and simulation.

## Reproduction

Place the evidence directory outside a disposable checkout. Run these commands in that checkout with the repository's pinned Node and pnpm, the workspace dependencies and Linux taskset available. Set EVIDENCE to the absolute evidence directory. On the original machine the pnpm store and package builds already existed, so installation used --offline and --ignore-scripts and verify.sh rebuilt both affected packages. On a machine with fewer CPUs set CPU to an available core number.

~~~sh
git checkout --detach aa2a7721b31846822bd7a6f29444dfc2be205e98
git apply "$EVIDENCE/transport.patch"
pnpm install --frozen-lockfile
bash "$EVIDENCE/verify.sh"
CPU=6 bash "$EVIDENCE/paired.sh" aa2a7721b31846822bd7a6f29444dfc2be205e98
~~~

The measured copy of the baseline came from an index holding the specified base tree. The script also accepts the base revision explicitly as shown above. It creates temporary source and test files in the disposable checkout and moves them out after the benchmark. The focused tests for single-pass signaling and live peer IDs failed against the unmodified combined base when only the tests were applied. Its red output is excerpted in `red.log`.

To recompute every reported timing from the supplied data, run `python3 summarize.py` in this folder. Compare its output to `results.txt`. Run `sha256sum -c SHA256SUMS` to verify the evidence files.

## Additional integrated measurements

The same paired benchmark on a combined development tree with Node 24.22.1 produced +14.3% and +13.6% at one and four recipients. See `combined.log`. The combined base tree was `b7185fe9c3bdcbeae3168ddee7d3f16b58d7558d`, with the same four affected files as main. Its patched tree was `1513e8b60a86d63e23c52e6c69440f30bcbb1d1a`. The integrated focused suite also passed 142/142 on Node 22. Node 24.22.1 failed one existing signaling fixture because attaching a listener to a frozen EventTarget throws in that runtime. A minimal reproduction is `node -e 'Object.freeze(new EventTarget()).addEventListener("close", () => {})'`.

An exploratory browser probe used the combined trees, two Chromium contexts, separate room and controls workers, live WebRTC, an input-room checkpoint and 1 ± 1 ms simulated UDP delay per direction. Four runnable Python processes shared CPUs 2–5 with the browsers and local relays during the controls stream. It sent 1,500 synthetic controls ticks per player at 60 Hz in each run, with every tick recovered. It did not run the native game, render frames or exercise durable edits. Instrumentation and OS scheduling also consume time.

**The browser pairs do not establish a latency improvement.** The table shows the slower direction for each statistic in milliseconds. All 18,000 input ticks arrived across the six runs. A control tick can be recovered from the next packet, so this count refers to recovered input ticks.

| Pair | Order | Before p99 | After p99 | Before max | After max |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | before then after | 18.3 | 27.3 | 37.1 | 64.0 |
| 2 | after then before | 10.9 | 17.0 | 38.4 | 47.2 |
| 3 | before then after | 22.0 | 17.4 | 55.4 | 38.2 |

Median slower-direction p99 was 18.3 ms before and 17.4 ms after. These are three paired observations with scheduler variability. The first pair ran on one disposable host and the next two pairs on a second host of the same class. The order on the second host was post2, pre2, pre3, post3. Both affected packages were rebuilt on each version change. No latency threshold or recovery behavior changed.

The repeat runs include whole-host CPU counters from /proc/stat and CPU stall totals from /proc/pressure/cpu at approximately one-second intervals during the 25 s sending window. The first sample per run is the reference point. Busy time includes user, nice, system and interrupts. CPU PSI some measures the fraction of wall time when at least one runnable process was waiting for CPU. CPU 2–5 affinity applies to the benchmark, its competitors and fixture processes. Reported host counters cover all eight CPUs.

The worker probe records gaps above 10 ms in a 5 ms timer on either input worker. The summary counts inputs taking over one tick (16.67 ms) that overlap at least one gap between send and first arrival. Across both versions, 200 of the 208 ticks that exceeded one interval overlapped a gap. This shows temporal overlap only. JavaScript work, garbage collection and scheduling can all delay the timer.

The browser files are supplied for the combined checkout, which includes the split worker harness and software HUD option. In a prepared disposable copy of each tree with built packages, Chromium, iproute2 and unprivileged Linux network namespaces available, run the following with RUN set to the corresponding run label.

~~~sh
cp "$EVIDENCE/profile.config.ts" "$EVIDENCE/profile.pw.ts" .
BURN=4 bash "$EVIDENCE/profile.sh" "$RUN" 1500
~~~

The profile writes /tmp/RUN.json with the chosen label. In the six shared JSON files, absolute timestamps were converted to milliseconds relative to scheduled start and only the per-tick send and first-arrival arrays were retained. The summary subtracts one player's send time from the other player's first arrival for each tick, then uses nearest-rank percentiles. Worker timer gaps are recorded separately in worker-intervals.csv. Raw browser profiles, environment identifiers and machine addresses were omitted.
