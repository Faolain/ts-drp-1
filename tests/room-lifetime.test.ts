import "fake-indexeddb/auto";

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
	type LifetimeCensus,
	lifetimeCensus,
	openShippedRoom,
	playEpochs,
	type RoomWiring,
	SHIPPED_APPS,
	type ShippedApp,
} from "./fixtures/room-lifetime/shipped-apps.js";
import type * as RoomModule from "../examples/v3-room/src/index.js";

/**
 * A room must be able to go on for good. Chat's could not: every closed epoch left four rows in its creator's
 * archive, nothing took them away, and at 65,536 the room refused every message. No long-room test saw it,
 * because none opened that store. This one opens each shipped app as its page does, with every store beside the
 * room's own, and fails when a stored total keeps growing with the epochs.
 *
 * It sees growth of about half a row or 64 bytes per epoch and more, not anything slower. Growth must go on
 * through a second comparison: a total that only goes up and down can look like growth in one.
 *
 * Nightly: ROOM_LIFETIME=1 (one to five minutes per app). One app: ROOM_LIFETIME_APPS=grid. Chat needs Node 24.
 */
const wiring = vi.hoisted(() => {
	// tslib 1 (from a dependency of @libp2p/webrtc) puts its own private-field helpers on globalThis, where the
	// packages' ES6 dist would take them for its own. Browsers and plain Node do not share `this` that way.
	for (const helper of ["__classPrivateFieldGet", "__classPrivateFieldSet"])
		Object.defineProperty(globalThis, helper, {
			configurable: true,
			get: (): undefined => undefined,
			set: (): undefined => undefined,
		});
	return { hosts: new Map(), sessions: new Map() } as RoomWiring;
});

vi.mock("@ts-drp/example-v3-room", async (original) => {
	const actual = await original<typeof RoomModule>();
	const createV3RoomSession = async (input: Parameters<typeof actual.createV3RoomSession>[0]): Promise<unknown> => {
		const { storageBackend: _browser, ...rest } = input as typeof input & { readonly storageBackend?: unknown };
		const session = await actual.createV3RoomSession({
			...rest,
			storageHost: wiring.hosts.get(input.author),
		} as typeof input);
		wiring.sessions.set(input.author, session as never);
		return session;
	};
	return { ...actual, createV3RoomSession };
});

/** What may grow with the epochs, and what happens at its limit. Nothing here may be able to stop a room. */
const KNOWN_GROWTH: readonly Readonly<{ app: ShippedApp; table: RegExp; limit: string }>[] = [
	{
		app: "chat",
		table: /\/idb\/ts-drp-v3-chat--.*-archive\/archive_/u,
		limit:
			"STOPS THE ROOM: 65,536 artifacts at four per epoch, about 16,383 epochs. Take this entry out when the archive rolls.",
	},
	{
		app: "chat",
		table: /\/idb\/ts-drp-chat-archive-v1--.*\/messages$/u,
		limit: "the device's own copy of the conversation, kept on purpose; only the browser's disk quota ends it",
	},
	{
		app: "richtext-editor",
		table: /\/idb\/ts-drp-v3-richtext-archive--.*\/archiveState$/u,
		limit: "one old version of the document per epoch; when it can hold no more, new versions are not kept",
	},
];

/** Example folders that open v3 rooms but are no shipped page. */
const NOT_SHIPPED: Readonly<Record<string, string>> = {
	"v3-chat": "a library-style chat without a page of its own; examples/chat is the shipped one",
	"v3-room": "the shared room code itself",
};

/** Chat's state holds its newest messages and is full only then. */
const WARM_UP_EPOCHS: Partial<Record<ShippedApp, number>> = { chat: 30 };
const DEFAULT_WARM_UP_EPOCHS = 12;
const APART_EPOCHS = 8;
const SAMPLES = 5;
const MIN_ROWS_PER_EPOCH = 0.5;
const MIN_BYTES_PER_EPOCH = 64;

/**
 * The tables whose every later sample is above every earlier one by more than the noise allowed.
 * @param early - Censuses of the first window, one per epoch.
 * @param late - Censuses of the second window, one per epoch.
 * @returns One line per growing table.
 */
export function growingTables(early: readonly LifetimeCensus[], late: readonly LifetimeCensus[]): string[] {
	const epochs = APART_EPOCHS + SAMPLES;
	return [...new Set(late.flatMap((census) => Object.keys(census)))].sort().flatMap((table) => {
		const least = (index: 0 | 1): number => Math.min(...late.map((census) => census[table]?.[index] ?? 0));
		const most = (index: 0 | 1): number => Math.max(...early.map((census) => census[table]?.[index] ?? 0));
		const rows = (least(0) - most(0)) / epochs;
		const bytes = (least(1) - most(1)) / epochs;
		return rows >= MIN_ROWS_PER_EPOCH || bytes >= MIN_BYTES_PER_EPOCH
			? [`${table}: at least ${rows.toFixed(1)} rows and ${Math.round(bytes)} bytes more per epoch`]
			: [];
	});
}

const tableOf = (line: string): string => line.slice(0, line.lastIndexOf(": "));

const sourceFiles = (directory: string): string[] =>
	readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
		.map((file) => join(directory, file));

describe("room lifetime", () => {
	it("covers every example app that opens rooms", () => {
		const examples = resolve(import.meta.dirname, "../examples");
		const opening = readdirSync(examples, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && readdirSync(join(examples, entry.name)).includes("src"))
			.map((entry) => entry.name)
			.filter((name) =>
				sourceFiles(join(examples, name, "src")).some((file) =>
					readFileSync(file, "utf8").includes("createV3RoomSession")
				)
			);
		expect(opening.sort()).toEqual([...SHIPPED_APPS, ...Object.keys(NOT_SHIPPED)].sort());
	});

	it("tells steady growth from a total that goes up and down", () => {
		const census = (rows: number, bytes: number): LifetimeCensus => ({ table: [rows, bytes] });
		const window = (from: number, of: (epoch: number) => LifetimeCensus): LifetimeCensus[] =>
			Array.from({ length: SAMPLES }, (_, index) => of(from + index));
		const both = (of: (epoch: number) => LifetimeCensus): string[] =>
			growingTables(window(12, of), window(12 + SAMPLES + APART_EPOCHS, of));
		expect(both((epoch) => census(epoch, 0))).toHaveLength(1);
		expect(both((epoch) => census(1, epoch * 200))).toHaveLength(1);
		expect(both((epoch) => census(8 + (epoch % 4), 5_000 + 900 * (epoch % 3)))).toEqual([]);
	});

	const selected =
		process.env.ROOM_LIFETIME_APPS?.split(",") ?? (process.env.ROOM_LIFETIME === "1" ? SHIPPED_APPS : []);
	it.each(SHIPPED_APPS.filter((app) => selected.includes(app)))(
		"%s keeps nothing more per epoch",
		async (app) => {
			const root = mkdtempSync(join(tmpdir(), `room-lifetime-${app}-`));
			const room = await openShippedRoom(app, root, wiring);
			try {
				let next = await playEpochs(room, WARM_UP_EPOCHS[app] ?? DEFAULT_WARM_UP_EPOCHS, 0);
				const sample = async (): Promise<LifetimeCensus[]> => {
					const censuses: LifetimeCensus[] = [];
					for (let index = 0; index < SAMPLES; index++) {
						next = await playEpochs(room, 1, next);
						censuses.push(await lifetimeCensus(room));
					}
					return censuses;
				};
				const known = KNOWN_GROWTH.filter((entry) => entry.app === app);
				const unknownGrowth = async (early: readonly LifetimeCensus[]): Promise<[string[], LifetimeCensus[]]> => {
					next = await playEpochs(room, APART_EPOCHS, next);
					const late = await sample();
					return [
						growingTables(early, late).filter((line) => !known.some(({ table }) => table.test(tableOf(line)))),
						late,
					];
				};
				const [suspects, late] = await unknownGrowth(await sample());
				if (suspects.length === 0) return;
				const [again] = await unknownGrowth(late);
				expect(again.filter((line) => suspects.some((suspect) => tableOf(suspect) === tableOf(line)))).toEqual([]);
			} finally {
				await room.close();
				rmSync(root, { recursive: true, force: true });
			}
		},
		900_000
	);
});
