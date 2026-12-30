import type { V3RoomMovesUnsaved } from "@ts-drp/node/v3-room";

import type { V3RoomMoveDeclined } from "./rollover.js";

/**
 * A move the user must hear about: refused for good or not saved after its call returned, or still waiting for the
 * room to accept it. Plain data, so a room in a worker sends it with its snapshot.
 */
export interface V3RoomMoveProblem {
	/** Ascending, also across the room workers of one page visit. */
	readonly id: number;
	readonly operation: Readonly<Record<string, unknown>>;
	readonly reason: V3RoomMoveDeclined["reason"] | V3RoomMovesUnsaved["reason"] | "waiting";
}

/** What a page says about its own kind of move. */
export interface V3RoomMoveNoticeWords {
	/** Names one move, for example "block at (3, 4)". */
	describe(operation: Readonly<Record<string, unknown>>): string;
	/** What to do when this device cannot save. */
	readonly whenUnsaved: string;
}

/** The newest moves of each kind that a page keeps, so that a snapshot stays small. */
const KEPT_MOVES = 32;
/** A move that waits longer than this is shown; an ordinary rollover is shorter. */
export const V3_ROOM_MOVE_WAIT_NOTICE_MS = 5_000;
/** The moves a notice names. */
const NAMED_MOVES = 3;

/**
 * Collects the moves an application must tell its user about.
 * @param changed - Called after each change, to send a new snapshot.
 * @returns `declined` is the rollover policy's onDeclined hook, `unsaved` the room's onMovesUnsaved hook, and
 * `watch` returns the given call and shows its move while the call waits.
 */
export function createV3RoomMoveProblems(changed: () => void): Readonly<{
	declined(failure: V3RoomMoveDeclined): void;
	unsaved(failure: V3RoomMovesUnsaved): void;
	watch<T>(operation: V3RoomMoveProblem["operation"], call: Promise<T>): Promise<T>;
	list(): readonly V3RoomMoveProblem[];
	clear(): void;
}> {
	// A page can outlive its room worker, so a later worker's ids must not repeat an earlier one's.
	let next = Date.now();
	const unsaved: V3RoomMoveProblem[] = [];
	const refused: V3RoomMoveProblem[] = [];
	const waiting = new Set<V3RoomMoveProblem>();
	// Raised by clear(): a call watched before it is no longer shown.
	let cleared = 0;
	const keep = (
		moves: V3RoomMoveProblem[],
		operations: V3RoomMovesUnsaved["operations"],
		reason: V3RoomMoveProblem["reason"]
	): void => {
		moves.push(...operations.map((operation) => ({ id: next++, operation, reason })));
		moves.splice(0, moves.length - KEPT_MOVES);
		changed();
	};
	return Object.freeze({
		declined: ({ operation, reason }: V3RoomMoveDeclined): void => keep(refused, [operation], reason),
		unsaved: ({ operations, reason }: V3RoomMovesUnsaved): void => keep(unsaved, operations, reason),
		watch: <T>(operation: V3RoomMoveProblem["operation"], call: Promise<T>): Promise<T> => {
			let problem: V3RoomMoveProblem | undefined;
			const since = cleared;
			const timer = setTimeout(() => {
				if (since !== cleared) return;
				problem = { id: next++, operation, reason: "waiting" };
				waiting.add(problem);
				changed();
			}, V3_ROOM_MOVE_WAIT_NOTICE_MS);
			const settle = (): void => {
				clearTimeout(timer);
				if (problem !== undefined && waiting.delete(problem)) changed();
			};
			void call.then(settle, settle);
			return call;
		},
		list: () => [...unsaved, ...refused, ...[...waiting].slice(-KEPT_MOVES)],
		clear: (): void => {
			unsaved.length = 0;
			refused.length = 0;
			waiting.clear();
			cleared += 1;
		},
	});
}

/**
 * Whether a move could not be saved on this device: the room then takes no more changes.
 * @param move - One of the moves.
 * @returns True for a failed save, false for a refused move.
 */
export const isUnsavedV3RoomMove = ({ reason }: V3RoomMoveProblem): boolean =>
	reason === "device-storage" || reason === "save-failed";

/**
 * The text of a page's notice.
 * @param moves - The moves to tell about.
 * @param words - The page's own words.
 * @returns One sentence group per reason.
 */
export function v3RoomMoveNotice(moves: readonly V3RoomMoveProblem[], words: V3RoomMoveNoticeWords): string {
	const named = (reason: V3RoomMoveProblem["reason"]): string => {
		const names = [
			...new Set(moves.filter((move) => move.reason === reason).map(({ operation }) => words.describe(operation))),
		];
		return names.slice(-NAMED_MOVES).join(", ") + (names.length > NAMED_MOVES ? " and others" : "");
	};
	const text: Readonly<Record<V3RoomMoveProblem["reason"], (what: string) => string>> = {
		"save-failed": (what) =>
			`This device could not save your latest changes, and they may be missing later: ${what}. ${words.whenUnsaved}`,
		"device-storage": (what) =>
			`This device has no storage left to save your latest changes, and they may be missing later: ${what}. Free some space. ${words.whenUnsaved}`,
		"waiting": (what) => `Still waiting for the room to confirm: ${what}.`,
		"application-state-limit": (what) => `Refused, because this room is full: ${what}.`,
		"admission-rejected": (what) => `Refused by this room: ${what}.`,
		"moved-unproven": (what) => `The room moved, and this may not have been kept: ${what}.`,
	};
	return (Object.keys(text) as V3RoomMoveProblem["reason"][])
		.filter((reason) => moves.some((move) => move.reason === reason))
		.map((reason) => text[reason](named(reason)))
		.join(" ");
}

/**
 * Shows the moves in an element of the page. The user can dismiss refused moves. Unsaved ones stay, because the room
 * takes no more changes until the page is loaded again.
 * @param host - The page's own element for this notice.
 * @param words - The page's own words.
 * @returns The renderer; call it with each snapshot's moves.
 */
export function mountV3RoomMoveNotice(
	host: HTMLElement,
	words: V3RoomMoveNoticeWords
): (moves: readonly V3RoomMoveProblem[]) => void {
	const text = document.createElement("span");
	const dismiss = document.createElement("button");
	dismiss.type = "button";
	dismiss.textContent = "Dismiss";
	dismiss.style.marginLeft = "8px";
	host.replaceChildren(text, dismiss);
	let dismissed = 0;
	let latest: readonly V3RoomMoveProblem[] = [];
	const show = (moves: readonly V3RoomMoveProblem[]): void => {
		latest = moves;
		const open = moves.filter((move) => isUnsavedV3RoomMove(move) || move.id > dismissed);
		const next = v3RoomMoveNotice(open, words);
		if (text.textContent !== next) text.textContent = next;
		host.hidden = open.length === 0;
		dismiss.hidden = open.every(isUnsavedV3RoomMove);
	};
	dismiss.addEventListener("click", () => {
		dismissed = Math.max(dismissed, ...latest.map(({ id }) => id));
		show(latest);
	});
	show([]);
	return show;
}
