import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { type EpochVertex, topologicalOrder } from "@ts-drp/compaction";
import {
	createOutcomeCommitAdmissionOperation,
	createOutcomeCommitAdmissionPolicy,
	createOutcomeCommitOperation,
	createRefereeOutcomeCommitAdmissionOperation,
	OUTCOME_COMMIT_MAX_PROOF_BYTES,
	type OutcomeCommitAdmissionOperation,
	prepareOutcomeIntent,
} from "@ts-drp/outcome-commit";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	createV3ZoneApplication,
	GRID_ZONE_BOARD,
	GRID_ZONE_STATE_LIMIT_BYTES,
	GRID_ZONE_TRADE_PROOF_LIMIT_BYTES,
	GRID_ZONE_TRADES_KEPT,
	ZONE_INVITED_MEMBER_LIMIT,
	zoneCellPlacement,
} from "../examples/grid/src/v3-zone.js";
import {
	createZoneStateKernel,
	encodeZoneStateV3Canonical,
	type ZoneStateV3,
} from "../examples/grid/src/zone-state.js";

// A zone kept every trade ever made, about 2.3 KB each, until its state was full: then no trade was ever
// accepted again. It now keeps its latest ones. Checked here: the largest zone (a full board, a full roster
// and the most trades it keeps, each of the largest size) stays within the room's state limit; every member
// keeps the same trades whatever order they arrived in; and a trade the state no longer holds is not made twice.

const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const signers = [1, 2].map((fill) => {
	const secret = new Uint8Array(32).fill(fill);
	return { author: hex(ed25519.getPublicKey(secret)), secret };
});
const [proposer, counterparty] = signers.map(({ author }) => author) as [string, string];
// The longest peer identity a member can have (a secp256k1 one).
const peer = (index: number): string => `16Uiu2HA${String(index).padStart(45, "m")}`;
const creator = "c".repeat(64);
const objectId = `${peer(0)}:${"f".repeat(32)}`;
const CONTEXT = { aclDigest: "a".repeat(64), anchorDigest: "b".repeat(64), epoch: 0xffff_ffff, objectId };
type Context = typeof CONTEXT;

function prepare(
	clientOperationId: string,
	asset: string,
	context: Context = CONTEXT,
	payload: Readonly<Record<string, unknown>> = {}
): ReturnType<typeof prepareOutcomeIntent> {
	return prepareOutcomeIntent({
		...context,
		clientOperationId,
		counterparties: [proposer, counterparty],
		// As the zone's prepareTradeIntent encodes it.
		exactCanonicalPayloadBytes: encodeCanonical({
			counterparty,
			kind: "same-zone-trade-v1",
			offeredAsset: asset,
			proposer,
			requestedAsset: asset,
			version: 1,
			...payload,
		}),
		outcomeKind: "same-zone-trade-v1",
	});
}
const approvals = (prepared: ReturnType<typeof prepare>): { signature: Uint8Array; signer: string }[] =>
	signers.map(({ author, secret }) => ({
		signature: ed25519.sign(prepared.registeredDigest, secret),
		signer: author,
	}));
function trade(clientOperationId: string, asset = "ore", context = CONTEXT): OutcomeCommitAdmissionOperation {
	const prepared = prepare(clientOperationId, asset, context);
	return createOutcomeCommitAdmissionOperation(
		createOutcomeCommitOperation({ approvals: approvals(prepared), prepared })
	);
}
const widest = (index: number): OutcomeCommitAdmissionOperation =>
	trade(String(index).padStart(128, "t"), "o".repeat(128));
const proofBytes = ({ proof }: OutcomeCommitAdmissionOperation): number =>
	proof.exactCanonicalIntentBytes.byteLength +
	proof.exactCanonicalPayloadBytes.byteLength +
	proof.approvals.length * 96;

const zoneKernel = createZoneStateKernel(creator, peer(0), "spatial");
const kernel = ((): NonNullable<typeof zoneKernel.spatial> => {
	if (zoneKernel.spatial === undefined) throw new TypeError("the zone has no spatial kernel");
	return zoneKernel.spatial;
})();
const members = Array.from({ length: ZONE_INVITED_MEMBER_LIMIT + 1 }, (_, order) => ({
	author: order === 0 ? creator : String(order).repeat(64),
	order,
	peerId: peer(order),
}));
const emptyZone = kernel.apply(
	kernel.emptyState(),
	{ action: "installRoster", roster: { entries: members } },
	creator
).state;
function fullZone(): ZoneStateV3 {
	let state = emptyZone;
	for (let y = 0; y < GRID_ZONE_BOARD.height; y++)
		for (let x = 0; x < GRID_ZONE_BOARD.width; x++)
			state = kernel.apply(
				state,
				zoneCellPlacement({ kind: "k".repeat(GRID_ZONE_BOARD.maxKindLength), x, y }),
				creator
			).state;
	return state;
}
const bytesOf = (state: ZoneStateV3): number => encodeZoneStateV3Canonical(state).byteLength;
const ids = (state: Pick<ZoneStateV3, "outcomes">): string[] =>
	state.outcomes.map(({ proof }) => proof.clientOperationId);
const policy = (
	context = CONTEXT,
	options: Partial<Parameters<typeof createOutcomeCommitAdmissionPolicy>[0]> = {}
): ReturnType<typeof createOutcomeCommitAdmissionPolicy> =>
	createOutcomeCommitAdmissionPolicy({
		...context,
		maxApplicationStateBytes: GRID_ZONE_STATE_LIMIT_BYTES,
		maxEntries: 8_192,
		maxProofBytes: GRID_ZONE_TRADE_PROOF_LIMIT_BYTES,
		...options,
	});

describe("the largest zone fits its room", () => {
	it("a full board, a full roster and the most trades of the largest size stay within the state limit", () => {
		let state = fullZone();
		let largest = 0;
		for (let index = 0; index < GRID_ZONE_TRADES_KEPT * 2 + 1; index++) {
			state = kernel.apply(state, widest(index), proposer).state;
			largest = Math.max(largest, bytesOf(state));
		}
		expect(state.outcomes).toHaveLength(GRID_ZONE_TRADES_KEPT);
		expect(largest).toBeLessThanOrEqual(GRID_ZONE_STATE_LIMIT_BYTES);
		// The room limits the values in its state too (APPLICATION_LIMITS in packages/compaction/src/blueprint-fold.ts).
		expect(() => decodeCanonical(encodeZoneStateV3Canonical(state), { maxItems: 16_384 })).not.toThrow();

		// The room admits a placement by the zone's own bound: a full zone still accepts one.
		const bound = zoneKernel.createPlacementGrowthProjection({
			currentOperations: [],
			exactCanonicalBaseStateBytes: [encodeZoneStateV3Canonical(state)],
			protectedOperations: [],
			recoveryOperations: [],
		});
		const placement = bound?.quote(zoneCellPlacement({ kind: "k".repeat(16), x: 31, y: 31 }));
		expect(placement?.byteLength).toBeLessThanOrEqual(GRID_ZONE_STATE_LIMIT_BYTES);
	});

	it("no admitted trade is larger than those, by two approvals or by a referee's one", () => {
		const largest = widest(0);
		expect(proofBytes(largest)).toBe(GRID_ZONE_TRADE_PROOF_LIMIT_BYTES);
		expect(policy().reserve(largest).kind).toBe("fresh");
		const outcomeBytes = (operation: OutcomeCommitAdmissionOperation): number =>
			encodeCanonical(kernel.apply(kernel.emptyState(), operation, proposer).state.outcomes[0]).byteLength;

		const oversize = prepare("t".repeat(128), "o".repeat(128), CONTEXT, { version: "11" });
		const refused = createOutcomeCommitAdmissionOperation(
			createOutcomeCommitOperation({ approvals: approvals(oversize), prepared: oversize })
		);
		expect(proofBytes(refused)).toBeGreaterThan(GRID_ZONE_TRADE_PROOF_LIMIT_BYTES);
		expect(policy().reserve(refused).kind).toBe("rejected");
		expect(policy(CONTEXT, { maxProofBytes: OUTCOME_COMMIT_MAX_PROOF_BYTES }).reserve(refused).kind).toBe("fresh");

		// One approval instead of two leaves 96 bytes more for the payload.
		const padded = prepare("t".repeat(128), "o".repeat(128), CONTEXT, { version: "v".repeat(96) });
		const [decision] = approvals(padded);
		if (decision === undefined) throw new TypeError("no decision");
		const refereed = createRefereeOutcomeCommitAdmissionOperation({ decision, prepared: padded });
		expect(proofBytes(refereed)).toBeGreaterThanOrEqual(GRID_ZONE_TRADE_PROOF_LIMIT_BYTES);
		expect(outcomeBytes(refereed)).toBeLessThanOrEqual(outcomeBytes(largest));
	});
});

describe("a trade the zone no longer holds is not made again", () => {
	const made = Array.from({ length: GRID_ZONE_TRADES_KEPT + 3 }, (_, index) => trade(`trade-${index}`));
	const sealed = made.reduce((state, operation) => kernel.apply(state, operation, proposer).state, emptyZone);
	const dropped = made[0] as OutcomeCommitAdmissionOperation;

	it("in its own epoch, also after the policy is rebuilt from the epoch's accepted operations", () => {
		expect(ids(sealed)).toEqual(made.slice(-GRID_ZONE_TRADES_KEPT).map(({ proof }) => proof.clientOperationId));
		for (let open = 0; open < 2; open++) {
			const epoch = policy();
			for (const operation of made) {
				const reservation = epoch.reserve(operation);
				if (reservation.kind !== "fresh") throw new Error(`not fresh: ${reservation.kind}`);
				reservation.commit();
			}
			expect(epoch.reserve(dropped).kind).toBe("duplicate");
			expect(epoch.reserve(trade("trade-0", "gold")).kind).toBe("conflict");
		}
	});

	it("in any later epoch, where its proof names another anchor", () => {
		const authenticatedApplicationStateBytes = encodeZoneStateV3Canonical(sealed);
		for (const later of [
			{ ...CONTEXT, anchorDigest: "d".repeat(64) },
			{ ...CONTEXT, aclDigest: "e".repeat(64) },
			{ ...CONTEXT, epoch: 7 },
			{ ...CONTEXT, objectId: `${peer(1)}:${"0".repeat(32)}` },
		])
			expect(policy(later, { authenticatedApplicationStateBytes }).reserve(dropped).kind).toBe("rejected");
	});
});

describe("every member keeps the same trades", () => {
	type Application = ReturnType<typeof createV3ZoneApplication>;
	type Input = Parameters<Application["projectAcceptedOperations"]>[0];
	type Accepted = Input["currentEpochOperations"][number];
	type Projection = ReturnType<Application["projectAcceptedOperations"]>;
	const application = (): Application => createV3ZoneApplication(members, peer(0), creator);
	const trades = Array.from({ length: 44 }, (_, index) => trade(`concurrent-${index}`));
	const step = fc.record({
		arrival: fc.tuple(fc.nat(), fc.nat()),
		hash: fc.nat(),
		parents: fc.array(fc.nat(), { maxLength: 3 }),
		// One move in five places a block; the others are trades, so most histories drop some.
		places: fc.nat(4).map((value) => value === 0),
	});

	it("whatever order concurrent trades arrive in, at every step and after a rollover", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(step, { maxLength: 44, minLength: 24, size: "max" }), fc.nat(), async (steps, cut) => {
				// The ten histories take over a minute on CI; vitest gives up on a worker that is silent that long.
				await new Promise((resolve) => setImmediate(resolve));
				// Two epochs of one random history: each move names earlier moves of its epoch, or its anchor.
				const split = cut % (steps.length + 1);
				const checkpoint = (
					epoch: number,
					exactCanonicalApplicationStateBytes: Uint8Array
				): Input["authenticatedBase"] => ({
					blueprintDigest: "0".repeat(64),
					epoch,
					exactCanonicalApplicationStateBytes,
					objectId,
					stateDigest: "0".repeat(64),
				});
				let bases = [0, 1].map(() => checkpoint(0, encodeZoneStateV3Canonical(emptyZone)));
				let made: string[] = [];
				for (const [epoch, moves] of [steps.slice(0, split), steps.slice(split)].entries()) {
					const anchor = String(epoch + 1).repeat(64);
					const root = Object.freeze({
						dependencies: [],
						epoch,
						hash: anchor,
						kind: "drp-epoch-anchor",
						objectId,
					}) as EpochVertex;
					const first = epoch * split;
					const digests: string[] = [];
					const ancestors = new Map<string, ReadonlySet<string>>();
					const vertices = moves.map(({ hash, parents, places }, index): [Accepted, EpochVertex] => {
						const digest = `${hash.toString(16).padStart(8, "0")}${index.toString(16).padStart(56, "0")}`;
						const named = new Set(parents.flatMap((parent) => digests[parent % digests.length] ?? []));
						const past = new Set([...named].flatMap((parent) => [...(ancestors.get(parent) ?? [])]));
						// A vertex names only its latest causes, never one that another of them already has.
						const dependencies = [...named].filter((parent) => !past.has(parent)).sort();
						ancestors.set(digest, new Set([...past, ...named]));
						digests.push(digest);
						const operation = Object.freeze(
							places
								? { ...zoneCellPlacement({ kind: "stone", x: index % 32, y: hash % 32 }) }
								: { ...(trades[first + index] as OutcomeCommitAdmissionOperation) }
						);
						return [
							Object.freeze({
								author: proposer,
								authorSequence: index,
								logicalTime: index,
								operation,
								operationCount: 1,
								operationIndex: 0,
								vertexDigest: digest,
							}) as Accepted,
							Object.freeze({
								anchor,
								dependencies: dependencies.length === 0 ? [anchor] : dependencies,
								epoch,
								hash: digest,
								kind: "drp-vertex",
								objectId,
								operation,
							}) as unknown as EpochVertex,
						];
					});
					const byDigest = new Map(vertices.map(([accepted]) => [accepted.vertexDigest, accepted]));
					const ordered = (held: ReadonlyMap<string, EpochVertex>): Accepted[] =>
						topologicalOrder(new Map([[anchor, root], ...held]), anchor)
							.filter((digest) => digest !== anchor)
							.map((digest) => byDigest.get(digest) as Accepted);
					const reached = bases.map((authenticatedBase, member): Projection => {
						const subject = application();
						const held = new Map<string, EpochVertex>();
						const waiting = new Map(vertices.map(([, vertex], index) => [vertex, moves[index]?.arrival[member] ?? 0]));
						let projection = subject.projectAcceptedOperations({
							authenticatedBase,
							currentEpochOperations: Object.freeze([]),
						} as Input);
						while (waiting.size > 0) {
							// Any move whose parents are here may arrive next.
							const [next] = [...waiting]
								.filter(([{ dependencies }]) => dependencies.every((parent) => parent === anchor || held.has(parent)))
								.sort(([, left], [, right]) => left - right);
							if (next === undefined) throw new Error("the history has a cycle");
							waiting.delete(next[0]);
							held.set(next[0].hash, next[0]);
							projection = subject.projectAcceptedOperations({
								authenticatedBase,
								currentEpochOperations: Object.freeze(ordered(held)),
							} as Input);
						}
						return projection;
					});
					expect(reached[1]).toEqual(reached[0]);
					const complete = ordered(new Map([...vertices].reverse().map(([, vertex]) => [vertex.hash, vertex])));
					made = [
						...made,
						...complete.flatMap(({ operation }) =>
							operation.action === "commit-outcome-v1"
								? [(operation as OutcomeCommitAdmissionOperation).proof.clientOperationId]
								: []
						),
					];
					expect(reached[0]?.outcomes.map(({ proof }) => proof.clientOperationId)).toEqual(
						made.slice(-GRID_ZONE_TRADES_KEPT)
					);
					bases = reached.map((projection) =>
						checkpoint(epoch + 1, application().migration?.canonicalStateBytes(projection) ?? new Uint8Array())
					);
					expect(bases[1]).toEqual(bases[0]);
				}
			}),
			{ numRuns: 10 }
		);
	}, 300_000);
});
