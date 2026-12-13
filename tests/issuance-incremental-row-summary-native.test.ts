/* eslint-disable @typescript-eslint/explicit-function-return-type -- Count harness; native capability inference. */
// Vertical Slice J (Track 1d, rows 325-328): end-to-end Grid long-room RED test proving that
// steady writer.issue, creator.admit, and creator.issue SQLite scanned rows stay O(1) (do NOT
// grow linearly with retained issuance rows across the epoch window).
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, type RoleEndpoint, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
});

const DEBUG_QUOTE_STATE = process.env.TS_DRP_DEBUG_QUOTE_STATE === "1";
const EARLY_FROM = 6;
const DEEP_FROM = 32;
const WINDOW = 8;
const STOP = new Error("S6_STOP_BEFORE_SEAL");

it("steady writer.issue, creator.admit, and creator.issue SQLite scanned rows stay O(1) across retained history", async () => {
	const sqlite = (await import("node:sqlite")) as unknown as Record<string, { prototype: Record<string, unknown> }>;
	const rowsByStep = new Map<string, number>();
	let step = "setup";
	let ordinal = -1;
	const bump = (amount = 1) => {
		const key = `${ordinal}:${step}`;
		rowsByStep.set(key, (rowsByStep.get(key) ?? 0) + amount);
	};

	const restores: (() => void)[] = [];
	for (const method of ["get", "all", "iterate"] as const) {
		const target = (sqlite.StatementSync as { prototype: Record<string, unknown> }).prototype;
		const original = target[method] as (...values: unknown[]) => unknown;
		target[method] = function (this: object, ...args: unknown[]) {
			const result = original.apply(this, args);
			if (method === "get" && result !== undefined) bump(1);
			else if (method === "all") bump((result as unknown[]).length);
			else if (method === "iterate") {
				const iterator = result as IterableIterator<unknown>;
				const next = iterator.next.bind(iterator);
				iterator.next = (...values: [] | [unknown]) => {
					const item = next(...values);
					if (item.done !== true) bump(1);
					return item;
				};
			}
			return result;
		};
		restores.push(() => {
			target[method] = original;
		});
	}

	const wrap = (role: "creator" | "writer", endpoint: RoleEndpoint): RoleEndpoint => {
		const wrapped: Record<string, unknown> = { ...endpoint };
		const label = (name: string, method: keyof RoleEndpoint, enter?: (args: unknown[]) => void) => {
			const original = endpoint[method] as (...args: unknown[]) => Promise<unknown>;
			wrapped[method] = async (...args: unknown[]) => {
				enter?.(args);
				const previous = step;
				step = name;
				try {
					return await original(...args);
				} finally {
					step = previous;
				}
			};
		};
		label(`${role}.issue`, "issue", (args) => {
			if (role === "creator") ordinal = Number(args[1]);
		});
		label(role === "creator" ? "creator.admit" : "writer.receive", "receive");
		label("harness", "published");
		wrapped.seal = () => Promise.reject(STOP);
		return wrapped as unknown as RoleEndpoint;
	};

	try {
		const stopped = await runLongRoom(
			{ app: "grid", host: "node", recipient: "writer", creatorLull: false, epochs: 1, moves: DEEP_FROM + WINDOW },
			(creator, writer) => [wrap("creator", creator), wrap("writer", writer)]
		).then(
			() => new Error("S6_SEAL_NOT_REACHED"),
			(error: unknown) => error
		);
		if (stopped !== STOP && (stopped as { cause?: unknown } | undefined)?.cause !== STOP)
			throw new Error(`S6_RUN_FAILED at ordinal ${ordinal} step ${step}`, { cause: stopped });
	} finally {
		for (const restore of restores.reverse()) restore();
	}

	const meanRows = (from: number, name: string): number => {
		let total = 0;
		for (let at = from; at < from + WINDOW; at++) total += rowsByStep.get(`${at}:${name}`) ?? 0;
		return Math.round((100 * total) / WINDOW) / 100;
	};

	const summary = Object.fromEntries(
		["writer.issue", "creator.admit", "creator.issue"].map((name) => {
			const early = meanRows(EARLY_FROM, name);
			const deep = meanRows(DEEP_FROM, name);
			return [name, { early, deep, delta: Math.round((deep - early) * 100) / 100 }];
		})
	);
	console.info("S6_PER_STEP_SQLITE_ROWS", JSON.stringify(summary));

	if (DEBUG_QUOTE_STATE) return;
	for (const name of ["writer.issue", "creator.admit", "creator.issue"] as const) {
		const row = summary[name];
		expect(row, `missing summary for ${name}`).toBeDefined();
		if (row === undefined) continue;
		const { early, deep, delta } = row;
		expect(
			delta,
			`${name} SQLite rows grew linearly with retained history (early=${early}, deep=${deep}, delta=${delta})`
		).toBeLessThanOrEqual(8);
	}
}, 300_000);
