import { encodeCanonical } from "@ts-drp/canonical";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { SqliteSigningDatabase } from "../packages/storage-node/src/internal/signing-database.js";
import { readSqliteSigningImage } from "../packages/storage-node/src/internal/signing-retirement.js";

// Delta program OQ1 (packages/storage-node/formal/signing-image-revision-memo.qnt). Every creator quote borrows
// the signing dependencies, and each borrow reads the whole signing image: before OQ1 every row was loaded,
// re-encoded, hashed and decoded again on every move (3-5 ms per move at mature epochs, growing with the
// signing rows). The bar: a read transaction answers the image its own connection loaded at the same exact
// revision, so an unchanged database loads no row; any change makes the next read load again, and the
// answer always equals the committed image.
//
// Counted: SqliteSigningDatabase.rows calls (one per signing table per whole-image load).

const directories: string[] = [];
const databases: SqliteSigningDatabase[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const database of databases.splice(0)) await database.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const OBJECT = "room";
const key = (signer: string) => Object.freeze([OBJECT, 1, signer]) as never;
const state = (signer: string, enteredRound: number) => ({
	objectId: OBJECT,
	epoch: 1,
	signerId: signer,
	revision: 0,
	enteredRound,
});

function open(): { database: SqliteSigningDatabase; file: string } {
	const directory = mkdtempSync(join(tmpdir(), "signing-image-memo-"));
	directories.push(directory);
	const file = join(directory, "signing.sqlite");
	const database = new SqliteSigningDatabase({ filename: file, initialization: "create" });
	databases.push(database);
	database.transact(true, () => {
		for (const signer of ["a", "b", "c"]) database.put("signerState", key(signer), state(signer, 0));
	});
	return { database, file };
}

const image = (database: SqliteSigningDatabase) =>
	database.transact(false, () => readSqliteSigningImage(database, OBJECT));
const rounds = (frames: readonly Uint8Array[]) => frames.map((bytes) => Array.from(bytes).join(","));

it("an unchanged signing database answers the whole image without loading a row", () => {
	const { database } = open();
	const rows = vi.spyOn(SqliteSigningDatabase.prototype, "rows");
	const first = image(database);
	const loaded = rows.mock.calls.length;
	expect(loaded).toBeGreaterThan(0);
	for (let move = 0; move < 4; move++) {
		const again = image(database);
		expect(rounds(again.frames)).toEqual(rounds(first.frames));
		expect(again.digest).toBe(first.digest);
		expect(again.dataDigest).toBe(first.dataDigest);
		expect(again.control).toEqual(first.control);
	}
	console.info("SIGNING_IMAGE_MEMO", JSON.stringify({ firstLoad: loaded, laterLoads: rows.mock.calls.length - loaded }));
	expect(rows.mock.calls.length - loaded).toBe(0);
	// Every answer is a private copy: altering one never reaches the next.
	const delivered = image(database).frames;
	for (const bytes of delivered) bytes.fill(0xff);
	expect(rounds(image(database).frames)).toEqual(rounds(first.frames));
});

it("any change loads again and the answer is the committed image", () => {
	const { database, file } = open();
	const rows = vi.spyOn(SqliteSigningDatabase.prototype, "rows");
	const before = image(database);
	// Another connection commits.
	const raw = new DatabaseSync(file);
	try {
		raw.prepare("UPDATE signing_rows SET value=? WHERE family='signerState' AND row_key=?").run(
			encodeCanonical(state("b", 3)),
			encodeCanonical([OBJECT, 1, "b"])
		);
	} finally {
		raw.close();
	}
	const calls = rows.mock.calls.length;
	const other = image(database);
	expect(rows.mock.calls.length).toBeGreaterThan(calls);
	expect(other.digest).not.toBe(before.digest);
	// An own write commits.
	database.transact(true, () => database.put("signerState", key("c"), state("c", 4)));
	const own = image(database);
	expect(own.digest).not.toBe(other.digest);
	// An own write rolls back after the write transaction read it: the next read answers the committed image.
	expect(() =>
		database.transact(true, () => {
			database.put("signerState", key("a"), state("a", 9));
			expect(readSqliteSigningImage(database, OBJECT).digest).not.toBe(own.digest);
			throw new Error("rolled back");
		})
	).toThrow("rolled back");
	expect(image(database).digest).toBe(own.digest);
	// A new connection to the same file reads the committed image.
	const reopened = new SqliteSigningDatabase({ filename: file, initialization: "reopen" });
	databases.push(reopened);
	expect(image(reopened).digest).toBe(own.digest);
});
