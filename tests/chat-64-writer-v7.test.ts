import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { chatSharesRoomFixture, closeChatSharesRooms, hex, required } from "./fixtures/chat-membership-shares/room.js";
import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import {
	chatShareTelemetry,
	createShippingChatSharesAdmissionPolicy,
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	shareShippingChatWindow,
	shippingChatSharesAllowanceBytes,
	shippingChatSharesStateBytes,
	shippingChatV6LanesState,
} from "../examples/chat/src/v3-chat-shares.js";
import { buildBlueprint } from "../packages/blueprint-toolchain/src/index.js";

const v7 = openShippingChatCatalogs().v7;
const objectId = "a".repeat(52) + ":" + "0".repeat(32);
const authors = Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(64, "0"));
const acl = (epoch: number, count: number): Uint8Array =>
	encodeCanonical({
		epoch,
		objectId,
		kind: "drp-v3-latched-acl",
		permissionless: false,
		version: 3,
		members: authors.slice(0, count).map((author, i) => ({
			author,
			finalityKey: i === 0 ? author : null,
			groups: i === 0 ? ["admin", "finality", "writer"] : ["writer"],
		})),
	});

it("rebuilds the signed v7 package, reducer and no-ambient evidence byte for byte", async () => {
	const digest = "2b9de73520eb9954f66c22e976ee4e3433257d57d63c9c5c866e2d2ce92229a6";
	expect(v7.blueprintDigest).toBe(digest);
	expect(v7.catalog.resolve(digest)).toMatchObject({
		artifactId: "v3-shipping-chat.v7",
		runtimeProfile: "ecmascript-2024-sync-shared-state-v1",
	});
	const root = join(import.meta.dirname, "../examples/chat");
	const { assets } = JSON.parse(readFileSync(join(root, "src/chat-v7-catalog-material.json"), "utf8")) as {
		assets: Record<string, string>;
	};
	const out = mkdtempSync(join(tmpdir(), "chat-64-"));
	try {
		await buildBlueprint(join(root, "shares-v7-blueprint"), out);
		for (const name of ["artifact.mjs", "package.bin", "lint.bin"])
			expect(readFileSync(join(out, name), "base64")).toBe(assets[digest + "." + name]);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}, 60000);

it.each([5, 6, 7] as const)("reports the first unshared writer and refuses their send in v%i", (version) => {
	const limit = version === 7 ? 64 : 16;
	const bytes = acl(0, limit + 1);
	const genesis = createShippingChatSharesGenesisStateBytes({ version, exactCanonicalLatchedAclBytes: bytes });
	const { capacity } = restoreShippingChatSharesState(genesis, version);
	expect(shareShippingChatWindow({ capacity, exactCanonicalLatchedAclBytes: bytes })).toEqual(capacity);
	expect(chatShareTelemetry(capacity, decodeCanonical(bytes))).toEqual({
		shareHoldersCount: limit,
		maxShareHolders: limit,
		shareCapReached: true,
		overflowWriters: [authors[limit]],
		unsharedWriters: [authors[limit]],
	});
	const policy = createShippingChatSharesAdmissionPolicy({
		epoch: 0,
		aclDigest: hex(hashDomain("ts-drp/latched-acl/v3", bytes)),
		exactCanonicalLatchedAclBytes: bytes,
		exactCanonicalGenesisStateBytes: genesis,
	});
	expect(
		policy.reserve(
			{ action: "message", clientOperationId: "waiting", displayTimeMs: 1, text: "hello" },
			{ author: required(authors[limit]) }
		)
	).toMatchObject({ kind: "rejected", reason: "capacity" });
});

it.each([
	[1, 0],
	[17, 0],
	[64, 0],
	[64, 63],
] as const)("scales v7 checkpoint admission with %i holders for row %i", (count, index) => {
	const bytes = acl(0, count);
	const genesis = createShippingChatSharesGenesisStateBytes({ version: 7, exactCanonicalLatchedAclBytes: bytes });
	const { capacity } = restoreShippingChatSharesState(genesis, 7);
	const [author, guarantee] = required(capacity.allocations[index]);
	const ceiling = shippingChatSharesAllowanceBytes(capacity.basisObjectId, 6);
	const limit = Math.min(guarantee, ceiling);
	if (count === 1) expect(limit).toBe(ceiling);
	// The split distributes remainder bytes to the first rows.
	if (count === 64) expect(limit).toBe(index === 0 ? 428 : 427);
	const policy = createShippingChatSharesAdmissionPolicy({
		epoch: 0,
		aclDigest: hex(hashDomain("ts-drp/latched-acl/v3", bytes)),
		exactCanonicalLatchedAclBytes: bytes,
		exactCanonicalGenesisStateBytes: genesis,
	});
	const reserve = (clientOperationId: string, size: number): ReturnType<typeof policy.reserve> => {
		const fields = { author, clientOperationId, displayTimeMs: 1 };
		const text = "x".repeat(size - encodeCanonical({ ...fields, text: "" }).length - 1);
		expect(encodeCanonical({ ...fields, text }).length).toBe(size);
		return policy.reserve({ action: "message", clientOperationId, displayTimeMs: 1, text }, { author });
	};
	expect(reserve("oversized", limit + 1)).toMatchObject({ kind: "rejected", reason: "capacity" });
	const first = reserve("first", count === 1 ? 1500 : limit);
	if (first.kind !== "fresh") throw new Error("in-share message refused");
	expect(first.commit()).toBe("committed");
	if (count === 1) {
		expect(reserve("second", limit - 1500 + 1)).toMatchObject({ kind: "rejected", reason: "capacity" });
		expect(reserve("second", limit - 1500).kind).toBe("fresh");
	}
});

it("fills a live v7 room past 16 and assigns a vacated share at the next checkpoint", () => {
	const genesis = createShippingChatSharesGenesisStateBytes({ version: 7, exactCanonicalLatchedAclBytes: acl(0, 1) });
	const initial = restoreShippingChatSharesState(genesis, 7).capacity;
	const full = shareShippingChatWindow({ capacity: initial, exactCanonicalLatchedAclBytes: acl(1, 65) });
	expect(full.allocations).toHaveLength(64);
	expect(full.allocations.slice(1).every((row) => row[2] === 2)).toBe(true);
	expect(chatShareTelemetry(full, decodeCanonical(acl(2, 65))).unsharedWriters).toEqual([authors[64]]);
	const next = decodeCanonical(acl(2, 65)) as { members: unknown[] };
	next.members.splice(1, 1);
	const replaced = shareShippingChatWindow({ capacity: full, exactCanonicalLatchedAclBytes: encodeCanonical(next) });
	expect(replaced.allocations.at(-1)).toEqual([authors[64], 427, 3]);
	expect(chatShareTelemetry(replaced, next).unsharedWriters).toEqual([]);
});

it("admits 64 concurrent full allowances, evicts in the next epoch and recovers exact canonical bytes", async () => {
	const genesisAcl = acl(0, 64);
	const genesis = createShippingChatSharesGenesisStateBytes({ version: 7, exactCanonicalLatchedAclBytes: genesisAcl });
	const app = await createShippingV3ChatApplication({ ...v7, exactCanonicalGenesisLatchedAclBytes: genesisAcl });
	const migration = required(app.migration);
	const { capacity } = restoreShippingChatSharesState(genesis, 7);
	expect(capacity.allocations.map((row) => row[0])).toEqual(authors.slice(0, 64));
	const widest = encodeCanonical({
		version: 7,
		seq: Number.MAX_SAFE_INTEGER,
		lanes: [],
		charges: { total: 32768 },
		capacity: {
			...capacity,
			allowanceBytes: 32768,
			windowBytes: 32768,
			allocations: capacity.allocations.map(([author]) => [author, 32768, Number.MAX_SAFE_INTEGER]),
		},
	}).length;
	expect(widest).toBe(5419);
	expect(capacity.windowBytes).toBe(32768 - widest - 2);
	expect(capacity.allowanceBytes).toBe(427);
	expect(64 * capacity.allowanceBytes + widest).toBeLessThan(32768);
	let base = genesis;
	for (const epoch of [0, 1]) {
		const bytes = acl(epoch, 64);
		const policy = createShippingChatSharesAdmissionPolicy({
			epoch,
			aclDigest: hex(hashDomain("ts-drp/latched-acl/v3", bytes)),
			exactCanonicalLatchedAclBytes: bytes,
			exactCanonicalGenesisStateBytes: genesis,
			authenticatedApplicationStateBytes: base,
		});
		const operations = authors.slice(0, 64).map((author, index) => {
			const fields = { clientOperationId: "full-" + epoch, displayTimeMs: Number.MAX_SAFE_INTEGER };
			const text = "x".repeat(capacity.allowanceBytes - encodeCanonical({ author, ...fields, text: "" }).length - 1);
			expect(encodeCanonical({ author, ...fields, text }).length).toBe(capacity.allowanceBytes);
			return {
				author,
				authorSequence: 1,
				logicalTime: index + 3,
				operation: { action: "message", ...fields, text },
				operationCount: 1,
				operationIndex: 0,
				vertexDigest: index.toString(16).padStart(64, "0"),
			};
		});
		const reservations = operations.map(({ author, operation }) => policy.reserve(operation, { author }));
		for (const reservation of reservations) {
			if (reservation.kind !== "fresh") throw new Error("full allowance refused");
			expect(reservation.commit()).toBe("committed");
		}
		const projection = app.projectAcceptedOperations({
			authenticatedBase: {
				blueprintDigest: v7.blueprintDigest,
				epoch,
				objectId,
				exactCanonicalApplicationStateBytes: base,
				stateDigest: hex(hashDomain("ts-drp/state/v3", base)),
			},
			currentEpochOperations: operations,
		});
		base = migration.canonicalStateBytes(projection);
		expect(base.length).toBeLessThan(32768);
		// Header and allocations occupy 4,900 bytes. Each singleton lane costs
		// 414 bytes until seq 64, then 415 as the zigzag varint grows.
		expect(base.length).toBe(4900 + (epoch === 0 ? 63 * 414 + 415 : 64 * 415));
		const restored = restoreShippingChatSharesState(base, 7);
		expect(restored.charges?.total).toBe(64 * 427);
		expect(restored.messages.map((row) => row.author)).toEqual(authors.slice(0, 64));
		expect(restored.messages.every((row) => row.clientOperationId === "full-" + epoch)).toBe(true);
		expect(hex(shippingChatSharesStateBytes(restored))).toBe(hex(base));
		expect(() => restoreShippingChatSharesState(base, 6)).toThrow();
	}
});

it("fits short messages across 64 holders and eight departed lanes within the item limit", () => {
	const { capacity } = restoreShippingChatSharesState(
		createShippingChatSharesGenesisStateBytes({ version: 7, exactCanonicalLatchedAclBytes: acl(0, 64) })
	);
	const messages = Array.from({ length: Math.floor(capacity.windowBytes / 124) }, (_, i) => ({
		author: (i % 72).toString(16).padStart(64, "0"),
		clientOperationId: String.fromCharCode(65 + Math.floor(i / 72)),
		text: "x",
		displayTimeMs: 0,
	}));
	const wire = shippingChatV6LanesState({ capacity, messages });
	expect(restoreShippingChatSharesState(shippingChatSharesStateBytes(wire), 7).messages).toHaveLength(messages.length);
});

it("seals and adopts four full 64-writer v7 epochs, then reopens SQLite and writes again", async () => {
	try {
		const fixture = await chatSharesRoomFixture({
			format: "v7",
			members: Array.from({ length: 63 }, () => "genesis" as const),
			genesisStateBytes: (input) => createShippingChatSharesGenesisStateBytes({ ...input, version: 7 }),
		});
		const creator = await fixture.open(0);
		const peers = [creator];
		const delivered = new Map<number, number>();
		for (let i = 1; i < 64; i++) peers.push(await fixture.open(i));
		const { allowanceBytes } = restoreShippingChatSharesState(fixture.genesis, 7).capacity;
		expect(allowanceBytes).toBe(428);
		for (const epoch of [0, 1, 2, 3]) {
			for (const peer of peers) {
				if (epoch > 0 && peer !== creator) await fixture.install(peer);
				const { author } = required(fixture.identities[peer.index]);
				const fields = { clientOperationId: "full-" + epoch, displayTimeMs: Number.MAX_SAFE_INTEGER };
				const text = "x".repeat(allowanceBytes - encodeCanonical({ author, ...fields, text: "" }).length - 1);
				await peer.room.issue({ action: "message", ...fields, text });
				if (peer !== creator) {
					const rows = await fixture.issuedAfter(peer.index, delivered.get(peer.index) ?? null);
					expect(await creator.receive(rows, peer.index), String(peer.index)).toBe(true);
					delivered.set(peer.index, required(rows.at(-1)).commit.authorSequence);
				}
			}
			const bytes = creator.stateBytes();
			expect(bytes.length).toBe(epoch === 0 ? 31416 : 31479);
			expect(bytes.length).toBeLessThanOrEqual(32768);
			const state = restoreShippingChatSharesState(bytes, 7);
			process.stdout.write(
				`v7 epoch ${epoch}: ${bytes.length} state bytes, ${state.charges?.total} charged, ${state.capacity.windowBytes} window\n`
			);
			expect(state.charges?.total).toBe(64 * allowanceBytes);
			expect(new Set(state.messages.map((m) => m.author)).size).toBe(64);
			expect(state.messages.every((m) => m.clientOperationId === "full-" + epoch)).toBe(true);
			expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, successorEpoch: epoch + 1 });
			await creator.room.adoptCreatorSuccessor();
			expect(hex(creator.stateBytes())).toBe(hex(bytes));
		}
		const bytes = creator.stateBytes();
		await fixture.stop(creator);
		const reopened = await fixture.open(0, { reopen: true });
		expect(reopened.room.authority().epoch).toBe(4);
		expect(hex(reopened.stateBytes())).toBe(hex(bytes));
		await reopened.room.issue({ action: "message", clientOperationId: "persist", text: "continued", displayTimeMs: 1 });
		expect(reopened.room.projection().messages.some((m) => m.text === "continued")).toBe(true);
	} finally {
		expect(await closeChatSharesRooms()).toEqual([]);
	}
}, 3_600_000);
