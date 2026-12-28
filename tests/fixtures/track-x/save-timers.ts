import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished } from "vitest";

import { holdNativeWriter } from "../../../packages/storage-node/src/internal/native-writer-gate.js";

// A room saves in the background: 10 ms after a write-behind move, and 50 ms after a strict move's publication
// mark. How many moves precede such a save depends on the load of the host, so a test that assumes "nothing was
// saved yet" or "nobody else commits" fails at random. These helpers let a test decide when the save runs and read
// what it saved. What may be assumed is stated in packages/node/formal/reserved-sequence-blocks.qnt (`gapExact`,
// `sendNeedsNoCommit`) and packages/storage-node/formal/node-room-single-commit-coordinator.qnt
// (`invOneTransactionPerStrictMove`).

/** The product function that arms the timer: write-behind rows, or strict moves' publication marks. */
type SaveTimerOwner = "scheduleWriteBehindFlush" | "schedulePendingPublishedFlush";

/** Longer than any test; the timer stays a genuine Node timer, so the product can clear and unref it. */
const NEVER_MS = 2 ** 31 - 1;

/**
 * Finds the code that called a replaced clock function, past the frames of this file (replacements may be stacked).
 * @returns The nearest outside caller's function name and file, each empty when unknown.
 */
function clockCaller(): Readonly<{ file: string; name: string }> {
	const prepare = Error.prepareStackTrace;
	try {
		Error.prepareStackTrace = (_error, sites): unknown => {
			const files = sites.map((site) => site.getFileName() ?? "");
			const caller = files.findIndex((file) => !file.includes("save-timers"));
			return { file: files[caller] ?? "", name: sites[caller]?.getFunctionName() ?? "" };
		};
		return new Error().stack as unknown as Readonly<{ file: string; name: string }>;
	} finally {
		Error.prepareStackTrace = prepare;
	}
}

/**
 * Takes a background save timer over for the rest of the test: it expires when the test says so, and only then.
 * @param owner - The product function that arms the timer.
 * @returns `delays` reports the requested delays of the currently armed timers in milliseconds.
 * `expire` runs the armed timer's callback now, and throws when none is armed (so that a renamed owner
 * cannot make the control silently empty). `release` expires what is still armed and gives the clock back.
 */
export function controlSaveTimer(
	owner: SaveTimerOwner
): Readonly<{ delays(): readonly number[]; expire(): void; release(): void }> {
	const { setTimeout: originalSet, clearTimeout: originalClear } = globalThis;
	const armed = new Map<unknown, { callback: () => void; delay: number }>();
	const controlledSet = (callback: () => void, delay?: number, ...args: unknown[]): unknown => {
		if (!clockCaller().name.endsWith(owner))
			return (originalSet as (...values: unknown[]) => unknown)(callback, delay, ...args);
		const timer = originalSet(() => undefined, NEVER_MS);
		armed.set(timer, { callback, delay: delay ?? 0 });
		return timer;
	};
	const expireAll = (): number => {
		const due = [...armed];
		armed.clear();
		for (const [timer, { callback }] of due) {
			originalClear(timer as NodeJS.Timeout);
			callback();
		}
		return due.length;
	};
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		globalThis.setTimeout = originalSet;
		globalThis.clearTimeout = originalClear;
		expireAll();
	};
	globalThis.setTimeout = controlledSet as unknown as typeof globalThis.setTimeout;
	globalThis.clearTimeout = ((timer?: NodeJS.Timeout) => {
		armed.delete(timer);
		originalClear(timer);
	}) as typeof globalThis.clearTimeout;
	onTestFinished(release);
	return Object.freeze({
		delays: (): readonly number[] => [...armed.values()].map(({ delay }) => delay),
		expire: (): void => {
			if (expireAll() === 0) throw new Error(`SAVE_TIMER_NOT_ARMED ${owner}`);
		},
		release,
	});
}

/**
 * Polls until a condition holds.
 * @param what - Names the condition in the failure.
 * @param holds - The condition.
 */
export async function eventually(what: string, holds: () => boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!holds()) {
		if (Date.now() > deadline) throw new Error(`NEVER_HAPPENED ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

/** One author's rows in one fixture peer's issuance database. */
export interface OwnRows {
	readonly author: string;
	readonly directory: string;
	readonly layout: "legacy-six-store" | "room-database";
	readonly objectId: string;
	readonly peer: number;
}

function issuanceFile({ directory, layout, peer }: OwnRows): string {
	const family = layout === "room-database" ? "room-database" : "issuance";
	const key = createHash("sha256")
		.update(JSON.stringify([family, `peer-${peer}`]))
		.digest("hex");
	return join(directory, `${key}.sqlite${layout === "room-database" ? "" : ".drp-issuance-v1.sqlite"}`);
}

/**
 * Holds the peer's issuance writer, as a read reservation does: every save waits until the release. The product gives
 * a waiting save up after 1 s, which a loaded host can spend before the test releases it, so that limit does not
 * expire during the hold.
 * @param rows - The peer's own rows.
 * @returns The idempotent release.
 */
export function holdSaves(rows: OwnRows): () => void {
	const free = holdNativeWriter(
		rows.layout === "room-database" ? `${issuanceFile(rows)}.issuance.rsv.lock` : issuanceFile(rows)
	);
	const originalSet = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]): unknown =>
		(originalSet as (...values: unknown[]) => unknown)(
			callback,
			clockCaller().file.includes("native-writer-gate") ? NEVER_MS : delay,
			...args
		)) as unknown as typeof globalThis.setTimeout;
	let released = false;
	return (): void => {
		if (released) return;
		released = true;
		globalThis.setTimeout = originalSet;
		free();
	};
}

function query<T>(rows: OwnRows, sql: string): T[] {
	const prefix = rows.layout === "room-database" ? "issuance_" : "";
	const database = new DatabaseSync(issuanceFile(rows), { readOnly: true });
	try {
		return database.prepare(sql.replaceAll("$", prefix)).all(rows.objectId, rows.author) as T[];
	} finally {
		database.close();
	}
}

/**
 * The author sequences that are durably saved, read from the database file itself.
 * @param rows - The peer's own rows.
 * @returns The sequences, ascending.
 */
export const savedSequences = (rows: OwnRows): number[] =>
	query<{ author_sequence: number }>(
		rows,
		"SELECT author_sequence FROM $issued_records WHERE object_id=? AND author=? ORDER BY author_sequence"
	).map((row) => row.author_sequence);

/**
 * The gap record a crashed author owes, derived from what the crash left on disk (`gapExact`): it starts at the
 * first sequence that is not saved, wherever in the block that is, and ends at the end of the reserved block.
 * @param rows - The crashed peer's own rows.
 * @returns The owed range, `to` exclusive.
 */
export function owedGapOnDisk(rows: OwnRows): Readonly<{ from: number; to: number }> {
	const saved = savedSequences(rows);
	const hole = saved.findIndex((sequence, index) => sequence !== index);
	expect(hole, "the saved rows are contiguous: a save never skips an earlier unsaved row").toBe(-1);
	const [lineage] = query<{ next: number }>(rows, "SELECT next FROM $lineages WHERE object_id=? AND author=?");
	return Object.freeze({ from: saved.length, to: lineage?.next ?? Number.NaN });
}
