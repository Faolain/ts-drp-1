// The same module instance the node package sizes with (the workspace package resolves to its build).
import { issuanceOrdinaryWidthWork } from "@ts-drp/issuance-store/maintenance";
import { afterEach, expect, it } from "vitest";

// Delta program Q4a (packages/issuance-store/formal/issuance-row-width-carry.qnt; D-Q, coordinator GO 2026-12-04).
// Run normal and with TS_DRP_DEBUG_QUOTE_STATE=1 (every remembered answer is then also derived in full and compared).
// Every ordinary creator move's capacity derivation sized the native issuance rows with
// issuanceOrdinaryFinishingCapacityWidths, which classified, encoded and shaped every retained lineage, issued and
// outbox row again and encoded and hashed the whole rows image (whose result it discarded): ~0.78 ms per move at 14
// retained rows, growing with every local issue, though a move changes only its own rows.
//
// Counted (issuanceOrdinaryWidthWork): per move, the widths calls, the retained rows they sized and the rows whose
// facts they derived themselves. The bar: once its connection's table is built, a call derives at most the move's own
// delta (a new issued row, its outbox row, its lineage and one changed outbox row: 4), and no call encodes the whole
// image; at most one move per epoch derives every row (the first call for a room's issuing author in the process, or
// after its remembered table was evicted). Not vacuous: moves size well over 4 retained rows per call.

const EPOCHS = Number(process.env.ISSUANCE_WIDTH_EPOCHS ?? 4);
const OWN_DELTA = 4;

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	const { closeLongRooms } = await import("./fixtures/canvas-chat-lull/node-long-room.js");
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type Move = Readonly<{ epoch: number; calls: number; rowsSeen: number; rowsDerived: number; imageEncodes: number }>;

it("an ordinary move sizes its native issuance rows from its own delta, not every retained row", async () => {
	const { runLongRoom } = await import("./fixtures/canvas-chat-lull/node-long-room.js");
	const moves: Move[] = [];
	let last = { ...issuanceOrdinaryWidthWork };
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		if (event.kind !== "creator-issuance-quote") return;
		const now = { ...issuanceOrdinaryWidthWork };
		moves.push({
			epoch: Number(event.epoch),
			calls: now.calls - last.calls,
			rowsSeen: now.rowsSeen - last.rowsSeen,
			rowsDerived: now.rowsDerived - last.rowsDerived,
			imageEncodes: now.imageEncodes - last.imageEncodes,
		});
		last = now;
	});
	const run = await runLongRoom({
		app: "chat",
		host: "node",
		recipient: "writer",
		bound: "shipped",
		epochs: EPOCHS,
		moves: 4,
		lullMoves: 2,
		lullLocalAfter: "delivery",
	});
	expect(run.epochs).toHaveLength(EPOCHS);
	const sized = moves.filter((move) => move.calls > 0);
	const over = sized.filter((move) => move.rowsDerived > OWN_DELTA * move.calls || move.imageEncodes > 0);
	const overPerEpoch = new Map<number, number>();
	for (const move of over) overPerEpoch.set(move.epoch, (overPerEpoch.get(move.epoch) ?? 0) + 1);
	const rebuildEpochs = [...overPerEpoch].filter(([, count]) => count > 1);
	console.info(
		"ISSUANCE_WIDTHS",
		JSON.stringify({
			totals: issuanceOrdinaryWidthWork,
			sized: sized.length,
			over: over.length,
			rebuildEpochs,
			sample: sized.slice(-4),
		})
	);
	// Not vacuous: moves size their rows, and later moves retain well over the own delta.
	expect(sized.length).toBeGreaterThan(EPOCHS);
	expect(sized.some((move) => move.rowsSeen > 2 * OWN_DELTA * move.calls)).toBe(true);
	expect(rebuildEpochs).toEqual([]);
	// Debug mode: the remembered answers were cross-checked against the full derivation (a divergence refuses).
	if (process.env.TS_DRP_DEBUG_QUOTE_STATE === "1") expect(issuanceOrdinaryWidthWork.crossChecked).toBeGreaterThan(0);
}, 900_000);
