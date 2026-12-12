import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom, vertexOf } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { type ReadinessHoldPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// RED (decision row 120, fix/drain-replacement-supersession): the settlement drain carries a displaced
// own row whose move a newer own move of the same identity supersedes, so the older move can commit
// after the newer one and stay in the creator's state for good.
//
// Seen in the browser Grid gate at 4x CPU (diag leg gbi-diag4x-0012-1, block m-1): the member reissued a
// given-back stone placement (row 324), then placed the same block as sand (row 325). The epoch closed
// without both. The next install's drain carried the stone (324 -> 334) and stopped there (rule R: the
// caller already held a newer offer), so the sand row was left for the install after. That install's
// drain replaced rows in sequence order: the sand (source 325 -> 336) before the stone (334 -> 344). The
// creator admitted 336, and then the stone's carrier (344, re-sent as 349) after it: conservation failed,
// with both replicas holding the older stone.
//
// Wanted: when the drain builds the replacement of a displaced row, a move that a newer own move of the
// same identity supersedes is declined (never carried), so the newer placement is the block's settled
// state in every replica.
//
// Both cases displace the older placement and the newer one at one install, let rule R carry only the
// older one there, lose that carrier too, and settle at the next install.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

// The second case refuses the stone's first replay (epoch 2), so the room gives it back and the member
// reissues it later (a reissued row, whose move's origin is the plan's reissue origin, as row 324 in the
// trace). A policy is a function of its context: an epoch's journal is replayed under the same epoch.
const REFUSING_EPOCH = 2;
let refusing = false;
afterEach(() => {
	refusing = false;
});
const fresh = Object.freeze({ kind: "fresh" as const, commit: () => "committed" as const, release: () => undefined });
const stoneRefusingPolicy = (
	context: Readonly<{ epoch: number }>
): Readonly<{ reserve(operation: Readonly<Record<string, unknown>>): typeof fresh | Readonly<{ kind: "rejected" }> }> =>
	Object.freeze({
		reserve: (operation: Readonly<Record<string, unknown>>) =>
			refusing && context.epoch === REFUSING_EPOCH && operation.id === "m-1" && operation.kind === "stone"
				? Object.freeze({ kind: "rejected" as const })
				: fresh,
	});

const place = (kind: string, x: number): { action: string; id: string; kind: string; x: number; y: number } => ({
	action: "placeBlock",
	id: "m-1",
	kind,
	x,
	y: 0,
});
const rowLabel = (row: DurableIssuanceOutboxRecord): string => {
	const operation = vertexOf(row).operation as Record<string, unknown> | undefined;
	return isControl(row)
		? `${row.commit.authorSequence}:control`
		: `${row.commit.authorSequence}:${String(operation?.kind)}(${String(operation?.x)})`;
};

async function supersessionRoom(): Promise<{
	creator: ReadinessHoldPeer;
	writer: ReadinessHoldPeer;
	deliver(): Promise<readonly string[]>;
	deliverFenceLoseRest(): Promise<readonly string[]>;
	rollover(epoch: number, ruleR?: boolean): Promise<void>;
	block(peer: ReadinessHoldPeer): string;
}> {
	const fixture = await readinessHoldRoom({ writers: 1, createOperationAdmissionPolicy: stoneRefusingPolicy as never });
	const creator = await fixture.open(0);
	// Rule R, as in the trace: the install's caller "holds a newer offer" once the drain has signed one
	// replacement. The drain first asks after its author fence (before its first replacement batch), and
	// then before each later replacement's signature.
	let signatures = 0;
	const writer = await fixture.open(1, {
		sign: (digest, _request, sign) => {
			signatures += 1;
			return sign(digest);
		},
	});
	const afterOneReplacement = (): (() => boolean) => {
		let first: number | undefined;
		return () => {
			if (first === undefined) {
				first = signatures;
				return false;
			}
			return signatures > first;
		};
	};
	let delivered: number | null = null;
	const published = (): Promise<readonly DurableIssuanceOutboxRecord[]> => fixture.publishedAfter(1, delivered);
	const send = async (rows: readonly DurableIssuanceOutboxRecord[]): Promise<void> => {
		for (let start = 0; start < rows.length; start += 16) {
			const chunk = rows.slice(start, start + 16);
			const last = chunk.findLastIndex((row) => !isControl(row));
			if (last >= 0) await creator.receive(chunk.slice(0, last + 1), 1);
			creator.inject(chunk.slice(last + 1), 1);
		}
	};
	/** Delivers every row the Writer published so far. */
	const deliver = async (): Promise<readonly string[]> => {
		const rows = await published();
		await send(rows);
		if (rows.length !== 0) delivered = required(rows.at(-1)).commit.authorSequence;
		return rows.map(rowLabel);
	};
	/** Delivers the Writer's leading control rows (its author fence) and loses every row after them. */
	const deliverFenceLoseRest = async (): Promise<readonly string[]> => {
		const rows = await published();
		const lead = rows.findIndex((row) => !isControl(row));
		await send(lead === -1 ? rows : rows.slice(0, lead));
		if (rows.length !== 0) delivered = required(rows.at(-1)).commit.authorSequence;
		return rows.map(rowLabel);
	};
	const rollover = async (epoch: number, ruleR = false): Promise<void> => {
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		const transfer = await settlementDelivery(fixture as unknown as SettlementRoom, 1);
		Reflect.set(writer.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await writer.room.installCreatorSuccessor({
			offer: transfer.offer,
			peers: transfer.peers,
			...(ruleR ? { queued: afterOneReplacement() } : {}),
		});
		expect(writer.room.authority()?.epoch).toBe(epoch);
	};
	const block = (room: typeof creator): string => {
		const found = (
			room.room.projection() as { blocks: readonly { id: string; kind: string; x: number }[] }
		).blocks.find((value) => value.id === "m-1");
		return found === undefined ? "absent" : `${found.kind}(${found.x})`;
	};
	return { creator, writer, deliver, deliverFenceLoseRest, rollover, block };
}

/**
 * The common tail: the older stone and the newer sand are displaced at the next install, which carries
 * only the stone (rule R); that carrier is lost too, and the install after settles everything.
 * @param room - The room.
 * @param epoch - The epoch the next install reaches.
 * @returns The creator's and the Writer's settled block, and the rows each install published.
 */
async function settleAfterRuleR(
	room: Awaited<ReturnType<typeof supersessionRoom>>,
	epoch: number
): Promise<{
	lost: readonly string[];
	ruleR: readonly string[];
	carried: readonly string[];
	creator: string;
	writer: string;
}> {
	const lost = await room.deliverFenceLoseRest();
	await room.rollover(epoch, true);
	const ruleR = await room.deliverFenceLoseRest();
	// The setup: rule R stopped the drain after one replacement (the older stone before the fix).
	expect(
		ruleR.filter((row) => !row.endsWith(":control")).length,
		`rule R carries one row: ${JSON.stringify(ruleR)}`
	).toBe(1);
	await room.rollover(epoch + 1);
	const carried = await room.deliver();
	await room.rollover(epoch + 2);
	await room.deliver();
	await room.rollover(epoch + 3);
	return { lost, ruleR, carried, creator: room.block(room.creator), writer: room.block(room.writer) };
}

it("an older placement the member placed again is never carried after the newer one: the newer one settles", async () => {
	const room = await supersessionRoom();
	await room.writer.room.issue(place("wood", 0));
	await room.deliver();
	await room.rollover(1);
	await room.deliver();
	// Epoch 1: the older placement, then the newer placement of the same block; neither reaches the creator.
	await room.writer.room.issue(place("stone", 1));
	await room.writer.room.issue(place("sand", 2));
	const settled = await settleAfterRuleR(room, 2);
	console.log(`DRAIN_SUPERSESSION_PLAIN ${JSON.stringify(settled)}`);
	expect(settled.creator, "the creator settles the newer placement").toBe("sand(2)");
	expect(settled.writer, "the member settles the newer placement").toBe("sand(2)");
}, 600_000);

it("a reissued given-back placement is never carried after the member's newer placement: the newer one settles", async () => {
	const room = await supersessionRoom();
	await room.writer.room.issue(place("wood", 0));
	await room.deliver();
	await room.rollover(1);
	await room.deliver();
	// Epoch 1: the stone is lost; its replay at the next install (epoch 2) is refused, so it is given back.
	await room.writer.room.issue(place("stone", 1));
	await room.deliverFenceLoseRest();
	refusing = true;
	await room.rollover(2);
	const undelivered = required(room.writer.room.settlementStatus?.()).undelivered;
	expect(
		undelivered.map((move) => move.operations[0]?.kind),
		"the stone is given back"
	).toEqual(["stone"]);
	await room.deliver();
	await room.rollover(3);
	await room.deliver();
	// Epoch 3: the member reissues the given-back stone with its record, then places the block as sand.
	await room.writer.room.issue(required(undelivered[0]?.operations[0]), {
		handBack: required(undelivered[0]).handBack,
	});
	await room.writer.room.issue(place("sand", 2));
	const settled = await settleAfterRuleR(room, 4);
	console.log(`DRAIN_SUPERSESSION_REISSUE ${JSON.stringify(settled)}`);
	expect(settled.creator, "the creator settles the newer placement").toBe("sand(2)");
	expect(settled.writer, "the member settles the newer placement").toBe("sand(2)");
}, 600_000);
