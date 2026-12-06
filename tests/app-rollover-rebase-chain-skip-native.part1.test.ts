/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 1 of the rollover rebase-chain/skip suite (tests/fixtures/app-rollover-rebase-chain-skip/native.ts): silent Writer through replaced-row chains and skip installs.
import { it } from "vitest";
import { silentChainsAndSkips } from "./fixtures/app-rollover-rebase-chain-skip/native.js";

it(
	"a silent Writer that follows through replaced-row chains and skip installs past the recovery depth keeps installing, and its moves land once",
	() => silentChainsAndSkips(6),
	1_800_000
);
