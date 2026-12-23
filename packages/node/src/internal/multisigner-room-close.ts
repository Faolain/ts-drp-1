import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { FinalitySigner } from "@ts-drp/keychain/finality";
import type { CertifiedAnchorTrust } from "@ts-drp/protocol-v3";
import {
	assembleSealQC,
	buildProposalBundle,
	type CertifiedProposalBundle,
	type CertifiedRoundChangeCarrier,
	type CertifiedSignerInfo,
	type CertifiedVoteCarrier,
	openCertifiedSuccessorTrust,
	prepareCertifiedClose,
	resolveCertifiedSigners,
	validateCertifiedSignerRotation,
} from "@ts-drp/protocol-v3/creator-close";
import {
	openSealAuthority,
	type SealAuthority,
	verifyProposalBundle,
	verifyRoundChange,
	verifySealQC,
	verifySealVoteCarrier,
} from "@ts-drp/protocol-v3/seal";
import { createSealVoter, type SealStorePort, type SealVoterHandle } from "@ts-drp/seal";
import { resolveSealStorePort } from "@ts-drp/seal/internal/storage-port";
import {
	createSealPacemaker,
	leaderForRound,
	type PacemakerEvent,
	type SealPacemakerHandle,
} from "@ts-drp/seal/pacemaker";

export type MultiSignerProfileId = "attested-bft-v1" | "delegated-trusted-v1";

/**
 * Checks whether the coordinator supports a profile.
 * @param profileId - Candidate profile.
 * @returns Whether the profile supports certified multisigner close.
 */
export function isMultiSignerProfile(profileId: string): profileId is MultiSignerProfileId {
	return profileId === "delegated-trusted-v1" || profileId === "attested-bft-v1";
}

export interface MultiSignerVertexEnvelope {
	readonly anchor: string;
	readonly author: string;
	readonly authorSequence: number;
	readonly epoch: number;
	readonly logicalTime: number;
	readonly preimageBytes: Uint8Array;
	readonly signature: Uint8Array;
}

export interface CertifiedEpochTransition {
	readonly epoch: number;
	readonly exactCanonicalCommitQcBytes: Uint8Array;
	readonly exactCanonicalCutValueBytes: Uint8Array;
	readonly round: number;
	readonly snapshotBytes: Uint8Array;
	readonly successorAnchorDigest: string;
	readonly successorEpoch: number;
	readonly valueDigest: string;
}

export interface CertifiedNextSignerEntry {
	readonly publicKey: string;
	readonly signerId: string;
}

export interface MultiSignerLocalSignerConfig {
	/** Optional separate key for certified thresholds above one. Null disables quorum signing. */
	readonly quorumSigner?: MultiSignerLocalSignerConfig | null;
	readonly expectedStorageIncarnation: string;
	readonly signer: FinalitySigner;
	readonly signerPublicKey: Uint8Array;
	readonly store: SealStorePort;
}

export type MultiSignerWireMessage =
	| Readonly<{
			kind: "ms-close-intent";
			epoch: number;
			closeReason: string;
			exactCanonicalNextSignerSetBytes?: Uint8Array;
			nextQuorum?: number;
	  }>
	| Readonly<{
			kind: "ms-vertex";
			vertex: MultiSignerVertexEnvelope;
	  }>
	| Readonly<{
			kind: "ms-proposal";
			epoch: number;
			round: number;
			proposerId: string;
			bundle: CertifiedProposalBundle;
			snapshotBytes: Uint8Array;
	  }>
	| Readonly<{
			kind: "ms-vote";
			epoch: number;
			round: number;
			phase: "prepare" | "commit";
			signerId: string;
			carrier: CertifiedVoteCarrier;
	  }>
	| Readonly<{
			kind: "ms-qc";
			epoch: number;
			round: number;
			phase: "prepare" | "commit";
			exactCanonicalQcBytes: Uint8Array;
	  }>
	| Readonly<{
			kind: "ms-round-change";
			epoch: number;
			round: number;
			signerId: string;
			carrier: CertifiedRoundChangeCarrier;
	  }>
	| Readonly<{
			kind: "ms-epoch-commit";
			transition: CertifiedEpochTransition;
	  }>
	| Readonly<{
			kind: "ms-sync-request";
			requesterId: string;
			fromEpoch: number;
	  }>
	| Readonly<{
			kind: "ms-sync-response";
			targetId: string;
			transitions: readonly CertifiedEpochTransition[];
			epochVertices: readonly MultiSignerVertexEnvelope[];
	  }>;

export interface MultiSignerRoomTransport {
	readonly peerId: string;
	broadcast(message: MultiSignerWireMessage): Promise<void> | void;
	subscribe(handler: (message: MultiSignerWireMessage, fromPeerId: string) => void): () => void;
}

export interface MultiSignerEquivocationEvidence {
	readonly epoch: number;
	readonly first: CertifiedVoteCarrier | CertifiedProposalBundle;
	readonly kind: "proposal-equivocation" | "vote-equivocation";
	readonly phase: "commit" | "prepare" | "proposal";
	readonly round: number;
	readonly second: CertifiedVoteCarrier | CertifiedProposalBundle;
	readonly signerId: string;
}

export interface MultiSignerRejectionRecord {
	readonly kind: string;
	readonly reason: string;
}

export interface MultiSignerSealResult {
	readonly elapsedMs: number;
	readonly epoch: number;
	readonly failoverOccurred: boolean;
	readonly leaderId: string;
	readonly nextQuorum: number;
	readonly nextSignerIds: readonly string[];
	readonly profileId: MultiSignerProfileId;
	readonly qcDigest: string;
	readonly quorum: number;
	readonly round: number;
	readonly signerIds: readonly string[];
	readonly stateDigest: string;
	readonly successorAnchorDigest: string;
	readonly successorEpoch: number;
	readonly valueDigest: string;
}

export interface MultiSignerCloseCoordinatorStatus {
	readonly currentAnchorDigest: string;
	readonly currentEpoch: number;
	readonly equivocationsDetected: number;
	readonly finalizedTransitions: number;
	readonly localSignerId: string | null;
	readonly pacemakerRound: number | null;
	readonly profileId: MultiSignerProfileId;
	readonly quorum: number;
	readonly rejectedMessages: number;
	readonly role: "observer" | "signer" | "writer";
	readonly signerCount: number;
	readonly signerIds: readonly string[];
	readonly stateDigest: string;
}

type RejectionListener = (rejection: MultiSignerRejectionRecord) => void;

type PacemakerListener = (event: PacemakerEvent) => void;

type EquivocationListener = (evidence: MultiSignerEquivocationEvidence) => void;

export interface CreateMultiSignerCloseCoordinatorInput {
	/** Authorized writer public keys keyed by lowercase hex author ID. */
	readonly authorizedAuthors: ReadonlyMap<string, Uint8Array>;
	readonly exactCanonicalAvailabilityPolicyBytes: Uint8Array;
	readonly exactCanonicalParametersBytes: Uint8Array;
	readonly initialTrust: CertifiedAnchorTrust;
	/** Optional local author identity for issuing signed v3 vertices. */
	readonly localAuthor?: Readonly<{
		readonly authorId: string;
		signRegisteredVertexDigest(digest: Uint8Array): Promise<Uint8Array> | Uint8Array;
	}>;
	/** Optional local finality signer + durable SQLite/IDB SealStorePort (present for active or standby signers). */
	readonly localSigner?: MultiSignerLocalSignerConfig;
	readonly onEquivocation?: EquivocationListener;
	readonly onPacemakerEvent?: PacemakerListener;
	readonly onRejection?: RejectionListener;
	readonly transport: MultiSignerRoomTransport;
}

export interface MultiSignerSealEpochOptions {
	readonly closeReason?: string;
	readonly nextQuorum?: number;
	readonly nextSignerSet?: readonly CertifiedNextSignerEntry[];
	readonly timeoutMs?: number;
}

export interface MultiSignerCloseCoordinatorHandle {
	/** Attaches or updates local finality signer custody (e.g., when a late-joining writer is promoted to signer). */
	attachLocalSigner(signer: MultiSignerLocalSignerConfig): Promise<void>;
	/** Authorizes an additional writer public key (e.g., for a late-joining player). */
	authorizeAuthor(authorId: string, publicKey: Uint8Array): void;
	close(): Promise<void>;
	currentTrust(): CertifiedAnchorTrust;
	equivocations(): readonly MultiSignerEquivocationEvidence[];
	/** Inspects the authenticated folded state map (sorted deterministic key/value projection). */
	foldedState(): Readonly<Record<string, unknown>>;
	/** Injects a message directly (useful for testing Byzantine/forged carrier handling). */
	ingestMessage(message: MultiSignerWireMessage, fromPeerId?: string): Promise<void>;
	/** Issues a real Ed25519-signed v3 vertex bound to the current certified epoch & anchor. */
	issueOperation(operation: Readonly<Record<string, unknown>>): Promise<MultiSignerVertexEnvelope>;
	/** Requests certified epoch transitions + live vertices from peers to catch up on reopen. */
	requestCatchUp(options?: Readonly<{ timeoutMs?: number }>): Promise<number>;
	rejections(): readonly MultiSignerRejectionRecord[];
	/** Triggers a live multi-signer epoch close (optionally rotating nextSignerSet & nextQuorum at the epoch boundary). */
	sealEpoch(options?: MultiSignerSealEpochOptions): Promise<MultiSignerSealResult>;
	/** Last QC-backed per-writer frontier. Speculative vertices never advance it. */
	settledSequences(): Readonly<Record<string, number>>;
	stateDigest(): string;
	status(): MultiSignerCloseCoordinatorStatus;
	transitions(): readonly CertifiedEpochTransition[];
}

interface FoldedRoomSnapshot {
	readonly authorSequences: Record<string, number>;
	readonly state: Record<string, unknown>;
}

interface EpochCloseState {
	readonly authority: SealAuthority;
	readonly epoch: number;
	readonly pacemaker: SealPacemakerHandle;
	readonly voter: SealVoterHandle;
}

const VERTEX_DOMAIN = "ts-drp/vertex/v3";
const STATE_DOMAIN = "ts-drp/state/v3";
const SNAPSHOT_MANIFEST_DOMAIN = "ts-drp/snapshot-manifest/v3";
const CLOSE_SET_DOMAIN = "ts-drp/close-set/v3";
const HISTORY_ROOT_DOMAIN = "ts-drp/history-root/v3";
const ZERO_DIGEST = "0".repeat(64);
const textEncoder = new TextEncoder();

function hex(bytes: Uint8Array): string {
	let output = "";
	for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
	return output;
}

function compareUtf8(left: string, right: string): number {
	return compareBytes(textEncoder.encode(left), textEncoder.encode(right));
}

function plainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

function encodeFoldedSnapshot(snapshot: FoldedRoomSnapshot): Uint8Array {
	const sortedState: Record<string, unknown> = Object.create(null);
	for (const key of Object.keys(snapshot.state).sort(compareUtf8)) {
		sortedState[key] = snapshot.state[key];
	}
	const sortedSequences: Record<string, number> = {};
	for (const author of Object.keys(snapshot.authorSequences).sort(compareUtf8)) {
		sortedSequences[author] = snapshot.authorSequences[author] as number;
	}
	return encodeCanonical({
		authorSequences: sortedSequences,
		kind: "drp-multisigner-state-snapshot-v1",
		state: sortedState,
	});
}

function decodeFoldedSnapshot(bytes: Uint8Array): FoldedRoomSnapshot | undefined {
	try {
		const decoded = decodeCanonical(bytes);
		if (
			!plainRecord(decoded) ||
			decoded.kind !== "drp-multisigner-state-snapshot-v1" ||
			!plainRecord(decoded.state) ||
			!plainRecord(decoded.authorSequences)
		) {
			return undefined;
		}
		const authorSequences: Record<string, number> = {};
		for (const [author, seq] of Object.entries(decoded.authorSequences)) {
			if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return undefined;
			authorSequences[author] = seq;
		}
		const state: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(decoded.state).sort(compareUtf8)) {
			state[key] = structuredClone(decoded.state[key]);
		}
		return { authorSequences, state };
	} catch {
		return undefined;
	}
}

function computeStateDigest(snapshotBytes: Uint8Array): string {
	return hex(hashDomain(STATE_DOMAIN, snapshotBytes));
}

async function readDurableCarrierFromStore(
	store: SealStorePort,
	scope: Readonly<{
		epoch: number;
		objectId: string;
		phase: "commit" | "prepare" | "round-change";
		round: number;
		signerId: string;
	}>
): Promise<CertifiedVoteCarrier | undefined> {
	const adapter = resolveSealStorePort(store);
	if (adapter?.acquireSigningDependencyObservation === undefined) return undefined;
	const observation = await adapter.acquireSigningDependencyObservation({ objectId: scope.objectId });
	try {
		for (const frameBytes of observation.readExactCanonicalRows()) {
			const frame = decodeCanonical(frameBytes, {
				maxBytes: frameBytes.byteLength,
				maxDepth: 128,
				maxItems: 65_536,
			});
			if (!Array.isArray(frame) || frame.length !== 3) continue;
			const [table, key, row] = frame;
			if (table !== "voteSlots" || !Array.isArray(key) || key.length !== 5 || !plainRecord(row)) continue;
			if (
				key[0] !== scope.objectId ||
				key[1] !== scope.epoch ||
				key[2] !== scope.round ||
				key[3] !== scope.phase ||
				key[4] !== scope.signerId
			) {
				continue;
			}
			const carrier = row.carrier;
			if (
				plainRecord(carrier) &&
				carrier.exactCanonicalPreimageBytes instanceof Uint8Array &&
				carrier.signature instanceof Uint8Array &&
				carrier.signature.byteLength === 64
			) {
				return Object.freeze({
					exactCanonicalPreimageBytes: Uint8Array.from(carrier.exactCanonicalPreimageBytes),
					signature: Uint8Array.from(carrier.signature),
				});
			}
		}
		return undefined;
	} finally {
		await observation.release();
	}
}

/**
 * Coordinates live multi-signer / BFT epoch sealing (delegated-trusted-v1 and attested-bft-v1)
 * using the real @ts-drp/seal voter + pacemaker state machine and @ts-drp/protocol-v3 Ed25519 QC verification.
 * @param input - Initial trust, storage, local capabilities and transport.
 * @returns Coordinator for the certified room.
 */
export function createMultiSignerCloseCoordinator(
	input: CreateMultiSignerCloseCoordinatorInput
): Promise<MultiSignerCloseCoordinatorHandle> {
	try {
		return Promise.resolve(openMultiSignerCloseCoordinator(input));
	} catch (error) {
		return Promise.reject(error);
	}
}

/**
 * Starts the coordinator with optional live room adoption hooks.
 * @param input - Certified room configuration.
 * @param live - Room operations synchronized with epoch changes.
 * @returns Active close coordinator.
 */
export function openMultiSignerCloseCoordinator(
	input: CreateMultiSignerCloseCoordinatorInput,
	live?: Readonly<{
		snapshot?: Uint8Array;
		adopt(transition: CertifiedEpochTransition): Promise<void>;
	}>
): MultiSignerCloseCoordinatorHandle {
	const initialMeta = resolveCertifiedSigners(input.initialTrust);
	if (!initialMeta.ok) {
		throw new TypeError(`invalid certified trust root: ${initialMeta.reason}`);
	}
	if (!isMultiSignerProfile(initialMeta.profileId)) {
		throw new TypeError(`unsupported multi-signer profile: ${String(initialMeta.profileId)}`);
	}

	let trust: CertifiedAnchorTrust = input.initialTrust;
	let meta = initialMeta;
	let signerRoster: readonly CertifiedSignerInfo[] = initialMeta.signers;
	let signerIds: readonly string[] = Object.freeze(signerRoster.map((entry) => entry.signerId));
	let configuredSigner = input.localSigner;
	let localSignerConfig: MultiSignerLocalSignerConfig | undefined;
	let localSignerId: string | null = null;
	let role: "observer" | "signer" | "writer" = input.localAuthor !== undefined ? "writer" : "observer";

	const refreshActiveRosterAndRole = (): void => {
		localSignerConfig =
			trust.quorum > 1 && configuredSigner?.quorumSigner !== undefined
				? (configuredSigner.quorumSigner ?? undefined)
				: configuredSigner;
		signerRoster = meta.signers;
		signerIds = Object.freeze(signerRoster.map((entry) => entry.signerId));
		if (localSignerConfig !== undefined) {
			const probe = openSealAuthority({
				signerPublicKey: localSignerConfig.signerPublicKey,
				trust,
			});
			localSignerId = probe.ok ? probe.signerId : null;
		} else {
			localSignerId = null;
		}
		role = localSignerId !== null ? "signer" : input.localAuthor !== undefined ? "writer" : "observer";
	};
	refreshActiveRosterAndRole();

	const availabilityPolicyDigest = hex(
		hashDomain("ts-drp/availability-policy/v3", input.exactCanonicalAvailabilityPolicyBytes)
	);
	const authorizedAuthors = new Map<string, Uint8Array>();
	for (const [authorId, keyBytes] of input.authorizedAuthors.entries()) {
		authorizedAuthors.set(authorId, Uint8Array.from(keyBytes));
	}

	let baseSnapshot: FoldedRoomSnapshot = { authorSequences: {}, state: {} };
	if (live !== undefined) {
		if (
			hex(hashDomain("ts-drp/parameters/v3", input.exactCanonicalParametersBytes)) !==
			meta.currentAnchor.parametersDigest
		)
			throw new TypeError("CERTIFIED_PARAMETERS_MISMATCH");
		const bytes = live.snapshot ?? encodeFoldedSnapshot(baseSnapshot);
		const snapshot = decodeFoldedSnapshot(bytes);
		if (!snapshot || computeStateDigest(bytes) !== meta.currentAnchor.stateDigest)
			throw new TypeError("CERTIFIED_SNAPSHOT_MISMATCH");
		baseSnapshot = snapshot;
	}
	let epochVertices = new Map<
		string,
		Readonly<{ envelope: MultiSignerVertexEnvelope; operation: Readonly<Record<string, unknown>> }>
	>();
	const latestAuthorSequences = new Map<string, number>();
	const syncLatestAuthorSequencesFromBase = (): void => {
		latestAuthorSequences.clear();
		for (const [authorId, seq] of Object.entries(baseSnapshot.authorSequences)) {
			latestAuthorSequences.set(authorId, seq);
		}
	};
	syncLatestAuthorSequencesFromBase();
	const certifiedTransitions: CertifiedEpochTransition[] = [];
	const equivocationLog: MultiSignerEquivocationEvidence[] = [];
	const rejectionLog: MultiSignerRejectionRecord[] = [];

	let activeClose: EpochCloseState | null = null;
	let closed = false;
	let closeReasonCurrent = "scheduled";
	let closeStartMs = 0;
	let pendingNextSignerSetBytes: Uint8Array | null = null;
	let pendingNextQuorum: number | undefined = undefined;

	// Per-epoch consensus tracking (cleared on epoch advance).
	const proposalsByRound = new Map<
		number,
		Readonly<{ bundle: CertifiedProposalBundle; snapshotBytes: Uint8Array; valueDigest: string }>
	>();
	const cutValueByDigest = new Map<string, Readonly<{ cutBytes: Uint8Array; snapshotBytes: Uint8Array }>>();
	const prepareVotesByRound = new Map<
		number,
		Map<string, Readonly<{ carrier: CertifiedVoteCarrier; valueDigest: string }>>
	>();
	const commitVotesByRound = new Map<
		number,
		Map<string, Readonly<{ carrier: CertifiedVoteCarrier; valueDigest: string }>>
	>();
	const prepareQcEmittedRounds = new Set<number>();
	const commitQcEmittedRounds = new Set<number>();
	const roundChangesByRound = new Map<
		number,
		Map<
			string,
			Readonly<{
				carrier: CertifiedRoundChangeCarrier;
				highestPrepareQcBytes: Uint8Array | null;
				highestPrepareQcDigest: string | null;
				highestPrepareQcRound: number | null;
				highestPrepareQcValueDigest: string | null;
			}>
		>
	>();
	const proposedRounds = new Set<number>();
	const broadcastedRoundChanges = new Set<number>();

	const epochWaiters = new Map<
		number,
		Set<Readonly<{ resolve(result: MultiSignerSealResult): void; reject(error: Error): void }>>
	>();
	const catchUpWaiters = new Set<() => void>();

	let queueTail: Promise<void> = Promise.resolve();
	const enqueue = <T>(task: () => T | Promise<T>): Promise<T> => {
		const next = queueTail.then(task);
		queueTail = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	};

	const recordRejection = (kind: string, reason: string): void => {
		const record = Object.freeze({ kind, reason });
		rejectionLog.push(record);
		input.onRejection?.(record);
	};

	const recordEquivocation = (evidence: MultiSignerEquivocationEvidence): void => {
		const frozen = Object.freeze(evidence);
		equivocationLog.push(frozen);
		input.onEquivocation?.(frozen);
	};

	const computeFoldedSnapshot = (): FoldedRoomSnapshot => {
		const state: Record<string, unknown> = structuredClone(baseSnapshot.state);
		const authorSequences: Record<string, number> = { ...baseSnapshot.authorSequences };
		const sorted = [...epochVertices.entries()].sort(([leftDigest, left], [rightDigest, right]) => {
			if (left.envelope.logicalTime !== right.envelope.logicalTime) {
				return left.envelope.logicalTime - right.envelope.logicalTime;
			}
			return compareUtf8(leftDigest, rightDigest);
		});
		for (const [, entry] of sorted) {
			const op = entry.operation;
			const prevSeq = authorSequences[entry.envelope.author] ?? -1;
			if (entry.envelope.authorSequence > prevSeq) {
				authorSequences[entry.envelope.author] = entry.envelope.authorSequence;
			}
			if (typeof op.key === "string") {
				if (op.type === "delete") {
					delete state[op.key];
				} else {
					Object.defineProperty(state, op.key, {
						value: structuredClone(op.value),
						enumerable: true,
						configurable: true,
						writable: true,
					});
				}
			}
		}
		return { authorSequences, state };
	};

	// A frontier settles a contiguous prefix. Out-of-order delivery may fill a gap
	// before close, but an equivocation or missing sequence cannot advance it.
	const canSettleEpoch = (): boolean => {
		const next = new Map<string, number>();
		const ordered = [...epochVertices.values()].sort((a, b) => a.envelope.authorSequence - b.envelope.authorSequence);
		for (const {
			envelope: { author, authorSequence },
		} of ordered) {
			const expected = next.get(author) ?? (baseSnapshot.authorSequences[author] ?? -1) + 1;
			if (authorSequence !== expected) return false;
			next.set(author, expected + 1);
		}
		return true;
	};

	const currentSnapshotBytes = (): Uint8Array => encodeFoldedSnapshot(computeFoldedSnapshot());
	const currentStateDigest = (): string => computeStateDigest(currentSnapshotBytes());

	const broadcastSafe = async (message: MultiSignerWireMessage): Promise<void> => {
		if (closed) return;
		await input.transport.broadcast(message);
	};

	const clearEpochConsensusState = async (): Promise<void> => {
		const existing = activeClose;
		activeClose = null;
		if (existing !== null) {
			await existing.pacemaker.stop();
		}
		proposalsByRound.clear();
		cutValueByDigest.clear();
		prepareVotesByRound.clear();
		commitVotesByRound.clear();
		prepareQcEmittedRounds.clear();
		commitQcEmittedRounds.clear();
		roundChangesByRound.clear();
		proposedRounds.clear();
		broadcastedRoundChanges.clear();
		pendingNextSignerSetBytes = null;
		pendingNextQuorum = undefined;
	};

	const ensureActiveClose = async (): Promise<EpochCloseState | null> => {
		if (closed || localSignerConfig === undefined || localSignerId === null) return null;
		if (activeClose !== null && activeClose.epoch === trust.currentEpoch) return activeClose;
		if (activeClose !== null) {
			await activeClose.pacemaker.stop();
			activeClose = null;
		}
		const openedAuthority = openSealAuthority({
			signerPublicKey: localSignerConfig.signerPublicKey,
			trust,
		});
		if (!openedAuthority.ok) {
			throw new Error(`failed to open seal authority for epoch ${trust.currentEpoch}: ${openedAuthority.reason}`);
		}
		const createdVoter = await createSealVoter({
			authority: openedAuthority.authority,
			expectedStorageIncarnation: localSignerConfig.expectedStorageIncarnation,
			signer: localSignerConfig.signer,
			store: localSignerConfig.store,
		});
		if (!createdVoter.ok) {
			throw new Error(`failed to create seal voter for epoch ${trust.currentEpoch}: ${createdVoter.reason}`);
		}
		const epochBound = trust.currentEpoch;
		const metrics = Object.freeze({
			traceFunc(_name: string, operation: (event: PacemakerEvent) => unknown) {
				return (event: PacemakerEvent): unknown => {
					input.onPacemakerEvent?.(event);
					if (event.kind === "round_entered" && event.round >= 1 && event.epoch === epochBound) {
						// Schedule outbox dispatch after pacemaker finishes its current turn.
						queueMicrotask(() => {
							void enqueue(() => publishLocalRoundChange(epochBound, event.round));
						});
					}
					return operation(event);
				};
			},
		});
		const createdPacemaker = await createSealPacemaker({
			authority: openedAuthority.authority,
			metrics,
			store: localSignerConfig.store,
			voter: createdVoter.voter,
		});
		if (!createdPacemaker.ok) {
			throw new Error(`failed to create seal pacemaker for epoch ${trust.currentEpoch}: ${createdPacemaker.reason}`);
		}
		activeClose = {
			authority: openedAuthority.authority,
			epoch: epochBound,
			pacemaker: createdPacemaker.pacemaker,
			voter: createdVoter.voter,
		};
		return activeClose;
	};

	const publishLocalRoundChange = async (epoch: number, round: number): Promise<void> => {
		if (closed || localSignerConfig === undefined || localSignerId === null) return;
		if (epoch !== trust.currentEpoch || round < 1 || broadcastedRoundChanges.has(round)) return;
		const closeState = await ensureActiveClose();
		if (closeState === null || closeState.epoch !== epoch) return;
		const carrier = await readDurableCarrierFromStore(localSignerConfig.store, {
			epoch,
			objectId: trust.objectId,
			phase: "round-change",
			round,
			signerId: localSignerId,
		});
		if (carrier === undefined) return;
		broadcastedRoundChanges.add(round);
		const rcCarrier: CertifiedRoundChangeCarrier = Object.freeze({
			exactCanonicalRoundChangeBytes: carrier.exactCanonicalPreimageBytes,
			signature: carrier.signature,
		});
		// Record our own round-change locally so leader checks include ourselves.
		await recordVerifiedRoundChange(closeState, round, rcCarrier, false);
		await broadcastSafe({
			carrier: rcCarrier,
			epoch,
			kind: "ms-round-change",
			round,
			signerId: localSignerId,
		});
	};

	const closeSetRootForEpoch = (): string =>
		epochVertices.size === 0
			? ZERO_DIGEST
			: hex(hashDomain(CLOSE_SET_DOMAIN, encodeCanonical([...epochVertices.keys()].sort(compareUtf8))));
	const prepareLocalCutAndSnapshot = (): Readonly<{
		exactCanonicalCutValueBytes: Uint8Array;
		snapshotBytes: Uint8Array;
		valueDigest: string;
	}> => {
		const snapshotBytes = currentSnapshotBytes();
		const stateDigest = computeStateDigest(snapshotBytes);
		const closeSetRoot = closeSetRootForEpoch();
		const closeSetCount = epochVertices.size;
		const previousHistorySize = typeof meta.currentAnchor.historySize === "number" ? meta.currentAnchor.historySize : 0;
		const previousHistoryRoot =
			typeof meta.currentAnchor.historyRoot === "string" ? meta.currentAnchor.historyRoot : ZERO_DIGEST;
		const historySize = previousHistorySize + closeSetCount;
		const historyRoot = hex(
			hashDomain(
				HISTORY_ROOT_DOMAIN,
				encodeCanonical({
					closeSetCount,
					closeSetRoot,
					epoch: trust.currentEpoch,
					previousHistoryRoot,
				})
			)
		);
		const snapshotManifestDigest = hex(
			hashDomain(
				SNAPSHOT_MANIFEST_DOMAIN,
				encodeCanonical({
					byteLength: snapshotBytes.byteLength,
					epoch: trust.currentEpoch,
					objectId: trust.objectId,
					stateDigest,
				})
			)
		);
		const prepared = prepareCertifiedClose({
			aclDigest: meta.currentAnchor.aclDigest as string,
			archiveIndexRoot: meta.currentAnchor.archiveIndexRoot as string,
			blueprintDigest: meta.currentAnchor.blueprintDigest as string,
			closeReason: closeReasonCurrent,
			closeSetCount,
			closeSetRoot,
			currentTrust: trust,
			exactCanonicalAvailabilityPolicyBytes: input.exactCanonicalAvailabilityPolicyBytes,
			exactCanonicalNextSignerSetBytes: pendingNextSignerSetBytes ?? meta.exactCanonicalSignerSetBytes,
			exactCanonicalParametersBytes: input.exactCanonicalParametersBytes,
			historyRoot,
			historySize,
			...(pendingNextQuorum === undefined ? {} : { nextQuorum: pendingNextQuorum }),
			snapshotManifestDigest,
			stateDigest,
		});
		if (!prepared.ok) {
			throw new Error(`failed to prepare certified close for epoch ${trust.currentEpoch}: ${prepared.reason}`);
		}
		return Object.freeze({
			exactCanonicalCutValueBytes: prepared.exactCanonicalCutValueBytes,
			snapshotBytes,
			valueDigest: prepared.valueDigest,
		});
	};

	const attemptLeaderProposal = async (
		closeState: EpochCloseState,
		round: number,
		newRoundCertificate?: readonly CertifiedRoundChangeCarrier[],
		lockedValueDigest?: string | null
	): Promise<void> => {
		if (closed || localSignerId === null) return;
		if (leaderForRound(signerIds, round) !== localSignerId) return;
		if (proposedRounds.has(round)) return;
		if (round > 0 && (newRoundCertificate === undefined || newRoundCertificate.length !== trust.quorum)) return;

		let cutBytes: Uint8Array;
		let snapshotBytes: Uint8Array;
		let valueDigest: string;
		if (lockedValueDigest !== undefined && lockedValueDigest !== null) {
			const cached = cutValueByDigest.get(lockedValueDigest);
			if (cached === undefined) {
				// Cannot propose a conflicting cut when locked on an unseen CutValue; wait for proposal/sync.
				return;
			}
			cutBytes = cached.cutBytes;
			snapshotBytes = cached.snapshotBytes;
			valueDigest = lockedValueDigest;
		} else {
			if (live && !canSettleEpoch()) {
				recordRejection("ms-proposal", "NONCONTIGUOUS_AUTHOR_SEQUENCE");
				return;
			}
			const prepared = prepareLocalCutAndSnapshot();
			cutBytes = prepared.exactCanonicalCutValueBytes;
			snapshotBytes = prepared.snapshotBytes;
			valueDigest = prepared.valueDigest;
		}

		// Ensure local voter has entered `round` before voting.
		const voterBefore = closeState.voter.status();
		if (round > voterBefore.enteredRound) {
			const rcResult = await closeState.voter.roundChange({ expectedRevision: voterBefore.revision, round });
			if (!plainRecord(rcResult) || rcResult.ok !== true) return;
		}

		const voted = await closeState.voter.vote({
			exactCanonicalCutValueBytes: cutBytes,
			expectedRevision: closeState.voter.status().revision,
			phase: "prepare",
			round,
		});
		if (!voted.ok) {
			recordRejection("ms-proposal-local-vote", voted.reason);
			return;
		}

		const built = buildProposalBundle({
			authority: closeState.authority,
			epoch: closeState.epoch,
			exactCanonicalCutValueBytes: cutBytes,
			leaderVote: voted.stored,
			...(newRoundCertificate === undefined ? {} : { newRoundCertificate }),
			objectId: trust.objectId,
			round,
		});
		if (!built.ok) {
			recordRejection("ms-proposal-build", built.reason);
			return;
		}

		proposedRounds.add(round);
		cutValueByDigest.set(
			valueDigest,
			Object.freeze({ cutBytes: Uint8Array.from(cutBytes), snapshotBytes: Uint8Array.from(snapshotBytes) })
		);
		proposalsByRound.set(
			round,
			Object.freeze({ bundle: built.bundle, snapshotBytes: Uint8Array.from(snapshotBytes), valueDigest })
		);

		// Observe our own proposal in pacemaker so activeCutValueBytes/activeProposalRound are armed for commit voting!
		await closeState.pacemaker.observeProposalBundle(built.bundle as unknown as Readonly<Record<string, unknown>>);

		// Broadcast proposal & leader prepare vote before evaluating local quorum (critical for q=1 seals!).
		await broadcastSafe({
			bundle: built.bundle,
			epoch: closeState.epoch,
			kind: "ms-proposal",
			proposerId: localSignerId,
			round,
			snapshotBytes: Uint8Array.from(snapshotBytes),
		});
		await broadcastSafe({
			carrier: voted.stored,
			epoch: closeState.epoch,
			kind: "ms-vote",
			phase: "prepare",
			round,
			signerId: localSignerId,
		});
		await recordVerifiedVote(closeState, "prepare", round, localSignerId, voted.stored);
	};

	const recordVerifiedRoundChange = async (
		closeState: EpochCloseState,
		round: number,
		carrier: CertifiedRoundChangeCarrier,
		feedPacemaker: boolean
	): Promise<void> => {
		const verified = verifyRoundChange({
			authority: closeState.authority,
			exactCanonicalRoundChangeBytes: carrier.exactCanonicalRoundChangeBytes,
			signature: carrier.signature,
		});
		if (!verified.ok) {
			recordRejection("ms-round-change", verified.reason);
			return;
		}
		if (verified.round !== round) {
			recordRejection("ms-round-change", "round-mismatch");
			return;
		}
		if (feedPacemaker) {
			const observed = await closeState.pacemaker.observeRoundChange(carrier);
			if (!observed.ok) {
				recordRejection("ms-round-change", observed.reason ?? "pacemaker-rejected");
				return;
			}
		}
		let bySigner = roundChangesByRound.get(round);
		if (bySigner === undefined) {
			bySigner = new Map();
			roundChangesByRound.set(round, bySigner);
		}
		if (!bySigner.has(verified.signerId)) {
			bySigner.set(
				verified.signerId,
				Object.freeze({
					carrier: Object.freeze({
						exactCanonicalRoundChangeBytes: Uint8Array.from(carrier.exactCanonicalRoundChangeBytes),
						signature: Uint8Array.from(carrier.signature),
					}),
					highestPrepareQcBytes: verified.highestPrepareQcBytes,
					highestPrepareQcDigest: verified.highestPrepareQcDigest,
					highestPrepareQcRound: verified.highestPrepareQcRound,
					highestPrepareQcValueDigest: verified.highestPrepareQcValueDigest,
				})
			);
		}
		// If we are the deterministic leader for this failover round and have q round-changes, propose!
		if (
			localSignerId !== null &&
			leaderForRound(signerIds, round) === localSignerId &&
			bySigner.size >= trust.quorum &&
			!proposedRounds.has(round)
		) {
			const selectedEntries = [...bySigner.entries()]
				.sort(([left], [right]) => compareUtf8(left, right))
				.slice(0, trust.quorum);
			const newRoundCertificate = Object.freeze(selectedEntries.map(([, entry]) => entry.carrier));
			let highestRound = -1;
			let highestDigest: string | null = null;
			let lockedValueDigest: string | null = null;
			for (const [, entry] of selectedEntries) {
				if (
					entry.highestPrepareQcRound !== null &&
					entry.highestPrepareQcDigest !== null &&
					entry.highestPrepareQcValueDigest !== null
				) {
					if (
						entry.highestPrepareQcRound > highestRound ||
						(entry.highestPrepareQcRound === highestRound &&
							(highestDigest === null || entry.highestPrepareQcDigest < highestDigest))
					) {
						highestRound = entry.highestPrepareQcRound;
						highestDigest = entry.highestPrepareQcDigest;
						lockedValueDigest = entry.highestPrepareQcValueDigest;
					}
				}
			}
			await attemptLeaderProposal(closeState, round, newRoundCertificate, lockedValueDigest);
		}
	};

	const recordVerifiedVote = async (
		closeState: EpochCloseState,
		phase: "commit" | "prepare",
		round: number,
		claimedSignerId: string,
		carrier: CertifiedVoteCarrier
	): Promise<void> => {
		const verified = verifySealVoteCarrier({
			authority: closeState.authority,
			exactCanonicalPreimageBytes: carrier.exactCanonicalPreimageBytes,
			signature: carrier.signature,
		});
		if (!verified.ok) {
			recordRejection("ms-vote", verified.reason);
			return;
		}
		if (
			verified.epoch !== closeState.epoch ||
			verified.phase !== phase ||
			verified.round !== round ||
			verified.signerId !== claimedSignerId
		) {
			recordRejection("ms-vote", "vote-tuple-mismatch");
			return;
		}

		const table = phase === "prepare" ? prepareVotesByRound : commitVotesByRound;
		let bySigner = table.get(round);
		if (bySigner === undefined) {
			bySigner = new Map();
			table.set(round, bySigner);
		}
		const existing = bySigner.get(verified.signerId);
		if (existing !== undefined) {
			if (
				existing.valueDigest !== verified.valueDigest ||
				compareBytes(existing.carrier.exactCanonicalPreimageBytes, carrier.exactCanonicalPreimageBytes) !== 0
			) {
				recordEquivocation({
					epoch: closeState.epoch,
					first: existing.carrier,
					kind: "vote-equivocation",
					phase,
					round,
					second: Object.freeze({
						exactCanonicalPreimageBytes: Uint8Array.from(carrier.exactCanonicalPreimageBytes),
						signature: Uint8Array.from(carrier.signature),
					}),
					signerId: verified.signerId,
				});
				recordRejection("ms-vote", "EQUIVOCATION_DETECTED");
			}
			return;
		}

		bySigner.set(
			verified.signerId,
			Object.freeze({
				carrier: Object.freeze({
					exactCanonicalPreimageBytes: Uint8Array.from(carrier.exactCanonicalPreimageBytes),
					signature: Uint8Array.from(carrier.signature),
				}),
				valueDigest: verified.valueDigest,
			})
		);

		// Count votes for this exact valueDigest.
		const matchingVotes: CertifiedVoteCarrier[] = [];
		for (const entry of bySigner.values()) {
			if (entry.valueDigest === verified.valueDigest) matchingVotes.push(entry.carrier);
		}
		if (matchingVotes.length < trust.quorum) return;

		const emitted = phase === "prepare" ? prepareQcEmittedRounds : commitQcEmittedRounds;
		if (emitted.has(round)) return;

		const assembled = assembleSealQC({
			authority: closeState.authority,
			phase,
			quorum: trust.quorum,
			round,
			valueDigest: verified.valueDigest,
			votes: matchingVotes,
		});
		if (!assembled.ok) {
			recordRejection("ms-qc-assemble", assembled.reason);
			return;
		}
		emitted.add(round);

		if (phase === "prepare") {
			await broadcastSafe({
				epoch: closeState.epoch,
				exactCanonicalQcBytes: assembled.exactCanonicalQcBytes,
				kind: "ms-qc",
				phase: "prepare",
				round,
			});
			await handleVerifiedQc(closeState, "prepare", round, assembled.exactCanonicalQcBytes);
		} else {
			await broadcastSafe({
				epoch: closeState.epoch,
				exactCanonicalQcBytes: assembled.exactCanonicalQcBytes,
				kind: "ms-qc",
				phase: "commit",
				round,
			});
			const cached = cutValueByDigest.get(assembled.valueDigest);
			if (cached !== undefined) {
				const openedSuccessor = openCertifiedSuccessorTrust({
					currentTrust: trust,
					exactCanonicalCommitQcBytes: assembled.exactCanonicalQcBytes,
					exactCanonicalCutValueBytes: cached.cutBytes,
				});
				if (openedSuccessor.ok) {
					const transition: CertifiedEpochTransition = Object.freeze({
						epoch: closeState.epoch,
						exactCanonicalCommitQcBytes: Uint8Array.from(assembled.exactCanonicalQcBytes),
						exactCanonicalCutValueBytes: Uint8Array.from(cached.cutBytes),
						round: assembled.round,
						snapshotBytes: Uint8Array.from(cached.snapshotBytes),
						successorAnchorDigest: openedSuccessor.successorAnchorDigest,
						successorEpoch: openedSuccessor.trust.currentEpoch,
						valueDigest: assembled.valueDigest,
					});
					await broadcastSafe({ kind: "ms-epoch-commit", transition });
					await installCertifiedTransition(transition, assembled.signerIds);
				}
			}
		}
	};

	const handleVerifiedQc = async (
		closeState: EpochCloseState,
		phase: "commit" | "prepare",
		round: number,
		exactCanonicalQcBytes: Uint8Array
	): Promise<void> => {
		const verified = verifySealQC({ authority: closeState.authority, exactCanonicalQcBytes });
		if (!verified.ok || verified.phase !== phase || verified.round !== round) {
			recordRejection("ms-qc", verified.ok ? "qc-phase-or-round-mismatch" : verified.reason);
			return;
		}
		if (phase === "prepare") {
			const observed = await closeState.pacemaker.observePrepareQc(exactCanonicalQcBytes);
			if (!observed.ok) {
				recordRejection("ms-qc-prepare", observed.reason ?? "pacemaker-rejected");
				return;
			}
			if (localSignerConfig === undefined || localSignerId === null) return;
			// Read durable commit vote cast by pacemaker (or cast now if proposal arrived separately).
			let commitCarrier = await readDurableCarrierFromStore(localSignerConfig.store, {
				epoch: closeState.epoch,
				objectId: trust.objectId,
				phase: "commit",
				round,
				signerId: localSignerId,
			});
			if (commitCarrier === undefined) {
				const cached = cutValueByDigest.get(verified.valueDigest);
				if (cached !== undefined) {
					const committed = await closeState.voter.vote({
						exactCanonicalCutValueBytes: cached.cutBytes,
						expectedRevision: closeState.voter.status().revision,
						phase: "commit",
						round,
					});
					if (committed.ok) commitCarrier = committed.stored;
				}
			}
			if (commitCarrier !== undefined) {
				await broadcastSafe({
					carrier: commitCarrier,
					epoch: closeState.epoch,
					kind: "ms-vote",
					phase: "commit",
					round,
					signerId: localSignerId,
				});
				await recordVerifiedVote(closeState, "commit", round, localSignerId, commitCarrier);
			}
		} else {
			const observed = await closeState.pacemaker.observeCommitQc(exactCanonicalQcBytes);
			if (!observed.ok && observed.reason !== "FINALIZED") {
				recordRejection("ms-qc-commit", observed.reason ?? "pacemaker-rejected");
			}
		}
	};

	const installCertifiedTransition = async (
		transition: CertifiedEpochTransition,
		knownSignerIds?: readonly string[]
	): Promise<boolean> => {
		if (transition.epoch !== trust.currentEpoch) {
			if (transition.epoch > trust.currentEpoch) {
				recordRejection("ms-epoch-commit", "EPOCH_GAP");
			}
			return false;
		}
		const opened = openCertifiedSuccessorTrust({
			currentTrust: trust,
			exactCanonicalCommitQcBytes: transition.exactCanonicalCommitQcBytes,
			exactCanonicalCutValueBytes: transition.exactCanonicalCutValueBytes,
		});
		if (!opened.ok) {
			recordRejection("ms-epoch-commit", opened.reason);
			return false;
		}
		const decodedCut = decodeCanonical(transition.exactCanonicalCutValueBytes);
		if (!plainRecord(decodedCut) || typeof decodedCut.stateDigest !== "string") {
			recordRejection("ms-epoch-commit", "INVALID_CUT_STATE_DIGEST");
			return false;
		}
		const decodedSnapshot = decodeFoldedSnapshot(transition.snapshotBytes);
		if (live && decodedCut.availabilityPolicyDigest !== availabilityPolicyDigest) {
			recordRejection("ms-epoch-commit", "AVAILABILITY_POLICY_MISMATCH");
			return false;
		}
		if (decodedSnapshot === undefined || computeStateDigest(transition.snapshotBytes) !== decodedCut.stateDigest) {
			recordRejection("ms-epoch-commit", "SNAPSHOT_STATE_DIGEST_MISMATCH");
			return false;
		}

		const qcDecoded = decodeCanonical(transition.exactCanonicalCommitQcBytes);
		const qcSignerIds =
			knownSignerIds ??
			(plainRecord(qcDecoded) && Array.isArray(qcDecoded.votes)
				? Object.freeze(
						qcDecoded.votes
							.filter(
								(vote): vote is Readonly<Record<string, unknown>> =>
									plainRecord(vote) && typeof vote.signerId === "string"
							)
							.map((vote) => vote.signerId as string)
					)
				: Object.freeze([]));

		const storedTransition: CertifiedEpochTransition = Object.freeze({
			epoch: transition.epoch,
			exactCanonicalCommitQcBytes: Uint8Array.from(transition.exactCanonicalCommitQcBytes),
			exactCanonicalCutValueBytes: Uint8Array.from(transition.exactCanonicalCutValueBytes),
			round: opened.round,
			snapshotBytes: Uint8Array.from(transition.snapshotBytes),
			successorAnchorDigest: opened.successorAnchorDigest,
			successorEpoch: opened.trust.currentEpoch,
			valueDigest: opened.valueDigest,
		});
		await live?.adopt(storedTransition);
		// Finalize active pacemaker with the CommitQC before tearing it down.
		if (activeClose !== null && activeClose.epoch === transition.epoch) {
			await activeClose.pacemaker.observeCommitQc(storedTransition.exactCanonicalCommitQcBytes);
		}

		certifiedTransitions.push(storedTransition);

		// Capture epoch e sealing roster & quorum BEFORE advancing to epoch e + 1's rotated roster.
		const sealingSignerIds = signerIds;
		const sealingQuorum = trust.quorum;

		// Advance trust, base snapshot, rotated signer roster/role, and reset per-epoch vertices & consensus state.
		trust = opened.trust;
		const nextMeta = resolveCertifiedSigners(trust);
		if (!nextMeta.ok) {
			throw new Error(`internal error resolving minted certified successor trust: ${nextMeta.reason}`);
		}
		meta = nextMeta;
		refreshActiveRosterAndRole();
		baseSnapshot = decodedSnapshot;
		epochVertices = new Map();
		syncLatestAuthorSequencesFromBase();
		await clearEpochConsensusState();

		const result: MultiSignerSealResult = Object.freeze({
			elapsedMs: closeStartMs > 0 ? Math.max(0, Date.now() - closeStartMs) : 0,
			epoch: storedTransition.epoch,
			failoverOccurred: storedTransition.round > 0,
			leaderId: leaderForRound(sealingSignerIds, storedTransition.round),
			nextQuorum: trust.quorum,
			nextSignerIds: signerIds,
			profileId: meta.profileId,
			qcDigest: opened.qcDigest,
			quorum: sealingQuorum,
			round: storedTransition.round,
			signerIds: qcSignerIds,
			stateDigest: decodedCut.stateDigest,
			successorAnchorDigest: opened.successorAnchorDigest,
			successorEpoch: trust.currentEpoch,
			valueDigest: opened.valueDigest,
		});

		const waiters = epochWaiters.get(trust.currentEpoch);
		if (waiters !== undefined) {
			epochWaiters.delete(trust.currentEpoch);
			for (const waiter of waiters) waiter.resolve(result);
		}
		return true;
	};

	const admitVertexEnvelope = async (envelope: MultiSignerVertexEnvelope): Promise<boolean> => {
		if (envelope.epoch !== trust.currentEpoch || envelope.anchor !== trust.currentAnchorDigest) {
			if (envelope.epoch > trust.currentEpoch) {
				// Peer is ahead; trigger sync request.
				await broadcastSafe({
					fromEpoch: trust.currentEpoch,
					kind: "ms-sync-request",
					requesterId: input.transport.peerId,
				});
			}
			recordRejection("ms-vertex", "epoch-or-anchor-mismatch");
			return false;
		}
		const authorKey = authorizedAuthors.get(envelope.author);
		if (authorKey === undefined) {
			recordRejection("ms-vertex", "unauthorized-author");
			return false;
		}
		let decoded: unknown;
		try {
			decoded = decodeCanonical(envelope.preimageBytes);
		} catch {
			recordRejection("ms-vertex", "malformed-vertex");
			return false;
		}
		if (
			!plainRecord(decoded) ||
			decoded.kind !== "drp-vertex" ||
			decoded.protocolMajor !== 3 ||
			decoded.objectId !== trust.objectId ||
			decoded.epoch !== trust.currentEpoch ||
			decoded.anchor !== trust.currentAnchorDigest ||
			decoded.author !== envelope.author ||
			decoded.authorSequence !== envelope.authorSequence ||
			decoded.logicalTime !== envelope.logicalTime ||
			!plainRecord(decoded.operation) ||
			compareBytes(encodeCanonical(decoded), envelope.preimageBytes) !== 0
		) {
			recordRejection("ms-vertex", "vertex-binding-mismatch");
			return false;
		}
		if (
			live &&
			(!Number.isSafeInteger(envelope.authorSequence) ||
				envelope.authorSequence < 0 ||
				!Number.isSafeInteger(envelope.logicalTime) ||
				envelope.logicalTime < 0 ||
				envelope.authorSequence <= (baseSnapshot.authorSequences[envelope.author] ?? -1))
		) {
			recordRejection("ms-vertex", "invalid-author-sequence");
			return false;
		}
		const digestBytes = hashDomain(VERTEX_DOMAIN, envelope.preimageBytes);
		const verified = await publicKeyFromRaw(authorKey).verify(digestBytes, envelope.signature);
		if (!verified) {
			recordRejection("ms-vertex", "invalid-vertex-signature");
			return false;
		}
		const digestHex = hex(digestBytes);
		if (!epochVertices.has(digestHex)) {
			epochVertices.set(
				digestHex,
				Object.freeze({
					envelope: Object.freeze({
						...envelope,
						preimageBytes: Uint8Array.from(envelope.preimageBytes),
						signature: Uint8Array.from(envelope.signature),
					}),
					operation: structuredClone(decoded.operation),
				})
			);
			const prevSeq = latestAuthorSequences.get(envelope.author) ?? -1;
			if (envelope.authorSequence > prevSeq) {
				latestAuthorSequences.set(envelope.author, envelope.authorSequence);
			}
		}
		return true;
	};

	const handleMessageInternal = async (message: MultiSignerWireMessage, _fromPeerId: string): Promise<void> => {
		if (closed) return;
		switch (message.kind) {
			case "ms-vertex": {
				await admitVertexEnvelope(message.vertex);
				return;
			}
			case "ms-close-intent": {
				if (message.epoch !== trust.currentEpoch) return;
				if (message.exactCanonicalNextSignerSetBytes !== undefined || message.nextQuorum !== undefined) {
					const candidateBytes = message.exactCanonicalNextSignerSetBytes ?? meta.exactCanonicalSignerSetBytes;
					const validated = validateCertifiedSignerRotation({
						exactCanonicalNextSignerSetBytes: candidateBytes,
						fallbackQuorum: trust.quorum,
						...(message.nextQuorum === undefined ? {} : { nextQuorum: message.nextQuorum }),
						profileId: meta.profileId,
					});
					if (!validated.ok) {
						recordRejection("ms-close-intent", validated.reason);
						return;
					}
					pendingNextSignerSetBytes = Uint8Array.from(validated.exactCanonicalNextSignerSetBytes);
					pendingNextQuorum = validated.nextQuorum;
				}
				closeReasonCurrent = message.closeReason;
				if (closeStartMs === 0) closeStartMs = Date.now();
				const closeState = await ensureActiveClose();
				if (closeState === null) return;
				const currentRound = closeState.pacemaker.status().round;
				if (currentRound === 0) {
					await attemptLeaderProposal(closeState, 0);
				}
				return;
			}
			case "ms-proposal": {
				if (message.epoch !== trust.currentEpoch) {
					if (message.epoch > trust.currentEpoch) {
						recordRejection("ms-proposal", "epoch-mismatch");
					}
					return;
				}
				const closeState = await ensureActiveClose();
				if (closeState === null) return;
				const verified = verifyProposalBundle({
					...message.bundle,
					authority: closeState.authority,
				});
				if (!verified.ok) {
					recordRejection("ms-proposal", verified.reason);
					return;
				}
				const decodedCut = decodeCanonical(message.bundle.exactCanonicalCutValueBytes);
				if (
					!plainRecord(decodedCut) ||
					typeof decodedCut.stateDigest !== "string" ||
					computeStateDigest(message.snapshotBytes) !== decodedCut.stateDigest ||
					!Array.isArray(decodedCut.nextSignerSet)
				) {
					recordRejection("ms-proposal", "SNAPSHOT_STATE_DIGEST_MISMATCH");
					return;
				}
				// A valid proposal signature alone cannot establish a state transition.
				if (
					live &&
					(!canSettleEpoch() ||
						decodedCut.availabilityPolicyDigest !== availabilityPolicyDigest ||
						decodedCut.stateDigest !== currentStateDigest() ||
						decodedCut.closeSetCount !== epochVertices.size ||
						decodedCut.closeSetRoot !== closeSetRootForEpoch())
				) {
					recordRejection("ms-proposal", "LOCAL_CUT_MISMATCH");
					return;
				}
				const validatedProposalRotation = validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: encodeCanonical(decodedCut.nextSignerSet),
					fallbackQuorum: trust.quorum,
					...(Object.hasOwn(decodedCut, "nextQuorum") ? { nextQuorum: decodedCut.nextQuorum as number } : {}),
					profileId: meta.profileId,
				});
				if (!validatedProposalRotation.ok) {
					recordRejection("ms-proposal", validatedProposalRotation.reason);
					return;
				}
				const existingProposal = proposalsByRound.get(message.round);
				if (existingProposal !== undefined) {
					if (existingProposal.valueDigest !== verified.valueDigest) {
						recordEquivocation({
							epoch: message.epoch,
							first: existingProposal.bundle,
							kind: "proposal-equivocation",
							phase: "proposal",
							round: message.round,
							second: message.bundle,
							signerId: leaderForRound(signerIds, message.round),
						});
						recordRejection("ms-proposal", "PROPOSAL_EQUIVOCATION");
					}
					return;
				}
				cutValueByDigest.set(
					verified.valueDigest,
					Object.freeze({
						cutBytes: Uint8Array.from(message.bundle.exactCanonicalCutValueBytes),
						snapshotBytes: Uint8Array.from(message.snapshotBytes),
					})
				);
				proposalsByRound.set(
					message.round,
					Object.freeze({
						bundle: message.bundle,
						snapshotBytes: Uint8Array.from(message.snapshotBytes),
						valueDigest: verified.valueDigest,
					})
				);

				// Record the leader's prepare vote embedded in the bundle.
				const leaderId = leaderForRound(signerIds, message.round);
				await recordVerifiedVote(closeState, "prepare", message.round, leaderId, {
					exactCanonicalPreimageBytes: message.bundle.exactCanonicalLeaderVotePreimageBytes,
					signature: message.bundle.leaderVoteSignature,
				});

				// Feed proposal bundle to real @ts-drp/seal pacemaker (which verifies & durably casts our prepare vote).
				const observed = await closeState.pacemaker.observeProposalBundle(
					message.bundle as unknown as Readonly<Record<string, unknown>>
				);
				if (!observed.ok) {
					recordRejection("ms-proposal", observed.reason ?? "pacemaker-rejected");
					return;
				}
				if (localSignerConfig !== undefined && localSignerId !== null) {
					const ownPrepare = await readDurableCarrierFromStore(localSignerConfig.store, {
						epoch: closeState.epoch,
						objectId: trust.objectId,
						phase: "prepare",
						round: message.round,
						signerId: localSignerId,
					});
					if (ownPrepare !== undefined) {
						await broadcastSafe({
							carrier: ownPrepare,
							epoch: closeState.epoch,
							kind: "ms-vote",
							phase: "prepare",
							round: message.round,
							signerId: localSignerId,
						});
						await recordVerifiedVote(closeState, "prepare", message.round, localSignerId, ownPrepare);
					}
				}
				return;
			}
			case "ms-vote": {
				if (message.epoch !== trust.currentEpoch) return;
				const closeState = await ensureActiveClose();
				if (closeState === null) return;
				await recordVerifiedVote(closeState, message.phase, message.round, message.signerId, message.carrier);
				return;
			}
			case "ms-qc": {
				if (message.epoch !== trust.currentEpoch) return;
				const closeState = await ensureActiveClose();
				if (closeState === null) return;
				await handleVerifiedQc(closeState, message.phase, message.round, message.exactCanonicalQcBytes);
				return;
			}
			case "ms-round-change": {
				if (message.epoch !== trust.currentEpoch) return;
				const closeState = await ensureActiveClose();
				if (closeState === null) return;
				await recordVerifiedRoundChange(closeState, message.round, message.carrier, true);
				return;
			}
			case "ms-epoch-commit": {
				await installCertifiedTransition(message.transition);
				return;
			}
			case "ms-sync-request": {
				if (message.requesterId === input.transport.peerId) return;
				if (trust.currentEpoch < message.fromEpoch) return;
				const missingTransitions = certifiedTransitions.filter((entry) => entry.epoch >= message.fromEpoch);
				const currentVerts = [...epochVertices.values()].map((entry) => entry.envelope);
				if (missingTransitions.length === 0 && currentVerts.length === 0) return;
				await broadcastSafe({
					epochVertices: Object.freeze(currentVerts),
					kind: "ms-sync-response",
					targetId: message.requesterId,
					transitions: Object.freeze(missingTransitions),
				});
				return;
			}
			case "ms-sync-response": {
				if (message.targetId !== input.transport.peerId) return;
				const sorted = [...message.transitions].sort((left, right) => left.epoch - right.epoch);
				for (const transition of sorted) {
					if (transition.epoch === trust.currentEpoch) {
						const installed = await installCertifiedTransition(transition);
						if (!installed) break;
					}
				}
				for (const vertex of message.epochVertices) {
					if (vertex.epoch === trust.currentEpoch) {
						await admitVertexEnvelope(vertex);
					}
				}
				for (const wake of catchUpWaiters) wake();
				return;
			}
		}
	};

	const unsubscribe = input.transport.subscribe((message, fromPeerId) => {
		void enqueue(() => handleMessageInternal(message, fromPeerId)).catch((error: unknown) => {
			recordRejection(message.kind, String(error));
		});
	});

	let localNextLogicalTime = 0;

	return Object.freeze({
		attachLocalSigner(signer: MultiSignerLocalSignerConfig): Promise<void> {
			return enqueue(() => {
				if (closed) throw new Error("COORDINATOR_CLOSED");
				configuredSigner = signer;
				refreshActiveRosterAndRole();
			});
		},
		authorizeAuthor(authorId: string, publicKey: Uint8Array): void {
			authorizedAuthors.set(authorId, Uint8Array.from(publicKey));
		},
		async close(): Promise<void> {
			closed = true;
			unsubscribe();
			await enqueue(async () => {
				await clearEpochConsensusState();
				for (const waiters of epochWaiters.values()) {
					for (const waiter of waiters) waiter.reject(new Error("COORDINATOR_CLOSED"));
				}
				epochWaiters.clear();
			});
		},
		currentTrust(): CertifiedAnchorTrust {
			return trust;
		},
		equivocations(): readonly MultiSignerEquivocationEvidence[] {
			return Object.freeze([...equivocationLog]);
		},
		foldedState(): Readonly<Record<string, unknown>> {
			return Object.freeze(computeFoldedSnapshot().state);
		},
		ingestMessage(message: MultiSignerWireMessage, fromPeerId = "injected"): Promise<void> {
			return enqueue(() => handleMessageInternal(message, fromPeerId));
		},
		issueOperation(operation: Readonly<Record<string, unknown>>): Promise<MultiSignerVertexEnvelope> {
			return enqueue(async () => {
				if (closed) throw new Error("COORDINATOR_CLOSED");
				if (input.localAuthor === undefined) throw new Error("LOCAL_AUTHOR_REQUIRED");
				const authorSequence = (latestAuthorSequences.get(input.localAuthor.authorId) ?? -1) + 1;
				localNextLogicalTime = Math.max(localNextLogicalTime + 1, authorSequence + 1);
				const preimageBytes = encodeCanonical({
					anchor: trust.currentAnchorDigest,
					author: input.localAuthor.authorId,
					authorSequence,
					dependencies: [],
					epoch: trust.currentEpoch,
					kind: "drp-vertex",
					logicalTime: localNextLogicalTime,
					objectId: trust.objectId,
					operation,
					protocolMajor: 3,
				});
				const digestBytes = hashDomain(VERTEX_DOMAIN, preimageBytes);
				const signature = Uint8Array.from(await input.localAuthor.signRegisteredVertexDigest(digestBytes));
				const envelope: MultiSignerVertexEnvelope = Object.freeze({
					anchor: trust.currentAnchorDigest,
					author: input.localAuthor.authorId,
					authorSequence,
					epoch: trust.currentEpoch,
					logicalTime: localNextLogicalTime,
					preimageBytes: Uint8Array.from(preimageBytes),
					signature,
				});
				const admitted = await admitVertexEnvelope(envelope);
				if (!admitted) throw new Error("LOCAL_VERTEX_ADMISSION_FAILED");
				await broadcastSafe({ kind: "ms-vertex", vertex: envelope });
				return envelope;
			});
		},
		async requestCatchUp(options?: Readonly<{ timeoutMs?: number }>): Promise<number> {
			const timeoutMs = options?.timeoutMs ?? 5_000;
			const beforeEpoch = trust.currentEpoch;
			await enqueue(async () => {
				await broadcastSafe({
					fromEpoch: trust.currentEpoch,
					kind: "ms-sync-request",
					requesterId: input.transport.peerId,
				});
			});
			await new Promise<void>((resolve) => {
				let settled = false;
				const finish = (): void => {
					if (settled) return;
					settled = true;
					catchUpWaiters.delete(wake);
					clearTimeout(timer);
					resolve();
				};
				const wake = (): void => {
					if (trust.currentEpoch > beforeEpoch) {
						finish();
					}
				};
				catchUpWaiters.add(wake);
				const timer = setTimeout(finish, timeoutMs);
			});
			return trust.currentEpoch;
		},
		rejections(): readonly MultiSignerRejectionRecord[] {
			return Object.freeze([...rejectionLog]);
		},
		async sealEpoch(options?: MultiSignerSealEpochOptions): Promise<MultiSignerSealResult> {
			const closeReason = options?.closeReason ?? "scheduled";
			const timeoutMs = options?.timeoutMs ?? 15_000;
			let validatedNextSignerSetBytes: Uint8Array | undefined;
			let validatedNextQuorum: number | undefined;
			if (options?.nextSignerSet !== undefined || options?.nextQuorum !== undefined) {
				let candidateBytes: Uint8Array;
				try {
					candidateBytes =
						options?.nextSignerSet !== undefined
							? encodeCanonical(options.nextSignerSet)
							: meta.exactCanonicalSignerSetBytes;
				} catch {
					recordRejection("ms-seal-rotation", "INVALID_NEXT_SIGNER_SET");
					throw new Error("INVALID_NEXT_SIGNER_SET");
				}
				const validated = validateCertifiedSignerRotation({
					exactCanonicalNextSignerSetBytes: candidateBytes,
					fallbackQuorum: trust.quorum,
					...(options?.nextQuorum === undefined ? {} : { nextQuorum: options.nextQuorum }),
					profileId: meta.profileId,
				});
				if (!validated.ok) {
					recordRejection("ms-seal-rotation", validated.reason);
					throw new Error(validated.reason);
				}
				validatedNextSignerSetBytes = Uint8Array.from(validated.exactCanonicalNextSignerSetBytes);
				validatedNextQuorum = validated.nextQuorum;
			}
			const targetEpoch = trust.currentEpoch + 1;
			const startEpoch = trust.currentEpoch;

			const waiterPromise = new Promise<MultiSignerSealResult>((resolve, reject) => {
				let settled = false;
				const entry = Object.freeze({
					reject: (error: Error) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						reject(error);
					},
					resolve: (result: MultiSignerSealResult) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						resolve(result);
					},
				});
				let set = epochWaiters.get(targetEpoch);
				if (set === undefined) {
					set = new Set();
					epochWaiters.set(targetEpoch, set);
				}
				set.add(entry);
				const timer = setTimeout(() => {
					set?.delete(entry);
					entry.reject(new Error(`MULTI_SIGNER_SEAL_TIMEOUT(epoch=${startEpoch})`));
				}, timeoutMs);
			});

			await enqueue(async () => {
				if (closed) throw new Error("COORDINATOR_CLOSED");
				if (trust.currentEpoch >= targetEpoch) return;
				closeReasonCurrent = closeReason;
				closeStartMs = Date.now();
				if (validatedNextSignerSetBytes !== undefined) {
					pendingNextSignerSetBytes = Uint8Array.from(validatedNextSignerSetBytes);
					pendingNextQuorum = validatedNextQuorum;
				}
				await broadcastSafe({
					closeReason,
					epoch: startEpoch,
					...(validatedNextSignerSetBytes === undefined
						? {}
						: { exactCanonicalNextSignerSetBytes: Uint8Array.from(validatedNextSignerSetBytes) }),
					kind: "ms-close-intent",
					...(validatedNextQuorum === undefined ? {} : { nextQuorum: validatedNextQuorum }),
				});
				const closeState = await ensureActiveClose();
				if (closeState !== null && closeState.epoch === startEpoch && closeState.pacemaker.status().round === 0) {
					await attemptLeaderProposal(closeState, 0);
				}
			});

			return waiterPromise;
		},
		settledSequences(): Readonly<Record<string, number>> {
			return Object.freeze({ ...baseSnapshot.authorSequences });
		},
		stateDigest(): string {
			return currentStateDigest();
		},
		status(): MultiSignerCloseCoordinatorStatus {
			return Object.freeze({
				currentAnchorDigest: trust.currentAnchorDigest,
				currentEpoch: trust.currentEpoch,
				equivocationsDetected: equivocationLog.length,
				finalizedTransitions: certifiedTransitions.length,
				localSignerId,
				pacemakerRound: activeClose === null ? null : activeClose.pacemaker.status().round,
				profileId: meta.profileId,
				quorum: trust.quorum,
				rejectedMessages: rejectionLog.length,
				role,
				signerCount: trust.signerCount,
				signerIds,
				stateDigest: currentStateDigest(),
			});
		},
		transitions(): readonly CertifiedEpochTransition[] {
			return Object.freeze([...certifiedTransitions]);
		},
	});
}

export interface InMemoryMultiSignerMesh {
	connect(peerId: string): MultiSignerRoomTransport;
	disconnect(peerId: string): void;
	injectTo(targetPeerId: string, message: MultiSignerWireMessage, fromPeerId?: string): void;
	isConnected(peerId: string): boolean;
	reconnect(peerId: string): void;
	setDropPredicate(
		predicate: ((message: MultiSignerWireMessage, fromPeerId: string, toPeerId: string) => boolean) | null
	): void;
}

/**
 * Deterministic in-memory multi-peer routed transport for testing live BFT sealing,
 * crash/partition failover, rejoin catch-up, and Byzantine message injection.
 * @returns Controllable mesh for the test peers.
 */
export function createInMemoryMultiSignerMesh(): InMemoryMultiSignerMesh {
	const handlers = new Map<string, Set<(message: MultiSignerWireMessage, fromPeerId: string) => void>>();
	const disconnected = new Set<string>();
	let dropPredicate: ((message: MultiSignerWireMessage, fromPeerId: string, toPeerId: string) => boolean) | null = null;

	const deliver = (fromPeerId: string, toPeerId: string, message: MultiSignerWireMessage): void => {
		if (disconnected.has(toPeerId)) return;
		if (dropPredicate !== null && dropPredicate(message, fromPeerId, toPeerId)) return;
		const peerHandlers = handlers.get(toPeerId);
		if (peerHandlers === undefined) return;
		for (const handler of peerHandlers) {
			queueMicrotask(() => {
				if (!disconnected.has(toPeerId)) handler(message, fromPeerId);
			});
		}
	};

	return Object.freeze({
		connect(peerId: string): MultiSignerRoomTransport {
			if (!handlers.has(peerId)) handlers.set(peerId, new Set());
			return Object.freeze({
				broadcast(message: MultiSignerWireMessage): void {
					if (disconnected.has(peerId)) return;
					for (const targetPeerId of handlers.keys()) {
						if (targetPeerId === peerId) continue;
						deliver(peerId, targetPeerId, message);
					}
				},
				peerId,
				subscribe(handler: (message: MultiSignerWireMessage, fromPeerId: string) => void): () => void {
					const set = handlers.get(peerId) ?? new Set();
					handlers.set(peerId, set);
					set.add(handler);
					return () => {
						set.delete(handler);
					};
				},
			});
		},
		disconnect(peerId: string): void {
			disconnected.add(peerId);
		},
		injectTo(targetPeerId: string, message: MultiSignerWireMessage, fromPeerId = "byzantine"): void {
			deliver(fromPeerId, targetPeerId, message);
		},
		isConnected(peerId: string): boolean {
			return handlers.has(peerId) && !disconnected.has(peerId);
		},
		reconnect(peerId: string): void {
			disconnected.delete(peerId);
		},
		setDropPredicate(
			predicate: ((message: MultiSignerWireMessage, fromPeerId: string, toPeerId: string) => boolean) | null
		): void {
			dropPredicate = predicate;
		},
	});
}

export interface MultiSignerByteTopicPort {
	readonly peerId: string;
	publish(topic: string, bytes: Uint8Array): Promise<void> | void;
	subscribe(topic: string, handler: (bytes: Uint8Array, fromPeerId: string) => void): () => void;
}

/**
 * Adapts any canonical-byte pubsub/topic port (such as a V3RoomTransport/libp2p room topic)
 * into a MultiSignerRoomTransport for live multi-signer / BFT close coordination.
 * @param port - Underlying byte transport.
 * @param topic - Room close topic.
 * @returns Coordinator message transport.
 */
export function createTopicMultiSignerTransportBridge(
	port: MultiSignerByteTopicPort,
	topic: string
): MultiSignerRoomTransport {
	return Object.freeze({
		broadcast(message: MultiSignerWireMessage): Promise<void> | void {
			return port.publish(topic, encodeCanonical(message));
		},
		peerId: port.peerId,
		subscribe(handler: (message: MultiSignerWireMessage, fromPeerId: string) => void): () => void {
			return port.subscribe(topic, (bytes, fromPeerId) => {
				try {
					const decoded = decodeCanonical(bytes);
					if (plainRecord(decoded) && typeof decoded.kind === "string") {
						handler(decoded as unknown as MultiSignerWireMessage, fromPeerId);
					}
				} catch {
					// Fail-closed: drop non-canonical wire frames.
				}
			});
		},
	});
}
