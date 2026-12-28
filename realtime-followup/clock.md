# Browser clock experiment, 28 December 2026 UTC

No two-machine game passed here. The isolated two-host WebRTC exchange in standalone.json collected 20 timestamped round trips between browsers on two 8-vCPU Boat machines. The lower bound is the largest reply minus return time, less 0.2 ms. The upper bound is the smallest receipt minus send time, plus 0.2 ms. The resulting interval for member minus host is [−9.4002, 12.4998] ms. This is a calibration result only.

The two-machine control timed out after 180 s during setup. The direct attempt was stopped after the forwarded browser connection stalled. The peerlocal attempt attached a separate local Playwright driver on the member for the same event schedule but timed out waiting for a dialable room after 45 s, before any continuous input. These experiments used private loopback forwarding via the controller laptop. Playwright commands took about 300 ms each, well above the direct path. The direct WebRTC test used the same private coordination method.

## Single-machine controls

Two Chromium instances ran fresh input and two native renderers on one 8-vCPU Boat machine. The member dispatch invoked the second simulator locally. Both relay listeners and the browser control server were bound to loopback. The split room, software HUD, four rendering threads per window, 16 ms deadlines, four edits and 50/100/200 ms p95/p99/max limits were unchanged. Both address checks correctly failed every local run. All addresses in the local recordings were replaced with the same documentation address.

The first local run mixed a preliminary recorder with a newer audit. The audit rejected the unbracketed pre-play exchanges. The three subsequent runs completed the 2,050-step independent replay, matching frames and timing checks.

| Run | Game path | Event p95 by seat | Controller-only upper p95 | Refined upper p95 |
| --- | --- | --- | --- | --- |
| impaired | 5 ms Linux netem delay on loopback UDP | 41.618 / 42.936 | 43.425 / 44.643 | 43.425 / 44.643 |
| bracketed | loopback | 34.246 / 33.094 | 35.850 / 34.576 | 34.605 / 33.735 |
| final | loopback, observer cleanup | 35.608 / 25.531 | 36.961 / 26.949 | 35.909 / 26.179 |

The timing comparison uses identical timestamps within each recorded match. No evidence here changes a historical failure or establishes a WAN gameplay improvement. The upper bound preserves the original controller midpoint and both endpoint extremes. Skew must be stable within each calibration window. Excursions between the windows remain unobserved.

## Recheck

Use Python 3 and run `python3 -B bounds.py` here. For the independent verification run the included audit.py with the absolute path of a fresh.json inside the pinned game environment, using the pinned game checkout as working directory. Keep remote_clock.py beside audit.py.

The control source was the previously recorded combined tree 9127eee51609ac1339ba6ca1d5ca0c6114270d83. Apply clock.patch to that tree for impaired and bracketed, yielding ba430ca3803cd0c1671cbe582f22eaa0c0bf8821. For final use cleanup.patch alone on the same control tree, yielding 84c9887945df04379bbaa2ae5fb987c4def077f7. This incorporates the test changes from 0a25c69ea. Only the local browser control port was changed in the test runner for the single-machine runs. The full final log excerpt reports the rejected peer addresses explicitly.
