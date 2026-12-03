import { encodeCanonical } from "@ts-drp/canonical";

/** Field names the width helpers charge are code literals; the memo stays bounded even if one is not. */
const MAX_MEMOIZED_KEYS = 256;
const keyWidths = new Map<string, number>();

/**
 * The canonical width of a record key: exactly `encodeCanonical(key).byteLength`, encoded once per key.
 * A key's width depends only on the key and the codec, so the memo never stands in for any data read.
 * @param key - A record field name.
 * @returns Its canonical byte width.
 */
export function canonicalKeyWidth(key: string): number {
	let width = keyWidths.get(key);
	if (width === undefined) {
		width = encodeCanonical(key).byteLength;
		if (keyWidths.size < MAX_MEMOIZED_KEYS) keyWidths.set(key, width);
	}
	return width;
}

let emptyRecordWidth: number | undefined;

/**
 * Whether `value` encodes exactly as the empty record: a plain object with no own properties at all.
 * @param value - A known-field record.
 * @returns True for `{}`-equivalent records.
 */
export function isEmptyCanonicalRecord(value: object): boolean {
	return Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === 0;
}

/**
 * The canonical width of the empty record, exactly `encodeCanonical({}).byteLength`, encoded once.
 * @returns Its canonical byte width.
 */
export function canonicalEmptyRecordWidth(): number {
	return (emptyRecordWidth ??= encodeCanonical({}).byteLength);
}
