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
	const digest = "a92842766f1688fc4edfdf3290a1be590577f1678035ca9c24bdcb218d20ae86";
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
	expect(replaced.allocations.at(-1)).toEqual([authors[64], 1963, 3]);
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
		charges: { total: 131072 },
		capacity: {
			...capacity,
			allowanceBytes: 131072,
			windowBytes: 131072,
			allocations: capacity.allocations.map(([author]) => [author, 131072, Number.MAX_SAFE_INTEGER]),
		},
	}).length;
	expect(widest).toBe(5419);
	expect(capacity.windowBytes).toBe(131072 - widest - 2);
	expect(capacity.allowanceBytes).toBe(1963);
	expect(64 * capacity.allowanceBytes + widest).toBeLessThan(131072);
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
		expect(base.length).toBeLessThan(131072);
		// Header and allocations occupy 4,900 bytes. Each singleton lane costs
		// 1,950 bytes until seq 64, then 1,951 as the zigzag varint grows.
		expect(base.length).toBe(4900 + (epoch === 0 ? 63 * 1950 + 1951 : 64 * 1951));
		const restored = restoreShippingChatSharesState(base, 7);
		expect(restored.charges?.total).toBe(64 * 1963);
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
	const messages = Array.from({ length: 1008 }, (_, i) => ({
		author: (i % 72).toString(16).padStart(64, "0"),
		clientOperationId: String.fromCharCode(65 + Math.floor(i / 72)),
		text: "x",
		displayTimeMs: 0,
	}));
	const wire = shippingChatV6LanesState({ capacity, messages });
	expect(restoreShippingChatSharesState(shippingChatSharesStateBytes(wire), 7).messages).toHaveLength(messages.length);
});

it("seals and reopens a native SQLite v7 room with 64 writer shares", async () => {
	try {
		const fixture = await chatSharesRoomFixture({
			format: "v7",
			members: Array.from({ length: 63 }, () => "genesis" as const),
			genesisStateBytes: (input) => createShippingChatSharesGenesisStateBytes({ ...input, version: 7 }),
		});
		const creator = await fixture.open(0);
		await creator.room.issue({ action: "message", clientOperationId: "persist", text: "checkpoint", displayTimeMs: 1 });
		expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, successorEpoch: 1 });
		await creator.room.adoptCreatorSuccessor();
		const bytes = creator.stateBytes();
		await fixture.stop(creator);
		const reopened = await fixture.open(0, { reopen: true });
		expect(reopened.room.authority().epoch).toBe(1);
		expect(hex(reopened.stateBytes())).toBe(hex(bytes));
		expect(reopened.room.projection().capacity.allocations).toHaveLength(64);
		expect(reopened.room.projection().messages[0]?.text).toBe("checkpoint");
	} finally {
		expect(await closeChatSharesRooms()).toEqual([]);
	}
}, 120000);
