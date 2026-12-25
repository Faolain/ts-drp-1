import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalValuesEqual, canonicalWidth } from "@ts-drp/canonical/exact";
import { CompactMerkleAccumulator, merkleLeafHash, merkleNodeHash, verifyInclusion } from "@ts-drp/compaction";
import {
	type ArchiveAppendCapacityBound,
	type ArchiveAppendDeclaration,
	type ArchiveArtifactRef,
	type ArchiveCapacityDeclaration,
	type ArchiveCapacityPromise,
	type ArchiveIndexPageEntry,
	type ArchiveIndexPosition,
	type ArchiveKeptRange,
	type ArchivePreparedAppend,
	type ArchiveStorage,
	type ArchiveStorageCapacity,
	type ArchiveStorageRead,
	type ArchiveStorageStatus,
	type ArchiveTrimResult,
	type ArchiveWhenFull,
	COMPLETE_ARCHIVE,
	deletedArchiveIndexNodes,
	digestBlob,
	freeArchiveCapacity,
	isStorageFullError,
	minimumRollingArchiveBytes,
	rollingArchiveHeadroom,
} from "@ts-drp/storage";
import { snapshotQuarantineContract } from "@ts-drp/storage/snapshot-transfer";

import {
	isNativeReadReservationTransaction,
	joinNativeReservedRead,
	nativeReadonlyTransaction,
	NativeReadReservationOwner,
	runNativeReservedRead,
} from "./internal/native-read-reservation.js";

/** How much an archive keeps, and what it does when that is reached: the policies a host picks from. */
export {
	type ArchiveOperationLimits,
	type ArchiveRetentionPolicy,
	keepEverythingArchivePolicy,
	rollingArchivePolicy,
} from "@ts-drp/storage";

/** Dedicated isolated IndexedDB archive tier options. Mechanical custody only, never portable authority. */
export interface BrowserArchiveStorageOptions {
	readonly databaseName: string;
	readonly initialization: "create" | "reopen";
	readonly objectId: string;
	readonly pinnedGenesisAnchorDigest: string;
	/** Everything but the budget (`maxTotalEncodedBytes`, `maxArtifacts`) is fixed when the store is created. */
	readonly capacity: ArchiveStorageCapacity;
	/** What a full archive does: refuse (the default), or delete its oldest segments. May change at a reopen. */
	readonly whenFull?: ArchiveWhenFull;
}

/** One background deletion's size: small enough that a message queued behind it does not notice. */
const TRIM_SEGMENTS = 16;
/** Segments deleted per transaction while a reopen shrinks the archive to a smaller budget. */
const SHRINK_SEGMENTS = 256;
/** While the disk stays full, at most this share of the kept segments is given up for one more try. */
const DISK_FULL_SHARE = 8;
/**
 * The longest a call waits for this store's open reader. A page is read in a few short steps, so only a reader that
 * was never released, or a machine that stands still, lasts longer: the call is then refused as ARCHIVE_BUSY.
 */
const READER_WAIT_MS = 10_000;
const ARCHIVE_DB_VERSION = 1;
const STORE_CONTROL = "archive_control";
const STORE_ARTIFACTS = "archive_artifacts";
const STORE_LEAVES = "archive_leaves";
const STORE_NODES = "archive_nodes";
const ALL_STORES = [STORE_CONTROL, STORE_ARTIFACTS, STORE_LEAVES, STORE_NODES] as const;
const CONTROL_KEY = 1;
const DIGEST = /^[0-9a-f]{64}$/u;

/** A width only: a control record must still fit once its oldest kept segment has moved on. */
const WIDEST_KEPT: ArchiveKeptRange = Object.freeze({
	firstLeafIndex: Number.MAX_SAFE_INTEGER,
	firstOrdinal: Number.MAX_SAFE_INTEGER,
});
type CompactIndex = { size: number; peaks: Array<Uint8Array | null> };
interface Pending {
	declaration: ArchiveAppendDeclaration;
	intentDigest: string;
	reservedBytes: number;
	reservedArtifacts: number;
	prepared: ArchivePreparedAppend | null;
	frontier: CompactIndex | null;
}
interface CapacityPromise
	extends Omit<ArchiveCapacityPromise, "declaration" | "promiseDigest" | "reservedEncodedBytes" | "reservedArtifacts"> {
	declaration: ArchiveCapacityDeclaration;
	promiseDigest: string;
	reservedEncodedBytes: number;
	reservedArtifacts: number;
	currentReservedBytes: number;
	currentReservedArtifacts: number;
}
interface Control {
	objectId: string;
	pinnedGenesisAnchorDigest: string;
	capacity: ArchiveStorageCapacity;
	position: ArchiveIndexPosition;
	frontier: CompactIndex;
	kept: ArchiveKeptRange;
	storedArtifactBytes: number;
	storedArtifacts: number;
	storedArtifactMetadataBytes: number;
	storedIndexMetadataBytes: number;
	lastCompleted: Readonly<{
		intentDigest: string;
		declaration: ArchiveAppendDeclaration;
		expected: ArchiveIndexPosition;
		target: ArchiveIndexPosition;
	}> | null;
	pending: Pending | null;
	capacityPromise: CapacityPromise | null;
}

interface ArtifactRow {
	readonly digest: string;
	readonly byteLength: number;
	readonly refBytes: Uint8Array;
	readonly bytes: Uint8Array;
}

interface LeafRow {
	readonly leafIndex: number;
	readonly digest: string;
	readonly startOrdinal: number;
	readonly endOrdinal: number;
	readonly charge: number;
}

interface NodeRow {
	readonly start: number;
	readonly size: number;
	readonly hash: Uint8Array;
	readonly charge: number;
}

const failure = (code: string): Error => Object.assign(new Error(code), { code });

function integer(value: unknown, minimum = 0): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
		throw failure("ARCHIVE_INVALID_ARGUMENT");
	}
	return value;
}

function digest(value: unknown): string {
	if (typeof value !== "string" || !DIGEST.test(value)) throw failure("ARCHIVE_INVALID_ARGUMENT");
	return value;
}

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
		Reflect.ownKeys(value).length !== keys.length
	) {
		throw failure("ARCHIVE_INVALID_ARGUMENT");
	}
	const output: Record<string, unknown> = {};
	for (const key of keys) {
		const property = Object.getOwnPropertyDescriptor(value, key);
		if (property?.enumerable !== true || !("value" in property)) throw failure("ARCHIVE_INVALID_ARGUMENT");
		output[key] = property.value;
	}
	return output;
}

const hex = (value: Uint8Array): string => Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
const hashBytes = (value: string): Uint8Array => {
	const parts = digest(value).match(/../gu);
	if (parts === null) throw failure("ARCHIVE_INVALID_ARGUMENT");
	return Uint8Array.from(parts, (part) => Number.parseInt(part, 16));
};
const sum = (left: number, right: number): number => integer(left + right);
const same = (left: unknown, right: unknown): boolean => canonicalValuesEqual(left, right);

function position(value: unknown): ArchiveIndexPosition {
	const p = fields(value, ["revision", "root", "size", "lastOrdinal"]);
	const lastOrdinal = integer(p.lastOrdinal, -1);
	const size = integer(p.size);
	if ((size === 0) !== (lastOrdinal === -1)) throw failure("ARCHIVE_INVALID_ARGUMENT");
	return Object.freeze({ revision: integer(p.revision), root: digest(p.root), size, lastOrdinal });
}

function capacity(value: unknown): ArchiveStorageCapacity {
	const keys = [
		"maxArtifactBytes",
		"maxTotalEncodedBytes",
		"maxArtifacts",
		"maxAppendArtifacts",
		"maxAppendEncodedBytes",
		"maxControlBytes",
		"maxReadPageEntries",
		"maxReadPageBytes",
		"maxReadHandles",
		"maxQueuedCalls",
	];
	const input = fields(value, keys);
	for (const key of keys) input[key] = integer(input[key], 1);
	return Object.freeze(input) as unknown as ArchiveStorageCapacity;
}

function ref(value: unknown, c: ArchiveStorageCapacity): ArchiveArtifactRef {
	const kind =
		value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, "kind")?.value : undefined;
	const r = fields(
		value,
		kind === "chunk" ? ["kind", "digest", "byteLength", "startOrdinal", "chunkIndex"] : ["kind", "digest", "byteLength"]
	);
	const byteLength = integer(r.byteLength, 1);
	if (byteLength > c.maxArtifactBytes) throw failure("ARCHIVE_CAPACITY");
	if (kind === "segment" || kind === "index-entry") return { kind, digest: digest(r.digest), byteLength };
	if (kind === "chunk") {
		return {
			kind,
			digest: digest(r.digest),
			byteLength,
			startOrdinal: integer(r.startOrdinal),
			chunkIndex: integer(r.chunkIndex),
		};
	}
	throw failure("ARCHIVE_INVALID_ARGUMENT");
}

function bytes(value: Uint8Array, limit: number): Uint8Array {
	if (!(value instanceof Uint8Array) || value.byteLength < 1 || value.byteLength > limit) {
		throw failure("ARCHIVE_CAPACITY");
	}
	return snapshotQuarantineContract.captureExactBytes(value, "archive artifact bytes", limit);
}

function blobDigest(value: Uint8Array): string {
	const result = digestBlob(value);
	if (!result.ok) throw failure("ARCHIVE_INVALID_ARGUMENT");
	return result.value;
}

function decode(value: Uint8Array, limit: number): unknown {
	const limits = { maxBytes: limit, maxDepth: 16, maxItems: 1_000_000 };
	const decoded = decodeCanonical(value, limits);
	if (compareBytes(encodeCanonical(decoded, limits), value) !== 0) throw failure("ARCHIVE_CORRUPT");
	return decoded;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.addEventListener("success", () => resolve(request.result), { once: true });
		request.addEventListener("error", () => reject(request.error ?? failure("ARCHIVE_CORRUPT")), { once: true });
	});
}

function idbTerminal(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.addEventListener("complete", () => resolve(), { once: true });
		tx.addEventListener("abort", () => reject(tx.error ?? failure("ARCHIVE_CORRUPT")), { once: true });
	});
}

function exactKeyPath(actual: string | string[] | null, expected: string | readonly string[] | null): boolean {
	if (expected === null) return actual === null;
	if (typeof expected === "string") return actual === expected;
	return Array.isArray(actual) && actual.length === expected.length && expected.every((part, i) => actual[i] === part);
}

/**
 * Creates or reopens one isolated browser IndexedDB object-scoped archive store.
 * Mechanical custody only; local completion never authorizes a Cut or pruning.
 * @param options - Dedicated database name, create/reopen mode, object scope, and capacity policy.
 * @returns Initialized `ArchiveStorage` handle backed by strict-durability IndexedDB.
 */
export async function createBrowserArchiveStorage(options: BrowserArchiveStorageOptions): Promise<ArchiveStorage> {
	const { whenFull = "refuse", ...required } = options;
	const o = fields(required, ["databaseName", "initialization", "objectId", "pinnedGenesisAnchorDigest", "capacity"]);
	if (
		typeof o.databaseName !== "string" ||
		o.databaseName.length === 0 ||
		o.databaseName.length > 512 ||
		o.databaseName.includes("\0") ||
		typeof o.objectId !== "string" ||
		o.objectId.length === 0 ||
		o.objectId.length > 1024 ||
		(o.initialization !== "create" && o.initialization !== "reopen") ||
		(whenFull !== "refuse" && whenFull !== "delete-oldest")
	) {
		throw failure("ARCHIVE_INVALID_ARGUMENT");
	}
	const databaseName = o.databaseName;
	const initialization = o.initialization;
	const objectId = o.objectId;
	const genesis = digest(o.pinnedGenesisAnchorDigest);
	const c = capacity(o.capacity);
	if (c.maxControlBytes > c.maxTotalEncodedBytes) throw failure("ARCHIVE_CAPACITY");
	// Below this an archive that may never delete its newest append could still have to refuse.
	if (
		whenFull === "delete-oldest" &&
		(c.maxTotalEncodedBytes < minimumRollingArchiveBytes(c) || c.maxArtifacts < 3 * c.maxAppendArtifacts)
	) {
		throw failure("ARCHIVE_CAPACITY");
	}

	let createdDuringUpgrade = false;
	const openRequest = indexedDB.open(databaseName, ARCHIVE_DB_VERSION);
	openRequest.addEventListener("upgradeneeded", (event) => {
		if (event.oldVersion === 0) {
			if (initialization === "reopen") {
				openRequest.transaction?.abort();
				return;
			}
			createdDuringUpgrade = true;
			openRequest.result.createObjectStore(STORE_CONTROL);
			openRequest.result.createObjectStore(STORE_ARTIFACTS, { keyPath: "digest" });
			openRequest.result.createObjectStore(STORE_LEAVES, { keyPath: "leafIndex" });
			openRequest.result.createObjectStore(STORE_NODES, { keyPath: ["start", "size"] });
		} else {
			openRequest.transaction?.abort();
		}
	});

	let database: IDBDatabase;
	try {
		database = await idbRequest(openRequest);
	} catch (cause) {
		const name = cause instanceof Error ? cause.name : "";
		if (initialization === "reopen" && name === "AbortError") {
			throw failure("ARCHIVE_REOPEN_MISSING_STORE");
		}
		throw failure("ARCHIVE_UNSUPPORTED_SCHEMA");
	}

	const failOpen = (code: string): never => {
		database.close();
		throw failure(code);
	};

	if (initialization === "create" && !createdDuringUpgrade) {
		failOpen("ARCHIVE_CREATE_REQUIRES_EMPTY_STORE");
	}
	if (
		database.version !== ARCHIVE_DB_VERSION ||
		database.objectStoreNames.length !== ALL_STORES.length ||
		ALL_STORES.some((name) => !database.objectStoreNames.contains(name))
	) {
		failOpen("ARCHIVE_UNSUPPORTED_SCHEMA");
	}

	const schemaCheckTx = database.transaction([...ALL_STORES], "readonly");
	const expectedKeyPaths: Readonly<Record<(typeof ALL_STORES)[number], string | readonly string[] | null>> = {
		[STORE_CONTROL]: null,
		[STORE_ARTIFACTS]: "digest",
		[STORE_LEAVES]: "leafIndex",
		[STORE_NODES]: ["start", "size"],
	};
	const schemaValid = ALL_STORES.every((name) => {
		const store = schemaCheckTx.objectStore(name);
		return !store.autoIncrement && store.indexNames.length === 0 && exactKeyPath(store.keyPath, expectedKeyPaths[name]);
	});
	if (!schemaValid) {
		try {
			schemaCheckTx.abort();
		} catch {
			/* ignore */
		}
		failOpen("ARCHIVE_UNSUPPORTED_SCHEMA");
	}
	await idbTerminal(schemaCheckTx);

	// What may still be given up for a full disk before it is reported: one share of the kept segments, and a new
	// one only once another epoch was archived. A disk that others filled must not cost the whole history, and
	// Chromium counts small deleted records until it compacts its files, so deleting may not help at once.
	let diskFull: { archived: number; share: number } | undefined;
	const reservations = new NativeReadReservationOwner(database);
	let closed = false;
	let closing: Promise<void> | undefined;
	const jobs = new Set<Promise<unknown>>();
	const reads = new Set<ArchiveStorageRead>();
	let tail: Promise<void> = Promise.resolve();
	// A write, or the next reader, waits in its turn for the open reader (readerEnd). That one's operations then start at
	// once, in their own order: it could never release behind the waiting call, and nothing is written while it is open.
	let endReaderWait: (() => void) | undefined;
	let readerTail: Promise<void> = Promise.resolve();
	const overtaking = new Set<() => void>();
	const readerTurn = (): Promise<void> => {
		const mayStart = new Promise<void>((resolve) => {
			const start = (): void => {
				overtaking.delete(start);
				resolve();
			};
			overtaking.add(start);
			if (endReaderWait !== undefined) start();
			else void tail.then(start);
		});
		return Promise.all([mayStart, readerTail]).then(() => undefined);
	};

	const open = (): void => {
		if (closed) throw failure("ARCHIVE_CLOSED");
	};

	const closeDatabase = (): Promise<void> => {
		closed = true;
		endReaderWait?.();
		return (closing ??= (async (): Promise<void> => {
			await Promise.allSettled([...jobs]);
			await Promise.all([...reads].map((read) => read.release()));
			try {
				await reservations.close();
			} finally {
				database.close();
			}
		})());
	};

	database.addEventListener("versionchange", () => {
		void closeDatabase().catch(() => undefined);
	});

	/**
	 * Waits until no reader is open; nobody can become one meanwhile, because that takes a turn behind this one. The
	 * native reservation admits one reader at a time, so the next one waits as a write does.
	 */
	const readerEnd = async (): Promise<void> => {
		if (reads.size === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve) => {
				endReaderWait = resolve; // by the last release, and by close
				timer = setTimeout(resolve, READER_WAIT_MS);
				for (const start of [...overtaking]) start();
			});
		} finally {
			endReaderWait = undefined;
			clearTimeout(timer);
		}
		open();
		if (reads.size > 0) throw failure("ARCHIVE_BUSY");
	};

	const transactOnce = async <T>(write: boolean, operation: (tx: IDBTransaction) => Promise<T>): Promise<T> => {
		open();
		if (write) {
			await readerEnd();
			const tx = database.transaction([...ALL_STORES], "readwrite", { durability: "strict" });
			if (tx.durability !== "strict") {
				try {
					tx.abort();
				} catch {
					/* ignore */
				}
				throw failure("ARCHIVE_UNSUPPORTED_DURABILITY");
			}
			const done = idbTerminal(tx);
			void done.catch(() => undefined);
			try {
				const result = await operation(tx);
				await done;
				return result;
			} catch (cause) {
				try {
					tx.abort();
				} catch {
					/* already settled */
				}
				// The operation may have seen only that its transaction ended; the transaction knows why.
				const ended = await done.then(
					() => undefined,
					(reason: unknown) => reason
				);
				throw isStorageFullError(ended) ? ended : cause;
			}
		}
		return runNativeReservedRead(database, async () => {
			const tx = nativeReadonlyTransaction(database, [...ALL_STORES]);
			const held = isNativeReadReservationTransaction(tx);
			const done = held ? undefined : idbTerminal(tx);
			void done?.catch(() => undefined);
			try {
				const result = await operation(tx);
				if (held) await joinNativeReservedRead(tx);
				else await done;
				return result;
			} catch (cause) {
				if (!held) {
					try {
						tx.abort();
					} catch {
						/* already settled */
					}
					await done?.catch(() => undefined);
				}
				throw cause;
			}
		});
	};

	/** Runs one transaction; while the disk is full, a write deletes some of the oldest segments and runs again. */
	const transact = async <T>(write: boolean, operation: (tx: IDBTransaction) => Promise<T>): Promise<T> => {
		for (let segments = TRIM_SEGMENTS; ; segments *= 2) {
			try {
				return await transactOnce(write, operation);
			} catch (cause) {
				if (!write || !isStorageFullError(cause)) throw cause;
				const refusal = Object.assign(failure("ARCHIVE_DISK_FULL"), { cause });
				if (whenFull !== "delete-oldest" || !(await giveUpOldest(segments).catch(() => false))) throw refusal;
			}
		}
	};

	const fits = (control: Control, limits: ArchiveStorageCapacity): boolean => {
		const free = freeArchiveCapacity(control, limits);
		return free.bytes >= 0 && free.artifacts >= 0;
	};

	const encodeControl = (control: Control): Uint8Array =>
		encodeCanonical(control, { maxBytes: c.maxControlBytes, maxDepth: 16, maxItems: 1_000_000 });

	const metadataCharge = (value: unknown): number => canonicalWidth(value);

	const intentId = (declaration: ArchiveAppendDeclaration): string =>
		hex(
			hashDomain(
				"ts-drp-storage/archive-append/v1",
				encodeCanonical(declaration, { maxBytes: c.maxControlBytes, maxDepth: 16, maxItems: 1_000_000 })
			)
		);

	function captureDeclaration(input: ArchiveAppendDeclaration): ArchiveAppendDeclaration {
		const d = fields(input, [
			"objectId",
			"pinnedGenesisAnchorDigest",
			"sourceEpoch",
			"sourceAnchorDigest",
			"sourceCloseSetRoot",
			"expected",
			"targetRoot",
			"artifacts",
			"indexEntries",
		]);
		if (
			d.objectId !== objectId ||
			d.pinnedGenesisAnchorDigest !== genesis ||
			!Array.isArray(d.artifacts) ||
			!Array.isArray(d.indexEntries) ||
			d.artifacts.length < 1 ||
			d.indexEntries.length < 1 ||
			d.indexEntries.length > d.artifacts.length
		) {
			throw failure("ARCHIVE_INVALID_ARGUMENT");
		}
		if (d.artifacts.length > c.maxAppendArtifacts) {
			throw Object.assign(failure("ARCHIVE_CAPACITY"), {
				capacityKind: "append-artifacts",
				requiredArtifacts: d.artifacts.length,
				maxAppendArtifacts: c.maxAppendArtifacts,
			});
		}
		const artifacts = d.artifacts.map((item) => ref(item, c));
		const indexEntries = d.indexEntries.map((item) => ref(item, c));
		if (
			new Set(artifacts.map((item) => item.digest)).size !== artifacts.length ||
			new Set(indexEntries.map((item) => item.digest)).size !== indexEntries.length ||
			indexEntries.some((item) => item.kind !== "index-entry" || !artifacts.some((artifact) => same(item, artifact)))
		) {
			throw failure("ARCHIVE_INVALID_ARGUMENT");
		}
		if (artifacts.reduce((total, artifact) => sum(total, artifact.byteLength), 0) > c.maxAppendEncodedBytes) {
			throw failure("ARCHIVE_CAPACITY");
		}
		return {
			objectId,
			pinnedGenesisAnchorDigest: genesis,
			sourceEpoch: integer(d.sourceEpoch),
			sourceAnchorDigest: digest(d.sourceAnchorDigest),
			sourceCloseSetRoot: digest(d.sourceCloseSetRoot),
			expected: position(d.expected),
			targetRoot: digest(d.targetRoot),
			artifacts,
			indexEntries,
		};
	}

	function captureCapacityBound(value: unknown): ArchiveAppendCapacityBound {
		const bound = fields(value, ["artifactBytes", "artifactCount", "indexEntries", "maxArtifactBytes"]);
		for (const key of Object.keys(bound)) integer(bound[key]);
		const result = bound as unknown as ArchiveAppendCapacityBound;
		if (
			(result.artifactCount === 0) !== (result.artifactBytes === 0) ||
			result.indexEntries > result.artifactCount ||
			(result.artifactCount === 0 && (result.maxArtifactBytes !== 0 || result.indexEntries !== 0)) ||
			(result.artifactCount > 0 &&
				(result.maxArtifactBytes < 1 ||
					result.indexEntries < 1 ||
					result.artifactBytes < result.artifactCount ||
					result.maxArtifactBytes > result.artifactBytes))
		) {
			throw failure("ARCHIVE_INVALID_ARGUMENT");
		}
		if (
			result.artifactCount > c.maxAppendArtifacts ||
			result.artifactBytes > c.maxAppendEncodedBytes ||
			result.maxArtifactBytes > c.maxArtifactBytes
		) {
			throw Object.assign(failure("ARCHIVE_CAPACITY"), {
				capacityKind: "prospective-append",
				required: result,
				capacity: c,
			});
		}
		return Object.freeze({ ...result });
	}

	function captureCapacityDeclaration(value: ArchiveCapacityDeclaration): ArchiveCapacityDeclaration {
		const request = fields(value, [
			"objectId",
			"pinnedGenesisAnchorDigest",
			"sourceEpoch",
			"sourceAnchorDigest",
			"expected",
			"current",
			"continuation",
		]);
		if (request.objectId !== objectId || request.pinnedGenesisAnchorDigest !== genesis) {
			throw failure("ARCHIVE_SCOPE_OR_POLICY_MISMATCH");
		}
		return Object.freeze({
			objectId,
			pinnedGenesisAnchorDigest: genesis,
			sourceEpoch: integer(request.sourceEpoch),
			sourceAnchorDigest: digest(request.sourceAnchorDigest),
			expected: position(request.expected),
			current: captureCapacityBound(request.current),
			continuation: captureCapacityBound(request.continuation),
		});
	}

	function capacityPromiseId(declaration: ArchiveCapacityDeclaration): string {
		return hex(hashDomain("ts-drp-storage/archive-capacity-promise/v1", encodeCanonical(declaration)));
	}

	function capacityWidth(bound: ArchiveAppendCapacityBound, initialSize: number): number {
		if (bound.artifactCount === 0) return 0;
		let reserve = sum(
			bound.artifactBytes,
			bound.artifactCount *
				metadataCharge({
					kind: "chunk",
					digest: "0".repeat(64),
					byteLength: bound.maxArtifactBytes,
					startOrdinal: Number.MAX_SAFE_INTEGER,
					chunkIndex: Number.MAX_SAFE_INTEGER,
				})
		);
		let size = initialSize;
		for (let i = 0; i < bound.indexEntries; i++) {
			reserve = sum(
				reserve,
				metadataCharge({
					leafIndex: size,
					digest: "0".repeat(64),
					startOrdinal: Number.MAX_SAFE_INTEGER,
					endOrdinal: Number.MAX_SAFE_INTEGER,
				})
			);
			let count = size;
			let width = 1;
			reserve = sum(reserve, metadataCharge({ start: size, size: width, hash: new Uint8Array(32) }));
			while (count % 2 === 1) {
				width *= 2;
				reserve = sum(reserve, metadataCharge({ start: size + 1 - width, size: width, hash: new Uint8Array(32) }));
				count = Math.floor(count / 2);
			}
			size = sum(size, 1);
		}
		if (reserve > c.maxAppendEncodedBytes) {
			throw Object.assign(failure("ARCHIVE_CAPACITY"), {
				capacityKind: "prospective-native-append",
				requiredEncodedBytes: reserve,
				maxAppendEncodedBytes: c.maxAppendEncodedBytes,
			});
		}
		return reserve;
	}

	const save = async (tx: IDBTransaction, control: Control): Promise<void> => {
		const encoded = encodeControl(control);
		if (!fits(control, control.capacity)) throw failure("ARCHIVE_CAPACITY");
		await idbRequest(tx.objectStore(STORE_CONTROL).put(encoded, CONTROL_KEY));
	};

	/**
	 * Reads and checks the control record.
	 * @param tx - The transaction.
	 * @param reopening - Accepts a budget other than this handle's, which the reopen then moves to.
	 * @returns The record.
	 */
	const load = async (tx: IDBTransaction, reopening = false): Promise<Control> => {
		const raw = await idbRequest(tx.objectStore(STORE_CONTROL).get(CONTROL_KEY));
		if (!(raw instanceof Uint8Array) || raw.byteLength < 1 || raw.byteLength > c.maxControlBytes) {
			throw failure("ARCHIVE_CORRUPT");
		}
		const exactRaw = Uint8Array.from(raw);
		const value = fields(decode(exactRaw, c.maxControlBytes), [
			"objectId",
			"pinnedGenesisAnchorDigest",
			"capacity",
			"position",
			"frontier",
			"kept",
			"storedArtifactBytes",
			"storedArtifacts",
			"storedArtifactMetadataBytes",
			"storedIndexMetadataBytes",
			"lastCompleted",
			"pending",
			"capacityPromise",
		]);
		const limits = capacity(value.capacity);
		const budget = reopening
			? { maxTotalEncodedBytes: limits.maxTotalEncodedBytes, maxArtifacts: limits.maxArtifacts }
			: undefined;
		if (
			value.objectId !== objectId ||
			value.pinnedGenesisAnchorDigest !== genesis ||
			!same(limits, { ...c, ...budget })
		) {
			throw failure("ARCHIVE_SCOPE_OR_POLICY_MISMATCH");
		}
		const p = position(value.position);
		const frontier = CompactMerkleAccumulator.fromSnapshot(value.frontier as CompactIndex).snapshot();
		if (frontier.size !== p.size || hex(CompactMerkleAccumulator.fromSnapshot(frontier).root()) !== p.root) {
			throw failure("ARCHIVE_CORRUPT");
		}
		integer(value.storedArtifactBytes);
		integer(value.storedArtifacts);
		integer(value.storedArtifactMetadataBytes);
		integer(value.storedIndexMetadataBytes);
		if (value.lastCompleted !== null) {
			const last = fields(value.lastCompleted, ["intentDigest", "declaration", "expected", "target"]);
			digest(last.intentDigest);
			const declaration = captureDeclaration(last.declaration as ArchiveAppendDeclaration);
			if (
				!same(declaration.expected, position(last.expected)) ||
				hex(hashDomain("ts-drp-storage/archive-append/v1", encodeCanonical(declaration))) !== last.intentDigest ||
				declaration.targetRoot !== p.root ||
				p.size !== declaration.expected.size + declaration.indexEntries.length ||
				p.revision !== declaration.expected.revision + 1 ||
				!same(position(last.target), p)
			) {
				throw failure("ARCHIVE_CORRUPT");
			}
		}
		if (value.pending !== null) {
			const pending = fields(value.pending, [
				"declaration",
				"intentDigest",
				"reservedBytes",
				"reservedArtifacts",
				"prepared",
				"frontier",
			]);
			const declaration = captureDeclaration(pending.declaration as ArchiveAppendDeclaration);
			if (
				!same(declaration.expected, p) ||
				hex(hashDomain("ts-drp-storage/archive-append/v1", encodeCanonical(declaration))) !==
					digest(pending.intentDigest) ||
				integer(pending.reservedBytes) > c.maxAppendEncodedBytes ||
				integer(pending.reservedArtifacts) > declaration.artifacts.length
			) {
				throw failure("ARCHIVE_CORRUPT");
			}
			if ((pending.frontier === null) !== (pending.prepared === null)) throw failure("ARCHIVE_CORRUPT");
			if (pending.prepared !== null) {
				const prepared = fields(pending.prepared, ["kind", "intentDigest", "target", "verifiedArtifactBytes"]);
				const target = position(prepared.target);
				const next = CompactMerkleAccumulator.fromSnapshot(pending.frontier as CompactIndex);
				if (
					prepared.kind !== "native-prepared-archive-append" ||
					prepared.intentDigest !== pending.intentDigest ||
					target.revision !== sum(p.revision, 1) ||
					target.size !== sum(p.size, declaration.indexEntries.length) ||
					target.root !== declaration.targetRoot ||
					next.size !== target.size ||
					hex(next.root()) !== target.root ||
					integer(prepared.verifiedArtifactBytes) !==
						declaration.artifacts.reduce((total, artifact) => sum(total, artifact.byteLength), 0)
				) {
					throw failure("ARCHIVE_CORRUPT");
				}
			}
		}
		if (value.capacityPromise !== null) {
			const promise = fields(value.capacityPromise, [
				"declaration",
				"promiseDigest",
				"reservedEncodedBytes",
				"reservedArtifacts",
				"maxControlByteLength",
				"currentReservedBytes",
				"currentReservedArtifacts",
			]);
			const declaration = captureCapacityDeclaration(promise.declaration as ArchiveCapacityDeclaration);
			if (
				capacityPromiseId(declaration) !== digest(promise.promiseDigest) ||
				!same(declaration.expected, p) ||
				integer(promise.currentReservedBytes) > integer(promise.reservedEncodedBytes) ||
				integer(promise.currentReservedArtifacts) > integer(promise.reservedArtifacts) ||
				promise.maxControlByteLength !== c.maxControlBytes
			) {
				throw failure("ARCHIVE_CORRUPT");
			}
		}
		const kept = fields(value.kept, ["firstLeafIndex", "firstOrdinal"]);
		if (
			integer(kept.firstOrdinal) < integer(kept.firstLeafIndex) ||
			(kept.firstLeafIndex === 0) !== (kept.firstOrdinal === 0) ||
			(kept.firstLeafIndex as number) > ((value.lastCompleted as Control["lastCompleted"])?.expected.size ?? 0)
		) {
			throw failure("ARCHIVE_CORRUPT");
		}
		const control = { ...value, position: p, frontier, kept: Object.freeze(kept) } as unknown as Control;
		if (!fits(control, limits)) throw failure("ARCHIVE_CORRUPT");
		return control;
	};

	// Initialize or validate durable control state before returning the handle.
	try {
		if (initialization === "create") {
			await transact(true, async (tx) => {
				const existing = await idbRequest(tx.objectStore(STORE_CONTROL).get(CONTROL_KEY));
				if (existing !== undefined) throw failure("ARCHIVE_CREATE_REQUIRES_EMPTY_STORE");
				const accumulator = new CompactMerkleAccumulator();
				await save(tx, {
					objectId,
					pinnedGenesisAnchorDigest: genesis,
					capacity: c,
					position: { revision: 0, root: hex(accumulator.root()), size: 0, lastOrdinal: -1 },
					frontier: accumulator.snapshot(),
					kept: COMPLETE_ARCHIVE,
					storedArtifactBytes: 0,
					storedArtifacts: 0,
					storedArtifactMetadataBytes: 0,
					storedIndexMetadataBytes: 0,
					lastCompleted: null,
					pending: null,
					capacityPromise: null,
				});
			});
		}
		await transact(false, (tx) => load(tx, true));
	} catch (cause) {
		await closeDatabase().catch(() => undefined);
		throw cause;
	}

	const admit = <T>(
		operation: () => T | Promise<T>,
		capture?: () => void,
		delivery?: () => void,
		reader = false
	): Promise<T> => {
		if (closed) return Promise.reject(failure("ARCHIVE_CLOSED"));
		if (jobs.size >= c.maxQueuedCalls) return Promise.reject(failure("ARCHIVE_CAPACITY"));
		let captureFailure: unknown;
		const task = (reader ? readerTurn() : Promise.all([tail, readerTail]))
			.then(() => {
				open();
				if (captureFailure !== undefined) throw captureFailure;
				return operation();
			})
			.then((result) => {
				open();
				delivery?.();
				return result;
			});
		jobs.add(task);
		const settled = task.then(
			() => undefined,
			() => undefined
		);
		// Two tails: a reader's operation that overtook a waiting write does not let later calls overtake it too.
		if (reader) readerTail = settled;
		else tail = settled;
		try {
			capture?.();
		} catch (cause) {
			captureFailure = cause;
		}
		void task.then(
			() => jobs.delete(task),
			() => jobs.delete(task)
		);
		return task;
	};

	const artifactDigest = (reference: ArchiveArtifactRef, exact: Uint8Array): string => {
		if (reference.kind === "segment") return hex(hashDomain("ts-drp/archive-segment/v3", exact));
		if (reference.kind === "chunk") {
			return hex(
				hashDomain(
					"ts-drp/archive-chunk/v3",
					encodeCanonical(objectId),
					encodeCanonical(reference.startOrdinal),
					encodeCanonical(reference.chunkIndex),
					exact
				)
			);
		}
		return blobDigest(exact);
	};

	const lookupArtifactRow = async (tx: IDBTransaction, id: string): Promise<ArtifactRow> => {
		const row = (await idbRequest(tx.objectStore(STORE_ARTIFACTS).get(digest(id)))) as Partial<ArtifactRow> | undefined;
		if (row === undefined) throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
		if (
			row.digest !== id ||
			typeof row.byteLength !== "number" ||
			!Number.isSafeInteger(row.byteLength) ||
			row.byteLength < 1 ||
			!(row.refBytes instanceof Uint8Array) ||
			row.refBytes.byteLength < 1 ||
			row.refBytes.byteLength > c.maxControlBytes ||
			!(row.bytes instanceof Uint8Array)
		) {
			throw failure("ARCHIVE_CORRUPT");
		}
		return row as ArtifactRow;
	};

	const lookupArtifact = async (tx: IDBTransaction, id: string): Promise<ArchiveArtifactRef> => {
		const row = await lookupArtifactRow(tx, id);
		const reference = ref(decode(Uint8Array.from(row.refBytes), c.maxControlBytes), c);
		if (reference.digest !== id) throw failure("ARCHIVE_CORRUPT");
		return reference;
	};

	const readArtifact = async (tx: IDBTransaction, reference: ArchiveArtifactRef): Promise<Uint8Array> => {
		const row = await lookupArtifactRow(tx, reference.digest);
		if (row.byteLength !== reference.byteLength || row.bytes.byteLength !== reference.byteLength) {
			throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
		}
		const exact = bytes(row.bytes, c.maxArtifactBytes);
		const storedRef = ref(decode(Uint8Array.from(row.refBytes), c.maxControlBytes), c);
		if (!same(storedRef, reference) || artifactDigest(reference, exact) !== reference.digest) {
			throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
		}
		return exact;
	};

	const entryFields = (exact: Uint8Array): Record<string, unknown> => {
		const entry = fields(decode(exact, c.maxArtifactBytes), [
			"objectId",
			"startOrdinal",
			"endOrdinal",
			"recordCount",
			"segmentDigest",
			"payloadDigest",
		]);
		if (
			entry.objectId !== objectId ||
			integer(entry.endOrdinal) !== sum(integer(entry.startOrdinal), integer(entry.recordCount, 1) - 1)
		) {
			throw failure("ARCHIVE_INDEX_RANGE_INVALID");
		}
		digest(entry.segmentDigest);
		digest(entry.payloadDigest);
		return entry;
	};

	const node = async (tx: IDBTransaction, start: number, size: number): Promise<Uint8Array> => {
		const row = (await idbRequest(tx.objectStore(STORE_NODES).get([start, size]))) as Partial<NodeRow> | undefined;
		if (row !== undefined) {
			if (row.hash instanceof Uint8Array && row.hash.byteLength === 32) return Uint8Array.from(row.hash);
			throw failure("ARCHIVE_CORRUPT");
		}
		if (size < 2 || 2 ** Math.floor(Math.log2(size)) === size) throw failure("ARCHIVE_INDEX_NODE_MISSING");
		const split = 2 ** Math.floor(Math.log2(size - 1));
		const left = await node(tx, start, split);
		const right = await node(tx, start + split, size - split);
		return merkleNodeHash(left, right);
	};

	const path = async (tx: IDBTransaction, leaf: number, start: number, size: number): Promise<Uint8Array[]> => {
		if (size === 1) return [];
		const split = 2 ** Math.floor(Math.log2(size - 1));
		if (leaf < split) {
			const sub = await path(tx, leaf, start, split);
			const sibling = await node(tx, start + split, size - split);
			return [...sub, sibling];
		}
		const sub = await path(tx, leaf - split, start + split, size - split);
		const sibling = await node(tx, start, split);
		return [...sub, sibling];
	};

	const proof = async (
		tx: IDBTransaction,
		leafIndex: number,
		size: number
	): Promise<Readonly<{ leafIndex: number; treeSize: number; auditPath: Uint8Array[] }>> => ({
		leafIndex,
		treeSize: size,
		auditPath: await path(tx, leafIndex, 0, size),
	});

	const verifyLast = async (tx: IDBTransaction, control: Control): Promise<void> => {
		if (control.position.size === 0) return;
		const leaf = (await idbRequest(tx.objectStore(STORE_LEAVES).get(control.position.size - 1))) as
			| Partial<LeafRow>
			| undefined;
		if (typeof leaf?.digest !== "string") throw failure("ARCHIVE_INDEX_FRONTIER_MISSING");
		const exact = await readArtifact(tx, await lookupArtifact(tx, leaf.digest));
		const audit = await proof(tx, control.position.size - 1, control.position.size);
		if (
			entryFields(exact).endOrdinal !== control.position.lastOrdinal ||
			!verifyInclusion(exact, audit, hashBytes(control.position.root))
		) {
			throw failure("ARCHIVE_INDEX_FRONTIER_ALTERED");
		}
	};

	const pendingFor = (control: Control, id: string): Pending => {
		const pending = control.pending;
		if (
			pending === null ||
			pending.intentDigest !== digest(id) ||
			intentId(captureDeclaration(pending.declaration)) !== id
		) {
			throw failure("ARCHIVE_INTENT_CONFLICT");
		}
		return pending;
	};

	const publicPromise = (promise: NonNullable<Control["capacityPromise"]>): ArchiveCapacityPromise =>
		Object.freeze({
			declaration: captureCapacityDeclaration(promise.declaration),
			promiseDigest: promise.promiseDigest,
			reservedEncodedBytes: promise.reservedEncodedBytes,
			reservedArtifacts: promise.reservedArtifacts,
			maxControlByteLength: c.maxControlBytes,
		});

	/**
	 * Deletes the oldest segments, in the caller's transaction, until it has enough or reaches the last completed
	 * append: a close that is being recovered reads that one again.
	 * @param tx - The write transaction.
	 * @param control - The control record; its totals and `kept` follow each deletion.
	 * @param segments - The most to delete.
	 * @param enough - Whether to stop.
	 * @returns How many segments were deleted.
	 */
	async function deleteOldest(
		tx: IDBTransaction,
		control: Control,
		segments: number,
		enough: () => boolean
	): Promise<number> {
		const newest = control.lastCompleted?.expected.size ?? 0;
		const artifacts = tx.objectStore(STORE_ARTIFACTS);
		const leaves = tx.objectStore(STORE_LEAVES);
		const nodes = tx.objectStore(STORE_NODES);
		const drop = async (id: string): Promise<void> => {
			const reference = await lookupArtifact(tx, id);
			await idbRequest(artifacts.delete(id));
			control.storedArtifacts--;
			control.storedArtifactBytes -= reference.byteLength;
			control.storedArtifactMetadataBytes -= metadataCharge(reference);
		};
		let deleted = 0;
		for (; deleted < segments && control.kept.firstLeafIndex < newest && !enough(); deleted++) {
			const index = control.kept.firstLeafIndex;
			const leaf = (await idbRequest(leaves.get(index))) as Partial<LeafRow> | undefined;
			if (typeof leaf?.digest !== "string" || leaf.startOrdinal !== control.kept.firstOrdinal) {
				throw failure("ARCHIVE_CORRUPT");
			}
			const entry = entryFields(await readArtifact(tx, await lookupArtifact(tx, leaf.digest)));
			const segment = digest(entry.segmentDigest);
			const descriptor = decode(await readArtifact(tx, await lookupArtifact(tx, segment)), c.maxArtifactBytes);
			const chunks = (descriptor as { chunks?: unknown }).chunks;
			if (!Array.isArray(chunks)) throw failure("ARCHIVE_CORRUPT");
			for (const chunk of chunks) await drop(digest((chunk as { digest?: unknown }).digest));
			await drop(segment);
			await drop(leaf.digest);
			await idbRequest(leaves.delete(index));
			control.storedIndexMetadataBytes -= integer(leaf.charge);
			for (const { start, size } of deletedArchiveIndexNodes(index + 1)) {
				const row = (await idbRequest(nodes.get([start, size]))) as Partial<NodeRow> | undefined;
				await idbRequest(nodes.delete([start, size]));
				control.storedIndexMetadataBytes -= integer(row?.charge);
			}
			control.kept = Object.freeze({ firstLeafIndex: index + 1, firstOrdinal: sum(integer(leaf.endOrdinal), 1) });
		}
		return deleted;
	}

	const wantsTrim = (control: Control): boolean =>
		whenFull === "delete-oldest" &&
		freeArchiveCapacity(control, c).bytes < rollingArchiveHeadroom(c) &&
		control.kept.firstLeafIndex < (control.lastCompleted?.expected.size ?? 0);

	/** A small share of a small archive, so that a tight budget still keeps as much as it can. */
	const trimBatch = (control: Control): number =>
		Math.min(TRIM_SEGMENTS, Math.ceil((control.position.size - control.kept.firstLeafIndex) / 64));
	/** A reservation or an append that the background deletion did not make room for makes it itself. */
	const makeRoom = async (tx: IDBTransaction, control: Control): Promise<void> => {
		if (whenFull === "delete-oldest") {
			await deleteOldest(tx, control, Number.MAX_SAFE_INTEGER, () => fits(control, control.capacity));
		}
	};

	/**
	 * Gives up some of the oldest segments for a full disk, within the share allowed for it.
	 * @param segments - The most to delete now.
	 * @returns Whether any was deleted.
	 */
	async function giveUpOldest(segments: number): Promise<boolean> {
		const deleted = await transactOnce(true, async (tx) => {
			const control = await load(tx);
			const { size } = control.position;
			if (diskFull?.archived !== size) {
				diskFull = { archived: size, share: Math.ceil((size - control.kept.firstLeafIndex) / DISK_FULL_SHARE) };
			}
			const count = await deleteOldest(tx, control, Math.min(segments, diskFull.share), () => false);
			if (count > 0) await save(tx, control);
			return count;
		});
		if (diskFull !== undefined) diskFull.share -= deleted;
		return deleted > 0;
	}

	// Moves a reopened archive to this handle's budget. A crash in between leaves a valid archive of the old one.
	try {
		let done = same((await transact(false, (tx) => load(tx, true))).capacity, c);
		while (!done) {
			done = await transact(true, async (tx) => {
				const control = await load(tx, true);
				const deleted =
					whenFull === "delete-oldest" ? await deleteOldest(tx, control, SHRINK_SEGMENTS, () => fits(control, c)) : 0;
				const fitting = fits(control, c);
				if (!fitting && deleted === 0) {
					throw Object.assign(failure("ARCHIVE_CAPACITY"), { capacityKind: "reopened-below-stored-size" });
				}
				if (fitting) control.capacity = c;
				await save(tx, control);
				return fitting;
			});
		}
	} catch (cause) {
		await closeDatabase().catch(() => undefined);
		throw cause;
	}

	const status = (control: Control): ArchiveStorageStatus => ({
		maxControlByteLength: c.maxControlBytes,
		position: control.position,
		kept: control.kept,
		storedArtifactBytes: control.storedArtifactBytes,
		storedArtifacts: control.storedArtifacts,
		storedArtifactMetadataBytes: control.storedArtifactMetadataBytes,
		storedIndexMetadataBytes: control.storedIndexMetadataBytes,
		reservedAppendBytes: control.pending?.reservedBytes ?? 0,
		capacityPromise: control.capacityPromise === null ? null : publicPromise(control.capacityPromise),
		pending:
			control.pending === null
				? null
				: { intentDigest: control.pending.intentDigest, prepared: control.pending.prepared !== null },
	});

	return {
		inspect: (): Promise<ArchiveStorageStatus> => admit(() => transact(false, async (tx) => status(await load(tx)))),

		reserveCapacity: (declaration): Promise<ArchiveCapacityPromise> => {
			let captured!: ArchiveCapacityDeclaration;
			return admit(
				() =>
					transact(true, async (tx) => {
						const control = await load(tx);
						if (!same(control.position, captured.expected)) throw failure("ARCHIVE_STALE_POSITION");
						const pending = control.pending;
						if (
							pending !== null &&
							(control.capacityPromise === null ||
								pending.declaration.sourceEpoch !== captured.sourceEpoch ||
								pending.declaration.sourceAnchorDigest !== captured.sourceAnchorDigest ||
								!same(pending.declaration.expected, captured.expected))
						) {
							throw failure("ARCHIVE_INTENT_CONFLICT");
						}
						await verifyLast(tx, control);
						const old = control.capacityPromise;
						const sameBasis =
							old !== null &&
							old.declaration.sourceEpoch === captured.sourceEpoch &&
							old.declaration.sourceAnchorDigest === captured.sourceAnchorDigest;
						if (old !== null && !sameBasis) {
							const completed = control.lastCompleted;
							if (
								completed === null ||
								completed.declaration.sourceEpoch !== old.declaration.sourceEpoch ||
								completed.declaration.sourceAnchorDigest !== old.declaration.sourceAnchorDigest ||
								captured.sourceEpoch !== old.declaration.sourceEpoch + 1 ||
								!same(completed.target, control.position)
							) {
								throw failure("ARCHIVE_CAPACITY_BASIS_CONFLICT");
							}
						}
						const union = (
							left: ArchiveAppendCapacityBound,
							right: ArchiveAppendCapacityBound
						): ArchiveAppendCapacityBound => ({
							artifactBytes: Math.max(left.artifactBytes, right.artifactBytes),
							artifactCount: Math.max(left.artifactCount, right.artifactCount),
							indexEntries: Math.max(left.indexEntries, right.indexEntries),
							maxArtifactBytes: Math.max(left.maxArtifactBytes, right.maxArtifactBytes),
						});
						if (old !== null) {
							captured = Object.freeze({
								...captured,
								current: union(captured.current, sameBasis ? old.declaration.current : old.declaration.continuation),
								continuation: sameBasis
									? union(captured.continuation, old.declaration.continuation)
									: captured.continuation,
							});
						}
						const currentBytes = pending === null ? capacityWidth(captured.current, control.position.size) : 0;
						const continuationBytes = capacityWidth(
							captured.continuation,
							sum(control.position.size, pending?.declaration.indexEntries.length ?? captured.current.indexEntries)
						);
						const reservedEncodedBytes = Math.max(sum(currentBytes, continuationBytes), old?.reservedEncodedBytes ?? 0);
						const currentArtifacts = pending === null ? captured.current.artifactCount : 0;
						const reservedArtifacts = Math.max(
							sum(currentArtifacts, captured.continuation.artifactCount),
							old?.reservedArtifacts ?? 0
						);
						control.capacityPromise = {
							declaration: captured,
							promiseDigest: capacityPromiseId(captured),
							reservedEncodedBytes,
							reservedArtifacts,
							maxControlByteLength: c.maxControlBytes,
							currentReservedBytes: Math.max(currentBytes, old?.currentReservedBytes ?? 0),
							currentReservedArtifacts: Math.max(currentArtifacts, old?.currentReservedArtifacts ?? 0),
						};
						const sizeDeclaration = (
							bound: ArchiveAppendCapacityBound,
							expected: ArchiveIndexPosition,
							epoch: number
						): ArchiveAppendDeclaration => ({
							objectId,
							pinnedGenesisAnchorDigest: genesis,
							sourceEpoch: epoch,
							sourceAnchorDigest: captured.sourceAnchorDigest,
							sourceCloseSetRoot: "0".repeat(64),
							expected,
							targetRoot: "0".repeat(64),
							artifacts: Array.from({ length: bound.artifactCount }, () => ({
								kind: "chunk" as const,
								digest: "0".repeat(64),
								byteLength: bound.maxArtifactBytes,
								startOrdinal: Number.MAX_SAFE_INTEGER,
								chunkIndex: Number.MAX_SAFE_INTEGER,
							})),
							indexEntries: Array.from({ length: bound.indexEntries }, () => ({
								kind: "index-entry" as const,
								digest: "0".repeat(64),
								byteLength: bound.maxArtifactBytes,
							})),
						});
						const sizeTarget = (
							expected: ArchiveIndexPosition,
							bound: ArchiveAppendCapacityBound
						): ArchiveIndexPosition => ({
							root: "0".repeat(64),
							revision: sum(expected.revision, 1),
							size: sum(expected.size, bound.indexEntries),
							lastOrdinal: Number.MAX_SAFE_INTEGER,
						});
						const currentDeclaration = sizeDeclaration(captured.current, control.position, captured.sourceEpoch);
						const currentTarget = sizeTarget(control.position, captured.current);
						const sizePending = (
							decl: ArchiveAppendDeclaration,
							target: ArchiveIndexPosition,
							reserved: number
						): Pending => ({
							declaration: decl,
							intentDigest: "0".repeat(64),
							reservedBytes: reserved,
							reservedArtifacts: decl.artifacts.length,
							prepared: {
								kind: "native-prepared-archive-append",
								intentDigest: "0".repeat(64),
								target,
								verifiedArtifactBytes: Number.MAX_SAFE_INTEGER,
							},
							frontier: {
								size: target.size,
								peaks: Array.from(
									{ length: target.size === 0 ? 0 : Math.floor(Math.log2(target.size)) + 1 },
									() => new Uint8Array(32)
								),
							},
						});
						const widest = { ...control, kept: WIDEST_KEPT };
						encodeControl({ ...widest, pending: sizePending(currentDeclaration, currentTarget, currentBytes) });
						if (captured.continuation.artifactCount !== 0) {
							const continuation = sizeDeclaration(captured.continuation, currentTarget, sum(captured.sourceEpoch, 1));
							const target = sizeTarget(currentTarget, captured.continuation);
							encodeControl({
								...widest,
								position: currentTarget,
								lastCompleted: {
									intentDigest: "0".repeat(64),
									declaration: currentDeclaration,
									expected: control.position,
									target: currentTarget,
								},
								pending: sizePending(continuation, target, continuationBytes),
							});
						}
						await makeRoom(tx, control);
						await save(tx, control);
						return publicPromise(control.capacityPromise);
					}),
				() => {
					captured = captureCapacityDeclaration(declaration);
				}
			);
		},

		readAppendDeclaration: (
			input
		): Promise<Readonly<{
			intentDigest: string;
			declaration: ArchiveAppendDeclaration;
			phase: "writing" | "prepared" | "committed";
		}> | null> => {
			let epoch!: number;
			let anchor!: string;
			let closeRoot!: string;
			return admit(
				() =>
					transact(false, async (tx) => {
						const control = await load(tx);
						const matches = (declaration: ArchiveAppendDeclaration): boolean =>
							declaration.sourceEpoch === epoch &&
							declaration.sourceAnchorDigest === anchor &&
							declaration.sourceCloseSetRoot === closeRoot;
						const pending = control.pending !== null && matches(control.pending.declaration) ? control.pending : null;
						const completed =
							control.lastCompleted !== null && matches(control.lastCompleted.declaration)
								? control.lastCompleted
								: null;
						if (pending !== null && completed !== null) throw failure("ARCHIVE_INTENT_CONFLICT");
						if (pending !== null) {
							return Object.freeze({
								intentDigest: pending.intentDigest,
								declaration: captureDeclaration(pending.declaration),
								phase: pending.prepared === null ? ("writing" as const) : ("prepared" as const),
							});
						}
						if (completed === null) return null;
						await verifyLast(tx, control);
						return Object.freeze({
							intentDigest: completed.intentDigest,
							declaration: captureDeclaration(completed.declaration),
							phase: "committed" as const,
						});
					}),
				() => {
					const captured = fields(input, ["sourceEpoch", "sourceAnchorDigest", "sourceCloseSetRoot"]);
					epoch = integer(captured.sourceEpoch);
					anchor = digest(captured.sourceAnchorDigest);
					closeRoot = digest(captured.sourceCloseSetRoot);
				}
			);
		},

		beginAppend: (
			declaration
		): Promise<Readonly<{ intentDigest: string; phase: "writing" | "prepared" | "committed" }>> => {
			let captured!: ArchiveAppendDeclaration;
			return admit(
				() => {
					const id = intentId(captured);
					return transact(true, async (tx) => {
						const control = await load(tx);
						if (control.pending !== null) {
							const pending = pendingFor(control, id);
							if (!same(pending.declaration, captured)) throw failure("ARCHIVE_INTENT_CONFLICT");
							return {
								intentDigest: id,
								phase: pending.prepared === null ? ("writing" as const) : ("prepared" as const),
							};
						}
						if (
							control.lastCompleted?.intentDigest === id &&
							same(control.lastCompleted.expected, captured.expected) &&
							control.position.root === captured.targetRoot
						) {
							await verifyLast(tx, control);
							return { intentDigest: id, phase: "committed" as const };
						}
						if (!same(control.position, captured.expected)) throw failure("ARCHIVE_STALE_POSITION");
						await verifyLast(tx, control);
						let reserve = 0;
						let newArtifacts = 0;
						const artifactStore = tx.objectStore(STORE_ARTIFACTS);
						for (const artifact of captured.artifacts) {
							const prior = (await idbRequest(artifactStore.get(artifact.digest))) as Partial<ArtifactRow> | undefined;
							if (prior === undefined) {
								reserve = sum(reserve, sum(artifact.byteLength, metadataCharge(artifact)));
								newArtifacts++;
							} else {
								if (
									prior.byteLength !== artifact.byteLength ||
									!same(await lookupArtifact(tx, artifact.digest), artifact)
								) {
									throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
								}
								await readArtifact(tx, artifact);
							}
						}
						let size = control.position.size;
						for (const artifact of captured.indexEntries) {
							reserve = sum(
								reserve,
								metadataCharge({
									leafIndex: size,
									digest: artifact.digest,
									startOrdinal: Number.MAX_SAFE_INTEGER,
									endOrdinal: Number.MAX_SAFE_INTEGER,
								})
							);
							let count = size;
							let width = 1;
							reserve = sum(reserve, metadataCharge({ start: size, size: width, hash: new Uint8Array(32) }));
							while (count % 2 === 1) {
								width *= 2;
								reserve = sum(
									reserve,
									metadataCharge({ start: size + 1 - width, size: width, hash: new Uint8Array(32) })
								);
								count = Math.floor(count / 2);
							}
							size = sum(size, 1);
						}
						if (reserve > c.maxAppendEncodedBytes) throw failure("ARCHIVE_CAPACITY");
						if (control.capacityPromise !== null) {
							const promise = control.capacityPromise;
							const basis = promise.declaration;
							if (
								basis.sourceEpoch !== captured.sourceEpoch ||
								basis.sourceAnchorDigest !== captured.sourceAnchorDigest ||
								!same(basis.expected, captured.expected)
							) {
								throw failure("ARCHIVE_CAPACITY_BASIS_CONFLICT");
							}
							if (
								reserve > promise.currentReservedBytes ||
								newArtifacts > promise.currentReservedArtifacts ||
								captured.artifacts.length > basis.current.artifactCount ||
								captured.indexEntries.length > basis.current.indexEntries ||
								captured.artifacts.reduce((n, item) => sum(n, item.byteLength), 0) > basis.current.artifactBytes ||
								captured.artifacts.some((item) => item.byteLength > basis.current.maxArtifactBytes)
							) {
								throw failure("ARCHIVE_CAPACITY");
							}
							promise.reservedEncodedBytes -= reserve;
							promise.currentReservedBytes -= reserve;
							promise.reservedArtifacts -= newArtifacts;
							promise.currentReservedArtifacts -= newArtifacts;
						}
						control.pending = {
							declaration: captured,
							intentDigest: id,
							reservedBytes: reserve,
							reservedArtifacts: newArtifacts,
							prepared: null,
							frontier: null,
						};
						const peakCount = size === 0 ? 0 : Math.floor(Math.log2(size)) + 1;
						const sizingPeaks = Array.from({ length: peakCount }, (_, level) =>
							Math.floor(size / 2 ** level) % 2 === 1 ? new Uint8Array(32) : null
						);
						const target = {
							revision: sum(control.position.revision, 1),
							root: captured.targetRoot,
							size,
							lastOrdinal: Number.MAX_SAFE_INTEGER,
						};
						encodeControl({
							...control,
							kept: WIDEST_KEPT,
							storedArtifactBytes: Number.MAX_SAFE_INTEGER,
							storedArtifactMetadataBytes: Number.MAX_SAFE_INTEGER,
							storedArtifacts: Number.MAX_SAFE_INTEGER,
							storedIndexMetadataBytes: Number.MAX_SAFE_INTEGER,
							pending: {
								...control.pending,
								prepared: {
									kind: "native-prepared-archive-append",
									intentDigest: id,
									target,
									verifiedArtifactBytes: captured.artifacts.reduce(
										(total, artifact) => sum(total, artifact.byteLength),
										0
									),
								},
								frontier: { size, peaks: sizingPeaks },
							},
						});
						encodeControl({
							...control,
							kept: WIDEST_KEPT,
							storedArtifactBytes: Number.MAX_SAFE_INTEGER,
							storedArtifactMetadataBytes: Number.MAX_SAFE_INTEGER,
							storedArtifacts: Number.MAX_SAFE_INTEGER,
							storedIndexMetadataBytes: Number.MAX_SAFE_INTEGER,
							position: target,
							frontier: { size, peaks: sizingPeaks },
							pending: null,
							lastCompleted: { intentDigest: id, declaration: captured, expected: control.position, target },
						});
						await makeRoom(tx, control);
						await save(tx, control);
						return { intentDigest: id, phase: "writing" as const };
					});
				},
				() => {
					captured = captureDeclaration(declaration);
				}
			);
		},

		writeArtifact: (input): Promise<void> => {
			let capturedId!: string;
			let reference!: ArchiveArtifactRef;
			let exact!: Uint8Array;
			return admit(
				() => {
					if (exact.byteLength !== reference.byteLength || artifactDigest(reference, exact) !== reference.digest) {
						throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
					}
					return transact(true, async (tx) => {
						const control = await load(tx);
						const pending = pendingFor(control, capturedId);
						if (!pending.declaration.artifacts.some((artifact) => same(artifact, reference))) {
							throw failure("ARCHIVE_ARTIFACT_NOT_DECLARED");
						}
						const artifactStore = tx.objectStore(STORE_ARTIFACTS);
						const prior = (await idbRequest(artifactStore.get(reference.digest))) as Partial<ArtifactRow> | undefined;
						if (prior !== undefined) {
							if (compareBytes(await readArtifact(tx, reference), exact) !== 0) {
								throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
							}
							return;
						}
						const metadata = metadataCharge(reference);
						if (pending.prepared !== null || pending.reservedBytes < sum(exact.byteLength, metadata)) {
							throw failure("ARCHIVE_INTENT_CONFLICT");
						}
						const row: ArtifactRow = {
							digest: reference.digest,
							byteLength: reference.byteLength,
							refBytes: encodeCanonical(reference),
							bytes: exact,
						};
						await idbRequest(artifactStore.add(row));
						control.storedArtifactBytes = sum(control.storedArtifactBytes, exact.byteLength);
						control.storedArtifacts++;
						pending.reservedArtifacts--;
						control.storedArtifactMetadataBytes = sum(control.storedArtifactMetadataBytes, metadata);
						pending.reservedBytes -= sum(exact.byteLength, metadata);
						await save(tx, control);
						if (compareBytes(await readArtifact(tx, reference), exact) !== 0) {
							throw failure("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
						}
					});
				},
				() => {
					const captured = fields(input, ["intentDigest", "ref", "bytes"]);
					capturedId = digest(captured.intentDigest);
					reference = ref(captured.ref, c);
					exact = bytes(captured.bytes as Uint8Array, reference.byteLength);
				}
			);
		},

		prepareAppend: (id): Promise<ArchivePreparedAppend> =>
			admit(() =>
				transact(true, async (tx) => {
					const control = await load(tx);
					const pending = pendingFor(control, id);
					let verifiedArtifactBytes = 0;
					for (const artifact of pending.declaration.artifacts) {
						await readArtifact(tx, artifact);
						verifiedArtifactBytes = sum(verifiedArtifactBytes, artifact.byteLength);
					}
					const verifyPrepared = async (): Promise<ArchivePreparedAppend> => {
						const prepared = pending.prepared;
						if (prepared === null) throw failure("ARCHIVE_READBACK_FAILED");
						const leavesStore = tx.objectStore(STORE_LEAVES);
						for (const [offset, artifact] of pending.declaration.indexEntries.entries()) {
							const exact = await readArtifact(tx, artifact);
							const entry = entryFields(exact);
							const leafIdx = sum(pending.declaration.expected.size, offset);
							const row = (await idbRequest(leavesStore.get(leafIdx))) as Partial<LeafRow> | undefined;
							if (row?.digest !== artifact.digest || row.startOrdinal !== integer(entry.startOrdinal)) {
								throw failure("ARCHIVE_READBACK_FAILED");
							}
							const audit = await proof(tx, leafIdx, prepared.target.size);
							if (
								typeof row.leafIndex !== "number" ||
								!verifyInclusion(exact, audit, hashBytes(prepared.target.root))
							) {
								throw failure("ARCHIVE_READBACK_FAILED");
							}
						}
						return prepared;
					};
					if (pending.prepared !== null) return verifyPrepared();
					const accumulator = CompactMerkleAccumulator.fromSnapshot(control.frontier);
					let ordinal = control.position.lastOrdinal;
					const nodesStore = tx.objectStore(STORE_NODES);
					const leavesStore = tx.objectStore(STORE_LEAVES);
					const insertNode = async (start: number, size: number, hash: Uint8Array): Promise<void> => {
						const charge = metadataCharge({ start, size, hash });
						if (pending.reservedBytes < charge) throw failure("ARCHIVE_CAPACITY");
						const existing = (await idbRequest(nodesStore.get([start, size]))) as Partial<NodeRow> | undefined;
						if (existing !== undefined) {
							if (!(existing.hash instanceof Uint8Array) || compareBytes(existing.hash, hash) !== 0) {
								throw failure("ARCHIVE_CORRUPT");
							}
							return;
						}
						const row: NodeRow = { start, size, hash: Uint8Array.from(hash), charge };
						await idbRequest(nodesStore.add(row));
						pending.reservedBytes -= charge;
						control.storedIndexMetadataBytes = sum(control.storedIndexMetadataBytes, charge);
					};
					for (const artifact of pending.declaration.indexEntries) {
						const exact = await readArtifact(tx, artifact);
						const entry = entryFields(exact);
						const leafIndex = accumulator.size;
						if (entry.startOrdinal !== sum(ordinal, 1)) throw failure("ARCHIVE_INDEX_RANGE_INVALID");
						const charge = metadataCharge({
							leafIndex,
							digest: artifact.digest,
							startOrdinal: entry.startOrdinal,
							endOrdinal: entry.endOrdinal,
						});
						if (pending.reservedBytes < charge) throw failure("ARCHIVE_CAPACITY");
						const leafRow: LeafRow = {
							leafIndex,
							digest: artifact.digest,
							startOrdinal: integer(entry.startOrdinal),
							endOrdinal: integer(entry.endOrdinal),
							charge,
						};
						await idbRequest(leavesStore.add(leafRow));
						pending.reservedBytes -= charge;
						control.storedIndexMetadataBytes = sum(control.storedIndexMetadataBytes, charge);
						let hash = merkleLeafHash(exact);
						let count = leafIndex;
						let size = 1;
						await insertNode(leafIndex, size, hash);
						while (count % 2 === 1) {
							const left = await node(tx, leafIndex + 1 - size * 2, size);
							hash = merkleNodeHash(left, hash);
							size *= 2;
							await insertNode(leafIndex + 1 - size, size, hash);
							count = Math.floor(count / 2);
						}
						accumulator.append(exact);
						ordinal = integer(entry.endOrdinal);
					}
					if (hex(accumulator.root()) !== pending.declaration.targetRoot) throw failure("ARCHIVE_TARGET_ROOT_MISMATCH");
					const target = {
						revision: sum(control.position.revision, 1),
						root: pending.declaration.targetRoot,
						size: accumulator.size,
						lastOrdinal: ordinal,
					};
					pending.frontier = accumulator.snapshot();
					if (control.capacityPromise !== null) {
						control.capacityPromise.reservedEncodedBytes = sum(
							control.capacityPromise.reservedEncodedBytes,
							pending.reservedBytes
						);
						control.capacityPromise.currentReservedBytes = sum(
							control.capacityPromise.currentReservedBytes,
							pending.reservedBytes
						);
					}
					pending.reservedBytes = 0;
					pending.prepared = {
						kind: "native-prepared-archive-append",
						intentDigest: id,
						target,
						verifiedArtifactBytes,
					};
					await save(tx, control);
					return verifyPrepared();
				})
			),

		commitPreparedAppend: (input): Promise<ArchiveIndexPosition> => {
			let id!: string;
			let expected!: ArchiveIndexPosition;
			return admit(
				() =>
					transact(true, async (tx) => {
						const control = await load(tx);
						if (
							control.pending === null &&
							control.lastCompleted?.intentDigest === id &&
							same(control.lastCompleted.expected, expected)
						) {
							await verifyLast(tx, control);
							return control.position;
						}
						const pending = pendingFor(control, id);
						if (!same(control.position, expected) || pending.prepared === null || pending.frontier === null) {
							throw failure("ARCHIVE_STALE_POSITION");
						}
						for (const artifact of pending.declaration.artifacts) await readArtifact(tx, artifact);
						control.lastCompleted = {
							intentDigest: id,
							declaration: pending.declaration,
							expected: control.position,
							target: pending.prepared.target,
						};
						control.position = pending.prepared.target;
						control.frontier = pending.frontier;
						control.pending = null;
						if (control.capacityPromise !== null) {
							const declaration = { ...control.capacityPromise.declaration, expected: control.position };
							control.capacityPromise.declaration = declaration;
							control.capacityPromise.promiseDigest = capacityPromiseId(declaration);
						}
						await verifyLast(tx, control);
						await save(tx, control);
						return control.position;
					}),
				() => {
					const captured = fields(input, ["intentDigest", "expected"]);
					id = digest(captured.intentDigest);
					expected = position(captured.expected);
				}
			);
		},

		acquireRead: (expected): Promise<ArchiveStorageRead> => {
			let captured!: ArchiveIndexPosition;
			return admit(
				async () => {
					await readerEnd();
					const held = await reservations.acquire({ objectId });
					let kept = COMPLETE_ARCHIVE;
					let released = false;
					let releaseTask: Promise<void> | undefined;
					const readJobs = new Set<Promise<unknown>>();
					const current = async (): Promise<void> => {
						if (closed || released) throw failure("ARCHIVE_READ_REVOKED");
						await held.check();
						if (closed || released) throw failure("ARCHIVE_READ_REVOKED");
						const loaded = await transact(false, (tx) => load(tx));
						if (!same(loaded.position, captured)) throw failure("ARCHIVE_STALE_POSITION");
						kept = loaded.kept;
					};
					const read = <T>(operation: (tx: IDBTransaction) => Promise<T>, capture?: () => void): Promise<T> => {
						if (released || closed) return Promise.reject(failure("ARCHIVE_READ_REVOKED"));
						const job = admit(
							async () => {
								await current();
								const result = await transact(false, operation);
								await current();
								return result;
							},
							capture,
							() => {
								if (closed || released) throw failure("ARCHIVE_READ_REVOKED");
							},
							true
						);
						if (jobs.has(job)) {
							readJobs.add(job);
							void job.then(
								() => readJobs.delete(job),
								() => readJobs.delete(job)
							);
						}
						return job;
					};
					const handle: ArchiveStorageRead = {
						position: captured,
						get kept() {
							return kept;
						},
						readIndexFrontier: () =>
							read(async (tx) => {
								const frontier = (await load(tx)).frontier;
								const snapshot = CompactMerkleAccumulator.fromSnapshot(frontier).snapshot();
								if (
									snapshot.size !== captured.size ||
									hex(CompactMerkleAccumulator.fromSnapshot(snapshot).root()) !== captured.root
								) {
									throw failure("ARCHIVE_CORRUPT");
								}
								if (canonicalWidth(snapshot) > c.maxReadPageBytes) throw failure("ARCHIVE_CAPACITY");
								return Object.freeze({
									size: snapshot.size,
									peaks: Object.freeze(snapshot.peaks.map((peak) => (peak === null ? null : Uint8Array.from(peak)))),
								});
							}),
						lookupArtifact: (id) => {
							let capturedId!: string;
							return read(
								(tx) => lookupArtifact(tx, capturedId),
								() => {
									capturedId = digest(id);
								}
							);
						},
						readArtifact: (reference) => {
							let capturedRef!: ArchiveArtifactRef;
							return read(
								(tx) => readArtifact(tx, capturedRef),
								() => {
									capturedRef = ref(reference, c);
								}
							);
						},
						readIndexPage: (input) => {
							let limit!: number;
							let after!: number;
							return read(
								async (tx) => {
									if (limit > c.maxReadPageEntries) throw failure("ARCHIVE_CAPACITY");
									if (after + 1 >= captured.size) return Object.freeze([]);
									const range = IDBKeyRange.bound(after + 1, captured.size - 1, false, false);
									const rows = (await idbRequest(
										tx.objectStore(STORE_LEAVES).getAll(range, limit)
									)) as Partial<LeafRow>[];
									const page: ArchiveIndexPageEntry[] = [];
									let total = 0;
									for (const row of rows) {
										if (typeof row.digest !== "string" || typeof row.leafIndex !== "number") {
											throw failure("ARCHIVE_CORRUPT");
										}
										const artifactRow = await lookupArtifactRow(tx, row.digest);
										const width = integer(artifactRow.byteLength, 1);
										const audit = await proof(tx, row.leafIndex, captured.size);
										total = sum(total, sum(width, audit.auditPath.length * 32));
										if (total > c.maxReadPageBytes) throw failure("ARCHIVE_CAPACITY");
										const exact = await readArtifact(tx, await lookupArtifact(tx, row.digest));
										if (!verifyInclusion(exact, audit, hashBytes(captured.root))) {
											throw failure("ARCHIVE_READBACK_FAILED");
										}
										page.push({ leafIndex: row.leafIndex, exactCanonicalEntryBytes: exact, proof: audit });
									}
									return Object.freeze(page);
								},
								() => {
									const capturedPage = fields(input, ["afterLeafIndex", "limit"]);
									limit = integer(capturedPage.limit, 1);
									after = capturedPage.afterLeafIndex === null ? -1 : integer(capturedPage.afterLeafIndex);
								}
							);
						},
						check: () => read(() => Promise.resolve(undefined)),
						release: (): Promise<void> => {
							released = true;
							return (releaseTask ??= (async (): Promise<void> => {
								await Promise.allSettled([...readJobs]);
								await held.release();
								reads.delete(handle);
								if (reads.size === 0) endReaderWait?.();
							})());
						},
					};
					try {
						await current();
						open();
						reads.add(handle);
						return handle;
					} catch (cause) {
						await handle.release();
						throw cause;
					}
				},
				() => {
					captured = position(expected);
				}
			);
		},

		trim: (): Promise<ArchiveTrimResult> =>
			admit(async () => {
				const before = await transact(false, (tx) => load(tx));
				if (!wantsTrim(before)) return Object.freeze({ deletedSegments: 0, kept: before.kept, more: false });
				return transact(true, async (tx) => {
					const control = await load(tx);
					const deletedSegments = await deleteOldest(tx, control, trimBatch(control), () => false);
					await save(tx, control);
					return Object.freeze({ deletedSegments, kept: control.kept, more: wantsTrim(control) });
				});
			}),

		close: closeDatabase,
	};
}
