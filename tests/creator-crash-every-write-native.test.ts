import type { RoomHeadAuthority } from "@ts-drp/storage";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { APPS, closeDevices, type Device, epochOf, type OpenApp, sleep } from "./fixtures/full-disk/room.js";
import type { Wiring } from "./fixtures/full-disk/wiring.js";
import { DRPNode } from "../packages/node/src/index.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";
import {
	enableDurableHostTestControls,
	gateDurableWorkerRuns,
	takeDurableWorkerRun,
} from "../packages/storage-node/src/test-instrumentation.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// The creator's process dies between any two writes of its last changes of an epoch, the close and the adoption: the
// next process opens the room from exactly those files and goes on.

const wiring = vi.hoisted(
	(): Wiring => ({ hosts: new Map(), sessions: new Map(), rows: new Map(), equivocations: [] })
);
vi.mock("@ts-drp/example-v3-room", async (original) => {
	const { wiredRoomLibrary } = await import("./fixtures/full-disk/wiring.js");
	return wiredRoomLibrary(await original<object>(), wiring);
});

const native = {
	exec: DatabaseSync.prototype.exec,
	prepare: DatabaseSync.prototype.prepare,
	run: StatementSync.prototype.run,
};
let beforeWrite: ((sql: string) => void) | undefined;

/**
 * Tells of every statement any store is about to run, those of the journal's worker thread too.
 * @param listener - Called before each statement; undefined to stop.
 */
function watchWrites(listener: typeof beforeWrite): void {
	beforeWrite = listener;
	gateDurableWorkerRuns(listener === undefined ? undefined : ({ sql }): void => listener(sql));
	StatementSync.prototype.run = function (
		this: StatementSync,
		...input: Parameters<StatementSync["run"]>
	): ReturnType<StatementSync["run"]> {
		takeDurableWorkerRun();
		beforeWrite?.(this.sourceSQL);
		return native.run.apply(this, input);
	};
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql): void {
		beforeWrite?.(sql);
		native.exec.call(this, sql);
	};
}

beforeAll(enableDurableHostTestControls);

const scratch: string[] = [];
const directory = (): string => {
	const made = mkdtempSync(join(tmpdir(), "crash-every-write-"));
	scratch.push(made);
	return made;
};
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
	watchWrites(undefined);
	await closeDevices();
	for (const stop of stops.splice(0)) await stop();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
}, 120_000);
afterAll(() => {
	StatementSync.prototype.run = native.run;
	DatabaseSync.prototype.exec = native.exec;
	for (const made of scratch) rmSync(made, { recursive: true, force: true });
});

/**
 * Starts a process on a disk; a store whose file is there is reopened.
 * @param disk - Its directory.
 * @param name - Its identity.
 * @returns The device, and the end of its process.
 */
async function start(disk: string, name: string): Promise<Device & Readonly<{ stop(): Promise<void> }>> {
	const node = new DRPNode({
		keychain_config: { private_key_seed: `crash-every-write-${name}` },
		log_config: { level: "silent" },
		network_config: {
			bootstrap_peers: [],
			listen_addresses: ["/ip4/127.0.0.1/tcp/0/ws"],
			log_config: { level: "silent" },
		},
	});
	await node.start();
	const opened = new Set<string>();
	const initialization = (file: string): "create" | "reopen" => {
		const there = opened.has(file) || readdirSync(disk).some((present) => present.startsWith(file));
		opened.add(file);
		return there ? "reopen" : "create";
	};
	const author = node.keychain.localAuthorId;
	wiring.hosts.set(
		author,
		createNodeV3RoomStorageHost({
			directory: disk,
			initialization: ({ name: store, family }) =>
				initialization(
					createHash("sha256")
						.update(JSON.stringify([family, store]))
						.digest("hex")
				),
		})
	);
	const floors: { close(): unknown }[] = [];
	const stop = async (): Promise<void> => {
		for (const floor of floors.splice(0)) await Promise.resolve(floor.close()).catch(() => undefined);
		await node.stop().catch(() => undefined);
	};
	stops.push(stop);
	return {
		node,
		author,
		directory: disk,
		head: (): never => {
			const floor = createNodeRoomHeadAuthority({
				filename: join(disk, "floor.sqlite"),
				initialization: { kind: initialization("floor.sqlite") },
			});
			floors.push(floor);
			return floor as never;
		},
		crash: () => Promise.reject(new Error("this test copies the disk instead")),
		stop,
	};
}

const within = <T>(work: Promise<T>, milliseconds: number, what: string): Promise<T> =>
	Promise.race([
		work,
		sleep(milliseconds).then(() => {
			throw new Error(`${what} took too long`);
		}),
	]);
const reasons = (error: unknown): string =>
	error instanceof Error
		? `${error.message}${error.cause === undefined ? "" : ` <- ${reasons(error.cause)}`}`
		: String(error);

it("a creator that crashes after any write of its changes, the close or the adoption opens again and goes on", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
	const app = APPS.grid();
	const disk = directory();
	const device = await start(disk, "creator");
	const room = await app.create(device, await start(directory(), "member"));
	let name = 0;
	// Every change the app has answered, in this order.
	const answered: string[] = [];
	const change = async (open: OpenApp): Promise<string> => {
		const id = app.id("creator", name);
		const made = Promise.resolve(open.change?.(name++)).then(() => answered.push(id));
		await within(made, 120_000, "a change");
		return id;
	};
	const rollTo = async (open: OpenApp, by: Device, epoch: number): Promise<string[]> => {
		const made: string[] = [];
		for (const until = Date.now() + 300_000; epochOf(wiring, by) < epoch; await sleep(40)) {
			if (Date.now() > until) throw new Error(`the room stays in epoch ${epochOf(wiring, by)}`);
			made.push(await change(open));
		}
		return made;
	};
	await rollTo(room, device, 2);
	await sleep(1_500);
	for (let made = 0; made < app.perEpoch - 2; made += 1) await change(room);

	// Every state of the files from here until the room is in its next epoch, and the changes answered by then.
	const points: { readonly before: string; readonly disk: string; safe: readonly string[] }[] = [];
	const first = answered.length;
	let last = "";
	const digests = new Map<string, string>();
	const digestOf = (file: string): string => {
		const { mtimeNs, size } = statSync(file, { bigint: true });
		const version = `${file} ${size} ${mtimeNs}`;
		const digest = digests.get(version) ?? createHash("sha256").update(readFileSync(file)).digest("hex");
		digests.set(version, digest);
		return digest;
	};
	const keep = (sql: string): void => {
		const state = readdirSync(disk)
			.filter((file) => !file.endsWith("-shm"))
			.map((file) => `${file} ${digestOf(join(disk, file))}`)
			.join("\n");
		const point = points.at(-1);
		if (state === last && point !== undefined) {
			// Nothing was written since: these files owe the changes answered meanwhile too.
			point.safe = [...answered];
			return;
		}
		last = state;
		const copy = directory();
		cpSync(disk, copy, { recursive: true });
		points.push({ before: sql.replace(/\s+/gu, " ").slice(0, 80), disk: copy, safe: [...answered] });
	};
	watchWrites(keep);
	await rollTo(room, device, 3);
	await sleep(2_500);
	keep("the end");
	watchWrites(undefined);
	const { invite } = room;
	await room.close();
	await device.stop();
	expect(points.length).toBeGreaterThan(30);
	// The room was used while it was recorded: later moments owe more changes than the first one.
	expect(points[0].safe).toHaveLength(first);
	expect(points.at(-1)?.safe.length).toBeGreaterThan(first);
	process.stdout.write(`CRASH_MOMENTS ${points.length}, owing ${points.map(({ safe }) => safe.length).join(" ")}\n`);

	const failed: string[] = [];
	for (const [index, point] of points.entries()) {
		wiring.sessions.clear();
		wiring.rows.clear();
		const next = await start(point.disk, "creator");
		let open: OpenApp | undefined;
		try {
			open = await within(app.join(next, invite, "creator"), 60_000, "opening");
			const missing = (owes: readonly string[]): string[] => {
				const shown = open?.shown() ?? [];
				expect(new Set(shown).size, "nothing twice").toBe(shown.length);
				return owes.filter((id) => !shown.includes(id));
			};
			expect(missing(point.safe), "lost when it opened").toEqual([]);
			const made = await rollTo(open, next, 4);
			expect(missing([...point.safe, ...made]), "lost after it went on").toEqual([]);
			expect(wiring.equivocations).toEqual([]);
		} catch (error) {
			failed.push(`${index}, before ${point.before}: ${reasons(error)}`);
			wiring.equivocations.splice(0);
		}
		await within(Promise.resolve(open?.close()), 10_000, "closing").catch(() => undefined);
		await next.stop();
	}
	expect(failed, `of ${points.length} crashes`).toEqual([]);
}, 3_600_000);

// The native head moves: a close or an adoption is published.
const PUBLISHES = /DO UPDATE SET head_record = excluded\.head_record/iu;

it.each([
	["its first close", 0, 5],
	["a close after a clean-up", 4, 6],
] as const)(
	"%s is not published after a crash once the account's floor has moved",
	async (_what, from, reads) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
		const app = APPS.grid();
		const disk = directory();
		const device = await start(disk, "creator");
		const room = await app.create(device, await start(directory(), "member"));
		let made = 0;
		for (; epochOf(wiring, device) < from; made += 1) {
			await room.change?.(made);
			await sleep(40);
		}
		await sleep(1_500);
		// The files just before the close is published.
		const complete = directory();
		let kept = false;
		watchWrites((sql) => {
			if (kept || !PUBLISHES.test(sql)) return;
			kept = true;
			cpSync(disk, complete, { recursive: true });
		});
		for (const until = made + 3 * app.perEpoch; !kept && made < until; made += 1) {
			await room.change?.(made);
			await sleep(40);
		}
		watchWrites(undefined);
		const { invite } = room;
		await room.close();
		await device.stop();
		expect(kept).toBe(true);

		// Opens those files; another owner of the floor moves it right after its read number `moved`.
		const reopen = async (moved: number): Promise<{ error?: unknown; readsBeforePublication?: number }> => {
			const copy = directory();
			cpSync(complete, copy, { recursive: true });
			const next = await start(copy, "creator");
			let count = 0;
			let readsBeforePublication: number | undefined;
			const head = (): never => {
				const floor = next.head() as RoomHeadAuthority;
				const read: RoomHeadAuthority["read"] = async (input) => {
					const result = await floor.read(input);
					if (++count === moved && result.ok && result.state !== null) {
						const { stable } = result.state;
						const other = { ...stable, epoch: stable.epoch + 1, currentAnchorDigest: "f".repeat(64) };
						expect(await floor.begin({ scope: input.scope, expected: result.state, next: other })).toMatchObject({
							ok: true,
						});
					}
					return result;
				};
				return { ...floor, read } as never;
			};
			watchWrites((sql) => {
				if (PUBLISHES.test(sql)) readsBeforePublication ??= count;
			});
			let open: OpenApp | undefined;
			let error: unknown;
			try {
				open = await within(app.join({ ...next, head }, invite, "creator"), 60_000, "opening");
			} catch (cause) {
				error = cause;
			}
			watchWrites(undefined);
			await open?.close();
			await next.stop();
			return { error, readsBeforePublication };
		};
		const { error, readsBeforePublication = 0 } = await reopen(0);
		expect(error).toBeUndefined();
		for (let moved = 1; moved === 1 || moved < readsBeforePublication; moved += 1) {
			const refused = await reopen(moved);
			expect(refused.readsBeforePublication, `moved after read ${moved}: ${reasons(refused.error)}`).toBeUndefined();
			expect(reasons(refused.error), `moved after read ${moved}`).toMatch(/creator complete close (?:whole|differs)/u);
		}
		// The room's own first read, then the close's: at its start, twice as it is proven, and before each of its writes.
		expect(readsBeforePublication).toBeGreaterThanOrEqual(reads);
	},
	600_000
);

// The snapshots' record of the clean-up: the epoch store has begun it, the other stores have not.
const CLEAN_UP = /^\s*UPDATE snapshot_retirement_controls /iu;
// The creator's own votes for the close: what it closes is fixed from here on.
const VOTES = /^\s*INSERT INTO signing_rows\(/iu;

it.each([
	["rich text", "clears old epochs away", 4, CLEAN_UP],
	["rich text", "signs its votes", 2, VOTES],
] as const)(
	"%s: a creator that crashes while it %s takes changes as soon as it is open again",
	async (name, _what, from, write) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
		const app = APPS[name]();
		const disk = directory();
		const device = await start(disk, "creator");
		const room = await app.create(device, await start(directory(), "member"));
		const points: string[] = [];
		let made = 0;
		for (; epochOf(wiring, device) < from && made < 8 * app.perEpoch; made += 1) {
			await room.change?.(made);
			await sleep(40);
		}
		watchWrites((sql) => {
			if (points.length === 3 || !write.test(sql)) return;
			const copy = directory();
			cpSync(disk, copy, { recursive: true });
			points.push(copy);
		});
		for (; epochOf(wiring, device) < from + 2 && points.length < 3 && made < 12 * app.perEpoch; made += 1) {
			await room.change?.(made);
			await sleep(40);
		}
		watchWrites(undefined);
		const { invite } = room;
		await room.close();
		await device.stop();
		expect(points).toHaveLength(3);
		for (const point of points) {
			const next = await start(point, "creator");
			const open = await app.join(next, invite, "creator");
			await within(Promise.resolve(open.change?.(made)), 20_000, "the first change");
			expect(open.shown()).toContain(app.id("creator", made));
			await open.close();
			await next.stop();
		}
	},
	600_000
);
