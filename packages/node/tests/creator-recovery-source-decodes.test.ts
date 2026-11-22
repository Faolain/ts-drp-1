import { compareBytes, decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import {
	CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND,
	CREATOR_AUTHOR_SETTLEMENT_KIND,
} from "@ts-drp/protocol-v3/creator-author-issuance-frontiers";
import { decodeCreatorReattachmentCheckpoint } from "@ts-drp/protocol-v3/creator-checkpoint";
import { CREATOR_ISSUANCE_RETIREMENT_KIND } from "@ts-drp/protocol-v3/creator-issuance-retirement";
import {
	capturePromotionArray,
	capturePromotionBytes,
	capturePromotionRecord,
	capturePromotionRef,
} from "@ts-drp/protocol-v3/internal/creator-forward-promotion";
import { AHE_BOUNDED_READ_LIMITS, digestBlob } from "@ts-drp/storage";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

import {
	canonicalCreatorDataRecord,
	createCreatorCanonicalSyntaxReader,
} from "../src/internal/creator-snapshot-data.js";
import {
	exactCreatorTransitionOccurrence,
	reconstructCreatorReattachmentCheckpoint,
	uniqueCreatorTransitionCandidate,
} from "../src/internal/creator-transition-advance.js";

// Track 49 codec allocation (decode count, not time). The default recovery source opener
// (openCreatorSnapshotRecoverySourceTrust -> openCreatorSnapshotRecoverySourceTrustOwned, no evidence job) is the
// largest caller of uniqueCreatorTransitionCandidate in the maintained-lull heap profiles (tooc-attr4a heap1-3:
// recipient 10.0 MB per lull through it, plus 19.1 MB per lull for the opener as a whole from
// acquireRecoveryRoleCertificate). On a received reattachment closure (7 candidates) it reconstructs the point,
// then makes six separate selections over the same closure, each fully decoding every candidate. One call needs one
// selection decode per candidate: the opener's own call-local syntax reader (never kept past the call; the default
// caller stays uncached across calls) answers all six.
//
// The real opener body executes here (extracted by name, as creator-recovery-verified-branch does); only the
// signature/checkpoint verifier is a controlled premise, refusing, so the count covers the opener up to it.

const path = new URL("../src/internal/creator-transition-advance.ts", import.meta.url);
const ast = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
function declaration(name: string): string {
	const found = ast.statements.filter(
		(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name
	);
	const [only] = found;
	if (found.length !== 1 || only === undefined) throw Error(`RECOVERY_SOURCE_DECODES_DECLARATION:${name}`);
	return only.getText(ast).replace(/^export /, "");
}
function execute<T>(source: string, context: Record<string, unknown>): T {
	const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
	return new Function(...Object.keys(context), `return eval(${JSON.stringify(js)});`)(...Object.values(context)) as T;
}

afterEach(() => observeCanonicalCalls(undefined));

function reattachmentSource(): Readonly<{ input: unknown; candidates: number }> {
	const trust = {
		objectId: "room",
		currentEpoch: 5,
		currentAnchorDigest: "h5",
		genesisAnchorDigest: "h0",
		profileId: "profile",
	};
	const records: unknown[] = [
		{
			kind: "creator-reattachment-proof-1",
			version: 1,
			exactCanonicalPredecessorTrustStateRecordBytes: encodeCanonical({
				kind: "drp-anchor-trust-state",
				currentEpoch: 3,
				objectId: "room",
			}),
			exactCanonicalPredecessorSettlementBytes: encodeCanonical({ kind: "settlement", rows: [] }),
		},
		{ kind: "drp-v3-latched-acl", epoch: 3, members: ["a", "b"] },
		{ kind: "drp-anchor-trust-state", currentEpoch: 4, currentAnchorDigest: "h4", objectId: "room" },
		{
			kind: "drp-hard-epoch-cut",
			epoch: 3,
			objectId: "room",
			snapshotManifestDigest: "m3",
			payload: new Uint8Array(512),
		},
		{ kind: "drp-seal-qc", epoch: 3, phase: "commit", payload: new Uint8Array(512) },
		{ kind: "v3-live-generation-2", epoch: 4, snapshotManifestDigest: "m3", payload: new Uint8Array(512) },
		{ kind: CREATOR_AUTHOR_SETTLEMENT_KIND, priorCheckpointKind: "settled-v1", payload: new Uint8Array(512) },
	];
	const candidates = records.map((value) => {
		const bytes = encodeCanonical(value),
			digest = digestBlob(bytes);
		if (!digest.ok) throw Error("RECOVERY_SOURCE_DECODES_DIGEST");
		return { bytes, ref: { digest: digest.value, byteLength: bytes.byteLength } };
	});
	return {
		candidates: candidates.length,
		input: {
			currentTrust: trust,
			closure: { candidates, closure: candidates.map((value) => value.ref) },
			anchorChain: [],
			exactCanonicalPinnedGenesisTrustStateRecordBytes: encodeCanonical({
				kind: "drp-anchor-trust-state",
				currentEpoch: 0,
				objectId: "room",
			}),
		},
	};
}

describe("default recovery source opener decodes", () => {
	it("selects a reattachment closure's six evidence kinds with one selection decode per candidate", () => {
		let checkpoints = 0;
		const opener = execute<(input: unknown) => { ok: boolean; reason?: string }>(
			`${["failure", "exactCandidate", "capturePromotionClosure", "openCreatorSnapshotRecoverySourceTrustOwned"]
				.map(declaration)
				.join("\n")}
			(input => openCreatorSnapshotRecoverySourceTrustOwned(input));`,
			{
				AHE_BOUNDED_READ_LIMITS,
				CREATOR_AUTHOR_SETTLEMENT_KIND,
				canonicalCreatorDataRecord,
				capturePromotionArray,
				capturePromotionBytes,
				capturePromotionRecord,
				capturePromotionRef,
				createCreatorCanonicalSyntaxReader,
				createCreatorClosedRollbackProofAccounting: (): { charge(): boolean } => ({ charge: (): boolean => true }),
				decodeCreatorReattachmentCheckpoint,
				digestBlob,
				exactCreatorTransitionOccurrence,
				genuineRecoveryTrust: () => true,
				openCreatorCheckpointTrust: () => {
					checkpoints++;
					return { ok: false, reason: "fixture" };
				},
				reconstructCreatorReattachmentCheckpoint,
				uniqueCreatorTransitionCandidate,
			}
		);
		const { input, candidates } = reattachmentSource();
		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});
		const result = opener(input);
		observeCanonicalCalls(undefined);
		// The opener reached its checkpoint verifier: the reconstruction and all six selections ran.
		expect(checkpoints).toBe(1);
		expect(result.ok).toBe(false);
		// Before: the reconstruction's own pass (N + 2), the point decode, the pin and current trust records (2) and six
		// selections of N each: 9 + 1 + 2 + 6 x 7 = 54. Bound: the reconstruction's pass, the point, ONE selection
		// decode per candidate and the two records = 2N + 5 (19).
		expect(decodes).toBeLessThanOrEqual(2 * candidates + 5);
	});

	it("selects a signed-branch source's carrier, cut and commit QC with one selection decode per candidate", () => {
		// The anchor-chain path (no evidence job): verifyCreatorRecoveryBranch, then
		// openCreatorSnapshotRecoverySourceTrustFromVerifiedBranch, whose carrier, cut and QC selections each decoded
		// every candidate when no reader was passed. The chain, pin and checkpoint verifiers are controlled premises.
		let checkpoints = 0;
		const trust = {
			objectId: "room",
			currentEpoch: 5,
			currentAnchorDigest: "h5",
			genesisAnchorDigest: "h0",
			profileId: "profile",
		};
		const opener = execute<(input: unknown) => { ok: boolean; reason?: string }>(
			`${[
				"failure",
				"record",
				"exactCandidate",
				"capturePromotionClosure",
				"verifyCreatorRecoveryBranch",
				"openCreatorSnapshotRecoverySourceTrustFromVerifiedBranch",
				"openCreatorSnapshotRecoverySourceTrustOwned",
			]
				.map(declaration)
				.join("\n")}
			(input => openCreatorSnapshotRecoverySourceTrustOwned(input));`,
			{
				AHE_BOUNDED_READ_LIMITS,
				CREATOR_AUTHOR_SETTLEMENT_KIND,
				canonicalCreatorDataRecord,
				capturePromotionArray,
				capturePromotionBytes,
				capturePromotionRecord,
				capturePromotionRef,
				createCreatorCanonicalSyntaxReader,
				createCreatorClosedRollbackProofAccounting: (): { charge(): boolean } => ({ charge: (): boolean => true }),
				decodeCanonical,
				decodeCreatorReattachmentCheckpoint,
				digestBlob,
				encodeCanonical,
				exactCreatorTransitionOccurrence,
				genuineRecoveryTrust: () => true,
				inspectCreatorHistoricalAnchorChain: (): unknown => ({
					ok: true,
					identities: [4, 3, 2, 1, 0].map((epoch) => ({ epoch, anchorDigest: `h${epoch}`, aclDigest: "acl" })),
				}),
				openCurrentAnchorTrust: (): unknown => ({
					ok: true,
					trust: { ...trust, currentEpoch: 0, currentAnchorDigest: "h0" },
				}),
				openCreatorCheckpointTrust: (): unknown => {
					checkpoints++;
					return { ok: false, reason: "fixture" };
				},
				openCreatorForwardPromotionCheckpointTrust: (): unknown => {
					checkpoints++;
					return { ok: false, reason: "fixture" };
				},
				reconstructCreatorReattachmentCheckpoint,
				uniqueCreatorTransitionCandidate,
			}
		);
		const records: unknown[] = [
			{ ...trust, kind: "drp-anchor-trust-state", currentEpoch: 4, currentAnchorDigest: "h4" },
			{
				kind: "drp-hard-epoch-cut",
				epoch: 3,
				objectId: "room",
				snapshotManifestDigest: "m3",
				payload: new Uint8Array(512),
			},
			{ kind: "drp-seal-qc", epoch: 3, phase: "commit", payload: new Uint8Array(512) },
			{ kind: "drp-v3-latched-acl", epoch: 3, members: ["a", "b"] },
			...Array.from({ length: 3 }, (_, index) => ({ kind: `other-${index}`, epoch: 3, payload: new Uint8Array(512) })),
		];
		const candidates = records.map((value) => {
			const bytes = encodeCanonical(value),
				digest = digestBlob(bytes);
			if (!digest.ok) throw Error("RECOVERY_SOURCE_DECODES_DIGEST");
			return { bytes, ref: { digest: digest.value, byteLength: bytes.byteLength } };
		});
		const envelopes = [4, 3, 2, 1].map((epoch) => ({
			objectId: "room",
			exactCanonicalAnchorPreimageBytes: encodeCanonical({ epoch }),
			detachedAnchorSignature: new Uint8Array(64),
			exactCanonicalParametersCarrierBytes: encodeCanonical({ limit: 64 }),
		}));
		const input = {
			currentTrust: trust,
			closure: { candidates, closure: candidates.map((value) => value.ref) },
			anchorChain: envelopes,
			exactCanonicalPinnedGenesisTrustStateRecordBytes: encodeCanonical({
				...trust,
				currentEpoch: 0,
				currentAnchorDigest: "h0",
			}),
		};
		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});
		const result = opener(input);
		observeCanonicalCalls(undefined);
		expect(checkpoints).toBe(1);
		expect(result.ok).toBe(false);
		// Before: the reconstruction's pass finding no proof (N), the pin record, the carrier, cut and QC selections
		// (3N), the carrier and cut records and two envelope reads: 7 + 1 + 21 + 2 + 2 = 33. Bound: the reconstruction's
		// pass, ONE selection decode per candidate, the pin record and the two envelope reads = 2N + 3 (17).
		expect(decodes).toBeLessThanOrEqual(2 * candidates.length + 3);
	});

	it("selects an ordinary historical source's evidence with one selection decode per candidate", () => {
		// openCreatorOrdinaryHistoricalSnapshotSource selected the carrier, then the closed-cut evidence opener (its own
		// reader) selected cut, QC and settlement, then the source selected the ACL and the projection again: three
		// passes of N plus the opener's own. The protocol verifiers are controlled premises; the successor binding
		// refuses, after every selection has run.
		let settlements = 0,
			bindings = 0;
		const trust = {
			objectId: "room",
			currentEpoch: 4,
			currentAnchorDigest: "h4",
			genesisAnchorDigest: "h0",
			profileId: "profile",
		};
		const opener = execute<(input: unknown) => unknown>(
			`${[
				"openCreatorTransitionClosedCutEvidenceOwned",
				"openCreatorTransitionClosedCutEvidence",
				"openCreatorOrdinaryHistoricalSnapshotSource",
			]
				.map(declaration)
				.join("\n")}
			openCreatorOrdinaryHistoricalSnapshotSource;`,
			{
				CREATOR_AUTHOR_ISSUANCE_FRONTIERS_KIND,
				CREATOR_AUTHOR_SETTLEMENT_KIND,
				CREATOR_ISSUANCE_RETIREMENT_KIND,
				canonicalCreatorDataRecord,
				compareBytes,
				createCreatorCanonicalSyntaxReader,
				encodeCanonical,
				exactCreatorTransitionOccurrence,
				genuineRecoveryTrust: () => true,
				inspectCreatorClosedCutSuccessorBinding: (): unknown => (bindings++, { ok: false }),
				openCreatorSettlementSourceTrust: (): unknown => ({ ...trust }),
				openCreatorTransitionSettlementOwned: (): unknown => (settlements++, { identity: { currentAclDigest: "acl" } }),
				settlementProfileFor: (): string => "v1",
				uniqueCreatorTransitionCandidate,
			}
		);
		const pin = { kind: "drp-anchor-trust-state", objectId: "room", currentEpoch: 0, currentAnchorDigest: "h0" };
		const anchor = encodeCanonical({ epoch: 4 }),
			signature = new Uint8Array(64);
		const records: unknown[] = [
			{
				...pin,
				currentEpoch: 4,
				currentAnchorDigest: "h4",
				exactCanonicalCurrentAnchorPreimageBytes: anchor,
				detachedCurrentAnchorSignature: signature,
			},
			{ kind: "drp-hard-epoch-cut", epoch: 3, objectId: "room", payload: new Uint8Array(512) },
			{ kind: "drp-seal-qc", epoch: 3, phase: "commit", payload: new Uint8Array(512) },
			{ kind: CREATOR_AUTHOR_SETTLEMENT_KIND, currentAclDigest: "acl", payload: new Uint8Array(512) },
			{ kind: "drp-v3-latched-acl", epoch: 3, members: ["a", "b"] },
			{ kind: "v3-live-generation-2", epoch: 4, payload: new Uint8Array(512) },
			{ kind: "other", epoch: 3, payload: new Uint8Array(512) },
		];
		const candidates = records.map((value) => {
			const bytes = encodeCanonical(value),
				digest = digestBlob(bytes);
			if (!digest.ok) throw Error("RECOVERY_SOURCE_DECODES_DIGEST");
			return { bytes, ref: { digest: digest.value, byteLength: bytes.byteLength } };
		});
		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});
		const result = opener({
			creatorTrust: trust,
			closure: { candidates, closure: candidates.map((value) => value.ref) },
			exactCanonicalPinnedGenesisTrustStateRecordBytes: encodeCanonical(pin),
		});
		observeCanonicalCalls(undefined);
		// The evidence opener ran to its settlement verifier and the source reached its successor binding.
		expect(settlements).toBe(1);
		expect(bindings).toBe(1);
		expect(result).toBeUndefined();
		// Before: the pin and carrier records (2), the source's carrier, ACL and projection selections (3N) and the
		// evidence opener's own reader (N): 2 + 21 + 7 = 30. Bound: ONE selection decode per candidate plus the two
		// records = N + 2 (9).
		expect(decodes).toBeLessThanOrEqual(candidates.length + 2);
	});
});
