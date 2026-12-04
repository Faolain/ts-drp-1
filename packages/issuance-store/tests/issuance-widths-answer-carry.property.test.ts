import { encodeCanonical } from "@ts-drp/canonical";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { d109bCommit } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import {
	issuanceOrdinaryFinishingCapacityWidths,
	issuanceOrdinaryWidthWork,
	type IssuanceRetirementRows,
	type IssuanceSourceCustodyGeometry,
} from "../src/retirement.js";

// Delta Q4b (formal/issuance-widths-answer-carry.qnt): after Q4a a widths call still ran the whole widths body from the
// remembered row facts on every call (~0.4-0.6 ms), although a received move leaves the issuing author's census and the
// call's other inputs exactly as they were. A call now returns the answer it remembered when its input is identical:
// the census rows in order with identical content (their Q4a facts values), the plans and every other input field by
// exact content. G22: the answer must be number-for-number the full derivation's, and refuse exactly when it refuses;
// TS_DRP_DEBUG_QUOTE_STATE=1 makes every answer (remembered or not) also run the full derivation and refuse on any
// difference.

const geometry: IssuanceSourceCustodyGeometry = {
	maxContextByteLength: 74_107,
	maxCompletionByteLength: 70_432,
	maxCompletionMemberByteLength: 512,
	maxExpiryByteLength: 1_024,
	maxNativeReadByteLength: 786_432,
};
type Author = { pruned: number; next: number; published: Set<number>; salt: number };

function census(room: string, authors: readonly Author[], reversed = false): IssuanceRetirementRows {
	const out = { lineages: [] as unknown[], issued: [] as unknown[], outbox: [] as unknown[], plans: [] as unknown[] };
	const order = authors.map((author, index) => ({ author, index }));
	if (reversed) order.reverse();
	for (const { author, index } of order) {
		const scope = { objectId: room, author: `author-${String(index)}` };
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
	}
	return out as unknown as IssuanceRetirementRows;
}

type Inputs = Readonly<{ variant: 0 | 1 | 2; count: number; preimage: number }>;
function input(room: string, rows: IssuanceRetirementRows, inputs: Inputs): Record<string, unknown> {
	const base = {
		rows,
		scope: { objectId: room, author: "author-0" },
		control: null,
		maxAdditionalCurrentIssued: inputs.count,
		maxCanonicalPreimageByteLength: inputs.preimage,
	};
	if (inputs.variant === 0) return { ...base, successorFenceCount: 0 };
	if (inputs.variant === 1)
		return { ...base, successorFenceCount: 1, adoptionReserveFenceCount: 1, sourceCustody: { ...geometry } };
	return {
		...base,
		successorFenceCount: 1,
		adoptionReserveFenceCount: 2,
		sourceCustody: { ...geometry, minSourceEpoch: 1 },
	};
}
function widths(value: Record<string, unknown>): Uint8Array {
	return encodeCanonical(
		issuanceOrdinaryFinishingCapacityWidths(value as Parameters<typeof issuanceOrdinaryFinishingCapacityWidths>[0])
	);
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

function outcome(run: () => Uint8Array): string {
	try {
		return `ok ${Buffer.from(run()).toString("hex")}`;
	} catch (error) {
		return `${(error as Error).name}: ${(error as Error).message}`;
	}
}

afterEach(() => {
	Reflect.deleteProperty(process.env, "TS_DRP_DEBUG_QUOTE_STATE");
});

const op = fc.oneof(
	fc.record({ kind: fc.constant("issue" as const), author: fc.nat(2) }),
	fc.record({ kind: fc.constant("publish" as const), author: fc.nat(2), pick: fc.nat(20) }),
	fc.record({ kind: fc.constant("rewrite" as const), author: fc.nat(2) }),
	fc.record({ kind: fc.constant("join" as const) }),
	fc.record({ kind: fc.constant("reorder" as const) }),
	fc.record({ kind: fc.constant("inputs" as const), variant: fc.constantFrom<0 | 1 | 2>(0, 1, 2), count: fc.nat(2) }),
	fc.record({ kind: fc.constant("repeat" as const) })
);

let rooms = 0;
const freshRoom = (): string => `widths-answer-room-${String(rooms++)}`;

describe("a widths call returns its remembered answer only for an identical input (delta Q4b, G22)", () => {
	it("answers every step of a random history identically, under the debug cross-check and without it", () => {
		fc.assert(
			fc.property(fc.array(op, { minLength: 1, maxLength: 20 }), (ops) => {
				const room = freshRoom();
				const authors: Author[] = [{ pruned: 0, next: 2, published: new Set([0]), salt: 0 }];
				let reversed = false;
				let inputs: Inputs = { variant: 1, count: 1, preimage: 512 };
				const step = (): void => {
					const checked = outcome(() =>
						withDebug(true, () => widths(input(room, census(room, authors, reversed), inputs)))
					);
					const plain = outcome(() => widths(input(room, census(room, authors, reversed), inputs)));
					expect(plain).toBe(checked);
				};
				step();
				for (const next of ops) {
					if (next.kind === "join") {
						if (authors.length < 3) authors.push({ pruned: 0, next: 1, published: new Set(), salt: 0 });
					} else if (next.kind === "reorder") reversed = !reversed;
					else if (next.kind === "inputs") inputs = { ...inputs, variant: next.variant, count: next.count };
					else if (next.kind !== "repeat") {
						const author = authors[next.author % authors.length];
						if (author === undefined) throw new Error("no author");
						const held = author.next - author.pruned;
						if (next.kind === "issue") author.next++;
						else if (next.kind === "publish" && held > 0) author.published.add(author.pruned + (next.pick % held));
						else if (next.kind === "rewrite") author.salt++;
					}
					step();
				}
			}),
			{ numRuns: 150 }
		);
		expect(issuanceOrdinaryWidthWork.crossChecked).toBeGreaterThan(0);
		expect(issuanceOrdinaryWidthWork.answersCarried).toBeGreaterThan(0);
	});

	it("runs no widths body for a repeated identical input, and runs it again when any part of the input differs", () => {
		const room = freshRoom();
		const authors: Author[] = [{ pruned: 1, next: 12, published: new Set([1, 2, 3]), salt: 1000 }];
		const inputs: Inputs = { variant: 1, count: 1, preimage: 512 };
		const first = widths(input(room, census(room, authors), inputs));
		const before = { ...issuanceOrdinaryWidthWork };
		const again = widths(input(room, census(room, authors), inputs));
		expect(Buffer.from(again).equals(Buffer.from(first))).toBe(true);
		expect(issuanceOrdinaryWidthWork.calls - before.calls).toBe(1);
		expect(issuanceOrdinaryWidthWork.bodies - before.bodies).toBe(0);
		expect(issuanceOrdinaryWidthWork.answersCarried - before.answersCarried).toBe(1);
		const differing: (() => Record<string, unknown>)[] = [
			(): Record<string, unknown> => input(room, census(room, authors), { ...inputs, count: 2 }),
			(): Record<string, unknown> => input(room, census(room, authors), { ...inputs, preimage: 600 }),
			(): Record<string, unknown> => input(room, census(room, authors), { ...inputs, variant: 2 }),
			(): Record<string, unknown> => ({
				...input(room, census(room, authors), inputs),
				control: null,
				maxOrdinaryPreimageByteLength: 400,
			}),
			(): Record<string, unknown> => {
				const value = input(room, census(room, authors), inputs);
				(value.sourceCustody as Record<string, number>).maxExpiryByteLength = 1_000;
				return value;
			},
			(): Record<string, unknown> => {
				const rows = census(room, authors) as unknown as { outbox: Record<string, unknown>[] };
				rows.outbox[4] = { ...rows.outbox[4], publishState: "published" };
				return input(room, rows as unknown as IssuanceRetirementRows, inputs);
			},
		];
		for (const make of differing) {
			widths(input(room, census(room, authors), inputs));
			const mark = { ...issuanceOrdinaryWidthWork };
			const answer = outcome(() => widths(make()));
			expect(issuanceOrdinaryWidthWork.bodies - mark.bodies).toBeGreaterThanOrEqual(1);
			expect(issuanceOrdinaryWidthWork.answersCarried - mark.answersCarried).toBe(0);
			expect(answer).toBe(outcome(() => withDebug(true, () => widths(make()))));
		}
	});

	it("refuses an input the full derivation refuses, with the same outcome, after warming on a valid identical form", () => {
		const authors: Author[] = [{ pruned: 0, next: 5, published: new Set([0, 1]), salt: 3000 }];
		const inputs: Inputs = { variant: 1, count: 1, preimage: 512 };
		const dirty: ((value: Record<string, unknown>) => void)[] = [
			(value): void => void Object.defineProperty(value, "hidden", { value: 1, enumerable: false }),
			(value): void => void Object.defineProperty(value, Symbol("extra"), { value: 1, enumerable: true }),
			(value): void => void Object.defineProperty(value.scope, "hidden", { value: 1, enumerable: false }),
			(value): void => void Object.defineProperty(value, "control", { get: () => null, enumerable: true }),
			(value): void => void Object.setPrototypeOf(value.sourceCustody as object, { extra: 1 }),
			(value): void => void (value.maxCanonicalPreimageByteLength = Number.NaN),
		];
		dirty.forEach((mutate, index) => {
			const room = freshRoom();
			const make = (): Record<string, unknown> => {
				const value = input(room, census(room, authors), inputs);
				mutate(value);
				return value;
			};
			const cold = outcome(() => widths(make()));
			widths(input(room, census(room, authors), inputs));
			expect(
				outcome(() => widths(make())),
				`mutation ${String(index)}`
			).toBe(cold);
		});
	});
});
