import assert from "node:assert/strict";

import type { SnapshotGraph, SnapshotNode } from "./grid-heap-types.mts";

type MaybeNode = SnapshotNode | null | undefined;
type Gap = { reason: string; [field: string]: string | number };
type Path = {
	path: { nodeId: number; type: string; name: string; incoming: string | null; incomingType: string | null }[];
	terminal: string;
};
type Member = {
	node: SnapshotNode;
	key: string;
	mapNodeId: number;
	tableNodeId: number;
	keySlot: number;
	valueSlot: number;
};
type Anchor = { database: string; store: string; kind: string; proof: Record<string, number> };
interface Partition {
	factories: {
		nodeId: number;
		currentSelection: string;
		retainingPath: Path;
		indexedDBReferrers: { nodeId: number; name: string; type: string }[];
	}[];
	currentDatabaseCount: number;
	currentStoreCount: number;
	rows: (Anchor & { anchorNodeId: number; shallowSize: number; retainedSize: number; retainingPath: Path })[];
	gaps: Gap[];
	unclassified: { nodeId: number; constructor: string; name: string | null; shallowSize: number; reason: string }[];
	graphShallowBytes: number;
	attributedGraphBytes: number;
	unclassifiedGraphBytes: number;
	semantics: string;
}
const property = (node: MaybeNode, name: string): MaybeNode => node?.getReferenceNode(name, "property");
const scalar = (node: MaybeNode): string | null => (node?.isString ? node.toStringNode().stringValue : null);
const isObject = (node: MaybeNode, name: string): node is SnapshotNode => node?.type === "object" && node.name === name;

function rootPath(node: SnapshotNode): Path {
	const path = [];
	const seen = new Set();
	while (node && !seen.has(node.id) && path.length < 200) {
		seen.add(node.id);
		const edge = node.pathEdge;
		path.push({
			nodeId: node.id,
			type: node.type,
			name: node.name.slice(0, 160),
			incoming: edge ? String(edge.name_or_index) : null,
			incomingType: edge?.type ?? null,
		});
		if (!edge) return { path, terminal: node.type === "synthetic" ? "synthetic-root" : "unproven" };
		assert.notEqual(edge.type, "weak");
		node = edge.fromNode;
	}
	return { path, terminal: "truncated-or-cycle" };
}

// V8's strong Map table exposes adjacent key/value slots as numbered internal
// edges. Require a string key immediately before the candidate value; never
// traverse arbitrary descendants or infer membership from constructor/name alone.
function mapMembers(map: MaybeNode, constructor: string, gaps: Gap[], ownerNodeId: number): Member[] {
	const table = map?.getReferenceNode("table", "internal");
	if (!isObject(map, "Map") || table?.type !== "array") {
		gaps.push({ reason: "unsupported-or-missing-map-table", ownerNodeId });
		return [];
	}
	const slots = new Map(
		table.references
			.filter((edge) => edge.type === "internal" && /^\d+$/.test(String(edge.name_or_index)))
			.map((edge) => [Number(edge.name_or_index), edge.toNode])
	);
	const members = [];
	for (const [slot, node] of slots) {
		if (!isObject(node, constructor)) continue;
		const key = scalar(slots.get(slot - 1));
		if (key === null || key !== scalar(property(node, "name"))) {
			gaps.push({ reason: "map-key-name-not-proven", ownerNodeId, candidateNodeId: node.id });
			continue;
		}
		members.push({ node, key, mapNodeId: map.id, tableNodeId: table.id, keySlot: slot - 1, valueSlot: slot });
	}
	return members;
}

/**
 * Omit ancestors containing another anchor and anchors with multiple claims.
 * @param candidates - Requested ownership claims.
 * @param gaps - Receives reasons for each exclusion.
 * @returns Uniquely owned anchors with disjoint dominator subtrees.
 */
export function disjointAnchors<T extends { node: SnapshotNode }>(candidates: T[], gaps: Gap[]): T[] {
	const byId = new Map<number, T[]>();
	for (const candidate of candidates) {
		const list = byId.get(candidate.node.id) ?? [];
		list.push(candidate);
		byId.set(candidate.node.id, list);
	}
	const excluded = new Set();
	for (const [id, list] of byId) {
		if (list.length !== 1) {
			excluded.add(id);
			gaps.push({ reason: "anchor-has-multiple-owner-claims", anchorNodeId: id, claims: list.length });
		}
		const seen = new Set([id]);
		let ancestor = list[0].node.dominatorNode;
		while (ancestor && !seen.has(ancestor.id)) {
			seen.add(ancestor.id);
			if (byId.has(ancestor.id)) {
				excluded.add(ancestor.id);
				gaps.push({
					reason: "overlapping-ancestor-anchor-omitted",
					anchorNodeId: ancestor.id,
					descendantAnchorNodeId: id,
				});
			}
			ancestor = ancestor.dominatorNode;
		}
	}
	return candidates.filter(({ node }) => !excluded.has(node.id));
}

/**
 * Partition current IndexedDB ownership using proven map membership.
 * @param heap - Processed snapshot graph.
 * @param factoryIds - Caller-verified factory roots.
 * @returns Retained graph bytes with membership proofs and exclusions.
 */
export function partition(heap: SnapshotGraph, factoryIds: number[]): Partition {
	assert.ok(
		factoryIds.length && new Set(factoryIds).size === factoryIds.length,
		"explicit unique current factory IDs required"
	);
	const gaps: Gap[] = [];
	const factories = [];
	const currentDatabases = new Set();
	const currentStores = new Set();
	const candidates: (Anchor & { node: SnapshotNode })[] = [];
	for (const id of factoryIds) {
		const factory = heap.getNodeById(id);
		assert.ok(isObject(factory, "FDBFactory"), `not an FDBFactory instance: ${id}`);
		factories.push({
			nodeId: id,
			currentSelection: "caller-selected; validate this root path against the worker's current indexedDB binding",
			retainingPath: rootPath(factory),
			indexedDBReferrers: factory.referrers
				.filter((edge) => edge.type === "property" && edge.name_or_index === "indexedDB")
				.map((edge) => ({ nodeId: edge.fromNode.id, name: edge.fromNode.name, type: edge.fromNode.type })),
		});
		for (const db of mapMembers(property(factory, "_databases"), "Database", gaps, id)) {
			currentDatabases.add(db.node.id);
			for (const store of mapMembers(property(db.node, "rawObjectStores"), "ObjectStore", gaps, db.node.id)) {
				if (property(store.node, "rawDatabase")?.id !== db.node.id) {
					gaps.push({
						reason: "rawDatabase-backlink-mismatch",
						storeNodeId: store.node.id,
						databaseNodeId: db.node.id,
					});
					continue;
				}
				currentStores.add(store.node.id);
				const proof = {
					factoryNodeId: id,
					databaseNodeId: db.node.id,
					databaseMapNodeId: db.mapNodeId,
					databaseTableNodeId: db.tableNodeId,
					databaseKeySlot: db.keySlot,
					databaseValueSlot: db.valueSlot,
					storeNodeId: store.node.id,
					storeMapNodeId: store.mapNodeId,
					storeTableNodeId: store.tableNodeId,
					storeKeySlot: store.keySlot,
					storeValueSlot: store.valueSlot,
					rawDatabaseBacklinkNodeId: db.node.id,
				};
				for (const [kind, expectedClass] of [
					["records", "RecordStore"],
					["rawIndexes", "Map"],
				]) {
					const node = property(store.node, kind);
					if (!isObject(node, expectedClass))
						gaps.push({ reason: "missing-or-unsupported-store-anchor", storeNodeId: store.node.id, kind });
					else candidates.push({ node, database: db.key, store: store.key, kind, proof });
				}
			}
		}
	}
	const rows = disjointAnchors(candidates, gaps).map(({ node, ...row }) => ({
		...row,
		anchorNodeId: node.id,
		shallowSize: node.self_size,
		retainedSize: node.retainedSize,
		retainingPath: rootPath(node),
	}));
	const unclassified: Partition["unclassified"] = [];
	let graphShallowBytes = 0;
	heap.nodes.forEach((node) => {
		graphShallowBytes += node.self_size;
		if (
			(isObject(node, "Database") && !currentDatabases.has(node.id)) ||
			(isObject(node, "ObjectStore") && !currentStores.has(node.id))
		) {
			unclassified.push({
				nodeId: node.id,
				constructor: node.name,
				name: scalar(property(node, "name")),
				shallowSize: node.self_size,
				reason: "not-proven-current-map-member; possibly retired, foreign-factory, or unsupported graph",
			});
		}
	});
	const attributedGraphBytes = rows.reduce((sum, row) => sum + row.retainedSize, 0);
	assert.ok(attributedGraphBytes <= graphShallowBytes, "disjoint retained bytes exceed snapshot graph");
	return {
		factories,
		currentDatabaseCount: currentDatabases.size,
		currentStoreCount: currentStores.size,
		rows,
		gaps,
		unclassified,
		graphShallowBytes,
		attributedGraphBytes,
		unclassifiedGraphBytes: graphShallowBytes - attributedGraphBytes,
		semantics:
			"Sum of disjoint MemLab dominator subtrees rooted at current raw-store records and rawIndexes. Includes native data represented by snapshot; not process heap, external-memory correction, or serialized-byte subtraction. Shared payloads not dominated by these anchors, store/database metadata, retired handles, other factories and all other graph nodes remain unclassified. Current membership is relative to explicitly selected factories; constructor names alone prove no lifetime contract.",
	};
}
