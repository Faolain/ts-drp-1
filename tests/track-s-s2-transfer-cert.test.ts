import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	appendArchiveIndex,
	buildMerkleTree,
	type ClosedArchiveSourceRecord,
	CompactMerkleAccumulator,
	EMPTY_MERKLE_ROOT,
	type EpochVertex,
	inclusionProof,
	produceClosedEpochArchive,
} from "@ts-drp/compaction";
import {
	digestReceivedVertexPreimage,
	vertexCanonicalBytes,
} from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import {
	type AuthoritySet,
	bytesToHex,
	canonicalDomainHashHex,
	createDestinationSagaShard,
	createObjectTrustPin,
	destinationRedeemTransferCert,
	extractObservedAuthorityHandoffs,
	mintAuthorityHandoffLink,
	mintEpochSealCert,
	type ObjectTrustPin,
	SHARDING_DOMAINS,
	type SignerKeyMaterial,
	type TransferCert,
	type TransferReservation,
} from "@ts-drp/sharding";
import { describe, expect, it } from "vitest";

import {
	buildEpochOpMerkleTree,
	computeReservationDigest,
	computeTransferCutDigest,
	computeTransferOpLeafDigest,
	decodeTransferCert,
	encodeTransferCert,
	encodeTransferOpLeaf,
	mintArchivedTransferCert,
	mintLiveTransferCert,
	type TransferArchiveEvidence,
	upgradeTransferCertToArchived,
	validateTransferReservation,
	verifyTransferCert,
} from "../packages/sharding/src/transfer-cert.js";

const objectId = "inventory:alice";
const aclDigest = "ab".repeat(32);
const empty = bytesToHex(EMPTY_MERKLE_ROOT);
const reservation: TransferReservation = {
	assetId: "sword:9",
	srcObjectId: objectId,
	dstObjectId: "inventory:bob",
	owner: "alice",
	recipient: "bob",
	nonce: "nonce-1",
	ttlEpochs: 2,
	metadataDigest: "cd".repeat(32),
};
const op = { srcObjectId: objectId, epoch: 1, opRef: "reserve:7", reservation };

function keys(...seeds: number[]): { authority: AuthoritySet; signers: SignerKeyMaterial[] } {
	const signers = seeds.map((seed) => ({ signerId: "key-" + seed, secretKey: new Uint8Array(32).fill(seed) }));
	const authority: AuthoritySet = {
		profile: seeds.length === 1 ? "creator-certified" : "bft-quorum",
		quorum: seeds.length === 1 ? 1 : 2,
		signers: signers.map(({ signerId, secretKey }) => ({ id: signerId, publicKey: ed25519.getPublicKey(secretKey) })),
	};
	return { authority, signers: signers.slice(0, authority.quorum) };
}
const creator = keys(1);
const bft = keys(2, 3, 4);

type Live = ReturnType<typeof mintLiveTransferCert>;
interface LiveFixture {
	pin: ObjectTrustPin;
	leaves: Uint8Array[];
	input: Parameters<typeof mintLiveTransferCert>[0];
	cert: Live;
}

async function live(signer = creator): Promise<LiveFixture> {
	const pin = createObjectTrustPin({ objectId, genesisAuthority: signer.authority });
	const leaves = [
		encodeCanonical({ kind: "deposit" }),
		encodeTransferOpLeaf(op),
		encodeCanonical({ kind: "withdraw" }),
	];
	const tree = await buildEpochOpMerkleTree(leaves);
	const cutDigest = canonicalDomainHashHex("ts-drp/sharding-transfer-cut/v1", {
		objectId,
		epoch: 1,
		opMerkleRoot: tree.rootHex,
		opTreeSize: leaves.length,
		aclDigest,
	});
	const sealCert = mintEpochSealCert({
		objectId,
		epoch: 1,
		cutDigest,
		aclDigest,
		archiveIndexRoot: empty,
		archiveIndexSize: 0,
		authorityEpoch: 0,
		...signer,
	});
	const input = {
		...op,
		sealCert,
		authorityChain: { pin, handoffs: [] },
		opMerkleRoot: tree.rootHex,
		opInclusionProof: tree.getInclusionProof(1),
	};
	return { pin, leaves, input, cert: mintLiveTransferCert(input) };
}

describe("sealed transfers", () => {
	it.each([creator, bft])("round-trips a $authority.profile seal", async (signer) => {
		const { pin, cert, input } = await live(signer);
		expect(computeTransferCutDigest(objectId, 1, input.opMerkleRoot, aclDigest, 3)).toBe(input.sealCert.cutDigest);
		expect(computeReservationDigest(reservation)).toBe(
			canonicalDomainHashHex(SHARDING_DOMAINS.transferReservation, reservation)
		);
		expect(computeTransferOpLeafDigest(op)).toBe(
			bytesToHex(hashDomain(SHARDING_DOMAINS.transferOpLeaf, cert.exactCanonicalOpLeafBytes))
		);
		const bytes = encodeTransferCert(cert);
		const decoded = decodeTransferCert(bytes);
		expect(encodeTransferCert(decoded)).toEqual(bytes);
		const verified = verifyTransferCert(decoded, pin, { expectedDstObjectId: reservation.dstObjectId });
		expect(verified).toEqual(verifyTransferCert(cert, pin));
		expect(verified).toMatchObject({ ok: true, mode: "live", verifiedAuthority: { authority: signer.authority } });
	});

	it.each([
		{ assetId: "" },
		{ srcObjectId: " " },
		{ dstObjectId: objectId },
		{ dstObjectId: "?" },
		{ owner: "" },
		{ recipient: "" },
		{ nonce: "" },
		{ ttlEpochs: 0 },
		{ ttlEpochs: -1 },
		{ ttlEpochs: 1.5 },
		{ ttlEpochs: 2 ** 53 },
		{ metadataDigest: "zz".repeat(32) },
	])("rejects invalid reservation %j", async (patch) => {
		const invalid = { ...reservation, ...patch };
		expect(validateTransferReservation(invalid)).toMatch(/invalid|same/);
		expect(() => computeReservationDigest(invalid)).toThrow();
		const { cert, pin } = await live();
		expect(verifyTransferCert({ ...cert, reservation: invalid }, pin).ok).toBe(false);
	});

	it("rejects malformed wire input", async () => {
		const { cert } = await live();
		expect(() => decodeTransferCert(encodeCanonical({}))).toThrow();
		expect(() => decodeTransferCert(encodeTransferCert(cert).slice(0, -1))).toThrow();
	});
});

function reject(cert: TransferCert, reason: RegExp, pin = cert.authorityChain.pin): void {
	expect(verifyTransferCert(cert, pin)).toEqual({ ok: false, reason: expect.stringMatching(reason) });
}

type Patch = Partial<TransferCert>;
const attacks: [string, (cert: Live) => Patch, RegExp][] = [
	["kind", (): Patch => ({ kind: "other" as TransferCert["kind"] }), /header/],
	["version", (): Patch => ({ version: 2 as 1 }), /header/],
	["source", (): Patch => ({ srcObjectId: "other" }), /source/],
	["reservation source", (): Patch => ({ reservation: { ...reservation, srcObjectId: "other" } }), /source/],
	["epoch", (): Patch => ({ epoch: 2 }), /epoch/],
	["opRef", (): Patch => ({ opRef: "other" }), /leaf/],
	["asset", (): Patch => ({ reservation: { ...reservation, assetId: "other" } }), /reservation-digest/],
	["destination", (): Patch => ({ reservation: { ...reservation, dstObjectId: "other" } }), /reservation-digest/],
	["nonce", (): Patch => ({ reservation: { ...reservation, nonce: "other" } }), /reservation-digest/],
	["leaf bytes", (c): Patch => ({ exactCanonicalOpLeafBytes: c.exactCanonicalOpLeafBytes.slice(1) }), /leaf/],
	[
		"proof hash",
		(c): Patch => ({
			cutProof: {
				...c.cutProof,
				opInclusionProof: {
					...c.cutProof.opInclusionProof,
					auditPath: [new Uint8Array(32), ...c.cutProof.opInclusionProof.auditPath.slice(1)],
				},
			},
		}),
		/op-inclusion/,
	],
	[
		"proof index",
		(c): Patch => ({ cutProof: { ...c.cutProof, opInclusionProof: { ...c.cutProof.opInclusionProof, leafIndex: 0 } } }),
		/op-inclusion/,
	],
	[
		"proof size",
		(c): Patch => ({ cutProof: { ...c.cutProof, opInclusionProof: { ...c.cutProof.opInclusionProof, treeSize: 5 } } }),
		/cut-digest/,
	],
	["op root", (c): Patch => ({ cutProof: { ...c.cutProof, opMerkleRoot: empty } }), /cut-digest/],
	["cut digest", (c): Patch => ({ sealCert: { ...c.sealCert, cutDigest: empty } }), /signature/],
	[
		"bad signature",
		(c): Patch => ({
			sealCert: {
				...c.sealCert,
				signatures: c.sealCert.signatures.map((s) => ({ ...s, signature: new Uint8Array(64) })),
			},
		}),
		/invalid-quorum-signature/,
	],
	[
		"below quorum",
		(c): Patch => ({ sealCert: { ...c.sealCert, signatures: c.sealCert.signatures.slice(1) } }),
		/insufficient-quorum/,
	],
	[
		"duplicate signer",
		(c): Patch => ({ sealCert: { ...c.sealCert, signatures: [c.sealCert.signatures[0], c.sealCert.signatures[0]] } }),
		/duplicate-quorum/,
	],
	["unknown proof mode", (c): Patch => ({ cutProof: { ...c.cutProof, mode: "other" as "live" } }), /mode/],
];

describe("untrusted live transfers", () => {
	it.each(attacks)("rejects %s", async (_, mutate, reason) => {
		const { cert } = await live(bft);
		reject({ ...cert, ...mutate(cert) }, reason);
	});

	it("checks the destination and the independently pinned genesis", async () => {
		const { pin, cert } = await live();
		reject(cert, /source/, { ...pin, objectId: "other" });
		reject(cert, /genesis-authority/, { ...pin, genesisAuthority: bft.authority });
		expect(verifyTransferCert(cert, pin, { expectedDstObjectId: "other" })).toEqual({
			ok: false,
			reason: expect.stringMatching(/destination/),
		});
	});

	it("rejects even a consistent replacement leaf, digest, tree and inclusion proof under the original QC", async () => {
		const { cert, input } = await live();
		const forged = { ...op, reservation: { ...reservation, nonce: "replacement" } };
		const leaf = encodeTransferOpLeaf(forged);
		const tree = await buildEpochOpMerkleTree([leaf]);
		const proof = { opMerkleRoot: tree.rootHex, opInclusionProof: tree.getInclusionProof(0) };
		reject(
			{
				...cert,
				...forged,
				exactCanonicalOpLeafBytes: leaf,
				reservationDigest: computeReservationDigest(forged.reservation),
				cutProof: { mode: "live", ...proof },
			},
			/cut-digest/
		);
		expect(() => mintLiveTransferCert({ ...input, ...forged, ...proof })).toThrow(/cut-digest/);
	});
});

// The cut record closes the batch of data operations. It is a control record,
// excluded from the op tree so that the cut never hashes itself.
async function archive(
	leaves: Uint8Array[],
	cutDigest: string,
	source = objectId,
	epoch = 1
): Promise<{
	archiveIndexRoot: string;
	archiveIndexSize: number;
	evidence: Omit<TransferArchiveEvidence, "archiveRootSealCert" | "authorityChain">;
}> {
	const limits = { maxSegmentBytes: 16384, maxRecordsPerSegment: 2, chunkBytes: 512, maxChunks: 32, maxSegments: 8 };
	const anchorBytes = encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId: source,
		epoch,
		aclDigest,
		archiveIndexRoot: empty,
		blueprintDigest: "22".repeat(32),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: "33".repeat(32),
		historyRoot: empty,
		historySize: 0,
		parametersDigest: "44".repeat(32),
		previousAnchor: "55".repeat(32),
		profileDigest: "66".repeat(32),
		signerSetDigest: "77".repeat(32),
		stateDigest: "88".repeat(32),
	});
	const anchor = bytesToHex(hashDomain("ts-drp/epoch-anchor/v3", anchorBytes));
	const vertices = new Map<string, EpochVertex>([
		[anchor, { kind: "drp-epoch-anchor", objectId: source, epoch, hash: anchor, dependencies: [] }],
	]);
	const sourceRecords: ClosedArchiveSourceRecord[] = [];
	let previous = anchor;
	const operations = [
		...leaves.map((leaf) => decodeCanonical(leaf) as Record<string, unknown>),
		{ kind: "ts-drp-transfer-cut", version: 1, cutDigest, opTreeSize: leaves.length },
	];
	for (const [i, operation] of operations.entries()) {
		const body = {
			kind: "drp-vertex" as const,
			protocolMajor: 3,
			objectId: source,
			epoch,
			anchor,
			author: "key-1",
			authorSequence: i,
			logicalTime: i + 1,
			dependencies: [previous],
			operation,
		};
		const exactCanonicalPreimageBytes = vertexCanonicalBytes(body);
		const digest = digestReceivedVertexPreimage(exactCanonicalPreimageBytes);
		const vertexDigest = bytesToHex(digest);
		const detachedSignature = ed25519.sign(digest, creator.signers[0].secretKey);
		vertices.set(vertexDigest, {
			kind: body.kind,
			objectId: source,
			epoch,
			anchor,
			hash: vertexDigest,
			dependencies: body.dependencies,
			operation,
		});
		sourceRecords.push({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature });
		previous = vertexDigest;
	}
	const snapshot = new CompactMerkleAccumulator().snapshot();
	const { segments } = await produceClosedEpochArchive({
		close: {
			exactCanonicalEpochAnchorPreimageBytes: anchorBytes,
			vertices,
			frontier: [previous],
			authenticatedCanonicalPreimageByteLengths: new Map(
				sourceRecords.map((r) => [r.vertexDigest, r.exactCanonicalPreimageBytes.byteLength])
			),
			previousHistorySnapshot: snapshot,
			maxEpochVertices: 10,
			maxEpochBytes: 65536,
		},
		sourceRecords,
		limits,
	});
	const appended = await appendArchiveIndex({
		objectId: source,
		expectedPreviousRoot: empty,
		previousSnapshot: snapshot,
		previousEndOrdinal: -1,
		segments,
		limits,
	});
	const tree = await buildMerkleTree(segments.map((s) => s.exactCanonicalIndexEntryBytes));
	expect(bytesToHex(tree.root)).toBe(appended.root);
	expect(tree.size).toBe(2);
	const segment = segments[1];
	vertices.clear();
	sourceRecords.length = 0;
	leaves.length = 0;
	return {
		archiveIndexRoot: appended.root,
		archiveIndexSize: appended.snapshot.size,
		evidence: {
			exactCanonicalArchiveIndexEntryBytes: segment.exactCanonicalIndexEntryBytes,
			archiveIndexInclusionProof: inclusionProof(tree, 1),
			archiveSegment: { exactCanonicalDescriptorBytes: segment.exactCanonicalDescriptorBytes, chunks: segment.chunks },
		},
	};
}

async function archived(
	rotate = false,
	override?: { source?: string; epoch?: number; cut?: string }
): Promise<
	Omit<LiveFixture, "leaves"> & {
		archiveEvidence: Required<TransferArchiveEvidence>;
		rootSealInput: Parameters<typeof mintEpochSealCert>[0];
	}
> {
	const { cert, pin, leaves, input } = await live();
	const { archiveIndexRoot, archiveIndexSize, evidence } = await archive(
		leaves,
		override?.cut ?? cert.sealCert.cutDigest,
		override?.source,
		override?.epoch
	);
	expect(leaves).toHaveLength(0);
	const authorityChain = {
		pin,
		handoffs: rotate
			? [
					mintAuthorityHandoffLink({
						objectId,
						fromAuthorityEpoch: 0,
						effectiveEpoch: 3,
						previousAuthority: creator.authority,
						nextAuthority: bft.authority,
						signers: creator.signers,
					}),
				]
			: [],
	};
	const rootSealInput = {
		objectId,
		epoch: 5,
		aclDigest,
		cutDigest: computeTransferCutDigest(objectId, 5, empty, aclDigest, 0),
		archiveIndexRoot,
		archiveIndexSize,
		authorityEpoch: rotate ? 3 : 0,
		...(rotate ? bft : creator),
	};
	const archiveEvidence = { ...evidence, archiveRootSealCert: mintEpochSealCert(rootSealInput), authorityChain };
	return { cert, pin, input, archiveEvidence, rootSealInput };
}

describe("certificate-only verification after compaction", () => {
	it.each([false, true])("verifies both seals after pruning, with authority handoff = %s", async (rotate) => {
		const { cert, pin, input, archiveEvidence } = await archived(rotate);
		const upgraded = upgradeTransferCertToArchived(cert, archiveEvidence);
		const { opMerkleRoot, ...common } = input;
		expect(mintArchivedTransferCert({ ...common, ...archiveEvidence, archivedOpMerkleRoot: opMerkleRoot })).toEqual(
			upgraded
		);
		const decoded = decodeTransferCert(encodeTransferCert(upgraded));
		expect(decoded).toEqual(upgraded);
		expect(verifyTransferCert(decoded, pin)).toMatchObject({
			ok: true,
			mode: "archived",
			verifiedAuthority: { authorityEpoch: 0 },
		});
		expect(upgraded.cutProof.archiveRootSealCert.authorityEpoch).toBe(rotate ? 3 : 0);
	});

	it.each([
		["object", { source: "foreign" }, /archive.*object/],
		["epoch", { epoch: 2 }, /archive.*epoch/],
		["cut", { cut: empty }, /archive.*cut/],
	] as const)("rejects a genuinely indexed segment for another %s", async (_, override, reason) => {
		const { cert, archiveEvidence } = await archived(false, override);
		expect(() => upgradeTransferCertToArchived(cert, archiveEvidence)).toThrow(reason);
	});

	it.each([0, 1])("rejects a valid archive QC at epoch %i", async (epoch) => {
		const { cert, archiveEvidence, rootSealInput } = await archived();
		const archiveRootSealCert = mintEpochSealCert({ ...rootSealInput, epoch });
		expect(() => upgradeTransferCertToArchived(cert, { ...archiveEvidence, archiveRootSealCert })).toThrow(/later/);
	});

	it("rejects forged handoffs and missing votes at either epoch", async () => {
		const { cert, archiveEvidence } = await archived(true);
		const upgraded = upgradeTransferCertToArchived(cert, archiveEvidence);
		const { authorityChain, cutProof } = upgraded;
		const link = authorityChain.handoffs[0];
		reject(
			{ ...upgraded, authorityChain: { ...authorityChain, handoffs: [{ ...link, effectiveEpoch: 4 }] } },
			/handoff-signature/
		);
		reject({ ...upgraded, sealCert: { ...cert.sealCert, signatures: [] } }, /insufficient-quorum/);
		const root = cutProof.archiveRootSealCert;
		reject(
			{
				...upgraded,
				cutProof: { ...cutProof, archiveRootSealCert: { ...root, signatures: root.signatures.slice(1) } },
			},
			/insufficient-quorum/
		);
	});

	it("checks the signed size, archive root, entry bytes, path, segment and both cut bindings", async () => {
		const { cert, archiveEvidence, rootSealInput } = await archived();
		const upgraded = upgradeTransferCertToArchived(cert, archiveEvidence);
		const p = upgraded.cutProof;
		const bad = (patch: Partial<typeof p>, reason: RegExp): void =>
			reject({ ...upgraded, cutProof: { ...p, ...patch } }, reason);
		bad({ archivedEpoch: 2 }, /epoch/);
		bad({ archivedCutDigest: empty }, /cut-digest/);
		bad({ archivedOpMerkleRoot: empty }, /cut-digest/);
		bad({ opInclusionProof: { ...p.opInclusionProof, leafIndex: 0 } }, /op-inclusion/);
		bad({ opInclusionProof: { ...p.opInclusionProof, treeSize: 4 } }, /cut-digest/);
		bad({ archiveRootSealCert: { ...p.archiveRootSealCert, archiveIndexRoot: empty } }, /signature/);
		bad({ archiveRootSealCert: mintEpochSealCert({ ...rootSealInput, archiveIndexSize: 3 }) }, /index-size/);
		bad(
			{ archiveIndexInclusionProof: { ...p.archiveIndexInclusionProof, auditPath: [new Uint8Array(32)] } },
			/archive-index/
		);
		bad({ exactCanonicalArchiveIndexEntryBytes: p.exactCanonicalArchiveIndexEntryBytes.slice(1) }, /archive-index/);
		bad({ archiveSegment: { ...p.archiveSegment, chunks: [] } }, /archive-segment/);
		const { archiveSegment, ...bareProof } = p;
		reject({ ...upgraded, cutProof: bareProof }, /missing-archive-segment/);
		const chunks = archiveSegment.chunks.map((chunk) => ({ ...chunk, bytes: chunk.bytes.slice(1) }));
		bad({ archiveSegment: { ...archiveSegment, chunks } }, /archive-segment/);
	});
});

describe("S2 trust boundaries", () => {
	it("binds the exact tree size even for index 1 with the same path depth in trees of 3 and 4", async () => {
		const { cert } = await live();
		const proof = cert.cutProof.opInclusionProof;
		expect(proof).toMatchObject({ leafIndex: 1, treeSize: 3 });
		reject(
			{ ...cert, cutProof: { ...cert.cutProof, opInclusionProof: { ...proof, treeSize: 4 } } },
			/cut-digest-mismatch/
		);
	});

	it("returns detached proof, key and signature bytes and strips unsigned reservation fields", async () => {
		const { cert, pin } = await live();
		const expected = encodeTransferCert(cert);
		const extra = { ...cert.reservation, quantity: 1000000 };
		const verified = verifyTransferCert({ ...cert, reservation: extra }, pin);
		if (!verified.ok) throw new Error(verified.reason);
		expect(verified.cert.reservation).not.toHaveProperty("quantity");
		extra.assetId = "changed";
		cert.exactCanonicalOpLeafBytes.fill(0);
		cert.cutProof.opInclusionProof.auditPath[0].fill(0);
		cert.sealCert.signatures[0].signature.fill(0);
		cert.authorityChain.pin.genesisAuthority.signers[0].publicKey.fill(0);
		expect(encodeTransferCert(verified.cert)).toEqual(expected);
	});

	it("enforces previously observed rotations at both seal epochs and at saga admission", async () => {
		const { cert, pin, archiveEvidence } = await archived();
		const upgraded = upgradeTransferCertToArchived(cert, archiveEvidence);
		function observed(effectiveEpoch: number): {
			observedHandoffs: ReturnType<typeof extractObservedAuthorityHandoffs>;
		} {
			const link = mintAuthorityHandoffLink({
				objectId,
				effectiveEpoch,
				fromAuthorityEpoch: 0,
				previousAuthority: creator.authority,
				nextAuthority: bft.authority,
				signers: creator.signers,
			});
			return { observedHandoffs: extractObservedAuthorityHandoffs({ pin, handoffs: [link] }) };
		}
		expect(verifyTransferCert(cert, pin, observed(1))).toEqual({
			ok: false,
			reason: "authority-chain-invalid:authority-handoff-superseded",
		});
		expect(verifyTransferCert(cert, pin, observed(3)).ok).toBe(true);
		expect(verifyTransferCert(upgraded, pin, observed(3))).toEqual({
			ok: false,
			reason: "archive-root:authority-chain-invalid:authority-handoff-superseded",
		});
		const dst = createDestinationSagaShard({ objectId: reservation.dstObjectId });
		expect(destinationRedeemTransferCert(dst, upgraded, pin, observed(3))).toEqual({
			status: "rejected",
			reason: "transfer-cert-invalid:archive-root:authority-chain-invalid:authority-handoff-superseded",
		});
		expect(dst.ownedAssets.size).toBe(0);
	});
});
