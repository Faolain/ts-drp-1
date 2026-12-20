import { encodeCanonical } from "@ts-drp/canonical";
import { Keychain } from "@ts-drp/keychain";
import { afterEach, beforeEach, expect, it } from "vitest";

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

afterEach(async () => expect(await closeChatSharesRooms()).toEqual([]));
const message = (id: string): Readonly<Record<string, unknown>> => ({
	action: "message",
	clientOperationId: id,
	displayTimeMs: 1791662400000,
	text: id,
});
let f: ChatSharesRoom;
let creator: ChatSharesPeer;
let old: ChatSharesPeer;
beforeEach(async () => {
	f = await chatSharesRoomFixture({
		members: ["genesis", "late"],
		format: "shared",
		genesisStateBytes: (input) => createShippingChatSharesGenesisStateBytes({ ...input, version: 6 }),
	});
	creator = await f.open(0);
	old = await f.open(1);
});

it("binds handoff to one ACL, rejects replay and admits only the successor through SQLite reopen", async () => {
	let next = await f.open(2, { receiveOnly: true });
	await creator.room.issue(message("welcome"));
	expect(await next.receive(await f.issuedAfter(0, null), 0)).toBe(true);
	const keys = new Keychain({ private_key_seed: "peer", local_author_seed: required(f.identities[1]).seed });
	await keys.start();
	const rotation = await keys.rotation.rotate({ objectId: f.objectId, epoch: 0 }, required(f.identities[2]).seed);
	expect(keys.localAuthorId).toBe(required(f.identities[2]).author);
	const change = { kind: "rotate", rotation } as const;
	for (const patch of [{ objectId: "other" }, { signature: "0".repeat(128) }, { epoch: 1 }]) {
		await expect(creator.room.stageWriterChange({ ...change, rotation: { ...rotation, ...patch } })).rejects.toThrow();
	}
	expect(creator.room.previewLatchedAcl().stagedOperations).toHaveLength(0);
	await creator.room.stageWriterChange(change);
	await expect(creator.room.stageWriterChange(change)).rejects.toThrow();
	expect(creator.room.previewLatchedAcl().stagedOperations).toHaveLength(2);
	expect(await next.receive(await f.issuedAfter(0, null), 0)).toBe(true);
	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	await expect(creator.room.stageWriterChange(change)).rejects.toThrow();
	await f.install(old);
	await expect(old.room.issue(message("obsolete"))).rejects.toThrow();
	await f.install(next);
	// Chat grants capacity separately from the protocol writer role.
	await creator.room.issue(
		required(
			shippingChatShareUpdate({
				capacity: restoreShippingChatSharesState(creator.stateBytes()).capacity,
				exactCanonicalLatchedAclBytes: encodeCanonical(creator.room.previewLatchedAcl().current),
			})
		)
	);
	expect(await next.receive(await f.issuedAfter(0, null), 0)).toBe(true);
	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	await f.install(next);
	await f.stop(next);
	next = await f.open(2, { promote: true });
	await next.room.issue(message("successor"));
	expect(await creator.receive(await f.issuedAfter(2, null), 2)).toBe(true);
	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	await f.install(next);
	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	await f.install(next);
	await f.stop(next);
	next = await f.open(2, { reopen: true });
	expect(next.room.authority()).toMatchObject({ epoch: 4 });
	await next.room.issue(message("reopened"));
	await keys.stop();
});

it("allows only an admin to revoke a compromised writer without its signature", async () => {
	const change = { kind: "compromise", author: required(f.identities[1]).author } as const;
	await expect(old.room.stageWriterChange(change)).rejects.toThrow();
	await creator.room.stageWriterChange(change);
	expect((await creator.room.sealEpoch()).ok).toBe(true);
	await creator.room.adoptCreatorSuccessor();
	await f.install(old);
	await expect(old.room.issue(message("compromised"))).rejects.toThrow();
});
