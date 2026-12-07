import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createV3SnapshotTransferOwner } from "../packages/node/src/snapshot-transfer.js";
import { createNodeSnapshotQuarantineStore } from "../packages/storage-node/src/snapshot-transfer.js";
import {
	ScriptedSnapshotChunkPort,
	snapshotPeerAuthorization,
} from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import { createSnapshotQuarantineFixture } from "./fixtures/phase-4c-v3/snapshot-quarantine-contract.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Track 11a Wave 1: Multiplexed Multi-Chunk Snapshot Pull", () => {
	it("fetches up to SNAPSHOT_PULL_MAX_OUTSTANDING (4) chunks over ONE DataChannel stream", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-snap-mux-"));
		tempDirs.push(dir);
		const fixture = createSnapshotQuarantineFixture({
			objectId: "snap-mux-room",
			chunks: [
				new Uint8Array(131_072).fill(0x11),
				new Uint8Array(131_072).fill(0x22),
				new Uint8Array(131_072).fill(0x33),
				new Uint8Array(1024).fill(0x44),
			],
		});
		const store = await createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "snapshot.sqlite") });
		const scope = await store.openScope(fixture.declaration);
		const transport = new ScriptedSnapshotChunkPort(fixture, new Map([["peer:creator", "honest"]]));
		const owner = createV3SnapshotTransferOwner({ transport });
		try {
			const result = await owner.receiveBytes({
				authorization: snapshotPeerAuthorization(["peer:creator"]),
				descriptors: fixture.declaration.chunks,
				exactCanonicalManifestBytes: fixture.declaration.exactCanonicalManifestBytes,
				expectedManifestDigest: fixture.declaration.scope.manifestDigest,
				peers: ["peer:creator"],
				quarantine: scope,
			});
			expect(result.reference.chunkCount).toBe(4);
			expect(result.stats.fetchedIndices).toEqual([0, 1, 2, 3]);
			// 1 manifest stream + 1 multiplexed 4-chunk stream = 2 streams total (instead of 1 + 4 = 5).
			expect(transport.opened).toHaveLength(2);
		} finally {
			await owner.close();
			await scope.release();
			await store.close();
		}
	});

	it("preserves partial progress and fails over cleanly when peer serves only chunk 0 then stalls", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-snap-mux-failover-"));
		tempDirs.push(dir);
		const fixture = createSnapshotQuarantineFixture({
			objectId: "snap-mux-failover-room",
			chunks: [
				new Uint8Array(131_072).fill(0x55),
				new Uint8Array(131_072).fill(0x66),
				new Uint8Array(1024).fill(0x77),
			],
		});
		const store = await createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "snapshot.sqlite") });
		const scope = await store.openScope(fixture.declaration);
		const transport = new ScriptedSnapshotChunkPort(
			fixture,
			new Map([
				["peer:slow", "first-then-slow"],
				["peer:honest", "honest"],
			])
		);
		const owner = createV3SnapshotTransferOwner({ transport });
		try {
			const result = await owner.receiveBytes({
				authorization: snapshotPeerAuthorization(["peer:slow", "peer:honest"]),
				descriptors: fixture.declaration.chunks,
				exactCanonicalManifestBytes: fixture.declaration.exactCanonicalManifestBytes,
				expectedManifestDigest: fixture.declaration.scope.manifestDigest,
				peers: ["peer:slow", "peer:honest"],
				quarantine: scope,
			});
			expect(result.reference.chunkCount).toBe(3);
			expect(result.stats.fetchedIndices).toEqual([0, 1, 2]);
			expect(result.stats.attemptedPeers).toEqual(["peer:slow", "peer:honest"]);
		} finally {
			await owner.close();
			await scope.release();
			await store.close();
		}
	}, 25_000);
});
