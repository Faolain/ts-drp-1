import { expect, it } from "vitest";

import {
	enterMigrationSourceCustody,
	enterSourcePlaneTurn,
} from "../packages/node/src/internal/migration-source-turns.js";

// The old zone's plane and the new zone share the old zone's stores, whose one native read reservation refuses a
// second reader.
const settled = async (turn: Promise<unknown>): Promise<boolean> => {
	let done = false;
	void turn.then(() => {
		done = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 5));
	return done;
};

it("a custody waits for the reads under way, and later reads wait for every custody", async () => {
	const journal = {};
	const endFirstRead = await enterSourcePlaneTurn(journal);
	const custody = enterMigrationSourceCustody(journal);
	const laterRead = enterSourcePlaneTurn(journal);
	expect(await settled(custody)).toBe(false);
	expect(await settled(laterRead)).toBe(false);
	endFirstRead();
	const endCustody = await custody;
	// A custody taken inside another one is granted at once.
	const endNested = await enterMigrationSourceCustody(journal);
	endCustody();
	expect(await settled(laterRead)).toBe(false);
	endNested();
	(await laterRead)();
});

it("reads of one store share a turn, and other stores are not held up", async () => {
	const journal = {};
	const ends = [await enterSourcePlaneTurn(journal), await enterSourcePlaneTurn(journal)];
	for (const end of ends) end();
	const endCustody = await enterMigrationSourceCustody(journal);
	(await enterSourcePlaneTurn({}))();
	endCustody();
});
