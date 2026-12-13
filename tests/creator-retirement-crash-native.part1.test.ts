/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native probe inference. */
// Part 1 of the creator retirement crash suite (tests/fixtures/creator-retirement-crash/native.ts): the inner
// process every SIGKILL case forks, and SIGKILL edges 0-2.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import {
	creatorBlocks,
	type Death,
	directories,
	EDGES,
	INNER,
	INNER_TEST_FILE,
	installCommitHook,
	MAX_EPOCHS,
	movesOf,
	openPair,
	rollCreator,
	rowValue,
	rowWire,
	waitFor,
	WARM,
} from "./fixtures/creator-retirement-crash/native.js";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";
import { successorWire } from "./fixtures/track-m-apps/long-room-driver.js";

it.runIf(INNER)(
	"the creator dies inside its closed-retirement window",
	async () => {
		const directory = process.env.CREATOR_RETIREMENT_CRASH_DIRECTORY ?? "";
		const edge = Number(process.env.CREATOR_RETIREMENT_CRASH_EDGE ?? "NaN");
		if (directory === "" || !Number.isSafeInteger(edge)) throw Error("CREATOR_RETIREMENT_CRASH_* is not set");
		const restore = await installEnvironment("node", () => undefined);
		const ids: string[] = [];
		const ordinal = { next: 0 };
		let nextMove = 0;
		let creatorEpoch = 0;
		let writerAuthor = "";
		let armed = false;
		let admitted: string[] = [];
		let admittedRows: [string, string][] = [];
		const resolved: string[] = [];
		let inFlight: string | null = null;
		const unhook = installCommitHook(
			edge,
			() => armed,
			(family, preparation) => {
				writeFileSync(
					join(directory, "death.json"),
					JSON.stringify({
						edge,
						family,
						creatorEpoch,
						writerAuthor,
						ids,
						nextMove,
						ordinal: ordinal.next,
						preparation,
						creatorAdmitted: admitted,
						creatorAdmittedRows: admittedRows,
						resolved,
						inFlight,
					} satisfies Death)
				);
				process.kill(process.pid, "SIGKILL");
				throw Error("SIGKILL_DID_NOT_TERMINATE");
			}
		);
		try {
			const { creator, writer } = await openPair(directory, false);
			const wire = successorWire(() => [creator, writer] as const);
			const rows = rowWire(creator, writer);
			const creatorRows = async () =>
				((await creator.acceptedVertices?.()) ?? [])
					.filter((vertex) => vertex.author === writerAuthor)
					.flatMap((vertex) =>
						movesOf(JSON.parse(vertex.operation)).map((id) => [id, vertex.digest] as [string, string])
					);
			for (let n = 0; n < MAX_EPOCHS; n++) {
				if (n === WARM) armed = true;
				creatorEpoch = await rollCreator(creator, rows.toWriter, ordinal);
				await wire.caughtUp(creatorEpoch);
				await rows.toWriter();
				// The id is listed before the issue is called; only a settled issue acknowledges the move.
				const id = `block-1-${nextMove}`;
				ids.push(id);
				inFlight = id;
				await writer.issue(creatorEpoch, nextMove++);
				resolved.push(id);
				inFlight = null;
				await rows.toCreator();
				if (writerAuthor === "") {
					const [firstOwn] = await writer.published(null);
					if (firstOwn !== undefined) writerAuthor = rowValue(firstOwn).author;
				}
				// What the creator admitted so far (its in-memory record does not survive the kill).
				admittedRows = await creatorRows();
				admitted = admittedRows.map(([id]) => id);
			}
			await wire.stop();
			throw Error(`CREATOR_RETIREMENT_EDGE_NOT_REACHED ${JSON.stringify({ edge, creatorEpoch })}`);
		} finally {
			unhook();
			restore();
		}
	},
	900_000
);

(INNER ? it.skip : it).each(EDGES.slice(0, 3))(
	"a creator SIGKILLed at commit %i of an active closed-retirement preparation resumes, keeps closing, and admits every member move once",
	async (edge) => {
		const directory = mkdtempSync(join(tmpdir(), "creator-retirement-crash-"));
		directories.push(directory);
		const child = spawn(
			"npx",
			["vitest", "run", INNER_TEST_FILE, "--no-file-parallelism", "--coverage.enabled=false"],
			{
				env: {
					...process.env,
					RUN_CREATOR_RETIREMENT_CRASH: "1",
					CREATOR_RETIREMENT_CRASH_DIRECTORY: directory,
					CREATOR_RETIREMENT_CRASH_EDGE: String(edge),
				},
				stdio: ["ignore", "pipe", "pipe"],
			}
		);
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
		await new Promise<void>((resolve) => child.on("exit", () => resolve()));
		const deathFile = join(directory, "death.json");
		if (!existsSync(deathFile)) throw new Error(`the creator did not die at edge ${edge}:\n${output.slice(-6000)}`);
		const death = JSON.parse(readFileSync(deathFile, "utf8")) as Death;
		process.stdout.write(`CREATOR_RETIREMENT_DEATH ${JSON.stringify(death)}\n`);
		expect(death.edge).toBe(edge);
		expect(death.writerAuthor).not.toBe("");

		const restore = await installEnvironment("node", () => undefined);
		try {
			const { creator, writer } = await openPair(directory, true);
			// What the creator admitted before the kill, from its DURABLE state (the reopened projection), read
			// before anything reaches it. The child's record (death.creatorAdmitted) is in memory and can be
			// stale: the creator admits received rows asynchronously, so a kill can land after an admission and
			// before the record (box m46: move 2 admitted durably, never in the record). The reopened creator's
			// acceptedVertices lists every admission since the reopen AND the replay of the open epoch's durable
			// rows (diag 2026-12-04: the replayed row was counted twice, once from this state and once listed).
			const durable = await creatorBlocks(creator);
			expect(
				death.creatorAdmitted.filter((id) => !durable.includes(id)),
				"every admission the child recorded before the kill is in the reopened creator's durable state"
			).toEqual([]);
			// Admission identity is the row (its digest), never the move id: one move with two admitted rows is
			// a double. The child's record already shows any double it saw before the kill.
			const rowsByMove = (pairs: readonly (readonly [string, string])[]) => {
				const map = new Map<string, Set<string>>();
				for (const [id, digest] of pairs) map.set(id, (map.get(id) ?? new Set()).add(digest));
				return map;
			};
			expect(
				[...rowsByMove(death.creatorAdmittedRows)].filter(([, digests]) => digests.size > 1).map(([id]) => id),
				"no member move had two admitted rows before the kill"
			).toEqual([]);
			// The writer's durable outbox, read before anything is carried: the rows the member signed.
			const outbox = rowsByMove(
				(await writer.published(null)).flatMap((row) =>
					movesOf(rowValue(row).operation).map((id) => [id, row.digest] as [string, string])
				)
			);
			expect(
				death.resolved.filter((id) => !outbox.has(id)),
				"every acknowledged member move has a row in the writer's durable outbox"
			).toEqual([]);
			// The reopen replays the open epoch's durable journal: those rows are listed again with their
			// original digests (packages/node/src/v3-room.ts startup commit -> onAcceptedVertex). They are the
			// same admissions as the durable state's, not new ones.
			const writerRows = async () =>
				((await creator.acceptedVertices?.()) ?? [])
					.filter((vertex) => vertex.author === death.writerAuthor)
					.flatMap((vertex) =>
						movesOf(JSON.parse(vertex.operation)).map((id) => [id, vertex.digest] as [string, string])
					);
			const replayed = await writerRows();
			expect(
				replayed.filter(([id, digest]) => !durable.includes(id) || outbox.get(id)?.has(digest) !== true),
				"every replayed admission is a durable move's own signed row"
			).toEqual([]);
			const replayedMoves = new Set(replayed.map(([id]) => id));
			// What each move must reach: an acknowledged move and every move issued after the reopen once; the
			// move in flight at the kill once if its row is committed in the writer's outbox, else never.
			const inFlightSigned = death.inFlight !== null && outbox.has(death.inFlight);
			const expected = (id: string) => (id === death.inFlight && !inFlightSigned ? 0 : 1);
			const ids = [...death.ids];
			expect(
				ids.filter((id) => id !== death.inFlight && !death.resolved.includes(id)),
				"every listed pre-kill move is acknowledged or the one in flight"
			).toEqual([]);
			process.stdout.write(
				`CREATOR_RETIREMENT_REOPEN ${JSON.stringify({ edge, durable: ids.filter((id) => durable.includes(id)), replayed: [...replayedMoves], recorded: death.creatorAdmitted, resolved: death.resolved, inFlight: death.inFlight, inFlightSigned })}\n`
			);
			// Admissions per move: once from the durable state when no replayed row carries it (an epoch closed
			// before the kill), plus every distinct row admitted since the reopen (replays included).
			const counts = async () => {
				const listed = rowsByMove(await writerRows());
				return ids.map((id) => (durable.includes(id) && !replayedMoves.has(id) ? 1 : 0) + (listed.get(id)?.size ?? 0));
			};
			const wire = successorWire(() => [creator, writer] as const);
			const rows = rowWire(creator, writer);
			const ordinal = { next: death.ordinal + 1_000 };
			let nextMove = death.nextMove + 1_000;
			try {
				let epoch = (await creator.rollover?.())?.epoch ?? 0;
				const reopenedAt = epoch;
				// The room keeps closing after the reopen; the member follows and its new moves land.
				for (let round = 0; round < 3; round++) {
					epoch = await rollCreator(creator, rows.toWriter, ordinal);
					await wire.caughtUp(epoch, 120_000);
					await rows.toWriter();
					ids.push(`block-1-${nextMove}`);
					await writer.issue(epoch, nextMove++);
					await rows.toCreator();
				}
				expect(epoch, "the reopened creator closes three more epochs").toBeGreaterThanOrEqual(reopenedAt + 3);
				await waitFor(
					"the creator admits every member move after its restart",
					async () => {
						epoch = await rollCreator(creator, rows.toWriter, ordinal);
						await wire.caughtUp(epoch, 120_000).catch(() => undefined);
						await rows.toWriter();
						await rows.toCreator();
						return { counts: await counts(), creator: epoch, member: await writer.authorityEpoch() };
					},
					(state) => state.counts.every((count, index) => count >= expected(ids[index])),
					300_000
				);
				expect(
					await counts(),
					"each acknowledged member move admitted by the creator once, an unsigned one never"
				).toEqual(ids.map(expected));
				// The durable outcome: every expected move is in the creator's state (once: blocks are kept by id),
				// and a move never signed is not.
				const finalBlocks = await creatorBlocks(creator);
				expect(
					ids.map((id) => finalBlocks.filter((block) => block === id).length),
					"each acknowledged member move in the creator's state, an unsigned one absent"
				).toEqual(ids.map(expected));
				expect(await writer.state()).toBe(await creator.state());
			} finally {
				await wire.stop();
			}
		} finally {
			restore();
		}
	},
	1_500_000
);
