// The room owner supplies authenticated executionContext.author. Neither this
// reducer nor a stored sender field grants membership, Writer or import authority.
//
// Version 5, membership-aware shares (Track W2, the owner's "guarantee and borrow").
// The state keeps the most recent messages in application order, oldest first, within
// one window budget (capacity.windowBytes). Each share holder has a guarantee (an
// equal split of the budget among current holders, never below the allowance) and
// may borrow what others leave unused: the window keeps any messages up to the
// budget. When a message does not fit, a departed member's message leaves first
// (an author without a share row), oldest first; when there is none, the oldest
// message of an author above their guarantee. The native admission policy caps what
// a holder adds in one checkpoint at the allowance, which is at most every guarantee,
// so no message admitted in a checkpoint leaves the window before it is sealed. An
// admin's share update (capacityAllocation) installs new rows; the native policy
// accepts only the exact rows its pure formula gives for the checkpoint's ACL.
//
// Version 6 (row 183, owner decisions #30 and #32) keeps version 5's rules under the shared-state runtime profile:
// the state input is deep-frozen plain data on every path, so the reducer keeps the message objects it holds instead
// of copying every message on every operation.
//
// Its state (version 6) also carries the window's charges, so that an operation costs what it changes, not what the
// window holds (row 183 amendment, "delta, not history"): `charges.total` is the canonical bytes of every message
// record, and `charges.byHolder[i]` those of share row i's author (aligned with `capacity.allocations`). Each append,
// removal and share update moves them by its delta. The state the reducer receives is always one it returned, the
// room's authenticated genesis, or a digest-authenticated import (a snapshot's state digest binds its bytes, charges
// included), so it is not checked again: an operation checks only what it brings (its message, the new share rows, or
// an inherited state, which is an operation argument and keeps the full check, charges recomputed and compared).
// Charges are kept per share row, not per author: a departed member's bytes are the total less the rows' charges,
// which keeps the state within the same fixed ceiling (at most 16 rows) whatever the window holds. The share record
// is version 3: its window budget also reserves the charges at their widest.
function negativeZero(value) {
	return value === 0 && 1 / value === -Infinity;
}
function denseArray(value) {
	if (value === null || typeof value !== "object") return false;
	let count = 0;
	for (const key in value) {
		if (key !== "" + count) return false;
		count += 1;
	}
	return count === value.length;
}
function exactKeys(value, keys) {
	if (value === null || typeof value !== "object" || denseArray(value)) return false;
	let count = 0;
	for (const key in value) {
		if (!keys.includes(key)) return false;
		count += 1;
	}
	return count === keys.length;
}
function wholeNumber(value, maximum) {
	return typeof value === "number" && value % 1 === 0 && value >= 0 && value <= maximum;
}
// A text led by U+FEFF is refused: the canonical decoder strips one leading U+FEFF per round
// trip, so such a message's size would change under the charges carried for it (and the
// Chat projection's canonical capture refuses it anyway).
function captureMessage(value) {
	if (
		!exactKeys(value, ["author", "clientOperationId", "displayTimeMs", "text"]) ||
		typeof value.author !== "string" ||
		!/^[0-9a-f]{64}$/.test(value.author) ||
		typeof value.clientOperationId !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/.test(value.clientOperationId) ||
		!wholeNumber(value.displayTimeMs, 9007199254740991) ||
		typeof value.text !== "string" ||
		value.text.length === 0 ||
		value.text.charCodeAt(0) === 0xfeff
	)
		throw "invalid shipping chat message";
	if (!negativeZero(value.displayTimeMs)) return value;
	return {
		author: value.author,
		clientOperationId: value.clientOperationId,
		displayTimeMs: value.displayTimeMs === 0 ? 0 : value.displayTimeMs,
		text: value.text,
	};
}
// Bytes of an unsigned LEB128 varint (exact for every safe integer and twice one).
function varintBytes(value) {
	let bytes = 1;
	let rest = value;
	while (rest >= 128) {
		rest = Math.floor(rest / 128);
		bytes += 1;
	}
	return bytes;
}
// UTF-8 bytes of a string; an unpaired surrogate is refused, as the canonical codec does.
function utf8Bytes(text) {
	let bytes = 0;
	for (let index = 0; index < text.length; index += 1) {
		const unit = text.charCodeAt(index);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) throw "shipping chat text has an unpaired surrogate";
			bytes += 4;
			index += 1;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) throw "shipping chat text has an unpaired surrogate";
		else bytes += 3;
	}
	return bytes;
}
// Exact canonical bytes of one message record: the object tag and count (2), its four
// keys (48), the author string (66) and the three value tags (3) are 119 bytes; then
// each variable value's length varint and payload, and the display time's zigzag varint.
function recordBytes(message) {
	const id = utf8Bytes(message.clientOperationId);
	const text = utf8Bytes(message.text);
	return 119 + varintBytes(id) + id + varintBytes(message.displayTimeMs * 2) + varintBytes(text) + text;
}
// At most 16 share rows, sorted by author; every guarantee at least the allowance, and
// the guarantees together within the window budget. Version 3: the budget reserves the charges.
function captureCapacity(value) {
	if (
		!exactKeys(value, ["version", "basisObjectId", "allowanceBytes", "windowBytes", "allocations"]) ||
		value.version !== 3 ||
		typeof value.basisObjectId !== "string" ||
		value.basisObjectId.length === 0 ||
		value.basisObjectId.length > 1024 ||
		!wholeNumber(value.allowanceBytes, 32768) ||
		!wholeNumber(value.windowBytes, 32768) ||
		!denseArray(value.allocations) ||
		value.allocations.length > 16
	)
		throw "invalid chat shares";
	const allowanceBytes = value.allowanceBytes === 0 ? 0 : value.allowanceBytes;
	let canonical = !negativeZero(value.allowanceBytes) && !negativeZero(value.windowBytes);
	const allocations = [];
	let previous = "";
	let guaranteed = 0;
	for (const row of value.allocations) {
		if (
			!denseArray(row) ||
			row.length !== 3 ||
			typeof row[0] !== "string" ||
			!/^[0-9a-f]{64}$/.test(row[0]) ||
			row[0] <= previous ||
			!wholeNumber(row[1], 32768) ||
			row[1] < allowanceBytes ||
			!wholeNumber(row[2], 9007199254740991)
		)
			throw "invalid chat share row";
		previous = row[0];
		guaranteed += row[1];
		if (negativeZero(row[1]) || negativeZero(row[2])) canonical = false;
		allocations.push([row[0], row[1] === 0 ? 0 : row[1], row[2] === 0 ? 0 : row[2]]);
	}
	if (guaranteed > value.windowBytes) throw "chat shares exceed the window";
	if (canonical) return value;
	return {
		version: 3,
		basisObjectId: value.basisObjectId,
		allowanceBytes,
		windowBytes: value.windowBytes === 0 ? 0 : value.windowBytes,
		allocations,
	};
}
// The share row of an author, or -1 for an author without one (a departed member, or a
// Writer still waiting for a place).
function rowOf(capacity, author) {
	const rows = capacity.allocations;
	for (let index = 0; index < rows.length; index += 1) if (rows[index][0] === author) return index;
	return -1;
}
// The window's charges recomputed from its messages: every record's bytes, and each share
// row's author's bytes (a departed member's bytes count only in the total).
function windowCharges(messages, capacity) {
	const byHolder = [];
	for (let index = 0; index < capacity.allocations.length; index += 1) byHolder.push(0);
	let total = 0;
	for (const message of messages) {
		const bytes = recordBytes(message);
		total += bytes;
		const row = rowOf(capacity, message.author);
		if (row >= 0) byHolder[row] += bytes;
	}
	return { total, byHolder };
}
// The state an operation receives is one this reducer returned, the room's authenticated
// genesis, or a digest-authenticated import: it is not checked again, only its form.
function heldState(value) {
	if (!exactKeys(value, ["version", "messages", "capacity", "charges"]) || value.version !== 6)
		throw "invalid chat shares state";
	return value;
}
// A working copy of a held state: a new messages array and new charges; the message objects
// and the share record are kept.
function working(state) {
	return {
		messages: state.messages.slice(),
		capacity: state.capacity,
		total: state.charges.total,
		byHolder: state.charges.byHolder.slice(),
	};
}
function finished(work) {
	return {
		version: 6,
		messages: work.messages,
		capacity: work.capacity,
		charges: { total: work.total, byHolder: work.byHolder },
	};
}
// The reclaim rule: while the window is over its budget, a departed member's oldest message
// leaves (departed bytes are the total less the rows' charges); when there is none, the
// oldest message of a holder above its guarantee. One always exists while over budget,
// because the guarantees sum to at most the budget. Each removal moves the charges.
function reclaim(work) {
	const rows = work.capacity.allocations;
	while (work.total > work.capacity.windowBytes) {
		let held = 0;
		for (const bytes of work.byHolder) held += bytes;
		let index = -1;
		for (let at = 0; at < work.messages.length && index < 0; at += 1) {
			const row = rowOf(work.capacity, work.messages[at].author);
			if (work.total > held ? row < 0 : row >= 0 && work.byHolder[row] > rows[row][1]) index = at;
		}
		if (index < 0) throw "shipping chat window cannot fit";
		const removed = work.messages.splice(index, 1)[0];
		const bytes = recordBytes(removed);
		const row = rowOf(work.capacity, removed.author);
		work.total -= bytes;
		if (row >= 0) work.byHolder[row] -= bytes;
	}
}
// The full check of a state an operation brings (an inherited state): every message, unique
// identities, the share record, the budget, and its charges recomputed and compared.
function captureState(value) {
	if (
		!exactKeys(value, ["version", "messages", "capacity", "charges"]) ||
		value.version !== 6 ||
		!denseArray(value.messages) ||
		!exactKeys(value.charges, ["total", "byHolder"]) ||
		!denseArray(value.charges.byHolder)
	)
		throw "invalid chat shares state";
	const capacity = captureCapacity(value.capacity);
	const messages = [];
	const seen = {};
	for (const row of value.messages) {
		const message = captureMessage(row);
		const key = message.author + "\u0000" + message.clientOperationId;
		if (seen[key] === true) throw "shipping chat window identities repeat";
		seen[key] = true;
		messages.push(message);
	}
	const charges = windowCharges(messages, capacity);
	if (charges.total > capacity.windowBytes) throw "shipping chat window exceeds its budget";
	if (value.charges.total !== charges.total || value.charges.byHolder.length !== charges.byHolder.length)
		throw "shipping chat window charges differ";
	for (let index = 0; index < charges.byHolder.length; index += 1)
		if (value.charges.byHolder[index] !== charges.byHolder[index]) throw "shipping chat window charges differ";
	return { version: 6, messages, capacity, charges };
}
function capacityAllocationReducer(input) {
	const operation = input.operation;
	if (
		!exactKeys(operation, ["action", "capacity", "epoch", "aclDigest"]) ||
		operation.action !== "capacityAllocation" ||
		!wholeNumber(operation.epoch, 9007199254740991) ||
		typeof operation.aclDigest !== "string" ||
		!/^[0-9a-f]{64}$/.test(operation.aclDigest)
	)
		throw "invalid chat share update";
	const state = heldState(input.state);
	const capacity = captureCapacity(operation.capacity);
	if (capacity.basisObjectId !== state.capacity.basisObjectId) throw "chat share basis is immutable";
	if (capacity.allowanceBytes !== state.capacity.allowanceBytes) throw "chat share allowance is immutable";
	// The charges move to the new rows: a kept row keeps its author's bytes; a new row's author
	// has bytes in the window only when departed bytes exist, and then they are summed once.
	const work = working(state);
	let held = 0;
	for (const bytes of work.byHolder) held += bytes;
	const byHolder = [];
	for (const row of capacity.allocations) {
		const prior = rowOf(state.capacity, row[0]);
		const slot = byHolder.length;
		byHolder[slot] = prior >= 0 ? state.charges.byHolder[prior] : 0;
		if (prior < 0 && work.total > held)
			for (const message of work.messages) if (message.author === row[0]) byHolder[slot] += recordBytes(message);
	}
	work.capacity = capacity;
	work.byHolder = byHolder;
	// New rows can shrink the budget: reclaim applies, departed members first.
	reclaim(work);
	return { state: finished(work), output: null };
}
function migrationRecordReducer(input) {
	const operation = input.operation,
		record = operation.record;
	if (
		!exactKeys(operation, ["action", "record"]) ||
		operation.action !== "migrationRecord" ||
		record === null ||
		typeof record !== "object" ||
		record.version !== 2 ||
		record.kind !== "ts-drp-v3-room-migration-record" ||
		record.archivePolicy !== "retain-source" ||
		record.authorityKind !== "creator-ed25519-registered-vertex-v1" ||
		input.executionContext.author !== record.targetCreatorAuthor ||
		record.sourceCreatorAuthor !== record.targetCreatorAuthor ||
		record.targetEpoch !== 0
	)
		throw "invalid chat inherited state";
	const state = heldState(input.state);
	if (state.messages.length !== 0) throw "chat inherited state requires empty target prefix";
	// The inherited state is an operation argument, not a held state: it is checked in full.
	return { state: captureState(record.applicationState), output: null };
}
function migrationActivationReducer(input) {
	if (!exactKeys(input.operation, ["action", "decision"]) || input.operation.action !== "migrationActivation")
		throw "invalid chat migration activation";
	return { state: heldState(input.state), output: null };
}

function messageReducer(input) {
	const operation = input.operation,
		context = input.executionContext;
	if (
		!exactKeys(operation, ["action", "clientOperationId", "displayTimeMs", "text"]) ||
		operation.action !== "message" ||
		!exactKeys(context, ["author"])
	)
		throw "invalid shipping chat operation";
	const message = captureMessage({
		author: context.author,
		clientOperationId: operation.clientOperationId,
		displayTimeMs: operation.displayTimeMs,
		text: operation.text,
	});
	const state = heldState(input.state);
	let index = 0;
	for (const prior of state.messages) {
		if (prior.clientOperationId === message.clientOperationId && prior.author === message.author) {
			if (prior.displayTimeMs !== message.displayTimeMs || prior.text !== message.text)
				throw "shipping chat identity conflicts";
			// An exact retry refreshes its message: it becomes the newest. The charges stay.
			const refreshed = state.messages.slice();
			refreshed.splice(index, 1);
			refreshed.push(prior);
			return {
				output: message,
				state: { version: 6, messages: refreshed, capacity: state.capacity, charges: state.charges },
			};
		}
		index += 1;
	}
	const row = rowOf(state.capacity, message.author);
	if (row < 0) throw "shipping chat author has no share";
	const bytes = recordBytes(message);
	if (bytes > state.capacity.allowanceBytes) throw "shipping chat message exceeds the allowance";
	const work = working(state);
	work.messages.push(message);
	work.total += bytes;
	work.byHolder[row] += bytes;
	reclaim(work);
	return { output: message, state: finished(work) };
}
function applicationBatchReducer(input) {
	const operation = input.operation;
	if (
		!exactKeys(operation, ["action", "batch"]) ||
		operation.action !== "applicationBatch" ||
		!exactKeys(operation.batch, ["version", "entries"]) ||
		operation.batch.version !== 1 ||
		!denseArray(operation.batch.entries) ||
		operation.batch.entries.length < 2 ||
		operation.batch.entries.length > 16
	)
		throw "invalid shipping chat batch";
	let state = input.state,
		prior = -1;
	const output = [];
	for (const entry of operation.batch.entries) {
		if (
			!exactKeys(entry, ["logicalTime", "operation"]) ||
			!wholeNumber(entry.logicalTime, 9007199254740991) ||
			entry.logicalTime <= prior ||
			entry.operation === null ||
			typeof entry.operation !== "object"
		)
			throw "invalid shipping chat batch entry";
		prior = entry.logicalTime;
		// A batch carries messages and share updates (both batchable), in order.
		const child = { state, operation: entry.operation, executionContext: input.executionContext };
		const result =
			entry.operation.action === "capacityAllocation" ? capacityAllocationReducer(child) : messageReducer(child);
		state = result.state;
		output.push(result.output);
	}
	return { state, output };
}
function causalJoinReducer(input) {
	return { state: heldState(input.state), output: null };
}
function aclReducer(input) {
	return { state: heldState(input.state), output: input.operation };
}
