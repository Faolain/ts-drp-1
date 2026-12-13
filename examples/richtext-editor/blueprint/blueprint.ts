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
function validCrdtAuthor(value: unknown, expectedAuthor?: string): value is string {
	if (typeof value !== "string") return false;
	const author = value.slice(0, 64);
	if (!validHex64(author) || (expectedAuthor !== undefined && author !== expectedAuthor)) return false;
	return value.length === 64 || (value[64] === "\u001f" && /^e(0|[1-9][0-9]*)$/u.test(value.slice(65)));
}
function keysSubsetOf(value: unknown, allowed: readonly string[]): value is BlueprintRecord {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	const record = value as BlueprintRecord;
	for (const key in record) {
		if (!allowed.includes(key)) return false;
	}
	return true;
}
function validItemId(value: unknown, allowBase: boolean, expectedAuthor?: string): boolean {
	return (
		isCanonicalArray(value) &&
		value.length === 2 &&
		typeof value[0] === "string" &&
		(allowBase
			? value[0].length === 0 || validCrdtAuthor(value[0], expectedAuthor)
			: validCrdtAuthor(value[0], expectedAuthor)) &&
		isSafeInteger(value[1]) &&
		value[1] >= 0
	);
}
function validDeleteTarget(value: unknown): boolean {
	if (!isCanonicalArray(value) || value.length !== 3) return false;
	const targetAuthor = value[0];
	const startSeq = value[1];
	const len = value[2];
	return (
		typeof targetAuthor === "string" &&
		(targetAuthor.length === 0 || validCrdtAuthor(targetAuthor)) &&
		isSafeInteger(startSeq) &&
		startSeq >= 0 &&
		isSafeInteger(len) &&
		len >= 1 &&
		startSeq <= 9007199254740991 - len
	);
}
function validTargetList(value: unknown, requireNonEmpty: boolean): boolean {
	if (!isCanonicalArray(value)) return false;
	if (requireNonEmpty && value.length === 0) return false;
	if (value.length > 4096) return false;
	for (const entry of value) {
		if (!validDeleteTarget(entry)) return false;
	}
	return true;
}
function validAnchor(value: unknown): boolean {
	if (!exactKeys(value, ["itemId", "side"])) return false;
	const side = value.side;
	if (side === "start" || side === "end") {
		return value.itemId === null;
	}
	if (side === "before" || side === "after") {
		return validItemId(value.itemId, true);
	}
	return false;
}
function validMarkType(value: unknown): boolean {
	return (
		value === "bold" ||
		value === "italic" ||
		value === "underline" ||
		value === "strike" ||
		value === "code" ||
		value === "link" ||
		value === "comment"
	);
}
function validMarkAttrs(value: unknown): boolean {
	if (value === undefined) return true;
	if (!keysSubsetOf(value, ["commentId", "href"])) return false;
	if ("href" in value && (typeof value.href !== "string" || value.href.length > 2048)) return false;
	if ("commentId" in value && (typeof value.commentId !== "string" || value.commentId.length > 256)) return false;
	return true;
}
function validExpand(value: unknown): boolean {
	return value === undefined || value === "after" || value === "before" || value === "both" || value === "none";
}
function validOpId(value: unknown, expectedAuthor?: string): value is OpIdTuple {
	return (
		isCanonicalArray(value) &&
		value.length === 3 &&
		isSafeInteger(value[0]) &&
		value[0] >= 0 &&
		validCrdtAuthor(value[1], expectedAuthor) &&
		isSafeInteger(value[2]) &&
		value[2] >= 0
	);
}
function storedOpAuthor(entry: StoredOp): string {
	return entry.op.opId[1].slice(0, 64);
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
function validInsertPayload(value: unknown, expectedCrdtAuthor: string): boolean {
	if (!exactKeys(value, ["itemId", "originLeft", "originRight", "text"])) return false;
	if (!validItemId(value.itemId, false)) return false;
	const itemId = value.itemId as readonly [string, number];
	if (itemId[0] !== expectedCrdtAuthor) return false;
	if (typeof value.text !== "string" || value.text.length === 0 || value.text.length > 65536) return false;
	if (itemId[1] > 9007199254740991 - value.text.length) return false;
	if (value.originLeft !== null && !validItemId(value.originLeft, true)) return false;
	if (value.originRight !== null && !validItemId(value.originRight, true)) return false;
	return true;
}
function validEditOp(value: unknown, author: string): value is EditOp {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	const record = value as BlueprintRecord;
	const action = record.action;
	if (!validOpId(record.opId, author)) return false;
	const opAuthor = record.opId[1];
	if (!isSafeInteger(record.sourceEpoch) || record.sourceEpoch < 0) return false;
	if (action === "insert") {
		if (
			!exactKeys(record, [
				"action",
				"fallbackOffset",
				"itemId",
				"opId",
				"originLeft",
				"originRight",
				"sourceEpoch",
				"text",
			])
		) {
			return false;
		}
		if (!isSafeInteger(record.fallbackOffset) || record.fallbackOffset < 0) return false;
		if (!validItemId(record.itemId, false, author)) return false;
		const itemId = record.itemId as readonly [string, number];
		if (itemId[0] !== opAuthor) return false;
		if (typeof record.text !== "string" || record.text.length === 0 || record.text.length > 65536) return false;
		if (itemId[1] > 9007199254740991 - record.text.length) return false;
		if (record.originLeft !== null && !validItemId(record.originLeft, true)) return false;
		if (record.originRight !== null && !validItemId(record.originRight, true)) return false;
		return true;
	}
	if (action === "delete") {
		if (!exactKeys(record, ["action", "fallbackEnd", "fallbackStart", "opId", "sourceEpoch", "targets"])) {
			return false;
		}
		return (
			isSafeInteger(record.fallbackStart) &&
			record.fallbackStart >= 0 &&
			isSafeInteger(record.fallbackEnd) &&
			record.fallbackEnd >= record.fallbackStart &&
			validTargetList(record.targets, true)
		);
	}
	if (action === "addMark" || action === "removeMark") {
		const allowed =
			action === "addMark"
				? [
						"action",
						"attrs",
						"coveredTargets",
						"end",
						"expand",
						"fallbackEnd",
						"fallbackStart",
						"markType",
						"opId",
						"sourceEpoch",
						"start",
					]
				: [
						"action",
						"attrs",
						"coveredTargets",
						"end",
						"fallbackEnd",
						"fallbackStart",
						"markType",
						"observedBoundaryDeletes",
						"opId",
						"sourceEpoch",
						"start",
					];
		if (!keysSubsetOf(record, allowed)) return false;
		if (
			!validMarkType(record.markType) ||
			!validAnchor(record.start) ||
			!validAnchor(record.end) ||
			!isSafeInteger(record.fallbackStart) ||
			record.fallbackStart < 0 ||
			!isSafeInteger(record.fallbackEnd) ||
			record.fallbackEnd < record.fallbackStart
		) {
			return false;
		}
		if ("attrs" in record && !validMarkAttrs(record.attrs)) return false;
		if (action === "addMark" && "expand" in record && !validExpand(record.expand)) return false;
		if ("coveredTargets" in record && !validTargetList(record.coveredTargets, false)) return false;
		if (
			action === "removeMark" &&
			"observedBoundaryDeletes" in record &&
			!validTargetList(record.observedBoundaryDeletes, false)
		) {
			return false;
		}
		return true;
	}
	if (action === "replaceRange") {
		if (
			!keysSubsetOf(record, [
				"action",
				"deleteTargets",
				"fallbackEnd",
				"fallbackStart",
				"insert",
				"opId",
				"sourceEpoch",
			])
		) {
			return false;
		}
		if (
			!isSafeInteger(record.fallbackStart) ||
			record.fallbackStart < 0 ||
			!isSafeInteger(record.fallbackEnd) ||
			record.fallbackEnd < record.fallbackStart ||
			!validTargetList(record.deleteTargets, false)
		) {
			return false;
		}
		const hasInsert = "insert" in record;
		if (hasInsert && !validInsertPayload(record.insert, opAuthor)) return false;
		const deleteTargets = record.deleteTargets as readonly unknown[];
		return deleteTargets.length > 0 || hasInsert;
	}
	return false;
}
function validCompactedMark(value: unknown, textLength: number, markCount: number): boolean {
	if (!keysSubsetOf(value, ["attrs", "end", "expand", "markType", "order", "start"])) return false;
	if (!("start" in value) || !("end" in value) || !("markType" in value)) return false;
	if (
		!isSafeInteger(value.start) ||
		value.start < 0 ||
		!isSafeInteger(value.end) ||
		value.end <= value.start ||
		value.end > textLength ||
		!validMarkType(value.markType)
	) {
		return false;
	}
	if ("attrs" in value && (value.attrs === undefined || !validMarkAttrs(value.attrs))) return false;
	if ("expand" in value && (value.expand === undefined || !validExpand(value.expand))) return false;
	if ("order" in value && (!isSafeInteger(value.order) || value.order < 0 || value.order > markCount)) return false;
	return true;
}
function validBoundaryMark(value: unknown, textLength: number): boolean {
	if (!keysSubsetOf(value, ["attrs", "markType", "pos", "remove"])) return false;
	if (!("pos" in value) || !("markType" in value)) return false;
	if (!isSafeInteger(value.pos) || value.pos < 0 || value.pos > textLength || !validMarkType(value.markType)) {
		return false;
	}
	if ("remove" in value && value.remove !== true) return false;
	if ("attrs" in value && (value.remove === true || value.attrs === undefined || !validMarkAttrs(value.attrs))) {
		return false;
	}
	return true;
}
function validPrevBaseRemap(value: unknown, epoch: number, textLength: number): boolean {
	if (epoch === 0) return false;
	if (!exactKeys(value, ["authors", "spans"])) return false;
	if (!isCanonicalArray(value.authors) || !isCanonicalArray(value.spans)) return false;
	const authors = value.authors;
	const spans = value.spans;
	for (const entry of authors) {
		if (typeof entry !== "string" || (entry.length !== 0 && !validCrdtAuthor(entry))) return false;
	}
	let prevNewEnd = 0;
	for (const span of spans) {
		if (!isCanonicalArray(span) || span.length !== 4) return false;
		const authorIdx = span[0];
		const oldStart = span[1];
		const newStart = span[2];
		const len = span[3];
		if (
			!isSafeInteger(authorIdx) ||
			authorIdx < 0 ||
			authorIdx >= authors.length ||
			!isSafeInteger(oldStart) ||
			oldStart < 0 ||
			!isSafeInteger(newStart) ||
			newStart < prevNewEnd ||
			newStart > textLength ||
			!isSafeInteger(len) ||
			len < 1 ||
			len > textLength - newStart
		) {
			return false;
		}
		prevNewEnd = newStart + len;
	}
	return true;
}
function validBaseSnapshot(value: unknown): value is BaseSnapshot {
	if (!keysSubsetOf(value, ["boundaryMarks", "epoch", "marks", "prevBaseRemap", "text"])) return false;
	if (!("epoch" in value) || !("text" in value) || !("marks" in value)) return false;
	if (
		!isSafeInteger(value.epoch) ||
		value.epoch < 0 ||
		typeof value.text !== "string" ||
		!isCanonicalArray(value.marks)
	) {
		return false;
	}
	const textLength = value.text.length;
	const marks = value.marks;
	for (const mark of marks) {
		if (!validCompactedMark(mark, textLength, marks.length)) return false;
	}
	if ("boundaryMarks" in value) {
		if (!isCanonicalArray(value.boundaryMarks) || value.boundaryMarks.length > (textLength + 1) * 7) return false;
		for (const bm of value.boundaryMarks) {
			if (!validBoundaryMark(bm, textLength)) return false;
		}
	}
	if ("prevBaseRemap" in value && !validPrevBaseRemap(value.prevBaseRemap, value.epoch, textLength)) {
		return false;
	}
	return true;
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
		if (!validHex64(author)) {
			reject("v3 richtext rtEdit author is unavailable");
		}
		if (
			!exactKeys(operation, ["action", "id", "op"]) ||
			typeof operation.id !== "string" ||
			operation.id.length === 0 ||
			operation.id.length > 128 ||
			operation.id.includes("\u001f") ||
			!validEditOp(operation.op, author)
		) {
			reject("v3 richtext rtEdit operation is invalid");
		}
		const opId = operation.id;
		const editOp = operation.op;
		if (
			state.ops.some(
				(existing) => existing.id === opId && existing.author === author && storedOpAuthor(existing) === author
			)
		) {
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
			operation.payload.base.epoch !== operation.epoch ||
			!isCanonicalArray(operation.payload.clearedIds)
		) {
			reject("v3 richtext rtCompact operation is invalid");
		}
		const clearedScoped = identitySet<string>();
		const clearedUnscoped = identitySet<string>();
		for (const id of operation.payload.clearedIds) {
			if (typeof id !== "string" || id.length === 0) reject("v3 richtext rtCompact clearedIds invalid");
			if (id.includes("\u001f")) {
				if (id.length <= 65 || id.length > 193 || id[64] !== "\u001f" || !validHex64(id.slice(0, 64))) {
					reject("v3 richtext rtCompact clearedIds invalid");
				}
				const suffix = id.slice(65);
				if (suffix.includes("\u001f")) {
					reject("v3 richtext rtCompact clearedIds invalid");
				}
				clearedScoped.add(id);
			} else {
				if (id.length > 128) reject("v3 richtext rtCompact clearedIds invalid");
				clearedUnscoped.add(id);
			}
		}
		const remainingOps: StoredOp[] = [];
		for (const entry of state.ops) {
			const scopedKey = storedOpAuthor(entry) + "\u001f" + entry.id;
			if (!clearedScoped.has(scopedKey) && !clearedUnscoped.has(entry.id)) {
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
