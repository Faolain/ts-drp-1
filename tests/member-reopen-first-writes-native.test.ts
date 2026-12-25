import { decodeCanonical } from "@ts-drp/canonical";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { installDisk } from "./fixtures/full-disk/disk.js";
import { APPS, closeDevices, epochOf, expectWorking, openPair } from "./fixtures/full-disk/room.js";
import type { Wiring } from "./fixtures/full-disk/wiring.js";

// A Chat member follows the room as a reader and becomes a Writer with its first message. Reopened in that same
// epoch, its plane first has to finish clearing an old epoch away; until then it refuses every new row, also the
// author fence that the member now owes.

const wiring = vi.hoisted(
	(): Wiring => ({ hosts: new Map(), sessions: new Map(), rows: new Map(), equivocations: [] })
);
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const { wiredRoomLibrary } = await import("./fixtures/full-disk/wiring.js");
	return wiredRoomLibrary(await original<object>(), wiring);
});

// The newest epoch whose data this device has begun to clear away, from its account floor's image.
function clearing(directory: string): number {
	const floor = new DatabaseSync(join(directory, "floor.sqlite"), { readOnly: true });
	try {
		const { image } = floor.prepare("SELECT image FROM room_head").get() as { image: Uint8Array };
		const { control } = decodeCanonical(image) as {
			control: Record<"active" | "completed", { throughEpoch: number } | null> | null;
		};
		return (control?.active ?? control?.completed)?.throughEpoch ?? -1;
	} finally {
		floor.close();
	}
}

beforeAll(installDisk);
afterEach(async () => {
	await closeDevices();
	vi.restoreAllMocks();
}, 120_000);

it("Chat: a member reopens its page in the epoch of its first message and goes on", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	// Late enough that each new epoch clears an old one away.
	const app = APPS.chat(4);
	const pair = await openPair(wiring, app, "first-message");
	const { devices, rooms, changes } = pair;
	await changes.make(["member"]);
	const epoch = epochOf(wiring, devices.member);
	await vi.waitFor(() => expect(clearing(devices.member.directory)).toBe(epoch - 1), { timeout: 30_000, interval: 50 });
	await rooms.member.close();
	rooms.member = await app.join(devices.member, rooms.creator.invite, "member");
	expect(epochOf(wiring, devices.member), "still the epoch of its first message").toBe(epoch);
	await expectWorking(wiring, app, pair);
}, 240_000);
