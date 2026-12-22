/**
 * Compact binary codecs and strict validators for 60-128 Hz `@ts-drp/ephemeral` 3D arena frames.
 *
 * - Pose frames (`ARENA_FRAME_POSE`, 42 bytes) flow over `unreliable-sequenced` (key `"pose"`),
 *   enabling automatic coalescing and stale-frame rejection at 60-128 Hz.
 * - Pulse tracer frames (`ARENA_FRAME_PULSE`, 46 bytes) flow over `unreliable-unordered` (key `null`),
 *   delivering instant 3D laser beams and impact bursts without touching durable state.
 */

const ARENA_MAGIC = 0x3d;
const ARENA_PROTOCOL_VERSION = 1;
const FRAME_KIND_POSE = 1;
const FRAME_KIND_PULSE = 2;

export const ARENA_POSE_FRAME_BYTES = 42;
export const ARENA_PULSE_FRAME_BYTES = 46;

export const ARENA_POS_BOUND = 13.0;
export const ARENA_HEIGHT_MIN = -1.0;
export const ARENA_HEIGHT_MAX = 18.0;
export const ARENA_PITCH_BOUND = 1.45;
export const ARENA_VEL_BOUND = 40.0;
export const ARENA_COLOR_COUNT = 8;

export interface ArenaPosePayload {
	readonly kind: "pose";
	readonly seq: number;
	readonly sentAtMs: number;
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly yaw: number;
	readonly pitch: number;
	readonly vx: number;
	readonly vy: number;
	readonly vz: number;
	readonly grounded: boolean;
	readonly sprinting: boolean;
	readonly colorIndex: number;
}

export interface ArenaPulsePayload {
	readonly kind: "pulse";
	readonly seq: number;
	readonly sentAtMs: number;
	readonly originX: number;
	readonly originY: number;
	readonly originZ: number;
	readonly hitX: number;
	readonly hitY: number;
	readonly hitZ: number;
	readonly colorIndex: number;
	readonly power: number;
	readonly durationMs: number;
}

export type ArenaEphemeralPayload = ArenaPosePayload | ArenaPulsePayload | ArenaAoiSubscription;

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function isFiniteInRange(value: number, min: number, max: number): boolean {
	return Number.isFinite(value) && value >= min && value <= max;
}

function encodeVelComponent(v: number): number {
	return Math.round(clamp(v, -ARENA_VEL_BOUND, ARENA_VEL_BOUND) * 100);
}

/**
 * Encodes a 3D player pose into an exact 42-byte little-endian binary payload.
 * Returns a fresh exact-sized `Uint8Array` suitable for zero-copy worker `transfer: true`.
 * @param input - Local player pose fields.
 * @returns 42-byte binary frame.
 */
export function encodeArenaPose(input: Omit<ArenaPosePayload, "kind">): Uint8Array {
	if (
		!Number.isSafeInteger(input.seq) ||
		input.seq < 0 ||
		input.seq > 0xffff_ffff ||
		!Number.isFinite(input.sentAtMs) ||
		input.sentAtMs < 0 ||
		!Number.isFinite(input.x) ||
		!Number.isFinite(input.y) ||
		!Number.isFinite(input.z) ||
		!Number.isFinite(input.yaw) ||
		!Number.isFinite(input.pitch) ||
		!Number.isFinite(input.vx) ||
		!Number.isFinite(input.vy) ||
		!Number.isFinite(input.vz)
	) {
		throw new TypeError("arena pose payload contains invalid numeric fields");
	}
	const colorIndex = ((Math.trunc(input.colorIndex) % ARENA_COLOR_COUNT) + ARENA_COLOR_COUNT) % ARENA_COLOR_COUNT;
	const flags = (input.grounded ? 1 : 0) | (input.sprinting ? 2 : 0) | ((colorIndex & 0x07) << 2);
	const bytes = new Uint8Array(ARENA_POSE_FRAME_BYTES);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	view.setUint8(0, ARENA_MAGIC);
	view.setUint8(1, ARENA_PROTOCOL_VERSION);
	view.setUint8(2, FRAME_KIND_POSE);
	view.setUint8(3, flags);
	view.setUint32(4, input.seq >>> 0, true);
	view.setFloat64(8, input.sentAtMs, true);
	view.setFloat32(16, clamp(input.x, -ARENA_POS_BOUND, ARENA_POS_BOUND), true);
	view.setFloat32(20, clamp(input.y, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX), true);
	view.setFloat32(24, clamp(input.z, -ARENA_POS_BOUND, ARENA_POS_BOUND), true);
	view.setFloat32(28, input.yaw, true);
	view.setFloat32(32, clamp(input.pitch, -ARENA_PITCH_BOUND, ARENA_PITCH_BOUND), true);
	view.setInt16(36, encodeVelComponent(input.vx), true);
	view.setInt16(38, encodeVelComponent(input.vy), true);
	view.setInt16(40, encodeVelComponent(input.vz), true);
	return bytes;
}

/**
 * Encodes a 3D pulse tracer shot into an exact 46-byte little-endian binary payload.
 * @param input - Pulse beam origin, hit point, color, and timing.
 * @returns 46-byte binary frame.
 */
export function encodeArenaPulse(input: Omit<ArenaPulsePayload, "kind">): Uint8Array {
	if (
		!Number.isSafeInteger(input.seq) ||
		input.seq < 0 ||
		input.seq > 0xffff_ffff ||
		!Number.isFinite(input.sentAtMs) ||
		input.sentAtMs < 0 ||
		!Number.isFinite(input.originX) ||
		!Number.isFinite(input.originY) ||
		!Number.isFinite(input.originZ) ||
		!Number.isFinite(input.hitX) ||
		!Number.isFinite(input.hitY) ||
		!Number.isFinite(input.hitZ) ||
		!Number.isFinite(input.power) ||
		!Number.isFinite(input.durationMs)
	) {
		throw new TypeError("arena pulse payload contains invalid numeric fields");
	}
	const colorIndex = ((Math.trunc(input.colorIndex) % ARENA_COLOR_COUNT) + ARENA_COLOR_COUNT) % ARENA_COLOR_COUNT;
	const bytes = new Uint8Array(ARENA_PULSE_FRAME_BYTES);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	view.setUint8(0, ARENA_MAGIC);
	view.setUint8(1, ARENA_PROTOCOL_VERSION);
	view.setUint8(2, FRAME_KIND_PULSE);
	view.setUint8(3, colorIndex);
	view.setUint32(4, input.seq >>> 0, true);
	view.setFloat64(8, input.sentAtMs, true);
	view.setFloat32(16, clamp(input.originX, -ARENA_POS_BOUND, ARENA_POS_BOUND), true);
	view.setFloat32(20, clamp(input.originY, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX), true);
	view.setFloat32(24, clamp(input.originZ, -ARENA_POS_BOUND, ARENA_POS_BOUND), true);
	view.setFloat32(28, clamp(input.hitX, -ARENA_POS_BOUND * 2, ARENA_POS_BOUND * 2), true);
	view.setFloat32(32, clamp(input.hitY, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX * 2), true);
	view.setFloat32(36, clamp(input.hitZ, -ARENA_POS_BOUND * 2, ARENA_POS_BOUND * 2), true);
	view.setFloat32(40, clamp(input.power, 0.1, 5.0), true);
	view.setUint16(44, Math.round(clamp(input.durationMs, 50, 2_000)), true);
	return bytes;
}

/**
 * Decodes and strictly validates an untrusted ephemeral arena payload.
 * Never throws: returns `undefined` for malformed, wrong-version, NaN, or out-of-bounds frames.
 * @param payload - Incoming bytes from `@ts-drp/ephemeral`.
 * @returns Validated arena payload, or `undefined`.
 */
export function decodeArenaEphemeralFrame(payload: Uint8Array): ArenaEphemeralPayload | undefined {
	if (!(payload instanceof Uint8Array) || payload.byteLength < 4) return undefined;
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	if (view.getUint8(0) !== ARENA_MAGIC || view.getUint8(1) !== ARENA_PROTOCOL_VERSION) return undefined;
	const kind = view.getUint8(2);

	if (kind === FRAME_KIND_AOI_SUB) {
		const flags = view.getUint8(3);
		if (payload.byteLength !== ARENA_AOI_SUB_FRAME_BYTES || flags > 3) return undefined;
		const sub: ArenaAoiSubscription = {
			kind: ARENA_FRAME_AOI_SUB,
			seq: view.getUint32(4, true),
			sentAtMs: view.getFloat64(8, true),
			x: view.getFloat32(16, true),
			y: view.getFloat32(20, true),
			z: view.getFloat32(24, true),
			enterRadius: view.getFloat32(28, true),
			exitRadius: view.getFloat32(32, true),
			cellSize: view.getFloat32(36, true),
			maxPeers: view.getUint8(40),
			enabled: Boolean(flags & 1),
			verticalFilter: Boolean(flags & 2),
		};
		return validSubscription(sub) ? Object.freeze(sub) : undefined;
	}

	if (kind === FRAME_KIND_POSE) {
		if (payload.byteLength !== ARENA_POSE_FRAME_BYTES) return undefined;
		const flags = view.getUint8(3);
		const seq = view.getUint32(4, true);
		const sentAtMs = view.getFloat64(8, true);
		const x = view.getFloat32(16, true);
		const y = view.getFloat32(20, true);
		const z = view.getFloat32(24, true);
		const yaw = view.getFloat32(28, true);
		const pitch = view.getFloat32(32, true);
		const vx = view.getInt16(36, true) / 100;
		const vy = view.getInt16(38, true) / 100;
		const vz = view.getInt16(40, true) / 100;
		if (
			!isFiniteInRange(sentAtMs, 0, 1e16) ||
			!isFiniteInRange(x, -ARENA_POS_BOUND, ARENA_POS_BOUND) ||
			!isFiniteInRange(y, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX) ||
			!isFiniteInRange(z, -ARENA_POS_BOUND, ARENA_POS_BOUND) ||
			!Number.isFinite(yaw) ||
			Math.abs(yaw) > 1e6 ||
			!isFiniteInRange(pitch, -ARENA_PITCH_BOUND, ARENA_PITCH_BOUND) ||
			!isFiniteInRange(vx, -ARENA_VEL_BOUND, ARENA_VEL_BOUND) ||
			!isFiniteInRange(vy, -ARENA_VEL_BOUND, ARENA_VEL_BOUND) ||
			!isFiniteInRange(vz, -ARENA_VEL_BOUND, ARENA_VEL_BOUND)
		) {
			return undefined;
		}
		return Object.freeze({
			kind: "pose" as const,
			seq,
			sentAtMs,
			x,
			y,
			z,
			yaw,
			pitch,
			vx,
			vy,
			vz,
			grounded: (flags & 1) !== 0,
			sprinting: (flags & 2) !== 0,
			colorIndex: (flags >> 2) & 0x07,
		});
	}

	if (kind === FRAME_KIND_PULSE) {
		if (payload.byteLength !== ARENA_PULSE_FRAME_BYTES) return undefined;
		const colorIndex = view.getUint8(3);
		if (colorIndex >= ARENA_COLOR_COUNT) return undefined;
		const seq = view.getUint32(4, true);
		const sentAtMs = view.getFloat64(8, true);
		const originX = view.getFloat32(16, true);
		const originY = view.getFloat32(20, true);
		const originZ = view.getFloat32(24, true);
		const hitX = view.getFloat32(28, true);
		const hitY = view.getFloat32(32, true);
		const hitZ = view.getFloat32(36, true);
		const power = view.getFloat32(40, true);
		const durationMs = view.getUint16(44, true);
		if (
			!isFiniteInRange(sentAtMs, 0, 1e16) ||
			!isFiniteInRange(originX, -ARENA_POS_BOUND, ARENA_POS_BOUND) ||
			!isFiniteInRange(originY, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX) ||
			!isFiniteInRange(originZ, -ARENA_POS_BOUND, ARENA_POS_BOUND) ||
			!isFiniteInRange(hitX, -ARENA_POS_BOUND * 2, ARENA_POS_BOUND * 2) ||
			!isFiniteInRange(hitY, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX * 2) ||
			!isFiniteInRange(hitZ, -ARENA_POS_BOUND * 2, ARENA_POS_BOUND * 2) ||
			!isFiniteInRange(power, 0.1, 5.0) ||
			durationMs < 50 ||
			durationMs > 2_000
		) {
			return undefined;
		}
		return Object.freeze({
			kind: "pulse" as const,
			seq,
			sentAtMs,
			originX,
			originY,
			originZ,
			hitX,
			hitY,
			hitZ,
			colorIndex,
			power,
			durationMs,
		});
	}

	return undefined;
}

const FRAME_KIND_AOI_SUB = 3;
export const ARENA_FRAME_AOI_SUB = "aoi-sub";
export const ARENA_AOI_SUB_FRAME_BYTES = 41;

export interface ArenaAoiSubscription {
	readonly kind: typeof ARENA_FRAME_AOI_SUB;
	readonly seq: number;
	readonly sentAtMs: number;
	readonly x: number;
	readonly y: number;
	readonly z: number;
	readonly enterRadius: number;
	readonly exitRadius: number;
	readonly cellSize: number;
	readonly maxPeers: number;
	readonly enabled: boolean;
	readonly verticalFilter: boolean;
}

type SubscriptionFields = Omit<ArenaAoiSubscription, "kind">;

function validSubscription(s: SubscriptionFields): boolean {
	return (
		Number.isInteger(s.seq) &&
		isFiniteInRange(s.seq, 0, 0xffff_ffff) &&
		isFiniteInRange(s.sentAtMs, 0, 1e16) &&
		isFiniteInRange(s.x, -ARENA_POS_BOUND, ARENA_POS_BOUND) &&
		isFiniteInRange(s.y, ARENA_HEIGHT_MIN, ARENA_HEIGHT_MAX) &&
		isFiniteInRange(s.z, -ARENA_POS_BOUND, ARENA_POS_BOUND) &&
		isFiniteInRange(s.enterRadius, 1, 32) &&
		isFiniteInRange(s.exitRadius, s.enterRadius, 32) &&
		isFiniteInRange(s.cellSize, 1, 32) &&
		Number.isInteger(s.maxPeers) &&
		isFiniteInRange(s.maxPeers, 1, 255) &&
		typeof s.enabled === "boolean" &&
		typeof s.verticalFilter === "boolean"
	);
}

/**
 * Exact-size transferable subscription. Flags occupy the common header's fourth byte.
 * @param s - Subscription fields to encode.
 * @returns A transferable subscription frame.
 */
export function encodeArenaAoiSub(s: SubscriptionFields): Uint8Array {
	if (!validSubscription(s)) throw new TypeError("invalid arena subscription");
	const bytes = new Uint8Array(ARENA_AOI_SUB_FRAME_BYTES);
	const view = new DataView(bytes.buffer);
	bytes[0] = ARENA_MAGIC;
	bytes[1] = ARENA_PROTOCOL_VERSION;
	bytes[2] = FRAME_KIND_AOI_SUB;
	bytes[3] = (s.enabled ? 1 : 0) | (s.verticalFilter ? 2 : 0);
	view.setUint32(4, s.seq, true);
	view.setFloat64(8, s.sentAtMs, true);
	view.setFloat32(16, s.x, true);
	view.setFloat32(20, s.y, true);
	view.setFloat32(24, s.z, true);
	view.setFloat32(28, s.enterRadius, true);
	view.setFloat32(32, s.exitRadius, true);
	view.setFloat32(36, s.cellSize, true);
	bytes[40] = s.maxPeers;
	return bytes;
}
