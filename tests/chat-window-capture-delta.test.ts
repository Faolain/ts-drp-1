import { encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, describe, expect, it } from "vitest";

import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import * as windowModule from "../examples/chat/src/v3-chat-window.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";

// P2 (docs/realtime-latency/README.md row 182): the shipping Chat window format continues its state capture from
// the projection it holds. A fold step encodes only the messages that capture did not prove, so its canonical work
// does not grow with the window; and the continuation returns exactly the full capture's state, throwing where it
// throws.

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const acl = encodeCanonical({
	epoch: 0,
	kind: "drp-v3-latched-acl",
	members: [A, B, C].map((author, index) => ({
		author,
		finalityKey: index === 0 ? author : null,
		groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
	})),
	objectId: "creator:chat-window-capture-delta",
	permissionless: false,
	version: 3,
});
const catalogs = openShippingChatCatalogs();
type AnyApplication = V3RoomApplication<object>;
const windowApplication = async (): Promise<AnyApplication> =>
	(await createShippingV3ChatApplication({
		catalog: catalogs.window.catalog,
		blueprintDigest: catalogs.window.blueprintDigest,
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
});

/**
 * Canonical encode calls and bytes while one message is folded into a window of `size` messages, and the window's
 * own canonical size.
 * @param size - How many messages the window holds before the measured step.
 * @returns The step's encode calls and encoded bytes, and the resulting window's canonical size.
 */
async function foldWork(size: number): Promise<{ encodes: number; bytes: number; stateBytes: number }> {
	const application = await windowApplication();
	const prefix = Array.from({ length: size }, (_, n) => message(n % 2 === 0 ? A : B, `w${size}-${n}`));
	const projection = application.projectAcceptedOperations({
		authenticatedBase: undefined,
		currentEpochOperations: prefix,
	});
	// One step first, so the continuation's per-window memo exists (the room's steady state).
	const step = application.foldAcceptedOperations;
	if (step === undefined) throw new TypeError("the window format declares no fold");
	const held = step({ projection, operations: [message(C, `w${size}-warm`)] });
	let encodes = 0;
	let bytes = 0;
	observeCanonicalCalls((kind, byteLength) => {
		if (kind !== "encode") return;
		encodes++;
		bytes += byteLength;
	});
	const next = step({ projection: held, operations: [message(A, `w${size}-next`)] });
	observeCanonicalCalls(undefined);
	return { encodes, bytes, stateBytes: application.migration?.canonicalStateBytes(next).byteLength ?? 0 };
}

describe("Chat window capture continuation", () => {
	it("a fold step encodes the window only for the reducer's own input and output clones", async () => {
		const small = await foldWork(8);
		const large = await foldWork(64);
		console.info(`P2_FOLD_WORK ${JSON.stringify({ small, large })}`);
		expect(large.encodes - small.encodes, "encode calls per fold step").toBeLessThanOrEqual(0);
		// The blueprint application clones the reducer's input state and its output state through canonical bytes
		// (packages/protocol-v3 applyPreparedBlueprintOperation): two whole-window encodes per operation, a separate
		// item (row 183). Everything else in the step, the window capture included, is per new message.
		const growth = (large.bytes - small.bytes) / (large.stateBytes - small.stateBytes);
		expect(growth, "bytes encoded per byte of window").toBeLessThan(2.5);
	});

	it("continues a capture with work per changed message, not per window message", () => {
		const work = (size: number): { encodes: number; bytes: number } => {
			const capacity = genesis().capacity;
			const rows = Array.from({ length: size }, (_, n) => plain(n % 2 === 0 ? A : B, `c${n}`, `text ${n}`));
			const prior = windowModule.continueShippingChatWindowCapture(captured({ version: 4, messages: [], capacity }), {
				version: 4,
				messages: rows,
				capacity,
			});
			windowModule.continueShippingChatWindowCapture(prior, {
				version: 4,
				messages: [...prior.messages.map((m) => ({ ...m })), plain(C, "warm", "warm")],
				capacity,
			});
			const held = windowModule.continueShippingChatWindowCapture(prior, {
				version: 4,
				messages: [...prior.messages.map((m) => ({ ...m })), plain(C, "warm", "warm")],
				capacity,
			});
			let encodes = 0;
			let bytes = 0;
			observeCanonicalCalls((kind, byteLength) => {
				if (kind !== "encode") return;
				encodes++;
				bytes += byteLength;
			});
			windowModule.continueShippingChatWindowCapture(held, {
				version: 4,
				messages: [...held.messages.slice(1).map((m) => ({ ...m })), plain(A, "next", "next")],
				capacity,
			});
			observeCanonicalCalls(undefined);
			return { encodes, bytes };
		};
		const small = work(8);
		const large = work(64);
		expect(large).toEqual(small);
		expect(small.encodes).toBe(2);
	});

	const genesis = (): windowModule.ShippingChatWindowState =>
		windowModule.restoreShippingChatWindowState(
			windowModule.createShippingChatWindowGenesisStateBytes({ exactCanonicalLatchedAclBytes: acl })
		);
	type PlainMessage = { author: string; clientOperationId: string; displayTimeMs: number; text: string };
	const plain = (author: string, id: string, text: string, displayTimeMs = 1_791_662_400_000): PlainMessage => ({
		author,
		clientOperationId: id,
		displayTimeMs,
		text,
	});
	const full = (value: unknown): string | false => {
		try {
			return hex(
				encodeCanonical(windowModule.restoreShippingChatWindowState(windowModule.shippingChatWindowStateBytes(value)))
			);
		} catch {
			return false;
		}
	};
	const continued = (prior: windowModule.ShippingChatWindowState, value: unknown): string | false => {
		try {
			return hex(encodeCanonical(windowModule.continueShippingChatWindowCapture(prior, value)));
		} catch (error) {
			// A refusal is a TypeError (the debug cross-check's divergence is a plain Error and must never happen).
			expect(error).toBeInstanceOf(TypeError);
			return false;
		}
	};
	const captured = (value: unknown): windowModule.ShippingChatWindowState =>
		windowModule.restoreShippingChatWindowState(windowModule.shippingChatWindowStateBytes(value));

	it("returns the full capture's state and refuses where it refuses, case by case", () => {
		const base = genesis();
		const ceiling = (author: string): number =>
			base.capacity.allocations.find(([member]) => member === author)?.[1] ?? 0;
		const prior = captured({
			version: 4,
			messages: [plain(A, "p1", "short"), plain(B, "p2", "hi"), plain(A, "p3", "there")],
			capacity: base.capacity,
		});
		const messages = prior.messages.map((m) => ({ ...m }));
		const big = "x".repeat(ceiling(A) - 120);
		const cases: Readonly<Record<string, unknown>> = {
			"unchanged": { version: 4, messages, capacity: base.capacity },
			"appended": { version: 4, messages: [...messages, plain(C, "p4", "new")], capacity: base.capacity },
			"evicted": { version: 4, messages: messages.slice(1), capacity: base.capacity },
			"reordered": { version: 4, messages: [messages[1], messages[0], messages[2]], capacity: base.capacity },
			"same identity, new text": {
				version: 4,
				messages: [{ ...messages[0], text: "a longer text than before" }, messages[1], messages[2]],
				capacity: base.capacity,
			},
			"same identity, new text over the ceiling": {
				version: 4,
				messages: [{ ...messages[0], text: big }, messages[1], { ...messages[2], text: big }],
				capacity: base.capacity,
			},
			"same identity, new time": {
				version: 4,
				messages: [{ ...messages[0], displayTimeMs: 7 }, messages[1], messages[2]],
				capacity: base.capacity,
			},
			"negative zero time": {
				version: 4,
				messages: [...messages, plain(C, "p5", "zero", -0)],
				capacity: base.capacity,
			},
			"repeated identity": { version: 4, messages: [...messages, messages[0]], capacity: base.capacity },
			"repeated new identity": {
				version: 4,
				messages: [...messages, plain(C, "p6", "one"), plain(C, "p6", "two")],
				capacity: base.capacity,
			},
			"empty text": { version: 4, messages: [...messages, plain(C, "p7", "")], capacity: base.capacity },
			"extra field": { version: 4, messages: [{ ...messages[0], extra: 1 }], capacity: base.capacity },
			"getter field": {
				version: 4,
				messages: [
					Object.defineProperty({ ...messages[0] }, "text", { enumerable: true, get: () => messages[0]?.text }),
				],
				capacity: base.capacity,
			},
			"unknown author": {
				version: 4,
				messages: [...messages, plain("d".repeat(64), "p8", "who")],
				capacity: base.capacity,
			},
			"wrong version": { version: 3, messages, capacity: base.capacity },
			"changed ceiling": {
				version: 4,
				messages,
				capacity: {
					...base.capacity,
					allocations: base.capacity.allocations.map(([author, bytes, epoch]) => [author, bytes - 1, epoch]),
				},
			},
			"ceiling below the charge": {
				version: 4,
				messages,
				capacity: {
					...base.capacity,
					allocations: base.capacity.allocations.map(([author, , epoch]) => [author, 1, epoch]),
				},
			},
			"other basis": { version: 4, messages, capacity: { ...base.capacity, basisObjectId: "creator:other" } },
			"lone surrogate text": { version: 4, messages: [...messages, plain(C, "p9", "\ud800")], capacity: base.capacity },
		};
		for (const [name, value] of Object.entries(cases)) {
			const expected = full(value);
			expect(continued(prior, value), name).toBe(expected);
			// A second continuation from the same prior answers the same (no state is left behind).
			expect(continued(prior, value), `${name} again`).toBe(expected);
		}
	});

	it("matches the full capture over random window histories (the room's one-step chain)", () => {
		const base = genesis();
		let seed = 0x2545f491;
		const random = (n: number): number => {
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			return Math.abs(seed) % n;
		};
		const authors = [A, B, C, "d".repeat(64)];
		let prior = base;
		let accepted = 0;
		let refused = 0;
		for (let step = 0; step < 3000; step++) {
			const next = prior.messages.map((m) => ({ ...m }));
			const edits = 1 + random(3);
			for (let edit = 0; edit < edits; edit++) {
				const kind = random(10);
				const at = next.length === 0 ? 0 : random(next.length);
				if (kind < 4) next.push(plain(authors[random(3)] as string, `r${random(400)}`, "t".repeat(1 + random(900))));
				else if (kind < 6 && next.length > 0) next.splice(at, 1);
				else if (kind === 6 && next.length > 0)
					next[at] = { ...(next[at] as (typeof next)[number]), text: `changed ${random(50)}` };
				else if (kind === 7 && next.length > 0) next.push({ ...(next[at] as (typeof next)[number]) });
				else if (kind === 8)
					next.push(plain(authors[random(4)] as string, `q${random(5)}`, random(5) === 0 ? "" : "q"));
				else if (next.length > 1) next.reverse();
			}
			const capacity =
				random(40) === 0
					? {
							...base.capacity,
							allocations: base.capacity.allocations.map(([author, bytes, epoch]) => [
								author,
								bytes - random(3000),
								epoch,
							]),
						}
					: prior.capacity;
			const value = { version: 4, messages: next, capacity };
			const expected = full(value);
			expect(continued(prior, value), `step ${step}`).toBe(expected);
			if (expected === false) refused++;
			else {
				accepted++;
				prior = windowModule.continueShippingChatWindowCapture(prior, value);
			}
		}
		console.info(`P2_RANDOM ${JSON.stringify({ accepted, refused })}`);
		expect(accepted).toBeGreaterThan(300);
		expect(refused).toBeGreaterThan(300);
	}, 90_000);

	it("folds through the reducer's own window evictions exactly as the full projection does", async () => {
		const subject = await windowApplication();
		const fresh = await windowApplication();
		const step = subject.foldAcceptedOperations;
		if (step === undefined) throw new TypeError("the window format declares no fold");
		const operations = Array.from({ length: 48 }, (_, n) =>
			message(n % 3 === 2 ? B : A, `e${n}`, `${n} ${"y".repeat(n % 3 === 2 ? 40 : 700 + n)}`)
		);
		const stateHex = (application: AnyApplication, projection: object): string =>
			hex(application.migration?.canonicalStateBytes(projection) ?? new Uint8Array());
		let chain: object = subject.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] });
		let evicted = 0;
		for (let n = 0; n < operations.length; n++) {
			chain = step({ projection: chain, operations: [operations[n] as V3RoomAcceptedOperation] });
			const expected = fresh.projectAcceptedOperations({
				authenticatedBase: undefined,
				currentEpochOperations: operations.slice(0, n + 1),
			});
			expect(stateHex(subject, chain), `step ${n}`).toBe(stateHex(fresh, expected));
			const kept = (chain as { messages: readonly unknown[] }).messages.length;
			if (kept < n + 1) evicted = n + 1 - kept;
		}
		expect(evicted, "the reducer evicted the oldest messages").toBeGreaterThan(10);
	});

	it("in debug mode also runs the full capture beside each continuation", async () => {
		const quiet = await foldWork(32);
		process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
		const checked = await foldWork(32);
		expect(checked.bytes).toBeGreaterThan(quiet.bytes);
	});
});
