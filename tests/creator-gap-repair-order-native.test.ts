import { decodeCanonical } from "@ts-drp/canonical";
import { MessageType, V3Envelope } from "@ts-drp/types";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, directories, required } from "./fixtures/track-m/room-retention-fixture.js";
import { type ReadinessHoldPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import type { V3RoomCreatorMemberView } from "../packages/node/src/v3-room.js";

// A creator that closed its room with reserved author sequences left owes the room one author-gap row.
// Reopened with a member connected, it writes that row when the member's answer makes it current. The
// row must not be written while other lifecycle work of the room (startup readiness, or a close and
// its adoption) reads the issuance store. Each case holds the row's signature, so an overlap shows.

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__creatorOrdinaryReadinessHold");
	await closeFixtures();
});

const move = (id: string, x: number): Readonly<Record<string, unknown>> =>
	Object.freeze({ action: "placeBlock", id, kind: "stone", x, y: 0 });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A creator reopened owing a gap row, with a member whose answer the test gives.
 * @param onGapSignature - Runs when the reopened creator signs its first row; the signature waits for it.
 * @returns The reopened creator's opening, the actions it published, and the member's answer.
 */
async function reopened(
	onGapSignature: () => Promise<void>
): Promise<{ opening: Promise<ReadinessHoldPeer>; actions: readonly unknown[]; answer(): void }> {
	const directory = mkdtempSync(join(tmpdir(), "creator-gap-order-"));
	directories.add(directory);
	const fixture = await readinessHoldRoom({
		directory,
		scheduledLull: false,
		writers: 1,
		parameters: { authorSequenceBlocks: 1 } as never,
		wrapApplication: (zone) =>
			Object.freeze({ ...zone, writeBehindOperationActions: Object.freeze(["placeBlock"]) }) as typeof zone,
	});
	// The newest row the creator published: what a member's answer attests its view with.
	let held: { preimage: Uint8Array; signature: Uint8Array } | undefined;
	const creator = await fixture.open(0, {
		onNetwork: (network) => {
			const publish = network.publishMessage.bind(network);
			network.publishMessage = (topic, message): Promise<void> => {
				if (message.type === MessageType.MESSAGE_TYPE_V3_ENVELOPE) {
					const envelope = V3Envelope.decode(message.data);
					held = { preimage: envelope.canonicalPreimage, signature: envelope.signature };
				}
				return publish(topic, message);
			};
		},
	});
	await fixture.open(1);
	await creator.room.issue(move("last", 20));
	await fixture.stop(creator);
	const actions: unknown[] = [];
	let ask: Parameters<V3RoomCreatorMemberView["ask"]>[0] | undefined;
	// The first row signed after the answer is the gap row.
	let armed = false;
	const opening = fixture.open(0, {
		reopen: true,
		creatorAnswerHoldMs: 30_000,
		creatorMemberView: {
			ask: (input) => {
				ask = input;
				input.asked?.("member");
				return new Promise((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
			},
		},
		onNetwork: (network) => {
			const publish = network.publishMessage.bind(network);
			network.publishMessage = (topic, message): Promise<void> => {
				if (message.type === MessageType.MESSAGE_TYPE_V3_ENVELOPE)
					actions.push(
						Reflect.get(
							Reflect.get(
								decodeCanonical(V3Envelope.decode(message.data).canonicalPreimage) as object,
								"operation"
							) as object,
							"action"
						)
					);
				return publish(topic, message);
			};
		},
		sign: async (digest, _request, sign) => {
			if (armed) {
				armed = false;
				await onGapSignature();
			}
			return sign(digest);
		},
	});
	return {
		opening,
		actions,
		answer: (): void => {
			armed = true;
			required(ask).answer({ objectId: fixture.objectId, creatorVertex: required(held) });
			required(ask).answered?.("member");
		},
	};
}

it("startup readiness: the member's answer inside it writes no gap row until it ended", async () => {
	const order: string[] = [];
	const room = await reopened(() => Promise.resolve(void order.push("gap")));
	Reflect.set(globalThis, "__creatorOrdinaryReadinessHold", async (): Promise<void> => {
		Reflect.deleteProperty(globalThis, "__creatorOrdinaryReadinessHold");
		room.answer();
		await pause(500);
		order.push("readiness");
	});
	const creator = await room.opening;
	await creator.room.issue(move("after", 21));
	expect(order).toEqual(["readiness", "gap"]);
	expect(room.actions).toContain("$drp.author-gap.v1");
}, 120_000);

it("a close and adoption queued right behind the repair wait for its row", async () => {
	const order: string[] = [];
	const room = await reopened(async () => {
		await pause(1_500);
		order.push("gap");
	});
	const creator = await room.opening;
	const sealed = creator.room.sealEpoch().then((result) => {
		order.push("seal");
		return result;
	});
	room.answer();
	expect(await sealed).toMatchObject({ ok: true });
	await creator.room.adoptCreatorSuccessor();
	expect(order).toEqual(["gap", "seal"]);
	expect(room.actions).toContain("$drp.author-gap.v1");
	await creator.room.issue(move("after", 21));
	expect(creator.room.projection().blocks.map(({ id }) => id)).toEqual(expect.arrayContaining(["last", "after"]));
}, 120_000);
