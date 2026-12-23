import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import { backgroundCheckpoint } from "@ts-drp/node/cooperative-work";
import {
	captureSigningRetirementDataImage,
	createSigningStorageCodec,
	isSigningSummaryRetirementPlan,
	releaseCapturedSigningRetirementDataImage,
	SIGNING_DETAIL_RETIREMENT_BATCH_ROWS,
	type SigningDependencyObservation,
	type SigningEvidenceRetirementPlan,
	type SigningNativeRead,
	type SigningRetirementControl,
	signingRetirementDataDigest,
	signingRetirementDrainFields,
	signingRetirementFrameDigest,
	signingRetirementMetadataFields,
	type SigningRetirementObservation,
	type SigningRetirementPreparation,
	type SigningRetirementResult,
	signingRetirementStorageMetaRow,
	type SigningSummaryRetirementPlan,
} from "@ts-drp/seal/internal/storage-port";
import { AHE_BOUNDED_READ_LIMITS as LIMITS, type NativeReadReservation } from "@ts-drp/storage";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	roomRetentionRowDigest,
} from "@ts-drp/storage/room-head";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { LocalSessionLifetime } from "./local-session-lifetime.js";
import type { NodeRoomRetirementSession } from "./room-database.js";
import {
	type NodeRoomRetentionDraftDelete,
	type NodeRoomRetentionSection,
	type NodeRoomRetentionSectionDraft,
	type NodeRoomRetentionTarget,
	retentionStale,
	retentionValueDigest,
} from "./room-retention.js";
import type { SigningKey, SigningTable, SqliteSigningDatabase } from "./signing-database.js";
import { cachedStatement } from "./sqlite-statement-cache.js";

const codec = createSigningStorageCodec(LIMITS);
const imageLimits = { maxBytes: LIMITS.maxUnionBytes, maxDepth: 128, maxItems: 65_536 };
const tables: readonly SigningTable[] = ["signerState", "sealEvidence", "voteSlots", "voteOutbox"];
export interface SqliteSigningImage {
	readonly data: ReturnType<typeof captureSigningRetirementDataImage>;
	readonly frames: readonly Uint8Array[];
	readonly control: SigningRetirementControl;
	readonly digest: string;
	readonly dataDigest: string;
	readonly logicalBytes: number;
	readonly controlBytes: number;
	readonly pendingEpochs: readonly number[];
}

/**
 * Same control law as the browser owner, under an actual SQLite transaction.
 * @param database
 * @param objectId
 */

export function readSqliteSigningControl(database: SqliteSigningDatabase, objectId: string): SigningRetirementControl {
	database.assertCurrency();
	const key = codec.keyFor(objectId),
		value = database.getMeta(key);
	if (value === undefined) return codec.idle(objectId, database.incarnation);
	const row = codec.record(value, ["key", "value"]);
	if (row.key !== key) throw new Error("INVALID_SIGNING_CONTROL");
	return codec.control(row.value, objectId, database.incarnation);
}

/**
 * Epoch/round fences are native mechanics, not authenticated source eligibility.
 * @param database
 * @param objectId
 * @param epoch
 */
export function sqliteSigningMutationRefusal(
	database: SqliteSigningDatabase,
	objectId: string,
	epoch: number
): string | undefined {
	const current = readSqliteSigningControl(database, objectId);
	if (
		codec.summaryMaintenancePending(current) ||
		(current.drain != null && current.drain.cursor < current.drain.plan.entries.length)
	)
		return "SIGNING_MAINTENANCE_DEBT";
	if (codec.retired(current.completed, epoch)) return "SIGNING_RETIRED";
	if (codec.retired(current.active?.preparation ?? null, epoch)) return "RETIREMENT_FENCED";
	return undefined;
}

/**
 *
 * @param database
 * @param scope
 */
export function readSqliteSigningFrontier(
	database: SqliteSigningDatabase,
	scope: Readonly<{ objectId: string; epoch: number; signerId: string }>
): number {
	database.assertCurrency();
	const state = database.get("signerState", [scope.objectId, scope.epoch, scope.signerId]);
	if (state === undefined) return 0;
	if (
		!codec.plainRecord(state) ||
		state.objectId !== scope.objectId ||
		state.epoch !== scope.epoch ||
		state.signerId !== scope.signerId ||
		!codec.safe(state.enteredRound) ||
		!codec.safe(state.revision)
	)
		throw new Error("INVALID_SIGNING_FRONTIER");
	const floor = state.retiredBeforeRound === undefined ? 0 : state.retiredBeforeRound;
	if (!codec.safe(floor) || floor > state.enteredRound) throw new Error("INVALID_SIGNING_FRONTIER");
	return floor;
}

/**
 * Exact original frame order and whole-image charge, not a second signing entitlement.
 * @param database
 * @param objectId
 * @param allowAbsent
 */
export function readSqliteSigningImage(
	database: SqliteSigningDatabase,
	objectId: string,
	allowAbsent = false
): SqliteSigningImage {
	// Answered from this connection's image at the same exact revision when unchanged (OQ1,
	// signing-image-revision-memo.qnt); the syntax capture below is still this read's own.
	const image = database.readImageMemoized(`signing-image:${allowAbsent ? "absent" : "present"}:${objectId}`, () =>
		loadSqliteSigningImage(database, objectId, allowAbsent)
	);
	const data = captureSigningRetirementDataImage(image.frames, objectId);
	return Object.freeze({
		control: image.control,
		get frames() {
			return data.readExactCanonicalRows();
		},
		logicalBytes: image.logicalBytes,
		controlBytes: image.controlBytes,
		pendingEpochs: Object.freeze(image.pendingEpochs),
		digest: image.digest,
		dataDigest: data.digest(),
		data,
	});
}

/**
 * The whole addressed image as plain data: control, exact frames in image order, widths and digest.
 * @param database - Owning signing connection, inside its transaction.
 * @param objectId - Exact room object.
 * @param allowAbsent - Whether an absent control reads as the empty image.
 * @returns The image (plain values and bytes only, so a revision memo can keep a private copy).
 */
function loadSqliteSigningImage(
	database: SqliteSigningDatabase,
	objectId: string,
	allowAbsent: boolean
): Readonly<{
	control: SigningRetirementControl;
	frames: readonly Uint8Array[];
	logicalBytes: number;
	controlBytes: number;
	pendingEpochs: readonly number[];
	digest: string;
}> {
	const control = readSqliteSigningControl(database, objectId);
	database.assertImagePayloadBound(objectId);
	const frames: Uint8Array[] = [],
		pendingEpochs: number[] = [];
	let logicalBytes = 0,
		controlBytes = 0,
		count = 0,
		present = false;
	const add = (table: string, key: unknown, value: unknown): void => {
		if (++count > 65_536) throw new Error("SIGNING_IMAGE_COUNT_FULL");
		const bytes = encodeCanonical([table, key, value], {
			...imageLimits,
			maxBytes: LIMITS.maxUnionBytes - logicalBytes,
		});
		logicalBytes += bytes.byteLength;
		frames.push(bytes);
		if (table === "storageMeta" && key === codec.keyFor(objectId)) controlBytes = bytes.byteLength;
	};
	for (const key of ["incarnation", `ahe-retirement:${objectId}`, codec.keyFor(objectId)])
		add("storageMeta", key, database.getMeta(key) ?? null);
	for (const table of tables)
		for (const { key, value } of database.rows(table, objectId)) {
			if (
				!codec.plainRecord(value) ||
				value.objectId !== objectId ||
				value.epoch !== key[1] ||
				value.signerId !== key[key.length - 1]
			)
				throw new Error("INVALID_SIGNING_ADDRESS");
			const short = table === "signerState" || table === "sealEvidence";
			if (
				table === "signerState" &&
				(!codec.safe(value.revision) ||
					!codec.safe(value.enteredRound) ||
					(value.retiredBeforeRound !== undefined &&
						(!codec.safe(value.retiredBeforeRound) || value.retiredBeforeRound > value.enteredRound)))
			)
				throw new Error("INVALID_SIGNING_FRONTIER");
			if (!short && (value.round !== key[2] || value.phase !== key[3])) throw new Error("INVALID_SIGNING_ADDRESS");
			add(table, key, value);
			present = true;
			if (table === "voteOutbox" && value.dispatched !== true) pendingEpochs.push(key[1]);
		}
	if (!present && !allowAbsent) throw new Error("SIGNING_ADDRESS_ABSENT");
	const digest = Buffer.from(hashDomain("ts-drp/signing-native-image/v1", ...frames)).toString("hex");
	return { control, frames, logicalBytes, controlBytes, pendingEpochs, digest };
}

/** Owns native custody and joined signing lifetimes, never protocol authentication. */
export class SqliteSigningRetirementOwner {
	readonly #database: SqliteSigningDatabase;
	readonly #operations = new Set<Promise<unknown>>();
	readonly #signingHolds = new Set<Promise<void>>();
	readonly #imageHolds = new Set<NativeReadReservation>();
	readonly #sessionHolds = new Set<Promise<void>>();
	readonly #closeDatabase: () => Promise<void>;
	#holding = false;
	#closed = false;
	#closing?: Promise<void>;
	constructor(
		database: SqliteSigningDatabase,
		closeDatabase: () => Promise<void> = () => database.close(),
		readonly session?: LocalSessionLifetime
	) {
		this.#database = database;
		this.#closeDatabase = closeDatabase;
	}

	async #takeNativeRead(): Promise<NativeReadReservation> {
		this.session?.assertCurrent();
		if (this.#closed) throw new Error("STORE_CLOSED");
		if (this.#holding) throw new Error("NATIVE_READ_RESERVATION_BUSY");
		const joined = this.session?.enter();
		let releaseHandle: (() => void) | undefined;
		try {
			releaseHandle = this.session?.reserveNativeHandle();
		} catch (primary) {
			joined?.();
			throw primary;
		}
		this.#holding = true;
		let held: NativeReadReservation;
		try {
			held = await this.#database.acquireNativeRead(this.session);
		} catch (cause) {
			this.#holding = false;
			try {
				releaseHandle?.();
				joined?.();
			} catch (cleanup) {
				throw new AggregateError([cause, cleanup], "native signing open and handle release failed", { cause });
			}
			throw cause;
		}
		let releaseTask: Promise<void> | undefined;
		let resolveNative!: () => void, rejectNative!: (cause: unknown) => void;
		const nativeJoined = new Promise<void>((resolve, reject) => {
			resolveNative = resolve;
			rejectNative = reject;
		});
		void nativeJoined.catch(() => undefined);
		if (this.session) this.#sessionHolds.add(nativeJoined);
		const view = Object.freeze({
			check: async (): Promise<void> => {
				this.session?.assertCurrent();
				await held.check();
				this.session?.assertCurrent();
			},
			release: () =>
				(releaseTask ??= held.release().then(
					() => {
						try {
							releaseHandle?.();
						} catch (cause) {
							this.session?.fail(cause);
							rejectNative(cause);
							throw cause;
						}
						this.#holding = false;
						joined?.();
						this.#sessionHolds.delete(nativeJoined);
						resolveNative();
					},
					(cause: unknown) => {
						this.session?.fail(cause);
						rejectNative(cause);
						throw cause;
					}
				)),
		});
		try {
			this.session?.assertCurrent();
			if (this.#closed) throw new Error("STORE_CLOSED");
			return view;
		} catch (primary) {
			try {
				await view.release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "native signing read delivery and cleanup failed", {
					cause: primary,
				});
			}
			throw primary;
		}
	}

	#object(input: Readonly<{ objectId: string }>): string {
		this.session?.assertCurrent();
		const copied = codec.record(input, ["objectId"]);
		if (typeof copied.objectId !== "string" || !copied.objectId || copied.objectId.includes("\0"))
			throw new TypeError("INVALID_SIGNING_ADDRESS");
		canonicalWidth(copied.objectId, codec.controlLimits);
		if (this.#closed) throw new Error("STORE_CLOSED");
		return copied.objectId;
	}
	/**
	 * Joins an admitted operation of this alias before its physical close.
	 * @param operation - The admitted operation.
	 * @returns The same operation.
	 */
	track<T>(operation: Promise<T>): Promise<T> {
		this.#operations.add(operation);
		void operation.then(
			() => this.#operations.delete(operation),
			() => this.#operations.delete(operation)
		);
		return operation;
	}
	async #scope(
		held: NativeReadReservation,
		objectId: string,
		input: Readonly<{ epoch: number; round: number; signerId: string }>
	): Promise<Readonly<{ ok: true } | { ok: false; reason: string }>> {
		const scope = codec.record(input, ["epoch", "round", "signerId"]);
		if (
			!codec.safe(scope.epoch) ||
			!codec.safe(scope.round) ||
			typeof scope.signerId !== "string" ||
			!scope.signerId ||
			scope.signerId.includes("\0")
		)
			throw new TypeError("INVALID_SIGNING_SCOPE");
		canonicalWidth(scope, codec.controlLimits);
		await held.check();
		this.session?.assertCurrent();
		const result = this.#database.transact(false, () => {
			const refusal = sqliteSigningMutationRefusal(this.#database, objectId, scope.epoch as number);
			if (refusal !== undefined) return { ok: false as const, reason: refusal };
			const floor = readSqliteSigningFrontier(this.#database, {
				objectId,
				epoch: scope.epoch as number,
				signerId: scope.signerId as string,
			});
			return (scope.round as number) < floor
				? { ok: false as const, reason: "SIGNING_RETIRED" }
				: { ok: true as const };
		});
		await held.check();
		this.session?.assertCurrent();
		if (this.#closed) return { ok: false, reason: "READ_RELEASED" };
		return Object.freeze(result);
	}

	/**
	 *
	 * @param input
	 */
	async acquireSigningAdmission(input: Readonly<{ objectId: string }>): Promise<SigningNativeRead> {
		const objectId = this.#object(input),
			held = await this.#takeNativeRead();
		try {
			this.#database.transact(false, () => readSqliteSigningImage(this.#database, objectId, true));
			await held.check();
			this.session?.assertCurrent();
			if (this.#closed) throw new Error("STORE_CLOSED");
		} catch (primary) {
			try {
				await held.release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "signing admission acquisition failed", { cause: primary });
			}
			throw primary;
		}
		let released = false,
			resolveJoin!: () => void,
			rejectJoin!: (cause: unknown) => void,
			releaseTask: Promise<void> | undefined;
		const joined = new Promise<void>((resolve, reject) => {
			resolveJoin = resolve;
			rejectJoin = reject;
		});
		void joined.catch(() => undefined);
		this.#signingHolds.add(joined);
		// The public receiver is the capability; callbacks retain the original native owner.
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const owner = this;
		const admission: SigningNativeRead = Object.freeze({
			incarnation: this.#database.incarnation,
			checkSigningIdentity: async function (input: Readonly<{ publicKey: Uint8Array }>): Promise<void> {
				if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
				if (released || owner.#closed) throw new Error("READ_RELEASED");
				owner.session?.assertOwnedPublicKey(input.publicKey);
				await held.check();
				owner.session?.assertCurrent();
			},
			check: async function () {
				if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
				if (released || owner.#closed) throw new Error("READ_RELEASED");
				await held.check();
				owner.session?.assertCurrent();
				if (owner.#closed) throw new Error("READ_RELEASED");
			},
			checkSigningScope: async function (scope: Readonly<{ epoch: number; round: number; signerId: string }>) {
				if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
				if (released || owner.#closed) return { ok: false as const, reason: "READ_RELEASED" };
				return owner.#scope(held, objectId, scope);
			},
			release: function () {
				if (this !== admission) return Promise.reject(new TypeError("FOREIGN_SIGNING_ADMISSION"));
				released = true;
				return (releaseTask ??= held.release().then(
					() => {
						owner.#signingHolds.delete(joined);
						resolveJoin();
					},
					(cause) => {
						owner.#signingHolds.delete(joined);
						rejectJoin(cause);
						throw cause;
					}
				));
			},
		});
		return admission;
	}
	/**
	 *
	 * @param input
	 */
	acquire(input: Readonly<{ objectId: string }>): Promise<SigningRetirementObservation> {
		return this.#acquire(input, false);
	}
	/**
	 *
	 * @param input
	 */
	acquireRecovery(input: Readonly<{ objectId: string }>): Promise<SigningRetirementObservation> {
		return this.#acquire(input, true);
	}
	/**
	 *
	 * @param input
	 */
	async acquireDependency(input: Readonly<{ objectId: string }>): Promise<SigningDependencyObservation> {
		const observation = await this.#acquire(input, true);
		try {
			this.session?.assertCurrent();
		} catch (primary) {
			try {
				await observation.release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "signing dependency delivery and cleanup failed", {
					cause: primary,
				});
			}
			throw primary;
		}
		const read: SigningDependencyObservation = Object.freeze({
			control: observation.control,
			imageDigest: observation.imageDigest,
			logicalBytes: observation.logicalBytes,
			readExactCanonicalRows: function () {
				if (this !== read) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
				return observation.readExactCanonicalRows();
			},
			readRetirementDataImage: function () {
				if (this !== read) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
				if (observation.readRetirementDataImage === undefined) throw new TypeError("missing retirement image reader");
				return observation.readRetirementDataImage();
			},
			check: function () {
				if (this !== read) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
				return observation.check();
			},
			release: function () {
				if (this !== read) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
				return observation.release();
			},
		});
		return read;
	}
	async #acquire(input: Readonly<{ objectId: string }>, allowAbsent: boolean): Promise<SigningRetirementObservation> {
		const objectId = this.#object(input);
		const turn = backgroundCheckpoint();
		if (turn !== undefined) await turn;
		const held = await this.#takeNativeRead();
		let captured: SqliteSigningImage;
		try {
			captured = this.#database.transact(false, () => readSqliteSigningImage(this.#database, objectId, allowAbsent));
			await held.check();
			this.session?.assertCurrent();
			if (this.#closed) throw new Error("STORE_CLOSED");
		} catch (primary) {
			try {
				await held.release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "signing capture failed", { cause: primary });
			}
			throw primary;
		}
		let live = true,
			used = false,
			released: Promise<void> | undefined;
		// The public receiver is the capability; callbacks retain the original native owner.
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const owner = this;
		const release = (): Promise<void> => {
			live = false;
			releaseCapturedSigningRetirementDataImage(captured.data);
			return (released ??= held.release().finally(() => this.#imageHolds.delete(held)));
		};
		this.#imageHolds.add(held);
		const receiver = (self: unknown): void => {
			if (self !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
		};
		const transition = (
			kind: "prepare" | "abort" | "commit",
			value?: SigningRetirementPreparation
		): Promise<SigningRetirementResult> => {
			this.session?.assertCurrent();
			if (!live || used || this.#closed) return Promise.resolve({ ok: false, reason: "READ_RELEASED" });
			if ((kind === "prepare") === (captured.control.active !== null))
				return Promise.resolve({ ok: false, reason: "ILLEGAL_TRANSITION" });
			const drain = captured.control.drain;
			if (
				kind === "prepare" &&
				(codec.summaryMaintenancePending(captured.control) ||
					(drain != null && drain.cursor < drain.plan.entries.length))
			)
				return Promise.resolve({ ok: false, reason: "SIGNING_MAINTENANCE_DEBT" });
			let proposed: SigningRetirementPreparation | undefined;
			if (kind === "prepare") {
				try {
					proposed = codec.preparation(value, objectId);
				} catch {
					return Promise.resolve({ ok: false, reason: "MALFORMED_INPUT" });
				}
				if (!codec.monotone(captured.control.completed, proposed))
					return Promise.resolve({ ok: false, reason: "INVALID_RETIREMENT_FRONTIER" });
			}
			used = true;
			return this.track(
				(async (): Promise<SigningRetirementResult> => {
					await release();
					// A slice boundary between the capture and the compare-and-write transaction (Track 50);
					// the write rereads the image and refuses a changed one.
					{
						const turn = backgroundCheckpoint();
						if (turn !== undefined) await turn;
					}
					this.session?.assertCurrent();
					if (this.#closed) return { ok: false as const, reason: "STORE_CLOSED" };
					for (const wait of this.#database.writerWaits()) {
						await wait;
						// Closed first: this transition's rejection would also fail the close that joins it.
						if (this.#closed) return { ok: false as const, reason: "STORE_CLOSED" };
						this.session?.assertCurrent();
					}
					return this.#database.transact(true, () => {
						const actual = readSqliteSigningImage(this.#database, objectId, allowAbsent),
							old = actual.control;
						if (actual.digest !== captured.digest) return { ok: false as const, reason: "NATIVE_IMAGE_CHANGED" };
						if (
							old.revision === Number.MAX_SAFE_INTEGER ||
							(kind === "prepare" && old.sequence === Number.MAX_SAFE_INTEGER)
						)
							throw new Error("SIGNING_REVISION_EXHAUSTED");
						if (kind === "prepare" && actual.pendingEpochs.some((epoch) => codec.retired(proposed ?? null, epoch)))
							return { ok: false as const, reason: "SIGNING_DISPATCH_DEBT" };
						const next = codec.control(
							signingRetirementMetadataFields(old, kind, proposed, actual.digest),
							objectId,
							this.#database.incarnation
						);
						this.#writeControl(actual, next, objectId);
						return Object.freeze({ ok: true as const, control: next });
					});
				})()
			);
		};
		const drainTransition = (
			kind: "begin" | "batch",
			value?: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
		): Promise<SigningRetirementResult> => {
			this.session?.assertCurrent();
			if (!live || used || this.#closed) return Promise.resolve({ ok: false, reason: "READ_RELEASED" });
			let plan: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan;
			try {
				plan = codec.retirementDrainPlan(
					kind === "begin" ? value : captured.control.drain?.plan,
					objectId,
					this.#database.incarnation
				);
			} catch {
				return Promise.resolve({ ok: false, reason: "MALFORMED_INPUT" });
			}
			if (
				captured.control.active !== null ||
				captured.control.completed === null ||
				(captured.control.completed.summarySource !== undefined && !isSigningSummaryRetirementPlan(plan)) ||
				(kind === "begin" && captured.control.drain != null)
			)
				return Promise.resolve({ ok: false, reason: "ILLEGAL_TRANSITION" });
			used = true;
			return this.track(
				(async (): Promise<SigningRetirementResult> => {
					await release();
					{
						const turn = backgroundCheckpoint();
						if (turn !== undefined) await turn;
					}
					if (this.#closed) return { ok: false as const, reason: "STORE_CLOSED" };
					this.session?.assertCurrent();
					for (const wait of this.#database.writerWaits()) {
						await wait;
						if (this.#closed) return { ok: false as const, reason: "STORE_CLOSED" };
						this.session?.assertCurrent();
					}
					return this.#database.transact(true, () => this.#drain(objectId, captured, kind, plan));
				})()
			);
		};
		const observation: SigningRetirementObservation = Object.freeze({
			control: captured.control,
			imageDigest: captured.digest,
			logicalBytes: captured.logicalBytes,
			readRetirementDataImage: function () {
				receiver(this);
				owner.session?.assertCurrent();
				if (!live || used || owner.#closed) throw new Error("READ_RELEASED");
				return captured.data;
			},
			readExactCanonicalRows: function () {
				receiver(this);
				owner.session?.assertCurrent();
				if (!live || used || owner.#closed) throw new Error("READ_RELEASED");
				return captured.data.readExactCanonicalRows();
			},
			check: async function () {
				receiver(this);
				if (!live || used || owner.#closed) throw new Error("READ_RELEASED");
				await held.check();
				owner.session?.assertCurrent();
				if (owner.#closed) throw new Error("READ_RELEASED");
			},
			checkSigningScope: async function (scope: Readonly<{ epoch: number; round: number; signerId: string }>) {
				receiver(this);
				if (!live || used || owner.#closed) return { ok: false as const, reason: "READ_RELEASED" };
				return owner.#scope(held, objectId, scope);
			},
			release: function () {
				receiver(this);
				return release();
			},
			prepareFence: function (value: SigningRetirementPreparation) {
				receiver(this);
				return transition("prepare", value);
			},
			abortPrepared: function () {
				receiver(this);
				return transition("abort");
			},
			commitPrepared: function () {
				receiver(this);
				return transition("commit");
			},
			beginEvidenceDrain: function (value: SigningEvidenceRetirementPlan) {
				receiver(this);
				return drainTransition("begin", value);
			},
			beginSummaryDrain: function (value: SigningSummaryRetirementPlan) {
				receiver(this);
				return drainTransition("begin", value);
			},
			drainEvidenceBatch: function () {
				receiver(this);
				return drainTransition("batch");
			},
		});
		return observation;
	}
	#writeControl(actual: SqliteSigningImage, next: SigningRetirementControl, objectId: string, removedBytes = 0): void {
		const row = signingRetirementStorageMetaRow(objectId, next),
			bytes = encodeCanonical(["storageMeta", row.key, row], codec.controlLimits);
		if (actual.logicalBytes - actual.controlBytes - removedBytes + bytes.byteLength > LIMITS.maxUnionBytes)
			throw new Error("SIGNING_IMAGE_BYTES_FULL");
		this.#database.putMeta(row.key, row);
	}
	#drain(
		objectId: string,
		captured: SqliteSigningImage,
		kind: "begin" | "batch",
		plan: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
	): SigningRetirementResult {
		const actual = readSqliteSigningImage(this.#database, objectId),
			old = actual.control,
			state = old.drain;
		if (actual.digest !== captured.digest) return { ok: false, reason: "NATIVE_IMAGE_CHANGED" };
		if (kind === "begin") {
			if (!codec.equal(old, plan.baseControl) || actual.dataDigest !== plan.sourceDataDigest)
				return { ok: false, reason: "EVIDENCE_SOURCE_CHANGED" };
		} else if (
			state == null ||
			!codec.equal(state.plan, plan) ||
			old.active !== null ||
			!codec.equal(old.completed, plan.baseControl.completed) ||
			old.sequence !== plan.baseControl.sequence ||
			old.revision !== plan.baseControl.revision + 1 + state.batches ||
			actual.dataDigest !== state.remainingDataDigest
		)
			return { ok: false, reason: "EVIDENCE_SOURCE_CHANGED" };
		if (actual.pendingEpochs.some((epoch) => codec.retired(old.completed, epoch)))
			return { ok: false, reason: "SIGNING_DISPATCH_DEBT" };
		const cursor = state?.cursor ?? 0,
			batches = state?.batches ?? 0;
		if (kind === "batch" && cursor === plan.entries.length) return Object.freeze({ ok: true, control: old });
		if (old.revision === Number.MAX_SAFE_INTEGER || (kind === "batch" && batches === Number.MAX_SAFE_INTEGER))
			throw new Error("SIGNING_REVISION_EXHAUSTED");
		const summary = isSigningSummaryRetirementPlan(plan);
		if (summary) {
			const epochs = new Set(plan.entries.map((entry) => entry.key[1]));
			for (const bytes of actual.frames) {
				const frame = decodeCanonical(bytes, imageLimits) as unknown[];
				if (frame[0] === "storageMeta" || !epochs.has((frame[1] as unknown[])[1] as number)) continue;
				if (
					frame[0] === "sealEvidence" ||
					!plan.entries.slice(cursor).some((entry) => entry.store === frame[0] && codec.equal(entry.key, frame[1]))
				)
					throw new Error("SUMMARY_SOURCE_CHANGED");
			}
		}
		for (const [index, entry] of plan.entries.entries()) {
			const table = "store" in entry ? entry.store : "sealEvidence",
				row = this.#database.get(table, entry.key);
			if (index < cursor) {
				if (row !== undefined) throw new Error("EVIDENCE_SOURCE_CHANGED");
				continue;
			}
			if (
				!codec.retired(old.completed, entry.key[1]) ||
				!codec.plainRecord(row) ||
				(!summary && (row.phase !== "finalized" || row.peerEvidence !== undefined)) ||
				(summary && table === "signerState" && (row.highestPrepareQC == null || row.finalizedCommitQC == null)) ||
				row.objectId !== objectId ||
				row.epoch !== entry.key[1] ||
				row.signerId !== entry.key[table === "voteSlots" || table === "voteOutbox" ? 4 : 2] ||
				(!summary && row.storageIncarnation !== this.#database.incarnation) ||
				("revision" in entry && row.revision !== entry.revision) ||
				signingRetirementFrameDigest(encodeCanonical([table, entry.key, row], imageLimits)) !== entry.frameDigest
			)
				throw new Error("EVIDENCE_SOURCE_CHANGED");
		}
		const nextCursor =
				kind === "begin" ? 0 : Math.min(cursor + SIGNING_DETAIL_RETIREMENT_BATCH_ROWS, plan.entries.length),
			removed = new Set<string>();
		for (let index = cursor; index < nextCursor; index++) {
			const entry = plan.entries[index],
				table = "store" in entry ? entry.store : "sealEvidence";
			if (!this.#database.delete(table, entry.key)) throw new Error("EVIDENCE_SOURCE_CHANGED");
			removed.add(Buffer.from(encodeCanonical([table, entry.key], imageLimits)).toString("hex"));
		}
		let removedBytes = 0;
		const remaining = actual.frames.filter((bytes) => {
			const frame = decodeCanonical(bytes, imageLimits) as unknown[];
			const keep = !removed.has(Buffer.from(encodeCanonical([frame[0], frame[1]], imageLimits)).toString("hex"));
			if (!keep) removedBytes += bytes.byteLength;
			return keep;
		});
		const next = codec.control(
			signingRetirementDrainFields(
				old,
				plan,
				nextCursor,
				kind === "begin" ? 0 : batches + 1,
				signingRetirementDataDigest(remaining, objectId)
			),
			objectId,
			this.#database.incarnation
		);
		this.#writeControl(actual, next, objectId, removedBytes);
		return Object.freeze({ ok: true, control: next });
	}
	/** New admissions revoke immediately; physical custody waits for admitted crypto release. */
	close(): Promise<void> {
		this.#closed = true;
		return (this.#closing ??= (async (): Promise<void> => {
			const signing = await Promise.allSettled([...this.#signingHolds]);
			const outcomes = [
				...signing,
				...(await Promise.allSettled([
					...this.#operations,
					...(this.session ? this.#sessionHolds : [...this.#imageHolds].map((held) => held.release())),
				])),
			];
			outcomes.push(...(await Promise.allSettled([this.#closeDatabase()])));
			const causes = outcomes.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
			if (causes.length === 1) throw causes[0];
			if (causes.length > 1) throw new AggregateError(causes, "signing owner close failed", { cause: causes[0] });
		})());
	}
}

// ============================================================================
// Single-DB Node Room Signing Registry + Slice 14a/14b Session & Retention Section
// ============================================================================

type NodeRoomSigningRegistration = Readonly<{
	readonly roomFilename: string;
	readonly incarnation: string;
	isClosed(): boolean;
}>;

const roomSigningStores = new WeakMap<object, NodeRoomSigningRegistration>();

export function registerNodeRoomSigningStore(
	store: object,
	roomFilename: string,
	incarnation: string,
	isClosed: () => boolean
): void {
	roomSigningStores.set(store, Object.freeze({ roomFilename: resolve(roomFilename), incarnation, isClosed }));
}

export function nodeRoomSigningStore(store: unknown): NodeRoomSigningRegistration | undefined {
	return typeof store === "object" && store !== null ? roomSigningStores.get(store) : undefined;
}

function compareRoomSigningKeys(a: SigningKey, b: SigningKey): number {
	for (let index = 0; index < a.length; index++) {
		const left = a[index],
			right = b[index];
		if (left === undefined || right === undefined) throw new Error("INVALID_SIGNING_ADDRESS");
		if (left === right) continue;
		if (typeof left !== typeof right) throw new Error("INVALID_SIGNING_ADDRESS");
		return left < right ? -1 : 1;
	}
	return 0;
}

function readRawSigningMeta(database: DatabaseSync, key: string): unknown {
	const width = cachedStatement(database, "SELECT length(value) AS bytes FROM signing_meta WHERE key=?").get(key);
	if (width === undefined) return undefined;
	if (!codec.safe(width.bytes) || (width.bytes as number) > LIMITS.maxUnionBytes) throw new Error("SIGNING_IMAGE_FULL");
	const row = cachedStatement(database, "SELECT value FROM signing_meta WHERE key=?").get(key);
	return decodeCanonical(row?.value as Uint8Array, imageLimits);
}

function putRawSigningMeta(database: DatabaseSync, key: string, value: unknown): void {
	cachedStatement(
		database,
		"INSERT INTO signing_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
	).run(key, encodeCanonical(value, imageLimits));
}

function readRawSigningRows(
	database: DatabaseSync,
	table: SigningTable,
	objectId: string
): readonly Readonly<{ key: SigningKey; value: unknown }>[] {
	const rows = cachedStatement(database, "SELECT row_key, value FROM signing_rows WHERE family=? AND object_id=?").all(
		table,
		objectId
	) as Array<{ row_key: Uint8Array; value: Uint8Array }>;
	return rows
		.map((row) => ({
			key: decodeCanonical(row.row_key, imageLimits) as SigningKey,
			value: decodeCanonical(row.value, imageLimits),
		}))
		.sort((a, b) => compareRoomSigningKeys(a.key, b.key));
}

function loadRawSigningImage(
	database: DatabaseSync,
	objectId: string,
	incarnation: string,
	allowAbsent: boolean
): SqliteSigningImage {
	const rawControl = readRawSigningMeta(database, codec.keyFor(objectId));
	let control: SigningRetirementControl;
	if (rawControl === undefined) control = codec.idle(objectId, incarnation);
	else {
		const rec = codec.record(rawControl, ["key", "value"]);
		if (rec.key !== codec.keyFor(objectId)) throw new Error("INVALID_SIGNING_CONTROL");
		control = codec.control(rec.value, objectId, incarnation);
	}
	const payloadBytes = Number(
		cachedStatement(
			database,
			"SELECT coalesce(sum(length(row_key)+length(value)),0) AS bytes FROM signing_rows WHERE object_id=?"
		).get(objectId)?.bytes ?? 0
	);
	if (payloadBytes > LIMITS.maxUnionBytes) throw new Error("SIGNING_IMAGE_BYTES_FULL");
	const frames: Uint8Array[] = [];
	const pendingEpochs: number[] = [];
	let logicalBytes = 0;
	let controlBytes = 0;
	let count = 0;
	let present = false;
	const add = (table: string, key: unknown, value: unknown): void => {
		if (++count > 65_536) throw new Error("SIGNING_IMAGE_COUNT_FULL");
		const bytes = encodeCanonical([table, key, value], {
			...imageLimits,
			maxBytes: LIMITS.maxUnionBytes - logicalBytes,
		});
		logicalBytes += bytes.byteLength;
		frames.push(bytes);
		if (table === "storageMeta" && key === codec.keyFor(objectId)) controlBytes = bytes.byteLength;
	};
	for (const key of ["incarnation", `ahe-retirement:${objectId}`, codec.keyFor(objectId)])
		add("storageMeta", key, readRawSigningMeta(database, key) ?? null);
	for (const table of tables) {
		for (const { key, value } of readRawSigningRows(database, table, objectId)) {
			if (
				!codec.plainRecord(value) ||
				value.objectId !== objectId ||
				value.epoch !== key[1] ||
				value.signerId !== key[key.length - 1]
			)
				throw new Error("INVALID_SIGNING_ADDRESS");
			const short = table === "signerState" || table === "sealEvidence";
			if (
				table === "signerState" &&
				(!codec.safe(value.revision) ||
					!codec.safe(value.enteredRound) ||
					(value.retiredBeforeRound !== undefined &&
						(!codec.safe(value.retiredBeforeRound) || value.retiredBeforeRound > value.enteredRound)))
			)
				throw new Error("INVALID_SIGNING_FRONTIER");
			if (!short && (value.round !== key[2] || value.phase !== key[3])) throw new Error("INVALID_SIGNING_ADDRESS");
			add(table, key, value);
			present = true;
			if (table === "voteOutbox" && value.dispatched !== true) pendingEpochs.push(key[1]);
		}
	}
	if (!present && !allowAbsent) throw new Error("SIGNING_ADDRESS_ABSENT");
	const digest = Buffer.from(hashDomain("ts-drp/signing-native-image/v1", ...frames)).toString("hex");
	const data = captureSigningRetirementDataImage(frames, objectId);
	return Object.freeze({
		control,
		get frames() {
			return data.readExactCanonicalRows();
		},
		logicalBytes,
		controlBytes,
		pendingEpochs: Object.freeze(pendingEpochs),
		digest,
		dataDigest: data.digest(),
		data,
	});
}

function readRoomSigningIncarnation(database: DatabaseSync, expected?: string): string {
	const meta = readRawSigningMeta(database, "incarnation");
	if (
		!codec.plainRecord(meta) ||
		meta.key !== "incarnation" ||
		typeof meta.value !== "string" ||
		!/^[0-9a-f]{32}$/u.test(meta.value)
	)
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "signing:incarnation");
	if (expected !== undefined && meta.value !== expected) throw new Error("STORAGE_LOSS");
	return meta.value;
}

export async function acquireNodeRoomSigningRetirement(
	session: NodeRoomRetirementSession,
	input: Readonly<{ objectId: string }>,
	recovery: boolean,
	expectedIncarnation?: string
): Promise<SigningRetirementObservation> {
	const objectId = input.objectId;
	if (typeof objectId !== "string" || objectId.length === 0 || objectId.includes("\0"))
		throw new TypeError("INVALID_SIGNING_ADDRESS");
	return session.runWrite((database) => {
		const incarnation = readRoomSigningIncarnation(database, expectedIncarnation);
		const captured = loadRawSigningImage(database, objectId, incarnation, recovery);
		const writeControl = (actual: SqliteSigningImage, next: SigningRetirementControl, removedBytes = 0): void => {
			const row = signingRetirementStorageMetaRow(objectId, next);
			const bytes = encodeCanonical(["storageMeta", row.key, row], codec.controlLimits);
			if (actual.logicalBytes - actual.controlBytes - removedBytes + bytes.byteLength > LIMITS.maxUnionBytes)
				throw new Error("SIGNING_IMAGE_BYTES_FULL");
			putRawSigningMeta(database, row.key, row);
		};
		const applyMetadata = (
			kind: "prepare" | "commit" | "abort",
			proposed?: SigningRetirementPreparation
		): Promise<SigningRetirementResult> =>
			session.runWrite((writer) => {
				const actual = loadRawSigningImage(writer, objectId, incarnation, recovery);
				try {
					if (actual.digest !== captured.digest) return Object.freeze({ ok: false, reason: "REVALIDATION_REQUIRED" });
					const old = actual.control;
					if (kind === "prepare") {
						if (proposed === undefined) throw new TypeError("INVALID_SIGNING_PREPARATION");
						const parsed = codec.preparation(proposed, objectId);
						if (
							old.active !== null ||
							codec.summaryMaintenancePending(old) ||
							(old.drain != null && old.drain.cursor < old.drain.plan.entries.length)
						)
							return Object.freeze({ ok: false, reason: "RETIREMENT_FENCED" });
						if (!codec.monotone(old.completed, parsed))
							return Object.freeze({ ok: false, reason: "RETIREMENT_NOT_MONOTONE" });
						if (actual.pendingEpochs.some((e) => codec.retired(parsed, e)))
							return Object.freeze({ ok: false, reason: "PUBLICATION_DEBT_HELD" });
						const next = codec.control(
							signingRetirementMetadataFields(old, "prepare", parsed, actual.digest),
							objectId,
							incarnation
						);
						writeControl(actual, next);
						return Object.freeze({ ok: true, control: next });
					}
					if (old.active === null) return Object.freeze({ ok: false, reason: "REVALIDATION_REQUIRED" });
					const next = codec.control(
						signingRetirementMetadataFields(old, kind, undefined, actual.digest),
						objectId,
						incarnation
					);
					writeControl(actual, next);
					return Object.freeze({ ok: true, control: next });
				} finally {
					releaseCapturedSigningRetirementDataImage(actual.data);
				}
			});
		const applyDrain = (
			kind: "begin" | "batch",
			plan?: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
		): Promise<SigningRetirementResult> =>
			session.runWrite((writer) => {
				const actual = loadRawSigningImage(writer, objectId, incarnation, recovery);
				try {
					if (actual.digest !== captured.digest) return Object.freeze({ ok: false, reason: "REVALIDATION_REQUIRED" });
					const old = actual.control;
					const activePlan = kind === "begin" ? plan : old.drain?.plan;
					if (activePlan === undefined) return Object.freeze({ ok: false, reason: "REVALIDATION_REQUIRED" });
					const cursor = kind === "begin" ? 0 : (old.drain?.cursor ?? 0);
					const batches = kind === "begin" ? 0 : (old.drain?.batches ?? 0);
					const nextCursor =
						kind === "begin" ? 0 : Math.min(cursor + SIGNING_DETAIL_RETIREMENT_BATCH_ROWS, activePlan.entries.length);
					const removed = new Set<string>();
					for (let index = cursor; index < nextCursor; index++) {
						const entry = activePlan.entries[index];
						const table = "store" in entry ? entry.store : "sealEvidence";
						const keyBytes = encodeCanonical(entry.key, imageLimits);
						const del = cachedStatement(writer, "DELETE FROM signing_rows WHERE family=? AND row_key=?").run(
							table,
							keyBytes
						);
						if (Number(del.changes) !== 1) throw new Error("EVIDENCE_SOURCE_CHANGED");
						removed.add(Buffer.from(encodeCanonical([table, entry.key], imageLimits)).toString("hex"));
					}
					let removedBytes = 0;
					const remaining = actual.frames.filter((bytes) => {
						const frame = decodeCanonical(bytes, imageLimits) as unknown[];
						const keep = !removed.has(Buffer.from(encodeCanonical([frame[0], frame[1]], imageLimits)).toString("hex"));
						if (!keep) removedBytes += bytes.byteLength;
						return keep;
					});
					const next = codec.control(
						signingRetirementDrainFields(
							old,
							activePlan,
							nextCursor,
							kind === "begin" ? 0 : batches + 1,
							signingRetirementDataDigest(remaining, objectId)
						),
						objectId,
						incarnation
					);
					writeControl(actual, next, removedBytes);
					return Object.freeze({ ok: true, control: next });
				} finally {
					releaseCapturedSigningRetirementDataImage(actual.data);
				}
			});
		const observation: SigningRetirementObservation = Object.freeze({
			control: captured.control,
			imageDigest: captured.digest,
			logicalBytes: captured.logicalBytes,
			readRetirementDataImage: () => captured.data,
			readExactCanonicalRows: () => captured.data.readExactCanonicalRows(),
			check: async () => {
				await Promise.resolve();
			},
			checkSigningScope: async (scope: Readonly<{ epoch: number; round: number; signerId: string }>) => {
				if (
					scope === null ||
					typeof scope !== "object" ||
					!Number.isSafeInteger(scope.epoch) ||
					scope.epoch < 0 ||
					!Number.isSafeInteger(scope.round) ||
					scope.round < 0 ||
					typeof scope.signerId !== "string" ||
					!scope.signerId ||
					scope.signerId.includes("\0")
				)
					throw new TypeError("INVALID_SIGNING_SCOPE");
				canonicalWidth(scope, codec.controlLimits);
				return session.runRead((reader) => {
					const raw = readRawSigningMeta(reader, codec.keyFor(objectId));
					if (raw !== undefined) {
						const rec = codec.record(raw, ["key", "value"]);
						if (rec.key !== codec.keyFor(objectId)) throw new Error("INVALID_SIGNING_CONTROL");
						const ctrl = codec.control(rec.value, objectId, incarnation);
						if (ctrl.active !== null && codec.retired(ctrl.active.preparation, scope.epoch))
							return Object.freeze({ ok: false as const, reason: "RETIREMENT_FENCED" });
						if (ctrl.completed !== null && codec.retired(ctrl.completed, scope.epoch))
							return Object.freeze({ ok: false as const, reason: "SIGNING_RETIRED" });
					}
					const stateRow = cachedStatement(
						reader,
						"SELECT value FROM signing_rows WHERE family='signerState' AND row_key=?"
					).get(encodeCanonical([objectId, scope.epoch, scope.signerId], imageLimits)) as
						| { value: Uint8Array }
						| undefined;
					if (stateRow !== undefined) {
						const state = decodeCanonical(stateRow.value, imageLimits) as Record<string, unknown>;
						const floor = typeof state.retiredBeforeRound === "number" ? state.retiredBeforeRound : 0;
						if (scope.round < floor) return Object.freeze({ ok: false as const, reason: "SIGNING_RETIRED" });
					}
					return Object.freeze({ ok: true as const });
				});
			},
			prepareFence: (proposed: SigningRetirementPreparation) => applyMetadata("prepare", proposed),
			commitPrepared: () => applyMetadata("commit"),
			abortPrepared: () => applyMetadata("abort"),
			beginEvidenceDrain: (plan: SigningEvidenceRetirementPlan) => applyDrain("begin", plan),
			beginSummaryDrain: (plan: SigningSummaryRetirementPlan) => applyDrain("begin", plan),
			drainEvidenceBatch: () => applyDrain("batch"),
			release: async () => {
				releaseCapturedSigningRetirementDataImage(captured.data);
				await Promise.resolve();
			},
		});
		return observation;
	});
}

function signingRetentionCorrupt(detail: string): never {
	throw new RoomRetentionRefusal("RETENTION_CORRUPT", `signing:${detail}`);
}

export function nodeRoomSigningRetentionSection(roomFilename: string, store?: unknown): NodeRoomRetentionSection {
	let expectedIncarnation: string | undefined;
	if (store !== undefined) {
		const owner = nodeRoomSigningStore(store);
		if (owner === undefined || owner.roomFilename !== resolve(roomFilename))
			throw new TypeError("RETENTION_FOREIGN_OWNER");
		if (owner.isClosed()) throw new Error("STORE_CLOSED");
		expectedIncarnation = owner.incarnation;
	}
	return Object.freeze<NodeRoomRetentionSection>({
		owner: "signing" as const,
		prepare: async ({ session, selection, book }) => {
			await Promise.resolve();
			const database = session.database;
			const objectId = selection.objectId;
			const through = selection.throughEpoch;
			const chosen = selection.signing;
			const owned = readRoomSigningIncarnation(database, expectedIncarnation);
			let actual: SqliteSigningImage;
			try {
				actual = loadRawSigningImage(database, objectId, owned, true);
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : "";
				if (message.includes("FULL")) throw new RoomRetentionRefusal("RETENTION_CAPACITY", "signing:image");
				return signingRetentionCorrupt("image");
			}
			try {
				book.charge("signing", actual.logicalBytes);
				const old = actual.control;
				if (old.active !== null) retentionStale("signing:active");
				if (codec.summaryMaintenancePending(old)) retentionStale("signing:summary-debt");
				if (old.drain != null && old.drain.cursor < old.drain.plan.entries.length) retentionStale("signing:drain");

				const bytes = actual.data.readExactCanonicalRows();
				const selections = actual.data.frames;
				const controlKey = codec.keyFor(objectId);
				let base: string | undefined;
				let controlFrame: Uint8Array | undefined;
				const byAddress = new Map<string, number>();
				for (const frame of selections) {
					if (frame.addressKey !== undefined) {
						byAddress.set(frame.addressKey, frame.index);
						continue;
					}
					const decoded = decodeCanonical(bytes[frame.index], imageLimits) as unknown[];
					if (decoded[1] === controlKey) {
						base = roomRetentionRowDigest(bytes[frame.index]);
						controlFrame = bytes[frame.index];
					}
				}
				if (base === undefined || controlFrame === undefined) return signingRetentionCorrupt("control-frame");
				const address = (storeName: string, key: readonly (string | number)[]): string =>
					Array.from(encodeCanonical([storeName, key], imageLimits)).join(",");
				const deletes: NodeRoomRetentionDraftDelete[] = [];
				const named = new Set<string>();
				const removed = new Set<number>();

				const verify = (
					storeName: string,
					key: readonly (string | number)[],
					frameDigest: string
				): Readonly<Record<string, unknown>> => {
					const id = address(storeName, key);
					if (named.has(id)) retentionStale("signing:duplicate");
					named.add(id);
					const index = byAddress.get(id);
					if (index === undefined) return retentionStale("signing:row-missing");
					const frame = bytes[index];
					if (signingRetirementFrameDigest(frame) !== frameDigest) retentionStale("signing:row-changed");
					const row = (decodeCanonical(frame, imageLimits) as unknown[])[2];
					if (!codec.plainRecord(row) || row.objectId !== objectId || row.epoch !== key[1])
						return signingRetentionCorrupt("row");
					removed.add(index);
					deletes.push(
						Object.freeze({ store: storeName, key: Object.freeze([...key]), digest: roomRetentionRowDigest(frame) })
					);
					return row;
				};

				const evidenceEpochs = new Set<number>();
				for (const entry of chosen.evidence) {
					const key = entry.key;
					if (!Array.isArray(key) || key.length !== 3 || key[0] !== objectId || !codec.safe(key[1]) || key[1] > through)
						retentionStale("signing:evidence-key");
					const row = verify("sealEvidence", key, entry.frameDigest);
					if (
						row.signerId !== key[2] ||
						row.phase !== "finalized" ||
						row.peerEvidence !== undefined ||
						row.storageIncarnation !== owned ||
						row.revision !== entry.revision
					)
						retentionStale("signing:evidence-row");
					evidenceEpochs.add(key[1]);
				}

				const summaryEpochs = new Set<number>();
				for (const entry of chosen.summaries) {
					const key = entry.key;
					const short = entry.store === "signerState";
					if (
						!["signerState", "voteSlots", "voteOutbox"].includes(entry.store) ||
						!Array.isArray(key) ||
						key.length !== (short ? 3 : 5) ||
						key[0] !== objectId ||
						!codec.safe(key[1]) ||
						key[1] > through ||
						!(evidenceEpochs.has(key[1]) || codec.retired(old.completed, key[1]))
					)
						retentionStale("signing:summary-key");
					const row = verify(entry.store, key, entry.frameDigest);
					if (
						row.signerId !== key[short ? 2 : 4] ||
						(short && (row.highestPrepareQC == null || row.finalizedCommitQC == null))
					)
						retentionStale("signing:summary-row");
					summaryEpochs.add(key[1] as number);
				}

				for (const frame of selections) {
					if (frame.addressKey === undefined || frame.epoch === undefined || frame.store === "storageMeta") continue;
					if (evidenceEpochs.has(frame.epoch) && frame.store === "sealEvidence" && !removed.has(frame.index))
						retentionStale("signing:evidence-census");
					if (summaryEpochs.has(frame.epoch) && !removed.has(frame.index)) retentionStale("signing:summary-census");
				}

				const prior = old.completed;
				const protectedEpochs = [
					...new Set(
						selections.flatMap((frame) =>
							frame.addressKey !== undefined &&
							frame.store !== "storageMeta" &&
							frame.epoch !== undefined &&
							frame.epoch <= through &&
							!evidenceEpochs.has(frame.epoch) &&
							(prior === null || frame.epoch > prior.throughEpoch || prior.protectedEpochs.includes(frame.epoch))
								? [frame.epoch]
								: []
						)
					),
				].sort((a, b) => a - b);

				const retires = (epoch: number): boolean => epoch <= through && !protectedEpochs.includes(epoch);
				if (actual.pendingEpochs.some(retires)) retentionStale("signing:dispatch-debt");

				let removedBytes = 0;
				for (const frame of selections) if (removed.has(frame.index)) removedBytes += frame.byteLength;
				const imageDigest = actual.digest;
				const logicalBytes = actual.logicalBytes;
				const controlBytes = actual.controlBytes;

				const section: NodeRoomRetentionSectionDraft = Object.freeze({
					owner: "signing" as const,
					base,
					control: roomRetentionControlDigest(controlFrame),
					through,
					deletes: Object.freeze(deletes),
					rewrites: Object.freeze([]),
					compose: async (labels: RoomRetentionLabels) => {
						await Promise.resolve();
						let row: Readonly<{ key: string; value: SigningRetirementControl }>;
						try {
							const proposed = codec.preparation(
								{
									throughEpoch: through,
									protectedEpochs,
									decisionDigest: labels.decisionDigest,
									sourceProofDigest: labels.sourceProofDigest,
								},
								objectId
							);
							if (!codec.monotone(old.completed, proposed)) return retentionStale("signing:monotone");
							if (old.revision >= Number.MAX_SAFE_INTEGER - 1 || old.sequence === Number.MAX_SAFE_INTEGER)
								return retentionStale("signing:revision");
							const prepared = codec.control(
								signingRetirementMetadataFields(old, "prepare", proposed, imageDigest),
								objectId,
								owned
							);
							const committed = codec.control(
								signingRetirementMetadataFields(prepared, "commit", undefined, imageDigest),
								objectId,
								owned
							);
							row = signingRetirementStorageMetaRow(objectId, committed);
						} catch (cause) {
							if (cause instanceof RoomRetentionRefusal) throw cause;
							return retentionStale("signing:transition");
						}
						const width = canonicalWidth(["storageMeta", row.key, row], codec.controlLimits);
						if (logicalBytes - controlBytes - removedBytes + width > LIMITS.maxUnionBytes)
							throw new RoomRetentionRefusal("RETENTION_CAPACITY", "signing:union");
						return Object.freeze({
							value: row,
							digest: retentionValueDigest("storageMeta", row.key, row),
							control: roomRetentionControlDigest(encodeCanonical(["storageMeta", row.key, row], codec.controlLimits)),
						});
					},
					write: async (target: NodeRoomRetentionTarget, writeBook: RoomRetentionProofBook) => {
						await Promise.resolve();
						const delStmt = cachedStatement(database, "DELETE FROM signing_rows WHERE family=? AND row_key=?");
						for (const row of deletes) {
							writeBook.write({ kind: "delete", owner: "signing", store: row.store });
							const keyBytes = encodeCanonical(row.key, imageLimits);
							if (Number(delStmt.run(row.store, keyBytes).changes) !== 1)
								return signingRetentionCorrupt("delete-count");
						}
						writeBook.write({ kind: "control", owner: "signing" });
						const metaRow = target.value as Readonly<{ key: string; value: SigningRetirementControl }>;
						putRawSigningMeta(database, metaRow.key, metaRow);
					},
				});
				return section;
			} finally {
				releaseCapturedSigningRetirementDataImage(actual.data);
			}
		},
	});
}
