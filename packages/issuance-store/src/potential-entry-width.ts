import { encodeCanonical } from "@ts-drp/canonical";

import { canonicalBytesWidth } from "./settlement-reserve-width.js";

// Internal (not exported from the package): the charge of a potential custody row's entry, the widest of the
// fixed entry alternatives retirement.ts names, each with its four unknown source fields at their widest (a
// safe-integer sequence and three 32-byte digests). The widths depend only on the alternatives and the codec, so
// they are computed once; retirement.ts passes its own record width and shape rules, so this module never
// imports it (no cycle at load) and the memo is kept only for that exact rule set.

type CanonicalShape = Readonly<{ items: number; maxDepth: number }>;
type RecordWidth = (known: Readonly<Record<string, unknown>>, unknown: Readonly<Record<string, number>>) => number;
type RecordShape = (
	known: Readonly<Record<string, unknown>>,
	unknown: Readonly<Record<string, CanonicalShape>>
) => CanonicalShape;
type Alternatives = readonly Readonly<Record<string, unknown>>[];

/** The widths (in the alternatives' order), their maximum and the widest shape. */
export type PotentialEntryCharge = Readonly<{ widths: readonly number[]; width: number; shape: CanonicalShape }>;

let memo:
	| Readonly<{ alternatives: Alternatives; width: RecordWidth; shape: RecordShape; charge: PotentialEntryCharge }>
	| undefined;

/**
 * The potential-row entry charge for these alternatives under these record width and shape rules.
 * @param alternatives - The fixed entry alternatives (a frozen module constant).
 * @param width - The caller's unsigned record width rule (known fields, unknown field widths).
 * @param shape - The caller's unsigned record shape rule.
 * @returns The charge, computed once per (alternatives, width, shape).
 */
export function potentialEntryCharge(
	alternatives: Alternatives,
	width: RecordWidth,
	shape: RecordShape
): PotentialEntryCharge {
	if (memo?.alternatives === alternatives && memo.width === width && memo.shape === shape) return memo.charge;
	const digest = canonicalBytesWidth(32);
	const integer = encodeCanonical(Number.MAX_SAFE_INTEGER).byteLength;
	const leaf = Object.freeze({ items: 1, maxDepth: 0 });
	const widths = alternatives.map((entryFields) =>
		width(entryFields, {
			sourceSequence: integer,
			sourceDigest: digest,
			sourceContextDigest: digest,
			sourceResolutionDigest: digest,
		})
	);
	const shapes = alternatives.map((entryFields) =>
		shape(entryFields, {
			sourceSequence: leaf,
			sourceDigest: leaf,
			sourceContextDigest: leaf,
			sourceResolutionDigest: leaf,
		})
	);
	const charge = Object.freeze({
		widths: Object.freeze(widths),
		width: Math.max(...widths),
		shape: Object.freeze({
			items: Math.max(...shapes.map((value) => value.items)),
			maxDepth: Math.max(...shapes.map((value) => value.maxDepth)),
		}),
	});
	memo = Object.freeze({ alternatives, width, shape, charge });
	return charge;
}

/**
 * Test seam: the alternatives and charge the last sizing call computed (undefined before the first one).
 * @returns The memoized alternatives and charge.
 */
export function lastPotentialEntryCharge():
	| Readonly<{ alternatives: Alternatives; charge: PotentialEntryCharge }>
	| undefined {
	return memo === undefined ? undefined : { alternatives: memo.alternatives, charge: memo.charge };
}
