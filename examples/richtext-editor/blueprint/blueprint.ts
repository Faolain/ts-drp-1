// Pure deterministic canonical-input transition owner for the `v3-richtext-editor.v1` demo blueprint.
// Enforces:
// - Authenticated host authority (`hosts`) for `rtAuthorizeHost` and `rtCompact`
// - Causal Lamport `(lamport, author, seq, id)` ordering of stored `rtEdit` operations
// - Concurrent-edit preservation via `clearedIds` during `rtCompact`

type BlueprintRecord = Record<string, unknown>;
type RosterEntry = { readonly author: string; readonly peerId: string; readonly order: number };
type OpIdTuple = readonly [number, string, number];
type EditOp = BlueprintRecord & { readonly action: string; readonly opId: OpIdTuple };
type StoredOp = { readonly author: string; readonly id: string; readonly op: EditOp };
type BaseSnapshot = BlueprintRecord & {
	readonly epoch: number;
	readonly text: string;
	readonly marks: readonly unknown[];
};
type BlueprintState = {
	readonly version: number;
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly roster: readonly RosterEntry[];
	readonly hosts: readonly string[];
	readonly baseEpoch: number;
	readonly base: BaseSnapshot;
	readonly ops: readonly StoredOp[];
};
type ReducerResult = { readonly state: BlueprintState; readonly output: unknown };
type ReducerInput = {
	readonly state: unknown;
	readonly operation: unknown;
	readonly executionContext?: { readonly author?: unknown };
};

function reject(message: string): never {
	throw message;
}
function canonicalValue<T>(value: T): T {
	return value;
}
function isSafeInteger(value: unknown): value is number {
	return typeof value === "number" && value % 1 === 0 && value >= -9007199254740991 && value <= 9007199254740991;
}
function isCanonicalBytes(value: unknown): boolean {
	return value !== null && typeof value === "object" && typeof (value as BlueprintRecord).subarray === "function";
}
function isCanonicalArray(value: unknown): value is readonly unknown[] {
	if (value === null || typeof value !== "object" || isCanonicalBytes(value)) return false;
	const record = value as BlueprintRecord;
	let count = 0;
	for (const key in record) {
		if (key !== "" + count) return false;
		count += 1;
	}
	return count === record.length;
}
function exactKeys(value: unknown, keys: readonly string[]): value is BlueprintRecord {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	const record = value as BlueprintRecord;
	let count = 0;
	for (const key in record) {
		if (!keys.includes(key)) return false;
		count += 1;
	}
	return count === keys.length;
}
function identitySet<T>(): { has(value: T): boolean; add(value: T): void } {
	const values: T[] = [];
	return {
		has: (value: T): boolean => values.includes(value),
		add: (value: T): void => {
			values.push(value);
		},
	};
}
function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
function validHex64(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}
function validOpId(value: unknown): value is OpIdTuple {
	return (
		isCanonicalArray(value) &&
		value.length === 3 &&
		isSafeInteger(value[0]) &&
		value[0] >= 0 &&
		typeof value[1] === "string" &&
		value[1].length > 0 &&
		isSafeInteger(value[2]) &&
		value[2] >= 0
	);
}
function compareStoredOps(left: StoredOp, right: StoredOp): number {
	const a = left.op.opId;
	const b = right.op.opId;
	if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
	const authCmp = compareText(a[1], b[1]);
	if (authCmp !== 0) return authCmp;
	if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
	return compareText(left.id, right.id);
}
function validEditOp(value: unknown): value is EditOp {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	const record = value as BlueprintRecord;
	const action = record.action;
	if (
		action !== "insert" &&
		action !== "delete" &&
		action !== "addMark" &&
		action !== "removeMark" &&
		action !== "replaceRange"
	) {
		return false;
	}
	return validOpId(record.opId);
}
function validBaseSnapshot(value: unknown): value is BaseSnapshot {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	const record = value as BlueprintRecord;
	return (
		isSafeInteger(record.epoch) &&
		record.epoch >= 0 &&
		typeof record.text === "string" &&
		isCanonicalArray(record.marks)
	);
}
function rosterValue(value: unknown, creatorAuthor: string, creatorPeerId: string): readonly RosterEntry[] | undefined {
	if (!isCanonicalArray(value) || value.length === 0) return undefined;
	const entries: RosterEntry[] = [];
	const authors = identitySet<string>();
	const peers = identitySet<string>();
	const orders = identitySet<number>();
	for (const member of value) {
		if (
			!exactKeys(member, ["author", "peerId", "order"]) ||
			!validHex64(member.author) ||
			typeof member.peerId !== "string" ||
			member.peerId.length === 0 ||
			!isSafeInteger(member.order) ||
			member.order < 0 ||
			authors.has(member.author) ||
			peers.has(member.peerId) ||
			orders.has(member.order)
		) {
			return undefined;
		}
		authors.add(member.author);
		peers.add(member.peerId);
		orders.add(member.order);
		entries.push(canonicalValue({ author: member.author, peerId: member.peerId, order: member.order }));
	}
	entries.sort((left, right) => left.order - right.order);
	const first = entries[0];
	return first !== undefined && first.order === 0 && first.author === creatorAuthor && first.peerId === creatorPeerId
		? canonicalValue(entries)
		: undefined;
}
function isAuthorizedHost(state: BlueprintState, author: string): boolean {
	if (author === state.creatorAuthor) return true;
	for (const host of state.hosts) {
		if (host === author) return true;
	}
	return false;
}
function isBlueprintState(value: unknown): value is BlueprintState {
	return (
		exactKeys(value, ["version", "creatorAuthor", "creatorPeerId", "roster", "hosts", "baseEpoch", "base", "ops"]) &&
		value.version === 1 &&
		validHex64(value.creatorAuthor) &&
		typeof value.creatorPeerId === "string" &&
		value.creatorPeerId.length > 0 &&
		isCanonicalArray(value.roster) &&
		isCanonicalArray(value.hosts) &&
		isSafeInteger(value.baseEpoch) &&
		value.baseEpoch >= 0 &&
		validBaseSnapshot(value.base) &&
		isCanonicalArray(value.ops)
	);
}
function applyRichTextEditor(rawState: unknown, rawOperation: unknown, author: unknown): ReducerResult {
	if (
		!isBlueprintState(rawState) ||
		rawOperation === null ||
		typeof rawOperation !== "object" ||
		isCanonicalArray(rawOperation) ||
		isCanonicalBytes(rawOperation)
	) {
		reject("v3 richtext editor state is invalid");
	}
	const state = rawState;
	const operation = rawOperation as BlueprintRecord;
	const action = operation.action;
	if (action === "join" || action === "causalJoin" || action === "$drp.author-fence.v1") {
		return canonicalValue({ state, output: null });
	}
	if (action === "installRoster") {
		if (!validHex64(author)) {
			reject("v3 richtext editor execution context is unavailable");
		}
		if (author !== state.creatorAuthor) return canonicalValue({ state, output: operation });
		if (!exactKeys(operation, ["action", "roster"]) || !exactKeys(operation.roster, ["entries"])) {
			reject("v3 richtext editor roster conflicts");
		}
		const roster = rosterValue(operation.roster.entries, state.creatorAuthor, state.creatorPeerId);
		if (
			roster === undefined ||
			(state.roster.length !== 0 &&
				(state.roster.length !== roster.length ||
					state.roster.some((member, index) => {
						const next = roster[index];
						return (
							next === undefined ||
							member.author !== next.author ||
							member.peerId !== next.peerId ||
							member.order !== next.order
						);
					})))
		) {
			reject("v3 richtext editor roster conflicts");
		}
		const hosts = state.hosts.length === 0 ? canonicalValue([state.creatorAuthor]) : state.hosts;
		return canonicalValue({ state: canonicalValue({ ...state, roster, hosts }), output: operation });
	}
	if (action === "rtAuthorizeHost") {
		if (!validHex64(author) || !isAuthorizedHost(state, author)) {
			reject("v3 richtext rtAuthorizeHost requires active host authority");
		}
		if (!exactKeys(operation, ["action", "hostAuthor"]) || !validHex64(operation.hostAuthor)) {
			reject("v3 richtext rtAuthorizeHost operation is invalid");
		}
		const hostAuthor = operation.hostAuthor;
		const inRoster = state.roster.some((member) => member.author === hostAuthor);
		if (!inRoster && hostAuthor !== state.creatorAuthor) {
			reject("v3 richtext rtAuthorizeHost target is not in roster");
		}
		if (isAuthorizedHost(state, hostAuthor)) {
			return canonicalValue({ state, output: operation });
		}
		const nextHosts = state.hosts.concat([hostAuthor]);
		nextHosts.sort(compareText);
		return canonicalValue({ state: canonicalValue({ ...state, hosts: canonicalValue(nextHosts) }), output: operation });
	}
	if (action === "rtEdit") {
		if (
			!exactKeys(operation, ["action", "id", "op"]) ||
			typeof operation.id !== "string" ||
			operation.id.length === 0 ||
			operation.id.length > 128 ||
			!validEditOp(operation.op)
		) {
			reject("v3 richtext rtEdit operation is invalid");
		}
		if (!validHex64(author)) {
			reject("v3 richtext rtEdit author is unavailable");
		}
		const opId = operation.id;
		const editOp = operation.op;
		if (state.ops.some((existing) => existing.id === opId)) {
			return canonicalValue({ state, output: operation });
		}
		const ops = state.ops.concat([canonicalValue({ author, id: opId, op: editOp })]);
		ops.sort(compareStoredOps);
		return canonicalValue({ state: canonicalValue({ ...state, ops: canonicalValue(ops) }), output: operation });
	}
	if (action === "rtCompact") {
		if (!validHex64(author) || !isAuthorizedHost(state, author)) {
			reject("v3 richtext rtCompact requires active host authority");
		}
		if (
			!exactKeys(operation, ["action", "epoch", "payload"]) ||
			!isSafeInteger(operation.epoch) ||
			operation.epoch < state.baseEpoch ||
			!exactKeys(operation.payload, ["base", "clearedIds"]) ||
			!validBaseSnapshot(operation.payload.base) ||
			!isCanonicalArray(operation.payload.clearedIds)
		) {
			reject("v3 richtext rtCompact operation is invalid");
		}
		const cleared = identitySet<string>();
		for (const id of operation.payload.clearedIds) {
			if (typeof id !== "string" || id.length === 0) reject("v3 richtext rtCompact clearedIds invalid");
			cleared.add(id);
		}
		const remainingOps: StoredOp[] = [];
		for (const entry of state.ops) {
			if (!cleared.has(entry.id)) {
				remainingOps.push(entry);
			}
		}
		return canonicalValue({
			state: canonicalValue({
				...state,
				baseEpoch: operation.epoch,
				base: operation.payload.base,
				ops: canonicalValue(remainingOps),
			}),
			output: operation,
		});
	}
	if (action === "applicationBatch") {
		if (
			!exactKeys(operation, ["action", "batch"]) ||
			!exactKeys(operation.batch, ["entries", "version"]) ||
			operation.batch.version !== 1 ||
			!isCanonicalArray(operation.batch.entries) ||
			operation.batch.entries.length < 2 ||
			operation.batch.entries.length > 16
		) {
			reject("invalid richtext application batch");
		}
		let prior = -1;
		let next = state;
		const output: unknown[] = [];
		for (const entry of operation.batch.entries) {
			if (
				!exactKeys(entry, ["logicalTime", "operation"]) ||
				!isSafeInteger(entry.logicalTime) ||
				entry.logicalTime < 0 ||
				entry.logicalTime <= prior ||
				entry.operation === null ||
				typeof entry.operation !== "object" ||
				isCanonicalArray(entry.operation) ||
				(entry.operation as BlueprintRecord).action !== "rtEdit"
			) {
				reject("invalid richtext application batch entry");
			}
			prior = entry.logicalTime;
			const result = applyRichTextEditor(next, entry.operation, author);
			next = result.state;
			output.push(result.output);
		}
		return canonicalValue({ state: next, output: canonicalValue(output) });
	}
	if (action === "migrationRecord") {
		if (
			!exactKeys(operation, ["action", "record"]) ||
			operation.record === null ||
			typeof operation.record !== "object"
		) {
			reject("invalid migration record");
		}
		return canonicalValue({ state, output: null });
	}
	if (action === "migrationActivation") {
		if (
			!exactKeys(operation, ["action", "decision"]) ||
			operation.decision === null ||
			typeof operation.decision !== "object" ||
			isCanonicalArray(operation.decision)
		) {
			reject("invalid migration activation");
		}
		return canonicalValue({ state, output: null });
	}
	reject("v3 richtext editor operation is invalid");
}
function richtextEditorReducer(input: ReducerInput): ReducerResult {
	return applyRichTextEditor(input.state, input.operation, input.executionContext?.author);
}
function applicationBatch_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function causalJoin_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function installRoster_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function migrationActivation_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function migrationRecord_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function rtAuthorizeHost_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function rtCompact_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
function rtEdit_reducer(input: ReducerInput): ReducerResult {
	return richtextEditorReducer(input);
}
