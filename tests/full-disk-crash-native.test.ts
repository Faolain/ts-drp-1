import { afterEach, beforeAll, expect, it, vi } from "vitest";

import { damageDisk, fillDisk, freeDisk, installDisk, refuseWrites } from "./fixtures/full-disk/disk.js";
import {
	APPS,
	closeDevices,
	connect,
	expectWorking,
	openPair,
	sleep,
	useUntilUnsaved,
} from "./fixtures/full-disk/room.js";
import type { Wiring } from "./fixtures/full-disk/wiring.js";

// A full disk at each store of a room, a crash or a reopen at any point of it, and a damaged store.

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
	vi.unstubAllGlobals();
}, 120_000);

const STORES = {
	"signed changes": /\.drp-issuance-v1\.sqlite$/u,
	"accepted changes": /\.drp-live-journal-v1\.sqlite$/u,
	"checkpoints": /\.drp-snapshot-quarantine-v1\.sqlite$/u,
	"room state": /\/[0-9a-f]{64}\.sqlite$/u,
	"room head": /\/floor\.sqlite$/u,
} as const;

it.each(
	(Object.keys(STORES) as (keyof typeof STORES)[]).flatMap((store) =>
		(["creator", "member"] as const).map((victim) => ({ store, victim }))
	)
)(
	"goes on by itself when only the $victim's store of $store was full",
	async ({ store, victim }) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS["rich text"]();
		// The epochs in which the member fenced its own rows (the library's test seam).
		const fenced = new Set<number>();
		vi.stubGlobal("__settlementFenceLineageRead", (fence: { epoch: number; creator: boolean }) => {
			if (!fence.creator) fenced.add(fence.epoch);
		});
		const pair = await openPair(wiring, app, `${store}-${victim}`);
		await pair.changes.make();
		await pair.changes.expectExact();
		const { directory } = pair.devices[victim];
		refuseWrites(directory, STORES[store]);
		await useUntilUnsaved(pair, victim);
		for (let second = 0; second < 3; second += 1) {
			void pair.changes.make();
			await sleep(1_000);
		}
		freeDisk(directory);
		await expectWorking(wiring, app, pair);
		// Without its epoch's fence a row is lost once the member is two epochs behind.
		const written = [...wiring.rows.keys()].map((row) => row.split("/"));
		for (const [author, epoch] of written)
			if (author === pair.devices.member.author)
				expect(fenced, "the member fenced each epoch it wrote in").toContain(Number(epoch));
	},
	300_000
);

const STEPS = {
	// Decided and noted, but not yet done in the store of accepted changes.
	"clearing old epochs away": /^\s*INSERT INTO (?:journal_)?retirement_controls\(object_id,record,plan_record\)/iu,
	"preparing the next epoch": /^\s*INSERT INTO \S*promotion/iu,
} as const;

it.each([
	{ name: "grid", victim: "creator", step: "clearing old epochs away" },
	{ name: "grid", victim: "member", step: "clearing old epochs away" },
	{ name: "chat", victim: "creator", step: "clearing old epochs away" },
	{ name: "chat", victim: "member", step: "clearing old epochs away" },
	{ name: "grid", victim: "creator", step: "preparing the next epoch" },
] as const)(
	"$name: goes on by itself when the $victim's disk was full at $step, while both write",
	async ({ name, victim, step }) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS[name]();
		const pair = await openPair(wiring, app, `${name}-${victim}-${step}`);
		const { directory } = pair.devices[victim];
		await pair.changes.make();
		refuseWrites(directory, /./u, STEPS[step]);
		await useUntilUnsaved(pair, victim);
		// The recovery meets the full disk as well, and the other device's changes.
		for (let made = 0; made < 12; made += 1) {
			void pair.changes.make();
			await sleep(250);
		}
		freeDisk(directory);
		// What the failed step left behind shows once later epochs clear it away.
		for (let epoch = 0; epoch < 4; epoch += 1) await expectWorking(wiring, app, pair);
	},
	300_000
);

it.each(
	(["grid", "rich text"] as const).flatMap((name) =>
		(["creator", "member"] as const).flatMap((victim) =>
			(["still full", 0, 250, 550, 1_200] as const).map((at) => ({ name, victim, at }))
		)
	)
)(
	"$name: the $victim's process dies ($at ms after there is room again) and its room opens again",
	async ({ name, victim, at }) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS[name]();
		const pair = await openPair(wiring, app, `crash-${name}-${victim}-${at}`);
		const { devices, rooms, changes } = pair;
		await changes.make();
		await changes.expectExact();
		const { invite } = rooms.creator;
		const { directory } = devices[victim];
		const saved = new Set(changes.accepted);
		fillDisk(directory);
		await useUntilUnsaved(pair, victim);
		await sleep(1_000);
		if (at !== "still full") {
			freeDisk(directory);
			void changes.make();
			await sleep(at);
		}
		const crashed = devices[victim].crash();
		changes.abandon(victim, saved);
		devices[victim] = await crashed;
		await connect(devices[victim], devices[victim === "creator" ? "member" : "creator"]);
		rooms[victim] = await app.join(devices[victim], invite, victim);
		await expectWorking(wiring, app, pair);
	},
	300_000
);

it.each(["creator", "member"] as const)(
	"the %s closes its page while the disk is full and opens the room again",
	async (victim) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const app = APPS["rich text"]();
		const pair = await openPair(wiring, app, `reopen-${victim}`);
		const { devices, rooms, changes } = pair;
		await changes.make();
		await changes.expectExact();
		const { invite } = rooms.creator;
		const { directory } = devices[victim];
		const saved = new Set(changes.accepted);
		fillDisk(directory);
		await useUntilUnsaved(pair, victim);
		await rooms[victim].close();
		changes.abandon(victim, saved);
		freeDisk(directory);
		rooms[victim] = await app.join(devices[victim], invite, victim);
		await expectWorking(wiring, app, pair);
	},
	300_000
);

it("a damaged store stops the room for good: it does not say that it goes on, and it does not go on", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	const app = APPS["rich text"]();
	const pair = await openPair(wiring, app, "damaged");
	const { devices, rooms, changes } = pair;
	await changes.make();
	await changes.expectExact();
	damageDisk(devices.creator.directory);
	await vi.waitFor(
		async () => {
			await changes.make(["creator"]);
			expect(changes.refused.size).toBeGreaterThan(0);
		},
		{ timeout: 60_000, interval: 250 }
	);
	expect(rooms.creator.notice()).toBeUndefined();
	freeDisk(devices.creator.directory);
	await sleep(4_000);
	const refused = changes.refused.size;
	const before = rooms.creator.shown().length;
	await changes.make(["creator"]);
	expect(changes.refused.size).toBe(refused + 1);
	expect(rooms.creator.shown()).toHaveLength(before);
	expect(rooms.creator.notice()).toBeUndefined();
}, 120_000);
