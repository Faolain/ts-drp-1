# Two-machine Crimson evidence

December 28, 2026 UTC. All game and browser workloads ran on disposable pairs of Boat VMs. No added delay or loss. Each player used its own Chromium, local WebSocket and pinned Crimson simulator. Graphical trials used one local native renderer per VM. Game datagrams ran directly between the two hosts. Browser control, test signaling and the preflight gesture binding used private forwarded connections. Geographic regions are unconfirmed. Browser event to native draw excludes hardware input and physical display scanout.

## Results

Limits were 50 / 100 / 200 ms for p95 / p99 / maximum on each seat. Each short match required 2,050 simulation steps and four confirmed world edits. A timing miss still fails. The directory names below match the raw artifacts. Log files contain selected timing, route and outcome lines. Raw IPs are consistently replaced with distinct documentation addresses. No machine credentials, game assets or video are included.

| Directory | Hosts and workload | Passes | Source patch against combined tree |
|---|---|---:|---|
| small/first | 4+4 vCPU headless, clocks unaligned | 0/1 | small/run.patch |
| small/second | Same pair, calibrated headless | 3/3 | small/cal.patch |
| small/third | Same pair, two Mesa threads per renderer | 0/1 | small/graphics.patch |
| small/fourth | Same graphics, added channel counters | 0/2 | small/stats.patch |
| large | New 8+8 vCPU pair, four Mesa threads per renderer, recorded | 3/3 | probe.patch |
| fresh | Same pair, fresh keyboard and pointer actions | 1/3 | fresh.patch |
| final | Same pair, fresh, upper clock uncertainty check and concurrent pings | 2/3 | clean-prettier.patch |
| guard-recorded | Same controller, new 8-vCPU member, recorded with causal checks | 0/1 | guard-combined.patch |
| guard-fresh | Same replacement pair, fresh with causal checks | 0/1 | guard-combined.patch |

The initial 4+4 host pair averaged 9.454 ms ICMP RTT over 30 samples. Without alignment the estimated initial skew was −26.6 ms, producing negative one-way results. Keep this as a failed control. Calibrated headless browser timing peaked at 29.90 / 42.30 / 82.96 ms across the three runs. All three graphical trials failed p95. The early path checks used final candidate statistics, with channel counters only for small/fourth. Their evidence is weaker than the 8+8 measurements.

The first 8+8 pair averaged 2.438 ms over its 30 initial pings. All recorded trials passed. Worst scheduled native values were 36.86 / 42.11 / 76.61 ms before local wall-clock uncertainty, with upper endpoint estimates of 37.16 / 42.41 / 76.91 ms. Browser values were 45.10 / 52.40 / 81.50 ms. All edits were visible by 26.164 s. Host capacity and network path both changed versus the smaller pair.

Fresh controls used the two-stride survival route. All six sessions on this pair independently matched every state, final result and framebuffer, checking 128 key/button transitions per direction per run. Three missed timing. During the first final trial, browser p95 reached 51.10 ms and remote event-to-draw p95 reached 54.03 ms. Median ping over successive two-second windows rose from 2.02 ms at tick 0 to 31.0 ms at tick 500 and returned to 2.0 ms at tick 1000. Median simultaneous two-direction capture-to-arrival sums were 3.5, 34.8 and 3.3 ms. Adding opposite directions cancels constant clock offset. This sum includes browser work and is not network RTT. Endpoint-only WebRTC RTT samples missed this transient. The other two trials passed including the uncertainty check.

The replacement member averaged 0.772 ms over 30 initial pings. Both live guarded trials matched frames and passed local causal checks. Member browser p95 reached 58.39 and 60.71 ms, respectively. The fresh event p95 was 60.32 ms. Controller lint work overlapped part of this last fresh run. Some one-way delivery estimates on this pair were negative within clock uncertainty. Do not interpret them as exact packet timings.

## Source and replay

The runtime was the combined premerge source tree `bc40d05623189e9c987a1487d5450a1e1853c618`, including #148 at `c0c702071`, plus `loopback.patch` on the controller and exactly one table patch. The pinned simulator was `807a1347e75cb13d5a6b861b86f1fe02a8bc05cd`. The separate member used the same base simulator adapter. The remote test implementation was committed for review on the #148 branch, after movement fix `f7eaa64e5`. Commit `57e05845c` corresponds to the final series and `51e28b9bb` adds guarded presentation and failure evidence. The latter's last documentation comments followed the live run. These commits have a different base tree from the combined tests. See `docs/crimson-remote.md` in the review commit for a fresh setup. Both rooms were split and the software HUD enabled.

Run from this directory on Python 3.11+ and Node 24. The checks expect the supplied directory structure. Each percentile array shows p50, p95, p99 and max in ms. The timestamps in the initial recorded series use a fixed browser offset. Endpoint intervals include wall-clock and browser-controller sampling uncertainty. They cannot exclude excursions between probes.

```sh
python3 small/summarize.py small
python3 verify.py large fresh final guard-recorded guard-fresh
python3 causal.py
python3 drift.py large fresh final guard-recorded guard-fresh
python3 ping.py final
node historical.mjs large fresh final guard-recorded guard-fresh
```

The historical check tests 45,100 actual tick windows, then injects a stale and a future timestamp for each one. The separate fresh audit requires the prepared pinned simulator checkout as working directory. Pass absolute paths to the bundled audit and a chosen fresh.json using the checkout's Python interpreter. The replay.txt extracts show the guarded auditor on all seven fresh sessions. Timing violations intentionally exit nonzero even after state and frame agreement. To reproduce the stale-log negative, copy one passing session to a temporary directory and run `python3 stale.py /path/to/copy` before auditing the copy. The guard rejects seat 1 at tick 0.
