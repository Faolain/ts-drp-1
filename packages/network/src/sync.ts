import { sha256 } from "@noble/hashes/sha2";
import { concatBytes } from "@noble/hashes/utils";
import { type Message, MessageType, Sync, SyncAccept } from "@ts-drp/types";

export const DRP_MESSAGE_PROTOCOL = "/drp/message/0.0.1";
export const DRP_HEADS_CHUNK_PROTOCOL = "/drp/message/1.0.0/heads-chunk";
export const DRP_BLOOM_SYNC_PROTOCOL = "/drp/message/1.1.0/bloom-sync";
export const DRP_SYNC_PROTOCOLS = [DRP_HEADS_CHUNK_PROTOCOL, DRP_MESSAGE_PROTOCOL] as const;
export const DRP_BLOOM_SYNC_PROTOCOLS = [
	DRP_BLOOM_SYNC_PROTOCOL,
	DRP_HEADS_CHUNK_PROTOCOL,
	DRP_MESSAGE_PROTOCOL,
] as const;

export const SYNC_HEADS_FIELD_HASH_CAP = 32;
export const SYNC_HEADS_TOTAL_HASH_CAP = 64;
export const SYNC_FALLBACK_HASH_CAP = 512;
export const SYNC_REQUEST_BYTE_CAP = 65_536;
export const SYNC_RESPONSE_VERTEX_CAP = 32;
export const SYNC_RESPONSE_BYTE_CAP = 262_144;
export const SYNC_RESPONSE_CHUNK_CAP = 4;
export const SYNC_OUTSTANDING_EXACT_CAP = 64;

/** Threshold above which optional `/drp/message/1.1.0/bloom-sync` is preferred for wide DAG frontiers. */
export const SYNC_BLOOM_HEAD_THRESHOLD = 32;
export const SYNC_BLOOM_BITS_PER_ITEM = 10;
export const SYNC_BLOOM_HASH_COUNT = 7;
export const SYNC_BLOOM_MIN_HASH_COUNT = 1;
export const SYNC_BLOOM_MAX_HASH_COUNT = 16;
export const SYNC_BLOOM_MIN_BYTES = 16;
export const SYNC_BLOOM_MAX_BYTES = 8_192;
export const SYNC_BLOOM_MAX_ITEMS = 4_096;
export const SYNC_BLOOM_SALT_BYTES = 16;
export const SYNC_BLOOM_MAX_FPR = 0.05;
export const SYNC_BLOOM_MAX_FILL_RATIO = 0.85;

const BLOOM_SYNC_MAGIC = Uint8Array.of(0x42, 0x4c, 0x4d, 0x01); // "BLM\x01"
const BLOOM_SYNC_HEADER_BYTES = 4 + 1 + 2 + 2 + SYNC_BLOOM_SALT_BYTES; // 25 bytes
const BLOOM_SYNC_HASH_DOMAIN = new TextEncoder().encode("ts-drp/bloom-sync-v1\u0000");
const TEXT_ENCODER = new TextEncoder();

export type DRPSyncProtocol = (typeof DRP_BLOOM_SYNC_PROTOCOLS)[number];
export type DRPSyncMode = "fallback" | "heads-chunk" | "bloom-sync";

/** Compact salted Bloom filter head-set payload exchanged on `/drp/message/1.1.0/bloom-sync`. */
export interface BloomSyncRequest {
	readonly version: 1;
	readonly hashCount: number;
	readonly itemCount: number;
	readonly salt: Uint8Array;
	readonly bits: Uint8Array;
}

export type BloomSyncResponsePlan =
	| Readonly<{
			mode: "bloom-filtered";
			offerHashes: readonly string[];
			estimatedFpr: number;
			fillRatio: number;
	  }>
	| Readonly<{
			mode: "fallback-exact";
			reason: "high-false-positive-rate" | "saturated-filter";
			offerHashes: readonly [];
			estimatedFpr: number;
			fillRatio: number;
	  }>;

export interface SelectedSyncProtocol {
	readonly mode: DRPSyncMode;
	readonly protocol: DRPSyncProtocol;
}

export interface NegotiatedSyncSender {
	sendSyncMessage(
		peerId: string,
		payloadFactory: (selection: SelectedSyncProtocol) => Message | Promise<Message>,
		options?: { readonly signal?: AbortSignal; readonly headCount?: number }
	): Promise<void>;
	sendSyncResponseMessage(peerId: string, message: Message, options?: { readonly signal?: AbortSignal }): Promise<void>;
}

export class SyncTransportError extends Error {
	readonly code: string;

	constructor(code: string, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SyncTransportError";
		this.code = code;
	}
}

class DirectSyncCompletion {
	private claimed = false;
	private readonly settled: Promise<void>;
	private reject!: (reason?: unknown) => void;
	private resolve!: () => void;

	constructor() {
		this.settled = new Promise<void>((resolve, reject) => {
			this.resolve = resolve;
			this.reject = reject;
		});
	}

	claim(result: void | Promise<void>): void {
		if (this.claimed) {
			const error = new SyncTransportError(
				"SYNC_ADMISSION_ALREADY_CLAIMED",
				"Direct sync admission already has an owner"
			);
			this.reject(error);
			throw error;
		}
		this.claimed = true;
		Promise.resolve(result).then(this.resolve, this.reject);
	}

	isClaimed(): boolean {
		return this.claimed;
	}

	wait(): Promise<void> {
		return this.settled;
	}
}

const authenticDirectSyncIngress = new WeakSet<object>();
const directSyncSelections = new WeakMap<Message, SelectedSyncProtocol>();

/** Private in-process ingress contract; this object is never serialized. */
export interface DirectSyncIngress {
	readonly message: Message;
	readonly mode: DRPSyncMode;
	readonly peerId: string;
	readonly protocol: DRPSyncProtocol;
	readonly transport: "direct";
	readonly completion: DirectSyncCompletion;
}

export function createDirectSyncIngress(
	message: Message,
	peerId: string,
	protocol: DRPSyncProtocol
): DirectSyncIngress {
	const ingress: DirectSyncIngress = {
		completion: new DirectSyncCompletion(),
		message,
		mode: syncModeForProtocol(protocol),
		peerId,
		protocol,
		transport: "direct",
	};
	authenticDirectSyncIngress.add(ingress);
	directSyncSelections.set(message, selectedSyncProtocol(protocol));
	return ingress;
}

/** Read unforgeable selected-stream truth attached at authenticated decode. */
export function directSyncProtocolFor(message: Message): SelectedSyncProtocol | undefined {
	return directSyncSelections.get(message);
}

export function isSyncProtocolMessage(message: Message): boolean {
	return (
		message.type === MessageType.MESSAGE_TYPE_SYNC ||
		message.type === MessageType.MESSAGE_TYPE_SYNC_ACCEPT ||
		message.type === MessageType.MESSAGE_TYPE_SYNC_REJECT
	);
}

export function isDirectSyncIngress(value: unknown): value is DirectSyncIngress {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<DirectSyncIngress>;
	return (
		authenticDirectSyncIngress.has(value) &&
		candidate.transport === "direct" &&
		typeof candidate.peerId === "string" &&
		typeof candidate.protocol === "string" &&
		candidate.message !== undefined &&
		candidate.completion instanceof DirectSyncCompletion
	);
}

export function syncModeForProtocol(protocol: string): DRPSyncMode {
	if (protocol === DRP_BLOOM_SYNC_PROTOCOL) return "bloom-sync";
	if (protocol === DRP_HEADS_CHUNK_PROTOCOL) return "heads-chunk";
	if (protocol === DRP_MESSAGE_PROTOCOL) return "fallback";
	throw new SyncTransportError("SYNC_PROTOCOL_UNKNOWN", `Unsupported sync protocol: ${protocol}`);
}

/**
 * Selects the ordered sync protocol preference list for a DAG frontier of size `headCount`.
 * Uses optional `/drp/message/1.1.0/bloom-sync` ONLY when `SYNC_BLOOM_HEAD_THRESHOLD < headCount <= SYNC_BLOOM_MAX_ITEMS`
 * and the peer supports bloom-sync; otherwise keeps exact `DRP_SYNC_PROTOCOLS`.
 */
export function selectSyncProtocolsForHeads(
	headCount: number,
	peerSupportsBloomSync: boolean
): readonly DRPSyncProtocol[] {
	if (
		peerSupportsBloomSync &&
		Number.isSafeInteger(headCount) &&
		headCount > SYNC_BLOOM_HEAD_THRESHOLD &&
		headCount <= SYNC_BLOOM_MAX_ITEMS
	) {
		return DRP_BLOOM_SYNC_PROTOCOLS;
	}
	return DRP_SYNC_PROTOCOLS;
}

function readUint32Le(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] as number) |
			((bytes[offset + 1] as number) << 8) |
			((bytes[offset + 2] as number) << 16) |
			((bytes[offset + 3] as number) << 24)) >>>
		0
	);
}

function bloomBitPositions(hash: string, salt: Uint8Array, bitCount: number, hashCount: number): number[] {
	const digest = sha256(concatBytes(BLOOM_SYNC_HASH_DOMAIN, salt, TEXT_ENCODER.encode(hash)));
	const h1 = readUint32Le(digest, 0);
	const h2 = (readUint32Le(digest, 4) | 1) >>> 0;
	const positions = new Array<number>(hashCount);
	const mod = BigInt(bitCount);
	const b1 = BigInt(h1);
	const b2 = BigInt(h2);
	for (let i = 0; i < hashCount; i++) {
		positions[i] = Number((b1 + BigInt(i) * b2) % mod);
	}
	return positions;
}

/** Computes theoretical false-positive rate `(1 - exp(-k*n/m))^k` for a Bloom filter. */
export function estimateBloomFalsePositiveRate(itemCount: number, bitCount: number, hashCount: number): number {
	if (itemCount <= 0) return 0;
	if (bitCount <= 0 || hashCount <= 0) return 1;
	return Math.pow(1 - Math.exp((-hashCount * itemCount) / bitCount), hashCount);
}

function countSetBits(bytes: Uint8Array): number {
	let total = 0;
	for (let i = 0; i < bytes.byteLength; i++) {
		let b = bytes[i] as number;
		b = b - ((b >>> 1) & 0x55);
		b = (b & 0x33) + ((b >>> 2) & 0x33);
		total += (((b + (b >>> 4)) & 0x0f) * 0x01) & 0xff;
	}
	return total;
}

/**
 * Creates a deterministic salted Bloom filter representing a wide DAG head set (>32 heads)
 * for `/drp/message/1.1.0/bloom-sync`. Per-request random salt prevents adversarial collision pinning.
 */
export function createSaltedHeadBloomFilter(
	heads: Iterable<string>,
	options?: Readonly<{
		bitsPerItem?: number | undefined;
		hashCount?: number | undefined;
		salt?: Uint8Array | undefined;
	}>
): BloomSyncRequest {
	const uniqueHeads: string[] = [];
	const seen = new Set<string>();
	for (const head of heads) {
		if (typeof head !== "string" || head.length === 0) {
			throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync head hash must be a non-empty string");
		}
		if (!seen.has(head)) {
			seen.add(head);
			uniqueHeads.push(head);
			if (uniqueHeads.length > SYNC_BLOOM_MAX_ITEMS) {
				throw new SyncTransportError("SYNC_REQUEST_LIMIT", `Bloom sync exceeds ${SYNC_BLOOM_MAX_ITEMS} items`);
			}
		}
	}
	if (uniqueHeads.length === 0) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync requires at least one head hash");
	}

	const bitsPerItem = options?.bitsPerItem ?? SYNC_BLOOM_BITS_PER_ITEM;
	if (!Number.isSafeInteger(bitsPerItem) || bitsPerItem < 4 || bitsPerItem > 32) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync bitsPerItem must be within 4..32");
	}
	const hashCount = options?.hashCount ?? SYNC_BLOOM_HASH_COUNT;
	if (
		!Number.isSafeInteger(hashCount) ||
		hashCount < SYNC_BLOOM_MIN_HASH_COUNT ||
		hashCount > SYNC_BLOOM_MAX_HASH_COUNT
	) {
		throw new SyncTransportError(
			"SYNC_PROTOCOL_VIOLATION",
			`Bloom sync hashCount must be within ${SYNC_BLOOM_MIN_HASH_COUNT}..${SYNC_BLOOM_MAX_HASH_COUNT}`
		);
	}

	let salt: Uint8Array<ArrayBuffer>;
	if (options?.salt !== undefined) {
		if (!(options.salt instanceof Uint8Array) || options.salt.byteLength !== SYNC_BLOOM_SALT_BYTES) {
			throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", `Bloom sync salt must be ${SYNC_BLOOM_SALT_BYTES} bytes`);
		}
		salt = new Uint8Array(options.salt);
	} else {
		salt = new Uint8Array(SYNC_BLOOM_SALT_BYTES);
		globalThis.crypto.getRandomValues(salt);
	}

	const rawBytes = Math.ceil((uniqueHeads.length * bitsPerItem) / 8);
	const filterByteLength = Math.min(SYNC_BLOOM_MAX_BYTES, Math.max(SYNC_BLOOM_MIN_BYTES, rawBytes));
	const bits = new Uint8Array(filterByteLength);
	const bitCount = filterByteLength * 8;

	for (const head of uniqueHeads) {
		const positions = bloomBitPositions(head, salt, bitCount, hashCount);
		for (const pos of positions) {
			bits[pos >>> 3] = (bits[pos >>> 3] as number) | (1 << (pos & 7));
		}
	}

	return Object.freeze({
		version: 1 as const,
		hashCount,
		itemCount: uniqueHeads.length,
		salt,
		bits,
	});
}

/** Tests whether `hash` may be present in `filter` (zero false negatives). */
export function bloomFilterMayContain(filter: BloomSyncRequest, hash: string): boolean {
	if (typeof hash !== "string" || hash.length === 0) return false;
	const bitCount = filter.bits.byteLength * 8;
	if (bitCount === 0) return false;
	const positions = bloomBitPositions(hash, filter.salt, bitCount, filter.hashCount);
	for (const pos of positions) {
		if ((((filter.bits[pos >>> 3] as number) >>> (pos & 7)) & 1) === 0) {
			return false;
		}
	}
	return true;
}

/** Encodes a `BloomSyncRequest` into its compact binary wire payload (`25 B` header + bitset). */
export function encodeBloomSyncRequest(request: BloomSyncRequest): Uint8Array {
	if (
		request.version !== 1 ||
		!Number.isSafeInteger(request.hashCount) ||
		request.hashCount < SYNC_BLOOM_MIN_HASH_COUNT ||
		request.hashCount > SYNC_BLOOM_MAX_HASH_COUNT ||
		!Number.isSafeInteger(request.itemCount) ||
		request.itemCount < 1 ||
		request.itemCount > SYNC_BLOOM_MAX_ITEMS ||
		!(request.salt instanceof Uint8Array) ||
		request.salt.byteLength !== SYNC_BLOOM_SALT_BYTES ||
		!(request.bits instanceof Uint8Array) ||
		request.bits.byteLength < SYNC_BLOOM_MIN_BYTES ||
		request.bits.byteLength > SYNC_BLOOM_MAX_BYTES
	) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync request parameters are out of bounds");
	}
	const out = new Uint8Array(BLOOM_SYNC_HEADER_BYTES + request.bits.byteLength);
	out.set(BLOOM_SYNC_MAGIC, 0);
	out[4] = request.hashCount;
	out[5] = (request.itemCount >>> 8) & 0xff;
	out[6] = request.itemCount & 0xff;
	out[7] = (request.bits.byteLength >>> 8) & 0xff;
	out[8] = request.bits.byteLength & 0xff;
	out.set(request.salt, 9);
	out.set(request.bits, BLOOM_SYNC_HEADER_BYTES);
	return out;
}

/** Strictly decodes a binary `/drp/message/1.1.0/bloom-sync` payload, throwing `SyncTransportError` on any violation. */
export function decodeBloomSyncRequest(bytes: Uint8Array): BloomSyncRequest {
	if (!(bytes instanceof Uint8Array) || bytes.byteLength < BLOOM_SYNC_HEADER_BYTES + SYNC_BLOOM_MIN_BYTES) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync payload is truncated");
	}
	if (bytes.byteLength > BLOOM_SYNC_HEADER_BYTES + SYNC_BLOOM_MAX_BYTES) {
		throw new SyncTransportError("SYNC_REQUEST_LIMIT", "Bloom sync payload exceeds byte ceiling");
	}
	for (let i = 0; i < BLOOM_SYNC_MAGIC.byteLength; i++) {
		if (bytes[i] !== BLOOM_SYNC_MAGIC[i]) {
			throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync payload has invalid magic or version");
		}
	}
	const hashCount = bytes[4] as number;
	const itemCount = ((bytes[5] as number) << 8) | (bytes[6] as number);
	const filterByteLength = ((bytes[7] as number) << 8) | (bytes[8] as number);
	if (hashCount < SYNC_BLOOM_MIN_HASH_COUNT || hashCount > SYNC_BLOOM_MAX_HASH_COUNT) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync hashCount is out of bounds");
	}
	if (itemCount < 1 || itemCount > SYNC_BLOOM_MAX_ITEMS) {
		throw new SyncTransportError("SYNC_REQUEST_LIMIT", "Bloom sync itemCount is out of bounds");
	}
	if (filterByteLength < SYNC_BLOOM_MIN_BYTES || filterByteLength > SYNC_BLOOM_MAX_BYTES) {
		throw new SyncTransportError("SYNC_REQUEST_LIMIT", "Bloom sync filterByteLength is out of bounds");
	}
	if (bytes.byteLength !== BLOOM_SYNC_HEADER_BYTES + filterByteLength) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Bloom sync payload length disagrees with header");
	}
	return Object.freeze({
		version: 1 as const,
		hashCount,
		itemCount,
		salt: new Uint8Array(bytes.subarray(9, BLOOM_SYNC_HEADER_BYTES)),
		bits: new Uint8Array(bytes.subarray(BLOOM_SYNC_HEADER_BYTES)),
	});
}

/**
 * Plans an advisory response to a decoded `/drp/message/1.1.0/bloom-sync` request.
 * Automatically falls back to exact sync if the filter's estimated FPR or actual bit-density
 * exceeds safe bounds (preventing saturated adversarial filters from silencing honest sync).
 */
export function planBloomSyncResponse(
	input: Readonly<{
		localHashes: Iterable<string>;
		request: BloomSyncRequest;
		maxFpr?: number | undefined;
		maxFillRatio?: number | undefined;
	}>
): BloomSyncResponsePlan {
	const maxFpr = input.maxFpr ?? SYNC_BLOOM_MAX_FPR;
	const maxFillRatio = input.maxFillRatio ?? SYNC_BLOOM_MAX_FILL_RATIO;
	const bitCount = input.request.bits.byteLength * 8;
	const estimatedFpr = estimateBloomFalsePositiveRate(input.request.itemCount, bitCount, input.request.hashCount);
	const fillRatio = bitCount === 0 ? 1 : countSetBits(input.request.bits) / bitCount;

	if (fillRatio > maxFillRatio) {
		return Object.freeze({
			mode: "fallback-exact" as const,
			reason: "saturated-filter" as const,
			offerHashes: Object.freeze([] as const),
			estimatedFpr,
			fillRatio,
		});
	}
	if (estimatedFpr > maxFpr) {
		return Object.freeze({
			mode: "fallback-exact" as const,
			reason: "high-false-positive-rate" as const,
			offerHashes: Object.freeze([] as const),
			estimatedFpr,
			fillRatio,
		});
	}

	const offerHashes: string[] = [];
	const seen = new Set<string>();
	for (const hash of input.localHashes) {
		if (typeof hash !== "string" || hash.length === 0 || seen.has(hash)) continue;
		seen.add(hash);
		if (!bloomFilterMayContain(input.request, hash)) {
			offerHashes.push(hash);
		}
	}
	return Object.freeze({
		mode: "bloom-filtered" as const,
		offerHashes: Object.freeze(offerHashes),
		estimatedFpr,
		fillRatio,
	});
}

export function selectedSyncProtocol(protocol: string): SelectedSyncProtocol {
	return { mode: syncModeForProtocol(protocol), protocol: protocol as DRPSyncProtocol };
}

/** Validate negotiated Sync fields and the exact encoded message length before admission. */
export function validateNegotiatedSync(message: Message, protocol: string, encodedByteLength: number): void {
	if (message.type === MessageType.MESSAGE_TYPE_SYNC_REJECT) {
		syncModeForProtocol(protocol);
		if (encodedByteLength > SYNC_RESPONSE_BYTE_CAP) {
			throw new SyncTransportError("SYNC_RESPONSE_LIMIT", "Sync rejection exceeds the v1 byte ceiling");
		}
		return;
	}
	if (message.type === MessageType.MESSAGE_TYPE_SYNC_ACCEPT) {
		syncModeForProtocol(protocol);
		let response: SyncAccept;
		try {
			response = SyncAccept.decode(message.data);
		} catch (cause) {
			throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Sync response is not canonical protobuf", {
				cause,
			});
		}
		if (response.requested.length > SYNC_RESPONSE_VERTEX_CAP || encodedByteLength > SYNC_RESPONSE_BYTE_CAP) {
			throw new SyncTransportError("SYNC_RESPONSE_LIMIT", "Sync response exceeds the v1 sync ceiling");
		}
		return;
	}
	if (message.type !== MessageType.MESSAGE_TYPE_SYNC) return;
	const mode = syncModeForProtocol(protocol);
	if (mode === "bloom-sync") {
		if (encodedByteLength > SYNC_REQUEST_BYTE_CAP) {
			throw new SyncTransportError("SYNC_REQUEST_LIMIT", "Bloom sync request exceeds the sync byte ceiling");
		}
		decodeBloomSyncRequest(message.data);
		return;
	}
	let sync: Sync;
	try {
		sync = Sync.decode(message.data);
	} catch (cause) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Sync payload is not canonical protobuf", {
			cause,
		});
	}
	if (mode === "fallback") {
		if (sync.heads.length !== 0 || sync.sharedHeads.length !== 0 || sync.requestedHashes.length !== 0) {
			throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Heads fields are forbidden on fallback sync");
		}
		if (sync.vertexHashes.length > SYNC_FALLBACK_HASH_CAP || encodedByteLength > SYNC_REQUEST_BYTE_CAP) {
			throw new SyncTransportError("SYNC_FALLBACK_LIMIT", "Fallback inventory exceeds the v1 sync ceiling");
		}
		return;
	}

	if (sync.vertexHashes.length !== 0) {
		throw new SyncTransportError("SYNC_PROTOCOL_VIOLATION", "Fallback inventory is forbidden on heads sync");
	}
	const fields = [sync.heads, sync.sharedHeads, sync.requestedHashes] as const;
	const total = fields.reduce((count, hashes) => count + hashes.length, 0);
	if (
		fields.some((hashes) => hashes.length > SYNC_HEADS_FIELD_HASH_CAP) ||
		total > SYNC_HEADS_TOTAL_HASH_CAP ||
		encodedByteLength > SYNC_REQUEST_BYTE_CAP
	) {
		throw new SyncTransportError("SYNC_REQUEST_LIMIT", "Heads request exceeds the v1 sync ceiling");
	}
}
