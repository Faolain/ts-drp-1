/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// Durability E, minimum trips per operation (decision rows 204-206; design note durable-off-thread.md section 9).
//
// The owner's bar: the bare minimum number of durable worker round trips per operation. One Node room (Grid, the
// product's createNodeV3RoomStorageHost, creator + one Writer, harness rollovers), the durable
// host's round trips (requests that take a reply) counted per phase. A phase runs one peer's operation (an own move is
// the issuing peer's issue, a received move the other peer's admission, the creator's rollover its seal, adoption and
// export, the member's its install). Both peers share the process's one durable worker, so a phase counts only the
// calls of that peer's own store, and each phase waits for its work to end rather than for a time.
//
// The bounds are the designed minimum (section 9): a creator move is its hold's acquisition (with the retirement image
// read in the same worker turn, row 204), the hold's release and the journal append; the creator's admission of a
// Writer move is two such holds and the append; a Writer move and its admission are the append alone; a replay's
// readiness and first page are one operation (row 205), recovery reads 128 rows per page (row 206), a pure read repeated
// under a hold is answered from the hold's memo and the closed-membership image read and CAS record are one operation
// (row 208).
//
// Four rollovers: the fourth export is the first closed-retirement export (K=3 retained epochs), bounded on its own
// (closedRetirementExport). Rows 251/252 brought it from 199 to 135-139 round trips, row 260 (a control read's
// release answered here) lower still; what remains is the reconciliation holds, the replay reads before them and
// an acquisition, CAS and readback per retirement step (rows 261/262 took the acquisitions ahead of the call and
// were reverted: an acquisition must read the store where it is called). The third and fourth rollovers' other
// phases and the moves after the third rollover are reported (observed) here and bounded in every epoch by
// tests/durable-trips-epoch-constant-native.test.ts (rows 254, 263). A round trip is a posted call.

import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";
import { installMoveTraceSink } from "../packages/node/src/internal/move-trace.js";
import { durableHostStatistics } from "../packages/storage-node/src/test-instrumentation.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

/** Designed round trips per operation (section 9). */
const BOUND = Object.freeze({
	creatorMove: 3,
	writerAdmitsCreatorMove: 1,
	writerMove: 1,
	creatorAdmitsWriterMove: 5,
	// Rows 204-206 brought them to 35/18; row 208 (pure reads repeated under the adoption hold answered from the
	// hold's memo, the closed-membership image read and CAS record as one operation) to 30/17 (box eb, 2d84d6204:
	// creator 27 and 30, member 17 and 16).
	creatorRollover: 30,
	memberRollover: 17,
	// Rows 251 (a store's close keeps another store's granted holds) and 252 (a pure read just before a granted hold
	// seeds its memo when the store revision is unchanged): 199 -> 135-139 (box n8 135 in 4 of 4 runs, box eb 139 in 4 of 5
	// and 137 once, 19c3acb6c; a read whose revision moved before the hold seeds nothing and is posted). Row 260:
	// 98-102 (boxes n8 and eb, a88b8f990).
	closedRetirementExport: 110,
});

type Role = "creator" | "writer";
type Op = keyof typeof BOUND;

/**
 * The peer whose operation each count is. Both peers share one worker, and after a rollover the Writer clears its
 * retired rows in the background (`runReceivedRecoveryTurnoverPass`), so only the owner's own store is counted.
 */
const OWNER: Readonly<Record<Op, Role>> = Object.freeze({
	creatorMove: "creator",
	writerAdmitsCreatorMove: "writer",
	writerMove: "writer",
	creatorAdmitsWriterMove: "creator",
	creatorRollover: "creator",
	memberRollover: "writer",
	closedRetirementExport: "creator",
});
const journalFile = (name: "creator" | "recipient") =>
	`${createHash("sha256")
		.update(JSON.stringify(["journal", name]))
		.digest("hex")}.sqlite`;
const JOURNAL_FILE: Readonly<Record<Role, string>> = Object.freeze({
	creator: journalFile("creator"),
	writer: journalFile("recipient"),
});

it("durable worker round trips per operation are the designed minimum (move and rollover, creator and member)", async () => {
	const counts: Record<string, number[]> = {};
	const observed: Record<string, number[]> = {};
	const calls = async () => {
		const { callsByStore } = await durableHostStatistics();
		const byRole = { creator: 0, writer: 0, other: 0 };
		for (const { calls: made, file } of Object.values(callsByStore)) {
			if (file.endsWith(JOURNAL_FILE.creator)) byRole.creator += made;
			else if (file.endsWith(JOURNAL_FILE.writer)) byRole.writer += made;
			else byRole.other += made;
		}
		return byRole;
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
	const opened = await calls();
	expect(opened.creator, "creator store").toBeGreaterThan(0);
	expect(opened.writer, "Writer store").toBeGreaterThan(0);
	const endpoint = (role: Role): RoleEndpoint => (role === "creator" ? creator : recipient);
	const other = (role: Role): RoleEndpoint => (role === "creator" ? recipient : creator);
	const cursor: Record<Role, number | null> = { creator: null, writer: null };
	const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
	let epoch = 0;
	// Rollovers 0 and 1 and the moves of epochs 0-2 are bounded (counts); later ones are reported only (observed).
	let bounded = true;
	const count = async <R>(name: Op | undefined, work: () => Promise<R>): Promise<R> => {
		const before = await calls();
		const result = await work();
		if (name !== undefined)
			((bounded ? counts : observed)[name] ??= []).push((await calls())[OWNER[name]] - before[OWNER[name]]);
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
			if (rows.length === 0) return;
		}
		// Durable admission ends with its ingress job, not when the row becomes visible: wait for every row's job.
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
	// The first round of the room warms its caches (first admissions, first maintenance proofs): not counted.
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
		for (let roll = 0; roll < 4; roll++) {
			bounded = roll < 3;
			for (let round = 0; round < 3; round++) {
				await move("creator", roll > 0 || round > 0);
				await move("writer", roll > 0 || round > 0);
			}
			const before = await calls();
			await creator.lull();
			await creator.seal(epoch);
			await creator.adopt();
			const beforeExport = await calls();
			const exported = await creator.exportOffer();
			// The background pass that the adoption scheduled belongs to this rollover.
			expect((await creator.lull()).kind).not.toBe("deferred:busy");
			const after = await calls();
			if (roll < 2) (counts.creatorRollover ??= []).push(after.creator - before.creator);
			else (observed.creatorRollover ??= []).push(after.creator - before.creator);
			if (roll === 3) (counts.closedRetirementExport ??= []).push(after.creator - beforeExport.creator);
			bounded = true;
			await count("memberRollover", () => recipient.install(exported.offer));
			bounded = roll < 2;
			epoch += 1;
			await deliver("creator", true);
			await deliver("writer", true);
			// The Writer's own background pass must not run into the operations counted next.
			expect((await recipient.lull()).kind).not.toBe("deferred:busy");
		}
		for (let round = 0; round < 3; round++) {
			await move("creator", true);
			await move("writer", true);
		}
		expect((await calls()).other - opened.other, "calls by neither store").toBe(0);
	} finally {
		await recipient.close();
		await creator.close();
		roles.restore();
	}
	const worst = Object.fromEntries(Object.entries(counts).map(([name, values]) => [name, Math.max(...values)]));
	const report = JSON.stringify(counts);
	console.info(`DURABLE_TRIPS ${report} observed ${JSON.stringify(observed)}`);
	for (const [name, bound] of Object.entries(BOUND)) {
		expect(counts[name]?.length ?? 0, `${name} measured: ${report}`).toBeGreaterThan(0);
		expect(worst[name], `${name} round trips per operation (all: ${report})`).toBeLessThanOrEqual(bound);
	}
}, 600_000);
