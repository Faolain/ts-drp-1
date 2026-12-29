import type { ArchiveContentRecord, ArchiveSchemaVersion } from "./archive-columnar.js";
import {
	type ArchiveLimits,
	type ArchiveRecord,
	readArchiveSegmentContentOnly,
	readArchiveSegmentWithDescriptor,
	verifyAndDecodeArchiveIndexEntry,
} from "./archive.js";
import { EMPTY_MERKLE_ROOT, inclusionPrefixRoots } from "./ct-merkle.js";
import type { InclusionProof } from "./types.js";

const DIGEST = /^[0-9a-f]{64}$/u;
const hex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const EMPTY_ROOT_HEX = hex(EMPTY_MERKLE_ROOT);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		[Object.prototype, null].includes(Object.getPrototypeOf(value))
	);
}

function isSafeNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && DIGEST.test(value);
}

function isObjectId(value: unknown): value is string {
	return typeof value === "string" && value.length >= 1 && value.length <= 1024;
}

/**
 * Independently authenticated cold-join archive pin bound to an object's certified epoch cut
 * (`archive-cold-join-pin.qnt`, G6/G24).
 */
export interface ColdJoinArchivePin {
	readonly objectId: string;
	readonly epoch: number;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly lastArchivedOrdinal: number;
}

/** Monotonic client trust floor preventing stale or lowered bootstrap pin rollback (G6/G24). */
export interface ColdJoinPinFloor {
	readonly objectId: string;
	readonly minEpoch: number;
	readonly minArchiveIndexSize: number;
	readonly lastAcceptedPin: ColdJoinArchivePin | null;
}

export type ColdJoinPinErrorCode = "ARCHIVE_PIN_INVALID" | "ARCHIVE_PIN_STALE_ROLLBACK";

export type ColdJoinPinResult =
	| Readonly<{ ok: true; pin: ColdJoinArchivePin; nextFloor: ColdJoinPinFloor }>
	| Readonly<{ ok: false; code: ColdJoinPinErrorCode; detail: string }>;

function capturePin(value: unknown): ColdJoinArchivePin | null {
	if (!isPlainRecord(value)) return null;
	if (
		!isObjectId(value.objectId) ||
		!isSafeNonNegativeInt(value.epoch) ||
		!isDigest(value.archiveIndexRoot) ||
		!isSafeNonNegativeInt(value.archiveIndexSize) ||
		typeof value.lastArchivedOrdinal !== "number" ||
		!Number.isSafeInteger(value.lastArchivedOrdinal) ||
		value.lastArchivedOrdinal < -1
	) {
		return null;
	}
	if ((value.archiveIndexSize === 0) !== (value.lastArchivedOrdinal === -1)) return null;
	if (value.archiveIndexSize === 0 && value.archiveIndexRoot !== EMPTY_ROOT_HEX) return null;
	return Object.freeze({
		objectId: value.objectId,
		epoch: value.epoch,
		archiveIndexRoot: value.archiveIndexRoot,
		archiveIndexSize: value.archiveIndexSize,
		lastArchivedOrdinal: value.lastArchivedOrdinal,
	});
}

function captureFloor(value: unknown): ColdJoinPinFloor | null {
	if (!isPlainRecord(value)) return null;
	if (
		!isObjectId(value.objectId) ||
		!isSafeNonNegativeInt(value.minEpoch) ||
		!isSafeNonNegativeInt(value.minArchiveIndexSize)
	) {
		return null;
	}
	let lastAcceptedPin: ColdJoinArchivePin | null = null;
	if (value.lastAcceptedPin !== null) {
		lastAcceptedPin = capturePin(value.lastAcceptedPin);
		if (lastAcceptedPin === null || lastAcceptedPin.objectId !== value.objectId) return null;
	}
	return Object.freeze({
		objectId: value.objectId,
		minEpoch: value.minEpoch,
		minArchiveIndexSize: value.minArchiveIndexSize,
		lastAcceptedPin,
	});
}

/**
 * Verifies a cold-join archive pin against the client's monotonic trust floor (G6/G24).
 * Refuses stale/lowered epochs, truncated index sizes, or equivocated roots at an already-accepted height.
 * @param input - Offered cold-join pin and monotonic client trust floor.
 * @returns Accepted pin with advanced floor, or fail-closed error code.
 */
export function verifyColdJoinPin(
	input: Readonly<{ offered: ColdJoinArchivePin; floor: ColdJoinPinFloor }>
): ColdJoinPinResult {
	if (!isPlainRecord(input)) {
		return Object.freeze({ ok: false, code: "ARCHIVE_PIN_INVALID", detail: "pin verification input is invalid" });
	}
	const offered = capturePin(input.offered);
	const floor = captureFloor(input.floor);
	if (offered === null || floor === null) {
		return Object.freeze({ ok: false, code: "ARCHIVE_PIN_INVALID", detail: "pin or floor shape/domain is invalid" });
	}
	if (offered.objectId !== floor.objectId) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PIN_INVALID",
			detail: `pin objectId ${offered.objectId} does not match floor objectId ${floor.objectId}`,
		});
	}
	if (offered.epoch < floor.minEpoch) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PIN_STALE_ROLLBACK",
			detail: `offered epoch ${offered.epoch} is below trusted floor ${floor.minEpoch}`,
		});
	}
	if (offered.archiveIndexSize < floor.minArchiveIndexSize) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PIN_STALE_ROLLBACK",
			detail: `offered archiveIndexSize ${offered.archiveIndexSize} is below trusted floor ${floor.minArchiveIndexSize}`,
		});
	}
	const prior = floor.lastAcceptedPin;
	if (prior !== null) {
		if (
			offered.epoch < prior.epoch ||
			offered.archiveIndexSize < prior.archiveIndexSize ||
			offered.lastArchivedOrdinal < prior.lastArchivedOrdinal
		) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PIN_STALE_ROLLBACK",
				detail: "offered pin regresses below previously accepted archive pin",
			});
		}
		if (
			(offered.epoch === prior.epoch || offered.archiveIndexSize === prior.archiveIndexSize) &&
			offered.archiveIndexRoot !== prior.archiveIndexRoot
		) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PIN_STALE_ROLLBACK",
				detail: "offered pin equivocates archiveIndexRoot at an already-accepted epoch or index size",
			});
		}
	}
	const nextFloor: ColdJoinPinFloor = Object.freeze({
		objectId: floor.objectId,
		minEpoch: Math.max(floor.minEpoch, offered.epoch),
		minArchiveIndexSize: Math.max(floor.minArchiveIndexSize, offered.archiveIndexSize),
		lastAcceptedPin: offered,
	});
	return Object.freeze({ ok: true, pin: offered, nextFloor });
}

/** Candidate bytes served by an untrusted peer, mirror, or archive store for one Merkle index leaf. */
export interface UntrustedArchivePageResponse {
	readonly exactCanonicalEntryBytes: Uint8Array;
	readonly proof: InclusionProof;
	readonly exactCanonicalDescriptorBytes: Uint8Array;
	readonly chunks: ReadonlyMap<string, Uint8Array>;
}

export type UntrustedArchivePageFetchResult =
	| Readonly<{ status: "ok"; page: UntrustedArchivePageResponse; transferredBytes: number }>
	| Readonly<{ status: "unavailable"; reason?: string | undefined }>
	| Readonly<{ status: "uncommitted"; reason?: string | undefined }>
	/** The source deleted this old segment on purpose. Its own claim: another source may still have it. */
	| Readonly<{ status: "no-longer-kept"; reason?: string | undefined }>;

export type ArchivePageReadMode = "full" | "content-only";

export interface UntrustedArchivePageSource {
	fetchLeafPage(
		input: Readonly<{
			objectId: string;
			archiveIndexRoot: string;
			archiveIndexSize: number;
			leafIndex: number;
			readMode?: ArchivePageReadMode | undefined;
		}>
	): Promise<UntrustedArchivePageFetchResult>;
}

/** Merkle-verified immutable archive page proven under a certified `archiveIndexRoot` (G5). */
export interface VerifiedArchivePage {
	readonly objectId: string;
	readonly leafIndex: number;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly segmentDigest: string;
	readonly payloadDigest: string;
	readonly startOrdinal: number;
	readonly endOrdinal: number;
	readonly recordCount: number;
	readonly records: readonly ArchiveRecord[];
	readonly transferredBytes: number;
}

/**
 * Merkle-verified content-only archive page for scrollback (`schemaVersion: 2` transfers ONLY
 * `contentChunk` without `signatureChunk` while authenticating `chunks[0].digest` under the
 * certified RFC 9162 Merkle leaf). Full signature audit still uses `fetchVerifiedArchivePage`.
 */
export interface VerifiedArchiveContentPage {
	readonly objectId: string;
	readonly leafIndex: number;
	readonly archiveIndexRoot: string;
	readonly archiveIndexSize: number;
	readonly schemaVersion: ArchiveSchemaVersion;
	readonly segmentDigest: string;
	readonly payloadDigest: string;
	readonly startOrdinal: number;
	readonly endOrdinal: number;
	readonly recordCount: number;
	readonly records: readonly ArchiveContentRecord[];
	readonly contentChunkDigests: readonly string[];
	readonly signatureChunkDigests: readonly string[];
	readonly transferredBytes: number;
}

export type VerifiedArchivePageErrorCode =
	| "CERTIFIED_UNAVAILABLE"
	/** Certified, and deleted on purpose by every source that answered for it: it does not come back. */
	| "ARCHIVE_NO_LONGER_KEPT"
	| "ARCHIVE_UNCOMMITTED"
	| "ARCHIVE_PROOF_INVALID";

/** The archive roots a page's inclusion proof commits to: over all leaves before it, and including it. */
export type ArchivePrefixRoots = Readonly<{ before: string; through: string }>;

export type VerifiedArchivePageResult =
	| Readonly<{ ok: true; page: VerifiedArchivePage; prefix: ArchivePrefixRoots }>
	| Readonly<{ ok: false; code: VerifiedArchivePageErrorCode; detail: string }>;

export type VerifiedArchiveContentPageResult =
	| Readonly<{ ok: true; page: VerifiedArchiveContentPage; prefix: ArchivePrefixRoots }>
	| Readonly<{ ok: false; code: VerifiedArchivePageErrorCode; detail: string }>;

function archivePrefixRoots(verified: UntrustedArchivePageResponse): ArchivePrefixRoots {
	const { before, through } = inclusionPrefixRoots(verified.exactCanonicalEntryBytes, verified.proof);
	return Object.freeze({ before: hex(before), through: hex(through) });
}

/**
 * Fetches one archived segment leaf from an untrusted source and verifies BOTH:
 * 1. RFC 9162 Merkle inclusion of the canonical index entry against the certified `archiveIndexRoot` (G5);
 * 2. Exact descriptor, chunk, and payload integrity via `readArchiveSegment`.
 *
 * Strictly distinguishes `CERTIFIED_UNAVAILABLE` (missing/withheld certified segment) from
 * `ARCHIVE_UNCOMMITTED` (leaf beyond certified tree size) and `ARCHIVE_PROOF_INVALID` (tampered/wrong-root).
 * @param input - Certified archive pin, requested leaf index, untrusted source, and segment limits.
 * @returns Verified archive page or fail-closed verification/availability result.
 */
export async function fetchVerifiedArchivePage(
	input: Readonly<{
		pin: ColdJoinArchivePin;
		leafIndex: number;
		source: UntrustedArchivePageSource;
		limits: ArchiveLimits;
	}>
): Promise<VerifiedArchivePageResult> {
	const pin = capturePin(input.pin);
	if (pin === null || !isSafeNonNegativeInt(input.leafIndex)) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
			detail: "invalid pin or leafIndex for archive page fetch",
		});
	}
	if (input.leafIndex >= pin.archiveIndexSize) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_UNCOMMITTED",
			detail: `leaf ${input.leafIndex} is beyond certified archiveIndexSize ${pin.archiveIndexSize}`,
		});
	}

	let fetched: UntrustedArchivePageFetchResult;
	try {
		fetched = await input.source.fetchLeafPage({
			objectId: pin.objectId,
			archiveIndexRoot: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			leafIndex: input.leafIndex,
		});
	} catch (cause) {
		return Object.freeze({
			ok: false,
			code: "CERTIFIED_UNAVAILABLE",
			detail: cause instanceof Error ? cause.message : "archive page fetch failed",
		});
	}

	if (fetched.status === "unavailable" || fetched.status === "no-longer-kept") {
		return Object.freeze({
			ok: false,
			code: fetched.status === "unavailable" ? "CERTIFIED_UNAVAILABLE" : "ARCHIVE_NO_LONGER_KEPT",
			detail: fetched.reason ?? `certified leaf ${input.leafIndex} is ${fetched.status}`,
		});
	}
	// A certified leaf (< pin.archiveIndexSize) must NEVER be downgraded to uncommitted or forged empty!
	if (fetched.status === "uncommitted") {
		return Object.freeze({
			ok: false,
			code: "CERTIFIED_UNAVAILABLE",
			detail: fetched.reason ?? `source claimed uncommitted for certified leaf ${input.leafIndex}`,
		});
	}

	try {
		const candidate = fetched.page;
		const entry =
			candidate.proof.leafIndex !== input.leafIndex || candidate.proof.treeSize !== pin.archiveIndexSize
				? null
				: verifyAndDecodeArchiveIndexEntry(candidate.exactCanonicalEntryBytes, candidate.proof, pin.archiveIndexRoot);
		if (entry === null) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PROOF_INVALID",
				detail: `Merkle inclusion verification failed for leaf ${input.leafIndex}`,
			});
		}

		if (entry.objectId !== pin.objectId) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PROOF_INVALID",
				detail: "verified index entry metadata disagrees with pinned object",
			});
		}

		const { descriptor, records } = readArchiveSegmentWithDescriptor({
			exactCanonicalDescriptorBytes: candidate.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: entry.segmentDigest,
			chunks: candidate.chunks,
			limits: input.limits,
		});
		const firstRecord = records[0];
		const lastRecord = records[records.length - 1];
		if (
			descriptor.objectId !== pin.objectId ||
			descriptor.startOrdinal !== entry.startOrdinal ||
			descriptor.endOrdinal !== entry.endOrdinal ||
			descriptor.recordCount !== entry.recordCount ||
			descriptor.payloadDigest !== entry.payloadDigest ||
			records.length !== entry.recordCount ||
			firstRecord === undefined ||
			lastRecord === undefined ||
			firstRecord.ordinal !== entry.startOrdinal ||
			lastRecord.ordinal !== entry.endOrdinal
		) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PROOF_INVALID",
				detail: "segment descriptor or records disagree with Merkle-verified index entry",
			});
		}

		let chunkTotalBytes = 0;
		for (const chunkBytes of candidate.chunks.values()) {
			chunkTotalBytes += chunkBytes.byteLength;
		}
		const measuredBytes =
			candidate.exactCanonicalEntryBytes.byteLength +
			candidate.proof.auditPath.length * 32 +
			candidate.exactCanonicalDescriptorBytes.byteLength +
			chunkTotalBytes;
		const reportedBytes = isSafeNonNegativeInt(fetched.transferredBytes) ? fetched.transferredBytes : 0;

		const page: VerifiedArchivePage = Object.freeze({
			objectId: pin.objectId,
			leafIndex: input.leafIndex,
			archiveIndexRoot: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			segmentDigest: entry.segmentDigest,
			payloadDigest: entry.payloadDigest,
			startOrdinal: entry.startOrdinal,
			endOrdinal: entry.endOrdinal,
			recordCount: entry.recordCount,
			records,
			transferredBytes: Math.max(measuredBytes, reportedBytes),
		});
		return Object.freeze({ ok: true, page, prefix: archivePrefixRoots(candidate) });
	} catch (cause) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
			detail: cause instanceof Error ? cause.message : "archive segment verification failed",
		});
	}
}

/**
 * Scrollback fast path: fetches one archived segment leaf requesting `readMode: "content-only"`,
 * verifies RFC 9162 Merkle inclusion against `pin.archiveIndexRoot`, verifies the segment
 * descriptor digest & metadata against the Merkle leaf, and authenticates ONLY `contentChunk`
 * (`chunks[0..K-1]`) for `schemaVersion: 2` segments — avoiding `signatureChunk` transfer during UI
 * scrollback while guaranteeing full content tamper refusal.
 * @param input - The certified pin, requested leaf, page source and segment limits.
 * @returns The verified content page and prefix roots, or a failure describing the unavailable or invalid page.
 */
export async function fetchVerifiedArchiveContentPage(
	input: Readonly<{
		pin: ColdJoinArchivePin;
		leafIndex: number;
		source: UntrustedArchivePageSource;
		limits: ArchiveLimits;
	}>
): Promise<VerifiedArchiveContentPageResult> {
	const pin = capturePin(input.pin);
	if (pin === null || !isSafeNonNegativeInt(input.leafIndex)) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
			detail: "invalid pin or leafIndex for archive content page fetch",
		});
	}
	if (input.leafIndex >= pin.archiveIndexSize) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_UNCOMMITTED",
			detail: `leaf ${input.leafIndex} is beyond certified archiveIndexSize ${pin.archiveIndexSize}`,
		});
	}

	let fetched: UntrustedArchivePageFetchResult;
	try {
		fetched = await input.source.fetchLeafPage({
			objectId: pin.objectId,
			archiveIndexRoot: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			leafIndex: input.leafIndex,
			readMode: "content-only",
		});
	} catch (cause) {
		return Object.freeze({
			ok: false,
			code: "CERTIFIED_UNAVAILABLE",
			detail: cause instanceof Error ? cause.message : "archive content page fetch failed",
		});
	}

	if (fetched.status === "unavailable" || fetched.status === "no-longer-kept") {
		return Object.freeze({
			ok: false,
			code: fetched.status === "unavailable" ? "CERTIFIED_UNAVAILABLE" : "ARCHIVE_NO_LONGER_KEPT",
			detail: fetched.reason ?? `certified leaf ${input.leafIndex} is ${fetched.status}`,
		});
	}
	if (fetched.status === "uncommitted") {
		return Object.freeze({
			ok: false,
			code: "CERTIFIED_UNAVAILABLE",
			detail: fetched.reason ?? `source claimed uncommitted for certified leaf ${input.leafIndex}`,
		});
	}

	try {
		const candidate = fetched.page;
		const entry =
			candidate.proof.leafIndex !== input.leafIndex || candidate.proof.treeSize !== pin.archiveIndexSize
				? null
				: verifyAndDecodeArchiveIndexEntry(candidate.exactCanonicalEntryBytes, candidate.proof, pin.archiveIndexRoot);
		if (entry === null) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PROOF_INVALID",
				detail: `Merkle inclusion verification failed for leaf ${input.leafIndex}`,
			});
		}
		if (entry.objectId !== pin.objectId) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PROOF_INVALID",
				detail: "verified index entry metadata disagrees with pinned object",
			});
		}

		const contentRead = readArchiveSegmentContentOnly({
			exactCanonicalDescriptorBytes: candidate.exactCanonicalDescriptorBytes,
			expectedSegmentDigest: entry.segmentDigest,
			chunks: candidate.chunks,
			limits: input.limits,
		});
		const { descriptor, records, schemaVersion, contentChunkDigests, signatureChunkDigests } = contentRead;
		const firstRecord = records[0];
		const lastRecord = records[records.length - 1];
		if (
			descriptor.objectId !== pin.objectId ||
			descriptor.startOrdinal !== entry.startOrdinal ||
			descriptor.endOrdinal !== entry.endOrdinal ||
			descriptor.recordCount !== entry.recordCount ||
			descriptor.payloadDigest !== entry.payloadDigest ||
			records.length !== entry.recordCount ||
			firstRecord === undefined ||
			lastRecord === undefined ||
			firstRecord.ordinal !== entry.startOrdinal ||
			lastRecord.ordinal !== entry.endOrdinal
		) {
			return Object.freeze({
				ok: false,
				code: "ARCHIVE_PROOF_INVALID",
				detail: "segment descriptor or content records disagree with Merkle-verified index entry",
			});
		}

		let chunkTotalBytes = 0;
		for (const chunkBytes of candidate.chunks.values()) {
			chunkTotalBytes += chunkBytes.byteLength;
		}
		const measuredBytes =
			candidate.exactCanonicalEntryBytes.byteLength +
			candidate.proof.auditPath.length * 32 +
			candidate.exactCanonicalDescriptorBytes.byteLength +
			chunkTotalBytes;
		const reportedBytes = isSafeNonNegativeInt(fetched.transferredBytes) ? fetched.transferredBytes : 0;

		const page: VerifiedArchiveContentPage = Object.freeze({
			objectId: pin.objectId,
			leafIndex: input.leafIndex,
			archiveIndexRoot: pin.archiveIndexRoot,
			archiveIndexSize: pin.archiveIndexSize,
			schemaVersion,
			segmentDigest: entry.segmentDigest,
			payloadDigest: entry.payloadDigest,
			startOrdinal: entry.startOrdinal,
			endOrdinal: entry.endOrdinal,
			recordCount: entry.recordCount,
			records,
			contentChunkDigests,
			signatureChunkDigests,
			transferredBytes: Math.max(measuredBytes, reportedBytes),
		});
		return Object.freeze({ ok: true, page, prefix: archivePrefixRoots(candidate) });
	} catch (cause) {
		return Object.freeze({
			ok: false,
			code: "ARCHIVE_PROOF_INVALID",
			detail: cause instanceof Error ? cause.message : "archive content segment verification failed",
		});
	}
}

/** Deterministic hot-window overlay entry targeting an archived item (`archive-verified-paging.qnt`). */
export type ArchiveOverlayEntry<TValue = unknown> =
	| Readonly<{ kind: "edit"; value: TValue; version: number }>
	| Readonly<{ kind: "tombstone"; version: number }>;

export type ArchiveOverlayMutation<TValue = unknown> =
	| Readonly<{ kind: "edit"; key: string; value: TValue; version: number }>
	| Readonly<{ kind: "tombstone"; key: string; version: number }>;

export type ResolvedArchivedItem<TValue = unknown> =
	| Readonly<{
			ordinal: number;
			vertexDigest: string;
			key: string;
			status: "original" | "edited";
			value: TValue;
	  }>
	| Readonly<{
			ordinal: number;
			vertexDigest: string;
			key: string;
			status: "tombstoned";
	  }>;

/**
 * Pure monotonic hot-window overlay transition matching `archive-verified-paging.qnt`:
 * - Tombstones are absorbing and NEVER resurrected by any edit;
 * - Between edits on a live item, strictly higher `version` wins (deterministic & order-independent).
 * @param overlay - Current hot-window overlay map.
 * @param mutation - Incoming edit or tombstone mutation.
 * @returns Updated immutable overlay map.
 */
export function applyArchiveOverlayMutation<TValue>(
	overlay: ReadonlyMap<string, ArchiveOverlayEntry<TValue>>,
	mutation: ArchiveOverlayMutation<TValue>
): ReadonlyMap<string, ArchiveOverlayEntry<TValue>> {
	if (typeof mutation.key !== "string" || mutation.key.length === 0 || !isSafeNonNegativeInt(mutation.version)) {
		throw new TypeError("archive overlay mutation key or version is invalid");
	}
	const existing = overlay.get(mutation.key);
	if (existing?.kind === "tombstone") {
		// Tombstone dominates forever: never resurrect.
		return overlay;
	}
	if (mutation.kind === "tombstone") {
		const next = new Map(overlay);
		next.set(
			mutation.key,
			Object.freeze({ kind: "tombstone" as const, version: Math.max(mutation.version, existing?.version ?? 0) })
		);
		return next;
	}
	if (existing !== undefined && mutation.version <= existing.version) {
		return overlay;
	}
	const next = new Map(overlay);
	next.set(mutation.key, Object.freeze({ kind: "edit" as const, value: mutation.value, version: mutation.version }));
	return next;
}

/**
 * Resolves a Merkle-verified archived page through the current hot-window edit/tombstone overlay
 * (`overlayOverridesArchived` in `archive-verified-paging.qnt`).
 * @param input - Verified page, current overlay map, and deterministic record extractor.
 * @returns Resolved visible items with edits applied and tombstoned items withheld.
 */
export function resolveArchivedPageWithOverlay<TValue>(
	input:
		| Readonly<{
				page: VerifiedArchivePage;
				overlay: ReadonlyMap<string, ArchiveOverlayEntry<TValue>>;
				extract(record: ArchiveRecord): Readonly<{ key: string; value: TValue }>;
		  }>
		| Readonly<{
				page: VerifiedArchiveContentPage;
				overlay: ReadonlyMap<string, ArchiveOverlayEntry<TValue>>;
				extract(record: ArchiveContentRecord): Readonly<{ key: string; value: TValue }>;
		  }>
): readonly ResolvedArchivedItem<TValue>[];
export function resolveArchivedPageWithOverlay<TValue>(
	input: Readonly<{
		page: VerifiedArchivePage | VerifiedArchiveContentPage;
		overlay: ReadonlyMap<string, ArchiveOverlayEntry<TValue>>;
		extract(record: ArchiveRecord & ArchiveContentRecord): Readonly<{ key: string; value: TValue }>;
	}>
): readonly ResolvedArchivedItem<TValue>[] {
	return Object.freeze(
		input.page.records.map((record) => {
			const extracted = input.extract(record as ArchiveRecord & ArchiveContentRecord);
			const entry = input.overlay.get(extracted.key);
			if (entry?.kind === "tombstone") {
				return Object.freeze({
					ordinal: record.ordinal,
					vertexDigest: record.vertexDigest,
					key: extracted.key,
					status: "tombstoned" as const,
				});
			}
			if (entry?.kind === "edit") {
				return Object.freeze({
					ordinal: record.ordinal,
					vertexDigest: record.vertexDigest,
					key: extracted.key,
					status: "edited" as const,
					value: entry.value,
				});
			}
			return Object.freeze({
				ordinal: record.ordinal,
				vertexDigest: record.vertexDigest,
				key: extracted.key,
				status: "original" as const,
				value: extracted.value,
			});
		})
	);
}

export interface VerifiedArchivePagerOptions<TValue = unknown> {
	readonly objectId: string;
	readonly maxCachePages: number;
	readonly limits: ArchiveLimits;
	readonly source: UntrustedArchivePageSource;
	extract(record: ArchiveRecord): Readonly<{ key: string; value: TValue }>;
	readonly initialFloor?: ColdJoinPinFloor | undefined;
}

export type VerifiedArchivePageViewResult<TValue = unknown> =
	| Readonly<{
			ok: true;
			fromCache: boolean;
			page: VerifiedArchivePage;
			items: readonly ResolvedArchivedItem<TValue>[];
	  }>
	| Readonly<{
			ok: false;
			code: VerifiedArchivePageErrorCode | "ARCHIVE_NOT_BOOTSTRAPPED" | "ARCHIVE_ROOT_NOT_EXTENDED";
			detail: string;
	  }>;

export interface VerifiedArchivePagerStats {
	readonly bootstrapped: boolean;
	readonly pin: ColdJoinArchivePin | null;
	readonly floor: ColdJoinPinFloor;
	readonly cachedPageCount: number;
	readonly cachedLeafIndices: readonly number[];
	/** Pages proven under an earlier root and not yet under `pin`. They count towards `maxCachePages`. */
	readonly carriedLeafIndices: readonly number[];
	readonly maxCachePages: number;
	readonly totalRequests: number;
	readonly downloadedPages: number;
	readonly cacheHits: number;
	readonly rejectedBadPages: number;
	readonly transferredBytes: number;
}

export interface ArchivePagerBootstrapOptions {
	/**
	 * Carries the pages held over to a new root instead of dropping them. They are served again only after a
	 * `continuesHeld` page has proven that the new archive extends the one they were proven in. Without this, any
	 * page still carried is dropped too.
	 */
	readonly carryHeld?: boolean | undefined;
}

export interface ArchivePagerGetOptions {
	/**
	 * This page directly follows the newest one held in the walk. If pages are carried over from an earlier root, its
	 * proof must show that they are in the current one; otherwise they are dropped with ARCHIVE_ROOT_NOT_EXTENDED.
	 */
	readonly continuesHeld?: boolean | undefined;
}

export interface VerifiedArchivePager<TValue = unknown> {
	bootstrap(offeredPin: ColdJoinArchivePin, options?: ArchivePagerBootstrapOptions): ColdJoinPinResult;
	applyOverlay(mutation: ArchiveOverlayMutation<TValue>): void;
	getPage(leafIndex: number, options?: ArchivePagerGetOptions): Promise<VerifiedArchivePageViewResult<TValue>>;
	/** Every page held, cached or carried, through the current overlay. Fetches nothing. */
	heldItems(): ReadonlyMap<number, readonly ResolvedArchivedItem<TValue>[]>;
	inspect(): VerifiedArchivePagerStats;
}

/**
 * Bounded LRU Merkle-verified demand-paging client with monotonic cold-join pin and hot overlay
 * (`archive-verified-paging.qnt` + `archive-cold-join-pin.qnt`, G1/G5/G6/G21/G24).
 * @param options - Pager configuration including cache bound, segment limits, untrusted source, and extractor.
 * @returns Bounded demand-paging client instance.
 */
export interface VerifiedArchiveContentPagerOptions<TValue = unknown> {
	readonly objectId: string;
	readonly maxCachePages: number;
	readonly limits: ArchiveLimits;
	readonly source: UntrustedArchivePageSource;
	extract(record: ArchiveContentRecord): Readonly<{ key: string; value: TValue }>;
	readonly initialFloor?: ColdJoinPinFloor | undefined;
}

export type VerifiedArchiveContentPageViewResult<TValue = unknown> =
	| Readonly<{
			ok: true;
			fromCache: boolean;
			page: VerifiedArchiveContentPage;
			items: readonly ResolvedArchivedItem<TValue>[];
	  }>
	| Readonly<{
			ok: false;
			code: VerifiedArchivePageErrorCode | "ARCHIVE_NOT_BOOTSTRAPPED" | "ARCHIVE_ROOT_NOT_EXTENDED";
			detail: string;
	  }>;

export interface VerifiedArchiveContentPager<TValue = unknown> {
	bootstrap(offeredPin: ColdJoinArchivePin, options?: ArchivePagerBootstrapOptions): ColdJoinPinResult;
	applyOverlay(mutation: ArchiveOverlayMutation<TValue>): void;
	getPage(leafIndex: number, options?: ArchivePagerGetOptions): Promise<VerifiedArchiveContentPageViewResult<TValue>>;
	/** Every page held, cached or carried, through the current overlay. Fetches nothing. */
	heldItems(): ReadonlyMap<number, readonly ResolvedArchivedItem<TValue>[]>;
	inspect(): VerifiedArchivePagerStats;
}

interface HeldPage<TPage> {
	readonly page: TPage;
	readonly prefix: ArchivePrefixRoots;
}

/**
 * The pages a pager holds, at most `maxPages` in all: `cached` ones are proven under the active root, `carried` ones
 * under an earlier one. Both maps keep insertion order; delete + set makes a page the most recently used.
 */
class HeldPages<TPage extends VerifiedArchivePage | VerifiedArchiveContentPage> {
	readonly cached = new Map<number, HeldPage<TPage>>();
	carried: Readonly<{ pin: ColdJoinArchivePin; pages: Map<number, HeldPage<TPage>> }> | null = null;

	constructor(private readonly maxPages: number) {}

	// The pager moves from one pin to the next. Every cached page stays proven under the active one.
	repin(previous: ColdJoinArchivePin | null, next: ColdJoinArchivePin, carry: boolean): void {
		if (!carry) this.carried = null;
		if (previous === null || previous.archiveIndexRoot === next.archiveIndexRoot) return;
		// Pages of a root that was itself never connected to the carried ones stay behind.
		if (carry) this.carried ??= { pin: previous, pages: new Map(this.cached) };
		this.cached.clear();
	}

	// Moves the carried pages under `pin`, if `next`, proven under `pin`, shows that they are in its archive: the
	// root over all leaves before `next` is the very root the carried pages were proven in.
	connect(next: HeldPage<TPage>, pin: ColdJoinArchivePin): boolean {
		if (this.carried === null) return true;
		const { pin: earlier, pages } = this.carried;
		const { leafIndex } = next.page;
		const known =
			leafIndex === earlier.archiveIndexSize ? earlier.archiveIndexRoot : pages.get(leafIndex - 1)?.prefix.through;
		this.carried = null;
		if (known !== next.prefix.before) {
			this.cached.clear();
			return false;
		}
		const newer = [...this.cached];
		this.cached.clear();
		const { archiveIndexRoot, archiveIndexSize } = pin;
		for (const [index, { page, prefix }] of pages) {
			if (index >= leafIndex) continue;
			const moved: TPage = { ...page, archiveIndexRoot, archiveIndexSize };
			this.cached.set(index, { page: Object.freeze(moved) as TPage, prefix });
		}
		for (const [index, held] of newer) this.touch(index, held);
		return true;
	}

	touch(leafIndex: number, held: HeldPage<TPage>): void {
		this.cached.delete(leafIndex);
		this.cached.set(leafIndex, held);
	}

	// Strictly enforces the bound by evicting the least recently used page BEFORE inserting (G1/G21).
	insert(leafIndex: number, held: HeldPage<TPage>): void {
		this.cached.delete(leafIndex);
		this.carried?.pages.delete(leafIndex);
		while (this.cached.size + (this.carried?.pages.size ?? 0) >= this.maxPages) {
			const oldest = this.carried?.pages.size ? this.carried.pages : this.cached;
			oldest.delete(oldest.keys().next().value as number);
		}
		this.cached.set(leafIndex, held);
	}

	all(): readonly TPage[] {
		return [...(this.carried?.pages.values() ?? []), ...this.cached.values()].map(({ page }) => page);
	}
}

const ROOT_NOT_EXTENDED = Object.freeze({
	ok: false as const,
	code: "ARCHIVE_ROOT_NOT_EXTENDED" as const,
	detail: "the certified archive does not contain the pages loaded before",
});

/**
 * Bounded LRU Merkle-verified content-only demand-paging client optimized for `schemaVersion: 2`
 * UI scrollback (transfers ONLY `contentChunk` without `signatureChunk`, verifying every leaf
 * against the certified `archiveIndexRoot` and resolving edits/tombstones via the hot overlay).
 * @param options - The page source, limits, cache bound and record extractor.
 * @returns A content pager for the selected archive.
 */
export function createVerifiedArchiveContentPager<TValue = unknown>(
	options: VerifiedArchiveContentPagerOptions<TValue>
): VerifiedArchiveContentPager<TValue> {
	if (!isObjectId(options.objectId)) {
		throw new TypeError("archive pager objectId is invalid");
	}
	if (!isSafeNonNegativeInt(options.maxCachePages) || options.maxCachePages < 1) {
		throw new TypeError("archive pager maxCachePages must be a positive safe integer");
	}
	let initialFloor: ColdJoinPinFloor;
	if (options.initialFloor === undefined) {
		initialFloor = Object.freeze({
			objectId: options.objectId,
			minEpoch: 0,
			minArchiveIndexSize: 0,
			lastAcceptedPin: null,
		});
	} else {
		const captured = captureFloor(options.initialFloor);
		if (captured === null) {
			throw new TypeError("archive pager initialFloor is invalid");
		}
		initialFloor = captured;
	}
	if (initialFloor.objectId !== options.objectId) {
		throw new TypeError("archive pager initialFloor objectId mismatch");
	}

	let floor: ColdJoinPinFloor = initialFloor;
	let activePin: ColdJoinArchivePin | null = null;
	let overlay: ReadonlyMap<string, ArchiveOverlayEntry<TValue>> = new Map();
	const held = new HeldPages<VerifiedArchiveContentPage>(options.maxCachePages);
	let totalRequests = 0;
	let downloadedPages = 0;
	let cacheHits = 0;
	let rejectedBadPages = 0;
	let transferredBytes = 0;

	return Object.freeze({
		bootstrap(offeredPin: ColdJoinArchivePin, { carryHeld = false } = {}): ColdJoinPinResult {
			const result = verifyColdJoinPin({ offered: offeredPin, floor });
			if (!result.ok) return result;
			held.repin(activePin, result.pin, carryHeld);
			floor = result.nextFloor;
			activePin = result.pin;
			return result;
		},

		applyOverlay(mutation: ArchiveOverlayMutation<TValue>): void {
			overlay = applyArchiveOverlayMutation(overlay, mutation);
		},

		async getPage(
			leafIndex: number,
			{ continuesHeld = false } = {}
		): Promise<VerifiedArchiveContentPageViewResult<TValue>> {
			if (activePin === null) {
				return Object.freeze({
					ok: false,
					code: "ARCHIVE_NOT_BOOTSTRAPPED",
					detail: "archive pager has not accepted a certified cold-join pin",
				});
			}
			if (!isSafeNonNegativeInt(leafIndex)) {
				return Object.freeze({
					ok: false,
					code: "ARCHIVE_PROOF_INVALID",
					detail: "leafIndex must be a non-negative safe integer",
				});
			}
			const pinSnapshot = activePin;
			const hit = held.cached.get(leafIndex);
			if (hit !== undefined) {
				if (continuesHeld && !held.connect(hit, pinSnapshot)) return ROOT_NOT_EXTENDED;
				const cached = hit.page;
				held.touch(leafIndex, hit);
				cacheHits++;
				const exposed = cloneVerifiedArchiveContentPage(cached);
				const items = resolveArchivedPageWithOverlay({
					page: cloneVerifiedArchiveContentPage(cached),
					overlay,
					extract: options.extract,
				});
				return Object.freeze({
					ok: true,
					fromCache: true,
					page: exposed,
					items,
				});
			}

			totalRequests++;
			const fetched = await fetchVerifiedArchiveContentPage({
				pin: pinSnapshot,
				leafIndex,
				source: options.source,
				limits: options.limits,
			});
			if (!fetched.ok) {
				if (fetched.code === "ARCHIVE_PROOF_INVALID") rejectedBadPages++;
				return fetched;
			}
			if (activePin === null || activePin.archiveIndexRoot !== pinSnapshot.archiveIndexRoot) {
				return Object.freeze({
					ok: false,
					code: "ARCHIVE_PROOF_INVALID",
					detail: "certified archive root changed while fetching page",
				});
			}
			downloadedPages++;
			transferredBytes += fetched.page.transferredBytes;
			if (continuesHeld && !held.connect(fetched, pinSnapshot)) return ROOT_NOT_EXTENDED;
			held.insert(leafIndex, { page: fetched.page, prefix: fetched.prefix });
			const exposed = cloneVerifiedArchiveContentPage(fetched.page);
			const items = resolveArchivedPageWithOverlay({
				page: cloneVerifiedArchiveContentPage(fetched.page),
				overlay,
				extract: options.extract,
			});
			return Object.freeze({
				ok: true,
				fromCache: false,
				page: exposed,
				items,
			});
		},

		heldItems(): ReadonlyMap<number, readonly ResolvedArchivedItem<TValue>[]> {
			return new Map(
				held.all().map((page) => [
					page.leafIndex,
					resolveArchivedPageWithOverlay({
						page: cloneVerifiedArchiveContentPage(page),
						overlay,
						extract: options.extract,
					}),
				])
			);
		},

		inspect(): VerifiedArchivePagerStats {
			return Object.freeze({
				bootstrapped: activePin !== null,
				pin: activePin,
				floor,
				cachedPageCount: held.cached.size,
				cachedLeafIndices: Object.freeze([...held.cached.keys()]),
				carriedLeafIndices: Object.freeze([...(held.carried?.pages.keys() ?? [])]),
				maxCachePages: options.maxCachePages,
				totalRequests,
				downloadedPages,
				cacheHits,
				rejectedBadPages,
				transferredBytes,
			});
		},
	});
}

function cloneVerifiedArchiveContentPage(page: VerifiedArchiveContentPage): VerifiedArchiveContentPage {
	return Object.freeze({
		...page,
		records: Object.freeze(
			page.records.map((rec) =>
				Object.freeze({
					...rec,
					exactCanonicalPreimageBytes: rec.exactCanonicalPreimageBytes.slice(),
				})
			)
		),
		contentChunkDigests: Object.freeze([...page.contentChunkDigests]),
		signatureChunkDigests: Object.freeze([...page.signatureChunkDigests]),
	});
}

/**
 * Bounded LRU Merkle-verified demand-paging client for full pages, signatures included.
 * @param options - The page source, limits, cache bound and how to read an item.
 * @returns The pager.
 */
export function createVerifiedArchivePager<TValue = unknown>(
	options: VerifiedArchivePagerOptions<TValue>
): VerifiedArchivePager<TValue> {
	if (!isObjectId(options.objectId)) {
		throw new TypeError("archive pager objectId is invalid");
	}
	if (!isSafeNonNegativeInt(options.maxCachePages) || options.maxCachePages < 1) {
		throw new TypeError("archive pager maxCachePages must be a positive safe integer");
	}
	let initialFloor: ColdJoinPinFloor;
	if (options.initialFloor === undefined) {
		initialFloor = Object.freeze({
			objectId: options.objectId,
			minEpoch: 0,
			minArchiveIndexSize: 0,
			lastAcceptedPin: null,
		});
	} else {
		const captured = captureFloor(options.initialFloor);
		if (captured === null) {
			throw new TypeError("archive pager initialFloor is invalid");
		}
		initialFloor = captured;
	}
	if (initialFloor.objectId !== options.objectId) {
		throw new TypeError("archive pager initialFloor objectId mismatch");
	}

	let floor: ColdJoinPinFloor = initialFloor;
	let activePin: ColdJoinArchivePin | null = null;
	let overlay: ReadonlyMap<string, ArchiveOverlayEntry<TValue>> = new Map();
	const held = new HeldPages<VerifiedArchivePage>(options.maxCachePages);
	let totalRequests = 0;
	let downloadedPages = 0;
	let cacheHits = 0;
	let rejectedBadPages = 0;
	let transferredBytes = 0;

	return Object.freeze({
		bootstrap(offeredPin: ColdJoinArchivePin, { carryHeld = false } = {}): ColdJoinPinResult {
			const result = verifyColdJoinPin({ offered: offeredPin, floor });
			if (!result.ok) return result;
			held.repin(activePin, result.pin, carryHeld);
			floor = result.nextFloor;
			activePin = result.pin;
			return result;
		},

		applyOverlay(mutation: ArchiveOverlayMutation<TValue>): void {
			overlay = applyArchiveOverlayMutation(overlay, mutation);
		},

		async getPage(leafIndex: number, { continuesHeld = false } = {}): Promise<VerifiedArchivePageViewResult<TValue>> {
			if (activePin === null) {
				return Object.freeze({
					ok: false,
					code: "ARCHIVE_NOT_BOOTSTRAPPED",
					detail: "archive pager has not accepted a certified cold-join pin",
				});
			}
			if (!isSafeNonNegativeInt(leafIndex)) {
				return Object.freeze({
					ok: false,
					code: "ARCHIVE_PROOF_INVALID",
					detail: "leafIndex must be a non-negative safe integer",
				});
			}
			const pinSnapshot = activePin;
			const hit = held.cached.get(leafIndex);
			if (hit !== undefined) {
				if (continuesHeld && !held.connect(hit, pinSnapshot)) return ROOT_NOT_EXTENDED;
				const cached = hit.page;
				// LRU touch: move to MRU position without network fetch.
				held.touch(leafIndex, hit);
				cacheHits++;
				return Object.freeze({
					ok: true,
					fromCache: true,
					page: cached,
					items: resolveArchivedPageWithOverlay({ page: cached, overlay, extract: options.extract }),
				});
			}

			totalRequests++;
			const fetched = await fetchVerifiedArchivePage({
				pin: pinSnapshot,
				leafIndex,
				source: options.source,
				limits: options.limits,
			});
			if (!fetched.ok) {
				if (fetched.code === "ARCHIVE_PROOF_INVALID") rejectedBadPages++;
				return fetched;
			}

			// Verify pin did not change concurrently during async fetch before admitting to cache.
			if (activePin === null || activePin.archiveIndexRoot !== pinSnapshot.archiveIndexRoot) {
				return Object.freeze({
					ok: false,
					code: "ARCHIVE_PROOF_INVALID",
					detail: "certified archive root changed while fetching page",
				});
			}

			downloadedPages++;
			transferredBytes += fetched.page.transferredBytes;
			if (continuesHeld && !held.connect(fetched, pinSnapshot)) return ROOT_NOT_EXTENDED;
			held.insert(leafIndex, { page: fetched.page, prefix: fetched.prefix });

			return Object.freeze({
				ok: true,
				fromCache: false,
				page: fetched.page,
				items: resolveArchivedPageWithOverlay({ page: fetched.page, overlay, extract: options.extract }),
			});
		},

		heldItems(): ReadonlyMap<number, readonly ResolvedArchivedItem<TValue>[]> {
			return new Map(
				held
					.all()
					.map((page) => [page.leafIndex, resolveArchivedPageWithOverlay({ page, overlay, extract: options.extract })])
			);
		},

		inspect(): VerifiedArchivePagerStats {
			return Object.freeze({
				bootstrapped: activePin !== null,
				pin: activePin,
				floor,
				cachedPageCount: held.cached.size,
				cachedLeafIndices: Object.freeze([...held.cached.keys()]),
				carriedLeafIndices: Object.freeze([...(held.carried?.pages.keys() ?? [])]),
				maxCachePages: options.maxCachePages,
				totalRequests,
				downloadedPages,
				cacheHits,
				rejectedBadPages,
				transferredBytes,
			});
		},
	});
}
