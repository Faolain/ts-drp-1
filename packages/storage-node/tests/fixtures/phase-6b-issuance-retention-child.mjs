import { issuanceCrashCheckpoints } from "./issuance-crash-checkpoints.mjs";

const [primaryFilename, target] = process.argv.slice(2);
if (primaryFilename === undefined || target === undefined) {
	throw new TypeError("D109B_CHILD_ARGUMENTS_INVALID");
}

const checkpoints = issuanceCrashCheckpoints.install(target, [
	{ pattern: /^\s*DELETE\s+FROM\s+issued_records\b/iu, before: "before-delete", after: "after-issued-delete" },
	{ pattern: /^\s*DELETE\s+FROM\s+issuance_outbox\b/iu, after: "after-pair-delete" },
	{ pattern: /^\s*UPDATE\s+lineages\b/iu, after: "after-watermark-write" },
]);

try {
	const [{ encodeCanonical }, issuance, maintenanceModule] = await Promise.all([
		import("../../../canonical/dist/src/index.js"),
		import("../../dist/src/issuance.js"),
		import("../../dist/src/issuance-maintenance.js"),
	]);
	const scope = Object.freeze({ author: "a".repeat(64), objectId: `creator:${"b".repeat(32)}` });
	const store = issuance.createNodeDurableIssuanceStore({ primaryFilename });
	const maintenance = maintenanceModule.resolveNodeDurableIssuancePruningMaintenance(store);
	if (maintenance === undefined) throw new TypeError("D109B_NODE_MAINTENANCE_MISSING");
	for (let index = 0; index < 2; index += 1) {
		const commit = await store.transactIssue(scope, (authorSequence) => {
			const envelope = {
				canonicalPreimageBytes: encodeCanonical({
					author: scope.author,
					authorSequence,
					epoch: 4,
					kind: "drp-vertex",
					objectId: scope.objectId,
					protocolMajor: 3,
				}),
				digest: Uint8Array.of(11 + index, 21 + index),
				signature: Uint8Array.of(31 + index, 41 + index),
			};
			return Promise.resolve({
				authorSequence,
				envelope,
				issuedRecord: { authorSequence, envelope, scope },
				outboxEntry: { authorSequence, envelope, scope },
			});
		});
		await store.compareAndMarkOutboxPublished({
			authorSequence: commit.authorSequence,
			digest: commit.envelope.digest,
			scope,
		});
	}
	const state = await maintenance.inspectPruningState(scope);
	checkpoints.arm();
	const receipt = await maintenance.prunePublishedPrefix({
		closedEpoch: 4,
		commitQcRef: { byteLength: 32, digest: "e".repeat(64) },
		expectedLineage: state.lineage,
		expectedPrunedThroughAuthorSequence: state.prunedThroughAuthorSequence,
		scope,
		snapshotManifestDigest: "f".repeat(64),
		throughAuthorSequence: 1,
	});
	process.send?.({ kind: "complete", receipt });
	await store.close();
} catch (error) {
	process.send?.({
		kind: "child-error",
		message: error instanceof Error ? (error.stack ?? error.message) : String(error),
	});
	process.exitCode = 1;
}
