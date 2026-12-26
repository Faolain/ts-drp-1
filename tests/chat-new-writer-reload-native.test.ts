import { decodeCanonical } from "@ts-drp/canonical";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { chatMessage, newChatWriter } from "./fixtures/chat-membership-shares/new-writer.js";
import { closeChatSharesRooms } from "./fixtures/chat-membership-shares/room.js";

// A Chat member becomes a Writer with its first message and reloads its page in that same epoch. Its reopened
// plane first has to finish clearing an old epoch away; until then it refuses every new row. The startup drain
// ran before that, and its author fence, which the member owes since its first message, was refused: "v3
// operation admission is halted until recovery". The room ended, while the page said that it was connected.

const directory = mkdtempSync(join(tmpdir(), "chat-new-writer-reload-"));
afterEach(async () => {
	expect(await closeChatSharesRooms()).toEqual([]);
	rmSync(directory, { recursive: true, force: true });
});

// The newest epoch that the member's device has finished clearing away, from its account floor's image.
function cleared(): number {
	const floor = new DatabaseSync(join(directory, "peer-1-external-floor.sqlite"), { readOnly: true });
	try {
		const { image } = floor.prepare("SELECT image FROM room_head").get() as { image: Uint8Array };
		const { control } = decodeCanonical(image) as { control: { completed: { throughEpoch: number } | null } | null };
		return control?.completed?.throughEpoch ?? -1;
	} finally {
		floor.close();
	}
}

it("a new Chat Writer reloads its page in the epoch of its first message and goes on", async () => {
	const { f, creator, member, rowsOf } = await newChatWriter(directory, 4, () =>
		vi.waitFor(() => expect(cleared()).toBe(3), { timeout: 20_000, interval: 50 })
	);
	await member.room.issue(chatMessage("first"));
	await f.stop(member);
	const reloaded = await f.open(1, { reopen: true });
	await reloaded.room.issue(chatMessage("second"));
	expect(await creator.receive(await rowsOf(1), 1)).toBe(true);
	const texts = creator.room.projection().messages.map((message) => message.text);
	expect(texts.filter((text) => !text.startsWith("creator-"))).toEqual(["first", "second"]);
}, 120_000);
