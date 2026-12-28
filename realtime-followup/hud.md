# Chromium input and HUD timing

Two local Chromium players shared one 8-vCPU Boat host on 28 December 2026 UTC. Both players joined one input room separate from the world room. Each used an 800 × 600 native software renderer with four threads on the host display and the software Chromium HUD. The existing network namespace applied 1 ms delay with 1 ms jitter to IPv4 UDP. No CPU competitors ran. These trials do not establish two-machine or physical display performance.


## Outcomes

All eight completed matches passed both timing gates and the original independent verifier. This host was already within budget. No tested scheduling change gave a repeatable improvement in both scheduled HUD and event-to-native p95. The local WebSocket path from native completion to acknowledgement contributed less than 0.8 ms at p95 in both baseline runs, compared with 16.0–16.2 ms from that acknowledgement to the next HUD frame. The browser probe also showed the deferred callback order after pointer presses. The measurements support retaining the existing application path.

The table shows each trial's slower seat at p95 in milliseconds. The slower seat can differ by stage. The raw measurements and summary.csv retain all seat results, including tails.

| Trial | Capture | Event tick slip | Delivery | Draw to ack | Ack to HUD | Event to native draw | Scheduled to HUD |
|---|---:|---:|---:|---:|---:|---:|---:|
| worker1 | 24.20 | 14.30 | 3.90 | 0.77 | 16.10 | 34.98 | 29.10 |
| base2 | 17.10 | 15.00 | 3.80 | 0.78 | 16.20 | 39.59 | 29.50 |
| worker2 | 24.70 | 15.00 | 4.70 | 1.27 | 16.10 | 37.38 | 32.60 |
| base3 | 23.00 | 12.40 | 3.90 | 0.69 | 16.10 | 34.10 | 27.70 |
| prevent | 17.90 | 15.70 | 4.20 | 0.82 | 16.10 | 37.27 | 31.70 |
| opportunity | 15.20 | 12.40 | 4.40 | 1.24 | 16.10 | 41.17 | 32.50 |
| input1 | 16.20 | 13.70 | 4.10 | 0.97 | 16.10 | 40.30 | 30.80 |
| input2 | 24.70 | 14.50 | 4.10 | 1.00 | 16.10 | 37.11 | 30.30 |

## Method

The starting application tree was `9127eee51609ac1339ba6ca1d5ca0c6114270d83` from the two-host campaign. It combines the earlier library stack with the #155 fixture from `7ec5e031a`. Apply exactly one supplied patch to that tree per trial using git apply. The worker file remained unreferenced on disk after the worker trial. Each patch adds `ack` in fresh.json at receipt of the renderer's confirmed tick count. The browser still timestamps `ready` in the subsequent animation frame. Match logs retain the output of the original verifier, including both players' final framebuffer agreement. The tests used the original real keyboard and pointer driver, 16 ms absolute capture deadlines, four world edits, all 2,050 ticks and the original 50/100/200 ms p95/p99/maximum gates.

The completed trials ran in the order worker1, base2, worker2, base3, prevent, opportunity, input1 and input2. A first baseline attempt before worker1 lost the page when the development server reloaded a file at tick 1,453. It produced no complete sample. Subsequent variants were installed only after the previous test had exited.

| Trial | Browser change |
|---|---|
| worker1, worker2 | An extra dedicated worker scheduled wakeups against each deadline alongside the page timer. Unchanged tick displays skipped the DOM write. |
| base2, base3 | Original page timer with acknowledgement instrumentation only. |
| prevent | Suppress default movement and fire actions and text selection. Skip redundant tick displays. |
| opportunity | Check the original deadline during animation frames, incoming controls and native acknowledgements in addition to the page timer. Skip redundant tick displays. |
| input1, input2 | Also check for an overdue tick immediately after recording the browser event and changing the live key or pointer state. Redraw the HUD when either the tick or the checkpoint changes. |

Each trial ran via `python3 run.py TRIAL 0 4 0` on the prepared machine. The default lab directories in run.py must match the local checkout and graphics installation. To regenerate the per-seat summary, run

```sh
python3 summary.py worker1 base2 worker2 base3 prevent opportunity input1 input2 > summary.csv
```

The summary uses the receiving seat's perspective. Each event interval starts at the original browser timestamp on the other player. The event sample is the same 128 key and button transitions as in audit.py. The event tick slip uses the difference between the actual capture and that tick's original deadline. Several events can share a tick. The draw-to-ack interval includes native bookkeeping, WebSocket delivery and browser scheduling. It compares native wall time with the page clock on one host, so submillisecond offsets are possible. All other frame durations use the browser clock. Stage percentiles are independent. Use the pinned game Python environment from its checkout to run audit.py with an absolute path to a trial's fresh.json.

## Browser scheduling probe

The separate chrome-probe.cjs uses a text HUD in Chromium. It timestamps callback order following real Playwright events. Run it with @playwright/test available to Node. Each line in probe.log starts with the preventDefault setting and repetition index. The timestamps are milliseconds after the keydown listener. A 4 ms timeout, a delayed user-blocking task and two routes from a dedicated worker test how early the page receives work after input. This is a diagnostic, excluded from the game results.

## Match 3 in the earlier endurance run

Run `python3 match3.py PATH_TO_SOAK_RESULT` against the earlier pipeline campaign's soak/result directory to reproduce match3.txt. The arrays show p50, p95, p99 and maximum in milliseconds. Match 3 had 175 and 190 browser ticks above 50 ms, compared with one and zero in match 2. Native p95 rose from 16.77 and 16.62 ms in match 2 to 43.36 and 43.98 ms in match 3. The interval from native completion to the subsequent browser frame increased from 16.58 and 16.54 ms to 17.26 and 17.24 ms at p95. Substituting a hypothetical constant 8.3 ms after every native draw would still leave 137 and 145 late ticks against the 102 allowed by nearest-rank p95. That calculation only illustrates the sensitivity to native delays. Every real trial used the actual subsequent frame.
