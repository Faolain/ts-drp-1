/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Part 4 of the rollover rebase-chain/skip suite (tests/fixtures/app-rollover-rebase-chain-skip/native.ts): rebase chains then a skip install, given-back moves, the hand-back bounds.
import { it } from "vitest";
import { V3_ROOM_LOCAL_BACKLOG_LIMIT } from "../packages/node/src/v3-room.js";
import { backlogBoundHoldsAtInstall, deliveredReissuesLeaveTheBacklog, givenBackMovesAreNotWaiting, rebaseChainThenSkip } from "./fixtures/app-rollover-rebase-chain-skip/native.js";

it(
	"moves replaced on two one-epoch installs and then retained by a skip install land once, and the Writer keeps following",
	() => rebaseChainThenSkip(2, 8),
	900_000
);

it("moves given back by a skip install do not count as waiting, and land once when offered again", () => givenBackMovesAreNotWaiting(4), 900_000);

it("a consumed hand-back record whose reissued row the creator admitted leaves the undelivered bound", () =>
	deliveredReissuesLeaveTheBacklog(), 1_800_000);

it("an offline Writer's moves of one epoch are bounded by the hand-back records its next skip install needs", () =>
	backlogBoundHoldsAtInstall(V3_ROOM_LOCAL_BACKLOG_LIMIT + 6), 1_800_000);
