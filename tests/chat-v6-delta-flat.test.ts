import { encodeCanonical } from "@ts-drp/canonical";
import { prepareBlueprintAdmission, prepareBlueprintRuntime } from "@ts-drp/protocol-v3";
import {
	applyPreparedBlueprintOperation,
	applyPreparedBlueprintOperationShared,
} from "@ts-drp/protocol-v3/blueprint-application";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openShippingChatCatalogs, type ShippingChatCatalog } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import type {
	V3RoomAcceptedOperation,
	V3RoomApplication,
	V3RoomProjectionAuthority,
} from "../packages/node/src/v3-room.js";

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
	messageReducer(input: unknown): { state: unknown; output: unknown };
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
	const source = readFileSync(resolve(ROOT, SOURCE, "blueprint.ts"), "utf8");
	runInContext(stripTypeScriptTypes(source), context);
	const counts = { heldRowChecks: 0 };
	const held = new WeakSet<object>();
	const scope = context as Record<string, unknown>;
	for (const name of ["captureMessage", "flatRecordBytes", "exactKeys"]) {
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

const tiny = (id: string): { action: string; clientOperationId: string; displayTimeMs: number; text: string } => ({
	action: "message",
	clientOperationId: id,
	displayTimeMs: 1,
	text: "x",
});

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
	const lanes = (state as { lanes: readonly (readonly [string, number, readonly (readonly object[])[], unknown])[] })
		.lanes;
	let heldCount = 0;
	for (const lane of lanes) {
		for (const chunk of lane[2]) {
			for (const row of chunk) {
				reducers.held.add(row);
				heldCount++;
			}
		}
	}
	reducers.counts.heldRowChecks = 0;
	reducers.messageReducer({ state, operation: tiny("next"), executionContext: { author: A } });
	return { checks: reducers.counts.heldRowChecks, held: heldCount };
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
	})) as unknown as V3RoomApplication<{ messages: readonly unknown[] } & V3RoomProjectionAuthority>;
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

/**
 * Main-realm RegExp tests during the first fold step after a rollover into a window of `size` messages: the projection
 * restores the authenticated base and applies no operation, so the library adopts a copy of the restored state and
 * every row is a new node. The rows hold the prior projection's proved messages, so none is re-captured.
 * @param size - The window's message count.
 * @returns The RegExp tests and the folded window's message count.
 */
async function rolloverWork(size: number): Promise<{ checks: number; held: number }> {
	const app = (await createShippingV3ChatApplication({
		catalog: v6.catalog,
		blueprintDigest: v6.blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: acl,
	})) as unknown as V3RoomApplication<{ messages: readonly unknown[] } & V3RoomProjectionAuthority>;
	const step = app.foldAcceptedOperations;
	const migration = app.migration;
	if (step === undefined || migration === undefined) throw new TypeError("v6 declares no fold or migration");
	const prefix = Array.from({ length: size }, (_, n) => accepted(n % 2 === 0 ? A : B, `r${n}`));
	const sealed = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: prefix });
	const based = app.projectAcceptedOperations({
		authenticatedBase: Object.freeze({
			blueprintDigest: v6.blueprintDigest,
			epoch: 1,
			exactCanonicalApplicationStateBytes: migration.canonicalStateBytes(sealed),
			objectId: "creator:chat-v6-delta-flat",
			stateDigest: "0".repeat(64),
		}),
		currentEpochOperations: [],
	});
	const tests = vi.spyOn(RegExp.prototype, "test");
	const next = step({ projection: based, operations: [accepted(C, "after")] });
	const checks = tests.mock.calls.length;
	tests.mockRestore();
	// The same step with the debug cross-check: the continuation equals the full capture, byte for byte.
	process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
	const checked = step({ projection: based, operations: [accepted(C, "after-debug")] });
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	expect(checked.messages.length).toBe(next.messages.length);
	return { checks, held: next.messages.length };
}

afterEach(() => {
	vi.restoreAllMocks();
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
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

	it("the first fold step after a rollover re-captures only the new row", async () => {
		const small = await rolloverWork(20);
		const large = await rolloverWork(250);
		console.info(`ROW183_V6_ROLLOVER_WORK ${JSON.stringify({ small, large })}`);
		expect(large.held).toBe(251);
		expect(small.held).toBe(21);
		expect(large.checks - small.checks, "row captures in the first step after a rollover").toBeLessThanOrEqual(0);
	});

	it("the carried charges equal their recomputation over messages, retries, share updates and inheritance", async () => {
		// The compiled v6 artifact on the shared path, with the clone path compared on every step (debug mode).
		process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = "1";
		const resolved = v6.catalog.resolve(v6.blueprintDigest);
		const runtime = await prepareBlueprintRuntime({
			preparedBlueprintAdmission: prepareBlueprintAdmission({
				canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
				expectedBlueprintDigest: v6.blueprintDigest,
			}),
			canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
			expectedBlueprintDigest: v6.blueprintDigest,
			exactArtifactBytes: resolved.exactArtifactBytes,
		});
		const D = "d".repeat(64);
		const authoring = JSON.parse(readFileSync(resolve(ROOT, SOURCE, "blueprint.json"), "utf8")) as {
			conformance: { initialState: { capacity: { basisObjectId: string; allowanceBytes: number } } };
		};
		const initial = authoring.conformance.initialState;
		const allowance = initial.capacity.allowanceBytes;
		const capacityFor = (
			authors: readonly string[],
			windowBytes: number
		): {
			version: number;
			basisObjectId: string;
			allowanceBytes: number;
			windowBytes: number;
			allocations: (string | number)[][];
		} => ({
			version: 3,
			basisObjectId: initial.capacity.basisObjectId,
			allowanceBytes: allowance,
			windowBytes,
			allocations: [...authors]
				.sort()
				.map((author) => [author, Math.max(allowance, Math.floor(windowBytes / authors.length)), 0]),
		});
		type Held = {
			lanes: readonly (readonly [
				string,
				number,
				readonly (readonly (readonly [string, number, string, number])[])[],
				readonly (readonly number[])[],
			])[];
			capacity: { allocations: readonly (readonly [string, number, number])[] };
			charges: { total: number };
			seq: number;
		};
		const recomputed = (state: Held): { total: number; byLane: number[] } => {
			let total = 0;
			const byLane = state.lanes.map(([author, , chunks]) => {
				let sum = 0;
				for (const chunk of chunks) {
					for (const [clientOperationId, displayTimeMs, text] of chunk) {
						sum += encodeCanonical({ author, clientOperationId, displayTimeMs, text }).byteLength;
					}
				}
				total += sum;
				return sum;
			});
			return { total, byLane };
		};
		let seed = 0xc4a7;
		const next = (bound: number): number => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return (seed >>> 8) % bound;
		};
		let state: unknown = structuredClone(initial);
		let accepted = 0;
		let updates = 0;
		for (let step = 0; step < 1000; step++) {
			const kind = next(12);
			const author = [A, B, C, D][next(4)];
			const operation =
				kind === 0
					? {
							action: "capacityAllocation",
							capacity: capacityFor(
								[[A, B], [A, C], [B, C, D], [A], [A, B, C, D]][next(5)],
								[6000, 9000, 12000][next(3)]
							),
							epoch: step,
							aclDigest: "e".repeat(64),
						}
					: {
							action: "message",
							clientOperationId: `m${next(50)}`,
							displayTimeMs: 1 + next(3),
							text: "t".repeat(1 + next(900)),
						};
			let result: { state: unknown };
			try {
				result = applyPreparedBlueprintOperationShared(
					{
						expectedBlueprintDigest: v6.blueprintDigest,
						preparedBlueprintRuntime: runtime,
						state,
						operation,
						executionContext: { author },
					},
					{ crossCheck: true }
				);
			} catch {
				continue;
			}
			accepted++;
			if (kind === 0) updates++;
			state = result.state;
			const held = state as Held;
			const expected = recomputed(held);
			expect(held.charges.total, `step ${step}`).toBe(expected.total);
			expect(
				held.lanes.map((lane) => lane[1]),
				`step ${step}`
			).toEqual(expected.byLane);
		}
		expect(accepted).toBeGreaterThan(300);
		expect(updates).toBeGreaterThan(10);
		// An inherited state keeps its full check: wrong charges are refused, right ones accepted, on both paths.
		const sample = applyPreparedBlueprintOperationShared({
			expectedBlueprintDigest: v6.blueprintDigest,
			preparedBlueprintRuntime: runtime,
			state: structuredClone(initial),
			operation: { action: "message", clientOperationId: "i1", displayTimeMs: 1, text: "inherited" },
			executionContext: { author: A },
		}).state as Held;
		const inherited = { ...structuredClone(sample), charges: { total: 0 } };
		const inherit = (applicationState: unknown) => (): ReturnType<typeof applyPreparedBlueprintOperation> =>
			applyPreparedBlueprintOperation({
				expectedBlueprintDigest: v6.blueprintDigest,
				preparedBlueprintRuntime: runtime,
				state: structuredClone(initial),
				operation: {
					action: "migrationRecord",
					record: {
						version: 2,
						kind: "ts-drp-v3-room-migration-record",
						archivePolicy: "retain-source",
						authorityKind: "creator-ed25519-registered-vertex-v1",
						sourceCreatorAuthor: A,
						targetCreatorAuthor: A,
						targetEpoch: 0,
						applicationState,
					},
				},
				executionContext: { author: A },
			});
		expect(inherit(inherited)).toThrow();
		expect((inherit(structuredClone(sample))().state as Held).charges.total).toBe(recomputed(sample).total);
	});
});
