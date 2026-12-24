/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// A Writer's local move made while its unheld recovery-pool turnover preparation runs (issue #71).
//
// The preparation is a background walk sliced into bounded host tasks. A local move registers as foreground work
// inside whatever drain it starts in; when that is the walk's own drain, the ambient slice boundary can no longer
// tell the walk from the move and stops slicing. The walk then ran to its end (already doomed: the move had
// changed what it read) in one host task, and the move, which needs a host turn to finish, waited for all of it.
// So a local move aborts the preparation, as an install does, and it stops at its next boundary.
//
// Shown by count and order, never by a clock. Both share one thread and SQLite answers synchronously, so the SQL
// statements run between a move's start and its completion are the move's own plus the walk's: their excess over
// an undisturbed move is the preparation work the move waited for. Each move starts at a fixed point of the
// preparation (its "detached" event, or a few host turns after it).
// 1. The move waits for a small part of the preparation, not for the rest of it.
// 2. The interrupted preparation is discarded: it never commits, the held step redoes the turnover, both peers
//    converge, nothing is lost, and the next install and the next quiet turnover are unaffected.
// 3. A Writer that interrupts every preparation in a row cannot keep the turnover from finishing.
// 4. Foreground work of another room in this process (a co-located creator is almost always at work) never makes
//    the preparation wait. A preparation that waited for that work at each slice settled its turnover only after
//    the next install, whose own turnover retires less: the Writer's rows were retired an epoch late.
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";
import { beginForegroundWork, readBackgroundLaneCounts } from "../packages/node/src/internal/cooperative-work.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type Role = "creator" | "writer";
type ProofEvent = Readonly<Record<string, unknown>>;

/**
 * The epochs whose turnover is interrupted (the first one prepared outside the held step is epoch 4). `turns`: the
 * host turns between the preparation's start and the move; 0 starts the move in the walk's own drain. `every`: each
 * preparation of the turnover is interrupted, not only its first.
 */
const INTERRUPTED: Readonly<Record<number, Readonly<{ turns: number; every: boolean }>>> = {
	4: { turns: 0, every: false },
	5: { turns: 3, every: false },
	6: { turns: 0, every: true },
};
const LAST_EPOCH = 7;
// The move and the discard may end either way round.
const INTERRUPTION = ["preparing", "move issued", "move finished", "preparation discarded", "held step"];
const interruption = (order: readonly string[]) => [
	...order.slice(0, 2),
	...order.slice(2, 4).sort(),
	...order.slice(4),
];

// Every SQL statement of this process (both peers' stores; the other peer is idle while a move is counted).
let statements = 0;
const restoreStatements = (
	[
		[StatementSync.prototype, "all"],
		[StatementSync.prototype, "get"],
		[StatementSync.prototype, "iterate"],
		[StatementSync.prototype, "run"],
		[DatabaseSync.prototype, "exec"],
	] as const
).map(([prototype, name]) => {
	const original = Object.getOwnPropertyDescriptor(prototype, name);
	if (original === undefined) throw new TypeError(`node:sqlite has no ${name}`);
	Object.defineProperty(prototype, name, {
		...original,
		value: function (this: unknown, ...args: unknown[]): unknown {
			statements++;
			return Reflect.apply(original.value as (...args: unknown[]) => unknown, this, args);
		},
	});
	return () => void Object.defineProperty(prototype, name, original);
});
afterAll(() => {
	for (const restore of restoreStatements) restore();
});

const hostTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

it("finishes a move made during the turnover preparation before that preparation, and discards it", async () => {
	const roles = await openLongRoom({
		app: "grid",
		host: "node",
		recipient: "writer",
		creatorLull: true,
		epochs: 1,
		moves: 1,
	});
	const { creator, recipient } = roles;
	const endpoint = (role: Role): RoleEndpoint => (role === "creator" ? creator : recipient);
	const other = (role: Role): RoleEndpoint => (role === "creator" ? recipient : creator);

	// The Writer's turnover of the epoch it installs next: null before its install (the creator's own lull
	// runs the same preparation under the same epoch number).
	type Turnover = {
		epoch: number;
		order: string[];
		settled: boolean[];
		held: boolean;
		moves: Promise<void>[];
		/** Statements each interrupting move ran or waited for. */
		moveStatements: number[];
		/** Statements from a preparation's start to its held step, by preparation. */
		preparationStatements: number[];
		from: number;
	};
	const turnoverOf = (epoch: number): Turnover => ({
		epoch,
		order: [],
		settled: [],
		held: false,
		moves: [],
		moveStatements: [],
		preparationStatements: [],
		from: 0,
	});
	// What a move costs with no turnover running.
	const quietMoveStatements: number[] = [];
	let watched: Turnover | null = null;
	// The last turnover: another room's foreground work, registered from each preparation's start to its held step.
	let otherRoom: { release(): void; deferred: number } | null = null;
	const deferrals: number[] = [];
	const turnovers: Record<number, Turnover> = {};
	const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
	const previous: unknown = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event: ProofEvent) => {
		if (typeof previous === "function") Reflect.apply(previous, undefined, [event]);
		const turnover = watched;
		if (turnover === null || event.epoch !== turnover.epoch) return;
		const { order } = turnover;
		if (event.kind === "closed-native-preparation-detached" && event.phase === "reconcile") {
			// A held step that redoes a discarded preparation reports the same event.
			if (turnover.held) return;
			order.push("preparing");
			turnover.from = statements;
			if (turnover.epoch === LAST_EPOCH)
				otherRoom = { release: beginForegroundWork(), deferred: readBackgroundLaneCounts().deferred };
			const at = INTERRUPTED[turnover.epoch];
			if (at === undefined || (!at.every && turnover.moves.length !== 0)) return;
			const move = async (): Promise<void> => {
				for (let turn = 0; turn < at.turns; turn++) await hostTurn();
				order.push("move issued");
				const from = statements;
				await endpoint("writer").issue(turnover.epoch, ordinals.writer++);
				turnover.moveStatements.push(statements - from);
				order.push("move finished");
			};
			turnover.moves.push(move());
		} else if (event.kind === "recovery-pool-lull-speculative-prepare-declined") order.push("preparation discarded");
		else if (event.kind === "recovery-pool-lull-speculative-commit") order.push("preparation committed");
		else if (event.kind === "recipient-lull-step") {
			turnover.held = event.answer === "start";
			if (!turnover.held) return;
			order.push("held step");
			if (otherRoom !== null) {
				deferrals.push(readBackgroundLaneCounts().deferred - otherRoom.deferred);
				otherRoom.release();
				otherRoom = null;
			}
			turnover.preparationStatements.push(statements - turnover.from);
		} else if (event.kind === "recipient-lull-turnover-settle") turnover.settled.push(event.settled === true);
	});

	// Hands over every row the other peer has not accepted, then waits for the newest one: an ordinary move of
	// the current epoch (older control rows are never accepted as moves).
	const deliver = async (from: Role, wait = true): Promise<void> => {
		const rows = await endpoint(from).published(null);
		const accepted = (await other(from).acceptedAt?.(rows.map((row) => row.digest))) ?? [];
		const missing = rows.filter((_row, index) => accepted[index] == null);
		if (missing.length !== 0) await other(from).inject(missing);
		const last = rows.at(-1);
		const until = performance.now() + 60_000;
		while (wait && last !== undefined && !(await other(from).acceptance([last.digest]))[0]) {
			if (performance.now() > until) throw new Error(`a move of the ${from} never reached the other peer`);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const exchange = async (epoch: number): Promise<void> => {
		for (const role of ["creator", "writer"] as const) {
			const from = statements;
			await endpoint(role).issue(epoch, ordinals[role]++);
			if (role === "writer") quietMoveStatements.push(statements - from);
			await deliver(role);
		}
	};

	const states: Record<number, { same: boolean; missing: number }> = {};
	try {
		for (let epoch = 0; ; epoch++) {
			await exchange(epoch);
			await recipient.lull();
			if (epoch > 0) {
				states[epoch] = {
					same: (await creator.state()) === (await recipient.state()),
					missing: (await recipient.settlementAudit()).missing.length,
				};
			}
			if (epoch === LAST_EPOCH) break;
			await creator.lull();
			await creator.seal(epoch);
			await creator.adopt();
			const { offer } = await creator.exportOffer();
			await creator.lull();
			const turnover = turnoverOf(epoch + 1);
			turnovers[epoch + 1] = turnover;
			watched = turnover;
			await recipient.install(offer);
			// The install schedules this turnover; joining it here keeps the ordinary moves out of it.
			await recipient.lull();
			await Promise.all(turnover.moves);
			await deliver("creator", false);
			await deliver("writer", turnover.moves.length !== 0);
		}
	} finally {
		watched = null;
		(otherRoom as { release(): void } | null)?.release();
		if (previous === undefined) Reflect.deleteProperty(globalThis, "__warmProofEvent");
		else Reflect.set(globalThis, "__warmProofEvent", previous);
		await recipient.close();
		await creator.close();
		roles.restore();
	}

	const quiet = turnovers[LAST_EPOCH] ?? turnoverOf(LAST_EPOCH);
	const summary = JSON.stringify({ turnovers, quietMoveStatements, deferrals, states });
	console.info(`WRITER_TURNOVER_SLICES ${summary}`);
	// A quiet turnover commits what it prepared, also after the interrupted ones.
	expect(quiet.order.slice(0, 3), summary).toEqual(["preparing", "held step", "preparation committed"]);
	// None of its slices waited for the other room's work, which was registered all along.
	expect(deferrals.length, summary).toBeGreaterThan(0);
	expect(deferrals, summary).toEqual(deferrals.map(() => 0));
	const wholePreparation = quiet.preparationStatements[0] ?? 0;
	const ownMove = Math.max(...quietMoveStatements);
	expect(wholePreparation, summary).toBeGreaterThan(ownMove);
	for (const [key, { every }] of Object.entries(INTERRUPTED)) {
		const { order, settled, moves, moveStatements } = turnovers[Number(key)] ?? turnoverOf(Number(key));
		expect(moves.length, summary).toBeGreaterThan(0);
		// The move got the thread at the preparation's next boundary. Before the fix it waited for everything the
		// preparation still had to do, about two fifths of a whole one; it now waits for about a twentieth.
		for (const count of moveStatements)
			expect(count - ownMove, `epoch ${key}: ${summary}`).toBeLessThan(wholePreparation / 4);
		// The preparation stopped unfinished and was discarded before the held step: only the held step ran that pass.
		for (let index = 0; index < moves.length; index++)
			expect(interruption(order.slice(index * 5, index * 5 + 5)), `epoch ${key}: ${summary}`).toEqual(INTERRUPTION);
		if (every) expect(order, summary).not.toContain("preparation committed");
		// The turnover finished all the same, even with every preparation interrupted.
		expect(settled.at(-1), `epoch ${key}: ${summary}`).toBe(true);
	}
	// Both peers hold the same state in every epoch, and no settlement entry lost its source row.
	expect(Object.values(states), summary).toEqual(Object.values(states).map(() => ({ same: true, missing: 0 })));
}, 300_000);
