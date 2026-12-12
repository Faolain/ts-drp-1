/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// Durability E, minimum trips per operation (decision rows 204-206; design note durable-off-thread.md section 9).
//
// The owner's bar: the bare minimum number of durable worker round trips per operation. One Node room (Grid, the
// product's createNodeV3RoomStorageHost, creator + one Writer, harness rollovers), every phase timed on its own with
// quiet gaps between, and the durable host's round trips (requests that take a reply) counted per phase. Both peers
// share the process's one durable worker; a phase runs one peer's operation (an own move is the issuing peer's issue,
// a received move the other peer's admission, the creator's rollover its seal, adoption and export, the member's
// its install).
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

import { afterEach, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";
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

it("durable worker round trips per operation are the designed minimum (move and rollover, creator and member)", async () => {
	const counts: Record<string, number[]> = {};
	const observed: Record<string, number[]> = {};
	const calls = async () => {
		const value = await durableHostStatistics();
		return value.calls;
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
	// Rollovers 0 and 1 and the moves of epochs 0-2 are bounded (counts); later ones are reported only (observed).
	let bounded = true;
	const count = async <R>(name: string | undefined, work: () => Promise<R>): Promise<R> => {
		const before = await calls();
		const result = await work();
		if (name !== undefined) ((bounded ? counts : observed)[name] ??= []).push((await calls()) - before);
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
		expect(digest).toBeDefined();
		const until = performance.now() + 10_000;
		while (performance.now() < until) {
			const [at] = (await other(role).acceptedAt?.([requiredValue(digest)])) ?? [null];
			if (at !== null && at !== undefined) return;
			await sleep(1);
		}
		throw new Error(`move ${digest} never became visible on the other peer`);
	};
	// The first round of the room warms its caches (first admissions, first maintenance proofs): not counted.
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
		for (let roll = 0; roll < 4; roll++) {
			bounded = roll < 3;
			for (let round = 0; round < 3; round++) {
				await move("creator", roll > 0 || round > 0);
				await move("writer", roll > 0 || round > 0);
			}
			const before = await calls();
			await creator.lull();
			await sleep(30);
			await creator.seal(epoch);
			await sleep(30);
			await creator.adopt();
			await sleep(30);
			const beforeExport = await calls();
			const exported = await creator.exportOffer();
			const after = await calls();
			if (roll < 2) (counts.creatorRollover ??= []).push(after - before);
			else (observed.creatorRollover ??= []).push(after - before);
			if (roll === 3) (counts.closedRetirementExport ??= []).push(after - beforeExport);
			await sleep(30);
			bounded = true;
			await count("memberRollover", () => recipient.install(exported.offer));
			bounded = roll < 2;
			epoch += 1;
			await sleep(30);
			await deliver("creator", true);
			await deliver("writer", true);
			await sleep(100);
		}
		for (let round = 0; round < 3; round++) {
			await move("creator", true);
			await move("writer", true);
		}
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
