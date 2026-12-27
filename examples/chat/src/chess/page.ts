import { decodeCanonical } from "@ts-drp/canonical";
import {
	V3RoomBusy,
	type V3RoomHeadAuthority,
	V3RoomNotReachingHost,
	V3RoomReadOnly,
	V3RoomSuccessorUnavailable,
} from "@ts-drp/example-v3-room";
import { createBrowserRoomHeadAuthority } from "@ts-drp/storage-browser/room-head";
import { type Square, SQUARES } from "chess.js";

import { type ChatPage, type ChatPageRoom, status } from "../chat-page";
import type { ChatView } from "../chat-room";
import { type Match, replay } from "./game";
import "./style.css";

// Only called on the authenticated invite returned by the room, never the pasted text.
function creator(invite: string): string {
	const material = decodeCanonical(Uint8Array.from(invite.match(/../gu) ?? [], (byte) => parseInt(byte, 16))) as {
		exactCanonicalLatchedAclBytes: Uint8Array;
	};
	const acl = decodeCanonical(material.exactCanonicalLatchedAclBytes) as {
		members: { author: string; groups: string[] }[];
	};
	const owners = acl.members.filter((member) => member.groups.includes("finality"));
	if (owners.length !== 1) throw new Error("Expected a single creator.");
	return owners[0].author;
}

const names = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const glyphs = { p: "♟", n: "♞", b: "♝", r: "♜", q: "♛", k: "♚" };

/**
 * Play one game in a dedicated two-player room.
 * @returns Page bindings for the existing chat worker.
 */
export function createChessPage(): ChatPage {
	// Standalone demo only. Keep a supplied host, if any. Resume uses the same device floor.
	window.__TS_DRP_CHAT_ROOM_HEAD_AUTHORITY_FOR_OPEN__ ??= async ({
		objectId,
		author,
		operation,
	}): Promise<V3RoomHeadAuthority> => {
		const databaseName = "ts-drp-chess-head-" + objectId + "-" + author;
		const exists = (await indexedDB.databases()).some((entry) => entry.name === databaseName);
		const resume = operation === "join" && field("joinCode").value.trim() === lastInvite;
		return createBrowserRoomHeadAuthority({
			databaseName,
			initialization: { kind: exists || resume ? "reopen" : "create" },
		});
	};
	document.title = "Correspondence · Chess";
	document.body.className = "chess";
	document.body.innerHTML = `<main>
 <header><strong>Correspondence</strong><span id="checkpoint">Connecting…</span></header>
 <section><div id="board" aria-label="Chessboard"></div>
 <aside><h1 id="turn" aria-live="polite">Play chess</h1>
 <div id="lobby"><button id="create" disabled>Play White</button>
 <label>Signed invite<textarea id="joinCode" rows="2"></textarea></label>
 <button id="join" disabled>Join or resume</button></div>
 <div id="table" hidden>
 <p id="seat"></p><p id="hint"></p>
 <label id="share">Invite or resume<textarea id="invite" readonly rows="2"></textarea></label>
 <label id="identity">Send your player ID to White<input id="player" readonly></label>
 <div id="assign"><label>Black’s player ID<input id="opponent" autocomplete="off"></label>
 <button id="grant">Seat Black</button></div>
 <label id="promotion" hidden>Promote to<select id="piece"><option value="q">Queen</option><option value="r">Rook</option><option value="b">Bishop</option><option value="n">Knight</option></select></label>
 <p id="moves"></p><details><summary>Position</summary><output id="fen"></output></details></div>
 <p id="chatStatus" role="status"></p><p id="warning"></p>
 </aside></section></main>`;
	const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
	const field = (id: string): HTMLInputElement => el(id) as HTMLInputElement;
	const button = (id: string): HTMLButtonElement => el(id) as HTMLButtonElement;
	for (const id of ["player", "invite"]) field(id).onclick = (): void => field(id).select();
	let room: ChatPageRoom | undefined,
		view: ChatView | undefined,
		white = "",
		busy = false,
		closed = false;
	let match: Match = replay([], ""),
		selected: Square | undefined,
		pending: string | undefined;
	const update = (): void => {
		const { board, black, problem } = match;
		const local = view?.author;
		const mine = local === white ? "w" : black && local === black ? "b" : undefined;
		const ply = board.history().length;
		const canPlay =
			!!black &&
			!problem &&
			!closed &&
			!busy &&
			!pending &&
			view?.sendBlocked === undefined &&
			!board.isGameOver() &&
			mine === board.turn();
		const turn = board.turn() === "w" ? "White" : "Black";
		el("turn").textContent = !black
			? "Play chess"
			: board.isCheckmate()
				? (turn === "White" ? "Black" : "White") + " wins"
				: board.isDraw()
					? "Draw"
					: turn + " to move" + (board.inCheck() ? " · check" : "");
		el("lobby").hidden = !!white;
		el("table").hidden = !white;
		for (const id of ["create", "join", "grant"]) button(id).disabled = closed || busy || !room;
		el("assign").hidden = !!black || !!problem || mine !== "w";
		el("share").hidden = mine !== "w";
		el("identity").hidden = !!black || mine === "w";
		el("seat").textContent = mine ? "You play " + (mine === "w" ? "White" : "Black") : "Watching";
		el("hint").textContent =
			problem ??
			(pending
				? "Waiting for the room to show your move…"
				: black
					? (view?.sendBlocked ?? (canPlay ? "Choose a piece, then its destination." : ""))
					: "");
		el("moves").textContent = board
			.history()
			.map((san, i) => (i % 2 ? san : i / 2 + 1 + ". " + san))
			.join(" ");
		el("fen").textContent = board.fen();
		if (view?.roomId) {
			el("checkpoint").textContent = "Checkpoint " + view.epoch;
			field("invite").value = view.invite;
			field("player").value = view.author;
			el("warning").textContent = view.storageNotice ?? "";
		}
		if (!canPlay) selected = undefined;
		const legal = selected ? board.moves({ square: selected, verbose: true }) : [];
		el("promotion").hidden = !legal.some((move) => move.promotion);
		const squares = mine === "b" ? [...SQUARES].reverse() : SQUARES;
		el("board").replaceChildren(
			...squares.map((square) => {
				const piece = board.get(square);
				const target = legal.find(
					(move) => move.to === square && (!move.promotion || move.promotion === field("piece").value)
				);
				const cell = document.createElement("button");
				cell.dataset.square = square;
				cell.className = [
					board.squareColor(square),
					piece?.color,
					selected === square ? "picked" : target ? "target" : "",
				].join(" ");
				cell.setAttribute(
					"aria-label",
					square + (piece ? " " + (piece.color === "w" ? "White " : "Black ") + names[piece.type] : "")
				);
				cell.textContent = piece ? glyphs[piece.type] + "\uFE0E" : "";
				cell.disabled = !canPlay || (!target && piece?.color !== mine);
				cell.onclick = (): void => {
					if (target) {
						const text = "chess/1 " + (ply + 1) + " " + board.hash() + " " + target.lan;
						selected = undefined;
						run(async (session) => {
							pending = text;
							try {
								if ((await session.send(text)) !== "sent")
									throw new Error("Move not confirmed. Check the position before retrying.");
								status("Saved locally. Delivery to your opponent may take a moment.", "ready");
							} catch (error) {
								// The room retained this action. Keep the board locked until
								// the same move appears, so a retry cannot fork this ply.
								if (
									error instanceof V3RoomBusy ||
									error instanceof V3RoomNotReachingHost ||
									error instanceof V3RoomReadOnly ||
									error instanceof V3RoomSuccessorUnavailable
								) {
									status("Move queued. The room will retry automatically.", "joining");
									return;
								}
								pending = undefined;
								throw error;
							}
						});
					} else {
						selected = selected === square ? undefined : square;
						update();
					}
				};
				return cell;
			})
		);
	};
	function run(action: (session: ChatPageRoom) => Promise<void>): void {
		if (!room || busy || closed) return;
		busy = true;
		update();
		void action(room)
			.catch((error: unknown) =>
				status(error instanceof Error ? error.message : "Could not complete that action.", "error")
			)
			.finally(() => {
				busy = false;
				update();
			});
	}
	function render(next: ChatView): void {
		if (!next.roomId || !next.invite) return;
		if (!white) white = creator(next.invite);
		view = next;
		const nextMatch = replay(next.messages, white);
		if (nextMatch.board.fen() !== match.board.fen()) selected = undefined;
		match = nextMatch;
		if (pending && next.messages.some((row) => row.author === next.author && row.text === pending)) {
			pending = undefined;
			status("Move recorded locally.", "ready");
		}
		update();
	}
	let lastInvite = "";
	try {
		lastInvite = sessionStorage.getItem("chess-invite") ?? "";
		field("joinCode").value = lastInvite;
	} catch {
		/* Manual paste remains available. */
	}
	for (const kind of ["create", "join"] as const)
		button(kind).onclick = (): void =>
			run(async (session) => {
				status("Opening room…", "joining");
				const opened = await session.open(kind, field("joinCode").value.trim(), { promptMembership: true });
				render(opened.view);
				try {
					sessionStorage.setItem("chess-invite", opened.view.invite);
				} catch {
					/* Storage may be disabled. */
				}
				status("Room open.", "ready");
			});
	button("grant").onclick = (): void =>
		run(async (session) => {
			const id = field("opponent").value.trim().toLowerCase();
			if (!/^[0-9a-f]{64}$/u.test(id) || id === white) throw new Error("Paste the other player’s 64-character ID.");
			if (!(await session.changeWriter("grant", id))) throw new Error("Could not grant the seat.");
			if ((await session.send("chess/1 black " + id)) !== "sent") throw new Error("Seat not confirmed.");
			status("Seat saved. Black can play when both checkpoints arrive.", "ready");
		});
	field("piece").onchange = update;
	update();
	return {
		view: render,
		network(next): void {
			if (!white) el("checkpoint").textContent = next.directNotice ?? "Ready";
		},
		bind(session): void {
			room = session;
			update();
		},
		unload(): void {
			closed = true;
			update();
		},
	};
}
