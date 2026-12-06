/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 2 of the app rollover policy suite (tests/fixtures/app-rollover-policy/native.ts): Grid rollovers and the
// hot Writer.
import { expect, it } from "vitest";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";
import { MOVES, cases, playPastCeiling } from "./fixtures/app-rollover-policy/native.js";

it.each(cases.slice(4))(
	"%s with a %s recipient: the application rolls its own room over past the ceiling and loses no move",
	async (app, recipient) => {
		const restore = await installEnvironment("node", () => undefined);
		try {
			const policy = await playPastCeiling(app, recipient, MOVES[app]);
			expect(policy?.rollovers ?? 0).toBeGreaterThanOrEqual(3);
			// The budget is safely under every epoch's ceiling: no move ever met a capacity refusal.
			expect(policy?.events.filter((event) => event.trigger === "refusal")).toEqual([]);
		} finally {
			restore();
		}
	},
	1_200_000
);


// The received-move refusal path (liveness (a)/(b)) needs several Writers' combined load: see
// app-rollover-received-refusal-native.test.ts. One hot Writer reaches its own settlement reserve
// first (the next case).

// Writer-side admission and maintenance agree (fix/maintenance-image-capacity): a hot Writer's
// moves the creator closed an epoch without are replaced at the successor's install, under the
// Writer's own issuance row and byte bound. At about 505 moves the Writer admitted moves whose
// replacements its store then refused (row bound) inside the install's drainRebaseOutbox, so it
// never installed. Its admission must reserve one replacement per own move of the epoch and refuse
// (typed, retry after rollover) otherwise; then every admitted move settles. The Writer cannot seal:
// its refused move waits for the creator's next rollover (a received refusal, or the idle timer).
it("grid with a hot writer: no admitted move's settlement is refused by the Writer's own store", async () => {
	const restore = await installEnvironment("node", () => undefined);
	try {
		// 700: past the deadlock (about writer move 505 without the reserve), and past the room's
		// application state limit (row 96, 32,768 canonical bytes): each move adds a Grid block that is
		// never removed, and with the creator's block every 8 Writer moves the state passes the limit at
		// about the 686th Writer move (700 moves would be 788 blocks, 33,461 B). A move refused at the limit
		// is not admitted: it gets the typed refusal (V3RoomStateLimitRefused) and the player keeps playing.
		// A Writer's admission is advisory at the limit (it has not seen the creator's concurrent moves): a move
		// it admitted that the creator's cut excluded and whose replay then no longer fits is given back (row
		// 97) and declined by its policy, which tells the app (V3RoomMoveDeclined). Every admitted move settles
		// or is declined typed at the limit with no room left for it, and the state holds exactly the admitted
		// moves less the declined ones (playPastCeiling, stateLimitDeclines).
		const writerMoves = Number(process.env.HOT_WRITER_SETTLEMENT_MOVES ?? 700);
		// The creator moves every 8 Writer moves (admission evidence, as an online room has).
		const creatorEvery = Number(process.env.HOT_WRITER_CREATOR_EVERY ?? 8);
		const refusals: { role: number; ordinal: number; name: string; kind: unknown; limitBytes: unknown }[] = [];
		const declines: { role: number; ordinal: number; name: string; reason: string; epoch: number }[] = [];
		const policy = await playPastCeiling("grid", "writer", writerMoves, { movesPerAuthor: 100_000, idleMs: 20_000 },
			(ordinal) => ordinal % creatorEvery === 0, undefined, undefined, refusals, declines);
		process.stdout.write(`HOT_WRITER_SETTLEMENT ${JSON.stringify({ writerMoves, creatorEvery, rollovers: policy?.rollovers,
			triggers: policy?.events.map((event) => event.trigger), stateLimitRefusals: refusals.length,
			firstRefusal: refusals[0], stateLimitDeclines: declines })}\n`);
		// The run reaches the limit (it proves the limit path, not avoids it), and every refusal is the typed one.
		expect(refusals.length, "moves past the room's state limit are refused").toBeGreaterThan(0);
		for (const refusal of refusals)
			expect(refusal).toMatchObject({ name: "V3RoomStateLimitRefused", kind: "application-state-limit", limitBytes: 32_768 });
	} finally {
		restore();
	}
}, 3_600_000);
