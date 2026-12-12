// fix/minimum-encodes (row 238): the issuance retirement image encodes each row once and composes the whole image
// from the rows' bytes (canonical encoding is compositional); its gate form and the row census's width-only facts
// encode nothing. The image must equal, digest for digest and refusal for refusal, the ORIGINAL formula: a per-row
// encode under the row limits with a running charge, the classification, then encodeCanonical(rows, image limits)
// and the domain hash.
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { describe, expect, it } from "vitest";

import { d109bCommit } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import {
	ISSUANCE_RETIREMENT_LIMITS,
	issuanceRetirementImage,
	issuanceRetirementImageBound,
	issuanceRetirementRowFact,
	type IssuanceRetirementRows,
} from "../src/retirement.js";

const objectId = "composed-room";
const ROW_LIMITS = {
	maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
	maxDepth: 16,
	maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
};
const IMAGE_LIMITS = {
	maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
	maxDepth: 16,
	maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 128,
};
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

type Outcome = { ok: unknown } | { error: string; message: string };
const outcome = (run: () => unknown): Outcome => {
	try {
		return { ok: run() };
	} catch (error) {
		// An engine TypeError names the transpiled local that held the value ("rows2.plans is not iterable"):
		// the refusal is the same, the binding name is not part of it.
		const message = (error as Error).message.replace(/^[\w$]+(?=\.[\w$]+ is not iterable$)/u, "<rows>");
		return { error: (error as Error).name, message };
	}
};
const all = (rows: IssuanceRetirementRows): unknown[] => [
	...rows.lineages,
	...rows.issued,
	...rows.outbox,
	...rows.plans,
];

/** The original image: per-row encodes with the running charge, the classification, the whole-image encode. */
function originalImage(rows: IssuanceRetirementRows): unknown {
	const list = all(rows);
	if (list.length > ISSUANCE_RETIREMENT_LIMITS.maxRows) return issuanceRetirementImage(rows, objectId);
	let charge = 0;
	for (const row of list) {
		charge += encodeCanonical(row, ROW_LIMITS).byteLength;
		if (charge > ISSUANCE_RETIREMENT_LIMITS.maxBytes) return issuanceRetirementImage(rows, objectId);
	}
	// The classification refusals (unchanged code) come before the whole-image encode.
	try {
		issuanceRetirementImageBound(rows, objectId);
	} catch (error) {
		if ((error as Error).name !== "CanonicalEncodingError") throw error;
	}
	const bytes = encodeCanonical(rows, IMAGE_LIMITS);
	return {
		imageDigest: hex(hashDomain("ts-drp/issuance-retirement-image/v1", bytes)),
		logicalBytes: bytes.length,
		lineageCount: rows.lineages.length,
		issuedCount: rows.issued.length,
		outboxCount: rows.outbox.length,
		planCount: rows.plans.length,
	};
}
const current = (rows: IssuanceRetirementRows, known?: Parameters<typeof issuanceRetirementImage>[2]): Outcome =>
	outcome(() => ({ ...issuanceRetirementImage(rows, objectId, known) }));
const census = (rows: IssuanceRetirementRows, bytes = true): ReturnType<typeof issuanceRetirementRowFact>[] =>
	all(rows).map((row) => issuanceRetirementRowFact(row, ISSUANCE_RETIREMENT_LIMITS.maxBytes, bytes));

type MutableRows = {
	lineages: Record<string, unknown>[];
	issued: [Record<string, unknown>, Record<string, unknown>, ...unknown[]];
	outbox: unknown[];
	plans?: Record<string, unknown>[];
	note?: string[];
};

function rows(
	options: { authors?: readonly { held: number; pruned?: number }[]; plan?: boolean } = {}
): IssuanceRetirementRows {
	const authors = options.authors ?? [{ held: 3, pruned: 1 }];
	const out: { lineages: unknown[]; issued: unknown[]; outbox: unknown[]; plans: unknown[] } = {
		lineages: [],
		issued: [],
		outbox: [],
		plans: [],
	};
	authors.forEach(({ held, pruned = 0 }, index) => {
		const scope = { objectId, author: `writer-${index}` };
		out.lineages.push({
			...scope,
			next: pruned + held,
			exhausted: false,
			prunedThroughAuthorSequence: pruned === 0 ? null : pruned - 1,
		});
		for (let sequence = pruned; sequence < pruned + held; sequence++) {
			const commit = d109bCommit(scope, sequence, sequence, sequence * 7 + index + 1);
			out.issued.push({ ...scope, authorSequence: sequence, ...commit.envelope });
			out.outbox.push({
				...scope,
				authorSequence: sequence,
				digest: commit.envelope.digest,
				publishState: index % 2 === 0 ? "published" : "pending",
			});
		}
		if (options.plan === true && held > 0) {
			const source = d109bCommit(scope, pruned, pruned, pruned * 7 + index + 1);
			out.plans.push({
				scope,
				revision: 3,
				fenceSequence: null,
				sourceContexts: [],
				entries: [
					{
						sourceSequence: pruned,
						sourceDigest: source.envelope.digest,
						disposition: "expire" as const,
						replacementSequence: null,
					},
				],
			});
		}
	});
	return out as unknown as IssuanceRetirementRows;
}
const nested = (levels: number): unknown => {
	let value: unknown = 0;
	for (let index = 0; index < levels; index++) value = [value];
	return value;
};
function same(value: IssuanceRetirementRows): Outcome {
	const expected = outcome(() => originalImage(value));
	expect(current(value)).toEqual(expected);
	// The census's own facts of the same rows give the same image (bytes) and gate (widths).
	const facts = outcome(() => census(value));
	if ("ok" in facts) {
		expect(current(value, facts.ok as never)).toEqual(expected);
		const widths = census(value, false);
		expect(outcome(() => issuanceRetirementImageBound(value, objectId, widths))).toEqual(
			"ok" in expected ? { ok: (expected.ok as { logicalBytes: number }).logicalBytes } : expected
		);
	}
	return expected;
}

describe("the composed issuance retirement image equals the original formula", () => {
	it("on accepted row sets of many shapes, across the one-byte varuint boundaries", () => {
		for (const shape of [
			{ authors: [] },
			{ authors: [{ held: 0 }] },
			{ authors: [{ held: 3, pruned: 1 }], plan: true },
			{ authors: [{ held: 2 }, { held: 5, pruned: 2 }, { held: 0, pruned: 4 }], plan: true },
			{ authors: [{ held: 127 }] },
			{ authors: [{ held: 128 }] },
			{ authors: [{ held: 64 }, { held: 64 }], plan: true },
			{ authors: Array.from({ length: 128 }, (_, index) => ({ held: index % 2 })), plan: true },
		])
			expect("ok" in same(rows(shape))).toBe(true);
	});
	it("on every refusal, deep rows and the byte bound, with the same message at the same check", () => {
		const base = (): MutableRows => rows({ authors: [{ held: 3, pruned: 1 }], plan: true }) as unknown as MutableRows;
		const cases: ((value: MutableRows) => void)[] = [
			(value): void => {
				value.issued[0] = { ...value.issued[0], objectId: "other-room" };
			},
			(value): void => {
				value.outbox.pop();
			},
			(value): void => {
				value.issued[1] = { ...value.issued[1], digest: new Uint8Array(32).fill(9) };
			},
			(value): void => {
				value.issued.push(undefined);
			},
			(value): void => {
				value.issued.push(NaN);
			},
			(value): void => {
				value.lineages = Array.from({ length: ISSUANCE_RETIREMENT_LIMITS.maxRows + 1 }, () => value.lineages[0]);
			},
			(value): void => {
				value.lineages[0] = { ...value.lineages[0], next: 9, extra: nested(15) };
			},
			...[12, 13, 14, 15, 16, 17].map((levels) => (value: MutableRows) => {
				value.lineages[0] = { ...value.lineages[0], extra: nested(levels) };
			}),
			(value): void => {
				value.note = ["outside"];
			},
			(value): void => {
				delete value.plans;
			},
		];
		for (const change of cases) {
			const value = base();
			change(value);
			same(value as unknown as IssuanceRetirementRows);
		}
		const max = ISSUANCE_RETIREMENT_LIMITS.maxBytes;
		const padded = (length: number): IssuanceRetirementRows => {
			const value = rows({ authors: [{ held: 2 }], plan: true }) as unknown as MutableRows;
			value.lineages[0] = { ...value.lineages[0], pad: "x".repeat(length) };
			return value as unknown as IssuanceRetirementRows;
		};
		const width = (length: number): number =>
			encodeCanonical(padded(length), { maxBytes: 2 * max, maxDepth: 64, maxItems: 1 << 20 }).byteLength;
		let length = max - width(0);
		for (let step = 0; step < 8 && width(length) !== max; step++) length += max - width(length);
		for (const delta of [-1, 0, 1, 200]) same(padded(length + delta));
	});
	it("ignores a misaligned census list and re-measures a fact wider than the row limit", () => {
		const value = rows({ authors: [{ held: 4 }], plan: true });
		const expected = outcome(() => originalImage(value));
		expect(current(value, census(value).slice(1))).toEqual(expected);
		const wide = census(value).map((fact, index) =>
			index === 0 ? { ...fact, width: ISSUANCE_RETIREMENT_LIMITS.maxBytes + 1 } : fact
		);
		expect(current(value, wide)).toEqual(expected);
	});
});

describe("encodes per image (the minimum)", () => {
	const count = (run: () => unknown): number => {
		let encodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "encode") encodes++;
		});
		try {
			run();
		} finally {
			observeCanonicalCalls(undefined);
		}
		return encodes;
	};
	it("one encode per row for the image, none from census facts, none for the gate form", () => {
		const value = rows({ authors: [{ held: 20 }, { held: 9, pruned: 3 }], plan: true });
		const facts = census(value);
		const n = all(value).length;
		expect(count(() => issuanceRetirementImage(value, objectId))).toBe(n);
		expect(count(() => issuanceRetirementImage(value, objectId, facts))).toBe(0);
		expect(count(() => issuanceRetirementImageBound(value, objectId))).toBe(0);
		expect(count(() => census(value, false))).toBe(0);
	});
});
