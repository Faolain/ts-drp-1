# DRP Network Stack

This package contains the network middleware to abstract libp2p for the DRP protocol.

To do so, we define a `DRPNetworkNode` where we can pass the configs that we want and it "magically" configures libp2p and gives connectivity to the DRP Network.

## Usage

This package is intended to be used as a dependency for the DRP protocol. However, you can use it as a standalone package. For that, you can install it using:

```bash
pnpm install @ts-drp/network
```

### Build

To build the package, you can run:

```bash
pnpm build
```

### Tests

To run the tests, you can run:

```bash
pnpm test
```

## Browser connection accounting and operator fanout

Browser and worker meshes target four peers per topic with bounds of three and six.
Each raw WebRTC peer connection consumes one ordinary T1 unit from allocation through
close, including setup and overlapping replacement. Routes share that charge.
`max_links` is an additional ceiling. The peer selection snapshot includes raw units
in `live`. Use `getPhysicalConnectionSnapshot()` for the split and total occupancy
including pending commitments. Reserved T4 capacity remains available to relay dials.

For larger rooms, run one `FanoutRelaySfu` per operator admission domain. Supply a
synchronous authorizer that checks the signaling session, exact channel and room
membership against trusted state, returning `{ room, topics }` or `undefined`.
Pass the authenticated peer ID, connection ID and dedicated open RTCDataChannel
to `subscribe`. Keep the returned disposer and call it on membership revocation,
AOI change or signaling loss. Close rejected channels in the signaling handler.
Each peer can hold one grant at a time. Use an unordered channel with
`maxRetransmits: 0` on the reserved connection.

The browser calls `node.sendFanout(link, topic, payload)` with the relay's identity
and exact active T4 connection ID. One datagram carries a room-local topic byte
(0–255) and 1–1199 opaque payload bytes by default. The relay forwards the same
bytes to other members granted that topic. Applications needing publisher
attribution must authenticate the payload. The relay does not attest to its contents.
Each subscription has independent inbound and outbound token buckets with one
second of burst capacity. A slow channel retains the newest bounded set of frames
until its buffered amount falls below the low threshold. Use this path only for
loss-tolerant updates.
