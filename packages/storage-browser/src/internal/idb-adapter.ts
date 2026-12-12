import { canonicalValuesEqual } from "@ts-drp/canonical/exact";
import {
	type ActiveGenerationSnapshot,
	type AheBoundedReadAcquisition,
	type AheBoundedReadInput,
	type AheBoundedRecoveryRoleRead,
	type AheBoundedRecoveryRoleReadInput,
	type AheBoundedRecoveryRoleStore,
	type AheRetirementAdmissionImage,
	type AheRetirementControl,
	type AheRetirementControlRead,
	aheRetirementGenerationBindingMatches,
	aheRetirementNativeCommands,
	type AheRetirementNativeMutation,
	aheRetirementReclamationMatches,
	type BlobDigest,
	type BlobExistencePort,
	createAheRetirementControlRead,
	decodeAheRetirementControl,
	decodeGenerationRecordV1,
	decodeHeadRecordV1,
	encodeAheRetirementControl,
	type ExpectedHead,
	type GenerationId,
	type GenerationPage,
	type GenerationPageCursor,
	type GenerationRecord,
	type GenerationRef,
	parseBlobDigest,
	parseStorageObjectId,
	type PresentHead,
	type StorageObjectId,
	type StoreCapabilities,
	type StoreResult,
} from "@ts-drp/storage";
import {
	boundedActiveReadSteps,
	boundedHeadSteps,
	BoundedReadBudgetError,
	BoundedReadNativeFacts,
	type BoundedReadRequest,
	boundedRecoveryRoleReadSteps,
	classifyPersistedState,
	createBoundedReadAcquisition,
	createBoundedRecoveryRoleRead,
	evaluateStorageAdapterCommand,
	isBoundedReadCorruption,
	PersistedStorageError,
	prepareBoundedRead,
	prepareBoundedRecoveryRoleRead,
	type PreparedStorageAdapterCommand,
	prepareStorageAdapterCommand,
	storageAdapterClosureVerifier,
	type StorageAdapterCommand,
	type StorageAdapterEvaluation,
	type StorageAdapterFact,
	type StorageAdapterWrite,
} from "@ts-drp/storage/adapter";

import { applyBrowserBoundedAheReclamation, registerBrowserAheReclamationMaintenance } from "./ahe-reclamation.js";
import {
	attachSharedRoomReadParticipant,
	captureNativeReadReservationInput,
	isNativeReadReservationTransaction,
	nativeReadonlyTransaction,
	nativeReadReservationCheck,
	NativeReadReservationOwner,
	type NativeReadReservationPort,
	nativeReadReservationTransaction,
	needsNativeReadReservationTurn,
	type RoomRetirementSession,
	runNativeReservedRead,
} from "./native-read-reservation.js";
import {
	admitBrowserRetirementControl,
	advanceBrowserRetirementControl,
	BrowserBoundedReadPrefetch,
	browserRetirementControlBirth,
	disableSameTransactionBlobCache,
	enableSameTransactionBlobCache,
	loadBrowserBoundedReadRequest,
	readBrowserRetirementControl,
	recordSameTransactionBlob,
	writeBrowserRetirementControl,
} from "./retirement-control.js";
import {
	browserAheControlStores,
	openBrowserRoomOwnerConnection,
	openPhase2dInternalDatabase,
	PHASE_2D_BLOBS_STORE,
	PHASE_2D_GENERATIONS_STORE,
	PHASE_2D_OBJECTS_STORE,
	PHASE_2D_PROMOTIONS_STORE,
	roomStoreName,
	roomStoreNames,
} from "./schema-idb.js";

export interface BrowserAheDurableStoreOptions {
	readonly databaseName: string;
}

const AHE_STAGED_GENERATION_BATCH_SYMBOL = Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch");

interface BrowserAheStagedGenerationBatchInput {
	readonly objectId: StorageObjectId;
	readonly generationId: GenerationId;
	readonly baseExpectedHead?: ExpectedHead;
	readonly closure?: readonly GenerationRef[];
	readonly blobs: readonly Readonly<{
		readonly digest: BlobDigest;
		readonly bytes: Uint8Array;
	}>[];
	readonly promotedDigests: readonly BlobDigest[];
}

interface BrowserAheStagedGenerationBatchSuccess {
	readonly generation: GenerationRecord;
	readonly stepResults: readonly StoreResult<unknown>[];
}

type BrowserAheStagedGenerationBatchResult =
	| Readonly<{ ok: true; value: BrowserAheStagedGenerationBatchSuccess }>
	| (Extract<StoreResult<never>, { ok: false }> &
			Readonly<{
				failedStepKind?: "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration";
				failedStepIndex?: number;
			}>);

export type BrowserAheDurableStore = AheBoundedRecoveryRoleStore & BlobExistencePort & NativeReadReservationPort;

type Phase2dMutationOperation = Exclude<StorageAdapterCommand["kind"], "getBlob" | "readGenerationPage" | "readHead">;

type TransactionOutcome = Readonly<{ ok: true }> | Readonly<{ cause: unknown; ok: false }>;
type AheRetirementControlCompare = Readonly<{
	bytes: Uint8Array;
	head: string;
	imageDigest: string;
	next: AheRetirementControl;
	mutation?: AheRetirementNativeMutation;
}>;
type AheRetirementControlState = { postimage?: string; nextControl?: AheRetirementControl };

type HeldAheRetirementAdmissionImage = Readonly<{
	transaction: IDBTransaction;
	objectId: StorageObjectId;
	controlBytes: Uint8Array | null;
	head: ExpectedHead;
	imageDigest: string;
	metadataBytes: number;
}>;

type HeadFact = Extract<StorageAdapterFact, { kind: "head" }>;

type TransactionHeadObservation = Readonly<{
	fact: HeadFact;
	head: ExpectedHead;
}>;

type TransactionHeadObservationResult =
	| Readonly<{ ok: true; value: TransactionHeadObservation }>
	| Readonly<{ ok: false; reason: PersistedStorageError["reason"] }>;

const STRICT_CAPABILITIES: Readonly<StoreCapabilities> = Object.freeze({
	durability: "strict",
	signingEligibility: "backend-capability-required",
});

const OPERATION_STORES = Object.freeze({
	beginGeneration: Object.freeze([PHASE_2D_GENERATIONS_STORE, PHASE_2D_OBJECTS_STORE]),
	completeGeneration: Object.freeze([
		PHASE_2D_BLOBS_STORE,
		PHASE_2D_GENERATIONS_STORE,
		PHASE_2D_OBJECTS_STORE,
		PHASE_2D_PROMOTIONS_STORE,
	]),
	discardGeneration: Object.freeze([PHASE_2D_GENERATIONS_STORE, PHASE_2D_OBJECTS_STORE]),
	getBlob: Object.freeze([PHASE_2D_BLOBS_STORE]),
	promoteReference: Object.freeze([
		PHASE_2D_OBJECTS_STORE,
		PHASE_2D_GENERATIONS_STORE,
		PHASE_2D_BLOBS_STORE,
		PHASE_2D_PROMOTIONS_STORE,
	]),
	putCachedBlob: Object.freeze([PHASE_2D_BLOBS_STORE, PHASE_2D_GENERATIONS_STORE, PHASE_2D_OBJECTS_STORE]),
	readGenerationPage: Object.freeze([PHASE_2D_GENERATIONS_STORE]),
	readHead: Object.freeze([PHASE_2D_OBJECTS_STORE]),
	swapHead: Object.freeze([
		PHASE_2D_BLOBS_STORE,
		PHASE_2D_GENERATIONS_STORE,
		PHASE_2D_OBJECTS_STORE,
		PHASE_2D_PROMOTIONS_STORE,
	]),
} satisfies Readonly<Record<StorageAdapterCommand["kind"], readonly string[]>>);

class StrictDurabilityCapabilityError extends Error {
	public readonly code = "NON_STRICT_DURABILITY";

	public constructor() {
		super("strict IndexedDB durability is required");
		this.name = "StrictDurabilityCapabilityError";
	}
}

class IdbAdapterLifecycle {
	private activeOperations = 0;
	private closePromise: Promise<void> | undefined;
	private connection: IDBDatabase | undefined;
	private readReservations: NativeReadReservationOwner | undefined;
	private poisoned = false;
	private recoveryActive = false;
	private readonly recoveryWaiters: Array<(release: () => void) => void> = [];
	private resolveClose: (() => void) | undefined;
	private readonly invalidators = new Set<() => void>();

	public onInvalidation(invalidator: () => void): void {
		this.invalidators.add(invalidator);
	}

	public attach(database: IDBDatabase): void {
		if (this.closePromise !== undefined) {
			database.close();
			return;
		}
		if (this.connection !== undefined) throw new Error("IndexedDB lifecycle already attached");
		this.connection = database;
		this.readReservations = new NativeReadReservationOwner(database);
	}

	public acquireNativeReadReservation(input: {
		readonly objectId: string;
	}): ReturnType<NativeReadReservationOwner["acquire"]> {
		if (this.connection === undefined || this.readReservations === undefined) throw new Error("STORE_CLOSED");
		if (this.poisoned) throw new Error("STORE_POISONED");
		return this.readReservations.acquire(input);
	}

	public assertAvailableForSharedRead(): void {
		if (this.connection === undefined || this.readReservations === undefined) throw new Error("STORE_CLOSED");
		if (this.poisoned) throw new Error("STORE_POISONED");
	}

	public startOperation(): IDBDatabase | undefined {
		const database = this.connection;
		if (database === undefined) return undefined;
		this.activeOperations += 1;
		return database;
	}

	public isPoisoned(): boolean {
		return this.poisoned;
	}

	public isClosed(): boolean {
		return this.connection === undefined;
	}

	public acquireRecoveryTurn(): (() => void) | Promise<() => void> {
		if (!this.recoveryActive) {
			this.recoveryActive = true;
			return () => this.releaseRecoveryTurn();
		}
		return new Promise((resolve) => this.recoveryWaiters.push(resolve));
	}

	public latchPoison(reason: PersistedStorageError["reason"]): StoreResult<never> {
		if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
		this.poisoned = true;
		return { ok: false, reason };
	}

	public finishOperation(): void {
		this.activeOperations -= 1;
		this.resolveIfQuiescent();
	}

	public close(): Promise<void> {
		if (this.closePromise !== undefined) return this.closePromise;
		for (const invalidate of this.invalidators) invalidate();
		const operationsJoined = new Promise<void>((resolve) => {
			this.resolveClose = resolve;
		});
		this.closePromise = Promise.all([operationsJoined, this.readReservations?.close()]).then(() => undefined);
		const database = this.connection;
		if (database !== undefined) {
			this.connection = undefined;
			database.close();
		}
		this.resolveIfQuiescent();
		return this.closePromise;
	}

	private resolveIfQuiescent(): void {
		if (this.connection !== undefined || this.activeOperations !== 0) return;
		const resolve = this.resolveClose;
		this.resolveClose = undefined;
		if (resolve !== undefined) queueMicrotask(resolve);
	}

	private releaseRecoveryTurn(): void {
		const next = this.recoveryWaiters.shift();
		if (next === undefined) {
			this.recoveryActive = false;
			return;
		}
		next(() => this.releaseRecoveryTurn());
	}
}

class PoisonedOperationError extends Error {
	public constructor() {
		super("operation observed a poisoned store");
		this.name = "PoisonedOperationError";
	}
}

class IdbAheDurableStore implements BrowserAheDurableStore {
	public readonly capabilities = STRICT_CAPABILITIES;
	private readonly recoveryCertificates = new Map<StorageObjectId, string>();
	#heldRetirementImage?: HeldAheRetirementAdmissionImage;
	#heldBoundedReadFacts?: BoundedReadNativeFacts;

	public constructor(private readonly lifecycle: IdbAdapterLifecycle) {
		Object.defineProperty(this, AHE_STAGED_GENERATION_BATCH_SYMBOL, {
			value: (input: BrowserAheStagedGenerationBatchInput) => this.commitStagedGenerationBatch(input),
			enumerable: false,
			configurable: false,
			writable: false,
		});
		lifecycle.onInvalidation(() => {
			this.recoveryCertificates.clear();
			this.#heldRetirementImage = undefined;
			this.#heldBoundedReadFacts = undefined;
		});
	}

	public readHead(objectId: StorageObjectId): Promise<StoreResult<ExpectedHead>> {
		return this.run(commandWithKind("readHead", { objectId })) as Promise<StoreResult<ExpectedHead>>;
	}

	public async readRetirementControl(objectId: StorageObjectId): Promise<StoreResult<AheRetirementControl | null>> {
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) return prepared;
		const database = this.lifecycle.startOperation();
		if (!database) return { ok: false, reason: "STORE_CLOSED" };
		if (needsNativeReadReservationTurn(database)) {
			try {
				return await runNativeReservedRead(database, () => this.readRetirementControl(objectId));
			} catch (cause) {
				if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
				return substrateFailure(cause);
			} finally {
				this.lifecycle.finishOperation();
			}
		}
		let tx: IDBTransaction | undefined, done: Promise<TransactionOutcome> | undefined;
		try {
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			tx = nativeReadonlyTransaction(database, browserAheControlStores(database));
			done = transactionOutcome(tx);
			const value = await readBrowserRetirementControl(tx, objectId),
				joined = await joinTransactionOutcome(tx, done);
			return joined.ok ? { ok: true, value } : substrateFailure(joined.cause);
		} catch (cause) {
			if (tx) abortIfActive(tx);
			if (done && tx) await joinTransactionOutcome(tx, done);
			return substrateFailure(cause);
		} finally {
			this.lifecycle.finishOperation();
		}
	}

	public async acquireNativeReadReservation(input: {
		readonly objectId: string;
	}): ReturnType<NativeReadReservationOwner["acquire"]> {
		const objectId = captureNativeReadReservationInput(input);
		if (!parseStorageObjectId(objectId).ok) throw new TypeError("INVALID_ARGUMENT");
		this.#heldRetirementImage = undefined;
		this.#heldBoundedReadFacts = undefined;
		const original = await this.lifecycle.acquireNativeReadReservation({ objectId });
		return Object.freeze({
			check: () => original.check(),
			release: () => {
				// Revoke reuse immediately, before joining any admitted native work.
				this.#heldRetirementImage = undefined;
				this.#heldBoundedReadFacts = undefined;
				return original.release();
			},
		});
	}

	public attachRoomSharedReadParticipant(database: IDBDatabase): void {
		attachSharedRoomReadParticipant(this, database, "ahe", {
			originalAcquire: this.acquireNativeReadReservation,
			validateAndPrepare: (objectId: string): void => {
				if (!parseStorageObjectId(objectId).ok) throw new TypeError("INVALID_ARGUMENT");
				this.lifecycle.assertAvailableForSharedRead();
				this.#heldRetirementImage = undefined;
				this.#heldBoundedReadFacts = undefined;
			},
			wrapHandle: (handle) =>
				Object.freeze({
					check: async () => {
						this.lifecycle.assertAvailableForSharedRead();
						await handle.check();
						this.lifecycle.assertAvailableForSharedRead();
					},
					release: () => {
						this.#heldRetirementImage = undefined;
						this.#heldBoundedReadFacts = undefined;
						return handle.release();
					},
				}),
		});
	}

	private detachedHeldRetirementImage(
		image: HeldAheRetirementAdmissionImage
	): StoreResult<AheRetirementAdmissionImage> {
		const control = image.controlBytes === null ? null : decodeAheRetirementControl(image.controlBytes);
		if (control !== null && !control.ok) return control;
		return {
			ok: true,
			value: Object.freeze({
				control: control?.value ?? null,
				head: Object.freeze({ ...image.head }),
				imageDigest: image.imageDigest,
				metadataBytes: image.metadataBytes,
			}),
		};
	}

	public readRetirementImage(
		objectId: StorageObjectId
	): Promise<StoreResult<Pick<AheRetirementControlRead, "control" | "head" | "imageDigest" | "metadataBytes">>> {
		return this.readRetirementImagePoint(objectId, false);
	}

	public readRetirementAdmissionImage(objectId: StorageObjectId): Promise<StoreResult<AheRetirementAdmissionImage>> {
		return this.readRetirementImagePoint(objectId, true);
	}

	private readRetirementImagePoint(
		objectId: StorageObjectId,
		allowAbsent: false
	): Promise<StoreResult<Pick<AheRetirementControlRead, "control" | "head" | "imageDigest" | "metadataBytes">>>;
	private readRetirementImagePoint(
		objectId: StorageObjectId,
		allowAbsent: true,
		poisonFailures?: boolean
	): Promise<StoreResult<AheRetirementAdmissionImage>>;
	private async readRetirementImagePoint(
		objectId: StorageObjectId,
		allowAbsent: boolean,
		poisonFailures = false
	): Promise<StoreResult<AheRetirementAdmissionImage>> {
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) return prepared;
		const database = this.lifecycle.startOperation();
		if (!database) return { ok: false, reason: "STORE_CLOSED" };
		if (needsNativeReadReservationTurn(database)) {
			try {
				return await runNativeReservedRead(database, () =>
					allowAbsent
						? this.readRetirementImagePoint(objectId, true, poisonFailures)
						: this.readRetirementImage(objectId)
				);
			} catch (cause) {
				return substrateFailure(cause);
			} finally {
				this.lifecycle.finishOperation();
			}
		}
		let tx: IDBTransaction | undefined, done: Promise<TransactionOutcome> | undefined;
		try {
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			tx = nativeReadonlyTransaction(database, browserAheControlStores(database));
			done = transactionOutcome(tx);
			if (isNativeReadReservationTransaction(tx)) {
				await nativeReadReservationCheck(tx);
				const prior = this.#heldRetirementImage;
				if (prior?.transaction === tx && prior.objectId === objectId) {
					const joined = await joinTransactionOutcome(tx, done);
					if (!joined.ok) return substrateFailure(joined.cause);
					if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
					if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
					if (nativeReadReservationTransaction(database) !== tx) throw new Error("NATIVE_READ_RESERVATION_LOST");
					if (!allowAbsent && prior.controlBytes === null) return { ok: false, reason: "INVALID_ARGUMENT" };
					return this.detachedHeldRetirementImage(prior);
				}
			} else this.#heldRetirementImage = undefined;
			const control = await readBrowserRetirementControl(tx, objectId);
			if (control === null && !allowAbsent) {
				const joined = await joinTransactionOutcome(tx, done);
				return joined.ok ? { ok: false, reason: "INVALID_ARGUMENT" } : substrateFailure(joined.cause);
			}
			const retained = this.#heldBoundedReadFacts;
			const facts =
				isNativeReadReservationTransaction(tx) && retained?.matches(this, tx, objectId) ? retained : undefined;
			if (facts === undefined) this.#heldBoundedReadFacts = undefined;
			const bytes = control === null ? null : encodeAheRetirementControl(control),
				head = await this.requiredHeadObservation(tx, objectId),
				image = await admitBrowserRetirementControl(tx, objectId, bytes, facts),
				joined = await joinTransactionOutcome(tx, done);
			if (!joined.ok) return substrateFailure(joined.cause);
			if (!image.ok) {
				if (poisonFailures) this.latchControlFailure(image);
				return image;
			}
			if (isNativeReadReservationTransaction(tx)) {
				if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
				if (nativeReadReservationTransaction(database) !== tx) throw new Error("NATIVE_READ_RESERVATION_LOST");
				const admitted = Object.freeze({
					transaction: tx,
					objectId,
					controlBytes: bytes,
					head: Object.freeze({ ...head.head }),
					imageDigest: image.value.imageDigest,
					metadataBytes: bytes?.byteLength ?? 0,
				});
				this.#heldRetirementImage = admitted;
				return this.detachedHeldRetirementImage(admitted);
			}
			return {
				ok: true,
				value: Object.freeze({
					control,
					head: head.head,
					imageDigest: image.value.imageDigest,
					metadataBytes: bytes?.byteLength ?? 0,
				}),
			};
		} catch (cause) {
			if (tx) abortIfActive(tx);
			if (done && tx) await joinTransactionOutcome(tx, done);
			if (poisonFailures && cause instanceof BoundedReadBudgetError)
				return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (poisonFailures && cause instanceof PersistedStorageError) return this.lifecycle.latchPoison(cause.reason);
			return substrateFailure(cause);
		} finally {
			this.lifecycle.finishOperation();
		}
	}

	/** Existing metadata is observed by the original complete RO owner. Only
	 * missing-metadata birth and the returned one-use mutation enter strict RW.
	 * No RO result grants mutation authority: runControl rechecks exact control,
	 * head and the full native image in its own fresh RW before every effect. */
	public async acquireRetirementControl(objectId: StorageObjectId): Promise<StoreResult<AheRetirementControlRead>> {
		const observed = await this.readRetirementImagePoint(objectId, true, true);
		if (!observed.ok) return observed;
		const { control, head, imageDigest } = observed.value;
		// This RO has completed/joined. The original birth path independently
		// rereads absence, admits the whole current image and writes strict RW;
		// concurrent birth is therefore observed, never overwritten from this RO.
		if (control === null) return this.runControl(objectId, undefined, true);
		if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
		if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
		const bytes = encodeAheRetirementControl(control);
		return {
			ok: true,
			value: createAheRetirementControlRead(
				control,
				head,
				imageDigest,
				(next, mutation) =>
					this.runControl(objectId, {
						bytes,
						head: headFingerprint(head),
						imageDigest,
						next,
						...(mutation ? { mutation } : {}),
					}),
				this
			),
		};
	}

	private runControl(
		objectId: StorageObjectId,
		compare?: undefined,
		skipReadonlyProbe?: boolean
	): Promise<StoreResult<AheRetirementControlRead>>;
	private runControl(
		objectId: StorageObjectId,
		compare: AheRetirementControlCompare
	): Promise<StoreResult<AheRetirementControl>>;
	private async runControl(
		objectId: StorageObjectId,
		compare?: AheRetirementControlCompare,
		skipReadonlyProbe = false
	): Promise<StoreResult<AheRetirementControlRead | AheRetirementControl>> {
		const database = this.lifecycle.startOperation();
		if (database === undefined) return { ok: false, reason: "STORE_CLOSED" };
		const turn = this.lifecycle.acquireRecoveryTurn();
		const releaseTurn = typeof turn === "function" ? turn : await turn;
		let transaction: IDBTransaction | undefined;
		let completion: Promise<TransactionOutcome> | undefined;
		const state: AheRetirementControlState = {};
		try {
			if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			if (compare === undefined && !skipReadonlyProbe) {
				// Pure observation of an already-born control writes nothing; avoid taking a
				// strict readwrite transaction/lock unless pristine control birth is required.
				transaction = database.transaction(browserAheControlStores(database), "readonly");
				completion = transactionOutcome(transaction);
				const current = await readBrowserRetirementControl(transaction, objectId);
				if (current !== null) {
					const observed = await this.requiredHeadObservation(transaction, objectId);
					const bytes = encodeAheRetirementControl(current);
					const admitted = await admitBrowserRetirementControl(transaction, objectId, bytes);
					if (!admitted.ok) {
						abortIfActive(transaction);
						await joinTransactionOutcome(transaction, completion);
						this.latchControlFailure(admitted);
						return admitted;
					}
					const outcome = await joinTransactionOutcome(transaction, completion);
					if (!outcome.ok) return substrateFailure(outcome.cause);
					return {
						ok: true,
						value: createAheRetirementControlRead(
							current,
							observed.head,
							admitted.value.imageDigest,
							(next, mutation) =>
								this.runControl(objectId, {
									bytes,
									head: headFingerprint(observed.head),
									imageDigest: admitted.value.imageDigest,
									next,
									...(mutation ? { mutation } : {}),
								}),
							this
						),
					};
				}
				const readOutcome = await joinTransactionOutcome(transaction, completion);
				transaction = undefined;
				completion = undefined;
				if (!readOutcome.ok) return substrateFailure(readOutcome.cause);
				if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			}
			transaction = database.transaction(browserAheControlStores(database), "readwrite", { durability: "strict" });
			completion = transactionOutcome(transaction);
			if (transaction.durability !== "strict") throw new StrictDurabilityCapabilityError();
			const body = await this.controlBody(transaction, objectId, compare, state);
			if (!body.ok) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				if (body.latch) this.latchControlFailure(body.refusal);
				return body.refusal;
			}
			const outcome = await joinTransactionOutcome(transaction, completion);
			if (compare !== undefined && state.postimage !== undefined) {
				const readback = await this.readControlPostimage(database, body.control, state.postimage);
				if (readback.ok) return readback;
				if (!outcome.ok) return substrateFailure(outcome.cause);
				return readback;
			}
			if (!outcome.ok) return substrateFailure(outcome.cause);
			return {
				ok: true,
				value: createAheRetirementControlRead(
					body.control,
					body.head,
					body.imageDigest,
					(next, mutation) =>
						this.runControl(objectId, {
							bytes: body.bytes,
							head: headFingerprint(body.head),
							imageDigest: body.imageDigest,
							next,
							...(mutation ? { mutation } : {}),
						}),
					this
				),
			};
		} catch (cause) {
			if (transaction !== undefined) abortIfActive(transaction);
			if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
			if (state.nextControl && state.postimage !== undefined) {
				const readback = await this.readControlPostimage(database, state.nextControl, state.postimage);
				if (readback.ok) return readback;
			}
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) return this.lifecycle.latchPoison(cause.reason);
			return substrateFailure(cause);
		} finally {
			releaseTurn();
			this.lifecycle.finishOperation();
		}
	}

	/**
	 * The original retirement-control CAS body, run inside the caller's strict
	 * read-write transaction: exact control, head and whole-image currency, the
	 * optional native mutation with its postimage census, and the control write.
	 * A refusal is returned before the caller aborts its transaction.
	 * @param transaction - The caller's strict read-write transaction.
	 * @param objectId - Exact object address.
	 * @param compare - The one-use mutation, absent for observation and birth.
	 * @param state - Postimage evidence for the caller's ambiguous-outcome readback.
	 * @returns The written or observed control, or the original refusal.
	 */
	private async controlBody(
		transaction: IDBTransaction,
		objectId: StorageObjectId,
		compare: AheRetirementControlCompare | undefined,
		state: AheRetirementControlState
	): Promise<
		| Readonly<{ ok: false; refusal: StoreResult<never>; latch: boolean }>
		| Readonly<{
				ok: true;
				control: AheRetirementControl;
				bytes: Uint8Array;
				head: ExpectedHead;
				imageDigest: string;
		  }>
	> {
		const current = await readBrowserRetirementControl(transaction, objectId);
		const observed = await this.requiredHeadObservation(transaction, objectId);
		if (
			compare !== undefined &&
			(current === null ||
				!equalBytes(encodeAheRetirementControl(current), compare.bytes) ||
				headFingerprint(observed.head) !== compare.head)
		) {
			return { ok: false, refusal: { ok: false, reason: "READ_STALE_ROLE_VIEW" }, latch: false };
		}
		const control = compare?.next ?? current ?? browserRetirementControlBirth(objectId);
		const bytes = encodeAheRetirementControl(control);
		enableSameTransactionBlobCache(transaction);
		const admitted = await admitBrowserRetirementControl(transaction, objectId, bytes);
		if (!admitted.ok) {
			return { ok: false, refusal: admitted, latch: true };
		}
		if (compare !== undefined && admitted.value.imageDigest !== compare.imageDigest) {
			return { ok: false, refusal: { ok: false, reason: "READ_STALE_ROLE_VIEW" }, latch: false };
		}
		if (compare !== undefined) {
			const mutationBefore = compare.mutation;
			const records = admitted.value.generations.map((g) => g.recordDigest);
			if (
				!current ||
				!aheRetirementGenerationBindingMatches(current, admitted.value.generations) ||
				(mutationBefore?.kind !== "reclaim" &&
					!aheRetirementGenerationBindingMatches(control, admitted.value.generations))
			) {
				return { ok: false, refusal: { ok: false, reason: "READ_STALE_ROLE_VIEW" }, latch: false };
			}
			const mutation = compare.mutation;
			if (mutation?.kind === "reclaim") {
				if (
					!aheRetirementReclamationMatches(
						current,
						control,
						mutation.source,
						admitted.value.imageDigest,
						admitted.value.generations
					)
				) {
					return { ok: false, refusal: { ok: false, reason: "READ_STALE_ROLE_VIEW" }, latch: false };
				}
				disableSameTransactionBlobCache(transaction);
				await applyBrowserBoundedAheReclamation(transaction, this, mutation.source.reclamation, true);
			} else if (mutation) {
				const candidate = admitted.value.generations.find((g) => g.generationId === mutation.material.generationId);
				const resuming = mutation.kind === "stage" && current.nominee != null;
				const existingDigest = mutation.material.existingGenerationRecordDigest;
				const nominatingExisting = mutation.kind === "stage" && !resuming && existingDigest !== undefined;
				if (
					(mutation.kind === "stage" &&
						!resuming &&
						!nominatingExisting &&
						(candidate !== undefined || records.length >= 7)) ||
					(nominatingExisting &&
						(candidate?.recordDigest !== existingDigest ||
							control.nominee?.recordDigest !== existingDigest ||
							mutation.material.blobs.length !== 0)) ||
					(resuming &&
						(candidate?.recordDigest !== current.nominee?.recordDigest ||
							!canonicalValuesEqual(current.nominee, control.nominee))) ||
					(mutation.kind === "publish" && candidate?.recordDigest !== current.nominee?.recordDigest)
				) {
					return { ok: false, refusal: { ok: false, reason: "RETIREMENT_FENCED" }, latch: false };
				}
				if (nominatingExisting) {
					const prepared = prepareStorageAdapterCommand({
						kind: "completeGeneration",
						objectId,
						generationId: mutation.material.generationId,
					});
					if (!prepared.ok) throw new TypeError("existing native future command is invalid");
					const authorized = await this.verifyCandidate(
						transaction,
						objectId,
						mutation.material.generationId,
						await this.loadFacts(transaction, prepared.value)
					);
					if (!authorized?.ok) {
						return { ok: false, refusal: authorized ?? { ok: false, reason: "INVALID_ARGUMENT" }, latch: false };
					}
				}
				for (const command of resuming || nominatingExisting ? [] : aheRetirementNativeCommands(mutation)) {
					const prepared = prepareStorageAdapterCommand(command);
					if (!prepared.ok) {
						return { ok: false, refusal: prepared, latch: false };
					}
					const facts = await this.loadFacts(transaction, prepared.value);
					let evaluation = evaluateStorageAdapterCommand(prepared.value, facts);
					if (prepared.value.command.kind === "completeGeneration" || prepared.value.command.kind === "swapHead") {
						const authorized = await this.verifyCandidate(transaction, objectId, mutation.material.generationId, facts);
						if (!authorized?.ok) {
							return { ok: false, refusal: authorized ?? { ok: false, reason: "INVALID_ARGUMENT" }, latch: false };
						}
						evaluation = evaluateStorageAdapterCommand(prepared.value, facts, authorized.value);
					}
					if (!evaluation.result.ok) {
						return { ok: false, refusal: evaluation.result, latch: false };
					}
					await this.applyWrites(transaction, evaluation);
				}
			}
			// A metadata-only prepare/commit has changed no generation, blob,
			// promotion or head in this SAME strict native RW transaction. The
			// first census already admitted these exact next-control bytes. Do
			// not reconstruct that identical whole image a second time. Actual
			// stage/publish/reclaim commands still require their fresh postimage
			// census; every branch retains independent native readback below.
			const after =
				mutation === undefined ? admitted : await admitBrowserRetirementControl(transaction, objectId, bytes);
			if (!after.ok) {
				return { ok: false, refusal: after, latch: true };
			}
			if (!aheRetirementGenerationBindingMatches({ ...control, binding: null }, after.value.generations)) {
				return { ok: false, refusal: { ok: false, reason: "READ_STALE_ROLE_VIEW" }, latch: false };
			}
			if (
				mutation?.kind === "stage" &&
				after.value.generations.find((g) => g.generationId === mutation.material.generationId)?.recordDigest !==
					control.nominee?.recordDigest
			) {
				return { ok: false, refusal: { ok: false, reason: "NON_CANONICAL_RECORD" }, latch: false };
			}
			if (mutation?.kind === "reclaim" && after.value.imageDigest !== mutation.source.postImageDigest) {
				return { ok: false, refusal: { ok: false, reason: "READ_STALE_ROLE_VIEW" }, latch: false };
			}
			state.postimage = after.value.imageDigest;
			state.nextControl = control;
		}
		if (compare !== undefined || current === null)
			await writeBrowserRetirementControl(transaction, control, current === null);
		return { ok: true, control, bytes, head: observed.head, imageDigest: admitted.value.imageDigest };
	}

	/**
	 * Slice 14a: the original retirement-control acquisition inside a room
	 * retirement session. Observation, birth and every one-use mutation run the
	 * same CAS body on the session's strict transaction; nothing is read back,
	 * because the session commits whole or not at all.
	 * @param session - The room retirement session of this store's database.
	 * @param objectId - Exact object address.
	 * @returns The original retirement read, bound to the session.
	 */
	async acquireRetirementControlInSession(
		session: RoomRetirementSession,
		objectId: StorageObjectId
	): Promise<StoreResult<AheRetirementControlRead>> {
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) return prepared;
		type Body = Extract<Awaited<ReturnType<IdbAheDurableStore["controlBody"]>>, { ok: true }>;
		const run = async <T>(
			compare: AheRetirementControlCompare | undefined,
			value: (body: Body) => T
		): Promise<StoreResult<T>> => {
			// No recovery turn: an ordinary operation holding it may be waiting on a
			// native transaction that the session itself blocks. Exactness comes
			// from the in-transaction CAS, as in every ordinary path.
			if (this.lifecycle.startOperation() === undefined) return { ok: false, reason: "STORE_CLOSED" };
			try {
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
				const body = await session.run((transaction) => this.controlBody(transaction, objectId, compare, {}));
				if (!body.ok) {
					if (body.latch) this.latchControlFailure(body.refusal);
					// A refused owner body is never committed with the session.
					await session.abort(new Error("AHE_RETIREMENT_REFUSED"));
					return body.refusal;
				}
				return { ok: true, value: value(body) };
			} catch (cause) {
				if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
				if (cause instanceof PersistedStorageError) return this.lifecycle.latchPoison(cause.reason);
				return substrateFailure(cause);
			} finally {
				this.lifecycle.finishOperation();
			}
		};
		const bind = (body: Body): AheRetirementControlRead =>
			createAheRetirementControlRead(
				body.control,
				body.head,
				body.imageDigest,
				(next, mutation) =>
					run(
						{
							bytes: body.bytes,
							head: headFingerprint(body.head),
							imageDigest: body.imageDigest,
							next,
							...(mutation ? { mutation } : {}),
						},
						() => next
					),
				this
			);
		return run(undefined, bind);
	}

	private async readControlPostimage(
		database: IDBDatabase,
		next: AheRetirementControl,
		imageDigest: string
	): Promise<StoreResult<AheRetirementControl>> {
		const tx = nativeReadonlyTransaction(database, browserAheControlStores(database)),
			done = transactionOutcome(tx);
		try {
			const current = await readBrowserRetirementControl(tx, next.objectId),
				image = await admitBrowserRetirementControl(tx, next.objectId, encodeAheRetirementControl(next));
			const matches =
				current !== null &&
				equalBytes(encodeAheRetirementControl(current), encodeAheRetirementControl(next)) &&
				image.ok &&
				image.value.imageDigest === imageDigest;
			const joined = await joinTransactionOutcome(tx, done);
			return !joined.ok
				? substrateFailure(joined.cause)
				: matches
					? { ok: true, value: next }
					: { ok: false, reason: "READ_STALE_ROLE_VIEW" };
		} catch (cause) {
			abortIfActive(tx);
			await joinTransactionOutcome(tx, done);
			return substrateFailure(cause);
		}
	}

	private latchControlFailure(result: StoreResult<unknown>): void {
		if (isBoundedReadCorruption(result)) {
			this.recoveryCertificates.clear();
			this.lifecycle.latchPoison("NON_CANONICAL_RECORD");
		}
	}

	public acquireBoundedActiveRead(input: AheBoundedReadInput): Promise<StoreResult<AheBoundedReadAcquisition>> {
		const prepared = prepareBoundedRead(input);
		if (!prepared.ok) return Promise.resolve(prepared);
		return this.runBoundedSteps(
			(facts) => boundedActiveReadSteps(prepared.value, facts),
			false,
			undefined,
			undefined,
			prepared.value.objectId
		).then((result) =>
			!result.ok
				? result
				: {
						ok: true,
						value: createBoundedReadAcquisition(result.value, (head, released) =>
							this.runBoundedSteps(boundedHeadSteps(head.objectId), true, released)
						),
					}
		);
	}

	public acquireBoundedRecoveryRoleRead(
		input: AheBoundedRecoveryRoleReadInput
	): Promise<StoreResult<AheBoundedRecoveryRoleRead>> {
		const prepared = prepareBoundedRecoveryRoleRead(input);
		if (!prepared.ok) return Promise.resolve(prepared);
		// One still-live reader owns only the weak identity of its latest FULLY
		// verified native basis, not cached material or authority. The first check
		// in every different reservation must run the complete verifier, even when
		// head/epoch/bytes look identical; only that successful native terminal may
		// bind this existing logical reader to the NEW original physical exclusion.
		let heldCapture: WeakRef<IDBTransaction> | undefined;
		return this.runBoundedSteps(
			(facts) => boundedRecoveryRoleReadSteps(prepared.value, facts),
			false,
			undefined,
			(transaction) => {
				heldCapture = new WeakRef(transaction);
			},
			prepared.value.objectId
		).then((result) =>
			!result.ok
				? result
				: {
						ok: true,
						value: createBoundedRecoveryRoleRead(result.value, (steps, released) =>
							this.checkBoundedRecoveryRoleCurrency(steps, released, heldCapture, (transaction) => {
								heldCapture = new WeakRef(transaction);
							})
						),
					}
		);
	}

	private async checkBoundedRecoveryRoleCurrency(
		steps: Generator<BoundedReadRequest, StoreResult<Readonly<{ kind: "current" }>>, unknown>,
		released: () => boolean,
		heldCapture: WeakRef<IDBTransaction> | undefined,
		captureHeldTransaction: (transaction: IDBTransaction) => void
	): Promise<StoreResult<Readonly<{ kind: "current" }>>> {
		const database = this.lifecycle.startOperation();
		if (database === undefined) return { ok: false, reason: "STORE_CLOSED" };
		try {
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			if (released()) return { ok: false, reason: "READ_RELEASED" };
			const captured = heldCapture?.deref();
			if (captured === undefined || nativeReadReservationTransaction(database) !== captured)
				return await this.runBoundedSteps(steps, false, released, captureHeldTransaction);
			// The exact all-store RO still excludes every native writer. Its complete
			// captured census/material therefore cannot change. Check the genuine
			// native transaction freshly, rather than loading/hashing it all again.
			const current = nativeReadReservationCheck(captured);
			if (current === undefined) return await this.runBoundedSteps(steps, false, released, captureHeldTransaction);
			await current;
			if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			if (released()) return { ok: false, reason: "READ_RELEASED" };
			if (nativeReadReservationTransaction(database) !== captured)
				return await this.runBoundedSteps(steps, false, released, captureHeldTransaction);
			// createBoundedRecoveryRoleRead still performs its original final
			// borrowed-buffer integrity sweep synchronously before public delivery.
			return { ok: true, value: Object.freeze({ kind: "current" }) };
		} catch (cause) {
			return substrateFailure(cause);
		} finally {
			this.lifecycle.finishOperation();
		}
	}

	private async runBoundedSteps<T>(
		steps:
			| Generator<BoundedReadRequest, StoreResult<T>, unknown>
			| ((facts: BoundedReadNativeFacts | undefined) => Generator<BoundedReadRequest, StoreResult<T>, unknown>),
		headOnly: boolean,
		released?: () => boolean,
		captureHeldTransaction?: (transaction: IDBTransaction) => void,
		factObjectId?: StorageObjectId
	): Promise<StoreResult<T>> {
		const database = this.lifecycle.startOperation();
		if (database === undefined) return { ok: false, reason: "STORE_CLOSED" };
		if (needsNativeReadReservationTurn(database)) {
			try {
				return await runNativeReservedRead(database, () =>
					this.runBoundedSteps(steps, headOnly, released, captureHeldTransaction, factObjectId)
				);
			} catch (cause) {
				if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
				if (released?.()) return { ok: false, reason: "READ_RELEASED" };
				return substrateFailure(cause);
			} finally {
				this.lifecycle.finishOperation();
			}
		}
		let releaseTurn = (): void => undefined;
		let transaction: IDBTransaction | undefined;
		let completion: Promise<TransactionOutcome> | undefined;
		try {
			const reserved = nativeReadReservationTransaction(database);
			// A recovery/control RW may already own the JavaScript turn while
			// waiting behind this physical RO. Its held-view reads must not wait
			// behind that same write. Ordinary reads retain the existing turn law.
			if (reserved === undefined) {
				const turn = this.lifecycle.acquireRecoveryTurn();
				releaseTurn = typeof turn === "function" ? turn : await turn;
			}
			if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			if (released?.()) return { ok: false, reason: "READ_RELEASED" };
			transaction =
				reserved ??
				nativeReadonlyTransaction(
					database,
					roomStoreNames(database, "ahe", headOnly ? [PHASE_2D_OBJECTS_STORE] : allAuthorityStores())
				);
			completion = transactionOutcome(transaction);
			const facts =
				typeof steps === "function" && reserved !== undefined && factObjectId !== undefined
					? new BoundedReadNativeFacts(this, transaction, factObjectId)
					: undefined;
			const driver = typeof steps === "function" ? steps(facts) : steps;
			const prefetch = new BrowserBoundedReadPrefetch(transaction);
			let step = driver.next();
			while (!step.done) step = driver.next(await this.loadBoundedRequest(transaction, step.value, prefetch));
			const outcome = await joinTransactionOutcome(transaction, completion);
			if (!outcome.ok) return substrateFailure(outcome.cause);
			if (isBoundedReadCorruption(step.value)) {
				this.recoveryCertificates.clear();
				this.lifecycle.latchPoison("NON_CANONICAL_RECORD");
			}
			if (step.value.ok && reserved !== undefined && (captureHeldTransaction !== undefined || facts !== undefined)) {
				if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
				if (released?.()) return { ok: false, reason: "READ_RELEASED" };
				if (nativeReadReservationTransaction(database) !== transaction) throw new Error("NATIVE_READ_RESERVATION_LOST");
				captureHeldTransaction?.(transaction);
				if (factObjectId !== undefined && facts?.matches(this, transaction, factObjectId))
					this.#heldBoundedReadFacts = facts;
			}
			return step.value;
		} catch (cause) {
			if (transaction !== undefined) abortIfActive(transaction);
			if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) {
				this.recoveryCertificates.clear();
				return this.lifecycle.latchPoison(cause.reason);
			}
			return substrateFailure(cause);
		} finally {
			releaseTurn();
			this.lifecycle.finishOperation();
		}
	}

	private async loadBoundedRequest(
		transaction: IDBTransaction,
		request: BoundedReadRequest,
		prefetch?: BrowserBoundedReadPrefetch
	): Promise<unknown> {
		return loadBrowserBoundedReadRequest(transaction, request, undefined, prefetch);
	}

	public readGenerationPage(input: {
		readonly objectId: StorageObjectId;
		readonly cursor?: GenerationPageCursor;
		readonly limit: number;
	}): Promise<StoreResult<GenerationPage>> {
		return this.run(commandWithKind("readGenerationPage", input)) as Promise<StoreResult<GenerationPage>>;
	}

	public getBlob(digest: BlobDigest): Promise<StoreResult<Uint8Array | null>> {
		return this.run(commandWithKind("getBlob", { digest })) as Promise<StoreResult<Uint8Array | null>>;
	}

	public async probeBlobPresence(digests: readonly BlobDigest[]): Promise<StoreResult<readonly boolean[]>> {
		const copied = copyPresenceDigests(digests);
		if (copied === undefined) return { ok: false, reason: "INVALID_ARGUMENT" };
		const database = this.lifecycle.startOperation();
		if (database === undefined) return { ok: false, reason: "STORE_CLOSED" };
		if (needsNativeReadReservationTurn(database)) {
			try {
				return await runNativeReservedRead(database, () => this.probeBlobPresence(copied));
			} catch (cause) {
				if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
				if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
				return substrateFailure(cause);
			} finally {
				this.lifecycle.finishOperation();
			}
		}
		let transaction: IDBTransaction | undefined;
		let completion: Promise<TransactionOutcome> | undefined;
		try {
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			transaction = nativeReadonlyTransaction(database, roomStoreName(database, "ahe", PHASE_2D_BLOBS_STORE));
			completion = transactionOutcome(transaction);
			const store = transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_BLOBS_STORE));
			const uniqueDigests: BlobDigest[] = [];
			const uniqueIndex: Record<string, number> = Object.create(null) as Record<string, number>;
			for (const digest of copied) {
				if (uniqueIndex[digest] !== undefined) continue;
				uniqueIndex[digest] = uniqueDigests.length;
				uniqueDigests.push(digest);
			}
			const uniqueValues = await Promise.all(
				uniqueDigests.map(async (digest) => (await this.request(store.getKey(digest))) !== undefined)
			);
			const values = copied.map((digest) => uniqueValues[uniqueIndex[digest] ?? -1] ?? false);
			const outcome = await joinTransactionOutcome(transaction, completion);
			if (!outcome.ok) return substrateFailure(outcome.cause);
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			return { ok: true, value: Object.freeze(values) };
		} catch (cause) {
			if (transaction !== undefined) abortIfActive(transaction);
			if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
			return cause instanceof PoisonedOperationError
				? { ok: false, reason: "STORE_POISONED" }
				: substrateFailure(cause);
		} finally {
			this.lifecycle.finishOperation();
		}
	}

	public recoverActiveGeneration(objectId: StorageObjectId): Promise<StoreResult<ActiveGenerationSnapshot>> {
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) return Promise.resolve(prepared);
		return this.runRecovery(objectId);
	}

	public beginGeneration(input: {
		objectId: StorageObjectId;
		generationId: GenerationId;
		baseExpectedHead: ExpectedHead;
		closure: readonly GenerationRef[];
	}): Promise<StoreResult<GenerationRecord>> {
		return this.run(commandWithKind("beginGeneration", input)) as Promise<StoreResult<GenerationRecord>>;
	}

	public putCachedBlob(input: {
		objectId: StorageObjectId;
		generationId: GenerationId;
		digest: BlobDigest;
		bytes: Uint8Array;
	}): Promise<StoreResult<{ inserted: boolean }>> {
		return this.run(commandWithKind("putCachedBlob", input)) as Promise<StoreResult<{ inserted: boolean }>>;
	}

	public promoteReference(input: {
		objectId: StorageObjectId;
		generationId: GenerationId;
		digest: BlobDigest;
	}): Promise<StoreResult<undefined>> {
		return this.run(commandWithKind("promoteReference", input)) as Promise<StoreResult<undefined>>;
	}

	public completeGeneration(input: {
		objectId: StorageObjectId;
		generationId: GenerationId;
	}): Promise<StoreResult<GenerationRecord>> {
		return this.run(commandWithKind("completeGeneration", input)) as Promise<StoreResult<GenerationRecord>>;
	}

	public swapHead(input: {
		objectId: StorageObjectId;
		generationId: GenerationId;
		expectedHead: ExpectedHead;
	}): Promise<StoreResult<{ head: PresentHead; supersededGenerationId: GenerationId | null }>> {
		return this.run(commandWithKind("swapHead", input)) as Promise<
			StoreResult<{ head: PresentHead; supersededGenerationId: GenerationId | null }>
		>;
	}

	public discardGeneration(input: {
		objectId: StorageObjectId;
		generationId: GenerationId;
	}): Promise<StoreResult<GenerationRecord>> {
		return this.run(commandWithKind("discardGeneration", input)) as Promise<StoreResult<GenerationRecord>>;
	}

	/**
	 * Executes `beginGeneration` (optional) + all `putCachedBlob`s + all `promoteReference`s +
	 * `completeGeneration` + a single `advanceBrowserRetirementControl` atomically inside ONE
	 * `durability: "strict"` IndexedDB transaction. Any validation error, semantic refusal, or
	 * mid-transaction crash aborts the entire transaction leaving zero half-staged orphans.
	 * @param input - Exact generation scope, optional begin metadata, blobs, and promoted digests.
	 * @returns Completed generation and per-step results, or the failing step's typed refusal.
	 */
	private async commitStagedGenerationBatch(
		input: BrowserAheStagedGenerationBatchInput
	): Promise<BrowserAheStagedGenerationBatchResult> {
		const commands: Array<{
			readonly kind: "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration";
			readonly stepIndex: number;
			readonly prepared: PreparedStorageAdapterCommand;
		}> = [];
		const pushStep = (
			kind: "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration",
			stepIndex: number,
			raw: unknown
		): BrowserAheStagedGenerationBatchResult | undefined => {
			const prepared = prepareStorageAdapterCommand(commandWithKind(kind, raw));
			if (!prepared.ok) return { ...prepared, failedStepKind: kind, failedStepIndex: stepIndex };
			commands.push({ kind, stepIndex, prepared: prepared.value });
			return undefined;
		};
		if (input.baseExpectedHead !== undefined || input.closure !== undefined) {
			const failed = pushStep("beginGeneration", 0, {
				objectId: input.objectId,
				generationId: input.generationId,
				baseExpectedHead: input.baseExpectedHead,
				closure: input.closure,
			});
			if (failed !== undefined) return failed;
		}
		for (const [index, blob] of input.blobs.entries()) {
			const failed = pushStep("putCachedBlob", index, {
				objectId: input.objectId,
				generationId: input.generationId,
				digest: blob.digest,
				bytes: blob.bytes,
			});
			if (failed !== undefined) return failed;
		}
		for (const [index, digest] of input.promotedDigests.entries()) {
			const failed = pushStep("promoteReference", index, {
				objectId: input.objectId,
				generationId: input.generationId,
				digest,
			});
			if (failed !== undefined) return failed;
		}
		{
			const failed = pushStep("completeGeneration", 0, {
				objectId: input.objectId,
				generationId: input.generationId,
			});
			if (failed !== undefined) return failed;
		}
		const database = this.lifecycle.startOperation();
		if (database === undefined) {
			const first = commands[0];
			if (first === undefined) return { ok: false, reason: "STORE_CLOSED" };
			const closed = evaluateStorageAdapterCommand(first.prepared, [{ kind: "store-closed" }]).result;
			return closed.ok
				? { ok: false, reason: "STORE_CLOSED", failedStepKind: first.kind, failedStepIndex: first.stepIndex }
				: { ...closed, failedStepKind: first.kind, failedStepIndex: first.stepIndex };
		}
		let transaction: IDBTransaction | undefined;
		let completion: Promise<TransactionOutcome> | undefined;
		try {
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			transaction = database.transaction(browserAheControlStores(database), "readwrite", {
				durability: "strict",
			});
			completion = transactionOutcome(transaction);
			if (transaction.durability !== "strict") throw new StrictDurabilityCapabilityError();
			const control = await readBrowserRetirementControl(transaction, input.objectId);
			if (control !== null && (control.active !== null || control.completed !== null)) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				return { ok: false, reason: "RETIREMENT_FENCED" };
			}
			if (control?.revision === Number.MAX_SAFE_INTEGER) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				return { ok: false, reason: "REVISION_EXHAUSTED" };
			}
			enableSameTransactionBlobCache(transaction);
			if (control !== null) {
				const admitted = await admitBrowserRetirementControl(
					transaction,
					control.objectId,
					encodeAheRetirementControl(control)
				);
				if (!admitted.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					this.latchControlFailure(admitted);
					return admitted;
				}
			}
			const observed = await this.observeHead(transaction, input.objectId);
			if (!observed.ok) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				return this.lifecycle.latchPoison(observed.reason);
			}
			const headObservation = observed.value;
			const recovered = await this.ensureCertificate(transaction, headObservation, true);
			if (!recovered.ok) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				return this.lifecycle.latchPoison(recovered.reason as PersistedStorageError["reason"]);
			}
			const stepResults: StoreResult<unknown>[] = [];
			let completedGeneration: GenerationRecord | undefined;
			for (const step of commands) {
				const facts = await this.loadFacts(transaction, step.prepared, headObservation);
				let evaluation = evaluateStorageAdapterCommand(step.prepared, facts);
				if (step.kind === "completeGeneration") {
					if (!evaluation.result.ok && evaluation.result.reason !== "INVALID_ARGUMENT") {
						abortIfActive(transaction);
						await joinTransactionOutcome(transaction, completion);
						return { ...evaluation.result, failedStepKind: step.kind, failedStepIndex: step.stepIndex };
					}
					const authorization = await this.verifyCandidate(transaction, input.objectId, input.generationId, facts);
					if (authorization === undefined || !authorization.ok) {
						abortIfActive(transaction);
						await joinTransactionOutcome(transaction, completion);
						const failure = authorization ?? ({ ok: false, reason: "INVALID_ARGUMENT" } as const);
						return { ...failure, failedStepKind: step.kind, failedStepIndex: step.stepIndex };
					}
					evaluation = evaluateStorageAdapterCommand(step.prepared, facts, authorization.value);
				}
				if (!evaluation.result.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return { ...evaluation.result, failedStepKind: step.kind, failedStepIndex: step.stepIndex };
				}
				await this.applyWrites(transaction, evaluation);
				stepResults.push(evaluation.result);
				if (step.kind === "completeGeneration") {
					completedGeneration = evaluation.result.value as GenerationRecord;
				}
			}
			const advanced = await advanceBrowserRetirementControl(transaction, control);
			if (!advanced.ok) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				this.latchControlFailure(advanced);
				return advanced;
			}
			const outcome = await joinTransactionOutcome(transaction, completion);
			if (!outcome.ok) {
				this.recoveryCertificates.clear();
				return substrateFailure(outcome.cause);
			}
			if (completedGeneration === undefined) {
				return { ok: false, reason: "INVALID_ARGUMENT", failedStepKind: "completeGeneration", failedStepIndex: 0 };
			}
			return {
				ok: true,
				value: Object.freeze({
					generation: completedGeneration,
					stepResults: Object.freeze(stepResults),
				}),
			};
		} catch (cause) {
			this.recoveryCertificates.clear();
			if (cause instanceof BoundedReadBudgetError) {
				if (transaction !== undefined) abortIfActive(transaction);
				if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
				return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			}
			const semanticResult =
				cause instanceof PersistedStorageError
					? this.lifecycle.latchPoison(cause.reason)
					: cause instanceof PoisonedOperationError
						? ({ ok: false, reason: "STORE_POISONED" } as const)
						: undefined;
			if (transaction !== undefined) abortIfActive(transaction);
			if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
			return semanticResult ?? substrateFailure(cause);
		} finally {
			this.lifecycle.finishOperation();
		}
	}

	public close(): Promise<void> {
		this.recoveryCertificates.clear();
		return this.lifecycle.close();
	}

	private async run(command: unknown): Promise<StoreResult<unknown>> {
		const prepared = prepareStorageAdapterCommand(command);
		if (!prepared.ok) return prepared;
		const database = this.lifecycle.startOperation();
		if (database === undefined) {
			return evaluateStorageAdapterCommand(prepared.value, [{ kind: "store-closed" }]).result;
		}
		try {
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			return await (isMutation(prepared.value.command.kind)
				? this.execute(database, prepared.value)
				: runNativeReservedRead(database, () => this.execute(database, prepared.value)));
		} catch (cause) {
			if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			return substrateFailure(cause);
		} finally {
			this.lifecycle.finishOperation();
		}
	}

	private async execute(database: IDBDatabase, prepared: PreparedStorageAdapterCommand): Promise<StoreResult<unknown>> {
		const operation = prepared.command.kind;
		const mutation = isMutation(operation);
		let transaction: IDBTransaction | undefined;
		let completion: Promise<TransactionOutcome> | undefined;
		try {
			let headObservation: TransactionHeadObservation | undefined;
			let control: AheRetirementControl | null = null;
			transaction = mutation
				? database.transaction(browserAheControlStores(database), "readwrite", {
						durability: "strict",
					})
				: nativeReadonlyTransaction(database, roomStoreNames(database, "ahe", OPERATION_STORES[operation]));
			completion = transactionOutcome(transaction);
			if (mutation && transaction.durability !== "strict") throw new StrictDurabilityCapabilityError();
			if (mutation) {
				enableSameTransactionBlobCache(transaction);
				if (!("objectId" in prepared.command)) throw new Error("mutation command lacks object scope");
				control = await readBrowserRetirementControl(transaction, prepared.command.objectId);
				if (control !== null && (control.active !== null || control.completed !== null)) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return { ok: false, reason: "RETIREMENT_FENCED" };
				}
				if (control?.revision === Number.MAX_SAFE_INTEGER) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return { ok: false, reason: "REVISION_EXHAUSTED" };
				}
				if (control !== null) {
					const admitted = await admitBrowserRetirementControl(
						transaction,
						control.objectId,
						encodeAheRetirementControl(control)
					);
					if (!admitted.ok) {
						abortIfActive(transaction);
						await joinTransactionOutcome(transaction, completion);
						this.latchControlFailure(admitted);
						return admitted;
					}
				}
				const observed = await this.observeHead(transaction, prepared.command.objectId);
				if (!observed.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return this.lifecycle.latchPoison(observed.reason);
				}
				headObservation = observed.value;
				const recovered = await this.ensureCertificate(
					transaction,
					headObservation,
					operation === "completeGeneration" || operation === "swapHead"
				);
				if (!recovered.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return this.lifecycle.latchPoison(recovered.reason as PersistedStorageError["reason"]);
				}
			}

			const facts = await this.loadFacts(transaction, prepared, headObservation);
			let evaluation = evaluateStorageAdapterCommand(prepared, facts);
			if (prepared.command.kind === "completeGeneration" || prepared.command.kind === "swapHead") {
				if (!evaluation.result.ok && evaluation.result.reason !== "INVALID_ARGUMENT") {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return evaluation.result;
				}
				const authorization = await this.verifyCandidate(
					transaction,
					prepared.command.objectId,
					prepared.command.generationId,
					facts
				);
				if (authorization === undefined || !authorization.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					return authorization ?? { ok: false, reason: "INVALID_ARGUMENT" };
				}
				evaluation = evaluateStorageAdapterCommand(prepared, facts, authorization.value);
			}
			if (!evaluation.result.ok) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				return evaluation.result;
			}
			if (mutation) {
				await this.applyWrites(transaction, evaluation);
				const advanced = await advanceBrowserRetirementControl(transaction, control);
				if (!advanced.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					this.latchControlFailure(advanced);
					return advanced;
				}
			}
			const outcome = await joinTransactionOutcome(transaction, completion);
			if (!outcome.ok) {
				this.recoveryCertificates.clear();
				return substrateFailure(outcome.cause);
			}
			if (operation === "swapHead" && evaluation.result.ok) {
				const value = evaluation.result.value as Readonly<{ head: PresentHead }>;
				this.recoveryCertificates.set(prepared.command.objectId, headFingerprint(value.head));
			}
			return evaluation.result;
		} catch (cause) {
			this.recoveryCertificates.clear();
			if (cause instanceof BoundedReadBudgetError) {
				if (transaction !== undefined) abortIfActive(transaction);
				if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
				return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			}
			const semanticResult =
				cause instanceof PersistedStorageError
					? this.lifecycle.latchPoison(cause.reason)
					: cause instanceof PoisonedOperationError
						? ({ ok: false, reason: "STORE_POISONED" } as const)
						: undefined;
			if (transaction !== undefined) abortIfActive(transaction);
			if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
			return semanticResult ?? substrateFailure(cause);
		}
	}

	private async loadFacts(
		transaction: IDBTransaction,
		prepared: PreparedStorageAdapterCommand,
		headObservation?: TransactionHeadObservation
	): Promise<readonly StorageAdapterFact[]> {
		const loadedBlobs = new Set<BlobDigest>();
		const loadedPromotions = new Set<string>();
		const tasks: Array<Promise<StorageAdapterFact | undefined>> = [];
		for (const requirement of prepared.requirements) {
			switch (requirement.kind) {
				case "head": {
					tasks.push(
						(async (): Promise<StorageAdapterFact> => {
							const observed =
								headObservation ?? (await this.requiredHeadObservation(transaction, requirement.objectId));
							if (observed.fact.objectId !== requirement.objectId)
								throw new Error("transaction head observation has the wrong object scope");
							return observed.fact;
						})()
					);
					break;
				}
				case "generation-page": {
					tasks.push(
						this.request(
							transaction
								.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_GENERATIONS_STORE))
								.getAll(
									generationPageRange(requirement.objectId, requirement.afterGenerationId),
									requirement.limitPlusOne
								)
						).then((rows) => ({
							afterGenerationId: requirement.afterGenerationId,
							generationRecords: rows.map((row) => boundGenerationRecord(row, requirement.objectId)),
							kind: "generation-page" as const,
							objectId: requirement.objectId,
						}))
					);
					break;
				}
				case "generation": {
					const local: StorageAdapterFact[] = [];
					tasks.push(
						this.loadGeneration(transaction, requirement.objectId, requirement.generationId, local).then(() => local[0])
					);
					break;
				}
				case "blob": {
					if (loadedBlobs.has(requirement.digest)) break;
					loadedBlobs.add(requirement.digest);
					tasks.push(
						this.request(
							transaction
								.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_BLOBS_STORE))
								.get(requirement.digest)
						).then((row) => ({
							kind: "blob" as const,
							digest: requirement.digest,
							bytes: row === undefined ? null : (rowProperty(row, "bytes") as Uint8Array),
						}))
					);
					break;
				}
				case "promotion": {
					const key = promotionKey(requirement);
					if (loadedPromotions.has(key)) break;
					loadedPromotions.add(key);
					tasks.push(
						this.request(
							transaction
								.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_PROMOTIONS_STORE))
								.get([requirement.objectId, requirement.generationId, requirement.digest])
						).then((row) =>
							row !== undefined
								? {
										kind: "promotion" as const,
										objectId: requirement.objectId,
										generationId: requirement.generationId,
										digest: requirement.digest,
									}
								: undefined
						)
					);
					break;
				}
			}
		}
		const resolved = await Promise.all(tasks);
		const facts: StorageAdapterFact[] = [];
		for (const fact of resolved) {
			if (fact !== undefined) facts.push(fact);
		}
		if (prepared.command.kind === "swapHead") {
			const headFact = facts.find(
				(fact): fact is Extract<StorageAdapterFact, { kind: "head" }> => fact.kind === "head"
			);
			const decoded =
				headFact?.headRecord === null || headFact === undefined ? undefined : decodeHeadRecordV1(headFact.headRecord);
			if (
				decoded?.ok === true &&
				decoded.value.kind === "present" &&
				decoded.value.generationId !== prepared.command.generationId
			)
				await this.loadGeneration(transaction, prepared.command.objectId, decoded.value.generationId, facts);
		}
		return facts;
	}

	private async request<T>(request: IDBRequest<T>): Promise<T> {
		const value = await requestValue(request);
		if (this.lifecycle.isPoisoned()) throw new PoisonedOperationError();
		return value;
	}

	private async runRecovery(objectId: StorageObjectId): Promise<StoreResult<ActiveGenerationSnapshot>> {
		const database = this.lifecycle.startOperation();
		if (database === undefined) return { ok: false, reason: "STORE_CLOSED" };
		const recoveryTurn = this.lifecycle.acquireRecoveryTurn();
		const releaseRecoveryTurn = typeof recoveryTurn === "function" ? recoveryTurn : await recoveryTurn;
		let transaction: IDBTransaction | undefined;
		let completion: Promise<TransactionOutcome> | undefined;
		try {
			if (this.lifecycle.isClosed()) return { ok: false, reason: "STORE_CLOSED" };
			if (this.lifecycle.isPoisoned()) return { ok: false, reason: "STORE_POISONED" };
			transaction = database.transaction(browserAheControlStores(database), "readwrite", { durability: "strict" });
			completion = transactionOutcome(transaction);
			if (transaction.durability !== "strict") throw new StrictDurabilityCapabilityError();
			const control = await readBrowserRetirementControl(transaction, objectId);
			if (control !== null) {
				const admitted = await admitBrowserRetirementControl(
					transaction,
					objectId,
					encodeAheRetirementControl(control)
				);
				if (!admitted.ok) {
					abortIfActive(transaction);
					await joinTransactionOutcome(transaction, completion);
					this.latchControlFailure(admitted);
					return admitted;
				}
			}
			const result = await this.recoverWithinTransaction(transaction, objectId);
			if (!result.ok) {
				abortIfActive(transaction);
				await joinTransactionOutcome(transaction, completion);
				return this.lifecycle.latchPoison(result.reason as PersistedStorageError["reason"]);
			}
			const outcome = await joinTransactionOutcome(transaction, completion);
			if (!outcome.ok) {
				this.recoveryCertificates.clear();
				return substrateFailure(outcome.cause);
			}
			const snapshot = freezeRecoverySnapshot(result.value);
			this.recoveryCertificates.set(objectId, headFingerprint(snapshot.head));
			return { ok: true, value: snapshot };
		} catch (cause) {
			if (transaction !== undefined) abortIfActive(transaction);
			if (completion !== undefined) await joinTransactionOutcome(transaction, completion);
			if (cause instanceof PoisonedOperationError) return { ok: false, reason: "STORE_POISONED" };
			if (cause instanceof BoundedReadBudgetError) return { ok: false, reason: "READ_BUDGET_EXCEEDED" };
			if (cause instanceof PersistedStorageError) return this.lifecycle.latchPoison(cause.reason);
			this.recoveryCertificates.clear();
			return substrateFailure(cause);
		} finally {
			releaseRecoveryTurn();
			this.lifecycle.finishOperation();
		}
	}

	private async observeHead(
		transaction: IDBTransaction,
		objectId: StorageObjectId
	): Promise<TransactionHeadObservationResult> {
		const row = await this.request(
			transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_OBJECTS_STORE)).get(objectId)
		);
		const classified = classifyPersistedState({
			kind: "head",
			objectId,
			row: row === undefined ? null : { objectId: rowProperty(row, "objectId"), record: rowProperty(row, "record") },
		});
		if (!classified.ok) return classified;
		if (classified.value.kind !== "head") throw new Error("persisted classifier returned the wrong fact kind");
		return {
			ok: true,
			value: {
				fact: { headRecord: classified.value.record, kind: "head", objectId },
				head: classified.value.head,
			},
		};
	}

	private async requiredHeadObservation(
		transaction: IDBTransaction,
		objectId: StorageObjectId
	): Promise<TransactionHeadObservation> {
		const observed = await this.observeHead(transaction, objectId);
		if (!observed.ok) throw new PersistedStorageError(observed.reason);
		return observed.value;
	}

	private async ensureCertificate(
		transaction: IDBTransaction,
		headObservation: TransactionHeadObservation,
		required: boolean
	): Promise<StoreResult<undefined>> {
		const objectId = headObservation.fact.objectId;
		if (this.recoveryCertificates.get(objectId) === headFingerprint(headObservation.head))
			return { ok: true, value: undefined };
		if (!required && !this.recoveryCertificates.has(objectId)) return { ok: true, value: undefined };
		const recovered = await this.recoverWithinTransaction(transaction, objectId, headObservation);
		if (!recovered.ok) return recovered;
		this.recoveryCertificates.set(objectId, headFingerprint(recovered.value.head));
		return { ok: true, value: undefined };
	}

	private async recoverWithinTransaction(
		transaction: IDBTransaction,
		objectId: StorageObjectId,
		headObservation?: TransactionHeadObservation
	): Promise<StoreResult<ActiveGenerationSnapshot>> {
		const observed: TransactionHeadObservationResult =
			headObservation === undefined
				? await this.observeHead(transaction, objectId)
				: { ok: true, value: headObservation };
		if (!observed.ok) return observed;
		if (observed.value.fact.objectId !== objectId)
			throw new Error("transaction head observation has the wrong object scope");
		let after: GenerationId | null = null;
		let adopted: GenerationRecord | null = null;
		let count = 0;
		let failure: "NON_CANONICAL_RECORD" | "UNSUPPORTED_STORAGE_SCHEMA" | undefined;
		for (;;) {
			const rows = await this.request(
				transaction
					.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_GENERATIONS_STORE))
					.getAll(generationPageRange(objectId, after), 129)
			);
			for (const row of rows) {
				const classified = classifyPersistedState({
					kind: "generation",
					objectId,
					row: {
						objectId: rowProperty(row, "objectId"),
						generationId: rowProperty(row, "generationId"),
						record: rowProperty(row, "record"),
					},
				});
				if (!classified.ok)
					failure =
						failure === "UNSUPPORTED_STORAGE_SCHEMA" || classified.reason === "UNSUPPORTED_STORAGE_SCHEMA"
							? "UNSUPPORTED_STORAGE_SCHEMA"
							: "NON_CANONICAL_RECORD";
				else if (classified.value.kind === "generation" && classified.value.generation.state === "Adopted") {
					count++;
					adopted ??= classified.value.generation;
				}
			}
			if (rows.length < 129) break;
			const last = rowProperty(rows.at(-1), "generationId");
			if (typeof last !== "string") return { ok: false, reason: "NON_CANONICAL_RECORD" };
			after = last as GenerationId;
		}
		if (failure !== undefined) return { ok: false, reason: failure };
		const head = observed.value.head;
		if (head.kind === "none")
			return count === 0
				? {
						ok: true,
						value: { kind: "empty", head, adoptedGeneration: null, recomputedClosureDigest: null, references: [] },
					}
				: { ok: false, reason: "NON_CANONICAL_RECORD" };
		if (
			count !== 1 ||
			adopted === null ||
			adopted.generationId !== head.generationId ||
			adopted.closureDigest !== head.closureDigest
		)
			return { ok: false, reason: "NON_CANONICAL_RECORD" };
		const verified = await this.verifyClosure(transaction, objectId, adopted, "adopted");
		if (!verified.ok) return verified;
		return {
			ok: true,
			value: {
				kind: "active",
				head: { ...head },
				adoptedGeneration: {
					...adopted,
					baseExpectedHead: { ...adopted.baseExpectedHead },
					closure: adopted.closure.map((r) => ({ ...r })),
				},
				recomputedClosureDigest: adopted.closureDigest,
				references: adopted.closure.map((r) => ({ ...r })),
			},
		};
	}

	private async loadGeneration(
		transaction: IDBTransaction,
		objectId: StorageObjectId,
		generationId: GenerationId,
		facts: StorageAdapterFact[]
	): Promise<void> {
		const row = await this.request(
			transaction
				.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_GENERATIONS_STORE))
				.get([objectId, generationId])
		);
		if (row === undefined) {
			facts.push({ kind: "generation", objectId, generationId, generationRecord: null });
			return;
		}
		const classified = classifyPersistedState({
			kind: "generation",
			objectId,
			row: {
				objectId: rowProperty(row, "objectId"),
				generationId: rowProperty(row, "generationId"),
				record: rowProperty(row, "record"),
			},
		});
		if (!classified.ok) throw new PersistedStorageError(classified.reason);
		if (classified.value.kind !== "generation") throw new Error("wrong classifier kind");
		facts.push({ kind: "generation", objectId, generationId, generationRecord: classified.value.record });
	}

	private async verifyCandidate(
		transaction: IDBTransaction,
		objectId: StorageObjectId,
		generationId: GenerationId,
		facts: readonly StorageAdapterFact[]
	): Promise<StoreResult<unknown> | undefined> {
		const fact = facts.find(
			(value): value is Extract<StorageAdapterFact, { kind: "generation" }> =>
				value.kind === "generation" && value.objectId === objectId && value.generationId === generationId
		);
		if (fact?.generationRecord === null || fact === undefined) return undefined;
		const decoded = decodeGenerationRecordV1(fact.generationRecord);
		if (!decoded.ok) return { ok: false, reason: "NON_CANONICAL_RECORD" };
		return this.verifyClosure(transaction, objectId, decoded.value, "candidate");
	}

	private async verifyClosure(
		transaction: IDBTransaction,
		objectId: StorageObjectId,
		generation: GenerationRecord,
		mode: "adopted" | "candidate"
	): Promise<StoreResult<unknown>> {
		const VERIFY_CLOSURE_PREFETCH_MAX_ITEMS = 8;
		const VERIFY_CLOSURE_PREFETCH_MAX_BYTES = 1024 * 1024;
		const session = storageAdapterClosureVerifier.start(generation, mode);
		const promotionsStore = transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_PROMOTIONS_STORE));
		const blobsStore = transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_BLOBS_STORE));
		const closure = generation.closure;
		const prefetched = new Map<
			number,
			{
				digest: string;
				byteLength: number;
				promotion: Promise<unknown> | undefined;
				blob: Promise<unknown> | undefined;
			}
		>();
		let currentIndex = 0;
		let nextPrefetchIndex = 0;
		let prefetchedBytes = 0;
		const enqueueWindow = (): void => {
			while (nextPrefetchIndex < closure.length && prefetched.size < VERIFY_CLOSURE_PREFETCH_MAX_ITEMS) {
				const ref = closure[nextPrefetchIndex];
				if (ref === undefined) break;
				const refBytes = Math.max(0, ref.byteLength);
				if (prefetched.size > 0 && prefetchedBytes + refBytes > VERIFY_CLOSURE_PREFETCH_MAX_BYTES) break;
				const promotion = requestValue(promotionsStore.getKey([objectId, generation.generationId, ref.digest]));
				silenceUnhandledRejection(promotion);
				const blob = requestValue(blobsStore.get(ref.digest));
				silenceUnhandledRejection(blob);
				prefetched.set(nextPrefetchIndex, {
					digest: ref.digest,
					byteLength: refBytes,
					promotion,
					blob,
				});
				prefetchedBytes += refBytes;
				nextPrefetchIndex += 1;
			}
		};
		try {
			for (;;) {
				if (this.lifecycle.isPoisoned()) throw new PoisonedOperationError();
				const verificationRequest = storageAdapterClosureVerifier.next(session);
				if (verificationRequest === null) return storageAdapterClosureVerifier.finish(session);
				enqueueWindow();
				const entry = prefetched.get(currentIndex);
				if (verificationRequest.kind === "promotion") {
					const pending =
						entry !== undefined && entry.digest === verificationRequest.reference.digest ? entry.promotion : undefined;
					if (entry !== undefined) entry.promotion = undefined;
					const result = await (pending ??
						requestValue(
							promotionsStore.getKey([objectId, generation.generationId, verificationRequest.reference.digest])
						));
					storageAdapterClosureVerifier.acceptPromotion(session, result !== undefined);
				} else {
					const pending =
						entry !== undefined && entry.digest === verificationRequest.reference.digest ? entry.blob : undefined;
					if (entry !== undefined) {
						prefetched.delete(currentIndex);
						prefetchedBytes -= entry.byteLength;
					}
					currentIndex += 1;
					const result = await (pending ?? requestValue(blobsStore.get(verificationRequest.reference.digest)));
					storageAdapterClosureVerifier.acceptBlob(session, result === undefined ? null : rowProperty(result, "bytes"));
				}
			}
		} finally {
			prefetched.clear();
		}
	}

	private async applyWrites(transaction: IDBTransaction, evaluation: StorageAdapterEvaluation): Promise<void> {
		for (const write of evaluation.writes) {
			if (write.kind === "insert-blob") {
				recordSameTransactionBlob(transaction, write.digest, new Uint8Array(write.bytes));
			}
		}
		if (evaluation.writes.length <= 1) {
			for (const write of evaluation.writes) await this.applyWrite(transaction, write);
			return;
		}
		await Promise.all(evaluation.writes.map((write) => this.applyWrite(transaction, write)));
	}

	private async applyWrite(transaction: IDBTransaction, write: StorageAdapterWrite): Promise<void> {
		switch (write.kind) {
			case "replace-generation":
				await requestValue(
					transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_GENERATIONS_STORE)).put({
						generationId: write.generationId,
						objectId: write.objectId,
						record: new Uint8Array(write.record),
					})
				);
				return;
			case "replace-head":
				await requestValue(
					transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_OBJECTS_STORE)).put({
						objectId: write.objectId,
						record: new Uint8Array(write.record),
					})
				);
				return;
			case "insert-blob":
				await requestValue(
					transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_BLOBS_STORE)).add({
						bytes: new Uint8Array(write.bytes),
						digest: write.digest,
					})
				);
				return;
			case "insert-promotion":
				await requestValue(
					transaction.objectStore(roomStoreName(transaction.db, "ahe", PHASE_2D_PROMOTIONS_STORE)).add({
						digest: write.digest,
						generationId: write.generationId,
						objectId: write.objectId,
					})
				);
		}
	}
}

function isMutation(kind: StorageAdapterCommand["kind"]): kind is Phase2dMutationOperation {
	return kind !== "readHead" && kind !== "readGenerationPage" && kind !== "getBlob";
}

function allAuthorityStores(): string[] {
	return [PHASE_2D_BLOBS_STORE, PHASE_2D_GENERATIONS_STORE, PHASE_2D_OBJECTS_STORE, PHASE_2D_PROMOTIONS_STORE];
}

function commandWithKind(kind: StorageAdapterCommand["kind"], input: unknown): unknown {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return { kind, invalidInput: input };
	const descriptors = Object.getOwnPropertyDescriptors(input);
	if (Object.prototype.hasOwnProperty.call(descriptors, "kind")) return { kind, invalidInput: true };
	const command = { kind } as Record<PropertyKey, unknown>;
	Object.defineProperties(command, descriptors);
	return command;
}

function generationPrefix(objectId: StorageObjectId): IDBKeyRange {
	return IDBKeyRange.bound([objectId], [objectId, []]);
}

function generationPageRange(objectId: StorageObjectId, afterGenerationId: GenerationId | null): IDBKeyRange {
	return afterGenerationId === null
		? generationPrefix(objectId)
		: IDBKeyRange.bound([objectId, afterGenerationId], [objectId, []], true, false);
}

function rowProperty(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function silenceUnhandledRejection(promise: Promise<unknown>): void {
	void promise.then(
		() => undefined,
		() => undefined
	);
}

function copyPresenceDigests(value: unknown): readonly BlobDigest[] | undefined {
	if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
	const keys = Reflect.ownKeys(value);
	if (keys.length !== value.length + 1 || !keys.includes("length")) return undefined;
	const copied: BlobDigest[] = [];
	for (let index = 0; index < value.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
			return undefined;
		}
		const parsed = typeof descriptor.value === "string" ? parseBlobDigest(descriptor.value) : undefined;
		if (parsed?.ok !== true) return undefined;
		copied.push(parsed.value);
	}
	return copied;
}

function boundGenerationRecord(row: unknown, objectId: StorageObjectId): Uint8Array {
	const classified = classifyPersistedState({
		kind: "generation",
		objectId,
		row: {
			generationId: rowProperty(row, "generationId"),
			objectId: rowProperty(row, "objectId"),
			record: rowProperty(row, "record"),
		},
	});
	if (!classified.ok) throw new PersistedStorageError(classified.reason);
	if (classified.value.kind !== "generation") throw new Error("persisted classifier returned the wrong fact kind");
	return classified.value.record;
}

function promotionKey(value: { objectId: StorageObjectId; generationId: GenerationId; digest: BlobDigest }): string {
	return `${value.objectId}\0${value.generationId}\0${value.digest}`;
}

function headFingerprint(head: ExpectedHead): string {
	return head.kind === "none"
		? `none\0${head.objectId}`
		: `present\0${head.objectId}\0${head.generationId}\0${head.revision}\0${head.closureDigest}`;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.addEventListener("success", () => resolve(request.result), { once: true });
		request.addEventListener("error", () => reject(request.error ?? new Error("IndexedDB request failed")), {
			once: true,
		});
	});
}

async function joinTransactionOutcome(
	transaction: IDBTransaction | undefined,
	completion: Promise<TransactionOutcome>
): Promise<TransactionOutcome> {
	if (transaction !== undefined && isNativeReadReservationTransaction(transaction)) {
		try {
			await nativeReadReservationCheck(transaction);
			return { ok: true };
		} catch (cause) {
			return { ok: false, cause };
		}
	}
	return completion;
}

function transactionOutcome(transaction: IDBTransaction): Promise<TransactionOutcome> {
	if (isNativeReadReservationTransaction(transaction)) return Promise.resolve({ ok: true });
	return new Promise((resolve) => {
		let observedError: unknown;
		transaction.addEventListener("complete", () => resolve({ ok: true }), { once: true });
		transaction.addEventListener(
			"abort",
			() =>
				resolve({
					cause: transaction.error ?? observedError ?? new Error("IndexedDB transaction aborted"),
					ok: false,
				}),
			{ once: true }
		);
		transaction.addEventListener(
			"error",
			() => {
				observedError ??= transaction.error ?? new Error("IndexedDB transaction failed");
			},
			{ once: true }
		);
	});
}

function abortIfActive(transaction: IDBTransaction): void {
	if (isNativeReadReservationTransaction(transaction)) return;
	try {
		transaction.abort();
	} catch {
		// The original semantic or substrate failure remains authoritative.
	}
}

function substrateFailure(cause: unknown): StoreResult<never> {
	return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
}

function freezeRecoverySnapshot(snapshot: ActiveGenerationSnapshot): ActiveGenerationSnapshot {
	if (snapshot.kind === "empty") {
		return Object.freeze({
			...snapshot,
			head: Object.freeze({ ...snapshot.head }),
			references: Object.freeze([] as []),
		});
	}
	const adoptedGeneration = Object.freeze({
		...snapshot.adoptedGeneration,
		baseExpectedHead: Object.freeze({ ...snapshot.adoptedGeneration.baseExpectedHead }),
		closure: Object.freeze(snapshot.adoptedGeneration.closure.map((reference) => Object.freeze({ ...reference }))),
	});
	return Object.freeze({
		...snapshot,
		head: Object.freeze({ ...snapshot.head }),
		adoptedGeneration,
		references: Object.freeze(snapshot.references.map((reference) => Object.freeze({ ...reference }))),
	});
}

/**
 * Creates the production IndexedDB durable store.
 * @param options - Isolated schema-owned database options.
 * @returns A strict durable-store adapter over one validated connection.
 */
export async function createBrowserAheDurableStore(
	options: BrowserAheDurableStoreOptions
): Promise<BrowserAheDurableStore> {
	const lifecycle = new IdbAdapterLifecycle();
	const opaqueDatabase = await openPhase2dInternalDatabase(options, () => {
		void lifecycle.close().catch(() => undefined);
	});
	lifecycle.attach(opaqueDatabase as IDBDatabase);
	const store = new IdbAheDurableStore(lifecycle);
	registerBrowserAheReclamationMaintenance(store, lifecycle, options.databaseName);
	return store;
}

/**
 * Creates the AHE durable store inside a ready version-7 room database (slice 14a).
 * The store keeps every operation, row format and refusal of the dedicated store; only
 * its stores live in the `ahe:` namespace of the room database and its held read
 * views cover only that namespace. It never creates or upgrades the room database.
 * @param options - The room database name.
 * @returns A strict durable-store adapter over its own room connection.
 */
export async function createBrowserRoomAheDurableStore(
	options: BrowserAheDurableStoreOptions
): Promise<BrowserAheDurableStore> {
	if (options === null || typeof options !== "object" || typeof options.databaseName !== "string")
		throw new TypeError("INVALID_ARGUMENT");
	const databaseName = options.databaseName;
	const lifecycle = new IdbAdapterLifecycle();
	const database = await openBrowserRoomOwnerConnection(databaseName, "ahe", () => {
		void lifecycle.close().catch(() => undefined);
	});
	lifecycle.attach(database);
	const store = new IdbAheDurableStore(lifecycle);
	store.attachRoomSharedReadParticipant(database);
	// The dispatch identity of the dedicated `${N}--ahe` database is kept for the room namespace.
	registerBrowserAheReclamationMaintenance(store, lifecycle, `${databaseName}--ahe`);
	roomAheStores.set(store, databaseName);
	return store;
}

// Genuine room-mode AHE stores, keyed by store, with their room database name.
const roomAheStores = new WeakMap<object, string>();

/**
 * Slice 14a: the AHE retirement acquisition inside a room retirement session. Only
 * the exact genuine room-mode store of the session's own database is accepted.
 * @param store - Candidate AHE store.
 * @param databaseName - The session's room database.
 * @param session - The open room retirement session.
 * @param objectId - Exact object address; its command preparation validates it.
 * @returns The original retirement read bound to the session. The packed root
 * declarations stay free of retirement names; the maintenance entry types it.
 */
export function acquireBrowserRoomAheRetirement(
	store: unknown,
	databaseName: string,
	session: RoomRetirementSession,
	objectId: string
): Promise<unknown> {
	if (!(store instanceof IdbAheDurableStore) || roomAheStores.get(store) !== databaseName)
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	return store.acquireRetirementControlInSession(session, objectId as StorageObjectId);
}

/**
 * Slice 14b: whether a candidate is a genuine room-mode AHE store of the given room
 * database (the AHE retention section acts only for such a store). Identity only.
 * @param store - Candidate AHE store.
 * @param databaseName - The session's room database.
 * @returns Whether the store is that room's genuine AHE store.
 */
export function isBrowserRoomAheStore(store: unknown, databaseName: string): boolean {
	return store instanceof IdbAheDurableStore && roomAheStores.get(store) === databaseName;
}
