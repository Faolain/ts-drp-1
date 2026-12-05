import { encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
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
// Counted: SqliteSigningDatabase.rows calls (one per signing table per whole-image load), and canonical decodes
// and encodes (packages/seal/formal/signing-syntax-capture-reuse.qnt: the syntax capture of an unchanged image
// reuses the parse of the same exact bytes).

const directories: string[] = [];
const databases: SqliteSigningDatabase[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const database of databases.splice(0)) await database.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const OBJECT = "room";
const key = (signer: string): never => Object.freeze([OBJECT, 1, signer]) as never;
const state = (
	signer: string,
	enteredRound: number
): { objectId: string; epoch: number; signerId: string; revision: number; enteredRound: number } => ({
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

const image = (database: SqliteSigningDatabase): ReturnType<typeof readSqliteSigningImage> =>
	database.transact(false, () => readSqliteSigningImage(database, OBJECT));
const rounds = (frames: readonly Uint8Array[]): string[] => frames.map((bytes) => Array.from(bytes).join(","));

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
	console.info(
		"SIGNING_IMAGE_MEMO",
		JSON.stringify({ firstLoad: loaded, laterLoads: rows.mock.calls.length - loaded })
	);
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
		raw
			.prepare("UPDATE signing_rows SET value=? WHERE family='signerState' AND row_key=?")
			.run(encodeCanonical(state("b", 3)), encodeCanonical([OBJECT, 1, "b"]));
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

it("an unchanged signing image is answered and captured without a canonical decode or encode", async () => {
	const { database } = open();
	const first = image(database);
	const counts = { decode: 0, encode: 0 };
	const observe = (kind: string): void => {
		if (kind === "decode" || kind === "encode") counts[kind]++;
	};
	// Both canonical instances: the aliased source and the dist build the dist packages resolve.
	const dist = path.resolve(import.meta.dirname, "../packages/canonical/dist/src/instrumentation.js");
	const observers = [observeCanonicalCalls];
	if (existsSync(dist)) {
		const loaded = (await import(dist)) as { observeCanonicalCalls: typeof observeCanonicalCalls };
		if (loaded.observeCanonicalCalls !== observeCanonicalCalls) observers.push(loaded.observeCanonicalCalls);
	}
	for (const register of observers) register(observe);
	try {
		for (let move = 0; move < 4; move++) {
			const again = image(database);
			expect(again.dataDigest).toBe(first.dataDigest);
		}
	} finally {
		for (const register of observers) register(undefined);
	}
	console.info("SIGNING_IMAGE_CODEC", JSON.stringify(counts));
	expect(counts).toEqual({ decode: 0, encode: 0 });
	// The capture still delivers this read's own copies of the exact rows.
	const delivered = image(database);
	for (const bytes of delivered.data.readExactCanonicalRows()) bytes.fill(0xee);
	expect(rounds(image(database).data.readExactCanonicalRows())).toEqual(rounds(first.frames));
});
