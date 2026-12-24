/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local test helpers keep their inferred shapes. */
// Part 1 of the Track AA proof (tests/fixtures/track-aa/proof.ts): the admitted-copy filter, and repair under
// load for the first profile.
import type * as V3LiveModule from "@ts-drp/node/v3-live";
import { V3Envelope } from "@ts-drp/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	type CreatorDeliveryRoom,
	creatorDeliveryRoom,
	envelopeMessage,
	eventually,
	ROOM_PARAMETERS,
	sleep,
} from "./fixtures/track-aa/creator-delivery-room.js";
import {
	creatorRequests,
	forged,
	isHistoryRequest,
	oversizedGossip,
	PROFILES,
	repairCensus,
	SETTLED,
	TEST_TIMEOUT,
} from "./fixtures/track-aa/proof.js";
import {
	admitted,
	ingressWarnings,
	openAll,
	type OpenedPeer,
	place,
	placedRows,
} from "./fixtures/track-aa/scenario.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readV3RuntimeOwnerCensus, routeV3RetainedIngress } from "../packages/node/src/v3-live.js";

// The plane's ingress warnings (v3-live.ts `ingressFailureLog`) go to the console captured at
// module load. vi.hoisted runs before every import, so the recorder sees them.
const { warnings, planes } = vi.hoisted(() => {
	const recorded: unknown[][] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]): void => {
		recorded.push(args);
		if (process.env.TRACK_AA_ECHO_WARN === "1") original(...args);
	};
	return { warnings: recorded, planes: new Map<string, unknown>() };
});

// Every live plane a peer activates, by transport identity (for its census only).
vi.mock("@ts-drp/node/v3-live", async (importOriginal) => {
	const real = await importOriginal<typeof V3LiveModule>();
	return {
		...real,
		activateV3LivePlane: (...args: Parameters<typeof real.activateV3LivePlane>) => {
			const result = real.activateV3LivePlane(...args);
			if (result.ok) planes.set(args[0].networkNode.peerId, result.handle);
			return result;
		},
	};
});

// Track AA proofs (decision row 73: astra's acceptance list and the coordinator's four points).
// The room is the REDs' room: a Grid zone, the genuine room transport over Track X's in-memory
// network, and the node SQLite host. Each test states the bound it holds the repair to.

afterEach(async () => {
	planes.clear();
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

function planeCensus(peer: OpenedPeer) {
	return required(readV3RuntimeOwnerCensus(required(planes.get(peer.peerId)) as V3LiveModule.V3PlaneHandle));
}

async function settled(fixture: CreatorDeliveryRoom, creator: OpenedPeer): Promise<void> {
	const quiet = await eventually(() => {
		const plane = planeCensus(creator);
		const repair = repairCensus(fixture, creator);
		return (
			Object.entries(SETTLED).every(([field, value]) => plane[field] === value) &&
			repair.sends === 0 &&
			repair.waitingForCapacity === 0
		);
	}, 10_000);
	expect(planeCensus(creator)).toMatchObject(SETTLED);
	// Request-send success is not delivery acknowledgement. Unconfirmed refusal
	// hints keep bounded, backed-off repair alive until this epoch ends, even after
	// this test has independently observed all of its signed rows admitted.
	const repair = repairCensus(fixture, creator);
	expect(repair).toMatchObject({ sends: 0, waitingForCapacity: 0 });
	expect(repair.peers).toBeLessThanOrEqual(64);
	expect(repair.targets).toBeLessThanOrEqual(ROOM_PARAMETERS.maxPendingEntries);
	expect(repair.targetBytes).toBeLessThanOrEqual(ROOM_PARAMETERS.maxPendingBytes);
	expect(repair.timers).toBeLessThanOrEqual(5);
	expect(quiet).toBe(true);
}

describe("Track AA proof: the admitted-copy filter (v3-live routeV3RetainedIngress)", () => {
	it(
		"a forged or genuine copy retains no input slot, gains nothing and cannot bypass full-pool or byte admission",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "shipped" });
			const [creator, writer] = await openAll(fixture);
			const hostile = fixture.bare("track-aa-hostile");
			const creatorPeer = required(creator).peerId;
			const ids = await place(required(writer), "dedup", 3);
			await fixture.network.idle();
			const rows = placedRows(fixture, required(writer), ids);
			expect(
				(
					await admitted(
						required(creator),
						rows.map((row) => row.digest)
					)
				).complete
			).toBe(true);
			await fixture.network.idle();
			// The creator is busy: a Writer row holds its FIFO, so any copy that entered the input
			// pool would keep its slot.
			fixture.creatorGate.hold();
			const entered = fixture.creatorGate.entered;
			await place(required(writer), "dedup-busy", 1, 1);
			await fixture.network.idle();
			await fixture.creatorGate.whenEntered(entered + 1);
			const before = planeCensus(required(creator));
			const acceptedBefore = required(creator).accepted.size;
			const mark = warnings.length;
			for (let copy = 0; copy < 100; copy++)
				for (const row of rows) {
					await hostile.sendMessage(creatorPeer, forged(row.message, hostile.peerId));
					await hostile.sendMessage(
						creatorPeer,
						envelopeMessage(row.message.objectId, row.message.data, hostile.peerId)
					);
				}
			await fixture.network.idle();
			const during = planeCensus(required(creator));
			expect(during.admittedInputJobs, "600 copies of admitted digests: no input slot").toBe(before.admittedInputJobs);
			expect(during.admittedInputBytes).toBe(before.admittedInputBytes);
			expect(warnings.length - mark, "bounded duplicate captures released without authentication").toBe(0);
			// Control: copies of an unknown row take input slots.
			const topic = required(rows[0]).message.objectId;
			for (let copy = 0; copy < 10; copy++)
				await hostile.sendMessage(
					creatorPeer,
					envelopeMessage(topic, new Uint8Array(64).fill(copy + 1), hostile.peerId)
				);
			await fixture.network.idle();
			expect(planeCensus(required(creator)).admittedInputJobs).toBe(before.admittedInputJobs + 10);
			const handle = required(planes.get(creatorPeer)) as V3LiveModule.V3PlaneHandle;
			// Each different: an exact copy of a waiting arrival takes no slot.
			for (let jobs = before.admittedInputJobs + 10; jobs < 32; jobs++)
				routeV3RetainedIngress(handle, envelopeMessage(topic, new Uint8Array(64).fill(jobs + 1), hostile.peerId));
			expect(planeCensus(required(creator)).admittedInputJobs).toBe(32);
			const fullPoolDecode = vi.spyOn(V3Envelope, "decode");
			try {
				routeV3RetainedIngress(handle, required(rows[0]).message);
				expect(fullPoolDecode, "a full pool refuses before duplicate decoding or hashing").not.toHaveBeenCalled();
				expect(planeCensus(required(creator)).admittedInputJobs).toBe(32);
			} finally {
				fullPoolDecode.mockRestore();
			}
			fixture.creatorGate.release();
			await fixture.network.idle();
			await settled(fixture, required(creator));
			// The busy row was counted when it entered the gate; no copy admitted anything more.
			expect(required(creator).accepted.size, "no copy was admitted").toBe(acceptedBefore);
			const oversized = envelopeMessage(topic, new Uint8Array(ROOM_PARAMETERS.maxPendingBytes + 1), hostile.peerId);
			const byteBoundDecode = vi.spyOn(V3Envelope, "decode");
			try {
				routeV3RetainedIngress(handle, oversized);
				expect(
					byteBoundDecode,
					"an oversized payload is refused before duplicate decoding or hashing"
				).not.toHaveBeenCalled();
				expect(planeCensus(required(creator)).admittedInputJobs).toBe(0);
			} finally {
				byteBoundDecode.mockRestore();
			}
		},
		TEST_TIMEOUT
	);

	it(
		"a copy of a queued, not yet admitted row, and of a held (pending) row, is not dropped",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "shipped" });
			const [creator, writer] = await openAll(fixture);
			const creatorPeer = required(creator).peerId;
			const writerPeer = required(writer).peerId;
			const writerNode = required(fixture.nodes.get(writerPeer));
			// Queued: the first of two rows holds the FIFO (it is admitted: indexed before the
			// accepted-vertex callback), the second waits behind it.
			fixture.creatorGate.hold();
			const entered = fixture.creatorGate.entered;
			const queued = await place(required(writer), "queued", 2);
			await fixture.network.idle();
			await fixture.creatorGate.whenEntered(entered + 1);
			const queuedRows = placedRows(fixture, required(writer), queued);
			const before = planeCensus(required(creator)).admittedInputJobs;
			await writerNode.sendMessage(creatorPeer, required(queuedRows[1]).message);
			await fixture.network.idle();
			expect(planeCensus(required(creator)).admittedInputJobs, "the queued row's copy takes a slot").toBe(before + 1);
			await writerNode.sendMessage(creatorPeer, required(queuedRows[0]).message);
			await fixture.network.idle();
			expect(planeCensus(required(creator)).admittedInputJobs, "the admitted row's copy does not").toBe(before + 1);
			fixture.creatorGate.release();
			expect(
				(
					await admitted(
						required(creator),
						queuedRows.map((row) => row.digest)
					)
				).complete
			).toBe(true);
			// Pending: the parent never reaches the creator, and neither do the creator's repair
			// requests to the Writer, so the dependent stays held.
			const loseRequests = fixture.network.lose(
				({ from, to, message }) => from === creatorPeer && to === writerPeer && isHistoryRequest(message)
			);
			const loseParent = fixture.network.lose(({ from, to }) => from === writerPeer && to === creatorPeer);
			const parent = await place(required(writer), "pending-parent", 1, 1);
			await fixture.network.idle();
			loseParent();
			// network.idle() joins deliveries, not the creator's admission of them: a delivered row is
			// authenticated, then held or admitted, after host turns (the admission FIFO yields,
			// internal/cooperative-work.ts). Each read below waits for that input job to finish.
			const admissionDone = (from: number) =>
				planeCensus(required(creator)).admittedInputJobs === 0 &&
				(ingressWarnings(warnings, from)["graph-rejected"] ?? 0) >= 1;
			let mark = warnings.length;
			const dependent = await place(required(writer), "pending-dependent", 1, 2);
			await fixture.network.idle();
			await eventually(() => admissionDone(mark), 10_000);
			expect(planeCensus(required(creator)).pendingIngress, "the dependent is held").toBe(1);
			const [dependentRow] = placedRows(fixture, required(writer), dependent);
			mark = warnings.length;
			await writerNode.sendMessage(creatorPeer, required(dependentRow).message);
			await fixture.network.idle();
			await eventually(() => admissionDone(mark), 10_000);
			expect(ingressWarnings(warnings, mark)["graph-rejected"], "the held row's copy was authenticated again").toBe(1);
			expect(planeCensus(required(creator)).pendingIngress, "and it is still held, not dropped").toBe(1);
			// Once the creator's repair reaches the Writer, the parent arrives and the held row is admitted.
			loseRequests();
			const both = [...placedRows(fixture, required(writer), parent), required(dependentRow)].map((row) => row.digest);
			expect((await admitted(required(creator), both)).complete, "the held row is admitted after repair").toBe(true);
			expect(planeCensus(required(creator)).pendingIngress, "and released from pending").toBe(0);
		},
		TEST_TIMEOUT
	);

	it(
		"a successor plane does not drop a copy of its predecessor's row, and the predecessor's repair state ends",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile: "shipped" });
			const creator = await fixture.open(0);
			const hostile = fixture.bare("track-aa-hostile");
			await creator.room.issue({ action: "placeBlock", id: "epoch-0-row", kind: "stone", x: 0, y: 0 });
			await fixture.network.idle();
			const author = required(fixture.identities[0]).author;
			const epoch0 = required(fixture.sentBy(creator.peerId, author).at(-1)).message;
			const topic = epoch0.objectId;
			// A refusal makes the plane report: the repair is bound to it.
			await oversizedGossip(hostile, topic);
			await fixture.network.idle();
			expect(repairCensus(fixture, creator).planeBound, "the epoch-0 plane reported").toBe(1);
			let mark = warnings.length;
			await hostile.sendMessage(creator.peerId, envelopeMessage(topic, epoch0.data, hostile.peerId));
			await fixture.network.idle();
			expect(warnings.length - mark, "epoch 0: the copy of its admitted row is dropped").toBe(0);
			const sealed = await creator.room.sealEpoch();
			expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			expect(creator.room.authority()?.epoch).toBe(1);
			const adopted = repairCensus(fixture, creator);
			expect(adopted.clears, "the retired plane's repair state was cleared").toBeGreaterThanOrEqual(1);
			expect(adopted).toMatchObject({ peers: 0, sends: 0, planeBound: 1, timers: 1, sweepActive: 1 });
			mark = warnings.length;
			await hostile.sendMessage(creator.peerId, envelopeMessage(topic, epoch0.data, hostile.peerId));
			await fixture.network.idle();
			await sleep(200);
			expect(warnings.length - mark, "epoch 1: the epoch-0 row's copy goes to ordinary admission").toBeGreaterThan(0);
			await creator.room.issue({ action: "placeBlock", id: "epoch-1-row", kind: "stone", x: 2, y: 0 });
			await fixture.network.idle();
			const epoch1 = required(fixture.sentBy(creator.peerId, author).at(-1)).message;
			mark = warnings.length;
			await hostile.sendMessage(creator.peerId, envelopeMessage(topic, epoch1.data, hostile.peerId));
			await fixture.network.idle();
			expect(warnings.length - mark, "epoch 1: the copy of its own admitted row is dropped").toBe(0);
		},
		TEST_TIMEOUT
	);
});

describe.each(PROFILES.slice(0, 1))("Track AA proof, %s profile: repair under load", (profile) => {
	it(
		"three Writers outpacing a slow creator: every row is admitted, with bounded requests and state",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile, writers: 3 });
			const peers = await openAll(fixture);
			const creator = required(peers[0]);
			const writers = peers.slice(1);
			const asked = creatorRequests(fixture, creator.peerId);
			// The creator is slow (20 ms per accepted vertex) throughout and stopped while the
			// Writers issue: the repair runs against repeated overload.
			fixture.creatorGate.slow(20);
			fixture.creatorGate.hold();
			const mark = warnings.length;
			const ids = await Promise.all(writers.map((writer, index) => place(writer, `w${index}`, 40, index * 5)));
			await fixture.network.idle();
			const refusals = ingressWarnings(warnings, mark)["admission-rejected"] ?? 0;
			expect(refusals, "precondition: refusals at the creator").toBeGreaterThan(0);
			const digests = writers.flatMap((writer, index) =>
				placedRows(fixture, writer, required(ids[index])).map((row) => row.digest)
			);
			const released = Date.now();
			fixture.creatorGate.release();
			const result = await admitted(creator, digests, 60_000);
			const elapsed = Date.now() - released;
			const requests = writers.map((writer) => asked(writer.peerId, released));
			console.info(
				`TRACK_AA_PROOF multi-writer ${profile}: ${result.count}/${result.of} in ${elapsed} ms after release, ` +
					`refusals ${refusals}, requests per Writer ${JSON.stringify(requests)}`
			);
			expect(result, `creator admitted ${result.count} of ${result.of}`).toMatchObject({ complete: true });
			// Each Writer is asked at most once per second, plus the first ask.
			for (const count of requests) expect(count).toBeLessThanOrEqual(Math.ceil(elapsed / 1_000) + 1);
			fixture.creatorGate.slow(0);
			await settled(fixture, creator);
			const repair = repairCensus(fixture, creator);
			expect(repair.peers).toBeLessThanOrEqual(3);
			expect(repair.peerBytes).toBeLessThanOrEqual(3 * (64 + 128));
		},
		TEST_TIMEOUT
	);

	it(
		"fairness: a Writer that blackholes HISTORY_REQUEST does not hold back another Writer",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile, writers: 2 });
			const [creator, deaf, healthy] = await openAll(fixture);
			const creatorPeer = required(creator).peerId;
			const deafPeer = required(deaf).peerId;
			const healthyPeer = required(healthy).peerId;
			const asked = creatorRequests(fixture, creatorPeer);
			fixture.network.lose(
				({ from, to, message }) => from === creatorPeer && to === deafPeer && isHistoryRequest(message)
			);
			// The deaf Writer's rows can come from the deaf Writer only: the healthy Writer never
			// sees them (so its journal cannot replay them and its rows do not depend on them).
			fixture.network.lose(({ from, to }) => from === deafPeer && to === healthyPeer);
			fixture.creatorGate.hold();
			const mark = warnings.length;
			// The deaf Writer issues first, so it is first in the repair's order.
			const deafIds = await place(required(deaf), "deaf", 40, 0);
			const healthyIds = await place(required(healthy), "healthy", 40, 5);
			await fixture.network.idle();
			expect(ingressWarnings(warnings, mark)["admission-rejected"] ?? 0, "precondition: refusals").toBeGreaterThan(0);
			const healthyRows = placedRows(fixture, required(healthy), healthyIds);
			const deafRows = placedRows(fixture, required(deaf), deafIds);
			// From here the deaf Writer sends the creator nothing directly either (its open-time
			// republication schedule included): it is asked, and never answers.
			fixture.network.lose(({ kind, from, to }) => kind === "direct" && from === deafPeer && to === creatorPeer);
			const released = Date.now();
			fixture.creatorGate.release();
			// Stated bound: every row of the healthy Writer within 10 s of release. Its request goes
			// out at the plane's low-water signal, at most one 250 ms spacing after the deaf
			// Writer's, and its replay is then admitted at the creator's own pace.
			const result = await admitted(
				required(creator),
				healthyRows.map((row) => row.digest),
				10_000
			);
			const elapsed = Date.now() - released;
			await sleep(5_000);
			const window = Date.now() - released;
			const deafAsked = asked(deafPeer, released);
			const deafAdmitted = deafRows.filter((row) => required(creator).accepted.has(row.digest)).length;
			console.info(
				`TRACK_AA_PROOF fairness ${profile}: healthy ${result.count}/${result.of} in ${elapsed} ms; deaf asked ` +
					`${deafAsked} times in ${window} ms, ${deafAdmitted}/${deafRows.length} admitted`
			);
			expect(result, `healthy Writer: ${result.count} of ${result.of} within 10 s`).toMatchObject({ complete: true });
			expect(deafAsked, "the deaf Writer was asked").toBeGreaterThan(0);
			expect(deafAsked, "at most once per second").toBeLessThanOrEqual(Math.ceil(window / 1_000) + 1);
			expect(deafAdmitted, "scenario check: the deaf Writer's refused rows stay missing").toBeLessThan(deafRows.length);
			expect(repairCensus(fixture, required(creator)).peers).toBeLessThanOrEqual(2);
		},
		TEST_TIMEOUT
	);

	it(
		"a disconnected Writer is dropped from the repair; once back, its next row brings its gap back",
		async () => {
			const fixture = await creatorDeliveryRoom({ profile, writers: 2 });
			const [creator, gone, staying] = await openAll(fixture);
			const creatorNode = required(creator).networkNode;
			const gonePeer = required(gone).peerId;
			fixture.creatorGate.hold();
			const goneIds = await place(required(gone), "gone", 40, 0);
			const stayingIds = await place(required(staying), "staying", 40, 5);
			await fixture.network.idle();
			// The Writer disconnects from the creator before the creator has room again.
			const allPeers = creatorNode.getAllPeers.bind(creatorNode);
			Object.assign(creatorNode, { getAllPeers: () => allPeers().filter((peer) => peer !== gonePeer) });
			const cut = fixture.network.lose(({ from, to }) => from === gonePeer || to === gonePeer);
			fixture.creatorGate.release();
			const stayingRows = placedRows(fixture, required(staying), stayingIds).map((row) => row.digest);
			expect((await admitted(required(creator), stayingRows)).complete, "the connected Writer recovers").toBe(true);
			expect(
				await eventually(() => repairCensus(fixture, required(creator)).unreachablePeers > 0, 5_000),
				"the disconnected Writer was dropped"
			).toBe(true);
			// Back: its next row depends on its own missing rows, so the creator asks it again.
			Object.assign(creatorNode, { getAllPeers: allPeers });
			cut();
			const next = await place(required(gone), "gone-next", 1, 4);
			await fixture.network.idle();
			const goneRows = placedRows(fixture, required(gone), [...goneIds, ...next]).map((row) => row.digest);
			const result = await admitted(required(creator), goneRows);
			expect(result, `the reconnected Writer: ${result.count} of ${result.of}`).toMatchObject({ complete: true });
		},
		TEST_TIMEOUT
	);
});
