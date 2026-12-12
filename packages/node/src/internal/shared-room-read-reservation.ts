import type { NativeReadReservation } from "@ts-drp/storage";

const SHARED_ROOM_READ_RESERVATION_SYMBOL = Symbol.for("ts-drp.storage-browser.sharedRoomReadReservation");
export const ISSUANCE_SHARED_ROOM_HOOK_SYMBOL = Symbol.for("ts-drp.node.issuanceSharedRoomHook");

interface SharedRoomReadReservationHandle extends NativeReadReservation {
	readonly namespaces: readonly string[];
	handle(namespace: string): NativeReadReservation;
}

type AcquireSharedRoomRead = (
	input: Readonly<{
		databaseName: string;
		objectId: string;
		namespaces: readonly string[];
		ownerTokens?: ReadonlyMap<string, object>;
	}>
) => Promise<SharedRoomReadReservationHandle>;

export interface SharedRoomReadParticipant {
	readonly databaseName: string;
	readonly namespace: string;
	readonly originalAcquire: unknown;
	readonly ownerToken?: object;
	readonly acquireShared: AcquireSharedRoomRead;
	validateAndPrepare(objectId: string): void;
	wrapHandle(handle: NativeReadReservation): NativeReadReservation;
}

export interface IssuanceSharedRoomHook {
	readonly issuanceStore: object;
	readonly objectId: string;
	canEnroll(): boolean;
	enroll(reservation: NativeReadReservation): Promise<NativeReadReservation>;
}

/**
 * Reads genuine browser room-DB shared-read metadata when `owner` is an unmodified
 * room-mode browser store facade. Any non-browser, 6-DB, or wrapped/spied owner
 * returns `undefined` so callers stay on the exact per-owner path.
 * @param owner - Candidate native read reservation owner.
 * @returns Room participant metadata, or undefined.
 */
export function readSharedRoomReadParticipant(owner: unknown): SharedRoomReadParticipant | undefined {
	if (owner === null || typeof owner !== "object") return undefined;
	const candidate: unknown = Reflect.get(owner, SHARED_ROOM_READ_RESERVATION_SYMBOL);
	if (candidate === null || typeof candidate !== "object") return undefined;
	const participant = candidate as Partial<SharedRoomReadParticipant>;
	if (
		typeof participant.databaseName !== "string" ||
		participant.databaseName.length === 0 ||
		typeof participant.namespace !== "string" ||
		participant.namespace.length === 0 ||
		typeof participant.acquireShared !== "function" ||
		typeof participant.validateAndPrepare !== "function" ||
		typeof participant.wrapHandle !== "function"
	) {
		return undefined;
	}
	if (Reflect.get(owner, "acquireNativeReadReservation") !== participant.originalAcquire) return undefined;
	return participant as SharedRoomReadParticipant;
}

/**
 * Reads the internal issuance shared-room enrollment hook attached to a genuine live
 * runtime/close lifetime, if present.
 * @param lifetime - Runtime or close lifetime object.
 * @returns Issuance enrollment hook, or undefined.
 */
export function readIssuanceSharedRoomHook(lifetime: unknown): IssuanceSharedRoomHook | undefined {
	if (lifetime === null || typeof lifetime !== "object") return undefined;
	const hook: unknown = Reflect.get(lifetime, ISSUANCE_SHARED_ROOM_HOOK_SYMBOL);
	if (hook === null || typeof hook !== "object") return undefined;
	const typed = hook as Partial<IssuanceSharedRoomHook>;
	if (
		typed.issuanceStore === null ||
		typeof typed.issuanceStore !== "object" ||
		typeof typed.objectId !== "string" ||
		typeof typed.canEnroll !== "function" ||
		typeof typed.enroll !== "function"
	) {
		return undefined;
	}
	return typed as IssuanceSharedRoomHook;
}

/**
 * Attaches the non-enumerable internal issuance shared-room enrollment hook to a
 * live runtime/close lifetime object before freezing.
 * @param target - Lifetime object.
 * @param hook - Issuance enrollment hook.
 */
export function attachIssuanceSharedRoomHook(target: object, hook: IssuanceSharedRoomHook): void {
	Object.defineProperty(target, ISSUANCE_SHARED_ROOM_HOOK_SYMBOL, {
		configurable: false,
		enumerable: false,
		value: Object.freeze(hook),
		writable: false,
	});
}

/**
 * Coalesces 2+ room-mode browser owners sharing one IndexedDB room database into a
 * single shared `HeldReadView` transaction spanning only their exact namespaces.
 * Only call for owners that are held and released together (never when one namespace
 * is released early to write while another stays held).
 * @param entries - Distinct-namespace owners to acquire together.
 * @param objectId - Exact storage objectId.
 * @returns Map from entry key to wrapped per-namespace reservation, or undefined when
 * coalescing does not apply.
 */
export async function acquireCoalescedNativeReadReservations<K extends string>(
	entries: readonly Readonly<{ key: K; owner: object }>[],
	objectId: string
): Promise<ReadonlyMap<K, NativeReadReservation> | undefined> {
	if (entries.length < 2) return undefined;
	const resolved: Array<Readonly<{ key: K; participant: SharedRoomReadParticipant }>> = [];
	let databaseName: string | undefined;
	let acquireShared: SharedRoomReadParticipant["acquireShared"] | undefined;
	const seenNamespaces = new Set<string>();
	for (const entry of entries) {
		const participant = readSharedRoomReadParticipant(entry.owner);
		if (participant === undefined) return undefined;
		if (databaseName === undefined) {
			databaseName = participant.databaseName;
			acquireShared = participant.acquireShared;
		} else if (participant.databaseName !== databaseName || participant.acquireShared !== acquireShared) {
			return undefined;
		}
		if (seenNamespaces.has(participant.namespace)) return undefined;
		seenNamespaces.add(participant.namespace);
		resolved.push({ key: entry.key, participant });
	}
	if (databaseName === undefined || acquireShared === undefined) return undefined;
	for (const { participant } of resolved) participant.validateAndPrepare(objectId);
	const ownerTokens = new Map<string, object>();
	for (const { participant } of resolved) {
		if (participant.ownerToken !== undefined) ownerTokens.set(participant.namespace, participant.ownerToken);
	}
	const shared = await acquireShared({
		databaseName,
		objectId,
		namespaces: resolved.map(({ participant }) => participant.namespace),
		...(ownerTokens.size === resolved.length ? { ownerTokens } : {}),
	});
	const result = new Map<K, NativeReadReservation>();
	try {
		for (const { key, participant } of resolved) {
			result.set(key, participant.wrapHandle(shared.handle(participant.namespace)));
		}
	} catch (primary) {
		try {
			await shared.release();
		} catch (cleanup) {
			throw new AggregateError([primary, cleanup], "shared room read reservation wrap failed", { cause: primary });
		}
		throw primary;
	}
	return result;
}
