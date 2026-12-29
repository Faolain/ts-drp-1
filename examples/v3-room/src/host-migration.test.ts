import "fake-indexeddb/auto";

import { Keychain } from "@ts-drp/keychain";
import { resolveCertifiedSigners } from "@ts-drp/protocol-v3/creator-close";
import { openSealAuthority, verifySealQC } from "@ts-drp/protocol-v3/seal";
import { Message, MessageType } from "@ts-drp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { V3_ROOM_HOST_OUT_OF_REACH_NOTICE } from "./direct-connection.js";
import {
	createV3RoomHostMigrationChannel,
	createV3RoomHostMigrationController,
	type HostMigrationState,
	V3_ROOM_HOST_GONE_NOTICE,
	type V3RoomHostMigrationChannel,
	type V3RoomHostMigrationController,
	type V3RoomHostMigrationIdentity,
	type V3RoomHostMigrationNode,
} from "./host-migration.js";

interface TestMesh {
	connect(peerId: string): V3RoomHostMigrationChannel;
	disconnect(peerId: string): void;
}

function createTestMesh(): TestMesh {
	const listeners = new Map<string, Set<(sender: string, bytes: Uint8Array) => void>>();
	const connectHooks = new Map<string, Set<(peerId: string) => void>>();
	const disconnectHooks = new Map<string, Set<(peerId: string) => void>>();
	const connected = new Set<string>();

	const notifyConnected = (joinedPeerId: string): void => {
		for (const other of connected) {
			if (other === joinedPeerId) continue;
			for (const cb of connectHooks.get(other) ?? []) {
				queueMicrotask(() => cb(joinedPeerId));
			}
			for (const cb of connectHooks.get(joinedPeerId) ?? []) {
				queueMicrotask(() => cb(other));
			}
		}
	};

	const notifyDisconnected = (leftPeerId: string): void => {
		for (const other of connected) {
			if (other === leftPeerId) continue;
			for (const cb of disconnectHooks.get(other) ?? []) {
				queueMicrotask(() => cb(leftPeerId));
			}
		}
	};

	return Object.freeze({
		connect(peerId: string): V3RoomHostMigrationChannel {
			if (!listeners.has(peerId)) listeners.set(peerId, new Set());
			if (!connectHooks.has(peerId)) connectHooks.set(peerId, new Set());
			if (!disconnectHooks.has(peerId)) disconnectHooks.set(peerId, new Set());
			connected.add(peerId);
			notifyConnected(peerId);
			return Object.freeze({
				localPeerId: peerId,
				peers: () => [...connected].filter((id) => id !== peerId),
				send(targetPeerId: string, bytes: Uint8Array): Promise<void> {
					if (!connected.has(peerId) || !connected.has(targetPeerId)) {
						return Promise.reject(new Error(`PEER_UNREACHABLE(${targetPeerId})`));
					}
					const payload = Uint8Array.from(bytes);
					for (const listener of listeners.get(targetPeerId) ?? []) {
						queueMicrotask(() => {
							if (connected.has(targetPeerId)) listener(peerId, payload);
						});
					}
					return Promise.resolve();
				},
				listen(listener: (sender: string, bytes: Uint8Array) => void): () => void {
					const set = listeners.get(peerId) ?? new Set();
					listeners.set(peerId, set);
					set.add(listener);
					return () => set.delete(listener);
				},
				onPeerConnected(listener: (otherPeerId: string) => void): () => void {
					const set = connectHooks.get(peerId) ?? new Set();
					connectHooks.set(peerId, set);
					set.add(listener);
					return () => set.delete(listener);
				},
				onPeerDisconnected(listener: (otherPeerId: string) => void): () => void {
					const set = disconnectHooks.get(peerId) ?? new Set();
					disconnectHooks.set(peerId, set);
					set.add(listener);
					return () => set.delete(listener);
				},
				close(): void {
					connected.delete(peerId);
					listeners.get(peerId)?.clear();
					connectHooks.get(peerId)?.clear();
					disconnectHooks.get(peerId)?.clear();
				},
			});
		},
		disconnect(peerId: string): void {
			if (!connected.delete(peerId)) return;
			notifyDisconnected(peerId);
		},
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function hexBytes(hexString: string): Uint8Array {
	const out = new Uint8Array(hexString.length / 2);
	for (let i = 0; i < out.length; i += 1) {
		out[i] = Number.parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

describe("V3RoomHostMigrationController: real Ed25519 CommitQC signer rotation & failover", () => {
	const controllers: V3RoomHostMigrationController[] = [];
	const keychains: Keychain[] = [];

	afterEach(async () => {
		while (controllers.length > 0) {
			const c = controllers.pop();
			if (c !== undefined) await c.close().catch(() => undefined);
		}
		while (keychains.length > 0) {
			const k = keychains.pop();
			if (k !== undefined) await k.stop().catch(() => undefined);
		}
	});

	async function spawnPeer(
		mesh: TestMesh,
		options: Readonly<{
			readonly withoutCustody?: boolean;
			epochCloserPresent?(): boolean;
			readonly heartbeatIntervalMs?: number;
			hostOutOfReach?(): boolean;
			readonly initialProfileId?: "attested-bft-v1" | "delegated-trusted-v1";
			readonly isCreator: boolean;
			readonly objectId: string;
			readonly peerId: string;
			readonly seed: string;
		}>
	): Promise<
		Readonly<{ readonly controller: V3RoomHostMigrationController; readonly identity: V3RoomHostMigrationIdentity }>
	> {
		const keychain = new Keychain({ private_key_seed: options.seed });
		await keychain.start();
		keychains.push(keychain);
		const identity: V3RoomHostMigrationIdentity = Object.freeze({
			localAuthorId: keychain.localAuthorId,
			localPeerId: options.peerId,
			acquireFinalitySigner: () => keychain.acquireLocalAuthorFinalitySigner(),
			signDigest: (digest: Uint8Array) => keychain.signWithLocalAuthor(digest),
		});
		const controller = createV3RoomHostMigrationController({
			browserCustody: {
				custodyMode: "fate-shared-webcrypto",
				...(!options.withoutCustody && { correlatedEvictionTrustLabel: "Test browser quorum accepts eviction stalls" }),
			},
			channel: mesh.connect(options.peerId),
			disconnectDebounceMs: 60,
			...(options.epochCloserPresent === undefined ? {} : { epochCloserPresent: options.epochCloserPresent }),
			...(options.hostOutOfReach === undefined ? {} : { hostOutOfReach: options.hostOutOfReach }),
			heartbeatIntervalMs: options.heartbeatIntervalMs ?? 200,
			identity,
			...(options.initialProfileId === undefined ? {} : { initialProfileId: options.initialProfileId }),
			isCreator: options.isCreator,
			leaderTimeoutMs: 600,
			objectId: options.objectId,
		});
		controllers.push(controller);
		await controller.start();
		return Object.freeze({ controller, identity });
	}

	it("starts solo and hears peers while a persistence prompt is pending", async () => {
		vi.stubGlobal("navigator", { storage: { persist: () => new Promise(() => {}) } });
		try {
			const mesh = createTestMesh(),
				objectId = crypto.randomUUID();
			const { controller } = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "host", seed: "prompt-host" });
			await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer", seed: "prompt-peer" });
			await waitFor(() => controller.state().availablePeers.length === 1);
			expect(controller.state()).toMatchObject({ ready: true, quorum: 1, quorumPeerIds: [] });
			expect(controller.state().custodyHealth).toBeUndefined();
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("re-admits a peer whose hello arrived long before its room subscription", async () => {
		const mesh = createTestMesh(),
			objectId = crypto.randomUUID();
		let subscribed = false;
		const hostMesh: TestMesh = {
			...mesh,
			connect: (peerId) => {
				const channel = mesh.connect(peerId);
				return { ...channel, peers: () => (subscribed ? channel.peers() : []) };
			},
		};
		const { controller } = await spawnPeer(hostMesh, { isCreator: true, objectId, peerId: "host", seed: "late-host" });
		const { controller: peer } = await spawnPeer(mesh, {
			isCreator: false,
			objectId,
			peerId: "peer",
			seed: "late-peer",
		});
		await waitFor(() => peer.state().ready && controller.state().availablePeers.length === 1);
		// Longer than the disconnect debounce plus a heartbeat: the host has now marked the peer disconnected.
		await new Promise((resolve) => setTimeout(resolve, 600));
		subscribed = true;
		await waitFor(() => controller.state().availablePeers[0]?.connected === true, 3_000, "peer re-admission");
		expect((await controller.addBackupHost()).signerPeers).toContain("peer");
	});
	it("skips a connected peer without a quorum key when selecting two backups", async () => {
		const mesh = createTestMesh(),
			objectId = crypto.randomUUID();
		const { controller } = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "host", seed: "selection-host" });
		for (const peerId of ["a", "b", "c"])
			await spawnPeer(mesh, {
				isCreator: false,
				objectId,
				peerId,
				seed: "selection-" + peerId,
				withoutCustody: peerId === "a",
			});
		await waitFor(
			() => controller.state().quorumPeerIds.length === 2 && controllers.every((peer) => peer.state().ready)
		);
		expect(controller.state().availablePeers).toHaveLength(3);
		expect(controller.state().quorumPeerIds).toEqual(["b", "c"]);
		expect((await controller.upgradeToLobbyQuorum()).signerPeers).not.toContain("a");
	});
	it("elects no host in name only while nobody present can close the room, and goes on when the creator returns", async () => {
		const mesh = createTestMesh();
		const objectId = crypto.randomUUID();
		let present = true;
		const creator = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "host", seed: "gone-host" });
		const backup = await spawnPeer(mesh, {
			epochCloserPresent: () => present,
			isCreator: false,
			objectId,
			peerId: "peer",
			seed: "gone-peer",
		});
		await waitFor(() => creator.controller.state().availablePeers.length === 1 && backup.controller.state().ready);
		await creator.controller.addBackupHost();
		await waitFor(() => backup.controller.state().localRole === "backup");
		expect(backup.controller.state().readOnlyNotice).toBeNull();

		// The network can list a closed tab as connected for seconds: silence alone elects nobody either.
		mesh.disconnect("host");
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(backup.controller.state()).toMatchObject({ epoch: 1, failoverActive: false, readOnlyNotice: null });

		present = false;
		await waitFor(() => backup.controller.state().readOnlyNotice === V3_ROOM_HOST_GONE_NOTICE, 5_000, "the notice");
		// Twice the leader timeout.
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(backup.controller.state()).toMatchObject({ epoch: 1, failoverActive: false, localRole: "backup" });
		expect(backup.controller.epochsClosable()).toBe(false);
		await expect(backup.controller.sealEpoch()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
		await expect(backup.controller.triggerFailover()).rejects.toThrow(V3_ROOM_HOST_GONE_NOTICE);
		expect(backup.controller.state().epoch).toBe(1);

		present = true;
		await waitFor(() => backup.controller.state().readOnlyNotice === null, 5_000, "the room going on");
	});
	it("still fails over from a host that can be replaced: the creator is present, a later host left", async () => {
		const mesh = createTestMesh();
		const objectId = crypto.randomUUID();
		const spawn = (peerId: string, isCreator: boolean): ReturnType<typeof spawnPeer> =>
			spawnPeer(mesh, { epochCloserPresent: () => true, isCreator, objectId, peerId, seed: `later-${peerId}` });
		const creator = await spawn("host", true);
		const later = await spawn("a-later-host", false);
		const backup = await spawn("b-backup", false);
		await waitFor(
			() =>
				creator.controller.state().availablePeers.length === 2 && later.controller.state().availablePeers.length === 2
		);
		await creator.controller.handoffHost("a-later-host");
		await waitFor(() => later.controller.isLocalHostAuthority());
		await later.controller.addBackupHost("b-backup");
		await waitFor(() => backup.controller.state().localRole === "backup");
		mesh.disconnect("a-later-host");
		await waitFor(() => backup.controller.state().failoverActive, 12_000, "failover");
		expect(backup.controller.isLocalHostAuthority()).toBe(true);
	}, 20_000);
	it("lets a member that joined before it reached the creator write as soon as the creator is there", async () => {
		let present = false;
		const { controller } = await spawnPeer(createTestMesh(), {
			epochCloserPresent: () => present,
			isCreator: false,
			objectId: crypto.randomUUID(),
			peerId: "peer",
			seed: "early-peer",
		});
		expect(controller.epochsClosable()).toBe(false);
		present = true;
		expect(controller.epochsClosable()).toBe(true);
		await waitFor(() => controller.state().readOnlyNotice === null, 2_000, "the notice gone");
	});
	it("ends read-only at the connection to the creator, before its room subscription and any heartbeat", async () => {
		const connected: string[] = [];
		const connections = new Set<(peerId: string) => void>();
		const sendMessage = vi.fn(() => Promise.resolve());
		const node = {
			keychain: undefined,
			messageQueueManager: { close: (): void => undefined, subscribe: (): void => undefined },
			networkNode: {
				getAllPeers: () => connected,
				peerId: "peer",
				sendMessage,
				subscribeToPeerConnections: (listener: (peerId: string) => void): (() => void) => {
					connections.add(listener);
					return () => connections.delete(listener);
				},
			},
		} as unknown as V3RoomHostMigrationNode;
		const objectId = crypto.randomUUID();
		const { controller } = await spawnPeer(
			{ connect: () => createV3RoomHostMigrationChannel(node, objectId, () => []), disconnect: () => undefined },
			{
				epochCloserPresent: () => connected.includes("host"),
				heartbeatIntervalMs: 60_000,
				isCreator: false,
				objectId,
				peerId: "peer",
				seed: "late-subscription-peer",
			}
		);
		expect(controller.state().readOnlyNotice).toBe(V3_ROOM_HOST_GONE_NOTICE);
		connected.push("host");
		for (const listener of connections) listener("host");
		await waitFor(() => controller.state().readOnlyNotice === null, 1_000, "the notice gone");
		// A connected peer that is not in the room is still not written to.
		expect(sendMessage).not.toHaveBeenCalled();
	});
	it("says that the host is out of reach, not gone, while the host still answers", async () => {
		let answers = false;
		const { controller } = await spawnPeer(createTestMesh(), {
			epochCloserPresent: () => false,
			hostOutOfReach: () => answers,
			isCreator: false,
			objectId: crypto.randomUUID(),
			peerId: "peer",
			seed: "blocked-peer",
		});
		const notices: (string | null)[] = [];
		controller.subscribe((state) => notices.push(state.readOnlyNotice));
		expect(controller.state().readOnlyNotice).toBe(V3_ROOM_HOST_GONE_NOTICE);
		answers = true;
		await waitFor(() => notices.at(-1) === V3_ROOM_HOST_OUT_OF_REACH_NOTICE, 2_000, "the reason to change");
		await expect(controller.sealEpoch()).rejects.toThrow(V3_ROOM_HOST_OUT_OF_REACH_NOTICE);
		answers = false;
		await waitFor(() => notices.at(-1) === V3_ROOM_HOST_GONE_NOTICE, 2_000, "the host to be gone");
	});
	it("does not turn read-only for an absence shorter than the disconnect debounce", async () => {
		let present = true;
		const { controller } = await spawnPeer(createTestMesh(), {
			epochCloserPresent: () => present,
			isCreator: false,
			objectId: crypto.randomUUID(),
			peerId: "peer",
			seed: "flap-peer",
		});
		const seen: (string | null)[] = [];
		controller.subscribe((state) => {
			if (seen.at(-1) !== state.readOnlyNotice) seen.push(state.readOnlyNotice);
		});
		const flap = async (): Promise<void> => {
			for (let i = 0; i < 6; i += 1) {
				present = !present;
				controller.epochsClosable();
				await new Promise((resolve) => setTimeout(resolve, 15));
			}
		};
		await flap();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(controller.epochsClosable()).toBe(true);
		expect(seen.filter((notice) => notice !== null)).toEqual([]);

		present = false;
		await waitFor(() => !controller.epochsClosable(), 2_000, "read-only");
		present = true;
		expect(controller.epochsClosable(), "at once").toBe(true);
		await waitFor(() => controller.state().readOnlyNotice === null, 2_000, "the notice gone");
		expect(seen.filter((notice, index) => index > 0 || notice !== null)).toEqual([V3_ROOM_HOST_GONE_NOTICE, null]);
	});
	it("Mode 1: Add Backup Co-Host (1-of-2, delegated-trusted-v1) -> Creator drops abruptly -> automatic pacemaker failover -> Backup promotes to leader and seals Epoch 1->2 & 2->3", async () => {
		const mesh = createTestMesh();
		const objectId = `hm-unit-backup-${Date.now()}`;
		const creator = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "peer-creator-m1", seed: "m1-creator" });
		const backup = await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer-backup-m1", seed: "m1-backup" });

		await waitFor(
			() => creator.controller.state().availablePeers.some((p) => p.peerId === "peer-backup-m1" && p.connected),
			5_000,
			"creator sees backup peer"
		);
		await waitFor(() => backup.controller.state().ready, 5_000, "backup installs genesis");

		const trustBefore = creator.controller.currentTrust();
		if (trustBefore === null) throw new Error("expected initial trust root");
		expect(creator.controller.state().topologyLabel).toBe("1-of-1 Solo");
		expect(creator.controller.state().localRole).toBe("leader");
		expect(backup.controller.state().localRole).toBe("member");

		// 1. Creator promotes Backup to 1-of-2 Backup Co-Host
		const afterPromote = await creator.controller.addBackupHost("peer-backup-m1");
		expect(afterPromote.profileId).toBe("delegated-trusted-v1");
		expect(afterPromote.epoch).toBe(1);
		expect(afterPromote.quorum).toBe(1);
		expect(afterPromote.signerIds.length).toBe(2);
		expect(afterPromote.topologyLabel).toBe("1-of-2 Backup");
		expect(afterPromote.localRole).toBe("leader");

		// Verify real Ed25519 CommitQC on Epoch 0->1 independently
		const t0 = creator.controller.transitions()[0];
		expect(t0).toBeDefined();
		const epoch0Auth = openSealAuthority({
			signerPublicKey: hexBytes(creator.identity.localAuthorId),
			trust: trustBefore,
		});
		expect(epoch0Auth.ok).toBe(true);
		if (epoch0Auth.ok && t0 !== undefined) {
			const verifiedQc0 = verifySealQC({
				authority: epoch0Auth.authority,
				exactCanonicalQcBytes: t0.exactCanonicalCommitQcBytes,
			});
			expect(verifiedQc0.ok).toBe(true);
			if (verifiedQc0.ok) {
				expect(verifiedQc0.phase).toBe("commit");
				expect(verifiedQc0.round).toBe(0);
			}
		}

		await waitFor(
			() => backup.controller.state().epoch === 1 && backup.controller.state().localRole === "backup",
			5_000,
			"backup adopts 1-of-2 Epoch 1"
		);
		expect(backup.controller.state().topologyLabel).toBe("1-of-2 Backup");

		// Capture Epoch 1 trust on Backup before Creator crashes so we can verify failover CommitQC independently
		const epoch1Trust = backup.controller.currentTrust();
		if (epoch1Trust === null) throw new Error("expected epoch 1 trust on backup");

		// 2. Abruptly disconnect & close Creator -> Backup automatically runs pacemaker failover!
		mesh.disconnect("peer-creator-m1");
		await creator.controller.close();

		await waitFor(
			() => backup.controller.state().epoch >= 2 && backup.controller.state().failoverActive,
			12_000,
			"backup completes automatic pacemaker failover"
		);

		const afterFailover: HostMigrationState = backup.controller.state();
		expect(afterFailover.epoch).toBe(2);
		expect(afterFailover.failoverCount).toBe(1);
		expect(afterFailover.failoverActive).toBe(true);
		expect(afterFailover.localRole).toBe("leader");
		expect(afterFailover.lastTransition?.failoverOccurred).toBe(true);
		expect(afterFailover.lastTransition?.round).toBe(1);
		expect(backup.controller.isLocalHostAuthority()).toBe(true);

		// Independently verify the real Ed25519 CommitQC produced at failover round=1!
		const tFailover = backup.controller.transitions()[1];
		expect(tFailover).toBeDefined();
		const epoch1Auth = openSealAuthority({
			signerPublicKey: hexBytes(backup.identity.localAuthorId),
			trust: epoch1Trust,
		});
		expect(epoch1Auth.ok).toBe(true);
		if (epoch1Auth.ok && tFailover !== undefined) {
			const verifiedFailoverQc = verifySealQC({
				authority: epoch1Auth.authority,
				exactCanonicalQcBytes: tFailover.exactCanonicalCommitQcBytes,
			});
			expect(verifiedFailoverQc.ok).toBe(true);
			if (verifiedFailoverQc.ok) {
				expect(verifiedFailoverQc.phase).toBe("commit");
				expect(verifiedFailoverQc.round).toBe(1);
			}
		}

		// 3. Backup continues operating and seals Epoch 2->3 cleanly!
		await backup.controller.recordOperation({ key: "block:11:11", type: "set", value: "beacon" });
		const epoch3State = await backup.controller.sealEpoch("post-failover-seal");
		expect(epoch3State.epoch).toBe(3);
		expect(epoch3State.localRole).toBe("leader");
	}, 25_000);

	it("Mode 2: Upgrade to 2-of-3 Lobby Quorum (delegated-trusted-v1) -> Creator drops -> surviving [P1, P2] run pacemaker failover (q=2, round=1) and seal Epoch 1->2", async () => {
		const mesh = createTestMesh();
		const objectId = `hm-unit-quorum23-${Date.now()}`;
		const creator = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "peer-creator-m2", seed: "m2-creator" });
		const p1 = await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer-a-m2", seed: "m2-p1" });
		const p2 = await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer-b-m2", seed: "m2-p2" });

		await waitFor(
			() =>
				creator.controller.state().quorumPeerIds.length === 2 &&
				p1.controller.state().ready &&
				p2.controller.state().ready,
			5_000,
			"all 3 peers ready"
		);

		const promoted = await creator.controller.upgradeToLobbyQuorum(["peer-a-m2", "peer-b-m2"]);
		expect(promoted.profileId).toBe("delegated-trusted-v1");
		expect(promoted.epoch).toBe(1);
		expect(promoted.quorum).toBe(2);
		expect(promoted.signerIds.length).toBe(3);
		expect(promoted.topologyLabel).toBe("2-of-3 Quorum");

		await waitFor(
			() => p1.controller.state().epoch === 1 && p2.controller.state().epoch === 1,
			5_000,
			"p1 and p2 adopt 2-of-3 Epoch 1"
		);
		expect(p1.controller.state().localRole).toBe("signer");
		expect(p2.controller.state().localRole).toBe("signer");

		const epoch1Trust = p1.controller.currentTrust();
		if (epoch1Trust === null) throw new Error("expected epoch 1 trust on p1");

		// Creator crashes abruptly -> surviving [P1, P2] run real 2-of-3 pacemaker failover!
		mesh.disconnect("peer-creator-m2");
		await creator.controller.close();

		await waitFor(
			() => p1.controller.state().epoch === 2 && p2.controller.state().epoch === 2,
			15_000,
			"surviving 2-of-3 peers fail over to Epoch 2"
		);

		expect(p1.controller.state().failoverActive).toBe(true);
		expect(p1.controller.state().failoverCount).toBe(1);
		expect(p1.controller.state().localRole).toBe("leader");
		expect(p2.controller.state().failoverActive).toBe(true);
		expect(p2.controller.state().failoverCount).toBe(1);

		// Verify real 2-signature CommitQC independently
		const tFailover = p1.controller.transitions()[1];
		const roster = resolveCertifiedSigners(epoch1Trust);
		if (!roster.ok) throw new Error(roster.reason);
		const enrolled = roster.signers.find((entry) => entry.signerId === p1.controller.state().localSignerId);
		if (!enrolled) throw new Error("missing certified voter");
		expect(enrolled.publicKey).not.toBe(p1.identity.localAuthorId);
		const auth1 = openSealAuthority({ signerPublicKey: enrolled.publicKeyBytes, trust: epoch1Trust });
		expect(auth1.ok).toBe(true);
		if (auth1.ok && tFailover !== undefined) {
			const verified = verifySealQC({
				authority: auth1.authority,
				exactCanonicalQcBytes: tFailover.exactCanonicalCommitQcBytes,
			});
			expect(verified.ok).toBe(true);
			if (verified.ok) {
				expect(verified.round).toBe(1);
				expect(verified.phase).toBe("commit");
			}
		}
	}, 25_000);

	it("Mode 3: Upgrade to 3-of-4 BFT (attested-bft-v1, strict floor(2N/3)+1) -> Creator drops -> surviving [P1, P2, P3] run BFT pacemaker failover (q=3, round=1) and seal Epoch 1->2", async () => {
		const mesh = createTestMesh();
		const objectId = `hm-unit-bft34-${Date.now()}`;
		// Starts on default delegated-trusted-v1 (just like the live browser UI!) and upgrades cleanly to attested-bft-v1!
		const creator = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "peer-creator-m3", seed: "m3-creator" });
		const p1 = await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer-a-m3", seed: "m3-p1" });
		const p2 = await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer-b-m3", seed: "m3-p2" });
		const p3 = await spawnPeer(mesh, { isCreator: false, objectId, peerId: "peer-c-m3", seed: "m3-p3" });

		await waitFor(
			() =>
				creator.controller.state().quorumPeerIds.length === 3 &&
				p1.controller.state().ready &&
				p2.controller.state().ready &&
				p3.controller.state().ready,
			5_000,
			"all 4 peers ready"
		);

		const bftState = await creator.controller.upgradeToBft(["peer-a-m3", "peer-b-m3", "peer-c-m3"]);
		expect(bftState.profileId).toBe("attested-bft-v1");
		expect(bftState.epoch).toBe(1);
		expect(bftState.quorum).toBe(3);
		expect(bftState.signerIds.length).toBe(4);
		expect(bftState.topologyLabel).toBe("3-of-4 BFT");

		await waitFor(
			() =>
				p1.controller.state().profileId === "attested-bft-v1" &&
				p1.controller.state().epoch === 1 &&
				p2.controller.state().epoch === 1 &&
				p3.controller.state().epoch === 1,
			8_000,
			"all 3 peers adopt 3-of-4 BFT Epoch 1"
		);

		const epoch1Trust = p1.controller.currentTrust();
		if (epoch1Trust === null) throw new Error("expected epoch 1 trust on p1");

		// Creator drops -> surviving 3 signers [P1, P2, P3] run strict BFT q=3 failover!
		mesh.disconnect("peer-creator-m3");
		await creator.controller.close();

		await waitFor(
			() => p1.controller.state().epoch === 2 && p2.controller.state().epoch === 2 && p3.controller.state().epoch === 2,
			15_000,
			"3-of-4 BFT survivors fail over to Epoch 2"
		);

		expect(p1.controller.state().profileId).toBe("attested-bft-v1");
		expect(p1.controller.state().failoverActive).toBe(true);
		expect(p1.controller.state().failoverCount).toBe(1);
		expect(p1.controller.state().localRole).toBe("leader");

		// Independently verify real 3-signature BFT CommitQC!
		const tFailover = p1.controller.transitions()[1];
		const roster = resolveCertifiedSigners(epoch1Trust);
		if (!roster.ok) throw new Error(roster.reason);
		const enrolled = roster.signers.find((entry) => entry.signerId === p1.controller.state().localSignerId);
		if (!enrolled) throw new Error("missing certified voter");
		expect(enrolled.publicKey).not.toBe(p1.identity.localAuthorId);
		const auth1 = openSealAuthority({ signerPublicKey: enrolled.publicKeyBytes, trust: epoch1Trust });
		expect(auth1.ok).toBe(true);
		if (auth1.ok && tFailover !== undefined) {
			const verified = verifySealQC({
				authority: auth1.authority,
				exactCanonicalQcBytes: tFailover.exactCanonicalCommitQcBytes,
			});
			expect(verified.ok).toBe(true);
			if (verified.ok) {
				expect(verified.round).toBe(1);
				expect(verified.phase).toBe("commit");
			}
		}
	}, 30_000);

	it("Mode 4: Direct Host Handoff (1-of-1) -> sole authority transfers to NewHost -> old Creator rejected fail-closed -> NewHost seals Epoch 1->2", async () => {
		const mesh = createTestMesh();
		const objectId = `hm-unit-handoff-${Date.now()}`;
		const creator = await spawnPeer(mesh, { isCreator: true, objectId, peerId: "peer-creator-m4", seed: "m4-creator" });
		const newHost = await spawnPeer(mesh, {
			isCreator: false,
			objectId,
			peerId: "peer-newhost-m4",
			seed: "m4-newhost",
		});

		await waitFor(
			() =>
				creator.controller.state().availablePeers.some((p) => p.peerId === "peer-newhost-m4" && p.connected) &&
				newHost.controller.state().ready,
			5_000,
			"creator and newHost connected"
		);

		const afterHandoff = await creator.controller.handoffHost("peer-newhost-m4");
		expect(afterHandoff.epoch).toBe(1);
		expect(afterHandoff.quorum).toBe(1);
		expect(afterHandoff.signerIds.length).toBe(1);
		expect(afterHandoff.localRole).toBe("member");
		expect(afterHandoff.topologyLabel).toBe("1-of-1 Solo");
		expect(creator.controller.isLocalHostAuthority()).toBe(false);

		// Old Creator is strictly rejected fail-closed at BOTH protocol authority and controller level!
		const creatorEpoch1Trust = creator.controller.currentTrust();
		if (creatorEpoch1Trust === null) throw new Error("expected epoch 1 trust on old creator");
		const oldCreatorEpoch1Auth = openSealAuthority({
			signerPublicKey: hexBytes(creator.identity.localAuthorId),
			trust: creatorEpoch1Trust,
		});
		expect(oldCreatorEpoch1Auth.ok).toBe(false);
		if (!oldCreatorEpoch1Auth.ok) {
			expect(oldCreatorEpoch1Auth.reason).toBe("signer-not-authorized");
		}
		await expect(creator.controller.sealEpoch("old-creator-forbidden")).rejects.toThrow("NOT_AUTHORIZED_SIGNER");

		// NewHost becomes sole leader and seals Epoch 1->2 cleanly even after old Creator disconnects!
		await waitFor(
			() => newHost.controller.state().epoch === 1 && newHost.controller.state().localRole === "leader",
			5_000,
			"newHost promotes to sole leader"
		);
		expect(newHost.controller.isLocalHostAuthority()).toBe(true);

		mesh.disconnect("peer-creator-m4");
		await creator.controller.close();

		const sealedByNewHost = await newHost.controller.sealEpoch("new-host-sole-seal");
		expect(sealedByNewHost.epoch).toBe(2);
		expect(sealedByNewHost.localRole).toBe("leader");
		expect(sealedByNewHost.lastTransition?.failoverOccurred).toBe(false);
	}, 20_000);
});

describe("migration queue during room open", () => {
	it.each(["start", "close"])("keeps an early hello on the room queue until %s", async (action) => {
		const handlers = new Map<string, (message: Message) => void | Promise<void>>();
		const node = {
			networkNode: { peerId: "local", getAllPeers: () => [], sendMessage: () => Promise.resolve() },
			messageQueueManager: {
				subscribe: (id: string, handler: (message: Message) => void | Promise<void>): void => {
					handlers.set(id, handler);
				},
				close: (id: string): void => {
					handlers.delete(id);
				},
			},
		} as unknown as V3RoomHostMigrationNode;
		const channel = createV3RoomHostMigrationChannel(node, "room");
		const listener = vi.fn();
		const objectId = "ts-drp-v3-host-migration/room";
		const send = handlers.get(objectId);
		if (!send) throw new Error("Missing migration queue");
		const frame = Message.create({
			sender: "member",
			type: MessageType.MESSAGE_TYPE_CUSTOM,
			objectId,
			data: Uint8Array.of(42),
		});
		const pending = send(frame);
		expect(listener).not.toHaveBeenCalled();
		if (action === "close") channel.close();
		channel.listen(listener);
		await pending;
		if (action === "close") expect(listener).not.toHaveBeenCalled();
		else expect(listener).toHaveBeenCalledWith("member", frame.data);
		channel.close();
		expect(handlers.size).toBe(0);
	});
});
