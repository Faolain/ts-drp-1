import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import {
	ROOM_APPLICATION_STATE_LIMIT_PARAMETER,
	ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER,
	roomApplicationStateLimit,
	roomAuthorSequenceBlocksEnabled,
} from "@ts-drp/protocol-v3/room-parameters";
import { parseStorageObjectId } from "@ts-drp/storage";

import {
	LIVE_JOURNAL_ANCHOR_READ_MAX_BYTES,
	LIVE_JOURNAL_APPEND_BATCH_MAX_ROWS,
	LIVE_JOURNAL_DOMAINS,
} from "./types.js";
import {
	decodeJournalRetirementControl,
	LIVE_JOURNAL_RETIREMENT_CONTROL_MAX_BYTES,
	LIVE_JOURNAL_RETIREMENT_LIMITS,
} from "./retirement.js";
import type {
	LiveJournalAcceptedRow,
	LiveJournalAnchorReadFailureKind,
	LiveJournalAnchorReadInput,
	LiveJournalAnchorReadResult,
	LiveJournalFailureKind,
	LiveJournalScope,
	LiveJournalSignedAnchorReadInput,
	LiveJournalSnapshotToken,
} from "./types.js";

const ownKeys = Reflect.ownKeys.bind(Reflect);
const getPrototypeOf = Object.getPrototypeOf.bind(Object);
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor.bind(Object);
const arrayIsArray = Array.isArray.bind(Array);
const numberIsSafeInteger = Number.isSafeInteger.bind(Number);
const objectFreeze = Object.freeze.bind(Object);
const typedArrayPrototype = getPrototypeOf(Uint8Array.prototype) as object;
const intrinsicByteLength = getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get as (
	this: unknown
) => unknown;
const intrinsicByteOffset = getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get as (
	this: unknown
) => unknown;
const intrinsicBuffer = getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get as (this: unknown) => unknown;
const intrinsicArrayKind = getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get as (
	this: unknown
) => unknown;
const intrinsicArrayBufferLength = getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get as (
	this: unknown
) => unknown;
const intrinsicArrayBufferResizable = getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get;

const SCOPE_KEYS = ["anchorDigest", "epoch", "objectId"] as const;
const INSTALL_KEYS = [
	"detachedAnchorSignature",
	"exactCanonicalAnchorPreimageBytes",
	"exactCanonicalParametersCarrierBytes",
	"objectId",
] as const;
const RECEIVED_KEYS = [
	"detachedSignature",
	"exactCanonicalPreimageBytes",
	"scope",
	"sourceKind",
	"vertexDigest",
] as const;
const LOCAL_KEYS = ["author", "authorSequence", "scope", "sourceKind", "vertexDigest"] as const;
const READINESS_KEYS = ["scope"] as const;
const ANCHOR_READ_KEYS = ["maxBytes", "scope"] as const;
const ANCHOR_READ_OBSERVATION_KEYS = ["exactCanonicalAnchorPreimageBytes", "scope"] as const;
const TOKEN_KEYS = [
	"genesisDigest",
	"highWatermark",
	"kind",
	"orderedRowDigest",
	"parametersDigest",
	"scope",
	"snapshotDigest",
] as const;
const STORED_SCOPE_KEYS = [
	"detachedAnchorSignature",
	"exactCanonicalAnchorPreimageBytes",
	"exactCanonicalParametersCarrierBytes",
	"nextJournalSequence",
	"parametersDigest",
	"scope",
] as const;
const STORED_RECEIVED_KEYS = [
	"detachedSignature",
	"exactCanonicalPreimageBytes",
	"journalSequence",
	"scope",
	"sourceKind",
	"vertexDigest",
] as const;
const STORED_LOCAL_KEYS = [
	"author",
	"authorSequence",
	"journalSequence",
	"scope",
	"sourceKind",
	"vertexDigest",
] as const;
const DURABLE_SNAPSHOT_KEYS = ["rows", "scope"] as const;
const ADDRESSED_OBSERVATION_KEYS = ["kind", "row", "scope"] as const;
const APPEND_TARGET_KEYS = ["kind", "row"] as const;
const ANCHOR_KEYS = [
	"aclDigest",
	"archiveIndexRoot",
	"blueprintDigest",
	"cryptoSuiteId",
	"cutDigest",
	"epoch",
	"historyRoot",
	"historySize",
	"kind",
	"objectId",
	"parametersDigest",
	"previousAnchor",
	"profileDigest",
	"protocolMajor",
	"signerSetDigest",
	"stateDigest",
] as const;
const PARAMETER_KEYS = [
	"maxDependencies",
	"maxEpochBytes",
	"maxEpochVertices",
	"maxPendingBytes",
	"maxPendingEntries",
	"maxSnapshotBytes",
	"snapshotChunkBytes",
] as const;
const VERTEX_KEYS = [
	"anchor",
	"author",
	"authorSequence",
	"dependencies",
	"epoch",
	"kind",
	"logicalTime",
	"objectId",
	"operation",
	"protocolMajor",
] as const;

interface LiveJournalStoredScope {
	readonly scope: LiveJournalScope;
	readonly nextJournalSequence: number;
	readonly exactCanonicalAnchorPreimageBytes: Uint8Array;
	readonly detachedAnchorSignature: Uint8Array;
	readonly parametersDigest: string;
	readonly exactCanonicalParametersCarrierBytes: Uint8Array;
}

type LiveJournalStoredRow = LiveJournalAcceptedRow;
type LiveJournalPendingRow =
	| Omit<Extract<LiveJournalStoredRow, { readonly sourceKind: "received" }>, "journalSequence">
	| Omit<Extract<LiveJournalStoredRow, { readonly sourceKind: "local-issued" }>, "journalSequence">;

interface LiveJournalDurableSnapshot {
	readonly scope: LiveJournalStoredScope;
	readonly rows: readonly LiveJournalStoredRow[];
}

type CapturedInstall = Readonly<{
	readonly stored: LiveJournalStoredScope;
	readonly parametersDigest: string;
}>;

type CapturedPage = Readonly<{
	readonly afterSequence: number;
	readonly limit: number;
	readonly scope: LiveJournalScope;
	readonly snapshot: LiveJournalSnapshotToken;
}>;

type Captured<T> =
	| Readonly<{ readonly ok: true; readonly value: T }>
	| Readonly<{ readonly ok: false; readonly kind: LiveJournalFailureKind }>;

type ExistingRowProbe = Readonly<{
	readonly sourceKind: "received" | "local-issued";
	readonly vertexDigest: string;
	readonly journalSequence: number;
	readonly author?: string;
	readonly authorSequence?: number;
	readonly exactCanonicalPreimageBytes?: Uint8Array;
	readonly detachedSignature?: Uint8Array;
}>;

type DuplicateProbe = Readonly<{
	readonly candidate: LiveJournalPendingRow;
	readonly digestRow: ExistingRowProbe | null;
	readonly referenceRow: ExistingRowProbe | null;
}>;

type DuplicateDecision =
	| Readonly<{ readonly action: "append" }>
	| Readonly<{ readonly action: "conflict" }>
	| Readonly<{
			readonly action: "idempotent";
			readonly journalSequence: number;
			readonly sourceKind: "received" | "local-issued";
	  }>;

type MutationTarget =
	| Readonly<{ readonly kind: "install"; readonly scope: LiveJournalStoredScope }>
	| Readonly<{ readonly kind: "append"; readonly row: LiveJournalStoredRow }>;

type MutationObservationInput = Readonly<{
	readonly actual: LiveJournalDurableSnapshot | null | undefined;
	readonly before: LiveJournalDurableSnapshot | null;
	readonly target: MutationTarget;
}>;

type MutationDecision = "exact-new" | "exact-old" | "mixed" | "unreadable";

function failure(
	kind: LiveJournalFailureKind
): Readonly<{ readonly ok: false; readonly kind: LiveJournalFailureKind }> {
	return objectFreeze({ kind, ok: false });
}

function snapshotRecord(
	value: unknown,
	keys: readonly string[],
	requireOrdinaryPrototype = false
): Readonly<Record<string, unknown>> | undefined {
	try {
		if (typeof value !== "object" || value === null || arrayIsArray(value)) return undefined;
		const prototype = getPrototypeOf(value);
		if (prototype !== Object.prototype && (requireOrdinaryPrototype || prototype !== null)) return undefined;
		const actual = ownKeys(value);
		if (actual.length !== keys.length || actual.some((key) => typeof key !== "string" || !keys.includes(key))) {
			return undefined;
		}
		const captured: Record<string, unknown> = {};
		for (const key of keys) {
			const descriptor = getOwnPropertyDescriptor(value, key);
			if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) return undefined;
			captured[key] = descriptor.value;
		}
		return captured;
	} catch {
		return undefined;
	}
}

function copyBytes(value: unknown, exactLength?: number): Uint8Array | undefined {
	try {
		if (!(value instanceof Uint8Array) || value.byteLength === 0) return undefined;
		if (exactLength !== undefined && value.byteLength !== exactLength) return undefined;
		if (typeof SharedArrayBuffer !== "undefined" && value.buffer instanceof SharedArrayBuffer) return undefined;
		return new Uint8Array(value);
	} catch {
		return undefined;
	}
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
	if (left.byteLength !== right.byteLength) return false;
	for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false;
	return true;
}

function lowerHex(bytes: Uint8Array): string {
	let output = "";
	for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
	return output;
}

function isDigest(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function validText(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			index += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) return false;
	}
	return true;
}

function isSafeIntegerBetween(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): value is number {
	return numberIsSafeInteger(value) && (value as number) >= minimum && (value as number) <= maximum;
}

function exactDecoded(
	bytes: Uint8Array,
	keys: readonly string[],
	optionalKeys: readonly string[] = []
): Readonly<Record<string, unknown>> | undefined {
	try {
		const decoded = decodeCanonical(bytes);
		if (typeof decoded !== "object" || decoded === null || arrayIsArray(decoded)) return undefined;
		const decodedKeys = Object.keys(decoded);
		if (
			keys.some((key) => !decodedKeys.includes(key)) ||
			decodedKeys.some((key) => !keys.includes(key) && !optionalKeys.includes(key))
		) {
			return undefined;
		}
		if (!bytesEqual(encodeCanonical(decoded), bytes)) return undefined;
		return decoded as Readonly<Record<string, unknown>>;
	} catch {
		return undefined;
	}
}

function copyScope(value: unknown, requireOrdinaryPrototype = false): LiveJournalScope | undefined {
	const record = snapshotRecord(value, SCOPE_KEYS, requireOrdinaryPrototype);
	if (record === undefined) return undefined;
	const { anchorDigest, epoch, objectId } = record;
	if (
		typeof objectId !== "string" ||
		!parseStorageObjectId(objectId).ok ||
		!isSafeIntegerBetween(epoch, 0) ||
		!isDigest(anchorDigest)
	) {
		return undefined;
	}
	return objectFreeze({ anchorDigest, epoch, objectId });
}

function cloneScope(scope: LiveJournalScope): LiveJournalScope {
	return objectFreeze({ anchorDigest: scope.anchorDigest, epoch: scope.epoch, objectId: scope.objectId });
}

function sameScope(left: LiveJournalScope, right: LiveJournalScope): boolean {
	return left.objectId === right.objectId && left.epoch === right.epoch && left.anchorDigest === right.anchorDigest;
}

function validateAnchor(anchor: Readonly<Record<string, unknown>>): boolean {
	if (
		anchor.kind !== "drp-epoch-anchor" ||
		anchor.protocolMajor !== 3 ||
		typeof anchor.objectId !== "string" ||
		anchor.objectId.length < 1 ||
		anchor.objectId.length > 1024 ||
		!isSafeIntegerBetween(anchor.epoch, 0) ||
		!isSafeIntegerBetween(anchor.historySize, 0) ||
		(anchor.cryptoSuiteId !== "ed25519-sha256-v3" && anchor.cryptoSuiteId !== "ed25519-seal-v3")
	) {
		return false;
	}
	for (const key of [
		"previousAnchor",
		"cutDigest",
		"stateDigest",
		"aclDigest",
		"historyRoot",
		"archiveIndexRoot",
		"blueprintDigest",
		"signerSetDigest",
		"parametersDigest",
		"profileDigest",
	] as const) {
		if (!isDigest(anchor[key])) return false;
	}
	return true;
}

function validateParameters(parameters: Readonly<Record<string, unknown>>): boolean {
	if (
		getOwnPropertyDescriptor(parameters, "authorShareMultiplier") !== undefined &&
		!isSafeIntegerBetween(parameters.authorShareMultiplier, 1, 1_000_000)
	) {
		return false;
	}
	// The record's one registered extension (protocol-v3 room-parameters): absent, or a valid limit.
	if (roomApplicationStateLimit(parameters) === undefined) return false;
	if (roomAuthorSequenceBlocksEnabled(parameters) === undefined) return false;
	for (const [key, minimum, maximum] of [
		["maxEpochVertices", 32, 1_000_000],
		["maxEpochBytes", 65_536, 1_073_741_824],
		["maxDependencies", 1, 256],
		["snapshotChunkBytes", 16_384, 1_048_576],
		["maxSnapshotBytes", 1_048_576, 4_294_967_296],
		["maxPendingEntries", 1, 1_000_000],
		["maxPendingBytes", 65_536, 1_073_741_824],
	] as const) {
		if (!isSafeIntegerBetween(parameters[key], minimum, maximum)) return false;
	}
	return true;
}

function validateVertex(vertex: Readonly<Record<string, unknown>>): boolean {
	let operationIsCanonicalObject = false;
	try {
		const operation = vertex.operation;
		if (typeof operation === "object" && operation !== null && !arrayIsArray(operation)) {
			const prototype = getPrototypeOf(operation);
			operationIsCanonicalObject = prototype === Object.prototype || prototype === null;
		}
	} catch {
		return false;
	}
	if (
		vertex.kind !== "drp-vertex" ||
		vertex.protocolMajor !== 3 ||
		typeof vertex.objectId !== "string" ||
		vertex.objectId.length < 1 ||
		vertex.objectId.length > 1024 ||
		!isSafeIntegerBetween(vertex.epoch, 0) ||
		!isDigest(vertex.anchor) ||
		typeof vertex.author !== "string" ||
		vertex.author.length < 1 ||
		vertex.author.length > 1024 ||
		!isSafeIntegerBetween(vertex.authorSequence, 0) ||
		!isSafeIntegerBetween(vertex.logicalTime, 1) ||
		!arrayIsArray(vertex.dependencies) ||
		vertex.dependencies.length < 1 ||
		!operationIsCanonicalObject
	) {
		return false;
	}
	let previous: string | undefined;
	for (const dependency of vertex.dependencies) {
		if (!isDigest(dependency) || (previous !== undefined && previous >= dependency)) return false;
		previous = dependency;
	}
	return true;
}

function captureInstall(input: unknown, genesisOnly: boolean): Captured<CapturedInstall> {
	const record = snapshotRecord(input, INSTALL_KEYS);
	if (record === undefined) return failure("malformed-input");
	const objectId = record.objectId;
	const anchorBytes = copyBytes(record.exactCanonicalAnchorPreimageBytes);
	const signature = copyBytes(record.detachedAnchorSignature, 64);
	const parametersBytes = copyBytes(record.exactCanonicalParametersCarrierBytes);
	if (
		typeof objectId !== "string" ||
		!parseStorageObjectId(objectId).ok ||
		anchorBytes === undefined ||
		signature === undefined ||
		parametersBytes === undefined
	) {
		return failure("malformed-input");
	}
	return validateInstallMaterial(objectId, anchorBytes, signature, parametersBytes, genesisOnly);
}

function validateInstallMaterial(
	objectId: string,
	anchorBytes: Uint8Array,
	signature: Uint8Array,
	parametersBytes: Uint8Array,
	genesisOnly: boolean
): Captured<CapturedInstall> {
	const captured = validateUnsignedInstallMaterial(objectId, anchorBytes, parametersBytes, genesisOnly);
	if (!captured.ok) return captured;
	return objectFreeze({
		ok: true,
		value: objectFreeze({
			parametersDigest: captured.value.parametersDigest,
			stored: objectFreeze({
				detachedAnchorSignature: signature,
				exactCanonicalAnchorPreimageBytes: captured.value.stored.exactCanonicalAnchorPreimageBytes,
				exactCanonicalParametersCarrierBytes: captured.value.stored.exactCanonicalParametersCarrierBytes,
				nextJournalSequence: captured.value.stored.nextJournalSequence,
				parametersDigest: captured.value.stored.parametersDigest,
				scope: captured.value.stored.scope,
			}),
		}),
	});
}

/**
 * Captures genuine unsigned successor material for lengths only. No signature,
 * installation permission or invented digest is supplied by this readout.
 * @param input - Original install fields excluding its not-yet-created signature.
 * @returns Detached original unsigned anchor fields, or the original refusal.
 */
export function captureLiveJournalUnsignedSuccessorInput(input: unknown): Captured<{
	readonly parametersDigest: string;
	readonly stored: Omit<LiveJournalStoredScope, "detachedAnchorSignature">;
}> {
	const r = snapshotRecord(input, [
		"objectId",
		"exactCanonicalAnchorPreimageBytes",
		"exactCanonicalParametersCarrierBytes",
	]);
	if (r === undefined) return failure("malformed-input");
	const objectId = r.objectId,
		anchorBytes = copyBytes(r.exactCanonicalAnchorPreimageBytes),
		parametersBytes = copyBytes(r.exactCanonicalParametersCarrierBytes);
	if (
		typeof objectId !== "string" ||
		!parseStorageObjectId(objectId).ok ||
		anchorBytes === undefined ||
		parametersBytes === undefined
	)
		return failure("malformed-input");
	return validateUnsignedInstallMaterial(objectId, anchorBytes, parametersBytes, false);
}

function validateUnsignedInstallMaterial(
	objectId: string,
	anchorBytes: Uint8Array,
	parametersBytes: Uint8Array,
	genesisOnly: boolean
): Captured<{
	readonly parametersDigest: string;
	readonly stored: Omit<LiveJournalStoredScope, "detachedAnchorSignature">;
}> {
	const anchor = exactDecoded(anchorBytes, ANCHOR_KEYS);
	const parameters = exactDecoded(parametersBytes, PARAMETER_KEYS, [
		"authorShareMultiplier",
		ROOM_APPLICATION_STATE_LIMIT_PARAMETER,
		ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER,
	]);
	if (anchor === undefined || parameters === undefined || !validateAnchor(anchor) || !validateParameters(parameters)) {
		return failure("noncanonical-preimage");
	}
	if (anchor.objectId !== objectId) return failure("wrong-scope");
	if (genesisOnly) {
		const zero = "0".repeat(64);
		if (anchor.epoch !== 0 || anchor.historySize !== 0 || anchor.previousAnchor !== zero || anchor.cutDigest !== zero) {
			return failure("noncanonical-preimage");
		}
	} else if (!isSafeIntegerBetween(anchor.epoch, 1)) {
		return failure("noncanonical-preimage");
	}
	const parametersDigest = lowerHex(hashDomain("ts-drp/parameters/v3", parametersBytes));
	if (anchor.parametersDigest !== parametersDigest) return failure("digest-mismatch");
	const anchorDigest = lowerHex(hashDomain("ts-drp/epoch-anchor/v3", anchorBytes));
	const scope = objectFreeze({ anchorDigest, epoch: anchor.epoch as number, objectId });
	return objectFreeze({
		ok: true,
		value: objectFreeze({
			parametersDigest,
			stored: objectFreeze({
				exactCanonicalAnchorPreimageBytes: anchorBytes,
				exactCanonicalParametersCarrierBytes: parametersBytes,
				nextJournalSequence: 0,
				parametersDigest,
				scope,
			}),
		}),
	});
}

type BoundedCapture<T> =
	| Readonly<{ readonly ok: true; readonly value: T }>
	| Readonly<{ readonly ok: false; readonly kind: LiveJournalAnchorReadFailureKind }>;

function captureEnvelopeBytes(
	record: Readonly<Record<string, unknown>>,
	maxBytes: number,
	invalid: "malformed-input" | "store-poisoned"
): BoundedCapture<readonly [Uint8Array, Uint8Array, Uint8Array]> {
	try {
		const carriers = [
			record.exactCanonicalAnchorPreimageBytes,
			record.detachedAnchorSignature,
			record.exactCanonicalParametersCarrierBytes,
		];
		const views: { buffer: ArrayBuffer; length: number; offset: number }[] = [];
		for (const carrier of carriers) {
			if (intrinsicArrayKind.call(carrier) !== "Uint8Array") return failure(invalid);
			const length = intrinsicByteLength.call(carrier) as number;
			const offset = intrinsicByteOffset.call(carrier) as number;
			const buffer = intrinsicBuffer.call(carrier) as ArrayBuffer;
			const bufferLength = intrinsicArrayBufferLength.call(buffer);
			if (
				getPrototypeOf(buffer) !== ArrayBuffer.prototype ||
				length === 0 ||
				offset !== 0 ||
				length !== bufferLength ||
				intrinsicArrayBufferResizable?.call(buffer) === true
			)
				return failure(invalid);
			views.push({ buffer, length, offset });
		}
		const [anchor, signature, parameters] = views;
		if (anchor === undefined || signature === undefined || parameters === undefined || signature.length !== 64) {
			return failure(invalid);
		}
		if (anchor.length > 8192 || parameters.length > 65536 || anchor.length + 64 + parameters.length > maxBytes) {
			return objectFreeze({
				kind:
					invalid === "store-poisoned" && (anchor.length > 8192 || parameters.length > 65536)
						? "store-poisoned"
						: "read-budget-exceeded",
				ok: false,
			});
		}
		return objectFreeze({
			ok: true,
			value: [
				new Uint8Array(new Uint8Array(anchor.buffer, anchor.offset, anchor.length)),
				new Uint8Array(new Uint8Array(signature.buffer, signature.offset, signature.length)),
				new Uint8Array(new Uint8Array(parameters.buffer, parameters.offset, parameters.length)),
			] as const,
		});
	} catch {
		return failure(invalid);
	}
}

/**
 * Captures an exact signed-row request without inspecting durable entries.
 * @param input - Closed scope and whole-envelope byte allowance.
 * @returns Captured request or a malformed-input refusal.
 */
export function captureLiveJournalSignedAnchorReadInput(input: unknown): Captured<LiveJournalSignedAnchorReadInput> {
	const record = snapshotRecord(input, ANCHOR_READ_KEYS);
	if (record === undefined) return failure("malformed-input");
	const scope = copyScope(record.scope);
	if (scope === undefined || !isSafeIntegerBetween(record.maxBytes, 0, 262144)) return failure("malformed-input");
	return objectFreeze({ ok: true, value: objectFreeze({ maxBytes: record.maxBytes, scope }) });
}

/**
 * Gates every input carrier before copying or canonical material validation.
 * @param input - Closed non-genesis envelope and whole-envelope byte allowance.
 * @returns Captured install material or a local refusal.
 */
export function captureLiveJournalHistoricalAnchorImportInput(
	input: unknown
): BoundedCapture<CapturedInstall & Readonly<{ readonly maxBytes: number }>> {
	const record = snapshotRecord(input, ["envelope", "maxBytes"]);
	if (record === undefined || !isSafeIntegerBetween(record.maxBytes, 0, 262144)) return failure("malformed-input");
	const envelope = snapshotRecord(record.envelope, INSTALL_KEYS);
	if (envelope === undefined || typeof envelope.objectId !== "string" || !parseStorageObjectId(envelope.objectId).ok) {
		return failure("malformed-input");
	}
	const bytes = captureEnvelopeBytes(envelope, record.maxBytes, "malformed-input");
	if (!bytes.ok) return bytes;
	const captured = validateInstallMaterial(envelope.objectId, ...bytes.value, false);
	return captured.ok
		? objectFreeze({ ok: true, value: objectFreeze({ ...captured.value, maxBytes: record.maxBytes }) })
		: captured;
}

/**
 * Validates a complete signed scope row, not its entry closure or readiness.
 * @param expected - Exact captured scope and local envelope allowance.
 * @param observation - Closed native stored scope projection.
 * @returns Detached canonical stored material or a typed refusal.
 */
export function captureLiveJournalSignedAnchorReadObservation(
	expected: LiveJournalSignedAnchorReadInput,
	observation: unknown
): BoundedCapture<LiveJournalStoredScope> {
	const request = captureLiveJournalSignedAnchorReadInput(expected);
	if (!request.ok) return request;
	const record = snapshotRecord(observation, STORED_SCOPE_KEYS);
	if (record === undefined) return failure("store-poisoned");
	const scope = copyScope(record.scope);
	if (
		scope === undefined ||
		!sameScope(scope, request.value.scope) ||
		!isSafeIntegerBetween(record.nextJournalSequence, 0) ||
		!isDigest(record.parametersDigest)
	)
		return failure("store-poisoned");
	const bytes = captureEnvelopeBytes(record, request.value.maxBytes, "store-poisoned");
	if (!bytes.ok) return bytes;
	const material = validateInstallMaterial(scope.objectId, ...bytes.value, scope.epoch === 0);
	if (
		!material.ok ||
		!sameScope(material.value.stored.scope, scope) ||
		material.value.parametersDigest !== record.parametersDigest
	) {
		return failure("store-poisoned");
	}
	return objectFreeze({
		ok: true,
		value: objectFreeze({ ...material.value.stored, nextJournalSequence: record.nextJournalSequence }),
	});
}

function captureAppend(input: unknown): Captured<LiveJournalPendingRow> {
	try {
		if (typeof input !== "object" || input === null) return failure("malformed-input");
		const sourceDescriptor = getOwnPropertyDescriptor(input, "sourceKind");
		if (sourceDescriptor === undefined || !("value" in sourceDescriptor)) return failure("malformed-input");
		const sourceKind = sourceDescriptor.value;
		const keys = sourceKind === "received" ? RECEIVED_KEYS : sourceKind === "local-issued" ? LOCAL_KEYS : undefined;
		if (keys === undefined) return failure("malformed-input");
		const record = snapshotRecord(input, keys);
		if (record === undefined) return failure("malformed-input");
		const scope = copyScope(record.scope);
		const vertexDigest = record.vertexDigest;
		if (scope === undefined || !isDigest(vertexDigest)) return failure("malformed-input");
		if (sourceKind === "received") {
			const exactCanonicalPreimageBytes = copyBytes(record.exactCanonicalPreimageBytes);
			const detachedSignature = copyBytes(record.detachedSignature, 64);
			if (exactCanonicalPreimageBytes === undefined || detachedSignature === undefined) {
				return failure("malformed-input");
			}
			return objectFreeze({
				ok: true,
				value: objectFreeze({
					detachedSignature,
					exactCanonicalPreimageBytes,
					scope,
					sourceKind: "received" as const,
					vertexDigest,
				}),
			});
		}
		const author = record.author;
		const authorSequence = record.authorSequence;
		if (!validText(author) || !isSafeIntegerBetween(authorSequence, 0)) return failure("malformed-input");
		return objectFreeze({
			ok: true,
			value: objectFreeze({
				author,
				authorSequence,
				scope,
				sourceKind: "local-issued" as const,
				vertexDigest,
			}),
		});
	} catch {
		return failure("malformed-input");
	}
}

/** Captures an optional exact native currency restriction using the original row/control owners. */
export function captureSourceBoundJournalAppendInput(input: unknown): Captured<
	Readonly<{
		row: LiveJournalPendingRow;
		expectedNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>;
	}>
> {
	try {
		const sourceKind =
			typeof input === "object" && input !== null ? getOwnPropertyDescriptor(input, "sourceKind") : undefined;
		const keys =
			sourceKind !== undefined && "value" in sourceKind
				? sourceKind.value === "received"
					? RECEIVED_KEYS
					: sourceKind.value === "local-issued"
						? LOCAL_KEYS
						: undefined
				: undefined;
		if (keys === undefined) return failure("malformed-input");
		const record = snapshotRecord(input, [...keys, "expectedNativeImage"]);
		if (record === undefined) return failure("malformed-input");
		const expected = snapshotRecord(record.expectedNativeImage, ["imageDigest", "controlBytes"]);
		if (expected === undefined || !isDigest(expected.imageDigest)) return failure("malformed-input");
		let controlBytes: Uint8Array | null = null;
		if (expected.controlBytes !== null) {
			const carrier = expected.controlBytes,
				length = intrinsicByteLength.call(carrier) as number,
				buffer = intrinsicBuffer.call(carrier) as ArrayBuffer,
				offset = intrinsicByteOffset.call(carrier) as number;
			intrinsicArrayBufferLength.call(buffer);
			if (length === 0 || length > LIVE_JOURNAL_RETIREMENT_CONTROL_MAX_BYTES) return failure("malformed-input");
			controlBytes = new Uint8Array(new Uint8Array(buffer, offset, length));
			decodeJournalRetirementControl(controlBytes);
		}
		const { expectedNativeImage: _expected, ...row } = record;
		const captured = captureAppend(row);
		if (!captured.ok) return captured;
		if (
			controlBytes !== null &&
			decodeJournalRetirementControl(controlBytes).objectId !== captured.value.scope.objectId
		)
			return failure("malformed-input");
		return objectFreeze({
			ok: true,
			value: objectFreeze({
				row: captured.value,
				expectedNativeImage: objectFreeze({ imageDigest: expected.imageDigest, controlBytes }),
			}),
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Captures one batched local append: one scope, one exact native source checkpoint, and 1 to
 * LIVE_JOURNAL_APPEND_BATCH_MAX_ROWS local rows, each captured exactly as a source-bound single append of
 * it would be. A row repeating another row's digest or local reference is malformed.
 * @param input - Untrusted batched append input.
 * @returns The detached scope, rows and checkpoint, or a closed failure.
 */
export function captureLocalBatchJournalAppendInput(input: unknown): Captured<
	Readonly<{
		scope: LiveJournalScope;
		rows: readonly Extract<LiveJournalPendingRow, { readonly sourceKind: "local-issued" }>[];
		expectedNativeImage?: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>;
	}>
> {
	try {
		const hasExpected =
			typeof input === "object" &&
			input !== null &&
			getOwnPropertyDescriptor(input, "expectedNativeImage") !== undefined;
		const record = snapshotRecord(input, hasExpected ? ["expectedNativeImage", "rows", "scope"] : ["rows", "scope"]);
		if (record === undefined || !arrayIsArray(record.rows)) return failure("malformed-input");
		const lengthDescriptor = getOwnPropertyDescriptor(record.rows, "length");
		const length: unknown =
			lengthDescriptor !== undefined && "value" in lengthDescriptor ? lengthDescriptor.value : undefined;
		if (
			!isSafeIntegerBetween(length, 1, LIVE_JOURNAL_APPEND_BATCH_MAX_ROWS) ||
			ownKeys(record.rows).length !== (length as number) + 1
		)
			return failure("malformed-input");
		const rows: Extract<LiveJournalPendingRow, { readonly sourceKind: "local-issued" }>[] = [];
		let scope: LiveJournalScope | undefined;
		let expectedNativeImage: Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }> | undefined;
		for (let index = 0; index < (length as number); index++) {
			const descriptor = getOwnPropertyDescriptor(record.rows, String(index));
			if (descriptor === undefined || !("value" in descriptor)) return failure("malformed-input");
			const row = snapshotRecord(descriptor.value, ["author", "authorSequence", "vertexDigest"]);
			if (row === undefined) return failure("malformed-input");
			let value: LiveJournalPendingRow;
			if (hasExpected) {
				const captured = captureSourceBoundJournalAppendInput({
					author: row.author,
					authorSequence: row.authorSequence,
					expectedNativeImage: record.expectedNativeImage,
					scope: record.scope,
					sourceKind: "local-issued",
					vertexDigest: row.vertexDigest,
				});
				if (!captured.ok) return captured;
				value = captured.value.row;
				expectedNativeImage ??= captured.value.expectedNativeImage;
			} else {
				const captured = captureAppend({
					author: row.author,
					authorSequence: row.authorSequence,
					scope: record.scope,
					sourceKind: "local-issued",
					vertexDigest: row.vertexDigest,
				});
				if (!captured.ok) return captured;
				value = captured.value;
			}
			if (value.sourceKind !== "local-issued") return failure("malformed-input");
			if (
				rows.some(
					(prior) =>
						prior.vertexDigest === value.vertexDigest ||
						(prior.author === value.author && prior.authorSequence === value.authorSequence)
				)
			)
				return failure("malformed-input");
			scope ??= value.scope;
			rows.push(value);
		}
		if (scope === undefined || (hasExpected && expectedNativeImage === undefined)) return failure("malformed-input");
		return objectFreeze({
			ok: true,
			value: objectFreeze({
				scope,
				rows: objectFreeze(rows),
				...(expectedNativeImage === undefined ? {} : { expectedNativeImage }),
			}),
		});
	} catch {
		return failure("malformed-input");
	}
}

function validateReceived(candidate: LiveJournalPendingRow): Captured<LiveJournalPendingRow> {
	if (candidate.sourceKind !== "received") return objectFreeze({ ok: true, value: candidate });
	const vertex = exactDecoded(candidate.exactCanonicalPreimageBytes, VERTEX_KEYS, ["settlementSource"]);
	if (vertex === undefined || !validateVertex(vertex)) return failure("noncanonical-preimage");
	if (Object.prototype.hasOwnProperty.call(vertex, "settlementSource")) {
		const value = vertex.settlementSource;
		if (
			value === null ||
			typeof value !== "object" ||
			arrayIsArray(value) ||
			(getPrototypeOf(value) !== Object.prototype && getPrototypeOf(value) !== null)
		)
			return failure("noncanonical-preimage");
	}
	if (
		vertex.objectId !== candidate.scope.objectId ||
		vertex.epoch !== candidate.scope.epoch ||
		vertex.anchor !== candidate.scope.anchorDigest
	) {
		return failure("wrong-scope");
	}
	if (lowerHex(hashDomain("ts-drp/vertex/v3", candidate.exactCanonicalPreimageBytes)) !== candidate.vertexDigest) {
		return failure("digest-mismatch");
	}
	return objectFreeze({ ok: true, value: candidate });
}

function captureReadiness(input: unknown): Captured<LiveJournalScope> {
	const record = snapshotRecord(input, READINESS_KEYS);
	if (record === undefined) return failure("malformed-input");
	const scope = copyScope(record.scope);
	return scope === undefined ? failure("malformed-input") : objectFreeze({ ok: true, value: scope });
}

function copyToken(value: unknown): LiveJournalSnapshotToken | undefined {
	const record = snapshotRecord(value, TOKEN_KEYS);
	if (record === undefined) return undefined;
	const scope = copyScope(record.scope);
	if (
		scope === undefined ||
		record.kind !== "v3-live-journal-snapshot-token-1" ||
		!isSafeIntegerBetween(record.highWatermark, 0) ||
		!isDigest(record.genesisDigest) ||
		!isDigest(record.parametersDigest) ||
		!isDigest(record.orderedRowDigest) ||
		!isDigest(record.snapshotDigest)
	) {
		return undefined;
	}
	return objectFreeze({
		genesisDigest: record.genesisDigest,
		highWatermark: record.highWatermark,
		kind: "v3-live-journal-snapshot-token-1",
		orderedRowDigest: record.orderedRowDigest,
		parametersDigest: record.parametersDigest,
		scope,
		snapshotDigest: record.snapshotDigest,
	});
}

function capturePage(input: unknown): Captured<CapturedPage> {
	try {
		if (typeof input !== "object" || input === null || arrayIsArray(input)) return failure("malformed-input");
		const prototype = getPrototypeOf(input);
		if (prototype !== Object.prototype && prototype !== null) return failure("malformed-input");
		const keys = ownKeys(input);
		if (
			keys.some((key) => typeof key !== "string" || !["afterSequence", "limit", "scope", "snapshot"].includes(key)) ||
			!keys.includes("scope") ||
			!keys.includes("snapshot")
		) {
			return failure("malformed-input");
		}
		const record: Record<string, unknown> = {};
		for (const key of keys as string[]) {
			const descriptor = getOwnPropertyDescriptor(input, key);
			if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable)
				return failure("malformed-input");
			record[key] = descriptor.value;
		}
		const scope = copyScope(record.scope);
		const snapshot = copyToken(record.snapshot);
		if (scope === undefined || snapshot === undefined) return failure("malformed-input");
		if (!sameScope(scope, snapshot.scope)) return failure("wrong-scope");
		const limit = record.limit === undefined ? 64 : record.limit;
		const startsBeforeZero = record.afterSequence === undefined || record.afterSequence === null;
		const afterSequence = startsBeforeZero ? -1 : record.afterSequence;
		if (!isSafeIntegerBetween(limit, 1, 128) || (!startsBeforeZero && !isSafeIntegerBetween(afterSequence, 0))) {
			return failure("malformed-input");
		}
		return objectFreeze({
			ok: true,
			value: objectFreeze({ afterSequence: afterSequence as number, limit, scope, snapshot }),
		});
	} catch {
		return failure("malformed-input");
	}
}

/**
 * Captures one closed public input using only descriptor snapshots and detached byte copies.
 * @param operation - Closed operation discriminator selecting the input contract.
 * @param input - Untrusted public input to capture.
 * @returns A detached immutable value or a closed failure.
 */
export function captureLiveJournalInput(
	operation: "anchorRead" | "append" | "install" | "installEpochAnchor" | "page" | "readiness" | "received",
	input: unknown
): Captured<CapturedInstall | CapturedPage | LiveJournalAnchorReadInput | LiveJournalPendingRow | LiveJournalScope> {
	if (operation === "anchorRead") return captureAnchorRead(input);
	if (operation === "install") return captureInstall(input, true);
	if (operation === "installEpochAnchor") return captureInstall(input, false);
	if (operation === "append") return captureAppend(input);
	if (operation === "readiness") return captureReadiness(input);
	if (operation === "page") return capturePage(input);
	return validateReceived(input as LiveJournalPendingRow);
}

function captureAnchorRead(input: unknown): Captured<LiveJournalAnchorReadInput> {
	const record = snapshotRecord(input, ANCHOR_READ_KEYS);
	if (record === undefined) return failure("malformed-input");
	const scope = copyScope(record.scope);
	if (scope === undefined || !isSafeIntegerBetween(record.maxBytes, 0, LIVE_JOURNAL_ANCHOR_READ_MAX_BYTES)) {
		return failure("malformed-input");
	}
	return objectFreeze({ ok: true, value: objectFreeze({ maxBytes: record.maxBytes, scope }) });
}

/**
 * Captures only an exact anchor projection, gating intrinsic bytes before copy or decoding.
 * @param expected - Untrusted exact scope and local byte allowance.
 * @param observation - Closed native anchor projection, not a complete stored scope.
 * @returns Detached anchor bytes or a read-local refusal.
 */
export function captureLiveJournalAnchorReadObservation(
	expected: LiveJournalAnchorReadInput,
	observation: unknown
): LiveJournalAnchorReadResult {
	const captured = captureAnchorRead(expected);
	if (!captured.ok) return captured;
	const record = snapshotRecord(observation, ANCHOR_READ_OBSERVATION_KEYS);
	if (record === undefined) return failure("store-poisoned");
	const scope = copyScope(record.scope);
	if (scope === undefined || !sameScope(scope, captured.value.scope)) return failure("store-poisoned");
	let bytes: Uint8Array;
	try {
		const carrier = record.exactCanonicalAnchorPreimageBytes;
		if (intrinsicArrayKind.call(carrier) !== "Uint8Array") return failure("store-poisoned");
		const length = intrinsicByteLength.call(carrier) as number;
		const buffer = intrinsicBuffer.call(carrier) as ArrayBuffer;
		// The ArrayBuffer brand check rejects actual shared backing, even behind shadowed properties.
		intrinsicArrayBufferLength.call(buffer);
		if (length === 0) return failure("store-poisoned");
		if (length > captured.value.maxBytes) return objectFreeze({ kind: "read-budget-exceeded", ok: false });
		const offset = intrinsicByteOffset.call(carrier) as number;
		bytes = new Uint8Array(new Uint8Array(buffer, offset, length));
	} catch {
		return failure("store-poisoned");
	}
	const anchor = exactDecoded(bytes, ANCHOR_KEYS);
	if (
		anchor === undefined ||
		!validateAnchor(anchor) ||
		anchor.objectId !== scope.objectId ||
		anchor.epoch !== scope.epoch ||
		lowerHex(hashDomain("ts-drp/epoch-anchor/v3", bytes)) !== scope.anchorDigest
	) {
		return failure("store-poisoned");
	}
	return objectFreeze({ exactCanonicalAnchorPreimageBytes: bytes, kind: "present", ok: true, scope });
}

function sameBytesOptional(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
	return left !== undefined && right !== undefined && bytesEqual(left, right);
}

/**
 * Applies the sole digest/local-reference duplicate and conflict precedence table.
 * @param probe - Captured candidate and existing durable rows.
 * @returns The append, idempotent, or conflict decision.
 */
export function decideLiveJournalDuplicate(probe: DuplicateProbe): DuplicateDecision {
	const { candidate, digestRow, referenceRow } = probe;
	if (candidate.sourceKind === "received") {
		if (digestRow === null) return objectFreeze({ action: "append" });
		if (
			digestRow.sourceKind === "received" &&
			(!sameBytesOptional(digestRow.exactCanonicalPreimageBytes, candidate.exactCanonicalPreimageBytes) ||
				!sameBytesOptional(digestRow.detachedSignature, candidate.detachedSignature))
		) {
			return objectFreeze({ action: "conflict" });
		}
		return objectFreeze({
			action: "idempotent",
			journalSequence: digestRow.journalSequence,
			sourceKind: digestRow.sourceKind,
		});
	}
	if (referenceRow !== null && referenceRow.vertexDigest !== candidate.vertexDigest) {
		return objectFreeze({ action: "conflict" });
	}
	if (digestRow !== null && referenceRow !== null && digestRow.journalSequence !== referenceRow.journalSequence) {
		return objectFreeze({ action: "conflict" });
	}
	if (digestRow === null && referenceRow === null) return objectFreeze({ action: "append" });
	if (digestRow === null) return objectFreeze({ action: "conflict" });
	if (
		digestRow.sourceKind === "local-issued" &&
		(digestRow.author !== candidate.author || digestRow.authorSequence !== candidate.authorSequence)
	) {
		return objectFreeze({ action: "conflict" });
	}
	return objectFreeze({
		action: "idempotent",
		journalSequence: digestRow.journalSequence,
		sourceKind: digestRow.sourceKind,
	});
}

function sameInstalledScope(left: LiveJournalStoredScope, right: LiveJournalStoredScope): boolean {
	return (
		sameScope(left.scope, right.scope) &&
		left.parametersDigest === right.parametersDigest &&
		bytesEqual(left.exactCanonicalAnchorPreimageBytes, right.exactCanonicalAnchorPreimageBytes) &&
		bytesEqual(left.detachedAnchorSignature, right.detachedAnchorSignature) &&
		bytesEqual(left.exactCanonicalParametersCarrierBytes, right.exactCanonicalParametersCarrierBytes)
	);
}

function sameStoredRow(left: LiveJournalStoredRow, right: LiveJournalStoredRow): boolean {
	if (
		left.sourceKind !== right.sourceKind ||
		!sameScope(left.scope, right.scope) ||
		left.journalSequence !== right.journalSequence ||
		left.vertexDigest !== right.vertexDigest
	) {
		return false;
	}
	return left.sourceKind === "received" && right.sourceKind === "received"
		? bytesEqual(left.exactCanonicalPreimageBytes, right.exactCanonicalPreimageBytes) &&
				bytesEqual(left.detachedSignature, right.detachedSignature)
		: left.sourceKind === "local-issued" &&
				right.sourceKind === "local-issued" &&
				left.author === right.author &&
				left.authorSequence === right.authorSequence;
}

function targetIsPresent(snapshot: LiveJournalDurableSnapshot | null, target: MutationTarget): boolean {
	if (snapshot === null) return false;
	if (target.kind === "install") {
		return sameInstalledScope(snapshot.scope, target.scope);
	}
	const row = snapshot.rows.find(({ journalSequence }) => journalSequence === target.row.journalSequence);
	return (
		row !== undefined &&
		sameStoredRow(row, target.row) &&
		snapshot.scope.nextJournalSequence > target.row.journalSequence
	);
}

function exactBefore(
	snapshot: LiveJournalDurableSnapshot | null,
	before: LiveJournalDurableSnapshot | null,
	target: MutationTarget
): boolean {
	if (target.kind === "install") return snapshot === null && before === null;
	if (snapshot === null || before === null) return false;
	return (
		sameInstalledScope(snapshot.scope, before.scope) &&
		before.scope.nextJournalSequence === target.row.journalSequence &&
		snapshot.scope.nextJournalSequence === target.row.journalSequence &&
		!snapshot.rows.some(({ journalSequence }) => journalSequence === target.row.journalSequence)
	);
}

/**
 * Classifies one postcommit target closure while permitting unrelated later appends.
 * @param input - Before, actual, and mutation-target closure.
 * @returns The exact-new, exact-old, mixed, or unreadable classification.
 */
export function classifyLiveJournalMutationObservation(input: MutationObservationInput): MutationDecision {
	try {
		if (input.actual === undefined) return "unreadable";
		const addressedBefore = captureAddressedObservation(input.before);
		const addressedActual = captureAddressedObservation(input.actual);
		if (addressedBefore !== undefined || addressedActual !== undefined) {
			const target = captureAppendTarget(input.target);
			if (addressedBefore === undefined || addressedActual === undefined || target === undefined) return "mixed";
			if (
				addressedBefore.row !== null ||
				!sameScope(addressedBefore.scope.scope, target.row.scope) ||
				addressedBefore.scope.nextJournalSequence !== target.row.journalSequence
			) {
				return "mixed";
			}
			if (
				addressedActual.row !== null &&
				sameInstalledScope(addressedActual.scope, addressedBefore.scope) &&
				sameStoredRow(addressedActual.row, target.row) &&
				addressedActual.scope.nextJournalSequence === target.row.journalSequence + 1
			) {
				return "exact-new";
			}
			if (
				addressedActual.row === null &&
				sameInstalledScope(addressedActual.scope, addressedBefore.scope) &&
				addressedActual.scope.nextJournalSequence === target.row.journalSequence
			) {
				return "exact-old";
			}
			return "mixed";
		}
		const actual = input.actual === null ? null : captureDurableSnapshot(input.actual);
		if (actual === undefined) return "mixed";
		let before: LiveJournalDurableSnapshot | null = null;
		if (input.before !== null) {
			const beforeScope = captureStoredScope(input.before.scope);
			if (beforeScope === undefined) return "mixed";
			before = { rows: [], scope: beforeScope };
		}
		let target: MutationTarget | undefined;
		if (input.target.kind === "install") {
			const scope = captureStoredScope(input.target.scope);
			target = scope === undefined ? undefined : { kind: "install", scope };
		} else {
			const row = captureStoredRow(input.target.row);
			target = row === undefined ? undefined : { kind: "append", row };
		}
		if (target === undefined) return "mixed";
		if (targetIsPresent(actual, target)) return "exact-new";
		if (exactBefore(actual, before, target)) return "exact-old";
		return "mixed";
	} catch {
		return "mixed";
	}
}

/**
 * Classifies the one postcommit read of a batched local append: the stored scope header and the rows at
 * the batch's journal sequences. Every target present (later unrelated appends permitted) is exact-new;
 * no target present with the header where it was is exact-old; anything else is mixed.
 * @param input - The scope header before the batch, the read (undefined: unreadable), and the targets.
 * @returns The exact-new, exact-old, mixed, or unreadable classification.
 */
export function classifyLiveJournalBatchAppendObservation(
	input: Readonly<{
		before: unknown;
		actual: Readonly<{ scope: unknown; rows: readonly unknown[] }> | undefined;
		targets: readonly unknown[];
	}>
): MutationDecision {
	try {
		if (input.actual === undefined) return "unreadable";
		const before = captureStoredScope(input.before);
		const actualScope = input.actual.scope === null ? undefined : captureStoredScope(input.actual.scope);
		const targets = input.targets.map((target) => captureStoredRow(target));
		if (
			before === undefined ||
			actualScope === undefined ||
			targets.length === 0 ||
			targets.length !== input.actual.rows.length ||
			!sameInstalledScope(actualScope, before)
		)
			return "mixed";
		const first = before.nextJournalSequence;
		const observed = input.actual.rows.map((row) => (row === null ? null : captureStoredRow(row)));
		for (let index = 0; index < targets.length; index++) {
			const target = targets[index];
			if (target === undefined || observed[index] === undefined || target.journalSequence !== first + index)
				return "mixed";
		}
		if (
			observed.every((row, index) => row !== null && sameStoredRow(row!, targets[index]!)) &&
			actualScope.nextJournalSequence >= first + targets.length
		)
			return "exact-new";
		if (observed.every((row) => row === null) && actualScope.nextJournalSequence === first) return "exact-old";
		return "mixed";
	} catch {
		return "mixed";
	}
}

function captureAddressedObservation(
	value: unknown
): Readonly<{ readonly row: LiveJournalStoredRow | null; readonly scope: LiveJournalStoredScope }> | undefined {
	const record = snapshotRecord(value, ADDRESSED_OBSERVATION_KEYS, true);
	if (record === undefined || record.kind !== "append-addressed") return undefined;
	const scope = captureStoredScope(record.scope, true);
	const row = record.row === null ? null : captureStoredRow(record.row, true);
	return scope === undefined || row === undefined ? undefined : { row, scope };
}

function captureAppendTarget(value: unknown): Extract<MutationTarget, { readonly kind: "append" }> | undefined {
	const record = snapshotRecord(value, APPEND_TARGET_KEYS, true);
	if (record === undefined || record.kind !== "append") return undefined;
	const row = captureStoredRow(record.row, true);
	return row === undefined ? undefined : { kind: "append", row };
}

function captureStoredScope(value: unknown, requireOrdinaryPrototype = false): LiveJournalStoredScope | undefined {
	const record = snapshotRecord(value, STORED_SCOPE_KEYS, requireOrdinaryPrototype);
	if (record === undefined) return undefined;
	const scope = copyScope(record.scope, requireOrdinaryPrototype);
	const anchor = copyBytes(record.exactCanonicalAnchorPreimageBytes);
	const signature = copyBytes(record.detachedAnchorSignature, 64);
	const parameters = copyBytes(record.exactCanonicalParametersCarrierBytes);
	if (
		scope === undefined ||
		anchor === undefined ||
		signature === undefined ||
		parameters === undefined ||
		!isDigest(record.parametersDigest) ||
		!isSafeIntegerBetween(record.nextJournalSequence, 0)
	) {
		return undefined;
	}
	return {
		detachedAnchorSignature: signature,
		exactCanonicalAnchorPreimageBytes: anchor,
		exactCanonicalParametersCarrierBytes: parameters,
		nextJournalSequence: record.nextJournalSequence,
		parametersDigest: record.parametersDigest,
		scope,
	};
}

function captureStoredRow(value: unknown, requireOrdinaryPrototype = false): LiveJournalStoredRow | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	let sourceKind: unknown;
	try {
		const descriptor = getOwnPropertyDescriptor(value, "sourceKind");
		if (descriptor === undefined || !("value" in descriptor)) return undefined;
		sourceKind = descriptor.value;
	} catch {
		return undefined;
	}
	const keys =
		sourceKind === "received" ? STORED_RECEIVED_KEYS : sourceKind === "local-issued" ? STORED_LOCAL_KEYS : undefined;
	if (keys === undefined) return undefined;
	const record = snapshotRecord(value, keys, requireOrdinaryPrototype);
	if (record === undefined) return undefined;
	const scope = copyScope(record.scope, requireOrdinaryPrototype);
	if (scope === undefined || !isDigest(record.vertexDigest) || !isSafeIntegerBetween(record.journalSequence, 0)) {
		return undefined;
	}
	if (sourceKind === "received") {
		const bytes = copyBytes(record.exactCanonicalPreimageBytes);
		const signature = copyBytes(record.detachedSignature, 64);
		if (bytes === undefined || signature === undefined) return undefined;
		return {
			detachedSignature: signature,
			exactCanonicalPreimageBytes: bytes,
			journalSequence: record.journalSequence,
			scope,
			sourceKind: "received",
			vertexDigest: record.vertexDigest,
		};
	}
	if (!validText(record.author) || !isSafeIntegerBetween(record.authorSequence, 0)) return undefined;
	return {
		author: record.author,
		authorSequence: record.authorSequence,
		journalSequence: record.journalSequence,
		scope,
		sourceKind: "local-issued",
		vertexDigest: record.vertexDigest,
	};
}

function captureDurableSnapshot(value: unknown): LiveJournalDurableSnapshot | undefined {
	const record = snapshotRecord(value, DURABLE_SNAPSHOT_KEYS);
	if (record === undefined || !arrayIsArray(record.rows)) return undefined;
	const scope = captureStoredScope(record.scope);
	if (scope === undefined || record.rows.length !== scope.nextJournalSequence) return undefined;
	try {
		const rows = record.rows.map((row) => captureStoredRow(row));
		if (rows.some((row) => row === undefined)) return undefined;
		return { rows: rows as LiveJournalStoredRow[], scope };
	} catch {
		return undefined;
	}
}

function cloneRow(row: LiveJournalStoredRow): LiveJournalAcceptedRow {
	const scope = cloneScope(row.scope);
	return objectFreeze(
		row.sourceKind === "received"
			? {
					detachedSignature: new Uint8Array(row.detachedSignature),
					exactCanonicalPreimageBytes: new Uint8Array(row.exactCanonicalPreimageBytes),
					journalSequence: row.journalSequence,
					scope,
					sourceKind: "received" as const,
					vertexDigest: row.vertexDigest,
				}
			: {
					author: row.author,
					authorSequence: row.authorSequence,
					journalSequence: row.journalSequence,
					scope,
					sourceKind: "local-issued" as const,
					vertexDigest: row.vertexDigest,
				}
	);
}

function rowCommitment(row: LiveJournalStoredRow): string {
	const preimage =
		row.sourceKind === "received"
			? {
					kind: "v3-live-journal-received-row-1",
					objectId: row.scope.objectId,
					epoch: row.scope.epoch,
					anchorDigest: row.scope.anchorDigest,
					journalSequence: row.journalSequence,
					sourceKind: row.sourceKind,
					vertexDigest: row.vertexDigest,
					exactCanonicalPreimageBytes: row.exactCanonicalPreimageBytes,
					detachedSignature: row.detachedSignature,
				}
			: {
					kind: "v3-live-journal-local-row-1",
					objectId: row.scope.objectId,
					epoch: row.scope.epoch,
					anchorDigest: row.scope.anchorDigest,
					journalSequence: row.journalSequence,
					sourceKind: row.sourceKind,
					vertexDigest: row.vertexDigest,
					author: row.author,
					authorSequence: row.authorSequence,
				};
	return lowerHex(hashDomain(LIVE_JOURNAL_DOMAINS.row, encodeCanonical(preimage)));
}

/** Optional syntax/hash facts owned by one native-store facade. No native
 * image, snapshot token, signature authority or paid allowance is retained. */
export interface LiveJournalSnapshotValidation {
	release(): void;
}
interface SnapshotValidationFacts {
	row(row: LiveJournalStoredRow): string | undefined;
	install(stored: LiveJournalStoredScope): boolean;
}
const snapshotValidationOwners = new WeakMap<object, SnapshotValidationFacts>();

/**
 * Reuses only original successful leaf validation after exact detached byte
 * AND metadata comparison. The caller must still acquire/capture fresh native
 * contents and run every sequence/duplicate/context/control/currency check.
 * Retention is bounded by existing journal image bytes/row counts; overflow
 * validates normally, never refuses work. This owner is not shared by stores.
 */
export function createLiveJournalSnapshotValidation(): LiveJournalSnapshotValidation {
	const rows = new Map<string, { row: LiveJournalStoredRow; digest: string; bytes: number }>();
	const installs = new Map<string, { stored: LiveJournalStoredScope; bytes: number }>();
	let retainedBytes = 0;
	const rowKey = (row: LiveJournalStoredRow) =>
		JSON.stringify([row.scope.objectId, row.scope.epoch, row.scope.anchorDigest, row.journalSequence]);
	const room = (bytes: number): boolean => {
		if (bytes > LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes) return false;
		while (
			bytes > LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes - retainedBytes ||
			rows.size + installs.size >= LIVE_JOURNAL_RETIREMENT_LIMITS.maxRows
		) {
			const first = rows.keys().next().value;
			if (first !== undefined) {
				retainedBytes -= rows.get(first)!.bytes;
				rows.delete(first);
				continue;
			}
			const header = installs.keys().next().value;
			if (header === undefined) return false;
			retainedBytes -= installs.get(header)!.bytes;
			installs.delete(header);
		}
		return true;
	};
	const facts: SnapshotValidationFacts = {
		row: (row) => {
			const key = rowKey(row),
				prior = rows.get(key);
			if (prior !== undefined && sameStoredRow(prior.row, row)) {
				rows.delete(key);
				rows.set(key, prior);
				return prior.digest;
			}
			if (!validateReceived(row).ok) return undefined;
			const digest = rowCommitment(row);
			// These are private captureDurableSnapshot rows. Public replay rows
			// are separately cloned; neither input nor output can mutate a fact.
			let bytes: number;
			try {
				bytes = canonicalWidth(row);
			} catch {
				return digest;
			}
			if (prior !== undefined) {
				retainedBytes -= prior.bytes;
				rows.delete(key);
			}
			if (room(bytes)) {
				rows.set(key, { row, digest, bytes });
				retainedBytes += bytes;
			}
			return digest;
		},
		install: (stored) => {
			const key = JSON.stringify([stored.scope.objectId, stored.scope.epoch, stored.scope.anchorDigest]);
			const prior = installs.get(key);
			if (prior !== undefined && sameInstalledScope(prior.stored, stored)) return true;
			if (!validateSnapshotInstall(stored)) return false;
			let bytes: number;
			try {
				bytes = canonicalWidth(stored);
			} catch {
				return true;
			}
			if (prior !== undefined) {
				retainedBytes -= prior.bytes;
				installs.delete(key);
			}
			if (installs.size >= LIVE_JOURNAL_RETIREMENT_LIMITS.maxScopes) {
				const first = installs.keys().next().value;
				if (first !== undefined) {
					retainedBytes -= installs.get(first)!.bytes;
					installs.delete(first);
				}
			}
			if (room(bytes)) {
				installs.set(key, { stored, bytes });
				retainedBytes += bytes;
			}
			return true;
		},
	};
	const owner = objectFreeze({
		release: () => {
			snapshotValidationOwners.delete(owner);
			rows.clear();
			installs.clear();
			retainedBytes = 0;
		},
	});
	snapshotValidationOwners.set(owner, facts);
	return owner;
}

function validateSnapshotInstall(stored: LiveJournalStoredScope): boolean {
	const captured = captureInstall(
		{
			detachedAnchorSignature: stored.detachedAnchorSignature,
			exactCanonicalAnchorPreimageBytes: stored.exactCanonicalAnchorPreimageBytes,
			exactCanonicalParametersCarrierBytes: stored.exactCanonicalParametersCarrierBytes,
			objectId: stored.scope.objectId,
		},
		stored.scope.epoch === 0
	);
	return (
		captured.ok &&
		captured.value.parametersDigest === stored.parametersDigest &&
		sameScope(captured.value.stored.scope, stored.scope)
	);
}

// Preserve the original defensive recapture: a public input's Array.map can
// return rows other than those visited by the first capture. Only this private
// recapture may enroll leaf facts; no caller supplies a "validated" row/token.
function deriveToken(
	snapshot: LiveJournalDurableSnapshot,
	validation: SnapshotValidationFacts | undefined,
	materialize: false
): true | undefined;
function deriveToken(
	snapshot: LiveJournalDurableSnapshot,
	validation?: SnapshotValidationFacts
): LiveJournalSnapshotToken | undefined;
function deriveToken(
	snapshot: LiveJournalDurableSnapshot,
	validation?: SnapshotValidationFacts,
	materialize = true
): LiveJournalSnapshotToken | true | undefined {
	const captured = captureDurableSnapshot(snapshot);
	if (captured === undefined) return undefined;
	const stored = captured.scope;
	const exactRows = captured.rows;
	const digests = new Set<string>();
	const references = new Set<string>();
	const rowCommitmentDigests: string[] = [];
	for (let index = 0; index < exactRows.length; index++) {
		const row = exactRows[index];
		if (row === undefined || row.journalSequence !== index || !sameScope(row.scope, stored.scope)) return undefined;
		if (digests.has(row.vertexDigest)) return undefined;
		digests.add(row.vertexDigest);
		if (row.sourceKind === "local-issued") {
			const reference = `${row.author.length}:${row.author}:${row.authorSequence}`;
			if (references.has(reference)) return undefined;
			references.add(reference);
		} else if (validation === undefined) {
			const captured = validateReceived(row);
			if (!captured.ok) return undefined;
		}
		const commitment = validation === undefined ? rowCommitment(row) : validation.row(row);
		if (commitment === undefined) return undefined;
		rowCommitmentDigests.push(commitment);
	}
	if (!(validation === undefined ? validateSnapshotInstall(stored) : validation.install(stored))) return undefined;
	const highWatermark = stored.nextJournalSequence;
	const orderBytes = encodeCanonical({
		kind: "v3-live-journal-order-1",
		objectId: stored.scope.objectId,
		epoch: stored.scope.epoch,
		anchorDigest: stored.scope.anchorDigest,
		highWatermark,
		rowCommitmentDigests,
	});
	// Validation-only native closure checks still run both original canonical
	// envelope encodings. Every hash is exactly 64 ASCII hex characters, so the
	// placeholder preserves their byte/item/depth refusals without hashing a
	// token that this caller discards. Leaf commitment validation stays above.
	const orderedRowDigest = materialize ? lowerHex(hashDomain(LIVE_JOURNAL_DOMAINS.order, orderBytes)) : "0".repeat(64);
	const genesisDigest = stored.scope.anchorDigest;
	const snapshotBytes = encodeCanonical({
		kind: "v3-live-journal-snapshot-1",
		objectId: stored.scope.objectId,
		epoch: stored.scope.epoch,
		anchorDigest: stored.scope.anchorDigest,
		highWatermark,
		genesisDigest,
		parametersDigest: stored.parametersDigest,
		orderedRowDigest,
	});
	if (!materialize) return true;
	const snapshotDigest = lowerHex(hashDomain(LIVE_JOURNAL_DOMAINS.snapshot, snapshotBytes));
	return objectFreeze({
		genesisDigest,
		highWatermark,
		kind: "v3-live-journal-snapshot-token-1",
		orderedRowDigest,
		parametersDigest: stored.parametersDigest,
		scope: cloneScope(stored.scope),
		snapshotDigest,
	});
}

function tokenEqual(left: LiveJournalSnapshotToken, right: LiveJournalSnapshotToken): boolean {
	return (
		left.kind === right.kind &&
		sameScope(left.scope, right.scope) &&
		left.highWatermark === right.highWatermark &&
		left.genesisDigest === right.genesisDigest &&
		left.parametersDigest === right.parametersDigest &&
		left.orderedRowDigest === right.orderedRowDigest &&
		left.snapshotDigest === right.snapshotDigest
	);
}

type SnapshotDerivationInput = Readonly<{
	readonly durable: LiveJournalDurableSnapshot;
	readonly highWatermark?: number;
	readonly supplied?: LiveJournalSnapshotToken;
	readonly validation?: LiveJournalSnapshotValidation;
}>;

type SnapshotDerivation =
	| Readonly<{
			readonly ok: true;
			readonly rows: readonly LiveJournalAcceptedRow[];
			readonly token: LiveJournalSnapshotToken;
	  }>
	| Readonly<{ readonly ok: false; readonly kind: "digest-mismatch" | "stale-snapshot" | "store-poisoned" }>;

// Internal captured rows never escape without the public detached-row projection.
// Readiness still validates the complete closure, including rows after an older
// requested prefix; it only omits the final copies that its caller discards.
function deriveCapturedSnapshot(input: SnapshotDerivationInput): SnapshotDerivation {
	try {
		const complete = captureDurableSnapshot(input.durable);
		if (complete === undefined) return objectFreeze({ kind: "store-poisoned", ok: false });
		const validation = input.validation === undefined ? undefined : snapshotValidationOwners.get(input.validation);
		const completeToken = deriveToken(complete, validation);
		if (completeToken === undefined) return objectFreeze({ kind: "store-poisoned", ok: false });
		const available = complete.scope.nextJournalSequence;
		const highWatermark = input.highWatermark ?? available;
		if (!isSafeIntegerBetween(highWatermark, 0)) return objectFreeze({ kind: "store-poisoned", ok: false });
		if (highWatermark > available) return objectFreeze({ kind: "stale-snapshot", ok: false });
		const durable: LiveJournalDurableSnapshot =
			highWatermark === available
				? complete
				: {
						rows: complete.rows.filter((row) => row.journalSequence < highWatermark),
						scope: { ...complete.scope, nextJournalSequence: highWatermark },
					};
		const token = highWatermark === available ? completeToken : deriveToken(durable, validation);
		if (token === undefined) return objectFreeze({ kind: "store-poisoned", ok: false });
		if (input.supplied !== undefined && !tokenEqual(input.supplied, token)) {
			return objectFreeze({ kind: "digest-mismatch", ok: false });
		}
		return objectFreeze({ ok: true, rows: durable.rows, token });
	} catch {
		return objectFreeze({ kind: "store-poisoned", ok: false });
	}
}

/**
 * Validates the complete native closure without unused replay rows or tokens.
 * @param input - Fresh durable closure and its native owner's optional leaf facts.
 * @returns Validation success, or the same complete-image refusal as replay derivation.
 */
export function validateLiveJournalSnapshot(
	input: Pick<SnapshotDerivationInput, "durable" | "validation">
): Readonly<{ readonly ok: true }> | Readonly<{ readonly ok: false; readonly kind: "store-poisoned" }> {
	try {
		const complete = captureDurableSnapshot(input.durable);
		const validation = input.validation === undefined ? undefined : snapshotValidationOwners.get(input.validation);
		if (complete === undefined || deriveToken(complete, validation, false) !== true) {
			return objectFreeze({ kind: "store-poisoned", ok: false });
		}
		// The validator returns no input or captured data. Leaf facts retain only
		// deriveToken's second private capture, including for overridden map().
		return objectFreeze({ ok: true });
	} catch {
		return objectFreeze({ kind: "store-poisoned", ok: false });
	}
}

/**
 * Validates one durable prefix and derives its exact immutable replay commitment.
 * @param input - Durable closure and optional page/snapshot constraints.
 * @returns The exact immutable replay prefix and token, or a closed failure.
 */
export function deriveLiveJournalSnapshot(input: SnapshotDerivationInput): SnapshotDerivation {
	const derived = deriveCapturedSnapshot(input);
	if (!derived.ok) return derived;
	try {
		return objectFreeze({ ok: true, rows: objectFreeze(derived.rows.map(cloneRow)), token: derived.token });
	} catch {
		return objectFreeze({ kind: "store-poisoned", ok: false });
	}
}

/** Validates the same complete closure without allocating unused replay output rows. */
export function deriveLiveJournalSnapshotReadiness(
	input: SnapshotDerivationInput
):
	| Readonly<{ readonly ok: true; readonly rowCount: number; readonly token: LiveJournalSnapshotToken }>
	| Extract<SnapshotDerivation, { readonly ok: false }> {
	const derived = deriveCapturedSnapshot(input);
	return derived.ok ? objectFreeze({ ok: true, rowCount: derived.rows.length, token: derived.token }) : derived;
}
