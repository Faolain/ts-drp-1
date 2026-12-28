/**
 * The Chat page's rendering and input, whichever runtime hosts the room (a room worker by default,
 * the main thread with `?mainThread`): the views it renders are chat-room.ts's, and its controls call
 * the room through ChatPageRoom.
 */
import {
	type PresencePort,
	showV3RoomNoDirectConnectionNotice,
	trackPresence,
	V3RoomBusy,
	V3RoomNotReachingHost,
	V3RoomReadOnly,
	V3RoomStorageFull,
	V3RoomSuccessorUnavailable,
} from "@ts-drp/example-v3-room";

import { attach, createManifest, readAttachment, verifyManifest } from "./attachment";
import type { PrivacyAction } from "./chat-keys";
import type {
	ChatHeadFactory,
	ChatNetworkView,
	ChatOpenOptions,
	ChatOpenRole,
	ChatSendOutcome,
	ChatSettlementApproval,
	ChatStatusState,
	ChatSuccessorPublisher,
	ChatView,
} from "./chat-room";
import { renderShareHints } from "./chat-share-view";
import { setupCopyButton } from "./util/clipboard";
import { createPeerNameElement, formatPeerItem, shortenId, styleMessageElement } from "./util/peerIdentity";
import { initializeToastContainer, showToast, ToastType } from "./util/toast";
import { chatArchiveMessageKey } from "./v3-chat-message";

/**
 * The page's network session diagnostics. On the main thread it is the modular session itself; with
 * the room in a worker, `snapshot()` is the worker's last published summary (peer id and relay
 * reservations) and `diagnostics()` reads the whole snapshot from the worker.
 */
export interface ChatSessionGlobal {
	snapshot(): Readonly<{ peerId: string; relayReservations: readonly unknown[] }>;
}

declare global {
	interface Window {
		__TS_DRP_CHAT_ROOM_HEAD_AUTHORITY_FOR_OPEN__?: ChatHeadFactory;
		__TS_DRP_CHAT_SETTLEMENT_SOURCE_APPROVAL__?: ChatSettlementApproval;
		__TS_DRP_CHAT_SESSION__?: ChatSessionGlobal;
		/**
		 * Test override of the creator's successor announcement. By default the room's successor
		 * delivery (examples/v3-room) announces each adopted offer to the room's members over the
		 * node and answers their requests (a joiner must follow a checkpoint before it can send);
		 * with this hook, the hook receives the offers instead and the room announces nothing.
		 */
		__TS_DRP_CHAT_SUCCESSOR_PUBLISHER__?: ChatSuccessorPublisher;
	}
}

/** The room as the page's controls reach it. */
export interface ChatPageRoom {
	readonly presence: PresencePort;
	open(
		operation: "create" | "join",
		invite: string,
		options?: ChatOpenOptions
	): Promise<Readonly<{ view: ChatView; role: ChatOpenRole }>>;
	loadOlderArchivePage(): Promise<string>;
	privacy(action: PrivacyAction): Promise<string>;
	send(text: string, encrypted?: boolean): Promise<ChatSendOutcome>;
	changeWriter(kind: "grant" | "revoke", target: string): Promise<boolean>;
}

/**
 * Display the connection status.
 * @param message - Text to show.
 * @param state - Connection state used for styling.
 */
export function status(message: string, state: ChatStatusState | "sending"): void {
	const element = document.getElementById("chatStatus") as HTMLElement;
	element.textContent = message;
	element.dataset.state = state;
}

/** The per-device Writer-replica mark, in the page's localStorage (chat-room.ts's ChatRoomHost). */
export const writerReplicaStorage = Object.freeze({
	read(key: string): boolean {
		try {
			return localStorage.getItem(key) === "1";
		} catch {
			return false;
		}
	},
	mark(key: string, writer: boolean): void {
		try {
			if (writer) localStorage.setItem(key, "1");
			else localStorage.removeItem(key);
		} catch {
			// Storage refused: the next open tries the other acquisition.
		}
	},
});

function setupCollapsibleSections(): void {
	const toggle = document.getElementById("infoToggle");
	const container = document.querySelector(".info-container");
	if (toggle === null || container === null) return;
	const updateLabel = (): void => {
		const label = toggle.querySelector(".toggle-text");
		if (label !== null)
			label.textContent = container.classList.contains("expanded") ? "Hide Connection Info" : "Show Connection Info";
	};
	toggle.addEventListener("click", () => {
		container.classList.toggle("expanded");
		updateLabel();
	});
	const resize = (): void => {
		container.classList.toggle("expanded", window.innerWidth > 767);
		updateLabel();
	};
	resize();
	window.addEventListener("resize", resize);
}

function renderPeerList(id: string, peers: readonly string[]): void {
	(document.getElementById(id) as HTMLElement).replaceChildren(...peers.map((peer) => formatPeerItem(peer)));
}

/** The page's state and its rendering of the room's views. */
export interface ChatPage {
	/** Renders a chat view (open, projection, reopen). */
	view(next: ChatView): void;
	/** Renders the peer panel. */
	network(next: ChatNetworkView): void;
	/** Binds the controls to the room and enables them (once the node is dialable). */
	bind(room: ChatPageRoom): void;
	/** The page is unloading: no more opens, sends or membership changes. */
	unload(): void;
}

/**
 * Bind the room controls and message list.
 * @returns The page controller.
 */
export function createChatPage(): ChatPage {
	initializeToastContainer();
	setupCollapsibleSections();
	const createButton = document.getElementById("createRoom") as HTMLButtonElement;
	const joinButton = document.getElementById("joinRoom") as HTMLButtonElement;
	const sendButton = document.getElementById("sendMessage") as HTMLButtonElement;
	const roomInput = document.getElementById("roomInput") as HTMLInputElement;
	const messageInput = document.getElementById("messageInput") as HTMLInputElement;
	const membershipPanel = document.getElementById("membershipPanel") as HTMLElement;
	const memberInput = document.getElementById("memberInput") as HTMLInputElement;
	const grantButton = document.getElementById("grantWriter") as HTMLButtonElement;
	const revokeButton = document.getElementById("revokeWriter") as HTMLButtonElement;

	let current: ChatView | undefined;
	let presence: ReturnType<typeof trackPresence> | undefined;
	const events = new AbortController();
	let room: ChatPageRoom | undefined;
	let renderedRoomId: string | undefined;
	let openTask: Promise<void> | undefined;
	let issueTask: Promise<void> | undefined;
	let memberTask: Promise<void> | undefined;
	let closing = false;
	let disposeCopy: (() => void) | undefined;

	const input = (id: string): HTMLInputElement => document.getElementById(id) as HTMLInputElement;
	const transfer = document.getElementById("transfer") as HTMLTextAreaElement;
	const privacy = async (action: PrivacyAction): Promise<void> => {
		const label = document.getElementById("privacyStatus") as HTMLElement;
		try {
			if (!room) return;
			const result = await room.privacy(action);
			if (action.kind === "request" || action.kind === "grant") {
				transfer.value = result;
				label.textContent = "Ready to copy";
			} else {
				label.textContent = result;
				if (action.kind === "import") transfer.value = "";
			}
		} catch (error) {
			label.textContent = String(error);
		}
	};
	type Message = ChatView["messages"][number];
	const createRow = (message: Message): HTMLElement => {
		const row = document.createElement("div");
		row.className =
			"message" + (message.author === current?.author ? " self" : "") + (message.inWindow ? "" : " archived");
		// Older messages kept on this device only: no longer in the room's shared window.
		if (!message.inWindow) row.title = "Kept on this device; no longer in the room's shared history.";
		row.dataset.author = message.author;
		row.dataset.clientOperationId = message.clientOperationId;
		row.dataset.displayTimeMs = String(message.displayTimeMs);
		const timestamp = document.createElement("div");
		timestamp.className = "message-timestamp";
		const date = new Date(message.displayTimeMs);
		timestamp.textContent = date.toLocaleDateString() + " " + date.toLocaleTimeString();
		const sender = document.createElement("div");
		sender.className = "message-sender";
		sender.appendChild(createPeerNameElement(message.author));
		const content = document.createElement("div");
		content.className = "message-content";
		const attachment = readAttachment(message.text);
		content.textContent = attachment.text;
		const hide = document.createElement("button");
		hide.textContent = "Hide locally";
		hide.onclick = (): Promise<void> =>
			privacy({ kind: "hide", key: chatArchiveMessageKey(message.author, message.clientOperationId) });
		row.append(hide);
		if (attachment.manifest && attachment.bytes) {
			const { manifest, bytes } = attachment;
			const label = document.createElement("label");
			label.textContent = "Verify " + manifest.mime + " · " + manifest.size + " bytes · SHA-256 " + manifest.digest;
			const file = document.createElement("input");
			file.type = "file";
			file.onchange = async (): Promise<void> => {
				const data = file.files?.[0];
				if (data)
					(document.getElementById("privacyStatus") as HTMLElement).textContent = (await verifyManifest(
						bytes,
						new Uint8Array(await data.arrayBuffer()),
						data.type || "application/octet-stream"
					))
						? "Attachment verified"
						: "Attachment mismatch";
			};
			label.append(file);
			row.append(label);
		}
		row.append(timestamp, sender, content);
		if (message.verifiedEpoch !== undefined) {
			const badge = document.createElement("small");
			badge.textContent = "✓ Merkle verified · epoch " + message.verifiedEpoch;
			row.append(badge);
			row.title = "Verified against the certified room archive";
		} else if (message.previouslyVerifiedEpoch !== undefined) {
			const badge = document.createElement("small");
			badge.textContent = "Verified at an earlier checkpoint · epoch " + message.previouslyVerifiedEpoch;
			row.append(badge);
			row.title = "This message still needs verification against the current archive. Use Load older archive to retry.";
		}
		styleMessageElement(row, message.author);
		return row;
	};

	// Worker views are structured clones. Match every field that affects the row, including a
	// changed decryption result, archive membership or verification status under the same ID.
	const sameRow = (a: Message, b: Message): boolean =>
		a.author === b.author &&
		a.clientOperationId === b.clientOperationId &&
		a.text === b.text &&
		a.displayTimeMs === b.displayTimeMs &&
		a.inWindow === b.inWindow &&
		a.verifiedEpoch === b.verifiedEpoch &&
		a.previouslyVerifiedEpoch === b.previouslyVerifiedEpoch;

	type Row = { key: string; message: Message; element: HTMLElement };
	let rows: Row[] = [];
	let renderedAuthor: string | undefined;
	const chat = document.getElementById("chat") as HTMLElement;
	const renderMessages = (roomChanged: boolean): void => {
		const messages = current?.messages ?? [];
		const reuse = !roomChanged && renderedAuthor !== undefined && renderedAuthor === current?.author;
		// Appends normally retain a long prefix, sometimes after the archive evicts its
		// oldest row. Keep that run in place without hashing or walking its DOM nodes.
		let start = 0;
		let kept = 0;
		if (reuse && messages.length > 0 && rows.length > 0) {
			if (!sameRow(messages[0], rows[0].message) && rows.length > 1 && sameRow(messages[0], rows[1].message)) start = 1;
			while (
				kept < messages.length &&
				start + kept < rows.length &&
				sameRow(messages[kept], rows[start + kept].message)
			)
				kept++;
		}
		if (reuse && kept === messages.length && kept === rows.length) return;

		const offset = chat.scrollHeight - chat.scrollTop;
		const pinned = offset <= chat.clientHeight + 2;
		renderedAuthor = current?.author;
		if (messages.length === 0) {
			const empty = document.createElement("div");
			empty.className = "no-messages";
			empty.textContent = current?.roomId === undefined ? "Create or join a chat room to begin." : "No messages yet";
			chat.replaceChildren(empty);
			rows = [];
			return;
		}

		// Only the current view is retained. Keep an ordered list as the source of truth: even a
		// malformed view with duplicate identities must display every row, not silently coalesce it.
		const available = new Map<string, Row>();
		if (!reuse || rows.length === 0) chat.replaceChildren();
		else {
			// The leading row may have moved rather than expired.
			if (start > 0) available.set(rows[0].key, rows[0]);
			for (let index = start + kept; index < rows.length; index++) {
				const row = rows[index];
				available.get(row.key)?.element.remove();
				available.set(row.key, row);
			}
		}
		const next = rows.slice(start, start + kept);
		for (let index = kept; index < messages.length; index++) {
			const message = messages[index];
			const key = chatArchiveMessageKey(message.author, message.clientOperationId);
			const row = available.get(key);
			if (row && sameRow(message, row.message)) {
				available.delete(key);
				next.push(row);
			} else next.push({ key, message, element: createRow(message) });
		}
		// Remove evictions before placing rows so a sliding archive leaves surviving rows in
		// place. Iteration order comes from the room, including reorders and older pages.
		for (const row of available.values()) row.element.remove();
		rows = next;
		let cursor = kept === 0 ? chat.firstElementChild : rows[kept - 1].element.nextElementSibling;
		for (let index = kept; index < rows.length; index++) {
			const { element } = rows[index];
			if (cursor === element) cursor = cursor.nextElementSibling;
			else chat.insertBefore(element, cursor);
		}
		chat.scrollTop = pinned ? chat.scrollHeight : chat.scrollHeight - offset;
	};

	// A send only changes the controls. A room view, including the actual accepted
	// message, arrives independently and is the only reason to reconcile history.
	const renderSendControls = (): void => {
		const blocked = current === undefined ? "" : current.sendBlocked;
		sendButton.disabled = closing || issueTask !== undefined || blocked !== undefined;
		messageInput.disabled = closing || blocked !== undefined;
		// A joiner's reopen as a Writer runs inside its Send, with no room open for a moment.
		createButton.disabled =
			closing ||
			room === undefined ||
			openTask !== undefined ||
			issueTask !== undefined ||
			current?.roomId !== undefined;
		joinButton.disabled = createButton.disabled;
	};

	const render = (): void => {
		const roomId = current?.roomId;
		const roomChanged = roomId !== renderedRoomId;
		if (roomChanged) {
			const element = document.getElementById("chatId") as HTMLElement;
			element.textContent = roomId === undefined ? "" : shortenId(roomId);
			element.dataset.fullId = roomId ?? "";
			element.dataset.invite = current?.invite ?? "";
			(document.getElementById("chatInvite") as HTMLTextAreaElement).value = current?.invite ?? "";
			(document.getElementById("chatInviteRow") as HTMLElement).hidden = roomId === undefined;
			renderedRoomId = roomId;
		}
		const older = document.getElementById("older") as HTMLButtonElement;
		older.hidden = !roomId;
		input("privacy").hidden = !roomId;
		input("rotate").hidden = input("grant").hidden = !current?.admin;
		(document.getElementById("epoch") as HTMLElement).textContent = "Epoch " + current?.epoch;
		renderMessages(roomChanged);
		renderSendControls();
		const admin = current?.admin === true;
		membershipPanel.hidden = !admin;
		renderShareHints(document, current);
		(document.getElementById("storageNotice") as HTMLElement).textContent = current?.storageNotice ?? "";
		grantButton.disabled = revokeButton.disabled = closing || memberTask !== undefined || !admin;
		// Chosen once, by whoever creates the room: the history is kept on that device.
		(document.getElementById("keepEverythingRow") as HTMLElement).hidden = roomId !== undefined;
	};

	const openChat = async (selected: ChatPageRoom, operation: "create" | "join"): Promise<void> => {
		status(operation === "create" ? "Creating chat…" : "Joining chat…", "joining");
		try {
			const opened = await selected.open(
				operation,
				roomInput.value.trim(),
				operation === "create" && input("keepEverything").checked ? { history: { keep: "everything" } } : undefined
			);
			current = opened.view;
			status(
				opened.role === "observer"
					? "Connected as an observer; this chat is read-only."
					: opened.role === "enrolledWriter"
						? "Connected as an enrolled Writer. Creator-trusted chat; not Byzantine-fault-tolerant."
						: "Connected as a Writer. Creator-trusted chat; not Byzantine-fault-tolerant.",
				"ready"
			);
			render();
		} catch (error) {
			status(
				error instanceof Error ? error.message : "Could not open chat. Check the signed invite and configured host.",
				"error"
			);
			showToast("Could not open chat. Check the signed invite and host configuration.", ToastType.ERROR, 5000);
			console.error("Chat open failed", error);
		}
	};
	const startOpen = (operation: "create" | "join"): void => {
		const selected = room;
		if (selected === undefined || closing || openTask !== undefined || current?.roomId !== undefined) return;
		const task = openChat(selected, operation);
		openTask = task;
		render();
		void task
			.finally(() => {
				if (openTask === task) openTask = undefined;
				render();
			})
			.catch((error: unknown) => console.error("Chat open cleanup failed", error));
	};

	const issueMessage = async (selected: ChatPageRoom): Promise<void> => {
		if (current?.roomId === undefined || closing || current.sendBlocked !== undefined) return;
		presence?.publish();
		const text = messageInput.value;
		if (text.length === 0) {
			showToast("Please enter a message", ToastType.ERROR, 5000);
			return;
		}
		// Opening as a Writer can replace the connection status before acceptance.
		// Keep the draft editable and the Send button labelled until the command settles.
		sendButton.textContent = "Sending…";
		status("Sending… Waiting for local acceptance.", "sending");
		try {
			const file = input("attachment").files?.[0];
			const body = file
				? attach(
						text,
						await createManifest(new Uint8Array(await file.arrayBuffer()), file.type || "application/octet-stream")
					)
				: text;
			const outcome = await selected.send(body, input("encrypt").checked);
			if (outcome === "sent" && file === input("attachment").files?.[0]) input("attachment").value = "";
			if (outcome !== "sent") {
				// A Writer reopen may already have reported why it skipped the send.
				if (document.getElementById("chatStatus")?.dataset.state === "sending") {
					if (outcome === "skipped") status("Message not sent.", "error");
					else status("Message accepted in the previous room.", "ready");
				}
				return;
			}
			if (messageInput.value === text) messageInput.value = "";
			status("Message accepted locally; remote delivery follows the room transport.", "ready");
		} catch (error) {
			// Typed room refusals keep their classes across the room worker's boundary.
			if (error instanceof V3RoomNotReachingHost || error instanceof V3RoomReadOnly) {
				// Not accepted, so nothing is lost: the room's policy keeps the message and sends it once this
				// member's messages reach the host again.
				if (messageInput.value === text) messageInput.value = "";
				status(
					error instanceof V3RoomReadOnly
						? `Can't send: the room's host is unreachable. Your message "${String(error.operation.text ?? "")}" is kept and is sent once the host is back.`
						: `Can't send: your messages are not reaching the host. Your message "${String(error.operation.text ?? "")}" is kept and is sent once they do.`,
					"error"
				);
				return;
			}
			if (error instanceof V3RoomBusy) {
				// The room's policy keeps the message and sends it once the room takes work again.
				if (messageInput.value === text) messageInput.value = "";
				status(
					`The room is busy catching up. Your message "${String(error.operation.text ?? "")}" is kept and is sent once it is done.`,
					"error"
				);
				return;
			}
			if (error instanceof V3RoomSuccessorUnavailable) {
				// The room's policy keeps the message and sends it once the next checkpoint arrives.
				if (messageInput.value === text) messageInput.value = "";
				status(
					`No new checkpoint has arrived from the creator yet. Your message "${String(error.operation.text ?? "")}" is kept and is sent once it arrives.`,
					"error"
				);
				return;
			}
			if (error instanceof V3RoomStorageFull) {
				// Not accepted: the text stays in the message box, and sending it again is the same message.
				status(
					error.where === "creator"
						? "Not sent: the room's creator has no storage left for new messages. Your text is kept here; send it once the notice is gone."
						: error.reason === "history-limit"
							? "Not sent: the chat's saved history has reached its limit on this device. Your text is kept here."
							: "Not sent: this device has no storage left. Free some space and send again; your text is kept here.",
					"error"
				);
				return;
			}
			// Complete author/identity/time payload and text survive a refused retry.
			status(error instanceof Error ? error.message : "Message refused. Retained text can be retried.", "error");
			showToast("Message refused. Your text is retained for retry.", ToastType.ERROR, 5000);
		} finally {
			sendButton.textContent = "Send";
		}
	};
	const startIssue = (): void => {
		const selected = room;
		if (selected === undefined || closing || issueTask !== undefined) return;
		const task = issueMessage(selected);
		issueTask = task;
		renderSendControls();
		void task
			.finally(() => {
				if (issueTask === task) issueTask = undefined;
				renderSendControls();
			})
			.catch((error: unknown) => console.error("Chat issue cleanup failed", error));
	};

	/**
	 * The admin's grant or revoke of `writer` for one author, through the library's ACL operation. It
	 * latches at the next checkpoint; in a shares room the admin's room then gives a new Writer a share
	 * (from the checkpoint after), and a departed member's messages stay until the window needs room.
	 * @param selected - The room.
	 * @param kind - Grant or revoke.
	 */
	const changeWriter = async (selected: ChatPageRoom, kind: "grant" | "revoke"): Promise<void> => {
		if (current?.roomId === undefined || closing || !current.admin) return;
		const target = memberInput.value.trim().toLowerCase();
		if (!/^[0-9a-f]{64}$/u.test(target)) {
			status("Enter the member's author ID: 64 hexadecimal characters.", "error");
			return;
		}
		if (target === current.author) {
			status("This page does not change your own membership.", "error");
			return;
		}
		try {
			if (!(await selected.changeWriter(kind, target))) return;
			if (memberInput.value.trim().toLowerCase() === target) memberInput.value = "";
			status(
				kind === "grant"
					? "Writer granted from the next checkpoint; the member can send once its share is in force."
					: "Writer revoked from the next checkpoint; the member's messages stay until the window needs the space.",
				"ready"
			);
		} catch (error) {
			status(error instanceof Error ? error.message : "Membership change refused.", "error");
			showToast("Membership change refused.", ToastType.ERROR, 5000);
		}
	};
	const startMemberChange = (kind: "grant" | "revoke"): void => {
		const selected = room;
		if (selected === undefined || closing || memberTask !== undefined) return;
		const task = changeWriter(selected, kind);
		memberTask = task;
		render();
		void task
			.finally(() => {
				if (memberTask === task) memberTask = undefined;
				render();
			})
			.catch((error: unknown) => console.error("Chat membership change cleanup failed", error));
	};

	return {
		view(next): void {
			current = next;
			render();
		},
		network(next): void {
			showV3RoomNoDirectConnectionNotice(next.directNotice);
			renderPeerList("peers", next.peers);
			renderPeerList("discoveryPeers", next.discoveryPeers);
			renderPeerList("objectPeers", next.objectPeers);
			(document.getElementById("peerId") as HTMLElement).replaceChildren(formatPeerItem(next.peerId));
			// The ID an admin needs to make this device's author a Writer.
			const authorId = document.getElementById("authorId") as HTMLElement;
			if (authorId.dataset.author !== next.author) {
				authorId.dataset.author = next.author;
				authorId.textContent = next.author;
			}
		},
		bind(selected): void {
			if (room !== undefined) return;
			room = selected;
			const line = document.getElementById("typing") as HTMLElement;
			presence = trackPresence(selected.presence, "t", 1, 400, (peers) => {
				line.replaceChildren();
				for (const sender of peers.keys()) line.append(createPeerNameElement(sender), " is typing… ");
			});
			messageInput.addEventListener(
				"input",
				() => presence?.publish(messageInput.value ? Uint8Array.of(1) : undefined),
				{ signal: events.signal }
			);
			messageInput.addEventListener("blur", () => presence?.publish(), { signal: events.signal });
			disposeCopy = setupCopyButton();
			createButton.addEventListener("click", () => startOpen("create"));
			joinButton.addEventListener("click", () => startOpen("join"));
			const older = document.getElementById("older") as HTMLButtonElement;
			for (const kind of ["request", "grant", "import", "rotate", "erase"] as const)
				input(kind).onclick = (): void => {
					const epoch = input("keyEpoch").valueAsNumber;
					if (kind === "erase" && !confirm("Destroy this device’s key for epoch " + epoch + "? This cannot be undone."))
						return;
					void privacy({ kind, epoch, token: transfer.value });
				};
			older.onclick = async (): Promise<void> => {
				older.disabled = true;
				const label = document.getElementById("archiveStatus") as HTMLElement;
				label.textContent = "Loading older messages…";
				try {
					label.textContent = await selected.loadOlderArchivePage();
				} catch (error) {
					label.textContent = String(error);
				} finally {
					older.disabled = false;
				}
			};
			sendButton.addEventListener("click", startIssue);
			grantButton.addEventListener("click", () => startMemberChange("grant"));
			revokeButton.addEventListener("click", () => startMemberChange("revoke"));
			roomInput.addEventListener("keydown", (event) => {
				if (event.key === "Enter") startOpen("join");
			});
			messageInput.addEventListener("keydown", (event) => {
				if (event.key === "Enter") startIssue();
			});
			status("Create a chat or paste a signed invite to join.", "ready");
			render();
		},
		unload(): void {
			events.abort();
			presence?.dispose();
			closing = true;
			disposeCopy?.();
		},
	};
}
