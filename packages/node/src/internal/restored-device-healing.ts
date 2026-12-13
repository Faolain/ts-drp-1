import type { SignRegisteredVertexDigest } from "@ts-drp/protocol-v3";

import type { CreatorSuccessorOffer } from "../creator-adoption.js";
import type { V3LocalIssueResult, V3PlaneHandle } from "../v3-live.js";

/**
 * Snapshot of active-plane healing state owned by `v3-live.ts`.
 */
export interface V3PlaneHealingState {
	readonly admittedFrontier: number | null;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly settlementProfile: "v1" | null;
}

/**
 * Input for issuing a restored-device author fence (`$drp.author-fence.v1`) on the active plane.
 */
export interface V3RestoredDeviceAuthorFenceInput {
	readonly fenceSequence: number;
	readonly logicalTime: number;
	readonly signRegisteredVertexDigest: SignRegisteredVertexDigest;
}

interface V3PlaneHealingBridge {
	inspectPlaneHealingState(plane: V3PlaneHandle): V3PlaneHealingState | undefined;
	issueRestoredDeviceAuthorFence(
		plane: V3PlaneHandle,
		input: V3RestoredDeviceAuthorFenceInput
	): Promise<V3LocalIssueResult>;
}

let planeHealingBridge: V3PlaneHealingBridge | undefined;

/**
 * Registers the `v3-live.ts` owner bridge once at module load without expanding `v3-live.ts`'s
 * frozen public export list.
 * @param bridge - Owner callbacks for inspecting plane frontier and issuing a healing fence.
 */
export function registerV3PlaneHealingBridge(bridge: V3PlaneHealingBridge): void {
	if (planeHealingBridge !== undefined) return;
	planeHealingBridge = Object.freeze({ ...bridge });
}

/**
 * Reads the active plane's authenticated frontier (closed snapshot frontier and/or Ed25519-verified
 * active-epoch own-author peer vertices) plus settlement profile metadata.
 * @param plane - Active V3PlaneHandle.
 * @returns Active plane healing state, or undefined if the handle is inactive.
 */
export function inspectV3PlaneHealingState(plane: V3PlaneHandle): V3PlaneHealingState | undefined {
	return planeHealingBridge?.inspectPlaneHealingState(plane);
}

/**
 * Issues a `$drp.author-fence.v1` vertex at `fenceSequence` on the active plane without requiring
 * a pre-existing settlement plan.
 * @param plane - Active V3PlaneHandle.
 * @param input - Fence sequence, logical time, and vertex signer.
 * @returns Local issue result.
 */
export function issueV3RestoredDeviceAuthorFence(
	plane: V3PlaneHandle,
	input: V3RestoredDeviceAuthorFenceInput
): Promise<V3LocalIssueResult> {
	if (planeHealingBridge === undefined) {
		return Promise.reject(
			new V3RoomRestoredDeviceHealingError("fence-failed", "v3 live plane healing bridge is unavailable")
		);
	}
	return planeHealingBridge.issueRestoredDeviceAuthorFence(plane, input);
}

/**
 * Reason why explicit restored-device writer healing refused to run.
 */
export type V3RoomRestoredDeviceHealingRefusalReason =
	| "creator-unsupported"
	| "receive-only"
	| "superseded-epoch"
	| "unauthenticated-frontier"
	| "inconsistent-frontier"
	| "store-unsupported"
	| "fence-failed";

/**
 * Typed fail-closed refusal when explicit restored-device healing cannot proceed safely.
 */
export class V3RoomRestoredDeviceHealingError extends TypeError {
	readonly code = "V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED" as const;

	/**
	 * @param reason - Machine-readable refusal reason.
	 * @param detail - Human-readable diagnostic detail.
	 */
	constructor(
		readonly reason: V3RoomRestoredDeviceHealingRefusalReason,
		detail: string
	) {
		super(`V3_ROOM_RESTORED_DEVICE_HEALING_REFUSED: ${reason}: ${detail}`);
		this.name = "V3RoomRestoredDeviceHealingError";
	}
}

/**
 * Typed fail-closed refusal when a second browser tab/session attempts to open the same
 * `(objectId, author)` writer or creator simultaneously under Web Locks (`navigator.locks`).
 */
export class V3RoomWriterLockHeldError extends Error {
	readonly code = "V3_ROOM_WRITER_LOCK_HELD" as const;

	/**
	 * @param objectId - Room identifier.
	 * @param author - Author identifier whose writer lock is already held.
	 */
	constructor(
		readonly objectId: string,
		readonly author: string
	) {
		super(
			`V3_ROOM_WRITER_LOCK_HELD: another active browser tab or session already holds the exclusive writer lock for room ${objectId} and author ${author}`
		);
		this.name = "V3RoomWriterLockHeldError";
	}
}

/** Currency statement shape accepted by restored-device healing (matches V3RoomCurrencyStatement). */
export type RestoredDeviceCurrencyStatement = Readonly<{
	readonly objectId: string;
	readonly epoch: number;
	readonly anchorDigest: string;
	readonly frontiers: readonly (readonly [string, number])[];
}>;

/**
 * Explicit opt-in options for `V3RoomSession.healRestoredDevice()`.
 * Calling this method declares operator/user intent that this restored device replaces the
 * previous device holding the same key (the previous device MUST already be retired/offline).
 */
export interface V3RoomRestoredDeviceHealingOptions {
	/**
	 * Creator currency statement for the active epoch (used for same-epoch / epoch-0 healing
	 * when no successor snapshot exists yet). Must match the active epoch and anchor digest.
	 */
	readonly currencyStatement?: RestoredDeviceCurrencyStatement;
	/**
	 * Authenticated creator successor offer for catching up from a superseded epoch before
	 * persisting the healing author fence on the active epoch plane.
	 */
	readonly successor?: Readonly<{
		readonly offer: CreatorSuccessorOffer;
		readonly peers: readonly string[];
		readonly currency?: RestoredDeviceCurrencyStatement;
	}>;
}

/**
 * Result of `V3RoomSession.healRestoredDevice()`.
 */
export type V3RoomRestoredDeviceHealingResult =
	| Readonly<{
			readonly status: "already-current";
			readonly epoch: number;
			readonly localNext: number;
			readonly observedAdmitted: number | null;
	  }>
	| Readonly<{
			readonly status: "healed";
			readonly epoch: number;
			readonly previousNext: number;
			readonly admittedAuthorSequence: number;
			readonly nextAuthorSequence: number;
			readonly fenceAuthorSequence: number | null;
			readonly fenceDigest: string | null;
	  }>;

/**
 * Authenticated behind-frontier observation captured on fail-closed refusal or peer vertex ingress.
 */
export interface ObservedBehindFrontierRecord {
	readonly admittedAuthorSequence: number;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly source: "successor-frontier" | "currency-statement" | "peer-vertex";
}

export interface BrowserRoomWriterLockHandle {
	release(): Promise<void>;
}

type WebLockManagerLike = Readonly<{
	request(
		name: string,
		options: Readonly<{ readonly ifAvailable: true; readonly mode: "exclusive" }>,
		callback: (lock: object | null) => Promise<void>
	): Promise<void>;
}>;

function resolveWebLockManager(): WebLockManagerLike | undefined {
	if (typeof navigator === "undefined") return undefined;
	const locks = Reflect.get(navigator, "locks");
	return locks !== null && typeof locks === "object" && typeof Reflect.get(locks, "request") === "function"
		? (locks as WebLockManagerLike)
		: undefined;
}

/**
 * Acquires an exclusive per-`(objectId, author)` browser Web Lock held for the full lifetime of a
 * non-receive-only `V3RoomSession` (covering epoch 0 as well as all later epochs).
 * Returns `undefined` outside environments with `navigator.locks` or for receive-only sessions.
 * Fails closed with `V3RoomWriterLockHeldError` when another live tab/session holds the same key.
 * @param input - Room and author identity plus receiveOnly flag.
 * @returns A lock release handle, or undefined when not applicable.
 */
export async function acquireBrowserRoomWriterLock(
	input: Readonly<{ readonly objectId: string; readonly author: string; readonly receiveOnly: boolean }>
): Promise<BrowserRoomWriterLockHandle | undefined> {
	if (input.receiveOnly) return undefined;
	const locks = resolveWebLockManager();
	if (locks === undefined) return undefined;
	const lockName = `ts-drp-v3-room-writer:${input.objectId}:${input.author}`;
	let settleAcquired: ((acquired: boolean) => void) | undefined;
	let releaseHold: (() => void) | undefined;
	const acquired = new Promise<boolean>((resolve) => {
		settleAcquired = resolve;
	});
	const hold = new Promise<void>((resolve) => {
		releaseHold = resolve;
	});
	let requestPromise: Promise<void>;
	try {
		requestPromise = Promise.resolve(
			locks.request(lockName, { ifAvailable: true, mode: "exclusive" }, async (lock) => {
				settleAcquired?.(lock !== null);
				if (lock !== null) await hold;
			})
		);
	} catch {
		throw new V3RoomWriterLockHeldError(input.objectId, input.author);
	}
	const owned = await Promise.race([
		acquired,
		requestPromise.then(
			() => false,
			() => false
		),
	]);
	if (!owned) {
		releaseHold?.();
		await requestPromise.catch(() => undefined);
		throw new V3RoomWriterLockHeldError(input.objectId, input.author);
	}
	let released = false;
	return Object.freeze({
		release: async (): Promise<void> => {
			if (released) return;
			released = true;
			releaseHold?.();
			await requestPromise.catch(() => undefined);
		},
	});
}

export type RestoredDeviceHealingDecision =
	| Readonly<{
			readonly kind: "already-current";
			readonly epoch: number;
			readonly localNext: number;
			readonly observedAdmitted: number;
	  }>
	| Readonly<{
			readonly kind: "heal";
			readonly epoch: number;
			readonly localNext: number;
			readonly admittedAuthorSequence: number;
	  }>;

/**
 * Pure, fail-closed decision for active-epoch restored-device healing.
 * Validates role, currency statement consistency, epoch currency, and authenticated frontier
 * monotonicity before any storage mutation or author fence signature is permitted.
 * @param input - Current session state and authenticated frontier observations.
 * @returns Either a safe no-op (`already-current`) or the validated target `admittedAuthorSequence`.
 */
export function resolveRestoredDeviceHealingDecision(
	input: Readonly<{
		readonly isCreator: boolean;
		readonly receiveOnly: boolean;
		readonly objectId: string;
		readonly author: string;
		readonly currentEpoch: number;
		readonly currentAnchorDigest: string;
		readonly localNext: number;
		readonly localExhausted: boolean;
		readonly planeAdmittedFrontier: number | null;
		readonly observedBehindFrontier: ObservedBehindFrontierRecord | undefined;
		readonly currencyStatement: RestoredDeviceCurrencyStatement | undefined;
	}>
): RestoredDeviceHealingDecision {
	if (input.receiveOnly) {
		throw new V3RoomRestoredDeviceHealingError(
			"receive-only",
			"receive-only sessions do not hold a local writer lineage to heal"
		);
	}
	if (input.isCreator) {
		throw new V3RoomRestoredDeviceHealingError(
			"creator-unsupported",
			"creator sessions use resumeAfterSupersession() for same-epoch recovery or storage retirement for epoch supersession"
		);
	}
	if (input.localExhausted || !Number.isSafeInteger(input.localNext) || input.localNext < 0) {
		throw new V3RoomRestoredDeviceHealingError("inconsistent-frontier", "local author lineage is exhausted or invalid");
	}

	let statementAdmitted: number | null = null;
	const statement = input.currencyStatement;
	if (statement !== undefined) {
		if (statement.objectId !== input.objectId) {
			throw new V3RoomRestoredDeviceHealingError(
				"inconsistent-frontier",
				`currency statement objectId ${statement.objectId} does not match room ${input.objectId}`
			);
		}
		if (!Number.isSafeInteger(statement.epoch) || statement.epoch < 0) {
			throw new V3RoomRestoredDeviceHealingError("inconsistent-frontier", "currency statement epoch is invalid");
		}
		if (statement.epoch > input.currentEpoch) {
			throw new V3RoomRestoredDeviceHealingError(
				"superseded-epoch",
				`cannot heal on superseded epoch ${input.currentEpoch}; catch up to epoch ${statement.epoch} with an authenticated successor first`
			);
		}
		if (statement.epoch < input.currentEpoch || statement.anchorDigest !== input.currentAnchorDigest) {
			throw new V3RoomRestoredDeviceHealingError(
				"inconsistent-frontier",
				`currency statement (${statement.epoch}:${statement.anchorDigest}) does not match active epoch ${input.currentEpoch} (${input.currentAnchorDigest})`
			);
		}
		const entry = statement.frontiers.find(([candidateAuthor]) => candidateAuthor === input.author);
		if (entry !== undefined) {
			const candidate = entry[1];
			if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate >= Number.MAX_SAFE_INTEGER) {
				throw new V3RoomRestoredDeviceHealingError(
					"inconsistent-frontier",
					`currency statement frontier ${String(candidate)} for author ${input.author} is invalid`
				);
			}
			statementAdmitted = candidate;
		}
	}

	const behind = input.observedBehindFrontier;
	if (behind !== undefined && behind.epoch > input.currentEpoch) {
		throw new V3RoomRestoredDeviceHealingError(
			"superseded-epoch",
			`cannot heal on superseded epoch ${input.currentEpoch}; pass the authenticated successor for epoch ${behind.epoch} to catch up first`
		);
	}

	let admitted: number | null = null;
	const consider = (candidate: number | null | undefined): void => {
		if (candidate === null || candidate === undefined) return;
		if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate >= Number.MAX_SAFE_INTEGER) {
			throw new V3RoomRestoredDeviceHealingError(
				"inconsistent-frontier",
				`observed admitted frontier ${String(candidate)} is invalid`
			);
		}
		admitted = admitted === null ? candidate : Math.max(admitted, candidate);
	};

	consider(input.planeAdmittedFrontier);
	if (
		behind !== undefined &&
		behind.epoch === input.currentEpoch &&
		behind.anchorDigest === input.currentAnchorDigest
	) {
		consider(behind.admittedAuthorSequence);
	}
	consider(statementAdmitted);

	if (admitted === null) {
		throw new V3RoomRestoredDeviceHealingError(
			"unauthenticated-frontier",
			`no authenticated peer frontier has been observed for author ${input.author} in epoch ${input.currentEpoch}`
		);
	}

	if (input.localNext > admitted) {
		return Object.freeze({
			kind: "already-current" as const,
			epoch: input.currentEpoch,
			localNext: input.localNext,
			observedAdmitted: admitted,
		});
	}

	return Object.freeze({
		kind: "heal" as const,
		epoch: input.currentEpoch,
		localNext: input.localNext,
		admittedAuthorSequence: admitted,
	});
}
