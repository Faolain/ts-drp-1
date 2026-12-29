import { encodeCanonical } from "@ts-drp/canonical";
import { backgroundCheckpoint } from "@ts-drp/node/cooperative-work";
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
	parseGenerationId,
	type PresentHead,
	type StorageObjectId,
	type StoreCapabilities,
	type StoreResult,
} from "@ts-drp/storage";
import {
	boundedActiveReadSteps,
	boundedHeadSteps,
	BoundedReadBudgetError,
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
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { NodeNativeReadPort, SqliteAheDurableStoreOptions } from "../index.js";
import { applyNodeBoundedAheReclamation, registerNodeAheReclamationMaintenance } from "./ahe-reclamation.js";
import { loadNodeBoundedReadRequest } from "./bounded-read.js";
import { afterBackgroundSlice } from "./host-slice.js";
import type { LocalSessionLifetime } from "./local-session-lifetime.js";
import { enforceNativeLocalSessionFile, nativeLocalSessionSchemaExtraRows } from "./local-session-lifetime.js";
import { captureSqliteReadReservationObject, SqliteNativeReadReservationOwner } from "./native-read-reservation.js";
import { nativeWriterHeld, nativeWriterWaits } from "./native-writer-gate.js";
import {
	admitNodeRetirementControl,
	advanceNodeRetirementControl,
	type NodeRetirementControlRecord,
	readNodeRetirementControl,
	readNodeRetirementControlRecord,
} from "./retirement-control.js";
import {
	acquireNodeRoomOwnerWriteLockSync,
	aheTablesFor,
	isNodeRoomConnection,
	NodeRoomOwnerReadReservation,
	nodeRoomOwnerWriteFiles,
	type NodeRoomRetirementSession,
	openNodeRoomOwnerDatabase,
} from "./room-database.js";
import { hasExpectedPhysicalSchema, SCHEMA } from "./schema-sqlite.js";
import { sqliteFilename } from "./sqlite-filename.js";
import { connectionRevision, HeldRevision, RevisionReadMemo, sameReadResult } from "./sqlite-revision.js";
import { cachedStatement } from "./sqlite-statement-cache.js";
import { enterWalMode } from "./sqlite-wal.js";

export type SqliteMutationOperation = Exclude<
	StorageAdapterCommand["kind"],
	"getBlob" | "readGenerationPage" | "readHead"
>;

export type SqliteMutationFault = (
	checkpoint: Readonly<{ readonly edge: "before-commit"; readonly operation: "beginGeneration" }>
) => void;

export type SqliteMutationStatement =
	| "blob-insert"
	| "generation-insert"
	| "generation-update"
	| "head-upsert"
	| "object-ensure"
	| "promotion-insert";

export type SqliteCrashCheckpoint =
	| Readonly<{
			edge: "after-statement";
			occurrence: number;
			operation: SqliteMutationOperation;
			statement: SqliteMutationStatement;
	  }>
	| Readonly<{ edge: "after-commit" | "before-commit"; operation: SqliteMutationOperation }>;

export type SqliteCrashCheckpointObserver = (checkpoint: SqliteCrashCheckpoint) => void;

export type SqlitePragma = "foreign_keys" | "integrity_check" | "journal_mode" | "synchronous";

export type SqliteScaffoldInstrumentation = Readonly<{
	attemptInvalidForeignKeyInsert(): void;
	readPragma(pragma: SqlitePragma): unknown;
	store: AheBoundedRecoveryRoleStore & NodeNativeReadPort;
}>;

const STRICT_CAPABILITIES: Readonly<StoreCapabilities> = Object.freeze({
	durability: "strict",
	signingEligibility: "backend-capability-required",
});

type DatabaseRow = Record<string, unknown>;

// The capability by which every durable store stages a whole generation in one transaction.
const AHE_STAGED_GENERATION_BATCH_SYMBOL: unique symbol = Symbol.for(
	"ts-drp.storage-browser.aheCommitStagedGenerationBatch"
);

type AheStagedGenerationStep = "beginGeneration" | "putCachedBlob" | "promoteReference" | "completeGeneration";

interface AheStagedGenerationBatchInput {
	readonly objectId: StorageObjectId;
	readonly generationId: GenerationId;
	readonly baseExpectedHead?: ExpectedHead;
	readonly closure?: readonly GenerationRef[];
	readonly blobs: readonly Readonly<{ digest: BlobDigest; bytes: Uint8Array }>[];
	readonly promotedDigests: readonly BlobDigest[];
}

type AheStagedGenerationBatchResult =
	| Readonly<{
			ok: true;
			value: Readonly<{ generation: GenerationRecord; stepResults: readonly StoreResult<unknown>[] }>;
	  }>
	| (Extract<StoreResult<never>, { ok: false }> &
			Readonly<{ failedStepKind?: AheStagedGenerationStep; failedStepIndex?: number }>);

type HeldAheRetirementAdmissionImage = Readonly<{
	lease: NonNullable<ReturnType<SqliteNativeReadReservationOwner["current"]>>;
	objectId: StorageObjectId;
	controlBytes: Uint8Array | null;
	head: ExpectedHead;
	imageDigest: string;
	metadataBytes: number;
}>;

/** Carries a refused (never remembered) read out of RevisionReadMemo.load. */
const REVISION_READ_REFUSED = Object.freeze({});
/**
 * Debug mode (delta OQ2b, coordinator decision B): every revision-proven answer (a remembered read, a role currency
 * check proven by the revision) is cross-checked by the whole read it replaces, and refuses on divergence.
 */
const REVISION_CROSS_CHECK = process.env.TS_DRP_REVISION_CROSS_CHECK === "1";
/**
 * The exact identity of one retirement-control admission (admitNodeRetirementControl): the bounded native image of
 * `objectId` read on this connection and the charge of `bytes` (only its length enters the admission).
 * @param objectId - The admitted object.
 * @param bytes - The proposed or held control bytes, or null for observed absence.
 * @returns The memo key.
 */
const retirementAdmissionKey = (objectId: StorageObjectId, bytes: Uint8Array | null): string =>
	`retirement-admission:${bytes === null ? "absent" : String(bytes.byteLength)}:${objectId}`;
class SqliteAheDurableStore implements AheBoundedRecoveryRoleStore {
	public readonly capabilities = STRICT_CAPABILITIES;
	private locallyClosed = false;
	private get closed(): boolean {
		if (this.locallyClosed) return true;
		this.session?.assertCurrent();
		return false;
	}
	private poisoned = false;
	private boundedReads = 0;
	private boundedClose: Promise<void> | undefined;
	private resolveBoundedClose: (() => void) | undefined;
	private readonly recoveryCertificates = new Map<StorageObjectId, string>();
	private readonly readReservations: SqliteNativeReadReservationOwner | NodeRoomOwnerReadReservation;
	readonly #filename: string;
	readonly #roomMode: boolean;
	// What one write takes, in one frame with its BEGIN (#afterWriterFree).
	readonly #writeFiles: readonly string[];
	#heldRetirementImage?: HeldAheRetirementAdmissionImage;
	// AHE reads answered by this connection's exact revision (ahe-admission-image-revision-memo.qnt): every creator
	// quote reads the retirement admission image, which changes only when the AHE file does (adoption, retirement,
	// a control write), never with an ordinary move. Remembered only inside read transactions on this connection;
	// a new connection (and a poison latch) starts with none (G11). A refused read is never remembered.
	// Delta Q5 (held-exclusion-currency.qnt, store reads): while this store's native read reservation is held no
	// connection can commit to the AHE file, so the revision this connection reads once inside the hold answers its
	// memo and its currency checks for the rest of the hold. Dropped before any write transaction on this connection.
	readonly #heldRevision = new HeldRevision(connectionRevision);
	readonly #revisionReads = new RevisionReadMemo(16, 64 * 1024 * 1024, this.#heldRevision);

	public constructor(
		private connection: DatabaseSync,
		filename: string,
		private readonly fault?: SqliteMutationFault,
		private readonly crashObserver?: SqliteCrashCheckpointObserver,
		private readonly session?: LocalSessionLifetime
	) {
		this.#filename = filename;
		this.#roomMode = isNodeRoomConnection(connection);
		this.#writeFiles = this.#roomMode ? nodeRoomOwnerWriteFiles(filename, "ahe") : [filename];
		// Every retained replay turn and the steady move path take this reservation. Without a disposable session it
		// reuses one idle private connection (owner decision 2026-12-03, decision row 121): a native close failure
		// of that connection is this store's close rejection, not a release's.
		// The same rule is delta C1 (row 137, formal/native-read-reservation-session-reuse.qnt).
		this.readReservations = this.#roomMode
			? new NodeRoomOwnerReadReservation(filename, "ahe")
			: new SqliteNativeReadReservationOwner(filename, session, { keepIdle: true });
		registerNodeAheReclamationMaintenance(this, connection, {
			isClosed: () => this.closed,
			isPoisoned: () => this.poisoned,
			latchPoison: () => {
				this.poisoned = true;
				this.recoveryCertificates.clear();
				this.#revisionReads.clear();
				this.#heldRevision.drop();
			},
		});
	}

	public applyRoomRetirementCommands(
		writer: DatabaseSync,
		objectId: StorageObjectId,
		mutation: Exclude<AheRetirementNativeMutation, { readonly kind: "reclaim" }>
	): StoreResult<void> {
		const saved = this.connection;
		this.connection = writer;
		try {
			for (const command of aheRetirementNativeCommands(mutation)) {
				const prepared = prepareStorageAdapterCommand(command);
				if (!prepared.ok) return prepared;
				const facts = this.loadFacts(prepared.value);
				let evaluation = evaluateStorageAdapterCommand(prepared.value, facts);
				if (prepared.value.command.kind === "completeGeneration" || prepared.value.command.kind === "swapHead") {
					const authorized = this.verifyCandidate(objectId, mutation.material.generationId, facts);
					if (!authorized?.ok) return authorized ?? { ok: false, reason: "INVALID_ARGUMENT" };
					evaluation = evaluateStorageAdapterCommand(prepared.value, facts, authorized.value);
				}
				if (!evaluation.result.ok) return evaluation.result;
				this.applyWrites(evaluation, prepared.value.command.kind as SqliteMutationOperation);
			}
			return { ok: true, value: undefined };
		} finally {
			this.connection = saved;
		}
	}

	public async acquireNativeReadReservation(
		input: Readonly<{ objectId: string }>
	): ReturnType<SqliteNativeReadReservationOwner["acquire"]> {
		const objectId = captureSqliteReadReservationObject(input);
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) throw new TypeError("INVALID_ARGUMENT");
		const turn = backgroundCheckpoint();
		if (turn !== undefined) await turn;
		if (this.closed) throw new Error("STORE_CLOSED");
		if (this.poisoned) throw new Error("STORE_POISONED");
		this.#heldRetirementImage = undefined;
		const original = await this.readReservations.acquire();
		return Object.freeze({
			check: () => original.check(),
			release: () => {
				this.#heldRetirementImage = undefined;
				return original.release();
			},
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

	public readHead(objectId: StorageObjectId): Promise<StoreResult<ExpectedHead>> {
		return this.run(commandWithKind("readHead", { objectId })) as Promise<StoreResult<ExpectedHead>>;
	}

	public readRetirementControl(objectId: StorageObjectId): Promise<StoreResult<AheRetirementControl | null>> {
		return afterBackgroundSlice(() => this.readRetirementControlNow(objectId));
	}

	private readRetirementControlNow(objectId: StorageObjectId): Promise<StoreResult<AheRetirementControl | null>> {
		const input = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!input.ok) return Promise.resolve(input);
		if (this.closed) return Promise.resolve({ ok: false, reason: "STORE_CLOSED" });
		if (this.poisoned) return Promise.resolve({ ok: false, reason: "STORE_POISONED" });
		let active = false;
		try {
			this.connection.exec("BEGIN");
			active = true;
			const value = this.readControl(objectId);
			this.connection.exec("COMMIT");
			active = false;
			return Promise.resolve({ ok: true, value });
		} catch (cause) {
			if (active)
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* preserve failure */
				}
			return Promise.resolve({ ok: false, reason: "SUBSTRATE_FAILURE", cause });
		}
	}

	public readRetirementImage(
		objectId: StorageObjectId
	): Promise<StoreResult<Pick<AheRetirementControlRead, "control" | "head" | "imageDigest" | "metadataBytes">>> {
		return afterBackgroundSlice(() => this.readRetirementImagePoint(objectId, false));
	}

	public readRetirementAdmissionImage(objectId: StorageObjectId): Promise<StoreResult<AheRetirementAdmissionImage>> {
		return afterBackgroundSlice(() => this.readRetirementImagePoint(objectId, true));
	}

	private readRetirementImagePoint(
		objectId: StorageObjectId,
		allowAbsent: false
	): Promise<StoreResult<Pick<AheRetirementControlRead, "control" | "head" | "imageDigest" | "metadataBytes">>>;
	private readRetirementImagePoint(
		objectId: StorageObjectId,
		allowAbsent: true
	): Promise<StoreResult<AheRetirementAdmissionImage>>;
	private async readRetirementImagePoint(
		objectId: StorageObjectId,
		allowAbsent: boolean
	): Promise<StoreResult<AheRetirementAdmissionImage>> {
		const input = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!input.ok) return Promise.resolve(input);
		if (this.closed) return Promise.resolve({ ok: false, reason: "STORE_CLOSED" });
		if (this.poisoned) return Promise.resolve({ ok: false, reason: "STORE_POISONED" });
		let active = false;
		try {
			const lease = this.readReservations.current();
			if (lease !== undefined) {
				await lease.check();
				if (this.readReservations.current() !== lease) throw new Error("NATIVE_READ_RESERVATION_LOST");
				const prior = this.#heldRetirementImage;
				if (prior?.lease === lease && prior.objectId === objectId) {
					await lease.check();
					if (this.closed) return { ok: false, reason: "STORE_CLOSED" };
					if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
					if (this.readReservations.current() !== lease) throw new Error("NATIVE_READ_RESERVATION_LOST");
					if (!allowAbsent && prior.controlBytes === null) return { ok: false, reason: "INVALID_ARGUMENT" };
					return this.detachedHeldRetirementImage(prior);
				}
			} else this.#heldRetirementImage = undefined;
			// Taken before BEGIN (no await between): the read transaction begins inside this proven hold.
			const hold = lease === undefined ? undefined : this.readReservations.heldProof();
			this.connection.exec("BEGIN");
			active = true;
			const read = this.revisionRead(`admission-image:${allowAbsent ? "absent" : "present"}:${objectId}`, hold, () => {
				const record = this.readControlRecord(objectId),
					control = record?.control ?? null;
				if (control === null && !allowAbsent) return { ok: false, reason: "INVALID_ARGUMENT" } as const;
				// The held row bytes are the verified canonical encoding of `control`.
				const bytes = record?.bytes ?? null,
					head = this.readHeadWithinTransaction(objectId),
					image = admitNodeRetirementControl(this.connection, objectId, bytes);
				if (!head.ok) return head;
				if (!image.ok) return image;
				return { ok: true, value: { control, bytes, head: head.value, imageDigest: image.value.imageDigest } } as const;
			});
			this.connection.exec("COMMIT");
			active = false;
			if (!read.ok) return read;
			const { control, bytes } = read.value,
				head = { ok: true as const, value: read.value.head },
				image = { ok: true as const, value: { imageDigest: read.value.imageDigest } };
			if (lease !== undefined) {
				await lease.check();
				if (this.closed) return { ok: false, reason: "STORE_CLOSED" };
				if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
				if (this.readReservations.current() !== lease) throw new Error("NATIVE_READ_RESERVATION_LOST");
				const admitted = Object.freeze({
					lease,
					objectId,
					controlBytes: bytes,
					head: Object.freeze({ ...head.value }),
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
					head: head.value,
					imageDigest: image.value.imageDigest,
					metadataBytes: bytes?.byteLength ?? 0,
				}),
			};
		} catch (cause) {
			if (active)
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* Preserve original failure. */
				}
			return Promise.resolve({ ok: false, reason: "SUBSTRATE_FAILURE", cause });
		}
	}

	public acquireRetirementControl(objectId: StorageObjectId): Promise<StoreResult<AheRetirementControlRead>> {
		return afterBackgroundSlice(() =>
			this.#roomMode
				? this.#afterWriterFree(() => this.acquireRetirementControlSync(objectId))
				: this.acquireRetirementControlNow(objectId)
		);
	}

	private acquireRetirementControlNow(objectId: StorageObjectId): Promise<StoreResult<AheRetirementControlRead>> {
		return Promise.resolve(this.acquireRetirementControlSync(objectId));
	}

	private acquireRetirementControlSync(objectId: StorageObjectId): StoreResult<AheRetirementControlRead> {
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) return prepared;
		if (this.closed) return { ok: false, reason: "STORE_CLOSED" };
		if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
		const t = aheTablesFor(this.connection);
		let active = false;
		try {
			this.#heldRevision.drop();
			this.connection.exec("BEGIN IMMEDIATE");
			active = true;
			const head = this.readHeadWithinTransaction(objectId);
			if (!head.ok) {
				this.connection.exec("ROLLBACK");
				active = false;
				return head;
			}
			const record = this.readControlRecord(objectId);
			let control = record?.control ?? null;
			const absent = control === null;
			if (control === null) {
				control = {
					kind: "ahe-retirement-control-2",
					objectId,
					incarnation: randomBytes(32).toString("hex"),
					revision: 0,
					sequence: 0,
					active: null,
					completed: null,
				};
			}
			// An existing row's held bytes are the verified canonical encoding of `control`.
			const expected = record?.bytes ?? encodeAheRetirementControl(control);
			// Decision row 234 (formal/ahe-retirement-admission-memo.qnt): no write precedes this point in the
			// transaction, so the admission is the connection's exact-revision memo answer when nothing changed.
			const admitted = this.revisionRead(retirementAdmissionKey(objectId, expected), undefined, () =>
				admitNodeRetirementControl(this.connection, objectId, expected)
			);
			if (!admitted.ok) {
				this.connection.exec("ROLLBACK");
				active = false;
				this.latchBoundedFailure(admitted);
				return admitted;
			}
			if (absent) {
				const insert = cachedStatement(
					this.connection,
					`INSERT INTO ${t.retirementControls}(object_id, record) VALUES (?, ?)`
				).run(objectId, expected);
				requireOneChange(insert.changes, "retirement control initialization");
			}
			const expectedHead = headFingerprint(head.value);
			this.connection.exec("COMMIT");
			active = false;
			return {
				ok: true,
				value: createAheRetirementControlRead(
					control,
					head.value,
					admitted.value.imageDigest,
					(next, mutation) =>
						afterBackgroundSlice(() =>
							this.#roomMode
								? this.#afterWriterFree(() =>
										this.compareControl(objectId, expected, expectedHead, admitted.value.imageDigest, next, mutation)
									)
								: Promise.resolve(
										this.compareControl(objectId, expected, expectedHead, admitted.value.imageDigest, next, mutation)
									)
						),
					this,
					expected
				),
			};
		} catch (cause) {
			if (active) {
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* preserve primary */
				}
			}
			if (cause instanceof PersistedStorageError) {
				this.poisoned = true;
				return { ok: false, reason: cause.reason };
			}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	}

	private readControl(objectId: StorageObjectId): AheRetirementControl | null {
		return readNodeRetirementControl(this.connection, objectId);
	}

	private readControlRecord(objectId: StorageObjectId): NodeRetirementControlRecord | null {
		return readNodeRetirementControlRecord(this.connection, objectId);
	}

	private compareControl(
		objectId: StorageObjectId,
		expected: Uint8Array,
		expectedHead: string,
		expectedImageDigest: string,
		next: AheRetirementControl,
		mutation?: AheRetirementNativeMutation
	): StoreResult<AheRetirementControl> {
		if (this.closed) return { ok: false, reason: "STORE_CLOSED" };
		if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
		let active = false;
		let postimage: string | undefined;
		try {
			this.#heldRevision.drop();
			this.connection.exec("BEGIN IMMEDIATE");
			active = true;
			const currentRecord = this.readControlRecord(objectId),
				current = currentRecord?.control ?? null,
				head = this.readHeadWithinTransaction(objectId);
			if (!head.ok) {
				this.connection.exec("ROLLBACK");
				active = false;
				return head;
			}
			if (
				current === null ||
				currentRecord === null ||
				!Buffer.from(currentRecord.bytes).equals(expected) ||
				headFingerprint(head.value) !== expectedHead
			) {
				this.connection.exec("ROLLBACK");
				active = false;
				return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
			}
			const bytes = encodeAheRetirementControl(next);
			// Row 234: still no write in this transaction; the memo answers an unchanged image.
			const admitted = this.revisionRead(retirementAdmissionKey(objectId, bytes), undefined, () =>
				admitNodeRetirementControl(this.connection, objectId, bytes)
			);
			if (!admitted.ok) {
				this.connection.exec("ROLLBACK");
				active = false;
				this.latchBoundedFailure(admitted);
				return admitted;
			}
			if (admitted.value.imageDigest !== expectedImageDigest) {
				this.connection.exec("ROLLBACK");
				active = false;
				return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
			}
			const records = admitted.value.generations.map((g) => g.recordDigest);
			if (
				!aheRetirementGenerationBindingMatches(current, admitted.value.generations) ||
				(mutation?.kind !== "reclaim" && !aheRetirementGenerationBindingMatches(next, admitted.value.generations))
			) {
				this.connection.exec("ROLLBACK");
				active = false;
				return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
			}
			if (mutation?.kind === "reclaim") {
				if (
					!aheRetirementReclamationMatches(
						current,
						next,
						mutation.source,
						admitted.value.imageDigest,
						admitted.value.generations
					)
				) {
					this.connection.exec("ROLLBACK");
					active = false;
					return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
				}
				applyNodeBoundedAheReclamation(this.connection, this, mutation.source.reclamation, true);
			} else if (mutation !== undefined) {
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
							next.nominee?.recordDigest !== existingDigest ||
							mutation.material.blobs.length !== 0)) ||
					(resuming &&
						(candidate?.recordDigest !== current.nominee?.recordDigest ||
							!Buffer.from(encodeCanonical(current.nominee)).equals(encodeCanonical(next.nominee)))) ||
					(mutation.kind === "publish" && candidate?.recordDigest !== current.nominee?.recordDigest)
				) {
					this.connection.exec("ROLLBACK");
					active = false;
					return { ok: false, reason: "RETIREMENT_FENCED" };
				}
				if (nominatingExisting) {
					const prepared = prepareStorageAdapterCommand({
						kind: "completeGeneration",
						objectId,
						generationId: mutation.material.generationId,
					});
					if (!prepared.ok) throw new TypeError("existing native future command is invalid");
					const authorized = this.verifyCandidate(
						objectId,
						mutation.material.generationId,
						this.loadFacts(prepared.value)
					);
					if (!authorized?.ok) {
						this.connection.exec("ROLLBACK");
						active = false;
						return authorized ?? { ok: false, reason: "INVALID_ARGUMENT" };
					}
				}
				for (const command of resuming || nominatingExisting ? [] : aheRetirementNativeCommands(mutation)) {
					const prepared = prepareStorageAdapterCommand(command);
					if (!prepared.ok) {
						this.connection.exec("ROLLBACK");
						active = false;
						return prepared;
					}
					const facts = this.loadFacts(prepared.value);
					let evaluation = evaluateStorageAdapterCommand(prepared.value, facts);
					if (prepared.value.command.kind === "completeGeneration" || prepared.value.command.kind === "swapHead") {
						const authorized = this.verifyCandidate(objectId, mutation.material.generationId, facts);
						if (!authorized?.ok) {
							this.connection.exec("ROLLBACK");
							active = false;
							return authorized ?? { ok: false, reason: "INVALID_ARGUMENT" };
						}
						evaluation = evaluateStorageAdapterCommand(prepared.value, facts, authorized.value);
					}
					if (!evaluation.result.ok) {
						this.connection.exec("ROLLBACK");
						active = false;
						return evaluation.result;
					}
					this.applyWrites(evaluation, prepared.value.command.kind as SqliteMutationOperation);
				}
			}
			// Row 234: with no mutation nothing was written since `admitted` in this same transaction, so the image is
			// the one just admitted; after a mutation it is read in full (never from or into the memo: a later
			// rollback would restore the rows but not total_changes).
			const after = mutation === undefined ? admitted : admitNodeRetirementControl(this.connection, objectId, bytes);
			if (!after.ok) {
				this.connection.exec("ROLLBACK");
				active = false;
				this.latchBoundedFailure(after);
				return after;
			}
			if (!aheRetirementGenerationBindingMatches({ ...next, binding: null }, after.value.generations)) {
				this.connection.exec("ROLLBACK");
				active = false;
				return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
			}
			if (
				mutation?.kind === "stage" &&
				after.value.generations.find((g) => g.generationId === mutation.material.generationId)?.recordDigest !==
					next.nominee?.recordDigest
			) {
				this.connection.exec("ROLLBACK");
				active = false;
				return { ok: false, reason: "NON_CANONICAL_RECORD" };
			}
			if (mutation?.kind === "reclaim" && after.value.imageDigest !== mutation.source.postImageDigest) {
				this.connection.exec("ROLLBACK");
				active = false;
				return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
			}
			postimage = after.value.imageDigest;
			const t = aheTablesFor(this.connection);
			const write = cachedStatement(
				this.connection,
				`UPDATE ${t.retirementControls} SET record = ? WHERE object_id = ?`
			).run(bytes, objectId);
			requireOneChange(write.changes, "retirement control write");
			this.connection.exec("COMMIT");
			active = false;
			return this.readControlPostimage(objectId, next, postimage, bytes);
		} catch (cause) {
			if (active) {
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* preserve primary */
				}
			}
			if (cause instanceof PersistedStorageError) {
				this.poisoned = true;
				return { ok: false, reason: cause.reason };
			}
			if (postimage !== undefined) {
				const recovered = this.readControlPostimage(objectId, next, postimage);
				if (recovered.ok) return recovered;
			}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	}

	private readControlPostimage(
		objectId: StorageObjectId,
		next: AheRetirementControl,
		imageDigest: string,
		written?: Uint8Array
	): StoreResult<AheRetirementControl> {
		let active = false;
		try {
			this.connection.exec("BEGIN");
			active = true;
			// `written` is the exact encodeAheRetirementControl(next) this owner just wrote.
			const current = this.readControlRecord(objectId),
				nextBytes = written ?? encodeAheRetirementControl(next),
				// Row 234: a read transaction; the memo answers when the image is unchanged at this exact revision.
				image = this.revisionRead(retirementAdmissionKey(objectId, nextBytes), undefined, () =>
					admitNodeRetirementControl(this.connection, objectId, nextBytes)
				);
			const matches =
				current !== null &&
				Buffer.from(current.bytes).equals(nextBytes) &&
				image.ok &&
				image.value.imageDigest === imageDigest;
			this.connection.exec("COMMIT");
			active = false;
			return matches ? { ok: true, value: next } : { ok: false, reason: "READ_STALE_ROLE_VIEW" };
		} catch (cause) {
			if (active)
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* preserve failure */
				}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	}

	public acquireBoundedActiveRead(input: AheBoundedReadInput): Promise<StoreResult<AheBoundedReadAcquisition>> {
		return afterBackgroundSlice(() => this.acquireBoundedActiveReadNow(input));
	}

	private acquireBoundedActiveReadNow(input: AheBoundedReadInput): Promise<StoreResult<AheBoundedReadAcquisition>> {
		const prepared = prepareBoundedRead(input);
		if (!prepared.ok) return Promise.resolve(prepared);
		const result = this.runBoundedSteps(boundedActiveReadSteps(prepared.value));
		if (!result.ok) return Promise.resolve(result);
		return Promise.resolve({
			ok: true,
			value: createBoundedReadAcquisition(result.value, (head, released) =>
				afterBackgroundSlice(() => Promise.resolve(this.runBoundedSteps(boundedHeadSteps(head.objectId), released)))
			),
		});
	}

	public acquireBoundedRecoveryRoleRead(
		input: AheBoundedRecoveryRoleReadInput
	): Promise<StoreResult<AheBoundedRecoveryRoleRead>> {
		return afterBackgroundSlice(() => this.acquireBoundedRecoveryRoleReadNow(input));
	}

	private acquireBoundedRecoveryRoleReadNow(
		input: AheBoundedRecoveryRoleReadInput
	): Promise<StoreResult<AheBoundedRecoveryRoleRead>> {
		const prepared = prepareBoundedRecoveryRoleRead(input);
		if (!prepared.ok) return Promise.resolve(prepared);
		// R2 extended to the AHE role read and currency check (ahe-role-revision-currency.qnt): the acquisition is
		// answered from this connection's memo at the same exact revision, and a currency check at the revision of the
		// acquisition (or of the last whole check that answered current) is proven current without the whole read.
		let provenAt: string | undefined;
		const prove = (at: string): void => {
			provenAt = at;
		};
		const result = this.runBoundedSteps(boundedRecoveryRoleReadSteps(prepared.value), undefined, {
			memoKey: `recovery-role:${JSON.stringify(prepared.value)}`,
			revision: prove,
		});
		return Promise.resolve(
			!result.ok
				? result
				: {
						ok: true,
						value: createBoundedRecoveryRoleRead(
							result.value,
							(steps, released) =>
								afterBackgroundSlice(() => Promise.resolve(this.runBoundedSteps(steps, released, { revision: prove }))),
							{
								proven: (released) => this.revisionProven(provenAt, released),
								crossCheck: REVISION_CROSS_CHECK,
							}
						),
					}
		);
	}

	/**
	 * Whether this connection's exact revision still equals `at` (no commit by this or any other connection since).
	 * One statement, outside any transaction (RevisionReadMemo.probe's rule); never proves across connections.
	 * @param at - The revision a whole read proved, if any.
	 * @param released - Whether the reader was released.
	 * @returns True only when proven unchanged.
	 */
	private revisionProven(at: string | undefined, released: () => boolean): boolean {
		if (at === undefined || this.closed || this.poisoned || released()) return false;
		if ((this.connection as { isTransaction?: boolean }).isTransaction !== false) return false;
		try {
			return this.#heldRevision.read(this.connection, this.readReservations.heldProof()) === at;
		} catch {
			return false;
		}
	}

	/**
	 * A pure read inside this connection's open read transaction, answered from the result remembered at the same
	 * exact revision (a private copy) when there is one, else loaded; only a successful result is remembered.
	 * @param key - Exact identity of the read.
	 * @param hold - The proven hold token taken before this read transaction began (HeldRevision), or undefined.
	 * @param load - The original read.
	 * @returns The read's result.
	 */
	private revisionRead<T>(key: string, hold: object | undefined, load: () => StoreResult<T>): StoreResult<T> {
		this.#revisionReads.begin(this.connection, hold);
		let refused: StoreResult<T> | undefined;
		let loaded = false;
		try {
			const value = this.#revisionReads.load(key, () => {
				loaded = true;
				const result = load();
				if (!result.ok) {
					refused = result;
					throw REVISION_READ_REFUSED;
				}
				return result.value;
			});
			if (!loaded && REVISION_CROSS_CHECK) {
				const whole = load();
				if (!whole.ok || !sameReadResult(whole.value, value))
					return { ok: false, reason: "SUBSTRATE_FAILURE", cause: new Error("REVISION_READ_DIVERGED") };
			}
			return { ok: true, value };
		} catch (cause) {
			if (cause === REVISION_READ_REFUSED && refused !== undefined) return refused;
			throw cause;
		} finally {
			this.#revisionReads.end();
		}
	}

	private runBoundedSteps<T>(
		steps: Generator<BoundedReadRequest, StoreResult<T>, unknown>,
		released?: () => boolean,
		options?: Readonly<{ memoKey?: string; revision?(at: string): void }>
	): StoreResult<T> {
		if (this.closed) return { ok: false, reason: "STORE_CLOSED" };
		if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
		if (released?.()) return { ok: false, reason: "READ_RELEASED" };
		this.boundedReads++;
		let active = false;
		try {
			// Taken before BEGIN (no await between): the read transaction begins inside this proven hold.
			const hold = this.readReservations.heldProof();
			this.connection.exec("BEGIN");
			active = true;
			// The revision this read transaction observes, reported only for a successful result.
			const at = options?.revision === undefined ? undefined : this.#heldRevision.read(this.connection, hold);
			const drive = (): StoreResult<T> => {
				let step = steps.next();
				while (!step.done) step = steps.next(loadNodeBoundedReadRequest(this.connection, step.value));
				return step.value;
			};
			const result = options?.memoKey === undefined ? drive() : this.revisionRead(options.memoKey, hold, drive);
			this.connection.exec("COMMIT");
			active = false;
			this.latchBoundedFailure(result);
			if (result.ok && at !== undefined) options?.revision?.(at);
			return result;
		} catch (cause) {
			if (active)
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* Preserve primary native failure. */
				}
			const result: StoreResult<T> =
				cause instanceof BoundedReadBudgetError
					? { ok: false, reason: "READ_BUDGET_EXCEEDED" }
					: cause instanceof PersistedStorageError
						? { ok: false, reason: cause.reason }
						: { ok: false, reason: "SUBSTRATE_FAILURE", cause };
			this.latchBoundedFailure(result);
			return result;
		} finally {
			this.boundedReads--;
			if (this.locallyClosed && this.boundedReads === 0 && this.boundedClose !== undefined) {
				this.connection.close();
				this.resolveBoundedClose?.();
				this.resolveBoundedClose = undefined;
			}
		}
	}

	private latchBoundedFailure(result: StoreResult<unknown>): void {
		if (isBoundedReadCorruption(result)) {
			this.poisoned = true;
			this.recoveryCertificates.clear();
		}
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
	public recoverActiveGeneration(objectId: StorageObjectId): Promise<StoreResult<ActiveGenerationSnapshot>> {
		const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
		if (!prepared.ok) return Promise.resolve(prepared);
		if (this.closed) return Promise.resolve({ ok: false, reason: "STORE_CLOSED" });
		if (this.poisoned) return Promise.resolve({ ok: false, reason: "STORE_POISONED" });
		return this.#afterWriterFree(() => this.recoverTransaction(objectId));
	}

	/**
	 * A main-connection BEGIN IMMEDIATE must not busy-wait on this file's in-process writer
	 * reservations (a native read reservation, or in a room database another owner's signing issue,
	 * holds one across awaits; see native-writer-gate.ts):
	 * the busy handler would sleep the thread their release needs and always fail after
	 * busy_timeout. Uncontended, the transaction begins synchronously as before. Contended, it
	 * waits for the holders asynchronously within the same busy budget, then begins at once (no
	 * await in between) or answers the busy substrate failure the synchronous wait would have.
	 * In a room database it waits for the AHE owner's lock file and the room file together, holding
	 * neither meanwhile, and takes both in the frame that found them free.
	 * @param begin - The synchronous transaction (begins BEGIN IMMEDIATE before any await).
	 * @returns Its result.
	 */
	#afterWriterFree<Value>(begin: () => StoreResult<Value>): Promise<StoreResult<Value>> {
		const write = this.#roomMode ? (): Promise<StoreResult<Value>> => this.#underOwnerLock(begin) : begin;
		if (!this.#writeFiles.some(nativeWriterHeld)) return Promise.resolve(write());
		return (async (): Promise<StoreResult<Value>> => {
			try {
				for (const wait of nativeWriterWaits(this.#writeFiles, 1000)) {
					await wait;
					if (this.closed) return { ok: false, reason: "STORE_CLOSED" };
					if (this.poisoned) return { ok: false, reason: "STORE_POISONED" };
				}
			} catch (cause) {
				return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
			}
			return write();
		})();
	}

	// Runs whole in its caller's frame; async only so that a lock whose release fails rejects.
	// eslint-disable-next-line @typescript-eslint/require-await -- nothing here may await.
	async #underOwnerLock<Value>(begin: () => StoreResult<Value>): Promise<StoreResult<Value>> {
		let releaseOwner: (() => void) | undefined;
		try {
			releaseOwner = acquireNodeRoomOwnerWriteLockSync(this.#filename, "ahe");
			return begin();
		} catch (cause) {
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		} finally {
			releaseOwner?.();
		}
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

	public close(): Promise<void> {
		if (!this.locallyClosed) {
			this.locallyClosed = true;
			this.#heldRetirementImage = undefined;
			this.readReservations.revoke();
			this.recoveryCertificates.clear();
			if (this.boundedReads === 0) this.connection.close();
			else
				this.boundedClose = new Promise((resolve) => {
					this.resolveBoundedClose = resolve;
				});
		}
		return (this.boundedClose ?? Promise.resolve())
			.then(() => this.readReservations.close())
			.then(() => this.session?.closedOwner(this));
	}

	private run(command: unknown): Promise<StoreResult<unknown>> {
		return afterBackgroundSlice(() => this.runNow(command));
	}

	private runNow(command: unknown): Promise<StoreResult<unknown>> {
		const prepared = prepareStorageAdapterCommand(command);
		if (!prepared.ok) return Promise.resolve(prepared);
		if (this.closed) {
			return Promise.resolve(evaluateStorageAdapterCommand(prepared.value, [{ kind: "store-closed" }]).result);
		}
		if (this.poisoned) return Promise.resolve({ ok: false, reason: "STORE_POISONED" });
		const value = prepared.value;
		if (!isMutation(value.command.kind)) return Promise.resolve(this.execute(value));
		return this.#afterWriterFree(() => this.execute(value));
	}

	/**
	 * Stages one whole generation in a single transaction, as the browser stores do: a crash leaves either nothing of
	 * it or the Complete generation, never a half staged one.
	 * @param input - The generation's scope, its base head and closure (left out when it is staged already), its new
	 * blobs and the digests to promote.
	 * @returns The completed generation and each step's result, or the failing step's refusal.
	 */
	[AHE_STAGED_GENERATION_BATCH_SYMBOL](input: AheStagedGenerationBatchInput): Promise<AheStagedGenerationBatchResult> {
		const scope = { objectId: input.objectId, generationId: input.generationId };
		const steps: { kind: AheStagedGenerationStep; index: number; prepared: PreparedStorageAdapterCommand }[] = [];
		const commands: (readonly [AheStagedGenerationStep, number, object])[] = [
			...(input.baseExpectedHead === undefined && input.closure === undefined
				? []
				: [
						[
							"beginGeneration",
							0,
							{ ...scope, baseExpectedHead: input.baseExpectedHead, closure: input.closure },
						] as const,
					]),
			...input.blobs.map(({ digest, bytes }, index) => ["putCachedBlob", index, { ...scope, digest, bytes }] as const),
			...input.promotedDigests.map((digest, index) => ["promoteReference", index, { ...scope, digest }] as const),
			["completeGeneration", 0, scope],
		];
		for (const [kind, index, command] of commands) {
			const prepared = prepareStorageAdapterCommand(commandWithKind(kind, command));
			if (!prepared.ok) return Promise.resolve({ ...prepared, failedStepKind: kind, failedStepIndex: index });
			steps.push({ kind, index, prepared: prepared.value });
		}
		return afterBackgroundSlice(() => {
			if (this.closed) return Promise.resolve({ ok: false, reason: "STORE_CLOSED" } as const);
			if (this.poisoned) return Promise.resolve({ ok: false, reason: "STORE_POISONED" } as const);
			let failed: (typeof steps)[number] | undefined;
			return this.#afterWriterFree(() => {
				const result = this.executeAll(
					steps.map(({ prepared }) => prepared),
					(index) => (failed = steps[index])
				);
				if (!result.ok) return result;
				return {
					ok: true,
					value: Object.freeze({
						generation: result.value.at(-1)?.value as GenerationRecord,
						stepResults: Object.freeze(result.value),
					}),
				};
			}).then((result) =>
				result.ok || failed === undefined
					? result
					: { ...result, failedStepKind: failed.kind, failedStepIndex: failed.index }
			);
		});
	}

	private execute(prepared: PreparedStorageAdapterCommand): StoreResult<unknown> {
		const result = this.executeAll([prepared]);
		return result.ok ? (result.value[0] as StoreResult<unknown>) : result;
	}

	/**
	 * Runs commands of one object in one transaction: all of them, or none.
	 * @param commands - The commands, in order.
	 * @param onRefused - Told which command was refused.
	 * @returns Each command's result, or the first refusal.
	 */
	private executeAll(
		commands: readonly PreparedStorageAdapterCommand[],
		onRefused?: (index: number) => void
	): StoreResult<Extract<StoreResult<unknown>, { ok: true }>[]> {
		const prepared = commands[0] as PreparedStorageAdapterCommand;
		const operations = commands.map(({ command }) => command.kind as SqliteMutationOperation);
		const mutation = operations.some(isMutation);
		let transactionActive = false;
		const results: Extract<StoreResult<unknown>, { ok: true }>[] = [];
		try {
			if (mutation) {
				this.#heldRevision.drop();
				this.connection.exec("BEGIN IMMEDIATE");
				transactionActive = true;
				if (!("objectId" in prepared.command)) throw new Error("mutation command lacks object scope");
				const record = this.readControlRecord(prepared.command.objectId),
					control = record?.control ?? null;
				if (control !== null && (control.active !== null || control.completed !== null)) {
					this.connection.exec("ROLLBACK");
					transactionActive = false;
					return { ok: false, reason: "RETIREMENT_FENCED" };
				}
				if (control?.revision === Number.MAX_SAFE_INTEGER) {
					this.connection.exec("ROLLBACK");
					transactionActive = false;
					return { ok: false, reason: "REVISION_EXHAUSTED" };
				}
				if (control !== null && record !== null) {
					const admitted = admitNodeRetirementControl(this.connection, control.objectId, record.bytes);
					if (!admitted.ok) {
						this.connection.exec("ROLLBACK");
						transactionActive = false;
						this.latchBoundedFailure(admitted);
						return admitted;
					}
				}
				const recovered = this.ensureCertificate(
					prepared.command.objectId,
					operations.some((operation) => operation === "completeGeneration" || operation === "swapHead")
				);
				if (!recovered.ok) {
					this.poisoned = true;
					this.connection.exec("ROLLBACK");
					transactionActive = false;
					return recovered;
				}
			}
			for (const [index, step] of commands.entries()) {
				const { command } = step;
				const facts = this.loadFacts(step);
				let evaluation = evaluateStorageAdapterCommand(step, facts);
				let refused: Extract<StoreResult<unknown>, { ok: false }> | undefined;
				if (command.kind === "completeGeneration" || command.kind === "swapHead") {
					if (!evaluation.result.ok && evaluation.result.reason !== "INVALID_ARGUMENT") refused = evaluation.result;
					else {
						const authorization = this.verifyCandidate(command.objectId, command.generationId, facts);
						if (authorization?.ok === true)
							evaluation = evaluateStorageAdapterCommand(step, facts, authorization.value);
						else refused = authorization ?? { ok: false, reason: "INVALID_ARGUMENT" };
					}
				}
				if (refused === undefined && !evaluation.result.ok) refused = evaluation.result;
				if (refused !== undefined || !evaluation.result.ok) {
					if (transactionActive) {
						this.connection.exec("ROLLBACK");
						transactionActive = false;
					}
					onRefused?.(index);
					return refused as Extract<StoreResult<unknown>, { ok: false }>;
				}
				if (mutation) this.applyWrites(evaluation, command.kind as SqliteMutationOperation);
				results.push(evaluation.result);
			}
			if (mutation) {
				if (!("objectId" in prepared.command)) throw new Error("mutation command lacks object scope");
				const control = this.readControl(prepared.command.objectId);
				const advanced = advanceNodeRetirementControl(this.connection, control);
				if (!advanced.ok) {
					this.connection.exec("ROLLBACK");
					transactionActive = false;
					this.latchBoundedFailure(advanced);
					return advanced;
				}
				for (const operation of operations)
					if (this.crashObserver !== undefined) this.crashObserver({ operation, edge: "before-commit" });
					else if (operation === "beginGeneration") this.fault?.({ operation, edge: "before-commit" });
			}
			if (transactionActive) {
				this.connection.exec("COMMIT");
				transactionActive = false;
			}
			if (prepared.command.kind === "swapHead") {
				const swap = results[0]?.value as Readonly<{ head: PresentHead }>;
				this.recoveryCertificates.set(prepared.command.objectId, headFingerprint(swap.head));
			}
		} catch (cause) {
			this.recoveryCertificates.clear();
			const persistedReason = cause instanceof PersistedStorageError ? cause.reason : undefined;
			if (persistedReason !== undefined) this.poisoned = true;
			if (transactionActive) {
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					// The primary substrate failure remains the public cause.
				}
			}
			return persistedReason === undefined
				? { ok: false, reason: "SUBSTRATE_FAILURE", cause }
				: { ok: false, reason: persistedReason };
		}
		if (mutation) for (const operation of operations) this.crashObserver?.({ operation, edge: "after-commit" });
		return { ok: true, value: results };
	}

	private loadFacts(prepared: PreparedStorageAdapterCommand): readonly StorageAdapterFact[] {
		const t = aheTablesFor(this.connection);
		const facts: StorageAdapterFact[] = [];
		const loadedBlobs = new Set<BlobDigest>();
		const loadedPromotions = new Set<string>();
		for (const requirement of prepared.requirements) {
			switch (requirement.kind) {
				case "head": {
					const row = cachedStatement(this.connection, `SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(
						requirement.objectId
					) as DatabaseRow | undefined;
					const classified = classifyPersistedState({
						kind: "head",
						objectId: requirement.objectId,
						row: row === undefined ? null : { objectId: requirement.objectId, record: row.head_record },
					});
					if (!classified.ok) throw new PersistedStorageError(classified.reason);
					if (classified.value.kind !== "head") throw new Error("persisted classifier returned the wrong fact kind");
					facts.push({
						headRecord: classified.value.record,
						kind: "head",
						objectId: requirement.objectId,
					});
					break;
				}
				case "generation-page": {
					const rows = (
						requirement.afterGenerationId === null
							? cachedStatement(
									this.connection,
									this.#roomMode
										? "SELECT generation_id, record FROM ahe_generations WHERE object_id = ? ORDER BY generation_id LIMIT ?"
										: "SELECT generation_id, record FROM generations WHERE object_id = ? ORDER BY generation_id LIMIT ?"
								).all(requirement.objectId, requirement.limitPlusOne)
							: cachedStatement(
									this.connection,
									this.#roomMode
										? "SELECT generation_id, record FROM ahe_generations WHERE object_id = ? AND generation_id > ? ORDER BY generation_id LIMIT ?"
										: "SELECT generation_id, record FROM generations WHERE object_id = ? AND generation_id > ? ORDER BY generation_id LIMIT ?"
								).all(requirement.objectId, requirement.afterGenerationId, requirement.limitPlusOne)
					) as DatabaseRow[];
					facts.push({
						afterGenerationId: requirement.afterGenerationId,
						generationRecords: rows.map((row) => boundGenerationRecord(row, requirement.objectId)),
						kind: "generation-page",
						objectId: requirement.objectId,
					});
					break;
				}
				case "generation":
					this.loadGeneration(requirement.objectId, requirement.generationId, facts);
					break;
				case "blob":
					this.loadBlob(requirement.digest, facts, loadedBlobs);
					break;
				case "promotion":
					this.loadPromotion(requirement, facts, loadedPromotions);
					break;
			}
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
				this.loadGeneration(prepared.command.objectId, decoded.value.generationId, facts);
		}
		return facts;
	}
	private loadGeneration(objectId: StorageObjectId, generationId: GenerationId, facts: StorageAdapterFact[]): void {
		const t = aheTablesFor(this.connection);
		const row = cachedStatement(
			this.connection,
			`SELECT record FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`
		).get(objectId, generationId) as DatabaseRow | undefined;
		if (row === undefined) {
			facts.push({ kind: "generation", objectId, generationId, generationRecord: null });
			return;
		}
		const classified = classifyPersistedState({
			kind: "generation",
			objectId,
			row: { objectId, generationId, record: row.record },
		});
		if (!classified.ok) throw new PersistedStorageError(classified.reason);
		if (classified.value.kind !== "generation") throw new Error("persisted classifier returned wrong kind");
		facts.push({ kind: "generation", objectId, generationId, generationRecord: classified.value.record });
	}

	private loadBlob(digest: BlobDigest, facts: StorageAdapterFact[], loaded: Set<BlobDigest>): void {
		if (loaded.has(digest)) return;
		const t = aheTablesFor(this.connection);
		const row = cachedStatement(this.connection, `SELECT bytes FROM ${t.blobs} WHERE digest = ?`).get(digest) as
			| DatabaseRow
			| undefined;
		facts.push({ kind: "blob", digest, bytes: row === undefined ? null : databaseBytes(row.bytes) });
		loaded.add(digest);
	}

	private loadPromotion(
		scope: Readonly<{ objectId: StorageObjectId; generationId: GenerationId; digest: BlobDigest }>,
		facts: StorageAdapterFact[],
		loaded: Set<string>
	): void {
		const key = `${scope.objectId}\0${scope.generationId}\0${scope.digest}`;
		if (loaded.has(key)) return;
		const t = aheTablesFor(this.connection);
		const row = cachedStatement(
			this.connection,
			`SELECT 1 FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`
		).get(scope.objectId, scope.generationId, scope.digest);
		if (row !== undefined) facts.push({ kind: "promotion", ...scope });
		loaded.add(key);
	}

	private recoverTransaction(objectId: StorageObjectId): StoreResult<ActiveGenerationSnapshot> {
		let active = false;
		try {
			this.#heldRevision.drop();
			this.connection.exec("BEGIN IMMEDIATE");
			active = true;
			const result = this.recoverWithinTransaction(objectId);
			if (!result.ok) {
				this.poisoned = true;
				this.connection.exec("ROLLBACK");
				active = false;
				return result;
			}
			this.connection.exec("COMMIT");
			active = false;
			const snapshot = freezeRecoverySnapshot(result.value);
			this.recoveryCertificates.set(objectId, headFingerprint(snapshot.head));
			return { ok: true, value: snapshot };
		} catch (cause) {
			this.recoveryCertificates.clear();
			if (active)
				try {
					this.connection.exec("ROLLBACK");
				} catch {
					/* preserve cause */
				}
			return { ok: false, reason: "SUBSTRATE_FAILURE", cause };
		}
	}

	private ensureCertificate(objectId: StorageObjectId, required: boolean): StoreResult<undefined> {
		const head = this.readHeadWithinTransaction(objectId);
		if (!head.ok) return head;
		if (this.recoveryCertificates.get(objectId) === headFingerprint(head.value)) return { ok: true, value: undefined };
		if (!required && !this.recoveryCertificates.has(objectId)) return { ok: true, value: undefined };
		const recovered = this.recoverWithinTransaction(objectId);
		if (!recovered.ok) return recovered;
		this.recoveryCertificates.set(objectId, headFingerprint(recovered.value.head));
		return { ok: true, value: undefined };
	}

	private readHeadWithinTransaction(objectId: StorageObjectId): StoreResult<ExpectedHead> {
		const t = aheTablesFor(this.connection);
		const row = cachedStatement(this.connection, `SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(
			objectId
		) as DatabaseRow | undefined;
		const classified = classifyPersistedState({
			kind: "head",
			objectId,
			row: row === undefined ? null : { objectId, record: row.head_record },
		});
		return classified.ok && classified.value.kind === "head"
			? { ok: true, value: classified.value.head }
			: (classified as StoreResult<ExpectedHead>);
	}

	private recoverWithinTransaction(objectId: StorageObjectId): StoreResult<ActiveGenerationSnapshot> {
		const t = aheTablesFor(this.connection);
		const headResult = this.readHeadWithinTransaction(objectId);
		if (!headResult.ok) return headResult;
		let after: string | null = null;
		let adopted: GenerationRecord | null = null;
		let adoptedCount = 0;
		let failure: "NON_CANONICAL_RECORD" | "UNSUPPORTED_STORAGE_SCHEMA" | undefined;
		for (;;) {
			const rows = (
				after === null
					? cachedStatement(
							this.connection,
							`SELECT generation_id, record FROM ${t.generations} WHERE object_id = ? ORDER BY generation_id LIMIT ?`
						).all(objectId, 129)
					: cachedStatement(
							this.connection,
							`SELECT generation_id, record FROM ${t.generations} WHERE object_id = ? AND generation_id > ? ORDER BY generation_id LIMIT ?`
						).all(objectId, after, 129)
			) as DatabaseRow[];
			for (const row of rows) {
				const classified = classifyPersistedState({
					kind: "generation",
					objectId,
					row: { objectId, generationId: row.generation_id, record: row.record },
				});
				if (!classified.ok)
					failure =
						failure === "UNSUPPORTED_STORAGE_SCHEMA" || classified.reason === "UNSUPPORTED_STORAGE_SCHEMA"
							? "UNSUPPORTED_STORAGE_SCHEMA"
							: "NON_CANONICAL_RECORD";
				else if (classified.value.kind === "generation" && classified.value.generation.state === "Adopted") {
					adoptedCount++;
					adopted ??= classified.value.generation;
				}
			}
			if (rows.length < 129) break;
			const cursor = rows.at(-1)?.generation_id;
			if (typeof cursor !== "string") return { ok: false, reason: "NON_CANONICAL_RECORD" };
			const parsedCursor = parseGenerationId(cursor);
			if (!parsedCursor.ok) return { ok: false, reason: "NON_CANONICAL_RECORD" };
			after = parsedCursor.value;
		}
		if (failure !== undefined) return { ok: false, reason: failure };
		const head = headResult.value;
		if (head.kind === "none")
			return adoptedCount === 0
				? {
						ok: true,
						value: { kind: "empty", head, adoptedGeneration: null, recomputedClosureDigest: null, references: [] },
					}
				: { ok: false, reason: "NON_CANONICAL_RECORD" };
		if (
			adoptedCount !== 1 ||
			adopted === null ||
			adopted.generationId !== head.generationId ||
			adopted.closureDigest !== head.closureDigest
		)
			return { ok: false, reason: "NON_CANONICAL_RECORD" };
		const verified = this.verifyClosure(objectId, adopted, "adopted");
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

	private verifyCandidate(
		objectId: StorageObjectId,
		generationId: GenerationId,
		facts: readonly StorageAdapterFact[]
	): StoreResult<unknown> | undefined {
		const fact = facts.find(
			(value): value is Extract<StorageAdapterFact, { kind: "generation" }> =>
				value.kind === "generation" && value.objectId === objectId && value.generationId === generationId
		);
		if (fact?.generationRecord === null || fact === undefined) return undefined;
		const decoded = decodeGenerationRecordV1(fact.generationRecord);
		if (!decoded.ok) return { ok: false, reason: "NON_CANONICAL_RECORD" };
		return this.verifyClosure(objectId, decoded.value, "candidate");
	}

	private verifyClosure(
		objectId: StorageObjectId,
		generation: GenerationRecord,
		mode: "adopted" | "candidate"
	): StoreResult<unknown> {
		const t = aheTablesFor(this.connection);
		const session = storageAdapterClosureVerifier.start(generation, mode);
		for (
			let request = storageAdapterClosureVerifier.next(session);
			request !== null;
			request = storageAdapterClosureVerifier.next(session)
		) {
			if (request.kind === "promotion") {
				const present =
					cachedStatement(
						this.connection,
						`SELECT 1 FROM ${t.promotions} WHERE object_id = ? AND generation_id = ? AND digest = ?`
					).get(objectId, generation.generationId, request.reference.digest) !== undefined;
				storageAdapterClosureVerifier.acceptPromotion(session, present);
			} else {
				const row = cachedStatement(this.connection, `SELECT bytes FROM ${t.blobs} WHERE digest = ?`).get(
					request.reference.digest
				) as DatabaseRow | undefined;
				storageAdapterClosureVerifier.acceptBlob(session, row === undefined ? null : row.bytes);
			}
		}
		return storageAdapterClosureVerifier.finish(session);
	}

	private applyWrites(evaluation: StorageAdapterEvaluation, operation: SqliteMutationOperation): void {
		const occurrences = new Map<SqliteMutationStatement, number>();
		const observe = (statement: SqliteMutationStatement): void => {
			if (this.crashObserver === undefined) return;
			const occurrence = (occurrences.get(statement) ?? 0) + 1;
			occurrences.set(statement, occurrence);
			this.crashObserver({ edge: "after-statement", occurrence, operation, statement });
		};
		for (const write of evaluation.writes) this.applyWrite(write, observe);
	}

	private applyWrite(write: StorageAdapterWrite, observe: (statement: SqliteMutationStatement) => void): void {
		const t = aheTablesFor(this.connection);
		switch (write.kind) {
			case "replace-generation": {
				const decoded = decodeGenerationRecordV1(write.record);
				if (
					!decoded.ok ||
					decoded.value.objectId !== write.objectId ||
					decoded.value.generationId !== write.generationId
				) {
					throw new Error("adapter emitted an invalid generation write");
				}
				cachedStatement(
					this.connection,
					`INSERT OR IGNORE INTO ${t.objects}(object_id, head_record) VALUES (?, NULL)`
				).run(write.objectId);
				observe("object-ensure");
				const exists = cachedStatement(
					this.connection,
					`SELECT 1 FROM ${t.generations} WHERE object_id = ? AND generation_id = ?`
				).get(write.objectId, write.generationId);
				const statement =
					exists === undefined
						? cachedStatement(
								this.connection,
								`INSERT INTO ${t.generations}(object_id, generation_id, record) VALUES (?, ?, ?)`
							)
						: cachedStatement(
								this.connection,
								`UPDATE ${t.generations} SET record = ? WHERE object_id = ? AND generation_id = ?`
							);
				const result =
					exists === undefined
						? statement.run(write.objectId, write.generationId, new Uint8Array(write.record))
						: statement.run(new Uint8Array(write.record), write.objectId, write.generationId);
				observe(exists === undefined ? "generation-insert" : "generation-update");
				requireOneChange(result.changes, "generation write");
				return;
			}
			case "replace-head": {
				const decoded = decodeHeadRecordV1(write.record);
				if (!decoded.ok || decoded.value.kind !== "present" || decoded.value.objectId !== write.objectId) {
					throw new Error("adapter emitted an invalid head write");
				}
				const result = cachedStatement(
					this.connection,
					`INSERT INTO ${t.objects}(object_id, head_record) VALUES (?, ?) ` +
						"ON CONFLICT(object_id) DO UPDATE SET head_record = excluded.head_record"
				).run(write.objectId, new Uint8Array(write.record));
				observe("head-upsert");
				requireOneChange(result.changes, "head write");
				return;
			}
			case "insert-blob": {
				const result = cachedStatement(this.connection, `INSERT INTO ${t.blobs}(digest, bytes) VALUES (?, ?)`).run(
					write.digest,
					new Uint8Array(write.bytes)
				);
				observe("blob-insert");
				requireOneChange(result.changes, "blob insert");
				return;
			}
			case "insert-promotion": {
				const result = cachedStatement(
					this.connection,
					`INSERT INTO ${t.promotions}(object_id, generation_id, digest) VALUES (?, ?, ?)`
				).run(write.objectId, write.generationId, write.digest);
				observe("promotion-insert");
				requireOneChange(result.changes, "promotion insert");
			}
		}
	}
}

function isMutation(kind: StorageAdapterCommand["kind"]): kind is SqliteMutationOperation {
	return kind !== "readHead" && kind !== "readGenerationPage" && kind !== "getBlob";
}

function headFingerprint(head: ExpectedHead): string {
	return head.kind === "none"
		? `none\0${head.objectId}`
		: `present\0${head.objectId}\0${head.generationId}\0${head.revision}\0${head.closureDigest}`;
}

function commandWithKind(kind: StorageAdapterCommand["kind"], input: unknown): unknown {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return { kind, invalidInput: input };
	const descriptors = Object.getOwnPropertyDescriptors(input);
	if (Object.prototype.hasOwnProperty.call(descriptors, "kind")) return { kind, invalidInput: true };
	const command = { kind } as Record<PropertyKey, unknown>;
	Object.defineProperties(command, descriptors);
	return command;
}

function databaseBytes(value: unknown): Uint8Array {
	if (!(value instanceof Uint8Array)) throw new Error("SQLite returned a non-BLOB value");
	return new Uint8Array(value);
}

function boundGenerationRecord(row: DatabaseRow, objectId: StorageObjectId): Uint8Array {
	const classified = classifyPersistedState({
		kind: "generation",
		objectId,
		row: { generationId: row.generation_id, objectId, record: row.record },
	});
	if (!classified.ok) throw new PersistedStorageError(classified.reason);
	if (classified.value.kind !== "generation") throw new Error("persisted classifier returned the wrong fact kind");
	return classified.value.record;
}

function requireOneChange(changes: number | bigint, label: string): void {
	if (Number(changes) !== 1) throw new Error(`${label} did not affect exactly one row`);
}

function configureConnection(connection: DatabaseSync, initialization: "create" | "reopen" = "create"): void {
	connection.exec("PRAGMA foreign_keys = ON");
	if (initialization === "reopen") {
		if (
			Number(Object.values(cachedStatement(connection, "PRAGMA user_version").get() ?? {})[0]) !== 2 ||
			!hasExpectedPhysicalSchema(connection) ||
			String(Object.values(cachedStatement(connection, "PRAGMA journal_mode").get() ?? {})[0]).toLowerCase() !== "wal"
		)
			throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
		connection.exec("PRAGMA synchronous = FULL");
		return;
	}
	const tableCount = (
		cachedStatement(
			connection,
			"SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
		).get() as DatabaseRow
	).count;
	if (Number(tableCount) - nativeLocalSessionSchemaExtraRows(connection) === 0) {
		connection.exec("BEGIN IMMEDIATE");
		try {
			const nativeTableCount = cachedStatement(
				connection,
				"SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
			).get() as DatabaseRow;
			// Another process may have created the schema first; the checks below cover its result.
			if (Number(nativeTableCount.count) - nativeLocalSessionSchemaExtraRows(connection) === 0) {
				if (Number(Object.values(cachedStatement(connection, "PRAGMA user_version").get() ?? {})[0]) !== 0)
					throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
				connection.exec(SCHEMA);
				connection.exec("PRAGMA user_version = 2");
				if (!hasExpectedPhysicalSchema(connection)) throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
			}
			connection.exec("COMMIT");
		} catch (error) {
			try {
				connection.exec("ROLLBACK");
			} catch {
				// Preserve the primary schema-creation failure.
			}
			throw error;
		}
	}
	const version = Number(Object.values(cachedStatement(connection, "PRAGMA user_version").get() ?? {})[0]);
	if (version === 0 && hasExpectedPhysicalSchema(connection, 0)) {
		connection.exec("BEGIN IMMEDIATE");
		try {
			const lockedVersion = Number(Object.values(cachedStatement(connection, "PRAGMA user_version").get() ?? {})[0]);
			if (lockedVersion !== 2) {
				if (lockedVersion !== 0 || !hasExpectedPhysicalSchema(connection, 0))
					throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
				connection.exec(
					"CREATE TABLE retirement_controls(object_id TEXT PRIMARY KEY, record BLOB NOT NULL) WITHOUT ROWID"
				);
				connection.exec("PRAGMA user_version = 2");
			}
			if (!hasExpectedPhysicalSchema(connection)) throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
			connection.exec("COMMIT");
		} catch (cause) {
			try {
				connection.exec("ROLLBACK");
			} catch {
				/* preserve primary */
			}
			throw cause;
		}
	}
	if (version === 1) {
		connection.exec("BEGIN IMMEDIATE");
		try {
			if (Number(Object.values(cachedStatement(connection, "PRAGMA user_version").get() ?? {})[0]) !== 2) {
				if (
					!hasExpectedPhysicalSchema(connection, 1) ||
					cachedStatement(connection, "SELECT 1 FROM retirement_controls LIMIT 1").get() !== undefined
				)
					throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
				connection.exec("PRAGMA user_version = 2");
			}
			if (!hasExpectedPhysicalSchema(connection)) throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
			connection.exec("COMMIT");
		} catch (cause) {
			try {
				connection.exec("ROLLBACK");
			} catch {
				/* preserve primary */
			}
			throw cause;
		}
	}
	if (Number(Object.values(cachedStatement(connection, "PRAGMA user_version").get() ?? {})[0]) !== 2)
		throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
	if (!hasExpectedPhysicalSchema(connection)) throw new PersistedStorageError("UNSUPPORTED_STORAGE_SCHEMA");
	enterWalMode(connection);
	connection.exec("PRAGMA synchronous = FULL");
}

function freezeRecoverySnapshot(snapshot: ActiveGenerationSnapshot): ActiveGenerationSnapshot {
	if (snapshot.kind === "empty")
		return Object.freeze({
			...snapshot,
			head: Object.freeze({ ...snapshot.head }),
			references: Object.freeze([] as []),
		});
	return Object.freeze({
		...snapshot,
		head: Object.freeze({ ...snapshot.head }),
		adoptedGeneration: Object.freeze({
			...snapshot.adoptedGeneration,
			baseExpectedHead: Object.freeze({ ...snapshot.adoptedGeneration.baseExpectedHead }),
			closure: Object.freeze(snapshot.adoptedGeneration.closure.map((reference) => Object.freeze({ ...reference }))),
		}),
		references: Object.freeze(snapshot.references.map((reference) => Object.freeze({ ...reference }))),
	});
}

/**
 * Creates the production SQLite store.
 * @param options - File-backed SQLite options.
 * @param fault - Optional bounded test-only fault callback.
 * @returns A strict store over one configured connection.
 * @internal
 */
export function createSqliteScaffold(
	options: SqliteAheDurableStoreOptions,
	fault?: SqliteMutationFault,
	session?: LocalSessionLifetime
): AheBoundedRecoveryRoleStore & NodeNativeReadPort {
	return createInstrumentedSqliteScaffold(options, fault, undefined, session).store;
}

/**
 * Creates the store and exact live-connection probes used by the package-local RED.
 * @param options - File-backed SQLite options.
 * @param fault - Optional bounded test-only fault callback.
 * @param crashObserver - Optional expanded process-death checkpoint observer.
 * @returns Store and non-exported connection instrumentation.
 * @internal
 */
export function createInstrumentedSqliteScaffold(
	options: SqliteAheDurableStoreOptions,
	fault?: SqliteMutationFault,
	crashObserver?: SqliteCrashCheckpointObserver,
	session?: LocalSessionLifetime
): SqliteScaffoldInstrumentation {
	session?.assertCurrent();
	const connection = new DatabaseSync(sqliteFilename(options.filename, options.initialization));
	try {
		// Before the first statement that reads the file: another process may be opening it for the first time.
		connection.exec("PRAGMA busy_timeout = 1000");
		enforceNativeLocalSessionFile(connection, options.filename, session, options.initialization !== "reopen");
		configureConnection(connection, options.initialization);
	} catch (error) {
		connection.close();
		throw error;
	}
	return {
		attemptInvalidForeignKeyInsert: (): void => {
			connection.exec(
				"CREATE TEMP TABLE phase_2c_parent(id INTEGER PRIMARY KEY);" +
					"CREATE TEMP TABLE phase_2c_child(parent_id INTEGER REFERENCES phase_2c_parent(id));"
			);
			try {
				connection.prepare("INSERT INTO phase_2c_child(parent_id) VALUES (?)").run(1);
			} finally {
				connection.exec("DROP TABLE phase_2c_child;DROP TABLE phase_2c_parent;");
			}
		},
		readPragma: (pragma): unknown => {
			const row = connection.prepare(`PRAGMA ${pragma}`).get();
			return row === undefined ? undefined : Object.values(row)[0];
		},
		store: new SqliteAheDurableStore(connection, options.filename, fault, crashObserver, session),
	};
}

// ============================================================================
// Single-DB Node Room AHE Store + Slice 14a Session Acquisition
// ============================================================================

const roomAheStores = new WeakMap<object, Readonly<{ roomFilename: string; store: SqliteAheDurableStore }>>();

export function createNodeRoomAheDurableStore(
	options: Readonly<{ filename: string }>
): AheBoundedRecoveryRoleStore & NodeNativeReadPort {
	const roomFilename = resolve(options.filename);
	const connection = openNodeRoomOwnerDatabase(roomFilename, "ahe");
	const store = new SqliteAheDurableStore(connection, roomFilename);
	roomAheStores.set(store, Object.freeze({ roomFilename, store }));
	return store;
}

export function isNodeRoomAheStore(store: unknown, roomFilename: string): boolean {
	if (typeof store !== "object" || store === null) return false;
	return roomAheStores.get(store)?.roomFilename === resolve(roomFilename);
}

export async function acquireNodeRoomAheRetirement(
	store: unknown,
	roomFilename: string,
	session: NodeRoomRetirementSession,
	objectId: StorageObjectId
): Promise<StoreResult<AheRetirementControlRead>> {
	const registration = typeof store === "object" && store !== null ? roomAheStores.get(store) : undefined;
	if (registration === undefined || registration.roomFilename !== resolve(roomFilename))
		throw new TypeError("RETENTION_FOREIGN_OWNER");
	const prepared = prepareStorageAdapterCommand({ kind: "readHead", objectId });
	if (!prepared.ok) return prepared;
	const owner = registration.store;
	return session.runWrite((database) => {
		const t = aheTablesFor(database);
		const headRow = cachedStatement(database, `SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(
			objectId
		) as DatabaseRow | undefined;
		const headClassified = classifyPersistedState({
			kind: "head",
			objectId,
			row: headRow === undefined ? null : { objectId, record: headRow.head_record },
		});
		if (!headClassified.ok || headClassified.value.kind !== "head")
			return headClassified as StoreResult<AheRetirementControlRead>;
		const head = headClassified.value.head;
		const record = readNodeRetirementControlRecord(database, objectId);
		let control = record?.control ?? null;
		const absent = control === null;
		if (control === null) {
			control = {
				kind: "ahe-retirement-control-2",
				objectId,
				incarnation: randomBytes(32).toString("hex"),
				revision: 0,
				sequence: 0,
				active: null,
				completed: null,
			};
		}
		const expected = record?.bytes ?? encodeAheRetirementControl(control);
		const admitted = admitNodeRetirementControl(database, objectId, expected);
		if (!admitted.ok) return admitted;
		if (absent) {
			const ins = cachedStatement(database, `INSERT INTO ${t.retirementControls}(object_id, record) VALUES (?, ?)`).run(
				objectId,
				expected
			);
			requireOneChange(ins.changes, "room retirement control initialization");
		}
		const expectedHead = headFingerprint(head);
		return {
			ok: true,
			value: createAheRetirementControlRead(
				control,
				head,
				admitted.value.imageDigest,
				(next, mutation) =>
					session.runWrite((writer) => {
						const curRecord = readNodeRetirementControlRecord(writer, objectId);
						const curHeadRow = cachedStatement(writer, `SELECT head_record FROM ${t.objects} WHERE object_id = ?`).get(
							objectId
						) as DatabaseRow | undefined;
						const curHeadCl = classifyPersistedState({
							kind: "head",
							objectId,
							row: curHeadRow === undefined ? null : { objectId, record: curHeadRow.head_record },
						});
						if (!curHeadCl.ok || curHeadCl.value.kind !== "head") return curHeadCl as StoreResult<AheRetirementControl>;
						if (
							curRecord === null ||
							!Buffer.from(curRecord.bytes).equals(expected) ||
							headFingerprint(curHeadCl.value.head) !== expectedHead
						)
							return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
						const bytes = encodeAheRetirementControl(next);
						const beforeAdmit = admitNodeRetirementControl(writer, objectId, bytes);
						if (!beforeAdmit.ok) return beforeAdmit;
						if (beforeAdmit.value.imageDigest !== admitted.value.imageDigest)
							return { ok: false, reason: "READ_STALE_ROLE_VIEW" };
						if (mutation?.kind === "reclaim") {
							applyNodeBoundedAheReclamation(writer, owner, mutation.source.reclamation, true);
						} else if (mutation !== undefined) {
							const applied = owner.applyRoomRetirementCommands(writer, objectId, mutation);
							if (!applied.ok) return applied;
						}
						const afterAdmit = admitNodeRetirementControl(writer, objectId, bytes);
						if (!afterAdmit.ok) return afterAdmit;
						const upd = cachedStatement(
							writer,
							`UPDATE ${t.retirementControls} SET record = ? WHERE object_id = ?`
						).run(bytes, objectId);
						requireOneChange(upd.changes, "room retirement control write");
						return { ok: true, value: next };
					}),
				owner,
				expected
			),
		};
	});
}
