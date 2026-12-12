// Track 51 slice S5 (decision row 126): a peer's move from a just-closed epoch is shown on arrival.
//
// The presentation overlay shows a remote signed move before durable admission, but only what the
// active plane would queue. During the creator's own seal (admission shut) and after its adoption (a
// row anchored to the closed epoch fails the successor's anchor), a Writer still at the sealed epoch
// was not shown on the creator until its replacement was durable: seconds later on a slow Writer.
// The rule authenticates such a row for display against the sealed creator plane it was signed for,
// only when that plane has not admitted it (outside the cut, so not in the successor base), keeps the
// entry across the epoch change, and withdraws it atomically when the author's replacement lands
// ("confirmed" by the replacement's digest); a withdrawn row is never shown again.
// Model: packages/node/formal/closed-epoch-display.qnt.
//
// Genuine SQLite, Ed25519, room owners, floor and creator material server.
import { observeEd25519Verifications } from "@ts-drp/protocol-v3/instrumentation";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

// Ed25519 checks made by the display path (attributed by stack), computed or answered by the exact-byte memo.
let displayVerifies = 0;
observeEd25519Verifications(() => {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 80;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	if (stack.includes("speculateOnPlane")) displayVerifies += 1;
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Event = {
	kind: string;
	at: number;
	entry: { source: string; vertexDigest?: string };
	reason?: string;
	vertexDigest?: string;
};

it("[RED] a Writer's move made during the creator's seal and adoption is shown on the creator at once, then confirmed by its replacement", async () => {
	const events: Event[] = [];
	const fixture = await readinessHoldRoom({ writers: 1 });
	const creator = await fixture.open(0, { presentation: (event) => events.push(event as Event) });
	const writer = await fixture.open(1);
	const digest = (row: { commit: { envelope: { digest: Uint8Array } } }): string =>
		Buffer.from(row.commit.envelope.digest).toString("hex");
	const moves = async (after: number | null): ReturnType<typeof fixture.publishedAfter> =>
		(await fixture.publishedAfter(1, after)).filter((row) => !isControl(row));
	const remote = (kind: string, vertexDigest: string): Event[] =>
		events.filter(
			(event) =>
				event.kind === kind && event.entry.source === "remote-signed" && event.entry.vertexDigest === vertexDigest
		);

	await writer.room.issue({ action: "placeBlock", id: "writer-0", kind: "stone", x: 2, y: 0 });
	const before = await fixture.publishedAfter(1, null);
	const last = before.findLastIndex((row) => !isControl(row));
	await creator.receive(before.slice(0, last + 1), 1);
	creator.inject(before.slice(last + 1), 1);
	let cursor = required(before.at(-1)).commit.authorSequence;

	// During the seal: the creator's plane is closing; the Writer is still at epoch 0.
	const sealed = await creator.room.sealEpoch();
	expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
	await writer.room.issue({ action: "placeBlock", id: "writer-1", kind: "gold", x: 2, y: 1 });
	const duringSeal = await moves(cursor);
	expect(duringSeal.length).toBe(1);
	cursor = required((await fixture.publishedAfter(1, cursor)).at(-1)).commit.authorSequence;
	creator.inject(duringSeal, 1);
	await sleep(500);
	const sealMove = digest(required(duringSeal[0]));
	expect(remote("visible", sealMove).length, "the seal-time move is shown on the creator").toBe(1);

	// After the adoption: the creator is live at epoch 1; the Writer has not installed it.
	await creator.room.adoptCreatorSuccessor();
	expect(creator.room.authority()?.epoch).toBe(1);
	expect(remote("rolled-back", sealMove), "the epoch change keeps it shown").toEqual([]);
	await writer.room.issue({ action: "placeBlock", id: "writer-2", kind: "gold", x: 2, y: 2 });
	const afterAdopt = await moves(cursor);
	expect(afterAdopt.length).toBe(1);
	cursor = required((await fixture.publishedAfter(1, cursor)).at(-1)).commit.authorSequence;
	creator.inject(afterAdopt, 1);
	await sleep(500);
	const adoptMove = digest(required(afterAdopt[0]));
	expect(remote("visible", adoptMove).length, "a move anchored to the just-closed epoch is shown").toBe(1);

	// The Writer installs epoch 1 and re-offers both moves as replacements; the creator admits them.
	const transfer = await settlementDelivery(fixture as unknown as SettlementRoom, 1);
	Reflect.set(writer.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
	await writer.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
	let replacements: Awaited<ReturnType<typeof moves>> = [];
	for (let attempt = 0; attempt < 100 && replacements.length < 2; attempt++) {
		replacements = await moves(cursor);
		if (replacements.length < 2) await sleep(100);
	}
	expect(replacements.length, "both moves are re-offered").toBe(2);
	const rows = await fixture.publishedAfter(1, cursor);
	const lastReplacement = rows.findLastIndex((row) => !isControl(row));
	await creator.receive(rows.slice(0, lastReplacement + 1), 1);
	creator.inject(rows.slice(lastReplacement + 1), 1);
	const carriers = new Set(replacements.map(digest));
	for (const original of [sealMove, adoptMove]) {
		const ends = events.filter(
			(event) => (event.kind === "confirmed" || event.kind === "rolled-back") && event.entry.vertexDigest === original
		);
		expect(
			ends.map((event) => event.kind),
			"withdrawn once, confirmed by its replacement"
		).toEqual(["confirmed"]);
		expect(carriers.has(required(ends[0]).vertexDigest ?? ""), "the confirming vertex is the replacement").toBe(true);
	}
	expect(
		creator.room.pendingOperations().filter((entry) => entry.source === "remote-signed"),
		"nothing of the originals stays shown beside the durable replacements"
	).toEqual([]);

	// A late copy of a withdrawn original is never shown again.
	creator.inject(duringSeal, 1);
	await sleep(500);
	expect(remote("visible", sealMove).length, "no second show").toBe(1);
}, 600_000);

it("[RED] a re-delivered closed-epoch row the creator already shows costs no signature check", async () => {
	const events: Event[] = [];
	const fixture = await readinessHoldRoom({ writers: 1 });
	const creator = await fixture.open(0, { presentation: (event) => events.push(event as Event) });
	const writer = await fixture.open(1);
	const moves = async (after: number | null): ReturnType<typeof fixture.publishedAfter> =>
		(await fixture.publishedAfter(1, after)).filter((row) => !isControl(row));
	const digest = (row: { commit: { envelope: { digest: Uint8Array } } }): string =>
		Buffer.from(row.commit.envelope.digest).toString("hex");
	let sealMove = "";
	const shown = (): number =>
		events.filter(
			(event) =>
				event.kind === "visible" && event.entry.source === "remote-signed" && event.entry.vertexDigest === sealMove
		).length;

	await writer.room.issue({ action: "placeBlock", id: "writer-0", kind: "stone", x: 2, y: 0 });
	const before = await fixture.publishedAfter(1, null);
	const last = before.findLastIndex((row) => !isControl(row));
	await creator.receive(before.slice(0, last + 1), 1);
	creator.inject(before.slice(last + 1), 1);
	let cursor = required(before.at(-1)).commit.authorSequence;

	const sealed = await creator.room.sealEpoch();
	expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
	await writer.room.issue({ action: "placeBlock", id: "writer-1", kind: "gold", x: 2, y: 1 });
	const duringSeal = await moves(cursor);
	expect(duringSeal.length).toBe(1);
	cursor = required((await fixture.publishedAfter(1, cursor)).at(-1)).commit.authorSequence;
	sealMove = digest(required(duringSeal[0]));
	const firstCopy = displayVerifies;
	creator.inject(duringSeal, 1);
	await sleep(500);
	expect(shown(), "the seal-time move is shown").toBe(1);
	expect(displayVerifies - firstCopy, "its first copy is authenticated for display").toBeGreaterThan(0);

	// Re-deliveries during the seal and after the adoption: the overlay already shows the row.
	const sealCopies = displayVerifies;
	for (let copy = 0; copy < 4; copy++) creator.inject(duringSeal, 1);
	await sleep(500);
	expect(displayVerifies - sealCopies, "re-delivered during the seal: no signature check").toBe(0);
	await creator.room.adoptCreatorSuccessor();
	expect(creator.room.authority()?.epoch).toBe(1);
	const adoptCopies = displayVerifies;
	for (let copy = 0; copy < 4; copy++) creator.inject(duringSeal, 1);
	await sleep(500);
	expect(displayVerifies - adoptCopies, "re-delivered after the adoption: no signature check").toBe(0);
	expect(shown(), "still shown once").toBe(1);
}, 600_000);

it("[RED] a re-delivered row the creator already admitted durably costs no display signature check", async () => {
	const events: Event[] = [];
	const fixture = await readinessHoldRoom({ writers: 1 });
	const creator = await fixture.open(0, { presentation: (event) => events.push(event as Event) });
	const writer = await fixture.open(1);
	const digest = (row: { commit: { envelope: { digest: Uint8Array } } }): string =>
		Buffer.from(row.commit.envelope.digest).toString("hex");

	await writer.room.issue({ action: "placeBlock", id: "writer-0", kind: "stone", x: 2, y: 0 });
	const rows = await fixture.publishedAfter(1, null);
	const last = rows.findLastIndex((row) => !isControl(row));
	await creator.receive(rows.slice(0, last + 1), 1);
	// A Writer control row (its fence) the creator admitted durably: never an overlay entry, so only the
	// admitted index can tell a copy of it is old (the trace's re-delivered control rows, 14-15 copies each).
	const admitted = required(rows.slice(0, last + 1).find((row) => isControl(row)));
	const admittedDigest = digest(admitted);
	expect(
		events.filter((event) => event.entry.vertexDigest === admittedDigest),
		"admitted durably, never an overlay entry"
	).toEqual([]);

	const before = displayVerifies;
	for (let copy = 0; copy < 4; copy++) creator.inject([admitted], 1);
	await sleep(500);
	expect(displayVerifies - before, "re-delivered admitted row: no display signature check").toBe(0);
	expect(
		events.filter((event) => event.entry.vertexDigest === admittedDigest),
		"still never an overlay entry"
	).toEqual([]);
}, 600_000);
