import { Chess } from "chess.js";

type Entry = Readonly<{ author: string; text: string }>;
export interface Match {
	board: Chess;
	black?: string;
	problem?: string;
}

// Ignore display timestamps. A signed move names its ply and the exact position it left.
// Duplicate delivery is harmless. A gap or fork must never turn into a different playable game.
/**
 * @param entries - Signed room messages in any delivery order.
 * @param white - Creator from authenticated genesis.
 * @returns Last unambiguous legal position and any reason play must wait.
 */
export function replay(entries: readonly Entry[], white: string): Match {
	const board = new Chess();
	const seats = new Set<string>();
	const moves = new Map<number, Entry[]>();
	for (const entry of entries) {
		const { author, text } = entry;
		if (!text.startsWith("chess/1 ")) continue;
		const seat = /^chess\/1 black ([0-9a-f]{64})$/u.exec(text);
		if (seat && author === white && seat[1] !== white) seats.add(seat[1]);
		const ply = /^chess\/1 ([1-9]\d{0,4}) /u.exec(text);
		if (ply) {
			const index = Number(ply[1]);
			const rows = moves.get(index) ?? [];
			rows.push(entry);
			moves.set(index, rows);
		}
	}
	if (seats.size > 1) return { board, problem: "Conflicting seats. Open a fresh room." };
	const black = [...seats][0];
	if (!black) return { board, problem: moves.size ? "Waiting for the opening record." : undefined };
	for (let ply = 1; moves.size; ply++) {
		const rows = moves.get(ply);
		if (!rows) return { board, black, problem: "Waiting for move " + ply + "." };
		moves.delete(ply);
		const player = board.turn() === "w" ? white : black;
		const choices = new Set(rows.filter((row) => row.author === player).map((row) => row.text));
		const [text] = choices;
		const prefix = "chess/1 " + ply + " " + board.hash() + " ";
		const move = text?.slice(prefix.length);
		if (
			choices.size !== 1 ||
			!text.startsWith(prefix) ||
			board.isGameOver() ||
			!/^[a-h][1-8][a-h][1-8][qrbn]?$/u.test(move) ||
			!board.moves({ verbose: true }).some((candidate) => candidate.lan === move)
		)
			return { board, black, problem: "Cannot verify move " + ply + "." };
		board.move(move);
	}
	return { board, black };
}
