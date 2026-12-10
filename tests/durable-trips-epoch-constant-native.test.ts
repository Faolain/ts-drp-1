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
// A round trip is a durable worker request the JS thread waited a reply for (a posted call); a control read's
// release answered here (row 260) takes none.
//
// Before row 260 (09b903c09, box n8): creator rollover with a retirement export 177-178 trips, the Writer's first
// move after a retirement 25-41, its admission of the creator's first move 12-39 (decision row 254): RED. Every
// count rises until K=3 closed epochs are retained and then stays (nothing grows past K).
import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";
import { durableHostStatistics } from "../packages/storage-node/src/test-instrumentation.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const ROLLOVERS = 6;

/**
 * One bound per operation, for every epoch (rows 260-263, per-store attribution row 333).
 *
 * Each role's journal store is attributed separately via `durableHostStatistics().callsByStore`, so the creator's
 * store calls are bounded strictly at their designed minimums (`creatorMove <= 3`, `creatorAdmitsWriterMove <= 5`)
 * with zero overlap noise from the Writer's async background recipient lull (`runReceivedRecoveryTurnoverPass`),
 * while Writer store calls (both foreground operations and any background overlap during creator phases) are
 * bounded separately by the same epoch-constant retirement budget.
 */
const BOUND = Object.freeze({
	creatorMove: 3,
	writerAdmitsCreatorMove: 28,
	writerMove: 30,
	creatorAdmitsWriterMove: 5,
	creatorRollover: 150,
	memberRollover: 17,
	writerBackground: 30,
	creatorBackground: 0,
});
type Op = keyof typeof BOUND;
type PrimaryOp = Exclude<Op, "writerBackground" | "creatorBackground">;
const OP_OWNER: Readonly<Record<PrimaryOp, "creator" | "writer">> = Object.freeze({
	creatorMove: "creator",
	writerAdmitsCreatorMove: "writer",
	writerMove: "writer",
	creatorAdmitsWriterMove: "creator",
	creatorRollover: "creator",
	memberRollover: "writer",
});
const journalBasename = (name: "creator" | "recipient") =>
	`${createHash("sha256")
		.update(JSON.stringify(["journal", name]))
		.digest("hex")}.sqlite`;

it("durable worker round trips per operation are bounded by one constant in every epoch, retirement exports included", async () => {
	const perEpoch: Record<Op, number[]> = {
		creatorMove: [],
		writerAdmitsCreatorMove: [],
		writerMove: [],
		creatorAdmitsWriterMove: [],
		creatorRollover: [],
		memberRollover: [],
		writerBackground: [],
		creatorBackground: [],
	};
	const creatorFileSuffix = journalBasename("creator");
	const writerFileSuffix = journalBasename("recipient");
	const trips = async () => {
		const value = await durableHostStatistics();
		let creatorCalls = 0,
			writerCalls = 0,
			otherCalls = 0;
		for (const entry of Object.values(value.callsByStore)) {
			if (entry.file.endsWith(creatorFileSuffix)) creatorCalls += entry.calls;
			else if (entry.file.endsWith(writerFileSuffix)) writerCalls += entry.calls;
			else otherCalls += entry.calls;
		}
		return { total: value.calls, creator: creatorCalls, writer: writerCalls, other: otherCalls };
	};
	const beforeOpen = await trips();
	const roles = await openLongRoom({
		app: "grid",
		host: "node",
		recipient: "writer",
		creatorLull: true,
		epochs: 1,
		moves: 1,
	});
	const afterOpen = await trips();
	expect(
		afterOpen.creator - beforeOpen.creator,
		"creator journal store must be attributed in callsByStore"
	).toBeGreaterThan(0);
	expect(
		afterOpen.writer - beforeOpen.writer,
		"writer journal store must be attributed in callsByStore"
	).toBeGreaterThan(0);
	const { creator, recipient } = roles;
	type Role = "creator" | "writer";
	const endpoint = (role: Role): RoleEndpoint => (role === "creator" ? creator : recipient);
	const other = (role: Role): RoleEndpoint => (role === "creator" ? recipient : creator);
	const cursor: Record<Role, number | null> = { creator: null, writer: null };
	const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
	let epoch = 0;
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	const noteMax = (op: PrimaryOp, count: number) => {
		const row = perEpoch[op];
		row[epoch] = Math.max(row[epoch] ?? 0, count);
	};
	const noteSum = (op: "writerBackground" | "creatorBackground", count: number) => {
		const row = perEpoch[op];
		row[epoch] = (row[epoch] ?? 0) + count;
	};
	const count = async <R>(op: PrimaryOp | undefined, work: () => Promise<R>): Promise<R> => {
		const before = await trips();
		const result = await work();
		if (op !== undefined) {
			const after = await trips();
			const totalDelta = after.total - before.total;
			const creatorDelta = after.creator - before.creator;
			const writerDelta = after.writer - before.writer;
			const otherDelta = after.other - before.other;
			expect(otherDelta, `${op} in epoch ${epoch} had unattributed store calls`).toBe(0);
			expect(
				creatorDelta + writerDelta,
				`${op} in epoch ${epoch} total=${totalDelta} !== creator=${creatorDelta} + writer=${writerDelta}`
			).toBe(totalDelta);
			if (OP_OWNER[op] === "creator") {
				noteMax(op, creatorDelta);
				noteSum("writerBackground", writerDelta);
			} else {
				noteMax(op, writerDelta);
				noteSum("creatorBackground", creatorDelta);
			}
		}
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
	console.info(`DURABLE_EPOCH_TRIPS ${report} local ${JSON.stringify({ localReleases: statistics.localReleases })}`);
	// Seven epochs measured; the retirement exports (rollovers 4-6) and the moves after them included.
	expect(perEpoch.creatorRollover.length).toBe(ROLLOVERS);
	expect(perEpoch.creatorMove.length).toBe(ROLLOVERS + 1);
	for (const [op, bound] of Object.entries(BOUND) as [Op, number][])
		for (const [index, value] of perEpoch[op].entries())
			expect(value, `${op} round trips in epoch ${index} (all: ${report})`).toBeLessThanOrEqual(bound);
}, 900_000);
