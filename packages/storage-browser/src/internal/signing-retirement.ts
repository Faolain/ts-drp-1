import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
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
	signingRetirementDrainFields,
	signingRetirementFrameDigest,
	signingRetirementMetadataFields,
	type SigningRetirementObservation,
	type SigningRetirementPreparation,
	type SigningRetirementResult,
	signingRetirementStorageMetaRow,
	type SigningSummaryRetirementPlan,
} from "@ts-drp/seal/internal/storage-port";
import { AHE_BOUNDED_READ_LIMITS as LIMITS } from "@ts-drp/storage";
import {
	roomRetentionControlDigest,
	type RoomRetentionLabels,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	roomRetentionRowDigest,
} from "@ts-drp/storage/room-head";

import { NativeReadReservationOwner, type RoomRetirementSession } from "./native-read-reservation.js";
import {
	retentionStale,
	retentionValueDigest,
	type RoomRetentionDraftDelete,
	type RoomRetentionSection,
	type RoomRetentionSectionDraft,
	type RoomRetentionTarget,
} from "./room-retention.js";
import { assertCurrentBrowserSchema, SIGNING_PARTICIPANT_SCHEMA_AUTHORITY } from "./schema-idb.js";

const {
	plainRecord,
	record,
	preparation,
	monotone,
	control,
	equal,
	retirementDrainPlan,
	idle,
	retired,
	summaryMaintenancePending,
	incarnationPattern,
	controlLimits,
	keyFor,
	safe,
} = createSigningStorageCodec(LIMITS);

export interface SigningFrontierScope {
	readonly objectId: string;
	readonly epoch: number;
	readonly signerId: string;
}

/**
 * Checks original catalog/incarnation in the admitted native transaction.
 * @param transaction - Same-database native transaction.
 * @param expectedIncarnation - Captured original incarnation.
 */
export async function assertSigningCurrency(transaction: IDBTransaction, expectedIncarnation: string): Promise<void> {
	assertCurrentBrowserSchema(transaction);
	const meta: unknown = await request(transaction.objectStore("storageMeta").get("incarnation"));
	if (!plainRecord(meta) || meta.key !== "incarnation" || meta.value !== expectedIncarnation)
		throw new Error("STORAGE_LOSS");
}

/**
 * Original signer-row round law, shared by normal mutations and held admission.
 * @param transaction - Original native read or mutation transaction.
 * @param scope - Exact original signer-row address.
 * @param expectedIncarnation - Captured native incarnation.
 * @returns Original monotone round floor, zero for an absent signer row.
 */
export async function readSigningFrontier(
	transaction: IDBTransaction,
	scope: SigningFrontierScope,
	expectedIncarnation: string
): Promise<number> {
	const completion = terminal(transaction);
	try {
		await assertSigningCurrency(transaction, expectedIncarnation);
		const state: unknown = await request(
			transaction.objectStore("signerState").get([scope.objectId, scope.epoch, scope.signerId])
		);
		if (state === undefined) return 0;
		if (
			!plainRecord(state) ||
			state.objectId !== scope.objectId ||
			state.epoch !== scope.epoch ||
			state.signerId !== scope.signerId ||
			!safe(state.enteredRound) ||
			!safe(state.revision)
		)
			throw new Error("INVALID_SIGNING_FRONTIER");
		const floor = state.retiredBeforeRound === undefined ? 0 : state.retiredBeforeRound;
		if (!safe(floor) || floor > state.enteredRound) throw new Error("INVALID_SIGNING_FRONTIER");
		return floor;
	} catch (cause) {
		try {
			transaction.abort();
		} catch {
			/* Already terminal. */
		}
		try {
			await completion;
		} catch {
			/* Preserve the native/source failure. */
		}
		throw cause;
	}
}

const stores = SIGNING_PARTICIPANT_SCHEMA_AUTHORITY.stores.map((store) => store.name);
const signingStores = ["signerState", "sealEvidence", "voteSlots", "voteOutbox"] as const;
/** Row gets kept in flight ahead of the serial admission that consumes them. */
const SIGNING_VALUE_WINDOW = 16;
// The addressed capture spends the existing U entitlement, not an additional
// signing entitlement. A native poisoned structured clone precedes this check.
const imageLimits = { maxBytes: LIMITS.maxUnionBytes, maxItems: 65_536, maxDepth: 128 };

function request<T>(value: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		value.addEventListener("success", () => resolve(value.result), { once: true });
		value.addEventListener("error", () => reject(value.error ?? new Error("NATIVE_REQUEST_FAILED")), { once: true });
	});
}

/**
 * Joins the actual native transaction terminal, never an earlier request-error
 * event bubbling through a still-aborting transaction.
 * @param transaction - Original same-database native transaction.
 * @returns Complete or the original abort outcome.
 */
function terminal(transaction: IDBTransaction): Promise<void> {
	const completion = new Promise<void>((resolve, reject) => {
		transaction.addEventListener("complete", () => resolve(), { once: true });
		transaction.addEventListener("abort", () => reject(transaction.error ?? new Error("NATIVE_ABORT")), { once: true });
	});
	void completion.catch(() => undefined);
	return completion;
}

async function nativeControl(
	transaction: IDBTransaction,
	objectId: string,
	incarnation: string
): Promise<
	Readonly<{
		control: SigningRetirementControl;
		incarnationRow: Record<string, unknown>;
		controlRow: unknown;
	}>
> {
	assertCurrentBrowserSchema(transaction);
	if (!incarnationPattern.test(incarnation)) throw new Error("STORAGE_LOSS");
	const meta = record(await request(transaction.objectStore("storageMeta").get("incarnation")), ["key", "value"]);
	if (meta.key !== "incarnation" || meta.value !== incarnation) throw new Error("STORAGE_LOSS");
	const value: unknown = await request(transaction.objectStore("storageMeta").get(keyFor(objectId)));
	if (value === undefined) return { control: idle(objectId, incarnation), incarnationRow: meta, controlRow: value };
	const row = record(value, ["key", "value"]);
	if (row.key !== keyFor(objectId)) throw new Error("INVALID_SIGNING_CONTROL");
	return { control: control(row.value, objectId, incarnation), incarnationRow: meta, controlRow: value };
}

/**
 * Same-native-transaction mechanical admission; not authenticated source eligibility.
 * @param transaction - Original same-database transaction.
 * @param objectId - Exact addressed original object.
 * @param epoch - Original admitted epoch scope.
 * @param incarnation - Original native incarnation.
 * @returns Typed mechanical epoch refusal, or no epoch fence.
 */
export async function signingMutationRefusal(
	transaction: IDBTransaction,
	objectId: string,
	epoch: number,
	incarnation: string
): Promise<string | undefined> {
	const { control: current } = await nativeControl(transaction, objectId, incarnation);
	if (summaryMaintenancePending(current)) return "SIGNING_MAINTENANCE_DEBT";
	if (current.drain !== undefined && current.drain !== null && current.drain.cursor < current.drain.plan.entries.length)
		return "SIGNING_MAINTENANCE_DEBT";
	if (retired(current.completed, epoch)) return "SIGNING_RETIRED";
	if (retired(current.active?.preparation ?? null, epoch)) return "RETIREMENT_FENCED";
	return undefined;
}

interface Image {
	readonly frames: readonly Uint8Array[];
	readonly control: SigningRetirementControl;
	readonly digest: string;
	readonly logicalBytes: number;
	readonly controlBytes: number;
	readonly pendingEpochs: readonly number[];
	readonly dataDigest: string;
	readonly data: ReturnType<typeof captureSigningRetirementDataImage>;
}

/**
 * Captures the original addressed signing image within its existing union-byte
 * entitlement. The commitment provides native currency, not source authority.
 * @param transaction - Same native reservation or strict writer transaction.
 * @param objectId - Exact original addressed object.
 * @param incarnation - Original expected storage incarnation.
 * @param allowAbsent - Permit pristine authentic enrollment without row birth.
 * @returns Bounded exact frames and their original native commitment.
 */
async function image(
	transaction: IDBTransaction,
	objectId: string,
	incarnation: string,
	allowAbsent = false
): Promise<Image> {
	const captured = await nativeControl(transaction, objectId, incarnation);
	const frames: Uint8Array[] = [];
	let logicalBytes = 0,
		count = 0,
		present = false,
		controlBytes = 0;
	const pendingEpochs: number[] = [];
	const add = (store: string, key: IDBValidKey, value: unknown): void => {
		if (++count > 65_536) throw new Error("SIGNING_IMAGE_COUNT_FULL");
		const bytes = encodeCanonical([store, key, value], {
			...imageLimits,
			maxBytes: LIMITS.maxUnionBytes - logicalBytes,
		});
		logicalBytes += bytes.byteLength;
		frames.push(bytes);
		if (store === "storageMeta" && key === keyFor(objectId)) controlBytes = bytes.byteLength;
	};
	for (const key of ["incarnation", `ahe-retirement:${objectId}`, keyFor(objectId)]) {
		// These rows were just captured and validated in this SAME native
		// transaction. Reuse their exact values, not a previous transaction's
		// currency or admission decision. Nothing escapes before image creation.
		const value: unknown =
			key === "incarnation"
				? captured.incarnationRow
				: key === keyFor(objectId)
					? captured.controlRow
					: await request(transaction.objectStore("storageMeta").get(key));
		// Absence is committed too, without granting a missing metadata row authority.
		add("storageMeta", key, value === undefined ? null : value);
	}
	for (const name of signingStores) {
		const native = transaction.objectStore(name);
		// The same ordered primary keys the key cursor walked, in one native read
		// bounded by the remaining row capacity (+1 so overflow still refuses).
		const keys = await request(native.getAllKeys(IDBKeyRange.bound([objectId], [objectId, []]), 65_537 - count));
		const values: Promise<unknown>[] = [];
		let issued = 0;
		for (let index = 0; index < keys.length; index++) {
			const key = keys[index];
			if (!Array.isArray(key) || key[0] !== objectId || !safe(key[1])) throw new Error("INVALID_SIGNING_ADDRESS");
			const short = name === "signerState" || name === "sealEvidence";
			if (
				key.length !== (short ? 3 : 5) ||
				typeof key[key.length - 1] !== "string" ||
				(!short && (!safe(key[2]) || !["prepare", "commit", "round-change"].includes(key[3] as string)))
			)
				throw new Error("INVALID_SIGNING_ADDRESS");
			// Key/count/minimum canonical frame admission precedes this row's
			// consumption. At most SIGNING_VALUE_WINDOW - 1 later rows are already
			// in flight. An oversized poisoned row itself remains an IDB
			// structured-clone substrate limitation, not a JS preallocation proof.
			if (count >= 65_536 || logicalBytes + canonicalWidth([name, key, null], imageLimits) > LIMITS.maxUnionBytes)
				throw new Error("SIGNING_IMAGE_FULL");
			while (issued < keys.length && issued < index + SIGNING_VALUE_WINDOW) {
				const pending = request(native.get(keys[issued]));
				// Rows past a refusal are never observed; consumed rows keep their error.
				void pending.catch(() => undefined);
				values[issued++] = pending;
			}
			const value = (await values[index]) as Record<string, unknown>;
			if (
				value === null ||
				typeof value !== "object" ||
				value.objectId !== objectId ||
				value.epoch !== key[1] ||
				value.signerId !== key[key.length - 1]
			)
				throw new Error("INVALID_SIGNING_ADDRESS");
			if (
				name === "signerState" &&
				(!safe(value.revision) ||
					!safe(value.enteredRound) ||
					(value.retiredBeforeRound !== undefined &&
						(!safe(value.retiredBeforeRound) || value.retiredBeforeRound > value.enteredRound)))
			)
				throw new Error("INVALID_SIGNING_FRONTIER");
			if (!short && (value.round !== key[2] || value.phase !== key[3])) throw new Error("INVALID_SIGNING_ADDRESS");
			add(name, key, value);
			present = true;
			if (name === "voteOutbox" && value.dispatched !== true) pendingEpochs.push(key[1]);
		}
	}
	if (!present && !allowAbsent) throw new Error("SIGNING_ADDRESS_ABSENT");
	const digest = Array.from(hashDomain("ts-drp/signing-native-image/v1", ...frames), (byte) =>
		byte.toString(16).padStart(2, "0")
	).join("");
	// Preserve the original full decoder's byte/item/depth validation once for
	// this freshly encoded image. Its private parsed rows serve later projections
	// in this same native transaction, never another transaction's currency.
	const data = captureSigningRetirementDataImage(frames, objectId);
	frames.length = 0; // Drop encoded inputs: the parser owns the sole retained inventory.
	return {
		control: captured.control,
		digest,
		logicalBytes,
		controlBytes,
		pendingEpochs,
		// The parser is the sole retained byte inventory. Encoded inputs above
		// can now drop; callers receive the original detached mutable byte view.
		get frames(): readonly Uint8Array<ArrayBufferLike>[] {
			return data.readExactCanonicalRows();
		},
		dataDigest: data.digest(),
		data,
	};
}

// The original native writer reuses this exact bounded census/parser for its
// whole-image CAS; no second authority or collector owns row eligibility.
export { image as readSigningNativeImage, terminal as signingNativeTransactionComplete };

/**
 * Original mechanical admission of a signing control transition, before any native work.
 * @param current - The captured control.
 * @param objectId - Exact addressed object.
 * @param kind - The transition.
 * @param value - The proposed preparation, for prepare.
 * @returns The original refusal, or the parsed preparation.
 */
function signingTransitionAdmission(
	current: SigningRetirementControl,
	objectId: string,
	kind: "prepare" | "abort" | "commit",
	value: SigningRetirementPreparation | undefined
):
	| Readonly<{ ok: false; reason: string }>
	| Readonly<{ ok: true; proposed: SigningRetirementPreparation | undefined }> {
	if ((kind === "prepare") === (current.active !== null)) return { ok: false, reason: "ILLEGAL_TRANSITION" };
	const drain = current.drain;
	if (kind === "prepare" && summaryMaintenancePending(current))
		return { ok: false, reason: "SIGNING_MAINTENANCE_DEBT" };
	if (kind === "prepare" && drain !== undefined && drain !== null && drain.cursor < drain.plan.entries.length)
		return { ok: false, reason: "SIGNING_MAINTENANCE_DEBT" };
	let proposed: SigningRetirementPreparation | undefined;
	if (kind === "prepare") {
		try {
			proposed = preparation(value, objectId);
		} catch {
			return { ok: false, reason: "MALFORMED_INPUT" };
		}
		if (!monotone(current.completed, proposed)) return { ok: false, reason: "RETIRED_HOLE_REINTRODUCED" };
	}
	return { ok: true, proposed };
}

/**
 * Original signing control transition inside the caller's strict writer: the whole
 * native image must equal the captured one, then the next control is written.
 * Every refusal is returned before any write; the caller owns the terminal.
 * @param transaction - Strict read-write transaction over the signing stores.
 * @param objectId - Exact addressed object.
 * @param incarnation - Expected original native incarnation.
 * @param allowAbsent - Received recovery may own a never-signing address.
 * @param capturedDigest - The captured native image commitment.
 * @param kind - The transition.
 * @param proposed - The admitted preparation, for prepare.
 * @returns The original result.
 */
async function signingTransitionBody(
	transaction: IDBTransaction,
	objectId: string,
	incarnation: string,
	allowAbsent: boolean,
	capturedDigest: string,
	kind: "prepare" | "abort" | "commit",
	proposed: SigningRetirementPreparation | undefined
): Promise<SigningRetirementResult> {
	const actual = await image(transaction, objectId, incarnation, allowAbsent);
	if (actual.digest !== capturedDigest) {
		return { ok: false, reason: "NATIVE_IMAGE_CHANGED" };
	}
	const old = actual.control;
	if (old.revision === Number.MAX_SAFE_INTEGER || (kind === "prepare" && old.sequence === Number.MAX_SAFE_INTEGER))
		throw new Error("SIGNING_REVISION_EXHAUSTED");
	if (kind === "prepare" && actual.pendingEpochs.some((epoch) => retired(proposed ?? null, epoch))) {
		return { ok: false, reason: "SIGNING_DISPATCH_DEBT" };
	}
	const next = control(signingRetirementMetadataFields(old, kind, proposed, actual.digest), objectId, incarnation);
	const row = signingRetirementStorageMetaRow(objectId, next);
	const bytes = encodeCanonical(["storageMeta", row.key, row], controlLimits);
	if (actual.logicalBytes - actual.controlBytes + bytes.byteLength > LIMITS.maxUnionBytes)
		throw new Error("SIGNING_IMAGE_BYTES_FULL");
	await request(transaction.objectStore("storageMeta").put(row));
	return Object.freeze({ ok: true, control: next });
}

/**
 * Original mechanical admission of a signing drain transition, before any native work.
 * @param current - The captured control.
 * @param objectId - Exact addressed object.
 * @param incarnation - Original native incarnation.
 * @param kind - Begin or one batch.
 * @param value - The proposed plan, for begin.
 * @returns The original refusal, or the parsed plan.
 */
function signingDrainAdmission(
	current: SigningRetirementControl,
	objectId: string,
	incarnation: string,
	kind: "begin" | "batch",
	value: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan | undefined
):
	| Readonly<{ ok: false; reason: string }>
	| Readonly<{ ok: true; plan: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan }> {
	let plan: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan;
	try {
		plan =
			kind === "begin"
				? retirementDrainPlan(value, objectId, incarnation)
				: retirementDrainPlan(current.drain?.plan, objectId, incarnation);
	} catch {
		return { ok: false, reason: "MALFORMED_INPUT" };
	}
	if (
		current.active !== null ||
		current.completed === null ||
		(current.completed.summarySource !== undefined && !isSigningSummaryRetirementPlan(plan)) ||
		(kind === "begin" && current.drain != null)
	)
		return { ok: false, reason: "ILLEGAL_TRANSITION" };
	return { ok: true, plan };
}

/**
 * Original signing drain transition inside the caller's strict writer: exact image,
 * plan and source checks, every remaining descriptor checked before any delete, then
 * the bounded batch delete and the next control. Refusals are returned before any write.
 * @param transaction - Strict read-write transaction over the signing stores.
 * @param objectId - Exact addressed object.
 * @param incarnation - Expected original native incarnation.
 * @param capturedDigest - The captured native image commitment.
 * @param kind - Begin or one batch.
 * @param plan - The admitted plan.
 * @returns The original result.
 */
async function signingDrainBody(
	transaction: IDBTransaction,
	objectId: string,
	incarnation: string,
	capturedDigest: string,
	kind: "begin" | "batch",
	plan: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
): Promise<SigningRetirementResult> {
	const actual = await image(transaction, objectId, incarnation),
		old = actual.control;
	if (actual.digest !== capturedDigest) {
		return { ok: false, reason: "NATIVE_IMAGE_CHANGED" };
	}
	const state = old.drain;
	if (kind === "begin") {
		if (!equal(old, plan.baseControl) || actual.dataDigest !== plan.sourceDataDigest) {
			return { ok: false, reason: "EVIDENCE_SOURCE_CHANGED" };
		}
	} else if (
		state == null ||
		!equal(state.plan, plan) ||
		old.active !== null ||
		!equal(old.completed, plan.baseControl.completed) ||
		old.sequence !== plan.baseControl.sequence ||
		old.revision !== plan.baseControl.revision + 1 + state.batches ||
		actual.dataDigest !== state.remainingDataDigest
	) {
		return { ok: false, reason: "EVIDENCE_SOURCE_CHANGED" };
	}
	if (actual.pendingEpochs.some((epoch) => retired(old.completed, epoch))) {
		return { ok: false, reason: "SIGNING_DISPATCH_DEBT" };
	}
	const cursor = state?.cursor ?? 0,
		batches = state?.batches ?? 0;
	if (kind === "batch" && cursor === plan.entries.length) {
		return Object.freeze({ ok: true, control: old });
	}
	if (old.revision === Number.MAX_SAFE_INTEGER || (kind === "batch" && batches === Number.MAX_SAFE_INTEGER))
		throw new Error("SIGNING_REVISION_EXHAUSTED");
	const summary = isSigningSummaryRetirementPlan(plan);
	const removed = new Set<string>();
	const selectedSummary = isSigningSummaryRetirementPlan(plan) ? plan : undefined;
	if (selectedSummary !== undefined) {
		const epochs = new Set(selectedSummary.entries.map((entry) => entry.key[1]));
		for (const frame of actual.data.frames) {
			if (frame.store === "storageMeta" || !epochs.has(frame.epoch as number)) continue;
			if (
				frame.store === "sealEvidence" ||
				!selectedSummary.entries
					.slice(cursor)
					.some(
						(entry) =>
							entry.store === frame.store &&
							Array.from(encodeCanonical([entry.store, entry.key], imageLimits)).join(",") === frame.addressKey
					)
			)
				throw new Error("SUMMARY_SOURCE_CHANGED");
		}
	}
	// Every remaining descriptor is mechanically checked before any DELETE;
	// the original private caller must have authenticated eligibility.
	for (const [index, entry] of plan.entries.entries()) {
		const store = "store" in entry ? entry.store : "sealEvidence";
		const row: unknown = await request(transaction.objectStore(store).get([...entry.key]));
		if (index < cursor) {
			if (row !== undefined) throw new Error("EVIDENCE_SOURCE_CHANGED");
			continue;
		}
		if (
			!retired(old.completed, entry.key[1]) ||
			!plainRecord(row) ||
			(!summary && (row.phase !== "finalized" || row.peerEvidence !== undefined)) ||
			(summary && store === "signerState" && (row.highestPrepareQC == null || row.finalizedCommitQC == null)) ||
			row.objectId !== objectId ||
			row.epoch !== entry.key[1] ||
			row.signerId !== entry.key[store === "voteSlots" || store === "voteOutbox" ? 4 : 2] ||
			(!summary && row.storageIncarnation !== incarnation) ||
			("revision" in entry && row.revision !== entry.revision) ||
			signingRetirementFrameDigest(encodeCanonical([store, entry.key, row], imageLimits)) !== entry.frameDigest
		)
			throw new Error("EVIDENCE_SOURCE_CHANGED");
	}
	const nextCursor =
		kind === "begin" ? 0 : Math.min(cursor + SIGNING_DETAIL_RETIREMENT_BATCH_ROWS, plan.entries.length);
	for (let index = cursor; index < nextCursor; index++) {
		const entry = plan.entries[index];
		const store = "store" in entry ? entry.store : "sealEvidence";
		await request(transaction.objectStore(store).delete([...entry.key]));
		removed.add(Array.from(encodeCanonical([store, entry.key], imageLimits)).join(","));
	}
	let removedBytes = 0;
	const excluded = new Set<number>();
	for (const frame of actual.data.frames) {
		if (frame.addressKey !== undefined && removed.has(frame.addressKey)) {
			removedBytes += frame.byteLength;
			excluded.add(frame.index);
		}
	}
	const next = control(
		signingRetirementDrainFields(
			old,
			plan,
			nextCursor,
			kind === "begin" ? 0 : batches + 1,
			actual.data.digest(excluded)
		),
		objectId,
		incarnation
	);
	const row = signingRetirementStorageMetaRow(objectId, next),
		bytes = encodeCanonical(["storageMeta", row.key, row], controlLimits);
	if (actual.logicalBytes - actual.controlBytes - removedBytes + bytes.byteLength > LIMITS.maxUnionBytes)
		throw new Error("SIGNING_IMAGE_BYTES_FULL");
	await request(transaction.objectStore("storageMeta").put(row));
	return Object.freeze({ ok: true, control: next });
}

/** Child custody of the original signing/evidence connection, not another authority owner. */
interface SharedSigningGroup {
	readonly objectId: string;
	readonly kind: "dependency" | "retirement" | "recovery";
	readonly roles: Set<"vote" | "evidence">;
	capture: Promise<SigningRetirementObservation> | undefined;
	open: boolean;
	remaining: number;
	release?: Promise<void>;
}

export class SigningRetirementOwner {
	readonly #database: IDBDatabase;
	readonly #incarnation: string;
	readonly #reads: NativeReadReservationOwner;
	readonly #operations = new Set<Promise<unknown>>();
	readonly #signingHolds = new Set<Promise<void>>();
	#closed = false;
	#closing?: Promise<void>;
	#sharedGroup?: SharedSigningGroup;

	/**
	 * Uses only the original connection and native read-lifetime owner.
	 * @param database - Original signing/evidence database connection.
	 * @param incarnation - Captured original native incarnation.
	 */
	constructor(database: IDBDatabase, incarnation: string) {
		this.#database = database;
		this.#incarnation = incarnation;
		this.#reads = new NativeReadReservationOwner(database);
	}

	/** Signing-only RO: authentic enrollment may legitimately have no initial row. */
	async acquireSigningAdmission(input: Readonly<{ objectId: string }>): Promise<SigningNativeRead> {
		const copied = record(input, ["objectId"]);
		if (typeof copied.objectId !== "string" || !copied.objectId || copied.objectId.includes("\0"))
			throw new TypeError("INVALID_SIGNING_ADDRESS");
		const objectId = copied.objectId;
		canonicalWidth(objectId, controlLimits);
		if (this.#closed) throw new Error("STORE_CLOSED");
		const held = await this.#reads.acquire({ objectId });
		try {
			// Same bounded parser/census, but read-only authentic enrollment may
			// be pristine. It never admits retirement-control metadata birth.
			await this.#reads.runRead(() => image(this.#reads.readTransaction(stores), objectId, this.#incarnation, true));
			await held.check();
			if (this.#closed) throw new Error("STORE_CLOSED");
		} catch (primary) {
			try {
				await held.release();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "signing admission acquisition failed", { cause: primary });
			}
			throw primary;
		}
		const isClosed = (): boolean => this.#closed;
		const holds = this.#signingHolds;
		const checkScope = this.#checkSigningScope.bind(this);
		let released = false;
		let resolveJoin!: () => void, rejectJoin!: (cause: unknown) => void;
		const joined = new Promise<void>((resolve, reject) => {
			resolveJoin = resolve;
			rejectJoin = reject;
		});
		void joined.catch(() => undefined);
		this.#signingHolds.add(joined);
		let releaseTask: Promise<void> | undefined;
		const admission: SigningNativeRead = Object.freeze({
			incarnation: this.#incarnation,
			async check() {
				if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
				if (released || isClosed()) throw new Error("READ_RELEASED");
				await held.check();
			},
			async checkSigningScope(input: Readonly<{ epoch: number; round: number; signerId: string }>) {
				if (this !== admission) throw new TypeError("FOREIGN_SIGNING_ADMISSION");
				if (released || isClosed()) return { ok: false as const, reason: "READ_RELEASED" };
				return checkScope(held, objectId, input);
			},
			release() {
				if (this !== admission) return Promise.reject(new TypeError("FOREIGN_SIGNING_ADMISSION"));
				released = true;
				return (releaseTask ??= held.release().then(
					() => {
						holds.delete(joined);
						resolveJoin();
					},
					(cause) => {
						holds.delete(joined);
						rejectJoin(cause);
						throw cause;
					}
				));
			},
		});
		return admission;
	}

	async #checkSigningScope(
		held: Awaited<ReturnType<NativeReadReservationOwner["acquire"]>>,
		objectId: string,
		input: Readonly<{ epoch: number; round: number; signerId: string }>
	): Promise<Readonly<{ ok: true } | { ok: false; reason: string }>> {
		const scope = record(input, ["epoch", "round", "signerId"]);
		if (
			!safe(scope.epoch) ||
			!safe(scope.round) ||
			typeof scope.signerId !== "string" ||
			!scope.signerId ||
			scope.signerId.includes("\0")
		)
			throw new TypeError("INVALID_SIGNING_SCOPE");
		canonicalWidth(scope, controlLimits);
		await held.check();
		const result = await this.#reads.runRead(async () => {
			const transaction = this.#reads.readTransaction(stores);
			let refusal: string | undefined;
			try {
				refusal = await signingMutationRefusal(transaction, objectId, scope.epoch as number, this.#incarnation);
			} catch (cause) {
				if (cause instanceof Error && cause.message === "STORAGE_LOSS")
					return { ok: false as const, reason: "STORAGE_LOSS" };
				throw cause;
			}
			if (refusal !== undefined) return { ok: false as const, reason: refusal };
			const floor = await readSigningFrontier(
				transaction,
				{ objectId, epoch: scope.epoch as number, signerId: scope.signerId as string },
				this.#incarnation
			);
			return (scope.round as number) < floor
				? { ok: false as const, reason: "SIGNING_RETIRED" }
				: { ok: true as const };
		});
		await held.check();
		return Object.freeze(result);
	}

	/**
	 * Acquires addressed bounded native custody, not source eligibility.
	 * @param input - Exact existing object address.
	 * @returns Identity-bound captured native observation.
	 */
	async acquire(input: Readonly<{ objectId: string }>): Promise<SigningRetirementObservation> {
		return this.#acquireImage(input, false);
	}

	/** Received recovery may own a never-signing native address. Capture actual
	 * absence and all safety metadata under the same reservation/CAS; the semantic
	 * recovery owner still authenticates eligibility before any metadata write.
	 * Ordinary creator capture and every detail-drain prerequisite are unchanged. */
	async acquireRecovery(input: Readonly<{ objectId: string }>): Promise<SigningRetirementObservation> {
		return this.#acquireImage(input, true);
	}

	/**
	 * Captures even an empty native domain without control birth or mutation capability.
	 * @param input - Exact existing object address.
	 * @returns Identity-bound native read observation without retirement authority.
	 */
	async acquireDependency(input: Readonly<{ objectId: string }>): Promise<SigningDependencyObservation> {
		const observation = await this.#acquireImage(input, true);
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

	/** Only the paired native factory calls this role-addressed dependency seam.
	 * Validity is exact backend/owner/object/open capture, not actor or epoch
	 * authority. Each caller independently authenticates and pays its full rows.
	 * One group has at most one child per facet; no retirement methods escape. */
	acquireSharedDependency(
		input: Readonly<{ objectId: string }>,
		role: "vote" | "evidence"
	): Promise<SigningDependencyObservation> {
		return this.#trackSharedAcquisition(input, role, "dependency");
	}

	/** Paired facets share one physical image, not two competing reservations.
	 * Mutation is available only after all sibling custody and admitted reads join.
	 * The original image owner still performs its full fresh native RW/CAS. */
	acquireSharedRetirement(
		input: Readonly<{ objectId: string }>,
		role: "vote" | "evidence",
		recovery = false
	): Promise<SigningRetirementObservation> {
		return this.#trackSharedAcquisition(
			input,
			role,
			recovery ? "recovery" : "retirement"
		) as Promise<SigningRetirementObservation>;
	}

	#trackSharedAcquisition(
		input: Readonly<{ objectId: string }>,
		role: "vote" | "evidence",
		kind: SharedSigningGroup["kind"]
	): Promise<SigningDependencyObservation | SigningRetirementObservation> {
		const task = this.#acquireSharedObservation(input, role, kind);
		this.#operations.add(task);
		void task.then(
			() => this.#operations.delete(task),
			() => this.#operations.delete(task)
		);
		return task;
	}

	async #acquireSharedObservation(
		input: Readonly<{ objectId: string }>,
		role: "vote" | "evidence",
		kind: SharedSigningGroup["kind"]
	): Promise<SigningDependencyObservation | SigningRetirementObservation> {
		const copied = record(input, ["objectId"]);
		if (
			typeof copied.objectId !== "string" ||
			!copied.objectId ||
			copied.objectId.includes("\0") ||
			(role !== "vote" && role !== "evidence")
		)
			throw new TypeError("INVALID_SIGNING_ADDRESS");
		const objectId = copied.objectId;
		canonicalWidth(objectId, controlLimits);
		if (this.#closed) throw new Error("STORE_CLOSED");
		let group = this.#sharedGroup;
		if (group === undefined) {
			group = {
				objectId,
				kind,
				roles: new Set(),
				open: true,
				remaining: 0,
				capture: this.#acquireImage({ objectId }, kind !== "retirement"),
			};
			this.#sharedGroup = group;
		}
		if (
			group.capture === undefined ||
			!group.open ||
			group.objectId !== objectId ||
			group.kind !== kind ||
			group.roles.has(role)
		)
			throw new Error("SIGNING_DEPENDENCY_ADMISSION_REFUSED");
		group.roles.add(role);
		group.remaining++;
		const isClosed = (): boolean => this.#closed;
		const admitted = group;

		const releaseSlot = (): Promise<void> => {
			admitted.open = false;
			admitted.remaining--;
			if (admitted.remaining !== 0) return Promise.resolve();
			const capture = admitted.capture;
			if (capture === undefined) throw new Error("READ_RELEASED");
			return (admitted.release ??= capture
				.then(
					(observation) => observation.release(),
					() => undefined
				)
				.finally(() => {
					admitted.capture = undefined;
					if (this.#sharedGroup === admitted) this.#sharedGroup = undefined;
				}));
		};
		let observation: SigningRetirementObservation | undefined,
			rows: readonly Uint8Array[],
			childControl: SigningRetirementControl;
		try {
			observation = await group.capture;
			await observation.check();
			if (this.#closed) throw new Error("STORE_CLOSED");
			rows = observation.readExactCanonicalRows();
			childControl = control(observation.control, objectId, this.#incarnation);
		} catch (primary) {
			try {
				await releaseSlot();
			} catch (cleanup) {
				throw new AggregateError([primary, cleanup], "shared signing acquisition and release failed", {
					cause: primary,
				});
			}
			throw primary;
		}
		const currentObservation = (): SigningRetirementObservation => {
			if (observation === undefined) throw new Error("READ_RELEASED");
			return observation;
		};
		let live = true,
			releaseTask: Promise<void> | undefined;
		const pending = new Set<Promise<unknown>>();
		const track = <T>(task: Promise<T>): Promise<T> => {
			pending.add(task);
			this.#operations.add(task);
			void task.then(
				() => {
					pending.delete(task);
					this.#operations.delete(task);
				},
				() => {
					pending.delete(task);
					this.#operations.delete(task);
				}
			);
			return task;
		};
		const mutate = (
			self: unknown,
			action: () => Promise<SigningRetirementResult>
		): Promise<SigningRetirementResult> => {
			if (self !== child) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
			if (!live || isClosed()) return Promise.resolve({ ok: false, reason: "READ_RELEASED" });
			if (admitted.remaining !== 1 || pending.size !== 0)
				return Promise.resolve({ ok: false, reason: "READ_JOIN_REQUIRED" });
			// Synchronous revocation prevents a sibling or new check from racing
			// the original transition's release-and-CAS boundary. Arguments are
			// captured synchronously by that original transition, before any await.
			live = false;
			admitted.open = false;
			return track(action());
		};
		const child: SigningDependencyObservation | SigningRetirementObservation = Object.freeze({
			control: childControl,
			imageDigest: observation.imageDigest,
			logicalBytes: observation.logicalBytes,
			readExactCanonicalRows: function () {
				if (this !== child) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
				if (!live || isClosed()) throw new Error("READ_RELEASED");
				return Object.freeze(rows.map((bytes) => bytes.slice()));
			},
			readRetirementDataImage: function () {
				if (this !== child) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
				if (!live || isClosed()) throw new Error("READ_RELEASED");
				const current = currentObservation();
				if (current.readRetirementDataImage === undefined) throw new TypeError("missing retirement image reader");
				return current.readRetirementDataImage();
			},
			check: function () {
				if (this !== child) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
				if (!live || isClosed()) return Promise.reject(new Error("READ_RELEASED"));
				const task = Promise.resolve().then(async () => {
					if (!live || isClosed()) throw new Error("READ_RELEASED");
					await currentObservation().check();
					if (!live || isClosed()) throw new Error("READ_RELEASED");
				});
				return track(task);
			},
			release: function () {
				if (this !== child) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
				if (releaseTask !== undefined) return releaseTask;
				live = false;
				admitted.open = false;
				return (releaseTask = Promise.allSettled([...pending]).then(() => {
					rows = Object.freeze([]);
					observation = undefined;
					return releaseSlot();
				}));
			},
			...(kind === "dependency"
				? {}
				: {
						checkSigningScope: function (
							input: Readonly<{ epoch: number; round: number; signerId: string }>
						): Promise<Readonly<{ ok: true } | { ok: false; reason: string }>> {
							if (this !== child) return Promise.reject(new TypeError("FOREIGN_SIGNING_OBSERVATION"));
							if (!live || isClosed()) return Promise.resolve({ ok: false as const, reason: "READ_RELEASED" });
							return track(currentObservation().checkSigningScope(input));
						},
						prepareFence: function (value: SigningRetirementPreparation): Promise<SigningRetirementResult> {
							return mutate(this, () => currentObservation().prepareFence(value));
						},
						abortPrepared: function (): Promise<SigningRetirementResult> {
							return mutate(this, () => currentObservation().abortPrepared());
						},
						commitPrepared: function (): Promise<SigningRetirementResult> {
							return mutate(this, () => currentObservation().commitPrepared());
						},
						beginEvidenceDrain: function (value: SigningEvidenceRetirementPlan): Promise<SigningRetirementResult> {
							return mutate(this, () => currentObservation().beginEvidenceDrain(value));
						},
						beginSummaryDrain: function (value: SigningSummaryRetirementPlan): Promise<SigningRetirementResult> {
							return mutate(this, () => currentObservation().beginSummaryDrain(value));
						},
						drainEvidenceBatch: function (): Promise<SigningRetirementResult> {
							return mutate(this, () => currentObservation().drainEvidenceBatch());
						},
					}),
		});
		return child;
	}

	async #acquireImage(
		input: Readonly<{ objectId: string }>,
		allowAbsent: boolean
	): Promise<SigningRetirementObservation> {
		const copied = record(input, ["objectId"]);
		if (typeof copied.objectId !== "string" || copied.objectId.length === 0 || copied.objectId.includes("\0"))
			throw new TypeError("INVALID_SIGNING_ADDRESS");
		const objectId = copied.objectId;
		canonicalWidth(objectId, controlLimits);
		if (this.#closed) throw new Error("STORE_CLOSED");
		const held = await this.#reads.acquire({ objectId });
		let captured: Image;
		try {
			captured = await this.#reads.runRead(() =>
				image(this.#reads.readTransaction(stores), objectId, this.#incarnation, allowAbsent)
			);
			await held.check();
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
			used = false;
		const isClosed = (): boolean => this.#closed;
		const checkScope = this.#checkSigningScope.bind(this);
		let released: Promise<void> | undefined;
		const release = (): Promise<void> => {
			live = false;
			releaseCapturedSigningRetirementDataImage(captured.data);
			return (released ??= held.release());
		};
		const receiver = (self: unknown): void => {
			if (self !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
		};
		const transition = (
			kind: "prepare" | "abort" | "commit",
			value?: SigningRetirementPreparation
		): Promise<SigningRetirementResult> => {
			if (!live || used || this.#closed) return Promise.resolve({ ok: false, reason: "READ_RELEASED" });
			const admission = signingTransitionAdmission(captured.control, objectId, kind, value);
			if (!admission.ok) return Promise.resolve(admission);
			const proposed = admission.proposed;
			used = true;
			const operation = (async (): Promise<SigningRetirementResult> => {
				await release(); // Revoke and join the physical RO before entering RW.
				if (this.#closed) return { ok: false, reason: "STORE_CLOSED" };
				const transaction = this.#database.transaction(stores, "readwrite", { durability: "strict" });
				const completion = terminal(transaction);
				try {
					if (transaction.durability !== "strict") throw new Error("STRICT_DURABILITY_UNAVAILABLE");
					const result = await signingTransitionBody(
						transaction,
						objectId,
						this.#incarnation,
						allowAbsent,
						captured.digest,
						kind,
						proposed
					);
					await completion;
					return result;
				} catch (primary) {
					try {
						transaction.abort();
					} catch {
						/* Already terminal. */
					}
					try {
						await completion;
					} catch {
						/* Preserve original failure. */
					}
					throw primary;
				}
			})();
			this.#operations.add(operation);
			void operation.then(
				() => this.#operations.delete(operation),
				() => this.#operations.delete(operation)
			);
			return operation;
		};
		const drainTransition = (
			kind: "begin" | "batch",
			value?: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
		): Promise<SigningRetirementResult> => {
			if (!live || used || this.#closed) return Promise.resolve({ ok: false, reason: "READ_RELEASED" });
			const admission = signingDrainAdmission(captured.control, objectId, this.#incarnation, kind, value);
			if (!admission.ok) return Promise.resolve(admission);
			const plan = admission.plan;
			used = true;
			const operation = (async (): Promise<SigningRetirementResult> => {
				await release();
				if (this.#closed) return { ok: false, reason: "STORE_CLOSED" };
				const transaction = this.#database.transaction(stores, "readwrite", { durability: "strict" });
				const completion = terminal(transaction);
				try {
					if (transaction.durability !== "strict") throw new Error("STRICT_DURABILITY_UNAVAILABLE");
					const result = await signingDrainBody(transaction, objectId, this.#incarnation, captured.digest, kind, plan);
					await completion;
					return result;
				} catch (primary) {
					try {
						transaction.abort();
					} catch {
						/* Already terminal. */
					}
					try {
						await completion;
					} catch {
						/* Preserve the original native failure. */
					}
					throw primary;
				}
			})();
			this.#operations.add(operation);
			void operation.then(
				() => this.#operations.delete(operation),
				() => this.#operations.delete(operation)
			);
			return operation;
		};
		const observation: SigningRetirementObservation = Object.freeze({
			readRetirementDataImage: function () {
				receiver(this);
				if (!live || used || isClosed()) throw new Error("READ_RELEASED");
				return captured.data;
			},
			readExactCanonicalRows: function () {
				receiver(this);
				if (!live || used || isClosed()) throw new Error("READ_RELEASED");
				return captured.frames;
			},
			control: captured.control,
			imageDigest: captured.digest,
			logicalBytes: captured.logicalBytes,
			check: async function () {
				receiver(this);
				if (!live || used) throw new Error("READ_RELEASED");
				await held.check();
			},
			checkSigningScope: async function (
				this: SigningRetirementObservation,
				input: Readonly<{ epoch: number; round: number; signerId: string }>
			): Promise<Readonly<{ ok: true } | { ok: false; reason: string }>> {
				receiver(this);
				if (!live || used) return Object.freeze({ ok: false as const, reason: "READ_RELEASED" });
				return checkScope(held, objectId, input);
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

	/**
	 * Makes the connection close-pending and revokes signing admissions, but
	 * retains their physical RO until the crypto owner joins and releases them.
	 * Ordinary admitted mutation promises remain caller-owned.
	 * @returns Joined original owner cleanup.
	 */
	close(): Promise<void> {
		this.#closed = true;
		// Close-pending rejects new original transactions synchronously while
		// already admitted IDB work retains its own native completion/cause.
		this.#database.close();
		return (this.#closing ??= (async (): Promise<void> => {
			const signing = await Promise.allSettled([...this.#signingHolds]);
			const outcomes = [...signing, ...(await Promise.allSettled([this.#reads.close(), ...this.#operations]))];
			const causes = outcomes.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
			if (causes.length === 1) throw causes[0];
			if (causes.length > 1) throw new AggregateError(causes, "signing owner close failed", { cause: causes[0] });
		})());
	}
}

/**
 * Slice 14a: the original signing retirement observation inside a room retirement
 * session. Capture, the original mechanical admissions and every transition body run
 * on the session's strict transaction, with the original incarnation, whole-image and
 * source checks; nothing is read back, because the session commits whole or not at
 * all. The session's writer excludes every other writer, so no held read view is taken.
 * A thrown refusal fails the session; a returned refusal has written nothing.
 * @param session - The open room retirement session.
 * @param input - Exact addressed object.
 * @param recovery - Received recovery may own a never-signing address.
 * @param expectedIncarnation - The signing owner's captured incarnation; when absent,
 * the incarnation row read in the session's own transaction is used.
 * @returns The original observation shape, its transitions bound to the session.
 */
export async function acquireBrowserRoomSigningRetirement(
	session: RoomRetirementSession,
	input: Readonly<{ objectId: string }>,
	recovery = false,
	expectedIncarnation?: string
): Promise<SigningRetirementObservation> {
	const copied = record(input, ["objectId"]);
	if (typeof copied.objectId !== "string" || copied.objectId.length === 0 || copied.objectId.includes("\0"))
		throw new TypeError("INVALID_SIGNING_ADDRESS");
	const objectId = copied.objectId;
	canonicalWidth(objectId, controlLimits);
	const { incarnation, captured } = await session.run(async (transaction) => {
		let incarnation = expectedIncarnation;
		if (incarnation === undefined) {
			assertCurrentBrowserSchema(transaction);
			const meta = record(await request(transaction.objectStore("storageMeta").get("incarnation")), ["key", "value"]);
			if (meta.key !== "incarnation" || typeof meta.value !== "string") throw new Error("STORAGE_LOSS");
			incarnation = meta.value;
		}
		return { incarnation, captured: await image(transaction, objectId, incarnation, recovery) };
	});
	let live = true,
		used = false;
	const release = (): Promise<void> => {
		live = false;
		releaseCapturedSigningRetirementDataImage(captured.data);
		return Promise.resolve();
	};
	const receiver = (self: unknown): void => {
		if (self !== observation) throw new TypeError("FOREIGN_SIGNING_OBSERVATION");
	};
	const transition = async (
		kind: "prepare" | "abort" | "commit",
		value?: SigningRetirementPreparation
	): Promise<SigningRetirementResult> => {
		if (!live || used) return { ok: false, reason: "READ_RELEASED" };
		const admission = signingTransitionAdmission(captured.control, objectId, kind, value);
		if (!admission.ok) return admission;
		used = true;
		await release();
		return session.run((transaction) =>
			signingTransitionBody(transaction, objectId, incarnation, recovery, captured.digest, kind, admission.proposed)
		);
	};
	const drainTransition = async (
		kind: "begin" | "batch",
		value?: SigningEvidenceRetirementPlan | SigningSummaryRetirementPlan
	): Promise<SigningRetirementResult> => {
		if (!live || used) return { ok: false, reason: "READ_RELEASED" };
		const admission = signingDrainAdmission(captured.control, objectId, incarnation, kind, value);
		if (!admission.ok) return admission;
		used = true;
		await release();
		return session.run((transaction) =>
			signingDrainBody(transaction, objectId, incarnation, captured.digest, kind, admission.plan)
		);
	};
	const observation: SigningRetirementObservation = Object.freeze({
		readRetirementDataImage: function () {
			receiver(this);
			if (!live || used) throw new Error("READ_RELEASED");
			return captured.data;
		},
		readExactCanonicalRows: function () {
			receiver(this);
			if (!live || used) throw new Error("READ_RELEASED");
			return captured.frames;
		},
		control: captured.control,
		imageDigest: captured.digest,
		logicalBytes: captured.logicalBytes,
		check: async function () {
			receiver(this);
			if (!live || used) throw new Error("READ_RELEASED");
			return Promise.resolve();
		},
		checkSigningScope: async function (
			this: SigningRetirementObservation,
			input: Readonly<{ epoch: number; round: number; signerId: string }>
		): Promise<Readonly<{ ok: true } | { ok: false; reason: string }>> {
			receiver(this);
			if (!live || used) return Object.freeze({ ok: false as const, reason: "READ_RELEASED" });
			const scope = record(input, ["epoch", "round", "signerId"]);
			if (
				!safe(scope.epoch) ||
				!safe(scope.round) ||
				typeof scope.signerId !== "string" ||
				!scope.signerId ||
				scope.signerId.includes("\0")
			)
				throw new TypeError("INVALID_SIGNING_SCOPE");
			canonicalWidth(scope, controlLimits);
			return Object.freeze(
				await session.run(async (transaction) => {
					const refusal = await signingMutationRefusal(transaction, objectId, scope.epoch as number, incarnation);
					if (refusal !== undefined) return { ok: false as const, reason: refusal };
					const floor = await readSigningFrontier(
						transaction,
						{ objectId, epoch: scope.epoch as number, signerId: scope.signerId as string },
						incarnation
					);
					return (scope.round as number) < floor
						? { ok: false as const, reason: "SIGNING_RETIRED" }
						: { ok: true as const };
				})
			);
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

type RoomSigningOwner = Readonly<{ databaseName: string; incarnation: string; isClosed(): boolean }>;
// Genuine room-mode signing facets (vote and evidence), keyed by the minted facet.
const roomSigningStores = new WeakMap<object, RoomSigningOwner>();

/**
 * Registers one genuine room-mode signing facet (slice 14a).
 * @param store - The minted facet.
 * @param owner - Its room database, captured incarnation and lifetime.
 */
export function registerBrowserRoomSigningStore(store: object, owner: RoomSigningOwner): void {
	roomSigningStores.set(store, owner);
}

/**
 * Resolves a genuine room-mode signing facet.
 * @param store - Candidate facet.
 * @returns Its room database, captured incarnation and lifetime, when genuine.
 */
export function browserRoomSigningStore(store: unknown): RoomSigningOwner | undefined {
	return typeof store === "object" && store !== null ? roomSigningStores.get(store) : undefined;
}

function signingRetentionCorrupt(detail: string): never {
	throw new RoomRetentionRefusal("RETENTION_CORRUPT", `signing:${detail}`);
}

function signingRetentionImageRefusal(cause: unknown): never {
	const message = cause instanceof Error ? cause.message : "";
	if (message === "STORAGE_LOSS") retentionStale("signing:incarnation");
	if (message === "SIGNING_IMAGE_FULL" || message === "SIGNING_IMAGE_COUNT_FULL")
		throw new RoomRetentionRefusal("RETENTION_CAPACITY", "signing:image");
	if (message.startsWith("INVALID_SIGNING") || message === "CONFLICTING_SIGNING_DATA_FRAME")
		return signingRetentionCorrupt("image");
	throw cause;
}

/**
 * Slices 14a/14b step B: the signing owner's retention section. Inside the acting room
 * transaction it captures the whole addressed signing image (the owner's existing bounded
 * census, charged at its exact canonical length) and names every retired row by the digest
 * of its exact frame. Evidence rows retire whole epochs only (every finalized evidence row
 * of the epoch, each exactly the verified frame); summaries only for epochs the current
 * control already retires and whose evidence is already gone, or whose whole evidence this
 * same section retires (evidence before summaries, kept by atomicity: one epoch's signing
 * work is one unit, 14b Track O amendment), again whole epochs. The target is the original
 * prepare and commit of the preparation the
 * per-owner install composes, refused before any write on the original dispatch-debt and
 * monotone laws.
 * @param databaseName - The session's room database.
 * @param store - A genuine room-mode signing facet of this database, whose captured
 * incarnation is then required; when absent, the session's own incarnation row is used.
 * @returns The section.
 */
export function browserRoomSigningRetentionSection(databaseName: string, store?: unknown): RoomRetentionSection {
	let expectedIncarnation: string | undefined;
	if (store !== undefined) {
		const owner = browserRoomSigningStore(store);
		if (owner === undefined || owner.databaseName !== databaseName) throw new TypeError("RETENTION_FOREIGN_OWNER");
		if (owner.isClosed()) throw new Error("STORE_CLOSED");
		expectedIncarnation = owner.incarnation;
	}
	return Object.freeze<RoomRetentionSection>({
		owner: "signing" as const,
		prepare: ({ session, selection, book }) =>
			session.run(async (transaction) => {
				const objectId = selection.objectId,
					through = selection.throughEpoch,
					chosen = selection.signing;
				let incarnation = expectedIncarnation;
				if (incarnation === undefined) {
					assertCurrentBrowserSchema(transaction);
					const meta: unknown = await request(transaction.objectStore("storageMeta").get("incarnation"));
					if (!plainRecord(meta) || meta.key !== "incarnation" || typeof meta.value !== "string")
						return signingRetentionCorrupt("incarnation");
					incarnation = meta.value;
				}
				const owned = incarnation;
				let actual: Image;
				try {
					actual = await image(transaction, objectId, owned, true);
				} catch (cause) {
					return signingRetentionImageRefusal(cause);
				}
				try {
					// The whole addressed image is what this section relies on: charge it exactly.
					book.charge("signing", actual.logicalBytes);
					const old = actual.control;
					if (old.active !== null) retentionStale("signing:active");
					if (summaryMaintenancePending(old)) retentionStale("signing:summary-debt");
					if (old.drain != null && old.drain.cursor < old.drain.plan.entries.length) retentionStale("signing:drain");
					const bytes = actual.data.readExactCanonicalRows();
					const selections = actual.data.frames;
					const controlKey = keyFor(objectId);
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
					const address = (store: string, key: readonly (string | number)[]): string =>
						Array.from(encodeCanonical([store, key], imageLimits)).join(",");
					const deletes: RoomRetentionDraftDelete[] = [];
					const named = new Set<string>();
					const removed = new Set<number>();
					const verify = (
						store: string,
						key: readonly (string | number)[],
						frameDigest: string
					): Readonly<Record<string, unknown>> => {
						const id = address(store, key);
						if (named.has(id)) retentionStale("signing:duplicate");
						named.add(id);
						const index = byAddress.get(id);
						if (index === undefined) return retentionStale("signing:row-missing");
						const frame = bytes[index];
						// The exact stored bytes must be the bytes whose eligibility was verified.
						if (signingRetirementFrameDigest(frame) !== frameDigest) retentionStale("signing:row-changed");
						const row = (decodeCanonical(frame, imageLimits) as unknown[])[2];
						if (!plainRecord(row) || row.objectId !== objectId || row.epoch !== key[1])
							return signingRetentionCorrupt("row");
						removed.add(index);
						deletes.push(Object.freeze({ store, key: Object.freeze([...key]), digest: roomRetentionRowDigest(frame) }));
						return row;
					};
					const evidenceEpochs = new Set<number>();
					for (const entry of chosen.evidence) {
						const key = entry.key;
						if (!Array.isArray(key) || key.length !== 3 || key[0] !== objectId || !safe(key[1]) || key[1] > through)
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
							!safe(key[1]) ||
							key[1] > through ||
							// Evidence before summaries: the current control already retires the epoch, or
							// this same section retires the epoch's whole evidence (one epoch's signing work
							// is one unit, 14b Track O amendment; the census check below then requires every
							// row of the epoch, its evidence included, to retire here).
							!(evidenceEpochs.has(key[1]) || retired(old.completed, key[1]))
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
					// Whole epochs only: an unnamed evidence row of a retired evidence epoch, any
					// evidence row of a summary epoch, or an unnamed summary row refuses.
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
					const imageDigest = actual.digest,
						logicalBytes = actual.logicalBytes,
						controlBytes = actual.controlBytes;
					const section: RoomRetentionSectionDraft = Object.freeze({
						owner: "signing" as const,
						base,
						control: roomRetentionControlDigest(controlFrame),
						through,
						deletes: Object.freeze(deletes),
						rewrites: Object.freeze([]),
						compose: async (labels: RoomRetentionLabels) => {
							let row: Readonly<{ key: string; value: SigningRetirementControl }>;
							try {
								const proposed = preparation(
									{
										throughEpoch: through,
										protectedEpochs,
										decisionDigest: labels.decisionDigest,
										sourceProofDigest: labels.sourceProofDigest,
									},
									objectId
								);
								if (!monotone(old.completed, proposed)) return retentionStale("signing:monotone");
								if (old.revision >= Number.MAX_SAFE_INTEGER - 1 || old.sequence === Number.MAX_SAFE_INTEGER)
									return retentionStale("signing:revision");
								const prepared = control(
									signingRetirementMetadataFields(old, "prepare", proposed, imageDigest),
									objectId,
									owned
								);
								const committed = control(
									signingRetirementMetadataFields(prepared, "commit", undefined, imageDigest),
									objectId,
									owned
								);
								row = signingRetirementStorageMetaRow(objectId, committed);
							} catch (cause) {
								if (cause instanceof RoomRetentionRefusal) throw cause;
								return retentionStale("signing:transition");
							}
							const width = canonicalWidth(["storageMeta", row.key, row], controlLimits);
							if (logicalBytes - controlBytes - removedBytes + width > LIMITS.maxUnionBytes)
								throw new RoomRetentionRefusal("RETENTION_CAPACITY", "signing:union");
							return Promise.resolve(
								Object.freeze({
									value: row,
									digest: retentionValueDigest("storageMeta", row.key, row),
									// The control frame exactly as the next read's image carries it.
									control: roomRetentionControlDigest(encodeCanonical(["storageMeta", row.key, row], controlLimits)),
								})
							);
						},
						write: (target: RoomRetentionTarget, writeBook: RoomRetentionProofBook) =>
							session.run(async (writer) => {
								for (const row of deletes) {
									writeBook.write({ kind: "delete", owner: "signing", store: row.store });
									await request(writer.objectStore(row.store).delete([...(row.key as readonly (string | number)[])]));
								}
								writeBook.write({ kind: "control", owner: "signing" });
								await request(writer.objectStore("storageMeta").put(target.value));
							}),
					});
					return section;
				} finally {
					releaseCapturedSigningRetirementDataImage(actual.data);
				}
			}),
	});
}
