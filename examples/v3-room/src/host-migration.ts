/**
 * Shared browser-ready mid-room host-migration and signer-rotation controller.
 *
 * The certified V3 room session owns votes, adoption and settlement. This controller
 * binds the browser identity and the authenticated `/drp/message`
 * channel with real durable IndexedDB (or injected) `SealStorePort` custody.
 *
 * Supports all 4 live mid-room host-migration actions:
 * 1. Add Backup Co-Host (`1-of-2`, `delegated-trusted-v1`) with automatic pacemaker failover
 * 2. Upgrade to `2-of-3` Lobby Quorum (`delegated-trusted-v1`)
 * 3. Upgrade to `3-of-4` BFT (`attested-bft-v1`, strict `floor(2N/3)+1`)
 * 4. Direct Host Handoff (`1-of-1` transfer of sole authority to a remote peer)
 *
 * These actions rotate the signers of a certified chain beside the room. The room's own epochs are
 * closed under the signer set of its genesis, which no action changes, so a new host here cannot
 * close them. While nobody who can is present (`epochCloserPresent`), the room is read-only for
 * every member and no action runs (`HostMigrationState.readOnlyNotice`).
 */
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	type CertifiedEpochTransition,
	type CertifiedNextSignerEntry,
	type CertifiedV3RoomSession,
	type MultiSignerCloseCoordinatorStatus,
	type MultiSignerLocalSignerConfig,
	type MultiSignerProfileId,
	type MultiSignerRoomTransport,
	type MultiSignerSealResult,
	type MultiSignerWireMessage,
} from "@ts-drp/node/multisigner-close";
import { createV3RoomSession } from "@ts-drp/node/v3-room";
import { type CertifiedAnchorTrust, installCertifiedAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { validateCertifiedSignerRotation } from "@ts-drp/protocol-v3/creator-close";
import { type AheDurableStore, createMemoryAheDurableStore } from "@ts-drp/storage";
import { createBrowserAheDurableStore } from "@ts-drp/storage-browser";
import {
	type BrowserVoterCustodyHealth,
	type ExternalVoteWitness,
	openBrowserQuorumVoter,
} from "@ts-drp/storage-browser/seal-signing";
import { openBrowserSealVoteStore } from "@ts-drp/storage-browser/seal-vote";
import { Message, MessageType } from "@ts-drp/types";

import { V3_ROOM_HOST_OUT_OF_REACH_NOTICE } from "./direct-connection.js";
import { v3RoomCreatorPeer } from "./successor-delivery.js";

const ZERO_DIGEST = "0".repeat(64);
const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/u;
const textEncoder = new TextEncoder();

const HOST_MIGRATION_FRAME_MAX_BYTES = 256 * 1024;
const SEND_TIMEOUT_MS = 6_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 700;
const DEFAULT_LEADER_TIMEOUT_MS = 2_200;
const DEFAULT_DISCONNECT_DEBOUNCE_MS = 180;
const CREATOR_SIGNER_PREFIX = "0-";
const DEFAULT_GENESIS_ACK_TIMEOUT_MS = 8_000;
const MAX_BUFFERED_WIRE_PER_GEN = 128;

/** What every member sees while nobody present can close the room's epochs. */
export const V3_ROOM_HOST_GONE_NOTICE =
	"The host has left. This room can only be viewed until the host comes back. " +
	"Changes made just before the host left are kept on this device and are saved when the host returns.";

const CERTIFIED_PARAMETERS_BYTES = encodeCanonical({
	maxDependencies: 32,
	maxEpochBytes: 1_048_576,
	maxEpochVertices: 1024,
	maxPendingBytes: 8_388_608,
	maxPendingEntries: 4096,
	maxSnapshotBytes: 16_777_216,
	snapshotChunkBytes: 65_536,
});

const CERTIFIED_AVAILABILITY_POLICY_BYTES = encodeCanonical({
	kind: "drp-availability-policy",
	minLocalCopies: 1,
	minMirrors: 0,
	minRollbackGenerations: 2,
	protocolMajor: 3,
});

export type HostMigrationLocalRole = "leader" | "signer" | "backup" | "member";
export type HostMigrationTopologyKind = "solo-1of1" | "backup-1of2" | "quorum-2of3" | "bft-3of4" | "custom";
export type HostMigrationActionKind = "backup-1of2" | "quorum-2of3" | "bft-3of4" | "handoff-1of1" | "failover" | "seal";

export interface HostMigrationPeerInfo {
	readonly peerId: string;
	readonly publicKeyHex: string;
	readonly signerId: string;
	readonly connected: boolean;
}

export interface HostMigrationTransitionRecord {
	readonly action: HostMigrationActionKind;
	readonly epoch: number;
	readonly successorEpoch: number;
	readonly round: number;
	readonly failoverOccurred: boolean;
	readonly leaderId: string;
	readonly quorum: number;
	readonly nextQuorum: number;
	readonly signerIds: readonly string[];
	readonly nextSignerIds: readonly string[];
	readonly qcDigest: string;
	readonly successorAnchorDigest: string;
	readonly elapsedMs: number;
	readonly timestampMs: number;
}

export interface HostMigrationState {
	readonly ready: boolean;
	readonly profileId: MultiSignerProfileId;
	readonly epoch: number;
	readonly quorum: number;
	readonly signerIds: readonly string[];
	readonly signerPeers: readonly string[];
	readonly localPeerId: string;
	readonly custodyHealth?: BrowserVoterCustodyHealth;
	readonly localSignerId: string;
	readonly localRole: HostMigrationLocalRole;
	readonly topology: HostMigrationTopologyKind;
	readonly topologyLabel: string;
	readonly failoverCount: number;
	readonly failoverActive: boolean;
	readonly lastTransition: HostMigrationTransitionRecord | null;
	readonly quorumPeerIds: readonly string[];
	readonly availablePeers: readonly HostMigrationPeerInfo[];
	readonly pendingAction: HostMigrationActionKind | null;
	/**
	 * Why the room is read-only while nobody present can close its epochs, else null: V3_ROOM_HOST_GONE_NOTICE,
	 * or V3_ROOM_HOST_OUT_OF_REACH_NOTICE when the host is online but cannot be reached directly.
	 */
	readonly readOnlyNotice: string | null;
	readonly error: string | null;
}

export type HostMigrationSealStoreHandle = Readonly<{
	close(): Promise<void>;
	observation: Readonly<{ readonly incarnation: string }>;
	store: MultiSignerLocalSignerConfig["store"];
}>;

export type HostMigrationSealStoreFactory = (
	scope: Readonly<{ readonly databaseName: string; readonly generation: number; readonly objectId: string }>
) => Promise<HostMigrationSealStoreHandle>;

export interface V3RoomHostMigrationIdentity {
	readonly localAuthorId: string;
	readonly localPeerId: string;
	acquireFinalitySigner(): Promise<MultiSignerLocalSignerConfig["signer"]>;
	signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

export interface V3RoomHostMigrationNode {
	readonly keychain: Readonly<{
		readonly localAuthorId: string;
		acquireLocalAuthorFinalitySigner(): Promise<MultiSignerLocalSignerConfig["signer"]>;
		signWithLocalAuthor(registeredDigest: Uint8Array): Promise<Uint8Array>;
	}>;
	readonly networkNode: Readonly<{
		peerId: string;
		getAllPeers(): string[];
		sendMessage(peerId: string, message: Message, options?: { readonly signal?: AbortSignal }): Promise<void>;
		subscribeToPeerConnections?(handler: (peerId: string) => void): () => void;
		subscribeToPeerDisconnects?(handler: (peerId: string) => void): () => void;
		getBootstrapNodes?(): string[];
		getPeersWithoutDirectPath?(): readonly string[];
	}>;
	readonly messageQueueManager: Readonly<{
		subscribe(queueId: string, handler: (message: Message) => void | Promise<void>): void;
		close(queueId: string): void;
	}>;
}

export interface V3RoomHostMigrationChannel {
	readonly localPeerId: string;
	peers(): readonly string[];
	send(peerId: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
	listen(listener: (sender: string, bytes: Uint8Array) => void): () => void;
	onPeerConnected?(listener: (peerId: string) => void): () => void;
	onPeerDisconnected?(listener: (peerId: string) => void): () => void;
	infrastructure?(peerId: string): boolean;
	close(): void;
}

export interface CreateV3RoomHostMigrationControllerInput {
	readonly allowProfileSwitch?: boolean;
	readonly autoFailover?: boolean;
	readonly channel: V3RoomHostMigrationChannel;
	readonly disconnectDebounceMs?: number;
	/**
	 * Whether someone who can close the room's epochs is present now: this peer or a connected one that
	 * holds a finality key of the room's signer set. Only the creator does today (the successor
	 * delivery's `creatorReachable`). Absent: the certified chain is the room, and its signers close it.
	 */
	epochCloserPresent?(): boolean;
	/** Whether the host is online although no direct connection to it can be made. */
	hostOutOfReach?(): boolean;
	readonly heartbeatIntervalMs?: number;
	readonly identity: V3RoomHostMigrationIdentity;
	readonly initialProfileId?: MultiSignerProfileId;
	readonly isCreator: boolean;
	readonly leaderTimeoutMs?: number;
	readonly objectId: string;
	onStateChange?(state: HostMigrationState): void;
	readonly openSealStore?: HostMigrationSealStoreFactory;
	readonly browserCustody?: Readonly<
		| { custodyMode: "fate-shared-webcrypto"; correlatedEvictionTrustLabel?: string }
		| { custodyMode: "external-witness"; witness: ExternalVoteWitness }
	>;
}

export interface V3RoomHostMigrationController {
	addBackupHost(targetPeerId?: string): Promise<HostMigrationState>;
	/** Throws the read-only notice when nobody present can close the room's epochs. */
	assertEpochsClosable(): void;
	close(): Promise<void>;
	coordinatorStatus(): MultiSignerCloseCoordinatorStatus | null;
	currentTrust(): CertifiedAnchorTrust | null;
	/**
	 * Whether the room's epochs can be closed: `epochCloserPresent`, but an absence counts only once it
	 * has lasted the disconnect debounce. The rollover policy's `creatorReachable`.
	 */
	epochsClosable(): boolean;
	handoffHost(targetPeerId?: string): Promise<HostMigrationState>;
	isLocalHostAuthority(): boolean;
	recordOperation(operation: Readonly<Record<string, unknown>>): Promise<void>;
	sealEpoch(closeReason?: string): Promise<HostMigrationState>;
	start(): Promise<HostMigrationState>;
	state(): HostMigrationState;
	subscribe(listener: (state: HostMigrationState) => void): () => void;
	transitions(): readonly CertifiedEpochTransition[];
	triggerFailover(): Promise<HostMigrationState>;
	upgradeToBft(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	upgradeToLobbyQuorum(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
}

interface CertifiedGenesisInstallInput {
	readonly exactCanonicalCertifiedGenesisCertificateBytes: Uint8Array;
	readonly exactCanonicalGenesisAnchorPreimageBytes: Uint8Array;
	readonly exactCanonicalProfileBytes: Uint8Array;
	readonly exactCanonicalSignerSetBytes: Uint8Array;
	readonly pinnedGenesisAnchorDigest: string;
}

interface GenesisBundle {
	readonly certifiedObjectId: string;
	readonly creatorPeerId: string;
	readonly creatorPublicKeyHex: string;
	readonly creatorSignerId: string;
	readonly generation: number;
	readonly installInput: CertifiedGenesisInstallInput;
	readonly profileId: MultiSignerProfileId;
}

type HostMigrationWireEnvelope =
	| Readonly<{
			kind: "hm-hello";
			quorumPublicKeyHex?: string;
			peerId: string;
			publicKeyHex: string;
			signerId: string;
			epoch: number;
			generation: number;
			isCreator: boolean;
	  }>
	| Readonly<{
			kind: "hm-genesis-request";
			peerId: string;
			generation: number;
	  }>
	| Readonly<{
			kind: "hm-genesis";
			generation: number;
			profileId: MultiSignerProfileId;
			certifiedObjectId: string;
			creatorPeerId: string;
			creatorPublicKeyHex: string;
			creatorSignerId: string;
			installInput: CertifiedGenesisInstallInput;
			transitions: readonly CertifiedEpochTransition[];
	  }>
	| Readonly<{
			kind: "hm-genesis-ack";
			generation: number;
			peerId: string;
			epoch: number;
	  }>
	| Readonly<{
			kind: "hm-ms-wire";
			generation: number;
			message: MultiSignerWireMessage;
	  }>
	| Readonly<{
			kind: "hm-ping";
			seq: number;
			epoch: number;
			generation: number;
	  }>
	| Readonly<{
			kind: "hm-pong";
			seq: number;
			epoch: number;
			generation: number;
	  }>;

function hex(bytes: Uint8Array): string {
	let output = "";
	for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
	return output;
}

function hexBytes(value: string): Uint8Array {
	const out = new Uint8Array(value.length / 2);
	for (let i = 0; i < out.length; i += 1) {
		out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

function compareUtf8(left: string, right: string): number {
	return compareBytes(textEncoder.encode(left), textEncoder.encode(right));
}

function plainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value) as object | null;
	return proto === Object.prototype || proto === null;
}

/**
 * Deterministically derives a canonical <=64B UTF-8 signerId that guarantees the room Creator
 * sorts first (`0-...`, round-0 primary leader) and promoted remote peers sort after (`1-...`),
 * so abrupt Creator disconnect triggers genuine `@ts-drp/seal/pacemaker` round-1 failover.
 * @param peerId - Libp2p peer ID.
 * @param isCreator - Whether this peer is the room creator.
 * @returns Canonical signerId (<=64 UTF-8 bytes).
 */
export function hostMigrationSignerId(peerId: string, isCreator: boolean): string {
	const prefix = isCreator ? CREATOR_SIGNER_PREFIX : "1-";
	let sanitized = "";
	for (let i = 0; i < peerId.length; i += 1) {
		const code = peerId.charCodeAt(i);
		if (code > 0x1f && (code < 0x7f || code > 0x9f)) sanitized += peerId[i] ?? "";
	}
	if (sanitized.length > 0 && textEncoder.encode(prefix + sanitized).byteLength <= 64) {
		return prefix + sanitized;
	}
	const hashed = hex(hashDomain("ts-drp/host-migration-signer-id/v1", textEncoder.encode(peerId))).slice(0, 48);
	return prefix + hashed;
}

/**
 * Classifies an active signer topology into a concise UI kind and badge label.
 * @param profileId - Active certified trust profile.
 * @param quorum - Required signature threshold `q`.
 * @param signerCount - Active signer roster size `N`.
 * @returns Topology kind and display label.
 */
export function describeHostMigrationTopology(
	profileId: MultiSignerProfileId,
	quorum: number,
	signerCount: number
): Readonly<{ readonly kind: HostMigrationTopologyKind; readonly label: string }> {
	if (quorum === 1 && signerCount === 1) {
		return Object.freeze({ kind: "solo-1of1", label: "1-of-1 Solo" });
	}
	if (quorum === 1 && signerCount === 2) {
		return Object.freeze({ kind: "backup-1of2", label: "1-of-2 Backup" });
	}
	if (quorum === 2 && signerCount === 3 && profileId === "delegated-trusted-v1") {
		return Object.freeze({ kind: "quorum-2of3", label: "2-of-3 Quorum" });
	}
	if (quorum === 3 && signerCount === 4 && profileId === "attested-bft-v1") {
		return Object.freeze({ kind: "bft-3of4", label: "3-of-4 BFT" });
	}
	const suffix = profileId === "attested-bft-v1" ? "BFT" : "Quorum";
	return Object.freeze({ kind: "custom", label: `${quorum}-of-${signerCount} ${suffix}` });
}

/**
 * Builds an idle/unopened host-migration UI snapshot for pages before a room is created or joined.
 * @param localPeerId - Local node peer ID.
 * @returns Frozen idle state.
 */
export function emptyHostMigrationState(localPeerId = ""): HostMigrationState {
	return Object.freeze({
		ready: false,
		profileId: "delegated-trusted-v1",
		epoch: 0,
		quorum: 1,
		signerIds: Object.freeze([]),
		signerPeers: Object.freeze([]),
		localPeerId,
		localSignerId: localPeerId.length > 0 ? hostMigrationSignerId(localPeerId, false) : "",
		localRole: "member",
		topology: "solo-1of1",
		topologyLabel: "1-of-1 Solo",
		failoverCount: 0,
		failoverActive: false,
		lastTransition: null,
		quorumPeerIds: Object.freeze([]),
		availablePeers: Object.freeze([]),
		pendingAction: null,
		readOnlyNotice: null,
		error: null,
	});
}

function classifyActionFromReason(
	closeReason: string,
	nextQuorum: number,
	nextSignerCount: number
): HostMigrationActionKind {
	if (closeReason.includes("backup-1of2")) return "backup-1of2";
	if (closeReason.includes("quorum-2of3")) return "quorum-2of3";
	if (closeReason.includes("bft-3of4")) return "bft-3of4";
	if (closeReason.includes("handoff-1of1")) return "handoff-1of1";
	if (closeReason.includes("failover")) return "failover";
	if (nextQuorum === 1 && nextSignerCount === 2) return "backup-1of2";
	if (nextQuorum === 2 && nextSignerCount === 3) return "quorum-2of3";
	if (nextQuorum === 3 && nextSignerCount === 4) return "bft-3of4";
	return "seal";
}

function sortedCanonicalSignerSet(entries: readonly CertifiedNextSignerEntry[]): readonly CertifiedNextSignerEntry[] {
	return Object.freeze(
		[...entries]
			.sort((left, right) => compareUtf8(left.signerId, right.signerId))
			.map((entry) => Object.freeze({ publicKey: entry.publicKey, signerId: entry.signerId }))
	);
}

async function buildSignedSoloGenesis(
	input: Readonly<{
		readonly certifiedObjectId: string;
		readonly creatorPeerId: string;
		readonly creatorPublicKeyHex: string;
		readonly creatorSignerId: string;
		readonly generation: number;
		readonly profileId: MultiSignerProfileId;
		signDigest(digest: Uint8Array): Promise<Uint8Array>;
	}>
): Promise<Readonly<{ readonly bundle: GenesisBundle; readonly trust: CertifiedAnchorTrust }>> {
	const signerSet = sortedCanonicalSignerSet([
		{ publicKey: input.creatorPublicKeyHex, signerId: input.creatorSignerId },
	]);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical({
		cryptoSuiteId: "ed25519-seal-v3",
		profileId: input.profileId,
		quorum: 1,
		signers: signerSet,
	});
	const emptySnapshotBytes = encodeCanonical({
		authorSequences: {},
		kind: "drp-multisigner-state-snapshot-v1",
		state: {},
	});
	const anchor = {
		aclDigest: hex(hashDomain("ts-drp/hm-acl/v1", textEncoder.encode(input.certifiedObjectId))),
		archiveIndexRoot: ZERO_DIGEST,
		blueprintDigest: hex(hashDomain("ts-drp/hm-blueprint/v1", textEncoder.encode(input.certifiedObjectId))),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: ZERO_DIGEST,
		epoch: 0,
		historyRoot: ZERO_DIGEST,
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId: input.certifiedObjectId,
		parametersDigest: hex(hashDomain("ts-drp/parameters/v3", CERTIFIED_PARAMETERS_BYTES)),
		previousAnchor: ZERO_DIGEST,
		profileDigest: hex(hashDomain("ts-drp/profile/v3", exactCanonicalProfileBytes)),
		protocolMajor: 3,
		signerSetDigest: hex(hashDomain("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes)),
		stateDigest: hex(hashDomain("ts-drp/state/v3", emptySnapshotBytes)),
	};
	const exactCanonicalGenesisAnchorPreimageBytes = encodeCanonical(anchor);
	const anchorDigestBytes = hashDomain("ts-drp/epoch-anchor/v3", exactCanonicalGenesisAnchorPreimageBytes);
	const anchorDigest = hex(anchorDigestBytes);
	const signature = Uint8Array.from(await input.signDigest(anchorDigestBytes));
	const certificate = {
		genesisAnchorDigest: anchorDigest,
		kind: "drp-certified-genesis-certificate",
		profileDigest: anchor.profileDigest,
		signatures: [
			{
				publicKey: input.creatorPublicKeyHex,
				signature,
				signerId: input.creatorSignerId,
			},
		],
		signerSetDigest: anchor.signerSetDigest,
		version: 1,
	};
	const installInput: CertifiedGenesisInstallInput = Object.freeze({
		exactCanonicalCertifiedGenesisCertificateBytes: encodeCanonical(certificate),
		exactCanonicalGenesisAnchorPreimageBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: anchorDigest,
	});
	const installed = installCertifiedAnchorTrustRoot(installInput);
	if (!installed.ok) {
		throw new Error(`HOST_MIGRATION_GENESIS_FAILED(${installed.reason})`);
	}
	const bundle: GenesisBundle = Object.freeze({
		certifiedObjectId: input.certifiedObjectId,
		creatorPeerId: input.creatorPeerId,
		creatorPublicKeyHex: input.creatorPublicKeyHex,
		creatorSignerId: input.creatorSignerId,
		generation: input.generation,
		installInput,
		profileId: input.profileId,
	});
	return Object.freeze({ bundle, trust: installed.trust });
}

function defaultBrowserSealStoreFactory(): HostMigrationSealStoreFactory {
	return async ({ databaseName }) => {
		const opened = await openBrowserSealVoteStore({ databaseName });
		return Object.freeze({
			close: () => opened.close(),
			observation: Object.freeze({ incarnation: opened.observation.incarnation }),
			store: opened.store,
		});
	};
}

function certifiedObjectIdFor(objectId: string, profileId: MultiSignerProfileId, generation: number): string {
	const suffix = hex(
		hashDomain(
			"ts-drp/host-migration-object-id/v1",
			textEncoder.encode(`${objectId}\u0000${profileId}\u0000${generation}`)
		)
	).slice(0, 32);
	const prefix = profileId === "attested-bft-v1" ? "hm-bft" : "hm-del";
	return `${prefix}:${suffix}`;
}

function sealStoreDatabaseName(objectId: string, authorHex: string, generation: number): string {
	const suffix = hex(
		hashDomain(
			"ts-drp/host-migration-seal-store/v1",
			textEncoder.encode(`${objectId}\u0000${authorHex}\u0000${generation}`)
		)
	).slice(0, 32);
	return `ts-drp-v3-hm-seal--${suffix}`;
}

/**
 * Creates a host-migration channel bound to an existing `DRPNode`'s authenticated `/drp/message`
 * streams (identical transport path to `createV3RoomSuccessorChannel`, zero new transport).
 * @param node - Started DRPNode (or minimal test stub, which gets an inert channel).
 * @param objectId - Live room object ID.
 * @param roomPeers - Optional live room peer filter to avoid messaging infrastructure relays.
 * @returns Channel handle to close when the room closes.
 */
export function createV3RoomHostMigrationChannel(
	node: V3RoomHostMigrationNode,
	objectId: string,
	roomPeers?: () => readonly string[]
): V3RoomHostMigrationChannel {
	const queueId = `ts-drp-v3-host-migration/${objectId}`;
	if (
		typeof Reflect.get(node, "messageQueueManager")?.subscribe !== "function" ||
		typeof Reflect.get(node.networkNode, "sendMessage") !== "function"
	) {
		return Object.freeze({
			localPeerId: String(Reflect.get(node.networkNode ?? {}, "peerId") ?? ""),
			peers: () => [],
			send: () => Promise.resolve(),
			listen: () => () => undefined,
			onPeerConnected: () => () => undefined,
			onPeerDisconnected: () => () => undefined,
			infrastructure: () => false,
			close: () => undefined,
		});
	}

	const listeners = new Set<(sender: string, bytes: Uint8Array) => void>();
	let closed = false;
	// A hello can arrive as soon as the room subscription becomes visible.
	// Retain it in the existing queue until the controller starts or closes.
	let release: () => void;
	const listening = new Promise<void>((resolve) => {
		release = resolve;
	});
	const bootstrapPeers = new Set(
		(typeof node.networkNode.getBootstrapNodes === "function" ? node.networkNode.getBootstrapNodes() : []).flatMap(
			(address) => {
				const at = address.lastIndexOf("/p2p/");
				return at < 0 ? [] : [address.slice(at + 5)];
			}
		)
	);

	node.messageQueueManager.subscribe(queueId, async (message) => {
		if (closed || message.type !== MessageType.MESSAGE_TYPE_CUSTOM || message.objectId !== queueId) return;
		if (!(message.data instanceof Uint8Array) || message.data.byteLength > HOST_MIGRATION_FRAME_MAX_BYTES) return;
		if (!listeners.size) await listening;
		if (closed) return;
		const payload = Uint8Array.from(message.data);
		for (const listener of [...listeners]) {
			listener(message.sender, payload);
		}
	});

	return Object.freeze({
		localPeerId: node.networkNode.peerId,
		peers: () => {
			const raw = roomPeers !== undefined ? roomPeers() : node.networkNode.getAllPeers();
			return raw.filter((peerId) => peerId !== node.networkNode.peerId && !bootstrapPeers.has(peerId));
		},
		send: (peerId: string, bytes: Uint8Array, signal: AbortSignal): Promise<void> =>
			node.networkNode.sendMessage(
				peerId,
				Message.create({
					sender: node.networkNode.peerId,
					type: MessageType.MESSAGE_TYPE_CUSTOM,
					objectId: queueId,
					data: bytes,
				}),
				{ signal }
			),
		listen: (listener: (sender: string, bytes: Uint8Array) => void): (() => void) => {
			listeners.add(listener);
			release();
			return () => listeners.delete(listener);
		},
		onPeerConnected: (listener: (peerId: string) => void): (() => void) =>
			node.networkNode.subscribeToPeerConnections?.((peerId) => {
				if (!bootstrapPeers.has(peerId)) listener(peerId);
			}) ?? ((): void => undefined),
		onPeerDisconnected: (listener: (peerId: string) => void): (() => void) =>
			node.networkNode.subscribeToPeerDisconnects?.((peerId) => {
				if (!bootstrapPeers.has(peerId)) listener(peerId);
			}) ?? ((): void => undefined),
		infrastructure: (peerId: string): boolean => bootstrapPeers.has(peerId),
		close: (): void => {
			if (closed) return;
			closed = true;
			release();
			listeners.clear();
			node.messageQueueManager.close(queueId);
		},
	});
}

/**
 * Extracts a `V3RoomHostMigrationIdentity` directly from a started `DRPNode`'s keychain.
 * @param node - Started DRPNode.
 * @returns Real Ed25519 identity backed by `node.keychain`.
 */
export function createV3RoomHostMigrationIdentity(node: V3RoomHostMigrationNode): V3RoomHostMigrationIdentity {
	return Object.freeze({
		localAuthorId: node.keychain.localAuthorId,
		localPeerId: node.networkNode.peerId,
		acquireFinalitySigner: () => node.keychain.acquireLocalAuthorFinalitySigner(),
		signDigest: (digest: Uint8Array) => node.keychain.signWithLocalAuthor(digest),
	});
}

/**
 * Convenience helper that creates and binds a live `V3RoomHostMigrationController` to a `DRPNode`.
 * @param input - Live room node, object ID, role, and optional state listener.
 * @returns Controller handle (`start()` initializes genesis/discovery; `close()` releases custody).
 */
export function openV3RoomHostMigration(
	input: Readonly<{
		readonly allowProfileSwitch?: boolean;
		readonly autoFailover?: boolean;
		readonly disconnectDebounceMs?: number;
		epochCloserPresent?(): boolean;
		readonly heartbeatIntervalMs?: number;
		readonly initialProfileId?: MultiSignerProfileId;
		readonly isCreator: boolean;
		readonly leaderTimeoutMs?: number;
		readonly node: V3RoomHostMigrationNode;
		readonly objectId: string;
		onStateChange?(state: HostMigrationState): void;
		readonly openSealStore?: HostMigrationSealStoreFactory;
		readonly browserCustody?: Readonly<
			| { custodyMode: "fate-shared-webcrypto"; correlatedEvictionTrustLabel?: string }
			| { custodyMode: "external-witness"; witness: ExternalVoteWitness }
		>;
		roomPeers?(): readonly string[];
	}>
): V3RoomHostMigrationController {
	const channel = createV3RoomHostMigrationChannel(input.node, input.objectId, input.roomPeers);
	const identity = createV3RoomHostMigrationIdentity(input.node);
	const hostPeerId = v3RoomCreatorPeer(input.objectId);
	return createV3RoomHostMigrationController({
		...(input.allowProfileSwitch === undefined ? {} : { allowProfileSwitch: input.allowProfileSwitch }),
		...(input.autoFailover === undefined ? {} : { autoFailover: input.autoFailover }),
		channel,
		...(input.disconnectDebounceMs === undefined ? {} : { disconnectDebounceMs: input.disconnectDebounceMs }),
		...(input.epochCloserPresent === undefined ? {} : { epochCloserPresent: input.epochCloserPresent }),
		...(input.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: input.heartbeatIntervalMs }),
		hostOutOfReach: () =>
			hostPeerId !== undefined && input.node.networkNode.getPeersWithoutDirectPath?.().includes(hostPeerId) === true,
		identity,
		...(input.initialProfileId === undefined ? {} : { initialProfileId: input.initialProfileId }),
		isCreator: input.isCreator,
		...(input.leaderTimeoutMs === undefined ? {} : { leaderTimeoutMs: input.leaderTimeoutMs }),
		objectId: input.objectId,
		...(input.onStateChange === undefined ? {} : { onStateChange: input.onStateChange }),
		...(input.browserCustody === undefined ? {} : { browserCustody: input.browserCustody }),
		...(input.openSealStore === undefined ? {} : { openSealStore: input.openSealStore }),
	});
}

/**
 * Creates a browser- and worker-ready `V3RoomHostMigrationController` driving Track 7c's real
 * Ed25519 multi-signer coordinator, pacemaker failover, and epoch-boundary signer rotation.
 * @param input - Channel, Ed25519 identity, role, and optional SealStorePort factory.
 * @returns Host-migration controller API.
 */
export function createV3RoomHostMigrationController(
	input: CreateV3RoomHostMigrationControllerInput
): V3RoomHostMigrationController {
	const localPeerId = input.identity.localPeerId;
	const localPublicKeyHex = input.identity.localAuthorId;
	const localSignerId = hostMigrationSignerId(localPeerId, input.isCreator);
	const initialProfileId: MultiSignerProfileId = input.initialProfileId ?? "delegated-trusted-v1";
	const allowProfileSwitch = input.allowProfileSwitch ?? input.initialProfileId === undefined;
	const autoFailover = input.autoFailover ?? true;
	const heartbeatIntervalMs = input.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
	const leaderTimeoutMs = input.leaderTimeoutMs ?? DEFAULT_LEADER_TIMEOUT_MS;
	const disconnectDebounceMs = input.disconnectDebounceMs ?? DEFAULT_DISCONNECT_DEBOUNCE_MS;
	const openSealStore = input.openSealStore ?? defaultBrowserSealStoreFactory();

	const listeners = new Set<(state: HostMigrationState) => void>();
	if (input.onStateChange !== undefined) listeners.add(input.onStateChange);

	// Known remote peers discovered via `hm-hello`.
	const knownPeers = new Map<
		string,
		{
			peerId: string;
			publicKeyHex: string;
			signerId: string;
			connected: boolean;
			lastSeenAtMs: number;
			generation: number;
			epoch: number;
		}
	>();
	const signerIdToPeerId = new Map<string, string>([[localSignerId, localPeerId]]);
	const genesisAcksByGen = new Map<number, Set<string>>();
	const genesisAckWaiters = new Map<number, Set<() => void>>();
	const bufferedWireByGen = new Map<number, Array<Readonly<{ fromPeerId: string; message: MultiSignerWireMessage }>>>();

	let currentGeneration = -1;
	let currentGenesis: GenesisBundle | null = null;
	let activeHeadStore: AheDurableStore | null = null;
	let coordinator: CertifiedV3RoomSession | null = null;
	let activeSealStore: HostMigrationSealStoreHandle | null = null;
	let quorumVoter: Awaited<ReturnType<typeof openBrowserQuorumVoter>> | undefined;
	const quorumKeys = new Map<string, string>();
	const quorumKey = (peerId: string): string => {
		const key = quorumKeys.get(peerId);
		if (!key) throw new Error("BROWSER_CUSTODY_REQUIRED");
		return key;
	};
	let cachedFinalitySigner: MultiSignerLocalSignerConfig["signer"] | null = null;

	let failoverCount = 0;
	let failoverActive = false;
	let failoverLeaderId: string | null = null;
	const recordedFailoverKeys = new Set<string>();
	let lastTransition: HostMigrationTransitionRecord | null = null;
	let lastObservedTransitionCount = 0;
	let pendingAction: HostMigrationActionKind | null = null;
	let lastError: string | null = null;
	let activeActionReason = "scheduled";
	let autoFailoverAttemptedEpoch = -1;
	let autoFailoverInFlight = false;
	let pingSeq = 0;
	let started = false;
	let closed = false;

	let unlistenChannel: (() => void) | undefined;
	let unsubConnect: (() => void) | undefined;
	let unsubDisconnect: (() => void) | undefined;
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let disconnectTimer: ReturnType<typeof setTimeout> | undefined;

	const epochCloserPresent = (): boolean => input.epochCloserPresent?.() ?? true;
	const hostAbsentNotice = (): string =>
		input.hostOutOfReach?.() === true ? V3_ROOM_HOST_OUT_OF_REACH_NOTICE : V3_ROOM_HOST_GONE_NOTICE;
	let closable = epochCloserPresent();
	let closableTimer: ReturnType<typeof setTimeout> | undefined;
	// Leaving counts only once it has lasted the disconnect debounce, so a short drop does not make the room
	// read-only. Presence counts at once: a member that has just reached the creator must not be refused.
	const epochsClosable = (): boolean => {
		const present = epochCloserPresent();
		if (present || closed) {
			if (closableTimer !== undefined) clearTimeout(closableTimer);
			closableTimer = undefined;
			if (present && !closable) {
				closable = true;
				// Not from inside the caller's read: it can be the rollover policy deciding about a move.
				queueMicrotask(() => {
					if (!closed) emitState();
				});
			}
		} else if (closable) {
			closableTimer ??= setTimeout(() => {
				closableTimer = undefined;
				if (closed || epochCloserPresent()) return;
				closable = false;
				emitState();
			}, disconnectDebounceMs);
		}
		return closable;
	};
	const assertEpochsClosable = (): void => {
		if (!epochCloserPresent()) throw new Error(hostAbsentNotice());
	};

	let actionQueue: Promise<void> = Promise.resolve();
	const runSerialized = <T>(task: () => Promise<T>): Promise<T> => {
		const next = actionQueue.then(task);
		actionQueue = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	};

	const isInfrastructure = (peerId: string): boolean => input.channel.infrastructure?.(peerId) ?? false;

	const targetBroadcastPeers = (): string[] => {
		const set = new Set<string>();
		for (const peerId of input.channel.peers()) {
			if (peerId !== localPeerId && !isInfrastructure(peerId)) set.add(peerId);
		}
		for (const peer of knownPeers.values()) {
			if (peer.connected && peer.peerId !== localPeerId && !isInfrastructure(peer.peerId)) set.add(peer.peerId);
		}
		return [...set];
	};

	const sendEnvelopeToPeer = async (peerId: string, envelope: HostMigrationWireEnvelope): Promise<boolean> => {
		if (closed || peerId === localPeerId || isInfrastructure(peerId)) return false;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
		try {
			await input.channel.send(peerId, encodeCanonical(envelope), controller.signal);
			return true;
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
		}
	};

	const broadcastEnvelope = async (envelope: HostMigrationWireEnvelope): Promise<void> => {
		if (closed) return;
		const peers = targetBroadcastPeers();
		if (peers.length === 0) return;
		const bytes = encodeCanonical(envelope);
		await Promise.allSettled(
			peers.map(async (peerId) => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
				try {
					await input.channel.send(peerId, bytes, controller.signal);
				} catch {
					// Best-effort broadcast; disconnected peers fail silently.
				} finally {
					clearTimeout(timer);
				}
			})
		);
	};

	const computeState = (): HostMigrationState => {
		const status = coordinator?.status() ?? null;
		const profileId: MultiSignerProfileId = status?.profileId ?? currentGenesis?.profileId ?? initialProfileId;
		const epoch = status?.currentEpoch ?? 0;
		const quorum = status?.quorum ?? 1;
		const signerIds = status?.signerIds ?? (input.isCreator && currentGenesis !== null ? [localSignerId] : []);
		const signerPeers = Object.freeze(signerIds.map((sid) => signerIdToPeerId.get(sid) ?? sid));
		const isSigner = status?.localSignerId !== null && status?.localSignerId !== undefined;
		const primaryLeaderId = signerIds[0] ?? null;

		let localRole: HostMigrationLocalRole = "member";
		if (isSigner) {
			if (signerIds.length === 1) {
				localRole = "leader";
			} else if (failoverActive && failoverLeaderId === localSignerId) {
				localRole = "leader";
			} else if (localSignerId === primaryLeaderId) {
				localRole = "leader";
			} else if (quorum === 1 && signerIds.length >= 2) {
				localRole = "backup";
			} else {
				localRole = "signer";
			}
		}

		const topo = describeHostMigrationTopology(profileId, quorum, Math.max(1, signerIds.length));
		const connectedSet = new Set(input.channel.peers());
		const availablePeers = Object.freeze(
			[...knownPeers.values()]
				.sort((left, right) => compareUtf8(left.peerId, right.peerId))
				.map((peer) =>
					Object.freeze({
						peerId: peer.peerId,
						publicKeyHex: peer.publicKeyHex,
						signerId: peer.signerId,
						connected: peer.connected && connectedSet.has(peer.peerId),
					})
				)
		);

		return Object.freeze({
			ready: coordinator !== null,
			...(quorumVoter ? { custodyHealth: quorumVoter.health() } : {}),
			profileId,
			epoch,
			quorum,
			signerIds: Object.freeze([...signerIds]),
			signerPeers,
			localPeerId,
			localSignerId,
			localRole,
			topology: topo.kind,
			topologyLabel: topo.label,
			failoverCount,
			failoverActive,
			lastTransition,
			quorumPeerIds: Object.freeze(
				quorumKeys.has(localPeerId)
					? availablePeers.filter((peer) => peer.connected && quorumKeys.has(peer.peerId)).map((peer) => peer.peerId)
					: []
			),
			availablePeers,
			pendingAction,
			readOnlyNotice: closable ? null : hostAbsentNotice(),
			error: lastError,
		});
	};

	let lastEmittedStateJson = "";
	const emitState = (force = false): HostMigrationState => {
		const snap = computeState();
		const serialized = JSON.stringify(snap);
		if (!force && serialized === lastEmittedStateJson) return snap;
		lastEmittedStateJson = serialized;
		for (const listener of [...listeners]) {
			try {
				listener(snap);
			} catch {
				// Isolate UI subscriber failures.
			}
		}
		return snap;
	};

	const recordNewTransitionsFromCoordinator = (
		explicitResult?: MultiSignerSealResult,
		previousSignerIds?: readonly string[]
	): void => {
		if (coordinator === null) return;
		const allTransitions = coordinator.transitions();
		const status = coordinator.status();
		if (explicitResult !== undefined) {
			const failoverKey = `${currentGeneration}:${explicitResult.epoch}`;
			if (explicitResult.failoverOccurred) {
				if (!recordedFailoverKeys.has(failoverKey)) {
					recordedFailoverKeys.add(failoverKey);
					failoverCount += 1;
				}
				failoverActive = true;
				failoverLeaderId = explicitResult.leaderId;
			} else {
				failoverActive = false;
				failoverLeaderId = null;
			}
			lastTransition = Object.freeze({
				action: classifyActionFromReason(
					activeActionReason,
					explicitResult.nextQuorum,
					explicitResult.nextSignerIds.length
				),
				epoch: explicitResult.epoch,
				successorEpoch: explicitResult.successorEpoch,
				round: explicitResult.round,
				failoverOccurred: explicitResult.failoverOccurred,
				leaderId: explicitResult.leaderId,
				quorum: explicitResult.quorum,
				nextQuorum: explicitResult.nextQuorum,
				signerIds: Object.freeze([...explicitResult.signerIds]),
				nextSignerIds: Object.freeze([...explicitResult.nextSignerIds]),
				qcDigest: explicitResult.qcDigest,
				successorAnchorDigest: explicitResult.successorAnchorDigest,
				elapsedMs: explicitResult.elapsedMs,
				timestampMs: Date.now(),
			});
			lastObservedTransitionCount = allTransitions.length;
			return;
		}
		if (allTransitions.length <= lastObservedTransitionCount) return;
		const rosterForLeader =
			previousSignerIds !== undefined && previousSignerIds.length > 0 ? previousSignerIds : status.signerIds;
		for (let idx = lastObservedTransitionCount; idx < allTransitions.length; idx += 1) {
			const t = allTransitions[idx];
			if (t === undefined) continue;
			const isFailover = t.round > 0;
			let qcSignerIds: string[] = [];
			try {
				const decodedQc = decodeCanonical(t.exactCanonicalCommitQcBytes);
				if (plainRecord(decodedQc) && Array.isArray(decodedQc.votes)) {
					qcSignerIds = decodedQc.votes
						.filter((v): v is Readonly<Record<string, unknown>> => plainRecord(v) && typeof v.signerId === "string")
						.map((v) => v.signerId as string);
				}
			} catch {
				// Keep empty signer list if decode fails.
			}
			const leaderId = rosterForLeader[t.round % Math.max(1, rosterForLeader.length)] ?? qcSignerIds[0] ?? "";
			const failoverKey = `${currentGeneration}:${t.epoch}`;
			if (isFailover) {
				if (!recordedFailoverKeys.has(failoverKey)) {
					recordedFailoverKeys.add(failoverKey);
					failoverCount += 1;
				}
				failoverActive = true;
				failoverLeaderId = leaderId;
			} else if (status.signerIds.length === 1) {
				failoverActive = false;
				failoverLeaderId = null;
			}
			lastTransition = Object.freeze({
				action: isFailover
					? "failover"
					: classifyActionFromReason(activeActionReason, status.quorum, status.signerIds.length),
				epoch: t.epoch,
				successorEpoch: t.successorEpoch,
				round: t.round,
				failoverOccurred: isFailover,
				leaderId,
				quorum: Math.max(1, qcSignerIds.length),
				nextQuorum: status.quorum,
				signerIds: Object.freeze(qcSignerIds),
				nextSignerIds: Object.freeze([...status.signerIds]),
				qcDigest: hex(hashDomain("ts-drp/seal-qc/v3", t.exactCanonicalCommitQcBytes)),
				successorAnchorDigest: t.successorAnchorDigest,
				elapsedMs: 0,
				timestampMs: Date.now(),
			});
		}
		lastObservedTransitionCount = allTransitions.length;
	};

	const makeHello = (): HostMigrationWireEnvelope =>
		Object.freeze({
			kind: "hm-hello" as const,
			...(quorumKeys.has(localPeerId) ? { quorumPublicKeyHex: quorumKey(localPeerId) } : {}),
			peerId: localPeerId,
			publicKeyHex: localPublicKeyHex,
			signerId: localSignerId,
			epoch: coordinator?.status().currentEpoch ?? 0,
			generation: Math.max(0, currentGeneration),
			isCreator: input.isCreator,
		});

	const makeGenesisEnvelope = (bundle: GenesisBundle): HostMigrationWireEnvelope =>
		Object.freeze({
			kind: "hm-genesis" as const,
			generation: bundle.generation,
			profileId: bundle.profileId,
			certifiedObjectId: bundle.certifiedObjectId,
			creatorPeerId: bundle.creatorPeerId,
			creatorPublicKeyHex: bundle.creatorPublicKeyHex,
			creatorSignerId: bundle.creatorSignerId,
			installInput: bundle.installInput,
			transitions: coordinator !== null ? coordinator.transitions() : Object.freeze([]),
		});

	const closeCurrentCoordinator = async (): Promise<void> => {
		const prevCoord = coordinator;
		const prevHead = activeHeadStore;
		activeHeadStore = null;
		const prevStore = activeSealStore;
		coordinator = null;
		activeSealStore = null;
		lastObservedTransitionCount = 0;
		await prevCoord?.close().catch(() => undefined);
		await Promise.allSettled([prevHead?.close(), prevStore?.close()]);
	};

	const openCoordinatorForGenesis = async (
		bundle: GenesisBundle,
		trust: CertifiedAnchorTrust,
		initialTransitions: readonly CertifiedEpochTransition[] = []
	): Promise<void> => {
		if (closed) return;
		await closeCurrentCoordinator();
		signerIdToPeerId.set(bundle.creatorSignerId, bundle.creatorPeerId);

		const authorizedAuthors = new Map<string, Uint8Array>([
			[localPublicKeyHex, hexBytes(localPublicKeyHex)],
			[bundle.creatorPublicKeyHex, hexBytes(bundle.creatorPublicKeyHex)],
		]);
		for (const peer of knownPeers.values()) {
			authorizedAuthors.set(peer.publicKeyHex, hexBytes(peer.publicKeyHex));
		}

		// Acquire local Ed25519 FinalitySigner + real durable SealStorePort so this peer can vote
		// immediately once promoted to backup / quorum / BFT / handoff host.
		let localSigner: MultiSignerLocalSignerConfig | undefined;
		try {
			const hasIndexedDb = typeof Reflect.get(globalThis, "indexedDB") !== "undefined";
			if (input.openSealStore !== undefined || hasIndexedDb) {
				const finalitySigner = (cachedFinalitySigner ??= await input.identity.acquireFinalitySigner());
				const dbName = sealStoreDatabaseName(input.objectId, localPublicKeyHex, bundle.generation);
				const storeHandle = await openSealStore({
					databaseName: dbName,
					generation: bundle.generation,
					objectId: bundle.certifiedObjectId,
				});
				if (closed) {
					await storeHandle.close().catch(() => undefined);
					return;
				}
				activeSealStore = storeHandle;
				const soloSigner = {
					expectedStorageIncarnation: storeHandle.observation.incarnation,
					signer: finalitySigner,
					signerPublicKey: hexBytes(localPublicKeyHex),
					store: storeHandle.store,
				};
				// Promotion reads the current enrollment even when solo startup finished first.
				if (hasIndexedDb)
					Object.defineProperty(soloSigner, "quorumSigner", { enumerable: true, get: () => quorumVoter ?? null });
				localSigner = Object.freeze(soloSigner);
			}
		} catch (error) {
			// In headless/stub test environments without IndexedDB, continue as observer without crashing.
			lastError = error instanceof Error ? error.message : String(error);
		}

		const gen = bundle.generation;
		const transport: MultiSignerRoomTransport = Object.freeze({
			peerId: localPeerId,
			broadcast: (message: MultiSignerWireMessage): Promise<void> =>
				broadcastEnvelope({
					kind: "hm-ms-wire",
					generation: gen,
					message,
				}),
			// Incoming messages are ingested synchronously via `coordinator.ingestMessage` so we observe
			// exact post-commit completion without polling.
			subscribe: () => () => undefined,
		});

		const store =
			typeof globalThis.indexedDB === "undefined"
				? createMemoryAheDurableStore()
				: await createBrowserAheDurableStore({
						databaseName: `certified-head-${bundle.installInput.pinnedGenesisAnchorDigest}-${localPublicKeyHex}`,
					});
		activeHeadStore = store;
		const coord = await createV3RoomSession({
			store,
			certifiedRoom: {
				authorizedAuthors,
				exactCanonicalAvailabilityPolicyBytes: CERTIFIED_AVAILABILITY_POLICY_BYTES,
				exactCanonicalParametersBytes: CERTIFIED_PARAMETERS_BYTES,
				initialTrust: trust,
				localAuthor: Object.freeze({
					authorId: localPublicKeyHex,
					signRegisteredVertexDigest: (digest: Uint8Array) => input.identity.signDigest(digest),
				}),
				...(localSigner === undefined ? {} : { localSigner }),
				onPacemakerEvent: (event) => {
					if (event.kind === "finalized" || event.kind === "round_entered") {
						recordNewTransitionsFromCoordinator();
						emitState();
					}
				},
				transport,
			},
		});

		if (closed) {
			await coord.close().catch(() => undefined);
			return;
		}

		currentGeneration = bundle.generation;
		currentGenesis = bundle;
		coordinator = coord;
		lastObservedTransitionCount = 0;
		autoFailoverAttemptedEpoch = -1;
		if (bundle.generation > 0) {
			failoverActive = false;
			failoverLeaderId = null;
		}

		// Sequentially replay any certified epoch transitions included in genesis sync.
		const sortedTransitions = [...initialTransitions].sort((left, right) => left.epoch - right.epoch);
		for (const transition of sortedTransitions) {
			await coord.ingestMessage({ kind: "ms-epoch-commit", transition }, bundle.creatorPeerId);
		}
		recordNewTransitionsFromCoordinator();

		// Replay any wire messages that arrived while genesis was being installed.
		const buffered = bufferedWireByGen.get(gen);
		if (buffered !== undefined && buffered.length > 0) {
			bufferedWireByGen.delete(gen);
			for (const item of buffered) {
				await coord.ingestMessage(item.message, item.fromPeerId);
			}
			recordNewTransitionsFromCoordinator();
		}

		emitState(true);
	};

	const waitForGenesisAcks = async (generation: number, peerIds: readonly string[]): Promise<void> => {
		const pending = new Set(peerIds);
		const already = genesisAcksByGen.get(generation);
		if (already !== undefined) {
			for (const peerId of already) pending.delete(peerId);
		}
		if (pending.size === 0) return;

		await new Promise<void>((resolve) => {
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const set = genesisAckWaiters.get(generation);
				set?.delete(check);
				resolve();
			};
			const check = (): void => {
				const acks = genesisAcksByGen.get(generation);
				if (acks === undefined) return;
				for (const peerId of [...pending]) {
					if (acks.has(peerId)) pending.delete(peerId);
				}
				if (pending.size === 0) finish();
			};
			let set = genesisAckWaiters.get(generation);
			if (set === undefined) {
				set = new Set();
				genesisAckWaiters.set(generation, set);
			}
			set.add(check);
			const timer = setTimeout(finish, DEFAULT_GENESIS_ACK_TIMEOUT_MS);
		});
	};

	const ensureProfileChainReady = async (
		targetProfileId: MultiSignerProfileId,
		requiredPeers: readonly HostMigrationPeerInfo[]
	): Promise<void> => {
		if (coordinator !== null && coordinator.status().profileId === targetProfileId) return;
		if (!allowProfileSwitch) {
			throw new Error(
				`PROFILE_MISMATCH(active=${coordinator?.status().profileId ?? initialProfileId},target=${targetProfileId})`
			);
		}
		if (!input.isCreator) {
			throw new Error("ONLY_CREATOR_CAN_SWITCH_PROFILE");
		}
		const nextGen = Math.max(0, currentGeneration) + 1;
		const certifiedObjectId = certifiedObjectIdFor(input.objectId, targetProfileId, nextGen);
		const created = await buildSignedSoloGenesis({
			certifiedObjectId,
			creatorPeerId: localPeerId,
			creatorPublicKeyHex: localPublicKeyHex,
			creatorSignerId: localSignerId,
			generation: nextGen,
			profileId: targetProfileId,
			signDigest: (digest) => input.identity.signDigest(digest),
		});
		await openCoordinatorForGenesis(created.bundle, created.trust);
		const genesisEnvelope = makeGenesisEnvelope(created.bundle);
		await broadcastEnvelope(genesisEnvelope);
		if (requiredPeers.length > 0) {
			await waitForGenesisAcks(
				nextGen,
				requiredPeers.map((peer) => peer.peerId)
			);
		}
	};

	const pickTargetPeers = (count: number, explicitPeerIds?: readonly string[]): HostMigrationPeerInfo[] => {
		const connectedSet = new Set(input.channel.peers());
		const candidates = [...knownPeers.values()]
			.filter(
				(peer) =>
					peer.connected &&
					(count === 1 || quorumKeys.has(peer.peerId)) &&
					(connectedSet.size === 0 || connectedSet.has(peer.peerId))
			)
			.sort((left, right) => compareUtf8(left.peerId, right.peerId));

		const chosen: HostMigrationPeerInfo[] = [];
		const used = new Set<string>();

		if (explicitPeerIds !== undefined && explicitPeerIds.length > 0) {
			for (const peerId of explicitPeerIds) {
				if (peerId.length === 0 || used.has(peerId)) continue;
				const found = knownPeers.get(peerId);
				if (found === undefined || !found.connected) {
					throw new Error(`PEER_NOT_CONNECTED(${peerId})`);
				}
				if (count > 1 && !quorumKeys.has(peerId)) throw new Error("BROWSER_CUSTODY_REQUIRED");
				used.add(found.peerId);
				chosen.push(
					Object.freeze({
						peerId: found.peerId,
						publicKeyHex: found.publicKeyHex,
						signerId: found.signerId,
						connected: true,
					})
				);
				if (chosen.length === count) break;
			}
		}

		for (const candidate of candidates) {
			if (chosen.length >= count) break;
			if (used.has(candidate.peerId)) continue;
			used.add(candidate.peerId);
			chosen.push(
				Object.freeze({
					peerId: candidate.peerId,
					publicKeyHex: candidate.publicKeyHex,
					signerId: candidate.signerId,
					connected: true,
				})
			);
		}

		if (chosen.length < count) {
			throw new Error(`NEED_${count}_CONNECTED_PEERS(have=${chosen.length})`);
		}
		return chosen;
	};

	const executeSealAction = async (
		action: HostMigrationActionKind,
		closeReason: string,
		options?: Readonly<{
			readonly nextQuorum?: number;
			readonly nextSignerSet?: readonly CertifiedNextSignerEntry[];
			readonly targetProfileId?: MultiSignerProfileId;
			readonly requiredPeers?: readonly HostMigrationPeerInfo[];
		}>
	): Promise<HostMigrationState> => {
		return runSerialized(async () => {
			if (closed) throw new Error("HOST_MIGRATION_CLOSED");
			if (!started) throw new Error("HOST_MIGRATION_NOT_STARTED");
			assertEpochsClosable();
			pendingAction = action;
			lastError = null;
			activeActionReason = closeReason;
			emitState(true);
			try {
				if (options?.targetProfileId !== undefined) {
					await ensureProfileChainReady(options.targetProfileId, options.requiredPeers ?? []);
				}
				const activeCoord = coordinator;
				if (activeCoord === null) {
					throw new Error("HOST_MIGRATION_NOT_READY");
				}
				const status = activeCoord.status();
				if (status.localSignerId === null) {
					throw new Error("NOT_AUTHORIZED_SIGNER");
				}
				// Ensure target peers are authorized authors and have our current genesis before rotation.
				if (options?.requiredPeers !== undefined && currentGenesis !== null) {
					for (const peer of options.requiredPeers) {
						activeCoord.authorizeAuthor(peer.publicKeyHex, hexBytes(peer.publicKeyHex));
						signerIdToPeerId.set(peer.signerId, peer.peerId);
					}
					const acks = genesisAcksByGen.get(currentGeneration);
					const unacked = options.requiredPeers.filter((peer) => !(acks?.has(peer.peerId) ?? false));
					if (unacked.length > 0) {
						const envelope = makeGenesisEnvelope(currentGenesis);
						await Promise.allSettled(unacked.map((peer) => sendEnvelopeToPeer(peer.peerId, envelope)));
						await waitForGenesisAcks(
							currentGeneration,
							unacked.map((peer) => peer.peerId)
						);
					}
				}
				if (options?.nextSignerSet !== undefined) {
					const validated = validateCertifiedSignerRotation({
						exactCanonicalNextSignerSetBytes: encodeCanonical(options.nextSignerSet),
						fallbackQuorum: status.quorum,
						...(options.nextQuorum === undefined ? {} : { nextQuorum: options.nextQuorum }),
						profileId: status.profileId,
					});
					if (!validated.ok) {
						throw new Error(validated.reason);
					}
				}
				const sealResult = await activeCoord.sealEpoch({
					closeReason,
					...(options?.nextQuorum === undefined ? {} : { nextQuorum: options.nextQuorum }),
					...(options?.nextSignerSet === undefined ? {} : { nextSignerSet: options.nextSignerSet }),
					timeoutMs: 20_000,
				});
				recordNewTransitionsFromCoordinator(sealResult);
				return emitState(true);
			} catch (error) {
				lastError = error instanceof Error ? error.message : String(error);
				emitState(true);
				throw error;
			} finally {
				pendingAction = null;
				emitState(true);
			}
		});
	};

	const maybeTriggerAutoFailover = (): void => {
		if (!autoFailover || closed || !started || autoFailoverInFlight || pendingAction !== null) return;
		// The survivors would elect a host in name only: it could not close the room's epochs.
		if (!epochCloserPresent()) return;
		const activeCoord = coordinator;
		if (activeCoord === null) return;
		const status = activeCoord.status();
		if (status.localSignerId === null) return;
		if (status.signerIds.length < 2) return;
		if (failoverActive) return;
		const primaryLeaderId = status.signerIds[0];
		if (primaryLeaderId === undefined || primaryLeaderId === status.localSignerId) return;
		// Nobody replaces the creator, whom the network can still list as connected seconds after its tab closed.
		if (input.epochCloserPresent !== undefined && primaryLeaderId.startsWith(CREATOR_SIGNER_PREFIX)) return;
		if (autoFailoverAttemptedEpoch === status.currentEpoch) return;

		const primaryLeaderPeerId = signerIdToPeerId.get(primaryLeaderId);
		if (primaryLeaderPeerId === undefined) return;

		// Check if enough surviving signers remain to reach quorum (excluding the dead primary leader).
		const connectedPeers = new Set(input.channel.peers());
		let survivingSigners = 1; // ourselves
		for (const sid of status.signerIds) {
			if (sid === status.localSignerId || sid === primaryLeaderId) continue;
			const peerId = signerIdToPeerId.get(sid);
			if (peerId !== undefined && connectedPeers.has(peerId)) survivingSigners += 1;
		}
		if (survivingSigners < status.quorum) return;

		autoFailoverAttemptedEpoch = status.currentEpoch;
		autoFailoverInFlight = true;
		void executeSealAction("failover", "host-migration:failover")
			.catch(() => {
				// If failover timed out because peers were still converging, allow a retry on next tick.
				autoFailoverAttemptedEpoch = -1;
			})
			.finally(() => {
				autoFailoverInFlight = false;
			});
	};

	const handleIncomingEnvelope = async (sender: string, rawBytes: Uint8Array): Promise<void> => {
		if (closed || sender === localPeerId || isInfrastructure(sender)) return;
		let decoded: unknown;
		try {
			decoded = decodeCanonical(rawBytes, {
				maxBytes: HOST_MIGRATION_FRAME_MAX_BYTES,
				maxDepth: 16,
				maxItems: 4096,
			});
		} catch {
			return;
		}
		if (!plainRecord(decoded) || typeof decoded.kind !== "string") return;
		const now = Date.now();

		// Update lastSeen for any authenticated message from this sender.
		const existingPeer = knownPeers.get(sender);
		if (existingPeer !== undefined) {
			existingPeer.connected = true;
			existingPeer.lastSeenAtMs = now;
		}

		switch (decoded.kind) {
			case "hm-hello": {
				const peerId = typeof decoded.peerId === "string" ? decoded.peerId : "";
				const publicKeyHex = typeof decoded.publicKeyHex === "string" ? decoded.publicKeyHex : "";
				const signerId = typeof decoded.signerId === "string" ? decoded.signerId : "";
				const epoch = typeof decoded.epoch === "number" ? decoded.epoch : 0;
				const generation = typeof decoded.generation === "number" ? decoded.generation : 0;
				if (peerId !== sender || !PUBLIC_KEY_HEX.test(publicKeyHex) || signerId.length === 0) return;

				if (typeof decoded.quorumPublicKeyHex === "string" && PUBLIC_KEY_HEX.test(decoded.quorumPublicKeyHex))
					quorumKeys.set(sender, decoded.quorumPublicKeyHex);
				else quorumKeys.delete(sender);
				const prev = knownPeers.get(sender);
				const isNewPeer = prev === undefined || !prev.connected;
				knownPeers.set(sender, {
					peerId: sender,
					publicKeyHex,
					signerId,
					connected: true,
					lastSeenAtMs: now,
					generation,
					epoch,
				});
				signerIdToPeerId.set(signerId, sender);
				coordinator?.authorizeAuthor(publicKeyHex, hexBytes(publicKeyHex));
				emitState();

				if (isNewPeer) {
					void sendEnvelopeToPeer(sender, makeHello());
				}
				// Share our active certified genesis + transitions if we have one and the peer is behind.
				if (
					currentGenesis !== null &&
					(generation < currentGeneration ||
						epoch < (coordinator?.status().currentEpoch ?? 0) ||
						!(genesisAcksByGen.get(currentGeneration)?.has(sender) ?? false))
				) {
					void sendEnvelopeToPeer(sender, makeGenesisEnvelope(currentGenesis));
				} else if (currentGenesis === null) {
					void sendEnvelopeToPeer(sender, {
						kind: "hm-genesis-request",
						peerId: localPeerId,
						generation: Math.max(0, currentGeneration),
					});
				}
				return;
			}
			case "hm-genesis-request": {
				if (currentGenesis !== null) {
					void sendEnvelopeToPeer(sender, makeGenesisEnvelope(currentGenesis));
				}
				return;
			}
			case "hm-genesis": {
				const generation = typeof decoded.generation === "number" ? decoded.generation : -1;
				const profileId = decoded.profileId;
				const certifiedObjectId = typeof decoded.certifiedObjectId === "string" ? decoded.certifiedObjectId : "";
				const creatorPeerId = typeof decoded.creatorPeerId === "string" ? decoded.creatorPeerId : "";
				const creatorPublicKeyHex = typeof decoded.creatorPublicKeyHex === "string" ? decoded.creatorPublicKeyHex : "";
				const creatorSignerId = typeof decoded.creatorSignerId === "string" ? decoded.creatorSignerId : "";
				const installInput = decoded.installInput;
				const transitions = Array.isArray(decoded.transitions)
					? (decoded.transitions as CertifiedEpochTransition[])
					: [];

				if (
					!Number.isSafeInteger(generation) ||
					generation < 0 ||
					(profileId !== "delegated-trusted-v1" && profileId !== "attested-bft-v1") ||
					certifiedObjectId.length === 0 ||
					!PUBLIC_KEY_HEX.test(creatorPublicKeyHex) ||
					creatorSignerId.length === 0 ||
					!plainRecord(installInput)
				) {
					return;
				}
				if (generation < currentGeneration) return;

				const candidateInstall: CertifiedGenesisInstallInput = Object.freeze({
					exactCanonicalCertifiedGenesisCertificateBytes: Uint8Array.from(
						installInput.exactCanonicalCertifiedGenesisCertificateBytes as Uint8Array
					),
					exactCanonicalGenesisAnchorPreimageBytes: Uint8Array.from(
						installInput.exactCanonicalGenesisAnchorPreimageBytes as Uint8Array
					),
					exactCanonicalProfileBytes: Uint8Array.from(installInput.exactCanonicalProfileBytes as Uint8Array),
					exactCanonicalSignerSetBytes: Uint8Array.from(installInput.exactCanonicalSignerSetBytes as Uint8Array),
					pinnedGenesisAnchorDigest: String(installInput.pinnedGenesisAnchorDigest ?? ""),
				});

				// The initial hello and the custody update can both trigger genesis sync.
				// Recheck after queued opens so a duplicate cannot close a live coordinator.
				const replay = async (): Promise<void> => {
					if (!coordinator || currentGeneration !== generation) return;
					const sorted = [...transitions].sort((left, right) => left.epoch - right.epoch);
					for (const t of sorted) {
						if (t.epoch >= coordinator.status().currentEpoch) {
							await coordinator.ingestMessage({ kind: "ms-epoch-commit", transition: t }, sender);
						}
					}
					recordNewTransitionsFromCoordinator();
					emitState();
				};
				if (generation === currentGeneration && coordinator !== null) await replay();
				else {
					await runSerialized(async () => {
						if (closed || generation < currentGeneration) return;
						if (generation === currentGeneration && coordinator !== null) return replay();
						const installed = installCertifiedAnchorTrustRoot(candidateInstall);
						if (!installed.ok) return;

						const bundle: GenesisBundle = Object.freeze({
							certifiedObjectId,
							creatorPeerId,
							creatorPublicKeyHex,
							creatorSignerId,
							generation,
							installInput: candidateInstall,
							profileId,
						});
						await openCoordinatorForGenesis(bundle, installed.trust, transitions);
					});
				}
				if (closed || generation !== currentGeneration || !coordinator) return;
				void sendEnvelopeToPeer(sender, {
					kind: "hm-genesis-ack",
					generation,
					peerId: localPeerId,
					epoch: coordinator?.status().currentEpoch ?? 0,
				});
				return;
			}
			case "hm-genesis-ack": {
				const generation = typeof decoded.generation === "number" ? decoded.generation : -1;
				if (!Number.isSafeInteger(generation) || generation < 0) return;
				let acks = genesisAcksByGen.get(generation);
				if (acks === undefined) {
					acks = new Set();
					genesisAcksByGen.set(generation, acks);
				}
				acks.add(sender);
				const waiters = genesisAckWaiters.get(generation);
				if (waiters !== undefined) {
					for (const wake of [...waiters]) wake();
				}
				return;
			}
			case "hm-ms-wire": {
				const generation = typeof decoded.generation === "number" ? decoded.generation : -1;
				const wireMsg = decoded.message as MultiSignerWireMessage | undefined;
				if (!plainRecord(wireMsg) || typeof wireMsg.kind !== "string") return;
				if (generation < currentGeneration) return;
				if (coordinator === null || generation > currentGeneration) {
					let queue = bufferedWireByGen.get(generation);
					if (queue === undefined) {
						queue = [];
						bufferedWireByGen.set(generation, queue);
					}
					if (queue.length < MAX_BUFFERED_WIRE_PER_GEN) {
						queue.push(Object.freeze({ fromPeerId: sender, message: wireMsg }));
					}
					if (currentGenesis === null) {
						void sendEnvelopeToPeer(sender, {
							kind: "hm-genesis-request",
							peerId: localPeerId,
							generation: Math.max(0, currentGeneration),
						});
					}
					return;
				}
				const beforeSigners = coordinator.status().signerIds;
				await coordinator.ingestMessage(wireMsg, sender);
				recordNewTransitionsFromCoordinator(undefined, beforeSigners);
				emitState();
				return;
			}
			case "hm-ping": {
				const seq = typeof decoded.seq === "number" ? decoded.seq : 0;
				const generation = typeof decoded.generation === "number" ? decoded.generation : Math.max(0, currentGeneration);
				void sendEnvelopeToPeer(sender, {
					kind: "hm-pong",
					seq,
					epoch: coordinator?.status().currentEpoch ?? 0,
					generation,
				});
				return;
			}
			case "hm-pong": {
				// lastSeenAtMs already updated above.
				return;
			}
		}
	};

	const handlePeerConnected = (peerId: string): void => {
		epochsClosable();
		if (closed || peerId === localPeerId || isInfrastructure(peerId)) return;
		// Not known as a peer of this room yet: its room subscription follows the connection, and a heartbeat greets it.
		if (!input.channel.peers().includes(peerId)) return;
		const existing = knownPeers.get(peerId);
		if (existing !== undefined) {
			existing.connected = true;
			existing.lastSeenAtMs = Date.now();
			emitState();
		}
		void sendEnvelopeToPeer(peerId, makeHello());
		if (currentGenesis !== null) {
			void sendEnvelopeToPeer(peerId, makeGenesisEnvelope(currentGenesis));
		} else {
			void sendEnvelopeToPeer(peerId, {
				kind: "hm-genesis-request",
				peerId: localPeerId,
				generation: Math.max(0, currentGeneration),
			});
		}
	};

	const handlePeerDisconnected = (peerId: string): void => {
		epochsClosable();
		if (closed || peerId === localPeerId || isInfrastructure(peerId)) return;
		const existing = knownPeers.get(peerId);
		if (existing !== undefined) {
			existing.connected = false;
			emitState();
		}
		const activeCoord = coordinator;
		if (activeCoord === null) return;
		const primaryLeaderId = activeCoord.status().signerIds[0];
		const primaryLeaderPeerId = primaryLeaderId === undefined ? undefined : signerIdToPeerId.get(primaryLeaderId);
		if (primaryLeaderPeerId === peerId) {
			if (disconnectTimer !== undefined) clearTimeout(disconnectTimer);
			disconnectTimer = setTimeout(() => {
				disconnectTimer = undefined;
				if (closed) return;
				const stillConnected = input.channel.peers().includes(peerId);
				if (!stillConnected) {
					maybeTriggerAutoFailover();
				}
			}, disconnectDebounceMs);
		}
	};

	const runHeartbeatTick = (): void => {
		if (closed || !started) return;
		// While the host is absent, the reason can change without any other event.
		if (!epochsClosable()) emitState();
		const connectedPeers = new Set(input.channel.peers());

		// Announce hello to any connected peers we haven't discovered yet, and re-admit known peers that are back.
		// `onPeerConnected` cannot do the latter alone: it fires before the peer's room subscription arrives.
		for (const peerId of connectedPeers) {
			if (peerId === localPeerId || isInfrastructure(peerId)) continue;
			const known = knownPeers.get(peerId);
			if (known === undefined) {
				void sendEnvelopeToPeer(peerId, makeHello());
			} else if (!known.connected) {
				handlePeerConnected(peerId);
			}
		}

		// Reconcile disconnect state from live peer list.
		let peersChanged = false;
		for (const peer of knownPeers.values()) {
			const live = connectedPeers.has(peer.peerId);
			if (peer.connected && !live && Date.now() - peer.lastSeenAtMs > disconnectDebounceMs) {
				peer.connected = false;
				peersChanged = true;
			}
		}
		if (peersChanged) emitState();

		// Request genesis if we're a member still waiting for the creator's genesis bundle.
		if (coordinator === null && !input.isCreator && connectedPeers.size > 0) {
			void broadcastEnvelope(makeHello());
			void broadcastEnvelope({
				kind: "hm-genesis-request",
				peerId: localPeerId,
				generation: 0,
			});
			return;
		}

		// Active non-leader signer heartbeat & failover detector.
		const activeCoord = coordinator;
		if (!autoFailover || activeCoord === null || failoverActive || pendingAction !== null) return;
		const status = activeCoord.status();
		if (status.localSignerId === null || status.signerIds.length < 2) return;
		const primaryLeaderId = status.signerIds[0];
		if (primaryLeaderId === undefined || primaryLeaderId === status.localSignerId) return;
		const primaryLeaderPeerId = signerIdToPeerId.get(primaryLeaderId);
		if (primaryLeaderPeerId === undefined) return;

		const leaderRecord = knownPeers.get(primaryLeaderPeerId);
		const leaderLiveInChannel = connectedPeers.has(primaryLeaderPeerId);
		const silentMs = leaderRecord === undefined ? 0 : Date.now() - leaderRecord.lastSeenAtMs;

		if (!leaderLiveInChannel || silentMs >= leaderTimeoutMs) {
			maybeTriggerAutoFailover();
			return;
		}

		// Ping leader to verify liveness even if WebRTC disconnect event lags.
		pingSeq += 1;
		const seq = pingSeq;
		void sendEnvelopeToPeer(primaryLeaderPeerId, {
			kind: "hm-ping",
			seq,
			epoch: status.currentEpoch,
			generation: Math.max(0, currentGeneration),
		}).then((sent) => {
			if (!sent && !input.channel.peers().includes(primaryLeaderPeerId)) {
				maybeTriggerAutoFailover();
			}
		});
	};

	const enrollQuorum = async (): Promise<void> => {
		if (input.openSealStore !== undefined && typeof globalThis.indexedDB === "undefined")
			quorumKeys.set(localPeerId, localPublicKeyHex);
		else if (typeof globalThis.indexedDB !== "undefined") {
			try {
				const policy = input.browserCustody ?? { custodyMode: "fate-shared-webcrypto" as const };
				const opened = await openBrowserQuorumVoter({
					databaseName: sealStoreDatabaseName(input.objectId, localPublicKeyHex, 0) + "-quorum",
					policy:
						policy.custodyMode === "external-witness"
							? {
									...policy,
									signer: (cachedFinalitySigner ??= await input.identity.acquireFinalitySigner()),
									signerPublicKey: hexBytes(localPublicKeyHex),
								}
							: policy,
				});
				if (closed) {
					await opened.close();
					throw new Error("HOST_MIGRATION_CLOSED");
				}
				quorumVoter = opened;
				quorumKeys.set(localPeerId, hex(opened.signerPublicKey));
				emitState();
				await broadcastEnvelope(makeHello());
			} catch (error) {
				if (closed) return;
				lastError = String(error);
				emitState();
			}
		}
	};
	return Object.freeze({
		async start(): Promise<HostMigrationState> {
			if (closed) throw new Error("HOST_MIGRATION_CLOSED");
			if (started) return emitState();
			started = true;
			unlistenChannel = input.channel.listen((sender, bytes) => {
				void handleIncomingEnvelope(sender, bytes);
			});
			unsubConnect = input.channel.onPeerConnected?.((peerId) => handlePeerConnected(peerId));
			unsubDisconnect = input.channel.onPeerDisconnected?.((peerId) => handlePeerDisconnected(peerId));

			void enrollQuorum();
			if (input.isCreator) {
				await runSerialized(async () => {
					const certifiedObjectId = certifiedObjectIdFor(input.objectId, initialProfileId, 0);
					const created = await buildSignedSoloGenesis({
						certifiedObjectId,
						creatorPeerId: localPeerId,
						creatorPublicKeyHex: localPublicKeyHex,
						creatorSignerId: localSignerId,
						generation: 0,
						profileId: initialProfileId,
						signDigest: (digest) => input.identity.signDigest(digest),
					});
					await openCoordinatorForGenesis(created.bundle, created.trust);
				});
			}

			await broadcastEnvelope(makeHello());
			if (currentGenesis !== null) {
				await broadcastEnvelope(makeGenesisEnvelope(currentGenesis));
			} else if (!input.isCreator) {
				await broadcastEnvelope({
					kind: "hm-genesis-request",
					peerId: localPeerId,
					generation: 0,
				});
			}

			heartbeatTimer = setInterval(runHeartbeatTick, heartbeatIntervalMs);
			return emitState(true);
		},

		async addBackupHost(targetPeerId?: string): Promise<HostMigrationState> {
			const [backupPeer] = pickTargetPeers(1, targetPeerId === undefined ? undefined : [targetPeerId]);
			if (backupPeer === undefined) throw new Error("NEED_1_CONNECTED_PEER");
			const nextSignerSet = sortedCanonicalSignerSet([
				{ publicKey: localPublicKeyHex, signerId: localSignerId },
				{ publicKey: backupPeer.publicKeyHex, signerId: backupPeer.signerId },
			]);
			return executeSealAction("backup-1of2", "host-migration:backup-1of2", {
				nextQuorum: 1,
				nextSignerSet,
				requiredPeers: [backupPeer],
				targetProfileId: "delegated-trusted-v1",
			});
		},

		async upgradeToLobbyQuorum(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			const peers = pickTargetPeers(2, targetPeerIds);
			const nextSignerSet = sortedCanonicalSignerSet([
				{ publicKey: quorumKey(localPeerId), signerId: localSignerId },
				...peers.map((peer) => ({ publicKey: quorumKey(peer.peerId), signerId: peer.signerId })),
			]);
			return executeSealAction("quorum-2of3", "host-migration:quorum-2of3", {
				nextQuorum: 2,
				nextSignerSet,
				requiredPeers: peers,
				targetProfileId: "delegated-trusted-v1",
			});
		},

		async upgradeToBft(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			const peers = pickTargetPeers(3, targetPeerIds);
			const nextSignerSet = sortedCanonicalSignerSet([
				{ publicKey: quorumKey(localPeerId), signerId: localSignerId },
				...peers.map((peer) => ({ publicKey: quorumKey(peer.peerId), signerId: peer.signerId })),
			]);
			return executeSealAction("bft-3of4", "host-migration:bft-3of4", {
				nextQuorum: 3,
				nextSignerSet,
				requiredPeers: peers,
				targetProfileId: "attested-bft-v1",
			});
		},

		async handoffHost(targetPeerId?: string): Promise<HostMigrationState> {
			const [newHost] = pickTargetPeers(1, targetPeerId === undefined ? undefined : [targetPeerId]);
			if (newHost === undefined) throw new Error("NEED_1_CONNECTED_PEER");
			const nextSignerSet = sortedCanonicalSignerSet([{ publicKey: newHost.publicKeyHex, signerId: newHost.signerId }]);
			return executeSealAction("handoff-1of1", "host-migration:handoff-1of1", {
				nextQuorum: 1,
				nextSignerSet,
				requiredPeers: [newHost],
			});
		},

		async sealEpoch(closeReason = "host-migration:seal"): Promise<HostMigrationState> {
			return executeSealAction("seal", closeReason);
		},

		async triggerFailover(): Promise<HostMigrationState> {
			return executeSealAction("failover", "host-migration:failover");
		},

		async recordOperation(operation: Readonly<Record<string, unknown>>): Promise<void> {
			if (closed || coordinator === null) return;
			const status = coordinator.status();
			if (status.quorum === 1 && status.signerIds.length === 1 && coordinator.transitions().length === 0) {
				// Un-migrated solo 1-of-1 room: the v3 room session already owns durable state;
				// skip redundant per-op certified-sidecar signing/memory growth.
				return;
			}
			try {
				await coordinator.issueOperation(operation);
			} catch {
				// Best-effort mirror of app durable ops into certified state digest.
			}
		},

		isLocalHostAuthority(): boolean {
			const current = computeState();
			return current.ready && current.localRole === "leader" && closable;
		},

		assertEpochsClosable,

		epochsClosable,

		state(): HostMigrationState {
			return computeState();
		},

		coordinatorStatus(): MultiSignerCloseCoordinatorStatus | null {
			return coordinator?.status() ?? null;
		},

		currentTrust(): CertifiedAnchorTrust | null {
			return coordinator?.authority() ?? null;
		},

		transitions(): readonly CertifiedEpochTransition[] {
			return coordinator?.transitions() ?? Object.freeze([]);
		},

		subscribe(listener: (state: HostMigrationState) => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			if (heartbeatTimer !== undefined) {
				clearInterval(heartbeatTimer);
				heartbeatTimer = undefined;
			}
			if (disconnectTimer !== undefined) {
				clearTimeout(disconnectTimer);
				disconnectTimer = undefined;
			}
			if (closableTimer !== undefined) {
				clearTimeout(closableTimer);
				closableTimer = undefined;
			}
			unlistenChannel?.();
			unlistenChannel = undefined;
			unsubConnect?.();
			unsubConnect = undefined;
			unsubDisconnect?.();
			unsubDisconnect = undefined;
			input.channel.close();
			await runSerialized(() => closeCurrentCoordinator());
			await quorumVoter?.close();
			listeners.clear();
		},
	});
}
