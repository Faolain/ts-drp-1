import { afterEach, expect, it } from "vitest";

import { closeLongRooms, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";

// Decision row 127 (delta program A1): the creator's prospective maintenance composition folds each
// unchanged subtree once per composition instead of once per occurrence.
//
// Found by instrumenting the composition (delta-program/runs/a1, Chat long room, Node SQLite, 6
// epochs): an outer composition with 8 to 12 summary schedules folded 0.28 to 0.5 million items, and
// 86% of them lay inside a subtree that the same composition had already folded (the per-schedule
// participant controls, their preparations, the drain plans re-measured at every batch, and each
// generation candidate's source embedded in its preparation and in four AHE controls). Compose was
// 1.96 s of the creator's 11.4 s post-adoption lull at 1x and 1.85 s of its in-lull quote CPU.
//
// The assertion counts object nodes visited by the width fold in each outer composition against the
// distinct objects among them (the creator's `maintenance-composition-folds` proof event), never wall
// time. Before the fix every occurrence is folded in full: several visits per distinct object.
//
// The memo is exact by construction (packages/node/formal/maintenance-fold-memo.qnt): it holds only
// subtrees whose every object is frozen, lives for one synchronous composition, is keyed by the
// primitive width function, and a hit that could pass a bound falls back to the full fold, so a
// refusal happens at the same node with the same message.
//
// Driven on the default Node SQLite host with the shipped Chat composition, a Writer recipient,
// genuine seal, adoption, export, install and both roles' lulls (tests/fixtures/canvas-chat-lull/).

const EPOCHS = 6;
// A composition this large runs the deep pool's summary schedules and generation passes.
const DEEP_DISTINCT = 400;
// Measured at the RED (f365afdf2 + census): 3.9 to 9.6 visits per distinct object, rising with the
// pool's depth. After the fix: 1.7 to 2.4. What is still visited more than once is caller-owned and
// not frozen (the capture's floor and journal images, decoded Cut records), which the composition must
// not freeze, and one-shot wrappers. The RED's first bound (2) was set before measuring the fix; 3
// separates the two cleanly.
const VISITS_PER_DISTINCT = 3;

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__maintenanceFoldMemoCheck");
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

it("the creator's maintenance composition folds each unchanged subtree once, not once per occurrence", async () => {
	// Debug cross-check (row 127): every memo hit in this run is refolded in full and must agree, or the
	// composition refuses (MAINTENANCE_FOLD_MEMO_DIVERGED) and the room's outcome changes.
	Reflect.set(globalThis, "__maintenanceFoldMemoCheck", true);
	const compositions: { objectVisits: number; distinctObjects: number }[] = [];
	const run = await runLongRoom(
		{
			app: "chat",
			host: "node",
			recipient: "writer",
			bound: "shipped",
			epochs: EPOCHS,
			moves: 2,
			lullMoves: 2,
			lullLocalAfter: "delivery",
		},
		{
			onEvent: (role, event) => {
				if (role !== "creator" || event.kind !== "maintenance-composition-folds") return;
				compositions.push({ objectVisits: Number(event.objectVisits), distinctObjects: Number(event.distinctObjects) });
			},
		}
	);
	const deep = compositions.filter((composition) => composition.distinctObjects >= DEEP_DISTINCT);
	const summary = JSON.stringify({
		compositions: compositions.length,
		deep: deep.map((composition) => [composition.objectVisits, composition.distinctObjects]),
	});
	console.log("CREATOR_MAINTENANCE_FOLD_ONCE", summary);
	expect(run.epochs, summary).toHaveLength(EPOCHS);
	// Not vacuous: the mature epochs' lulls and quotes ran deep compositions.
	expect(deep.length, summary).toBeGreaterThanOrEqual(4);
	for (const composition of deep)
		expect(composition.objectVisits, summary).toBeLessThanOrEqual(VISITS_PER_DISTINCT * composition.distinctObjects);
}, 900_000);
