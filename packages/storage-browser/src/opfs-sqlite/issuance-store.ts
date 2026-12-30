import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import {
	applySettlementPlanEffect,
	applySettlementPlanEffects,
	assertDurableIssueBatchEffects,
	assertDurableIssueScope,
	assertSettlementPlanProgressTransition,
	captureDurableIssueBatchInput,
	captureSettlementPlanWriteInput,
	cloneDurableIssueCommit,
	cloneSettlementPlan,
	compareDurableIssuanceCompoundKeys,
	copyAndValidateDurableIssueBatch,
	copyAndValidateDurableIssueCommit,
	copyDurableIssuanceBytes,
	copyDurableIssueScope,
	copySettlementPlan,
	copySettlementPlanEffect,
	createDurableIssuanceFailure,
	DEFAULT_DURABLE_ISSUANCE_PAGE_LIMIT,
	type DurableBuildAndSign,
	type DurableBuildAndSignBatch,
	DurableIssuanceInvalidArgumentError,
	type DurableIssuanceOutboxRecord,
	type DurableIssuanceStore,
	durableIssueBatchFirstSequence,
	type DurableIssueBatchInput,
	type DurableIssueBatchSignContext,
	type DurableIssueCommit,
	type DurableIssueScope,
	type DurableLineage,
	durableLineageAfterBatch,
	type DurableOutboxPageInput,
	type DurableOutboxPublicationTransitionInput,
	durablePreimageMatchesScopeAndSequence,
	type DurableUnsignedBatchIntent,
	type DurableUnsignedVertexSignAdmission,
	isClosedDurableIssuanceRecord,
	isValidDurableAuthorSequence,
	isValidDurableScopeField,
	MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT,
	type SettlementPlan,
	settlementReplacementLastLogicalTime,
} from "@ts-drp/issuance-store";
import {
	advanceIssuanceRetirementControl,
	assertIssuanceInheritedTargetPruningAllowed,
	assertIssuanceRetirementPlanAllowed,
	assertIssuanceRetirementPreparationRows,
	assertIssuanceRetirementPruningAllowed,
	assertSettlementExpiryPublicationExclusive,
	bindDurableIssuancePruningMaintenance,
	bindDurableIssuanceSequenceBlocks,
	CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND,
	captureDurableIssuancePruningInput,
	captureDurableIssuanceRecoveryCensusInput,
	captureDurableIssuanceRestoredLineageFastForwardInput,
	captureIssuanceNativeSignContext,
	captureIssuanceNativeSignInput,
	captureIssuancePendingUnsignedIntent,
	captureIssuanceRetirementObject,
	captureIssuanceRetirementPreparation,
	captureReserveBlockInput,
	createDurableIssuancePruningReceipt,
	createDurableIssuancePruningState,
	createDurableIssuanceRecordPrunedError,
	createDurableIssuanceRestoredLineageFastForwardReceipt,
	createIssuanceRetirementControlRead,
	decodeIssuanceRetirementControl,
	durableIssuanceAddressIsPruned,
	type DurableIssuanceAdoptIssuedInput,
	type DurableIssuanceAdoptIssuedResult,
	type DurableIssuanceFlushIssuedInput,
	type DurableIssuanceGapAndReserveInput,
	type DurableIssuanceGapAndReserveResult,
	type DurableIssuanceGapRange,
	durableIssuanceLineageConsumed,
	durableIssuanceLineagesEqual,
	type DurableIssuancePendingUnsignedIntent,
	type DurableIssuancePruningReceipt,
	type DurableIssuancePruningState,
	type DurableIssuanceRecoveryCensus,
	type DurableIssuanceRecoveryCensusCurrentProbe,
	type DurableIssuanceRecoveryCensusInput,
	type DurableIssuanceRecoveryCensusReader,
	type DurableIssuanceReserveBlockInput,
	type DurableIssuanceReservedBlock,
	type DurableIssuanceRestoredLineageFastForwardReceipt,
	type DurableIssuanceRetirementControl,
	type DurableIssuanceRetirementControlRead,
	type DurableIssuanceSequenceBlockCapability,
	type DurableIssuanceSequenceBlockState,
	type DurableIssuanceSignFromBlockInput,
	encodeIssuanceRetirementControl,
	findCoveringGapRange,
	ISSUANCE_RETIREMENT_LIMITS,
	issuanceLegacySettlementPlanEntriesJson,
	issuanceRetirementAllows,
	issuanceRetirementBytesEqual,
	issuanceRetirementCommitRows,
	issuanceRetirementFloor,
	issuanceRetirementHex,
	issuanceRetirementImage,
	issuanceRetirementPreparationWithPlanRewrite,
	issuanceRetirementRefusal,
	type IssuanceRetirementRows,
	issuanceRetirementTransitionPlanBefore,
	issuanceRetirementTransitionRows,
	issuanceUnsignedOwnMaterialByteLength,
	joinIssuanceNativeSign,
	SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES,
	SEQUENCE_BLOCK_DEFAULT_SIZE,
	SEQUENCE_BLOCK_GAP_ROW_CHARGE_BYTES,
	SEQUENCE_BLOCK_MAX_ROW_BYTES,
	SEQUENCE_BLOCK_MAX_SIZE,
	SEQUENCE_BLOCK_MAX_UNSAVED_ROWS,
	SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES,
	SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES,
	sequenceBlockCapacityChargeBytes,
	settlementEntryIsAuthenticatedExpiry,
	settlementPlanPermitsAuthenticatedPruning,
} from "@ts-drp/issuance-store/maintenance";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	type RoomRetentionSelection,
} from "@ts-drp/storage/room-head";

import { bytesToHex, randomHex, type SqliteSyncDb, syncPromise } from "./engine.js";
import {
	acquireOpfsRoomSession,
	OPFS_ROOM_TABLES,
	type OpfsRetirementTransaction,
	type OpfsRoomDatabaseSession,
	registerOpfsIssuanceCoordinatorParticipant,
} from "./room-database.js";
import type { NativeReadReservationPort } from "../internal/native-read-reservation.js";
import {
	chargeRetentionRow,
	RETENTION_ABSENT_BASE,
	retentionStale,
	retentionValueDigest,
	type RoomRetentionSectionDraft,
	type RoomRetentionTarget,
} from "../internal/room-retention.js";

const SEQUENCE_BLOCK_FORMAT_VERSION = 4 as const;

interface NativeLineage extends DurableLineage {
	readonly present: boolean;
	readonly prunedThroughAuthorSequence: number | null;
	readonly pendingUnsigned?: DurableIssuancePendingUnsignedIntent;
}

interface NativeIssuedRow extends DurableIssueScope {
	readonly authorSequence: number;
	readonly canonicalPreimageBytes: Uint8Array;
	readonly digest: Uint8Array;
	readonly signature: Uint8Array;
}

interface NativeOutboxRow extends DurableIssueScope {
	readonly authorSequence: number;
	readonly digest: Uint8Array;
	readonly publishState: "pending" | "published";
}

interface StoredSequenceBlockLineage {
	readonly issuedThrough: number;
	readonly reservedCapacityBytes: number;
	readonly reservedMaxRowBytes: number;
	readonly strictOnly: boolean;
}

interface StoredSequenceBlockGap extends DurableIssuanceGapRange {
	readonly maxRowBytes: number;
}

interface ActiveInMemoryBlock {
	cursor: number;
	readonly from: number;
	readonly maxRowBytes: number;
	readonly reservedBytes: number;
	readonly scope: DurableIssueScope;
	readonly to: number;
	readonly unsaved: DurableIssueCommit[];
}

function invalid(message: string): DurableIssuanceInvalidArgumentError {
	return new DurableIssuanceInvalidArgumentError(message);
}

function failure(
	code:
		| "ISSUANCE_EXHAUSTED"
		| "ISSUANCE_COMMIT_INVALID"
		| "ISSUANCE_RETRY_REQUIRED"
		| "ISSUANCE_STORE_CLOSED"
		| "ISSUANCE_UNSUPPORTED_SCHEMA"
		| "ISSUANCE_DURABILITY_UNAVAILABLE"
		| "ISSUANCE_SUBSTRATE_FAILURE"
		| "ISSUANCE_RECOVERY_CORRUPT"
		| "ISSUANCE_RECORD_PRUNED",
	message: string
): ReturnType<typeof createDurableIssuanceFailure> {
	return createDurableIssuanceFailure(code, message);
}

async function verifyOpfsAdoptedVertex(
	canonicalPreimageBytes: Uint8Array,
	digest: Uint8Array,
	signature: Uint8Array,
	scope: DurableIssueScope,
	authorSequence: number,
	expectedAnchor: string,
	authorPublicKey: Uint8Array
): Promise<boolean> {
	const computedDigest = hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes);
	if (computedDigest.byteLength !== digest.byteLength || !bytesEqual(computedDigest, digest)) {
		return false;
	}
	let decoded: unknown;
	try {
		decoded = decodeCanonical(canonicalPreimageBytes);
		const reencoded = encodeCanonical(decoded);
		if (reencoded.byteLength !== canonicalPreimageBytes.byteLength || !bytesEqual(reencoded, canonicalPreimageBytes)) {
			return false;
		}
	} catch {
		return false;
	}
	if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return false;
	const rec = decoded as Record<string, unknown>;
	if (
		rec.kind !== "drp-vertex" ||
		rec.protocolMajor !== 3 ||
		rec.objectId !== scope.objectId ||
		rec.author !== scope.author ||
		rec.authorSequence !== authorSequence ||
		rec.anchor !== expectedAnchor ||
		typeof rec.epoch !== "number" ||
		!Number.isSafeInteger(rec.epoch) ||
		rec.epoch < 0 ||
		typeof rec.logicalTime !== "number" ||
		!Number.isSafeInteger(rec.logicalTime) ||
		rec.logicalTime < 0 ||
		!Array.isArray(rec.dependencies) ||
		rec.dependencies.length === 0 ||
		rec.dependencies.some((dep) => typeof dep !== "string" || !/^[0-9a-f]{64}$/u.test(dep)) ||
		typeof rec.operation !== "object" ||
		rec.operation === null ||
		Array.isArray(rec.operation)
	) {
		return false;
	}
	try {
		const keyBytes = new Uint8Array(authorPublicKey);
		const sigBytes = new Uint8Array(signature);
		const msgBytes = new Uint8Array(computedDigest);
		const key = await globalThis.crypto.subtle.importKey("raw", keyBytes, { name: "Ed25519" }, false, ["verify"]);
		return await globalThis.crypto.subtle.verify("Ed25519", key, sigBytes, msgBytes);
	} catch {
		return false;
	}
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i++) {
	BASE64_DECODE[BASE64_ALPHABET.charCodeAt(i)] = i;
}

function bytesToBase64(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const b0 = bytes[i] ?? 0;
		const b1 = bytes[i + 1] ?? 0;
		const b2 = bytes[i + 2] ?? 0;
		out += BASE64_ALPHABET.charAt((b0 >> 2) & 0x3f);
		out += BASE64_ALPHABET.charAt(((b0 & 0x03) << 4) | ((b1 >> 4) & 0x0f));
		out += i + 1 < bytes.length ? BASE64_ALPHABET.charAt(((b1 & 0x0f) << 2) | ((b2 >> 6) & 0x03)) : "=";
		out += i + 2 < bytes.length ? BASE64_ALPHABET.charAt(b2 & 0x3f) : "=";
	}
	return out;
}

function base64ToBytes(encoded: string): Uint8Array | undefined {
	if (encoded.length % 4 !== 0) return undefined;
	let padding = 0;
	if (encoded.endsWith("==")) padding = 2;
	else if (encoded.endsWith("=")) padding = 1;
	const outLen = (encoded.length / 4) * 3 - padding;
	const out = new Uint8Array(outLen);
	let o = 0;
	for (let i = 0; i < encoded.length; i += 4) {
		const c0 = encoded.charCodeAt(i);
		const c1 = encoded.charCodeAt(i + 1);
		const c2 = encoded.charCodeAt(i + 2);
		const c3 = encoded.charCodeAt(i + 3);
		if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return undefined;
		const v0 = BASE64_DECODE[c0] ?? -1;
		const v1 = BASE64_DECODE[c1] ?? -1;
		const v2 = c2 === 61 ? 0 : (BASE64_DECODE[c2] ?? -1);
		const v3 = c3 === 61 ? 0 : (BASE64_DECODE[c3] ?? -1);
		if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return undefined;
		out[o++] = (v0 << 2) | (v1 >> 4);
		if (o < outLen) out[o++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
		if (o < outLen) out[o++] = ((v2 & 0x03) << 6) | v3;
	}
	return out;
}

function settlementPlanEntriesJson(plan: SettlementPlan): string {
	if (
		plan.sourceContexts !== undefined ||
		plan.handBacks !== undefined ||
		plan.memberFrontier !== undefined ||
		plan.completedSourceCustody !== undefined ||
		plan.reissueOrigins !== undefined ||
		plan.sourceAuthorities !== undefined ||
		plan.entries.some((entry) => entry.handedBack !== undefined)
	) {
		return JSON.stringify({
			kind: CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND,
			bytes: bytesToBase64(
				encodeCanonical(plan, {
					maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
					maxDepth: 12,
					maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
				})
			),
		});
	}
	return issuanceLegacySettlementPlanEntriesJson(plan);
}

function decodeSettlementPlanRow(raw: unknown, scope: DurableIssueScope): SettlementPlan | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const objectId = Reflect.get(raw, "object_id");
	const author = Reflect.get(raw, "author");
	const revision = Reflect.get(raw, "revision");
	const fenceSequence = Reflect.get(raw, "fence_sequence");
	const entriesJson = Reflect.get(raw, "entries_json");
	if (objectId !== scope.objectId || author !== scope.author || typeof entriesJson !== "string") return undefined;
	try {
		const decoded: unknown = JSON.parse(entriesJson);
		if (
			isClosedDurableIssuanceRecord(decoded, ["kind", "bytes"]) &&
			decoded.kind === CANONICAL_SETTLEMENT_PLAN_STORAGE_KIND
		) {
			if (
				typeof decoded.bytes !== "string" ||
				decoded.bytes.length > Math.ceil(ISSUANCE_RETIREMENT_LIMITS.maxBytes / 3) * 4
			) {
				return undefined;
			}
			const bytes = base64ToBytes(decoded.bytes);
			if (
				bytes === undefined ||
				bytesToBase64(bytes) !== decoded.bytes ||
				bytes.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes
			) {
				return undefined;
			}
			const plan = copySettlementPlan(decodeCanonical(bytes), scope);
			return plan !== undefined && plan.revision === revision && plan.fenceSequence === fenceSequence
				? plan
				: undefined;
		}
		if (!Array.isArray(decoded)) return undefined;
		const entries = decoded.map((entry) => {
			if (typeof entry !== "object" || entry === null) return entry;
			const sourceDigest = Reflect.get(entry, "sourceDigest");
			if (
				!Array.isArray(sourceDigest) ||
				sourceDigest.length === 0 ||
				sourceDigest.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
			) {
				return entry;
			}
			const inheritance = Reflect.get(entry, "inheritance");
			let decodedInheritance: unknown;
			if (inheritance !== undefined) {
				if (typeof inheritance !== "object" || inheritance === null) return entry;
				const targetVertexDigest = Reflect.get(inheritance, "targetVertexDigest");
				if (
					!Array.isArray(targetVertexDigest) ||
					targetVertexDigest.length !== 32 ||
					targetVertexDigest.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
				) {
					return entry;
				}
				decodedInheritance = { ...inheritance, targetVertexDigest: Uint8Array.from(targetVertexDigest as number[]) };
			}
			const transformRefusal = Reflect.get(entry, "transformRefusal");
			let decodedRefusal: unknown;
			if (transformRefusal !== undefined) {
				if (typeof transformRefusal !== "object" || transformRefusal === null) return entry;
				const proposed = Reflect.get(transformRefusal, "proposedIntentDigest");
				if (
					!Array.isArray(proposed) ||
					proposed.length !== 32 ||
					proposed.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
				) {
					return entry;
				}
				decodedRefusal = { ...transformRefusal, proposedIntentDigest: Uint8Array.from(proposed as number[]) };
			}
			const replacementProgress = Reflect.get(entry, "replacementProgress");
			if (replacementProgress !== undefined) {
				if (typeof replacementProgress !== "object" || replacementProgress === null) return entry;
				const intentDigest = Reflect.get(replacementProgress, "intentDigest");
				if (
					!Array.isArray(intentDigest) ||
					intentDigest.length !== 32 ||
					intentDigest.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)
				) {
					return entry;
				}
				return {
					...entry,
					...(inheritance === undefined ? {} : { inheritance: decodedInheritance }),
					...(transformRefusal === undefined ? {} : { transformRefusal: decodedRefusal }),
					replacementProgress: {
						...replacementProgress,
						intentDigest: Uint8Array.from(intentDigest as number[]),
					},
					sourceDigest: Uint8Array.from(sourceDigest as number[]),
				};
			}
			return {
				...entry,
				...(inheritance === undefined ? {} : { inheritance: decodedInheritance }),
				...(transformRefusal === undefined ? {} : { transformRefusal: decodedRefusal }),
				sourceDigest: Uint8Array.from(sourceDigest as number[]),
			};
		});
		return copySettlementPlan({ entries, fenceSequence, revision, scope }, scope);
	} catch {
		return undefined;
	}
}

function decodePendingUnsigned(
	raw: unknown,
	scope: DurableIssueScope
): DurableIssuancePendingUnsignedIntent | undefined {
	if (raw === null || raw === undefined) return undefined;
	if (!(raw instanceof Uint8Array) || raw.byteLength === 0) return undefined;
	try {
		return captureIssuancePendingUnsignedIntent(decodeCanonical(raw), scope);
	} catch {
		return undefined;
	}
}

function readNativeLineage(db: SqliteSyncDb, scope: DurableIssueScope): NativeLineage {
	const t = OPFS_ROOM_TABLES.issuance;
	const row = db
		.prepare(
			`SELECT next, exhausted, pruned_through_author_sequence, pending_unsigned FROM ${t.lineages} WHERE object_id=? AND author=?`
		)
		.get(scope.objectId, scope.author);
	if (row === undefined) {
		return { next: 0, exhausted: false, present: false, prunedThroughAuthorSequence: null };
	}
	const next = row.next;
	const exhausted = row.exhausted;
	const pruned = row.pruned_through_author_sequence;
	if (
		!isValidDurableAuthorSequence(next) ||
		(exhausted !== 0 && exhausted !== 1) ||
		(pruned !== null && pruned !== undefined && !isValidDurableAuthorSequence(pruned))
	) {
		throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored issuance lineage is malformed");
	}
	const pendingUnsigned =
		row.pending_unsigned === null || row.pending_unsigned === undefined
			? undefined
			: decodePendingUnsigned(row.pending_unsigned, scope);
	if (row.pending_unsigned !== null && row.pending_unsigned !== undefined && pendingUnsigned === undefined) {
		throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored pending_unsigned metadata is malformed");
	}
	return {
		next,
		exhausted: exhausted === 1,
		present: true,
		prunedThroughAuthorSequence: typeof pruned === "number" ? pruned : null,
		...(pendingUnsigned === undefined ? {} : { pendingUnsigned }),
	};
}

interface ValidatedIssuedRowCacheEntry {
	readonly preimage: Uint8Array;
	readonly digest: Uint8Array;
	readonly signature: Uint8Array;
	readonly row: NativeIssuedRow;
}

interface ValidatedIssuedRowCache {
	readonly entries: Map<string, ValidatedIssuedRowCacheEntry>;
	bytes: number;
}

const ISSUED_ROW_CACHE_MAX_ENTRIES = 4_096;
const ISSUED_ROW_CACHE_MAX_BYTES = 2_097_152;

const sessionIssuedRowCaches = new WeakMap<SqliteSyncDb, ValidatedIssuedRowCache>();

function getSessionIssuedRowCache(db: SqliteSyncDb): ValidatedIssuedRowCache {
	let cache = sessionIssuedRowCaches.get(db);
	if (cache === undefined) {
		cache = { entries: new Map<string, ValidatedIssuedRowCacheEntry>(), bytes: 0 };
		sessionIssuedRowCaches.set(db, cache);
	}
	return cache;
}

function clearSessionIssuedRowCache(cache: ValidatedIssuedRowCache): void {
	cache.entries.clear();
	cache.bytes = 0;
}

function cloneIssuanceRetirementRows(rows: IssuanceRetirementRows): IssuanceRetirementRows {
	return Object.freeze({
		lineages: Object.freeze(
			rows.lineages.map((l) => {
				if (l.pendingUnsigned === undefined) return Object.freeze({ ...l });
				const clonedPlanEffect =
					l.pendingUnsigned.planEffect === undefined
						? undefined
						: copySettlementPlanEffect(l.pendingUnsigned.planEffect);
				return Object.freeze({
					...l,
					pendingUnsigned: Object.freeze({
						...l.pendingUnsigned,
						canonicalPreimageBytes: new Uint8Array(l.pendingUnsigned.canonicalPreimageBytes),
						digest: new Uint8Array(l.pendingUnsigned.digest),
						...(clonedPlanEffect === undefined ? {} : { planEffect: clonedPlanEffect }),
						...(l.pendingUnsigned.exactCanonicalPlanBytes === undefined
							? {}
							: { exactCanonicalPlanBytes: new Uint8Array(l.pendingUnsigned.exactCanonicalPlanBytes) }),
						...(l.pendingUnsigned.followingIntents === undefined
							? {}
							: {
									followingIntents: Object.freeze(
										l.pendingUnsigned.followingIntents.map((f) => {
											const clonedFollowingEffect =
												f.planEffect === undefined ? undefined : copySettlementPlanEffect(f.planEffect);
											return Object.freeze({
												...f,
												canonicalPreimageBytes: new Uint8Array(f.canonicalPreimageBytes),
												digest: new Uint8Array(f.digest),
												...(clonedFollowingEffect === undefined ? {} : { planEffect: clonedFollowingEffect }),
											});
										})
									),
								}),
					}),
				});
			})
		),
		issued: Object.freeze(
			rows.issued.map((r) =>
				Object.freeze({
					...r,
					canonicalPreimageBytes: new Uint8Array(r.canonicalPreimageBytes),
					digest: new Uint8Array(r.digest),
					signature: new Uint8Array(r.signature),
				})
			)
		),
		outbox: Object.freeze(
			rows.outbox.map((o) =>
				Object.freeze({
					...o,
					digest: new Uint8Array(o.digest),
				})
			)
		),
		plans: Object.freeze(rows.plans.map((p) => cloneSettlementPlan(p))),
	});
}

function copyIssuedRow(raw: unknown, cache?: ValidatedIssuedRowCache): NativeIssuedRow | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const objectId = Reflect.get(raw, "object_id");
	const author = Reflect.get(raw, "author");
	const authorSequence = Reflect.get(raw, "author_sequence");
	const rawPreimage = Reflect.get(raw, "canonical_preimage");
	const rawDigest = Reflect.get(raw, "digest");
	const rawSignature = Reflect.get(raw, "signature");
	if (
		!isValidDurableScopeField(objectId) ||
		!isValidDurableScopeField(author) ||
		!isValidDurableAuthorSequence(authorSequence)
	) {
		return undefined;
	}
	const cacheKey = JSON.stringify([objectId, author, authorSequence]);
	if (
		cache !== undefined &&
		rawPreimage instanceof Uint8Array &&
		rawDigest instanceof Uint8Array &&
		rawSignature instanceof Uint8Array
	) {
		const cached = cache.entries.get(cacheKey);
		if (
			cached !== undefined &&
			bytesEqual(cached.preimage, rawPreimage) &&
			bytesEqual(cached.digest, rawDigest) &&
			bytesEqual(cached.signature, rawSignature)
		) {
			return cached.row;
		}
	}
	const canonicalPreimageBytes = copyDurableIssuanceBytes(rawPreimage);
	const digest = copyDurableIssuanceBytes(rawDigest);
	const signature = copyDurableIssuanceBytes(rawSignature);
	if (
		canonicalPreimageBytes === undefined ||
		digest === undefined ||
		signature === undefined ||
		!durablePreimageMatchesScopeAndSequence(canonicalPreimageBytes, { author, objectId }, authorSequence)
	) {
		return undefined;
	}
	const row: NativeIssuedRow = Object.freeze({
		author,
		authorSequence,
		canonicalPreimageBytes,
		digest,
		objectId,
		signature,
	});
	if (cache !== undefined) {
		const rowBytes = canonicalPreimageBytes.byteLength + digest.byteLength + signature.byteLength + 128;
		if (rowBytes <= ISSUED_ROW_CACHE_MAX_BYTES) {
			const prev = cache.entries.get(cacheKey);
			if (prev !== undefined) {
				cache.bytes = Math.max(
					0,
					cache.bytes - (prev.preimage.byteLength + prev.digest.byteLength + prev.signature.byteLength + 128)
				);
			}
			if (cache.entries.size >= ISSUED_ROW_CACHE_MAX_ENTRIES || cache.bytes + rowBytes > ISSUED_ROW_CACHE_MAX_BYTES) {
				clearSessionIssuedRowCache(cache);
			}
			cache.entries.set(cacheKey, {
				preimage: canonicalPreimageBytes,
				digest,
				signature,
				row,
			});
			cache.bytes += rowBytes;
		}
	}
	return row;
}

function copyOutboxRow(raw: unknown): NativeOutboxRow | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const objectId = Reflect.get(raw, "object_id");
	const author = Reflect.get(raw, "author");
	const authorSequence = Reflect.get(raw, "author_sequence");
	const digest = copyDurableIssuanceBytes(Reflect.get(raw, "digest"));
	const publishState = Reflect.get(raw, "publish_state");
	if (
		!isValidDurableScopeField(objectId) ||
		!isValidDurableScopeField(author) ||
		!isValidDurableAuthorSequence(authorSequence) ||
		digest === undefined ||
		(publishState !== "pending" && publishState !== "published")
	) {
		return undefined;
	}
	return { author, authorSequence, digest, objectId, publishState };
}

function issuedCommitFromRow(row: NativeIssuedRow): DurableIssueCommit {
	const scope = { author: row.author, objectId: row.objectId };
	const envelope = {
		canonicalPreimageBytes: new Uint8Array(row.canonicalPreimageBytes),
		digest: new Uint8Array(row.digest),
		signature: new Uint8Array(row.signature),
	};
	return cloneDurableIssueCommit({
		authorSequence: row.authorSequence,
		envelope,
		issuedRecord: { authorSequence: row.authorSequence, envelope, scope },
		outboxEntry: { authorSequence: row.authorSequence, envelope, scope },
	});
}

function readSettlementPlanInTx(db: SqliteSyncDb, scope: DurableIssueScope): SettlementPlan | null {
	const t = OPFS_ROOM_TABLES.issuance;
	const raw = db
		.prepare(
			`SELECT object_id, author, revision, fence_sequence, entries_json FROM ${t.settlementPlans} WHERE object_id=? AND author=?`
		)
		.get(scope.objectId, scope.author);
	if (raw === undefined) return null;
	const decoded = decodeSettlementPlanRow(raw, scope);
	if (decoded === undefined) {
		throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored settlement plan is malformed");
	}
	return decoded;
}

function readSequenceBlockLineageInTx(db: SqliteSyncDb, scope: DurableIssueScope): StoredSequenceBlockLineage | null {
	const t = OPFS_ROOM_TABLES.issuance;
	const row = db
		.prepare(
			`SELECT issued_through, reserved_max_row_bytes, reserved_capacity_bytes, strict_only FROM ${t.sequenceBlockLineages} WHERE object_id=? AND author=?`
		)
		.get(scope.objectId, scope.author);
	if (row === undefined) return null;
	if (
		!isValidDurableAuthorSequence(row.issued_through) ||
		typeof row.reserved_max_row_bytes !== "number" ||
		!Number.isSafeInteger(row.reserved_max_row_bytes) ||
		row.reserved_max_row_bytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
		row.reserved_max_row_bytes > SEQUENCE_BLOCK_MAX_ROW_BYTES ||
		typeof row.reserved_capacity_bytes !== "number" ||
		!Number.isSafeInteger(row.reserved_capacity_bytes) ||
		row.reserved_capacity_bytes < 0 ||
		(row.strict_only !== 0 && row.strict_only !== 1)
	) {
		throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored sequence-block lineage is malformed");
	}
	return {
		issuedThrough: row.issued_through,
		reservedCapacityBytes: row.reserved_capacity_bytes,
		reservedMaxRowBytes: row.reserved_max_row_bytes,
		strictOnly: row.strict_only === 1,
	};
}

function readSequenceBlockGapsInTx(db: SqliteSyncDb, scope: DurableIssueScope): readonly StoredSequenceBlockGap[] {
	const t = OPFS_ROOM_TABLES.issuance;
	const rows = db
		.prepare(
			`SELECT gap_from, gap_to, gap_sequence, max_row_bytes FROM ${t.sequenceBlockGaps} WHERE object_id=? AND author=? ORDER BY gap_from`
		)
		.all(scope.objectId, scope.author);
	const out: StoredSequenceBlockGap[] = [];
	for (const row of rows) {
		if (
			!isValidDurableAuthorSequence(row.gap_from) ||
			!isValidDurableAuthorSequence(row.gap_to) ||
			!isValidDurableAuthorSequence(row.gap_sequence) ||
			row.gap_from >= row.gap_to ||
			row.gap_to > row.gap_sequence ||
			typeof row.max_row_bytes !== "number" ||
			!Number.isSafeInteger(row.max_row_bytes) ||
			row.max_row_bytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
			row.max_row_bytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
		) {
			throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored sequence-block gap is malformed");
		}
		out.push(
			Object.freeze({
				from: row.gap_from,
				to: row.gap_to,
				gapSequence: row.gap_sequence,
				maxRowBytes: row.max_row_bytes,
			})
		);
	}
	return out;
}

function readRetirementControlRecordInTx(
	db: SqliteSyncDb,
	objectId: string
): Readonly<{ control: DurableIssuanceRetirementControl; bytes: Uint8Array }> | null {
	const t = OPFS_ROOM_TABLES.issuance;
	const row = db.prepare(`SELECT record FROM ${t.retirementControls} WHERE object_id=?`).get(objectId);
	if (row === undefined) return null;
	if (!(row.record instanceof Uint8Array) || row.record.byteLength > ISSUANCE_RETIREMENT_LIMITS.maxBytes) {
		throw issuanceRetirementRefusal("issuance retirement control malformed or exceeds bound");
	}
	const bytes = new Uint8Array(row.record);
	const control = decodeIssuanceRetirementControl(bytes);
	return { control, bytes };
}

function issuanceControlBirth(objectId: string): DurableIssuanceRetirementControl {
	return {
		kind: "v3-issuance-retirement-control-1",
		objectId,
		incarnation: issuanceRetirementHex(globalThis.crypto.getRandomValues(new Uint8Array(32))),
		revision: 0,
		sequence: 0,
		active: null,
		completed: null,
	};
}

function bumpRetirementControlRevisionInTx(db: SqliteSyncDb, objectId: string): void {
	const t = OPFS_ROOM_TABLES.issuance;
	const existing = readRetirementControlRecordInTx(db, objectId);
	if (existing === null) return;
	const next = advanceIssuanceRetirementControl(existing.control);
	db.prepare(`UPDATE ${t.retirementControls} SET record=? WHERE object_id=?`).run(
		encodeIssuanceRetirementControl(next),
		objectId
	);
}

function assertIssuanceRetirementRecordAllowed(
	db: SqliteSyncDb,
	scope: DurableIssueScope,
	authorSequence: number,
	preimage: Uint8Array,
	digest: Uint8Array
): void {
	const rec = readRetirementControlRecordInTx(db, scope.objectId);
	if (rec === null) return;
	if (!issuanceRetirementAllows(rec.control, scope, authorSequence, preimage, digest)) {
		throw issuanceRetirementRefusal("issuance retirement fence");
	}
}

function readRetirementRowsInTx(
	db: SqliteSyncDb,
	objectId: string,
	limits?: Readonly<{ readonly maxRows: number; readonly maxBytes: number }>,
	cacheOptions?: Readonly<{
		readonly issuedCache?: ValidatedIssuedRowCache;
		getCachedPlan?(scope: DurableIssueScope): SettlementPlan | null | undefined;
		readonly statsOut?: { rowCount: number; approxBytes: number };
	}>
): IssuanceRetirementRows {
	const t = OPFS_ROOM_TABLES.issuance;
	const maxRows = limits?.maxRows;
	const maxBytes = limits?.maxBytes;
	let preTotalBytes = 0;
	if (limits !== undefined) {
		let preCount = 0;
		for (const tbl of [t.lineages, t.issuedRecords, t.outbox, t.settlementPlans] as const) {
			const n = db.prepare(`SELECT count(*) AS n FROM ${tbl} WHERE object_id=?`).get(objectId)?.n;
			if (typeof n !== "number") throw issuanceRetirementRefusal("issuance recovery census unreadable");
			preCount += n;
			if (preCount > limits.maxRows) {
				throw issuanceRetirementRefusal("issuance recovery census exceeds row entitlement");
			}
		}
		const preIssuedBytes = Number(
			db
				.prepare(
					`SELECT coalesce(sum(length(canonical_preimage)+length(digest)+length(signature)),0) AS n FROM ${t.issuedRecords} WHERE object_id=?`
				)
				.get(objectId)?.n ?? 0
		);
		const preOutboxBytes = Number(
			db.prepare(`SELECT coalesce(sum(length(digest)),0) AS n FROM ${t.outbox} WHERE object_id=?`).get(objectId)?.n ?? 0
		);
		const prePlanBytes = Number(
			db
				.prepare(
					`SELECT coalesce(sum(length(CAST(entries_json AS BLOB))),0) AS n FROM ${t.settlementPlans} WHERE object_id=?`
				)
				.get(objectId)?.n ?? 0
		);
		const prePendingBytes = Number(
			db
				.prepare(`SELECT coalesce(sum(length(pending_unsigned)),0) AS n FROM ${t.lineages} WHERE object_id=?`)
				.get(objectId)?.n ?? 0
		);
		preTotalBytes = preIssuedBytes + preOutboxBytes + prePlanBytes + prePendingBytes;
		if (preTotalBytes > limits.maxBytes) {
			throw issuanceRetirementRefusal("issuance recovery census exceeds byte entitlement");
		}
	}
	let rowCount = 0;
	let approxBytes = 0;
	const chargeRow = (bytes = 0): void => {
		rowCount++;
		approxBytes += bytes;
		if (maxRows !== undefined && rowCount > maxRows) {
			throw issuanceRetirementRefusal("issuance recovery census exceeds row entitlement");
		}
		if (maxBytes !== undefined && approxBytes > maxBytes) {
			throw issuanceRetirementRefusal("issuance recovery census exceeds byte entitlement");
		}
	};
	const remainingLimit = (): number | undefined =>
		maxRows === undefined ? undefined : Math.max(0, maxRows - rowCount) + 1;
	const linLim = remainingLimit();
	const lineageRows =
		linLim === undefined
			? db
					.prepare(
						`SELECT object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned FROM ${t.lineages} WHERE object_id=? ORDER BY author`
					)
					.all(objectId)
			: db
					.prepare(
						`SELECT object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned FROM ${t.lineages} WHERE object_id=? ORDER BY author LIMIT ?`
					)
					.all(objectId, linLim);
	const lineages: IssuanceRetirementRows["lineages"][number][] = [];
	for (const r of lineageRows) {
		chargeRow(r.pending_unsigned instanceof Uint8Array ? r.pending_unsigned.byteLength : 0);
		if (!isValidDurableScopeField(r.object_id) || !isValidDurableScopeField(r.author)) {
			throw failure("ISSUANCE_RECOVERY_CORRUPT", "lineage row key malformed");
		}
		const scope = { objectId: r.object_id, author: r.author };
		const next = r.next;
		const exhausted = r.exhausted;
		const pruned = r.pruned_through_author_sequence;
		if (!isValidDurableAuthorSequence(next) || (exhausted !== 0 && exhausted !== 1)) {
			throw failure("ISSUANCE_RECOVERY_CORRUPT", "lineage row malformed");
		}
		const pending =
			r.pending_unsigned === null || r.pending_unsigned === undefined
				? undefined
				: decodePendingUnsigned(r.pending_unsigned, scope);
		const prunedThrough = typeof pruned === "number" ? pruned : null;
		const sb = readSequenceBlockLineageInTx(db, scope);
		let gapCount = 0;
		if (sb !== null) {
			const gaps = readSequenceBlockGapsInTx(db, scope);
			const minSeq = prunedThrough === null ? 0 : prunedThrough + 1;
			for (const g of gaps) {
				const lo = Math.max(g.from, minSeq);
				const hi = Math.min(g.to, sb.issuedThrough);
				if (lo < hi) {
					const presentRow = db
						.prepare(
							`SELECT count(*) AS n FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence >= ? AND author_sequence < ?`
						)
						.get(scope.objectId, scope.author, lo, hi);
					const present = typeof presentRow?.n === "number" ? presentRow.n : 0;
					gapCount += hi - lo - present;
				}
			}
		}
		lineages.push({
			objectId: scope.objectId,
			author: scope.author,
			next,
			exhausted: exhausted === 1,
			prunedThroughAuthorSequence: prunedThrough,
			...(pending === undefined ? {} : { pendingUnsigned: pending }),
			...(sb === null ? {} : { sequenceBlockIssuedThrough: sb.issuedThrough }),
			...(gapCount === 0 ? {} : { sequenceBlockGapCount: gapCount }),
		});
	}

	const issLim = remainingLimit();
	const issuedRows =
		issLim === undefined
			? db
					.prepare(
						`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? ORDER BY author, author_sequence`
					)
					.all(objectId)
			: db
					.prepare(
						`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? ORDER BY author, author_sequence LIMIT ?`
					)
					.all(objectId, issLim);
	const issued: NativeIssuedRow[] = [];
	const issuedCache = cacheOptions?.issuedCache ?? getSessionIssuedRowCache(db);
	for (const r of issuedRows) {
		const parsed = copyIssuedRow(r, issuedCache);
		if (parsed === undefined) throw failure("ISSUANCE_RECOVERY_CORRUPT", "issued row malformed");
		chargeRow(parsed.canonicalPreimageBytes.byteLength + parsed.digest.byteLength + parsed.signature.byteLength);
		issued.push(parsed);
	}

	const outLim = remainingLimit();
	const outboxRows =
		outLim === undefined
			? db
					.prepare(
						`SELECT object_id, author, author_sequence, digest, publish_state FROM ${t.outbox} WHERE object_id=? ORDER BY author, author_sequence`
					)
					.all(objectId)
			: db
					.prepare(
						`SELECT object_id, author, author_sequence, digest, publish_state FROM ${t.outbox} WHERE object_id=? ORDER BY author, author_sequence LIMIT ?`
					)
					.all(objectId, outLim);
	const outbox: NativeOutboxRow[] = [];
	for (const r of outboxRows) {
		const parsed = copyOutboxRow(r);
		if (parsed === undefined) throw failure("ISSUANCE_RECOVERY_CORRUPT", "outbox row malformed");
		chargeRow(parsed.digest.byteLength);
		outbox.push(parsed);
	}

	const planLim = remainingLimit();
	const planRows =
		planLim === undefined
			? db
					.prepare(
						`SELECT object_id, author, revision, fence_sequence, entries_json FROM ${t.settlementPlans} WHERE object_id=? ORDER BY author`
					)
					.all(objectId)
			: db
					.prepare(
						`SELECT object_id, author, revision, fence_sequence, entries_json FROM ${t.settlementPlans} WHERE object_id=? ORDER BY author LIMIT ?`
					)
					.all(objectId, planLim);
	const plans: SettlementPlan[] = [];
	const getCachedPlan = cacheOptions?.getCachedPlan;
	for (const r of planRows) {
		chargeRow(typeof r.entries_json === "string" ? r.entries_json.length : 0);
		if (!isValidDurableScopeField(r.object_id) || !isValidDurableScopeField(r.author)) {
			throw failure("ISSUANCE_RECOVERY_CORRUPT", "plan row key malformed");
		}
		const planScope = { objectId: r.object_id, author: r.author };
		const cachedPlan = getCachedPlan?.(planScope);
		const decoded =
			cachedPlan !== undefined &&
			cachedPlan !== null &&
			cachedPlan.revision === r.revision &&
			cachedPlan.fenceSequence === r.fence_sequence
				? cachedPlan
				: decodeSettlementPlanRow(r, planScope);
		if (decoded === undefined) throw failure("ISSUANCE_RECOVERY_CORRUPT", "settlement plan row malformed");
		plans.push(decoded);
	}

	if (cacheOptions?.statsOut !== undefined) {
		cacheOptions.statsOut.rowCount = rowCount;
		cacheOptions.statsOut.approxBytes = Math.max(preTotalBytes, approxBytes);
	}

	return { lineages, issued, outbox, plans };
}

function readAllSettlementPlansInTx(
	db: SqliteSyncDb,
	objectId: string,
	getCachedPlan?: (scope: DurableIssueScope) => SettlementPlan | null | undefined
): SettlementPlan[] {
	const t = OPFS_ROOM_TABLES.issuance;
	const planRows = db
		.prepare(
			`SELECT object_id, author, revision, fence_sequence, entries_json FROM ${t.settlementPlans} WHERE object_id=? ORDER BY author`
		)
		.all(objectId);
	const plans: SettlementPlan[] = [];
	for (const r of planRows) {
		if (!isValidDurableScopeField(r.object_id) || !isValidDurableScopeField(r.author)) {
			throw failure("ISSUANCE_RECOVERY_CORRUPT", "plan row key malformed");
		}
		const planScope = { objectId: r.object_id, author: r.author };
		const cachedPlan = getCachedPlan?.(planScope);
		const decoded =
			cachedPlan !== undefined &&
			cachedPlan !== null &&
			cachedPlan.revision === r.revision &&
			cachedPlan.fenceSequence === r.fence_sequence
				? cachedPlan
				: decodeSettlementPlanRow(r, planScope);
		if (decoded === undefined) throw failure("ISSUANCE_RECOVERY_CORRUPT", "settlement plan row malformed");
		plans.push(decoded);
	}
	return plans;
}

function sequenceBlockScopeKey(scope: DurableIssueScope): string {
	return JSON.stringify([scope.objectId, scope.author]);
}

function computeObjectUsageInTx(
	db: SqliteSyncDb,
	objectId: string,
	excludeOpenTailScope?: DurableIssueScope
): Readonly<{ totalBytes: number; totalRows: number }> {
	const t = OPFS_ROOM_TABLES.issuance;
	let totalRows = 0;
	for (const tbl of [t.lineages, t.issuedRecords, t.outbox, t.settlementPlans] as const) {
		const n = db.prepare(`SELECT count(*) AS n FROM ${tbl} WHERE object_id=?`).get(objectId)?.n;
		if (typeof n !== "number") throw issuanceRetirementRefusal("issuance capacity census unreadable");
		totalRows += n;
	}
	const issuedBytes = Number(
		db
			.prepare(
				`SELECT coalesce(sum(length(canonical_preimage)+length(digest)+length(signature)),0) AS n FROM ${t.issuedRecords} WHERE object_id=?`
			)
			.get(objectId)?.n ?? 0
	);
	const planBytes = Number(
		db
			.prepare(
				`SELECT coalesce(sum(length(CAST(entries_json AS BLOB))),0) AS n FROM ${t.settlementPlans} WHERE object_id=?`
			)
			.get(objectId)?.n ?? 0
	);
	const pendingBytes = Number(
		db
			.prepare(`SELECT coalesce(sum(length(pending_unsigned)),0) AS n FROM ${t.lineages} WHERE object_id=?`)
			.get(objectId)?.n ?? 0
	);
	let totalBytes = issuedBytes + planBytes + pendingBytes;

	const openTails = db
		.prepare(
			`SELECT sb.author, sb.issued_through, sb.reserved_capacity_bytes, l.next FROM ${t.sequenceBlockLineages} sb JOIN ${t.lineages} l ON l.object_id=sb.object_id AND l.author=sb.author WHERE sb.object_id=?`
		)
		.all(objectId);
	for (const tail of openTails) {
		if (
			excludeOpenTailScope !== undefined &&
			excludeOpenTailScope.objectId === objectId &&
			excludeOpenTailScope.author === tail.author
		) {
			continue;
		}
		const rem = Math.max(0, Number(tail.next) - Number(tail.issued_through));
		if (rem > 0) {
			totalRows += rem * 2 + 2;
			totalBytes += Number(tail.reserved_capacity_bytes);
		}
	}

	const gaps = db
		.prepare(`SELECT author, gap_from, gap_to, max_row_bytes FROM ${t.sequenceBlockGaps} WHERE object_id=?`)
		.all(objectId);
	for (const gap of gaps) {
		const author = String(gap.author);
		const gapFrom = Number(gap.gap_from);
		const gapTo = Number(gap.gap_to);
		const adopted = Number(
			db
				.prepare(
					`SELECT count(*) AS n FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence >= ? AND author_sequence < ?`
				)
				.get(objectId, author, gapFrom, gapTo)?.n ?? 0
		);
		const unadopted = Math.max(0, gapTo - gapFrom - adopted);
		totalRows += unadopted * 2;
		totalBytes += unadopted * (Number(gap.max_row_bytes) + SEQUENCE_BLOCK_ROW_OVERHEAD_BYTES);
	}
	return { totalBytes, totalRows };
}

// ============================================================================
// Room Retirement / Retention Helpers (for room-retirement.ts)
// ============================================================================

const opfsIssuanceSessions = new WeakMap<
	object,
	Readonly<{
		session: OpfsRoomDatabaseSession;
		isClosed(): boolean;
		flushPendingMarks(): Promise<void>;
		flushPendingInTx(db: SqliteSyncDb): number;
		hasPendingMarks(): boolean;
	}>
>();

export function isOpfsRoomIssuanceStore(store: unknown, databaseName: string): boolean {
	if (typeof store !== "object" || store === null) return false;
	const entry = opfsIssuanceSessions.get(store);
	return entry !== undefined && entry.session.databaseName === databaseName && !entry.isClosed();
}

export async function acquireOpfsIssuanceRetirement(
	session: OpfsRoomDatabaseSession,
	input: Readonly<{ objectId: string }>,
	tx?: OpfsRetirementTransaction,
	store?: unknown
): Promise<DurableIssuanceRetirementControlRead> {
	const objectId = captureIssuanceRetirementObject(input);
	const t = OPFS_ROOM_TABLES.issuance;
	const storeEntry =
		store !== undefined && typeof store === "object" && store !== null ? opfsIssuanceSessions.get(store) : undefined;
	const assertStoreOpen = (): void => {
		if (storeEntry !== undefined && storeEntry.isClosed()) {
			throw new Error("STORE_CLOSED");
		}
	};
	assertStoreOpen();
	if (storeEntry !== undefined && storeEntry.hasPendingMarks()) {
		if (tx !== undefined) {
			await tx.runWrite(["issuance"], (db) => {
				storeEntry.flushPendingInTx(db);
			});
		} else {
			await storeEntry.flushPendingMarks();
		}
	}
	const runRead = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
		tx !== undefined ? tx.runRead(fn) : session.runRead(fn);
	const runWrite = <T>(fn: (db: SqliteSyncDb) => T): Promise<T> =>
		tx !== undefined ? tx.runWrite(["issuance"], fn) : session.runWrite(["issuance"], fn);

	// Read-first fast path: once the issuance retirement control record exists, acquiring
	// a control read performs zero SQLite writes / fsyncs.
	const existingSnapshot = await runRead((db) => {
		const existing = readRetirementControlRecordInTx(db, objectId);
		if (existing === null) return undefined;
		const rows = readRetirementRowsInTx(db, objectId);
		const image = issuanceRetirementImage(rows, objectId);
		return { control: existing.control, image, rows, expectedBytes: existing.bytes };
	});
	const snapshot =
		existingSnapshot ??
		(await runWrite((db) => {
			const existing = readRetirementControlRecordInTx(db, objectId);
			const rows = readRetirementRowsInTx(db, objectId);
			const image = issuanceRetirementImage(rows, objectId);
			let control = existing?.control ?? null;
			if (control === null) {
				control = issuanceControlBirth(objectId);
				db.prepare(`INSERT INTO ${t.retirementControls}(object_id, record) VALUES (?, ?)`).run(
					objectId,
					encodeIssuanceRetirementControl(control)
				);
			}
			return { control, image, rows, expectedBytes: encodeIssuanceRetirementControl(control) };
		}));
	const pinnedEpoch = tx?.captureTxEpoch();

	return createIssuanceRetirementControlRead(snapshot.control, snapshot.image, async (next, prep) => {
		assertStoreOpen();
		if (tx !== undefined && (pinnedEpoch === undefined || !tx.isTxEpochCurrent(pinnedEpoch))) {
			throw issuanceRetirementRefusal("issuance retirement transaction ended");
		}
		const expectedRows = issuanceRetirementTransitionRows(snapshot.control, next, snapshot.rows);
		const expectedImage = issuanceRetirementImage(expectedRows, objectId);
		return runWrite((db) => {
			const live = readRetirementControlRecordInTx(db, objectId);
			const liveRows = readRetirementRowsInTx(db, objectId);
			if (
				live === null ||
				!issuanceRetirementBytesEqual(live.bytes, snapshot.expectedBytes) ||
				issuanceRetirementImage(liveRows, objectId).imageDigest !== snapshot.image.imageDigest
			) {
				throw issuanceRetirementRefusal("issuance retirement image stale");
			}
			if (prep) assertIssuanceRetirementPreparationRows(live.control, prep, liveRows);
			const targetRows = issuanceRetirementTransitionRows(live.control, next, liveRows);
			if (issuanceRetirementImage(targetRows, objectId).imageDigest !== expectedImage.imageDigest) {
				throw issuanceRetirementRefusal("issuance retirement target stale");
			}
			const planBefore = issuanceRetirementTransitionPlanBefore(live.control, next, liveRows);
			if (planBefore === null) {
				db.prepare(`DELETE FROM ${t.retirementPlanBefore} WHERE object_id=?`).run(objectId);
			} else if (planBefore !== undefined) {
				db.prepare(
					`INSERT INTO ${t.retirementPlanBefore}(object_id, record) VALUES (?, ?) ON CONFLICT(object_id) DO UPDATE SET record=excluded.record`
				).run(objectId, planBefore);
			}
			for (const [i, before] of liveRows.plans.entries()) {
				const after = targetRows.plans[i];
				if (after === undefined || after === before) continue;
				const res = db
					.prepare(
						`UPDATE ${t.settlementPlans} SET revision=?, fence_sequence=?, entries_json=? WHERE object_id=? AND author=? AND revision=?`
					)
					.run(
						after.revision,
						after.fenceSequence,
						settlementPlanEntriesJson(after),
						after.scope.objectId,
						after.scope.author,
						before.revision
					);
				if (res.changes !== 1) throw issuanceRetirementRefusal("issuance retirement plan CAS stale");
			}
			db.prepare(`UPDATE ${t.retirementControls} SET record=? WHERE object_id=?`).run(
				encodeIssuanceRetirementControl(next),
				objectId
			);
			return next;
		});
	});
}

export function prepareOpfsIssuanceRetentionSection(
	db: SqliteSyncDb,
	selection: RoomRetentionSelection,
	book: RoomRetentionProofBook
): RoomRetentionSectionDraft {
	const t = OPFS_ROOM_TABLES.issuance;
	const objectId = selection.objectId;
	const through = selection.throughEpoch;
	const chosen = selection.issuance;

	const rawControlRow = db.prepare(`SELECT record FROM ${t.retirementControls} WHERE object_id=?`).get(objectId);
	const birth = rawControlRow === undefined;
	if (!birth) {
		chargeRetentionRow(book, "issuance", "retirementControls", objectId, {
			objectId,
			record: rawControlRow.record instanceof Uint8Array ? new Uint8Array(rawControlRow.record) : rawControlRow.record,
		});
	}

	let control: DurableIssuanceRetirementControl | null;
	let rows: IssuanceRetirementRows;
	let image: ReturnType<typeof issuanceRetirementImage>;
	try {
		control = birth ? issuanceControlBirth(objectId) : (readRetirementControlRecordInTx(db, objectId)?.control ?? null);
		rows = readRetirementRowsInTx(db, objectId);
		image = issuanceRetirementImage(rows, objectId);
	} catch (cause) {
		const message = cause instanceof Error ? cause.message : "";
		if (message.includes("exceeds bound") || message.includes("budget")) {
			throw new RoomRetentionRefusal("RETENTION_CAPACITY", "issuance:census");
		}
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "issuance:census");
	}
	if (control === null) retentionStale("issuance:control-absent");
	if (control.active !== null) retentionStale("issuance:active");

	for (const row of [...rows.lineages, ...rows.issued, ...rows.outbox, ...rows.plans]) {
		book.charge(
			"issuance",
			canonicalWidth(row, {
				maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
				maxDepth: 16,
				maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
			})
		);
	}

	const protectedRecords = chosen.protectedRecords.map((record) => ({ ...record }));
	const floorEpoch = chosen.floorEpoch;
	const current = control;
	const preparation = (
		labels: Readonly<{ decisionDigest: string; sourceProofDigest: string }>
	): ReturnType<typeof issuanceRetirementPreparationWithPlanRewrite> =>
		issuanceRetirementPreparationWithPlanRewrite(
			current,
			captureIssuanceRetirementPreparation({
				decisionDigest: labels.decisionDigest,
				sourceProofDigest: labels.sourceProofDigest,
				throughEpoch: through,
				...(floorEpoch === undefined ? {} : { floorEpoch }),
				protectedRecords,
			}),
			rows
		);

	const probe = preparation({ decisionDigest: "0".repeat(64), sourceProofDigest: "0".repeat(64) });
	try {
		if (
			current.completed !== null &&
			(probe.throughEpoch < current.completed.throughEpoch ||
				issuanceRetirementFloor(probe) < issuanceRetirementFloor(current.completed))
		) {
			retentionStale("issuance:advance");
		}
		assertIssuanceRetirementPreparationRows(current, probe, rows);
	} catch (cause) {
		if (cause instanceof RoomRetentionRefusal) throw cause;
		retentionStale(`issuance:rows:${cause instanceof Error ? cause.message : ""}`);
	}

	const targetRows = issuanceRetirementCommitRows(current, probe, rows);
	book.charge("issuance", canonicalWidth(probe));

	const planValue = (
		plan: SettlementPlan
	): {
		objectId: string;
		author: string;
		revision: number;
		fenceSequence: number | null;
		entriesJson: string;
	} => ({
		objectId: plan.scope.objectId,
		author: plan.scope.author,
		revision: plan.revision,
		fenceSequence: plan.fenceSequence,
		entriesJson: settlementPlanEntriesJson(plan),
	});
	const rewrites = Object.freeze(
		rows.plans.flatMap((before, index) => {
			const after = targetRows.plans[index];
			if (after === undefined || after === before) return [];
			const key = [objectId, after.scope.author];
			const value = planValue(after);
			chargeRetentionRow(book, "issuance", "settlementPlans", key, value);
			return [
				Object.freeze({
					store: "settlementPlans",
					key,
					before: retentionValueDigest("settlementPlans", key, planValue(before)),
					after: retentionValueDigest("settlementPlans", key, value),
					value: Object.freeze({ beforeRevision: before.revision, after }),
				}),
			];
		})
	);

	const { revision: _revision, ...state } = current;
	let planBefore: Uint8Array | null | undefined;
	return Object.freeze({
		owner: "issuance" as const,
		base: birth ? RETENTION_ABSENT_BASE : retentionValueDigest("retirementControls", objectId, state),
		control: roomRetentionControlDigest(birth ? null : encodeIssuanceRetirementControl(current)),
		through,
		deletes: Object.freeze([]),
		rewrites,
		compose: async (labels: RoomRetentionLabels): Promise<RoomRetentionTarget> => {
			let committed: DurableIssuanceRetirementControl;
			try {
				const prepared = await createIssuanceRetirementControlRead(current, image, (next) =>
					Promise.resolve(next)
				).prepareFence(preparation(labels));
				committed = await createIssuanceRetirementControlRead(prepared, image, (next) =>
					Promise.resolve(next)
				).commitPrepared();
				planBefore = issuanceRetirementTransitionPlanBefore(prepared, committed, rows);
			} catch {
				retentionStale("issuance:transition");
			}
			const value = { objectId, record: encodeIssuanceRetirementControl(committed) };
			chargeRetentionRow(book, "issuance", "retirementControls", objectId, value);
			return Object.freeze({
				value,
				digest: retentionValueDigest("retirementControls", objectId, value),
				control: roomRetentionControlDigest(value.record),
			});
		},
		write: (target: RoomRetentionTarget, writeBook: RoomRetentionProofBook): Promise<void> =>
			syncPromise(() => {
				for (const row of rewrites) {
					writeBook.write({ kind: "rewrite", owner: "issuance", store: "settlementPlans" });
					const { beforeRevision, after } = row.value as Readonly<{ beforeRevision: number; after: SettlementPlan }>;
					const res = db
						.prepare(
							`UPDATE ${t.settlementPlans} SET revision=?, fence_sequence=?, entries_json=? WHERE object_id=? AND author=? AND revision=?`
						)
						.run(
							after.revision,
							after.fenceSequence,
							settlementPlanEntriesJson(after),
							after.scope.objectId,
							after.scope.author,
							beforeRevision
						);
					if (res.changes !== 1) retentionStale("issuance:plan-cas");
				}
				writeBook.write({ kind: "control", owner: "issuance" });
				if (planBefore === null) {
					db.prepare(`DELETE FROM ${t.retirementPlanBefore} WHERE object_id=?`).run(objectId);
				} else if (planBefore !== undefined) {
					db.prepare(
						`INSERT INTO ${t.retirementPlanBefore}(object_id, record) VALUES (?, ?) ON CONFLICT(object_id) DO UPDATE SET record=excluded.record`
					).run(objectId, planBefore);
				}
				const controlRow = target.value as Readonly<{ objectId: string; record: Uint8Array }>;
				if (birth) {
					db.prepare(`INSERT INTO ${t.retirementControls}(object_id, record) VALUES (?, ?)`).run(
						objectId,
						controlRow.record
					);
				} else {
					db.prepare(`UPDATE ${t.retirementControls} SET record=? WHERE object_id=?`).run(controlRow.record, objectId);
				}
			}),
	});
}

// ============================================================================
// OPFS SQLite Durable Issuance Store Facade
// ============================================================================

export async function createOpfsBrowserRoomDurableIssuanceStore(
	options: Readonly<{ databaseName: string }>
): Promise<DurableIssuanceStore & NativeReadReservationPort> {
	const session = await acquireOpfsRoomSession(options.databaseName);
	let closed = false;
	let closing = false;
	const activeBlocks = new Map<string, ActiveInMemoryBlock>();
	const issuedRowCache = getSessionIssuedRowCache(session.db);
	let readIssuedCacheRev = -1;
	let readIssuedCacheBytes = 0;
	const READ_ISSUED_CACHE_MAX_BYTES = 1_048_576;
	const readIssuedCache = new Map<string, DurableIssueCommit | null>();
	let readOutboxPageCacheRev = -1;
	let readOutboxPageCacheBytes = 0;
	const READ_OUTBOX_PAGE_CACHE_MAX_PAGES = 32;
	const READ_OUTBOX_PAGE_CACHE_MAX_BYTES = 1_048_576;
	const readOutboxPageCache = new Map<string, readonly DurableIssuanceOutboxRecord[]>();
	const estimateCommitBytes = (commit: DurableIssueCommit): number =>
		commit.envelope.canonicalPreimageBytes.byteLength +
		commit.envelope.digest.byteLength +
		commit.envelope.signature.byteLength +
		256;
	let settlementPlanCacheRev = -1;
	const settlementPlanCache = new Map<string, Readonly<{ revision: number; plan: SettlementPlan | null }>>();
	let recoveryCensusCacheRev = -1;
	const recoveryCensusCache = new Map<
		string,
		Readonly<{
			revision: number;
			rows: IssuanceRetirementRows;
			image: ReturnType<typeof issuanceRetirementImage>;
			controlRec: ReturnType<typeof readRetirementControlRecordInTx>;
			rowCount: number;
			approxBytes: number;
		}>
	>();

	const getCachedSettlementPlan = (scope: DurableIssueScope): SettlementPlan | null | undefined => {
		if (session.inTransaction) return undefined;
		const rev = session.ownerRevision("issuance");
		if (rev !== settlementPlanCacheRev) {
			settlementPlanCache.clear();
			settlementPlanCacheRev = rev;
			return undefined;
		}
		const cached = settlementPlanCache.get(JSON.stringify([scope.objectId, scope.author]));
		if (cached !== undefined && cached.revision === rev) {
			return cached.plan;
		}
		return undefined;
	};

	const readSettlementPlanCachedInTx = (
		db: SqliteSyncDb,
		scope: DurableIssueScope,
		canPopulate = false
	): SettlementPlan | null => {
		if (session.inTransaction) {
			return readSettlementPlanInTx(db, scope);
		}
		const rev = session.ownerRevision("issuance");
		if (rev !== settlementPlanCacheRev) {
			settlementPlanCache.clear();
			settlementPlanCacheRev = rev;
		}
		const key = JSON.stringify([scope.objectId, scope.author]);
		const cached = settlementPlanCache.get(key);
		if (cached !== undefined && cached.revision === rev) {
			return cached.plan;
		}
		const plan = readSettlementPlanInTx(db, scope);
		if (canPopulate) {
			if (settlementPlanCache.size >= 256) {
				settlementPlanCache.clear();
			}
			settlementPlanCache.set(key, Object.freeze({ revision: rev, plan }));
		}
		return plan;
	};

	const getCachedRecoveryCensus = (
		objectId: string,
		allowPendingMarks = false
	):
		| Readonly<{
				revision: number;
				rows: IssuanceRetirementRows;
				image: ReturnType<typeof issuanceRetirementImage>;
				controlRec: ReturnType<typeof readRetirementControlRecordInTx>;
				rowCount: number;
				approxBytes: number;
		  }>
		| undefined => {
		if (session.inTransaction) return undefined;
		if (!allowPendingMarks && pendingPublishedMarks.size !== 0) return undefined;
		const rev = session.ownerRevision("issuance");
		if (rev !== recoveryCensusCacheRev) {
			recoveryCensusCache.clear();
			recoveryCensusCacheRev = rev;
			return undefined;
		}
		const cached = recoveryCensusCache.get(objectId);
		if (cached !== undefined && cached.revision === rev) {
			return cached;
		}
		return undefined;
	};

	const rowsWithUpdatedPendingUnsigned = (
		baseRows: IssuanceRetirementRows,
		scope: DurableIssueScope,
		nextSeq: number,
		pending: DurableIssuancePendingUnsignedIntent
	): IssuanceRetirementRows => {
		let found = false;
		const nextLineages = baseRows.lineages.map((row) => {
			if (row.objectId === scope.objectId && row.author === scope.author) {
				found = true;
				return { ...row, pendingUnsigned: pending };
			}
			return row;
		});
		if (!found) {
			nextLineages.push({
				objectId: scope.objectId,
				author: scope.author,
				next: nextSeq,
				exhausted: false,
				prunedThroughAuthorSequence: null,
				pendingUnsigned: pending,
			});
			nextLineages.sort((a, b) => (a.author < b.author ? -1 : a.author > b.author ? 1 : 0));
		}
		return {
			lineages: nextLineages,
			issued: baseRows.issued,
			outbox: baseRows.outbox,
			plans: baseRows.plans,
		};
	};

	const checkPostPendingUnsignedByteBound = (
		db: SqliteSyncDb,
		cachedPreCensus: ReturnType<typeof getCachedRecoveryCensus>,
		scope: DurableIssueScope,
		nextSeq: number,
		newPending: DurableIssuancePendingUnsignedIntent
	): number => {
		if (cachedPreCensus !== undefined) {
			const oldLineage = cachedPreCensus.rows.lineages.find(
				(row) => row.objectId === scope.objectId && row.author === scope.author
			);
			if (
				oldLineage !== undefined &&
				!oldLineage.exhausted &&
				oldLineage.sequenceBlockIssuedThrough === undefined &&
				oldLineage.next === nextSeq &&
				newPending.authorSequence === nextSeq
			) {
				const newLineage = { ...oldLineage, pendingUnsigned: newPending };
				const rowLimits = {
					maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
					maxDepth: 14,
					maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
				};
				const oldLen = encodeCanonical(oldLineage, rowLimits).byteLength;
				const newLen = encodeCanonical(newLineage, rowLimits).byteLength;
				const exactLogicalBytes = cachedPreCensus.image.logicalBytes - oldLen + newLen;
				if (exactLogicalBytes <= ISSUANCE_RETIREMENT_LIMITS.maxBytes - 64) {
					return exactLogicalBytes;
				}
			}
			const postRows = rowsWithUpdatedPendingUnsigned(cachedPreCensus.rows, scope, nextSeq, newPending);
			return issuanceRetirementImage(postRows, scope.objectId).logicalBytes;
		}
		return issuanceRetirementImage(
			readRetirementRowsInTx(db, scope.objectId, undefined, {
				issuedCache: issuedRowCache,
				getCachedPlan: getCachedSettlementPlan,
			}),
			scope.objectId
		).logicalBytes;
	};

	const pendingPublishedMarks = new Map<
		string,
		Readonly<{ objectId: string; author: string; authorSequence: number; digest: Uint8Array }>
	>();
	let idlePublishFlushTimer: ReturnType<typeof setTimeout> | undefined;
	let idlePublishFlushPaused = 0;
	let idlePublishTimerEligible = false;
	let activeIdleFlushDelayMs = 150;
	let pendingMarksHardDeadlineAt: number | undefined;
	const QUIESCENT_OUTBOX_FLUSH_DELAY_MS = 1500;
	const MAX_OUTBOX_FLUSH_DEADLINE_MS = 5000;

	const nextIdleFlushDelayMs = (): number => {
		if (pendingMarksHardDeadlineAt === undefined) return activeIdleFlushDelayMs;
		return Math.max(10, Math.min(activeIdleFlushDelayMs, pendingMarksHardDeadlineAt - Date.now()));
	};

	const scheduleIdlePublishFlush = (delayMs = nextIdleFlushDelayMs()): void => {
		if (
			closed ||
			closing ||
			session.closed ||
			!idlePublishTimerEligible ||
			idlePublishFlushPaused > 0 ||
			pendingPublishedMarks.size === 0
		) {
			return;
		}
		if (idlePublishFlushTimer !== undefined) return;
		idlePublishFlushTimer = setTimeout(() => {
			idlePublishFlushTimer = undefined;
			if (
				!idlePublishTimerEligible ||
				idlePublishFlushPaused > 0 ||
				closed ||
				session.closed ||
				pendingPublishedMarks.size === 0 ||
				session.hasReadHold("issuance") ||
				session.inTransaction
			) {
				if (
					idlePublishTimerEligible &&
					pendingPublishedMarks.size > 0 &&
					!closed &&
					!session.closed &&
					idlePublishFlushPaused === 0
				) {
					scheduleIdlePublishFlush(nextIdleFlushDelayMs());
				}
				return;
			}
			void flushPendingPublishedMarks().catch(() => undefined);
		}, delayMs);
	};

	const postponeIdlePublishFlush = (): void => {
		if (pendingMarksHardDeadlineAt !== undefined && Date.now() >= pendingMarksHardDeadlineAt) {
			// Hard deadline reached: keep any armed flush timer running (or arm an immediate
			// flush if none is active) so sustained reads cannot postpone durability indefinitely.
			if (
				idlePublishFlushTimer === undefined &&
				idlePublishTimerEligible &&
				pendingPublishedMarks.size > 0 &&
				!closed &&
				!session.closed &&
				idlePublishFlushPaused === 0
			) {
				scheduleIdlePublishFlush(10);
			}
			return;
		}
		if (idlePublishFlushTimer !== undefined) {
			clearTimeout(idlePublishFlushTimer);
			idlePublishFlushTimer = undefined;
		}
		if (
			idlePublishTimerEligible &&
			pendingPublishedMarks.size > 0 &&
			!closed &&
			!session.closed &&
			idlePublishFlushPaused === 0
		) {
			scheduleIdlePublishFlush(nextIdleFlushDelayMs());
		}
	};

	const bufferOutboxPublishedMark = (rawInput: unknown, quiescentOrDelay: boolean | number = false): void => {
		if (closed || session.closed || typeof rawInput !== "object" || rawInput === null) return;
		const input = rawInput as Partial<DurableOutboxPublicationTransitionInput>;
		if (input.scope === undefined || !isValidDurableAuthorSequence(input.authorSequence)) return;
		assertDurableIssueScope(input.scope);
		const scope = copyDurableIssueScope(input.scope);
		const digest = copyDurableIssuanceBytes(input.digest);
		if (digest === undefined) return;
		const key = JSON.stringify([scope.objectId, scope.author, input.authorSequence]);
		const wasEmpty = pendingPublishedMarks.size === 0;
		pendingPublishedMarks.set(
			key,
			Object.freeze({
				objectId: scope.objectId,
				author: scope.author,
				authorSequence: input.authorSequence,
				digest,
			})
		);
		const requestedDelay =
			typeof quiescentOrDelay === "number" && Number.isFinite(quiescentOrDelay) && quiescentOrDelay > 0
				? Math.max(10, Math.floor(quiescentOrDelay))
				: quiescentOrDelay === true
					? QUIESCENT_OUTBOX_FLUSH_DELAY_MS
					: 150;
		const maxDeadline = Date.now() + Math.max(requestedDelay, MAX_OUTBOX_FLUSH_DEADLINE_MS);
		if (wasEmpty || pendingMarksHardDeadlineAt === undefined) {
			pendingMarksHardDeadlineAt = maxDeadline;
		} else {
			pendingMarksHardDeadlineAt = Math.min(pendingMarksHardDeadlineAt, maxDeadline);
		}
		if (!idlePublishTimerEligible) {
			activeIdleFlushDelayMs = requestedDelay;
			idlePublishTimerEligible = true;
		} else {
			activeIdleFlushDelayMs = Math.min(activeIdleFlushDelayMs, requestedDelay);
		}
		postponeIdlePublishFlush();
	};

	const hasPendingPublishedMarks = (): boolean => pendingPublishedMarks.size > 0;

	const pauseIdlePublishedFlush = (): (() => void) => {
		idlePublishFlushPaused++;
		if (idlePublishFlushTimer !== undefined) {
			clearTimeout(idlePublishFlushTimer);
			idlePublishFlushTimer = undefined;
		}
		let resumed = false;
		return () => {
			if (resumed) return;
			resumed = true;
			if (idlePublishFlushPaused > 0) idlePublishFlushPaused--;
			if (idlePublishFlushPaused === 0 && pendingPublishedMarks.size > 0) {
				scheduleIdlePublishFlush();
			}
		};
	};

	const assertOpen = (): void => {
		if (closed || closing || session.closed) {
			throw failure("ISSUANCE_STORE_CLOSED", "OPFS issuance store is closed");
		}
	};

	const flushPendingPublishedMarksInTx = (db: SqliteSyncDb, onConflict?: (error: unknown) => void): number => {
		if (pendingPublishedMarks.size === 0) return 0;
		const t = OPFS_ROOM_TABLES.issuance;
		let count = 0;
		const touchedObjects = new Set<string>();
		const snapshot = [...pendingPublishedMarks.entries()];
		const stmt = db.prepare(
			`UPDATE ${t.outbox} SET publish_state='published' WHERE object_id=? AND author=? AND author_sequence=? AND digest=? AND publish_state='pending'`
		);
		for (const [, mark] of snapshot) {
			// Preserve settlement expiry/publication exclusivity even when another facade recorded
			// an authenticated expiry before this buffered mark was flushed. Never commit the
			// prohibited transition, and never let one expired mark wedge unrelated writes:
			// evict the superseded mark on commit and surface the conflict to explicit flush callers.
			const plan = readSettlementPlanCachedInTx(db, { objectId: mark.objectId, author: mark.author });
			if (plan !== null) {
				try {
					assertSettlementExpiryPublicationExclusive(plan, [
						{ authorSequence: mark.authorSequence, publishState: "published" },
					]);
				} catch (conflictError) {
					onConflict?.(conflictError);
					continue;
				}
			}
			const res = stmt.run(mark.objectId, mark.author, mark.authorSequence, mark.digest);
			if (res.changes > 0) {
				count += res.changes;
				touchedObjects.add(mark.objectId);
			}
		}
		for (const objectId of touchedObjects) bumpRetirementControlRevisionInTx(db, objectId);
		// Remove flushed marks ONLY after the enclosing SQLite transaction commits, so a rollback
		// never drops successfully published marks from the in-memory retry buffer.
		session.onWriteCommit(() => {
			for (const [key, mark] of snapshot) {
				if (pendingPublishedMarks.get(key) === mark) {
					pendingPublishedMarks.delete(key);
				}
			}
			if (pendingPublishedMarks.size === 0) {
				idlePublishTimerEligible = false;
				pendingMarksHardDeadlineAt = undefined;
			}
		});
		return count;
	};

	const flushPendingPublishedMarks = async (): Promise<void> => {
		if (pendingPublishedMarks.size === 0 || closed || session.closed) return;
		const checkedSnapshot = [...pendingPublishedMarks.entries()];
		const hasUnflushedInDb = await session.runRead((db): boolean => {
			const t = OPFS_ROOM_TABLES.issuance;
			const stmt = db.prepare(
				`SELECT 1 FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=? AND digest=? AND publish_state='pending'`
			);
			for (const [, mark] of checkedSnapshot) {
				if (stmt.get(mark.objectId, mark.author, mark.authorSequence, mark.digest) !== undefined) {
					return true;
				}
			}
			return false;
		});
		if (pendingPublishedMarks.size === 0 || closed || session.closed) return;
		if (!hasUnflushedInDb) {
			if (!session.inTransaction) {
				for (const [key, mark] of checkedSnapshot) {
					if (pendingPublishedMarks.get(key) === mark) {
						pendingPublishedMarks.delete(key);
					}
				}
				if (pendingPublishedMarks.size === 0) {
					idlePublishTimerEligible = false;
					pendingMarksHardDeadlineAt = undefined;
				}
			}
			return;
		}
		let firstConflict: unknown;
		await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db, (error) => {
				firstConflict ??= error;
			});
		});
		if (firstConflict !== undefined) {
			throw firstConflict;
		}
	};

	const commitIssueInTx = (
		db: SqliteSyncDb,
		scope: DurableIssueScope,
		commit: DurableIssueCommit,
		publishState: "pending" | "published" = "pending"
	): void => {
		const t = OPFS_ROOM_TABLES.issuance;
		const lineage = readNativeLineage(db, scope);
		if (lineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "issuance lineage is exhausted");
		const sb = readSequenceBlockLineageInTx(db, scope);
		if (sb !== null && sb.issuedThrough < lineage.next) {
			throw failure(
				"ISSUANCE_RETRY_REQUIRED",
				"unresolved sequence block tail must be closed before ordinary issuance"
			);
		}
		if (commit.authorSequence !== lineage.next) {
			throw failure("ISSUANCE_RETRY_REQUIRED", `expected sequence ${lineage.next}, got ${commit.authorSequence}`);
		}
		if (
			lineage.pendingUnsigned !== undefined &&
			(lineage.pendingUnsigned.authorSequence !== commit.authorSequence ||
				!issuanceRetirementBytesEqual(
					lineage.pendingUnsigned.canonicalPreimageBytes,
					commit.envelope.canonicalPreimageBytes
				) ||
				!issuanceRetirementBytesEqual(lineage.pendingUnsigned.digest, commit.envelope.digest))
		) {
			throw failure("ISSUANCE_COMMIT_INVALID", "pending unsigned intent exists for this ordinal with different bytes");
		}
		assertIssuanceRetirementRecordAllowed(
			db,
			scope,
			commit.authorSequence,
			commit.envelope.canonicalPreimageBytes,
			commit.envelope.digest
		);

		let nextPlan: SettlementPlan | null = null;
		if (commit.planEffect !== undefined) {
			const existingPlan = readSettlementPlanCachedInTx(db, scope);
			if (existingPlan === null) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan missing for issuance effect");
			}
			const lastLogicalTime =
				commit.planEffect.kind === "replacement" && "throughIntent" in commit.planEffect
					? settlementReplacementLastLogicalTime(commit)
					: undefined;
			nextPlan = applySettlementPlanEffect(existingPlan, commit.planEffect, commit.authorSequence, lastLogicalTime);
		}

		const nextSeq =
			commit.authorSequence === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : commit.authorSequence + 1;
		const exhausted = commit.authorSequence === Number.MAX_SAFE_INTEGER ? 1 : 0;

		if (lineage.present) {
			db.prepare(
				`UPDATE ${t.lineages} SET next=?, exhausted=?, pending_unsigned=NULL WHERE object_id=? AND author=?`
			).run(nextSeq, exhausted, scope.objectId, scope.author);
		} else {
			db.prepare(
				`INSERT INTO ${t.lineages}(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, ?, ?, NULL, NULL)`
			).run(scope.objectId, scope.author, nextSeq, exhausted);
		}
		db.prepare(
			`UPDATE ${t.sequenceBlockLineages} SET issued_through=?, reserved_capacity_bytes=0 WHERE object_id=? AND author=? AND issued_through=?`
		).run(nextSeq, scope.objectId, scope.author, commit.authorSequence);

		db.prepare(
			`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
		).run(
			scope.objectId,
			scope.author,
			commit.authorSequence,
			commit.envelope.canonicalPreimageBytes,
			commit.envelope.digest,
			commit.envelope.signature
		);

		db.prepare(
			`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, ?)`
		).run(scope.objectId, scope.author, commit.authorSequence, commit.envelope.digest, publishState);

		if (nextPlan !== null) {
			db.prepare(
				`UPDATE ${t.settlementPlans} SET revision=?, fence_sequence=?, entries_json=? WHERE object_id=? AND author=?`
			).run(
				nextPlan.revision,
				nextPlan.fenceSequence,
				settlementPlanEntriesJson(nextPlan),
				scope.objectId,
				scope.author
			);
			settlementPlanCache.delete(JSON.stringify([scope.objectId, scope.author]));
		}

		bumpRetirementControlRevisionInTx(db, scope.objectId);
	};

	const createSingleNativeSignAdmission = (
		scope: DurableIssueScope,
		expectedSequence: number,
		persistPendingUnsigned = false
	): Readonly<{
		admission: DurableUnsignedVertexSignAdmission;
		getAdmitted(): Readonly<{ bytes: Uint8Array; digest: Uint8Array }> | undefined;
		join(): Promise<Uint8Array> | undefined;
	}> => {
		let hookEntered = false;
		let admitted: Readonly<{ bytes: Uint8Array; digest: Uint8Array }> | undefined;
		let signing: Promise<Uint8Array> | undefined;

		const admission: DurableUnsignedVertexSignAdmission = (bytes, sign, context) => {
			assertOpen();
			if (hookEntered) throw issuanceRetirementRefusal("issuance native job already entered");
			if (typeof sign !== "function") throw invalid("sign must be a function");
			if (session.hasReadHold("issuance")) {
				throw issuanceRetirementRefusal("join issuance native read view before signing");
			}
			hookEntered = true;
			const captured = captureIssuanceNativeSignInput({ scope, exactCanonicalUnsignedVertexBytes: bytes });
			if (captured.sequence !== expectedSequence) {
				throw invalid("native sign sequence does not match reserved authorSequence");
			}
			const capturedContext = captureIssuanceNativeSignContext(context);
			const validateAndOptionallyPersist = (db: SqliteSyncDb): void => {
				const flushedMarks = persistPendingUnsigned ? flushPendingPublishedMarksInTx(db) : 0;
				assertIssuanceRetirementRecordAllowed(db, scope, expectedSequence, captured.bytes, captured.digest);
				const cachedPreCensus =
					flushedMarks === 0
						? getCachedRecoveryCensus(scope.objectId, capturedContext?.expectedIssuanceImageDigest === undefined)
						: undefined;
				if (capturedContext?.expectedIssuanceImageDigest !== undefined) {
					const priorControl =
						cachedPreCensus !== undefined
							? cachedPreCensus.controlRec
							: readRetirementControlRecordInTx(db, scope.objectId);
					const actualImageDigest =
						cachedPreCensus !== undefined
							? cachedPreCensus.image.imageDigest
							: issuanceRetirementImage(
									readRetirementRowsInTx(db, scope.objectId, undefined, {
										issuedCache: issuedRowCache,
										getCachedPlan: getCachedSettlementPlan,
									}),
									scope.objectId
								).imageDigest;
					const expectedControl = capturedContext.expectedIssuanceControlBytes;
					if (
						actualImageDigest !== capturedContext.expectedIssuanceImageDigest ||
						(expectedControl === null || expectedControl === undefined
							? priorControl !== null
							: priorControl === null || !issuanceRetirementBytesEqual(priorControl.bytes, expectedControl))
					) {
						throw issuanceRetirementRefusal("native issuance quote currency changed");
					}
				}
				if (persistPendingUnsigned) {
					const t = OPFS_ROOM_TABLES.issuance;
					const liveLineage = readNativeLineage(db, scope);
					if (liveLineage.exhausted || liveLineage.next !== expectedSequence) {
						throw failure("ISSUANCE_RETRY_REQUIRED", "issuance lineage moved before entering sign");
					}
					let settlementFields:
						| Readonly<{
								planEffect: NonNullable<DurableIssueCommit["planEffect"]>;
								exactCanonicalPlanBytes: Uint8Array;
						  }>
						| undefined;
					if (capturedContext?.planEffect !== undefined) {
						const existingPlan = readSettlementPlanCachedInTx(db, scope);
						if (existingPlan === null) {
							throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan missing for entered signing intent");
						}
						const exactCanonicalPlanBytes = encodeCanonical(existingPlan, {
							maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
							maxDepth: 12,
							maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
						});
						settlementFields = Object.freeze({
							planEffect: capturedContext.planEffect,
							exactCanonicalPlanBytes,
						});
					}
					const capacitySizingPattern = /exceed|budget|limit|maxBytes|maxRows|too large/iu;
					const throwCapacityRefusal = (kind: "byte" | "row"): never => {
						throw createDurableIssuanceFailure(
							"ISSUANCE_RETRY_REQUIRED",
							`unsigned postimage exceeds ${kind} bound`,
							"resource-exhausted"
						);
					};
					const encodeAndVerifyPendingIntent = (
						incarnation: string
					): Readonly<{ bytes: Uint8Array; pending: DurableIssuancePendingUnsignedIntent }> => {
						const intentRecord = {
							kind: "v3-issuance-pending-unsigned-1" as const,
							incarnation,
							authorSequence: expectedSequence,
							canonicalPreimageBytes: captured.bytes,
							digest: captured.digest,
							phase: "entered" as const,
							...(settlementFields === undefined ? {} : settlementFields),
						};
						try {
							const pending = captureIssuancePendingUnsignedIntent(intentRecord, scope);
							const bytes = encodeCanonical(intentRecord, {
								maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
								maxDepth: 16,
								maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
							});
							return { bytes, pending };
						} catch (error) {
							const msg = error instanceof Error ? error.message : String(error);
							if (capacitySizingPattern.test(msg)) {
								throwCapacityRefusal(/row/iu.test(msg) ? "row" : "byte");
							}
							throw error;
						}
					};
					const verifyPostIntentCensus = (newPending: DurableIssuancePendingUnsignedIntent): void => {
						let postLogicalBytes: number;
						try {
							postLogicalBytes = checkPostPendingUnsignedByteBound(
								db,
								cachedPreCensus,
								scope,
								expectedSequence,
								newPending
							);
						} catch (error) {
							const msg = error instanceof Error ? error.message : String(error);
							if (capacitySizingPattern.test(msg)) {
								throwCapacityRefusal(/row/iu.test(msg) ? "row" : "byte");
							}
							throw error;
						}
						if (postLogicalBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes) {
							throwCapacityRefusal("byte");
						}
					};
					if (liveLineage.pendingUnsigned !== undefined) {
						const sameIntent =
							liveLineage.pendingUnsigned.authorSequence === expectedSequence &&
							issuanceRetirementBytesEqual(liveLineage.pendingUnsigned.canonicalPreimageBytes, captured.bytes) &&
							issuanceRetirementBytesEqual(liveLineage.pendingUnsigned.digest, captured.digest) &&
							(settlementFields === undefined
								? liveLineage.pendingUnsigned.planEffect === undefined
								: liveLineage.pendingUnsigned.planEffect !== undefined &&
									liveLineage.pendingUnsigned.exactCanonicalPlanBytes !== undefined &&
									issuanceRetirementBytesEqual(
										encodeCanonical(liveLineage.pendingUnsigned.planEffect),
										encodeCanonical(settlementFields.planEffect)
									) &&
									issuanceRetirementBytesEqual(
										liveLineage.pendingUnsigned.exactCanonicalPlanBytes,
										settlementFields.exactCanonicalPlanBytes
									));
						if (!sameIntent) {
							throw failure(
								"ISSUANCE_COMMIT_INVALID",
								"persisted pending unsigned intent differs from candidate bytes"
							);
						}
						if (liveLineage.pendingUnsigned.phase !== "entered") {
							const entered = encodeAndVerifyPendingIntent(liveLineage.pendingUnsigned.incarnation);
							db.prepare(`UPDATE ${t.lineages} SET pending_unsigned=? WHERE object_id=? AND author=?`).run(
								entered.bytes,
								scope.objectId,
								scope.author
							);
							verifyPostIntentCensus(entered.pending);
							bumpRetirementControlRevisionInTx(db, scope.objectId);
						}
					} else {
						const entered = encodeAndVerifyPendingIntent(randomHex(32));
						if (liveLineage.present) {
							db.prepare(`UPDATE ${t.lineages} SET pending_unsigned=? WHERE object_id=? AND author=?`).run(
								entered.bytes,
								scope.objectId,
								scope.author
							);
						} else {
							db.prepare(
								`INSERT INTO ${t.lineages}(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, ?, 0, NULL, ?)`
							).run(scope.objectId, scope.author, expectedSequence, entered.bytes);
						}
						verifyPostIntentCensus(entered.pending);
						bumpRetirementControlRevisionInTx(db, scope.objectId);
					}
				}
			};
			admitted = Object.freeze({ bytes: captured.bytes, digest: captured.digest });
			const prepareStep = persistPendingUnsigned
				? // Persist durable entered-intent BEFORE invoking the signer so worker death after
					// signing and before commit can never reuse this ordinal for different bytes.
					// Always bypass any active coalesced batch so entered-intent is flushed pre-sign.
					session.runWrite(["issuance"], validateAndOptionallyPersist)
				: Promise.resolve().then(() => {
						session.runReadSync(validateAndOptionallyPersist);
					});
			signing = prepareStep
				.then(() => {
					assertOpen();
					return sign();
				})
				.then((signature) => {
					assertOpen();
					if (!(signature instanceof Uint8Array) || signature.byteLength !== 64) {
						throw invalid("native registered signature is malformed");
					}
					return new Uint8Array(signature);
				});
			void signing.catch(() => undefined);
			return signing;
		};

		return Object.freeze({
			admission,
			getAdmitted: () => admitted,
			join: () => signing,
		});
	};

	const prepareOrdinaryNativeSign = async (
		rawScope: DurableIssueScope,
		buildAndSign: DurableBuildAndSign
	): Promise<
		Readonly<{
			scope: DurableIssueScope;
			authorSequence: number;
			vertexDigest: string;
			epoch: number;
			anchorDigest: string;
			validated: DurableIssueCommit;
			publicCommit: DurableIssueCommit;
		}>
	> => {
		assertOpen();
		assertDurableIssueScope(rawScope);
		if (typeof buildAndSign !== "function") throw invalid("buildAndSign must be a function");
		const scope = copyDurableIssueScope(rawScope);
		const lineage = session.runReadSync((db) => readNativeLineage(db, scope));
		if (lineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "issuance lineage is exhausted");
		const activeBlock = activeBlocks.get(sequenceBlockScopeKey(scope));
		if (activeBlock !== undefined && activeBlock.unsaved.length === 0 && activeBlock.cursor < activeBlock.to) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "active sequence block requires sequence-block commit path");
		}
		const seq = lineage.next;
		const nativeGate = createSingleNativeSignAdmission(scope, seq, true);
		let signed: DurableIssueCommit;
		try {
			signed = await buildAndSign(seq, nativeGate.admission);
			const joined = nativeGate.join();
			if (joined !== undefined) await joined;
		} catch (error) {
			await nativeGate.join()?.catch(() => undefined);
			throw error;
		}
		const validated = copyAndValidateDurableIssueCommit(signed, scope, seq);
		const admitted = nativeGate.getAdmitted();
		if (
			admitted !== undefined &&
			(!issuanceRetirementBytesEqual(validated.envelope.canonicalPreimageBytes, admitted.bytes) ||
				!issuanceRetirementBytesEqual(validated.envelope.digest, admitted.digest))
		) {
			throw invalid("native issue candidate differs from admitted unsigned bytes");
		}
		const decodedPreimage = decodeCanonical(validated.envelope.canonicalPreimageBytes) as Record<string, unknown>;
		const epoch = typeof decodedPreimage.epoch === "number" ? decodedPreimage.epoch : -1;
		const anchorDigest = typeof decodedPreimage.anchor === "string" ? decodedPreimage.anchor : "";
		const vertexDigest = bytesToHex(validated.envelope.digest);
		return Object.freeze({
			scope,
			authorSequence: validated.authorSequence,
			vertexDigest,
			epoch,
			anchorDigest,
			validated,
			publicCommit: cloneDurableIssueCommit(validated),
		});
	};

	const transactIssue = async (
		rawScope: DurableIssueScope,
		buildAndSign: DurableBuildAndSign
	): Promise<DurableIssueCommit> => {
		assertOpen();
		assertDurableIssueScope(rawScope);
		if (typeof buildAndSign !== "function") throw invalid("buildAndSign must be a function");
		const scope = copyDurableIssueScope(rawScope);

		const lineage = session.runReadSync((db) => readNativeLineage(db, scope));
		if (lineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "issuance lineage is exhausted");

		const activeKey = sequenceBlockScopeKey(scope);
		const activeBlock = activeBlocks.get(activeKey);
		if (activeBlock !== undefined && activeBlock.unsaved.length === 0 && activeBlock.cursor < activeBlock.to) {
			const targetSequence = activeBlock.cursor;
			const nativeGate = createSingleNativeSignAdmission(scope, targetSequence);
			let signed: DurableIssueCommit;
			try {
				signed = await buildAndSign(targetSequence, nativeGate.admission);
				const joined = nativeGate.join();
				if (joined !== undefined) await joined;
			} catch (error) {
				await nativeGate.join()?.catch(() => undefined);
				throw error;
			}
			const validated = copyAndValidateDurableIssueCommit(signed, scope, targetSequence);
			const admitted = nativeGate.getAdmitted();
			if (
				admitted !== undefined &&
				(!issuanceRetirementBytesEqual(validated.envelope.canonicalPreimageBytes, admitted.bytes) ||
					!issuanceRetirementBytesEqual(validated.envelope.digest, admitted.digest))
			) {
				throw invalid("native issue candidate differs from admitted unsigned bytes");
			}

			await session.runWrite(["issuance"], (db) => {
				flushPendingPublishedMarksInTx(db);
				const t = OPFS_ROOM_TABLES.issuance;
				const current = readNativeLineage(db, scope);
				const sbLineage = readSequenceBlockLineageInTx(db, scope);
				if (
					current.exhausted ||
					sbLineage === null ||
					sbLineage.issuedThrough !== targetSequence ||
					current.next !== activeBlock.to ||
					activeBlocks.get(activeKey) !== activeBlock ||
					activeBlock.cursor !== targetSequence ||
					activeBlock.unsaved.length !== 0
				) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "sequence block cursor changed while signing");
				}
				assertIssuanceRetirementRecordAllowed(
					db,
					scope,
					validated.authorSequence,
					validated.envelope.canonicalPreimageBytes,
					validated.envelope.digest
				);
				let nextPlan: SettlementPlan | null = null;
				if (validated.planEffect !== undefined) {
					const existingPlan = readSettlementPlanCachedInTx(db, scope);
					if (existingPlan === null) {
						throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan missing for issuance effect");
					}
					const lastLogicalTime =
						validated.planEffect.kind === "replacement" && "throughIntent" in validated.planEffect
							? settlementReplacementLastLogicalTime(validated)
							: undefined;
					nextPlan = applySettlementPlanEffect(
						existingPlan,
						validated.planEffect,
						validated.authorSequence,
						lastLogicalTime
					);
				}
				const newIssuedThrough = targetSequence + 1;
				const remaining = Math.max(0, current.next - newIssuedThrough);
				const remainingBytes =
					remaining > 0 ? sequenceBlockCapacityChargeBytes(remaining, sbLineage.reservedMaxRowBytes, true) : 0;
				const sbChanges = db
					.prepare(
						`UPDATE ${t.sequenceBlockLineages} SET issued_through=?, reserved_capacity_bytes=? WHERE object_id=? AND author=? AND issued_through=?`
					)
					.run(newIssuedThrough, remainingBytes, scope.objectId, scope.author, targetSequence).changes;
				if (sbChanges !== 1) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "sequence block lineage CAS failed");
				}
				db.prepare(
					`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
				).run(
					scope.objectId,
					scope.author,
					validated.authorSequence,
					validated.envelope.canonicalPreimageBytes,
					validated.envelope.digest,
					validated.envelope.signature
				);
				db.prepare(
					`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, 'pending')`
				).run(scope.objectId, scope.author, validated.authorSequence, validated.envelope.digest);
				if (nextPlan !== null) {
					db.prepare(
						`UPDATE ${t.settlementPlans} SET revision=?, fence_sequence=?, entries_json=? WHERE object_id=? AND author=?`
					).run(
						nextPlan.revision,
						nextPlan.fenceSequence,
						settlementPlanEntriesJson(nextPlan),
						scope.objectId,
						scope.author
					);
				}
				bumpRetirementControlRevisionInTx(db, scope.objectId);
				session.onWriteCommit(() => {
					activeBlock.cursor = newIssuedThrough;
					if (activeBlock.cursor >= activeBlock.to) {
						activeBlocks.delete(activeKey);
					}
				});
			});
			return cloneDurableIssueCommit(validated);
		}

		const seq = lineage.next;
		const nativeGate = createSingleNativeSignAdmission(scope, seq, true);
		let signed: DurableIssueCommit;
		try {
			signed = await buildAndSign(seq, nativeGate.admission);
			const joined = nativeGate.join();
			if (joined !== undefined) await joined;
		} catch (error) {
			await nativeGate.join()?.catch(() => undefined);
			throw error;
		}
		const validated = copyAndValidateDurableIssueCommit(signed, scope, seq);
		const admitted = nativeGate.getAdmitted();
		if (
			admitted !== undefined &&
			(!issuanceRetirementBytesEqual(validated.envelope.canonicalPreimageBytes, admitted.bytes) ||
				!issuanceRetirementBytesEqual(validated.envelope.digest, admitted.digest))
		) {
			throw invalid("native issue candidate differs from admitted unsigned bytes");
		}

		await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			commitIssueInTx(db, scope, validated, "pending");
		});
		return cloneDurableIssueCommit(validated);
	};

	const transactIssueBatch = async (
		rawInput: DurableIssueBatchInput,
		buildAndSign: DurableBuildAndSignBatch
	): Promise<readonly DurableIssueCommit[]> => {
		assertOpen();
		const input = captureDurableIssueBatchInput(rawInput);
		if (typeof buildAndSign !== "function") throw invalid("buildAndSign must be a function");

		const state = session.runReadSync((db) => {
			const lineage = readNativeLineage(db, input.scope);
			const plan = readSettlementPlanInTx(db, input.scope);
			return { lineage, plan };
		});
		if (state.lineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "issuance lineage is exhausted");
		if (state.lineage.pendingUnsigned !== undefined) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent blocks batch issuance");
		}
		if ((state.plan?.revision ?? null) !== input.expectedPlanRevision) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed before batch sign");
		}
		const firstSeq = durableIssueBatchFirstSequence(state.lineage, input.count);

		let batchEntered = false;
		let batchSigning: Promise<readonly Uint8Array[]> | undefined;
		let admittedIntents: readonly Readonly<{ bytes: Uint8Array; digest: Uint8Array }>[] | undefined;
		const nativeBatchAdmission = (
			intents: readonly DurableUnsignedBatchIntent[],
			sign: (index: number) => Promise<Uint8Array>,
			context?: DurableIssueBatchSignContext,
			proceed?: (index: number) => boolean
		): Promise<readonly Uint8Array[]> => {
			assertOpen();
			if (batchEntered) throw issuanceRetirementRefusal("issuance native batch job already entered");
			batchEntered = true;
			if (
				typeof sign !== "function" ||
				(proceed !== undefined && typeof proceed !== "function") ||
				!Array.isArray(intents) ||
				intents.length !== input.count
			) {
				throw invalid("native batch sign input changed");
			}
			if (session.hasReadHold("issuance")) {
				throw issuanceRetirementRefusal("join issuance native read view before signing");
			}
			const capturedContext =
				context === undefined
					? undefined
					: captureIssuanceNativeSignContext({
							...(context.expectedIssuanceImageDigest === undefined
								? {}
								: { expectedIssuanceImageDigest: context.expectedIssuanceImageDigest }),
							...(context.expectedIssuanceControlBytes === undefined
								? {}
								: { expectedIssuanceControlBytes: context.expectedIssuanceControlBytes }),
						});
			const captured = intents.map((intent, index) => {
				if (
					!isClosedDurableIssuanceRecord(intent, [
						"exactCanonicalUnsignedVertexBytes",
						...(Object.hasOwn(intent ?? {}, "planEffect") ? ["planEffect"] : []),
					])
				) {
					throw invalid("native batch intent is malformed");
				}
				const bytes = captureIssuanceNativeSignInput({
					scope: input.scope,
					exactCanonicalUnsignedVertexBytes: intent.exactCanonicalUnsignedVertexBytes,
				});
				if (bytes.sequence !== firstSeq + index) throw invalid("native batch intent sequence changed");
				const planEffect = intent.planEffect === undefined ? undefined : copySettlementPlanEffect(intent.planEffect);
				if (intent.planEffect !== undefined && planEffect === undefined) {
					throw invalid("native batch intent effect is malformed");
				}
				return {
					authorSequence: bytes.sequence,
					bytes: bytes.bytes,
					digest: bytes.digest,
					planEffect,
				};
			});
			assertDurableIssueBatchEffects(captured.map((c) => c.planEffect));
			admittedIntents = captured.map((c) => Object.freeze({ bytes: c.bytes, digest: c.digest }));
			batchSigning = session
				.runWrite(["issuance"], (db) => {
					const flushedBatchMarks = flushPendingPublishedMarksInTx(db);
					const t = OPFS_ROOM_TABLES.issuance;
					const liveLineage = readNativeLineage(db, input.scope);
					if (liveLineage.exhausted || liveLineage.next !== firstSeq) {
						throw issuanceRetirementRefusal("native batch lineage changed");
					}
					const liveSb = readSequenceBlockLineageInTx(db, input.scope);
					if (liveSb !== null && liveSb.issuedThrough < liveLineage.next) {
						throw failure(
							"ISSUANCE_RETRY_REQUIRED",
							"unresolved sequence block tail must be closed before batch issuance"
						);
					}
					const livePlan = readSettlementPlanCachedInTx(db, input.scope);
					if ((livePlan?.revision ?? null) !== input.expectedPlanRevision) {
						throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed");
					}
					const cachedPreCensus = flushedBatchMarks === 0 ? getCachedRecoveryCensus(input.scope.objectId) : undefined;
					const priorControl =
						cachedPreCensus !== undefined
							? cachedPreCensus.controlRec
							: readRetirementControlRecordInTx(db, input.scope.objectId);
					if (capturedContext?.expectedIssuanceImageDigest !== undefined) {
						const actualImageDigest =
							cachedPreCensus !== undefined
								? cachedPreCensus.image.imageDigest
								: issuanceRetirementImage(
										readRetirementRowsInTx(db, input.scope.objectId, undefined, {
											issuedCache: issuedRowCache,
											getCachedPlan: getCachedSettlementPlan,
										}),
										input.scope.objectId
									).imageDigest;
						const expectedControl = capturedContext.expectedIssuanceControlBytes;
						if (
							actualImageDigest !== capturedContext.expectedIssuanceImageDigest ||
							(expectedControl === null || expectedControl === undefined
								? priorControl !== null
								: priorControl === null || !issuanceRetirementBytesEqual(priorControl.bytes, expectedControl))
						) {
							throw issuanceRetirementRefusal("native issuance batch quote currency changed");
						}
					}
					for (const item of captured) {
						assertIssuanceRetirementRecordAllowed(db, input.scope, item.authorSequence, item.bytes, item.digest);
					}
					const [head, ...rest] = captured;
					if (head === undefined) throw invalid("native batch cannot be empty");
					const withEffects = head.planEffect !== undefined;
					if (withEffects && livePlan === null) {
						throw issuanceRetirementRefusal("native batch settlement plan is unavailable");
					}
					const incarnation =
						liveLineage.pendingUnsigned?.incarnation ?? priorControl?.control.incarnation ?? randomHex(32);
					const followingIntents = rest.map((entry) => ({
						authorSequence: entry.authorSequence,
						canonicalPreimageBytes: entry.bytes,
						digest: entry.digest,
						...(entry.planEffect === undefined ? {} : { planEffect: entry.planEffect }),
					}));
					const capacitySizingPattern = /exceed|budget|limit|maxBytes|maxRows|too large/iu;
					const throwCapacityRefusal = (kind: "byte" | "row"): never => {
						throw createDurableIssuanceFailure(
							"ISSUANCE_RETRY_REQUIRED",
							`unsigned postimage exceeds ${kind} bound`,
							"resource-exhausted"
						);
					};
					let encodedIntent: Uint8Array;
					let requested: DurableIssuancePendingUnsignedIntent;
					try {
						const intentRecord = {
							kind: "v3-issuance-pending-unsigned-1" as const,
							incarnation,
							authorSequence: head.authorSequence,
							canonicalPreimageBytes: head.bytes,
							digest: head.digest,
							phase: "entered" as const,
							...(withEffects
								? {
										planEffect: head.planEffect,
										exactCanonicalPlanBytes: encodeCanonical(livePlan, {
											maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
											maxDepth: 12,
											maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
										}),
									}
								: {}),
							...(followingIntents.length === 0 ? {} : { followingIntents }),
						};
						requested = captureIssuancePendingUnsignedIntent(intentRecord, input.scope);
						encodedIntent = encodeCanonical(intentRecord, {
							maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes,
							maxDepth: 16,
							maxItems: ISSUANCE_RETIREMENT_LIMITS.maxRows * 32,
						});
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						if (capacitySizingPattern.test(msg)) {
							throwCapacityRefusal(/row/iu.test(msg) ? "row" : "byte");
						}
						throw error;
					}
					if (liveLineage.pendingUnsigned !== undefined) {
						const existingEntered = encodeCanonical({ ...liveLineage.pendingUnsigned, phase: "entered" });
						const requestedEntered = encodeCanonical({ ...requested, phase: "entered" });
						if (!bytesEqual(existingEntered, requestedEntered)) {
							throw issuanceRetirementRefusal("another unsigned intent owns the selected ordinal");
						}
					}
					if (liveLineage.present) {
						db.prepare(`UPDATE ${t.lineages} SET pending_unsigned=? WHERE object_id=? AND author=?`).run(
							encodedIntent,
							input.scope.objectId,
							input.scope.author
						);
					} else {
						db.prepare(
							`INSERT INTO ${t.lineages}(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, ?, 0, NULL, ?)`
						).run(input.scope.objectId, input.scope.author, firstSeq, encodedIntent);
					}
					let postLogicalBytes: number;
					try {
						postLogicalBytes = checkPostPendingUnsignedByteBound(db, cachedPreCensus, input.scope, firstSeq, requested);
					} catch (error) {
						const msg = error instanceof Error ? error.message : String(error);
						if (capacitySizingPattern.test(msg)) {
							throwCapacityRefusal(/row/iu.test(msg) ? "row" : "byte");
						}
						throw error;
					}
					if (postLogicalBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes) {
						throwCapacityRefusal("byte");
					}
					bumpRetirementControlRevisionInTx(db, input.scope.objectId);
				})
				.then(async (): Promise<readonly Uint8Array[]> => {
					const signatures: Uint8Array[] = [];
					for (let i = 0; i < captured.length; i++) {
						if (i > 0 && proceed !== undefined && proceed(i) !== true) break;
						assertOpen();
						const sig = await sign(i);
						assertOpen();
						if (!(sig instanceof Uint8Array) || sig.byteLength !== 64) {
							throw invalid("native registered signature is malformed");
						}
						signatures.push(new Uint8Array(sig));
					}
					return Object.freeze(signatures);
				});
			void batchSigning.catch(() => undefined);
			return batchSigning;
		};

		let signed: readonly DurableIssueCommit[];
		try {
			signed = await buildAndSign(firstSeq, nativeBatchAdmission);
			if (batchSigning !== undefined) await batchSigning;
		} catch (error) {
			await batchSigning?.catch(() => undefined);
			throw error;
		}
		const actualCount = Array.isArray(signed) ? signed.length : input.count;
		const validated = copyAndValidateDurableIssueBatch(signed, input.scope, firstSeq, actualCount);
		if (admittedIntents !== undefined) {
			for (const [i, val] of validated.entries()) {
				const adm = admittedIntents[i];
				if (
					adm === undefined ||
					!issuanceRetirementBytesEqual(val.envelope.canonicalPreimageBytes, adm.bytes) ||
					!issuanceRetirementBytesEqual(val.envelope.digest, adm.digest)
				) {
					throw invalid("native batch candidate differs from admitted unsigned bytes");
				}
			}
		}

		await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const t = OPFS_ROOM_TABLES.issuance;
			const liveLineage = readNativeLineage(db, input.scope);
			if (liveLineage.exhausted || liveLineage.next !== firstSeq) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "lineage moved during batch sign");
			}
			const liveSb = readSequenceBlockLineageInTx(db, input.scope);
			if (liveSb !== null && liveSb.issuedThrough < liveLineage.next) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved sequence block tail must be closed before batch commit");
			}
			if (liveLineage.pendingUnsigned !== undefined) {
				const firstAdmitted = admittedIntents?.[0];
				if (
					firstAdmitted === undefined ||
					liveLineage.pendingUnsigned.authorSequence !== firstSeq ||
					!bytesEqual(liveLineage.pendingUnsigned.canonicalPreimageBytes, firstAdmitted.bytes) ||
					!bytesEqual(liveLineage.pendingUnsigned.digest, firstAdmitted.digest)
				) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent blocks batch issuance");
				}
			}
			const existingPlan = readSettlementPlanCachedInTx(db, input.scope);
			if ((existingPlan?.revision ?? null) !== input.expectedPlanRevision) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan revision changed during batch sign");
			}
			for (const commit of validated) {
				assertIssuanceRetirementRecordAllowed(
					db,
					input.scope,
					commit.authorSequence,
					commit.envelope.canonicalPreimageBytes,
					commit.envelope.digest
				);
			}
			const hasEffects = validated.some((c) => c.planEffect !== undefined);
			let nextPlan: SettlementPlan | null = null;
			if (hasEffects) {
				if (existingPlan === null) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan missing for batch effects");
				}
				nextPlan = applySettlementPlanEffects(existingPlan, validated);
			}
			const afterLineage = durableLineageAfterBatch(firstSeq, validated.length);
			if (liveLineage.present) {
				db.prepare(
					`UPDATE ${t.lineages} SET next=?, exhausted=?, pending_unsigned=NULL WHERE object_id=? AND author=?`
				).run(afterLineage.next, afterLineage.exhausted ? 1 : 0, input.scope.objectId, input.scope.author);
			} else {
				db.prepare(
					`INSERT INTO ${t.lineages}(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, ?, ?, NULL, NULL)`
				).run(input.scope.objectId, input.scope.author, afterLineage.next, afterLineage.exhausted ? 1 : 0);
			}
			db.prepare(
				`UPDATE ${t.sequenceBlockLineages} SET issued_through=?, reserved_capacity_bytes=0 WHERE object_id=? AND author=? AND issued_through=?`
			).run(afterLineage.next, input.scope.objectId, input.scope.author, firstSeq);
			const insRec = db.prepare(
				`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
			);
			const insOut = db.prepare(
				`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, 'pending')`
			);
			for (const commit of validated) {
				insRec.run(
					input.scope.objectId,
					input.scope.author,
					commit.authorSequence,
					commit.envelope.canonicalPreimageBytes,
					commit.envelope.digest,
					commit.envelope.signature
				);
				insOut.run(input.scope.objectId, input.scope.author, commit.authorSequence, commit.envelope.digest);
			}
			if (nextPlan !== null) {
				db.prepare(
					`UPDATE ${t.settlementPlans} SET revision=?, fence_sequence=?, entries_json=? WHERE object_id=? AND author=?`
				).run(
					nextPlan.revision,
					nextPlan.fenceSequence,
					settlementPlanEntriesJson(nextPlan),
					input.scope.objectId,
					input.scope.author
				);
			}
			bumpRetirementControlRevisionInTx(db, input.scope.objectId);
		});

		return Object.freeze(validated.map((c) => cloneDurableIssueCommit(c)));
	};

	const compareAndMarkOutboxPublished = async (input: DurableOutboxPublicationTransitionInput): Promise<void> => {
		assertOpen();
		if (typeof input !== "object" || input === null) throw invalid("outbox transition input must be an object");
		assertDurableIssueScope(input.scope);
		const scope = copyDurableIssueScope(input.scope);
		if (!isValidDurableAuthorSequence(input.authorSequence)) throw invalid("authorSequence must be valid");
		const authorSequence = input.authorSequence;
		const expectedDigest = copyDurableIssuanceBytes(input.digest);
		if (expectedDigest === undefined) throw invalid("digest must be non-empty bytes");

		// Read-first fast path: if no buffered published marks are pending and this row is already
		// validly marked published, skip opening a BEGIN IMMEDIATE / fsync transaction.
		// Check publish_state first so the 99% 'pending' path avoids decoding issued/plan rows twice.
		if (pendingPublishedMarks.size === 0) {
			const alreadyPublished = await session.runRead((db): boolean => {
				const t = OPFS_ROOM_TABLES.issuance;
				const rawOutbox = db
					.prepare(
						`SELECT object_id, author, author_sequence, digest, publish_state FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=?`
					)
					.get(scope.objectId, scope.author, authorSequence);
				if (rawOutbox === undefined || rawOutbox.publish_state !== "published") return false;
				const lineage = readNativeLineage(db, scope);
				const rawIssued = db
					.prepare(
						`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence=?`
					)
					.get(scope.objectId, scope.author, authorSequence);
				const consumed = durableIssuanceLineageConsumed(lineage, authorSequence);
				const pruned = durableIssuanceAddressIsPruned(lineage.prunedThroughAuthorSequence, authorSequence);
				if (rawIssued === undefined || !consumed || pruned) return false;
				const parsedIssued = copyIssuedRow(rawIssued, issuedRowCache);
				const parsedOutbox = copyOutboxRow(rawOutbox);
				if (
					parsedIssued === undefined ||
					parsedOutbox === undefined ||
					!bytesEqual(parsedIssued.digest, parsedOutbox.digest) ||
					!bytesEqual(parsedIssued.digest, expectedDigest)
				) {
					return false;
				}
				assertIssuanceRetirementRecordAllowed(
					db,
					scope,
					authorSequence,
					parsedIssued.canonicalPreimageBytes,
					parsedIssued.digest
				);
				const plan = readSettlementPlanCachedInTx(db, scope, true);
				if (plan !== null) {
					assertSettlementExpiryPublicationExclusive(plan, [{ authorSequence, publishState: "published" }]);
				}
				return true;
			});
			if (alreadyPublished) return;
		}

		await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const t = OPFS_ROOM_TABLES.issuance;
			const lineage = readNativeLineage(db, scope);
			const rawIssued = db
				.prepare(
					`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence=?`
				)
				.get(scope.objectId, scope.author, authorSequence);
			const rawOutbox = db
				.prepare(
					`SELECT object_id, author, author_sequence, digest, publish_state FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=?`
				)
				.get(scope.objectId, scope.author, authorSequence);

			const consumed = durableIssuanceLineageConsumed(lineage, authorSequence);
			const pruned = durableIssuanceAddressIsPruned(lineage.prunedThroughAuthorSequence, authorSequence);
			if (rawIssued === undefined && rawOutbox === undefined) {
				if (!consumed) throw invalid("publication address has never been issued");
				if (pruned) throw createDurableIssuanceRecordPrunedError(scope, authorSequence);
				throw failure("ISSUANCE_RECOVERY_CORRUPT", "publication closure is incomplete or malformed");
			}
			if (rawIssued === undefined || rawOutbox === undefined || !consumed || pruned) {
				throw failure("ISSUANCE_RECOVERY_CORRUPT", "publication closure is incomplete or malformed");
			}
			const parsedIssued = copyIssuedRow(rawIssued, issuedRowCache);
			const parsedOutbox = copyOutboxRow(rawOutbox);
			if (
				parsedIssued === undefined ||
				parsedOutbox === undefined ||
				!bytesEqual(parsedIssued.digest, parsedOutbox.digest)
			) {
				throw failure("ISSUANCE_RECOVERY_CORRUPT", "publication closure is incomplete or malformed");
			}
			assertIssuanceRetirementRecordAllowed(
				db,
				scope,
				authorSequence,
				parsedIssued.canonicalPreimageBytes,
				parsedIssued.digest
			);
			if (!bytesEqual(parsedIssued.digest, expectedDigest)) {
				throw invalid("publication digest does not identify the issued closure");
			}

			const plan = readSettlementPlanCachedInTx(db, scope);
			if (plan !== null) {
				assertSettlementExpiryPublicationExclusive(plan, [{ authorSequence, publishState: "published" }]);
			}
			if (parsedOutbox.publishState === "published") return;

			const res = db
				.prepare(
					`UPDATE ${t.outbox} SET publish_state='published' WHERE object_id=? AND author=? AND author_sequence=? AND publish_state='pending'`
				)
				.run(scope.objectId, scope.author, authorSequence);
			if (res.changes === 1) {
				bumpRetirementControlRevisionInTx(db, scope.objectId);
			}
		});
	};

	const readIssued = (rawScope: DurableIssueScope, authorSequence: number): Promise<DurableIssueCommit | null> =>
		syncPromise(() => {
			assertOpen();
			postponeIdlePublishFlush();
			assertDurableIssueScope(rawScope);
			if (!isValidDurableAuthorSequence(authorSequence)) throw invalid("authorSequence must be valid");
			const scope = copyDurableIssueScope(rawScope);

			const canUseCache = !session.inTransaction;
			const rev = session.ownerRevision("issuance");
			const cacheKey = JSON.stringify([scope.objectId, scope.author, authorSequence]);
			if (canUseCache) {
				if (readIssuedCacheRev !== rev) {
					readIssuedCache.clear();
					readIssuedCacheBytes = 0;
					readIssuedCacheRev = rev;
				}
				const cached = readIssuedCache.get(cacheKey);
				if (cached !== undefined) {
					return cached === null ? null : cloneDurableIssueCommit(cached);
				}
			}

			const result = session.runReadSync((db) => {
				const t = OPFS_ROOM_TABLES.issuance;
				const rawIssued = db
					.prepare(
						`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence=?`
					)
					.get(scope.objectId, scope.author, authorSequence);
				const rawOutbox = db
					.prepare(
						`SELECT object_id, author, author_sequence, digest, publish_state FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=?`
					)
					.get(scope.objectId, scope.author, authorSequence);
				const lineage = readNativeLineage(db, scope);
				const consumed = durableIssuanceLineageConsumed(lineage, authorSequence);
				const pruned = durableIssuanceAddressIsPruned(lineage.prunedThroughAuthorSequence, authorSequence);
				if (rawIssued === undefined && rawOutbox === undefined) {
					if (consumed && !pruned) {
						const sb = readSequenceBlockLineageInTx(db, scope);
						const exempt =
							sb !== null &&
							((authorSequence >= sb.issuedThrough && authorSequence < lineage.next) ||
								findCoveringGapRange(readSequenceBlockGapsInTx(db, scope), authorSequence) !== undefined);
						if (!exempt) {
							throw failure(
								"ISSUANCE_RECOVERY_CORRUPT",
								"consumed issued closure is absent above the pruning watermark"
							);
						}
					}
					return null;
				}
				const parsedIssued = rawIssued === undefined ? undefined : copyIssuedRow(rawIssued, issuedRowCache);
				const parsedOutbox = rawOutbox === undefined ? undefined : copyOutboxRow(rawOutbox);
				if (
					parsedIssued === undefined ||
					parsedOutbox === undefined ||
					!bytesEqual(parsedIssued.digest, parsedOutbox.digest) ||
					!consumed ||
					pruned
				) {
					throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored issued closure is incomplete or malformed");
				}
				return issuedCommitFromRow(parsedIssued);
			});
			if (
				canUseCache &&
				session.ownerRevision("issuance") === rev &&
				readIssuedCache.size < ISSUED_ROW_CACHE_MAX_ENTRIES
			) {
				const entryBytes = result === null ? 64 : estimateCommitBytes(result);
				if (readIssuedCacheBytes + entryBytes <= READ_ISSUED_CACHE_MAX_BYTES) {
					readIssuedCache.set(cacheKey, result === null ? null : cloneDurableIssueCommit(result));
					readIssuedCacheBytes += entryBytes;
				}
			}
			return result;
		});

	const readLineage = (rawScope: DurableIssueScope): Promise<DurableLineage> =>
		syncPromise(() => {
			assertOpen();
			assertDurableIssueScope(rawScope);
			const scope = copyDurableIssueScope(rawScope);
			return session.runReadSync((db) => {
				const lineage = readNativeLineage(db, scope);
				return Object.freeze({ next: lineage.next, exhausted: lineage.exhausted });
			});
		});

	const readOutboxPage = (input?: DurableOutboxPageInput): Promise<readonly DurableIssuanceOutboxRecord[]> =>
		syncPromise(() => {
			assertOpen();
			postponeIdlePublishFlush();
			const limit = input?.limit ?? DEFAULT_DURABLE_ISSUANCE_PAGE_LIMIT;
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT) {
				throw invalid("limit must be a valid positive integer within maximum page limit");
			}
			const scopeFilter = input?.scope !== undefined ? copyDurableIssueScope(input.scope) : undefined;
			const afterKey = input?.afterKey ?? null;

			const canUseCache = !session.inTransaction && pendingPublishedMarks.size === 0;
			const rev = session.ownerRevision("issuance");
			const pageKey = JSON.stringify([
				scopeFilter === undefined ? null : [scopeFilter.objectId, scopeFilter.author],
				afterKey,
				limit,
			]);
			if (canUseCache) {
				if (readOutboxPageCacheRev !== rev) {
					readOutboxPageCache.clear();
					readOutboxPageCacheBytes = 0;
					readOutboxPageCacheRev = rev;
				}
				const cachedPage = readOutboxPageCache.get(pageKey);
				if (cachedPage !== undefined) {
					return Object.freeze(
						cachedPage.map((entry) =>
							Object.freeze({
								commit: cloneDurableIssueCommit(entry.commit),
								publishState: entry.publishState,
							})
						)
					);
				}
			}

			const result = session.runReadSync((db) => {
				const t = OPFS_ROOM_TABLES.issuance;
				let where = "";
				const params: Array<string | number> = [];
				if (scopeFilter !== undefined) {
					if (afterKey !== null) {
						if (
							scopeFilter.objectId < afterKey[0] ||
							(scopeFilter.objectId === afterKey[0] && scopeFilter.author < afterKey[1])
						) {
							return Object.freeze([]);
						}
						if (scopeFilter.objectId === afterKey[0] && scopeFilter.author === afterKey[1]) {
							where = " WHERE o.object_id = ? AND o.author = ? AND o.author_sequence > ?";
							params.push(scopeFilter.objectId, scopeFilter.author, afterKey[2]);
						} else {
							where = " WHERE o.object_id = ? AND o.author = ?";
							params.push(scopeFilter.objectId, scopeFilter.author);
						}
					} else {
						where = " WHERE o.object_id = ? AND o.author = ?";
						params.push(scopeFilter.objectId, scopeFilter.author);
					}
				} else if (afterKey !== null) {
					where =
						" WHERE (o.object_id > ? OR (o.object_id = ? AND (o.author > ? OR (o.author = ? AND o.author_sequence > ?))))";
					params.push(afterKey[0], afterKey[0], afterKey[1], afterKey[1], afterKey[2]);
				}
				params.push(limit);
				const sql = `SELECT o.object_id, o.author, o.author_sequence, o.digest AS outbox_digest, o.publish_state, r.canonical_preimage, r.digest, r.signature FROM ${t.outbox} o LEFT JOIN ${t.issuedRecords} r ON o.object_id=r.object_id AND o.author=r.author AND o.author_sequence=r.author_sequence${where} ORDER BY o.object_id, o.author, o.author_sequence LIMIT ?`;
				const rows = db.prepare(sql).all(...params);

				const records: DurableIssuanceOutboxRecord[] = [];
				for (const r of rows) {
					const outRow = copyOutboxRow({
						object_id: r.object_id,
						author: r.author,
						author_sequence: r.author_sequence,
						digest: r.outbox_digest,
						publish_state: r.publish_state,
					});
					const issRow = copyIssuedRow(
						{
							object_id: r.object_id,
							author: r.author,
							author_sequence: r.author_sequence,
							canonical_preimage: r.canonical_preimage,
							digest: r.digest,
							signature: r.signature,
						},
						issuedRowCache
					);
					if (outRow === undefined || issRow === undefined || !bytesEqual(outRow.digest, issRow.digest)) {
						throw failure("ISSUANCE_RECOVERY_CORRUPT", "outbox/issued record pair is inconsistent");
					}
					if (
						afterKey !== null &&
						compareDurableIssuanceCompoundKeys([outRow.objectId, outRow.author, outRow.authorSequence], afterKey) <= 0
					) {
						continue;
					}
					// Under a native read hold, preserve durable SQLite outbox state consistent with
					// readBoundedRecoveryCensus rather than overlaying uncommitted buffered marks.
					// Even outside a read hold, verify settlement expiry/publication exclusivity
					// against the current durable plan before overlaying a buffered mark.
					const bufferedMark =
						pendingPublishedMarks.size > 0 && !session.hasReadHold("issuance")
							? pendingPublishedMarks.get(JSON.stringify([outRow.objectId, outRow.author, outRow.authorSequence]))
							: undefined;
					let effectivePublishState = outRow.publishState;
					if (bufferedMark !== undefined && bytesEqual(bufferedMark.digest, outRow.digest)) {
						const plan = readSettlementPlanCachedInTx(db, { objectId: outRow.objectId, author: outRow.author });
						let overlayAllowed = true;
						if (plan !== null) {
							try {
								assertSettlementExpiryPublicationExclusive(plan, [
									{ authorSequence: outRow.authorSequence, publishState: "published" },
								]);
							} catch {
								overlayAllowed = false;
							}
						}
						if (overlayAllowed) {
							effectivePublishState = "published";
						}
					}
					records.push(
						Object.freeze({
							commit: issuedCommitFromRow(issRow),
							publishState: effectivePublishState,
						})
					);
				}
				return Object.freeze(records);
			});
			if (
				canUseCache &&
				session.ownerRevision("issuance") === rev &&
				readOutboxPageCache.size < READ_OUTBOX_PAGE_CACHE_MAX_PAGES
			) {
				let pageBytes = 128;
				for (const entry of result) {
					pageBytes += estimateCommitBytes(entry.commit);
				}
				if (readOutboxPageCacheBytes + pageBytes <= READ_OUTBOX_PAGE_CACHE_MAX_BYTES) {
					readOutboxPageCache.set(
						pageKey,
						Object.freeze(
							result.map((entry) =>
								Object.freeze({
									commit: cloneDurableIssueCommit(entry.commit),
									publishState: entry.publishState,
								})
							)
						)
					);
					readOutboxPageCacheBytes += pageBytes;
				}
			}
			return result;
		});

	const readSettlementPlan = (rawScope: DurableIssueScope): Promise<SettlementPlan | null> =>
		syncPromise(() => {
			assertOpen();
			postponeIdlePublishFlush();
			assertDurableIssueScope(rawScope);
			const scope = copyDurableIssueScope(rawScope);
			const cached = !session.inTransaction ? getCachedSettlementPlan(scope) : undefined;
			if (cached !== undefined) {
				return cached === null ? null : cloneSettlementPlan(cached);
			}
			return session.readStep((db) => {
				const plan = readSettlementPlanCachedInTx(db, scope, true);
				return plan === null ? null : cloneSettlementPlan(plan);
			});
		});

	const transactWriteSettlementPlan = async (rawInput: unknown): Promise<SettlementPlan> => {
		assertOpen();
		const input = captureSettlementPlanWriteInput(rawInput);
		// Flush buffered publication marks independently BEFORE attempting the settlement-plan write,
		// so a rejected expiry plan rollback can never lose publication evidence that justified rejection.
		if (pendingPublishedMarks.size > 0) {
			await flushPendingPublishedMarks();
		}

		return session.runWrite(["issuance"], (db) => {
			const flushed = flushPendingPublishedMarksInTx(db);
			const t = OPFS_ROOM_TABLES.issuance;
			const existing = readSettlementPlanCachedInTx(db, input.scope);
			if (input.expectedRevision === null) {
				if (existing !== null) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan already exists");
				}
			} else {
				if (existing === null || existing.revision !== input.expectedRevision) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan expected revision mismatch");
				}
			}
			assertSettlementPlanProgressTransition(existing ?? null, input.plan, input.declineHandBack);

			const expiryOutboxStates: Array<{ authorSequence: number; publishState: "pending" | "published" }> = [];
			const outboxStateStmt = db.prepare(
				`SELECT publish_state FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=?`
			);
			for (const entry of input.plan.entries) {
				if (entry.sourceObjectId !== undefined || !settlementEntryIsAuthenticatedExpiry(entry)) continue;
				const row = outboxStateStmt.get(input.scope.objectId, input.scope.author, entry.sourceSequence);
				if (row === undefined) continue;
				if (row.publish_state !== "pending" && row.publish_state !== "published") {
					throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored outbox publication state is malformed");
				}
				expiryOutboxStates.push({
					authorSequence: entry.sourceSequence,
					publishState: row.publish_state,
				});
			}
			assertSettlementExpiryPublicationExclusive(input.plan, expiryOutboxStates);

			const rec = readRetirementControlRecordInTx(db, input.scope.objectId);
			if (rec !== null) {
				const cached = flushed === 0 ? getCachedRecoveryCensus(input.scope.objectId) : undefined;
				const rows =
					cached !== undefined
						? cached.rows
						: readRetirementRowsInTx(db, input.scope.objectId, undefined, {
								issuedCache: issuedRowCache,
								getCachedPlan: getCachedSettlementPlan,
							});
				assertIssuanceRetirementPlanAllowed(rec.control, input.plan, rows);
			}

			const json = settlementPlanEntriesJson(input.plan);
			if (existing === null) {
				db.prepare(
					`INSERT INTO ${t.settlementPlans}(object_id, author, revision, fence_sequence, entries_json) VALUES (?, ?, ?, ?, ?)`
				).run(input.scope.objectId, input.scope.author, input.plan.revision, input.plan.fenceSequence, json);
			} else {
				db.prepare(
					`UPDATE ${t.settlementPlans} SET revision=?, fence_sequence=?, entries_json=? WHERE object_id=? AND author=?`
				).run(input.plan.revision, input.plan.fenceSequence, json, input.scope.objectId, input.scope.author);
			}
			bumpRetirementControlRevisionInTx(db, input.scope.objectId);
			return cloneSettlementPlan(input.plan);
		});
	};

	// ============================================================================
	// Maintenance Capability (Pruning, Recovery Census, Native Sign Admission)
	// ============================================================================

	const enrolledRecoveryCensus = new WeakMap<
		DurableIssuanceRecoveryCensus,
		Readonly<{ objectId: string; revision: number }>
	>();

	const detachRetirementControl = (
		rec: ReturnType<typeof readRetirementControlRecordInTx>
	): DurableIssuanceRetirementControl | null =>
		rec === null ? null : decodeIssuanceRetirementControl(new Uint8Array(rec.bytes));

	const readBoundedRecoveryCensusImpl = async (rawInput: unknown): Promise<DurableIssuanceRecoveryCensus> => {
		assertOpen();
		postponeIdlePublishFlush();
		const input = captureDurableIssuanceRecoveryCensusInput(rawInput);
		if (pendingPublishedMarks.size > 0 && !session.hasReadHold("issuance") && !session.inTransaction) {
			await flushPendingPublishedMarks();
		}
		const currentRev = session.ownerRevision("issuance");
		const cached = !session.inTransaction ? getCachedRecoveryCensus(input.objectId) : undefined;
		let observation: DurableIssuanceRecoveryCensus;
		if (cached !== undefined && cached.revision === currentRev) {
			if (cached.rowCount > input.limits.maxRows) {
				throw issuanceRetirementRefusal("issuance recovery census exceeds row entitlement");
			}
			if (cached.approxBytes > input.limits.maxBytes || cached.image.logicalBytes > input.limits.maxBytes) {
				throw issuanceRetirementRefusal("issuance recovery census exceeds byte entitlement");
			}
			observation = Object.freeze({
				rows: cloneIssuanceRetirementRows(cached.rows),
				image: cached.image,
				control: detachRetirementControl(cached.controlRec),
			});
		} else {
			observation = session.runReadSync((db) => {
				const statsOut = { rowCount: 0, approxBytes: 0 };
				const rows = readRetirementRowsInTx(db, input.objectId, input.limits, {
					issuedCache: issuedRowCache,
					getCachedPlan: getCachedSettlementPlan,
					statsOut,
				});
				const controlRec = readRetirementControlRecordInTx(db, input.objectId);
				const image = issuanceRetirementImage(rows, input.objectId);
				if (image.logicalBytes > input.limits.maxBytes) {
					throw issuanceRetirementRefusal("issuance recovery census exceeds byte entitlement");
				}
				const frozenRows: IssuanceRetirementRows = Object.freeze({
					lineages: Object.freeze(rows.lineages),
					issued: Object.freeze(rows.issued),
					outbox: Object.freeze(rows.outbox),
					plans: Object.freeze(rows.plans),
				});
				if (!session.inTransaction && pendingPublishedMarks.size === 0) {
					if (recoveryCensusCacheRev !== currentRev) {
						recoveryCensusCache.clear();
						recoveryCensusCacheRev = currentRev;
					} else if (recoveryCensusCache.size >= 64) {
						recoveryCensusCache.clear();
					}
					recoveryCensusCache.set(
						input.objectId,
						Object.freeze({
							revision: currentRev,
							rows: frozenRows,
							image,
							controlRec,
							rowCount: statsOut.rowCount,
							approxBytes: statsOut.approxBytes,
						})
					);
				}
				return Object.freeze({
					rows: cloneIssuanceRetirementRows(frozenRows),
					image,
					control: detachRetirementControl(controlRec),
				});
			});
		}
		if (session.hasReadHold("issuance")) {
			enrolledRecoveryCensus.set(observation, Object.freeze({ objectId: input.objectId, revision: currentRev }));
		}
		return observation;
	};

	const readBoundedRecoveryCensus: DurableIssuanceRecoveryCensusReader = (input) =>
		readBoundedRecoveryCensusImpl(input);
	Object.defineProperty(readBoundedRecoveryCensus, "captureCurrentProbe", {
		value: function (
			this: DurableIssuanceRecoveryCensusReader,
			input: DurableIssuanceRecoveryCensusInput,
			observation: DurableIssuanceRecoveryCensus
		): DurableIssuanceRecoveryCensusCurrentProbe | undefined {
			if (this !== readBoundedRecoveryCensus || closed || session.closed) return undefined;
			const enrolled = enrolledRecoveryCensus.get(observation);
			if (enrolled === undefined || enrolled.objectId !== input.objectId) return undefined;
			enrolledRecoveryCensus.delete(observation);
			if (!session.hasReadHold("issuance")) return undefined;
			const capturedRevision = enrolled.revision;
			const probe: DurableIssuanceRecoveryCensusCurrentProbe = Object.freeze({
				checkCurrent: function (this: DurableIssuanceRecoveryCensusCurrentProbe): Promise<boolean> {
					if (this !== probe) return Promise.reject(invalid("native census probe is foreign"));
					return syncPromise(() => {
						if (closed || session.closed || !session.hasReadHold("issuance")) return false;
						return session.ownerRevision("issuance") === capturedRevision;
					});
				},
			});
			return probe;
		},
	});
	Object.freeze(readBoundedRecoveryCensus);

	const signReleases = new Set<() => Promise<void>>();

	const withNativeSignAdmission = async (rawInput: unknown, sign: () => Promise<Uint8Array>): Promise<Uint8Array> => {
		assertOpen();
		const captured = captureIssuanceNativeSignInput(rawInput);
		if (typeof sign !== "function") throw invalid("native sign continuation must be a function");
		if (session.hasReadHold("issuance")) {
			throw issuanceRetirementRefusal("issuance native read view already held");
		}
		const held = await session.acquireNativeReadReservation("issuance", { objectId: captured.scope.objectId });
		const release = (): Promise<void> => held.release();
		signReleases.add(release);
		try {
			return await joinIssuanceNativeSign(
				async () => {
					assertOpen();
					await held.check();
					session.runReadSync((db) => {
						const lineage = readNativeLineage(db, captured.scope);
						if (lineage.exhausted || lineage.next !== captured.sequence) {
							throw issuanceRetirementRefusal("native sign lineage changed");
						}
						assertIssuanceRetirementRecordAllowed(
							db,
							captured.scope,
							captured.sequence,
							captured.bytes,
							captured.digest
						);
					});
				},
				release,
				sign
			);
		} finally {
			signReleases.delete(release);
		}
	};

	const readRetirementPlanBefore = (input: Readonly<{ objectId: string }>): Promise<Uint8Array | null> =>
		syncPromise(() => {
			assertOpen();
			const objectId = captureIssuanceRetirementObject(input);
			return session.readStep((db) => {
				const t = OPFS_ROOM_TABLES.issuance;
				const row = db.prepare(`SELECT record FROM ${t.retirementPlanBefore} WHERE object_id=?`).get(objectId);
				return row?.record instanceof Uint8Array ? new Uint8Array(row.record) : null;
			});
		});

	const inspectPruningState = (rawScope: DurableIssueScope): Promise<DurableIssuancePruningState> =>
		syncPromise(() => {
			assertOpen();
			assertDurableIssueScope(rawScope);
			const scope = copyDurableIssueScope(rawScope);
			return session.readStep((db) => {
				const lineage = readNativeLineage(db, scope);
				return createDurableIssuancePruningState(
					scope,
					{ next: lineage.next, exhausted: lineage.exhausted },
					lineage.prunedThroughAuthorSequence
				);
			});
		});

	const prunePrefixInternal = async (
		rawInput: unknown,
		authenticatedOnly: boolean
	): Promise<DurableIssuancePruningReceipt> => {
		assertOpen();
		const input = captureDurableIssuancePruningInput(rawInput);

		return session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const t = OPFS_ROOM_TABLES.issuance;
			const lineage = readNativeLineage(db, input.scope);
			if (!durableIssuanceLineagesEqual({ next: lineage.next, exhausted: lineage.exhausted }, input.expectedLineage)) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "lineage changed before pruning");
			}
			if (lineage.prunedThroughAuthorSequence !== input.expectedPrunedThroughAuthorSequence) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "pruning watermark changed before pruning");
			}
			const plan = readSettlementPlanCachedInTx(db, input.scope);
			if (authenticatedOnly && plan !== null) {
				if (!settlementPlanPermitsAuthenticatedPruning(plan)) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "settlement plan does not permit authenticated pruning");
				}
			}
			const fromSeq = lineage.prunedThroughAuthorSequence === null ? 0 : lineage.prunedThroughAuthorSequence + 1;
			const controlRec = readRetirementControlRecordInTx(db, input.scope.objectId);
			if (controlRec !== null) {
				assertIssuanceRetirementPruningAllowed(controlRec.control, input.scope, fromSeq, input.throughAuthorSequence);
				const plans = readAllSettlementPlansInTx(db, input.scope.objectId, getCachedSettlementPlan);
				assertIssuanceInheritedTargetPruningAllowed(plans, input.scope, fromSeq, input.throughAuthorSequence);
			}
			const floor = lineage.prunedThroughAuthorSequence;
			if (floor !== null && input.throughAuthorSequence <= floor) {
				return createDurableIssuancePruningReceipt(input, { next: lineage.next, exhausted: lineage.exhausted }, null);
			}

			const prunedOutboxRows = db
				.prepare(
					`SELECT object_id, author, author_sequence, digest, publish_state FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence <= ? ORDER BY author_sequence`
				)
				.all(input.scope.objectId, input.scope.author, input.throughAuthorSequence);
			const outboxDigestBySeq = new Map<number, Uint8Array>();
			for (const row of prunedOutboxRows) {
				const parsed = copyOutboxRow(row);
				if (parsed === undefined) {
					throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored outbox row is malformed");
				}
				if (parsed.publishState !== "published") {
					throw failure("ISSUANCE_RETRY_REQUIRED", "cannot prune unpublished outbox entries");
				}
				outboxDigestBySeq.set(parsed.authorSequence, parsed.digest);
			}

			const prunedIssuedRows = db
				.prepare(
					`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence <= ? ORDER BY author_sequence`
				)
				.all(input.scope.objectId, input.scope.author, input.throughAuthorSequence);
			let deletedFrom: number | null = null;
			for (const row of prunedIssuedRows) {
				const parsed = copyIssuedRow(row, issuedRowCache);
				if (parsed === undefined) {
					throw failure("ISSUANCE_RECOVERY_CORRUPT", "stored issued record is malformed");
				}
				const outboxDigest = outboxDigestBySeq.get(parsed.authorSequence);
				if (outboxDigest !== undefined && !bytesEqual(parsed.digest, outboxDigest)) {
					throw failure("ISSUANCE_RECOVERY_CORRUPT", "outbox digest differs from issued record");
				}
				if (deletedFrom === null) deletedFrom = parsed.authorSequence;
			}

			db.prepare(`DELETE FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence <= ?`).run(
				input.scope.objectId,
				input.scope.author,
				input.throughAuthorSequence
			);
			db.prepare(`DELETE FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence <= ?`).run(
				input.scope.objectId,
				input.scope.author,
				input.throughAuthorSequence
			);
			db.prepare(`DELETE FROM ${t.sequenceBlockGaps} WHERE object_id=? AND author=? AND gap_to <= ?`).run(
				input.scope.objectId,
				input.scope.author,
				input.throughAuthorSequence + 1
			);
			session.onWriteCommit(() => {
				clearSessionIssuedRowCache(issuedRowCache);
			});

			if (lineage.present) {
				db.prepare(`UPDATE ${t.lineages} SET pruned_through_author_sequence=? WHERE object_id=? AND author=?`).run(
					input.throughAuthorSequence,
					input.scope.objectId,
					input.scope.author
				);
			}
			bumpRetirementControlRevisionInTx(db, input.scope.objectId);
			return createDurableIssuancePruningReceipt(
				input,
				{ next: lineage.next, exhausted: lineage.exhausted },
				deletedFrom
			);
		});
	};

	const fastForwardRestoredLineage = async (
		rawInput: unknown
	): Promise<DurableIssuanceRestoredLineageFastForwardReceipt> => {
		assertOpen();
		const captured = captureDurableIssuanceRestoredLineageFastForwardInput(rawInput);
		const t = OPFS_ROOM_TABLES.issuance;
		const receipt = await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const current = readNativeLineage(db, captured.scope);
			const lineage = { exhausted: current.exhausted, next: current.next };
			if (
				current.prunedThroughAuthorSequence !== captured.expectedPrunedThroughAuthorSequence ||
				!durableIssuanceLineagesEqual(lineage, captured.expectedLineage)
			) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "restored-lineage fast-forward state changed");
			}
			if (current.exhausted) {
				throw failure("ISSUANCE_EXHAUSTED", "author sequence lineage is exhausted");
			}
			const existingSb = readSequenceBlockLineageInTx(db, captured.scope);
			const effectiveNext = existingSb !== null ? existingSb.issuedThrough : current.next;
			if (effectiveNext > captured.admittedAuthorSequence) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "local lineage is already above the admitted frontier");
			}
			if (
				current.pendingUnsigned !== undefined &&
				current.pendingUnsigned.authorSequence > captured.admittedAuthorSequence
			) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent above admitted frontier");
			}
			const targetNext = captured.admittedAuthorSequence + 1;
			let nextWatermark = current.prunedThroughAuthorSequence;
			if (effectiveNext === 0) {
				nextWatermark = captured.admittedAuthorSequence;
				if (current.present) {
					db.prepare(
						`UPDATE ${t.lineages} SET next=?, exhausted=0, pruned_through_author_sequence=?, pending_unsigned=NULL WHERE object_id=? AND author=?`
					).run(targetNext, nextWatermark, captured.scope.objectId, captured.scope.author);
				} else {
					db.prepare(
						`INSERT INTO ${t.lineages}(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, ?, 0, ?, NULL)`
					).run(captured.scope.objectId, captured.scope.author, targetNext, nextWatermark);
				}
			} else {
				db.prepare(
					`UPDATE ${t.lineages} SET next=?, exhausted=0, pending_unsigned=NULL WHERE object_id=? AND author=?`
				).run(targetNext, captured.scope.objectId, captured.scope.author);
				db.prepare(
					`INSERT INTO ${t.sequenceBlockLineages}(object_id, author, issued_through, reserved_max_row_bytes, reserved_capacity_bytes, strict_only) VALUES (?, ?, ?, ?, 0, 1) ON CONFLICT(object_id, author) DO UPDATE SET issued_through=excluded.issued_through, reserved_max_row_bytes=excluded.reserved_max_row_bytes, reserved_capacity_bytes=0, strict_only=1`
				).run(captured.scope.objectId, captured.scope.author, targetNext, SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES);
				db.prepare(
					`INSERT INTO ${t.sequenceBlockGaps}(object_id, author, gap_from, gap_to, gap_sequence, max_row_bytes) VALUES (?, ?, ?, ?, ?, ?)`
				).run(
					captured.scope.objectId,
					captured.scope.author,
					effectiveNext,
					targetNext,
					targetNext,
					SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES
				);
			}
			db.prepare(`DELETE FROM ${t.settlementPlans} WHERE object_id=? AND author=?`).run(
				captured.scope.objectId,
				captured.scope.author
			);
			return createDurableIssuanceRestoredLineageFastForwardReceipt(captured, effectiveNext, nextWatermark);
		});
		activeBlocks.delete(sequenceBlockScopeKey(captured.scope));
		return receipt;
	};

	// ============================================================================
	// Sequence Blocks Capability (authorSequenceBlocks: 1..N)
	// ============================================================================

	const inspectSequenceBlockState = (rawScope: DurableIssueScope): Promise<DurableIssuanceSequenceBlockState> =>
		syncPromise(() => {
			assertOpen();
			assertDurableIssueScope(rawScope);
			const scope = copyDurableIssueScope(rawScope);
			const key = sequenceBlockScopeKey(scope);
			return session.readStep((db) => {
				const lineage = readNativeLineage(db, scope);
				const sb = readSequenceBlockLineageInTx(db, scope);
				const gaps = readSequenceBlockGapsInTx(db, scope);
				const mem = activeBlocks.get(key);
				const issuedThrough = sb?.issuedThrough ?? lineage.next;
				const owedRange =
					mem === undefined && issuedThrough < lineage.next
						? Object.freeze({ from: issuedThrough, to: lineage.next })
						: null;
				return Object.freeze({
					scope,
					lineage: Object.freeze({ next: lineage.next, exhausted: lineage.exhausted }),
					formatVersion: SEQUENCE_BLOCK_FORMAT_VERSION,
					issuedThrough,
					owedRange,
					activeReservation:
						mem === undefined
							? null
							: Object.freeze({
									from: mem.from,
									to: mem.to,
									cursor: mem.cursor,
									maxRowBytes: mem.maxRowBytes,
									reservedBytes: mem.reservedBytes,
								}),
					abandonedRanges: Object.freeze(
						gaps.map((g) => Object.freeze({ from: g.from, to: g.to, gapSequence: g.gapSequence }))
					),
					...(sb?.strictOnly ? { strictOnly: true } : {}),
				});
			});
		});

	const reserveBlock = async (rawInput: DurableIssuanceReserveBlockInput): Promise<DurableIssuanceReservedBlock> => {
		assertOpen();
		const captured = captureReserveBlockInput(rawInput);
		const scope = copyDurableIssueScope(captured.scope);
		const blockSize = captured.blockSize ?? SEQUENCE_BLOCK_DEFAULT_SIZE;
		const maxRowBytes = captured.maxRowBytes ?? SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES;
		if (
			!Number.isSafeInteger(blockSize) ||
			blockSize < 1 ||
			blockSize > SEQUENCE_BLOCK_MAX_SIZE ||
			!Number.isSafeInteger(maxRowBytes) ||
			maxRowBytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
			maxRowBytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
		) {
			throw invalid("invalid sequence block reservation bounds");
		}
		const key = sequenceBlockScopeKey(scope);
		const t = OPFS_ROOM_TABLES.issuance;

		const reserved = await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const lineage = readNativeLineage(db, scope);
			if (lineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "lineage is exhausted");
			if (lineage.pendingUnsigned !== undefined) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent blocks sequence reservation");
			}
			const existingSb = readSequenceBlockLineageInTx(db, scope);
			if (existingSb !== null && existingSb.issuedThrough < lineage.next) {
				throw failure(
					"ISSUANCE_RETRY_REQUIRED",
					"abandoned sequence block range must be closed with a gap record first"
				);
			}
			const from = lineage.next;
			const to = from + blockSize;
			if (!isValidDurableAuthorSequence(to)) {
				throw failure("ISSUANCE_EXHAUSTED", "sequence block exceeds max safe integer");
			}
			const chargeBytes = sequenceBlockCapacityChargeBytes(blockSize, maxRowBytes, true);
			const usage = computeObjectUsageInTx(db, scope.objectId, scope);
			if (
				usage.totalRows + (lineage.present ? 0 : 1) + blockSize * 2 + 2 > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
				usage.totalBytes + chargeBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes
			) {
				throw createDurableIssuanceFailure(
					"ISSUANCE_RETRY_REQUIRED",
					"sequence block capacity pre-charge exceeds issuance store limits",
					"resource-exhausted"
				);
			}

			if (lineage.present) {
				db.prepare(`UPDATE ${t.lineages} SET next=?, pending_unsigned=NULL WHERE object_id=? AND author=?`).run(
					to,
					scope.objectId,
					scope.author
				);
			} else {
				db.prepare(
					`INSERT INTO ${t.lineages}(object_id, author, next, exhausted, pruned_through_author_sequence, pending_unsigned) VALUES (?, ?, ?, 0, NULL, NULL)`
				).run(scope.objectId, scope.author, to);
			}

			const issuedThrough = existingSb?.issuedThrough ?? from;
			const strictOnly = captured.strictOnly === true || blockSize === 1 ? 1 : existingSb?.strictOnly ? 1 : 0;
			if (existingSb === null) {
				db.prepare(
					`INSERT INTO ${t.sequenceBlockLineages}(object_id, author, issued_through, reserved_max_row_bytes, reserved_capacity_bytes, strict_only) VALUES (?, ?, ?, ?, ?, ?)`
				).run(scope.objectId, scope.author, issuedThrough, maxRowBytes, chargeBytes, strictOnly);
			} else {
				db.prepare(
					`UPDATE ${t.sequenceBlockLineages} SET issued_through=?, reserved_max_row_bytes=?, reserved_capacity_bytes=?, strict_only=? WHERE object_id=? AND author=?`
				).run(issuedThrough, maxRowBytes, chargeBytes, strictOnly, scope.objectId, scope.author);
			}
			bumpRetirementControlRevisionInTx(db, scope.objectId);
			return { from, to, issuedThrough, maxRowBytes, reservedBytes: chargeBytes };
		});

		activeBlocks.set(key, {
			scope,
			from: reserved.from,
			to: reserved.to,
			cursor: reserved.from,
			maxRowBytes: reserved.maxRowBytes,
			reservedBytes: reserved.reservedBytes,
			unsaved: [],
		});

		return Object.freeze({
			scope,
			from: reserved.from,
			to: reserved.to,
			issuedThrough: reserved.issuedThrough,
			maxRowBytes: reserved.maxRowBytes,
			reservedBytes: reserved.reservedBytes,
		});
	};

	const signFromBlock = async (input: DurableIssuanceSignFromBlockInput): Promise<DurableIssueCommit> => {
		assertOpen();
		assertDurableIssueScope(input.scope);
		const scope = copyDurableIssueScope(input.scope);
		const key = sequenceBlockScopeKey(scope);
		const block = activeBlocks.get(key);
		if (block === undefined || block.cursor >= block.to) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "no active reserved sequence block");
		}
		if (block.unsaved.length >= SEQUENCE_BLOCK_MAX_UNSAVED_ROWS) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "unsaved sequence block buffer full");
		}
		const seq = block.cursor;
		const signed = await input.buildAndSign(seq);
		assertOpen();
		const currentBlock = activeBlocks.get(key);
		if (
			currentBlock !== block ||
			currentBlock.cursor !== seq ||
			currentBlock.to !== block.to ||
			currentBlock.unsaved.length >= SEQUENCE_BLOCK_MAX_UNSAVED_ROWS
		) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "active sequence block changed during signing");
		}
		const validated = copyAndValidateDurableIssueCommit(signed, scope, seq);
		if (validated.envelope.canonicalPreimageBytes.byteLength > block.maxRowBytes) {
			throw failure("ISSUANCE_COMMIT_INVALID", "signed row exceeds reserved maxRowBytes");
		}
		block.cursor = seq + 1;
		block.unsaved.push(validated);
		return cloneDurableIssueCommit(validated);
	};

	const flushIssued = async (input: DurableIssuanceFlushIssuedInput): Promise<readonly DurableIssueCommit[]> => {
		assertOpen();
		assertDurableIssueScope(input.scope);
		const scope = copyDurableIssueScope(input.scope);
		const key = sequenceBlockScopeKey(scope);
		const block = activeBlocks.get(key);
		const commits: DurableIssueCommit[] =
			input.commits !== undefined
				? input.commits.map((c) => copyAndValidateDurableIssueCommit(c, scope, c.authorSequence))
				: block !== undefined
					? [...block.unsaved]
					: [];
		if (commits.length === 0) return Object.freeze([]);

		const publishState = input.publishState ?? "pending";
		const t = OPFS_ROOM_TABLES.issuance;

		await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const lineage = readNativeLineage(db, scope);
			if (lineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "issuance lineage is exhausted");
			const sb = readSequenceBlockLineageInTx(db, scope);
			if (sb === null) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "no active sequence block lineage for flushIssued");
			}
			const sorted = [...commits].sort((a, b) => a.authorSequence - b.authorSequence);
			let expectedNext = sb.issuedThrough;
			for (const c of sorted) {
				if (c.authorSequence < 0 || c.authorSequence >= lineage.next) {
					throw failure("ISSUANCE_RETRY_REQUIRED", "flushed sequence lies outside reserved block");
				}
				if (c.envelope.canonicalPreimageBytes.byteLength > sb.reservedMaxRowBytes) {
					throw failure("ISSUANCE_COMMIT_INVALID", "flushed row exceeds reserved maxRowBytes");
				}
				if (c.authorSequence >= sb.issuedThrough) {
					if (c.authorSequence !== expectedNext) {
						throw failure("ISSUANCE_RETRY_REQUIRED", "flushed sequence block commits must be contiguous");
					}
					expectedNext++;
				}
			}
			const checkRec = db.prepare(
				`SELECT canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence=?`
			);
			const insRec = db.prepare(
				`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
			);
			const checkOut = db.prepare(
				`SELECT digest FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=?`
			);
			const insOut = db.prepare(
				`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, ?)`
			);
			let maxSeq = -1;
			for (const c of sorted) {
				const existing = checkRec.get(scope.objectId, scope.author, c.authorSequence);
				if (existing !== undefined) {
					if (
						!(existing.canonical_preimage instanceof Uint8Array) ||
						!bytesEqual(existing.canonical_preimage, c.envelope.canonicalPreimageBytes) ||
						!(existing.digest instanceof Uint8Array) ||
						!bytesEqual(existing.digest, c.envelope.digest) ||
						!(existing.signature instanceof Uint8Array) ||
						!bytesEqual(existing.signature, c.envelope.signature)
					) {
						throw failure("ISSUANCE_COMMIT_INVALID", "flushed record conflicts with stored issued record");
					}
				} else {
					assertIssuanceRetirementRecordAllowed(
						db,
						scope,
						c.authorSequence,
						c.envelope.canonicalPreimageBytes,
						c.envelope.digest
					);
					insRec.run(
						scope.objectId,
						scope.author,
						c.authorSequence,
						c.envelope.canonicalPreimageBytes,
						c.envelope.digest,
						c.envelope.signature
					);
					if (checkOut.get(scope.objectId, scope.author, c.authorSequence) === undefined) {
						insOut.run(scope.objectId, scope.author, c.authorSequence, c.envelope.digest, publishState);
					}
				}
				if (c.authorSequence > maxSeq) maxSeq = c.authorSequence;
			}
			if (maxSeq >= 0) {
				const newIssuedThrough = Math.max(sb.issuedThrough, maxSeq + 1);
				const remaining = Math.max(0, lineage.next - newIssuedThrough);
				const remainingBytes =
					remaining > 0 ? sequenceBlockCapacityChargeBytes(remaining, sb.reservedMaxRowBytes, true) : 0;
				db.prepare(
					`UPDATE ${t.sequenceBlockLineages} SET issued_through=?, reserved_capacity_bytes=? WHERE object_id=? AND author=?`
				).run(newIssuedThrough, remainingBytes, scope.objectId, scope.author);
				bumpRetirementControlRevisionInTx(db, scope.objectId);
			}
			if (block !== undefined && maxSeq >= 0) {
				const flushedSeqs = new Set(sorted.map((c) => c.authorSequence));
				const committedMaxSeq = maxSeq;
				session.onWriteCommit(() => {
					const remainingUnsaved = block.unsaved.filter((u) => !flushedSeqs.has(u.authorSequence));
					block.unsaved.splice(0, block.unsaved.length, ...remainingUnsaved);
					if (block.cursor <= committedMaxSeq) block.cursor = committedMaxSeq + 1;
					if (block.cursor >= block.to && block.unsaved.length === 0 && activeBlocks.get(key) === block) {
						activeBlocks.delete(key);
					}
				});
			}
		});
		return Object.freeze(commits.map((c) => cloneDurableIssueCommit(c)));
	};

	const issueGapAndReserve = async (
		input: DurableIssuanceGapAndReserveInput
	): Promise<DurableIssuanceGapAndReserveResult> => {
		assertOpen();
		assertDurableIssueScope(input.scope);
		const scope = copyDurableIssueScope(input.scope);
		const nextBlockSize = input.nextBlockSize ?? 0;
		const maxRowBytes = input.maxRowBytes ?? SEQUENCE_BLOCK_DEFAULT_MAX_ROW_BYTES;
		if (
			!Number.isSafeInteger(nextBlockSize) ||
			nextBlockSize < 0 ||
			nextBlockSize > SEQUENCE_BLOCK_MAX_SIZE ||
			!Number.isSafeInteger(maxRowBytes) ||
			maxRowBytes < SEQUENCE_BLOCK_MIN_MAX_ROW_BYTES ||
			maxRowBytes > SEQUENCE_BLOCK_MAX_ROW_BYTES
		) {
			throw invalid("invalid gap/reservation bounds");
		}
		const t = OPFS_ROOM_TABLES.issuance;
		const key = sequenceBlockScopeKey(scope);
		activeBlocks.delete(key);

		const state = session.runReadSync((db) => {
			const lineage = readNativeLineage(db, scope);
			const sb = readSequenceBlockLineageInTx(db, scope);
			return { lineage, sb };
		});

		const gapFrom = state.sb?.issuedThrough ?? state.lineage.next;
		const gapTo = state.lineage.next;
		if (gapFrom >= gapTo) {
			throw failure("ISSUANCE_RETRY_REQUIRED", "no open sequence block tail to close with a gap");
		}

		const gapSequence = gapTo;
		const gapSigned = await input.buildAndSignGap({
			authorSequence: gapSequence,
			from: gapFrom,
			to: gapTo,
		});
		const validatedGap = copyAndValidateDurableIssueCommit(gapSigned, scope, gapSequence);

		const nextFrom = gapSequence + 1;
		const nextTo = nextFrom + nextBlockSize;
		if (!isValidDurableAuthorSequence(nextTo)) {
			throw failure("ISSUANCE_EXHAUSTED", "sequence block exceeds max safe integer");
		}
		const chargeBytes = nextBlockSize > 0 ? sequenceBlockCapacityChargeBytes(nextBlockSize, maxRowBytes, true) : 0;
		const strictOnly = input.strictOnly === true || nextBlockSize === 1 ? 1 : 0;

		await session.runWrite(["issuance"], (db) => {
			flushPendingPublishedMarksInTx(db);
			const liveLineage = readNativeLineage(db, scope);
			const liveSb = readSequenceBlockLineageInTx(db, scope);
			if (liveLineage.exhausted) throw failure("ISSUANCE_EXHAUSTED", "lineage is exhausted");
			if (liveLineage.pendingUnsigned !== undefined) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "unresolved pending unsigned intent blocks gap recovery");
			}
			const liveGapFrom = liveSb?.issuedThrough ?? liveLineage.next;
			if (liveGapFrom !== gapFrom || liveLineage.next !== gapTo) {
				throw failure("ISSUANCE_RETRY_REQUIRED", "sequence block lineage changed before gap commit");
			}
			const gapMaxRowBytes = liveSb?.reservedMaxRowBytes ?? maxRowBytes;
			const abandonedChargeBytes = sequenceBlockCapacityChargeBytes(gapTo - gapFrom, gapMaxRowBytes, false);
			const gapRecordBytes =
				validatedGap.envelope.canonicalPreimageBytes.byteLength +
				validatedGap.envelope.digest.length +
				validatedGap.envelope.signature.byteLength;
			const usage = computeObjectUsageInTx(db, scope.objectId, scope);
			// The census excludes this open tail. Replace it with the slots that can still be
			// adopted, one issued/outbox pair for the gap, and the optional next reservation.
			const addedRows = (gapTo - gapFrom) * 2 + 2 + (nextBlockSize > 0 ? nextBlockSize * 2 + 2 : 0);
			const addedBytes =
				Math.max(SEQUENCE_BLOCK_GAP_ROW_CHARGE_BYTES, gapRecordBytes) + abandonedChargeBytes + chargeBytes;
			if (
				usage.totalRows + addedRows > ISSUANCE_RETIREMENT_LIMITS.maxRows ||
				usage.totalBytes + addedBytes > ISSUANCE_RETIREMENT_LIMITS.maxBytes
			) {
				throw createDurableIssuanceFailure(
					"ISSUANCE_RETRY_REQUIRED",
					"gap recovery and sequence block reservation exceed issuance store limits",
					"resource-exhausted"
				);
			}
			assertIssuanceRetirementRecordAllowed(
				db,
				scope,
				validatedGap.authorSequence,
				validatedGap.envelope.canonicalPreimageBytes,
				validatedGap.envelope.digest
			);
			db.prepare(
				`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
			).run(
				scope.objectId,
				scope.author,
				validatedGap.authorSequence,
				validatedGap.envelope.canonicalPreimageBytes,
				validatedGap.envelope.digest,
				validatedGap.envelope.signature
			);
			db.prepare(
				`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, 'pending')`
			).run(scope.objectId, scope.author, validatedGap.authorSequence, validatedGap.envelope.digest);

			db.prepare(
				`INSERT OR REPLACE INTO ${t.sequenceBlockGaps}(object_id, author, gap_from, gap_to, gap_sequence, max_row_bytes) VALUES (?, ?, ?, ?, ?, ?)`
			).run(scope.objectId, scope.author, gapFrom, gapTo, gapSequence, gapMaxRowBytes);

			db.prepare(`UPDATE ${t.lineages} SET next=?, pending_unsigned=NULL WHERE object_id=? AND author=?`).run(
				nextTo,
				scope.objectId,
				scope.author
			);
			db.prepare(
				`INSERT INTO ${t.sequenceBlockLineages}(object_id, author, issued_through, reserved_max_row_bytes, reserved_capacity_bytes, strict_only) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(object_id, author) DO UPDATE SET issued_through=excluded.issued_through, reserved_max_row_bytes=excluded.reserved_max_row_bytes, reserved_capacity_bytes=excluded.reserved_capacity_bytes, strict_only=excluded.strict_only`
			).run(scope.objectId, scope.author, nextFrom, maxRowBytes, chargeBytes, strictOnly);
			bumpRetirementControlRevisionInTx(db, scope.objectId);
		});

		let reservedBlock: DurableIssuanceReservedBlock | null = null;
		if (nextBlockSize > 0) {
			activeBlocks.set(key, {
				scope,
				from: nextFrom,
				to: nextTo,
				cursor: nextFrom,
				maxRowBytes,
				reservedBytes: chargeBytes,
				unsaved: [],
			});
			reservedBlock = Object.freeze({
				scope,
				from: nextFrom,
				to: nextTo,
				issuedThrough: nextFrom,
				maxRowBytes,
				reservedBytes: chargeBytes,
			});
		}

		return Object.freeze({
			gapCommit: cloneDurableIssueCommit(validatedGap),
			gapRange: Object.freeze({ from: gapFrom, to: gapTo, gapSequence }),
			reservedBlock,
		});
	};

	const adoptIssued = async (input: DurableIssuanceAdoptIssuedInput): Promise<DurableIssuanceAdoptIssuedResult> => {
		assertOpen();
		if (typeof input !== "object" || input === null) throw invalid("adoptIssued input is malformed");
		assertDurableIssueScope(input.scope);
		if (!isValidDurableAuthorSequence(input.authorSequence)) {
			throw invalid("adoptIssued authorSequence must be a safe ordinal");
		}
		if (!(input.authorPublicKey instanceof Uint8Array) || input.authorPublicKey.byteLength !== 32) {
			throw invalid("adoptIssued authorPublicKey must be a 32-byte raw Ed25519 key");
		}
		if (typeof input.expectedAnchor !== "string" || !/^[0-9a-f]{64}$/u.test(input.expectedAnchor)) {
			throw invalid("adoptIssued expectedAnchor must be a 64-char hex digest");
		}
		const scope = copyDurableIssueScope(input.scope);
		const publicKeyCopy = new Uint8Array(input.authorPublicKey);
		const candidate = copyAndValidateDurableIssueCommit(
			{
				authorSequence: input.authorSequence,
				envelope: input.envelope,
				issuedRecord: { authorSequence: input.authorSequence, envelope: input.envelope, scope },
				outboxEntry: { authorSequence: input.authorSequence, envelope: input.envelope, scope },
			},
			scope,
			input.authorSequence
		);
		const verified = await verifyOpfsAdoptedVertex(
			candidate.envelope.canonicalPreimageBytes,
			candidate.envelope.digest,
			candidate.envelope.signature,
			scope,
			input.authorSequence,
			input.expectedAnchor,
			publicKeyCopy
		);
		assertOpen();
		if (!verified) {
			throw invalid("adoptIssued signature or canonical vertex preimage failed verification");
		}
		const t = OPFS_ROOM_TABLES.issuance;

		return session.runWrite(["issuance"], (db) => {
			const lineage = readNativeLineage(db, scope);
			if (
				lineage.prunedThroughAuthorSequence !== null &&
				candidate.authorSequence <= lineage.prunedThroughAuthorSequence
			) {
				throw failure("ISSUANCE_RECORD_PRUNED", "authorSequence has already been pruned");
			}
			const existing = db
				.prepare(
					`SELECT object_id, author, author_sequence, canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence=?`
				)
				.get(scope.objectId, scope.author, candidate.authorSequence);
			if (existing !== undefined) {
				const parsed = copyIssuedRow(existing);
				if (parsed === undefined || !bytesEqual(parsed.digest, candidate.envelope.digest)) {
					throw failure("ISSUANCE_COMMIT_INVALID", "conflicting issued record already exists");
				}
				return Object.freeze({
					adopted: false,
					alreadyPresent: true,
					commit: issuedCommitFromRow(parsed),
				});
			}

			const gaps = readSequenceBlockGapsInTx(db, scope);
			const coveringRange = findCoveringGapRange(gaps, candidate.authorSequence);
			const covering =
				coveringRange === undefined
					? undefined
					: gaps.find((g) => g.from === coveringRange.from && g.to === coveringRange.to);
			const sb = readSequenceBlockLineageInTx(db, scope);
			const active = activeBlocks.get(sequenceBlockScopeKey(scope));
			const inOwedRange =
				active === undefined &&
				sb !== null &&
				sb.issuedThrough < lineage.next &&
				candidate.authorSequence >= sb.issuedThrough &&
				candidate.authorSequence < lineage.next;
			const allowedMaxRowBytes =
				covering !== undefined ? covering.maxRowBytes : inOwedRange ? sb.reservedMaxRowBytes : undefined;
			if (allowedMaxRowBytes === undefined) {
				throw invalid("adoptIssued sequence is outside any durable abandoned range");
			}
			if (candidate.envelope.canonicalPreimageBytes.byteLength > allowedMaxRowBytes) {
				throw invalid("adoptIssued row exceeds abandoned block maxRowBytes");
			}
			assertIssuanceRetirementRecordAllowed(
				db,
				scope,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest
			);
			db.prepare(
				`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
			).run(
				scope.objectId,
				scope.author,
				candidate.authorSequence,
				candidate.envelope.canonicalPreimageBytes,
				candidate.envelope.digest,
				candidate.envelope.signature
			);
			db.prepare(
				`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, 'published')`
			).run(scope.objectId, scope.author, candidate.authorSequence, candidate.envelope.digest);
			bumpRetirementControlRevisionInTx(db, scope.objectId);
			return Object.freeze({
				adopted: true,
				alreadyPresent: false,
				commit: cloneDurableIssueCommit(candidate),
			});
		});
	};

	let closePromise: Promise<void> | undefined;
	const readReservations = session.createFacadeReadReservationTracker("issuance");

	const store: DurableIssuanceStore & NativeReadReservationPort = Object.freeze({
		acquireNativeReadReservation: async (input: Readonly<{ objectId: string }>) => {
			assertOpen();
			postponeIdlePublishFlush();
			if (pendingPublishedMarks.size > 0 && !session.hasReadHold("issuance") && !session.inTransaction) {
				await flushPendingPublishedMarks();
			}
			return readReservations.acquire(input);
		},
		close: async () => {
			if (closePromise !== undefined) return closePromise;
			closing = true;
			closePromise = (async (): Promise<void> => {
				if (idlePublishFlushTimer !== undefined) {
					clearTimeout(idlePublishFlushTimer);
					idlePublishFlushTimer = undefined;
				}
				await readReservations.releaseAll();
				for (const release of [...signReleases]) {
					await release().catch(() => undefined);
				}
				signReleases.clear();
				try {
					await flushPendingPublishedMarks();
				} catch {
					// Best-effort flush before close.
				}
				if (idlePublishFlushTimer !== undefined) {
					clearTimeout(idlePublishFlushTimer);
					idlePublishFlushTimer = undefined;
				}
				for (const release of [...signReleases]) {
					await release().catch(() => undefined);
				}
				signReleases.clear();
				if (!closed) {
					closed = true;
					activeBlocks.clear();
					pendingPublishedMarks.clear();
					pendingMarksHardDeadlineAt = undefined;
					clearSessionIssuedRowCache(issuedRowCache);
					readIssuedCache.clear();
					readIssuedCacheBytes = 0;
					readOutboxPageCache.clear();
					readOutboxPageCacheBytes = 0;
					settlementPlanCache.clear();
					recoveryCensusCache.clear();
					session.releaseRef();
				}
			})();
			return closePromise;
		},
		compareAndMarkOutboxPublished,
		readIssued,
		readLineage,
		readOutboxPage,
		readSettlementPlan,
		transactIssue,
		transactIssueBatch,
		transactWriteSettlementPlan,
	});

	const maintenance = Object.freeze({
		readBoundedRecoveryCensus,
		readOrdinarySignMaterialByteLength: issuanceUnsignedOwnMaterialByteLength,
		withNativeSignAdmission,
		acquireRetirementControl: (input: Readonly<{ objectId: string }>) =>
			acquireOpfsIssuanceRetirement(session, input, undefined, store),
		readRetirementPlanBefore,
		fastForwardRestoredLineage,
		inspectPruningState,
		pruneAuthenticatedSettledPrefix: (input: unknown) => prunePrefixInternal(input, true),
		prunePublishedPrefix: (input: unknown) => prunePrefixInternal(input, false),
	});
	if (!bindDurableIssuancePruningMaintenance(store, maintenance)) {
		throw new TypeError("OPFS issuance maintenance was already bound");
	}

	const sequenceBlocks: DurableIssuanceSequenceBlockCapability = Object.freeze({
		adoptIssued,
		abandonReservedBlock: (scope: DurableIssueScope): void => void activeBlocks.delete(sequenceBlockScopeKey(scope)),
		flushIssued,
		inspectSequenceBlockState,
		issueGapAndReserve,
		reserveBlock,
		signFromBlock,
	});
	if (!bindDurableIssuanceSequenceBlocks(store, sequenceBlocks)) {
		throw new TypeError("OPFS issuance sequence blocks were already bound");
	}

	const meta = Object.freeze({
		session,
		isClosed: () => closed,
		flushPendingMarks: flushPendingPublishedMarks,
		flushPendingInTx: flushPendingPublishedMarksInTx,
		hasPendingMarks: hasPendingPublishedMarks,
	});
	opfsIssuanceSessions.set(store, meta);
	opfsIssuanceSessions.set(maintenance, meta);

	registerOpfsIssuanceCoordinatorParticipant(store, {
		session,
		originalTransactIssue: store.transactIssue,
		originalCompareAndMarkOutboxPublished: store.compareAndMarkOutboxPublished,
		isClosed: () => closed,
		commitInTx: (db, input) => {
			const flushedPublishedMarks = flushPendingPublishedMarksInTx(db);
			const scope = copyDurableIssueScope(input.scope);
			if (input.expectedIssuanceImageDigest !== undefined) {
				const rows = readRetirementRowsInTx(db, scope.objectId);
				const priorControl = readRetirementControlRecordInTx(db, scope.objectId);
				const expectedControl = input.expectedIssuanceControlBytes;
				if (
					issuanceRetirementImage(rows, scope.objectId).imageDigest !== input.expectedIssuanceImageDigest ||
					(expectedControl === null || expectedControl === undefined
						? priorControl !== null
						: priorControl === null || !issuanceRetirementBytesEqual(priorControl.bytes, expectedControl))
				) {
					throw issuanceRetirementRefusal("single-commit issuance quote currency changed");
				}
			}
			const publishState = input.publishState ?? "pending";
			const t = OPFS_ROOM_TABLES.issuance;
			const committed: DurableIssueCommit[] = [];
			const sbLineage = readSequenceBlockLineageInTx(db, scope);
			const lineage = readNativeLineage(db, scope);
			const inReservedSequenceBlock =
				sbLineage !== null &&
				input.commits.length > 0 &&
				typeof (input.commits[0] as DurableIssueCommit).authorSequence === "number" &&
				(input.commits[0] as DurableIssueCommit).authorSequence >= sbLineage.issuedThrough &&
				(input.commits[input.commits.length - 1] as DurableIssueCommit).authorSequence < lineage.next;

			if (inReservedSequenceBlock) {
				const validatedEntries = input.commits.map((rawEntry) => {
					const entry = rawEntry as DurableIssueCommit;
					return copyAndValidateDurableIssueCommit(entry, scope, entry.authorSequence);
				});
				const sorted = [...validatedEntries].sort((a, b) => a.authorSequence - b.authorSequence);
				let expectedNext = sbLineage.issuedThrough;
				for (const validated of sorted) {
					if (validated.authorSequence < 0 || validated.authorSequence >= lineage.next) {
						throw failure("ISSUANCE_RETRY_REQUIRED", "coordinated commit lies outside reserved block");
					}
					if (validated.envelope.canonicalPreimageBytes.byteLength > sbLineage.reservedMaxRowBytes) {
						throw failure("ISSUANCE_COMMIT_INVALID", "coordinated row exceeds reserved maxRowBytes");
					}
					if (validated.authorSequence >= sbLineage.issuedThrough) {
						if (validated.authorSequence !== expectedNext) {
							throw failure("ISSUANCE_RETRY_REQUIRED", "coordinated sequence block commits must be contiguous");
						}
						expectedNext++;
					}
				}
				const checkRec = db.prepare(
					`SELECT canonical_preimage, digest, signature FROM ${t.issuedRecords} WHERE object_id=? AND author=? AND author_sequence=?`
				);
				const insRec = db.prepare(
					`INSERT INTO ${t.issuedRecords}(object_id, author, author_sequence, canonical_preimage, digest, signature) VALUES (?, ?, ?, ?, ?, ?)`
				);
				const checkOut = db.prepare(
					`SELECT digest FROM ${t.outbox} WHERE object_id=? AND author=? AND author_sequence=?`
				);
				const insOut = db.prepare(
					`INSERT INTO ${t.outbox}(object_id, author, author_sequence, digest, publish_state) VALUES (?, ?, ?, ?, ?)`
				);
				let maxSeq = -1;
				for (const validated of sorted) {
					const existing = checkRec.get(scope.objectId, scope.author, validated.authorSequence);
					if (existing !== undefined) {
						if (
							!(existing.canonical_preimage instanceof Uint8Array) ||
							!bytesEqual(existing.canonical_preimage, validated.envelope.canonicalPreimageBytes) ||
							!(existing.digest instanceof Uint8Array) ||
							!bytesEqual(existing.digest, validated.envelope.digest) ||
							!(existing.signature instanceof Uint8Array) ||
							!bytesEqual(existing.signature, validated.envelope.signature)
						) {
							throw failure("ISSUANCE_COMMIT_INVALID", "coordinated record conflicts with stored issued record");
						}
					} else {
						assertIssuanceRetirementRecordAllowed(
							db,
							scope,
							validated.authorSequence,
							validated.envelope.canonicalPreimageBytes,
							validated.envelope.digest
						);
						insRec.run(
							scope.objectId,
							scope.author,
							validated.authorSequence,
							validated.envelope.canonicalPreimageBytes,
							validated.envelope.digest,
							validated.envelope.signature
						);
						if (checkOut.get(scope.objectId, scope.author, validated.authorSequence) === undefined) {
							insOut.run(
								scope.objectId,
								scope.author,
								validated.authorSequence,
								validated.envelope.digest,
								publishState
							);
						}
					}
					if (validated.authorSequence > maxSeq) maxSeq = validated.authorSequence;
					committed.push(cloneDurableIssueCommit(validated));
				}
				if (maxSeq >= 0) {
					const newIssuedThrough = Math.max(sbLineage.issuedThrough, maxSeq + 1);
					const remaining = Math.max(0, lineage.next - newIssuedThrough);
					const remainingBytes =
						remaining > 0 ? sequenceBlockCapacityChargeBytes(remaining, sbLineage.reservedMaxRowBytes, true) : 0;
					db.prepare(
						`UPDATE ${t.sequenceBlockLineages} SET issued_through=?, reserved_capacity_bytes=? WHERE object_id=? AND author=?`
					).run(newIssuedThrough, remainingBytes, scope.objectId, scope.author);
					bumpRetirementControlRevisionInTx(db, scope.objectId);
				}
				const blockKey = sequenceBlockScopeKey(scope);
				const block = activeBlocks.get(blockKey);
				if (block !== undefined && maxSeq >= 0) {
					const committedMaxSeq = maxSeq;
					session.onWriteCommit(() => {
						const remainingUnsaved = block.unsaved.filter((u) => u.authorSequence > committedMaxSeq);
						block.unsaved.splice(0, block.unsaved.length, ...remainingUnsaved);
						if (block.cursor <= committedMaxSeq) block.cursor = committedMaxSeq + 1;
						if (block.cursor >= block.to && block.unsaved.length === 0 && activeBlocks.get(blockKey) === block) {
							activeBlocks.delete(blockKey);
						}
					});
				}
			} else {
				for (const rawEntry of input.commits) {
					const entry = rawEntry as DurableIssueCommit;
					const validated = copyAndValidateDurableIssueCommit(entry, scope, entry.authorSequence);
					commitIssueInTx(db, scope, validated, publishState);
					committed.push(cloneDurableIssueCommit(validated));
				}
			}
			return Object.freeze({ commits: Object.freeze(committed), flushedPublishedMarks });
		},
		prepareNativeSign: (rawScope, buildAndSign) =>
			prepareOrdinaryNativeSign(rawScope as DurableIssueScope, buildAndSign as DurableBuildAndSign),
		bufferOutboxPublishedMark,
		flushPendingPublishedMarks,
		hasPendingPublishedMarks,
		pauseIdlePublishedFlush,
	});

	return store;
}
