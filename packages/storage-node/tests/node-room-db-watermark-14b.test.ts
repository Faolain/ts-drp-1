import {
	AHE_BOUNDED_READ_LIMITS,
	digestBlob,
	type ExpectedHead,
	type GenerationId,
	parseGenerationId,
	parseStorageObjectId,
} from "@ts-drp/storage";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createNodeV3RoomStorageHost } from "../src/v3-room-host.js";

const directories: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix = "ts-drp-node-room-db-14b-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	directories.push(dir);
	return dir;
}

function sqliteFiles(dir: string): string[] {
	return readdirSync(dir)
		.filter((name) => name.endsWith(".sqlite"))
		.sort();
}

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason?: unknown }>): T {
	if (!result.ok) throw new Error(`unexpected storage failure: ${String(result.reason)}`);
	return result.value;
}

describe("Node single-DB room database & Slice 14b contract", () => {
	it("creates ONE SQLite room database file (not 5 separate store files) with WAL synchronous=FULL and roomRetention enabled", async () => {
		const directory = makeDir();
		const host = createNodeV3RoomStorageHost({
			directory,
			initialization: () => "create",
			storageLayout: "room-database",
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout: "room-database" });

		expect((host as Record<string, unknown>).roomRetention).toBe(true);
		expect(typeof (host as Record<string, unknown>).openRoomRetirement).toBe("function");

		const ahe = await host.openAhe("room-alpha--ahe");
		closers.push(() => ahe.close());
		const journal = await host.openJournal("room-alpha");
		closers.push(() => journal.close());
		const issuance = await host.openIssuance("room-alpha");
		closers.push(() => issuance.close());
		const snapshots = await host.openSnapshots("room-alpha");
		closers.push(() => snapshots.close());
		const vote = await host.openSealVote("room-alpha");
		closers.push(() => vote.close());
		const evidence = await host.openSealEvidence("room-alpha");
		closers.push(() => evidence.close());

		const files = sqliteFiles(directory);
		expect(files).toHaveLength(1);
		const firstFile = files[0];
		if (firstFile === undefined) throw new Error("expected room sqlite file");

		const db = new DatabaseSync(join(directory, firstFile), { readOnly: true });
		try {
			expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
			const layoutRows = db.prepare("SELECT key FROM room_layout ORDER BY key").all() as Array<{ key: string }>;
			expect(layoutRows.map((row) => row.key)).toEqual(["layout", "ready"]);
		} finally {
			db.close();
		}

		// Concurrent per-owner native read reservations across sibling owners must not deadlock,
		// and writing to one owner while a sibling holds a read reservation must succeed.
		const objectId = must(parseStorageObjectId(`room-db:${"a".repeat(32)}`));
		const aheHold = await ahe.acquireNativeReadReservation({ objectId });
		closers.push(() => aheHold.release());
		const journalHold = await journal.acquireNativeReadReservation({ objectId });
		closers.push(() => journalHold.release());
		const issuanceHold = await issuance.acquireNativeReadReservation({ objectId });
		closers.push(() => issuanceHold.release());

		await aheHold.check();
		await journalHold.check();
		await issuanceHold.check();
		// Same-owner duplicate reservation still refuses NATIVE_READ_RESERVATION_BUSY.
		await expect(ahe.acquireNativeReadReservation({ objectId })).rejects.toThrow("NATIVE_READ_RESERVATION_BUSY");

		// Release only AHE reservation while Journal & Issuance remain held; AHE write must commit cleanly.
		await aheHold.release();
		const payload = new TextEncoder().encode("single-db-concurrent-owner-write");
		const digest = must(digestBlob(payload));
		const genId: GenerationId = must(parseGenerationId("1".repeat(64)));
		const noneHead: ExpectedHead = { kind: "none", objectId };
		must(
			await ahe.beginGeneration({
				objectId,
				generationId: genId,
				baseExpectedHead: noneHead,
				closure: [{ digest, byteLength: payload.byteLength }],
			})
		);
		must(await ahe.putCachedBlob({ objectId, generationId: genId, digest, bytes: payload }));
		must(await ahe.promoteReference({ objectId, generationId: genId, digest }));
		must(await ahe.completeGeneration({ objectId, generationId: genId }));
		must(await ahe.swapHead({ objectId, generationId: genId, expectedHead: noneHead }));
		await journalHold.check();
		await issuanceHold.check();
		await journalHold.release();
		await issuanceHold.release();

		const roleRead = must(await ahe.acquireBoundedRecoveryRoleRead({ objectId, limits: AHE_BOUNDED_READ_LIMITS }));
		await roleRead.release();
	});

	it("G25: fails closed with V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE when opening a legacy 6-file room in single-DB mode", async () => {
		const directory = makeDir();
		const legacyHost = createNodeV3RoomStorageHost({
			directory,
			initialization: () => "create",
		});
		const legacyAhe = await legacyHost.openAhe("legacy-room--ahe");
		await legacyAhe.close();
		const beforeFiles = sqliteFiles(directory);
		expect(beforeFiles).toHaveLength(1);

		const roomHost = createNodeV3RoomStorageHost({
			directory,
			initialization: () => "reopen",
			storageLayout: "room-database",
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout: "room-database" });

		await expect(roomHost.openAhe("legacy-room--ahe")).rejects.toThrow("V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE");
		await expect(roomHost.openJournal("legacy-room")).rejects.toThrow("V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE");
		// Zero new files created on refusal.
		expect(sqliteFiles(directory)).toEqual(beforeFiles);
	});

	it("G5/G8: fails closed on cold reopen when durable room_layout or watermark control bytes are tampered", async () => {
		const directory = makeDir();
		const host = createNodeV3RoomStorageHost({
			directory,
			initialization: () => "create",
			storageLayout: "room-database",
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout: "room-database" });
		const ahe = await host.openAhe("tamper-room--ahe");
		await ahe.close();

		const files = sqliteFiles(directory);
		expect(files).toHaveLength(1);
		const firstFile = files[0];
		if (firstFile === undefined) throw new Error("expected room sqlite file");
		const roomFile = join(directory, firstFile);
		const raw = new DatabaseSync(roomFile);
		try {
			raw.exec("UPDATE room_layout SET value = X'deadbeef' WHERE key = 'ready'");
		} finally {
			raw.close();
		}

		const reopenHost = createNodeV3RoomStorageHost({
			directory,
			initialization: () => "reopen",
			storageLayout: "room-database",
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout: "room-database" });
		await expect(reopenHost.openAhe("tamper-room--ahe")).rejects.toThrow();
		await expect(reopenHost.openJournal("tamper-room")).rejects.toThrow();
	});

	it("rejects foreign room owners in openRoomRetirement session", async () => {
		const dirA = makeDir("ts-drp-room-a-");
		const dirB = makeDir("ts-drp-room-b-");
		const hostA = createNodeV3RoomStorageHost({
			directory: dirA,
			initialization: () => "create",
			storageLayout: "room-database",
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout: "room-database" });
		const hostB = createNodeV3RoomStorageHost({
			directory: dirB,
			initialization: () => "create",
			storageLayout: "room-database",
		} as Parameters<typeof createNodeV3RoomStorageHost>[0] & { storageLayout: "room-database" });

		const aheA = await hostA.openAhe("room-a--ahe");
		const aheB = await hostB.openAhe("room-b--ahe");
		closers.push(() => aheA.close());
		closers.push(() => aheB.close());

		const openRetirement = (hostA as Record<string, unknown>).openRoomRetirement as (
			name: string
		) => Promise<{ acquireAhe(store: unknown, objectId: unknown): Promise<unknown>; abort(): Promise<void> }>;
		const session = await openRetirement("room-a");
		try {
			const objectId = must(parseStorageObjectId(`room-db:${"b".repeat(32)}`));
			await expect(session.acquireAhe(aheB, objectId)).rejects.toThrow("RETENTION_FOREIGN_OWNER");
		} finally {
			await session.abort();
		}
	});
});
