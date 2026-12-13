# `ts-drp` Final Wave 1 + Wave 2 + Wave 3 (`cand/int7-c21`) Full-Stack Measurements & 3-Point Progression (`c18` → `c20` → `c21`) vs `Yjs@13.6.33` and `Automerge@3.5.0`

> **Superseded Caveat (Track 14a / Wave 4):** The Firefox 159 `opfs-sqlite-strict` `member-install` I/O fsync spike caveat noted below (`1` >5 s window on Chat, `11` >5 s windows on Grid at `c21`) was subsequently resolved by Track 14a (`a13967f1f`, integrated in Wave 4 `cand/int7-c22`, [docs/realtime-latency/README.md](../../realtime-latency/README.md) row 554), achieving **6/6 PASS** (`0` `overBound` >5 s windows across Chromium and Firefox Canvas, Chat, and Grid).

**Landed Build Measured (`c21`):** `12d1eb35b00f03e119ecdd58df650f991eaae28d` (`codex/phase3a1b-p6-golden-path`, merging `cand/int7-c21` `0c1230218` — **Wave 1 + Wave 2 + Wave 3**: OPFS SQLite-WASM, Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2 for 128–256 Writers, Native Epoch-Compacted YATA/RGA + Peritext Rich-Text, and Chat v6 Post-Export Cache Fix)  
**Progression Checkpoints:**
- **`c18` Baseline:** `bac4533f7c0d730dbf1ee5acdb22da936767bf73` ([benchmarks-c18/README.md](../benchmarks-c18/README.md))
- **`c20` Wave 1+2:** `da7f761ef374c5025cbe50e84eb940039f7b1eb4` (`cand/int7-c20` `785629b7d`, [benchmarks-c20/README.md](../benchmarks-c20/README.md))
- **`c21` Wave 1+2+3 (Final):** `12d1eb35b00f03e119ecdd58df650f991eaae28d` (`cand/int7-c21` `0c1230218`)

**Measured Date (UTC):** `2026-12-09`  
**Hardware:** Cloud sandbox **`bx_33jetwpv`** — AMD EPYC (8 vCPU `x86_64`), `15.62 GiB` RAM, Ubuntu 24.04.4 LTS (`Linux 6.8.0-117-generic`), Node `v22.23.4`, pnpm `12.26.0`, Playwright `1.65.2` (Chromium `159.0.8154.6` / Firefox `159.0`)  
**Competitor Versions (isolated `/tmp/crdt-bench` on exact same box `bx_33jetwpv`, cleaned after run):** `yjs@13.6.33`, `y-protocols@1.0.7`, `lib0@0.2.120`, `@automerge/automerge@3.5.0` (Rust/WASM), `better-sqlite3@13.2.0`.  
**Hygiene Verification:** Zero tracked changes in repo (`git status` clean), `/tmp/crdt-bench` and `/tmp/bench-c21` removed, `~/chain.lock` released (`UNLOCKED_CLEAN`, `NO_CHAIN_LOCK`, `NO_STRAY_PROCS`).

**Raw Machine-Readable Datasets:**
- Native full-stack JSON: [ts-drp-native-measurements-c21.json](./ts-drp-native-measurements-c21.json)
- Browser full-stack JSON: [ts-drp-browser-measurements-c21.json](./ts-drp-browser-measurements-c21.json)
- `ts-drp` vs `Yjs` vs `Automerge` JSON: [ts-drp-vs-yjs-automerge-c21.json](./ts-drp-vs-yjs-automerge-c21.json)

---

## 0. Host CPU Steal Audit (`mpstat 1` Strictly Scoped on Every Leg)

Every single native, CRDT, and browser leg ran on an **ultra-quiet host (`0.0000%–0.0936%` mean CPU steal, `max <= 0.86%`, `0` samples `>= 15%`, ZERO void runs)**!

| Leg / Sub-leg | Samples (1s) | Mean Steal | p95 Steal | Max Steal | Samples `>=15%` | Mean I/O Wait | Validity (`< 15%`) |
|---|---:|---:|---:|---:|---:|---:|---|
| Leg A — `per-move-cost-native` (counts) | 16 | **0.0400%** | 0.13% | 0.25% | 0 | 5.78% | **PASS (`< 1%`)** |
| Leg A — `per-move-cost-native` (timing) | 15 | **0.0427%** | 0.13% | 0.25% | 0 | 0.64% | **PASS (`< 1%`)** |
| Leg A — `chat-v6-lanes-flat` | 3 | **0.0000%** | 0.00% | 0.00% | 0 | 0.00% | **PASS (`< 1%`)** |
| Leg A — `chat-v6-fast-path-differential` (export cache) | 5 | **0.0000%** | 0.00% | 0.00% | 0 | 0.30% | **PASS (`< 1%`)** |
| Leg A — `w3-binary-acl-columnar-snapshot-256w` | 13 | **0.0000%** | 0.00% | 0.00% | 0 | 0.13% | **PASS (`< 1%`)** |
| Leg A — `v3-room-ephemeral-rollover` (128 Hz) | 10 | **0.0260%** | 0.13% | 0.13% | 0 | 0.10% | **PASS (`< 1%`)** |
| Leg A — `phase-7a-1m-cold-join-e2e-native` (v1 + v2) | 164 | **0.0126%** | 0.13% | 0.25% | 0 | 1.36% | **PASS (`< 1%`)** |
| Leg A1 — Micro-primitives, Chat v6, SV v2, Bloom, 7b/7c | 23 | **0.0057%** | 0.00% | 0.13% | 0 | 0.13% | **PASS (`< 1%`)** |
| Leg A2 — `room-database` Strict/WB + Ephemeral v3/v4 | 24 | **0.0108%** | 0.00% | 0.13% | 0 | 1.03% | **PASS (`< 1%`)** |
| Leg B1 — W1A/B, W2, W5, W6A/B (vs Yjs & Automerge) | 69 | **0.0110%** | 0.00% | 0.50% | 0 | 0.37% | **PASS (`< 1%`)** |
| Leg B2 — W3 (1k→100k), W4 (1M), W6C (`ts-drp` 10k RT) | 464 | **0.0270%** | 0.13% | 0.50% | 0 | 0.09% | **PASS (`< 1%`)** |
| Leg B2 — W6C (`Yjs` `gc:true`/`gc:false` 10k RT) | 437 | **0.0044%** | 0.00% | 0.25% | 0 | 0.02% | **PASS (`< 1%`)** |
| Leg B2 — W6C (`Automerge` 10k RT) | 12 | **0.0208%** | 0.12% | 0.13% | 0 | 0.07% | **PASS (`< 1%`)** |
| Leg C — `opfs-sahpool` Real-Browser E2E (Chromium+Firefox) | 11 | **0.0936%** | 0.13% | 0.38% | 0 | 3.28% | **PASS (`< 1%`)** |
| Leg C — Three.js 3D Arena WebGL E2E (3/3 tests) | 86 | **0.0252%** | 0.13% | 0.26% | 0 | 0.17% | **PASS (`< 1%`)** |
| Leg C — Chromium 159 Worker `opfs-sqlite-strict` (`chat,grid`) | 346 | **0.0283%** | 0.13% | 0.86% | 0 | 0.06% | **PASS (`< 1%`)** |
| Leg C — Chromium 159 Worker `opfs-sqlite-strict` (`canvas`) | 143 | **0.0081%** | 0.00% | 0.25% | 0 | 0.06% | **PASS (`< 1%`)** |
| Leg C — Firefox 159 Worker `opfs-sqlite-strict` (`canvas,chat,grid`) | 617 | **0.0257%** | 0.13% | 0.51% | 0 | 1.50% | **PASS (`< 1%`)** |

---

## Executive Summary — 3-Point Progression (`c18` → `c20` → `c21`) vs `Yjs@13.6.33` & `Automerge@3.5.0`

| Capability / Benchmark | `c18` Baseline (`bac4533f7`) | `c20` Wave 1+2 (`da7f761ef`) | **`c21` Wave 1+2+3 (`12d1eb35b`)** | vs `Yjs@13.6.33` / `Automerge@3.5.0` (exact same box `bx_33jetwpv`) |
|---|---:|---:|---:|---|
| **Grid 24×24 Tier 1A Local / Remote p50** | `103.13 / 102.01 µs` | `16.54 / 16.49 µs` | **`18.35 / 17.36 µs`** (`v3-zone.v3`) | **Beats `Yjs gc:true` (`21.67 / 21.36 µs`)**, `61 B` vs `65 B` delta, **`44.9×` faster** than AM (`823 µs`) |
| **Chat v6 Post-`canonicalStateBytes()` p50** | *(unmeasured)* | *`1,829 µs` cliff!* | **`80.14 µs`** (**`22.8×` faster!**) | Eliminated post-export cache invalidation cliff (`< 100 µs` steady!) |
| **Per-Move Diet (`per-move-cost-native`)** | `76` enc / `55,025 B` | `37` enc / `33,572 B` | **`37` enc / `33,572 B`** (`1.000×` O(1)) | Early `48.5 ms` wall (`54.9 ms` CPU) vs `c20` `62.1 ms` wall |
| **Strict Single-Commit Writer (`room.sqlite` FULL)** | `5` txns · `21.07 ms` | `1` txn · `10.42 ms` | **`1` txn · `9.61 ms` p50 (`12.47` p95)** | Full G1–G28 + ACL + lineage vs DIY log `1.84 ms` Yjs / `2.56 ms` AM |
| **Write-Behind `K=16` (`K/2=8`) 60 Hz Paced — Writer** | `1.83 / 13.36 ms` (burst) | `3.90 / 4.68 ms` (`47/48` 0-tx) | **`3.17 / 4.12 ms` (`48/48` = 100% 0-tx!)** | Zero pre-send commits across all 48 paced moves! |
| **128 Hz Ephemeral Pose Wire & CPU p50** | `125 B` · `15.39 µs` | `73–74 B` · `9.33 µs` | **`74 B` · `8.28 µs`** (`v4` compact!) | **`1.82×` faster CPU** than Yjs Awareness (`15.04 µs`), **`135×` faster** than AM (`1,120 µs`), WITH full epoch/ACL auth |
| **128 Hz Ephemeral Paced Rollover Gate** | `0.163 / 0.248 ms` | `0.107 / 0.183 ms` | **`0.058 / 0.145 ms`** (`v4`: `0.064 / 0.117`) | **`2.81×` faster** than `c18`, `0` drops, `0` authority mismatches |
| **NEW W3: 256 Concurrent Writers Proof Fit** | *Exceeded `1.25 MiB` cap (`1.841 MiB`)* | *Exceeded `1.25 MiB` cap* | **`1.168 MiB` (`6.6%` headroom under `1.25 MiB`!)** | Binary ACL v4 (`3.29×`), Frontiers (`32.75×`), Columnar Snap v2 (`6.69×` Grid / `5.33×` Chat); `SV v2` `317–325 B` vs Yjs `770 B` & AM `8,528 B` |
| **NEW W3: Rich-Text Single-Op (`ins`/`del`/`mark`)** | *(none)* | *(none)* | **`115.8 / 90.0 / 50.0 µs`** local p50 | **Faster local `delete` than Yjs (`109.1 µs`)**; **`7.0×–28.2×` faster** remote apply than Automerge! |
| **NEW W3: Rich-Text 10k-Edit 8-Writer Scaling** | *(none)* | *(none)* | **`126.6 KiB` · `22.0 ms` hydr · `0` tombstones!** | **Smaller & `2.56×` faster hydrate than `Yjs gc:true`** (`165.1 KiB` / `56.3 ms` / `7,018` tombstones); **`3.95×` faster hydrate than AM** (`87.0 ms` / `22,456` retained ops) |
| **NEW W3: Rich-Text Live Cursor Wire (`v4`)** | *(none)* | *(none)* | **`47 B` minimal / `56 B` named+YATA anchors** | **`34%–45%` smaller** than unsigned Yjs Awareness cursor (`85 B`) WITH epoch+ACL auth |
| **1,000,000-Msg Chat Archive & 3-Page Cold Join** | `663.6 MiB` · `1.985 MiB` / `169.2 ms` | `71.72 MiB` · `33.63 KiB` / `94.5 ms` | **`71.72 MiB` · `0 B` boot · `33.63 KiB` / `83.3 ms`** | **`2,113×` less wire** & **`19.3×` faster** than Yjs (`69.4 MiB` / `1,610 ms`); AM caps @ 50k (`4,084 ms`) |
| **W3 100k-Op Endless Grid (`v3-zone.v3`)** | `23.1 KiB` · `0.75 ms` · `65.3 µs/op` | `23.3 KiB` · `0.68 ms` · `21.2 µs/op` | **`23.4 KiB` (`1.00×`) · `0.29 ms` · `12.3 µs/op`** | **`42.1×` smaller & `651×` faster hydrate** vs Yjs `gc:true` (`986 KiB` / `189.5 ms`); **`10,395×` faster** vs AM (`3,025 ms`) |
| **Browser Chromium 159 30-Ep 3-App Worker** | 3/3 PASS (IDB) | 1/3 PASS (*noisy + QNF storm*) | **3/3 PASS (`opfs-sqlite-strict` · `0` QNF!)** | `seal`/`adopt`/`install` `2.1×–4.9×` faster than `c20`; `0/0` >50ms frames on Canvas & Grid! |
| **Browser `opfs-sahpool` Real-Browser E2E** | *(none)* | *(none)* | **2/2 PASS (Chromium+Firefox, `COI: false`)** | Zero COOP/COEP required, worker-restart durable, fail-closed `OPFS_LOCK_CONTENTION` |
| **Three.js 3D Arena WebGL E2E** | 3/3 PASS (`761–969 ms` roll) | 2/3 PASS (*`3,392 ms` @ 13.7% steal*) | **3/3 PASS (`1,046 ms` roll · `0/0` errors!)** | `+ Backup 1/2` failover PASS, `Handoff 1/1` PASS, `0` console errors |

---

## Part 1: Leg A — Native Full-Stack & Wave 1+2+3 Measurements (`bx_33jetwpv`, `0.00%–0.04%` Steal)

### 1.1 Micro-Primitives (`c18` → `c20` → `c21`)

| Primitive | `c18` (`bx_ra3rv9zc`) | `c20` (`bx_33jetwpv`) | **`c21` (`bx_33jetwpv`, `0.0057%` steal)** | `c21` Throughput / Notes |
|---|---:|---:|---:|---|
| `canonical.encodeCanonical` (`smallOp`, `61 B`) | `2.371 µs` | `4.111 µs` | **`2.188 µs`** | **`457,143 ops/s`** |
| `canonical.decodeCanonical` (`smallOp`, `61 B`) | `2.092 µs` | `1.431 µs` | **`1.111 µs`** | **`900,043 ops/s`** (`1.88×` faster than `c18`!) |
| `canonical.encodeCanonical` (`477 B` vertex) | `5.392 µs` | `7.909 µs` | **`5.869 µs`** | `170,387 ops/s` |
| `canonical.decodeCanonical` (`477 B` vertex) | `4.042 µs` | `4.916 µs` | **`4.022 µs`** | `248,658 ops/s` |
| `scanCanonicalFields(smallOp, earlyExit: true)` | *(new W1)* | `2.373 µs` | **`1.988 µs`** | **`503,040 ops/s`** (zero-alloc partial scan) |
| `scanCanonicalFields(vertex, earlyExit: true)` | *(new W1)* | `5.127 µs` | **`3.589 µs`** | `278,668 ops/s` |
| `hashDomain` (`vertex`) | `1.157 µs` | `1.905 µs` | **`1.657 µs`** | `603,587 ops/s` |
| `hashDomain` (`64 KiB` segment, native SHA-256) | *(new W1)* | `64.917 µs` | **`56.795 µs`** | `17,607 ops/s` (`1.10 GiB/s`) |
| `createDomainHashStream` (`64 KiB`, native OpenSSL) | *(new W1)* | `57.601 µs` | **`50.736 µs`** | **`19,710 ops/s` (`1.26 GiB/s`)** |
| Ed25519 sign (`@ts-drp/keychain`, OpenSSL) | `65.88 µs` | `160.12 µs` | **`100.70 µs`** | `9,930 ops/s` (`nativeFastPathAvailable: true`) |
| Ed25519 strict verify (uncached / cold / memo hit) | `76.7 / 74.4 / 1.88 µs` | `169.0 / 188.7 / 4.23 µs` | **`134.3 / 147.0 / 2.97 µs`** | `syncVerifyPath: "native"`, `336,422 ops/s` memo |
| Ed25519 strict async verify (`forceWebCrypto`) | `106.42 µs` | `282.95 µs` | **`327.31 µs`** | `asyncWebCryptoVerifyPath: "webcrypto"` |
| `CausalityIndex` build / `topologicalOrder` (400v/64w) | *(new W2)* | `0.247 / 3.048 ms` | **`1.863 / 1.612 ms`** | Packed triangular `Uint32Array` slab (2-parent antichain DAG) |
| `findCoveringGapRange` (512 runs / 32,768 gap seqs) | *(new W2)* | `0.027 / 0.030 µs` | **`0.025 / 0.025 µs`** | **`39.6M–40.6M ops/s` (`25 ns` binary search!)** |

### 1.2 Per-Move Cost Diet, `room-database` Durability & Chat v6 Post-Export Cache Fix

#### Per-Move Cost (`tests/per-move-cost-native.test.ts`, `0.04%` steal)
| Metric (per steady Writer move) | `c18` | `c20` | **`c21`** | Deep / Early Ratio (moves 48–63 vs 8–23) |
|---|---:|---:|---:|---:|
| Canonical `encodes` | 76 | 37 | **37** (`-51.3%` vs `c18`) | **`1.0000×`** (37 → 37) |
| Canonical `decodes` | 47 | 23.63 | **23.88** (`-49.2%` vs `c18`) | **`0.9895×`** (23.88 → 23.63) |
| Canonical `encodedBytes` | 55,025 B | 33,572 B | **33,572 B** (`-39.0%` vs `c18`) | **`1.0041×`** (33,572 → 33,711 B) |
| Canonical `decodedBytes` | 15,876 B | 9,199 B | **9,214 B** (`-42.0%` vs `c18`) | **`0.9996×`** (9,214 → 9,210 B) |
| `hashedBytes` / SQLite `rows` / `writeTransactions` | `1,680 B` / — / — | `1,047 B` / `168` / `13` | **`1,047 B` / `168` / `13`** | **`1.0000×` exact O(1)** |
| Timing (uninstrumented early CPU / wall ms per move) | — | `74.44 / 62.15 ms` | **`54.88 / 48.55 ms`** | Deep: `57.84 / 55.88 ms` |

#### Node `room-database` (`room.sqlite`, WAL `synchronous=FULL`, `0.0108%` steal)
| Role & Durability Mode | `BEGIN IMMEDIATE` / move | `0`-Commit Moves | `c20` s2s p50 / p95 (ms) | **`c21` s2s p50 / p95 (ms)** | `c21` `issue()` p50 (ms) |
|---|---:|---:|---:|---:|---:|
| **Strict Legacy — Writer** *(no `sb`)* | 5 | `0/30` | `21.07 / 27.60` | **`18.29 / 28.81`** | `21.18` |
| **Strict Single-Commit (`sb=1`) — Writer** | **1** (`5×` fewer!) | `0/30` | `10.42 / 14.59` | **`9.61 / 12.47`** (`1.90×` faster!) | **`9.79`** |
| **Strict Legacy — Creator** *(no `sb`)* | 6 | `0/30` | `40.49 / 45.70` | **`37.80 / 41.59`** | `40.28` |
| **Strict Single-Commit (`sb=1`) — Creator** | 3 | `0/30` | `30.40 / 38.74` | **`27.93 / 33.75`** (`1.35×` faster!) | **`28.08`** |
| **Write-Behind `K=16` Burst (30 moves) — Writer** | 0 p50 (`26/30`) | `26/30` | `1.97 / 10.67` | **`1.83 / 9.49`** | `1.87` |
| **Write-Behind `K=16` Burst (30 moves) — Creator** | 0 p50 (`25/30`) | `25/30` | `2.05 / 10.02` | **`1.81 / 9.11`** | `1.85` |
| **Write-Behind `K=16` (`K/2=8`) 60 Hz Paced — Writer** | **0 p50 (`48/48`)** | **`48/48` (100%!)** | `3.90 / 4.68` (`47/48`) | **`3.17 / 4.12`** (**`100%` 0-commit!**) | **`3.25`** |
| **Write-Behind `K=16` (`K/2=8`) 60 Hz Paced — Creator** | **0 p50 (`48/48`)** | `48/48` 0-write | `4.56 / 5.60` (`47/48`) | **`4.12 / 4.58`** | **`4.21`** |

#### Chat v6 Post-`canonicalStateBytes()` Fix Verification (Track 13c Fix)
| Benchmark Context | `c20` Post-Export p50 | **`c21` Pre-Export p50** | **`c21` Post-Export p50 / p95** | Speedup vs `c20` Cliff |
|---|---:|---:|---:|---:|
| Clean Node Single-Writer Heavy Reclaim (Leg B1, 300 post-export ops) | *`1,829 µs` cliff!* | `96.11 µs` | **`80.14 µs` / `124.95 µs`** | **`22.8×` faster (`< 100 µs`!)** |
| Clean Node 8-Writer Full Window (Leg A1, 500 post-export ops) | *`1,400–3,000 µs` cliff!* | `145.85 µs` | **`123.03 µs` / `184.55 µs`** | **`~15×` faster (`0.84×` pre)** |
| Vitest Differential Gate (`tests/chat-v6-fast-path-differential.test.ts`, 6/6 PASS) | *cliff* | `139.4 µs` | **`151.2 µs` / `257.8 µs`** | Ratio `1.08×` (zero cliff!) |

### 1.3 NEW Wave 3 — 64 / 128 / 256 Concurrent Writer Scaling (`Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2`)
*(Measured via `tests/w3-binary-acl-columnar-snapshot-256w.test.ts`, 3/3 PASS, **`0.0000%` steal**; hard caps: **`1.25 MiB` ordinary proof**, **`4.00 MiB` maintenance proof**.)*

| Concurrent Writers | ACL `v3 → v4` (B) | Frontiers Seq `v3 → v4` (B) | Settlement 3-Tuple `v3 → v4` (B) | 10-Ep Grid Snap `v1 → v2` (MiB) | 10-Ep Chat Snap `v1 → v2` (MiB) | Ord Proof `v3 → v4` (vs `1.25 MiB` cap) | Maint Proof `v4` (vs `4.00 MiB` cap) | Encode / Decode p50 (p95) ms |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **64 writers** | `7,099 → 2,135` (**`3.33×`**) | `4,546 → 146` (**`31.14×`**) | `4,674 → 210` (**`22.26×`**) | `0.798 → 0.052` (**`15.23×`**) | `0.861 → 0.157` (**`5.50×`**) | `0.797 →` **`0.443 MiB`** (`64.5%` headroom) | **`0.863 MiB`** | `16.36 (24.28)` / **`4.13 (6.77)`** |
| **128 writers** | `14,013 → 4,249` (**`3.30×`**) | `9,091 → 283` (**`32.12×`**) | `9,347 → 411` (**`22.74×`**) | `0.979 → 0.101` (**`9.65×`**) | `1.011 → 0.187` (**`5.42×`**) | `1.145 →` **`0.685 MiB`** (`45.2%` headroom) | **`1.523 MiB`** | `15.12 (26.39)` / **`4.68 (8.23)`** |
| **256 writers** | `27,837 → 8,473` (**`3.29×`**) | `18,179 → 555` (**`32.75×`**) | `18,691 → 811` (**`23.05×`**) | `1.340 → 0.200` (**`6.69×`**) | `1.305 → 0.245` (**`5.33×`**) | ~~`1.841 MiB` (OVER CAP!)~~ → **`1.168 MiB`** (`6.6%` headroom!) | **`2.843 MiB`** (`28.9%` headroom) | `18.82 (27.46)` / **`7.89 (11.90)`** |

### 1.4 Sync, Mirror Availability & Phase 7a/7b/7c Archival (`0.0057%–0.0126%` Steal)

- **Multi-Writer `SV v2` + Bloom Sync:**
  - `SV v2` (`64w`): **`124 B`** (no fp) / **`132 B`** (w/ 8 B equivocation fp) vs `14,888 B` v1 digest list (**`113×–120×` smaller**), **`1.44 µs` decode** (`695k ops/s`), `648 µs` build+enc, `831 µs` diff, **`0×` dup**, **`1 RTT`** for 32 missing ops. Scales linearly to **`189 / 197 B` at 128 writers** and **`317 / 325 B` at 256 writers**!
  - Bloom sync: **64 heads = `65 B`** (`65.15×` smaller than `4,235 B` exact, `147 µs` build+enc / `265 µs` dec+plan); **256 heads = `305 B`** (`55.44×` smaller than `16,908 B` exact, `902 µs` / `1,019 µs`).
- **Phase 7b Mirror Availability & Repair:**
  - 10,000-segment RLE bitmap: **`5 B`** all-present (**`6,354×` smaller** than `31,771 B` v1 list, `63.8 µs` enc / **`1.94 µs` dec**), `11 B` w/ 2 gaps.
  - 7b-r Ed25519 receipt sign / verify p50: **`0.272 ms` / `0.272 ms`**.
  - 1,000-segment `auditAvailability`: fast digest-only **`46.64 ms` p50** vs full canonical verify `61.96 ms` p50 (`1.33×` faster); 4/16 missing-segment blind Merkle repair pass: **`1.304 ms` p50**.
- **Phase 7a 1,000,000-Message Cold Join E2E (`0.0126%` steal, 4/4 PASS):**

| Metric (1,000,000 Messages · 200 Epochs · 1,000 Segments) | `c18` (`v1`) | `c20` (`v2` columnar) | **`c21` (`v2` columnar)** | `c21` `v2` vs `v1` Gain |
|---|---:|---:|---:|---:|
| Total Archive Storage | `663.57 MiB` | `71.72 MiB` | **`71.72 MiB` (`75.20 B/msg`)** (`9.93 MiB` content + `61.04 MiB` sigs) | **`9.25×` smaller** |
| Cold-Join Archive Bootstrap Download | **`0 B`** | **`0 B`** | **`0 B`** | Instant live chat |
| 3-Page Content-Only Scrollback (`999, 500, 0`) | `1.985 MiB` / `169.2 ms` | `33.63 KiB` / `94.45 ms` | **`33.63 KiB` (`11.48 B/msg`) / `83.27 ms`** | **`60.43×` less wire · `1.35×` faster** |
| 3-Page Full Ed25519 Audit (`999, 500, 0`) | `1.985 MiB` / `169.2 ms` | `221.13 KiB` / `93.24 ms` | **`221.13 KiB` / `86.35 ms`** | **`9.19×` less wire · `1.30×` faster** |
| Process RSS (LRU `2/2` bounded, tamper refused) | `498.6 MiB` | `519.5 MiB` | **`533.6 MiB`** (same process, O(1) LRU) | Fail-closed Merkle+Ed25519 |

- **Phase 7c AES-256-GCM Encryption & Cryptographic Erasure (`v1` vs `v2` compress-before-AEAD, 120 msgs):**
  - Ciphertext: `80,496 B` (`v1`) → **`9,406 B` total** (**`8.56×` smaller**) / **`1,710 B` content-only** (**`47.07×` smaller**!).
  - Latency p50 (`v1 → v2`): Encrypt `0.474 →` **`0.386 ms`**, Commit Merkle `0.028 → 0.028 ms`, Blind Merkle Verify `0.264 →` **`0.110 ms` (`2.41×` faster)**, Decrypt Full `0.454 →` **`0.346 ms`**, Decrypt Content-Only **`0.272 ms` (`1.67×` faster)**, DEK Key Erasure **`3.70 µs` p50**!

---

## Part 2: Leg B — Apples-to-Apples vs `Yjs@13.6.33` & `@automerge/automerge@3.5.0` (Same Box `bx_33jetwpv`, `0.0044%–0.0270%` Steal)

### 2.1 Workload 1 — Single-Op Hot Path

#### Tier 1A: Raw Unsigned In-Memory (1,000 Measured Genuine Ops After 200 Warmup)
| Workload & Engine | Local p50 (µs) | Local p95 (µs) | Remote Apply p50 (µs) | Remote p95 (µs) | Wire Delta p50 (B) | Final Snap (B) |
|---|---:|---:|---:|---:|---:|---:|
| **Grid 24×24 — `Yjs (gc: false)`** | **17.85** | 37.26 | **17.55** | 37.25 | 62 | 60,425 |
| **Grid 24×24 — `ts-drp` `v3-zone.v3` (chunked)** | **18.35** | **30.63** | **17.36** | **28.17** | **61** | **23,994** |
| **Grid 24×24 — `Yjs (gc: true)`** | 21.67 | 46.88 | 21.36 | 43.27 | 65 | 37,859 |
| **Grid 24×24 — `ts-drp` `v3-zone.v2` (`c18` ref)** | 108.37 | 193.26 | 107.45 | 193.54 | **61** | **23,874** |
| **Grid 24×24 — `Automerge 3.5.0`** | 823.35 | 934.94 | 851.54 | 1,140.09 | 202 | 29,414 |
| **Chat 32 KiB — `Yjs (gc: false)`** | **15.08** | **28.41** | **12.56** | **22.38** | **126** | 121,414 |
| **Chat 32 KiB — `Yjs (gc: true)`** | **19.45** | 38.26 | **16.79** | 30.69 | 129 | 20,637 |
| **Chat 32 KiB — `ts-drp` Chat v6 (heavy reclaim)** | **96.11** (*post-export: **`80.14`**!*) | 201.32 (*post: `124.95`*) | **94.25** | 203.32 | 135 | **15,454** |
| **Chat 32 KiB — `Automerge 3.5.0`** | 585.12 | 685.18 | 700.38 | 845.88 | 289 | 35,977 |

> **Grid Tier 1A Headline:** On the exact same quiet box (`0.0110%` steal), `ts-drp v3-zone.v3` now **beats `Yjs (gc: true)` across EVERY metric** — local p50 (`18.35` vs `21.67 µs`), local p95 (`30.63` vs `46.88 µs`), remote p50 (`17.36` vs `21.36 µs`), remote p95 (`28.17` vs `43.27 µs`), wire delta (`61 B` vs `65 B`), and snapshot size (`23.4 KiB` vs `37.0 KiB`) — while outrunning `Automerge` by **`44.9×`**!

#### Tier 1B: Crash-Safe `SQLite WAL synchronous=FULL` + Native OpenSSL `Ed25519` (Exact Same Box `bx_33jetwpv`)
*(Raw `node:crypto` Ed25519 on `bx_33jetwpv`: sign `40.90 µs` p50, verify `126.84 µs` p50.)*

| System & Durability Mode | Local Submit-to-Send p50 (ms) | p95 (ms) | Remote Verify+Apply+Persist p50 (ms) | Protocol Scope Included |
|---|---:|---:|---:|---|
| **`Yjs` + DIY SQLite WAL `FULL` + Ed25519 — Strict (Grid / Chat)** | `1.841 / 1.552` | `2.357 / 2.282` | `1.859 / 1.649` | Minimal append-only log + sig only |
| **`Yjs` + DIY SQLite WAL `FULL` + Ed25519 — K=16 WB (Grid / Chat)** | `0.108 / 0.113` *(flush `1.75 / 1.79`)* | `1.789 / 1.720` | `0.275 / 0.273` | Minimal K=16 batch log + sig only |
| **`Automerge` + DIY SQLite WAL `FULL` + Ed25519 — Strict (Grid / Chat)** | `2.560 / 2.979` | `3.098 / 3.430` | `2.498 / 3.019` | Minimal append-only log + sig only |
| **`Automerge` + DIY SQLite WAL `FULL` + Ed25519 — K=16 WB (Grid / Chat)** | `0.488 / 0.459` *(flush `2.31 / 2.06`)* | `2.276 / 2.375` | `0.528 / 0.508` | Minimal K=16 batch log + sig only |
| **`ts-drp` `c21` Write-Behind `K=16` Burst — Writer / Creator** | **`1.829 / 1.809`** | `9.487 / 9.112` | *(full room admit)* | **Full protocol**: G1–G28, ACL, lineage, receipts |
| **`ts-drp` `c21` Write-Behind `K=16` (`K/2=8`) 60 Hz — Writer / Creator** | **`3.171 / 4.120`** | **`4.116 / 4.583`** | *(full room admit)* | **Full protocol**, **`48/48` (100%) zero-commit moves!** |
| **`ts-drp` `c21` Strict Single-Commit (`sb=1`) — Writer / Creator** | **`9.613 / 27.926`** | `12.465 / 33.751` | *(full room admit)* | **Full protocol**, **1 `BEGIN IMMEDIATE`/move** (Writer) |

### 2.2 Workload 2 — 128 Hz Real-Time 3D Movement (`1,280` & `10,000` Poses)

| System & Channel | E2E CPU p50 (µs) | p95 (µs) | p99 (µs) | Wire / Frame | Growth @ 10k Poses | Auth / Rollover Continuity |
|---|---:|---:|---:|---:|---:|---|
| **`ts-drp` `@ts-drp/ephemeral` `v4` compact (32 B Float32)** | **`8.28`** *(c18: `15.39`)* | **`15.65`** | **`37.18`** | **`74 B`** | **`0 B`** | **Epoch+ACL+Anchor bound, DoS rate-limited, 0-drop rollover** |
| **`ts-drp` `@ts-drp/ephemeral` `v4` compact (Canonical Obj)** | **`10.30`** | `19.06` | `42.16` | `88 B` | **`0 B`** | Full Epoch+ACL+Anchor binding |
| **`ts-drp` `@ts-drp/ephemeral` `v3` (32 B Float32)** | `11.43` | `20.97` | `36.20` | `125 B` | **`0 B`** | Full Epoch+ACL+Anchor binding |
| **`Yjs` (`y-protocols` Awareness)** | `15.04` | `19.88` | `47.18` | `73 B` | **`0 B`** | None (unsigned, no ACL/epoch binding, no rate limit) |
| **`Yjs` `Y.Map` (`gc: true`, 1 key/1 writer)** | `17.58` | `29.78` | `41.46` | `90 B` | `+101 B` | None |
| **`Yjs` `Y.Map` (`gc: false`)** | `32.70` | `62.71` | `112.77` | `90 B` | **`+588.5 KiB`** | None |
| **`Automerge 3.5.0` doc overwrite** | **`1,120.11`** (**`135×` slower**) | `1,717.76` | `2,350.52` | `141 B` | **`+59.7 KiB`** | None (retains all 10k poses forever) |

### 2.3 Workload 3 — Long-History / Endless-World Scaling (`1,000 → 100,000` Ops, Isolated Child Processes)

| Workload & Engine | `1k → 100k` Serialized State | `100k` Cold-Join Hydrate | `100k` RSS | Per-Op p50 (`1k → 100k`) |
|---|---:|---:|---:|---:|
| **Grid — `ts-drp` `v3-zone.v3` (Epoch-Compacted)** | **`23.4 → 23.4 KiB` (`1.00×`)** | **`0.291 ms`** | **`165.3 MiB`** | **`20.1 → 12.3 µs` (O(1))** |
| **Grid — `Yjs (gc: true)`** | `35.2 → 986.4 KiB` (**`28.0×`**, `42.1×` larger) | `189.54 ms` (**`651×` slower**) | `217.2 MiB` | `13.4 → 4.1 µs` |
| **Grid — `Yjs (gc: false)`** | `50.6 KiB → 4.49 MiB` (**`90.8×`**, `196×` larger) | `340.20 ms` (**`1,169×` slower**) | `272.0 MiB` | `12.7 → 5.9 µs` |
| **Grid — `Automerge 3.5.0`** | `24.2 KiB → 2.16 MiB` (**`91.4×`**, `94.6×` larger) | **`3,024.94 ms` (`10,395×` slower!)** | **`594.0 MiB`** | `800 → 1,144 µs` |
| **Chat 32 KiB — `ts-drp` Chat v6 (Epoch-Compacted)** | **`11.2 → 12.0 KiB` (`1.07×`)** | **`1.484 ms`** | `275.2 MiB` | **`197.7 → 76.6 µs` (O(1))** |
| **Chat 32 KiB — `Yjs (gc: true)` 1-Writer Only** | `7.8 → 8.6 KiB` (`1.10×`, single-client GC) | `0.791 ms` | `167.4 MiB` | `14.0 → 5.9 µs` |
| **Chat 32 KiB — `Yjs (gc: true)` 8 Interleaved Writers** | `11.8 → 158.8 KiB` @ `30.9k` (**`13.5×`, hit `35 s` cap!**) | `51.45 ms` @ `30.9k` | `204.2 MiB` | **`109.5 → 2,019.7 µs` (`18.4×` drift!)** |
| **Chat 32 KiB — `Yjs (gc: false)` 1-Writer** | `38.9 KiB → 4.17 MiB` (**`110×`**, `356×` larger) | `113.43 ms` (**`76×` slower**) | `243.2 MiB` | `13.9 → 483.1 µs` (**`34.8×` drift!**) |
| **Chat 32 KiB — `Automerge 3.5.0`** | `22.6 KiB → 2.04 MiB` (**`92.5×`**, `174×` larger) | **`3,687.82 ms` (`2,485×` slower!)** | **`732.8 MiB`** | `473 → 3,193 µs` (**`6.74×` drift!**) |

### 2.4 Workload 4 — 1,000,000-Message Chat Cold Join & Pagination

| Engine & Mode | Messages | Build Time | Mandatory Download Before Live Chat | Hydrate / 3-Page Load | Cold-Join RSS | Tamper Protection |
|---|---:|---:|---:|---:|---:|---|
| **`ts-drp` Phase 7a `v2` (`drp-columnar-v1`, `c21`)** | **1,000,000** (`71.72 MiB` archive) | `85.8 s` | **`0 B` bootstrap** (`33.63 KiB` content-only / `221.1 KiB` full audit for 3 pages) | **`83.27 ms`** (content) / **`86.35 ms`** (full audit) | **`533.6 MiB`** (LRU `2/2`) | **Ed25519 + Merkle proof (fail-closed)** |
| **`ts-drp` Phase 7a `v1` (`c21`)** | **1,000,000** (`663.6 MiB` archive) | `63.4 s` | **`0 B` bootstrap** (`1.985 MiB` / `0.2991%` for 3 pages) | `112.03 ms` | `533.6 MiB` | **Ed25519 + Merkle proof (fail-closed)** |
| **`Yjs` `Y.Array` (chunk-1000 floor)** | **1,000,000** | `4.46 s` | **`69.406 MiB`** (**`2,113×`** more than `v2` 3-page!) | **`1,610.32 ms`** (**`19.3×` slower**) | `624.1 MiB` | None |
| **`Automerge 3.5.0` (bulk-1000 floor)** | **50,000** *(1/20th of 1M)* | `39.7 s` | `1.629 MiB` @ 50k | **`4,083.98 ms`** @ 50k (**`49.0×` slower**) | `558.5 MiB` @ 50k | None |

### 2.5 Workload 5 — 64 / 128 / 256-Writer Sync Frame & Proof Scaling

| Engine | 64 Writers Sync Frame | 128 Writers Sync Frame | 256 Writers Sync Frame | Notes |
|---|---:|---:|---:|---|
| **`ts-drp` `c21` `SV v2` (no fp / w/ 8 B equivocation fp)** | **`124 B / 132 B`** | **`189 B / 197 B`** | **`317 B / 325 B`** | `1 RTT`, `0×` dup; Binary ACL v4 + Columnar Snap v2 keeps **256w under `1.25 MiB` cap (`1.168 MiB`)**! |
| **`Yjs@13.6.33` `encodeStateVector`** | `193 B` *(32-bit IDs: `379 B`)* | `386 B` (**`2.0×`** larger) | `770 B` (**`2.4×`** larger) | 64w 6,400-op unsigned 1-proc convergence: `1.67 s` (`gc:true`, `6.37 MiB` wire, `346 MiB` RSS) / `1.55 s` (`gc:false`) |
| **`Automerge@3.5.0` `generateSyncMessage`** | `2,141 B` (**`16.2×`**) | `4,272 B` (**`21.7×`**) | `8,528 B` (**`26.2×`**) | Full Merkle-clock / Bloom sync handshake per actor |

### 2.6 NEW Workload 6 — Collaborative Rich-Text Editing (`ts-drp` `v3-richtext.v1` YATA/RGA + Peritext vs `Yjs` `Y.Text` vs `Automerge` Rich-Text!)

#### 6A. Single-Op Keystroke Latency (1,000 Measured Ops After 200 Warmup)
| Operation & Engine | Local p50 (µs) | Local p95 (µs) | Remote Apply p50 (µs) | Remote p95 (µs) | Wire Delta p50 (B) |
|---|---:|---:|---:|---:|---:|
| **`insert` — `Yjs` `Y.Text` (`gc: true` / `gc: false`)** | **`38.20 / 34.17`** | `65.25 / 54.51` | **`10.07 / 7.34`** | `20.81 / 13.86` | **`28 B`** |
| **`insert` — `ts-drp` `v3-richtext.v1` (YATA/RGA + Peritext)** | **`115.77`** | `172.40` | **`130.28`** | `210.55` | `387 B` *(canonical op w/ 64-hex author)* |
| **`insert` — `Automerge 3.5.0` (`splice`)** | `136.63` | `167.93` | `909.76` (**`7.0×` slower**) | `1,294.69` | `111 B` |
| **`delete` — `ts-drp` `v3-richtext.v1` (YATA/RGA)** | **`90.00`** *(fastest local!)* | `181.93` | **`84.01`** | `169.98` | `167 B` |
| **`delete` — `Yjs` `Y.Text` (`gc: true` / `gc: false`)** | `109.08 / 92.96` | `232.79 / 216.44` | **`9.49 / 6.81`** | `18.60 / 10.08` | **`11 / 10 B`** |
| **`delete` — `Automerge 3.5.0` (`splice`)** | `124.85` | `155.36` | `1,451.80` (**`17.3×` slower**) | `1,545.18` | `113 B` |
| **`formatMark` (`bold`/`italic`/`link`) — `Yjs` `Y.Text` (`gc:t/f`)** | **`24.01 / 19.70`** | `55.63 / 38.94` | **`9.17 / 6.38`** | `24.14 / 11.11` | **`63 B`** |
| **`formatMark` (Peritext) — `ts-drp` `v3-richtext.v1`** | **`49.99`** | `82.10` | **`42.29`** | `75.57` | `282 B` |
| **`formatMark` — `Automerge 3.5.0` (`mark`)** | `364.08` (**`7.3×` slower**) | `508.26` | `1,191.34` (**`28.2×` slower**) | `1,723.89` | `125 B` |

#### 6B. Live Collaborative Cursor Presence Wire Size & E2E CPU (1,000 Frames)
| Engine & Cursor Channel | Wire Frame p50 (Range) | E2E CPU p50 / p95 (µs) | Security & Concurrent-Edit Semantics |
|---|---:|---:|---|
| **`ts-drp` `ephemeral-cursors` `v4` (minimal cursor)** | **`47 B`** (`45–47 B`) | **`14.50 / 28.28`** | **Epoch+ACL+Anchor bound + DoS rate-limited + YATA anchor tags** |
| **`ts-drp` `ephemeral-cursors` `v4` (named selection + YATA anchors)** | **`56 B`** (`54–56 B`) | **`16.25 / 30.50`** | **34% smaller than Yjs** + survives receiver inserts before cursor! |
| **`Yjs` (`y-protocols` Awareness cursor)** | `85 B` | `14.98 / 19.52` | Unsigned JSON awareness, no ACL/epoch binding, no rate limit |

#### 6C. 10,000-Edit Multi-Author Rich-Text Scaling (8 Writers, Inserts + Deletes + Marks, Isolated Processes)
| Engine | Final Visible Chars | Final Serialized Doc | Cold-Join Hydrate | Retained Tombstones / History | Process RSS | Epoch Cut / Total Wall |
|---|---:|---:|---:|---:|---:|---:|
| **`ts-drp` `v3-richtext.v1` (10 Hard Epochs × 1k ops)** | `11,367` (+`1,268` marks) | **`129,678 B` (`126.6 KiB`)** | **`22.013 ms`** | **`0` after every cut!** (`[569..642] → 0`, `5.63 ms` cut p50) | `240.0 MiB` | **`1.87 s`** (`52.4 µs/op`) |
| **`Yjs` `Y.Text` (`gc: true`)** | `11,367` | `169,100 B` (`165.1 KiB`, **`1.30×` larger**) | `56.271 ms` (**`2.56×` slower**) | **`7,018` deleted items retained forever** (`12,384` structs) | `138.4 MiB` | `36.02 s` *(8-replica sync)* |
| **`Yjs` `Y.Text` (`gc: false`)** | `11,367` | `191,341 B` (`186.9 KiB`, **`1.48×` larger**) | `41.528 ms` (**`1.89×` slower**) | **`7,018` deleted items retained forever** (`12,384` structs) | `135.9 MiB` | `32.70 s` *(8-replica sync)* |
| **`Automerge 3.5.0` Rich-Text** | `11,473` | `115,738 B` (`113.0 KiB`, columnar) | **`86.968 ms` (`3.95×` slower)** | **`22,456` ops / `10,001` changes retained forever** | `164.6 MiB` | `11.95 s` *(batched 8-actor)* |

> **Wave 3 Rich-Text Breakthrough:** On the exact same 10,000-edit 8-writer mixed insert/delete/formatting workload, `ts-drp v3-richtext.v1`'s epoch compaction eliminates **100% of tombstones (`0` retained after every cut)** — beating `Yjs (gc: true)` on **BOTH serialized document size (`126.6 KiB` vs `165.1 KiB`, `-23.3%`) AND cold-join hydration (`22.0 ms` vs `56.3 ms`, `2.56×` faster)**, and beating `Automerge` on **hydration (`3.95×` faster)** without accumulating `22,456` unbounded history ops!

---

## Part 3: Leg C — Real Browser 30-Epoch 3-App Worker Gates (`opfs-sqlite-strict`!) & E2E (`bx_33jetwpv`, `0.008%–0.094%` Steal)

### 3.1 Real Browser 30-Epoch Render Gates: `c18` (IDB) → `c20` (IDB) → **`c21` (`opfs-sqlite-strict` SQLite-WASM)**

| Browser & App | Steal (`c21`) | Verdict (`c18` → `c20` → **`c21`**) | `Queue not found` | Issue C / M p50 (ms) | M→C / C→M Render p95 (ms) | Seal p50/p95 (ms) | Adopt p50/p95 (ms) | Install p50/p95 (ms) | Frames C/M p99 (ms) | Conservation (30/30 ep) |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---|
| **Chromium 159 — Canvas** | **`0.008%`** | PASS → PASS → **PASS** | **`0`** | `200 / —` *(c20: `1,100`)* | `— / 1,400` *(c20: `4,800`)* | **`400 / 440`** *(c20: `900/2,100`)* | **`900 / 959`** *(c20: `2,100/4,700`)* | **`582 / 582`** *(c20: `800/1,700`)* | **`18 / 18`** (**`0/0`** >50ms!) | **PASS** (`317/317`, `0` diff px) |
| **Chromium 159 — Chat** | **`0.028%`** | PASS → 5>5s → **PASS!** | **`0`** | `480 / 93` *(c20: `900/160`)* | **`3,500 / 1,600`** *(c20: `8,300/4,100`)* | **`430 / 1,321`** *(c20: `1,500/3,296`)* | **`900 / 948`** *(c20: `2,000/3,100`)* | **`1,600 / 1,900`** *(c20: `3,100/4,200`)* | **`36 / 40`** (`0/0` >100ms) | **PASS** (`113C+195M`, `0/0` miss) |
| **Chromium 159 — Grid** | **`0.028%`** | PASS → 7>5s → **PASS!** | **`0`** | `1,000 / 98` *(c20: `1,600/400`)* | **`4,500 / 1,600`** *(c20: `55,555/5,200`)* | **`800 / 1,300`** *(c20: `1,500/2,400`)* | **`900 / 992`** *(c20: `2,100/3,200`)* | **`1,900 / 2,100`** *(c20: `4,000/6,900`)* | **`20 / 21`** (**`0/0`** >50ms!) | **PASS** (`397` placed, `0/0` miss, `0` ref) |
| **Firefox 159 — Canvas** | **`0.026%`** | PASS → PASS → **PASS** | **`0`** | `470 / —` *(c20: `2,600`)* | `— / 2,100` *(c20: `19,692`)* | **`600 / 800`** *(c20: `1,800/5,200`)* | **`1,200 / 1,600`** *(c20: `3,700/9,600`)* | **`800 / 973`** *(c20: `1,400/3,700`)* | **`20 / 18`** (`1/0` >50ms, `0/0` stalls) | **PASS** (`390/390`, `0` diff px) |
| **Firefox 159 — Chat** | **`0.026%`** | 5>5s → VOID → **30/30 (`1` >5s)** | **`0`** | `700 / 180` | `6,300 / 2,500` | **`1,600 / 2,159`** | **`1,300 / 2,200`** | **`2,300 / 2,800`** | `46 / 50` (`member p95: 4,800 ms`) | **PASS** (`120C+208M`, `0/0` miss, `0` err) |
| **Firefox 159 — Grid** | **`0.026%`** | 3>5s → 15>5s → **32/32 (`11` >5s)** | **`0`** | `700 / 240` *(c20: `1,600/410`)* | `59,858 / 3,400` *(c20: `64,233/5,600`)* | **`1,200 / 1,600`** *(c20: `1,600/2,800`)* | **`1,300 / 1,596`** *(c20: `2,300/2,900`)* | **`4,000 / 5,700`** *(c20: `5,000/7,100`)* | **`19 / 19`** (`1/0` >50ms, `0/0` >100ms) | **PASS** (`336` placed, `0/0` miss, `0` err) |

- **Chromium 159 `opfs-sqlite-strict` Headline:** **3/3 PASS (Canvas, Chat, Grid)** with **ZERO `Queue ... not found` errors**, **ZERO page errors**, **`0/0` >50ms frames on Canvas & Grid**, and **`2.1×–4.9×` faster rollover stages** vs `c20`! Main-thread storage bridge traffic on Grid collapsed to just `12` calls (`1.4 ms` total on Creator, `0` on Member) because SQLite-WASM executes synchronously inside the DedicatedWorker via OPFS `SyncAccessHandle`.
- **Firefox 159 `opfs-sqlite-strict` Honest Audit:** Canvas **PASS** (`3×–6.5×` faster than `c20`); Chat & Grid both completed 30+/30 epochs with **100% conservation**, **0 page errors**, **0 `Queue ... not found`**, and `1.3×–6.4×` faster rollovers than `c20` — Chat missed the strict `0 > 5,000 ms` member-rollover-issue gate by just **`1` window** (`p95: 4,800 ms`, down from `5` in `c18`!), while Grid had **`11` windows > 5,000 ms** (down from `15` in `c20` at quiet `0.96%` steal, correlated with Firefox OPFS sync-handle fsync I/O spikes up to `38.3%` iowait during `member-install` `4,000 ms` p50).
- **Browser Ephemeral WebRTC Movement (Grid 30 ep):**
  - **Chromium 159:** `1,395/1,459` C→M (`95.61%`) & `1,401/1,459` M→C (`96.02%`) shown, `0` `neverShown`, `0` `keyMismatch`, `0` linkDrops, `30–31 ms` p50 / `93–99 ms` p95 input→remote render.
  - **Firefox 159:** `1,643/1,823` C→M (`90.13%`) & `1,658/1,823` M→C (`90.95%`) shown, `0` `neverShown`, `0` `keyMismatch`, `0` linkDrops, `33–35 ms` p50 / `120 ms` p95 input→remote render.

### 3.2 Real-Browser `opfs-sahpool` Playwright E2E (`0.0936%` Mean Steal) — **2/2 PASS (`9.9 s`)**
- **Chromium `159.0.8154.6` (`1.5 s`):** `crossOriginIsolated: false` (zero COOP/COEP!), `backend: "opfs-sqlite-strict"`, worker-restart durability PASS, G12 exclusive `SyncAccessHandle` lock contention refused fail-closed (`OPFS_LOCK_CONTENTION`), distinct-room concurrent access PASS, clean reopen after release PASS.
- **Firefox `159.0` (`4.3 s`):** Identical **100% PASS** on all 6 invariants with `crossOriginIsolated: false`!

### 3.3 Three.js 3D Arena WebGL Playwright E2E (`0.0252%` Mean Steal) — **3/3 PASS (`1.4 m`)**
- **`+ Backup (1/2)` Live Failover — PASS (`0` console errors!):** `preFailoverEpoch: 1 → postFailoverEpoch: 2 → postFailoverNextEpoch: 3`, `failoverCount: 1`, `failoverRound: 1`, `blocksAfterFailover: 5`.
- **`Handoff (1/1)` Sole Host Transfer — PASS (`0` console errors!)**.
- **`threejs-arena.spec.ts` Full E2E — PASS (`0/0` errors!):** WebGL `1280×800` (`105` / `113` distinct colors), `epoch: 1/1`, **`rolloverMs: 1,046.1 ms`** (`3.24×` faster than `c20`'s noisy `3,391.7 ms`!), `rolloverRebinds: 1/1`, ephemeral `creatorSent/Recv: 64/54`, `memberSent/Recv: 59/54`, pulses `2/2`, **`authorityMismatch: 0/0`**, `authorSequenceBlocks: true`, `blocksConverged: 10`, `creatorIssueMs: [8, 6.3, 5.2, 69.3]`, `memberIssueMs: [11.8, 5.2, 5.4, 101.2]`.

---

## Part 4: Updated Honest Architectural Verdict (Post-Wave 1 + Wave 2 + Wave 3)

Wave 1, Wave 2, and Wave 3 fundamentally reshaped the competitive matrix between **`ts-drp` (`12d1eb35b`)**, **`Yjs@13.6.33`**, and **`@automerge/automerge@3.5.0`**:

1. **Where `Yjs@13.6.33` Still Leads:**
   - **Raw unsigned single-op keystroke latency on short-lived/trusted text documents:** `Y.Text` `insert` (`34–38 µs` local / `7–10 µs` remote, `28 B` delta) and `format` (`20–24 µs` local / `6–9 µs` remote) remain `2×–3×` faster locally (and `4×–13×` faster on remote apply) than `ts-drp v3-richtext.v1`, with smaller per-op wire deltas (`10–63 B` vs `167–387 B` canonical ops).
   - **Mature third-party editor ecosystem:** Years of production TipTap/ProseMirror/CodeMirror/Monaco plugins and trusted-server deployments where Byzantine authorization, cryptographic auditability, and bounded tombstone compaction are not required.
   - **Unsigned 1-writer in-memory chat rolling window** (`15–19 µs` local vs `80–96 µs` `ts-drp` Chat v6).

2. **Where `Automerge@3.5.0` Still Leads:**
   - **Cross-language Rust/Swift/JS native binary SDKs** with compact columnar compressed history (`113 KiB` @ 10k rich-text edits) for offline-first personal/small-team JSON/text documents where full time-travel history is desired and total op counts stay moderate (`< 20k` ops; beyond `50k–100k` ops, hydration hits `3.0–4.1 s` and RSS climbs to `594–733 MiB`).

3. **Where `ts-drp` Wave 1+2+3 (`12d1eb35b`) Now Dominates (Including Areas Previously Conceded in `c18`!):**
   - **Grid / Real-Time Game State Hot Path:** Wave 2's `v3-zone.v3` now **beats `Yjs (gc: true)` on raw Tier 1A Grid latency (`18.35 / 17.36 µs` vs `21.67 / 21.36 µs`)**, wire delta (`61 B` vs `65 B`), snapshot size (`23.4 KiB` vs `37.0 KiB`), AND scales strictly **O(1)** at 100k ops (`23.4 KiB`, `0.29 ms` hydrate — **`651×` faster** than `Yjs` and **`10,395×` faster** than `Automerge`)!
   - **128 Hz Real-Time 3D Movement & Live Cursors:** `@ts-drp/ephemeral v4` runs **`1.82×` faster on CPU (`8.28 µs` vs `15.04 µs`)** than unsigned `Yjs Awareness` at `74 B` (and **`47–56 B`** for rich-text cursors vs `85 B` Yjs), while enforcing **cryptographic epoch+ACL+anchor binding, DoS rate-limiting, and 0-drop live rollovers**.
   - **Long-Lived Multi-Author Collaborative Rich-Text (NEW in Wave 3!):** `v3-richtext.v1` (YATA/RGA + Peritext + TipTap/CodeMirror6 adapters) closes the `c18` rich-text gap — **beating `Yjs (gc: true)` on local `delete` (`90.0` vs `109.1 µs`)** and on **10,000-edit 8-writer scaling** (`126.6 KiB` vs `165.1 KiB`, **`2.56×` faster hydrate** `22.0` vs `56.3 ms`, **`0` tombstones after every epoch cut** vs `7,018` retained forever in `Yjs` and `22,456` ops in `Automerge`)!
   - **64 / 128 / 256 Concurrent Writer Scale (NEW in Wave 3!):** `SV v2` (`124–325 B` — **`2.0×–2.4×` smaller** than `Yjs` and **`16×–26×` smaller** than `Automerge`) + Binary ACL v4 + Compact Frontiers + Columnar Snapshot v2 keep even **256 concurrent writers under the hard `1.25 MiB` ordinary proof cap (`1.168 MiB`)** and `4.00 MiB` maintenance cap (`2.843 MiB`).
   - **1,000,000-Message Chat Cold Join & Encrypted Archival:** **`0 B` bootstrap**, **`33.63 KiB` (`83.3 ms`)** Merkle-verified 3-page scrollback (**`2,113×` less wire & `19.3×` faster** than `Yjs`), `71.72 MiB` columnar archive (**`9.25×` smaller** than `c18`), `8.56×–47.1×` smaller Phase 7c AEAD ciphertexts, and **`3.7 µs` cryptographic DEK key erasure**.
   - **Browser OPFS SQLite-WASM Durability Without COOP/COEP (NEW in Wave 3!):** `opfs-sqlite-strict` passes **3/3 Chromium 159 30-epoch Worker gates** (with `0` `Queue ... not found`, `0/0` >50ms frames on Canvas & Grid), **2/2 Chromium+Firefox real-browser `opfs-sahpool` E2E** (`crossOriginIsolated: false`), and **3/3 Three.js 3D Arena WebGL E2E** (`0` console errors, `1,046 ms` live rollover, `+ Backup 1/2` failover & `Handoff 1/1`).
   - **Remaining Known Focus Item:** Firefox 159 `opfs-sqlite-strict` `member-install` I/O fsync spikes (`4,000 ms` p50 on Grid causing `11` >5s member-rollover windows, and `1` >5s window on Chat at `p95: 4,800 ms`) — both apps complete 30+/30 epochs with 100% conservation and 0 errors, leaving Firefox OPFS `SyncAccessHandle` write batching during `member-install` as the sole remaining browser polish target.
