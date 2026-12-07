import type { ArenaPosePayload } from "./arena-codec";

export interface InterpolatedAvatarState {
	readonly peerId: string;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	vx: number;
	vy: number;
	vz: number;
	grounded: boolean;
	sprinting: boolean;
	colorIndex: number;
	bobPhase: number;
	targetX: number;
	targetY: number;
	targetZ: number;
	targetYaw: number;
	targetPitch: number;
	lastSeq: number;
	lastReceivedAtMs: number;
	lastAgeMs: number;
	framesReceived: number;
}

const SMOOTH_LAMBDA = 18;
const ANGLE_LAMBDA = 22;
const TELEPORT_SNAP_DISTANCE_SQ = 36;

/**
 * Shortest signed angular difference `(target - current)` wrapped to `[-PI, +PI]`.
 * @param current - Current angle in radians.
 * @param target - Target angle in radians.
 * @returns Shortest signed delta in radians.
 */
export function shortestAngleDelta(current: number, target: number): number {
	const raw = ((target - current + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
	return raw;
}

/**
 * Creates a fresh remote avatar interpolation track initialized at the first received pose.
 * @param peerId - Remote peer identifier.
 * @param pose - First validated 3D pose frame.
 * @param nowMs - Current wall clock milliseconds.
 * @returns Initialized avatar interpolation state.
 */
export function createRemoteAvatarTrack(
	peerId: string,
	pose: ArenaPosePayload,
	nowMs: number
): InterpolatedAvatarState {
	return {
		peerId,
		x: pose.x,
		y: pose.y,
		z: pose.z,
		yaw: pose.yaw,
		pitch: pose.pitch,
		vx: pose.vx,
		vy: pose.vy,
		vz: pose.vz,
		grounded: pose.grounded,
		sprinting: pose.sprinting,
		colorIndex: pose.colorIndex,
		bobPhase: 0,
		targetX: pose.x,
		targetY: pose.y,
		targetZ: pose.z,
		targetYaw: pose.yaw,
		targetPitch: pose.pitch,
		lastSeq: pose.seq,
		lastReceivedAtMs: nowMs,
		lastAgeMs: Math.max(0, Math.min(5_000, nowMs - pose.sentAtMs)),
		framesReceived: 1,
	};
}

/**
 * Ingests a newer 3D pose sample into an existing remote avatar track.
 * Rejects stale/older sequence numbers (defensive double check beyond `@ts-drp/ephemeral`).
 * @param track - Mutable remote avatar state.
 * @param pose - Validated incoming pose frame.
 * @param nowMs - Current wall clock milliseconds.
 * @returns True if the sample updated the target state.
 */
export function applyRemoteAvatarPose(
	track: InterpolatedAvatarState,
	pose: ArenaPosePayload,
	nowMs: number
): boolean {
	if (pose.seq <= track.lastSeq && pose.seq > 0) return false;
	const dx = pose.x - track.x;
	const dy = pose.y - track.y;
	const dz = pose.z - track.z;
	const distSq = dx * dx + dy * dy + dz * dz;
	track.targetX = pose.x;
	track.targetY = pose.y;
	track.targetZ = pose.z;
	track.targetYaw = pose.yaw;
	track.targetPitch = pose.pitch;
	if (distSq > TELEPORT_SNAP_DISTANCE_SQ) {
		track.x = pose.x;
		track.y = pose.y;
		track.z = pose.z;
		track.yaw = pose.yaw;
		track.pitch = pose.pitch;
	}
	track.vx = pose.vx;
	track.vy = pose.vy;
	track.vz = pose.vz;
	track.grounded = pose.grounded;
	track.sprinting = pose.sprinting;
	track.colorIndex = pose.colorIndex;
	track.lastSeq = pose.seq;
	track.lastReceivedAtMs = nowMs;
	track.lastAgeMs = Math.max(0, Math.min(5_000, nowMs - pose.sentAtMs));
	track.framesReceived += 1;
	return true;
}

/**
 * Advances exponential smoothing and walk-bob animation by `dtSeconds`.
 * @param track - Mutable remote avatar state.
 * @param dtSeconds - Frame delta in seconds (clamped internally to `[0, 0.25]`).
 */
export function stepRemoteAvatarInterpolation(track: InterpolatedAvatarState, dtSeconds: number): void {
	const dt = Math.max(0, Math.min(0.25, Number.isFinite(dtSeconds) ? dtSeconds : 0));
	if (dt === 0) return;
	const posAlpha = 1 - Math.exp(-SMOOTH_LAMBDA * dt);
	const angleAlpha = 1 - Math.exp(-ANGLE_LAMBDA * dt);
	track.x += (track.targetX - track.x) * posAlpha;
	track.y += (track.targetY - track.y) * posAlpha;
	track.z += (track.targetZ - track.z) * posAlpha;
	track.yaw += shortestAngleDelta(track.yaw, track.targetYaw) * angleAlpha;
	track.pitch += (track.targetPitch - track.pitch) * angleAlpha;
	const horizSpeed = Math.hypot(track.vx, track.vz);
	if (track.grounded && horizSpeed > 0.25) {
		track.bobPhase = (track.bobPhase + dt * (5.5 + horizSpeed * 1.1)) % (Math.PI * 2);
	} else {
		track.bobPhase *= Math.exp(-8 * dt);
	}
}
