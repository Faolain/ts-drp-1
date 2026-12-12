import type * as LiveJournal from "@ts-drp/live-journal";
import { afterEach, expect, it, vi } from "vitest";

// Delta program OQ3a (packages/node/formal/creator-ordinary-consumed-drain-memo.qnt; coordinator 2026-12-03:
// acq:journal-correspond grows with history and goes into OQ3). After each step of the creator's split lull
// (row 118) the readiness capture holds the journal drain complete but unacknowledged, and every move until the
// next capture compares its fresh journal control against the candidates live-journal's own transitions make of
// the source's decoded control and rows (row 130, creatorOrdinaryJournalConsumedDrain). Those candidates are a
// deterministic function of the source's own detached bytes, yet every consuming move decoded the carriers and
// re-ran both transitions over the source's rows (1.3-2.8 ms per move, three moves per mature epoch, growing with
// the drain plan and the retained rows).
//
// Counted: the acknowledgement transition run from outside live-journal (the module export) over a rows array it
// was already run over. The source's rows are one detached array per capture, so a repeat is the same source
// re-derived; the store's own acknowledgement runs inside live-journal and is not counted, and the floor's runs
// over a fresh read. The bar: no repeat, while consuming moves still happen (not vacuous).

const EPOCHS = Number(process.env.CONSUMED_DRAIN_EPOCHS ?? 6);
const MATURE_FROM = 4;

const witness = vi.hoisted(() => ({ seen: new WeakSet<object>(), first: 0, repeats: 0 }));
vi.mock("@ts-drp/live-journal", async (importOriginal) => {
	const actual = await importOriginal<typeof LiveJournal>();
	return {
		...actual,
		acknowledgeJournalRetirementDrainControl: (
			control: Parameters<typeof actual.acknowledgeJournalRetirementDrainControl>[0],
			frames?: readonly Uint8Array[]
		): ReturnType<typeof actual.acknowledgeJournalRetirementDrainControl> => {
			if (frames !== undefined) {
				if (witness.seen.has(frames)) witness.repeats++;
				else {
					witness.seen.add(frames);
					witness.first++;
				}
			}
			return actual.acknowledgeJournalRetirementDrainControl(control, frames);
		},
	};
});

const { closeLongRooms, runLongRoom } = await import("./fixtures/canvas-chat-lull/node-long-room.js");

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type Quote = Readonly<{ epoch: number; path: string }>;

it("a held drain's consumed candidates are derived once per source, not once per move", async () => {
	const quotes: Quote[] = [];
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		if (event.kind === "creator-issuance-quote") quotes.push(event as unknown as Quote);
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
	const mature = quotes.filter((quote) => quote.epoch >= MATURE_FROM && quote.path !== "cold");
	console.info(
		"CONSUMED_DRAIN_DERIVATIONS",
		JSON.stringify({ first: witness.first, repeats: witness.repeats, mature: mature.length })
	);
	// Not vacuous: mature epochs quote on the ordinary path, and a held drain's candidates were derived.
	expect(mature.length).toBeGreaterThan(0);
	expect(witness.first).toBeGreaterThan(0);
	expect(witness.repeats).toBe(0);
}, 900_000);
