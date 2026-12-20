# Operator services

Build with Node 22.13+ and run the workspace binary as `node packages/cli/dist/src/run.js` or install the `drp` bin. The existing `drp --config canvas.json` entry starts the Canvas daemon.

```sh
drp relay --listen /ip4/0.0.0.0/tcp/9000/ws /ip4/0.0.0.0/tcp/9001 --keyfile relay.hex --operator-group west --health-port 9100
drp mirror --data-dir ./mirror --subscription ./archive.json --health-port 9101
drp signer --data-dir ./witness --trust ./genesis.json --health-port 9102
```

Each process prints its HTTP port. The default is an ephemeral loopback port. GET `/health` returns role, operator group, hex Ed25519 public key and service status. SIGINT and SIGTERM join shutdown. All HTTP operations bind to loopback. Use an authenticated gateway to expose selected archive reads to remote clients.

Use separate identities for each role. A keyfile contains a 64-character hex seed. Missing files are created exclusively with mode 0600. Mirror and signer default to `identity.hex` under their data directory. The relay defaults to an ephemeral identity. Use `--seed` only in isolated tests since process arguments can disclose secrets. Relay discovery uses the GossipSub topic `ts-drp/discovery/<operator-group>`.

## Archive subscription

Supply trusted local JSON with these fields.

- `upstream` is a base URL for the room HTTP archive transport.
- `manifest` is the pinned ArchiveManifest with objectId, epoch, archiveRootDigest, archiveIndexSize, lastArchivedOrdinal and revision. Set epoch to the last covered epoch.
- `limits` contains the producer's maxSegmentBytes, maxRecordsPerSegment, chunkBytes, maxChunks and maxSegments.
- `fromEpoch` and `ttlMs` set the first covered epoch and receipt lifetime.

The mirror retries missing or corrupt leaves every five seconds. Restart with a new trusted subscription to advance the pin. GET `/archive/v1/manifest` and `/archive/v1/segment` accept the query parameters used by createHttpArchiveMirrorTransport. POST `/archive/v1` accepts a binary ts-drp-room-archive-request-v1 frame and returns a framed response. POST `/receipt` rechecks every leaf before issuing a signed receipt. Decode signature, mirrorPublicKey and exactCanonicalPayloadBytes from base64 before verification. Authorize keys independently of receipt contents.

## Certified witness

The genesis JSON uses the fields of InstallCertifiedAnchorTrustRootInput with canonical byte fields encoded as base64 and pinnedGenesisAnchorDigest as hex. POST successive closes to `/sign` as JSON containing base64 exactCanonicalCutValueBytes and exactCanonicalCommitQcBytes. Only the next verified transition is accepted. The witness persists the chain in SQLite and replays it before listening. It returns a base64 canonical payload and Ed25519 signature over hashDomain("ts-drp/operator-witness/v1", payload). This attests the certified cut, QC, successor anchor and archive root. It grants no vote or pruning authority.

## Room retention

Configure openCreatorArchive and rollbackMaintenance together on the room. The maintenance owner's minMirrorReceipts selects the committed policy at close. Zero retains the original local-only policy. Use createSqliteRollbackMaintenance from @ts-drp/storage-node/v3-room-host with a dedicated companion database, mirror floor and synchronous trusted census. Attach the relevant local databases on that connection before use. The census must read certified cut and policy bindings, generation lineage, usable superseded IDs, authorized transports and revisions from local authority within the transaction. Revisions must change on any relevant mutation. The caller owns the connection.

Call session.releaseRollbackGeneration with generationId and decoded receipts. A release marks a generation logically released and leaves at least two usable rollback generations. Phase 6b remains the only physical deletion owner. Existing local-only physical reclamation continues to reject mirrored cuts.
