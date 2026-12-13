# Track 14a follow-up · Lower OPFS flush count with exclusive WAL

**Result.** Keep all application commit boundaries. Let SQLite append each transaction to its durable log, then batch database-page writes at checkpoints. In an ABBA comparison, this cut browser flush calls 73% and bytes written 27% across 90 strict commits. **Treat this as a candidate for the six browser gates.** Chromium p95 increased, and Firefox timings varied substantially.

## Real-worker evidence

Source revision `745a1660feee67d058c7d0ea88617ff117976497`, Node 22.23.4, macOS arm64, @sqlite.org/sqlite-wasm 3.54.1-build1. Each leg runs 30 successive generations on one object with a 4 KiB payload, using the real AHE staged generation, head swap and journal epoch anchor store methods in a DedicatedWorker. Fixture derived from `tests/w3-browser-opfs-sqlite-wasm.test.ts:974–1032`. Instrumentation counts calls at FileSystemSyncAccessHandle, including automatic checkpoints inside commits. These are browser calls and bytes, not physical device counters. Times sum the three method calls per epoch excluding setup, fixture creation, verification and close. This is a storage-path benchmark, not an end-to-end member install.

| Mode, FULL throughout | COMMITs | flushes (stage / swap / anchor) | writes | write bytes | truncates |
|---|---:|---:|---:|---:|---:|
| PERSIST | 90 | 360 (120 / 120 / 120) | 1,629 | 6,101,088 | 0 |
| WAL 240 frames | 90 | 96 (33 / 31 / 32) | 1,095 | 4,467,528 | 4 |
| WAL 96 frames | 90 | 102 (35 / 34 / 33) | 1,112 | 4,590,472 | 4 |

Counts repeated exactly across browsers and legs. Two legs per mode per browser, A=PERSIST, B=WAL. Each cell below gives sum of epoch times / individual epoch p95 in ms.

| Browser, checkpoint | A1 | B1 | B2 | A2 |
|---|---:|---:|---:|---:|
| Firefox 157, 240 | 1160 / 156 | 1327 / 159 | 748 / 86 | 1730 / 159 |
| Chromium 156, 240 | 542 / 26 | 364 / 27 | 347 / 31 | 489 / 21 |
| Firefox 157, 96 | 1672 / 137 | 923 / 61 | 1506 / 182 | 7267 / 569 |
| Chromium 156, 96 | 440 / 21 | 338 / 26 | 363 / 23 | 470 / 22 |

The 240-frame means improve by 1.39× and 1.45× respectively. Host contention and large run variance preclude a reliable Firefox latency claim. Shortening checkpoints did not eliminate Chromium's tail regression. Instrument checkpoint duration and compare deferred idle-time checkpoints with an automatic fallback before a default switch. Recheck sustained large snapshots, retirement, quota exhaustion, crash during checkpoint, downgrade from a hot WAL, worker contention, and the actual 3-app × 2-browser worker gates on isolated hosts.

## Durability and scope

* `packages/storage-browser/src/opfs-sqlite/engine.ts:380–429` in the prototype sets EXCLUSIVE before first access, requests WAL, retains cache, 1 MiB journal_size_limit, FULL and readback. Room ownership stays exclusive. No changes to `room-database.ts:565,646,676`, `ahe-store.ts:1455–1610,2068` or `live-journal-store.ts:736,1697` under that source directory. No earlier acknowledgements. SQLite FULL syncs the WAL per commit, allowing later checkpoints to fold repeated page updates. A 240-frame checkpoint target at 4 KiB fits nominally under 1 MiB, but neither threshold nor retained journal limit is a hard peak-space bound. Preserve the WAL sidecar until SQLite checkpoints it. A file-only copy or export could lose committed state.
* All 16 legs rejected a deliberately wrong promotion after staging a blob. Then an open transaction deleted journal and AHE rows with a five-page cache. The parent terminated the worker without rollback or close. Each leg reopened in three fresh workers using the original mode, alternate mode and original mode. **48/48 reopens** passed integrity_check, foreign_key_check, active generation and journal counts. SHA-256 over sorted AHE and journal records with each BLOB hashed matched across all 64 observations (`a098df6ae1b5ff5e9b0b595b04b65df94b24cc3e684909c3f06f6ee1ce764bc0`). This tests worker termination and clean mode changes, not a physical power cut or interruption at every write boundary.
* The model `packages/storage-browser/formal/browser-opfs-sqlite-strict.qnt:8–22,313,390` still describes PERSIST and rollback. Add WAL recovery/checkpoint transitions and mutation tests before promotion. The injected Node test at `tests/w3-browser-opfs-sqlite-wasm.test.ts:999` checks its mock PERSIST mode and cannot establish real-browser WAL behavior.

## Reproduce

Run from the built workspace root on the unmodified revision. The probe bundles source in memory, switches only initialization PRAGMAs, checks effective mode, EXCLUSIVE and FULL, and serves localhost only. Arguments specify frames, epochs and payload bytes. Set FF_BIN, CH_BIN and FF_DRIVER (Playwright module path for Firefox) for other browser installations. This Mac used cached Playwright 1.64.0-alpha-1790635538000 for Firefox because 1.65.2 added a download option unsupported by the cached browser. Chromium used workspace 1.65.2. Results are in `results.jsonl` (240) and `results-96.jsonl` (96). The standalone candidate patch additionally fails closed on a journal-mode mismatch. It was checked for applicability only.

```sh
D="$PWD/docs/production-hardening/benchmarks-wave4/storage"
node "$D/probe.mjs" 240 30 4096
node "$D/probe.mjs" 96 30 4096
git apply --check "$D/wal.patch"
```

[SQLite OPFS WAL support](https://sqlite.org/wasm/doc/trunk/persistence.md#wal) documents exclusive locking since 3.47. [SQLite WAL §§2–3,8](https://sqlite.org/wal.html) describes checkpoints and no-shared-memory operation. [SQLite synchronous](https://www.sqlite.org/pragma.html#pragma_synchronous) documents FULL durability. [Jeong et al., USENIX ATC ’13](https://www.usenix.org/conference/atc13/technical-sessions/presentation/jeong) motivate measuring journaling and filesystem interactions separately. Their smartphone results are not OPFS benchmarks.
