import { decodeCanonical } from "@ts-drp/canonical";
import {
	type ArchiveContentRecord,
	type ArchiveLimits,
	archiveManifestToColdJoinPin,
	type ArchiveOverlayMutation,
	type ArchivePageReadMode,
	type ArchiveSegmentTransport,
	type ColdJoinArchivePin,
	type ColdJoinPinFloor,
	type ColdJoinPinResult,
	createVerifiedArchiveContentPager,
	createVerifiedArchivePager,
	createVerifiedArchivePageSource,
	type ResolvedArchivedItem,
	type V3RoomSession,
	type VerifiedArchiveContentPage,
	type VerifiedArchiveContentPager,
	type VerifiedArchivePage,
	type VerifiedArchivePageErrorCode,
	type VerifiedArchivePager,
	type VerifiedArchivePagerStats,
} from "@ts-drp/node/v3-room";
import {
	type ArchiveOperationLimits,
	type ArchiveRetentionPolicy,
	createBrowserArchiveStorage,
	keepEverythingArchivePolicy,
	rollingArchivePolicy,
} from "@ts-drp/storage-browser/archive";

import { shippingChatDisplayOrder, type ShippingChatHistoryMessage } from "./v3-chat-archive.js";
import { chatArchiveMessageKey, type ShippingChatMessage } from "./v3-chat-message.js";

/** Default bounded segment limits for Chat archive paging. */
export const CHAT_ARCHIVE_DEFAULT_LIMITS: ArchiveLimits = Object.freeze({
	maxSegmentBytes: 1_048_576,
	maxRecordsPerSegment: 4096,
	chunkBytes: 262_144,
	maxChunks: 16,
	maxSegments: 64,
});

/** Limits of one archive operation; how much the archive keeps in all is the policy's. */
export const CHAT_ARCHIVE_OPERATION_LIMITS: ArchiveOperationLimits = Object.freeze({
	maxArtifactBytes: 1048576,
	maxAppendArtifacts: 1024,
	maxAppendEncodedBytes: 16777216,
	// Creator maintenance reserves 10x maxControlBytes inside AHE_BOUNDED_READ_LIMITS.maxUnionBytes (768 KiB).
	maxControlBytes: 16384,
	maxReadPageEntries: 64,
	maxReadPageBytes: 4194304,
	maxReadHandles: 4,
	maxQueuedCalls: 16,
});

/**
 * The most storage a room's archive uses on its creator's device by default: 128 MiB. It holds tens of thousands
 * of ordinary checkpoints, and stays far from what browsers allow one site (Safari starts to ask at 1 GiB), so
 * that several rooms fit next to each other.
 */
export const CHAT_ARCHIVE_DEFAULT_BUDGET_BYTES = 134_217_728;

/** What a new room does with its history: keep the newest that fits a budget, or keep everything. */
export type ChatHistoryPolicy = Readonly<{ keep: "everything" } | { keep: "newest"; budgetBytes?: number }>;

/**
 * The archive policy of a room.
 * @param policy - The creator's choice; by default the newest history within CHAT_ARCHIVE_DEFAULT_BUDGET_BYTES.
 * @returns The archive's limits and what it does when they are reached.
 */
export function chatArchiveRetention(policy: ChatHistoryPolicy = { keep: "newest" }): ArchiveRetentionPolicy {
	return policy.keep === "everything"
		? keepEverythingArchivePolicy(CHAT_ARCHIVE_OPERATION_LIMITS)
		: rollingArchivePolicy(CHAT_ARCHIVE_OPERATION_LIMITS, policy.budgetBytes ?? CHAT_ARCHIVE_DEFAULT_BUDGET_BYTES);
}

/**
 * Open the creator's independent, genesis-bound IndexedDB archive.
 * @param scope - The room and its database.
 * @param policy - How much history it keeps. It may differ from the last time.
 * @returns The archive and the segment limits it was built with.
 */
export async function openChatCreatorArchive(
	scope: Readonly<{ databaseName: string; objectId: string; pinnedGenesisAnchorDigest: string }>,
	policy?: ChatHistoryPolicy
): Promise<{
	store: Awaited<ReturnType<typeof createBrowserArchiveStorage>>;
	limits: ArchiveLimits;
	schemaVersion: 2;
}> {
	const databaseName = scope.databaseName + "-archive";
	const exists = (await indexedDB.databases()).some((db) => db.name === databaseName);
	const store = await createBrowserArchiveStorage({
		...scope,
		databaseName,
		initialization: exists ? "reopen" : "create",
		...chatArchiveRetention(policy),
	});
	return { store, limits: CHAT_ARCHIVE_DEFAULT_LIMITS, schemaVersion: 2 as const };
}

/** Decoded archived vertex value: either a Chat message or a non-message room control operation. */
export type ArchivedChatRecordValue =
	| Readonly<{
			kind: "message";
			author: string;
			clientOperationId: string;
			displayTimeMs: number;
			text: string;
			epoch: number;
			ordinal: number;
			vertexDigest: string;
	  }>
	| Readonly<{
			kind: "control";
			action: string;
			epoch: number;
			ordinal: number;
			vertexDigest: string;
	  }>;

/** Resolved archived Chat message after hot edit/tombstone overlay resolution. */
export interface ArchivedChatHistoryMessage extends ShippingChatHistoryMessage {
	readonly ordinal: number;
	readonly epoch: number;
	readonly vertexDigest: string;
	readonly key: string;
	readonly edited: boolean;
	/** This page was verified under an earlier checkpoint and has not yet been linked to the current one. */
	readonly earlierCheckpoint?: true;
}

export type ChatArchivePageLoadResult<
	TPage extends VerifiedArchivePage | VerifiedArchiveContentPage = VerifiedArchivePage,
> =
	| Readonly<{
			ok: true;
			fromCache: boolean;
			leafIndex: number;
			page: TPage;
			messages: readonly ArchivedChatHistoryMessage[];
			resolvedItems: readonly ResolvedArchivedItem<ArchivedChatRecordValue>[];
			/** Archived since the walk began: loadOlderPage has not come to an older page yet. */
			added?: true;
	  }>
	| Readonly<{
			ok: false;
			code:
				| VerifiedArchivePageErrorCode
				| "ARCHIVE_NOT_BOOTSTRAPPED"
				| "ARCHIVE_NO_OLDER_PAGES"
				| "ARCHIVE_ROOT_NOT_EXTENDED";
			detail: string;
	  }>;

export interface ChatArchiveHistoryClientOptions {
	readonly objectId: string;
	readonly transport: ArchiveSegmentTransport;
	readonly limits?: ArchiveLimits | undefined;
	readonly maxCachePages?: number | undefined;
	readonly initialFloor?: ColdJoinPinFloor | undefined;
	readonly readMode?: ArchivePageReadMode | undefined;
}

export interface ChatArchiveHistoryStats extends VerifiedArchivePagerStats {
	readonly loadedLeafIndices: readonly number[];
	readonly nextOlderLeafIndex: number | null;
}

export interface ChatArchiveHistoryClient<
	TPage extends VerifiedArchivePage | VerifiedArchiveContentPage = VerifiedArchivePage,
> {
	bootstrapFromPin(pin: ColdJoinArchivePin): ColdJoinPinResult;
	bootstrapFromSession(
		session: Pick<V3RoomSession, "objectId" | "archiveRootDigest" | "readArchiveManifest">,
		options?: Readonly<{ peerIds?: readonly string[]; mirror?: ArchiveSegmentTransport; signal?: AbortSignal }>
	): Promise<ColdJoinPinResult>;
	applyEdit(
		input: Readonly<{
			key: string;
			author: string;
			clientOperationId: string;
			text: string;
			displayTimeMs: number;
			epoch: number;
			ordinal: number;
			vertexDigest: string;
			version: number;
		}>
	): void;
	applyTombstone(input: Readonly<{ key: string; version: number }>): void;
	applyOverlay(mutation: ArchiveOverlayMutation<ArchivedChatRecordValue>): void;
	loadPage(leafIndex: number): Promise<ChatArchivePageLoadResult<TPage>>;
	/**
	 * Loads the next page of the walk from the newest page to older ones. After the room has archived more, the pages
	 * added since come first, one per call from old to new, and then the walk goes on where it was.
	 */
	loadOlderPage(): Promise<ChatArchivePageLoadResult<TPage>>;
	loadPageForOrdinal(
		targetOrdinal: number,
		options?: Readonly<{ hintLeafIndex?: number | undefined }>
	): Promise<ChatArchivePageLoadResult<TPage>>;
	/** Pass the room's current root to account for checkpoints adopted before the next archive read. */
	loadedMessages(roomRoot?: string): readonly ArchivedChatHistoryMessage[];
	mergeWithLiveWindow(liveMessages: readonly ShippingChatMessage[]): readonly ShippingChatHistoryMessage[];
	inspect(): ChatArchiveHistoryStats;
}

/** How long an unavailable page is asked for again while nothing shows that the room is moving on. */
const UNAVAILABLE_WAIT_MS = 10_000;
/** Limit retries for the entire click, even if it catches up on multiple pages. */
const ROLLOVER_LIMIT_MS = 300_000;
const ROLLOVER_POLL_MS = 250;

/**
 * Loads the next older page, and before it the pages archived since the last one, so that no gap opens between the
 * live messages and the loaded ones. One call loads at most as many of those as the client can hold; after a longer
 * absence the next call goes on.
 *
 * It also works while the room moves to its next checkpoint: until the room has adopted it, the archive is one
 * checkpoint ahead of the root the page must be verified against, and answers "unavailable". A busy archive may also
 * come to a request only after the room has moved on. Both pass, so the page is asked for again as long as they last.
 * @param history - The history client.
 * @param session - The open room.
 * @param options - The mirror, room lifetime and whether an unavailable page could still be served.
 * @returns The page, or why there is none.
 */
export async function loadOlderChatPage<TPage extends VerifiedArchivePage | VerifiedArchiveContentPage>(
	history: ChatArchiveHistoryClient<TPage>,
	session: Pick<
		V3RoomSession,
		"objectId" | "archiveRootDigest" | "readArchiveManifest" | "createArchiveSegmentTransport"
	>,
	options: Readonly<{ mirror?: ArchiveSegmentTransport; signal?: AbortSignal; mayStillCome(): boolean }>
): Promise<ChatArchivePageLoadResult<TPage> | Exclude<ColdJoinPinResult, { ok: true }>> {
	const from = options.mirror === undefined ? {} : { mirror: options.mirror };
	const { signal } = options;
	let deadline = Date.now() + UNAVAILABLE_WAIT_MS;
	const limit = Date.now() + ROLLOVER_LIMIT_MS;
	let added = 0;
	const attempt = async (): Promise<Awaited<ReturnType<typeof loadOlderChatPage<TPage>>>> => {
		const { bootstrapped, pin } = history.inspect();
		const root = session.archiveRootDigest?.();
		if (!bootstrapped || (root !== undefined && pin?.archiveIndexRoot !== root)) {
			const pinned = await history.bootstrapFromSession(session, signal === undefined ? from : { ...from, signal });
			if (!pinned.ok) return pinned;
		}
		signal?.throwIfAborted();
		return history.loadOlderPage();
	};
	// Whether the room has moved on since it had this root, or its archive has and the room is to follow.
	const rolloverSince = async (root: string | undefined): Promise<"moved" | "ahead" | "none"> => {
		if (session.archiveRootDigest?.() !== root) return "moved";
		const manifest = await session
			.createArchiveSegmentTransport?.(from)
			.getManifest({ objectId: session.objectId, signal })
			.catch(() => null);
		if (session.archiveRootDigest?.() !== root) return "moved";
		const known = history.inspect().pin?.archiveIndexSize ?? 0;
		return manifest && manifest.archiveRootDigest !== root && manifest.archiveIndexSize > known ? "ahead" : "none";
	};
	for (;;) {
		signal?.throwIfAborted();
		const root = session.archiveRootDigest?.();
		const result = await attempt();
		signal?.throwIfAborted();
		if (result.ok && result.added && ++added < history.inspect().maxCachePages && Date.now() < limit) {
			deadline = Date.now() + UNAVAILABLE_WAIT_MS;
			continue;
		}
		if (result.ok || (result.code !== "CERTIFIED_UNAVAILABLE" && result.code !== "ARCHIVE_PIN_INVALID")) return result;
		for (let rollover: Awaited<ReturnType<typeof rolloverSince>> = "ahead"; rollover === "ahead"; ) {
			if (!options.mayStillCome()) return result;
			rollover = await rolloverSince(root);
			signal?.throwIfAborted();
			if (rollover !== "none") deadline = Date.now() + UNAVAILABLE_WAIT_MS;
			if (Date.now() >= Math.min(deadline, limit)) return result;
			if (rollover !== "moved") await new Promise((resolve) => setTimeout(resolve, ROLLOVER_POLL_MS));
		}
	}
}

/**
 * What a reader is told after "Load older".
 * @param loaded - The outcome of loadOlderChatPage.
 * @returns One sentence.
 */
export function olderChatPageNotice(loaded: Awaited<ReturnType<typeof loadOlderChatPage>>): string {
	if (loaded.ok) return "Merkle verified · page " + loaded.leafIndex;
	switch (loaded.code) {
		case "ARCHIVE_NO_OLDER_PAGES":
			return "No older pages";
		case "ARCHIVE_NO_LONGER_KEPT":
			return "Older messages are no longer kept: the room keeps its newest history only.";
		case "CERTIFIED_UNAVAILABLE":
		case "ARCHIVE_PIN_INVALID":
			return "Older messages cannot be loaded right now. Please try again in a moment.";
		default:
			return loaded.detail;
	}
}

export { chatArchiveMessageKey } from "./v3-chat-message.js";
/**
 * Deterministically extracts a Chat message or non-message control record from a Merkle-verified
 * `ArchiveRecord` (canonical `drp-vertex` preimage bytes).
 * @param record - Merkle-verified archive record from `readArchiveSegment`.
 * @returns Key and typed `ArchivedChatRecordValue`.
 */
export function extractArchivedChatRecord(
	record: ArchiveContentRecord
): Readonly<{ key: string; value: ArchivedChatRecordValue }> {
	const decoded = decodeCanonical(record.exactCanonicalPreimageBytes) as Record<string, unknown>;
	const epoch = typeof decoded.epoch === "number" ? decoded.epoch : 0;
	const author = typeof decoded.author === "string" ? decoded.author : "";
	const operation = decoded.operation;
	if (operation !== null && typeof operation === "object" && !Array.isArray(operation)) {
		const op = operation as Record<string, unknown>;
		if (
			op.action === "message" &&
			typeof op.clientOperationId === "string" &&
			typeof op.text === "string" &&
			typeof op.displayTimeMs === "number"
		) {
			const key = chatArchiveMessageKey(author, op.clientOperationId);
			return Object.freeze({
				key,
				value: Object.freeze({
					kind: "message" as const,
					author,
					clientOperationId: op.clientOperationId,
					displayTimeMs: op.displayTimeMs,
					text: op.text,
					epoch,
					ordinal: record.ordinal,
					vertexDigest: record.vertexDigest,
				}),
			});
		}
		if (op.kind === "chat-post" && typeof op.messageId === "string" && typeof op.text === "string") {
			const displayTimeMs = typeof op.displayTimeMs === "number" ? op.displayTimeMs : record.ordinal;
			const key = author.length > 0 ? chatArchiveMessageKey(author, op.messageId) : op.messageId;
			return Object.freeze({
				key,
				value: Object.freeze({
					kind: "message" as const,
					author,
					clientOperationId: op.messageId,
					displayTimeMs,
					text: op.text,
					epoch,
					ordinal: record.ordinal,
					vertexDigest: record.vertexDigest,
				}),
			});
		}
		const action = typeof op.action === "string" ? op.action : typeof op.kind === "string" ? op.kind : "unknown";
		return Object.freeze({
			key: `control:${record.ordinal}:${record.vertexDigest}`,
			value: Object.freeze({
				kind: "control" as const,
				action,
				epoch,
				ordinal: record.ordinal,
				vertexDigest: record.vertexDigest,
			}),
		});
	}
	return Object.freeze({
		key: `control:${record.ordinal}:${record.vertexDigest}`,
		value: Object.freeze({
			kind: "control" as const,
			action: "unknown",
			epoch,
			ordinal: record.ordinal,
			vertexDigest: record.vertexDigest,
		}),
	});
}

function projectVisibleArchivedMessages(
	resolvedItems: readonly ResolvedArchivedItem<ArchivedChatRecordValue>[]
): readonly ArchivedChatHistoryMessage[] {
	const visible: ArchivedChatHistoryMessage[] = [];
	for (const item of resolvedItems) {
		if (item.status === "tombstoned") continue;
		if (item.value.kind !== "message") continue;
		visible.push(
			Object.freeze({
				author: item.value.author,
				clientOperationId: item.value.clientOperationId,
				displayTimeMs: item.value.displayTimeMs,
				text: item.value.text,
				inWindow: false as const,
				ordinal: item.ordinal,
				epoch: item.value.epoch,
				vertexDigest: item.vertexDigest,
				key: item.key,
				edited: item.status === "edited",
			})
		);
	}
	return Object.freeze(visible);
}

/**
 * Merges loaded Merkle-verified archived Chat pages with the live active-epoch message window.
 * Archived messages overridden by tombstones are omitted; hot edits override archived text;
 * live active-epoch messages take precedence over duplicates and carry `inWindow: true`.
 * @param liveMessages - Current active-epoch projection messages.
 * @param archivedMessages - Resolved archived messages (tombstones already removed, edits applied).
 * @returns Deduplicated combined history in Chat display order.
 */
export function mergeChatArchiveWithLiveWindow(
	liveMessages: readonly ShippingChatMessage[],
	archivedMessages: readonly ArchivedChatHistoryMessage[]
): readonly ShippingChatHistoryMessage[] {
	const liveKeys = new Set(liveMessages.map((msg) => chatArchiveMessageKey(msg.author, msg.clientOperationId)));
	const seenArchived = new Set<string>();
	const combined: ShippingChatHistoryMessage[] = [];
	const sortedArchived = [...archivedMessages].sort((left, right) => left.ordinal - right.ordinal);
	for (const archived of sortedArchived) {
		const idKey = chatArchiveMessageKey(archived.author, archived.clientOperationId);
		if (liveKeys.has(idKey) || seenArchived.has(idKey)) continue;
		seenArchived.add(idKey);
		combined.push(
			Object.freeze({
				author: archived.author,
				clientOperationId: archived.clientOperationId,
				displayTimeMs: archived.displayTimeMs,
				text: archived.text,
				inWindow: false,
			})
		);
	}
	for (const message of liveMessages) {
		combined.push(
			Object.freeze({
				author: message.author,
				clientOperationId: message.clientOperationId,
				displayTimeMs: message.displayTimeMs,
				text: message.text,
				inWindow: !("inWindow" in message && message.inWindow === false),
			})
		);
	}
	return shippingChatDisplayOrder(combined);
}

/**
 * Creates a bounded, Merkle-verified demand-paging Chat archive history client backed by
 * `@ts-drp/compaction` `createVerifiedArchivePager` (`archive-verified-paging.qnt` +
 * `archive-cold-join-pin.qnt`).
 *
 * Cold join transfers **0 archive segment bytes**; archived pages are fetched on demand,
 * verified against the room's certified `archiveRootDigest`, cached within a strict LRU bound,
 * and resolved through the hot edit/tombstone overlay.
 * @param options - Object identity, peer/mirror transport, segment limits, cache bound, and optional floor.
 * @returns Verified Chat archive history client.
 */
export function createChatArchiveHistoryClient(
	options: ChatArchiveHistoryClientOptions & Readonly<{ readMode: "content-only" }>
): ChatArchiveHistoryClient<VerifiedArchiveContentPage>;
export function createChatArchiveHistoryClient(
	options: ChatArchiveHistoryClientOptions & Readonly<{ readMode?: "full" | undefined }>
): ChatArchiveHistoryClient<VerifiedArchivePage>;
export function createChatArchiveHistoryClient(
	options: ChatArchiveHistoryClientOptions
): ChatArchiveHistoryClient<VerifiedArchivePage | VerifiedArchiveContentPage>;
export function createChatArchiveHistoryClient(
	options: ChatArchiveHistoryClientOptions
): ChatArchiveHistoryClient<VerifiedArchivePage | VerifiedArchiveContentPage> {
	const limits = options.limits ?? CHAT_ARCHIVE_DEFAULT_LIMITS;
	const maxCachePages = options.maxCachePages ?? 8;
	const pagerOptions = {
		objectId: options.objectId,
		maxCachePages,
		limits,
		source: createVerifiedArchivePageSource(options.transport),
		extract: extractArchivedChatRecord,
		...(options.initialFloor === undefined ? {} : { initialFloor: options.initialFloor }),
	};
	const pager: VerifiedArchivePager<ArchivedChatRecordValue> | VerifiedArchiveContentPager<ArchivedChatRecordValue> =
		options.readMode === "content-only"
			? createVerifiedArchiveContentPager<ArchivedChatRecordValue>(pagerOptions)
			: createVerifiedArchivePager<ArchivedChatRecordValue>(pagerOptions);
	// Keeps only the bounded set of currently cached pages mirrored by leafIndex for merge/display.
	const cachedResolved = new Map<number, readonly ArchivedChatHistoryMessage[]>();
	let nextOlderLeafIndex: number | null = null;
	/** The newest page of the walk so far; pages archived since then are loaded before older ones. */
	let newestLoadedLeafIndex: number | null = null;

	/** Forgets what the pager no longer holds. */
	const dropEvicted = (): void => {
		const { cachedLeafIndices, carriedLeafIndices } = pager.inspect();
		const heldLeaves = new Set([...cachedLeafIndices, ...carriedLeafIndices]);
		for (const key of cachedResolved.keys()) {
			if (!heldLeaves.has(key)) cachedResolved.delete(key);
		}
	};

	const refreshOverlays = (): void => {
		for (const [leafIndex, items] of pager.heldItems()) {
			if (cachedResolved.has(leafIndex)) cachedResolved.set(leafIndex, projectVisibleArchivedMessages(items));
		}
	};

	const startFromNewest = (pin: ColdJoinArchivePin): void => {
		cachedResolved.clear();
		newestLoadedLeafIndex = null;
		nextOlderLeafIndex = pin.archiveIndexSize > 0 ? pin.archiveIndexSize - 1 : null;
	};

	// Moves to a certified pin. A reader who has loaded pages keeps them and the place; loadOlderPage connects them.
	const adoptPin = (pin: ColdJoinArchivePin): ColdJoinPinResult => {
		const reading = newestLoadedLeafIndex !== null;
		const result = pager.bootstrap(pin, { carryHeld: reading });
		if (result.ok) {
			if (reading) dropEvicted();
			else startFromNewest(result.pin);
		}
		return result;
	};

	const loadPage = async (
		leafIndex: number,
		continuesHeld = false
	): Promise<ChatArchivePageLoadResult<VerifiedArchivePage | VerifiedArchiveContentPage>> => {
		const result = await pager.getPage(leafIndex, { continuesHeld });
		if (!result.ok) return result;
		const messages = projectVisibleArchivedMessages(result.items);
		cachedResolved.set(leafIndex, messages);
		dropEvicted();
		return Object.freeze({
			ok: true as const,
			fromCache: result.fromCache,
			leafIndex,
			page: result.page,
			messages,
			resolvedItems: result.items,
		});
	};

	const client: ChatArchiveHistoryClient<VerifiedArchivePage | VerifiedArchiveContentPage> = {
		bootstrapFromPin(pin: ColdJoinArchivePin): ColdJoinPinResult {
			return adoptPin(pin);
		},

		async bootstrapFromSession(session, opts = {}): Promise<ColdJoinPinResult> {
			if (session.objectId !== options.objectId) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_PIN_INVALID" as const,
					detail: "session objectId disagrees with archive history client",
				});
			}
			const certifiedRoot = session.archiveRootDigest?.();
			const manifest = await session.readArchiveManifest?.(opts);
			if (manifest === null || manifest === undefined) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_PIN_INVALID" as const,
					detail: "archive manifest is unavailable or disagreed with certified room root",
				});
			}
			if (certifiedRoot !== undefined && manifest.archiveRootDigest !== certifiedRoot) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_PIN_INVALID" as const,
					detail: "manifest archiveRootDigest disagrees with active certified epoch anchor",
				});
			}
			return adoptPin(archiveManifestToColdJoinPin(manifest));
		},

		applyEdit(input): void {
			pager.applyOverlay({
				kind: "edit",
				key: input.key,
				version: input.version,
				value: Object.freeze({
					kind: "message" as const,
					author: input.author,
					clientOperationId: input.clientOperationId,
					displayTimeMs: input.displayTimeMs,
					text: input.text,
					epoch: input.epoch,
					ordinal: input.ordinal,
					vertexDigest: input.vertexDigest,
				}),
			});
			refreshOverlays();
		},

		applyTombstone(input): void {
			pager.applyOverlay({
				kind: "tombstone",
				key: input.key,
				version: input.version,
			});
			refreshOverlays();
		},

		applyOverlay(mutation): void {
			pager.applyOverlay(mutation);
			refreshOverlays();
		},

		loadPage: (leafIndex) => loadPage(leafIndex),

		async loadOlderPage(): Promise<ChatArchivePageLoadResult<VerifiedArchivePage | VerifiedArchiveContentPage>> {
			const pin = pager.inspect().pin;
			if (pin === null) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_NOT_BOOTSTRAPPED" as const,
					detail: "archive history client is not bootstrapped",
				});
			}
			if (newestLoadedLeafIndex !== null && newestLoadedLeafIndex + 1 < pin.archiveIndexSize) {
				const next = newestLoadedLeafIndex + 1;
				const loaded = await loadPage(next, true);
				if (loaded.ok) {
					newestLoadedLeafIndex = next;
					return Object.freeze({ ...loaded, added: true as const });
				}
				if (loaded.code !== "ARCHIVE_NO_LONGER_KEPT" && loaded.code !== "ARCHIVE_ROOT_NOT_EXTENDED") return loaded;
				// The loaded pages are not in the archive any more, or never were in this one: from the newest again.
				const current = pager.inspect().pin ?? pin;
				pager.bootstrap(current);
				startFromNewest(current);
			}
			if (nextOlderLeafIndex === null || nextOlderLeafIndex < 0) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_NO_OLDER_PAGES" as const,
					detail: "all archived pages have been traversed",
				});
			}
			const leafIndex = nextOlderLeafIndex;
			const loaded = await loadPage(leafIndex);
			if (loaded.ok) {
				nextOlderLeafIndex = leafIndex > 0 ? leafIndex - 1 : null;
				newestLoadedLeafIndex ??= leafIndex;
			}
			// A page that is no longer kept is the end of what can be loaded; asking again gives the same answer.
			return loaded;
		},

		async loadPageForOrdinal(
			targetOrdinal: number,
			opts: Readonly<{ hintLeafIndex?: number | undefined }> = {}
		): Promise<ChatArchivePageLoadResult<VerifiedArchivePage | VerifiedArchiveContentPage>> {
			const pin = pager.inspect().pin;
			if (pin === null) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_NOT_BOOTSTRAPPED" as const,
					detail: "archive history client is not bootstrapped",
				});
			}
			if (!Number.isSafeInteger(targetOrdinal) || targetOrdinal < 0 || targetOrdinal > pin.lastArchivedOrdinal) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_UNCOMMITTED" as const,
					detail: `ordinal ${targetOrdinal} is outside archived range 0..${pin.lastArchivedOrdinal}`,
				});
			}
			let low = 0;
			let high = pin.archiveIndexSize - 1;
			// Pages below `low` that are no longer kept: the target may have been in one of them.
			let dropped: ChatArchivePageLoadResult<VerifiedArchivePage | VerifiedArchiveContentPage> | undefined;
			if (
				opts.hintLeafIndex !== undefined &&
				Number.isSafeInteger(opts.hintLeafIndex) &&
				opts.hintLeafIndex >= low &&
				opts.hintLeafIndex <= high
			) {
				const probed = await loadPage(opts.hintLeafIndex);
				if (!probed.ok) {
					if (probed.code !== "ARCHIVE_NO_LONGER_KEPT") return probed;
					dropped = probed;
					low = opts.hintLeafIndex + 1;
				} else if (targetOrdinal >= probed.page.startOrdinal && targetOrdinal <= probed.page.endOrdinal) {
					return probed;
				} else if (targetOrdinal < probed.page.startOrdinal) high = opts.hintLeafIndex - 1;
				else low = opts.hintLeafIndex + 1;
			}
			while (low <= high) {
				const mid = low + Math.floor((high - low) / 2);
				const probed = await loadPage(mid);
				if (!probed.ok) {
					// Only the oldest pages are ever deleted, so the search goes on in the newer half.
					if (probed.code !== "ARCHIVE_NO_LONGER_KEPT") return probed;
					dropped = probed;
					low = mid + 1;
					continue;
				}
				if (targetOrdinal >= probed.page.startOrdinal && targetOrdinal <= probed.page.endOrdinal) {
					return probed;
				}
				if (targetOrdinal < probed.page.startOrdinal) high = mid - 1;
				else low = mid + 1;
			}
			if (dropped !== undefined) return dropped;
			return Object.freeze({
				ok: false as const,
				code: "CERTIFIED_UNAVAILABLE" as const,
				detail: `ordinal ${targetOrdinal} was not located in certified archive leaves`,
			});
		},

		loadedMessages(roomRoot?: string): readonly ArchivedChatHistoryMessage[] {
			if (cachedResolved.size === 0) return Object.freeze([]);
			const { pin, carriedLeafIndices } = pager.inspect();
			const roomMoved = roomRoot !== undefined && roomRoot !== pin?.archiveIndexRoot;
			const all: ArchivedChatHistoryMessage[] = [];
			for (const [leafIndex, list] of cachedResolved) {
				// Derive this on read so an overlay refresh cannot promote a carried page and a successful
				// continuation restores its current verification without fetching the page again.
				if (roomMoved || carriedLeafIndices.includes(leafIndex)) {
					for (const message of list) all.push(Object.freeze({ ...message, earlierCheckpoint: true as const }));
				} else all.push(...list);
			}
			return Object.freeze(all.sort((left, right) => left.ordinal - right.ordinal));
		},

		mergeWithLiveWindow(liveMessages: readonly ShippingChatMessage[]): readonly ShippingChatHistoryMessage[] {
			const all: ArchivedChatHistoryMessage[] = [];
			for (const list of cachedResolved.values()) {
				all.push(...list);
			}
			return mergeChatArchiveWithLiveWindow(liveMessages, all);
		},

		inspect(): ChatArchiveHistoryStats {
			const stats = pager.inspect();
			return Object.freeze({
				...stats,
				loadedLeafIndices: Object.freeze([...cachedResolved.keys()].sort((a, b) => a - b)),
				nextOlderLeafIndex,
			});
		},
	};
	return Object.freeze(client);
}
