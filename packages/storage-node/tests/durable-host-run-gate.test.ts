import { encodeCanonical } from "@ts-drp/canonical";
import { encodeJournalRetirementControl } from "@ts-drp/live-journal";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, describe, expect, test } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { createNodeDurableLiveJournalStore } from "../src/live-journal.js";
import {
	enableDurableHostTestControls,
	gateDurableWorkerRuns,
	takeDurableWorkerRun,
} from "../src/test-instrumentation.js";
import { createNodeV3RoomStorageHost } from "../src/v3-room-host.js";

// Durability E, decision row 277. A test that injects a storage failure by patching node:sqlite on the JS thread
// (StatementSync.prototype.run) no longer sees the live journal's statements: since row 200 they run in the durable
// worker. creator-close-crash-recovery-native's in-process close failure meant to fail the journal's closed
// membership write; its hook missed it and failed the seal actor's evidence write instead, which turns the actor
// terminal (AMBIGUOUS_OUTCOME), so the session's own retry never reached a write again. The worker's run gate
// (gateDurableWorkerRuns) pauses each worker statement run until the JS thread's gate decided it, so the same hook
// sees the writes of both threads in their true order and its throw fails exactly that worker statement.
// Model: packages/storage-node/formal/durable-close-retry.qnt (faultOnTarget, noDeadAttempt; jsOnly and posted
// violate).

enableDurableHostTestControls();

type Journal = ReturnType<typeof createNodeDurableLiveJournalStore>;
type Store = Journal & Required<Pick<Journal, "readRetirementImage" | "recordClosedMembership">>;

const directories: string[] = [];
afterAll(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});
const material = anchorMaterial(0);
const selector = { objectId: material.scope.objectId };
function must<R extends Readonly<{ ok: boolean }>>(
	result: R
): R extends Readonly<{ ok: true; value: infer V }> ? V : Extract<R, { ok: true }> {
	if (!result.ok) throw new Error(`fixture refused: ${JSON.stringify(result)}`);
	return ("value" in result ? result.value : result) as never;
}
function journalFile(root: string, name: string): string {
	const digest = createHash("sha256")
		.update(JSON.stringify(["journal", name]))
		.digest("hex");
	return join(root, `${digest}.sqlite.drp-live-journal-v1.sqlite`);
}
const MEMBERSHIP_WRITE = /^\s*UPDATE scopes SET closed_membership_bytes/u;

type Seen = { thread: "js" | "worker"; location: string | null; sql: string };
type Hook = Readonly<{ seen: Seen[]; restore(): void }>;

// The shape of the crash test's hook: a node:sqlite run patch on this thread that fails matching writes.
function installHook(fail: () => boolean): Hook {
	const prepare = DatabaseSync.prototype.prepare,
		run = StatementSync.prototype.run;
	const statements = new WeakMap<StatementSync, Readonly<{ database: DatabaseSync; sql: string }>>();
	const seen: Seen[] = [];
	const decide = (thread: "js" | "worker", location: string | null, sql: string): void => {
		seen.push({ thread, location, sql });
		if (MEMBERSHIP_WRITE.test(sql) && fail()) throw new Error("SQLITE_IOERR: injected row 277 failure");
	};
	DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string): StatementSync {
		const statement = prepare.call(this, sql);
		statements.set(statement, { database: this, sql });
		return statement;
	};
	StatementSync.prototype.run = function (this: StatementSync, ...args: unknown[]) {
		// A worker run paused at the gate was posted before this statement: decide it first.
		takeDurableWorkerRun();
		const source = statements.get(this);
		if (source !== undefined)
			decide("js", (source.database as unknown as { location(): string | null }).location(), source.sql);
		return Reflect.apply(run, this, args) as ReturnType<typeof run>;
	} as typeof StatementSync.prototype.run;
	gateDurableWorkerRuns((statement) => decide("worker", statement.location, statement.sql));
	return {
		seen,
		restore: (): void => {
			gateDurableWorkerRuns(undefined);
			DatabaseSync.prototype.prepare = prepare;
			StatementSync.prototype.run = run;
		},
	};
}

async function recordAtImage(store: Store, round: number): ReturnType<Store["recordClosedMembership"]> {
	const image = must(await store.readRetirementImage(selector));
	return store.recordClosedMembership({
		scope: material.scope,
		exactCanonicalMembershipBytes: encodeCanonical({ kind: "row-277-test", round }),
		expectedNativeImage: {
			imageDigest: image.image.imageDigest,
			controlBytes: image.control === null ? null : encodeJournalRetirementControl(image.control),
		},
	});
}

describe("row 277: a node:sqlite run hook on the JS thread reaches the durable worker's statements", () => {
	test("RED: the hook fails exactly the worker's write it saw; the store answers as the inline store", async () => {
		// SQLite reports a file by its real path, and macOS's temporary directory is behind a symlink.
		const root = await realpath(await mkdtemp(join(tmpdir(), "ts-drp-durable-run-gate-")));
		directories.push(root);
		let failing = true;
		const hook = installHook(() => failing);
		try {
			const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
			const host = createNodeV3RoomStorageHost({ directory: root, initialization: () => "create" });
			const remote = (await host.openJournal("room")) as Store;
			const outcomes: unknown[][] = [];
			for (const store of [inline, remote]) {
				must(await store.installGenesis(material.install));
				const outcome: unknown[] = [];
				failing = true;
				// "persistent": the same write fails on every attempt while failing.
				outcome.push(await recordAtImage(store, 0));
				outcome.push(await recordAtImage(store, 0));
				failing = false;
				outcome.push(await recordAtImage(store, 0));
				outcome.push(must(await store.readRetirementImage(selector)).image.imageDigest);
				outcomes.push(outcome);
			}
			const [inlineOutcome, remoteOutcome] = outcomes as [unknown[], unknown[]];
			const failedWrites = hook.seen.filter((entry) => MEMBERSHIP_WRITE.test(entry.sql));
			// Each store's two failed attempts and its successful one, on the thread that ran it.
			expect(failedWrites.map((entry) => entry.thread)).toEqual(["js", "js", "js", "worker", "worker", "worker"]);
			expect(failedWrites.slice(3).every((entry) => entry.location === journalFile(root, "room"))).toBe(true);
			expect((remoteOutcome[0] as { ok: boolean }).ok).toBe(false);
			expect((remoteOutcome[2] as { ok: boolean }).ok).toBe(true);
			expect(remoteOutcome).toEqual(inlineOutcome);
			await inline.close();
			await remote.close();
		} finally {
			hook.restore();
		}
	});
});
