/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import {
	archivedMessages,
	CAPACITY,
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	LIMITS,
	openNodeArchive,
	preserveArchive,
	readArchive,
	rollover,
	type Scope,
	type Store,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import {
	closeLongRooms,
	type EpochRecord,
	type HostKind,
	runLongRoom,
} from "./fixtures/canvas-chat-lull/node-long-room.js";
import { createBrowserArchiveStorage } from "../packages/storage-browser/src/archive.js";

// Every shipped Chat creator opens a live archive (examples/chat/src/archive-history.ts). Until this test, a
// creator with an archive never ran its background clean-up: `maintainRecoveryPool()` answered
// `deferred:unsupported`, so each rollover from epoch 4 retired old epochs while members waited.
//
// Clean-up deletes the rows of closed epochs, and an archive is the only other copy, so it may run only
// while the archive durably holds every closed epoch. These cases check the clean-up, that condition, and a
// process death at every observable point of a clean-up and of the close that follows it.

afterEach(async () => {
	await closeCreatorRooms();
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const openIndexedDb = async (directory: string, scope: Scope) => {
	const databaseName = `archive-${directory}`;
	const exists = (await indexedDB.databases()).some((row) => row.name === databaseName);
	return createBrowserArchiveStorage({
		databaseName,
		initialization: exists ? "reopen" : "create",
		objectId: scope.objectId,
		pinnedGenesisAnchorDigest: scope.pinnedGenesisAnchorDigest,
		capacity: CAPACITY,
	});
};

const summaryOf = (epochs: readonly EpochRecord[]) =>
	JSON.stringify(
		epochs.map((record) => ({
			epoch: record.epoch,
			lull: record.lulls.creator,
			sealRetirement: record.windows.seal.retirementSelections,
			lullRetirement: record.windows.lull.retirementSelections,
			sealMs: Math.round(record.latency.seal),
		}))
	);

const EPOCHS = 7;
// "node" SQLite; "browser" and "room" are the browser's six-database and room-database hosts (the latter decides
// from the retention ledger first), on fake-indexeddb with the browser archive. A move from each side arrives during
// each clean-up, and both roles close and reopen from disk after epoch 4.
it.each<HostKind>(["node", "browser", "room"])(
	"a Chat creator with its archive cleans up in the background and archives every message (%s host)",
	async (host) => {
		let opened: Readonly<{ directory: string; scope: Scope }> | undefined;
		const run = await runLongRoom(
			{
				app: "chat",
				host,
				recipient: "writer",
				bound: "shipped",
				epochs: EPOCHS,
				moves: 2,
				lullMoves: 1,
				reopenAfter: 4,
			},
			{
				creatorArchive: (directory) => async (scope) => {
					opened = { directory, scope };
					const store = host === "node" ? openNodeArchive(directory, scope) : await openIndexedDb(directory, scope);
					return { store, limits: LIMITS, schemaVersion: 2 as const };
				},
			}
		);
		const summary = summaryOf(run.epochs);
		for (const record of run.epochs.filter(({ epoch }) => epoch >= 3))
			expect(record.lulls.creator, summary).not.toMatch(/^deferred/u);
		const maintained = run.epochs.filter((record) => record.lulls.creator === "maintained");
		expect(maintained.length, summary).toBeGreaterThanOrEqual(2);
		for (const record of run.epochs) {
			const prior = run.epochs.find(({ epoch }) => epoch === record.epoch - 1);
			// A reopened process has no early-turnover token, so only that one close may resume inline.
			if (prior?.lulls.creator === "maintained" && prior.reopened === undefined)
				expect(record.windows.seal.retirementSelections, summary).toBe(0);
		}
		for (const record of run.epochs)
			if (record.lullIngress !== undefined) expect(record.lullIngress.allAdmitted).toBe(true);
		if (opened === undefined) throw new TypeError("the creator never opened its archive");
		const store =
			host === "node"
				? openNodeArchive(opened.directory, opened.scope)
				: await openIndexedDb(opened.directory, opened.scope);
		try {
			const archived = await archivedMessages(store, opened.scope.objectId);
			// Each closed epoch holds both sides' 2 moves, plus the 2 that arrived during the previous clean-up.
			expect(archived.messages).toHaveLength(EPOCHS * 4 + (EPOCHS - 1) * 2);
			expect(new Set(archived.messages).size).toBe(archived.messages.length);
			expect(archived.epochs).toEqual(Array.from({ length: EPOCHS }, (_, epoch) => epoch));
		} finally {
			await store.close();
		}
	},
	1_800_000
);

const sent = (through: number) =>
	Array.from({ length: through + 1 }, (_, epoch) => [`m-0-${epoch}-0`, `m-0-${epoch}-1`])
		.flat()
		.sort();
/** The first epoch whose clean-up retires something. */
const FIRST_CLEANUP = 4;

it("clean-up waits, deleting nothing and halting nothing, while the archive is behind, busy with an append, or silent", async () => {
	const directory = directoryFor("behind");
	let answer: "real" | "pending" | "behind" | "silent" = "real";
	const selections: unknown[] = [];
	const behind: unknown[] = [];
	const room = await creatorRoom(directory, {
		event: (event) => {
			if (event.kind === "closed-retirement-selection") selections.push(event);
			if (event.kind === "recovery-pool-lull-archive-behind") behind.push(event);
		},
		wrap: (store) => ({
			...store,
			inspect: async () => {
				const status = await store.inspect();
				if (answer === "silent") throw Object.assign(new Error("ARCHIVE_CAPACITY"), { code: "ARCHIVE_CAPACITY" });
				if (answer === "pending") return { ...status, pending: { intentDigest: "0".repeat(64), prepared: true } };
				if (answer === "behind")
					return {
						...status,
						position: { ...status.position, root: "0".repeat(64), lastOrdinal: status.position.lastOrdinal - 1 },
					};
				return status;
			},
		}),
	});
	for (let epoch = 0; epoch < FIRST_CLEANUP; epoch++) await rollover(room.role, epoch);
	for (const wrong of ["pending", "behind", "silent"] as const) {
		answer = wrong;
		selections.length = 0;
		expect((await room.role.lull()).kind, wrong).toBe("deferred:busy");
		expect(selections, wrong).toEqual([]);
	}
	expect(behind).toHaveLength(3);
	answer = "real";
	// Admission never halted, and the same clean-up runs once the archive answers.
	await room.role.issue(FIRST_CLEANUP, 0);
	expect((await room.role.lull()).kind).toBe("maintained");
	expect(selections.length).toBeGreaterThan(0);
	await room.close();
}, 600_000);

it("an archive that stops answering between clean-up steps stops the clean-up, never the room", async () => {
	const directory = directoryFor("between");
	let lulling = false,
		reads = 0;
	const room = await creatorRoom(directory, {
		wrap: (store) => ({
			...store,
			inspect: async () => {
				if (lulling && ++reads === 3) throw Object.assign(new Error("ARCHIVE_CAPACITY"), { code: "ARCHIVE_CAPACITY" });
				return store.inspect();
			},
		}),
	});
	for (let epoch = 0; epoch < FIRST_CLEANUP; epoch++) await rollover(room.role, epoch);
	lulling = true;
	expect((await room.role.lull()).kind).toBe("maintained");
	lulling = false;
	expect(reads, "the archive was read again for a later step").toBeGreaterThanOrEqual(3);
	await rollover(room.role, FIRST_CLEANUP);
	await room.role.lull();
	await rollover(room.role, FIRST_CLEANUP + 1);
	await room.close();
	expect((await readArchive(directory, room.scope())).messages).toEqual(sent(FIRST_CLEANUP + 1));
}, 600_000);

it("clean-up runs beside an open history reader, and an archiving close that starts during it waits for it", async () => {
	const directory = directoryFor("race");
	let archive: Store | undefined;
	const order: string[] = [];
	const room = await creatorRoom(directory, {
		event: (event) => {
			if (event.kind === "recovery-pool-lull-step") order.push("clean-up");
		},
		wrap: (store) => {
			archive = store;
			return {
				...store,
				beginAppend: (...input: Parameters<Store["beginAppend"]>) => {
					order.push("append");
					return store.beginAppend(...input);
				},
			};
		},
	});
	for (let epoch = 0; epoch < FIRST_CLEANUP; epoch++) await rollover(room.role, epoch);
	if (archive === undefined) throw new TypeError("the creator never opened its archive");
	const reader = await archive.acquireRead((await archive.inspect()).position);
	expect((await room.role.lull()).kind).toBe("maintained");
	// The reader's own view is still current: clean-up never touches the archive.
	await reader.check();
	expect(await reader.readIndexPage({ afterLeafIndex: null, limit: 1 })).toHaveLength(1);
	await reader.release();
	await rollover(room.role, FIRST_CLEANUP);
	order.length = 0;
	await room.role.issue(FIRST_CLEANUP + 1, 0);
	await room.role.issue(FIRST_CLEANUP + 1, 1);
	const [lull] = await Promise.all([room.role.lull(), room.role.seal(FIRST_CLEANUP + 1)]);
	expect(lull.kind).toBe("maintained");
	expect(order).toContain("clean-up");
	expect(order.lastIndexOf("clean-up")).toBeLessThan(order.indexOf("append"));
	await room.role.adopt();
	await room.close();
	expect((await readArchive(directory, room.scope())).messages).toEqual(sent(FIRST_CLEANUP + 1));
}, 600_000);

it("a process killed at any observable point of a clean-up or of the archiving close after it reopens and loses nothing", async () => {
	const directory = directoryFor("kill");
	const images = new Map<string, Readonly<{ at: string; directory: string }>>();
	const labels = new Set<string>();
	let stage: string | undefined;
	// Every observer event and archive call is synchronous with the native writes around it, so copying the files
	// here gives exactly what a kill at this point leaves. Identical images are kept once.
	const capture = (at: string) => {
		if (stage === undefined) return;
		labels.add(`${stage}: ${at}`);
		const digest = createHash("sha256");
		for (const name of readdirSync(directory).sort())
			if (name.endsWith(".sqlite") || name.endsWith("-wal"))
				digest.update(name).update(readFileSync(join(directory, name)));
		const key = digest.digest("hex");
		if (!images.has(key)) images.set(key, { at: `${stage}: ${at}`, directory: preserveArchive(directory) });
	};
	const room = await creatorRoom(directory, {
		event: (event) => capture(String(event.kind)),
		wrap: (store) =>
			Object.fromEntries(
				Object.entries(store).map(([name, call]) => [
					name,
					["reserveCapacity", "beginAppend", "writeArtifact", "prepareAppend", "commitPreparedAppend"].includes(name)
						? async (...input: unknown[]) => {
								capture(`before ${name}`);
								const result = await (call as (...args: unknown[]) => Promise<unknown>)(...input);
								capture(`after ${name}`);
								return result;
							}
						: call,
				])
			) as unknown as Store,
	});
	for (let epoch = 0; epoch < FIRST_CLEANUP; epoch++) await rollover(room.role, epoch);
	await room.role.issue(FIRST_CLEANUP, 0);
	await room.role.issue(FIRST_CLEANUP, 1);
	stage = "clean-up";
	capture("start");
	expect((await room.role.lull()).kind).toBe("maintained");
	capture("end");
	stage = "close";
	await room.role.seal(FIRST_CLEANUP);
	capture("sealed");
	stage = undefined;
	await room.role.adopt();
	const scope = room.scope();
	await room.close();
	const points = [...images.values()];
	process.stdout.write(`CHAT_ARCHIVE_KILL_POINTS ${JSON.stringify(points.map(({ at }) => at))}\n`);
	expect(points.filter(({ at }) => at.startsWith("clean-up")).length).toBeGreaterThan(3);
	expect(labels).toContain("close: before commitPreparedAppend");
	expect(labels).toContain("close: after commitPreparedAppend");
	for (const point of points) {
		try {
			const reopened = await creatorRoom(point.directory);
			let epoch = await reopened.role.authorityEpoch();
			const cleaning = point.at.startsWith("clean-up");
			// The clean-up's own epoch is still open: the reopened creator can go on sending in it.
			if (cleaning) await reopened.role.issue(FIRST_CLEANUP, 2);
			// Clean-up first where the room allows it: whatever state the kill left, it must not outrun the archive.
			expect((await reopened.role.lull()).kind).toMatch(/^(maintained|not-needed|deferred:busy)$/u);
			if (epoch === FIRST_CLEANUP) {
				await reopened.role.seal(FIRST_CLEANUP);
				await reopened.role.adopt();
				epoch = await reopened.role.authorityEpoch();
			}
			expect(epoch).toBe(FIRST_CLEANUP + 1);
			await rollover(reopened.role, FIRST_CLEANUP + 1);
			expect((await reopened.role.lull()).kind).toMatch(/^(maintained|not-needed)$/u);
			await rollover(reopened.role, FIRST_CLEANUP + 2);
			await reopened.close();
			expect((await readArchive(point.directory, scope)).messages).toEqual(
				[...sent(FIRST_CLEANUP + 2), ...(cleaning ? [`m-0-${FIRST_CLEANUP}-2`] : [])].sort()
			);
		} catch (cause) {
			throw new Error(`killed at ${point.at}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		}
	}
}, 1_800_000);
