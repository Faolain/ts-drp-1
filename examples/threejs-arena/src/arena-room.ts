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
import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { CanonicalResourceFootprint } from "@ts-drp/canonical/resource";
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
	type V3RoomAcceptedOperation,
	type V3RoomCreatorInviteMaterial,
	type V3RoomEphemeralManager,
	type V3RoomHeadAuthority,
	type V3RoomHostMigrationController,
	type V3RoomMigrationProjection,
	type V3RoomProjectionFoldInput,
	type V3RoomProjectionInput,
	type V3RoomRolloverPolicy,
	type V3RoomSession,
	type V3RoomSuccessorDelivery,
} from "@ts-drp/example-v3-room";
import type { DRPNode } from "@ts-drp/node";
import {
	createOutcomeCommitAdmissionOperation,
	createOutcomeCommitAdmissionPolicy,
	type OutcomeCommitAdmissionOperation,
	type PreparedOutcomeIntent,
	prepareOutcomeIntent,
	verifyOutcomeCommitAdmissionOperation,
} from "@ts-drp/outcome-commit";
import { type BrowserRoomHeadAuthority, createBrowserRoomHeadAuthority } from "@ts-drp/storage-browser/room-head";

import {
	type ArenaCellInput,
	arenaCellPlacement,
	type ArenaVoxelBlock,
	projectArenaBlocks,
	type RawZoneBlock,
} from "./arena-blocks";
import { ARENA_GENESIS_PROFILE } from "./profile";
import { ARENA_ROLLOVER_BUDGET } from "./rollover";
import catalogMaterial from "./zone-blueprint/zone-catalog-material.json" with { type: "json" };
import {
	createZoneStateKernel,
	emptyZoneState,
	type ZonePlacementGrowthMaterial,
	type ZonePlacementGrowthProjection,
	type ZoneState,
	type ZoneStateKernel,
} from "./zone-blueprint/zone-state.js";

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
	maxSequencedSenders: 16,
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

interface ArenaProjection {
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly acceptedDigests: readonly string[];
	readonly blocks: readonly RawZoneBlock[];
	readonly outcomes: readonly OutcomeCommitAdmissionOperation[];
	readonly roster: readonly Readonly<Enrollment & { readonly order: number }>[];
	readonly transportPeerAuthors: readonly Readonly<{ readonly author: string; readonly peerId: string }>[];
	readonly writerAuthors: readonly string[];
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
	readonly blocks: readonly ArenaVoxelBlock[];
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

const ARENA_CATALOG = openTrustedBlueprintCatalogBytes({
	catalogBytes: bytes(catalogMaterial.catalogBytes),
	assets: Object.fromEntries(
		Object.entries(catalogMaterial.assets).map(([filename, value]) => [filename, bytes(value)])
	),
});

function arenaApplicationMaterial(): Readonly<{
	readonly blueprintDigest: string;
	readonly canonicalBlueprintPackageBytes: Uint8Array;
	readonly catalog: Parameters<typeof createV3RoomSession<ArenaProjection>>[0]["application"]["catalog"];
}> {
	const blueprintDigest = ARENA_CATALOG.blueprintDigests[0];
	if (blueprintDigest === undefined || ARENA_CATALOG.blueprintDigests.length !== 1) {
		throw new TypeError("arena requires its exact single-entry blueprint catalog");
	}
	return Object.freeze({
		blueprintDigest,
		canonicalBlueprintPackageBytes: ARENA_CATALOG.resolve(blueprintDigest).canonicalBlueprintPackageBytes,
		catalog: ARENA_CATALOG,
	});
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
			blocks: projectArenaBlocks(projection.blocks),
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
		installProjection(emptyProjection(localAuthor, localPeerId));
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

			const application = createArenaZoneApplication(bootstrapMembers, creatorPeerId, creatorAuthor);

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
				creatorReachable: () =>
					(hostMigration?.isLocalHostAuthority() ?? false) || (delivery?.creatorReachable() ?? true),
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

			hostMigration = openV3RoomHostMigration({
				isCreator,
				node,
				objectId: selectedArenaId,
				onStateChange: () => emit(),
				roomPeers: () => room?.connectedPeers() ?? [],
			});
			await hostMigration.start();

			if (operation === "create") {
				invite = encodeArenaInvite({ arenaId: selectedArenaId, roomInvite: opened.invite });
			}
			const readySnapshot = snapshot();
			emit();
			return readySnapshot;
		} catch (error) {
			stopRoomAdopted?.();
			stopRoomAdopted = undefined;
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
			emit();
			return Object.freeze({ issueMs });
		},
		async triggerRollover(): Promise<Readonly<{ readonly epoch: number; readonly rolloverMs: number }>> {
			const selected = room;
			if (selected === undefined || closeRequested) throw new TypeError("arena room is not open");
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
				await selected.sealEpoch();
				const offer = await selected.exportCreatorSuccessor();
				await selected.adoptCreatorSuccessor();
				const nextEpoch = selected.authority()?.epoch ?? beforeEpoch + 1;
				if (nextEpoch > beforeEpoch) {
					recordEpochTransition(nextEpoch);
				}
				await delivery?.publish(offer, nextEpoch);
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
				await Promise.allSettled([hm?.close(), selected?.close(), head?.close()]);
			})().finally(() => {
				if (closing === attempt) closing = undefined;
				emit();
			});
			closing = attempt;
			return attempt;
		},
	});
}

function canonicalArenaStateBytes(projection: ArenaProjection): Uint8Array {
	return encodeCanonical({
		version: 2,
		creatorAuthor: projection.creatorAuthor,
		creatorPeerId: projection.creatorPeerId,
		blocks: projection.blocks,
		outcomes: projection.outcomes,
		roster: projection.roster,
	});
}

function createArenaZoneApplication(
	members: readonly Readonly<Enrollment & { readonly order: number }>[],
	creatorPeerId: string,
	creatorAuthor: string
): Parameters<typeof createV3RoomSession<ArenaProjection>>[0]["application"] {
	const material = arenaApplicationMaterial();
	const kernel = createZoneStateKernel(creatorAuthor, creatorPeerId, "current");
	let lastFold: ZoneFold | undefined;
	const folds = new WeakMap<ArenaProjection, ZoneFold>();
	const resolved = material.catalog.resolve(material.blueprintDigest);
	const expectedResourceCatalog = Object.freeze({
		blueprintDigest: resolved.blueprintDigest,
		artifactId: resolved.artifactId,
		artifactDigest: resolved.artifactDigest,
		catalogDigest: resolved.evidence.catalogDigest,
		runtimeProfile: resolved.runtimeProfile,
		exactArtifactBytes: resolved.exactArtifactBytes.slice(),
		canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes.slice(),
	});
	type ResourceReader = NonNullable<
		Parameters<typeof createV3RoomSession<ArenaProjection>>[0]["application"]["readOrdinaryApplicationResourceBound"]
	>;
	type ResourceInput<Material> = Readonly<{ catalog: Parameters<ResourceReader>[0]["catalog"]; material: Material }>;
	const captureResourceMaterial = <Material>(input: ResourceInput<Material>): Material | undefined => {
		if (input === null || typeof input !== "object" || Reflect.ownKeys(input).length !== 2) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(input);
		if (
			descriptors.catalog === undefined ||
			!Object.hasOwn(descriptors.catalog, "value") ||
			descriptors.material === undefined ||
			!Object.hasOwn(descriptors.material, "value")
		) {
			return undefined;
		}
		const catalog = descriptors.catalog.value;
		if (catalog === null || typeof catalog !== "object" || Reflect.ownKeys(catalog).length !== 7) return undefined;
		const fields = Object.getOwnPropertyDescriptors(catalog);
		const identityKeys = [
			"blueprintDigest",
			"artifactId",
			"artifactDigest",
			"catalogDigest",
			"runtimeProfile",
		] as const;
		if (
			identityKeys.some(
				(key) =>
					fields[key] === undefined ||
					!Object.hasOwn(fields[key], "value") ||
					fields[key].value !== expectedResourceCatalog[key]
			)
		) {
			return undefined;
		}
		for (const key of ["exactArtifactBytes", "canonicalBlueprintPackageBytes"] as const) {
			const field = fields[key];
			if (
				field === undefined ||
				!Object.hasOwn(field, "value") ||
				!(field.value instanceof Uint8Array) ||
				!sameBytes(expectedResourceCatalog[key], field.value)
			) {
				return undefined;
			}
		}
		return descriptors.material.value as Material | undefined;
	};
	const resourceFootprint = (bound: CanonicalResourceFootprint | undefined): CanonicalResourceFootprint | undefined =>
		bound === undefined
			? undefined
			: Object.freeze({ byteLength: bound.byteLength, items: bound.items, maxDepth: bound.maxDepth });
	const projectionFacade = (
		projection: ZonePlacementGrowthProjection | undefined
	):
		| Readonly<{
				advance(operations: readonly unknown[]): boolean;
				quote(candidateOperation: unknown): CanonicalResourceFootprint | undefined;
				quoteWithoutApplicationCandidate(): CanonicalResourceFootprint | undefined;
				quoteWindow(
					declaration: Parameters<ZonePlacementGrowthProjection["quoteWindow"]>[0]
				): CanonicalResourceFootprint | undefined;
		  }>
		| undefined =>
		projection === undefined
			? undefined
			: Object.freeze({
					advance: (operations: readonly unknown[]) => projection.advance(operations),
					quote: (candidateOperation: unknown) => resourceFootprint(projection.quote(candidateOperation)),
					quoteWithoutApplicationCandidate: () => resourceFootprint(projection.quoteWithoutApplicationCandidate()),
					quoteWindow: (declaration: Parameters<typeof projection.quoteWindow>[0]) =>
						resourceFootprint(projection.quoteWindow(declaration)),
				});
	const resourceBoundReader = Object.assign(
		(input: ResourceInput<ZonePlacementGrowthMaterial>): CanonicalResourceFootprint | undefined => {
			try {
				const captured = captureResourceMaterial(input);
				return captured === undefined ? undefined : resourceFootprint(kernel.readPlacementGrowthBound(captured));
			} catch {
				return undefined;
			}
		},
		{
			createIncrementalProjection: (input: ResourceInput<Omit<ZonePlacementGrowthMaterial, "candidateOperation">>) => {
				try {
					const captured = captureResourceMaterial(input);
					return projectionFacade(
						captured === undefined ? undefined : kernel.createPlacementGrowthProjection(captured)
					);
				} catch {
					return undefined;
				}
			},
			beginIncrementalProjection: (input: ResourceInput<Omit<ZonePlacementGrowthMaterial, "candidateOperation">>) => {
				try {
					const captured = captureResourceMaterial(input);
					const seed = captured === undefined ? undefined : kernel.beginPlacementGrowthProjection(captured);
					return seed === undefined
						? undefined
						: Object.freeze({
								step: (byteBudget: number) => seed.step(byteBudget),
								finish: () => projectionFacade(seed.finish()),
							});
				} catch {
					return undefined;
				}
			},
		}
	);
	return Object.freeze({
		batchableOperationActions: Object.freeze(["placeBlock"]),
		writeBehindOperationActions: Object.freeze(["placeBlock"]),
		bootstrapOperation: Object.freeze({
			action: "installRoster",
			roster: Object.freeze({ entries: Object.freeze(members.map((entry) => Object.freeze({ ...entry }))) }),
		}),
		canonicalBlueprintPackageBytes: material.canonicalBlueprintPackageBytes,
		catalog: material.catalog,
		readOrdinaryApplicationResourceBound: resourceBoundReader,
		displacedOperationIdentity: (operation: Readonly<Record<string, unknown>>) => {
			const identity = Reflect.get(operation, "id");
			if (typeof identity !== "string" || identity.length === 0) {
				throw new TypeError("arena block identity is invalid");
			}
			return identity;
		},
		displacementPolicies: Object.freeze({ placeBlock: "rebase" as const }),
		migration: Object.freeze({
			inheritAuthenticatedState: true as const,
			containsInheritedOperation: (
				operation: Readonly<Record<string, unknown>>,
				exactCanonicalStateBytes: Uint8Array
			) => {
				if (operation.action !== "commit-outcome-v1") return false;
				const exact = encodeCanonical(verifiedOutcomeCarrier(operation));
				const decoded = decodeArenaState(exactCanonicalStateBytes, kernel);
				return decoded.outcomes.some((outcome) => sameBytes(exact, encodeCanonical(outcome)));
			},
			canonicalStateBytes: canonicalArenaStateBytes,
			prepare: (operations: readonly V3RoomAcceptedOperation[], exactCanonicalSourceStateBytes?: Uint8Array) =>
				prepareArenaMigration(operations, kernel, exactCanonicalSourceStateBytes),
		}),
		projectAcceptedOperations: (input: V3RoomProjectionInput) => {
			const baseBytes = input.authenticatedBase?.exactCanonicalApplicationStateBytes;
			const prior = continuableFold(lastFold, baseBytes, input.currentEpochOperations);
			const base = prior !== undefined || baseBytes === undefined ? undefined : decodeArenaState(baseBytes, kernel);
			const fold = foldZone(input.currentEpochOperations, kernel, base, prior, baseBytes);
			lastFold = fold;
			const projected = toArenaProjection([...fold.acceptedDigests], fold.state);
			folds.set(projected, fold);
			return projected;
		},
		foldAcceptedOperations: (input: V3RoomProjectionFoldInput<ArenaProjection>) => {
			const kept = folds.get(input.projection);
			const prior = kept ?? carriedFold(input.projection);
			const operations = Object.freeze(prior.operations.concat(input.operations));
			const continued = foldZone(operations, kernel, undefined, prior, prior.baseBytes);
			const fold = prior.continuable ? continued : Object.freeze({ ...continued, continuable: false });
			if (kept !== undefined) lastFold = fold;
			const projected = toArenaProjection([...fold.acceptedDigests], fold.state);
			folds.set(projected, fold);
			return projected;
		},
	});
}

type ZoneFold = Readonly<{
	baseBytes: Uint8Array | undefined;
	operations: readonly V3RoomAcceptedOperation[];
	acceptedDigests: ReadonlySet<string>;
	state: ZoneState;
	continuable: boolean;
}>;

function carriedFold(projection: ArenaProjection): ZoneFold {
	return Object.freeze({
		baseBytes: undefined,
		operations: Object.freeze([]),
		acceptedDigests: new Set(projection.acceptedDigests),
		state: {
			version: 2 as const,
			creatorAuthor: projection.creatorAuthor,
			creatorPeerId: projection.creatorPeerId,
			blocks: projection.blocks,
			outcomes: projection.outcomes,
			roster: projection.roster,
		},
		continuable: false,
	});
}

function continuableFold(
	prior: ZoneFold | undefined,
	baseBytes: Uint8Array | undefined,
	operations: readonly V3RoomAcceptedOperation[]
): ZoneFold | undefined {
	if (prior === undefined || !prior.continuable || prior.operations.length > operations.length) return undefined;
	const sameBase =
		baseBytes === undefined
			? prior.baseBytes === undefined
			: prior.baseBytes !== undefined && sameBytes(prior.baseBytes, baseBytes);
	if (!sameBase) return undefined;
	for (let index = 0; index < prior.operations.length; index += 1) {
		if (prior.operations[index] !== operations[index]) return undefined;
	}
	return prior;
}

function foldZone(
	operations: readonly V3RoomAcceptedOperation[],
	kernel: ZoneStateKernel,
	base?: ArenaProjection,
	prior?: ZoneFold,
	baseBytes?: Uint8Array
): ZoneFold {
	let state: ZoneState =
		prior !== undefined
			? prior.state
			: base === undefined
				? kernel.emptyState()
				: {
						version: 2,
						creatorAuthor: base.creatorAuthor,
						creatorPeerId: base.creatorPeerId,
						blocks: base.blocks,
						outcomes: base.outcomes,
						roster: base.roster,
					};
	const acceptedDigests = new Set<string>(prior?.acceptedDigests);
	const start = prior?.operations.length ?? 0;
	for (const accepted of operations.slice(start)) {
		acceptedDigests.add(accepted.vertexDigest);
		const operation =
			accepted.operation.action === "commit-outcome-v1"
				? verifiedOutcomeCarrier(accepted.operation)
				: accepted.operation;
		state = kernel.apply(state, operation, accepted.author).state;
	}
	let continuable = Object.isFrozen(state);
	for (let index = start; continuable && index < operations.length; index += 1) {
		const record = operations[index];
		continuable = Object.isFrozen(record) && Object.isFrozen(record?.operation);
	}
	return Object.freeze({
		baseBytes: prior !== undefined ? prior.baseBytes : baseBytes === undefined ? undefined : baseBytes.slice(),
		operations: Object.isFrozen(operations) ? operations : Object.freeze([...operations]),
		acceptedDigests,
		state,
		continuable,
	});
}

function toArenaProjection(acceptedDigests: readonly string[], state: ZoneState): ArenaProjection {
	return Object.freeze({
		acceptedDigests: Object.freeze([...acceptedDigests]),
		creatorAuthor: state.creatorAuthor,
		creatorPeerId: state.creatorPeerId,
		blocks: state.blocks,
		outcomes: state.outcomes,
		roster: state.roster,
		transportPeerAuthors: Object.freeze(state.roster.map(({ author, peerId }) => Object.freeze({ author, peerId }))),
		writerAuthors: Object.freeze(state.roster.map(({ author }) => author)),
	});
}

function emptyProjection(creatorAuthor: string, creatorPeerId: string): ArenaProjection {
	return toArenaProjection([], emptyZoneState(creatorAuthor, creatorPeerId));
}

function decodeArenaState(stateBytes: Uint8Array, kernel: ZoneStateKernel): ArenaProjection {
	let value: unknown;
	try {
		value = decodeCanonical(stateBytes, {
			maxBytes: ARENA_ROOM_PARAMETERS.maxSnapshotBytes,
			maxDepth: 32,
			maxItems: ARENA_ROOM_PARAMETERS.maxSnapshotBytes,
		});
	} catch {
		throw new TypeError("arena authenticated projection state is invalid");
	}
	const state = kernel.captureState(value);
	for (const outcome of state.outcomes) verifiedOutcomeCarrier(outcome);
	const projection = toArenaProjection([], state);
	if (!sameBytes(canonicalArenaStateBytes(projection), stateBytes)) {
		throw new TypeError("arena authenticated projection state bytes differ");
	}
	return projection;
}

function prepareArenaMigration(
	operations: readonly V3RoomAcceptedOperation[],
	kernel: ZoneStateKernel,
	exactCanonicalSourceStateBytes?: Uint8Array
): V3RoomMigrationProjection {
	const blocks = new Map<string, RawZoneBlock>();
	for (const row of operations) {
		const action = Reflect.get(row.operation, "action");
		if (action === "commit-outcome-v1") {
			verifiedOutcomeCarrier(row.operation);
			continue;
		}
		if (action !== "placeBlock") continue;
		const block = kernel.blockForOperation(row.operation);
		if (block === undefined) throw new TypeError("arena migration block is invalid");
		if (blocks.has(block.id)) throw new TypeError("arena migration identity conflicts");
		blocks.set(block.id, block);
	}
	const projection =
		exactCanonicalSourceStateBytes === undefined
			? toArenaProjection([], foldZone(operations, kernel).state)
			: decodeArenaState(exactCanonicalSourceStateBytes, kernel);
	return Object.freeze({
		exactCanonicalApplicationStateBytes: canonicalArenaStateBytes(projection),
		importOperations: Object.freeze(
			projection.blocks.map((block) => Object.freeze({ action: "placeBlock", ...block }))
		),
	});
}

function preparedOutcomeCarrier(operation: Readonly<Record<string, unknown>>): PreparedOutcomeIntent {
	const proof = Reflect.get(operation, "proof");
	if (proof === null || typeof proof !== "object" || Array.isArray(proof)) {
		throw new TypeError("arena outcome proof is invalid");
	}
	const intentBytes = Reflect.get(proof, "exactCanonicalIntentBytes");
	const payloadBytes = Reflect.get(proof, "exactCanonicalPayloadBytes");
	if (!(intentBytes instanceof Uint8Array) || !(payloadBytes instanceof Uint8Array)) {
		throw new TypeError("arena outcome proof bytes are invalid");
	}
	const decoded = decodeCanonical(intentBytes);
	if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
		throw new TypeError("arena outcome intent is invalid");
	}
	const aclDigest = Reflect.get(decoded, "aclDigest");
	const anchorDigest = Reflect.get(decoded, "anchorDigest");
	const clientOperationId = Reflect.get(decoded, "clientOperationId");
	const counterparties = Reflect.get(decoded, "counterparties");
	const epoch = Reflect.get(decoded, "epoch");
	const objectId = Reflect.get(decoded, "objectId");
	const outcomeKind = Reflect.get(decoded, "outcomeKind");
	if (
		typeof aclDigest !== "string" ||
		typeof anchorDigest !== "string" ||
		typeof clientOperationId !== "string" ||
		!Array.isArray(counterparties) ||
		counterparties.some((entry) => typeof entry !== "string") ||
		typeof epoch !== "number" ||
		typeof objectId !== "string" ||
		typeof outcomeKind !== "string"
	) {
		throw new TypeError("arena outcome intent fields are invalid");
	}
	return prepareOutcomeIntent({
		aclDigest,
		anchorDigest,
		clientOperationId,
		counterparties: counterparties as string[],
		epoch,
		exactCanonicalPayloadBytes: payloadBytes,
		objectId,
		outcomeKind,
	});
}

function verifiedOutcomeCarrier(operation: Readonly<Record<string, unknown>>): OutcomeCommitAdmissionOperation {
	const prepared = preparedOutcomeCarrier(operation);
	const verified = verifyOutcomeCommitAdmissionOperation({
		expectedAclDigest: prepared.intent.aclDigest,
		expectedAnchorDigest: prepared.intent.anchorDigest,
		expectedEpoch: prepared.intent.epoch,
		expectedObjectId: prepared.intent.objectId,
		operation,
	});
	if (!verified.ok) throw new TypeError(`arena outcome projection rejected: ${verified.reason}`);
	return createOutcomeCommitAdmissionOperation(verified.verified.operation);
}

function createArenaCreatorInviteMaterial(
	node: DRPNode,
	objectId: string,
	members: readonly Readonly<Enrollment & { readonly order: number }>[]
): Promise<V3RoomCreatorInviteMaterial> {
	const creator = members.find(({ author, order }) => author === node.keychain.localAuthorId && order === 0);
	if (creator === undefined) throw new TypeError("arena creator enrollment is unavailable");
	const application = arenaApplicationMaterial();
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
		exactCanonicalApplicationStateBytes: canonicalArenaStateBytes(
			emptyProjection(node.keychain.localAuthorId, creator.peerId)
		),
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

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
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
