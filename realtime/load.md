# Crimson fresh inputs under CPU contention

Boat Linux, 8 vCPU. The in-repository pnpm was 10.24.0 (tested.log). The system default outside the checkout was 10.34.5 (versions.txt). The pinned verifier and asset installation were local to Boat. This directory contains numeric measurements, inputs, hashes, commands and logs. The prepared stack was tree bc40d05623189e9c987a1487d5450a1e1853c618. The first three trials used that stack as-is. From sliced onwards route.patch doubles the number of consecutive gestures in each direction before turning. The full session still requires 128 key/button transitions and at least 32 aim events per player over 2,050 ticks at 16 ms. Each run opens two fresh browser contexts and two independent 800 × 600 software-rendered native viewers. Each has one 32.8 s match and four edits. Simulated UDP delay is 1 ± 1 ms per direction in a private network namespace.

The first three fields after each run label in commands are the number of CPU workers, Mesa threads per renderer, and the positive nice adjustment applied *only* to the competing workers. There is no privileged scheduling. The two runslice.py trials additionally request a 300,000 ns normal-policy time slice for the test subprocess and its descendants. CPU workers stay at their default slice. These trials are exploratory and differ in measured CPU steal.

On a disposable copy of the prepared Boat fixture, place the scripts in an empty /tmp/load directory and run bash rerun.sh. The script expects an authorized graphics directory with the pinned checksum and changes the movement route once. Run bash publish.sh to recompute the data after testing. Rebuild the comparison with python3 table.py. For offline recomputation use python3 summarize.py followed by the run labels in commands, python3 partial.py for incomplete matches, and python3 windows.py followed by the same labels to compare scheduled HUD p95 during and outside checkpoint operations. See each .audit for a second invocation of the independent replay after the timing runs. The .log files record original gate decisions. The upper latency limits per seat are 50 / 100 / 200 ms at p95 / p99 / maximum.

Each CPU worker loops continuously starting five seconds before test invocation through process exit. The -cpu.csv files sample /proc/stat and /proc/pressure/cpu at approximately one-second intervals. Summaries use differences between the first and last samples within actual gameplay. Busy excludes steal, idle and I/O wait. Competitor vCPU is the sum of process user-time deltas divided by 100 ticks per second and elapsed seconds. PSI is the kernel's cumulative CPU some stall time divided by elapsed wall time. All summary timing groups use nearest-rank p50, p95, p99 and maximum in ms. Browser time starts at scheduled tick and ends at the browser frame acknowledging native completion. Event time begins at the sending browser event and ends at the receiving native draw completion. Stage percentiles in summarize.py cover all ticks for capture to arrival, arrival to draw start and draw completion to browser frame. Draw time covers native draws, each potentially covering multiple ticks. Do not add the stage percentiles.

LP denotes Mesa software renderer threads per player. Each table value takes the larger of the two seats independently for that metric. There is one run per row. Last edit is measured from the scheduled start to the last observed confirmation on both replicas.

Only reserved1, reserved2 and reserved3 isolate workloads. Each starts six continuously runnable, normal-priority CPU loops with taskset -c 0-1, and the test with taskset -c 2-7. The display server and other system services keep their existing CPU affinity. The resulting CPU pressure is concentrated on the first two CPUs. The six loops share a maximum of two CPUs, so this is a capacity reservation and does not model an overloaded game CPU pool. The three unreserved trials use two ordinary workers without affinity limits. The `one` trial stopped after the game recorded death at tick 1,931 and playback wound down at 1,962. Its CPU summary covers the partial session and is excluded from full-match timings.

| Trial | Worker count, nice, LP | Busy % | Steal % | CPU PSI % | Worker CPUs | Browser p95 / p99 / max | Event p95 / p99 / max | Last edit confirmed (s) | Verdict |
|---|---|---:|---:|---:|---:|---|---|---:|---|
| baseline | 6, 0, 4 | 97.23 | 0.69 | 34.85 | 5.32 | 93.4 / 120.7 / 168.5 | 91.6 / 122.46 / 124.16 | 28.223 | Fail |
| two | 6, 0, 2 | 97.5 | 0.84 | 35.42 | 5.31 | 111.2 / 140.2 / 186.9 | 113.79 / 133.12 / 136.69 | 28.293 | Fail |
| one | 6, 0, 1 | 98.08 | 0.78 | 28.25 | 5.46 | — | — | 28.847 | Fail |
| sliced | 6, 0, 4 | 86.49 | 10.57 | 43.15 | 4.86 | 217.3 / 307.6 / 385.6 | 193.91 / 276.99 / 281.59 | 30.773 | Fail |
| sliced2 | 6, 0, 2 | 90.43 | 7.47 | 39.09 | 5.12 | 184.8 / 239.6 / 331.8 | 189.16 / 225.43 / 230.06 | 29.978 | Fail |
| repeat | 6, 0, 4 | 91.19 | 6.09 | 40.36 | 4.99 | 130.6 / 167.4 / 233.6 | 135.4 / 218.23 / 226.11 | 28.919 | Fail |
| priority | 6, 8, 4 | 95.42 | 0.09 | 34.18 | 5.14 | 74.1 / 91.9 / 140.2 | 79.14 / 91.07 / 93.91 | 28.024 | Fail |
| eight | 6, 0, 8 | 96.9 | 0.11 | 30.07 | 5.49 | 82.6 / 107.9 / 140.0 | 93.54 / 130.95 / 141.18 | 27.904 | Fail |
| priority2 | 6, 8, 4 | 96.69 | 1.52 | 38.6 | 4.9 | 90.2 / 112.2 / 188.7 | 98.98 / 113.81 / 120.3 | 28.169 | Fail |
| idlepriority | 6, 19, 4 | 97.74 | 0.15 | 36.58 | 5.05 | 74.8 / 94.7 / 138.6 | 72.93 / 102.2 / 117.5 | 27.995 | Fail |
| four | 4, 0, 4 | 90.39 | 1.05 | 28.11 | 3.9 | 70.8 / 87.4 / 134.0 | 75.15 / 126.88 / 134.27 | 27.509 | Fail |
| three | 3, 0, 4 | 80.02 | 0.45 | 21.13 | 2.98 | 52.2 / 63.0 / 91.0 | 51.8 / 63.67 / 66.86 | 27.318 | Fail |
| reserved1 | 6, 0, 4 | 60.8 | 0.12 | 48.87 | 2.0 | 31.3 / 40.0 / 82.4 | 36.9 / 39.42 / 39.94 | 26.362 | Pass |
| reserved2 | 6, 0, 4 | 72.91 | 4.91 | 54.1 | 2.0 | 102.4 / 129.9 / 190.7 | 114.21 / 157.02 / 174.02 | 29.285 | Fail |
| reserved3 | 6, 0, 4 | 80.35 | 0.64 | 52.98 | 2.0 | 62.9 / 78.2 / 100.2 | 64.12 / 75.79 / 78.02 | 27.297 | Fail |
| unreserved | 2, 0, 4 | 58.52 | 0.17 | 9.2 | 2.0 | 38.2 / 50.5 / 74.3 | 41.14 / 51.18 / 52.06 | 26.825 | Pass |
| unreserved2 | 2, 0, 4 | 65.55 | 1.51 | 14.18 | 2.0 | 43.6 / 56 / 74.1 | 45.9 / 58.48 / 58.87 | 27.222 | Pass |
| unreserved3 | 2, 0, 4 | 59.2 | 0.1 | 9.12 | 2.0 | 38.0 / 48.1 / 62.9 | 43.33 / 48.8 / 54.23 | 26.494 | Fail |
