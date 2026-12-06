// Part 1 of the app rollover slow member suite (tests/fixtures/app-rollover-slow-member/native.ts): the moves of a
// slow member across eight or more skip installs. A long test: the Long Tests workflow runs it (row 271).
import { it } from "vitest";

import { ROLLS, slowFollow } from "./fixtures/app-rollover-slow-member/native.js";

// Moves the member made in epochs the creator had already closed, while it skip-installed (each
// install jumped several epochs), come back through the settlement window and must land once the
// member caught up: across at least eight skip installs (past the journal's 7-scope bound, which a
// skip install's departed scope used to leak into: fix/skip-scope-carrier), every move lands on the
// creator exactly once and the member never refuses an install.
it(
	"every move a slow member made across eight or more skip installs lands on the creator exactly once",
	() => slowFollow(true, ROLLS, Number(process.env.SLOW_MEMBER_CONSERVE_SKIPS ?? 8)),
	3_600_000
);
