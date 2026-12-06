import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openShippingChatCatalogs, type ShippingChatCatalog } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import type { ShippingChatMessage } from "../examples/chat/src/v3-chat-message.js";
import {
	createShippingChatSharesAdmissionPolicy,
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	type ShippingChatShares,
	shippingChatSharesStateBytes,
	shippingChatSharesWindowBytes,
	shippingChatV6LanesState,
} from "../examples/chat/src/v3-chat-shares.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";

// Vertical Slice H (Track 1c, rows 321-324): Chat v6 per-author chunked lanes.
//
// 1. Per-move work (projection fold + adoptSharedState + capture continuation + admission policy reserve) stays O(1)
//    (bounded by lane/chunk count, not O(window) ~250 messages) as the 32 KiB window fills, including on heavy-author
//    reclaim at full window cap.
// 2. Exact observational equivalence against flat v5/v6 on message ordering, exact retry, conflict, departed-first then
//    over-guarantee oldest-first reclaim, exact flat per-row byte charges (including the hoisted author bytes),
//    capacityAllocation updates, snapshot import/rollover, and migrationRecord validation.

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);
const OBJECT = "creator:chat-v6-lanes-flat";
const acl = encodeCanonical({
	epoch: 0,
	kind: "drp-v3-latched-acl",
	members: [A, B, C].map((author, index) => ({
		author,
		finalityKey: index === 0 ? author : null,
		groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
	})),
	objectId: OBJECT,
	permissionless: false,
	version: 3,
});
const v6: ShippingChatCatalog = openShippingChatCatalogs().shared;

interface ProjectionView {
	readonly messages: readonly ShippingChatMessage[];
	readonly capacity: ShippingChatShares;
	readonly epoch?: number;
}
type FoldApplication = V3RoomApplication<ProjectionView> & {
	foldAcceptedOperations: NonNullable<V3RoomApplication<ProjectionView>["foldAcceptedOperations"]>;
};

let sequence = 0;
function required<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new TypeError(`missing ${label}`);
	return value;
}

const accepted = (author: string, id: string, text = "x", displayTimeMs = 1): V3RoomAcceptedOperation => {
	sequence++;
	return Object.freeze({
		author,
		authorSequence: sequence,
		logicalTime: sequence,
		operation: Object.freeze({ action: "message", clientOperationId: id, displayTimeMs, text }),
		operationCount: 1,
		operationIndex: 0,
		vertexDigest: sequence.toString(16).padStart(64, "0"),
	}) as V3RoomAcceptedOperation;
};

const acceptedOperation = (author: string, operation: Readonly<Record<string, unknown>>): V3RoomAcceptedOperation => {
	sequence++;
	return Object.freeze({
		author,
		authorSequence: sequence,
		logicalTime: sequence,
		operation: Object.freeze(operation),
		operationCount: 1,
		operationIndex: 0,
		vertexDigest: sequence.toString(16).padStart(64, "0"),
	}) as V3RoomAcceptedOperation;
};

function keyedReadsAndSetOps(run: () => void): { reads: number; setAdds: number } {
	const weak = vi.spyOn(WeakMap.prototype, "get");
	const strong = vi.spyOn(Map.prototype, "get");
	const setAdd = vi.spyOn(Set.prototype, "add");
	try {
		run();
		return {
			reads: weak.mock.calls.length + strong.mock.calls.length,
			setAdds: setAdd.mock.calls.length,
		};
	} finally {
		vi.restoreAllMocks();
	}
}

async function createApp(): Promise<FoldApplication> {
	return (await createShippingV3ChatApplication({
		catalog: v6.catalog,
		blueprintDigest: v6.blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: acl,
	})) as unknown as FoldApplication;
}

async function moveWork(size: number): Promise<{ fold: number; foldSetAdds: number; reserve: number; window: number }> {
	const app = await createApp();
	const prefix = Array.from({ length: size }, (_, n) => accepted(n % 2 === 0 ? B : C, `p${n}`));
	const projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: prefix });
	const held = app.foldAcceptedOperations({ projection, operations: [accepted(A, "warm")] });
	let next: ProjectionView | undefined;
	const foldStats = keyedReadsAndSetOps(() => {
		next = app.foldAcceptedOperations({ projection: held, operations: [accepted(A, "measured")] });
	});
	const window = required(next, "folded projection").messages.length;
	const migration = app.migration;
	if (migration === undefined) throw new TypeError("v6 declares no migration");
	const policy = createShippingChatSharesAdmissionPolicy({
		aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", acl)).toString("hex"),
		epoch: 0,
		exactCanonicalLatchedAclBytes: acl,
		authenticatedApplicationStateBytes: migration.canonicalStateBytes(projection),
		exactCanonicalGenesisStateBytes: createShippingChatSharesGenesisStateBytes({
			exactCanonicalLatchedAclBytes: acl,
			version: 6,
		}),
	});
	const warm = policy.reserve(
		{ action: "message", clientOperationId: "warm", displayTimeMs: 1, text: "x" },
		{ author: A }
	);
	if (warm.kind !== "fresh") throw new TypeError(`warm reservation was ${warm.kind}`);
	warm.commit();
	let kind = "";
	const reserveStats = keyedReadsAndSetOps(() => {
		kind = policy.reserve(
			{ action: "message", clientOperationId: "measured", displayTimeMs: 1, text: "x" },
			{ author: A }
		).kind;
	});
	if (kind !== "fresh") throw new TypeError(`measured reservation was ${kind}`);
	return { fold: foldStats.reads, foldSetAdds: foldStats.setAdds, reserve: reserveStats.reads, window };
}

function flatRecordBytes(message: ShippingChatMessage): number {
	return encodeCanonical(message).byteLength;
}

function capacityFor(authors: readonly string[], epoch: number): ShippingChatShares {
	const sorted = [...authors].sort();
	const budget = shippingChatSharesWindowBytes(OBJECT, sorted.length, 6);
	const allowance = Math.floor(shippingChatSharesWindowBytes(OBJECT, 16, 6) / 16);
	const share = sorted.length === 0 ? 0 : Math.floor(budget / sorted.length);
	const remainder = sorted.length === 0 ? 0 : budget % sorted.length;
	return {
		version: 3,
		basisObjectId: OBJECT,
		allowanceBytes: allowance,
		windowBytes: budget,
		allocations: sorted.map((author, index) => [author, share + (index < remainder ? 1 : 0), epoch] as const),
	};
}

class FlatReference {
	messages: ShippingChatMessage[] = [];
	capacity: ShippingChatShares;
	constructor(capacity: ShippingChatShares) {
		this.capacity = capacity;
	}
	private rowOf(author: string): number {
		return this.capacity.allocations.findIndex(([holder]) => holder === author);
	}
	private reclaim(): void {
		for (;;) {
			const total = this.messages.reduce((sum, row) => sum + flatRecordBytes(row), 0);
			if (total <= this.capacity.windowBytes) return;
			let index = this.messages.findIndex((row) => this.rowOf(row.author) < 0);
			if (index < 0) {
				const charges = new Map<string, number>();
				for (const row of this.messages) charges.set(row.author, (charges.get(row.author) ?? 0) + flatRecordBytes(row));
				index = this.messages.findIndex((row) => {
					const slot = this.rowOf(row.author);
					const alloc = this.capacity.allocations[slot];
					return alloc !== undefined && (charges.get(row.author) ?? 0) > alloc[1];
				});
			}
			if (index < 0) throw new Error("cannot fit");
			this.messages.splice(index, 1);
		}
	}
	applyMessage(author: string, clientOperationId: string, displayTimeMs: number, text: string): void {
		const held = this.messages.findIndex((row) => row.author === author && row.clientOperationId === clientOperationId);
		if (held >= 0) {
			const prior = required(this.messages[held], "held message");
			if (prior.displayTimeMs !== displayTimeMs || prior.text !== text) throw new Error("conflict");
			this.messages.splice(held, 1);
			this.messages.push(prior);
			return;
		}
		if (this.rowOf(author) < 0) throw new Error("no share");
		const message: ShippingChatMessage = { author, clientOperationId, displayTimeMs, text };
		if (flatRecordBytes(message) > this.capacity.allowanceBytes) throw new Error("over allowance");
		this.messages.push(message);
		this.reclaim();
	}
	applyCapacity(capacity: ShippingChatShares): void {
		this.capacity = capacity;
		this.reclaim();
	}
	totalBytes(): number {
		return this.messages.reduce((sum, row) => sum + flatRecordBytes(row), 0);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
});

describe("Chat v6 per-author chunked lanes (Slice H, rows 321-324)", () => {
	it("a light author's fold step, adoption copies, and reservation stay O(1) at 20 vs 250 messages", async () => {
		const debug = [process.env.TS_DRP_DEBUG_PROJECTION_FOLD, process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT] as const;
		delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
		delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
		try {
			const small = await moveWork(20);
			const large = await moveWork(250);
			console.info(`SLICE_H_MOVE_WORK ${JSON.stringify({ small, large })}`);
			expect(large.window).toBeGreaterThan(small.window * 8);
			expect(large.fold).toBe(small.fold);
			expect(large.foldSetAdds).toBe(small.foldSetAdds);
			expect(large.reserve).toBe(small.reserve);
		} finally {
			if (debug[0] !== undefined) process.env.TS_DRP_DEBUG_PROJECTION_FOLD = debug[0];
			if (debug[1] !== undefined) process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = debug[1];
		}
	});

	it("a heavy author's fold and reservation triggering reclaim at full 32 KiB window stay bounded by chunks/lanes", async () => {
		const debug = [process.env.TS_DRP_DEBUG_PROJECTION_FOLD, process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT] as const;
		delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
		delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
		try {
			const app = await createApp();
			// Fill the 32 KiB window: light author C holds ~60 msgs (under its ~10 KiB guarantee), heavy author B fills
			// the rest (~190 msgs, borrowing from A and C), so every subsequent B move reclaims B's oldest message.
			const prefix = [
				...Array.from({ length: 60 }, (_, n) => accepted(C, `c${n}`)),
				...Array.from({ length: 205 }, (_, n) => accepted(B, `b${n}`)),
			];
			let projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: prefix });
			projection = app.foldAcceptedOperations({ projection, operations: [accepted(B, "b-warm")] });
			const windowBefore = projection.messages.length;
			let after: ProjectionView | undefined;
			const foldStats = keyedReadsAndSetOps(() => {
				after = app.foldAcceptedOperations({ projection, operations: [accepted(B, "b-reclaim")] });
			});
			const afterView = required(after, "reclaim projection");
			expect(windowBefore).toBeGreaterThan(220);
			expect(afterView.messages.length).toBeGreaterThan(220);
			// Reclaim must have evicted B's oldest message (not C's light-holder messages at the front).
			const first = required(afterView.messages[0], "oldest retained message");
			expect(first.author).toBe(C);
			expect(first.clientOperationId).toBe("c0");

			const migration = required(app.migration, "v6 migration");
			const policy = createShippingChatSharesAdmissionPolicy({
				aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", acl)).toString("hex"),
				epoch: 0,
				exactCanonicalLatchedAclBytes: acl,
				authenticatedApplicationStateBytes: migration.canonicalStateBytes(projection),
				exactCanonicalGenesisStateBytes: createShippingChatSharesGenesisStateBytes({
					exactCanonicalLatchedAclBytes: acl,
					version: 6,
				}),
			});
			const warm = policy.reserve(
				{ action: "message", clientOperationId: "r-warm", displayTimeMs: 1, text: "x" },
				{ author: B }
			);
			if (warm.kind !== "fresh") throw new TypeError(`warm reservation was ${warm.kind}`);
			warm.commit();
			let kind = "";
			const reserveStats = keyedReadsAndSetOps(() => {
				kind = policy.reserve(
					{ action: "message", clientOperationId: "r-reclaim", displayTimeMs: 1, text: "x" },
					{ author: B }
				).kind;
			});
			expect(kind).toBe("fresh");
			console.info(
				`SLICE_H_RECLAIM_WORK ${JSON.stringify({
					window: windowBefore,
					fold: foldStats.reads,
					foldSetAdds: foldStats.setAdds,
					reserve: reserveStats.reads,
				})}`
			);
			// Bounded by chunks + lanes (~16 chunks + 3 lanes), never O(window) (~1300 fold / ~550 reserve).
			expect(foldStats.reads).toBeLessThanOrEqual(120);
			expect(foldStats.setAdds).toBeLessThanOrEqual(80);
			expect(reserveStats.reads).toBeLessThanOrEqual(120);
		} finally {
			if (debug[0] !== undefined) process.env.TS_DRP_DEBUG_PROJECTION_FOLD = debug[0];
			if (debug[1] !== undefined) process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = debug[1];
		}
	});

	it("matches flat v5/v6 exactly on ordering, retries, conflicts, departed-first + surplus reclaim, exact row bytes, rollover and migration", async () => {
		const app = await createApp();
		const migration = required(app.migration, "v6 migration");
		let projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] });
		const ref = new FlatReference(projection.capacity);

		let seed = 0x51c3;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return (seed >>> 8) % bound;
		};
		const rosters = [
			[A, B, C],
			[A, B], // C departs!
			[A, B, D], // D joins while C is departed!
			[A, B, C, D], // C returns!
			[A, C, D], // B departs!
		] as const;

		let acceptedOps = 0;
		let refusedOps = 0;
		let capacityUpdates = 0;
		let rollovers = 0;

		for (let step = 0; step < 260; step++) {
			// Enable debug cross-checks periodically to verify shared==clone and continuation==full capture.
			if (step % 40 === 0) {
				process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
				process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = "1";
			} else {
				delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
				delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
			}

			// Periodically exercise snapshot import / rollover through authenticatedBase.
			if (step > 0 && step % 65 === 0) {
				const bytes = migration.canonicalStateBytes(projection);
				const restored = restoreShippingChatSharesState(bytes, 6);
				expect(restored.charges?.total).toBe(ref.totalBytes());
				projection = app.projectAcceptedOperations({
					authenticatedBase: Object.freeze({
						blueprintDigest: v6.blueprintDigest,
						epoch: rollovers + 1,
						exactCanonicalApplicationStateBytes: bytes,
						objectId: OBJECT,
						stateDigest: "0".repeat(64),
					}),
					currentEpochOperations: [],
				});
				expect(projection.messages).toEqual(ref.messages);
				rollovers++;
				continue;
			}

			const roll = next(20);
			if (roll === 0) {
				const roster = required(rosters[next(rosters.length)], "roster");
				const nextCap = capacityFor(roster, step);
				const op = acceptedOperation(A, {
					action: "capacityAllocation",
					capacity: nextCap,
					epoch: step,
					aclDigest: "e".repeat(64),
				});
				ref.applyCapacity(nextCap);
				projection = app.foldAcceptedOperations({ projection, operations: [op] });
				capacityUpdates++;
			} else {
				const author = required([A, B, C, D][next(4)], "author");
				const id = `m-${next(45)}`;
				const text = next(4) === 0 ? "z".repeat(1 + next(1400)) : `msg-${id}`;
				const displayTimeMs = next(5) === 0 ? 2 : 1;
				let refOk = true;
				try {
					ref.applyMessage(author, id, displayTimeMs, text);
				} catch {
					refOk = false;
				}
				let v6Ok = true;
				try {
					projection = app.foldAcceptedOperations({
						projection,
						operations: [accepted(author, id, text, displayTimeMs)],
					});
				} catch {
					v6Ok = false;
				}
				expect(v6Ok, `step ${step}: acceptance parity`).toBe(refOk);
				if (v6Ok) acceptedOps++;
				else refusedOps++;
			}

			expect(projection.messages, `step ${step}: exact ordered messages`).toEqual(ref.messages);
			// Locked owner byte-budget condition: exact flat per-row canonical byte sum matches window charges.
			const restored = restoreShippingChatSharesState(migration.canonicalStateBytes(projection), 6);
			expect(restored.charges?.total, `step ${step}: exact flat row byte sum`).toBe(ref.totalBytes());
		}

		expect(acceptedOps).toBeGreaterThan(100);
		expect(refusedOps).toBeGreaterThan(10);
		expect(capacityUpdates).toBeGreaterThan(3);
		expect(rollovers).toBeGreaterThanOrEqual(3);

		// MigrationRecord: valid inherited state is accepted on an empty target; tampered bytes/charges are refused.
		const sourceBytes = migration.canonicalStateBytes(projection);
		const prepared = migration.prepare([], sourceBytes);
		expect(restoreShippingChatSharesState(prepared.exactCanonicalApplicationStateBytes, 6).charges?.total).toBe(
			ref.totalBytes()
		);
		const target = await createApp();
		const targetGenesis = target.projectAcceptedOperations({
			authenticatedBase: undefined,
			currentEpochOperations: [],
		});
		const inheritedState = decodeCanonical(sourceBytes) as Record<string, unknown>;
		const migrated = target.foldAcceptedOperations({
			projection: targetGenesis,
			operations: [
				acceptedOperation(A, {
					action: "migrationRecord",
					record: {
						version: 2,
						kind: "ts-drp-v3-room-migration-record",
						archivePolicy: "retain-source",
						authorityKind: "creator-ed25519-registered-vertex-v1",
						sourceCreatorAuthor: A,
						targetCreatorAuthor: A,
						targetEpoch: 0,
						applicationState: inheritedState,
					},
				}),
			],
		});
		expect(migrated.messages).toEqual(ref.messages);
		const badState = { ...inheritedState, charges: { total: 0 } };
		expect(() =>
			target.foldAcceptedOperations({
				projection: targetGenesis,
				operations: [
					acceptedOperation(A, {
						action: "migrationRecord",
						record: {
							version: 2,
							kind: "ts-drp-v3-room-migration-record",
							archivePolicy: "retain-source",
							authorityKind: "creator-ed25519-registered-vertex-v1",
							sourceCreatorAuthor: A,
							targetCreatorAuthor: A,
							targetEpoch: 0,
							applicationState: badState,
						},
					}),
				],
			})
		).toThrow();
	});

	it("worst-case 250 single-row departed lanes stay strictly within the 32 KiB SHIPPING_CHAT_CAPACITY_STATE_LIMITS ceiling", () => {
		const holders = Array.from({ length: 16 }, (_, n) => (n + 1).toString(16).padStart(2, "0").repeat(32));
		const capacity = capacityFor(holders, 0);
		const minFlatBytes = flatRecordBytes({ author: A, clientOperationId: "a", displayTimeMs: 0, text: "a" });
		const maxMessages = Math.floor(capacity.windowBytes / minFlatBytes);
		const messages: ShippingChatMessage[] = Array.from({ length: maxMessages }, (_, n) => ({
			author: (n + 1000).toString(16).padStart(64, "0"),
			clientOperationId: "a",
			displayTimeMs: 0,
			text: "a",
		}));
		const lanesState = shippingChatV6LanesState({ messages, capacity });
		const encoded = shippingChatSharesStateBytes(lanesState, 6);
		expect(lanesState.lanes.length).toBe(maxMessages);
		expect(lanesState.charges.total).toBeLessThanOrEqual(capacity.windowBytes);
		expect(encoded.byteLength).toBeLessThanOrEqual(32_768);
		expect(restoreShippingChatSharesState(encoded, 6).messages).toEqual(messages);
	});
});
