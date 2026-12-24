import { sha256 as nobleSha256 } from "@noble/hashes/sha2";
import { compareBytes, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalValuesEqual, canonicalWidth, decodeCanonicalExactness } from "@ts-drp/canonical/exact";
import type { CreatorArchiveAppendBinding } from "@ts-drp/protocol-v3/creator-close";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";

import {
	ARCHIVE_SCHEMA_VERSION_V1,
	ARCHIVE_SCHEMA_VERSION_V2,
	type ArchiveContentRecord,
	type ArchiveSchemaVersion,
	decodeColumnarArchiveContentChunk,
	decodeColumnarArchiveSegmentChunks,
	encodeColumnarArchiveSegmentChunks,
} from "./archive-columnar.js";
import { CompactMerkleAccumulator, verifyInclusion } from "./ct-merkle.js";
import { copyExactByteCarrier } from "./exact-byte-carrier.js";
import { type CloseSetHistoryCommitmentInput, deriveCloseSetHistoryCommitment } from "./history-commitment.js";
import type { AccumulatorSnapshot, InclusionProof } from "./types.js";
import {
	type Ed25519BatchVerifyOptions,
	type Ed25519BatchVerifyResult,
	verifyArchiveSignatureBatchStrict,
} from "./wasm-accelerator/index.js";

const DIGEST = /^[0-9a-f]{64}$/u;
const INDEX_LIMITS = Object.freeze({ maxBytes: 4096, maxDepth: 4, maxItems: 32 });
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const HASH_MAGIC = Uint8Array.of(0x44, 0x52, 0x50, 0x00);
const TEXT_ENCODER = new TextEncoder();
const DOMAIN_PREFIX_CACHE = new Map<string, Uint8Array>();
const U64_SCRATCH = new Uint8Array(8);
const U64_VIEW = new DataView(U64_SCRATCH.buffer);
const VERTEX_REQUIRED_KEYS = [
	"kind",
	"protocolMajor",
	"objectId",
	"epoch",
	"anchor",
	"author",
	"authorSequence",
	"logicalTime",
	"dependencies",
	"operation",
] as const;

function requireIntrinsicGetter(target: object, property: string): () => unknown {
	const getter = Object.getOwnPropertyDescriptor(target, property)?.get;
	if (getter === undefined) {
		throw new TypeError(`missing intrinsic getter ${property}`);
	}
	return getter;
}

const intrinsicUint8ArrayPrototype = Uint8Array.prototype;
const intrinsicArrayBufferPrototype = ArrayBuffer.prototype;
const intrinsicTypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicTypedArrayByteLengthGetter = requireIntrinsicGetter(intrinsicTypedArrayPrototype, "byteLength");
const intrinsicTypedArrayByteOffsetGetter = requireIntrinsicGetter(intrinsicTypedArrayPrototype, "byteOffset");
const intrinsicTypedArrayBufferGetter = requireIntrinsicGetter(intrinsicTypedArrayPrototype, "buffer");
const intrinsicArrayBufferByteLengthGetter = requireIntrinsicGetter(intrinsicArrayBufferPrototype, "byteLength");
const intrinsicArrayBufferResizableGetter = Object.getOwnPropertyDescriptor(
	intrinsicArrayBufferPrototype,
	"resizable"
)?.get;
const VIEW_OVERRIDES = ["buffer", "byteLength", "byteOffset", "length"] as const;
const SINGLE_PART_SCRATCH_MAX = 4224;
const SINGLE_PART_SCRATCH = new Uint8Array(SINGLE_PART_SCRATCH_MAX);

/**
 * Verifies the exact same unshared, attached, full-buffer, non-resizable Uint8Array contract as
 * `copyExactByteCarrier` so callers can avoid redundant copies on valid carriers while keeping
 * identical fail-closed rejection on partial views, resizable buffers, or subclasses.
 */
function isExactByteCarrierFast(value: unknown, maxBytes: number): value is Uint8Array {
	if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== intrinsicUint8ArrayPrototype) {
		return false;
	}
	for (let i = 0; i < VIEW_OVERRIDES.length; i++) {
		if (Object.hasOwn(value, VIEW_OVERRIDES[i])) return false;
	}
	try {
		const byteLength = Reflect.apply(intrinsicTypedArrayByteLengthGetter, value, []) as number;
		const byteOffset = Reflect.apply(intrinsicTypedArrayByteOffsetGetter, value, []) as number;
		const buffer = Reflect.apply(intrinsicTypedArrayBufferGetter, value, []) as unknown;
		if (
			buffer === null ||
			typeof buffer !== "object" ||
			Object.getPrototypeOf(buffer) !== intrinsicArrayBufferPrototype
		) {
			return false;
		}
		const bufferByteLength = Reflect.apply(intrinsicArrayBufferByteLengthGetter, buffer, []) as number;
		const resizable =
			intrinsicArrayBufferResizableGetter === undefined
				? false
				: (Reflect.apply(intrinsicArrayBufferResizableGetter, buffer, []) as boolean);
		return (
			byteLength > 0 && byteLength <= maxBytes && byteOffset === 0 && byteLength === bufferByteLength && !resizable
		);
	} catch {
		return false;
	}
}

interface NativeSha256Hash {
	update(data: Uint8Array): NativeSha256Hash;
	digest(encoding: "hex"): string;
}

interface NativeCryptoModule {
	createHash(algorithm: "sha256"): NativeSha256Hash;
	hash?: ((algorithm: "sha256", data: Uint8Array, outputEncoding: "hex") => string) | undefined;
}

type HostProcess = {
	getBuiltinModule?(id: string): unknown;
};

interface ResolvedNativeSha256 {
	readonly createHash: ((algorithm: "sha256") => NativeSha256Hash) | null;
	readonly oneshotHex: ((algorithm: "sha256", data: Uint8Array, outputEncoding: "hex") => string) | null;
}

let resolvedNativeSha256: ResolvedNativeSha256 | undefined;

function getDomainPrefix(domain: string): Uint8Array {
	let prefix = DOMAIN_PREFIX_CACHE.get(domain);
	if (prefix !== undefined) return prefix;
	const domainBytes = TEXT_ENCODER.encode(domain);
	prefix = new Uint8Array(8 + domainBytes.byteLength);
	prefix.set(HASH_MAGIC, 0);
	new DataView(prefix.buffer).setUint32(4, domainBytes.byteLength, false);
	prefix.set(domainBytes, 8);
	if (DOMAIN_PREFIX_CACHE.size >= 64) DOMAIN_PREFIX_CACHE.clear();
	DOMAIN_PREFIX_CACHE.set(domain, prefix);
	return prefix;
}

function u64beScratch(value: number): Uint8Array {
	U64_VIEW.setUint32(0, Math.floor(value / 0x1_0000_0000), false);
	U64_VIEW.setUint32(4, value >>> 0, false);
	return U64_SCRATCH;
}

function resolveNativeSha256(): ResolvedNativeSha256 {
	if (resolvedNativeSha256 !== undefined) return resolvedNativeSha256;
	let createHashFn: ResolvedNativeSha256["createHash"] = null;
	let oneshotHexFn: ResolvedNativeSha256["oneshotHex"] = null;
	try {
		const host = (globalThis as typeof globalThis & { process?: HostProcess }).process;
		if (typeof host?.getBuiltinModule === "function") {
			const mod = host.getBuiltinModule("node:crypto") as NativeCryptoModule | undefined;
			const probeDomain = "ts-drp/archive-segment/v3";
			const probeInput = Uint8Array.of(1, 2, 3);
			const expected = hex(hashDomain(probeDomain, probeInput));
			const vExpected = hex(digestReceivedVertexPreimage(probeInput));
			if (mod !== undefined && typeof mod.createHash === "function") {
				const fn = mod.createHash.bind(mod);
				const h = fn("sha256");
				h.update(getDomainPrefix(probeDomain));
				h.update(u64beScratch(probeInput.byteLength));
				h.update(probeInput);
				const got = h.digest("hex");
				const vh = fn("sha256");
				vh.update(getDomainPrefix("ts-drp/vertex/v3"));
				vh.update(u64beScratch(probeInput.byteLength));
				vh.update(probeInput);
				const vGot = vh.digest("hex");
				if (got === expected && vGot === vExpected) {
					createHashFn = fn;
				}
			}
			if (mod !== undefined && typeof mod.hash === "function") {
				const fn = mod.hash.bind(mod);
				const prefix = getDomainPrefix("ts-drp/vertex/v3");
				const len = prefix.byteLength + 8 + probeInput.byteLength;
				SINGLE_PART_SCRATCH.set(prefix, 0);
				SINGLE_PART_SCRATCH.set(u64beScratch(probeInput.byteLength), prefix.byteLength);
				SINGLE_PART_SCRATCH.set(probeInput, prefix.byteLength + 8);
				if (fn("sha256", SINGLE_PART_SCRATCH.subarray(0, len), "hex") === vExpected) {
					oneshotHexFn = fn;
				}
			}
		}
	} catch {
		createHashFn = null;
		oneshotHexFn = null;
	}
	resolvedNativeSha256 = { createHash: createHashFn, oneshotHex: oneshotHexFn };
	return resolvedNativeSha256;
}

function hashDomainHex(domain: string, ...parts: readonly Uint8Array[]): string {
	const { oneshotHex, createHash: createHashFn } = resolveNativeSha256();
	if (parts.length === 1 && oneshotHex !== null) {
		const part = parts[0];
		const prefix = getDomainPrefix(domain);
		const totalLen = prefix.byteLength + 8 + part.byteLength;
		if (totalLen <= SINGLE_PART_SCRATCH_MAX) {
			SINGLE_PART_SCRATCH.set(prefix, 0);
			SINGLE_PART_SCRATCH.set(u64beScratch(part.byteLength), prefix.byteLength);
			SINGLE_PART_SCRATCH.set(part, prefix.byteLength + 8);
			return oneshotHex("sha256", SINGLE_PART_SCRATCH.subarray(0, totalLen), "hex");
		}
	}
	if (createHashFn !== null) {
		const h = createHashFn("sha256");
		h.update(getDomainPrefix(domain));
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			h.update(u64beScratch(part.byteLength));
			h.update(part);
		}
		return h.digest("hex");
	}
	return hex(hashDomain(domain, ...parts));
}

function createSinglePartDomainStreamHex(
	domain: string,
	totalPartByteLength: number
): { update(chunk: Uint8Array): void; digestHex(): string } {
	const prefix = getDomainPrefix(domain);
	const lengthBytes = new Uint8Array(8);
	const view = new DataView(lengthBytes.buffer);
	view.setUint32(0, Math.floor(totalPartByteLength / 0x1_0000_0000), false);
	view.setUint32(4, totalPartByteLength >>> 0, false);
	const createHashFn = resolveNativeSha256().createHash;
	if (createHashFn !== null) {
		const h = createHashFn("sha256");
		h.update(prefix);
		h.update(lengthBytes);
		return {
			update(chunk: Uint8Array): void {
				h.update(chunk);
			},
			digestHex(): string {
				return h.digest("hex");
			},
		};
	}
	const h = nobleSha256.create();
	h.update(prefix);
	h.update(lengthBytes);
	return {
		update(chunk: Uint8Array): void {
			h.update(chunk);
		},
		digestHex(): string {
			return hex(h.digest());
		},
	};
}

/** Explicit construction/read ceilings, not a proof budget or a hard-memory target. */
export interface ArchiveLimits {
	readonly maxSegmentBytes: number;
	readonly maxRecordsPerSegment: number;
	readonly chunkBytes: number;
	readonly maxChunks: number;
	readonly maxSegments: number;
}

/** Original source bytes, captured under the existing closed replay authenticator. */
export interface ClosedArchiveSourceRecord {
	readonly vertexDigest: string;
	readonly exactCanonicalPreimageBytes: Uint8Array;
	readonly detachedSignature: Uint8Array;
}

export interface ArchiveChunk {
	readonly index: number;
	readonly digest: string;
	readonly bytes: Uint8Array;
}

/** This is an unsigned content artifact. Only a certified Cut/snapshot authenticates its root. */
export interface ArchiveSegment {
	readonly segmentDigest: string;
	readonly exactCanonicalDescriptorBytes: Uint8Array;
	readonly exactCanonicalIndexEntryBytes: Uint8Array;
	readonly chunks: readonly ArchiveChunk[];
	readonly startOrdinal: number;
	readonly endOrdinal: number;
	readonly recordCount: number;
}

export interface ClosedEpochArchiveInput {
	readonly close: CloseSetHistoryCommitmentInput;
	/** Complete close-set keyset: local-issued AND admitted foreign records, before retirement. */
	readonly sourceRecords: readonly ClosedArchiveSourceRecord[];
	readonly limits: ArchiveLimits;
	/** Optional archive segment schema version (`1` = default legacy v1, `2` = opt-in columnar `drp-columnar-v1`). */
	readonly schemaVersion?: ArchiveSchemaVersion | undefined;
}

export interface ClosedEpochArchive {
	readonly objectId: string;
	readonly epoch: number;
	readonly sourceAnchorDigest: string;
	readonly closeSetRoot: string;
	readonly historyRoot: string;
	readonly historySize: number;
	readonly segments: readonly ArchiveSegment[];
	/** Exact encoded byte categories. They do not assert native proof charges or peak memory. */
	readonly encodedBytes: Readonly<{
		sourcePreimages: number;
		sourceSignatures: number;
		segmentPayloads: number;
		segmentDescriptors: number;
		indexEntries: number;
	}>;
}

/** Exact byte plan, not authorization, a native preparation receipt or permission to delete. */
export interface ClosedEpochArchiveAppend {
	readonly binding: CreatorArchiveAppendBinding;
	readonly snapshot: AccumulatorSnapshot;
	readonly artifacts: readonly Readonly<{
		ref:
			| Readonly<{ kind: "segment" | "index-entry"; digest: string; byteLength: number }>
			| Readonly<{ kind: "chunk"; digest: string; byteLength: number; startOrdinal: number; chunkIndex: number }>;
		bytes: Uint8Array;
	}>[];
	readonly indexEntries: readonly Readonly<{ kind: "index-entry"; digest: string; byteLength: number }>[];
}

export interface ArchiveRecord {
	readonly ordinal: number;
	readonly vertexDigest: string;
	readonly exactCanonicalPreimageBytes: Uint8Array;
	readonly detachedSignature: Uint8Array;
}

/** Scalar constructor widths. No source bytes/signatures or authority are fabricated.
 * The original authenticated planning owner supplies complete ordered membership.
 * New ordinary admissions may extend this plan; they are not promised up front. */
export function measureArchiveAppendCapacityForSizing(
	input: Readonly<{
		objectId: string;
		epoch: number;
		records: readonly Readonly<{ ordinal: number; preimageByteLength: number }>[];
		limits: ArchiveLimits;
	}>
): Readonly<{
	artifactBytes: number;
	artifactCount: number;
	indexEntries: number;
	maxArtifactBytes: number;
	segments: readonly Readonly<{ descriptorByteLength: number; indexEntryByteLength: number }>[];
}> {
	const limits = captureLimits(input.limits);
	integer(input.epoch, "archive capacity epoch");
	if (typeof input.objectId !== "string" || input.objectId.length < 1 || input.objectId.length > 1024)
		throw new TypeError("archive capacity object is invalid");
	const countWidth = (n: number): number => {
		let width = 1;
		while (n >= 128) {
			n = Math.floor(n / 128);
			width++;
		}
		return width;
	};
	let artifactBytes = 0,
		artifactCount = 0,
		indexEntries = 0,
		maxArtifactBytes = 0;
	const segments: Array<{ descriptorByteLength: number; indexEntryByteLength: number }> = [];
	let pending: Array<{ ordinal: number; width: number }> = [];
	// Kept as rows are added: summing the segment again for each row costs its square on every admission.
	let pendingBase = 0,
		pendingRows = 0;
	const base = (startOrdinal: number): number =>
		canonicalWidth({
			kind: "drp-archive-segment-payload",
			protocolMajor: 3,
			schemaVersion: 1,
			objectId: input.objectId,
			epoch: input.epoch,
			startOrdinal,
			records: [],
		});
	const payloadWidth = (rowsWidth: number, count: number): number =>
		add(pendingBase, add(rowsWidth, countWidth(count) - 1));
	const flush = (): void => {
		if (pending.length === 0) return;
		if (++indexEntries > limits.maxSegments) throw new RangeError("archive prospective segment capacity exhausted");
		const payloadBytes = payloadWidth(pendingRows, pending.length),
			startOrdinal = pending[0].ordinal,
			endOrdinal = pending[pending.length - 1].ordinal;
		const count = Math.ceil(payloadBytes / limits.chunkBytes);
		if (count > limits.maxChunks || payloadBytes > limits.maxSegmentBytes)
			throw new RangeError(
				`archive prospective chunk capacity exhausted: payloadBytes=${payloadBytes} maxSegmentBytes=${limits.maxSegmentBytes} chunks=${count} maxChunks=${limits.maxChunks}`
			);
		const chunks = Array.from({ length: count }, (_, index) => ({
			index,
			digest: "0".repeat(64),
			byteLength: Math.min(limits.chunkBytes, payloadBytes - index * limits.chunkBytes),
		}));
		// Fixed-width digest placeholders are exclusively serializer measurements.
		const descriptorWidth = canonicalWidth(
			{
				kind: "drp-archive-segment",
				protocolMajor: 3,
				encodingVersion: "drp-canonical-profile-1",
				schemaVersion: 1,
				objectId: input.objectId,
				epoch: input.epoch,
				startOrdinal,
				endOrdinal,
				recordCount: pending.length,
				payloadDigest: "0".repeat(64),
				totalBytes: payloadBytes,
				chunks,
			},
			{ maxBytes: limits.maxSegmentBytes, maxDepth: 8, maxItems: 1_000_000 }
		);
		const indexWidth = canonicalWidth(
			{
				objectId: input.objectId,
				startOrdinal,
				endOrdinal,
				recordCount: pending.length,
				segmentDigest: "0".repeat(64),
				payloadDigest: "0".repeat(64),
			},
			INDEX_LIMITS
		);
		artifactBytes = add(artifactBytes, add(payloadBytes, add(descriptorWidth, indexWidth)));
		artifactCount = add(artifactCount, 2 + count);
		segments.push(Object.freeze({ descriptorByteLength: descriptorWidth, indexEntryByteLength: indexWidth }));
		maxArtifactBytes = Math.max(
			maxArtifactBytes,
			descriptorWidth,
			indexWidth,
			...chunks.map((chunk) => chunk.byteLength)
		);
		pending = [];
		pendingRows = 0;
	};
	let prior = -1;
	for (const row of input.records) {
		integer(row.ordinal, "archive capacity ordinal");
		integer(row.preimageByteLength, "archive capacity preimage bytes", 1);
		if (prior !== -1 && row.ordinal !== prior + 1) throw new TypeError("archive capacity membership is not contiguous");
		prior = row.ordinal;
		const width = add(
			canonicalWidth({
				ordinal: row.ordinal,
				vertexDigest: "0".repeat(64),
				exactCanonicalPreimageBytes: new Uint8Array(0),
				detachedSignature: new Uint8Array(0),
			}),
			add(row.preimageByteLength + countWidth(row.preimageByteLength) - 1, 64)
		);
		const next = { ordinal: row.ordinal, width };
		if (
			pending.length >= limits.maxRecordsPerSegment ||
			(pending.length > 0 && payloadWidth(add(pendingRows, width), pending.length + 1) > limits.maxSegmentBytes)
		)
			flush();
		if (pending.length === 0) pendingBase = base(row.ordinal);
		pending.push(next);
		pendingRows = add(pendingRows, width);
	}
	flush();
	return Object.freeze({
		artifactBytes,
		artifactCount,
		indexEntries,
		maxArtifactBytes,
		segments: Object.freeze(segments),
	});
}

function record(value: unknown, keys: readonly string[], name: string): Record<string, unknown> {
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		throw new TypeError(`${name} is not a plain record`);
	const ownKeys = Reflect.ownKeys(value);
	if (ownKeys.length !== keys.length || ownKeys.some((key) => typeof key !== "string" || !keys.includes(key)))
		throw new TypeError(`${name} fields are invalid`);
	const output: Record<string, unknown> = {};
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor?.enumerable !== true || !("value" in descriptor))
			throw new TypeError(`${name} requires data fields`);
		output[key] = descriptor.value;
	}
	return output;
}

function integer(value: unknown, name: string, minimum = 0): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
		throw new TypeError(`${name} is not a bounded safe integer`);
	return value;
}

function digest(value: unknown, name: string): string {
	if (typeof value !== "string" || !DIGEST.test(value)) throw new TypeError(`${name} is not a SHA-256 digest`);
	return value;
}

function hex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.byteLength; i++) out += HEX_TABLE[bytes[i] as number] as string;
	return out;
}

function digestBytes(value: string): Uint8Array {
	const valid = digest(value, "root");
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) out[i] = Number.parseInt(valid.slice(i * 2, i * 2 + 2), 16);
	return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	);
}

/**
 * Fast-path registered v3 vertex preimage structural check for already-verified exact canonical decodings.
 * Mirrors `registry-v1.json` vertex schema; returns false on any unexpected shape so callers fall back
 * to `vertexCanonicalBytes`.
 */
function isExactRegisteredVertexPreimageFast(vertex: Readonly<Record<string, unknown>>): boolean {
	if (!isPlainObject(vertex)) return false;
	const keys = Reflect.ownKeys(vertex);
	const hasSettlementSource = Object.hasOwn(vertex, "settlementSource");
	if (keys.length !== (hasSettlementSource ? 11 : 10)) return false;
	for (let i = 0; i < VERTEX_REQUIRED_KEYS.length; i++) {
		if (!Object.hasOwn(vertex, VERTEX_REQUIRED_KEYS[i])) return false;
	}
	if (
		vertex.kind !== "drp-vertex" ||
		vertex.protocolMajor !== 3 ||
		typeof vertex.objectId !== "string" ||
		vertex.objectId.length < 1 ||
		vertex.objectId.length > 1024 ||
		typeof vertex.epoch !== "number" ||
		!Number.isSafeInteger(vertex.epoch) ||
		vertex.epoch < 0 ||
		typeof vertex.anchor !== "string" ||
		!DIGEST.test(vertex.anchor) ||
		typeof vertex.author !== "string" ||
		vertex.author.length < 1 ||
		vertex.author.length > 1024 ||
		typeof vertex.authorSequence !== "number" ||
		!Number.isSafeInteger(vertex.authorSequence) ||
		vertex.authorSequence < 0 ||
		typeof vertex.logicalTime !== "number" ||
		!Number.isSafeInteger(vertex.logicalTime) ||
		vertex.logicalTime < 1 ||
		!isPlainObject(vertex.operation) ||
		(hasSettlementSource && !isPlainObject(vertex.settlementSource))
	) {
		return false;
	}
	const deps = vertex.dependencies;
	if (!Array.isArray(deps) || deps.length < 1) return false;
	let prev: string | undefined;
	for (let i = 0; i < deps.length; i++) {
		const dep = deps[i];
		if (typeof dep !== "string" || !DIGEST.test(dep)) return false;
		if (prev !== undefined && !(prev < dep)) return false;
		prev = dep;
	}
	return true;
}

function add(left: number, right: number): number {
	if (right > Number.MAX_SAFE_INTEGER - left) throw new RangeError("archive byte/ordinal sum is unsafe");
	return left + right;
}

function captureLimits(value: ArchiveLimits): ArchiveLimits {
	const input = record(
		value,
		["maxSegmentBytes", "maxRecordsPerSegment", "chunkBytes", "maxChunks", "maxSegments"],
		"archive limits"
	);
	const limits = Object.fromEntries(
		Object.entries(input).map(([key, entry]) => [key, integer(entry, key, 1)])
	) as unknown as ArchiveLimits;
	if (limits.chunkBytes > limits.maxSegmentBytes) throw new TypeError("chunkBytes exceeds maxSegmentBytes");
	return Object.freeze(limits);
}

function canonicalRecordWithExactness(
	bytes: Uint8Array,
	maxBytes: number
): Readonly<{ value: Readonly<Record<string, unknown>>; exact: boolean }> {
	const limits = { maxBytes, maxDepth: 128, maxItems: 1_000_000 };
	const { value, exact } = decodeCanonicalExactness(bytes, limits);
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		(!exact && compareBytes(encodeCanonical(value, limits), bytes) !== 0)
	)
		throw new TypeError("archive source/descriptor is not canonical");
	return { value: value as Readonly<Record<string, unknown>>, exact };
}

function canonicalRecord(bytes: Uint8Array, maxBytes: number): Readonly<Record<string, unknown>> {
	return canonicalRecordWithExactness(bytes, maxBytes).value;
}

function payloadBytes(
	objectId: string,
	epoch: number,
	records: readonly ArchiveRecord[],
	maxBytes: number
): Uint8Array {
	return encodeCanonical(
		{
			kind: "drp-archive-segment-payload",
			protocolMajor: 3,
			schemaVersion: 1,
			objectId,
			epoch,
			startOrdinal: records[0]?.ordinal ?? 0,
			records,
		},
		{ maxBytes, maxDepth: 128, maxItems: 1_000_000 }
	);
}

function chunkDigestEncoded(
	encodedObjectId: Uint8Array,
	encodedStartOrdinal: Uint8Array,
	index: number,
	bytes: Uint8Array
): string {
	return hashDomainHex("ts-drp/archive-chunk/v3", encodedObjectId, encodedStartOrdinal, encodeCanonical(index), bytes);
}

function indexEntry(descriptor: Readonly<Record<string, unknown>>, segmentDigest: string): Uint8Array {
	return encodeCanonical(
		{
			objectId: descriptor.objectId,
			startOrdinal: descriptor.startOrdinal,
			endOrdinal: descriptor.endOrdinal,
			recordCount: descriptor.recordCount,
			segmentDigest,
			payloadDigest: descriptor.payloadDigest,
		},
		INDEX_LIMITS
	);
}

function buildSegmentV1(
	objectId: string,
	epoch: number,
	records: readonly ArchiveRecord[],
	limits: ArchiveLimits
): ArchiveSegment {
	const payload = payloadBytes(objectId, epoch, records, limits.maxSegmentBytes);
	const startOrdinal = records[0].ordinal;
	const encodedObjectId = encodeCanonical(objectId);
	const encodedStartOrdinal = encodeCanonical(startOrdinal);
	const chunks: ArchiveChunk[] = [];
	for (let offset = 0; offset < payload.byteLength; offset += limits.chunkBytes) {
		if (chunks.length >= limits.maxChunks) throw new RangeError("archive chunk capacity exhausted");
		const bytes = payload.slice(offset, Math.min(payload.byteLength, offset + limits.chunkBytes));
		const index = chunks.length;
		chunks.push(
			Object.freeze({ index, bytes, digest: chunkDigestEncoded(encodedObjectId, encodedStartOrdinal, index, bytes) })
		);
	}
	const descriptor = {
		kind: "drp-archive-segment",
		protocolMajor: 3,
		encodingVersion: "drp-canonical-profile-1",
		schemaVersion: ARCHIVE_SCHEMA_VERSION_V1,
		objectId,
		epoch,
		startOrdinal,
		endOrdinal: records[records.length - 1].ordinal,
		recordCount: records.length,
		payloadDigest: hashDomainHex("ts-drp/archive-payload/v3", payload),
		totalBytes: payload.byteLength,
		chunks: chunks.map(({ index, digest, bytes }) => ({ index, digest, byteLength: bytes.byteLength })),
	};
	const exactCanonicalDescriptorBytes = encodeCanonical(descriptor, {
		maxBytes: limits.maxSegmentBytes,
		maxDepth: 8,
		maxItems: 1_000_000,
	});
	const segmentDigest = hashDomainHex("ts-drp/archive-segment/v3", exactCanonicalDescriptorBytes);
	return Object.freeze({
		segmentDigest,
		exactCanonicalDescriptorBytes,
		exactCanonicalIndexEntryBytes: indexEntry(descriptor, segmentDigest),
		chunks: Object.freeze(chunks),
		startOrdinal,
		endOrdinal: descriptor.endOrdinal,
		recordCount: records.length,
	});
}

/**
 * Builds one immutable `schemaVersion: 2` (`drp-columnar-v1`) archive segment with split
 * `contentChunk` (compressed columnar columns) and `signatureChunk` (raw `N × 64 B` Ed25519
 * signatures) committed under a single canonical `archiveSegment` descriptor / RFC 9162 Merkle leaf.
 */
export function buildArchiveSegmentV2(
	input: Readonly<{
		objectId: string;
		epoch: number;
		records: readonly ArchiveRecord[];
		limits: ArchiveLimits;
	}>
): ArchiveSegment {
	const limits = captureLimits(input.limits);
	const { objectId, epoch, records } = input;
	if (records.length < 1 || records.length > limits.maxRecordsPerSegment) {
		throw new RangeError("archive v2 segment record count out of bounds");
	}
	const startOrdinal = records[0].ordinal;
	const { contentChunk, signatureChunk } = encodeColumnarArchiveSegmentChunks({
		objectId,
		epoch,
		startOrdinal,
		records,
		maxDecompressedBytes: limits.maxSegmentBytes,
	});
	const totalBytes = add(contentChunk.byteLength, signatureChunk.byteLength);
	if (totalBytes > limits.maxSegmentBytes) {
		throw new RangeError(
			`archive v2 segment totalBytes (${totalBytes}) exceeds maxSegmentBytes (${limits.maxSegmentBytes})`
		);
	}
	const encodedObjectId = encodeCanonical(objectId);
	const encodedStartOrdinal = encodeCanonical(startOrdinal);
	const chunks: ArchiveChunk[] = [];
	const pushSliced = (buf: Uint8Array): void => {
		for (let offset = 0; offset < buf.byteLength; offset += limits.chunkBytes) {
			if (chunks.length >= limits.maxChunks) throw new RangeError("archive chunk capacity exhausted");
			const slice =
				offset === 0 && buf.byteLength <= limits.chunkBytes
					? buf
					: buf.slice(offset, Math.min(buf.byteLength, offset + limits.chunkBytes));
			const index = chunks.length;
			chunks.push(
				Object.freeze({
					index,
					bytes: slice,
					digest: chunkDigestEncoded(encodedObjectId, encodedStartOrdinal, index, slice),
				})
			);
		}
	};
	// Content chunks come first (index 0..K-1); signature chunks come second (index K..M-1), never mixed!
	pushSliced(contentChunk);
	pushSliced(signatureChunk);

	const payloadStream = createSinglePartDomainStreamHex("ts-drp/archive-payload/v3", totalBytes);
	payloadStream.update(contentChunk);
	payloadStream.update(signatureChunk);
	const payloadDigest = payloadStream.digestHex();

	const descriptor = {
		kind: "drp-archive-segment",
		protocolMajor: 3,
		encodingVersion: "drp-canonical-profile-1",
		schemaVersion: ARCHIVE_SCHEMA_VERSION_V2,
		objectId,
		epoch,
		startOrdinal,
		endOrdinal: records[records.length - 1].ordinal,
		recordCount: records.length,
		payloadDigest,
		totalBytes,
		chunks: chunks.map(({ index, digest, bytes }) => ({ index, digest, byteLength: bytes.byteLength })),
	};
	const exactCanonicalDescriptorBytes = encodeCanonical(descriptor, {
		maxBytes: limits.maxSegmentBytes,
		maxDepth: 8,
		maxItems: 1_000_000,
	});
	const segmentDigest = hashDomainHex("ts-drp/archive-segment/v3", exactCanonicalDescriptorBytes);
	return Object.freeze({
		segmentDigest,
		exactCanonicalDescriptorBytes,
		exactCanonicalIndexEntryBytes: indexEntry(descriptor, segmentDigest),
		chunks: Object.freeze(chunks),
		startOrdinal,
		endOrdinal: descriptor.endOrdinal,
		recordCount: records.length,
	});
}

function buildSegment(
	objectId: string,
	epoch: number,
	records: readonly ArchiveRecord[],
	limits: ArchiveLimits,
	schemaVersion: ArchiveSchemaVersion
): ArchiveSegment {
	return schemaVersion === ARCHIVE_SCHEMA_VERSION_V2
		? buildArchiveSegmentV2({ objectId, epoch, records, limits })
		: buildSegmentV1(objectId, epoch, records, limits);
}

/**
 * Constructs immutable content-addressed artifacts from one COMPLETE closed epoch.
 * Structural/order/digest/byte-census checks are performed here. Signature, ACL,
 * author/sequence and closed-fold authentication remain with the existing source
 * replay owner: this function does not mint transferable authority or certify a root.
 * Final Cut/QC bytes are deliberately absent, avoiding a root-to-Cut hash cycle.
 */
export async function produceClosedEpochArchive(input: ClosedEpochArchiveInput): Promise<ClosedEpochArchive> {
	const limits = captureLimits(input.limits);
	const schemaVersion: ArchiveSchemaVersion = input.schemaVersion ?? ARCHIVE_SCHEMA_VERSION_V1;
	if (schemaVersion !== ARCHIVE_SCHEMA_VERSION_V1 && schemaVersion !== ARCHIVE_SCHEMA_VERSION_V2) {
		throw new TypeError(`unsupported archive schemaVersion: ${String(schemaVersion)}`);
	}
	integer(input.close.maxEpochBytes, "maxEpochBytes", 1);
	integer(input.close.maxEpochVertices, "maxEpochVertices", 1);
	if (
		!Array.isArray(input.sourceRecords) ||
		input.sourceRecords.length > input.close.maxEpochVertices ||
		input.close.vertices.size !== input.sourceRecords.length + 1 ||
		input.close.vertices.size > input.close.maxEpochVertices
	)
		throw new TypeError("archive source keyset/graph exceeds the complete closed graph bound");
	const anchorBytes = copyExactByteCarrier(
		input.close.exactCanonicalEpochAnchorPreimageBytes,
		"archive source anchor",
		{ maxBytes: 65_536 }
	);
	const anchor = canonicalRecord(anchorBytes, 65_536);
	const objectId = anchor.objectId;
	if (typeof objectId !== "string" || objectId.length < 1 || objectId.length > 1024)
		throw new TypeError("archive objectId is invalid");
	const epoch = integer(anchor.epoch, "archive source epoch");
	const sourceAnchorDigest = hashDomainHex("ts-drp/epoch-anchor/v3", anchorBytes);
	const sources = new Map<string, ClosedArchiveSourceRecord>();
	const operationByteLengths = new Map<string, number>();
	let sourcePreimages = 0;
	let sourceSignatures = 0;
	for (const candidate of input.sourceRecords) {
		const source = record(
			candidate,
			["vertexDigest", "exactCanonicalPreimageBytes", "detachedSignature"],
			"archive source record"
		);
		const vertexDigest = digest(source.vertexDigest, "archive source vertex");
		if (sources.has(vertexDigest)) throw new TypeError("duplicate archive source identity");
		const bytes = copyExactByteCarrier(source.exactCanonicalPreimageBytes as Uint8Array, "archive source preimage", {
			maxBytes: input.close.maxEpochBytes - sourcePreimages,
		});
		const signature = copyExactByteCarrier(source.detachedSignature as Uint8Array, "archive source signature", {
			maxBytes: 64,
		});
		if (signature.byteLength !== 64 || hashDomainHex("ts-drp/vertex/v3", bytes) !== vertexDigest)
			throw new TypeError("archive source digest/signature shape mismatch");
		const { value: decoded, exact: decodedExact } = canonicalRecordWithExactness(bytes, input.close.maxEpochBytes);
		if (
			!(decodedExact && isExactRegisteredVertexPreimageFast(decoded)) &&
			compareBytes(vertexCanonicalBytes(decoded), bytes) !== 0
		)
			throw new TypeError("archive source is not an exact registered vertex preimage");
		const vertex = input.close.vertices.get(vertexDigest);
		if (
			vertex === undefined ||
			decoded.kind !== "drp-vertex" ||
			decoded.objectId !== objectId ||
			decoded.epoch !== epoch ||
			decoded.anchor !== sourceAnchorDigest
		)
			throw new TypeError("archive source context differs from the closed fold");
		const projected = {
			kind: decoded.kind,
			objectId: decoded.objectId,
			epoch: decoded.epoch,
			anchor: decoded.anchor,
			dependencies: decoded.dependencies,
			operation: decoded.operation,
		};
		const expected = {
			kind: vertex.kind,
			objectId: vertex.objectId,
			epoch: vertex.epoch,
			anchor: vertex.anchor,
			dependencies: vertex.dependencies,
			operation: vertex.operation,
		};
		if (!canonicalValuesEqual(projected, expected))
			throw new TypeError("archive source operation/dependencies differ from the closed fold");
		sources.set(vertexDigest, { vertexDigest, exactCanonicalPreimageBytes: bytes, detachedSignature: signature });
		if (schemaVersion === ARCHIVE_SCHEMA_VERSION_V2) {
			operationByteLengths.set(vertexDigest, canonicalWidth(decoded.operation));
		}
		sourcePreimages = add(sourcePreimages, bytes.byteLength);
		sourceSignatures = add(sourceSignatures, signature.byteLength);
	}
	const commitment = await deriveCloseSetHistoryCommitment(input.close);
	if (commitment.anchorHash !== sourceAnchorDigest || sources.size !== commitment.closeSetCount)
		throw new TypeError("archive source keyset differs from complete close membership");
	const ordered: ArchiveRecord[] = commitment.closeSetEntries.map((entry) => {
		const source = sources.get(entry.vertexHash);
		if (
			source === undefined ||
			source.exactCanonicalPreimageBytes.byteLength !== entry.authenticatedCanonicalPreimageByteLength
		)
			throw new TypeError("archive source bytes are missing or disagree with authenticated byte charges");
		return Object.freeze({ ...source, ordinal: entry.ordinal });
	});
	const segments: ArchiveSegment[] = [];
	let pending: ArchiveRecord[] = [];
	let recordBytes = 0;
	// Canonical array count uses a varuint; compute its exact width, not a speculative allowance.
	const countWidth = (count: number): number => {
		let width = 1;
		while (count >= 128) {
			count = Math.floor(count / 128);
			width++;
		}
		return width;
	};
	const flush = (): void => {
		if (pending.length === 0) return;
		if (segments.length >= limits.maxSegments) throw new RangeError("archive segment capacity exhausted");
		segments.push(buildSegment(objectId, epoch, pending, limits, schemaVersion));
		pending = [];
		recordBytes = 0;
	};
	if (schemaVersion === ARCHIVE_SCHEMA_VERSION_V1) {
		const payloadBaseWidth = (startOrdinal: number): number =>
			canonicalWidth({
				kind: "drp-archive-segment-payload",
				protocolMajor: 3,
				schemaVersion: 1,
				objectId,
				epoch,
				startOrdinal,
				records: [],
			});
		let currentBase = 0;
		for (const entry of ordered) {
			const size = canonicalWidth(entry, {
				maxBytes: limits.maxSegmentBytes,
				maxDepth: 128,
				maxItems: 1_000_000,
			});
			if (pending.length === 0) {
				currentBase = payloadBaseWidth(entry.ordinal);
			}
			if (
				pending.length >= limits.maxRecordsPerSegment ||
				(pending.length > 0 &&
					add(add(currentBase, add(recordBytes, size)), countWidth(pending.length + 1) - 1) > limits.maxSegmentBytes)
			) {
				flush();
				currentBase = payloadBaseWidth(entry.ordinal);
			}
			pending.push(entry);
			recordBytes = add(recordBytes, size);
		}
		flush();
	} else {
		// Schema v2 (`drp-columnar-v1`): pack using exact encoded columnar + split-chunk capacity so
		// compressed epochs fit into minimal segments without false `maxSegments` rejections, while
		// bounding candidate size so large-operation epochs never do excessive encoding work.
		const tryBuildV2 = (slice: readonly ArchiveRecord[]): ArchiveSegment | null => {
			try {
				return buildArchiveSegmentV2({ objectId, epoch, records: slice, limits });
			} catch (cause) {
				if (
					cause instanceof RangeError ||
					(cause instanceof Error && Reflect.get(cause, "code") === "CANONICAL_ENCODING")
				) {
					return null;
				}
				throw cause;
			}
		};
		let cursor = 0;
		while (cursor < ordered.length) {
			if (segments.length >= limits.maxSegments) throw new RangeError("archive segment capacity exhausted");
			// Upper bound on records that can fit into signature chunks alone (`ceil(n * 64 / chunkBytes) <= maxChunks - 1` and `n * 64 < maxSegmentBytes`).
			const maxBySigBytes = Math.max(1, Math.floor((limits.maxSegmentBytes - 1) / 64));
			const maxBySigChunks = Math.max(1, Math.floor(((limits.maxChunks - 1) * limits.chunkBytes) / 64));
			let maxCandidate = Math.min(ordered.length - cursor, limits.maxRecordsPerSegment, maxBySigBytes, maxBySigChunks);
			// Also cap initial candidate using a strict lower bound on uncompressed columnar body size:
			// each vertex's canonical `operation` bytes survive verbatim in the uncompressed body
			// (operation lengths are RLE-encoded, so only the verbatim operation bytes themselves form
			// a strict lower bound), and `buildArchiveSegmentV2` caps uncompressed body bytes at
			// `limits.maxSegmentBytes`, so this sum can never overestimate.
			let rawContentLowerBound = 0;
			for (let k = 0; k < maxCandidate; k++) {
				const opBytes = operationByteLengths.get(ordered[cursor + k].vertexDigest) ?? 0;
				rawContentLowerBound += opBytes;
				if (k > 0 && rawContentLowerBound > limits.maxSegmentBytes) {
					maxCandidate = k;
					break;
				}
			}
			const fullSlice = ordered.slice(cursor, cursor + maxCandidate);
			const fullBuilt = tryBuildV2(fullSlice);
			if (fullBuilt !== null) {
				segments.push(fullBuilt);
				cursor += maxCandidate;
				continue;
			}
			// Binary search the largest prefix `1..maxCandidate-1` that fits actual columnar + chunk limits.
			let lo = 1;
			let hi = maxCandidate - 1;
			let bestSeg: ArchiveSegment | null = null;
			let bestLen = 0;
			while (lo <= hi) {
				const mid = lo + Math.floor((hi - lo) / 2);
				const built = tryBuildV2(ordered.slice(cursor, cursor + mid));
				if (built !== null) {
					bestSeg = built;
					bestLen = mid;
					lo = mid + 1;
				} else {
					hi = mid - 1;
				}
			}
			if (bestSeg === null) {
				// Re-throw the exact RangeError from a single-record segment that exceeds configured limits.
				bestSeg = buildArchiveSegmentV2({ objectId, epoch, records: ordered.slice(cursor, cursor + 1), limits });
				bestLen = 1;
			}
			segments.push(bestSeg);
			cursor += bestLen;
		}
	}
	return Object.freeze({
		objectId,
		epoch,
		sourceAnchorDigest,
		closeSetRoot: commitment.closeSetRoot,
		historyRoot: commitment.historyRoot,
		historySize: commitment.historySize,
		segments: Object.freeze(segments),
		encodedBytes: Object.freeze({
			sourcePreimages,
			sourceSignatures,
			segmentPayloads: segments.reduce(
				(sum, segment) =>
					add(
						sum,
						segment.chunks.reduce((total, chunk) => add(total, chunk.bytes.byteLength), 0)
					),
				0
			),
			segmentDescriptors: segments.reduce(
				(sum, segment) => add(sum, segment.exactCanonicalDescriptorBytes.byteLength),
				0
			),
			indexEntries: segments.reduce((sum, segment) => add(sum, segment.exactCanonicalIndexEntryBytes.byteLength), 0),
		}),
	});
}

/** Decoded fields of a Merkle-verified canonical archive index entry. */
export interface VerifiedArchiveIndexEntry {
	readonly objectId: string;
	readonly startOrdinal: number;
	readonly endOrdinal: number;
	readonly recordCount: number;
	readonly segmentDigest: string;
	readonly payloadDigest: string;
}

/** Internal/package result carrying both verified descriptor and verified records from a single decode pass. */
export interface ReadArchiveSegmentResult {
	readonly descriptor: Readonly<Record<string, unknown>>;
	readonly records: readonly ArchiveRecord[];
	readonly allAnchorsMatch: boolean;
}

/** Result of reading a segment in content-only scrollback mode (authenticates contentChunk without signature transfer). */
export interface ReadArchiveSegmentContentResult {
	readonly descriptor: Readonly<Record<string, unknown>>;
	readonly schemaVersion: ArchiveSchemaVersion;
	readonly records: readonly ArchiveContentRecord[];
	readonly contentChunkDigests: readonly string[];
	readonly signatureChunkDigests: readonly string[];
	readonly allAnchorsMatch: boolean;
}

/** Parsed chunk split plan for an archive segment descriptor. */
export interface ArchiveSegmentChunkPlan {
	readonly schemaVersion: ArchiveSchemaVersion;
	readonly contentChunkDigests: readonly string[];
	readonly signatureChunkDigests: readonly string[];
	readonly contentTotalBytes: number;
	readonly signatureTotalBytes: number;
}

async function appendArchiveIndexInternal(
	input: Readonly<{
		objectId: string;
		expectedPreviousRoot: string;
		previousSnapshot: AccumulatorSnapshot;
		previousEndOrdinal: number;
		previousLastEntry?: Readonly<{ exactCanonicalEntryBytes: Uint8Array; proof: InclusionProof }>;
		segments: readonly ArchiveSegment[];
		limits: ArchiveLimits;
	}>,
	preverifiedDescriptors: readonly Readonly<Record<string, unknown>>[] | undefined
): Promise<Readonly<{ root: string; snapshot: AccumulatorSnapshot; appendedEntryBytes: number }>> {
	const limits = captureLimits(input.limits);
	const accumulator = CompactMerkleAccumulator.fromSnapshot(input.previousSnapshot);
	if (hex(accumulator.root()) !== digest(input.expectedPreviousRoot, "previous archive root"))
		throw new TypeError("archive index predecessor root mismatch");
	if (input.previousEndOrdinal !== -1) integer(input.previousEndOrdinal, "previous archive end ordinal");
	if (accumulator.size === 0) {
		if (input.previousEndOrdinal !== -1 || input.previousLastEntry !== undefined)
			throw new TypeError("empty archive index has no previous ordinal/leaf");
	} else {
		const last = input.previousLastEntry;
		const entry =
			last === undefined || last.proof.treeSize !== accumulator.size || last.proof.leafIndex !== accumulator.size - 1
				? null
				: verifyAndDecodeArchiveIndexEntry(last.exactCanonicalEntryBytes, last.proof, input.expectedPreviousRoot);
		if (entry === null) throw new TypeError("archive predecessor frontier is missing or unproven");
		if (entry.objectId !== input.objectId || entry.endOrdinal !== input.previousEndOrdinal)
			throw new TypeError("archive predecessor frontier is foreign or has an altered ordinal");
	}
	if (input.segments.length > limits.maxSegments) throw new RangeError("archive index append exceeds segment bound");
	let previous = input.previousEndOrdinal;
	let appendedEntryBytes = 0;
	const leaves: Uint8Array[] = [];
	for (let segIdx = 0; segIdx < input.segments.length; segIdx++) {
		const segment = input.segments[segIdx];
		const segmentDigest = digest(segment.segmentDigest, "segment digest");
		let descriptor: Readonly<Record<string, unknown>>;
		if (preverifiedDescriptors !== undefined) {
			descriptor = preverifiedDescriptors[segIdx];
		} else {
			descriptor = readArchiveSegmentWithDescriptor({
				exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: segmentDigest,
				chunks: new Map(segment.chunks.map((chunk) => [chunk.digest, chunk.bytes])),
				limits,
			}).descriptor;
		}
		if (
			descriptor.objectId !== input.objectId ||
			integer(descriptor.startOrdinal, "archive start ordinal") !== add(previous, 1) ||
			integer(descriptor.endOrdinal, "archive end ordinal") !==
				add(
					integer(descriptor.startOrdinal, "archive start ordinal"),
					integer(descriptor.recordCount, "archive record count", 1) - 1
				)
		)
			throw new TypeError("archive index append is foreign, altered, overlapping or noncontiguous");
		const leaf = indexEntry(descriptor, segmentDigest);
		if (compareBytes(leaf, segment.exactCanonicalIndexEntryBytes) !== 0)
			throw new TypeError("archive index leaf differs from descriptor");
		previous = integer(descriptor.endOrdinal, "archive end ordinal");
		appendedEntryBytes = add(appendedEntryBytes, leaf.byteLength);
		leaves.push(leaf);
	}
	await accumulator.appendMany(leaves);
	return Object.freeze({ root: hex(accumulator.root()), snapshot: accumulator.snapshot(), appendedEntryBytes });
}

/** Appends descriptor leaves with O(log history) live accumulator state, not a retained full index. */
export async function appendArchiveIndex(
	input: Readonly<{
		objectId: string;
		expectedPreviousRoot: string;
		previousSnapshot: AccumulatorSnapshot;
		previousEndOrdinal: number;
		/** Last committed leaf, independently proven against the predecessor root. */
		previousLastEntry?: Readonly<{ exactCanonicalEntryBytes: Uint8Array; proof: InclusionProof }>;
		segments: readonly ArchiveSegment[];
		limits: ArchiveLimits;
	}>
): Promise<Readonly<{ root: string; snapshot: AccumulatorSnapshot; appendedEntryBytes: number }>> {
	return appendArchiveIndexInternal(input, undefined);
}

/**
 * Computes one contiguous whole-close append from exact original segment bytes and a
 * predecessor frontier independently checked against the current certified archive root.
 * Source authenticity stays with the original replay/close owner; this helper never mints it.
 */
export async function deriveClosedEpochArchiveAppend(
	input: Readonly<{
		archive: ClosedEpochArchive;
		expectedPreviousRoot: string;
		previousSnapshot: AccumulatorSnapshot;
		previousEndOrdinal: number;
		previousLastEntry?: Readonly<{ exactCanonicalEntryBytes: Uint8Array; proof: InclusionProof }>;
		limits: ArchiveLimits;
	}>
): Promise<ClosedEpochArchiveAppend> {
	const limits = captureLimits(input.limits),
		source = input.archive;
	const expectedPreviousRoot = digest(input.expectedPreviousRoot, "archive append previous root");
	const previousSnapshot = CompactMerkleAccumulator.fromSnapshot(input.previousSnapshot).snapshot();
	const previousEndOrdinal = input.previousEndOrdinal;
	const objectId = source.objectId;
	if (typeof objectId !== "string" || objectId.length < 1 || objectId.length > 1024)
		throw new TypeError("archive append object identity is invalid");
	const epoch = integer(source.epoch, "archive append epoch");
	const sourceAnchorDigest = digest(source.sourceAnchorDigest, "archive append source anchor");
	const sourceCloseSetRoot = digest(source.closeSetRoot, "archive append close set");
	const sourceHistoryRoot = digest(source.historyRoot, "archive append history root");
	const historySize = integer(source.historySize, "archive append history size", 1);
	if (!Array.isArray(source.segments) || source.segments.length < 1 || source.segments.length > limits.maxSegments)
		throw new TypeError("archive append segments are missing or unbounded");
	const segments: ArchiveSegment[] = [];
	const verifiedDescriptors: Readonly<Record<string, unknown>>[] = [];
	const artifacts: Array<ClosedEpochArchiveAppend["artifacts"][number]> = [];
	const indexEntries: Array<ClosedEpochArchiveAppend["indexEntries"][number]> = [];
	const sourceIdentities = new Set<string>();
	let nextOrdinal = add(previousEndOrdinal, 1);
	const previousHistorySize = nextOrdinal;
	for (const sourceSegment of source.segments) {
		const segmentDigest = digest(sourceSegment.segmentDigest, "archive append segment digest");
		const descriptorBytes = copyExactByteCarrier(
			sourceSegment.exactCanonicalDescriptorBytes,
			"archive append descriptor",
			{ maxBytes: limits.maxSegmentBytes }
		);
		const entryBytes = copyExactByteCarrier(sourceSegment.exactCanonicalIndexEntryBytes, "archive append entry", {
			maxBytes: INDEX_LIMITS.maxBytes,
		});
		const sourceChunks = sourceSegment.chunks;
		if (!Array.isArray(sourceChunks) || sourceChunks.length < 1 || sourceChunks.length > limits.maxChunks)
			throw new TypeError("archive append chunks are missing or unbounded");
		const chunks = sourceChunks.map((chunk: ArchiveChunk) =>
			Object.freeze({
				index: chunk.index,
				digest: chunk.digest,
				bytes: copyExactByteCarrier(chunk.bytes, "archive append chunk", { maxBytes: limits.chunkBytes }),
			})
		);
		const read = readArchiveSegmentWithDescriptor(
			{
				exactCanonicalDescriptorBytes: descriptorBytes,
				expectedSegmentDigest: segmentDigest,
				chunks: new Map(chunks.map((chunk: ArchiveChunk) => [chunk.digest, chunk.bytes])),
				limits,
			},
			{ expectedAnchor: sourceAnchorDigest }
		);
		const { descriptor, records: rows, allAnchorsMatch } = read;
		if (
			descriptor.objectId !== objectId ||
			descriptor.epoch !== epoch ||
			rows.length < 1 ||
			rows[0].ordinal !== nextOrdinal ||
			!Array.isArray(descriptor.chunks) ||
			descriptor.chunks.length !== chunks.length ||
			chunks.some((chunk: ArchiveChunk, index: number) => chunk.index !== index)
		)
			throw new TypeError("archive append source is foreign, incomplete or noncontiguous");
		if (!allAnchorsMatch) throw new TypeError("archive append has foreign or duplicate original source bytes");
		for (const row of rows) {
			if (sourceIdentities.has(row.vertexDigest))
				throw new TypeError("archive append has foreign or duplicate original source bytes");
			sourceIdentities.add(row.vertexDigest);
		}
		const segment = Object.freeze({
			segmentDigest,
			exactCanonicalDescriptorBytes: descriptorBytes,
			exactCanonicalIndexEntryBytes: entryBytes,
			chunks: Object.freeze(chunks),
			startOrdinal: rows[0].ordinal,
			endOrdinal: rows[rows.length - 1].ordinal,
			recordCount: rows.length,
		});
		segments.push(segment);
		verifiedDescriptors.push(descriptor);
		const segmentRef = Object.freeze({
			kind: "segment" as const,
			digest: segmentDigest,
			byteLength: descriptorBytes.byteLength,
		});
		const entryRef = Object.freeze({
			kind: "index-entry" as const,
			digest: hashDomainHex("ts-drp-storage/blob/v1", entryBytes),
			byteLength: entryBytes.byteLength,
		});
		artifacts.push(
			Object.freeze({ ref: segmentRef, bytes: descriptorBytes }),
			Object.freeze({ ref: entryRef, bytes: entryBytes })
		);
		indexEntries.push(entryRef);
		for (const chunk of chunks)
			artifacts.push(
				Object.freeze({
					ref: Object.freeze({
						kind: "chunk" as const,
						digest: chunk.digest,
						byteLength: chunk.bytes.byteLength,
						startOrdinal: segment.startOrdinal,
						chunkIndex: chunk.index,
					}),
					bytes: chunk.bytes,
				})
			);
		nextOrdinal = add(segment.endOrdinal, 1);
	}
	if (nextOrdinal !== historySize) throw new TypeError("archive append does not cover the whole source history range");
	const appended = await appendArchiveIndexInternal(
		{
			objectId,
			expectedPreviousRoot,
			previousSnapshot,
			previousEndOrdinal,
			...(input.previousLastEntry === undefined ? {} : { previousLastEntry: input.previousLastEntry }),
			segments,
			limits,
		},
		verifiedDescriptors
	);
	return Object.freeze({
		binding: Object.freeze({
			kind: "closed-epoch-archive-append" as const,
			version: 1 as const,
			objectId,
			sourceEpoch: epoch,
			sourceAnchorDigest,
			sourceCloseSetRoot,
			sourceHistoryRoot,
			previousHistorySize,
			historySize,
			previousArchiveIndexRoot: expectedPreviousRoot,
			targetArchiveIndexRoot: appended.root,
			previousIndexSize: previousSnapshot.size,
			indexSize: appended.snapshot.size,
			segments: Object.freeze(
				segments.map((segment) =>
					Object.freeze({
						exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes,
						exactCanonicalIndexEntryBytes: segment.exactCanonicalIndexEntryBytes,
					})
				)
			),
		}),
		snapshot: appended.snapshot,
		artifacts: Object.freeze(artifacts),
		indexEntries: Object.freeze(indexEntries),
	});
}

/** Verifies an index leaf against a root and returns its decoded canonical fields in a single pass. */
export function verifyAndDecodeArchiveIndexEntry(
	exactCanonicalEntryBytes: Uint8Array,
	proof: InclusionProof,
	expectedRoot: string
): VerifiedArchiveIndexEntry | null {
	try {
		const bytes = copyExactByteCarrier(exactCanonicalEntryBytes, "archive index entry", {
			maxBytes: INDEX_LIMITS.maxBytes,
		});
		const entry = record(
			canonicalRecord(bytes, INDEX_LIMITS.maxBytes),
			["objectId", "startOrdinal", "endOrdinal", "recordCount", "segmentDigest", "payloadDigest"],
			"archive index entry"
		);
		const startOrdinal = integer(entry.startOrdinal, "start ordinal");
		const recordCount = integer(entry.recordCount, "record count", 1);
		const endOrdinal = integer(entry.endOrdinal, "end ordinal");
		if (
			typeof entry.objectId !== "string" ||
			entry.objectId.length < 1 ||
			entry.objectId.length > 1024 ||
			endOrdinal !== add(startOrdinal, recordCount - 1)
		)
			return null;
		const segmentDigest = digest(entry.segmentDigest, "segment digest");
		const payloadDigest = digest(entry.payloadDigest, "payload digest");
		if (!verifyInclusion(bytes, proof, digestBytes(expectedRoot))) return null;
		return Object.freeze({
			objectId: entry.objectId,
			startOrdinal,
			endOrdinal,
			recordCount,
			segmentDigest,
			payloadDigest,
		});
	} catch {
		return null;
	}
}

/** Verifies an index leaf against a root supplied by the authenticated Cut/snapshot owner. */
export function verifyArchiveIndexEntry(
	exactCanonicalEntryBytes: Uint8Array,
	proof: InclusionProof,
	expectedRoot: string
): boolean {
	return verifyAndDecodeArchiveIndexEntry(exactCanonicalEntryBytes, proof, expectedRoot) !== null;
}

function decodeAndValidateDescriptor(
	exactCanonicalDescriptorBytes: Uint8Array,
	expectedSegmentDigest: string,
	limits: ArchiveLimits
): Readonly<{
	descriptor: Readonly<Record<string, unknown>>;
	schemaVersion: ArchiveSchemaVersion;
	objectId: string;
	epoch: number;
	start: number;
	end: number;
	count: number;
	total: number;
	payloadDigest: string;
	chunks: readonly unknown[];
}> {
	const bytes = copyExactByteCarrier(exactCanonicalDescriptorBytes, "archive descriptor", {
		maxBytes: limits.maxSegmentBytes,
	});
	if (hashDomainHex("ts-drp/archive-segment/v3", bytes) !== digest(expectedSegmentDigest, "expected segment digest"))
		throw new TypeError("archive descriptor digest mismatch");
	const descriptor = record(
		canonicalRecord(bytes, limits.maxSegmentBytes),
		[
			"kind",
			"protocolMajor",
			"encodingVersion",
			"schemaVersion",
			"objectId",
			"epoch",
			"startOrdinal",
			"endOrdinal",
			"recordCount",
			"payloadDigest",
			"totalBytes",
			"chunks",
		],
		"archive descriptor"
	);
	const schemaVersion = descriptor.schemaVersion;
	if (
		descriptor.kind !== "drp-archive-segment" ||
		descriptor.protocolMajor !== 3 ||
		descriptor.encodingVersion !== "drp-canonical-profile-1" ||
		(schemaVersion !== ARCHIVE_SCHEMA_VERSION_V1 && schemaVersion !== ARCHIVE_SCHEMA_VERSION_V2) ||
		typeof descriptor.objectId !== "string" ||
		descriptor.objectId.length < 1 ||
		descriptor.objectId.length > 1024
	)
		throw new TypeError("archive descriptor identity mismatch");
	const epoch = integer(descriptor.epoch, "epoch");
	const start = integer(descriptor.startOrdinal, "start ordinal");
	const count = integer(descriptor.recordCount, "record count", 1);
	const total = integer(descriptor.totalBytes, "payload bytes", 1);
	const end = integer(descriptor.endOrdinal, "end ordinal");
	const expectedPayloadDigest = digest(descriptor.payloadDigest, "payload digest");
	if (
		count > limits.maxRecordsPerSegment ||
		total > limits.maxSegmentBytes ||
		end !== add(start, count - 1) ||
		!Array.isArray(descriptor.chunks) ||
		descriptor.chunks.length < 1 ||
		descriptor.chunks.length > limits.maxChunks
	)
		throw new TypeError("archive descriptor exceeds bounds");
	if (schemaVersion === ARCHIVE_SCHEMA_VERSION_V2 && (descriptor.chunks.length < 2 || total <= count * 64)) {
		throw new TypeError("archive v2 descriptor must carry split content and signature chunks");
	}
	return {
		descriptor,
		schemaVersion,
		objectId: descriptor.objectId,
		epoch,
		start,
		end,
		count,
		total,
		payloadDigest: expectedPayloadDigest,
		chunks: descriptor.chunks,
	};
}

interface ParsedChunkMeta {
	readonly index: number;
	readonly digest: string;
	readonly byteLength: number;
}

function parseV2ChunkSplit(
	parsed: Readonly<{
		count: number;
		total: number;
		chunks: readonly unknown[];
	}>,
	limits: ArchiveLimits
): Readonly<{
	allChunks: readonly ParsedChunkMeta[];
	contentChunkCount: number;
	contentTotalBytes: number;
	signatureTotalBytes: number;
	contentChunkDigests: readonly string[];
	signatureChunkDigests: readonly string[];
}> {
	const signatureTotalBytes = parsed.count * 64;
	const contentTotalBytes = parsed.total - signatureTotalBytes;
	if (!Number.isSafeInteger(signatureTotalBytes) || contentTotalBytes < 1) {
		throw new TypeError("archive v2 chunk byte split is invalid");
	}
	const allChunks: ParsedChunkMeta[] = [];
	const contentChunkDigests: string[] = [];
	const signatureChunkDigests: string[] = [];
	let contentChunkCount = -1;
	let sum = 0;
	for (const [index, value] of parsed.chunks.entries()) {
		const chunk = record(value, ["index", "digest", "byteLength"], "archive chunk");
		const byteLength = integer(chunk.byteLength, "chunk byte length", 1);
		const chunkId = digest(chunk.digest, "chunk digest");
		if (chunk.index !== index || byteLength > limits.chunkBytes || byteLength > parsed.total - sum) {
			throw new TypeError("archive chunk missing or out of bounds");
		}
		allChunks.push({ index, digest: chunkId, byteLength });
		sum += byteLength;
		if (contentChunkCount === -1) {
			contentChunkDigests.push(chunkId);
			if (sum === contentTotalBytes) {
				contentChunkCount = index + 1;
			} else if (sum > contentTotalBytes) {
				throw new TypeError("archive v2 chunk straddles content/signature boundary");
			}
		} else {
			signatureChunkDigests.push(chunkId);
		}
	}
	if (
		sum !== parsed.total ||
		contentChunkCount < 1 ||
		contentChunkCount >= allChunks.length ||
		signatureChunkDigests.length < 1
	) {
		throw new TypeError("archive v2 chunk layout does not cleanly separate content and signature chunks");
	}
	return {
		allChunks,
		contentChunkCount,
		contentTotalBytes,
		signatureTotalBytes,
		contentChunkDigests: Object.freeze(contentChunkDigests),
		signatureChunkDigests: Object.freeze(signatureChunkDigests),
	};
}

/**
 * Inspects a digest-verified archive segment descriptor and returns its split chunk plan
 * (`contentChunkDigests` vs `signatureChunkDigests`) so scrollback fetchers can request only
 * chunk 0 (`contentChunk`) on `schemaVersion: 2` segments.
 */
export function inspectArchiveSegmentChunkPlan(
	input: Readonly<{
		exactCanonicalDescriptorBytes: Uint8Array;
		expectedSegmentDigest: string;
		limits: ArchiveLimits;
	}>
): ArchiveSegmentChunkPlan {
	const limits = captureLimits(input.limits);
	const parsed = decodeAndValidateDescriptor(input.exactCanonicalDescriptorBytes, input.expectedSegmentDigest, limits);
	if (parsed.schemaVersion === ARCHIVE_SCHEMA_VERSION_V2) {
		const split = parseV2ChunkSplit(parsed, limits);
		return Object.freeze({
			schemaVersion: ARCHIVE_SCHEMA_VERSION_V2,
			contentChunkDigests: split.contentChunkDigests,
			signatureChunkDigests: split.signatureChunkDigests,
			contentTotalBytes: split.contentTotalBytes,
			signatureTotalBytes: split.signatureTotalBytes,
		});
	}
	const allDigests: string[] = [];
	let sum = 0;
	for (const [index, value] of parsed.chunks.entries()) {
		const chunk = record(value, ["index", "digest", "byteLength"], "archive chunk");
		const byteLength = integer(chunk.byteLength, "chunk byte length", 1);
		const chunkId = digest(chunk.digest, "chunk digest");
		if (chunk.index !== index || byteLength > limits.chunkBytes || byteLength > parsed.total - sum) {
			throw new TypeError("archive chunk missing or out of bounds");
		}
		allDigests.push(chunkId);
		sum += byteLength;
	}
	if (sum !== parsed.total) throw new TypeError("archive payload mismatch");
	return Object.freeze({
		schemaVersion: ARCHIVE_SCHEMA_VERSION_V1,
		contentChunkDigests: Object.freeze(allDigests),
		signatureChunkDigests: Object.freeze([]),
		contentTotalBytes: parsed.total,
		signatureTotalBytes: 0,
	});
}

/**
 * Verifies exact descriptor digest, canonical descriptor bounds, every chunk digest, and streaming payloadDigest
 * without allocating a concatenated payload buffer or decoding inner vertices.
 */
export function verifyArchiveSegmentDigestIntegrity(
	input: Readonly<{
		exactCanonicalDescriptorBytes: Uint8Array;
		expectedSegmentDigest: string;
		expectedEntry?: VerifiedArchiveIndexEntry | undefined;
		chunks: ReadonlyMap<string, Uint8Array>;
		limits: ArchiveLimits;
	}>
): Readonly<Record<string, unknown>> {
	const limits = captureLimits(input.limits);
	const parsed = decodeAndValidateDescriptor(input.exactCanonicalDescriptorBytes, input.expectedSegmentDigest, limits);
	if (input.expectedEntry !== undefined) {
		const entry = input.expectedEntry;
		if (
			parsed.objectId !== entry.objectId ||
			parsed.start !== entry.startOrdinal ||
			parsed.end !== entry.endOrdinal ||
			parsed.count !== entry.recordCount ||
			parsed.payloadDigest !== entry.payloadDigest
		) {
			throw new TypeError("archive descriptor disagrees with verified index entry");
		}
	}
	if (parsed.schemaVersion === ARCHIVE_SCHEMA_VERSION_V2) {
		parseV2ChunkSplit(parsed, limits);
	}
	const encodedObjectId = encodeCanonical(parsed.objectId);
	const encodedStartOrdinal = encodeCanonical(parsed.start);
	const payloadStream = createSinglePartDomainStreamHex("ts-drp/archive-payload/v3", parsed.total);
	let offset = 0;
	for (const [index, value] of parsed.chunks.entries()) {
		const chunk = record(value, ["index", "digest", "byteLength"], "archive chunk");
		const length = integer(chunk.byteLength, "chunk byte length", 1);
		const chunkId = digest(chunk.digest, "chunk digest");
		const carrier = input.chunks.get(chunkId);
		if (chunk.index !== index || length > limits.chunkBytes || length > parsed.total - offset || carrier === undefined)
			throw new TypeError("archive chunk missing or out of bounds");
		const chunkBytes = isExactByteCarrierFast(carrier, limits.chunkBytes)
			? carrier
			: copyExactByteCarrier(carrier, "archive chunk bytes", { maxBytes: limits.chunkBytes });
		if (
			chunkBytes.byteLength !== length ||
			chunkDigestEncoded(encodedObjectId, encodedStartOrdinal, index, chunkBytes) !== chunkId
		)
			throw new TypeError("archive chunk digest/length mismatch");
		payloadStream.update(chunkBytes);
		offset += length;
	}
	if (offset !== parsed.total || payloadStream.digestHex() !== parsed.payloadDigest)
		throw new TypeError("archive payload mismatch");
	return parsed.descriptor;
}

/** Single-pass segment decode returning both validated descriptor and verified records. */
export function readArchiveSegmentWithDescriptor(
	input: Readonly<{
		exactCanonicalDescriptorBytes: Uint8Array;
		expectedSegmentDigest: string;
		chunks: ReadonlyMap<string, Uint8Array>;
		limits: ArchiveLimits;
	}>,
	options?: Readonly<{ expectedAnchor?: string | undefined }>
): ReadArchiveSegmentResult {
	const limits = captureLimits(input.limits);
	const parsed = decodeAndValidateDescriptor(input.exactCanonicalDescriptorBytes, input.expectedSegmentDigest, limits);
	const { descriptor, schemaVersion, objectId, epoch, start, count, total, payloadDigest } = parsed;
	const encodedObjectId = encodeCanonical(objectId);
	const encodedStartOrdinal = encodeCanonical(start);
	if (schemaVersion === ARCHIVE_SCHEMA_VERSION_V2) {
		const split = parseV2ChunkSplit(parsed, limits);
		const contentChunk = new Uint8Array(split.contentTotalBytes);
		const signatureChunk = new Uint8Array(split.signatureTotalBytes);
		const payloadStream = createSinglePartDomainStreamHex("ts-drp/archive-payload/v3", total);
		let contentOffset = 0;
		let sigOffset = 0;
		for (let idx = 0; idx < split.allChunks.length; idx++) {
			const meta = split.allChunks[idx];
			const carrier = input.chunks.get(meta.digest);
			if (carrier === undefined) throw new TypeError("archive chunk missing or out of bounds");
			const chunkBytes = isExactByteCarrierFast(carrier, limits.chunkBytes)
				? carrier
				: copyExactByteCarrier(carrier, "archive chunk bytes", { maxBytes: limits.chunkBytes });
			if (chunkBytes.byteLength !== meta.byteLength) {
				throw new TypeError("archive chunk digest/length mismatch");
			}
			let targetSlice: Uint8Array;
			if (idx < split.contentChunkCount) {
				contentChunk.set(chunkBytes, contentOffset);
				targetSlice = contentChunk.subarray(contentOffset, contentOffset + meta.byteLength);
				contentOffset += meta.byteLength;
			} else {
				signatureChunk.set(chunkBytes, sigOffset);
				targetSlice = signatureChunk.subarray(sigOffset, sigOffset + meta.byteLength);
				sigOffset += meta.byteLength;
			}
			if (chunkDigestEncoded(encodedObjectId, encodedStartOrdinal, idx, targetSlice) !== meta.digest) {
				throw new TypeError("archive chunk digest/length mismatch");
			}
			payloadStream.update(targetSlice);
		}
		if (
			contentOffset !== split.contentTotalBytes ||
			sigOffset !== split.signatureTotalBytes ||
			payloadStream.digestHex() !== payloadDigest
		) {
			throw new TypeError("archive payload mismatch");
		}
		const decodedV2 = decodeColumnarArchiveSegmentChunks({
			contentChunk,
			signatureChunk,
			objectId,
			epoch,
			startOrdinal: start,
			recordCount: count,
			maxDecompressedBytes: limits.maxSegmentBytes,
			...(options?.expectedAnchor === undefined ? {} : { expectedAnchor: options.expectedAnchor }),
		});
		return { descriptor, records: decodedV2.records, allAnchorsMatch: decodedV2.allAnchorsMatch };
	}
	const payload = new Uint8Array(total);
	let offset = 0;
	for (const [index, value] of parsed.chunks.entries()) {
		const chunk = record(value, ["index", "digest", "byteLength"], "archive chunk");
		const length = integer(chunk.byteLength, "chunk byte length", 1);
		const chunkId = digest(chunk.digest, "chunk digest");
		const carrier = input.chunks.get(chunkId);
		if (chunk.index !== index || length > limits.chunkBytes || length > total - offset || carrier === undefined)
			throw new TypeError("archive chunk missing or out of bounds");
		const chunkBytes = isExactByteCarrierFast(carrier, limits.chunkBytes)
			? carrier
			: copyExactByteCarrier(carrier, "archive chunk bytes", { maxBytes: limits.chunkBytes });
		if (chunkBytes.byteLength !== length) throw new TypeError("archive chunk digest/length mismatch");
		payload.set(chunkBytes, offset);
		const copiedSlice = payload.subarray(offset, offset + length);
		if (chunkDigestEncoded(encodedObjectId, encodedStartOrdinal, index, copiedSlice) !== chunkId)
			throw new TypeError("archive chunk digest/length mismatch");
		offset += length;
	}
	if (offset !== total || hashDomainHex("ts-drp/archive-payload/v3", payload) !== payloadDigest)
		throw new TypeError("archive payload mismatch");
	const decoded = record(
		canonicalRecord(payload, limits.maxSegmentBytes),
		["kind", "protocolMajor", "schemaVersion", "objectId", "epoch", "startOrdinal", "records"],
		"archive payload"
	);
	if (
		decoded.kind !== "drp-archive-segment-payload" ||
		decoded.protocolMajor !== 3 ||
		decoded.schemaVersion !== 1 ||
		decoded.objectId !== objectId ||
		decoded.epoch !== epoch ||
		decoded.startOrdinal !== start ||
		!Array.isArray(decoded.records) ||
		decoded.records.length !== count
	)
		throw new TypeError("archive payload metadata mismatch");
	const expectedAnchor = options?.expectedAnchor;
	let allAnchorsMatch = true;
	const records: ArchiveRecord[] = new Array<ArchiveRecord>(decoded.records.length);
	for (let index = 0; index < decoded.records.length; index++) {
		const value = decoded.records[index];
		const entry =
			isPlainObject(value) &&
			Reflect.ownKeys(value).length === 4 &&
			Object.hasOwn(value, "ordinal") &&
			Object.hasOwn(value, "vertexDigest") &&
			Object.hasOwn(value, "exactCanonicalPreimageBytes") &&
			Object.hasOwn(value, "detachedSignature")
				? value
				: record(
						value,
						["ordinal", "vertexDigest", "exactCanonicalPreimageBytes", "detachedSignature"],
						"archive record"
					);
		const rawPreimage = entry.exactCanonicalPreimageBytes;
		const original = isExactByteCarrierFast(rawPreimage, limits.maxSegmentBytes)
			? rawPreimage
			: copyExactByteCarrier(rawPreimage as Uint8Array, "archived preimage", {
					maxBytes: limits.maxSegmentBytes,
				});
		const rawSignature = entry.detachedSignature;
		const signature = isExactByteCarrierFast(rawSignature, 64)
			? rawSignature
			: copyExactByteCarrier(rawSignature as Uint8Array, "archived signature", {
					maxBytes: 64,
				});
		const vertexDigest = digest(entry.vertexDigest, "archived vertex digest");
		const { value: vertex, exact: vertexExact } = canonicalRecordWithExactness(original, limits.maxSegmentBytes);
		const expectedOrdinal = add(start, index);
		if (
			entry.ordinal !== expectedOrdinal ||
			signature.byteLength !== 64 ||
			hashDomainHex("ts-drp/vertex/v3", original) !== vertexDigest ||
			(!(vertexExact && isExactRegisteredVertexPreimageFast(vertex)) &&
				compareBytes(vertexCanonicalBytes(vertex), original) !== 0) ||
			vertex.kind !== "drp-vertex" ||
			vertex.objectId !== objectId ||
			vertex.epoch !== epoch
		)
			throw new TypeError("archived original source identity mismatch");
		if (expectedAnchor !== undefined && vertex.anchor !== expectedAnchor) {
			allAnchorsMatch = false;
		}
		records[index] = Object.freeze({
			ordinal: expectedOrdinal,
			vertexDigest,
			exactCanonicalPreimageBytes: original,
			detachedSignature: signature,
		});
	}
	return { descriptor, records: Object.freeze(records), allAnchorsMatch };
}

/**
 * Scrollback fast path: verifies the segment descriptor against `expectedSegmentDigest` and
 * authenticates ONLY `contentChunk` (chunk 0..K-1) for `schemaVersion: 2` segments without
 * requiring `signatureChunk` to be transferred. On `schemaVersion: 1` segments, falls back to
 * reading the legacy segment payload.
 */
export function readArchiveSegmentContentOnly(
	input: Readonly<{
		exactCanonicalDescriptorBytes: Uint8Array;
		expectedSegmentDigest: string;
		chunks: ReadonlyMap<string, Uint8Array>;
		limits: ArchiveLimits;
	}>,
	options?: Readonly<{ expectedAnchor?: string | undefined }>
): ReadArchiveSegmentContentResult {
	const limits = captureLimits(input.limits);
	const parsed = decodeAndValidateDescriptor(input.exactCanonicalDescriptorBytes, input.expectedSegmentDigest, limits);
	if (parsed.schemaVersion === ARCHIVE_SCHEMA_VERSION_V1) {
		const full = readArchiveSegmentWithDescriptor(input, options);
		const plan = inspectArchiveSegmentChunkPlan({
			exactCanonicalDescriptorBytes: input.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: input.expectedSegmentDigest,
			limits,
		});
		return Object.freeze({
			descriptor: full.descriptor,
			schemaVersion: ARCHIVE_SCHEMA_VERSION_V1,
			records: Object.freeze(
				full.records.map((rec) =>
					Object.freeze({
						ordinal: rec.ordinal,
						vertexDigest: rec.vertexDigest,
						exactCanonicalPreimageBytes: rec.exactCanonicalPreimageBytes,
					})
				)
			),
			contentChunkDigests: plan.contentChunkDigests,
			signatureChunkDigests: plan.signatureChunkDigests,
			allAnchorsMatch: full.allAnchorsMatch,
		});
	}
	const split = parseV2ChunkSplit(parsed, limits);
	const encodedObjectId = encodeCanonical(parsed.objectId);
	const encodedStartOrdinal = encodeCanonical(parsed.start);
	const contentChunk = new Uint8Array(split.contentTotalBytes);
	let contentOffset = 0;
	for (let idx = 0; idx < split.contentChunkCount; idx++) {
		const meta = split.allChunks[idx];
		const carrier = input.chunks.get(meta.digest);
		if (carrier === undefined) throw new TypeError("archive content chunk missing or out of bounds");
		const chunkBytes = isExactByteCarrierFast(carrier, limits.chunkBytes)
			? carrier
			: copyExactByteCarrier(carrier, "archive content chunk bytes", { maxBytes: limits.chunkBytes });
		if (chunkBytes.byteLength !== meta.byteLength) {
			throw new TypeError("archive content chunk digest/length mismatch");
		}
		contentChunk.set(chunkBytes, contentOffset);
		const copiedSlice = contentChunk.subarray(contentOffset, contentOffset + meta.byteLength);
		if (chunkDigestEncoded(encodedObjectId, encodedStartOrdinal, idx, copiedSlice) !== meta.digest) {
			throw new TypeError("archive content chunk digest/length mismatch");
		}
		contentOffset += meta.byteLength;
	}
	if (contentOffset !== split.contentTotalBytes) {
		throw new TypeError("archive content chunk length mismatch");
	}
	const decoded = decodeColumnarArchiveContentChunk({
		contentChunk,
		objectId: parsed.objectId,
		epoch: parsed.epoch,
		startOrdinal: parsed.start,
		recordCount: parsed.count,
		maxDecompressedBytes: limits.maxSegmentBytes,
		...(options?.expectedAnchor === undefined ? {} : { expectedAnchor: options.expectedAnchor }),
	});
	return Object.freeze({
		descriptor: parsed.descriptor,
		schemaVersion: ARCHIVE_SCHEMA_VERSION_V2,
		records: decoded.records,
		contentChunkDigests: split.contentChunkDigests,
		signatureChunkDigests: split.signatureChunkDigests,
		allAnchorsMatch: decoded.allAnchorsMatch,
	});
}

/** Content integrity only. Source signature/ACL/certified-root authentication is still required independently. */
export function readArchiveSegment(
	input: Readonly<{
		exactCanonicalDescriptorBytes: Uint8Array;
		expectedSegmentDigest: string;
		chunks: ReadonlyMap<string, Uint8Array>;
		limits: ArchiveLimits;
	}>
): readonly ArchiveRecord[] {
	return readArchiveSegmentWithDescriptor(input).records;
}

/** Result of coarse batch Ed25519 signature audit over archived segment records. */
export interface ArchiveSegmentSignatureAuditResult extends Ed25519BatchVerifyResult {
	readonly failedOrdinals: readonly number[];
}

/**
 * Audits all detached Ed25519 signatures of decoded archive segment records in a coarse single-call
 * WASM Pippenger/Bos-Coster batch (`zip215: false` strictly pre-checked) with mandatory per-signature
 * fallback identifying exact failing indices & ordinals on any poisoned signature.
 */
export async function verifyArchiveSegmentSignaturesBatch(
	input: Readonly<{
		records: readonly ArchiveRecord[];
		resolvePublicKey(record: ArchiveRecord, index: number): Uint8Array | null;
		options?: Ed25519BatchVerifyOptions | undefined;
	}>
): Promise<ArchiveSegmentSignatureAuditResult> {
	const { records, resolvePublicKey, options } = input;
	const count = records.length;
	if (count === 0) {
		return Object.freeze({
			allValid: true,
			verifiedCount: 0,
			failedIndices: Object.freeze([]),
			failedOrdinals: Object.freeze([]),
			backend: "wasm-batch",
		});
	}

	const invalidKeyIndices: number[] = [];
	const validKeyOrigIndices: number[] = [];
	const items: Array<Readonly<{ signature: Uint8Array; message: Uint8Array; publicKey: Uint8Array }>> = [];

	for (let i = 0; i < count; i++) {
		const rec = records[i];
		const publicKey = resolvePublicKey(rec, i);
		if (publicKey === null || !(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32) {
			invalidKeyIndices.push(i);
			continue;
		}
		validKeyOrigIndices.push(i);
		// Snapshot resolved key bytes so callers that reuse a 32-byte scratch buffer cannot alias earlier entries.
		items.push({
			signature: rec.detachedSignature,
			message: digestReceivedVertexPreimage(rec.exactCanonicalPreimageBytes),
			publicKey: new Uint8Array(publicKey),
		});
	}

	const failedIndices: number[] = [...invalidKeyIndices];
	let backend: "wasm-batch" | "per-signature-fallback" =
		invalidKeyIndices.length === 0 ? "wasm-batch" : "per-signature-fallback";

	if (items.length > 0) {
		const batchRes = await verifyArchiveSignatureBatchStrict(items, options);
		if (batchRes.backend === "per-signature-fallback") backend = "per-signature-fallback";
		for (let f = 0; f < batchRes.failedIndices.length; f++) {
			failedIndices.push(validKeyOrigIndices[batchRes.failedIndices[f]]);
		}
	}

	failedIndices.sort((a, b) => a - b);
	const failedOrdinals = failedIndices.map((idx) => records[idx].ordinal);
	return Object.freeze({
		allValid: failedIndices.length === 0,
		verifiedCount: count - failedIndices.length,
		failedIndices: Object.freeze(failedIndices),
		failedOrdinals: Object.freeze(failedOrdinals),
		backend,
	});
}
