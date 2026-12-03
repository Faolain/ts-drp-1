// RED (count-based, engine-timing independent): a steady received turnover pass falls back to the
// held, native-page journal classification because of closed scopes it already drained.
//
// A member's received recovery turnover pass (creator-adoption.ts runReceivedRecoveryTurnoverPass)
// plans retention from the ledger. Its journal classifier is detached (pure over the boundary's
// captured complete journal image) when canPrepareClosedJournalDetails proves no native page is
// needed, otherwise held (it reads journal readiness and pages under the close lifetime). Once a
// closed scope's rows were collected, only its signed header and high watermark remain (its closed
// membership carrier is stripped with the rows) and the captured image holds none of its entries.
// Such a scope has neither carrier nor authority, so it trips the f4 exit and every later steady
// pass takes the held fallback, whose readiness read for that scope only refuses: the scope is
// retained either way. Measured on Chromium at 4x (Track 50 T1, diag/t50-f4-split-20261202,
// .logs/realtime-resume-2026-11-10/gate-t50f4-w4-e1): f4 in 40 of 41 ledger passes; in this host
// (diag/t50-f3-carrier-20261202, .logs/realtime-resume-2026-11-10/rxt-pass-cost/f3/f3-diag3.log)
// every steady ledger pass is held and its readiness reads return !ok for epochs 0..2.
//
// Observed with the reconciliation's own classification report (`__warmProofEvent`,
// "closed-classification-preparation-*", observation only) on the browser room database with
// retention over fake-indexeddb (what a new Grid room opens on): each reconciliation runs in its
// own async context, so a report belongs to the pass that made it, never to the creator's work
// interleaved in the same process.
//
// Expected at the RED commit: every steady ledger pass declines the detached classification.
// The image-holds-entries case (a drained scope whose image again holds rows is classified from
// those rows) is packages/node/tests/creator-journal-drained-scope.test.ts.
// Model: packages/node/formal/turnover-drained-scope-detached.qnt.
import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";

import { closeLongRooms, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";
import type * as RollbackData from "../packages/node/src/internal/creator-closed-rollback-data.js";

const EPOCHS = 6;
const MOVES = 3;
// Epochs 1 and 2 still fill the retention window; steady state from the third epoch on.
const STEADY_FROM = 3;

interface Pass {
	readonly seq: number;
	epoch: number | undefined;
	acquisition: unknown;
	readonly classifications: { kind: string; path: unknown; reason: unknown }[];
}

const probe = vi.hoisted(() => ({
	passes: [] as unknown[],
	current: undefined as undefined | (() => unknown),
}));

// Each reconciliation runs in its own async context (one AsyncLocalStorage per test process).
vi.mock("../packages/node/src/internal/creator-closed-rollback-data.js", async (importOriginal) => {
	const original = await importOriginal<typeof RollbackData>();
	const { AsyncLocalStorage } = await import("node:async_hooks");
	const storage = new AsyncLocalStorage<unknown>();
	probe.current = (): unknown => storage.getStore();
	return {
		...original,
		reconcileCreatorReceivedSnapshotRecoveryRoles: (
			...args: Parameters<typeof original.reconcileCreatorReceivedSnapshotRecoveryRoles>
		): ReturnType<typeof original.reconcileCreatorReceivedSnapshotRecoveryRoles> => {
			const pass: Pass = { seq: probe.passes.length, epoch: undefined, acquisition: undefined, classifications: [] };
			probe.passes.push(pass);
			return storage.run(pass, () => original.reconcileCreatorReceivedSnapshotRecoveryRoles(...args));
		},
	};
});

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
});

it("a steady received turnover pass classifies its closed journal detached", async () => {
	// The reconciliation's own reports: its classification form, its epoch and where its facts came from.
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "__warmProofEvent");
	let inner: unknown;
	Object.defineProperty(globalThis, "__warmProofEvent", {
		configurable: true,
		get: (): unknown =>
			typeof inner === "function"
				? (event: unknown): unknown => {
						const pass = probe.current?.() as Pass | undefined;
						const e = event as Record<string, unknown> | null;
						if (pass !== undefined && e !== null && typeof e === "object") {
							if (e.kind === "room-retention-pass") {
								if (typeof e.epoch === "number") pass.epoch = e.epoch;
								pass.acquisition = e.acquisition;
							}
							if (typeof e.kind === "string" && e.kind.startsWith("closed-classification-preparation-"))
								pass.classifications.push({ kind: e.kind, path: e.path, reason: e.reason });
						}
						return (inner as (event: unknown) => unknown)(event);
					}
				: inner,
		set: (value: unknown): void => {
			inner = value;
		},
	});
	try {
		await runLongRoom({
			app: "grid",
			host: "room-retention",
			recipient: "writer",
			creatorLull: true,
			epochs: EPOCHS,
			moves: MOVES,
		});
	} finally {
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, "__warmProofEvent");
		else Object.defineProperty(globalThis, "__warmProofEvent", descriptor);
	}
	const rows = (probe.passes as Pass[]).map((pass) => ({
		seq: pass.seq,
		epoch: pass.epoch,
		acquisition: pass.acquisition,
		detached: pass.classifications.filter((c) => c.kind === "closed-classification-preparation-detached").length,
		declined: pass.classifications.filter((c) => c.kind === "closed-classification-preparation-declined").length,
		reasons: pass.classifications.flatMap((c) => (c.reason === undefined ? [] : [c.reason])),
	}));
	for (const row of rows) console.info(`TURNOVER_DRAINED_SCOPE ${JSON.stringify(row)}`);
	const steady = rows.filter((row) => row.acquisition === "ledger" && (row.epoch ?? 0) >= STEADY_FROM);
	// Precondition: the member's steady passes took the ledger path (what the gate's passes take)
	// and each classified its journal once.
	expect(steady.length, JSON.stringify(rows)).toBeGreaterThanOrEqual(EPOCHS - STEADY_FROM);
	expect(
		steady.every((row) => row.detached + row.declined === 1),
		JSON.stringify(steady)
	).toBe(true);
	// RED: no steady pass falls back to the held, native-page classification.
	expect(
		steady.map((row) => ({ seq: row.seq, epoch: row.epoch, declined: row.declined })),
		JSON.stringify(steady)
	).toEqual(steady.map((row) => ({ seq: row.seq, epoch: row.epoch, declined: 0 })));
}, 1_800_000);
