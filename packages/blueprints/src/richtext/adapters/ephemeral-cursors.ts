import { type PeritextAnchor, type RichTextItemId, type RichTextState } from "../types.js";
import {
	getItemIdAtVisibleOffset,
	getRichTextVisibleLength,
	resolveAnchorToVisibleOffset,
} from "../yata-peritext.js";

/** Default 1-byte sequenced key for live cursors over `@ts-drp/ephemeral` `wireVersion: 4` (keeps full frame <= 73 B). */
export const RICHTEXT_CURSOR_EPHEMERAL_KEY = "c" as const;

/** Maximum UTF-8 bytes encoded for a compact binary cursor display name so total v4 wire frames stay <= 73 B. */
export const RICHTEXT_CURSOR_MAX_NAME_BYTES = 20 as const;

const CURSOR_WIRE_VERSION_MASK = 0x0f;
const CURSOR_WIRE_VERSION = 0x01;
const FLAG_HAS_SELECTION = 0x10;
const FLAG_HAS_NAME = 0x20;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Decoded live cursor / selection presence payload. */
export interface RichTextCursorPresence {
	readonly epoch: number;
	readonly anchor: number;
	readonly head: number;
	/** Hex RGB string `#rrggbb`. */
	readonly color: string;
	/** Optional short display name (encoded up to 20 UTF-8 bytes). */
	readonly name: string;
}

/** Relative cursor anchored to YATA character IDs with deterministic epoch-rollover fallback offsets. */
export interface RichTextRelativeCursor {
	readonly epoch: number;
	readonly anchor: PeritextAnchor;
	readonly head: PeritextAnchor;
	readonly anchorFallbackOffset: number;
	readonly headFallbackOffset: number;
}

/** Structural `@ts-drp/ephemeral` channel interface (zero-dep match for `EphemeralChannel`). */
export interface RichTextEphemeralChannelLike {
	publish(input: Readonly<{
		class: "reliable-unordered" | "unreliable-sequenced" | "unreliable-unordered";
		key: string | null;
		payload: Uint8Array;
	}>): Promise<boolean>;
	subscribe(
		listener: (frame: Readonly<{
			sender: string;
			class: "reliable-unordered" | "unreliable-sequenced" | "unreliable-unordered";
			key: string | null;
			payload: Uint8Array;
			sequence?: number;
		}>) => void
	): () => void;
}

function varUintLen(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("invalid cursor varuint");
	let len = 1;
	let rest = value;
	while (rest >= 0x80) {
		rest = Math.floor(rest / 128);
		len += 1;
	}
	return len;
}

function writeVarUint(buf: Uint8Array, offset: number, value: number): number {
	let pos = offset;
	let rest = value;
	while (rest >= 0x80) {
		buf[pos] = (rest & 0x7f) | 0x80;
		pos += 1;
		rest = Math.floor(rest / 128);
	}
	buf[pos] = rest & 0x7f;
	return pos + 1;
}

function readVarUint(buf: Uint8Array, offset: number): Readonly<{ value: number; nextOffset: number }> {
	let value = 0;
	let multiplier = 1;
	let pos = offset;
	for (let shift = 0; shift < 8; shift += 1) {
		if (pos >= buf.byteLength) throw new TypeError("truncated cursor varuint");
		const byte = buf[pos]!;
		pos += 1;
		value += (byte & 0x7f) * multiplier;
		if ((byte & 0x80) === 0) {
			if (!Number.isSafeInteger(value)) throw new TypeError("cursor varuint overflow");
			return { value, nextOffset: pos };
		}
		multiplier *= 128;
	}
	throw new TypeError("cursor varuint exceeds maximum length");
}

function parseHexRgb(color: string): readonly [number, number, number] {
	if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}$/u.test(color)) {
		throw new TypeError("cursor color must be #rrggbb");
	}
	return [
		parseInt(color.slice(1, 3), 16),
		parseInt(color.slice(3, 5), 16),
		parseInt(color.slice(5, 7), 16),
	] as const;
}

function formatHexRgb(r: number, g: number, b: number): string {
	return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/** Truncate a UTF-8 byte sequence cleanly on a valid UTF-8 codepoint boundary <= maxBytes. */
function encodeBoundedUtf8Name(name: string, maxBytes: number): Uint8Array {
	const raw = textEncoder.encode(name);
	if (raw.byteLength <= maxBytes) return raw;
	let cut = maxBytes;
	// Walk back past UTF-8 continuation bytes (10xxxxxx).
	while (cut > 0 && (raw[cut]! & 0xc0) === 0x80) {
		cut -= 1;
	}
	return raw.subarray(0, cut);
}

/**
 * Encode a compact binary cursor/selection payload (typically 10-25 B, keeping full `@ts-drp/ephemeral` `wireVersion: 4` frames <= 73 B!).
 */
export function encodeRichTextCursorPayload(cursor: RichTextCursorPresence): Uint8Array {
	if (!Number.isSafeInteger(cursor.epoch) || cursor.epoch < 0) throw new TypeError("invalid cursor epoch");
	if (!Number.isSafeInteger(cursor.anchor) || cursor.anchor < 0) throw new TypeError("invalid cursor anchor");
	if (!Number.isSafeInteger(cursor.head) || cursor.head < 0) throw new TypeError("invalid cursor head");
	const [r, g, b] = parseHexRgb(cursor.color);
	const hasSelection = cursor.head !== cursor.anchor;
	const nameBytes = cursor.name.length > 0 ? encodeBoundedUtf8Name(cursor.name, RICHTEXT_CURSOR_MAX_NAME_BYTES) : new Uint8Array(0);
	const hasName = nameBytes.byteLength > 0;

	let flags = CURSOR_WIRE_VERSION;
	if (hasSelection) flags |= FLAG_HAS_SELECTION;
	if (hasName) flags |= FLAG_HAS_NAME;

	const totalLen =
		1 +
		varUintLen(cursor.epoch) +
		varUintLen(cursor.anchor) +
		(hasSelection ? varUintLen(cursor.head) : 0) +
		3 +
		(hasName ? 1 + nameBytes.byteLength : 0);

	const out = new Uint8Array(totalLen);
	let pos = 0;
	out[pos++] = flags;
	pos = writeVarUint(out, pos, cursor.epoch);
	pos = writeVarUint(out, pos, cursor.anchor);
	if (hasSelection) {
		pos = writeVarUint(out, pos, cursor.head);
	}
	out[pos++] = r;
	out[pos++] = g;
	out[pos++] = b;
	if (hasName) {
		out[pos++] = nameBytes.byteLength;
		out.set(nameBytes, pos);
	}
	return out;
}

/** Decode a compact binary cursor/selection payload produced by `encodeRichTextCursorPayload`. */
export function decodeRichTextCursorPayload(bytes: Uint8Array): RichTextCursorPresence {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength < 6) {
		throw new TypeError("invalid cursor payload length");
	}
	const flags = bytes[0]!;
	if ((flags & CURSOR_WIRE_VERSION_MASK) !== CURSOR_WIRE_VERSION) {
		throw new TypeError("unsupported cursor payload version");
	}
	const hasSelection = (flags & FLAG_HAS_SELECTION) !== 0;
	const hasName = (flags & FLAG_HAS_NAME) !== 0;

	let pos = 1;
	const epochRes = readVarUint(bytes, pos);
	pos = epochRes.nextOffset;
	const anchorRes = readVarUint(bytes, pos);
	pos = anchorRes.nextOffset;
	let head = anchorRes.value;
	if (hasSelection) {
		const headRes = readVarUint(bytes, pos);
		head = headRes.value;
		pos = headRes.nextOffset;
	}
	if (pos + 3 > bytes.byteLength) throw new TypeError("truncated cursor color");
	const color = formatHexRgb(bytes[pos]!, bytes[pos + 1]!, bytes[pos + 2]!);
	pos += 3;

	let name = "";
	if (hasName) {
		if (pos >= bytes.byteLength) throw new TypeError("truncated cursor name length");
		const nameLen = bytes[pos++]!;
		if (nameLen > RICHTEXT_CURSOR_MAX_NAME_BYTES || pos + nameLen !== bytes.byteLength) {
			throw new TypeError("invalid cursor name bounds");
		}
		name = textDecoder.decode(bytes.subarray(pos, pos + nameLen));
	} else if (pos !== bytes.byteLength) {
		throw new TypeError("trailing bytes in cursor payload");
	}

	return Object.freeze({
		epoch: epochRes.value,
		anchor: anchorRes.value,
		head,
		color,
		name,
	});
}

function capturePointAnchor(state: RichTextState, offset: number): PeritextAnchor {
	const visLen = getRichTextVisibleLength(state);
	const clamped = Math.max(0, Math.min(offset, visLen));
	if (clamped === 0) return Object.freeze({ side: "start" as const, itemId: null });
	const leftId: RichTextItemId | null = getItemIdAtVisibleOffset(state, clamped - 1);
	if (leftId === null) return Object.freeze({ side: "start" as const, itemId: null });
	return Object.freeze({ side: "after" as const, itemId: leftId });
}

/**
 * Capture a relative cursor bound to active-epoch YATA item IDs with deterministic fallback offsets
 * so the cursor tracks accurately across concurrent edits AND survives hard epoch compactions!
 */
export function captureRelativeCursor(
	state: RichTextState,
	anchorOffset: number,
	headOffset: number
): RichTextRelativeCursor {
	const visLen = getRichTextVisibleLength(state);
	const clampedAnchor = Math.max(0, Math.min(anchorOffset, visLen));
	const clampedHead = Math.max(0, Math.min(headOffset, visLen));
	return Object.freeze({
		epoch: state.epoch,
		anchor: capturePointAnchor(state, clampedAnchor),
		head: capturePointAnchor(state, clampedHead),
		anchorFallbackOffset: clampedAnchor,
		headFallbackOffset: clampedHead,
	});
}

/**
 * Resolve a `RichTextRelativeCursor` back to visible `{ anchor, head }` offsets on `state`.
 * Uses exact YATA anchor resolution within the same epoch, and deterministic clamped fallback across epoch rollovers.
 */
export function resolveRelativeCursor(
	state: RichTextState,
	rel: RichTextRelativeCursor
): Readonly<{ anchor: number; head: number }> {
	const visLen = getRichTextVisibleLength(state);
	if (rel.epoch !== state.epoch) {
		return Object.freeze({
			anchor: Math.max(0, Math.min(rel.anchorFallbackOffset, visLen)),
			head: Math.max(0, Math.min(rel.headFallbackOffset, visLen)),
		});
	}
	return Object.freeze({
		anchor: Math.max(0, Math.min(resolveAnchorToVisibleOffset(state, rel.anchor), visLen)),
		head: Math.max(0, Math.min(resolveAnchorToVisibleOffset(state, rel.head), visLen)),
	});
}

export interface RemotePeerCursor extends RichTextCursorPresence {
	readonly sender: string;
	/** Resolved visible cursor offsets mapped onto the local document state (even across edits / epoch cuts). */
	readonly resolvedAnchor: number;
	readonly resolvedHead: number;
}

export interface RichTextEphemeralCursorSync {
	/** Broadcast the local cursor/selection over `@ts-drp/ephemeral` `wireVersion: 4` (unreliable-sequenced). */
	publishCursor(state: RichTextState, anchor: number, head: number): Promise<boolean>;
	/** Re-project all tracked peer cursors onto a new `RichTextState` (e.g. after remote edits or epoch rollover). */
	getPeerCursors(state: RichTextState): ReadonlyMap<string, RemotePeerCursor>;
	/** Remove a disconnected peer's cursor. */
	removePeer(sender: string): void;
	/** Unsubscribe from the underlying ephemeral channel. */
	close(): void;
}

/**
 * Create a live cursor/selection sync binding over `@ts-drp/ephemeral` `wireVersion: 4`.
 */
export function createRichTextEphemeralCursorSync(
	channel: RichTextEphemeralChannelLike,
	options: Readonly<{
		color: string;
		name: string;
		getState: () => RichTextState;
		key?: string;
		onRemoteCursor?: (cursor: RemotePeerCursor) => void;
	}>
): RichTextEphemeralCursorSync {
	const key = options.key ?? RICHTEXT_CURSOR_EPHEMERAL_KEY;
	const peerCursors = new Map<
		string,
		{ readonly presence: RichTextCursorPresence; readonly relative: RichTextRelativeCursor }
	>();

	const unsubscribe = channel.subscribe((frame) => {
		if (frame.key !== key) return;
		let decoded: RichTextCursorPresence;
		try {
			decoded = decodeRichTextCursorPayload(frame.payload);
		} catch {
			return;
		}
		const currentState = options.getState();
		const relative = captureRelativeCursor(currentState, decoded.anchor, decoded.head);
		// If the remote peer's cursor is from an earlier epoch, preserve its epoch tag for rollover clamping.
		const storedRelative: RichTextRelativeCursor =
			decoded.epoch === currentState.epoch
				? relative
				: Object.freeze({
						...relative,
						epoch: decoded.epoch,
					});
		peerCursors.set(frame.sender, { presence: decoded, relative: storedRelative });
		const resolved = resolveRelativeCursor(currentState, storedRelative);
		options.onRemoteCursor?.(
			Object.freeze({
				...decoded,
				sender: frame.sender,
				resolvedAnchor: resolved.anchor,
				resolvedHead: resolved.head,
			})
		);
	});

	return {
		async publishCursor(state: RichTextState, anchor: number, head: number): Promise<boolean> {
			const visLen = getRichTextVisibleLength(state);
			const payload = encodeRichTextCursorPayload({
				epoch: state.epoch,
				anchor: Math.max(0, Math.min(anchor, visLen)),
				head: Math.max(0, Math.min(head, visLen)),
				color: options.color,
				name: options.name,
			});
			return channel.publish({
				class: "unreliable-sequenced",
				key,
				payload,
			});
		},
		getPeerCursors(state: RichTextState): ReadonlyMap<string, RemotePeerCursor> {
			const result = new Map<string, RemotePeerCursor>();
			for (const [sender, entry] of peerCursors.entries()) {
				const resolved = resolveRelativeCursor(state, entry.relative);
				result.set(
					sender,
					Object.freeze({
						...entry.presence,
						sender,
						resolvedAnchor: resolved.anchor,
						resolvedHead: resolved.head,
					})
				);
			}
			return result;
		},
		removePeer(sender: string): void {
			peerCursors.delete(sender);
		},
		close(): void {
			unsubscribe();
			peerCursors.clear();
		},
	};
}
