# Deploying the modular DRP network (and running a grid demo)

This guide explains what it takes to run DRP's **modular network architecture**
(PRD 001) in practice — from a one‑command local WebRTC demo to a real
shareable deployment — and answers the common questions: do I have to run my
own nodes, is there a reputation system, can I still run an all‑in‑one node,
and how does the peer‑to‑peer WebRTC actually work.

## The mental model

Before PRD 001, "the network" was two hard‑coded seed multiaddrs compiled into
`@ts-drp/network`: you deployed nothing and every peer dialed the same seeds.
That is a single point of failure and a single trust/scoring authority.

After PRD 001 there is **no built‑in network**. A peer must be _told_ where to
find others. Deploying therefore means **you run the discovery + relay
infrastructure**, and clients (e.g. the grid web app) are configured to point at
it. The trade: you lose "zero infrastructure," you gain "survives loss or
compromise of any one operator, registry, router, relay, region, DNS provider or
anchor," and no fixed seed is privileged.

The pieces you can deploy:

| Piece                                     | What it is                                                                         | Package / artifact                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **Rendezvous registry**                   | HTTP service where peers publish signed, expiring records and others discover them | `@ts-drp/rendezvous` (`service.ts`, a `node:http` server)        |
| **Circuit Relay v2 relay**                | Relays a first connection between two browsers and brokers the WebRTC hole‑punch   | a `DRPNode` with `relay_service.enabled: true`                   |
| **Delegated routing endpoint** (optional) | Routing V1 endpoint that tells browsers which relays exist                         | any Routing V1 server; the demo co‑locates one with the registry |
| **Membership**                            | Who is allowed to join (invite token or allowlist)                                 | `@ts-drp/membership`                                             |
| **The client**                            | The grid web app (or your own app)                                                 | `examples/grid`, configured via `VITE_*`                         |

Clients — the people playing the grid — run **nothing**; browsers are pure
clients (they cannot host a DHT or a relay). You (the operator) run the
registries and relays.

---

## How browser‑to‑browser WebRTC actually works

Two **browsers** can never connect with zero infrastructure — this is a property
of browsers, not of DRP. A browser has no public IP, no listening socket, and no
way to exchange WebRTC SDP/ICE with a stranger. So a browser↔browser WebRTC
connection **always needs a broker for the initial signaling**. In libp2p that
broker is a **Circuit Relay v2 relay** together with **DCUtR** (Direct Connection
Upgrade through Relay):

1. Both browsers reserve a slot on a relay and get a `/p2p-circuit` address.
2. They reach each other **through** the relay first.
3. DCUtR runs over that relayed link to coordinate a **hole‑punch**.
4. If it succeeds → they hold a **direct WebRTC** connection and the relay leaves
   the data path. If the NAT/firewall is hostile → they stay relayed, and a
   **room does not work**: rooms do not run over a relayed connection, which the
   relay cuts after 2 minutes or 128 KB. Then you need a
   [TURN server](#when-a-turn-server-is-needed).

So the relay is a **matchmaker, not a replacement for the direct connection**:
your game traffic is direct WebRTC. "A relay is involved" is not the
same as "not WebRTC." The grid's E2E asserts exactly this
(`hasDirectWebRtc || hasRelayedPath`); in a permissive network it is direct
WebRTC, and it stays relayed, without a working room, where hole‑punching cannot work
(including some headless CI environments).

> **What does NOT give you WebRTC:** the legacy _single fixed seed_ setup. Phase 7
> removed the bootstrap's GossipSub privilege, so two browsers behind one seed no
> longer discover each other for a direct dial — they only sync because GossipSub
> gossip propagates _through_ the seed's pub/sub. Their grid state converges, but
> there is no direct connection and no WebRTC. Use the modular path (below) for
> the peer‑to‑peer WebRTC experience.

---

## Tier 1 — One‑command local WebRTC demo

The fastest way to see it work, on one machine, with real WebRTC between two
browser windows:

```bash
pnpm install                      # once
pnpm --filter ts-drp-example-grid demo
```

This stands up, on a single host, the whole modular stack with **no fixed
bootstrap seeds**: two rendezvous registries + a delegated‑routing endpoint
(co‑located in one small server) and two operator‑diverse Circuit Relay v2
relays, then serves the grid in modular mode. When it prints the URL, open

```
http://127.0.0.1:4174
```

in **two** browser windows. Click **CREATE** in one, copy the grid id, paste it
into **GRID ID** in the other and click **JOIN**. Move with `W`/`A`/`S`/`D`. The
two peers discover each other through rendezvous, connect through a relay, and
upgrade to direct WebRTC where the environment allows. Ctrl+C stops everything.

This is exactly the stack the modular E2E (`pnpm e2e-test`) exercises, run
interactively. It uses local‑fixture allowances (loopback / plaintext WebSocket)
that are **demo‑only** and never emitted by a production config.

### Infra-independent discovery via Nostr

The Nostr profile replaces the HTTP registry with an open-admission Nostr
rendezvous transport while retaining local delegated routing and two
operator-diverse relays for browser connectivity:

```bash
pnpm --filter ts-drp-example-grid demo:public-infra
```

By default it starts the local Nostr fixture. To exercise best-effort public
discovery, override the relay list; the demo then drops the local Nostr fixture:

```bash
VITE_NOSTR_RELAYS="wss://relay.damus.io,wss://nos.lol" \
  pnpm --filter ts-drp-example-grid demo:public-infra
```

For a deployed grid, set the same variable during the build and omit the local
fixture processes. Live public operation is operator-gated and best-effort:
public relays are open-admission, untrusted transport, and DRP signatures are the
authority. Nostr supplies discovery, not connectivity; browsers still need a
real WebRTC/relay path.

#### Fully public — no local infrastructure at all

To play the grid over **only** public infrastructure — discovery via public Nostr
**and** connectivity via a public relay auto-discovered through public delegated
routing (`delegated-ipfs.dev` → AutoTLS relays), with **no DRP-operated infra**:

```bash
pnpm --filter ts-drp-example-grid demo:fully-public
```

Open the printed `http://127.0.0.1:4174` in two windows and play as above. First
connection takes ~10–30s (relay reservation → Nostr publish → discovery → WebRTC
upgrade) and it is the **flakiest** path — it depends on live third-party Nostr
relays and _ephemeral_ AutoTLS relays, so refresh and retry if a run stalls. This
is the same topology the `pnpm e2e-test:fully-public` E2E asserts. All defaults
(`VITE_NOSTR_RELAYS`, `VITE_ROUTING_ENDPOINTS`, `VITE_RENDEZVOUS_NAMESPACE`) are
env-overridable.

This path is proven end to end: the `grid-public-infra` Playwright E2E has two
real browsers discover each other over Nostr (no HTTP registry) and converge grid
state, across **Chromium, Firefox, and WebKit**, both against the local fixture and
against **real public relays** (`relay.damus.io`, `nos.lol`):

```bash
# All three engines, local fixture:
GRID_E2E_BROWSERS=chromium,firefox,webkit \
  pnpm exec playwright test --config examples/grid/playwright.public-infra.config.ts

# Against real public relays (use a unique namespace to isolate the run):
VITE_NOSTR_RELAYS="wss://relay.damus.io,wss://nos.lol" \
  VITE_RENDEZVOUS_NAMESPACE="drp-network:v1:<unique-base64url>" \
  GRID_E2E_BROWSERS=chromium,firefox,webkit \
  pnpm exec playwright test --config examples/grid/playwright.public-infra.config.ts
```

#### The connectivity half: why you still operate a relay

Discovery runs on public infrastructure trivially because a Nostr relay is
open — anyone can post and read. The **connectivity** half (a Circuit Relay v2
node that brokers the browsers' first contact and WebRTC upgrade) is not so easy
to source publicly. A browser-usable public relay must, at the same time: (1)
expose a browser-reachable transport with a **valid** certificate
(`/wss`, `/webtransport`, or `/webrtc-direct`); (2) run an **open HOP** service
that actually **grants a reservation** to an arbitrary peer; and (3) have a
stable, known Peer ID.

A bounded survey (2026-07) found two distinct tiers:

| Candidate tier                                                | Browser-reachable (valid cert)?                                                              | Grants reservation?                                                          |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| The `*.bootstrap.libp2p.io` IPFS nodes (canonical/static)     | Yes — valid Let's Encrypt WSS, advertise `/libp2p/circuit/relay/0.2.0/hop`                   | **No** — `RESERVE` returns `STATUS=200` (`RESERVATION_REFUSED`) to strangers |
| DHT-discovered **AutoTLS `*.libp2p.direct`** relays (dynamic) | Yes — AutoTLS-issued valid cert over `/tls/ws` (some also `/webrtc-direct`, `/webtransport`) | **Yes** — verified live reservations with DRP's pinned libp2p stack          |

So the canonical IPFS bootstrap nodes are **discovery seeds, not relays** — they
advertise HOP but refuse reservations to strangers (a deliberate policy). But the
_dynamic_ tier does exist: walking the Amino DHT (AutoRelay-style) surfaces
ephemeral AutoTLS relays that **do** grant browser-usable reservations. This is
exactly the shape of DRP's **overflow** relay tier — surfaced today by the warm
`ConnectedHopRelaySource` (`node-connected-hop`) and `DhtRelayProviderSource`
(`public-dht`); browsers use delegated routing — gated behind an operator-diversity
threshold. Evidence:
`specs/public-only-bootstrap/reviews/phase-04.md` (canonical refuse) and
`phase-05.md` (dynamic grant).

**A browser can reach a granting public relay too — verified live (2026-07).** An
earlier assumption that browsers cannot source public relays (because they use
delegated routing, not the DHT walk) was **wrong**. In a real Chromium run against
public infra: (1) **delegated routing** — `delegated-ipfs.dev/routing/v1` returned
AutoTLS `*.libp2p.direct` `/tls/ws` relays and DRP's own `RelayPolicy` reserved one
(`reservationStatus:100`, `status:"reserved"`); and (2) **native harvest** — fed the
canonical `*.bootstrap.libp2p.io` wss bootstrappers, the browser saw
`RESERVATION_REFUSED` from the canonical nodes (as expected) but an AutoTLS relay
**granted** ~1.3s after boot. **Full two-browser fully-public convergence is now
demonstrated** (`pnpm e2e-test:fully-public`, ~18s): two browsers discover over
public Nostr, reserve a real public relay via public delegated routing, connect,
and sync a grid object — no DRP-operated infra. Getting there fixed a real bug:
DRP published its raw unbounded `getMultiaddrs()`, so a many-addressed public
AutoTLS relay exceeded the record's 8-address limit and the whole record was
rejected on every refresh (registration failed forever); the published set is now
bounded and prioritized (the browser's `/p2p-circuit/webrtc` dial path always
survives the cap), an invalid namespace fails fast at start, the
`rendezvous-registration` event surfaces the validation code, and the grid public
profile uses a WAN-appropriate `per_candidate_deadline_ms`. The run is opt-in and
flaky (live third-party Nostr + ephemeral AutoTLS relays), not a CI gate.

**The DRP node overflow tier is wired and works** (see `phase-08.md`). An earlier
cold `getClosestPeers` DHT-walk source (`NodeRoutingClosestPeersSource`) was
throttled to **0** candidates by DRP's conservative public Amino tuning
(`createAminoHostExtensions`: `alpha:1` + `disjointPaths:1`, single-path
one-at-a-time queries that never converged within `NodeRouting`'s guard even at a
60 s deadline — phase-06). Because that Amino config is _shared_ with production
rendezvous-anchor queries, relaxing it was a resource tradeoff rather than a free
flip. Rather than pay that, the cold walk was **removed** and replaced by **warm
discovery**: `ConnectedHopRelaySource` harvests already-connected peers whose
Identify advertises `/libp2p/circuit/relay/0.2.0/hop` — no DHT walk at all — which
reserved a live public relay in **~3.6 s** at DRP's exact `alpha:1`/`clientMode:true`
config. (`NodeRouting.getClosestPeers` survives as a general DHT primitive.)
Regardless, these dynamic relays are **ephemeral** (they churn, fill reservation
pools, impose limits) and **untrusted** (could be an attacker's node), so they are
best-effort **overflow only**: run **≥2 relays you (or a willing partner)
operate** as the dependable, operator-diverse floor. (Routing that _finds_ relays can
already use public delegated routing, e.g. `https://delegated-ipfs.dev/routing/v1/`.)

---

## Tier 2 — A real, shareable modular deployment

To let people on the internet play, the same pieces need **public** addresses.
Minimum viable:

1. **1–2 rendezvous registries** (`@ts-drp/rendezvous` service) behind HTTPS.
   Browsers require plaintext only for a loopback fixture; production must be
   HTTPS. Two independent registries give you the "survive one registry down"
   property; one is enough to function.
   The registry limits each visitor by network address. Behind a reverse proxy
   all visitors have the proxy's address and would share one visitor's limits
   (30 lookups a minute), so pass `clientAddress` to `createRegistryHttpService`
   and return the address from the header that your proxy writes. Do not use a
   header that a visitor can set.
2. **1–2 relays** — `DRPNode`s with `relay_service.enabled`, reachable by
   browsers over **WSS/TLS** (browsers cannot use raw TCP or `webrtc-direct`
   listeners). Put them on different hosts/operators for operator diversity.
3. **Relay discovery** — how a browser finds the relays. Options, cheapest ops
   first:
   - **`registry_relay_records`** — relays publish themselves to the registry
     under `drp-relays:v1:<network>`; browsers read relays from the same registry
     they already use. No separate routing service.
   - **`configured_fallback`** — a signed relay list baked into the client config
     (the "owned relay floor"). No routing service, but you must sign the relay
     records.
   - **`delegated_closest_peers`** — a Routing V1 endpoint advertises the relays
     (what the demo uses). Needs a routing service.
4. **A membership invite** — the grid uses invite admission. An invite is a
   shared bearer token (≥16 chars, `InviteVerifier`). Put the same token on the
   registries (admission) and in the client (`VITE_MEMBERSHIP_INVITE`). For real
   deployments prefer per‑use or allowlist admission over a single shared secret.
5. **The grid, built as a static site**, pointed at your endpoints:

```bash
VITE_NETWORK_MODE=modular \
VITE_RENDEZVOUS_ENDPOINTS="https://reg-a.example/rz,https://reg-b.example/rz" \
VITE_ROUTING_ENDPOINTS="https://route-a.example/,https://route-b.example/" \
VITE_RELAY_OPERATOR_GROUPS="<relayPeerA>=op-a,<relayPeerB>=op-b" \
VITE_MEMBERSHIP_INVITE="<your-invite-token>" \
  pnpm --filter ts-drp-example-grid build
```

Users open the site and play. They run nothing; browsers cold‑start, discover a
peer through a registry, reserve a relay, connect, and upgrade to direct WebRTC
where the network permits.

The grid app config is assembled by `examples/grid/src/network-config.ts`
(`buildModularNetworkConfig`) from these `VITE_*` vars, and wired in
`examples/grid/src/index.ts` via `@ts-drp/rendezvous`, `@ts-drp/relay-policy`
and `@ts-drp/control-plane`.

---

## Tier 3 — Production resilience (operator‑gated, tracked as OPEN)

`PRD/002-phase-0-policy.md` marks the full production posture as the
operator‑gated deployment‑half that is **not done in code**: ≥3 independent
registry operators, ≥2 permitted delegated‑routing endpoints, operator‑diverse
owned relays in separate failure domains, the full Chromium/Firefox/WebKit +
Node‑publisher acceptance matrix, and public‑campaign sign‑off. That is what
makes the network survive losing any one operator — it needs real operations,
not more code. Public features stay disabled wherever campaign evidence is
insufficient.

---

## Can I still run an all‑in‑one node like before?

Yes — two ways, and one of them keeps WebRTC:

- **Legacy seed+relay (simple, no WebRTC between browsers).** Run one `DRPNode`
  with `seed: true` + `relay_service.enabled` (see `configs/network-spike-relay.json`)
  and point the app at it with `VITE_BOOTSTRAP_PEERS`. The app still supports
  this for a quick two‑window loop. Post‑Phase‑7, two browsers behind one seed
  sync **through** the seed's pub/sub rather than connecting directly — good for
  "quick and simple," not for showing off WebRTC.
- **Co‑located modular (all‑in‑one AND WebRTC).** Run the registry and a relay as
  two processes on **one** host (exactly what `pnpm --filter ts-drp-example-grid
demo` does). Browsers discover via the registry, connect via the relay, and
  upgrade to direct WebRTC. This is "all‑in‑one" from an ops standpoint — one
  machine — while still giving the peer‑to‑peer experience. The only difference
  from "before" is you run _registry + relay_ instead of _one privileged seed_.

---

## Reputation / GossipSub node scoring

There is **no persistent, global reputation system**, by design.

- **GossipSub v1.1 peer scoring** is **per‑session and ephemeral**: mesh time,
  first‑message delivery, invalid‑message and behaviour penalties, IP‑colocation
  (now configurable), and score thresholds (gossip / publish / graylist /
  accept‑PX). Nothing is remembered across restarts.
- **Phase 7** removed the old permanent "bootstrap = 1000" application score. In
  its place is an **optional, bounded, revocable, authenticated‑only** observed‑
  behaviour reward that only activates if you inject an
  `AuthenticatedPeerBehaviorProvider`. By default every peer's app‑score is 0 and
  the mesh relies purely on native v1.1 scoring.
- **Relay operator diversity** uses evidence‑derived `operatorGroup` (from
  verified evidence, never the advertisement) — that governs _relay selection_,
  not gossip reputation.
- **Membership** (invite / allowlist) decides _who is allowed in_; that is
  authorization, kept strictly separate from scoring (Invariant 1: routing and
  scoring never decide authorization).

A durable, cross‑session reputation system is not built; the observed‑behaviour
seam is where one could be added later.

---

## Do I need to run my own nodes?

- **To host a demo people can play:** yes — you run the registry(ies) + relay(s).
  That is the minimum "owned floor." There is no fixed _seed_ in the old coupled
  sense, but you do host discovery + relay.
- **Players:** no — they just open the browser app.
- **Minimum for a working WebRTC demo:** one host running a registry + a relay
  (Tier 1 / co‑located modular).

---

## Production Ops Recipes

### 1. Operator-diverse Circuit Relay v2 + TURN/STUN for internet WebRTC play

Circuit Relay v2 and TURN solve **different** layers of internet connectivity:

- **Circuit Relay v2** (`relay_service.enabled: true`) brokers libp2p signaling and runs DCUtR hole‑punching. It is **not** a fallback for rooms: they need a direct connection, and the relay cuts a relayed one after 2 minutes or 128 KB. Run **≥ 2 relays on distinct hosts/operators/ASNs** behind valid **WSS/TLS** certificates (`443/tcp`) and map each relay's Peer ID to a distinct operator group (`VITE_RELAY_OPERATOR_GROUPS="<peerA>=op-a,<peerB>=op-b"`).
- **STUN/TURN** (`network_config.webrtc`) is required for **direct WebRTC data channels** (including the unreliable ephemeral channel) whenever players sit behind symmetric NATs or strict corporate/mobile firewalls. Circuit Relay v2 is **not** a TURN server; deploy operator-run TURN (e.g. `coturn` over UDP `3478` and TLS `443` with short-lived credentials) and pass it into `DRPNode`:

```ts
import { DRPNode } from "@ts-drp/node";

const node = new DRPNode({
	network_config: {
		webrtc: {
			// Up to 8 servers, 8 URLs per server; credentials are never logged in telemetry.
			ice_servers: [
				{ urls: ["stun:stun-a.example:3478", "stun:stun-b.example:3478"] },
				{
					urls: ["turn:turn-a.example:3478?transport=udp", "turns:turn-a.example:443?transport=tcp"],
					username: process.env.TURN_USERNAME!,
					credential: process.env.TURN_CREDENTIAL!,
				},
			],
			// Use "all" for direct-first + TURN fallback, or "relay" to force TURN-only traversal.
			ice_transport_policy: "all",
			// Bounded simultaneous unreliable WebRTC links (default 8, integer 1..64).
			max_links: 16,
		},
	},
});
```

#### When a TURN server is needed

Two browsers connect directly on most home and mobile networks. Behind a strict company or school firewall, some VPNs, or symmetric NATs on both sides they cannot, and the page says "No direct connection to the other players is possible". A TURN server that both can reach (best: `turns:` on port 443 over TCP) fixes that: WebRTC then runs through it.

Every example app (Chat, Canvas, Grid, Arena, rich text) reads the servers at build time:

```bash
VITE_ICE_SERVERS='[{"urls":"stun:stun.example:3478"},{"urls":["turn:turn.example:3478","turns:turn.example:443?transport=tcp"],"username":"<user>","credential":"<password>"}]'
# Optional. "all" (the default) tries a direct path first; "relay" uses only the TURN server.
VITE_ICE_TRANSPORT_POLICY=all
```

The list replaces the default STUN servers. Without it no TURN server is used. A malformed value stops the app at start with an error that names the problem.

**Everything built into a web page is public**, these credentials included. Use short-lived credentials (for example coturn's `use-auth-secret`) or an account with tight quotas and bandwidth limits. The apps have no service that hands out credentials.

On the relay hosts themselves, enable Circuit Relay v2 explicitly with bounded reservations and separate failure domains:

```ts
const relayNode = new DRPNode({
	network_config: {
		listen_addresses: ["/ip4/0.0.0.0/tcp/4001/ws"],
		announce_addresses: ["/dns4/relay-a.example/tcp/443/wss"],
		relay_service: { enabled: true, max_reservations: 256 },
	},
});
```

### 2. Tuning `maxLinks` (8 → 16–64) for larger full-mesh FPS arenas

By default, `UnreliableWebRtcOwner` caps simultaneous unreliable WebRTC peer links at **`8`** (`DRP_UNRELIABLE_WEBRTC_DEFAULT_MAX_LINKS = 8`), supporting up to **9 players** in a full-mesh room. For larger full-mesh FPS or arena lobbies, configure `network_config.webrtc.max_links` (or `maxLinks` in `createDRPUnreliableWebRtcOwner`) anywhere in **`1..64`** (`DRP_UNRELIABLE_WEBRTC_MAX_LINKS_CEILING = 64`; values `< 1`, `> 64`, or non-integers fail closed).

| `max_links`      | Max full-mesh players | RTCPeerConnections / client | Outbound ephemeral BW @ 30 Hz × 100 B | Recommended use                                                        |
| ---------------- | --------------------- | --------------------------- | ------------------------------------- | ---------------------------------------------------------------------- |
| `8` _(default)_  | 9                     | ≤ 8                         | ~24 KB/s                              | Small squads, co-op boards, mobile/low-end browsers                    |
| `16`             | 17                    | ≤ 16                        | ~48 KB/s                              | Medium 12–16 player FPS arenas (`examples/threejs-arena`)              |
| `32`             | 33                    | ≤ 32                        | ~96 KB/s                              | Desktop battle-arena lobbies with good upstream                        |
| `64` _(ceiling)_ | 65                    | ≤ 64                        | ~192 KB/s                             | Maximum single-room mesh; monitor browser ICE/DTLS CPU & socket limits |

**Tradeoffs:** Each additional link adds one DTLS/SCTP `RTCPeerConnection` and linear fan-out on unreliable state updates (`O(N)` per peer, `O(N²)` room-wide). Beyond **32–64 players**, prefer **spatial zone sharding** below rather than expanding a single full mesh.

### 3. Spatial zone sharding for RuneScape-scale endless worlds

`ts-drp` rooms are bounded state machines by design (e.g. `GRID_ZONE_ROOM_PARAMETERS` in `examples/grid/src/v3-zone.ts` caps each 32×32 zone's `maxApplicationStateBytes` at `98_304` bytes and `maxEpochVertices` at `8192`). To scale from a single arena (`examples/threejs-arena`) to a large persistent MMO world:

1. **Shard space into independent rooms per zone:** Map world coordinates `(tileX, tileY)` to deterministic zone rooms (`zone:<zx>:<zy>`), each with its own room head, epoch lifecycle, durable history, and unreliable WebRTC ephemeral route (`examples/grid/src/v3-zone.ts` + `examples/threejs-arena`).
2. **Bound per-client subscriptions (Area of Interest):** A client joins its active zone room (full read/write + unreliable WebRTC mesh with `max_links: 16..32`) and optionally opens read-only / observer handles to immediately adjacent border zones for seamless horizon rendering. Total world concurrency scales linearly with the number of active zones (`zones × playersPerZone`) while each client's memory, storage, and WebRTC link count stay strictly constant.
3. **Cross-zone transitions & atomic handoffs:** When a player crosses a zone boundary, commit durable inventory/position transfers via `@ts-drp/outcome-commit` (see `examples/grid/src/v3-zone.ts`) before detaching the departed zone room and attaching the destination zone room.

### 4. Production storage, Reserved Sequence Blocks, and Phase 7 archival mirrors

For production Node hosts (dedicated room creators, zone authorities, or persistence workers), enable the three verified high-throughput storage capabilities together:

1. **Node SQLite single-DB Slice 14b (`storageLayout: "room-database"`):** Co-locates all 5 room owners (AHE, Snapshot, Journal, Issuance, Signing) in a single WAL + `synchronous=FULL` SQLite database while keeping `room-head` strictly separate (G6/G24). Delivers **4.58x faster** Creator lulls, **2.34x–6.41x faster** Writer lulls, **-93%** fewer `BEGIN IMMEDIATE` transactions, and `1` `.sqlite` file per room instead of `8–9`. _(Note: G25 fail-closed — do not point `room-database` at an existing `legacy-six-store` directory; start fresh rooms on `room-database`.)_

```ts
import { createNodeV3RoomStorageHost } from "@ts-drp/storage-node/v3-room-host";

const storageHost = createNodeV3RoomStorageHost({
	directory: "/var/lib/ts-drp/rooms/zone-0-0",
	initialization: { kind: "create" },
	storageLayout: "room-database",
});
```

2. **Reserved Sequence Blocks (`authorSequenceBlocks: 1`):** Opt-in genesis room parameter (`ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER = "authorSequenceBlocks"`) that pre-reserves contiguous per-author sequence blocks for steady-state **0-commit write-behind moves**, while preserving full crash safety (`$drp.author-gap.v1` emission + G5 exact-byte re-adoption on reopen):

```ts
const roomParameters = {
	authorShareMultiplier: 4,
	maxEpochVertices: 8192,
	maxEpochBytes: 8_388_608,
	maxDependencies: 16,
	snapshotChunkBytes: 131_072,
	maxSnapshotBytes: 268_435_456,
	maxPendingEntries: 4096,
	maxPendingBytes: 16_777_216,
	maxApplicationStateBytes: 98_304,
	authorSequenceBlocks: 1 as const,
};
```

3. **Phase 7 archival mirrors & bounded Merkle-verified demand paging:** Keep hot rooms strictly bounded while serving long historical scrollback (e.g. millions of chat messages or audit logs) out of content-addressed archive mirrors with **`O(hot + requestedPages)`** cold-join cost and RFC 9162 Merkle inclusion verification:

```ts
import { createVerifiedArchivePager } from "@ts-drp/compaction";
import { createNodeArchiveStorage } from "@ts-drp/storage-node";
// In browsers, use createBrowserArchiveStorage from "@ts-drp/storage-browser/archive".

const archiveMirror = createNodeArchiveStorage({
	filename: "/var/lib/ts-drp/archives/zone-0-0.archive.sqlite",
	initialization: "create",
	objectId: "zone:0:0",
	pinnedGenesisAnchorDigest: roomGenesisAnchorDigest,
	capacity: {
		maxControlBytes: 16 * 1024 * 1024,
		maxTotalEncodedBytes: 2 * 1024 * 1024 * 1024,
	},
});

// Clients page historical segments on demand against the creator-certified archive root pin:
const pager = createVerifiedArchivePager({
	objectId: "zone:0:0",
	maxCachePages: 16, // strict LRU eviction before insert (G1/G21)
	limits: archiveLimits,
	source: untrustedArchiveMirrorSource,
	extract: (record) => ({ key: record.vertexDigest, value: record }),
});
```

### 5. Zero-COOP/COEP browser durability (`opfs-sqlite-strict`)

In browsers, `@ts-drp/example-v3-room`'s `createV3RoomSession` defaults to `storageBackend: "auto"`:

- **Inside a DedicatedWorker (`@ts-drp/room-worker`):** auto-selects **`opfs-sqlite-strict`** — a single 24-table SQLite-WASM database (`@sqlite.org/sqlite-wasm` `opfs-sahpool` VFS) backed by OS-level exclusive `FileSystemSyncAccessHandle` locks and `PRAGMA synchronous=FULL`. Because `opfs-sahpool` avoids `SharedArrayBuffer`, **static hosts do not need `Cross-Origin-Opener-Policy` or `Cross-Origin-Embedder-Policy` headers** (`crossOriginIsolated: false`).
- **Outside a worker (or on browsers without OPFS sync handles):** automatically falls back to **`idb-strict`** on the single-DB IndexedDB room host.
- **Split-brain & exclusive-lock contracts (non-obvious invariants):** initial backend selection is serialized across tabs and workers via `navigator.locks`. Once a room is created on `opfs-sqlite-strict`, reopening it outside a DedicatedWorker refuses fail-closed (`OPFS_UNSUPPORTED`) rather than silently creating an empty IndexedDB copy; opening the same room concurrently from two workers fails closed with `OPFS_LOCK_CONTENTION`. The host floor (`room-head`) remains on its own IndexedDB authority (G6/G24).
- **Bundler requirement (Vite):** exclude `@sqlite.org/sqlite-wasm` from `optimizeDeps` so Vite does not strip the sibling `.wasm` asset:

```ts
export default defineConfig({
	build: { target: "esnext" },
	worker: { format: "es", plugins: () => [nodePolyfills()] },
	optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
```

### 6. Columnar Archive v2 (`drp-columnar-v1`) & Phase 7c cryptographic erasure

Prefer `schemaVersion: 2` (`buildArchiveSegmentV2` / `encryptArchiveSegmentV2` / `commitEncryptedArchiveSegmentsV2` in `@ts-drp/compaction`) for new archives:

- **Split content & signature chunks:** `drp-columnar-v1` packs compressed vertex content separately from raw 64-byte Ed25519 signatures. On a 1,000,000-message archive this cuts total storage **`9.25×`** (`663.6 MiB → 71.72 MiB`) and cuts 3-page content-only scrollback wire **`60.4×`** (`1.985 MiB → 33.63 KiB`, `0 B` cold-join bootstrap) while keeping full RFC 9162 Merkle inclusion verification and on-demand full Ed25519 audit.
- **Compress-before-AEAD & per-epoch DEK erasure:** `encryptArchiveSegmentV2` encrypts each chunk under a per-segment 256-bit AES-256-GCM DEK (`ArchiveKeyRing`), shrinking ciphertexts `8.56×–47.1×` over v1. Calling `eraseEpochKeys` shreds a closed epoch's DEKs in ~`3.7 µs`: mirrors can still verify blind Merkle integrity (`verifyEncryptedArchiveSegmentV2Blind`), while decryption deterministically returns `{ status: "erased", merkleVerified: true }` and live room epochs continue uninterrupted.

### 7. High-concurrency & compact wire profiles (`SV v2`, `v4` Ephemeral, 256-writer proofs)

- **Compact authenticated ephemeral (`wireVersion: 4`):** Pass `wireVersion: 4` in `EphemeralChannelOptions` (used by `examples/richtext-editor` and supported by `createV3RoomEphemeralManager`) to bind frames via a compact 32-byte context tag instead of raw epoch+anchor+ACL digests — cutting live rich-text cursors to **`54–63 B`** (`<= 80 B`) and 128 Hz 3D poses to **`81 B`** while preserving epoch/ACL auth, rate limits, and zero-drop rollover rebinding.
- **256-writer sync & proof headroom:** Wave 3 enables `SV v2` (`124–325 B` across 64–256 writers, `1 RTT`, `0×` duplicate ops), Binary ACL v4 (`3.3×` smaller), compact frontiers (`31–33×` smaller), and columnar snapshots v2 (`5.3–15.2×` smaller), keeping **256 concurrent writers under the `1.25 MiB` ordinary proof cap (`1.168 MiB`)** and `4.00 MiB` maintenance cap (`2.843 MiB`). See [docs/production-hardening/benchmarks-c21/README.md](production-hardening/benchmarks-c21/README.md) for the verified scaling tables.

### 8. Running & deploying collaborative rich-text (`v3-richtext.v1` / `examples/richtext-editor`)

`@ts-drp/blueprints` exports `v3-richtext.v1` (epoch-compacted YATA/RGA + all 7 Peritext marks with `0` tombstones after every epoch cut) along with structural ProseMirror/TipTap, CodeMirror 6, and `ephemeral-cursors` (`v4`) adapters.

[`examples/richtext-editor`](../examples/richtext-editor) demonstrates the complete stack in the browser (`v3-richtext.v1` + `v4` cursors + `opfs-sqlite-strict` + Phase 5 live host failover + Phase 7a/7c columnar version history & DEK key erasure):

```bash
pnpm --filter ts-drp-example-richtext-editor demo    # local modular stack on http://127.0.0.1:4183
pnpm --filter ts-drp-example-richtext-editor e2e     # 3-test Chromium Playwright E2E suite
```

For production static hosting, build `examples/richtext-editor` with the same `VITE_*` modular network environment variables shown in Tier 2 above (`pnpm --filter ts-drp-example-richtext-editor build`). No COOP/COEP headers are required.
