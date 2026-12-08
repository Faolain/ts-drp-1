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
    }
  };
}
function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    out += HEX_CHARS[b >>> 4 & 15] + HEX_CHARS[b & 15];
  }
  return out;
}
function isEvenHex(value, exactLength) {
  if (typeof value !== "string") return false;
  if (exactLength !== void 0 && value.length !== exactLength) return false;
  if ((value.length & 1) !== 0) return false;
  return /^[0-9a-f]*$/u.test(value);
}
function blockValue(value, operation) {
  if (!exactKeys(value, operation ? ["action", "id", "kind", "x", "y"] : ["id", "kind", "x", "y"])) return void 0;
  if (operation && value.action !== "placeBlock" || typeof value.id !== "string" || value.id.length === 0 || typeof value.kind !== "string" || value.kind.length === 0 || !isSafeInteger(value.x) || !isSafeInteger(value.y))
    return void 0;
  return canonicalValue({
    id: value.id,
    kind: value.kind,
    x: normalizeZero(value.x),
    y: normalizeZero(value.y)
  });
}
function outcomeEntries(value, encodingMode) {
  if (!exactKeys(value, ["action", "proof"]) || value.action !== "commit-outcome-v1") return void 0;
  const proof = value.proof;
  if (!exactKeys(proof, [
    "action",
    "approvals",
    "clientOperationId",
    "exactCanonicalIntentBytes",
    "exactCanonicalPayloadBytes"
  ]) || proof.action !== "commit-outcome-v1" || typeof proof.clientOperationId !== "string" || proof.clientOperationId.length === 0 || !isCanonicalArray(proof.approvals) || proof.approvals.length !== 2)
    return void 0;
  const hexOnly = encodingMode === "hex";
  const intentBytes = !hexOnly && isCanonicalBytes(proof.exactCanonicalIntentBytes) ? proof.exactCanonicalIntentBytes.slice() : void 0;
  const payloadBytes = !hexOnly && isCanonicalBytes(proof.exactCanonicalPayloadBytes) ? proof.exactCanonicalPayloadBytes.slice() : void 0;
  const intentHex = hexOnly ? isEvenHex(proof.exactCanonicalIntentBytes) ? proof.exactCanonicalIntentBytes : void 0 : intentBytes !== void 0 ? bytesToHex(intentBytes) : void 0;
  const payloadHex = hexOnly ? isEvenHex(proof.exactCanonicalPayloadBytes) ? proof.exactCanonicalPayloadBytes : void 0 : payloadBytes !== void 0 ? bytesToHex(payloadBytes) : void 0;
  if (intentHex === void 0 || payloadHex === void 0) return void 0;
  const plainApprovals = [];
  const byteApprovals = [];
  for (const approval of proof.approvals) {
    if (!exactKeys(approval, ["signature", "signer"]) || typeof approval.signer !== "string" || !/^[0-9a-f]{64}$/u.test(approval.signer))
      return void 0;
    const sigBytes = !hexOnly && isCanonicalBytes(approval.signature) && approval.signature.length === 64 ? approval.signature.slice() : void 0;
    const sigHex = hexOnly ? isEvenHex(approval.signature, 128) ? approval.signature : void 0 : sigBytes !== void 0 ? bytesToHex(sigBytes) : void 0;
    if (sigHex === void 0) return void 0;
    plainApprovals.push(canonicalValue({ signer: approval.signer, signature: sigHex }));
    if (!hexOnly) {
      byteApprovals.push(canonicalValue({ signer: approval.signer, signature: sigBytes }));
    }
  }
  plainApprovals.sort((left, right) => compareText(left.signer, right.signer));
  if (plainApprovals[0].signer === plainApprovals[1].signer) return void 0;
  const stateOutcome = canonicalValue({
    action: "commit-outcome-v1",
    proof: canonicalValue({
      action: "commit-outcome-v1",
      approvals: canonicalValue(plainApprovals),
      clientOperationId: proof.clientOperationId,
      exactCanonicalIntentBytes: intentHex,
      exactCanonicalPayloadBytes: payloadHex
    })
  });
  if (hexOnly) return { stateOutcome, outputOutcome: stateOutcome };
  byteApprovals.sort((left, right) => compareText(left.signer, right.signer));
  const outputOutcome = canonicalValue({
    action: "commit-outcome-v1",
    proof: canonicalValue({
      action: "commit-outcome-v1",
      approvals: canonicalValue(byteApprovals),
      clientOperationId: proof.clientOperationId,
      exactCanonicalIntentBytes: intentBytes,
      exactCanonicalPayloadBytes: payloadBytes
    })
  });
  return { stateOutcome, outputOutcome };
}
function findTargetChunkIndex(chunks, id) {
  let lo = 0;
  let hi = chunks.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = lo + hi >>> 1;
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
function upsertBlockChunked(chunks, block) {
  if (chunks.length === 0) {
    return canonicalValue([canonicalValue([block])]);
  }
  const chunkIdx = findTargetChunkIndex(chunks, block.id);
  const chunk = chunks[chunkIdx];
  let lo = 0;
  let hi = chunk.length;
  while (lo < hi) {
    const mid = lo + hi >>> 1;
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
    const nextChunks2 = chunks.slice();
    nextChunks2[chunkIdx] = canonicalValue(nextChunk);
    return canonicalValue(nextChunks2);
  }
  const nextLen = chunk.length + 1;
  if (nextLen <= CHUNK_MAX) {
    const nextChunk = [...chunk.slice(0, lo), block, ...chunk.slice(lo)];
    const nextChunks2 = chunks.slice();
    nextChunks2[chunkIdx] = canonicalValue(nextChunk);
    return canonicalValue(nextChunks2);
  }
  const combined = [...chunk.slice(0, lo), block, ...chunk.slice(lo)];
  const leftChunk = combined.slice(0, CHUNK_SPLIT);
  const rightChunk = combined.slice(CHUNK_SPLIT);
  const nextChunks = [
    ...chunks.slice(0, chunkIdx),
    canonicalValue(leftChunk),
    canonicalValue(rightChunk),
    ...chunks.slice(chunkIdx + 1)
  ];
  return canonicalValue(nextChunks);
}
function flattenChunks(chunks) {
  const out = [];
  for (const chunk of chunks) {
    for (const item of chunk) out.push(item);
  }
  return out;
}
function createZoneStateV3Kernel(creatorAuthor, creatorPeerId) {
  if (typeof creatorAuthor !== "string" || !/^[0-9a-f]{64}$/u.test(creatorAuthor) || typeof creatorPeerId !== "string" || creatorPeerId.length === 0) {
    reject("v3 zone creator identity is invalid");
  }
  function rosterValue(value) {
    if (!isCanonicalArray(value) || value.length === 0) return void 0;
    const entries = [];
    const authors = identitySet();
    const peers = identitySet();
    const orders = identitySet();
    for (const member of value) {
      if (!exactKeys(member, ["author", "peerId", "order"]) || typeof member.author !== "string" || !/^[0-9a-f]{64}$/u.test(member.author) || typeof member.peerId !== "string" || member.peerId.length === 0 || !isSafeInteger(member.order) || member.order < 0 || authors.has(member.author) || peers.has(member.peerId) || orders.has(member.order))
        return void 0;
      authors.add(member.author);
      peers.add(member.peerId);
      orders.add(member.order);
      entries.push(canonicalValue({ author: member.author, peerId: member.peerId, order: normalizeZero(member.order) }));
    }
    entries.sort((left, right) => left.order - right.order);
    return entries[0].order === 0 && entries[0].author === creatorAuthor && entries[0].peerId === creatorPeerId ? canonicalValue(entries) : void 0;
  }
  function apply(state, operation, author) {
    if (!exactKeys(state, ["version", "creatorAuthor", "creatorPeerId", "blockChunks", "outcomes", "roster"]) || state.version !== 3 || !isCanonicalArray(state.blockChunks) || !isCanonicalArray(state.outcomes) || !isCanonicalArray(state.roster) || operation === null || typeof operation !== "object" || isCanonicalArray(operation))
      reject("v3 zone projection state is invalid");
    const action = operation.action;
    if (action === "join" || action === "causalJoin" || action === "$drp.author-fence.v1") {
      return canonicalValue({ state, output: null });
    }
    if (action === "placeBlock") {
      const block = blockValue(operation, true);
      if (block === void 0) reject("v3 zone placeBlock operation is invalid");
      const nextChunks = upsertBlockChunked(state.blockChunks, block);
      const nextState = nextChunks === state.blockChunks ? state : canonicalValue({
        version: 3,
        creatorAuthor: state.creatorAuthor,
        creatorPeerId: state.creatorPeerId,
        blockChunks: nextChunks,
        outcomes: state.outcomes,
        roster: state.roster
      });
      return canonicalValue({ state: nextState, output: operation });
    }
    if (action === "applicationBatch") {
      if (!exactKeys(operation, ["action", "batch"]) || !exactKeys(operation.batch, ["entries", "version"]) || operation.batch.version !== 1 || !isCanonicalArray(operation.batch.entries) || operation.batch.entries.length < 2 || operation.batch.entries.length > 16)
        reject("invalid application batch");
      let prior = -1;
      let chunks = state.blockChunks;
      const output = [];
      for (const entry of operation.batch.entries) {
        if (!exactKeys(entry, ["logicalTime", "operation"]) || !isSafeInteger(entry.logicalTime) || entry.logicalTime < 0 || entry.logicalTime <= prior)
          reject("invalid application batch entry");
        const block = blockValue(entry.operation, true);
        if (block === void 0) reject("invalid application batch entry");
        prior = entry.logicalTime;
        chunks = upsertBlockChunked(chunks, block);
        output.push(entry.operation);
      }
      const nextState = chunks === state.blockChunks ? state : canonicalValue({
        version: 3,
        creatorAuthor: state.creatorAuthor,
        creatorPeerId: state.creatorPeerId,
        blockChunks: chunks,
        outcomes: state.outcomes,
        roster: state.roster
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
      if (roster === void 0 || state.roster.length !== 0 && (state.roster.length !== roster.length || state.roster.some(
        (member, index) => member.author !== roster[index].author || member.peerId !== roster[index].peerId || member.order !== roster[index].order
      )))
        reject("v3 zone roster conflicts");
      return canonicalValue({
        state: canonicalValue({
          version: 3,
          creatorAuthor: state.creatorAuthor,
          creatorPeerId: state.creatorPeerId,
          blockChunks: state.blockChunks,
          outcomes: state.outcomes,
          roster
        }),
        output: operation
      });
    }
    if (action === "commit-outcome-v1") {
      const parsed = outcomeEntries(operation, "binary");
      if (parsed === void 0) reject("v3 zone outcome proof is invalid");
      if (state.outcomes.some(
        (existing) => existing.proof.clientOperationId === parsed.stateOutcome.proof.clientOperationId
      )) {
        reject("v3 zone outcome identity conflicts");
      }
      return canonicalValue({
        state: canonicalValue({
          version: 3,
          creatorAuthor: state.creatorAuthor,
          creatorPeerId: state.creatorPeerId,
          blockChunks: state.blockChunks,
          outcomes: canonicalValue([...state.outcomes, parsed.stateOutcome]),
          roster: state.roster
        }),
        output: parsed.outputOutcome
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
        "version"
      ];
      const inherited = operation.record?.version === 2;
      const recordKeys = inherited ? [
        ...keys.filter((key) => key !== "exactCanonicalApplicationStateBytes"),
        "applicationState",
        "targetAclDigest",
        "targetEpoch"
      ] : keys;
      if (!exactKeys(operation, ["action", "record"]) || !exactKeys(operation.record, recordKeys) || operation.record.kind !== "ts-drp-v3-room-migration-record" || operation.record.version !== 1 && operation.record.version !== 2 || operation.record.archivePolicy !== "retain-source" || operation.record.authorityKind !== "creator-ed25519-registered-vertex-v1")
        reject("invalid migration record");
      if (inherited) {
        const transferred = operation.record.applicationState;
        const isV2Transferred = transferred !== null && typeof transferred === "object" && transferred.version === 2 && exactKeys(transferred, ["version", "creatorAuthor", "creatorPeerId", "blocks", "outcomes", "roster"]) && isCanonicalArray(transferred.blocks);
        const isV3Transferred = transferred !== null && typeof transferred === "object" && transferred.version === 3 && exactKeys(transferred, ["version", "creatorAuthor", "creatorPeerId", "blockChunks", "outcomes", "roster"]) && isCanonicalArray(transferred.blockChunks);
        if (author !== creatorAuthor || operation.record.sourceCreatorAuthor !== creatorAuthor || operation.record.targetCreatorAuthor !== creatorAuthor || operation.record.targetEpoch !== 0 || !isV2Transferred && !isV3Transferred || transferred.creatorAuthor !== creatorAuthor || transferred.creatorPeerId !== creatorPeerId || !isCanonicalArray(transferred.outcomes) || !isCanonicalArray(transferred.roster) || state.outcomes.length !== 0 || state.roster.length !== transferred.roster.length || state.roster.some(
          (member, index) => member.author !== transferred.roster[index].author || member.peerId !== transferred.roster[index].peerId || member.order !== transferred.roster[index].order
        ))
          reject("invalid inherited migration state");
        const currentBlocks = flattenChunks(state.blockChunks);
        let transferredBlocks;
        let inheritedBlockChunks = state.blockChunks;
        if (isV2Transferred) {
          transferredBlocks = transferred.blocks;
        } else {
          const validatedChunks = [];
          const flattened = [];
          let prevId = void 0;
          for (const candidateChunk of transferred.blockChunks) {
            if (!isCanonicalArray(candidateChunk) || candidateChunk.length === 0 || candidateChunk.length > CHUNK_MAX)
              reject("invalid inherited migration state");
            const cleanChunk = [];
            for (const candidateBlock of candidateChunk) {
              const cleanBlock = blockValue(candidateBlock, false);
              if (cleanBlock === void 0 || prevId !== void 0 && compareText(prevId, cleanBlock.id) >= 0)
                reject("invalid inherited migration state");
              prevId = cleanBlock.id;
              cleanChunk.push(cleanBlock);
              flattened.push(cleanBlock);
            }
            validatedChunks.push(canonicalValue(cleanChunk));
          }
          transferredBlocks = flattened;
          inheritedBlockChunks = canonicalValue(validatedChunks);
        }
        if (currentBlocks.length !== transferredBlocks.length || currentBlocks.some(
          (block, index) => block.id !== transferredBlocks[index].id || block.kind !== transferredBlocks[index].kind || block.x !== transferredBlocks[index].x || block.y !== transferredBlocks[index].y
        ))
          reject("invalid inherited migration state");
        const ids = identitySet();
        const outcomes = [];
        for (const candidate of transferred.outcomes) {
          const parsed = outcomeEntries(candidate, isV3Transferred ? "hex" : "binary");
          if (parsed === void 0 || ids.has(parsed.stateOutcome.proof.clientOperationId))
            reject("invalid inherited outcome identity");
          ids.add(parsed.stateOutcome.proof.clientOperationId);
          outcomes.push(parsed.stateOutcome);
        }
        return canonicalValue({
          state: canonicalValue({
            version: 3,
            creatorAuthor: state.creatorAuthor,
            creatorPeerId: state.creatorPeerId,
            blockChunks: inheritedBlockChunks,
            outcomes: canonicalValue(outcomes),
            roster: state.roster
          }),
          output: null
        });
      }
      return canonicalValue({ state, output: null });
    }
    if (action === "migrationActivation") {
      if (!exactKeys(operation, ["action", "decision"]) || operation.decision === null || typeof operation.decision !== "object" || isCanonicalArray(operation.decision)) {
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
  reducers: { "applicationBatch": applicationBatchReducer, "causalJoin": causalJoinReducer, "commit-outcome-v1": commitOutcomeReducer, "installRoster": installRosterReducer, "migrationActivation": migrationActivationReducer, "migrationRecord": migrationRecordReducer, "placeBlock": placeBlockReducer }
};
