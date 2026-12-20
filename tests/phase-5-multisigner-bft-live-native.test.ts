import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import {
	type CertifiedV3RoomSession,
	createInMemoryMultiSignerMesh,
	createMultiSignerCloseCoordinator,
	type MultiSignerCloseCoordinatorHandle,
	type MultiSignerProfileId,
	type MultiSignerWireMessage,
} from "@ts-drp/node/multisigner-close";
import { recoverV3LiveReplica } from "@ts-drp/node/v3-live";
import { createV3RoomSession } from "@ts-drp/node/v3-room";
import { type CertifiedAnchorTrust, installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import {
	buildProposalBundle,
	openCertifiedSuccessorTrust,
	prepareCertifiedClose,
} from "@ts-drp/protocol-v3/creator-close";
import { openSealAuthority, prepareSealVote, verifySealQC } from "@ts-drp/protocol-v3/seal";
import { parseStorageObjectId } from "@ts-drp/storage";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { main } from "../packages/cli/src/run.js";
import { createSqliteAheDurableStore } from "../packages/storage-node/src/index.js";
import { openNodeSealVoteStore } from "../packages/storage-node/src/seal-vote.js";

const ZERO_DIGEST = "0".repeat(64);
const PARAMETERS = Object.freeze({
	maxDependencies: 32,
	maxEpochBytes: 1_048_576,
	maxEpochVertices: 1024,
	maxPendingBytes: 8_388_608,
	maxPendingEntries: 4096,
	maxSnapshotBytes: 16_777_216,
	snapshotChunkBytes: 65_536,
});
const PARAMETERS_BYTES = encodeCanonical(PARAMETERS);
const AVAILABILITY_POLICY_BYTES = encodeCanonical({
	kind: "drp-availability-policy",
	minLocalCopies: 1,
	minMirrors: 0,
	minRollbackGenerations: 2,
	protocolMajor: 3,
});

interface TestKeyPair {
	readonly id: string;
	readonly publicKey: Uint8Array;
	readonly publicKeyHex: string;
	readonly seed: Uint8Array;
}

function hex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

function deterministicKeyPair(id: string, byteFill: number): TestKeyPair {
	const seed = new Uint8Array(32);
	for (let index = 0; index < 32; index++) {
		seed[index] = (byteFill * 31 + index * 17 + 7) & 0xff;
	}
	const publicKey = ed25519.getPublicKey(seed);
	return Object.freeze({
		id,
		publicKey,
		publicKeyHex: hex(publicKey),
		seed,
	});
}

function buildCertifiedGenesis(
	input: Readonly<{
		readonly objectId: string;
		readonly profileId: MultiSignerProfileId;
		readonly quorum: number;
		readonly signers: readonly TestKeyPair[];
	}>
): Readonly<{
	readonly anchorDigest: string;
	readonly installInput: Readonly<{
		readonly exactCanonicalCertifiedGenesisCertificateBytes: Uint8Array;
		readonly exactCanonicalGenesisAnchorPreimageBytes: Uint8Array;
		readonly exactCanonicalProfileBytes: Uint8Array;
		readonly exactCanonicalSignerSetBytes: Uint8Array;
		readonly pinnedGenesisAnchorDigest: string;
	}>;
	readonly signerSet: readonly Readonly<{ readonly publicKey: string; readonly signerId: string }>[];
	readonly trust: CertifiedAnchorTrust;
}> {
	const sortedSigners = [...input.signers].sort((left, right) =>
		Buffer.compare(Buffer.from(left.id, "utf8"), Buffer.from(right.id, "utf8"))
	);
	const signerSet = sortedSigners.map((entry) =>
		Object.freeze({
			publicKey: entry.publicKeyHex,
			signerId: entry.id,
		})
	);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const profile = {
		cryptoSuiteId: "ed25519-seal-v3",
		profileId: input.profileId,
		quorum: input.quorum,
		signers: signerSet,
	};
	const exactCanonicalProfileBytes = encodeCanonical(profile);
	const emptySnapshotBytes = encodeCanonical({
		authorSequences: {},
		kind: "drp-multisigner-state-snapshot-v1",
		state: {},
	});
	const anchor = {
		aclDigest: "2".repeat(64),
		archiveIndexRoot: "3".repeat(64),
		blueprintDigest: "4".repeat(64),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: ZERO_DIGEST,
		epoch: 0,
		historyRoot: "5".repeat(64),
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId: input.objectId,
		parametersDigest: hex(hashDomain("ts-drp/parameters/v3", PARAMETERS_BYTES)),
		previousAnchor: ZERO_DIGEST,
		profileDigest: hex(hashDomain("ts-drp/profile/v3", exactCanonicalProfileBytes)),
		protocolMajor: 3,
		signerSetDigest: hex(hashDomain("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes)),
		stateDigest: hex(hashDomain("ts-drp/state/v3", emptySnapshotBytes)),
	};
	const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical(anchor);
	const anchorDigestBytes = hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes);
	const anchorDigest = hex(anchorDigestBytes);
	const certificate = {
		genesisAnchorDigest: anchorDigest,
		kind: "drp-certified-genesis-certificate",
		profileDigest: anchor.profileDigest,
		signatures: sortedSigners.map((entry) => ({
			publicKey: entry.publicKeyHex,
			signature: ed25519.sign(anchorDigestBytes, entry.seed),
			signerId: entry.id,
		})),
		signerSetDigest: anchor.signerSetDigest,
		version: 1,
	};
	const installInput = Object.freeze({
		exactCanonicalCertifiedGenesisCertificateBytes: encodeCanonical(certificate),
		exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: anchorDigest,
	});
	const installed = installCertifiedAnchorTrustRoot(installInput);
	if (!installed.ok) {
		throw new Error(`certified genesis install failed: ${installed.reason}`);
	}
	return Object.freeze({
		anchorDigest,
		installInput,
		signerSet,
		trust: installed.trust,
	});
}

async function flushMicrotasks(rounds = 10): Promise<void> {
	for (let index = 0; index < rounds; index++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("Phase 5 Multi-Signer / BFT live room wiring (delegated-trusted-v1 & attested-bft-v1)", () => {
	const tempDirs: string[] = [];
	const closers: (() => Promise<void>)[] = [];

	afterEach(async () => {
		while (closers.length > 0) {
			const close = closers.pop();
			if (close !== undefined) await close().catch(() => undefined);
		}
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir !== undefined) rmSync(dir, { force: true, recursive: true });
		}
	});

	it.each(["delegated-trusted-v1", "attested-bft-v1"] as const)(
		"core %s adopts, settles and reclaims SQLite generations across reopen",
		async (profileId) => {
			const dir = mkdtempSync(join(tmpdir(), "cert-live-"));
			tempDirs.push(dir);
			const bft = profileId === "attested-bft-v1";
			const quorum = bft ? 3 : 2;
			const keys = Array.from({ length: quorum + 1 }, (_, i) => deterministicKeyPair("s" + i, i + 1));
			const writer = deterministicKeyPair("writer", 21);
			const genesis = buildCertifiedGenesis({ objectId: "core:" + "a".repeat(32), profileId, quorum, signers: keys });
			const mesh = createInMemoryMultiSignerMesh();
			const options = {
				initialTrust: genesis.trust,
				authorizedAuthors: new Map([[writer.publicKeyHex, writer.publicKey]]),
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
			};
			const sessions: CertifiedV3RoomSession[] = [];
			// Leave round zero's leader offline in the BFT case.
			for (const key of keys.slice(bft ? 1 : 0, bft ? undefined : quorum)) {
				const vote = await openNodeSealVoteStore({ filename: join(dir, key.id + ".sqlite"), initialization: "create" });
				const finality = await createRecoverableFinalitySigner({ seed: key.seed });
				const store = createSqliteAheDurableStore({ filename: join(dir, key.id + "-head.sqlite") });
				closers.push(
					() => vote.close(),
					() => store.close()
				);
				const session = await createV3RoomSession({
					store,
					certifiedRoom: {
						...options,
						transport: mesh.connect(key.id),
						localSigner: {
							expectedStorageIncarnation: vote.observation.incarnation,
							signer: finality.signer,
							signerPublicKey: finality.publicKey,
							store: vote.store,
						},
					},
				});
				closers.push(() => session.close());
				sessions.push(session);
			}
			const filename = join(dir, "writer.sqlite");
			const store = createSqliteAheDurableStore({ filename });
			const localAuthor = {
				authorId: writer.publicKeyHex,
				signRegisteredVertexDigest: (digest: Uint8Array): Uint8Array => ed25519.sign(digest, writer.seed),
			};
			const live = await recoverV3LiveReplica({
				store,
				certifiedRoom: { ...options, localAuthor, transport: mesh.connect("writer") },
			});
			const leader = sessions[0];
			if (!leader) throw new Error("missing signer");
			const objectId = parseStorageObjectId(leader.objectId);
			if (!objectId.ok) throw new Error("bad id");
			try {
				for (let i = 0; i < 4; i++) {
					const vertex = await live.issueOperation({ type: "set", key: "value", value: i });
					expect(vertex.authorSequence).toBe(i);
					expect(live.settledSequences()[writer.publicKeyHex]).toBe(i === 0 ? undefined : i - 1);
					await vi.waitFor(() =>
						expect(sessions.every((peer) => peer.stateDigest() === live.stateDigest())).toBe(true)
					);
					const sealed = await leader.sealEpoch();
					expect(sealed.signerIds).toHaveLength(quorum);
					expect(sealed.failoverOccurred).toBe(bft);
					await vi.waitFor(() =>
						expect(
							[...sessions, live].every(
								(peer) => peer.currentTrust().currentAnchorDigest === sealed.successorAnchorDigest
							)
						).toBe(true)
					);
					expect(leader.authority().currentEpoch).toBe(i + 1);
					expect(live.settledSequences()[writer.publicKeyHex]).toBe(i);
				}
				expect(live.rejections()).toEqual([]);
				// A late replica must reject a valid QC paired with a substituted snapshot,
				// without moving its head or publishing the writer frontier.
				const replicaStore = createSqliteAheDurableStore({ filename: join(dir, "late.sqlite") });
				closers.push(() => replicaStore.close());
				const late = await createV3RoomSession({
					store: replicaStore,
					certifiedRoom: { ...options, transport: createInMemoryMultiSignerMesh().connect("late") },
				});
				closers.push(() => late.close());
				const first = live.transitions()[0];
				if (!first) throw new Error("missing first commit");
				await late.ingestMessage({
					kind: "ms-epoch-commit",
					transition: { ...first, snapshotBytes: encodeCanonical({}) },
				});
				expect(late.rejections()).toContainEqual({ kind: "ms-epoch-commit", reason: "SNAPSHOT_STATE_DIGEST_MISMATCH" });
				expect(late.authority().currentEpoch).toBe(0);
				expect(late.settledSequences()).toEqual({});
				expect(await replicaStore.readHead(objectId.value)).toMatchObject({ ok: true, value: { kind: "none" } });
				await late.ingestMessage({ kind: "ms-epoch-commit", transition: first });
				expect(late.authority().currentAnchorDigest).toBe(first.successorAnchorDigest);
				expect(late.settledSequences()[writer.publicKeyHex]).toBe(0);
				const page = await store.readGenerationPage({ objectId: objectId.value, limit: 16 });
				if (!page.ok) throw new Error(page.reason);
				expect(page.value.generations).toHaveLength(3);
				expect(page.value.generations.map((row) => row.generationId)).not.toContain(
					live.transitions()[0]?.successorAnchorDigest
				);
			} finally {
				await live.close();
				await store.close();
			}
			const reopened = createSqliteAheDurableStore({ filename, initialization: "reopen" });
			closers.push(() => reopened.close());
			const recovered = await createV3RoomSession({
				store: reopened,
				certifiedRoom: { ...options, localAuthor, transport: createInMemoryMultiSignerMesh().connect("isolated") },
			});
			closers.push(() => recovered.close());
			expect(recovered.authority().currentAnchorDigest).toBe(leader.authority().currentAnchorDigest);
			expect(recovered.foldedState()).toEqual({ value: 3 });
			expect((await recovered.issueOperation({ type: "delete", key: "value" })).authorSequence).toBe(4);
		}
	);
	it("Test 1 (delegated-trusted-v1, 3-of-4 signers): normal multi-epoch rollover (Epoch 0 -> 1 -> 2) with real Ed25519 QCs & full peer state convergence", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-ms-delegated-"));
		tempDirs.push(dir);

		const signerKeys = [
			deterministicKeyPair("signer-0", 1),
			deterministicKeyPair("signer-1", 2),
			deterministicKeyPair("signer-2", 3),
			deterministicKeyPair("signer-3", 4),
		];
		const writerA = deterministicKeyPair("writer-a", 11);
		const writerB = deterministicKeyPair("writer-b", 12);
		const authorizedAuthors = new Map<string, Uint8Array>([
			[writerA.publicKeyHex, writerA.publicKey],
			[writerB.publicKeyHex, writerB.publicKey],
		]);

		const genesis = buildCertifiedGenesis({
			objectId: "delegated:11111111111111111111111111111111",
			profileId: "delegated-trusted-v1",
			quorum: 3,
			signers: signerKeys,
		});
		const mesh = createInMemoryMultiSignerMesh();

		const signers: MultiSignerCloseCoordinatorHandle[] = [];
		for (const key of signerKeys) {
			const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
			expect(installed.ok).toBe(true);
			if (!installed.ok) return;
			const voteStore = await openNodeSealVoteStore({
				filename: join(dir, `${key.id}.sqlite`),
				initialization: "create",
			});
			closers.push(() => voteStore.close());
			const finality = await createRecoverableFinalitySigner({ seed: key.seed });
			const coordinator = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: installed.trust,
				localSigner: {
					expectedStorageIncarnation: voteStore.observation.incarnation,
					signer: finality.signer,
					signerPublicKey: finality.publicKey,
					store: voteStore.store,
				},
				transport: mesh.connect(key.id),
			});
			closers.push(() => coordinator.close());
			signers.push(coordinator);
		}

		const writerAPeer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: PARAMETERS_BYTES,
			initialTrust: genesis.trust,
			localAuthor: {
				authorId: writerA.publicKeyHex,
				signRegisteredVertexDigest: (digest) => ed25519.sign(digest, writerA.seed),
			},
			transport: mesh.connect("writer-a"),
		});
		closers.push(() => writerAPeer.close());

		const writerBInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		expect(writerBInstalled.ok).toBe(true);
		if (!writerBInstalled.ok) return;
		const writerBPeer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: PARAMETERS_BYTES,
			initialTrust: writerBInstalled.trust,
			localAuthor: {
				authorId: writerB.publicKeyHex,
				signRegisteredVertexDigest: (digest) => ed25519.sign(digest, writerB.seed),
			},
			transport: mesh.connect("writer-b"),
		});
		closers.push(() => writerBPeer.close());

		const observerInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		expect(observerInstalled.ok).toBe(true);
		if (!observerInstalled.ok) return;
		const observer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: PARAMETERS_BYTES,
			initialTrust: observerInstalled.trust,
			transport: mesh.connect("observer"),
		});
		closers.push(() => observer.close());

		const allPeers = [...signers, writerAPeer, writerBPeer, observer];

		// Epoch 0 writes from both active writers.
		await writerAPeer.issueOperation({ key: "counter", type: "set", value: 10 });
		await writerBPeer.issueOperation({ key: "greeting", type: "set", value: "hello-epoch-0" });
		await flushMicrotasks();

		// Seal Epoch 0 -> Epoch 1 (normal round 0 led by signer-0).
		const seal0 = await signers[0].sealEpoch({ closeReason: "scheduled" });
		expect(seal0.epoch).toBe(0);
		expect(seal0.successorEpoch).toBe(1);
		expect(seal0.round).toBe(0);
		expect(seal0.leaderId).toBe("signer-0");
		expect(seal0.failoverOccurred).toBe(false);
		expect(seal0.profileId).toBe("delegated-trusted-v1");
		expect(seal0.quorum).toBe(3);
		expect(seal0.signerIds).toHaveLength(3);
		await flushMicrotasks();

		// Independently verify real Ed25519 CommitQC for Epoch 0 -> 1 via @ts-drp/protocol-v3/seal!
		const epoch0Transition = signers[0].transitions()[0];
		expect(epoch0Transition).toBeDefined();
		const epoch0VerifyAuthority = openSealAuthority({
			signerPublicKey: signerKeys[0].publicKey,
			trust: genesis.trust,
		});
		expect(epoch0VerifyAuthority.ok).toBe(true);
		if (!epoch0VerifyAuthority.ok || epoch0Transition === undefined) return;
		const verifiedQc0 = verifySealQC({
			authority: epoch0VerifyAuthority.authority,
			exactCanonicalQcBytes: epoch0Transition.exactCanonicalCommitQcBytes,
		});
		expect(verifiedQc0.ok).toBe(true);
		if (verifiedQc0.ok) {
			expect(verifiedQc0.phase).toBe("commit");
			expect(verifiedQc0.round).toBe(0);
			expect(verifiedQc0.valueDigest).toBe(seal0.valueDigest);
		}

		const trustFile = join(dir, "genesis.json");
		const json = (value: unknown): string =>
			JSON.stringify(value, (_, item: unknown) =>
				item instanceof Uint8Array ? Buffer.from(item).toString("base64") : item
			);
		writeFileSync(trustFile, json(genesis.installInput));
		const argv = ["node", "drp", "signer", "--data-dir", dir, "--trust", trustFile, "--health-port", "0"];
		const witness = await main(argv);
		closers.push(witness.close);
		const endpoint = "http://127.0.0.1:" + witness.port;
		const health = (await (await fetch(endpoint + "/health")).json()) as { publicKey: string };
		expect(
			(
				await fetch(endpoint + "/sign", {
					method: "POST",
					body: json({ ...epoch0Transition, exactCanonicalCommitQcBytes: new Uint8Array(10) }),
				})
			).status
		).toBe(400);
		const response = await fetch(endpoint + "/sign", { method: "POST", body: json(epoch0Transition) });
		expect(response.status).toBe(200);
		const signed = (await response.json()) as { payload: string; signature: string };
		expect(
			ed25519.verify(
				Buffer.from(signed.signature, "base64"),
				hashDomain("ts-drp/operator-witness/v1", new Uint8Array(Buffer.from(signed.payload, "base64"))),
				Buffer.from(health.publicKey, "hex")
			)
		).toBe(true);
		await witness.close();
		const reopened = await main(argv);
		closers.push(reopened.close);
		expect(await (await fetch("http://127.0.0.1:" + reopened.port + "/health")).json()).toMatchObject({
			epoch: 1,
			anchor: seal0.successorAnchorDigest,
		});
		await reopened.close();

		// All 7 peers converged on Epoch 1 anchor & stateDigest.
		for (const peer of allPeers) {
			expect(peer.status().currentEpoch).toBe(1);
			expect(peer.status().currentAnchorDigest).toBe(seal0.successorAnchorDigest);
			expect(peer.stateDigest()).toBe(seal0.stateDigest);
			expect(peer.foldedState()).toEqual({ counter: 10, greeting: "hello-epoch-0" });
		}

		// Epoch 1 writes from both writers, then seal Epoch 1 -> Epoch 2.
		await writerAPeer.issueOperation({ key: "counter", type: "set", value: 42 });
		await writerBPeer.issueOperation({ key: "epoch1Note", type: "set", value: "rolled-over" });
		await flushMicrotasks();

		const seal1 = await signers[0].sealEpoch({ closeReason: "scheduled" });
		expect(seal1.epoch).toBe(1);
		expect(seal1.successorEpoch).toBe(2);
		expect(seal1.round).toBe(0);
		expect(seal1.leaderId).toBe("signer-0");
		expect(seal1.failoverOccurred).toBe(false);
		expect(seal1.quorum).toBe(3);
		expect(seal1.signerIds).toHaveLength(3);
		await flushMicrotasks();

		for (const peer of allPeers) {
			expect(peer.status().currentEpoch).toBe(2);
			expect(peer.status().currentAnchorDigest).toBe(seal1.successorAnchorDigest);
			expect(peer.stateDigest()).toBe(seal1.stateDigest);
			expect(peer.foldedState()).toEqual({
				counter: 42,
				epoch1Note: "rolled-over",
				greeting: "hello-epoch-0",
			});
			expect(peer.equivocations()).toHaveLength(0);
			expect(peer.rejections()).toHaveLength(0);
		}
	});

	it("Test 2 (attested-bft-v1, 3-of-4 signers, f=1 Leader Crash Failover): kills Leader 0 mid-epoch -> pacemaker rotates to Leader 1 -> seals Epoch 1 & Epoch 2 -> Leader 0 reconnects & catches up to Epoch 2", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-ms-bft-failover-"));
		tempDirs.push(dir);

		const signerKeys = [
			deterministicKeyPair("signer-0", 21),
			deterministicKeyPair("signer-1", 22),
			deterministicKeyPair("signer-2", 23),
			deterministicKeyPair("signer-3", 24),
		];
		const writerKey = deterministicKeyPair("writer-live", 31);
		const authorizedAuthors = new Map<string, Uint8Array>([[writerKey.publicKeyHex, writerKey.publicKey]]);

		const genesis = buildCertifiedGenesis({
			objectId: "attestedbft:22222222222222222222222222222222",
			profileId: "attested-bft-v1",
			quorum: 3,
			signers: signerKeys,
		});
		const mesh = createInMemoryMultiSignerMesh();

		const openSignerPeer = async (index: number, dbSuffix = ""): Promise<MultiSignerCloseCoordinatorHandle> => {
			const key = signerKeys[index];
			const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
			if (!installed.ok) throw new Error(installed.reason);
			const voteStore = await openNodeSealVoteStore({
				filename: join(dir, `${key.id}${dbSuffix}.sqlite`),
				initialization: "create",
			});
			closers.push(() => voteStore.close());
			const finality = await createRecoverableFinalitySigner({ seed: key.seed });
			const coordinator = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: installed.trust,
				localSigner: {
					expectedStorageIncarnation: voteStore.observation.incarnation,
					signer: finality.signer,
					signerPublicKey: finality.publicKey,
					store: voteStore.store,
				},
				transport: mesh.connect(key.id),
			});
			closers.push(() => coordinator.close());
			return coordinator;
		};

		const signer0 = await openSignerPeer(0);
		const signer1 = await openSignerPeer(1);
		const signer2 = await openSignerPeer(2);
		const signer3 = await openSignerPeer(3);

		const writerInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		expect(writerInstalled.ok).toBe(true);
		if (!writerInstalled.ok) return;
		const writer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: PARAMETERS_BYTES,
			initialTrust: writerInstalled.trust,
			localAuthor: {
				authorId: writerKey.publicKeyHex,
				signRegisteredVertexDigest: (digest) => ed25519.sign(digest, writerKey.seed),
			},
			transport: mesh.connect("writer-live"),
		});
		closers.push(() => writer.close());

		const observerInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		expect(observerInstalled.ok).toBe(true);
		if (!observerInstalled.ok) return;
		const observer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: PARAMETERS_BYTES,
			initialTrust: observerInstalled.trust,
			transport: mesh.connect("observer"),
		});
		closers.push(() => observer.close());

		// Active write in Epoch 0 before crash.
		await writer.issueOperation({ key: "phase", type: "set", value: "epoch-0-before-crash" });
		await flushMicrotasks();

		// CRASH & DISCONNECT primary Creator / Leader 0 mid-epoch!
		mesh.disconnect("signer-0");
		await signer0.close();

		// Surviving peers initiate Epoch 0 close; real pacemaker times out round 0 (1000 ms),
		// rotates to round 1 (Leader 1), collects q=3 round-changes from Signers 1, 2, 3,
		// forms real Ed25519 PrepareQC + CommitQC, and installs Epoch 1!
		const seal0Failover = await signer1.sealEpoch({ closeReason: "leader-failover", timeoutMs: 10_000 });
		expect(seal0Failover.epoch).toBe(0);
		expect(seal0Failover.successorEpoch).toBe(1);
		expect(seal0Failover.round).toBe(1);
		expect(seal0Failover.leaderId).toBe("signer-1");
		expect(seal0Failover.failoverOccurred).toBe(true);
		expect(seal0Failover.profileId).toBe("attested-bft-v1");
		expect(seal0Failover.quorum).toBe(3);
		expect(seal0Failover.signerIds).toEqual(["signer-1", "signer-2", "signer-3"]);
		await flushMicrotasks();

		const survivors = [signer1, signer2, signer3, writer, observer];
		for (const peer of survivors) {
			expect(peer.status().currentEpoch).toBe(1);
			expect(peer.status().currentAnchorDigest).toBe(seal0Failover.successorAnchorDigest);
			expect(peer.stateDigest()).toBe(seal0Failover.stateDigest);
			expect(peer.foldedState()).toEqual({ phase: "epoch-0-before-crash" });
		}

		// Surviving peers keep writing in Epoch 1 while Leader 0 is still offline!
		await writer.issueOperation({ key: "phase", type: "set", value: "epoch-1-under-leader-1" });
		await writer.issueOperation({ key: "survivorWrite", type: "set", value: 99 });
		await flushMicrotasks();

		// Seal Epoch 1 -> Epoch 2 with Leader 0 still dead (pacemaker fails over again to round 1, Leader 1).
		const seal1Failover = await signer2.sealEpoch({ closeReason: "leader-failover-2", timeoutMs: 10_000 });
		expect(seal1Failover.epoch).toBe(1);
		expect(seal1Failover.successorEpoch).toBe(2);
		expect(seal1Failover.round).toBe(1);
		expect(seal1Failover.leaderId).toBe("signer-1");
		expect(seal1Failover.failoverOccurred).toBe(true);
		expect(seal1Failover.signerIds).toEqual(["signer-1", "signer-2", "signer-3"]);
		await flushMicrotasks();

		// Write in Epoch 2 on surviving peers.
		await writer.issueOperation({ key: "epoch2Live", type: "set", value: "converged" });
		await flushMicrotasks();

		const expectedEpoch2State = {
			epoch2Live: "converged",
			phase: "epoch-1-under-leader-1",
			survivorWrite: 99,
		};
		const expectedEpoch2Digest = signer1.stateDigest();
		for (const peer of survivors) {
			expect(peer.status().currentEpoch).toBe(2);
			expect(peer.status().currentAnchorDigest).toBe(seal1Failover.successorAnchorDigest);
			expect(peer.stateDigest()).toBe(expectedEpoch2Digest);
			expect(peer.foldedState()).toEqual(expectedEpoch2State);
		}

		// Former crashed Leader 0 reopens from Epoch 0 storage, reconnects, and catches up cleanly to Epoch 2!
		mesh.reconnect("signer-0");
		const reopenedSigner0 = await openSignerPeer(0, "-reopen");
		expect(reopenedSigner0.status().currentEpoch).toBe(0);

		const caughtUpEpoch = await reopenedSigner0.requestCatchUp({ timeoutMs: 5_000 });
		await flushMicrotasks();
		expect(caughtUpEpoch).toBe(2);
		expect(reopenedSigner0.status().currentEpoch).toBe(2);
		expect(reopenedSigner0.status().currentAnchorDigest).toBe(seal1Failover.successorAnchorDigest);
		expect(reopenedSigner0.stateDigest()).toBe(expectedEpoch2Digest);
		expect(reopenedSigner0.foldedState()).toEqual(expectedEpoch2State);
		expect(reopenedSigner0.transitions()).toHaveLength(2);
	}, 20_000);

	it("Test 3 (Byzantine Equivocation & Forged Quorum Refusal): rejects conflicting proposals, double-votes, sub-quorum QCs, duplicate signers, tampered signatures, and PrepareQC-as-CommitQC fail-closed while honest signers still seal safely", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ts-drp-ms-bft-byz-"));
		tempDirs.push(dir);

		const signerKeys = [
			deterministicKeyPair("signer-0", 41),
			deterministicKeyPair("signer-1", 42),
			deterministicKeyPair("signer-2", 43),
			deterministicKeyPair("signer-3", 44),
		];
		const authorizedAuthors = new Map<string, Uint8Array>();

		const genesis = buildCertifiedGenesis({
			objectId: "attestedbft:33333333333333333333333333333333",
			profileId: "attested-bft-v1",
			quorum: 3,
			signers: signerKeys,
		});
		const mesh = createInMemoryMultiSignerMesh();

		// Open honest signers 1, 2, 3 and an observer (signer-0 acts as Byzantine leader!).
		const honestSigners: MultiSignerCloseCoordinatorHandle[] = [];
		for (const index of [1, 2, 3]) {
			const key = signerKeys[index];
			const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
			expect(installed.ok).toBe(true);
			if (!installed.ok) return;
			const voteStore = await openNodeSealVoteStore({
				filename: join(dir, `${key.id}.sqlite`),
				initialization: "create",
			});
			closers.push(() => voteStore.close());
			const finality = await createRecoverableFinalitySigner({ seed: key.seed });
			const coordinator = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: installed.trust,
				localSigner: {
					expectedStorageIncarnation: voteStore.observation.incarnation,
					signer: finality.signer,
					signerPublicKey: finality.publicKey,
					store: voteStore.store,
				},
				transport: mesh.connect(key.id),
			});
			closers.push(() => coordinator.close());
			honestSigners.push(coordinator);
		}

		const observerInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
		expect(observerInstalled.ok).toBe(true);
		if (!observerInstalled.ok) return;
		const observer = await createMultiSignerCloseCoordinator({
			authorizedAuthors,
			exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
			exactCanonicalParametersBytes: PARAMETERS_BYTES,
			initialTrust: observerInstalled.trust,
			transport: mesh.connect("observer"),
		});
		closers.push(() => observer.close());

		// Construct TWO conflicting CutValues (cutA vs cutB) for (epoch=0, round=0).
		const makeCut = (
			label: string
		): {
			snapshotBytes: Uint8Array;
			exactCanonicalCutValueBytes: Uint8Array;
			exactCanonicalSuccessorAnchorPreimageBytes: Uint8Array;
			ok: true;
			successorAnchorDigest: string;
			successorEpoch: number;
			valueDigest: string;
		} => {
			const snapshotBytes = encodeCanonical({
				authorSequences: {},
				kind: "drp-multisigner-state-snapshot-v1",
				state: { branch: label },
			});
			const stateDigest = hex(hashDomain("ts-drp/state/v3", snapshotBytes));
			const prepared = prepareCertifiedClose({
				aclDigest: "2".repeat(64),
				archiveIndexRoot: "3".repeat(64),
				blueprintDigest: "4".repeat(64),
				closeReason: label,
				closeSetCount: 0,
				closeSetRoot: ZERO_DIGEST,
				currentTrust: genesis.trust,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalNextSignerSetBytes: genesis.installInput.exactCanonicalSignerSetBytes,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				historyRoot: "5".repeat(64),
				historySize: 0,
				snapshotManifestDigest: hex(
					hashDomain(
						"ts-drp/snapshot-manifest/v3",
						encodeCanonical({
							byteLength: snapshotBytes.byteLength,
							epoch: 0,
							objectId: genesis.trust.objectId,
							stateDigest,
						})
					)
				),
				stateDigest,
			});
			if (!prepared.ok) throw new Error(prepared.reason);
			return { ...prepared, snapshotBytes };
		};

		const cutA = makeCut("branch-A");
		const cutB = makeCut("branch-B");
		expect(cutA.valueDigest).not.toBe(cutB.valueDigest);

		// Sign conflicting votes as Byzantine signer-0 for BOTH cutA and cutB in (epoch=0, round=0)!
		const byzAuthority = openSealAuthority({
			signerPublicKey: signerKeys[0].publicKey,
			trust: genesis.trust,
		});
		expect(byzAuthority.ok).toBe(true);
		if (!byzAuthority.ok) return;
		const byzFinality = await createRecoverableFinalitySigner({ seed: signerKeys[0].seed });

		const signRawVote = (
			signerIdx: number,
			cutBytes: Uint8Array,
			phase: "commit" | "prepare",
			prepareQcBytes?: Uint8Array
		): Promise<{
			exactCanonicalPreimageBytes: Uint8Array;
			proposalHash: string;
			signature: Uint8Array;
			signerId: string;
			valueDigest: string;
			voteDigest: string;
		}> => {
			const key = signerKeys[signerIdx];
			const auth = openSealAuthority({ signerPublicKey: key.publicKey, trust: genesis.trust });
			if (!auth.ok) return Promise.reject(new Error(auth.reason));
			if (prepareQcBytes !== undefined) {
				const verifiedPrep = verifySealQC({ authority: auth.authority, exactCanonicalQcBytes: prepareQcBytes });
				if (!verifiedPrep.ok) return Promise.reject(new Error(verifiedPrep.reason));
			}
			const prep = prepareSealVote({
				authority: auth.authority,
				exactCanonicalCutValueBytes: cutBytes,
				phase,
				round: 0,
			});
			if (!prep.ok) return Promise.reject(new Error(prep.reason));
			const signature = ed25519.sign(prep.registeredDigest, key.seed);
			return Promise.resolve({
				exactCanonicalPreimageBytes: prep.exactCanonicalPreimageBytes,
				proposalHash: prep.proposalHash,
				signature,
				signerId: key.id,
				valueDigest: prep.valueDigest,
				voteDigest: hex(prep.registeredDigest),
			});
		};

		const byzVoteA = await signRawVote(0, cutA.exactCanonicalCutValueBytes, "prepare");
		const byzVoteB = await signRawVote(0, cutB.exactCanonicalCutValueBytes, "prepare");
		const honest1VoteA = await signRawVote(1, cutA.exactCanonicalCutValueBytes, "prepare");
		void byzFinality;

		// --- Part 3b: Forged / Sub-Quorum QC refusal on observer (fail-closed) ---
		// 1) Sub-quorum QC (only 2 of 4 signers when q = 3).
		const subQuorumQcBytes = encodeCanonical({
			epoch: 0,
			kind: "drp-seal-qc",
			objectId: genesis.trust.objectId,
			phase: "commit",
			proposalDigest: cutA.valueDigest,
			proposalHash: byzVoteA.proposalHash,
			round: 0,
			votes: [
				{ signature: hex(byzVoteA.signature), signerId: "signer-0", voteDigest: byzVoteA.voteDigest },
				{ signature: hex(honest1VoteA.signature), signerId: "signer-1", voteDigest: honest1VoteA.voteDigest },
			],
		});
		expect(
			openCertifiedSuccessorTrust({
				currentTrust: genesis.trust,
				exactCanonicalCommitQcBytes: subQuorumQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
			})
		).toEqual({ ok: false, reason: "incorrect-quorum" });

		await observer.ingestMessage({
			kind: "ms-epoch-commit",
			transition: {
				epoch: 0,
				exactCanonicalCommitQcBytes: subQuorumQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
				round: 0,
				snapshotBytes: cutA.snapshotBytes,
				successorAnchorDigest: cutA.successorAnchorDigest,
				successorEpoch: 1,
				valueDigest: cutA.valueDigest,
			},
		});

		// 2) Duplicate-signer QC (3 votes, duplicate signer-0).
		const duplicateSignerQcBytes = encodeCanonical({
			epoch: 0,
			kind: "drp-seal-qc",
			objectId: genesis.trust.objectId,
			phase: "commit",
			proposalDigest: cutA.valueDigest,
			proposalHash: byzVoteA.proposalHash,
			round: 0,
			votes: [
				{ signature: hex(byzVoteA.signature), signerId: "signer-0", voteDigest: byzVoteA.voteDigest },
				{ signature: hex(byzVoteA.signature), signerId: "signer-0", voteDigest: byzVoteA.voteDigest },
				{ signature: hex(honest1VoteA.signature), signerId: "signer-1", voteDigest: honest1VoteA.voteDigest },
			],
		});
		expect(
			openCertifiedSuccessorTrust({
				currentTrust: genesis.trust,
				exactCanonicalCommitQcBytes: duplicateSignerQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
			}).ok
		).toBe(false);

		// 3) Valid 3-of-4 PrepareQC masquerading as CommitQC + tampered-signature CommitQC.
		const honest2VoteA = await signRawVote(2, cutA.exactCanonicalCutValueBytes, "prepare");
		const realPrepareQcBytes = encodeCanonical({
			epoch: 0,
			kind: "drp-seal-qc",
			objectId: genesis.trust.objectId,
			phase: "prepare",
			proposalDigest: cutA.valueDigest,
			proposalHash: byzVoteA.proposalHash,
			round: 0,
			votes: [
				{ signature: hex(byzVoteA.signature), signerId: "signer-0", voteDigest: byzVoteA.voteDigest },
				{ signature: hex(honest1VoteA.signature), signerId: "signer-1", voteDigest: honest1VoteA.voteDigest },
				{ signature: hex(honest2VoteA.signature), signerId: "signer-2", voteDigest: honest2VoteA.voteDigest },
			],
		});
		expect(
			openCertifiedSuccessorTrust({
				currentTrust: genesis.trust,
				exactCanonicalCommitQcBytes: realPrepareQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
			})
		).toEqual({ ok: false, reason: "COMMIT_QC_REQUIRED" });

		await observer.ingestMessage({
			kind: "ms-epoch-commit",
			transition: {
				epoch: 0,
				exactCanonicalCommitQcBytes: realPrepareQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
				round: 0,
				snapshotBytes: cutA.snapshotBytes,
				successorAnchorDigest: cutA.successorAnchorDigest,
				successorEpoch: 1,
				valueDigest: cutA.valueDigest,
			},
		});

		// 4) Tampered Ed25519 signature inside a 3-of-4 CommitQC.
		const commit0 = await signRawVote(0, cutA.exactCanonicalCutValueBytes, "commit", realPrepareQcBytes);
		const commit1 = await signRawVote(1, cutA.exactCanonicalCutValueBytes, "commit", realPrepareQcBytes);
		const commit2 = await signRawVote(2, cutA.exactCanonicalCutValueBytes, "commit", realPrepareQcBytes);
		const tamperedSig = Uint8Array.from(commit2.signature);
		tamperedSig[0] = (tamperedSig[0] ^ 0xff) & 0xff;
		const tamperedCommitQcBytes = encodeCanonical({
			epoch: 0,
			kind: "drp-seal-qc",
			objectId: genesis.trust.objectId,
			phase: "commit",
			proposalDigest: cutA.valueDigest,
			proposalHash: commit0.proposalHash,
			round: 0,
			votes: [
				{ signature: hex(commit0.signature), signerId: "signer-0", voteDigest: commit0.voteDigest },
				{ signature: hex(commit1.signature), signerId: "signer-1", voteDigest: commit1.voteDigest },
				{ signature: hex(tamperedSig), signerId: "signer-2", voteDigest: commit2.voteDigest },
			],
		});
		expect(
			openCertifiedSuccessorTrust({
				currentTrust: genesis.trust,
				exactCanonicalCommitQcBytes: tamperedCommitQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
			})
		).toEqual({ ok: false, reason: "invalid-signature" });

		await observer.ingestMessage({
			kind: "ms-epoch-commit",
			transition: {
				epoch: 0,
				exactCanonicalCommitQcBytes: tamperedCommitQcBytes,
				exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
				round: 0,
				snapshotBytes: cutA.snapshotBytes,
				successorAnchorDigest: cutA.successorAnchorDigest,
				successorEpoch: 1,
				valueDigest: cutA.valueDigest,
			},
		});

		// Observer refused ALL forged / sub-quorum / wrong-phase transitions fail-closed!
		expect(observer.status().currentEpoch).toBe(0);
		expect(observer.rejections().length).toBeGreaterThanOrEqual(3);

		// --- Part 3a: Byzantine Leader 0 equivocation (conflicting proposals & double votes at round 0) ---
		const bundleA = buildProposalBundle({
			authority: byzAuthority.authority,
			epoch: 0,
			exactCanonicalCutValueBytes: cutA.exactCanonicalCutValueBytes,
			leaderVote: {
				exactCanonicalPreimageBytes: byzVoteA.exactCanonicalPreimageBytes,
				signature: byzVoteA.signature,
			},
			objectId: genesis.trust.objectId,
			round: 0,
		});
		const bundleB = buildProposalBundle({
			authority: byzAuthority.authority,
			epoch: 0,
			exactCanonicalCutValueBytes: cutB.exactCanonicalCutValueBytes,
			leaderVote: {
				exactCanonicalPreimageBytes: byzVoteB.exactCanonicalPreimageBytes,
				signature: byzVoteB.signature,
			},
			objectId: genesis.trust.objectId,
			round: 0,
		});
		expect(bundleA.ok && bundleB.ok).toBe(true);
		if (!bundleA.ok || !bundleB.ok) return;

		// Byzantine Leader 0 splits honest signers: sends Proposal A to signer-1, Proposal B to signer-2 & signer-3,
		// AND sends conflicting Proposal B + conflicting vote B to signer-1!
		const proposalAMsg: MultiSignerWireMessage = {
			bundle: bundleA.bundle,
			epoch: 0,
			kind: "ms-proposal",
			proposerId: "signer-0",
			round: 0,
			snapshotBytes: cutA.snapshotBytes,
		};
		const proposalBMsg: MultiSignerWireMessage = {
			bundle: bundleB.bundle,
			epoch: 0,
			kind: "ms-proposal",
			proposerId: "signer-0",
			round: 0,
			snapshotBytes: cutB.snapshotBytes,
		};
		const voteBMsg: MultiSignerWireMessage = {
			carrier: {
				exactCanonicalPreimageBytes: byzVoteB.exactCanonicalPreimageBytes,
				signature: byzVoteB.signature,
			},
			epoch: 0,
			kind: "ms-vote",
			phase: "prepare",
			round: 0,
			signerId: "signer-0",
		};

		// Deliver conflicting proposals to split round 0 and trigger equivocation detection on signer-1.
		await honestSigners[0].ingestMessage(proposalAMsg, "signer-0");
		await honestSigners[0].ingestMessage(proposalBMsg, "signer-0");
		await honestSigners[0].ingestMessage(voteBMsg, "signer-0");
		await honestSigners[1].ingestMessage(proposalBMsg, "signer-0");
		await honestSigners[2].ingestMessage(proposalBMsg, "signer-0");
		await flushMicrotasks();

		// Verify signer-1 caught BOTH proposal-equivocation AND vote-equivocation from Byzantine signer-0!
		const equivocations = honestSigners[0].equivocations();
		expect(equivocations.some((entry) => entry.kind === "proposal-equivocation" && entry.signerId === "signer-0")).toBe(
			true
		);
		expect(equivocations.some((entry) => entry.kind === "vote-equivocation" && entry.signerId === "signer-0")).toBe(
			true
		);

		// Honest signers were NOT split into conflicting epochs; pacemaker rotates to round 1 (honest signer-1)
		// and cleanly seals Epoch 0 -> Epoch 1 with a single unique CommitQC across all honest peers + observer!
		const recoveredSeal = await honestSigners[0].sealEpoch({
			closeReason: "post-byzantine-recovery",
			timeoutMs: 10_000,
		});
		expect(recoveredSeal.epoch).toBe(0);
		expect(recoveredSeal.successorEpoch).toBe(1);
		expect(recoveredSeal.round).toBeGreaterThanOrEqual(0);
		await flushMicrotasks();

		const targetAnchor = recoveredSeal.successorAnchorDigest;
		const targetDigest = recoveredSeal.stateDigest;
		for (const peer of [...honestSigners, observer]) {
			expect(peer.status().currentEpoch).toBe(1);
			expect(peer.status().currentAnchorDigest).toBe(targetAnchor);
			expect(peer.stateDigest()).toBe(targetDigest);
		}
	}, 20_000);
});
