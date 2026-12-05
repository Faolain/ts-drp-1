import { encodeCanonical } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import { createShippingV3ChatApplication } from "../examples/chat/src/v3-chat-application.js";
import { createV3ZoneApplication } from "../examples/grid/src/v3-zone.js";
import { toCanvasWireOperation } from "../packages/blueprints/src/v3-canvas.js";
import { createV3CanvasApplication } from "../packages/node/src/applications/canvas.js";
import type {
	V3RoomAcceptedOperation,
	V3RoomApplication,
	V3RoomAuthenticatedProjectionBase,
} from "../packages/node/src/v3-room.js";

// P1 (docs/realtime-latency/tracks/51-p1-projection-fold): every shipped application that declares
// `foldAcceptedOperations` satisfies its law. For a base and operation lists a and b,
//   fold({ projection: project(base, a), operations: b }) equals project(base, a ++ b),
// it throws exactly where the full projection refuses, and it mutates neither its projection nor its operations.
// Checked for every split of each list, for one-step chains (a refused step leaves the chain where it was, as the
// room's contained re-projection drops that operation), with and without an authenticated base, for a second fold
// from the same projection, and with operations the reducer refuses.

type AnyApplication = V3RoomApplication<object>;
type Outcome = Readonly<{ ok: true; bytes: string; projection: unknown }> | Readonly<{ ok: false }>;

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const deepFreeze = <Value>(value: Value): Value => {
	if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
		for (const key of Reflect.ownKeys(value)) deepFreeze(Reflect.get(value, key));
		Object.freeze(value);
	}
	return value;
};

let sequence = 0;
function accepted(
	author: string,
	operation: Readonly<Record<string, unknown>>,
	digest?: string
): V3RoomAcceptedOperation {
	sequence++;
	return deepFreeze({
		author,
		authorSequence: sequence,
		logicalTime: sequence,
		operation: { ...operation },
		operationCount: 1,
		operationIndex: 0,
		vertexDigest: digest ?? sequence.toString(16).padStart(64, "0"),
	}) as V3RoomAcceptedOperation;
}

function fold(application: AnyApplication): NonNullable<AnyApplication["foldAcceptedOperations"]> {
	const step = application.foldAcceptedOperations;
	if (step === undefined) throw new TypeError("the application declares no fold");
	return step;
}
const stateHex = (application: AnyApplication, projection: object): string =>
	hex(application.migration?.canonicalStateBytes(projection) ?? new Uint8Array());

function outcome(application: AnyApplication, run: () => object): Outcome {
	try {
		const projection = run();
		return { ok: true, bytes: stateHex(application, projection), projection };
	} catch (error) {
		// A refusal is a direct TypeError (or the protocol's DRPError from the reducer), never anything else.
		expect(error).toBeInstanceOf(Error);
		return { ok: false };
	}
}
const view = (value: Outcome): unknown => (value.ok ? { bytes: value.bytes, projection: value.projection } : value.ok);

/**
 * The law for every split of `operations`, and the one-step chain.
 * @param make - A fresh application (each full projection runs on a fresh one, so no memo can answer it).
 * @param operations - The epoch's operations in the room's order.
 * @param base - The epoch's authenticated base, if any.
 */
async function checkLaw(
	make: () => Promise<AnyApplication>,
	operations: readonly V3RoomAcceptedOperation[],
	base?: V3RoomAuthenticatedProjectionBase
): Promise<void> {
	const subject = await make();
	const fresh = await make();
	const full = (list: readonly V3RoomAcceptedOperation[]): Outcome =>
		outcome(fresh, () => fresh.projectAcceptedOperations({ authenticatedBase: base, currentEpochOperations: list }));
	for (let split = 0; split <= operations.length; split++) {
		const prefix = operations.slice(0, split);
		const rest = operations.slice(split);
		const before = full(prefix);
		if (!before.ok) continue;
		const projection = subject.projectAcceptedOperations({ authenticatedBase: base, currentEpochOperations: prefix });
		const projectionBytes = stateHex(subject, projection);
		const folded = outcome(subject, () => fold(subject)({ projection, operations: rest }));
		expect(view(folded), `split ${split} of ${operations.length}`).toEqual(view(full(operations)));
		// A second fold from the same projection gives the same answer (no state left behind by the first).
		const again = outcome(subject, () => fold(subject)({ projection, operations: rest }));
		expect(view(again), `second fold at split ${split}`).toEqual(view(folded));
		expect(stateHex(subject, projection), `projection unchanged at split ${split}`).toBe(projectionBytes);
	}
	// One-step chain: the room's steady state. A refused step leaves the chain where it was.
	let chain: object = subject.projectAcceptedOperations({ authenticatedBase: base, currentEpochOperations: [] });
	const kept: V3RoomAcceptedOperation[] = [];
	let refusals = 0;
	for (const operation of operations) {
		const next = outcome(subject, () => fold(subject)({ projection: chain, operations: [operation] }));
		const expected = full([...kept, operation]);
		expect(view(next), `chain step ${kept.length + refusals}`).toEqual(view(expected));
		if (next.ok) {
			chain = next.projection as object;
			kept.push(operation);
		} else refusals++;
	}
	expect(stateHex(subject, chain)).toBe((full(kept) as { bytes: string }).bytes);
}

function baseOf(application: AnyApplication, projection: object, epoch: number): V3RoomAuthenticatedProjectionBase {
	return Object.freeze({
		blueprintDigest: "0".repeat(64),
		epoch,
		exactCanonicalApplicationStateBytes: application.migration?.canonicalStateBytes(projection) ?? new Uint8Array(),
		objectId: "creator:projection-fold-law",
		stateDigest: "0".repeat(64),
	});
}

describe("Grid zone", () => {
	const make = (): Promise<AnyApplication> =>
		Promise.resolve(
			createV3ZoneApplication([{ author: A, peerId: "peer:creator", order: 0 }], "peer:creator", A) as AnyApplication
		);
	const place = (n: number, x = n): V3RoomAcceptedOperation =>
		accepted(A, { action: "placeBlock", id: `b-${n % 4}`, kind: "stone", x, y: 1 });
	it("satisfies the fold law, with and without a base, through a refused operation", async () => {
		const application = await make();
		const bootstrap = accepted(A, application.bootstrapOperation);
		const operations = [bootstrap, ...Array.from({ length: 9 }, (_, n) => place(n + 1))];
		operations.splice(5, 0, accepted(A, { action: "unknown-action" }));
		await checkLaw(make, operations);
		const seeded = application.projectAcceptedOperations({
			authenticatedBase: undefined,
			currentEpochOperations: operations.filter((op) => op.operation.action !== "unknown-action").slice(0, 4),
		});
		await checkLaw(make, [place(20, 7), place(21), place(22, 3)], baseOf(application, seeded, 1));
	});
});

describe("Canvas", () => {
	const make = (): Promise<AnyApplication> =>
		Promise.resolve(createV3CanvasApplication(4, 4) as unknown as AnyApplication);
	const paint = (n: number, digest?: string): V3RoomAcceptedOperation =>
		accepted(
			n % 2 === 0 ? A : B,
			toCanvasWireOperation({ action: "paint", offset: [n % 4, (n >> 2) % 4], rgb: [n % 255, 3, 7] }, `paint-${n}`),
			digest
		);
	it("satisfies the fold law, including an exact retry (skipped) and a conflicting retry (refused)", async () => {
		const retryDigest = "f".repeat(64);
		const first = paint(1, retryDigest);
		const operations = [
			first,
			paint(2),
			paint(3),
			// The same vertex and index again with the same bytes: the projection skips it.
			deepFreeze({ ...first }) as V3RoomAcceptedOperation,
			paint(4),
			// The same vertex and index with different bytes: the projection refuses.
			paint(5, retryDigest),
			paint(6),
		];
		await checkLaw(make, operations);
		const application = await make();
		const seeded = application.projectAcceptedOperations({
			authenticatedBase: undefined,
			currentEpochOperations: [paint(7), paint(8)],
		});
		await checkLaw(make, [paint(9), paint(10), paint(11)], baseOf(application, seeded, 0));
	});
	it("refuses to fold a projection it did not produce", async () => {
		const application = await make();
		const foreign = Object.freeze({
			...(application.projectAcceptedOperations({
				authenticatedBase: undefined,
				currentEpochOperations: [],
			}) as object),
		});
		expect(() => fold(application)({ projection: foreign, operations: [paint(1)] })).toThrow(TypeError);
	});
});

describe("shipping Chat", () => {
	const catalogs = openShippingChatCatalogs();
	const acl = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: [A, B, C].map((author, index) => ({
			author,
			finalityKey: index === 0 ? author : null,
			groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
		})),
		objectId: "creator:projection-fold-law",
		permissionless: false,
		version: 3,
	});
	const message = (author: string, id: string, text = `hello ${id}`): V3RoomAcceptedOperation =>
		accepted(author, { action: "message", clientOperationId: id, displayTimeMs: 1_791_662_400_000, text });
	for (const format of ["window", "shares", "shared", "lifetime"] as const) {
		it(`${format} format satisfies the fold law, through acl rows, a repeated identity and an empty text`, async () => {
			const make = async (): Promise<AnyApplication> =>
				(await createShippingV3ChatApplication({
					catalog: catalogs[format].catalog,
					blueprintDigest: catalogs[format].blueprintDigest,
					exactCanonicalGenesisLatchedAclBytes: acl,
				})) as unknown as AnyApplication;
			const operations = [
				message(A, "m1"),
				message(B, "m2"),
				accepted(A, { action: "acl", note: "skipped by the projection" }),
				message(C, "m3", "x".repeat(400)),
				message(A, "m1"),
				message(B, "m4", ""),
				message(A, "m5"),
				message(C, "m6"),
			];
			await checkLaw(make, operations);
			const application = await make();
			const seeded = application.projectAcceptedOperations({
				authenticatedBase: undefined,
				currentEpochOperations: [message(A, "s1"), message(B, "s2")],
			});
			await checkLaw(make, [message(C, "s3"), message(A, "s4")], baseOf(application, seeded, 2));
		});
	}
});
