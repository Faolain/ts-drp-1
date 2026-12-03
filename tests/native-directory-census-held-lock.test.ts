// Track 50: the continued-play and endurance censuses read every `.sqlite` file of a room
// directory, including the snapshot dependency coordination files. A dependency file's exclusive
// mode is an open `BEGIN EXCLUSIVE` in DELETE journal mode, and a background retirement may hold it
// across host turns now that the lull is sliced, so a census in such a turn finds it locked (B1 of
// the phase-mark ABAB, 2026-11-22: "database is locked" in sqliteFileCensus).
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { acquireSnapshotDependencyLock } from "../packages/storage-node/src/internal/snapshot-dependency-lock.js";
import { sqliteDirectoryFileCensus, sqliteFileCensus } from "./fixtures/track-m-apps/app-long-room.js";

it("a census records a held snapshot dependency lock and still fails on any other locked file", () => {
	const directory = mkdtempSync(join(tmpdir(), "census-held-lock-"));
	const lockFile = join(directory, "owner.sqlite.dependency-0.sqlite");
	acquireSnapshotDependencyLock(lockFile, "exclusive", true).release();
	const unheld = sqliteDirectoryFileCensus(lockFile);
	expect(unheld).toEqual(sqliteFileCensus(lockFile));
	expect(unheld["snapshot_dependency_lock"]?.[0]).toBe(1);

	const held = acquireSnapshotDependencyLock(lockFile, "exclusive");
	try {
		expect(() => sqliteFileCensus(lockFile)).toThrow(/database is locked/);
		expect(sqliteDirectoryFileCensus(lockFile)).toEqual({ "#held-exclusive": [1, 0] });
	} finally {
		held.release();
	}
	expect(sqliteDirectoryFileCensus(lockFile)).toEqual(unheld);

	// A room store is never read through a held lock: any other busy file is a real failure.
	const roomFile = join(directory, "owner.sqlite");
	const room = new DatabaseSync(roomFile);
	room.exec(
		"PRAGMA journal_mode=DELETE; CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES(1); BEGIN EXCLUSIVE"
	);
	try {
		expect(() => sqliteDirectoryFileCensus(roomFile)).toThrow(/database is locked/);
	} finally {
		room.exec("ROLLBACK");
		room.close();
	}
});
