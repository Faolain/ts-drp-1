# Live Collaborative Rich-Text Editor (`examples/richtext-editor`)

Flagship browser demo exercising `ts-drp`'s Wave 1–3 stack end to end over real WebRTC/libp2p transport with zero mocks:

- **Zero-Tombstone Rich-Text (`v3-richtext.v1`):** YATA/RGA text + all 7 Peritext mark types (`bold`, `italic`, `underline`, `strike`, `code`, `link`, `comment`), ProseMirror step bridge, and live hard epoch compaction (`Tombstones N → 0`).
- **Compact Authenticated Cursors (`@ts-drp/ephemeral` `wireVersion: 4`):** Live remote carets, selection highlights, and peer badges carried in `47–56 B` (`<= 73 B`) frames with YATA anchor tags.
- **Zero-COOP/COEP Browser Storage (`opfs-sqlite-strict`):** DedicatedWorker SQLite-WASM (`opfs-sahpool`) with automatic `idb-strict` fallback outside workers.
- **Live Host Migration (Phase 5):** `+ Backup (1/2)`, `2/3 Quorum`, `3/4 BFT`, and `Handoff (1/1)` with automatic failover when the Creator tab closes.
- **Encrypted Columnar Version History & Erasure (Phase 7a/7c):** Closed epochs archived as `drp-columnar-v1` v2 AES-256-GCM segments committed to an RFC 9162 Merkle tree, with content-only inspection and irreversible DEK key erasure.

## Run Locally

```bash
pnpm --filter ts-drp-example-richtext-editor demo
```

Open `http://127.0.0.1:4183` in two browser tabs, enroll Tab 2 in Tab 1, and collaborate live.

## Run Real-Browser Playwright E2E

```bash
pnpm --filter ts-drp-example-richtext-editor e2e
```
