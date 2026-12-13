# `ts-drp` Final Full-Stack Measurements & Apples-to-Apples Comparison vs `Yjs` and `Automerge`

**Landed Build:** `bac4533f7c0d730dbf1ee5acdb22da936767bf73` (`codex/phase3a1b-p6-golden-path` / `cand/int7-c18`, integrating all `c11`–`c18` slices)  
**Hardware:** AMD EPYC (8 vCPU `x86_64`), 15.62 GiB RAM, Ubuntu 24.04.4 LTS (`Linux 6.8.0-117-generic`), Node `v22.23.4`, Playwright `1.65.2` (Chromium `159.0.8154.6` / Firefox `159.0`)  
**Host CPU Steal (all runs non-void, `< 15%` threshold):** `0.04%–0.50%` mean steal across every native, browser, and CRDT benchmark leg.  
**Competitor Versions (isolated `/tmp/crdt-bench` on exact same box `bx_ra3rv9zc`):** `yjs@13.6.33`, `y-protocols@1.0.7`, `lib0@0.2.120`, `@automerge/automerge@3.5.0` (Rust/WASM).

**Raw Machine-Readable Datasets:**
- Native full-stack JSON: [ts-drp-native-measurements-c18.json](./ts-drp-native-measurements-c18.json)
- Browser full-stack JSON: [ts-drp-browser-measurements-c18.json](./ts-drp-browser-measurements-c18.json)
- `ts-drp` vs `Yjs` vs `Automerge` JSON: [ts-drp-vs-yjs-automerge-c18.json](./ts-drp-vs-yjs-automerge-c18.json)
- Full CRDT comparison writeup: [ts-drp-vs-yjs-automerge-report.md](./ts-drp-vs-yjs-automerge-report.md)

---

## Part 1: Complete `ts-drp` Full-Stack Measurements (`bac4533f7`)

### 1.1 Micro-Crypto, Browser WebCrypto Ed25519 & Canonical Codec

| Primitive | Environment | Latency | Throughput / Speedup |
|---|---|---:|---:|
| Ed25519 sign (`@ts-drp/keychain`) | Node `v22.23.4` (OpenSSL) | `65.88 µs/op` | `15,179 ops/s` |
| Ed25519 strict verify (cold / memo hit) | Node `v22.23.4` (OpenSSL) | `74.44 µs` / `1.88 µs` | `13,434` / `531,729 ops/s` |
| Canonical encode / decode (`84 B` op) | Node `v22.23.4` | `2.37 µs` / `2.09 µs` | `421,793` / `477,951 ops/s` |
| `hashDomain` (`492 B` vertex) | Node `v22.23.4` | `1.16 µs/op` | `864,253 ops/s` |
| WebCrypto Ed25519 seq verify / batch sign | Chromium `159` | **`0.0455 ms`** / **`0.0195 ms`** | **`6.10×`** / **`4.64×`** vs Noble (`51.3k ops/s`) |
| WebCrypto Ed25519 batch verify (64) / batch sign | Firefox `159` | **`0.0313 ms`** / **`0.0200 ms`** | **`30.45×`** / **`11.25×`** vs Noble (`32k–50k ops/s`) |

### 1.2 Per-Move Hot Path, Durability, Lull & Movement (Native)

| Step / Workload | Measured Result (`bx_ra3rv9zc`, `0.34%` steal) |
|---|---|
| **Normal write-behind move (`authorSequenceBlocks: 1`) — Creator** | **`1.65 ms` p50** / `10.53 ms` p95 / `11.42 ms` p99 (**`16.0×` faster** than strict `26.39 ms` p50; `0` pre-send SQLite commits on `28/30` moves) |
| **Normal write-behind move (`authorSequenceBlocks: 1`) — Writer** | **`1.83 ms` p50** / `13.36 ms` p95 / `13.71 ms` p99 (**`4.45×` faster** than strict `8.17 ms` p50; `0` pre-send SQLite commits on `28/30` moves) |
| **Deep-epoch move scaling (moves 8–23 vs 48–63)** | `encodedBytes`: `55,025 → 55,180 B` (**`1.0028×`**); `decodes/encodes/SQLite rows`: **`1.0000×` exact O(1)** |
| **Chat v6 chunked lanes (full 32 KiB window, 256 msgs)** | `foldLight`: **`0.138 ms` p50**; `foldHeavyReclaim`: **`0.125 ms` p50**; `reserveReclaim`: **`0.014 ms` p50**; keyed reads `47 → 47` O(1) |
| **Writer off-path post-retirement first move** | ep4 **`14.95 ms`**, ep5 **`13.69 ms`**, ep6 **`16.83 ms`** (steady median `9.58 ms`, `0` speculative aborts) |
| **128 Hz ephemeral movement across live rollovers** | **`0.163 ms` p50** / `0.248 ms` p95 / `0.280 ms` p99 (`0` sustained drops, `0` authority mismatches, `2` rollover rebinds) |
| **Large-arena full-mesh ephemeral (`maxLinks: 16`)** | 16 simultaneous peers, bidirectional frames, **0 starvation**, 17th refused fail-closed, ceiling `64` enforced |

### 1.3 Rollover Lifecycle, 64-Writer Scale, Phase 7 Archival & Phase 5 BFT (Native)

| Step / Workload | Measured Result (`bx_ra3rv9zc`) |
|---|---|
| **64-Writer 8-Proc Sharded R10 (`room-database` vs `legacy`, 10 ep)** | Wall `156.6 s` (`15.66 s/ep`, `-22.2%`); **Creator lull `450.9 ms` (`4.10×` faster)** vs `1,847.8 ms`; **Writer lull `258.1 ms` (`5.70×` faster)** vs `1,471.5 ms`; `seal` `247.3 ms` p50; `adopt` `688.3 ms` p50; `installWave` (63 writers) `6,647 ms` (`-46.8%`); Creator peak RSS **`409.1 MiB` (`-36.4%`)**; Creator `ownedMiB` slope **`-76.7%`** (`446 KB/ep`); `0` mismatches, `0` orphans |
| **30-epoch 3-app native conservation (`REOPEN_AT=15`)** | Member rollover worst p95: **Grid `640.3 ms`**, **Canvas `318.3 ms`**, **Chat `407.6 ms`** (Creator worst p95 `744 / 732 / 826 ms`, `0` losses) |
| **Phase 7a 1,000,000-message cold join** | `663.6 MiB` archive (`200` epochs, `1,000` segments) → **`0 bytes` bootstrap**; 3-page Merkle-verified paging = **`1.985 MiB` (`0.2991%`)** in **`169.16 ms`**; RSS `498.6 MiB`; tamper refused fail-closed |
| **Phase 7b/7b-r availability & mirror repair** | Ed25519 receipt sign/verify **`0.155 / 0.200 ms` p50**; 4/16 missing-segment blind Merkle repair **`1.209 ms` p50** |
| **Phase 7c AES-256-GCM encryption & erasure (64 KiB segment)** | Encrypt **`0.745 ms`**, commit+Merkle **`0.026 ms`**, blind Merkle verify **`0.127 ms`**, decrypt **`0.231 ms`**, DEK key erasure **`3.3 µs`** |
| **Phase 5 Multi-Signer/BFT & Mid-Room Promotion** | `3-of-4` normal rollover **`669.8 ms`**; `f=1` crash failover + catch-up **`2,800.4 ms`**; late-joiner promotion + Creator drop **`2,191.5 ms`**; solo `1-of-1 → 3-of-4` BFT upgrade **`1,863.0 ms`**; `2-of-3` failover **`1,858.1 ms`**; `1-of-1` handoff **`544.6 ms`**; `1-of-2` backup takeover **`1,556.7 ms`** |

### 1.4 Real Browser 30-Epoch Render Gates & 3D Arena (`bx_ebmqetvd`, `0.04%–0.30%` steal)

| Browser & App | Verdict | Issue C / M p50 (ms) | M→C / C→M Render p95 (ms) | Seal p50/p95 (ms) | Adopt p50/p95 (ms) | Install p50/p95 (ms) | Frames C/M p99 (ms) | Conservation |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **Chromium 159 Worker — Grid** | **PASS** | `400 / 38` | **`1,900 / 1,300`** | `230 / 900` | `600 / 1,200` | `800 / 1,400` | **`19 / 19`** (`0` >50ms) | `370` placed, `0/0` missing, `0` refused |
| **Chromium 159 Worker — Canvas** | **PASS** | `76 / —` | **`— / 800`** | `210 / 320` | `600 / 979` | `220 / 280` | **`18 / 18`** (`0` >50ms) | `250/250`, `0` diff pixels |
| **Chromium 159 Worker — Chat** | **PASS** | `170 / 35` | **`2,000 / 1,000`** | `260 / 600` | `490 / 1,100` | `700 / 1,200` | **`24 / 24`** (`0` >50ms) | `124C + 175M`, `0/0` missing |
| **Firefox 159 Worker — Canvas** | **PASS** | `380 / —` | **`— / 1,900`** | `500 / 750` | `1,100 / 1,300` | `400 / 646` | **`18 / 18`** (`0` >50ms) | `371/371`, `0` diff pixels, `chBridged=0` |
| **Firefox 159 Worker — Grid** | 30/30 ep (`3` >5s) | `900 / 150` | `38,558 / 4,200` | `1,200 / 2,700` | `1,300 / 2,200` | `2,300 / 5,200` | **`19 / 18`** | `414` placed, `0/0` missing, `chBridged=0` |
| **Firefox 159 Worker — Chat** | 30/30 ep (`5` >5s) | `700 / 58` | `6,000 / 5,000` | `800 / 3,100` | `1,100 / 1,600` | `1,200 / 1,700` | **`23 / 26`** | `94C + 205M`, `0/0` missing, `chBridged=0` |

- **Browser Ephemeral Movement (Grid 30 ep):** Chromium `97.59%` shown, **`14–15 ms` p50 / `30–31 ms` p95** input→remote render; Firefox `85%` shown, **`14 ms` p50**.
- **Three.js 3D Arena + Live Host-Migration (Chromium WebGL):** Ephemeral 3D remote age **`3 ms` median (`5–8 ms` p95)**; durable 3D block write-behind **`2.5–11.8 ms`**; live rollover **`761–969 ms`** (`rolloverRebinds: 1/1`); live `+ Backup (1/2)` setup **`442.8 ms`** → abrupt Creator tab close → automatic Member pacemaker failover **`3,434.9 ms`** → post-failover block placement **`2.5–6.7 ms`**; live `Handoff (1/1)` transfer **`387.0 ms`** → post-close Epoch 2 seal **`98.3 ms`**.

---

## Part 2: Apples-to-Apples Benchmark vs `Yjs (13.6.33)` & `Automerge (3.5.0)`

All three systems ran on the **exact same cloud host (`bx_ra3rv9zc`, AMD EPYC 8 vCPU, Node `v22.23.4`)** with host CPU steal **`0.17%–0.50%`**.

### 2.1 Workload 1 — Single-Op Hot Path (Tier 1A Raw In-Memory vs Tier 1B Crash-Safe SQLite WAL `FULL` + Ed25519)

| Tier & Workload | `Yjs (13.6.33)` | `ts-drp` (`bac4533f7`) | `Automerge (3.5.0)` |
|---|---|---|---|
| **Tier 1A Raw In-Memory — 24×24 Grid** | **`8.06–12.88 µs`** local p50 · `65 B` delta | `103.13 µs` local p50 · **`61 B` delta** · **`23.6 KiB` snap** | `827.03 µs` local p50 · `206 B` delta |
| **Tier 1A Raw In-Memory — 32 KiB Chat** | **`11.60–12.74 µs`** local p50 · `164 B` delta | `74.32–95.86 µs` local p50 · **`128 B` delta** · **`14.6 KiB` snap** | `518.39 µs` local p50 · `343 B` delta |
| **Tier 1B SQLite WAL `FULL` + Ed25519 — Strict** | `0.843 / 1.029 ms` p50 *(DIY append-only log, no ACL/lineage/compaction)* | `8.17 / 26.39 ms` p50 *(full G1–G28 protocol, 6/18 strict commits)* | `1.350 / 2.522 ms` p50 *(DIY append-only log)* |
| **Tier 1B SQLite WAL `FULL` + Ed25519 — Write-Behind** | `0.044–0.047 ms` p50 (flush `1.72–1.83 ms`, *DIY log only*) | **`1.650 / 1.833 ms` p50** (`authorSequenceBlocks: 1`, `0` pre-send commits on 28/30 moves, **full G1–G28 + ACL + lineage + receipts**) | `0.576–0.910 ms` p50 (flush `2.13–4.63 ms`, *DIY log only*) |

### 2.2 Workload 2 — 128 Hz Real-Time 3D Movement (`1,280` & `10,000` Poses)

| System & Channel | E2E CPU p50 | Wire / Frame | Retained Doc Growth @ 10,000 Poses | Auth / Rollover Continuity |
|---|---:|---:|---:|---|
| **`Yjs` (`y-protocols` Awareness)** | **`7.52 µs`** | **`92 B`** | **`0 B`** | Unsigned, no ACL/epoch binding, no rate limit |
| **`ts-drp` `@ts-drp/ephemeral` (32 B binary)** | **`15.39 µs`** | **`125 B`** | **`0 B`** | **Epoch+ACL+Anchor bound, DoS rate-limited, 0 drops across rollovers** |
| **`Yjs` `Y.Map` (`gc: false`)** | `21.56 µs` | `120 B` | **`+868.7 KiB`** | None |
| **`Automerge` doc overwrite** | `1,599.70 µs` (**`104×` slower**) | `182 B` | **`+73.6 KiB`** | None (no built-in ephemeral channel) |

### 2.3 Workload 3 — Long-History / Endless-World Scaling (`1,000 → 100,000` Ops)

| Workload & Engine | 1k → 100k Serialized State | 100k Cold-Join Hydrate | 100k RSS | Per-Op Drift (`1k → 100k`) |
|---|---:|---:|---:|---:|
| **Grid — `ts-drp` (Epoch-Compacted)** | **`23.1 → 23.1 KiB` (`1.00×`)** | **`0.75 ms`** | `171.5 MiB` | `60.7 → 65.3 µs` (O(1)) |
| **Grid — `Yjs (gc: true)`** | `34.9 → 986.1 KiB` (**`28.2×`**, `42.6×` larger) | `97.78 ms` (**`131×` slower**) | `175.5 MiB` | `10.6 → 2.1 µs` |
| **Grid — `Yjs (gc: false)`** | `50.1 KiB → 4.44 MiB` (**`90.7×`**, `196.5×` larger) | `128.19 ms` (**`172×` slower**) | `239.7 MiB` | `6.1 → 1.8 µs` |
| **Grid — `Automerge 3.5.0`** | `22.0 KiB → 1.80 MiB` (**`83.8×`**, `79.8×` larger) | `1,556.32 ms` (**`2,089×` slower**) | `564.1 MiB` | `445 → 422 µs` |
| **Chat 32 KiB — `ts-drp` Chat v6** | **`14.2 → 14.8 KiB` (`1.04×`)** | **`1.84 ms`** | `262.8 MiB` | `68.3 → 70.8 µs` (O(1)) |
| **Chat 32 KiB — `Yjs (gc: true)` 1-Writer** | `28.9 → 28.9 KiB` (`1.00×`, single-client GC) | `0.44 ms` | `128.9 MiB` | `8.0 → 2.9 µs` |
| **Chat 32 KiB — `Yjs (gc: true)` 8-Writers** | `36.2 → 361.0 KiB` @ `39k` (**`10×`, hit `35 s` cap!**) | `20.55 ms` @ `39k` | `167.8 MiB` | **Breaks GC coalescing → O(N) slowdown** |
| **Chat 32 KiB — `Yjs (gc: false)`** | `132.6 KiB → 13.33 MiB` (**`102.9×`**, `923.5×` larger) | `125.56 ms` (**`68×` slower**) | `192.9 MiB` | `7.4 → 197.9 µs` (**`26.7×` drift**) |
| **Chat 32 KiB — `Automerge 3.5.0`** | `33.2 KiB → 3.30 MiB` (**`101.6×`**, `228.4×` larger) | **`7,350.34 ms` (`3,986×` slower)** | **`1,598.0 MiB`** | `297.7 → 1,174.4 µs` (**`3.95×` drift**) |

### 2.4 Workload 4 — 1,000,000-Message Chat Cold Join & Pagination

| Engine | Messages | Mandatory Download Before Live Chat | Hydrate / 3-Page Load | Peer RSS | Tamper Protection |
|---|---:|---:|---:|---:|---|
| **`ts-drp` Phase 7a** | **1,000,000** (`663.6 MiB` archive) | **`0 B` bootstrap** (`1.985 MiB` / `0.2991%` for 3 verified pages) | **`169.16 ms`** | **`498.6 MiB`** (LRU `2/2`) | **Ed25519 + Merkle proof (fail-closed)** |
| **`Yjs` `Y.Array`** *(chunk-1000 floor; 1-msg/tx times out >180s @ 500k)* | **1,000,000** | **`103.214 MiB`** (**`52.0×`** more bytes) | **`1,705.99 ms`** (**`10.1×`** slower) | `403.2 MiB` | None |
| **`Automerge 3.5.0`** *(bulk-1000 lower bound; 1-msg/change times out >70s @ 50k)* | **50,000** *(1/20th of 1M; 100k >70s timeout)* | `1.444 MiB` @ 50k | **`2,530.86 ms`** @ 50k | **`570.5 MiB`** @ 50k | None |

### 2.5 Workload 5 — 64-Writer Convergence & Workload 6 — Honest Architectural Verdict

- **64-Writer Unsigned In-Memory (6,400 writes on 24×24 Grid):** `Yjs (gc: true)` converges in **`1.92 s`** (`23.18 MiB` fan-out, `307.4 MiB` RSS) vs `Automerge` **`128.26 s`** (`66.7×` slower, `165.81 MiB` fan-out, `1,081.3 MiB` RSS). **`ts-drp` R10** runs 8 OS processes with crash-safe SQLite WAL `FULL`, Ed25519 crypto, 10 attested epoch compactions, 80 offline returns, 20 displaced recoveries, and 2 creator restarts in `156.6 s`, keeping Creator heap at **`63.03 MiB`** (`102.67 MiB` owned) and total 10-epoch wire at **`23.28 MiB`**.
- **Honest Summary:**
  - **Choose `Yjs`** for collaborative rich-text editing (`Y.Text`/TipTap/ProseMirror), trusted/server-moderated rooms, and peak raw unsigned in-memory op speed (`8–13 µs`).
  - **Choose `Automerge`** for offline-first JSON/Peritext rich-text documents with compact columnar history and Rust/Swift/JS portability where histories stay small-to-moderate.
  - **Choose `ts-drp`** for **untrusted/Byzantine multi-user games, chat, and endless deterministic worlds** needing **O(1) bounded memory & cold-join**, **0-byte 1M-message cold join + Merkle-verified paging**, **128 Hz authority-bound rollover-continuous movement**, **live multi-signer BFT failover & mid-room host migration**, **cryptographic archival key-erasure**, and **229 Quint/Apalache formal models**.
