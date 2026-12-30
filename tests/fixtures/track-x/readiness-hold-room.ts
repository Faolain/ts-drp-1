/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the existing native capability signatures. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import type { V3RoomStorageHost } from "@ts-drp/node/v3-room-host";
import { type DRPNetworkNode, Message, MessageType, V3Envelope } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createV3ZoneApplication } from "../../../examples/grid/src/v3-zone.js";
import {
	createV3RoomCreatorInviteMaterial,
	createV3RoomSession,
	type CreateV3RoomSessionInput,
	type V3RoomApplication,
	waitForV3RoomStartupForDiagnostics,
} from "../../../examples/v3-room/src/index.js";
import { createRecoverableFinalitySigner } from "../../../packages/keychain/src/finality.js";
import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import { createNodeV3RoomStorageHost } from "../../../packages/storage-node/src/v3-room-host.js";
import { openIssuanceForRead } from "../native-issuance-read.js";
import { fakeNetwork } from "../phase-4b-v3/live-snapshot.js";
import { directories, heads, hex, required, rooms } from "../track-m/room-retention-fixture.js";

// Track X (decision row 51): Track S's settlement room on the node SQLite host (Grid zone
// application, creator-trusted-settlement-v1, the creator and one Writer, manual delivery of
// signed rows, persisted close and reopen over the same databases and external floor), with
// two observation points: each peer's external floor (the room head authority, which is also
// the creator's settlement whole-floor) can be observed when it is read or reserved, and each
// projection the room reports can be observed (row 60). The hooks observe and may delay or
// deliver rows; they never change an argument or a result. Rows can be
// delivered as gossip (through the plane's message queue) or as retained history (straight
// to the plane's input pool), as the genuine room transport delivers them.

const defaultParameters = Object.freeze({
	maxDependencies: 16,
	maxEpochBytes: 8_388_608,
	maxEpochVertices: 8192,
	maxPendingBytes: 16_777_216,
	maxPendingEntries: 4096,
	maxSnapshotBytes: 268_435_456,
	snapshotChunkBytes: 131_072,
});

type Room = Awaited<ReturnType<typeof createV3RoomSession>>;

export interface HookPeer {
	/** Hands signed rows of another peer to the opening peer's gossip ingress at once. */
	inject(rows: readonly DurableIssuanceOutboxRecord[], sender: number): void;
	/** Hands signed rows of another peer to the opening peer's retained ingress at once. */
	injectRetained(rows: readonly DurableIssuanceOutboxRecord[], sender: number): void;
	/** The opening peer's session, once `createV3RoomSession` has returned it. */
	readonly session: Promise<Room>;
}

export interface FloorHooks {
	/** Before the floor's native read reservation is acquired; the acquisition waits for it. */
	beforeReserve?(stack: string, peer: HookPeer): Promise<void> | void;
	/** When the floor's retirement image is read (the read itself is not delayed). */
	onReadImage?(stack: string): void;
}

/**
 * The calling stack, 60 frames deep (async frames included).
 * @returns The stack text.
 */
export const stackHere = (): string => {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 60;
	const stack = new Error("floor").stack ?? "";
	Error.stackTraceLimit = limit;
	return stack;
};

/**
 * The settlement room on the node SQLite host.
 * @param options - An optional host-local finishing window for every peer's application, and
 * parameter overrides carried by the invite.
 * @returns The room fixture.
 */
export async function readinessHoldRoom(
	options: Readonly<{
		/** Parent-owned directory for native process-death/reopen tests. */
		directory?: string;
		window?: V3RoomApplication["ordinaryFinishingWindow"];
		/** Parameter overrides, including the room's optional application state limit. */
		parameters?: Partial<typeof defaultParameters & { maxApplicationStateBytes: number }>;
		/** Non-creator Writers (default 1; row 60 R5 refusal case c uses 2). */
		writers?: number;
		/** The shipped zone's per-epoch admission policy factory (Grid wires outcome-commit's). */
		createOperationAdmissionPolicy?: CreateV3RoomSessionInput["createOperationAdmissionPolicy"];
		/** Replaces parts of every peer's zone application (for example, its resource bound reader). */
		wrapApplication?(zone: ReturnType<typeof createV3ZoneApplication>): ReturnType<typeof createV3ZoneApplication>;
		/**
		 * False: every peer runs without the scheduled lull (`recoveryPoolScheduledLull: false`), for a
		 * test whose path is the unscheduled one. Unset keeps the SDK default.
		 */
		scheduledLull?: false;
		/** Optional Node storage layout (`"legacy-six-store"` default or `"room-database"` Slice 14b). */
		storageLayout?: "legacy-six-store" | "room-database";
	}> = {}
) {
	const directory = options.directory ?? mkdtempSync(join(tmpdir(), "track-x-readiness-hold-"));
	directories.add(directory);
	const identities = Array.from({ length: 1 + (options.writers ?? 1) }, (_, index) => 0x91 + index).map((byte) => {
		const seed = new Uint8Array(32).fill(byte);
		return { seed, author: hex(ed25519.getPublicKey(seed)) };
	});
	const creator = required(identities[0]);
	const roster = identities.map(({ author }, order) => ({ author, order, peerId: `track-x-hold-peer-${order}` }));
	const zone = createV3ZoneApplication(roster, required(roster[0]).peerId, creator.author);
	const windowed: typeof zone =
		options.window === undefined ? zone : { ...zone, ordinaryFinishingWindow: options.window };
	const application: typeof zone = options.wrapApplication?.(windowed) ?? windowed;
	const parameters = Object.freeze({ ...defaultParameters, ...options.parameters });
	const objectId = `creator:${hex(hashDomain("track-x-readiness-hold-object/v1", new TextEncoder().encode(directory))).slice(0, 32)}`;
	const signers = [{ publicKey: creator.author, signerId: "creator" }];
	/**
	 * The creator's invite material for an object of this room (its own, or a migration target's).
	 * @param inviteObjectId - The object id.
	 * @returns The signed invite material.
	 */
	const material = (inviteObjectId: string) =>
		createV3RoomCreatorInviteMaterial({
			blueprintDigest: required(application.catalog.blueprintDigests[0]),
			exactCanonicalApplicationStateBytes: required(application.migration).canonicalStateBytes(
				application.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] })
			),
			exactCanonicalLatchedAclBytes: encodeCanonical({
				epoch: 0,
				kind: "drp-v3-latched-acl",
				members: identities
					.map(({ author }, index) => ({
						author,
						finalityKey: index === 0 ? author : null,
						groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
					}))
					.sort((left, right) => left.author.localeCompare(right.author)),
				objectId: inviteObjectId,
				permissionless: false,
				version: 3,
			}),
			exactCanonicalParametersCarrierBytes: encodeCanonical(parameters),
			// Deliberately creator-trusted-settlement-v1: this fixture tests that profile's settlement,
			// whatever profile a shipped app signs; it does not mirror a shipped app.
			exactCanonicalProfileBytes: encodeCanonical({
				cryptoSuiteId: "ed25519-sha256-v3",
				profileId: "creator-trusted-settlement-v1",
				quorum: 1,
				signers,
			}),
			exactCanonicalSignerSetBytes: encodeCanonical(signers),
			objectId: inviteObjectId,
			signGenesisAnchorDigest: (digest) => Promise.resolve(ed25519.sign(digest, creator.seed)),
		});
	const invite = await material(objectId);
	const storageLayout = options.storageLayout ?? "legacy-six-store";
	const storageHost = createNodeV3RoomStorageHost({ directory, initialization: () => "create", storageLayout });
	let creatorRoom: Awaited<ReturnType<typeof createV3RoomSession>> | undefined;
	const open = async (
		index: number,
		openOptions: Readonly<{
			reopen?: boolean;
			/** Opens this peer as a reader, as a page does that is not a Writer yet. */
			receiveOnly?: true;
			/** Turns on this peer's presentation overlay; each overlay event goes to this observer. */
			presentation?(event: unknown): void;
			floor?: FloorHooks;
			/** Observes each projection the room reports (it may deliver rows; it changes nothing). */
			onProjection?(peer: HookPeer, projection: unknown): void;
			/**
			 * This peer's own displacement policies (the trusted local room policy, not signed),
			 * replacing the application's for the given actions.
			 */
			policies?: Partial<V3RoomApplication["displacementPolicies"]>;
			/**
			 * Sees this peer's network node before its room session opens (for example, to bind a
			 * reopened creator to an existing successor link before its startup serving begins).
			 */
			onNetwork?(networkNode: DRPNetworkNode): void;
			/** Opens this peer on another object of the room (for example, a migration target). */
			room?: Readonly<{ invite: typeof invite; objectId: string }>;
			/**
			 * The test's own wrapper of this peer's storage host (for example, to inject a storage
			 * fault); unlike the hooks above, it may change results.
			 */
			host?(host: V3RoomStorageHost): V3RoomStorageHost;
			/** Receives the session of the new room after a move (this peer's `room` stays the old room's). */
			onMigrationTarget?(target: Room): void;
			/** Optional SB9 rollout options passed straight to createV3RoomSession. */
			authorSequenceBlocksRollout?: boolean;
			memberSequenceBlocksSupport?(): ReadonlySet<string>;
			/** How a reopened creator asks the room's members for their view (creator restore currency). */
			creatorMemberView?: CreateV3RoomSessionInput["creatorMemberView"];
			/** How long such a creator holds everything it signs for an answer; unset keeps the SDK defaults. */
			creatorAnswerHoldMs?: number;
			/**
			 * The test's own wrapper of this peer's vertex signer (for example, to fail one signature);
			 * it may change results. `sign` is the peer's genuine Ed25519 signer.
			 */
			sign?(
				digest: Uint8Array,
				request: unknown,
				sign: (digest: Uint8Array) => Promise<Uint8Array>
			): Promise<Uint8Array>;
			/** Observes this peer's rendered view (the session's `onViewProjection`); it changes nothing. */
			onViewProjection?(projection: unknown, pending: readonly unknown[]): void;
			/** Observes this peer's typed diagnostics (the session's `onDiagnostic`); it changes nothing. */
			onDiagnostic?(event: unknown): void;
		}> = {}
	) => {
		const identity = required(identities[index]);
		const name = `peer-${index}`;
		const original = createNodeRoomHeadAuthority({
			filename: join(directory, `${name}-external-floor.sqlite`),
			initialization: { kind: openOptions.reopen ? "reopen" : "create" },
		});
		heads.add(original);
		let resolveSession!: (room: Room) => void;
		const session = new Promise<Room>((resolve) => {
			resolveSession = resolve;
		});
		const hookPeer: HookPeer = {
			inject: (rows, sender) => inject(rows, sender),
			injectRetained: (rows, sender) => injectRetained(rows, sender),
			session,
		};
		const hooks = openOptions.floor;
		const floor: typeof original =
			hooks === undefined
				? original
				: Object.freeze({
						...original,
						acquireNativeReadReservation: async (...args: Parameters<typeof original.acquireNativeReadReservation>) => {
							await hooks.beforeReserve?.(stackHere(), hookPeer);
							return original.acquireNativeReadReservation(...args);
						},
						readRetirementImage: (...args: Parameters<typeof original.readRetirementImage>) => {
							hooks.onReadImage?.(stackHere());
							return original.readRetirementImage(...args);
						},
					});
		let ingress: ((message: Message) => void) | undefined;
		let retainedIngress: ((message: Message) => void) | undefined;
		let ingressSettled: (() => boolean) | undefined;
		let retainedPublisher: ((targetPeerId?: string) => Promise<void>) | undefined;
		let topic: string | undefined;
		const retainedMessages = new WeakSet<Message>();
		const accepted = new Map<string, number>();
		const acknowledged = new Map<string, () => void>();
		const networkNode = fakeNetwork(required(roster[index]).peerId, false);
		openOptions.onNetwork?.(networkNode);
		// A reopened peer reopens its existing stores; a store a later install creates (a new
		// plane's database) is created, as on the first open (the host's own filename scheme).
		const peerHost = openOptions.reopen
			? createNodeV3RoomStorageHost({
					directory,
					storageLayout,
					initialization: ({ name, family }) => {
						const keyFamily = storageLayout === "room-database" ? "room-database" : family;
						const keyName =
							storageLayout === "room-database" && family === "ahe" && name.endsWith("--ahe") && name.length > 5
								? name.slice(0, -5)
								: name;
						return existsSync(
							join(
								directory,
								`${createHash("sha256")
									.update(JSON.stringify([keyFamily, keyName]))
									.digest("hex")}.sqlite`
							)
						)
							? "reopen"
							: "create";
					},
				})
			: storageHost;
		let peerApplication = application;
		if (openOptions.policies !== undefined) {
			const displacementPolicies = Object.freeze({
				...application.displacementPolicies,
				...openOptions.policies,
			}) as typeof application.displacementPolicies;
			// Manual review requires the source to remain available for the reviewer's decision.
			const actions = application.writeBehindOperationActions;
			peerApplication = {
				...application,
				displacementPolicies,
				...(actions === undefined
					? {}
					: {
							writeBehindOperationActions: Object.freeze(
								actions.filter((action) => displacementPolicies[action] !== "manual-review")
							),
						}),
			};
		}
		const input: CreateV3RoomSessionInput<ReturnType<typeof application.projectAcceptedOperations>> = {
			application: peerApplication,
			storageHost: openOptions.host === undefined ? peerHost : openOptions.host(peerHost),
			author: identity.author,
			...(index === 0
				? { creatorFinalitySigner: (await createRecoverableFinalitySigner({ seed: creator.seed })).signer }
				: {}),
			...(openOptions.receiveOnly === true ? { receiveOnly: true as const } : {}),
			creatorInvite: openOptions.room?.invite ?? invite,
			...(options.createOperationAdmissionPolicy === undefined
				? {}
				: { createOperationAdmissionPolicy: options.createOperationAdmissionPolicy }),
			...(options.scheduledLull === false ? { recoveryPoolScheduledLull: false } : {}),
			...(openOptions.authorSequenceBlocksRollout === undefined
				? {}
				: { authorSequenceBlocksRollout: openOptions.authorSequenceBlocksRollout }),
			...(openOptions.memberSequenceBlocksSupport === undefined
				? {}
				: { memberSequenceBlocksSupport: openOptions.memberSequenceBlocksSupport }),
			...(openOptions.creatorMemberView === undefined ? {} : { creatorMemberView: openOptions.creatorMemberView }),
			...(openOptions.creatorAnswerHoldMs === undefined
				? {}
				: {
						creatorRestoreCurrencyAnswerBoundMs: openOptions.creatorAnswerHoldMs,
						creatorRestoreCurrencyBoundMs: openOptions.creatorAnswerHoldMs,
						creatorRestoreCurrencyHoldMs: openOptions.creatorAnswerHoldMs,
					}),
			...(openOptions.presentation === undefined
				? {}
				: { presentation: { onPresentationEvent: (event: unknown) => openOptions.presentation?.(event) } }),
			databaseName: name,
			issuanceDatabaseName: name,
			migrationDatabaseNamespace: name,
			initialLogicalTime: 3,
			objectId: openOptions.room?.objectId ?? objectId,
			publicKeyBytes: ed25519.getPublicKey(identity.seed),
			roomHeadAuthority: floor,
			signRegisteredVertexDigest: (digest, request) => {
				const genuine = (value: Uint8Array): Promise<Uint8Array> => Promise.resolve(ed25519.sign(value, identity.seed));
				return openOptions.sign === undefined ? genuine(digest) : openOptions.sign(digest, request, genuine);
			},
			onProjection: (projection) => openOptions.onProjection?.(hookPeer, projection),
			...(openOptions.onMigrationTarget === undefined
				? {}
				: { onMigrationTarget: (target) => openOptions.onMigrationTarget?.(target as Room) }),
			...(openOptions.onViewProjection === undefined ? {} : { onViewProjection: openOptions.onViewProjection }),
			...(openOptions.onDiagnostic === undefined ? {} : { onDiagnostic: openOptions.onDiagnostic }),
			onAcceptedVertex: (vertex) => {
				const digest = hex(vertex.digest);
				if (!accepted.has(digest)) accepted.set(digest, performance.now());
				acknowledged.get(digest)?.();
			},
			openTransport: () => {
				Reflect.set(networkNode, "gossipTopicFor", (message: Message) =>
					retainedMessages.has(message) ? undefined : message.objectId
				);
				return {
					networkNode,
					close: () => undefined,
					openEphemeral: () => {
						throw new TypeError("TRACK_X_HOLD_EPHEMERAL_UNUSED");
					},
					requestRetainedHistory: () => undefined,
					setRetainedPublisher: (publisher) => {
						retainedPublisher = publisher;
					},
					setRetainedSummary: (provider) => {
						ingressSettled = provider.settled;
					},
					setIngressHandler: (selectedTopic, live, retained) => {
						topic = selectedTopic;
						ingress = live;
						retainedIngress = retained;
					},
				};
			},
		};
		const envelope = (row: DurableIssuanceOutboxRecord, sender: number) =>
			Message.create({
				objectId: required(topic),
				sender: required(roster[sender]).peerId,
				type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
				data: V3Envelope.encode({
					canonicalPreimage: row.commit.envelope.canonicalPreimageBytes,
					signature: row.commit.envelope.signature,
				}).finish(),
			});
		/**
		 * Hands signed rows of another peer to this peer's gossip ingress, in order, and returns
		 * at once (nothing waits for admission).
		 * @param rows - Signed rows of the sender.
		 * @param sender - The sender's index.
		 */
		const inject = (rows: readonly DurableIssuanceOutboxRecord[], sender: number): void => {
			for (const row of rows) required(ingress)(envelope(row, sender));
		};
		/**
		 * Hands signed rows of another peer to this peer's retained ingress (a history reply), in
		 * order, and returns at once.
		 * @param rows - Signed rows of the sender.
		 * @param sender - The sender's index.
		 */
		const injectRetained = (rows: readonly DurableIssuanceOutboxRecord[], sender: number): void => {
			for (const row of rows) {
				const message = envelope(row, sender);
				retainedMessages.add(message);
				required(retainedIngress)(message);
			}
		};
		const room = await createV3RoomSession(input);
		rooms.add(room);
		resolveSession(room);
		await waitForV3RoomStartupForDiagnostics(room);
		if (index === 0) creatorRoom = room;
		// Decision B (sync before sending): a reopened Writer signs nothing until it is current. The
		// pages' successor delivery hands it the creator's statement on bind; this fixture does it.
		else if (openOptions.reopen === true && creatorRoom !== undefined && rooms.has(creatorRoom)) {
			const statement = creatorRoom.currencyStatement?.();
			if (statement !== undefined) await room.confirmCurrent?.(statement);
		}
		/**
		 * Delivers signed rows of another peer and waits until the last one is accepted.
		 * @param rows - Signed rows of the sender, in issue order.
		 * @param sender - The sender's index.
		 */
		const receive = async (rows: readonly DurableIssuanceOutboxRecord[], sender: number) => {
			const finalDigest = hex(required(rows.at(-1)).commit.envelope.digest);
			if (accepted.has(finalDigest)) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const joined = new Promise<void>((resolve, reject) => {
				acknowledged.set(finalDigest, resolve);
				timer = setTimeout(() => reject(new TypeError("TRACK_X_HOLD_ADMISSION_TIMEOUT")), 60_000);
			});
			try {
				inject(rows, sender);
				await joined;
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				acknowledged.delete(finalDigest);
			}
		};
		/**
		 * Hands a message another peer's room sent (for example, a retained republication caught at
		 * that peer's network node) to this peer's ingress, as the genuine transport would.
		 * @param message - The message.
		 * @param retained - Whether it arrives as retained history rather than gossip.
		 */
		const deliver = (message: Message, retained = false): void => {
			if (!retained) {
				required(ingress)(message);
				return;
			}
			retainedMessages.add(message);
			required(retainedIngress)(message);
		};
		/**
		 * Runs this peer's room's retained-history republication (what a history request triggers).
		 * @param targetPeerId - The requesting peer, or none for a gossip republication.
		 * @returns When the republication has been sent.
		 */
		const republish = (targetPeerId?: string): Promise<void> => required(retainedPublisher)(targetPeerId);
		return {
			index,
			name,
			room,
			floor: original,
			networkNode,
			accepted,
			inject,
			injectRetained,
			ingressSettled: () => required(ingressSettled)(),
			receive,
			deliver,
			republish,
		};
	};
	const stop = async (opened: Awaited<ReturnType<typeof open>>) => {
		await opened.room.close();
		rooms.delete(opened.room);
		await opened.floor.close();
		heads.delete(opened.floor);
	};
	const openIssuance = (index: number) => {
		const readHost =
			storageLayout === "room-database"
				? createNodeV3RoomStorageHost({ directory, initialization: () => "reopen", storageLayout })
				: storageHost;
		return openIssuanceForRead(readHost, directory, `peer-${index}`, storageLayout);
	};
	const publishedAfter = async (index: number, after: number | null, scopeObjectId = objectId) => {
		const store = await openIssuance(index);
		try {
			const author = required(identities[index]).author;
			return await store.readOutboxPage({
				scope: { objectId: scopeObjectId, author },
				afterKey: after === null ? null : [scopeObjectId, author, after],
				limit: 128,
			});
		} finally {
			await store.close();
		}
	};
	return {
		directory,
		identities,
		roster,
		application,
		objectId,
		invite,
		material,
		host: { storageHost },
		openIssuance,
		open,
		stop,
		publishedAfter,
	};
}

export type ReadinessHoldRoom = Awaited<ReturnType<typeof readinessHoldRoom>>;
export type ReadinessHoldPeer = Awaited<ReturnType<ReadinessHoldRoom["open"]>>;
