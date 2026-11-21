/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers: inferred fixture shapes. */
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";

import type { LongRoomOptions } from "./fixtures/canvas-chat-lull/long-room-driver.js";
import { openTrackZRoom, type ProofEvent, type TrackZRoom } from "./fixtures/track-z/default-room.js";

// Track 47 (ii), RED first: the browser-default creator's first maintained lulls decide on the
// retention path, so no lull of the first two runs the existing path's multi-pass fallback.
//
// On the browser default (room database with retention and the scheduled lull, fake-indexeddb,
// tests/fixtures/track-z) the creator's first maintained lull (e4) has no retirement control for
// some owners yet: the existing path creates them in its own transactions. Stage 1 (slice 14b)
// declines such a boundary ("ahe-birth": births stayed on the existing path), so the existing
// path runs. Its first pass creates the controls and finishes journal and signing drains based on
// this same closed epoch; the next passes then decline again ("journal-same-epoch",
// "signing-same-epoch") and the lull runs four existing passes (m62: 4.4-4.7 s in Chromium,
// 1.5 s here). Only the next lull (e5) applies stage 1 and records the ledger, so the ledger
// path starts at e6.
//
// What must hold instead, per role-attributed creator events of each lull window (from the
// seal to the scheduled lull of the adopted epoch):
// - the first maintained lull: no `room-retention-declined`, exactly one `room-retention-pass`
//   (applied, `acquisition: "cold"`: stage 1, the open verification, which creates the missing
//   controls inside step B's one room transaction) and the ledger recorded;
// - the second maintained lull: no `room-retention-declined`, exactly one `room-retention-pass`,
//   applied from the ledger (`acquisition: "ledger"`).
// The first maintained lull cannot itself be a ledger lull: the ledger is created by a complete
// stage-1 boundary (the open verification), and there is none before it.

const EPOCHS = 7;

const rooms = new Set<TrackZRoom>();
afterEach(async () => {
	const failures = await Promise.all([...rooms].map((room) => room.close()));
	rooms.clear();
	expect(failures.flat()).toEqual([]);
}, 300_000);

const options = (app: "canvas" | "chat", recipient: "receive-only" | "writer"): LongRoomOptions => ({
	app,
	host: "room",
	recipient,
	bound: "shipped",
	epochs: 0,
	moves: 2,
	lullMoves: 0,
});

type Lull = Readonly<{
	epoch: number;
	result: string;
	ms: number;
	declined: readonly string[];
	passes: readonly Readonly<{ outcome: unknown; acquisition: unknown; reason: unknown }>[];
	ledger: readonly Readonly<{ action: unknown; source: unknown; reason: unknown }>[];
}>;

it.each([
	["canvas", "receive-only"],
	["chat", "writer"],
] as const)(
	"the browser-default creator's first maintained lulls decide on the retention path, without the existing multi-pass fallback (%s, %s recipient)",
	async (app, recipient) => {
		const opts = options(app, recipient);
		const room = await openTrackZRoom(opts, "default");
		rooms.add(room);
		const events = room.events.creator;
		const delivered: [number | null, number | null] = [null, null];
		const flush = async (from: 0 | 1) => {
			const source = from === 0 ? room.creator : room.recipient;
			const rows = await source.published(delivered[from]);
			const last = rows.at(-1);
			if (last === undefined) return;
			await (from === 0 ? room.recipient : room.creator).receive(rows);
			delivered[from] = last.authorSequence;
		};
		const lulls: Lull[] = [];
		for (let epoch = 0; epoch < EPOCHS; epoch++) {
			for (let ordinal = 0; ordinal < opts.moves; ordinal++) {
				await room.creator.issue(epoch, ordinal);
				await flush(0);
				if (recipient === "writer") {
					await room.recipient.issue(epoch, ordinal);
					await flush(1);
				}
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
			const mark = events.length;
			await room.creator.seal(epoch);
			await room.creator.adopt();
			const exported = await room.creator.exportOffer();
			const adopted = epoch + 1;
			const lullOf = () =>
				events.slice(mark).find((event) => event.kind === "recovery-pool-lull" && Number(event.epoch) === adopted);
			while (lullOf() === undefined) await nextTurn();
			const lull = lullOf() as ProofEvent;
			const window = events.slice(mark, events.indexOf(lull) + 1);
			lulls.push({
				epoch: adopted,
				result: String(lull.result),
				ms: Math.round(Number(lull.ms) * 10) / 10,
				declined: window
					.filter((event) => event.kind === "room-retention-declined")
					.map((event) => String(event.reason)),
				passes: window
					.filter((event) => event.kind === "room-retention-pass")
					.map((event) => ({ outcome: event.outcome, acquisition: event.acquisition, reason: event.reason })),
				ledger: window
					.filter((event) => event.kind === "room-retention-ledger")
					.map((event) => ({ action: event.action, source: event.source, reason: event.reason })),
			});
			await room.recipient.install(exported.offer);
			expect(await room.recipient.authorityEpoch()).toBe(adopted);
		}
		process.stdout.write(`RETENTION_FIRST_MAINTENANCE ${JSON.stringify({ app, lulls })}\n`);
		const maintained = lulls.filter((lull) => lull.result === "maintained");
		expect(maintained.length, JSON.stringify(lulls.map((lull) => [lull.epoch, lull.result]))).toBeGreaterThanOrEqual(3);
		const [first, second] = maintained as [Lull, Lull];
		const at = (lull: Lull) => `e${lull.epoch}: ${JSON.stringify(lull)}`;
		// The first maintained lull: stage 1 applies once (the open verification) and records the ledger.
		expect(first.declined, at(first)).toEqual([]);
		expect(first.passes, at(first)).toEqual([{ outcome: "applied", acquisition: "cold", reason: undefined }]);
		expect(
			first.ledger.some((event) => event.action === "recorded" && event.source === "open-verification"),
			at(first)
		).toBe(true);
		// The second: the ledger path.
		expect(second.declined, at(second)).toEqual([]);
		expect(second.passes, at(second)).toEqual([{ outcome: "applied", acquisition: "ledger", reason: undefined }]);
		// Every later maintained lull stays on the ledger path.
		for (const lull of maintained.slice(2)) {
			expect(lull.declined, at(lull)).toEqual([]);
			expect(lull.passes, at(lull)).toEqual([{ outcome: "applied", acquisition: "ledger", reason: undefined }]);
		}
	},
	1_800_000
);
