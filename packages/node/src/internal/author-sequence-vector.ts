import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, concatBytes, hexToBytes } from "@noble/hashes/utils";

const TEXT_ENCODER = new TextEncoder();
const LOWER_HEX_DIGEST = /^[0-9a-f]{64}$/u;
const SV_DIGEST_FP_DOMAIN = TEXT_ENCODER.encode("ts-drp/sv-v2-entry-fp\u0000");
export const AUTHOR_SV_V2_FINGERPRINT_BYTES = 8 as const;

/** Capability protocol marker for negotiated binary AuthorSequenceVector v2 room-history sync. */
export const DRP_ROOM_HISTORY_SV_V2_PROTOCOL = "/ts-drp/room-history-sv/2.0.0" as const;

/** Custom-message wire prefix for binary AuthorSequenceVector v2 sync requests (`ask` / `reply`). */
export const AUTHOR_SV_V2_PREFIX = TEXT_ENCODER.encode("ts-drp-room-history-sv-v2\u0000");

/** Custom-message wire prefix for windowed binary SV v2 delta vertex batches (16–32 vertices/frame). */
export const AUTHOR_SV_V2_DELTA_PREFIX = TEXT_ENCODER.encode("ts-drp-room-history-delta-v2\u0000");

/** Advisory room-level capability frame prefix advertising SV v2 support on `controlId`. */
export const AUTHOR_SV_V2_CAPABILITY_PREFIX = TEXT_ENCODER.encode("ts-drp-room-history-sv-v2-cap\u0000");

export const AUTHOR_SV_V2_VERSION = 2 as const;
export const AUTHOR_SV_V2_MAX_AUTHORS = 1_024;
export const AUTHOR_SV_V2_MAX_GAP_RANGES = 256;
export const AUTHOR_SV_V2_MAX_FRAME_BYTES = 16_384;
export const AUTHOR_SV_V2_DEFAULT_BATCH_VERTICES = 32;
export const AUTHOR_SV_V2_MAX_BATCH_VERTICES = 32;
export const AUTHOR_SV_V2_DEFAULT_BATCH_BYTES = 131_072;
export const AUTHOR_SV_V2_MAX_BATCH_BYTES = 262_144;

const SV_FLAG_REPLY = 0x10;
const SV_FLAG_HAS_GAPS = 0x20;
const SV_FLAG_HAS_FINGERPRINT = 0x40;
const SV_FLAG_TRUNCATED = 0x80;

const DELTA_FLAG_HAS_MORE = 0x10;
const DELTA_RESERVED_MASK = 0xe0;

export type AuthorSequenceVectorKind = "ask" | "reply";

/** Contiguous half-open missing sequence range `[startSeq, startSeq + length)` below `highSeqs[authorIndex]`. */
export interface AuthorSequenceGapRange {
	readonly authorIndex: number;
	readonly startSeq: number;
	readonly length: number;
}

/**
 * Compact binary Yjs-style AuthorSequenceVector bound to a room's `epochAnchorDigest`.
 * Purely advisory transport filter: receiving an SV never mutates or bypasses authenticated admission.
 */
export interface AuthorSequenceVector {
	readonly version: typeof AUTHOR_SV_V2_VERSION;
	readonly kind: AuthorSequenceVectorKind;
	readonly epochAnchorDigest: string;
	readonly highSeqs: readonly number[];
	readonly gaps: readonly AuthorSequenceGapRange[];
	/**
	 * Optional 8-byte order-independent XOR fingerprint over covered vertex digests.
	 * When both peers cover identical `(author, seq)` sets, a fingerprint mismatch triggers
	 * automatic exact-digest fallback to surface cross-peer equivocation/divergence.
	 */
	readonly coveredDigestFingerprint?: Uint8Array | undefined;
	/**
	 * True when gap-range budget clamping omitted additional holdings above `highSeqs`,
	 * signaling responders to always ask back so bidirectional convergence is preserved.
	 */
	readonly truncated?: boolean | undefined;
}

/** Local retained vertex metadata used purely for advisory SV v2 delta filtering. */
export interface AuthorSvVertexEntry {
	readonly digest: string;
	readonly author: string;
	readonly authorSequence: number;
	readonly envelopeBytes: Uint8Array;
}

/** One windowed delta batch (16–32 vertices within a bounded byte budget). */
export interface AuthorSvDeltaBatch {
	readonly version: typeof AUTHOR_SV_V2_VERSION;
	readonly epochAnchorDigest: string;
	readonly batchIndex: number;
	readonly hasMore: boolean;
	readonly envelopes: readonly Uint8Array[];
}

export type AuthorSvFallbackReason =
	| "anchor-mismatch"
	| "equivocation-detected"
	| "unknown-author-index"
	| "invalid-author-order";

export type AuthorSvDiffResult =
	| Readonly<{
			mode: "fallback-exact";
			reason: AuthorSvFallbackReason;
			missingVertices: readonly [];
			batches: readonly [];
			remoteAhead: boolean;
	  }>
	| Readonly<{
			mode: "delta";
			missingVertices: readonly AuthorSvVertexEntry[];
			batches: readonly AuthorSvDeltaBatch[];
			remoteAhead: boolean;
			/** Optional originating-plane cancellation signal; aborts immediately on epoch rollover or plane retirement. */
			signal?: AbortSignal | undefined;
			/** Optional idempotent cleanup hook to release egress byte-budget and joined-work reservations once batches finish sending. */
			release?: (() => void) | undefined;
	  }>;

function isSafeNonNegInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && LOWER_HEX_DIGEST.test(value);
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
	if (bytes.byteLength < prefix.byteLength) return false;
	for (let i = 0; i < prefix.byteLength; i++) {
		if (bytes[i] !== prefix[i]) return false;
	}
	return true;
}

/** Encodes a non-negative safe integer in canonical minimal unsigned LEB128. */
function pushVarUint(out: number[], value: number): void {
	if (!isSafeNonNegInt(value)) {
		throw new RangeError(`varuint out of safe non-negative integer range: ${String(value)}`);
	}
	let remaining = value;
	while (remaining >= 0x80) {
		out.push(remaining % 0x80 | 0x80);
		remaining = Math.floor(remaining / 128);
	}
	out.push(remaining);
}

/**
 * Decodes a canonical minimal unsigned LEB128 varint (up to `Number.MAX_SAFE_INTEGER`).
 * Returns `null` on truncation, overflow, or overlong non-canonical encoding.
 */
function readVarUint(bytes: Uint8Array, startOffset: number): Readonly<{ value: number; nextOffset: number }> | null {
	let offset = startOffset;
	let value = 0;
	let multiplier = 1;
	for (let byteIndex = 0; byteIndex < 8; byteIndex++) {
		if (offset >= bytes.byteLength) return null;
		const byte = bytes[offset++] as number;
		const lowBits = byte & 0x7f;
		const hasMore = (byte & 0x80) !== 0;
		if (byteIndex === 7 && (hasMore || lowBits > 0x0f)) {
			// Exceeds Number.MAX_SAFE_INTEGER (2^53 - 1).
			return null;
		}
		if (!hasMore && byteIndex > 0 && lowBits === 0) {
			// Non-minimal / overlong LEB128 encoding is rejected.
			return null;
		}
		value += lowBits * multiplier;
		if (!hasMore) {
			return { value, nextOffset: offset };
		}
		multiplier *= 128;
	}
	return null;
}

function validateCanonicalAuthors(authors: readonly string[]): boolean {
	if (authors.length > AUTHOR_SV_V2_MAX_AUTHORS) return false;
	for (let i = 0; i < authors.length; i++) {
		const author = authors[i];
		if (typeof author !== "string" || author.length === 0) return false;
		if (i > 0 && (authors[i - 1] as string) >= author) return false;
	}
	return true;
}

function trimTrailingZeros(values: readonly number[]): number[] {
	let end = values.length;
	while (end > 0 && values[end - 1] === 0) end--;
	return values.slice(0, end);
}

// A live registration owns frozen author identities and an immutable ACL. Its graph
// grows by one published hash, identity and revision per admission, or is replaced.
interface AuthorSvGraph {
	readonly graphVersion: number;
	readonly index: { readonly size: number; publishedSince(position: number): readonly string[] };
	readonly closeAuthors: ReadonlyMap<string, unknown>;
	readonly quarantinedDigests: ReadonlySet<string>;
}

// Avoid indexing tiny histories. The upper bound caps packed hashes at 32 KiB
// and the offset map at 4,096 existing local digest keys per active registration.
const MAX_SV_MEMO_ROWS = 4096;

/**
 * One local summary and the first eight bytes of each requested digest hash.
 * No remote input, envelopes, storage results or eligibility decisions are retained.
 */
export class AuthorSvMemo {
	static readonly #memos = new WeakMap<AuthorSvGraph, AuthorSvMemo | null>();
	readonly #anchor: string;
	readonly #authors: readonly string[];
	readonly #index: AuthorSvGraph["index"];
	readonly #identities: AuthorSvGraph["closeAuthors"];
	readonly #quarantine: AuthorSvGraph["quarantinedDigests"];
	#version: number;
	#size: number;
	#summary: AuthorSequenceVector | undefined;
	readonly #offsets = new Map<string, number>();
	#bytes: Uint8Array;

	private constructor(graph: AuthorSvGraph, anchor: string, authors: readonly string[]) {
		this.#anchor = anchor;
		this.#authors = authors;
		this.#index = graph.index;
		this.#identities = graph.closeAuthors;
		this.#quarantine = graph.quarantinedDigests;
		this.#version = graph.graphVersion;
		this.#size = graph.index.size;
		this.#bytes = new Uint8Array(graph.closeAuthors.size * AUTHOR_SV_V2_FINGERPRINT_BYTES);
	}

	/**
	 * Release the advisory metadata even if a retired handle remains reachable.
	 * @param graph - The registration being retired.
	 */
	static retire(graph: AuthorSvGraph): void {
		AuthorSvMemo.#memos.delete(graph);
	}

	/**
	 * Select a memo only after the live owner's eligibility checks.
	 * @param graph - Registration owning the local graph.
	 * @param anchor - Current epoch anchor digest.
	 * @param authors - Frozen ACL order for this epoch.
	 * @returns The active memo, or undefined for a cold or ineligible registration.
	 */
	static current(graph: AuthorSvGraph, anchor: string, authors: readonly string[]): AuthorSvMemo | undefined {
		const rows = graph.closeAuthors.size;
		if (
			rows < 8 ||
			rows > MAX_SV_MEMO_ROWS ||
			graph.quarantinedDigests.size !== 0 ||
			!Number.isSafeInteger(graph.graphVersion) ||
			graph.graphVersion !== rows ||
			!Object.isFrozen(authors)
		) {
			AuthorSvMemo.#memos.delete(graph);
			return undefined;
		}
		const memo = AuthorSvMemo.#memos.get(graph);
		if (memo === undefined) {
			// A one-off request pays for no digest index. Promote only on reuse.
			AuthorSvMemo.#memos.set(graph, null);
			return undefined;
		}
		if (
			memo !== null &&
			memo.#anchor === anchor &&
			memo.#authors === authors &&
			memo.#index === graph.index &&
			memo.#identities === graph.closeAuthors &&
			memo.#quarantine === graph.quarantinedDigests
		) {
			if (memo.#version === graph.graphVersion && memo.#size === graph.index.size) return memo;
			const delta = graph.graphVersion - memo.#version;
			// Only proven append-only growth can carry digest contributions forward.
			// Even then the summary must be rebuilt (a gap can close or become clamped).
			if (delta >= 1 && graph.index.size - memo.#size === delta && memo.#offsets.size + delta <= MAX_SV_MEMO_ROWS) {
				const published = graph.index.publishedSince(memo.#size);
				if (published.length === delta && AuthorSvMemo.#canCarryForward(published, graph.closeAuthors, memo.#offsets)) {
					memo.#summary = undefined;
					memo.#version = graph.graphVersion;
					memo.#size = graph.index.size;
					return memo;
				}
			}
		}
		const fresh = new AuthorSvMemo(graph, anchor, authors);
		AuthorSvMemo.#memos.set(graph, fresh);
		return fresh;
	}

	static #canCarryForward(
		published: readonly string[],
		identities: AuthorSvGraph["closeAuthors"],
		offsets: ReadonlyMap<string, number>
	): boolean {
		if (published.length === 1) {
			const digest = published[0] as string;
			return identities.has(digest) && !offsets.has(digest);
		}
		const seen = new Set<string>();
		for (const digest of published) {
			if (!identities.has(digest) || offsets.has(digest) || seen.has(digest)) return false;
			seen.add(digest);
		}
		return true;
	}

	/**
	 * The builder freezes all arrays and gap records. Only the fingerprint needs a detached copy.
	 * @param kind - Requested vector direction.
	 * @param build - Constructs a summary for the current graph revision.
	 * @returns A detached vector, or undefined if the builder declined.
	 */
	read(
		kind: AuthorSequenceVectorKind,
		build: () => AuthorSequenceVector | undefined
	): AuthorSequenceVector | undefined {
		if (kind !== "ask" && kind !== "reply") return build();
		this.#summary ??= build();
		const summary = this.#summary;
		if (summary === undefined) return undefined;
		const { coveredDigestFingerprint, ...rest } = summary;
		return Object.freeze({
			...rest,
			kind,
			...(coveredDigestFingerprint === undefined ? {} : { coveredDigestFingerprint: coveredDigestFingerprint.slice() }),
		});
	}

	/**
	 * The planner already deduplicates the covered set. Hash only on the first local use.
	 * @param digests - Distinct covered vertex digests.
	 * @returns A fresh eight-byte XOR fingerprint.
	 */
	fingerprint(digests: ReadonlySet<string>): Uint8Array {
		const width = AUTHOR_SV_V2_FINGERPRINT_BYTES;
		const out = new Uint8Array(width);
		const offsets = this.#offsets;
		let bytes = this.#bytes;
		for (const digest of digests) {
			let offset = offsets.get(digest);
			if (offset === undefined) {
				if (!isDigest(digest)) continue;
				const part = digestContribution(digest);
				if (offsets.size >= MAX_SV_MEMO_ROWS || !this.#identities.has(digest)) {
					for (let i = 0; i < width; i++) out[i] ^= part[i];
					continue;
				}
				offset = offsets.size * width;
				if (offset === bytes.length) {
					const grown = new Uint8Array(Math.min(MAX_SV_MEMO_ROWS * width, offset * 2));
					grown.set(bytes);
					this.#bytes = grown;
					bytes = grown;
				}
				for (let i = 0; i < width; i++) bytes[offset + i] = part[i];
				offsets.set(digest, offset);
			}
			for (let i = 0; i < width; i++) out[i] ^= bytes[offset + i];
		}
		return out;
	}
}

function digestContribution(digest: string): Uint8Array {
	return sha256(concatBytes(SV_DIGEST_FP_DOMAIN, hexToBytes(digest)));
}

/**
 * Computes an order-independent 8-byte XOR fingerprint over a deduplicated set of covered vertex digests.
 * Used as a compact cross-peer equivocation detector when two peers report identical `(author, seq)` coverage.
 * @param digests - Covered digests, possibly repeated.
 * @returns A fresh eight-byte XOR fingerprint.
 */
export function computeCoveredDigestFingerprint(digests: Iterable<string>): Uint8Array {
	const fp = new Uint8Array(AUTHOR_SV_V2_FINGERPRINT_BYTES);
	const seen = new Set<string>();
	for (const digest of digests) {
		if (!isDigest(digest) || seen.has(digest)) continue;
		seen.add(digest);
		const hashed = digestContribution(digest);
		for (let i = 0; i < AUTHOR_SV_V2_FINGERPRINT_BYTES; i++) {
			fp[i] = (fp[i] as number) ^ (hashed[i] as number);
		}
	}
	return fp;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let i = 0; i < left.byteLength; i++) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

/**
 * Builds a canonical `AuthorSequenceVector` from an honest peer's admitted sequences per ACL author.
 *
 * Completeness invariant (proved in `packages/node/formal/binary-author-sv-sync.qnt`):
 * Every sequence NOT held by the peer is guaranteed to satisfy `seq >= highSeqs[i]` OR lie inside
 * a reported `gaps` range. If total gaps would exceed `maxGapRanges`, affected authors clamp their
 * `highSeqs[i]` down to the start of the first unrepresented hole so no missing vertex is ever dropped.
 * @param input - Local epoch, ACL, sequence coverage and gap budget.
 * @param memo - Optional local digest contributions for the current graph.
 * @returns A frozen sequence vector with a detached fingerprint when available.
 */
export function buildAuthorSequenceVector(
	input: Readonly<{
		epochAnchorDigest: string;
		authors: readonly string[];
		heldSequencesByAuthor: ReadonlyMap<string, Iterable<number>>;
		/** Optional digests of the exact covered vertices to attach an 8-byte cross-peer equivocation fingerprint. */
		coveredDigests?: Iterable<string> | undefined;
		/**
		 * Optional `(author, authorSequence, digest)` tuples; when provided, computes `coveredDigestFingerprint`
		 * over ONLY the exact clamped covered set `(seq < highSeqs[i] && !inGap)`, preserving digest parity
		 * even when gap clamping sets `truncated: true`.
		 */
		heldVertices?: readonly Readonly<{ author: string; authorSequence: number; digest: string }>[] | undefined;
		kind?: AuthorSequenceVectorKind;
		maxGapRanges?: number;
	}>,
	memo?: AuthorSvMemo
): AuthorSequenceVector {
	if (!isDigest(input.epochAnchorDigest)) {
		throw new TypeError("epochAnchorDigest must be a 64-hex SHA-256 digest");
	}
	if (!validateCanonicalAuthors(input.authors)) {
		throw new TypeError("authors must be strictly sorted unique non-empty identifiers within AUTHOR_SV_V2_MAX_AUTHORS");
	}
	const kind = input.kind ?? "ask";
	if (kind !== "ask" && kind !== "reply") {
		throw new TypeError("kind must be 'ask' or 'reply'");
	}
	const maxGapRanges = input.maxGapRanges ?? AUTHOR_SV_V2_MAX_GAP_RANGES;
	if (!isSafeNonNegInt(maxGapRanges) || maxGapRanges > AUTHOR_SV_V2_MAX_GAP_RANGES) {
		throw new RangeError(`maxGapRanges must be within 0..${AUTHOR_SV_V2_MAX_GAP_RANGES}`);
	}

	const rawHighSeqs = new Array<number>(input.authors.length).fill(0);
	const gaps: AuthorSequenceGapRange[] = [];
	let anyClamped = false;

	for (let authorIndex = 0; authorIndex < input.authors.length; authorIndex++) {
		const author = input.authors[authorIndex] as string;
		const iter = input.heldSequencesByAuthor.get(author);
		if (iter === undefined) continue;
		const uniqueSeqs = new Set<number>();
		for (const seq of iter) {
			if (!isSafeNonNegInt(seq)) {
				throw new RangeError(`invalid authorSequence ${String(seq)} for author ${author}`);
			}
			uniqueSeqs.add(seq);
		}
		if (uniqueSeqs.size === 0) continue;
		const sorted = [...uniqueSeqs].sort((a, b) => a - b);

		let expected = 0;
		let highSeq = 0;
		const authorGaps: AuthorSequenceGapRange[] = [];
		let clamped = false;

		for (const seq of sorted) {
			if (seq === Number.MAX_SAFE_INTEGER) {
				// Exclusive upper bound `seq + 1` is not a safe integer; clamp representable coverage
				// to `expected` and mark the vector truncated so responders still reconcile it cleanly.
				highSeq = expected;
				clamped = true;
				anyClamped = true;
				break;
			}
			if (seq > expected) {
				if (gaps.length + authorGaps.length < maxGapRanges) {
					authorGaps.push(
						Object.freeze({
							authorIndex,
							startSeq: expected,
							length: seq - expected,
						})
					);
				} else {
					// Conservatively clamp highSeq to `expected` so every missing sequence >= expected is offered,
					// and mark the vector truncated so responders still ask back for holdings above `expected`.
					highSeq = expected;
					clamped = true;
					anyClamped = true;
					break;
				}
			}
			expected = seq + 1;
		}
		if (!clamped) {
			highSeq = expected;
		}
		rawHighSeqs[authorIndex] = highSeq;
		for (const gap of authorGaps) {
			if (gap.startSeq + gap.length <= highSeq) {
				gaps.push(gap);
			}
		}
	}

	const highSeqs = trimTrailingZeros(rawHighSeqs);
	let coveredDigestFingerprint: Uint8Array | undefined;
	if (input.heldVertices !== undefined) {
		const authorIndexByName = new Map<string, number>();
		for (let i = 0; i < input.authors.length; i++) authorIndexByName.set(input.authors[i] as string, i);
		const gapsByAuthor = new Map<number, AuthorSequenceGapRange[]>();
		for (const gap of gaps) {
			let list = gapsByAuthor.get(gap.authorIndex);
			if (list === undefined) {
				list = [];
				gapsByAuthor.set(gap.authorIndex, list);
			}
			list.push(gap);
		}
		const exactCoveredDigests: string[] = [];
		for (const v of input.heldVertices) {
			const idx = authorIndexByName.get(v.author);
			if (idx === undefined) continue;
			const high = idx < highSeqs.length ? (highSeqs[idx] as number) : 0;
			if (v.authorSequence >= high) continue;
			const authorGaps = gapsByAuthor.get(idx);
			if (authorGaps !== undefined && sequenceInGaps(authorGaps, v.authorSequence)) continue;
			exactCoveredDigests.push(v.digest);
		}
		coveredDigestFingerprint =
			memo === undefined
				? computeCoveredDigestFingerprint(exactCoveredDigests)
				: memo.fingerprint(new Set(exactCoveredDigests));
	} else if (!anyClamped && input.coveredDigests !== undefined) {
		coveredDigestFingerprint = computeCoveredDigestFingerprint(input.coveredDigests);
	}
	return Object.freeze({
		version: AUTHOR_SV_V2_VERSION,
		kind,
		epochAnchorDigest: input.epochAnchorDigest,
		highSeqs: Object.freeze(highSeqs),
		gaps: Object.freeze(gaps),
		...(coveredDigestFingerprint === undefined ? {} : { coveredDigestFingerprint }),
		...(anyClamped ? { truncated: true } : {}),
	});
}

function validateAuthorSequenceVector(sv: AuthorSequenceVector): void {
	if (sv.version !== AUTHOR_SV_V2_VERSION) {
		throw new TypeError("AuthorSequenceVector version must be 2");
	}
	if (sv.kind !== "ask" && sv.kind !== "reply") {
		throw new TypeError("AuthorSequenceVector kind must be 'ask' or 'reply'");
	}
	if (!isDigest(sv.epochAnchorDigest)) {
		throw new TypeError("AuthorSequenceVector epochAnchorDigest is invalid");
	}
	if (!Array.isArray(sv.highSeqs) || sv.highSeqs.length > AUTHOR_SV_V2_MAX_AUTHORS) {
		throw new RangeError("AuthorSequenceVector highSeqs exceeds AUTHOR_SV_V2_MAX_AUTHORS");
	}
	for (const seq of sv.highSeqs) {
		if (!isSafeNonNegInt(seq))
			throw new RangeError("AuthorSequenceVector highSeq entry must be a safe non-negative integer");
	}
	if (sv.highSeqs.length > 0 && sv.highSeqs[sv.highSeqs.length - 1] === 0) {
		throw new TypeError("AuthorSequenceVector highSeqs must not have trailing zeros");
	}
	if (!Array.isArray(sv.gaps) || sv.gaps.length > AUTHOR_SV_V2_MAX_GAP_RANGES) {
		throw new RangeError("AuthorSequenceVector gaps exceeds AUTHOR_SV_V2_MAX_GAP_RANGES");
	}
	let prevAuthor = -1;
	let prevEnd = -1;
	for (const gap of sv.gaps) {
		if (
			!isSafeNonNegInt(gap.authorIndex) ||
			gap.authorIndex >= sv.highSeqs.length ||
			!isSafeNonNegInt(gap.startSeq) ||
			!isSafeNonNegInt(gap.length) ||
			gap.length < 1
		) {
			throw new RangeError("AuthorSequenceVector gap range is malformed");
		}
		const endSeq = gap.startSeq + gap.length;
		const authorHigh = sv.highSeqs[gap.authorIndex] as number;
		if (!Number.isSafeInteger(endSeq) || endSeq > authorHigh) {
			throw new RangeError("AuthorSequenceVector gap range exceeds author highSeq");
		}
		if (gap.authorIndex < prevAuthor || (gap.authorIndex === prevAuthor && gap.startSeq <= prevEnd)) {
			throw new TypeError("AuthorSequenceVector gaps must be strictly sorted, disjoint, and non-adjacent");
		}
		prevAuthor = gap.authorIndex;
		prevEnd = endSeq;
	}
	if (
		sv.coveredDigestFingerprint !== undefined &&
		(!(sv.coveredDigestFingerprint instanceof Uint8Array) ||
			sv.coveredDigestFingerprint.byteLength !== AUTHOR_SV_V2_FINGERPRINT_BYTES)
	) {
		throw new TypeError(
			`AuthorSequenceVector coveredDigestFingerprint must be ${AUTHOR_SV_V2_FINGERPRINT_BYTES} bytes`
		);
	}
}

/**
 * Encodes an `AuthorSequenceVector` into compact binary wire format (`ts-drp-room-history-sv-v2`).
 */
export function encodeAuthorSequenceVector(sv: AuthorSequenceVector): Uint8Array {
	validateAuthorSequenceVector(sv);
	const anchorBytes = hexToBytes(sv.epochAnchorDigest);
	const hasFingerprint = sv.coveredDigestFingerprint !== undefined;
	const flags =
		AUTHOR_SV_V2_VERSION |
		(sv.kind === "reply" ? SV_FLAG_REPLY : 0) |
		(sv.gaps.length > 0 ? SV_FLAG_HAS_GAPS : 0) |
		(hasFingerprint ? SV_FLAG_HAS_FINGERPRINT : 0) |
		(sv.truncated === true ? SV_FLAG_TRUNCATED : 0);

	const body: number[] = [];
	pushVarUint(body, sv.highSeqs.length);
	for (let i = 0; i < sv.highSeqs.length; i++) {
		pushVarUint(body, sv.highSeqs[i] as number);
	}
	if (sv.gaps.length > 0) {
		pushVarUint(body, sv.gaps.length);
		for (const gap of sv.gaps) {
			pushVarUint(body, gap.authorIndex);
			pushVarUint(body, gap.startSeq);
			pushVarUint(body, gap.length);
		}
	}

	const fpBytes = hasFingerprint ? AUTHOR_SV_V2_FINGERPRINT_BYTES : 0;
	const totalBytes = AUTHOR_SV_V2_PREFIX.byteLength + 1 + 32 + body.length + fpBytes;
	if (totalBytes > AUTHOR_SV_V2_MAX_FRAME_BYTES) {
		throw new RangeError(`AuthorSequenceVector frame exceeds ${AUTHOR_SV_V2_MAX_FRAME_BYTES} bytes`);
	}

	const out = new Uint8Array(totalBytes);
	out.set(AUTHOR_SV_V2_PREFIX, 0);
	out[AUTHOR_SV_V2_PREFIX.byteLength] = flags;
	out.set(anchorBytes, AUTHOR_SV_V2_PREFIX.byteLength + 1);
	out.set(body, AUTHOR_SV_V2_PREFIX.byteLength + 33);
	if (sv.coveredDigestFingerprint !== undefined) {
		out.set(sv.coveredDigestFingerprint, AUTHOR_SV_V2_PREFIX.byteLength + 33 + body.length);
	}
	return out;
}

/**
 * Strictly decodes a binary `ts-drp-room-history-sv-v2` frame.
 * Returns `null` on any malformed header, reserved bit, overlong varint, trailing byte,
 * out-of-bounds gap, unsorted/overlapping gap, or size violation.
 */
export function decodeAuthorSequenceVector(data: Uint8Array): AuthorSequenceVector | null {
	if (!(data instanceof Uint8Array)) return null;
	const minBytes = AUTHOR_SV_V2_PREFIX.byteLength + 1 + 32 + 1;
	if (data.byteLength < minBytes || data.byteLength > AUTHOR_SV_V2_MAX_FRAME_BYTES) return null;
	if (!startsWithBytes(data, AUTHOR_SV_V2_PREFIX)) return null;

	const flags = data[AUTHOR_SV_V2_PREFIX.byteLength] as number;
	if ((flags & 0x0f) !== AUTHOR_SV_V2_VERSION) return null;

	const kind: AuthorSequenceVectorKind = (flags & SV_FLAG_REPLY) !== 0 ? "reply" : "ask";
	const hasGaps = (flags & SV_FLAG_HAS_GAPS) !== 0;
	const hasFingerprint = (flags & SV_FLAG_HAS_FINGERPRINT) !== 0;
	const truncated = (flags & SV_FLAG_TRUNCATED) !== 0;

	const anchorStart = AUTHOR_SV_V2_PREFIX.byteLength + 1;
	const epochAnchorDigest = bytesToHex(data.subarray(anchorStart, anchorStart + 32));
	let offset = anchorStart + 32;

	const countRes = readVarUint(data, offset);
	if (countRes === null || countRes.value > AUTHOR_SV_V2_MAX_AUTHORS) return null;
	offset = countRes.nextOffset;

	const highSeqs = new Array<number>(countRes.value);
	for (let i = 0; i < countRes.value; i++) {
		const seqRes = readVarUint(data, offset);
		if (seqRes === null) return null;
		highSeqs[i] = seqRes.value;
		offset = seqRes.nextOffset;
	}
	if (highSeqs.length > 0 && highSeqs[highSeqs.length - 1] === 0) {
		// Reject non-canonical trailing zeros.
		return null;
	}

	const gaps: AuthorSequenceGapRange[] = [];
	if (hasGaps) {
		const gapCountRes = readVarUint(data, offset);
		if (gapCountRes === null || gapCountRes.value < 1 || gapCountRes.value > AUTHOR_SV_V2_MAX_GAP_RANGES) {
			return null;
		}
		offset = gapCountRes.nextOffset;

		let prevAuthor = -1;
		let prevEnd = -1;
		for (let i = 0; i < gapCountRes.value; i++) {
			const authorRes = readVarUint(data, offset);
			if (authorRes === null || authorRes.value >= highSeqs.length) return null;
			offset = authorRes.nextOffset;

			const startRes = readVarUint(data, offset);
			if (startRes === null) return null;
			offset = startRes.nextOffset;

			const lenRes = readVarUint(data, offset);
			if (lenRes === null || lenRes.value < 1) return null;
			offset = lenRes.nextOffset;

			const endSeq = startRes.value + lenRes.value;
			const authorHigh = highSeqs[authorRes.value] as number;
			if (!Number.isSafeInteger(endSeq) || endSeq > authorHigh) return null;
			if (authorRes.value < prevAuthor || (authorRes.value === prevAuthor && startRes.value <= prevEnd)) {
				return null;
			}
			prevAuthor = authorRes.value;
			prevEnd = endSeq;
			gaps.push(
				Object.freeze({
					authorIndex: authorRes.value,
					startSeq: startRes.value,
					length: lenRes.value,
				})
			);
		}
	}

	let coveredDigestFingerprint: Uint8Array | undefined;
	if (hasFingerprint) {
		if (offset + AUTHOR_SV_V2_FINGERPRINT_BYTES > data.byteLength) return null;
		coveredDigestFingerprint = new Uint8Array(data.subarray(offset, offset + AUTHOR_SV_V2_FINGERPRINT_BYTES));
		offset += AUTHOR_SV_V2_FINGERPRINT_BYTES;
	}

	if (offset !== data.byteLength) {
		// Reject trailing garbage bytes.
		return null;
	}

	return Object.freeze({
		version: AUTHOR_SV_V2_VERSION,
		kind,
		epochAnchorDigest,
		highSeqs: Object.freeze(highSeqs),
		gaps: Object.freeze(gaps),
		...(coveredDigestFingerprint === undefined ? {} : { coveredDigestFingerprint }),
		...(truncated ? { truncated: true } : {}),
	});
}

function sequenceInGaps(gaps: readonly AuthorSequenceGapRange[], seq: number): boolean {
	// Binary search over strictly sorted disjoint gaps for a single author.
	let lo = 0;
	let hi = gaps.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const gap = gaps[mid] as AuthorSequenceGapRange;
		if (seq < gap.startSeq) {
			hi = mid - 1;
		} else if (seq >= gap.startSeq + gap.length) {
			lo = mid + 1;
		} else {
			return true;
		}
	}
	return false;
}

/**
 * Checks whether an `AuthorSequenceVector` already covers `(authorIndex, seq)`.
 * Returns `false` if `seq >= highSeq` OR `seq` lies inside a reported gap range.
 */
export function authorSequenceVectorCovers(
	sv: AuthorSequenceVector,
	authorIndex: number,
	seq: number,
	gapsByAuthor?: ReadonlyMap<number, readonly AuthorSequenceGapRange[]>
): boolean {
	if (!isSafeNonNegInt(authorIndex) || !isSafeNonNegInt(seq)) return false;
	const highSeq = authorIndex < sv.highSeqs.length ? (sv.highSeqs[authorIndex] as number) : 0;
	if (seq >= highSeq) return false;
	const authorGaps =
		gapsByAuthor !== undefined ? gapsByAuthor.get(authorIndex) : sv.gaps.filter((g) => g.authorIndex === authorIndex);
	if (authorGaps === undefined || authorGaps.length === 0) return true;
	return !sequenceInGaps(authorGaps, seq);
}

/**
 * Frames missing vertex envelopes into bounded windowed delta batches (`1..32` vertices per batch,
 * strictly within `maxBatchBytes` and hard wire ceiling `AUTHOR_SV_V2_MAX_BATCH_BYTES`).
 */
export function frameAuthorSvDeltaBatches(
	input: Readonly<{
		epochAnchorDigest: string;
		envelopes: readonly Uint8Array[];
		maxVerticesPerBatch?: number;
		maxBatchBytes?: number;
	}>
): readonly AuthorSvDeltaBatch[] {
	if (!isDigest(input.epochAnchorDigest)) {
		throw new TypeError("epochAnchorDigest must be a 64-hex SHA-256 digest");
	}
	const maxVerticesPerBatch = input.maxVerticesPerBatch ?? AUTHOR_SV_V2_DEFAULT_BATCH_VERTICES;
	if (
		!isSafeNonNegInt(maxVerticesPerBatch) ||
		maxVerticesPerBatch < 1 ||
		maxVerticesPerBatch > AUTHOR_SV_V2_MAX_BATCH_VERTICES
	) {
		throw new RangeError(`maxVerticesPerBatch must be within 1..${AUTHOR_SV_V2_MAX_BATCH_VERTICES}`);
	}
	const maxBatchBytes = input.maxBatchBytes ?? AUTHOR_SV_V2_DEFAULT_BATCH_BYTES;
	if (!isSafeNonNegInt(maxBatchBytes) || maxBatchBytes < 128 || maxBatchBytes > AUTHOR_SV_V2_MAX_BATCH_BYTES) {
		throw new RangeError(`maxBatchBytes must be within 128..${AUTHOR_SV_V2_MAX_BATCH_BYTES}`);
	}
	if (input.envelopes.length === 0) return Object.freeze([]);

	// Reserve fixed delta header overhead: prefix (29) + flags (1) + anchor (32) + batchIdx/count varints (~8).
	const headerOverhead = AUTHOR_SV_V2_DELTA_PREFIX.byteLength + 1 + 32 + 8;
	const groups: Uint8Array[][] = [];
	let current: Uint8Array[] = [];
	let currentBytes = headerOverhead;

	for (const envelope of input.envelopes) {
		if (!(envelope instanceof Uint8Array) || envelope.byteLength === 0) {
			throw new TypeError("delta batch envelope must be a non-empty Uint8Array");
		}
		const itemOverhead = envelope.byteLength + 4;
		if (headerOverhead + itemOverhead > maxBatchBytes) {
			throw new RangeError("single vertex envelope exceeds maxBatchBytes");
		}
		if (current.length >= maxVerticesPerBatch || (current.length > 0 && currentBytes + itemOverhead > maxBatchBytes)) {
			groups.push(current);
			current = [];
			currentBytes = headerOverhead;
		}
		current.push(envelope);
		currentBytes += itemOverhead;
	}
	if (current.length > 0) groups.push(current);

	return Object.freeze(
		groups.map((envelopes, batchIndex) =>
			Object.freeze({
				version: AUTHOR_SV_V2_VERSION,
				epochAnchorDigest: input.epochAnchorDigest,
				batchIndex,
				hasMore: batchIndex + 1 < groups.length,
				envelopes: Object.freeze(envelopes),
			})
		)
	);
}

/**
 * Computes the exact delta of local vertices missing from a remote peer's `AuthorSequenceVector`,
 * framing them into windowed 16–32 vertex delta batches, OR triggers automatic fallback to exact
 * digest sync on anchor mismatch, unknown author index, or equivocation/fork detection.
 * @param input - Local vertices, peer coverage and framing limits.
 * @param memo - Optional local digest contributions for the current graph.
 * @returns A delta plan or a request to use exact digest sync.
 */
export function diffAuthorSequenceVector(
	input: Readonly<{
		localAnchorDigest: string;
		localAuthors: readonly string[];
		localVertices: readonly AuthorSvVertexEntry[];
		remoteSv: AuthorSequenceVector;
		equivocatingAuthors?: ReadonlySet<string>;
		maxVerticesPerBatch?: number;
		maxBatchBytes?: number;
	}>,
	memo?: AuthorSvMemo
): AuthorSvDiffResult {
	if (!isDigest(input.localAnchorDigest) || !validateCanonicalAuthors(input.localAuthors)) {
		return Object.freeze({
			mode: "fallback-exact" as const,
			reason: "invalid-author-order" as const,
			missingVertices: Object.freeze([] as const),
			batches: Object.freeze([] as const),
			remoteAhead: false,
		});
	}
	if (input.remoteSv.epochAnchorDigest !== input.localAnchorDigest) {
		return Object.freeze({
			mode: "fallback-exact" as const,
			reason: "anchor-mismatch" as const,
			missingVertices: Object.freeze([] as const),
			batches: Object.freeze([] as const),
			remoteAhead: false,
		});
	}
	if (input.equivocatingAuthors !== undefined && input.equivocatingAuthors.size > 0) {
		return Object.freeze({
			mode: "fallback-exact" as const,
			reason: "equivocation-detected" as const,
			missingVertices: Object.freeze([] as const),
			batches: Object.freeze([] as const),
			remoteAhead: false,
		});
	}
	if (input.remoteSv.highSeqs.length > input.localAuthors.length) {
		return Object.freeze({
			mode: "fallback-exact" as const,
			reason: "unknown-author-index" as const,
			missingVertices: Object.freeze([] as const),
			batches: Object.freeze([] as const),
			remoteAhead: false,
		});
	}

	const authorIndexByName = new Map<string, number>();
	for (let i = 0; i < input.localAuthors.length; i++) {
		authorIndexByName.set(input.localAuthors[i] as string, i);
	}

	const gapsByAuthor = new Map<number, AuthorSequenceGapRange[]>();
	for (const gap of input.remoteSv.gaps) {
		let list = gapsByAuthor.get(gap.authorIndex);
		if (list === undefined) {
			list = [];
			gapsByAuthor.set(gap.authorIndex, list);
		}
		list.push(gap);
	}

	// Detect any local fork/equivocation (two distinct digests for the same author + authorSequence)
	// and compute local sequence holdings per author simultaneously.
	const seenAuthorSeqDigest = new Map<string, string>();
	const seenDigests = new Set<string>();
	const localCoveredByRemoteDigests = new Set<string>();
	const localHeldSeqsByAuthor = new Map<number, Set<number>>();
	const missing: AuthorSvVertexEntry[] = [];

	for (const entry of input.localVertices) {
		const authorIndex = authorIndexByName.get(entry.author);
		if (authorIndex === undefined || !isSafeNonNegInt(entry.authorSequence)) {
			return Object.freeze({
				mode: "fallback-exact" as const,
				reason: "unknown-author-index" as const,
				missingVertices: Object.freeze([] as const),
				batches: Object.freeze([] as const),
				remoteAhead: false,
			});
		}
		const slotKey = `${authorIndex}:${entry.authorSequence}`;
		const existingDigest = seenAuthorSeqDigest.get(slotKey);
		if (existingDigest !== undefined && existingDigest !== entry.digest) {
			return Object.freeze({
				mode: "fallback-exact" as const,
				reason: "equivocation-detected" as const,
				missingVertices: Object.freeze([] as const),
				batches: Object.freeze([] as const),
				remoteAhead: false,
			});
		}
		seenAuthorSeqDigest.set(slotKey, entry.digest);

		let held = localHeldSeqsByAuthor.get(authorIndex);
		if (held === undefined) {
			held = new Set<number>();
			localHeldSeqsByAuthor.set(authorIndex, held);
		}
		held.add(entry.authorSequence);

		if (seenDigests.has(entry.digest)) continue;
		seenDigests.add(entry.digest);

		if (!authorSequenceVectorCovers(input.remoteSv, authorIndex, entry.authorSequence, gapsByAuthor)) {
			missing.push(entry);
		} else {
			localCoveredByRemoteDigests.add(entry.digest);
		}
	}

	// Determine exact set containment: remote is ahead iff remote covers at least one
	// `(authorIndex, seq)` not present in `localHeld`, OR remote truncated holdings above its clamped highSeq.
	// Because `remoteCoveredSet` has exact cardinality `remoteHigh - gapCount`, `remoteCoveredSet ⊆ localHeld`
	// iff `|localHeld ∩ remoteCoveredSet| === remoteHigh - gapCount` (O(|localHeld| · log |gaps|), DoS-safe).
	let sequenceRemoteAhead = false;
	for (let authorIndex = 0; authorIndex < input.remoteSv.highSeqs.length; authorIndex++) {
		const remoteHigh = input.remoteSv.highSeqs[authorIndex] as number;
		if (remoteHigh === 0) continue;
		const authorGaps = gapsByAuthor.get(authorIndex);
		const gapCount = authorGaps === undefined ? 0 : authorGaps.reduce((acc, g) => acc + g.length, 0);
		const remoteClaimedCount = remoteHigh - gapCount;
		if (remoteClaimedCount <= 0) continue;
		const localHeld = localHeldSeqsByAuthor.get(authorIndex);
		if (localHeld === undefined || localHeld.size < remoteClaimedCount) {
			sequenceRemoteAhead = true;
			break;
		}
		let overlapCount = 0;
		for (const seq of localHeld) {
			if (seq < remoteHigh && (authorGaps === undefined || !sequenceInGaps(authorGaps, seq))) {
				overlapCount++;
			}
		}
		if (overlapCount < remoteClaimedCount) {
			sequenceRemoteAhead = true;
			break;
		}
	}
	const remoteAhead = sequenceRemoteAhead || input.remoteSv.truncated === true;

	// Cross-peer equivocation / digest-divergence detection:
	// Whenever `!sequenceRemoteAhead` and at least one locally-held vertex would be suppressed as
	// covered by `remoteSv` (`localCoveredByRemoteDigests.size > 0`), ALWAYS require exact 64-bit
	// `coveredDigestFingerprint` parity (including on truncated vectors) before suppressing shared
	// vertices. Missing or mismatched fingerprint triggers exact fallback unconditionally.
	if (!sequenceRemoteAhead && localCoveredByRemoteDigests.size > 0) {
		if (input.remoteSv.coveredDigestFingerprint === undefined) {
			return Object.freeze({
				mode: "fallback-exact" as const,
				reason: "equivocation-detected" as const,
				missingVertices: Object.freeze([] as const),
				batches: Object.freeze([] as const),
				remoteAhead: true,
			});
		}
		const localSubsetFp =
			memo === undefined
				? computeCoveredDigestFingerprint(localCoveredByRemoteDigests)
				: memo.fingerprint(localCoveredByRemoteDigests);
		if (!sameBytes(localSubsetFp, input.remoteSv.coveredDigestFingerprint)) {
			return Object.freeze({
				mode: "fallback-exact" as const,
				reason: "equivocation-detected" as const,
				missingVertices: Object.freeze([] as const),
				batches: Object.freeze([] as const),
				remoteAhead: true,
			});
		}
	}

	// Sort missing vertices deterministically by sequence then author index for causal-friendly batching.
	missing.sort((a, b) => {
		if (a.authorSequence !== b.authorSequence) return a.authorSequence - b.authorSequence;
		return (authorIndexByName.get(a.author) ?? 0) - (authorIndexByName.get(b.author) ?? 0);
	});

	const batches = frameAuthorSvDeltaBatches({
		epochAnchorDigest: input.localAnchorDigest,
		envelopes: missing.map((entry) => entry.envelopeBytes),
		...(input.maxVerticesPerBatch === undefined ? {} : { maxVerticesPerBatch: input.maxVerticesPerBatch }),
		...(input.maxBatchBytes === undefined ? {} : { maxBatchBytes: input.maxBatchBytes }),
	});

	return Object.freeze({
		mode: "delta" as const,
		missingVertices: Object.freeze(missing),
		batches,
		remoteAhead,
	});
}

/**
 * Encodes a windowed SV v2 delta batch (`ts-drp-room-history-delta-v2`).
 * @param batch - One validated window of delta envelopes.
 * @returns The encoded batch including its wire prefix.
 */
export function encodeAuthorSvDeltaBatch(batch: AuthorSvDeltaBatch): Uint8Array {
	if (batch.version !== AUTHOR_SV_V2_VERSION || !isDigest(batch.epochAnchorDigest)) {
		throw new TypeError("delta batch version or epochAnchorDigest is invalid");
	}
	if (!isSafeNonNegInt(batch.batchIndex)) {
		throw new RangeError("delta batchIndex must be a safe non-negative integer");
	}
	if (batch.envelopes.length < 1 || batch.envelopes.length > AUTHOR_SV_V2_MAX_BATCH_VERTICES) {
		throw new RangeError(`delta batch must contain 1..${AUTHOR_SV_V2_MAX_BATCH_VERTICES} envelopes`);
	}

	const headerVarints: number[] = [];
	pushVarUint(headerVarints, batch.batchIndex);
	pushVarUint(headerVarints, batch.envelopes.length);

	const envLenVarints: number[][] = [];
	let payloadBytes = 0;
	for (const envelope of batch.envelopes) {
		if (!(envelope instanceof Uint8Array) || envelope.byteLength === 0) {
			throw new TypeError("delta batch envelope must be a non-empty Uint8Array");
		}
		const lenBytes: number[] = [];
		pushVarUint(lenBytes, envelope.byteLength);
		envLenVarints.push(lenBytes);
		payloadBytes += lenBytes.length + envelope.byteLength;
	}

	const totalBytes = AUTHOR_SV_V2_DELTA_PREFIX.byteLength + 1 + 32 + headerVarints.length + payloadBytes;
	if (totalBytes > AUTHOR_SV_V2_MAX_BATCH_BYTES) {
		throw new RangeError(`delta batch frame exceeds ${AUTHOR_SV_V2_MAX_BATCH_BYTES} bytes`);
	}

	const out = new Uint8Array(totalBytes);
	let offset = 0;
	out.set(AUTHOR_SV_V2_DELTA_PREFIX, offset);
	offset += AUTHOR_SV_V2_DELTA_PREFIX.byteLength;
	out[offset++] = AUTHOR_SV_V2_VERSION | (batch.hasMore ? DELTA_FLAG_HAS_MORE : 0);
	out.set(hexToBytes(batch.epochAnchorDigest), offset);
	offset += 32;
	out.set(headerVarints, offset);
	offset += headerVarints.length;
	for (let i = 0; i < batch.envelopes.length; i++) {
		const lenBytes = envLenVarints[i] as number[];
		const envelope = batch.envelopes[i] as Uint8Array;
		out.set(lenBytes, offset);
		offset += lenBytes.length;
		out.set(envelope, offset);
		offset += envelope.byteLength;
	}
	return out;
}

/**
 * Strictly decodes a windowed SV v2 delta batch (`ts-drp-room-history-delta-v2`).
 * Returns `null` on any malformed framing, count/byte bound violation, or trailing garbage.
 * @param data - A complete delta frame.
 * @returns The parsed batch or null for an invalid frame.
 */
export function decodeAuthorSvDeltaBatch(data: Uint8Array): AuthorSvDeltaBatch | null {
	if (!(data instanceof Uint8Array)) return null;
	const minBytes = AUTHOR_SV_V2_DELTA_PREFIX.byteLength + 1 + 32 + 2;
	if (data.byteLength < minBytes || data.byteLength > AUTHOR_SV_V2_MAX_BATCH_BYTES) return null;
	if (!startsWithBytes(data, AUTHOR_SV_V2_DELTA_PREFIX)) return null;

	const flags = data[AUTHOR_SV_V2_DELTA_PREFIX.byteLength] as number;
	if ((flags & 0x0f) !== AUTHOR_SV_V2_VERSION) return null;
	if ((flags & DELTA_RESERVED_MASK) !== 0) return null;
	const hasMore = (flags & DELTA_FLAG_HAS_MORE) !== 0;

	const anchorStart = AUTHOR_SV_V2_DELTA_PREFIX.byteLength + 1;
	const epochAnchorDigest = bytesToHex(data.subarray(anchorStart, anchorStart + 32));
	let offset = anchorStart + 32;

	const batchIndexRes = readVarUint(data, offset);
	if (batchIndexRes === null) return null;
	offset = batchIndexRes.nextOffset;

	const countRes = readVarUint(data, offset);
	if (countRes === null || countRes.value < 1 || countRes.value > AUTHOR_SV_V2_MAX_BATCH_VERTICES) return null;
	offset = countRes.nextOffset;

	const envelopes: Uint8Array[] = [];
	for (let i = 0; i < countRes.value; i++) {
		const lenRes = readVarUint(data, offset);
		if (lenRes === null || lenRes.value < 1) return null;
		offset = lenRes.nextOffset;
		if (offset + lenRes.value > data.byteLength) return null;
		envelopes.push(new Uint8Array(data.subarray(offset, offset + lenRes.value)));
		offset += lenRes.value;
	}

	if (offset !== data.byteLength) return null;

	return Object.freeze({
		version: AUTHOR_SV_V2_VERSION,
		epochAnchorDigest,
		batchIndex: batchIndexRes.value,
		hasMore,
		envelopes: Object.freeze(envelopes),
	});
}
