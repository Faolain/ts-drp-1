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
import { createBrowserArchiveStorage } from "@ts-drp/storage-browser/archive";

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

/** Open the creator's independent, genesis-bound IndexedDB archive. */
export async function openChatCreatorArchive(
	scope: Readonly<{ databaseName: string; objectId: string; pinnedGenesisAnchorDigest: string }>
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
		capacity: {
			maxArtifactBytes: 1048576,
			maxTotalEncodedBytes: 134217728,
			maxArtifacts: 65536,
			maxAppendArtifacts: 1024,
			maxAppendEncodedBytes: 16777216,
			// Creator maintenance reserves 10x maxControlBytes inside AHE_BOUNDED_READ_LIMITS.maxUnionBytes (768 KiB).
			maxControlBytes: 16384,
			maxReadPageEntries: 64,
			maxReadPageBytes: 4194304,
			maxReadHandles: 4,
			maxQueuedCalls: 16,
		},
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
	  }>
	| Readonly<{
			ok: false;
			code: VerifiedArchivePageErrorCode | "ARCHIVE_NOT_BOOTSTRAPPED" | "ARCHIVE_NO_OLDER_PAGES";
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
	loadOlderPage(): Promise<ChatArchivePageLoadResult<TPage>>;
	loadPageForOrdinal(
		targetOrdinal: number,
		options?: Readonly<{ hintLeafIndex?: number | undefined }>
	): Promise<ChatArchivePageLoadResult<TPage>>;
	loadedMessages(): readonly ArchivedChatHistoryMessage[];
	mergeWithLiveWindow(liveMessages: readonly ShippingChatMessage[]): readonly ShippingChatHistoryMessage[];
	inspect(): ChatArchiveHistoryStats;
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

	const syncCacheMap = (leafIndex: number, messages: readonly ArchivedChatHistoryMessage[]): void => {
		const liveKeys = new Set(pager.inspect().cachedLeafIndices);
		for (const key of cachedResolved.keys()) {
			if (!liveKeys.has(key)) cachedResolved.delete(key);
		}
		if (liveKeys.has(leafIndex)) {
			cachedResolved.set(leafIndex, messages);
		}
	};

	const refreshCachedOverlays = async (): Promise<void> => {
		const leaves = [...pager.inspect().cachedLeafIndices];
		for (const leafIndex of leaves) {
			const hit = await pager.getPage(leafIndex);
			if (hit.ok) {
				cachedResolved.set(leafIndex, projectVisibleArchivedMessages(hit.items));
			}
		}
	};

	const loadPage = async (
		leafIndex: number
	): Promise<ChatArchivePageLoadResult<VerifiedArchivePage | VerifiedArchiveContentPage>> => {
		const result = await pager.getPage(leafIndex);
		if (!result.ok) return result;
		const messages = projectVisibleArchivedMessages(result.items);
		syncCacheMap(leafIndex, messages);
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
			const previousRoot = pager.inspect().pin?.archiveIndexRoot;
			const result = pager.bootstrap(pin);
			if (result.ok) {
				if (previousRoot !== result.pin.archiveIndexRoot) {
					cachedResolved.clear();
				}
				nextOlderLeafIndex = result.pin.archiveIndexSize > 0 ? result.pin.archiveIndexSize - 1 : null;
			}
			return result;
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
			const pin = archiveManifestToColdJoinPin(manifest);
			const previousRoot = pager.inspect().pin?.archiveIndexRoot;
			const result = pager.bootstrap(pin);
			if (result.ok) {
				if (previousRoot !== result.pin.archiveIndexRoot) {
					cachedResolved.clear();
				}
				nextOlderLeafIndex = result.pin.archiveIndexSize > 0 ? result.pin.archiveIndexSize - 1 : null;
			}
			return result;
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
			void refreshCachedOverlays();
		},

		applyTombstone(input): void {
			pager.applyOverlay({
				kind: "tombstone",
				key: input.key,
				version: input.version,
			});
			void refreshCachedOverlays();
		},

		applyOverlay(mutation): void {
			pager.applyOverlay(mutation);
			void refreshCachedOverlays();
		},

		loadPage,

		async loadOlderPage(): Promise<ChatArchivePageLoadResult<VerifiedArchivePage | VerifiedArchiveContentPage>> {
			const pin = pager.inspect().pin;
			if (pin === null) {
				return Object.freeze({
					ok: false as const,
					code: "ARCHIVE_NOT_BOOTSTRAPPED" as const,
					detail: "archive history client is not bootstrapped",
				});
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
			}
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
			if (
				opts.hintLeafIndex !== undefined &&
				Number.isSafeInteger(opts.hintLeafIndex) &&
				opts.hintLeafIndex >= low &&
				opts.hintLeafIndex <= high
			) {
				const probed = await loadPage(opts.hintLeafIndex);
				if (!probed.ok) return probed;
				if (targetOrdinal >= probed.page.startOrdinal && targetOrdinal <= probed.page.endOrdinal) {
					return probed;
				}
				if (targetOrdinal < probed.page.startOrdinal) high = opts.hintLeafIndex - 1;
				else low = opts.hintLeafIndex + 1;
			}
			while (low <= high) {
				const mid = low + Math.floor((high - low) / 2);
				const probed = await loadPage(mid);
				if (!probed.ok) return probed;
				if (targetOrdinal >= probed.page.startOrdinal && targetOrdinal <= probed.page.endOrdinal) {
					return probed;
				}
				if (targetOrdinal < probed.page.startOrdinal) high = mid - 1;
				else low = mid + 1;
			}
			return Object.freeze({
				ok: false as const,
				code: "CERTIFIED_UNAVAILABLE" as const,
				detail: `ordinal ${targetOrdinal} was not located in certified archive leaves`,
			});
		},

		loadedMessages(): readonly ArchivedChatHistoryMessage[] {
			const all: ArchivedChatHistoryMessage[] = [];
			for (const list of cachedResolved.values()) {
				all.push(...list);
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
