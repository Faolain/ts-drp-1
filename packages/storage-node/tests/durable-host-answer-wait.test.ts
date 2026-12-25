import { afterEach, expect, it, vi } from "vitest";

import { waitForAnswer } from "../src/internal/durable-host/answer-wait.js";

afterEach(() => {
	vi.restoreAllMocks();
});

it("does not sleep on an answer that lands right after it looked", () => {
	const state = new Int32Array(new SharedArrayBuffer(8));
	const load = Atomics.load.bind(Atomics);
	let looks = 0;
	vi.spyOn(Atomics, "load").mockImplementation(((slots: Int32Array, slot: number) => {
		const seen = load(slots, slot);
		// The other thread answers between this look and whatever comes next.
		if (++looks === 1) Atomics.store(state, 1, 7);
		return seen;
	}) as typeof Atomics.load);
	// A real wait: it returns at once when the slot no longer holds the value given, else it would sleep here.
	const wait = Atomics.wait.bind(Atomics);
	const slept: string[] = [];
	vi.spyOn(Atomics, "wait").mockImplementation(((slots: Int32Array, slot: number, value: number) => {
		const outcome = wait(slots, slot, value, 50);
		slept.push(outcome);
		if (outcome === "timed-out") throw new Error("slept on the answer");
		return outcome;
	}) as typeof Atomics.wait);

	waitForAnswer(state, 1, 7);
	expect(slept).toEqual(["not-equal"]);
});
