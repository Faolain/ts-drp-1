# `ts-drp` vs `Yjs` vs `Automerge`: Apples-to-Apples Benchmark Report (`cand/int7-c18`)

**Measured Date (UTC):** `2026-12-07`  
**`ts-drp` Commit:** `bac4533f7c0d730dbf1ee5acdb22da936767bf73` (`codex/phase3a1b-p6-golden-path` / `cand/int7-c18`)  
**Machine:** `bx_ra3rv9zc` — AMD EPYC (8 vCPU), 15.62 GiB RAM, Ubuntu 24.04.4 LTS (`Linux 6.8.0-117-generic x86_64`), Node `v22.23.4`  
**Installed Competitor Packages (isolated `/tmp/crdt-bench`, cleaned after run):**
- `yjs@13.6.33`
- `y-protocols@1.0.7`
- `lib0@0.2.120`
- `@automerge/automerge@3.5.0` (Rust/WASM)

**Host CPU Steal Verification (all runs well below `< 15%` threshold):**
- Main Suite (Workloads 1–5, `840.9 s`, `838` samples): **mean `0.3162%`**, overall `0.3185%`, p95 `1.1208%`, max `8.4123%` (`PASS`)
- Workload 3 `ts-drp` Epoch-Compacted Supplement (`21` samples): **overall `0.1743%`** (`PASS`)
- Workload 4 1M Yjs / Automerge Curve & Workload 3 8-Writer Chat Supplement (`161` samples): **overall `0.4996%`** (`PASS`)
- Reference `Track 9a-Native` (`bac4533f7`, exact same box `bx_ra3rv9zc`, `1658.3 s`): **mean `0.3373%`** (`PASS`)

**Raw Machine-Readable JSON:** [ts-drp-vs-yjs-automerge-c18.json](./ts-drp-vs-yjs-automerge-c18.json)  
**Reference `ts-drp` Measurements (`bac4533f7`):** [ts-drp-native-measurements-c18.json](./ts-drp-native-measurements-c18.json) | [ts-drp-browser-measurements-c18.json](./ts-drp-browser-measurements-c18.json)

---

## Executive Summary — Where Each System Wins Honestly

No single architecture dominates every workload. These benchmarks intentionally separate **raw unsigned in-memory CRDT execution** from **crash-safe, cryptographically authenticated, endless-history multi-user systems** so every tradeoff is transparent:

1. **Where `Yjs` wins decisively:**
   - **Raw unsigned in-memory single-op latency (Tier 1A):** `Yjs` is **8–10× faster** than `ts-drp`'s immutable canonical reducers (`8–13 µs` p50 vs `74–103 µs` p50) and **40–65× faster** than `Automerge` (`518–827 µs` p50).
   - **Rich-text collaborative editing ergonomics & ecosystem:** `Y.Text` / `Y.XmlFragment` with ProseMirror/TipTap/CodeMirror/Monaco bindings have no equivalent in `ts-drp`.
   - **Raw unsigned ephemeral CPU (`y-protocols` Awareness):** `7.5 µs` p50 (`92 B`/frame, `0 B` doc growth) vs `15.4 µs` p50 (`125 B`/frame) for `ts-drp` `@ts-drp/ephemeral` (which adds room epoch/ACL authority binding and DoS rate limiting).
   - **Minimal DIY signed append-only SQLite log (Tier 1B):** Wrapping `Yjs` in a barebones `node:sqlite` WAL (`FULL`) + Ed25519 append-only log achieves `0.84–1.03 ms` p50 strict (`0.044–0.047 ms` p50 K=16 write-behind, flush p50 `1.72–1.83 ms`), though with zero ACLs, lineage proofs, equivocation guards, epoch compaction, or crash-recovery protocol.
   - **Single-process unsigned 64-writer in-memory convergence (Workload 5):** `1.92 s` (`gc: true`) vs `128.3 s` for `Automerge` (**66.7× faster**).

2. **Where `Automerge` shines (and where it hits real walls):**
   - **Columnar wire compression for append-only history & rich-text/JSON ergonomics:** At `50,000` archived chat messages, `Automerge.save()` compresses to just `1.444 MiB` (~30 B/msg) vs `Yjs`'s ~108 B/msg (`~5.1 MiB` projected at 50k), and provides built-in Peritext rich text across Rust/JS/Swift.
   - **Real walls measured on `bx_ra3rv9zc`:** Every JS↔WASM `Automerge.change` / `applyChanges` costs `460–1,184 µs` p50 (`5–10×` slower than `ts-drp`, `40–100×` slower than `Yjs`); unbounded edit history causes `100k`-op 32 KiB Chat cold-join hydrate to hit **`7,350 ms` (`7.35 s`) and `1,598 MiB` RSS**; 1-msg/change chat build takes **`72.5 s` at 25k messages** (`>70 s` timeout at 50k); and 128 Hz movement bloats the document (`+75.4 KiB` per 10k poses, `1.60 ms` p50 e2e — **104× slower** than `@ts-drp/ephemeral`).

3. **Where `ts-drp` wins decisively:**
   - **Bounded O(1) memory, snapshot size, and cold-join latency across endless history (Workload 3):** Via attested hard epoch compaction, `ts-drp`'s serialized state stays **literally constant (`0.00%` growth)** from `1,000 → 100,000` ops: **`23.1 KiB` (`0.75 ms` hydrate)** for 24×24 Grid and **`14.8 KiB` (`1.84 ms` hydrate)** for 32 KiB Chat. At `100k` Grid ops, `Yjs (gc: true)` grows **28.2×** to **`986 KiB` (`97.8 ms` hydrate, `42.6×` larger / `131×` slower)**, `Yjs (gc: false)` hits **`4.44 MiB` (`196.5×` larger)**, and `Automerge` hits **`1.80 MiB` (`1,556 ms` hydrate, `2,089×` slower, `564 MiB` RSS)**. On 32 KiB Chat, single-writer `Yjs (gc: true)` coalesces contiguous tombstones, **but with 8 real interleaved chat writers `Yjs (gc: true)` breaks GC coalescing**, growing linearly to `361 KiB` and timing out at `39k` ops (`35.5 s`), while `Automerge` reaches `3.30 MiB` / `7,350 ms` hydrate / `1,598 MiB` RSS (`3,986×` slower cold join than `ts-drp`!).
   - **1,000,000-Message Chat Cold Join & Verified Pagination (Workload 4):** `ts-drp` Phase 7a requires **`0 bytes` of archive bootstrap download** for instant live chat and fetches **`1.985 MiB` (`0.2991%`)** for 3 Merkle+Ed25519-verified historical pages in **`169.16 ms`** (`498.6 MiB` bounded RSS, fail-closed tamper refusal). `Yjs` forces every cold-joining peer to download **`103.214 MiB` (`52.0×` more bytes)** and spend **`1,705.99 ms` (`10.1×` slower)** hydrating `Y.Array` before reading the latest message or sending (with zero signatures/tamper protection, and O(N²) build time on 1-msg/tx appends). `Automerge` already spends **`2,530.9 ms` and `570.5 MiB` RSS at just `50,000` messages** (`1/20th` of 1M).
   - **Authenticated, crash-safe, Byzantine-resilient turnkey protocol stack (Tier 1B, Workload 2, Workload 6):** `ts-drp` v3 (`authorSequenceBlocks: 1` write-behind) delivers **`1.65 ms` (creator) / `1.83 ms` (writer) p50** submit-to-send (`0` pre-send SQLite commits on `93.3%` of moves) while enforcing G1–G28 crash recovery, Ed25519 signatures, latched ACL v3, equivocation refusal, live `3-of-4` BFT failover + mid-room promotion (`1-of-1 → 3-of-4`, `2-of-3`, `1-of-2`), `128 Hz` authority-bound rollover-continuous ephemeral movement (`15.4 µs` CPU / `0.163 ms` paced / `14–15 ms` Chromium E2E, `0 B` doc growth), `AES-256-GCM` cryptographic segment key erasure (`3.3 µs`), and **229 Quint/Apalache formal models**.

---

## Workload 1 — Single-Operation Hot Path (Grid 24×24 & Chat 32 KiB Window)

### Tier 1A — Raw Unsigned In-Memory (Zero Disk, Zero Signatures, 1,000 Measured Ops After Warmup)

Both workloads run on steady-state full containers: a **24×24 Grid (`576` bounded cell keys continuously overwritten)** and a **32 KiB bounded Chat window** (~175–214 active messages with head eviction on cap). For `Yjs`, delta bytes are the true minimal single-transaction incremental `update` payload (not full-doc state). For `Automerge`, delta bytes are `Automerge.getLastLocalChange(doc)`. For `ts-drp`, timings include the real immutable canonical reducer (`createZoneStateKernel` for Grid; real `createShippingV3ChatApplication` v6 chunked lanes `foldAcceptedOperations` for Chat) **plus** `@ts-drp/canonical` `encodeCanonical` / `decodeCanonical`.

#### Table 1A-1: 24×24 Grid Key-Value Placements (1,000 Ops, Raw In-Memory)

| Engine | Local p50 (µs) | Local p95 (µs) | Local p99 (µs) | Remote Apply p50 (µs) | Remote p95 (µs) | Remote p99 (µs) | Wire Delta p50 (B) | Final State Snap (B) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`Yjs (gc: false)`** | **8.06** | 10.45 | 27.89 | **7.06** | 9.65 | 24.54 | 65 | 86,755 |
| **`Yjs (gc: true)`** | **12.88** | 20.31 | 35.53 | **10.95** | 18.42 | 44.71 | 65 | 42,755 |
| **`ts-drp` (`zone-state` + `@ts-drp/canonical`)** | 103.13 | 129.73 | 162.55 | 102.01 | 128.96 | 164.76 | **61** | **23,580** |
| **`Automerge` (`3.5.0` Rust/WASM)** | 827.03 | 958.41 | 1,012.21 | 970.16 | 1,354.39 | 2,565.61 | 206 | 35,176 |

#### Table 1A-2: 32 KiB Bounded Chat Window (1,000 Ops, Raw In-Memory)

| Engine | Local p50 (µs) | Local p95 (µs) | Local p99 (µs) | Remote Apply p50 (µs) | Remote p95 (µs) | Remote p99 (µs) | Wire Delta p50 (B) | Final State Snap (B) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`Yjs (gc: true)`** | **11.60** | 22.10 | 76.29 | **8.28** | 15.89 | 66.05 | 164 | 29,573 |
| **`Yjs (gc: false)`** | **12.74** | 19.33 | 42.63 | **8.50** | 10.40 | 24.44 | 164 | 196,955 |
| **`ts-drp` Chat v6 (`foldLight` + canonical)** | 74.32 | 146.37 | 561.74 | 72.33 | 139.04 | 198.75 | **128** | **14,628** |
| **`ts-drp` Chat v6 (`foldHeavyReclaim` + canonical)** | 95.86 | 154.29 | 450.39 | 94.14 | 143.12 | 651.18 | **128** | **14,628** |
| **`Automerge` (`3.5.0` Rust/WASM)** | 518.39 | 636.43 | 983.28 | 627.75 | 860.82 | 1,607.52 | 343 | 45,956 |

*Note on `ts-drp` Tier 1A:* `zone-state` sorts and canonicalizes all 576 blocks on every `placeBlock` to produce a cross-language deterministic frozen state; Chat v6 chunked lanes stay O(1) even at full 32 KiB window reclaim (`74–96 µs` p50; matches `Track 9a-Native`'s `chatV6FullWindow` measurement of `125–138 µs` fold and `14 µs` reserve). `ts-drp` also produces the **smallest wire payloads (`61 B` Grid, `128 B` Chat) and smallest active-state snapshots (`23.6 KiB` Grid, `14.6 KiB` Chat)**. Still, for pure unsigned in-memory mutations, `Yjs` is decisively fastest (`8–13 µs`), and `ts-drp` is **5.4–8.0× faster** than `Automerge`.

---

### Tier 1B — Production Crash-Safe + Cryptographically Signed (`SQLite WAL synchronous=FULL` + `Ed25519`)

To compare `Yjs` and `Automerge` fairly against `ts-drp`'s real crash-safe authenticated protocol stack, we wrapped `Yjs (gc: true)` and `Automerge` in the **exact same Node v22.23.4 built-in `node:sqlite` (`DatabaseSync`)** with identical PRAGMAs (`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;`) and the **exact same `node:crypto` native OpenSSL Ed25519** primitives (`20.83 µs` p50 sign, `61.10 µs` p50 verify on `bx_ra3rv9zc`).

> **Important Honesty Disclosure:** The `Yjs` and `Automerge` Tier 1B harnesses are **minimal DIY append-only logs** (1 SQLite `INSERT` of `(seq, author, delta, sig)` with zero ACLs, zero causal lineage validation, zero equivocation checks, zero epoch compaction, and zero crash-recovery sequence-block protocol). By contrast, `ts-drp` v3's numbers are full end-to-end protocol executions from `Track 9a-Native` on the exact same box (`bx_ra3rv9zc`, commit `bac4533f7`), enforcing all G1–G28 crash-recovery, ACL, lineage, and receipt guarantees.

#### Table 1B: Production Crash-Safe + Signed Single-Op Latency (Grid 24×24 & Chat 32 KiB)

| System & Durability Mode | Local Submit-to-Send p50 (ms) | Local p95 (ms) | Local p99 (ms) | Remote Verify+Apply+Persist p50 (ms) | Remote p95 (ms) | Remote p99 (ms) | Protocol Scope Included |
|---|---:|---:|---:|---:|---:|---:|---|
| **`Yjs` + DIY SQLite WAL (`FULL`) + Ed25519 — Strict (Grid)** | 0.843 | 3.138 | 5.710 | 0.972 | 3.033 | 4.174 | Minimal append-only log + sig only |
| **`Yjs` + DIY SQLite WAL (`FULL`) + Ed25519 — Write-Behind K=16 (Grid)** | **0.044** *(flush: 1.827)* | 1.328 | 4.699 | **0.108** *(flush: 1.742)* | 1.292 | 3.641 | Minimal K=16 batch log + sig only |
| **`Yjs` + DIY SQLite WAL (`FULL`) + Ed25519 — Strict (Chat)** | 1.029 | 7.651 | 9.397 | 1.077 | 7.111 | 10.214 | Minimal append-only log + sig only |
| **`Yjs` + DIY SQLite WAL (`FULL`) + Ed25519 — Write-Behind K=16 (Chat)** | **0.047** *(flush: 1.723)* | 1.156 | 3.224 | **0.109** *(flush: 1.707)* | 1.164 | 2.594 | Minimal K=16 batch log + sig only |
| **`Automerge` + DIY SQLite WAL (`FULL`) + Ed25519 — Strict (Grid)** | 2.522 | 6.074 | 8.436 | 2.630 | 5.743 | 7.766 | Minimal append-only log + sig only |
| **`Automerge` + DIY SQLite WAL (`FULL`) + Ed25519 — Write-Behind K=16 (Grid)** | 0.910 *(flush: 4.634)* | 2.958 | 7.898 | 1.056 *(flush: 3.553)* | 3.314 | 5.279 | Minimal K=16 batch log + sig only |
| **`Automerge` + DIY SQLite WAL (`FULL`) + Ed25519 — Strict (Chat)** | 1.350 | 3.048 | 4.314 | 1.446 | 2.920 | 5.170 | Minimal append-only log + sig only |
| **`Automerge` + DIY SQLite WAL (`FULL`) + Ed25519 — Write-Behind K=16 (Chat)** | 0.576 *(flush: 2.128)* | 1.784 | 5.262 | 0.725 *(flush: 1.621)* | 1.530 | 3.548 | Minimal K=16 batch log + sig only |
| **`ts-drp` v3 (`authorSequenceBlocks: 1` Write-Behind, Creator)** *(Track 9a-Native)* | **1.650** *(0 commits on 28/30)* | 10.529 | 11.418 | — *(admit included in room)* | — | — | **Full protocol**: G1–G28 recovery, ACL v3, lineage, Merkle/receipts |
| **`ts-drp` v3 (`authorSequenceBlocks: 1` Write-Behind, Writer)** *(Track 9a-Native)* | **1.833** *(0 commits on 28/30)* | 13.363 | 13.709 | — | — | — | **Full protocol**: G1–G28 recovery, ACL v3, lineage, Merkle/receipts |
| **`ts-drp` v3 (Strict save-then-send, Writer / Creator)** *(Track 9a-Native)* | 8.165 / 26.392 | 17.784 / 38.042 | 19.967 / 42.581 | — | — | — | Full protocol, 6 / 18 strict pre-send SQLite commits |

**Key Tier 1B Insight:** Once crash-safe disk (`SQLite WAL synchronous=FULL`) and Ed25519 enter the picture, **fsync latency (`~1–5 ms`) dominates raw CRDT CPU**, collapsing the 10× Tier 1A gap dramatically. `ts-drp` v3's `authorSequenceBlocks: 1` write-behind (`1.65–1.83 ms` p50) cuts strict save-then-send latency by **4.5×–16.0×** and lands right in the same ~1–2 ms interactive envelope as strict DIY `Yjs`/`Automerge` + SQLite + Ed25519 — **while delivering the full authenticated, crash-recoverable, epoch-compacting protocol stack** instead of an unprotected append-only log.

---

## Workload 2 — 128 Hz Real-Time Game Movement (1,280 3D Avatar Poses + 10,000-Pose Growth Check)

Payload: 3D avatar pose `{ x, y, z, yaw, pitch, vx, vy, vz }` updated 1,280 times (= 10 seconds at 128 Hz), then extended to 10,000 poses (= 78 seconds at 128 Hz) to measure retained document state bloat.

| System & Channel | E2E CPU p50 (µs) | E2E p95 (µs) | E2E p99 (µs) | Wire Bytes / Frame (p50) | Retained Doc Growth @ 1,280 Poses | Retained Doc Growth @ 10,000 Poses | Built-in Auth / ACL / Rollover Continuity |
|---|---:|---:|---:|---:|---:|---:|---|
| **`Yjs` (`y-protocols` Awareness)** | **7.52** | 13.52 | 37.73 | **92 B** | **0 B** | **0 B** | None (unsigned, no ACL/epoch binding, no rate limit) |
| **`ts-drp` `@ts-drp/ephemeral` (32 B Float32Array)** | **15.39** *(0.015 ms)* | 30.68 | 72.74 | **125 B** | **0 B** | **0 B** | **Epoch+ACL+Anchor authority-bound, DoS rate-limited, 0-drop rollover** |
| **`ts-drp` `@ts-drp/ephemeral` (Canonical Object)** | 27.75 *(0.028 ms)* | 51.93 | 197.36 | 193 B | **0 B** | **0 B** | **Epoch+ACL+Anchor authority-bound, DoS rate-limited, 0-drop rollover** |
| **`Yjs` `Y.Map` overwrite (`gc: true`)** | 29.74 | 57.79 | 274.25 | 120 B | +136 B *(1 key)* | +136 B *(1 key, 1 writer)* | None (durable CRDT; multi-key/multi-writer bloats — see W3!) |
| **`Yjs` `Y.Map` overwrite (`gc: false`)** | 21.56 | 36.77 | 156.92 | 120 B | +113,868 B (`111.2 KiB`) | **+889,588 B (`868.7 KiB`)** | None |
| **`Automerge` doc overwrite** *(no built-in awareness)* | 1,599.70 *(1.60 ms)* | 3,046.18 | 3,288.12 | 182 B | +20,268 B (`19.8 KiB`) | **+75,404 B (`73.6 KiB`)** | None (retains all 10k poses in columnar history forever) |

**Real-World `ts-drp` 128 Hz Rollover & Browser Telemetry (`bac4533f7`, `Track 9a-Native` & `Track 9a-Browser`):**
- **Paced 128 Hz native rollover gate (`bx_ra3rv9zc`):** `p50 = 0.163 ms`, `p95 = 0.248 ms`, `p99 = 0.280 ms`, `max = 0.312 ms`, **`0` sustained drops across 2 live epoch rollovers**, `0` authority mismatches, `30/30` backpressure burst frames cleanly latest-wins coalesced.
- **Browser 30-epoch WebRTC + Worker gate (`Chromium 159`):** `14–15 ms` p50 input-to-remote-render across 30 live epoch rollovers, **`0` frames over 50 ms** (steady `17 ms` p50 / `60 FPS`).

**Takeaway:** `Yjs` Awareness is the legitimate apples-to-apples Yjs ephemeral counterpart and achieves `7.5 µs` p50 with `0 B` doc growth (2× faster raw CPU than `@ts-drp/ephemeral` because it performs zero authority/ACL checks and zero DoS token-bucket accounting). `@ts-drp/ephemeral` delivers **`15.4 µs` p50** (`0.015 ms`, **103.9× faster than Automerge**), `0 B` doc growth, and cryptographic room/epoch/ACL authority binding across live rollovers. Putting 128 Hz movement into `Automerge` (which lacks a built-in ephemeral channel) or `Y.Map (gc: false)` causes linear history bloat (`+73.6 KiB` to `+868.7 KiB` per avatar in just 78 seconds!).

---

## Workload 3 — Long-History / Endless-World Scaling (`1,000 → 100,000` Ops on Bounded State)

Each engine ran in an **isolated Node process (`--max-old-space-size=6144`)** across checkpoints `1,000`, `10,000`, `50,000`, and `100,000` ops on two strictly bounded applications:
1. **24×24 Grid (`576` keys continuously overwritten)**
2. **32 KiB Chat Window (~171–217 active messages with head eviction)**

`ts-drp` performs attested hard epoch compaction every `1,000` ops (discarding settled epoch operation history into optional cold archive and carrying forward only the authenticated canonical active state).

### Table 3A: 24×24 Grid (576 Bounded Cells) — `1k → 100k` Ops

| Engine | Ops | Serialized State / Cold-Join Transfer | Cold-Join Hydrate (ms) | Process RSS (MiB) | V8 Heap (MiB) | Per-Op p50 (µs) |
|---|---:|---:|---:|---:|---:|---:|
| **`ts-drp` (Epoch-Compacted)** | 1,000 | **23,687 B (`23.1 KiB`)** | **1.01** | 117.0 | 15.4 | 60.68 |
| **`ts-drp` (Epoch-Compacted)** | 10,000 | **23,687 B (`23.1 KiB`)** | **0.69** | 129.9 | 18.9 | 56.86 |
| **`ts-drp` (Epoch-Compacted)** | 50,000 | **23,687 B (`23.1 KiB`)** | **1.10** | 155.2 | 30.3 | 58.74 |
| **`ts-drp` (Epoch-Compacted)** | **100,000** | **23,687 B (`23.1 KiB`) — `1.00×`** | **0.75** | **171.5** | **43.2** | **65.25** |
| **`Yjs (gc: true)`** | 1,000 | 35,771 B (`34.9 KiB`) | 6.75 | 76.5 | 12.2 | 10.56 |
| **`Yjs (gc: true)`** | 10,000 | 116,771 B (`114.0 KiB`) | 13.39 | 90.4 | 16.6 | 2.03 |
| **`Yjs (gc: true)`** | 50,000 | 509,813 B (`497.9 KiB`) | 32.36 | 130.7 | 48.2 | 2.27 |
| **`Yjs (gc: true)`** | **100,000** | **1,009,813 B (`986.1 KiB`) — `28.2×`** | **97.78** *(131× slower)* | 175.5 | 62.1 | **2.09** |
| **`Yjs (gc: false)`** | 1,000 | 51,318 B (`50.1 KiB`) | 5.80 | 75.4 | 12.4 | 6.13 |
| **`Yjs (gc: false)`** | 10,000 | 462,318 B (`451.5 KiB`) | 28.14 | 91.9 | 19.6 | 3.26 |
| **`Yjs (gc: false)`** | 50,000 | 2,322,026 B (`2.21 MiB`) | 64.95 | 155.5 | 66.3 | 2.08 |
| **`Yjs (gc: false)`** | **100,000** | **4,655,360 B (`4.44 MiB`) — `90.7×`** | **128.19** *(172× slower)* | 239.7 | 136.9 | **1.80** |
| **`Automerge` (`3.5.0`)** | 1,000 | 22,536 B (`22.0 KiB`) | 39.72 | 115.4 | 18.3 | 445.08 |
| **`Automerge` (`3.5.0`)** | 10,000 | 187,976 B (`183.6 KiB`) | 137.41 | 188.2 | 12.1 | 431.51 |
| **`Automerge` (`3.5.0`)** | 50,000 | 927,070 B (`905.3 KiB`) | 851.65 | 355.0 | 8.0 | 472.84 |
| **`Automerge` (`3.5.0`)** | **100,000** | **1,889,391 B (`1.80 MiB`) — `83.8×`** | **1,556.32** *(2,089× slower)* | **564.1** | 8.2 *(WASM RSS)* | **422.08** |

### Table 3B: 32 KiB Bounded Chat Window — `1k → 100k` Ops

| Engine | Ops | Serialized State / Cold-Join Transfer | Cold-Join Hydrate (ms) | Process RSS (MiB) | Per-Op p50 (µs) |
|---|---:|---:|---:|---:|---:|
| **`ts-drp` Chat v6 (Epoch-Compacted)** | 1,000 | **14,523 B (`14.2 KiB`)** | 3.45 | 137.3 | 68.30 |
| **`ts-drp` Chat v6 (Epoch-Compacted)** | 10,000 | **14,876 B (`14.5 KiB`)** | 1.96 | 181.2 | 50.17 |
| **`ts-drp` Chat v6 (Epoch-Compacted)** | 50,000 | **15,102 B (`14.7 KiB`)** | 1.84 | 234.7 | 65.29 |
| **`ts-drp` Chat v6 (Epoch-Compacted)** | **100,000** | **15,135 B (`14.8 KiB`) — `1.04×`** | **1.84** | 262.8 | **70.83** *(O(1) flat)* |
| **`Yjs (gc: true)` — 1 Writer Only** *(best-case GC coalescing)* | 1,000 | 29,553 B (`28.9 KiB`) | 1.39 | 73.0 | 7.95 |
| **`Yjs (gc: true)` — 1 Writer Only** *(best-case GC coalescing)* | **100,000** | **29,584 B (`28.9 KiB`) — `1.00×`** | **0.44** | 128.9 | **2.91** |
| **`Yjs (gc: true)` — 8 Interleaved Writers** *(realistic multi-user room!)* | 1,000 | 37,082 B (`36.2 KiB`) | 5.02 | 78.3 | *(elapsed 0.11 s)* |
| **`Yjs (gc: true)` — 8 Interleaved Writers** *(realistic multi-user room!)* | 10,000 | 115,896 B (`113.2 KiB`) | 6.90 | 120.4 | *(elapsed 1.37 s)* |
| **`Yjs (gc: true)` — 8 Interleaved Writers** *(realistic multi-user room!)* | 25,000 | 247,207 B (`241.4 KiB`) | 19.71 | 153.0 | *(elapsed 11.43 s)* |
| **`Yjs (gc: true)` — 8 Interleaved Writers** *(hit 35 s cap @ 39k!)* | **39,000** | **369,707 B (`361.0 KiB`) — `10.0×` @ 39k** | **20.55** | 167.8 | **O(N) slowdown (`35.5 s` @ 39k!)** |
| **`Yjs (gc: false)`** | 1,000 | 135,818 B (`132.6 KiB`) | 3.72 | 75.3 | 7.42 |
| **`Yjs (gc: false)`** | 50,000 | 6,977,821 B (`6.65 MiB`) | 42.85 | 183.9 | 97.77 |
| **`Yjs (gc: false)`** | **100,000** | **13,977,817 B (`13.33 MiB`) — `102.9×`** | **125.56** *(68× slower)* | 192.9 | **197.94** *(26.7× drift!)* |
| **`Automerge` (`3.5.0`)** | 1,000 | 34,021 B (`33.2 KiB`) | 61.58 | 139.0 | 297.68 |
| **`Automerge` (`3.5.0`)** | 10,000 | 355,423 B (`347.1 KiB`) | 643.85 | 294.4 | 316.08 |
| **`Automerge` (`3.5.0`)** | 50,000 | 1,748,014 B (`1.67 MiB`) | 4,029.89 | 884.0 | 947.08 |
| **`Automerge` (`3.5.0`)** | **100,000** | **3,456,331 B (`3.30 MiB`) — `101.6×`** | **7,350.34** *(3,986× slower)* | **1,598.0** | **1,174.38** *(3.95× drift!)* |

**Crucial Scientific Nuance Discovered in Workload 3:**
- `Yjs (gc: true)` looks constant **only** when a single `clientID` deletes contiguous sequence ranges (single-writer FIFO `Y.Array`). The moment **multiple keys** are overwritten (`24×24 Grid` even with 1 writer: `28.2×` growth to `986 KiB`, `97.8 ms` hydrate) OR **multiple writers** interleave messages in a shared chat room (`8 writers`: `361 KiB` and `35.5 s` timeout at just `39k` ops!), Yjs's GC tombstones cannot merge across distinct `(clientID, clock)` intervals and grow linearly forever.
- `Automerge` retains every historical edit in its columnar log; on a 32 KiB chat window after `100k` ops, cold join takes **`7.35 seconds`** and consumes **`1.56 GiB` RSS**.
- `ts-drp`'s attested hard epoch compaction guarantees **exact O(1) active state size and O(1) cold-join latency** (`23.1 KiB` / `0.75 ms` Grid; `14.8 KiB` / `1.84 ms` Chat; confirmed in `Track 9a-Native` 30-epoch endurance with `largestOfferBytes` `5,346 B` / `5,348 B` and `deepToEarlyRatios = 1.000×–1.003×`).

---

## Workload 4 — 1,000,000-Message Chat History Cold Join & Historical Pagination

Every checkpoint ran in an **isolated Node process (`--max-old-space-size=6144`)**, separating **document build** from **cold-join peer hydration** (loaded from scratch in a second fresh child process) so peak peer RSS and cold-join latency are completely uncontaminated.

| Engine & Mode | Messages | Build Time (ms) | Mandatory Cold-Join Download Before Live Chat | Cold-Join Hydrate / 3-Page Load (ms) | Cold-Join Peer RSS (MiB) | Crypto & Tamper Verification |
|---|---:|---:|---:|---:|---:|---|
| **`ts-drp` Phase 7a E2E Gate** *(same box `bx_ra3rv9zc`)* | **1,000,000** *(200 epochs, 663.6 MiB archive)* | 52,119 | **`0 B` bootstrap** (`1.985 MiB` / `0.2991%` for 3 verified pages) | **169.16** *(3 Merkle-verified pages: leaves 999, 500, 0)* | **498.6** *(bounded LRU `maxCachePages: 2`)* | **Ed25519 + Merkle proof; tamper refused fail-closed** |
| **`Yjs` `Y.Array` (1 msg/tx — realistic chat)** | 100,000 | 16,182 | 10.040 MiB (`10,527,799 B`) | 146.45 | 123.2 | None |
| **`Yjs` `Y.Array` (1 msg/tx — realistic chat)** | 250,000 | 89,090 | 25.490 MiB (`26,727,795 B`) | 258.35 | 168.0 | None |
| **`Yjs` `Y.Array` (1 msg/tx — realistic chat)** | 500,000 | **TIMEOUT (`>180 s`)** *(O(N²) tail walk)* | — | — | — | None |
| **`Yjs` `Y.Array` (chunk-1000 build — cold-join floor)** | 500,000 | 694 | 51.239 MiB (`53,727,787 B`) | 764.63 | 244.4 | None |
| **`Yjs` `Y.Array` (chunk-1000 build — cold-join floor)** | **1,000,000** | 2,976 | **103.214 MiB (`108,227,775 B`)** | **1,705.99** *(10.1× slower than ts-drp 3-page)* | **403.2** *(206.3 MiB V8 heap)* | None |
| **`Automerge` (1 msg/change — realistic chat)** | 10,000 | 11,127 | 0.317 MiB (`332,057 B`) | 833.11 | 187.5 | None |
| **`Automerge` (1 msg/change — realistic chat)** | 25,000 | 72,519 | 0.763 MiB (`800,197 B`) | 1,913.75 | 328.6 | None |
| **`Automerge` (1 msg/change — realistic chat)** | 50,000 | **TIMEOUT (`>70 s`)** | — | — | — | None |
| **`Automerge` (bulk-1000 batch — lower bound)** | 25,000 | 8,568 | 0.763 MiB (`800,038 B`) | 1,217.45 | 325.8 | None |
| **`Automerge` (bulk-1000 batch — lower bound)** | 50,000 | 28,838 | 1.444 MiB (`1,514,623 B`) | **2,530.86** | **570.5** | None |
| **`Automerge` (bulk-1000 batch — lower bound)** | 100,000 | **TIMEOUT (`>70 s`)** | *(~2.9 MiB projected)* | *(~5+ s projected)* | *(>1.1 GiB projected; >11 GiB @ 1M)* | None |

**Key Workload 4 Insight:**
- Because monolithic CRDT documents (`Yjs`, `Automerge`) have no native epoch archival / verified demand-paging boundary, a cold-joining peer **cannot even read the latest message or send a new message** until it downloads and hydrates the entire history (`103.214 MiB` / `1,706 ms` in `Yjs` at 1M messages; `Automerge` hits `2,531 ms` and `570.5 MiB` RSS at just `50,000` messages and cannot reach 1M within 60 s / 6 GiB).
- `ts-drp` decouples the **hot active epoch** (`0 bytes` of archive required to join and chat live) from **Merkle-committed immutable archive segments**, delivering **52.0× less download (`1.985 MiB` vs `103.214 MiB`)** and **10.1× lower latency (`169.16 ms` vs `1,705.99 ms`)** even when paging 3 full historical segments (newest, middle, oldest) with full Ed25519 + Merkle tamper verification!

---

## Workload 5 — 64-Writer Concurrent Convergence & Memory Scaling

### Part 5A — Unsigned Single-Process In-Memory 64-Writer Convergence (`Yjs` vs `Automerge`)
**Workload:** `64` independent peer documents issuing `10` rounds × `10` concurrent ops = **`6,400` concurrent writes** with intentional cell collisions across a shared 24×24 Grid (`576` keys), broadcasting every writer's round deltas to all `63` other peers (`40,320` remote peer sync deliveries), and verifying `SHA-256` state identity across all `64` peers (`uniqueDigests === 1`).

| Engine (Unsigned, In-Memory, 1 Process) | Converged (64/64) | Total Wall (ms) | Local Writes (ms) | Remote Sync Apply (ms) | Total Fan-Out Wire Bytes | Per-Peer Received (B) | Final Single-Peer Snap (B) | Process RSS (MiB) | Approx Heap / Peer (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`Yjs (gc: true)`** | `true` (1 digest) | **1,923.26** | 119.21 | 1,773.49 | **24,301,683** (`23.18 MiB`) | 379,714 | **87,333** | **307.38** | **3.39** |
| **`Yjs (gc: false)`** | `true` (1 digest) | 2,173.78 | 132.70 | 2,003.94 | 24,292,359 (`23.17 MiB`) | 379,568 | 370,519 | 340.02 | 3.80 |
| **`Automerge` (`3.5.0`)** | `true` (1 digest) | **128,261.24** *(66.7× slower)* | 5,314.20 | 122,946.63 | 173,868,723 (`165.81 MiB`) | 2,716,699 | 91,520 | **1,081.27** | 6.78 *(+WASM RSS)* |

### Part 5B — `ts-drp` R10 64-Writer Sharded Endurance Gate (`bac4533f7`, Same Box `bx_ra3rv9zc`)
**Explicit Scope Distinction:** `ts-drp`'s R10 gate is **NOT** an unsigned in-memory single-process loop; it is a full **8-OS-process, 64-writer crash-safe protocol endurance test** (`room-database` SQLite WAL `synchronous=FULL` per peer, Ed25519 signing/verification, `10` attested hard epoch compactions, `704` admitted moves, `80` offline cohort returns, `20` displaced recoveries, and `2` creator restarts):

| Metric (`ts-drp` R10 `room-database` on `bx_ra3rv9zc`) | Measured Value |
|---|---:|
| Writers / OS Processes / Completed Epochs | `64` writers / `8` OS processes / `10` epochs (`0` digest mismatches) |
| Total Wall Time / Per Epoch | `156.6 s` (`15.66 s / epoch`) |
| Creator Peak Owned / V8 Heap / RSS | `102.67 MiB` / `63.03 MiB` / `409.08 MiB` |
| Aggregate 8-Process Peak Owned / Heap / RSS | `974.30 MiB` / `579.95 MiB` / `3,486.33 MiB` (`~54.5 MiB` OS RSS/writer incl. SQLite + Node) |
| Total Live Pub Wire / 10-Epoch Snapshot Wire | `884,099 B` (`0.84 MiB`) pub / `23,529,298 B` (`22.44 MiB`) snapshots |
| Offline Cohort Returns / Displaced Recoveries / Creator Restarts | `80` / `20` / `2` (`100%` clean exits, `0` orphans) |

**Takeaway:** For pure unsigned in-memory 64-writer map fan-out, `Yjs` converges 6,400 concurrent writes in `1.92 s` (`66.7×` faster and `7.2×` less wire fan-out than `Automerge`'s `128.3 s` / `165.8 MiB`). `ts-drp`'s `156.6 s` R10 run performs fundamentally heavier production work (8 OS processes, crash-safe SQLite WAL commits, Ed25519 crypto, 10 attested epoch compactions, 80 offline reopens, and 2 creator restarts), yet keeps creator heap at just `63.03 MiB` (`102.67 MiB` owned) and total 10-epoch live+snapshot wire (`23.28 MiB`) practically identical to `Yjs`'s `23.18 MiB` fan-out!

---

## Workload 6 — Honest Architectural & Guarantee Comparison Matrix

| Dimension | `ts-drp` (`bac4533f7`) | `Yjs` (`13.6.33`) | `Automerge` (`3.5.0`) | Better Fit |
|---|---|---|---|---|
| **Rich-text / collaborative document editing ergonomics** | No built-in `Y.Text` / Peritext CRDT; targets deterministic state machines, games, chat, structured rooms | **Best-in-class** (`Y.Text`, `Y.XmlFragment`, TipTap / ProseMirror / CodeMirror / Monaco ecosystem) | **Strong** (Peritext rich-text marks, JSON doc API, Rust/JS/Swift) | **`Yjs` & `Automerge`** |
| **Raw unsigned in-memory op speed (Tier 1A)** | `74–103 µs` p50 (immutable canonical state + wire codec) | **`8–13 µs` p50** (`8–10×` faster than `ts-drp`) | `518–827 µs` p50 (`5–8×` slower than `ts-drp`) | **`Yjs`** |
| **Crash-safe persistent + cryptographically signed op latency (Tier 1B, SQLite WAL `FULL` + Ed25519)** | **`1.65 / 1.83 ms` p50** write-behind (`authorSequenceBlocks: 1`, `0` pre-send commits on `93.3%` moves) WITH full G1–G28 crash recovery, ACLs, lineage, receipts; strict `8.17 / 26.39 ms` | No built-in crypto/WAL. Minimal DIY log: `0.84–1.03 ms` strict / `0.044–0.047 ms` K=16 write-behind (flush `1.72–1.83 ms`), zero ACL/lineage/recovery | No built-in crypto/WAL. Minimal DIY log: `1.35–2.52 ms` strict / `0.576–0.910 ms` K=16 write-behind (flush `2.13–4.63 ms`), zero ACL/lineage/recovery | **DIY `Yjs` for minimal log speed; `ts-drp` for turnkey authenticated crash-safe rooms** |
| **Long-history / endless-world scaling (`100k` ops)** | **O(1) constant** via attested hard epoch compaction: `23.1 KiB` (`0.75 ms`) Grid, `14.8 KiB` (`1.84 ms`) Chat | Grid `gc:true` bloats `28.2×` (`986 KiB`, `97.8 ms`); Grid `gc:false` `4.44 MiB`; 1-writer Chat `gc:true` stays `28.9 KiB`, **but 8-writer interleaved Chat `gc:true` bloats to `361 KiB` & times out at `39k` ops (`35.5 s`)**; `gc:false` `13.33 MiB` (`26.7×` slower ops) | Linear history growth: Grid `1.80 MiB` (`1,556 ms`, `564 MiB` RSS); Chat `3.30 MiB` (`7,350 ms`, `1,598 MiB` RSS, `3.95×` op drift) | **`ts-drp` (decisive)** |
| **1,000,000-message chat cold join & pagination** | **`0 B` bootstrap** (instant live chat); **`1.985 MiB` (`0.2991%`)** Merkle-verified 3-page load in **`169.16 ms`**; `498.6 MiB` bounded RSS | Mandatory **`103.214 MiB`** download + **`1,705.99 ms`** hydrate (`403.2 MiB` RSS) before reading latest/sending; O(N²) 1-msg/tx build | Compact wire (`1.44 MiB` @ 50k), but `50k` load already takes **`2,531 ms` & `570.5 MiB` RSS**; 1M infeasible in 60 s / 6 GiB | **`ts-drp` (decisive)** |
| **128 Hz real-time ephemeral movement** | **`15.4 µs` p50** (binary 32 B, `125 B` wire), `0 B` doc growth, epoch/ACL authority-bound, DoS rate-limited, `0` sustained drops across live rollovers (`0.163 ms` paced; `14–15 ms` Chromium E2E) | `y-protocols` Awareness: **`7.5 µs` p50**, `92 B` wire, `0 B` doc growth (unsigned, no ACL/epoch binding). `Y.Map gc:false` bloats `+869 KiB` @ 10k poses | No built-in ephemeral channel; doc overwrite takes **`1,600 µs` p50** (`104×` slower) and bloats `+73.6 KiB` @ 10k poses | **`Yjs` Awareness (unsigned CPU); `ts-drp` (authenticated, ACL/rollover-bound 128 Hz)** |
| **Byzantine / equivocation resistance & multi-signer BFT** | **Built-in**: Ed25519 vertices, latched ACL v3, fail-closed equivocation/forged-QC refusal, live `3-of-4` BFT failover + mid-room `1-of-1→3-of-4`, `2-of-3`, `1-of-2` promotion & handoff | None (trusts all peers; any client can forge `clientID` or corrupt state) | None natively (hash DAG checks integrity, but no ACLs, signatures, equivocation refusal, or BFT quorum) | **`ts-drp` (only system)** |
| **Cryptographic archival key-erasure & blind Merkle verification** | **Built-in Phase 7c**: WebCrypto `AES-256-GCM` (`0.745 ms`/64 KiB) + blind Merkle verify (`0.127 ms`) + O(1) key erasure (`3.3 µs`) preserving `archiveRoot` & blind mirror repair | None built-in | None built-in (append-only history retains deleted data unless rewritten out-of-band) | **`ts-drp` (only system)** |
| **Formal verification** | **229 Quint/Apalache formal models** in CI (coverage, lint, bounded model checking for crash recovery, rollover, BFT, archive integrity, memory bounds) | Unit & randomized property/fuzz tests | Rust/JS unit & property tests + academic CRDT proofs | **`ts-drp` (protocol-level formal verification)** |

---

## Reproducibility & Hygiene Verification
- All benchmarks executed exclusively on cloud box **`bx_ra3rv9zc`** (`AMD EPYC 8 vCPU`, `15.62 GiB RAM`, `Node v22.23.4`, `~/int7` at `bac4533f7c0d730dbf1ee5acdb22da936767bf73`).
- `yjs@13.6.33`, `y-protocols@1.0.7`, `lib0@0.2.120`, and `@automerge/automerge@3.5.0` were installed exclusively in `/tmp/crdt-bench` and completely removed (`rm -rf /tmp/crdt-bench`) upon completion.
- Zero tracked repository files were modified locally or on `bx_ra3rv9zc` (`git diff --stat` empty).
- Box lock `~/chain.lock` (`track-9b-yjs-automerge`) was cleanly removed (`UNLOCKED_CLEAN`), leaving `bx_ra3rv9zc` warm and ready for coordinator wrap-up.
