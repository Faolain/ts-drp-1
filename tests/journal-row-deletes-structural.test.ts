import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Structural pins behind the leaked-witness release (the drain acknowledgement owes a drained, fenced,
// witnessed header from the journal image: leakedWitnessScopes in packages/live-journal/src/retirement.ts).
// That predicate reads "a header whose next sequence is above zero and that has no rows" as "a drain removed
// its entries". It is sound only while:
//   - journal entries and headers leave the journal only by retirement: the native drain (both adapters), the
//     browser room retention section, and the Node disposable session's whole-file removal (tests aside);
//   - the next sequence never goes down, and installs and imports write it as zero.
// Each new deletion path or next-sequence write must be reviewed against that predicate, so it breaks here.

const ROOT = join(import.meta.dirname, "..");
function sources(directory: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(directory)) {
		const path = join(directory, name);
		if (statSync(path).isDirectory()) {
			if (name !== "node_modules" && name !== "dist") out.push(...sources(path));
		} else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
	}
	return out;
}
const PACKAGE_SOURCES = readdirSync(join(ROOT, "packages")).flatMap((pkg) => {
	try {
		return statSync(join(ROOT, "packages", pkg, "src")).isDirectory()
			? sources(join(ROOT, "packages", pkg, "src"))
			: [];
	} catch {
		return [];
	}
});
const read = (path: string): string => readFileSync(path, "utf8");
const rel = (path: string): string => relative(ROOT, path);
/** Every match, with its file and the whole source before it (for the owning block). */
function find(pattern: RegExp, files: readonly string[]): { file: string; text: string; before: string }[] {
	return files.flatMap((file) => {
		const source = read(file);
		return [...source.matchAll(pattern)].map((match) => ({
			file: rel(file),
			text: match[0].replace(/\s+/gu, " "),
			before: source.slice(0, match.index),
		}));
	});
}
/**
 * The owning block: `before` ends inside the body that `header` opens, with no line in between at the header's
 * own indentation or shallower (the body has not closed and no sibling member has begun).
 * @param before - The source before a match.
 * @param header - The exact header line, without its indentation.
 * @param indent - The header's indentation (tabs).
 * @returns The body up to the match, or null when the match is not inside it.
 */
function inside(before: string, header: string, indent: number): string | null {
	const start = before.lastIndexOf(`\n${"\t".repeat(indent)}${header}\n`);
	if (start < 0) return null;
	const body = before.slice(start + indent + header.length + 2);
	return body.split("\n").every((line) => line === "" || line.startsWith("\t".repeat(indent + 1))) ? body : null;
}

const BROWSER_JOURNAL = join(ROOT, "packages/storage-browser/src/live-journal.ts");
const NODE_JOURNAL = join(ROOT, "packages/storage-node/src/live-journal.ts");

describe("journal entries and headers leave only by retirement", () => {
	it("SQLite: the only DELETE/DROP on accepted_entries or scopes is the drain's, under its scope gate", () => {
		const hits = find(
			/\b(?:DELETE\s+FROM|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|REPLACE\s+INTO|TRUNCATE)\s+["`]?(?:accepted_entries|scopes)\b/giu,
			PACKAGE_SOURCES
		);
		expect(hits.map(({ file, text }) => [file, text])).toEqual([
			["packages/storage-node/src/live-journal.ts", "DELETE FROM accepted_entries"],
			["packages/storage-node/src/live-journal.ts", "DELETE FROM scopes"],
		]);
		// Both run inside the drain batch, one plan item at a time, with the connection-local delete gate set.
		for (const hit of hits)
			expect(hit.before.slice(-2500)).toMatch(
				/for \(const selected of deletions\)[\s\S]*deletingScope = selected\.scope;/u
			);
	});

	it("SQLite: the only file removal is the disposable session's whole-file removal", () => {
		const nodeSources = PACKAGE_SOURCES.filter((file) => rel(file).startsWith("packages/storage-node/"));
		const hits = find(/\b(?:unlinkSync|unlink|rmSync|rm|truncateSync|truncate)\(/gu, nodeSources);
		expect(hits.map(({ file, text }) => [file, text])).toEqual([
			["packages/storage-node/src/internal/local-session-catalog.ts", "unlinkSync("],
		]);
		expect(inside(hits[0]!.before, "#removePrimary(filename: string): void {", 1)).not.toBeNull();
	});

	it("IndexedDB: the only journal store deletes are the drain's and the room retention section's", () => {
		// The journal stores are opened only by the IndexedDB journal module.
		const openers = PACKAGE_SOURCES.filter((file) => /roomStoreName\([^)]*"journal"/u.test(read(file)));
		expect(openers.map(rel)).toEqual(["packages/storage-browser/src/live-journal.ts"]);
		const hits = find(/[\w$]+(?:\([^()]*\))?\.(?:delete|clear)\(/gu, [BROWSER_JOURNAL]);
		const journalStoreDeletes = hits.filter(
			({ text }) => !/^(?:retirementOperations|verifiedReplay|codec\?|codec|retirementCodec)\./u.test(text)
		);
		expect(journalStoreDeletes.map(({ text }) => text)).toEqual([
			"rowsStore.delete(",
			"scopesStore.delete(",
			"writeStore(row.store).delete(",
		]);
		// The native drain batch: exactly the plan items of its cursor window.
		for (const hit of journalStoreDeletes.slice(0, 2))
			expect(hit.before.slice(-2500)).toMatch(/write\.deletions\.map\(\(selected\) =>[\s\S]*$/u);
		// The room retention section: the rows and empty headers its prepare step verified.
		const section = inside(
			journalStoreDeletes[2]!.before,
			"const journalRetentionSection: RoomRetentionSection = Object.freeze<RoomRetentionSection>({",
			0
		);
		expect(section).not.toBeNull();
		expect(inside(journalStoreDeletes[2]!.before, "for (const row of deletes) {", 6)).not.toBeNull();
		// No IndexedDB store or database is dropped anywhere.
		expect(find(/\b(?:deleteObjectStore|deleteDatabase)\(/gu, PACKAGE_SOURCES)).toEqual([]);
	});
});

describe("the next journal sequence never goes down; installs and imports write zero", () => {
	it("SQLite: header inserts write zero; updates keep it or advance it by compare-and-set", () => {
		const source = read(NODE_JOURNAL);
		const inserts = [
			...source.matchAll(
				/INSERT INTO scopes\(object_id,epoch,anchor_digest,next_journal_sequence,[^)]*\) VALUES\(\$\{[^}]+\},\$\{[^}]+\},\$\{[^}]+\},([^,]+),/gu
			),
		].map((m) => m[1]);
		expect(inserts).toEqual(["0", "0"]);
		expect(source.match(/INSERT INTO scopes\b/gu)).toHaveLength(2);
		const updates = [
			...source.matchAll(
				/UPDATE scopes SET next_journal_sequence=([^ ]+) WHERE[^"]*"\s*\)\.run\(([^,()]+(?:\([^()]*\))?)/gu
			),
		].map((m) => [m[1], m[2]]);
		expect(updates).toEqual([
			["next_journal_sequence", "...scopeParameters(selected.stored.scope)"],
			["?", "journalSequence + 1"],
			["?", "journalSequence + 1"],
		]);
		// Each advance is a compare-and-set on the sequence it read.
		expect(
			source.match(
				/AND next_journal_sequence=\?"\s*\)\.run\(journalSequence \+ 1, \.\.\.scopeParameters\([^)]*\), journalSequence\)/gu
			)
		).toHaveLength(2);
		expect(source.match(/next_journal_sequence=/gu)).toHaveLength(5);
	});

	it("IndexedDB: header writes carry an installed zero or advance from the stored sequence", () => {
		const source = read(BROWSER_JOURNAL);
		// Value positions only (the header type's `readonly nextJournalSequence: number;` member is not a write).
		const writes = [...source.matchAll(/(?<!readonly )nextJournalSequence: ([^,\n}]+)/gu)].map((m) => m[1]!.trim());
		expect(source.match(/readonly nextJournalSequence: number;/gu)).toHaveLength(1);
		expect(writes).toEqual([
			"input.nextJournalSequence", // rawScope: the captured install/import header (captured at zero)
			"raw.nextJournalSequence as number", // fromRawScope: a read
			"fields.nextJournalSequence", // signed-anchor read: a read
			"sequence + 1", // append: the stored sequence plus one
			"scope.nextJournalSequence + candidates.length", // local batch: the stored sequence plus the batch
		]);
		// rawScope serializes only the install and import writers' captured header, which the contract captures at
		// zero (captureLiveJournalInput; the historical import reuses the install capture).
		expect(source.match(/rawScope\(input\)/gu)).toHaveLength(2);
		expect(source.match(/rawScope\(/gu)).toHaveLength(3); // the two calls and the definition
		expect(read(join(ROOT, "packages/live-journal/src/contract.ts"))).toMatch(/nextJournalSequence: 0,/u);
	});
});
