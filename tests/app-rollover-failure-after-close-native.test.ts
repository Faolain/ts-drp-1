// A creator's rollover that fails after its epoch closed is retried until the successor is adopted.
import { expect, it, vi } from "vitest";

import { MOVES, playPastCeiling } from "./fixtures/app-rollover-policy/native.js";
import { installEnvironment } from "./fixtures/track-m-apps/app-long-room.js";
import type * as Stage from "../packages/node/src/creator-adoption-stage.js";
import type * as Adoption from "../packages/node/src/creator-adoption.js";

// Nightly track-w2-chat-membership, 2026-12-23: the seal closed its epoch, then reading the successor's
// export failed once ("creator successor bounded native export source changed"). A closed epoch cannot be
// closed again, so each of the policy's 61 retries was refused with "creator close authority is
// unavailable" and the room never moved on. The same holds for any step after the close and before the
// adoption is published. Here one such step fails, twice in a row, and the shipped policy retries.
interface Fault {
	step: "export" | "stage";
	/** Calls let through first: the room's first rollover is left alone. */
	skip: number;
	fail: number;
	injected: number;
}
const armed: { fault?: Fault } = {};
const EXPORT_FAILURE = "creator successor bounded native export source changed";
const failsNow = (step: Fault["step"]): boolean => {
	const fault = armed.fault;
	if (fault?.step !== step || fault.fail === 0) return false;
	if (fault.skip > 0) {
		fault.skip--;
		return false;
	}
	fault.fail--;
	fault.injected++;
	return true;
};
vi.mock("../packages/node/src/creator-adoption.js", async (importOriginal) => {
	const original = await importOriginal<typeof Adoption>();
	return {
		...original,
		readCreatorSuccessorExport: (
			...args: Parameters<typeof original.readCreatorSuccessorExport>
		): ReturnType<typeof original.readCreatorSuccessorExport> =>
			failsNow("export") ? Promise.reject(new TypeError(EXPORT_FAILURE)) : original.readCreatorSuccessorExport(...args),
	};
});
vi.mock("../packages/node/src/creator-adoption-stage.js", async (importOriginal) => {
	const original = await importOriginal<typeof Stage>();
	return {
		...original,
		// The creator's own adoption only: a member stages the successor it received through the same owner.
		stageCreatorSuccessorAdoption: (
			...args: Parameters<typeof original.stageCreatorSuccessorAdoption>
		): ReturnType<typeof original.stageCreatorSuccessorAdoption> =>
			typeof (args[0] as { handle?: { close?: unknown } }).handle?.close === "function" && failsNow("stage")
				? Promise.resolve(Object.freeze({ ok: false, kind: "ahe-rejected" }))
				: original.stageCreatorSuccessorAdoption(...args),
	};
});

it.each([
	// Each rollover exports twice: for the seal, then at activation.
	["the seal's successor export", { step: "export", skip: 2, fail: 2 }],
	["the adoption's stage", { step: "stage", skip: 1, fail: 2 }],
] as const)(
	"chat with a writer: %s fails after the epoch closed, the retry adopts that successor, and no move is lost",
	async (_name, selected) => {
		const restore = await installEnvironment("node", () => undefined);
		const fault: Fault = { ...selected, injected: 0 };
		armed.fault = fault;
		try {
			const policy = await playPastCeiling(
				"chat",
				"writer",
				MOVES.chat,
				undefined,
				undefined,
				new RegExp(`${EXPORT_FAILURE}|v3 room successor stage failed: ahe-rejected`, "u")
			);
			expect(fault.injected, "the step failed after a close").toBe(2);
			expect(policy?.errors, "the policy saw only those failures").toHaveLength(2);
			expect(policy?.rollovers ?? 0).toBeGreaterThanOrEqual(2);
			expect(policy?.epoch, "every closed epoch was adopted once").toBe(policy?.rollovers);
		} finally {
			armed.fault = undefined;
			restore();
		}
	},
	240_000
);
