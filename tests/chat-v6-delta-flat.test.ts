import { encodeCanonical } from "@ts-drp/canonical";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openShippingChatCatalogs, type ShippingChatCatalog } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";

// Row 183 amendment (delta, not history): one Chat v6 operation does work that does not grow with the window.
// - The reducer (examples/chat/shares-v6-blueprint) does not re-check the messages it holds, and it does not recompute
//   the window's charges: its held state is its own output, the authenticated genesis or a digest-authenticated
//   import, and the charges ride in the state, moved by each operation's delta.
// - The shares capture continuation proves each frozen message node once and checks only new rows.
// Measured at 20 and 250 held messages. The reducer runs here from its authoring source in a plain vm context (the
// sandbox gives no counters), with its check and size functions wrapped to count calls on held messages; the
// projection's row checks are the main realm's field checks (RegExp tests and own-key reads) during one fold step.

const ROOT = resolve(import.meta.dirname, "..");
const SOURCE = "examples/chat/shares-v6-blueprint";
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

interface Reducers {
	readonly messageReducer: (input: unknown) => { state: unknown; output: unknown };
	readonly counts: { heldRowChecks: number };
	readonly held: WeakSet<object>;
}

/**
 * The v6 reducers from the authoring source, with `captureMessage`, `recordBytes` and `exactKeys` counting calls whose
 * argument is a message the operation's input state holds.
 * @returns The message reducer and its counters.
 */
function instrumentedReducers(): Reducers {
	const context = createContext({});
	runInContext(readFileSync(resolve(ROOT, SOURCE, "blueprint.ts"), "utf8"), context);
	const counts = { heldRowChecks: 0 };
	const held = new WeakSet<object>();
	const scope = context as Record<string, unknown>;
	for (const name of ["captureMessage", "recordBytes", "exactKeys"]) {
		const original = scope[name] as ((value: unknown, ...rest: unknown[]) => unknown) | undefined;
		if (typeof original !== "function") continue;
		scope[name] = (value: unknown, ...rest: unknown[]): unknown => {
			if (value !== null && typeof value === "object" && held.has(value)) counts.heldRowChecks++;
			return original(value, ...rest);
		};
	}
	return { messageReducer: scope.messageReducer as Reducers["messageReducer"], counts, held };
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<string | symbol, unknown>)[key]);
		Object.freeze(value);
	}
	return value;
}

const tiny = (id: string) => ({ action: "message", clientOperationId: id, displayTimeMs: 1, text: "x" });

/**
 * Held-message checks while the reducer applies one message to a window of `size` messages.
 * @param size - The window's message count.
 * @returns The checks and the window size the reducer held.
 */
function reducerWork(size: number): { checks: number; held: number } {
	const reducers = instrumentedReducers();
	const authoring = JSON.parse(readFileSync(resolve(ROOT, SOURCE, "blueprint.json"), "utf8")) as {
		conformance: { initialState: unknown };
	};
	let state: unknown = deepFreeze(structuredClone(authoring.conformance.initialState));
	for (let n = 0; n < size; n++)
		state = deepFreeze(
			reducers.messageReducer({
				state,
				operation: tiny(`h${n}`),
				executionContext: { author: n % 2 === 0 ? A : B },
			}).state
		);
	const messages = (state as { messages: readonly object[] }).messages;
	for (const message of messages) reducers.held.add(message);
	reducers.counts.heldRowChecks = 0;
	reducers.messageReducer({ state, operation: tiny("next"), executionContext: { author: A } });
	return { checks: reducers.counts.heldRowChecks, held: messages.length };
}

const acl = encodeCanonical({
	epoch: 0,
	kind: "drp-v3-latched-acl",
	members: [A, B, C].map((author, index) => ({
		author,
		finalityKey: index === 0 ? author : null,
		groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
	})),
	objectId: "creator:chat-v6-delta-flat",
	permissionless: false,
	version: 3,
});
const catalogs = openShippingChatCatalogs();
const v6: ShippingChatCatalog = catalogs.shared;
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

/**
 * Main-realm field checks (RegExp tests, own-key reads) during one fold step into a window of `size` messages.
 * @param size - The window's message count.
 * @returns The checks and the folded window's message count.
 */
async function projectionWork(size: number): Promise<{ checks: number; held: number }> {
	const app = (await createShippingV3ChatApplication({
		catalog: v6.catalog,
		blueprintDigest: v6.blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: acl,
	})) as unknown as V3RoomApplication<{ messages: readonly unknown[] }>;
	const step = app.foldAcceptedOperations;
	if (step === undefined) throw new TypeError("v6 declares no fold");
	const prefix = Array.from({ length: size }, (_, n) => accepted(n % 2 === 0 ? A : B, `p${n}`));
	const projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: prefix });
	// One step first, so the held state and the capture memo exist (the room's steady state).
	const warm = step({ projection, operations: [accepted(C, "w")] });
	const tests = vi.spyOn(RegExp.prototype, "test");
	const keys = vi.spyOn(Reflect, "ownKeys");
	const next = step({ projection: warm, operations: [accepted(A, "n")] });
	const checks = tests.mock.calls.length + keys.mock.calls.length;
	tests.mockRestore();
	keys.mockRestore();
	return { checks, held: next.messages.length };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Chat v6 per-move work is flat in the window (row 183 amendment)", () => {
	it("the reducer checks no held message on an ordinary message", () => {
		const small = reducerWork(20);
		const large = reducerWork(250);
		console.info(`ROW183_V6_REDUCER_WORK ${JSON.stringify({ small, large })}`);
		expect(large.held, "the window holds 250 messages").toBe(250);
		expect(large.checks - small.checks, "held-message checks per operation").toBeLessThanOrEqual(0);
		expect(large.checks, "held-message checks per operation").toBeLessThanOrEqual(2);
	});

	it("the projection's capture checks only the new rows", async () => {
		const small = await projectionWork(20);
		const large = await projectionWork(250);
		console.info(`ROW183_V6_PROJECTION_WORK ${JSON.stringify({ small, large })}`);
		expect(large.held, "the window holds every message").toBe(252);
		expect(small.held).toBe(22);
		expect(large.checks - small.checks, "row field checks per fold step").toBeLessThanOrEqual(0);
	});
});
