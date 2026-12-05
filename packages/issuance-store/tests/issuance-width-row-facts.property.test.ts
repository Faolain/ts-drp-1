import { encodeCanonical } from "@ts-drp/canonical";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { d109bCommit } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import {
	issuanceOrdinaryFinishingCapacityWidths,
	issuanceOrdinaryWidthWork,
	issuanceRetirementImage,
	type IssuanceRetirementRows,
	type IssuanceSourceCustodyGeometry,
} from "../src/retirement.js";

// Delta Q4a (formal/issuance-row-width-carry.qnt): issuanceOrdinaryFinishingCapacityWidths reuses the per-row facts of
// every census row whose content equals the row it remembered, and derives only the others. G22: the widths must be
// number-for-number identical to the full derivation, and refuse exactly when it refuses. TS_DRP_DEBUG_QUOTE_STATE=1
// makes every remembered answer also run the full derivation and refuse on any difference, so (1) every step of a
// random census history (issues, publishes, drains, new authors, foreign rewrites of a row) is answered under the
// debug cross-check, and equals the answer without it; (2) a repeated call derives no row and encodes no image; (3) a
// census the full derivation refuses is refused with the same error, after the table was warmed on its valid form.

const objectId = "width-row-facts-room";
const geometry: IssuanceSourceCustodyGeometry = {
	maxContextByteLength: 74_107,
	maxCompletionByteLength: 70_432,
	maxCompletionMemberByteLength: 512,
	maxExpiryByteLength: 1_024,
	maxNativeReadByteLength: 786_432,
};
type Author = { pruned: number; next: number; published: Set<number>; salt: number };

function census(authors: readonly Author[]): IssuanceRetirementRows {
	const out = { lineages: [] as unknown[], issued: [] as unknown[], outbox: [] as unknown[], plans: [] as unknown[] };
	authors.forEach((author, index) => {
		const scope = { objectId, author: `author-${index}` };
		out.lineages.push({
			...scope,
			next: author.next,
			exhausted: false,
			prunedThroughAuthorSequence: author.pruned === 0 ? null : author.pruned - 1,
		});
		for (let sequence = author.pruned; sequence < author.next; sequence++) {
			const commit = d109bCommit(scope, sequence, Math.floor(sequence / 3), sequence * 7 + index + 1 + author.salt);
			out.issued.push({ ...scope, authorSequence: sequence, ...commit.envelope });
			out.outbox.push({
				...scope,
				authorSequence: sequence,
				digest: commit.envelope.digest,
				publishState: author.published.has(sequence) ? "published" : "pending",
			});
		}
	});
	return out as unknown as IssuanceRetirementRows;
}

type Variant = 0 | 1 | 2;
function widths(rows: IssuanceRetirementRows, variant: Variant): Uint8Array {
	const scope = { objectId, author: "author-0" };
	const base = { rows, scope, control: null, maxAdditionalCurrentIssued: 1, maxCanonicalPreimageByteLength: 512 };
	const input =
		variant === 0
			? { ...base, successorFenceCount: 0 as const }
			: variant === 1
				? { ...base, successorFenceCount: 1 as const, adoptionReserveFenceCount: 1 as const, sourceCustody: geometry }
				: {
						...base,
						successorFenceCount: 1 as const,
						adoptionReserveFenceCount: 2 as const,
						sourceCustody: { ...geometry, minSourceEpoch: 1 },
					};
	return encodeCanonical(issuanceOrdinaryFinishingCapacityWidths(input));
}

function withDebug<T>(on: boolean, run: () => T): T {
	const env = process.env,
		prior = env.TS_DRP_DEBUG_QUOTE_STATE;
	if (on) env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	else Reflect.deleteProperty(env, "TS_DRP_DEBUG_QUOTE_STATE");
	try {
		return run();
	} finally {
		if (prior === undefined) Reflect.deleteProperty(env, "TS_DRP_DEBUG_QUOTE_STATE");
		else env.TS_DRP_DEBUG_QUOTE_STATE = prior;
	}
}

function outcome(run: () => unknown): string {
	try {
		run();
		return "ok";
	} catch (error) {
		return `${(error as Error).name}: ${(error as Error).message}`;
	}
}

afterEach(() => {
	Reflect.deleteProperty(process.env, "TS_DRP_DEBUG_QUOTE_STATE");
});

const op = fc.oneof(
	fc.record({ kind: fc.constant("issue" as const), author: fc.nat(3) }),
	fc.record({ kind: fc.constant("publish" as const), author: fc.nat(3), pick: fc.nat(40) }),
	fc.record({ kind: fc.constant("drain" as const), author: fc.nat(3) }),
	fc.record({ kind: fc.constant("rewrite" as const), author: fc.nat(3) }),
	fc.record({ kind: fc.constant("join" as const) })
);

describe("issuance capacity widths from remembered row facts equal the full derivation (delta Q4a, G22)", () => {
	it("answers every step of a random census history identically, under the debug cross-check and without it", () => {
		fc.assert(
			fc.property(fc.array(op, { minLength: 1, maxLength: 24 }), fc.constantFrom<Variant>(0, 1, 2), (ops, variant) => {
				const authors: Author[] = [{ pruned: 0, next: 2, published: new Set([0]), salt: 0 }];
				const step = (): void => {
					const rows = census(authors);
					const checked = withDebug(true, () => widths(rows, variant));
					const plain = withDebug(false, () => widths(census(authors), variant));
					expect(Buffer.from(plain).equals(Buffer.from(checked))).toBe(true);
				};
				step();
				for (const next of ops) {
					if (next.kind === "join") {
						if (authors.length < 4) authors.push({ pruned: 0, next: 1, published: new Set(), salt: 0 });
						step();
						continue;
					}
					const author = authors[next.author % authors.length];
					if (author === undefined) throw new Error("no author");
					const held = author.next - author.pruned;
					if (next.kind === "issue") author.next++;
					else if (next.kind === "publish" && held > 0) author.published.add(author.pruned + (next.pick % held));
					else if (next.kind === "drain" && held > 0) author.pruned++;
					else if (next.kind === "rewrite") author.salt++; // every retained row of the author changes bytes
					step();
				}
			}),
			{ numRuns: 200 }
		);
		expect(issuanceOrdinaryWidthWork.crossChecked).toBeGreaterThan(0);
	});

	it("derives no row and encodes no image when the census is unchanged, and only the changed rows otherwise", () => {
		const authors: Author[] = [{ pruned: 1, next: 12, published: new Set([1, 2, 3]), salt: 1000 }];
		for (const variant of [0, 1, 2] as const) widths(census(authors), variant);
		const before = { ...issuanceOrdinaryWidthWork };
		for (const variant of [0, 1, 2] as const) widths(census(authors), variant);
		expect(issuanceOrdinaryWidthWork.calls - before.calls).toBe(3);
		expect(issuanceOrdinaryWidthWork.rowsSeen - before.rowsSeen).toBe(3 * (1 + 11 + 11));
		expect(issuanceOrdinaryWidthWork.rowsDerived - before.rowsDerived).toBe(0);
		expect(issuanceOrdinaryWidthWork.imageEncodes - before.imageEncodes).toBe(0);
		// One issue and one publish: the new issued and outbox rows, the lineage, the published outbox row.
		const [only] = authors;
		if (only === undefined) throw new Error("no author");
		only.next++;
		only.published.add(4);
		const after = { ...issuanceOrdinaryWidthWork };
		widths(census(authors), 1);
		expect(issuanceOrdinaryWidthWork.rowsDerived - after.rowsDerived).toBe(4);
		expect(issuanceOrdinaryWidthWork.imageEncodes - after.imageEncodes).toBe(0);
	});

	it("refuses a census the full derivation refuses, with the same error, after warming on its valid form", () => {
		const authors: Author[] = [
			{ pruned: 0, next: 5, published: new Set([0, 1]), salt: 2000 },
			{ pruned: 2, next: 4, published: new Set(), salt: 2000 },
		];
		const valid = (): IssuanceRetirementRows => census(authors);
		widths(valid(), 1);
		type Rows = {
			lineages: Record<string, unknown>[];
			issued: Record<string, unknown>[];
			outbox: Record<string, unknown>[];
			plans: unknown[];
		};
		const replace = (list: Record<string, unknown>[], index: number, fields: Record<string, unknown>): void => {
			list[index] = { ...list[index], ...fields };
		};
		const flipped = (rows: Rows): Uint8Array => {
			const bytes = (rows.issued[3]?.canonicalPreimageBytes as Uint8Array).slice();
			bytes[bytes.length - 1] ^= 1;
			return bytes;
		};
		const broken: ((rows: Rows) => void)[] = [
			(rows): void => replace(rows.outbox, 1, { digest: new Uint8Array(32).fill(9) }),
			(rows): void => void rows.outbox.pop(),
			(rows): void => void rows.issued.splice(2, 1),
			(rows): void => replace(rows.lineages, 1, { objectId: "other-room" }),
			(rows): void => replace(rows.lineages, 0, { next: 6 }),
			(rows): void => replace(rows.issued, 0, { extra: 1 }),
			(rows): void => replace(rows.issued, 3, { canonicalPreimageBytes: flipped(rows) }),
			(rows): void => replace(rows.issued, 1, { authorSequence: 9 }),
			(rows): void => replace(rows.lineages, 0, { pendingUnsigned: { phase: "reserved" } }),
			(rows): void => replace(rows.outbox, 0, { publishState: "lost" }),
		];
		broken.forEach((mutate, index) => {
			const rows = valid() as unknown as Rows;
			mutate(rows);
			const expected = outcome(() => issuanceRetirementImage(rows as unknown as IssuanceRetirementRows, objectId));
			const actual = outcome(() => widths(rows as unknown as IssuanceRetirementRows, 1));
			if (expected !== "ok") expect(actual, `mutation ${String(index)}`).toBe(expected);
			else {
				// The census classifies; the widths' own checks decide, exactly as the full derivation does.
				const debug = outcome(() => withDebug(true, () => widths(rows as unknown as IssuanceRetirementRows, 1)));
				expect(actual, `mutation ${String(index)}`).toBe(debug);
			}
			widths(valid(), 1);
		});
	});
});
