// A zone that moves after it has rolled over, or while a Writer keeps placing: every block placed and accepted is in
// the new zone once, and the Writers that were away still get in with the old invite.
import { it } from "vitest";

import { playMigratedGrid } from "./fixtures/app-rollover-grid-migrated/native.js";

it(
	"a Grid zone that rolled over 3 times moves with its Writers",
	() => playMigratedGrid({ sourceRollovers: 3 }),
	600_000
);

it("a Grid zone moves while a Writer keeps placing", () => playMigratedGrid({ writerPauseMs: 60 }), 600_000);

it(
	"the move reaches a Writer while it still installs the old zone's last epoch",
	() => playMigratedGrid({ sourceRollovers: 1, slowReturn: true }),
	600_000
);
