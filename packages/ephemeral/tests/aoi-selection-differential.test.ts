import { expect, it } from "vitest";

import { type AoiSelectionInput, type EntityDelta, selectAoiEntityDeltas } from "../src/aoi-delta.js";
import { createAoiProjectionSender } from "../src/aoi-projection.js";

function reference({ entities, observerX, observerY, radius, maxEntities }: AoiSelectionInput): EntityDelta[] {
	const limit = BigInt(radius) ** 2n;
	return entities
		.map((entity) => {
			const dx = BigInt(entity.x) - BigInt(observerX);
			const dy = BigInt(entity.y) - BigInt(observerY);
			return { entity, distance: dx * dx + dy * dy };
		})
		.filter(({ distance }) => distance <= limit)
		.sort((a, b) => Number(a.distance - b.distance) || a.entity.entityId - b.entity.entityId)
		.slice(0, maxEntities)
		.map(({ entity }) => entity);
}

it("matches exhaustive BigInt ordering across all heap capacities and the signed coordinate range", () => {
	let seed = 0x5eedbabe;
	const next = (): number => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed;
	};
	for (let trial = 0; trial < 512; trial += 1) {
		const dense = trial % 3 === 0;
		const coordinate = (): number => (dense ? (next() >>> 27) - 16 : next() | 0);
		const observerX = coordinate();
		const observerY = coordinate();
		const radius = trial % 5 === 0 ? 0xffff_ffff : dense ? 12 : next();
		const entities = Array.from({ length: trial % 5 === 0 ? 34 : 128 }, (_, index) => ({
			entityId: 127 - index,
			sequence: next(),
			x: coordinate(),
			y: coordinate(),
		}));
		const input = { entities, observerX, observerY, radius, maxEntities: 1 + (trial % 32) };
		const result = selectAoiEntityDeltas(input);
		expect(result).toEqual(reference(input));
		expect(Object.isFrozen(result) && result.every(Object.isFrozen)).toBe(true);
	}
});

it("uses exact distances at heap replacement and validates entries even after the heap fills", () => {
	const origin = -0x8000_0000;
	const near = { entityId: 10, x: -2, y: -2, sequence: 0 };
	const far = { entityId: 1, x: -1, y: -3, sequence: 0 };
	const tied = { ...near, entityId: 5 };
	const input = { maxEntities: 1, observerX: origin, observerY: origin, radius: 0xffff_ffff };
	expect(selectAoiEntityDeltas({ ...input, entities: [far, near, tied] })).toEqual([tied]);
	expect(selectAoiEntityDeltas({ ...input, entities: [tied, near, far] })).toEqual([tied]);
	const outside = { ...near, x: 0x7fff_ffff, y: 0x7fff_ffff };
	expect(() => selectAoiEntityDeltas({ ...input, entities: [near, outside] })).toThrow("duplicated");
	expect(() => selectAoiEntityDeltas({ ...input, entities: [near, { ...outside, sequence: -1 }] })).toThrow("sequence");
});

it("interleaves leaves and upserts by ID across chunks and keeps the original keyframe as the base", () => {
	const sender = createAoiProjectionSender({ generation: 1, maxPayloadBytes: 25 + 2 * 17 });
	const item = (entityId: number, sequence = 1): EntityDelta => ({ entityId, sequence, x: entityId, y: -entityId });
	const entities = [item(9), item(3), item(7), item(1), item(5)];
	sender.encode({ sequence: 0, entities });
	const changes = sender.encode({ sequence: 1, entities: [item(10), item(4), item(5), item(3, 2), item(0)] });
	const records = changes.flatMap((bytes) => {
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		return Array.from({ length: view.getUint8(24) }, (_, i) => {
			const p = 25 + i * 17;
			return [
				view.getUint8(p),
				view.getUint32(p + 1),
				view.getUint32(p + 5),
				view.getInt32(p + 9),
				view.getInt32(p + 13),
			];
		});
	});
	expect(changes).toHaveLength(4);
	expect(records).toEqual([
		[1, 0, 1, 0, 0],
		[2, 1, 1, 0, 0],
		[1, 3, 2, 3, -3],
		[1, 4, 1, 4, -4],
		[2, 7, 1, 0, 0],
		[2, 9, 1, 0, 0],
		[1, 10, 1, 10, -10],
	]);
	const same = sender.encode({ sequence: 2, entities });
	expect(same).toHaveLength(1);
	expect(same[0]?.byteLength).toBe(25);
	const sparse = [item(1), item(2)];
	sparse.length = 3;
	expect(() => sender.encode({ sequence: 3, entities: sparse })).toThrow(TypeError);
	expect(sender.encode({ sequence: 3, entities: [] })).toHaveLength(3);
});
