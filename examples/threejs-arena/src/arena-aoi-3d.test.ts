import { expect, it } from "vitest";
import { ArenaAoi, ArenaGrid, cellOf, intersects } from "./arena-aoi-3d";

const origin = { x: 0, y: 0, z: 0 };
const sub = { ...new ArenaAoi().local(origin), enterRadius: 3, exitRadius: 4.5 };
const beam = {
	seq: 0,
	sentAtMs: 0,
	originX: -10,
	originY: 0,
	originZ: 0,
	hitX: 10,
	hitY: 0,
	hitZ: 0,
	power: 1,
	durationMs: 200,
	colorIndex: 1,
};

it("matches brute force in 300 seeded scenes with prior membership and varying K", () => {
	let seed = 27;
	const random = (): number => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	};
	const point = (): typeof origin => ({ x: random() * 26 - 13, y: random() * 18, z: random() * 26 - 13 });
	for (let i = 0; i < 300; i++) {
		const s = {
			...sub,
			...point(),
			enterRadius: 12,
			exitRadius: 13.5,
			verticalFilter: i % 5 !== 0,
			cellSize: 1 + Math.floor(random() * 8),
			maxPeers: 1 + Math.floor(random() * 16),
		};
		const grid = new ArenaGrid(s.cellSize);
		const prior = new Set<string>();
		const reference = Array.from({ length: 64 }, (_, j) => {
			const id = String(j),
				p = point();
			grid.insert(id, p);
			if (random() < 0.5) prior.add(id);
			const d = Math.hypot(p.x - s.x, s.verticalFilter ? p.y - s.y : 0, p.z - s.z);
			return { id, d };
		})
			.filter(({ id, d }) => d <= (prior.has(id) ? 13.5 : 12))
			.sort((a, b) => a.d - b.d)
			.slice(0, s.maxPeers)
			.map((m) => m.id);
		expect([...grid.select(s, prior, "self")]).toEqual(reference);
	}
});

it("uses floor, inclusive boundaries, vertical distance and code unit ties", () => {
	expect(cellOf({ x: -0.1, y: 8, z: -4 }, 4)).toEqual([-1, 2, -1]);
	const grid = new ArenaGrid(4);
	grid.insert("a", { ...origin, x: 3 });
	grid.insert("Z", { ...origin, y: 3 });
	grid.insert("high", { ...origin, y: 8 });
	expect([...grid.select({ ...sub, maxPeers: 1 }, new Set(), "me")]).toEqual(["Z"]);
	expect([...grid.select({ ...sub, verticalFilter: false }, new Set(), "me")]).toEqual(["Z", "high", "a"]);
});

it("keeps membership through oscillation and forces fresh poses on entry and expiry", () => {
	const a = new ArenaAoi();
	const step = (x: number, time = 1): boolean => a.update("me", { ...sub, x }, ["peer"], time).entered;
	expect(step(8, 0)).toBe(true);
	a.receive("peer", sub, 1);
	expect(step(4)).toBe(false);
	expect(a.poseRecipients(1)).toEqual([]);
	expect(step(3)).toBe(true);
	for (const x of [3.5, 4.5, 3.2, 4.4]) {
		expect(step(x)).toBe(false);
		expect(a.poseRecipients(1)).toEqual(["peer"]);
	}
	step(4.51);
	expect(a.poseRecipients(1)).toEqual([]);
	expect(step(3)).toBe(true);
	step(9, 5000);
	expect(step(9, 5001)).toBe(true);
	expect(a.poseRecipients(1)).toEqual(["peer"]);
});

it("intersects finite segments including tangent, vertical misses and zero length", () => {
	expect(intersects(sub, beam)).toBe(true);
	expect(intersects(sub, { ...beam, originY: 4.5, hitY: 4.5 })).toBe(true);
	expect(intersects(sub, { ...beam, originY: 5, hitY: 5 })).toBe(false);
	expect(intersects(sub, { ...beam, hitX: -5 })).toBe(false);
	expect(intersects(sub, { ...beam, hitX: -10 })).toBe(false);
	expect(intersects({ ...sub, enabled: false }, { ...beam, hitX: -10 })).toBe(true);
});

it("accounts for 32 entities and only suppresses missing beams", () => {
	const a = new ArenaAoi();
	const peers = Array.from({ length: 31 }, (_, i) => String(i));
	peers.forEach((id, i) => a.receive(id, { ...sub, z: i < 4 ? 1 : 10 }, 0));
	a.update("me", sub, peers, 0);
	expect(a.poseRecipients(31)).toHaveLength(4);
	expect(a.pulseRecipients(peers, beam)).toHaveLength(4);
	expect(a.telemetry(sub, 31, 4)).toMatchObject({
		posesSent: 4,
		pulsesSent: 4,
		posesSuppressed: 27,
		pulsesSuppressed: 27,
		bytesSaved: 27 * (42 + 46),
	});
});

it("announces on cell, motion, configuration, binding and keepalive changes", () => {
	const a = new ArenaAoi();
	expect(a.announcement(sub, 0, "1", 1)).toBeDefined();
	expect(a.announcement(sub, 999, "1", 1)).toBeUndefined();
	expect(a.announcement(sub, 1000, "1", 1)).toBeDefined();
	expect(a.announcement({ ...sub, x: -0.01 }, 1001, "1", 1)).toBeDefined();
	expect(a.announcement({ ...sub, x: -1 }, 1002, "1", 1)).toBeDefined();
	expect(a.announcement({ ...sub, x: -1 }, 1003, "2", 1)).toBeDefined();
	expect(a.announcement({ ...sub, x: -1, enabled: false }, 1004, "2", 1)).toBeDefined();
});

it("honors each observer's K independently and bypasses culling when disabled", () => {
	const a = new ArenaAoi();
	const peers = ["observer", "nearer"];
	a.receive("observer", { ...sub, maxPeers: 1 }, 0);
	a.receive("nearer", { ...sub, x: 1, enabled: false }, 0);
	a.update("self", { ...sub, x: 2 }, peers, 0);
	expect(a.poseRecipients(2)).toEqual(["nearer"]);
	expect(a.update("self", { ...sub, x: 0.5 }, peers, 1).entered).toBe(true);
	expect(a.poseRecipients(2)).toEqual(peers);
	a.update("self", { ...sub, x: 10 }, peers, 2);
	expect(a.poseRecipients(2)).toEqual(["nearer"]);
});
