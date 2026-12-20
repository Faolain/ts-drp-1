import { DIRECT_SESSION_LIMITS } from "./direct-message.js";
import { SYNC_RESPONSE_BYTE_CAP, SYNC_RESPONSE_CHUNK_CAP, SYNC_RESPONSE_VERTEX_CAP } from "./sync.js";

export interface SyncFrame {
	readonly bytes: Uint8Array;
	readonly vertices: number;
}

export function receiptLimit(value = SYNC_RESPONSE_CHUNK_CAP): number {
	if (!Number.isInteger(value) || value < 1 || value > SYNC_RESPONSE_CHUNK_CAP)
		throw new RangeError("maxInFlight must be 1..4");
	return value;
}

/** Reserve a whole response window before dispatch. Only a fully joined window returns its budget. */
export function* receiptWindows(frames: Iterable<SyncFrame>, maxInFlight: number): Generator<Uint8Array[]> {
	const limit = receiptLimit(maxInFlight);
	let window: Uint8Array[] = [];
	let bytes = 0;
	let vertices = 0;
	for (const frame of frames) {
		const size = frame.bytes.byteLength;
		if (
			!Number.isSafeInteger(frame.vertices) ||
			frame.vertices < 1 ||
			frame.vertices > SYNC_RESPONSE_VERTEX_CAP ||
			size > SYNC_RESPONSE_BYTE_CAP
		)
			throw new RangeError("Sync frame exceeds response budget");
		const bulk = size > DIRECT_SESSION_LIMITS.rt.maxFrameBytes;
		if (
			window.length &&
			(bulk || bytes + size > SYNC_RESPONSE_BYTE_CAP || vertices + frame.vertices > SYNC_RESPONSE_VERTEX_CAP)
		) {
			yield window;
			window = [];
			bytes = vertices = 0;
		}
		window.push(frame.bytes);
		bytes += size;
		vertices += frame.vertices;
		if (bulk || window.length === limit) {
			yield window;
			window = [];
			bytes = vertices = 0;
		}
	}
	if (window.length) yield window;
}
