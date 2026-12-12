import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	admitReceivedVertex,
	extractAdmittedReceivedVertex,
	installCreatorAnchorTrustRoot,
	prepareBlueprintAdmission,
} from "@ts-drp/protocol-v3";
import { vertexCanonicalBytes } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { openSealAuthority, prepareSealVote } from "@ts-drp/protocol-v3/seal";
import { describe, expect, it } from "vitest";

import blueprintContract from "./fixtures/phase-0i-v3/blueprint-admission-package.json" with { type: "json" };
import { requiredValue } from "./fixtures/required-value.js";

// Track 2b SB1 (Owner #35, decision row 210):
//   - `$drp.author-gap.v1 { action, from, to, version: 1 }` reserved control operation:
//     canonical encoding/decoding/validation, strict bounds `0 <= from < to <= authorSequence`,
//     globally reserved in blueprints, authenticated & admitted on vertices.
//   - `authorSequenceBlocks: 1` registered room-parameters extension:
//     round-trips through seal/open, strictly refuses values !== 1 and unknown extensions,
//     preserves 100% byte identity for existing rooms without the field, and old readers fail closed.

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const BASE_PARAMETERS = Object.freeze({
	authorShareMultiplier: 4,
	maxDependencies: 16,
	maxEpochBytes: 8_388_608,
	maxEpochVertices: 8192,
	maxPendingBytes: 16_777_216,
	maxPendingEntries: 4096,
	maxSnapshotBytes: 268_435_456,
	snapshotChunkBytes: 131_072,
});

interface GapProtocolSurface {
	readonly AUTHOR_GAP_ACTION?: string;
	openAuthorGapOperation?(
		input: unknown
	): Readonly<
		| { readonly ok: false; readonly reason: string }
		| { readonly ok: true; readonly operation: Readonly<{ action: string; from: number; to: number; version: number }> }
	>;
	encodeAuthorGapOperation?(input: unknown): Uint8Array;
	decodeAuthorGapOperation?(
		input: unknown
	): Readonly<
		| { readonly ok: false; readonly reason: string }
		| { readonly ok: true; readonly operation: Readonly<{ action: string; from: number; to: number; version: number }> }
	>;
}

interface RoomParametersSurface {
	readonly ROOM_APPLICATION_STATE_CEILING_BYTES: number;
	readonly ROOM_APPLICATION_STATE_DEFAULT_BYTES: number;
	readonly ROOM_APPLICATION_STATE_LIMIT_PARAMETER: string;
	readonly ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER?: string;
	readonly ROOM_AUTHOR_SEQUENCE_BLOCKS_VERSION?: number;
	isRegisteredRoomParameterExtension(name: string, value: unknown): boolean;
	roomApplicationStateLimit(parameters: Readonly<Record<string, unknown>>): number | undefined;
	roomAuthorSequenceBlocksEnabled?(parameters: Readonly<Record<string, unknown>>): boolean | undefined;
}

async function loadGapSurface(): Promise<GapProtocolSurface> {
	return (await import("@ts-drp/protocol-v3/internal/received-vertex-authentication")) as unknown as GapProtocolSurface;
}

async function loadRoomParametersSurface(): Promise<RoomParametersSurface> {
	return (await import("@ts-drp/protocol-v3/room-parameters")) as unknown as RoomParametersSurface;
}

function buildCutValue(
	objectId: string,
	anchor: string,
	signerPublicKeyHex: string,
	parameters: Readonly<Record<string, unknown>>
): Uint8Array {
	const zeroDigest = "0".repeat(64);
	return encodeCanonical({
		aclDigest: "1".repeat(64),
		archiveIndexRoot: zeroDigest,
		availabilityPolicyDigest: "6".repeat(64),
		blueprintDigest: "2".repeat(64),
		closeReason: "scheduled",
		closeSetCount: 0,
		closeSetRoot: zeroDigest,
		encodingVersion: "drp-canonical-profile-1",
		epoch: 0,
		historyRoot: zeroDigest,
		historySize: 0,
		kind: "drp-hard-epoch-cut",
		nextSignerSet: [{ publicKey: signerPublicKeyHex, signerId: "creator" }],
		objectId,
		parameters,
		previousAnchor: anchor,
		previousCutDigest: zeroDigest,
		previousHistoryRoot: zeroDigest,
		previousHistorySize: 0,
		protocolMajor: 3,
		snapshotManifestDigest: "4".repeat(64),
		stateDigest: "5".repeat(64),
	});
}

describe("SB1: $drp.author-gap.v1 reserved control operation", () => {
	it("validates, canonically encodes, and decodes $drp.author-gap.v1 with strict 0 <= from < to <= authorSequence bounds", async () => {
		const surface = await loadGapSurface();
		expect(surface.AUTHOR_GAP_ACTION).toBe("$drp.author-gap.v1");
		expect(typeof surface.openAuthorGapOperation).toBe("function");
		expect(typeof surface.encodeAuthorGapOperation).toBe("function");
		expect(typeof surface.decodeAuthorGapOperation).toBe("function");

		const valid = { action: "$drp.author-gap.v1", from: 0, to: 3, version: 1 };
		const opened = requiredValue(surface.openAuthorGapOperation).call(surface, { authorSequence: 3, operation: valid });
		expect(opened).toEqual({
			ok: true,
			operation: { action: "$drp.author-gap.v1", from: 0, to: 3, version: 1 },
		});
		if (opened.ok) {
			expect(Object.isFrozen(opened.operation)).toBe(true);
		}

		// Gap strictly below outer sequence (to < authorSequence) and max safe integer boundary.
		expect(
			requiredValue(surface.openAuthorGapOperation).call(surface, {
				authorSequence: 10,
				operation: { action: "$drp.author-gap.v1", from: 2, to: 6, version: 1 },
			})
		).toEqual({
			ok: true,
			operation: { action: "$drp.author-gap.v1", from: 2, to: 6, version: 1 },
		});
		expect(
			requiredValue(surface.openAuthorGapOperation).call(surface, {
				authorSequence: Number.MAX_SAFE_INTEGER,
				operation: {
					action: "$drp.author-gap.v1",
					from: Number.MAX_SAFE_INTEGER - 64,
					to: Number.MAX_SAFE_INTEGER,
					version: 1,
				},
			})
		).toEqual({
			ok: true,
			operation: {
				action: "$drp.author-gap.v1",
				from: Number.MAX_SAFE_INTEGER - 64,
				to: Number.MAX_SAFE_INTEGER,
				version: 1,
			},
		});

		// Canonical encoding and decoding round-trip.
		const encoded = requiredValue(surface.encodeAuthorGapOperation).call(surface, {
			authorSequence: 3,
			operation: valid,
		});
		expect(encoded).toEqual(encodeCanonical(valid));
		expect(
			requiredValue(surface.decodeAuthorGapOperation).call(surface, { authorSequence: 3, bytes: encoded })
		).toEqual({
			ok: true,
			operation: { action: "$drp.author-gap.v1", from: 0, to: 3, version: 1 },
		});
		// Non-canonical trailing byte must be rejected.
		expect(
			requiredValue(surface.decodeAuthorGapOperation).call(surface, {
				authorSequence: 3,
				bytes: new Uint8Array([...encoded, 0]),
			})
		).toEqual({ ok: false, reason: "AUTHOR_GAP_INVALID" });
	});

	it("strictly rejects from >= to, negative/non-safe-int bounds, to > authorSequence, unknown fields, and non-1 version", async () => {
		const surface = await loadGapSurface();
		expect(typeof surface.openAuthorGapOperation).toBe("function");
		expect(typeof surface.encodeAuthorGapOperation).toBe("function");

		const invalidCases: readonly [unknown, unknown][] = [
			// from === to (empty range, from >= to)
			[3, { action: "$drp.author-gap.v1", from: 3, to: 3, version: 1 }],
			[0, { action: "$drp.author-gap.v1", from: 0, to: 0, version: 1 }],
			// from > to
			[5, { action: "$drp.author-gap.v1", from: 4, to: 2, version: 1 }],
			// to > authorSequence
			[3, { action: "$drp.author-gap.v1", from: 0, to: 4, version: 1 }],
			// negative bounds
			[3, { action: "$drp.author-gap.v1", from: -1, to: 2, version: 1 }],
			[3, { action: "$drp.author-gap.v1", from: -2, to: -1, version: 1 }],
			[-1, { action: "$drp.author-gap.v1", from: 0, to: 1, version: 1 }],
			// non-safe-int bounds
			[3, { action: "$drp.author-gap.v1", from: 0.5, to: 2, version: 1 }],
			[3, { action: "$drp.author-gap.v1", from: 0, to: 2.5, version: 1 }],
			[3, { action: "$drp.author-gap.v1", from: Number.NaN, to: 2, version: 1 }],
			[3, { action: "$drp.author-gap.v1", from: 0, to: Number.POSITIVE_INFINITY, version: 1 }],
			[Number.MAX_SAFE_INTEGER + 1, { action: "$drp.author-gap.v1", from: 0, to: 2, version: 1 }],
			[Number.MAX_SAFE_INTEGER, { action: "$drp.author-gap.v1", from: 0, to: Number.MAX_SAFE_INTEGER + 1, version: 1 }],
			// unknown / extra fields
			[3, { action: "$drp.author-gap.v1", from: 0, to: 3, version: 1, extra: true }],
			[3, { action: "$drp.author-gap.v1", from: 0, to: 3, version: 1, reason: "crash" }],
			// non-1 version
			[3, { action: "$drp.author-gap.v1", from: 0, to: 3, version: 0 }],
			[3, { action: "$drp.author-gap.v1", from: 0, to: 3, version: 2 }],
			[3, { action: "$drp.author-gap.v1", from: 0, to: 3, version: "1" }],
			// wrong action or missing field
			[3, { action: "$drp.author-fence.v1", from: 0, to: 3, version: 1 }],
			[3, { action: "$drp.author-gap.v1", from: 0, version: 1 }],
		];

		for (const [authorSequence, operation] of invalidCases) {
			expect(
				requiredValue(surface.openAuthorGapOperation).call(surface, { authorSequence, operation }),
				JSON.stringify({ authorSequence, operation })
			).toEqual({ ok: false, reason: "AUTHOR_GAP_INVALID" });
			expect(() =>
				requiredValue(surface.encodeAuthorGapOperation).call(surface, { authorSequence, operation })
			).toThrow(TypeError);
		}
	});

	it("globally reserves $drp.author-gap.v1 in blueprints and admits valid signed gap vertices while rejecting invalid ones", () => {
		// 1. Blueprint declaring $drp.author-gap.v1 must be refused as globally reserved.
		const reservedPackage = structuredClone(blueprintContract.package) as Record<string, unknown>;
		const manifest = reservedPackage.manifest as Record<string, unknown>;
		manifest.operations = [
			{
				argumentSchema: {
					fields: [
						{ name: "from", required: true, type: "safe-integer" },
						{ name: "to", required: true, type: "safe-integer" },
						{ name: "version", required: true, type: "safe-integer" },
					],
					kind: "closed-record",
				},
				name: "$drp.author-gap.v1",
			},
		];
		const reservedBytes = encodeCanonical(reservedPackage);
		expect(() =>
			prepareBlueprintAdmission({
				canonicalBlueprintPackageBytes: reservedBytes,
				expectedBlueprintDigest: hex(hashDomain("ts-drp/blueprint-admission/v3", reservedBytes)),
			})
		).toThrow(/globally reserved/u);

		// 2. Valid signed $drp.author-gap.v1 vertex is admitted; malformed bounds fail authentication.
		const validPkgBytes = encodeCanonical(blueprintContract.package);
		const prepared = prepareBlueprintAdmission({
			canonicalBlueprintPackageBytes: validPkgBytes,
			expectedBlueprintDigest: hex(hashDomain("ts-drp/blueprint-admission/v3", validPkgBytes)),
		});
		const seed = new Uint8Array(32).fill(0x33);
		const publicKey = ed25519.getPublicKey(seed);
		const author = hex(publicKey);
		const anchor = "a".repeat(64);
		const signVertex = (
			authorSequence: number,
			operation: Record<string, unknown>
		): { preimageBytes: Uint8Array; signature: Uint8Array } => {
			const preimageBytes = vertexCanonicalBytes({
				anchor,
				author,
				authorSequence,
				dependencies: [anchor],
				epoch: 0,
				kind: "drp-vertex",
				logicalTime: 1,
				objectId: "gap-test-room",
				operation,
				protocolMajor: 3,
			});
			const digest = hashDomain("ts-drp/vertex/v3", preimageBytes);
			const signature = ed25519.sign(digest, seed);
			return { preimageBytes, signature };
		};

		const good = signVertex(3, { action: "$drp.author-gap.v1", from: 0, to: 3, version: 1 });
		const admitted = admitReceivedVertex({
			domain: "ts-drp/vertex/v3",
			expectedAnchor: anchor,
			preparedBlueprintAdmission: prepared,
			receivedCanonicalPreimageBytes: good.preimageBytes,
			resolveAuthorPublicKey: (id) => (id === author ? { bytes: publicKey, format: "raw" } : undefined),
			signature: good.signature,
			suiteId: "ed25519-sha256-v3",
		});
		expect(admitted.admitted).toBe(true);
		const extractedGood = extractAdmittedReceivedVertex({
			domain: "ts-drp/vertex/v3",
			expectedAnchor: anchor,
			preparedBlueprintAdmission: prepared,
			receivedCanonicalPreimageBytes: good.preimageBytes,
			resolveAuthorPublicKey: (id) => (id === author ? { bytes: publicKey, format: "raw" } : undefined),
			signature: good.signature,
			suiteId: "ed25519-sha256-v3",
		});
		expect(extractedGood.ok).toBe(true);

		// Invalid gap (from === to) must NOT be authenticated/admitted even with a valid signature.
		const badEmpty = signVertex(3, { action: "$drp.author-gap.v1", from: 3, to: 3, version: 1 });
		const rejectedEmpty = extractAdmittedReceivedVertex({
			domain: "ts-drp/vertex/v3",
			expectedAnchor: anchor,
			preparedBlueprintAdmission: prepared,
			receivedCanonicalPreimageBytes: badEmpty.preimageBytes,
			resolveAuthorPublicKey: (id) => (id === author ? { bytes: publicKey, format: "raw" } : undefined),
			signature: badEmpty.signature,
			suiteId: "ed25519-sha256-v3",
		});
		expect(rejectedEmpty).toEqual({ ok: false, reason: "not-authenticated" });

		// Invalid gap (to > authorSequence) must NOT be authenticated/admitted.
		const badOob = signVertex(3, { action: "$drp.author-gap.v1", from: 0, to: 4, version: 1 });
		const rejectedOob = extractAdmittedReceivedVertex({
			domain: "ts-drp/vertex/v3",
			expectedAnchor: anchor,
			preparedBlueprintAdmission: prepared,
			receivedCanonicalPreimageBytes: badOob.preimageBytes,
			resolveAuthorPublicKey: (id) => (id === author ? { bytes: publicKey, format: "raw" } : undefined),
			signature: badOob.signature,
			suiteId: "ed25519-sha256-v3",
		});
		expect(rejectedOob).toEqual({ ok: false, reason: "not-authenticated" });
	});
});

describe("SB1: authorSequenceBlocks: 1 room-parameter extension", () => {
	it("registers authorSequenceBlocks: 1, rejects unsupported values, and keeps non-sequence-block rooms byte-identical", async () => {
		const params = await loadRoomParametersSurface();
		expect(params.ROOM_AUTHOR_SEQUENCE_BLOCKS_PARAMETER).toBe("authorSequenceBlocks");
		expect(params.ROOM_AUTHOR_SEQUENCE_BLOCKS_VERSION).toBe(1);
		expect(typeof params.roomAuthorSequenceBlocksEnabled).toBe("function");

		expect(params.isRegisteredRoomParameterExtension("authorSequenceBlocks", 1)).toBe(true);
		for (const bad of [0, 2, -1, 1.5, true, false, "1", null, undefined, {}]) {
			expect(params.isRegisteredRoomParameterExtension("authorSequenceBlocks", bad), String(bad)).toBe(false);
		}
		expect(params.isRegisteredRoomParameterExtension("unknownExtension", 1)).toBe(false);

		// Absent -> false (existing rooms unchanged and 100% byte-identical).
		expect(requiredValue(params.roomAuthorSequenceBlocksEnabled).call(params, BASE_PARAMETERS)).toBe(false);
		expect(
			requiredValue(params.roomAuthorSequenceBlocksEnabled).call(params, {
				...BASE_PARAMETERS,
				authorSequenceBlocks: 1,
			})
		).toBe(true);
		expect(
			requiredValue(params.roomAuthorSequenceBlocksEnabled).call(params, {
				...BASE_PARAMETERS,
				authorSequenceBlocks: 2,
			})
		).toBeUndefined();
		expect(
			requiredValue(params.roomAuthorSequenceBlocksEnabled).call(params, {
				...BASE_PARAMETERS,
				authorSequenceBlocks: 0,
			})
		).toBeUndefined();

		// Byte identity for non-sequence-block rooms: parameters bytes & digest do not change.
		const baseBytes = encodeCanonical(BASE_PARAMETERS);
		const decodedBase = decodeCanonical(baseBytes) as Record<string, unknown>;
		expect(encodeCanonical(decodedBase)).toEqual(baseBytes);
		expect(Object.hasOwn(decodedBase, "authorSequenceBlocks")).toBe(false);
	});

	it("round-trips authorSequenceBlocks: 1 through seal validation, refuses invalid values, and old readers fail closed", () => {
		const seed = new Uint8Array(32).fill(0x71);
		const pub = ed25519.getPublicKey(seed);
		const pubHex = hex(pub);
		const objectId = `creator:${"a1".repeat(16)}`;
		const profileBytes = encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			profileId: "creator-trusted-settlement-v1",
			quorum: 1,
			signers: [{ publicKey: pubHex, signerId: "creator" }],
		});
		const signerSetBytes = encodeCanonical([{ publicKey: pubHex, signerId: "creator" }]);
		const enabledParams = { ...BASE_PARAMETERS, authorSequenceBlocks: 1 };
		const enabledParamsBytes = encodeCanonical(enabledParams);
		const zeroDigest = "0".repeat(64);
		const anchorPreimage = encodeCanonical({
			aclDigest: "1".repeat(64),
			archiveIndexRoot: zeroDigest,
			blueprintDigest: "2".repeat(64),
			cryptoSuiteId: "ed25519-sha256-v3",
			cutDigest: zeroDigest,
			epoch: 0,
			historyRoot: zeroDigest,
			historySize: 0,
			kind: "drp-epoch-anchor",
			objectId,
			parametersDigest: hex(hashDomain("ts-drp/parameters/v3", enabledParamsBytes)),
			previousAnchor: zeroDigest,
			profileDigest: hex(hashDomain("ts-drp/profile/v3", profileBytes)),
			protocolMajor: 3,
			signerSetDigest: hex(hashDomain("ts-drp/signer-set/v3", signerSetBytes)),
			stateDigest: "4".repeat(64),
		});
		const anchorDigest = hashDomain("ts-drp/epoch-anchor/v3", anchorPreimage);
		const anchorHex = hex(anchorDigest);
		const installed = installCreatorAnchorTrustRoot({
			detachedGenesisSignature: ed25519.sign(anchorDigest, seed),
			exactCanonicalGenesisAnchorPreimageBytes: anchorPreimage,
			exactCanonicalProfileBytes: profileBytes,
			exactCanonicalSignerSetBytes: signerSetBytes,
			pinnedGenesisAnchorDigest: anchorHex,
		});
		expect(installed.ok).toBe(true);
		if (!installed.ok) return;

		const opened = openSealAuthority({ signerPublicKey: pub, trust: installed.trust });
		expect(opened.ok).toBe(true);
		if (!opened.ok) return;

		// Seal accepts base parameters (control check) AND parameters with authorSequenceBlocks: 1.
		expect(
			prepareSealVote({
				authority: opened.authority,
				exactCanonicalCutValueBytes: buildCutValue(objectId, anchorHex, pubHex, BASE_PARAMETERS),
				phase: "prepare",
				round: 0,
			}).ok
		).toBe(true);
		expect(
			prepareSealVote({
				authority: opened.authority,
				exactCanonicalCutValueBytes: buildCutValue(objectId, anchorHex, pubHex, enabledParams),
				phase: "prepare",
				round: 0,
			}).ok
		).toBe(true);
		expect(
			prepareSealVote({
				authority: opened.authority,
				exactCanonicalCutValueBytes: buildCutValue(objectId, anchorHex, pubHex, {
					...enabledParams,
					maxApplicationStateBytes: 65_536,
				}),
				phase: "prepare",
				round: 0,
			}).ok
		).toBe(true);

		// Seal refuses authorSequenceBlocks: 2 and unknown extensions fail-closed.
		expect(
			prepareSealVote({
				authority: opened.authority,
				exactCanonicalCutValueBytes: buildCutValue(objectId, anchorHex, pubHex, {
					...BASE_PARAMETERS,
					authorSequenceBlocks: 2,
				}),
				phase: "prepare",
				round: 0,
			})
		).toEqual({ ok: false, reason: "cut-binding-mismatch" });

		// Old reader (pre-SB1 extension predicate: accepts ONLY maxApplicationStateBytes) fails closed on authorSequenceBlocks: 1.
		const oldReaderAcceptsExtension = (name: string, value: unknown): boolean =>
			name === "maxApplicationStateBytes" &&
			typeof value === "number" &&
			Number.isSafeInteger(value) &&
			value >= 32_768 &&
			value <= 131_072;
		const baseRegistryKeys = new Set(Object.keys(BASE_PARAMETERS));
		const oldReaderAcceptsParameters = (record: Readonly<Record<string, unknown>>): boolean =>
			Reflect.ownKeys(record).every(
				(key) => typeof key === "string" && (baseRegistryKeys.has(key) || oldReaderAcceptsExtension(key, record[key]))
			);
		expect(oldReaderAcceptsParameters(BASE_PARAMETERS)).toBe(true);
		expect(oldReaderAcceptsParameters(enabledParams)).toBe(false);
	});
});
