# Can the room keep up with the players?

28 December 2026 UTC · [Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Archive](evidence.tar.gz) · [Checksums](SHA256SUMS) · [Earlier measurements and historical PRs](../rollover-analysis/)

**Responsive natural play is possible on Boat. Sustained contention still fails the release gate.** The updated forced run cleared 300 edits before the game ended. Players still experienced long waits during play. Of 300 scheduled placements, 108 started at least 100 ms late, 53 slipped by at least a full 2.6 s interval and none were confirmed within 500 ms. Both players met all native and browser timing limits together in only 8 of 25 matches.

## The unchanged forced test

Two actual Chromium clients, separate input and durable world rooms, two independent native software-rendered viewers, 25 consecutive 2,050-tick games per seat. The input schedule lasts 820 s. Every 2.6 s a new world placement is due. The test forces an epoch transition after every edit and awaits both observations before starting the next. Six normal-priority CPU loops compete on eight vCPUs. A long start delay can accumulate across many rollovers.

Times in ms. Each pair is creator / member. Median uses the midpoint of the two central samples. HUD includes the browser animation frame after native confirmation.

| Run | Confirmation median | Worst start delay | HUD p95 | Native p95 | Pending at 820 s |
|---|---:|---:|---:|---:|---:|
| Target | <500 each | <100 | ≤50 each | ≤50 each | 0 |
| [Prior recording](../realtime-followup/) rescored | 2,782 / 2,961 | 114,453 | 77.8 / 77.1 | see earlier report | 25 |
| Baseline | 2,749 / 3,155 | 123,106 | 73.0 / 73.7 | 60.9 / 61.3 | 33 |
| Updated | 1,781 / 1,877 | 15,895 | 58.8 / 58.3 | 46.5 / 46.3 | 0 |

- The original nearest-rank p50 values of 2,776.6 / 2,953.5 are preserved alongside the midpoint medians. Each match must also meet p99 ≤100 ms and maximum ≤200 ms. The updated creator had a 285.3 ms HUD maximum and 252.9 ms native maximum.
- Both new campaigns completed 51,250 ticks per seat and matched 25 final frame hashes across seats per campaign. The last edit was seen on both sides at 867.25 s and 781.43 s respectively. Both campaigns returned failure. The original failure about a full interval of delay is retained.
- The baseline and update ran on different VMs. CPU busy was 99.07% and 97.43%, steal 0.13% and 0.08%, and the six workers consumed 5.24 and 5.50 cores respectively. The updated run includes multiple changes. This comparison does not isolate a causal speedup.
- The updated run peaked at eight outstanding placements. The worst delay came before epoch 195. In match 16, only nine edits finished, seven remained pending at the match boundary and the slower HUD p95 reached 101.1 ms. Match 25 had no new scheduled edits. The per-match CSV preserves these differences.
- On all 300 updated transitions the member was last to report the new epoch, regardless of who edited. For creator edits, the local issue p50 was 7.3 ms, creator rollover p50 was 1,255.8 ms, and time from issue return to member observation was 1,736.0 ms. For member edits those values were 46.1, 1,094.3 and 1,774.8 ms. Polling, transport, storage and processing overlap. These percentiles cannot be subtracted to obtain member CPU time.

## Fresh player actions during natural rollover

Each player moves, aims, fires and releases controls through browser events while 48 distinct Arena cells are placed at 500 ms intervals. The placements use the real world bridge with aim-dependent height. They are test actions alongside Crimson gameplay. The automatic policy chooses when to close. The test requires both players to edit before and after the transition and all placements to appear on both sides by 32.8 s.

Each row reports the slower player's p95 for browser readiness and for a remote key or fire transition to a completed native draw. Latency starts at the scheduled tick or browser event respectively. It excludes physical input hardware and monitor scanout. Edit timing ends after the call returns and both projections show the edit. It does not time an individual disk commit.

| VM / trial | Competing workers | Steal % | Confirmation medians (ms) | Max start delay (ms) | HUD p95 (ms) | Event p95 (ms) | Verdict |
|---|---:|---:|---:|---:|---:|---:|---|
| A / freeA | 0 | 0.16 | 15.2 / 100.1 | 9.5 | 29.6 | 35.88 | Pass |
| A / busyA | 6 | 0.06 | 54.9 / 212.8 | 11.8 | 47.4 | 53.99 | Fail |
| A / freeB | 0 | 0.04 | 12.0 / 80.9 | 8.4 | 26.4 | 33.70 | Pass |
| A / freeC | 0 | 0.63 | 18.7 / 117.7 | 9.0 | 33.6 | 39.39 | Pass |
| B / freeA | 0 | 15.43 | 59.3 / 294.0 | 12.6 | 68.7 | 77.31 | Fail |
| B / busyA | 6 | 15.76 | — | — | — | — | Incomplete |
| B / busyB | 6 | 4.84 | 212.9 / 558.3 | 36.0 | 99.5 | 100.73 | Fail |
| B / freeB | 0 | 6.09 | 46.3 / 226.7 | 8.8 | 38.5 | 39.20 | Pass |
| B / freeC | 0 | 22.67 | 141.3 / 452.0 | 11.0 | 73.8 | 65.17 | Fail |
| B / busyC | 6 | 24.8 | — | — | — | — | Incomplete |
| B / delay20 | 0 | 40.55 | — | — | — | — | Incomplete |
| A / twoA | 6 | 0.06 | 114.8 / 363.7 | 12.2 | 64.2 | 59.84 | Fail |
| A / fourA | 6 | 1.06 | 140.0 / 548.3 | 16.0 | 79.4 | 78.66 | Fail |
| A / fourB | 6 | 0.06 | 63.8 / 268.2 | 14.6 | 57.8 | 59.35 | Fail |
| A / twoB | 6 | 0.07 | 76.7 / 327.6 | 10.5 | 71.5 | 73.95 | Fail |

VM A is the host used for the updated endurance campaign. All three free trials passed with no added competitors. In busyA the HUD and edit budgets passed, yet actual events missed at 52.33 / 53.99 ms. The live event test remains mandatory. The slowest edit took 2,330.6 ms even though the two confirmation medians were within target. The VM B trials used the same gameplay runtime on another host. Steal is the share of guest CPU time lost to the hypervisor during the input schedule. A run with zero added competitors can still lose CPU time.

Two six-worker trials on B failed before producing a complete input recording. In busyA both replicas showed all 48 cells, yet neither player issued a new edit on the successor. In busyC all 48 calls returned, but the creator had never observed member placements 43, 45 and 47 at the deadline. The member had seen all 48 at least once. Partial snapshots showed 46 and 47 blocks. This is a real convergence deadline failure. The original evidence cannot establish whether any edit was permanently lost. Their partial traces are retained and excluded from the timing pass count. The delay20 trial added 20 ± 4 ms of emulated UDP delay. Both replicas showed all 48 cells. Only the creator issued a placement on the successor. The VM lost 40.55% of CPU time to its host. This is an incomplete sensitivity test, unsuitable for inferring WAN performance.

The last four trials use the combined tree with #170 and #171. The order is two, four, four, two llvmpipe threads per native renderer with six competitors throughout. All other gameplay settings are unchanged. No change to scheduler priority or tick deadlines was made.

None of the four thread trials passed. Reducing the thread count first improved and then worsened event p95 in the reverse comparison. No renderer configuration is promoted. Among the 15 trials in the table, all 12 complete recordings agreed on controls, all 2,050 checkpoints, outcome, final frame and all 48 cells. Three incomplete recordings are excluded from that agreement claim.

**Separate failure follow-up.** On B we kept the original deadline, saved the failure, and observed projections once a second for a further 30 seconds without forcing a refresh. All 48 calls returned by 25.27 s. At the 32.8 s deadline the creator had never seen member cells 41, 43, 45 or 47. The partial snapshots showed 44 cells each. At 34.14 s the two pages showed 46 and 47. By the 35.16 s sample both showed the same 48 cells, including exact heights and styles, and matched for all 30 remaining samples. The run still failed. This demonstrates late convergence on the repeat. It cannot settle the eventual outcome of the earlier busyC failure. See `observe/retry/match`, `runner/watch` and `incomplete.txt`.

## Separating the costs

- In the same-input control experiment, two direct native viewers consumed recorded controls without the live WebRTC and room path. For one candidate natural match, the direct control had event p95 of 48.03 ms and the live session had 62.38 ms. The direct run used the same inputs and six competitors. Its timing starts from recorded events, so the difference includes scheduling and browser work. It is not a pure measurement of library cost. Direct rendering alone sometimes exceeded 50 ms.
- Allowing already-arrived controls into the upcoming draw preserved all 2,050 per-tick and 684 batched framebuffer hashes against the original. Paired direct event p95 changed from 62.94 to 41.78 ms in one order and from 33.60 to 48.03 in the other. The viewer change stays experimental.
- All nine independent scheduling trials agreed on input, 2,050 checkpoints, final result and final framebuffer. None passed latency. Short scheduling slices, browser affinity, synchronous software rendering and retaining HUD text are experiments only.
- On the browser disk path, batching SQLite rollback-journal writes removed roughly 59% of synchronous writes. Mean edit time rose from 2,133 to 2,547 ms in one comparison and fell from 3,436 to 2,421 ms in the other. The experiment stays disabled. Nine Chromium recovery cases passed twice on the integrated build and covered quota, short writes, cache spills and worker death. They do not simulate power loss.
- The creator readiness change reused preparation in 6 of 6 measured reserved-sequence transitions, up from 0 of 6. In a separate native probe, fence plus readiness encodes fell from 8,835 to 6,992 and decodes from 9,270 to 7,879. Additional fence work was outweighed by less repeated readiness work. The isolated count reduction does not prove any particular game speedup.

## Changes available for review

| Draft | Behavior and verification |
|---|---|
| [#167](https://github.com/Faolain/ts-drp-1/pull/167) on [#164](https://github.com/Faolain/ts-drp-1/pull/164) | Flush accepted moves before releasing the current owner when installation is retried. Preserve the owner on a full disk. Two failing cases passed with retry, duplicate delivery and reopen. |
| [#168](https://github.com/Faolain/ts-drp-1/pull/168) | Check the signing cursor separately from the reservation limit. Reuse the prepared result only after exact correspondence checks. 65 targeted tests passed. |
| [#169](https://github.com/Faolain/ts-drp-1/pull/169) on [#166](https://github.com/Faolain/ts-drp-1/pull/166) | Run either scenario with zero or six competitors. Measure both writers, reject incomplete traces and require the original Playwright verdict. Six budget tests passed. The original capture reproduced the 114.45 s delay and 25 pending edits. |
| [#170](https://github.com/Faolain/ts-drp-1/pull/170) | Recheck terminal state before gap repair. Two reopens through a migrated link preserve the exact source outbox and a new target write. Prevents new invalid tails. Existing malformed outboxes are outside this fix. |
| [#171](https://github.com/Faolain/ts-drp-1/pull/171) | Report failed final saves after both the original and redirected owners finish shutting down. A rejected close is terminal. Flush first when a retry is needed. The last two drafts had five red-to-green regressions and 60 distinct passing native tests together on the main-based checkout. |
| [#172](https://github.com/Faolain/ts-drp-1/pull/172) on #171 | Propagate failures through both browser bridges and show a visible save warning. 33 unit and eight Chromium checks passed. Browser tests injected quota errors after real operations. Native cases failed SQLite COMMIT. Browser unload can still interrupt cleanup. |


The integrated Node build and 13 targeted suites passed with 99 tests and six skips on tree `3d40d4a7217ea9061861c632df4c1237445d544f`. The first attempt to apply #171 encountered an existing import of isStorageFullError in the integrated tree. The archived patch omits that duplicate import. The build and test log records both the initial conflict and successful checks in `combined-checks.txt`. #172 was verified separately against #171.

A subsequent build of the combined changes with #172, tree `34b7cf05d00f03c6192e061363ad2b2222d0d55d`, also passed all 33 shutdown and worker tests and the three application typechecks. See `combined-bridge.log`. These tests overlap with earlier counts.

## Reproduce and audit

Extract [evidence.tar.gz](evidence.tar.gz) in a new directory and run `sha256sum -c FILES.sha256`. The archive retains successful and failed measurements, including timing outliers. Check the archive and report against [SHA256SUMS](SHA256SUMS).

- `baseline` and `updatedrun` contain raw JSON, graphics event logs with hashes, original exit codes, pressure samples, latency reports, edit rows, and per-match tables. From the extraction root run `python3 runner/review/verify.py updatedrun`, `python3 runner/review/edit-timing.py baseline updatedrun` and `python3 runner/windows.py baseline updatedrun`. These scripts regenerate CSV files. The full release verdict also requires the original test and the stricter budget CLI to pass. `proof` includes the prior traces, their scores, and a separate failing four-vCPU check.
- `paired`, `auto` and `threads` contain the natural matches. From each directory run `python3 ../runner/review/check.py` for complete placements, input equality, per-tick state, final outcome and framebuffer checks. Use `python3 ../runner/review/metrics.py` to include partial placements. A missing trace is a failure. In summaries, −1 for pressure means that counter was unavailable.
- The exact composite source is reconstructible without any local branch. Start on a disposable Linux clone of [aa2a7721b](https://github.com/Faolain/ts-drp-1/commit/aa2a7721b31846822bd7a6f29444dfc2be205e98). Run `git apply --index /path/to/runner/prepare.patch` to obtain tree `bc40d05623189e9c987a1487d5450a1e1853c618`. Follow the repository build and Crimson fixture setup including the pinned [upstream checkout](https://github.com/banteg/crimson/commit/807a1347e75cb13d5a6b861b86f1fe02a8bc05cd). No game assets are included. Copy the relevant runner subdirectories under /tmp and adapt checkout paths to the scripts. Use a fresh prepared checkout per start script.
- Run `bash /tmp/load/start.sh` for baseline tree `0d16e79b56cbcf5ad563bf22beb42ca13a97bac1`, or `bash /tmp/updated/start.sh` for tree `4d98188c802ff7775576d012d0c7697202043666`. Run `bash /tmp/review/extract.sh baseline` or `bash /tmp/review/extract.sh updatedrun` respectively after the campaign, writing stdout to /tmp/collect.log. The latter expects the focused test log in /tmp/tests.log. The review step uses the final scorer. Both scores on the updated recording are byte-identical.
- The updated tree adds #167, the production change from #168, the experimental viewer and the initial scorer. The `quality/start.sh` tree `4082c74e0055c448a9b0138b9ea4e658032c57df` differs only in test typing, an additional budget test and stricter trace validation. Both use the same gameplay runtime, opt-in sprite cache, split inputs, 800 × 600 graphical viewers and software HUD. Scripts in `runner/review` describe the subsequent paired, combined and thread trials.
- `viewer`, `opfs`, `inc`, `interactive`, `shutdown` and `recovery` provide separate scripts and scope notes. Some use the [earlier composition archive](../rollover-analysis/evidence.tar.gz). The focused Node build and typechecks passed. A separate mixed source/distribution TypeScript check reported existing fixture type conflicts, detailed in the corresponding notes.

## Remaining release work

First instrument member receipt, verification, durable commit, binding and first projection separately for both writers. Keep scheduled controls and player-visible observations on the original clock. Recheck the same recording against a baseline on the same VM before attributing a performance win. The shared handoff in #164 and retry work in #167 cover part of the lifecycle. They leave broader migration, shutdown and recovery integration open. Keep #135 on hold.

These runs used local emulated UDP with 1 ± 1 ms delay unless explicitly marked. They demonstrate neither physical WAN behavior nor consistent play under CPU contention. No conclusion about three consecutive 300-rollover runs across all five applications follows from the Crimson campaigns.
