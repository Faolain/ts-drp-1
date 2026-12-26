import { encodeCanonical } from "@ts-drp/canonical";
import { expect, it } from "vitest";

import { expectMatchingArtifact } from "./fixtures/typed-blueprint-artifact.js";
import { applicationMaterial } from "../examples/grid/src/v3-zone.js";
import { createZoneStateKernel, zoneChunkDigest, zoneStateV2ToV3 } from "../examples/grid/src/zone-state.js";

const author = "a".repeat(64);
const peer = "creator";
const roster = { action: "installRoster", roster: { entries: [{ author, peerId: peer, order: 0 }] } };
const legacy = createZoneStateKernel(author, peer);
const spatial = createZoneStateKernel(author, peer, "spatial").spatial;
if (!spatial) throw new Error("missing spatial kernel");
const place = (id: string, x: number, y: number, kind = "stone"): Record<string, unknown> => ({
	action: "placeBlock",
	id,
	x,
	y,
	kind,
});

it("ships the exact spatial reducer admitted by the trusted catalog", () => {
	const material = applicationMaterial();
	const resolved = material.catalog.resolve(material.blueprintDigest);
	expect(resolved.artifactId).toBe("v3-zone.v3");
	expectMatchingArtifact(
		new URL("../examples/grid/src/zone-spatial.mts", import.meta.url),
		resolved.exactArtifactBytes
	);
});
it("partitions by signed tile row and column, then ID, independently of insertion order", () => {
	const operations = [place("b", 16, 0), place("d", -1, -1), place("a", 31, 15), place("z", -17, 0), place("c", 0, 16)];
	const start = spatial.apply(spatial.emptyState(), roster, author).state;
	const forward = operations.reduce((s, op) => spatial.apply(s, op).state, start);
	const reverse = operations.reduceRight((s, op) => spatial.apply(s, op).state, start);
	expect(forward.blockChunks.map((c) => c.map(([id]) => id))).toEqual([["d"], ["z"], ["a", "b"], ["c"]]);
	expect(spatial.encodeCanonicalState(forward)).toEqual(encodeCanonical(reverse));
	expect(forward.blockChunks.map(zoneChunkDigest)).toEqual(reverse.blockChunks.map(zoneChunkDigest));
	const moved = spatial.apply(forward, place("z", 17, 1)).state;
	expect(moved.blockChunks.map((c) => c.map(([id]) => id))).toEqual([["d"], ["a", "b", "z"], ["c"]]);
	expect(moved.blockChunks[0]).toBe(forward.blockChunks[0]);
	expect(moved.blockChunks[2]).toBe(forward.blockChunks[3]);
	expect(() => spatial.captureState({ ...moved, blockChunks: [...moved.blockChunks].reverse() })).toThrow();
	expect(() => spatial.captureState({ ...moved, blockChunks: [moved.blockChunks.flat()] })).toThrow();
});
it("matches v2 across batches and moves, and folds and encodes a large board faster", () => {
	const blocks = Array.from({ length: 1024 }, (_, i) => ({
		id: String(i).padStart(4, "0"),
		kind: "stone",
		x: i % 128,
		y: Math.floor(i / 128) * 16,
	}));
	let flat = legacy.captureState({ ...legacy.emptyState(), blocks, roster: roster.roster.entries });
	let tiled = spatial.captureState(zoneStateV2ToV3(flat, true));
	const batch = {
		action: "applicationBatch",
		batch: {
			version: 1,
			entries: [
				{ logicalTime: 1, operation: place("0001", 17, -1) },
				{ logicalTime: 2, operation: place("0002", 128, 0) },
			],
		},
	};
	flat = legacy.apply(flat, batch).state;
	tiled = spatial.apply(tiled, batch).state;
	expect(tiled).toEqual(zoneStateV2ToV3(flat, true));
	spatial.encodeCanonicalState(tiled);
	const before = tiled.blockChunks;
	const moves = Array.from({ length: 24 }, (_, i) => place("0000", 0, 0, "stone" + i));
	const start = performance.now();
	for (const move of moves) {
		flat = legacy.apply(flat, move).state;
		encodeCanonical(flat);
	}
	const middle = performance.now();
	for (const move of moves) {
		tiled = spatial.apply(tiled, move).state;
		spatial.encodeCanonicalState(tiled);
	}
	const end = performance.now();
	expect(tiled.blockChunks.filter((chunk, i) => chunk !== before[i])).toHaveLength(1);
	expect(spatial.encodeCanonicalState(tiled)).toEqual(encodeCanonical(zoneStateV2ToV3(flat, true)));
	expect(end - middle).toBeLessThan(middle - start);
});

it("charges shared tile headers once and bounds cross-tile replacements in either order", () => {
	const kernel = createZoneStateKernel(author, peer, "spatial");
	const start = spatial.apply(spatial.emptyState(), roster, author).state;
	const placements = Array.from({ length: 127 }, (_, i) => place(String(i), -1, 1));
	const base = placements.reduce((state, op) => spatial.apply(state, op).state, start);
	const growth = kernel.createPlacementGrowthProjection({
		exactCanonicalBaseStateBytes: [encodeCanonical(base)],
		currentOperations: [],
		protectedOperations: [],
		recoveryOperations: [],
	});
	if (!growth) throw new Error("missing spatial growth projection");
	const sameTile = place("new", -16, 0);
	const otherTile = place("new", 0, 0);
	for (const candidate of [otherTile, sameTile]) {
		const exact = encodeCanonical(spatial.apply(base, candidate).state);
		expect(growth.quote(candidate)?.byteLength).toBe(exact.byteLength);
	}
	expect(growth.advance([sameTile])).toBe(true);
	const bound = growth.quote(otherTile);
	if (!bound) throw new Error("missing relocation bound");
	for (const last of [sameTile, otherTile]) {
		expect(encodeCanonical(spatial.apply(base, last).state).byteLength).toBeLessThanOrEqual(bound.byteLength);
	}
});
