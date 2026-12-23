import type { NativeReadReservation } from "@ts-drp/storage";

import {
	closeBrowserRoomConnection,
	openBrowserRoomOwnerConnection,
	roomConnectionDatabaseName,
	roomConnectionNamespace,
	type RoomNamespace,
	roomNamespacesStoreNames,
	roomOwnerStoreNames,
	validateBrowserRoomNamespaces,
} from "./schema-idb.js";

const ONCE = Object.freeze({ once: true });
const ALL_ROOM_NAMESPACES: readonly RoomNamespace[] = Object.freeze([
	"ahe",
	"issuance",
	"journal",
	"signing",
	"snapshot",
]);

export interface NativeReadReservationPort {
	acquireNativeReadReservation(input: { readonly objectId: string }): Promise<NativeReadReservation>;
}

export function captureNativeReadReservationInput(input: unknown): string {
	if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("INVALID_ARGUMENT");
	const prototype = Object.getPrototypeOf(input);
	const keys = Reflect.ownKeys(input);
	const field = Object.getOwnPropertyDescriptor(input, "objectId");
	if (
		(prototype !== Object.prototype && prototype !== null) ||
		keys.length !== 1 ||
		keys[0] !== "objectId" ||
		field === undefined ||
		!("value" in field) ||
		!field.enumerable ||
		typeof field.value !== "string" ||
		field.value.length === 0 ||
		field.value.includes("\0")
	) {
		throw new TypeError("INVALID_ARGUMENT");
	}
	return field.value;
}

const owners = new WeakMap<IDBDatabase, NativeReadReservationOwner>();
const views = new WeakMap<IDBTransaction, HeldReadView>();

export function nativeReadonlyTransaction(database: IDBDatabase, stores: string | string[]): IDBTransaction {
	const view = nativeReadReservationTransaction(database);
	return view ?? database.transaction(stores, "readonly");
}

export function nativeReadReservationTransaction(database: IDBDatabase): IDBTransaction | undefined {
	return owners.get(database)?.view();
}

/** For a caller that needs the hold itself to stand: refused once the holder has released it. */
export function nativeReadReservationCheck(transaction: IDBTransaction): Promise<void> | undefined {
	return views.get(transaction)?.check();
}

/**
 * For a read that ran on a held view: joins the read to its transaction, as an ordinary read joins its own.
 * The holder may be anyone and may release the view while the read runs. That takes nothing from the read:
 * the transaction still completes, still excludes every writer until then, and every request already
 * answered saw one state. A view that failed or was aborted still fails the read.
 * @param transaction - The transaction the read ran on.
 * @returns The join, or undefined when the transaction is no held view (join it natively).
 */
export function joinNativeReservedRead(transaction: IDBTransaction): Promise<void> | undefined {
	return views.get(transaction)?.join();
}

export function isNativeReadReservationTransaction(transaction: IDBTransaction): boolean {
	return views.has(transaction);
}

export function needsNativeReadReservationTurn(database: IDBDatabase): boolean {
	return owners.get(database)?.needsReadTurn() ?? false;
}

export function runNativeReservedRead<T>(database: IDBDatabase, operation: () => Promise<T>): Promise<T> {
	const owner = owners.get(database);
	return owner === undefined ? operation() : owner.runRead(operation);
}

/** Rows materialized ahead of the per-row charge of a counted-range visit. */
const COUNTED_RANGE_PAGE = 32;

function countedRangeRequest<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.addEventListener("success", () => resolve(request.result), { once: true });
		request.addEventListener("error", () => reject(request.error ?? new Error("IndexedDB request failed")), {
			once: true,
		});
	});
}

/**
 * Reads up to `limit` rows and primary keys from an object store in primary-key
 * order as one bounded page (at most `COUNTED_RANGE_PAGE` rows).
 * @param store - Object store to read.
 * @param range - Exact key range.
 * @param limit - Maximum rows to read (clamped to `COUNTED_RANGE_PAGE`).
 * @returns The paired values and primary keys for that bounded page.
 */
export async function readCountedRangePage(
	store: IDBObjectStore,
	range: IDBKeyRange,
	limit: number
): Promise<Readonly<{ values: readonly unknown[]; keys: readonly IDBValidKey[] }>> {
	const want = Math.min(COUNTED_RANGE_PAGE, limit);
	if (want <= 0) return { values: [], keys: [] };
	const [values, keys] = await Promise.all([
		countedRangeRequest(store.getAll(range, want)),
		countedRangeRequest(store.getAllKeys(range, want)),
	]);
	if (values.length !== keys.length) throw new Error("IndexedDB counted range read disagrees");
	return { values, keys };
}

/**
 * Visits an object-store key range in the caller's transaction in primary-key
 * (cursor) order, in pages: `visit` charges and checks each row of one page
 * before the next page is requested, so at most one page of uncharged rows is
 * ever materialized. Reads stop after `limit` rows, as a bounded cursor would.
 * @param store - Object store (primary keys are unique, so paging is exact).
 * @param range - Exact key range the cursor walked.
 * @param limit - Maximum rows read (e.g. a census count + 1 so overflow still refuses).
 * @param visit - Per-row admission; a throw stops the visit before more rows are read.
 * @returns The number of rows visited.
 */
export async function visitCountedRange(
	store: IDBObjectStore,
	range: IDBKeyRange,
	limit: number,
	visit: (value: unknown, primaryKey: IDBValidKey) => void
): Promise<number> {
	let next = range,
		visited = 0;
	for (;;) {
		const want = Math.min(COUNTED_RANGE_PAGE, limit - visited);
		if (want <= 0) return visited;
		const [values, keys] = await Promise.all([
			countedRangeRequest(store.getAll(next, want)),
			countedRangeRequest(store.getAllKeys(next, want)),
		]);
		if (values.length !== keys.length) throw new Error("IndexedDB counted range read disagrees");
		for (let index = 0; index < values.length; index++) visit(values[index], keys[index]);
		visited += values.length;
		if (values.length < want) return visited;
		const last = keys[keys.length - 1];
		try {
			next =
				range.upper === undefined
					? IDBKeyRange.lowerBound(last, true)
					: IDBKeyRange.bound(last, range.upper, true, range.upperOpen);
		} catch {
			// The last row sits at the closed upper bound: nothing lies beyond it.
			return visited;
		}
	}
}

class HeldReadView {
	readonly transaction: IDBTransaction;
	readonly ready: Promise<void>;
	readonly #terminal: Promise<void>;
	readonly #store: IDBObjectStore;
	#running = true;
	#released = false;
	#ended = false;
	#intentionalAbort = false;
	#failure: unknown;
	#failed = false;
	#release?: Promise<void>;
	#inTurn = false;
	#futureCheck?: Promise<void>;
	readonly #queued: Array<{ start(): void; reject(cause: unknown): void; released?(): void }> = [];
	readonly #operations = new Set<Promise<unknown>>();

	constructor(database: IDBDatabase, explicitStores?: string[]) {
		// All of this owner's stores: native foreign READWRITE transactions on them
		// cannot overlap this view. No schema/control/row is changed, and no
		// JavaScript lock grants it. On a room connection the owner's stores are
		// its own namespace only, so the view never blocks another owner (14a),
		// unless a shared room-DB HeldReadView explicitly covers multiple namespaces.
		const stores = explicitStores ?? roomOwnerStoreNames(database);
		if (stores.length === 0) throw new Error("NATIVE_READ_RESERVATION_EMPTY_SCHEMA");
		this.transaction = database.transaction(stores, "readonly");
		this.#store = this.transaction.objectStore(this.transaction.objectStoreNames[0]);
		views.set(this.transaction, this);
		this.#terminal = new Promise<void>((resolve, reject) => {
			this.transaction.addEventListener(
				"complete",
				() => {
					this.#ended = true;
					this.#rejectQueued(this.#failed ? this.#failure : new Error("NATIVE_READ_RESERVATION_RELEASED"));
					if (this.#failed) reject(this.#failure);
					else resolve();
				},
				ONCE
			);
			this.transaction.addEventListener(
				"abort",
				() => {
					this.#ended = true;
					this.#rejectQueued(
						this.#failed ? this.#failure : (this.transaction.error ?? new Error("NATIVE_READ_RESERVATION_ABORTED"))
					);
					if (this.#intentionalAbort && !this.#failed) resolve();
					else
						reject(
							this.#failed ? this.#failure : (this.transaction.error ?? new Error("NATIVE_READ_RESERVATION_ABORTED"))
						);
				},
				ONCE
			);
			this.transaction.addEventListener("error", (event) => {
				// Native abort reports AbortError on each pending request. An
				// intentional owner close owns that cancellation, not a substrate
				// failure; other request errors remain the original failure.
				if (this.#intentionalAbort && event.target instanceof IDBRequest && event.target.error?.name === "AbortError")
					return;
				this.#failed = true;
				this.#failure = this.transaction.error ?? new Error("NATIVE_READ_RESERVATION_FAILED");
				this.#rejectQueued(this.#failure);
			});
		});
		// Acquisition/operation callers and release still own the original error.
		void this.#terminal.catch(() => undefined);
		this.ready = new Promise<void>((resolve, reject) => this.#pump(resolve, reject));
	}

	#pump(resolve?: () => void, reject?: (cause: unknown) => void): void {
		try {
			const request = this.#store.getKey("");
			request.addEventListener(
				"success",
				() => {
					this.#inTurn = true;
					try {
						for (const job of this.#queued.splice(0)) job.start();
					} finally {
						this.#inTurn = false;
					}
					// Real work admitted on this native turn queues its requests first.
					// Put the next sentinel behind those requests, not in front of them:
					// otherwise each real read also services a needless sentinel before
					// its result can arrive. This is still synchronous in the original
					// active native handler; no timer or Promise stands in for exclusion.
					if (this.#running) this.#pump();
					resolve?.();
				},
				ONCE
			);
			request.addEventListener(
				"error",
				() => {
					if (this.#intentionalAbort && request.error?.name === "AbortError") {
						reject?.(new Error("NATIVE_READ_RESERVATION_RELEASED"));
						return;
					}
					this.#failed = true;
					this.#failure = request.error ?? new Error("NATIVE_READ_RESERVATION_FAILED");
					reject?.(this.#failure);
				},
				ONCE
			);
		} catch (cause) {
			this.#failed = true;
			this.#failure = cause;
			reject?.(cause);
			this.#running = false;
			this.#rejectQueued(cause);
		}
	}

	#rejectQueued(cause: unknown): void {
		for (const job of this.#queued.splice(0)) job.reject(cause);
	}

	assertOpen(): void {
		if (this.#released || this.#ended || this.#failed) {
			throw this.#failed ? this.#failure : new Error("NATIVE_READ_RESERVATION_RELEASED");
		}
	}

	needsTurn(): boolean {
		return !this.#inTurn;
	}

	/** Released (or ended) without a native failure: the view no longer stands for anyone. */
	gone(): boolean {
		return (this.#released || this.#ended) && !this.#failed;
	}

	#admit<T>(operation: () => Promise<T>): Promise<T> {
		const pending = operation();
		this.#operations.add(pending);
		// Preserve the original promise and error for its caller; observing both
		// outcomes records settlement without substituting a successful result.
		void pending.then(
			() => {
				this.#operations.delete(pending);
			},
			() => {
				this.#operations.delete(pending);
			}
		);
		return pending;
	}

	/**
	 * Runs `operation` on a native turn of this view.
	 * @param operation - The read.
	 * @param outside - For a reader that does not hold this view: where the read runs instead
	 * when the holder releases the view before the read's turn. Without it the read is refused.
	 * @returns The read's result.
	 */
	run<T>(operation: () => Promise<T>, outside?: () => Promise<T>): Promise<T> {
		try {
			this.assertOpen();
		} catch (cause) {
			return Promise.reject(cause);
		}
		if (this.#inTurn) return this.#admit(operation);
		return new Promise<T>((resolve, reject) => {
			this.#queued.push({
				reject,
				start: () => {
					try {
						const pending = this.#admit(operation);
						void pending.then(resolve, reject);
					} catch (cause) {
						reject(cause);
					}
				},
				released:
					outside === undefined
						? undefined
						: (): void => {
								try {
									void outside().then(resolve, reject);
								} catch (cause) {
									reject(cause);
								}
							},
			});
		});
	}

	async check(): Promise<void> {
		this.assertOpen();
		let pending = this.#futureCheck;
		if (pending === undefined) {
			// Only callers admitted before this ORIGINAL native request finishes
			// may share its future point. Clear synchronously inside the native
			// handler, not in a Promise continuation: later admissions need a new
			// point even while earlier callers are still awaiting their results.
			const clear = (): void => {
				if (this.#futureCheck === pending) this.#futureCheck = undefined;
			};
			pending = this.run(
				() =>
					new Promise<void>((resolve, reject) => {
						try {
							const request = this.#store.getKey("");
							request.addEventListener(
								"success",
								() => {
									clear();
									resolve();
								},
								{ once: true }
							);
							request.addEventListener(
								"error",
								() => {
									clear();
									reject(request.error);
								},
								{ once: true }
							);
						} catch (cause) {
							clear();
							reject(cause);
						}
					})
			);
			this.#futureCheck = pending;
			// Queued work can reject before request creation (e.g. release).
			void pending.then(clear, clear);
		}
		// Join each logical admission through its own fresh post-point guard,
		// not just the shared request. No completed point or authority survives.
		await this.#admit(async () => {
			await pending;
			this.assertOpen();
		});
	}

	/** A read's own end: a current check while the view is held, the transaction's completion once released. */
	async join(): Promise<void> {
		try {
			await this.check();
		} catch (cause) {
			if (!this.gone()) throw cause;
			await this.#terminal;
			if (this.#intentionalAbort) throw cause;
		}
	}

	release(abort = false): Promise<void> {
		this.#released = true;
		this.#running = false;
		this.#futureCheck = undefined;
		// A reader that only borrowed this view lost nothing: it runs on its own transaction.
		// The holder's own queued checks are refused.
		const released = new Error("NATIVE_READ_RESERVATION_RELEASED");
		for (const job of this.#queued.splice(0)) {
			if (job.released === undefined) job.reject(released);
			else job.released();
		}
		if (abort && !this.#ended) {
			this.#intentionalAbort = true;
			try {
				this.transaction.abort();
			} catch {
				/* original terminal owns outcome */
			}
		}
		return (this.#release ??= (async (): Promise<void> => {
			const [terminal] = await Promise.allSettled([this.#terminal, ...this.#operations]);
			if (terminal?.status === "rejected") throw terminal.reason;
		})());
	}
}

export const SHARED_ROOM_READ_RESERVATION_SYMBOL = Symbol.for("ts-drp.storage-browser.sharedRoomReadReservation");

export interface SharedRoomReadParticipant {
	readonly databaseName: string;
	readonly namespace: RoomNamespace;
	readonly originalAcquire: unknown;
	readonly ownerToken: object;
	readonly acquireShared: typeof acquireSharedRoomReadReservation;
	validateAndPrepare(objectId: string): void;
	wrapHandle(handle: NativeReadReservation): NativeReadReservation;
}

const sharedParticipantOwners = new WeakMap<object, NativeReadReservationOwner>();

/**
 * Attaches non-enumerable room-DB shared-read metadata to a genuine room-mode browser facade.
 * @param facade - Room-mode store facade object.
 * @param database - Underlying room-mode IDBDatabase connection.
 * @param namespace - Expected room namespace for this store.
 * @param hooks - Owner-specific input validation, cache clearing, and handle wrapping.
 */
export function attachSharedRoomReadParticipant(
	facade: object,
	database: IDBDatabase,
	namespace: RoomNamespace,
	hooks: Readonly<{
		originalAcquire: unknown;
		validateAndPrepare(objectId: string): void;
		wrapHandle(handle: NativeReadReservation): NativeReadReservation;
	}>
): void {
	const databaseName = roomConnectionDatabaseName(database);
	if (databaseName === undefined || roomConnectionNamespace(database) !== namespace) return;
	const reservationOwner = owners.get(database);
	if (reservationOwner === undefined) return;
	const ownerToken = Object.freeze(Object.create(null) as Record<never, never>);
	sharedParticipantOwners.set(ownerToken, reservationOwner);
	const participant: SharedRoomReadParticipant = Object.freeze({
		databaseName,
		namespace,
		originalAcquire: hooks.originalAcquire,
		ownerToken,
		acquireShared: acquireSharedRoomReadReservation,
		validateAndPrepare: hooks.validateAndPrepare,
		wrapHandle: hooks.wrapHandle,
	});
	Object.defineProperty(facade, SHARED_ROOM_READ_RESERVATION_SYMBOL, {
		configurable: false,
		enumerable: false,
		value: participant,
		writable: false,
	});
}

const roomOwnersByDatabase = new Map<string, Map<RoomNamespace, Set<NativeReadReservationOwner>>>();

interface SharedRoomConnectionEntry {
	database?: IDBDatabase;
	opening?: Promise<IDBDatabase>;
	readonly activeViews: Set<HeldReadView>;
	readonly validatedNamespaces: Set<RoomNamespace>;
	closed: boolean;
	closeWhenIdle: boolean;
}

const sharedRoomConnections = new Map<string, SharedRoomConnectionEntry>();

function closeSharedConnectionEntry(databaseName: string, entry: SharedRoomConnectionEntry): void {
	if (sharedRoomConnections.get(databaseName) === entry) sharedRoomConnections.delete(databaseName);
	entry.closeWhenIdle = true;
	if (!entry.closed && entry.database !== undefined && entry.activeViews.size === 0) {
		entry.closed = true;
		closeBrowserRoomConnection(entry.database);
	}
}

async function ensureEntryValidatedNamespaces(
	database: IDBDatabase,
	entry: SharedRoomConnectionEntry,
	namespaces: readonly RoomNamespace[]
): Promise<void> {
	const missing = namespaces.filter((ns) => !entry.validatedNamespaces.has(ns));
	if (missing.length === 0) return;
	await validateBrowserRoomNamespaces(database, missing);
	for (const ns of missing) entry.validatedNamespaces.add(ns);
}

async function acquireSharedRoomConnection(
	databaseName: string,
	namespaces: readonly RoomNamespace[]
): Promise<Readonly<{ database: IDBDatabase; entry: SharedRoomConnectionEntry }>> {
	if (!roomOwnersByDatabase.has(databaseName)) {
		const entry: SharedRoomConnectionEntry = {
			activeViews: new Set(),
			validatedNamespaces: new Set(namespaces),
			closed: false,
			closeWhenIdle: true,
		};
		const database = await openBrowserRoomOwnerConnection(databaseName, namespaces, () => {
			entry.closed = true;
			for (const view of entry.activeViews) void view.release(true).catch(() => undefined);
			if (entry.database !== undefined) closeBrowserRoomConnection(entry.database);
		});
		entry.database = database;
		if (entry.closed) {
			closeBrowserRoomConnection(database);
			throw new Error("STORE_CLOSED");
		}
		return { database, entry };
	}
	for (;;) {
		const existing = sharedRoomConnections.get(databaseName);
		if (existing !== undefined && !existing.closed && !existing.closeWhenIdle) {
			if (existing.database !== undefined) {
				await ensureEntryValidatedNamespaces(existing.database, existing, namespaces);
				if (existing.closed) throw new Error("STORE_CLOSED");
				return { database: existing.database, entry: existing };
			}
			if (existing.opening !== undefined) {
				const database = await existing.opening;
				if (!existing.closed && !existing.closeWhenIdle && sharedRoomConnections.get(databaseName) === existing) {
					await ensureEntryValidatedNamespaces(database, existing, namespaces);
					if (existing.closed) throw new Error("STORE_CLOSED");
					return { database, entry: existing };
				}
				continue;
			}
		}
		const entry: SharedRoomConnectionEntry = {
			activeViews: new Set(),
			validatedNamespaces: new Set(namespaces),
			closed: false,
			closeWhenIdle: false,
		};
		sharedRoomConnections.set(databaseName, entry);
		const opening = openBrowserRoomOwnerConnection(databaseName, namespaces, () => {
			entry.closed = true;
			if (sharedRoomConnections.get(databaseName) === entry) sharedRoomConnections.delete(databaseName);
			for (const view of entry.activeViews) void view.release(true).catch(() => undefined);
			if (entry.database !== undefined) closeBrowserRoomConnection(entry.database);
		});
		entry.opening = opening;
		try {
			const database = await opening;
			entry.opening = undefined;
			if (entry.closed) {
				closeBrowserRoomConnection(database);
				throw new Error("STORE_CLOSED");
			}
			entry.database = database;
			if (entry.closeWhenIdle || !roomOwnersByDatabase.has(databaseName)) {
				entry.closeWhenIdle = true;
				if (sharedRoomConnections.get(databaseName) === entry) sharedRoomConnections.delete(databaseName);
				return { database, entry };
			}
			return { database, entry };
		} catch (error) {
			entry.opening = undefined;
			if (sharedRoomConnections.get(databaseName) === entry) sharedRoomConnections.delete(databaseName);
			throw error;
		}
	}
}

function registerRoomOwner(
	database: IDBDatabase,
	owner: NativeReadReservationOwner
): Readonly<{ databaseName: string; namespace: RoomNamespace }> | undefined {
	const databaseName = roomConnectionDatabaseName(database);
	const namespace = roomConnectionNamespace(database);
	if (databaseName === undefined || namespace === undefined || namespace === "all") return undefined;
	let byNamespace = roomOwnersByDatabase.get(databaseName);
	if (byNamespace === undefined) {
		byNamespace = new Map();
		roomOwnersByDatabase.set(databaseName, byNamespace);
	}
	let set = byNamespace.get(namespace);
	if (set === undefined) {
		set = new Set();
		byNamespace.set(namespace, set);
	}
	set.add(owner);
	return Object.freeze({ databaseName, namespace });
}

function unregisterRoomOwner(
	registration: Readonly<{ databaseName: string; namespace: RoomNamespace }> | undefined,
	owner: NativeReadReservationOwner
): void {
	if (registration === undefined) return;
	const byNamespace = roomOwnersByDatabase.get(registration.databaseName);
	const set = byNamespace?.get(registration.namespace);
	if (set === undefined) return;
	set.delete(owner);
	if (set.size === 0) byNamespace?.delete(registration.namespace);
	if (byNamespace?.size === 0) {
		roomOwnersByDatabase.delete(registration.databaseName);
		const cached = sharedRoomConnections.get(registration.databaseName);
		if (cached !== undefined) closeSharedConnectionEntry(registration.databaseName, cached);
	}
}

export class NativeReadReservationOwner {
	readonly #database: IDBDatabase;
	readonly #roomRegistration: Readonly<{ databaseName: string; namespace: RoomNamespace }> | undefined;
	#held?: HeldReadView;
	#sharedView?: HeldReadView;
	#sharedOnClose?: () => Promise<void>;
	#reservingSharedToken?: object;
	#closed = false;

	constructor(database: IDBDatabase) {
		if (owners.has(database)) throw new Error("NATIVE_READ_RESERVATION_OWNER_EXISTS");
		this.#database = database;
		owners.set(database, this);
		this.#roomRegistration = registerRoomOwner(database, this);
	}

	/** @internal Reserves this owner before opening a shared room connection so conflicts fail fast. */
	reserveSharedSlot(token: object): void {
		if (this.#closed) throw new Error("STORE_CLOSED");
		if (this.#held !== undefined || this.#sharedView !== undefined || this.#reservingSharedToken !== undefined) {
			throw new Error("NATIVE_READ_RESERVATION_BUSY");
		}
		this.#reservingSharedToken = token;
	}

	/** @internal Releases a pending shared-reservation slot without attaching a view. */
	releaseSharedSlot(token: object): void {
		if (this.#reservingSharedToken === token) this.#reservingSharedToken = undefined;
	}

	/** @internal Attaches a shared room-DB HeldReadView covering this owner's namespace. */
	attachSharedView(view: HeldReadView, onClose?: () => Promise<void>, token?: object): void {
		if (this.#closed) throw new Error("STORE_CLOSED");
		if (this.#held !== undefined || this.#sharedView !== undefined) throw new Error("NATIVE_READ_RESERVATION_BUSY");
		this.#sharedView = view;
		this.#sharedOnClose = onClose;
		if (token === undefined || this.#reservingSharedToken === token) this.#reservingSharedToken = undefined;
	}

	/** @internal Detaches a previously attached shared room-DB HeldReadView. */
	detachSharedView(view: HeldReadView): void {
		if (this.#sharedView === view) {
			this.#sharedView = undefined;
			this.#sharedOnClose = undefined;
		}
	}

	async acquire(input: unknown): Promise<NativeReadReservation> {
		captureNativeReadReservationInput(input);
		if (this.#closed) throw new Error("STORE_CLOSED");
		if (this.#held !== undefined || this.#sharedView !== undefined || this.#reservingSharedToken !== undefined) {
			throw new Error("NATIVE_READ_RESERVATION_BUSY");
		}
		const held = new HeldReadView(this.#database);
		this.#held = held;
		try {
			await held.ready;
			held.assertOpen();
			if (this.#closed) throw new Error("STORE_CLOSED");
			return Object.freeze({ check: () => held.check(), release: () => this.#release(held) });
		} catch (primary) {
			try {
				await this.#release(held, true);
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "native read reservation acquisition failed", { cause: primary });
			}
			throw primary;
		}
	}

	#activeHeld(): HeldReadView | undefined {
		return this.#held ?? this.#sharedView;
	}

	/** The held view a read joins; none once its holder released it, even while it completes. */
	view(): IDBTransaction | undefined {
		const held = this.#activeHeld();
		if (held === undefined || held.gone()) return undefined;
		held.assertOpen();
		return held.transaction;
	}

	readTransaction(stores: string | string[]): IDBTransaction {
		if (this.#closed) throw new Error("STORE_CLOSED");
		return this.view() ?? this.#database.transaction(stores, "readonly");
	}

	needsReadTurn(): boolean {
		const held = this.#activeHeld();
		return held !== undefined && !held.gone() && held.needsTurn();
	}

	runRead<T>(operation: () => Promise<T>): Promise<T> {
		if (this.#closed) return Promise.reject(new Error("STORE_CLOSED"));
		const held = this.#activeHeld();
		if (held === undefined || held.gone()) return operation();
		// Re-entered after the release, `operation` finds no view and opens its own transaction.
		return held.run(operation, operation);
	}

	async #release(held: HeldReadView, abort = false): Promise<void> {
		try {
			await held.release(abort);
		} finally {
			if (this.#held === held) this.#held = undefined;
		}
	}

	close(): Promise<void> {
		this.#closed = true;
		const onSharedClose = this.#sharedOnClose;
		this.#sharedView = undefined;
		this.#sharedOnClose = undefined;
		this.#reservingSharedToken = undefined;
		unregisterRoomOwner(this.#roomRegistration, this);
		const heldRelease = this.#held === undefined ? Promise.resolve() : this.#release(this.#held, true);
		return onSharedClose === undefined
			? heldRelease
			: Promise.allSettled([heldRelease, onSharedClose()]).then((outcomes) => {
					const rejected = outcomes.find((item): item is PromiseRejectedResult => item.status === "rejected");
					if (rejected !== undefined) throw rejected.reason;
				});
	}
}

export interface SharedRoomReadReservation extends NativeReadReservation {
	readonly namespaces: readonly RoomNamespace[];
	/** Returns an isolated per-namespace handle bound to this single shared HeldReadView. */
	handle(namespace: RoomNamespace): NativeReadReservation;
}

/**
 * Acquires ONE shared room-DB `HeldReadView` spanning the requested room namespaces
 * (defaulting to all 5: `ahe`, `issuance`, `journal`, `signing`, `snapshot`) on a single
 * room connection. Every registered room owner in those namespaces routes its readonly
 * transactions onto this single view, cutting concurrent sentinel pumps up to 5x while
 * guaranteeing zero stale or torn cross-owner snapshots.
 * @param input - Room database name, objectId, and optional namespace subset.
 * @returns Shared reservation plus per-namespace handles; releases the underlying view
 * only once every active handle (or the shared reservation itself) has released.
 */
export async function acquireSharedRoomReadReservation(
	input: Readonly<{
		databaseName: string;
		objectId: string;
		namespaces?: readonly RoomNamespace[];
		ownerTokens?: ReadonlyMap<RoomNamespace, object>;
	}>
): Promise<SharedRoomReadReservation> {
	captureNativeReadReservationInput({ objectId: input.objectId });
	const namespaces: readonly RoomNamespace[] =
		input.namespaces === undefined ? ALL_ROOM_NAMESPACES : Object.freeze([...new Set(input.namespaces)]);
	if (namespaces.length === 0) throw new TypeError("INVALID_ARGUMENT");
	const stores = roomNamespacesStoreNames(namespaces);
	const resolveOwnersForNamespace = (namespace: RoomNamespace): NativeReadReservationOwner[] => {
		const token = input.ownerTokens?.get(namespace);
		if (token !== undefined) {
			const specific = sharedParticipantOwners.get(token);
			if (specific === undefined) throw new TypeError("INVALID_ARGUMENT");
			return [specific];
		}
		const registered = roomOwnersByDatabase.get(input.databaseName)?.get(namespace);
		return registered === undefined ? [] : [...registered];
	};
	const slotToken = Object.create(null) as object;
	const reservedOwners: NativeReadReservationOwner[] = [];
	const releaseReservedSlots = (): void => {
		for (const owner of reservedOwners.splice(0)) owner.releaseSharedSlot(slotToken);
	};
	try {
		for (const namespace of namespaces) {
			for (const owner of resolveOwnersForNamespace(namespace)) {
				owner.reserveSharedSlot(slotToken);
				reservedOwners.push(owner);
			}
		}
	} catch (error) {
		releaseReservedSlots();
		throw error;
	}
	let held: HeldReadView | undefined;
	let database: IDBDatabase;
	let connectionEntry: SharedRoomConnectionEntry | undefined;
	try {
		const acquired = await acquireSharedRoomConnection(input.databaseName, namespaces);
		database = acquired.database;
		connectionEntry = acquired.entry;
	} catch (error) {
		releaseReservedSlots();
		throw error;
	}
	const releaseConnection = (): void => {
		if (held !== undefined && connectionEntry !== undefined) {
			connectionEntry.activeViews.delete(held);
		}
		if (connectionEntry === undefined) {
			closeBrowserRoomConnection(database);
			return;
		}
		if (
			(connectionEntry.closeWhenIdle || !roomOwnersByDatabase.has(input.databaseName)) &&
			connectionEntry.activeViews.size === 0 &&
			!connectionEntry.closed
		) {
			closeSharedConnectionEntry(input.databaseName, connectionEntry);
		}
	};
	const attachedByNamespace = new Map<RoomNamespace, NativeReadReservationOwner[]>();
	const detachNamespace = (namespace: RoomNamespace): void => {
		const list = attachedByNamespace.get(namespace);
		if (list === undefined || held === undefined) return;
		for (const owner of list) owner.detachSharedView(held);
		attachedByNamespace.delete(namespace);
	};
	const detachAll = (): void => {
		releaseReservedSlots();
		for (const namespace of [...attachedByNamespace.keys()]) detachNamespace(namespace);
	};
	const activeNamespaces = new Set<RoomNamespace>(namespaces);
	let viewReleaseTask: Promise<void> | undefined;
	const releaseView = (abort = false): Promise<void> => {
		detachAll();
		activeNamespaces.clear();
		const target = held;
		if (target === undefined) {
			releaseConnection();
			return Promise.resolve();
		}
		return (viewReleaseTask ??= target.release(abort).finally(() => {
			releaseConnection();
		}));
	};
	try {
		held = new HeldReadView(database, stores);
		const createdHeld = held;
		connectionEntry?.activeViews.add(createdHeld);
		for (const namespace of namespaces) {
			const ownersForNamespace = resolveOwnersForNamespace(namespace);
			if (ownersForNamespace.length === 0) continue;
			const attached: NativeReadReservationOwner[] = [];
			attachedByNamespace.set(namespace, attached);
			for (const owner of ownersForNamespace) {
				const onOwnerClose = (): Promise<void> => {
					owner.detachSharedView(createdHeld);
					const list = attachedByNamespace.get(namespace);
					if (list !== undefined) {
						const idx = list.indexOf(owner);
						if (idx !== -1) list.splice(idx, 1);
						if (list.length > 0) return Promise.resolve();
						attachedByNamespace.delete(namespace);
					}
					activeNamespaces.delete(namespace);
					return activeNamespaces.size === 0 ? releaseView(true) : Promise.resolve();
				};
				owner.attachSharedView(createdHeld, onOwnerClose, slotToken);
				attached.push(owner);
			}
		}
		releaseReservedSlots();
		await held.ready;
		held.assertOpen();
		if (connectionEntry?.closed === true) throw new Error("STORE_CLOSED");
	} catch (primary) {
		detachAll();
		try {
			await held?.release(true);
		} catch (cleanup) {
			releaseConnection();
			throw new AggregateError([primary, cleanup], "shared room read reservation acquisition failed", {
				cause: primary,
			});
		}
		releaseConnection();
		throw primary;
	}
	const activeView = held;
	const handles = new Map<RoomNamespace, NativeReadReservation>();
	for (const namespace of namespaces) {
		let handleReleased = false;
		let handleReleaseTask: Promise<void> | undefined;
		handles.set(
			namespace,
			Object.freeze({
				check: async (): Promise<void> => {
					if (handleReleased || !activeNamespaces.has(namespace)) {
						throw new Error("NATIVE_READ_RESERVATION_RELEASED");
					}
					await activeView.check();
					if (handleReleased || !activeNamespaces.has(namespace)) {
						throw new Error("NATIVE_READ_RESERVATION_RELEASED");
					}
				},
				release: (): Promise<void> => {
					if (handleReleaseTask !== undefined) return handleReleaseTask;
					handleReleased = true;
					detachNamespace(namespace);
					activeNamespaces.delete(namespace);
					handleReleaseTask = activeNamespaces.size === 0 ? releaseView(false) : Promise.resolve();
					return handleReleaseTask;
				},
			})
		);
	}
	return Object.freeze({
		namespaces,
		check: async (): Promise<void> => {
			if (activeNamespaces.size === 0) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
			await activeView.check();
			if (activeNamespaces.size === 0) throw new Error("NATIVE_READ_RESERVATION_RELEASED");
		},
		release: (): Promise<void> => releaseView(false),
		handle: (namespace: RoomNamespace): NativeReadReservation => {
			const selected = handles.get(namespace);
			if (selected === undefined) throw new TypeError("INVALID_ARGUMENT");
			return selected;
		},
	});
}

/**
 * Slice 14a executor: one strict read-write transaction at a time over every store
 * of a ready room database. The transaction is kept open across non-IndexedDB work
 * by the same native sentinel turn as a held read view, so owner code can run its
 * existing checks and writes in several turns. It commits whole or not at all: any
 * failed operation, abort or version change discards every write since the last
 * checkpoint, and a commit after a failure is refused.
 */
export interface RoomRetirementSession {
	/** Runs an owner operation on a native turn of the current transaction, opening one if none is open. */
	run<T>(operation: (transaction: IDBTransaction) => Promise<T>): Promise<T>;
	/** Ends the current transaction and waits for its strict commit; a later run opens a new one. */
	checkpoint(): Promise<void>;
	/** Commits the current transaction and ends the session. */
	commit(): Promise<void>;
	/** Discards every write since the last checkpoint and ends the session. */
	abort(cause?: unknown): Promise<void>;
}

class HeldWriteTransaction {
	readonly transaction: IDBTransaction;
	readonly ready: Promise<void>;
	readonly #terminal: Promise<void>;
	readonly #store: IDBObjectStore;
	#running = true;
	#inTurn = false;
	#ended = false;
	#intentionalAbort = false;
	#failed = false;
	#failure: unknown;
	readonly #queued: Array<{ start(): void; reject(cause: unknown): void }> = [];
	readonly #operations = new Set<Promise<unknown>>();

	constructor(database: IDBDatabase) {
		this.transaction = database.transaction([...database.objectStoreNames], "readwrite", { durability: "strict" });
		this.#terminal = new Promise<void>((resolve, reject) => {
			this.transaction.addEventListener(
				"complete",
				() => {
					this.#ended = true;
					this.#rejectQueued(new Error("RETENTION_SESSION_ENDED"));
					if (this.#failed) reject(this.#failure);
					else resolve();
				},
				{ once: true }
			);
			this.transaction.addEventListener(
				"abort",
				() => {
					this.#ended = true;
					const cause = this.#failed
						? this.#failure
						: (this.transaction.error ?? new Error("RETENTION_SESSION_ABORTED"));
					this.#rejectQueued(cause);
					if (this.#intentionalAbort && !this.#failed) resolve();
					else reject(cause);
				},
				{ once: true }
			);
		});
		void this.#terminal.catch(() => undefined);
		if (this.transaction.durability !== "strict") {
			this.#fail(new Error("RETENTION_DURABILITY"));
			this.#intentionalAbort = true;
			this.transaction.abort();
			this.#store = undefined as unknown as IDBObjectStore;
			this.ready = Promise.reject(this.#failure);
			void this.ready.catch(() => undefined);
			return;
		}
		this.#store = this.transaction.objectStore("room:layout");
		this.ready = new Promise<void>((resolve, reject) => this.#pump(resolve, reject));
		void this.ready.catch(() => undefined);
	}

	#fail(cause: unknown): void {
		if (this.#failed) return;
		this.#failed = true;
		this.#failure = cause;
		this.#running = false;
		this.#rejectQueued(cause);
	}

	#rejectQueued(cause: unknown): void {
		for (const job of this.#queued.splice(0)) job.reject(cause);
	}

	#pump(resolve?: () => void, reject?: (cause: unknown) => void): void {
		try {
			const request = this.#store.getKey("");
			request.addEventListener(
				"success",
				() => {
					this.#inTurn = true;
					try {
						for (const job of this.#queued.splice(0)) job.start();
					} finally {
						this.#inTurn = false;
					}
					// Queue the next sentinel behind the real work admitted on this turn.
					if (this.#running) this.#pump();
					resolve?.();
				},
				{ once: true }
			);
			request.addEventListener(
				"error",
				() => {
					const cause = request.error ?? new Error("RETENTION_SESSION_FAILED");
					if (!this.#intentionalAbort) this.#fail(cause);
					reject?.(cause);
				},
				{ once: true }
			);
		} catch (cause) {
			this.#fail(cause);
			reject?.(cause);
		}
	}

	#assertOpen(): void {
		if (this.#failed) throw this.#failure;
		if (this.#ended || !this.#running) throw new Error("RETENTION_SESSION_ENDED");
	}

	#admit<T>(operation: (transaction: IDBTransaction) => Promise<T>): Promise<T> {
		let pending: Promise<T>;
		try {
			pending = operation(this.transaction);
		} catch (cause) {
			pending = Promise.reject(cause);
		}
		this.#operations.add(pending);
		void pending.then(
			() => this.#operations.delete(pending),
			(cause: unknown) => {
				this.#operations.delete(pending);
				// An owner refusal or substrate failure inside the session fails all of it.
				this.#fail(cause);
				if (!this.#ended) {
					this.#intentionalAbort = false;
					try {
						this.transaction.abort();
					} catch {
						/* Already terminal; the terminal event owns the outcome. */
					}
				}
			}
		);
		return pending;
	}

	run<T>(operation: (transaction: IDBTransaction) => Promise<T>): Promise<T> {
		try {
			this.#assertOpen();
		} catch (cause) {
			return Promise.reject(cause);
		}
		if (this.#inTurn) return this.#admit(operation);
		return new Promise<T>((resolve, reject) => {
			this.#queued.push({
				reject,
				start: () => {
					void this.#admit(operation).then(resolve, reject);
				},
			});
		});
	}

	/** Stops the sentinel and waits for the strict commit of every admitted write. */
	async commit(): Promise<void> {
		this.#running = false;
		await Promise.allSettled([...this.#operations]);
		if (this.#failed) {
			await this.abort();
			throw this.#failure;
		}
		await this.#terminal;
	}

	abort(): Promise<void> {
		this.#running = false;
		this.#rejectQueued(new Error("RETENTION_SESSION_ABORTED"));
		if (!this.#ended) {
			this.#intentionalAbort = true;
			try {
				this.transaction.abort();
			} catch {
				/* Already terminal. */
			}
		}
		return this.#terminal.catch(() => undefined);
	}
}

/**
 * Opens one retirement session on its own connection to a ready room database.
 * @param input - Exact room database identity.
 * @returns The session; it never creates or upgrades the database.
 */
export async function openRoomRetirementSession(
	input: Readonly<{ databaseName: string }>
): Promise<RoomRetirementSession> {
	let current: HeldWriteTransaction | undefined;
	let ended = false,
		failure: unknown;
	const database = await openBrowserRoomOwnerConnection(input.databaseName, "all", () => {
		// A version change ends the session; uncommitted writes are discarded natively.
		failure ??= new Error("RETENTION_SESSION_VERSION_CHANGE");
		void current?.abort();
		closeBrowserRoomConnection(database);
	});
	const finish = (): void => {
		ended = true;
		current = undefined;
		closeBrowserRoomConnection(database);
	};
	const held = (): HeldWriteTransaction => {
		if (ended) throw failure ?? new Error("RETENTION_SESSION_ENDED");
		return (current ??= new HeldWriteTransaction(database));
	};
	const session: RoomRetirementSession = Object.freeze({
		run: async <T>(operation: (transaction: IDBTransaction) => Promise<T>): Promise<T> => {
			const transaction = held();
			await transaction.ready;
			return transaction.run(operation);
		},
		checkpoint: async (): Promise<void> => {
			if (ended) throw failure ?? new Error("RETENTION_SESSION_ENDED");
			const transaction = current;
			current = undefined;
			if (transaction === undefined) return;
			try {
				await transaction.commit();
			} catch (cause) {
				failure ??= cause;
				finish();
				throw cause;
			}
		},
		commit: async (): Promise<void> => {
			if (ended) throw failure ?? new Error("RETENTION_SESSION_ENDED");
			const transaction = current;
			try {
				await transaction?.commit();
			} catch (cause) {
				failure ??= cause;
				throw cause;
			} finally {
				finish();
			}
		},
		abort: async (cause?: unknown): Promise<void> => {
			if (ended) return;
			failure ??= cause ?? new Error("RETENTION_SESSION_ABORTED");
			const transaction = current;
			try {
				await transaction?.abort();
			} finally {
				finish();
			}
		},
	});
	return session;
}
