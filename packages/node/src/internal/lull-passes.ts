import { CreatorRecoveryHoldUnavailable } from "../v3-live.js";
import { yieldToHost } from "./cooperative-work.js";

/**
 * Lull "A": a session's maintenance passes run as bounded steps, each in its own lifecycle
 * admission. A step does a bounded amount of work and answers:
 * - "done": the pass is finished (it is dropped);
 * - "more": it made progress and has more to do (the next step is admitted AFTER anything queued
 *   meanwhile, so an install or a local move waits for at most one step, never the pass);
 * - "deferred": its boundary was unavailable and nothing ran (it is kept for the next lull).
 * A step that throws CreatorRecoveryHoldUnavailable is "deferred"; any other failure is the step's
 * own (the pass is dropped and the failure reaches the lull's caller, as before).
 * Every step after a lull's first is admitted only once the session's plane is ingress-settled
 * (decision row 198, the recipient side of row 118's creator rule): the transport hands the plane one
 * received move at a time, the next only when the prior one's job settles, so a step admitted at once
 * would enter ahead of the moves still waiting in the transport and each would wait one more step. The
 * check runs at a host turn boundary (the transport's next hand-off happens in the settle's own
 * microtasks), is retried every LULL_STEP_INGRESS_RETRY_MS and gives up after
 * LULL_STEP_INGRESS_WAIT_BOUND_MS, after which the step is admitted anyway (a continuous stream of
 * moves cannot hold the lull off for longer). The wait is outside the plane FIFO and every admission:
 * it holds nothing and orders nothing.
 * Local scheduling only: it grants and decides nothing.
 */
export type LullStep = () => Promise<"done" | "more" | "deferred">;
export type LullPassScheduler = Readonly<{
	/** Registers one pass for `reason` (an already pending pass for it is kept, not replaced). */
	requestLullPass(reason: string, step: LullStep): void;
	/** Whether any pass is pending. */
	pending(): boolean;
	/** Runs the pending passes, one admitted step at a time. */
	runLull(): Promise<"maintained" | "deferred" | "not-needed">;
}>;

/**
 * @param input - `admit(step)` runs one step as ONE lifecycle admission (holding what a lull holds);
 * `stopped()` ends the lull before its next step once the session is closing; `ingressSettled()` says
 * whether no received move is queued or running on the session's plane (absent: steps follow at once).
 * @returns The session's pass scheduler.
 */
/** Decision row 198: the longest a lull's next step waits for the plane to be ingress-settled. */
export const LULL_STEP_INGRESS_WAIT_BOUND_MS = 2_000;
/** The interval between those checks. */
export const LULL_STEP_INGRESS_RETRY_MS = 10;

/**
 * Waits until `settled()` holds at a host turn boundary, the session stops, or the bound passes.
 * @param settled - Whether no received move is queued or running on the session's plane.
 * @param stopped - Whether the session began closing.
 * @returns Completion when the next step may be admitted.
 */
async function awaitIngressSettled(settled: () => boolean, stopped: (() => boolean) | undefined): Promise<void> {
	const deadline = performance.now() + LULL_STEP_INGRESS_WAIT_BOUND_MS;
	for (;;) {
		await yieldToHost();
		if (stopped?.() === true || settled() || performance.now() >= deadline) return;
		await new Promise<void>((resolve) => setTimeout(resolve, LULL_STEP_INGRESS_RETRY_MS));
	}
}

/**
 * Observation only (the "__warmProofEvent" proof hook): a step as the lull admits it ("admit") and its answer.
 * @param reason - The pass the step belongs to.
 * @param answer - "admit", or the step's answer ("thrown" when it threw).
 */
function observeLullStep(reason: string, answer: "admit" | "done" | "more" | "deferred" | "thrown"): void {
	try {
		const observer = Reflect.get(globalThis, "__warmProofEvent");
		if (typeof observer === "function") observer({ kind: "lull-step", reason, answer, at: performance.now() });
	} catch {
		/* Diagnostics never alter the lull. */
	}
}

export function createLullPassScheduler(
	input: Readonly<{
		admit(step: LullStep): Promise<"done" | "more" | "deferred">;
		/** Optional unheld preparation run before admitting a step (never holds the issue barrier). */
		beforeAdmit?(reason: string): Promise<void>;
		/** True once the session is closing: no further step is admitted. */
		stopped?(): boolean;
		/** True when no received move is queued or running on the session's plane (decision row 198). */
		ingressSettled?(): boolean;
		/** True when no local move is queued or draining (lets in-flight local moves precede a held commit). */
		localIdle?(): boolean;
	}>
): LullPassScheduler {
	const passes = new Map<string, LullStep>();
	return Object.freeze({
		requestLullPass(reason: string, step: LullStep): void {
			if (!passes.has(reason)) passes.set(reason, step);
		},
		pending(): boolean {
			return passes.size !== 0;
		},
		async runLull(): Promise<"maintained" | "deferred" | "not-needed"> {
			if (passes.size === 0) return "not-needed";
			let ran = false;
			let deferred = false;
			for (const [reason, step] of [...passes]) {
				for (;;) {
					if (input.stopped?.() === true) {
						deferred = true;
						break;
					}
					// Decision row 198: wait for queued ingress (and before unheld speculative preparation,
					// any initial post-install ingress/local burst) so speculative prepare sees settled state.
					if ((ran || input.beforeAdmit !== undefined) && input.ingressSettled !== undefined) {
						await awaitIngressSettled(
							input.beforeAdmit !== undefined && input.localIdle !== undefined
								? (): boolean => (input.localIdle?.() ?? true) && (input.ingressSettled?.() ?? true)
								: input.ingressSettled,
							input.stopped
						);
						if (input.stopped?.() === true) {
							deferred = true;
							break;
						}
					}
					if (input.beforeAdmit !== undefined) {
						await input.beforeAdmit(reason);
						if (input.stopped?.() === true) {
							deferred = true;
							break;
						}
						// Yield one host turn and let any local move triggered during unheld preparation
						// complete before entering the short held commit barrier.
						if (input.localIdle !== undefined) {
							await awaitIngressSettled(
								() => (input.localIdle?.() ?? true) && (input.ingressSettled?.() ?? true),
								input.stopped
							);
							if (input.stopped?.() === true) {
								deferred = true;
								break;
							}
						} else {
							await yieldToHost();
						}
					}
					let answer: "done" | "more" | "deferred";
					observeLullStep(reason, "admit");
					try {
						answer = await input.admit(step);
					} catch (error) {
						observeLullStep(reason, "thrown");
						// Refused because the session began closing while the step was queued: the lull ends.
						if (input.stopped?.() === true && !ran) throw error;
						if (input.stopped?.() === true) {
							deferred = true;
							break;
						}
						if (error instanceof CreatorRecoveryHoldUnavailable) answer = "deferred";
						else {
							passes.delete(reason);
							throw error;
						}
					}
					observeLullStep(reason, answer);
					if (answer === "deferred") {
						deferred = true;
						break;
					}
					ran = true;
					if (answer === "done") {
						if (passes.get(reason) === step) passes.delete(reason);
						break;
					}
				}
			}
			// A close that began between steps ends the lull with what its steps already did.
			if (ran && input.stopped?.() === true) return "maintained";
			return deferred ? "deferred" : ran ? "maintained" : "not-needed";
		},
	});
}
