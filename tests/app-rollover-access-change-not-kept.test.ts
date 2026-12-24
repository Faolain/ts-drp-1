import { afterEach, describe, expect, it } from "vitest";

import * as rollover from "../examples/v3-room/src/rollover.js";

// The rollover policy keeps a move it could not get admitted in time and offers it again later. An access
// change ("acl") must not be kept: a grant the admin was told had failed would land after the revoke the
// admin made next, and the removed member could write again. It still waits out a closing epoch first.

type Operation = Readonly<Record<string, unknown>>;

const BUSY = "v3 room pending input entry capacity exhausted; retry after admitted work joins";
const CLOSING =
	"v3 room new operation is not authorized: not-active: v3 plane is not accepting new application operations";
const BUDGET = { movesPerAuthor: 1_000, idleMs: 600_000 } as const;

const acl = (kind: "grant" | "revoke"): Operation => ({
	action: "acl",
	group: "writer",
	kind,
	target: "a".repeat(64),
});
const message = (text: string): Operation => ({ action: "message", text });

const policies: { close(): void }[] = [];
afterEach(() => policies.splice(0).forEach((policy) => policy.close()));

interface Fixture {
	readonly policy: ReturnType<typeof rollover.createV3RoomRolloverPolicy>;
	readonly admitted: string[];
	readonly offered: string[];
	/** What the room answers: a refusal, or undefined to admit. */
	answer: Error | undefined;
	epoch: number;
}

function fixture(role: "creator" | "member", refusal: Error): Fixture {
	const name = (operation: Operation): string => String(operation.kind ?? operation.text);
	const room = {
		authority: (): unknown => ({ epoch: state.epoch }),
		issue: (operation: Operation): Promise<void> => {
			state.offered.push(name(operation));
			if (state.answer !== undefined) return Promise.reject(state.answer);
			state.admitted.push(name(operation));
			return Promise.resolve();
		},
		sealEpoch: (): Promise<never> => Promise.reject(new Error("not sealed here")),
		adoptCreatorSuccessor: (): Promise<never> => Promise.reject(new Error("not sealed here")),
		exportCreatorSuccessor: (): Promise<never> => Promise.reject(new Error("not sealed here")),
	};
	const policy = rollover.createV3RoomRolloverPolicy({
		role,
		budget: BUDGET,
		closingLimitMs: 300,
		memberWaitMs: 300,
	});
	const state: Fixture = { policy, admitted: [], offered: [], answer: refusal, epoch: 3 };
	policies.push(policy);
	policy.bind(room as never);
	return state;
}

const named = (name: string): Error => Object.assign(new Error(name), { name });

describe("an access change the policy reports as failed", () => {
	it.each([
		["the room stayed busy", "creator", new TypeError(BUSY)],
		["the undelivered-move bound is full", "member", named("V3RoomLocalBacklogFull")],
		["the author fence is awaited", "member", named("V3RoomAwaitingAuthorFence")],
		["no successor came", "member", new TypeError("ISSUANCE_CAPACITY_FORECAST_EXCEEDED")],
	] as const)(
		"is never made later: %s",
		async (_, role, refusal) => {
			const state = fixture(role, refusal);
			await expect(state.policy.issue(acl("grant"))).rejects.toBe(refusal);
			expect(state.policy.status().kept).toEqual([]);
			// The control: an ordinary move refused the same way is kept.
			await expect(state.policy.issue(message("hello"))).rejects.toThrow();
			expect(state.policy.status().kept).toEqual([message("hello")]);
			state.answer = undefined;
			await state.policy.issue(acl("revoke"));
			// The kept move is offered again in a later epoch; a kept grant would have been offered before it.
			state.epoch++;
			await expect.poll(() => state.admitted, { timeout: 20_000 }).toContain("hello");
			expect(state.admitted).toEqual(["revoke", "hello"]);
		},
		30_000
	);

	it("still waits out a closing epoch and is made once", async () => {
		const state = fixture("creator", new TypeError(CLOSING));
		const change = state.policy.issue(acl("revoke"));
		await expect.poll(() => state.offered.length).toBeGreaterThan(0);
		expect(state.admitted).toEqual([]);
		state.answer = undefined;
		state.epoch++;
		await change;
		expect(state.admitted).toEqual(["revoke"]);
	});
});
