import {
	type CreateV3RoomSessionInput as HostRoomInput,
	createV3RoomSession as openHostRoom,
	type V3RoomHeadInitialization,
	type V3RoomProjectionAuthority,
	type V3RoomSession,
} from "@ts-drp/node/v3-room";
import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { createBrowserAheDurableStore } from "@ts-drp/storage-browser";
import { createBrowserDurableIssuanceStore } from "@ts-drp/storage-browser/issuance";
import { createBrowserDurableLiveJournalStore } from "@ts-drp/storage-browser/live-journal";
// Every room-mode owner comes from the module that owns the room retirement session.
import {
	createBrowserRoomAheDurableStore,
	createBrowserRoomDurableIssuanceStore,
	createBrowserRoomLiveJournalStore,
	createBrowserRoomSnapshotQuarantineStore,
	createOpfsBrowserRoomAheDurableStore,
	createOpfsBrowserRoomDurableIssuanceStore,
	createOpfsBrowserRoomLiveJournalStore,
	createOpfsBrowserRoomSnapshotQuarantineStore,
	detectOpfsSahpoolSupport,
	normalizeOpfsRoomDatabaseName,
	openBrowserRoomRetirement,
	openBrowserRoomSealEvidenceStore,
	openBrowserRoomSealSigningStore,
	openBrowserRoomSealVoteStore,
	openOpfsBrowserRoomRetirement,
	openOpfsBrowserRoomSealEvidenceStore,
	openOpfsBrowserRoomSealSigningStore,
	openOpfsBrowserRoomSealVoteStore,
	opfsRoomDirectoryExists,
	OpfsSqliteError,
	prepareBrowserRoomDatabase,
	prepareOpfsBrowserRoomDatabase,
} from "@ts-drp/storage-browser/maintenance";
import { createBrowserRoomHeadAuthority } from "@ts-drp/storage-browser/room-head";
import { openBrowserSealEvidenceStore } from "@ts-drp/storage-browser/seal-evidence";
import { openBrowserSealSigningStore } from "@ts-drp/storage-browser/seal-signing";
import { openBrowserSealVoteStore } from "@ts-drp/storage-browser/seal-vote";
import { createBrowserSnapshotQuarantineStore } from "@ts-drp/storage-browser/snapshot-transfer";

export {
	createV3RoomCreatorInviteMaterial,
	V3_ROOM_CREATOR_RESTORE_ANSWER_BOUND_MS,
	V3_ROOM_CREATOR_RESTORE_CURRENCY_BOUND_MS,
	V3_ROOM_CREATOR_RESTORE_HOLD_MS,
	V3_ROOM_LOCAL_BACKLOG_LIMIT,
	V3RoomLocalBacklogFull,
	V3RoomNotYetCurrent,
	V3RoomStateLimitRefused,
	waitForV3RoomStartupForDiagnostics,
} from "@ts-drp/node/v3-room";
export type {
	V3RoomAcceptedOperation,
	V3RoomAcceptedVertex,
	V3RoomApplication,
	V3RoomAuthenticatedProjectionBase,
	V3RoomCreatorCurrencyEvidence,
	V3RoomCreatorInviteMaterial,
	V3RoomCreatorMemberView,
	V3RoomCreatorInviteMaterialInput,
	V3RoomEphemeralAuthorizationProvider,
	V3RoomHead,
	V3RoomHeadAuthority,
	V3RoomHeadAuthorityResult,
	V3RoomHeadInitialization,
	V3RoomHeadScope,
	V3RoomHeadState,
	V3RoomMigrationActivationInput,
	V3RoomMigrationActivationReceipt,
	V3RoomMigrationCapability,
	V3RoomMigrationProjection,
	V3RoomMigrationRehearsalInput,
	V3RoomMigrationRehearsalReceipt,
	V3RoomProjectionAuthority,
	V3RoomProjectionFoldInput,
	V3RoomProjectionInput,
	V3RoomRestoredDeviceHealingOptions,
	V3RoomRestoredDeviceHealingRefusalReason,
	V3RoomRestoredDeviceHealingResult,
	V3RoomSession,
	V3RoomSettlementStatus,
	V3RoomSuccessorAuthority,
	V3RoomTransport,
} from "@ts-drp/node/v3-room";
export type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
export {
	createV3RoomRolloverPolicy,
	V3_ROOM_MEMBER_SUCCESSOR_WAIT_MS,
	V3_ROOM_NOT_REACHING_HOST_MARGIN,
	V3RoomAwaitingFence,
	V3RoomNotReachingHost,
	V3RoomReadOnly,
	type V3RoomRolloverBudget,
	type V3RoomRolloverEvent,
	type V3RoomRolloverHooks,
	type V3RoomRolloverPolicy,
	type V3RoomRolloverStatus,
	V3RoomBusy,
	V3RoomKeptMoveRefused,
	V3RoomKeptMoveSuperseded,
	V3RoomMoveDeclined,
	V3RoomStorageFull,
	V3RoomSuccessorUnavailable,
	type V3RoomSuccessorOffer,
} from "./rollover.js";
export {
	createV3RoomWriterCapacity,
	V3_ROOM_WRITER_CAPACITY_AUTHORS_MAX,
	V3_ROOM_WRITER_RETAINED_EPOCHS,
	type V3RoomWriterCapacity,
	type V3RoomWriterCapacityReading,
} from "./writer-capacity.js";
export {
	createV3RoomSuccessorChannel,
	createV3RoomSuccessorDelivery,
	openV3RoomMigrationSourceDelivery,
	openV3RoomSuccessorDelivery,
	V3_ROOM_SUCCESSOR_OFFER_MAX_BYTES,
	V3_ROOM_SUCCESSOR_POLL_MS,
	v3RoomCreatorPeer,
	type V3RoomSuccessorChannel,
	type V3RoomSuccessorDelivery,
	type V3RoomSuccessorDeliveryHooks,
	type V3RoomSuccessorDeliveryStats,
	type V3RoomSuccessorNode,
} from "./successor-delivery.js";
export {
	showV3RoomNoDirectConnectionNotice,
	V3_ROOM_HOST_OUT_OF_REACH_NOTICE,
	V3_ROOM_NO_DIRECT_CONNECTION_NOTICE,
	v3RoomNoDirectConnectionNotice,
} from "./direct-connection.js";
export {
	createV3RoomMoveProblems,
	isUnsavedV3RoomMove,
	mountV3RoomMoveNotice,
	V3_ROOM_MOVE_WAIT_NOTICE_MS,
	type V3RoomMoveProblem,
	v3RoomMoveNotice,
	type V3RoomMoveNoticeWords,
} from "./move-notice.js";
export {
	migrateV3RoomPlayerDatabase,
	prepareV3RoomPlayerDatabase,
	type V3RoomPlayerDatabaseApplication,
	type V3RoomPlayerDatabaseMigration,
	V3RoomPlayerDatabaseMigrationUnavailable,
	v3RoomLegacyDatabaseName,
	v3RoomPlayerDatabaseName,
} from "./player-database.js";
export {
	bindV3RoomWorkerEphemeral,
	createV3RoomWorkerReservations,
	V3_ROOM_WORKER_ERROR_CODECS,
	v3RoomWorkerNodeConfig,
	type V3RoomWorkerReservations,
	type V3RoomWorkerIdentity,
	v3RoomWorkerPeerCacheKeys,
} from "./worker.js";
export {
	createV3RoomEphemeralManager,
	openEphemeralChannel,
	publishEphemeral,
	subscribeEphemeral,
	type V3RoomEphemeralManager,
	type V3RoomEphemeralManagerOptions,
	type V3RoomEphemeralRebindEvent,
	type V3RoomEphemeralRoom,
} from "./ephemeral.js";
export { requestBrowserVoterPersistence } from "@ts-drp/storage-browser/seal-signing";
export { forwardV3RoomWorkerObservation } from "./worker-observation.js";
export {
	createV3RoomHostMigrationChannel,
	createV3RoomHostMigrationController,
	createV3RoomHostMigrationIdentity,
	describeHostMigrationTopology,
	emptyHostMigrationState,
	hostMigrationSignerId,
	openV3RoomHostMigration,
	V3_ROOM_HOST_GONE_NOTICE,
	type CreateV3RoomHostMigrationControllerInput,
	type HostMigrationActionKind,
	type HostMigrationLocalRole,
	type HostMigrationPeerInfo,
	type HostMigrationSealStoreFactory,
	type HostMigrationSealStoreHandle,
	type HostMigrationState,
	type HostMigrationTopologyKind,
	type HostMigrationTransitionRecord,
	type V3RoomHostMigrationChannel,
	type V3RoomHostMigrationController,
	type V3RoomHostMigrationIdentity,
	type V3RoomHostMigrationNode,
} from "./host-migration.js";

const browserStorageHost: V3RoomStorageHost = Object.freeze({
	openAhe: (databaseName: string) => createBrowserAheDurableStore({ databaseName }),
	openIssuance: (primaryDatabaseName: string) => createBrowserDurableIssuanceStore({ primaryDatabaseName }),
	openJournal: (primaryDatabaseName: string) => createBrowserDurableLiveJournalStore({ primaryDatabaseName }),
	openSnapshots: (primaryDatabaseName: string) => createBrowserSnapshotQuarantineStore({ primaryDatabaseName }),
	openSealVote: (databaseName: string) => openBrowserSealVoteStore({ databaseName }),
	openSealEvidence: (databaseName: string) => openBrowserSealEvidenceStore({ databaseName }),
	openCreatorSigningStores: (databaseName: string) => openBrowserSealSigningStore({ databaseName }),
	openRoomHead: (databaseName: string, initialization: V3RoomHeadInitialization) =>
		createBrowserRoomHeadAuthority({ databaseName, initialization }),
});

/**
 * The six-database host: each room owner in its own IndexedDB database (the room's
 * signing, seal vote and evidence database `name`, `name--ahe`, its live journal,
 * snapshot quarantine and issuance databases). Rooms created in six databases reopen on
 * it when the application passes no storage host; an application passes it explicitly to
 * create a new room in six databases.
 * @returns The six-database storage host.
 */
export function createBrowserV3SixDatabaseStorageHost(): V3RoomStorageHost {
	return browserStorageHost;
}

const ROOM_AHE_SUFFIX = "--ahe";
// A moved room opens its issuance under `${name}--issuance` (v3-room.ts, createRedirectSession).
const ROOM_ISSUANCE_SUFFIX = "--issuance";
const ROOM_DATABASE_VERSION = 7;

/**
 * The version of an existing database, or undefined when none exists. It never creates
 * a database: the creating upgrade of a missing one is aborted.
 * @param databaseName - Database to inspect.
 * @returns Its version, or undefined.
 */
function existingDatabaseVersion(databaseName: string): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(databaseName);
		let absent = false;
		request.onupgradeneeded = (event): void => {
			if (event.oldVersion !== 0) return;
			absent = true;
			request.transaction?.abort();
		};
		request.onsuccess = (): void => {
			const version = request.result.version;
			request.result.close();
			resolve(version);
		};
		request.onerror = (): void => {
			if (absent) resolve(undefined);
			else reject(request.error ?? new Error("V3_ROOM_DATABASE_UNAVAILABLE"));
		};
	});
}

/**
 * The one database of the room an owner's store name belongs to. A retirement session acts for every owner in
 * one transaction, so an owner left in a database of its own is refused (RETENTION_FOREIGN_OWNER).
 * @param name - The name the room opens the store under.
 * @returns The room's database name.
 */
function roomDatabaseName(name: string): string {
	for (const suffix of [ROOM_AHE_SUFFIX, ROOM_ISSUANCE_SUFFIX])
		if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
	return name;
}

/**
 * Slice 14a: every owner of a room in ONE version-7 IndexedDB database. The
 * AHE store the room opens under `${name}--ahe`, and a moved room's issuance under
 * `${name}--issuance`, live in database `name` with the others; its retirement session
 * then runs each owner's original retirement on one strict transaction per stage. The host floor (`--room-head`) stays its own database.
 * `createV3RoomSession` uses it, with retention, for every new room when the application
 * passes no storage host (Track Z); rooms created in six databases keep that host.
 * @param options - `roomRetention` (slice 14b, opt-in on top of the room database):
 * recovery-pool maintenance retires each closed-epoch boundary by verified retention
 * decisions, one room transaction each, instead of the existing per-class passes.
 * @returns A storage host whose factories prepare the room database before opening.
 */
export function createBrowserV3RoomDatabaseStorageHost(
	options: Readonly<{ roomRetention?: true }> = {}
): V3RoomStorageHost {
	// Until a migration exists (slice 14d), only a new room or an existing room database
	// is served. A room in the six-database layout is refused before its main database
	// changes, so the default host can still open it.
	const prepared = new Map<string, Promise<void>>();
	const prepare = async (databaseName: string): Promise<void> => {
		const version = await existingDatabaseVersion(databaseName);
		if (version !== undefined && version !== ROOM_DATABASE_VERSION)
			throw new Error("V3_ROOM_DATABASE_MIGRATION_UNAVAILABLE");
		await prepareBrowserRoomDatabase({ databaseName });
	};
	const room = async (name: string): Promise<string> => {
		const databaseName = roomDatabaseName(name);
		let ready = prepared.get(databaseName);
		if (ready === undefined) {
			ready = prepare(databaseName);
			prepared.set(databaseName, ready);
			// A refusal is not remembered: a later open checks again.
			ready.catch(() => prepared.delete(databaseName));
		}
		await ready;
		return databaseName;
	};
	return Object.freeze({
		openAhe: async (name: string) => createBrowserRoomAheDurableStore({ databaseName: await room(name) }),
		openIssuance: async (name: string) => createBrowserRoomDurableIssuanceStore({ databaseName: await room(name) }),
		openJournal: async (name: string) => createBrowserRoomLiveJournalStore({ databaseName: await room(name) }),
		openSnapshots: async (name: string) => createBrowserRoomSnapshotQuarantineStore({ databaseName: await room(name) }),
		openSealVote: async (name: string) => openBrowserRoomSealVoteStore({ databaseName: await room(name) }),
		openSealEvidence: async (name: string) => openBrowserRoomSealEvidenceStore({ databaseName: await room(name) }),
		openCreatorSigningStores: async (name: string) =>
			openBrowserRoomSealSigningStore({ databaseName: await room(name) }),
		openRoomRetirement: (name: string) => openBrowserRoomRetirement({ databaseName: name }),
		openRoomHead: (databaseName: string, initialization: V3RoomHeadInitialization) =>
			createBrowserRoomHeadAuthority({ databaseName, initialization }),
		...(options.roomRetention === true ? { roomRetention: true as const } : {}),
	});
}

export type BrowserRoomStorageBackend = "auto" | "opfs-sqlite-strict" | "idb-strict";

/**
 * OPFS SQLite-WASM (`opfs-sahpool`) strict room database host (DedicatedWorker, zero COOP/COEP).
 * Every room owner shares ONE 24-table SQLite database backed by OS-level exclusive
 * `FileSystemSyncAccessHandle` locks and `PRAGMA synchronous=FULL` (`SyncAccessHandle.flush()`).
 * The host floor (`--room-head`) stays on its separate authority per G6/G24.
 * @param options - Room database configuration.
 * @returns The shared SQLite room storage host.
 */
export function createOpfsBrowserV3RoomDatabaseStorageHost(
	options: Readonly<{ roomRetention?: true }> = {}
): V3RoomStorageHost {
	const prepared = new Map<string, Promise<void>>();
	const room = async (name: string): Promise<string> => {
		const databaseName = roomDatabaseName(name);
		let ready = prepared.get(databaseName);
		if (ready === undefined) {
			ready = prepareOpfsBrowserRoomDatabase({ databaseName }).then(() => undefined);
			prepared.set(databaseName, ready);
			ready.catch(() => prepared.delete(databaseName));
		}
		await ready;
		return databaseName;
	};
	return Object.freeze({
		openAhe: async (name: string) => createOpfsBrowserRoomAheDurableStore({ databaseName: await room(name) }),
		openIssuance: async (name: string) => createOpfsBrowserRoomDurableIssuanceStore({ databaseName: await room(name) }),
		openJournal: async (name: string) => createOpfsBrowserRoomLiveJournalStore({ databaseName: await room(name) }),
		openSnapshots: async (name: string) =>
			createOpfsBrowserRoomSnapshotQuarantineStore({ databaseName: await room(name) }),
		openSealVote: async (name: string) => openOpfsBrowserRoomSealVoteStore({ databaseName: await room(name) }),
		openSealEvidence: async (name: string) => openOpfsBrowserRoomSealEvidenceStore({ databaseName: await room(name) }),
		openCreatorSigningStores: async (name: string) =>
			openOpfsBrowserRoomSealSigningStore({ databaseName: await room(name) }),
		openRoomRetirement: (name: string) => openOpfsBrowserRoomRetirement({ databaseName: name }),
		openRoomHead: (databaseName: string, initialization: V3RoomHeadInitialization) =>
			createBrowserRoomHeadAuthority({ databaseName, initialization }),
		...(options.roomRetention === true ? { roomRetention: true as const } : {}),
	});
}

export type CreateV3RoomSessionInput<Projection extends V3RoomProjectionAuthority = V3RoomProjectionAuthority> = Omit<
	HostRoomInput<Projection>,
	"storageHost"
> &
	Readonly<{ storageHost?: V3RoomStorageHost; storageBackend?: BrowserRoomStorageBackend }>;

// The six-database layout's per-room databases besides `name` itself (the issuance
// database is named by the issuance primary name).
const SIX_DATABASE_SUFFIXES = [ROOM_AHE_SUFFIX, "--drp-live-journal-v1", "--drp-snapshot-quarantine-v1"] as const;
const SIX_DATABASE_ISSUANCE_SUFFIX = "--drp-issuance-v1";

/** The layout an existing room was created in, or "new" when none of its databases exists. */
type ExistingRoomLayout = "room" | "six-database" | "new";

/**
 * Which existing databases of `names` exist, with their versions. It never creates a
 * database: it lists them when the engine can, and otherwise probes each one with an
 * aborted creating upgrade. Without IndexedDB nothing exists.
 * @param names - Candidate database names.
 * @returns The existing ones with their versions.
 */
async function existingDatabases(names: readonly string[]): Promise<ReadonlyMap<string, number>> {
	const existing = new Map<string, number>();
	const factory = Reflect.get(globalThis, "indexedDB") as IDBFactory | undefined;
	if (factory === undefined) return existing;
	if (typeof factory.databases === "function") {
		for (const { name, version } of await factory.databases())
			if (name !== undefined && names.includes(name)) existing.set(name, version ?? 0);
		return existing;
	}
	for (const name of names) {
		const version = await existingDatabaseVersion(name);
		if (version !== undefined) existing.set(name, version);
	}
	return existing;
}

/**
 * The layout a room was created in, read from its database names alone (a rebase source
 * counts as part of the room: the session opens its journal through the same host).
 * - its main database at the room database's version: the room database;
 * - any six-database name (the main database at another version, or `--ahe`, a journal,
 *   snapshot or issuance database; a recipient may have no main database yet): six databases;
 * - none of its databases: a new room.
 * Local mechanics only: a wrong answer can only fail to open (the room host refuses a
 * six-database main database; the six-database owners refuse version 7). It grants nothing.
 * @param input - The room's database names.
 * @returns The layout.
 */
async function existingRoomLayout(
	input: Readonly<{
		databaseName: string;
		issuanceDatabaseName?: string | undefined;
		rebaseSourceStorage?: Readonly<{ databaseName: string }> | undefined;
	}>
): Promise<ExistingRoomLayout> {
	const own = input.databaseName;
	const source = input.rebaseSourceStorage?.databaseName;
	const sixDatabaseNames = (name: string): string[] => SIX_DATABASE_SUFFIXES.map((suffix) => `${name}${suffix}`);
	const issuance = `${(input.issuanceDatabaseName as string | undefined) ?? own}${SIX_DATABASE_ISSUANCE_SUFFIX}`;
	const legacy = [issuance, ...sixDatabaseNames(own), ...(source === undefined ? [] : sixDatabaseNames(source))];
	const existing = await existingDatabases([own, ...(source === undefined ? [] : [source]), ...legacy]);
	const main = existing.get(own);
	if (main === ROOM_DATABASE_VERSION) return "room";
	if (main !== undefined || legacy.some((name) => existing.has(name))) return "six-database";
	if (source !== undefined && existing.has(source))
		return existing.get(source) === ROOM_DATABASE_VERSION ? "room" : "six-database";
	return "new";
}

// The layout a NEW room is created in when the application passes no storage host: the
// room database with retention and the scheduled lull (the owner's choice, 2026-10-21).
const NEW_ROOM_LAYOUT: Exclude<ExistingRoomLayout, "new"> = "room";

function resolveRequestedStorageBackend(explicit?: BrowserRoomStorageBackend): BrowserRoomStorageBackend {
	if (explicit !== undefined) return explicit;
	const globalPref = Reflect.get(globalThis, "__TS_DRP_STORAGE_BACKEND__");
	if (globalPref === "auto" || globalPref === "opfs-sqlite-strict" || globalPref === "idb-strict") {
		return globalPref;
	}
	try {
		const search = globalThis.location?.search;
		if (typeof search === "string" && search.length > 1) {
			const param = new URLSearchParams(search).get("storageBackend");
			if (param === "auto" || param === "opfs-sqlite-strict" || param === "idb-strict") {
				return param;
			}
		}
	} catch {
		// Ignore environments without location.
	}
	return "auto";
}

async function isOpfsStorageAvailable(): Promise<boolean> {
	if (!detectOpfsSahpoolSupport()) return false;
	const storage = globalThis.navigator?.storage;
	if (typeof storage?.getDirectory !== "function") {
		// In Node unit tests using setOpfsSqliteTestEngineForTests, detectOpfsSahpoolSupport()
		// reflects the injected test engine while navigator.storage.getDirectory is absent.
		return true;
	}
	try {
		await storage.getDirectory();
		return true;
	} catch (error) {
		const name =
			error instanceof DOMException
				? error.name
				: error !== null && typeof error === "object"
					? Reflect.get(error, "name")
					: undefined;
		if (name === "SecurityError" || name === "NotAllowedError" || name === "UnknownError") {
			return false;
		}
		throw new OpfsSqliteError("OPFS_ACCESS_FAILED", "failed to probe OPFS root directory", {
			cause: error,
		});
	}
}

async function withRoomBackendSelectionLock<T>(databaseNames: readonly string[], fn: () => Promise<T>): Promise<T> {
	const uniqueSorted = [...new Set(databaseNames.map((n) => normalizeOpfsRoomDatabaseName(n)))].sort();
	const locks = globalThis.navigator?.locks;
	if (locks === undefined || typeof locks.request !== "function") {
		const opfsPossibleInContext =
			detectOpfsSahpoolSupport() || typeof globalThis.navigator?.storage?.getDirectory === "function";
		if (opfsPossibleInContext) {
			throw new OpfsSqliteError(
				"OPFS_UNSUPPORTED",
				"Web Locks (navigator.locks) are required to serialize cross-context OPFS/IDB backend selection"
			);
		}
		return fn();
	}
	if (uniqueSorted.length === 0) {
		return fn();
	}
	const acquireNext = (index: number): Promise<T> => {
		if (index >= uniqueSorted.length) return fn();
		return locks.request(`ts-drp-room-backend-select:${uniqueSorted[index]}`, { mode: "exclusive" }, () =>
			acquireNext(index + 1)
		);
	};
	return acquireNext(0);
}

/**
 * Selects native browser storage mechanics (`opfs-sqlite-strict` in DedicatedWorker with
 * `opfs-sahpool` or `idb-strict` fallback) with strict split-brain prevention
 * (`invNoSplitBrainBackend`):
 * - Initial backend selection and database preparation are serialized per room across
 *   main-thread and DedicatedWorker contexts via Web Locks (`navigator.locks`) so two
 *   contexts can never concurrently create independent IDB and OPFS databases for the same room.
 * - An existing IndexedDB room (six-database or version-7 room DB) ALWAYS reopens on IDB.
 * - An existing OPFS SQLite room ALWAYS reopens on OPFS SQLite (refusing fail-closed if
 *   reopened outside a DedicatedWorker rather than silently creating an empty IDB room).
 * - A new room uses `opfs-sqlite-strict` when explicitly requested or when `storageBackend` is
 *   `"auto"` and `detectOpfsSahpoolSupport()` holds; otherwise it uses `idb-strict`.
 * @param input - Room session configuration.
 * @returns The opened room session.
 */
export async function createV3RoomSession<Projection extends V3RoomProjectionAuthority>(
	input: CreateV3RoomSessionInput<Projection>
): Promise<V3RoomSession<Projection>> {
	if (input.storageHost !== undefined) return openHostRoom({ ...input, storageHost: input.storageHost });

	const lockNames: string[] = [input.databaseName];
	if (typeof input.issuanceDatabaseName === "string" && input.issuanceDatabaseName.length > 0) {
		lockNames.push(input.issuanceDatabaseName);
	}
	if (
		typeof input.rebaseSourceStorage?.databaseName === "string" &&
		input.rebaseSourceStorage.databaseName.length > 0
	) {
		lockNames.push(input.rebaseSourceStorage.databaseName);
	}

	const selected = await withRoomBackendSelectionLock(lockNames, async () => {
		const issuanceName =
			typeof input.issuanceDatabaseName === "string" &&
			input.issuanceDatabaseName.length > 0 &&
			input.issuanceDatabaseName !== input.databaseName
				? input.issuanceDatabaseName
				: undefined;
		const ownIdb = await existingRoomLayout({
			databaseName: input.databaseName,
		});
		const sourceIdb =
			input.rebaseSourceStorage?.databaseName === undefined
				? ("new" as const)
				: await existingRoomLayout({ databaseName: input.rebaseSourceStorage.databaseName });
		const issuanceIdb =
			issuanceName === undefined ? ("new" as const) : await existingRoomLayout({ databaseName: issuanceName });
		const ownOpfs = await opfsRoomDirectoryExists(input.databaseName);
		const sourceOpfs =
			input.rebaseSourceStorage?.databaseName === undefined
				? false
				: await opfsRoomDirectoryExists(input.rebaseSourceStorage.databaseName);
		const issuanceOpfs = issuanceName === undefined ? false : await opfsRoomDirectoryExists(issuanceName);

		// Split-brain guard: a single room cannot exist in both IndexedDB and OPFS SQLite simultaneously.
		if (ownIdb !== "new" && ownOpfs) {
			throw new OpfsSqliteError(
				"OPFS_SPLIT_BRAIN",
				`room ${input.databaseName} exists in both IndexedDB and OPFS SQLite storage`
			);
		}
		if (sourceIdb !== "new" && sourceOpfs) {
			throw new OpfsSqliteError(
				"OPFS_SPLIT_BRAIN",
				`rebase source ${input.rebaseSourceStorage?.databaseName ?? ""} exists in both IndexedDB and OPFS SQLite storage`
			);
		}
		if (issuanceIdb !== "new" && issuanceOpfs) {
			throw new OpfsSqliteError(
				"OPFS_SPLIT_BRAIN",
				`issuance database ${issuanceName ?? ""} exists in both IndexedDB and OPFS SQLite storage`
			);
		}
		// Split-brain guard: rebasing or pairing an OPFS room with an IndexedDB room/issuance store is incompatible.
		const anyOpfs = ownOpfs || sourceOpfs || issuanceOpfs;
		const anyIdb = ownIdb !== "new" || sourceIdb !== "new" || issuanceIdb !== "new";
		if (anyOpfs && anyIdb) {
			throw new OpfsSqliteError(
				"OPFS_BACKEND_MISMATCH",
				"cannot combine incompatible IndexedDB and OPFS SQLite room, rebase, or issuance backends"
			);
		}

		// Split-brain guard: existing IndexedDB rooms never silently switch to OPFS.
		if (ownIdb === "six-database") {
			if (issuanceName !== undefined && issuanceIdb === "new" && typeof globalThis.indexedDB !== "undefined") {
				const issuanceMarker = await createBrowserDurableIssuanceStore({
					primaryDatabaseName: issuanceName,
				});
				await issuanceMarker.close();
			}
			return { kind: "six-database" as const };
		}
		if (ownIdb === "new" && !ownOpfs && (sourceIdb === "six-database" || issuanceIdb === "six-database")) {
			// Persist the inherited six-database layout markers before releasing the selection lock
			// so a concurrent open without rebaseSourceStorage/issuanceDatabaseName cannot create a split-brain OPFS room.
			if (typeof globalThis.indexedDB !== "undefined") {
				const markerStore = await createBrowserAheDurableStore({
					databaseName: `${input.databaseName}${ROOM_AHE_SUFFIX}`,
				});
				await markerStore.close();
				if (issuanceName !== undefined && issuanceIdb === "new") {
					const issuanceMarker = await createBrowserDurableIssuanceStore({
						primaryDatabaseName: issuanceName,
					});
					await issuanceMarker.close();
				}
			}
			return { kind: "six-database" as const };
		}
		if (ownIdb === "room") {
			if (issuanceName !== undefined && issuanceIdb === "new" && typeof globalThis.indexedDB !== "undefined") {
				await prepareBrowserRoomDatabase({ databaseName: issuanceName });
			}
			return { kind: "idb-room" as const };
		}
		if (sourceIdb === "room" || issuanceIdb === "room") {
			if (typeof globalThis.indexedDB !== "undefined") {
				await prepareBrowserRoomDatabase({ databaseName: input.databaseName });
				if (issuanceName !== undefined && issuanceIdb === "new") {
					await prepareBrowserRoomDatabase({ databaseName: issuanceName });
				}
			}
			return { kind: "idb-room" as const };
		}

		const opfsSupported = detectOpfsSahpoolSupport() && (await isOpfsStorageAvailable());
		// Split-brain guard: existing OPFS SQLite room never silently falls back to an empty IDB DB.
		if (anyOpfs) {
			if (!opfsSupported) {
				throw new OpfsSqliteError(
					"OPFS_UNSUPPORTED",
					"room exists in OPFS SQLite storage and cannot be opened outside a DedicatedWorker"
				);
			}
			if (!ownOpfs) {
				await prepareOpfsBrowserRoomDatabase({ databaseName: input.databaseName });
			}
			if (issuanceName !== undefined && !issuanceOpfs) {
				await prepareOpfsBrowserRoomDatabase({ databaseName: issuanceName });
			}
			return { kind: "opfs-room" as const };
		}

		const requested = resolveRequestedStorageBackend(input.storageBackend);
		if (requested === "opfs-sqlite-strict") {
			if (!opfsSupported) {
				throw new OpfsSqliteError(
					"OPFS_UNSUPPORTED",
					"opfs-sqlite-strict storage backend requested but OPFS SyncAccessHandle is unavailable"
				);
			}
			await prepareOpfsBrowserRoomDatabase({ databaseName: input.databaseName });
			if (issuanceName !== undefined) {
				await prepareOpfsBrowserRoomDatabase({ databaseName: issuanceName });
			}
			return { kind: "opfs-room" as const };
		}

		if (requested === "auto" && opfsSupported) {
			await prepareOpfsBrowserRoomDatabase({ databaseName: input.databaseName });
			if (issuanceName !== undefined) {
				await prepareOpfsBrowserRoomDatabase({ databaseName: issuanceName });
			}
			return { kind: "opfs-room" as const };
		}

		const layout = NEW_ROOM_LAYOUT;
		void layout;
		if (typeof globalThis.indexedDB !== "undefined") {
			await prepareBrowserRoomDatabase({ databaseName: input.databaseName });
			if (issuanceName !== undefined) {
				await prepareBrowserRoomDatabase({ databaseName: issuanceName });
			}
		}
		return { kind: "idb-room" as const };
	});

	if (selected.kind === "six-database") {
		return openHostRoom({ ...input, storageHost: createBrowserV3SixDatabaseStorageHost() });
	}
	if (selected.kind === "opfs-room") {
		return openHostRoom({
			...input,
			storageHost: createOpfsBrowserV3RoomDatabaseStorageHost({ roomRetention: true }),
			recoveryPoolScheduledLull: input.recoveryPoolScheduledLull ?? true,
		});
	}
	return openHostRoom({
		...input,
		storageHost: createBrowserV3RoomDatabaseStorageHost({ roomRetention: true }),
		recoveryPoolScheduledLull: input.recoveryPoolScheduledLull ?? true,
	});
}
export { createRoomPresence, trackPresence, type PresencePort } from "./presence.js";
