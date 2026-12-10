import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";

import {
	acquireNodeDisposableSessionAccount,
	createNodeRoomHeadAuthority,
	resolveNodeDisposableSessionAccount,
} from "../src/room-head.js";

// Delta program C1 (e0bd8deaf; formal/native-read-reservation-session-reuse.qnt, fenceWrite): the room head keeps its
// cleanly released reservation connection idle and reuses it. An account lease's unfenced recovery reservation is
// taken through that same owner, and it must still exclude the independent fence writer: every acquisition, reused or
// fresh, takes a fresh BEGIN IMMEDIATE, including after a fence write committed while the connection sat idle.
const CHECK = "SELECT name FROM sqlite_schema LIMIT 1";

test("an account lease's unfenced recovery reservation excludes the fence writer through a reused idle connection", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-room-head-reservation-reuse-"));
	const accountFile = join(directory, "account.sqlite"),
		sessions = join(directory, "sessions");
	await mkdir(sessions);
	const profile = { slots: 1, storeScopes: 4, handles: 8 };
	const authority = createNodeRoomHeadAuthority({
		filename: accountFile,
		initialization: { kind: "create" },
		disposableSessionProfile: profile,
	});
	const lease = acquireNodeDisposableSessionAccount(authority, { kind: "create", directory: sessions, profile });
	const account = resolveNodeDisposableSessionAccount(lease);
	// The independent fence writer: a separate connection that never waits for the writer lock.
	const fence = new DatabaseSync(accountFile);
	fence.exec("PRAGMA busy_timeout=0");
	const fenceExcluded = (): boolean => {
		try {
			fence.exec("BEGIN IMMEDIATE");
		} catch (error) {
			if (error instanceof Error && /locked|busy/iu.test(error.message)) return true;
			throw error;
		}
		fence.exec("ROLLBACK");
		return false;
	};
	// A committed fence write while no reservation is held (the header's user_version moves and moves back).
	const fenceWrite = (): void => {
		fence.exec("PRAGMA user_version=1");
		fence.exec("PRAGMA user_version=0");
	};
	// Reservation connections opened: the distinct connections that prepare the reservation's check statement. (A
	// spied prepare is not native, so the statement cache prepares on every check; count connections, not prepares.)
	const prepare = DatabaseSync.prototype.prepare;
	const connections = new WeakSet<DatabaseSync>();
	let opens = 0;
	const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
		this: DatabaseSync,
		sql: string
	) {
		if (sql === CHECK && !connections.has(this)) {
			connections.add(this);
			opens++;
		}
		return prepare.call(this, sql);
	});
	try {
		const first = await account.acquireUnfencedRecoveryReservation();
		expect(opens, "the first acquisition opens its connection").toBe(1);
		expect(fenceExcluded(), "fence writer while the first reservation is held").toBe(true);
		await first.release();
		expect(fenceExcluded(), "fence writer after release").toBe(false);
		fenceWrite();

		const second = await account.acquireUnfencedRecoveryReservation();
		expect(opens, "the second acquisition reuses the idle connection").toBe(1);
		expect(fenceExcluded(), "fence writer while the reused reservation is held").toBe(true);
		await second.check();
		await second.release();
		expect(fenceExcluded(), "fence writer after the second release").toBe(false);
	} finally {
		spy.mockRestore();
		fence.close();
		account.release();
		await authority.close();
		await rm(directory, { recursive: true, force: true });
	}
});
