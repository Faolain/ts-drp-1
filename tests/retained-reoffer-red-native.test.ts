/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local test helpers keep their inferred shapes. */
// Track 51 follow-up (f), RED: retained repair re-offers only what the receiver can still admit, and a copy
// whose verdict the receiver already reached costs it no signature check (model: delivery-reoffer.qnt).
//
// The room is Track AA's: a settlement-profile Grid zone, a creator and one Writer, the genuine room transport
// over Track X's in-memory network, the node SQLite host. Rows reach a peer by the network (a gossip copy by
// re-publishing, a direct copy by a direct send), never by a test seam into the plane.
//
// Receiver (authenticateV3Ingress): a gossip re-broadcast of a row the plane admitted reaches no signature
// check; an exact copy whose authentication the plane refused is refused again without one, and never stands
// for the genuine copy of the same row (the memo keys the exact signature too).
// Sender (room-network HISTORY_REQUEST, republishRetained): a retained request carries the requester's plane
// summary; the answer re-offers only the rows the requester lacks, and the requester's own rows the creator
// lacks are asked back instead of pushed whole.
// Track 51 (g), sender: an answer to a requester missing rows reads only those rows by journal sequence, so
// the statements it costs do not grow with the journal (model: delivery-reoffer.qnt rangeEqualsWalk).
// Track 51 (i), sender: a later answer to the same requester checks only the sequences it left owed and the
// rows journaled since, so its cover lookups do not grow with the journal (model: deltaEqualsScan).
import { observeEd25519Verifications } from "@ts-drp/protocol-v3/instrumentation";
import { Message, MessageType, V3Envelope } from "@ts-drp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { callSite, installSqliteCountSeams } from "./fixtures/perf-counts/counts.js";
import {
	creatorDeliveryRoom,
	envelopeDigest,
	envelopeMessage,
	envelopeVertex,
	eventually,
	sleep,
} from "./fixtures/track-aa/creator-delivery-room.js";
import {
	admitted,
	ingressWarnings,
	openAll,
	type OpenedPeer,
	place,
	placedRows,
} from "./fixtures/track-aa/scenario.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { observeV3RetainedCoverLookups } from "../packages/node/src/v3-live.js";

// Durability E (row 200): the live journal runs in the durable worker; installSqliteCountSeams also counts the
// worker's statements, each attributed (callSite) to the JS stack of the journal call it ran under.

const { warnings } = vi.hoisted(() => {
	const recorded: unknown[][] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]): void => {
		recorded.push(args);
		if (process.env.RETAINED_REOFFER_ECHO_WARN === "1") original(...args);
	};
	return { warnings: recorded };
});

afterEach(async () => {
	observeEd25519Verifications(undefined);
	observeV3RetainedCoverLookups(undefined);
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const TEST_TIMEOUT = 180_000;

/** Signature checks the plane's durable ingress makes (authenticateV3Ingress), from here on. */
function ingressVerifies() {
	let count = 0;
	observeEd25519Verifications(() => {
		if (callSite(40).includes("authenticateV3Ingress")) count++;
	});
	return () => count;
}

const operationId = (message: Message) =>
	(envelopeVertex(message)?.operation as Readonly<Record<string, unknown>> | undefined)?.id;

/** Direct envelope copies by route, by digest, from here on. */
function directCopies(fixture: Awaited<ReturnType<typeof creatorDeliveryRoom>>) {
	const copies: { from: string; to: string; digest: string }[] = [];
	fixture.network.observe(({ kind, from, to, message }) => {
		const digest = envelopeDigest(message);
		if (kind === "direct" && digest !== undefined) copies.push({ from, to, digest });
	});
	return (from: OpenedPeer, to: OpenedPeer) =>
		copies.filter((copy) => copy.from === from.peerId && copy.to === to.peerId);
}

describe("track 51 (f) receiver: a copy whose verdict the plane reached costs no signature check", () => {
	it(
		"a gossip re-broadcast of an admitted row reaches no signature check",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "settlement" });
			const [creator, writer] = (await openAll(fixture)).map(required);
			const ids = await place(required(writer), "rebroadcast", 1);
			await fixture.network.idle();
			const row = required(
				fixture.sentBy(required(writer).peerId).find(({ message }) => operationId(message) === ids[0])
			);
			expect(await eventually(() => required(creator).accepted.has(row.digest), 20_000)).toBe(true);
			const verifies = ingressVerifies();
			const before = warnings.length;
			for (let copy = 0; copy < 4; copy++)
				await required(writer).networkNode.publishMessage(row.message.objectId, row.message);
			await fixture.network.idle();
			await sleep(500);
			await fixture.network.idle();
			expect(verifies(), "4 gossip copies of an admitted row").toBe(0);
			expect(ingressWarnings(warnings, before)).toEqual({});
		},
		TEST_TIMEOUT
	);

	it(
		"an exact refused copy is refused again without a signature check, and never stands for the genuine copy",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "settlement" });
			const [creator, writer] = (await openAll(fixture)).map(required);
			// The creator never receives the genuine row until the test sends it (the forged copies, whose
			// signature is 64 bytes of 7, pass).
			let held = true;
			const forgedSignature = (message: Message) =>
				V3Envelope.decode(message.data).signature.every((byte) => byte === 7);
			fixture.network.lose(
				({ from, to, message }) =>
					held &&
					from === required(writer).peerId &&
					to === required(creator).peerId &&
					operationId(message) === "held-0" &&
					!forgedSignature(message)
			);
			await place(required(writer), "held", 1);
			await fixture.network.idle();
			const row = required(
				fixture.sentBy(required(writer).peerId).find(({ message }) => operationId(message) === "held-0")
			);
			const envelope = V3Envelope.decode(row.message.data);
			const forgedData = V3Envelope.encode({
				canonicalPreimage: envelope.canonicalPreimage,
				signature: new Uint8Array(64).fill(7),
			}).finish();
			const verifies = ingressVerifies();
			const before = warnings.length;
			for (let copy = 0; copy < 4; copy++)
				await required(writer).networkNode.sendMessage(
					required(creator).peerId,
					envelopeMessage(row.message.objectId, forgedData.slice(), required(writer).peerId)
				);
			await fixture.network.idle();
			await sleep(500);
			await fixture.network.idle();
			expect(verifies(), "4 exact forged copies: one signature check").toBe(1);
			expect(ingressWarnings(warnings, before)["not-authenticated"]).toBe(4);
			expect(required(creator).accepted.has(row.digest)).toBe(false);
			held = false;
			await required(writer).networkNode.sendMessage(
				required(creator).peerId,
				Message.create({
					data: row.message.data.slice(),
					objectId: row.message.objectId,
					sender: required(writer).peerId,
					type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
				})
			);
			expect(await eventually(() => required(creator).accepted.has(row.digest), 20_000), "the genuine copy").toBe(true);
		},
		TEST_TIMEOUT
	);
});

describe("track 51 (f) sender: a retained answer re-offers only what the requester lacks", () => {
	it(
		"the creator answers a Writer's request with the one row the Writer lacks, not its journal",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "settlement" });
			const [creator, writer] = (await openAll(fixture)).map(required);
			await place(required(writer), "journal", 6);
			await place(required(creator), "creator", 2, 2);
			await fixture.network.idle();
			// The Writer misses the creator's next row.
			let held = true;
			fixture.network.lose(
				({ from, to, message }) =>
					held &&
					from === required(creator).peerId &&
					to === required(writer).peerId &&
					operationId(message) === "missed-0"
			);
			await place(required(creator), "missed", 1, 4);
			await fixture.network.idle();
			const missed = required(
				fixture.sentBy(required(creator).peerId).find(({ message }) => operationId(message) === "missed-0")
			).digest;
			expect(required(writer).accepted.has(missed)).toBe(false);
			held = false;
			const copies = directCopies(fixture);
			required(fixture.ports.get(1)).requestMissingRetainedHistory();
			expect(await eventually(() => required(writer).accepted.has(missed), 20_000), "the missed row").toBe(true);
			await sleep(1_500);
			await fixture.network.idle();
			const toWriter = copies(required(creator), required(writer));
			expect(
				toWriter.filter((copy) => copy.digest !== missed),
				"rows the Writer holds, re-sent"
			).toEqual([]);
			expect(toWriter.filter((copy) => copy.digest === missed).length).toBeGreaterThanOrEqual(1);
			expect(copies(required(writer), required(creator)), "the Writer's blind push").toEqual([]);
		},
		TEST_TIMEOUT
	);

	it(
		"a Writer's own row the creator lacks is asked back, not pushed with the Writer's whole journal",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "settlement" });
			const [creator, writer] = (await openAll(fixture)).map(required);
			await place(required(writer), "journal", 6);
			await fixture.network.idle();
			let held = true;
			fixture.network.lose(
				({ from, to, message }) =>
					held &&
					from === required(writer).peerId &&
					to === required(creator).peerId &&
					operationId(message) === "unseen-0"
			);
			await place(required(writer), "unseen", 1, 4);
			await fixture.network.idle();
			const unseen = required(
				fixture.sentBy(required(writer).peerId).find(({ message }) => operationId(message) === "unseen-0")
			).digest;
			expect(required(creator).accepted.has(unseen)).toBe(false);
			held = false;
			const copies = directCopies(fixture);
			required(fixture.ports.get(1)).requestMissingRetainedHistory();
			expect(await eventually(() => required(creator).accepted.has(unseen), 20_000), "the unseen row").toBe(true);
			await sleep(1_500);
			await fixture.network.idle();
			const toCreator = copies(required(writer), required(creator));
			expect(
				toCreator.filter((copy) => copy.digest !== unseen),
				"rows the creator holds, re-sent"
			).toEqual([]);
			expect(copies(required(creator), required(writer)), "rows the Writer holds, re-sent").toEqual([]);
		},
		TEST_TIMEOUT
	);
});

// The journal lengths a cost is compared at.
const SHORT_JOURNAL = 6;
const LONG_JOURNAL = 36;
const FURTHER_ROWS = LONG_JOURNAL - SHORT_JOURNAL;

/** The retained answer's own statements (the sender's replay read path), by call site. */
const ANSWER_SITE =
	/republishRetained|readRetainedReplayMessage|prepareRetainedReplay|readRetainedUncoveredRows|readRetainedNativeSource|authenticateRetainedJournalRow/u;

/**
 * A room whose Writer journaled `history` rows and then missed one creator row: the statements the
 * retained answers to its one request cost (both sides: the creator's answer and the Writer's ask-back reply),
 * and how many summarized answers there were (a request the schedule repeats before the row lands is answered
 * again, so the count varies with timing).
 * @param history - The Writer's journal rows before the missed row.
 * @returns Statements on the answer path and the summarized answers they belong to.
 */
async function answerStatements(history: number) {
	const fixture = await creatorDeliveryRoom({ profile: "settlement" });
	const [creator, writer] = (await openAll(fixture)).map(required);
	const writerIds = await place(required(writer), "journal", history);
	const creatorIds = await place(required(creator), "creator", 2, 6);
	await fixture.network.idle();
	expect(
		await admitted(
			required(creator),
			placedRows(fixture, required(writer), writerIds).map(({ digest }) => digest)
		),
		"creator admitted baseline Writer journal"
	).toMatchObject({ complete: true });
	expect(
		await admitted(
			required(writer),
			placedRows(fixture, required(creator), creatorIds).map(({ digest }) => digest)
		),
		"Writer admitted baseline creator journal"
	).toMatchObject({ complete: true });
	// Let any MISSING_HISTORY_REQUEST_INTERVAL_MS (1s) trailing request from baseline admission finish
	// before dropping `missed-0` and measuring the single retained answer.
	await sleep(1_200);
	await fixture.network.idle();
	let held = true;
	fixture.network.lose(
		({ from, to, message }) =>
			held && from === required(creator).peerId && to === required(writer).peerId && operationId(message) === "missed-0"
	);
	await place(required(creator), "missed", 1, 8);
	await fixture.network.idle();
	const missed = required(
		fixture.sentBy(required(creator).peerId).find(({ message }) => operationId(message) === "missed-0")
	).digest;
	expect(await eventually(() => required(creator).accepted.has(missed), 20_000), "creator admitted missed row").toBe(
		true
	);
	expect(required(writer).accepted.has(missed)).toBe(false);
	held = false;
	let statements = 0;
	let answers = 0;
	let counting = true;
	// Statements by the answer function that made them, in answer order (a new entry per summarized answer).
	const sites: Record<string, number>[] = [{}];
	const restore = await installSqliteCountSeams(() => {
		if (!counting) return;
		const site = ANSWER_SITE.exec(callSite(40))?.[0];
		if (site === undefined) return;
		statements++;
		const slot = sites[sites.length - 1] as Record<string, number>;
		slot[site] = (slot[site] ?? 0) + 1;
	});
	observeV3RetainedCoverLookups(() => {
		if (!counting) return;
		answers++;
		sites.push({});
	});
	try {
		required(fixture.ports.get(1)).requestMissingRetainedHistory();
		expect(await eventually(() => required(writer).accepted.has(missed), 20_000), "the missed row").toBe(true);
		await sleep(1_500);
		await fixture.network.idle();
	} finally {
		counting = false;
		observeV3RetainedCoverLookups(undefined);
		restore();
	}
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
	return { statements, answers, sites };
}

describe("track 51 (g) sender: an answer reads only the rows the requester lacks", () => {
	it("the statements an answer costs for one missed row do not grow with the journal", async () => {
		const small = await answerStatements(SHORT_JOURNAL);
		const large = await answerStatements(LONG_JOURNAL);
		console.info(`TRACK_51G_ANSWER_STATEMENTS ${JSON.stringify({ small, large })}`);
		expect(small.answers).toBeGreaterThan(0);
		expect(large.answers).toBeGreaterThan(0);
		const perAnswer = ({ statements, answers }: { statements: number; answers: number }) => statements / answers;
		// A prefix walk reads each further journal row again in every answer (about eight statements a row). How
		// many answers fall in the window, and how much each has left to read, vary with timing: the average moved
		// between 11 and 31 at either length. So the bound is a quarter of the walk's growth, not that spread.
		expect(perAnswer(large), `per answer for a short journal: ${perAnswer(small)}`).toBeLessThanOrEqual(
			perAnswer(small) + 2 * FURTHER_ROWS
		);
	}, 300_000);
});

/**
 * A room whose Writer journaled `history` rows; then two exchanges, each with a lost row both ways (the
 * Writer misses a creator row, the creator misses a Writer row) and one Writer request: the creator
 * answers and asks back, the Writer replies. The first exchange is each side's first answer after the
 * history; the cover lookups of each of the second exchange's answers are returned.
 * @param history - The Writer's journal rows before the first exchange.
 * @returns Cover lookups per answer in the second exchange.
 */
async function secondAnswerLookups(history: number) {
	const fixture = await creatorDeliveryRoom({ profile: "settlement" });
	const [creator, writer] = (await openAll(fixture)).map(required);
	const writerIds = await place(required(writer), "journal", history);
	const creatorIds = await place(required(creator), "creator", 2, 6);
	await fixture.network.idle();
	expect(
		await admitted(
			required(creator),
			placedRows(fixture, required(writer), writerIds).map(({ digest }) => digest)
		),
		"creator admitted baseline Writer journal"
	).toMatchObject({ complete: true });
	expect(
		await admitted(
			required(writer),
			placedRows(fixture, required(creator), creatorIds).map(({ digest }) => digest)
		),
		"Writer admitted baseline creator journal"
	).toMatchObject({ complete: true });
	// Let any MISSING_HISTORY_REQUEST_INTERVAL_MS (1s) trailing request from baseline admission finish
	// before dropping `missed-0` and measuring the single retained answer.
	await sleep(1_200);
	await fixture.network.idle();
	const lost = (from: OpenedPeer, to: OpenedPeer, id: string) => {
		let held = true;
		fixture.network.lose(
			(delivery) =>
				held && delivery.from === from.peerId && delivery.to === to.peerId && operationId(delivery.message) === id
		);
		return () => {
			held = false;
		};
	};
	const digestOf = (from: OpenedPeer, id: string) =>
		required(fixture.sentBy(from.peerId).find(({ message }) => operationId(message) === id)).digest;
	const exchange = async (id: string, row: number) => {
		const releaseMissed = lost(required(creator), required(writer), `${id}-missed-0`);
		const releaseUnseen = lost(required(writer), required(creator), `${id}-unseen-0`);
		await place(required(creator), `${id}-missed`, 1, row);
		await place(required(writer), `${id}-unseen`, 1, row + 2);
		await fixture.network.idle();
		const missed = digestOf(required(creator), `${id}-missed-0`);
		const unseen = digestOf(required(writer), `${id}-unseen-0`);
		expect(await eventually(() => required(creator).accepted.has(missed), 20_000), `creator own ${id} row`).toBe(true);
		expect(await eventually(() => required(writer).accepted.has(unseen), 20_000), `Writer own ${id} row`).toBe(true);
		expect(required(writer).accepted.has(missed)).toBe(false);
		expect(required(creator).accepted.has(unseen)).toBe(false);
		releaseMissed();
		releaseUnseen();
		required(fixture.ports.get(1)).requestMissingRetainedHistory();
		expect(await eventually(() => required(writer).accepted.has(missed), 20_000), `the ${id} creator row`).toBe(true);
		expect(await eventually(() => required(creator).accepted.has(unseen), 20_000), `the ${id} Writer row`).toBe(true);
		await sleep(1_500);
		await fixture.network.idle();
	};
	await exchange("first", 8);
	const lookups: number[] = [];
	observeV3RetainedCoverLookups((count) => {
		lookups.push(count);
	});
	try {
		await exchange("second", 9);
	} finally {
		observeV3RetainedCoverLookups(undefined);
	}
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
	return lookups;
}

describe("track 51 (i) sender: a later answer checks only what changed since the last one", () => {
	it(
		"a row the creator admits while an answer waits for its read turn is still owed to the requester",
		async () => {
			// The creator's next signature waits here, inside its plane's FIFO, once `hold` is set.
			let hold: { readonly released: Promise<void>; entered(): void } | undefined;
			const fixture = await creatorDeliveryRoom({
				profile: "settlement",
				onSign: (index) => {
					if (index !== 0 || hold === undefined) return;
					hold.entered();
					return hold.released;
				},
			});
			const [creator, writer] = (await openAll(fixture)).map(required);
			const writerIds = await place(required(writer), "journal", 2);
			const creatorIds = await place(required(creator), "creator", 2, 2);
			await fixture.network.idle();
			for (const [from, to, ids] of [
				[required(writer), required(creator), writerIds],
				[required(creator), required(writer), creatorIds],
			] as const) {
				const digests = placedRows(fixture, from, ids).map(({ digest }) => digest);
				expect(await admitted(to, digests), "baseline rows admitted").toMatchObject({ complete: true });
			}
			// The next request goes out at once, not as the trailing one of an earlier request.
			await sleep(1_200);
			await fixture.network.idle();
			let lose = true;
			fixture.network.lose(
				({ from, to, message }) =>
					lose &&
					from === required(creator).peerId &&
					to === required(writer).peerId &&
					operationId(message) === "raced-0"
			);
			let release!: () => void;
			let entered!: () => void;
			const signing = new Promise<void>((resolve) => (entered = resolve));
			hold = { released: new Promise<void>((resolve) => (release = resolve)), entered };
			let answers = 0;
			observeV3RetainedCoverLookups(() => {
				answers++;
			});
			const placing = place(required(creator), "raced", 1, 4);
			await signing;
			// An answer already under way (a periodic repair's) finished before this signature's turn: count from here.
			answers = 0;
			// The Writer holds every row the creator admitted so far, and says so. The creator reads that summary
			// now; its answer reads the journal only after the move in front of it.
			required(fixture.ports.get(1)).requestMissingRetainedHistory();
			await sleep(100);
			await fixture.network.idle();
			expect(answers, "the answer waits behind the creator's own move").toBe(0);
			hold = undefined;
			release();
			await placing;
			expect(await eventually(() => answers > 0, 20_000), "the answer that waited").toBe(true);
			await fixture.network.idle();
			const raced = required(
				fixture.sentBy(required(creator).peerId).find(({ message }) => operationId(message) === "raced-0")
			).digest;
			expect(required(writer).accepted.has(raced), "the Writer missed the raced row").toBe(false);
			lose = false;
			required(fixture.ports.get(1)).requestMissingRetainedHistory();
			expect(await eventually(() => required(writer).accepted.has(raced), 20_000), "the raced row").toBe(true);
		},
		TEST_TIMEOUT
	);

	it("the cover lookups of a second answer to a requester do not grow with the journal", async () => {
		const small = await secondAnswerLookups(SHORT_JOURNAL);
		const large = await secondAnswerLookups(LONG_JOURNAL);
		console.info(`TRACK_51I_SECOND_ANSWER_LOOKUPS ${JSON.stringify({ small, large })}`);
		expect(small.length).toBeGreaterThan(0);
		expect(large.length).toBeGreaterThan(0);
		// A full scan looks each further journal row up again in every answer. A boundary answer checks the rows
		// journaled since the answer before it: 2 to 8 lookups at either length, by whether a periodic repair
		// answered between the exchanges. So the bound is half the scan's growth, not that spread.
		expect(Math.max(...large), `per answer for a short journal: ${small.join(", ")}`).toBeLessThanOrEqual(
			Math.max(...small) + FURTHER_ROWS / 2
		);
	}, 300_000);
});
