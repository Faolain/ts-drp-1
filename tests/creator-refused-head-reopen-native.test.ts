import { decodeGenerationRecordV1, type GenerationRecord } from "@ts-drp/storage";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { closeFixtures, heads, rooms } from "./fixtures/track-m/room-retention-fixture.js";
import {
	type ReadinessHoldPeer,
	type ReadinessHoldRoom,
	readinessHoldRoom,
} from "./fixtures/track-x/readiness-hold-room.js";

// The store refuses a write of the creator's epoch change (a full disk) and recovers. Every accepted move is saved,
// so the room must go on, and must open again: a retry takes up the epoch an earlier attempt prepared, and leaves no
// second one behind.

const run = StatementSync.prototype.run;
let refuse: { readonly write: RegExp; skip: number; left: number } | undefined;
let beforeWrite: ((sql: string) => void) | undefined;
StatementSync.prototype.run = function (
	this: StatementSync,
	...input: Parameters<StatementSync["run"]>
): ReturnType<StatementSync["run"]> {
	beforeWrite?.(this.sourceSQL);
	if (refuse !== undefined && refuse.write.test(this.sourceSQL)) {
		if (refuse.skip > 0) refuse.skip--;
		else if (refuse.left > 0) {
			refuse.left--;
			throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
		}
	}
	return run.apply(this, input);
};

const scratch: string[] = [];
afterEach(async () => {
	refuse = undefined;
	beforeWrite = undefined;
	await closeFixtures();
	for (const made of scratch.splice(0)) rmSync(made, { recursive: true, force: true });
});
afterAll(() => {
	StatementSync.prototype.run = run;
});

/** Lets go of the files, whether or not the room opened. */
async function closeRooms(): Promise<void> {
	await Promise.allSettled([...rooms, ...heads].map((owner) => owner.close()));
	rooms.clear();
	heads.clear();
}

const openRoom = (): Promise<ReadinessHoldRoom> =>
	readinessHoldRoom({
		writers: 0,
		storageLayout: "room-database",
		parameters: { authorSequenceBlocks: 1 } as never,
		scheduledLull: false,
	});

const blocks = (peer: ReadinessHoldPeer): readonly string[] =>
	peer.room
		.projection()
		.blocks.map(({ id }) => id)
		.sort();

const place = async (peer: ReadinessHoldPeer, ...ids: readonly string[]): Promise<void> => {
	for (const id of ids)
		await peer.room.issue({ action: "placeBlock", id, kind: "stone", x: Number(id.slice(1)), y: 1 });
};

const roll = async (peer: ReadinessHoldPeer): Promise<void> => {
	await peer.room.sealEpoch();
	await peer.room.adoptCreatorSuccessor();
};

/**
 * The room's generations as the disk holds them, and edits of them.
 * @param room - The room.
 * @param use - What to do with the database and its decoded rows.
 * @returns What it returned.
 */
function onDisk<Result>(
	room: Pick<ReadinessHoldRoom, "directory">,
	use: (db: DatabaseSync, rows: readonly GenerationRecord[]) => Result
): Result {
	for (const file of readdirSync(room.directory).filter((name) => /^[0-9a-f]{64}\.sqlite$/u.test(name))) {
		const db = new DatabaseSync(join(room.directory, file));
		try {
			if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ahe_generations'").get() === undefined) continue;
			const rows = db
				.prepare("SELECT record FROM ahe_generations")
				.all()
				.map(({ record }) => {
					const decoded = decodeGenerationRecordV1(new Uint8Array(record as Uint8Array));
					if (!decoded.ok) throw new TypeError(decoded.reason);
					return decoded.value;
				});
			if (rows.length > 0) return use(db, rows);
		} finally {
			db.close();
		}
	}
	throw new TypeError("the room has no generations on disk");
}

const states = (room: Pick<ReadinessHoldRoom, "directory">): readonly string[] =>
	onDisk(room, (_, rows) => rows.map(({ state }) => state).sort());

const STEPS = {
	"a generation": /^INSERT INTO ahe_generations/u,
	"its references": /^INSERT INTO ahe_promotions/u,
	"its head": /^INSERT INTO ahe_objects\(object_id, head_record\) VALUES \(\?, \?\)/u,
	"the room's head": /^INSERT INTO room_head\(/u,
} as const;

describe("a room whose epoch change the disk refused", () => {
	it.each(
		(Object.keys(STEPS) as (keyof typeof STEPS)[]).flatMap((step) =>
			[0, 1].flatMap((skip) => [1, 3].map((times) => ({ step, skip, times })))
		)
	)(
		"opens again and goes on: $step, write $skip, $times times",
		async ({ step, skip, times }) => {
			const room = await openRoom();
			const first = await room.open(0);
			await place(first, "b0", "b1", "b2");
			const saved = ["b0", "b1", "b2"];
			refuse = { write: STEPS[step], skip, left: times };
			for (let attempt = 0; attempt < times; attempt++) {
				await expect(roll(first)).rejects.toThrow();
				// The close it began is decided: a retry finishes that one, so the room takes no move into it.
				await expect(place(first, `b${10 + attempt}`)).rejects.toThrow();
			}
			expect(refuse.left).toBeLessThan(times);
			refuse = undefined;
			await first.room.close().catch(() => undefined);
			await first.floor.close();
			heads.delete(first.floor);
			expect(states(room).filter((state) => state === "Complete").length).toBeLessThan(2);
			const again = await room.open(0, { reopen: true });
			expect(blocks(again)).toEqual(saved);
			await roll(again);
			await place(again, "b90");
			await roll(again);
			expect(blocks(again)).toEqual([...saved, "b90"].sort());
			await room.stop(again);
			expect(states(room).filter((state) => state !== "Superseded")).toEqual(["Adopted"]);
		},
		60_000
	);
});

describe("a room whose epoch change the disk refused, still open", () => {
	it.each(["its head", "the room's head"] as const)(
		"goes on once the disk recovers: %s",
		async (step) => {
			const room = await openRoom();
			const first = await room.open(0);
			await place(first, "b0");
			refuse = { write: STEPS[step], skip: 0, left: 1 };
			await expect(roll(first)).rejects.toThrow();
			expect(refuse.left).toBe(0);
			// No move enters a change it decided, so a retry prepares the same content.
			await expect(place(first, "b9")).rejects.toThrow();
			for (const id of ["b1", "b2", "b3"]) {
				await roll(first);
				await place(first, id);
			}
			await room.stop(first);
			const again = await room.open(0, { reopen: true });
			expect(blocks(again)).toEqual(["b0", "b1", "b2", "b3"]);
		},
		60_000
	);
});

/** The writes of an epoch change that reach the generations or the room's head. */
const CHANGES = /^\s*(?:INSERT|UPDATE|DELETE)[^(]*\b(?:ahe_\w+|room_head)\b/iu;

/**
 * The rooms' databases as a process that dies now leaves them. Writes of one open transaction leave the same bytes.
 * @param directory - The directory copied.
 * @returns The digest of its databases and their logs.
 */
function image(directory: string): string {
	const hash = createHash("sha256");
	for (const file of readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !entry.name.endsWith("-shm"))
		.map((entry) => join(entry.parentPath, entry.name))
		.sort())
		hash.update(file.slice(directory.length)).update(readFileSync(file));
	return hash.digest("hex");
}

// The next process is refused as well (1), or not (0). From the fifth epoch change on (4 before), a retirement pins
// the prepared epoch's id instead.
it.each([0, 4].flatMap((rolls) => [0, 1].map((refusals) => ({ refusals, rolls }))))(
	"a creator that dies before any write of an epoch change opens again and leaves nothing over: $rolls epochs before, $refusals refusals after",
	async ({ refusals, rolls }) => {
		const room = await openRoom();
		const first = await room.open(0);
		await place(first, "b0", "b1");
		for (let rolled = 0; rolled < rolls; rolled++) {
			await roll(first);
			await place(first, `b${20 + rolled}`);
		}
		const saved = blocks(first);
		const points = new Map<string, { readonly disk: string; readonly sql: string }>();
		beforeWrite = (sql): void => {
			if (!CHANGES.test(sql)) return;
			const disk = mkdtempSync(join(tmpdir(), "refused-head-point-"));
			scratch.push(disk);
			cpSync(room.directory, disk, { recursive: true });
			const written = image(disk);
			if (!points.has(written)) points.set(written, { disk, sql });
		};
		refuse = { write: STEPS["the room's head"], skip: 0, left: 1 };
		await roll(first).catch(() => undefined);
		refuse = undefined;
		await roll(first);
		beforeWrite = undefined;
		await room.stop(first);
		const seen = new Set<string>();
		for (const { disk, sql } of points.values()) {
			rmSync(room.directory, { recursive: true });
			cpSync(disk, room.directory, { recursive: true });
			const before = states(room);
			expect(before.filter((state) => state === "Complete").length, sql).toBeLessThan(2);
			seen.add(before.join());
			refuse = { write: STEPS["the room's head"], skip: 0, left: refusals };
			// It takes a move before it changes the epoch again, wherever it may: then the change has other content.
			let taken: string[] = saved;
			await room
				.open(0, { reopen: true })
				.then(async (peer) => {
					await place(peer, "b6").then(
						() => (taken = [...saved, "b6"].sort()),
						() => undefined
					);
					await roll(peer);
				})
				.catch(() => undefined);
			refuse = undefined;
			await closeRooms();
			expect(states(room).filter((state) => state === "Complete").length, sql).toBeLessThan(2);
			const again = await room.open(0, { reopen: true });
			expect(blocks(again), sql).toEqual(taken);
			await roll(again);
			await place(again, "b7");
			await roll(again);
			await room.stop(again);
			expect(
				states(room).filter((state) => state !== "Superseded"),
				sql
			).toEqual(["Adopted"]);
		}
		// Before anything, and with the next epoch prepared and not yet taken.
		expect(seen.size).toBeGreaterThan(1);
		expect([...seen].some((state) => state.includes("Complete"))).toBe(true);
	},
	300_000
);

it("a prepared epoch that lost a reference stops the room before its head moves", async () => {
	const room = await openRoom();
	const first = await room.open(0);
	await place(first, "b0");
	refuse = { write: STEPS["the room's head"], skip: 0, left: 1 };
	await expect(roll(first)).rejects.toThrow();
	refuse = undefined;
	onDisk(room, (db, rows) => {
		const prepared = rows.find(({ state }) => state === "Complete");
		run.call(
			db.prepare("DELETE FROM ahe_promotions WHERE generation_id = ? AND digest = ?"),
			String(prepared?.generationId),
			String(prepared?.closure[0]?.digest)
		);
	});
	const moved: string[] = [];
	beforeWrite = (sql): void => void (STEPS["the room's head"].test(sql) && moved.push(sql));
	await expect(roll(first)).rejects.toThrow();
	expect(moved).toEqual([]);
}, 60_000);
