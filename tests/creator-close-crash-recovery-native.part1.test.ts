/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native probe inference. */
// Part 1 of the creator close crash suite (tests/fixtures/creator-close-crash-recovery/native.ts): the inner
// process every SIGKILL case forks, and SIGKILL cases 0-6.
import { decodeCanonical } from "@ts-drp/canonical";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { closeChatSharesRooms, required } from "./fixtures/chat-membership-shares/room.js";
import {
	awaitAutoRetry,
	CASES,
	closeScopes,
	deliver,
	type Edge,
	epochOf,
	fixture,
	INNER,
	INNER_TEST_FILE,
	message,
	offerCreatorWork,
	offerThenAutoRetry,
	texts,
	WARM_SEALS,
	warmRoom,
} from "./fixtures/creator-close-crash-recovery/native.js";

it.runIf(INNER)(
	"a creator survives process death inside its own epoch close",
	async () => {
		const directory = required(process.env.CREATOR_CLOSE_CRASH_DIRECTORY);
		const edge = required(process.env.CREATOR_CLOSE_CRASH_EDGE) as Edge;
		const mode = required(process.env.CREATOR_CLOSE_CRASH_MODE);
		const offer = process.env.CREATOR_CLOSE_CRASH_OFFER === "1";
		const reportFile = join(directory, "death.json"),
			setupFile = join(directory, "setup.json");
		const prepare = DatabaseSync.prototype.prepare,
			run = StatementSync.prototype.run,
			exec = DatabaseSync.prototype.exec;
		const statements = new WeakMap<StatementSync, { database: DatabaseSync; sql: string }>();
		const written = new WeakSet<DatabaseSync>();
		// Armed only around the creator's fatal close (and its adoption): no other owner writes then.
		const armed = { value: false, stage: "", hits: 0 };
		const floorFile = "/peer-0-external-floor.sqlite";
		if (mode === "mutate") {
			DatabaseSync.prototype.prepare = function (sql: string) {
				const statement = prepare.call(this, sql);
				statements.set(statement, { database: this, sql });
				return statement;
			};
			StatementSync.prototype.run = function (...args: unknown[]) {
				const result = Reflect.apply(run, this, args) as ReturnType<typeof run>,
					source = statements.get(this);
				if (armed.value && source !== undefined) {
					if (
						edge === "close-scope-open" &&
						armed.stage === "seal" &&
						source.sql.startsWith("INSERT INTO snapshot_scopes_v2")
					)
						written.add(source.database);
					if (
						edge.startsWith("seal-") &&
						source.sql.startsWith("INSERT INTO signing_rows") &&
						args[0] === "sealEvidence" &&
						args[4] instanceof Uint8Array &&
						(decodeCanonical(args[4]) as { phase?: string }).phase === edge.slice("seal-".length)
					)
						written.add(source.database);
					if (
						edge === "close-scope-retained" &&
						armed.stage === "seal" &&
						source.sql.startsWith("UPDATE snapshot_scopes_v2 SET retention='recovery'")
					)
						written.add(source.database);
					const head = source.sql.startsWith("INSERT INTO objects(object_id, head_record) VALUES (?, ?)");
					if (
						(edge === "close-head" && armed.stage === "seal" && head) ||
						(edge === "adoption-head" && armed.stage === "adopt" && head)
					)
						written.add(source.database);
					if (
						edge.startsWith("adoption-floor") &&
						armed.stage === "adopt" &&
						source.database.location()?.endsWith(floorFile) === true
					)
						written.add(source.database);
				}
				return result;
			};
			DatabaseSync.prototype.exec = function (sql: string) {
				const result = exec.call(this, sql);
				if (sql === "ROLLBACK") {
					written.delete(this);
				}
				if (sql === "COMMIT" || sql.endsWith("COMMIT")) {
					const hit = written.has(this);
					written.delete(this);
					if (hit && ++armed.hits === (edge === "adoption-floor-stable" ? 2 : 1)) {
						writeFileSync(
							reportFile,
							JSON.stringify({ edge, pid: process.pid, signal: "SIGKILL", stage: armed.stage, file: this.location() })
						);
						process.kill(process.pid, "SIGKILL");
						throw Error("SIGKILL_DID_NOT_TERMINATE");
					}
				}
				return result;
			};
		}
		try {
			if (mode === "mutate") {
				const f = await fixture(directory);
				const creator = await f.open(0),
					member = await f.open(1);
				const warmed = await warmRoom(f, creator, member, WARM_SEALS);
				const accepted = warmed.accepted;
				let delivered = warmed.delivered;
				// Work admitted into the epoch the creator dies closing.
				await creator.room.issue(message("creator-fatal"));
				accepted.push("creator-fatal");
				await member.room.issue(message("member-fatal"));
				delivered = await deliver(f, creator, delivered);
				accepted.push("member-fatal");
				expect(texts(creator)).toEqual(expect.arrayContaining(accepted));
				const epochBefore = epochOf(creator);
				writeFileSync(setupFile, JSON.stringify({ selectors: f.localSelectors, accepted, delivered, epochBefore }));
				armed.value = true;
				armed.stage = "seal";
				const sealed = await creator.room.sealEpoch();
				expect(sealed.ok).toBe(true);
				armed.stage = "adopt";
				await creator.room.adoptCreatorSuccessor();
				armed.value = false;
				throw Error(`NATIVE_COMMITTED_EDGE_NOT_REACHED:${edge}`);
			}
			const death = JSON.parse(readFileSync(reportFile, "utf8")) as Record<string, unknown>;
			const setup = JSON.parse(readFileSync(setupFile, "utf8")) as {
				selectors: Record<number, { slot: number; incarnation: number }>;
				accepted: string[];
				delivered: number | null;
				epochBefore: number;
			};
			// The interrupted close's own scope as the death left it (read before any reopen).
			const scopesAtDeath = closeScopes(directory, setup.epochBefore);
			const f = await fixture(directory, setup.selectors);
			const creator = await f.open(0, { reopen: true });
			// Read at once: the session's own retry may advance the epoch from here on.
			const reopenedEpoch = epochOf(creator);
			// The creator's own new work, offered as soon as it has reopened.
			const creatorOffer = offer ? offerCreatorWork(creator) : undefined;
			const member = await f.open(1, { reopen: true, promote: true });
			// Its own close scope on disk at the reopened epoch: the close was interrupted
			// and the session retries it itself.
			const interrupted = reopenedEpoch === setup.epochBefore && scopesAtDeath.length > 0;
			// Exactly one of: the dead close's epoch adopted, or not sealed.
			expect([setup.epochBefore, setup.epochBefore + 1]).toContain(reopenedEpoch);
			// Nothing the creator accepted is lost across the death.
			expect(texts(creator)).toEqual(expect.arrayContaining(setup.accepted));
			const epochs: number[] = [];
			const offered: string[] = [];
			let offeredOutcome: Record<string, unknown> | undefined;
			let retryMs: number | undefined;
			if (offer) {
				expect(interrupted).toBe(true);
				const offeredRun = await offerThenAutoRetry(
					f,
					creator,
					member,
					directory,
					setup.epochBefore,
					setup.delivered,
					scopesAtDeath,
					required(creatorOffer)
				);
				setup.delivered = offeredRun.delivered;
				epochs.push(required(creator.room.authority()).epoch);
				offered.push("creator-offered", "member-offered");
				offeredOutcome = offeredRun.outcome;
			} else if (interrupted) {
				// No harness sealEpoch: the session completes its interrupted close itself.
				retryMs = await awaitAutoRetry(creator, setup.epochBefore);
				expect(closeScopes(directory, setup.epochBefore)).toEqual(scopesAtDeath);
				await f.install(member);
				epochs.push(required(creator.room.authority()).epoch);
			}
			for (let seal = epochs.length; seal < 2; seal++) {
				expect((await creator.room.sealEpoch()).ok).toBe(true);
				await creator.room.adoptCreatorSuccessor();
				await f.install(member);
				epochs.push(required(creator.room.authority()).epoch);
			}
			expect(required(epochs[0])).toBe(reopenedEpoch + 1);
			// A fresh issue is accepted by the creator (its own and a member's).
			await creator.room.issue(message("creator-after"));
			await member.room.issue(message("member-after"));
			await deliver(f, creator, setup.delivered);
			const all = [...setup.accepted, ...offered, "creator-after", "member-after"];
			expect(texts(creator)).toEqual(expect.arrayContaining(all));
			expect((await creator.room.sealEpoch()).ok).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			await f.install(member);
			expect(texts(creator)).toEqual(expect.arrayContaining(all));
			expect(texts(member)).toEqual(expect.arrayContaining(all));
			writeFileSync(
				join(directory, "recovered.json"),
				JSON.stringify({
					edge,
					death,
					offer,
					...(offeredOutcome === undefined ? {} : { offeredOutcome }),
					epochBefore: setup.epochBefore,
					reopenedEpoch,
					interrupted,
					...(retryMs === undefined ? {} : { retryMs }),
					epochs,
					finalEpoch: required(creator.room.authority()).epoch,
				})
			);
		} finally {
			DatabaseSync.prototype.prepare = prepare;
			StatementSync.prototype.run = run;
			DatabaseSync.prototype.exec = exec;
			expect(await closeChatSharesRooms()).toEqual([]);
		}
	},
	600_000
);

it.skipIf(INNER).each(CASES.slice(0, 7))(
	"SIGKILL right after the creator's %s commit (after %i warm seals)%s recovers and the room continues",
	async (edge, warm, offered) => {
		const directory = mkdtempSync(
			join(tmpdir(), `creator-close-crash-${edge}-w${warm}${offered === "" ? "" : "-offer"}-`)
		);
		const file = INNER_TEST_FILE;
		const fork = (mode: "mutate" | "recover") =>
			new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
				// Asynchronous child: a synchronous spawn starves this worker's RPC for minutes.
				const child = spawn("npx", ["vitest", "run", file, "--no-file-parallelism", "--coverage.enabled=false"], {
					cwd: join(fileURLToPath(new URL(".", import.meta.url)), ".."),
					timeout: 900_000,
					env: {
						...process.env,
						RUN_CREATOR_CLOSE_CRASH: "1",
						CREATOR_CLOSE_CRASH_DIRECTORY: directory,
						CREATOR_CLOSE_CRASH_EDGE: edge,
						CREATOR_CLOSE_CRASH_WARM: String(warm),
						CREATOR_CLOSE_CRASH_OFFER: offered === "" ? "0" : "1",
						CREATOR_CLOSE_CRASH_MODE: mode,
					},
				});
				let stdout = "",
					stderr = "";
				child.stdout.on("data", (chunk: Buffer) => {
					stdout += String(chunk);
				});
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += String(chunk);
				});
				child.on("error", reject);
				child.on("close", (status) => resolve({ status, stdout, stderr }));
			});
		const keep = process.env.CREATOR_CLOSE_CRASH_KEEP === "1";
		try {
			const mutate = await fork("mutate");
			expect(existsSync(join(directory, "death.json")), mutate.stdout + mutate.stderr).toBe(true);
			const death = JSON.parse(readFileSync(join(directory, "death.json"), "utf8")) as { signal: string; edge: string };
			expect(death).toMatchObject({ signal: "SIGKILL", edge });
			expect(mutate.status, "the mutate fork died; vitest reports the lost worker").not.toBe(0);
			const recover = await fork("recover");
			if (keep) writeFileSync(join(directory, "recover.log"), recover.stdout + recover.stderr);
			expect(recover.status, recover.stdout + recover.stderr).toBe(0);
			const recovered = JSON.parse(readFileSync(join(directory, "recovered.json"), "utf8")) as Record<string, unknown>;
			expect(recovered).toMatchObject({ edge });
			console.info(`CREATOR_CLOSE_CRASH ${JSON.stringify(recovered)}`);
		} finally {
			if (keep) console.info(`CREATOR_CLOSE_CRASH_DIRECTORY ${edge} ${directory}`);
			else rmSync(directory, { recursive: true, force: true });
		}
	},
	1_900_000
);
