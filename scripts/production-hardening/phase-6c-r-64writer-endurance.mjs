/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc -- Plain JavaScript CLI runner for Phase 6c-r / R10 64-writer continuous endurance gate. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { partitionWriterIndices, runR10ShardedCoordinator } from "./r10-sharded-runtime.mjs";
import {
	D110A_ABSOLUTE_LIMIT_BYTES,
	D110A_SLOPE_LIMIT_BYTES,
} from "../../tests/fixtures/phase-6c/retained-heap-contract.ts";
import { workspacePackageImportHook } from "../../tests/fixtures/shared/workspace-package-subprocess.mjs";

export { partitionWriterIndices };

// Phase 6c-r / Slice 10 (R10): Genuine 64-active-writer continuous same-room endurance harness.
// Exercises a single production V3 Grid room with 64 distinct Ed25519 writer identities on native
// SQLite storage, rotating 8-writer offline cohorts (including 2 displaced operations per epoch
// exercising real plan -> fence -> rebase replacement), creator close -> verified adoption ->
// explicit bounded recovery-pool lull retirement, periodic creator cold restarts, fresh-process
// `--expose-gc` post-GC heap sampling, exact `maintenanceProofBytes` / `ordinaryProofBytes`
// headroom tracking, and exact SHA-256 semantic digest convergence across creator and all writers.
export const R10_WRITERS = 64;
export const R10_SUPPORTED_WRITERS = Object.freeze([64, 128, 256]);
export const R10_OFFLINE_COHORT_SIZE = 8;
export const R10_DISPLACED_PER_EPOCH = 2;
export const R10_DEFAULT_CI_EPOCHS = 8;
export const R10_ACCEPTANCE_EPOCHS = 100;
export const R10_ABSOLUTE_HEAP_LIMIT_BYTES = D110A_ABSOLUTE_LIMIT_BYTES; // 512,000,000 bytes
export const R10_MAINTENANCE_PROOF_LIMIT_BYTES = 4_194_304; // 4 MiB
export const R10_ORDINARY_PROOF_LIMIT_BYTES = 1_310_720; // 1.25 MiB
export const R10_ACCEPTANCE_SLOPE_LIMIT_BYTES = D110A_SLOPE_LIMIT_BYTES; // 165,161 bytes/epoch
export const R10_CI_SLOPE_LIMIT_BYTES = 2 * 1024 * 1024; // 2 MiB/epoch for short (<64) CI windows
export const R10_RESTART_EVERY_DEFAULT = 10;
export const R10_DEFAULT_WRITER_SHARDS = 7;
export const R10_MODES = Object.freeze(["single", "sharded"]);
export const R10_STORAGE_LAYOUTS = Object.freeze(["legacy", "room-database"]);

const BYTES_PER_MIB = 1024 * 1024;
const REPOSITORY_ROOT = resolve(import.meta.dirname, "../..");
const RESULT_MARKER = "__R10_RESULT_JSON__:";

function built(relativePath) {
	const fullPath = resolve(REPOSITORY_ROOT, relativePath);
	if (!existsSync(fullPath) || readFileSync(fullPath).byteLength === 0) {
		throw new TypeError(`R10_BUILT_TARGET_MISSING:${relativePath}`);
	}
	return fullPath;
}

function expectedWorkspaceImports() {
	return Object.freeze({
		"@ts-drp/blueprint-catalog": built("packages/blueprint-catalog/dist/src/index.js"),
		"@ts-drp/blueprint-catalog/bytes": built("packages/blueprint-catalog/dist/src/bytes.js"),
		"@ts-drp/canonical": built("packages/canonical/dist/src/index.js"),
		"@ts-drp/canonical/exact": built("packages/canonical/dist/src/exact.js"),
		"@ts-drp/canonical/resource": built("packages/canonical/dist/src/resource.js"),
		"@ts-drp/compaction": built("packages/compaction/dist/src/index.js"),
		"@ts-drp/control-plane": built("packages/control-plane/dist/src/index.js"),
		"@ts-drp/ephemeral": built("packages/ephemeral/dist/src/index.js"),
		"@ts-drp/errors": built("packages/errors/dist/src/index.js"),
		"@ts-drp/example-v3-room": built("examples/v3-room/src/index.ts"),
		"@ts-drp/issuance-store": built("packages/issuance-store/dist/src/index.js"),
		"@ts-drp/issuance-store/maintenance": built("packages/issuance-store/dist/src/maintenance.js"),
		"@ts-drp/keychain/finality": built("packages/keychain/dist/src/finality.js"),
		"@ts-drp/live-journal": built("packages/live-journal/dist/src/index.js"),
		"@ts-drp/message-queue": built("packages/message-queue/dist/src/index.js"),
		"@ts-drp/node": built("packages/node/dist/src/index.js"),
		"@ts-drp/node/v3-live": built("packages/node/dist/src/v3-live.js"),
		"@ts-drp/node/v3-room": built("packages/node/dist/src/v3-room.js"),
		"@ts-drp/outcome-commit": built("packages/outcome-commit/dist/src/index.js"),
		"@ts-drp/protocol-v3": built("packages/protocol-v3/dist/src/public.js"),
		"@ts-drp/storage": built("packages/storage/dist/src/index.js"),
		"@ts-drp/storage-browser": built("packages/storage-browser/dist/src/index.js"),
		"@ts-drp/storage-browser/issuance": built("packages/storage-browser/dist/src/issuance.js"),
		"@ts-drp/storage-browser/live-journal": built("packages/storage-browser/dist/src/live-journal.js"),
		"@ts-drp/storage-browser/room-head": built("packages/storage-browser/dist/src/room-head.js"),
		"@ts-drp/storage-browser/seal-evidence": built("packages/storage-browser/dist/src/seal-evidence.js"),
		"@ts-drp/storage-browser/seal-signing": built("packages/storage-browser/dist/src/seal-signing.js"),
		"@ts-drp/storage-browser/seal-vote": built("packages/storage-browser/dist/src/seal-vote.js"),
		"@ts-drp/storage-browser/snapshot-transfer": built("packages/storage-browser/dist/src/snapshot-transfer.js"),
		"@ts-drp/storage-node": built("packages/storage-node/dist/src/index.js"),
		"@ts-drp/storage-node/room-head": built("packages/storage-node/dist/src/room-head.js"),
		"@ts-drp/storage-node/v3-room-host": built("packages/storage-node/dist/src/v3-room-host.js"),
		"@ts-drp/types": built("packages/types/dist/src/index.js"),
	});
}

function hex(bytes) {
	return Buffer.from(bytes).toString("hex");
}

function required(value, label = "R10_REQUIRED_VALUE") {
	if (value === undefined || value === null) throw new TypeError(label);
	return value;
}

function maxOf(values) {
	let max = 0;
	for (let i = 0; i < values.length; i += 1) {
		const v = values[i];
		if (v > max) max = v;
	}
	return max;
}

function percentile(values, p) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((left, right) => left - right);
	const index = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
	return sorted[index] ?? 0;
}

export function r10OlsSlope(samples, select) {
	const count = samples.length;
	if (count < 2) throw new TypeError("R10_SLOPE_WINDOW_INVALID");
	let sumX = 0;
	let sumY = 0;
	let sumXY = 0;
	let sumXX = 0;
	for (const sample of samples) {
		const x = sample.epoch;
		const y = select(sample);
		sumX += x;
		sumY += y;
		sumXY += x * y;
		sumXX += x * x;
	}
	const denominator = count * sumXX - sumX * sumX;
	if (denominator === 0) throw new TypeError("R10_SLOPE_WINDOW_INVALID");
	return (count * sumXY - sumX * sumY) / denominator;
}

/**
 * First sample of the window whose memory growth is gated. Retained history fills until epoch 6, so a window that
 * starts earlier measures the fill, not a leak. At least five samples stay in the window when the run is long enough.
 * @param sampleCount - Samples of the run, one per epoch including epoch 0.
 * @returns The index of the first sample of the window.
 */
export function r10SteadyStart(sampleCount) {
	return Math.max(4, Math.min(6, sampleCount - 5), Math.floor(sampleCount / 2));
}

export function r10SemanticDigest(epochs) {
	const hash = createHash("sha256");
	for (const entry of epochs) {
		hash.update(
			`${entry.epoch}\t${entry.anchorDigest}\t${entry.worldDigest}\t${entry.admittedMoves}\t${entry.recoveredDisplaced}\n`,
			"utf8"
		);
	}
	return hash.digest("hex");
}

// Validates one complete R10 64-writer same-room endurance report without trusting precomputed
// slopes or pass booleans. Never relaxes the 512 MB heap ceiling, 4 MiB maintenanceProofBytes cap,
// or 64-writer / convergence invariants.
export function evaluateR10Report(report) {
	if (report === null || typeof report !== "object") throw new TypeError("R10_REPORT_INVALID");
	const {
		writers,
		targetEpochs,
		completedTransitions,
		totalMovesAdmitted,
		totalOfflineCohortReturns,
		totalDisplacedRecovered,
		offlineCohortSize = R10_OFFLINE_COHORT_SIZE,
		displacedPerEpoch = R10_DISPLACED_PER_EPOCH,
		creatorRestarts,
		creatorLullsMaintained,
		digestMismatches,
		proofExhaustions,
		peakMaintenanceProofBytes,
		peakOrdinaryProofBytes,
		epochRecords,
		samples,
		semanticDigest,
	} = report;

	if (!R10_SUPPORTED_WRITERS.includes(writers)) throw new TypeError(`R10_WRITER_COUNT_INVALID:${String(writers)}`);
	if (report.mode !== undefined && report.mode !== "single" && report.mode !== "sharded") {
		throw new TypeError(`R10_MODE_INVALID:${String(report.mode)}`);
	}
	const zoneCount = writers / R10_WRITERS;
	if (zoneCount > 1 && report.mode === "single") {
		throw new TypeError(`R10_SINGLE_MODE_WRITERS_UNSUPPORTED:${String(writers)}`);
	}
	const singleZoneTopology = report.mode === "single" ? "single-room-single-process" : "single-room-sharded";
	const topology = report.topology ?? (zoneCount === 1 ? singleZoneTopology : "multi-zone-sharded");
	if (zoneCount > 1 && topology !== "multi-zone-sharded") {
		throw new TypeError(`R10_TOPOLOGY_WRITER_MISMATCH:${String(topology)}:zones=${String(zoneCount)}`);
	}
	if (zoneCount === 1 && topology !== "single-room-single-process" && topology !== "single-room-sharded") {
		throw new TypeError(`R10_TOPOLOGY_WRITER_MISMATCH:${String(topology)}:zones=1`);
	}
	if (zoneCount === 1 && report.mode === "single" && topology !== "single-room-single-process") {
		throw new TypeError(`R10_TOPOLOGY_MODE_MISMATCH:${String(topology)}:mode=single`);
	}
	if (zoneCount === 1 && report.mode === "sharded" && topology !== "single-room-sharded") {
		throw new TypeError(`R10_TOPOLOGY_MODE_MISMATCH:${String(topology)}:mode=sharded`);
	}
	const expectedProofScope =
		zoneCount === 1 ? "single-room-live-v3" : "per-zone-64w-live-v3-plus-global-wave3-carriers";
	const proofScope = report.proofScope ?? expectedProofScope;
	if (proofScope !== expectedProofScope) {
		throw new TypeError(`R10_PROOF_SCOPE_MISMATCH:${String(proofScope)}!=${expectedProofScope}`);
	}
	const minOfflineCohortSize = R10_OFFLINE_COHORT_SIZE * zoneCount;
	const maxOfflineCohortSize = (R10_WRITERS - 1) * zoneCount;
	const minDisplacedPerEpoch = R10_DISPLACED_PER_EPOCH * zoneCount;
	if (
		!Number.isSafeInteger(offlineCohortSize) ||
		offlineCohortSize < minOfflineCohortSize ||
		offlineCohortSize > maxOfflineCohortSize
	) {
		throw new TypeError(
			`R10_OFFLINE_COHORT_SIZE_INVALID:${String(offlineCohortSize)} not in [${String(minOfflineCohortSize)},${String(maxOfflineCohortSize)}]`
		);
	}
	if (
		!Number.isSafeInteger(displacedPerEpoch) ||
		displacedPerEpoch < minDisplacedPerEpoch ||
		displacedPerEpoch > offlineCohortSize
	) {
		throw new TypeError(
			`R10_DISPLACED_PER_EPOCH_INVALID:${String(displacedPerEpoch)} not in [${String(minDisplacedPerEpoch)},${String(offlineCohortSize)}]`
		);
	}
	if (!Number.isSafeInteger(targetEpochs) || targetEpochs < 4) {
		throw new TypeError(`R10_TARGET_EPOCHS_INVALID:${String(targetEpochs)}`);
	}
	if (completedTransitions !== targetEpochs) {
		throw new TypeError(`R10_TRANSITIONS_INCOMPLETE:${String(completedTransitions)}/${String(targetEpochs)}`);
	}
	if (topology === "multi-zone-sharded") {
		const carriers = report.wave3CarrierTelemetry;
		if (carriers === undefined) {
			throw new TypeError("R10_WAVE3_CARRIERS_REQUIRED");
		}
		if (
			typeof carriers !== "object" ||
			carriers === null ||
			carriers.writers !== writers ||
			carriers.verifiedColumnarEpochs !== targetEpochs + 1 ||
			!Number.isFinite(carriers.aclV4Bytes) ||
			carriers.aclV4Bytes <= 0 ||
			!Number.isFinite(carriers.frontiersV4Bytes) ||
			carriers.frontiersV4Bytes <= 0 ||
			!Number.isFinite(carriers.lastSnapshotV2Bytes) ||
			carriers.lastSnapshotV2Bytes <= 0 ||
			!Number.isFinite(carriers.lastSvV2FrameBytes) ||
			carriers.lastSvV2FrameBytes <= 0
		) {
			throw new TypeError("R10_WAVE3_CARRIERS_INVALID");
		}
	}

	const expectedMoves = writers * (targetEpochs + 1);
	if (totalMovesAdmitted !== expectedMoves) {
		throw new TypeError(`R10_MOVES_ACCOUNTING_INVALID:${String(totalMovesAdmitted)}!=${String(expectedMoves)}`);
	}
	const expectedOfflineReturns = offlineCohortSize * targetEpochs;
	if (totalOfflineCohortReturns !== expectedOfflineReturns) {
		throw new TypeError(
			`R10_OFFLINE_RETURNS_INVALID:${String(totalOfflineCohortReturns)}!=${String(expectedOfflineReturns)}`
		);
	}
	const expectedDisplaced = displacedPerEpoch * targetEpochs;
	if (totalDisplacedRecovered !== expectedDisplaced) {
		throw new TypeError(
			`R10_DISPLACED_REBASE_INVALID:${String(totalDisplacedRecovered)}!=${String(expectedDisplaced)}`
		);
	}
	if (digestMismatches !== 0) {
		throw new TypeError(`R10_SEMANTIC_DIGEST_MISMATCH:${String(digestMismatches)}`);
	}
	if (proofExhaustions !== 0) {
		throw new TypeError(`R10_PROOF_EXHAUSTION_OCCURRED:${String(proofExhaustions)}`);
	}
	if (!Number.isSafeInteger(creatorLullsMaintained) || creatorLullsMaintained <= 0) {
		throw new TypeError(`R10_LULL_RETIREMENT_ABSENT:${String(creatorLullsMaintained)}`);
	}
	if (
		!Number.isFinite(peakMaintenanceProofBytes) ||
		peakMaintenanceProofBytes <= 0 ||
		peakMaintenanceProofBytes > R10_MAINTENANCE_PROOF_LIMIT_BYTES
	) {
		throw new TypeError(
			`R10_MAINTENANCE_PROOF_CAP_BREACH:${String(peakMaintenanceProofBytes)}/${String(R10_MAINTENANCE_PROOF_LIMIT_BYTES)}`
		);
	}
	if (
		!Number.isFinite(peakOrdinaryProofBytes) ||
		peakOrdinaryProofBytes <= 0 ||
		peakOrdinaryProofBytes > R10_ORDINARY_PROOF_LIMIT_BYTES
	) {
		throw new TypeError(
			`R10_ORDINARY_PROOF_CAP_BREACH:${String(peakOrdinaryProofBytes)}/${String(R10_ORDINARY_PROOF_LIMIT_BYTES)}`
		);
	}
	if (!Array.isArray(epochRecords) || epochRecords.length !== targetEpochs + 1) {
		throw new TypeError("R10_EPOCH_RECORDS_COUNT_INVALID");
	}
	if (semanticDigest !== r10SemanticDigest(epochRecords)) {
		throw new TypeError("R10_SEMANTIC_DIGEST_INVALID");
	}
	const seenAnchors = new Set();
	for (let index = 0; index < epochRecords.length; index += 1) {
		const entry = epochRecords[index];
		if (entry.epoch !== index) throw new TypeError(`R10_EPOCH_ORDER_INVALID:${String(entry.epoch)}!=${String(index)}`);
		if (typeof entry.anchorDigest !== "string" || entry.anchorDigest.length === 0) {
			throw new TypeError(`R10_ANCHOR_MISSING:${String(index)}`);
		}
		if (seenAnchors.has(entry.anchorDigest)) {
			throw new TypeError(`R10_ANCHOR_DUPLICATE:${entry.anchorDigest}`);
		}
		seenAnchors.add(entry.anchorDigest);
	}

	const validateSampleSeries = (series, labelPrefix) => {
		if (!Array.isArray(series) || series.length !== targetEpochs + 1) {
			throw new TypeError(`${labelPrefix}R10_HEAP_SAMPLES_COUNT_INVALID`);
		}
		for (let index = 0; index < series.length; index += 1) {
			const sample = series[index];
			if (sample.epoch !== index || sample.postGc !== true || sample.gcTurns < 3) {
				throw new TypeError(`${labelPrefix}R10_HEAP_SAMPLE_INVALID:${String(index)}`);
			}
			const { heapUsed, arrayBuffers, ownedBytes, rss } = sample.memory;
			if (
				!Number.isFinite(heapUsed) ||
				!Number.isFinite(arrayBuffers) ||
				!Number.isFinite(ownedBytes) ||
				!Number.isFinite(rss)
			) {
				throw new TypeError(`${labelPrefix}R10_MEMORY_ACCOUNTING_INVALID:${String(index)}`);
			}
			if (ownedBytes !== heapUsed + arrayBuffers) {
				throw new TypeError(`${labelPrefix}R10_OWNED_BYTES_ACCOUNTING_INVALID:${String(index)}`);
			}
			if (heapUsed >= R10_ABSOLUTE_HEAP_LIMIT_BYTES) {
				throw new TypeError(`${labelPrefix}R10_HEAP_ABSOLUTE_EXCEEDED:${String(heapUsed)}`);
			}
			if (ownedBytes >= R10_ABSOLUTE_HEAP_LIMIT_BYTES) {
				throw new TypeError(`${labelPrefix}R10_OWNED_BYTES_ABSOLUTE_EXCEEDED:${String(ownedBytes)}`);
			}
		}
		const localSteadyStart = r10SteadyStart(series.length);
		const localSteadyWindow = series.slice(localSteadyStart);
		return {
			arrayBufferSlope: r10OlsSlope(localSteadyWindow, ({ memory }) => memory.arrayBuffers),
			heapSlope: r10OlsSlope(localSteadyWindow, ({ memory }) => memory.heapUsed),
			maximumHeapUsed: Math.max(...series.map(({ memory }) => memory.heapUsed)),
			maximumOwnedBytes: Math.max(...series.map(({ memory }) => memory.ownedBytes)),
			maximumRss: Math.max(...series.map(({ memory }) => memory.rss)),
			ownedBytesSlope: r10OlsSlope(localSteadyWindow, ({ memory }) => memory.ownedBytes),
			steadyStart: localSteadyStart,
			steadyWindowLength: localSteadyWindow.length,
		};
	};

	const primaryStats = validateSampleSeries(samples, "");
	const steadyStart = primaryStats.steadyStart;
	const steadyWindow = samples.slice(steadyStart);
	let heapSlope = primaryStats.heapSlope;
	let arrayBufferSlope = primaryStats.arrayBufferSlope;
	let ownedBytesSlope = primaryStats.ownedBytesSlope;
	let maximumHeapUsed = primaryStats.maximumHeapUsed;
	let maximumOwnedBytes = primaryStats.maximumOwnedBytes;
	let maximumRss = primaryStats.maximumRss;
	if (topology === "multi-zone-sharded") {
		if (!Array.isArray(report.zoneSamples) || report.zoneSamples.length !== zoneCount) {
			throw new TypeError("R10_ZONE_SAMPLES_REQUIRED");
		}
		// Independently recompute slopes and absolute peaks from every zone's raw samples without
		// trusting precomputed summary metadata.
		for (let z = 0; z < report.zoneSamples.length; z += 1) {
			const zoneStats = validateSampleSeries(report.zoneSamples[z], `ZONE_${String(z)}:`);
			heapSlope = Math.max(heapSlope, zoneStats.heapSlope);
			arrayBufferSlope = Math.max(arrayBufferSlope, zoneStats.arrayBufferSlope);
			ownedBytesSlope = Math.max(ownedBytesSlope, zoneStats.ownedBytesSlope);
			maximumHeapUsed = Math.max(maximumHeapUsed, zoneStats.maximumHeapUsed);
			maximumOwnedBytes = Math.max(maximumOwnedBytes, zoneStats.maximumOwnedBytes);
			maximumRss = Math.max(maximumRss, zoneStats.maximumRss);
		}
	}
	const slopeLimit = targetEpochs >= 64 ? R10_ACCEPTANCE_SLOPE_LIMIT_BYTES : R10_CI_SLOPE_LIMIT_BYTES;
	if (heapSlope > slopeLimit) {
		throw new TypeError(`R10_HEAP_SLOPE_EXCEEDED:${Math.round(heapSlope)}>${String(slopeLimit)}`);
	}
	if (ownedBytesSlope > slopeLimit) {
		throw new TypeError(`R10_OWNED_BYTES_SLOPE_EXCEEDED:${Math.round(ownedBytesSlope)}>${String(slopeLimit)}`);
	}
	if (arrayBufferSlope > slopeLimit) {
		throw new TypeError(`R10_ARRAY_BUFFER_SLOPE_EXCEEDED:${Math.round(arrayBufferSlope)}>${String(slopeLimit)}`);
	}
	if (maximumHeapUsed >= R10_ABSOLUTE_HEAP_LIMIT_BYTES) {
		throw new TypeError(`R10_HEAP_ABSOLUTE_EXCEEDED:${String(maximumHeapUsed)}`);
	}
	if (maximumOwnedBytes >= R10_ABSOLUTE_HEAP_LIMIT_BYTES) {
		throw new TypeError(`R10_OWNED_BYTES_ABSOLUTE_EXCEEDED:${String(maximumOwnedBytes)}`);
	}

	return Object.freeze({
		// Same-room R10 acceptance eligibility applies strictly to single-room runs, never multi-zone throughput runs.
		acceptanceEligible: targetEpochs >= R10_ACCEPTANCE_EPOCHS && zoneCount === 1 && topology !== "multi-zone-sharded",
		arrayBufferSlope,
		completedTransitions,
		creatorRestarts,
		creatorLullsMaintained,
		digestMismatches,
		heapSlope,
		maintenanceProofHeadroomBytes: R10_MAINTENANCE_PROOF_LIMIT_BYTES - peakMaintenanceProofBytes,
		maximumHeapUsed,
		maximumOwnedBytes,
		maximumRss,
		ordinaryProofHeadroomBytes: R10_ORDINARY_PROOF_LIMIT_BYTES - peakOrdinaryProofBytes,
		ownedBytesSlope,
		peakMaintenanceProofBytes,
		peakOrdinaryProofBytes,
		proofScope,
		semanticDigest,
		slopeLimit,
		steadyWindowEpochs: steadyWindow.length,
		steadyWindowStartEpoch: steadyStart,
		topology,
		totalDisplacedRecovered,
		totalMovesAdmitted,
		totalOfflineCohortReturns,
		zoneCount,
	});
}

async function postGcReading() {
	if (typeof globalThis.gc !== "function") throw new TypeError("R10_EXPOSE_GC_REQUIRED");
	for (let turn = 0; turn < 3; turn += 1) {
		globalThis.gc();
		await new Promise((done) => setImmediate(done));
	}
	const memory = process.memoryUsage();
	if (memory.arrayBuffers > memory.external) throw new TypeError("R10_MEMORY_ACCOUNTING_INVALID");
	return Object.freeze({
		arrayBuffers: memory.arrayBuffers,
		external: memory.external,
		heapUsed: memory.heapUsed,
		ownedBytes: memory.heapUsed + memory.arrayBuffers,
		rss: memory.rss,
	});
}

const SQLITE_FAMILY_SUFFIX = Object.freeze({
	ahe: "",
	issuance: ".drp-issuance-v1.sqlite",
	journal: ".drp-live-journal-v1.sqlite",
	signing: "",
	snapshots: ".drp-snapshot-quarantine-v1.sqlite",
});

function sqliteStoreFile(directory, family, name) {
	const digest = createHash("sha256")
		.update(JSON.stringify([family, name]))
		.digest("hex");
	return join(directory, `${digest}.sqlite${SQLITE_FAMILY_SUFFIX[family] ?? ""}`);
}

function sqliteRoomDatabaseFile(directory, name) {
	const room = name.endsWith("--ahe") && name.length > 5 ? name.slice(0, -5) : name;
	const digest = createHash("sha256")
		.update(JSON.stringify(["room-database", room]))
		.digest("hex");
	return join(directory, `${digest}.sqlite`);
}

function directoryByteTotal(directory) {
	let files = 0;
	let bytes = 0;
	for (const name of readdirSync(directory)) {
		const stat = statSync(join(directory, name));
		if (stat.isFile()) {
			files += 1;
			bytes += stat.size;
		}
	}
	return Object.freeze({ bytes, files });
}

function createLoopbackNetworkNode(peerId, publishMessage) {
	const topics = new Set();
	return {
		peerId,
		membershipVerifier: undefined,
		start: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		restart: () => Promise.resolve(),
		isDialable: () => Promise.resolve(true),
		changeTopicScoreParams: () => undefined,
		removeTopicScoreParams: () => undefined,
		subscribe: (topic) => topics.add(topic),
		unsubscribe: (topic) => topics.delete(topic),
		connectToBootstraps: () => Promise.resolve(),
		connect: () => Promise.resolve(),
		disconnect: () => Promise.resolve(),
		getPeerMultiaddrs: () => Promise.resolve([]),
		getBootstrapNodes: () => [],
		getSubscribedTopics: () => [...topics],
		getMultiaddrs: () => ["/ip4/127.0.0.1/tcp/1"],
		getAllPeers: () => [],
		getGroupPeers: () => [],
		broadcastMessage: () => Promise.resolve(),
		publishMessage,
		sendMessage: () => Promise.resolve(),
		sendMessageToRandomPeer: () => Promise.resolve(),
		sendGroupMessage: () => Promise.resolve(),
		subscribeToMessageQueue: () => undefined,
		onGroupPeerChange: () => () => undefined,
		gossipTopicFor: (message) => message.objectId,
	};
}

// Leak-free in-process loopback bridge for genuine SnapshotChunkProtocolPort streams.
// Retains zero historical frames across epochs so 100-transition × 63-writer runs measure
// product retention rather than test-harness frame buffers.
function createLoopbackSnapshotBridge(creatorPeerId, peerIds) {
	let serverHandler;
	const createServerPort = () => ({
		localPeerId: creatorPeerId,
		connectedPeers: () => peerIds.slice(1),
		close: () => {
			serverHandler = undefined;
			return Promise.resolve();
		},
		open: () => Promise.reject(new TypeError("R10_SERVER_PORT_OPEN_UNUSED")),
		serve: (handler) => {
			serverHandler = handler;
			return () => {
				if (serverHandler === handler) serverHandler = undefined;
			};
		},
	});
	const createClientPort = (localPeerId) => ({
		localPeerId,
		connectedPeers: () => [creatorPeerId],
		close: () => Promise.resolve(),
		serve: () => () => undefined,
		open: (targetPeerId) => {
			if (targetPeerId !== creatorPeerId) {
				return Promise.reject(new TypeError(`R10_UNKNOWN_SNAPSHOT_PEER:${targetPeerId}`));
			}
			const responses = [];
			let closed = false;
			return Promise.resolve({
				peerId: targetPeerId,
				abort: () => {
					closed = true;
				},
				close: () => {
					closed = true;
					return Promise.resolve();
				},
				read: (maxBytes, readOptions) =>
					Promise.resolve().then(() => {
						readOptions.signal.throwIfAborted();
						if (closed) throw new TypeError("R10_SNAPSHOT_STREAM_CLOSED");
						const frame = responses.shift();
						if (frame === undefined) throw new TypeError("R10_SNAPSHOT_STREAM_EMPTY");
						if (frame.byteLength > maxBytes) throw new TypeError("R10_SNAPSHOT_FRAME_EXCEEDS_MAX");
						return frame;
					}),
				write: async (bytes, writeOptions) => {
					writeOptions.signal.throwIfAborted();
					if (closed) throw new TypeError("R10_SNAPSHOT_STREAM_CLOSED");
					const handler = serverHandler;
					if (handler === undefined) throw new TypeError("R10_SNAPSHOT_SERVER_ABSENT");
					const requestQueue = [new Uint8Array(bytes)];
					let inboundClosed = false;
					const inbound = {
						peerId: localPeerId,
						abort: () => {
							inboundClosed = true;
						},
						close: () => {
							inboundClosed = true;
							return Promise.resolve();
						},
						read: (maxBytes) => {
							if (inboundClosed) return Promise.reject(new TypeError("R10_INBOUND_CLOSED"));
							const next = requestQueue.shift();
							if (next === undefined || next.byteLength > maxBytes) {
								return Promise.reject(new TypeError("R10_INBOUND_FRAME_INVALID"));
							}
							return Promise.resolve(next);
						},
						write: (responseBytes) => {
							if (inboundClosed) return Promise.reject(new TypeError("R10_INBOUND_CLOSED"));
							responses.push(new Uint8Array(responseBytes));
							return Promise.resolve();
						},
					};
					await handler(inbound);
				},
			});
		},
	});
	return Object.freeze({ createClientPort, createServerPort });
}

function parseConfig() {
	const argv = process.argv.slice(2);
	const flagValue = (name) => {
		const index = argv.indexOf(`--${name}`);
		return index >= 0 ? argv[index + 1] : undefined;
	};
	const writers = Number(flagValue("writers") ?? process.env.R10_WRITERS ?? R10_WRITERS);
	if (!R10_SUPPORTED_WRITERS.includes(writers)) {
		throw new TypeError(`R10_WRITER_COUNT_INVALID:${String(writers)}`);
	}
	const targetEpochs = Number(flagValue("epochs") ?? process.env.R10_EPOCHS ?? R10_DEFAULT_CI_EPOCHS);
	const restartEvery = Number(flagValue("restart-every") ?? process.env.R10_RESTART_EVERY ?? R10_RESTART_EVERY_DEFAULT);
	const outPath = flagValue("out") ?? process.env.R10_OUT;
	const verbose = argv.includes("--verbose") || process.env.R10_VERBOSE === "1";
	const mode = flagValue("mode") ?? process.env.R10_MODE ?? "single";
	const defaultInstallConcurrency = mode === "sharded" ? 2 : 4;
	const installConcurrency = Number(
		flagValue("install-concurrency") ?? process.env.R10_INSTALL_CONCURRENCY ?? defaultInstallConcurrency
	);
	const zoneCount = writers / R10_WRITERS;
	const defaultWriterShards = writers === R10_WRITERS ? R10_DEFAULT_WRITER_SHARDS : zoneCount === 2 ? 14 : 12;
	const writerShards = Number(flagValue("writer-shards") ?? process.env.R10_WRITER_SHARDS ?? defaultWriterShards);
	const storageLayout = flagValue("storage-layout") ?? process.env.R10_STORAGE_LAYOUT ?? "legacy";
	const relayHost = flagValue("relay-host") ?? process.env.R10_RELAY_HOST ?? "127.0.0.1";
	const relayPort = Number(flagValue("relay-port") ?? process.env.R10_RELAY_PORT ?? 0);
	const remoteHostsRaw = flagValue("remote-hosts") ?? process.env.R10_REMOTE_HOSTS ?? "";
	const remoteHosts = remoteHostsRaw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	if (!Number.isSafeInteger(targetEpochs) || targetEpochs < 4) {
		throw new TypeError(`R10_EPOCHS_INVALID:${String(targetEpochs)}`);
	}
	if (!Number.isSafeInteger(restartEvery) || restartEvery < 1) {
		throw new TypeError(`R10_RESTART_EVERY_INVALID:${String(restartEvery)}`);
	}
	if (!Number.isSafeInteger(installConcurrency) || installConcurrency < 1 || installConcurrency > 64) {
		throw new TypeError(`R10_INSTALL_CONCURRENCY_INVALID:${String(installConcurrency)}`);
	}
	if (!R10_MODES.includes(mode)) {
		throw new TypeError(`R10_MODE_INVALID:${String(mode)}`);
	}
	if (mode === "single" && writers !== R10_WRITERS && !argv.includes("--single-room-rollover")) {
		throw new TypeError(`R10_SINGLE_MODE_WRITERS_UNSUPPORTED:${String(writers)}`);
	}
	if (!Number.isSafeInteger(writerShards) || writerShards < zoneCount || writerShards > writers - zoneCount) {
		throw new TypeError(`R10_WRITER_SHARDS_INVALID:${String(writerShards)}`);
	}
	if (!R10_STORAGE_LAYOUTS.includes(storageLayout)) {
		throw new TypeError(`R10_STORAGE_LAYOUT_INVALID:${String(storageLayout)}`);
	}
	if (!Number.isSafeInteger(relayPort) || relayPort < 0 || relayPort > 65535) {
		throw new TypeError(`R10_RELAY_PORT_INVALID:${String(relayPort)}`);
	}
	return Object.freeze({
		installConcurrency,
		mode,
		outPath,
		relayHost,
		relayPort,
		remoteHosts: Object.freeze(remoteHosts),
		restartEvery,
		storageLayout,
		targetEpochs,
		verbose,
		writerShards,
		writers,
	});
}

async function runPool(items, concurrency, task) {
	let cursor = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (cursor < items.length) {
			const current = items[cursor++];
			await task(current);
		}
	});
	await Promise.all(workers);
}

async function runWorker() {
	const config = parseConfig();
	const singleRollover = process.argv.includes("--single-room-rollover");
	const writers = config.writers;
	const writes = singleRollover ? (await import("./measure-room-writes.mjs")).measureRoomWrites() : undefined;
	let peakForecastBytes = 0,
		unionBytes = 0,
		frontierBytes = 0,
		snapshotBytes = 0,
		canonicalSnapshotBytes = 0;
	const startedAt = performance.now();
	const cpuStart = process.cpuUsage();

	/* eslint-disable import/no-unresolved -- Worker resolves built workspace subpaths via workspacePackageImportHook. */
	const { ed25519 } = await import("@noble/curves/ed25519.js");
	const { decodeCanonical, encodeCanonical, hashDomain } = await import("@ts-drp/canonical");
	const { createRecoverableFinalitySigner } = await import("@ts-drp/keychain/finality");
	const { createV3RoomCreatorInviteMaterial, createV3RoomSession, waitForV3RoomStartupForDiagnostics } = await import(
		"@ts-drp/node/v3-room"
	);
	const { createNodeRoomHeadAuthority } = await import("@ts-drp/storage-node/room-head");
	const storageNodeHostModule = await import("@ts-drp/storage-node/v3-room-host");
	const { V3Envelope } = await import("@ts-drp/types");
	/* eslint-enable import/no-unresolved */
	const esbuild = await import("esbuild");
	const baseTmp = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
	const runDirectory = mkdtempSync(join(baseTmp, "ts-drp-r10-64w-"));
	const bundledZonePath = join(runDirectory, "grid-v3-zone.mjs");
	await esbuild.build({
		bundle: true,
		entryPoints: [resolve(REPOSITORY_ROOT, "scripts/production-hardening/r10-grid.ts")],
		format: "esm",
		outfile: bundledZonePath,
		packages: "external",
		platform: "node",
	});
	const {
		createV3ZoneApplication,
		GRID_ZONE_ROOM_PARAMETERS,
		GRID_ZONE_STATE_LIMIT_BYTES,
		materializeZoneBlocks,
		worldWithDisplacedBlock,
	} = await import(pathToFileURL(bundledZonePath).href);

	// Observe proof byte charges through the read-only __warmProofEvent hook without holding arrays.
	let peakMaintenanceProofBytes = 0;
	let peakOrdinaryProofBytes = 0;
	let peakMaintenanceProofEpoch = -1;
	let peakOrdinaryProofEpoch = -1;
	let proofExhaustions = 0;
	let speculativeLullCommits = 0;
	let speculativeLullAborts = 0;
	let retirementSelections = 0;
	let issuanceBookObservations = 0;

	const previousObserver = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event) => {
		if (event === null || typeof event !== "object") return;
		const kind = event.kind;
		if (kind === "creator-large-room-ordinary") {
			peakForecastBytes = Math.max(peakForecastBytes, event.forecastBytes);
			peakOrdinaryProofBytes = Math.max(peakOrdinaryProofBytes, event.chargedBytes);
		}
		if (kind === "creator-large-room-union") unionBytes = Math.max(unionBytes, event.bytes);
		if (kind === "creator-compact-settlement") frontierBytes = Math.max(frontierBytes, event.bytes);
		if (kind === "creator-compact-proof-snapshot") {
			snapshotBytes = Math.max(snapshotBytes, event.compactBytes);
			canonicalSnapshotBytes = Math.max(canonicalSnapshotBytes, event.canonicalBytes);
		}
		if (kind === "creator-issuance-maintenance-book") {
			issuanceBookObservations += 1;
			if (event.outcome !== "charged") proofExhaustions += 1;
			const charged = Number(event.chargedBytes ?? 0);
			const maxBytes = Number(event.maxBytes ?? 0);
			if (
				maxBytes === R10_MAINTENANCE_PROOF_LIMIT_BYTES ||
				(singleRollover && maxBytes > R10_MAINTENANCE_PROOF_LIMIT_BYTES)
			) {
				if (charged > peakMaintenanceProofBytes) {
					peakMaintenanceProofBytes = charged;
					peakMaintenanceProofEpoch = Number(event.epoch ?? peakMaintenanceProofEpoch);
				}
			} else if (singleRollover || maxBytes === R10_ORDINARY_PROOF_LIMIT_BYTES) {
				if (charged > peakOrdinaryProofBytes) {
					peakOrdinaryProofBytes = charged;
					peakOrdinaryProofEpoch = Number(event.epoch ?? peakOrdinaryProofEpoch);
				}
			}
		} else if (kind === "ordinary-readiness-source-upgrade" && event.outcome === "captured") {
			const charged = Number(event.chargedBytes ?? 0);
			if (charged > peakOrdinaryProofBytes) {
				peakOrdinaryProofBytes = charged;
				peakOrdinaryProofEpoch = Number(event.epoch ?? peakOrdinaryProofEpoch);
			}
		} else if (kind === "closed-retirement-selection") {
			retirementSelections += 1;
			const charged = Number(event.proofChargedBytes ?? 0);
			if (charged > peakMaintenanceProofBytes) {
				peakMaintenanceProofBytes = charged;
				peakMaintenanceProofEpoch = Number(event.epoch ?? peakMaintenanceProofEpoch);
			}
		} else if (kind === "recovery-pool-lull-speculative-commit") {
			speculativeLullCommits += 1;
		} else if (kind === "recovery-pool-lull-speculative-abort") {
			speculativeLullAborts += 1;
		}
	});

	const objectId = `creator:${hex(hashDomain("ts-drp-r10-64writer-object/v1", new TextEncoder().encode(runDirectory))).slice(0, 32)}`;

	const identities = Array.from({ length: writers }, (_, index) => {
		const seed = new Uint8Array(32);
		seed[0] = 0x52;
		seed[1] = 0x10;
		seed[2] = index + 1;
		const publicKey = ed25519.getPublicKey(seed);
		return Object.freeze({
			author: hex(publicKey),
			index,
			peerId: `r10-peer-${index}`,
			publicKey,
			seed,
		});
	});
	const creatorId = required(identities[0]);
	const roster = Object.freeze(identities.map(({ author, peerId }, order) => Object.freeze({ author, order, peerId })));

	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: identities
			.map(({ author }, index) => ({
				author,
				finalityKey: index === 0 ? author : null,
				groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
			}))
			.sort((left, right) => (left.author < right.author ? -1 : 1)),
		objectId,
		permissionless: false,
		version: 3,
	});

	const genesisApplication = createV3ZoneApplication(roster, creatorId.peerId, creatorId.author);
	const exactCanonicalApplicationStateBytes = required(genesisApplication.migration).canonicalStateBytes(
		genesisApplication.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] })
	);
	const signers = [{ publicKey: creatorId.author, signerId: "creator" }];
	const creatorInvite = await createV3RoomCreatorInviteMaterial({
		blueprintDigest: required(genesisApplication.catalog.blueprintDigests[0]),
		exactCanonicalApplicationStateBytes,
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes: encodeCanonical(GRID_ZONE_ROOM_PARAMETERS),
		exactCanonicalProfileBytes: encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			profileId: "creator-trusted-settlement-v1",
			quorum: 1,
			signers,
		}),
		exactCanonicalSignerSetBytes: encodeCanonical(signers),
		objectId,
		signGenesisAnchorDigest: (digest) => Promise.resolve(ed25519.sign(digest, creatorId.seed)),
	});

	const finality = await createRecoverableFinalitySigner({ seed: creatorId.seed });
	const snapshotBridge = createLoopbackSnapshotBridge(
		creatorId.peerId,
		identities.map((identity) => identity.peerId)
	);

	const heldPeers = new Set();
	const publicationFailurePeers = new Set();
	const creatorAdmittedDigests = new Set();
	const creatorAdmittedDisplaced = new Set();
	const admissionWaiters = new Map();
	let creatorIngressHandler;
	let creatorCurrentEpoch = 0;

	const recordCreatorAdmission = (vertex) => {
		const digest = hex(vertex.digest);
		creatorAdmittedDigests.add(digest);
		const operation = vertex.operation;
		if (
			operation !== null &&
			typeof operation === "object" &&
			operation.action === "placeBlock" &&
			typeof operation.x === "number" &&
			operation.x < 0 &&
			typeof operation.id === "string"
		) {
			creatorAdmittedDisplaced.add(`${operation.id}@${operation.x}:${operation.y}`);
		}
		const waiters = admissionWaiters.get(digest);
		if (waiters !== undefined) {
			admissionWaiters.delete(digest);
			for (const waiter of waiters) waiter.resolve();
		}
	};

	const waitCreatorAdmission = (digest) => {
		if (creatorAdmittedDigests.has(digest)) return Promise.resolve();
		return new Promise((resolvePromise, rejectPromise) => {
			let set = admissionWaiters.get(digest);
			if (set === undefined) {
				set = new Set();
				admissionWaiters.set(digest, set);
			}
			const entry = {
				resolve: () => {
					clearTimeout(timer);
					resolvePromise();
				},
				reject: (error) => {
					clearTimeout(timer);
					rejectPromise(error);
				},
			};
			const timer = setTimeout(() => {
				set.delete(entry);
				if (set.size === 0) admissionWaiters.delete(digest);
				rejectPromise(new TypeError(`R10_CREATOR_ADMISSION_TIMEOUT:${digest.slice(0, 12)}`));
			}, 60_000);
			set.add(entry);
		});
	};

	const publishToCreator = async (senderPeerId, message) => {
		if (publicationFailurePeers.has(senderPeerId)) return false;
		if (heldPeers.has(senderPeerId) || senderPeerId === creatorId.peerId) return true;
		const handler = creatorIngressHandler;
		if (handler === undefined) return false;
		const envelope = V3Envelope.decode(message.data);
		const digest = hex(hashDomain("ts-drp/vertex/v3", envelope.canonicalPreimage));
		const decoded = decodeCanonical(envelope.canonicalPreimage);
		const vertexEpoch = typeof decoded?.epoch === "number" ? decoded.epoch : -1;
		const action = decoded?.operation?.action;
		const control = action === "$drp.author-fence.v1" || action === "join" || action === "causalJoin";
		// Closed-epoch retries from a reopening offline writer before it installs the successor
		// are legitimately rejected by the creator (stale epoch) and later rebased on install.
		const expectAdmission = !control && vertexEpoch === creatorCurrentEpoch;
		const ack = expectAdmission ? waitCreatorAdmission(digest) : Promise.resolve();
		handler(message);
		if (expectAdmission) await ack;
		return true;
	};

	const peers = [];
	const peerDir = (index) => join(runDirectory, `peer-${index}`);

	const openPeer = async (identity, reopen) => {
		const directory = peerDir(identity.index);
		mkdirSync(directory, { recursive: true });
		let storageHost;
		if (config.storageLayout === "legacy") {
			const initialization = ({ family, name }) =>
				reopen && existsSync(sqliteStoreFile(directory, family, name)) ? "reopen" : "create";
			storageHost = storageNodeHostModule.createNodeV3RoomStorageHost({ directory, initialization });
		} else if (config.storageLayout === "room-database") {
			const initialization = ({ name }) =>
				reopen && existsSync(sqliteRoomDatabaseFile(directory, name)) ? "reopen" : "create";
			storageHost = storageNodeHostModule.createNodeV3RoomStorageHost({
				directory,
				initialization,
				storageLayout: "room-database",
			});
		} else {
			throw new TypeError(`R10_STORAGE_LAYOUT_INVALID:${String(config.storageLayout)}`);
		}
		const floor = createNodeRoomHeadAuthority({
			filename: join(directory, "room-head.sqlite"),
			initialization: { kind: reopen ? "reopen" : "create" },
		});
		// Match shipped Grid join() (examples/grid/src/v3-zone.ts:1311-1315): creator bootstraps the
		// authoritative 64-member roster, while each joining writer bootstraps its own 1-entry enrollment.
		const bootstrapMembers =
			identity.index === 0
				? roster
				: Object.freeze([Object.freeze({ author: identity.author, order: 1, peerId: identity.peerId })]);
		const application = createV3ZoneApplication(bootstrapMembers, creatorId.peerId, creatorId.author);
		const networkNode = createLoopbackNetworkNode(identity.peerId, (_topic, message) =>
			publishToCreator(identity.peerId, message)
		);
		Reflect.set(
			networkNode,
			"createSnapshotChunkProtocolHost",
			identity.index === 0 ? snapshotBridge.createServerPort : () => snapshotBridge.createClientPort(identity.peerId)
		);
		const room = await createV3RoomSession({
			application,
			storageHost,
			author: identity.author,
			creatorInvite,
			databaseName: identity.peerId,
			issuanceDatabaseName: identity.peerId,
			migrationDatabaseNamespace: identity.peerId,
			initialLogicalTime: 3,
			objectId,
			publicKeyBytes: identity.publicKey,
			roomHeadAuthority: floor,
			recoveryPoolScheduledLull: false,
			...(identity.index === 0 ? { creatorFinalitySigner: finality.signer } : {}),
			onAcceptedVertex: identity.index === 0 ? recordCreatorAdmission : () => undefined,
			onProjection: () => undefined,
			signRegisteredVertexDigest: (digest) => Promise.resolve(ed25519.sign(digest, identity.seed)),
			openTransport: () => ({
				networkNode,
				close: () => {
					if (identity.index === 0) {
						creatorIngressHandler = undefined;
						for (const set of admissionWaiters.values()) {
							for (const waiter of set) waiter.reject(new TypeError("R10_CREATOR_CLOSED_PENDING_ADMISSION"));
						}
						admissionWaiters.clear();
					}
				},
				openEphemeral: () => {
					throw new TypeError("R10_EPHEMERAL_UNUSED");
				},
				requestRetainedHistory: () => undefined,
				setRetainedPublisher: () => undefined,
				setIngressHandler: (_topic, handler) => {
					if (identity.index === 0) creatorIngressHandler = handler;
				},
			}),
		});
		await waitForV3RoomStartupForDiagnostics(room);
		return { application, directory, floor, identity, open: true, room };
	};

	const closePeer = async (peer) => {
		if (!peer.open) return;
		peer.open = false;
		await peer.room.close();
		await peer.floor.close();
	};

	const stateBytesOf = (peer) => required(peer.application.migration).canonicalStateBytes(peer.room.projection());
	const worldDigestOf = (peer) => hex(hashDomain("ts-drp/state/v3", stateBytesOf(peer)));
	const blockFor = (index, epoch) => ({
		id: `writer-${String(index).padStart(2, "0")}`,
		kind: "stone",
		x: epoch,
		y: index,
	});

	const sealLatenciesMs = [];
	const adoptLatenciesMs = [];
	const exportLatenciesMs = [];
	const lullLatenciesMs = [];
	const installWaveLatenciesMs = [];
	const writerInstallLatenciesMs = [];
	const writerLullLatenciesMs = [];
	const writerReopenLatenciesMs = [];
	const eventLoopP99Ms = [];
	const epochRecords = [];
	const samples = [];

	let completedTransitions = 0;
	let totalMovesAdmitted = 0;
	let totalOfflineCohortReturns = 0;
	let totalDisplacedRecovered = 0;
	let creatorRestarts = 0;
	let creatorLullsMaintained = 0;
	let digestMismatches = 0;

	const eld = monitorEventLoopDelay({ resolution: 10 });
	eld.enable();

	let cleanupFailure;
	try {
		// Open creator first so its ingress handler is ready for all 63 writers' genesis startup.
		peers.push(await openPeer(creatorId, false));
		for (let index = 1; index < writers; index += 1) {
			peers.push(await openPeer(required(identities[index]), false));
		}

		let pendingDisplacedKeys = [];

		for (let epoch = 0; epoch <= config.targetEpochs; epoch += 1) {
			const epochStarted = performance.now();
			eld.reset();
			const creator = required(peers[0]);

			// 1. All 64 active writers issue, admit, apply, and publish at least one real operation.
			// Run writer issues sequentially on creator admission so every writer's Ed25519 signature,
			// durable issuance, publication, and creator admission are verified deterministically.
			await creator.room.issue({ action: "placeBlock", ...blockFor(0, epoch) });
			totalMovesAdmitted += 1;
			for (let index = 1; index < writers; index += 1) {
				const peer = required(peers[index]);
				await peer.room.issue({ action: "placeBlock", ...blockFor(index, epoch) });
				totalMovesAdmitted += 1;
			}

			// Verify displaced offline moves from the previous epoch were genuinely rebased & admitted.
			let recoveredThisEpoch = 0;
			for (const displacedKey of pendingDisplacedKeys) {
				if (!creatorAdmittedDisplaced.has(displacedKey)) {
					throw new TypeError(`R10_DISPLACED_REBASE_MISSING:${displacedKey}`);
				}
				creatorAdmittedDisplaced.delete(displacedKey);
				recoveredThisEpoch += 1;
				totalDisplacedRecovered += 1;
			}
			pendingDisplacedKeys = [];
			creatorAdmittedDigests.clear();

			// Verify exact creator world state has all 64 writers' latest blocks & bounded state size.
			const creatorStateBytes = stateBytesOf(creator);
			if (creatorStateBytes.byteLength > GRID_ZONE_STATE_LIMIT_BYTES) {
				throw new TypeError(`R10_STATE_BYTES_EXCEEDED:${creatorStateBytes.byteLength}`);
			}
			const decodedWorld = decodeCanonical(creatorStateBytes);
			const blocks = materializeZoneBlocks(decodedWorld);
			if (blocks.length !== writers) {
				throw new TypeError(`R10_WORLD_BLOCKS_COUNT_INVALID:${blocks.length}`);
			}
			for (let index = 0; index < writers; index += 1) {
				const expected = blockFor(index, epoch);
				const actual = blocks.find((entry) => entry.id === expected.id);
				if (
					actual === undefined ||
					actual.x !== expected.x ||
					actual.y !== expected.y ||
					actual.kind !== expected.kind
				) {
					throw new TypeError(`R10_WORLD_BLOCK_MISMATCH:epoch=${epoch}:writer=${index}`);
				}
			}
			const worldDigest = hex(hashDomain("ts-drp/state/v3", creatorStateBytes));
			const currentAnchorDigest =
				epoch === 0 ? creatorInvite.pinnedGenesisAnchorDigest : required(creator.room.authority()).anchorDigest;

			epochRecords.push(
				Object.freeze({
					admittedMoves: writers,
					anchorDigest: currentAnchorDigest,
					epoch,
					recoveredDisplaced: recoveredThisEpoch,
					worldBytes: creatorStateBytes.byteLength,
					worldDigest,
				})
			);

			let sealMs = 0;
			let adoptMs = 0;
			let exportMs = 0;
			let lullMs = 0;
			let installWaveMs = 0;
			let peerInstallSumMs = 0;
			let peerLullSumMs = 0;
			let peerReopenSumMs = 0;

			if (epoch < config.targetEpochs) {
				// 2. Deterministic rotating offline cohort (8 writers) goes offline across close/adopt/lull.
				const cohortIndices = singleRollover
					? []
					: Array.from(
							{ length: R10_OFFLINE_COHORT_SIZE },
							(_, offset) => 1 + ((epoch * R10_OFFLINE_COHORT_SIZE + offset) % (writers - 1))
						);
				const cohortSet = new Set(cohortIndices);

				// 2 writers in the offline cohort issue displaced moves (1 held-published, 1 publication-failed pending)
				// so their return in epoch + 1 exercises the real plan -> fence -> replacement rebase path.
				const displacedByWriter = new Map();
				for (let offset = 0; offset < (singleRollover ? 0 : R10_DISPLACED_PER_EPOCH); offset += 1) {
					const writerIndex = required(cohortIndices[offset]);
					const peer = required(peers[writerIndex]);
					const displacedBlock = {
						id: `writer-${String(writerIndex).padStart(2, "0")}`,
						kind: "stone",
						x: -(epoch + 1),
						y: -(writerIndex + 1),
					};
					const pending = offset === 1;
					if (pending) publicationFailurePeers.add(peer.identity.peerId);
					else heldPeers.add(peer.identity.peerId);
					const issuePromise = peer.room.issue({ action: "placeBlock", ...displacedBlock });
					if (pending) {
						const rejected = await issuePromise.then(
							() => false,
							() => true
						);
						if (!rejected)
							throw new TypeError(`R10_PENDING_PUBLICATION_MUST_REJECT:epoch=${epoch}:writer=${writerIndex}`);
					} else {
						await issuePromise;
					}
					pendingDisplacedKeys.push(`${displacedBlock.id}@${displacedBlock.x}:${displacedBlock.y}`);
					displacedByWriter.set(writerIndex, displacedBlock);
				}

				for (const writerIndex of cohortIndices) {
					await closePeer(required(peers[writerIndex]));
				}

				// 3. Creator close -> verified adoption -> bounded recovery-pool lull -> export offer.
				const sealStarted = performance.now();
				const sealed = await creator.room.sealEpoch();
				sealMs = performance.now() - sealStarted;
				if (!sealed.ok || sealed.epoch !== epoch) {
					throw new TypeError(`R10_SEAL_FAILED:epoch=${epoch}:${JSON.stringify(sealed)}`);
				}

				const adoptStarted = performance.now();
				await creator.room.adoptCreatorSuccessor();
				adoptMs = performance.now() - adoptStarted;

				const adoptedAuthority = required(creator.room.authority(), "R10_ADOPTED_AUTHORITY_MISSING");
				if (adoptedAuthority.epoch !== epoch + 1) {
					throw new TypeError(`R10_ADOPTED_EPOCH_MISMATCH:${adoptedAuthority.epoch}!=${epoch + 1}`);
				}
				creatorCurrentEpoch = adoptedAuthority.epoch;
				if (worldDigestOf(creator) !== worldDigest) {
					digestMismatches += 1;
					throw new TypeError(`R10_CREATOR_POST_ADOPT_DIGEST_MISMATCH:epoch=${epoch}`);
				}

				if (singleRollover) {
					await closePeer(creator);
					const reopened = await openPeer(creatorId, true);
					peers[0] = reopened;
					if (
						reopened.room.authority()?.anchorDigest !== adoptedAuthority.anchorDigest ||
						worldDigestOf(reopened) !== worldDigest
					)
						throw new Error("single-room SQLite reopen diverged");
					await reopened.room.issue({ action: "placeBlock", ...blockFor(0, 1) });
					const result = {
						writers,
						totalMovesAdmitted,
						epoch: adoptedAuthority.epoch,
						peakOrdinaryProofBytes,
						peakMaintenanceProofBytes,
						proofExhaustions,
						unionBytes,
						frontierBytes,
						snapshotBytes,
						canonicalSnapshotBytes,
						peakForecastBytes,
						peakWrites: writes.peak(),
					};
					process.stdout.write(RESULT_MARKER + JSON.stringify(result) + "\n");
					return;
				}
				const lullStarted = performance.now();
				const lullResult = await creator.room.maintainRecoveryPool();
				lullMs = performance.now() - lullStarted;
				if (lullResult.kind === "maintained") {
					creatorLullsMaintained += 1;
				} else if (
					lullResult.kind === "not-needed" ||
					(adoptedAuthority.epoch < 3 && lullResult.kind === "deferred" && lullResult.reason === "unsupported")
				) {
					// Expected before the 2-rollback-generation + recovery-pool watermark is reached.
				} else {
					throw new TypeError(`R10_CREATOR_LULL_UNEXPECTED:epoch=${epoch}:${JSON.stringify(lullResult)}`);
				}

				// Periodic creator cold restart from durable SQLite (declaration-free reopen).
				if (epoch % config.restartEvery === 1) {
					const expectedAuthority = creator.room.authority();
					await closePeer(creator);
					peers[0] = await openPeer(creatorId, true);
					const restartedCreator = required(peers[0]);
					if (worldDigestOf(restartedCreator) !== worldDigest) {
						digestMismatches += 1;
						throw new TypeError(`R10_CREATOR_RESTART_DIGEST_MISMATCH:epoch=${epoch}`);
					}
					const restartedAuth = required(restartedCreator.room.authority());
					if (
						restartedAuth.epoch !== expectedAuthority.epoch ||
						restartedAuth.anchorDigest !== expectedAuthority.anchorDigest
					) {
						throw new TypeError(`R10_CREATOR_RESTART_AUTHORITY_MISMATCH:epoch=${epoch}`);
					}
					creatorRestarts += 1;
				}

				const activeCreator = required(peers[0]);
				const exportStarted = performance.now();
				const offer = await activeCreator.room.exportCreatorSuccessor();
				exportMs = performance.now() - exportStarted;
				const currencyStatement = activeCreator.room.currencyStatement?.() ?? null;

				// 4. Online writers install successor + maintain recovery pool + verify exact digest convergence.
				const installWaveStarted = performance.now();
				const onlineIndices = [];
				for (let index = 1; index < writers; index += 1) {
					if (!cohortSet.has(index)) onlineIndices.push(index);
				}

				// `snapshot-transfer.ts` tracks active pull sessions in a process-global Set keyed by
				// (objectId, epoch, anchor, manifestDigest, senderPeerId). Since all 64 peers share one
				// Node process here, serialize the snapshot pull step across peers while still letting
				// reopen and recovery-pool maintenance overlap.
				let snapshotPullQueue = Promise.resolve();
				const withSnapshotPullSlot = (fn) => {
					const next = snapshotPullQueue.then(fn, fn);
					snapshotPullQueue = next.then(
						() => undefined,
						() => undefined
					);
					return next;
				};

				const syncWriter = async (peer) => {
					const t0 = performance.now();
					await withSnapshotPullSlot(() =>
						peer.room.installCreatorSuccessor({
							...(currencyStatement === null ? {} : { currency: currencyStatement }),
							offer,
							peers: [creatorId.peerId],
						})
					);
					if (currencyStatement !== null && peer.room.confirmCurrent !== undefined) {
						await peer.room.confirmCurrent(currencyStatement);
					}
					const t1 = performance.now();
					const instMs = t1 - t0;
					peerInstallSumMs += instMs;
					writerInstallLatenciesMs.push(instMs);
					await peer.room.maintainRecoveryPool();
					const wLullMs = performance.now() - t1;
					peerLullSumMs += wLullMs;
					writerLullLatenciesMs.push(wLullMs);
					const peerAuth = required(peer.room.authority());
					if (peerAuth.epoch !== epoch + 1 || peerAuth.anchorDigest !== adoptedAuthority.anchorDigest) {
						throw new TypeError(`R10_WRITER_AUTHORITY_MISMATCH:peer=${peer.identity.index}:epoch=${epoch + 1}`);
					}
					// Displaced writers immediately rebase and apply their own displaced move upon install;
					// verify their exact SHA-256 post-rebase world digest alongside the 61 other writers.
					const displacedBlock = displacedByWriter.get(peer.identity.index);
					const expectedDigest =
						displacedBlock === undefined
							? worldDigest
							: hex(
									hashDomain("ts-drp/state/v3", encodeCanonical(worldWithDisplacedBlock(decodedWorld, displacedBlock)))
								);
					if (worldDigestOf(peer) !== expectedDigest) {
						digestMismatches += 1;
					}
				};

				await runPool(onlineIndices, config.installConcurrency, async (writerIndex) => {
					await syncWriter(required(peers[writerIndex]));
				});

				// 5. Offline cohort writers reconnect (cold reopen from durable SQLite), install across the
				// epoch boundary, confirm currency, and verify exact digest convergence.
				for (const writerIndex of cohortIndices) {
					const identity = required(identities[writerIndex]);
					heldPeers.delete(identity.peerId);
					publicationFailurePeers.delete(identity.peerId);
				}
				await runPool(cohortIndices, config.installConcurrency, async (writerIndex) => {
					const identity = required(identities[writerIndex]);
					const r0 = performance.now();
					const reopened = await openPeer(identity, true);
					const reopMs = performance.now() - r0;
					peerReopenSumMs += reopMs;
					writerReopenLatenciesMs.push(reopMs);
					peers[writerIndex] = reopened;
					await syncWriter(reopened);
					totalOfflineCohortReturns += 1;
				});
				installWaveMs = performance.now() - installWaveStarted;

				completedTransitions += 1;
				sealLatenciesMs.push(sealMs);
				adoptLatenciesMs.push(adoptMs);
				exportLatenciesMs.push(exportMs);
				lullLatenciesMs.push(lullMs);
				installWaveLatenciesMs.push(installWaveMs);
			}

			const elP99Ms = eld.percentile(99) / 1e6;
			eventLoopP99Ms.push(elP99Ms);

			// 6. Post-GC memory sample (--expose-gc).
			const memory = await postGcReading();
			samples.push(
				Object.freeze({
					epoch,
					gcTurns: 3,
					memory,
					postGc: true,
				})
			);

			if (config.verbose || epoch % 10 === 0 || epoch === config.targetEpochs) {
				const creatorDisk = directoryByteTotal(peerDir(0));
				process.stderr.write(
					`[r10-64w] epoch=${epoch}/${config.targetEpochs} ` +
						`seal=${sealMs.toFixed(1)}ms adopt=${adoptMs.toFixed(1)}ms lull=${lullMs.toFixed(1)}ms ` +
						`install63=${installWaveMs.toFixed(1)}ms (inst=${(peerInstallSumMs / 63).toFixed(0)}ms lull=${(peerLullSumMs / 63).toFixed(0)}ms reop=${(peerReopenSumMs / 8).toFixed(0)}ms) elP99=${elP99Ms.toFixed(1)}ms ` +
						`owned=${(memory.ownedBytes / BYTES_PER_MIB).toFixed(1)}MiB heap=${(memory.heapUsed / BYTES_PER_MIB).toFixed(1)}MiB ` +
						`maintProofPeak=${(peakMaintenanceProofBytes / BYTES_PER_MIB).toFixed(2)}MiB ` +
						`ordProofPeak=${(peakOrdinaryProofBytes / 1024).toFixed(0)}KiB ` +
						`creatorDisk=${(creatorDisk.bytes / 1024).toFixed(0)}KiB ` +
						`epochWall=${(performance.now() - epochStarted).toFixed(0)}ms\n`
				);
			}
		}

		// Final cold reopen of creator to verify exact durable recovery at terminal epoch.
		const finalCreator = required(peers[0]);
		const finalDigest = worldDigestOf(finalCreator);
		const finalAuthority = finalCreator.room.authority();
		await closePeer(finalCreator);
		peers[0] = await openPeer(creatorId, true);
		const reopenedFinal = required(peers[0]);
		if (worldDigestOf(reopenedFinal) !== finalDigest) {
			digestMismatches += 1;
			throw new TypeError("R10_FINAL_CREATOR_COLD_REOPEN_DIGEST_MISMATCH");
		}
		const reopenedFinalAuth = reopenedFinal.room.authority();
		if (
			reopenedFinalAuth?.epoch !== finalAuthority?.epoch ||
			reopenedFinalAuth?.anchorDigest !== finalAuthority?.anchorDigest
		) {
			throw new TypeError("R10_FINAL_CREATOR_COLD_REOPEN_AUTHORITY_MISMATCH");
		}
		creatorRestarts += 1;

		const creatorDisk = directoryByteTotal(peerDir(0));
		const elapsedMs = Math.round(performance.now() - startedAt);
		const cpuUsage = process.cpuUsage(cpuStart);
		const totalCpuSeconds = (cpuUsage.user + cpuUsage.system) / 1e6;
		const effectiveCoresUtilized = elapsedMs > 0 ? totalCpuSeconds / (elapsedMs / 1000) : 0;
		const semanticDigest = r10SemanticDigest(epochRecords);
		const rawReport = Object.freeze({
			completedTransitions,
			cpu: Object.freeze({
				effectiveCoresUtilized,
				totalCpuSeconds,
			}),
			creatorDiskBytes: creatorDisk.bytes,
			creatorDiskFiles: creatorDisk.files,
			creatorLullsMaintained,
			creatorRestarts,
			digestMismatches,
			elapsedMs,
			epochRecords,
			issuanceBookObservations,
			latenciesMs: Object.freeze({
				adoptMax: Math.max(0, ...adoptLatenciesMs),
				adoptP50: percentile(adoptLatenciesMs, 0.5),
				adoptP95: percentile(adoptLatenciesMs, 0.95),
				adoptP99: percentile(adoptLatenciesMs, 0.99),
				eventLoopP99Max: Math.max(0, ...eventLoopP99Ms),
				eventLoopP99Median: percentile(eventLoopP99Ms, 0.5),
				exportP50: percentile(exportLatenciesMs, 0.5),
				installWaveP50: percentile(installWaveLatenciesMs, 0.5),
				installWaveP95: percentile(installWaveLatenciesMs, 0.95),
				lullMax: Math.max(0, ...lullLatenciesMs),
				lullP50: percentile(lullLatenciesMs, 0.5),
				lullP95: percentile(lullLatenciesMs, 0.95),
				lullP99: percentile(lullLatenciesMs, 0.99),
				sealMax: Math.max(0, ...sealLatenciesMs),
				sealP50: percentile(sealLatenciesMs, 0.5),
				sealP95: percentile(sealLatenciesMs, 0.95),
				sealP99: percentile(sealLatenciesMs, 0.99),
				writerInstallP50: percentile(writerInstallLatenciesMs, 0.5),
				writerInstallP95: percentile(writerInstallLatenciesMs, 0.95),
				writerLullP50: percentile(writerLullLatenciesMs, 0.5),
				writerLullP95: percentile(writerLullLatenciesMs, 0.95),
				writerReopenP50: percentile(writerReopenLatenciesMs, 0.5),
				writerReopenP95: percentile(writerReopenLatenciesMs, 0.95),
			}),
			mode: "single",
			peakMaintenanceProofBytes,
			peakMaintenanceProofEpoch,
			peakOrdinaryProofBytes,
			peakOrdinaryProofEpoch,
			proofExhaustions,
			retirementSelections,
			samples,
			semanticDigest,
			speculativeLullAborts,
			speculativeLullCommits,
			storageLayout: config.storageLayout,
			targetEpochs: config.targetEpochs,
			totalDisplacedRecovered,
			totalMovesAdmitted,
			totalOfflineCohortReturns,
			writers: writers,
		});

		const evaluation = evaluateR10Report(rawReport);
		const summary = Object.freeze({ ...rawReport, evaluation });
		if (config.outPath !== undefined) {
			mkdirSync(resolve(config.outPath, ".."), { recursive: true });
			writeFileSync(config.outPath, `${JSON.stringify(summary, null, 2)}\n`);
		}
		process.stdout.write(`${RESULT_MARKER}${JSON.stringify(summary)}\n`);
	} finally {
		writes?.restore();
		eld.disable();
		Reflect.set(globalThis, "__warmProofEvent", previousObserver);
		const results = await Promise.allSettled(peers.map((peer) => closePeer(peer)));
		rmSync(runDirectory, { force: true, recursive: true });
		const failures = results.filter((entry) => entry.status === "rejected");
		if (failures.length > 0) {
			cleanupFailure = new AggregateError(
				failures.map((entry) => entry.reason),
				`R10_PEER_CLEANUP_FAILED:${failures.length}`
			);
		}
	}
	if (cleanupFailure !== undefined) throw cleanupFailure;
}

async function measureGlobalWave3Carriers(writers, targetEpochs, abortSignal) {
	if (abortSignal?.aborted) {
		throw new Error("R10_GLOBAL_CARRIER_PROBE_ABORTED");
	}
	// Execute against the exact built dist/ ESM artifacts in native Node (avoids Vitest's tslib transform quirk).
	const importHook = workspacePackageImportHook({ expectedImports: expectedWorkspaceImports() });
	const probeScript = `
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const root = process.env.R10_REPO_ROOT;
const writers = Number(process.env.R10_PROBE_WRITERS);
const targetEpochs = Number(process.env.R10_PROBE_EPOCHS);
const { ed25519 } = await import("@noble/curves/ed25519.js");
const { encodeCanonical, hashDomain } = await import("@ts-drp/canonical");
const { decodeBinaryAclV4, encodeBinaryAclV4 } = await import(pathToFileURL(resolve(root, "packages/protocol-v3/dist/src/binary-acl-v4.js")).href);
const { encodeCompactFrontiers } = await import(pathToFileURL(resolve(root, "packages/protocol-v3/dist/src/compact-frontiers.js")).href);
const { decodeColumnarSnapshotV2, encodeColumnarSnapshotV2 } = await import(pathToFileURL(resolve(root, "packages/protocol-v3/dist/src/columnar-snapshot-v2.js")).href);
const { buildAuthorSequenceVector, encodeAuthorSequenceVector } = await import(pathToFileURL(resolve(root, "packages/node/dist/src/internal/author-sequence-vector.js")).href);

const objectId = \`creator:r10-global-\${writers}w\`;
const members = Array.from({ length: writers }, (_, globalIndex) => {
	const seed = new Uint8Array(32);
	seed[0] = 0x52;
	seed[1] = 0x10;
	const keyOrdinal = globalIndex + 1;
	seed[2] = keyOrdinal & 0xff;
	seed[3] = (keyOrdinal >>> 8) & 0xff;
	const author = Buffer.from(ed25519.getPublicKey(seed)).toString("hex");
	return Object.freeze({
		author,
		finalityKey: globalIndex === 0 ? author : null,
		groups: Object.freeze(globalIndex === 0 ? ["admin", "finality", "writer"] : ["writer"]),
	});
}).sort((left, right) => (left.author < right.author ? -1 : 1));
const aclObj = Object.freeze({
	epoch: 1,
	kind: "drp-v3-latched-acl",
	members: Object.freeze(members),
	objectId,
	permissionless: false,
	version: 3,
});
const aclV3Bytes = encodeCanonical(aclObj).byteLength;
const aclV4 = encodeBinaryAclV4(aclObj);
const decodedAclV4 = decodeBinaryAclV4(aclV4);
if (!decodedAclV4.ok) throw new TypeError(\`R10_GLOBAL_ACL_V4_DECODE_FAILED:\${decodedAclV4.reason}\`);
const sortedAuthors = members.map((member) => member.author);
const blueprintDigest = createHash("sha256").update("r10-global-grid-blueprint").digest("hex");
let frontiersV3Bytes = 0;
let frontiersV4Bytes = 0;
let lastSnapshotV1Bytes = 0;
let lastSnapshotV2Bytes = 0;
let totalSnapshotV1Bytes = 0;
let totalSnapshotV2Bytes = 0;
let verifiedColumnarEpochs = 0;
let lastSvV2FrameBytes = 0;
for (let ep = 0; ep <= targetEpochs; ep += 1) {
	const epAcl = Object.freeze({ ...aclObj, epoch: ep + 1 });
	const epAclV4 = encodeBinaryAclV4(epAcl);
	const epDecodedAclV4 = decodeBinaryAclV4(epAclV4);
	if (!epDecodedAclV4.ok) throw new TypeError(\`R10_GLOBAL_EPOCH_ACL_V4_DECODE_FAILED:\${ep}:\${epDecodedAclV4.reason}\`);
	const frontiers = sortedAuthors.map((author) => [author, ep, ep + 1]);
	frontiersV3Bytes = encodeCanonical(frontiers).byteLength;
	frontiersV4Bytes = encodeCompactFrontiers({ acl: epDecodedAclV4.acl, frontiers }).byteLength;
	const anchor = createHash("sha256").update(\`r10-global-anchor:\${writers}:\${ep}\`).digest("hex");
	const world = {
		blocks: Array.from({ length: writers }, (_, idx) => ({
			id: \`writer-\${String(idx).padStart(2, "0")}\`,
			kind: "stone",
			x: ep,
			y: idx,
		})),
	};
	const v1Bytes = encodeCanonical({
		acl: epAcl,
		anchor,
		application: world,
		archiveIndexRoot: anchor,
		blueprintDigest,
		epoch: ep,
		kind: "drp-snapshot-payload",
		objectId,
		protocolMajor: 3,
		schemaVersion: 1,
	}).byteLength;
	const v2Snapshot = encodeColumnarSnapshotV2({
		acl: epAcl,
		anchor,
		application: world,
		archiveIndexRoot: anchor,
		blueprintDigest,
		epoch: ep,
		frontiers,
		objectId,
	});
	const worldDigest = Buffer.from(hashDomain("ts-drp/state/v3", encodeCanonical(world))).toString("hex");
	const v2Decoded = decodeColumnarSnapshotV2(v2Snapshot.compressedBytes, {
		expectedAclDigest: v2Snapshot.canonicalAclV3Digest,
		expectedPayloadDigest: v2Snapshot.payloadDigest,
		expectedStateDigest: worldDigest,
		maxDecompressedBytes: 16 * 1024 * 1024,
	});
	if (!v2Decoded.ok) throw new TypeError(\`R10_GLOBAL_COLUMNAR_V2_DECODE_FAILED:epoch=\${ep}:\${v2Decoded.reason}\`);
	if (v2Decoded.snapshot.binaryAclV4?.aclDigest !== v2Snapshot.binaryAclV4Digest) {
		throw new TypeError(\`R10_GLOBAL_COLUMNAR_V2_ACL_V4_MISMATCH:epoch=\${ep}\`);
	}
	const decodedFrontiers = v2Decoded.snapshot.compactFrontiers;
	if (decodedFrontiers === null || decodedFrontiers.entries.length !== frontiers.length) {
		throw new TypeError(\`R10_GLOBAL_COLUMNAR_V2_FRONTIERS_MISSING:epoch=\${ep}\`);
	}
	for (let fIdx = 0; fIdx < frontiers.length; fIdx += 1) {
		const [expectedAuthor, expectedAdmEpoch, expectedSeq] = frontiers[fIdx];
		const actualEntry = decodedFrontiers.entries[fIdx];
		if (
			actualEntry.author !== expectedAuthor ||
			actualEntry.admissionEpoch !== expectedAdmEpoch ||
			actualEntry.admittedAuthorSequence !== expectedSeq
		) {
			throw new TypeError(\`R10_GLOBAL_COLUMNAR_V2_FRONTIER_MISMATCH:epoch=\${ep}:idx=\${fIdx}\`);
		}
	}
	lastSnapshotV1Bytes = v1Bytes;
	lastSnapshotV2Bytes = v2Snapshot.compressedBytes.byteLength;
	totalSnapshotV1Bytes += v1Bytes;
	totalSnapshotV2Bytes += v2Snapshot.compressedBytes.byteLength;
	verifiedColumnarEpochs += 1;
	// Contiguous sequences start at 0 (matches buildAuthorSequenceVector zero-based coverage semantics).
	const svV2 = buildAuthorSequenceVector({
		authors: sortedAuthors,
		epochAnchorDigest: anchor,
		heldSequencesByAuthor: new Map(
			sortedAuthors.map((author) => [author, Array.from({ length: ep + 1 }, (_, s) => s)])
		),
		kind: "ask",
	});
	lastSvV2FrameBytes = encodeAuthorSequenceVector(svV2).byteLength;
}
process.stdout.write(JSON.stringify({
	aclV3Bytes,
	aclV4Bytes: aclV4.byteLength,
	frontiersV3Bytes,
	frontiersV4Bytes,
	lastSnapshotV1Bytes,
	lastSnapshotV2Bytes,
	lastSvV2FrameBytes,
	totalSnapshotV1Bytes,
	totalSnapshotV2Bytes,
	verifiedColumnarEpochs,
	writers,
}));
`;
	const child = spawn(process.execPath, [importHook, "--input-type=module", "-e", probeScript], {
		cwd: REPOSITORY_ROOT,
		env: {
			...process.env,
			R10_PROBE_EPOCHS: String(targetEpochs),
			R10_PROBE_WRITERS: String(writers),
			R10_REPO_ROOT: REPOSITORY_ROOT,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const onAbort = () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
			setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
				}
			}, 1_000).unref();
		}
	};
	if (abortSignal !== undefined) {
		if (abortSignal.aborted) {
			onAbort();
		} else {
			abortSignal.addEventListener("abort", onAbort, { once: true });
		}
	}
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	let exitCode;
	try {
		exitCode = await new Promise((done, fail) => {
			child.once("error", fail);
			child.once("close", (code, signal) => done(code ?? (signal !== null ? 1 : 0)));
		});
	} finally {
		abortSignal?.removeEventListener("abort", onAbort);
	}
	if (abortSignal?.aborted) {
		throw new Error("R10_GLOBAL_CARRIER_PROBE_ABORTED");
	}
	if (exitCode !== 0) {
		throw new Error(`R10_GLOBAL_CARRIER_PROBE_FAILED:${String(exitCode)}:${stderr.trim()}`);
	}
	return Object.freeze(JSON.parse(stdout));
}

export async function runR10Sharded(options = {}) {
	const writers = options.writers ?? Number(process.env.R10_WRITERS ?? R10_WRITERS);
	if (!R10_SUPPORTED_WRITERS.includes(writers)) {
		throw new TypeError(`R10_WRITER_COUNT_INVALID:${String(writers)}`);
	}
	const epochs = options.epochs ?? options.targetEpochs ?? Number(process.env.R10_EPOCHS ?? R10_DEFAULT_CI_EPOCHS);
	const restartEvery = options.restartEvery ?? Number(process.env.R10_RESTART_EVERY ?? R10_RESTART_EVERY_DEFAULT);
	const installConcurrency = options.installConcurrency ?? Number(process.env.R10_INSTALL_CONCURRENCY ?? 2);
	const zoneCount = writers / R10_WRITERS;
	const defaultWriterShards = writers === R10_WRITERS ? R10_DEFAULT_WRITER_SHARDS : zoneCount === 2 ? 14 : 12;
	const writerShards =
		options.writerShards ??
		(process.env.R10_WRITER_SHARDS !== undefined ? Number(process.env.R10_WRITER_SHARDS) : defaultWriterShards);
	const offlineCohortSize = options.offlineCohortSize ?? R10_OFFLINE_COHORT_SIZE;
	const displacedPerEpoch = options.displacedPerEpoch ?? R10_DISPLACED_PER_EPOCH;
	const storageLayout = options.storageLayout ?? process.env.R10_STORAGE_LAYOUT ?? "legacy";
	const relayHost = options.relayHost ?? process.env.R10_RELAY_HOST ?? "127.0.0.1";
	const relayPort = options.relayPort ?? Number(process.env.R10_RELAY_PORT ?? 0);
	const remoteHosts = options.remoteHosts ?? [];
	if (
		!Number.isSafeInteger(offlineCohortSize) ||
		offlineCohortSize < R10_OFFLINE_COHORT_SIZE ||
		offlineCohortSize > R10_WRITERS - 1
	) {
		throw new TypeError(`R10_OFFLINE_COHORT_SIZE_INVALID:${String(offlineCohortSize)}`);
	}
	if (
		!Number.isSafeInteger(displacedPerEpoch) ||
		displacedPerEpoch < R10_DISPLACED_PER_EPOCH ||
		displacedPerEpoch > offlineCohortSize
	) {
		throw new TypeError(`R10_DISPLACED_PER_EPOCH_INVALID:${String(displacedPerEpoch)}`);
	}
	if (!R10_STORAGE_LAYOUTS.includes(storageLayout)) {
		throw new TypeError(`R10_STORAGE_LAYOUT_INVALID:${String(storageLayout)}`);
	}
	if (!Number.isSafeInteger(writerShards) || writerShards < zoneCount || writerShards > writers - zoneCount) {
		throw new TypeError(`R10_WRITER_SHARDS_INVALID:${String(writerShards)}`);
	}
	if (zoneCount === 1) {
		const singleZone = await runR10ShardedCoordinator({
			evaluateR10Report,
			expectedWorkspaceImports,
			identityOffset: 0,
			installConcurrency,
			outPath: undefined,
			r10DisplacedPerEpoch: displacedPerEpoch,
			r10OfflineCohortSize: offlineCohortSize,
			r10OlsSlope,
			r10SemanticDigest,
			r10SteadyStart,
			r10Writers: writers,
			relayHost,
			relayPort,
			remoteHosts,
			restartEvery,
			storageLayout,
			targetEpochs: epochs,
			verbose: Boolean(options.verbose),
			writerShards,
		});
		const summary = Object.freeze({
			...singleZone,
			proofScope: "single-room-live-v3",
			topology: "single-room-sharded",
			zoneCount: 1,
		});
		if (options.outPath !== undefined) {
			mkdirSync(resolve(options.outPath, ".."), { recursive: true });
			writeFileSync(options.outPath, `${JSON.stringify(summary, null, 2)}\n`);
		}
		return summary;
	}

	// Multi-zone sharded scaling for 128 (2 x 64w) and 256 (4 x 64w) concurrent live Ed25519 writers:
	// launches `zoneCount` real independent 64-writer sharded rooms concurrently across OS processes
	// (each with its own dedicated Creator process, native SQLite room-database, loopback TCP relay,
	// rotating offline cohort, displaced rebases, and isolated --expose-gc memory & 1.25 MiB proof gate).
	// Explicitly classified as `topology: "multi-zone-sharded"` with per-zone live v3 proof budgets
	// paired with per-epoch global 128w/256w Binary ACL v4 + Compact Frontiers + Columnar v2 + SV v2
	// carrier verification (`proofScope: "per-zone-64w-live-v3-plus-global-wave3-carriers"`).
	const startedAt = performance.now();
	const parentCpuStart = process.cpuUsage();
	const baseShardsPerZone = Math.floor(writerShards / zoneCount);
	const extraShards = writerShards % zoneCount;
	if (!Number.isInteger(relayPort) || relayPort < 0 || (relayPort > 0 && relayPort + zoneCount - 1 > 65_535)) {
		throw new RangeError(`R10_MULTI_ZONE_RELAY_PORT_INVALID:${String(relayPort)}:zones=${String(zoneCount)}`);
	}
	const abortController = new AbortController();
	let initiatingError;
	let receivedSignal;
	const onMultiZoneSignal = (signal) => {
		receivedSignal = signal;
		if (initiatingError === undefined) {
			initiatingError = new Error(`R10_MULTI_ZONE_INTERRUPTED:${String(signal)}`);
		}
		abortController.abort();
	};
	process.once("SIGINT", onMultiZoneSignal);
	process.once("SIGTERM", onMultiZoneSignal);
	let settledZones;
	let zoneReports;
	let elapsedMs;
	let parentCpuSeconds;
	let globalCarriers;
	try {
		settledZones = await Promise.allSettled(
			Array.from({ length: zoneCount }, (_, zoneIndex) =>
				runR10ShardedCoordinator({
					abortSignal: abortController.signal,
					evaluateR10Report,
					expectedWorkspaceImports,
					identityOffset: zoneIndex * R10_WRITERS,
					installConcurrency,
					outPath: undefined,
					r10DisplacedPerEpoch: displacedPerEpoch,
					r10OfflineCohortSize: offlineCohortSize,
					r10OlsSlope,
					r10SemanticDigest,
					r10SteadyStart,
					r10Writers: R10_WRITERS,
					relayHost,
					relayPort: relayPort === 0 ? 0 : relayPort + zoneIndex,
					remoteHosts,
					restartEvery,
					storageLayout,
					targetEpochs: epochs,
					verbose: Boolean(options.verbose),
					writerShards: baseShardsPerZone + (zoneIndex < extraShards ? 1 : 0),
				}).catch((error) => {
					if (initiatingError === undefined) initiatingError = error;
					abortController.abort();
					throw error;
				})
			)
		);
		if (receivedSignal === undefined) {
			const firstFailure = settledZones.find((entry) => entry.status === "rejected");
			if (initiatingError !== undefined) {
				throw initiatingError;
			}
			if (firstFailure !== undefined) {
				throw firstFailure.reason;
			}
			zoneReports = settledZones.map((entry) => entry.value);
			elapsedMs = Math.round(performance.now() - startedAt);
			const parentCpu = process.cpuUsage(parentCpuStart);
			parentCpuSeconds = (parentCpu.user + parentCpu.system) / 1e6;
			try {
				globalCarriers = await measureGlobalWave3Carriers(writers, epochs, abortController.signal);
			} catch (error) {
				if (receivedSignal === undefined) {
					throw error;
				}
			}
		}
	} finally {
		process.off("SIGINT", onMultiZoneSignal);
		process.off("SIGTERM", onMultiZoneSignal);
	}
	if (receivedSignal !== undefined) {
		process.exit(1);
	}

	const epochRecords = Array.from({ length: epochs + 1 }, (_, epoch) => {
		const zoneEntries = zoneReports.map((report) => required(report.epochRecords[epoch]));
		const combinedAnchor = createHash("sha256")
			.update(zoneEntries.map((entry) => entry.anchorDigest).join(":"))
			.digest("hex");
		const combinedWorld = createHash("sha256")
			.update(zoneEntries.map((entry) => entry.worldDigest).join(":"))
			.digest("hex");
		return Object.freeze({
			admittedMoves: zoneEntries.reduce((acc, entry) => acc + entry.admittedMoves, 0),
			anchorDigest: combinedAnchor,
			epoch,
			recoveredDisplaced: zoneEntries.reduce((acc, entry) => acc + entry.recoveredDisplaced, 0),
			worldBytes: zoneEntries.reduce((acc, entry) => acc + entry.worldBytes, 0),
			worldDigest: combinedWorld,
		});
	});
	// Preserve a single real Creator process's sample series (choosing the zone with highest
	// independently evaluated owned-bytes slope) so no synthetic cross-zone composite series is
	// ever fed to OLS slope calculation; independent per-zone slope maxima are also passed via
	// `zoneEvaluatedSlopes` and independent per-zone memory maxima via `zonePeakMemory`.
	let worstSlopeZone = zoneReports[0];
	for (const candidate of zoneReports) {
		if (candidate.evaluation.ownedBytesSlope > worstSlopeZone.evaluation.ownedBytesSlope) {
			worstSlopeZone = candidate;
		}
	}
	const samples = Array.from({ length: epochs + 1 }, (_, epoch) => {
		const zoneSamples = zoneReports.map((report) => required(report.samples[epoch]));
		const representativeCreatorSample = required(worstSlopeZone.samples[epoch]);
		const aggregateMemory = Object.freeze({
			arrayBuffers: zoneSamples.reduce((acc, s) => acc + s.aggregateMemory.arrayBuffers, 0),
			external: zoneSamples.reduce((acc, s) => acc + s.aggregateMemory.external, 0),
			heapUsed: zoneSamples.reduce((acc, s) => acc + s.aggregateMemory.heapUsed, 0),
			ownedBytes: zoneSamples.reduce((acc, s) => acc + s.aggregateMemory.ownedBytes, 0),
			rss: zoneSamples.reduce((acc, s) => acc + s.aggregateMemory.rss, 0),
		});
		return Object.freeze({
			aggregateMemory,
			epoch,
			gcTurns: 3,
			memory: representativeCreatorSample.memory,
			postGc: true,
		});
	});
	const steadyStart = r10SteadyStart(samples.length);
	const steadyWindow = samples.slice(steadyStart);
	const aggregateOwnedPeakBytes = Math.max(...samples.map(({ aggregateMemory }) => aggregateMemory.ownedBytes));
	const aggregateHeapPeakBytes = Math.max(...samples.map(({ aggregateMemory }) => aggregateMemory.heapUsed));
	const aggregateRssPeakBytes = Math.max(...samples.map(({ aggregateMemory }) => aggregateMemory.rss));
	const aggregateOwnedSlope = r10OlsSlope(steadyWindow, ({ aggregateMemory }) => aggregateMemory.ownedBytes);
	const aggregateHeapSlope = r10OlsSlope(steadyWindow, ({ aggregateMemory }) => aggregateMemory.heapUsed);

	const allPids = zoneReports.flatMap((report) => [...report.sharded.childProcessSummary.pids]);
	const spawnedCount = zoneReports.reduce((acc, report) => acc + report.sharded.childProcessSummary.spawnedCount, 0);
	const cleanExitCount = zoneReports.reduce(
		(acc, report) => acc + report.sharded.childProcessSummary.cleanExitCount,
		0
	);
	const orphanCount = zoneReports.reduce((acc, report) => acc + report.sharded.childProcessSummary.orphanCount, 0);
	const childCpuSeconds = zoneReports.reduce((acc, report) => acc + report.sharded.cpu.childCpuSeconds, 0);
	const totalCpuSeconds = parentCpuSeconds + childCpuSeconds;
	const wireStats = Object.freeze({
		snapBytes: zoneReports.reduce((acc, report) => acc + report.sharded.wireStats.snapBytes, 0),
		snapFrames: zoneReports.reduce((acc, report) => acc + report.sharded.wireStats.snapFrames, 0),
		snapStreamsOpened: zoneReports.reduce((acc, report) => acc + report.sharded.wireStats.snapStreamsOpened, 0),
		wirePubBytes: zoneReports.reduce((acc, report) => acc + report.sharded.wireStats.wirePubBytes, 0),
		wirePubFrames: zoneReports.reduce((acc, report) => acc + report.sharded.wireStats.wirePubFrames, 0),
	});
	const poolSeries = (field) => zoneReports.flatMap((report) => [...(report.rawLatencySeries?.[field] ?? [])]);
	const pooledAdopt = poolSeries("adoptLatenciesMs");
	const pooledEventLoopP99 = poolSeries("eventLoopP99Ms");
	const pooledExport = poolSeries("exportLatenciesMs");
	const pooledInstallWave = poolSeries("installWaveLatenciesMs");
	const pooledIssueWave = poolSeries("issueWaveLatenciesMs");
	const pooledLull = poolSeries("lullLatenciesMs");
	const pooledSeal = poolSeries("sealLatenciesMs");
	const pooledWriterInstall = poolSeries("writerInstallLatenciesMs");
	const pooledWriterLull = poolSeries("writerLullLatenciesMs");
	const pooledWriterReopen = poolSeries("writerReopenLatenciesMs");

	let peakMaintZone = zoneReports[0];
	let peakOrdZone = zoneReports[0];
	for (const candidate of zoneReports) {
		if (candidate.peakMaintenanceProofBytes > peakMaintZone.peakMaintenanceProofBytes) peakMaintZone = candidate;
		if (candidate.peakOrdinaryProofBytes > peakOrdZone.peakOrdinaryProofBytes) peakOrdZone = candidate;
	}
	const semanticDigest = r10SemanticDigest(epochRecords);
	const rawReport = Object.freeze({
		completedTransitions: epochs,
		creatorDiskBytes: zoneReports.reduce((acc, report) => acc + report.creatorDiskBytes, 0),
		creatorDiskFiles: zoneReports.reduce((acc, report) => acc + report.creatorDiskFiles, 0),
		creatorLullsMaintained: zoneReports.reduce((acc, report) => acc + report.creatorLullsMaintained, 0),
		creatorRestarts: zoneReports.reduce((acc, report) => acc + report.creatorRestarts, 0),
		digestMismatches: zoneReports.reduce((acc, report) => acc + report.digestMismatches, 0),
		displacedPerEpoch: displacedPerEpoch * zoneCount,
		elapsedMs,
		epochRecords,
		issuanceBookObservations: zoneReports.reduce((acc, report) => acc + report.issuanceBookObservations, 0),
		latenciesMs: Object.freeze({
			adoptMax: maxOf(pooledAdopt),
			adoptP50: percentile(pooledAdopt, 0.5),
			adoptP95: percentile(pooledAdopt, 0.95),
			adoptP99: percentile(pooledAdopt, 0.99),
			eventLoopP99Max: maxOf(pooledEventLoopP99),
			eventLoopP99Median: percentile(pooledEventLoopP99, 0.5),
			exportP50: percentile(pooledExport, 0.5),
			exportP95: percentile(pooledExport, 0.95),
			installWaveMax: maxOf(pooledInstallWave),
			installWaveP50: percentile(pooledInstallWave, 0.5),
			installWaveP95: percentile(pooledInstallWave, 0.95),
			issueWaveMax: maxOf(pooledIssueWave),
			issueWaveP50: percentile(pooledIssueWave, 0.5),
			issueWaveP95: percentile(pooledIssueWave, 0.95),
			lullMax: maxOf(pooledLull),
			lullP50: percentile(pooledLull, 0.5),
			lullP95: percentile(pooledLull, 0.95),
			lullP99: percentile(pooledLull, 0.99),
			sealMax: maxOf(pooledSeal),
			sealP50: percentile(pooledSeal, 0.5),
			sealP95: percentile(pooledSeal, 0.95),
			sealP99: percentile(pooledSeal, 0.99),
			writerInstallMax: maxOf(pooledWriterInstall),
			writerInstallP50: percentile(pooledWriterInstall, 0.5),
			writerInstallP95: percentile(pooledWriterInstall, 0.95),
			writerLullMax: maxOf(pooledWriterLull),
			writerLullP50: percentile(pooledWriterLull, 0.5),
			writerLullP95: percentile(pooledWriterLull, 0.95),
			writerReopenMax: maxOf(pooledWriterReopen),
			writerReopenP50: percentile(pooledWriterReopen, 0.5),
			writerReopenP95: percentile(pooledWriterReopen, 0.95),
		}),
		mode: "sharded",
		offlineCohortSize: offlineCohortSize * zoneCount,
		peakMaintenanceProofBytes: peakMaintZone.peakMaintenanceProofBytes,
		peakMaintenanceProofEpoch: peakMaintZone.peakMaintenanceProofEpoch,
		peakOrdinaryProofBytes: peakOrdZone.peakOrdinaryProofBytes,
		peakOrdinaryProofEpoch: peakOrdZone.peakOrdinaryProofEpoch,
		proofExhaustions: zoneReports.reduce((acc, report) => acc + report.proofExhaustions, 0),
		retirementSelections: zoneReports.reduce((acc, report) => acc + report.retirementSelections, 0),
		samples,
		semanticDigest,
		sharded: Object.freeze({
			aggregateHeapPeakBytes,
			aggregateHeapSlope,
			// Zones advance epochs asynchronously; aggregateMemory fields sum epoch-indexed zone samples
			// rather than wall-clock-synchronized concurrent snapshots.
			aggregateMemorySampling: "epoch-indexed-sum-across-async-zones",
			aggregateOwnedPeakBytes,
			aggregateOwnedSlope,
			aggregateRssPeakBytes,
			childProcessSummary: Object.freeze({
				cleanExitCount,
				orphanCount,
				pids: Object.freeze(allPids),
				spawnedCount,
			}),
			cpu: Object.freeze({
				childCpuSeconds,
				coordinatorCpuSeconds: parentCpuSeconds,
				effectiveCoresUtilized: elapsedMs > 0 ? totalCpuSeconds / (elapsedMs / 1000) : 0,
				totalCpuSeconds,
			}),
			processCount: zoneCount + writerShards,
			remoteHosts: Object.freeze([...remoteHosts]),
			shardWriterCounts: Object.freeze(zoneReports.flatMap((report) => [...report.sharded.shardWriterCounts])),
			storageLayout,
			wireStats,
			writerShards,
			zoneCount,
			writersPerZone: R10_WRITERS,
		}),
		speculativeLullAborts: zoneReports.reduce((acc, report) => acc + report.speculativeLullAborts, 0),
		speculativeLullCommits: zoneReports.reduce((acc, report) => acc + report.speculativeLullCommits, 0),
		storageLayout,
		targetEpochs: epochs,
		totalDisplacedRecovered: zoneReports.reduce((acc, report) => acc + report.totalDisplacedRecovered, 0),
		totalMovesAdmitted: zoneReports.reduce((acc, report) => acc + report.totalMovesAdmitted, 0),
		totalOfflineCohortReturns: zoneReports.reduce((acc, report) => acc + report.totalOfflineCohortReturns, 0),
		proofScope: "per-zone-64w-live-v3-plus-global-wave3-carriers",
		topology: "multi-zone-sharded",
		wave3CarrierTelemetry: globalCarriers,
		writers,
		zoneCount,
		// Preserve each zone's raw post-GC Creator sample series so evaluateR10Report() can
		// independently recompute every zone's OLS slope and absolute ceiling from persisted reports.
		zoneSamples: Object.freeze(zoneReports.map((report) => report.samples)),
	});
	const evaluation = evaluateR10Report(rawReport);
	const summary = Object.freeze({ ...rawReport, evaluation });
	if (options.outPath !== undefined) {
		mkdirSync(resolve(options.outPath, ".."), { recursive: true });
		writeFileSync(options.outPath, `${JSON.stringify(summary, null, 2)}\n`);
	}
	return summary;
}

export async function runR10Subprocess(options = {}) {
	const mode = options.mode ?? process.env.R10_MODE ?? "single";
	if (mode === "sharded") {
		return runR10Sharded(options);
	}
	const writers = options.writers ?? Number(process.env.R10_WRITERS ?? R10_WRITERS);
	const singleRollover = options.singleRoomRollover === true;
	if (writers !== R10_WRITERS && !singleRollover) {
		throw new TypeError(`R10_SINGLE_MODE_WRITERS_UNSUPPORTED:${String(writers)}`);
	}
	const epochs = options.epochs ?? options.targetEpochs ?? Number(process.env.R10_EPOCHS ?? R10_DEFAULT_CI_EPOCHS);
	const restartEvery = options.restartEvery ?? Number(process.env.R10_RESTART_EVERY ?? R10_RESTART_EVERY_DEFAULT);
	const installConcurrency = options.installConcurrency ?? Number(process.env.R10_INSTALL_CONCURRENCY ?? 4);
	const storageLayout = options.storageLayout ?? process.env.R10_STORAGE_LAYOUT ?? "legacy";
	const importHook = workspacePackageImportHook({ expectedImports: expectedWorkspaceImports() });
	const args = [
		"--expose-gc",
		"--import=tsx",
		importHook,
		fileURLToPath(import.meta.url),
		"worker",
		...(singleRollover ? ["--single-room-rollover"] : []),
		"--writers",
		String(writers),
		"--epochs",
		String(epochs),
		"--restart-every",
		String(restartEvery),
		"--install-concurrency",
		String(installConcurrency),
		"--storage-layout",
		storageLayout,
		...(options.outPath !== undefined ? ["--out", options.outPath] : []),
		...(options.verbose ? ["--verbose"] : []),
	];
	const child = spawn(process.execPath, args, {
		cwd: REPOSITORY_ROOT,
		env: process.env,
		stdio: ["ignore", "pipe", "inherit"],
	});
	let stdout = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	const exitCode = await new Promise((done, fail) => {
		child.once("error", fail);
		child.once("exit", (code, signal) => done(code ?? (signal !== null ? 1 : 0)));
	});
	if (exitCode !== 0) {
		throw new Error(`R10_WORKER_EXITED_NONZERO:${String(exitCode)}`);
	}
	const markerLine = stdout
		.split("\n")
		.reverse()
		.find((line) => line.startsWith(RESULT_MARKER));
	if (markerLine === undefined) {
		throw new Error("R10_RESULT_MARKER_MISSING");
	}
	const parsed = JSON.parse(markerLine.slice(RESULT_MARKER.length));
	if (singleRollover) return Object.freeze(parsed);
	return Object.freeze({ ...parsed, evaluation: evaluateR10Report(parsed) });
}

async function runParent() {
	const config = parseConfig();
	const summary =
		config.mode === "sharded"
			? await runR10Sharded(config)
			: await runR10Subprocess({ ...config, epochs: config.targetEpochs });
	const { evaluation, latenciesMs } = summary;
	const shardedSuffix =
		summary.sharded === undefined
			? `cpuCores=${summary.cpu?.effectiveCoresUtilized.toFixed(2) ?? "n/a"}, `
			: `procs=${summary.sharded.processCount} (1+` +
				`${summary.sharded.writerShards} shards), ` +
				`aggOwnedPeakMiB=${(summary.sharded.aggregateOwnedPeakBytes / BYTES_PER_MIB).toFixed(2)}, ` +
				`aggOwnedSlope=${Math.round(summary.sharded.aggregateOwnedSlope)} B/epoch, ` +
				`wirePub=${summary.sharded.wireStats.wirePubFrames}f/${(summary.sharded.wireStats.wirePubBytes / 1024).toFixed(0)}KiB, ` +
				`snap=${summary.sharded.wireStats.snapStreamsOpened}s/${(summary.sharded.wireStats.snapBytes / BYTES_PER_MIB).toFixed(2)}MiB, ` +
				`cpuCores=${summary.sharded.cpu.effectiveCoresUtilized.toFixed(2)}, ` +
				`orphans=${summary.sharded.childProcessSummary.orphanCount}, `;
	process.stderr.write(
		`phase-6c-r-64writer-endurance[${summary.mode ?? "single"}:${summary.storageLayout ?? "legacy"}] PASS: transitions=${summary.completedTransitions}/${summary.targetEpochs}, ` +
			`writers=${summary.writers}, moves=${summary.totalMovesAdmitted}, ` +
			`offlineReturns=${summary.totalOfflineCohortReturns}, displacedRebased=${summary.totalDisplacedRecovered}, ` +
			`restarts=${summary.creatorRestarts}, lullsMaintained=${summary.creatorLullsMaintained}, digestMismatches=${summary.digestMismatches}, ` +
			`creatorMaxOwnedMiB=${(evaluation.maximumOwnedBytes / BYTES_PER_MIB).toFixed(2)} (limit 488.28 MiB / 512 MB), ` +
			`creatorMaxHeapMiB=${(evaluation.maximumHeapUsed / BYTES_PER_MIB).toFixed(2)}, ` +
			`creatorOwnedSlope=${Math.round(evaluation.ownedBytesSlope)} B/epoch (limit ${evaluation.slopeLimit}), ` +
			`creatorHeapSlope=${Math.round(evaluation.heapSlope)} B/epoch, ` +
			shardedSuffix +
			`peakMaintProof=${summary.peakMaintenanceProofBytes} B (${(summary.peakMaintenanceProofBytes / BYTES_PER_MIB).toFixed(2)} / 4.00 MiB), ` +
			`peakOrdProof=${summary.peakOrdinaryProofBytes} B (${(summary.peakOrdinaryProofBytes / BYTES_PER_MIB).toFixed(2)} / 1.25 MiB), ` +
			`sealP50/P95=${latenciesMs.sealP50.toFixed(1)}/${(latenciesMs.sealP95 ?? latenciesMs.sealP99).toFixed(1)}ms, ` +
			`adoptP50/P95=${latenciesMs.adoptP50.toFixed(1)}/${(latenciesMs.adoptP95 ?? latenciesMs.adoptP99).toFixed(1)}ms, ` +
			`lullP50/P95=${latenciesMs.lullP50.toFixed(1)}/${(latenciesMs.lullP95 ?? latenciesMs.lullP99).toFixed(1)}ms, ` +
			`writerInstP50/P95=${(latenciesMs.writerInstallP50 ?? 0).toFixed(1)}/${(latenciesMs.writerInstallP95 ?? 0).toFixed(1)}ms, ` +
			`writerLullP50/P95=${(latenciesMs.writerLullP50 ?? 0).toFixed(1)}/${(latenciesMs.writerLullP95 ?? 0).toFixed(1)}ms, ` +
			`writerReopP50/P95=${(latenciesMs.writerReopenP50 ?? 0).toFixed(1)}/${(latenciesMs.writerReopenP95 ?? 0).toFixed(1)}ms, ` +
			`elP99Med/Max=${latenciesMs.eventLoopP99Median.toFixed(1)}/${latenciesMs.eventLoopP99Max.toFixed(1)}ms, ` +
			`elapsed=${(summary.elapsedMs / 1000).toFixed(1)}s (${(summary.elapsedMs / 1000 / summary.targetEpochs).toFixed(2)}s/epoch)\n`
	);
	process.stdout.write(
		`${JSON.stringify({ evaluation, latenciesMs, mode: summary.mode, proofScope: evaluation.proofScope, semanticDigest: summary.semanticDigest, sharded: summary.sharded, storageLayout: summary.storageLayout, topology: evaluation.topology, zoneCount: evaluation.zoneCount })}\n`
	);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
	const runner = process.argv[2] === "worker" ? runWorker : runParent;
	runner().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
