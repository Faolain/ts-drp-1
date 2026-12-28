import type { SnapshotChunkProtocolPort, SnapshotChunkProtocolStream } from "@ts-drp/network/snapshot-transfer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	ScriptedSnapshotChunkPort,
	snapshotPeerAuthorization,
} from "./fixtures/phase-4c-v3/snapshot-pull-transport.js";
import { createSnapshotQuarantineFixture } from "./fixtures/phase-4c-v3/snapshot-quarantine-contract.js";
import { createV3SnapshotTransferOwner, SNAPSHOT_PULL_INACTIVITY_MS } from "../packages/node/src/snapshot-transfer.js";
import { createNodeSnapshotQuarantineStore } from "../packages/storage-node/src/snapshot-transfer.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Track 11a Wave 1: Multiplexed Multi-Chunk Snapshot Pull", () => {
	it.each([
		["manifest", "open"],
		["manifest", "write"],
		["chunk", "open"],
		["chunk", "write"],
	])("retries a silent %s %s at the inactivity deadline", async (request, operation) => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-snap-mux-inactive-"));
		tempDirs.push(dir);
		const fixture = createSnapshotQuarantineFixture({
			objectId: "snap-mux-inactive",
			chunks: [Uint8Array.of(1, 2, 3)],
		});
		const store = createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "snapshot.sqlite") });
		const scope = await store.openScope(fixture.declaration);
		const transport: SnapshotChunkProtocolPort = new ScriptedSnapshotChunkPort(
			fixture,
			new Map([["peer:creator", "honest"]])
		);
		const open = transport.open.bind(transport);
		const retryableOpens: boolean[] = [];
		const stallAt = request === "manifest" ? 1 : 2;
		const waitForAbort = (signal: AbortSignal): Promise<never> =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
		transport.open = async (peer, options): Promise<SnapshotChunkProtocolStream> => {
			const attempt = retryableOpens.push(options.canRetry === true);
			if (attempt < stallAt || attempt > stallAt + 1) return open(peer, options);
			if (operation === "open") return waitForAbort(options.signal);
			const stream = await open(peer, options);
			stream.write = (_, { signal }): Promise<void> => waitForAbort(signal);
			return stream;
		};
		const owner = createV3SnapshotTransferOwner({ transport });
		vi.useFakeTimers();
		const pending = owner.receiveBytes({
			authorization: snapshotPeerAuthorization(["peer:creator"]),
			descriptors: fixture.declaration.chunks,
			exactCanonicalManifestBytes: fixture.declaration.exactCanonicalManifestBytes,
			expectedManifestDigest: fixture.declaration.scope.manifestDigest,
			peers: ["peer:creator"],
			quarantine: scope,
		});
		try {
			await vi.advanceTimersByTimeAsync(SNAPSHOT_PULL_INACTIVITY_MS - 1);
			expect(retryableOpens).toHaveLength(stallAt);
			await vi.advanceTimersByTimeAsync(1);
			expect(retryableOpens).toHaveLength(stallAt + 1);
			await vi.advanceTimersByTimeAsync(SNAPSHOT_PULL_INACTIVITY_MS);
			// The last descriptor attempt must keep the full deadline for every open it needs.
			expect(retryableOpens).toEqual(request === "manifest" ? [true, true, false, false] : [true, true, true, false]);
			expect((await pending).stats.fetchedIndices).toEqual([0]);
		} finally {
			await owner.close();
			await pending.catch(() => undefined);
			vi.useRealTimers();
			await scope.release();
			await store.close();
		}
	});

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
		const store = createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "snapshot.sqlite") });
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
			chunks: [new Uint8Array(131_072).fill(0x55), new Uint8Array(131_072).fill(0x66), new Uint8Array(1024).fill(0x77)],
		});
		const store = createNodeSnapshotQuarantineStore({ primaryFilename: join(dir, "snapshot.sqlite") });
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
