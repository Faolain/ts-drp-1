import { encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import { openShippingChatCatalogs, type ShippingChatCatalog } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import { restoreShippingChatSharesState } from "../examples/chat/src/v3-chat-shares.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";

// Row 183 (owner decisions #30 and #32): the format new Chat rooms sign folds a message with canonical work that
// does not grow with the window. At the base that format is v5 (shares): every fold step clones the reducer's input
// and output state through canonical bytes and re-captures the whole window. At the head it is v6: the same rules
// under the shared-state runtime profile, so the library shares the held state, and the shares capture continues
// from the prior projection.

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const acl = encodeCanonical({
	epoch: 0,
	kind: "drp-v3-latched-acl",
	members: [A, B, C].map((author, index) => ({
		author,
		finalityKey: index === 0 ? author : null,
		groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
	})),
	objectId: "creator:chat-shared-state-fold",
	permissionless: false,
	version: 3,
});
const catalogs = openShippingChatCatalogs();
/** The catalog new rooms sign: v6 (`shared`) where it exists, else v5 (`shares`). */
const newRoom: ShippingChatCatalog = (catalogs as { shared?: ShippingChatCatalog }).shared ?? catalogs.shares;
type AnyApplication = V3RoomApplication<object>;
interface Message {
	readonly author: string;
	readonly clientOperationId: string;
	readonly displayTimeMs: number;
	readonly text: string;
}
interface Capacity {
	readonly allowanceBytes: number;
	readonly windowBytes: number;
	readonly allocations: readonly (readonly [string, number, number])[];
}
const application = async (format: ShippingChatCatalog): Promise<AnyApplication> =>
	(await createShippingV3ChatApplication({
		catalog: format.catalog,
		blueprintDigest: format.blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: acl,
	})) as unknown as AnyApplication;

let sequence = 0;
const message = (author: string, id: string, text = `hello ${id}`): V3RoomAcceptedOperation => {
	sequence++;
	return Object.freeze({
		author,
		authorSequence: sequence,
		logicalTime: sequence,
		operation: Object.freeze({ action: "message", clientOperationId: id, displayTimeMs: 1_791_662_400_000, text }),
		operationCount: 1,
		operationIndex: 0,
		vertexDigest: sequence.toString(16).padStart(64, "0"),
	}) as V3RoomAcceptedOperation;
};

afterEach(() => {
	observeCanonicalCalls(undefined);
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
});

/**
 * Canonical encode calls and bytes while one message is folded into a window of `size` messages, and the window's
 * own canonical size.
 * @param size - The window's message count.
 * @returns Encode calls, bytes encoded, and the window's canonical size.
 */
async function foldWork(size: number): Promise<{ encodes: number; bytes: number; stateBytes: number }> {
	const app = await application(newRoom);
	const prefix = Array.from({ length: size }, (_, n) => message(n % 2 === 0 ? A : B, `s${size}-${n}`));
	const projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: prefix });
	const step = app.foldAcceptedOperations;
	if (step === undefined) throw new TypeError("the new-room format declares no fold");
	// One step first, so the held state and the capture memo exist (the room's steady state).
	const held = step({ projection, operations: [message(C, `s${size}-warm`)] });
	let encodes = 0;
	let bytes = 0;
	observeCanonicalCalls((kind, byteLength) => {
		if (kind !== "encode") return;
		encodes++;
		bytes += byteLength;
	});
	const next = step({ projection: held, operations: [message(A, `s${size}-next`)] });
	observeCanonicalCalls(undefined);
	return { encodes, bytes, stateBytes: app.migration?.canonicalStateBytes(next).byteLength ?? 0 };
}

describe("Chat new-room format fold (row 183)", () => {
	it("a fold step's canonical work does not grow with the window", async () => {
		const small = await foldWork(8);
		const large = await foldWork(96);
		console.info(
			`ROW183_FOLD_WORK ${JSON.stringify({ artifact: newRoom.catalog.resolve(newRoom.blueprintDigest).artifactId, small, large })}`
		);
		expect(large.stateBytes, "the window grew").toBeGreaterThan(small.stateBytes * 4);
		expect(large.encodes - small.encodes, "encode calls per fold step").toBeLessThanOrEqual(0);
		const growth = (large.bytes - small.bytes) / (large.stateBytes - small.stateBytes);
		expect(growth, "bytes encoded per byte of window").toBeLessThan(0.05);
	});

	it("debug mode cross-checks the shared path and the capture continuation on every step", async () => {
		process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
		process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = "1";
		const app = await application(newRoom);
		const step = requiredValue(app.foldAcceptedOperations);
		let projection = app.projectAcceptedOperations({
			authenticatedBase: undefined,
			currentEpochOperations: [message(A, "d-0"), message(B, "d-1")],
		});
		for (let n = 2; n < 40; n++) projection = step({ projection, operations: [message([A, B, C][n % 3], `d-${n}`)] });
		// An exact retry refreshes its message; a conflicting one refuses identically on both paths.
		projection = step({ projection, operations: [message(A, "d-3")] });
		expect(() => step({ projection, operations: [message(A, "d-3", "different")] })).toThrow();
	});

	it("v6 projects every operation sequence as the full-recompute rule does (carried charges equal recomputed)", async () => {
		const v6 = await application(newRoom);
		let p6 = v6.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] }) as {
			messages: readonly Message[];
			capacity: Capacity;
		};
		// The reference: v5's rule over v6's share record, every charge recomputed from the window on every step.
		let messages: Message[] = [...p6.messages];
		const capacity = p6.capacity;
		const size = (message: Message): number => encodeCanonical(message).byteLength;
		const rowOf = (author: string): number => capacity.allocations.findIndex(([holder]) => holder === author);
		const reference = (author: string, operation: Readonly<Record<string, unknown>>): Message[] => {
			const message: Message = {
				author,
				clientOperationId: operation.clientOperationId as string,
				displayTimeMs: operation.displayTimeMs as number,
				text: operation.text as string,
			};
			const held = messages.findIndex((m) => m.author === author && m.clientOperationId === message.clientOperationId);
			if (held >= 0) {
				const prior = messages[held];
				if (prior.text !== message.text || prior.displayTimeMs !== message.displayTimeMs) throw new Error("conflict");
				return [...messages.slice(0, held), ...messages.slice(held + 1), prior];
			}
			if (rowOf(author) < 0) throw new Error("no share");
			if (size(message) > capacity.allowanceBytes) throw new Error("over the allowance");
			const next = [...messages, message];
			for (;;) {
				const total = next.reduce((sum, m) => sum + size(m), 0);
				if (total <= capacity.windowBytes) return next;
				const charge = (holder: string): number =>
					next.filter((m) => m.author === holder).reduce((sum, m) => sum + size(m), 0);
				let index = next.findIndex((m) => rowOf(m.author) < 0);
				if (index < 0) index = next.findIndex((m) => charge(m.author) > capacity.allocations[rowOf(m.author)][1]);
				next.splice(index, 1);
			}
		};
		let seed = 7;
		const next = (n: number): number => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % n;
		for (let n = 0; n < 220; n++) {
			const author = [A, B, C][next(3)];
			const id = `r-${next(60)}`;
			const operation = message(author, id, next(4) === 0 ? "x".repeat(1 + next(1900)) : `hello ${id}`);
			let expected: Message[] | undefined;
			let e6: unknown;
			try {
				expected = reference(operation.author, operation.operation);
			} catch {
				expected = undefined;
			}
			try {
				p6 = requiredValue(v6.foldAcceptedOperations).call(v6, {
					projection: p6,
					operations: [operation],
				}) as typeof p6;
			} catch (error) {
				e6 = error;
			}
			expect(e6 === undefined, `step ${n}: v6 refuses what the reference refuses`).toBe(expected !== undefined);
			if (expected !== undefined) messages = expected;
			const restored = restoreShippingChatSharesState(requiredValue(v6.migration).canonicalStateBytes(p6), 6);
			expect(p6.messages, `step ${n}: ordered messages`).toEqual(messages);
			expect(restored.messages, `step ${n}: restored messages`).toEqual(messages);
			expect(restored.charges?.total, `step ${n}: exact flat row byte sum`).toBe(
				messages.reduce((sum, m) => sum + size(m), 0)
			);
		}
	});
});
