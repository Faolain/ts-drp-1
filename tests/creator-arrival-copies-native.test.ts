import { V3Envelope } from "@ts-drp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { creatorDeliveryRoom, envelopeMessage } from "./fixtures/track-aa/creator-delivery-room.js";
import { admitted, ingressWarnings, openAll, place, placedRows } from "./fixtures/track-aa/scenario.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";

// While a creator is slow, its peers re-offer every row it has not admitted. Its input queue holds 32
// jobs, and a copy of a row already waiting there used to take one of them: a handful of rows filled the
// queue and the next member's row was refused. A copy of a waiting row now joins it.

// Recorded before every import: the plane binds console.warn at module load.
const warnings = vi.hoisted(() => {
	const recorded: unknown[][] = [];
	console.warn = (...args: unknown[]): void => {
		recorded.push(args);
	};
	return recorded;
});

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const TEST_TIMEOUT = 180_000;
const refusals = (mark: number): number => ingressWarnings(warnings, mark)["admission-rejected"] ?? 0;

interface DirectRoom {
	readonly fixture: Awaited<ReturnType<typeof creatorDeliveryRoom>>;
	readonly creator: Awaited<ReturnType<typeof openAll>>[number];
	readonly rows: ReturnType<typeof placedRows>;
	readonly digests: string[];
	/** Loses everything the Writer sends the creator from here on, so no repair can stand in for a copy. */
	cutOff(): void;
	send(message: DirectRoom["rows"][number]["message"]): Promise<void>;
}

/**
 * A room whose Writer's rows reach the creator only as the direct copies a test sends.
 * @param label - Names the rows.
 * @param count - The Writer's rows.
 * @returns The room, the rows and a direct sender.
 */
async function directRoom(label: string, count: number): Promise<DirectRoom> {
	const fixture = await creatorDeliveryRoom({ profile: "shipped" });
	const [creator, writer] = await openAll(fixture);
	const to = required(creator).peerId;
	const from = required(writer).peerId;
	fixture.network.lose((sent) => sent.kind === "gossip" && sent.from === from && sent.to === to);
	const ids = await place(required(writer), label, count);
	await fixture.network.idle();
	const rows = placedRows(fixture, required(writer), ids);
	const node = required(fixture.nodes.get(from));
	return {
		fixture,
		creator: required(creator),
		rows,
		digests: rows.map((row) => row.digest),
		cutOff: (): void => fixture.network.lose((sent) => sent.from === from && sent.to === to),
		send: (message): Promise<void> => node.sendMessage(to, message),
	};
}

describe("copies of a row waiting at a busy creator", () => {
	it(
		"take no queue slot, so another row still gets in",
		async () => {
			const room = await directRoom("copies", 8);
			room.fixture.creatorGate.hold();
			const mark = warnings.length;
			for (let round = 0; round < 8; round++) for (const row of room.rows.slice(0, 7)) await room.send(row.message);
			await room.send(required(room.rows[7]).message);
			await room.fixture.network.idle();
			expect(refusals(mark), "57 arrivals of 8 rows fit 32 slots").toBe(0);
			room.fixture.creatorGate.release();
			expect(await admitted(room.creator, room.digests)).toMatchObject({ complete: true });
		},
		TEST_TIMEOUT
	);

	it(
		"a forged copy that arrived first does not stand in for the genuine row",
		async () => {
			const room = await directRoom("forged", 3);
			room.fixture.creatorGate.hold();
			const entered = room.fixture.creatorGate.entered;
			// The first row holds the queue, so everything after it waits.
			await room.send(required(room.rows[0]).message);
			await room.fixture.creatorGate.whenEntered(entered + 1);
			const mark = warnings.length;
			for (const { message } of room.rows.slice(1)) {
				const envelope = V3Envelope.decode(message.data);
				const signature = Uint8Array.from(envelope.signature);
				signature[0] = required(signature[0]) ^ 1;
				const forged = V3Envelope.encode({ ...envelope, signature }).finish();
				await room.send(envelopeMessage(message.objectId, forged, message.sender));
				await room.send(message);
			}
			await room.fixture.network.idle();
			room.cutOff();
			expect(refusals(mark)).toBe(0);
			room.fixture.creatorGate.release();
			expect(await admitted(room.creator, room.digests)).toMatchObject({ complete: true });
		},
		TEST_TIMEOUT
	);

	it(
		"a waiting copy's place is given up once it is checked, so a later copy is checked too",
		async () => {
			const room = await directRoom("again", 2);
			const [parent, child] = [required(room.rows[0]), required(room.rows[1])];
			const topic = parent.message.objectId;
			const envelope = V3Envelope.decode(parent.message.data);
			const signature = Uint8Array.from(envelope.signature);
			signature[0] = required(signature[0]) ^ 1;
			const forged = envelopeMessage(
				topic,
				V3Envelope.encode({ ...envelope, signature }).finish(),
				parent.message.sender
			);
			// Checked and refused each time: the second refusal shows that nothing stood in for it.
			const mark = warnings.length;
			for (let round = 1; round <= 2; round++) {
				await room.send(forged);
				await expect
					.poll(() => Object.values(ingressWarnings(warnings, mark)).reduce((sum, count) => sum + count, 0))
					.toBe(round);
			}
			await room.send(parent.message);
			await room.send(child.message);
			expect(await admitted(room.creator, room.digests)).toMatchObject({ complete: true });
		},
		TEST_TIMEOUT
	);
});
