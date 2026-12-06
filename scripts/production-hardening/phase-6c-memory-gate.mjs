/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc -- Plain JavaScript CLI runner. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
	D110A_ABSOLUTE_LIMIT_BYTES,
	d110aOlsSlope,
	d110aSemanticDigest,
} from "../../tests/fixtures/phase-6c/retained-heap-contract.ts";
import { workspacePackageImportHook } from "../../tests/fixtures/shared/workspace-package-subprocess.mjs";

// Bounded CI Phase 6c retained-heap gate (fits within benchmark-memory.yml's 8-minute job timeout
// while exercising genuine V3 creator close, adoption, durable pruning, receipt-gated runtime
// reclamation, post-GC sampling, absolute ceiling, and steady-state OLS slope). This is a daily CI
// backstop/gate and does not replace or relabel the 64-object / 1,000,000-op D.110a full run.
export const PHASE6C_CI_OBJECT_EPOCHS = 16;
export const PHASE6C_CI_ACTIVE_ROOMS = 4;
export const PHASE6C_CI_BATCHES_PER_OBJECT = 2;
export const PHASE6C_CI_OPS_PER_BATCH = 16;
export const PHASE6C_CI_OPS_PER_OBJECT = PHASE6C_CI_BATCHES_PER_OBJECT * PHASE6C_CI_OPS_PER_BATCH;
export const PHASE6C_CI_SLOPE_START_INDEX = 8;
export const PHASE6C_CI_SLOPE_LIMIT_BYTES = 2 * 1024 * 1024;
const BYTES_PER_MIB = 1024 * 1024;

const REPOSITORY_ROOT = resolve(import.meta.dirname, "../..");

function built(relativePath) {
	const fullPath = resolve(REPOSITORY_ROOT, relativePath);
	if (!existsSync(fullPath) || readFileSync(fullPath).byteLength === 0) {
		throw new TypeError(`PHASE6C_CI_BUILT_TARGET_MISSING:${relativePath}`);
	}
	return fullPath;
}

function expectedWorkspaceImports() {
	return Object.freeze({
		"@ts-drp/blueprint-catalog": built("packages/blueprint-catalog/dist/src/index.js"),
		"@ts-drp/canonical": built("packages/canonical/dist/src/index.js"),
		"@ts-drp/compaction": built("packages/compaction/dist/src/index.js"),
		"@ts-drp/control-plane": built("packages/control-plane/dist/src/index.js"),
		"@ts-drp/issuance-store": built("packages/issuance-store/dist/src/index.js"),
		"@ts-drp/issuance-store/maintenance": built("packages/issuance-store/dist/src/maintenance.js"),
		"@ts-drp/keychain/finality": built("packages/keychain/dist/src/finality.js"),
		"@ts-drp/live-journal": built("packages/live-journal/dist/src/index.js"),
		"@ts-drp/message-queue": built("packages/message-queue/dist/src/index.js"),
		"@ts-drp/node/creator-adoption": built("packages/node/dist/src/creator-adoption.js"),
		"@ts-drp/node/creator-adoption-activate": built("packages/node/dist/src/creator-adoption-activate.js"),
		"@ts-drp/node/creator-adoption-commit": built("packages/node/dist/src/creator-adoption-commit.js"),
		"@ts-drp/node/creator-close": built("packages/node/dist/src/creator-close.js"),
		"@ts-drp/node/v3-live": built("packages/node/dist/src/v3-live.js"),
		"@ts-drp/protocol-v3": built("packages/protocol-v3/dist/src/public.js"),
		"@ts-drp/storage": built("packages/storage/dist/src/index.js"),
		"@ts-drp/storage/maintenance": built("packages/storage/dist/src/maintenance.js"),
		"@ts-drp/storage/snapshot-transfer": built("packages/storage/dist/src/snapshot-transfer.js"),
		"@ts-drp/storage-browser/seal-evidence": built("packages/storage-browser/dist/src/seal-evidence.js"),
		"@ts-drp/storage-browser/seal-vote": built("packages/storage-browser/dist/src/seal-vote.js"),
		"@ts-drp/storage-browser/snapshot-transfer": built("packages/storage-browser/dist/src/snapshot-transfer.js"),
		"@ts-drp/storage-node": built("packages/storage-node/dist/src/index.js"),
		"@ts-drp/storage-node/issuance": built("packages/storage-node/dist/src/issuance.js"),
		"@ts-drp/storage-node/issuance-maintenance": built("packages/storage-node/dist/src/issuance-maintenance.js"),
		"@ts-drp/storage-node/live-journal": built("packages/storage-node/dist/src/live-journal.js"),
		"@ts-drp/storage-node/maintenance": built("packages/storage-node/dist/src/maintenance.js"),
		"@ts-drp/types": built("packages/types/dist/src/index.js"),
		"@ts-drp/utils/memory-benchmark": built("packages/utils/dist/src/memory-benchmark/index.js"),
	});
}

function createBenchmarkEntry(name, observations, unit, normalizingFactor) {
	if (observations.length === 0) throw new TypeError(`PHASE6C_CI_EMPTY_OBSERVATIONS:${name}`);
	const avg = observations.reduce((sum, value) => sum + value, 0) / observations.length;
	const variance = observations.reduce((sum, value) => sum + (value - avg) ** 2, 0) / observations.length;
	const stdDev = Math.sqrt(variance);
	const value = avg / normalizingFactor;
	const percentStdDev = value === 0 ? 0 : (stdDev / normalizingFactor / Math.abs(value)) * 100;
	return {
		extra: `${observations.length} steady-state epochs sampled (window=${PHASE6C_CI_ACTIVE_ROOMS})`,
		name,
		range: `±${percentStdDev.toFixed(2)}%`,
		unit,
		value,
	};
}

export function evaluatePhase6cCiSamples({ objectResults, samples, semanticDigest }) {
	if (objectResults.length !== PHASE6C_CI_OBJECT_EPOCHS || samples.length !== PHASE6C_CI_OBJECT_EPOCHS) {
		throw new TypeError("PHASE6C_CI_SAMPLE_COUNT_INVALID");
	}
	if (semanticDigest !== d110aSemanticDigest(objectResults)) {
		throw new TypeError("PHASE6C_CI_SEMANTIC_DIGEST_INVALID");
	}
	const maximumHeapUsed = Math.max(...samples.map(({ memory }) => memory.heapUsed));
	const maximumOwnedBytes = Math.max(...samples.map(({ memory }) => memory.ownedBytes));
	if (maximumHeapUsed >= D110A_ABSOLUTE_LIMIT_BYTES) throw new TypeError("PHASE6C_CI_HEAP_ABSOLUTE_EXCEEDED");
	if (maximumOwnedBytes >= D110A_ABSOLUTE_LIMIT_BYTES) throw new TypeError("PHASE6C_CI_OWNED_BYTES_ABSOLUTE_EXCEEDED");

	const steadyWindow = samples.slice(PHASE6C_CI_SLOPE_START_INDEX);
	if (
		steadyWindow.length < 2 ||
		steadyWindow.some(({ activeSuccessors }) => activeSuccessors !== PHASE6C_CI_ACTIVE_ROOMS)
	) {
		throw new TypeError("PHASE6C_CI_STEADY_WINDOW_INVALID");
	}
	const heapSlope = d110aOlsSlope(steadyWindow, ({ memory }) => memory.heapUsed);
	const arrayBufferSlope = d110aOlsSlope(steadyWindow, ({ memory }) => memory.arrayBuffers);
	const ownedBytesSlope = d110aOlsSlope(steadyWindow, ({ memory }) => memory.ownedBytes);
	if (heapSlope > PHASE6C_CI_SLOPE_LIMIT_BYTES) {
		throw new TypeError(`PHASE6C_CI_HEAP_SLOPE_EXCEEDED:${Math.round(heapSlope)}`);
	}
	if (arrayBufferSlope > PHASE6C_CI_SLOPE_LIMIT_BYTES) {
		throw new TypeError(`PHASE6C_CI_ARRAY_BUFFER_SLOPE_EXCEEDED:${Math.round(arrayBufferSlope)}`);
	}
	if (ownedBytesSlope > PHASE6C_CI_SLOPE_LIMIT_BYTES) {
		throw new TypeError(`PHASE6C_CI_OWNED_BYTES_SLOPE_EXCEEDED:${Math.round(ownedBytesSlope)}`);
	}

	const benchmarks = [
		createBenchmarkEntry(
			"Phase 6c post-GC ownedBytes (steady-state)",
			steadyWindow.map(({ memory }) => memory.ownedBytes),
			"MB",
			BYTES_PER_MIB
		),
		createBenchmarkEntry(
			"Phase 6c post-GC heapUsed (steady-state)",
			steadyWindow.map(({ memory }) => memory.heapUsed),
			"MB",
			BYTES_PER_MIB
		),
		createBenchmarkEntry(
			"Phase 6c post-GC arrayBuffers (steady-state)",
			steadyWindow.map(({ memory }) => memory.arrayBuffers),
			"MB",
			BYTES_PER_MIB
		),
	];

	return Object.freeze({
		arrayBufferSlope,
		benchmarks,
		heapSlope,
		maximumHeapUsed,
		maximumOwnedBytes,
		ownedBytesSlope,
	});
}

function installBrowserStoreEnvironment() {
	if (typeof indexedDB !== "object") throw new TypeError("PHASE6C_CI_INDEXED_DB_MISSING");
	Object.defineProperty(navigator, "storage", {
		configurable: true,
		value: Object.freeze({ estimate: () => Promise.resolve({ quota: 1_000_000_000_000, usage: 0 }) }),
	});
}

async function postGcReading() {
	if (typeof globalThis.gc !== "function") throw new TypeError("PHASE6C_CI_EXPOSE_GC_REQUIRED");
	for (let turn = 0; turn < 3; turn += 1) {
		globalThis.gc();
		await new Promise((done) => setImmediate(done));
	}
	const memory = process.memoryUsage();
	if (memory.arrayBuffers > memory.external) throw new TypeError("PHASE6C_CI_MEMORY_ACCOUNTING_INVALID");
	return Object.freeze({
		arrayBuffers: memory.arrayBuffers,
		external: memory.external,
		heapUsed: memory.heapUsed,
		ownedBytes: memory.heapUsed + memory.arrayBuffers,
		rss: memory.rss,
	});
}

async function runWorker() {
	installBrowserStoreEnvironment();

	/* eslint-disable import/no-unresolved -- Worker resolves built workspace subpaths via workspacePackageImportHook. */
	const canonicalMod = await import("@ts-drp/canonical");
	const issuanceStoreMod = await import("@ts-drp/issuance-store");
	const creatorAdoptionMod = await import("@ts-drp/node/creator-adoption");
	const creatorAdoptionActivateMod = await import("@ts-drp/node/creator-adoption-activate");
	const creatorAdoptionCommitMod = await import("@ts-drp/node/creator-adoption-commit");
	const creatorCloseMod = await import("@ts-drp/node/creator-close");
	const v3LiveMod = await import("@ts-drp/node/v3-live");
	const sealEvidenceMod = await import("@ts-drp/storage-browser/seal-evidence");
	const sealVoteMod = await import("@ts-drp/storage-browser/seal-vote");
	const snapshotTransferMod = await import("@ts-drp/storage-browser/snapshot-transfer");
	const storageNodeMod = await import("@ts-drp/storage-node");
	const storageNodeIssuanceMod = await import("@ts-drp/storage-node/issuance");
	const storageNodeIssuanceMaintMod = await import("@ts-drp/storage-node/issuance-maintenance");
	const storageNodeJournalMod = await import("@ts-drp/storage-node/live-journal");
	const storageNodeMaintMod = await import("@ts-drp/storage-node/maintenance");
	/* eslint-enable import/no-unresolved */
	const cleanupMod = await import(pathToFileURL(built("packages/node/dist/src/internal/closed-epoch-cleanup.js")).href);
	const reclaimMod = await import(pathToFileURL(built("packages/node/dist/src/internal/runtime-reclamation.js")).href);
	const adoptionContractMod = await import("../../tests/fixtures/phase-6a-v3/creator-adoption-contract.ts");

	const { decodeCanonical } = canonicalMod;
	const { MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT } = issuanceStoreMod;
	const { resolveNodeAheReclamationMaintenance } = storageNodeMaintMod;
	const { bytesForRef, commitGenuineCreatorAdoptionFixture, openGenuineCreatorAdoptionFixture } = adoptionContractMod;

	const creatorModules = Object.freeze({
		activateCreatorSuccessorAdoption: creatorAdoptionActivateMod.activateCreatorSuccessorAdoption,
		activateV3LivePlane: v3LiveMod.activateV3LivePlane,
		bindCreatorLiveClose: creatorCloseMod.bindCreatorLiveClose,
		bindV3BlueprintLivePlane: v3LiveMod.bindV3BlueprintLivePlane,
		commitCreatorSuccessorAdoption: creatorAdoptionCommitMod.commitCreatorSuccessorAdoption,
		createBrowserSnapshotQuarantineStore: snapshotTransferMod.createBrowserSnapshotQuarantineStore,
		createNodeDurableIssuanceStore: storageNodeIssuanceMod.createNodeDurableIssuanceStore,
		createNodeDurableLiveJournalStore: storageNodeJournalMod.createNodeDurableLiveJournalStore,
		createSqliteAheDurableStore: storageNodeMod.createSqliteAheDurableStore,
		openBrowserSealEvidenceStore: sealEvidenceMod.openBrowserSealEvidenceStore,
		openBrowserSealVoteStore: sealVoteMod.openBrowserSealVoteStore,
		prepareV3LiveGeneration: v3LiveMod.prepareV3LiveGeneration,
		recoverV3LiveReplica: v3LiveMod.recoverV3LiveReplica,
		resolveNodeDurableIssuancePruningMaintenance:
			storageNodeIssuanceMaintMod.resolveNodeDurableIssuancePruningMaintenance,
		routeV3Ingress: v3LiveMod.routeV3Ingress,
		verifyCreatorSuccessorAdoption: creatorAdoptionMod.verifyCreatorSuccessorAdoption,
	});

	const snapshotApplicationState = (bytes) => {
		const payload = decodeCanonical(bytes);
		if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
			throw new TypeError("PHASE6C_CI_PRE_CLOSE_STATE_MISSING");
		}
		const state = Reflect.get(payload, "application");
		if (typeof state !== "number" || !Number.isSafeInteger(state)) {
			throw new TypeError("PHASE6C_CI_PRE_CLOSE_STATE_MISSING");
		}
		return state;
	};

	const readOutboxThroughBoundary = async (base, boundary) => {
		const scope = base.evidence.issuanceScope;
		const records = [];
		let afterKey;
		while (records.length <= boundary) {
			const remaining = boundary + 1 - records.length;
			const page = await base.evidence.issuanceStore.readOutboxPage({
				...(afterKey === undefined ? {} : { afterKey }),
				limit: Math.min(MAXIMUM_DURABLE_ISSUANCE_PAGE_LIMIT, remaining),
				scope,
			});
			if (page.length === 0 || page.length > remaining) {
				throw new TypeError("PHASE6C_CI_OUTBOX_BOUNDARY_INVALID");
			}
			for (const record of page) records.push(record);
			const last = records.at(-1);
			afterKey = Object.freeze([scope.objectId, scope.author, last.commit.authorSequence]);
		}
		return Object.freeze(records);
	};

	const runObjectEpoch = async (index) => {
		const objectId = `creator:${index.toString(16).padStart(32, "0")}`;
		const expectedPreCloseState = 3 + PHASE6C_CI_OPS_PER_OBJECT;
		let appliedWorkloadOperations = 0;
		const base = await openGenuineCreatorAdoptionFixture({
			applicationBatch: true,
			beforeCreatorClose: async ({ firstLogicalTime, plane, signRegisteredVertexDigest }) => {
				let logicalTime = firstLogicalTime;
				let latest;
				for (let batch = 0; batch < PHASE6C_CI_BATCHES_PER_OBJECT; batch += 1) {
					const operations = Object.freeze(
						Array.from({ length: PHASE6C_CI_OPS_PER_BATCH }, () =>
							Object.freeze({
								logicalTime: logicalTime++,
								operation: Object.freeze({ action: "add", value: 1 }),
							})
						)
					);
					const issued = await plane.issueLocal({ operations, signRegisteredVertexDigest });
					if (!issued.ok) throw new TypeError(`PHASE6C_CI_ISSUE_FAILED:${issued.kind}`);
					const published = await plane.publishPending();
					if (!published.ok || published.kind !== "published") {
						throw new TypeError(`PHASE6C_CI_PUBLISH_FAILED:${published.kind}`);
					}
					appliedWorkloadOperations += PHASE6C_CI_OPS_PER_BATCH;
					latest = Object.freeze({ authorSequence: issued.authorSequence, digest: issued.digest });
				}
				return latest;
			},
			modules: creatorModules,
			objectId,
		});

		let successor;
		let retained = false;
		try {
			const prepared = await commitGenuineCreatorAdoptionFixture(base);
			const activated = await base.modules.activateCreatorSuccessorAdoption({
				capability: prepared.capability,
				expectedRoomHead: Object.freeze({
					currentAnchorDigest: prepared.descriptor.anchorDigest,
					epoch: prepared.descriptor.epoch,
					objectId: prepared.descriptor.objectId,
				}),
				handle: base.handle,
				...base.runtimeBindings,
			});
			if (activated.ok !== true || activated.handle === null || typeof activated.handle !== "object") {
				throw new TypeError(`PHASE6C_CI_ACTIVATION_FAILED:${String(activated.kind)}`);
			}
			successor = activated.handle;

			const preCloseState = snapshotApplicationState(base.evidence.exactCanonicalPayloadBytes);
			if (preCloseState !== expectedPreCloseState) {
				throw new TypeError(`PHASE6C_CI_PRE_CLOSE_STATE_INVALID:${preCloseState}`);
			}

			const boundary = base.evidence.localIssued.authorSequence;
			const sourceOutbox = await readOutboxThroughBoundary(base, boundary);
			for (const { commit } of sourceOutbox) {
				await base.evidence.issuanceStore.compareAndMarkOutboxPublished({
					authorSequence: commit.authorSequence,
					digest: Uint8Array.from(commit.envelope.digest),
					scope: base.evidence.issuanceScope,
				});
			}
			const published = await readOutboxThroughBoundary(base, boundary);
			const issuanceMaintenance = base.evidence.issuanceMaintenance;
			const issuanceState = await issuanceMaintenance.inspectPruningState(base.evidence.issuanceScope);
			const issuanceReceipt = await issuanceMaintenance.prunePublishedPrefix(
				Object.freeze({
					closedEpoch: base.evidence.closeResult.epoch,
					commitQcRef: base.evidence.closeResult.commitQcRef,
					expectedLineage: issuanceState.lineage,
					expectedPrunedThroughAuthorSequence: issuanceState.prunedThroughAuthorSequence,
					scope: issuanceState.scope,
					snapshotManifestDigest: base.evidence.declaration.scope.manifestDigest,
					throughAuthorSequence: boundary,
				})
			);

			const inspection = await base.handle.inspectDurableHead();
			const generations = Object.freeze([
				...base.evidence.generations.map((record) =>
					Object.freeze({
						...record,
						state: record.generationId === base.evidence.proposed.head.generationId ? "Superseded" : record.state,
					})
				),
				Object.freeze({
					baseExpectedHead: base.evidence.proposed.head,
					closure: Object.freeze(inspection.references.map((reference) => Object.freeze({ ...reference }))),
					closureDigest: inspection.head.closureDigest,
					generationId: inspection.head.generationId,
					objectId: inspection.head.objectId,
					state: "Adopted",
				}),
			]);
			const cut = decodeCanonical(bytesForRef(base.evidence.proposed, base.evidence.closeResult.cutValueRef));
			const planned = cleanupMod.planClosedEpochCleanup({
				adoption: Object.freeze({ activeHead: prepared.head, adopted: true }),
				availabilityPolicyDigest: String(cut.availabilityPolicyDigest),
				close: Object.freeze({
					closedEpoch: base.evidence.closeResult.epoch,
					commitQcRef: base.evidence.closeResult.commitQcRef,
					objectId: prepared.head.objectId,
					verified: true,
				}),
				expectedHead: prepared.head,
				generations,
				issuance: Object.freeze({
					complete: true,
					lineage: issuanceReceipt.observedLineage,
					prunedThroughAuthorSequence: null,
					rows: Object.freeze(
						published.map(({ commit, publishState }) =>
							Object.freeze({
								authorSequence: commit.authorSequence,
								epoch: base.evidence.closeResult.epoch,
								issued: true,
								outbox: true,
								publishState,
							})
						)
					),
					scope: base.evidence.issuanceScope,
					throughAuthorSequence: boundary,
				}),
				snapshot: Object.freeze({
					adopted: true,
					manifestDigest: base.evidence.declaration.scope.manifestDigest,
				}),
			});
			if (!planned.ok) throw new TypeError(`PHASE6C_CI_CLEANUP_PLAN_REFUSED:${planned.reason}`);

			const aheMaintenance = resolveNodeAheReclamationMaintenance(base.evidence.aheBackend);
			if (aheMaintenance === undefined) throw new TypeError("PHASE6C_CI_AHE_MAINTENANCE_MISSING");
			const aheReceipt = await aheMaintenance.reclaimClosedEpoch(
				Object.freeze({
					activeGenerationId: planned.plan.activeGenerationId,
					availabilityPolicyDigest: planned.plan.availabilityPolicyDigest,
					closedEpoch: planned.plan.closedEpoch,
					expectedHead: planned.plan.expectedHead,
					lineageFloor: planned.plan.lineageFloor,
					objectId: planned.plan.objectId,
					rollbackGenerationIds: planned.plan.rollbackGenerationIds,
				})
			);

			const reclaimed = await reclaimMod.reclaimInstalledV3Runtime({
				aheReceipt,
				issuanceReceipt,
				successor,
			});
			if (reclaimed.ok !== true || reclaimed.replay !== false) {
				throw new TypeError(`PHASE6C_CI_RECLAMATION_FAILED:${String(reclaimed.code)}`);
			}

			const successorIssued = await successor.issueLocal({
				operations: Object.freeze([
					Object.freeze({
						logicalTime: expectedPreCloseState,
						operation: Object.freeze({ action: "add", value: 1 }),
					}),
				]),
				signRegisteredVertexDigest: base.signRegisteredVertexDigest,
			});
			if (!successorIssued.ok) throw new TypeError(`PHASE6C_CI_SUCCESSOR_ISSUE_FAILED:${successorIssued.kind}`);
			const successorPublished = await successor.publishPending();
			if (!successorPublished.ok || successorPublished.kind !== "published") {
				throw new TypeError(`PHASE6C_CI_SUCCESSOR_PUBLISH_FAILED:${successorPublished.kind}`);
			}

			const close = async () => {
				await Promise.resolve(successor.deactivate());
				await base.close();
			};
			retained = true;
			return Object.freeze({
				result: Object.freeze({
					appliedWorkloadOperations,
					objectId: base.evidence.current.head.objectId,
					postSuccessorState: preCloseState + 1,
					preCloseState,
				}),
				retained: Object.freeze({ close }),
			});
		} finally {
			if (!retained) {
				await Promise.resolve(successor?.deactivate());
				await base.close();
			}
		}
	};

	await postGcReading();
	const objectResults = [];
	const samples = [];
	const activeWindow = [];
	try {
		for (let index = 0; index < PHASE6C_CI_OBJECT_EPOCHS; index += 1) {
			const completed = await runObjectEpoch(index);
			objectResults.push(completed.result);
			activeWindow.push(completed.retained);
			if (activeWindow.length > PHASE6C_CI_ACTIVE_ROOMS) {
				const displaced = activeWindow.shift();
				await displaced.close();
			}
			samples.push(
				Object.freeze({
					activeSuccessors: activeWindow.length,
					appliedWorkloadOperations: (index + 1) * PHASE6C_CI_OPS_PER_OBJECT,
					completedObjectEpochs: index + 1,
					eventLoopTurns: 3,
					gcTurns: 3,
					index,
					memory: await postGcReading(),
					phase: "during-execution",
				})
			);
		}
		const semanticDigest = d110aSemanticDigest(objectResults);
		const evaluated = evaluatePhase6cCiSamples({ objectResults, samples, semanticDigest });
		process.stderr.write(
			`phase-6c-memory-gate: ${PHASE6C_CI_OBJECT_EPOCHS} object-epochs, activeWindow=${PHASE6C_CI_ACTIVE_ROOMS}, ` +
				`maxOwnedMiB=${(evaluated.maximumOwnedBytes / BYTES_PER_MIB).toFixed(2)}, ` +
				`ownedSlopeBytesPerEpoch=${Math.round(evaluated.ownedBytesSlope)}, ` +
				`heapSlopeBytesPerEpoch=${Math.round(evaluated.heapSlope)}, ` +
				`arrayBufferSlopeBytesPerEpoch=${Math.round(evaluated.arrayBufferSlope)}, ` +
				`digest=${semanticDigest.slice(0, 12)}\n`
		);
		process.stdout.write(`${JSON.stringify(evaluated.benchmarks)}\n`);
	} finally {
		for (const retained of activeWindow) await retained.close();
	}
}

async function runParent() {
	const importHook = workspacePackageImportHook({ expectedImports: expectedWorkspaceImports() });
	const child = spawn(
		process.execPath,
		[
			"--expose-gc",
			"--import=tsx",
			"--import=fake-indexeddb/auto",
			importHook,
			resolve(import.meta.dirname, "phase-6c-memory-gate.mjs"),
			"worker",
		],
		{ cwd: REPOSITORY_ROOT, env: process.env, stdio: ["ignore", "inherit", "inherit"] }
	);
	const exitCode = await new Promise((done, fail) => {
		child.once("error", fail);
		child.once("exit", (code, signal) => done(code ?? (signal !== null ? 1 : 0)));
	});
	process.exitCode = exitCode;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
	const runner = process.argv[2] === "worker" ? runWorker : runParent;
	runner().catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
