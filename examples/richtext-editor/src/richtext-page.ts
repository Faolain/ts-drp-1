/**
 * Shared Live Collaborative Rich-Text Editor page controller:
 * - Drives the `v3-richtext.v1` editor surface + 7 Peritext mark toolbar buttons
 * - Streams `@ts-drp/ephemeral` `wireVersion: 4` live cursors (`54-63 B` wire frames)
 * - Displays live Tombstone `N -> 0` hard epoch compaction HUD + `opfs-sqlite-strict` badge
 * - Exposes live Host Migration controls (`+ Backup 1/2`, `2/3 Quorum`, `3/4 BFT`, `Handoff 1/1`)
 * - Exposes live Phase 7a/7c Version History & Cryptographic Key Erasure panel
 * - Publishes clean `window.__richtextDebug` test hook for real-browser Playwright E2E
 */
import {
	type HostMigrationState,
	isUnsavedV3RoomMove,
	mountV3RoomMoveNotice,
	showV3RoomNoDirectConnectionNotice,
} from "@ts-drp/example-v3-room";
import type { RoomWorkerEphemeralFrame, RoomWorkerEphemeralPublishInput } from "@ts-drp/room-worker";

import { codeMirrorSurface, prosemirrorSurface } from "./native-editors";
import type { ArchivedEpochReadResult } from "./richtext-archive";
import {
	createRichTextSurface,
	type LocalSelectionRange,
	type RichTextSurfaceController,
} from "./richtext-editor-surface";
import type { RichTextLocalEditInput, RichTextRoomSnapshot } from "./richtext-room";
import type { RichTextWorkerNetwork, RichTextWorkerSessionSnapshot } from "./richtext-worker-contract";
import {
	applyRichTextOperation,
	createRichTextEphemeralCursorSync,
	createV3RichTextDescriptor,
	deriveNextAuthorSeq,
	type ProseMirrorStepLike,
	prosemirrorStepsToRichTextOps,
	rebaseDisplacedRichTextOp,
	RICHTEXT_CURSOR_EPHEMERAL_KEY,
	type RichTextEditOperation,
	type RichTextEphemeralChannelLike,
	type RichTextMarkAttrs,
	type RichTextMarkType,
	type RichTextState,
} from "../../../packages/blueprints/dist/src/richtext/index.js";

const PEER_PALETTE = ["#38bdf8", "#f472b6", "#34d399", "#fbbf24", "#a78bfa", "#fb7185"] as const;
const V4_FIXED_HEADER_BYTES = 34;
/** The number of the sender's start: 49 bits as a varint. */
const V4_START_BYTES = 7;
const pageDescriptor = createV3RichTextDescriptor("");
/** The characters of an inserted text that a notice quotes. */
const QUOTED_TEXT = 40;

function describeEdit(edit: unknown): string {
	const op = (edit ?? {}) as Readonly<{ action?: unknown; text?: unknown; insert?: Readonly<{ text?: unknown }> }>;
	const text = op.text ?? op.insert?.text;
	if (typeof text === "string" && text.length > 0) {
		const characters = [...text];
		return `"${characters.slice(0, QUOTED_TEXT).join("")}${characters.length > QUOTED_TEXT ? "..." : ""}"`;
	}
	if (op.action === "addMark" || op.action === "removeMark") return "a formatting change";
	return op.action === "delete" || op.action === "replaceRange" ? "a deletion" : "an edit";
}

export interface RichTextTransportBridge {
	readonly mode: "worker" | "main-thread";
	create(memberEnrollments: string | readonly string[]): Promise<RichTextRoomSnapshot>;
	join(invite: string): Promise<RichTextRoomSnapshot>;
	applyEdit(edit: RichTextLocalEditInput): Promise<Readonly<{ readonly issueMs: number; readonly opCount: number }>>;
	flush(): Promise<void>;
	triggerRollover(): Promise<
		Readonly<{
			readonly epoch: number;
			readonly rolloverMs: number;
			readonly tombstonesBefore: number;
			readonly tombstonesAfter: number;
		}>
	>;
	readArchivedEpoch(epoch: number): Promise<ArchivedEpochReadResult>;
	eraseArchivedEpoch(
		epoch: number
	): Promise<Readonly<{ readonly erasedCount: number; readonly erasedAtMs: number; readonly epoch: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	snapshot(): RichTextRoomSnapshot;
	refresh(): Promise<RichTextRoomSnapshot>;
	session(): Promise<RichTextWorkerSessionSnapshot>;
	close(): Promise<void>;
	sendEphemeral(input: RoomWorkerEphemeralPublishInput): void;
	subscribeEphemeral(listener: (frame: RoomWorkerEphemeralFrame) => void): () => void;
	onProjection(listener: (snapshot: RichTextRoomSnapshot) => void): () => void;
	onNetwork(listener: (network: RichTextWorkerNetwork) => void): () => void;
}

export interface RichTextPageTelemetry {
	readonly mode: "worker" | "main-thread";
	readonly storageBackend: "opfs-sqlite-strict" | "idb-strict";
	readonly crossOriginIsolated: boolean;
	readonly dialable: boolean;
	readonly networkPeers: readonly string[];
	readonly cursorFramesSent: number;
	readonly cursorFramesReceived: number;
	readonly lastSentCursorPayloadBytes: number | null;
	readonly lastSentCursorWireBytes: number | null;
	readonly lastRecvCursorPayloadBytes: number | null;
	readonly lastRecvCursorWireBytes: number | null;
	readonly remoteCursors: Readonly<
		Record<
			string,
			Readonly<{
				readonly name: string;
				readonly color: string;
				readonly epoch: number;
				readonly anchor: number;
				readonly head: number;
				readonly resolvedAnchor: number;
				readonly resolvedHead: number;
			}>
		>
	>;
}

export interface RichTextDebugApi {
	undo(): boolean;
	redo(): boolean;
	snapshot(): RichTextRoomSnapshot;
	refresh(): Promise<RichTextRoomSnapshot>;
	create(memberEnrollments?: string | readonly string[]): Promise<RichTextRoomSnapshot>;
	join(invite: string): Promise<RichTextRoomSnapshot>;
	applyEdit(edit: RichTextLocalEditInput): Promise<Readonly<{ readonly issueMs: number; readonly opCount: number }>>;
	flush(): Promise<void>;
	setCursor(anchor: number, head?: number): Promise<void>;
	triggerRollover(): Promise<
		Readonly<{
			readonly epoch: number;
			readonly rolloverMs: number;
			readonly tombstonesBefore: number;
			readonly tombstonesAfter: number;
		}>
	>;
	readArchivedEpoch(epoch: number): Promise<ArchivedEpochReadResult>;
	eraseArchivedEpoch(
		epoch: number
	): Promise<Readonly<{ readonly erasedCount: number; readonly erasedAtMs: number; readonly epoch: number }>>;
	hostMigrationBackup(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationQuorum2of3(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationBft3of4(targetPeerIds?: readonly string[]): Promise<HostMigrationState>;
	hostMigrationHandoff(targetPeerId?: string): Promise<HostMigrationState>;
	hostMigrationSeal(): Promise<HostMigrationState>;
	telemetry(): RichTextPageTelemetry;
	session(): Promise<RichTextWorkerSessionSnapshot>;
	close(): Promise<void>;
}

declare global {
	interface Window {
		__richtextDebug?: RichTextDebugApi;
	}
}

function varUintBytes(value: number): number {
	let n = Math.max(0, Math.floor(value));
	let len = 1;
	while (n >= 0x80) {
		n = Math.floor(n / 128);
		len += 1;
	}
	return len;
}

/**
 * Exact `@ts-drp/ephemeral` `wireVersion: 4` compact frame bytes for sequenced key `"c"`.
 * @param epoch - Room epoch.
 * @param sequence - Cursor sequence number.
 * @param payloadBytes - Encoded cursor payload size.
 * @returns The complete frame size in bytes.
 */
function computeV4CursorWireBytes(epoch: number, sequence: number, payloadBytes: number): number {
	return (
		V4_FIXED_HEADER_BYTES +
		varUintBytes(epoch) +
		V4_START_BYTES +
		varUintBytes(sequence) +
		1 +
		RICHTEXT_CURSOR_EPHEMERAL_KEY.length +
		payloadBytes
	);
}

function peerColor(peerId: string): string {
	let hash = 2166136261;
	for (let i = 0; i < peerId.length; i += 1) {
		hash ^= peerId.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return PEER_PALETTE[Math.abs(hash) % PEER_PALETTE.length] ?? "#4da6ff";
}

function shortId(value: string): string {
	return value.length <= 12 ? value : `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function requiredEl<T extends HTMLElement>(id: string): T {
	const el = document.getElementById(id);
	if (el === null) throw new Error(`Missing required richtext UI element #${id}`);
	return el as T;
}

function topologyLabel(hm: HostMigrationState): string {
	return hm.topologyLabel;
}

function roleLabel(role: HostMigrationState["localRole"]): string {
	if (role === "leader") return "Leader";
	if (role === "backup") return "Backup";
	return "Member";
}

/**
 * @param bridge - Transport and room controls for the editor.
 * @returns A function that unmounts the page.
 */
export function mountRichTextPage(bridge: RichTextTransportBridge): () => void {
	const roleBadge = requiredEl<HTMLSpanElement>("roleBadge");
	const storageBadge = requiredEl<HTMLSpanElement>("storageBadge");
	const peerIdValue = requiredEl<HTMLSpanElement>("peerIdValue");
	const peersCountValue = requiredEl<HTMLSpanElement>("peersCountValue");
	const epochValue = requiredEl<HTMLSpanElement>("epochValue");
	const runsValue = requiredEl<HTMLSpanElement>("runsValue");
	const tombstonesValue = requiredEl<HTMLSpanElement>("tombstonesValue");
	const tombstoneDeltaValue = requiredEl<HTMLSpanElement>("tombstoneDeltaValue");
	const stateBytesValue = requiredEl<HTMLSpanElement>("stateBytesValue");
	const cursorWireValue = requiredEl<HTMLSpanElement>("cursorWireValue");
	const cursorFramesValue = requiredEl<HTMLSpanElement>("cursorFramesValue");

	const enrollmentText = requiredEl<HTMLTextAreaElement>("enrollmentText");
	const copyEnrollmentBtn = requiredEl<HTMLButtonElement>("copyEnrollmentBtn");
	const memberEnrollmentsInput = requiredEl<HTMLTextAreaElement>("memberEnrollmentsInput");
	const createRoomBtn = requiredEl<HTMLButtonElement>("createRoomBtn");
	const inviteText = requiredEl<HTMLTextAreaElement>("inviteText");
	const copyInviteBtn = requiredEl<HTMLButtonElement>("copyInviteBtn");
	const joinInviteInput = requiredEl<HTMLTextAreaElement>("joinInviteInput");
	const joinRoomBtn = requiredEl<HTMLButtonElement>("joinRoomBtn");
	const statusBanner = requiredEl<HTMLDivElement>("statusBanner");

	const editorEl = requiredEl<HTMLDivElement>("editorSurface");
	const cursorOverlayEl = requiredEl<HTMLDivElement>("cursorOverlay");
	const selectionReadout = requiredEl<HTMLSpanElement>("selectionReadout");
	const rolloverBtn = requiredEl<HTMLButtonElement>("rolloverBtn");
	const displayNameInput = requiredEl<HTMLInputElement>("displayNameInput");

	const hmTopologyPill = requiredEl<HTMLSpanElement>("hmTopologyPill");
	const hmEpochValue = requiredEl<HTMLSpanElement>("hmEpochValue");
	const hmRolePill = requiredEl<HTMLSpanElement>("hmRolePill");
	const hmFailoverBadge = requiredEl<HTMLSpanElement>("hmFailoverBadge");

	const storageNotice = requiredEl<HTMLDivElement>("storageNotice");
	const showMoveProblems = mountV3RoomMoveNotice(requiredEl<HTMLDivElement>("moveNotice"), {
		describe: ({ op }) => describeEdit(op),
		whenUnsaved: "Copy your text and the room invite, then reload the page and join again.",
	});
	const readOnlyNotice = requiredEl<HTMLDivElement>("readOnlyNotice");
	const archiveRootValue = requiredEl<HTMLSpanElement>("archiveRootValue");
	const archiveListEl = requiredEl<HTMLDivElement>("archiveList");
	const archivePreviewEl = requiredEl<HTMLDivElement>("archivePreview");

	const markButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-mark-type]"));

	let currentSnap = bridge.snapshot();
	const unsaved = (): boolean => currentSnap.moveProblems.some(isUnsavedV3RoomMove);
	const writable = (): boolean =>
		currentSnap.ready &&
		currentSnap.hostMigration.readOnlyNotice === null &&
		currentSnap.storageNotice === null &&
		!unsaved();
	let latestNetwork: RichTextWorkerNetwork = {
		peerId: currentSnap.localPeerId,
		peers: [],
		dialable: false,
		directNotice: null,
	};
	let cursorFramesSent = 0;
	let cursorFramesReceived = 0;
	let lastSentCursorPayloadBytes: number | null = null;
	let lastSentCursorWireBytes: number | null = null;
	let lastRecvCursorPayloadBytes: number | null = null;
	let lastRecvCursorWireBytes: number | null = null;
	let editQueue: Promise<unknown> = Promise.resolve();
	let disposed = false;

	const localColor = peerColor(currentSnap.localPeerId);
	const defaultName = `Peer-${currentSnap.localPeerId.slice(-4)}`;
	displayNameInput.value = defaultName;

	const setStatus = (text: string, isError = false): void => {
		statusBanner.textContent = text;
		statusBanner.classList.toggle("error", isError);
	};

	const ephemeralAdapter: RichTextEphemeralChannelLike = {
		publish: (input) => {
			if (!currentSnap.ready) return Promise.resolve(false);
			cursorFramesSent += 1;
			lastSentCursorPayloadBytes = input.payload.byteLength;
			lastSentCursorWireBytes = computeV4CursorWireBytes(currentSnap.epoch, cursorFramesSent, input.payload.byteLength);
			bridge.sendEphemeral({
				class: input.class,
				key: input.key,
				payload: input.payload,
			});
			renderHud();
			return Promise.resolve(true);
		},
		subscribe: (listener) =>
			bridge.subscribeEphemeral((frame) => {
				if (frame.key === RICHTEXT_CURSOR_EPHEMERAL_KEY) {
					cursorFramesReceived += 1;
					lastRecvCursorPayloadBytes = frame.payload.byteLength;
					lastRecvCursorWireBytes = computeV4CursorWireBytes(
						currentSnap.epoch,
						frame.sequence ?? cursorFramesReceived,
						frame.payload.byteLength
					);
				}
				listener(frame);
			}),
	};

	let cursorSync = createRichTextEphemeralCursorSync(ephemeralAdapter, {
		color: localColor,
		name: defaultName,
		getState: () => currentSnap.richTextState,
		onRemoteCursor: () => {
			surface.renderRemoteCursors(cursorSync.getPeerCursors(currentSnap.richTextState));
			renderHud();
		},
	});

	const rebuildCursorSync = (): void => {
		const nextName = displayNameInput.value.trim() || defaultName;
		cursorSync.close();
		cursorSync = createRichTextEphemeralCursorSync(ephemeralAdapter, {
			color: localColor,
			name: nextName,
			getState: () => currentSnap.richTextState,
			onRemoteCursor: () => {
				surface.renderRemoteCursors(cursorSync.getPeerCursors(currentSnap.richTextState));
				renderHud();
			},
		});
	};
	displayNameInput.addEventListener("change", rebuildCursorSync);

	const pendingOptimisticBatches = new Set<readonly RichTextEditOperation[]>();

	const enqueueEdit = (
		edit: RichTextLocalEditInput
	): Promise<Readonly<{ readonly issueMs: number; readonly opCount: number }>> => {
		const precomputed = edit.kind === "precomputedOps" ? edit.ops : undefined;
		if (precomputed !== undefined) {
			pendingOptimisticBatches.add(precomputed);
		}
		const task = editQueue
			.then(() => bridge.applyEdit(edit))
			.finally(() => {
				if (precomputed !== undefined) {
					pendingOptimisticBatches.delete(precomputed);
				}
			});
		editQueue = task.catch((error: unknown) => {
			if (precomputed !== undefined) {
				pendingOptimisticBatches.delete(precomputed);
				syncOptimisticState(currentSnap);
				renderEditorView();
			}
			setStatus(`Edit failed: ${error instanceof Error ? error.message : String(error)}`, true);
		});
		return task;
	};

	let optimisticState = currentSnap.richTextState;
	// Never goes back, also not when an epoch change takes the numbers out of the document (richtext-room.ts).
	let optimisticSeq = currentSnap.authorSeqFloor;

	const syncOptimisticState = (snap: RichTextRoomSnapshot): void => {
		let nextState = snap.richTextState;
		if (pendingOptimisticBatches.size > 0) {
			for (const batch of pendingOptimisticBatches) {
				for (const op of batch) {
					try {
						const opToApply = op.sourceEpoch === nextState.epoch ? op : rebaseDisplacedRichTextOp(nextState, op);
						if (opToApply !== null) {
							nextState = applyRichTextOperation(nextState, opToApply);
						}
					} catch {
						// Op will be rebased by the worker against the authoritative state.
					}
				}
			}
		}
		optimisticState = nextState;
		optimisticSeq = Math.max(optimisticSeq, snap.authorSeqFloor, deriveNextAuthorSeq(nextState, snap.localAuthor));
	};

	const renderEditorView = (): void => {
		const viewState = pendingOptimisticBatches.size > 0 ? optimisticState : currentSnap.richTextState;
		const viewText =
			pendingOptimisticBatches.size > 0 ? pageDescriptor.getVisibleText(viewState) : currentSnap.visibleText;
		const viewMarks = pendingOptimisticBatches.size > 0 ? pageDescriptor.getMarks(viewState) : currentSnap.marks;
		surface.render(viewState, viewText, viewMarks, cursorSync.getPeerCursors(viewState));
	};

	const enqueueAnchoredSteps = (
		steps: readonly ProseMirrorStepLike[],
		displayedState: RichTextState | null = null
	): RichTextState | undefined => {
		if (steps.length === 0) return;
		if (!writable()) {
			renderEditorView();
			return;
		}
		const anchorState = displayedState ?? optimisticState;
		const baseSeq = Math.max(optimisticSeq, deriveNextAuthorSeq(anchorState, currentSnap.localAuthor));
		let converted: ReturnType<typeof prosemirrorStepsToRichTextOps>;
		try {
			converted = prosemirrorStepsToRichTextOps(anchorState, currentSnap.localAuthor, baseSeq, steps);
		} catch (error) {
			syncOptimisticState(currentSnap);
			renderEditorView();
			setStatus(`Edit rejected: ${error instanceof Error ? error.message : String(error)}`, true);
			return;
		}
		if (converted.ops.length === 0) {
			renderEditorView();
			return;
		}
		if (anchorState === optimisticState) {
			optimisticState = converted.nextState;
		} else {
			let merged = optimisticState;
			for (const op of converted.ops) {
				const opToApply = op.sourceEpoch === merged.epoch ? op : rebaseDisplacedRichTextOp(merged, op);
				if (opToApply !== null) {
					merged = applyRichTextOperation(merged, opToApply);
				}
			}
			optimisticState = merged;
		}
		optimisticSeq = Math.max(converted.nextSeq, deriveNextAuthorSeq(optimisticState, currentSnap.localAuthor));
		void enqueueEdit({ kind: "precomputedOps", ops: converted.ops });
		renderEditorView();
		return converted.nextState;
	};

	const publishSelectionCursor = (sel: LocalSelectionRange): void => {
		selectionReadout.textContent =
			sel.start === sel.end ? `Ln offset ${sel.head}` : `Selected [${sel.start}..${sel.end})`;
		if (!currentSnap.ready) return;
		const viewState = pendingOptimisticBatches.size > 0 ? optimisticState : currentSnap.richTextState;
		void cursorSync.publishCursor(viewState, sel.anchor, sel.head);
	};

	const editor = new URLSearchParams(location.search).get("editor");
	const native =
		editor === "prosemirror" ? prosemirrorSurface : editor === "codemirror" ? codeMirrorSurface : undefined;
	const createSurface = (): RichTextSurfaceController =>
		native
			? native({
					editorEl,
					author: currentSnap.localAuthor,
					initialSeq: optimisticSeq,
					ready: writable,
					onSelectionChange: publishSelectionCursor,
					commit(ops, state, nextSeq) {
						optimisticState = state;
						optimisticSeq = nextSeq;
						void enqueueEdit({ kind: "precomputedOps", ops });
					},
				})
			: createRichTextSurface({
					editorEl,
					cursorOverlayEl,
					onLocalSteps: enqueueAnchoredSteps,
					onSelectionChange: (sel) => {
						publishSelectionCursor(sel);
					},
				});

	let surface = createSurface();

	const renderArchivePanel = (): void => {
		const archive = currentSnap.archive;
		archiveRootValue.textContent =
			archive.archiveRootDigest === null
				? "No closed epochs yet"
				: `Merkle Root: ${archive.archiveRootDigest.slice(0, 14)}... (${archive.treeSize} seg${archive.treeSize === 1 ? "" : "s"})`;
		archiveListEl.replaceChildren();
		if (archive.entries.length === 0) {
			const empty = document.createElement("div");
			empty.className = "archive-empty";
			empty.textContent = "Seal & compact an epoch to create a drp-columnar-v1 v2 AES-256-GCM archive segment.";
			archiveListEl.appendChild(empty);
			return;
		}
		for (const entry of archive.entries) {
			const row = document.createElement("div");
			row.className = `archive-row${entry.erased ? " erased" : ""}`;
			row.dataset.testid = `archive-epoch-${entry.epoch}`;

			const meta = document.createElement("div");
			meta.className = "archive-meta";
			const title = document.createElement("div");
			title.className = "archive-title";
			title.textContent = `Epoch ${entry.epoch} · ${entry.textLength} chars · ${entry.markCount} marks`;
			const bytesLine = document.createElement("div");
			bytesLine.className = "archive-bytes";
			bytesLine.textContent = `v2 content: ${entry.v2ContentBytes} B (raw v1: ${entry.rawV1Bytes} B) · ${
				entry.erased ? "DEK ERASED (7c)" : "RFC 9162 Merkle Verified"
			}`;
			meta.append(title, bytesLine);

			const actions = document.createElement("div");
			actions.className = "archive-actions";

			const inspectBtn = document.createElement("button");
			inspectBtn.type = "button";
			inspectBtn.className = "btn-sm";
			inspectBtn.dataset.testid = `btn-inspect-epoch-${entry.epoch}`;
			inspectBtn.textContent = entry.erased ? "Verify Erasure" : "Inspect (v2)";
			inspectBtn.addEventListener("click", () => {
				void handleInspectEpoch(entry.epoch);
			});

			const eraseBtn = document.createElement("button");
			eraseBtn.type = "button";
			eraseBtn.className = "btn-sm btn-danger";
			eraseBtn.dataset.testid = `btn-erase-epoch-${entry.epoch}`;
			eraseBtn.disabled = entry.erased;
			eraseBtn.textContent = entry.erased ? "Erased" : "Erase Key (7c)";
			eraseBtn.addEventListener("click", () => {
				void handleEraseEpoch(entry.epoch);
			});

			actions.append(inspectBtn, eraseBtn);
			row.append(meta, actions);
			archiveListEl.appendChild(row);
		}
	};

	const renderArchivePreview = (result: ArchivedEpochReadResult): void => {
		archivePreviewEl.dataset.status = result.status;
		archivePreviewEl.dataset.epoch = String(result.epoch);
		archivePreviewEl.dataset.merkleVerified = String(result.merkleVerified);
		archivePreviewEl.replaceChildren();

		const header = document.createElement("div");
		header.className = "archive-preview-header";
		header.textContent =
			result.status === "ok"
				? `Epoch ${result.epoch} · Merkle Proof: ${result.merkleVerified ? "PASS" : "FAIL"} · ${result.contentChunkBytes} B content-only`
				: result.status === "erased"
					? `Epoch ${result.epoch} · CRYPTOGRAPHICALLY ERASED · Merkle Proof: ${result.merkleVerified ? "PASS" : "FAIL"}`
					: `Epoch ${result.epoch} · Error`;

		const body = document.createElement("div");
		body.className = "archive-preview-body";
		body.textContent =
			result.status === "ok"
				? result.text && result.text.length > 0
					? result.text
					: "(empty document)"
				: result.message;

		archivePreviewEl.append(header, body);
	};

	const handleInspectEpoch = async (epoch: number): Promise<ArchivedEpochReadResult> => {
		const res = await bridge.readArchivedEpoch(epoch);
		renderArchivePreview(res);
		setStatus(res.message, res.status === "error");
		return res;
	};

	const handleEraseEpoch = async (
		epoch: number
	): Promise<Readonly<{ readonly erasedCount: number; readonly erasedAtMs: number; readonly epoch: number }>> => {
		const res = await bridge.eraseArchivedEpoch(epoch);
		await bridge.refresh();
		const check = await bridge.readArchivedEpoch(epoch);
		renderArchivePreview(check);
		if (check.status === "erased" && check.merkleVerified) {
			setStatus(`Phase 7c DEK erased for Epoch ${epoch} (${res.erasedCount} key shredded; fail-closed verified).`);
		} else {
			setStatus(`Phase 7c erasure verification failed for Epoch ${epoch}: ${check.message}`, true);
		}
		return res;
	};

	const renderHostMigration = (): void => {
		const hm = currentSnap.hostMigration;
		hmTopologyPill.textContent = topologyLabel(hm);
		hmEpochValue.textContent = `Ep ${hm.epoch} · ${hm.signerIds.length} signer${hm.signerIds.length === 1 ? "" : "s"}`;
		hmRolePill.textContent = roleLabel(hm.localRole);
		// With nobody present who can close the room's epochs there is no host, whatever the local role.
		const viewOnly = hm.readOnlyNotice !== null;
		readOnlyNotice.hidden = !viewOnly;
		readOnlyNotice.textContent = hm.readOnlyNotice ?? "";
		hmFailoverBadge.hidden = !hm.failoverActive || viewOnly;
	};

	const renderHud = (): void => {
		roleBadge.textContent = currentSnap.role.toUpperCase();
		storageBadge.textContent = currentSnap.storageBackend;
		showMoveProblems(currentSnap.moveProblems);
		// A failed save is final for this visit: do not also promise a retry.
		storageNotice.hidden = currentSnap.storageNotice === null || unsaved();
		storageNotice.textContent = currentSnap.storageNotice ?? "";
		peerIdValue.textContent = shortId(currentSnap.localPeerId);
		peersCountValue.textContent = `${currentSnap.connectedRoomPeers.length} room / ${latestNetwork.peers.length} net`;
		epochValue.textContent = String(currentSnap.epoch);
		runsValue.textContent = String(currentSnap.activeRuns);
		tombstonesValue.textContent = String(currentSnap.tombstones);
		tombstonesValue.classList.toggle("has-tombstones", currentSnap.tombstones > 0);
		tombstoneDeltaValue.textContent =
			currentSnap.lastTombstonesBeforeCompaction === null
				? "0 cuts"
				: `${currentSnap.lastTombstonesBeforeCompaction} -> ${currentSnap.tombstones}`;
		stateBytesValue.textContent = `${currentSnap.canonicalStateBytes} B`;

		const wireBytes = lastRecvCursorWireBytes ?? lastSentCursorWireBytes;
		const payloadBytes = lastRecvCursorPayloadBytes ?? lastSentCursorPayloadBytes;
		cursorWireValue.textContent =
			wireBytes === null ? "v4 idle" : `${wireBytes} B wire (${payloadBytes ?? 0} B payload)`;
		cursorFramesValue.textContent = `${cursorFramesSent} tx / ${cursorFramesReceived} rx`;

		enrollmentText.value = currentSnap.enrollment;
		inviteText.value = currentSnap.invite;

		const isActiveHost = currentSnap.role === "creator" || currentSnap.hostMigration.localRole === "leader";
		rolloverBtn.disabled = !writable() || !isActiveHost;
		editorEl.contentEditable = !native && writable() ? "true" : "false";
		editorEl.classList.toggle("disabled", !writable());

		renderHostMigration();
		renderArchivePanel();
	};

	const applySnapshot = (snap: RichTextRoomSnapshot): void => {
		const opening = snap.authorSeqFloor !== currentSnap.authorSeqFloor;
		currentSnap = snap;
		syncOptimisticState(snap);
		// Native bindings capture their initial number at construction, before the first room is open.
		if (native && opening) {
			surface.destroy();
			surface = createSurface();
		}
		renderEditorView();
		renderHud();
	};

	// Formatting toolbar for all 7 Peritext mark types.
	for (const button of markButtons) {
		button.addEventListener("click", () => {
			if (!writable()) return;
			const markType = button.dataset.markType as RichTextMarkType | undefined;
			if (markType === undefined) return;
			const sel = surface.getSelection();
			if (sel.end <= sel.start) {
				setStatus("Select a range of text first to toggle formatting.", true);
				return;
			}
			const activeMarks =
				pendingOptimisticBatches.size > 0 ? pageDescriptor.getMarks(optimisticState) : currentSnap.marks;
			const existingMark = activeMarks.find((m) => m.markType === markType && m.start <= sel.start && m.end >= sel.end);
			let op: RichTextEditOperation;
			if (existingMark !== undefined) {
				// Remove existing mark directly using its existing attrs without prompting for fresh attrs.
				op = pageDescriptor.createRemoveMarkOp(
					optimisticState,
					currentSnap.localAuthor,
					optimisticSeq,
					sel.start,
					sel.end,
					markType,
					existingMark.attrs
				);
			} else {
				let attrs: RichTextMarkAttrs | undefined;
				if (markType === "link") {
					const href = window.prompt("Link URL (https://...)", "https://drp.tech")?.trim();
					if (!href) return;
					attrs = { href };
				} else if (markType === "comment") {
					const commentId = window.prompt("Comment ID", `c-${Date.now() % 10_000}`)?.trim();
					if (!commentId) return;
					attrs = { commentId };
				}
				op = pageDescriptor.createAddMarkOp(
					optimisticState,
					currentSnap.localAuthor,
					optimisticSeq,
					sel.start,
					sel.end,
					markType,
					attrs
				);
			}
			optimisticState = applyRichTextOperation(optimisticState, op);
			optimisticSeq += 1;
			void enqueueEdit({ kind: "precomputedOps", ops: [op] });
			renderEditorView();
		});
	}

	copyEnrollmentBtn.addEventListener("click", () => {
		void navigator.clipboard?.writeText(enrollmentText.value).catch(() => undefined);
		setStatus("Copied enrollment to clipboard.");
	});

	copyInviteBtn.addEventListener("click", () => {
		void navigator.clipboard?.writeText(inviteText.value).catch(() => undefined);
		setStatus("Copied room invite to clipboard.");
	});

	createRoomBtn.addEventListener("click", () => {
		createRoomBtn.disabled = true;
		setStatus("Creating v3-richtext.v1 room...");
		void bridge
			.create(memberEnrollmentsInput.value)
			.then((snap) => {
				applySnapshot(snap);
				setStatus(`Created room on ${snap.storageBackend}. Copy Invite and paste in Member tab.`);
			})
			.catch((error: unknown) => {
				setStatus(`Create failed: ${error instanceof Error ? error.message : String(error)}`, true);
			})
			.finally(() => {
				createRoomBtn.disabled = false;
			});
	});

	joinRoomBtn.addEventListener("click", () => {
		joinRoomBtn.disabled = true;
		setStatus("Joining v3-richtext.v1 room...");
		void bridge
			.join(joinInviteInput.value)
			.then((snap) => {
				applySnapshot(snap);
				setStatus(`Joined room on ${snap.storageBackend}. Ready for collaborative editing!`);
			})
			.catch((error: unknown) => {
				setStatus(`Join failed: ${error instanceof Error ? error.message : String(error)}`, true);
			})
			.finally(() => {
				joinRoomBtn.disabled = false;
			});
	});

	rolloverBtn.addEventListener("click", () => {
		rolloverBtn.disabled = true;
		setStatus("Sealing epoch & running zero-tombstone hard compaction...");
		void bridge
			.triggerRollover()
			.then((res) => {
				setStatus(
					`Compacted to Epoch ${res.epoch} in ${res.rolloverMs} ms — tombstones ${res.tombstonesBefore} -> ${res.tombstonesAfter}!`
				);
			})
			.catch((error: unknown) => {
				setStatus(`Rollover failed: ${error instanceof Error ? error.message : String(error)}`, true);
			})
			.finally(() => {
				renderHud();
			});
	});

	const stopProjection = bridge.onProjection((snap) => {
		if (!disposed) applySnapshot(snap);
	});
	const stopNetwork = bridge.onNetwork((net) => {
		if (disposed) return;
		latestNetwork = net;
		showV3RoomNoDirectConnectionNotice(net.directNotice);
		renderHud();
	});

	// Periodic lightweight v4 cursor heartbeat when connected so remote peers immediately see presence.
	const cursorHeartbeat = setInterval(() => {
		if (disposed || !currentSnap.ready || currentSnap.connectedRoomPeers.length === 0) return;
		const sel = surface.getSelection();
		void cursorSync.publishCursor(currentSnap.richTextState, sel.anchor, sel.head);
	}, 1_000);

	// Keep the document available for copying when a background save fails.
	let closing = false;
	const flushBestEffort = (): void => {
		if (closing || !currentSnap.ready) return;
		void bridge.flush().catch(() => {
			if (!disposed && !closing) setStatus("Could not save your recent edits. Keep a copy before leaving.", true);
		});
	};
	const onVisibilityChange = (): void => {
		if (document.visibilityState === "hidden") flushBestEffort();
	};
	document.addEventListener("visibilitychange", onVisibilityChange);
	window.addEventListener("pagehide", flushBestEffort);

	const telemetry = (): RichTextPageTelemetry => {
		const resolved = cursorSync.getPeerCursors(currentSnap.richTextState);
		const remoteCursors: Record<
			string,
			Readonly<{
				readonly name: string;
				readonly color: string;
				readonly epoch: number;
				readonly anchor: number;
				readonly head: number;
				readonly resolvedAnchor: number;
				readonly resolvedHead: number;
			}>
		> = {};
		for (const [sender, c] of resolved.entries()) {
			remoteCursors[sender] = Object.freeze({
				name: c.name,
				color: c.color,
				epoch: c.epoch,
				anchor: c.anchor,
				head: c.head,
				resolvedAnchor: c.resolvedAnchor,
				resolvedHead: c.resolvedHead,
			});
		}
		return Object.freeze({
			mode: bridge.mode,
			storageBackend: currentSnap.storageBackend,
			crossOriginIsolated: currentSnap.crossOriginIsolated,
			dialable: latestNetwork.dialable,
			networkPeers: latestNetwork.peers,
			cursorFramesSent,
			cursorFramesReceived,
			lastSentCursorPayloadBytes,
			lastSentCursorWireBytes,
			lastRecvCursorPayloadBytes,
			lastRecvCursorWireBytes,
			remoteCursors: Object.freeze(remoteCursors),
		});
	};

	window.__richtextDebug = Object.freeze({
		undo: () => surface.undo(),
		redo: () => surface.redo(),
		snapshot: () => currentSnap,
		refresh: async () => {
			const next = await bridge.refresh();
			applySnapshot(next);
			return next;
		},
		create: async (enrollments = "") => {
			const snap = await bridge.create(enrollments);
			applySnapshot(snap);
			return snap;
		},
		join: async (inv: string) => {
			const snap = await bridge.join(inv);
			applySnapshot(snap);
			return snap;
		},
		applyEdit: (edit: RichTextLocalEditInput) => enqueueEdit(edit),
		flush: async () => {
			await editQueue.catch(() => undefined);
			await bridge.flush();
		},
		setCursor: async (anchor: number, head = anchor) => {
			surface.setSelection(anchor, head);
			if (currentSnap.ready) {
				await cursorSync.publishCursor(currentSnap.richTextState, anchor, head);
			}
		},
		triggerRollover: () => bridge.triggerRollover(),
		readArchivedEpoch: (epoch: number) => handleInspectEpoch(epoch),
		eraseArchivedEpoch: (epoch: number) => handleEraseEpoch(epoch),
		hostMigrationBackup: (targetPeerId?: string) => bridge.hostMigrationBackup(targetPeerId),
		hostMigrationQuorum2of3: (targetPeerIds?: readonly string[]) => bridge.hostMigrationQuorum2of3(targetPeerIds),
		hostMigrationBft3of4: (targetPeerIds?: readonly string[]) => bridge.hostMigrationBft3of4(targetPeerIds),
		hostMigrationHandoff: (targetPeerId?: string) => bridge.hostMigrationHandoff(targetPeerId),
		hostMigrationSeal: () => bridge.hostMigrationSeal(),
		telemetry,
		session: () => bridge.session(),
		close: () => {
			closing = true;
			return bridge.close().catch((error: unknown) => {
				setStatus("Could not confirm the final save. Recent edits may be missing when you reopen the document.", true);
				throw error;
			});
		},
	});

	applySnapshot(currentSnap);

	return (): void => {
		disposed = true;
		document.removeEventListener("visibilitychange", onVisibilityChange);
		window.removeEventListener("pagehide", flushBestEffort);
		clearInterval(cursorHeartbeat);
		stopProjection();
		stopNetwork();
		cursorSync.close();
		surface.destroy();
		displayNameInput.removeEventListener("change", rebuildCursorSync);
		delete window.__richtextDebug;
	};
}
