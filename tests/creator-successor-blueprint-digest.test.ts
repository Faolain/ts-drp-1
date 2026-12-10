import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
	createCreatorCloseFixture,
	CREATOR_PRIVATE_KEY_SEED_HEX,
	CREATOR_PUBLIC_KEY_HEX,
	type CreatorCloseFixture,
	EXACT_AVAILABILITY_POLICY_BYTES,
	EXACT_PARAMETERS_BYTES,
	EXACT_SIGNER_SET_BYTES,
	independentQc,
	loadCreatorCloseModules,
	REPOSITORY_ROOT,
	trustRecordForAnchor,
} from "./fixtures/phase-5e-v3/creator-close-contract.js";
import type { CreatorCloseCandidateModules, ExactSealCarrier } from "./fixtures/phase-5e-v3/creator-close-types.js";
import { consumeSealSigningRequest } from "../packages/protocol-v3/src/internal/seal-signing-request.js";

// Row 183 (owner decision #32, coordinator follow-up): a room's blueprint digest, and so its runtime profile, never
// changes at an ordinary close; the creator's close preparation already refuses a different digest. Opening a
// successor trust now refuses it too (defense in depth): a creator-certified successor whose cut and anchor carry a
// different blueprint digest is not adopted, even with a valid commit QC and a valid anchor signature. Before this,
// only the forward-promotion variant compared the digest.

const REGISTRY = JSON.parse(
	readFileSync(resolve(REPOSITORY_ROOT, "packages/protocol-v3/registry/registry-v1.json"), "utf8")
) as { kinds: Record<string, { domain: string }> };
const hexBytes = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "hex"));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const patched = (bytes: Uint8Array, patch: Readonly<Record<string, unknown>>): Uint8Array =>
	encodeCanonical({ ...(decodeCanonical(bytes) as Record<string, unknown>), ...patch });

let fixture: CreatorCloseFixture;
let modules: CreatorCloseCandidateModules;
beforeAll(async () => {
	fixture = await createCreatorCloseFixture();
	modules = await loadCreatorCloseModules();
});

/**
 * @param prepared - A prepared seal vote.
 * @returns Its carrier, signed by the creator.
 */
function carrier(
	prepared: Readonly<{ exactCanonicalPreimageBytes: Uint8Array; registeredDigest: Uint8Array; signingRequest: unknown }>
): ExactSealCarrier {
	const consumed = consumeSealSigningRequest(prepared.signingRequest) as unknown;
	const digest = consumed instanceof Uint8Array ? consumed : (consumed as { digest?: unknown } | undefined)?.digest;
	expect(digest).toEqual(prepared.registeredDigest);
	return Object.freeze({
		exactCanonicalPreimageBytes: Uint8Array.from(prepared.exactCanonicalPreimageBytes),
		signature: ed25519.sign(prepared.registeredDigest, hexBytes(CREATOR_PRIVATE_KEY_SEED_HEX)),
	});
}

/**
 * The successor trust opened from a creator-certified close whose cut carries `blueprintDigest`.
 * @param blueprintDigest - The digest the certified cut and its anchor carry.
 * @returns The open result.
 */
function openWithDigest(
	blueprintDigest: string
): ReturnType<CreatorCloseCandidateModules["creator"]["openCreatorSuccessorTrust"]> {
	const opened = modules.seal.openSealAuthority({
		signerPublicKey: hexBytes(CREATOR_PUBLIC_KEY_HEX),
		trust: fixture.currentTrust,
	});
	if (!opened.ok) throw new Error(opened.reason);
	const close = modules.creator.prepareCreatorClose({
		aclDigest: fixture.snapshot.aclDigest,
		archiveIndexRoot: String(fixture.currentAnchor.archiveIndexRoot),
		blueprintDigest: String(fixture.currentAnchor.blueprintDigest),
		closeReason: "creator-requested",
		closeSetCount: fixture.commitment.closeSetCount,
		closeSetRoot: fixture.commitment.closeSetRoot,
		currentTrust: fixture.currentTrust,
		exactCanonicalAvailabilityPolicyBytes: Uint8Array.from(EXACT_AVAILABILITY_POLICY_BYTES),
		exactCanonicalNextSignerSetBytes: Uint8Array.from(EXACT_SIGNER_SET_BYTES),
		exactCanonicalParametersBytes: Uint8Array.from(EXACT_PARAMETERS_BYTES),
		exactCanonicalSnapshotManifestBytes: Uint8Array.from(fixture.snapshot.exactCanonicalManifestBytes),
		historyRoot: fixture.commitment.historyRoot,
		historySize: fixture.commitment.historySize,
		snapshotManifestDigest: fixture.snapshot.manifestDigest,
		stateDigest: fixture.snapshot.stateDigest,
	});
	if (!close.ok) throw new Error(close.reason);
	// The certified cut (a creator that bypassed its own close preparation) and the successor anchor it implies.
	const cutBytes = patched(close.exactCanonicalCutValueBytes, { blueprintDigest });
	const cutDigest = hex(hashDomain(REGISTRY.kinds.cutValue!.domain, cutBytes));
	const anchorBytes = patched(fixture.exactCanonicalSuccessorAnchorPreimageBytes, { blueprintDigest, cutDigest });
	const prepare = modules.seal.prepareSealVote({
		authority: opened.authority,
		exactCanonicalCutValueBytes: cutBytes,
		phase: "prepare",
		round: 0,
	});
	if (!prepare.ok) throw new Error(prepare.reason);
	const prepareQc = modules.seal.verifySealQC({
		authority: opened.authority,
		exactCanonicalQcBytes: independentQc(carrier(prepare)).exactCanonicalQcBytes,
	});
	if (!prepareQc.ok) throw new Error(prepareQc.reason);
	const commit = modules.seal.prepareSealVote({
		authority: opened.authority,
		exactCanonicalCutValueBytes: cutBytes,
		phase: "commit",
		round: 0,
	});
	if (!commit.ok) throw new Error(commit.reason);
	const commitQc = independentQc(carrier(commit));
	const signature = ed25519.sign(
		hashDomain(REGISTRY.kinds.epochAnchor!.domain, anchorBytes),
		hexBytes(CREATOR_PRIVATE_KEY_SEED_HEX)
	);
	return modules.creator.openCreatorSuccessorTrust({
		currentTrust: fixture.currentTrust,
		exactCanonicalCommitQcBytes: commitQc.exactCanonicalQcBytes,
		exactCanonicalCutValueBytes: cutBytes,
		exactCanonicalTrustStateRecordBytes: trustRecordForAnchor(fixture, anchorBytes, signature),
	});
}

describe("an ordinary successor keeps its room's blueprint digest (row 183, defense in depth)", () => {
	it("the same digest opens (the construction is genuine)", () => {
		expect(openWithDigest(String(fixture.currentAnchor.blueprintDigest)).ok).toBe(true);
	});

	it("a different digest is refused even when the creator certified and signed it", () => {
		const result = openWithDigest("9".repeat(64));
		expect(result).toMatchObject({ ok: false, reason: "CERTIFIED_VALUE_MISMATCH" });
	});
});
