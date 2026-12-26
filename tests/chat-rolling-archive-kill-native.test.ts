/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import {
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	preserveArchive,
	readArchive,
	rollover,
	type Store,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import { ROLLING, sentIn } from "./fixtures/rolling-archive/room.js";

afterEach(closeCreatorRooms, 300_000);

it("a process killed at any step of a message, a deletion or a close at a full archive reopens and loses nothing", async () => {
	const directory = directoryFor("kill");
	const images = new Map<string, Readonly<{ at: string; directory: string }>>();
	let stage: string | undefined;
	const deletions: string[] = [];
	const capture = (at: string) => {
		if (stage === undefined) return;
		const digest = createHash("sha256");
		for (const name of readdirSync(directory).sort())
			if (name.endsWith(".sqlite") || name.endsWith("-wal"))
				digest.update(name).update(readFileSync(join(directory, name)));
		const key = digest.digest("hex");
		if (!images.has(key)) images.set(key, { at: `${stage}: ${at}`, directory: preserveArchive(directory) });
	};
	let archive: Store | undefined;
	const STEPS = ["reserveCapacity", "beginAppend", "writeArtifact", "prepareAppend", "commitPreparedAppend", "trim"];
	const room = await creatorRoom(
		directory,
		{
			event: (event) => capture(String(event.kind)),
			wrap: (store) => {
				archive = store;
				return Object.fromEntries(
					Object.entries(store).map(([name, call]) => [
						name,
						STEPS.includes(name)
							? async (...input: unknown[]) => {
									const kept = (await store.inspect()).kept.firstLeafIndex;
									capture(`before ${name}`);
									const result = await (call as (...args: unknown[]) => Promise<unknown>)(...input);
									capture(`after ${name}`);
									if (stage !== undefined && (await store.inspect()).kept.firstLeafIndex > kept)
										deletions.push(`${stage}: ${name}`);
									return result;
								}
							: call,
					])
				) as unknown as Store;
			},
		},
		ROLLING
	);
	let epoch = 0;
	// Until the archive is full and has begun to delete.
	while (((await archive?.inspect())?.kept.firstLeafIndex ?? 0) === 0) await rollover(room.role, epoch++);
	stage = "message";
	await room.role.issue(epoch, 0);
	await room.role.issue(epoch, 1);
	stage = "close";
	await room.role.seal(epoch);
	stage = "after";
	await room.role.adopt();
	await vi.waitFor(() => expect(deletions.some((at) => at.endsWith("trim"))).toBe(true), 30_000).catch(() => undefined);
	stage = undefined;
	await room.close();
	const points = [...images.values()];
	process.stdout.write(`ROLLING_KILL_POINTS ${JSON.stringify({ deletions, points: points.map(({ at }) => at) })}\n`);
	expect(deletions.length, "a deletion ran among the captured steps").toBeGreaterThan(0);
	expect(points.length).toBeGreaterThan(8);
	for (const point of points) {
		try {
			const reopened = await creatorRoom(point.directory, {}, ROLLING);
			let at = await reopened.role.authorityEpoch();
			if (at === epoch) {
				// The messages of the open epoch: whatever the kill left is sent again as it was.
				for (const ordinal of [0, 1]) await reopened.role.issue(epoch, ordinal).catch(() => undefined);
				await reopened.role.seal(epoch).catch(() => undefined);
				await reopened.role.adopt().catch(() => undefined);
				await vi.waitFor(() => expect(reopened.room.authority()?.epoch).toBe(epoch + 1), 60_000);
				at = epoch + 1;
			}
			for (let turn = 0; turn < 3; turn++) await rollover(reopened.role, at + turn);
			await reopened.close();
			const read = await readArchive(point.directory, reopened.scope(), ROLLING);
			expect(read.epochs.at(-1)).toBe(at + 2);
			expect(read.deleted).toBeGreaterThan(0);
			expect(new Set(read.messages)).toEqual(new Set(read.epochs.flatMap(sentIn)));
		} catch (cause) {
			throw new Error(`killed at ${point.at}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		}
	}
}, 1_800_000);
