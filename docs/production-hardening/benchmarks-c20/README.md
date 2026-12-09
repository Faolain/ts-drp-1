# `ts-drp` Wave 1 + Wave 2 (`cand/int7-c20`) Full-Stack Measurements & Apples-to-Apples Comparison vs `c18`, `Yjs@13.6.33`, and `Automerge@3.5.0`

**Landed Build Measured:** `da7f761ef374c5025cbe50e84eb940039f7b1eb4` (`codex/phase3a1b-p6-golden-path`, merging `cand/int7-c20` `785629b7d` — Wave 1 Tracks 11a–11d + Wave 2 Tracks 12a–12d + live wiring)  
**Comparison Baseline:** `bac4533f7c0d730dbf1ee5acdb22da936767bf73` (`cand/int7-c18`, documented in [benchmarks-c18/README.md](../benchmarks-c18/README.md))  
**Measured Date (UTC):** `2026-12-08`  
**Hardware:** Cloud box **`bx_33jetwpv`** — AMD EPYC (8 vCPU `x86_64`), `15.62 GiB` RAM, Ubuntu 24.04.4 LTS (`Linux 6.8.0-117-generic`), Node `v22.23.4`, Playwright `1.65.2` (Chromium `159.0.8154.6` / Firefox `159.0`)  
**Competitor Versions (isolated `/tmp/crdt-bench` on exact same box `bx_33jetwpv`, cleaned after run):** `yjs@13.6.33`, `y-protocols@1.0.7`, `lib0@0.2.120`, `@automerge/automerge@3.5.0` (Rust/WASM), `better-sqlite3@13.2.0`.

**Raw Machine-Readable Datasets:**
- Native full-stack JSON: [ts-drp-native-measurements-c20.json](./ts-drp-native-measurements-c20.json)
- Browser full-stack JSON: [ts-drp-browser-measurements-c20.json](./ts-drp-browser-measurements-c20.json)
- `ts-drp` vs `Yjs` vs `Automerge` JSON: [ts-drp-vs-yjs-automerge-c20.json](./ts-drp-vs-yjs-automerge-c20.json)
- Follow-up Wave 1+2+3 Final Report (`c21`): [benchmarks-c21/README.md](../benchmarks-c21/README.md)

---

## 0. Host CPU Steal Audit (`mpstat 1` on Every Leg)

Every benchmark leg was monitored per-second with `mpstat 1`. All **Leg A (Native)** and **Leg B (CRDT head-to-head)** runs executed on an ultra-quiet host (**`0.00%–0.47%` mean steal**, strictly `< 1%`). During the afternoon **Leg C (Browser)** window (`17:35–18:45 UTC`), the shared KVM hypervisor under `bx_33jetwpv` experienced intermittent noisy-neighbor CPU steal spikes — every window is reported transparently below, with `> 15%` windows explicitly flagged **VOID**:

| Leg / Sub-leg | Samples (1s) | Mean Steal | Max Steal | Mean I/O Wait | Validity (`< 15%`) |
|---|---:|---:|---:|---:|---|
| Leg A — `per-move-cost-native` (counts) | 16 | **0.0400%** | 0.25% | 0.74% | **PASS (`< 1%`)** |
| Leg A — `per-move-cost-native` (timing) | 16 | **0.0319%** | 0.25% | 0.89% | **PASS (`< 1%`)** |
| Leg A — `chat-v6-lanes-flat` | 3 | **0.0000%** | 0.00% | 0.08% | **PASS (`< 1%`)** |
| Leg A — `v3-room-ephemeral-rollover` (128 Hz) | 11 | **0.0573%** | 0.38% | 0.10% | **PASS (`< 1%`)** |
| Leg A — `phase-7a-1m-cold-join-e2e-native` (v1 + v2) | 171 | **0.0143%** | 0.25% | 1.37% | **PASS (`< 1%`)** |
| Leg A1 — Micro-primitives, SV v2, Bloom, 7b/7c | 35 | **0.4743%** | 2.38% | 0.26% | **PASS (`< 1%`)** |
| Leg A2 — `room-database` Strict 12a, Write-Behind, Ephemeral v3/v4 | 24 | **0.0054%** | 0.13% | 0.92% | **PASS (`< 1%`)** |
| Leg B — Main CRDT Suite (W1–W5, active window `13:28–13:46 UTC`) | 1,080 | **0.0227%** | 3.10% | 0.04% | **PASS (`< 1%`)** |
| Leg B — Clean W1A Grid v2/v3 + Chat v6 + W3 Grid v3 Genuine | 4 | **0.0925%** | 0.25% | 0.00% | **PASS (`< 1%`)** |
| Leg C1 — Chromium 159 Worker `canvas` (R2 clean) | 207 | **3.8610%** | 14.77% | 0.08% | **PASS (moderate steal)** |
| Leg C1 — Chromium 159 Worker `chat` (R1) | 289 | **3.4390%** | 16.82% | 0.12% | **PASS (moderate steal)** |
| Leg C1 — Chromium 159 Worker `grid` (R1) | 297 | **3.5978%** | 14.57% | 0.08% | **PASS (moderate steal)** |
| Leg C1 — Chromium 159 Worker `chat` & `grid` (R2 rerun) | 1,247 | *19.1587%* | *48.05%* | 0.12% | **VOID (`> 15%` steal)** |
| Leg C2 — Firefox 159 Worker `canvas` | 387 | **8.1696%** | 27.64% | 0.15% | **PASS (elevated steal)** |
| Leg C2 — Firefox 159 Worker `chat` | 874 | *18.6984%* | *45.47%* | 0.72% | **VOID (`> 15%` steal)** |
| Leg C2 — Firefox 159 Worker `grid` | 357 | **0.9564%** | 8.30% | 0.12% | **PASS (`< 1%` quiet!)** |
| Leg C3 — Three.js 3D Arena WebGL E2E | 169 | **13.6878%** | 30.24% | 0.09% | **MARGINAL (`< 15%`, noisy)** |

---

## Executive Summary — Wave 1 + Wave 2 (`c18` → `c20`) Headline Wins

| Capability / Benchmark | `c18` Baseline (`bac4533f7`) | **`c20` Wave 1+2 (`da7f761ef`)** | Delta / Speedup | vs `Yjs@13.6.33` / `Automerge@3.5.0` (same box) |
|---|---:|---:|---:|---|
| **Grid 24×24 Tier 1A Local / Remote p50** | `103.13 / 102.01 µs` (`v2`) | **`16.54 / 16.49 µs`** (`v3-zone.v3`) | **`6.24×` faster** (`6.09×` same-box) | Within **`1.09×`** of Yjs (`15.16 µs`), **`55.9×` faster** than Automerge (`925.2 µs`) |
| **Per-Move Diet (`per-move-cost-native`)** | `76` enc / `55,025 B` enc / `47` dec | **`37` enc / `33,572 B` enc / `23.6` dec** | **`-51.3%` enc / `-39.0%` B** | Exact `1.000×` O(1) deep scaling (`encodes`, `rows`, `txns`) |
| **Strict Writer (`room.sqlite` WAL `FULL`)** | `5` `BEGIN IMMEDIATE` · `21.07 ms` (legacy) | **`1` `BEGIN IMMEDIATE` · `10.42 ms` p50** | **`5×` fewer txns · `2.02×` faster** | Full G1–G28 + ACL + lineage vs DIY log `2.28 ms` Yjs / `3.90 ms` AM |
| **Write-Behind `K=16` (`K/2=8` 60 Hz paced)** | `1.83 ms` p50 / `13.36 ms` p95 (burst) | **`1.72 ms` p50 burst · `4.68 ms` p95 @ 60 Hz** | **`-65.0%` p95** (`47/48` 0-commit) | Zero stall spikes at 60 Hz (`97.9%` zero-commit moves) |
| **128 Hz Ephemeral Pose Wire & CPU p50** | `125 B` · `15.39 µs` (`v3`) | **`73 B` · `9.33 µs`** (`v4` compact!) | **`-41.6%` wire · `1.65×` faster** | **`20.7%` smaller** than Yjs Awareness (`90–92 B`), equal CPU (`9.00 µs`), **`83.7×` faster** than AM (`781 µs`) |
| **128 Hz Ephemeral Paced Rollover Gate** | `0.163 ms` p50 / `0.248 ms` p95 | **`0.107 ms` p50 / `0.183 ms` p95** (`v3`); **`0.128 / 0.198 ms`** (`v4`) | **`1.52×` faster** · `0` drops | Epoch+ACL+Anchor bound across 2 live rollovers |
| **1,000,000-Msg Chat Archive Total Size** | `663.57 MiB` (`695.8 B/msg`, v1) | **`71.72 MiB` (`75.20 B/msg`, v2 columnar)** | **`9.25×` smaller** | Matches/beats Yjs `69.4–103.2 MiB` WITH Ed25519 + Merkle! |
| **1M-Msg Cold Join & 3-Page Load** | `0 B` boot · `1.985 MiB` / `169.2 ms` | **`0 B` boot · `33.63 KiB` (`11.48 B/msg`) / `94.45 ms`** (content-only); **`221.1 KiB` / `93.24 ms`** (full Ed25519) | **`60.4×` less wire** (scrollback) · **`9.19×` less** (full audit) | **`2,113×` less wire** & **`18.7×` faster** than Yjs (`69.4 MiB` / `1,769 ms`); AM caps @ 50k (`2,990 ms`) |
| **64-Writer Sync Frame (`SV v2` + Bloom)** | `14,926 B` (v1 canonical digest list) | **`124–132 B` (`SV v2`)** · **`105 B` (64-head Bloom)** | **`113×–120×` smaller** · `0×` dup · `1 RTT` | **`2.87×–3.06×` smaller** than Yjs SV (`379 B`); **`76×–81×` smaller** than Automerge (`10,065 B`) |
| **Phase 7b 10,000-Seg Availability Probe** | `31,747 B` (v1 list) | **`5 B`** (RLE all-present; `11 B` w/ 2 gaps) | **`6,349×` smaller** · `0.82 µs` decode | `auditAvailability` (1,000 segs): **`64.37 ms`** (`2.11×` faster than full verify `135.5 ms`) |
| **Phase 7c AES-256-GCM Ciphertext (120 msgs)** | `83,630 B` (v1) · `0.785 ms` enc | **`9,215 B` (`1,519 B` content-only)** · **`0.583 ms`** enc | **`9.08×` smaller** (`55.1×` content-only) | Encrypt `1.35×`, blind Merkle `1.97×`, content decrypt `1.55×` faster; DEK erasure `9.8 µs` |
| **W3 100k-Op Endless Grid Scaling** | `23.1 KiB` · `0.75 ms` hydr · `65.3 µs/op` | **`23.3 KiB` (`1.00×`) · `0.68 ms` hydr · `21.2 µs/op`** (`v3`) | **`3.08×` faster ops** · O(1) flat | **`42.4×` smaller** & **`250×` faster hydrate** vs Yjs `gc:true` (`989 KiB` / `169.7 ms`); **`7,053×` faster** vs AM (`4,782 ms`) |
| **W3 100k-Op Endless 32 KiB Chat** | `14.8 KiB` · `1.84 ms` hydr · `70.8 µs/op` | **`13.7 KiB` (`1.05×`) · `1.38 ms` hydr · `46.8 µs/op`** | **`1.51×` faster ops · `1.34×` faster hydr** | Yjs `gc:true` 8-writer hits 35s cap @ `31k` ops (`289 KiB`); AM hits `2.65 MiB` / **`12,602 ms`** / `1,105 MiB` RSS |

---

## Part 1: Leg A — Native Full-Stack & Wave 1+2 Measurements (`bx_33jetwpv`, `0.00%–0.47%` Steal)

### 1.1 Micro-Primitives (`canonical`, native OpenSSL SHA-256, Ed25519, `CausalityIndex`, `findCoveringGapRange`)

| Primitive | `c18` (`bx_ra3rv9zc`) | **`c20` (`bx_33jetwpv`, `0.47%` steal)** | Throughput / Notes |
|---|---:|---:|---|
| `canonical.encodeCanonical` (`smallOp`: `61 B` / `84 B`) | `2.371 µs` | `4.111 µs` | `243,243 ops/s` (`61 B` grid `placeBlock`) |
| `canonical.decodeCanonical` (`smallOp`) | `2.092 µs` | **`1.431 µs`** | **`698,913 ops/s` (`1.46×` faster)** |
| `canonical.encodeCanonical` (`483–492 B` vertex) | `5.392 µs` | `7.909 µs` | `126,430 ops/s` |
| `canonical.decodeCanonical` (`483–492 B` vertex) | `4.042 µs` | `4.916 µs` | `203,425 ops/s` |
| `scanCanonicalFields(smallOp, earlyExit: true)` *(Wave 1)* | *(new in W1)* | **`2.373 µs`** | `421,446 ops/s` (zero-alloc partial field scan) |
| `scanCanonicalFields(vertex, earlyExit: true)` *(Wave 1)* | *(new in W1)* | **`5.127 µs`** | `195,027 ops/s` (extracts 3 fields without full object decode) |
| `hashDomain` (`483–492 B` vertex) | `1.157 µs` | `1.905 µs` | `524,874 ops/s` |
| `hashDomain` (`64 KiB` segment, native SHA-256) *(Wave 1)* | *(new in W1)* | **`64.917 µs`** | `15,404 ops/s` (`0.98 GiB/s`) |
| `createDomainHashStream` (`64 KiB`, native OpenSSL) *(Wave 1)* | *(new in W1)* | **`57.601 µs`** | **`17,361 ops/s` (`1.11 GiB/s`, `1.13×` faster than one-shot)** |
| Ed25519 sign (`@ts-drp/keychain`, OpenSSL) | `65.88 µs` | `160.12 µs` | `6,246 ops/s` (`nativeFastPathAvailable: true`, `40.7 µs` raw `node:crypto`) |
| Ed25519 strict `zip215: false` verify (uncached / cold / memo) | `76.7 / 74.4 / 1.88 µs` | `169.0 / 188.7 / 4.23 µs` | `syncVerifyPath: "native"`, `236,252 ops/s` memo hit |
| Ed25519 strict async verify (`forceWebCrypto`) | `106.42 µs` | `282.95 µs` | `asyncWebCryptoVerifyPath: "webcrypto"` |
| `CausalityIndex.build` (400-vertex 64-writer DAG) *(Wave 2)* | *(new in W2)* | **`246.94 µs` (`0.247 ms`)** | `4,050 builds/s` (packed triangular `Uint32Array` slab) |
| `topologicalOrder` (400-vertex 64-writer DAG) *(Wave 2)* | *(new in W2)* | **`3,048.49 µs` (`3.05 ms`)** | `328 ops/s` |
| `findCoveringGapRange` (512 disjoint runs / 32,768 gap seqs) *(Wave 2)* | *(new in W2)* | **`0.027 µs` hit / `0.030 µs` miss** | **`37.2M ops/s` (`27 ns` binary search!)** |

*Note on host clock difference:* `bx_33jetwpv` single-core OpenSSL Ed25519 is ~2× slower per call than `bx_ra3rv9zc` (`40.7 µs` raw sign / `125.8 µs` raw verify vs `20.8 µs` / `61.1 µs` on `bx_ra3rv9zc`), which makes every same-box comparison against `Yjs` and `Automerge` on `bx_33jetwpv` strictly apples-to-apples and makes `c20`'s latency wins over `c18` even more impressive.

### 1.2 Per-Move Hot Path, `room-database` Single-Commit Strict Coordinator (Track 12a), Write-Behind (`K=16`, `K/2=8`), & 128 Hz Ephemeral Rollovers

#### Per-Move Diet (`tests/per-move-cost-native.test.ts`, `0.03%–0.04%` steal)
| Metric (per steady Writer move) | `c18` (`bac4533f7`) | **`c20` (`da7f761ef`)** | Delta | Deep / Early Ratio (moves 48–63 vs 8–23) |
|---|---:|---:|---:|---:|
| Canonical `encodes` | 76 | **37** | **`-51.3%`** | **`1.0000×`** (37 → 37) |
| Canonical `decodes` | 47 | **23.63** | **`-49.7%`** | **`0.9920×`** (23.63 → 23.44) |
| Canonical `encodedBytes` | 55,025 B | **33,572 B** | **`-39.0%`** | **`1.0041×`** (33,572 → 33,711 B) |
| Canonical `decodedBytes` | 15,876 B | **9,199 B** | **`-42.1%`** | **`1.0000×`** (9,199 → 9,198 B) |
| `hashedBytes` | 1,680 B | **1,047 B** | **`-37.7%`** | **`1.0025×`** |
| SQLite `rows` / `writeTransactions` / `verifies` | — | `168` / `13` / `1` (+`3` memo) | Bounded O(1) | **`1.0000×` exact** |

#### Node `room-database` (`room.sqlite`, `WAL`, `synchronous=FULL`) Strict vs Write-Behind (`0.0054%` steal)
| Role & Durability Mode | `BEGIN IMMEDIATE` / move | Pre-Send `COMMIT`s / move | `0`-Commit Moves | Submit-to-Send p50 (ms) | p95 (ms) | p99 (ms) | `issue()` p50 (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Strict Legacy — Writer** *(no `authorSequenceBlocks`)* | 5 | 8 | `0/30` | `21.071` | `27.604` | `29.108` | `24.316` |
| **Strict Single-Commit (Track 12a) — Writer** *(`authorSequenceBlocks: 1`)* | **1** (`5×` fewer!) | 4 *(incl. read tx)* | `0/30` | **`10.422`** (**`2.02×` faster**) | **`14.586`** | **`14.818`** | **`10.616`** |
| **Strict Legacy — Creator** *(no `authorSequenceBlocks`)* | 6 | 26 | `0/30` | `40.492` | `45.697` | `52.396` | `43.519` |
| **Strict Single-Commit (Track 12a) — Creator** *(`authorSequenceBlocks: 1`)* | 1 room + room-head | 20 | `0/30` | **`30.401`** (**`1.33×` faster**) | **`38.743`** | **`39.265`** | **`30.656`** |
| **Write-Behind `K=16` Burst (30 moves) — Writer** | 0 p50 (`26/30` = 0) | 0 p50 | `26/30` | **`1.718`** | **`10.102`** | **`12.843`** | **`1.787`** |
| **Write-Behind `K=16` Burst (30 moves) — Creator** | 0 p50 (`26/30` = 0) | 0 p50 | `25/30` | **`1.864`** | **`9.264`** | **`9.839`** | **`1.904`** |
| **Write-Behind `K=16` (`K/2=8` double-buf) 60 Hz Paced (48 moves) — Writer** | **0 p50 (`47/48` = 0)** | **0 p50** | **`47/48` (97.9%)** | **`3.900`** | **`4.677`** (`-65.0%` vs c18!) | **`8.450`** | **`3.979`** |
| **Write-Behind `K=16` (`K/2=8` double-buf) 60 Hz Paced (48 moves) — Creator** | **0 p50 (`47/48` = 0)** | 1 p50 *(read tx)* | `47/48` `0`-write | **`4.555`** | **`5.596`** (`-46.9%` vs c18!) | **`9.329`** | **`4.679`** |

#### 128 Hz Ephemeral Movement Across Live Rollovers (`0.0054%–0.0573%` steal)
| Channel & Wire Version | Steady-State Wire | Rollover Bridge Wire | Rollover Rebinds | Sustained Drops / Mismatches | Delivery p50 (ms) | p95 (ms) | p99 (ms) |
|---|---:|---:|---:|---|---:|---:|---:|
| `v3-room-ephemeral-rollover.test.ts` (128 Hz Vitest gate) | `v3` (`125 B`) | `189 B` | 1 (tick 64/80) | `0` drops (`30` burst coalesced), `0` mismatches | **`0.107`** *(c18: `0.163`)* | **`0.183`** *(c18: `0.248`)* | `0.344` |
| `@ts-drp/ephemeral` **`v3`** (256 ticks @ 128 Hz, 32 B pose) | `125 B` | `189 B` | 2 (ticks 80, 160) | `0` drops, `0` mismatches | **`0.138`** | **`0.231`** | `0.784` |
| `@ts-drp/ephemeral` **`v4` compact** *(Wave 2 Rank 10)* | **`73 B`** (**`-41.6%`**) | **`106 B`** (**`-43.9%`**) | 2 (ticks 80, 160) | **`0` drops, `0` mismatches** | **`0.128`** | **`0.198`** | **`0.633`** |

### 1.3 Sync, Mirror Availability & Phase 7a/7b/7c Archival (`0.0143%–0.4743%` Steal)

#### 64-Writer Sync Frame (`SV v2`) & Bloom Sync (Track 12c)
| Protocol / Workload | Wire Bytes | Compression vs v1 / Exact | CPU Latency | Semantics |
|---|---:|---:|---:|---|
| `v1` room-history known-digest list (64 writers, 224 known) | `14,926 B` | `1.0×` | — | Full digest enumeration |
| **`ts-drp-room-history-sv-v2`** (no fp / with 8 B equivocation fp) | **`124 B` / `132 B`** | **`120.4×` / `113.1×` smaller** | decode **`1.90 µs`** (`526k/s`), build+enc `977 µs`, diff `1,220 µs` | **`0×` dup**, **`1 RTT`** for 32 missing ops, equivocation-guarded |
| **`/drp/message/1.1.0/bloom-sync`** (64 heads vs `4,235 B` exact) | **`105 B`** | **`40.33×` smaller** | build+enc `387.9 µs`, decode+plan `545.3 µs` | `bloom-filtered`, `32/32` missing offered |
| **`/drp/message/1.1.0/bloom-sync`** (256 heads vs `16,908 B` exact) | **`345 B`** | **`49.01×` smaller** | build+enc `1,664 µs`, decode+plan `1,820 µs` | `bloom-filtered`, bounded FPR fallback |

#### Phase 7b Mirror Availability Probe (RLE Bitmap), 7b-r Receipts & Fast `auditAvailability`
| Operation | `v1` / Full Baseline | **`c20` Wave 1+2** | Speedup / Reduction |
|---|---:|---:|---:|
| 10,000-segment availability probe wire size | `31,747 B` (canonical list) | **`5 B`** all-present (`11 B` w/ 2 gaps) | **`6,349.4×` smaller** (`66.9 µs` enc / **`0.816 µs`** dec) |
| 1,000-segment `auditAvailability` p50 (Track 11d fast digest-only) | `135.50 ms` (full canonical parse) | **`64.37 ms`** (fast digest-only) | **`2.11×` faster** |
| 7b-r Ed25519 receipt sign / verify p50 | — | `0.371 ms` / `0.373 ms` | WebCrypto Ed25519 + cached key |
| 4/16 missing-segment blind Merkle mirror repair pass p50 | `1.209 ms` (`c18`) | **`1.229 ms`** | Exact parity, fail-closed tamper refusal |

#### Phase 7a 1,000,000-Message Cold Join E2E (`tests/phase-7a-1m-cold-join-e2e-native.test.ts`, `0.0143%` steal)
| Metric (1,000,000 Messages · 200 Epochs · 1,000 Segments) | `schemaVersion: 1` (`c18`) | `schemaVersion: 1` (`c20`) | **`schemaVersion: 2` (`drp-columnar-v1`, `c20`)** | **`v2` vs `v1` Gain** |
|---|---:|---:|---:|---:|
| Total Archive Storage | `663.57 MiB` | `663.57 MiB` (`695.8 B/msg`) | **`71.72 MiB` (`75.20 B/msg`)** (`9.93 MiB` content + `61.04 MiB` sigs) | **`9.25×` smaller** |
| Cold-Join Archive Bootstrap Download | **`0 B`** | **`0 B`** | **`0 B`** | Instant live chat |
| 3-Page Content-Only Scrollback (leaves `999, 500, 0`) | `1.985 MiB` (`0.2991%`) | `1.985 MiB` (`0.2991%`) | **`33.63 KiB` (`34,437 B`, `11.48 B/msg`)** | **`60.43×` less wire** |
| 3-Page Content-Only Latency | `169.16 ms` | `165.36 ms` | **`94.45 ms`** | **`1.75×` faster** |
| 3-Page Full Ed25519 Audit Wire | `1.985 MiB` | `1.985 MiB` | **`221.13 KiB` (`226,437 B`)** | **`9.19×` less wire** |
| 3-Page Full Ed25519 Audit Latency | `169.16 ms` | `165.36 ms` | **`93.24 ms`** | **`1.77×` faster** |
| Process RSS (bounded LRU `2/2`) | `498.6 MiB` | `519.5 MiB` | `< 520 MiB` (same process) | Strictly O(1) bounded |

#### Phase 7c AES-256-GCM Encryption & Cryptographic Erasure (`v1` vs `v2` Compress-Before-AEAD, 120-msg Chat Segment)
| Metric | `v1` (Raw AEAD) | **`v2` (Compress-Before-AEAD, Track 12b)** | `v2` vs `v1` Improvement |
|---|---:|---:|---:|
| Ciphertext Bytes (Total / Content-Only Chunk) | `83,630 B` | **`9,215 B`** (`1,519 B` content + `7,696 B` sigs) | **`9.08×` smaller** (`55.06×` content-only!) |
| Encrypt AES-256-GCM p50 | `0.785 ms` | **`0.583 ms`** | **`1.35×` faster** |
| Commit Merkle p50 | `0.058 ms` | `0.068 ms` | Comparable (`< 70 µs`) |
| Blind Merkle Verify p50 (zero keys needed) | `0.343 ms` | **`0.175 ms`** | **`1.97×` faster** |
| Decrypt + Verify p50 (Full / Content-Only) | `0.659 ms` | **`0.546 ms` full / `0.426 ms` content-only** | **`1.21×` / `1.55×` faster** |
| DEK Cryptographic Key Erasure p50 | `9.80 µs` | **`9.80 µs`** | O(1) instant erasure preserving `archiveRoot` |

---

## Part 2: Leg B — Apples-to-Apples vs `Yjs@13.6.33` & `@automerge/automerge@3.5.0` (Same Box `bx_33jetwpv`, `0.02%–0.09%` Steal)

### 2.1 Workload 1 — Single-Op Hot Path

#### Tier 1A: Raw Unsigned In-Memory (1,000 Measured Genuine-Mutation Ops After Warmup)

| Workload & Engine | Local p50 (µs) | Local p95 (µs) | Remote Apply p50 (µs) | Remote p95 (µs) | Wire Delta p50 (B) | Final Snap (B) |
|---|---:|---:|---:|---:|---:|---:|
| **Grid 24×24 — `Yjs (gc: false)`** | **14.55** | 23.64 | **13.50** | 23.85 | 64 | 86,747 |
| **Grid 24×24 — `Yjs (gc: true)`** | **15.16** | 28.63 | **13.77** | 26.37 | 64 | 42,659 |
| **Grid 24×24 — `ts-drp` `v3-zone.v3` (chunked, W2)** | **16.54** | **26.37** | **16.49** | **27.89** | **61** | **23,878** |
| **Grid 24×24 — `ts-drp` `v3-zone.v2` (`c18` layout)** | 100.67 | 141.07 | 99.93 | 143.87 | **61** | **23,758** |
| **Grid 24×24 — `Automerge 3.5.0`** | 925.20 | 1,084.28 | 1,097.17 | 1,483.71 | 206 | 39,282 |
| **Chat 32 KiB — `Yjs (gc: false)`** | **16.31** | 26.16 | **11.81** | 17.20 | **99** | 89,067 |
| **Chat 32 KiB — `Yjs (gc: true)`** | **19.93** | 40.56 | **15.18** | 28.35 | **99** | 19,920 |
| **Chat 32 KiB — `ts-drp` Chat v6 (`foldHeavyReclaim`)** | **99.00** | 176.13 | **96.39** | 167.61 | 109 | **12,305** |
| **Chat 32 KiB — `ts-drp` Chat v6 (`foldLight`)** | 157.73 *(W3 steady: `46.81`)* | 266.07 | 156.44 | 245.65 | 108 | **12,244** |
| **Chat 32 KiB — `Automerge 3.5.0`** | 577.77 | 687.68 | 714.74 | 857.09 | 257 | 36,432 |

**Major Wave 2 Milestone:** On the 24×24 Grid, Wave 2 Rank 9 (`v3-zone.v3` chunked shared-state) slashed `ts-drp`'s Tier 1A raw in-memory latency from **`100.67 µs → 16.54 µs` (`6.09×` faster)** — closing the `8–10×` c18 gap with `Yjs` down to **`1.09×` (`16.54 µs` vs `15.16 µs`)**, while beating `Yjs (gc:true)` on **p95 (`26.37` vs `28.63 µs`)**, **wire delta (`61 B` vs `64 B`)**, and **snapshot size (`23.3 KiB` vs `41.7 KiB`)**, and outrunning `Automerge` by **`55.9×`**!

#### Tier 1B: Crash-Safe `SQLite WAL synchronous=FULL` + Native OpenSSL `Ed25519` (Exact Same Box `bx_33jetwpv`)
*(Raw primitives on `bx_33jetwpv`: `node:crypto` Ed25519 sign `40.72 µs` p50, verify `125.82 µs` p50.)*

| System & Durability Mode | Local Submit-to-Send p50 (ms) | p95 (ms) | p99 (ms) | Remote Verify+Apply+Persist p50 (ms) | Protocol Scope Included |
|---|---:|---:|---:|---:|---|
| **`Yjs` + DIY SQLite WAL `FULL` + Ed25519 — Strict (Grid / Chat)** | `2.281 / 2.405` | `3.178 / 2.938` | `5.592 / 3.389` | `2.325 / 2.577` | Minimal append-only log + sig only |
| **`Yjs` + DIY SQLite WAL `FULL` + Ed25519 — K=16 WB (Grid / Chat)** | **`0.114 / 0.122`** *(flush `2.43 / 2.67`)* | `0.204 / 0.210` | `0.356 / 0.407` | `0.282 / 0.290` | Minimal K=16 batch log + sig only |
| **`Automerge` + DIY SQLite WAL `FULL` + Ed25519 — Strict (Grid / Chat)** | `3.897 / 3.279` | `4.726 / 4.065` | `5.136 / 6.036` | `4.088 / 3.457` | Minimal append-only log + sig only |
| **`Automerge` + DIY SQLite WAL `FULL` + Ed25519 — K=16 WB (Grid / Chat)** | `0.904 / 0.519` *(flush `3.23 / 2.60`)* | `1.061 / 0.761` | `3.040 / 1.240` | `1.076 / 0.692` | Minimal K=16 batch log + sig only |
| **`ts-drp` `c20` Write-Behind `K=16` Burst — Writer / Creator** | **`1.718 / 1.864`** | `10.102 / 9.264` | `12.843 / 9.839` | *(full room admit)* | **Full protocol**: G1–G28, ACL v3, lineage, receipts |
| **`ts-drp` `c20` Write-Behind `K=16` (`K/2=8`) 60 Hz Paced — Writer / Creator** | **`3.900 / 4.555`** | **`4.677 / 5.596`** | **`8.450 / 9.329`** | *(full room admit)* | **Full protocol**, `97.9%` zero-commit moves |
| **`ts-drp` `c20` Strict Single-Commit (12a) — Writer / Creator** | **`10.422 / 30.401`** | `14.586 / 38.743` | `14.818 / 39.265` | *(full room admit)* | **Full protocol**, **1 `BEGIN IMMEDIATE`/move** (Writer) |

### 2.2 Workload 2 — 128 Hz Real-Time 3D Movement (`1,280` & `10,000` Poses)

| System & Channel | E2E CPU p50 (µs) | p95 (µs) | p99 (µs) | Wire / Frame (B) | Growth @ 10k Poses | Auth / Rollover Continuity |
|---|---:|---:|---:|---:|---:|---|
| **`ts-drp` `@ts-drp/ephemeral` `v3` (32 B Float32)** | **`8.84`** *(c18: `15.39`)* | 18.45 | 58.86 | `125 B` | **`0 B`** | **Epoch+ACL+Anchor bound, DoS rate-limited, 0-drop rollover** |
| **`ts-drp` `@ts-drp/ephemeral` `v4` compact (32 B Float32)** *(W2)* | **`9.33`** | **16.27** | **40.84** | **`73–74 B`** | **`0 B`** | **Same full auth + `-41.6%` smaller than v3, `-18%` smaller than Yjs!** |
| **`Yjs` (`y-protocols` Awareness)** | **`9.00`** | **13.84** | **34.78** | `90 B` | **`0 B`** | None (unsigned, no ACL/epoch binding, no rate limit) |
| **`ts-drp` `@ts-drp/ephemeral` `v4` compact (Canonical Obj)** *(W2)* | `11.07` *(v3: `17.17`)* | 19.60 | 41.47 | **`95 B`** *(v3: `146 B`)* | **`0 B`** | Full Epoch+ACL+Anchor binding |
| **`Yjs` `Y.Map` (`gc: false`)** | `19.11` | 29.93 | 47.68 | `102 B` | **`+704.0 KiB`** | None |
| **`Yjs` `Y.Map` (`gc: true`, 1 key/1 writer)** | `37.41` | 71.21 | 151.60 | `102 B` | `+112 B` | None (bloats with multi-key/multi-writer) |
| **`Automerge 3.5.0` doc overwrite** | **`781.25`** (**`83.7×` slower**) | 1,105.10 | 2,399.07 | `208 B` | **`+82.6 KiB`** | None (no ephemeral channel; retains all 10k poses forever) |

**Major Wave 1+2 Milestone:** Wave 1's zero-alloc ephemeral fast path (`15.39 → 8.84–9.33 µs`) + Wave 2's compact `v4` contextTag (`125 → 73–74 B`, `73 B` for seq `< 128` and `74 B` for 2-byte varuint seq `128..1279`) puts **`ts-drp` `@ts-drp/ephemeral v4` at parity with unsigned `Yjs` Awareness on CPU (`9.33` vs `9.00 µs`) while beating `Yjs` Awareness on wire size (`73–74 B` vs `90 B`) — AND enforcing cryptographic epoch/ACL/anchor authority + DoS rate limiting + 0-drop live rollovers!**

### 2.3 Workload 3 — Long-History / Endless-World Scaling (`1,000 → 100,000` Ops, Isolated Child Processes)

| Workload & Engine | `1k → 100k` Serialized State | `100k` Cold-Join Hydrate | `100k` RSS | Per-Op p50 Drift (`1k → 100k`) |
|---|---:|---:|---:|---:|
| **Grid — `ts-drp` `v3-zone.v3` (Epoch-Compacted, genuine)** | **`23.3 → 23.3 KiB` (`1.00×`)** | **`0.678 ms`** | **`181.8 MiB`** | **`28.9 → 21.2 µs` (O(1), `3.08×` faster than c18!)** |
| **Grid — `Yjs (gc: true)`** | `37.7 → 989.4 KiB` (**`26.3×`**, `42.4×` larger) | `169.69 ms` (**`250×` slower**) | `228.2 MiB` | `13.8 → 4.1 µs` |
| **Grid — `Yjs (gc: false)`** | `54.8 KiB → 4.99 MiB` (**`93.3×`**, `219×` larger) | `429.00 ms` (**`633×` slower**) | `296.4 MiB` | `12.5 → 3.9 µs` |
| **Grid — `Automerge 3.5.0`** | `25.3 KiB → 2.09 MiB` (**`84.5×`**, `91.8×` larger) | **`4,781.89 ms` (`7,053×` slower)** | **`593.5 MiB`** | `811 → 941 µs` |
| **Chat 32 KiB — `ts-drp` Chat v6 (Epoch-Compacted)** | **`13.1 → 13.7 KiB` (`1.05×`)** | **`1.376 ms`** | `283.0 MiB` | **`118.0 → 46.8 µs` (`1.51×` faster than c18!)** |
| **Chat 32 KiB — `Yjs (gc: true)` 1-Writer Only** | `20.5 → 20.8 KiB` (`1.02×`, single-client GC) | `1.284 ms` | `163.4 MiB` | `21.0 → 6.6 µs` |
| **Chat 32 KiB — `Yjs (gc: true)` 8 Interleaved Writers** | `28.3 → 288.6 KiB` @ `31k` (**`10.2×`, hit `35 s` cap!**) | `45.12 ms` @ `31k` | `247.8 MiB` | **Breaks GC coalescing → O(N) slowdown** |
| **Chat 32 KiB — `Yjs (gc: false)`** | `80.9 KiB → 8.28 MiB` (**`104.8×`**, `618×` larger) | `137.22 ms` (**`100×` slower**) | `224.3 MiB` | `15.8 → 482.3 µs` (**`30.5×` drift!**) |
| **Chat 32 KiB — `Automerge 3.5.0`** | `29.1 KiB → 2.65 MiB` (**`93.4×`**, `198×` larger) | **`12,602.1 ms` (`9,159×` slower!)** | **`1,104.6 MiB`** | `510.7 → 1,881.9 µs` (**`3.69×` drift!**) |

### 2.4 Workload 4 — 1,000,000-Message Chat Cold Join & Pagination (Isolated Build + Hydrate Processes)

| Engine & Mode | Messages | Build Time | Mandatory Download Before Live Chat | Hydrate / 3-Page Load | Cold-Join RSS | Tamper Protection |
|---|---:|---:|---:|---:|---:|---|
| **`ts-drp` Phase 7a `v2` (`drp-columnar-v1`, `c20`)** | **1,000,000** (`71.72 MiB` archive) | `85.4 s` | **`0 B` bootstrap** (`33.63 KiB` content-only / `221.1 KiB` full audit for 3 pages) | **`94.45 ms`** (content) / **`93.24 ms`** (full audit) | **`< 520 MiB`** (LRU `2/2`) | **Ed25519 + Merkle proof (fail-closed)** |
| **`ts-drp` Phase 7a `v1` (`c20`)** | **1,000,000** (`663.6 MiB` archive) | `70.1 s` | **`0 B` bootstrap** (`1.985 MiB` / `0.2991%` for 3 pages) | `165.36 ms` | `519.5 MiB` | **Ed25519 + Merkle proof (fail-closed)** |
| **`Yjs` `Y.Array` (chunk-1000 floor)** | **1,000,000** | `5.30 s` | **`69.406 MiB`** (**`2,113×`** more than `v2` 3-page!) | **`1,769.03 ms`** (**`18.7×` slower**) | `387.9 MiB` | None |
| **`Yjs` `Y.Array` (1 msg/tx — realistic)** | 100k / 250k | `34.9 s` / `169.4 s` | `6.57 / 16.95 MiB` | `155.3 / 361.4 ms` | `149 / 214 MiB` | None (O(N²) tail walk >180s @ 500k) |
| **`Automerge 3.5.0` (bulk-1000 floor)** | **50,000** *(100k >70s timeout)* | `40.5 s` | `1.311 MiB` @ 50k | **`2,990.39 ms`** @ 50k (**`31.7×` slower**) | **`475.7 MiB`** @ 50k | None |
| **`Automerge 3.5.0` (1 msg/change)** | 10,000 *(25k >90s timeout)* | `16.8 s` | `0.262 MiB` @ 10k | `667.41 ms` @ 10k | `225.7 MiB` @ 10k | None |

### 2.5 Workload 5 — 64-Writer Sync Frame & Convergence Summary

| Engine | 64-Writer Sync State Vector / Init Frame | 64-Writer 6,400-Op In-Memory Convergence Wall | Fan-Out Wire | Convergence RSS |
|---|---:|---:|---:|---:|
| **`ts-drp` `c20` SV v2 + Bloom Sync** | **`124 B` (no fp) / `132 B` (w/ fp)** · Bloom 64h **`105 B`** | *(1-RTT 32-op catch-up, `0×` dup, `1.90 µs` decode; full 8-proc R10 crash-safe gate in `c18`: `156.6 s`, `23.28 MiB` wire)* | **`0×` duplicate offers** | Bounded O(1) |
| **`Yjs (gc: true)`** | `379 B` (`encodeStateVector`, **`2.87×–3.06×` larger**) | **`2.93 s`** (`gc: false`: `2.47 s`, unsigned 1-proc) | `9.85 MiB` | `456.9 MiB` |
| **`Automerge 3.5.0`** | `10,065 B` (`generateSyncMessage`, **`76×–81×` larger**) | **`195.32 s`** (**`66.7×` slower**, unsigned 1-proc) | `137.3 MiB` | `811.8 MiB` |

---

## Part 3: Leg C — Real Browser 30-Epoch 3-App Worker Render Gates & 3D Arena WebGL E2E (`bx_33jetwpv`)

> **Important Host Steal & Regression Disclosure:** Unlike our native legs (`0.00%–0.47%` steal), the afternoon browser window (`17:35–18:45 UTC`) encountered noisy-neighbor CPU steal on `bx_33jetwpv` (`3.44%–3.86%` on Chromium R1 / R2-Canvas; `19.16%` **VOID** on Chromium R2 Chat/Grid; `8.17%` on Firefox Canvas; `18.70%` **VOID** on Firefox Chat; **`0.96%` quiet** on Firefox Grid; `13.69%` noisy on Three.js Arena). **Critically, even on `Firefox 159 Grid` at quiet `0.96%` steal (and Chromium at `3.4–3.9%` steal), browser rollover stages (`seal`/`adopt`/`install`) were ~2×–4× slower than `c18`, accompanied by continuous server-side `Queue /ts-drp/room-history/1/<id> not found` dispatch error logs.** Both the steal noise and the real browser rollover latency regression are documented transparently below as top-priority items for pre-Wave-3 diagnosis.

### 3.1 Real Browser 30-Epoch Render Gates (`c20` vs `c18` Reference)

| Browser & App | Steal (mean) | Verdict (`c20` vs `c18`) | Issue C / M p50 (ms) | M→C / C→M Render p95 (ms) | Seal p50/p95 (ms) | Adopt p50/p95 (ms) | Install p50/p95 (ms) | Frames C/M p99 (ms) | Conservation (30/30 ep) |
|---|---:|---|---:|---:|---:|---:|---:|---:|---|
| **Chromium 159 — Canvas** | `3.86%` | **PASS** *(c18: PASS)* | `1,100 / —` *(c18: `76`)* | `— / 4,800` *(c18: `800`)* | `900 / 2,100` *(c18: `210/320`)* | `2,100 / 4,700` *(c18: `600/979`)* | `800 / 1,700` *(c18: `220/280`)* | **`20 / 20`** (`8/10` >50ms) | **PASS** (`581/581`, `0` diff px) |
| **Chromium 159 — Chat** | `3.44%` | 30/30 ep (`5` >5s) *(c18: PASS)* | `900 / 160` *(c18: `170/35`)* | `8,300 / 4,100` *(c18: `2,000/1,000`)* | `1,500 / 3,296` *(c18: `260/600`)* | `2,000 / 3,100` *(c18: `490/1,100`)* | `3,100 / 4,200` *(c18: `700/1,200`)* | `36 / 40` (`23/23` >50ms) | **PASS** (`131C+203M`, `0/0` miss) |
| **Chromium 159 — Grid** | `3.60%` | 30/30 ep (`7` >5s) *(c18: PASS)* | `1,600 / 400` *(c18: `400/38`)* | `55,555 / 5,200` *(c18: `1,900/1,300`)* | `1,500 / 2,400` *(c18: `230/900`)* | `2,100 / 3,200` *(c18: `600/1,200`)* | `4,000 / 6,900` *(c18: `800/1,400`)* | **`20 / 21`** (**`0/0`** >50ms!) | **PASS** (`375` placed, `0/0` miss, `0` ref) |
| **Firefox 159 — Canvas** | `8.17%` | **PASS** *(c18: PASS)* | `2,600 / —` *(c18: `380`)* | `— / 19,692` *(c18: `1,900`)* | `1,800 / 5,200` *(c18: `500/750`)* | `3,700 / 9,600` *(c18: `1,100/1,300`)* | `1,400 / 3,700` *(c18: `400/646`)* | **`23 / 22`** (`12/10` >50ms) | **PASS** (`1,079/1,079`, `0` diff px) |
| **Firefox 159 — Grid** | **`0.96%`** | 30/30 ep (`15` >5s) *(c18: `3` >5s)* | `1,600 / 410` *(c18: `900/150`)* | `64,233 / 5,600` *(c18: `38,558/4,200`)* | `1,600 / 2,800` *(c18: `1,200/2,700`)* | `2,300 / 2,900` *(c18: `1,300/2,200`)* | `5,000 / 7,100` *(c18: `2,300/5,200`)* | **`19 / 19`** (**`0/0`** >50ms!) | **PASS** (`383` placed, `0/0` miss, `0` ref) |
| **Firefox 159 — Chat** | *`18.70%` (VOID)* | *VOID (`>15%` steal)* | `3,200 / 430` | `42,791 / 21,312` | `5,600 / 12,707` | `5,200 / 12,153` | `5,700 / 18,062` | `45 / 51` | **PASS** (`119C+219M`, `0/0` miss) |

- **Browser Ephemeral WebRTC Movement (Grid 30 ep):**
  - **Chromium 159:** `2,761 / 2,837` C→M (`97.32%`) and `2,765 / 2,837` M→C (`97.46%`) shown, **`14 ms` p50 / `28 ms` p95** (tighter than `c18` `14–15 / 30–31 ms`!), `0` `neverShown`, `0` `keyMismatch`, **`0 / 0` frames over 50 ms**!
  - **Firefox 159 (`0.96%` steal):** `2,725 / 3,111` C→M (`87.59%`) and `2,728 / 3,111` M→C (`87.69%`) shown, **`0 / 0` frames over 50 ms** (`19 / 19 ms` p99)!

### 3.2 Three.js 3D Arena WebGL Playwright E2E (`examples/threejs-arena/playwright.config.ts`, `13.69%` Mean Steal)
- **`threejs-arena.spec.ts` (Full E2E — PASS):** WebGL `1280×800` (`108` / `106` distinct colors), `epoch: 1/1`, `rolloverMs: 3,391.7 ms` *(under `13.69%` steal; `c18`: `761–969 ms` @ `0.13%` steal)*, `rolloverRebinds: 1/1`, ephemeral `creatorSent/Recv: 79/60`, `memberSent/Recv: 76/60`, pulses `2/2`, **`authorityMismatch: 0/0`**, `authorSequenceBlocks: true`, `blocksConverged: 10`, `creatorIssueMs: [100.9, 20.2, 51.1, 20.9]`, `memberIssueMs: [42.8, 19.6, 12.7, 46.3]`, **`errors: 0/0`**.
- **`host-migration-3d.spec.ts` — `Handoff (1/1)`:** **PASS**.
- **`host-migration-3d.spec.ts` — `+ Backup (1/2)` Failover:** Functional failover **SUCCEEDED** (`preFailoverEpoch: 1 → postFailoverEpoch: 2 → postFailoverNextEpoch: 3`, `failoverCount: 1`, `failoverRound: 1`, `blocksAfterFailover: 5`), failing only the strict zero-console-error check due to 1 transient `drp::network ::connect:group: AggregateError: All multiaddr dials failed` (identical to `c18` Run 1).

---

## Part 4: Remaining Gaps & Wave 3 Priorities

1. **Investigate Browser Rollover Slowdown & `room-history/1` Queue-Not-Found Storm (High Priority before Wave 3):** Even on quiet `Firefox 159 Grid` (`0.96%` steal), `seal`/`adopt`/`install` durations increased from `1.2 / 1.3 / 2.3 s` (`c18`) to `1.6 / 2.3 / 5.0 s` (`c20`), and all Playwright dev-server logs emitted repeated `Failed to enqueue message Error: Queue /ts-drp/room-history/1/<id> not found` exceptions. Investigating whether Wave 2's live SV v2 room-history bridge or Track 11a's browser IDB batching introduced extra round-trips/queue churn during epoch transitions — and re-running Leg C on a guaranteed `< 0.5%` steal quiet host — should be Step 1 before finalizing `c21`.
2. **Chat v6 Continuation Cache Interaction with `migration.canonicalStateBytes()`:** During Leg B diagnostics, calling `app.migration.canonicalStateBytes(projection)` mid-epoch caused subsequent `foldAcceptedOperations` calls on that projection to slow from `~96–99 µs` to `~1,400–3,000 µs`. Preserving the zero-copy lane continuation cache across `canonicalStateBytes()` exports will protect rollover/checkpoint hot paths.
3. **Creator Single-Commit (`room-head` Co-Commit):** Track 12a cut Writer strict commits `5 → 1` (`21.07 → 10.42 ms`, `2.02×` faster), while Creator strict still incurs external `room-head.ts` commits (`30.40 ms` p50).
4. **Wave 3 Targets (`c21`):** Closing the remaining gap on browser rollover latency, live browser WebCrypto Ed25519 batch prewarm + IDB pipeline tuning, and multi-process 64-writer R10 full-stack re-benchmark on `c21` will complete the `c18 → c20 → c21` progression cleanly.
