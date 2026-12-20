import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { openCertifiedSuccessorTrust } from "@ts-drp/protocol-v3/creator-close";
import {
	type AheDurableStore,
	digestBlob,
	type ExpectedHead,
	type GenerationRecord,
	parseGenerationId,
	parseStorageObjectId,
	type PresentHead,
} from "@ts-drp/storage";
import {
	AHE_RECLAMATION_LOCAL_ONLY_POLICY_DIGEST,
	aheReclamationMaintenanceForStore,
} from "@ts-drp/storage/maintenance";

import {
	type CreateMultiSignerCloseCoordinatorInput,
	type MultiSignerCloseCoordinatorHandle,
	openMultiSignerCloseCoordinator,
} from "./multisigner-room-close.js";

export interface CreateCertifiedV3RoomSessionInput {
	readonly certifiedRoom: CreateMultiSignerCloseCoordinatorInput;
	/** Caller-owned, scoped to this certified object. */
	readonly store: AheDurableStore;
}
export type V3LiveRoom = MultiSignerCloseCoordinatorHandle;
export interface CertifiedV3RoomSession extends V3LiveRoom {
	readonly objectId: string;
	readonly authority: V3LiveRoom["currentTrust"];
}

function checked<T>(result: { ok: true; value: T } | { ok: false; reason: string }): T {
	if (!result.ok) throw new Error(`CERTIFIED_AHE_${result.reason}`);
	return result.value;
}

// Only the local-copy contract can be mapped to the native two-rollback maintenance policy.
const localPolicy = encodeCanonical({
	kind: "drp-availability-policy",
	minLocalCopies: 1,
	minMirrors: 0,
	minRollbackGenerations: 2,
	protocolMajor: 3,
});

async function reclaim(store: AheDurableStore, head: PresentHead, closedEpoch: number): Promise<void> {
	const maintenance = aheReclamationMaintenanceForStore(store);
	if (!maintenance || closedEpoch < 3) return;
	const { objectId } = head;
	const page = checked(await store.readGenerationPage({ objectId, limit: 16 }));
	if (page.nextCursor !== null) throw new Error("CERTIFIED_LINEAGE_OVERFLOW");
	const rows = new Map(page.generations.map((row) => [row.generationId, row]));
	const lineage: GenerationRecord[] = [];
	let cursor: ExpectedHead = head;
	while (cursor.kind === "present") {
		const row = rows.get(cursor.generationId);
		if (!row || row.closureDigest !== cursor.closureDigest || lineage.length >= rows.size)
			throw new Error("CERTIFIED_LINEAGE_INVALID");
		lineage.push(row);
		cursor = row.baseExpectedHead;
	}
	const [, previous, floor, ...obsolete] = lineage;
	if (!previous || !floor || !obsolete.length) return;
	await maintenance.reclaimClosedEpoch({
		objectId,
		expectedHead: head,
		activeGenerationId: head.generationId,
		closedEpoch,
		availabilityPolicyDigest: AHE_RECLAMATION_LOCAL_ONLY_POLICY_DIGEST,
		rollbackGenerationIds: [previous.generationId, floor.generationId],
		lineageFloor: {
			generationId: floor.generationId,
			expectedBaseExpectedHead: floor.baseExpectedHead,
			replacementBaseExpectedHead: { kind: "none", objectId },
			deleteGenerationIds: obsolete.map((row) => row.generationId),
		},
		classifiedSourceGenerations: obsolete,
		independentSourceGenerations: [],
	});
}

type Proof = { exactCanonicalCommitQcBytes: Uint8Array; exactCanonicalCutValueBytes: Uint8Array };

/** Reconstruct branded trust from the pinned genesis, never from serialized trust fields.
 * Each active generation carries the proof chain and only the latest application snapshot. */
export async function openCertifiedLiveRoom({
	certifiedRoom: input,
	store,
}: CreateCertifiedV3RoomSessionInput): Promise<V3LiveRoom> {
	let trust = input.initialTrust;
	const objectId = checked(parseStorageObjectId(trust.objectId));
	if (trust.currentEpoch !== 0 || compareBytes(input.exactCanonicalAvailabilityPolicyBytes, localPolicy) !== 0)
		throw new TypeError("CERTIFIED_GENESIS_OR_POLICY_INVALID");
	const active = checked(await store.recoverActiveGeneration(objectId));
	let head: ExpectedHead = active.head;
	let proofs: Proof[] = [];
	let snapshot: Uint8Array | undefined;
	if (active.kind === "active") {
		const [ref] = active.references;
		if (!ref || active.references.length !== 1) throw new Error("CERTIFIED_CLOSURE_INVALID");
		const bytes = checked(await store.getBlob(ref.digest));
		if (!bytes || checked(digestBlob(bytes)) !== ref.digest) throw new Error("CERTIFIED_BLOB_INVALID");
		const record = decodeCanonical(bytes) as { proofs: Proof[]; snapshot: Uint8Array };
		if (!Array.isArray(record.proofs) || !record.proofs.length || !(record.snapshot instanceof Uint8Array))
			throw new Error("CERTIFIED_RECORD_INVALID");
		for (const { exactCanonicalCommitQcBytes, exactCanonicalCutValueBytes } of record.proofs) {
			const opened = openCertifiedSuccessorTrust({
				currentTrust: trust,
				exactCanonicalCommitQcBytes,
				exactCanonicalCutValueBytes,
			});
			if (!opened.ok) throw new Error(`CERTIFIED_REPLAY_${opened.reason}`);
			trust = opened.trust;
		}
		proofs = record.proofs;
		snapshot = record.snapshot;
		if (active.head.generationId !== trust.currentAnchorDigest) throw new Error("CERTIFIED_HEAD_MISMATCH");
		await reclaim(store, active.head, trust.currentEpoch - 1);
	}
	return openMultiSignerCloseCoordinator(
		{ ...input, initialTrust: trust },
		{
			...(snapshot === undefined ? {} : { snapshot }),
			async adopt(transition) {
				const next = [
					...proofs,
					{
						exactCanonicalCommitQcBytes: transition.exactCanonicalCommitQcBytes.slice(),
						exactCanonicalCutValueBytes: transition.exactCanonicalCutValueBytes.slice(),
					},
				];
				const bytes = encodeCanonical({ proofs: next, snapshot: transition.snapshotBytes });
				const digest = checked(digestBlob(bytes));
				const generationId = checked(parseGenerationId(transition.successorAnchorDigest));
				const scope = { objectId, generationId };
				const staged = await store.beginGeneration({
					...scope,
					baseExpectedHead: head,
					closure: [{ digest, byteLength: bytes.length }],
				});
				if (!staged.ok && staged.reason !== "GENERATION_EXISTS") throw new Error(staged.reason);
				// Resume a crash between staging and publication only for the exact candidate.
				const row = staged.ok
					? staged.value
					: checked(await store.readGenerationPage({ objectId, limit: 16 })).generations.find(
							(item) => item.generationId === generationId
						);
				if (!row || row.closure.length !== 1 || row.closure[0]?.digest !== digest)
					throw new Error("CERTIFIED_STAGE_CONFLICT");
				if (row.state === "Staged") {
					checked(await store.putCachedBlob({ ...scope, digest, bytes }));
					checked(await store.promoteReference({ ...scope, digest }));
					checked(await store.completeGeneration(scope));
				}
				head = checked(await store.swapHead({ ...scope, expectedHead: head })).head;
				proofs = next;
				// Publication is irreversible. Resume failed maintenance on the next adoption or reopen.
				await reclaim(store, head, transition.epoch).catch((error: unknown) =>
					input.onRejection?.({ kind: "ahe-reclamation", reason: String(error) })
				);
			},
		}
	);
}
