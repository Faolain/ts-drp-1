import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fillDisk, freeDisk, installDisk, refuseWrites } from "./fixtures/full-disk/disk.js";
import {
	APPS,
	closeDevices,
	epochOf,
	expectWorking,
	openPair,
	sleep,
	useUntilUnsaved,
} from "./fixtures/full-disk/room.js";
import type { Wiring } from "./fixtures/full-disk/wiring.js";

// Every example app: a device whose disk is full says so and takes no change it cannot save; once there is room
// again both devices go on by themselves, with every accepted change exactly once.

const wiring = vi.hoisted(
	(): Wiring => ({ hosts: new Map(), sessions: new Map(), rows: new Map(), equivocations: [] })
);
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const { wiredRoomLibrary } = await import("./fixtures/full-disk/wiring.js");
	return wiredRoomLibrary(await original<object>(), wiring);
});

beforeAll(installDisk);
afterEach(async () => {
	await closeDevices();
	vi.restoreAllMocks();
}, 120_000);

describe.each(Object.keys(APPS) as (keyof typeof APPS)[])("%s", (name) => {
	it.each([
		{ victim: "creator", fullMs: 0 },
		{ victim: "member", fullMs: 0 },
		{ victim: "creator", fullMs: 15_000 },
		{ victim: "member", fullMs: 15_000 },
	] as const)(
		"goes on by itself after a full disk: $victim, for $fullMs ms more",
		async ({ victim, fullMs }) => {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const app = APPS[name]();
			const pair = await openPair(wiring, app, `${name}-${victim}-${fullMs}`);
			const { devices, rooms, changes } = pair;
			await changes.make();
			await changes.expectExact();
			expect(rooms[victim].notice()).toBeUndefined();

			fillDisk(devices[victim].directory);
			await useUntilUnsaved(pair, victim);
			if (victim === "creator")
				await vi.waitFor(() => expect(rooms.member.notice()).toMatch(/^The room's (?:host|creator) /u), 20_000);
			else expect(rooms.creator.notice()).toBeUndefined();
			for (const end = Date.now() + fullMs; Date.now() < end; ) {
				void changes.make();
				await sleep(1_000);
			}
			expect(rooms[victim].notice()).toBeDefined();
			expect(rooms[victim].shown().length, "the room stays readable").toBeGreaterThan(0);

			freeDisk(devices[victim].directory);
			await expectWorking(wiring, app, pair);
			for (const error of changes.refused.values()) expect(error).toMatchObject({ name: "V3RoomStorageFull" });
		},
		300_000
	);

	it("goes on by itself when the creator's disk fills up while nobody writes", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS[name]();
		const pair = await openPair(wiring, app, `${name}-quiet`);
		const { devices, changes } = pair;
		// Late enough that a quiet room has old epochs to clear away.
		await vi.waitFor(
			async () => {
				await changes.make();
				expect(epochOf(wiring, devices.creator)).toBeGreaterThanOrEqual(4);
			},
			{ timeout: 120_000, interval: 20 }
		);

		// Every write fails, as in a browser: the room that clearing old epochs leaves inside a file does not help.
		refuseWrites(devices.creator.directory, /./u);
		await sleep(8_000);
		await useUntilUnsaved(pair, "creator");
		freeDisk(devices.creator.directory);
		await expectWorking(wiring, app, pair);
	}, 240_000);
});

it.each([
	...[0, 1, 2, 3, 4, 5, 6, 7].map((passing) => ({
		what: `saves only ${passing} rows of a close's votes`,
		from: 0,
		writes: /^\s*INSERT INTO signing_rows/iu,
		passing,
	})),
	{
		what: "can neither finish its recovery nor the snapshot of a close",
		from: 1,
		writes: /^\s*INSERT INTO (?:issuance_outbox|snapshot_chunks_v2)/iu,
		passing: 0,
	},
])(
	"Grid: goes on by itself after the creator $what",
	async ({ from, writes, passing }) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS.grid();
		const pair = await openPair(wiring, app, `grid-close-${from}-${passing}`);
		const { devices, changes } = pair;
		await vi.waitFor(
			async () => {
				await changes.make();
				expect(epochOf(wiring, devices.creator)).toBeGreaterThanOrEqual(from);
			},
			{ timeout: 60_000, interval: 20 }
		);
		refuseWrites(devices.creator.directory, /./u, writes, passing);
		await useUntilUnsaved(pair, "creator");
		// The recovery and the close are both tried again meanwhile.
		await sleep(8_000);
		freeDisk(devices.creator.directory);
		await expectWorking(wiring, app, pair);
	},
	240_000
);

it.each([false, true])(
	"Chat: a member writes on while only the host cannot save and a checkpoint is due (its page reopened: %s)",
	async (reopened) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS.chat();
		const pair = await openPair(wiring, app, `chat-writes-on-${reopened}`);
		const { devices, rooms, changes } = pair;
		await changes.make();
		await changes.expectExact();
		fillDisk(devices.creator.directory);
		await vi.waitFor(
			() => {
				void changes.make(["creator"]);
				expect(rooms.creator.notice()).toMatch(/^This device /u);
				expect(rooms.member.notice()).toMatch(/^The room's creator has no storage left/u);
			},
			{ timeout: 60_000, interval: 250 }
		);
		const epoch = epochOf(wiring, devices.creator);
		const members = (ids: Iterable<string>): string[] => [...ids].filter((id) => app.by(id) === "member").sort();
		const accepted = members(changes.accepted).length;
		const write = async (count: number): Promise<void> => {
			for (let made = 0; made < count; made++) await changes.make(["member"]);
		};
		await write(4);
		if (reopened) {
			await rooms.member.close();
			rooms.member = await app.join(devices.member, rooms.creator.invite, "member");
			await vi.waitFor(() => expect(rooms.member.notice()).toMatch(/^The room's creator has no storage left/u), 30_000);
		}
		await write(4);
		// Longer than a quiet room waits for its next checkpoint.
		await sleep(17_000);
		await write(1);
		expect(members(changes.refused.keys())).toEqual([]);
		expect(members(changes.accepted), "the member's messages were taken").toHaveLength(accepted + 9);
		expect(members(rooms.member.shown()), "and it sees each once").toEqual(members(changes.accepted));
		expect(rooms.member.notice()).toMatch(/^The room's creator has no storage left/u);
		expect(epochOf(wiring, devices.creator), "no checkpoint was closed").toBe(epoch);

		freeDisk(devices.creator.directory);
		await expectWorking(wiring, app, pair);
	},
	300_000
);
