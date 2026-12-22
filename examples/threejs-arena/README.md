# ts-drp v3 — Three.js 3D Multiplayer P2P Arena

A real-world, peer-to-peer **Three.js 3D multiplayer arena** running directly on the shipped **`ts-drp` v3 golden-path stack** with zero mocks and zero centralized game server.

## What It Demonstrates

1. **60–128 Hz Unsaved Ephemeral 3D Movement, Aim & Pulse Tracers (`@ts-drp/ephemeral` + `@ts-drp/example-v3-room` + `@ts-drp/room-worker`):**
   - Local player 3D pose frames (42 bytes: position, velocity, yaw/pitch aim, grounded/sprint flags) stream over `unreliable-sequenced` WebRTC DataChannels (`ordered: false, maxRetransmits: 0`) through the zero-copy `@ts-drp/room-worker` ephemeral proxy.
   - Instant 3D laser pulse tracers + impact sparks (46 bytes) stream over `unreliable-unordered`.
   - `createV3RoomEphemeralManager` automatically reconciles across Creator epoch rollovers and Member successor installs with zero frame dropouts.
2. **Saved Durable 3D World Building (`v3-room` + `authorSequenceBlocks: 1` + IndexedDB):**
   - Every 3D voxel block/beacon placement (`placeBlock`) is cryptographically signed and replicated across peers using Grid's governed `zone-state` blueprint and single-database IndexedDB room persistence (`roomRetention: true`).
   - Enables **Reserved Sequence Blocks (`authorSequenceBlocks: 1`)** + `writeBehindOperationActions: ["placeBlock"]` for ~1 ms local write-behind block placement, plus on-demand Creator **Epoch Rollover** (`Rollover Epoch` button).
3. **Worker-Hosted P2P Node & Modular Discovery (`@ts-drp/room-worker` + `@ts-drp/example-browser-network`):**
   - The `DRPNode`, libp2p/WebRTC transport, IndexedDB room storage, and v3 protocol engine run inside a dedicated Web Worker, keeping the main thread free for 60 FPS Three.js WebGL rendering (`?mainThread` opts out).

## 3D Spatial AOI

Use **Enabled** and the **Radius** slider to choose which avatars you receive. The default sphere admits peers within 12 units and keeps them until they exceed 13.5 units. Press **O** or check **Dome** to see the sphere and both ground rings. Beams crossing the outer sphere still arrive when their shooter is outside.

Each peer advertises a 41-byte sequenced subscription on movement, settings changes, joins, epoch changes and once per second. Missing or expired subscriptions (five seconds) fall back to full delivery. The HUD counts suppressed per-recipient packets and payload bytes, excluding transport overhead and subscription traffic. Sent counts measure submissions to the ephemeral proxy, which can coalesce or drop unreliable frames.

Run `pnpm exec vitest run examples/threejs-arena/src --coverage.enabled=false` from the repository root for the codec and grid tests. Run `pnpm --filter ts-drp-example-threejs-arena e2e` for real Chromium tests including AOI in both worker and `?mainThread` modes.

## Quickstart (One Command)

From the repository root:

```bash
pnpm --filter ts-drp-example-threejs-arena demo
```

This launches the local rendezvous/routing fixture server, two Circuit Relay v2 relays, and Vite at **`http://127.0.0.1:4182`**.

### Play With Two Browser Tabs

1. Open **`http://127.0.0.1:4182`** in **Tab 1 (Creator)** and **Tab 2 (Member)**.
2. Wait for both tabs to show **P2P Ready**.
3. In **Tab 2 (Member)**: click **Copy** next to **Your Enrollment**.
4. In **Tab 1 (Creator)**: paste Member's Enrollment into **Create Arena**, click **Create**, then click **Copy Invite**.
5. In **Tab 2 (Member)**: paste the Invite into **Join Arena** and click **Join**.

## Controls

| Input                               | Action                                                           |
| ----------------------------------- | ---------------------------------------------------------------- |
| `W` `A` `S` `D` / Arrow keys        | Move around the 24×24 arena                                      |
| `Shift`                             | Sprint                                                           |
| `Space`                             | Jump                                                             |
| Mouse Drag or `Q` / `E`             | Rotate camera & avatar aim (`yaw` / `pitch`)                     |
| Left-Click or `B`                   | Place / stack durable 3D voxel block (`authorSequenceBlocks: 1`) |
| `Shift + Left-Click` or `X`         | Clear durable 3D voxel block                                     |
| Right-Click or `F`                  | Fire instant 3D ephemeral pulse beam + spark burst               |
| `1` – `5`                           | Select block style (Cyan, Amber, Prism, Emerald, Beacon Spire)   |
| `V`                                 | Toggle 3rd-Person Chase / Top-Angled Overview camera             |
| **Rollover Epoch** button (Creator) | Seal & advance the room epoch live while streaming 3D poses      |

## Running Unit Tests & 2-Peer Playwright E2E

```bash
# Unit tests (3D binary codec, voxel block mapping, remote avatar interpolation)
pnpm exec vitest run examples/threejs-arena/src/arena-codec.test.ts

# Real 2-peer Chromium WebGL Playwright E2E (movement, pulse, durable blocks, epoch rollover)
pnpm --filter ts-drp-example-threejs-arena e2e
```
