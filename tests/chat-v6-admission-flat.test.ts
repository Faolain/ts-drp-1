import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openShippingChatCatalogs, type ShippingChatCatalog } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import {
	createShippingChatSharesAdmissionPolicy,
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	shippingChatSharesStateBytes,
} from "../examples/chat/src/v3-chat-shares.js";
import type {
	V3RoomAcceptedOperation,
	V3RoomApplication,
	V3RoomProjectionAuthority,
} from "../packages/node/src/v3-room.js";

// Row 183 amendment (admission, delta not history): one reservation of the Chat shares native admission policy does
// work that does not grow with the window. Before this, every `reserve` recomputed every window charge (a canonical
// encode per message) and captured the whole joined state again (encode, decode, every row's field checks). The
// policy now keeps an admission account for its committed window and checks only the reservation's own new rows.
// Measured at 20 and 250 base messages: main-realm field checks (RegExp tests, own-key reads) and string encodes
// (TextEncoder) during one ordinary reservation, after one warm reservation and commit.

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const OBJECT = "creator:chat-v6-admission-flat";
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
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const aclDigest = hex(hashDomain("ts-drp/latched-acl/v3", acl));
const v6: ShippingChatCatalog = openShippingChatCatalogs().shared;
let sequence = 0;
const accepted = (author: string, id: string): V3RoomAcceptedOperation => {
	sequence++;
	return Object.freeze({
		author,
		authorSequence: sequence,
		logicalTime: sequence,
		operation: Object.freeze({ action: "message", clientOperationId: id, displayTimeMs: 1, text: "x" }),
		operationCount: 1,
		operationIndex: 0,
		vertexDigest: sequence.toString(16).padStart(64, "0"),
	}) as V3RoomAcceptedOperation;
};
type MessageOperation = { action: string; clientOperationId: string; displayTimeMs: number; text: string };
const message = (id: string): MessageOperation => ({
	action: "message",
	clientOperationId: id,
	displayTimeMs: 1,
	text: "x",
});

/**
 * An admission policy over an authenticated v6 base of `size` messages.
 * @param size - The base window's message count.
 * @returns The policy.
 */
async function policyOver(size: number): Promise<ReturnType<typeof createShippingChatSharesAdmissionPolicy>> {
	const app = (await createShippingV3ChatApplication({
		catalog: v6.catalog,
		blueprintDigest: v6.blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: acl,
	})) as unknown as V3RoomApplication<{ messages: readonly unknown[] } & V3RoomProjectionAuthority>;
	const migration = app.migration;
	if (migration === undefined) throw new TypeError("v6 declares no migration");
	const prefix = Array.from({ length: size }, (_, n) => accepted(n % 2 === 0 ? B : C, `b${n}`));
	const sealed = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: prefix });
	return createShippingChatSharesAdmissionPolicy({
		aclDigest,
		epoch: 0,
		exactCanonicalLatchedAclBytes: acl,
		authenticatedApplicationStateBytes: migration.canonicalStateBytes(sealed),
		exactCanonicalGenesisStateBytes: createShippingChatSharesGenesisStateBytes({
			exactCanonicalLatchedAclBytes: acl,
			version: 6,
		}),
	});
}

/**
 * Field checks and string encodes during one ordinary reservation over a base of `size` messages.
 * @param size - The base window's message count.
 * @returns The work and the reservation's outcome.
 */
async function reserveWork(size: number): Promise<{ checks: number; kind: string }> {
	// The production path: a run under a debug flag (whose cross-checks recompute in full by design) measures without it.
	const debug = [process.env.TS_DRP_DEBUG_PROJECTION_FOLD, process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT] as const;
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
	try {
		return await measureReserve(size);
	} finally {
		if (debug[0] !== undefined) process.env.TS_DRP_DEBUG_PROJECTION_FOLD = debug[0];
		if (debug[1] !== undefined) process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = debug[1];
	}
}

/**
 * One measured reservation after a warm reservation and commit.
 * @param size - The base window's message count.
 * @returns The work and the reservation's outcome.
 */
async function measureReserve(size: number): Promise<{ checks: number; kind: string }> {
	const policy = await policyOver(size);
	const warm = policy.reserve(message("warm"), { author: A });
	if (warm.kind !== "fresh") throw new TypeError(`warm reservation was ${warm.kind}`);
	warm.commit();
	const tests = vi.spyOn(RegExp.prototype, "test");
	const keys = vi.spyOn(Reflect, "ownKeys");
	const encodes = vi.spyOn(TextEncoder.prototype, "encode");
	const reservation = policy.reserve(message("measured"), { author: A });
	const checks = tests.mock.calls.length + keys.mock.calls.length + encodes.mock.calls.length;
	vi.restoreAllMocks();
	return { checks, kind: reservation.kind };
}

/**
 * Map-iterator steps during one reservation by A after `earlier` committed reservations of B and C in the checkpoint.
 * @param earlier - How many reservations of B and C (alternating) are committed first.
 * @returns The steps and the reservation's outcome.
 */
async function allowanceWork(earlier: number): Promise<{ steps: number; kind: string }> {
	const debug = [process.env.TS_DRP_DEBUG_PROJECTION_FOLD, process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT] as const;
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
	try {
		const policy = await policyOver(20);
		for (let n = 0; n < earlier; n++) {
			const reservation = policy.reserve(message(`e${n}`), { author: n % 2 === 0 ? B : C });
			if (reservation.kind !== "fresh") throw new TypeError(`earlier reservation ${n} was ${reservation.kind}`);
			reservation.commit();
		}
		const warm = policy.reserve(message("warm"), { author: A });
		if (warm.kind !== "fresh") throw new TypeError(`warm reservation was ${warm.kind}`);
		warm.commit();
		const iterator = Object.getPrototypeOf(new Map().values()) as { next(): unknown };
		const steps = vi.spyOn(iterator, "next");
		const reservation = policy.reserve(message("measured"), { author: A });
		const count = steps.mock.calls.length;
		vi.restoreAllMocks();
		return { steps: count, kind: reservation.kind };
	} finally {
		if (debug[0] !== undefined) process.env.TS_DRP_DEBUG_PROJECTION_FOLD = debug[0];
		if (debug[1] !== undefined) process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = debug[1];
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
});

describe("Chat v6 admission work is flat in the window (row 183 amendment)", () => {
	it("one reservation checks only its own new rows", async () => {
		const small = await reserveWork(20);
		const large = await reserveWork(250);
		console.info(`ROW183_V6_ADMISSION_WORK ${JSON.stringify({ small, large })}`);
		expect(small.kind).toBe("fresh");
		expect(large.kind).toBe("fresh");
		expect(large.checks).toBe(small.checks);
	});

	it("one reservation's allowance check does not grow with the checkpoint's earlier reservations", async () => {
		// The checkpoint allowance (row 183 amendment, item 2): an author's charge is the bytes of its distinct identities
		// reserved in the checkpoint. Measured as map-iterator steps during one reservation by A, after 2 and after 20
		// committed reservations of B and C in the same checkpoint (same base window and window authors).
		const small = await allowanceWork(2);
		const large = await allowanceWork(20);
		console.info(`ROW183_V6_ALLOWANCE_WORK ${JSON.stringify({ small, large })}`);
		expect(small.kind).toBe("fresh");
		expect(large.kind).toBe("fresh");
		expect(large.steps).toBe(small.steps);
	});

	it("the delta joined check equals the full joined capture on a seeded run (debug cross-check)", async () => {
		process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = "1";
		const policy = await policyOver(40);
		let state = 0x2f8f414c;
		const next = (): number => {
			state ^= state << 13;
			state >>>= 0;
			state ^= state >>> 17;
			state ^= state << 5;
			state >>>= 0;
			return state / 0x1_0000_0000;
		};
		const pending: { commit(): unknown; release(): void }[] = [];
		const outcomes = new Map<string, number>();
		for (let step = 0; step < 300; step++) {
			const roll = next();
			if (roll < 0.55) {
				const author = [A, B, C][Math.floor(next() * 3)] as string;
				// Fresh identities, exact retries (the same text) and conflicts (another text) of earlier identities.
				const id = `s${Math.floor(next() * 40)}`;
				const text = next() < 0.85 ? "x" : "conflict";
				const reservation = policy.reserve({ ...message(id), text }, { author });
				outcomes.set(reservation.kind, (outcomes.get(reservation.kind) ?? 0) + 1);
				if (reservation.kind === "fresh") pending.push(reservation);
			} else if (pending.length > 0) {
				const index = Math.floor(next() * pending.length);
				const [reservation] = pending.splice(index, 1);
				if (roll < 0.9) reservation?.commit();
				else reservation?.release();
			}
		}
		console.info(`ROW183_V6_ADMISSION_LAW ${JSON.stringify(Object.fromEntries(outcomes))}`);
		expect(outcomes.get("fresh") ?? 0).toBeGreaterThan(20);
	});

	it("the account holds only the window's authors, so it never grows with the room's history (debug cross-check)", () => {
		// 16 writers hold rows; the base window (an authenticated v6 state) also holds 8 messages of 4 departed authors
		// (no row, absent from the ACL), which the reclaim rule removes first. The holders then write until each reaches
		// its checkpoint allowance, which adds more than the window's headroom plus every departed byte, so every
		// departed message leaves. The debug cross-check, run at every reservation and commit, throws if the account
		// keeps an author with no message in the window (or, for the committed account, an identity the window no
		// longer holds); a throw at reserve time refuses the reservation, so every refusal must be at the allowance.
		process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = "1";
		const holders = Array.from({ length: 16 }, (_, n) => (n + 1).toString(16).padStart(2, "0").repeat(32));
		const departed = Array.from({ length: 4 }, (_, n) => (n + 0xe1).toString(16).repeat(32));
		const manyAcl = encodeCanonical({
			epoch: 0,
			kind: "drp-v3-latched-acl",
			members: holders.map((author, index) => ({
				author,
				finalityKey: index === 0 ? author : null,
				groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
			})),
			objectId: OBJECT,
			permissionless: false,
			version: 3,
		});
		const genesis = createShippingChatSharesGenesisStateBytes({ exactCanonicalLatchedAclBytes: manyAcl, version: 6 });
		const { capacity } = restoreShippingChatSharesState(genesis, 6);
		const row = (
			author: string,
			id: string
		): { author: string; clientOperationId: string; displayTimeMs: number; text: string } => ({
			author,
			clientOperationId: id,
			displayTimeMs: 1,
			text: "x",
		});
		const size = (author: string, id: string): number => encodeCanonical(row(author, id)).byteLength;
		const messages = [
			...departed.flatMap((author, n) => [row(author, `r${n}a`), row(author, `r${n}b`)]),
			...Array.from({ length: 96 }, (_, n) => row(holders[n % holders.length] as string, `h${n}`)),
		];
		const total = messages.reduce((sum, value) => sum + size(value.author, value.clientOperationId), 0);
		const departedBytes = messages
			.filter((value) => departed.includes(value.author))
			.reduce((sum, value) => sum + size(value.author, value.clientOperationId), 0);
		const byHolder = capacity.allocations.map(([author]) =>
			messages
				.filter((value) => value.author === author)
				.reduce((sum, value) => sum + size(value.author, value.clientOperationId), 0)
		);
		const policy = createShippingChatSharesAdmissionPolicy({
			aclDigest: hex(hashDomain("ts-drp/latched-acl/v3", manyAcl)),
			epoch: 0,
			exactCanonicalLatchedAclBytes: manyAcl,
			authenticatedApplicationStateBytes: shippingChatSharesStateBytes(
				{ version: 6, messages, capacity, charges: { total, byHolder } },
				6
			),
			exactCanonicalGenesisStateBytes: genesis,
		});
		const charged = new Map<string, number>();
		const open = new Set(holders);
		let added = 0;
		for (let n = 0; open.size > 0; n++) {
			const author = holders[n % holders.length] as string;
			if (!open.has(author)) continue;
			const reservation = policy.reserve(message(`w${n}`), { author });
			const charge = (charged.get(author) ?? 0) + size(author, `w${n}`);
			if (reservation.kind !== "fresh") {
				// Refused only at the allowance (never by a diverged account).
				expect(reservation.kind).toBe("rejected");
				expect(charge).toBeGreaterThan(capacity.allowanceBytes);
				open.delete(author);
				continue;
			}
			reservation.commit();
			charged.set(author, charge);
			added += size(author, `w${n}`);
		}
		// The window had to shed more than every departed byte, and departed messages are reclaimed first.
		console.info(
			`ROW183_V6_ADMISSION_AUTHORS ${JSON.stringify({ base: total, added, windowBytes: capacity.windowBytes, departedBytes })}`
		);
		expect(total + added - capacity.windowBytes).toBeGreaterThanOrEqual(departedBytes);
	});
});
