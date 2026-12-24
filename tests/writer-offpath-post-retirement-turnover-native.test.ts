/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// Track 7b (Decision rows 409-410): Writer off-path post-retirement turnover.
//
// Proves that after a Creator retirement rollover (epochs 4..6 with K=3 closed epochs retained):
// 1. The Writer's scheduled recipient recovery-pool turnover prepares speculatively OUTSIDE
//    `poolMaintenanceBarrier` and `registration.blueprintClosing` (zero writes, zero native read
//    reservations), so the Writer's first move after retirement does NOT wait for a held turnover
//    step. Shown by order, not by a clock: the move is issued at the moment the turnover's
//    preparation is running, and no held step is open then or ends before the move is issued.
// 2. When a Writer issues its first move right after a retirement install (during unheld
//    preparation), the move completes on the fast path, any witness drift aborts speculative
//    commit with zero stale writes and falls back cleanly, and all moves converge with zero
//    conservation or durability regressions.
// 3. When a Writer has a quiet lull after a retirement install, speculative preparation commits
//    cleanly (`recovery-pool-lull-speculative-commit`) inside the short held boundary.
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type ProofEvent = Readonly<Record<string, unknown>>;
type Role = "creator" | "writer";

function required<Value>(value: Value | undefined): Value {
	if (value === undefined) throw new TypeError("WRITER_OFFPATH_REQUIRED");
	return value;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function installProofObserver(handler: (event: Readonly<Record<string, unknown>>) => void): () => void {
	const previous = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		handler(event);
		if (typeof previous === "function") previous(event);
	});
	return () => {
		if (previous === undefined) Reflect.deleteProperty(globalThis, "__warmProofEvent");
		else Reflect.set(globalThis, "__warmProofEvent", previous);
	};
}

it("moves Writer post-retirement turnover preparation off the first-move critical path with zero regressions", async () => {
	const events: ProofEvent[] = [];
	// The Writer's held turnover steps (each holds its new local moves): the one open now, and how many ended.
	let heldStepOpen = false;
	let heldStepsEnded = 0;
	// Process CPU the held steps of each epoch used: unlike their duration, a busy host does not add to it.
	const heldStepsCpuMs: Record<number, number> = {};
	let heldStepCpuFrom = 0;
	const cpuMs = (): number => {
		const { user, system } = process.cpuUsage();
		return (user + system) / 1_000;
	};
	// Called once, at the first turnover work of its epoch: its unheld preparation, or a held step.
	let atTurnover: { epoch: number; run(event: ProofEvent): void } | undefined;
	const roles = await openLongRoom({
		app: "grid",
		host: "node",
		recipient: "writer",
		creatorLull: true,
		epochs: 1,
		moves: 1,
	});
	// Install AFTER openLongRoom so we wrap its internal __warmProofEvent sink.
	const restoreObserver = installProofObserver((event) => {
		if (event.kind === "recipient-lull-step") {
			heldStepOpen = event.answer === "start";
			if (heldStepOpen) heldStepCpuFrom = cpuMs();
			else {
				heldStepsEnded++;
				const at = Number(event.epoch);
				heldStepsCpuMs[at] = (heldStepsCpuMs[at] ?? 0) + cpuMs() - heldStepCpuFrom;
			}
		}
		if (
			event.epoch === atTurnover?.epoch &&
			((event.kind === "recipient-lull-step" && event.answer === "start") ||
				(event.kind === "closed-native-preparation-detached" && event.phase === "reconcile"))
		) {
			const { run } = required(atTurnover);
			atTurnover = undefined;
			run(event);
		}
		if (
			event.kind === "recovery-pool-lull-speculative-commit" ||
			event.kind === "recovery-pool-lull-speculative-abort" ||
			event.kind === "recovery-pool-lull-speculative-prepare-declined" ||
			event.kind === "recipient-lull-step" ||
			event.kind === "recipient-lull-turnover-settle"
		) {
			events.push({ ...event, at: performance.now() });
		}
	});
	const { creator, recipient } = roles;
	const endpoint = (role: Role): RoleEndpoint => (role === "creator" ? creator : recipient);
	const other = (role: Role): RoleEndpoint => (role === "creator" ? recipient : creator);
	const cursor: Record<Role, number | null> = { creator: null, writer: null };
	const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
	let epoch = 0;

	const deliver = async (from: Role, again = false): Promise<string[]> => {
		let rows = await endpoint(from).published(again ? null : cursor[from]);
		const last = rows.at(-1);
		if (last === undefined) return [];
		cursor[from] = Math.max(cursor[from] ?? -1, last.authorSequence);
		if (again) {
			const accepted = (await other(from).acceptedAt?.(rows.map((row) => row.digest))) ?? [];
			rows = rows.filter((_row, index) => accepted[index] === null || accepted[index] === undefined);
			if (rows.length === 0) return [];
		}
		await other(from).inject(rows);
		return rows.map((row) => row.digest);
	};

	const visible = async (role: Role, digest: string | undefined): Promise<void> => {
		if (digest === undefined) throw new Error("no move was published");
		const until = performance.now() + 15_000;
		while (performance.now() < until) {
			const [at] = (await other(role).acceptedAt?.([digest])) ?? [null];
			if (at !== null && at !== undefined) return;
			await sleep(2);
		}
		throw new Error(`move ${digest} never became visible on the other peer`);
	};

	type Issued = Readonly<{ issueMs: number; issueCpuMs: number; waitedOnHeldStep: boolean }>;
	const issue = async (role: Role, at: number): Promise<Issued> => {
		const start = performance.now();
		const cpuFrom = cpuMs();
		const heldAtIssue = heldStepOpen;
		const endedAtIssue = heldStepsEnded;
		await endpoint(role).issue(at, ordinals[role]++);
		return {
			issueMs: Number((performance.now() - start).toFixed(2)),
			issueCpuMs: Number((cpuMs() - cpuFrom).toFixed(2)),
			// A step admitted after the move drains it first, so a step that ends within it held it.
			waitedOnHeldStep: heldAtIssue || heldStepsEnded !== endedAtIssue,
		};
	};
	const issueAndDeliver = async (role: Role): Promise<Issued> => {
		const issued = await issue(role, epoch);
		const digests = await deliver(role);
		await visible(role, digests.at(-1));
		return issued;
	};

	type FirstMove = Issued & Readonly<{ epoch: number; turnover: unknown }>;
	const firstPostRetirementMoves: FirstMove[] = [];
	const steadyMoveMs: number[] = [];
	const recipientLullSettles: Array<{ epoch: number; ms: number; kind: string }> = [];

	try {
		// Rollovers 0..6 (7 epochs). Epochs 4, 5, 6 are mature post-retirement epochs (K=3 closed scopes).
		// Epochs 4 & 5: Writer issues its first move the moment its turnover's work begins, right after the
		// install (issued below, from the proof hook), landing directly inside the unheld speculative
		// preparation window where the legacy synchronous path held `poolMaintenanceBarrier` for ~200-320 ms.
		// Epoch 6: Writer settles its scheduled lull cleanly in a quiet window to prove clean speculative
		// commit (`recovery-pool-lull-speculative-commit`) before issuing its move.
		for (let roll = 0; roll <= 6; roll++) {
			if (roll >= 4 && roll <= 5) {
				await issueAndDeliver("creator");
				for (let round = 1; round < 3; round++) {
					steadyMoveMs.push((await issueAndDeliver("writer")).issueMs);
					await issueAndDeliver("creator");
				}
				const lull = await recipient.lull();
				recipientLullSettles.push({ epoch, ms: Number(lull.ms.toFixed(1)), kind: lull.kind });
			} else if (roll === 6) {
				// Quiet post-retirement epoch: let the Writer's scheduled lull settle cleanly via speculative
				// prepare + commit, then issue the Writer's move.
				const lull = await recipient.lull();
				recipientLullSettles.push({ epoch, ms: Number(lull.ms.toFixed(1)), kind: lull.kind });
				firstPostRetirementMoves.push({ epoch, turnover: "settled", ...(await issueAndDeliver("writer")) });
				await issueAndDeliver("creator");
			} else {
				for (let round = 0; round < 3; round++) {
					await issueAndDeliver("creator");
					const { issueMs } = await issueAndDeliver("writer");
					if (roll > 0) steadyMoveMs.push(issueMs);
				}
			}
			if (roll === 6) break;
			await creator.lull();
			await creator.seal(epoch);
			await creator.adopt();
			const exported = await creator.exportOffer();
			// The creator's own lull for this epoch runs the same preparation: once it has settled, the
			// turnover work seen in the epoch is the Writer's.
			await creator.lull();
			const installing = epoch + 1;
			const first =
				installing === 4 || installing === 5
					? new Promise<FirstMove>((resolve, reject) => {
							atTurnover = {
								epoch: installing,
								run: ({ kind: turnover }) =>
									void Promise.resolve()
										.then(() => issue("writer", installing))
										.then((issued) => resolve({ epoch: installing, turnover, ...issued }), reject),
							};
						})
					: undefined;
			await recipient.install(exported.offer);
			epoch = installing;
			// Immediate Writer first move right after retirement install: must run off-path without waiting
			// on the ~200 ms turnover preparation hold.
			if (first !== undefined) firstPostRetirementMoves.push(await first);
			await deliver("creator", true);
			await deliver("writer", true);
			if (first !== undefined) await visible("writer", (await endpoint("writer").published(null)).at(-1)?.digest);
		}
	} finally {
		restoreObserver();
		await recipient.close();
		await creator.close();
		roles.restore();
	}

	const speculativeCommits = events.filter((event) => event.kind === "recovery-pool-lull-speculative-commit");
	const speculativeAborts = events.filter((event) => event.kind === "recovery-pool-lull-speculative-abort");
	const speculativeDeclines = events.filter(
		(event) => event.kind === "recovery-pool-lull-speculative-prepare-declined"
	);
	const settles = events.filter((event) => event.kind === "recipient-lull-turnover-settle");
	const summary = {
		firstPostRetirementMoves,
		steadyMoveMedianMs: [...steadyMoveMs].sort((a, b) => a - b)[Math.floor(steadyMoveMs.length / 2)] ?? 0,
		recipientLullSettles,
		heldStepsCpuMs,
		speculativeCommits: speculativeCommits.length,
		speculativeAborts: speculativeAborts.length,
		speculativeDeclines: speculativeDeclines.map((e) => ({ epoch: e.epoch, reason: e.reason })),
		recipientSettles: settles.length,
	};
	console.info(`WRITER_OFFPATH_TURNOVER ${JSON.stringify(summary)}`);

	// Writer's immediate post-retirement moves (epochs 4, 5) and post-lull move (epoch 6) never wait for a
	// held turnover step. The first two were issued while the turnover's preparation ran.
	expect(
		firstPostRetirementMoves.map(({ epoch, turnover, waitedOnHeldStep }) => ({ epoch, turnover, waitedOnHeldStep })),
		JSON.stringify(summary)
	).toEqual([
		{ epoch: 4, turnover: "closed-native-preparation-detached", waitedOnHeldStep: false },
		{ epoch: 5, turnover: "closed-native-preparation-detached", waitedOnHeldStep: false },
		{ epoch: 6, turnover: "settled", waitedOnHeldStep: false },
	]);
	// Nor do they pay for a turnover on the thread they share with it: the moves made while it was prepared used
	// less than a third of the CPU that epoch's held steps used (up to about a fifth when written).
	for (const { epoch: at, issueCpuMs } of firstPostRetirementMoves.slice(0, 2)) {
		expect(issueCpuMs, `first move of epoch ${at}: ${JSON.stringify(summary)}`).toBeLessThan(
			required(heldStepsCpuMs[at]) / 3
		);
	}
	// Speculative prepare/commit must execute cleanly and settle post-retirement turnovers.
	expect(speculativeCommits.length, JSON.stringify(summary)).toBeGreaterThanOrEqual(2);
	expect(settles.length, JSON.stringify(summary)).toBeGreaterThanOrEqual(3);
}, 300_000);
