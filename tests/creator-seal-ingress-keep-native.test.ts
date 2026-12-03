// Track 51 slice S1 (decision row 122): the creator keeps the rows that reach it while it seals.
//
// The creator's seal stage shuts application admission (blueprintClosing) and its fold clears the
// plane's pending ingress (row 89). Until this rule, a row that reached the creator from then until its
// successor was live was dropped without a trace: authenticateV3Ingress handed it to
// collectLateIngress, which keeps nothing for a plane that is still current. The rule keeps each such
// row, bounded by the plane's maxPendingEntries/maxPendingBytes, outside its pending ingress, refuses
// past the bound by name, and hands the keep to the successor once. At an epoch change the successor
// cannot admit a closed epoch's row as it is (epoch-exact anchors), so the hand-over releases them and
// the author re-offers the move in the successor epoch, as before (the carry-in that admits them is a
// later slice). Model: packages/node/formal/creator-seal-ingress-keep.qnt.
//
// Genuine SQLite, Ed25519, room owners, floor and creator material server.
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import * as live from "../packages/node/src/v3-live.js";

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Counts = Readonly<{ kept: number; refused: number; reoffered: number; released: number }>;
const counts = (): Counts | undefined => {
	const read = Reflect.get(live, "v3SealIngressCounts") as (() => Counts) | undefined;
	return typeof read === "function" ? read() : undefined;
};
const delta = (after: Counts | undefined, before: Counts | undefined): Counts | undefined =>
	after === undefined || before === undefined
		? undefined
		: {
				kept: after.kept - before.kept,
				refused: after.refused - before.refused,
				reoffered: after.reoffered - before.reoffered,
				released: after.released - before.released,
			};

// The bound (the plane's maxPendingEntries/maxPendingBytes, 4096 rows / 16 MiB in the only supported
// parameter profile) and the refusal past it are the model's keepBounded and refusal witness.
it.each([["[RED] a move that reaches the sealing creator is kept and handed over once, not dropped", 3, 3, 0]])(
	"%s",
	async (_name, moves, expectKept, expectRefused) => {
		const fixture = await readinessHoldRoom({ writers: 1 });
		const creator = await fixture.open(0);
		const writer = await fixture.open(1);
		await creator.room.issue({ action: "placeBlock", id: "creator-0", kind: "stone", x: 1, y: 0 });
		await writer.room.issue({ action: "placeBlock", id: "writer-0", kind: "stone", x: 2, y: 0 });
		const before = await fixture.publishedAfter(1, null);
		const last = before.findLastIndex((row) => !isControl(row));
		await creator.receive(before.slice(0, last + 1), 1);
		creator.inject(before.slice(last + 1), 1);
		const cursor = required(before.at(-1)).commit.authorSequence;

		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		// The writer has not installed the successor: it keeps signing at the epoch the creator just sealed.
		for (let index = 1; index <= moves; index++)
			await writer.room.issue({ action: "placeBlock", id: `writer-${index}`, kind: "gold", x: 2, y: index });
		const during = (await fixture.publishedAfter(1, cursor)).filter((row) => !isControl(row));
		expect(during.length, "the writer's seal-time moves").toBe(moves);
		const start = counts();
		creator.inject(during, 1);
		await sleep(1_500);
		const kept = delta(counts(), start);
		for (const row of during)
			expect(
				creator.accepted.has(Buffer.from(row.commit.envelope.digest).toString("hex")),
				"the sealed plane admits nothing"
			).toBe(false);
		expect(kept, "the creator accounts for every seal-time row").toEqual({
			kept: expectKept,
			refused: expectRefused,
			reoffered: 0,
			released: 0,
		});

		await creator.room.adoptCreatorSuccessor();
		expect(creator.room.authority()?.epoch).toBe(1);
		expect(delta(counts(), start), "the successor takes the keep once (released at the epoch change)").toEqual({
			kept: expectKept,
			refused: expectRefused,
			reoffered: 0,
			released: expectKept,
		});
	},
	600_000
);
