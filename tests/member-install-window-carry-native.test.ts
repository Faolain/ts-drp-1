// Decision row 158: a member install carries the arrivals of its install window to the successor plane.
//
// Measured (legs ldef-a1/a2, round-change/a1c/NOTE-install-gate-drop.md): the creator's moves of the new
// epoch that reach a member while it installs that epoch were refused at the closing plane's gate
// (v3-live enqueueCapturedV3Ingress, "an install still drops") and reached the member only through
// repair, 4.2-5.4 s publish -> visible against a 14-15 ms median. Rule (model
// packages/node/formal/install-window-ingress-carry.qnt): beginReceived opens a carry on the closing
// plane; window arrivals are captured into it (never judged there), up to min(maxPendingEntries, 16)
// rows and maxPendingBytes/2 bytes; the successor re-offers them once, in arrival order, through its
// own ingress. A row past the bound is refused and named to delivery repair, as before.
//
// Here the creator seals, adopts the next epoch and publishes moves in it; those rows reach the member
// only in its install window (injected from the install's received-turnover observation, which runs
// after beginReceived and before the successor activates). This fixture's transport answers no
// repair request, so a refused row comes back only when the test re-delivers it (the "repair" here).
// Genuine SQLite, Ed25519, room owners, floor and creator material server.
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference keeps the native room helpers' types. */
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { type ReadinessHoldPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

type CarryEvent = {
	kind: "install-carry-row";
	epoch: number;
	id: number;
	fate: string;
	detail: string;
	digest?: string;
	duplicate?: true;
};

const DEBUG = "TS_DRP_DEBUG_INSTALL_CARRY";
// The carry's entry bound for these parameters (maxPendingEntries 4096): min(4096, 16).
const CARRY_ENTRIES = 16;
// After the install returns, a carried row is visible within this; a dropped one never is (no repair here).
const VISIBLE_AFTER_INSTALL_MS = 2_000;

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	Reflect.deleteProperty(process.env, DEBUG);
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const digestOf = (row: DurableIssuanceOutboxRecord): string => Buffer.from(row.commit.envelope.digest).toString("hex");

async function windowRoom() {
	const fixture = await readinessHoldRoom({ writers: 1, scheduledLull: false });
	const creator = await fixture.open(0);
	const member = await fixture.open(1);
	const peers: ReadinessHoldPeer[] = [creator, member];
	const cursor = new Map<string, number | null>();
	const key = (from: number, to: number): string => `${from}->${to}`;
	const unsent = async (from: number, to: number): Promise<DurableIssuanceOutboxRecord[]> => {
		const rows = await fixture.publishedAfter(from, cursor.get(key(from, to)) ?? null);
		if (rows.length !== 0) cursor.set(key(from, to), required(rows.at(-1)).commit.authorSequence);
		return rows;
	};
	// Delivers every unsent published row of one peer to another, in order; waits for the last move.
	const deliver = async (from: number, to: number): Promise<void> => {
		const rows = await unsent(from, to);
		const receiver = required(peers[to]);
		for (let start = 0; start < rows.length; start += 16) {
			const chunk = rows.slice(start, start + 16);
			const last = chunk.findLastIndex((row) => !isControl(row));
			if (last >= 0) await receiver.receive(chunk.slice(0, last + 1), from);
			receiver.inject(chunk.slice(last + 1), from);
		}
	};
	const state = (peer: ReadinessHoldPeer): string =>
		Buffer.from(required(fixture.application.migration).canonicalStateBytes(peer.room.projection() as never)).toString(
			"hex"
		);
	// One round change: both peers move, the creator seals and adopts, publishes `moves` moves in the new
	// epoch, and the member installs; every creator row published since the member's last delivery
	// reaches the member only inside its install window.
	const roundChange = async (epoch: number, moves: number) => {
		await creator.room.issue({ action: "placeBlock", id: `creator-${epoch}`, kind: "stone", x: 1, y: epoch });
		await deliver(0, 1);
		await member.room.issue({ action: "placeBlock", id: `member-${epoch}`, kind: "stone", x: 2, y: epoch });
		await deliver(1, 0);
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		for (let move = 0; move < moves; move++)
			await creator.room.issue({
				action: "placeBlock",
				id: `creator-${epoch + 1}-${move}`,
				kind: "gold",
				x: 5 + move,
				y: epoch,
			});
		const window = await unsent(0, 1);
		const windowMoves = window.filter((row) => !isControl(row));
		expect(windowMoves.length, "the new epoch's moves are published before the member installs").toBe(moves);
		let injectedAt: number | undefined;
		const carried: CarryEvent[] = [];
		Reflect.set(globalThis, "__warmProofEvent", (event: unknown) => {
			if (typeof event !== "object" || event === null) return;
			if (Reflect.get(event, "kind") === "install-carry-row") carried.push(event as CarryEvent);
			if (Reflect.get(event, "kind") !== "recipient-received-turnover" || injectedAt !== undefined) return;
			// Inside the member's install: after beginReceived, before its successor plane activates.
			injectedAt = performance.now();
			member.inject(window, 0);
		});
		const transfer = await settlementDelivery(fixture as unknown as SettlementRoom, 1);
		Reflect.set(member.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await member.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
		const installed = performance.now();
		expect(member.room.authority()?.epoch).toBe(epoch + 1);
		expect(injectedAt, "the window rows were injected inside the install").toBeDefined();
		return { window, windowMoves, injectedAt: required(injectedAt), installed, carried };
	};
	// Waits until each digest is accepted by the member, or the deadline; returns digest -> ms after `from`.
	const visibleWithin = async (digests: readonly string[], from: number, deadline: number) => {
		while (performance.now() < deadline && !digests.every((digest) => member.accepted.has(digest))) await sleep(10);
		return new Map(
			digests.flatMap((digest) => {
				const at = member.accepted.get(digest);
				return at === undefined ? [] : [[digest, Math.round(at - from)] as const];
			})
		);
	};
	return { fixture, creator, member, roundChange, visibleWithin, state };
}

// Every window row got exactly one fate, none twice (fates settle with the successor's jobs: allow them a turn).
async function expectExactlyOnce(events: readonly CarryEvent[], rows: number): Promise<void> {
	await sleep(250);
	expect(
		events.filter((event) => event.duplicate === true),
		"no row reports a second fate"
	).toEqual([]);
	const ids = events.map((event) => event.id).sort((a, b) => a - b);
	expect(ids, "each window row reports exactly one fate").toEqual(Array.from({ length: rows }, (_, id) => id));
}

it.each([
	[
		"[RED] creator moves published in the member's install window are visible right after the install, without repair",
		false,
	],
	["[debug] the same, with every carried row's fate reported exactly once", true],
])(
	"%s",
	async (_name, debug) => {
		if (debug) process.env[DEBUG] = "1";
		const room = await windowRoom();
		const report: unknown[] = [];
		for (let epoch = 0; epoch < 2; epoch++) {
			const change = await room.roundChange(epoch, 2);
			const digests = change.windowMoves.map(digestOf);
			const visible = await room.visibleWithin(digests, change.injectedAt, change.installed + VISIBLE_AFTER_INSTALL_MS);
			report.push({
				epoch: epoch + 1,
				window: change.window.length,
				installMs: Math.round(change.installed - change.injectedAt),
				injectToVisibleMs: digests.map((digest) => visible.get(digest) ?? null),
				fates: change.carried.map((e) => `${e.id}:${e.fate}:${e.detail}`),
			});
			expect(
				digests.filter((digest) => !visible.has(digest)),
				`epoch ${epoch + 1}: window moves visible without repair`
			).toEqual([]);
			if (debug) {
				await expectExactlyOnce(change.carried, change.window.length);
				for (const digest of digests)
					expect(change.carried.find((event) => event.digest === digest)?.fate, "a window move is admitted").toBe(
						"admitted"
					);
			}
			expect(room.state(room.member), "the member's state matches the creator's").toBe(room.state(room.creator));
		}
		console.log("MEMBER_INSTALL_WINDOW_CARRY", JSON.stringify({ debug, report }));
	},
	600_000
);

it("[RED] past the carry bound (17+ window rows) the overflow rows are named to repair and nothing is lost", async () => {
	process.env[DEBUG] = "1";
	const room = await windowRoom();
	const change = await room.roundChange(0, CARRY_ENTRIES + 4);
	const window = change.window;
	expect(window.length, "more window rows than the carry bound").toBeGreaterThan(CARRY_ENTRIES);
	const inBound = window
		.slice(0, CARRY_ENTRIES)
		.filter((row) => !isControl(row))
		.map(digestOf);
	const overflow = window.slice(CARRY_ENTRIES);
	const overflowMoves = overflow.filter((row) => !isControl(row)).map(digestOf);
	const visible = await room.visibleWithin(inBound, change.injectedAt, change.installed + VISIBLE_AFTER_INSTALL_MS);
	expect(
		inBound.filter((digest) => !visible.has(digest)),
		"the carried window moves are visible without repair"
	).toEqual([]);
	expect(
		overflowMoves.filter((digest) => room.member.accepted.has(digest)),
		"an overflow row is not carried"
	).toEqual([]);
	await expectExactlyOnce(change.carried, window.length);
	const fates = change.carried.slice().sort((a, b) => a.id - b.id);
	expect(
		fates.slice(CARRY_ENTRIES).map((event) => `${event.fate}:${event.detail}`),
		"each overflow row is named to repair"
	).toEqual(overflow.map(() => "repair:overflow"));
	expect(
		fates.slice(0, CARRY_ENTRIES).filter((event) => event.fate === "repair"),
		"no carried row goes to repair"
	).toEqual([]);
	// Repair: the overflow rows come back as a retained-history answer, and every move lands.
	const repairedAt = performance.now();
	room.member.injectRetained(overflow, 0);
	const repaired = await room.visibleWithin(overflowMoves, repairedAt, repairedAt + 10_000);
	expect(
		overflowMoves.filter((digest) => !repaired.has(digest)),
		"nothing is lost: repaired overflow moves land"
	).toEqual([]);
	expect(room.state(room.member), "the member's state matches the creator's").toBe(room.state(room.creator));
	console.log(
		"MEMBER_INSTALL_WINDOW_OVERFLOW",
		JSON.stringify({
			window: window.length,
			carried: inBound.length,
			overflowMoves: overflowMoves.length,
			fates: fates.map((e) => `${e.id}:${e.fate}:${e.detail}`),
		})
	);
}, 600_000);
