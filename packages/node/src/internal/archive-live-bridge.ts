import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	type ArchiveLimits,
	type ArchivePageReadMode,
	type ColdJoinArchivePin,
	type InclusionProof,
	inspectArchiveSegmentChunkPlan,
	readArchiveSegment,
	readArchiveSegmentContentOnly,
	type UntrustedArchivePageFetchResult,
	type UntrustedArchivePageSource,
	verifyArchiveIndexEntry,
} from "@ts-drp/compaction";
import type { ArchiveStorage } from "@ts-drp/storage";

const DIGEST = /^[0-9a-f]{64}$/u;
const REQUEST_ID = /^[0-9a-f]{16,64}$/u;
const INDEX_LIMITS = Object.freeze({ maxBytes: 4096, maxDepth: 4, maxItems: 32 });
const DESCRIPTOR_LIMITS = Object.freeze({ maxBytes: 2 * 1024 * 1024, maxDepth: 8, maxItems: 1_000_000 });
const TEXT_ENCODER = new TextEncoder();

export const ARCHIVE_WIRE_REQUEST_PREFIX = TEXT_ENCODER.encode("ts-drp-room-archive-request-v1\u0000");
export const ARCHIVE_WIRE_RESPONSE_PREFIX = TEXT_ENCODER.encode("ts-drp-room-archive-response-v1\u0000");
export const MAX_ARCHIVE_WIRE_REQUEST_BYTES = 1024;
export const MAX_ARCHIVE_WIRE_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_ARCHIVE_WIRE_AUDIT_PATH = 64;
export const MAX_ARCHIVE_WIRE_CHUNKS = 256;
/** Requests that may wait for one local archive; more are answered "unavailable" at once. */
const MAX_WAITING_REQUESTS = 64;

const WIRE_REQUEST_LIMITS = Object.freeze({ maxBytes: MAX_ARCHIVE_WIRE_REQUEST_BYTES, maxDepth: 4, maxItems: 32 });
const WIRE_RESPONSE_LIMITS = Object.freeze({
	maxBytes: MAX_ARCHIVE_WIRE_RESPONSE_BYTES,
	maxDepth: 6,
	maxItems: 4096,
});

/** Bounded manifest describing one peer's or mirror's current archive index frontier. */
export interface ArchiveManifest {
	readonly objectId: string;
	readonly epoch: number;
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
	readonly lastArchivedOrdinal: number;
	readonly revision: number;
	/** The oldest leaf this source still keeps, when it deleted older ones on purpose; absent when it kept all. */
	readonly firstKeptLeafIndex?: number;
}

/** Content-addressed, root-pinned segment fetch request for one Merkle index leaf. */
export interface ArchiveSegmentFetchRequest {
	readonly objectId: string;
	readonly archiveRootDigest: string;
	readonly archiveIndexSize: number;
	readonly leafIndex: number;
	readonly expectedSegmentDigest?: string | undefined;
	readonly readMode?: ArchivePageReadMode | undefined;
	readonly signal?: AbortSignal | undefined;
}

/** Untrusted response returned by a peer or mirror for one segment fetch; callers must Merkle-verify. */
export type ArchiveSegmentFetchResult =
	| Readonly<{
			status: "ok";
			leafIndex: number;
			segmentDigest: string;
			exactCanonicalEntryBytes: Uint8Array;
			merkleProof: InclusionProof;
			exactCanonicalDescriptorBytes: Uint8Array;
			chunks: ReadonlyMap<string, Uint8Array>;
			transferredBytes: number;
	  }>
	| Readonly<{ status: "unavailable"; reason?: string | undefined }>
	| Readonly<{ status: "uncommitted"; reason?: string | undefined }>
	/** This source deleted the segment on purpose; another may still have it. */
	| Readonly<{ status: "no-longer-kept"; reason?: string | undefined }>;

/** Transport-neutral manifest and segment fetcher implemented by peers, mirrors, and local archive stores. */
export interface ArchiveSegmentTransport {
	getManifest(input: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>): Promise<ArchiveManifest | null>;
	getSegment(request: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult>;
}

/** Room-network handler serving bounded manifest/segment replies from local archive custody. */
export interface ArchiveSegmentWireHandler {
	getManifest(input: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>): Promise<ArchiveManifest | null>;
	getSegment(request: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult>;
}

export type ArchiveWireRequest =
	| Readonly<{
			kind: "manifest";
			requestId: string;
			objectId: string;
	  }>
	| Readonly<{
			kind: "segment";
			requestId: string;
			objectId: string;
			archiveRootDigest: string;
			archiveIndexSize: number;
			leafIndex: number;
			expectedSegmentDigest?: string | undefined;
			readMode?: ArchivePageReadMode | undefined;
	  }>;

export type ArchiveWireResponse =
	| Readonly<{
			kind: "manifest";
			requestId: string;
			manifest: ArchiveManifest | null;
	  }>
	| Readonly<{
			kind: "segment";
			requestId: string;
			result: ArchiveSegmentFetchResult;
	  }>;

export interface CompositeArchiveTransportTelemetry {
	readonly manifestRequests: number;
	readonly segmentRequests: number;
	readonly verifiedSegments: number;
	readonly rejectedTamperedSources: number;
	readonly failovers: number;
	readonly transferredBytes: number;
}

export interface CompositeArchiveSegmentTransport extends ArchiveSegmentTransport {
	telemetry(): CompositeArchiveTransportTelemetry;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	);
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && DIGEST.test(value);
}

function isObjectId(value: unknown): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= 1024;
}

function isRequestId(value: unknown): value is string {
	return typeof value === "string" && REQUEST_ID.test(value);
}

function isArchivePageReadMode(value: unknown): value is ArchivePageReadMode {
	return value === "full" || value === "content-only";
}

const DEFAULT_CONTENT_PLAN_LIMITS: ArchiveLimits = Object.freeze({
	maxSegmentBytes: 64 * 1024 * 1024,
	maxRecordsPerSegment: 1_000_000,
	chunkBytes: 64 * 1024 * 1024,
	maxChunks: 100_000,
	maxSegments: 1_000_000,
});

function decodeExactCanonicalRecord(
	bytes: Uint8Array,
	limits: Readonly<{ maxBytes: number; maxDepth: number; maxItems: number }>
): Record<string, unknown> {
	const decoded = decodeCanonical(bytes, limits);
	if (!isPlainRecord(decoded) || compareBytes(encodeCanonical(decoded, limits), bytes) !== 0) {
		throw new TypeError("archive wire record is not canonical");
	}
	return decoded;
}

function validateManifest(value: unknown): ArchiveManifest | null {
	if (!isPlainRecord(value)) return null;
	if (
		!isObjectId(value.objectId) ||
		!isNonNegativeSafeInt(value.epoch) ||
		!isDigest(value.archiveRootDigest) ||
		!isNonNegativeSafeInt(value.archiveIndexSize) ||
		typeof value.lastArchivedOrdinal !== "number" ||
		!Number.isSafeInteger(value.lastArchivedOrdinal) ||
		value.lastArchivedOrdinal < -1 ||
		!isNonNegativeSafeInt(value.revision)
	) {
		return null;
	}
	if ((value.archiveIndexSize === 0) !== (value.lastArchivedOrdinal === -1)) return null;
	const { firstKeptLeafIndex } = value;
	if (
		firstKeptLeafIndex !== undefined &&
		(!isNonNegativeSafeInt(firstKeptLeafIndex) ||
			firstKeptLeafIndex < 1 ||
			firstKeptLeafIndex >= value.archiveIndexSize)
	) {
		return null;
	}
	return Object.freeze({
		objectId: value.objectId,
		epoch: value.epoch,
		archiveRootDigest: value.archiveRootDigest,
		archiveIndexSize: value.archiveIndexSize,
		lastArchivedOrdinal: value.lastArchivedOrdinal,
		revision: value.revision,
		...(firstKeptLeafIndex === undefined ? {} : { firstKeptLeafIndex }),
	});
}

/**
 * The one answer of several sources that all lack a segment: "no longer kept" once any of them says so, since a
 * segment deleted on purpose does not come back there, and the last reason otherwise.
 * @param answers - Each source's refusal, in order.
 * @param fallback - The reason when no source gave one.
 * @returns The combined refusal.
 */
export function combineMissingSegment(
	answers: readonly Exclude<ArchiveSegmentFetchResult, { status: "ok" }>[],
	fallback: string
): ArchiveSegmentFetchResult {
	const dropped = answers.find((answer) => answer.status === "no-longer-kept");
	if (dropped !== undefined) return dropped;
	const reason = answers.reduce<string | undefined>((last, answer) => answer.reason ?? last, undefined);
	return Object.freeze({ status: "unavailable" as const, reason: reason ?? fallback });
}

function concatPrefix(prefix: Uint8Array, body: Uint8Array): Uint8Array {
	const out = new Uint8Array(prefix.byteLength + body.byteLength);
	out.set(prefix, 0);
	out.set(body, prefix.byteLength);
	return out;
}

/**
 * Converts a validated `ArchiveManifest` into a `ColdJoinArchivePin` for `verifyColdJoinPin`.
 * Callers must still verify that `manifest.archiveRootDigest` equals the room's certified epoch anchor root.
 * @param manifest - Archive manifest returned by local custody, a live peer, or a mirror.
 * @returns Immutable `ColdJoinArchivePin`.
 */
export function archiveManifestToColdJoinPin(manifest: ArchiveManifest): ColdJoinArchivePin {
	const checked = validateManifest(manifest);
	if (checked === null) throw new TypeError("archive manifest is invalid");
	return Object.freeze({
		objectId: checked.objectId,
		epoch: checked.epoch,
		archiveIndexRoot: checked.archiveRootDigest,
		archiveIndexSize: checked.archiveIndexSize,
		lastArchivedOrdinal: checked.lastArchivedOrdinal,
	});
}

/**
 * Encodes one bounded peer-to-peer archive wire request frame with its domain prefix.
 * @param request - Manifest or segment request payload.
 * @returns Prefixed canonical frame bytes.
 */
export function encodeArchiveWireRequest(request: ArchiveWireRequest): Uint8Array {
	if (!isRequestId(request.requestId) || !isObjectId(request.objectId)) {
		throw new TypeError("archive wire request identity is invalid");
	}
	if (request.kind === "segment" && request.readMode !== undefined && !isArchivePageReadMode(request.readMode)) {
		throw new TypeError("archive wire request readMode is invalid");
	}
	const payload =
		request.kind === "manifest"
			? {
					kind: "manifest",
					requestId: request.requestId,
					objectId: request.objectId,
				}
			: {
					kind: "segment",
					requestId: request.requestId,
					objectId: request.objectId,
					archiveRootDigest: request.archiveRootDigest,
					archiveIndexSize: request.archiveIndexSize,
					leafIndex: request.leafIndex,
					...(request.expectedSegmentDigest === undefined
						? {}
						: { expectedSegmentDigest: request.expectedSegmentDigest }),
					...(request.readMode === "content-only" ? { readMode: "content-only" } : {}),
				};
	return concatPrefix(ARCHIVE_WIRE_REQUEST_PREFIX, encodeCanonical(payload, WIRE_REQUEST_LIMITS));
}

/**
 * Decodes one bounded peer-to-peer archive wire request frame (without prefix).
 * @param body - Canonical request bytes following `ARCHIVE_WIRE_REQUEST_PREFIX`.
 * @returns Validated `ArchiveWireRequest` or `null` when malformed.
 */
export function decodeArchiveWireRequest(body: Uint8Array): ArchiveWireRequest | null {
	if (body.byteLength === 0 || body.byteLength > MAX_ARCHIVE_WIRE_REQUEST_BYTES) return null;
	try {
		const decoded = decodeExactCanonicalRecord(body, WIRE_REQUEST_LIMITS);
		if (!isRequestId(decoded.requestId) || !isObjectId(decoded.objectId)) return null;
		if (decoded.kind === "manifest") {
			return Object.freeze({
				kind: "manifest" as const,
				requestId: decoded.requestId,
				objectId: decoded.objectId,
			});
		}
		if (decoded.kind === "segment") {
			if (
				!isDigest(decoded.archiveRootDigest) ||
				!isNonNegativeSafeInt(decoded.archiveIndexSize) ||
				!isNonNegativeSafeInt(decoded.leafIndex)
			) {
				return null;
			}
			const expectedSegmentDigest = decoded.expectedSegmentDigest;
			if (expectedSegmentDigest !== undefined && !isDigest(expectedSegmentDigest)) return null;
			const readMode = decoded.readMode;
			if (readMode !== undefined && !isArchivePageReadMode(readMode)) return null;
			return Object.freeze({
				kind: "segment" as const,
				requestId: decoded.requestId,
				objectId: decoded.objectId,
				archiveRootDigest: decoded.archiveRootDigest,
				archiveIndexSize: decoded.archiveIndexSize,
				leafIndex: decoded.leafIndex,
				...(expectedSegmentDigest === undefined ? {} : { expectedSegmentDigest }),
				...(readMode === undefined ? {} : { readMode }),
			});
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Encodes one bounded peer-to-peer archive wire response frame with its domain prefix.
 * @param response - Manifest or segment response payload.
 * @returns Prefixed canonical frame bytes.
 */
export function encodeArchiveWireResponse(response: ArchiveWireResponse): Uint8Array {
	if (!isRequestId(response.requestId)) throw new TypeError("archive wire response requestId is invalid");
	if (response.kind === "manifest") {
		const manifest = response.manifest === null ? null : validateManifest(response.manifest);
		return concatPrefix(
			ARCHIVE_WIRE_RESPONSE_PREFIX,
			encodeCanonical({ kind: "manifest", requestId: response.requestId, manifest }, WIRE_RESPONSE_LIMITS)
		);
	}
	const result = response.result;
	if (result.status !== "ok") {
		return concatPrefix(
			ARCHIVE_WIRE_RESPONSE_PREFIX,
			encodeCanonical(
				{
					kind: "segment",
					requestId: response.requestId,
					status: result.status,
					...(result.reason === undefined ? {} : { reason: result.reason.slice(0, 256) }),
				},
				WIRE_RESPONSE_LIMITS
			)
		);
	}
	const chunks = [...result.chunks.entries()]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([digest, bytes]) => ({ digest, bytes }));
	return concatPrefix(
		ARCHIVE_WIRE_RESPONSE_PREFIX,
		encodeCanonical(
			{
				kind: "segment",
				requestId: response.requestId,
				status: "ok",
				leafIndex: result.leafIndex,
				segmentDigest: result.segmentDigest,
				exactCanonicalEntryBytes: result.exactCanonicalEntryBytes,
				proof: {
					leafIndex: result.merkleProof.leafIndex,
					treeSize: result.merkleProof.treeSize,
					auditPath: result.merkleProof.auditPath,
				},
				exactCanonicalDescriptorBytes: result.exactCanonicalDescriptorBytes,
				chunks,
			},
			WIRE_RESPONSE_LIMITS
		)
	);
}

/**
 * Decodes one bounded peer-to-peer archive wire response frame (without prefix).
 * @param body - Canonical response bytes following `ARCHIVE_WIRE_RESPONSE_PREFIX`.
 * @returns Validated `ArchiveWireResponse` or `null` when malformed.
 */
export function decodeArchiveWireResponse(body: Uint8Array): ArchiveWireResponse | null {
	if (body.byteLength === 0 || body.byteLength > MAX_ARCHIVE_WIRE_RESPONSE_BYTES) return null;
	try {
		const decoded = decodeExactCanonicalRecord(body, WIRE_RESPONSE_LIMITS);
		if (!isRequestId(decoded.requestId)) return null;
		if (decoded.kind === "manifest") {
			const manifest = decoded.manifest === null ? null : validateManifest(decoded.manifest);
			if (decoded.manifest !== null && manifest === null) return null;
			return Object.freeze({
				kind: "manifest" as const,
				requestId: decoded.requestId,
				manifest,
			});
		}
		if (decoded.kind !== "segment") return null;
		if (decoded.status === "unavailable" || decoded.status === "uncommitted" || decoded.status === "no-longer-kept") {
			const reason = typeof decoded.reason === "string" ? decoded.reason : undefined;
			return Object.freeze({
				kind: "segment" as const,
				requestId: decoded.requestId,
				result: Object.freeze({ status: decoded.status, ...(reason === undefined ? {} : { reason }) }),
			});
		}
		if (decoded.status !== "ok") return null;
		if (
			!isNonNegativeSafeInt(decoded.leafIndex) ||
			!isDigest(decoded.segmentDigest) ||
			!(decoded.exactCanonicalEntryBytes instanceof Uint8Array) ||
			!(decoded.exactCanonicalDescriptorBytes instanceof Uint8Array) ||
			!isPlainRecord(decoded.proof) ||
			!isNonNegativeSafeInt(decoded.proof.leafIndex) ||
			!isNonNegativeSafeInt(decoded.proof.treeSize) ||
			!Array.isArray(decoded.proof.auditPath) ||
			decoded.proof.auditPath.length > MAX_ARCHIVE_WIRE_AUDIT_PATH ||
			!Array.isArray(decoded.chunks) ||
			decoded.chunks.length === 0 ||
			decoded.chunks.length > MAX_ARCHIVE_WIRE_CHUNKS
		) {
			return null;
		}
		const auditPath: Uint8Array[] = [];
		for (const node of decoded.proof.auditPath) {
			if (!(node instanceof Uint8Array) || node.byteLength !== 32) return null;
			auditPath.push(new Uint8Array(node));
		}
		const chunks = new Map<string, Uint8Array>();
		let chunkBytes = 0;
		for (const rawChunk of decoded.chunks) {
			if (!isPlainRecord(rawChunk) || !isDigest(rawChunk.digest) || !(rawChunk.bytes instanceof Uint8Array)) {
				return null;
			}
			if (chunks.has(rawChunk.digest)) return null;
			const copy = new Uint8Array(rawChunk.bytes);
			chunks.set(rawChunk.digest, copy);
			chunkBytes += copy.byteLength;
		}
		const exactCanonicalEntryBytes = new Uint8Array(decoded.exactCanonicalEntryBytes);
		const exactCanonicalDescriptorBytes = new Uint8Array(decoded.exactCanonicalDescriptorBytes);
		const transferredBytes =
			exactCanonicalEntryBytes.byteLength +
			auditPath.length * 32 +
			exactCanonicalDescriptorBytes.byteLength +
			chunkBytes;
		return Object.freeze({
			kind: "segment" as const,
			requestId: decoded.requestId,
			result: Object.freeze({
				status: "ok" as const,
				leafIndex: decoded.leafIndex,
				segmentDigest: decoded.segmentDigest,
				exactCanonicalEntryBytes,
				merkleProof: Object.freeze({
					leafIndex: decoded.proof.leafIndex,
					treeSize: decoded.proof.treeSize,
					auditPath,
				}),
				exactCanonicalDescriptorBytes,
				chunks,
				transferredBytes,
			}),
		});
	} catch {
		return null;
	}
}

/**
 * Creates a bounded, content-addressed `ArchiveSegmentTransport` backed directly by any `ArchiveStorage`
 * (Node SQLite `@ts-drp/storage-node/archive` or Browser IndexedDB `@ts-drp/storage-browser/archive`).
 * @param options - Local archive store, object identity, and active epoch reader.
 * @returns Transport serving manifest and single-leaf segment reads with guaranteed read-handle release.
 */
export function createArchiveStorageSegmentProvider(
	options: Readonly<{
		store: ArchiveStorage;
		objectId: string;
		readEpoch(): number;
		limits?: ArchiveLimits | undefined;
	}>
): ArchiveSegmentTransport {
	if (!isObjectId(options.objectId)) throw new TypeError("archive storage provider objectId is invalid");
	// One request at a time: the archive serves one reader at a time anyway, and its short queue of calls must stay free
	// for the room's own messages and closes, however many members ask for old pages at once.
	let lastRequest: Promise<unknown> = Promise.resolve();
	let requests = 0;
	const inTurn = async <Result>(work: () => Promise<Result>): Promise<Result> => {
		if (requests >= MAX_WAITING_REQUESTS) throw new Error("the archive serves too many requests; ask again later");
		requests++;
		const result = lastRequest.then(work);
		lastRequest = result.catch(() => undefined);
		try {
			return await result;
		} finally {
			requests--;
		}
	};
	const readSegmentOnce = async (request: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult> => {
		request.signal?.throwIfAborted();
		if (request.objectId !== options.objectId) {
			return Object.freeze({ status: "unavailable", reason: "archive objectId mismatch" });
		}
		if (!isNonNegativeSafeInt(request.leafIndex) || !isNonNegativeSafeInt(request.archiveIndexSize)) {
			return Object.freeze({ status: "unavailable", reason: "archive leafIndex or tree size is invalid" });
		}
		if (request.leafIndex >= request.archiveIndexSize) {
			return Object.freeze({
				status: "uncommitted",
				reason: `leaf ${request.leafIndex} is beyond requested archiveIndexSize ${request.archiveIndexSize}`,
			});
		}
		const status = await options.store.inspect();
		if (
			status.position.size === 0 ||
			status.position.root !== request.archiveRootDigest ||
			status.position.size !== request.archiveIndexSize ||
			request.leafIndex >= status.position.size
		) {
			return Object.freeze({
				status: "unavailable",
				reason: "local archive store position does not match pinned archiveRootDigest",
			});
		}
		const reader = await options.store.acquireRead(status.position);
		try {
			if (request.leafIndex < reader.kept.firstLeafIndex) {
				return Object.freeze({
					status: "no-longer-kept",
					reason: `leaf ${request.leafIndex} was deleted; the archive keeps ${reader.kept.firstLeafIndex} and later`,
				});
			}
			const page = await reader.readIndexPage({
				afterLeafIndex: request.leafIndex === 0 ? null : request.leafIndex - 1,
				limit: 1,
			});
			const entry = page[0];
			if (entry === undefined || entry.leafIndex !== request.leafIndex) {
				return Object.freeze({ status: "unavailable", reason: `missing index leaf ${request.leafIndex}` });
			}
			const decodedEntry = decodeExactCanonicalRecord(entry.exactCanonicalEntryBytes, INDEX_LIMITS);
			const segmentDigest = decodedEntry.segmentDigest;
			if (!isDigest(segmentDigest)) {
				return Object.freeze({ status: "unavailable", reason: "index entry segmentDigest is invalid" });
			}
			if (request.expectedSegmentDigest !== undefined && request.expectedSegmentDigest !== segmentDigest) {
				return Object.freeze({ status: "unavailable", reason: "segmentDigest disagrees with requested digest" });
			}
			const descriptorRef = await reader.lookupArtifact(segmentDigest);
			const exactCanonicalDescriptorBytes = await reader.readArtifact(descriptorRef);
			const chunks = new Map<string, Uint8Array>();
			let chunkTotalBytes = 0;
			if (request.readMode === "content-only") {
				const plan = inspectArchiveSegmentChunkPlan({
					exactCanonicalDescriptorBytes,
					expectedSegmentDigest: segmentDigest,
					limits: options.limits ?? DEFAULT_CONTENT_PLAN_LIMITS,
				});
				for (const chunkDigest of plan.contentChunkDigests) {
					const chunkRef = await reader.lookupArtifact(chunkDigest);
					const chunkBytes = await reader.readArtifact(chunkRef);
					chunks.set(chunkDigest, chunkBytes);
					chunkTotalBytes += chunkBytes.byteLength;
				}
			} else {
				const descriptor = decodeExactCanonicalRecord(exactCanonicalDescriptorBytes, DESCRIPTOR_LIMITS);
				if (!Array.isArray(descriptor.chunks) || descriptor.chunks.length === 0) {
					return Object.freeze({ status: "unavailable", reason: "segment descriptor chunks are missing" });
				}
				for (const chunkDescriptor of descriptor.chunks) {
					if (!isPlainRecord(chunkDescriptor) || !isDigest(chunkDescriptor.digest)) {
						return Object.freeze({ status: "unavailable", reason: "segment chunk descriptor is malformed" });
					}
					const chunkRef = await reader.lookupArtifact(chunkDescriptor.digest);
					const chunkBytes = await reader.readArtifact(chunkRef);
					chunks.set(chunkDescriptor.digest, chunkBytes);
					chunkTotalBytes += chunkBytes.byteLength;
				}
			}
			await reader.check();
			const transferredBytes =
				entry.exactCanonicalEntryBytes.byteLength +
				entry.proof.auditPath.length * 32 +
				exactCanonicalDescriptorBytes.byteLength +
				chunkTotalBytes;
			return Object.freeze({
				status: "ok" as const,
				leafIndex: entry.leafIndex,
				segmentDigest,
				exactCanonicalEntryBytes: entry.exactCanonicalEntryBytes,
				merkleProof: Object.freeze({
					leafIndex: entry.proof.leafIndex,
					treeSize: entry.proof.treeSize,
					auditPath: entry.proof.auditPath.map((node) => new Uint8Array(node)),
				}),
				exactCanonicalDescriptorBytes,
				chunks,
				transferredBytes,
			});
		} finally {
			await reader.release();
		}
	};

	return Object.freeze<ArchiveSegmentTransport>({
		async getManifest(
			input: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>
		): Promise<ArchiveManifest | null> {
			input.signal?.throwIfAborted();
			if (input.objectId !== options.objectId) return null;
			try {
				const status = await inTurn(() => options.store.inspect());
				const epoch = options.readEpoch();
				return validateManifest({
					objectId: options.objectId,
					epoch: isNonNegativeSafeInt(epoch) ? epoch : 0,
					archiveRootDigest: status.position.root,
					archiveIndexSize: status.position.size,
					lastArchivedOrdinal: status.position.lastOrdinal,
					revision: status.position.revision,
					...(status.kept.firstLeafIndex === 0 ? {} : { firstKeptLeafIndex: status.kept.firstLeafIndex }),
				});
			} catch {
				return null;
			}
		},
		async getSegment(request: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult> {
			try {
				return await inTurn(() => readSegmentOnce(request));
			} catch (cause) {
				const code = cause instanceof Error ? Reflect.get(cause, "code") : undefined;
				if (code === "ARCHIVE_STALE_POSITION") {
					try {
						return await inTurn(() => readSegmentOnce(request));
					} catch {
						return Object.freeze({ status: "unavailable", reason: "archive position advanced during read" });
					}
				}
				return Object.freeze({
					status: "unavailable",
					reason: cause instanceof Error ? cause.message : "archive storage read failed",
				});
			}
		},
	});
}

/**
 * Adapts any `ArchiveSegmentTransport` into an `UntrustedArchivePageSource` for `@ts-drp/compaction`
 * `createVerifiedArchivePager` / `fetchVerifiedArchivePage`.
 * @param transport - Peer, mirror, or local archive transport.
 * @returns Untrusted page source whose bytes are Merkle-verified before admission.
 */
export function createVerifiedArchivePageSource(transport: ArchiveSegmentTransport): UntrustedArchivePageSource {
	return Object.freeze<UntrustedArchivePageSource>({
		async fetchLeafPage(
			input: Readonly<{
				objectId: string;
				archiveIndexRoot: string;
				archiveIndexSize: number;
				leafIndex: number;
				readMode?: ArchivePageReadMode | undefined;
			}>
		): Promise<UntrustedArchivePageFetchResult> {
			const response = await transport.getSegment({
				objectId: input.objectId,
				archiveRootDigest: input.archiveIndexRoot,
				archiveIndexSize: input.archiveIndexSize,
				leafIndex: input.leafIndex,
				...(input.readMode === undefined ? {} : { readMode: input.readMode }),
			});
			if (response.status === "unavailable") {
				return Object.freeze({
					status: "unavailable" as const,
					...(response.reason === undefined ? {} : { reason: response.reason }),
				});
			}
			if (response.status !== "ok") {
				return Object.freeze({
					status: response.status,
					...(response.reason === undefined ? {} : { reason: response.reason }),
				});
			}
			return Object.freeze({
				status: "ok" as const,
				page: Object.freeze({
					exactCanonicalEntryBytes: response.exactCanonicalEntryBytes,
					proof: response.merkleProof,
					exactCanonicalDescriptorBytes: response.exactCanonicalDescriptorBytes,
					chunks: response.chunks,
				}),
				transferredBytes: response.transferredBytes,
			});
		},
	});
}

/**
 * Creates a pluggable HTTP/mirror `ArchiveSegmentTransport`.
 * Every byte returned by the mirror remains untrusted and must pass Merkle inclusion + content verification.
 * @param options - Mirror base URL and optional custom fetch implementation or canonical endpoint handlers.
 * @returns Bounded mirror `ArchiveSegmentTransport`.
 */
export function createHttpArchiveMirrorTransport(
	options: Readonly<{
		baseUrl: string;
		fetch?: typeof globalThis.fetch | undefined;
		maxResponseBytes?: number | undefined;
	}>
): ArchiveSegmentTransport {
	const baseUrl = options.baseUrl.replace(/\/+$/u, "");
	const maxResponseBytes = options.maxResponseBytes ?? MAX_ARCHIVE_WIRE_RESPONSE_BYTES;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") {
		throw new TypeError("archive mirror fetch implementation is unavailable");
	}
	const readBoundedBytes = async (response: Response): Promise<Uint8Array | null> => {
		const buffer = new Uint8Array(await response.arrayBuffer());
		if (buffer.byteLength === 0 || buffer.byteLength > maxResponseBytes) return null;
		return buffer;
	};
	return Object.freeze<ArchiveSegmentTransport>({
		async getManifest(
			input: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>
		): Promise<ArchiveManifest | null> {
			if (!isObjectId(input.objectId)) return null;
			try {
				const url = `${baseUrl}/archive/v1/manifest?objectId=${encodeURIComponent(input.objectId)}`;
				const response = await fetchImpl(url, {
					method: "GET",
					...(input.signal === undefined ? {} : { signal: input.signal }),
				});
				if (!response.ok) return null;
				const raw = await readBoundedBytes(response);
				if (raw === null) return null;
				const decoded = decodeArchiveWireResponse(raw);
				if (decoded?.kind !== "manifest") return null;
				if (decoded.manifest !== null && decoded.manifest.objectId !== input.objectId) return null;
				return decoded.manifest;
			} catch {
				return null;
			}
		},
		async getSegment(request: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult> {
			if (
				!isObjectId(request.objectId) ||
				!isDigest(request.archiveRootDigest) ||
				!isNonNegativeSafeInt(request.archiveIndexSize) ||
				!isNonNegativeSafeInt(request.leafIndex)
			) {
				return Object.freeze({ status: "unavailable", reason: "invalid archive mirror segment request" });
			}
			if (request.leafIndex >= request.archiveIndexSize) {
				return Object.freeze({ status: "uncommitted", reason: "leaf beyond certified archiveIndexSize" });
			}
			try {
				const params = new URLSearchParams({
					objectId: request.objectId,
					root: request.archiveRootDigest,
					size: String(request.archiveIndexSize),
					leaf: String(request.leafIndex),
					...(request.expectedSegmentDigest === undefined ? {} : { segmentDigest: request.expectedSegmentDigest }),
					...(request.readMode === "content-only" ? { readMode: "content-only" } : {}),
				});
				const response = await fetchImpl(`${baseUrl}/archive/v1/segment?${params.toString()}`, {
					method: "GET",
					...(request.signal === undefined ? {} : { signal: request.signal }),
				});
				if (response.status === 404) {
					return Object.freeze({ status: "unavailable", reason: "mirror segment not found" });
				}
				if (!response.ok) {
					return Object.freeze({ status: "unavailable", reason: `mirror HTTP ${response.status}` });
				}
				const raw = await readBoundedBytes(response);
				if (raw === null) {
					return Object.freeze({ status: "unavailable", reason: "mirror response exceeded byte bound" });
				}
				const decoded = decodeArchiveWireResponse(raw);
				if (decoded?.kind !== "segment") {
					return Object.freeze({ status: "unavailable", reason: "mirror response payload malformed" });
				}
				return decoded.result;
			} catch (cause) {
				return Object.freeze({
					status: "unavailable",
					reason: cause instanceof Error ? cause.message : "mirror fetch failed",
				});
			}
		},
	});
}

function verifyCandidateSegment(
	request: ArchiveSegmentFetchRequest,
	candidate: Extract<ArchiveSegmentFetchResult, { status: "ok" }>,
	limits: ArchiveLimits
): boolean {
	try {
		if (
			candidate.leafIndex !== request.leafIndex ||
			candidate.merkleProof.leafIndex !== request.leafIndex ||
			candidate.merkleProof.treeSize !== request.archiveIndexSize ||
			!verifyArchiveIndexEntry(candidate.exactCanonicalEntryBytes, candidate.merkleProof, request.archiveRootDigest)
		) {
			return false;
		}
		const entry = decodeExactCanonicalRecord(candidate.exactCanonicalEntryBytes, INDEX_LIMITS);
		if (
			entry.objectId !== request.objectId ||
			entry.segmentDigest !== candidate.segmentDigest ||
			!isDigest(entry.segmentDigest) ||
			(request.expectedSegmentDigest !== undefined && entry.segmentDigest !== request.expectedSegmentDigest)
		) {
			return false;
		}
		if (request.readMode === "content-only") {
			const content = readArchiveSegmentContentOnly({
				exactCanonicalDescriptorBytes: candidate.exactCanonicalDescriptorBytes,
				expectedSegmentDigest: entry.segmentDigest,
				chunks: candidate.chunks,
				limits,
			});
			return (
				content.descriptor.objectId === request.objectId &&
				content.descriptor.startOrdinal === entry.startOrdinal &&
				content.descriptor.endOrdinal === entry.endOrdinal &&
				content.descriptor.recordCount === entry.recordCount &&
				content.descriptor.payloadDigest === entry.payloadDigest &&
				content.records.length === entry.recordCount &&
				content.records[0]?.ordinal === entry.startOrdinal &&
				content.records[content.records.length - 1]?.ordinal === entry.endOrdinal
			);
		}
		const records = readArchiveSegment({
			exactCanonicalDescriptorBytes: candidate.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: entry.segmentDigest,
			chunks: candidate.chunks,
			limits,
		});
		return (
			records.length === entry.recordCount &&
			records[0]?.ordinal === entry.startOrdinal &&
			records[records.length - 1]?.ordinal === entry.endOrdinal
		);
	} catch {
		return false;
	}
}

/**
 * Creates a failover `ArchiveSegmentTransport` across multiple sources (e.g. live peers then archive mirror).
 * When `verifySegmentsBeforeAccept` is enabled (default), tampered/forged bytes from a malicious source
 * are strictly refused and trigger failover to the next honest source without ever returning unverified bytes.
 * @param options - Ordered transports, segment limits, and optional pre-accept verification toggle.
 * @returns Composite transport with failover and tamper rejection telemetry.
 */
export function createCompositeArchiveSegmentTransport(
	options: Readonly<{
		sources: readonly ArchiveSegmentTransport[];
		limits: ArchiveLimits;
		verifySegmentsBeforeAccept?: boolean | undefined;
	}>
): CompositeArchiveSegmentTransport {
	const sources = [...options.sources];
	const verifyBeforeAccept = options.verifySegmentsBeforeAccept ?? true;
	let manifestRequests = 0;
	let segmentRequests = 0;
	let verifiedSegments = 0;
	let rejectedTamperedSources = 0;
	let failovers = 0;
	let transferredBytes = 0;

	return Object.freeze<CompositeArchiveSegmentTransport>({
		async getManifest(
			input: Readonly<{ objectId: string; signal?: AbortSignal | undefined }>
		): Promise<ArchiveManifest | null> {
			manifestRequests++;
			for (let index = 0; index < sources.length; index++) {
				const source = sources[index];
				if (source === undefined) continue;
				if (index > 0) failovers++;
				try {
					const manifest = await source.getManifest(input);
					if (manifest !== null && manifest.objectId === input.objectId) return manifest;
				} catch {
					// Fail over to next configured source.
				}
			}
			return null;
		},

		async getSegment(request: ArchiveSegmentFetchRequest): Promise<ArchiveSegmentFetchResult> {
			segmentRequests++;
			if (request.leafIndex >= request.archiveIndexSize) {
				return Object.freeze({
					status: "uncommitted" as const,
					reason: `leaf ${request.leafIndex} is beyond certified archiveIndexSize ${request.archiveIndexSize}`,
				});
			}
			const missing: Exclude<ArchiveSegmentFetchResult, { status: "ok" }>[] = [];
			const unavailable = (reason: string): void => void missing.push({ status: "unavailable", reason });
			for (let index = 0; index < sources.length; index++) {
				const source = sources[index];
				if (source === undefined) continue;
				if (index > 0) failovers++;
				let candidate: ArchiveSegmentFetchResult;
				try {
					candidate = await source.getSegment(request);
				} catch (cause) {
					unavailable(cause instanceof Error ? cause.message : "archive source failed");
					continue;
				}
				if (candidate.status !== "ok") {
					missing.push(candidate);
					continue;
				}
				if (verifyBeforeAccept && !verifyCandidateSegment(request, candidate, options.limits)) {
					rejectedTamperedSources++;
					unavailable("archive source served tampered segment or invalid Merkle proof");
					continue;
				}
				verifiedSegments++;
				transferredBytes += candidate.transferredBytes;
				return candidate;
			}
			return combineMissingSegment(missing, "no archive source returned a verified segment");
		},

		telemetry(): CompositeArchiveTransportTelemetry {
			return Object.freeze({
				manifestRequests,
				segmentRequests,
				verifiedSegments,
				rejectedTamperedSources,
				failovers,
				transferredBytes,
			});
		},
	});
}
