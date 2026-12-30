/**
 * Real ts-drp v3 room host for the Three.js 3D Multiplayer Arena.
 *
 * Composes the full shipped v3 golden path with zero mocks:
 * - Governed `zone-state` blueprint & trusted catalog (reused verbatim from Grid)
 * - Reserved Sequence Blocks (`authorSequenceBlocks: 1`) + `writeBehindOperationActions: ["placeBlock"]`
 * - `createV3RoomSession` over single-DB IndexedDB room retention (`roomRetention: true`)
 * - Real IndexedDB `createBrowserRoomHeadAuthority` (per-player isolated floor database)
 * - `createV3RoomRolloverPolicy` + `openV3RoomSuccessorDelivery` + manual Creator rollover
 * - `createV3RoomEphemeralManager` (128 Hz continuous rate limit, automatic rollover rebinding)
 */
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { EphemeralChannelOptions, EphemeralStats } from "@ts-drp/ephemeral";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomEphemeralManager,
	createV3RoomRolloverPolicy,
	createV3RoomSession,
	emptyHostMigrationState,
	type HostMigrationState,
	openV3RoomHostMigration,
	openV3RoomSuccessorDelivery,
	prepareV3RoomPlayerDatabase,
	type V3RoomCreatorInviteMaterial,
	type V3RoomEphemeralManager,
	type V3RoomHeadAuthority,
	type V3RoomHostMigrationController,
	type V3RoomOwnPendingMove,
	type V3RoomRolloverPolicy,
	type V3RoomSession,
	type V3RoomSuccessorDelivery,
} from "@ts-drp/example-v3-room";
import { closeV3RoomOwners } from "@ts-drp/example-v3-room/shutdown";
import type { DRPNode } from "@ts-drp/node";
import { createOutcomeCommitAdmissionPolicy } from "@ts-drp/outcome-commit";
import { type BrowserRoomHeadAuthority, createBrowserRoomHeadAuthority } from "@ts-drp/storage-browser/room-head";

import { type ArenaCellInput, arenaCellPlacement, type ArenaVoxelBlock, projectArenaBlocks } from "./arena-blocks";
import { ARENA_GENESIS_PROFILE } from "./profile";
import { announceArenaSuccessor, ARENA_ROLLOVER_BUDGET } from "./rollover";
import {
	applicationMaterial,
	type ZoneProjection as ArenaProjection,
	blueprintDigestFromInvite,
	createV3ZoneApplication,
	emptyProjection,
} from "../../grid/src/v3-zone.js";
import { emptyZoneStateV3 } from "../../grid/src/zone-state.js";
/**
 * Signed room parameters for every new 3D Arena room: enables Reserved Sequence Blocks
 * (`authorSequenceBlocks: 1`) so normal 3D block placements sign in memory and write behind.
 */
export const ARENA_ROOM_PARAMETERS = Object.freeze({
	authorShareMultiplier: 4,
	authorSequenceBlocks: ARENA_GENESIS_PROFILE.authorSequenceBlocks,
	maxEpochVertices: 8192,
	maxEpochBytes: 8_388_608,
	maxDependencies: 16,
	snapshotChunkBytes: 131_072,
	maxSnapshotBytes: 268_435_456,
	maxPendingEntries: 4096,
	maxPendingBytes: 16_777_216,
	maxApplicationStateBytes: 98_304,
});

/** `@ts-drp/ephemeral` `wireVersion: 4` compact channel config supporting continuous 60-128 Hz 3D poses + instant pulse tracers. */
export const ARENA_EPHEMERAL_OPTIONS: EphemeralChannelOptions = Object.freeze({
	wireVersion: 4 as const,
	maxMessageBytes: 1_024,
	maxSequencedKeys: 16,
	maxSequencedSenders: 32,
	receiveRateLimit: Object.freeze({
		messagesPerSecond: 160,
		burstMessages: 64,
		bytesPerSecond: 131_072,
		burstBytes: 32_768,
	}),
});

const ARENA_INVITE_KEYS = ["arenaId", "kind", "roomInvite", "version"] as const;

interface Enrollment {
	readonly author: string;
	readonly peerId: string;
}

export interface ArenaRoomHeadOpenContext {
	readonly author: string;
	readonly creatorInvite: string | V3RoomCreatorInviteMaterial;
	readonly objectId: string;
	readonly operation: "create" | "join";
}

export type ArenaRoomHeadAuthorityFactory = (
	context: Readonly<ArenaRoomHeadOpenContext>
) => V3RoomHeadAuthority | Promise<V3RoomHeadAuthority>;

export interface ArenaEphemeralTelemetry {
	readonly wireVersion: 4;
	readonly generation: number;
	readonly rolloverRebinds: number;
	readonly authorizedPeers: readonly string[];
	readonly rawLinks: number;
	readonly stats: EphemeralStats;
}

export interface ArenaSnapshot {
	readonly acceptedOperationDigest: string;
	readonly arenaId: string;
	readonly authorSequenceBlocks: boolean;
	/** What the player sees: the confirmed blocks plus this player's own placements still on their way in. */
	readonly blocks: readonly ArenaVoxelBlock[];
	/** Ids of the blocks in `blocks` placed by this player and not confirmed by the room at the moment. */
	readonly pendingBlockIds: readonly string[];
	readonly connectedRoomPeers: readonly string[];
	readonly durableVertexCount: number;
	readonly enrollment: string;
	readonly ephemeral: ArenaEphemeralTelemetry;
	readonly epoch: number;
	readonly hostMigration: HostMigrationState;
	readonly invite: string;
	readonly issueCount: number;
	readonly lastIssueMs: number | null;
	readonly localAuthor: string;
	readonly localPeerId: string;
	readonly ready: boolean;
	readonly role: "creator" | "member" | "idle";
	readonly rollovers: number;
	readonly rolloverStatus: string;
	readonly roster: readonly Readonly<{ readonly author: string; readonly order: number; readonly peerId: string }>[];
}

export interface ArenaRoomApi {
	readonly ephemeralManager: V3RoomEphemeralManager;
	create(memberEnrollments: string | readonly string[]): Promise<ArenaSnapshot>;
	join(invite: string): Promise<ArenaSnapshot>;
	placeCell(input: ArenaCellInput): Promise<Readonly<{ readonly issueMs: number }>>;
	triggerRollover(): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	snapshot(): ArenaSnapshot;
	close(): Promise<void>;
}

async function indexedDbExists(databaseName: string): Promise<boolean> {
	const factory = Reflect.get(globalThis, "indexedDB") as IDBFactory | undefined;
	if (factory === undefined) return false;
	if (typeof factory.databases === "function") {
		const list = await factory.databases();
		return list.some((entry) => entry.name === databaseName);
	}
	return new Promise<boolean>((resolve, reject) => {
		const request = factory.open(databaseName);
		let absent = false;
		request.onupgradeneeded = (event): void => {
			if (event.oldVersion !== 0) return;
			absent = true;
			request.transaction?.abort();
		};
		request.onsuccess = (): void => {
			request.result.close();
			resolve(true);
		};
		request.onerror = (): void => {
			if (absent) resolve(false);
			else reject(request.error ?? new Error("ARENA_HEAD_DB_PROBE_FAILED"));
		};
	});
}

async function defaultBrowserHeadAuthority(
	context: Readonly<ArenaRoomHeadOpenContext>
): Promise<BrowserRoomHeadAuthority> {
	const databaseName =
		"ts-drp-v3-arena-head--" +
		hex(
			hashDomain("ts-drp/threejs-arena-head/v1", new TextEncoder().encode(`${context.objectId}\u0000${context.author}`))
		);
	const exists = await indexedDbExists(databaseName);
	return createBrowserRoomHeadAuthority({
		databaseName,
		initialization: exists ? { kind: "reopen" } : { kind: "create" },
	});
}

/**
 * Creates a real `ts-drp` v3 Arena room controller bound to `node`.
 * @param node - Started DRPNode owning transport & Ed25519 keychain.
 * @param onSnapshot - Called whenever durable projection, epoch, or telemetry state updates.
 * @param roomHeadAuthorityForOpen - Optional external room-head authority factory; defaults to browser IndexedDB floor.
 * @returns The arena room API + its lifecycle-managed `V3RoomEphemeralManager`.
 */
export function createArenaRoom(
	node: DRPNode,
	onSnapshot: (snapshot: ArenaSnapshot) => void,
	roomHeadAuthorityForOpen?: ArenaRoomHeadAuthorityFactory
): ArenaRoomApi {
	const localAuthor = node.keychain.localAuthorId;
	const localPeerId = node.networkNode.peerId;
	const enrollment = encodeEnrollment({ author: localAuthor, peerId: localPeerId });

	let room: V3RoomSession<ArenaProjection> | undefined;
	let ownedHead: BrowserRoomHeadAuthority | undefined;
	let rollover: V3RoomRolloverPolicy | undefined;
	let delivery: V3RoomSuccessorDelivery | undefined;
	let hostMigration: V3RoomHostMigrationController | undefined;
	let projection = emptyProjection(localAuthor, localPeerId);
	// What the player sees (the room's onViewProjection): the confirmed blocks plus this player's own placements
	// still on their way into the room. Everything else reads the confirmed projection.
	let viewBlocks = projection.blocks;
	let pendingBlockIds: readonly string[] = Object.freeze([]);
	let acceptedOperationDigest = digest("ts-drp/threejs-arena-accepted/v1", encodeCanonical(projection.acceptedDigests));
	let arenaId = "";
	let invite = "";
	let role: "creator" | "member" | "idle" = "idle";
	let currentEpoch = 0;
	let rollovers = 0;
	let rolloverRebinds = 0;
	let rolloverStatus = "ready";
	let lastIssueMs: number | null = null;
	let issueCount = 0;
	let closeRequested = false;
	let peerTimer: ReturnType<typeof setInterval> | undefined;
	let opening: Promise<ArenaSnapshot> | undefined;
	let closing: Promise<void> | undefined;
	let manualRolloverInFlight: Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>> | undefined;
	let stopRoomAdopted: (() => void) | undefined;

	const ephemeralManager = createV3RoomEphemeralManager({
		options: ARENA_EPHEMERAL_OPTIONS,
		onChannelRebound: (event) => {
			if (event.reason === "rollover" || event.reason === "redirect") {
				rolloverRebinds += 1;
				emit();
			}
		},
		onError: (error) => console.warn("Arena ephemeral manager error", error),
	});

	const installView = (value: ArenaProjection, pending: readonly V3RoomOwnPendingMove[] = []): void => {
		viewBlocks = value.blocks;
		pendingBlockIds = Object.freeze(
			pending.flatMap(({ operation: { action, id } }) =>
				action === "placeBlock" && typeof id === "string" ? [id] : []
			)
		);
	};

	const installProjection = (value: ArenaProjection): void => {
		projection = value;
		acceptedOperationDigest = digest("ts-drp/threejs-arena-accepted/v1", encodeCanonical(value.acceptedDigests));
	};

	const applyEpochAdvance = (nextEpoch: number): boolean => {
		if (!Number.isSafeInteger(nextEpoch) || nextEpoch <= currentEpoch) return false;
		currentEpoch = nextEpoch;
		rollovers += 1;
		rolloverRebinds += 1;
		if (!ephemeralManager.closed()) {
			ephemeralManager.onRollover(nextEpoch);
		}
		return true;
	};

	const recordEpochTransition = (nextEpoch: number): void => {
		if (applyEpochAdvance(nextEpoch)) emit();
	};

	const snapshot = (): ArenaSnapshot => {
		const liveEpoch = room?.authority()?.epoch ?? currentEpoch;
		if (liveEpoch > currentEpoch) {
			applyEpochAdvance(liveEpoch);
		}
		const rawSnap = arenaId.length === 0 ? undefined : node.ephemeralUnreliableWebRtcSnapshot(arenaId);
		return Object.freeze({
			acceptedOperationDigest,
			arenaId,
			authorSequenceBlocks: ARENA_ROOM_PARAMETERS.authorSequenceBlocks === 1,
			blocks: projectArenaBlocks(viewBlocks),
			pendingBlockIds,
			connectedRoomPeers: Object.freeze([...(room?.connectedPeers() ?? [])]),
			durableVertexCount: projection.acceptedDigests.length,
			enrollment,
			ephemeral: Object.freeze({
				wireVersion: 4 as const,
				generation: ephemeralManager.generation(),
				rolloverRebinds,
				authorizedPeers: ephemeralManager.authorizedPeers(),
				rawLinks: rawSnap?.links.length ?? 0,
				stats: ephemeralManager.stats(),
			}),
			epoch: currentEpoch,
			hostMigration: hostMigration?.state() ?? emptyHostMigrationState(localPeerId),
			invite,
			issueCount,
			lastIssueMs,
			localAuthor,
			localPeerId,
			ready: room !== undefined,
			role,
			rollovers,
			rolloverStatus,
			roster: projection.roster,
		});
	};

	const emit = (): void => {
		onSnapshot(snapshot());
	};

	const resetState = (): void => {
		const empty = emptyProjection(localAuthor, localPeerId);
		installProjection(empty);
		installView(empty);
		arenaId = "";
		invite = "";
		role = "idle";
		currentEpoch = 0;
		rollovers = 0;
		rolloverRebinds = 0;
		rolloverStatus = "ready";
		lastIssueMs = null;
		issueCount = 0;
	};

	const performOpen = async (
		selectedArenaId: string,
		creatorInvite: string | V3RoomCreatorInviteMaterial,
		bootstrapMembers: readonly Readonly<Enrollment & { readonly order: number }>[],
		operation: "create" | "join"
	): Promise<ArenaSnapshot> => {
		resetState();
		arenaId = selectedArenaId;
		let opened: V3RoomSession<ArenaProjection> | undefined;
		let openingMigration: V3RoomHostMigrationController | undefined;
		let headToClose: BrowserRoomHeadAuthority | undefined;
		try {
			const separator = selectedArenaId.indexOf(":");
			if (separator <= 0) throw new TypeError("arena creator identity is invalid");
			const creatorPeerId = selectedArenaId.slice(0, separator);
			const creatorAuthor = creatorAuthorFromInvite(creatorInvite);
			const headContext = Object.freeze({
				author: localAuthor,
				creatorInvite,
				objectId: selectedArenaId,
				operation,
			});
			const roomHeadAuthority: V3RoomHeadAuthority =
				roomHeadAuthorityForOpen !== undefined
					? await roomHeadAuthorityForOpen(headContext)
					: (headToClose = await defaultBrowserHeadAuthority(headContext));
			if (closeRequested) throw new Error("arena closed during open");

			const isCreator = localAuthor === creatorAuthor;
			const creatorFinalitySigner = isCreator ? await node.keychain.acquireLocalAuthorFinalitySigner() : undefined;
			if (closeRequested) throw new Error("arena closed during open");

			const application = createV3ZoneApplication(
				bootstrapMembers,
				creatorPeerId,
				creatorAuthor,
				blueprintDigestFromInvite(creatorInvite)
			);

			// Subscribe before joining the room. Start discovery only once the room is bound.
			openingMigration = openV3RoomHostMigration({
				browserCustody: {
					custodyMode: "fate-shared-webcrypto",
					correlatedEvictionTrustLabel: "Browser quorum · simultaneous eviction may stall the room",
				},
				epochCloserPresent: () => delivery?.creatorReachable() ?? true,
				isCreator,
				node,
				objectId: selectedArenaId,
				onStateChange: () => emit(),
				roomPeers: () => room?.connectedPeers() ?? [],
			});

			const successorDeliveryHooks = ephemeralManager.wrapSuccessorDeliveryHooks({
				onError: (error) => console.warn("Arena successor delivery error; retrying", error),
				onRefused: (error) => console.warn("Arena successor offer refused", error),
				onMemberBehind: () => void rollover?.publishCurrent(),
				onInstalled: (installedEpoch) => {
					recordEpochTransition(installedEpoch);
				},
			});
			delivery = openV3RoomSuccessorDelivery(
				node,
				selectedArenaId,
				isCreator ? "creator" : "member",
				successorDeliveryHooks
			);

			const rolloverHooks = ephemeralManager.wrapRolloverHooks({
				publishSuccessor: (offer, epoch) => delivery?.publish(offer, epoch) ?? Promise.resolve(),
				requestSuccessor: () => delivery?.request(),
				creatorReachable: () => hostMigration?.epochsClosable() ?? delivery?.creatorReachable() ?? true,
				onRollover: (event) => {
					recordEpochTransition(event.successorEpoch);
				},
				onStatus: (status) => {
					rolloverStatus = status.state;
					emit();
				},
				onDeclined: (declined) => console.warn("Arena placement declined:", declined.message),
				onError: (error) => console.warn("Arena rollover failed; retrying", error),
			});

			const policy = createV3RoomRolloverPolicy({
				role: isCreator ? "creator" : "member",
				budget: ARENA_ROLLOVER_BUDGET,
				identity: (op) => {
					const action = op.action;
					return typeof action === "string" && application.displacementPolicies[action] === "rebase"
						? `${action}\u0000${application.displacedOperationIdentity(op)}`
						: undefined;
				},
				writerCapacity: {
					maxDependencies: ARENA_ROOM_PARAMETERS.maxDependencies,
					profileId: ARENA_GENESIS_PROFILE.profileId,
				},
				hooks: rolloverHooks,
			});
			rollover = policy;

			const { databaseName } = await prepareV3RoomPlayerDatabase({
				application: "zone",
				objectId: selectedArenaId,
				author: localAuthor,
			});

			opened = await createV3RoomSession<ArenaProjection>({
				application,
				author: localAuthor,
				creatorInvite,
				...(creatorFinalitySigner === undefined ? {} : { creatorFinalitySigner }),
				...(delivery.role === "creator" ? { creatorMemberView: delivery.creatorMemberView } : {}),
				createOperationAdmissionPolicy: (context) =>
					createOutcomeCommitAdmissionPolicy({
						aclDigest: context.aclDigest,
						anchorDigest: context.anchorDigest,
						epoch: context.epoch,
						objectId: context.objectId,
						maxEntries: ARENA_ROOM_PARAMETERS.maxEpochVertices,
						...(context.maxApplicationStateBytes === undefined
							? {}
							: { maxApplicationStateBytes: context.maxApplicationStateBytes }),
						...(context.authenticatedApplicationStateBytes === undefined
							? {}
							: { authenticatedApplicationStateBytes: context.authenticatedApplicationStateBytes }),
					}),
				databaseName,
				initialLogicalTime: 3,
				issuanceDatabaseName: databaseName,
				migrationDatabaseNamespace: `${localAuthor}:${selectedArenaId}`,
				objectId: selectedArenaId,
				onAcceptedVertex: (vertex) => policy.observe(vertex),
				onIngressCapacityRefusal: (reason) => policy.refused(reason),
				onProjection: (value) => {
					installProjection(value);
					const selected = room;
					if (selected !== undefined && !ephemeralManager.closed()) {
						queueMicrotask(() => {
							if (room !== selected || ephemeralManager.closed()) return;
							try {
								ephemeralManager.openEphemeralChannel(selected);
							} catch {
								// Best-effort raw WebRTC route reconciliation.
							}
						});
					}
				},
				// The room calls this right after every onProjection, so one snapshot shows both.
				onViewProjection: (value, pending) => {
					installView(value, pending);
					emit();
				},
				openTransport: (openedObjectId) => node.openRoomNetwork(openedObjectId),
				publicKeyBytes: bytes(localAuthor),
				roomHeadAuthority,
				signRegisteredVertexDigest: (registeredDigest) => node.keychain.signWithLocalAuthor(registeredDigest),
			});

			if (closeRequested) throw new Error("arena closed during open");

			ownedHead = headToClose;
			headToClose = undefined;
			room = opened;
			role = isCreator ? "creator" : "member";
			currentEpoch = opened.authority()?.epoch ?? 0;
			policy.bind(opened);
			delivery.bind(opened);
			ephemeralManager.openEphemeralChannel(opened);
			stopRoomAdopted = opened.onAdopted?.((adopted) => {
				recordEpochTransition(adopted.epoch);
			});

			hostMigration = openingMigration;
			openingMigration = undefined;
			await hostMigration.start();

			if (operation === "create") {
				invite = encodeArenaInvite({ arenaId: selectedArenaId, roomInvite: opened.invite });
			}
			const readySnapshot = snapshot();
			emit();
			// Transport authorization can change independently of durable room projections.
			let previous = readySnapshot.ephemeral.authorizedPeers.join(",");
			peerTimer = setInterval(() => {
				const next = ephemeralManager.authorizedPeers().join(",");
				if (next !== previous) {
					previous = next;
					emit();
				}
			}, 250);
			return readySnapshot;
		} catch (error) {
			stopRoomAdopted?.();
			stopRoomAdopted = undefined;
			await openingMigration?.close().catch(() => undefined);
			await hostMigration?.close().catch(() => undefined);
			hostMigration = undefined;
			rollover?.close();
			rollover = undefined;
			delivery?.close();
			delivery = undefined;
			await opened?.close().catch(() => undefined);
			await headToClose?.close().catch(() => undefined);
			room = undefined;
			resetState();
			throw error;
		}
	};

	const trackOpen = (task: () => Promise<ArenaSnapshot>): Promise<ArenaSnapshot> => {
		if (room !== undefined || opening !== undefined || closing !== undefined) {
			throw new TypeError("arena room is already open or closing");
		}
		closeRequested = false;
		const attempt = task().finally(() => {
			if (opening === attempt) opening = undefined;
		});
		opening = attempt;
		return attempt;
	};

	return Object.freeze({
		ephemeralManager,
		create(memberEnrollments: string | readonly string[]): Promise<ArenaSnapshot> {
			return trackOpen(async () => {
				const rawList =
					typeof memberEnrollments === "string"
						? memberEnrollments
								.split(/[\s,]+/u)
								.map((s) => s.trim())
								.filter(Boolean)
						: memberEnrollments.map((s) => s.trim()).filter(Boolean);
				if (rawList.length > 8) throw new TypeError("arena supports at most 8 additional members");
				const decodedMembers = rawList.map((entry) => decodeEnrollment(entry));
				const authors = new Set([localAuthor]);
				const peerIds = new Set([localPeerId]);
				for (const member of decodedMembers) {
					if (authors.has(member.author) || peerIds.has(member.peerId)) {
						throw new TypeError("arena member enrollment duplicates an existing member");
					}
					authors.add(member.author);
					peerIds.add(member.peerId);
				}
				const salt = new Uint8Array(16);
				crypto.getRandomValues(salt);
				const selectedArenaId = `${localPeerId}:${hex(salt)}`;
				const members = Object.freeze([
					Object.freeze({ author: localAuthor, order: 0, peerId: localPeerId }),
					...decodedMembers.map((member, index) => Object.freeze({ ...member, order: index + 1 })),
				]);
				const material = await createArenaCreatorInviteMaterial(node, selectedArenaId, members);
				return performOpen(selectedArenaId, material, members, "create");
			});
		},
		join(encodedInvite: string): Promise<ArenaSnapshot> {
			return trackOpen(async () => {
				const trimmed = encodedInvite.trim();
				const decoded = decodeArenaInvite(trimmed);
				const snap = await performOpen(
					decoded.arenaId,
					decoded.roomInvite,
					Object.freeze([Object.freeze({ author: localAuthor, order: 1, peerId: localPeerId })]),
					"join"
				);
				invite = trimmed;
				emit();
				return { ...snap, invite: trimmed };
			});
		},
		async placeCell(input: ArenaCellInput): Promise<Readonly<{ readonly issueMs: number }>> {
			const selected = room;
			if (selected === undefined || closeRequested) throw new TypeError("arena room is not open");
			const operation = arenaCellPlacement(input);
			const start = performance.now();
			await (rollover ?? selected).issue(operation);
			const issueMs = Math.round((performance.now() - start) * 100) / 100;
			lastIssueMs = issueMs;
			issueCount += 1;
			void hostMigration?.recordOperation({
				key: `cell:${input.x}:${input.z}`,
				type: input.height <= 0 ? "delete" : "set",
				value: { style: input.style, height: input.height },
			});
			return Object.freeze({ issueMs });
		},
		async triggerRollover(): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>> {
			const selected = room;
			if (selected === undefined || closeRequested) throw new TypeError("arena room is not open");
			hostMigration?.assertEpochsClosable();
			if (role !== "creator" && !(hostMigration?.isLocalHostAuthority() ?? false)) {
				throw new TypeError("only the active arena host can trigger an epoch rollover");
			}
			if (manualRolloverInFlight !== undefined) return manualRolloverInFlight;
			const run = (async (): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>> => {
				const start = performance.now();
				if (role !== "creator" && hostMigration !== undefined) {
					const sealed = await hostMigration.sealEpoch("arena:host-migration-rollover");
					const rolloverMs = Math.round((performance.now() - start) * 100) / 100;
					emit();
					return Object.freeze({ epoch: sealed.epoch, rolloverMs });
				}
				await rollover?.settled();
				const beforeEpoch = selected.authority()?.epoch ?? currentEpoch;
				const channel = delivery;
				if (channel === undefined) throw new TypeError("arena successor delivery is not open");
				const sealed = await selected.sealEpoch();
				await announceArenaSuccessor(selected, channel, sealed.successorEpoch);
				const nextEpoch = selected.authority()?.epoch ?? beforeEpoch + 1;
				if (nextEpoch > beforeEpoch) {
					recordEpochTransition(nextEpoch);
				}
				const rolloverMs = Math.round((performance.now() - start) * 100) / 100;
				emit();
				return Object.freeze({ epoch: nextEpoch, rolloverMs });
			})().finally(() => {
				manualRolloverInFlight = undefined;
			});
			manualRolloverInFlight = run;
			return run;
		},
		async hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("arena room is not open");
			const next = await hostMigration.addBackupHost(targetPeerId);
			emit();
			return next;
		},
		async hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("arena room is not open");
			const next = await hostMigration.upgradeToLobbyQuorum(targetPeerIds);
			emit();
			return next;
		},
		async hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("arena room is not open");
			const next = await hostMigration.upgradeToBft(targetPeerIds);
			emit();
			return next;
		},
		async hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("arena room is not open");
			const next = await hostMigration.handoffHost(targetPeerId);
			emit();
			return next;
		},
		async hostMigrationSeal(): Promise<HostMigrationState> {
			if (hostMigration === undefined || closeRequested) throw new TypeError("arena room is not open");
			const next = await hostMigration.sealEpoch("arena:certified-seal");
			emit();
			return next;
		},
		snapshot,
		close(): Promise<void> {
			if (closing !== undefined) return closing;
			closeRequested = true;
			const attempt = (async (): Promise<void> => {
				await opening?.catch(() => undefined);
				clearInterval(peerTimer);
				await manualRolloverInFlight?.catch(() => undefined);
				stopRoomAdopted?.();
				stopRoomAdopted = undefined;
				const selected = room;
				const head = ownedHead;
				const hm = hostMigration;
				hostMigration = undefined;
				rollover?.close();
				rollover = undefined;
				delivery?.close();
				delivery = undefined;
				room = undefined;
				ownedHead = undefined;
				ephemeralManager.close();
				resetState();
				await closeV3RoomOwners(selected, hm, head);
			})().finally(() => {
				if (closing === attempt) closing = undefined;
				emit();
			});
			closing = attempt;
			return attempt;
		},
	});
}

function createArenaCreatorInviteMaterial(
	node: DRPNode,
	objectId: string,
	members: readonly Readonly<Enrollment & { readonly order: number }>[]
): Promise<V3RoomCreatorInviteMaterial> {
	const creator = members.find(({ author, order }) => author === node.keychain.localAuthorId && order === 0);
	if (creator === undefined) throw new TypeError("arena creator enrollment is unavailable");
	const application = applicationMaterial();
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: [...members]
			.map(({ author }, index) =>
				Object.freeze({
					author,
					finalityKey: index === 0 ? author : null,
					groups: Object.freeze(index === 0 ? ["admin", "finality", "writer"] : ["writer"]),
				})
			)
			.sort((left, right) => compareText(left.author, right.author)),
		objectId,
		permissionless: false,
		version: ARENA_GENESIS_PROFILE.latchedAclVersion,
	});
	const signerSet = Object.freeze([Object.freeze({ publicKey: node.keychain.localAuthorId, signerId: "creator" })]);
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical({
		cryptoSuiteId: "ed25519-sha256-v3",
		profileId: ARENA_GENESIS_PROFILE.profileId,
		quorum: 1,
		signers: signerSet,
	});
	const exactCanonicalParametersCarrierBytes = encodeCanonical(ARENA_ROOM_PARAMETERS);
	return createV3RoomCreatorInviteMaterial({
		blueprintDigest: application.blueprintDigest,
		exactCanonicalApplicationStateBytes: encodeCanonical(emptyZoneStateV3(node.keychain.localAuthorId, creator.peerId)),
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		objectId,
		signGenesisAnchorDigest: (anchorDigest) => node.keychain.signWithLocalAuthor(anchorDigest),
	});
}

function creatorAuthorFromSignerSet(exactCanonicalSignerSetBytes: Uint8Array): string {
	const decoded = decodeCanonical(exactCanonicalSignerSetBytes, { maxBytes: 4_096, maxDepth: 3, maxItems: 32 });
	if (!Array.isArray(decoded) || decoded.length !== 1) throw new TypeError("arena creator signer is invalid");
	const signer = decoded[0];
	if (typeof signer !== "object" || signer === null) throw new TypeError("arena creator signer is invalid");
	const publicKey = Reflect.get(signer, "publicKey");
	if (
		Reflect.get(signer, "signerId") !== "creator" ||
		typeof publicKey !== "string" ||
		!/^[0-9a-f]{64}$/u.test(publicKey)
	) {
		throw new TypeError("arena creator signer is invalid");
	}
	return publicKey;
}

function creatorAuthorFromInvite(invite: string | V3RoomCreatorInviteMaterial): string {
	if (typeof invite !== "string") return creatorAuthorFromSignerSet(invite.exactCanonicalSignerSetBytes);
	const decoded = decodeCanonical(bytes(invite), { maxBytes: 131_072, maxDepth: 4, maxItems: 128 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("arena invite is invalid");
	const signerSet = Reflect.get(decoded, "exactCanonicalSignerSetBytes");
	if (!(signerSet instanceof Uint8Array)) throw new TypeError("arena invite is invalid");
	return creatorAuthorFromSignerSet(signerSet);
}

function encodeEnrollment(value: Enrollment): string {
	return hex(encodeCanonical({ ...value, kind: "ts-drp-v3-arena-enrollment", version: 1 }));
}

function decodeEnrollment(value: string): Enrollment {
	const decoded = decodeCanonical(bytes(value), { maxBytes: 4_096, maxDepth: 3, maxItems: 64 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("arena enrollment is invalid");
	const kind = Reflect.get(decoded, "kind");
	const author = Reflect.get(decoded, "author");
	const peerId = Reflect.get(decoded, "peerId");
	if (
		(kind !== "ts-drp-v3-arena-enrollment" && kind !== "ts-drp-v3-zone-enrollment") ||
		Reflect.get(decoded, "version") !== 1 ||
		typeof author !== "string" ||
		!/^[0-9a-f]{64}$/u.test(author) ||
		typeof peerId !== "string" ||
		peerId.length === 0
	) {
		throw new TypeError("arena enrollment is invalid");
	}
	return Object.freeze({ author, peerId });
}

function encodeArenaInvite(value: Readonly<{ arenaId: string; roomInvite: string }>): string {
	return hex(encodeCanonical({ ...value, kind: "ts-drp-v3-arena-invite", version: 1 }));
}

function decodeArenaInvite(value: string): Readonly<{ arenaId: string; roomInvite: string }> {
	const decoded = decodeCanonical(bytes(value), { maxBytes: 131_072, maxDepth: 4, maxItems: 32 });
	if (typeof decoded !== "object" || decoded === null) throw new TypeError("arena invite is invalid");
	const keys = Reflect.ownKeys(decoded);
	if (
		keys.length !== ARENA_INVITE_KEYS.length ||
		keys.some((key) => typeof key !== "string" || !ARENA_INVITE_KEYS.some((candidate) => candidate === key)) ||
		Reflect.get(decoded, "kind") !== "ts-drp-v3-arena-invite" ||
		Reflect.get(decoded, "version") !== 1
	) {
		throw new TypeError("arena invite is invalid");
	}
	const roomInvite = Reflect.get(decoded, "roomInvite");
	const arenaId = Reflect.get(decoded, "arenaId");
	if (
		typeof roomInvite !== "string" ||
		!/^[0-9a-f]+$/u.test(roomInvite) ||
		typeof arenaId !== "string" ||
		arenaId.length === 0
	) {
		throw new TypeError("arena invite is invalid");
	}
	return Object.freeze({ arenaId, roomInvite });
}

function digest(domain: string, value: Uint8Array): string {
	return hex(hashDomain(domain, value));
}

function hex(value: Uint8Array): string {
	return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bytes(value: string): Uint8Array {
	if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(value)) {
		throw new TypeError("arena hex value is invalid");
	}
	return Uint8Array.from(value.match(/.{2}/gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
