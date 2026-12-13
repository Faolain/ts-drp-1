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

it("resolves binary64 double-rounding inversions at radius boundary and heap replacement", () => {
	const MIN = -2147483648;

	// Case A (must exclude): dx^2 + dy^2 = r^2 + 406, yet float64(dx^2 + dy^2) - float64(r^2) = -2048.
	const caseAEntity: EntityDelta = { entityId: 1, sequence: 1, x: MIN + 4292721569, y: MIN + 277973 };
	const caseAInput: AoiSelectionInput = {
		observerX: MIN,
		observerY: MIN,
		radius: 4292721578,
		maxEntities: 1,
		entities: [caseAEntity],
	};
	expect(selectAoiEntityDeltas(caseAInput)).toEqual([]);
	expect(selectAoiEntityDeltas(caseAInput)).toEqual(reference(caseAInput));

	// Case B (must include): dx^2 + dy^2 = r^2 exactly, yet float64(dx^2 + dy^2) - float64(r^2) = +2048.
	const caseBEntity: EntityDelta = { entityId: 2, sequence: 1, x: MIN + 707255037, y: MIN + 4234284684 };
	const caseBInput: AoiSelectionInput = {
		observerX: MIN,
		observerY: MIN,
		radius: 4292944965,
		maxEntities: 1,
		entities: [caseBEntity],
	};
	expect(selectAoiEntityDeltas(caseBInput)).toEqual([caseBEntity]);
	expect(selectAoiEntityDeltas(caseBInput)).toEqual(reference(caseBInput));

	// In-radius heap-replacement inversion: closer^2 = farther^2 - 2, yet float64 rounds closer higher by +2048.
	// Include a third in-radius entity so entities.length > 2 * maxEntities exercises the max-heap path,
	// as well as the 2-entity direct-sort path across all arrival orders.
	const closer: EntityDelta = { entityId: 99, sequence: 1, x: MIN + 3037000001, y: MIN + 3037000001 };
	const farther: EntityDelta = { entityId: 1, sequence: 1, x: MIN + 3037000000, y: MIN + 3037000002 };
	const filler: EntityDelta = { entityId: 50, sequence: 1, x: MIN + 3037000002, y: MIN + 3037000002 };
	const base = { observerX: MIN, observerY: MIN, radius: 0xffff_ffff, maxEntities: 1 };
	const orders: readonly (readonly EntityDelta[])[] = [
		[farther, closer],
		[closer, farther],
		[farther, filler, closer],
		[closer, filler, farther],
		[filler, farther, closer],
		[filler, closer, farther],
	];
	for (const entities of orders) {
		const input: AoiSelectionInput = { ...base, entities };
		expect(selectAoiEntityDeltas(input)).toEqual([closer]);
		expect(selectAoiEntityDeltas(input)).toEqual(reference(input));
	}
});

it("rejects sparse arrays with holes at start, middle, or end on createAoiProjectionSender().encode", () => {
	const item = (entityId: number): EntityDelta => ({ entityId, sequence: 1, x: entityId, y: -entityId });
	const startHole: EntityDelta[] = [];
	startHole[1] = item(1);
	startHole[2] = item(2);

	const middleHole: EntityDelta[] = [item(1)];
	middleHole[2] = item(2);

	const endHole: EntityDelta[] = [item(1), item(2)];
	endHole.length = 3;

	const allHoles = new Array<EntityDelta>(2);

	// Reject on initial keyframe batch AND after an established keyframe (delta merge path).
	for (const sparse of [startHole, middleHole, endHole, allHoles]) {
		const freshSender = createAoiProjectionSender({ generation: 1, maxPayloadBytes: 25 + 4 * 17 });
		expect(() => freshSender.encode({ sequence: 0, entities: sparse })).toThrow(TypeError);

		const deltaSender = createAoiProjectionSender({ generation: 1, maxPayloadBytes: 25 + 4 * 17 });
		expect(deltaSender.encode({ sequence: 0, entities: [item(1), item(3)] })).toHaveLength(1);
		expect(() => deltaSender.encode({ sequence: 1, entities: sparse })).toThrow(TypeError);
		// Rejected call MUST NOT advance sender sequence or corrupt subsequent valid deltas.
		expect(deltaSender.encode({ sequence: 1, entities: [item(1), item(2)] })).toHaveLength(1);
	}
});
