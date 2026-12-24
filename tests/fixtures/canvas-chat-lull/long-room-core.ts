/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test fixture: transparent inference keeps the native capability signatures. */
/* eslint-disable @typescript-eslint/require-await -- Every RoleEndpoint method is async so the browser proxy and the in-process endpoint share one contract. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { createBrowserAheDurableStore } from "@ts-drp/storage-browser";
import { createBrowserDurableIssuanceStore } from "@ts-drp/storage-browser/issuance";
import { createBrowserDurableLiveJournalStore } from "@ts-drp/storage-browser/live-journal";
import { createBrowserRoomHeadAuthority } from "@ts-drp/storage-browser/room-head";
import { openBrowserSealEvidenceStore } from "@ts-drp/storage-browser/seal-evidence";
import { openBrowserSealSigningStore } from "@ts-drp/storage-browser/seal-signing";
import { openBrowserSealVoteStore } from "@ts-drp/storage-browser/seal-vote";
import { createBrowserSnapshotQuarantineStore } from "@ts-drp/storage-browser/snapshot-transfer";
import { type DRPNetworkNode, Message, MessageType, V3Envelope } from "@ts-drp/types";

import {
	type AppKind,
	type BoundMode,
	fromBase64,
	type HostKind,
	type LongRoomOptions,
	type ObservedEvent,
	type RoleEndpoint,
	type SealRace,
	type StoreCensus,
	toBase64,
	type WireOffer,
	type WireRow,
} from "./long-room-driver.js";
import { CANVAS_GENESIS_PROFILE } from "../../../examples/canvas/src/profile.js";
import catalogMaterial from "../../../examples/chat/src/chat-catalog-material.json";
import { openShippingChatCatalogs } from "../../../examples/chat/src/chat-catalogs.js";
import { CHAT_GENESIS_PROFILE } from "../../../examples/chat/src/profile.js";
import {
	createShippingChatGenesisStateBytes,
	createShippingV3ChatApplication,
} from "../../../examples/chat/src/v3-chat-application.js";
import {
	createShippingChatSharesGenesisStateBytes,
	SHIPPING_CHAT_RETAINED_BYTES_V7,
} from "../../../examples/chat/src/v3-chat-shares.js";
import {
	createBrowserV3RoomDatabaseStorageHost,
	createV3RoomCreatorInviteMaterial,
	createV3RoomSession,
	waitForV3RoomStartupForDiagnostics,
} from "../../../examples/v3-room/src/index.js";
import { toCanvasWireOperation } from "../../../packages/blueprints/src/v3-canvas.js";
import { createRecoverableFinalitySigner } from "../../../packages/keychain/src/finality.js";
import { createV3CanvasApplication } from "../../../packages/node/src/applications/canvas.js";
import { readCreatorSuccessorExport } from "../../../packages/node/src/creator-adoption.js";
import { parseStorageObjectId } from "../../../packages/storage/src/index.js";
import { ScriptedSnapshotChunkPort } from "../phase-4c-v3/snapshot-pull-transport.js";

// Track Q (Canvas and Chat creator lull): one role of a long room as a `RoleEndpoint`
// (long-room-driver.ts drives two of them). Adapted from Track M's measurement harness
// (tests/fixtures/track-m-apps/long-room-core.ts on Track M's branch, da3704ac) without its
// retention host. Platform-neutral: under vitest both roles live in one process
// (node-long-room.ts: the Node SQLite host, or the browser hosts on fake-indexeddb); in a
// browser each role is one page on its own origin (browser/). Observation only: the census
// and the export read open their own handles (or their own IndexedDB connection) and never
// reach into a node or owner object. Nothing here is a bound or a grant.

interface Closable {
	close(): Promise<void>;
}
type Floor = Parameters<typeof createV3RoomSession>[0]["roomHeadAuthority"] & Closable;

/** Where one role's host, floor and owners come from; the platform wrapper supplies it. */
export interface RoleEnvironment {
	readonly host: LongRoomHost;
	/** Unique per run and identical for both roles: the object id derives from it. */
	readonly unique: string;
	openFloor(name: string): Floor | Promise<Floor>;
	readonly track: Readonly<{ rooms: Set<Closable>; heads: Set<Closable>; ports: Set<SnapshotChunkProtocolPort> }>;
	/** This role's observer events. */
	readonly events?: Readonly<Record<string, unknown>>[];
	/** Calls `listener` synchronously with each of this role's observer events until unsubscribed. */
	subscribe?(listener: (event: Readonly<Record<string, unknown>>) => void): () => void;
	/** Recipient: carries one material request to the creator's `dispatch`. */
	relay?(request: string): Promise<string[]>;
	/** Creator: the live archive the shipped Chat page opens; omitted, the room keeps none. */
	openCreatorArchive?: Parameters<typeof createV3RoomSession>[0]["openCreatorArchive"];
	/** Chat: the text of one of this role's messages (default: a short label). */
	chatText?(role: number, epoch: number, ordinal: number): string;
	/**
	 * `false` opens the session without its scheduled lull (the driver calls every lull itself);
	 * omitted, the session takes the SDK default (on, since the owner's decision of 2026-11-22).
	 */
	readonly scheduledLull?: false;
	/**
	 * The transport also offers the single retained request (`requestMissingRetainedHistory`), as the
	 * shipped RoomNetwork does; both request kinds are counted by `retainedRequests()`. Without it the
	 * transport keeps only the scheduled `requestRetainedHistory` (counted too).
	 */
	readonly singleRetainedRequest?: boolean;
}

export interface LongRoomHost {
	readonly storageHost: unknown;
	/** Separate handles for the delivery's reads (never the room's own owners). */
	readonly observe: Readonly<{
		openIssuance(name: string): ReturnType<typeof createBrowserDurableIssuanceStore>;
		openAhe(name: string): ReturnType<typeof createBrowserAheDurableStore>;
		openSnapshots(name: string): ReturnType<typeof createBrowserSnapshotQuarantineStore>;
	}>;
	census(name: string): Promise<StoreCensus>;
}

export const hex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export function required<Value>(value: Value | null | undefined): Value {
	if (value === undefined || value === null) throw new TypeError("CANVAS_CHAT_LULL_REQUIRED_FIXTURE_VALUE");
	return value;
}

// ---------------------------------------------------------------------------------------
// IndexedDB census and browser hosts (fake-indexeddb under vitest, the engine in a browser).

function payloadBytes(value: unknown): number {
	if (value instanceof Uint8Array) return value.byteLength;
	if (value instanceof ArrayBuffer) return value.byteLength;
	if (typeof value === "string") return value.length;
	if (typeof value === "number" || typeof value === "bigint") return 8;
	if (typeof value === "boolean") return 1;
	if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + payloadBytes(item), 0);
	if (value !== null && typeof value === "object")
		return Object.values(value).reduce((sum: number, item) => sum + payloadBytes(item), 0);
	return 0;
}

/** Rows and value payload bytes of every object store of one database (its own connection). */
export async function databaseCensus(database: string): Promise<StoreCensus> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(database);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	try {
		const names = [...db.objectStoreNames];
		const out: Record<string, readonly [number, number]> = {};
		if (names.length === 0) return out;
		const tx = db.transaction(names, "readonly");
		await Promise.all(
			names.map(
				(store) =>
					new Promise<void>((resolve, reject) => {
						const values = tx.objectStore(store).getAll();
						values.onsuccess = () => {
							const rows = values.result as unknown[];
							out[store] = [rows.length, rows.reduce((sum: number, row) => sum + payloadBytes(row), 0)];
							resolve();
						};
						values.onerror = () => reject(values.error);
					})
			)
		);
		return Object.freeze(out);
	} finally {
		db.close();
	}
}

/** Every database of one role on the six-database host, by database suffix. */
async function prefixCensus(prefix: string): Promise<StoreCensus> {
	const out: Record<string, readonly [number, number]> = {};
	const databases = (await indexedDB.databases()).flatMap(({ name }) =>
		name !== undefined && (name === prefix || name.startsWith(`${prefix}-`)) ? [name] : []
	);
	for (const database of databases.sort())
		for (const [store, value] of Object.entries(await databaseCensus(database)))
			out[`${database.slice(prefix.length) || "main"}:${store}`] = value;
	return Object.freeze(out);
}

/**
 * A browser host whose database names carry this run's prefix: "browser" = the default
 * six-database host (examples/v3-room's owner factories); "room" = the room-database host
 * (`createBrowserV3RoomDatabaseStorageHost`).
 * @param kind - The browser host kind.
 * @param unique - Unique per run.
 * @returns The host, its observation handles and its census.
 */
export function browserHostFor(kind: Exclude<HostKind, "node">, unique: string): LongRoomHost {
	const prefix = `ccl-${kind === "browser" ? "b" : "r"}-${hex(hashDomain("canvas-chat-lull-host/v1", new TextEncoder().encode(unique))).slice(0, 16)}`;
	const name = (value: string) => `${prefix}-${value}`;
	if (kind === "browser") {
		const storageHost = Object.freeze({
			openAhe: (value: string) => createBrowserAheDurableStore({ databaseName: name(value) }),
			openIssuance: (value: string) => createBrowserDurableIssuanceStore({ primaryDatabaseName: name(value) }),
			openJournal: (value: string) => createBrowserDurableLiveJournalStore({ primaryDatabaseName: name(value) }),
			openSnapshots: (value: string) => createBrowserSnapshotQuarantineStore({ primaryDatabaseName: name(value) }),
			openSealVote: (value: string) => openBrowserSealVoteStore({ databaseName: name(value) }),
			openSealEvidence: (value: string) => openBrowserSealEvidenceStore({ databaseName: name(value) }),
			openCreatorSigningStores: (value: string) => openBrowserSealSigningStore({ databaseName: name(value) }),
			openRoomHead: (
				value: string,
				initialization: Parameters<typeof createBrowserRoomHeadAuthority>[0]["initialization"]
			) => createBrowserRoomHeadAuthority({ databaseName: name(value), initialization }),
		});
		return Object.freeze({ storageHost, observe: storageHost, census: (value: string) => prefixCensus(name(value)) });
	}
	const base = createBrowserV3RoomDatabaseStorageHost();
	const openCreatorSigningStores = base.openCreatorSigningStores;
	const openRoomRetirement = base.openRoomRetirement;
	const storageHost = Object.freeze({
		openAhe: (value: string) => base.openAhe(name(value)),
		openIssuance: (value: string) => base.openIssuance(name(value)),
		openJournal: (value: string) => base.openJournal(name(value)),
		openSnapshots: (value: string) => base.openSnapshots(name(value)),
		openSealVote: (value: string) => base.openSealVote(name(value)),
		openSealEvidence: (value: string) => base.openSealEvidence(name(value)),
		...(openCreatorSigningStores === undefined
			? {}
			: { openCreatorSigningStores: (value: string) => openCreatorSigningStores(name(value)) }),
		openRoomHead: (value: string, initialization: Parameters<typeof base.openRoomHead>[1]) =>
			base.openRoomHead(name(value), initialization),
		...(openRoomRetirement === undefined
			? {}
			: { openRoomRetirement: (value: string) => openRoomRetirement(name(value)) }),
	});
	return Object.freeze({
		storageHost,
		observe: storageHost as unknown as LongRoomHost["observe"],
		census: (value: string) => databaseCensus(name(value)),
	});
}

// ---------------------------------------------------------------------------------------
// Applications.

const PARAMETERS = Object.freeze({
	maxDependencies: 16,
	maxEpochBytes: 8_388_608,
	maxEpochVertices: 8192,
	maxPendingBytes: 16_777_216,
	maxPendingEntries: 4096,
	maxSnapshotBytes: 268_435_456,
	snapshotChunkBytes: 131_072,
});
/** The examples/canvas composition's size. */
export const CANVAS_SIDE = 10;

export function chatCatalog() {
	const bytes = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
	return openTrustedBlueprintCatalogBytes({
		catalogBytes: bytes(catalogMaterial.catalogBytes),
		assets: Object.fromEntries(
			Object.entries(catalogMaterial.assets as Record<string, string>).map(([file, value]) => [file, bytes(value)])
		),
	});
}

/** "absent" removes only the resource bound reader; every other field is the product's. */
function withBound<Application extends object>(application: Application, bound: BoundMode): Application {
	if (bound === "shipped") return application;
	const { readOrdinaryApplicationResourceBound: _removed, ...rest } = application as Application & {
		readOrdinaryApplicationResourceBound?: unknown;
	};
	return Object.freeze(rest) as Application;
}

async function applicationFor(
	app: AppKind,
	exactCanonicalLatchedAclBytes: Uint8Array,
	bound: BoundMode,
	chatFormat: LongRoomOptions["chatFormat"]
) {
	if (app === "canvas") {
		const canvas = createV3CanvasApplication(CANVAS_SIDE, CANVAS_SIDE);
		const genesis = required(canvas.migration).canonicalStateBytes(
			canvas.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] })
		);
		return { application: withBound(canvas, bound), genesis, admission: undefined, catalog: canvas.catalog };
	}
	const catalog = chatFormat === "v7" ? openShippingChatCatalogs().v7.catalog : chatCatalog();
	const blueprintDigest = required(catalog.blueprintDigests[0]);
	const chat = await createShippingV3ChatApplication({
		catalog,
		blueprintDigest,
		exactCanonicalGenesisLatchedAclBytes: exactCanonicalLatchedAclBytes,
	});
	return {
		application: withBound(chat, bound),
		genesis:
			chatFormat === "v7"
				? createShippingChatSharesGenesisStateBytes({ version: 7, exactCanonicalLatchedAclBytes })
				: createShippingChatGenesisStateBytes({ exactCanonicalLatchedAclBytes }),
		admission: chat.createOperationAdmissionPolicy,
		catalog,
	};
}

function operationFor(
	app: AppKind,
	role: number,
	epoch: number,
	ordinal: number,
	chatText: RoleEnvironment["chatText"]
): Readonly<Record<string, unknown>> {
	if (app === "canvas")
		return toCanvasWireOperation(
			{ action: "paint", offset: [(epoch + ordinal) % CANVAS_SIDE, role], rgb: [1 + role, 2 + (ordinal % 200), 3] },
			`paint-${role}-${epoch}-${ordinal}`
		);
	return Object.freeze({
		action: "message",
		clientOperationId: `m-${role}-${epoch}-${ordinal}`,
		displayTimeMs: 1_791_662_400_000 + epoch * 1000 + ordinal * 10 + role,
		text: chatText?.(role, epoch, ordinal) ?? `e${epoch} o${ordinal}`,
	});
}

/** The network node surface the room touches here (tests/fixtures/phase-4b-v3 `fakeNetwork`, without call recording). */
function loopbackNetwork(peerId: string): DRPNetworkNode {
	const topics = new Set<string>();
	return {
		peerId,
		membershipVerifier: undefined,
		start: () => Promise.resolve(),
		stop: () => Promise.resolve(),
		restart: () => Promise.resolve(),
		isDialable: () => Promise.resolve(true),
		changeTopicScoreParams: () => undefined,
		removeTopicScoreParams: () => undefined,
		subscribe: (topic: string) => topics.add(topic),
		unsubscribe: (topic: string) => topics.delete(topic),
		connectToBootstraps: () => Promise.resolve(),
		connect: () => Promise.resolve(),
		disconnect: () => Promise.resolve(),
		getPeerMultiaddrs: () => Promise.resolve([]),
		getBootstrapNodes: () => [],
		getSubscribedTopics: () => [...topics],
		getMultiaddrs: () => ["/ip4/127.0.0.1/tcp/1"],
		getAllPeers: () => [],
		getGroupPeers: () => [],
		broadcastMessage: () => Promise.resolve(),
		publishMessage: () => Promise.resolve(true),
		sendMessage: () => Promise.resolve(),
		sendMessageToRandomPeer: () => Promise.resolve(),
		sendGroupMessage: () => Promise.resolve(),
		subscribeToMessageQueue: () => undefined,
		onGroupPeerChange: () => () => undefined,
		gossipTopicFor: () => undefined,
	} as unknown as DRPNetworkNode;
}

/** The operation action and dependency digests a signed preimage carries (observation only; the room authenticates). */
function preimageFacts(preimage: Uint8Array): Readonly<{ action: string; dependencies: string[] }> {
	try {
		const vertex = decodeCanonical(preimage) as Readonly<Record<string, unknown>>;
		const operation = vertex.operation as Readonly<Record<string, unknown>> | null | undefined;
		const dependencies = Array.isArray(vertex.dependencies) ? (vertex.dependencies as unknown[]) : [];
		return {
			action: typeof operation?.action === "string" ? operation.action : "unknown",
			dependencies: dependencies.map((value) => (value instanceof Uint8Array ? hex(value) : String(value))),
		};
	} catch {
		return { action: "undecodable", dependencies: [] };
	}
}

// ---------------------------------------------------------------------------------------
// One role.

const OFFER_FIELDS = [
	"exactCanonicalCutValueBytes",
	"exactCanonicalCommitQcBytes",
	"exactCanonicalTrustStateRecordBytes",
	"exactCanonicalSnapshotManifestBytes",
] as const;

/**
 * Opens one role of the long room (0 = creator, 1 = recipient) as an endpoint. Both roles
 * derive the same object, ACL, application and creator invite from `options` and
 * `env.unique` (the invite signature is deterministic Ed25519), so a reopen with the same
 * `unique` opens the same room from its persisted stores.
 * @param options - The room.
 * @param index - 0 for the creator, 1 for the recipient.
 * @param env - The role's host, floor, owner tracking, events and (recipient) material relay.
 * @returns The endpoint.
 */
export async function openRole(options: LongRoomOptions, index: 0 | 1, env: RoleEnvironment): Promise<RoleEndpoint> {
	const { host, track } = env;
	const seedBase = options.app === "canvas" ? 0x61 : 0x71;
	const identities = [0, 1].map((offset) => {
		const seed = new Uint8Array(32).fill(seedBase + offset);
		return { seed, author: hex(ed25519.getPublicKey(seed)) };
	});
	const creator = required(identities[0]);
	const recipientIdentity = required(identities[1]);
	const identity = required(identities[index]);
	const peers = [`${options.app}-creator`, `${options.app}-recipient`] as const;
	const name = (["creator", "recipient"] as const)[index];
	const objectId = `creator:${hex(hashDomain("canvas-chat-lull-object/v1", new TextEncoder().encode(env.unique))).slice(0, 32)}`;
	const writerRecipient = options.recipient === "writer";
	const genesisProfile = options.app === "chat" ? CHAT_GENESIS_PROFILE : CANVAS_GENESIS_PROFILE;
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: [
			{ author: creator.author, finalityKey: creator.author, groups: ["admin", "finality", "writer"] },
			...(writerRecipient ? [{ author: recipientIdentity.author, finalityKey: null, groups: ["writer"] }] : []),
		].sort((left, right) => left.author.localeCompare(right.author)),
		objectId,
		permissionless: false,
		// The latched-ACL version the app's own exported profile requires.
		version: genesisProfile.latchedAclVersion,
	});
	const selected = await applicationFor(options.app, exactCanonicalLatchedAclBytes, options.bound, options.chatFormat);
	const application = selected.application;
	const signers = [{ publicKey: creator.author, signerId: "creator" }];
	const invite = await createV3RoomCreatorInviteMaterial({
		blueprintDigest: required(application.catalog.blueprintDigests[0]),
		exactCanonicalApplicationStateBytes: selected.genesis,
		exactCanonicalLatchedAclBytes,
		exactCanonicalParametersCarrierBytes: encodeCanonical(
			options.app === "chat" && options.chatFormat === "v7"
				? { ...PARAMETERS, maxApplicationStateBytes: SHIPPING_CHAT_RETAINED_BYTES_V7 }
				: PARAMETERS
		),
		exactCanonicalProfileBytes: encodeCanonical({
			cryptoSuiteId: "ed25519-sha256-v3",
			// Each app's own exported genesis profile (examples/<app>/src/profile.ts), so this room
			// signs what the shipped page signs.
			profileId: genesisProfile.profileId,
			quorum: 1,
			signers,
		}),
		exactCanonicalSignerSetBytes: encodeCanonical(signers),
		objectId,
		signGenesisAnchorDigest: (digest) => Promise.resolve(ed25519.sign(digest, creator.seed)),
	});

	const floor = await env.openFloor(name);
	track.heads.add(floor);
	let ingress: ((message: Message) => void) | undefined;
	let topic: string | undefined;
	// Observation only: how often the room asked its transport for retained history, by kind.
	const retainedRequests = { scheduled: 0, single: 0 };
	const accepted = new Set<string>();
	const acceptedOrder: string[] = [];
	// Observation only: each accepted vertex's acceptance time (performance.now()).
	const acceptedAt = new Map<string, number>();
	const acknowledged = new Map<string, () => void>();
	const networkNode = loopbackNetwork(peers[index]);
	const receiveOnly = index === 1 && !writerRecipient;
	const input = {
		application,
		storageHost: host.storageHost,
		author: identity.author,
		...(receiveOnly ? { receiveOnly: true as const } : {}),
		...(index === 0
			? {
					creatorFinalitySigner: (await createRecoverableFinalitySigner({ seed: creator.seed })).signer,
					...(env.openCreatorArchive === undefined ? {} : { openCreatorArchive: env.openCreatorArchive }),
				}
			: {}),
		...(selected.admission === undefined ? {} : { createOperationAdmissionPolicy: selected.admission }),
		creatorInvite: invite,
		databaseName: name,
		issuanceDatabaseName: name,
		migrationDatabaseNamespace: name,
		initialLogicalTime: 3,
		objectId,
		...(env.scheduledLull === false ? { recoveryPoolScheduledLull: false } : {}),
		publicKeyBytes: ed25519.getPublicKey(identity.seed),
		roomHeadAuthority: floor,
		signRegisteredVertexDigest: (digest: Uint8Array) => Promise.resolve(ed25519.sign(digest, identity.seed)),
		onProjection: () => undefined,
		onAcceptedVertex: (vertex: Readonly<{ digest: Uint8Array }>) => {
			const digest = hex(vertex.digest);
			if (!accepted.has(digest)) {
				acceptedOrder.push(digest);
				acceptedAt.set(digest, performance.now());
			}
			accepted.add(digest);
			acknowledged.get(digest)?.();
		},
		openTransport: () => {
			Reflect.set(networkNode, "gossipTopicFor", (message: Message) => message.objectId);
			return {
				networkNode,
				close: () => undefined,
				openEphemeral: () => {
					throw new TypeError("CANVAS_CHAT_LULL_EPHEMERAL_UNUSED");
				},
				requestRetainedHistory: () => {
					retainedRequests.scheduled++;
				},
				...(env.singleRetainedRequest === true
					? {
							requestMissingRetainedHistory: () => {
								retainedRequests.single++;
							},
						}
					: {}),
				setRetainedPublisher: () => undefined,
				setIngressHandler: (selectedTopic: string, handler: (message: Message) => void) => {
					topic = selectedTopic;
					ingress = handler;
				},
			};
		},
	};
	const room = await createV3RoomSession(input as unknown as Parameters<typeof createV3RoomSession>[0]);
	track.rooms.add(room);
	await waitForV3RoomStartupForDiagnostics(room);

	// The creator's genuine successor export over scripted native bytes; it grants nothing.
	const exported = async () => {
		const object = parseStorageObjectId(objectId);
		if (!object.ok) throw new TypeError("CANVAS_CHAT_LULL_INVALID_OBJECT");
		const store = await host.observe.openAhe("creator--ahe");
		const snapshotStore = await host.observe.openSnapshots("creator");
		try {
			const value = await readCreatorSuccessorExport({
				store,
				snapshotStore,
				catalog: application.catalog,
				objectId: object.value,
				pinnedGenesisAnchorDigest: invite.pinnedGenesisAnchorDigest,
				exactCanonicalGenesisAnchorPreimageBytes: invite.exactCanonicalGenesisAnchorPreimageBytes,
				detachedGenesisSignature: invite.detachedGenesisSignature,
			});
			const scope = await snapshotStore.openScope(value.declaration);
			const read = scope.verificationQuarantine.open(new AbortController().signal);
			const chunks: Uint8Array[] = [];
			try {
				for (const descriptor of value.declaration.chunks) chunks.push(required(await read.read(descriptor)));
			} finally {
				await read.discard();
				await scope.release();
			}
			return { ...value, chunks };
		} finally {
			await snapshotStore.close();
			await store.close();
		}
	};
	let scripted: ScriptedSnapshotChunkPort | undefined;
	let drained = 0;
	// Hands the other peer's authenticated signed rows to this room's ingress synchronously, in
	// order; the returned promise joins the application acceptance of the last row.
	const deliver = (rows: readonly WireRow[]): Promise<number> => {
		const finalDigest = required(rows.at(-1)).digest;
		const started = performance.now();
		if (accepted.has(finalDigest)) return Promise.resolve(performance.now() - started);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const joined = new Promise<void>((resolve, reject) => {
			acknowledged.set(finalDigest, resolve);
			timer = setTimeout(() => reject(new TypeError("CANVAS_CHAT_LULL_REMOTE_ADMISSION_TIMEOUT")), 300_000);
		});
		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			acknowledged.delete(finalDigest);
		};
		try {
			for (const row of rows)
				required(ingress)(
					Message.create({
						objectId: required(topic),
						sender: peers[1 - index],
						type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
						data: V3Envelope.encode({
							canonicalPreimage: fromBase64(row.preimage),
							signature: fromBase64(row.signature),
						}).finish(),
					})
				);
		} catch (error) {
			cleanup();
			return Promise.reject(error);
		}
		return joined.then(
			() => {
				cleanup();
				return performance.now() - started;
			},
			(error: unknown) => {
				cleanup();
				throw error;
			}
		);
	};
	const kindOf = (result: unknown) => {
		const value = result as { kind: string; reason?: string };
		return value.reason === undefined ? value.kind : `${value.kind}:${value.reason}`;
	};

	return Object.freeze({
		issue: async (epoch: number, ordinal: number) => {
			const started = performance.now();
			await room.issue(operationFor(options.app, index, epoch, ordinal, env.chatText));
			return performance.now() - started;
		},
		// Every published own row above `after`, in issue order (observation handle).
		published: async (after: number | null) => {
			const store = await host.observe.openIssuance(name);
			try {
				const out: WireRow[] = [];
				let cursor = after;
				for (;;) {
					const rows = await store.readOutboxPage({
						scope: { objectId, author: identity.author },
						afterKey: cursor === null ? null : [objectId, identity.author, cursor],
						limit: 128,
					});
					for (const row of rows)
						out.push({
							preimage: toBase64(row.commit.envelope.canonicalPreimageBytes),
							signature: toBase64(row.commit.envelope.signature),
							digest: hex(row.commit.envelope.digest),
							authorSequence: row.commit.authorSequence,
							...preimageFacts(row.commit.envelope.canonicalPreimageBytes),
						});
					const last = rows.at(-1);
					if (rows.length < 128 || last === undefined) return out;
					cursor = last.commit.authorSequence;
				}
			} finally {
				await store.close();
			}
		},
		// Delivers authenticated signed rows of the other peer in issue order; the final row is
		// an ordinary move whose application acceptance joins the delivery.
		receive: (rows: readonly WireRow[]) => deliver(rows),
		state: async () => hex(required(application.migration).canonicalStateBytes(room.projection() as never)),
		seal: async (epoch: number) => {
			const started = performance.now();
			const sealed = await room.sealEpoch();
			const ms = performance.now() - started;
			if (!sealed.ok || sealed.epoch !== epoch)
				throw new TypeError(`CANVAS_CHAT_LULL_SEAL_REFUSED ${JSON.stringify(sealed)}`);
			return ms;
		},
		adopt: async () => {
			const started = performance.now();
			await room.adoptCreatorSuccessor();
			return performance.now() - started;
		},
		// The creator room's own material host serves the export.
		exportOffer: async () => {
			const started = performance.now();
			const value = await exported();
			const port = new ScriptedSnapshotChunkPort(
				{ declaration: value.declaration, chunks: value.chunks } as ConstructorParameters<
					typeof ScriptedSnapshotChunkPort
				>[0],
				new Map([[peers[1], "honest"]]),
				peers[0]
			);
			Reflect.set(networkNode, "createSnapshotChunkProtocolHost", () => port);
			const offer = await room.exportCreatorSuccessor();
			const ms = performance.now() - started;
			track.ports.add(port);
			scripted = port;
			return { offer: Object.fromEntries(OFFER_FIELDS.map((field) => [field, toBase64(offer[field])])), ms };
		},
		dispatch: async (request: string) =>
			(await required(scripted).dispatch(peers[1], [fromBase64(request)])).map((frame) => toBase64(frame)),
		install: async (offer: WireOffer) => {
			const relay = required(env.relay);
			const port: SnapshotChunkProtocolPort = {
				localPeerId: peers[1],
				connectedPeers: () => [peers[0]],
				close: () => Promise.resolve(),
				serve: () => () => undefined,
				open: (peer) => {
					const frames: Uint8Array[] = [];
					let closed = false;
					return Promise.resolve({
						peerId: peer,
						abort: () => {
							closed = true;
						},
						close: () => {
							closed = true;
							return Promise.resolve();
						},
						read: (maximum, readOptions) =>
							Promise.resolve().then(() => {
								readOptions.signal.throwIfAborted();
								if (closed) throw new TypeError("CANVAS_CHAT_LULL_STREAM_CLOSED");
								const frame = required(frames.shift());
								if (frame.byteLength > maximum) throw new TypeError("CANVAS_CHAT_LULL_MATERIAL_FRAME_LIMIT");
								return frame;
							}),
						write: async (bytes, writeOptions) => {
							writeOptions.signal.throwIfAborted();
							if (closed) throw new TypeError("CANVAS_CHAT_LULL_STREAM_CLOSED");
							frames.push(...(await relay(toBase64(bytes))).map((frame) => fromBase64(frame)));
						},
					});
				},
			};
			track.ports.add(port);
			Reflect.set(networkNode, "createSnapshotChunkProtocolHost", () => port);
			const decoded = Object.fromEntries(OFFER_FIELDS.map((field) => [field, fromBase64(required(offer[field]))]));
			const started = performance.now();
			await room.installCreatorSuccessor({
				offer: decoded as unknown as Parameters<typeof room.installCreatorSuccessor>[0]["offer"],
				peers: [peers[0]],
			});
			return performance.now() - started;
		},
		authorityEpoch: async () => room.authority()?.epoch ?? null,
		currencyStatement: async () => room.currencyStatement?.() ?? null,
		confirmCurrent: async (statement: unknown) =>
			statement === null || room.confirmCurrent === undefined
				? "unsupported"
				: room.confirmCurrent(statement as Parameters<NonNullable<typeof room.confirmCurrent>>[0]),
		lull: async () => {
			const started = performance.now();
			const result = await room.maintainRecoveryPool();
			return { ms: performance.now() - started, kind: kindOf(result) };
		},
		// The creator's lull with moves arriving while it runs (G23). Once the lull's own
		// retirement selection is observed (so its boundary has entered and admission is
		// frozen), the other peer's rows go to this room's ingress and one local move is
		// issued; both are joined. Without a selection (a lull with nothing to retire) they
		// arrive when the lull settles.
		lullWithIngress: async (rows: readonly WireRow[], epoch: number, ordinal: number) => {
			const mark = acceptedOrder.length;
			let settledAt: number | undefined;
			let unsubscribe = (): void => undefined;
			const entered = new Promise<boolean>((resolve) => {
				unsubscribe =
					env.subscribe?.((event) => {
						if (event.kind === "closed-retirement-selection") resolve(true);
					}) ?? unsubscribe;
			});
			const cpu = (): number | null => {
				if (typeof process === "undefined" || typeof process.cpuUsage !== "function") return null;
				const usage = process.cpuUsage();
				return (usage.user + usage.system) / 1000;
			};
			const cpuStarted = cpu();
			const started = performance.now();
			const lull = room.maintainRecoveryPool().then((result) => {
				settledAt = performance.now();
				return result;
			});
			const selected = await Promise.race([entered, lull.then(() => false)]);
			unsubscribe();
			// Observation only: a later delivery within the lull (`lullDeliveryDelaysMs`).
			const delays = options.lullDeliveryDelaysMs ?? [];
			const deliveryDelayMs = delays.length === 0 ? undefined : (delays[epoch % delays.length] ?? 0);
			if (deliveryDelayMs !== undefined && deliveryDelayMs > 0 && settledAt === undefined) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					new Promise<void>((resolve) => (timer = setTimeout(resolve, deliveryDelayMs))),
					lull.then(
						() => undefined,
						() => undefined
					),
				]);
				if (timer !== undefined) clearTimeout(timer);
			}
			const pendingAtDelivery = settledAt === undefined;
			const deliveredAt = performance.now();
			// Decision row 118: the lull's maintenance step boundaries ("recovery-pool-lull-step" of a
			// pass or the ledger decision; not the readiness capture, which runs in the last step's
			// slot) that started between the delivery and the last delivered row's admission.
			const events = env.events ?? [];
			const deliveredIndex = events.length;
			const steps = (from: number, to: number): number =>
				events.slice(from, to).filter((event) => event.kind === "recovery-pool-lull-step" && event.step !== "capture")
					.length;
			let settledIndex: number | undefined;
			void lull.then(
				() => (settledIndex = events.length),
				() => (settledIndex = events.length)
			);
			const remote =
				rows.length === 0
					? undefined
					: deliver(rows).then((ms) => ({
							ms,
							settledAfterLull: settledAt === undefined ? false : performance.now() >= settledAt,
							stepsBeforeAdmission: steps(deliveredIndex, events.length),
						}));
			// The creator's own move: with the delivery (a step in flight), or once the delivered rows were
			// admitted (`lullLocalAfter: "remote"`). Its step boundaries count from its own issue.
			let localIssuedDuringLull = settledAt === undefined;
			const issueLocal = async () => {
				localIssuedDuringLull = settledAt === undefined;
				const issuedIndex = events.length;
				const localStarted = performance.now();
				await room.issue(operationFor(options.app, index, epoch, ordinal, env.chatText));
				return {
					ms: performance.now() - localStarted,
					settledAt: performance.now(),
					issuedIndex,
					stepsBeforeAdmission: steps(issuedIndex, events.length),
				};
			};
			const local =
				options.lullLocalAfter === "remote" && remote !== undefined ? remote.then(issueLocal) : issueLocal();
			const [result, remoteResult, localResult] = await Promise.all([lull, remote, local]);
			const cpuSettled = cpu();
			const lullEnd = settledAt ?? performance.now();
			const lullStepsAfterDelivery = steps(deliveredIndex, settledIndex ?? events.length);
			return {
				lullStepsAfterDelivery,
				ms: lullEnd - started,
				kind: kindOf(result),
				selected,
				pendingAtDelivery,
				deliveredAfterMs: deliveredAt - started,
				localIssuedDuringLull,
				remote: remoteResult ?? null,
				local: {
					ms: localResult.ms,
					settledAfterLull: localResult.settledAt >= lullEnd,
					stepsBeforeAdmission: localResult.stepsBeforeAdmission,
					lullStepsAfterIssue: steps(localResult.issuedIndex, settledIndex ?? events.length),
				},
				accepted: acceptedOrder.slice(mark),
				acceptedAfterDeliveryMs: acceptedOrder
					.slice(mark)
					.map((digest) => (acceptedAt.get(digest) ?? Number.NaN) - deliveredAt),
				...(deliveryDelayMs === undefined ? {} : { deliveryDelayMs }),
				cpuMs: cpuStarted === null || cpuSettled === null ? null : cpuSettled - cpuStarted,
			};
		},
		// A rollover that arrives mid-lull. The lull starts; inside its first retirement selection
		// (its boundary entered, a pass in flight) the seal of `epoch` is requested synchronously,
		// from the observer, and both are joined. Counted from this role's event list, between the
		// request and the lull's settlement (the seal waits behind the lull in the room's lifecycle
		// FIFO): the lull's boundaries that started then ("recovery-pool-lull-step") and those at
		// which the waiting close was already clean; then, until the seal returned, the close's own
		// retirement selections and inline turnovers.
		lullRacingSeal: async (epoch: number): Promise<SealRace> => {
			const events = env.events ?? [];
			const count = (
				from: number,
				to: number,
				kind: string,
				where: (event: Readonly<Record<string, unknown>>) => boolean = () => true
			) => events.slice(from, to).filter((event) => event.kind === kind && where(event)).length;
			// Assigned from the observer and the lull's settlement (casts keep them unnarrowed).
			let settledAt = undefined as number | undefined;
			let settledIndex = 0;
			let request = undefined as Readonly<{ index: number; at: number; pending: boolean }> | undefined;
			let sealed = undefined as ReturnType<typeof room.sealEpoch> | undefined;
			const requestSeal = (): void => {
				if (sealed !== undefined) return;
				request = { index: events.length, at: performance.now(), pending: settledAt === undefined };
				sealed = room.sealEpoch();
				sealed.catch(() => undefined);
			};
			const unsubscribe =
				env.subscribe?.((event) => {
					if (event.kind === "closed-retirement-selection") requestSeal();
				}) ?? ((): void => undefined);
			let result: unknown;
			try {
				result = await room.maintainRecoveryPool();
			} finally {
				settledAt = performance.now();
				settledIndex = events.length;
				unsubscribe();
			}
			const entered = sealed !== undefined;
			requestSeal();
			const closed = await required(sealed);
			const done = performance.now();
			const at = required(request);
			if (!closed.ok || closed.epoch !== epoch)
				throw new TypeError(`CANVAS_CHAT_LULL_SEAL_REFUSED ${JSON.stringify(closed)}`);
			const lullEnd = at.pending ? settledIndex : at.index;
			const step = "recovery-pool-lull-step";
			return {
				lull: kindOf(result),
				entered,
				pendingAtRequest: at.pending,
				selectionsAfterRequest: count(at.index, lullEnd, "closed-retirement-selection"),
				stepsAfterRequest: count(at.index, lullEnd, step),
				cleanStepsAfterRequest: count(at.index, lullEnd, step, (event) => event.closeClean === true),
				cleanStepKinds: events
					.slice(at.index, lullEnd)
					.filter((event) => event.kind === step && event.closeClean === true)
					.map((event) => String(event.step)),
				sealSelections: count(lullEnd, events.length, "closed-retirement-selection"),
				sealInlineTurnovers: count(lullEnd, events.length, "creator-close-inline-turnover"),
				waitedMs: at.pending ? Math.max(0, required(settledAt) - at.at) : 0,
				sealMs: done - at.at,
			};
		},
		accepted: async (from: number) => acceptedOrder.slice(from),
		retainedRequests: () => ({ ...retainedRequests }),
		// Pushes `copies` copies of each row into this room's gossip ingress in one synchronous burst and
		// does not wait for admission: past the plane's bounded input queue the copies are refused.
		inject: (rows: readonly WireRow[], copies: number) => {
			for (let copy = 0; copy < copies; copy++)
				for (const row of rows)
					required(ingress)(
						Message.create({
							objectId: required(topic),
							sender: peers[1 - index],
							type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
							data: V3Envelope.encode({
								canonicalPreimage: fromBase64(row.preimage),
								signature: fromBase64(row.signature),
							}).finish(),
						})
					);
		},
		census: () => host.census(name),
		drainEvents: async () => {
			const events = env.events ?? [];
			const out: ObservedEvent[] = events.slice(drained).map((event) => ({ kind: String(event.kind) }));
			drained = events.length;
			return out;
		},
		close: async () => {
			await room.close();
			track.rooms.delete(room);
			await floor.close();
			track.heads.delete(floor);
		},
	} satisfies RoleEndpoint);
}
