import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import {
	type CertifiedNextSignerEntry,
	createInMemoryMultiSignerMesh,
	createMultiSignerCloseCoordinator,
	type MultiSignerCloseCoordinatorHandle,
	type MultiSignerProfileId,
} from "@ts-drp/node/multisigner-close";
import { type CertifiedAnchorTrust, installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import {
	openCertifiedSuccessorTrust,
	prepareCertifiedClose,
	validateCertifiedSignerRotation,
} from "@ts-drp/protocol-v3/creator-close";
import { openSealAuthority, verifySealQC } from "@ts-drp/protocol-v3/seal";
import { openNodeSealVoteStore } from "../packages/storage-node/src/seal-vote.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
		seed[index] = (byteFill * 37 + index * 19 + 11) & 0xff;
	}
	const publicKey = ed25519.getPublicKey(seed);
	return Object.freeze({
		id,
		publicKey,
		publicKeyHex: hex(publicKey),
		seed,
	});
}

function toSortedSignerSet(keys: readonly TestKeyPair[]): readonly CertifiedNextSignerEntry[] {
	return Object.freeze(
		[...keys]
			.sort((left, right) => Buffer.compare(Buffer.from(left.id, "utf8"), Buffer.from(right.id, "utf8")))
			.map((entry) =>
				Object.freeze({
					publicKey: entry.publicKeyHex,
					signerId: entry.id,
				})
			)
	);
}

function buildCertifiedGenesis(input: Readonly<{
	readonly objectId: string;
	readonly profileId: MultiSignerProfileId;
	readonly quorum: number;
	readonly signers: readonly TestKeyPair[];
}>): Readonly<{
	readonly anchorDigest: string;
	readonly installInput: Readonly<{
		readonly exactCanonicalCertifiedGenesisCertificateBytes: Uint8Array;
		readonly exactCanonicalGenesisAnchorPreimageBytes: Uint8Array;
		readonly exactCanonicalProfileBytes: Uint8Array;
		readonly exactCanonicalSignerSetBytes: Uint8Array;
		readonly pinnedGenesisAnchorDigest: string;
	}>;
	readonly signerSet: readonly CertifiedNextSignerEntry[];
	readonly trust: CertifiedAnchorTrust;
}> {
	const sortedSigners = [...input.signers].sort((left, right) =>
		Buffer.compare(Buffer.from(left.id, "utf8"), Buffer.from(right.id, "utf8"))
	);
	const signerSet = toSortedSignerSet(sortedSigners);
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

async function flushMicrotasks(rounds = 12): Promise<void> {
	for (let index = 0; index < rounds; index++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("Phase 5 Mid-Room Signer Set Promotion, Rotation & Single-Creator->BFT Upgrade (live E2E native)", () => {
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

	it(
		"Test 1 (Mid-room late-joiner promotion + demotion + Creator drop survival + cold catch-up): 3-of-4 [S0,S1,S2,S3] promotes late-joiner P_new and demotes S3 at Epoch 0->1 -> S0 crashes in Epoch 1 -> P_new votes in failover CommitQC sealing Epoch 1->2 -> cold peer catches up 0->1->2",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ts-drp-promo-t1-"));
			tempDirs.push(dir);

			const s0 = deterministicKeyPair("signer-0", 1);
			const s1 = deterministicKeyPair("signer-1", 2);
			const s2 = deterministicKeyPair("signer-2", 3);
			const s3 = deterministicKeyPair("signer-3", 4);
			const pNew = deterministicKeyPair("signer-4-pnew", 5);
			const writerKey = deterministicKeyPair("writer-main", 10);

			const authorizedAuthors = new Map<string, Uint8Array>([
				[writerKey.publicKeyHex, writerKey.publicKey],
				[pNew.publicKeyHex, pNew.publicKey],
			]);

			const genesis = buildCertifiedGenesis({
				objectId: "attestedbft:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				profileId: "attested-bft-v1",
				quorum: 3,
				signers: [s0, s1, s2, s3],
			});
			const mesh = createInMemoryMultiSignerMesh();

			const openPeer = async (
				peerId: string,
				options: Readonly<{
					dbName?: string;
					localAuthor?: TestKeyPair;
					localSigner?: TestKeyPair;
				}> = {}
			): Promise<MultiSignerCloseCoordinatorHandle> => {
				const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
				if (!installed.ok) throw new Error(installed.reason);
				let localSignerCfg:
					| {
							expectedStorageIncarnation: string;
							signer: Awaited<ReturnType<typeof createRecoverableFinalitySigner>>["signer"];
							signerPublicKey: Uint8Array;
							store: Awaited<ReturnType<typeof openNodeSealVoteStore>>["store"];
					  }
					| undefined;
				if (options.localSigner !== undefined) {
					const voteStore = await openNodeSealVoteStore({
						filename: join(dir, `${options.dbName ?? peerId}.sqlite`),
						initialization: "create",
					});
					closers.push(() => voteStore.close());
					const finality = await createRecoverableFinalitySigner({ seed: options.localSigner.seed });
					localSignerCfg = {
						expectedStorageIncarnation: voteStore.observation.incarnation,
						signer: finality.signer,
						signerPublicKey: finality.publicKey,
						store: voteStore.store,
					};
				}
				const coordinator = await createMultiSignerCloseCoordinator({
					authorizedAuthors,
					exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
					exactCanonicalParametersBytes: PARAMETERS_BYTES,
					initialTrust: installed.trust,
					...(options.localAuthor === undefined
						? {}
						: {
								localAuthor: {
									authorId: options.localAuthor.publicKeyHex,
									signRegisteredVertexDigest: (digest) => ed25519.sign(digest, options.localAuthor!.seed),
								},
							}),
					...(localSignerCfg === undefined ? {} : { localSigner: localSignerCfg }),
					transport: mesh.connect(peerId),
				});
				closers.push(() => coordinator.close());
				return coordinator;
			};

			const signer0 = await openPeer(s0.id, { localSigner: s0 });
			const signer1 = await openPeer(s1.id, { localSigner: s1 });
			const signer2 = await openPeer(s2.id, { localSigner: s2 });
			const signer3 = await openPeer(s3.id, { localSigner: s3 });
			const writer = await openPeer("writer-main", { localAuthor: writerKey });

			// Cold observer starts at Epoch 0 and disconnects BEFORE any Epoch 0->1 rotation!
			const coldObserver = await openPeer("cold-observer");
			mesh.disconnect("cold-observer");

			// Active writes in Epoch 0 before late joiner arrives.
			await writer.issueOperation({ key: "round", type: "set", value: "epoch-0-start" });
			await flushMicrotasks();

			// Late-joining player P_new joins mid-Epoch 0 as a writer (not in Epoch 0 signer roster!).
			const pNewPeer = await openPeer(pNew.id, { localAuthor: pNew });
			expect(pNewPeer.status().role).toBe("writer");
			expect(pNewPeer.status().localSignerId).toBeNull();
			await pNewPeer.issueOperation({ key: "lateJoiner", type: "set", value: "p-new-active-in-epoch-0" });
			await flushMicrotasks();

			// Late-joiner P_new provisions its durable SQLite SealStorePort & FinalitySigner custody for promotion!
			const pNewStore = await openNodeSealVoteStore({
				filename: join(dir, `${pNew.id}.sqlite`),
				initialization: "create",
			});
			closers.push(() => pNewStore.close());
			const pNewFinality = await createRecoverableFinalitySigner({ seed: pNew.seed });
			await pNewPeer.attachLocalSigner({
				expectedStorageIncarnation: pNewStore.observation.incarnation,
				signer: pNewFinality.signer,
				signerPublicKey: pNewFinality.publicKey,
				store: pNewStore.store,
			});
			// Still a writer in Epoch 0 until the certified Epoch 0->1 CommitQC rotates the signer set!
			expect(pNewPeer.status().role).toBe("writer");
			expect(pNewPeer.status().localSignerId).toBeNull();

			// Certify Epoch 0 -> Epoch 1 rotating [S0, S1, S2, S3] -> [S0, S1, S2, P_new] (q=3)!
			const rotatedSet = toSortedSignerSet([s0, s1, s2, pNew]);
			const seal0 = await signer0.sealEpoch({
				closeReason: "promote-pnew-demote-s3",
				nextQuorum: 3,
				nextSignerSet: rotatedSet,
			});
			expect(seal0.epoch).toBe(0);
			expect(seal0.successorEpoch).toBe(1);
			expect(seal0.quorum).toBe(3);
			expect(seal0.nextQuorum).toBe(3);
			expect(seal0.nextSignerIds).toEqual([s0.id, s1.id, s2.id, pNew.id]);
			expect(seal0.failoverOccurred).toBe(false);
			await flushMicrotasks();

			// Verify role re-keying across the entire live room!
			expect(pNewPeer.status().currentEpoch).toBe(1);
			expect(pNewPeer.status().role).toBe("signer");
			expect(pNewPeer.status().localSignerId).toBe(pNew.id);
			expect(pNewPeer.status().signerIds).toEqual([s0.id, s1.id, s2.id, pNew.id]);
			// Demoted S3 lost its signing role cleanly!
			expect(signer3.status().currentEpoch).toBe(1);
			expect(signer3.status().role).toBe("observer");
			expect(signer3.status().localSignerId).toBeNull();

			// Epoch 1 writes from both writers under the rotated Epoch 1 anchor!
			await writer.issueOperation({ key: "round", type: "set", value: "epoch-1-post-promotion" });
			await pNewPeer.issueOperation({ key: "pNewEpoch1", type: "set", value: 777 });
			await flushMicrotasks();

			// CRASH & DISCONNECT original Creator S0 in Epoch 1!
			mesh.disconnect(s0.id);
			await signer0.close();

			// Surviving active signers [S1, S2, P_new] seal Epoch 1 -> Epoch 2 via pacemaker failover!
			// Round 0 leader (S0) is dead -> 1000ms pacemaker timeout -> Round 1 leader (S1) collects q=3
			// round-changes & prepare/commit votes INCLUDING newly promoted P_new!
			const seal1 = await pNewPeer.sealEpoch({ closeReason: "creator-drop-survival", timeoutMs: 10_000 });
			expect(seal1.epoch).toBe(1);
			expect(seal1.successorEpoch).toBe(2);
			expect(seal1.round).toBe(1);
			expect(seal1.leaderId).toBe(s1.id);
			expect(seal1.failoverOccurred).toBe(true);
			expect(seal1.quorum).toBe(3);
			expect(seal1.signerIds).toEqual([s1.id, s2.id, pNew.id]);
			await flushMicrotasks();

			// Independently verify BOTH real Ed25519 CommitQCs against their respective epoch trusts!
			const epoch0Transition = pNewPeer.transitions()[0]!;
			const epoch1Transition = pNewPeer.transitions()[1]!;
			const auth0 = openSealAuthority({ signerPublicKey: s0.publicKey, trust: genesis.trust });
			expect(auth0.ok).toBe(true);
			if (auth0.ok) {
				const v0 = verifySealQC({
					authority: auth0.authority,
					exactCanonicalQcBytes: epoch0Transition.exactCanonicalCommitQcBytes,
				});
				expect(v0.ok).toBe(true);
			}
			const trust1 = openCertifiedSuccessorTrust({
				currentTrust: genesis.trust,
				exactCanonicalCommitQcBytes: epoch0Transition.exactCanonicalCommitQcBytes,
				exactCanonicalCutValueBytes: epoch0Transition.exactCanonicalCutValueBytes,
			});
			expect(trust1.ok).toBe(true);
			if (trust1.ok) {
				const auth1 = openSealAuthority({ signerPublicKey: pNew.publicKey, trust: trust1.trust });
				expect(auth1.ok).toBe(true);
				if (auth1.ok) {
					const v1 = verifySealQC({
						authority: auth1.authority,
						exactCanonicalQcBytes: epoch1Transition.exactCanonicalCommitQcBytes,
					});
					expect(v1.ok).toBe(true);
				}
			}

			// Live Epoch 2 write after failover.
			await pNewPeer.issueOperation({ key: "epoch2", type: "set", value: "survived-creator-crash" });
			await flushMicrotasks();

			const expectedEpoch2State = {
				epoch2: "survived-creator-crash",
				lateJoiner: "p-new-active-in-epoch-0",
				pNewEpoch1: 777,
				round: "epoch-1-post-promotion",
			};
			const expectedDigest = pNewPeer.stateDigest();
			for (const peer of [signer1, signer2, signer3, pNewPeer, writer]) {
				expect(peer.status().currentEpoch).toBe(2);
				expect(peer.status().currentAnchorDigest).toBe(seal1.successorAnchorDigest);
				expect(peer.status().signerIds).toEqual([s0.id, s1.id, s2.id, pNew.id]);
				expect(peer.stateDigest()).toBe(expectedDigest);
				expect(peer.foldedState()).toEqual(expectedEpoch2State);
				expect(peer.rejections()).toHaveLength(0);
			}

			// Cold observer reconnects from Epoch 0 and catches up sequentially across Epoch 0->1->2!
			expect(coldObserver.status().currentEpoch).toBe(0);
			mesh.reconnect("cold-observer");
			const caughtUp = await coldObserver.requestCatchUp({ timeoutMs: 5_000 });
			await flushMicrotasks();
			expect(caughtUp).toBe(2);
			expect(coldObserver.status().currentEpoch).toBe(2);
			expect(coldObserver.status().currentAnchorDigest).toBe(seal1.successorAnchorDigest);
			expect(coldObserver.status().signerIds).toEqual([s0.id, s1.id, s2.id, pNew.id]);
			expect(coldObserver.stateDigest()).toBe(expectedDigest);
			expect(coldObserver.foldedState()).toEqual(expectedEpoch2State);
			expect(coldObserver.transitions()).toHaveLength(2);
		},
		20_000
	);

	it(
		"Test 2 (Single-creator 1-of-1 -> 3-of-4 BFT mid-session upgrade): starts attested-bft-v1 [Creator] q=1 -> upgrades at Epoch 0->1 to [Creator,P1,P2,P3] q=3 -> Creator crashes in Epoch 1 -> [P1,P2,P3] run pacemaker failover & seal Epoch 2 -> Creator reopens & catches up cleanly",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ts-drp-promo-t2-solo-bft-"));
			tempDirs.push(dir);

			const creator = deterministicKeyPair("signer-0-creator", 20);
			const p1 = deterministicKeyPair("signer-1-p1", 21);
			const p2 = deterministicKeyPair("signer-2-p2", 22);
			const p3 = deterministicKeyPair("signer-3-p3", 23);

			const authorizedAuthors = new Map<string, Uint8Array>([
				[creator.publicKeyHex, creator.publicKey],
				[p1.publicKeyHex, p1.publicKey],
				[p2.publicKeyHex, p2.publicKey],
				[p3.publicKeyHex, p3.publicKey],
			]);

			const genesis = buildCertifiedGenesis({
				objectId: "attestedbft:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
				profileId: "attested-bft-v1",
				quorum: 1,
				signers: [creator],
			});
			expect(genesis.trust.quorum).toBe(1);
			expect(genesis.trust.signerCount).toBe(1);

			const mesh = createInMemoryMultiSignerMesh();

			const openParticipant = async (
				key: TestKeyPair,
				dbSuffix = ""
			): Promise<MultiSignerCloseCoordinatorHandle> => {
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
					localAuthor: {
						authorId: key.publicKeyHex,
						signRegisteredVertexDigest: (digest) => ed25519.sign(digest, key.seed),
					},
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

			const creatorPeer = await openParticipant(creator);
			const p1Peer = await openParticipant(p1);
			const p2Peer = await openParticipant(p2);
			const p3Peer = await openParticipant(p3);

			const obsInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
			if (!obsInstalled.ok) throw new Error(obsInstalled.reason);
			const observer = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: obsInstalled.trust,
				transport: mesh.connect("observer"),
			});
			closers.push(() => observer.close());

			// In Epoch 0: Creator is sole signer (1-of-1), P1..P3 are active writers with standby signer custody.
			expect(creatorPeer.status().role).toBe("signer");
			expect(creatorPeer.status().quorum).toBe(1);
			for (const peer of [p1Peer, p2Peer, p3Peer]) {
				expect(peer.status().role).toBe("writer");
				expect(peer.status().localSignerId).toBeNull();
			}

			// Epoch 0 operations from Creator and all 3 players.
			await creatorPeer.issueOperation({ key: "mode", type: "set", value: "solo-epoch-0" });
			await p1Peer.issueOperation({ key: "p1Score", type: "set", value: 10 });
			await p2Peer.issueOperation({ key: "p2Score", type: "set", value: 20 });
			await p3Peer.issueOperation({ key: "p3Score", type: "set", value: 30 });
			await flushMicrotasks();

			// Creator seals Epoch 0 -> Epoch 1 upgrading 1-of-1 -> 3-of-4 BFT [Creator, P1, P2, P3]!
			const bftRoster = toSortedSignerSet([creator, p1, p2, p3]);
			const seal0 = await creatorPeer.sealEpoch({
				closeReason: "upgrade-solo-to-3of4-bft",
				nextQuorum: 3,
				nextSignerSet: bftRoster,
			});
			expect(seal0.epoch).toBe(0);
			expect(seal0.successorEpoch).toBe(1);
			expect(seal0.quorum).toBe(1);
			expect(seal0.signerIds).toEqual([creator.id]);
			expect(seal0.nextQuorum).toBe(3);
			expect(seal0.nextSignerIds).toEqual([creator.id, p1.id, p2.id, p3.id]);
			await flushMicrotasks();

			// Verify all 4 participants are now active Epoch 1 BFT signers (q=3)!
			for (const [peer, key] of [
				[creatorPeer, creator],
				[p1Peer, p1],
				[p2Peer, p2],
				[p3Peer, p3],
			] as const) {
				expect(peer.status().currentEpoch).toBe(1);
				expect(peer.status().quorum).toBe(3);
				expect(peer.status().signerCount).toBe(4);
				expect(peer.status().role).toBe("signer");
				expect(peer.status().localSignerId).toBe(key.id);
			}

			// Epoch 1 writes before Creator crashes.
			await p1Peer.issueOperation({ key: "mode", type: "set", value: "bft-3of4-epoch-1" });
			await p2Peer.issueOperation({ key: "p2Score", type: "set", value: 200 });
			await flushMicrotasks();

			// CRASH & DISCONNECT original Creator mid-Epoch 1!
			mesh.disconnect(creator.id);
			await creatorPeer.close();

			// [P1, P2, P3] automatically run pacemaker failover (round 0 timeout -> round 1 leader P1),
			// collect q=3 real Ed25519 votes, and seal & install Epoch 2!
			const seal1 = await p2Peer.sealEpoch({ closeReason: "bft-post-creator-crash", timeoutMs: 10_000 });
			expect(seal1.epoch).toBe(1);
			expect(seal1.successorEpoch).toBe(2);
			expect(seal1.round).toBe(1);
			expect(seal1.leaderId).toBe(p1.id);
			expect(seal1.failoverOccurred).toBe(true);
			expect(seal1.quorum).toBe(3);
			expect(seal1.signerIds).toEqual([p1.id, p2.id, p3.id]);
			await flushMicrotasks();

			// Epoch 2 live write on survivors.
			await p3Peer.issueOperation({ key: "epoch2Bft", type: "set", value: "live-without-creator" });
			await flushMicrotasks();

			const expectedState = {
				epoch2Bft: "live-without-creator",
				mode: "bft-3of4-epoch-1",
				p1Score: 10,
				p2Score: 200,
				p3Score: 30,
			};
			const expectedDigest = p1Peer.stateDigest();
			for (const peer of [p1Peer, p2Peer, p3Peer, observer]) {
				expect(peer.status().currentEpoch).toBe(2);
				expect(peer.status().quorum).toBe(3);
				expect(peer.status().currentAnchorDigest).toBe(seal1.successorAnchorDigest);
				expect(peer.stateDigest()).toBe(expectedDigest);
				expect(peer.foldedState()).toEqual(expectedState);
				expect(peer.rejections()).toHaveLength(0);
			}

			// Former Creator reopens from Epoch 0 storage, reconnects, and catches up across 1-of-1 -> 3-of-4!
			mesh.reconnect(creator.id);
			const reopenedCreator = await openParticipant(creator, "-reopen");
			expect(reopenedCreator.status().currentEpoch).toBe(0);
			expect(reopenedCreator.status().quorum).toBe(1);

			const caughtUpEpoch = await reopenedCreator.requestCatchUp({ timeoutMs: 5_000 });
			await flushMicrotasks();
			expect(caughtUpEpoch).toBe(2);
			expect(reopenedCreator.status().currentEpoch).toBe(2);
			expect(reopenedCreator.status().quorum).toBe(3);
			expect(reopenedCreator.status().signerCount).toBe(4);
			expect(reopenedCreator.status().currentAnchorDigest).toBe(seal1.successorAnchorDigest);
			expect(reopenedCreator.stateDigest()).toBe(expectedDigest);
			expect(reopenedCreator.foldedState()).toEqual(expectedState);
			expect(reopenedCreator.transitions()).toHaveLength(2);
		},
		20_000
	);

	it(
		"Test 3 (delegated-trusted-v1 2-of-3 lobby promotion): 1-of-1 [Creator] -> 2-of-3 [Creator,P1,P2] at Epoch 0->1 -> Creator crashes in Epoch 1 -> [P1,P2] run pacemaker failover & seal Epoch 2 -> Creator reopens & catches up",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ts-drp-promo-t3-2of3-"));
			tempDirs.push(dir);

			const creator = deterministicKeyPair("signer-0-creator", 30);
			const p1 = deterministicKeyPair("signer-1-p1", 31);
			const p2 = deterministicKeyPair("signer-2-p2", 32);

			const authorizedAuthors = new Map<string, Uint8Array>([
				[creator.publicKeyHex, creator.publicKey],
				[p1.publicKeyHex, p1.publicKey],
				[p2.publicKeyHex, p2.publicKey],
			]);

			const genesis = buildCertifiedGenesis({
				objectId: "delegated:cccccccccccccccccccccccccccccccc",
				profileId: "delegated-trusted-v1",
				quorum: 1,
				signers: [creator],
			});
			const mesh = createInMemoryMultiSignerMesh();

			const openParticipant = async (
				key: TestKeyPair,
				dbSuffix = ""
			): Promise<MultiSignerCloseCoordinatorHandle> => {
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
					localAuthor: {
						authorId: key.publicKeyHex,
						signRegisteredVertexDigest: (digest) => ed25519.sign(digest, key.seed),
					},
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

			const creatorPeer = await openParticipant(creator);
			const p1Peer = await openParticipant(p1);
			const p2Peer = await openParticipant(p2);

			await creatorPeer.issueOperation({ key: "lobby", type: "set", value: "created" });
			await p1Peer.issueOperation({ key: "player1", type: "set", value: "joined" });
			await p2Peer.issueOperation({ key: "player2", type: "set", value: "joined" });
			await flushMicrotasks();

			// Promote 1-of-1 -> 2-of-3 under delegated-trusted-v1!
			const seal0 = await creatorPeer.sealEpoch({
				closeReason: "promote-2of3-lobby",
				nextQuorum: 2,
				nextSignerSet: toSortedSignerSet([creator, p1, p2]),
			});
			expect(seal0.quorum).toBe(1);
			expect(seal0.nextQuorum).toBe(2);
			expect(seal0.nextSignerIds).toEqual([creator.id, p1.id, p2.id]);
			await flushMicrotasks();

			expect(p1Peer.status().role).toBe("signer");
			expect(p2Peer.status().role).toBe("signer");
			expect(p1Peer.status().quorum).toBe(2);

			await p1Peer.issueOperation({ key: "turn", type: "set", value: 2 });
			await flushMicrotasks();

			// Creator abruptly crashes/disconnects!
			mesh.disconnect(creator.id);
			await creatorPeer.close();

			// [P1, P2] automatically fail over via pacemaker and seal Epoch 1 -> 2 with 2-of-3 Ed25519 CommitQC!
			const seal1 = await p1Peer.sealEpoch({ closeReason: "2of3-failover", timeoutMs: 10_000 });
			expect(seal1.epoch).toBe(1);
			expect(seal1.successorEpoch).toBe(2);
			expect(seal1.round).toBe(1);
			expect(seal1.leaderId).toBe(p1.id);
			expect(seal1.failoverOccurred).toBe(true);
			expect(seal1.quorum).toBe(2);
			expect(seal1.signerIds).toEqual([p1.id, p2.id]);
			await flushMicrotasks();

			await p2Peer.issueOperation({ key: "afterCrash", type: "set", value: "ok" });
			await flushMicrotasks();

			const expectedDigest = p1Peer.stateDigest();
			expect(p2Peer.stateDigest()).toBe(expectedDigest);

			// Former Creator reopens & catches up cleanly to Epoch 2.
			mesh.reconnect(creator.id);
			const reopenedCreator = await openParticipant(creator, "-reopen");
			const caughtUp = await reopenedCreator.requestCatchUp({ timeoutMs: 5_000 });
			await flushMicrotasks();
			expect(caughtUp).toBe(2);
			expect(reopenedCreator.status().quorum).toBe(2);
			expect(reopenedCreator.stateDigest()).toBe(expectedDigest);
			expect(reopenedCreator.foldedState()).toEqual({
				afterCrash: "ok",
				lobby: "created",
				player1: "joined",
				player2: "joined",
				turn: 2,
			});
		},
		20_000
	);

	it(
		"Test 4 (Direct Creator Handoff 1-of-1 [Creator] -> 1-of-1 [NewHost] under delegated-trusted-v1): transfers sole authority -> old Creator's Epoch 1 vote is rejected as removed signer -> NewHost seals Epoch 1->2 cleanly after Creator disconnects",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ts-drp-promo-t4-handoff-"));
			tempDirs.push(dir);

			const creator = deterministicKeyPair("creator-0", 40);
			const newHost = deterministicKeyPair("new-host-1", 41);
			const authorizedAuthors = new Map<string, Uint8Array>([
				[creator.publicKeyHex, creator.publicKey],
				[newHost.publicKeyHex, newHost.publicKey],
			]);

			const genesis = buildCertifiedGenesis({
				objectId: "delegated:dddddddddddddddddddddddddddddddd",
				profileId: "delegated-trusted-v1",
				quorum: 1,
				signers: [creator],
			});
			const mesh = createInMemoryMultiSignerMesh();

			const openHost = async (key: TestKeyPair): Promise<MultiSignerCloseCoordinatorHandle> => {
				const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
				if (!installed.ok) throw new Error(installed.reason);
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
					localAuthor: {
						authorId: key.publicKeyHex,
						signRegisteredVertexDigest: (digest) => ed25519.sign(digest, key.seed),
					},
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

			const creatorPeer = await openHost(creator);
			const newHostPeer = await openHost(newHost);
			const obsInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
			if (!obsInstalled.ok) throw new Error(obsInstalled.reason);
			const observer = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: obsInstalled.trust,
				transport: mesh.connect("observer"),
			});
			closers.push(() => observer.close());

			await creatorPeer.issueOperation({ key: "host", type: "set", value: "creator-0" });
			await flushMicrotasks();

			// Direct 1-of-1 -> 1-of-1 Creator handoff to NewHost!
			const seal0 = await creatorPeer.sealEpoch({
				closeReason: "direct-host-handoff",
				nextQuorum: 1,
				nextSignerSet: toSortedSignerSet([newHost]),
			});
			expect(seal0.quorum).toBe(1);
			expect(seal0.signerIds).toEqual([creator.id]);
			expect(seal0.nextQuorum).toBe(1);
			expect(seal0.nextSignerIds).toEqual([newHost.id]);
			await flushMicrotasks();

			// Creator lost signer role; NewHost gained sole signer role!
			expect(creatorPeer.status().role).toBe("writer");
			expect(creatorPeer.status().localSignerId).toBeNull();
			expect(newHostPeer.status().role).toBe("signer");
			expect(newHostPeer.status().localSignerId).toBe(newHost.id);
			// Old creator cannot open Epoch 1 SealAuthority!
			expect(
				openSealAuthority({ signerPublicKey: creator.publicKey, trust: newHostPeer.currentTrust() })
			).toEqual({ ok: false, reason: "signer-not-authorized" });

			// Craft & inject an unauthorized Epoch 1 vote signed by removed creator-0 into newHostPeer!
			const fakeCutDigest = "9".repeat(64);
			const fakeProposalHash = hex(
				hashDomain(
					"ts-drp/seal-proposal/v3",
					encodeCanonical({
						epoch: 1,
						kind: "drp-seal-proposal",
						objectId: genesis.trust.objectId,
						round: 0,
						valueDigest: fakeCutDigest,
					})
				)
			);
			const forgedVotePreimage = encodeCanonical({
				epoch: 1,
				kind: "drp-seal-vote",
				objectId: genesis.trust.objectId,
				phase: "prepare",
				proposalDigest: fakeCutDigest,
				proposalHash: fakeProposalHash,
				round: 0,
				signerId: creator.id,
			});
			const forgedSig = ed25519.sign(hashDomain("ts-drp/seal-vote/v3", forgedVotePreimage), creator.seed);
			await newHostPeer.ingestMessage({
				carrier: {
					exactCanonicalPreimageBytes: forgedVotePreimage,
					signature: forgedSig,
				},
				epoch: 1,
				kind: "ms-vote",
				phase: "prepare",
				round: 0,
				signerId: creator.id,
			});
			expect(newHostPeer.rejections().some((r) => r.reason === "unauthorized-signer")).toBe(true);

			// Old Creator disconnects -> NewHost writes & seals Epoch 1 -> 2 cleanly at round 0!
			mesh.disconnect(creator.id);
			await creatorPeer.close();

			await newHostPeer.issueOperation({ key: "host", type: "set", value: "new-host-1" });
			await flushMicrotasks();

			const seal1 = await newHostPeer.sealEpoch({ closeReason: "new-host-seal" });
			expect(seal1.epoch).toBe(1);
			expect(seal1.successorEpoch).toBe(2);
			expect(seal1.round).toBe(0);
			expect(seal1.failoverOccurred).toBe(false);
			expect(seal1.leaderId).toBe(newHost.id);
			expect(seal1.quorum).toBe(1);
			expect(seal1.signerIds).toEqual([newHost.id]);
			await flushMicrotasks();

			expect(observer.status().currentEpoch).toBe(2);
			expect(observer.status().signerIds).toEqual([newHost.id]);
			expect(observer.stateDigest()).toBe(newHostPeer.stateDigest());
			expect(observer.foldedState()).toEqual({ host: "new-host-1" });
		},
		15_000
	);

	it(
		"Test 5 (Automatic Backup Host 1-of-2 under delegated-trusted-v1): 1-of-1 [Creator] adds BackupHost at Epoch 0->1 ([Creator,BackupHost], q=1) -> Creator crashes without warning in Epoch 1 -> BackupHost automatically fails over at round 1 and seals Epoch 1->2",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ts-drp-promo-t5-backup-1of2-"));
			tempDirs.push(dir);

			const creator = deterministicKeyPair("creator-0", 50);
			const backup = deterministicKeyPair("host-1-backup", 51);
			const authorizedAuthors = new Map<string, Uint8Array>([
				[creator.publicKeyHex, creator.publicKey],
				[backup.publicKeyHex, backup.publicKey],
			]);

			const genesis = buildCertifiedGenesis({
				objectId: "delegated:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
				profileId: "delegated-trusted-v1",
				quorum: 1,
				signers: [creator],
			});
			const mesh = createInMemoryMultiSignerMesh();

			const openHost = async (key: TestKeyPair): Promise<MultiSignerCloseCoordinatorHandle> => {
				const installed = installCertifiedAnchorTrustRoot(genesis.installInput);
				if (!installed.ok) throw new Error(installed.reason);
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
					localAuthor: {
						authorId: key.publicKeyHex,
						signRegisteredVertexDigest: (digest) => ed25519.sign(digest, key.seed),
					},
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

			const creatorPeer = await openHost(creator);
			const backupPeer = await openHost(backup);
			const obsInstalled = installCertifiedAnchorTrustRoot(genesis.installInput);
			if (!obsInstalled.ok) throw new Error(obsInstalled.reason);
			const observer = await createMultiSignerCloseCoordinator({
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: obsInstalled.trust,
				transport: mesh.connect("observer"),
			});
			closers.push(() => observer.close());

			await creatorPeer.issueOperation({ key: "status", type: "set", value: "primary-online" });
			await flushMicrotasks();

			// Creator enrolls trusted BackupHost into 1-of-2 signer set at Epoch 0->1!
			const seal0 = await creatorPeer.sealEpoch({
				closeReason: "add-backup-host-1of2",
				nextQuorum: 1,
				nextSignerSet: toSortedSignerSet([creator, backup]),
			});
			expect(seal0.quorum).toBe(1);
			expect(seal0.nextQuorum).toBe(1);
			expect(seal0.nextSignerIds).toEqual([creator.id, backup.id]);
			await flushMicrotasks();

			expect(backupPeer.status().role).toBe("signer");
			expect(backupPeer.status().quorum).toBe(1);
			expect(backupPeer.status().signerCount).toBe(2);

			await backupPeer.issueOperation({ key: "status", type: "set", value: "backup-taking-over" });
			await flushMicrotasks();

			// Creator abruptly crashes without warning!
			mesh.disconnect(creator.id);
			await creatorPeer.close();

			// Round 0 leader (creator-0) is dead -> pacemaker times out round 0 (1000ms) ->
			// BackupHost automatically enters round 1, collects 1-of-2 NewRoundCertificate, and seals Epoch 2!
			const seal1 = await backupPeer.sealEpoch({ closeReason: "automatic-backup-takeover", timeoutMs: 10_000 });
			expect(seal1.epoch).toBe(1);
			expect(seal1.successorEpoch).toBe(2);
			expect(seal1.round).toBe(1);
			expect(seal1.leaderId).toBe(backup.id);
			expect(seal1.failoverOccurred).toBe(true);
			expect(seal1.quorum).toBe(1);
			expect(seal1.signerIds).toEqual([backup.id]);
			await flushMicrotasks();

			expect(observer.status().currentEpoch).toBe(2);
			expect(observer.stateDigest()).toBe(backupPeer.stateDigest());
			expect(observer.foldedState()).toEqual({ status: "backup-taking-over" });
			expect(observer.rejections()).toHaveLength(0);
		},
		20_000
	);

	it(
		"Test 6 (Demotion & Adversarial Fail-Closed Checks): rejects removed former signer votes/QCs, rejects invalid nextSignerSet/thresholds before signing/adopting, and refuses direct Epoch 1->2 CommitQC skipping Epoch 0->1 rotation",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ts-drp-promo-t6-adv-"));
			tempDirs.push(dir);

			const s0 = deterministicKeyPair("signer-0", 60);
			const s1 = deterministicKeyPair("signer-1", 61);
			const s2 = deterministicKeyPair("signer-2", 62);
			const s3 = deterministicKeyPair("signer-3", 63);
			const pNew = deterministicKeyPair("signer-4-pnew", 64);

			const bftGenesis = buildCertifiedGenesis({
				objectId: "attestedbft:ffffffffffffffffffffffffffffffff",
				profileId: "attested-bft-v1",
				quorum: 3,
				signers: [s0, s1, s2, s3],
			});
			const delegatedGenesis = buildCertifiedGenesis({
				objectId: "delegated:ffffffffffffffffffffffffffffffff",
				profileId: "delegated-trusted-v1",
				quorum: 1,
				signers: [s0],
			});

			// --- 6a: Invalid nextSignerSet & thresholds rejected fail-closed BEFORE signing/adopting ---
			const duplicateSet = [
				{ publicKey: s0.publicKeyHex, signerId: s0.id },
				{ publicKey: s0.publicKeyHex, signerId: s0.id },
				{ publicKey: s1.publicKeyHex, signerId: s1.id },
				{ publicKey: s2.publicKeyHex, signerId: s2.id },
			];
			const unsortedSet = [
				{ publicKey: s1.publicKeyHex, signerId: s1.id },
				{ publicKey: s0.publicKeyHex, signerId: s0.id },
				{ publicKey: s2.publicKeyHex, signerId: s2.id },
				{ publicKey: s3.publicKeyHex, signerId: s3.id },
			];
			const valid4 = toSortedSignerSet([s0, s1, s2, s3]);
			const valid3 = toSortedSignerSet([s0, s1, s2]);
			const valid2 = toSortedSignerSet([s0, s1]);

			// Protocol-v3 validation rejects every invalid set & threshold fail-closed!
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical([]),
					fallbackQuorum: 3,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_SIGNER_SET" });
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(duplicateSet),
					fallbackQuorum: 3,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_SIGNER_SET" });
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(unsortedSet),
					fallbackQuorum: 3,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_SIGNER_SET" });
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid4),
					fallbackQuorum: 3,
					nextQuorum: 0,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid4),
					fallbackQuorum: 3,
					nextQuorum: 5,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });
			// Strict BFT rejects q=2 for N=4, 2-of-3, and 1-of-2 under attested-bft-v1!
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid4),
					fallbackQuorum: 3,
					nextQuorum: 2,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid3),
					fallbackQuorum: 3,
					nextQuorum: 2,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid2),
					fallbackQuorum: 3,
					nextQuorum: 1,
					profileId: "attested-bft-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });
			// Meanwhile delegated-trusted-v1 cleanly accepts 2-of-3 and 1-of-2 while rejecting q=0 and q>N!
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid3),
					fallbackQuorum: 1,
					nextQuorum: 2,
					profileId: "delegated-trusted-v1",
				}).ok
			).toBe(true);
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid2),
					fallbackQuorum: 1,
					nextQuorum: 1,
					profileId: "delegated-trusted-v1",
				}).ok
			).toBe(true);
			expect(
				validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid3),
					fallbackQuorum: 1,
					nextQuorum: 4,
					profileId: "delegated-trusted-v1",
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });

			// prepareCertifiedClose also rejects invalid nextSignerSet & threshold fail-closed!
			const emptySnap = encodeCanonical({ authorSequences: {}, kind: "drp-multisigner-state-snapshot-v1", state: {} });
			const emptyStateDigest = hex(hashDomain("ts-drp/state/v3", emptySnap));
			expect(
				prepareCertifiedClose({
					aclDigest: "2".repeat(64),
					archiveIndexRoot: "3".repeat(64),
					blueprintDigest: "4".repeat(64),
					closeReason: "bad-bft-quorum",
					closeSetCount: 0,
					closeSetRoot: ZERO_DIGEST,
					currentTrust: bftGenesis.trust,
					exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
					exactCanonicalNextSignerSetBytes: encodeCanonical(valid4),
					exactCanonicalParametersBytes: PARAMETERS_BYTES,
					historyRoot: "5".repeat(64),
					historySize: 0,
					nextQuorum: 2,
					snapshotManifestDigest: "6".repeat(64),
					stateDigest: emptyStateDigest,
				})
			).toEqual({ ok: false, reason: "INVALID_NEXT_QUORUM" });
			void delegatedGenesis;

			// Live coordinator tests: open live BFT cluster [S0, S1, S2, S3] + P_new + cold reopening peer!
			const mesh = createInMemoryMultiSignerMesh();
			const openBftPeer = async (key: TestKeyPair): Promise<MultiSignerCloseCoordinatorHandle> => {
				const installed = installCertifiedAnchorTrustRoot(bftGenesis.installInput);
				if (!installed.ok) throw new Error(installed.reason);
				const voteStore = await openNodeSealVoteStore({
					filename: join(dir, `${key.id}.sqlite`),
					initialization: "create",
				});
				closers.push(() => voteStore.close());
				const finality = await createRecoverableFinalitySigner({ seed: key.seed });
				const coordinator = await createMultiSignerCloseCoordinator({
					authorizedAuthors: new Map(),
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

			const signer0 = await openBftPeer(s0);
			const signer1 = await openBftPeer(s1);
			const signer2 = await openBftPeer(s2);
			const signer3 = await openBftPeer(s3);
			const pNewPeer = await openBftPeer(pNew);

			// Live sealEpoch strictly refuses invalid nextSignerSet & invalid thresholds BEFORE signing!
			await expect(signer0.sealEpoch({ nextSignerSet: [] })).rejects.toThrow("INVALID_NEXT_SIGNER_SET");
			await expect(signer0.sealEpoch({ nextSignerSet: duplicateSet })).rejects.toThrow("INVALID_NEXT_SIGNER_SET");
			await expect(signer0.sealEpoch({ nextQuorum: 0, nextSignerSet: valid4 })).rejects.toThrow("INVALID_NEXT_QUORUM");
			await expect(signer0.sealEpoch({ nextQuorum: 5, nextSignerSet: valid4 })).rejects.toThrow("INVALID_NEXT_QUORUM");
			await expect(signer0.sealEpoch({ nextQuorum: 2, nextSignerSet: valid4 })).rejects.toThrow("INVALID_NEXT_QUORUM");
			await expect(signer0.sealEpoch({ nextQuorum: 2, nextSignerSet: valid3 })).rejects.toThrow("INVALID_NEXT_QUORUM");
			expect(signer0.status().currentEpoch).toBe(0);

			// Injected ms-close-intent with invalid threshold is rejected fail-closed!
			await signer1.ingestMessage({
				closeReason: "forged-bad-rotation",
				epoch: 0,
				exactCanonicalNextSignerSetBytes: encodeCanonical(valid4),
				kind: "ms-close-intent",
				nextQuorum: 2,
			});
			expect(signer1.rejections().some((r) => r.reason === "INVALID_NEXT_QUORUM")).toBe(true);
			expect(signer1.status().currentEpoch).toBe(0);

			// Now cleanly rotate Epoch 0 -> 1 removing S3 and promoting P_new!
			const rotatedSet = toSortedSignerSet([s0, s1, s2, pNew]);
			const seal0 = await signer0.sealEpoch({
				closeReason: "demote-s3",
				nextQuorum: 3,
				nextSignerSet: rotatedSet,
			});
			expect(seal0.successorEpoch).toBe(1);
			await flushMicrotasks();

			// --- 6b: Removed former signer S3's Epoch 1 vote is strictly rejected fail-closed ---
			expect(signer3.status().role).toBe("observer");
			expect(signer3.status().localSignerId).toBeNull();
			expect(openSealAuthority({ signerPublicKey: s3.publicKey, trust: signer0.currentTrust() })).toEqual({
				ok: false,
				reason: "signer-not-authorized",
			});
			const bogusCutDigest = "a".repeat(64);
			const bogusProposalHash = hex(
				hashDomain(
					"ts-drp/seal-proposal/v3",
					encodeCanonical({
						epoch: 1,
						kind: "drp-seal-proposal",
						objectId: bftGenesis.trust.objectId,
						round: 0,
						valueDigest: bogusCutDigest,
					})
				)
			);
			const s3Epoch1VoteBytes = encodeCanonical({
				epoch: 1,
				kind: "drp-seal-vote",
				objectId: bftGenesis.trust.objectId,
				phase: "prepare",
				proposalDigest: bogusCutDigest,
				proposalHash: bogusProposalHash,
				round: 0,
				signerId: s3.id,
			});
			const s3Epoch1Sig = ed25519.sign(hashDomain("ts-drp/seal-vote/v3", s3Epoch1VoteBytes), s3.seed);
			await signer0.ingestMessage({
				carrier: {
					exactCanonicalPreimageBytes: s3Epoch1VoteBytes,
					signature: s3Epoch1Sig,
				},
				epoch: 1,
				kind: "ms-vote",
				phase: "prepare",
				round: 0,
				signerId: s3.id,
			});
			expect(signer0.rejections().some((r) => r.reason === "unauthorized-signer")).toBe(true);

			// Removed former signer S3's Epoch 1 proposal is also strictly rejected fail-closed!
			const forgedProposalBytes = encodeCanonical({
				epoch: 1,
				kind: "drp-seal-proposal",
				objectId: bftGenesis.trust.objectId,
				round: 0,
				valueDigest: bogusCutDigest,
			});
			const rejBeforeProposal = signer0.rejections().length;
			await signer0.ingestMessage({
				bundle: {
					exactCanonicalCutValueBytes: signer0.transitions()[0]!.exactCanonicalCutValueBytes,
					exactCanonicalLeaderVotePreimageBytes: s3Epoch1VoteBytes,
					exactCanonicalProposalBytes: forgedProposalBytes,
					leaderVoteSignature: s3Epoch1Sig,
				},
				epoch: 1,
				kind: "ms-proposal",
				proposerId: s3.id,
				round: 0,
				snapshotBytes: emptySnap,
			});
			expect(signer0.rejections().length).toBeGreaterThan(rejBeforeProposal);

			// Seal Epoch 1 -> 2 using rotated roster [S0, S1, S2, P_new]!
			const seal1 = await signer0.sealEpoch({ closeReason: "post-demotion-epoch-2" });
			expect(seal1.successorEpoch).toBe(2);
			await flushMicrotasks();

			// --- 6c: Reopening cold peer at Epoch 0 strictly refuses direct Epoch 1->2 CommitQC skipping Epoch 0->1 ---
			const epoch0Transition = signer0.transitions()[0]!;
			const epoch1Transition = signer0.transitions()[1]!;
			expect(
				openCertifiedSuccessorTrust({
					currentTrust: bftGenesis.trust,
					exactCanonicalCommitQcBytes: epoch1Transition.exactCanonicalCommitQcBytes,
					exactCanonicalCutValueBytes: epoch1Transition.exactCanonicalCutValueBytes,
				})
			).toEqual({ ok: false, reason: "CERTIFIED_VALUE_MISMATCH" });

			const coldInstalled = installCertifiedAnchorTrustRoot(bftGenesis.installInput);
			if (!coldInstalled.ok) throw new Error(coldInstalled.reason);
			const coldPeer = await createMultiSignerCloseCoordinator({
				authorizedAuthors: new Map(),
				exactCanonicalAvailabilityPolicyBytes: AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: PARAMETERS_BYTES,
				initialTrust: coldInstalled.trust,
				transport: mesh.connect("cold-skip-test"),
			});
			closers.push(() => coldPeer.close());
			mesh.disconnect("cold-skip-test");

			// Direct injection of Epoch 1->2 transition onto Epoch 0 peer is strictly refused fail-closed!
			await coldPeer.ingestMessage({ kind: "ms-epoch-commit", transition: epoch1Transition });
			expect(coldPeer.status().currentEpoch).toBe(0);
			expect(coldPeer.rejections().some((r) => r.reason === "EPOCH_GAP")).toBe(true);

			// Applying Epoch 0->1 first, then Epoch 1->2 sequentially succeeds and converges!
			await coldPeer.ingestMessage({ kind: "ms-epoch-commit", transition: epoch0Transition });
			expect(coldPeer.status().currentEpoch).toBe(1);
			expect(coldPeer.status().signerIds).toEqual([s0.id, s1.id, s2.id, pNew.id]);
			await coldPeer.ingestMessage({ kind: "ms-epoch-commit", transition: epoch1Transition });
			expect(coldPeer.status().currentEpoch).toBe(2);
			expect(coldPeer.status().currentAnchorDigest).toBe(seal1.successorAnchorDigest);
			expect(coldPeer.stateDigest()).toBe(signer0.stateDigest());
			void signer2;
			void pNewPeer;
		},
		20_000
	);
});
