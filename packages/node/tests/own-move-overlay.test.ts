import { describe, expect, it } from "vitest";

import {
	createOwnMoveLedger,
	type OwnMoveLedger,
	type OwnMovePlan,
	ownMoveReplacementIndexes,
	type OwnMoveRow,
	type OwnMoveSource,
} from "../src/internal/own-move-overlay.js";

// The own-move ledger (docs/realtime-latency/tracks/47-own-move-overlay): a member's own accepted moves
// not yet settled, and its application's kept moves, as the rows its view folds after every authoritative
// row. A move is held from its acceptance until it settles, is declined, or its policy ends it; every exit
// that is not a settlement is reported.

const ME = "bb".repeat(32);
const LIMIT = 64;
type Operation = Readonly<Record<string, unknown>>;

const place = (id: string, x: number): Operation => Object.freeze({ action: "placeBlock", id, kind: "stone", x, y: 7 });
const trade = (id: string): Operation => Object.freeze({ action: "trade", id, x: 0 });
let identityReads = 0;
const identityOf = (operation: Operation): string | undefined => {
	identityReads++;
	return operation.action === "placeBlock" ? `placeBlock\u0000${String(operation.id)}` : undefined;
};
const ledgerFor = (limit = LIMIT): OwnMoveLedger =>
	createOwnMoveLedger({ author: ME, limit, identityOf, signedAgain: ({ action }) => action !== "trade" });

/** One own row of `epoch` at author sequence `sequence` carrying `operations`. */
const ownRow = (sequence: number, epoch: number, ...operations: Operation[]): OwnMoveRow =>
	Object.freeze({
		sequence,
		epoch,
		operations: Object.freeze(
			operations.map((operation, operationIndex) =>
				Object.freeze({ operation, operationIndex, logicalTime: 3 + sequence * 2 + operationIndex })
			)
		),
	});
const source = (row: OwnMoveRow): OwnMoveSource =>
	Object.freeze({ authorSequence: row.sequence, epoch: row.epoch, intents: row.operations });
/** The overlay as `state id@x`, in order. */
const shown = (ledger: OwnMoveLedger): string[] => {
	const { rows, states } = ledger.overlay();
	return rows.map(({ operation }, index) => `${states[index]} ${String(operation.id)}@${String(operation.x)}`);
};
const entry = (
	sourceSequence: number,
	disposition: string,
	replacementSequence: number | null = null
): OwnMovePlan["entries"][number] => ({ sourceSequence, disposition, replacementSequence });
const record = (
	sourceSequence: number,
	operation: Operation,
	reissueSequence: number | null = null
): NonNullable<OwnMovePlan["handBacks"]>[number] => ({ sourceSequence, intent: 0, operation, reissueSequence });
/** A ledger holding one displaced move per operation (sequences from 5, epoch 1; epoch 2 installed). */
const displaced = (...operations: Operation[]): Readonly<{ ledger: OwnMoveLedger; rows: OwnMoveRow[] }> => {
	const ledger = ledgerFor();
	const rows = operations.map((operation, index) => ownRow(5 + index, 1, operation));
	for (const row of rows) ledger.accepted(row);
	ledger.installed(2, null);
	return { ledger, rows };
};
/** The same moves, given back by the settlement window. */
const givenBack = (...operations: Operation[]): Readonly<{ ledger: OwnMoveLedger; rows: OwnMoveRow[] }> => {
	const { ledger, rows } = displaced(...operations);
	const plan = {
		entries: rows.map((row) => entry(row.sequence, "expire")),
		handBacks: rows.map((row) => record(row.sequence, row.operations[0].operation)),
	};
	ledger.reconcile({ epoch: 2, ownCurrentRows: [], sources: rows.map(source), plan });
	return { ledger, rows };
};

describe("own-move ledger: an accepted move is held until it settles", () => {
	it("a move in this epoch's rows adds nothing: its row shows it", () => {
		const ledger = ledgerFor();
		ledger.accepted(ownRow(5, 0, place("a", 1)));
		expect(ledger.size()).toBe(1);
		expect(shown(ledger)).toEqual([]);
	});

	it("at install a move within the creator's frontier settles and one above it is shown, never as confirmed", () => {
		const ledger = ledgerFor();
		ledger.accepted(ownRow(5, 1, place("a", 1)));
		ledger.accepted(ownRow(6, 1, place("b", 2)));
		ledger.installed(2, 5);
		expect(shown(ledger)).toEqual(["displaced b@2"]);
		const [row] = ledger.overlay().rows;
		expect(row).toMatchObject({ author: ME, authorSequence: -1, operationCount: 1, operationIndex: 0 });
		expect(row.vertexDigest).toMatch(/^pending:own:/u);
	});

	it("displaced moves return one at a time: each leaves the overlay as its own replacement row commits", () => {
		const { ledger } = displaced(place("a", 1), place("b", 2), place("c", 3));
		expect(shown(ledger)).toEqual(["displaced a@1", "displaced b@2", "displaced c@3"]);
		ledger.carried(5, [0], 0, ownRow(8, 2, place("a", 1)));
		expect(shown(ledger)).toEqual(["displaced b@2", "displaced c@3"]);
		ledger.carried(6, [0], 0, ownRow(9, 2, place("b", 2)));
		expect(shown(ledger)).toEqual(["displaced c@3"]);
		ledger.carried(7, [0], 0, ownRow(10, 2, place("c", 3)));
		expect(shown(ledger)).toEqual([]);
		expect(ledger.size()).toBe(3);
		ledger.installed(3, 10);
		expect(ledger.size()).toBe(0);
	});

	it("a chunked replacement takes only the intents of its chunk", () => {
		const ledger = ledgerFor();
		ledger.accepted(ownRow(5, 1, place("a", 1), place("b", 2), place("c", 3)));
		ledger.installed(2, null);
		ledger.carried(5, [0, 1, 2], 0, ownRow(9, 2, place("a", 1), place("b", 2)));
		expect(shown(ledger)).toEqual(["displaced c@3"]);
		ledger.carried(5, [0, 1, 2], 2, ownRow(10, 2, place("c", 3)));
		expect(shown(ledger)).toEqual([]);
	});

	it("two rollovers in a row: a replacement displaced again is shown again, once", () => {
		const { ledger, rows } = displaced(place("a", 1));
		const replacement = ownRow(9, 2, place("a", 1));
		ledger.carried(5, [0], 0, replacement);
		ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [replacement],
			sources: rows.map(source),
			plan: { entries: [entry(5, "rebase", 9)] },
		});
		expect(shown(ledger)).toEqual([]);
		ledger.installed(3, null);
		expect(shown(ledger)).toEqual(["displaced a@1"]);
		// The same rollovers with no drain between them.
		const { ledger: second } = displaced(place("a", 1));
		second.installed(3, null);
		expect(shown(second)).toEqual(["displaced a@1"]);
	});

	it("an unknown frontier shows the closed epoch's moves until the drain says where they are", () => {
		const ledger = ledgerFor();
		ledger.accepted(ownRow(5, 1, place("a", 1)));
		ledger.installed(2, undefined);
		expect(shown(ledger)).toEqual(["displaced a@1"]);
		ledger.reconcile({ epoch: 2, ownCurrentRows: [], sources: [], plan: { entries: [] } });
		expect(ledger.size()).toBe(0);
		expect(shown(ledger)).toEqual([]);
	});

	it("a given-back move is shown until its reissue row commits", () => {
		const { ledger } = givenBack(place("a", 1));
		expect(shown(ledger)).toEqual(["given-back a@1"]);
		ledger.accepted(ownRow(11, 2, place("a", 1)), [{ sourceSequence: 5, intent: 0 }]);
		expect(shown(ledger)).toEqual([]);
		ledger.reached(11);
		expect(ledger.size()).toBe(0);
	});

	it("the overlay is the same object until the own moves change", () => {
		const { ledger } = displaced(place("a", 1));
		const before = ledger.overlay();
		ledger.accepted(ownRow(9, 2, place("z", 1)));
		expect(ledger.overlay()).toBe(before);
	});
});

describe("own-move ledger: an older own move never shows over a newer one", () => {
	it("of two displaced moves of a block only the newer shows, also while the older one's replacement lands", () => {
		const { ledger } = displaced(place("a", 1), place("a", 2));
		expect(shown(ledger)).toEqual(["displaced a@2"]);
		ledger.carried(5, [0], 0, ownRow(9, 2, place("a", 1)));
		expect(shown(ledger)).toEqual(["displaced a@2"]);
	});

	it("a newer accepted move hides the displaced and given-back one of its block at once, and after it settles", () => {
		for (const { ledger } of [displaced(place("a", 1), place("b", 2)), givenBack(place("a", 1), place("b", 2))]) {
			ledger.accepted(ownRow(9, 2, place("a", 4)));
			expect(shown(ledger).map((row) => row.split(" ")[1])).toEqual(["b@2"]);
			ledger.reached(9);
			ledger.installed(3, 9);
			expect(shown(ledger).map((row) => row.split(" ")[1])).toEqual(["b@2"]);
		}
	});

	it("the newer move is declined: the older one the author still has shows again", () => {
		const { ledger, rows } = displaced(place("a", 1), place("a", 2));
		ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [],
			sources: rows.map(source),
			plan: { entries: [entry(5, "rebase"), entry(6, "expire")], handBacks: [record(6, place("a", 2))] },
		});
		expect(shown(ledger)).toEqual(["given-back a@2"]);
		ledger.declined({ sourceSequence: 6, intent: 0 }, "application");
		expect(shown(ledger)).toEqual(["displaced a@1"]);
	});

	it("a kept move stands over the accepted ones asked before it, and leaves as its own row commits", () => {
		const { ledger } = displaced(place("a", 1));
		ledger.setPending([
			{ order: 1, operation: place("a", 2), state: "offered" },
			{ order: 2, operation: place("k", 5), state: "kept" },
		]);
		expect(shown(ledger)).toEqual(["kept a@2", "kept k@5"]);
		// Accepted, before the application stops listing it: its row shows it, and nothing older returns.
		ledger.accepted(ownRow(9, 2, place("a", 2)));
		expect(shown(ledger)).toEqual(["kept k@5"]);
		// ... also when the next rollover displaces it before then.
		ledger.installed(3, null);
		expect(shown(ledger)).toEqual(["displaced a@2", "kept k@5"]);
		ledger.setPending([]);
		expect(shown(ledger)).toEqual(["displaced a@2"]);
	});

	it("a newer move in issue() hides an older kept one as its row commits, and an older one does not", () => {
		const ledger = ledgerFor();
		ledger.setPending([{ order: 1, operation: place("a", 1), state: "kept" }]);
		ledger.setPending([
			{ order: 1, operation: place("a", 1), state: "kept" },
			{ order: 2, operation: place("a", 2), state: "issuing" },
		]);
		expect(shown(ledger)).toEqual(["kept a@1"]);
		ledger.accepted(ownRow(5, 0, place("a", 2)));
		expect(shown(ledger)).toEqual([]);
		const reversed = ledgerFor();
		reversed.setPending([
			{ order: 1, operation: place("a", 1), state: "issuing" },
			{ order: 2, operation: place("a", 2), state: "kept" },
		]);
		reversed.accepted(ownRow(5, 0, place("a", 1)));
		expect(shown(reversed)).toEqual(["kept a@2"]);
	});
});

describe("own-move ledger: which move a row or a record is", () => {
	it("an older kept move stays hidden behind a newer one that committed, also when that one's call failed", () => {
		const ledger = ledgerFor();
		ledger.setPending([
			{ order: 1, operation: place("a", 1), state: "kept" },
			{ order: 2, operation: place("a", 2), state: "issuing" },
		]);
		ledger.accepted(ownRow(5, 0, place("a", 2)));
		// Its call rejected after the commit: the application lists the older one alone again.
		ledger.setPending([{ order: 1, operation: place("a", 1), state: "kept" }]);
		expect(shown(ledger)).toEqual([]);
	});

	it("a row that commits is the move being issued, not an equal one that waits", () => {
		const ledger = ledgerFor();
		ledger.setPending([
			{ order: 1, operation: place("a", 1), state: "kept" },
			{ order: 2, operation: place("a", 2), state: "kept" },
			{ order: 3, operation: place("a", 1), state: "issuing" },
		]);
		expect(shown(ledger)).toEqual(["kept a@2"]);
		ledger.accepted(ownRow(5, 0, place("a", 1)));
		expect(shown(ledger)).toEqual([]);
	});

	it("a replacement without the row's expired operations carries the others, now and after a reload", () => {
		const batch = ownRow(5, 1, trade("t"), place("a", 1));
		const replacement = ownRow(6, 2, place("a", 1));
		const ledger = ledgerFor();
		ledger.accepted(batch);
		ledger.installed(2, null);
		expect(shown(ledger)).toEqual(["displaced a@1"]);
		ledger.carried(
			5,
			ownMoveReplacementIndexes(batch.operations, ({ action }) => action !== "trade"),
			0,
			replacement
		);
		expect(shown(ledger)).toEqual([]);
		const plan = { entries: [entry(5, "rebase", 6)] };
		const state = { epoch: 2, ownCurrentRows: [replacement], sources: [source(batch)], plan };
		const trades = [{ reason: "expired", operation: trade("t"), origin: { sequence: 5, index: 0 } }];
		expect(ledger.reconcile(state)).toEqual(trades);
		expect([ledger.size(), shown(ledger)]).toEqual([1, []]);
		const reopened = ledgerFor();
		reopened.reconcile(state);
		expect([reopened.size(), shown(reopened)]).toEqual([1, []]);
		// Displaced again: it keeps its place in the first row.
		reopened.installed(3, null);
		expect(shown(reopened)).toEqual(["displaced a@1"]);
	});

	it("a row of the room this one was moved from is never this room's row of the same number", () => {
		const moved = 5 - 2 ** 40;
		const own = ownRow(5, 1, place("own", 1));
		const old = { ...ownRow(5, 0, place("old", 2)), sequence: moved };
		const settled = { ...ownRow(6, 0, place("done", 3)), sequence: moved + 1 };
		const ledger = ledgerFor();
		ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [],
			sources: [own, old, settled].map(source),
			plan: { entries: [entry(moved, "rebase"), entry(moved + 1, "expire"), entry(5, "rebase", 9)] },
		});
		expect(shown(ledger)).toEqual(["displaced old@2"]);
		// Given back: the record is named by its number in the old room.
		ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [],
			sources: [old].map(source),
			plan: { entries: [entry(moved, "expire")], handBacks: [{ ...record(5, place("old", 2)), rowSequence: moved }] },
		});
		expect(shown(ledger)).toEqual(["given-back old@2"]);
		ledger.accepted(ownRow(10, 2, place("old", 2)), [{ sourceSequence: 5, intent: 0 }]);
		expect([ledger.size(), shown(ledger)]).toEqual([1, []]);
	});

	it("after a reload, a reissued first move of a batch does not hide the batch's later one", () => {
		const batch = ownRow(5, 0, place("a", 1), place("a", 2));
		const reissue = ownRow(6, 2, place("a", 1));
		const ledger = ledgerFor();
		// A merge dropped the first move's consumed record: only its reissue's origin is left.
		ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [reissue],
			sources: [source(batch)],
			plan: {
				entries: [entry(5, "expire")],
				handBacks: [{ ...record(5, place("a", 2)), intent: 1 }],
				reissueOrigins: [{ originSequence: 5, reissueSequence: 6 }],
			},
		});
		expect(shown(ledger)).toEqual(["given-back a@2"]);
	});

	it("an older given-back move shows again when the newer one that hid it is declined", () => {
		const { ledger, rows } = displaced(place("a", 1), place("a", 2));
		const plan = {
			entries: rows.map((row) => entry(row.sequence, "expire")),
			handBacks: rows.map((row) => record(row.sequence, row.operations[0].operation)),
		};
		const superseded = new Set(["5:0"]);
		ledger.reconcile({ epoch: 2, ownCurrentRows: [], sources: rows.map(source), plan, superseded });
		expect(shown(ledger)).toEqual(["given-back a@2"]);
		ledger.declined({ sourceSequence: 6, intent: 0 }, "application");
		expect(shown(ledger)).toEqual(["given-back a@1"]);
	});
});

describe("own-move ledger: every other exit is reported", () => {
	it("a move whose retained row the application abandoned leaves at once", () => {
		const { ledger } = displaced(place("a", 1), place("b", 2));
		expect(ledger.abandoned(5)).toEqual([
			{ reason: "abandoned", operation: place("a", 1), origin: { sequence: 5, index: 0 } },
		]);
		expect(shown(ledger)).toEqual(["displaced b@2"]);
	});

	it("a move the creator's frontier later proves committed settles: it is not reported as expired", () => {
		const { ledger, rows } = displaced(place("a", 1));
		const plan = { entries: [{ ...entry(5, "expire"), sourceResolutionKind: "frontier" }] };
		expect(ledger.reconcile({ epoch: 2, ownCurrentRows: [], sources: rows.map(source), plan })).toEqual([]);
		expect(ledger.size()).toBe(0);
	});

	it("a declined move leaves at once, with the reason, and is reported once", () => {
		const { ledger, rows } = givenBack(place("a", 1));
		expect(ledger.declined({ sourceSequence: 5, intent: 0 }, "admission-rejected")).toEqual([
			{ reason: "declined", cause: "admission-rejected", operation: place("a", 1), origin: { sequence: 5, index: 0 } },
		]);
		expect(shown(ledger)).toEqual([]);
		const plan = { entries: [entry(5, "expire")] };
		expect(ledger.reconcile({ epoch: 2, ownCurrentRows: [], sources: rows.map(source), plan })).toEqual([]);
	});

	it("a hand-back record gone without a reissue is a decline, not a settlement", () => {
		const { ledger, rows } = givenBack(place("a", 1));
		const plan = { entries: [entry(5, "expire")] };
		expect(ledger.reconcile({ epoch: 2, ownCurrentRows: [], sources: rows.map(source), plan })).toEqual([
			{ reason: "declined", cause: "absent", operation: place("a", 1), origin: { sequence: 5, index: 0 } },
		]);
	});

	it("the plan's end of a displaced move is told apart: expired by its policy, or superseded", () => {
		const { ledger, rows } = displaced(place("a", 1), place("b", 2));
		const exits = ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [],
			sources: rows.map(source),
			plan: { entries: [entry(5, "expire"), { ...entry(6, "expire"), handedBack: { reason: "superseded" } }] },
		});
		expect(exits.map(({ reason }) => reason)).toEqual(["expired", "superseded"]);
		expect(ledger.size()).toBe(0);
	});

	it("a displaced move its policy does not sign again is not shown as if it were coming back", () => {
		const { ledger } = displaced(trade("t"), place("a", 1));
		expect(shown(ledger)).toEqual(["displaced a@1"]);
	});

	it("holds at most the limit, reports what it lets go, and lets go of moves their row shows first", () => {
		const ledger = ledgerFor(4);
		ledger.accepted(ownRow(1, 1, place("old", 1)));
		ledger.installed(2, null);
		const exits = [2, 3, 4, 5, 6].flatMap((sequence) =>
			ledger.accepted(ownRow(sequence, 2, place(`n-${sequence}`, 1)))
		);
		expect(exits.map(({ reason, operation }) => `${reason} ${String(operation.id)}`)).toEqual([
			"evicted n-2",
			"evicted n-3",
		]);
		expect(ledger.size()).toBe(4);
		expect(shown(ledger)).toEqual(["displaced old@1"]);
	});
});

describe("own-move ledger: a reload rebuilds it from durable state", () => {
	it("shows the displaced and given-back moves of the scan and plan, and not the replaced one", () => {
		const ledger = ledgerFor();
		const replacement = ownRow(8, 2, place("r", 1));
		ledger.accepted(replacement);
		ledger.reconcile({
			epoch: 2,
			ownCurrentRows: [replacement],
			sources: [source(ownRow(3, 1, place("r", 1))), source(ownRow(4, 1, place("d", 2)))],
			plan: {
				entries: [entry(3, "rebase", 8), entry(6, "expire")],
				handBacks: [record(6, place("g", 3))],
			},
		});
		expect(ledger.size()).toBe(3);
		expect(shown(ledger)).toEqual(["displaced d@2", "given-back g@3"]);
	});

	it("a reissue is as old as the move it carries, though a merge dropped its record", () => {
		const ledger = ledgerFor();
		const reissue = ownRow(11, 3, place("a", 1));
		ledger.reconcile({
			epoch: 3,
			ownCurrentRows: [reissue],
			sources: [source(ownRow(6, 1, place("a", 2)))],
			plan: { entries: [entry(6, "rebase")], reissueOrigins: [{ originSequence: 4, reissueSequence: 11 }] },
		});
		expect(shown(ledger)).toEqual(["displaced a@2"]);
	});

	it("a move given back twice is as old as its first row", () => {
		const ledger = ledgerFor();
		ledger.reconcile({
			epoch: 3,
			ownCurrentRows: [],
			sources: [source(ownRow(6, 1, place("a", 2)))],
			plan: {
				entries: [entry(6, "rebase"), entry(11, "expire")],
				handBacks: [{ ...record(11, place("a", 1)), originSequence: 4 }],
			},
		});
		expect(shown(ledger)).toEqual(["displaced a@2"]);
	});

	it("a given-back move a settled newer row supersedes is held for its decline and never shown", () => {
		const ledger = ledgerFor();
		ledger.reconcile({
			epoch: 4,
			ownCurrentRows: [],
			sources: [],
			plan: { entries: [entry(5, "expire")], handBacks: [record(5, place("a", 1))] },
			superseded: new Set(["5:0"]),
		});
		expect(shown(ledger)).toEqual([]);
		expect(ledger.declined({ sourceSequence: 5, intent: 0 }, "superseded")).toHaveLength(1);
	});
});

describe("own-move ledger: cost", () => {
	it("an accepted move costs its own work and the held moves', whatever the author's history", () => {
		const reads = (history: number): number => {
			const ledger = ledgerFor();
			for (let sequence = 1; sequence <= history; sequence++) {
				ledger.accepted(ownRow(sequence, 1, place(`h-${sequence}`, 1)));
				ledger.reached(sequence);
			}
			ledger.accepted(ownRow(history + 1, 1, place("d", 1)));
			ledger.installed(2, history);
			identityReads = 0;
			for (let sequence = history + 2; sequence < history + 12; sequence++) {
				ledger.accepted(ownRow(sequence, 2, place(`n-${sequence}`, 1)));
				expect(shown(ledger)).toEqual(["displaced d@1"]);
				ledger.reached(sequence);
			}
			return identityReads;
		};
		const small = reads(10);
		expect(small).toBeLessThanOrEqual(10);
		expect(reads(5000)).toBe(small);
	});
});
