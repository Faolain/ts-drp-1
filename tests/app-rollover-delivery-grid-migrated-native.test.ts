import { it } from "vitest";

import { playMigratedGrid, ROLLOVERS } from "./fixtures/app-rollover-grid-migrated/native.js";

it(
	`Grid Writers follow ${ROLLOVERS} rollovers of a migrated zone through the zone's delivery (one redirected live, one joined after the migration, two back later with the old invite, one of them with an unsent block)`,
	() => playMigratedGrid(),
	600_000
);
