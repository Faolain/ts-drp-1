import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	asHostTask,
	assertDistinctInterleavings,
	drainInterleaving,
	driveInterleaving,
	interleavingOrder,
	interleavingParameters,
	type InterleavingScheduler,
} from "../../test-utils/src/property-harness.js";
import type { CreatorRecoveryPoolResult } from "../src/internal/creator-recovery-pool.js";
import { createLullPassScheduler, type LullPassScheduler } from "../src/internal/lull-passes.js";
import {
	createScheduledRecoveryPoolLull,
	type ScheduledRecoveryPoolLull,
} from "../src/internal/recovery-pool-scheduled.js";

// A recipient session's recovery-pool lull under interleavings: the shipping once-per-epoch bookkeeping
// (recovery-pool-scheduled.ts) and pass scheduler (lull-passes.ts), wired as v3-room.ts wires them: one lifecycle
// FIFO, the lull's steps outside it as admissions of their own, installs that advance the epoch and request the next
// lull, the application's explicit calls, received moves handed over one at a time, and a close. The scheduler
// decides when each of them runs and when each step's native work, each unheld preparation and each host timer ends.
//
// Properties: scheduled-lull-once-per-epoch.qnt (oneRunning, oneSettling, joinSame), recipient-lull-received-wait.qnt
// (oneStep: a received move waits for at most one step) and the contract in lull-passes.ts (no step overlaps
// another, none is admitted once the session is closing).

type Answer = "done" | "more" | "deferred";
type Action = "install" | "explicit" | "receive" | "receive" | "close";

afterEach(() => vi.unstubAllGlobals());

/**
 * Routes the lull's host turns and poll timers through the scheduler, on a clock that only timers advance.
 * @param scheduler - The run's scheduler.
 */
function scheduleHostClock(scheduler: InterleavingScheduler): void {
	let now = 0;
	const timer =
		(label: string) =>
		(callback: () => void, ms?: number): void => {
			void scheduler.schedule(Promise.resolve(), label).then(() => {
				now += ms ?? 0;
				callback();
			});
		};
	vi.stubGlobal("setImmediate", timer("host turn"));
	vi.stubGlobal("setTimeout", timer("poll timer"));
	vi.stubGlobal("performance", { now: () => now });
}

async function run(
	scheduler: InterleavingScheduler,
	actions: readonly Action[],
	answers: readonly Answer[]
): Promise<string[]> {
	const problems: string[] = [];
	const work = (label: string): Promise<void> => scheduler.schedule(Promise.resolve(), label);
	let epoch = 1,
		closed = false,
		answered = 0;

	// The session's lifecycle FIFO (v3-room.ts enqueueLifetimeTransition).
	let tail: Promise<unknown> = Promise.resolve();
	const transition = <T>(body: () => Promise<T>): Promise<T> => {
		const result = tail.then(body);
		tail = result.catch(() => undefined);
		return result;
	};

	// The transport hands the plane one received move at a time: the next one in the microtasks of the prior one's
	// settle. A move is admitted behind the step running when it reaches the plane.
	const topic: number[] = [];
	const arrivedAt = new Map<number, number>();
	let ingress: number | undefined,
		received = 0,
		stepsStarted = 0,
		stepRunning = false;
	const handOver = (): void => {
		if (ingress !== undefined) return;
		const move = topic.shift();
		if (move === undefined) return;
		ingress = move;
		void (async (): Promise<void> => {
			await transition(() => work(`move ${move} admitted`));
			// Steps that began after this move arrived; the first may already have been asked for.
			const waited = stepsStarted - (arrivedAt.get(move) as number);
			if (waited > 1) problems.push(`oneStep: move ${move} waited for ${waited} lull steps`);
			ingress = undefined;
			handOver();
		})();
	};

	const step = async (): Promise<Answer> => {
		if (stepRunning) problems.push("a lull step overlapped another");
		if (closed) problems.push("a lull step ran in a closed session");
		stepRunning = true;
		stepsStarted++;
		await work("step works");
		stepRunning = false;
		return answers[answered++ % answers.length];
	};
	const passes: LullPassScheduler = createLullPassScheduler({
		stopped: () => closed,
		ingressSettled: () => ingress === undefined && topic.length === 0,
		localIdle: () => true,
		beforeAdmit: () => work("unheld preparation"),
		admit: (next) => transition(async () => (closed ? "deferred" : next())),
	});

	// v3-room.ts maintainRecoveryPool(), the recipient's branch.
	const running = new Map<number, number>();
	const settledBy = new Map<number, CreatorRecoveryPoolResult>();
	let recipientRun: Promise<CreatorRecoveryPoolResult> | undefined;
	const maintain = async (): Promise<CreatorRecoveryPoolResult | undefined> => {
		const scheduled = lulls.claim();
		await transition(() => Promise.resolve());
		if (closed) return undefined;
		const entered = epoch;
		const before = settledBy.get(entered);
		const lull = async (): Promise<CreatorRecoveryPoolResult> => {
			if (before !== undefined) problems.push(`oneSettling: epoch ${entered} settled, then another lull ran`);
			running.set(entered, (running.get(entered) ?? 0) + 1);
			if ((running.get(entered) as number) > 1) problems.push(`oneRunning: two lulls of epoch ${entered} at once`);
			const result = await (recipientRun ??= (async (): Promise<CreatorRecoveryPoolResult> => {
				passes.requestLullPass("recipient-turnover", step);
				const answer = await passes.runLull();
				return answer === "deferred" ? { kind: "deferred", reason: "busy" } : { kind: "maintained" };
			})().finally(() => {
				recipientRun = undefined;
			}));
			running.set(entered, (running.get(entered) as number) - 1);
			if (result.kind !== "deferred") settledBy.set(entered, result);
			return result;
		};
		const result = await lulls.run(scheduled, lull);
		if (before !== undefined && result !== before) problems.push(`joinSame: epoch ${entered} answered another result`);
		if (result.kind !== "deferred" && epoch === entered && !lulls.settled(entered))
			problems.push(`epoch ${entered} lost its settled lull`);
		return result;
	};
	const lulls: ScheduledRecoveryPoolLull = createScheduledRecoveryPoolLull({
		epoch: () => (closed ? undefined : epoch),
		request: maintain,
		now: () => 0,
	});

	const flows: Promise<unknown>[] = [];
	const perform = async (): Promise<void> => {
		lulls.schedule();
		for (const action of actions) {
			await work(action);
			if (closed) break;
			if (action === "install")
				flows.push(
					transition(async () => {
						await work("install commits");
						if (closed) return;
						epoch++;
						lulls.schedule();
					})
				);
			else if (action === "explicit") flows.push(maintain());
			else if (action === "receive") {
				arrivedAt.set(received, stepsStarted);
				topic.push(received++);
				handOver();
			} else closed = true;
		}
		await Promise.all(flows);
	};
	await driveInterleaving(scheduler, perform());
	await drainInterleaving(scheduler);
	if (ingress !== undefined || topic.length > 0) problems.push("a received move was never admitted");
	if (!closed && recipientRun !== undefined) problems.push("the lull never settled");
	return problems;
}

/**
 * The bookkeeping alone, as scheduled-lull-once-per-epoch.qnt models it: every call that runs a lull runs its own
 * body, so an earlier epoch's lull may resolve after a later epoch settled.
 * @param scheduler - The run's scheduler.
 * @param calls - The calls entering `run`: each after an install or not, and whether its lull is refused busy.
 * @returns The violated properties.
 */
async function runBookkeeping(
	scheduler: InterleavingScheduler,
	calls: readonly Readonly<{ install: boolean; busy: boolean }>[]
): Promise<string[]> {
	const problems: string[] = [];
	const running = new Map<number, number>();
	const settles = new Map<number, CreatorRecoveryPoolResult>();
	let epoch = 1;
	const lulls = createScheduledRecoveryPoolLull({
		epoch: () => epoch,
		request: () => Promise.resolve(),
		now: () => 0,
	});
	const enter = async (busy: boolean): Promise<void> => {
		const entered = epoch;
		const result = await lulls.run(false, async () => {
			if (settles.has(entered)) problems.push(`oneSettling: epoch ${entered} settled, then another lull ran`);
			running.set(entered, (running.get(entered) ?? 0) + 1);
			if (running.get(entered) !== 1) problems.push(`oneRunning: two lulls of epoch ${entered} at once`);
			await scheduler.schedule(Promise.resolve(), `lull of epoch ${entered}`);
			running.set(entered, 0);
			const own: CreatorRecoveryPoolResult = busy ? { kind: "deferred", reason: "busy" } : { kind: "maintained" };
			if (!busy) settles.set(entered, own);
			return own;
		});
		if (result.kind !== "deferred" && result !== settles.get(entered))
			problems.push(`joinSame: a call of epoch ${entered} got another lull's result`);
	};
	await driveInterleaving(
		scheduler,
		(async (): Promise<void> => {
			const entered: Promise<void>[] = [];
			for (const { install, busy } of calls) {
				await scheduler.schedule(Promise.resolve(), install ? "install, then a call" : "a call");
				if (install) epoch++;
				entered.push(enter(busy));
			}
			await Promise.all(entered);
		})()
	);
	return problems;
}

describe("a recipient session's recovery-pool lull in every order", () => {
	it("runs one lull per epoch, one step at a time, and keeps no received move behind two steps", async () => {
		const orders = new Set<string>();
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler({ act: asHostTask }),
				fc.array(fc.constantFrom<Action[]>("install", "explicit", "receive", "receive", "close"), {
					minLength: 3,
					maxLength: 8,
				}),
				fc
					.array(fc.constantFrom<Answer[]>("done", "more", "more", "deferred"), { minLength: 2, maxLength: 5 })
					.filter((answers) => answers.includes("done")),
				async (scheduler, actions, answers) => {
					scheduleHostClock(scheduler);
					try {
						expect(await run(scheduler, actions, answers)).toEqual([]);
					} finally {
						vi.unstubAllGlobals();
					}
					orders.add(interleavingOrder(scheduler));
				}
			),
			interleavingParameters(0x5c4ed005, 300)
		);
		assertDistinctInterleavings(orders, 250);
	}, 30_000);

	it("keeps the once-per-epoch rule when an earlier epoch's lull resolves last", async () => {
		const orders = new Set<string>();
		await fc.assert(
			fc.asyncProperty(
				fc.scheduler({ act: asHostTask }),
				fc.array(fc.record({ install: fc.boolean(), busy: fc.boolean() }), { minLength: 3, maxLength: 7 }),
				async (scheduler, calls) => {
					expect(await runBookkeeping(scheduler, calls)).toEqual([]);
					orders.add(interleavingOrder(scheduler));
				}
			),
			interleavingParameters(0x5c4ed006, 300)
		);
		assertDistinctInterleavings(orders, 200);
	});
});
