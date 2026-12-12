/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native probe inference. */
// Part 7 of the creator close crash suite (tests/fixtures/creator-close-crash-recovery/native.ts): in-process
// failure cases 2-3 and the clean-reopen guards.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, it } from "vitest";

import { closeChatSharesRooms, required } from "./fixtures/chat-membership-shares/room.js";
import {
	closeScopes,
	deliver,
	epochOf,
	fixture,
	IN_PROCESS,
	INNER,
	message,
	offerCreatorWork,
	offerThenAutoRetry,
	PERSISTENT_WINDOW_MS,
	RETRYABLE_REFUSAL,
	texts,
	warmRoom,
} from "./fixtures/creator-close-crash-recovery/native.js";
import {
	enableDurableHostTestControls,
	gateDurableWorkerRuns,
	takeDurableWorkerRun,
} from "../packages/storage-node/src/test-instrumentation.js";

// Durability E (row 277): the creator's live journal runs in the durable worker (row 200), so its writes (the
// closed membership record is the first write after the retained commit) never reach this file's node:sqlite
// patches. The worker's run gate pauses each of its statement runs until this thread's hook decided it, in true
// order with this thread's own statements, so "the first native write" is the same write whichever thread runs it.
// Model: packages/storage-node/formal/durable-close-retry.qnt.
if (!INNER) enableDurableHostTestControls();

it.skipIf(INNER).each(IN_PROCESS.slice(2))(
	"an in-process failure right after the creator's close-scope-retained commit (after %i warm seals, %s) admits no work into that epoch and the session retries the close itself",
	async (warm, failure) => {
		const directory = mkdtempSync(join(tmpdir(), `creator-close-failure-w${warm}-`));
		const prepare = DatabaseSync.prototype.prepare,
			run = StatementSync.prototype.run,
			exec = DatabaseSync.prototype.exec;
		const statements = new WeakMap<StatementSync, { database: DatabaseSync; sql: string }>();
		const written = new WeakSet<DatabaseSync>();
		const injection = {
			armed: false,
			retainedCommitted: false,
			failing: true,
			failedWrite: undefined as string | undefined,
			failedSql: undefined as string | undefined,
			failures: [] as number[],
		};
		DatabaseSync.prototype.prepare = function (sql: string) {
			const statement = prepare.call(this, sql);
			statements.set(statement, { database: this, sql });
			return statement;
		};
		// One native statement run, on this thread or (through the run gate) on the durable worker.
		const inject = (location: string | null, sql: string): void => {
			const first =
				injection.failedSql === undefined &&
				injection.retainedCommitted &&
				/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
			const again = failure === "persistent" && injection.failing && sql === injection.failedSql;
			if (first || again) {
				injection.failedSql ??= sql;
				injection.failedWrite ??= `${location ?? ""}: ${sql.slice(0, 96)}`;
				injection.failures.push(performance.now());
				throw new Error("SQLITE_IOERR: injected in-process close failure");
			}
		};
		gateDurableWorkerRuns((statement) => inject(statement.location, statement.sql));
		StatementSync.prototype.run = function (...args: unknown[]) {
			takeDurableWorkerRun();
			const source = statements.get(this);
			if (source !== undefined) inject(source.database.location(), source.sql);
			const result = Reflect.apply(run, this, args) as ReturnType<typeof run>;
			if (
				injection.armed &&
				source !== undefined &&
				source.sql.startsWith("UPDATE snapshot_scopes_v2 SET retention='recovery'")
			)
				written.add(source.database);
			return result;
		};
		DatabaseSync.prototype.exec = function (sql: string) {
			const result = exec.call(this, sql);
			if (sql === "ROLLBACK") written.delete(this);
			if ((sql === "COMMIT" || sql.endsWith("COMMIT")) && written.has(this)) {
				written.delete(this);
				injection.armed = false;
				injection.retainedCommitted = true;
			}
			return result;
		};
		const keep = process.env.CREATOR_CLOSE_CRASH_KEEP === "1";
		try {
			const f = await fixture(directory);
			const creator = await f.open(0),
				member = await f.open(1);
			const warmed = await warmRoom(f, creator, member, warm);
			let delivered = warmed.delivered;
			await creator.room.issue(message("creator-fatal"));
			await member.room.issue(message("member-fatal"));
			delivered = await deliver(f, creator, delivered);
			const accepted = [...warmed.accepted, "creator-fatal", "member-fatal"];
			const epochBefore = epochOf(creator);
			injection.armed = true;
			const failed = await creator.room.sealEpoch().then(
				(result) => ({ settled: "resolved" as const, result }),
				(error: unknown) => ({ settled: "rejected" as const, reason: String(error) })
			);
			injection.armed = false;
			expect(injection.failedWrite, JSON.stringify(failed)).toBeDefined();
			expect(failed.settled === "rejected" || !failed.result.ok, JSON.stringify(failed)).toBe(true);
			const scopesAtFailure = closeScopes(directory, epochBefore);
			const creatorOffer = offerCreatorWork(creator);
			let backoff: Record<string, unknown> | undefined;
			if (failure === "persistent") {
				// The session keeps retrying on its own while the write keeps failing.
				const first = await creatorOffer;
				expect(first.accepted).toBe(false);
				const refusals: string[] = [];
				const windowStart = required(injection.failures[0]);
				while (performance.now() - windowStart < PERSISTENT_WINDOW_MS) {
					await new Promise((resolve) => setTimeout(resolve, 2_000));
					expect(epochOf(creator)).toBe(epochBefore);
					const later = await offerCreatorWork(creator);
					expect(later.accepted, "a failing retry admitted work into the interrupted epoch").toBe(false);
					if (!later.accepted) {
						expect(later.closePending).toBe(true);
						refusals.push(later.reason);
					}
				}
				for (const reason of refusals) expect(reason).toMatch(RETRYABLE_REFUSAL);
				expect(texts(creator)).not.toContain("creator-offered");
				const gaps = injection.failures
					.slice(1)
					.map((at, index) => Math.round(at - required(injection.failures[index])));
				backoff = { failures: injection.failures.length, gaps, refusals: refusals.length };
				// It retried on its own, with growing gaps and a bounded count.
				expect(injection.failures.length, JSON.stringify(backoff)).toBeGreaterThanOrEqual(3);
				expect(injection.failures.length, JSON.stringify(backoff)).toBeLessThanOrEqual(10);
				for (let index = 1; index < gaps.length; index++)
					expect(required(gaps[index]), JSON.stringify(backoff)).toBeGreaterThan(required(gaps[index - 1]));
				expect(closeScopes(directory, epochBefore)).toEqual(scopesAtFailure);
				injection.failing = false;
			}
			const offeredRun = await offerThenAutoRetry(
				f,
				creator,
				member,
				directory,
				epochBefore,
				delivered,
				scopesAtFailure,
				failure === "persistent" ? Promise.resolve(await creatorOffer) : creatorOffer
			);
			delivered = offeredRun.delivered;
			const adopted = epochOf(creator);
			expect(adopted).toBe(epochBefore + 1);
			expect((await creator.room.sealEpoch()).ok).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			await f.install(member);
			await creator.room.issue(message("creator-after"));
			await member.room.issue(message("member-after"));
			await deliver(f, creator, delivered);
			const all = [...accepted, "creator-offered", "member-offered", "creator-after", "member-after"];
			expect((await creator.room.sealEpoch()).ok).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			await f.install(member);
			expect(texts(creator)).toEqual(expect.arrayContaining(all));
			expect(texts(member)).toEqual(expect.arrayContaining(all));
			console.info(
				`CREATOR_CLOSE_FAILURE ${JSON.stringify({ warm, failure, failedWrite: injection.failedWrite, failed, epochBefore, adopted, finalEpoch: epochOf(creator), ...(backoff === undefined ? {} : { backoff }), ...offeredRun.outcome })}`
			);
		} finally {
			gateDurableWorkerRuns(undefined);
			DatabaseSync.prototype.prepare = prepare;
			StatementSync.prototype.run = run;
			DatabaseSync.prototype.exec = exec;
			expect(await closeChatSharesRooms()).toEqual([]);
			if (keep) console.info(`CREATOR_CLOSE_FAILURE_DIRECTORY ${directory}`);
			else rmSync(directory, { recursive: true, force: true });
		}
	},
	900_000
);

// False-positive guard: a clean durable reopen (no interrupted close; after
// normal adoptions at steady state, or at genesis) never sets the
// interrupted-close gate: the reopened creator issues and admits at once.
it.skipIf(INNER).each([0, 3, 5] as const)(
	"a clean durable reopen after %i warm seals does not hold the creator's ordinary work",
	async (warm) => {
		const directory = mkdtempSync(join(tmpdir(), `creator-clean-reopen-w${warm}-`));
		const keep = process.env.CREATOR_CLOSE_CRASH_KEEP === "1";
		try {
			const f = await fixture(directory);
			let creator = await f.open(0),
				member = await f.open(1);
			const warmed = await warmRoom(f, creator, member, warm);
			const epoch = epochOf(creator);
			// No close is in flight: no scope at or above the current epoch.
			expect(closeScopes(directory, epoch)).toEqual([]);
			await f.stop(member);
			await f.stop(creator);
			creator = await f.open(0, { reopen: true });
			member = await f.open(1, { reopen: true, promote: true });
			expect(epochOf(creator)).toBe(epoch);
			// Immediately, before any close: the creator's own work and a member's append.
			await creator.room.issue(message("creator-after-reopen"));
			await member.room.issue(message("member-after-reopen"));
			const delivered = await deliver(f, creator, warmed.delivered);
			const all = [...warmed.accepted, "creator-after-reopen", "member-after-reopen"];
			expect(texts(creator)).toEqual(expect.arrayContaining(all));
			expect((await creator.room.sealEpoch()).ok).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			await f.install(member);
			expect(epochOf(creator)).toBe(epoch + 1);
			expect(texts(member)).toEqual(expect.arrayContaining(all));
			console.info(`CREATOR_CLEAN_REOPEN ${JSON.stringify({ warm, epoch, delivered, finalEpoch: epochOf(creator) })}`);
		} finally {
			expect(await closeChatSharesRooms()).toEqual([]);
			if (keep) console.info(`CREATOR_CLEAN_REOPEN_DIRECTORY ${directory}`);
			else rmSync(directory, { recursive: true, force: true });
		}
	},
	900_000
);
