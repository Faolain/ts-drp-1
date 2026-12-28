# Crimson software renderer scheduling test

**None of the five matches met the latency budgets.** All five independently verified both seats' 2,050 checkpoints, results, final frame hashes and 128 key/button transitions per direction. All four creator edits were confirmed in each match before 32.8 seconds.

At roughly 4% CPU steal, the two affinity trials reduced the slower seat's draw p95 by 3.29 and 4.17 ms versus the warm control. The competing processes also received around half a CPU less in those trials. Browser and event p95 remained close to 80 ms. The third comparison at 14.49% steal was substantially slower. This evidence does not justify changing the fixture's default worker placement.

Values take the slower seat independently for each metric. All p95 timings are in milliseconds. Competitor CPU is the combined user CPU seconds per second for the six workers during gameplay.

| Trial | Steal | Competitor CPU | Browser p95 | Event p95 | Draw p95 | Last saved edit (s) | Result |
|---|---:|---:|---:|---:|---:|---:|---|
| control | 8.40% | 5.08 | 117.20 | 141.62 | 31.13 | 29.513 | FAIL |
| pinned1 | 4.76% | 4.57 | 82.90 | 79.93 | 23.97 | 28.640 | FAIL |
| pinned2 | 14.49% | 4.59 | 135.80 | 138.70 | 32.72 | 29.698 | FAIL |
| control2 | 4.15% | 5.11 | 84.70 | 85.00 | 27.26 | 29.017 | FAIL |
| pinned3 | 3.69% | 4.60 | 80.40 | 82.34 | 23.09 | 28.451 | FAIL |

## Procedure

This experiment uses the same combined implementation as the #155, #157 and sprite cache tests. All trials use the optional sprite cache with two 800 × 600 native viewers, two Chromium seats, four Mesa workers per renderer and six continuously busy, normal priority CPU competitors. The 8-vCPU Boat fork uses a shared host clock. Fresh keyboard, mouse and button events span 2,050 ticks and the replicas must confirm four creator edits before play ends. The browser and event latency gates remain 50/100/200 ms at p95/p99/maximum. UDP delay is 1 ± 1 ms per direction in an isolated namespace.

The first trial has no affinity changes. The first two affinity trials followed prior runs with CPU steal below 10%. Steal rose to 14.49% in the second affinity trial. A warm control without worker placement followed that run. Its 4.15% steal was below 10%, so we ran the third affinity trial. After the first loaded frame, manual.py assigns the llvmpipe workers one CPU each, using the first four CPUs for seat 0 and the last four for seat 1. It requires those Linux thread names, exactly four workers per seat, and eight allowed CPUs. This is a disposable experiment. It does not change the main drawing threads or reserve CPUs for either seat. The browser, network, UI and six competitors retain their original unrestricted masks. Changing scheduling can affect the actual CPU time received by the competitors.

Run `python3 table.py` to recreate the table. Use verify.py to check the recorded configuration, checkpoints, final results, final frame hashes and edit completion times. The original Playwright verdicts are in the individual trial logs. Independent reruns of the upstream replay check produce the .audit files. For any complete input streams retained in interrupted traces, diagnose.py uses those streams in a separate temporary directory for a diagnostic audit and timing breakdown without changing the original outcome. The summary gives nearest-rank p50/p95/p99/maximum in milliseconds. The browser measure starts at a scheduled tick and ends at the acknowledging animation frame. The event clock starts at the sending browser event and ends at remote draw completion. `python3 summarize.py $(cat trials)` regenerates the summary.

To reproduce, use a disposable copy of the prepared stack with index tree bc40d05623189e9c987a1487d5450a1e1853c618 at /home/user/review-stack, the documented pinned checkout at /home/user/crimson-pinned, its dependencies, display :0 and an authorized graphics directory at /tmp/graphics-install on that machine. Put the scripts and patches in a clean /tmp/load, then run `bash go.sh`. The script checks the measured steal after each run, so different host conditions can change the trial count. If the sequence stops after pinned2 as it did here, run `bash repeat.sh` for the warm control and, if its CPU steal stays below 10%, the third placement trial. The control rerun keeps the manual.py hook present but inactive. This verifies all three project trees and the pinned upstream and asset identities, and rebuilds both the network and node packages. No game assets or captures are included.
