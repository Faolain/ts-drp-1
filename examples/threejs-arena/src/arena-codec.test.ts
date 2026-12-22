import { describe, expect, it } from "vitest";

import {
	ARENA_GRID_SIZE,
	ARENA_MAX_HEIGHT,
	arenaCellPlacement,
	decodeArenaBlockKind,
	encodeArenaBlockKind,
	gridCellToWorld,
	projectArenaBlocks,
	worldToGridCell,
} from "./arena-blocks";
import {
	ARENA_POSE_FRAME_BYTES,
	ARENA_PULSE_FRAME_BYTES,
	decodeArenaEphemeralFrame,
	encodeArenaAoiSub,
	encodeArenaPose,
	encodeArenaPulse,
} from "./arena-codec";
import {
	applyRemoteAvatarPose,
	createRemoteAvatarTrack,
	shortestAngleDelta,
	stepRemoteAvatarInterpolation,
} from "./arena-interpolation";

describe("arena-codec: 3D ephemeral pose & pulse binary frames", () => {
	it("round-trips 3D pose frames with compact 42-byte layout and exact flags", () => {
		const encoded = encodeArenaPose({
			seq: 42,
			sentAtMs: 1_700_000_000_123,
			x: 3.25,
			y: 1.5,
			z: -4.75,
			yaw: 1.25,
			pitch: -0.35,
			vx: 4.2,
			vy: 2.1,
			vz: -3.5,
			grounded: false,
			sprinting: true,
			colorIndex: 5,
		});
		expect(encoded.byteLength).toBe(ARENA_POSE_FRAME_BYTES);
		const decoded = decodeArenaEphemeralFrame(encoded);
		expect(decoded).toBeDefined();
		expect(decoded?.kind).toBe("pose");
		if (decoded?.kind !== "pose") throw new Error("expected pose");
		expect(decoded.seq).toBe(42);
		expect(decoded.sentAtMs).toBe(1_700_000_000_123);
		expect(decoded.x).toBeCloseTo(3.25, 4);
		expect(decoded.y).toBeCloseTo(1.5, 4);
		expect(decoded.z).toBeCloseTo(-4.75, 4);
		expect(decoded.yaw).toBeCloseTo(1.25, 4);
		expect(decoded.pitch).toBeCloseTo(-0.35, 4);
		expect(decoded.vx).toBeCloseTo(4.2, 2);
		expect(decoded.vy).toBeCloseTo(2.1, 2);
		expect(decoded.vz).toBeCloseTo(-3.5, 2);
		expect(decoded.grounded).toBe(false);
		expect(decoded.sprinting).toBe(true);
		expect(decoded.colorIndex).toBe(5);
	});

	it("round-trips 3D pulse tracer frames with 46-byte layout", () => {
		const encoded = encodeArenaPulse({
			seq: 7,
			sentAtMs: 1_700_000_001_500,
			originX: -2.5,
			originY: 1.4,
			originZ: 3.0,
			hitX: 6.5,
			hitY: 0.5,
			hitZ: -5.25,
			colorIndex: 3,
			power: 1.75,
			durationMs: 320,
		});
		expect(encoded.byteLength).toBe(ARENA_PULSE_FRAME_BYTES);
		const decoded = decodeArenaEphemeralFrame(encoded);
		expect(decoded?.kind).toBe("pulse");
		if (decoded?.kind !== "pulse") throw new Error("expected pulse");
		expect(decoded.seq).toBe(7);
		expect(decoded.originX).toBeCloseTo(-2.5, 4);
		expect(decoded.hitX).toBeCloseTo(6.5, 4);
		expect(decoded.colorIndex).toBe(3);
		expect(decoded.power).toBeCloseTo(1.75, 4);
		expect(decoded.durationMs).toBe(320);
	});

	it("rejects malformed, wrong-magic, truncated, NaN, and out-of-bounds ephemeral frames safely", () => {
		expect(decodeArenaEphemeralFrame(new Uint8Array())).toBeUndefined();
		expect(decodeArenaEphemeralFrame(new Uint8Array([0x00, 1, 1, 0]))).toBeUndefined();

		const validPose = encodeArenaPose({
			seq: 1,
			sentAtMs: 1_000,
			x: 0,
			y: 0,
			z: 0,
			yaw: 0,
			pitch: 0,
			vx: 0,
			vy: 0,
			vz: 0,
			grounded: true,
			sprinting: false,
			colorIndex: 0,
		});
		// Truncated
		expect(decodeArenaEphemeralFrame(validPose.subarray(0, 20))).toBeUndefined();
		// Bad version
		const badVersion = validPose.slice();
		badVersion[1] = 99;
		expect(decodeArenaEphemeralFrame(badVersion)).toBeUndefined();
		// NaN coordinate
		const nanPose = validPose.slice();
		new DataView(nanPose.buffer).setFloat32(16, Number.NaN, true);
		expect(decodeArenaEphemeralFrame(nanPose)).toBeUndefined();
		// Out-of-bounds coordinate
		const oobPose = validPose.slice();
		new DataView(oobPose.buffer).setFloat32(16, 999.0, true);
		expect(decodeArenaEphemeralFrame(oobPose)).toBeUndefined();
		// Invalid encoder inputs throw TypeError
		expect(() =>
			encodeArenaPose({
				seq: -1,
				sentAtMs: 1_000,
				x: 0,
				y: 0,
				z: 0,
				yaw: 0,
				pitch: 0,
				vx: 0,
				vy: 0,
				vz: 0,
				grounded: true,
				sprinting: false,
				colorIndex: 0,
			})
		).toThrow(TypeError);
	});
});

describe("arena-blocks: durable 3D voxel cell mapping over governed zone-state", () => {
	it("encodes and decodes styles, heights, and cleared cells cleanly within 16 ASCII bytes", () => {
		for (const style of ["cyan", "amber", "magenta", "emerald", "beacon"] as const) {
			for (let height = 1; height <= ARENA_MAX_HEIGHT; height += 1) {
				const kind = encodeArenaBlockKind(style, height);
				expect(kind.length).toBeLessThanOrEqual(16);
				expect(decodeArenaBlockKind(kind)).toEqual({ style, height });
			}
		}
		expect(encodeArenaBlockKind("cyan", 0)).toBe("clear:0");
		expect(decodeArenaBlockKind("clear:0")).toEqual({ style: "cyan", height: 0 });
		expect(decodeArenaBlockKind("unknown:2")).toBeUndefined();
		expect(decodeArenaBlockKind("cyan:9")).toBeUndefined();
	});

	it("builds cell-keyed placeBlock operations and projects sorted 3D voxels excluding cleared cells", () => {
		const op = arenaCellPlacement({ x: 5, z: 12, style: "beacon", height: 3 });
		expect(op).toEqual({ action: "placeBlock", id: "cell:5:12", kind: "beacon:3", x: 5, y: 12 });
		expect(() => arenaCellPlacement({ x: ARENA_GRID_SIZE, z: 0, style: "cyan", height: 1 })).toThrow(TypeError);

		const projected = projectArenaBlocks([
			{ id: "cell:10:4", kind: "amber:2", x: 10, y: 4 },
			{ id: "cell:3:8", kind: "clear:0", x: 3, y: 8 },
			{ id: "cell:2:1", kind: "magenta:4", x: 2, y: 1 },
			{ id: "cell:99:99", kind: "cyan:1", x: 99, y: 99 },
		]);
		expect(projected).toEqual([
			{ id: "cell:2:1", x: 2, z: 1, style: "magenta", height: 4, kind: "magenta:4" },
			{ id: "cell:10:4", x: 10, z: 4, style: "amber", height: 2, kind: "amber:2" },
		]);
	});

	it("converts cleanly between grid cells and centered 3D world coordinates", () => {
		const center = gridCellToWorld(12, 12);
		expect(center).toEqual({ wx: 0.5, wz: 0.5 });
		expect(worldToGridCell(center.wx, center.wz)).toEqual({ x: 12, z: 12 });
		expect(worldToGridCell(-11.9, -11.9)).toEqual({ x: 0, z: 0 });
		expect(worldToGridCell(11.9, 11.9)).toEqual({ x: 23, z: 23 });
		expect(worldToGridCell(12.5, 0)).toBeUndefined();
	});
});

describe("arena-interpolation: smooth remote 3D avatar tracking", () => {
	it("interpolates positions and shortest-angle yaw across the -PI/+PI seam while rejecting stale seqs", () => {
		const initial = {
			kind: "pose" as const,
			seq: 10,
			sentAtMs: 1_000,
			x: 0,
			y: 0,
			z: 0,
			yaw: Math.PI - 0.1,
			pitch: 0,
			vx: 0,
			vy: 0,
			vz: 0,
			grounded: true,
			sprinting: false,
			colorIndex: 1,
		};
		const track = createRemoteAvatarTrack("peer-b", initial, 1_015);
		expect(track.lastAgeMs).toBe(15);

		// Stale seq is rejected
		expect(applyRemoteAvatarPose(track, { ...initial, seq: 9, x: 5 }, 1_020)).toBe(false);
		expect(track.targetX).toBe(0);

		// New pose across PI seam
		expect(
			applyRemoteAvatarPose(track, { ...initial, seq: 11, x: 2, y: 1, z: -1, yaw: -Math.PI + 0.1, vx: 3, vz: 0 }, 1_030)
		).toBe(true);
		expect(shortestAngleDelta(Math.PI - 0.1, -Math.PI + 0.1)).toBeCloseTo(0.2, 5);

		stepRemoteAvatarInterpolation(track, 0.05);
		expect(track.x).toBeGreaterThan(0.5);
		expect(track.x).toBeLessThan(2.0);
		expect(track.y).toBeGreaterThan(0.25);
		// Moved positively across seam (no 2*PI whip-around)
		expect(track.yaw).toBeGreaterThan(Math.PI - 0.1);
		expect(track.bobPhase).toBeGreaterThan(0);

		// Large teleport snaps immediately
		expect(applyRemoteAvatarPose(track, { ...initial, seq: 12, x: 10, z: 10 }, 1_050)).toBe(true);
		expect(track.x).toBe(10);
		expect(track.z).toBe(10);
	});
});

describe("ARENA_FRAME_AOI_SUB", () => {
	const sub = {
		seq: 0x12345678,
		sentAtMs: 123.5,
		x: -12,
		y: 18,
		z: 13,
		enterRadius: 3,
		exitRadius: 4.5,
		cellSize: 4,
		maxPeers: 32,
		enabled: true,
		verticalFilter: false,
	};
	it("round trips exact-sized transferable buffers and offset views", () => {
		const bytes = encodeArenaAoiSub(sub);
		expect(bytes.buffer.byteLength).toBe(41);
		expect([...bytes.slice(0, 8)]).toEqual([61, 1, 3, 1, 120, 86, 52, 18]);
		const wrapped = new Uint8Array(43);
		wrapped.set(bytes, 1);
		expect(decodeArenaEphemeralFrame(wrapped.subarray(1, 42))).toEqual({ ...sub, kind: "aoi-sub" });
		expect(decodeArenaEphemeralFrame(bytes.slice(1))).toBeUndefined();
		expect(decodeArenaEphemeralFrame(wrapped)).toBeUndefined();
	});
	it("rejects invalid fields before encoding", () => {
		for (const bad of [
			{ seq: -1 },
			{ seq: 2 ** 32 },
			{ sentAtMs: Infinity },
			{ x: NaN },
			{ y: 19 },
			{ z: -14 },
			{ enterRadius: 0 },
			{ exitRadius: 2.9 },
			{ cellSize: 0 },
			{ maxPeers: 256 },
			{ maxPeers: 0 },
			{ maxPeers: 1.5 },
		]) {
			expect(() => encodeArenaAoiSub({ ...sub, ...bad })).toThrow();
		}
	});
	it("rejects malformed frames on ingress", () => {
		for (const [offset, value] of [
			[0, 0],
			[1, 2],
			[2, 4],
			[3, 4],
			[8, Infinity],
			[16, NaN],
			[20, -2],
			[24, 14],
			[28, 0],
			[32, 2],
			[36, Infinity],
			[40, 0],
		]) {
			const bytes = encodeArenaAoiSub(sub);
			const view = new DataView(bytes.buffer);
			if (offset === 8) view.setFloat64(offset, value, true);
			else if (offset < 4 || offset === 40) view.setUint8(offset, value);
			else view.setFloat32(offset, value, true);
			expect(decodeArenaEphemeralFrame(bytes)).toBeUndefined();
		}
	});
});
