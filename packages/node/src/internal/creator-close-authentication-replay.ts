import { compareBytes } from "@ts-drp/canonical";

/**
 * One close's authentication replay (Track 49 seal source reuse).
 *
 * A seal acquires its recovery/promotion source, releases it before the membership
 * write ("no authority survives the write boundary"), then acquires it again from
 * scratch. The second acquisition re-reads every native row and re-runs every native,
 * exclusion, state, currency and floor check; it also re-runs the same deterministic
 * signature and closure authentication over byte-identical inputs.
 *
 * This owner lets the later acquisition of the SAME close take the earlier one's result
 * for one of those pure openers only when the opener's whole input is identical:
 * every byte compared against a private copy, every string and number equal, every
 * nominal capability input the same genuine object. A changed byte, a different
 * capability or a different shape is a miss and the opener runs again. Nothing else
 * is remembered: no native view, reader, hold, floor, census or currency verdict.
 *
 * Results are handed out per occurrence: the i-th call with input K in a later
 * acquisition receives the result of the i-th call with input K in the earlier one,
 * so every identity relation between results and inputs inside an acquisition is the
 * one the original openers produced. A replayed result is handed out as a fresh copy
 * (bytes copied, records rebuilt and frozen exactly where the original was); only genuine
 * write-once capabilities are shared, by identity. A result holding anything else is
 * never replayed: that opener runs again.
 *
 * An input this owner cannot compare exactly (a function, an accessor, a class instance:
 * e.g. a charging custody) is never answered: that opener runs. Pure openers it calls may
 * still be answered on their own exact inputs; any capability the fresh run returns is a
 * new object, so every later input built from it misses.
 *
 * Lifetime: created by one close, given to every acquisition that close makes, and
 * dropped when the close ends. A failed or aborted acquisition discards everything
 * remembered so far.
 */

/** One exact input token; compared by kind: bytes by content, scalars by value, nominal by identity. */
type Token =
	| Readonly<{ kind: "bytes"; value: Uint8Array }>
	| Readonly<{ kind: "scalar"; value: string | number | boolean | null | undefined }>
	| Readonly<{ kind: "nominal"; value: object }>
	| Readonly<{ kind: "open"; keys: string }>
	| Readonly<{ kind: "array"; length: number }>;

/** Classifies a genuine nominal capability (compared and shared by identity); everything else is data. */
export type NominalInput = (value: object) => boolean;

/** Bounds on what one close may retain (inputs and their private copies). */
export const CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS = Object.freeze({
	maxRecords: 256,
	maxRetainedBytes: 16 * 1024 * 1024,
	maxDepth: 12,
	maxTokens: 65_536,
});

const UNREPLAYABLE = Symbol("unreplayable");

type ReplayFunction = (...args: never[]) => unknown;

interface ReplayRecord {
	readonly name: string;
	readonly fn: ReplayFunction;
	readonly key: readonly Token[];
	/** A private copy of the result, or UNREPLAYABLE when it holds anything but data and nominal capabilities. */
	readonly result: unknown;
	used: boolean;
}

/**
 * A copy of plain data: fresh arrays and records (frozen exactly where the original was), copied
 * bytes, genuine nominal capabilities shared by identity; UNREPLAYABLE for anything else.
 */
function copyResult(value: unknown, nominal: NominalInput, depth = 0): unknown {
	if (depth > CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxDepth) return UNREPLAYABLE;
	if (
		value === null ||
		value === undefined ||
		typeof value === "string" ||
		typeof value === "boolean" ||
		typeof value === "number"
	)
		return value;
	if (typeof value !== "object") return UNREPLAYABLE;
	if (value instanceof Uint8Array)
		return Object.getPrototypeOf(value) === Uint8Array.prototype && value.buffer instanceof ArrayBuffer
			? Uint8Array.from(value)
			: UNREPLAYABLE;
	if (nominal(value)) return value;
	const prototype = Object.getPrototypeOf(value);
	if (Array.isArray(value)) {
		if (prototype !== Array.prototype) return UNREPLAYABLE;
		const out: unknown[] = [];
		for (let index = 0; index < value.length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(value, index);
			if (descriptor === undefined || !("value" in descriptor)) return UNREPLAYABLE;
			const item = copyResult(descriptor.value, nominal, depth + 1);
			if (item === UNREPLAYABLE) return UNREPLAYABLE;
			out.push(item);
		}
		if (Object.getOwnPropertyNames(value).length !== value.length + 1) return UNREPLAYABLE;
		return Object.isFrozen(value) ? Object.freeze(out) : out;
	}
	if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(value).length !== 0)
		return UNREPLAYABLE;
	const out: Record<string, unknown> = prototype === null ? (Object.create(null) as Record<string, unknown>) : {};
	for (const key of Object.getOwnPropertyNames(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor === undefined || !("value" in descriptor) || !descriptor.enumerable) return UNREPLAYABLE;
		const item = copyResult(descriptor.value, nominal, depth + 1);
		if (item === UNREPLAYABLE) return UNREPLAYABLE;
		out[key] = item;
	}
	return Object.isFrozen(value) ? Object.freeze(out) : out;
}

/** Exact token list of an opener input, or undefined when it holds anything but plain data and nominal inputs. */
function inputTokens(
	value: unknown,
	nominal: NominalInput,
	copyBytes = true
): { tokens: Token[]; bytes: number } | undefined {
	const tokens: Token[] = [];
	let bytes = 0;
	const walk = (item: unknown, depth: number): boolean => {
		if (
			tokens.length >= CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxTokens ||
			depth > CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxDepth
		)
			return false;
		if (item === null || item === undefined || typeof item === "string" || typeof item === "boolean") {
			tokens.push({ kind: "scalar", value: item });
			return true;
		}
		if (typeof item === "number") {
			if (!Number.isFinite(item)) return false;
			tokens.push({ kind: "scalar", value: item });
			return true;
		}
		if (typeof item !== "object") return false;
		if (item instanceof Uint8Array) {
			if (Object.getPrototypeOf(item) !== Uint8Array.prototype || !(item.buffer instanceof ArrayBuffer)) return false;
			bytes += item.byteLength;
			tokens.push({ kind: "bytes", value: copyBytes ? Uint8Array.from(item) : item });
			return true;
		}
		if (nominal(item)) {
			tokens.push({ kind: "nominal", value: item });
			return true;
		}
		if (Array.isArray(item)) {
			if (Object.getPrototypeOf(item) !== Array.prototype) return false;
			tokens.push({ kind: "array", length: item.length });
			for (let index = 0; index < item.length; index++) {
				const descriptor = Object.getOwnPropertyDescriptor(item, index);
				if (descriptor === undefined || !("value" in descriptor) || !walk(descriptor.value, depth + 1)) return false;
			}
			return true;
		}
		const prototype = Object.getPrototypeOf(item);
		if (prototype !== Object.prototype && prototype !== null) return false;
		if (Object.getOwnPropertySymbols(item).length !== 0) return false;
		const keys = Object.keys(item).sort();
		if (keys.length !== Object.getOwnPropertyNames(item).length) return false;
		tokens.push({ kind: "open", keys: JSON.stringify(keys) });
		for (const key of keys) {
			const descriptor = Object.getOwnPropertyDescriptor(item, key);
			if (descriptor === undefined || !("value" in descriptor) || !walk(descriptor.value, depth + 1)) return false;
		}
		return true;
	};
	return walk(value, 0) ? { tokens, bytes } : undefined;
}

function sameTokens(left: readonly Token[], right: readonly Token[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const a = left[index],
			b = right[index];
		if (a.kind !== b.kind) return false;
		switch (a.kind) {
			case "bytes":
				if (compareBytes(a.value, (b as typeof a).value) !== 0) return false;
				break;
			case "scalar":
				if (!Object.is(a.value, (b as typeof a).value)) return false;
				break;
			case "nominal":
				if (a.value !== (b as typeof a).value) return false;
				break;
			case "open":
				if (a.keys !== (b as typeof a).keys) return false;
				break;
			case "array":
				if (a.length !== (b as typeof a).length) return false;
				break;
		}
	}
	return true;
}

/** One acquisition's view of the close's replay. */
export interface CreatorAcquisitionAuthentication {
	/**
	 * Runs the pure opener on `args`, or hands out the earlier acquisition's result for the same
	 * occurrence of the same opener on an identical input.
	 * @param name - The opener's name (part of the key).
	 * @param open - The original opener; it must read nothing but its arguments.
	 * @param args - Its arguments.
	 * @returns The opener's result for exactly these arguments.
	 */
	open<A extends readonly unknown[], R>(name: string, open: (...args: A) => R, ...args: A): R;
	/** Ends this acquisition: a success becomes what the next acquisition may replay; a failure discards everything. */
	end(succeeded: boolean): void;
}

/** The close-scoped owner. */
export interface CreatorCloseAuthenticationReplay {
	/**
	 * Starts one acquisition of this close.
	 * @param lane - The acquisition's purpose and target (e.g. "recovery:4"); only an earlier
	 * successful acquisition of the same lane is replayed.
	 */
	begin(lane: string): CreatorAcquisitionAuthentication;
	/** Ends the close: nothing is retained or replayed afterwards. */
	dispose(): void;
}

const PASS_THROUGH: CreatorAcquisitionAuthentication = Object.freeze({
	open<A extends readonly unknown[], R>(_name: string, open: (...args: A) => R, ...args: A): R {
		return open(...args);
	},
	end(): void {},
});

function detachTokenBytes(tokens: readonly Token[]): readonly Token[] {
	return tokens.map((token) =>
		token.kind === "bytes" ? { kind: "bytes", value: Uint8Array.from(token.value) } : token
	);
}

/** Private map from active close replay owners to their recorded lane buckets (rows 313-316). */
const closeReplayBuckets = new WeakMap<CreatorCloseAuthenticationReplay, Map<string, ReplayRecord[]>>();

/**
 * Creates one close's authentication replay.
 * @param nominal - Genuine write-once capabilities the openers take and return (trusts, checkpoint
 * points/attachments, role transfers): compared and shared by identity, never copied.
 * @returns The owner; the close disposes it when it ends.
 */
export function createCreatorCloseAuthenticationReplay(nominal: NominalInput): CreatorCloseAuthenticationReplay {
	let disposed = false;
	let active = false;
	const references = new Map<string, ReplayRecord[]>();
	const owner = Object.freeze({
		begin(lane: string): CreatorAcquisitionAuthentication {
			// One acquisition at a time; anything overlapping runs every opener itself.
			if (disposed || active) return PASS_THROUGH;
			active = true;
			const earlier = references.get(lane);
			references.delete(lane);
			const records: ReplayRecord[] = [];
			let retainedBytes = 0;
			let replaying = earlier !== undefined;
			let recording = true;
			let ended = false;
			const session: CreatorAcquisitionAuthentication = {
				open<A extends readonly unknown[], R>(name: string, open: (...args: A) => R, ...args: A): R {
					if (ended || disposed) return open(...args);
					const input = inputTokens(args, nominal, false);
					// An input this owner cannot compare exactly: never answered, never recorded.
					if (input === undefined) return open(...args);
					if (replaying && earlier !== undefined) {
						const hit = earlier.find(
							(record) => !record.used && record.name === name && sameTokens(record.key, input.tokens)
						);
						if (hit !== undefined) {
							hit.used = true;
							if (hit.result !== UNREPLAYABLE) {
								if (recording) records.push({ name, fn: hit.fn, key: hit.key, result: hit.result, used: false });
								return copyResult(hit.result, nominal) as R;
							}
						}
					}
					let result: R;
					try {
						result = open(...args);
					} catch (error) {
						replaying = false;
						recording = false;
						throw error;
					}
					if (recording) {
						if (
							records.length >= CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxRecords ||
							retainedBytes + input.bytes > CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxRetainedBytes
						)
							recording = false;
						else {
							retainedBytes += input.bytes;
							records.push({
								name,
								fn: open as (...args: never[]) => unknown,
								key: detachTokenBytes(input.tokens),
								result: copyResult(result, nominal),
								used: false,
							});
						}
					}
					return result;
				},
				end(succeeded: boolean): void {
					if (ended) return;
					ended = true;
					active = false;
					if (succeeded && recording && !disposed) references.set(lane, records);
					else if (!succeeded) references.clear();
				},
			};
			return Object.freeze(session);
		},
		dispose(): void {
			disposed = true;
			references.clear();
		},
	});
	closeReplayBuckets.set(owner, references);
	return owner;
}

/**
 * Single-use pure-opener authentication replay for the immediate post-adoption fence quote
 * (rows 313-316), optionally seeded with pure opener records from the just-completed predecessor
 * close. Answers only exact-byte / exact-nominal matches for pure deterministic openers (never
 * native views, readers, holds, floors, census, or currency verdicts), deduplicating both across
 * the predecessor close and within the single fence acquisition. Caller must call dispose() as
 * soon as the single fence acquisition completes or fails.
 * @param nominal - Genuine write-once capabilities compared/shared by identity.
 * @param seed - Optional active predecessor close replay captured before it is disposed.
 * @returns Single-use replay owner for one adoption fence acquisition.
 */
export function createCreatorAdoptionFenceAuthenticationReplay(
	nominal: NominalInput,
	seed?: CreatorCloseAuthenticationReplay
): CreatorCloseAuthenticationReplay {
	let disposed = false;
	let used = false;
	// Key by the actual pure opener function reference (not caller label strings such as
	// "verified-branch-checkpoint-trust" vs "checkpoint-trust" vs "readback-checkpoint-trust")
	// so every call to the exact same pure verifier on exact-byte identical inputs hits in O(1).
	const byFn = new Map<(...args: never[]) => unknown, { readonly key: readonly Token[]; readonly result: unknown }[]>();
	let retainedRecords = 0;
	let retainedBytes = 0;
	const recordBytes = (tokens: readonly Token[]): number => {
		let sum = 0;
		for (const token of tokens) if (token.kind === "bytes") sum += token.value.byteLength;
		return sum;
	};
	const addEntry = (fn: (...args: never[]) => unknown, key: readonly Token[], result: unknown, bytes: number): void => {
		if (result === UNREPLAYABLE) return;
		if (
			retainedRecords >= CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxRecords ||
			retainedBytes + bytes > CREATOR_CLOSE_AUTHENTICATION_REPLAY_LIMITS.maxRetainedBytes
		)
			return;
		let bucket = byFn.get(fn);
		if (bucket === undefined) {
			bucket = [];
			byFn.set(fn, bucket);
		} else if (bucket.some((entry) => sameTokens(entry.key, key))) return;
		retainedRecords++;
		retainedBytes += bytes;
		bucket.push({ key, result });
	};
	if (seed !== undefined) {
		const buckets = closeReplayBuckets.get(seed);
		if (buckets !== undefined) {
			for (const list of buckets.values()) {
				for (const entry of list) {
					if (entry.result === UNREPLAYABLE || entry.name === "recovery-readback-job") continue;
					addEntry(entry.fn, entry.key, entry.result, recordBytes(entry.key));
				}
			}
		}
	}
	return Object.freeze({
		begin(_lane: string): CreatorAcquisitionAuthentication {
			if (disposed || used) return PASS_THROUGH;
			used = true;
			let ended = false;
			const session: CreatorAcquisitionAuthentication = {
				open<A extends readonly unknown[], R>(name: string, open: (...args: A) => R, ...args: A): R {
					// recovery-readback-job wraps the whole snapshot/chunk mega-input for a brand-new epoch;
					// let it pass through so its inner pure openers (checkpoint/successor/pin/source trust)
					// hit byFn without paying tokenization/copy overhead on the outer snapshot buffers.
					if (ended || disposed || name === "recovery-readback-job") return open(...args);
					const input = inputTokens(args, nominal, false);
					if (input === undefined) return open(...args);
					const fn = open as (...args: never[]) => unknown;
					const bucket = byFn.get(fn);
					if (bucket !== undefined) {
						for (let index = 0; index < bucket.length; index++) {
							const hit = bucket[index];
							if (sameTokens(hit.key, input.tokens)) return copyResult(hit.result, nominal) as R;
						}
					}
					let result: R;
					try {
						result = open(...args);
					} catch (error) {
						ended = true;
						byFn.clear();
						throw error;
					}
					const copied = copyResult(result, nominal);
					if (copied !== UNREPLAYABLE) addEntry(fn, detachTokenBytes(input.tokens), copied, input.bytes);
					return result;
				},
				end(_succeeded: boolean): void {
					if (ended) return;
					ended = true;
					disposed = true;
					byFn.clear();
				},
			};
			return Object.freeze(session);
		},
		dispose(): void {
			disposed = true;
			byFn.clear();
		},
	});
}
