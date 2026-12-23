type Message = { clientOperationId: string; text: string; author: string; displayTimeMs: number };
type Capacity = {
	version: 4;
	basisObjectId: string;
	allocations: [string, number, number][];
	allowanceBytes: number;
	windowBytes: number;
};
type MessageRow = [id: string, displayTimeMs: number, text: string, seq: number];
type Lane = [author: string, charge: number, chunks: MessageRow[][], index: number[][]];
type ChatState = { version: 7; capacity: Capacity; charges: { total: number }; lanes: Lane[]; seq: number };
type ChatResult<Output> = { state: ChatState; output: Output };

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
// message of an author above their guarantee.
//
// Version 7 supports 64 holders and
// keeps version 5's exact product semantics under the shared-state runtime profile
// using per-author chunked lanes so per-move work does not grow with the window:
//
//   state = { version: 7, capacity, charges: { total }, lanes, seq }
//   lane  = [author, charge, rows, index]     (lanes sorted strictly by author; non-empty only)
//   rows  = [chunk, ...]                      (1..16 rows per chunk, oldest first; no two adjacent chunks both < 8)
//   row   = [clientOperationId, displayTimeMs, text, seq]   (author hoisted onto lane)
//   index = [bucket x 8]                      (sorted ascending 32-bit FNV-1a hashes of clientOperationIds)
//
// Locked owner byte-budget condition: every row is charged its exact flat canonical record
// byte length (including the hoisted 64-byte author field and key). Above 72 lanes,
// reclaim departed messages to bound canonical item count even under membership churn.
const CHUNK_MAX = 16;
const CHUNK_MIN = 8;
const BUCKET_COUNT = 8;
const MAX_SAFE = 9007199254740991;

function negativeZero(value): boolean {
	return value === 0 && 1 / value === -Infinity;
}
function denseArray(value): boolean {
	if (value === null || typeof value !== "object") return false;
	let count = 0;
	for (const key in value) {
		if (key !== "" + count) return false;
		count += 1;
	}
	return count === value.length;
}
function exactKeys(value, keys): boolean {
	if (value === null || typeof value !== "object" || denseArray(value)) return false;
	let count = 0;
	for (const key in value) {
		if (!keys.includes(key)) return false;
		count += 1;
	}
	return count === keys.length;
}
function wholeNumber(value, maximum): boolean {
	return typeof value === "number" && value % 1 === 0 && value >= 0 && value <= maximum;
}
function hashId(id): number {
	let hash = 2166136261;
	for (let index = 0; index < id.length; index += 1) {
		hash ^= id.charCodeAt(index);
		hash = Math.imul(hash, 16777619) >>> 0;
	}
	return hash;
}
// A text led by U+FEFF is refused: the canonical decoder strips one leading U+FEFF per round
// trip, so such a message's size would change under the charges carried for it.
function captureMessage(value): Message {
	if (
		!exactKeys(value, ["author", "clientOperationId", "displayTimeMs", "text"]) ||
		typeof value.author !== "string" ||
		!/^[0-9a-f]{64}$/.test(value.author) ||
		typeof value.clientOperationId !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/.test(value.clientOperationId) ||
		!wholeNumber(value.displayTimeMs, MAX_SAFE) ||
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
function varintBytes(value): number {
	let bytes = 1;
	let rest = value;
	while (rest >= 128) {
		rest = Math.floor(rest / 128);
		bytes += 1;
	}
	return bytes;
}
// UTF-8 bytes of a string; an unpaired surrogate is refused, as the canonical codec does.
function utf8Bytes(text): number {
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
// Exact canonical bytes of one flat message record (including the hoisted 64-byte author
// field and key): the object tag and count (2), its four keys (48), the author string (66)
// and the three value tags (3) are 119 bytes; then each variable value's length varint and
// payload, and the display time's zigzag varint.
function flatRecordBytes(clientOperationId, displayTimeMs, text): number {
	const id = utf8Bytes(clientOperationId);
	const body = utf8Bytes(text);
	return 119 + varintBytes(id) + id + varintBytes(displayTimeMs * 2) + varintBytes(body) + body;
}
function captureCapacity(value): Capacity {
	if (
		!exactKeys(value, ["version", "basisObjectId", "allowanceBytes", "windowBytes", "allocations"]) ||
		value.version !== 4 ||
		typeof value.basisObjectId !== "string" ||
		value.basisObjectId.length === 0 ||
		value.basisObjectId.length > 1024 ||
		!wholeNumber(value.allowanceBytes, 131072) ||
		!wholeNumber(value.windowBytes, 131072) ||
		!denseArray(value.allocations) ||
		value.allocations.length > 64
	)
		throw "invalid chat shares";
	const allowanceBytes = value.allowanceBytes === 0 ? 0 : value.allowanceBytes;
	let canonical = !negativeZero(value.allowanceBytes) && !negativeZero(value.windowBytes);
	const allocations: Capacity["allocations"] = [];
	let previous = "";
	let guaranteed = 0;
	for (const row of value.allocations) {
		if (
			!denseArray(row) ||
			row.length !== 3 ||
			typeof row[0] !== "string" ||
			!/^[0-9a-f]{64}$/.test(row[0]) ||
			row[0] <= previous ||
			!wholeNumber(row[1], 131072) ||
			row[1] < allowanceBytes ||
			!wholeNumber(row[2], MAX_SAFE)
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
		version: 4,
		basisObjectId: value.basisObjectId,
		allowanceBytes,
		windowBytes: value.windowBytes === 0 ? 0 : value.windowBytes,
		allocations,
	};
}
function rowOf(capacity, author): number {
	const rows = capacity.allocations;
	for (let index = 0; index < rows.length; index += 1) if (rows[index][0] === author) return index;
	return -1;
}
function findLane(lanes, author): number {
	let lo = 0;
	let hi = lanes.length - 1;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidate = lanes[mid][0];
		if (candidate === author) return mid;
		if (candidate < author) lo = mid + 1;
		else hi = mid - 1;
	}
	return -lo - 1;
}
function emptyIndex(): number[][] {
	return [[], [], [], [], [], [], [], []];
}
function indexHas(index, hash): boolean {
	const bucket = index[hash & 7];
	let lo = 0;
	let hi = bucket.length - 1;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const current = bucket[mid];
		if (current === hash) return true;
		if (current < hash) lo = mid + 1;
		else hi = mid - 1;
	}
	return false;
}
function insertIntoIndex(index, hash): number[][] {
	const slot = hash & 7;
	const bucket = index[slot];
	let at = bucket.length;
	for (let pos = 0; pos < bucket.length; pos += 1) {
		if (bucket[pos] >= hash) {
			at = pos;
			break;
		}
	}
	const nextBucket = bucket.slice();
	nextBucket.splice(at, 0, hash);
	const nextIndex = index.slice();
	nextIndex[slot] = nextBucket;
	return nextIndex;
}
function removeFromIndex(index, hash): number[][] {
	const slot = hash & 7;
	const bucket = index[slot];
	let at = -1;
	for (let pos = 0; pos < bucket.length; pos += 1) {
		if (bucket[pos] === hash) {
			at = pos;
			break;
		}
	}
	if (at < 0) throw "shipping chat lane index missing hash";
	const nextBucket = bucket.slice();
	nextBucket.splice(at, 1);
	const nextIndex = index.slice();
	nextIndex[slot] = nextBucket;
	return nextIndex;
}
function appendToChunks(chunks, row): MessageRow[][] {
	if (chunks.length === 0) return [[row]];
	const lastIndex = chunks.length - 1;
	const last = chunks[lastIndex];
	const next = chunks.slice();
	if (last.length < CHUNK_MAX) {
		const updated = last.slice();
		updated.push(row);
		next[lastIndex] = updated;
	} else {
		next.push([row]);
	}
	return next;
}
function removeFromChunks(chunks, chunkIndex, rowIndex): MessageRow[][] {
	const chunk = chunks[chunkIndex];
	const next = chunks.slice();
	if (chunk.length === 1) {
		next.splice(chunkIndex, 1);
		if (chunkIndex > 0 && chunkIndex < next.length) {
			const left = next[chunkIndex - 1];
			const right = next[chunkIndex];
			if (left.length < CHUNK_MIN && right.length < CHUNK_MIN) {
				const merged = [];
				for (const item of left) merged.push(item);
				for (const item of right) merged.push(item);
				next[chunkIndex - 1] = merged;
				next.splice(chunkIndex, 1);
			}
		}
		return next;
	}
	const updated = chunk.slice();
	updated.splice(rowIndex, 1);
	next[chunkIndex] = updated;
	if (updated.length < CHUNK_MIN) {
		if (chunkIndex + 1 < next.length && next[chunkIndex + 1].length < CHUNK_MIN) {
			const right = next[chunkIndex + 1];
			const merged = [];
			for (const item of updated) merged.push(item);
			for (const item of right) merged.push(item);
			next[chunkIndex] = merged;
			next.splice(chunkIndex + 1, 1);
		} else if (chunkIndex > 0 && next[chunkIndex - 1].length < CHUNK_MIN) {
			const left = next[chunkIndex - 1];
			const merged = [];
			for (const item of left) merged.push(item);
			for (const item of updated) merged.push(item);
			next[chunkIndex - 1] = merged;
			next.splice(chunkIndex, 1);
		}
	}
	return next;
}
function heldState(value): ChatState {
	if (!exactKeys(value, ["version", "capacity", "charges", "lanes", "seq"]) || value.version !== 7)
		throw "invalid chat shares state";
	return value;
}
// Reclaim while over budget: reads lane heads only via a single merge over sorted lanes and
// sorted share rows. Departed lanes leave first (lowest head seq), then holder lanes above
// their guarantee (lowest head seq).
function reclaimLanes(lanes, capacity, total): number {
	const allocs = capacity.allocations;
	let currentTotal = total;
	while (currentTotal > capacity.windowBytes || lanes.length > 72) {
		let depIdx = -1;
		let depSeq = MAX_SAFE + 1;
		let surIdx = -1;
		let surSeq = MAX_SAFE + 1;
		let allocIdx = 0;
		for (let laneIdx = 0; laneIdx < lanes.length; laneIdx += 1) {
			const lane = lanes[laneIdx];
			const author = lane[0];
			while (allocIdx < allocs.length && allocs[allocIdx][0] < author) allocIdx += 1;
			const headSeq = lane[2][0][0][3];
			if (allocIdx < allocs.length && allocs[allocIdx][0] === author) {
				if (lane[1] > allocs[allocIdx][1] && headSeq < surSeq) {
					surSeq = headSeq;
					surIdx = laneIdx;
				}
			} else if (headSeq < depSeq) {
				depSeq = headSeq;
				depIdx = laneIdx;
			}
		}
		const victimIdx = depIdx >= 0 ? depIdx : surIdx;
		if (victimIdx < 0) throw "shipping chat window cannot fit";
		const victim = lanes[victimIdx];
		const removed = victim[2][0][0];
		const bytes = flatRecordBytes(removed[0], removed[1], removed[2]);
		currentTotal -= bytes;
		const nextCharge = victim[1] - bytes;
		const nextRows = removeFromChunks(victim[2], 0, 0);
		if (nextRows.length === 0) {
			lanes.splice(victimIdx, 1);
		} else {
			lanes[victimIdx] = [victim[0], nextCharge, nextRows, removeFromIndex(victim[3], hashId(removed[0]))];
		}
	}
	return currentTotal;
}
// Full validation of an untrusted state (migrationRecord argument): checks every lane,
// chunk, merge invariant, row, exact flat per-row byte charge, global seq uniqueness,
// and recomputed hash buckets.
function captureState(value): ChatState {
	if (
		!exactKeys(value, ["version", "capacity", "charges", "lanes", "seq"]) ||
		value.version !== 7 ||
		!exactKeys(value.charges, ["total"]) ||
		!wholeNumber(value.charges.total, 131072) ||
		!denseArray(value.lanes) ||
		value.lanes.length > 72 ||
		!wholeNumber(value.seq, MAX_SAFE) ||
		value.seq < 1
	)
		throw "invalid chat shares state";
	const capacity = captureCapacity(value.capacity);
	const stateSeq = value.seq === 0 ? 0 : value.seq;
	const lanes: Lane[] = [];
	const seenSeq = {};
	let previousAuthor = "";
	let total = 0;
	for (const rawLane of value.lanes) {
		if (
			!denseArray(rawLane) ||
			rawLane.length !== 4 ||
			typeof rawLane[0] !== "string" ||
			!/^[0-9a-f]{64}$/.test(rawLane[0]) ||
			rawLane[0] <= previousAuthor ||
			!wholeNumber(rawLane[1], 131072) ||
			rawLane[1] < 1 ||
			!denseArray(rawLane[2]) ||
			rawLane[2].length === 0 ||
			!denseArray(rawLane[3]) ||
			rawLane[3].length !== BUCKET_COUNT
		)
			throw "invalid chat shares lane";
		const author = rawLane[0];
		previousAuthor = author;
		const seenId = {};
		const chunks = [];
		let expectedIndex = emptyIndex();
		let laneCharge = 0;
		let previousSeq = 0;
		let previousChunkLen = CHUNK_MAX;
		for (const rawChunk of rawLane[2]) {
			if (!denseArray(rawChunk) || rawChunk.length === 0 || rawChunk.length > CHUNK_MAX)
				throw "invalid chat shares chunk";
			if (previousChunkLen < CHUNK_MIN && rawChunk.length < CHUNK_MIN)
				throw "invalid chat shares chunk merge invariant";
			previousChunkLen = rawChunk.length;
			const chunk = [];
			for (const rawRow of rawChunk) {
				if (
					!denseArray(rawRow) ||
					rawRow.length !== 4 ||
					typeof rawRow[0] !== "string" ||
					!/^[A-Za-z0-9._:-]{1,128}$/.test(rawRow[0]) ||
					!wholeNumber(rawRow[1], MAX_SAFE) ||
					typeof rawRow[2] !== "string" ||
					rawRow[2].length === 0 ||
					rawRow[2].charCodeAt(0) === 0xfeff ||
					!wholeNumber(rawRow[3], MAX_SAFE) ||
					rawRow[3] < 1 ||
					rawRow[3] >= stateSeq ||
					rawRow[3] <= previousSeq
				)
					throw "invalid shipping chat message";
				const id = rawRow[0];
				const displayTimeMs = rawRow[1] === 0 ? 0 : rawRow[1];
				const text = rawRow[2];
				const rowSeq = rawRow[3] === 0 ? 0 : rawRow[3];
				if (seenId[id] === true) throw "shipping chat window identities repeat";
				seenId[id] = true;
				const seqKey = "" + rowSeq;
				if (seenSeq[seqKey] === true) throw "shipping chat sequence repeats";
				seenSeq[seqKey] = true;
				previousSeq = rowSeq;
				laneCharge += flatRecordBytes(id, displayTimeMs, text);
				expectedIndex = insertIntoIndex(expectedIndex, hashId(id));
				chunk.push(negativeZero(rawRow[1]) || negativeZero(rawRow[3]) ? [id, displayTimeMs, text, rowSeq] : rawRow);
			}
			chunks.push(chunk);
		}
		if (laneCharge !== rawLane[1]) throw "shipping chat window charges differ";
		let slot = 0;
		for (const rawBucket of rawLane[3]) {
			const expectedBucket = expectedIndex[slot];
			if (!denseArray(rawBucket) || rawBucket.length !== expectedBucket.length)
				throw "shipping chat lane index differs";
			let pos = 0;
			for (const entry of rawBucket) {
				if (entry !== expectedBucket[pos] || negativeZero(entry)) throw "shipping chat lane index differs";
				pos += 1;
			}
			slot += 1;
		}
		total += laneCharge;
		lanes.push([author, laneCharge, chunks, expectedIndex]);
	}
	if (total > capacity.windowBytes) throw "shipping chat window exceeds its budget";
	if (value.charges.total !== total) throw "shipping chat window charges differ";
	return { version: 7, capacity, charges: { total }, lanes, seq: stateSeq };
}
function capacityAllocationReducer(input): ChatResult<null> {
	const operation = input.operation;
	if (
		!exactKeys(operation, ["action", "capacity", "epoch", "aclDigest"]) ||
		operation.action !== "capacityAllocation" ||
		!wholeNumber(operation.epoch, MAX_SAFE) ||
		typeof operation.aclDigest !== "string" ||
		!/^[0-9a-f]{64}$/.test(operation.aclDigest)
	)
		throw "invalid chat share update";
	const state = heldState(input.state);
	const capacity = captureCapacity(operation.capacity);
	if (capacity.basisObjectId !== state.capacity.basisObjectId) throw "chat share basis is immutable";
	if (capacity.allowanceBytes !== state.capacity.allowanceBytes) throw "chat share allowance is immutable";
	if (state.charges.total <= capacity.windowBytes) {
		return {
			state: { version: 7, capacity, charges: state.charges, lanes: state.lanes, seq: state.seq },
			output: null,
		};
	}
	const lanes = state.lanes.slice();
	const total = reclaimLanes(lanes, capacity, state.charges.total);
	return {
		state: { version: 7, capacity, charges: { total }, lanes, seq: state.seq },
		output: null,
	};
}
function migrationRecordReducer(input): ChatResult<null> {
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
	if (state.lanes.length !== 0) throw "chat inherited state requires empty target prefix";
	return { state: captureState(record.applicationState), output: null };
}
function migrationActivationReducer(input): ChatResult<null> {
	if (!exactKeys(input.operation, ["action", "decision"]) || input.operation.action !== "migrationActivation")
		throw "invalid chat migration activation";
	return { state: heldState(input.state), output: null };
}
function messageReducer(input): ChatResult<Message> {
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
	if (state.seq >= MAX_SAFE) throw "shipping chat sequence exhausted";
	const hash = hashId(message.clientOperationId);
	const lanePos = findLane(state.lanes, message.author);
	if (lanePos >= 0) {
		const lane = state.lanes[lanePos];
		if (indexHas(lane[3], hash)) {
			const chunks = lane[2];
			for (let ci = 0; ci < chunks.length; ci += 1) {
				const chunk = chunks[ci];
				for (let ri = 0; ri < chunk.length; ri += 1) {
					const prior = chunk[ri];
					if (prior[0] === message.clientOperationId) {
						if (prior[1] !== message.displayTimeMs || prior[2] !== message.text)
							throw "shipping chat identity conflicts";
						const refreshed = appendToChunks(removeFromChunks(chunks, ci, ri), [
							prior[0],
							prior[1],
							prior[2],
							state.seq,
						]);
						const nextLanes = state.lanes.slice();
						nextLanes[lanePos] = [lane[0], lane[1], refreshed, lane[3]];
						return {
							output: message,
							state: {
								version: 7,
								capacity: state.capacity,
								charges: state.charges,
								lanes: nextLanes,
								seq: state.seq + 1,
							},
						};
					}
				}
			}
		}
	}
	const shareIndex = rowOf(state.capacity, message.author);
	if (shareIndex < 0) throw "shipping chat author has no share";
	const bytes = flatRecordBytes(message.clientOperationId, message.displayTimeMs, message.text);
	if (bytes > state.capacity.allocations[shareIndex][1]) throw "shipping chat message exceeds the allowance";
	const row = [message.clientOperationId, message.displayTimeMs, message.text, state.seq];
	const nextLanes = state.lanes.slice();
	if (lanePos >= 0) {
		const lane = nextLanes[lanePos];
		nextLanes[lanePos] = [lane[0], lane[1] + bytes, appendToChunks(lane[2], row), insertIntoIndex(lane[3], hash)];
	} else {
		const insertAt = -lanePos - 1;
		nextLanes.splice(insertAt, 0, [message.author, bytes, [[row]], insertIntoIndex(emptyIndex(), hash)]);
	}
	const total = reclaimLanes(nextLanes, state.capacity, state.charges.total + bytes);
	return {
		output: message,
		state: {
			version: 7,
			capacity: state.capacity,
			charges: { total },
			lanes: nextLanes,
			seq: state.seq + 1,
		},
	};
}
function applicationBatchReducer(input): ChatResult<Message[]> {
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
			!wholeNumber(entry.logicalTime, MAX_SAFE) ||
			entry.logicalTime <= prior ||
			entry.operation === null ||
			typeof entry.operation !== "object"
		)
			throw "invalid shipping chat batch entry";
		prior = entry.logicalTime;
		const child = { state, operation: entry.operation, executionContext: input.executionContext };
		const result =
			entry.operation.action === "capacityAllocation" ? capacityAllocationReducer(child) : messageReducer(child);
		state = result.state;
		output.push(result.output);
	}
	return { state, output };
}
function causalJoinReducer(input): ChatResult<null> {
	return { state: heldState(input.state), output: null };
}
function aclReducer(input): ChatResult<unknown> {
	return { state: heldState(input.state), output: input.operation };
}
