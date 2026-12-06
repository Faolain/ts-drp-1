/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 2 of the rollover rebase-chain/skip suite (tests/fixtures/app-rollover-rebase-chain-skip/native.ts): catch-up 100 moves / 16 epochs.
import { it } from "vitest";
import { CATCH_UP_CASES, catchUp } from "./fixtures/app-rollover-rebase-chain-skip/native.js";

for (const [moves, epochs] of CATCH_UP_CASES.slice(2))
	it(`catch-up: a member ${moves} moves and ${epochs} epochs behind lands every move once while the creator keeps rolling`, () => catchUp(moves, epochs), 3_600_000);
