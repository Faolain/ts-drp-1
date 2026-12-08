/* eslint @typescript-eslint/explicit-function-return-type: "off" -- Pure deterministic blueprint artifact module for v3-zone.v3. */
// Chunked shared-state transition owner for Grid v3-zone.v3 under ecmascript-2024-sync-shared-state-v1.
// Partitions sorted blocks into 1..16 block chunks (`CHUNK_MAX = 16`, split into 8 + 9 on overflow)
// so each `placeBlock` touches only 1 chunk (~16 entries) and structurally shares all untouched chunks.
const CHUNK_MAX = 16;
const CHUNK_SPLIT = 8;
const HEX_CHARS = "0123456789abcdef";

function reject(message) {
	throw message;
}
function canonicalValue(value) {
	return value;
}
function isSafeInteger(value) {
	return typeof value === "number" && value % 1 === 0 && value >= -9007199254740991 && value <= 9007199254740991;
}
function normalizeZero(value) {
	return value === 0 ? 0 : value;
}
function isCanonicalBytes(value) {
	return value !== null && typeof value === "object" && typeof value.subarray === "function";
}
function isCanonicalArray(value) {
	if (value === null || typeof value !== "object" || isCanonicalBytes(value)) return false;
	if (!Array.isArray(value)) return false;
	let count = 0;
	for (const key in value) {
		if (key !== "" + count) return false;
		count += 1;
	}
	return count === value.length;
}
function exactKeys(value, keys) {
	if (value === null || typeof value !== "object" || Array.isArray(value) || isCanonicalBytes(value)) return false;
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
function bytesToHex(bytes) {
	let out = "";
	for (let i = 0; i < bytes.length; i += 1) {
		const b = bytes[i];
		out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
	}
	return out;
}
function isEvenHex(value, exactLength) {
	if (typeof value !== "string") return false;
	if (exactLength !== undefined && value.length !== exactLength) return false;
	if ((value.length & 1) !== 0) return false;
	return /^[0-9a-f]*$/u.test(value);
}

function blockValue(value, operation) {
	if (!exactKeys(value, operation ? ["action", "id", "kind", "x", "y"] : ["id", "kind", "x", "y"])) return undefined;
	if (
		(operation && value.action !== "placeBlock") ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		typeof value.kind !== "string" ||
		value.kind.length === 0 ||
		!isSafeInteger(value.x) ||
		!isSafeInteger(value.y)
	)
		return undefined;
	return canonicalValue({
		id: value.id,
		kind: value.kind,
		x: normalizeZero(value.x),
		y: normalizeZero(value.y),
	});
}

function outcomePlainValue(value) {
	if (!exactKeys(value, ["action", "proof"]) || value.action !== "commit-outcome-v1") return undefined;
	const proof = value.proof;
	if (
		!exactKeys(proof, [
			"action",
			"approvals",
			"clientOperationId",
			"exactCanonicalIntentBytes",
			"exactCanonicalPayloadBytes",
		]) ||
		proof.action !== "commit-outcome-v1" ||
		typeof proof.clientOperationId !== "string" ||
		proof.clientOperationId.length === 0 ||
		!isCanonicalArray(proof.approvals) ||
		proof.approvals.length !== 2
	)
		return undefined;
	const intentHex = isCanonicalBytes(proof.exactCanonicalIntentBytes)
		? bytesToHex(proof.exactCanonicalIntentBytes)
		: isEvenHex(proof.exactCanonicalIntentBytes)
			? proof.exactCanonicalIntentBytes
			: undefined;
	const payloadHex = isCanonicalBytes(proof.exactCanonicalPayloadBytes)
		? bytesToHex(proof.exactCanonicalPayloadBytes)
		: isEvenHex(proof.exactCanonicalPayloadBytes)
			? proof.exactCanonicalPayloadBytes
			: undefined;
	if (intentHex === undefined || payloadHex === undefined) return undefined;
	const approvals = [];
	for (const approval of proof.approvals) {
		if (
			!exactKeys(approval, ["signature", "signer"]) ||
			typeof approval.signer !== "string" ||
			!/^[0-9a-f]{64}$/u.test(approval.signer)
		)
			return undefined;
		const sigHex = isCanonicalBytes(approval.signature)
			? approval.signature.length === 64
				? bytesToHex(approval.signature)
				: undefined
			: isEvenHex(approval.signature, 128)
				? approval.signature
				: undefined;
		if (sigHex === undefined) return undefined;
		approvals.push(canonicalValue({ signer: approval.signer, signature: sigHex }));
	}
	approvals.sort((left, right) => compareText(left.signer, right.signer));
	if (approvals[0].signer === approvals[1].signer) return undefined;
	return canonicalValue({
		action: "commit-outcome-v1",
		proof: canonicalValue({
			action: "commit-outcome-v1",
			approvals: canonicalValue(approvals),
			clientOperationId: proof.clientOperationId,
			exactCanonicalIntentBytes: intentHex,
			exactCanonicalPayloadBytes: payloadHex,
		}),
	});
}

/**
 * Binary search the chunk list for the chunk responsible for `id`.
 * Every chunk is non-empty and sorted ascending by `block.id`; chunks are strictly ascending.
 * Returns the largest index `i` with `chunks[i][0].id <= id`, or `0` if `id < chunks[0][0].id`.
 */
function findTargetChunkIndex(chunks, id) {
	let lo = 0;
	let hi = chunks.length - 1;
	let best = 0;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const firstId = chunks[mid][0].id;
		if (firstId <= id) {
			best = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best;
}

/**
 * Insert or overwrite `block` in `chunks` with O(log C + CHUNK_MAX) work and structural sharing
 * across all untouched chunks. Returns the original `chunks` reference if the block is already
 * present with identical fields.
 */
function upsertBlockChunked(chunks, block) {
	if (chunks.length === 0) {
		return canonicalValue([canonicalValue([block])]);
	}
	const chunkIdx = findTargetChunkIndex(chunks, block.id);
	const chunk = chunks[chunkIdx];
	// Binary search inside the 1..16-element sorted chunk.
	let lo = 0;
	let hi = chunk.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (chunk[mid].id < block.id) lo = mid + 1;
		else hi = mid;
	}
	if (lo < chunk.length && chunk[lo].id === block.id) {
		const existing = chunk[lo];
		if (existing.kind === block.kind && existing.x === block.x && existing.y === block.y) {
			return chunks;
		}
		const nextChunk = chunk.slice();
		nextChunk[lo] = block;
		const nextChunks = chunks.slice();
		nextChunks[chunkIdx] = canonicalValue(nextChunk);
		return canonicalValue(nextChunks);
	}
	// Insert new block at position `lo`.
	const nextLen = chunk.length + 1;
	if (nextLen <= CHUNK_MAX) {
		const nextChunk = new Array(nextLen);
		for (let i = 0; i < lo; i += 1) nextChunk[i] = chunk[i];
		nextChunk[lo] = block;
		for (let i = lo; i < chunk.length; i += 1) nextChunk[i + 1] = chunk[i];
		const nextChunks = chunks.slice();
		nextChunks[chunkIdx] = canonicalValue(nextChunk);
		return canonicalValue(nextChunks);
	}
	// Overflow (17 entries): split cleanly into [0..7] (8 entries) and [8..16] (9 entries).
	const leftChunk = new Array(CHUNK_SPLIT);
	const rightChunk = new Array(nextLen - CHUNK_SPLIT);
	for (let i = 0; i < nextLen; i += 1) {
		const item = i < lo ? chunk[i] : i === lo ? block : chunk[i - 1];
		if (i < CHUNK_SPLIT) leftChunk[i] = item;
		else rightChunk[i - CHUNK_SPLIT] = item;
	}
	const nextChunks = new Array(chunks.length + 1);
	for (let i = 0; i < chunkIdx; i += 1) nextChunks[i] = chunks[i];
	nextChunks[chunkIdx] = canonicalValue(leftChunk);
	nextChunks[chunkIdx + 1] = canonicalValue(rightChunk);
	for (let i = chunkIdx + 1; i < chunks.length; i += 1) nextChunks[i + 1] = chunks[i];
	return canonicalValue(nextChunks);
}

function flattenChunks(chunks) {
	const out = [];
	for (let c = 0; c < chunks.length; c += 1) {
		const chunk = chunks[c];
		for (let i = 0; i < chunk.length; i += 1) out.push(chunk[i]);
	}
	return out;
}

function createZoneStateV3Kernel(creatorAuthor, creatorPeerId) {
	if (
		typeof creatorAuthor !== "string" ||
		!/^[0-9a-f]{64}$/u.test(creatorAuthor) ||
		typeof creatorPeerId !== "string" ||
		creatorPeerId.length === 0
	) {
		reject("v3 zone creator identity is invalid");
	}
	function rosterValue(value) {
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
			entries.push(canonicalValue({ author: member.author, peerId: member.peerId, order: normalizeZero(member.order) }));
		}
		entries.sort((left, right) => left.order - right.order);
		return entries[0].order === 0 && entries[0].author === creatorAuthor && entries[0].peerId === creatorPeerId
			? canonicalValue(entries)
			: undefined;
	}
	function apply(state, operation, author) {
		if (
			!exactKeys(state, ["version", "creatorAuthor", "creatorPeerId", "blockChunks", "outcomes", "roster"]) ||
			state.version !== 3 ||
			!Array.isArray(state.blockChunks) ||
			!Array.isArray(state.outcomes) ||
			!Array.isArray(state.roster) ||
			operation === null ||
			typeof operation !== "object" ||
			Array.isArray(operation)
		)
			reject("v3 zone projection state is invalid");
		const action = operation.action;
		if (action === "join" || action === "causalJoin" || action === "$drp.author-fence.v1") {
			return canonicalValue({ state, output: null });
		}
		if (action === "placeBlock") {
			const block = blockValue(operation, true);
			if (block === undefined) reject("v3 zone placeBlock operation is invalid");
			const nextChunks = upsertBlockChunked(state.blockChunks, block);
			const nextState =
				nextChunks === state.blockChunks
					? state
					: canonicalValue({
							version: 3,
							creatorAuthor: state.creatorAuthor,
							creatorPeerId: state.creatorPeerId,
							blockChunks: nextChunks,
							outcomes: state.outcomes,
							roster: state.roster,
						});
			return canonicalValue({ state: nextState, output: operation });
		}
		if (action === "applicationBatch") {
			if (
				!exactKeys(operation, ["action", "batch"]) ||
				!exactKeys(operation.batch, ["entries", "version"]) ||
				operation.batch.version !== 1 ||
				!isCanonicalArray(operation.batch.entries) ||
				operation.batch.entries.length < 2 ||
				operation.batch.entries.length > 16
			)
				reject("invalid application batch");
			let prior = -1;
			let chunks = state.blockChunks;
			const output = [];
			for (const entry of operation.batch.entries) {
				if (
					!exactKeys(entry, ["logicalTime", "operation"]) ||
					!isSafeInteger(entry.logicalTime) ||
					entry.logicalTime < 0 ||
					entry.logicalTime <= prior
				)
					reject("invalid application batch entry");
				const block = blockValue(entry.operation, true);
				if (block === undefined) reject("invalid application batch entry");
				prior = entry.logicalTime;
				chunks = upsertBlockChunked(chunks, block);
				output.push(entry.operation);
			}
			const nextState =
				chunks === state.blockChunks
					? state
					: canonicalValue({
							version: 3,
							creatorAuthor: state.creatorAuthor,
							creatorPeerId: state.creatorPeerId,
							blockChunks: chunks,
							outcomes: state.outcomes,
							roster: state.roster,
						});
			return canonicalValue({ state: nextState, output: canonicalValue(output) });
		}
		if (action === "installRoster") {
			if (typeof author !== "string" || !/^[0-9a-f]{64}$/u.test(author))
				reject("v3 zone execution context is unavailable");
			if (author !== creatorAuthor) return canonicalValue({ state, output: operation });
			if (!exactKeys(operation, ["action", "roster"]) || !exactKeys(operation.roster, ["entries"])) {
				reject("v3 zone roster conflicts");
			}
			const roster = rosterValue(operation.roster.entries);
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
			)
				reject("v3 zone roster conflicts");
			return canonicalValue({
				state: canonicalValue({
					version: 3,
					creatorAuthor: state.creatorAuthor,
					creatorPeerId: state.creatorPeerId,
					blockChunks: state.blockChunks,
					outcomes: state.outcomes,
					roster,
				}),
				output: operation,
			});
		}
		if (action === "commit-outcome-v1") {
			const outcome = outcomePlainValue(operation);
			if (outcome === undefined) reject("v3 zone outcome proof is invalid");
			if (state.outcomes.some((existing) => existing.proof.clientOperationId === outcome.proof.clientOperationId)) {
				reject("v3 zone outcome identity conflicts");
			}
			return canonicalValue({
				state: canonicalValue({
					version: 3,
					creatorAuthor: state.creatorAuthor,
					creatorPeerId: state.creatorPeerId,
					blockChunks: state.blockChunks,
					outcomes: canonicalValue([...state.outcomes, outcome]),
					roster: state.roster,
				}),
				output: outcome,
			});
		}
		if (action === "migrationRecord") {
			const keys = [
				"applicationStateDigest",
				"archivePolicy",
				"authorityKind",
				"exactCanonicalApplicationStateBytes",
				"kind",
				"rehearsalNonce",
				"sourceAcceptedOperationCount",
				"sourceAcceptedOperationsDigest",
				"sourceAnchorDigest",
				"sourceBlueprintDigest",
				"sourceCreatorAuthor",
				"sourceObjectId",
				"targetAnchorDigest",
				"targetBlueprintDigest",
				"targetCreatorAuthor",
				"targetImportOperationCount",
				"targetImportOperationsDigest",
				"targetObjectId",
				"version",
			];
			const inherited = operation.record?.version === 2;
			const recordKeys = inherited
				? [
						...keys.filter((key) => key !== "exactCanonicalApplicationStateBytes"),
						"applicationState",
						"targetAclDigest",
						"targetEpoch",
					]
				: keys;
			if (
				!exactKeys(operation, ["action", "record"]) ||
				!exactKeys(operation.record, recordKeys) ||
				operation.record.kind !== "ts-drp-v3-room-migration-record" ||
				(operation.record.version !== 1 && operation.record.version !== 2) ||
				operation.record.archivePolicy !== "retain-source" ||
				operation.record.authorityKind !== "creator-ed25519-registered-vertex-v1"
			)
				reject("invalid migration record");
			if (inherited) {
				const transferred = operation.record.applicationState;
				const isV2Transferred =
					transferred !== null &&
					typeof transferred === "object" &&
					transferred.version === 2 &&
					exactKeys(transferred, ["version", "creatorAuthor", "creatorPeerId", "blocks", "outcomes", "roster"]) &&
					isCanonicalArray(transferred.blocks);
				const isV3Transferred =
					transferred !== null &&
					typeof transferred === "object" &&
					transferred.version === 3 &&
					exactKeys(transferred, ["version", "creatorAuthor", "creatorPeerId", "blockChunks", "outcomes", "roster"]) &&
					isCanonicalArray(transferred.blockChunks);
				if (
					author !== creatorAuthor ||
					operation.record.sourceCreatorAuthor !== creatorAuthor ||
					operation.record.targetCreatorAuthor !== creatorAuthor ||
					operation.record.targetEpoch !== 0 ||
					(!isV2Transferred && !isV3Transferred) ||
					transferred.creatorAuthor !== creatorAuthor ||
					transferred.creatorPeerId !== creatorPeerId ||
					!isCanonicalArray(transferred.outcomes) ||
					!isCanonicalArray(transferred.roster) ||
					state.outcomes.length !== 0 ||
					state.roster.length !== transferred.roster.length ||
					state.roster.some(
						(member, index) =>
							member.author !== transferred.roster[index].author ||
							member.peerId !== transferred.roster[index].peerId ||
							member.order !== transferred.roster[index].order
					)
				)
					reject("invalid inherited migration state");
				const currentBlocks = flattenChunks(state.blockChunks);
				const transferredBlocks = isV2Transferred ? transferred.blocks : flattenChunks(transferred.blockChunks);
				if (
					currentBlocks.length !== transferredBlocks.length ||
					currentBlocks.some(
						(block, index) =>
							block.id !== transferredBlocks[index].id ||
							block.kind !== transferredBlocks[index].kind ||
							block.x !== transferredBlocks[index].x ||
							block.y !== transferredBlocks[index].y
					)
				)
					reject("invalid inherited migration state");
				const ids = identitySet();
				const outcomes = [];
				for (const candidate of transferred.outcomes) {
					const outcome = outcomePlainValue(candidate);
					if (outcome === undefined || ids.has(outcome.proof.clientOperationId))
						reject("invalid inherited outcome identity");
					ids.add(outcome.proof.clientOperationId);
					outcomes.push(outcome);
				}
				return canonicalValue({
					state: canonicalValue({
						version: 3,
						creatorAuthor: state.creatorAuthor,
						creatorPeerId: state.creatorPeerId,
						blockChunks: state.blockChunks,
						outcomes: canonicalValue(outcomes),
						roster: state.roster,
					}),
					output: null,
				});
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
		reject("v3 zone operation is invalid");
	}
	return { apply };
}

function applicationBatchReducer(input) {
	return zoneReducerV3(input);
}
function causalJoinReducer(input) {
	return zoneReducerV3(input);
}
function commitOutcomeReducer(input) {
	return zoneReducerV3(input);
}
function installRosterReducer(input) {
	return zoneReducerV3(input);
}
function migrationActivationReducer(input) {
	return zoneReducerV3(input);
}
function migrationRecordReducer(input) {
	return zoneReducerV3(input);
}
function placeBlockReducer(input) {
	return zoneReducerV3(input);
}

function zoneReducerV3(input) {
	const state = input.state;
	if (state === null || typeof state !== "object") reject("v3 zone projection state is invalid");
	return createZoneStateV3Kernel(state.creatorAuthor, state.creatorPeerId).apply(
		state,
		input.operation,
		input.executionContext?.author
	);
}

export const blueprint = {
	exportSchemaVersion: 1,
	artifactId: "v3-zone.v3",
	runtimeProfile: "ecmascript-2024-sync-shared-state-v1",
	reducers: {
		"applicationBatch": applicationBatchReducer,
		"causalJoin": causalJoinReducer,
		"commit-outcome-v1": commitOutcomeReducer,
		"installRoster": installRosterReducer,
		"migrationActivation": migrationActivationReducer,
		"migrationRecord": migrationRecordReducer,
		"placeBlock": placeBlockReducer,
	},
};
