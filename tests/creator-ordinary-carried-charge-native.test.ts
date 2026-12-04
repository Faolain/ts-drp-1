import { afterEach, expect, it } from "vitest";

import { creatorKnownMaterialChargeCounts } from "../packages/node/src/internal/creator-closed-rollback-data.js";

// Delta program Q3 (packages/node/formal/creator-ordinary-carried-charge.qnt; owner 2026-12-04: D-Q approved and the
// G22 reading confirmed: a fresh book may pay the full amount computed from the carried byte length of an immutable,
// content-bound carrier, provided the amount is identical). Every ordinary creator quote opens a fresh proof book (the
// current AHE union and the journal control) and charged each of its source's known carriers into it one at a time,
// with their uses. The book's charge() scans its entries for an equal one, so the stage examined carriers x book size
// entries on every move: ~125 carriers, ~8000 entries examined and ~550 byte compares, ~1 ms at mature chat epochs,
// though the carriers are the source's immutable detached syntax and only the control changes from move to move.
//
// Counted (creatorKnownMaterialChargeCounts): per ordinary quote, the source's known carriers the stage paid and the
// book entries its charges examined; and over the run, sources created and carried plans built. The bar, at mature
// epochs: the stage examines at most one book entry per carrier on average (it does not scan the book per carrier),
// while it still pays carriers (not vacuous); and no source has more than one plan.

const EPOCHS = Number(process.env.CARRIED_CHARGE_EPOCHS ?? 6);
const MATURE_FROM = 4;

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	const { closeLongRooms } = await import("./fixtures/canvas-chat-lull/node-long-room.js");
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type Quote = Readonly<{ epoch: number; path: string; quotes: number; carriers: number; examined: number }>;

it("an ordinary quote pays its source's known carriers without scanning its book per carrier", async () => {
	const { runLongRoom } = await import("./fixtures/canvas-chat-lull/node-long-room.js");
	const quotes: Quote[] = [];
	let last = creatorKnownMaterialChargeCounts();
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		if (event.kind !== "creator-issuance-quote") return;
		const now = creatorKnownMaterialChargeCounts();
		quotes.push({
			epoch: Number(event.epoch),
			path: String(event.path),
			quotes: now.quotes - last.quotes,
			carriers: now.carriers - last.carriers,
			examined: now.examined - last.examined,
		});
		last = now;
	});
	const run = await runLongRoom({
		app: "chat",
		host: "node",
		recipient: "writer",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 2,
		lullMoves: 2,
		lullLocalAfter: "delivery",
	});
	expect(run.epochs).toHaveLength(EPOCHS);
	const totals = creatorKnownMaterialChargeCounts();
	const mature = quotes.filter((quote) => quote.epoch >= MATURE_FROM && quote.quotes > 0);
	const over = mature.filter((quote) => quote.examined > quote.carriers);
	console.info(
		"CARRIED_CHARGE",
		JSON.stringify({
			totals,
			mature: mature.length,
			over: over.length,
			sample: mature.slice(0, 4),
			worst: over.slice(0, 4),
		})
	);
	// Not vacuous: mature epochs quote on the ordinary path and pay known carriers.
	expect(mature.length).toBeGreaterThan(0);
	expect(mature.every((quote) => quote.carriers > 0)).toBe(true);
	expect(over).toEqual([]);
	expect(totals.plans).toBeLessThanOrEqual(totals.sources);
	// TS_DRP_DEBUG_QUOTE_STATE=1: every carried stage was recomputed in full and found equal (a divergence refuses).
	if (process.env.TS_DRP_DEBUG_QUOTE_STATE === "1") {
		expect(totals.carried).toBeGreaterThan(0);
		expect(totals.crossChecked).toBe(totals.carried);
	}
}, 900_000);
