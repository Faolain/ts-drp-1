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
	readonly sequence: number;
}

export interface DeliveredEphemeralFrame extends EphemeralFrame {
	readonly sender: string;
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

export interface EphemeralChannelOptions {
	readonly maxMessageBytes: number;
	readonly maxSequencedKeys: number;
	readonly maxSequencedSenders: number;
	readonly receiveRateLimit?: EphemeralReceiveRateLimit;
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
const CODE_TO_CLASS = new Map<number, EphemeralDeliveryClass>(
	Object.entries(CLASS_TO_CODE).map(([name, code]) => [code, name as EphemeralDeliveryClass])
);
const FRAME_VERSION = 1;
const AUTHORITY_FRAME_VERSION = 2;
// Version 3 is version 2 plus the sender's immediately preceding installed context (epoch - 1),
// carried only while the sender holds that context and is a writer under its current one.
const ADJACENT_AUTHORITY_FRAME_VERSION = 3;
const HEADER_BYTES = 16;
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

interface EphemeralAuthorityContext {
	readonly aclDigest: string;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly objectId: string;
}

interface ResolvedAuthorityContext extends EphemeralAuthorityContext {
	readonly aclDigestBytes: Uint8Array;
	readonly anchorDigestBytes: Uint8Array;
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
	/** Highest delivered sequence for one sender and key. */
	readonly sequence: number;
	/** Context epoch the sender tagged that frame with (0 for legacy channels). */
	readonly epoch: number;
}

interface ReceiveBucket {
	byteTokens: number;
	lastRefill: number;
	lastSeen: number;
	messageTokens: number;
}

function exactKeys(value: object, expected: readonly string[]): boolean {
	const actual = Object.keys(value).sort();
	return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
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
	const bytes = encoder.encode(key);
	if (key.length === 0 || bytes.byteLength > KEY_BYTES_LIMIT) throw new TypeError("sequenced key differs");
	return bytes;
}

function validateFrame(frame: EphemeralFrame): Uint8Array {
	if (!exactKeys(frame, ["class", "key", "payload", "sequence"])) throw new TypeError("ephemeral frame shape differs");
	if (!isDeliveryClass(frame.class) || !(frame.payload instanceof Uint8Array)) {
		throw new TypeError("ephemeral frame type differs");
	}
	if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) throw new TypeError("ephemeral sequence differs");
	if (frame.class === "unreliable-sequenced") {
		if (typeof frame.key !== "string" || frame.sequence < 1) throw new TypeError("sequenced frame differs");
		return keyBytes(frame.key);
	}
	if (frame.key !== null || frame.sequence !== 0) throw new TypeError("unordered frame differs");
	return new Uint8Array();
}

function writeEphemeralFrame(output: Uint8Array, offset: number, frame: EphemeralFrame, key: Uint8Array): void {
	const view = new DataView(output.buffer, output.byteOffset + offset, HEADER_BYTES);
	view.setUint8(0, FRAME_VERSION);
	view.setUint8(1, CLASS_TO_CODE[frame.class]);
	view.setUint16(2, key.byteLength, false);
	view.setUint32(4, Math.floor(frame.sequence / 0x1_0000_0000), false);
	view.setUint32(8, frame.sequence >>> 0, false);
	view.setUint32(12, frame.payload.byteLength, false);
	output.set(key, offset + HEADER_BYTES);
	output.set(frame.payload, offset + HEADER_BYTES + key.byteLength);
}

/**
 * Encode the sole canonical version-1 ephemeral frame.
 * @param frame Closed frame value.
 * @returns Canonical detached bytes.
 */
export function encodeEphemeralFrame(frame: EphemeralFrame): Uint8Array {
	const key = validateFrame(frame);
	const output = new Uint8Array(HEADER_BYTES + key.byteLength + frame.payload.byteLength);
	writeEphemeralFrame(output, 0, frame, key);
	return output;
}

/**
 * Decode only the canonical version-1 ephemeral frame.
 * @param bytes Candidate canonical bytes.
 * @returns A detached decoded frame.
 */
export function decodeEphemeralFrame(bytes: Uint8Array): EphemeralFrame {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength < HEADER_BYTES)
		throw new TypeError("ephemeral frame bytes differ");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint8(0) !== FRAME_VERSION) throw new TypeError("ephemeral frame version differs");
	const deliveryClass = CODE_TO_CLASS.get(view.getUint8(1));
	if (deliveryClass === undefined) throw new TypeError("ephemeral delivery class differs");
	const keyLength = view.getUint16(2, false);
	const sequence = view.getUint32(4, false) * 0x1_0000_0000 + view.getUint32(8, false);
	const payloadLength = view.getUint32(12, false);
	if (!Number.isSafeInteger(sequence) || bytes.byteLength !== HEADER_BYTES + keyLength + payloadLength) {
		throw new TypeError("ephemeral frame length differs");
	}
	const keySlice = bytes.subarray(HEADER_BYTES, HEADER_BYTES + keyLength);
	let key: string | null = null;
	if (keyLength > 0) {
		if (keyLength > KEY_BYTES_LIMIT) throw new TypeError("ephemeral key length differs");
		key = decoder.decode(keySlice);
		if (key.length === 0 || !sameBytes(encoder.encode(key), keySlice))
			throw new TypeError("ephemeral key bytes differ");
	}
	const frame: EphemeralFrame = {
		class: deliveryClass,
		key,
		payload: bytes.slice(HEADER_BYTES + keyLength),
		sequence,
	};
	validateFrame(frame);
	return frame;
}

/**
 * Inspect the delivery class carried by a canonical ephemeral frame or authority envelope.
 * Malformed inputs remain the channel decoder's responsibility and therefore return undefined.
 * @param bytes Candidate transport bytes.
 * @returns The canonical delivery class, or undefined when the bytes are not a valid frame.
 */
export function inspectEphemeralDeliveryClass(bytes: Uint8Array): EphemeralDeliveryClass | undefined {
	try {
		if (bytes[0] === FRAME_VERSION) return decodeEphemeralFrame(bytes).class;
		if (bytes[0] === AUTHORITY_FRAME_VERSION && bytes.byteLength > AUTHORITY_HEADER_BYTES) {
			return decodeEphemeralFrame(bytes.subarray(AUTHORITY_HEADER_BYTES)).class;
		}
		if (bytes[0] === ADJACENT_AUTHORITY_FRAME_VERSION && bytes.byteLength > ADJACENT_AUTHORITY_HEADER_BYTES) {
			return decodeEphemeralFrame(bytes.subarray(ADJACENT_AUTHORITY_HEADER_BYTES)).class;
		}
	} catch {
		// Preserve malformed-frame accounting in the channel's single canonical decoder.
	}
	return undefined;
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

function authoritySnapshot(
	value: unknown,
	cached?: ResolvedAuthorityContext
): ResolvedAuthorityContext | undefined {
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
		typeof candidate.epoch !== "number" ||
		!Number.isSafeInteger(candidate.epoch) ||
		candidate.epoch < 0
	) {
		return undefined;
	}
	return Object.freeze({
		aclDigest: candidate.aclDigest as string,
		aclDigestBytes,
		anchorDigest: candidate.anchorDigest as string,
		anchorDigestBytes,
		epoch: candidate.epoch,
		objectId: candidate.objectId,
	});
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
 * Encode one authority-bound frame: version 2 carries the sender's current context; version 3 also
 * carries the sender's immediately preceding installed context (always epoch - 1, so only its two
 * digests are encoded).
 * @param frame Closed frame value.
 * @param authority Sender's current installed context with pre-validated 32-byte digests.
 * @param previous Sender's installed context of epoch - 1, when it holds one and may claim it.
 * @returns Canonical detached bytes.
 */
function encodeAuthorityFrame(
	frame: EphemeralFrame,
	authority: ResolvedAuthorityContext,
	previous?: ResolvedAuthorityContext
): Uint8Array {
	const key = validateFrame(frame);
	const anchorDigest = authority.anchorDigestBytes;
	const aclDigest = authority.aclDigestBytes;
	if (
		anchorDigest.byteLength !== 32 ||
		aclDigest.byteLength !== 32 ||
		!Number.isSafeInteger(authority.epoch)
	) {
		throw new TypeError("ephemeral authority differs");
	}
	let previousAnchor: Uint8Array | undefined;
	let previousAcl: Uint8Array | undefined;
	if (previous !== undefined) {
		previousAnchor = previous.anchorDigestBytes;
		previousAcl = previous.aclDigestBytes;
		if (
			previousAnchor.byteLength !== 32 ||
			previousAcl.byteLength !== 32 ||
			previous.objectId !== authority.objectId ||
			previous.epoch + 1 !== authority.epoch
		) {
			throw new TypeError("ephemeral previous authority differs");
		}
	}
	const headerBytes = previous === undefined ? AUTHORITY_HEADER_BYTES : ADJACENT_AUTHORITY_HEADER_BYTES;
	const output = new Uint8Array(headerBytes + HEADER_BYTES + key.byteLength + frame.payload.byteLength);
	const view = new DataView(output.buffer, output.byteOffset, headerBytes);
	view.setUint8(0, previous === undefined ? AUTHORITY_FRAME_VERSION : ADJACENT_AUTHORITY_FRAME_VERSION);
	view.setUint32(1, Math.floor(authority.epoch / 0x1_0000_0000), false);
	view.setUint32(5, authority.epoch >>> 0, false);
	output.set(anchorDigest, 9);
	output.set(aclDigest, 41);
	if (previousAnchor !== undefined && previousAcl !== undefined) {
		output.set(previousAnchor, AUTHORITY_HEADER_BYTES);
		output.set(previousAcl, AUTHORITY_HEADER_BYTES + 32);
	}
	writeEphemeralFrame(output, headerBytes, frame, key);
	return output;
}

interface DecodedAuthorityFrame {
	/** Sender's current context epoch: the context in which it sent the frame. */
	readonly epoch: number;
	readonly frame: EphemeralFrame;
	/** Whether the frame's current context is exactly this installed context. */
	matchesCurrent(context: ResolvedAuthorityContext): boolean;
	/** Whether the frame's carried preceding context (epoch - 1) is exactly this installed context. */
	matchesPrevious(context: ResolvedAuthorityContext): boolean;
}

function sameTag(bytes: Uint8Array, epoch: number, offset: number, context: ResolvedAuthorityContext): boolean {
	if (context.anchorDigestBytes.byteLength !== 32 || context.aclDigestBytes.byteLength !== 32) {
		throw new TypeError("ephemeral authority differs");
	}
	return (
		epoch === context.epoch &&
		sameBytes(bytes.subarray(offset, offset + 32), context.anchorDigestBytes) &&
		sameBytes(bytes.subarray(offset + 32, offset + 64), context.aclDigestBytes)
	);
}

function decodeAuthorityFrame(bytes: Uint8Array): DecodedAuthorityFrame {
	const version = bytes[0];
	const headerBytes =
		version === AUTHORITY_FRAME_VERSION
			? AUTHORITY_HEADER_BYTES
			: version === ADJACENT_AUTHORITY_FRAME_VERSION
				? ADJACENT_AUTHORITY_HEADER_BYTES
				: undefined;
	if (headerBytes === undefined || bytes.byteLength <= headerBytes) {
		throw new TypeError("ephemeral authority frame differs");
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const epoch = view.getUint32(1, false) * 0x1_0000_0000 + view.getUint32(5, false);
	if (!Number.isSafeInteger(epoch)) throw new TypeError("ephemeral authority epoch differs");
	if (version === ADJACENT_AUTHORITY_FRAME_VERSION && epoch < 1) {
		throw new TypeError("ephemeral previous authority epoch differs");
	}
	const frame = decodeEphemeralFrame(bytes.subarray(headerBytes));
	return {
		epoch,
		frame,
		matchesCurrent: (context): boolean => sameTag(bytes, epoch, 9, context),
		matchesPrevious: (context): boolean =>
			version === ADJACENT_AUTHORITY_FRAME_VERSION && sameTag(bytes, epoch - 1, AUTHORITY_HEADER_BYTES, context),
	};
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
		!allowedKeys(options, ["maxMessageBytes", "maxSequencedKeys", "maxSequencedSenders"], ["receiveRateLimit"])
	) {
		throw new TypeError("ephemeral options differ");
	}
	const writerReceiveLimits = parseReceiveRateLimit(options.receiveRateLimit);
	const maxMessageBytes = requireSafePositive(options.maxMessageBytes, MESSAGE_BYTES_LIMIT, "maxMessageBytes");
	const maxSequencedKeys = requireSafePositive(options.maxSequencedKeys, SEQUENCED_KEYS_LIMIT, "maxSequencedKeys");
	const maxSequencedSenders = requireSafePositive(
		options.maxSequencedSenders,
		SEQUENCED_KEYS_LIMIT - 1,
		"maxSequencedSenders"
	);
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
	let activeEntries = 0;
	let nextSequence = 1;
	const reliableIdleWaiters = new Set<() => void>();
	let resolveQueueSpace: (() => void) | undefined;
	// Waiters released by close(). Each waiter is removed as soon as its own wait
	// settles: racing a session-long pending "closed" promise would attach one
	// reaction per wait that only close() could release, growing per frame.
	const closeWaiters = new Set<() => void>();
	let queueSpace = new Promise<void>((resolve) => {
		resolveQueueSpace = resolve;
	});
	const reliableQueue: QueueEntry[] = [];
	const unreliableQueue: QueueEntry[] = [];
	const queuedSequenced = new Map<string, QueueEntry>();
	const retainedEntryCount = (): number => activeEntries + reliableQueue.length + unreliableQueue.length;
	const localSequencedKeys = new Set<string>();
	const remoteWatermarks = new Map<string, Map<string, Watermark>>();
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
	// Per sender: the latest receiver-installed context epoch an accepted frame of it matched. Once a
	// sender has been accepted under the receiver's current context, its frames that match only the
	// previous context are outside its window (reordered or replayed) and are refused.
	const senderContexts = new Map<string, number>();
	let lastSenderPrune = Number.NEGATIVE_INFINITY;
	const forgetSender = (sender: string): void => {
		senderContexts.delete(sender);
		remoteWatermarks.delete(sender);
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
		installedAuthority = authority;
		clearWriterBuckets();
		rejectedBucket = newReceiveBucket(monotonicNow(), DEFAULT_RECEIVE_RATE_LIMITS);
		if (!adjacent) {
			// Any other change (jump, same-epoch replacement, rollback, other object) keeps no window.
			remoteWatermarks.clear();
			senderContexts.clear();
			return;
		}
		// Every frame that can still match is tagged epoch - 1 or later. Floors and replay state that
		// only describe earlier contexts can no longer refuse anything and are dropped; the rest is kept,
		// so nothing delivered under a context still inside the window can be delivered again.
		const oldest = authority.epoch - 1;
		for (const [sender, epoch] of senderContexts) if (epoch < oldest) senderContexts.delete(sender);
		for (const [sender, watermarks] of remoteWatermarks) {
			let newest = Number.NEGATIVE_INFINITY;
			for (const { epoch } of watermarks.values()) newest = Math.max(newest, epoch);
			if (newest < oldest) remoteWatermarks.delete(sender);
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
			observeAuthority(authority);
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
		let frame: EphemeralFrame;
		let tagEpoch = 0;
		let matchedEpoch: number | undefined;
		let senderFloor: number | undefined;
		try {
			if (v3Port === undefined) {
				frame = decodeEphemeralFrame(bytes);
			} else {
				if (authority === undefined) throw new TypeError("ephemeral authority differs");
				const decoded = decodeAuthorityFrame(bytes);
				const exact = decoded.matchesCurrent(authority);
				const ahead = !exact && decoded.matchesPrevious(authority);
				const behind = !exact && !ahead && previousAuthority !== undefined && decoded.matchesCurrent(previousAuthority);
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
				tagEpoch = decoded.epoch;
				frame = decoded.frame;
			}
		} catch {
			counters.malformed += 1;
			return;
		}
		// A sender first accepted under a later receiver context than before: its replay state for frames
		// tagged with earlier contexts is retired (the floor refuses those from now on), which also lets a
		// reopened sender start a new monotonic sequence there.
		const advancing = matchedEpoch !== undefined && senderFloor !== undefined && matchedEpoch > senderFloor;
		const retired = (watermark: Watermark | undefined): boolean =>
			watermark !== undefined && advancing && matchedEpoch !== undefined && watermark.epoch < matchedEpoch;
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
			const watermark = senderWatermarks?.get(frame.key);
			const previous = retired(watermark) ? undefined : watermark?.sequence;
			if (previous !== undefined && frame.sequence <= previous) {
				counters.stale += 1;
				return;
			}
			if (previous === undefined) {
				if (senderWatermarks === undefined) {
					if (remoteWatermarks.size >= maxSequencedSenders) {
						counters.overLimit += 1;
						return;
					}
					senderWatermarks = new Map();
					remoteWatermarks.set(sender, senderWatermarks);
				}
				let liveKeys = 0;
				for (const retained of senderWatermarks.values()) if (!retired(retained)) liveKeys += 1;
				if (liveKeys >= maxSequencedKeys) {
					counters.overLimit += 1;
					return;
				}
			}
			if (senderWatermarks === undefined) {
				counters.malformed += 1;
				return;
			}
			if (advancing) for (const [key, retained] of senderWatermarks) if (retired(retained)) senderWatermarks.delete(key);
			senderWatermarks.set(frame.key, { epoch: tagEpoch, sequence: frame.sequence });
		} else if (advancing) {
			const senderWatermarks = remoteWatermarks.get(sender);
			if (senderWatermarks !== undefined) {
				for (const [key, retained] of senderWatermarks) if (retired(retained)) senderWatermarks.delete(key);
				if (senderWatermarks.size === 0) remoteWatermarks.delete(sender);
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
				subscriber(
					multipleSubscribers ? { ...frame, payload: frame.payload.slice(), sender } : { ...frame, sender }
				);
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
		const queue = reliable ? reliableQueue : unreliableQueue;
		try {
			while (!closed) {
				const entry = queue.shift();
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
					resolveQueueSpace?.();
					queueSpace = new Promise<void>((resolve) => {
						resolveQueueSpace = resolve;
					});
					continue;
				}
				const entrySignal = reliable ? reliableTransportController.signal : unreliableTransportController.signal;
				const attempts = entry.reliable ? RELIABLE_ATTEMPTS : 1;
				for (let attempt = 0; attempt < attempts && !closed && !entrySignal.aborted; attempt += 1) {
					let resolveAborted!: (value: false) => void;
					const aborted = new Promise<false>((resolve) => {
						resolveAborted = resolve;
					});
					const onAbort = (): void => resolveAborted(false);
					entrySignal.addEventListener("abort", onAbort, { once: true });
					closeWaiters.add(onAbort);
					try {
						accepted = await Promise.race([
							port.send({
								bytes: entry.reliable ? entry.encoded.slice() : entry.encoded,
								class: entry.deliveryClass,
								recipients: entry.recipients,
								signal: entrySignal,
							}),
							aborted,
						]);
					} catch {
						accepted = false;
					} finally {
						entrySignal.removeEventListener("abort", onAbort);
						closeWaiters.delete(onAbort);
					}
					if (accepted) break;
				}
				if (accepted) counters.published += 1;
				else if (!entry.reliable) counters.dropped += 1;
				entry.resolve(accepted);
				activeEntries -= 1;
				resolveQueueSpace?.();
				queueSpace = new Promise<void>((resolve) => {
					resolveQueueSpace = resolve;
				});
			}
		} finally {
			if (reliable) {
				drainingReliable = false;
				for (const resolve of reliableIdleWaiters) resolve();
				reliableIdleWaiters.clear();
			} else drainingUnreliable = false;
			if (!closed && queue.length > 0) void drain(reliable);
		}
	};

	const publishFor = (recipients: "all" | readonly string[], input: EphemeralPublishInput): Promise<boolean> => {
		if (closed) return Promise.resolve(false);
		if (
			!exactKeys(input, ["class", "key", "payload"]) ||
			!isDeliveryClass(input.class) ||
			!(input.payload instanceof Uint8Array)
		) {
			throw new TypeError("ephemeral publication differs");
		}
		let sequence = 0;
		if (input.class === "unreliable-sequenced") {
			if (typeof input.key !== "string") throw new TypeError("sequenced publication key differs");
			let encodedKey: Uint8Array;
			try {
				encodedKey = keyBytes(input.key);
			} catch {
				counters.overLimit += 1;
				return Promise.resolve(false);
			}
			void encodedKey;
			if (!localSequencedKeys.has(input.key)) {
				if (localSequencedKeys.size >= maxSequencedKeys) {
					counters.overLimit += 1;
					return Promise.resolve(false);
				}
			}
			sequence = nextSequence;
			nextSequence += 1;
			if (!Number.isSafeInteger(nextSequence)) throw new RangeError("ephemeral sequence exhausted");
		} else if (input.key !== null) {
			throw new TypeError("unordered publication key differs");
		}
		const frame: EphemeralFrame = { ...input, sequence };
		let encoded: Uint8Array;
		if (v3Port === undefined) {
			encoded = encodeEphemeralFrame(frame);
		} else {
			const authority = authoritySnapshot(v3Port.currentAuthority(), installedAuthority);
			if (authority === undefined) return Promise.resolve(false);
			observeAuthority(authority);
			// Claim the preceding context only while still a writer under the current one, and only
			// when the larger frame fits; otherwise send the single-context frame.
			const previous =
				previousAuthority !== undefined && claimsPrevious(authority, recipients) ? previousAuthority : undefined;
			encoded = encodeAuthorityFrame(frame, authority, previous);
			if (previous !== undefined && !fitsEnvelope(encoded.byteLength, frame.class)) {
				encoded = encodeAuthorityFrame(frame, authority);
			}
		}
		const encodedSize = encoded.byteLength;
		if (encodedSize > maxMessageBytes) {
			counters.overLimit += 1;
			return Promise.resolve(false);
		}
		let classEnvelopeBytes: number;
		try {
			classEnvelopeBytes = port.maxEnvelopeBytes(frame.class);
		} catch {
			classEnvelopeBytes = 0;
		}
		if (!Number.isSafeInteger(classEnvelopeBytes) || classEnvelopeBytes < 1 || encodedSize > classEnvelopeBytes) {
			counters.overLimit += 1;
			return Promise.resolve(false);
		}
		if (frame.class === "unreliable-sequenced" && frame.key !== null) {
			localSequencedKeys.add(frame.key);
		}
		const enqueueReliable = (): Promise<boolean> =>
			new Promise((resolve) => {
				reliableQueue.push({
					coalesceKey: undefined,
					deliveryClass: frame.class,
					encoded,
					recipients,
					reliable: true,
					resolve,
					sequence: frame.sequence,
				});
				void drain(true);
			});
		if (frame.class === "reliable-unordered") {
			return (async (): Promise<boolean> => {
				const generation = reliableGeneration;
				while (
					!closed &&
					generation === reliableGeneration &&
					retainedEntryCount() >= QUEUE_CAPACITY - UNRELIABLE_QUEUE_RESERVE
				) {
					let releaseWait!: () => void;
					const closing = new Promise<void>((resolve) => {
						releaseWait = resolve;
					});
					closeWaiters.add(releaseWait);
					try {
						await Promise.race([queueSpace, closing]);
					} finally {
						closeWaiters.delete(releaseWait);
					}
				}
				return closed || generation !== reliableGeneration ? false : enqueueReliable();
			})();
		}
		return new Promise((resolve) => {
			if (frame.class === "unreliable-sequenced" && frame.key !== null) {
				const coalesceKey = sequencedCoalesceKey(frame.key, recipients);
				const existing = queuedSequenced.get(coalesceKey);
				if (existing !== undefined) {
					const replacedResolve = existing.resolve;
					existing.encoded = encoded;
					existing.sequence = frame.sequence;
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
					deliveryClass: frame.class,
					encoded,
					recipients,
					reliable: false,
					resolve,
					sequence: frame.sequence,
				};
				queuedSequenced.set(coalesceKey, entry);
				unreliableQueue.push(entry);
				void drain(false);
				return;
			}
			if (retainedEntryCount() >= QUEUE_CAPACITY) {
				counters.dropped += 1;
				resolve(false);
				return;
			}
			unreliableQueue.push({
				coalesceKey: undefined,
				deliveryClass: frame.class,
				encoded,
				recipients,
				reliable: false,
				resolve,
				sequence: frame.sequence,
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
		for (const entry of reliableQueue.splice(0)) entry.resolve(false);
		resolveQueueSpace?.();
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
			for (const waiter of [...closeWaiters]) waiter();
			closeWaiters.clear();
			unsubscribe();
			unsubscribePeerDisconnect();
			queuedSequenced.clear();
			for (const entry of reliableQueue.splice(0)) entry.resolve(false);
			for (const entry of unreliableQueue.splice(0)) entry.resolve(false);
			localSequencedKeys.clear();
			remoteWatermarks.clear();
			clearWriterBuckets();
			senderContexts.clear();
			previousAuthority = undefined;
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
			const envelopeOverhead = HEADER_BYTES + (v3Port === undefined ? 0 : AUTHORITY_HEADER_BYTES);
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
			for (const watermarks of remoteWatermarks.values()) remoteSequencedKeys += watermarks.size;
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
