import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type ArchiveLimits,
	type SignedArchiveAvailabilityReceipt,
	verifyArchiveAvailabilityReceipt,
	verifyArchiveSegmentBlobAgainstRoot,
} from "@ts-drp/compaction";

import type { ArchiveManifest, ArchiveSegmentFetchResult, ArchiveSegmentTransport } from "./archive-live-bridge.js";

/** Canonical policy bound by the certified cut. */
export function rollbackPolicyBytes(minMirrorReceipts: number): Uint8Array {
	if (!Number.isSafeInteger(minMirrorReceipts) || minMirrorReceipts < 0) throw new RangeError("invalid mirror floor");
	return encodeCanonical({
		mode: minMirrorReceipts === 0 ? "local-only" : "mirrored",
		minMirrorReceipts,
		minRollbackGenerations: 2,
		minLocalCopies: 1,
	});
}
export function rollbackPolicyDigest(minMirrorReceipts: number): string {
	return Array.from(hashDomain("ts-drp/availability-policy/v3", rollbackPolicyBytes(minMirrorReceipts)), (b) =>
		b.toString(16).padStart(2, "0")
	).join("");
}

export interface RollbackObservation {
	readonly availabilityPolicyDigest: string;
	readonly headRevision: number;
	readonly policyRevision: number;
	readonly storageRevision: number;
	readonly generationRevision: number;
	readonly headEpoch: number;
	readonly epoch: number;
	readonly certified: boolean;
	readonly usableRollbackIds: readonly string[];
	readonly released: boolean;
	readonly manifest: ArchiveManifest;
	readonly fromEpoch: number;
	readonly minMirrorReceipts: number;
	readonly receiptTtlMs: number;
	readonly mirrors: ReadonlyMap<string, { publicKey: Uint8Array; transport: ArchiveSegmentTransport }>;
	/**
	 * Track S normative compaction hazard: epochs containing unreconciled cross-object
	 * `reserve` operations MUST NOT be pruned until terminal (`finalized` or `aborted`).
	 */
	readonly unreconciledReserveEpochs: readonly number[];
}

/** Trusted storage companion. Revisions cover the certified manifest, committed policy,
 * key roster, local archive and usable rollback set. Run decide under the write
 * lock and persist only a logical release marker iff it returns true. */
export interface RollbackMaintenance {
	readonly minMirrorReceipts: number;
	observe(generationId: string): Promise<RollbackObservation>;
	markReleased(generationId: string, decide: (current: RollbackObservation) => boolean): Promise<boolean>;
}

export function verifiedSegmentBytes(
	manifest: ArchiveManifest,
	leafIndex: number,
	result: ArchiveSegmentFetchResult,
	limits: ArchiveLimits
): number {
	if (result.status !== "ok") return 0;
	let byteLength = result.exactCanonicalEntryBytes.byteLength + result.exactCanonicalDescriptorBytes.byteLength;
	for (const chunk of result.chunks.values()) byteLength += chunk.byteLength;
	return verifyArchiveSegmentBlobAgainstRoot({
		...manifest,
		roomId: manifest.objectId,
		leafIndex,
		limits,
		blob: { ...result, proof: result.merkleProof, byteLength },
	})
		? byteLength
		: 0;
}

export interface RollbackReleaseRequest {
	readonly maintenance: RollbackMaintenance;
	readonly generationId: string;
	readonly receipts: readonly SignedArchiveAvailabilityReceipt[];
}

export interface ArchiveReleaseContext {
	readonly local: ArchiveSegmentTransport;
	readonly limits: ArchiveLimits;
	current(): { objectId: string; root: string; epoch: number } | undefined;
}

export type ReleaseResult = "RECEIPT_INVALID" | "ROLLBACK_PINNED" | "RELEASED";

/** Only the storage participant owns mutation. No physical reclamation capability is needed. */
export async function releaseRollbackGeneration(
	context: ArchiveReleaseContext,
	{ maintenance, generationId, receipts }: RollbackReleaseRequest
): Promise<ReleaseResult> {
	const observed = await maintenance.observe(generationId);
	const {
		manifest,
		headRevision,
		policyRevision,
		storageRevision,
		generationRevision,
		epoch,
		headEpoch,
		fromEpoch,
		minMirrorReceipts,
		receiptTtlMs,
	} = observed;
	const { objectId, archiveRootDigest, archiveIndexSize, revision, epoch: toEpoch } = manifest;
	const { availabilityPolicyDigest } = observed;
	const authorizedMirrors = new Map(Array.from(observed.mirrors, ([id, m]) => [id, new Uint8Array(m.publicKey)]));
	const keys = new Set<string>();
	const sources: ArchiveSegmentTransport[] = [];
	let expiry = Infinity;
	const covered: { segmentCount: number; totalBytes: number }[] = [];
	try {
		for (const receipt of [...receipts]) {
			const check = await verifyArchiveAvailabilityReceipt({
				receipt,
				expectedRoomId: objectId,
				expectedArchiveRootDigest: archiveRootDigest,
				expectedFromEpoch: fromEpoch,
				expectedToEpoch: toEpoch,
				authorizedMirrors,
				nowMs: Date.now(),
				maxReceiptTtlMs: receiptTtlMs,
			});
			if (!check.ok) return "RECEIPT_INVALID";
			const { payload, mirrorPublicKey } = check.receipt;
			const key = mirrorPublicKey.join(",");
			const mirror = observed.mirrors.get(payload.mirrorPeerId);
			// A receipt covers the newest `segmentCount` segments; a mirror may keep more of them than this archive.
			if (!mirror || keys.has(key) || payload.segmentCount > archiveIndexSize) return "RECEIPT_INVALID";
			keys.add(key);
			sources.push(mirror.transport);
			covered.push(payload);
			expiry = Math.min(expiry, payload.expiresAtMs);
		}
	} catch {
		return "RECEIPT_INVALID";
	}
	const safe = (state: RollbackObservation): boolean => {
		const live = context.current();
		const ids = new Set(state.usableRollbackIds);
		if (!Array.isArray(state.unreconciledReserveEpochs)) return false;
		for (const reserveEpoch of state.unreconciledReserveEpochs) {
			if (typeof reserveEpoch !== "number" || !Number.isSafeInteger(reserveEpoch) || reserveEpoch < 0) return false;
			if (reserveEpoch >= state.fromEpoch && reserveEpoch <= state.manifest.epoch) return false;
		}
		return (
			live?.objectId === objectId &&
			live.root === archiveRootDigest &&
			live.epoch === headEpoch &&
			state.headRevision === headRevision &&
			state.storageRevision === storageRevision &&
			state.generationRevision === generationRevision &&
			state.policyRevision === policyRevision &&
			state.epoch === epoch &&
			state.headEpoch === headEpoch &&
			state.certified &&
			!state.released &&
			ids.has(generationId) &&
			ids.size > 2 &&
			state.manifest.archiveRootDigest === archiveRootDigest &&
			state.manifest.revision === revision &&
			state.manifest.objectId === objectId &&
			state.manifest.archiveIndexSize === archiveIndexSize &&
			state.manifest.epoch === toEpoch &&
			state.fromEpoch === fromEpoch &&
			state.receiptTtlMs === receiptTtlMs &&
			Number.isSafeInteger(receiptTtlMs) &&
			receiptTtlMs > 0 &&
			[
				headRevision,
				policyRevision,
				storageRevision,
				generationRevision,
				headEpoch,
				epoch,
				fromEpoch,
				toEpoch,
				revision,
			].every((n) => Number.isSafeInteger(n) && n >= 0) &&
			fromEpoch <= epoch &&
			epoch <= manifest.epoch &&
			epoch < headEpoch &&
			manifest.epoch <= headEpoch &&
			Number.isSafeInteger(minMirrorReceipts) &&
			minMirrorReceipts >= 0 &&
			maintenance.minMirrorReceipts === minMirrorReceipts &&
			state.minMirrorReceipts === minMirrorReceipts &&
			state.availabilityPolicyDigest === availabilityPolicyDigest &&
			availabilityPolicyDigest === rollbackPolicyDigest(minMirrorReceipts) &&
			sources.length >= minMirrorReceipts &&
			Number.isSafeInteger(archiveIndexSize) &&
			archiveIndexSize > 0
		);
	};
	if (!safe(observed)) return "ROLLBACK_PINNED";
	// What this archive deleted on purpose is asked of no one: the release needs a verified copy of all it keeps.
	const local = await context.local.getManifest({ objectId }).catch(() => null);
	const firstKept = local?.archiveRootDigest === archiveRootDigest ? (local.firstKeptLeafIndex ?? 0) : 0;
	const challenge = async (source: ArchiveSegmentTransport): Promise<number> => {
		let sum = 0;
		try {
			for (let leafIndex = firstKept; leafIndex < archiveIndexSize; leafIndex++) {
				const bytes = verifiedSegmentBytes(
					manifest,
					leafIndex,
					await source.getSegment({ objectId, archiveRootDigest, archiveIndexSize, leafIndex }),
					context.limits
				);
				if (!bytes) return 0;
				sum += bytes;
			}
		} catch {
			return 0;
		}
		return sum;
	};
	const localBytes = await challenge(context.local);
	if (!localBytes) return "ROLLBACK_PINNED";
	const kept = archiveIndexSize - firstKept;
	if (
		covered.some(({ segmentCount, totalBytes }) =>
			segmentCount === kept ? totalBytes !== localBytes : segmentCount < kept || totalBytes <= localBytes
		)
	)
		return "RECEIPT_INVALID";
	let live = 0;
	for (const source of sources) {
		if (live >= minMirrorReceipts) break;
		if ((await challenge(source)) === localBytes) live++;
	}
	if (live < minMirrorReceipts) return "ROLLBACK_PINNED";
	const committed = await maintenance.markReleased(generationId, (current) => Date.now() < expiry && safe(current));
	return committed ? "RELEASED" : Date.now() >= expiry ? "RECEIPT_INVALID" : "ROLLBACK_PINNED";
}
