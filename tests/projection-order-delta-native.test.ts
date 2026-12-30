/* eslint-disable @typescript-eslint/explicit-function-return-type -- Count harness; native capability inference. */
// Delta program S5 (decision row 129). The plane's application projection order
// (readV3ApplicationProjectionOrder -> deriveApplicationProjectionOrder -> compaction topologicalOrder,
// whose validateGraph encodes every epoch vertex) was derived again on every graph change: one Writer
// move appends one vertex, yet the Writer's issue and the creator's admission each re-validated the
// whole epoch (20 encodes per step at move 16, 56 at move 56). Per move, the order's canonical
// encodes must not grow with the epoch: the same at moves 8-15 as at moves 48-55, and at most the one
// new vertex per step.
//
// The deterministic long-room driver (tests/fixtures/track-m-apps, harness mode, Grid, node SQLite host,
// no network, no timers, rollover off: the seal is refused with a sentinel). A creator and one Writer;
// the creator issues once (opening admission) and the Writer issues every ordinal, delivered to the
// creator and joined to its acceptance. Below 64 Writer moves (V3_ROOM_LOCAL_BACKLOG_LIMIT, see
// tests/per-move-cost-native.test.ts).
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type RoleEndpoint, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
});

const EARLY = [8, 16] as const;
const DEEP = [48, 56] as const;
const STOP = new Error("PROJECTION_DELTA_STOP_BEFORE_SEAL");
// Frames of the plane's projection order derivation (and of any graph validation it runs).
const PROJECTION_FRAMES =
	/readV3ApplicationProjectionOrder|deriveApplicationProjectionOrder|validateGraph|topologicalOrder/u;

it("the application projection order encodes per move independently of the epoch's length", async () => {
	// Encodes by "<ordinal>:<step>".
	const counts = new Map<string, number>();
	let step = "setup";
	let ordinal = -1;
	observeCanonicalCalls((kind) => {
		if (kind !== "encode" || (step !== "writer.issue" && step !== "creator.admit")) return;
		// Only the two sampled windows need a stack for every encode. Still play all intervening moves.
		if (ordinal < EARLY[0] || (ordinal >= EARLY[1] && ordinal < DEEP[0]) || ordinal >= DEEP[1]) return;
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = 80;
		const stack = new Error().stack ?? "";
		Error.stackTraceLimit = limit;
		if (!PROJECTION_FRAMES.test(stack)) return;
		const name = `${ordinal}:${step}`;
		counts.set(name, (counts.get(name) ?? 0) + 1);
	});
	const steps = (role: "creator" | "writer", endpoint: RoleEndpoint): RoleEndpoint => {
		const wrapped: Record<string, unknown> = { ...endpoint };
		const label = (
			name: string,
			method: keyof RoleEndpoint,
			replacement?: (...args: unknown[]) => Promise<unknown>
		) => {
			const original = replacement ?? (endpoint[method] as (...args: unknown[]) => Promise<unknown>);
			wrapped[method] = async (...args: unknown[]) => {
				if (method === "issue" && role === "creator") ordinal = Number(args[1]);
				const previous = step;
				step = name;
				try {
					return await original(...args);
				} finally {
					step = previous;
				}
			};
		};
		label(
			`${role}.issue`,
			"issue",
			role === "creator"
				? (...args: unknown[]) =>
						Number(args[1]) < 1 ? endpoint.issue(...(args as [number, number])) : Promise.resolve(0)
				: undefined
		);
		label(role === "creator" ? "creator.admit" : "writer.receive", "receive");
		label("harness", "published");
		wrapped.seal = () => {
			return Promise.reject(STOP);
		};
		return wrapped as unknown as RoleEndpoint;
	};
	try {
		const stopped = await runLongRoom(
			{ app: "grid", host: "node", recipient: "writer", creatorLull: false, epochs: 1, moves: DEEP[1] },
			(creator, writer) => [steps("creator", creator), steps("writer", writer)]
		).then(
			() => new Error("PROJECTION_DELTA_SEAL_NOT_REACHED"),
			(error: unknown) => error
		);
		if (stopped !== STOP && (stopped as { cause?: unknown } | undefined)?.cause !== STOP)
			throw new Error(`PROJECTION_DELTA_RUN_FAILED at ordinal ${ordinal} step ${step}`, { cause: stopped });
	} finally {
		observeCanonicalCalls(undefined);
	}
	const perMove = ([from, to]: readonly [number, number], name: string) => {
		let total = 0;
		for (let at = from; at < to; at++) total += counts.get(`${at}:${name}`) ?? 0;
		return total / (to - from);
	};
	const summary = Object.fromEntries(
		["writer.issue", "creator.admit"].map((name) => [name, { early: perMove(EARLY, name), deep: perMove(DEEP, name) }])
	);
	console.info(`PROJECTION_ORDER_ENCODES ${JSON.stringify(summary)}`);
	for (const name of ["writer.issue", "creator.admit"]) {
		// The order must not re-validate the epoch: the same per move early and deep, at most the new vertex.
		expect(summary[name].deep, `${name} deep vs early`).toBe(summary[name].early);
		expect(summary[name].deep, `${name} per move`).toBeLessThanOrEqual(1);
	}
	// It counts encodes, not time: 56 real moves take 5-9 s on a CI runner.
}, 60_000);

it("every extended order equals the full derivation (debug cross-check on)", async () => {
	const reports: { equal: boolean; appended: number; size: number }[] = [];
	Reflect.set(
		globalThis,
		"__projectionOrderDeltaCheck",
		(report: { equal: boolean; appended: number; size: number }) => {
			reports.push(report);
		}
	);
	try {
		const stopped = await runLongRoom(
			{ app: "grid", host: "node", recipient: "writer", creatorLull: false, epochs: 1, moves: 24 },
			(creator, writer) => [
				// As above: the creator issues once (opening admission), the Writer every ordinal.
				{
					...creator,
					issue: (...args: Parameters<RoleEndpoint["issue"]>) =>
						Number(args[1]) < 1 ? creator.issue(...args) : Promise.resolve(0),
					seal: async () => Promise.reject(STOP),
				} as RoleEndpoint,
				{ ...writer, seal: async () => Promise.reject(STOP) } as RoleEndpoint,
			]
		).then(
			() => new Error("PROJECTION_DELTA_SEAL_NOT_REACHED"),
			(error: unknown) => error
		);
		if (stopped !== STOP && (stopped as { cause?: unknown } | undefined)?.cause !== STOP)
			throw new Error("PROJECTION_DELTA_CROSS_CHECK_RUN_FAILED", { cause: stopped });
	} finally {
		Reflect.deleteProperty(globalThis, "__projectionOrderDeltaCheck");
	}
	console.info(
		`PROJECTION_ORDER_CROSS_CHECKS ${JSON.stringify({ checks: reports.length, largest: Math.max(...reports.map((report) => report.size)) })}`
	);
	// Both roles extend their order at least once per Writer move after the first few.
	expect(reports.length).toBeGreaterThanOrEqual(24);
	expect(reports.every((report) => report.equal)).toBe(true);
});
