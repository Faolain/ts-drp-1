import { readFileSync } from "node:fs";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { expect, it } from "vitest";

// Track X, decision rows 61 and 117: what a late failure of the adoption does to successor serving.
// A failure before or during the adoption's readiness is covered natively
// (tests/track-x-successor-material-wait.test.ts, tests/t3-serve-at-activation-red.test.ts); the final
// `predecessorClose.stop()` of the adoption tail runs after the replacement authority and readiness are
// installed, and no native owner can be made to fail there, so this proof runs the exact source of the
// gate, the activated serving, the adoption tail and the adoption wrapper of
// packages/node/src/v3-room.ts (as astra's consult-3 probe did), with only the tail's collaborators
// stubbed. The file itself is never changed.
//
// Row 117 (amending row 61 and row 72's late-stop clause): the creator's own adoption, which holds the
// successor plane's ingress from activation, opens serving once it has activated the Adopted successor
// and committed its projection, so the predecessor's stop runs after serving opened. A failure of that
// stop is still the room's terminal failure: nothing is served after it, the room stays at the Adopted
// successor (its reopen resumes forward from there), and nothing is lost: a request held before
// activation is ended when the activated serving replaces the seal's, and the Writer's install retries
// it (row 72); it is never answered from the replaced serving. An adoption that takes no ingress hold
// (a receive-only session, or a received retry) keeps row 61: serving opens only after the adoption
// settles, and a late stop failure leaves it closed.
//
// The adoption runs inside the retained-read pauses' try/finally (f7e1f3a2d, 2026-10-23), so the
// extracted tail declares those pauses (none taken) and opens the same try; stage timing, host yields,
// the restore currency gate (current), host foreground and held local issues are stubbed as no-ops.

const settled = <T>(promise: Promise<T>): Promise<string> =>
	promise.then(
		() => "ok",
		(error: unknown) => `failed: ${error instanceof Error ? error.message : String(error)}`
	);

interface Extracted {
	hold(closedEpoch: number, peerId: string, signal: AbortSignal): Promise<void>;
	adopt(options?: { onServing?(offer: unknown): void }): Promise<void>;
	adopted(closedEpoch: number): boolean;
	count(): number;
	terminal(): unknown;
	/** The tail's steps, in order: projection, serve (the activated serving's export), readiness, release-hold, stop. */
	log(): string[];
	/** The epoch of the projection authority the room holds. */
	authorityEpoch(): number | undefined;
}

/**
 * The exact gate, activated serving, adoption tail and wrapper source, with the tail's collaborators stubbed.
 * @param stop - The predecessor close handle's stop.
 * @param receiveOnly - A receive-only session: its adoption takes no ingress hold.
 * @returns The extracted owners.
 */
function extracted(stop: () => Promise<void>, receiveOnly: boolean): Extracted {
	const source = readFileSync("packages/node/src/v3-room.ts", "utf8");
	const gateStart = source.indexOf("\tlet activatedServingEpoch = 0;");
	const gateEnd = source.indexOf("\tconst serveSuccessor =", gateStart);
	const openStart = source.indexOf("\tconst openActivatedServing = async (", gateEnd);
	const openEnd = source.indexOf("\tlet transport: V3RoomTransport | undefined;", openStart);
	const wrapperStart = source.indexOf(
		"\tconst adoptCreatorSuccessor = (options?: V3RoomAdoptionOptions): Promise<void> => {"
	);
	const wrapperEnd = source.indexOf("\t// Genuine room-native turnover", wrapperStart);
	const tailStart = source.lastIndexOf("\t\tactiveHandle = replacement;", wrapperStart);
	const foregroundStart = source.indexOf("\tconst asHostForeground = async <Result>(");
	const foregroundEnd = source.indexOf("\n\t};\n", foregroundStart) + "\n\t};\n".length;
	expect(gateStart).toBeGreaterThan(0);
	expect(gateEnd).toBeGreaterThan(gateStart);
	expect(openStart).toBeGreaterThan(gateEnd);
	expect(openEnd).toBeGreaterThan(openStart);
	expect(tailStart).toBeGreaterThan(openEnd);
	expect(wrapperEnd).toBeGreaterThan(wrapperStart);
	expect(foregroundStart).toBeGreaterThan(0);
	expect(foregroundEnd).toBeGreaterThan(foregroundStart);
	const body = `let creatorSuccessorAdoptionTask, successorProjectionAuthority = null, closed = false, terminalFailure;
const steps = [];
${source.slice(gateStart, gateEnd)}
startupServingReady = true;
// The seal's serving of the closed epoch; the activated serving's export replaces it and, as
// serveSuccessor does, ends the replaced serving's held responses first.
let successorServing = { closedEpoch: 0, adopted: false }, servings = 0;
const serveSuccessor = async () => {
	steps.push("serve");
	cancelSuccessorServingHolds();
	successorServing = { closedEpoch: 0, adopted: false };
	servings += 1;
	return { offer: servings };
};
${source.slice(openStart, openEnd)}
let activeHandle, replacement = {}, replacementOwned = true, creatorCloseHandle, rebound, creatorCloseUnavailableContinuity, startupReplay;
const authority = { epoch: 1 }, input = { receiveOnly }, settlementProfile = "none";
const installSuccessorProjectionBase = () => {};
const commitSuccessorProjection = async () => { steps.push("projection"); };
const prepareCurrentCreatorOrdinaryReadiness = async () => { steps.push("readiness"); };
// Activation took the successor plane's ingress hold when the adoption holds ingress.
let ingressHeld = !receiveOnly;
const v3AdoptionIngressHeld = () => ingressHeld;
const releaseV3AdoptionIngressHold = () => { if (ingressHeld) steps.push("release-hold"); ingressHeld = false; };
const predecessorClose = { stop: async () => { steps.push("stop"); return stop(); } };
const shutdown = async () => { closed = true; }, throwAfterJoinedCleanup = async (error) => { throw error; };
const publishAccepted = async () => {}, drainRebaseOutbox = async () => {};
const enqueueLifetimeTransition = (task) => Promise.resolve().then(task), assertSessionOpen = () => {};
let redirectPromise, redirectedSession, scheduledLulls;
const scheduleHeldLull = () => scheduledLulls?.schedule();
const timedStage = (_stage, run) => run(), yieldToHost = async () => {};
const supersessionRefusal = () => undefined, creatorRestoreGate = undefined;
const beginForegroundWork = () => () => {}, releaseHeldIssues = () => {};
${source.slice(foregroundStart, foregroundEnd)}
const performCreatorSuccessorAdoption = async (received, onServing) => {
const holdIngress = received === undefined && input.receiveOnly !== true;
let successorReadPause, retainedReadPause, restoreRetainedReads = true, successorReady = false;
try {
${source.slice(tailStart, wrapperStart)}
${source.slice(wrapperStart, wrapperEnd)}
return { hold: holdUntilSuccessorAdopted, adopt: adoptCreatorSuccessor, adopted: successorAdopted,
	count: () => successorServingHolds.size, terminal: () => terminalFailure, log: () => [...steps],
	authorityEpoch: () => successorProjectionAuthority?.epoch };`;
	const compiled = transpileModule(body, {
		compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.ESNext },
	}).outputText;
	return new Function("stop", "receiveOnly", compiled)(stop, receiveOnly) as Extracted;
}

const signal = (): AbortSignal => new AbortController().signal;
const TAIL = ["projection", "serve", "readiness", "release-hold", "stop"];

it("row 117: a final predecessor-stop failure after serving opened is terminal; nothing is served after it, nothing is lost, the room stays at the successor", async () => {
	const during: Promise<string>[] = [];
	const announced: unknown[] = [];
	const gate: Extracted = extracted(() => {
		during.push(settled(gate.hold(0, "writer-in-tail", signal())));
		return Promise.reject(new Error("TRACK_X_PREDECESSOR_STOP_FAILED"));
	}, false);
	const held = settled(gate.hold(0, "writer", signal()));
	expect(await settled(gate.adopt({ onServing: (offer) => announced.push(offer) }))).toBe(
		"failed: TRACK_X_PREDECESSOR_STOP_FAILED"
	);
	expect(gate.log(), "serving opens at the projection commit, before readiness and the stop").toEqual(TAIL);
	expect(announced, "the activated serving's offer is announced once").toEqual([{ offer: 1 }]);
	expect(
		await held,
		"a request held before activation is ended when the activated serving replaces the seal's (the Writer retries it), never answered from the replaced serving"
	).toBe("failed: creator successor serving is closed");
	expect(await during[0], "a request while the tail runs is answered by the activated successor's serving").toBe("ok");
	expect(gate.terminal(), "the failure is the room's terminal failure").toBeInstanceOf(Error);
	expect(gate.adopted(0), "manifest and chunk serving are refused after the terminal failure").toBe(false);
	expect(await settled(gate.hold(0, "writer-after", signal())), "nothing is served after the failure").toBe(
		"failed: creator successor serving is closed"
	);
	expect(gate.authorityEpoch(), "the room stays at the Adopted successor; its reopen resumes forward").toBe(1);
	expect(gate.count()).toBe(0);
});

it("row 117: a successful adoption tail keeps the serving it opened at activation", async () => {
	const during: Promise<string>[] = [];
	const announced: unknown[] = [];
	const gate: Extracted = extracted(() => {
		during.push(settled(gate.hold(0, "writer-in-tail", signal())));
		return Promise.resolve();
	}, false);
	const held = settled(gate.hold(0, "writer", signal()));
	expect(await settled(gate.adopt({ onServing: (offer) => announced.push(offer) }))).toBe("ok");
	expect(gate.log()).toEqual(TAIL);
	expect(announced).toEqual([{ offer: 1 }]);
	expect(await held, "the request held before activation is ended and retried").toBe(
		"failed: creator successor serving is closed"
	);
	expect(await during[0]).toBe("ok");
	expect(gate.terminal()).toBeUndefined();
	expect(gate.adopted(0)).toBe(true);
	expect(await settled(gate.hold(0, "writer-after", signal()))).toBe("ok");
	expect(gate.count()).toBe(0);
	// A repeated adoption is the same task's outcome or a new no-op one; serving stays open, and the
	// released hold is not served again.
	expect(await settled(gate.adopt({ onServing: (offer) => announced.push(offer) }))).toBe("ok");
	expect(gate.adopted(0)).toBe(true);
	expect(announced).toEqual([{ offer: 1 }]);
});

it("row 61, an adoption with no ingress hold: a final predecessor-stop failure after the adoption's readiness leaves serving closed and the room failed", async () => {
	const gate = extracted(() => Promise.reject(new Error("TRACK_X_PREDECESSOR_STOP_FAILED")), true);
	const held = settled(gate.hold(0, "writer", signal()));
	expect(await settled(gate.adopt())).toBe("failed: TRACK_X_PREDECESSOR_STOP_FAILED");
	expect(await held, "the held material response is not served").toBe("failed: creator successor serving is closed");
	expect(gate.terminal(), "the failure is the room's terminal failure").toBeInstanceOf(Error);
	expect(gate.adopted(0), "manifest and chunk serving stay refused").toBe(false);
	expect(gate.count()).toBe(0);
	expect(gate.log(), "no serving opened during the tail").toEqual(["projection", "readiness", "stop"]);
});

it("row 61, an adoption with no ingress hold: a successful adoption tail releases the held response", async () => {
	const gate = extracted(() => Promise.resolve(), true);
	const held = settled(gate.hold(0, "writer", signal()));
	expect(await settled(gate.adopt())).toBe("ok");
	expect(await held).toBe("ok");
	expect(gate.terminal()).toBeUndefined();
	expect(gate.adopted(0)).toBe(true);
	expect(gate.count()).toBe(0);
	// A repeated adoption is the same task's outcome or a new no-op one; serving stays open.
	expect(await settled(gate.adopt())).toBe("ok");
	expect(gate.adopted(0)).toBe(true);
});
