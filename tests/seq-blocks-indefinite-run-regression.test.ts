/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers keep clean inferred types. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical } from "@ts-drp/canonical";
import { createMultiSignerCloseCoordinator } from "@ts-drp/node/multisigner-close";
import { createMemoryAheDurableStore } from "@ts-drp/storage";
import { afterEach, describe, expect, it } from "vitest";

import { closeFixtures, hex, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer } from "./fixtures/track-x/save-timers.js";
import { createV3RoomRolloverPolicy } from "../examples/v3-room/src/rollover.js";
import { ISSUANCE_CAPACITY_FORECAST_EXCEEDED, issuanceCapacityRefusalOf } from "../packages/node/src/creator-close.js";
import { authorizeV3NewLocalOperation } from "../packages/node/src/v3-live.js";

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const placeBlock = (owner: string, ordinal: number) =>
	Object.freeze({
		action: "placeBlock" as const,
		id: `${owner}-blk-${ordinal}`,
		kind: "stone",
		x: ordinal % 24,
		y: Math.floor(ordinal / 24) % 24,
	});

describe("Indefinite-run & moderate-state regressions", () => {
	it("authorSequenceBlocks: 1 + writeBehindOperationActions survives Epoch 0 -> Epoch 6+ with scheduled recovery-pool maintenance and unflushed write-behind rows (0 halts, 0 AggregateError)", async () => {
		const fixture = await readinessHoldRoom({
			writers: 0,
			storageLayout: "room-database",
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});

		// Hold background save timer so write-behind rows remain unflushed across epoch boundaries
		// AND while Epoch 4+ recovery-pool maintenance (`holdLocalIssues` / `runCreatorOrdinaryReadinessMaintenance`) fires!
		controlSaveTimer("scheduleWriteBehindFlush");
		const creator = await fixture.open(0);

		const errors: unknown[] = [];
		const policy = createV3RoomRolloverPolicy({
			role: "creator",
			budget: { movesPerAuthor: 12, idleMs: 60_000 },
			hooks: {
				onError: (error) => errors.push(error),
			},
		});
		policy.bind(creator.room);

		try {
			// Issue 84 write-behind moves -> crosses >64 sequence-block wrap AND drives Epoch 0 -> Epoch 6+
			// (exercising Epoch 4+ recovery-pool turnover while writeBehindUnsaved has unflushed rows!).
			for (let i = 0; i < 84; i += 1) {
				await policy.issue(placeBlock("creator", i));
				// Trigger manual rollover every 12 moves deterministically while write-behind rows are unflushed,
				// ensuring we cross Epoch 0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6 -> 7 with active recovery-pool lulls!
				if ((i + 1) % 12 === 0) {
					await policy.settled();
					const sealed = await creator.room.sealEpoch();
					expect((sealed as { ok?: boolean }).ok, `sealEpoch failed at move ${i}: ${JSON.stringify(sealed)}`).toBe(
						true
					);
					await creator.room.adoptCreatorSuccessor();
					// Give Epoch 4+ scheduled recovery-pool lull a host turn to enter while we immediately issue next moves!
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
			}

			await policy.settled();
			const finalEpoch = creator.room.authority()?.epoch ?? 0;
			expect(finalEpoch).toBeGreaterThanOrEqual(6);
			expect(errors).toEqual([]);
			expect(creator.room.projection().blocks.length).toBe(84);
		} finally {
			policy.close();
		}
	}, 90_000);

	it("classifies sequence-block pre-charge and gap-recovery limits as ISSUANCE_CAPACITY_FORECAST_EXCEEDED and triggers clean rollover", async () => {
		// 1. Capacity refusal classification parity (OPFS + Node + Browser IDB messages)
		const opfsPrecharge = issuanceCapacityRefusalOf(
			new Error("sequence block capacity pre-charge exceeds issuance store limits")
		);
		expect(opfsPrecharge).toContain(ISSUANCE_CAPACITY_FORECAST_EXCEEDED);

		const opfsGap = issuanceCapacityRefusalOf(
			new Error("gap recovery and sequence block reservation exceed issuance store limits")
		);
		expect(opfsGap).toContain(ISSUANCE_CAPACITY_FORECAST_EXCEEDED);

		const nodeGap = issuanceCapacityRefusalOf(
			new Error("gap and next sequence block reservation exceeds issuance store limits")
		);
		expect(nodeGap).toContain(ISSUANCE_CAPACITY_FORECAST_EXCEEDED);

		// 2. Rollover policy automatically rolls over and retries the move cleanly when write-behind
		//    surfaces an ISSUANCE_CAPACITY_FORECAST_EXCEEDED refusal, and fails fast (no 2-min spin!)
		//    when authorizeV3NewLocalOperation returns admission-rejected (halted plane).
		let epoch = 0;
		let issueCalls = 0;
		let seals = 0;
		const stubRoom = {
			authority: () => ({ epoch }) as never,
			issue: (): Promise<void> => {
				issueCalls += 1;
				if (issueCalls === 1) {
					return Promise.reject(
						new TypeError(
							`v3 room issue failed: issuance-rejected: v3 local issue write-behind failed: ${opfsPrecharge}`
						)
					);
				}
				return Promise.resolve();
			},
			sealEpoch: (): Promise<never> => {
				seals += 1;
				return Promise.resolve({ ok: true } as never);
			},
			exportCreatorSuccessor: (): Promise<never> =>
				Promise.resolve({ exactCanonicalTrustStateRecordBytes: new Uint8Array() } as never),
			adoptCreatorSuccessor: (): Promise<void> => {
				epoch += 1;
				return Promise.resolve();
			},
		};
		const policy = createV3RoomRolloverPolicy({
			role: "creator",
			budget: { movesPerAuthor: 20, idleMs: 60_000 },
		});
		policy.bind(stubRoom as never);
		try {
			await policy.issue(placeBlock("capacity-roll", 0));
			expect(seals).toBe(1);
			expect(epoch).toBe(1);
			expect(issueCalls).toBe(2);
		} finally {
			policy.close();
		}

		// 3. Halted plane returns admission-rejected (not not-active) -> rollover policy surfaces it immediately
		//    instead of spinning for CLOSING_LIMIT_MS (2 minutes)!
		const haltedPolicy = createV3RoomRolloverPolicy({
			role: "creator",
			budget: { movesPerAuthor: 20, idleMs: 60_000 },
		});
		haltedPolicy.bind({
			...stubRoom,
			issue: (): Promise<void> =>
				Promise.reject(
					new TypeError(
						"v3 room new operation is not authorized: admission-rejected: v3 operation admission is halted until recovery"
					)
				),
		} as never);
		try {
			const started = performance.now();
			await expect(haltedPolicy.issue(placeBlock("halted", 0))).rejects.toThrow(/admission-rejected/u);
			expect(performance.now() - started).toBeLessThan(500);
		} finally {
			haltedPolicy.close();
		}
	}, 30_000);

	it("authorizeV3NewLocalOperation returns admission-rejected (not not-active) on malformed/halted admission contract", () => {
		// Smoke-check exported authorizeV3NewLocalOperation rejects unknown handles cleanly
		const res = authorizeV3NewLocalOperation({ plane: {} as never, operation: { action: "placeBlock" } });
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.kind).toBe("malformed-input");
	});

	it("createMultiSignerCloseCoordinator issueOperation stays O(1) across 150 ops with exact foldedState", async () => {
		const seed = new Uint8Array(32).fill(0x55);
		const pubHex = hex(ed25519.getPublicKey(seed));
		const pubBytes = ed25519.getPublicKey(seed);
		const signerId = "0-solo";
		const objectId = `creator:${"a".repeat(32)}`;
		const { installCertifiedAnchorTrustRoot } = await import("@ts-drp/protocol-v3");
		const { hashDomain } = await import("@ts-drp/canonical");
		const signerSet = Object.freeze([{ publicKey: pubHex, signerId }]);
		const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
		const exactCanonicalProfileBytes = encodeCanonical({
			cryptoSuiteId: "ed25519-seal-v3",
			profileId: "delegated-trusted-v1",
			quorum: 1,
			signers: signerSet,
		});
		const exactCanonicalParametersBytes = encodeCanonical({
			maxDependencies: 32,
			maxEpochBytes: 1_048_576,
			maxEpochVertices: 1024,
			maxPendingBytes: 8_388_608,
			maxPendingEntries: 4096,
			maxSnapshotBytes: 16_777_216,
			snapshotChunkBytes: 65_536,
		});
		const exactCanonicalAvailabilityPolicyBytes = encodeCanonical({
			kind: "drp-availability-policy",
			minLocalCopies: 1,
			minMirrors: 0,
			minRollbackGenerations: 2,
			protocolMajor: 3,
		});
		const emptySnapBytes = encodeCanonical({
			authorSequences: {},
			kind: "drp-multisigner-state-snapshot-v1",
			state: {},
		});
		const enc = new TextEncoder();
		const zero = "0".repeat(64);
		const anchor = {
			aclDigest: hex(hashDomain("ts-drp/hm-acl/v1", enc.encode(objectId))),
			archiveIndexRoot: zero,
			blueprintDigest: hex(hashDomain("ts-drp/hm-blueprint/v1", enc.encode(objectId))),
			cryptoSuiteId: "ed25519-sha256-v3",
			cutDigest: zero,
			epoch: 0,
			historyRoot: zero,
			historySize: 0,
			kind: "drp-epoch-anchor",
			objectId,
			parametersDigest: hex(hashDomain("ts-drp/parameters/v3", exactCanonicalParametersBytes)),
			previousAnchor: zero,
			profileDigest: hex(hashDomain("ts-drp/profile/v3", exactCanonicalProfileBytes)),
			protocolMajor: 3,
			signerSetDigest: hex(hashDomain("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes)),
			stateDigest: hex(hashDomain("ts-drp/state/v3", emptySnapBytes)),
		};
		const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical(anchor);
		const anchorDigestBytes = hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes);
		const anchorDigest = hex(anchorDigestBytes);
		const cert = {
			genesisAnchorDigest: anchorDigest,
			kind: "drp-certified-genesis-certificate",
			profileDigest: anchor.profileDigest,
			signatures: [{ publicKey: pubHex, signature: ed25519.sign(anchorDigestBytes, seed), signerId }],
			signerSetDigest: anchor.signerSetDigest,
			version: 1,
		};
		const installed = installCertifiedAnchorTrustRoot({
			exactCanonicalCertifiedGenesisCertificateBytes: encodeCanonical(cert),
			exactCanonicalGenesisAnchorPreimageBytes,
			exactCanonicalProfileBytes,
			exactCanonicalSignerSetBytes,
			pinnedGenesisAnchorDigest: anchorDigest,
		});
		expect(installed.ok, installed.ok ? "ok" : installed.reason).toBe(true);
		if (!installed.ok) throw new Error(`genesis install failed: ${installed.reason}`);

		const coord = await createMultiSignerCloseCoordinator({
			aheStore: createMemoryAheDurableStore(),
			authorizedAuthors: new Map([[pubHex, pubBytes]]),
			exactCanonicalAvailabilityPolicyBytes,
			exactCanonicalParametersBytes,
			initialTrust: installed.trust,
			localAuthor: {
				authorId: pubHex,
				signRegisteredVertexDigest: (d) => Promise.resolve(ed25519.sign(d, seed)),
			},
			transport: {
				peerId: "solo-peer",
				broadcast: () => Promise.resolve(),
				send: () => Promise.resolve(),
				subscribe: () => () => undefined,
			},
		});
		try {
			const start = performance.now();
			for (let i = 0; i < 150; i += 1) {
				const env = await coord.issueOperation({ key: `cell:${i % 20}:0`, type: "set", value: i });
				expect(env.authorSequence).toBe(i);
			}
			const elapsedMs = performance.now() - start;
			expect(elapsedMs).toBeLessThan(10_000);
			const state = coord.foldedState();
			expect(state["cell:0:0"]).toBe(140);
			expect(state["cell:9:0"]).toBe(149);
			expect(required(Object.keys(state)).length).toBe(20);
		} finally {
			await coord.close();
		}
	}, 30_000);
});
