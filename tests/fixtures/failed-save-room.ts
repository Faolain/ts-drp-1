import { decodeCanonical } from "@ts-drp/canonical";
import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { setOpfsSqliteTestEngineForTests } from "@ts-drp/storage-browser/maintenance";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";

import { createMockOpfsSahpoolEngine } from "./opfs-sahpool-engine.js";
import { closeFixtures, required } from "./track-m/room-retention-fixture.js";
import { type HookPeer, readinessHoldRoom } from "./track-x/readiness-hold-room.js";
import { controlSaveTimer, eventually } from "./track-x/save-timers.js";
import { createOpfsBrowserV3RoomDatabaseStorageHost } from "../../examples/v3-room/src/index.js";
import type { V3RoomMovesUnsaved } from "../../packages/node/src/v3-room.js";

// A move that issue() accepted stays owed until it is saved. A failed save must leave it owed: a later save stores
// exactly its signed bytes once, or close() rejects. Model: packages/node/formal/failed-save-keeps-moves.qnt.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

export const block = (ordinal: number): Readonly<Record<string, unknown>> =>
	Object.freeze({ action: "placeBlock", id: `blk-${ordinal}`, kind: "stone", x: ordinal, y: 0 });

type Fixture = Awaited<ReturnType<typeof readinessHoldRoom>>;
/** Separate stores, the one room database, or the one OPFS database of a browser room worker. */
type Layout = "legacy-six-store" | "room-database" | "opfs";
type Profile = "creator-trusted-v1" | "creator-trusted-settlement-v1";
type Store = "issuance" | "journal" | "room";
type Role = "creator" | "member";
type Sign = NonNullable<NonNullable<Parameters<Fixture["open"]>[1]>["sign"]>;

interface OpenedRoom {
	readonly failures: V3RoomMovesUnsaved[];
	readonly fixture: Fixture;
	/** Holds the separate journal's next appends until the returned release. */
	holdJournal(): Readonly<{ release(): void; waiting(): number }>;
	/** Holds what this peer sends until the returned release. */
	holdSends(): Readonly<{ release(): void; waiting(): number }>;
	readonly index: number;
	/** The storage host of an OPFS room, for its reopen too. */
	readonly options: Pick<NonNullable<Parameters<Fixture["open"]>[1]>, "host">;
	readonly peer: HookPeer;
	/** Refuses commits, from now on, in the issuance or journal store, or in the one room database. */
	refuse(code: string, store: Store): Readonly<{ refused(): number; restore(): void }>;
	saved(): Promise<{ block: unknown; digest: string; sequence: number }[]>;
	/** The profile that replaces moves across epochs, and closes the gap of an abandoned block. */
	readonly settles: boolean;
	readonly timer: ReturnType<typeof controlSaveTimer>;
}

/**
 * A gate that is open until it is held.
 * @returns The wait of each passer, and the hold.
 */
function gate(): Readonly<{ hold: OpenedRoom["holdSends"]; pass(): Promise<void> }> {
	let held: Promise<void> | undefined;
	let waiting = 0;
	return {
		hold: (): ReturnType<OpenedRoom["holdSends"]> => {
			let open: () => void = () => undefined;
			held = new Promise((resolve) => (open = resolve));
			const release = (): void => {
				held = undefined;
				open();
			};
			onTestFinished(release);
			return { release, waiting: () => waiting };
		},
		pass: async (): Promise<void> => {
			if (held === undefined) return;
			waiting += 1;
			await held;
		},
	};
}

/**
 * Refuses the commits of one database file until the test ends or restores them.
 * @param code - The error code of the refusal.
 * @param name - A part of the file's name.
 * @returns The number of refused commits, and the restore.
 */
function refuseCommits(code: string, name: string): ReturnType<OpenedRoom["refuse"]> {
	const original = DatabaseSync.prototype.exec;
	let refused = 0;
	DatabaseSync.prototype.exec = function (sql: string): void {
		if (/^\s*COMMIT\b/iu.test(sql)) {
			const file = String((this.prepare("PRAGMA database_list").all()[0] as { file?: unknown }).file);
			if (file.includes(name)) {
				refused += 1;
				throw Object.assign(new Error(`refused: ${code}`), { code });
			}
		}
		return original.call(this, sql);
	};
	const restore = (): void => {
		DatabaseSync.prototype.exec = original;
	};
	onTestFinished(restore);
	return { refused: () => refused, restore };
}

/**
 * Opens a room whose background save runs only when the test says so.
 * @param role - The peer under test.
 * @param storageLayout - Its storage.
 * @param profileId - The room's genesis profile.
 * @param sign - Its signer.
 * @returns The room, its reports and its faults.
 */
export async function openRoom(
	role: Role,
	storageLayout: Layout,
	profileId: Profile,
	sign?: Sign
): Promise<OpenedRoom> {
	const fixture = await readinessHoldRoom({
		writers: 1,
		storageLayout: storageLayout === "opfs" ? "room-database" : storageLayout,
		...(profileId === "creator-trusted-v1" ? { profileId } : {}),
		parameters: { authorSequenceBlocks: 1 } as never,
	});
	const timer = controlSaveTimer("scheduleWriteBehindFlush");
	const index = role === "creator" ? 0 : 1;
	const failures: V3RoomMovesUnsaved[] = [];
	// The separate journal commits in a worker thread, so its fault is one step earlier: nothing is appended.
	const journal = { refuse: false, refused: 0 };
	const journalGate = gate();
	const sendGate = gate();
	const faulty = <T, R>(append: (input: T) => Promise<R>): ((input: T) => Promise<R>) => {
		return async (input) => {
			await journalGate.pass();
			if (!journal.refuse) return append(input);
			journal.refused += 1;
			return { ok: false, kind: "substrate-failure" } as R;
		};
	};
	const opfs = createOpfsBrowserV3RoomDatabaseStorageHost({ roomRetention: true });
	const options: OpenedRoom["options"] = storageLayout === "opfs" ? { host: () => opfs } : {};
	if (storageLayout === "opfs") {
		const directory = mkdtempSync(join(tmpdir(), "failed-save-opfs-"));
		setOpfsSqliteTestEngineForTests(createMockOpfsSahpoolEngine(directory).engine);
		onTestFinished(() => {
			setOpfsSqliteTestEngineForTests(undefined);
			rmSync(directory, { force: true, recursive: true });
		});
	}
	const peer = await fixture.open(index, {
		...options,
		...(storageLayout !== "legacy-six-store"
			? {}
			: {
					host: (host: V3RoomStorageHost): V3RoomStorageHost => ({
						...host,
						openJournal: async (name): ReturnType<V3RoomStorageHost["openJournal"]> => {
							const store = await host.openJournal(name);
							const { appendAcceptedLocalBatch: batch } = store;
							return {
								...store,
								appendAccepted: faulty(store.appendAccepted),
								...(batch === undefined ? {} : { appendAcceptedLocalBatch: faulty(batch) }),
							};
						},
					}),
				}),
		onMovesUnsaved: (failure) => void failures.push(failure),
		onNetwork: (networkNode) => {
			const publish = networkNode.publishMessage.bind(networkNode);
			networkNode.publishMessage = async (...input): Promise<boolean> => {
				await sendGate.pass();
				return publish(...input);
			};
		},
		...(sign === undefined ? {} : { sign }),
	});
	const rows = async (): ReturnType<Fixture["publishedAfter"]> => {
		if (storageLayout !== "opfs") return fixture.publishedAfter(index, null);
		const store = await opfs.openIssuance(`peer-${index}`);
		try {
			const scope = { author: required(fixture.identities[index]).author, objectId: fixture.objectId };
			return await store.readOutboxPage({ scope, afterKey: null, limit: 128 });
		} finally {
			await store.close();
		}
	};
	const saved = async (): ReturnType<OpenedRoom["saved"]> =>
		(await rows()).map(({ commit }) => ({
			block: (decodeCanonical(commit.envelope.canonicalPreimageBytes) as { operation: { id?: unknown } }).operation.id,
			digest: Buffer.from(commit.envelope.digest).toString("hex"),
			sequence: commit.authorSequence,
		}));
	const refuse: OpenedRoom["refuse"] = (code, store) => {
		if (store !== "journal") return refuseCommits(code, store === "issuance" ? "drp-issuance-v1" : "");
		journal.refuse = true;
		return { refused: () => journal.refused, restore: () => void (journal.refuse = false) };
	};
	return {
		failures,
		fixture,
		holdJournal: journalGate.hold,
		holdSends: sendGate.hold,
		index,
		options,
		peer,
		refuse,
		saved,
		settles: profileId === "creator-trusted-settlement-v1",
		timer,
	};
}

/**
 * Checks what a closed room kept: every accepted block once and no number twice. It then opens again and shows them, and
 * a settlement room's creator takes another block (a member first waits for its creator).
 * @param opened - The closed room.
 * @param blocks - The accepted blocks, in order.
 */
export async function checkReopened(
	{ fixture, index, options, saved, settles }: OpenedRoom,
	blocks: readonly string[]
): Promise<void> {
	const rows = await saved();
	expect(rows.map((row) => row.block).filter((id) => typeof id === "string")).toEqual(blocks);
	expect(new Set(rows.map(({ sequence }) => sequence)).size).toBe(rows.length);
	const reopened = await fixture.open(index, { ...options, reopen: true });
	const shown = (): string[] => reopened.room.projection().blocks.map(({ id }) => id);
	await eventually("the reopened room shows the saved blocks", () => blocks.every((id) => shown().includes(id)));
	if (index === 0 && settles) {
		await reopened.room.issue(block(90));
		expect(shown()).toContain("blk-90");
	}
	await reopened.room.close();
}

/**
 * An important action first saves the earlier moves; when that save fails they stay owed.
 * @param cases - The storage layouts, their refusing store and its error.
 */
export function describeImportantAction(cases: readonly (readonly [Layout, Store, "EIO" | "ENOSPC"])[]): void {
	describe("an important action whose save fails keeps the earlier moves", () => {
		it.each(
			(["creator-trusted-v1", "creator-trusted-settlement-v1"] as const).flatMap((profile) =>
				(["creator", "member"] as const).flatMap((role) => cases.map((entry) => [profile, role, ...entry] as const))
			)
		)(
			"%s, %s, %s, %s store, %s",
			async (profile, role, layout, store, code) => {
				const opened = await openRoom(role, layout, profile);
				const { fixture, peer } = opened;
				await peer.room.issue(block(1));
				await peer.room.issue(block(2));
				const commits = opened.refuse(code, store);
				await expect(peer.room.issue(fixture.application.bootstrapOperation)).rejects.toThrow();
				expect(commits.refused()).toBeGreaterThan(0);
				commits.restore();
				// The store works again, so close() saves what is still owed.
				await peer.room.close();
				await checkReopened(opened, ["blk-1", "blk-2"]);
			},
			60_000
		);
	});
}

/**
 * A signature that fails while the device is full refuses its own move; the room goes on by itself.
 * @param layout - A layout that saves both stores in one transaction, and so retries a full device.
 */
export function describeFailedSignature(layout: "room-database" | "opfs"): void {
	describe("a failed signature while the device is full refuses only its own move", () => {
		it.each([
			["creator", "fails", "full"],
			["member", "fails", "full"],
			["creator", "answers", "full"],
			["member", "answers", "full"],
			["creator", "fails", "recovered"],
			["member", "fails", "recovered"],
			["creator", "answers", "recovered"],
			["member", "answers", "recovered"],
		] as const)(
			"%s, the signer %s once the device has %s",
			async (role, outcome, device) => {
				let hold = false;
				let release: (() => void) | undefined;
				const opened = await openRoom(role, layout, "creator-trusted-settlement-v1", async (digest, _, sign) => {
					if (hold) {
						hold = false;
						await new Promise<void>((resolve) => (release = resolve));
						if (outcome === "fails") throw new Error("the signer failed");
					}
					return sign(digest);
				});
				const { failures, peer, timer } = opened;
				await peer.room.issue(block(1));
				hold = true;
				const second = peer.room.issue(block(2)).then(
					() => "accepted",
					() => "refused"
				);
				await expect.poll(() => release).toBeDefined();
				const commits = opened.refuse("ENOSPC", "room");
				timer.expire();
				await expect.poll(() => peer.room.historyStorage?.().state).toBe("full");
				const recover = async (): Promise<void> => {
					commits.restore();
					timer.expire();
					await expect.poll(() => peer.room.historyStorage?.().state).toBe("ready");
				};
				if (device === "recovered") await recover();
				required(release)();
				// The OPFS block survives the full device, so there a signature that arrives is an ordinary accepted move.
				const kept = layout === "opfs" && outcome === "answers";
				expect(await second).toBe(kept ? "accepted" : "refused");
				if (device === "full") await recover();
				expect(failures).toEqual([]);
				// The room goes on by itself.
				await peer.room.issue(block(3));
				await peer.room.close();
				await checkReopened(opened, kept ? ["blk-1", "blk-2", "blk-3"] : ["blk-1", "blk-3"]);
			},
			60_000
		);
	});
}

/**
 * A move that is still being sent while the device is full, and recovers, is accepted afterwards. The number block may
 * have ended meanwhile; the gap record of its unused numbers must not cover the move.
 * @param layout - A layout that saves both stores in one transaction, and so retries a full device.
 */
export function describeSendAcrossFullDevice(layout: "room-database" | "opfs"): void {
	it.each(["creator", "member"] as const)(
		"saves a move that was being sent while the device was full and recovered (%s)",
		async (role) => {
			const opened = await openRoom(role, layout, "creator-trusted-settlement-v1");
			const { failures, peer, timer } = opened;
			await peer.room.issue(block(1));
			const sends = opened.holdSends();
			const second = peer.room.issue(block(2));
			await expect.poll(() => sends.waiting()).toBeGreaterThan(0);
			const commits = opened.refuse("ENOSPC", "room");
			timer.expire();
			await expect.poll(() => peer.room.historyStorage?.().state).toBe("full");
			commits.restore();
			timer.expire();
			await expect.poll(() => peer.room.historyStorage?.().state).toBe("ready");
			sends.release();
			await second;
			await peer.room.issue(block(3));
			await peer.room.close();
			expect(failures).toEqual([]);
			await checkReopened(opened, ["blk-1", "blk-2", "blk-3"]);
		},
		60_000
	);
}
