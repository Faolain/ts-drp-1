/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// Durability E, decision rows 260-264: durable worker round trips per operation do not grow with the epoch.
//
// The owner's bars: the bare minimum of round trips per operation, and per-operation cost that scales with the
// change, never with game history or the epoch. One Node room (Grid, the product's createNodeV3RoomStorageHost,
// creator + one Writer, harness rollovers) runs six rollovers, so seven epochs; with K=3 retained closed epochs the
// fourth, fifth and sixth rollovers each export a closed-epoch retirement, and the first moves after each of them
// run the members' retirement passes. Every operation of every epoch is counted on its own (quiet gaps between
// phases), and each operation's count in EVERY epoch is bounded by one constant: the same bound before the first
// retirement, at it, and after it.
//
// A round trip is a durable worker request the JS thread waited a reply for: posted calls, plus speculations (rows
// 261/262) the thread had to wait for because they had not yet arrived when it asked. A speculation already on the
// JS side when it is consumed, and a control read's release answered here (row 260), take none.
//
// Before rows 260-262 (09b903c09, box n8): creator rollover with a retirement export 177-178 trips, the Writer's
// first move after a retirement 25-41, its admission of the creator's first move 12-39 (decision row 254): RED.
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";
import { durableHostStatistics } from "../packages/storage-node/src/test-instrumentation.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const ROLLOVERS = 6;

/**
 * One bound per operation, for every epoch (rows 260-263; the worst of 7 runs on boxes n8 and eb at 2ef8c67a3 was
 * creator move 9, Writer admits it 14, Writer move 18, creator admits it 6, creator rollover 115, member 17; the
 * first move after a retirement carries that member's retirement pass, every later move is 3/1/1/5).
 */
const BOUND = Object.freeze({
	creatorMove: 10,
	writerAdmitsCreatorMove: 15,
	writerMove: 20,
	creatorAdmitsWriterMove: 6,
	creatorRollover: 120,
	memberRollover: 17,
});
type Op = keyof typeof BOUND;

it("durable worker round trips per operation are bounded by one constant in every epoch, retirement exports included", async () => {
	const perEpoch: Record<Op, number[]> = {
		creatorMove: [],
		writerAdmitsCreatorMove: [],
		writerMove: [],
		creatorAdmitsWriterMove: [],
		creatorRollover: [],
		memberRollover: [],
	};
	const trips = async () => {
		const value = await durableHostStatistics();
		return value.calls + value.specWaited;
	};
	const roles = await openLongRoom({
		app: "grid",
		host: "node",
		recipient: "writer",
		creatorLull: true,
		epochs: 1,
		moves: 1,
	});
	const { creator, recipient } = roles;
	type Role = "creator" | "writer";
	const endpoint = (role: Role): RoleEndpoint => (role === "creator" ? creator : recipient);
	const other = (role: Role): RoleEndpoint => (role === "creator" ? recipient : creator);
	const cursor: Record<Role, number | null> = { creator: null, writer: null };
	const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
	let epoch = 0;
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	const note = (op: Op, count: number) => {
		const row = perEpoch[op];
		row[epoch] = Math.max(row[epoch] ?? 0, count);
	};
	const count = async <R>(op: Op | undefined, work: () => Promise<R>): Promise<R> => {
		const before = await trips();
		const result = await work();
		if (op !== undefined) note(op, (await trips()) - before);
		return result;
	};
	const deliver = async (from: Role, again = false) => {
		let rows = await endpoint(from).published(again ? null : cursor[from]);
		const last = rows.at(-1);
		if (last === undefined) return [] as string[];
		cursor[from] = Math.max(cursor[from] ?? -1, last.authorSequence);
		if (again) {
			const accepted = (await other(from).acceptedAt?.(rows.map((row) => row.digest))) ?? [];
			rows = rows.filter((_row, index) => accepted[index] === null || accepted[index] === undefined);
			if (rows.length === 0) return [];
		}
		await other(from).inject(rows);
		return rows.map((row) => row.digest);
	};
	const visible = async (role: Role, digest: string | undefined) => {
		if (digest === undefined) throw new Error("no move was published");
		const until = performance.now() + 10_000;
		while (performance.now() < until) {
			const [at] = (await other(role).acceptedAt?.([digest])) ?? [null];
			if (at !== null && at !== undefined) return;
			await sleep(1);
		}
		throw new Error(`move ${digest} never became visible on the other peer`);
	};
	// The room's very first round warms its caches (first admissions, first maintenance proofs): not counted.
	const move = async (role: Role, counted: boolean) => {
		await count(counted ? (role === "creator" ? "creatorMove" : "writerMove") : undefined, () =>
			endpoint(role).issue(epoch, ordinals[role]++)
		);
		await sleep(30);
		await count(
			counted ? (role === "creator" ? "writerAdmitsCreatorMove" : "creatorAdmitsWriterMove") : undefined,
			async () => visible(role, (await deliver(role)).at(-1))
		);
		await sleep(30);
	};
	try {
		for (let roll = 0; roll <= ROLLOVERS; roll++) {
			for (let round = 0; round < 3; round++) {
				await move("creator", roll > 0 || round > 0);
				await move("writer", roll > 0 || round > 0);
			}
			if (roll === ROLLOVERS) break;
			const exported = await count("creatorRollover", async () => {
				await creator.lull();
				await sleep(30);
				await creator.seal(epoch);
				await sleep(30);
				await creator.adopt();
				await sleep(30);
				return creator.exportOffer();
			});
			await sleep(30);
			await count("memberRollover", () => recipient.install(exported.offer));
			epoch += 1;
			await sleep(30);
			await deliver("creator", true);
			await deliver("writer", true);
			await sleep(100);
		}
	} finally {
		await recipient.close();
		await creator.close();
		roles.restore();
	}
	const statistics = await durableHostStatistics();
	const report = JSON.stringify(perEpoch);
	console.info(
		`DURABLE_EPOCH_TRIPS ${report} local ${JSON.stringify({
			localReleases: statistics.localReleases,
			specConsumed: statistics.specConsumed,
			specWaited: statistics.specWaited,
			specDiscarded: statistics.specDiscarded,
		})}`
	);
	// Seven epochs measured; the retirement exports (rollovers 4-6) and the moves after them included.
	expect(perEpoch.creatorRollover.length).toBe(ROLLOVERS);
	expect(perEpoch.creatorMove.length).toBe(ROLLOVERS + 1);
	for (const [op, bound] of Object.entries(BOUND) as [Op, number][])
		for (const [index, value] of perEpoch[op].entries())
			expect(value, `${op} round trips in epoch ${index} (all: ${report})`).toBeLessThanOrEqual(bound);
}, 900_000);
