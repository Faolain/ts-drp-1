/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// Durability E, decision rows 260-264: durable worker round trips per operation do not grow with the epoch.
//
// The owner's bars: the bare minimum of round trips per operation, and per-operation cost that scales with the
// change, never with game history or the epoch. One Node room (Grid, the product's createNodeV3RoomStorageHost,
// creator + one Writer, harness rollovers) runs six rollovers, so seven epochs; with K=3 retained closed epochs the
// fourth, fifth and sixth rollovers each export a closed-epoch retirement. The first round after each rollover
// includes the Writer's scheduled retirement passes. Each operation has the same limit before, during and after
// the first retirement.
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
import { installMoveTraceSink } from "../packages/node/src/internal/move-trace.js";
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
	// Replaying the current settlement fence costs each peer the same holds and append as an ordinary admission.
	creatorAdmitsWriterFence: 5,
	writerAdmitsCreatorFence: 1,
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
	creatorAdmitsWriterFence: "creator",
	writerAdmitsCreatorFence: "writer",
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
		// No predecessor fences in the initial epoch.
		creatorAdmitsWriterFence: [0],
		writerAdmitsCreatorFence: [0],
		writerBackground: [],
		creatorBackground: [],
	};
	const writerFirstRound: number[] = [];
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
	const noteMax = (op: PrimaryOp, count: number) => {
		const row = perEpoch[op];
		row[epoch] = Math.max(row[epoch] ?? 0, count);
	};
	const noteSum = (op: "writerBackground" | "creatorBackground", count: number) => {
		const row = perEpoch[op];
		row[epoch] = (row[epoch] ?? 0) + count;
	};
	// Share a counter sample at each boundary so calls between operations cannot go unmeasured.
	let boundary = afterOpen;
	const count = async <R>(op: PrimaryOp | "writerRecovery" | undefined, work: () => Promise<R>): Promise<R> => {
		const before = boundary;
		const result = await work();
		const after = await trips();
		boundary = after;
		if (op !== undefined) {
			const totalDelta = after.total - before.total;
			const creatorDelta = after.creator - before.creator;
			const writerDelta = after.writer - before.writer;
			const otherDelta = after.other - before.other;
			expect(otherDelta, `${op} in epoch ${epoch} had unattributed store calls`).toBe(0);
			expect(
				creatorDelta + writerDelta,
				`${op} in epoch ${epoch} total=${totalDelta} !== creator=${creatorDelta} + writer=${writerDelta}`
			).toBe(totalDelta);
			if (op === "writerRecovery") {
				// This is the remainder of the scheduled pass after the creator's fence admission.
				// Its full cost is included in the first round below, including any cross-peer overlap.
				noteSum("creatorBackground", creatorDelta);
			} else if (OP_OWNER[op] === "creator") {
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
		if (last === undefined) throw new Error(`no ${from} row was published`);
		cursor[from] = Math.max(cursor[from] ?? -1, last.authorSequence);
		if (again) {
			const accepted = (await other(from).acceptedAt?.(rows.map((row) => row.digest))) ?? [];
			rows = rows.filter((_row, index) => accepted[index] === null || accepted[index] === undefined);
			expect(rows.length, `${from} fence in epoch ${epoch}`).toBeGreaterThan(0);
		}
		// The ingress job finishes after durable admission and release of its holds. Control
		// rows have no application acceptance callback, and replay can also include old fences
		// that finish with a refusal. Join each digest's actual job in this delivery.
		const pending = new Set(rows.map((row) => row.digest));
		const previous = installMoveTraceSink({
			span({ name, moves }) {
				if (name === "live.ingress") for (const digest of moves) pending.delete(digest);
			},
			bind: () => undefined,
		});
		try {
			await other(from).inject(rows);
			await expect.poll(() => [...pending], { interval: 1, timeout: 10_000 }).toEqual([]);
		} finally {
			installMoveTraceSink(previous);
		}
		if (!again) expect(await other(from).acceptedAt?.([last.digest])).toEqual([expect.any(Number)]);
	};
	// The room's very first round warms its caches (first admissions, first maintenance proofs): not counted.
	const move = async (role: Role, counted: boolean) => {
		await count(counted ? (role === "creator" ? "creatorMove" : "writerMove") : undefined, () =>
			endpoint(role).issue(epoch, ordinals[role]++)
		);
		await count(
			counted ? (role === "creator" ? "writerAdmitsCreatorMove" : "creatorAdmitsWriterMove") : undefined,
			() => deliver(role)
		);
	};
	try {
		for (let roll = 0; roll <= ROLLOVERS; roll++) {
			// Keep the Writer's scheduled turnover running alongside the creator's fence
			// admission. Join it before sampling operations on the Writer's own store.
			const first = boundary;
			if (roll > 0) {
				await count("creatorAdmitsWriterFence", () => deliver("writer", true));
				const recovery = await count("writerRecovery", () => recipient.lull());
				if (roll >= 4) expect(recovery.kind).toBe("maintained");
				else expect(recovery.kind).not.toBe("deferred:busy");
				await count("writerAdmitsCreatorFence", () => deliver("creator", true));
			}
			for (let round = 0; round < 3; round++) {
				await move("creator", roll > 0 || round > 0);
				await move("writer", roll > 0 || round > 0);
				if (roll > 0 && round === 0) writerFirstRound.push(boundary.writer - first.writer);
			}
			if (roll === ROLLOVERS) break;
			const exported = await count("creatorRollover", async () => {
				await creator.lull();
				await creator.seal(epoch);
				await creator.adopt();
				const offer = await creator.exportOffer();
				// Join the creator's post-adoption pass inside the rollover that scheduled it.
				expect((await creator.lull()).kind).not.toBe("deferred:busy");
				return offer;
			});
			await count("memberRollover", () => recipient.install(exported.offer));
			epoch += 1;
		}
	} finally {
		await recipient.close();
		await creator.close();
		roles.restore();
	}
	const statistics = await durableHostStatistics();
	const report = JSON.stringify({ ...perEpoch, writerFirstRound });
	console.info(`DURABLE_EPOCH_TRIPS ${report} local ${JSON.stringify({ localReleases: statistics.localReleases })}`);
	// Seven epochs measured; the retirement exports (rollovers 4-6) and the moves after them included.
	// Row 333 splits the first round's Writer calls into background overlap, admission
	// and issue. In addition to each bound below, charge the entire scheduled turnover
	// and both fence deliveries to the same combined budget, with no unmeasured sleeps.
	expect(writerFirstRound).toHaveLength(ROLLOVERS);
	for (const [roll, calls] of writerFirstRound.entries())
		expect(calls, `Writer first round in epoch ${roll + 1} (all: ${report})`).toBeLessThanOrEqual(
			BOUND.writerBackground + BOUND.writerAdmitsCreatorMove + BOUND.writerMove
		);
	for (const [op, bound] of Object.entries(BOUND) as [Op, number][]) {
		expect(perEpoch[op], op).toHaveLength(
			op === "creatorRollover" || op === "memberRollover" ? ROLLOVERS : ROLLOVERS + 1
		);
		for (const [index, value] of perEpoch[op].entries())
			expect(value, `${op} round trips in epoch ${index} (all: ${report})`).toBeLessThanOrEqual(bound);
	}
}, 900_000);
