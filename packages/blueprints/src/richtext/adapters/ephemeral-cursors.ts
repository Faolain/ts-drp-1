import { type PeritextAnchor, type RichTextItemId, type RichTextState } from "../types.js";
import { getItemIdAtVisibleOffset, getRichTextVisibleLength, resolveAnchorToVisibleOffset } from "../yata-peritext.js";

/** Default 1-byte sequenced key for live cursors over `@ts-drp/ephemeral` `wireVersion: 4` (keeps full frame <= 73 B). */
export const RICHTEXT_CURSOR_EPHEMERAL_KEY = "c" as const;

/** Maximum UTF-8 bytes encoded for a compact binary cursor display name so total v4 wire frames stay <= 73 B. */
export const RICHTEXT_CURSOR_MAX_NAME_BYTES = 16 as const;

/** Strict payload byte ceiling keeping steady-state `@ts-drp/ephemeral` `wireVersion: 4` frames (38-41 B envelope) <= 73 B. */
export const RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES = 32 as const;

const CURSOR_WIRE_VERSION_MASK = 0x0f;
const CURSOR_WIRE_VERSION = 0x01;
const FLAG_HAS_SELECTION = 0x10;
const FLAG_HAS_NAME = 0x20;
const FLAG_HAS_ANCHORS = 0x40;

/** Compact wire tag identifying a YATA character on the sender's state (`kind`: 0=docStart, 1=baseChar, 2=activeChar). */
export interface CompactCursorAnchorTag {
	readonly kind: "start" | "base" | "item";
	/** 32-bit FNV-1a author tag (only when `kind === "item"`). */
	readonly authorHash32?: number;
	/** Character sequence number (when `kind === "base"` or `"item"`). */
	readonly seq?: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Decoded live cursor / selection presence payload. */
export interface RichTextCursorPresence {
	readonly epoch: number;
	readonly anchor: number;
	readonly head: number;
	/** Hex RGB string `#rrggbb`. */
	readonly color: string;
	/** Optional short display name (encoded up to 16 UTF-8 bytes). */
	readonly name: string;
	/** Optional sender-side compact YATA anchor tag for `anchor` (survives concurrent receiver inserts before cursor!). */
	readonly anchorTag?: CompactCursorAnchorTag;
	/** Optional sender-side compact YATA anchor tag for `head`. */
	readonly headTag?: CompactCursorAnchorTag;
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
	publish(
		input: Readonly<{
			class: "reliable-unordered" | "unreliable-sequenced" | "unreliable-unordered";
			key: string | null;
			payload: Uint8Array;
		}>
	): Promise<boolean>;
	subscribe(
		listener: (
			frame: Readonly<{
				sender: string;
				class: "reliable-unordered" | "unreliable-sequenced" | "unreliable-unordered";
				key: string | null;
				payload: Uint8Array;
				sequence?: number;
			}>
		) => void
	): () => void;
}

function fnv1a32(text: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash;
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
		const byte = buf[pos];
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

function anchorTagByteLength(tag: CompactCursorAnchorTag): number {
	if (tag.kind === "start") return 1;
	if (tag.kind === "base") return 1 + varUintLen(tag.seq ?? 0);
	return 1 + 4 + varUintLen(tag.seq ?? 0);
}

function writeAnchorTag(buf: Uint8Array, offset: number, tag: CompactCursorAnchorTag): number {
	let pos = offset;
	if (tag.kind === "start") {
		buf[pos++] = 0;
		return pos;
	}
	if (tag.kind === "base") {
		buf[pos++] = 1;
		return writeVarUint(buf, pos, tag.seq ?? 0);
	}
	buf[pos++] = 2;
	const h = (tag.authorHash32 ?? 0) >>> 0;
	buf[pos++] = (h >>> 24) & 0xff;
	buf[pos++] = (h >>> 16) & 0xff;
	buf[pos++] = (h >>> 8) & 0xff;
	buf[pos++] = h & 0xff;
	return writeVarUint(buf, pos, tag.seq ?? 0);
}

function readAnchorTag(buf: Uint8Array, offset: number): Readonly<{ tag: CompactCursorAnchorTag; nextOffset: number }> {
	if (offset >= buf.byteLength) throw new TypeError("truncated cursor anchor tag");
	const kindByte = buf[offset];
	let pos = offset + 1;
	if (kindByte === 0) {
		return { tag: Object.freeze({ kind: "start" as const }), nextOffset: pos };
	}
	if (kindByte === 1) {
		const seqRes = readVarUint(buf, pos);
		return { tag: Object.freeze({ kind: "base" as const, seq: seqRes.value }), nextOffset: seqRes.nextOffset };
	}
	if (kindByte === 2) {
		if (pos + 4 > buf.byteLength) throw new TypeError("truncated cursor authorHash32");
		const authorHash32 = ((buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3]) >>> 0;
		pos += 4;
		const seqRes = readVarUint(buf, pos);
		return {
			tag: Object.freeze({ kind: "item" as const, authorHash32, seq: seqRes.value }),
			nextOffset: seqRes.nextOffset,
		};
	}
	throw new TypeError("invalid cursor anchor tag kind");
}

function parseHexRgb(color: string): readonly [number, number, number] {
	if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}$/u.test(color)) {
		throw new TypeError("cursor color must be #rrggbb");
	}
	return [parseInt(color.slice(1, 3), 16), parseInt(color.slice(3, 5), 16), parseInt(color.slice(5, 7), 16)] as const;
}

function formatHexRgb(r: number, g: number, b: number): string {
	return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/** Truncate a UTF-8 byte sequence cleanly on a valid UTF-8 codepoint boundary <= maxBytes. */
function encodeBoundedUtf8Name(name: string, maxBytes: number): Uint8Array {
	const raw = textEncoder.encode(name);
	if (raw.byteLength <= maxBytes) return raw;
	let cut = maxBytes;
	while (cut > 0 && (raw[cut] & 0xc0) === 0x80) {
		cut -= 1;
	}
	return raw.subarray(0, cut);
}

/** Build a compact sender-side anchor tag for visible offset `offset` on `state`. */
export function buildCompactCursorAnchorTag(state: RichTextState, offset: number): CompactCursorAnchorTag {
	const visLen = getRichTextVisibleLength(state);
	const clamped = Math.max(0, Math.min(offset, visLen));
	if (clamped === 0) return Object.freeze({ kind: "start" as const });
	const itemId = getItemIdAtVisibleOffset(state, clamped - 1);
	if (itemId === null) return Object.freeze({ kind: "start" as const });
	if (itemId[0] === "") {
		return Object.freeze({ kind: "base" as const, seq: itemId[1] });
	}
	return Object.freeze({ kind: "item" as const, authorHash32: fnv1a32(itemId[0]), seq: itemId[1] });
}

/** Resolve a sender-side `CompactCursorAnchorTag` against a receiver's `RichTextState`. */
export function resolveCompactAnchorTagToPeritextAnchor(
	state: RichTextState,
	tag: CompactCursorAnchorTag
): PeritextAnchor | null {
	if (tag.kind === "start") {
		return Object.freeze({ side: "start" as const, itemId: null });
	}
	const seq = tag.seq ?? 0;
	if (tag.kind === "base") {
		if (seq >= state.base.text.length) return null;
		return Object.freeze({ side: "after" as const, itemId: Object.freeze(["", seq] as const) });
	}
	const targetHash = tag.authorHash32 ?? 0;
	// Match against active runs in `state` by 32-bit FNV-1a author hash and seq range.
	for (let i = 0; i < state.runs.length; i += 1) {
		const run = state.runs[i];
		if (run.id[0] === "") continue;
		if (seq >= run.id[1] && seq < run.id[1] + run.len && fnv1a32(run.id[0]) === targetHash) {
			return Object.freeze({ side: "after" as const, itemId: Object.freeze([run.id[0], seq] as const) });
		}
	}
	return null;
}

/**
 * Encode a compact binary cursor/selection payload strictly <= 32 B so full `@ts-drp/ephemeral` `wireVersion: 4` frames stay <= 73 B!
 */
export function encodeRichTextCursorPayload(cursor: RichTextCursorPresence): Uint8Array {
	if (!Number.isSafeInteger(cursor.epoch) || cursor.epoch < 0) throw new TypeError("invalid cursor epoch");
	if (!Number.isSafeInteger(cursor.anchor) || cursor.anchor < 0) throw new TypeError("invalid cursor anchor");
	if (!Number.isSafeInteger(cursor.head) || cursor.head < 0) throw new TypeError("invalid cursor head");
	const [r, g, b] = parseHexRgb(cursor.color);
	const hasSelection = cursor.head !== cursor.anchor;
	const hasCompleteAnchors = cursor.anchorTag !== undefined && (!hasSelection || cursor.headTag !== undefined);
	const headTag = cursor.headTag;
	if (hasCompleteAnchors && hasSelection && headTag === undefined) throw new TypeError("invalid selection head");

	const baseBytes =
		1 + varUintLen(cursor.epoch) + varUintLen(cursor.anchor) + (hasSelection ? varUintLen(cursor.head) : 0) + 3;
	const rawAnchorsBytes = hasCompleteAnchors
		? anchorTagByteLength(cursor.anchorTag) + (hasSelection && headTag !== undefined ? anchorTagByteLength(headTag) : 0)
		: 0;
	const hasAnchors = hasCompleteAnchors && baseBytes + rawAnchorsBytes <= RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES;
	const anchorsBytes = hasAnchors ? rawAnchorsBytes : 0;
	const remainingForName = RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES - baseBytes - anchorsBytes;
	const maxNameBytes = remainingForName >= 2 ? Math.min(RICHTEXT_CURSOR_MAX_NAME_BYTES, remainingForName - 1) : 0;
	const nameBytes =
		cursor.name.length > 0 && maxNameBytes > 0 ? encodeBoundedUtf8Name(cursor.name, maxNameBytes) : new Uint8Array(0);
	const hasName = nameBytes.byteLength > 0;

	let flags = CURSOR_WIRE_VERSION;
	if (hasSelection) flags |= FLAG_HAS_SELECTION;
	if (hasName) flags |= FLAG_HAS_NAME;
	if (hasAnchors) flags |= FLAG_HAS_ANCHORS;

	const totalLen = baseBytes + (hasName ? 1 + nameBytes.byteLength : 0) + anchorsBytes;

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
		pos += nameBytes.byteLength;
	}
	if (hasAnchors) {
		pos = writeAnchorTag(out, pos, cursor.anchorTag);
		if (hasSelection && headTag !== undefined) {
			pos = writeAnchorTag(out, pos, headTag);
		}
	}
	return out;
}

/** Decode a compact binary cursor/selection payload produced by `encodeRichTextCursorPayload`. */
export function decodeRichTextCursorPayload(bytes: Uint8Array): RichTextCursorPresence {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength < 6) {
		throw new TypeError("invalid cursor payload length");
	}
	const flags = bytes[0];
	if ((flags & CURSOR_WIRE_VERSION_MASK) !== CURSOR_WIRE_VERSION) {
		throw new TypeError("unsupported cursor payload version");
	}
	const hasSelection = (flags & FLAG_HAS_SELECTION) !== 0;
	const hasName = (flags & FLAG_HAS_NAME) !== 0;
	const hasAnchors = (flags & FLAG_HAS_ANCHORS) !== 0;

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
	const color = formatHexRgb(bytes[pos], bytes[pos + 1], bytes[pos + 2]);
	pos += 3;

	let name = "";
	if (hasName) {
		if (pos >= bytes.byteLength) throw new TypeError("truncated cursor name length");
		const nameLen = bytes[pos++];
		if (nameLen > RICHTEXT_CURSOR_MAX_NAME_BYTES || pos + nameLen > bytes.byteLength) {
			throw new TypeError("invalid cursor name bounds");
		}
		name = textDecoder.decode(bytes.subarray(pos, pos + nameLen));
		pos += nameLen;
	}

	let anchorTag: CompactCursorAnchorTag | undefined;
	let headTag: CompactCursorAnchorTag | undefined;
	if (hasAnchors) {
		const aRes = readAnchorTag(bytes, pos);
		anchorTag = aRes.tag;
		pos = aRes.nextOffset;
		if (hasSelection) {
			const hRes = readAnchorTag(bytes, pos);
			headTag = hRes.tag;
			pos = hRes.nextOffset;
		} else {
			headTag = anchorTag;
		}
	}

	if (pos !== bytes.byteLength) {
		throw new TypeError("trailing bytes in cursor payload");
	}

	return Object.freeze({
		epoch: epochRes.value,
		anchor: anchorRes.value,
		head,
		color,
		name,
		...(anchorTag !== undefined ? { anchorTag } : {}),
		...(headTag !== undefined ? { headTag } : {}),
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

export function hasRelativeAnchorInState(state: RichTextState, anchor: PeritextAnchor): boolean {
	if (anchor.side === "start" || anchor.side === "end" || anchor.itemId === null) return true;
	const [author, seq] = anchor.itemId;
	if (author === "") return seq >= 0 && seq < state.base.text.length;
	for (let i = 0; i < state.runs.length; i += 1) {
		const run = state.runs[i];
		if (run.id[0] === author && seq >= run.id[1] && seq < run.id[1] + run.len) return true;
	}
	return false;
}

/**
 * Resolve a `RichTextRelativeCursor` back to visible `{ anchor, head }` offsets on `state`.
 * Uses exact YATA anchor resolution within the same epoch when the referenced item exists,
 * and deterministic clamped fallback when an item has not yet arrived or across epoch rollovers.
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
	const anchor = hasRelativeAnchorInState(state, rel.anchor)
		? resolveAnchorToVisibleOffset(state, rel.anchor)
		: rel.anchorFallbackOffset;
	const head = hasRelativeAnchorInState(state, rel.head)
		? resolveAnchorToVisibleOffset(state, rel.head)
		: rel.headFallbackOffset;
	return Object.freeze({
		anchor: Math.max(0, Math.min(anchor, visLen)),
		head: Math.max(0, Math.min(head, visLen)),
	});
}

export interface RemotePeerCursor extends RichTextCursorPresence {
	readonly sender: string;
	readonly resolvedAnchor: number;
	readonly resolvedHead: number;
}

export interface RichTextEphemeralCursorSync {
	publishCursor(state: RichTextState, anchor: number, head: number): Promise<boolean>;
	getPeerCursors(state: RichTextState): ReadonlyMap<string, RemotePeerCursor>;
	removePeer(sender: string): void;
	close(): void;
}

function resolveIncomingPresence(
	state: RichTextState,
	presence: RichTextCursorPresence
): Readonly<{ anchor: number; head: number }> {
	const visLen = getRichTextVisibleLength(state);
	if (presence.epoch !== state.epoch) {
		return Object.freeze({
			anchor: Math.max(0, Math.min(presence.anchor, visLen)),
			head: Math.max(0, Math.min(presence.head, visLen)),
		});
	}
	const anchorItem =
		presence.anchorTag !== undefined ? resolveCompactAnchorTagToPeritextAnchor(state, presence.anchorTag) : null;
	const headTag = presence.headTag ?? presence.anchorTag;
	const headItem = headTag !== undefined ? resolveCompactAnchorTagToPeritextAnchor(state, headTag) : null;
	return Object.freeze({
		anchor:
			anchorItem !== null
				? Math.max(0, Math.min(resolveAnchorToVisibleOffset(state, anchorItem), visLen))
				: Math.max(0, Math.min(presence.anchor, visLen)),
		head:
			headItem !== null
				? Math.max(0, Math.min(resolveAnchorToVisibleOffset(state, headItem), visLen))
				: Math.max(0, Math.min(presence.head, visLen)),
	});
}

/**
 * Create a live cursor/selection sync binding over `@ts-drp/ephemeral` `wireVersion: 4`.
 * Encodes sender-side compact YATA anchor tags so remote cursors resolve against the exact sender character
 * even when the receiver has already inserted text before the sender's selection!
 */
export function createRichTextEphemeralCursorSync(
	channel: RichTextEphemeralChannelLike,
	options: Readonly<{
		color: string;
		name: string;
		getState(): RichTextState;
		key?: string;
		onRemoteCursor?(cursor: RemotePeerCursor): void;
	}>
): RichTextEphemeralCursorSync {
	const key = options.key ?? RICHTEXT_CURSOR_EPHEMERAL_KEY;
	let closed = false;
	const peerCursors = new Map<string, RichTextCursorPresence>();

	const unsubscribe = channel.subscribe((frame) => {
		if (closed || frame.class !== "unreliable-sequenced" || frame.key !== key) return;
		let decoded: RichTextCursorPresence;
		try {
			decoded = decodeRichTextCursorPayload(frame.payload);
		} catch {
			return;
		}
		peerCursors.set(frame.sender, decoded);
		const currentState = options.getState();
		const resolved = resolveIncomingPresence(currentState, decoded);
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
			if (closed) return false;
			const visLen = getRichTextVisibleLength(state);
			const clampedAnchor = Math.max(0, Math.min(anchor, visLen));
			const clampedHead = Math.max(0, Math.min(head, visLen));
			const payload = encodeRichTextCursorPayload({
				epoch: state.epoch,
				anchor: clampedAnchor,
				head: clampedHead,
				color: options.color,
				name: options.name,
				anchorTag: buildCompactCursorAnchorTag(state, clampedAnchor),
				headTag: buildCompactCursorAnchorTag(state, clampedHead),
			});
			return channel.publish({
				class: "unreliable-sequenced",
				key,
				payload,
			});
		},
		getPeerCursors(state: RichTextState): ReadonlyMap<string, RemotePeerCursor> {
			const result = new Map<string, RemotePeerCursor>();
			for (const [sender, presence] of peerCursors.entries()) {
				const resolved = resolveIncomingPresence(state, presence);
				result.set(
					sender,
					Object.freeze({
						...presence,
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
			if (closed) return;
			closed = true;
			unsubscribe();
			peerCursors.clear();
		},
	};
}
