> [!WARNING]
> This repository is a fork of Topology's original `ts-drp`, restructured around the Protocol v3 local-first architecture.

# Overview

`ts-drp` is the TypeScript implementation of Distributed Real-Time Programs (DRP) — a local-first, Byzantine-authenticated decentralized protocol for real-time collaborative applications built on libp2p and WebRTC.

Unlike unsigned CRDT libraries, every DRP room binds edits, membership, and ephemeral presence to cryptographically signed epoch anchors and deterministic blueprints. Hard epoch compaction eliminates tombstones at every epoch boundary (`O(1)` live state regardless of room lifetime), while cold history moves to content-addressed, Merkle-verified archives.

## Live Browser Demos & API Docs

Try the hosted peer-to-peer demos directly in your browser on GitHub Pages — zero install, zero central application server, `crossOriginIsolated: false`:

- **Live Demo Launcher:** [https://faolain.github.io/ts-drp-1/examples/](https://faolain.github.io/ts-drp-1/examples/)
- **TypeDoc API Reference:** [https://faolain.github.io/ts-drp-1/](https://faolain.github.io/ts-drp-1/)

| Live Demo                                                                        | Focus                                                                                                                                                | Source                                                 |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| [Rich-Text Editor](https://faolain.github.io/ts-drp-1/examples/richtext-editor/) | Collaborative rich text (`v3-richtext.v1`), 7 Peritext marks, `v4` cursors, `opfs-sqlite-strict`, zero-tombstone compaction, failover, 7a/7c erasure | [`examples/richtext-editor`](examples/richtext-editor) |
| [Three.js 3D Arena](https://faolain.github.io/ts-drp-1/examples/threejs-arena/)  | 3D WebGL multiplayer arena, `60–128 Hz` ephemeral poses, 3D spatial AOI, Reserved Sequence Blocks, live host failover                                | [`examples/threejs-arena`](examples/threejs-arena)     |
| [Grid](https://faolain.github.io/ts-drp-1/examples/grid/)                        | Shared 2D presence plane on modular WebRTC v3 rooms                                                                                                  | [`examples/grid`](examples/grid)                       |
| [Canvas](https://faolain.github.io/ts-drp-1/examples/canvas/)                    | Collaborative pixel canvas with authenticated room invites                                                                                           | [`examples/canvas`](examples/canvas)                   |
| [Chat](https://faolain.github.io/ts-drp-1/examples/chat/)                        | Encrypted peer-to-peer room chat with archival scrollback and key erasure                                                                            | [`examples/chat`](examples/chat)                       |

> [!NOTE] > **Public-infrastructure cold discovery:** The hosted GitHub Pages demos set `VITE_BOOTSTRAP_PEERS=""` and rely on public Nostr relays (`wss://nos.lol`, `wss://relay.damus.io`) plus `delegated-ipfs.dev`, so initial cold discovery typically takes **10–30 s**. Self-hosters can configure `VITE_BOOTSTRAP_PEERS` with a dedicated libp2p relay (keeping public Nostr as fallback) to cut initial join time to **~1–2 s**. See [docs/DEPLOYING.md](docs/DEPLOYING.md#infra-independent-discovery-via-nostr) for deployment details.

## Key Capabilities (Wave 1–3)

- **Zero-COOP/COEP Browser Durability (`opfs-sqlite-strict`):** DedicatedWorker SQLite-WASM (`opfs-sahpool`) backed by OS-level exclusive `FileSystemSyncAccessHandle` locks and `synchronous=FULL` durability — runs on ordinary static hosts with `crossOriginIsolated: false` and falls back to `idb-strict` outside workers.
- **Zero-Tombstone Collaborative Rich-Text (`v3-richtext.v1`):** Epoch-compacted YATA/RGA + all 7 Peritext mark types (`bold`, `italic`, `underline`, `strike`, `code`, `link`, `comment`), with structural ProseMirror/TipTap, CodeMirror 6, and compact cursor adapters in [`packages/blueprints`](packages/blueprints).
- **Compact Authenticated Ephemeral Streaming (`@ts-drp/ephemeral` `v4`):** Epoch- and ACL-bound unreliable WebRTC channels carrying `54–63 B` live rich-text cursors and `81 B` 128 Hz 3D poses with DoS rate limiting and zero-drop rollover rebinding.
- **256-Writer Proof-Cap Scaling:** Binary ACL v4, compact frontiers, columnar snapshots v2, and `SV v2` (`124–325 B` sync frames across 64–256 writers) keep 256 concurrent writers under the `1.25 MiB` ordinary proof cap (`1.168 MiB`).
- **Merkle-Verified Columnar Archival & Erasure (Phase 7a/7b/7c):** `drp-columnar-v1` v2 splits compressed content from signatures (`9.25×` smaller 1M-message archives, `60×` less wire for content-only scrollback, `0 B` cold-join bootstrap) with compress-before-AEAD AES-256-GCM encryption and `3.7 µs` irreversible per-epoch DEK erasure.
- **Live Host Migration (Phase 5):** Seamless topology upgrades (`+ Backup 1/2`, `2/3 Quorum`, `3/4 BFT`, `Handoff 1/1`) for the co-host group, through the page's debug API; the Arena shows no buttons for them. Only the creator can close a room's epochs, so while the creator is away the room can only be viewed; it goes on by itself when the creator returns.

Full apples-to-apples measurements (including `Yjs@13.6.33` and `@automerge/automerge@3.5.0` comparisons across Grid, Chat, 128 Hz poses, 1M-message cold join, 256-writer sync, 10k-edit rich-text, and real-browser 30-epoch worker gates) live in [docs/production-hardening/benchmarks-c21/README.md](docs/production-hardening/benchmarks-c21/README.md).

# Specifications & Architecture

- Protocol specifications: [drp-tech/specs](https://github.com/drp-tech/specs)
- Deployment, modular WebRTC, OPFS storage, archival mirrors, and scaling recipes: [docs/DEPLOYING.md](docs/DEPLOYING.md)
- Cross-browser testing contracts: [docs/cross-browser-testing.md](docs/cross-browser-testing.md)
- Real-time latency engineering log & decision registry: [docs/realtime-latency/README.md](docs/realtime-latency/README.md)

# Monorepo Layout

Workspace packages live under [`packages/`](packages) (core protocol v3, canonical codec, compaction/archival, ephemeral channels, blueprints, keychain, libp2p network/node, room-worker, and Node/browser storage backends).

Playable browser and Node demos live under [`examples/`](examples):

- [`examples/richtext-editor`](examples/richtext-editor) — flagship collaborative rich-text editor (`v3-richtext.v1`, `v4` cursors, `N → 0` tombstone compaction, `opfs-sqlite-strict`, host failover, Phase 7a/7c history & erasure): `pnpm --filter ts-drp-example-richtext-editor demo`
- [`examples/threejs-arena`](examples/threejs-arena) — 3D WebGL multiplayer arena (`60–128 Hz` ephemeral poses, Reserved Sequence Blocks, live host failover): `pnpm --filter ts-drp-example-threejs-arena demo`
- [`examples/grid`](examples/grid), [`examples/canvas`](examples/canvas), [`examples/chat`](examples/chat) — modular WebRTC v3 room reference apps

# Usage

```bash
pnpm install
```

`postinstall` verifies native dependencies, checks workspace cycles, and builds workspace packages. Run `pnpm -r build` to build all packages and Vite example bundles, and `pnpm typecheck` to typecheck the workspace.

## Workspace checks

Use Node 22.18+ on the Node 22 line. Run these commands from the repository root after `pnpm install`.

Package builds, watch scripts, prepack steps and declaration audits use native TypeScript 7.0.2 through `pnpm exec drp-tsc`. The root `pnpm typecheck` runs the same compiler across the workspace, including protocol-v3 and blueprints.

| Command                                                                             | Scope                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`                                                                    | Check workspace projects and nested type audits. Pass `--jobs=2` to limit concurrency. `pnpm typecheck:fast` is an alias.                                                                             |
| `pnpm lint:fast`                                                                    | Run Oxlint on tracked JS and TS sources. Use `pnpm lint:fast packages/node` to narrow the Git pathspec. Stage new files to include them.                                                              |
| `pnpm typecheck:compare-emit`                                                       | Compare isolated compiler outputs for canonical, errors, types, utils and node. Fail on a build failure or a changed declaration entry point. Report other declaration and JS differences for review. |
| `pnpm native-api:compare`                                                           | After building packages, compare TypeScript 6 with the 7.1 release candidate on syntax, semantic diagnostics, exports and transpilation. See the [pilot scope](scripts/native-api/ast.md).            |
| `pnpm --silent benchmark:toolchain --package protocol-v3 --suite compiler --runs 3` | Measure cold builds, unchanged rebuilds and typechecks on macOS or Linux. Use `--suite lint` to time both linters on the same package sources.                                                        |

Keep running `pnpm lint` and `pnpm typecheck` before submitting. The Oxlint subset omits typed promise checks, formatting, documentation and full import resolution. It recognizes reducer names while ESLint verifies the actual manifest bindings. Lint timings therefore compare different levels of coverage.

At the workspace root, `pnpm exec tsc` and `import "typescript"` resolve to TypeScript 6.0.3 for compiler API consumers, typed linting and comparison runs. The private `scripts/native-api` workspace installs TypeScript 7.1.1-rc as a development dependency. Only the pilot commands select this compiler. To compare stable compiler performance with the same scheduler, run `pnpm typecheck --legacy` with the same job count. Both modes use temporary build information and leave package outputs untouched.

New blueprint builds use parser 8.74.0 and TypeScript 6.0.3. The publisher records the parser version and the v3 lint contract digest in each new evidence record. Released catalogs keep their original evidence and receipts. Loading a published blueprint uses the compiled artifact and requires no TypeScript compiler.

# Testing

[Game integration tests](docs/game-replay.md) cover live Crimson co-op simulation, input latency during rollovers and a playable two-browser chess match with crash recovery.

Cross-browser expectations, WebRTC evidence, and test-lifecycle constraints are documented in [docs/cross-browser-testing.md](docs/cross-browser-testing.md).

```bash
pnpm test                                              # Vitest unit & integration suites
pnpm e2e-test                                          # CI-gated modular Grid E2E (local fixtures)
pnpm --filter ts-drp-example-richtext-editor e2e       # Live Rich-Text Editor E2E (Chromium, OPFS, failover, 7a/7c)
pnpm --filter ts-drp-example-threejs-arena e2e         # Three.js 3D Arena WebGL E2E
```

### Opt-In Public-Infrastructure Runs

The commands below send traffic to third-party public infrastructure (public Nostr relays `wss://relay.damus.io`, `wss://nos.lol` and/or public delegated routing `delegated-ipfs.dev`), are **not** CI gates, and are inherently flakier than local-fixture runs. See [docs/DEPLOYING.md](docs/DEPLOYING.md#infra-independent-discovery-via-nostr) for the full discovery/connectivity model and `VITE_*` overrides.

```bash
pnpm e2e-test:public-infra     # public Nostr discovery + local relays (Chromium/Firefox/WebKit)
pnpm e2e-test:fully-public     # two browsers fully public: Nostr discovery + public AutoTLS relays
pnpm test:public-relay-live    # Node reserves a real public Circuit Relay v2 (~2-5 s)
pnpm test:public-convergence   # two Nodes converge over public Nostr + public relay (~6-12 s)
```

# Known Issues

- Peers behind strict VPNs or symmetric NATs without operator-configured TURN (`network_config.webrtc.ice_servers`, or `VITE_ICE_SERVERS` in the example apps) cannot connect directly, and rooms do not work over a relayed connection: the example apps then say so. See [When a TURN server is needed](docs/DEPLOYING.md#when-a-turn-server-is-needed).
- Firefox `opfs-sqlite-strict` `member-install` I/O fsync spikes can still cause occasional >5 s rollover windows on heavy Grid workloads while preserving 100% conservation and zero errors (see [benchmarks-c21](docs/production-hardening/benchmarks-c21/README.md)).
