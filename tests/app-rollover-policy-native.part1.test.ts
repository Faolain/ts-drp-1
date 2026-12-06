/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 1 of the app rollover policy suite (tests/fixtures/app-rollover-policy/native.ts): Canvas and Chat
// rollovers, and the moves refused at the ceiling.
import { expect, it } from "vitest";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";
import { MOVES, cases, playPastCeiling } from "./fixtures/app-rollover-policy/native.js";

it.each(cases.slice(0, 4))(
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


// The refusal path: with trigger values too high to fire, the creator's move at the native
// ceiling (Canvas: the 169th since fix/maintenance-image-capacity; the 41st before, when the next
// two epochs then admitted none) or at Chat's allowance (the 15th short message, for the creator and
// for a Writer, who cannot seal and waits for the next installed epoch) is refused, rolled over
// and offered again, and is accepted.
it.each([
	["canvas", "receive-only", 200],
	["chat", "writer", 25],
] as const)(
	"%s with a %s recipient: a move refused at the ceiling is accepted after the rollover it triggers",
	async (app, recipient, moves) => {
		const restore = await installEnvironment("node", () => undefined);
		try {
			const policy = await playPastCeiling(app, recipient, moves, { movesPerAuthor: 10_000, idleMs: 3_600_000 });
			expect(policy?.events.map((event) => event.trigger)).toContain("refusal");
			expect(policy?.events.every((event) => event.trigger === "refusal")).toBe(true);
		} finally {
			restore();
		}
	},
	1_200_000
);
