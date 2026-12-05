import { encodeCanonical } from "@ts-drp/canonical";

import { canonicalEmptyRecordWidth, canonicalKeyWidth } from "./canonical-key-width.js";

// The canonical widths of a settlement Writer's own issued row and of its published outbox row, from the codec's
// width rules (packages/canonical writeValue): a record is its tag, its entry count's varuint and, per entry, the
// key's canonical bytes and the value's; an integer n >= 0 is its tag and varuint(2n) (zigzag); bytes are their
// tag, varuint(length) and the bytes; the scope strings are measured once per call. Only rows whose fields are
// exactly the expected set are measured this way: any other row (and any other scope) answers undefined and the
// caller encodes it. Internal: issuanceSettlementReplacementReserveCharge uses it only for rows it has just encoded
// as a whole under the same codec limits, so a width here never skips a codec refusal.

const SCOPE_KEYS = ["author", "objectId"] as const;
const UNSIGNED_ROW_KEYS = new Set([...SCOPE_KEYS, "authorSequence", "canonicalPreimageBytes", "digest"]);
const SIGNED_ROW_KEYS = new Set([...UNSIGNED_ROW_KEYS, "signature"]);

/**
 * The width of the codec's varuint of a non-negative integer (exact for every integer up to 2^54, the zigzag of
 * the largest safe integer).
 * @param value - The varuint's value.
 * @returns Its byte width.
 */
export function canonicalVarUintWidth(value: number): number {
	let width = 1;
	for (let rest = value; rest >= 128; rest = Math.floor(rest / 128)) width++;
	return width;
}

/**
 * The canonical width of a safe integer n >= 0: its tag and varuint(2n).
 * @param value - The integer.
 * @returns Its byte width.
 */
export function canonicalNonNegativeIntegerWidth(value: number): number {
	return 1 + canonicalVarUintWidth(value * 2);
}

/**
 * The canonical width of a byte string: its tag, varuint(length) and the bytes.
 * @param length - The byte length.
 * @returns Its byte width.
 */
export function canonicalBytesWidth(length: number): number {
	return 1 + canonicalVarUintWidth(length) + length;
}

const recordHeaderWidth = (count: number): number =>
	canonicalEmptyRecordWidth() - canonicalVarUintWidth(0) + canonicalVarUintWidth(count);
let publishedWidth: number | undefined;

/** One own row's canonical width and its published outbox row's. */
export type SettlementReserveRowWidth = Readonly<{ source: number; outbox: number; signed: boolean }>;

/**
 * A measurer of one scope's own rows: for a row with exactly the fields {author, objectId, authorSequence,
 * canonicalPreimageBytes, digest[, signature]} of this scope (a safe sequence >= 0, byte fields), its canonical
 * width and the width of `{...scope, authorSequence, digest, publishState: "published"}`; undefined otherwise.
 * @param scope - The Writer's lineage.
 * @returns The measurer, or undefined when the scope is not exactly {author, objectId} strings.
 */
export function settlementReserveRowWidths(
	scope: Readonly<{ author: string; objectId: string }>
): ((row: object) => SettlementReserveRowWidth | undefined) | undefined {
	// The scope itself is never encoded: rows and the outbox row hold its own enumerable fields (a spread).
	const scopeKeys = Object.keys(scope);
	if (
		Object.getOwnPropertySymbols(scope).length !== 0 ||
		scopeKeys.length !== SCOPE_KEYS.length ||
		!SCOPE_KEYS.every((key) => scopeKeys.includes(key))
	)
		return undefined;
	const { author, objectId } = scope;
	if (typeof author !== "string" || typeof objectId !== "string") return undefined;
	const scopePart =
		canonicalKeyWidth("author") +
		encodeCanonical(author).byteLength +
		canonicalKeyWidth("objectId") +
		encodeCanonical(objectId).byteLength +
		canonicalKeyWidth("authorSequence");
	const rowPart = scopePart + canonicalKeyWidth("canonicalPreimageBytes") + canonicalKeyWidth("digest");
	const unsignedBase = recordHeaderWidth(UNSIGNED_ROW_KEYS.size) + rowPart;
	const signedBase = recordHeaderWidth(SIGNED_ROW_KEYS.size) + rowPart + canonicalKeyWidth("signature");
	const outboxBase =
		recordHeaderWidth(5) +
		scopePart +
		canonicalKeyWidth("digest") +
		canonicalKeyWidth("publishState") +
		(publishedWidth ??= encodeCanonical("published").byteLength);
	return (row) => {
		const keys = Object.keys(row);
		const signed = keys.length === SIGNED_ROW_KEYS.size;
		if (!signed && keys.length !== UNSIGNED_ROW_KEYS.size) return undefined;
		const expected = signed ? SIGNED_ROW_KEYS : UNSIGNED_ROW_KEYS;
		if (!keys.every((key) => expected.has(key))) return undefined;
		const value = row as Readonly<Record<string, unknown>>;
		const { authorSequence, canonicalPreimageBytes, digest, signature } = value;
		if (
			value.author !== author ||
			value.objectId !== objectId ||
			typeof authorSequence !== "number" ||
			!Number.isSafeInteger(authorSequence) ||
			authorSequence < 0 ||
			!(canonicalPreimageBytes instanceof Uint8Array) ||
			!(digest instanceof Uint8Array) ||
			(signed && !(signature instanceof Uint8Array))
		)
			return undefined;
		const sequence = canonicalNonNegativeIntegerWidth(authorSequence);
		const digestWidth = canonicalBytesWidth(digest.byteLength);
		return {
			source:
				(signed ? signedBase + canonicalBytesWidth((signature as Uint8Array).byteLength) : unsignedBase) +
				sequence +
				canonicalBytesWidth(canonicalPreimageBytes.byteLength) +
				digestWidth,
			outbox: outboxBase + sequence + digestWidth,
			signed,
		};
	};
}
