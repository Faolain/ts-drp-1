/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local test helpers keep their inferred shapes. */
// Track 51 (h): retained repair across builds. A peer on the transport before track 51 (f) (the pinned
// 898539009 room transport, tests/fixtures/mixed-version) shares a room with peers on this build.
//
// The old transport answers a history request only when its bytes are exactly the plain request
// (898539009 room-network.ts route), and pushes its own journal blind with each request it makes. A
// summarized request (the plain bytes, NUL, the summary) is silently dropped there.
//
// Old requester, new answerer: the plain request gets today's full answer; nothing is lost.
// New requester, old answerer: the new peer must still be answered (its request is the plain one) and
// still deliver its own rows (blind push, or an answer to the old peer's request). Rows reach a peer by
// the network only, never by a test seam into the plane.
import type { Message } from "@ts-drp/types";
import { afterEach, describe, expect, it } from "vitest";

import { NodeRoomNetworkAdapter as LegacyRoomNetworkAdapter } from "./fixtures/mixed-version/room-network-898539009.js";
import { creatorDeliveryRoom, envelopeVertex, eventually, sleep } from "./fixtures/track-aa/creator-delivery-room.js";
import { openAll, place } from "./fixtures/track-aa/scenario.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { memoryNetwork } from "./fixtures/track-x/fence-delivery-room.js";

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const TEST_TIMEOUT = 180_000;
const CREATOR = "track-aa-peer-0";
const WRITER = "track-aa-peer-1";
// The retained request schedule a peer runs after it opens (room-network RETAINED_REQUEST_DELAYS, 15 s).
const OPEN_SCHEDULE_MS = 16_000;

/**
 * A room whose `legacy` peers run the pinned 898539009 room transport.
 * @param legacy - Peer ids on the old transport.
 * @returns The room, its creator and its Writer.
 */
async function mixedRoom(legacy: readonly string[]) {
	const network = memoryNetwork({
		roomTransport: (peerId, node, ephemeral) =>
			legacy.includes(peerId) ? (new LegacyRoomNetworkAdapter(node, ephemeral) as never) : undefined,
	});
	const fixture = await creatorDeliveryRoom({ profile: "settlement", network });
	const [creator, writer] = (await openAll(fixture)).map(required);
	return { fixture, creator: required(creator), writer: required(writer) };
}

const operationId = (message: Message) =>
	(envelopeVertex(message)?.operation as Readonly<Record<string, unknown>> | undefined)?.id;

/**
 * Lose every copy of one placement on one route until released.
 * @param fixture - The room.
 * @param from - The sending peer.
 * @param to - The receiving peer.
 * @param id - The placement's operation id.
 * @returns Releases the loss.
 */
function hold(fixture: Awaited<ReturnType<typeof creatorDeliveryRoom>>, from: string, to: string, id: string) {
	let held = true;
	fixture.network.lose(
		(delivery) => held && delivery.from === from && delivery.to === to && operationId(delivery.message) === id
	);
	return () => {
		held = false;
	};
}

function digestOf(fixture: Awaited<ReturnType<typeof creatorDeliveryRoom>>, from: string, id: string) {
	return required(fixture.sentBy(from).find(({ message }) => operationId(message) === id)).digest;
}

describe("track 51 (h) mixed versions: retained repair between an old and a new room transport", () => {
	it(
		"an old Writer's plain request gets the new creator's full answer, and its blind push reaches the creator",
		async () => {
			const { fixture, creator, writer } = await mixedRoom([WRITER]);
			await place(writer, "journal", 3);
			await place(creator, "creator", 1, 2);
			await fixture.network.idle();
			const releaseMissed = hold(fixture, CREATOR, WRITER, "missed-0");
			const releaseUnseen = hold(fixture, WRITER, CREATOR, "unseen-0");
			await place(creator, "missed", 1, 4);
			await place(writer, "unseen", 1, 6);
			await fixture.network.idle();
			const missed = digestOf(fixture, CREATOR, "missed-0");
			const unseen = digestOf(fixture, WRITER, "unseen-0");
			expect(writer.accepted.has(missed)).toBe(false);
			expect(creator.accepted.has(unseen)).toBe(false);
			releaseMissed();
			releaseUnseen();
			required(fixture.ports.get(1)).requestMissingRetainedHistory();
			expect(await eventually(() => writer.accepted.has(missed), 20_000), "the creator's row at the old Writer").toBe(
				true
			);
			expect(await eventually(() => creator.accepted.has(unseen), 20_000), "the old Writer's row at the creator").toBe(
				true
			);
		},
		TEST_TIMEOUT
	);

	it(
		"a new Writer's request to an old creator is answered: the creator's row it missed is delivered",
		async () => {
			const { fixture, creator, writer } = await mixedRoom([CREATOR]);
			await place(writer, "journal", 3);
			await place(creator, "creator", 1, 2);
			await fixture.network.idle();
			const release = hold(fixture, CREATOR, WRITER, "missed-0");
			await place(creator, "missed", 1, 4);
			await fixture.network.idle();
			const missed = digestOf(fixture, CREATOR, "missed-0");
			expect(writer.accepted.has(missed)).toBe(false);
			release();
			required(fixture.ports.get(1)).requestMissingRetainedHistory();
			expect(await eventually(() => writer.accepted.has(missed), 20_000), "the old creator's row at the Writer").toBe(
				true
			);
		},
		TEST_TIMEOUT
	);

	it(
		"a new creator's delivery-repair sweep reaches an old Writer: the Writer's row it lost is delivered",
		async () => {
			const { fixture, creator, writer } = await mixedRoom([WRITER]);
			await place(writer, "journal", 3);
			await fixture.network.idle();
			// Past the Writer's own open schedule (its requests push its journal blind): only the creator's
			// sweep can recover the row now.
			await sleep(OPEN_SCHEDULE_MS);
			const release = hold(fixture, WRITER, CREATOR, "unseen-0");
			await place(writer, "unseen", 1, 4);
			await fixture.network.idle();
			const unseen = digestOf(fixture, WRITER, "unseen-0");
			expect(creator.accepted.has(unseen)).toBe(false);
			release();
			expect(await eventually(() => creator.accepted.has(unseen), 30_000), "the old Writer's row at the creator").toBe(
				true
			);
		},
		TEST_TIMEOUT
	);
});
