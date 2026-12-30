/**
 * The Chat room, without the page: one node's chat session (create or join, a joiner's reopen as a
 * Writer), its rollover policy and successor delivery, the device archive, sending, the admin's
 * membership changes and share updates, and the views the page renders. The main-thread page
 * (chat-main-thread.ts) and the room worker (chat-worker-app.ts) run this same module; only where it
 * runs differs. It touches no DOM.
 */
import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	createRoomPresence,
	createV3RoomCreatorInviteMaterial,
	createV3RoomRolloverPolicy,
	createV3RoomSession,
	openV3RoomSuccessorDelivery,
	prepareV3RoomPlayerDatabase,
	V3RoomBusy,
	type V3RoomCreatorInviteMaterial,
	type V3RoomHeadAuthority,
	v3RoomNoDirectConnectionNotice,
	V3RoomNotReachingHost,
	V3RoomReadOnly,
	type V3RoomRolloverHooks,
	type V3RoomRolloverPolicy,
	type V3RoomSession,
	type V3RoomSuccessorDelivery,
	V3RoomSuccessorUnavailable,
} from "@ts-drp/example-v3-room";
import type { DRPNode } from "@ts-drp/node";
import {
	type ArchiveSegmentTransport,
	authenticateV3RoomCreatorInvite,
	type VerifiedArchiveContentPage,
} from "@ts-drp/node/v3-room";
import { DRP_DISCOVERY_TOPIC } from "@ts-drp/types";

import {
	type ChatArchiveHistoryClient,
	chatArchiveMessageKey,
	type ChatHistoryPolicy,
	createChatArchiveHistoryClient,
	loadOlderChatPage,
	mergeChatArchiveWithLiveWindow,
	olderChatPageNotice,
	openChatCreatorArchive,
} from "./archive-history";
import { openShippingChatCatalogs, type ShippingChatCatalog } from "./chat-catalogs";
import { ChatKeys, type PrivacyAction } from "./chat-keys";
import { unsharedWriterHint } from "./chat-share-view";
import { CHAT_GENESIS_PROFILE } from "./profile";
import { shippingChatRefusalClearedByRollover, shippingChatRolloverBudget } from "./rollover";
import {
	captureShippingChatOperation,
	createShippingChatSharesGenesisStateBytes,
	createShippingV3ChatApplication,
	type ShippingChatApplication,
	type ShippingChatMessageOperation,
	type ShippingChatProjection,
	type ShippingChatShares,
	shippingChatShareUpdate,
} from "./v3-chat-application";
import {
	openBrowserShippingChatArchiveStore,
	openShippingChatLocalArchive,
	shippingChatArchiveDatabaseName,
	shippingChatHistory,
	type ShippingChatHistoryMessage,
	type ShippingChatLocalArchive,
} from "./v3-chat-archive";
import {
	chatShareTelemetry,
	type ChatShareTelemetry,
	SHIPPING_CHAT_RETAINED_BYTES_V7,
	type ShippingChatSharesStateVersion,
} from "./v3-chat-shares";

export type ChatHeadFactory = (
	context: Readonly<{
		author: string;
		creatorInvite: string | V3RoomCreatorInviteMaterial;
		objectId: string;
		operation: "create" | "join";
	}>
) => V3RoomHeadAuthority | Promise<V3RoomHeadAuthority>;
export type ChatSettlementApproval = NonNullable<
	Parameters<typeof createV3RoomSession<ShippingChatProjection>>[0]["approveSettlementSourceSelection"]
>;
export type ChatSuccessorPublisher = NonNullable<V3RoomRolloverHooks["publishSuccessor"]>;

/** What the application host lends the room (window globals and localStorage on the main thread, page hooks in a worker). */
export interface ChatRoomHost {
	/** The room-head authority factory (required to open). */
	roomHeadAuthorityForOpen(): ChatHeadFactory | undefined;
	approveSettlementSourceSelection(): ChatSettlementApproval | undefined;
	/**
	 * Test override of the creator's successor announcement. By default the room's successor delivery
	 * (examples/v3-room) announces each adopted offer to the room's members over the node and answers
	 * their requests (a joiner must follow a checkpoint before it can send); with this hook, the hook
	 * receives the offers instead and the room announces nothing.
	 */
	publishSuccessor(): ChatSuccessorPublisher | undefined;
	/**
	 * The per-device mark that this room's replica was reopened as a Writer (the page's localStorage).
	 * Display convenience only; a lost mark is recovered by trying the other acquisition.
	 */
	readWriterReplica(key: string): boolean | Promise<boolean>;
	markWriterReplica(key: string, writer: boolean): void | Promise<void>;
	/** Optional (Phase 7a): creator archive storage factory for live closed-epoch archival. */
	openCreatorArchive?():
		| Parameters<typeof createV3RoomSession<ShippingChatProjection>>[0]["openCreatorArchive"]
		| undefined;
	/** Optional: what the browser says this site uses and may use (default `navigator.storage.estimate()`). */
	storageEstimate?(): Promise<Readonly<{ usage?: number; quota?: number }>>;
	/** Optional (Phase 7a): pluggable archive mirror transport for on-demand cold-join paging. */
	archiveMirror?(): ArchiveSegmentTransport | undefined;
}

/** The chat as the page renders it. */
export interface ChatView extends ChatShareTelemetry {
	readonly roomId: string | undefined;
	readonly invite: string;
	/** This device's author ID. */
	readonly author: string;
	readonly observer: boolean;
	/** The shared window plus the messages only this device still keeps, in display order. */
	readonly epoch: number;
	readonly messages: readonly (ShippingChatHistoryMessage & {
		verifiedEpoch?: number;
		previouslyVerifiedEpoch?: number;
	})[];
	/** `undefined` when sending is open, else the reason shown beside the message box. */
	readonly sendBlocked: string | undefined;
	/** `undefined`, or why new messages cannot be saved now (or soon), here or at the room's creator. */
	readonly storageNotice: string | undefined;
	readonly admin: boolean;
}

/** The page's peer panel. */
export interface ChatNetworkView {
	readonly peerId: string;
	/** This device's author ID (what an admin needs to make it a Writer). */
	readonly author: string;
	readonly peers: readonly string[];
	readonly discoveryPeers: readonly string[];
	readonly objectPeers: readonly string[];
	/** What to say while no direct connection to the other players can be made. */
	readonly directNotice: string | null;
}

export type ChatStatusState = "joining" | "ready" | "error";

/** Choices of the person who creates a room. */
export interface ChatOpenOptions {
	/** Close on membership and share changes so a new player need not wait for two idle periods. */
	readonly promptMembership?: boolean;
	/** How much of the room's history its archive on this device keeps (default: the newest, within a budget). */
	readonly history?: ChatHistoryPolicy | undefined;
}

/** How the room opened. */
export type ChatOpenRole = "observer" | "enrolledWriter" | "writer";

/**
 * A send's outcome: `sent` (accepted locally), `superseded` (accepted, but the room the page
 * offered it to has since been replaced), or `skipped` (not offered: sending is closed, or a joiner's
 * reopen as a Writer did not succeed; the room reported why through its status).
 */
export type ChatSendOutcome = "sent" | "superseded" | "skipped";

export interface ChatRoom {
	readonly presence: ReturnType<typeof createRoomPresence>;
	/** Creates a chat or joins one by signed invite; rejects (after cleaning up) when it cannot. */
	open(
		operation: "create" | "join",
		invite: string,
		options?: ChatOpenOptions
	): Promise<Readonly<{ view: ChatView; role: ChatOpenRole }>>;
	/**
	 * Sends a message. A joiner's first Send in a shares room reopens it as a Writer first. Offering the
	 * same text again after a refusal reuses the same operation (its identity and display time).
	 * Rejects with the room's typed refusals; a refusal the room's policy keeps (V3RoomNotReachingHost,
	 * V3RoomReadOnly, V3RoomBusy, V3RoomSuccessorUnavailable) is sent once its cause clears.
	 */
	privacy(action: PrivacyAction): Promise<string>;
	send(text: string, encrypted?: boolean): Promise<ChatSendOutcome>;
	/** The admin's grant or revoke of `writer` for one author; false when this device is not an admin. */
	changeWriter(kind: "grant" | "revoke", target: string): Promise<boolean>;
	view(): ChatView;
	network(): ChatNetworkView;
	/** Re-renders (the archive writes in later tasks) and lets an admin issue a due share update. */
	refresh(): void;
	/** Pages one older Merkle-verified content-only archive segment on demand (0 bootstrap bytes). */
	loadOlderArchivePage(): Promise<string>;
	/** Optional (Phase 7a): returns the verified content-only archive paging client for the open room, if initialized. */
	archiveHistory?(): ChatArchiveHistoryClient<VerifiedArchiveContentPage> | undefined;
	/** Closes the chat (it joins admitted work); waits for the operations in progress first. */
	close(): Promise<void>;
}

export interface ChatRoomListeners {
	/** The chat view, whenever it may have changed (open, projection, reopen, close, refresh). */
	view(view: ChatView): void;
	/** A status the room reports outside a call's result (a joiner's reopen, a declined given-back message). */
	status(message: string, state: ChatStatusState): void;
}

// What reopening the open room needs: the same databases, invite and format.
interface ChatOpenContext {
	readonly promptMembership: boolean;
	readonly author: string;
	readonly objectId: string;
	/** Whether this author created the room, on its first open and every later one. */
	readonly creator: boolean;
	readonly invite: string | V3RoomCreatorInviteMaterial;
	readonly application: ShippingChatApplication;
	readonly shares: boolean;
	readonly shareVersion: ShippingChatSharesStateVersion | undefined;
	readonly databaseName: string;
	readonly archive: ShippingChatLocalArchive | undefined;
	readonly history: ChatHistoryPolicy | undefined;
}

// The module's one chat room and its node, as module bindings (a page or a worker hosts one chat):
// measurement harnesses append a read-only accessor to this module as served
// (tests/track-x-shipped-app-long-room.pw.ts and tests/track-w2-shipped-chat-membership.pw.ts read
// `room`; TRACK_X_NET_PROBE reads `node`).
let room: V3RoomSession<ShippingChatProjection> | undefined;
let node: DRPNode | undefined;

/** How often a creator that keeps everything asks how much storage is left, and how little it warns at. */
const STORAGE_CHECK_MS = 60_000;
const STORAGE_LOW_BYTES = 64 * 1024 * 1024;

const hex = (value: Uint8Array): string => Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
function bytes(value: string): Uint8Array {
	if (!/^(?:[0-9a-f]{2})+$/u.test(value)) throw new TypeError("Chat bytes are invalid");
	return Uint8Array.from(value.match(/../gu) as string[], (byte) => Number.parseInt(byte, 16));
}
// New rooms sign the membership-aware shares format (v7); rooms whose genesis signed the window
// (v4) or lifetime (v3) format keep it.
const catalogs = openShippingChatCatalogs();

function inGroup(acl: unknown, author: string, group: "admin" | "finality" | "writer"): boolean {
	if (acl === null || typeof acl !== "object") return false;
	if (group === "writer" && Reflect.get(acl, "permissionless") === true) return true;
	const members: unknown = Reflect.get(acl, "members");
	return (
		Array.isArray(members) &&
		members.some(
			(member: unknown) =>
				member !== null &&
				typeof member === "object" &&
				Reflect.get(member, "author") === author &&
				Array.isArray(Reflect.get(member, "groups")) &&
				Reflect.get(member, "groups").includes(group)
		)
	);
}
function isWriter(acl: unknown, author: string): boolean {
	return inGroup(acl, author, "writer");
}

// Per-device mark that this room's replica was reopened as a Writer (a receive-only open of it
// would fail: it holds this device's own signed work).
function writerReplicaKey(context: ChatOpenContext): string {
	return "ts-drp:chat:v3:writer-replica:" + context.objectId + ":" + context.author;
}

/**
 * The same room-head authority, as a reopen: the open room's account floor already holds this
 * room's head, so a second session over the same replica reads it instead of creating it.
 * @param authority - The authority the open room was opened with.
 * @returns A view of it whose initialization is `reopen`.
 */
function reopenedAuthority(authority: V3RoomHeadAuthority): V3RoomHeadAuthority {
	const reopen = Object.freeze({ kind: "reopen" as const });
	return new Proxy(authority, {
		get(target, key): unknown {
			if (key === "initialization") return reopen;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? (value as (...input: unknown[]) => unknown).bind(target) : value;
		},
	});
}

/**
 * The chat room of a started node.
 * @param started - The started node.
 * @param host - What the application host lends the room.
 * @param listeners - The page's view and status listeners.
 * @returns The room.
 */
export function createChatRoom(started: DRPNode, host: ChatRoomHost, listeners: ChatRoomListeners): ChatRoom {
	if (node !== undefined) throw new TypeError("this module already hosts a chat room");
	node = started;
	const presence = createRoomPresence(started);
	const author = started.keychain.localAuthorId;
	// Each open session's rollover policy (examples/chat/src/rollover.ts): the creator's seals at its
	// budget; a Writer's only offers a refused message again after the next checkpoint.
	const rollovers = new WeakMap<V3RoomSession<ShippingChatProjection>, V3RoomRolloverPolicy>();
	// Each open session's successor delivery: the creator announces offers, members install them.
	const deliveries = new WeakMap<V3RoomSession<ShippingChatProjection>, V3RoomSuccessorDelivery>();
	let projection: ShippingChatProjection | undefined;
	// This device's history of the open room (outside room storage; display only).
	let archive: ShippingChatLocalArchive | undefined;
	// Phase 7a: bounded Merkle-verified demand-paging client (0 bootstrap archive bytes on open).
	let verifiedArchiveHistory: ChatArchiveHistoryClient<VerifiedArchiveContentPage> | undefined;
	const archiveReads = new AbortController();
	const bindHistory = (opened: V3RoomSession<ShippingChatProjection>): void => {
		const mirror = host.archiveMirror?.();
		const segmentTransport = opened.createArchiveSegmentTransport?.(mirror === undefined ? {} : { mirror });
		verifiedArchiveHistory =
			segmentTransport === undefined
				? undefined
				: createChatArchiveHistoryClient({
						objectId: opened.objectId,
						transport: {
							getManifest: (input) => segmentTransport.getManifest({ ...input, signal: archiveReads.signal }),
							getSegment: (input) => segmentTransport.getSegment({ ...input, signal: archiveReads.signal }),
						},
						readMode: "content-only",
					});
	};
	let openContext: ChatOpenContext | undefined;
	// The room-head authority the open room's replica was opened with (its account floor).
	let roomAuthority: V3RoomHeadAuthority | undefined;
	let shareTask: Promise<void> | undefined;
	// The share update this room last issued (`epoch:aclDigest`), and when a failed one may retry.
	let shareIssued: string | undefined;
	let shareRetryAt = 0;
	let storageLow: string | undefined;
	let storageCheckAt = 0;
	let closing = false;
	let observer = true;
	let vault: ChatKeys | undefined;
	let pendingSend:
		| Readonly<{ draft: string; encrypted: boolean; author: string; operation: ShippingChatMessageOperation }>
		| undefined;
	// The operations in progress (close waits for them).
	const operations = new Set<Promise<unknown>>();
	const track = <T>(task: Promise<T>): Promise<T> => {
		operations.add(task);
		void task
			.finally(() => operations.delete(task))
			.catch(() => {
				// The caller observes the operation's own rejection.
			});
		return task;
	};

	/**
	 * Closes a session and ends its rollover policy and successor delivery.
	 * @param session - The session to close.
	 */
	const closeSession = async (session: V3RoomSession<ShippingChatProjection> | undefined): Promise<void> => {
		if (session === undefined) return;
		rollovers.get(session)?.close();
		deliveries.get(session)?.close();
		await session.close();
	};

	/**
	 * The open room's current latched ACL.
	 * @returns The ACL, or undefined while no room is open.
	 */
	const currentAcl = (): unknown => {
		if (room === undefined) return undefined;
		try {
			return Reflect.get(room.previewLatchedAcl(), "current");
		} catch {
			return undefined;
		}
	};
	const telemetry = (acl: unknown): ChatShareTelemetry =>
		chatShareTelemetry(openContext?.shares ? (projection?.capacity as ShippingChatShares | undefined) : undefined, acl);
	/**
	 * Whether this device may send now, and if not, why. In a shares room a Writer sends from the
	 * checkpoint its share row names; a joiner's page opened receive-only reopens as a Writer on Send.
	 * Rooms of the window and lifetime formats keep their rule: genesis Writers only.
	 * @param acl - Current latched membership.
	 * @param shares - Share occupancy for the same snapshot.
	 * @returns `undefined` when sending is open, else the reason shown beside the message box.
	 */
	const sendBlocked = (acl = currentAcl(), shares = telemetry(acl)): string | undefined => {
		if (room === undefined || openContext === undefined) return "";
		if (!isWriter(acl, author)) return "Read-only. To send, ask the room's admin to make your author ID a Writer.";
		if (!openContext.shares)
			return observer ? "Read-only: this room's format admits its genesis Writers only." : undefined;
		const row = (projection?.capacity as ShippingChatShares | undefined)?.allocations.find(
			(value) => value[0] === author
		);
		if (row === undefined) return unsharedWriterHint(shares, author);
		const epoch = projection?.epoch ?? 0;
		if (row[2] > epoch) return `You are a Writer; you can send from checkpoint ${row[2]} (now ${epoch}).`;
		return undefined;
	};
	/**
	 * What the page says while messages cannot be saved: on the creator's page about its own device, on a member's
	 * about the creator. It goes away by itself, as the room does once there is room again.
	 * @returns The notice, or undefined.
	 */
	const storageNotice = (): string | undefined => {
		if (room === undefined) return undefined;
		const own = room.historyStorage?.() ?? { state: "ready" as const };
		if (own.state === "full")
			return own.reason === "device-storage"
				? "This device has no storage left for the chat, so nobody can send messages now. Free some space: the chat then continues by itself, and nothing sent so far is lost."
				: "The chat's saved history has reached its limit on this device, so nobody can send messages now.";
		if (deliveries.get(room)?.creatorStorage().state === "full")
			return "The room's creator has no storage left for new messages, so nothing can be sent now. This notice goes away once they have space again.";
		return storageLow;
	};
	// Warns a creator that keeps everything before the disk is full: nothing is ever deleted for it.
	const checkStorage = async (): Promise<void> => {
		if (closing || Date.now() < storageCheckAt || openContext?.history?.keep !== "everything") return;
		storageCheckAt = Date.now() + STORAGE_CHECK_MS;
		try {
			const { usage, quota } = await (host.storageEstimate?.() ?? navigator.storage.estimate());
			const next =
				usage !== undefined && quota !== undefined && quota - usage < Math.max(quota / 10, STORAGE_LOW_BYTES)
					? `Storage for this site is almost full (${Math.floor((100 * usage) / quota)}% used). This chat keeps everything, so it stops taking messages once it is.`
					: undefined;
			if (next === storageLow) return;
			storageLow = next;
			render();
		} catch {
			// A browser that cannot tell: the refusal itself still says so.
		}
	};
	const isAdmin = (): boolean => !observer && inGroup(currentAcl(), author, "admin");

	const view = (): ChatView => {
		const baseMessages =
			projection === undefined
				? []
				: shippingChatHistory(
						projection.messages,
						archive?.records() ?? [],
						projection.epoch === undefined ? "identity" : "admitted"
					);
		const pagedArchived = verifiedArchiveHistory?.loadedMessages(room?.archiveRootDigest?.()) ?? [];
		const verified = new Map(pagedArchived.filter((m) => !m.edited).map((m) => [m.key, m]));
		const combined = pagedArchived.length ? mergeChatArchiveWithLiveWindow(baseMessages, pagedArchived) : baseMessages;
		const messages =
			verified.size === 0
				? combined
				: combined.map((m) => {
						const match = verified.get(chatArchiveMessageKey(m.author, m.clientOperationId));
						if (!match || match.text !== m.text || match.displayTimeMs !== m.displayTimeMs) return m;
						return match.earlierCheckpoint
							? { ...m, previouslyVerifiedEpoch: match.epoch }
							: { ...m, verifiedEpoch: match.epoch };
					});
		const acl = currentAcl();
		const shares = telemetry(acl);
		return {
			...shares,
			roomId: room?.objectId,
			epoch: projection?.epoch ?? 0,
			invite: room?.invite ?? "",
			author,
			observer,
			messages,
			sendBlocked: sendBlocked(acl, shares),
			storageNotice: storageNotice(),
			admin: room !== undefined && isAdmin(),
		};
	};
	let revision = 0;
	const publish = async (): Promise<ChatView> => {
		const generation = ++revision;
		const snapshot = view();
		const messages = vault ? await vault.display(snapshot.messages) : [];
		const result = { ...snapshot, messages };
		if (generation === revision && !closing) listeners.view(result);
		return result;
	};
	const render = (): void => {
		void publish().catch((error) => listeners.status(String(error), "error"));
	};

	/**
	 * An admin's room keeps the room's share rows matching its current ACL: once per checkpoint whose
	 * rows differ from the share formula, it issues the share update. Every admin computes the same
	 * rows, so duplicates change nothing; an update that misses its checkpoint expires, and the next
	 * checkpoint's projection asks again.
	 */
	const updateShares = (): void => {
		const selected = room;
		const current = projection;
		if (selected === undefined || current === undefined || closing || shareTask !== undefined) return;
		if (openContext?.shares !== true || !isAdmin()) return;
		const acl = currentAcl();
		if (acl === undefined) return;
		let update: ReturnType<typeof shippingChatShareUpdate>;
		try {
			update = shippingChatShareUpdate({
				capacity: current.capacity as ShippingChatShares,
				exactCanonicalLatchedAclBytes: encodeCanonical(acl),
			});
		} catch (error) {
			console.warn("Chat share update is unavailable", error);
			return;
		}
		if (update === undefined) return;
		const key = `${update.epoch}:${update.aclDigest}`;
		if (shareIssued === key || Date.now() < shareRetryAt) return;
		const operation = update;
		const task = (async (): Promise<void> => {
			try {
				await selected.issue({ ...operation });
				shareIssued = key;
			} catch (error) {
				shareRetryAt = Date.now() + 3000;
				console.warn("Chat share update was refused; it is retried", error);
			}
		})();
		shareTask = task;
		void task.finally(() => {
			if (shareTask === task) shareTask = undefined;
		});
	};

	const readWriterReplica = async (context: ChatOpenContext): Promise<boolean> => {
		try {
			return (await host.readWriterReplica(writerReplicaKey(context))) === true;
		} catch {
			return false;
		}
	};
	const markWriterReplica = (context: ChatOpenContext, writer: boolean): void => {
		try {
			void Promise.resolve(host.markWriterReplica(writerReplicaKey(context), writer)).catch(() => {
				// Storage refused: the next open tries the other acquisition.
			});
		} catch {
			// Storage refused: the next open tries the other acquisition.
		}
	};

	/**
	 * Opens the room's session over this device's databases.
	 * @param context - The room, invite, format and device archive.
	 * @param operation - Create (the creator's first open) or join.
	 * @param receiveOnly - Open as an observer.
	 * @param reopen - The open room's authority, for a reopen of the same replica (else the host's
	 * factory acquires one).
	 * @returns The open session.
	 */
	const openSession = async (
		context: ChatOpenContext,
		operation: "create" | "join",
		receiveOnly: boolean,
		reopen?: V3RoomHeadAuthority
	): Promise<V3RoomSession<ShippingChatProjection>> => {
		const factory = host.roomHeadAuthorityForOpen();
		if (typeof factory !== "function")
			throw new TypeError("Chat room-head authority is unavailable: the application host must configure its factory");
		const approveSettlementSourceSelection = host.approveSettlementSourceSelection();
		if (approveSettlementSourceSelection !== undefined && typeof approveSettlementSourceSelection !== "function")
			throw new TypeError("Chat settlement approval policy is invalid");
		const { objectId, invite, application, databaseName, archive: deviceArchive } = context;
		const authority =
			reopen === undefined
				? await factory(Object.freeze({ author: context.author, creatorInvite: invite, objectId, operation }))
				: reopenedAuthority(reopen);
		roomAuthority = reopen ?? authority;
		const publishSuccessor = host.publishSuccessor();
		if (publishSuccessor !== undefined && typeof publishSuccessor !== "function")
			throw new TypeError("Chat successor publisher is invalid");
		const successors = openV3RoomSuccessorDelivery(started, objectId, context.creator ? "creator" : "member", {
			onError: (error) => console.warn("Chat successor delivery failed; it is retried", error),
			onRefused: (error) => console.warn("Chat successor offer was refused", error),
			// A successor the room adopted outside the policy (its own close retry) is published on a member's pull.
			onMemberBehind: () => void policy?.publishCurrent(),
			onCreatorStorage: () => render(),
		});
		// Only the creator holds the finality signer, so only it seals: also after it reloaded the page and
		// joined its own room again. An observer issues nothing and needs no policy; its delivery still
		// installs each successor.
		const policy = receiveOnly
			? undefined
			: createV3RoomRolloverPolicy({
					role: context.creator ? "creator" : "member",
					budget: shippingChatRolloverBudget({
						objectId,
						shares: context.shares,
						version: context.shareVersion,
						promptMembership: context.promptMembership,
					}),
					// The room parameters' dependency bound (exactCanonicalParametersCarrierBytes below).
					writerCapacity: {
						maxDependencies: 16,
						profileId: CHAT_GENESIS_PROFILE.profileId,
					},
					hooks: {
						publishSuccessor: publishSuccessor ?? ((offer, epoch): Promise<void> => successors.publish(offer, epoch)),
						requestSuccessor: () => successors.request(),
						creatorReachable: () => successors.creatorReachable(),
						creatorStorageFull: () => successors.creatorStorage().state === "full",
						clearedByRollover: shippingChatRefusalClearedByRollover,
						// A given-back message the room refused again for good (its state limit or admission policy).
						onDeclined: (declined) =>
							listeners.status(
								`Your message "${String(declined.operation.text ?? "")}" was not delivered and can't be sent: ${declined.message}.`,
								"error"
							),
						onError: (error) => console.warn("Chat rollover failed; it is retried", error),
					},
				});
		const openCreatorArchive =
			host.openCreatorArchive?.() ??
			((scope: Parameters<typeof openChatCreatorArchive>[0]): ReturnType<typeof openChatCreatorArchive> =>
				openChatCreatorArchive(scope, context.history));
		let session: V3RoomSession<ShippingChatProjection>;
		try {
			session = await createV3RoomSession<ShippingChatProjection>({
				application,
				author: context.author,
				creatorInvite: invite,
				objectId,
				databaseName,
				issuanceDatabaseName: databaseName,
				migrationDatabaseNamespace: context.author + ":" + objectId,
				initialLogicalTime: 3,
				...(receiveOnly ? { receiveOnly: true as const } : {}),
				...(context.creator
					? {
							creatorFinalitySigner: await started.keychain.acquireLocalAuthorFinalitySigner(),
							// Creator restore currency: a creator reopened from storage asks the members first.
							creatorMemberView: successors.creatorMemberView,
							openCreatorArchive,
						}
					: {}),
				roomHeadAuthority: authority,
				publicKeyBytes: bytes(context.author),
				createOperationAdmissionPolicy: application.createOperationAdmissionPolicy,
				// The host explicitly decides only after the shared owner authenticates
				// the exact proposal. No policy means protected work awaits approval.
				...(approveSettlementSourceSelection === undefined ? {} : { approveSettlementSourceSelection }),
				signRegisteredVertexDigest: (digest) => started.keychain.signWithLocalAuthor(digest),
				openTransport: (id) => started.openRoomNetwork(id),
				onAcceptedVertex: (vertex) => policy?.observe(vertex),
				onIngressCapacityRefusal: (reason) => policy?.refused(reason),
				onProjection: (value) => {
					projection = value;
					// O(1): the archive writes in a later task, off this callback.
					deviceArchive?.observe(value);
					render();
					updateShares();
				},
			});
		} catch (error) {
			policy?.close();
			successors.close();
			throw error;
		}
		if (policy !== undefined) {
			policy.bind(session);
			rollovers.set(session, policy);
		}
		successors.bind(session);
		session.onHistoryStorage?.(() => render());
		deliveries.set(session, successors);
		presence.bind(session);
		return session;
	};

	/**
	 * A joiner follows a shares room receive-only. Once its author is a Writer whose share is in force,
	 * Send reopens the same databases as a Writer and the message is issued at once: the library opens
	 * a Writer's replica only over a checkpoint it followed, so the room does not reopen it any earlier.
	 * If the reopen fails (for example on a device that did not follow the previous checkpoint), the
	 * room goes back to following the room and the page keeps the text.
	 * @returns Whether the room is now open as a Writer.
	 */
	const promoteToWriter = async (): Promise<boolean> => {
		const context = openContext;
		const current = room;
		const authority = roomAuthority;
		if (context === undefined || current === undefined || authority === undefined) return false;
		if (!observer) return true;
		listeners.status("Opening this device as a Writer…", "joining");
		room = undefined;
		render();
		await closeSession(current);
		try {
			const opened = await openSession(context, "join", false, authority);
			if (closing) {
				await closeSession(opened);
				return false;
			}
			room = opened;
			bindHistory(opened);
			observer = false;
			markWriterReplica(context, true);
			projection = opened.projection();
			context.archive?.observe(projection);
			listeners.status("Connected as a Writer. Creator-trusted chat; not Byzantine-fault-tolerant.", "ready");
			render();
			return true;
		} catch (error) {
			console.warn("Chat could not open this device as a Writer", error);
		}
		try {
			const reopened = await openSession(context, "join", true, authority);
			if (closing) {
				await closeSession(reopened);
				return false;
			}
			room = reopened;
			bindHistory(reopened);
			observer = true;
			projection = reopened.projection();
			listeners.status(
				"This device can send after it has followed the room through a whole checkpoint. Your text is kept.",
				"error"
			);
		} catch (error) {
			openContext = undefined;
			projection = undefined;
			await context.archive?.close();
			archive = undefined;
			listeners.status("Chat closed while reopening. Join again with the signed invite.", "error");
			console.error("Chat reopen failed", error);
		}
		render();
		return false;
	};

	const open = async (
		operation: "create" | "join",
		creatorInvite: string,
		options: ChatOpenOptions = {}
	): Promise<Readonly<{ view: ChatView; role: ChatOpenRole }>> => {
		if (closing || room !== undefined) throw new TypeError("Chat is already open");
		let opened: V3RoomSession<ShippingChatProjection> | undefined;
		let openedArchive: ShippingChatLocalArchive | undefined;
		try {
			let objectId: string;
			let invite: string | V3RoomCreatorInviteMaterial;
			let exactCanonicalLatchedAclBytes: Uint8Array;
			// The room's format: new rooms sign the shared catalog (v7); a joined room is whichever
			// catalog its signed genesis names.
			let format: ShippingChatCatalog;
			if (operation === "create") {
				format = catalogs.v7;
				objectId = started.networkNode.peerId + ":" + hex(crypto.getRandomValues(new Uint8Array(16)));
				exactCanonicalLatchedAclBytes = encodeCanonical({
					epoch: 0,
					kind: "drp-v3-latched-acl",
					members: [{ author, finalityKey: author, groups: ["admin", "finality", "writer"] }],
					objectId,
					permissionless: false,
					version: CHAT_GENESIS_PROFILE.latchedAclVersion,
				});
				const signers = [{ publicKey: author, signerId: "creator" }];
				invite = await createV3RoomCreatorInviteMaterial({
					objectId,
					blueprintDigest: format.blueprintDigest,
					exactCanonicalApplicationStateBytes: createShippingChatSharesGenesisStateBytes({
						exactCanonicalLatchedAclBytes,
						version: 7,
					}),
					exactCanonicalLatchedAclBytes,
					exactCanonicalParametersCarrierBytes: encodeCanonical({
						maxApplicationStateBytes: SHIPPING_CHAT_RETAINED_BYTES_V7,
						maxDependencies: 16,
						maxEpochBytes: 8_388_608,
						maxEpochVertices: 8192,
						maxPendingBytes: 16_777_216,
						maxPendingEntries: 4096,
						maxSnapshotBytes: 268_435_456,
						snapshotChunkBytes: 131_072,
					}),
					exactCanonicalProfileBytes: encodeCanonical({
						cryptoSuiteId: "ed25519-sha256-v3",
						profileId: CHAT_GENESIS_PROFILE.profileId,
						quorum: 1,
						signers,
					}),
					exactCanonicalSignerSetBytes: encodeCanonical(signers),
					signGenesisAnchorDigest: (digest) => started.keychain.signWithLocalAuthor(digest),
				});
			} else {
				invite = creatorInvite;
				const authenticate = (
					candidate: ShippingChatCatalog
				): ReturnType<typeof authenticateV3RoomCreatorInvite> | undefined => {
					try {
						return authenticateV3RoomCreatorInvite({
							creatorInvite,
							application: {
								catalog: candidate.catalog,
								canonicalBlueprintPackageBytes: candidate.catalog.resolve(candidate.blueprintDigest)
									.canonicalBlueprintPackageBytes,
							},
						});
					} catch {
						return undefined;
					}
				};
				let identity: ReturnType<typeof authenticate>;
				format = catalogs.lifetime;
				for (const candidate of [catalogs.v7, catalogs.shared, catalogs.shares, catalogs.window, catalogs.lifetime]) {
					identity = authenticate(candidate);
					if (identity !== undefined) {
						format = candidate;
						break;
					}
				}
				if (identity === undefined) throw new TypeError("Chat invite does not authenticate against a trusted catalog");
				objectId = identity.objectId;
				const material = decodeCanonical(bytes(invite)) as Record<string, unknown>;
				if (!(material.exactCanonicalLatchedAclBytes instanceof Uint8Array))
					throw new TypeError("Chat invite ACL is missing");
				exactCanonicalLatchedAclBytes = material.exactCanonicalLatchedAclBytes;
			}
			const application = await createShippingV3ChatApplication({
				catalog: format.catalog,
				blueprintDigest: format.blueprintDigest,
				exactCanonicalGenesisLatchedAclBytes: exactCanonicalLatchedAclBytes,
			});
			// The device archive opens first, in its own database, so it sees the first projection.
			// Chat works without it (a browser that refuses the database just shows the window).
			try {
				openedArchive = await openShippingChatLocalArchive({
					store: await openBrowserShippingChatArchiveStore(shippingChatArchiveDatabaseName(objectId, author)),
				});
			} catch (error) {
				console.warn("Chat device archive is unavailable; showing the room's shared window only", error);
			}
			// Decision A: this player's own room database; the shared (objectId-only) one migrates once.
			const { databaseName } = await prepareV3RoomPlayerDatabase({ application: "chat", objectId, author });
			const context: ChatOpenContext = Object.freeze({
				author,
				objectId,
				// The authenticated genesis names one finality key, the creator's.
				creator: inGroup(decodeCanonical(exactCanonicalLatchedAclBytes), author, "finality"),
				invite,
				application,
				shares: format === catalogs.v7 || format === catalogs.shared || format === catalogs.shares,
				shareVersion:
					format === catalogs.v7 ? 7 : format === catalogs.shared ? 6 : format === catalogs.shares ? 5 : undefined,
				databaseName,
				archive: openedArchive,
				history: options.history,
				promptMembership: options.promptMembership === true,
			});
			// Signed genesis membership selects acquisition, not portable Writer
			// authority. Recovery and each ordinary operation recheck the native ACL.
			// A joiner outside the genesis ACL opens receive-only, unless this device
			// already reopened it as a Writer (shares rooms, after a grant).
			const enrolledWriter = isWriter(decodeCanonical(exactCanonicalLatchedAclBytes), author);
			let receiveOnly = !enrolledWriter && !(context.shares && (await readWriterReplica(context)));
			try {
				opened = await openSession(context, operation, receiveOnly);
			} catch (error) {
				if (enrolledWriter || !context.shares) throw error;
				// The other acquisition: a promoted replica whose mark was lost, or a stale mark.
				console.warn("Chat open failed; trying the other acquisition", error);
				try {
					opened = await openSession(context, operation, !receiveOnly);
				} catch {
					throw error;
				}
				receiveOnly = !receiveOnly;
				markWriterReplica(context, !receiveOnly);
			}
			if (closing) throw new TypeError("Chat closed during open");
			room = opened;
			bindHistory(opened);
			archive = openedArchive;
			openContext = context;
			observer = receiveOnly;
			projection = opened.projection();
			openedArchive?.observe(projection);
			vault = new ChatKeys(
				{
					room: objectId,
					author,
					writer: (id): boolean => isWriter(currentAcl(), id),
					admin: (id): boolean => inGroup(currentAcl(), id, "admin"),
					sign: (digest): Promise<Uint8Array> => started.keychain.signWithLocalAuthor(digest),
				},
				bytes
			);
			const current = await publish();
			updateShares();
			return { view: current, role: observer ? "observer" : enrolledWriter ? "enrolledWriter" : "writer" };
		} catch (error) {
			await closeSession(opened);
			room = undefined;
			vault = undefined;
			verifiedArchiveHistory = undefined;
			await openedArchive?.close();
			archive = undefined;
			openContext = undefined;
			projection = undefined;
			throw error;
		}
	};

	const send = async (text: string, encrypted = false): Promise<ChatSendOutcome> => {
		if (room === undefined || closing || sendBlocked() !== undefined) return "skipped";
		// A joiner's first Send in a shares room: reopen as a Writer, then issue at once.
		if (observer && !(await promoteToWriter())) return "skipped";
		const selected = room;
		if (selected === undefined || closing) return "skipped";
		if (
			pendingSend === undefined ||
			pendingSend.author !== author ||
			pendingSend.draft !== text ||
			pendingSend.encrypted !== encrypted
		) {
			const message = { author, clientOperationId: crypto.randomUUID(), displayTimeMs: Date.now(), text };
			if (!vault) throw new Error("Room keys unavailable");
			const body = encrypted ? await vault.seal(projection?.epoch ?? 0, message) : text;
			pendingSend = Object.freeze({
				draft: text,
				encrypted,
				author,
				operation: captureShippingChatOperation(
					{
						action: "message",
						clientOperationId: message.clientOperationId,
						displayTimeMs: message.displayTimeMs,
						text: body,
					},
					author
				),
			});
		}
		const command = pendingSend;
		try {
			// A message refused at the checkpoint's allowance is offered again after the next rollover.
			await (rollovers.get(selected) ?? selected).issue({ ...command.operation });
		} catch (error) {
			// Not accepted, and kept by the room's policy (sent once the cause clears): nothing is lost and
			// the same text is a new message. Any other refusal keeps the operation for a retry.
			if (
				error instanceof V3RoomNotReachingHost ||
				error instanceof V3RoomReadOnly ||
				error instanceof V3RoomBusy ||
				error instanceof V3RoomSuccessorUnavailable
			)
				pendingSend = undefined;
			throw error;
		}
		if (room !== selected) return "superseded";
		if (pendingSend === command) pendingSend = undefined;
		return "sent";
	};

	const loadOlderArchivePage = async (): Promise<string> => {
		const selected = room;
		const history = verifiedArchiveHistory;
		if (selected === undefined || history === undefined) {
			return "Archive unavailable";
		}
		const mirror = host.archiveMirror?.();
		let loaded;
		try {
			loaded = await loadOlderChatPage(history, selected, {
				...(mirror === undefined ? {} : { mirror }),
				signal: archiveReads.signal,
				mayStillCome: () =>
					room === selected && !closing && (isAdmin() || mirror !== undefined || selected.connectedPeers().length > 0),
			});
		} catch (error) {
			if (room !== selected || closing) return "Room closed";
			throw error;
		}
		if (room !== selected || closing) return "Room closed";
		// Also without an older page: newer ones may have been loaded before it.
		await publish();
		return olderChatPageNotice(loaded);
	};
	return {
		presence,
		open: (operation, invite, options) => track(open(operation, invite, options)),
		send: (text, encrypted) => track(send(text, encrypted)),
		privacy: (action) =>
			track(
				(async (): Promise<string> => {
					if (!room || !vault || closing) throw new Error("Open a room");
					const result = await vault.act(action, projection?.epoch ?? 0);
					await publish();
					return result;
				})()
			),
		changeWriter: (kind, target) =>
			track(
				(async (): Promise<boolean> => {
					const selected = room;
					if (selected === undefined || closing || !isAdmin()) return false;
					// Through the policy, as a message is: a change asked while a checkpoint closes waits for the next.
					await (rollovers.get(selected) ?? selected).issue({ action: "acl", kind, group: "writer", target });
					return true;
				})()
			),
		view,
		network: (): ChatNetworkView => ({
			peerId: started.networkNode.peerId,
			author,
			peers: started.networkNode.getAllPeers(),
			discoveryPeers: started.networkNode.getGroupPeers(DRP_DISCOVERY_TOPIC),
			objectPeers: room?.connectedPeers() ?? [],
			directNotice: v3RoomNoDirectConnectionNotice(started.networkNode),
		}),
		refresh(): void {
			render();
			updateShares();
			void checkStorage();
		},
		loadOlderArchivePage: () => track(loadOlderArchivePage()),
		archiveHistory(): ChatArchiveHistoryClient<VerifiedArchiveContentPage> | undefined {
			return verifiedArchiveHistory;
		},
		async close(): Promise<void> {
			await presence.close();
			closing = true;
			archiveReads.abort();
			await Promise.allSettled([...operations]);
			await shareTask;
			await closeSession(room);
			await archive?.close();
			verifiedArchiveHistory = undefined;
		},
	};
}
