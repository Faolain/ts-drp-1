# Pre-merge verification · December 28, 2026 UTC

[Tracking issue #140](https://github.com/Faolain/ts-drp-1/issues/140) · [Previous 300-edit report](../follow-up/) · [Reviewed composition](compose.sh) · [Test evidence](evidence.tar.gz) · [SHA-256 digests](SHA256SUMS)

## Which builds ran

The [composition script](compose.sh) lists all 12 exact PR commits in merge order on main `ab4bfdc2a`. Running it from a full checkout reproduced tree `bc40d05623189e9c987a1487d5450a1e1853c618`. Boat installed that tree with the frozen lockfile, built the packages and passed **119 tests across 14 files** using the selection in `combined/combo-run.sh`. The shell file records the original sandbox commands. Use the composition script to construct the source tree instead of the local patch in those commands.

This is a targeted integration check. GitHub CI and coverage remain separate gates. Counts below overlap. The graphical measurements and individual regressions use the builds identified below.

## What the players saw

**Crimson [#148](https://github.com/Faolain/ts-drp-1/pull/148)** used the earlier [follow-up stack](../follow-up/SOURCES.md) plus the short-session timing fix `c0c702071`, resulting in tree `631d3bc576859e39d24b8b350e7e76f852989885`. The native graphical run used two seats and Chromium contexts on one Linux Boat, with 1 ms simulated one-way delay and 1 ms jitter. Both replicas agreed at 2,050 checkpoints and on the final frame hash. Each seat received 128 keyboard/button transitions. Both saw all four edits by 26.175 s during a 32.8 s match.

| Slower seat at each percentile | p95 | p99 | Maximum |
| --- | ---: | ---: | ---: |
| Remote input event to native frame presentation | 38.86 ms | 41.76 ms | 42.92 ms |
| Scheduled tick to browser readiness | 27.2 ms | 39.4 ms | 70.6 ms |

A negative control delayed the fourth installation by 7.2 s. Both replicas finished with all four edits but the second confirmation arrived at **33.234 s**, so the check failed. An injected refusal at tick 170 preserved the originating error and the browser input prefixes. The negative controls preceded final percentile and GC handling tweaks. See `crimson/README.md` for run details. After extraction run `python3 crimson/verify.py crimson` to recalculate the latency, checkpoint and fault assertions from the logs.

These are short controlled runs. They do not repeat the 25-match campaign on the new stack or measure physical WAN or display latency. The original tick 1,988 stop remains unexplained. Sustained contention and three consecutive five-app endurance runs with crashes and full disks remain open.

**Chat [#125](https://github.com/Faolain/ts-drp-1/pull/125) and [#147](https://github.com/Faolain/ts-drp-1/pull/147)** passed 77 tests and six Chromium scenarios together at `a54cf7b66`. The tests cover scrollback, rollover, message identity, held sends, a normal exchange, clipboard failure and refusal. A pending Send now stays visible while a member becomes a writer. The page distinguishes earlier verification from verification against the current checkpoint.

**Arena and reconnect [#146](https://github.com/Faolain/ts-drp-1/pull/146)** passed 53 tests. A six-epoch Chromium run with one reload and four crashes ended with 22 synchronized blocks. The router keeps its last usable stream until a newer stream is writable. [#149](https://github.com/Faolain/ts-drp-1/pull/149) passed 70 tests and reserves its short negotiation timeout for retryable attempts. A single-attempt carrier can take 600 ms without being cut off.

## What happens under storage pressure

* [#145](https://github.com/Faolain/ts-drp-1/pull/145) passed 33 checks with two child-worker skips. A verified inbound update that arrives before or during a quota halt can be replayed from the bounded pending queue after recovery, even with the sender offline. This does not promise an unlimited or crash-durable inbound queue.
* [#151](https://github.com/Faolain/ts-drp-1/pull/151) extracts only the journal error handling from [#135](https://github.com/Faolain/ts-drp-1/pull/135). All 34 checks passed using SQLite and fake IndexedDB with injected failures. A quota error survives rollback and cancellation of a pending request. A real full disk was not exercised here.
* [#139](https://github.com/Faolain/ts-drp-1/pull/139) at `14cf79926` keeps a displaced move recoverable through cold reopen when all three source records are occupied. The extended test kept all hand-back space full. Epoch 9 stopped before replacing epoch 8. Releasing four records and retrying recovered all four owed moves in order, once. See `custody/` for the exploratory failure and retry. Further progress under permanent refusal is not guaranteed.

The archive includes intentionally failing controls and intermediate diagnostics alongside the passing logs. It contains no game assets. The larger recovery branch #135 is excluded.

The test-only follow-up [4e05799a0](https://github.com/Faolain/ts-drp-1/commit/4e05799a05c591134a8e2388a35a285cdc964160) on #139 passed 14 focused checks on Boat. It verifies retry with the same offer after space is released, cold reopen and subsequent installs through epoch 14. The capacity refusal is an error and requires an explicit retry. The combined 119-test run preceded this test extension.
