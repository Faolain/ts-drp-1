import { decodeCanonical } from "@ts-drp/canonical";

import { inspectCreatorTrustAdvance } from "../../../packages/control-plane/src/creator-trust-advance.js";
import type { InspectBoundedCreatorTrustAdvanceInput } from "../../../packages/control-plane/src/creator-trust-checkpoint-advance.js";
import { inspectCreatorTransitionAdvance } from "../../../packages/node/src/internal/creator-transition-advance.js";
import { openCurrentAnchorTrust } from "../../../packages/protocol-v3/src/anchor-trust-singleton.js";
import { CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND } from "../../../packages/protocol-v3/src/creator-author-issuance-frontiers.js";
import {
	openCreatorCheckpointTrust,
	type OpenCreatorCheckpointTrustInput,
} from "../../../packages/protocol-v3/src/creator-checkpoint.js";
import { openCreatorSuccessorTrust } from "../../../packages/protocol-v3/src/creator-close.js";
import { CREATOR_ISSUANCE_RETIREMENT_KIND } from "../../../packages/protocol-v3/src/creator-issuance-retirement.js";
import { type D110c0b1RedMaterial, openD110cARepeatCloseFixture } from "../phase-6b-d110c-a/repeat-close-contract.js";

export const D110C_0B1_CHECKPOINT_OPENER_MISSING = "D110C_0B1_CHECKPOINT_OPENER_MISSING";
export const D110C_0B1_BOUNDED_ADVANCE_MISSING = "D110C_0B1_BOUNDED_ADVANCE_MISSING";
export const D110C_0B1_COLD_REOPEN_EPOCH_PINNED = "D110C_0B1_COLD_REOPEN_EPOCH_PINNED";

export interface D110c0b1ClosureEntry {
	readonly byteLength: number;
	readonly digest: string;
	readonly epoch: number | undefined;
	readonly kind: string;
	readonly phase: string | undefined;
}

export interface D110c0b1RedEvidence {
	readonly activeCensus: readonly D110c0b1ClosureEntry[];
	readonly boundedInput: InspectBoundedCreatorTrustAdvanceInput;
	readonly checkpointInput: OpenCreatorCheckpointTrustInput;
	readonly coldBootstrap: D110c0b1RedMaterial["coldBootstrap"];
	readonly coldIssued: Readonly<Record<string, unknown>> | undefined;
	readonly coldPublished: Readonly<Record<string, unknown>> | undefined;
	readonly coldReopen: Readonly<Record<string, unknown>>;
	readonly currentCensus: readonly D110c0b1ClosureEntry[];
	readonly currentOpenReasons: readonly [string, string];
	readonly durableHeads: Readonly<{
		readonly active: Readonly<Record<string, unknown>>;
		readonly current: Readonly<Record<string, unknown>>;
		readonly proposed: Readonly<Record<string, unknown>>;
	}>;
	readonly durableReferences: Readonly<{
		readonly active: readonly Readonly<{ readonly byteLength: number; readonly digest: string }>[];
		readonly current: readonly Readonly<{ readonly byteLength: number; readonly digest: string }>[];
		readonly proposed: readonly Readonly<{ readonly byteLength: number; readonly digest: string }>[];
	}>;
	readonly existingAdvance: Readonly<Record<string, unknown>>;
	readonly oneStepFromGenesis: Readonly<Record<string, unknown>>;
	readonly proposedCensus: readonly D110c0b1ClosureEntry[];
	readonly retirementTransition: Readonly<{
		readonly current: D110c0b1RedMaterial["current"];
		readonly proposed: D110c0b1RedMaterial["proposed"];
	}>;
}

export interface D110c0b1RedFixture {
	readonly evidence: D110c0b1RedEvidence;
	close(): Promise<void>;
}

type Candidate = D110c0b1RedMaterial["active"]["candidates"][number];

function record(candidate: Candidate): Readonly<Record<string, unknown>> {
	const decoded = decodeCanonical(candidate.bytes);
	if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
		throw new TypeError("D110C_0B1_CLOSURE_RECORD_INVALID");
	}
	return decoded as Readonly<Record<string, unknown>>;
}

function candidate(candidates: readonly Candidate[], kind: string, epoch: number, phase?: string): Candidate {
	const matches = candidates.filter((entry) => {
		const decoded = record(entry);
		return (
			decoded.kind === kind &&
			(decoded.kind === "drp-anchor-trust-state" ? decoded.currentEpoch : decoded.epoch) === epoch &&
			(phase === undefined || decoded.phase === phase)
		);
	});
	if (matches.length !== 1) throw new TypeError(`D110C_0B1_CANDIDATE_INVALID:${kind}:${epoch}:${String(phase)}`);
	return matches[0] as Candidate;
}

function census(candidates: readonly Candidate[]): readonly D110c0b1ClosureEntry[] {
	return Object.freeze(
		candidates
			.map((entry) => {
				const decoded = record(entry);
				return Object.freeze({
					byteLength: entry.ref.byteLength,
					digest: entry.ref.digest,
					epoch:
						typeof decoded.currentEpoch === "number"
							? decoded.currentEpoch
							: typeof decoded.epoch === "number"
								? decoded.epoch
								: typeof decoded.closedEpoch === "number"
									? decoded.closedEpoch
									: undefined,
					kind: String(decoded.kind),
					phase: typeof decoded.phase === "string" ? decoded.phase : undefined,
				});
			})
			.sort((left, right) =>
				left.kind !== right.kind
					? left.kind.localeCompare(right.kind)
					: (left.epoch ?? -1) !== (right.epoch ?? -1)
						? (left.epoch ?? -1) - (right.epoch ?? -1)
						: left.digest.localeCompare(right.digest)
			)
	);
}

/**
 * Executes the inherited genuine 0→1→2 lifecycle once and retains only diagnostic RED facts.
 * @returns Three causal missing-seam observations plus the inherited cleanup owner.
 */
export async function openD110c0b1RedFixture(): Promise<D110c0b1RedFixture> {
	const fixture = await openD110cARepeatCloseFixture({ creator: { nativeAheOwner: true }, retainedControls: false });
	try {
		await fixture.advancePendingSuccessor();
		const material = await fixture.captureD110c0b1RedMaterial();
		const epochOneTrust = candidate(material.current.candidates, "drp-anchor-trust-state", 1);
		const epochTwoTrust = candidate(material.active.candidates, "drp-anchor-trust-state", 2);
		const retiringCut = candidate(material.current.candidates, "drp-hard-epoch-cut", 0);
		const retiringQc = candidate(material.current.candidates, "drp-seal-qc", 0, "commit");
		const retiringAcl = candidate(material.current.candidates, "drp-v3-latched-acl", 0);
		const newCut = candidate(material.proposed.candidates, "drp-hard-epoch-cut", 1);
		const newQc = candidate(material.proposed.candidates, "drp-seal-qc", 1, "commit");
		const expectedObjectId = material.genesisTrust.objectId;
		const pinnedGenesisAnchorDigest = material.genesisTrust.genesisAnchorDigest;
		const checkpointInput: OpenCreatorCheckpointTrustInput = Object.freeze({
			...material.checkpointGenesis,
			exactCanonicalCommitQcBytes: Uint8Array.from(newQc.bytes),
			exactCanonicalCurrentTrustStateRecordBytes: Uint8Array.from(epochTwoTrust.bytes),
			exactCanonicalCutValueBytes: Uint8Array.from(newCut.bytes),
			exactCanonicalPredecessorTrustStateRecordBytes: Uint8Array.from(epochOneTrust.bytes),
			expectedCurrentHead: Object.freeze({
				currentAnchorDigest: String(record(epochTwoTrust).currentAnchorDigest),
				epoch: 2,
				objectId: expectedObjectId,
			}),
		});
		const checkpoint = openCreatorCheckpointTrust(checkpointInput);
		if (!checkpoint.ok) throw new TypeError(`D110C_0B1_CHECKPOINT_INVALID:${checkpoint.reason}`);
		const transition = inspectCreatorTransitionAdvance({
			current: { candidates: material.current.candidates, closure: material.current.references },
			currentTrust: checkpoint.predecessorTrust,
			mode: "verify",
			proofRefs: [newCut.ref, newQc.ref],
			proposed: { candidates: material.proposed.candidates, closure: material.proposed.references },
			successorTrust: checkpoint.currentTrust,
		});
		if (!transition.ok) throw new TypeError(`D110C_0B1_TRANSITION_INVALID:${transition.reason}`);
		const authenticatedControlRefs = [...material.current.candidates, ...material.proposed.candidates]
			.filter((entry) => {
				const kind = record(entry).kind;
				// inspectCreatorTransitionAdvance authenticated this pending history
				// against the new cut. It is embedded in the adopted projection.
				return (
					kind === CREATOR_ISSUANCE_RETIREMENT_KIND ||
					kind === CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND ||
					kind === "creator-close-history-1"
				);
			})
			.map((entry) => entry.ref);
		const isAuthenticatedControlRef = (ref: Candidate["ref"]): boolean =>
			authenticatedControlRefs.some(
				(control) => control.digest === ref.digest && control.byteLength === ref.byteLength
			);
		const openedEpochOne = openCurrentAnchorTrust({
			exactCanonicalTrustStateRecordBytes: epochOneTrust.bytes,
			expectedObjectId,
			pinnedGenesisAnchorDigest,
		});
		const openedEpochTwo = openCurrentAnchorTrust({
			exactCanonicalTrustStateRecordBytes: epochTwoTrust.bytes,
			expectedObjectId,
			pinnedGenesisAnchorDigest,
		});
		if (openedEpochOne.ok || openedEpochTwo.ok) throw new TypeError("D110C_0B1_CURRENT_OPENER_UNEXPECTED_SUCCESS");
		const retiredDigests = new Set([retiringCut.ref.digest, retiringQc.ref.digest, retiringAcl.ref.digest]);
		const boundedReferences = Object.freeze(
			material.proposed.references
				.filter((ref) => !retiredDigests.has(ref.digest) && !isAuthenticatedControlRef(ref))
				.map((ref) => Object.freeze({ ...ref }))
				.sort((left, right) => left.digest.localeCompare(right.digest))
		);
		const boundedCandidates = Object.freeze(
			material.proposed.candidates.filter(
				(entry) => !retiredDigests.has(entry.ref.digest) && !isAuthenticatedControlRef(entry.ref)
			)
		);
		const boundedCurrentReferences = Object.freeze(
			material.current.references.filter((ref) => !isAuthenticatedControlRef(ref))
		);
		const boundedCurrentCandidates = Object.freeze(
			material.current.candidates.filter((entry) => !isAuthenticatedControlRef(entry.ref))
		);
		return Object.freeze({
			close: fixture.close,
			evidence: Object.freeze({
				activeCensus: census(material.active.candidates),
				boundedInput: Object.freeze({
					current: Object.freeze({ candidates: boundedCurrentCandidates, closure: boundedCurrentReferences }),
					proofRefs: Object.freeze([newCut.ref, newQc.ref]),
					proposed: Object.freeze({ candidates: boundedCandidates, closure: boundedReferences }),
					retiringPredecessorAclRef: retiringAcl.ref,
					retiringProofRefs: Object.freeze([retiringCut.ref, retiringQc.ref]),
				}),
				checkpointInput,
				coldBootstrap: material.coldBootstrap,
				coldIssued: material.coldIssued,
				coldPublished: material.coldPublished,
				coldReopen: material.coldReopen,
				currentCensus: census(material.current.candidates),
				currentOpenReasons: Object.freeze([openedEpochOne.reason, openedEpochTwo.reason]),
				durableHeads: Object.freeze({
					active: Object.freeze({ ...material.active.head }),
					current: Object.freeze({ ...material.current.head }),
					proposed: Object.freeze({ ...material.proposed.head }),
				}),
				durableReferences: Object.freeze({
					active: Object.freeze(material.active.references.map((ref) => Object.freeze({ ...ref }))),
					current: Object.freeze(material.current.references.map((ref) => Object.freeze({ ...ref }))),
					proposed: Object.freeze(material.proposed.references.map((ref) => Object.freeze({ ...ref }))),
				}),
				existingAdvance: inspectCreatorTrustAdvance({
					current: { candidates: material.current.candidates, closure: material.current.references },
					proofRefs: [newCut.ref, newQc.ref],
					proposed: { candidates: material.proposed.candidates, closure: material.proposed.references },
				}),
				oneStepFromGenesis: openCreatorSuccessorTrust({
					currentTrust: material.genesisTrust,
					exactCanonicalCommitQcBytes: newQc.bytes,
					exactCanonicalCutValueBytes: newCut.bytes,
					exactCanonicalTrustStateRecordBytes: epochTwoTrust.bytes,
				}),
				proposedCensus: census(material.proposed.candidates),
				retirementTransition: Object.freeze({ current: material.current, proposed: material.proposed }),
			}),
		});
	} catch (error) {
		await fixture.close();
		throw error;
	}
}
