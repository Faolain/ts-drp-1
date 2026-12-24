import { nextSenderStart, SenderStarts } from "./sender-starts.js";

export {
	AOI_PROJECTION_ASSEMBLY_LIFETIME_MS,
	AOI_PROJECTION_HEADER_BYTES,
	AOI_PROJECTION_KEYFRAME_INTERVAL,
	AOI_PROJECTION_MAX_ASSEMBLIES,
	AOI_PROJECTION_MAX_BUFFERED_BYTES,
	AOI_PROJECTION_MAX_CHUNKS,
	AOI_PROJECTION_RECORD_BYTES,
	AOI_PROJECTION_VERSION,
	createAoiProjectionReceiver,
	createAoiProjectionSender,
	type AoiProjectionEntity,
	type AoiProjectionReceiver,
	type AoiProjectionReceiverSnapshot,
	type AoiProjectionSender,
} from "./aoi-projection.js";

export {
	decodeEntityDeltaBatch,
	encodeEntityDeltaBatch,
	ENTITY_DELTA_BATCH_MAX_BYTES,
	ENTITY_DELTA_BATCH_MAX_ENTITIES,
	ENTITY_DELTA_BATCH_VERSION,
	selectAoiEntityDeltas,
	type AoiSelectionInput,
	type EntityDelta,
} from "./aoi-delta.js";

export type EphemeralDeliveryClass = "reliable-unordered" | "unreliable-sequenced" | "unreliable-unordered";

export interface EphemeralPublishInput {
	readonly class: EphemeralDeliveryClass;
	readonly key: string | null;
	readonly payload: Uint8Array;
}

export interface EphemeralFrame extends EphemeralPublishInput {
	/** Position of a sequenced frame within its sender's start; 0 for the other classes. */
	readonly sequence: number;
	/** Which start of the sender counted the sequence; 0 for the other classes. */
	readonly start: number;
}

export interface DeliveredEphemeralFrame extends EphemeralPublishInput {
	readonly sender: string;
	/** Counts from 1 again whenever the sender starts again, so it orders nothing across a reload. */
	readonly sequence: number;
}

export interface EphemeralStats {
	readonly authorityMismatch: number;
	readonly delivered: number;
	readonly dropped: number;
	readonly localSequencedKeys: number;
	readonly malformed: number;
	readonly overLimit: number;
	readonly published: number;
	readonly rateLimited: number;
	readonly received: number;
	readonly remoteSequencedKeys: number;
	readonly sequencedKeys: number;
	readonly sequencedSenders: number;
	readonly stale: number;
	readonly subscriberFailures: number;
	readonly unauthorized: number;
	readonly writerBuckets: number;
}

export interface EphemeralReceiveRateLimit {
	readonly burstBytes?: number;
	readonly burstMessages?: number;
	readonly bytesPerSecond?: number;
	readonly messagesPerSecond: number;
}

export type EphemeralWireVersion = 3 | 4;

export interface EphemeralChannelOptions {
	readonly maxMessageBytes: number;
	readonly maxSequencedKeys: number;
	readonly maxSequencedSenders: number;
	readonly receiveRateLimit?: EphemeralReceiveRateLimit;
	readonly wireVersion?: EphemeralWireVersion;
}

export interface EphemeralIngress {
	readonly bytes: Uint8Array;
	readonly sender: string;
}

export interface EphemeralTransportSendInput {
	readonly bytes: Uint8Array;
	readonly class: EphemeralDeliveryClass;
	readonly recipients: "all" | readonly string[];
	readonly signal?: AbortSignal;
}

export interface EphemeralTransportPort {
	readonly localPeerId: string;
	authorizedPeers(): readonly string[];
	isAuthorized(sender: string): boolean;
	maxEnvelopeBytes(deliveryClass: EphemeralDeliveryClass): number;
	onMessage(listener: (ingress: EphemeralIngress) => void): () => void;
	send(input: EphemeralTransportSendInput): Promise<boolean>;
	close?(): void;
	restartUnreliable?(): Promise<void>;
}

export interface EphemeralChannel {
	authorizedPeers(): readonly string[];
	authorityGeneration?(): number | undefined;
	close(): void;
	maxEnvelopeBytes?(deliveryClass: EphemeralDeliveryClass): number;
	publish(input: EphemeralPublishInput): Promise<boolean>;
	publishTo(recipients: readonly string[], input: EphemeralPublishInput): Promise<boolean>;
	resetReliable(): Promise<void>;
	restartUnreliable(): Promise<void>;
	stats(): EphemeralStats;
	subscribe(listener: (frame: DeliveredEphemeralFrame) => void): () => void;
}

const CLASS_TO_CODE = {
	"reliable-unordered": 3,
	"unreliable-sequenced": 2,
	"unreliable-unordered": 1,
} as const;
const FRAME_VERSION = 1;
const AUTHORITY_FRAME_VERSION = 2;
// Version 3 is version 2 plus the sender's immediately preceding installed context (epoch - 1),
// carried only while the sender holds that context and is a writer under its current one.
const ADJACENT_AUTHORITY_FRAME_VERSION = 3;
// Version 4 (Wave 2 Rank 9): opt-in compact authority wire format with 1 B flags (class + optional
// prev-context bit), 32 B pre-computed SHA-256 contextTag binding (domain, objectId, epoch,
// anchorDigest, aclDigest), optional 32 B prevContextTag during rollover, canonical LEB128 varint
// epoch, elided payloadLength (frame remainder), and for sequenced frames only: varint start, varint
// sequence and 1 B keyLength.
export const EPHEMERAL_COMPACT_WIRE_VERSION = 4 as const;
const COMPACT_AUTHORITY_FRAME_VERSION = 4;
const COMPACT_FLAG_HAS_PREV = 0x04;
const COMPACT_FLAGS_MASK = 0x07;
const COMPACT_CONTEXT_TAG_BYTES = 32;
const COMPACT_FIXED_HEADER_BYTES = 2 + COMPACT_CONTEXT_TAG_BYTES; // version(1) + flags(1) + contextTag(32) = 34
const COMPACT_CONTEXT_DOMAIN = new TextEncoder().encode("ts-drp-ephemeral-context-v4\u0000");
const HEADER_BYTES = 16;
// Only sequenced frames carry the sender's start: a u64 between the inner header and the key.
const START_BYTES = 8;
const AUTHORITY_HEADER_BYTES = 73;
const ADJACENT_AUTHORITY_HEADER_BYTES = AUTHORITY_HEADER_BYTES + 64;
const KEY_BYTES_LIMIT = 128;
const MESSAGE_BYTES_LIMIT = 65_536;
const SEQUENCED_KEYS_LIMIT = 4_096;
const QUEUE_CAPACITY = 256;
const UNRELIABLE_QUEUE_RESERVE = 32;
export const EPHEMERAL_TARGET_RECIPIENTS_MAX = 8;
const RELIABLE_ATTEMPTS = 8;
const RECEIVE_BYTE_CAPACITY = 1_048_576;
const RECEIVE_MESSAGE_CAPACITY = 120;
const RECEIVE_REFILL_MS = 1_000;
const RECEIVE_MESSAGES_PER_SECOND_MAX = 1_000;
const RECEIVE_BURST_MESSAGES_MAX = 1_000;
const RECEIVE_BYTES_PER_SECOND_MAX = 8_388_608;
const RECEIVE_BURST_BYTES_MAX = 8_388_608;
const WRITER_BUCKET_CAPACITY = 128;
const WRITER_BUCKET_IDLE_MS = 60_000;
// Per-sender context floors are bounded like writer buckets; past the bound a sender without a
// floor gets no adjacent-epoch window (the pre-window single-context rule). Making room by dropping
// non-writers' floors runs at most once per refill interval.
const SENDER_CONTEXT_CAPACITY = 128;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

interface MutableStats {
	authorityMismatch: number;
	delivered: number;
	dropped: number;
	malformed: number;
	overLimit: number;
	published: number;
	rateLimited: number;
	received: number;
	stale: number;
	subscriberFailures: number;
	unauthorized: number;
}

interface QueueEntry {
	readonly coalesceKey: string | undefined;
	readonly deliveryClass: EphemeralDeliveryClass;
	encoded: Uint8Array;
	readonly recipients: "all" | readonly string[];
	readonly reliable: boolean;
	resolve(accepted: boolean): void;
	sequence: number;
}

export interface EphemeralAuthorityContextInput {
	readonly aclDigest: string;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly objectId: string;
}

type EphemeralAuthorityContext = EphemeralAuthorityContextInput;

interface ResolvedAuthorityContext extends EphemeralAuthorityContext {
	readonly aclDigestBytes: Uint8Array;
	readonly anchorDigestBytes: Uint8Array;
	/** Pre-computed 32-byte v4 SHA-256 contextTag binding domain, objectId, epoch, anchorDigest, aclDigest. */
	readonly contextTag: Uint8Array;
	/** Pre-encoded v4 steady prefix: [version=4, flags=0, contextTag(32), varUint(epoch)]. */
	readonly compactHeaderPrefix: Uint8Array;
	/** Pre-encoded 73-byte v2 authority header: [version=2, epoch_u64be, anchorDigest(32), aclDigest(32)]. */
	readonly headerPrefix: Uint8Array;
}

interface LocalKeyCacheEntry {
	readonly allCoalesceKey: string;
	readonly bytes: Uint8Array;
}

interface RemoteKeyCacheEntry {
	bytes: Uint8Array;
	key: string;
}

interface ReceiveRateLimits {
	readonly burstBytes: number;
	readonly burstMessages: number;
	readonly bytesPerSecond: number;
	readonly messagesPerSecond: number;
}

const DEFAULT_RECEIVE_RATE_LIMITS: ReceiveRateLimits = Object.freeze({
	burstBytes: RECEIVE_BYTE_CAPACITY,
	burstMessages: RECEIVE_MESSAGE_CAPACITY,
	bytesPerSecond: RECEIVE_BYTE_CAPACITY,
	messagesPerSecond: RECEIVE_MESSAGE_CAPACITY,
});

interface AuthorityBoundTransportPort extends EphemeralTransportPort {
	authorForPeer(peerId: string): string | undefined;
	currentAuthority(): EphemeralAuthorityContext | undefined;
	isCurrentWriter(author: string): boolean;
	onPeerDisconnect(listener: (peerId: string) => void): () => void;
}

interface Watermark {
	/** Highest delivered sequence for one start of a sender and one key. */
	sequence: number;
	/** Context epoch the sender tagged that frame with (0 for legacy channels). */
	epoch: number;
}

/** The replay state of one sender: a watermark per key for each of its starts. */
class SenderWatermarks extends SenderStarts<Map<string, Watermark>> {
	/** Latest context epoch tagged on a delivered frame of any start that was given up. */
	floorEpoch = 0;

	/**
	 * Find the latest context epoch this state can still refuse a frame of.
	 * @returns The epoch, or negative infinity when nothing is kept.
	 */
	newestEpoch(): number {
		let newest = this.floor > 0 ? this.floorEpoch : Number.NEGATIVE_INFINITY;
		for (const keys of this.states.values()) {
			for (const { epoch } of keys.values()) newest = Math.max(newest, epoch);
		}
		return newest;
	}

	/**
	 * Drop everything that only describes frames tagged before an epoch.
	 * @param epoch First epoch that is still needed.
	 */
	retireBefore(epoch: number): void {
		for (const [start, keys] of this.states) {
			for (const [key, watermark] of keys) if (watermark.epoch < epoch) keys.delete(key);
			if (keys.size === 0) this.states.delete(start);
		}
		if (this.floorEpoch < epoch) this.floor = 0;
	}

	/**
	 * Remember one delivered frame.
	 * @param start Start that sent it.
	 * @param key Its key.
	 * @param epoch Context epoch it was tagged with.
	 * @param sequence Its sequence.
	 */
	deliver(start: number, key: string, epoch: number, sequence: number): void {
		const keys = this.states.get(start);
		const watermark = keys?.get(key);
		if (watermark !== undefined) {
			watermark.epoch = epoch;
			watermark.sequence = sequence;
			return;
		}
		if (keys !== undefined) {
			keys.set(key, { epoch, sequence });
			return;
		}
		const dropped = this.add(start, new Map([[key, { epoch, sequence }]]));
		if (dropped === undefined) return;
		for (const last of dropped.values()) this.floorEpoch = Math.max(this.floorEpoch, last.epoch);
	}
}

interface ReceiveBucket {
	byteTokens: number;
	lastRefill: number;
	lastSeen: number;
	messageTokens: number;
}

const EMPTY_KEY_BYTES = new Uint8Array(0);

// Pure synchronous RFC 6234 SHA-256 (zero external dependencies, 100% browser + Node compatible).
// Invoked only once per epoch change to derive the 32-byte v4 contextTag.
const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);
const sha256W = new Uint32Array(64);

function sha256Bytes(input: Uint8Array): Uint8Array {
	const len = input.byteLength;
	const bitLenHi = Math.floor((len * 8) / 0x1_0000_0000) >>> 0;
	const bitLenLo = (len * 8) >>> 0;
	const paddedLen = (len + 9 + 63) & ~63;
	const buf = new Uint8Array(paddedLen);
	buf.set(input, 0);
	buf[len] = 0x80;
	buf[paddedLen - 8] = (bitLenHi >>> 24) & 0xff;
	buf[paddedLen - 7] = (bitLenHi >>> 16) & 0xff;
	buf[paddedLen - 6] = (bitLenHi >>> 8) & 0xff;
	buf[paddedLen - 5] = bitLenHi & 0xff;
	buf[paddedLen - 4] = (bitLenLo >>> 24) & 0xff;
	buf[paddedLen - 3] = (bitLenLo >>> 16) & 0xff;
	buf[paddedLen - 2] = (bitLenLo >>> 8) & 0xff;
	buf[paddedLen - 1] = bitLenLo & 0xff;

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = sha256W;
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i += 1) {
			const j = offset + (i << 2);
			w[i] =
				(((buf[j] as number) << 24) |
					((buf[j + 1] as number) << 16) |
					((buf[j + 2] as number) << 8) |
					(buf[j + 3] as number)) >>>
				0;
		}
		for (let i = 16; i < 64; i += 1) {
			const w15 = w[i - 15] as number;
			const w2 = w[i - 2] as number;
			const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
			const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
			w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i += 1) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + (SHA256_K[i] as number) + (w[i] as number)) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}
	const digest = new Uint8Array(32);
	const words = [h0, h1, h2, h3, h4, h5, h6, h7];
	for (let i = 0; i < 8; i += 1) {
		const word = words[i] as number;
		const p = i << 2;
		digest[p] = (word >>> 24) & 0xff;
		digest[p + 1] = (word >>> 16) & 0xff;
		digest[p + 2] = (word >>> 8) & 0xff;
		digest[p + 3] = word & 0xff;
	}
	return digest;
}

function varUintByteLength(value: number): number {
	if (value < 0x80) return 1;
	if (value < 0x4000) return 2;
	if (value < 0x20_0000) return 3;
	if (value < 0x1000_0000) return 4;
	let width = 5;
	let rest = Math.floor(value / 0x1000_0000);
	while (rest >= 0x80) {
		rest = Math.floor(rest / 0x80);
		width += 1;
	}
	return width;
}

function writeVarUint(output: Uint8Array, offset: number, value: number): number {
	if (value < 0x80) {
		output[offset] = value;
		return offset + 1;
	}
	let rest = value;
	while (rest >= 0x80) {
		output[offset] = rest % 0x80 | 0x80;
		offset += 1;
		rest = Math.floor(rest / 0x80);
	}
	output[offset] = rest;
	return offset + 1;
}

/**
 * Decodes a canonical unsigned LEB128 safe integer from `bytes` starting at `offset`.
 * Returns `undefined` if truncated, non-canonical (overlong), or exceeding `Number.MAX_SAFE_INTEGER`.
 */
function readCanonicalVarUint(
	bytes: Uint8Array,
	offset: number
): { readonly nextOffset: number; readonly value: number } | undefined {
	const len = bytes.byteLength;
	if (offset >= len) return undefined;
	const first = bytes[offset] as number;
	if (first < 0x80) return { nextOffset: offset + 1, value: first };
	let value = first & 0x7f;
	let multiplier = 128;
	let pos = offset + 1;
	for (let step = 1; step < 8; step += 1) {
		if (pos >= len) return undefined;
		const byte = bytes[pos] as number;
		pos += 1;
		// Canonical LEB128 forbids a zero high-order terminator byte on multi-byte encodings.
		if (byte === 0) return undefined;
		if (step === 7 && byte > 0x0f) return undefined; // exceeds 53-bit MAX_SAFE_INTEGER
		value += (byte & 0x7f) * multiplier;
		if (byte < 0x80) {
			if (!Number.isSafeInteger(value)) return undefined;
			return { nextOffset: pos, value };
		}
		multiplier *= 128;
	}
	return undefined;
}

function deriveContextTagBytes(
	objectId: string,
	epoch: number,
	anchorDigestBytes: Uint8Array,
	aclDigestBytes: Uint8Array
): Uint8Array {
	const objectIdBytes = encoder.encode(objectId);
	const objectIdLen = objectIdBytes.byteLength;
	const preimage = new Uint8Array(COMPACT_CONTEXT_DOMAIN.byteLength + 4 + objectIdLen + 8 + 32 + 32);
	let offset = 0;
	preimage.set(COMPACT_CONTEXT_DOMAIN, offset);
	offset += COMPACT_CONTEXT_DOMAIN.byteLength;
	preimage[offset] = (objectIdLen >>> 24) & 0xff;
	preimage[offset + 1] = (objectIdLen >>> 16) & 0xff;
	preimage[offset + 2] = (objectIdLen >>> 8) & 0xff;
	preimage[offset + 3] = objectIdLen & 0xff;
	offset += 4;
	preimage.set(objectIdBytes, offset);
	offset += objectIdLen;
	const epochHi = Math.floor(epoch / 0x1_0000_0000);
	const epochLo = epoch >>> 0;
	preimage[offset] = (epochHi >>> 24) & 0xff;
	preimage[offset + 1] = (epochHi >>> 16) & 0xff;
	preimage[offset + 2] = (epochHi >>> 8) & 0xff;
	preimage[offset + 3] = epochHi & 0xff;
	preimage[offset + 4] = (epochLo >>> 24) & 0xff;
	preimage[offset + 5] = (epochLo >>> 16) & 0xff;
	preimage[offset + 6] = (epochLo >>> 8) & 0xff;
	preimage[offset + 7] = epochLo & 0xff;
	offset += 8;
	preimage.set(anchorDigestBytes, offset);
	offset += 32;
	preimage.set(aclDigestBytes, offset);
	return sha256Bytes(preimage);
}

function isWellFormedUnicode(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

/**
 * Computes the domain-separated 32-byte Ephemeral Compact Header v4 `contextTag` binding
 * protocol domain (`ts-drp-ephemeral-context-v4`), `objectId`, `epoch`, `anchorDigest`, and `aclDigest`.
 * @param authority Validated authority context.
 * @returns Detached 32-byte SHA-256 contextTag.
 */
export function computeEphemeralContextTag(authority: EphemeralAuthorityContextInput): Uint8Array {
	if (typeof authority !== "object" || authority === null) {
		throw new TypeError("ephemeral authority differs");
	}
	const anchorDigestBytes = hexBytes(authority.anchorDigest);
	const aclDigestBytes = hexBytes(authority.aclDigest);
	if (
		anchorDigestBytes === undefined ||
		aclDigestBytes === undefined ||
		typeof authority.objectId !== "string" ||
		authority.objectId.length === 0 ||
		!isWellFormedUnicode(authority.objectId) ||
		typeof authority.epoch !== "number" ||
		!Number.isSafeInteger(authority.epoch) ||
		authority.epoch < 0
	) {
		throw new TypeError("ephemeral authority differs");
	}
	return deriveContextTagBytes(authority.objectId, authority.epoch, anchorDigestBytes, aclDigestBytes);
}

function hasExactPublishKeys(value: unknown): value is EphemeralPublishInput {
	if (typeof value !== "object" || value === null) return false;
	let count = 0;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		if (key !== "class" && key !== "key" && key !== "payload") return false;
		count += 1;
	}
	return count === 3;
}

function hasExactFrameKeys(value: unknown): value is EphemeralFrame {
	if (typeof value !== "object" || value === null) return false;
	let count = 0;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		if (key !== "class" && key !== "key" && key !== "payload" && key !== "sequence" && key !== "start") {
			return false;
		}
		count += 1;
	}
	return count === 5;
}

function allowedKeys(value: object, required: readonly string[], optional: readonly string[]): boolean {
	for (const key of required) {
		if (!Object.hasOwn(value, key)) return false;
	}
	for (const key of Object.keys(value)) {
		if (!required.includes(key) && !optional.includes(key)) return false;
	}
	return true;
}

function parseReceiveRateLimit(raw: unknown): ReceiveRateLimits {
	if (raw === undefined) return DEFAULT_RECEIVE_RATE_LIMITS;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new TypeError("ephemeral receiveRateLimit differs");
	}
	if (!allowedKeys(raw, ["messagesPerSecond"], ["burstBytes", "burstMessages", "bytesPerSecond"])) {
		throw new TypeError("ephemeral receiveRateLimit differs");
	}
	const candidate = raw as Partial<EphemeralReceiveRateLimit>;
	const messagesPerSecond = requireSafePositive(
		candidate.messagesPerSecond,
		RECEIVE_MESSAGES_PER_SECOND_MAX,
		"receiveRateLimit.messagesPerSecond"
	);
	const burstMessages =
		candidate.burstMessages === undefined
			? messagesPerSecond
			: requireSafePositive(candidate.burstMessages, RECEIVE_BURST_MESSAGES_MAX, "receiveRateLimit.burstMessages");
	const bytesPerSecond =
		candidate.bytesPerSecond === undefined
			? RECEIVE_BYTE_CAPACITY
			: requireSafePositive(candidate.bytesPerSecond, RECEIVE_BYTES_PER_SECOND_MAX, "receiveRateLimit.bytesPerSecond");
	const burstBytes =
		candidate.burstBytes === undefined
			? bytesPerSecond
			: requireSafePositive(candidate.burstBytes, RECEIVE_BURST_BYTES_MAX, "receiveRateLimit.burstBytes");
	return Object.freeze({ burstBytes, burstMessages, bytesPerSecond, messagesPerSecond });
}

function isDeliveryClass(value: unknown): value is EphemeralDeliveryClass {
	return typeof value === "string" && Object.hasOwn(CLASS_TO_CODE, value);
}

function requireSafePositive(value: unknown, maximum: number, name: string): number {
	if (!Number.isSafeInteger(value) || typeof value !== "number" || value < 1 || value > maximum) {
		throw new TypeError(`${name} must be a positive safe integer no greater than ${maximum}`);
	}
	return value;
}

function keyBytes(key: string): Uint8Array {
	const len = key.length;
	if (len === 0 || len > KEY_BYTES_LIMIT) throw new TypeError("sequenced key differs");
	let ascii = true;
	for (let i = 0; i < len; i += 1) {
		if (key.charCodeAt(i) >= 0x80) {
			ascii = false;
			break;
		}
	}
	if (ascii) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i += 1) out[i] = key.charCodeAt(i);
		return out;
	}
	const bytes = encoder.encode(key);
	if (bytes.byteLength > KEY_BYTES_LIMIT) throw new TypeError("sequenced key differs");
	return bytes;
}

function validateFrame(frame: EphemeralFrame): Uint8Array {
	if (!hasExactFrameKeys(frame)) throw new TypeError("ephemeral frame shape differs");
	if (!isDeliveryClass(frame.class) || !(frame.payload instanceof Uint8Array)) {
		throw new TypeError("ephemeral frame type differs");
	}
	if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) throw new TypeError("ephemeral sequence differs");
	if (!Number.isSafeInteger(frame.start) || frame.start < 0) throw new TypeError("ephemeral start differs");
	if (frame.class === "unreliable-sequenced") {
		if (typeof frame.key !== "string" || frame.sequence < 1 || frame.start < 1)
			throw new TypeError("sequenced frame differs");
		return keyBytes(frame.key);
	}
	if (frame.key !== null || frame.sequence !== 0 || frame.start !== 0) throw new TypeError("unordered frame differs");
	return EMPTY_KEY_BYTES;
}

function writeUint64(output: Uint8Array, offset: number, value: number): void {
	const high = Math.floor(value / 0x1_0000_0000);
	const low = value >>> 0;
	for (let i = 0; i < 4; i += 1) {
		output[offset + i] = (high >>> (24 - i * 8)) & 0xff;
		output[offset + 4 + i] = (low >>> (24 - i * 8)) & 0xff;
	}
}

/**
 * Read a u64 that has to be a positive safe integer.
 * @param bytes Bytes that hold it, big-endian.
 * @param offset Where it starts.
 * @returns The number, or undefined when it is zero or too large.
 */
function readPositiveUint64(bytes: Uint8Array, offset: number): number | undefined {
	let value = 0;
	for (let i = 0; i < 8; i += 1) value = value * 256 + (bytes[offset + i] as number);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function writeEphemeralFrameRaw(
	output: Uint8Array,
	offset: number,
	deliveryClass: EphemeralDeliveryClass,
	start: number,
	sequence: number,
	key: Uint8Array,
	payload: Uint8Array
): void {
	const keyLen = key.byteLength;
	const seqHi = Math.floor(sequence / 0x1_0000_0000);
	const seqLo = sequence >>> 0;
	const payloadLen = payload.byteLength;
	output[offset] = FRAME_VERSION;
	output[offset + 1] = CLASS_TO_CODE[deliveryClass];
	output[offset + 2] = (keyLen >>> 8) & 0xff;
	output[offset + 3] = keyLen & 0xff;
	output[offset + 4] = (seqHi >>> 24) & 0xff;
	output[offset + 5] = (seqHi >>> 16) & 0xff;
	output[offset + 6] = (seqHi >>> 8) & 0xff;
	output[offset + 7] = seqHi & 0xff;
	output[offset + 8] = (seqLo >>> 24) & 0xff;
	output[offset + 9] = (seqLo >>> 16) & 0xff;
	output[offset + 10] = (seqLo >>> 8) & 0xff;
	output[offset + 11] = seqLo & 0xff;
	output[offset + 12] = (payloadLen >>> 24) & 0xff;
	output[offset + 13] = (payloadLen >>> 16) & 0xff;
	output[offset + 14] = (payloadLen >>> 8) & 0xff;
	output[offset + 15] = payloadLen & 0xff;
	let cursor = offset + HEADER_BYTES;
	if (deliveryClass === "unreliable-sequenced") {
		writeUint64(output, cursor, start);
		output.set(key, cursor + START_BYTES);
		cursor += START_BYTES + keyLen;
	}
	if (payloadLen > 0) output.set(payload, cursor);
}

/**
 * Count the bytes between the inner header and the key.
 * @param deliveryClass Delivery class.
 * @returns The size of the sender's start, which only sequenced frames carry.
 */
function startBytes(deliveryClass: EphemeralDeliveryClass): number {
	return deliveryClass === "unreliable-sequenced" ? START_BYTES : 0;
}

function encodeFrameRaw(
	deliveryClass: EphemeralDeliveryClass,
	start: number,
	sequence: number,
	key: Uint8Array,
	payload: Uint8Array
): Uint8Array {
	const output = new Uint8Array(HEADER_BYTES + startBytes(deliveryClass) + key.byteLength + payload.byteLength);
	writeEphemeralFrameRaw(output, 0, deliveryClass, start, sequence, key, payload);
	return output;
}

/**
 * Encode the sole canonical version-1 ephemeral frame.
 * @param frame Closed frame value.
 * @returns Canonical detached bytes.
 */
export function encodeEphemeralFrame(frame: EphemeralFrame): Uint8Array {
	const key = validateFrame(frame);
	return encodeFrameRaw(frame.class, frame.start, frame.sequence, key, frame.payload);
}

function bytesMatchAt(left: Uint8Array, leftOffset: number, right: Uint8Array, length: number): boolean {
	for (let i = 0; i < length; i += 1) {
		if (left[leftOffset + i] !== right[i]) return false;
	}
	return true;
}

function decodeKeyBytes(bytes: Uint8Array, start: number, keyLength: number): string {
	if (keyLength > KEY_BYTES_LIMIT) throw new TypeError("ephemeral key length differs");
	// Fast ASCII path: every byte < 0x80 maps 1:1 to UTF-8 and round-trips by construction.
	let ascii = true;
	for (let i = 0; i < keyLength; i += 1) {
		if ((bytes[start + i] as number) >= 0x80) {
			ascii = false;
			break;
		}
	}
	if (ascii) {
		let out = "";
		for (let i = 0; i < keyLength; i += 1) {
			out += String.fromCharCode(bytes[start + i] as number);
		}
		return out;
	}
	const keySlice = bytes.subarray(start, start + keyLength);
	const key = decoder.decode(keySlice);
	if (key.length === 0 || !sameBytes(encoder.encode(key), keySlice)) {
		throw new TypeError("ephemeral key bytes differ");
	}
	return key;
}

interface DecodedInnerFrame {
	readonly class: EphemeralDeliveryClass;
	readonly key: string | null;
	readonly payload: Uint8Array;
	readonly sequence: number;
	readonly start: number;
}

function decodeEphemeralFrameAt(
	bytes: Uint8Array,
	offset: number,
	cachedKey?: RemoteKeyCacheEntry,
	updateCachedKey?: (key: string, start: number, length: number) => void
): DecodedInnerFrame {
	const frameLength = bytes.byteLength - offset;
	if (frameLength < HEADER_BYTES) throw new TypeError("ephemeral frame bytes differ");
	if (bytes[offset] !== FRAME_VERSION) throw new TypeError("ephemeral frame version differs");
	const code = bytes[offset + 1];
	let deliveryClass: EphemeralDeliveryClass;
	if (code === 2) deliveryClass = "unreliable-sequenced";
	else if (code === 1) deliveryClass = "unreliable-unordered";
	else if (code === 3) deliveryClass = "reliable-unordered";
	else throw new TypeError("ephemeral delivery class differs");
	const keyLength = ((bytes[offset + 2] as number) << 8) | (bytes[offset + 3] as number);
	const seqHi =
		(((bytes[offset + 4] as number) << 24) |
			((bytes[offset + 5] as number) << 16) |
			((bytes[offset + 6] as number) << 8) |
			(bytes[offset + 7] as number)) >>>
		0;
	const seqLo =
		(((bytes[offset + 8] as number) << 24) |
			((bytes[offset + 9] as number) << 16) |
			((bytes[offset + 10] as number) << 8) |
			(bytes[offset + 11] as number)) >>>
		0;
	const payloadLength =
		(((bytes[offset + 12] as number) << 24) |
			((bytes[offset + 13] as number) << 16) |
			((bytes[offset + 14] as number) << 8) |
			(bytes[offset + 15] as number)) >>>
		0;
	const keyOffset = HEADER_BYTES + startBytes(deliveryClass);
	if (seqHi > 0x1fffff || frameLength !== keyOffset + keyLength + payloadLength) {
		throw new TypeError("ephemeral frame length differs");
	}
	const sequence = seqHi * 0x1_0000_0000 + seqLo;
	let key: string | null = null;
	let start = 0;
	if (code === 2) {
		const carriedStart = readPositiveUint64(bytes, offset + HEADER_BYTES);
		if (keyLength === 0 || sequence < 1 || carriedStart === undefined) throw new TypeError("sequenced frame differs");
		start = carriedStart;
		const keyStart = offset + keyOffset;
		if (
			cachedKey !== undefined &&
			cachedKey.bytes.byteLength === keyLength &&
			bytesMatchAt(bytes, keyStart, cachedKey.bytes, keyLength)
		) {
			key = cachedKey.key;
		} else {
			key = decodeKeyBytes(bytes, keyStart, keyLength);
			updateCachedKey?.(key, keyStart, keyLength);
		}
	} else {
		if (keyLength !== 0 || sequence !== 0) throw new TypeError("unordered frame differs");
	}
	return {
		class: deliveryClass,
		key,
		payload: bytes.slice(offset + keyOffset + keyLength),
		sequence,
		start,
	};
}

/**
 * Decode only the canonical version-1 ephemeral frame.
 * @param bytes Candidate canonical bytes.
 * @returns A detached decoded frame.
 */
export function decodeEphemeralFrame(bytes: Uint8Array): EphemeralFrame {
	if (!(bytes instanceof Uint8Array)) throw new TypeError("ephemeral frame bytes differ");
	return decodeEphemeralFrameAt(bytes, 0);
}

/**
 * Inspect the delivery class carried by a canonical ephemeral frame or authority envelope (v1, v2, v3, or compact v4).
 * Malformed inputs remain the channel decoder's responsibility and therefore return undefined.
 * @param bytes Candidate transport bytes.
 * @returns The canonical delivery class, or undefined when the bytes are not a valid frame.
 */
export function inspectEphemeralDeliveryClass(bytes: Uint8Array): EphemeralDeliveryClass | undefined {
	if (!(bytes instanceof Uint8Array)) return undefined;
	const length = bytes.byteLength;
	if (length < HEADER_BYTES) return undefined;
	const version = bytes[0];
	if (version === COMPACT_AUTHORITY_FRAME_VERSION) {
		if (length < COMPACT_FIXED_HEADER_BYTES + 1) return undefined;
		const flags = bytes[1] as number;
		if ((flags & ~COMPACT_FLAGS_MASK) !== 0) return undefined;
		const code = flags & 0x03;
		if (code !== 1 && code !== 2 && code !== 3) return undefined;
		const hasPrev = (flags & COMPACT_FLAG_HAS_PREV) !== 0;
		let cursor = COMPACT_FIXED_HEADER_BYTES + (hasPrev ? COMPACT_CONTEXT_TAG_BYTES : 0);
		if (cursor >= length) return undefined;
		const epochDecoded = readCanonicalVarUint(bytes, cursor);
		if (epochDecoded === undefined) return undefined;
		if (hasPrev && epochDecoded.value < 1) return undefined;
		cursor = epochDecoded.nextOffset;
		if (code === 2) {
			const startDecoded = readCanonicalVarUint(bytes, cursor);
			if (startDecoded === undefined || startDecoded.value < 1) return undefined;
			const seqDecoded = readCanonicalVarUint(bytes, startDecoded.nextOffset);
			if (seqDecoded === undefined || seqDecoded.value < 1) return undefined;
			cursor = seqDecoded.nextOffset;
			if (cursor >= length) return undefined;
			const keyLength = bytes[cursor] as number;
			cursor += 1;
			if (keyLength === 0 || keyLength > KEY_BYTES_LIMIT || cursor + keyLength > length) return undefined;
			let ascii = true;
			for (let i = 0; i < keyLength; i += 1) {
				if ((bytes[cursor + i] as number) >= 0x80) {
					ascii = false;
					break;
				}
			}
			if (!ascii) {
				try {
					decodeKeyBytes(bytes, cursor, keyLength);
				} catch {
					return undefined;
				}
			}
			return "unreliable-sequenced";
		}
		return code === 3 ? "reliable-unordered" : "unreliable-unordered";
	}
	let offset: number;
	if (version === FRAME_VERSION) {
		offset = 0;
	} else if (version === AUTHORITY_FRAME_VERSION) {
		offset = AUTHORITY_HEADER_BYTES;
	} else if (version === ADJACENT_AUTHORITY_FRAME_VERSION) {
		offset = ADJACENT_AUTHORITY_HEADER_BYTES;
	} else {
		return undefined;
	}
	if (length < offset + HEADER_BYTES || bytes[offset] !== FRAME_VERSION) return undefined;
	const code = bytes[offset + 1];
	if (code !== 1 && code !== 2 && code !== 3) return undefined;
	const keyLength = ((bytes[offset + 2] as number) << 8) | (bytes[offset + 3] as number);
	const seqHi =
		(((bytes[offset + 4] as number) << 24) |
			((bytes[offset + 5] as number) << 16) |
			((bytes[offset + 6] as number) << 8) |
			(bytes[offset + 7] as number)) >>>
		0;
	const seqLo =
		(((bytes[offset + 8] as number) << 24) |
			((bytes[offset + 9] as number) << 16) |
			((bytes[offset + 10] as number) << 8) |
			(bytes[offset + 11] as number)) >>>
		0;
	const payloadLength =
		(((bytes[offset + 12] as number) << 24) |
			((bytes[offset + 13] as number) << 16) |
			((bytes[offset + 14] as number) << 8) |
			(bytes[offset + 15] as number)) >>>
		0;
	const keyOffset = offset + HEADER_BYTES + (code === 2 ? START_BYTES : 0);
	if (seqHi > 0x1fffff || length !== keyOffset + keyLength + payloadLength) return undefined;
	if (code === 2) {
		if (keyLength === 0 || keyLength > KEY_BYTES_LIMIT || (seqHi === 0 && seqLo === 0)) return undefined;
		if (readPositiveUint64(bytes, offset + HEADER_BYTES) === undefined) return undefined;
		let ascii = true;
		for (let i = 0; i < keyLength; i += 1) {
			if ((bytes[keyOffset + i] as number) >= 0x80) {
				ascii = false;
				break;
			}
		}
		if (!ascii) {
			try {
				decodeKeyBytes(bytes, keyOffset, keyLength);
			} catch {
				return undefined;
			}
		}
		return "unreliable-sequenced";
	}
	if (keyLength !== 0 || seqHi !== 0 || seqLo !== 0) return undefined;
	return code === 3 ? "reliable-unordered" : "unreliable-unordered";
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let index = 0; index < left.byteLength; index += 1) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

function sequencedCoalesceKey(key: string, recipients: "all" | readonly string[]): string {
	if (recipients === "all") return `A:${key}`;
	let composite = `T:${key.length}:${key}:`;
	for (let index = 0; index < recipients.length; index += 1) {
		const peerId = recipients[index] as string;
		if (index > 0) composite += ",";
		composite += `${peerId.length}:${peerId}`;
	}
	return composite;
}

function authorityBoundPort(port: EphemeralTransportPort): AuthorityBoundTransportPort | undefined {
	const candidate = port as Partial<AuthorityBoundTransportPort>;
	const members = [
		candidate.authorForPeer,
		candidate.currentAuthority,
		candidate.isCurrentWriter,
		candidate.onPeerDisconnect,
	];
	if (members.every((member) => member === undefined)) return undefined;
	if (members.some((member) => typeof member !== "function")) {
		throw new TypeError("ephemeral authority transport differs");
	}
	return candidate as AuthorityBoundTransportPort;
}

function hexBytes(value: unknown): Uint8Array | undefined {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) return undefined;
	const bytes = new Uint8Array(32);
	for (let index = 0; index < bytes.byteLength; index += 1) {
		const parsed = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
		if (!Number.isSafeInteger(parsed)) return undefined;
		bytes[index] = parsed;
	}
	return bytes;
}

function authoritySnapshot(value: unknown, cached?: ResolvedAuthorityContext): ResolvedAuthorityContext | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as Partial<EphemeralAuthorityContext>;
	if (
		cached !== undefined &&
		candidate.objectId === cached.objectId &&
		candidate.epoch === cached.epoch &&
		candidate.anchorDigest === cached.anchorDigest &&
		candidate.aclDigest === cached.aclDigest
	) {
		return cached;
	}
	const anchorDigestBytes = hexBytes(candidate.anchorDigest);
	const aclDigestBytes = hexBytes(candidate.aclDigest);
	if (
		anchorDigestBytes === undefined ||
		aclDigestBytes === undefined ||
		typeof candidate.objectId !== "string" ||
		candidate.objectId.length === 0 ||
		!isWellFormedUnicode(candidate.objectId) ||
		typeof candidate.epoch !== "number" ||
		!Number.isSafeInteger(candidate.epoch) ||
		candidate.epoch < 0
	) {
		return undefined;
	}
	const headerPrefix = new Uint8Array(AUTHORITY_HEADER_BYTES);
	const epochHi = Math.floor(candidate.epoch / 0x1_0000_0000);
	const epochLo = candidate.epoch >>> 0;
	headerPrefix[0] = AUTHORITY_FRAME_VERSION;
	headerPrefix[1] = (epochHi >>> 24) & 0xff;
	headerPrefix[2] = (epochHi >>> 16) & 0xff;
	headerPrefix[3] = (epochHi >>> 8) & 0xff;
	headerPrefix[4] = epochHi & 0xff;
	headerPrefix[5] = (epochLo >>> 24) & 0xff;
	headerPrefix[6] = (epochLo >>> 16) & 0xff;
	headerPrefix[7] = (epochLo >>> 8) & 0xff;
	headerPrefix[8] = epochLo & 0xff;
	headerPrefix.set(anchorDigestBytes, 9);
	headerPrefix.set(aclDigestBytes, 41);
	const contextTag = deriveContextTagBytes(candidate.objectId, candidate.epoch, anchorDigestBytes, aclDigestBytes);
	const epochVarLen = varUintByteLength(candidate.epoch);
	const compactHeaderPrefix = new Uint8Array(COMPACT_FIXED_HEADER_BYTES + epochVarLen);
	compactHeaderPrefix[0] = COMPACT_AUTHORITY_FRAME_VERSION;
	compactHeaderPrefix[1] = 0;
	compactHeaderPrefix.set(contextTag, 2);
	writeVarUint(compactHeaderPrefix, COMPACT_FIXED_HEADER_BYTES, candidate.epoch);
	return Object.freeze({
		aclDigest: candidate.aclDigest as string,
		aclDigestBytes,
		anchorDigest: candidate.anchorDigest as string,
		anchorDigestBytes,
		compactHeaderPrefix,
		contextTag,
		epoch: candidate.epoch,
		headerPrefix,
		objectId: candidate.objectId,
	});
}

function buildAdjacentHeaderPrefix(
	authority: ResolvedAuthorityContext,
	previous: ResolvedAuthorityContext
): Uint8Array {
	const prefix = new Uint8Array(ADJACENT_AUTHORITY_HEADER_BYTES);
	prefix.set(authority.headerPrefix, 0);
	prefix[0] = ADJACENT_AUTHORITY_FRAME_VERSION;
	prefix.set(previous.anchorDigestBytes, AUTHORITY_HEADER_BYTES);
	prefix.set(previous.aclDigestBytes, AUTHORITY_HEADER_BYTES + 32);
	return prefix;
}

function buildAdjacentCompactHeaderPrefix(
	authority: ResolvedAuthorityContext,
	previous: ResolvedAuthorityContext
): Uint8Array {
	const epochVarLen = varUintByteLength(authority.epoch);
	const prefix = new Uint8Array(COMPACT_FIXED_HEADER_BYTES + COMPACT_CONTEXT_TAG_BYTES + epochVarLen);
	prefix[0] = COMPACT_AUTHORITY_FRAME_VERSION;
	prefix[1] = COMPACT_FLAG_HAS_PREV;
	prefix.set(authority.contextTag, 2);
	prefix.set(previous.contextTag, COMPACT_FIXED_HEADER_BYTES);
	writeVarUint(prefix, COMPACT_FIXED_HEADER_BYTES + COMPACT_CONTEXT_TAG_BYTES, authority.epoch);
	return prefix;
}

function encodeCompactAuthorityFrameRaw(
	deliveryClass: EphemeralDeliveryClass,
	start: number,
	sequence: number,
	key: Uint8Array,
	payload: Uint8Array,
	prefix: Uint8Array
): Uint8Array {
	const code = CLASS_TO_CODE[deliveryClass];
	const prefixLen = prefix.byteLength;
	const payloadLen = payload.byteLength;
	if (code === 2) {
		const keyLen = key.byteLength;
		const output = new Uint8Array(
			prefixLen + varUintByteLength(start) + varUintByteLength(sequence) + 1 + keyLen + payloadLen
		);
		output.set(prefix, 0);
		output[1] = (prefix[1] as number) | 2;
		let cursor = writeVarUint(output, writeVarUint(output, prefixLen, start), sequence);
		output[cursor] = keyLen;
		cursor += 1;
		output.set(key, cursor);
		cursor += keyLen;
		if (payloadLen > 0) output.set(payload, cursor);
		return output;
	}
	const output = new Uint8Array(prefixLen + payloadLen);
	output.set(prefix, 0);
	output[1] = (prefix[1] as number) | code;
	if (payloadLen > 0) output.set(payload, prefixLen);
	return output;
}

/** Compare 32-byte contextTag at bytes[offset..offset+31] against expectedTag[0..31]. */
function matchesContextTagAt(bytes: Uint8Array, offset: number, expectedTag: Uint8Array): boolean {
	for (let i = 0; i < 32; i += 4) {
		if (
			bytes[offset + i] !== expectedTag[i] ||
			bytes[offset + i + 1] !== expectedTag[i + 1] ||
			bytes[offset + i + 2] !== expectedTag[i + 2] ||
			bytes[offset + i + 3] !== expectedTag[i + 3]
		) {
			return false;
		}
	}
	return true;
}

function sameAuthority(left: ResolvedAuthorityContext, right: ResolvedAuthorityContext): boolean {
	return (
		left === right ||
		(left.aclDigest === right.aclDigest &&
			left.anchorDigest === right.anchorDigest &&
			left.epoch === right.epoch &&
			left.objectId === right.objectId)
	);
}

/**
 * Encode one authority-bound frame using pre-encoded authority header prefixes (zero DataViews).
 * @param deliveryClass Delivery class.
 * @param start Start of the sender that counts the sequence.
 * @param sequence Sequence number.
 * @param key Pre-encoded UTF-8 key bytes.
 * @param payload Payload bytes.
 * @param prefix Pre-encoded 73-byte v2 or 137-byte v3 header prefix.
 * @returns Canonical detached bytes.
 */
function encodeAuthorityFrameRaw(
	deliveryClass: EphemeralDeliveryClass,
	start: number,
	sequence: number,
	key: Uint8Array,
	payload: Uint8Array,
	prefix: Uint8Array
): Uint8Array {
	const headerBytes = prefix.byteLength;
	const output = new Uint8Array(
		headerBytes + HEADER_BYTES + startBytes(deliveryClass) + key.byteLength + payload.byteLength
	);
	output.set(prefix, 0);
	writeEphemeralFrameRaw(output, headerBytes, deliveryClass, start, sequence, key, payload);
	return output;
}

/** Compare 72 bytes of [epoch(8), anchor(32), acl(32)] at bytes[1..72] against context.headerPrefix[1..72]. */
function matchesCurrentTag(bytes: Uint8Array, context: ResolvedAuthorityContext): boolean {
	const prefix = context.headerPrefix;
	for (let i = 1; i < AUTHORITY_HEADER_BYTES; i += 4) {
		if (
			bytes[i] !== prefix[i] ||
			bytes[i + 1] !== prefix[i + 1] ||
			bytes[i + 2] !== prefix[i + 2] ||
			bytes[i + 3] !== prefix[i + 3]
		) {
			return false;
		}
	}
	return true;
}

/** Compare a v3 frame's carried preceding context (epoch - 1 + 64 digest bytes at 73..136) against context. */
function matchesPreviousTag(bytes: Uint8Array, epoch: number, context: ResolvedAuthorityContext): boolean {
	if (epoch - 1 !== context.epoch) return false;
	const prefix = context.headerPrefix;
	for (let i = 0; i < 64; i += 4) {
		if (
			bytes[AUTHORITY_HEADER_BYTES + i] !== prefix[9 + i] ||
			bytes[AUTHORITY_HEADER_BYTES + i + 1] !== prefix[10 + i] ||
			bytes[AUTHORITY_HEADER_BYTES + i + 2] !== prefix[11 + i] ||
			bytes[AUTHORITY_HEADER_BYTES + i + 3] !== prefix[12 + i]
		) {
			return false;
		}
	}
	return true;
}

function newReceiveBucket(now: number, limits: ReceiveRateLimits): ReceiveBucket {
	return {
		byteTokens: limits.burstBytes,
		lastRefill: now,
		lastSeen: now,
		messageTokens: limits.burstMessages,
	};
}

function monotonicNow(): number {
	return globalThis.performance.now();
}

function chargeReceiveBucket(
	bucket: ReceiveBucket,
	byteLength: number,
	now: number,
	limits: ReceiveRateLimits
): boolean {
	const elapsedMs = Math.max(0, now - bucket.lastRefill);
	if (elapsedMs > 0) {
		bucket.messageTokens = Math.min(
			limits.burstMessages,
			bucket.messageTokens + (elapsedMs * limits.messagesPerSecond) / RECEIVE_REFILL_MS
		);
		bucket.byteTokens = Math.min(
			limits.burstBytes,
			bucket.byteTokens + (elapsedMs * limits.bytesPerSecond) / RECEIVE_REFILL_MS
		);
		bucket.lastRefill = now;
	}
	bucket.lastSeen = now;
	if (bucket.messageTokens < 1 || bucket.byteTokens < byteLength) return false;
	bucket.messageTokens -= 1;
	bucket.byteTokens -= byteLength;
	return true;
}

/**
 * Create the shared bounded channel used by controlled tests and the node adapter.
 * @param port Private authenticated transport port.
 * @param options Closed resource limits.
 * @returns One isolated ephemeral channel.
 */
export function createEphemeralChannel(
	port: EphemeralTransportPort,
	options: EphemeralChannelOptions
): EphemeralChannel {
	if (
		typeof options !== "object" ||
		options === null ||
		!allowedKeys(
			options,
			["maxMessageBytes", "maxSequencedKeys", "maxSequencedSenders"],
			["receiveRateLimit", "wireVersion"]
		)
	) {
		throw new TypeError("ephemeral options differ");
	}
	const wireVersion: EphemeralWireVersion = options.wireVersion === undefined ? 3 : options.wireVersion;
	if (wireVersion !== 3 && wireVersion !== 4) {
		throw new TypeError("ephemeral wireVersion differs");
	}
	const writerReceiveLimits = parseReceiveRateLimit(options.receiveRateLimit);
	const maxMessageBytes = requireSafePositive(options.maxMessageBytes, MESSAGE_BYTES_LIMIT, "maxMessageBytes");
	const maxSequencedKeys = requireSafePositive(options.maxSequencedKeys, SEQUENCED_KEYS_LIMIT, "maxSequencedKeys");
	const maxSequencedSenders = requireSafePositive(
		options.maxSequencedSenders,
		SEQUENCED_KEYS_LIMIT - 1,
		"maxSequencedSenders"
	);
	// A sender that starts again keeps its entries of up to SENDER_STARTS_MAX starts within one epoch.
	if ((maxSequencedSenders + 1) * maxSequencedKeys > SEQUENCED_KEYS_LIMIT) {
		throw new TypeError("ephemeral sequenced allocation exceeds the retained-entry limit");
	}
	if (typeof port.maxEnvelopeBytes !== "function" || typeof port.send !== "function")
		throw new TypeError("ephemeral transport differs");
	const v3Port = authorityBoundPort(port);
	let installedAuthority = v3Port === undefined ? undefined : authoritySnapshot(v3Port.currentAuthority());
	if (v3Port !== undefined && installedAuthority === undefined) {
		throw new TypeError("ephemeral authority differs");
	}

	let closed = false;
	let drainingReliable = false;
	let drainingUnreliable = false;
	let reliableGeneration = 0;
	let reliableTransportController = new AbortController();
	const unreliableTransportController = new AbortController();
	let cancelActiveReliable: (() => void) | undefined;
	let cancelActiveUnreliable: (() => void) | undefined;
	let activeEntries = 0;
	const localStart = nextSenderStart();
	let nextSequence = 1;
	const reliableIdleWaiters = new Set<() => void>();
	// Lazily allocated only when a reliable-unordered publisher actually blocks on queue capacity.
	let queueSpace: Promise<void> | undefined;
	let resolveQueueSpace: (() => void) | undefined;
	const notifyQueueSpace = (): void => {
		if (resolveQueueSpace !== undefined) {
			const resolve = resolveQueueSpace;
			resolveQueueSpace = undefined;
			queueSpace = undefined;
			resolve();
		}
	};
	const waitForQueueSpace = (): Promise<void> => {
		if (queueSpace === undefined) {
			queueSpace = new Promise<void>((resolve) => {
				resolveQueueSpace = resolve;
			});
		}
		return queueSpace;
	};
	const reliableQueue: QueueEntry[] = [];
	// Fixed 256-slot circular ring buffer for unreliable outbound frames (O(1) push/pop, zero Array.shift).
	const unreliableRing = new Array<QueueEntry | undefined>(QUEUE_CAPACITY);
	let unreliableHead = 0;
	let unreliableTail = 0;
	let unreliableLength = 0;
	const pushUnreliable = (entry: QueueEntry): void => {
		unreliableRing[unreliableTail] = entry;
		unreliableTail = (unreliableTail + 1) & (QUEUE_CAPACITY - 1);
		unreliableLength += 1;
	};
	const shiftUnreliable = (): QueueEntry | undefined => {
		if (unreliableLength === 0) return undefined;
		const entry = unreliableRing[unreliableHead];
		unreliableRing[unreliableHead] = undefined;
		unreliableHead = (unreliableHead + 1) & (QUEUE_CAPACITY - 1);
		unreliableLength -= 1;
		return entry;
	};
	const queuedSequenced = new Map<string, QueueEntry>();
	const retainedEntryCount = (): number => activeEntries + reliableQueue.length + unreliableLength;
	const localSequencedKeys = new Set<string>();
	const localKeyBytes = new Map<string, LocalKeyCacheEntry>();
	const senderLastKey = new Map<string, RemoteKeyCacheEntry>();
	const remoteWatermarks = new Map<string, SenderWatermarks>();
	const writerBuckets = new Map<string, ReceiveBucket>();
	const deleteWriterBucket = (author: string): void => {
		writerBuckets.delete(author);
	};
	const clearWriterBuckets = (): void => {
		writerBuckets.clear();
	};
	let rejectedBucket = newReceiveBucket(monotonicNow(), DEFAULT_RECEIVE_RATE_LIMITS);
	// Adjacent-epoch window. A frame is valid in the context it was sent under and, when it carries
	// one, in the sender's immediately preceding installed context. A receiver accepts it only if one
	// of those equals a context the receiver itself installed: its current one, or the one it held
	// immediately before (epoch - 1). Writer authorization always uses the receiver's current
	// authority, so a sender removed by an installed successor is refused at once.
	let previousAuthority: ResolvedAuthorityContext | undefined;
	let adjacentHeaderPrefix: Uint8Array | undefined;
	let adjacentCompactHeaderPrefix: Uint8Array | undefined;
	// Per sender: the latest receiver-installed context epoch an accepted frame of it matched. Once a
	// sender has been accepted under the receiver's current context, its frames that match only the
	// previous context are outside its window (reordered or replayed) and are refused.
	const senderContexts = new Map<string, number>();
	let lastSenderPrune = Number.NEGATIVE_INFINITY;
	const forgetSender = (sender: string): void => {
		senderContexts.delete(sender);
		remoteWatermarks.delete(sender);
		senderLastKey.delete(sender);
	};
	const pruneSenders = (): void => {
		lastSenderPrune = monotonicNow();
		for (const sender of new Set([...senderContexts.keys(), ...remoteWatermarks.keys()])) {
			let writer = false;
			try {
				const author = v3Port?.authorForPeer(sender);
				writer = author !== undefined && v3Port?.isCurrentWriter(author) === true;
			} catch {
				// Uncertain roster evidence retains no window state.
			}
			if (!writer) forgetSender(sender);
		}
	};
	const senderContextRoom = (): boolean => {
		if (senderContexts.size < SENDER_CONTEXT_CAPACITY) return true;
		if (monotonicNow() - lastSenderPrune < RECEIVE_REFILL_MS) return false;
		pruneSenders();
		return senderContexts.size < SENDER_CONTEXT_CAPACITY;
	};
	const observeAuthority = (authority: ResolvedAuthorityContext): void => {
		if (installedAuthority !== undefined && sameAuthority(installedAuthority, authority)) return;
		const adjacent =
			installedAuthority !== undefined &&
			installedAuthority.objectId === authority.objectId &&
			installedAuthority.epoch + 1 === authority.epoch;
		previousAuthority = adjacent ? installedAuthority : undefined;
		adjacentHeaderPrefix =
			adjacent && installedAuthority !== undefined
				? buildAdjacentHeaderPrefix(authority, installedAuthority)
				: undefined;
		adjacentCompactHeaderPrefix =
			adjacent && installedAuthority !== undefined
				? buildAdjacentCompactHeaderPrefix(authority, installedAuthority)
				: undefined;
		installedAuthority = authority;
		clearWriterBuckets();
		rejectedBucket = newReceiveBucket(monotonicNow(), DEFAULT_RECEIVE_RATE_LIMITS);
		if (!adjacent) {
			// Any other change (jump, same-epoch replacement, rollback, other object) keeps no window.
			remoteWatermarks.clear();
			senderContexts.clear();
			senderLastKey.clear();
			return;
		}
		// Every frame that can still match is tagged epoch - 1 or later. Floors and replay state that
		// only describe earlier contexts can no longer refuse anything and are dropped; the rest is kept,
		// so nothing delivered under a context still inside the window can be delivered again.
		const oldest = authority.epoch - 1;
		for (const [sender, epoch] of senderContexts) if (epoch < oldest) senderContexts.delete(sender);
		for (const [sender, watermarks] of remoteWatermarks) {
			if (watermarks.newestEpoch() < oldest) remoteWatermarks.delete(sender);
		}
		pruneSenders();
	};
	const fitsEnvelope = (byteLength: number, deliveryClass: EphemeralDeliveryClass): boolean => {
		if (byteLength > maxMessageBytes) return false;
		try {
			const bound = port.maxEnvelopeBytes(deliveryClass);
			return Number.isSafeInteger(bound) && byteLength <= bound;
		} catch {
			return false;
		}
	};
	// The preceding context is claimed only while this peer is still a writer under its current one and
	// some recipient has not yet been accepted here under that current context (it may still hold only
	// the preceding one). A recipient accepted under the current context has installed it.
	const claimsPrevious = (authority: ResolvedAuthorityContext, recipients: "all" | readonly string[]): boolean => {
		try {
			const author = v3Port?.authorForPeer(port.localPeerId);
			if (author === undefined || v3Port?.isCurrentWriter(author) !== true) return false;
			const peers = recipients === "all" ? port.authorizedPeers() : recipients;
			return peers.some((peerId) => (senderContexts.get(peerId) ?? -1) < authority.epoch);
		} catch {
			return false;
		}
	};
	const subscribers = new Set<(frame: DeliveredEphemeralFrame) => void>();
	const counters: MutableStats = {
		authorityMismatch: 0,
		delivered: 0,
		dropped: 0,
		malformed: 0,
		overLimit: 0,
		published: 0,
		rateLimited: 0,
		received: 0,
		stale: 0,
		subscriberFailures: 0,
		unauthorized: 0,
	};

	const unsubscribe = port.onMessage(({ bytes, sender }) => {
		if (closed) return;
		counters.received += 1;
		let authority: ResolvedAuthorityContext | undefined;
		if (v3Port !== undefined) {
			authority = authoritySnapshot(v3Port.currentAuthority(), installedAuthority);
			if (authority === undefined) {
				counters.authorityMismatch += 1;
				return;
			}
			if (authority !== installedAuthority) observeAuthority(authority);
			const now = monotonicNow();
			const author = v3Port.authorForPeer(sender);
			if (author === undefined || !v3Port.isCurrentWriter(author)) {
				if (author !== undefined) deleteWriterBucket(author);
				if (!chargeReceiveBucket(rejectedBucket, bytes.byteLength, now, DEFAULT_RECEIVE_RATE_LIMITS)) {
					counters.rateLimited += 1;
					return;
				}
				counters.authorityMismatch += 1;
				counters.unauthorized += 1;
				return;
			}
			let bucket = writerBuckets.get(author);
			if (bucket !== undefined && now - bucket.lastSeen >= WRITER_BUCKET_IDLE_MS) {
				deleteWriterBucket(author);
				bucket = undefined;
			}
			if (bucket === undefined) {
				for (const [retainedAuthor, retained] of writerBuckets) {
					if (now - retained.lastSeen >= WRITER_BUCKET_IDLE_MS || !v3Port.isCurrentWriter(retainedAuthor)) {
						deleteWriterBucket(retainedAuthor);
					}
				}
				if (writerBuckets.size >= WRITER_BUCKET_CAPACITY) {
					counters.rateLimited += 1;
					return;
				}
				bucket = newReceiveBucket(now, writerReceiveLimits);
				writerBuckets.set(author, bucket);
			}
			const charged = chargeReceiveBucket(bucket, bytes.byteLength, now, writerReceiveLimits);
			if (!charged) {
				counters.rateLimited += 1;
				return;
			}
		}
		if (bytes.byteLength > maxMessageBytes) {
			counters.overLimit += 1;
			return;
		}
		let frame: DecodedInnerFrame;
		let tagEpoch = 0;
		let matchedEpoch: number | undefined;
		let senderFloor: number | undefined;
		let keyByteOffset = HEADER_BYTES + START_BYTES;
		let keyByteLength = 0;
		const cachedKey = senderLastKey.get(sender);
		try {
			if (v3Port === undefined) {
				if (!(bytes instanceof Uint8Array)) throw new TypeError("ephemeral frame bytes differ");
				frame = decodeEphemeralFrameAt(bytes, 0, cachedKey);
				keyByteLength = ((bytes[2] as number) << 8) | (bytes[3] as number);
			} else {
				if (authority === undefined || !(bytes instanceof Uint8Array))
					throw new TypeError("ephemeral authority differs");
				const version = bytes[0];
				if (version === COMPACT_AUTHORITY_FRAME_VERSION) {
					const totalLen = bytes.byteLength;
					if (totalLen < COMPACT_FIXED_HEADER_BYTES + 1) {
						throw new TypeError("ephemeral compact authority frame differs");
					}
					const flags = bytes[1] as number;
					if ((flags & ~COMPACT_FLAGS_MASK) !== 0) {
						throw new TypeError("ephemeral compact flags differ");
					}
					const code = flags & 0x03;
					let deliveryClass: EphemeralDeliveryClass;
					if (code === 2) deliveryClass = "unreliable-sequenced";
					else if (code === 1) deliveryClass = "unreliable-unordered";
					else if (code === 3) deliveryClass = "reliable-unordered";
					else throw new TypeError("ephemeral delivery class differs");
					const hasPrev = (flags & COMPACT_FLAG_HAS_PREV) !== 0;
					let cursor = COMPACT_FIXED_HEADER_BYTES + (hasPrev ? COMPACT_CONTEXT_TAG_BYTES : 0);
					if (cursor >= totalLen) throw new TypeError("ephemeral compact authority frame differs");
					const epochDecoded = readCanonicalVarUint(bytes, cursor);
					if (epochDecoded === undefined) throw new TypeError("ephemeral compact epoch differs");
					const epoch = epochDecoded.value;
					if (hasPrev && epoch < 1) throw new TypeError("ephemeral previous authority epoch differs");
					cursor = epochDecoded.nextOffset;
					let start = 0;
					let sequence = 0;
					let key: string | null = null;
					if (code === 2) {
						const startDecoded = readCanonicalVarUint(bytes, cursor);
						if (startDecoded === undefined || startDecoded.value < 1) {
							throw new TypeError("sequenced frame differs");
						}
						start = startDecoded.value;
						const seqDecoded = readCanonicalVarUint(bytes, startDecoded.nextOffset);
						if (seqDecoded === undefined || seqDecoded.value < 1) {
							throw new TypeError("sequenced frame differs");
						}
						sequence = seqDecoded.value;
						cursor = seqDecoded.nextOffset;
						if (cursor >= totalLen) throw new TypeError("sequenced frame differs");
						const keyLen = bytes[cursor] as number;
						cursor += 1;
						if (keyLen === 0 || keyLen > KEY_BYTES_LIMIT || cursor + keyLen > totalLen) {
							throw new TypeError("sequenced frame differs");
						}
						keyByteOffset = cursor;
						keyByteLength = keyLen;
						if (
							cachedKey !== undefined &&
							cachedKey.bytes.byteLength === keyLen &&
							bytesMatchAt(bytes, cursor, cachedKey.bytes, keyLen)
						) {
							key = cachedKey.key;
						} else {
							key = decodeKeyBytes(bytes, cursor, keyLen);
						}
						cursor += keyLen;
					}
					const exact = epoch === authority.epoch && matchesContextTagAt(bytes, 2, authority.contextTag);
					const ahead =
						!exact &&
						hasPrev &&
						epoch - 1 === authority.epoch &&
						matchesContextTagAt(bytes, COMPACT_FIXED_HEADER_BYTES, authority.contextTag);
					const behind =
						!exact &&
						!ahead &&
						previousAuthority !== undefined &&
						epoch === previousAuthority.epoch &&
						matchesContextTagAt(bytes, 2, previousAuthority.contextTag);
					if (!exact && !ahead && !behind) {
						counters.authorityMismatch += 1;
						return;
					}
					matchedEpoch = behind ? authority.epoch - 1 : authority.epoch;
					senderFloor = senderContexts.get(sender);
					if (senderFloor !== undefined && matchedEpoch < senderFloor) {
						counters.authorityMismatch += 1;
						return;
					}
					if ((ahead || behind) && senderFloor === undefined && !senderContextRoom()) {
						counters.authorityMismatch += 1;
						return;
					}
					frame = {
						class: deliveryClass,
						key,
						payload: bytes.slice(cursor),
						sequence,
						start,
					};
					tagEpoch = epoch;
				} else {
					const headerBytes =
						version === AUTHORITY_FRAME_VERSION
							? AUTHORITY_HEADER_BYTES
							: version === ADJACENT_AUTHORITY_FRAME_VERSION
								? ADJACENT_AUTHORITY_HEADER_BYTES
								: undefined;
					if (headerBytes === undefined || bytes.byteLength <= headerBytes) {
						throw new TypeError("ephemeral authority frame differs");
					}
					const epochHi =
						(((bytes[1] as number) << 24) |
							((bytes[2] as number) << 16) |
							((bytes[3] as number) << 8) |
							(bytes[4] as number)) >>>
						0;
					const epochLo =
						(((bytes[5] as number) << 24) |
							((bytes[6] as number) << 16) |
							((bytes[7] as number) << 8) |
							(bytes[8] as number)) >>>
						0;
					if (epochHi > 0x1fffff) throw new TypeError("ephemeral authority epoch differs");
					const epoch = epochHi * 0x1_0000_0000 + epochLo;
					if (version === ADJACENT_AUTHORITY_FRAME_VERSION && epoch < 1) {
						throw new TypeError("ephemeral previous authority epoch differs");
					}
					keyByteOffset = headerBytes + HEADER_BYTES + START_BYTES;
					frame = decodeEphemeralFrameAt(bytes, headerBytes, cachedKey);
					keyByteLength = ((bytes[headerBytes + 2] as number) << 8) | (bytes[headerBytes + 3] as number);
					const exact = matchesCurrentTag(bytes, authority);
					const ahead =
						!exact && version === ADJACENT_AUTHORITY_FRAME_VERSION && matchesPreviousTag(bytes, epoch, authority);
					const behind =
						!exact && !ahead && previousAuthority !== undefined && matchesCurrentTag(bytes, previousAuthority);
					if (!exact && !ahead && !behind) {
						counters.authorityMismatch += 1;
						return;
					}
					matchedEpoch = behind ? authority.epoch - 1 : authority.epoch;
					senderFloor = senderContexts.get(sender);
					// Only a frame matching the previous context can be below the floor.
					if (senderFloor !== undefined && matchedEpoch < senderFloor) {
						counters.authorityMismatch += 1;
						return;
					}
					if ((ahead || behind) && senderFloor === undefined && !senderContextRoom()) {
						// No floor can be kept for this sender, so it gets no adjacent-epoch window.
						counters.authorityMismatch += 1;
						return;
					}
					tagEpoch = epoch;
				}
			}
		} catch {
			counters.malformed += 1;
			return;
		}
		// A sender first accepted under a later receiver context than before: its replay state for frames
		// tagged with earlier contexts is retired (the floor refuses those from now on).
		const advancing = matchedEpoch !== undefined && senderFloor !== undefined && matchedEpoch > senderFloor;
		const retiredBefore = advancing && matchedEpoch !== undefined ? matchedEpoch : 0;
		if (v3Port === undefined && !port.isAuthorized(sender)) {
			counters.unauthorized += 1;
			return;
		}
		if (frame.class === "unreliable-sequenced") {
			if (frame.key === null) {
				counters.malformed += 1;
				return;
			}
			let senderWatermarks = remoteWatermarks.get(sender);
			// A sender counts from 1 again when it starts again, so only frames of the same start compare.
			const startWatermarks = senderWatermarks?.states.get(frame.start);
			const watermark = startWatermarks?.get(frame.key);
			if (watermark !== undefined && watermark.epoch >= retiredBefore) {
				if (frame.sequence <= watermark.sequence) {
					counters.stale += 1;
					return;
				}
			} else {
				if (
					senderWatermarks !== undefined &&
					senderWatermarks.floorEpoch >= retiredBefore &&
					senderWatermarks.mayBeGivenUp(frame.start)
				) {
					counters.stale += 1;
					return;
				}
				if (senderWatermarks === undefined && remoteWatermarks.size >= maxSequencedSenders) {
					counters.overLimit += 1;
					return;
				}
				let liveKeys = 0;
				for (const { epoch } of startWatermarks?.values() ?? []) if (epoch >= retiredBefore) liveKeys += 1;
				if (liveKeys >= maxSequencedKeys) {
					counters.overLimit += 1;
					return;
				}
			}
			if (senderWatermarks === undefined) {
				senderWatermarks = new SenderWatermarks();
				remoteWatermarks.set(sender, senderWatermarks);
			}
			if (advancing) senderWatermarks.retireBefore(retiredBefore);
			senderWatermarks.deliver(frame.start, frame.key, tagEpoch, frame.sequence);
			if (cachedKey === undefined || cachedKey.key !== frame.key) {
				if (cachedKey !== undefined) {
					cachedKey.key = frame.key;
					cachedKey.bytes = Uint8Array.prototype.slice.call(bytes, keyByteOffset, keyByteOffset + keyByteLength);
				} else if (senderLastKey.size < SENDER_CONTEXT_CAPACITY) {
					senderLastKey.set(sender, {
						key: frame.key,
						bytes: Uint8Array.prototype.slice.call(bytes, keyByteOffset, keyByteOffset + keyByteLength),
					});
				}
			}
		} else if (advancing) {
			const senderWatermarks = remoteWatermarks.get(sender);
			if (senderWatermarks !== undefined) {
				senderWatermarks.retireBefore(retiredBefore);
				if (senderWatermarks.newestEpoch() < retiredBefore) remoteWatermarks.delete(sender);
			}
		}
		if (matchedEpoch !== undefined && (senderFloor === undefined || matchedEpoch > senderFloor)) {
			if (senderFloor !== undefined || senderContexts.size < SENDER_CONTEXT_CAPACITY) {
				senderContexts.set(sender, matchedEpoch);
			}
		}
		if (subscribers.size === 0) return;
		counters.delivered += 1;
		const multipleSubscribers = subscribers.size > 1;
		for (const subscriber of subscribers) {
			try {
				subscriber({
					class: frame.class,
					key: frame.key,
					payload: multipleSubscribers ? frame.payload.slice() : frame.payload,
					sender,
					sequence: frame.sequence,
				});
			} catch {
				counters.subscriberFailures += 1;
			}
		}
	});
	const unsubscribePeerDisconnect =
		v3Port?.onPeerDisconnect((peerId) => {
			try {
				const author = v3Port.authorForPeer(peerId);
				if (
					author !== undefined &&
					!v3Port
						.authorizedPeers()
						.some((candidate) => candidate !== peerId && v3Port.authorForPeer(candidate) === author)
				) {
					deleteWriterBucket(author);
				}
			} catch {
				// Uncertain roster evidence cannot grant fresh receive capacity.
			}
		}) ?? ((): void => undefined);

	const drain = async (reliable: boolean): Promise<void> => {
		if ((reliable ? drainingReliable : drainingUnreliable) || closed) return;
		if (reliable) drainingReliable = true;
		else drainingUnreliable = true;
		try {
			while (!closed) {
				const entry = reliable ? reliableQueue.shift() : shiftUnreliable();
				if (entry === undefined) break;
				if (!reliable && entry.coalesceKey !== undefined) {
					queuedSequenced.delete(entry.coalesceKey);
				}
				activeEntries += 1;
				let accepted = false;
				let recipientsAuthorized = true;
				if (entry.recipients !== "all") {
					try {
						const authorized = port.authorizedPeers();
						recipientsAuthorized = entry.recipients.every((peerId) => authorized.includes(peerId));
					} catch {
						recipientsAuthorized = false;
					}
				}
				if (!recipientsAuthorized) {
					entry.resolve(false);
					activeEntries -= 1;
					notifyQueueSpace();
					continue;
				}
				const entrySignal = reliable ? reliableTransportController.signal : unreliableTransportController.signal;
				const attempts = entry.reliable ? RELIABLE_ATTEMPTS : 1;
				for (let attempt = 0; attempt < attempts && !closed && !entrySignal.aborted; attempt += 1) {
					let sendPromise: Promise<boolean>;
					try {
						sendPromise = port.send({
							bytes: entry.reliable ? entry.encoded.slice() : entry.encoded,
							class: entry.deliveryClass,
							recipients: entry.recipients,
							signal: entrySignal,
						});
					} catch {
						accepted = false;
						continue;
					}
					if (closed || entrySignal.aborted) {
						if (typeof (sendPromise as Promise<boolean> | undefined)?.then === "function") {
							void sendPromise.then(undefined, () => undefined);
						}
						accepted = false;
						break;
					}
					if (typeof (sendPromise as Promise<boolean> | undefined)?.then !== "function") {
						accepted = Boolean(sendPromise);
					} else {
						accepted = await new Promise<boolean>((resolve) => {
							let settled = false;
							const finish = (value: boolean): void => {
								if (settled) return;
								settled = true;
								if (reliable) cancelActiveReliable = undefined;
								else cancelActiveUnreliable = undefined;
								resolve(value);
							};
							const onCancel = (): void => finish(false);
							if (reliable) cancelActiveReliable = onCancel;
							else cancelActiveUnreliable = onCancel;
							sendPromise.then(
								(ok) => finish(ok),
								() => finish(false)
							);
						});
					}
					if (accepted) break;
				}
				if (accepted) counters.published += 1;
				else if (!entry.reliable) counters.dropped += 1;
				entry.resolve(accepted);
				activeEntries -= 1;
				notifyQueueSpace();
			}
		} finally {
			if (reliable) {
				drainingReliable = false;
				for (const resolve of reliableIdleWaiters) resolve();
				reliableIdleWaiters.clear();
			} else drainingUnreliable = false;
			if (!closed && (reliable ? reliableQueue.length > 0 : unreliableLength > 0)) void drain(reliable);
		}
	};

	const publishFor = (recipients: "all" | readonly string[], input: EphemeralPublishInput): Promise<boolean> => {
		if (closed) return Promise.resolve(false);
		if (!hasExactPublishKeys(input) || !isDeliveryClass(input.class) || !(input.payload instanceof Uint8Array)) {
			throw new TypeError("ephemeral publication differs");
		}
		const deliveryClass = input.class;
		const key = input.key;
		const payload = input.payload;
		let sequence = 0;
		let encodedKey: Uint8Array = EMPTY_KEY_BYTES;
		let cachedLocalKey: LocalKeyCacheEntry | undefined;
		if (deliveryClass === "unreliable-sequenced") {
			if (typeof key !== "string") throw new TypeError("sequenced publication key differs");
			cachedLocalKey = localKeyBytes.get(key);
			if (cachedLocalKey !== undefined) {
				encodedKey = cachedLocalKey.bytes;
			} else {
				try {
					encodedKey = keyBytes(key);
				} catch {
					counters.overLimit += 1;
					return Promise.resolve(false);
				}
				if (!localSequencedKeys.has(key) && localSequencedKeys.size >= maxSequencedKeys) {
					counters.overLimit += 1;
					return Promise.resolve(false);
				}
			}
			sequence = nextSequence;
			nextSequence += 1;
			if (!Number.isSafeInteger(nextSequence)) throw new RangeError("ephemeral sequence exhausted");
		} else if (key !== null) {
			throw new TypeError("unordered publication key differs");
		}
		let encoded: Uint8Array;
		if (v3Port === undefined) {
			encoded = encodeFrameRaw(deliveryClass, localStart, sequence, encodedKey, payload);
		} else {
			const authority = authoritySnapshot(v3Port.currentAuthority(), installedAuthority);
			if (authority === undefined) return Promise.resolve(false);
			if (authority !== installedAuthority) observeAuthority(authority);
			if (wireVersion === COMPACT_AUTHORITY_FRAME_VERSION) {
				const sequencedTailBytes =
					deliveryClass === "unreliable-sequenced"
						? varUintByteLength(localStart) + varUintByteLength(sequence) + 1 + encodedKey.byteLength
						: 0;
				const useAdjacent =
					adjacentCompactHeaderPrefix !== undefined &&
					previousAuthority !== undefined &&
					claimsPrevious(authority, recipients) &&
					fitsEnvelope(adjacentCompactHeaderPrefix.byteLength + sequencedTailBytes + payload.byteLength, deliveryClass);
				encoded = encodeCompactAuthorityFrameRaw(
					deliveryClass,
					localStart,
					sequence,
					encodedKey,
					payload,
					useAdjacent ? (adjacentCompactHeaderPrefix as Uint8Array) : authority.compactHeaderPrefix
				);
			} else {
				// Claim the preceding context only while still a writer under the current one, and only
				// when the larger frame fits; otherwise send the single-context frame.
				const useAdjacent =
					adjacentHeaderPrefix !== undefined &&
					previousAuthority !== undefined &&
					claimsPrevious(authority, recipients) &&
					fitsEnvelope(
						ADJACENT_AUTHORITY_HEADER_BYTES +
							HEADER_BYTES +
							startBytes(deliveryClass) +
							encodedKey.byteLength +
							payload.byteLength,
						deliveryClass
					);
				encoded = encodeAuthorityFrameRaw(
					deliveryClass,
					localStart,
					sequence,
					encodedKey,
					payload,
					useAdjacent ? (adjacentHeaderPrefix as Uint8Array) : authority.headerPrefix
				);
			}
		}
		const encodedSize = encoded.byteLength;
		if (encodedSize > maxMessageBytes) {
			counters.overLimit += 1;
			return Promise.resolve(false);
		}
		let classEnvelopeBytes: number;
		try {
			classEnvelopeBytes = port.maxEnvelopeBytes(deliveryClass);
		} catch {
			classEnvelopeBytes = 0;
		}
		if (!Number.isSafeInteger(classEnvelopeBytes) || classEnvelopeBytes < 1 || encodedSize > classEnvelopeBytes) {
			counters.overLimit += 1;
			return Promise.resolve(false);
		}
		if (deliveryClass === "unreliable-sequenced" && key !== null && cachedLocalKey === undefined) {
			localSequencedKeys.add(key);
			cachedLocalKey = { allCoalesceKey: `A:${key}`, bytes: encodedKey };
			localKeyBytes.set(key, cachedLocalKey);
		}
		const enqueueReliable = (): Promise<boolean> =>
			new Promise((resolve) => {
				reliableQueue.push({
					coalesceKey: undefined,
					deliveryClass,
					encoded,
					recipients,
					reliable: true,
					resolve,
					sequence,
				});
				void drain(true);
			});
		if (deliveryClass === "reliable-unordered") {
			return (async (): Promise<boolean> => {
				const generation = reliableGeneration;
				while (
					!closed &&
					generation === reliableGeneration &&
					retainedEntryCount() >= QUEUE_CAPACITY - UNRELIABLE_QUEUE_RESERVE
				) {
					await waitForQueueSpace();
				}
				return closed || generation !== reliableGeneration ? false : enqueueReliable();
			})();
		}
		return new Promise((resolve) => {
			if (deliveryClass === "unreliable-sequenced" && key !== null) {
				const coalesceKey =
					recipients === "all" && cachedLocalKey !== undefined
						? cachedLocalKey.allCoalesceKey
						: sequencedCoalesceKey(key, recipients);
				const existing = queuedSequenced.get(coalesceKey);
				if (existing !== undefined) {
					const replacedResolve = existing.resolve;
					existing.encoded = encoded;
					existing.sequence = sequence;
					existing.resolve = resolve;
					counters.dropped += 1;
					replacedResolve(false);
					return;
				}
				if (retainedEntryCount() >= QUEUE_CAPACITY) {
					counters.dropped += 1;
					resolve(false);
					return;
				}
				const entry: QueueEntry = {
					coalesceKey,
					deliveryClass,
					encoded,
					recipients,
					reliable: false,
					resolve,
					sequence,
				};
				queuedSequenced.set(coalesceKey, entry);
				pushUnreliable(entry);
				void drain(false);
				return;
			}
			if (retainedEntryCount() >= QUEUE_CAPACITY) {
				counters.dropped += 1;
				resolve(false);
				return;
			}
			pushUnreliable({
				coalesceKey: undefined,
				deliveryClass,
				encoded,
				recipients,
				reliable: false,
				resolve,
				sequence,
			});
			void drain(false);
		});
	};
	const publish = (input: EphemeralPublishInput): Promise<boolean> => publishFor("all", input);
	const publishTo = (recipients: readonly string[], input: EphemeralPublishInput): Promise<boolean> => {
		if (closed) return Promise.resolve(false);
		if (
			!Array.isArray(recipients) ||
			recipients.length < 1 ||
			recipients.length > EPHEMERAL_TARGET_RECIPIENTS_MAX ||
			recipients.some((peerId) => typeof peerId !== "string" || peerId.length === 0) ||
			new Set(recipients).size !== recipients.length
		) {
			throw new TypeError("ephemeral target recipients differ");
		}
		const selected = Object.freeze([...recipients].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));
		let authorized: readonly string[];
		try {
			authorized = port.authorizedPeers();
		} catch {
			return Promise.resolve(false);
		}
		if (!selected.every((peerId) => authorized.includes(peerId))) return Promise.resolve(false);
		return publishFor(selected, input);
	};
	const resetReliable = async (): Promise<void> => {
		reliableGeneration += 1;
		reliableTransportController.abort(new Error("ephemeral reliable drain reset"));
		reliableTransportController = new AbortController();
		cancelActiveReliable?.();
		for (const entry of reliableQueue.splice(0)) entry.resolve(false);
		notifyQueueSpace();
		if (drainingReliable) {
			await new Promise<void>((resolve) => {
				reliableIdleWaiters.add(resolve);
			});
		}
	};

	return {
		authorizedPeers: (): readonly string[] => [...port.authorizedPeers()],
		authorityGeneration: (): number | undefined =>
			authoritySnapshot(v3Port?.currentAuthority(), installedAuthority)?.epoch,
		close: (): void => {
			if (closed) return;
			closed = true;
			void resetReliable();
			unreliableTransportController.abort(new Error("ephemeral channel closed"));
			cancelActiveUnreliable?.();
			notifyQueueSpace();
			unsubscribe();
			unsubscribePeerDisconnect();
			queuedSequenced.clear();
			for (const entry of reliableQueue.splice(0)) entry.resolve(false);
			while (unreliableLength > 0) {
				shiftUnreliable()?.resolve(false);
			}
			localSequencedKeys.clear();
			localKeyBytes.clear();
			senderLastKey.clear();
			remoteWatermarks.clear();
			clearWriterBuckets();
			senderContexts.clear();
			previousAuthority = undefined;
			adjacentHeaderPrefix = undefined;
			adjacentCompactHeaderPrefix = undefined;
			subscribers.clear();
			try {
				port.close?.();
			} catch {
				// Local transport teardown cannot revive a closed channel.
			}
		},
		maxEnvelopeBytes: (deliveryClass): number => {
			if (!isDeliveryClass(deliveryClass)) throw new TypeError("ephemeral delivery class differs");
			let transportBound: number;
			try {
				transportBound = port.maxEnvelopeBytes(deliveryClass);
			} catch {
				return 0;
			}
			if (!Number.isSafeInteger(transportBound) || transportBound < 1) return 0;
			let envelopeOverhead: number;
			if (v3Port === undefined) {
				envelopeOverhead = HEADER_BYTES + startBytes(deliveryClass);
			} else if (wireVersion === COMPACT_AUTHORITY_FRAME_VERSION) {
				const current = authoritySnapshot(v3Port.currentAuthority(), installedAuthority);
				const prefixLen = current?.compactHeaderPrefix.byteLength ?? COMPACT_FIXED_HEADER_BYTES + 1;
				envelopeOverhead =
					deliveryClass === "unreliable-sequenced"
						? prefixLen + varUintByteLength(localStart) + varUintByteLength(nextSequence) + 1
						: prefixLen;
			} else {
				envelopeOverhead = AUTHORITY_HEADER_BYTES + HEADER_BYTES + startBytes(deliveryClass);
			}
			return Math.max(0, Math.min(maxMessageBytes, transportBound) - envelopeOverhead);
		},
		publish,
		publishTo,
		resetReliable: (): Promise<void> => {
			return closed ? Promise.resolve() : resetReliable();
		},
		restartUnreliable: (): Promise<void> => {
			return closed ? Promise.resolve() : (port.restartUnreliable?.() ?? Promise.resolve());
		},
		stats: (): EphemeralStats => {
			let remoteSequencedKeys = 0;
			for (const { states } of remoteWatermarks.values()) {
				for (const keys of states.values()) remoteSequencedKeys += keys.size;
			}
			return Object.freeze({
				...counters,
				localSequencedKeys: localSequencedKeys.size,
				remoteSequencedKeys,
				sequencedKeys: localSequencedKeys.size + remoteSequencedKeys,
				sequencedSenders: remoteWatermarks.size,
				writerBuckets: writerBuckets.size,
			});
		},
		subscribe: (listener): (() => void) => {
			if (closed) return (): void => undefined;
			subscribers.add(listener);
			return (): void => {
				subscribers.delete(listener);
			};
		},
	};
}
