/**
 * Ephemeral frame boundary types and payload helpers for @ts-drp/room-worker.
 * Kept dependency-free so @ts-drp/room-worker stays light on both page and worker sides.
 */

export type RoomWorkerEphemeralDeliveryClass = "reliable-unordered" | "unreliable-sequenced" | "unreliable-unordered";

export interface RoomWorkerEphemeralPublishInput {
	readonly class: RoomWorkerEphemeralDeliveryClass;
	readonly key: string | null;
	readonly payload: Uint8Array;
	readonly recipients?: readonly string[];
	/**
	 * When true and `payload` exclusively owns its entire `ArrayBuffer`, transfer it zero-copy
	 * across `postMessage` (detaching the caller's view). Defaults to false (copy-safe: the
	 * caller's `Uint8Array` remains intact while a detached copy is transferred).
	 */
	readonly transfer?: boolean;
}

export interface RoomWorkerEphemeralFrame {
	readonly class: RoomWorkerEphemeralDeliveryClass;
	readonly key: string | null;
	readonly payload: Uint8Array;
	readonly sequence: number;
	readonly sender: string;
}

/** Maximum payload bytes allowed across the worker ephemeral boundary (matches @ts-drp/ephemeral). */
export const ROOM_WORKER_EPHEMERAL_MAX_BYTES = 65_536;
/** Maximum UTF-8 key bytes allowed for sequenced ephemeral frames (matches @ts-drp/ephemeral). */
export const ROOM_WORKER_EPHEMERAL_MAX_KEY_BYTES = 128;
/** Maximum explicit target recipients per publish (matches EPHEMERAL_TARGET_RECIPIENTS_MAX). */
export const ROOM_WORKER_EPHEMERAL_MAX_RECIPIENTS = 8;
const MAX_PEER_ID_LENGTH = 256;
const textEncoder = new TextEncoder();

export function isEphemeralDeliveryClass(value: unknown): value is RoomWorkerEphemeralDeliveryClass {
	return value === "reliable-unordered" || value === "unreliable-sequenced" || value === "unreliable-unordered";
}

export function isValidEphemeralKey(
	deliveryClass: RoomWorkerEphemeralDeliveryClass,
	key: unknown
): key is string | null {
	if (deliveryClass === "unreliable-sequenced") {
		if (typeof key !== "string" || key.length === 0) return false;
		return textEncoder.encode(key).byteLength <= ROOM_WORKER_EPHEMERAL_MAX_KEY_BYTES;
	}
	return key === null;
}

export function isValidEphemeralPayload(payload: unknown): payload is Uint8Array {
	return payload instanceof Uint8Array && payload.byteLength <= ROOM_WORKER_EPHEMERAL_MAX_BYTES;
}

export function isValidEphemeralRecipients(recipients: unknown): recipients is readonly string[] | null {
	if (recipients === null) return true;
	if (
		!Array.isArray(recipients) ||
		recipients.length === 0 ||
		recipients.length > ROOM_WORKER_EPHEMERAL_MAX_RECIPIENTS
	) {
		return false;
	}
	return recipients.every((peer) => typeof peer === "string" && peer.length > 0 && peer.length <= MAX_PEER_ID_LENGTH);
}

export function isValidEphemeralPublishInput(input: unknown): input is RoomWorkerEphemeralPublishInput {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
	const candidate = input as Partial<RoomWorkerEphemeralPublishInput>;
	if (!isEphemeralDeliveryClass(candidate.class)) return false;
	if (!isValidEphemeralKey(candidate.class, candidate.key)) return false;
	if (!isValidEphemeralPayload(candidate.payload)) return false;
	if (candidate.recipients !== undefined && !isValidEphemeralRecipients(candidate.recipients)) return false;
	if (candidate.transfer !== undefined && typeof candidate.transfer !== "boolean") return false;
	return true;
}

export function isValidEphemeralFrame(frame: unknown): frame is RoomWorkerEphemeralFrame {
	if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return false;
	const candidate = frame as Partial<RoomWorkerEphemeralFrame>;
	if (!isEphemeralDeliveryClass(candidate.class)) return false;
	if (!isValidEphemeralKey(candidate.class, candidate.key)) return false;
	if (!isValidEphemeralPayload(candidate.payload)) return false;
	if (typeof candidate.sequence !== "number" || !Number.isSafeInteger(candidate.sequence)) return false;
	if (candidate.class === "unreliable-sequenced" ? candidate.sequence < 1 : candidate.sequence !== 0) return false;
	if (
		typeof candidate.sender !== "string" ||
		candidate.sender.length === 0 ||
		candidate.sender.length > MAX_PEER_ID_LENGTH
	) {
		return false;
	}
	return true;
}

/**
 * Prepares a `Uint8Array` for `postMessage` transfer.
 * - Default (`transfer !== true`): copies into an exact-sized detached `Uint8Array` and transfers
 *   its backing `ArrayBuffer`, leaving the caller's view untouched (copy-safe).
 * - `transfer === true`: transfers the caller's `ArrayBuffer` zero-copy ONLY when `payload` spans
 *   the entire `ArrayBuffer` (never detaching sibling bytes of a larger backing buffer or a
 *   `SharedArrayBuffer`); otherwise falls back to a detached copy + transfer.
 */
export function prepareEphemeralPayload(
	payload: Uint8Array,
	transfer = false
): Readonly<{ payload: Uint8Array; transfer: Transferable[] }> {
	if (
		transfer &&
		payload.buffer instanceof ArrayBuffer &&
		payload.byteOffset === 0 &&
		payload.byteLength === payload.buffer.byteLength
	) {
		return { payload, transfer: [payload.buffer] };
	}
	const detached = payload.slice();
	return { payload: detached, transfer: [detached.buffer] };
}
