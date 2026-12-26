import { expect, it } from "vitest";

import { replay } from "../examples/chat/src/chess/game.js";
import { shippingChatRolloverBudget } from "../examples/chat/src/rollover.js";

const white = "a".repeat(64);
const black = "b".repeat(64);
const seat = { author: white, text: "chess/1 black " + black };
const start = replay([seat], white).board;
const first = { author: white, text: "chess/1 1 " + start.hash() + " e2e4" };
const second = { author: black, text: "chess/1 2 " + replay([seat, first], white).board.hash() + " e7e5" };

it("reconstructs by signed seat and ply despite retries and late arrival", () => {
	const missing = replay([seat, second], white);
	expect(missing.problem).toContain("Waiting for move 1");
	expect(missing.board.history()).toEqual([]);
	const match = replay([second, first, seat, first], white);
	expect(match.problem).toBeUndefined();
	expect(match.board.history()).toEqual(["e4", "e5"]);
});

it("stops at the last verified position on an illegal move, stale position or fork", () => {
	for (const line of [
		[{ ...first, author: black }],
		[{ ...first, text: first.text.replace("e2e4", "e2e5") }],
		[{ ...first, text: first.text.replace(start.hash(), "deadbeef") }],
		[first, { ...first, text: first.text.replace("e2e4", "d2d4") }],
	]) {
		const match = replay([seat, ...line], white);
		expect(match.problem).toContain("Cannot verify move 1");
		expect(match.board.fen()).toBe(start.fen());
	}
});

it("only the game schedules both membership checkpoints immediately", () => {
	const options = { objectId: "chess-test", shares: true, version: 7 as const };
	const normal = shippingChatRolloverBudget(options).weight;
	const game = shippingChatRolloverBudget({ ...options, promptMembership: true }).weight;
	if (!normal || !game) throw new Error("missing budget");
	for (const action of ["acl", "capacityAllocation"]) {
		const vertex = {
			kind: "drp-vertex" as const,
			protocolMajor: 3 as const,
			objectId: options.objectId,
			anchor: white,
			authorSequence: 1,
			logicalTime: 1,
			dependencies: [],
			digest: new Uint8Array(32),
			author: white,
			epoch: 0,
			operation: { action },
		};
		expect(normal.of(vertex)).toBe(0);
		expect(game.of(vertex)).toBe(game.perAuthor);
	}
});
