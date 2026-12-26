import { decodeCanonical } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { afterEach, expect, it } from "vitest";

import { chatSharesRoomFixture, closeChatSharesRooms } from "./fixtures/chat-membership-shares/room.js";
import { createShippingChatWindowGenesisStateBytes } from "../examples/chat/src/v3-chat-window.js";

// A member installs the next epoch, and the answer of its account's room-head service to that install's commit is
// lost, or that service never got it. The next try finds the epoch installed. It took new changes at once, before the
// author fence that proves, for a member that falls behind, which of its changes were never admitted: once the member
// was two epochs behind, all but the first of them were neither delivered nor given back to the page.

afterEach(async () => {
	expect(await closeChatSharesRooms()).toEqual([]);
});

const message = (text: string): { action: string; clientOperationId: string; displayTimeMs: number; text: string } => ({
	action: "message",
	clientOperationId: text,
	displayTimeMs: 1_791_662_400_000,
	text,
});
const signed = (row: DurableIssuanceOutboxRecord): { epoch: number; operation: { action: string; text?: string } } =>
	decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as ReturnType<typeof signed>;

it.each([
	{ lost: "the answer", newer: false },
	{ lost: "the request, with a newer epoch on offer,", newer: true },
])(
	"when $lost is lost, a member gets every change back that never reached the creator",
	async ({ newer }) => {
		let lose = false;
		const service = (peer: number, phase: string): void => {
			if (!lose || peer !== 1 || phase !== "commit") return;
			lose = false;
			throw new Error("the account's service does not reply");
		};
		const f = await chatSharesRoomFixture({
			members: ["genesis"],
			format: "window",
			genesisStateBytes: createShippingChatWindowGenesisStateBytes,
			...(newer ? { beforeFloorWrite: service } : { afterFloorWrite: service }),
		});
		const creator = await f.open(0);
		const member = await f.open(1);
		const roll = async (): Promise<void> => {
			await creator.room.issue(message(`creator-${creator.room.authority()?.epoch ?? 0}`));
			expect((await creator.room.sealEpoch()).ok).toBe(true);
			await creator.room.adoptCreatorSuccessor();
		};
		await roll();
		await f.install(member);
		await roll();
		lose = true;
		await expect(f.install(member)).rejects.toThrow("D110C_FLOOR_UNAVAILABLE");
		if (newer) {
			await roll();
			await expect(f.install(member)).rejects.toThrow("creator recipient retry conflicts with retained successor");
		} else await f.install(member);
		expect(member.room.authority()?.epoch).toBe(2);

		const changes = ["first", "second", "third"];
		for (const change of changes) await member.room.issue(message(change));
		const written = (await f.issuedAfter(1, null)).map(signed).filter((row) => row.epoch === 2);
		// Nothing of it reaches the creator, which goes on until it is two epochs ahead.
		if (!newer) await roll();
		await roll();
		await f.install(member);
		expect(await member.room.unresolvedAcceptedWork()).toEqual([]);
		const back = member.room.settlementStatus?.()?.undelivered.flatMap((entry) => entry.operations);
		expect(back?.map((operation) => operation.text)).toEqual(changes);
		expect(written.map((row) => row.operation.text ?? row.operation.action)).toEqual([
			"$drp.author-fence.v1",
			...changes,
		]);
	},
	120_000
);
