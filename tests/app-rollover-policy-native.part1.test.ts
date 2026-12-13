// Part 1 of the app rollover policy suite (tests/fixtures/app-rollover-policy/native.ts): Canvas rollovers.
import { expect, it } from "vitest";

import { cases, MOVES, playPastCeiling } from "./fixtures/app-rollover-policy/native.js";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";

it.each(cases.slice(0, 2))(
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
