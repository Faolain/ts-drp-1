import type { SignedArchiveAvailabilityReceipt } from "@ts-drp/compaction";
import {
	ARCHIVE_WIRE_REQUEST_PREFIX,
	ARCHIVE_WIRE_RESPONSE_PREFIX,
	type ArchiveSegmentFetchResult,
	type ArchiveSegmentTransport,
	createHttpArchiveMirrorTransport,
	decodeArchiveWireRequest,
	decodeArchiveWireResponse,
	encodeArchiveWireRequest,
	encodeArchiveWireResponse,
	releaseRollbackGeneration,
	type RollbackObservation,
	rollbackPolicyDigest,
} from "@ts-drp/node/v3-room";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { main } from "../packages/cli/src/run.js";
import { buildArchiveFixture, LIMITS, ROOM_ID } from "../packages/compaction/tests/archive-fixture.js";
import { createSqliteRollbackMaintenance } from "../packages/storage-node/src/internal/archive-release.js";

it("serves relay discovery over an ephemeral websocket", async () => {
	const host = await main([
		"node",
		"drp",
		"relay",
		"--listen",
		"/ip4/127.0.0.1/tcp/0/ws",
		"--operator-group",
		"test",
		"--seed",
		"01".repeat(32),
	]);
	try {
		const url = "http://127.0.0.1:" + host.port + "/health";
		expect(await (await fetch(url)).json()).toMatchObject({
			role: "relay",
			operatorGroup: "test",
			addresses: [expect.stringContaining("/ws/p2p/")],
		});
	} finally {
		await host.close();
	}
});

it("mirrors verified segments across restart and releases only with authenticated quorum", async () => {
	const fixture = await buildArchiveFixture(1, 2);
	const { archiveRootDigest, archiveIndexSize } = fixture;
	const manifest = {
		objectId: ROOM_ID,
		archiveRootDigest,
		archiveIndexSize,
		revision: 1,
		epoch: 0,
		lastArchivedOrdinal: 1,
	};
	const dir = mkdtempSync(join(tmpdir(), "mirror-"));
	const file = join(dir, "subscription.json");
	const upstream = createServer((_, res) => {
		const blob = fixture.blobs[0];
		res.end(
			encodeArchiveWireResponse({
				kind: "segment",
				requestId: "a".repeat(16),
				result: { ...blob, status: "ok", merkleProof: blob.proof, transferredBytes: blob.byteLength },
			}).subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.length)
		);
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	const address = upstream.address();
	if (!address || typeof address === "string") throw Error();
	writeFileSync(
		file,
		JSON.stringify({
			manifest,
			limits: LIMITS,
			upstream: "http://127.0.0.1:" + address.port,
			fromEpoch: 0,
			ttlMs: 60000,
		})
	);
	const argv = ["node", "drp", "mirror", "--data-dir", dir, "--subscription", file, "--health-port", "0"];
	let host = await main(argv);
	try {
		await expect
			.poll(
				async () =>
					((await (await fetch("http://127.0.0.1:" + host.port + "/health")).json()) as { ready: boolean }).ready
			)
			.toBe(true);
		await host.close();
		upstream.close();
		host = await main(argv);
		const baseUrl = "http://127.0.0.1:" + host.port;
		const wire = await fetch(baseUrl + "/archive/v1", {
			method: "POST",
			body: Buffer.from(encodeArchiveWireRequest({ kind: "manifest", objectId: ROOM_ID, requestId: "b".repeat(16) })),
		});
		expect(
			decodeArchiveWireResponse(new Uint8Array(await wire.arrayBuffer()).subarray(ARCHIVE_WIRE_RESPONSE_PREFIX.length))
		).toMatchObject({ manifest });
		const local = createHttpArchiveMirrorTransport({ baseUrl });
		const result = await fetch(baseUrl + "/receipt", { method: "POST" });
		const receipt = JSON.parse(await result.text(), (key, value: string) =>
			["signature", "mirrorPublicKey", "exactCanonicalPayloadBytes"].includes(key)
				? new Uint8Array(Buffer.from(value, "base64"))
				: value
		) as SignedArchiveAvailabilityReceipt;
		expect(receipt.payload.totalBytes).toBe(fixture.totalBytes);
		const db = new DatabaseSync(join(dir, "release.sqlite"));
		let race = false;
		let revision = 1;
		const observe = (): Omit<RollbackObservation, "released"> => ({
			availabilityPolicyDigest: rollbackPolicyDigest(1),
			manifest,
			epoch: 0,
			headEpoch: 3,
			fromEpoch: 0,
			certified: true,
			headRevision: 1,
			storageRevision: revision,
			generationRevision: 1,
			policyRevision: 1,
			usableRollbackIds: ["a", "b", "c"],
			unreconciledReserveEpochs: [],
			minMirrorReceipts: 1,
			receiptTtlMs: 60000,
			mirrors: new Map([[receipt.payload.mirrorPeerId, { publicKey: receipt.mirrorPublicKey, transport: local }]]),
		});
		const maintenance = createSqliteRollbackMaintenance(db, 1, () => {
			const facts = observe();
			if (race) revision++;
			return facts;
		});
		const release = (receipts: SignedArchiveAvailabilityReceipt[]): Promise<string> =>
			releaseRollbackGeneration(
				{ local, limits: LIMITS, current: () => ({ objectId: ROOM_ID, epoch: 3, root: archiveRootDigest }) },
				{ generationId: "a", receipts, maintenance }
			);
		expect(await release([])).toBe("ROLLBACK_PINNED");
		expect(await release([{ ...receipt, signature: new Uint8Array(64) }])).toBe("RECEIPT_INVALID");
		expect(await release([receipt, receipt])).toBe("RECEIPT_INVALID");
		race = true;
		expect(await release([receipt])).toBe("ROLLBACK_PINNED");
		race = false;
		expect((await maintenance.observe("a")).released).toBe(false);
		expect(await release([receipt])).toBe("RELEASED");
		expect(await release([receipt])).toBe("ROLLBACK_PINNED");
		expect((await maintenance.observe("b")).usableRollbackIds).toEqual(["b", "c"]);
		db.close();
	} finally {
		upstream.close();
		await host.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("mirrors and releases an archive longer than one epoch's segment limit whose oldest epochs were deleted", async () => {
	const FIRST_KEPT = 3;
	const fixture = await buildArchiveFixture(6, 4);
	const { archiveRootDigest, archiveIndexSize, blobs } = fixture;
	expect(archiveIndexSize).toBeGreaterThan(LIMITS.maxSegments);
	const manifest = {
		objectId: ROOM_ID,
		archiveRootDigest,
		archiveIndexSize,
		revision: 1,
		epoch: 5,
		lastArchivedOrdinal: 23,
	};
	const segment = (leafIndex: number): ArchiveSegmentFetchResult => {
		const blob = blobs[leafIndex];
		return leafIndex < FIRST_KEPT
			? { status: "no-longer-kept", reason: "deleted" }
			: { ...blob, status: "ok", merkleProof: blob.proof, transferredBytes: blob.byteLength };
	};
	const upstream = createServer((request, response) => {
		void (async (): Promise<void> => {
			const url = new URL(request.url ?? "", "http://127.0.0.1");
			const body = Buffer.concat(await request.toArray());
			const asked =
				request.method === "POST"
					? decodeArchiveWireRequest(new Uint8Array(body).subarray(ARCHIVE_WIRE_REQUEST_PREFIX.length))
					: undefined;
			const leaf = asked?.kind === "segment" ? asked.leafIndex : Number(url.searchParams.get("leaf"));
			response.end(
				encodeArchiveWireResponse({
					kind: "segment",
					requestId: asked?.requestId ?? "a".repeat(16),
					result: segment(leaf),
				}).subarray(asked === undefined ? ARCHIVE_WIRE_RESPONSE_PREFIX.length : 0)
			);
		})();
	});
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
	const dir = mkdtempSync(join(tmpdir(), "mirror-"));
	const file = join(dir, "subscription.json");
	const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
	writeFileSync(file, JSON.stringify({ manifest, limits: LIMITS, upstream: upstreamUrl, fromEpoch: 0, ttlMs: 60_000 }));
	const host = await main(["node", "drp", "mirror", "--data-dir", dir, "--subscription", file, "--health-port", "0"]);
	const baseUrl = `http://127.0.0.1:${host.port}`;
	const db = new DatabaseSync(join(dir, "release.sqlite"));
	try {
		await expect
			.poll(async () => ((await (await fetch(`${baseUrl}/health`)).json()) as { ready: boolean }).ready)
			.toBe(true);
		const mirrored = createHttpArchiveMirrorTransport({ baseUrl });
		expect(await mirrored.getManifest({ objectId: ROOM_ID })).toMatchObject({ firstKeptLeafIndex: FIRST_KEPT });
		const ask = (leafIndex: number): ReturnType<typeof mirrored.getSegment> =>
			mirrored.getSegment({ objectId: ROOM_ID, archiveRootDigest, archiveIndexSize, leafIndex });
		expect((await ask(FIRST_KEPT - 1)).status).toBe("no-longer-kept");
		expect((await ask(FIRST_KEPT)).status).toBe("ok");
		const receipt = JSON.parse(await (await fetch(`${baseUrl}/receipt`, { method: "POST" })).text(), (key, value) =>
			["signature", "mirrorPublicKey", "exactCanonicalPayloadBytes"].includes(key)
				? new Uint8Array(Buffer.from(value as string, "base64"))
				: (value as unknown)
		) as SignedArchiveAvailabilityReceipt;
		expect(receipt.payload.segmentCount).toBe(archiveIndexSize - FIRST_KEPT);
		const maintenance = createSqliteRollbackMaintenance(db, 1, () => ({
			availabilityPolicyDigest: rollbackPolicyDigest(1),
			manifest,
			epoch: 0,
			headEpoch: 8,
			fromEpoch: 0,
			certified: true,
			headRevision: 1,
			storageRevision: 1,
			generationRevision: 1,
			policyRevision: 1,
			usableRollbackIds: ["a", "b", "c", "d"],
			unreconciledReserveEpochs: [],
			minMirrorReceipts: 1,
			receiptTtlMs: 60_000,
			mirrors: new Map([[receipt.payload.mirrorPeerId, { publicKey: receipt.mirrorPublicKey, transport: mirrored }]]),
		}));
		const release = (generationId: string, firstKeptLeafIndex: number): Promise<string> => {
			const local: ArchiveSegmentTransport = {
				getManifest: () =>
					Promise.resolve({ ...manifest, ...(firstKeptLeafIndex === 0 ? {} : { firstKeptLeafIndex }) }),
				getSegment: ({ leafIndex }) => {
					const { proof, byteLength, ...blob } = blobs[leafIndex];
					return Promise.resolve({ ...blob, status: "ok", merkleProof: proof, transferredBytes: byteLength });
				},
			};
			return releaseRollbackGeneration(
				{ local, limits: LIMITS, current: () => ({ objectId: ROOM_ID, epoch: 8, root: archiveRootDigest }) },
				{ generationId, receipts: [receipt], maintenance }
			);
		};
		// The archive here still keeps an epoch the mirror does not: its only copy must not be released.
		expect(await release("a", FIRST_KEPT - 1)).toBe("RECEIPT_INVALID");
		expect(await release("a", FIRST_KEPT)).toBe("RELEASED");
		// The mirror may keep more than this archive.
		expect(await release("b", FIRST_KEPT + 2)).toBe("RELEASED");
	} finally {
		db.close();
		upstream.close();
		await host.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
