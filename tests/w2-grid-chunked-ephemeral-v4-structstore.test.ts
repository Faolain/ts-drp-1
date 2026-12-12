import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { CausalityIndex, type EpochVertex, linearizeEpoch, topologicalOrder } from "@ts-drp/compaction";
import {
	computeEphemeralContextTag,
	createEphemeralChannel,
	type DeliveredEphemeralFrame,
	EPHEMERAL_COMPACT_WIRE_VERSION,
	type EphemeralAuthorityContextInput,
	type EphemeralChannel,
	type EphemeralIngress,
	type EphemeralTransportPort,
	inspectEphemeralDeliveryClass,
} from "@ts-drp/ephemeral";
import {
	coalesceSequenceRanges,
	type DurableIssuanceGapRange,
	findCoveringGapRange,
	PackedSequenceGapRanges,
} from "@ts-drp/issuance-store/maintenance";
import { createHash } from "node:crypto";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { expectMatchingArtifact } from "./fixtures/typed-blueprint-artifact.js";
import {
	createChunkedZoneStateKernel,
	createZoneStateKernel,
	emptyZoneState,
	emptyZoneStateV3,
	encodeZoneStateV3Canonical,
	materializeZoneBlocks,
	ZONE_STATE_V3_CHUNK_MAX,
	type ZoneState,
	zoneStateV2ToV3,
	type ZoneStateV3,
	zoneStateV3ToV2,
} from "../examples/grid/src/zone-state.js";
import { adoptSharedState } from "../packages/protocol-v3/src/internal/shared-state.js";

// The original esbuild output kept single-line nested calls next to the parentheses.
// Remove only surrounding whitespace when Prettier wraps a call with one such argument.
function restoreCallLayout(source: string): string {
	const file = ts.createSourceFile("blueprint.ts", source, ts.ScriptTarget.Latest);
	let result = source;
	function visit(node: ts.Node): void {
		if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isCallExpression(node.arguments[0])) {
			const argument = node.arguments[0].getText(file);
			const start = node.arguments.pos;
			const end = node.end - 1;
			if (
				!argument.includes("\n") &&
				source.slice(start, end).trim() === argument &&
				source.slice(start, end).includes("\n")
			) {
				result = result.slice(0, start) + argument + result.slice(end);
				return;
			}
		}
		for (const child of [...node.getChildren(file)].reverse()) visit(child);
	}
	visit(file);
	return result;
}

function required<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new Error(`Missing ${label}`);
	return value;
}

function lookup<T>(map: ReadonlyMap<string, T>, key: string): T {
	const value = map.get(key);
	if (value === undefined) throw new Error(`Missing fixture entry for ${key}`);
	return value;
}

function prng(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

function sha256Hex(label: string): string {
	return createHash("sha256").update(label).digest("hex");
}

// ============================================================================
// 1. Grid v3-zone.v3 Chunked Shared-State
// ============================================================================
describe("Wave 2 Rank 9 — Grid v3-zone.v3 chunked shared-state", () => {
	const CREATOR_AUTHOR = "a".repeat(64);
	const CREATOR_PEER = "12D3KooWcreatorGridV3";
	const WRITER_AUTHOR = "b".repeat(64);
	const WRITER_PEER = "12D3KooWwriterGridV3";

	function assertChunkInvariants(state: ZoneStateV3): void {
		let prevMaxId: string | undefined;
		for (const chunk of state.blockChunks) {
			expect(chunk.length).toBeGreaterThanOrEqual(1);
			expect(chunk.length).toBeLessThanOrEqual(ZONE_STATE_V3_CHUNK_MAX);
			for (const block of chunk) {
				if (prevMaxId !== undefined) {
					expect(prevMaxId < block.id).toBe(true);
				}
				prevMaxId = block.id;
			}
		}
	}

	it("maintains 100% differential parity with v3-zone.v2 across 1,200 randomized ops, batches, roster, and outcomes", () => {
		const v2Kernel = createZoneStateKernel(CREATOR_AUTHOR, CREATOR_PEER);
		const v3Kernel = createChunkedZoneStateKernel(CREATOR_AUTHOR, CREATOR_PEER);
		expect(v3Kernel.blueprint.artifactId).toBe("v3-zone.v3");
		expect(v3Kernel.blueprint.runtimeProfile).toBe("ecmascript-2024-sync-shared-state-v1");

		let s2: ZoneState = emptyZoneState(CREATOR_AUTHOR, CREATOR_PEER);
		let s3: ZoneStateV3 = emptyZoneStateV3(CREATOR_AUTHOR, CREATOR_PEER);
		expect(encodeZoneStateV3Canonical(s3)).toEqual(encodeCanonical(s3));

		const installRosterOp = {
			action: "installRoster",
			roster: {
				entries: [
					{ author: CREATOR_AUTHOR, peerId: CREATOR_PEER, order: 0 },
					{ author: WRITER_AUTHOR, peerId: WRITER_PEER, order: 1 },
				],
			},
		};
		s2 = v2Kernel.apply(s2, installRosterOp, CREATOR_AUTHOR).state;
		s3 = v3Kernel.apply(s3, installRosterOp, CREATOR_AUTHOR).state;
		expect(s3.roster).toEqual(s2.roster);

		const rand = prng(0x20261208);
		const kinds = ["stone", "gold", "water", "grass", "lava", "obsidian"];

		for (let step = 0; step < 1_200; step += 1) {
			const pick = rand();
			let op: Record<string, unknown>;
			if (pick < 0.82) {
				const x = Math.floor(rand() * 24);
				const y = Math.floor(rand() * 24);
				const id =
					step % 25 === 0 ? `block:🌱:${x}:${y}` : `cell:${String(x).padStart(2, "0")}:${String(y).padStart(2, "0")}`;
				op = {
					action: "placeBlock",
					id,
					kind: kinds[Math.floor(rand() * kinds.length)] as string,
					x: step % 17 === 0 ? -0 : x,
					y,
				};
			} else if (pick < 0.94) {
				const count = 2 + Math.floor(rand() * 5);
				op = {
					action: "applicationBatch",
					batch: {
						version: 1,
						entries: Array.from({ length: count }, (_, idx) => {
							const x = Math.floor(rand() * 24);
							const y = Math.floor(rand() * 24);
							return {
								logicalTime: idx + 1,
								operation: {
									action: "placeBlock",
									id: `cell:${String(x).padStart(2, "0")}:${String(y).padStart(2, "0")}`,
									kind: kinds[Math.floor(rand() * kinds.length)] as string,
									x,
									y,
								},
							};
						}),
					},
				};
			} else if (pick < 0.98) {
				op = { action: "causalJoin" };
			} else {
				op = {
					action: "commit-outcome-v1",
					proof: {
						action: "commit-outcome-v1",
						approvals: [
							{ signer: WRITER_AUTHOR, signature: new Uint8Array(64).fill((step + 1) & 0xff) },
							{ signer: CREATOR_AUTHOR, signature: new Uint8Array(64).fill((step + 2) & 0xff) },
						],
						clientOperationId: `outcome-${step}`,
						exactCanonicalIntentBytes: Uint8Array.of(1, 2, step & 0xff),
						exactCanonicalPayloadBytes: Uint8Array.of(9, 8, (step + 3) & 0xff),
					},
				};
			}

			const prevChunks = s3.blockChunks;
			const r2 = v2Kernel.apply(s2, op, CREATOR_AUTHOR);
			const r3 = v3Kernel.apply(s3, op, CREATOR_AUTHOR);
			s2 = r2.state;
			s3 = r3.state;
			// Codex Pass-2 P2: output parity across all operations including commit-outcome-v1 Uint8Array fields
			expect(r3.output).toEqual(r2.output);

			// Verify structural sharing on single-block placeBlock when chunk count stays constant
			if (op.action === "placeBlock" && prevChunks.length > 4 && prevChunks.length === s3.blockChunks.length) {
				let changedChunks = 0;
				for (let c = 0; c < prevChunks.length; c += 1) {
					if (prevChunks[c] !== s3.blockChunks[c]) changedChunks += 1;
				}
				expect(changedChunks).toBeLessThanOrEqual(1);
			}

			if (step % 40 === 0 || step === 1_199) {
				assertChunkInvariants(s3);
				expect(materializeZoneBlocks(s3)).toEqual(s2.blocks);
				expect(zoneStateV3ToV2(s3)).toEqual(s2);
				expect(encodeZoneStateV3Canonical(s3)).toEqual(encodeCanonical(s3));
			}
		}

		// Round-trip v2 -> v3 -> v2 conversion preserves full state
		const converted = zoneStateV2ToV3(s2);
		assertChunkInvariants(converted);
		expect(zoneStateV3ToV2(converted)).toEqual(s2);
		expect(encodeZoneStateV3Canonical(converted)).toEqual(encodeCanonical(converted));
	});

	it("adopts cleanly under ecmascript-2024-sync-shared-state-v1 and copies O(1) nodes per placeBlock on a 576-block board", () => {
		const v3Kernel = createChunkedZoneStateKernel(CREATOR_AUTHOR, CREATOR_PEER);
		let state = v3Kernel.emptyState();
		// Fill all 24x24 = 576 cells
		for (let y = 0; y < 24; y += 1) {
			for (let x = 0; x < 24; x += 1) {
				state = v3Kernel.apply(
					state,
					{
						action: "placeBlock",
						id: `cell:${String(x).padStart(2, "0")}:${String(y).padStart(2, "0")}`,
						kind: "stone",
						x,
						y,
					},
					CREATOR_AUTHOR
				).state;
			}
		}
		expect(materializeZoneBlocks(state)).toHaveLength(576);
		expect(encodeZoneStateV3Canonical(state)).toEqual(encodeCanonical(state));

		// Initial adoption under shared-state runtime profile
		const initialAdopted = adoptSharedState(state);
		expect(initialAdopted).toBeDefined();
		const adoptedState = required(initialAdopted, "initial state adoption").state as ZoneStateV3;

		// Apply 1 single block update on the adopted 576-block state through the pure blueprint reducer
		const nextResult = v3Kernel.blueprint.reducers.placeBlock({
			state: adoptedState,
			operation: { action: "placeBlock", id: "cell:12:12", kind: "gold", x: 12, y: 12 },
			executionContext: { author: CREATOR_AUTHOR },
		}) as { state: ZoneStateV3 };

		const incrementalAdopted = adoptSharedState(nextResult.state);
		expect(incrementalAdopted).toBeDefined();
		// Only root state + outer blockChunks array + 1 dirty chunk + 1 new block = 4 nodes copied (vs 576+!)
		expect(required(incrementalAdopted, "incremental state adoption").copied).toBeLessThanOrEqual(6);
	});

	it("never caches canonical bytes for shallowly-frozen unbranded caller states containing mutable entries (Codex P1)", () => {
		const mutableBlock = { id: "cell:00:00", kind: "stone", x: 0, y: 0 };
		const mutableRosterEntry = { author: CREATOR_AUTHOR, peerId: CREATOR_PEER, order: 0 };
		const shallowChunk = Object.freeze([mutableBlock]);
		const shallowState = Object.freeze({
			version: 3 as const,
			creatorAuthor: CREATOR_AUTHOR,
			creatorPeerId: CREATOR_PEER,
			blockChunks: Object.freeze([shallowChunk]),
			outcomes: Object.freeze([]),
			roster: Object.freeze([mutableRosterEntry]),
		});
		const firstBytes = encodeZoneStateV3Canonical(shallowState);
		expect(firstBytes).toEqual(encodeCanonical(shallowState));

		// Mutate inner block and roster entry in place — unbranded state must NEVER serve stale cached bytes!
		mutableBlock.kind = "obsidian";
		mutableBlock.x = 19;
		mutableRosterEntry.peerId = "12D3KooWmutated";
		const secondBytes = encodeZoneStateV3Canonical(shallowState);
		expect(secondBytes).toEqual(encodeCanonical(shallowState));
		expect(secondBytes).not.toEqual(firstBytes);

		// Codex Pass-4 P2: zoneStateV2ToV3 must validate nested primitive fields before branding deeply immutable
		expect(() =>
			zoneStateV2ToV3({
				version: 2,
				creatorAuthor: CREATOR_AUTHOR,
				creatorPeerId: CREATOR_PEER,
				blocks: [{ id: "cell:00:00", kind: { mutable: true }, x: 0, y: 0 }],
				outcomes: [],
				roster: [],
			} as unknown as ZoneState)
		).toThrow(TypeError);
	});

	it("rejects blocks with empty roster on captureState(state, false) even after captureState(state, true) (Codex Pass-2 P1)", () => {
		const v3Kernel = createChunkedZoneStateKernel(CREATOR_AUTHOR, CREATOR_PEER);
		const unrostered = v3Kernel.apply(
			v3Kernel.emptyState(),
			{ action: "placeBlock", id: "cell:00:00", kind: "stone", x: 0, y: 0 },
			CREATOR_AUTHOR
		).state;
		// Allowed when allowUninstalledRoster = true
		expect(v3Kernel.captureState(unrostered, true)).toBe(unrostered);
		// Must be rejected when allowUninstalledRoster = false (default)
		expect(() => v3Kernel.captureState(unrostered, false)).toThrow(TypeError);
		expect(() => v3Kernel.captureState(unrostered)).toThrow(TypeError);
		// Even a freshly reconstructed object reusing unrostered.roster must be rejected
		expect(() =>
			v3Kernel.captureState(
				{
					version: 3,
					creatorAuthor: CREATOR_AUTHOR,
					creatorPeerId: CREATOR_PEER,
					blockChunks: unrostered.blockChunks,
					outcomes: unrostered.outcomes,
					roster: unrostered.roster,
				},
				false
			)
		).toThrow(TypeError);
	});

	it("builds v3-zone.v3 cleanly through the deterministic blueprint toolchain and executes on the shared-state runtime (Codex Pass-2 P2)", async () => {
		const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join, resolve } = await import("node:path");
		const { buildBlueprint } = await import("../packages/blueprint-toolchain/src/index.js");
		const { prepareBlueprintAdmission, prepareBlueprintRuntime } = await import("@ts-drp/protocol-v3");
		const { applyPreparedBlueprintOperationShared } = await import("@ts-drp/protocol-v3/blueprint-application");

		const sourcePath = resolve(import.meta.dirname, "../examples/grid/src/zone-state-v3-artifact.mts");
		const source = readFileSync(sourcePath, "utf8");
		const markerIndex = source.indexOf("\nexport const blueprint =");
		expect(markerIndex).toBeGreaterThan(0);
		const authoringSource = restoreCallLayout(source.slice(0, markerIndex) + "\n");

		const v2ManifestText = readFileSync(
			resolve(import.meta.dirname, "../examples/grid/blueprint/blueprint.json"),
			"utf8"
		);
		// Preserve exact raw JSON tokens (including `-0` witness and trailing LF) while switching to v3-zone.v3 shared-state.
		const v3ManifestText = v2ManifestText
			.replace('"artifactId": "v3-zone.v2"', '"artifactId": "v3-zone.v3"')
			.replace(
				'"runtimeProfile": "ecmascript-2024-sync-v1"',
				'"runtimeProfile": "ecmascript-2024-sync-shared-state-v1"'
			)
			.replace('"corpusVersion": "v3-zone-signed-creator-v2"', '"corpusVersion": "v3-zone-chunked-shared-v3"')
			.replace(
				'"initialState": {\n\t\t\t"version": 2,\n\t\t\t"creatorAuthor": "1111111111111111111111111111111111111111111111111111111111111111",\n\t\t\t"creatorPeerId": "peer:creator",\n\t\t\t"blocks": [],',
				'"initialState": {\n\t\t\t"version": 3,\n\t\t\t"creatorAuthor": "1111111111111111111111111111111111111111111111111111111111111111",\n\t\t\t"creatorPeerId": "peer:creator",\n\t\t\t"blockChunks": [],'
			);
		const dir = mkdtempSync(join(tmpdir(), "v3-zone-v3-toolchain-"));
		const srcDir = join(dir, "src");
		const outDir = join(dir, "out");
		try {
			const { mkdirSync } = await import("node:fs");
			mkdirSync(srcDir);
			writeFileSync(join(srcDir, "blueprint.json"), v3ManifestText);
			writeFileSync(join(srcDir, "blueprint.ts"), authoringSource);
			await buildBlueprint(srcDir, outDir);
			const pkgBytes = readFileSync(join(outDir, "package.bin"));
			const artBytes = readFileSync(join(outDir, "artifact.mjs"));
			// Pin the complete original JS, including the toolchain-generated export table.
			expect(createHash("sha256").update(artBytes).digest("hex")).toBe(
				"0e9b54395140cf2ec83c45c377d45d0459da9b99b67be3b0a262d6fd795cf8d7"
			);
			expect(artBytes.toString("utf8")).not.toMatch(/\/\*|\/\//u);
			expectMatchingArtifact(sourcePath, artBytes);
			const blueprintDigest = Buffer.from(hashDomain("ts-drp/blueprint-admission/v3", pkgBytes)).toString("hex");
			const runtime = await prepareBlueprintRuntime({
				preparedBlueprintAdmission: prepareBlueprintAdmission({
					canonicalBlueprintPackageBytes: pkgBytes,
					expectedBlueprintDigest: blueprintDigest,
				}),
				canonicalBlueprintPackageBytes: pkgBytes,
				expectedBlueprintDigest: blueprintDigest,
				exactArtifactBytes: artBytes,
			});
			const operation = { action: "placeBlock", id: "cell:01:02", kind: "gold", x: 1, y: 2 };
			const res = applyPreparedBlueprintOperationShared({
				executionContext: { author: CREATOR_AUTHOR },
				expectedBlueprintDigest: blueprintDigest,
				operation,
				preparedBlueprintRuntime: runtime,
				state: emptyZoneStateV3(CREATOR_AUTHOR, CREATOR_PEER),
			});
			const live = createChunkedZoneStateKernel(CREATOR_AUTHOR, CREATOR_PEER);
			const applied = live.apply(live.emptyState(), operation, CREATOR_AUTHOR);
			expect(applied.state).toEqual(res.state);
			expect(applied.output).toEqual(res.output);
			expect(materializeZoneBlocks(res.state as ZoneStateV3)).toEqual([{ id: "cell:01:02", kind: "gold", x: 1, y: 2 }]);
		} finally {
			rmSync(dir, { force: true, recursive: true });
		}
	});

	it("preserves exact source chunk boundaries during v3 inherited migration and rejects malformed hex on v3->v2 conversion (Codex Pass-5 P1 & P2)", () => {
		const v3Kernel = createChunkedZoneStateKernel(CREATOR_AUTHOR, CREATOR_PEER);
		// Build source state by inserting 18 blocks in DESCENDING ID order -> chunk sizes [9, 9]
		let source = v3Kernel.emptyState();
		for (let i = 17; i >= 0; i -= 1) {
			source = v3Kernel.apply(
				source,
				{ action: "placeBlock", id: `b:${String(i).padStart(2, "0")}`, kind: "stone", x: i, y: 0 },
				CREATOR_AUTHOR
			).state;
		}
		// Build target state by importing the exact same 18 blocks in ASCENDING ID order -> chunk sizes [8, 10]
		let target = v3Kernel.emptyState();
		for (let i = 0; i < 18; i += 1) {
			target = v3Kernel.apply(
				target,
				{ action: "placeBlock", id: `b:${String(i).padStart(2, "0")}`, kind: "stone", x: i, y: 0 },
				CREATOR_AUTHOR
			).state;
		}
		expect(source.blockChunks.map((c) => c.length)).toEqual([9, 9]);
		expect(target.blockChunks.map((c) => c.length)).toEqual([8, 10]);

		// Apply inherited migrationRecord (version 2) carrying source v3 state: resulting state MUST match source byte-for-byte!
		const migrated = v3Kernel.apply(
			target,
			{
				action: "migrationRecord",
				record: {
					applicationState: source,
					applicationStateDigest: "test",
					archivePolicy: "retain-source",
					authorityKind: "creator-ed25519-registered-vertex-v1",
					kind: "ts-drp-v3-room-migration-record",
					rehearsalNonce: "n1",
					sourceAcceptedOperationCount: 18,
					sourceAcceptedOperationsDigest: "test",
					sourceAnchorDigest: "test",
					sourceBlueprintDigest: "test",
					sourceCreatorAuthor: CREATOR_AUTHOR,
					sourceObjectId: "src",
					targetAclDigest: "test",
					targetAnchorDigest: "test",
					targetBlueprintDigest: "test",
					targetCreatorAuthor: CREATOR_AUTHOR,
					targetEpoch: 0,
					targetImportOperationCount: 18,
					targetImportOperationsDigest: "test",
					targetObjectId: "dst",
					version: 2,
				},
			},
			CREATOR_AUTHOR
		).state;
		expect(migrated.blockChunks.map((c) => c.length)).toEqual([9, 9]);
		expect(encodeZoneStateV3Canonical(migrated)).toEqual(encodeZoneStateV3Canonical(source));

		// Codex Pass-5 P2: zoneStateV3ToV2 must reject odd-length or non-hex outcome fields instead of silently truncating/zeroing!
		expect(() =>
			zoneStateV3ToV2({
				version: 3,
				creatorAuthor: CREATOR_AUTHOR,
				creatorPeerId: CREATOR_PEER,
				blockChunks: [],
				outcomes: [
					{
						action: "commit-outcome-v1",
						proof: {
							action: "commit-outcome-v1",
							approvals: [
								{ signer: CREATOR_AUTHOR, signature: "a".repeat(128) },
								{ signer: WRITER_AUTHOR, signature: "z".repeat(128) },
							],
							clientOperationId: "bad-hex",
							exactCanonicalIntentBytes: "abc",
							exactCanonicalPayloadBytes: "00",
						},
					},
				],
				roster: [],
			})
		).toThrow(TypeError);

		// Codex Pass-6 P2: commit-outcome-v1 operation MUST require binary Uint8Array fields (never accept hex strings directly)
		expect(() =>
			v3Kernel.apply(
				v3Kernel.emptyState(),
				{
					action: "commit-outcome-v1",
					proof: {
						action: "commit-outcome-v1",
						approvals: [
							{ signer: CREATOR_AUTHOR, signature: "aa".repeat(64) },
							{ signer: WRITER_AUTHOR, signature: "bb".repeat(64) },
						],
						clientOperationId: "hex-op-forbidden",
						exactCanonicalIntentBytes: "0102",
						exactCanonicalPayloadBytes: "0304",
					},
				},
				CREATOR_AUTHOR
			)
		).toThrow(TypeError);

		// Codex Pass-8 P2: inherited v3 migration state MUST use hex-only outcome fields (reject binary Uint8Array outcomes in v3 state)
		expect(() =>
			v3Kernel.apply(
				v3Kernel.emptyState(),
				{
					action: "migrationRecord",
					record: {
						applicationState: {
							...v3Kernel.emptyState(),
							outcomes: [
								{
									action: "commit-outcome-v1",
									proof: {
										action: "commit-outcome-v1",
										approvals: [
											{ signer: CREATOR_AUTHOR, signature: new Uint8Array(64).fill(1) },
											{ signer: WRITER_AUTHOR, signature: new Uint8Array(64).fill(2) },
										],
										clientOperationId: "binary-in-v3-state-forbidden",
										exactCanonicalIntentBytes: Uint8Array.of(1, 2),
										exactCanonicalPayloadBytes: Uint8Array.of(3, 4),
									},
								},
							],
						},
						applicationStateDigest: "test",
						archivePolicy: "retain-source",
						authorityKind: "creator-ed25519-registered-vertex-v1",
						kind: "ts-drp-v3-room-migration-record",
						rehearsalNonce: "n2",
						sourceAcceptedOperationCount: 0,
						sourceAcceptedOperationsDigest: "test",
						sourceAnchorDigest: "test",
						sourceBlueprintDigest: "test",
						sourceCreatorAuthor: CREATOR_AUTHOR,
						sourceObjectId: "src",
						targetAclDigest: "test",
						targetAnchorDigest: "test",
						targetBlueprintDigest: "test",
						targetCreatorAuthor: CREATOR_AUTHOR,
						targetEpoch: 0,
						targetImportOperationCount: 0,
						targetImportOperationsDigest: "test",
						targetObjectId: "dst",
						version: 2,
					},
				},
				CREATOR_AUTHOR
			)
		).toThrow(TypeError);
	});
});

// ============================================================================
// 2. Ephemeral Compact Header v4
// ============================================================================
describe("Wave 2 Rank 9 — Ephemeral Compact Header v4", () => {
	const ROOM_A = "room-alpha-v4";
	const ROOM_B = "room-beta-v4";

	function auth(objectId: string, epoch: number, salt = 0): EphemeralAuthorityContextInput {
		const hex = (n: number): string => ((n + epoch * 17 + salt * 31) & 0xff).toString(16).padStart(2, "0").repeat(32);
		return Object.freeze({
			aclDigest: hex(3),
			anchorDigest: hex(5),
			epoch,
			objectId,
		});
	}

	it("matches OpenSSL node:crypto SHA-256 bit-for-bit for computeEphemeralContextTag and isolates room/epoch/anchor/ACL", () => {
		const encoder = new TextEncoder();
		const domain = encoder.encode("ts-drp-ephemeral-context-v4\u0000");
		const hexToBytes = (h: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(h, "hex"));

		for (const [obj, epoch, salt] of [
			[ROOM_A, 0, 0],
			[ROOM_A, 1, 0],
			[ROOM_A, 128, 2],
			[ROOM_B, 0, 0],
			["unicode-room-🚀-日本語", 9007199254740991, 4],
		] as const) {
			const ctx = auth(obj, epoch, salt);
			const got = computeEphemeralContextTag(ctx);
			const objBytes = encoder.encode(obj);
			const preimage = new Uint8Array(domain.byteLength + 4 + objBytes.byteLength + 8 + 64);
			const view = new DataView(preimage.buffer);
			let off = 0;
			preimage.set(domain, off);
			off += domain.byteLength;
			view.setUint32(off, objBytes.byteLength, false);
			off += 4;
			preimage.set(objBytes, off);
			off += objBytes.byteLength;
			view.setUint32(off, Math.floor(epoch / 0x1_0000_0000), false);
			view.setUint32(off + 4, epoch >>> 0, false);
			off += 8;
			preimage.set(hexToBytes(ctx.anchorDigest), off);
			preimage.set(hexToBytes(ctx.aclDigest), off + 32);
			const expected = new Uint8Array(createHash("sha256").update(preimage).digest());
			expect(got).toEqual(expected);
		}

		// Same epoch/anchor/ACL in Room A vs Room B MUST produce distinct contextTags
		const a0 = auth(ROOM_A, 0, 0);
		const b0 = { ...a0, objectId: ROOM_B };
		expect(computeEphemeralContextTag(a0)).not.toEqual(computeEphemeralContextTag(b0));
		// Codex Pass-9 P2: reject unpaired UTF-16 surrogates in objectId to prevent U+FFFD tag collisions
		expect(() => computeEphemeralContextTag({ ...a0, objectId: "room-\uD800" })).toThrow(TypeError);
		expect(() => computeEphemeralContextTag({ ...a0, objectId: "room-\uDC00" })).toThrow(TypeError);
	});

	it("shrinks 32 B pose frame from 125 B (v2) to exact 73 B (v4) and supports dual-mode v3/v4 + rollover continuity", async () => {
		expect(EPHEMERAL_COMPACT_WIRE_VERSION).toBe(4);
		const writers = (epoch: number): Set<string> =>
			new Set(epoch === 0 ? ["author-c", "author-a", "author-x"] : ["author-c", "author-a"]);
		const roster = new Map([
			["peer-c", "author-c"],
			["peer-a", "author-a"],
			["peer-x", "author-x"],
		]);

		const sentFrames: { from: string; to: string; bytes: Uint8Array }[] = [];
		const listeners = new Map<string, (ingress: EphemeralIngress) => void>();
		const authorities = new Map<string, EphemeralAuthorityContextInput>([
			["peer-c", auth(ROOM_A, 0)],
			["peer-a", auth(ROOM_A, 0)],
			["peer-x", auth(ROOM_A, 0)],
		]);
		const delivered = new Map<string, DeliveredEphemeralFrame[]>([
			["peer-c", []],
			["peer-a", []],
			["peer-x", []],
		]);

		function makePeer(peerId: string, wireVersion?: 3 | 4): EphemeralChannel {
			const ch = createEphemeralChannel(
				{
					authorForPeer: (p: string) => roster.get(p),
					authorizedPeers: () => {
						const cur = lookup(authorities, peerId);
						return [...roster.keys()].filter((p) => p !== peerId && writers(cur.epoch).has(lookup(roster, p))).sort();
					},
					currentAuthority: () => authorities.get(peerId),
					isAuthorized: (s: string) => {
						const cur = lookup(authorities, peerId);
						const a = roster.get(s);
						return a !== undefined && writers(cur.epoch).has(a);
					},
					isCurrentWriter: (a: string) => writers(lookup(authorities, peerId).epoch).has(a),
					localPeerId: peerId,
					maxEnvelopeBytes: () => 1_200,
					onMessage: (cb: (ingress: EphemeralIngress) => void) => {
						listeners.set(peerId, cb);
						return (): boolean => listeners.delete(peerId);
					},
					onPeerDisconnect: () => (): undefined => undefined,
					send: (input: { bytes: Uint8Array; recipients: "all" | readonly string[] }) => {
						const cur = lookup(authorities, peerId);
						const targets =
							input.recipients === "all"
								? [...roster.keys()].filter((p) => p !== peerId && writers(cur.epoch).has(lookup(roster, p)))
								: [...input.recipients];
						for (const to of targets) {
							const copy = input.bytes.slice();
							sentFrames.push({ from: peerId, to, bytes: copy });
							listeners.get(to)?.({ bytes: copy.slice(), sender: peerId });
						}
						return Promise.resolve(targets.length > 0);
					},
				} as Parameters<typeof createEphemeralChannel>[0],
				{
					maxMessageBytes: 512,
					maxSequencedKeys: 8,
					maxSequencedSenders: 8,
					...(wireVersion === undefined ? {} : { wireVersion }),
				}
			);
			ch.subscribe((f) => lookup(delivered, peerId).push(f));
			return ch;
		}

		// Peer C opts into compact v4; Peer A stays on legacy default v3 -> dual-mode interoperability!
		const chC = makePeer("peer-c", 4);
		const chA = makePeer("peer-a"); // default wireVersion: 3
		const chX = makePeer("peer-x", 4);

		try {
			const pose32 = new Uint8Array(32).fill(0x5a);
			// 1. Steady-state v4 sequenced pose frame = EXACTLY 73 bytes!
			expect(await chC.publish({ class: "unreliable-sequenced", key: "pose", payload: pose32 })).toBe(true);
			const v4PoseFrame = required(
				sentFrames.find((f) => f.from === "peer-c" && f.to === "peer-a"),
				"peer-c to peer-a pose"
			).bytes;
			expect(v4PoseFrame[0]).toBe(4);
			expect(v4PoseFrame.byteLength).toBe(73);
			expect(inspectEphemeralDeliveryClass(v4PoseFrame)).toBe("unreliable-sequenced");

			// Legacy v3 receiver (Peer A) seamlessly decoded Peer C's v4 frame!
			const peerAFrames = lookup(delivered, "peer-a");
			expect(peerAFrames).toHaveLength(1);
			const firstPose = required(peerAFrames.at(0), "peer-a pose");
			expect(firstPose.key).toBe("pose");
			expect(firstPose.payload).toEqual(pose32);

			// 2. Peer A (default v3) sends same 32 B pose -> 125 B wire frame; Peer C (v4) decodes it seamlessly!
			expect(await chA.publish({ class: "unreliable-sequenced", key: "pose", payload: pose32 })).toBe(true);
			const v2PoseFrame = required(
				sentFrames.find((f) => f.from === "peer-a" && f.to === "peer-c"),
				"peer-a to peer-c pose"
			).bytes;
			expect(v2PoseFrame[0]).toBe(2);
			expect(v2PoseFrame.byteLength).toBe(125);
			expect(lookup(delivered, "peer-c").some((f) => f.sender === "peer-a" && f.key === "pose")).toBe(true);

			// 3. Unordered 32 B v4 frame = 67 bytes (vs 121 B in v2)
			expect(await chC.publish({ class: "unreliable-unordered", key: null, payload: pose32 })).toBe(true);
			const v4Unordered = required(sentFrames.at(-1), "unordered frame").bytes;
			expect(v4Unordered.byteLength).toBe(67);
			expect(inspectEphemeralDeliveryClass(v4Unordered)).toBe("unreliable-unordered");

			// 4. Epoch rollover continuity: Creator C advances to epoch 1 (removing peer-x); Peer A still on epoch 0.
			authorities.set("peer-c", auth(ROOM_A, 1));
			const beforeCountA = peerAFrames.length;
			expect(await chC.publish({ class: "unreliable-sequenced", key: "pose", payload: pose32 })).toBe(true);
			const rolloverV4Frame = required(
				sentFrames.findLast((f) => f.from === "peer-c" && f.to === "peer-a"),
				"latest peer-c to peer-a frame"
			).bytes;
			// Rollover v4 frame carries 32 B prevContextTag -> 105 B (vs 189 B in v3!)
			expect(rolloverV4Frame.byteLength).toBe(105);
			expect(inspectEphemeralDeliveryClass(rolloverV4Frame)).toBe("unreliable-sequenced");
			expect(peerAFrames.length).toBe(beforeCountA + 1);

			// Removed sender peer-x sends an epoch-0 v4 frame to peer-c (now at epoch 1) -> MUST be refused!
			const xBefore = chC.stats().unauthorized;
			expect(await chX.publish({ class: "unreliable-sequenced", key: "pose", payload: pose32 })).toBe(true);
			expect(chC.stats().unauthorized).toBeGreaterThan(xBefore);

			// 5. Cross-room contextTag isolation: forge a valid Room B v4 frame with same epoch/anchor/ACL and inject into Room A peer!
			const roomBTag = computeEphemeralContextTag({ ...lookup(authorities, "peer-a"), objectId: ROOM_B });
			const crossRoomFrame = v4PoseFrame.slice();
			crossRoomFrame.set(roomBTag, 2);
			const mismatchBefore = chA.stats().authorityMismatch;
			lookup(listeners, "peer-a")({ bytes: crossRoomFrame, sender: "peer-c" });
			expect(chA.stats().authorityMismatch).toBe(mismatchBefore + 1);

			// 6. Stale replay rejection on v4
			const staleBefore = chA.stats().stale;
			lookup(listeners, "peer-a")({ bytes: v4PoseFrame.slice(), sender: "peer-c" });
			expect(chA.stats().stale).toBe(staleBefore + 1);

			// 7. Oversized elided payload rejection on v4 (> maxMessageBytes = 512)
			const overBefore = chA.stats().overLimit;
			const oversized = new Uint8Array(600);
			oversized.set(v4PoseFrame, 0);
			lookup(listeners, "peer-a")({ bytes: oversized, sender: "peer-c" });
			expect(chA.stats().overLimit).toBe(overBefore + 1);

			// 8. After Peer A installs epoch 1 and Peer C observes Peer A on epoch 1, Peer C drops prevContextTag back to 73 B!
			authorities.set("peer-a", auth(ROOM_A, 1));
			expect(await chA.publish({ class: "unreliable-sequenced", key: "pose", payload: pose32 })).toBe(true);
			expect(await chC.publish({ class: "unreliable-sequenced", key: "pose", payload: pose32 })).toBe(true);
			const steadyAgain = required(
				sentFrames.findLast((f) => f.from === "peer-c" && f.to === "peer-a"),
				"latest peer-c to peer-a frame"
			).bytes;
			expect(steadyAgain.byteLength).toBe(73);
		} finally {
			chC.close();
			chA.close();
			chX.close();
		}
	});

	it("inspectEphemeralDeliveryClass rejects every malformed compact v4 header without throwing", () => {
		const tag = computeEphemeralContextTag(auth(ROOM_A, 1));
		// Build a valid minimal v4 sequenced frame: ver=4, flags=0x02, tag(32), epoch=1, seq=1, keyLen=1, 'a', payload=[9]
		const valid = new Uint8Array(39);
		valid[0] = 4;
		valid[1] = 2;
		valid.set(tag, 2);
		valid[34] = 1; // epoch
		valid[35] = 1; // seq
		valid[36] = 1; // keyLen
		valid[37] = 0x61; // 'a'
		valid[38] = 9;
		expect(inspectEphemeralDeliveryClass(valid)).toBe("unreliable-sequenced");

		// Reserved flag bit set
		const badFlags = valid.slice();
		badFlags[1] = 0x08 | 2;
		expect(inspectEphemeralDeliveryClass(badFlags)).toBeUndefined();

		// Class code 0
		const badClass = valid.slice();
		badClass[1] = 0x00;
		expect(inspectEphemeralDeliveryClass(badClass)).toBeUndefined();

		// hasPrev=true with epoch=0
		const prevEpoch0 = new Uint8Array(71);
		prevEpoch0[0] = 4;
		prevEpoch0[1] = 0x04 | 1;
		prevEpoch0.set(tag, 2);
		prevEpoch0.set(tag, 34);
		prevEpoch0[66] = 0; // epoch=0 invalid with hasPrev
		expect(inspectEphemeralDeliveryClass(prevEpoch0)).toBeUndefined();

		// Non-canonical overlong LEB128 epoch: [0x81, 0x00]
		const overlongEpoch = new Uint8Array(40);
		overlongEpoch[0] = 4;
		overlongEpoch[1] = 1;
		overlongEpoch.set(tag, 2);
		overlongEpoch[34] = 0x81;
		overlongEpoch[35] = 0x00;
		expect(inspectEphemeralDeliveryClass(overlongEpoch)).toBeUndefined();

		// Sequenced with seq=0
		const seq0 = valid.slice();
		seq0[35] = 0;
		expect(inspectEphemeralDeliveryClass(seq0)).toBeUndefined();

		// Sequenced with keyLen=0
		const keyLen0 = valid.slice();
		keyLen0[36] = 0;
		expect(inspectEphemeralDeliveryClass(keyLen0)).toBeUndefined();

		// Sequenced with keyLen=129 (> KEY_BYTES_LIMIT)
		const keyLen129 = new Uint8Array(37 + 129);
		keyLen129[0] = 4;
		keyLen129[1] = 2;
		keyLen129.set(tag, 2);
		keyLen129[34] = 1;
		keyLen129[35] = 1;
		keyLen129[36] = 129;
		expect(inspectEphemeralDeliveryClass(keyLen129)).toBeUndefined();

		// Truncated header (< 35 bytes)
		expect(inspectEphemeralDeliveryClass(valid.subarray(0, 34))).toBeUndefined();

		// Leading U+FEFF BOM key
		const bomBytes = new TextEncoder().encode("\uFEFFx");
		const bomFrame = new Uint8Array(37 + bomBytes.byteLength);
		bomFrame[0] = 4;
		bomFrame[1] = 2;
		bomFrame.set(tag, 2);
		bomFrame[34] = 1;
		bomFrame[35] = 1;
		bomFrame[36] = bomBytes.byteLength;
		bomFrame.set(bomBytes, 37);
		expect(inspectEphemeralDeliveryClass(bomFrame)).toBeUndefined();
	});

	it("validates wireVersion option strictly in createEphemeralChannel and NodeEphemeralAdapter", async () => {
		const dummyPort: EphemeralTransportPort = {
			localPeerId: "peer-a",
			authorizedPeers: (): never[] => [],
			isAuthorized: (): boolean => false,
			maxEnvelopeBytes: (): number => 1200,
			onMessage: () => (): undefined => undefined,
			send: (): Promise<boolean> => Promise.resolve(false),
		};
		expect(() =>
			createEphemeralChannel(dummyPort, {
				maxMessageBytes: 512,
				maxSequencedKeys: 8,
				maxSequencedSenders: 8,
				wireVersion: 5 as unknown as 4,
			})
		).toThrow(TypeError);

		const { NodeEphemeralAdapter } = await import("../packages/node/dist/src/ephemeral.js");
		const fakeNetwork = {
			peerId: "peer-local",
			getAllPeers: () => [],
			getGroupPeers: () => [],
			subscribe: () => undefined,
			unsubscribe: () => undefined,
			gossipTopicFor: () => undefined,
			sendMessage: () => Promise.resolve(),
		} as unknown as ConstructorParameters<typeof NodeEphemeralAdapter>[0];
		const adapter = new NodeEphemeralAdapter(fakeNetwork, null);
		const provider = {
			authorForPeer: (): string => "author-local",
			currentAuthority: (): EphemeralAuthorityContextInput => auth(ROOM_A, 0),
			isCurrentWriter: (): boolean => true,
		};
		try {
			const ch4 = adapter.openAuthorized(ROOM_A, provider, {
				maxMessageBytes: 512,
				maxSequencedKeys: 8,
				maxSequencedSenders: 8,
				wireVersion: 4,
			});
			// Reopening with identical wireVersion: 4 returns the same channel
			expect(
				adapter.openAuthorized(ROOM_A, provider, {
					maxMessageBytes: 512,
					maxSequencedKeys: 8,
					maxSequencedSenders: 8,
					wireVersion: 4,
				})
			).toBe(ch4);
			// Reopening with mismatched wireVersion (default 3 vs active 4) throws
			expect(() =>
				adapter.openAuthorized(ROOM_A, provider, {
					maxMessageBytes: 512,
					maxSequencedKeys: 8,
					maxSequencedSenders: 8,
				})
			).toThrow("ephemeral channel options differ from the active object channel");
			// Invalid wireVersion throws TypeError
			expect(() =>
				adapter.openAuthorized(ROOM_B, provider, {
					maxMessageBytes: 512,
					maxSequencedKeys: 8,
					maxSequencedSenders: 8,
					wireVersion: 2 as unknown as 4,
				})
			).toThrow(TypeError);
		} finally {
			adapter.closeAll();
		}

		// Codex Pass-2 P2: createV3RoomEphemeralManager must preserve wireVersion across bind/rebind
		const { createV3RoomEphemeralManager } = await import("../examples/v3-room/src/ephemeral.js");
		const observedOptions: unknown[] = [];
		const manager = createV3RoomEphemeralManager({
			options: {
				maxMessageBytes: 512,
				maxSequencedKeys: 8,
				maxSequencedSenders: 8,
				wireVersion: 4,
			},
		});
		const fakeChannel: EphemeralChannel = {
			authorizedPeers: (): never[] => [],
			close: (): undefined => undefined,
			publish: (): Promise<boolean> => Promise.resolve(true),
			publishTo: (): Promise<boolean> => Promise.resolve(true),
			resetReliable: (): Promise<void> => Promise.resolve(),
			restartUnreliable: (): Promise<void> => Promise.resolve(),
			stats: () => ({
				authorityMismatch: 0,
				delivered: 0,
				dropped: 0,
				localSequencedKeys: 0,
				malformed: 0,
				overLimit: 0,
				published: 0,
				rateLimited: 0,
				received: 0,
				remoteSequencedKeys: 0,
				sequencedKeys: 0,
				sequencedSenders: 0,
				stale: 0,
				subscriberFailures: 0,
				unauthorized: 0,
				writerBuckets: 0,
			}),
			subscribe: () => (): undefined => undefined,
		};
		manager.openEphemeralChannel({
			openEphemeral: (opts) => {
				observedOptions.push(opts);
				return fakeChannel;
			},
		});
		expect(observedOptions).toHaveLength(1);
		expect((observedOptions[0] as { wireVersion?: number }).wireVersion).toBe(4);
		manager.close();
	});
});

// ============================================================================
// 3. StructStore Flat-Slab CausalityIndex & CSR topologicalOrder
// ============================================================================
describe("Wave 2 Rank 9 — Flat-slab CausalityIndex & CSR topologicalOrder differential fuzzing", () => {
	function referenceTopologicalOrder(vertices: ReadonlyMap<string, EpochVertex>): string[] {
		const indegree = new Map<string, number>();
		const children = new Map<string, string[]>();
		for (const hash of vertices.keys()) children.set(hash, []);
		for (const [hash, v] of vertices) {
			indegree.set(hash, v.dependencies.length);
			for (const d of v.dependencies) lookup(children, d).push(hash);
		}
		const ready = [...indegree.entries()].filter(([, deg]) => deg === 0).map(([h]) => h);
		const order: string[] = [];
		while (ready.length > 0) {
			ready.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
			const hash = required(ready.shift(), "ready vertex");
			order.push(hash);
			for (const c of lookup(children, hash)) {
				const next = lookup(indegree, c) - 1;
				indegree.set(c, next);
				if (next === 0) ready.push(c);
			}
		}
		return order;
	}

	function referenceAncestors(
		vertices: ReadonlyMap<string, EpochVertex>,
		order: readonly string[]
	): Map<string, Set<string>> {
		const anc = new Map<string, Set<string>>();
		for (const hash of order) {
			const set = new Set<string>();
			for (const dep of lookup(vertices, hash).dependencies) {
				set.add(dep);
				for (const a of lookup(anc, dep)) set.add(a);
			}
			anc.set(hash, set);
		}
		return anc;
	}

	function generateRandomAntichainDag(
		seed: number,
		writerCount: number,
		vertexCount: number
	): {
		anchorHash: string;
		vertices: Map<string, EpochVertex>;
		allHashes: string[];
		maxConcurrentWidth: number;
		mergeCount: number;
	} {
		const rand = prng(seed);
		const anchorHash = sha256Hex(`dag:${seed}:anchor`);
		const vertices = new Map<string, EpochVertex>();
		const anchor: EpochVertex = {
			dependencies: [],
			epoch: 1,
			hash: anchorHash,
			kind: "drp-epoch-anchor",
			objectId: "fuzz-dag",
		};
		vertices.set(anchorHash, anchor);
		const anc = new Map<string, Set<string>>([[anchorHash, new Set()]]);
		const allHashes = [anchorHash];
		let maxConcurrentWidth = 1;
		let mergeCount = 0;

		const isRelated = (a: string, b: string): boolean => a === b || lookup(anc, b).has(a) || lookup(anc, a).has(b);

		for (let i = 1; i < vertexCount; i += 1) {
			const hash = sha256Hex(`dag:${seed}:v:${i}:w:${i % writerCount}`);
			// Pick 1..min(4, writerCount) genuinely branching pairwise-unrelated parents from all existing vertices
			// (allowing multiple concurrent children of anchor/earlier vertices so tips fan out and diamonds merge!).
			const targetParents = 1 + Math.floor(rand() * Math.min(4, Math.max(1, writerCount)));
			const chosen: string[] = [];
			// First parent: either anchor (to fork new concurrent branches) or a random existing vertex
			const firstIdx = i <= Math.min(writerCount, 6) && rand() < 0.65 ? 0 : Math.floor(rand() * allHashes.length);
			chosen.push(allHashes[firstIdx]);
			for (let attempt = 0; attempt < 16 && chosen.length < targetParents; attempt += 1) {
				const cand = allHashes[Math.floor(rand() * allHashes.length)];
				if (chosen.every((existing) => !isRelated(existing, cand))) {
					chosen.push(cand);
				}
			}
			if (chosen.length > 1) mergeCount += 1;
			const v: EpochVertex = {
				anchor: anchorHash,
				dependencies: chosen,
				epoch: 1,
				hash,
				kind: "drp-vertex",
				objectId: "fuzz-dag",
				operation: { conflictKey: `k:${i % 5}`, value: i },
			};
			vertices.set(hash, v);
			const myAnc = new Set<string>();
			for (const d of chosen) {
				myAnc.add(d);
				for (const a of lookup(anc, d)) myAnc.add(a);
			}
			anc.set(hash, myAnc);
			allHashes.push(hash);
			// Track concurrency width via count of vertices unrelated to the latest vertex
			let concurrent = 1;
			for (let j = 1; j < allHashes.length - 1; j += 1) {
				if (!isRelated(allHashes[j], hash)) concurrent += 1;
			}
			if (concurrent > maxConcurrentWidth) maxConcurrentWidth = concurrent;
		}
		// Shuffle insertion order into Map to stress determinism!
		const entries = [...vertices.entries()];
		for (let i = entries.length - 1; i > 0; i -= 1) {
			const j = Math.floor(rand() * (i + 1));
			[entries[i], entries[j]] = [entries[j], entries[i]];
		}
		return { anchorHash, vertices: new Map(entries), allHashes, maxConcurrentWidth, mergeCount };
	}

	it("produces 100% bit-identical topologicalOrder, ancestry matrix, tips, and linearizeEpoch across 500 random branching multi-author DAGs", () => {
		let totalMerges = 0;
		let peakConcurrency = 0;
		for (let seed = 1; seed <= 500; seed += 1) {
			const writers = 1 + (seed % 64);
			const size = 4 + (seed % 40);
			const { anchorHash, vertices, maxConcurrentWidth, mergeCount } = generateRandomAntichainDag(seed, writers, size);
			totalMerges += mergeCount;
			if (maxConcurrentWidth > peakConcurrency) peakConcurrency = maxConcurrentWidth;

			const expectedOrder = referenceTopologicalOrder(vertices);
			const gotOrder = topologicalOrder(vertices, anchorHash);
			expect(gotOrder).toEqual(expectedOrder);

			const expectedAnc = referenceAncestors(vertices, expectedOrder);
			const index = new CausalityIndex(vertices, gotOrder);
			expect(index.size).toBe(vertices.size);

			// Also verify incremental append produces identical ancestry across word boundaries!
			const inc = new CausalityIndex(new Map([[anchorHash, lookup(vertices, anchorHash)]]));
			for (let i = 1; i < gotOrder.length; i += 1) {
				const h = gotOrder[i];
				inc.append(h, lookup(vertices, h));
			}
			expect(inc.tips()).toEqual(index.tips());

			// Compare every cell of both ancestry matrices, one complete row per assertion.
			for (const desc of gotOrder) {
				const truth = expectedAnc.get(desc);
				if (!truth) throw new Error(`Missing reference ancestry for seed ${seed}, vertex ${desc}`);
				const expected = gotOrder.map((cand) => truth.has(cand));
				expect(
					gotOrder.map((cand) => index.isAncestor(cand, desc)),
					`bulk ancestry for seed ${seed}, vertex ${desc}`
				).toStrictEqual(expected);
				expect(
					gotOrder.map((cand) => inc.isAncestor(cand, desc)),
					`incremental ancestry for seed ${seed}, vertex ${desc}`
				).toStrictEqual(expected);
			}

			// Verify linearizeEpoch in none, pair, and multiple modes
			if (seed <= 40) {
				const linNone = linearizeEpoch({ anchorHash, mode: "none", vertices });
				expect(linNone.map((v) => v.hash)).toEqual(expectedOrder.slice(1));

				const linPair = linearizeEpoch({
					anchorHash,
					mode: "pair",
					resolveConflicts: ([l, r]) => ({
						action: l.operation?.conflictKey === r.operation?.conflictKey ? "DropRight" : "Nop",
					}),
					vertices,
				});
				expect(linPair.length).toBeGreaterThanOrEqual(1);
				expect(linPair.length).toBeLessThanOrEqual(expectedOrder.length - 1);

				const linMulti = linearizeEpoch({
					anchorHash,
					mode: "multiple",
					resolveConflicts: (group) => ({ action: "Drop", vertices: group.slice(1).map((v) => v.hash) }),
					vertices,
				});
				expect(linMulti.length).toBeGreaterThanOrEqual(1);
			}
		}
		// Non-vacuity: verify the 500 DAGs genuinely exercised wide branching & multi-parent merges!
		expect(totalMerges).toBeGreaterThan(500);
		expect(peakConcurrency).toBeGreaterThan(8);
	});

	it("grows packed triangular flat-slab CausalityIndex seamlessly across 4,100 incremental appends under 2 MiB backing memory (Codex Pass-3 P2)", () => {
		const { anchorHash, vertices } = generateRandomAntichainDag(9999, 64, 210);
		const order = topologicalOrder(vertices, anchorHash);
		const bulk = new CausalityIndex(vertices, order);
		const inc = new CausalityIndex(new Map([[anchorHash, lookup(vertices, anchorHash)]]));
		for (let i = 1; i < order.length; i += 1) {
			inc.append(order[i], lookup(vertices, order[i]));
		}
		expect(inc.size).toBe(210);
		expect(inc.tips()).toEqual(bulk.tips());
		for (let i = 0; i < order.length; i += 7) {
			for (let j = 0; j < order.length; j += 11) {
				expect(inc.isAncestor(order[i], order[j])).toBe(bulk.isAncestor(order[i], order[j]));
			}
		}

		// Verify triangular slab memory footprint stays bounded (< 2 MiB) across 4,100 incremental appends!
		const largeAnchorHash = sha256Hex("triangular:anchor");
		const largeInc = new CausalityIndex(
			new Map([
				[
					largeAnchorHash,
					{ dependencies: [], epoch: 1, hash: largeAnchorHash, kind: "drp-epoch-anchor", objectId: "tri-mem" },
				],
			])
		);
		let prev = largeAnchorHash;
		for (let i = 1; i < 4_100; i += 1) {
			const h = sha256Hex(`triangular:v:${i}`);
			largeInc.append(h, {
				anchor: largeAnchorHash,
				dependencies: [prev],
				epoch: 1,
				hash: h,
				kind: "drp-vertex",
				objectId: "tri-mem",
			});
			prev = h;
		}
		expect(largeInc.size).toBe(4_100);
		expect(largeInc.isAncestor(largeAnchorHash, prev)).toBe(true);
		const backing = largeInc as unknown as { readonly slab: Uint32Array; readonly rowOffsets: Float64Array };
		expect(backing.rowOffsets).toBeInstanceOf(Float64Array);
		expect(backing.slab.byteLength + backing.rowOffsets.byteLength).toBeLessThan(2 * 1024 * 1024);
	});
});

// ============================================================================
// 4. StructStore Packed Run-Coalesced Gap Ranges
// ============================================================================
describe("Wave 2 Rank 9 — PackedSequenceGapRanges & binary-search findCoveringGapRange", () => {
	function assertRunInvariants(packed: PackedSequenceGapRanges, truth: ReadonlySet<number>): void {
		const runs = packed.toInclusiveRanges();
		let counted = 0;
		for (let i = 0; i < runs.length; i += 1) {
			const r = runs[i];
			expect(r.startSeq).toBeLessThanOrEqual(r.endSeq);
			if (i > 0) {
				// Maximally coalesced: strict gap of at least 1 missing sequence between adjacent runs!
				expect(runs[i - 1].endSeq + 1).toBeLessThan(r.startSeq);
			}
			counted += r.endSeq - r.startSeq + 1;
		}
		expect(counted).toBe(packed.size);
		expect(packed.size).toBe(truth.size);
	}

	it("matches ground-truth Set<number> across 2,500 randomized add/remove/split/merge/coalesce operations", () => {
		const rand = prng(0x5b10c4);
		const packed = new PackedSequenceGapRanges(2);
		const truth = new Set<number>();
		const DOMAIN = 250;

		for (let op = 0; op < 2_500; op += 1) {
			const pick = rand();
			if (pick < 0.3) {
				const s = 1 + Math.floor(rand() * DOMAIN);
				const expectedAdded = !truth.has(s);
				truth.add(s);
				expect(packed.addSequence(s)).toBe(expectedAdded);
			} else if (pick < 0.6) {
				const a = 1 + Math.floor(rand() * DOMAIN);
				const b = Math.min(DOMAIN, a + Math.floor(rand() * 25));
				let added = 0;
				for (let x = a; x <= b; x += 1) {
					if (!truth.has(x)) {
						truth.add(x);
						added += 1;
					}
				}
				expect(packed.addRange(a, b)).toBe(added);
			} else if (pick < 0.8) {
				const s = 1 + Math.floor(rand() * DOMAIN);
				const expectedRemoved = truth.delete(s);
				expect(packed.removeSequence(s)).toBe(expectedRemoved);
			} else {
				const a = 1 + Math.floor(rand() * DOMAIN);
				const b = Math.min(DOMAIN, a + Math.floor(rand() * 25));
				let removed = 0;
				for (let x = a; x <= b; x += 1) {
					if (truth.delete(x)) removed += 1;
				}
				expect(packed.removeRange(a, b)).toBe(removed);
			}

			if (op % 25 === 0 || op === 2_499) {
				assertRunInvariants(packed, truth);
				for (let x = 1; x <= DOMAIN + 2; x += 1) {
					expect(packed.has(x)).toBe(truth.has(x));
					const range = packed.findRange(x);
					if (truth.has(x)) {
						expect(range).toBeDefined();
						const covering = required(range, `range covering ${x}`);
						expect(x).toBeGreaterThanOrEqual(covering.startSeq);
						expect(x).toBeLessThanOrEqual(covering.endSeq);
					} else {
						expect(range).toBeUndefined();
					}
				}
			}
		}

		// Clone & coalesceSequenceRanges parity
		const cloned = packed.clone();
		expect(cloned.toInclusiveRanges()).toEqual(packed.toInclusiveRanges());
		expect(coalesceSequenceRanges(packed.toInclusiveRanges())).toEqual(packed.toInclusiveRanges());
	});

	it("handles MAX_SAFE_INTEGER boundaries and O(log R) findCoveringGapRange across 500 disjoint gaps", () => {
		const packed = new PackedSequenceGapRanges();
		const MAX = Number.MAX_SAFE_INTEGER;
		expect(packed.addRange(MAX - 5, MAX - 2)).toBe(4);
		expect(packed.addSequence(MAX)).toBe(true);
		expect(packed.runCount).toBe(2);
		expect(packed.addSequence(MAX - 1)).toBe(true);
		expect(packed.runCount).toBe(1);
		expect(packed.coversRange(MAX - 5, MAX)).toBe(true);
		// Codex P2: MAX_SAFE_INTEGER has no safe-integer exclusive bound -> toHalfOpenRanges fails closed,
		// while toInclusiveRanges round-trips losslessly across the entire [1, MAX_SAFE_INTEGER] domain!
		expect(() => packed.toHalfOpenRanges()).toThrow("MAX_SAFE_INTEGER");
		const inclusiveRoundTrip = new PackedSequenceGapRanges();
		for (const r of packed.toInclusiveRanges()) inclusiveRoundTrip.addRange(r.startSeq, r.endSeq);
		expect(inclusiveRoundTrip.toInclusiveRanges()).toEqual(packed.toInclusiveRanges());

		expect(packed.removeSequence(MAX)).toBe(true);
		expect(packed.has(MAX)).toBe(false);
		expect(packed.has(MAX - 1)).toBe(true);
		expect(packed.size).toBe(5);
		// Now every endpoint <= MAX - 1 -> toHalfOpenRanges round-trips 100% losslessly via addHalfOpenGap!
		const halfOpenRoundTrip = new PackedSequenceGapRanges();
		for (const r of packed.toHalfOpenRanges()) halfOpenRoundTrip.addHalfOpenGap(r.from, r.to);
		expect(halfOpenRoundTrip.toInclusiveRanges()).toEqual(packed.toInclusiveRanges());

		// Binary-search findCoveringGapRange vs linear reference across 500 disjoint gap ranges
		const gaps: DurableIssuanceGapRange[] = [];
		for (let i = 0; i < 500; i += 1) {
			const from = i * 20 + 1;
			const to = from + 10;
			gaps.push({ from, to, gapSequence: to });
		}
		for (let seq = 1; seq <= 10_050; seq += 1) {
			const got = findCoveringGapRange(gaps, seq);
			const expected = gaps.find((g) => seq >= g.from && seq < g.to);
			expect(got).toBe(expected);
		}
		expect(findCoveringGapRange(gaps, 0)).toBeUndefined();
		expect(findCoveringGapRange(gaps, -1)).toBeUndefined();
		expect(findCoveringGapRange([], 1)).toBeUndefined();
	});
});
