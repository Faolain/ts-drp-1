/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers: inferred fixture shapes. */
import { afterEach, expect, it } from "vitest";

import type { LongRoomOptions, WireRow } from "./fixtures/canvas-chat-lull/long-room-driver.js";
import { requiredValue } from "./fixtures/required-value.js";
import { openTrackZRoom, type ProofEvent, type TrackZRoom } from "./fixtures/track-z/default-room.js";

// RED first (R0): a member's completed lull asks for retained history once, and only when the plane
// refused ingress since its last lull repair.
//
// Today every completed recipient lull step ("done", "maintained") calls the transport's
// `requestRetainedHistory()` (v3-room.ts recipientLullStep). On the shipped RoomNetwork that is the
// cold-join schedule: seven requests over 15 s (RETAINED_REQUEST_DELAYS), each a full targeted
// retained republish of the member's epoch journal to the creator plus a HISTORY_REQUEST the
// creator answers with its own republish. Chromium 1x on EPYC: 189 of the member's request
// triggers in 252 s are 27 lulls x 7, 17% of member wall time in replay custody turns, although
// the lull's stated purpose (arrivals refused at the bounded input pool behind the boundary) is
// already repaired by Track AA's refused/capacity gaps
// (.logs/realtime-resume-2026-11-10/gate-inst-w1x-e1, boat/inst-rxt.py).
//
// What must hold:
// - a lull that completes with no ingress refused since the last lull repair asks nothing;
// - a lull that completes after a refusal asks exactly once, through the single retained request
//   (`requestMissingRetainedHistory`), never the cold-join schedule, and the refused row, once the
//   request is answered, is admitted.

const EPOCHS = 8;
const REFUSE_AT = 5;
const QUEUE = 32; // v3-live MAX_ADMITTED_INPUT_JOBS

const rooms = new Set<TrackZRoom>();
afterEach(async () => {
	const failures = await Promise.all([...rooms].map((room) => room.close()));
	rooms.clear();
	expect(failures.flat()).toEqual([]);
}, 300_000);

const options: LongRoomOptions = {
	app: "chat",
	host: "room",
	recipient: "writer",
	bound: "shipped",
	epochs: 0,
	moves: 2,
	lullMoves: 0,
};

type Row = Readonly<{ epoch: number; lull: string | null; refused: boolean; scheduled: number; single: number }>;

it("a member's completed lull asks for retained history once, and only after a refusal (browser default, chat writer)", async () => {
	const room = await openTrackZRoom(options, "default", { singleRetainedRequest: true });
	rooms.add(room);
	const events = room.events.recipient;
	const requests = () => requiredValue(room.recipient.retainedRequests).call(room.recipient);
	const delivered: [number | null, number | null] = [null, null];
	const flush = async (from: 0 | 1) => {
		const source = from === 0 ? room.creator : room.recipient;
		const rows = await source.published(delivered[from]);
		const last = rows.at(-1);
		if (last === undefined) return;
		await (from === 0 ? room.recipient : room.creator).receive(rows);
		delivered[from] = last.authorSequence;
	};
	const lullAt = (from: number, epoch: number) =>
		events.slice(from).find((event) => event.kind === "recovery-pool-lull" && Number(event.epoch) === epoch);
	const rows: Row[] = [];
	let installedAt = 0;
	let refusedRow: WireRow | undefined;
	let refusedAdmitted: boolean | null = null;
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		const before = requests();
		// The member's scheduled lull at its current epoch (after its install) completes first.
		let lull: ProofEvent | undefined;
		if (epoch > 0)
			for (let wait = 0; wait < 1_200 && lull === undefined; wait++) {
				lull = lullAt(installedAt, epoch);
				if (lull === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
			}
		await new Promise((resolve) => setTimeout(resolve, 200));
		const after = requests();
		rows.push({
			epoch,
			lull: lull === undefined ? null : String(lull.result),
			refused: epoch === REFUSE_AT + 1,
			scheduled: after.scheduled - before.scheduled,
			single: after.single - before.single,
		});
		if (epoch === REFUSE_AT + 1 && refusedRow !== undefined) {
			// The request is answered: the refused row is delivered again and admitted.
			await room.recipient.receive([refusedRow]);
			const accepted = await room.recipient.accepted(0);
			refusedAdmitted = accepted.includes(refusedRow.digest);
			delivered[0] = refusedRow.authorSequence;
		}
		for (let ordinal = 0; ordinal < options.moves; ordinal++) {
			await room.creator.issue(epoch, ordinal);
			await flush(0);
			await room.recipient.issue(epoch, ordinal);
			await flush(1);
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
		await room.creator.seal(epoch);
		await room.creator.adopt();
		const exported = await room.creator.exportOffer();
		let filler: WireRow | undefined;
		if (epoch === REFUSE_AT) {
			// One creator move of the next epoch, which the member's bounded input queue refuses right
			// after its install (before its lull completes): the queue is filled with copies of a row it
			// already holds, then the new row arrives in the same synchronous burst.
			filler = (await room.creator.published(null)).at(-1);
			await room.creator.issue(epoch + 1, 99);
			refusedRow = (await room.creator.published(delivered[0])).at(-1);
			if (refusedRow === undefined || filler === undefined) throw new TypeError("LULL_REPAIR_ONCE_NO_ROWS");
		}
		installedAt = events.length;
		await room.recipient.install(exported.offer);
		if (filler !== undefined && refusedRow !== undefined) {
			requiredValue(room.recipient.inject).call(room.recipient, [filler], QUEUE);
			requiredValue(room.recipient.inject).call(room.recipient, [refusedRow], 1);
		}
		expect(await room.recipient.authorityEpoch()).toBe(epoch + 1);
		if (refusedRow !== undefined && epoch === REFUSE_AT)
			expect(
				(await room.recipient.accepted(0)).includes(refusedRow.digest),
				"the member's input queue refused the creator's move"
			).toBe(false);
	}
	process.stdout.write(`LULL_REPAIR_ONCE ${JSON.stringify({ rows, refusedAdmitted })}\n`);
	const maintained = rows.filter((row) => row.lull === "maintained");
	expect(maintained.length, "the member's lull completed (maintained) at some epochs").toBeGreaterThanOrEqual(2);
	expect(
		rows.filter((row) => row.refused).map((row) => row.lull),
		"the lull after the refusal completed (maintained)"
	).toEqual(["maintained"]);
	expect(
		maintained.filter((row) => !row.refused && (row.scheduled !== 0 || row.single !== 0)),
		"a lull with no refusal since the last lull repair asks for nothing"
	).toEqual([]);
	expect(
		rows.filter((row) => row.refused).map((row) => ({ scheduled: row.scheduled, single: row.single })),
		"a lull after a refusal asks once, through the single retained request"
	).toEqual([{ scheduled: 0, single: 1 }]);
	expect(refusedAdmitted, "the refused row is admitted once the request is answered").toBe(true);
}, 1_800_000);
