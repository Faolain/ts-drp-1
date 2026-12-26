import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteAheDurableStore } from "../src/index.js";
import { acquireNodeRoomOwnerWriteLockSync, prepareNodeRoomDatabase } from "../src/internal/room-database.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";
import { createNodeDurableLiveJournalStore } from "../src/live-journal.js";
import { createNodeRoomHeadAuthority } from "../src/room-head.js";
import { openNodeSealEvidenceStore } from "../src/seal-evidence.js";
import { createNodeSnapshotQuarantineStore } from "../src/snapshot-transfer.js";

// Two processes may open the same store for the first time at once. The one that comes second waits for the
// first (or finds its work done); it never refuses a good file.

interface Store {
	readonly name: string;
	readonly suffix: string;
	open(filename: string): unknown;
}

const stores: readonly Store[] = [
	{
		name: "issuance",
		suffix: ".drp-issuance-v1.sqlite",
		open: (primaryFilename) => createNodeDurableIssuanceStore({ primaryFilename }).close(),
	},
	{
		name: "journal",
		suffix: ".drp-live-journal-v1.sqlite",
		open: (primaryFilename) => createNodeDurableLiveJournalStore({ primaryFilename }).close(),
	},
	{
		name: "snapshots",
		suffix: ".drp-snapshot-quarantine-v1.sqlite",
		open: (primaryFilename) => createNodeSnapshotQuarantineStore({ primaryFilename }).close(),
	},
	{
		name: "AHE",
		suffix: "",
		open: (filename) => createSqliteAheDurableStore({ filename }).close(),
	},
	{
		name: "signing",
		suffix: "",
		open: async (filename) => (await openNodeSealEvidenceStore({ filename, initialization: "create" })).close(),
	},
	{
		name: "room head",
		suffix: "",
		open: (filename) => createNodeRoomHeadAuthority({ filename, initialization: { kind: "create" } }).close(),
	},
	{
		name: "room database",
		suffix: "",
		open: (filename) => prepareNodeRoomDatabase({ filename, initialization: "create" }),
	},
];

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "first-open-race-"));
});
afterEach(() => {
	rmSync(directory, { force: true, recursive: true });
});

/**
 * Lets another process take a lock on the file. It lets go by itself 300 ms later, also while this thread is blocked.
 * @param filename - The SQLite file.
 * @param begin - The statement that takes the lock.
 * @returns The holder's exit code, once it has ended. The lock is held when this returns.
 */
function holdElsewhere(filename: string, begin: string): Promise<number | null> {
	const marker = `${filename}.held`;
	const holder = spawn(
		process.execPath,
		[
			"--no-warnings",
			"-e",
			`const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
			db.exec(process.argv[2]);
			require("node:fs").writeFileSync(process.argv[3], "");
			setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 300);`,
			filename,
			begin,
			marker,
		],
		{ stdio: ["ignore", "ignore", "inherit"] }
	);
	const exited = new Promise<number | null>((resolve) => holder.once("exit", resolve));
	const deadline = Date.now() + 10_000;
	while (!existsSync(marker)) {
		if (Date.now() > deadline) throw new Error("the other process did not take the lock");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
	}
	return exited;
}

/**
 * Runs work in which something else happens just before one of its statements.
 * @param statement - Matches the statement; the first match counts.
 * @param other - What happens before it.
 * @param work - The opener that is interrupted.
 * @returns What `other` returned.
 */
async function interruptedAt<Result>(statement: RegExp, other: () => Result, work: () => unknown): Promise<Result> {
	const { exec, prepare } = DatabaseSync.prototype;
	let happened: Readonly<{ result: Result }> | undefined;
	let inside = false;
	const before = (sql: string): void => {
		if (inside || happened !== undefined || !statement.test(sql)) return;
		inside = true;
		happened = { result: other() };
	};
	DatabaseSync.prototype.exec = function (sql: string): void {
		before(sql);
		exec.call(this, sql);
	};
	DatabaseSync.prototype.prepare = function (sql: string): StatementSync {
		before(sql);
		return prepare.call(this, sql);
	};
	try {
		await work();
	} finally {
		Object.assign(DatabaseSync.prototype, { exec, prepare });
	}
	if (happened === undefined) throw new Error("the statement never ran");
	return happened.result;
}

describe.each(stores)("the first open of the $name store", ({ open, suffix }) => {
	it("waits while another process writes the new file", async () => {
		const filename = join(directory, "store");
		const holder = holdElsewhere(`${filename}${suffix}`, "BEGIN EXCLUSIVE");
		await open(filename);
		expect(await holder).toBe(0);
	});

	it("waits to switch to WAL while another process has begun to write", async () => {
		const filename = join(directory, "store");
		const holder = await interruptedAt(
			/journal_mode ?= ?WAL/u,
			() => ({ exited: holdElsewhere(`${filename}${suffix}`, "BEGIN IMMEDIATE") }),
			() => open(filename)
		);
		expect(await holder.exited).toBe(0);
	});

	it("accepts the schema another opener completed first", async () => {
		const filename = join(directory, "store");
		const first = await interruptedAt(
			/^BEGIN IMMEDIATE$/u,
			() => ({ closed: open(filename) }),
			() => open(filename)
		);
		await first.closed;
	});
});

it("an owner lock file that another process creates first is used as it is", async () => {
	const room = join(directory, "room");
	const lock = (): void => acquireNodeRoomOwnerWriteLockSync(room, "journal")();
	await interruptedAt(/BEGIN EXCLUSIVE; CREATE TABLE/u, lock, lock);
	lock();
});
