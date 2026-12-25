/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the existing native capability signatures. */
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";

import { chatSharesRoomFixture, required } from "./room.js";
import {
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	shippingChatShareUpdate,
} from "../../../examples/chat/src/v3-chat-shares.js";

/**
 * @param text - The message.
 * @returns The operation that says it.
 */
export const chatMessage = (text: string) => ({
	action: "message" as const,
	clientOperationId: text,
	displayTimeMs: 1_791_662_400_000,
	text,
});

/**
 * @param row - A signed row.
 * @returns What it says about itself.
 */
export const signed = (row: DurableIssuanceOutboxRecord) =>
	decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as {
		epoch: number;
		authorSequence: number;
		operation: { action: string; text?: string };
	};

/**
 * A Chat member as its page makes it: it follows the room as a reader, is granted Writer, and opens as a Writer
 * with its first message. Until its first install as a Writer it has issued nothing, so not even an author fence.
 * @param directory - The devices' stores.
 * @param epochs - Epochs it follows before it opens as a Writer (at least 2: grant, share).
 * @param beforeWriter - Runs when the member followed them, before it reopens.
 * @returns The room, both peers and what the test does with them.
 */
export async function newChatWriter(directory: string, epochs: number, beforeWriter?: () => Promise<void>) {
	const f = await chatSharesRoomFixture({
		directory,
		members: ["late"],
		format: "shared",
		genesisStateBytes: (input) => createShippingChatSharesGenesisStateBytes({ ...input, version: 6 }),
	});
	const creator = await f.open(0);
	const member = await f.open(1, { receiveOnly: true });
	let said = 0;
	// One epoch of the creator: its message, the share update that is due, the rollover.
	const roll = async (heardBy?: typeof member): Promise<void> => {
		await creator.room.issue(chatMessage(`creator-${said++}`));
		if (heardBy !== undefined) await heardBy.receive(await rowsOf(0), 0);
		const share = shippingChatShareUpdate({
			capacity: restoreShippingChatSharesState(creator.stateBytes()).capacity,
			exactCanonicalLatchedAclBytes: encodeCanonical(creator.room.previewLatchedAcl().current),
		});
		if (share !== undefined) await creator.room.issue(share);
		const sealed = await creator.room.sealEpoch();
		if (!sealed.ok) throw new Error("the creator did not seal", { cause: sealed });
		await creator.room.adoptCreatorSuccessor();
	};
	// A peer's own rows of one epoch, by default the creator's current one.
	const rowsOf = async (index: number, epoch = creator.room.authority()?.epoch ?? 0) =>
		(await f.issuedAfter(index, null)).filter((row) => signed(row).epoch === epoch);
	await creator.room.issue({
		action: "acl",
		kind: "grant",
		group: "writer",
		target: required(f.identities[1]).author,
	});
	for (let epoch = 0; epoch < epochs; epoch++) {
		await roll(member);
		await f.install(member);
	}
	await beforeWriter?.();
	await f.stop(member);
	return { f, creator, member: await f.open(1, { promote: true }), roll, rowsOf };
}
