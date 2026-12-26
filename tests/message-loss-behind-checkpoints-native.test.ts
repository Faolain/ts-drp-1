import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { chatMessage, newChatWriter, signed } from "./fixtures/chat-membership-shares/new-writer.js";
import { closeChatSharesRooms } from "./fixtures/chat-membership-shares/room.js";
import type { V3RoomSettlementStatus } from "../packages/node/src/v3-room.js";

// A Chat member writes its first messages, and only some of them reach the creator before the member falls two or
// more epochs behind. In the epoch of its first message a member has no author fence, so only the first message
// that had not arrived was given back to the page; the others were neither delivered nor given back. What the
// creator did accept must never come back: the page would send it a second time.

let directory = "";
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "chat-behind-checkpoints-"));
});
afterEach(async () => {
	expect(await closeChatSharesRooms()).toEqual([]);
	rmSync(directory, { recursive: true, force: true });
});

const written = ["a", "b", "c", "d"];

it.each([
	{ label: "the first two", arrive: ["a", "b"], accepted: ["a", "b"] },
	{ label: "none", arrive: [], accepted: [] },
	{ label: "all", arrive: written, accepted: written },
	// d waits at the creator for c and is not accepted without it.
	{ label: "all but the third", arrive: ["a", "b", "d"], accepted: ["a", "b"] },
	// The page was reloaded between b and c: the later messages still depend on the earlier ones.
	{ label: "only those after a reload", arrive: ["c", "d"], accepted: [], reload: true },
])(
	"a new Writer two epochs behind, of whose messages $label arrived, has each said once",
	async (scenario) => {
		const writer = await newChatWriter(directory, 2);
		const { f, creator, roll, rowsOf } = writer;
		let { member } = writer;
		const said = (): unknown[] =>
			creator.room
				.projection()
				.messages.map((message) => message.text)
				.filter((text) => written.includes(String(text)));
		for (const text of written) {
			if (scenario.reload === true && text === "c") {
				await f.stop(member);
				// As after its first reload: the stores that a member without a full epoch behind it lacks are created.
				member = await f.open(1, { promote: true });
			}
			await member.room.issue(chatMessage(text));
		}
		const rows = (await rowsOf(1)).filter((row) => scenario.arrive.includes(signed(row).operation.text ?? ""));
		for (const row of rows) await creator.receive([row], 1, 2_000);
		expect(said()).toEqual(scenario.accepted);

		await roll();
		await roll();
		await f.install(member);
		const givenBack = (): V3RoomSettlementStatus["undelivered"] => member.room.settlementStatus?.()?.undelivered ?? [];
		expect(givenBack().flatMap(({ operations }) => operations.map(({ text }) => text))).toEqual(
			written.filter((text) => !scenario.accepted.includes(text))
		);
		expect(await member.room.unresolvedAcceptedWork()).toEqual([]);

		// The page sends again what came back, and the room goes on.
		for (const { operations, handBack } of givenBack()) await member.room.issue(operations[0], { handBack });
		if (scenario.accepted.length < written.length) expect(await creator.receive(await rowsOf(1), 1)).toBe(true);
		for (let epoch = 0; epoch < 3; epoch++) {
			expect([...said()].sort()).toEqual(written);
			expect(givenBack()).toEqual([]);
			await roll();
			await f.install(member);
		}
	},
	180_000
);
