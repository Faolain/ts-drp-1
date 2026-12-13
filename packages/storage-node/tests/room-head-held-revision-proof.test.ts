// Delta program Q5 (formal/held-exclusion-currency.qnt, store reads): the room floor (room-head) store. A creator quote
// holds the floor's native read reservation and reads its retirement image again at every custody check: 19 revision
// statements per room move, each answering "unchanged" from the floor's revision memo. While the reservation's BEGIN
// IMMEDIATE is open no connection can commit to the floor file, so the revision read once inside the hold answers
// the rest of the hold. A new hold proves again and sees a commit between holds; reads outside a hold are unchanged;
// TS_DRP_DEBUG_QUOTE_STATE=1 reads the revision every time.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { createNodeRoomHeadAuthority, type NodeRoomHeadAuthority } from "../src/room-head.js";

const scope = { objectId: "held-room-head", pinnedGenesisAnchorDigest: "0".repeat(64) };
const head = { objectId: scope.objectId, epoch: 0, currentAnchorDigest: scope.pinnedGenesisAnchorDigest };
const directories: string[] = [],
	owners: NodeRoomHeadAuthority[] = [];
afterEach(async () => {
	for (const owner of owners.splice(0)) await owner.close();
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function created(): Promise<{ file: string; owner: NodeRoomHeadAuthority }> {
	const dir = await mkdtemp(join(tmpdir(), "ts-drp-held-floor-"));
	directories.push(dir);
	const file = join(dir, "head.sqlite");
	const owner = createNodeRoomHeadAuthority({ filename: file, initialization: { kind: "create" } });
	owners.push(owner);
	const result = await owner.create({ scope, stable: head });
	if (!result.ok) throw new Error("create failed");
	return { file, owner };
}

type Method = "all" | "get" | "iterate" | "run";
const METHODS: readonly Method[] = ["all", "get", "iterate", "run"];

/**
 * Counts executions of the connection revision statement (the one statement that reads pragma_data_version).
 * @returns The count so far and the restore.
 */
function revisionCounter(): { count(): number; stop(): void } {
	const prototype = StatementSync.prototype as unknown as Record<Method, (...args: unknown[]) => unknown>;
	const originals = new Map<Method, (...args: unknown[]) => unknown>(METHODS.map((name) => [name, prototype[name]]));
	let executed = 0;
	for (const [name, original] of originals) {
		prototype[name] = function (this: StatementSync, ...args: unknown[]): unknown {
			if (this.sourceSQL.includes("pragma_data_version")) executed++;
			return Reflect.apply(original, this, args);
		};
	}
	return {
		count: (): number => executed,
		stop(): void {
			for (const [name, original] of originals) prototype[name] = original;
		},
	};
}

async function withDebug<T>(run: () => Promise<T>): Promise<T> {
	const prior = process.env.TS_DRP_DEBUG_QUOTE_STATE;
	process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
	try {
		return await run();
	} finally {
		if (prior === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
		else process.env.TS_DRP_DEBUG_QUOTE_STATE = prior;
	}
}

const debugRun = process.env.TS_DRP_DEBUG_QUOTE_STATE === "1";
const countBased = debugRun ? it.skip : it;

countBased("retirement image reads inside one hold read the floor revision once (count-based)", async () => {
	const { owner } = await created();
	const expected = await owner.readRetirementImage({ scope });
	const perHold: number[] = [];
	for (let index = 0; index < 3; index++) {
		const hold = await owner.acquireNativeReadReservation({ scope });
		const revisions = revisionCounter();
		try {
			for (let read = 0; read < 8; read++) expect(await owner.readRetirementImage({ scope })).toEqual(expected);
		} finally {
			revisions.stop();
			await hold.release();
		}
		perHold.push(revisions.count());
	}
	console.info("FLOOR_HELD_REVISION_STATEMENTS", JSON.stringify(perHold));
	expect(perHold).toEqual([1, 1, 1]);
});

it("each hold proves again: a commit between holds is read by the next hold", async () => {
	const { owner } = await created();
	const first = await owner.acquireNativeReadReservation({ scope });
	let before: unknown;
	try {
		before = await owner.readRetirementImage({ scope });
		expect(await owner.readRetirementImage({ scope })).toEqual(before);
	} finally {
		await first.release();
	}
	const state = await owner.read({ scope });
	if (!state.ok || state.state === null) throw new Error("read failed");
	const begun = await owner.begin({
		scope,
		expected: state.state,
		next: { ...head, epoch: 1, currentAnchorDigest: "1".repeat(64) },
	});
	expect(begun).toMatchObject({ ok: true });
	const second = await owner.acquireNativeReadReservation({ scope });
	try {
		const after = await owner.readRetirementImage({ scope });
		expect(after).not.toEqual(before);
	} finally {
		await second.release();
	}
});

it("no other connection can commit to the floor file while the hold is open", async () => {
	const { file, owner } = await created();
	const hold = await owner.acquireNativeReadReservation({ scope });
	const raw = new DatabaseSync(file);
	try {
		raw.exec("PRAGMA busy_timeout=1");
		expect(() => raw.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/iu);
	} finally {
		raw.close();
		await hold.release();
	}
});

it("with TS_DRP_DEBUG_QUOTE_STATE=1 every read inside the hold reads the revision", async () => {
	const { owner } = await created();
	await owner.readRetirementImage({ scope });
	const hold = await owner.acquireNativeReadReservation({ scope });
	const revisions = revisionCounter();
	try {
		await withDebug(async () => {
			for (let read = 0; read < 4; read++) await owner.readRetirementImage({ scope });
		});
	} finally {
		revisions.stop();
		await hold.release();
	}
	expect(revisions.count()).toBeGreaterThanOrEqual(4);
});
