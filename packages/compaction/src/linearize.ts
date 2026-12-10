import { deepCloneCanonical } from "@ts-drp/canonical";
import { canonicalWidth } from "@ts-drp/canonical/exact";
import { DRPError, type DRPErrorCode } from "@ts-drp/errors";

import {
	type CausalityIndexOptions,
	type ConflictAction,
	type ConflictResult,
	type EpochFullOutcome,
	type EpochVertex,
	type LinearizeOptions,
} from "./types.js";

const digestPattern = /^[0-9a-f]{64}$/u;
const conflictActions = new Set<ConflictAction>(["Nop", "DropLeft", "DropRight", "Swap", "Drop"]);
const IntrinsicMap = Map;
const intrinsicMapEntries = Function.prototype.call.bind(Map.prototype.entries) as (
	map: unknown
) => MapIterator<[unknown, unknown]>;
const intrinsicMapGet = Function.prototype.call.bind(Map.prototype.get) as (map: unknown, key: unknown) => unknown;
const intrinsicMapHas = Function.prototype.call.bind(Map.prototype.has) as (map: unknown, key: unknown) => boolean;
const intrinsicMapIteratorNext = Function.prototype.call.bind(intrinsicMapEntries(new IntrinsicMap()).next) as (
	iterator: MapIterator<[unknown, unknown]>
) => IteratorResult<[unknown, unknown]>;
const intrinsicMapSet = Function.prototype.call.bind(Map.prototype.set) as (
	map: unknown,
	key: unknown,
	value: unknown
) => unknown;
const epochFullOutcome: EpochFullOutcome = Object.freeze({
	code: "EPOCH_FULL",
	latchByHash: false,
	status: "pending",
});

type LinearizationErrorCode = Extract<
	DRPErrorCode,
	| "CAUSALITY_VIOLATION"
	| "CONFLICT_RESOLVER_FAILED"
	| "CYCLE"
	| "DUPLICATE_DEPENDENCY"
	| "DUPLICATE_VERTEX"
	| "EPOCH_CAPACITY_EXCEEDED"
	| "INVALID_ANCHOR"
	| "INVALID_BYTE_CHARGES"
	| "INVALID_CONFLICT_ACTION"
	| "INVALID_CONFLICT_RESULT"
	| "INVALID_MULTIPLE_RESULT"
	| "INVALID_ORDER"
	| "INVALID_VERTEX"
	| "INVALID_VERTEX_KIND"
	| "KEY_HASH_MISMATCH"
	| "MISSING_ANCHOR"
	| "MISSING_CONFLICT_RESOLVER"
	| "MISSING_DEPENDENCY"
	| "MISSING_VERTEX"
	| "MULTIPLE_ROOTS"
	| "NON_ANTICHAIN_DEPENDENCIES"
	| "NON_CONVERGENT_CONFLICT_POLICY"
	| "UNKNOWN_MODE"
	| "WRONG_EPOCH"
>;

/** A deterministic graph or conflict-policy failure. */
export class LinearizationError extends DRPError {
	/**
	 * Creates a coded linearization error.
	 * @param code - Stable machine-readable error code.
	 * @param message - Human-readable failure detail.
	 * @param options - Standard error options, including an exact causal throwable.
	 */
	constructor(code: LinearizationErrorCode, message: string, options?: ErrorOptions) {
		super(code, message, options);
		this.name = "LinearizationError";
	}
}

function assertDigest(value: unknown, name: string): asserts value is string {
	if (typeof value !== "string" || !digestPattern.test(value)) {
		throw new TypeError(`${name} must be a lowercase SHA-256 digest`);
	}
}

function invalidByteCharges(message: string): never {
	throw new LinearizationError("INVALID_BYTE_CHARGES", message);
}

function captureInitialByteChargeEntries(value: unknown): [unknown, unknown][] {
	let iterator: MapIterator<[unknown, unknown]>;
	try {
		iterator = intrinsicMapEntries(value);
	} catch {
		invalidByteCharges("initialByteCharges must contain compatible intrinsic Map entries");
	}
	const entries: [unknown, unknown][] = [];
	while (true) {
		const result = intrinsicMapIteratorNext(iterator);
		if (result.done) return entries;
		entries.push(result.value);
	}
}

function validateGraph(
	vertices: ReadonlyMap<string, EpochVertex>,
	anchorHash: string
): { readonly anchor: EpochVertex; readonly orderedEntries: readonly [string, EpochVertex][] } {
	if (!(vertices instanceof Map)) throw new TypeError("vertices must be a Map keyed by hash");
	assertDigest(anchorHash, "anchorHash");
	const orderedEntries = [...vertices].sort(([left], [right]) => {
		if (typeof left !== "string") return typeof right === "string" ? -1 : 0;
		if (typeof right !== "string") return 1;
		return left < right ? -1 : left > right ? 1 : 0;
	});
	for (const [hash] of orderedEntries) assertDigest(hash, "vertex map key");
	for (const [hash, vertex] of orderedEntries) {
		if (vertex === null || typeof vertex !== "object") {
			throw new LinearizationError("INVALID_VERTEX", `invalid vertex at ${hash}`);
		}
	}
	for (const [hash, vertex] of orderedEntries) {
		if (hash !== vertex.hash) {
			throw new LinearizationError("KEY_HASH_MISMATCH", `map key does not match vertex hash ${hash}`);
		}
	}
	for (const [hash, vertex] of orderedEntries) {
		try {
			canonicalWidth(vertex);
		} catch (error) {
			throw new LinearizationError("INVALID_VERTEX", `vertex ${hash} is outside the canonical domain`, {
				cause: error,
			});
		}
	}
	const anchor = vertices.get(anchorHash) as EpochVertex | undefined;
	if (anchor?.kind !== "drp-epoch-anchor") {
		throw new LinearizationError("MISSING_ANCHOR", "the active epoch anchor is missing");
	}
	if (!Array.isArray(anchor.dependencies) || anchor.dependencies.length !== 0) {
		throw new LinearizationError("INVALID_ANCHOR", "epoch anchor must have no dependencies");
	}
	for (const [hash, vertex] of orderedEntries) {
		if (hash === anchorHash) continue;
		if (vertex.kind !== "drp-vertex") {
			throw new LinearizationError("INVALID_VERTEX_KIND", `unexpected active vertex kind at ${hash}`);
		}
		if (vertex.objectId !== anchor.objectId || vertex.epoch !== anchor.epoch || vertex.anchor !== anchorHash) {
			throw new LinearizationError("WRONG_EPOCH", `vertex ${hash} is outside the active hard epoch`);
		}
		if (!Array.isArray(vertex.dependencies) || vertex.dependencies.length === 0) {
			throw new LinearizationError("MULTIPLE_ROOTS", `ordinary vertex ${hash} has no dependencies`);
		}
		const uniqueDependencies = new Set(vertex.dependencies);
		if (uniqueDependencies.size !== vertex.dependencies.length) {
			throw new LinearizationError("DUPLICATE_DEPENDENCY", `vertex ${hash} repeats a dependency`);
		}
		for (const dependency of vertex.dependencies) {
			assertDigest(dependency, "dependency");
			if (!vertices.has(dependency)) {
				throw new LinearizationError("MISSING_DEPENDENCY", `vertex ${hash} is missing dependency ${dependency}`);
			}
		}
	}
	return { anchor, orderedEntries };
}

function topologicalOrderInternal(
	vertices: ReadonlyMap<string, EpochVertex>,
	anchorHash: string,
	enforceDependencyAntichain: boolean,
	needCausality: boolean
): { readonly causality: CausalityIndex | undefined; readonly order: string[] } {
	const { orderedEntries } = validateGraph(vertices, anchorHash);
	const vertexCount = orderedEntries.length;
	// orderedEntries is strictly sorted by hash, so integer id u < v iff hashes[u] < hashes[v].
	const hashes = new Array<string>(vertexCount);
	const hashToId = new Map<string, number>();
	let edgeCount = 0;
	for (let id = 0; id < vertexCount; id++) {
		const entry = orderedEntries[id] as [string, EpochVertex];
		hashes[id] = entry[0];
		hashToId.set(entry[0], id);
		edgeCount += entry[1].dependencies.length;
	}
	// Single contiguous Int32Array slab holding:
	//   [0 .. N)                    indegree
	//   [N .. 2N + 1)               CSR head offsets
	//   [2N + 1 .. 2N + 1 + E)      CSR outgoing child edges
	//   [2N + 1 + E .. 3N + 1 + E)  CSR write cursors
	//   [3N + 1 + E .. 4N + 1 + E)  integer min-heap of ready vertex IDs
	const headBase = vertexCount;
	const edgeBase = vertexCount * 2 + 1;
	const cursorBase = edgeBase + edgeCount;
	const heapBase = cursorBase + vertexCount;
	const slab = new Int32Array(heapBase + vertexCount);

	for (let id = 0; id < vertexCount; id++) {
		const deps = (orderedEntries[id] as [string, EpochVertex])[1].dependencies;
		slab[id] = deps.length;
		for (let d = 0; d < deps.length; d++) {
			const depId = hashToId.get(deps[d] as string) as number;
			slab[headBase + depId + 1] = (slab[headBase + depId + 1] as number) + 1;
		}
	}
	for (let id = 1; id <= vertexCount; id++) {
		slab[headBase + id] = (slab[headBase + id] as number) + (slab[headBase + id - 1] as number);
	}
	for (let id = 0; id < vertexCount; id++) {
		slab[cursorBase + id] = slab[headBase + id] as number;
	}
	for (let id = 0; id < vertexCount; id++) {
		const deps = (orderedEntries[id] as [string, EpochVertex])[1].dependencies;
		for (let d = 0; d < deps.length; d++) {
			const depId = hashToId.get(deps[d] as string) as number;
			const writePos = slab[cursorBase + depId] as number;
			slab[edgeBase + writePos] = id;
			slab[cursorBase + depId] = writePos + 1;
		}
	}

	let heapSize = 0;
	const heapPush = (id: number): void => {
		let index = heapSize;
		heapSize += 1;
		while (index > 0) {
			const parent = (index - 1) >> 1;
			const parentVal = slab[heapBase + parent] as number;
			if (parentVal <= id) break;
			slab[heapBase + index] = parentVal;
			index = parent;
		}
		slab[heapBase + index] = id;
	};
	const heapPop = (): number => {
		const root = slab[heapBase] as number;
		heapSize -= 1;
		if (heapSize !== 0) {
			const last = slab[heapBase + heapSize] as number;
			let index = 0;
			while (true) {
				const left = (index << 1) + 1;
				if (left >= heapSize) break;
				let child = left;
				const right = left + 1;
				if (right < heapSize && (slab[heapBase + right] as number) < (slab[heapBase + left] as number)) {
					child = right;
				}
				const childVal = slab[heapBase + child] as number;
				if (childVal >= last) break;
				slab[heapBase + index] = childVal;
				index = child;
			}
			slab[heapBase + index] = last;
		}
		return root;
	};

	for (let id = 0; id < vertexCount; id++) {
		if (slab[id] === 0) heapPush(id);
	}
	const order = new Array<string>(vertexCount);
	let emitted = 0;
	while (heapSize !== 0) {
		const id = heapPop();
		order[emitted] = hashes[id] as string;
		emitted += 1;
		const start = slab[headBase + id] as number;
		const end = slab[headBase + id + 1] as number;
		for (let edgeIdx = start; edgeIdx < end; edgeIdx++) {
			const child = slab[edgeBase + edgeIdx] as number;
			const nextDegree = (slab[child] as number) - 1;
			slab[child] = nextDegree;
			if (nextDegree === 0) heapPush(child);
		}
	}
	if (emitted !== vertexCount) {
		throw new LinearizationError("CYCLE", "active epoch graph contains a cycle or unreachable component");
	}
	if (order[0] !== anchorHash) {
		throw new LinearizationError("MULTIPLE_ROOTS", "epoch anchor is not the unique graph origin");
	}

	let causality: CausalityIndex | undefined;
	if (enforceDependencyAntichain || needCausality) {
		causality = new CausalityIndex(vertices, order);
		if (enforceDependencyAntichain) {
			for (let pos = 0; pos < vertexCount; pos++) {
				const hash = order[pos] as string;
				if (hash === anchorHash) continue;
				const dependencies = (vertices.get(hash) as EpochVertex).dependencies;
				for (let left = 0; left < dependencies.length; left++) {
					for (let right = left + 1; right < dependencies.length; right++) {
						if (causality.areRelated(dependencies[left] as string, dependencies[right] as string)) {
							throw new LinearizationError(
								"NON_ANTICHAIN_DEPENDENCIES",
								`vertex ${hash} has causally related dependencies`
							);
						}
					}
				}
			}
		}
	}
	return { causality, order };
}

/**
 * Computes the deterministic minimum-hash Kahn order of an active epoch.
 * @param vertices - Complete active-epoch graph keyed by vertex hash.
 * @param anchorHash - The unique epoch-anchor hash.
 * @param options - Validation controls.
 * @param options.enforceDependencyAntichain - Whether direct dependencies must be pairwise unrelated.
 * @returns Every graph hash exactly once, beginning with the anchor.
 */
export function topologicalOrder(
	vertices: ReadonlyMap<string, EpochVertex>,
	anchorHash: string,
	{ enforceDependencyAntichain = true }: { enforceDependencyAntichain?: boolean } = {}
): string[] {
	return topologicalOrderInternal(vertices, anchorHash, enforceDependencyAntichain, false).order;
}

/** Exact append-only ancestor bitsets for a validated graph order backed by a packed triangular flat Uint32Array slab. */
export class CausalityIndex {
	// Lightweight length view preserving internal fault-injection observability without per-row Uint32Array heap objects.
	private readonly ancestors: { readonly length: number };
	private readonly anchorHash: string;
	private epochBytes: number | undefined;
	private readonly epoch: number;
	private readonly index: Map<string, number>;
	private readonly maxEpochBytes: number | undefined;
	private readonly maxEpochVertices: number | undefined;
	private readonly objectId: string;
	private readonly published: string[];
	private rowCount: number;
	private rowOffsets: Float64Array;
	private slab: Uint32Array;
	private slabUsedWords: number;
	private readonly tipHashes: Set<string>;

	/**
	 * Builds exact ancestry for a complete topological order using a single contiguous packed
	 * triangular Uint32Array slab (row `i` uses exactly `(i >>> 5) + 1` uint32 words).
	 * @param vertices - Complete graph.
	 * @param suppliedOrder - Complete dependency-before-child order; inferred deterministically when omitted.
	 * @param options - Optional anchor-inclusive active-epoch count and byte capacities.
	 */
	constructor(
		vertices: ReadonlyMap<string, EpochVertex>,
		suppliedOrder?: readonly string[],
		options: CausalityIndexOptions = {}
	) {
		if (!(vertices instanceof Map)) throw new TypeError("vertices must be a Map keyed by hash");
		if (options === null || typeof options !== "object" || Array.isArray(options)) {
			throw new TypeError("CausalityIndex options must be an object");
		}
		const maxEpochVertices = options.maxEpochVertices;
		if (maxEpochVertices !== undefined && (!Number.isSafeInteger(maxEpochVertices) || maxEpochVertices < 1)) {
			throw new RangeError("maxEpochVertices must be a positive safe integer");
		}
		const maxEpochBytes = options.maxEpochBytes;
		if (maxEpochBytes !== undefined && (!Number.isSafeInteger(maxEpochBytes) || maxEpochBytes < 1)) {
			throw new RangeError("maxEpochBytes must be a positive safe integer");
		}
		this.maxEpochVertices = maxEpochVertices;
		this.maxEpochBytes = maxEpochBytes;

		let initialEpochBytes: number | undefined;
		if (maxEpochBytes !== undefined) {
			const initialChargeEntries = captureInitialByteChargeEntries(options.initialByteCharges);
			const initialHashes = [...vertices.keys()];
			if (initialChargeEntries.length !== initialHashes.length) {
				invalidByteCharges("initialByteCharges keyset must equal the initial graph keyset");
			}
			const initialChargeSnapshot = new IntrinsicMap<unknown, unknown>();
			for (const [hash, charge] of initialChargeEntries) {
				intrinsicMapSet(initialChargeSnapshot, hash, charge);
			}
			let total = 0;
			for (const hash of initialHashes) {
				if (!intrinsicMapHas(initialChargeSnapshot, hash)) {
					invalidByteCharges("initialByteCharges keyset must equal the initial graph keyset");
				}
				const charge = intrinsicMapGet(initialChargeSnapshot, hash);
				if (!Number.isSafeInteger(charge) || (charge as number) < 1) {
					invalidByteCharges(`invalid initial byte charge for ${hash}`);
				}
				if ((charge as number) > Number.MAX_SAFE_INTEGER - total) {
					invalidByteCharges("initial byte charge sum exceeds the safe-integer domain");
				}
				total += charge as number;
			}
			initialEpochBytes = total;
		}
		if (maxEpochVertices !== undefined && vertices.size > maxEpochVertices) {
			throw new LinearizationError("EPOCH_CAPACITY_EXCEEDED", "initial graph exceeds maxEpochVertices");
		}
		if (maxEpochBytes !== undefined && (initialEpochBytes as number) > maxEpochBytes) {
			throw new LinearizationError("EPOCH_CAPACITY_EXCEEDED", "initial graph exceeds maxEpochBytes");
		}
		const inferredAnchor = [...vertices].find(([, vertex]) => vertex.kind === "drp-epoch-anchor")?.[0];
		const order = suppliedOrder === undefined ? topologicalOrder(vertices, inferredAnchor ?? "") : [...suppliedOrder];
		const orderLength = order.length;
		const index = new Map<string, number>();
		for (let position = 0; position < orderLength; position++) {
			index.set(order[position] as string, position);
		}
		if (orderLength !== vertices.size || index.size !== orderLength) {
			throw new LinearizationError("INVALID_ORDER", "order must contain every graph vertex exactly once");
		}
		const anchorHash = inferredAnchor;
		const anchor = anchorHash === undefined ? undefined : vertices.get(anchorHash);
		if (anchorHash === undefined || anchor?.kind !== "drp-epoch-anchor") {
			throw new LinearizationError("MISSING_ANCHOR", "the active epoch anchor is missing");
		}
		this.anchorHash = anchorHash;
		this.epoch = anchor.epoch;
		this.objectId = anchor.objectId;
		this.index = index;
		this.published = [...order];
		// Packed triangular layout: row `position` requires exactly `(position >>> 5) + 1` uint32 words.
		// Float64Array offsets address exact 53-bit word indices (zero signed 32-bit overflow past 370k vertices).
		const rowOffsets = new Float64Array(Math.max(1, orderLength));
		let totalWords = 0;
		for (let position = 0; position < orderLength; position++) {
			rowOffsets[position] = totalWords;
			totalWords += (position >>> 5) + 1;
		}
		this.rowOffsets = rowOffsets;
		this.rowCount = orderLength;
		this.slabUsedWords = totalWords;
		const slab = new Uint32Array(Math.max(1, totalWords));
		this.slab = slab;
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- getter closes over instance rowCount.
		const self = this;
		this.ancestors = {
			get length(): number {
				return self.rowCount;
			},
		};
		const hasChild = new Uint8Array(orderLength);
		for (let position = 0; position < orderLength; position++) {
			const hash = order[position] as string;
			const vertex = vertices.get(hash);
			if (vertex === undefined) {
				throw new LinearizationError("MISSING_VERTEX", `missing ordered vertex ${hash}`);
			}
			const rowOffset = rowOffsets[position] as number;
			const deps = vertex.dependencies;
			for (let d = 0; d < deps.length; d++) {
				const dependency = deps[d] as string;
				const dependencyPosition = index.get(dependency);
				if (dependencyPosition === undefined || dependencyPosition >= position) {
					throw new LinearizationError("INVALID_ORDER", `dependency ${dependency} does not precede ${hash}`);
				}
				hasChild[dependencyPosition] = 1;
				const depOffset = rowOffsets[dependencyPosition] as number;
				const depWords = (dependencyPosition >>> 5) + 1;
				for (let word = 0; word < depWords; word++) {
					slab[rowOffset + word] = (slab[rowOffset + word] as number) | (slab[depOffset + word] as number);
				}
				const word = dependencyPosition >>> 5;
				slab[rowOffset + word] = (slab[rowOffset + word] as number) | (1 << (dependencyPosition & 31));
			}
		}
		const tipHashes = new Set<string>();
		for (let position = 0; position < orderLength; position++) {
			if (hasChild[position] === 0) tipHashes.add(order[position] as string);
		}
		this.tipHashes = tipHashes;
		this.epochBytes = initialEpochBytes;
	}

	/**
	 * Reserves space in the packed triangular slab for appending row `rowIndex` (`rowWords` words)
	 * using bounded 1.5x growth so total memory stays proportional to `N^2 / 64` uint32 words
	 * (~1.0-1.5 MiB at 4,097 vertices) with zero quadratic rectangular padding.
	 */
	private ensureTriangularCapacity(rowIndex: number, rowWords: number): void {
		if (rowIndex >= this.rowOffsets.length) {
			const nextLen = Math.max(
				rowIndex + 1,
				this.rowOffsets.length + Math.max(16, Math.floor(this.rowOffsets.length / 2))
			);
			const nextOffsets = new Float64Array(nextLen);
			nextOffsets.set(this.rowOffsets.subarray(0, this.rowCount), 0);
			this.rowOffsets = nextOffsets;
		}
		const neededWords = this.slabUsedWords + rowWords;
		if (neededWords > this.slab.length) {
			const nextSlabLen = Math.max(neededWords, this.slab.length + Math.max(64, Math.floor(this.slab.length / 2)));
			const nextSlab = new Uint32Array(nextSlabLen);
			nextSlab.set(this.slab.subarray(0, this.slabUsedWords), 0);
			this.slab = nextSlab;
		}
	}

	/**
	 * Number of atomically published vertices in the index.
	 * @returns Published vertex count.
	 */
	get size(): number {
		return this.index.size;
	}

	/**
	 * Reports whether a vertex has been atomically published.
	 * @param hash - Vertex hash.
	 * @returns Whether the hash is present.
	 */
	has(hash: string): boolean {
		return this.index.has(hash);
	}

	/**
	 * Validates and atomically appends one dependency-complete active-epoch vertex.
	 * @param hash - Map key for the vertex.
	 * @param vertex - Vertex whose direct dependencies are already published.
	 * @param byteCharge - Optional inert canonical-preimage byte charge.
	 * @returns A pending capacity outcome, or undefined after publication.
	 */
	append(hash: string, vertex: EpochVertex, byteCharge?: number): undefined | EpochFullOutcome {
		assertDigest(hash, "vertex map key");
		if (this.index.has(hash)) {
			throw new LinearizationError("DUPLICATE_VERTEX", `vertex ${hash} is already indexed`);
		}
		if (this.isAtCapacity()) return epochFullOutcome;
		let charge: number | undefined;
		if (this.maxEpochBytes !== undefined) {
			if (!Number.isSafeInteger(byteCharge) || (byteCharge as number) < 1) {
				invalidByteCharges("append byte charge must be a positive safe integer");
			}
			charge = byteCharge as number;
			if (this.isAtByteCapacity(charge)) return epochFullOutcome;
		}
		if (vertex === null || typeof vertex !== "object") {
			throw new LinearizationError("INVALID_VERTEX", `invalid vertex at ${hash}`);
		}

		const candidateHash = vertex.hash;
		const kind = vertex.kind;
		const objectId = vertex.objectId;
		const epoch = vertex.epoch;
		const anchor = vertex.anchor;
		const rawDependencies: unknown = vertex.dependencies;
		if (!Array.isArray(rawDependencies)) {
			throw new LinearizationError("INVALID_VERTEX", `vertex ${hash} dependencies must be an array`);
		}
		const dependencyCount = rawDependencies.length;
		const dependencies: string[] = [];
		for (let position = 0; position < dependencyCount; position++) {
			if (!Object.hasOwn(rawDependencies, position)) {
				throw new LinearizationError("INVALID_VERTEX", `vertex ${hash} dependencies must be dense`);
			}
			const dependency: unknown = rawDependencies[position];
			assertDigest(dependency, "dependency");
			dependencies.push(dependency);
		}

		assertDigest(candidateHash, "vertex hash");
		if (candidateHash !== hash) {
			throw new LinearizationError("KEY_HASH_MISMATCH", `map key does not match vertex hash ${hash}`);
		}
		if (kind !== "drp-vertex") {
			throw new LinearizationError("INVALID_VERTEX_KIND", `unexpected active vertex kind at ${hash}`);
		}
		if (objectId !== this.objectId || epoch !== this.epoch || anchor !== this.anchorHash) {
			throw new LinearizationError("WRONG_EPOCH", `vertex ${hash} is outside the active hard epoch`);
		}
		if (dependencies.length === 0) {
			throw new LinearizationError("MULTIPLE_ROOTS", `ordinary vertex ${hash} has no dependencies`);
		}
		if (new Set(dependencies).size !== dependencies.length) {
			throw new LinearizationError("DUPLICATE_DEPENDENCY", `vertex ${hash} repeats a dependency`);
		}
		if (this.index.has(hash)) {
			throw new LinearizationError("DUPLICATE_VERTEX", `vertex ${hash} is already indexed`);
		}

		const dependencyPositions = dependencies.map((dependency) => {
			const dependencyPosition = this.index.get(dependency);
			if (dependencyPosition === undefined) {
				throw new LinearizationError("MISSING_DEPENDENCY", `vertex ${hash} is missing dependency ${dependency}`);
			}
			return dependencyPosition;
		});
		if (this.isAtCapacity()) return epochFullOutcome;
		if (charge !== undefined && this.isAtByteCapacity(charge)) return epochFullOutcome;
		const vertexPosition = this.index.size;
		const rowWords = (vertexPosition >>> 5) + 1;
		this.ensureTriangularCapacity(vertexPosition, rowWords);
		const rowOffset = this.slabUsedWords;
		const slab = this.slab;
		const rowOffsets = this.rowOffsets;
		for (let word = 0; word < rowWords; word++) slab[rowOffset + word] = 0;
		for (const dependencyPosition of dependencyPositions) {
			const depOffset = rowOffsets[dependencyPosition] as number;
			const depWords = (dependencyPosition >>> 5) + 1;
			for (let word = 0; word < depWords; word++) {
				slab[rowOffset + word] = (slab[rowOffset + word] as number) | (slab[depOffset + word] as number);
			}
			const word = dependencyPosition >>> 5;
			slab[rowOffset + word] = (slab[rowOffset + word] as number) | (1 << (dependencyPosition & 31));
		}

		rowOffsets[vertexPosition] = rowOffset;
		const previousUsedWords = this.slabUsedWords;
		this.slabUsedWords = rowOffset + rowWords;
		this.rowCount = vertexPosition + 1;
		const previousEpochBytes = this.epochBytes;
		if (charge !== undefined) this.epochBytes = (previousEpochBytes as number) + charge;
		try {
			this.index.set(hash, vertexPosition);
		} catch (error) {
			this.rowCount = vertexPosition;
			this.slabUsedWords = previousUsedWords;
			for (let word = 0; word < rowWords; word++) slab[rowOffset + word] = 0;
			this.index.delete(hash);
			this.epochBytes = previousEpochBytes;
			throw error;
		}
		this.published.push(hash);
		for (const dependency of dependencies) this.tipHashes.delete(dependency);
		this.tipHashes.add(hash);
	}

	/**
	 * The hashes published at and after a position, in publication order: the vertices appended since
	 * the index had `position` vertices.
	 * @param position - A published vertex count observed earlier (0 for every vertex).
	 * @returns A fresh array of the hashes at positions `position` and later; empty when none.
	 */
	publishedSince(position: number): string[] {
		if (!Number.isSafeInteger(position) || position < 0 || position > this.published.length) {
			throw new RangeError("position must be a published vertex count");
		}
		return this.published.slice(position);
	}

	/**
	 * Returns the current maximal causal frontier as a detached immutable snapshot.
	 * @returns Fresh code-unit-sorted tip hashes.
	 */
	tips(): readonly string[] {
		return Object.freeze([...this.tipHashes].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));
	}

	/**
	 * Reports whether the opt-in anchor-inclusive capacity is currently exhausted.
	 * @returns Whether another distinct vertex would exceed the configured limit.
	 */
	private isAtCapacity(): boolean {
		return this.maxEpochVertices !== undefined && this.index.size >= this.maxEpochVertices;
	}

	/**
	 * Reports whether one supplied charge would exceed the remaining byte capacity.
	 * @param charge - Validated positive safe-integer byte charge.
	 * @returns Whether the charge exceeds the remaining capacity.
	 */
	private isAtByteCapacity(charge: number): boolean {
		return this.maxEpochBytes !== undefined && charge > this.maxEpochBytes - (this.epochBytes as number);
	}

	/**
	 * Reports strict ancestry.
	 * @param ancestorHash - Candidate ancestor.
	 * @param descendantHash - Candidate descendant.
	 * @returns Whether the first vertex is a strict ancestor of the second.
	 */
	isAncestor(ancestorHash: string, descendantHash: string): boolean {
		if (ancestorHash === descendantHash) return false;
		const ancestor = this.index.get(ancestorHash);
		const descendant = this.index.get(descendantHash);
		if (ancestor === undefined || descendant === undefined || ancestor >= descendant) return false;
		const word = ancestor >>> 5;
		return ((this.slab[(this.rowOffsets[descendant] as number) + word] as number) & (1 << (ancestor & 31))) !== 0;
	}

	/**
	 * Reports equality or ancestry in either direction.
	 * @param leftHash - First vertex hash.
	 * @param rightHash - Second vertex hash.
	 * @returns Whether the vertices are causally related.
	 */
	areRelated(leftHash: string, rightHash: string): boolean {
		return leftHash === rightHash || this.isAncestor(leftHash, rightHash) || this.isAncestor(rightHash, leftHash);
	}
}

function assertResultObject(result: unknown): asserts result is Record<string, unknown> {
	if (result === null || typeof result !== "object" || Array.isArray(result)) {
		throw new LinearizationError("INVALID_CONFLICT_RESULT", "conflict resolver must return a result object");
	}
}

function parseAction(result: Record<string, unknown>): ConflictAction {
	if (typeof result.action !== "string" || !conflictActions.has(result.action as ConflictAction)) {
		throw new LinearizationError("INVALID_CONFLICT_ACTION", "conflict resolver returned an unknown action");
	}
	return result.action as ConflictAction;
}

function pairAction(result: unknown): ConflictAction {
	assertResultObject(result);
	if (Object.keys(result).length !== 1 || !Object.hasOwn(result, "action")) {
		throw new LinearizationError("INVALID_CONFLICT_RESULT", "pair conflict result must contain only action");
	}
	return parseAction(result);
}

function resolverVertex(vertex: EpochVertex): EpochVertex {
	return deepCloneCanonical(vertex);
}

function applyPairSemantics(
	order: readonly string[],
	vertices: ReadonlyMap<string, EpochVertex>,
	causality: CausalityIndex,
	resolveConflicts: NonNullable<LinearizeOptions["resolveConflicts"]>,
	maxPasses: number | undefined
): string[] {
	if (maxPasses !== undefined && (!Number.isSafeInteger(maxPasses) || maxPasses <= 0)) {
		throw new RangeError("maxPasses must be a positive safe integer");
	}
	const output = [...order];
	const passLimit = maxPasses ?? Math.max(16, output.length * 4);
	const seen = new Set<string>();
	for (let pass = 0; pass < passLimit; pass++) {
		const state = output.join(",");
		if (seen.has(state)) {
			throw new LinearizationError("NON_CONVERGENT_CONFLICT_POLICY", "pair conflict policy entered a swap cycle");
		}
		seen.add(state);
		let changed = false;
		outer: for (let left = 0; left < output.length; left++) {
			for (let right = left + 1; right < output.length; right++) {
				const leftHash = output[left] as string;
				const rightHash = output[right] as string;
				if (causality.areRelated(leftHash, rightHash)) continue;
				let action: ConflictAction;
				try {
					action = pairAction(
						resolveConflicts(
							[
								resolverVertex(vertices.get(leftHash) as EpochVertex),
								resolverVertex(vertices.get(rightHash) as EpochVertex),
							],
							Object.freeze({ left, pass, right })
						)
					);
				} catch (error) {
					if (error instanceof LinearizationError) throw error;
					throw new LinearizationError("CONFLICT_RESOLVER_FAILED", "pair conflict resolver failed", { cause: error });
				}
				if (action === "Nop") continue;
				changed = true;
				if (action === "DropLeft") {
					output.splice(left, 1);
					break outer;
				}
				if (action === "DropRight") {
					output.splice(right, 1);
					right--;
					continue;
				}
				if (action === "Drop") {
					output.splice(right, 1);
					output.splice(left, 1);
					break outer;
				}
				[output[left], output[right]] = [rightHash, leftHash];
				break outer;
			}
		}
		if (!changed) return output;
	}
	throw new LinearizationError(
		"NON_CONVERGENT_CONFLICT_POLICY",
		"pair conflict policy did not converge within the deterministic pass bound"
	);
}

function assertRetainedCausality(
	originalOrder: readonly string[],
	retainedOrder: readonly string[],
	vertices: ReadonlyMap<string, EpochVertex>
): void {
	const count = originalOrder.length;
	const origIndex = new Map<string, number>();
	for (let i = 0; i < count; i++) origIndex.set(originalOrder[i] as string, i);
	const slab = new Int32Array(count * 2);
	slab.fill(-1);
	for (let pos = 0; pos < retainedOrder.length; pos++) {
		const idx = origIndex.get(retainedOrder[pos] as string);
		if (idx !== undefined) slab[idx] = pos;
	}
	for (let i = 0; i < count; i++) {
		const hash = originalOrder[i] as string;
		let latestAncestor = -1;
		const deps = (vertices.get(hash) as EpochVertex).dependencies;
		for (let d = 0; d < deps.length; d++) {
			const depIdx = origIndex.get(deps[d] as string);
			if (depIdx === undefined) continue;
			const depLatest = slab[count + depIdx] as number;
			const depRetained = slab[depIdx] as number;
			if (depLatest > latestAncestor) latestAncestor = depLatest;
			if (depRetained > latestAncestor) latestAncestor = depRetained;
		}
		const position = slab[i] as number;
		if (position !== -1 && latestAncestor >= position) {
			throw new LinearizationError(
				"CAUSALITY_VIOLATION",
				`retained vertex ${hash} precedes one of its retained ancestors`
			);
		}
		slab[count + i] = latestAncestor;
	}
}

function multipleDrops(result: unknown, group: readonly string[]): Set<string> {
	assertResultObject(result);
	const action = parseAction(result);
	if (action === "Nop") {
		if (Object.keys(result).length !== 1) {
			throw new LinearizationError("INVALID_MULTIPLE_RESULT", "Nop multiple result must contain only action");
		}
		return new Set();
	}
	if (action !== "Drop" || Object.keys(result).length !== 2 || !Array.isArray(result.vertices)) {
		throw new LinearizationError(
			"INVALID_MULTIPLE_RESULT",
			"multiple conflict result must be Nop or Drop with a vertices array"
		);
	}
	const allowed = new Set(group);
	const dropped = new Set<string>();
	for (const hash of result.vertices) {
		if (typeof hash !== "string" || !allowed.has(hash)) {
			throw new LinearizationError("INVALID_MULTIPLE_RESULT", "multiple result names a vertex outside its group");
		}
		if (dropped.has(hash)) {
			throw new LinearizationError("INVALID_MULTIPLE_RESULT", "multiple result contains a duplicate vertex");
		}
		dropped.add(hash);
	}
	return dropped;
}

function applyMultipleSemantics(
	order: readonly string[],
	vertices: ReadonlyMap<string, EpochVertex>,
	causality: CausalityIndex,
	resolveConflicts: NonNullable<LinearizeOptions["resolveConflicts"]>
): string[] {
	const consumed = new Set<string>();
	const droppedHashes = new Set<string>();
	for (const hash of order) {
		if (consumed.has(hash)) continue;
		const key = vertices.get(hash)?.operation?.conflictKey;
		const group = [hash];
		if (key !== undefined) {
			for (const candidate of order) {
				if (candidate === hash || consumed.has(candidate)) continue;
				if (
					vertices.get(candidate)?.operation?.conflictKey === key &&
					group.every((member) => !causality.areRelated(member, candidate))
				) {
					group.push(candidate);
				}
			}
		}
		let dropped = new Set<string>();
		if (group.length > 1) {
			try {
				dropped = multipleDrops(
					resolveConflicts(
						group.map((member) => resolverVertex(vertices.get(member) as EpochVertex)),
						Object.freeze({ conflictKey: key })
					),
					group
				);
			} catch (error) {
				if (error instanceof LinearizationError) throw error;
				throw new LinearizationError("CONFLICT_RESOLVER_FAILED", "multiple conflict resolver failed", { cause: error });
			}
		}
		for (const member of group) {
			consumed.add(member);
			if (dropped.has(member)) droppedHashes.add(member);
		}
	}
	return order.filter((hash) => !droppedHashes.has(hash));
}

/**
 * Linearizes one active epoch and applies the frozen conflict semantics.
 * @param options - Complete graph, anchor, mode, and optional resolver.
 * @returns Ordered retained vertices, excluding the epoch anchor.
 */
export function linearizeEpoch(options: LinearizeOptions): EpochVertex[] {
	if (options === null || typeof options !== "object") throw new TypeError("linearization options are required");
	const { anchorHash, maxPasses, mode = "none", resolveConflicts, vertices } = options;
	if (mode !== "none" && mode !== "pair" && mode !== "multiple") {
		throw new LinearizationError("UNKNOWN_MODE", `unknown linearization mode ${String(mode)}`);
	}
	const { causality, order: all } = topologicalOrderInternal(vertices, anchorHash, true, mode !== "none");
	const base = all.filter((hash) => hash !== anchorHash);
	if (mode === "none") return base.map((hash) => vertices.get(hash) as EpochVertex);
	if (typeof resolveConflicts !== "function") {
		throw new LinearizationError("MISSING_CONFLICT_RESOLVER", `${mode} mode requires a conflict resolver`);
	}
	const resolvedCausality = causality ?? new CausalityIndex(vertices, all);
	const hashes =
		mode === "pair"
			? applyPairSemantics(base, vertices, resolvedCausality, resolveConflicts, maxPasses)
			: applyMultipleSemantics(base, vertices, resolvedCausality, resolveConflicts);
	assertRetainedCausality(base, hashes, vertices);
	return hashes.map((hash) => vertices.get(hash) as EpochVertex);
}

export type { ConflictAction, ConflictResult, EpochVertex, LinearizeOptions };
