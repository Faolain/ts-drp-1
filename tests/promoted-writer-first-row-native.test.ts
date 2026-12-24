import { encodeCanonical } from "@ts-drp/canonical";
import { afterEach, describe, expect, it } from "vitest";

import {
	type ChatSharesPeer,
	type ChatSharesRoom,
	chatSharesRoomFixture,
	closeChatSharesRooms,
	required,
} from "./fixtures/chat-membership-shares/room.js";
import {
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	shippingChatShareUpdate,
} from "../examples/chat/src/v3-chat-shares.js";

// A genesis Writer's author sequence 0 is its signed genesis bootstrap: no application move, never
// settled or replaced. A member made a Writer after genesis has no bootstrap, so its sequence 0 is
// its first message. The settlement scan and the covered-row authentication took every sequence 0
// for a bootstrap:
// - a first message whose checkpoint the creator sealed before it arrived was never replaced (lost,
//   with nothing reported as undelivered), and every later install refused "creator recovery
//   dependency hold unavailable:outbox-classification:0:displaced:published": the member never
//   followed the room again;
// - a revoked member could not install its removal checkpoint ("v3 recovery vertex is not
//   authenticated"): the frontier that settles its rows did not cover its first message.
// Genuine SQLite, Ed25519 and room owners; the shipped page promotes a joiner on its first Send
// exactly this way (examples/chat/src/chat-room.ts promoteToWriter).

afterEach(async () => {
	expect(await closeChatSharesRooms()).toEqual([]);
});

const message = (id: string): Readonly<Record<string, unknown>> => ({
	action: "message",
	clientOperationId: id,
	displayTimeMs: 1_791_662_400_000,
	text: id,
});
const ids = (peer: ChatSharesPeer): string[] => peer.room.projection().messages.map((row) => row.clientOperationId);
const acl = (peer: ChatSharesPeer): Uint8Array => encodeCanonical(peer.room.previewLatchedAcl().current);

async function rollover(creator: ChatSharesPeer): Promise<number> {
	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	return required(creator.room.authority()).epoch;
}

/**
 * A room whose late joiner followed two checkpoints as an observer, was granted Writer and a share,
 * and has just been reopened as a Writer over the same databases, having issued nothing yet.
 * @returns The room, the creator, and the promoted joiner.
 */
async function promotedJoiner(): Promise<{ f: ChatSharesRoom; creator: ChatSharesPeer; joiner: ChatSharesPeer }> {
	const f = await chatSharesRoomFixture({
		members: ["late"],
		format: "shared",
		genesisStateBytes: (input) => createShippingChatSharesGenesisStateBytes({ ...input, version: 6 }),
	});
	const creator = await f.open(0);
	const observer = await f.open(1, { receiveOnly: true });
	const target = required(f.identities[1]).author;
	await creator.room.issue({ action: "acl", kind: "grant", group: "writer", target });
	await rollover(creator);
	await f.install(observer);
	const update = shippingChatShareUpdate({
		capacity: restoreShippingChatSharesState(creator.stateBytes()).capacity,
		exactCanonicalLatchedAclBytes: acl(creator),
	});
	await creator.room.issue(required(update));
	expect(await observer.receive(await f.issuedAfter(0, null), 0)).toBe(true);
	await rollover(creator);
	await f.install(observer);
	await f.stop(observer);
	const joiner = await f.open(1, { promote: true });
	expect(joiner.room.authority()).toMatchObject({ epoch: 2, lifecycle: "active" });
	expect(await f.issuedAfter(1, null)).toEqual([]);
	return { f, creator, joiner };
}

describe("a Writer promoted after genesis: its author sequence 0 is its first message, not a bootstrap", () => {
	it("re-offers a first message that missed its checkpoint, and keeps installing", async () => {
		const { f, creator, joiner } = await promotedJoiner();
		await joiner.room.issue(message("first"));
		const [first, ...rest] = await f.issuedAfter(1, null);
		expect(rest).toEqual([]);
		expect(required(first).commit.authorSequence).toBe(0);
		// The creator seals before the message arrives: it is in no Cut.
		await rollover(creator);
		await f.install(joiner);
		// The install replaces it in the new epoch: the sender still shows it, and the creator gets it.
		expect(ids(joiner)).toEqual(["first"]);
		expect(await creator.receive(await f.issuedAfter(1, 0), 1, 30_000)).toBe(true);
		expect(ids(creator)).toEqual(["first"]);
		for (let step = 0; step < 6; step++) {
			const epoch = await rollover(creator);
			await f.install(joiner);
			expect(joiner.room.authority()).toMatchObject({ epoch, lifecycle: "active" });
		}
		expect(ids(joiner)).toEqual(["first"]);
		expect(Buffer.from(joiner.stateBytes()).equals(Buffer.from(creator.stateBytes()))).toBe(true);
	}, 240_000);

	it("installs its removal checkpoint after its first message was admitted", async () => {
		const { f, creator, joiner } = await promotedJoiner();
		await joiner.room.issue(message("first"));
		expect(await creator.receive(await f.issuedAfter(1, null), 1, 30_000)).toBe(true);
		await rollover(creator);
		await f.install(joiner);
		await creator.room.issue({
			action: "acl",
			kind: "revoke",
			group: "writer",
			target: required(f.identities[1]).author,
		});
		for (let step = 0; step < 3; step++) {
			const epoch = await rollover(creator);
			await f.install(joiner);
			expect(joiner.room.authority()?.epoch).toBe(epoch);
		}
		expect(ids(joiner)).toEqual(["first"]);
		expect(ids(creator)).toEqual(["first"]);
	}, 240_000);
});
