// Pure deterministic canonical-input transition owner for the `v3-richtext-editor.v1` demo blueprint.
// Full YATA/RGA + Peritext projection and zero-tombstone epoch compaction execute deterministically
// via `@ts-drp/blueprints` (`v3-richtext.v1`) on top of these authenticated room operations.
function reject(message) {
	throw message;
}
function canonicalValue(value) {
	return value;
}
function isSafeInteger(value) {
	return typeof value === "number" && value % 1 === 0 && value >= -9007199254740991 && value <= 9007199254740991;
}
function isCanonicalBytes(value) {
	return value !== null && typeof value === "object" && typeof value.subarray === "function";
}
function isCanonicalArray(value) {
	if (value === null || typeof value !== "object" || isCanonicalBytes(value)) return false;
	let count = 0;
	for (const key in value) {
		if (key !== "" + count) return false;
		count += 1;
	}
	return count === value.length;
}
function exactKeys(value, keys) {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	let count = 0;
	for (const key in value) {
		if (!keys.includes(key)) return false;
		count += 1;
	}
	return count === keys.length;
}
function identitySet() {
	const values = [];
	return {
		has: (value) => values.includes(value),
		add: (value) => {
			values.push(value);
		},
	};
}
function compareText(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}
function validEditOp(value) {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	const action = value.action;
	return (
		action === "insert" ||
		action === "delete" ||
		action === "addMark" ||
		action === "removeMark" ||
		action === "replaceRange"
	);
}
function validBaseSnapshot(value) {
	if (value === null || typeof value !== "object" || isCanonicalArray(value) || isCanonicalBytes(value)) return false;
	return isSafeInteger(value.epoch) && value.epoch >= 0 && typeof value.text === "string" && isCanonicalArray(value.marks);
}
function rosterValue(value, creatorAuthor, creatorPeerId) {
	if (!isCanonicalArray(value) || value.length === 0) return undefined;
	const entries = [];
	const authors = identitySet();
	const peers = identitySet();
	const orders = identitySet();
	for (const member of value) {
		if (
			!exactKeys(member, ["author", "peerId", "order"]) ||
			typeof member.author !== "string" ||
			!/^[0-9a-f]{64}$/u.test(member.author) ||
			typeof member.peerId !== "string" ||
			member.peerId.length === 0 ||
			!isSafeInteger(member.order) ||
			member.order < 0 ||
			authors.has(member.author) ||
			peers.has(member.peerId) ||
			orders.has(member.order)
		)
			return undefined;
		authors.add(member.author);
		peers.add(member.peerId);
		orders.add(member.order);
		entries.push(canonicalValue({ author: member.author, peerId: member.peerId, order: member.order }));
	}
	entries.sort((left, right) => left.order - right.order);
	return entries[0].order === 0 && entries[0].author === creatorAuthor && entries[0].peerId === creatorPeerId
		? canonicalValue(entries)
		: undefined;
}
function applyRichTextEditor(state, operation, author) {
	if (
		!exactKeys(state, ["version", "creatorAuthor", "creatorPeerId", "roster", "baseEpoch", "base", "ops"]) ||
		state.version !== 1 ||
		typeof state.creatorAuthor !== "string" ||
		!/^[0-9a-f]{64}$/u.test(state.creatorAuthor) ||
		typeof state.creatorPeerId !== "string" ||
		state.creatorPeerId.length === 0 ||
		!isCanonicalArray(state.roster) ||
		!isSafeInteger(state.baseEpoch) ||
		state.baseEpoch < 0 ||
		!validBaseSnapshot(state.base) ||
		!isCanonicalArray(state.ops) ||
		operation === null ||
		typeof operation !== "object" ||
		isCanonicalArray(operation)
	) {
		reject("v3 richtext editor state is invalid");
	}
	const action = operation.action;
	if (action === "join" || action === "causalJoin" || action === "$drp.author-fence.v1") {
		return canonicalValue({ state, output: null });
	}
	if (action === "installRoster") {
		if (typeof author !== "string" || !/^[0-9a-f]{64}$/u.test(author)) {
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
					state.roster.some(
						(member, index) =>
							member.author !== roster[index].author ||
							member.peerId !== roster[index].peerId ||
							member.order !== roster[index].order
					)))
		) {
			reject("v3 richtext editor roster conflicts");
		}
		return canonicalValue({ state: canonicalValue({ ...state, roster }), output: operation });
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
		if (typeof author !== "string" || !/^[0-9a-f]{64}$/u.test(author)) {
			reject("v3 richtext rtEdit author is unavailable");
		}
		if (state.ops.some((existing) => existing.id === operation.id)) {
			return canonicalValue({ state, output: operation });
		}
		const ops = state.ops.concat([canonicalValue({ author, id: operation.id, op: operation.op })]);
		ops.sort((left, right) => compareText(left.id, right.id));
		return canonicalValue({ state: canonicalValue({ ...state, ops: canonicalValue(ops) }), output: operation });
	}
	if (action === "rtCompact") {
		if (
			!exactKeys(operation, ["action", "epoch", "base"]) ||
			!isSafeInteger(operation.epoch) ||
			operation.epoch < state.baseEpoch ||
			!validBaseSnapshot(operation.base)
		) {
			reject("v3 richtext rtCompact operation is invalid");
		}
		return canonicalValue({
			state: canonicalValue({
				...state,
				baseEpoch: operation.epoch,
				base: operation.base,
				ops: canonicalValue([]),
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
		const output = [];
		for (const entry of operation.batch.entries) {
			if (
				!exactKeys(entry, ["logicalTime", "operation"]) ||
				!isSafeInteger(entry.logicalTime) ||
				entry.logicalTime < 0 ||
				entry.logicalTime <= prior ||
				entry.operation === null ||
				typeof entry.operation !== "object" ||
				entry.operation.action !== "rtEdit"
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
		if (!exactKeys(operation, ["action", "record"]) || operation.record === null || typeof operation.record !== "object") {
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
function richtextEditorReducer(input) {
	return applyRichTextEditor(input.state, input.operation, input.executionContext?.author);
}
function applicationBatchReducer(input) {
	return richtextEditorReducer(input);
}
function causalJoinReducer(input) {
	return richtextEditorReducer(input);
}
function installRosterReducer(input) {
	return richtextEditorReducer(input);
}
function migrationActivationReducer(input) {
	return richtextEditorReducer(input);
}
function migrationRecordReducer(input) {
	return richtextEditorReducer(input);
}
function rtCompactReducer(input) {
	return richtextEditorReducer(input);
}
function rtEditReducer(input) {
	return richtextEditorReducer(input);
}
