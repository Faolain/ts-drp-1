# Real-time games and recovery on Boat

[Issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Tested revisions and build instructions](SOURCES.md) · [Raw evidence](evidence.tar.gz) · [Recomputed timings](timings.txt) · [SHA-256](SHA256SUMS)

**The final graphical run passed 25 matches and 300 edits without missing a deadline.** The worst delay starting a world edit fell from 8,013.8 ms to 8.2 ms in consecutive tests on the same host. Fresh controls also passed once at each of four simulated delays. One separate live-input run ended early on both seats. Sustained CPU contention remains an open problem.

These results cover December 27–28, 2026 UTC.

## What broke and what changed

During [the earlier tests](../merge-check/README.md) three runs stopped installing a checkpoint. On the same host another trace captured a fourth stall at epoch 118. The member showed 118 blocks at epoch 117. Its last recorded operation was opening the manifest stream. No open completed in the 30-second check. That trace localizes one stall. It does not explain all four.

[#149](https://github.com/Faolain/ts-drp-1/pull/149) extends the 10-second inactivity timer to negotiation and writes, bounds shutdown during native stream drain and joins cleanup. The 120-second total and three attempts are unchanged. Four silent open/write cases and five shutdown cases failed before the fixes. The 10-second cap alone still caused a missed edit cadence in a controlled fault test. On a WebRTC connection that just negotiated within 100 ms, the final change retries a silent follow-up after 500 ms. A slow or replacement connection retains the ordinary deadline.

### Same injected failure, different retry timing

In a disposable local fixture, the browser's WebRTC peer held the fifth creator-successor acknowledgment for 15 seconds. The same four-edit test ran before and after the early retry. Both short tests passed, which is why recording the individual edit timing matters.

| Negotiation policy | Time to retry | Second edit to member installation | Offer to member installation |
| --- | ---: | ---: | ---: |
| 10-second deadline | 9,997 ms | 10,489 ms | 10,283 ms |
| Early retry on a fast connection | 502 ms | 1,170 ms | 877 ms |

See `fast/fault.py` and `fast/*-events.log`. This was one delayed acknowledgment with four edits 6.4 seconds apart. Ordinary reads, a silent very first negotiation, repeated failures or an uncooperative transport can still take longer than the 2.6-second endurance interval.

[#150](https://github.com/Faolain/ts-drp-1/pull/150) collects remote peer strings from the active connections, deduplicating in first-seen order. This avoids rebuilding IDs on every input broadcast. In separate short profiles, stacks containing `getAllPeers` fell from 9,998 of 58,434 non-idle input-worker samples to 360 of 46,025. Worst-seat scheduled p95 increased from 23.8 to 35.9 ms in the isolated runs. The overlapping Vitest run failed at 51.4 ms. These profiles show less time spent on peer enumeration. They do not establish a net latency improvement. Chromium file writes remained a substantial cost.

## Continuous play

Each 820-second session covers 25 matches, 51,250 ticks per player and 300 alternating world edits. Both players must confirm every edit before play ends and no edit can start a full 2.6-second interval late. Each player must meet 50 / 100 / 200 ms at p95 / p99 / maximum in every match. The table gives the slower seat for each whole-session browser measure starting at the scheduled tick. All rows used 1 ± 1 ms simulated UDP delay per direction.

| Source and run | Browser p95 / p99 / max, ms | Confirmed by end | Last confirmation, s | Worst edit start lag, ms | Verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| Earlier composition, contended headless | 31.9 / 43.0 / 108.7 | 287 | 854.311 | 71,707.2 | Failed backlog |
| 10-second cap, original machine, headless | 22.9 / 28.4 / 574.8 | 300 | 780.466 | 8,044.1 | Failed maximum and cadence |
| Early retry and peer optimization, same machine, headless | 22.1 / 25.6 / 70.3 | 300 | 780.642 | 8.4 | Passed |
| 10-second cap, graphical | 30.2 / 34.6 / 66.8 | 300 | 780.759 | 8,013.8 | Failed cadence |
| Early retry and peer optimization, graphical | 28.8 / 31.9 / 51.6 | 300 | 780.969 | 8.2 | Passed |

* The contended run eventually converged, but 13 edits were outstanding when play ended. VM CPU steal was roughly 38% in two spot samples near epoch 250. This is time the host withheld CPU from the guest. There is no continuous CPU trace from that first long run.
* The 10-second versions had two long member waits on each machine. The original machine saw them at epochs 61 and 240. The graphical run saw them at 26 and 254 and passed all 25 native and browser timing checks. Its slower-seat native p95 / p99 / max was 17.27 / 22.17 / 50.07 ms. The waits are consistent with timeout and retry. These runs did not trace individual aborts.
* The optimized headless run took at most 2,031.2 ms from starting a world edit to confirmation by both replicas. The member trailed the creator's observed checkpoint by at most 594.1 ms. Two traced controls on other hosts had already passed on the earlier tree. One passing run alone cannot establish how frequently the fault recurs.
* The final graphical run confirmed every edit before the next deadline. Edit to both views took 859.7 ms at p95 and 1,074.1 ms at worst. Both native renderers passed all 25 matches. Slower-seat native p95 / p99 / max was 15.52 / 18.83 / 35.69 ms. The machine had ample CPU during both graphical sweeps. Mean VM steal was 0.88% before and 0.34% after, including the short runs. These comparisons combine changes and differing machine load.

## Fresh controls on the final composition

Each player sent Chromium keyboard, pointer and button events over WebRTC to the other seat. Each 32.8-second run measured 128 key and button transitions per direction and checked aim separately. The independent verifier replayed both captured streams, compared 2,050 state checkpoints per player and verified the final rendered image hashes. The event clock starts at the initiating browser event and ends when the receiving native game completes the corresponding draw. It excludes physical input hardware and display scanout.

| Simulated delay per direction | Slower native p95 / p99 / max, ms | Result |
| --- | ---: | --- |
| 1 ± 1 ms | 36.22 / 39.54 / 43.81 | Passed |
| 5 ± 1 ms | 42.42 / 46.27 / 51.27 | Passed |
| 10 ± 1 ms | 44.43 / 51.38 / 53.58 | Passed |
| 20 ± 1 ms | 49.16 / 51.72 / 57.55 | Passed |

Each condition ran once in this sweep. At 20 ms, scheduled browser p95 reached 49.7 ms against 50 ms. Before the fast retry and peer change, this host passed at 1 and 5 ms with native p95 of 40.96 and 42.53 ms.

### What happened under load

The other host missed the limits in both initial graphical runs and all six additional runs with the early retry but before the peer change. Its six-run VM CPU steal averaged 26.03% and peaked at 47%. With a repeated 5 ms link, event-to-frame p95 reached 173.26 ms on one seat. Across both seats, p95 from capture to arrival was 27.7 ms, arrival to the start of drawing was 89.58 ms and drawing was 40.33 ms. The middle interval includes waiting for the other input, scheduling, simulation and bridging. Percentiles are independent and do not add. [Stage data](stages.csv) combines both directions for diagnosis. The pass criteria always apply to each direction independently.

### CPU allocation and a separate playback stop

On a third host, `capacity.sh` restricted the two browsers, two renderers and test processes together with Linux CPU affinity. It left the display server and other system processes outside that restriction. At 1 ± 1 ms, each allocation ran twice in reverse order. Eight of ten runs passed. This is a CPU allocation experiment, separate from sustained host contention.

| Available CPUs | Mesa threads per renderer | Passes | Observation |
| ---: | ---: | ---: | --- |
| 4 | 2 | 2/2 | Native p95 at most 45.42 ms |
| 4 | 4 | 1/2 | First run missed the native limit at 50.61 ms |
| 6 | 2 | 2/2 | Both passed |
| 6 | 4 | 2/2 | Both passed |
| 8 | 4 | 1/2 | Both viewers stopped at tick 1,988 on the second run |

Both logs in `cpu/cpu-b8-4` match at every one of the 1,988 completed checkpoints. The viewer could not advance the next tick. We do not know why it stopped. No complete timing result exists for that attempt. It remains a failure. Leave `LP_NUM_THREADS` unset for automatic sizing unless comparing specific allocations. Two samples per setting do not establish an optimal thread count.

After that failure, [#148](https://github.com/Faolain/ts-drp-1/pull/148) gained diagnostics at [70e8f020d](https://github.com/Faolain/ts-drp-1/commit/70e8f020d6693e1d610799c4f1db67cd3cb321f8). They preserve inputs through the attempted tick and the viewer's stop reason when available. Both seats saved matching prefixes in an injected failure at tick 170 and the browser correctly failed. A normal run then passed with 44.45 ms worst-seat native p95. See `diag-negative/` and `diag-normal/`. This change does not recover the missing inputs from the earlier failure.

## Chat, chess and recovery

* **Chat** completed 300 creator seals and member installations in sequence. Both pages observed all 2,972 attempts exactly once, including 1,022 creator sends and 1,950 member sends. They retained matching 2,000-message histories. All 15 checks passed in one run lasting 1,151 seconds. The member's Enter-to-local display p95 was 1.7 seconds and maximum was 4.061 seconds. The member's message on the creator page had a p95 of 3.7 seconds and maximum of 6.245 seconds. Percentiles are histogram bucket upper bounds. The five-second gate applies only to member local display in the rollover windows. The pending message reflects actual progress while the draft stays editable. The separate ordered-history benchmark improved the common case from 0.108 to 0.040 ms, with a regression from 0.106 to 0.147 ms for a late inversion. The 16 KiB page-size experiment was inconclusive and was left out.
* **Combined tests** passed 127 checks across 19 suites, five Chat browser cases, the chess game, the six-epoch Arena restart scenario and a short Crimson replay. Chess reached the same mate on both pages. Black was ready 2,309 ms after grant. The interrupted move took 3,962 ms to appear on both pages. Arena used WebGL on both pages, exercised one reload and four renderer crashes, and ended with 22 blocks. The final tree separately passed the network build, package typecheck, 97 checks across 11 suites and the Arena restart test.
* **#125** passed 54 focused checks and three selected end-to-end cases. Closing interrupts history retrieval when the transport honors cancellation. An older mirror that ignores the signal can still delay close.
* **#135 and #145** passed 47 counter/recovery checks and 20 storage and migration checks respectively. The latter had one conditional subprocess test skipped in the parent. Grid's original listeners received both full and ready after a move. These were targeted checks, without broad browser disk exhaustion coverage.
* **#137 and #139** passed 27 scheduler tests and 44 shard and delivery checks after rebuilding the issuance-store dependency. **#138** reproduced author number reuse on an unchanged clock, then passed five focused tests and three browser cases, including reload, collaborative editing and composition. Range reservations depend on an intact shared IndexedDB database. Cloning or rolling it back with the identity can still cause reuse.
* **#146** originally left two tests pointing to an unpatched pnpm store directory. Fixing the imports also exposed a stale exact lockfile expectation. Tests now load the installed dependency and pin the patched lock entry. The network typecheck and all 18 affected tests passed. See `net-check/` for both failures and reruns.

Focused test counts overlap and coverage was disabled for the subsets. GitHub CI is independent. The remaining release questions include reproducibility over three consecutive runs, heavy CPU contention, physical network conditions, and crash and quota recovery across all five applications.

## Recompute the results

Check out this evidence commit or download the files in this folder. Verify checksums before extraction. Run from this folder with Bash and Python 3.9 or newer.

```sh
shasum -a 256 -c SHA256SUMS
mkdir replay
tar xzf evidence.tar.gz -C replay
bash replay/verify.sh
```

The offline scripts compare both players' timing streams, event transitions, saved checkpoint hashes, final frame hashes, and the timing of each alternating writer's edit on both replicas. The original live test also ran the independent simulator. To rerun it use [the source manifest](SOURCES.md), the project's [game preparation instructions](https://github.com/Faolain/ts-drp-1/blob/56dc5c6745706f81542f6ee905f533898627deaf/docs/game-replay.md) and `bash /path/to/replay/graphics.sh` from the prepared checkout. `combined/commands.sh` and `net-check/commands.sh` list the focused suites. To rerun Chat use the following command from the checkout.

```sh
BROWSER_FPS_APPS=chat BROWSER_FPS_EPOCHS=300 BROWSER_FPS_OUT=/tmp/chat-long pnpm exec playwright test -c playwright.browser-app-fps.config.ts --project=chromium --workers=1
```

The archive retains selected raw test results for passes and failures. The stage traces and Chat browser logs were filtered, ephemeral test peer IDs were removed where encountered, and worker profiles are represented by aggregate counts. An injected fault, a failed initial lint, a missing temporary TypeScript fixture declaration and failed test runs are included for context.
