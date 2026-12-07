/**
 * Row 183 (owner decisions #30 and #32): the held state of a blueprint whose artifact declares the
 * `ecmascript-2024-sync-shared-state-v1` runtime profile.
 *
 * Under that profile the reducer's state input is deep-frozen on every path, and the state domain is plain data:
 * null, booleans, finite numbers, well-formed strings, dense arrays and plain objects. A state outside it is refused.
 * The clone path enforces this on its own clone (`assertPlainDataState`, `deepFreezePlainData`). The shared path
 * holds an *adopted* tree instead: every node is a library-made copy (a frozen plain array or a frozen null-prototype
 * object with canonically ordered keys, exactly what `decodeCanonical` makes), registered in a module-private brand
 * table beside its canonical byte size, item count and height. Only this module can brand a node.
 *
 * `adoptSharedState` adopts a value as `decodeCanonical(encodeCanonical(value))` followed by the plain-data check would
 * produce it (the same value, or the same refusal), but copies only the nodes it has not adopted before: a branded
 * node is kept as it is and answers for its subtree from its cached sizes. The adopted tree is always a tree: a node
 * the result holds in two places (a new node, or a kept node, or a kept node inside another kept node) is copied for
 * each further place, as the clone would produce distinct objects.
 *
 * Only a value the codec round-trips stably can be held. A string or key that starts with U+FEFF is not one: the decoder
 * strips one leading U+FEFF per round trip, so the clone path's next input clone would differ from the held tree. Such
 * a value is never adopted: `adoptSharedState` returns undefined, and the caller takes the clone path's own steps for
 * that state (an unbranded clone), so the next call clones it again exactly as the clone path does.
 */

interface Metrics {
	readonly id: number;
	readonly minId: number;
	readonly bytes: number;
	readonly items: number;
	readonly height: number;
}

/** The frozen v1 codec's default limits, which every state clone decodes under. */
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_ITEMS = 1_000_000;
const MAX_DEPTH = 128;

let nextBrandId = 1;
const adopted = new WeakMap<object, Metrics>();
const PRIMITIVE: Metrics = Object.freeze({ id: 0, minId: 0, bytes: 1, items: 1, height: 0 });
const FLOAT: Metrics = Object.freeze({ id: 0, minId: 0, bytes: 9, items: 1, height: 0 });

/** Thrown for a value outside the plain-data canonical domain or its limits. */
class SharedStateRefusal extends TypeError {}
/** Internal: the value holds a U+FEFF-led string or key, which the codec does not round-trip stably. */
class NotStable extends Error {}

/**
 * Whether a value is a node this module adopted.
 * @param value - Any value.
 * @returns True for an adopted (frozen, branded) node.
 */
export function isAdoptedSharedState(value: unknown): boolean {
	return value !== null && typeof value === "object" && adopted.has(value);
}

function varUintWidth(value: number): number {
	let width = 1;
	for (let rest = value; rest >= 0x80; rest = Math.floor(rest / 0x80)) width++;
	return width;
}

function utf8Length(value: string): number {
	let length = value.length;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x80) continue;
		if (code < 0x800) length += 1;
		else if (code >= 0xd800 && code <= 0xdbff) {
			const next = value.charCodeAt(index + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) throw new SharedStateRefusal("string contains an unpaired surrogate");
			index++;
			length += 2;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new SharedStateRefusal("string contains an unpaired surrogate");
		} else length += 2;
	}
	return length;
}

function stringBytes(value: string): number {
	if (value.charCodeAt(0) === 0xfeff) throw new NotStable();
	const length = utf8Length(value);
	return 1 + varUintWidth(length) + length;
}

const KEY_BYTES = new Map<string, Uint8Array>();
const KEY_BYTES_LIMIT = 8192;
const encoder = new TextEncoder();

/**
 * A key's canonical encoding (string tag, LEB128 UTF-8 length, UTF-8), which orders an object's entries.
 * @param key - An object key.
 * @returns Its canonical encoding (cached).
 */
function keyBytes(key: string): Uint8Array {
	const cached = KEY_BYTES.get(key);
	if (cached !== undefined) return cached;
	const utf8 = encoder.encode(key);
	const header: number[] = [0x05];
	let rest = utf8.byteLength;
	while (rest >= 0x80) {
		header.push(rest % 0x80 | 0x80);
		rest = Math.floor(rest / 0x80);
	}
	header.push(rest);
	const bytes = new Uint8Array(header.length + utf8.byteLength);
	bytes.set(header, 0);
	bytes.set(utf8, header.length);
	if (KEY_BYTES.size >= KEY_BYTES_LIMIT) KEY_BYTES.clear();
	KEY_BYTES.set(key, bytes);
	return bytes;
}

function compareKeyBytes(left: Uint8Array, right: Uint8Array): number {
	const length = Math.min(left.byteLength, right.byteLength);
	for (let index = 0; index < length; index++) {
		const a = left[index] ?? 0;
		const b = right[index] ?? 0;
		if (a !== b) return a < b ? -1 : 1;
	}
	return left.byteLength - right.byteLength;
}

function isPlainContainerKind(value: object): boolean {
	return !(
		ArrayBuffer.isView(value) ||
		value instanceof ArrayBuffer ||
		value instanceof Map ||
		value instanceof Set ||
		value instanceof Date ||
		value instanceof RegExp
	);
}

interface Occurrence {
	readonly parent: Record<string, unknown> | unknown[];
	readonly key: string | number;
	readonly node: object;
	readonly metrics: Metrics;
}

interface Adoption {
	readonly active: Set<object>;
	readonly created: object[];
	readonly kept: Occurrence[];
	/** Work counter: nodes copied (new nodes plus copies of kept nodes held twice). */
	copied: number;
}

function adoptValue(
	value: unknown,
	depth: number,
	state: Adoption,
	parent: Occurrence["parent"] | undefined,
	key: string | number
): { value: unknown; metrics: Metrics } {
	if (depth > MAX_DEPTH) throw new SharedStateRefusal("canonical value exceeds maximum nesting depth");
	if (value === null || value === true || value === false) return { value, metrics: PRIMITIVE };
	if (typeof value === "string")
		return { value, metrics: { id: 0, minId: 0, bytes: stringBytes(value), items: 1, height: 0 } };
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new SharedStateRefusal("NaN and Infinity are outside the canonical domain");
		const normalized = value === 0 ? 0 : value;
		if (!Number.isInteger(normalized)) return { value: normalized, metrics: FLOAT };
		if (!Number.isSafeInteger(normalized))
			throw new SharedStateRefusal("integer must be within JavaScript's safe range");
		const zigZag = normalized >= 0 ? normalized * 2 : -normalized * 2 - 1;
		return { value: normalized, metrics: { id: 0, minId: 0, bytes: 1 + varUintWidth(zigZag), items: 1, height: 0 } };
	}
	if (typeof value !== "object") throw new SharedStateRefusal(`${typeof value} is outside the canonical domain`);
	const known = adopted.get(value);
	if (known !== undefined) {
		// Its deepest value lies `height` levels below it, where the clone's encoder would check the depth.
		if (depth + known.height > MAX_DEPTH) throw new SharedStateRefusal("canonical value exceeds maximum nesting depth");
		if (parent !== undefined) state.kept.push({ parent, key, node: value, metrics: known });
		return { value, metrics: known };
	}
	if (state.active.has(value)) throw new SharedStateRefusal("cyclic values are outside the canonical domain");
	if (!isPlainContainerKind(value)) throw new SharedStateRefusal("the shared-state profile holds plain data only");
	state.active.add(value);
	try {
		if (Array.isArray(value)) {
			const length = value.length;
			if (length > MAX_ITEMS) throw new SharedStateRefusal("array exceeds item limit");
			const copy: unknown[] = new Array<unknown>(length);
			let bytes = 1 + varUintWidth(length),
				items = 1 + length,
				height = 0,
				minId = Infinity;
			for (let index = 0; index < length; index++) {
				if (!Object.hasOwn(value, index))
					throw new SharedStateRefusal("sparse arrays are outside the canonical domain");
				const child = adoptValue(value[index], depth + 1, state, copy, index);
				copy[index] = child.value;
				bytes += child.metrics.bytes;
				items += child.metrics.items;
				if (child.metrics.height + 1 > height) height = child.metrics.height + 1;
				if (child.metrics.minId > 0 && child.metrics.minId < minId) minId = child.metrics.minId;
			}
			const id = nextBrandId++;
			const metrics: Metrics = { id, minId: minId < id ? minId : id, bytes, items, height };
			return { value: brand(copy, metrics, state), metrics };
		}
		const prototype: unknown = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) {
			throw new SharedStateRefusal("class instances require an explicit snapshot codec");
		}
		const entries: { key: string; bytes: Uint8Array; value: unknown }[] = [];
		for (const ownKey of Reflect.ownKeys(value)) {
			if (typeof ownKey !== "string") {
				throw new SharedStateRefusal("symbol keys are outside the canonical domain");
			}
			const descriptor = Reflect.getOwnPropertyDescriptor(value, ownKey);
			if (descriptor === undefined || !descriptor.enumerable) continue;
			if (!Object.hasOwn(descriptor, "value")) {
				throw new SharedStateRefusal(`accessor property ${ownKey} is outside the canonical domain`);
			}
			if (ownKey.charCodeAt(0) === 0xfeff) throw new NotStable();
			utf8Length(ownKey);
			entries.push({ key: ownKey, bytes: keyBytes(ownKey), value: descriptor.value as unknown });
		}
		if (entries.length > 1) {
			entries.sort((left, right) => compareKeyBytes(left.bytes, right.bytes));
		}
		const copy = Object.create(null) as Record<string, unknown>;
		let bytes = 1 + varUintWidth(entries.length),
			items = 1 + 2 * entries.length,
			height = 0,
			minId = Infinity;
		for (const entry of entries) {
			const child = adoptValue(entry.value, depth + 1, state, copy, entry.key);
			copy[entry.key] = child.value;
			bytes += entry.bytes.byteLength + child.metrics.bytes;
			items += 1 + child.metrics.items;
			if (child.metrics.height + 1 > height) height = child.metrics.height + 1;
			if (child.metrics.minId > 0 && child.metrics.minId < minId) minId = child.metrics.minId;
		}
		if (entries.length > 0 && height === 0) height = 1;
		const id = nextBrandId++;
		const metrics: Metrics = { id, minId: minId < id ? minId : id, bytes, items, height };
		return { value: brand(copy, metrics, state), metrics };
	} finally {
		state.active.delete(value);
	}
}

function brand<T extends object>(node: T, metrics: Metrics, state: Adoption): T {
	adopted.set(node, Object.freeze(metrics));
	state.created.push(node);
	state.copied++;
	return node;
}

/**
 * A fresh adopted copy of an adopted subtree (for a second place that holds it).
 * @param node - An adopted node.
 * @param state - The adoption in progress.
 * @returns The adopted copy.
 */
function copyAdopted(node: object, state: Adoption): object {
	const metrics = metricsOf(node);
	let minId = Infinity;
	if (Array.isArray(node)) {
		const copy = node.map((child: unknown) => {
			if (child !== null && typeof child === "object") {
				const cloned = copyAdopted(child, state);
				const childMin = metricsOf(cloned).minId;
				if (childMin < minId) minId = childMin;
				return cloned;
			}
			return child;
		});
		const id = nextBrandId++;
		return brand(
			copy,
			{ id, minId: minId < id ? minId : id, bytes: metrics.bytes, items: metrics.items, height: metrics.height },
			state
		);
	}
	const copy = Object.create(null) as Record<string, unknown>;
	for (const key of Object.keys(node)) {
		const child = (node as Record<string, unknown>)[key];
		if (child !== null && typeof child === "object") {
			const cloned = copyAdopted(child, state);
			const childMin = metricsOf(cloned).minId;
			if (childMin < minId) minId = childMin;
			copy[key] = cloned;
		} else {
			copy[key] = child;
		}
	}
	const id = nextBrandId++;
	return brand(
		copy,
		{ id, minId: minId < id ? minId : id, bytes: metrics.bytes, items: metrics.items, height: metrics.height },
		state
	);
}

/**
 * @param node - A node known to be adopted.
 * @returns Its adoption metrics.
 */
function metricsOf(node: object): Metrics {
	const metrics = adopted.get(node);
	if (metrics === undefined) throw new TypeError("shared state node is not adopted");
	return metrics;
}

function childrenOf(node: object): unknown[] {
	return Array.isArray(node) ? node : Object.values(node);
}

/**
 * Keeps the adopted result a tree: every kept node after its first place, and every kept node that lies inside another
 * kept node, is replaced by a copy. A kept node can only lie inside a taller one, and every node on the way down to it
 * is taller than it, so the search descends only into children taller than the shortest kept node.
 * @param state - The adoption in progress.
 */
function separateKept(state: Adoption): void {
	const kept = state.kept;
	const count = kept.length;
	if (count < 2) return;
	// Fast path for the common small-sibling case (e.g. persistent chunked lanes): every branded node has a strictly
	// unique monotonic `id` and every strict descendant `t` of `n` satisfies `n.minId <= t.id < n.id && t.height < n.height`.
	// When no two kept nodes share an id and no kept node's `[minId, id)` interval encloses another of smaller height,
	// all kept nodes are already disjoint siblings — skip all Set/array allocations and sorting.
	if (count <= 48) {
		let conflict = false;
		for (let i = 0; i < count; i += 1) {
			const mi = (kept[i] as Occurrence).metrics;
			const idi = mi.id;
			const minIdi = mi.minId;
			const hi = mi.height;
			for (let j = i + 1; j < count; j += 1) {
				const mj = (kept[j] as Occurrence).metrics;
				const idj = mj.id;
				if (idi === idj) {
					conflict = true;
					break;
				}
				if (
					(idj < idi && idj >= minIdi && mj.height < hi) ||
					(idi < idj && idi >= mj.minId && hi < mj.height)
				) {
					conflict = true;
					break;
				}
			}
			if (conflict) break;
		}
		if (!conflict) return;
	}
	const seen = new Set<object>();
	const seenEntries: { readonly node: object; readonly metrics: Metrics }[] = [];
	const replace = new Set<Occurrence>();
	const targets: { readonly id: number; readonly height: number }[] = [];
	let shortest = Infinity;
	for (const occurrence of state.kept) {
		if (seen.has(occurrence.node)) replace.add(occurrence);
		else {
			seen.add(occurrence.node);
			const m = occurrence.metrics;
			seenEntries.push({ node: occurrence.node, metrics: m });
			targets.push({ id: m.id, height: m.height });
			if (m.height < shortest) shortest = m.height;
		}
	}
	// Sound interval pruning: every strict descendant `t` of an immutable branded node `n` was branded strictly before
	// `n` and has strictly smaller height, so `n.minId <= t.id < n.id` and `t.height < n.height`. Sorting `targets` by
	// `id` lets us skip any kept subtree whose `[minId, id)` interval contains no target of smaller height in O(log K).
	targets.sort((left, right) => left.id - right.id);
	const mayContainTarget = (metrics: Metrics): boolean => {
		if (metrics.height <= shortest || metrics.minId >= metrics.id) return false;
		let lo = 0;
		let hi = targets.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if ((targets[mid] as { readonly id: number }).id < metrics.minId) lo = mid + 1;
			else hi = mid;
		}
		for (let pos = lo; pos < targets.length; pos += 1) {
			const target = targets[pos] as { readonly id: number; readonly height: number };
			if (target.id >= metrics.id) return false;
			if (target.height < metrics.height) return true;
		}
		return false;
	};
	const inside = new Set<object>();
	const search = (node: object): void => {
		for (const child of childrenOf(node)) {
			if (child === null || typeof child !== "object") continue;
			if (seen.has(child)) inside.add(child);
			const childMetrics = metricsOf(child);
			if (mayContainTarget(childMetrics)) search(child);
		}
	};
	for (const entry of seenEntries) {
		if (mayContainTarget(entry.metrics)) search(entry.node);
	}
	for (const occurrence of state.kept) if (inside.has(occurrence.node)) replace.add(occurrence);
	for (const occurrence of replace) {
		(occurrence.parent as Record<string | number, unknown>)[occurrence.key] = copyAdopted(occurrence.node, state);
	}
}

/**
 * Adopts a state (see the module comment). Throws a TypeError where the clone or the plain-data check would refuse.
 * @param value - The reducer's returned state, or a state to hold (genesis, a restored base).
 * @returns The adopted state and how many nodes were copied, or undefined when the value holds a string or key that
 *   starts with U+FEFF (not stable under the codec): the caller then takes the clone path's steps for it.
 */
export function adoptSharedState(value: unknown): { readonly state: unknown; readonly copied: number } | undefined {
	const state: Adoption = { active: new Set(), created: [], kept: [], copied: 0 };
	let result: { value: unknown; metrics: Metrics };
	try {
		result = adoptValue(value, 0, state, undefined, 0);
	} catch (error) {
		if (!(error instanceof NotStable)) throw error;
		// Nothing was frozen; the copies made so far are dropped. Their brands are unreachable from any held state.
		return undefined;
	}
	if (result.metrics.bytes > MAX_BYTES) throw new SharedStateRefusal("canonical value exceeds byte limit");
	if (result.metrics.items > MAX_ITEMS) throw new SharedStateRefusal("canonical value exceeds item limit");
	separateKept(state);
	for (const node of state.created) Object.freeze(node);
	return Object.freeze({ state: result.value, copied: state.copied });
}

/**
 * The clone path's plain-data check: a decoded clone holds only null, booleans, numbers, strings, arrays and
 * null-prototype objects. Throws a TypeError otherwise.
 * @param value - A value `decodeCanonical` produced.
 */
export function assertPlainDataState(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	if (!isPlainContainerKind(value)) throw new SharedStateRefusal("the shared-state profile holds plain data only");
	for (const child of childrenOf(value)) assertPlainDataState(child);
}

/**
 * Deep-freezes a plain-data value in place (the clone path's own clone).
 * @param value - A value that passed {@link assertPlainDataState}.
 * @returns The same value.
 */
export function deepFreezePlainData<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of childrenOf(value)) deepFreezePlainData(child);
		Object.freeze(value);
	}
	return value;
}
