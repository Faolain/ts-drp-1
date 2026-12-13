// RED (count-based, engine-timing independent): one received turnover reconciliation decodes the
// same exact bytes again and again.
//
// A member's received recovery turnover pass (creator-adoption.ts runReceivedRecoveryTurnoverPass)
// seals one census and runs one reconciliation (reconcileCreatorReceivedSnapshotRecoveryRoles). On
// the room database with retention the reconciliation takes the ledger path: it plans retention
// from the ledger (authenticating the retained generations, cuts and recovery-role certificate,
// classifying the closed journal) and applies it (step A plan, floor fence, step B re-plan). Each
// epoch adds one generation and one scope, yet every pass decodes the whole retained window several
// times over. Measured on Chromium at 4x (Track 50 T1, diag/rxt-pass-cost-2-20261202 21bfb9c73,
// .logs/realtime-resume-2026-11-10/gate-t50pc2-w4-e*): about 6.4 MB decoded per pass, of which
// about 6.0 MB repeats bytes the same pass already decoded (distinct: about 350 KB).
//
// Parsing is a pure function of the exact bytes (and limits), so within one pass a byte string
// needs decoding once. The pass's checks stay as they are: every native read, every exact-byte
// comparison, every authentication and every charge (G5, G9, G10, G22); only the repeated parse of
// identical bytes goes.
//
// Observed with the codec's measurement seam (`observeCanonicalCalls`, never authority) on the
// browser room database with retention over fake-indexeddb (what a new Grid room opens on): each
// reconciliation runs in its own async context, so a decode belongs to the pass whose work issued
// it, never to the creator's work interleaved in the same process.
//
// Expected at the RED commit: every steady ledger pass decodes some exact bytes more than once.
// Model: packages/node/formal/turnover-pass-exact-bytes.qnt.
import "fake-indexeddb/auto";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

import { closeLongRooms, runLongRoom } from "./fixtures/track-m-apps/app-long-room.js";
import type * as RollbackData from "../packages/node/src/internal/creator-closed-rollback-data.js";

const EPOCHS = 6;
const MOVES = 3;
// Epochs 1 and 2 still fill the retention window; steady state from the third epoch on.
const STEADY_FROM = 3;
// Verbose: the top repeated decode and encode call sites per pass.
const VERBOSE = process.env.TURNOVER_EXACT_BYTES_VERBOSE === "1";

interface Tally {
	calls: number;
	bytes: number;
	repeatCalls: number;
	repeatBytes: number;
}
interface Pass {
	readonly seq: number;
	epoch: number | undefined;
	acquisition: unknown;
	readonly decode: Tally;
	readonly encode: Tally;
	readonly seen: Record<"decode" | "encode", Set<string>>;
	readonly sites: Map<string, { calls: number; bytes: number }>;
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
			const tally = (): Tally => ({ calls: 0, bytes: 0, repeatCalls: 0, repeatBytes: 0 });
			const pass = {
				seq: probe.passes.length,
				epoch: undefined,
				acquisition: undefined,
				decode: tally(),
				encode: tally(),
				seen: { decode: new Set<string>(), encode: new Set<string>() },
				sites: new Map(),
			};
			probe.passes.push(pass);
			return storage.run(pass, () => original.reconcileCreatorReceivedSnapshotRecoveryRoles(...args));
		},
	};
});

afterEach(async () => {
	observeCanonicalCalls(undefined);
	expect(await closeLongRooms()).toEqual([]);
});

/**
 * The first product frames below the codec, for the verbose call-site breakdown.
 * @returns The frames, innermost first.
 */
function site(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 14;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	return stack
		.split("\n")
		.slice(1)
		.map((line) => line.trim())
		.filter((line) => !line.includes("received-turnover-pass-exact-bytes") && !line.includes("/canonical/"))
		.slice(0, 5)
		.map((line) =>
			line
				.replace(/^at /u, "")
				.replace(/\(.*\/packages\//u, "(")
				.replace(/\(file:\/\/.*\/packages\//u, "(")
		)
		.join(" < ");
}

it("a steady received turnover pass decodes each exact byte string once", async () => {
	observeCanonicalCalls((kind, byteLength, bytes): void => {
		const pass = probe.current?.() as Pass | undefined;
		if (pass === undefined) return;
		const key = createHash("sha256").update(bytes).digest("base64");
		const tally = pass[kind];
		tally.calls++;
		tally.bytes += byteLength;
		if (pass.seen[kind].has(key)) {
			tally.repeatCalls++;
			tally.repeatBytes += byteLength;
			if (VERBOSE) {
				const at = `${kind} ${site()}`;
				const row = pass.sites.get(at) ?? { calls: 0, bytes: 0 };
				row.calls++;
				row.bytes += byteLength;
				pass.sites.set(at, row);
			}
		} else pass.seen[kind].add(key);
	});
	// The reconciliation's own retention report names its epoch and where its facts came from.
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "__warmProofEvent");
	let inner: unknown;
	Object.defineProperty(globalThis, "__warmProofEvent", {
		configurable: true,
		get: (): unknown =>
			typeof inner === "function"
				? (event: unknown): unknown => {
						const pass = probe.current?.() as Pass | undefined;
						const e = event as Record<string, unknown> | null;
						if (pass !== undefined && e !== null && typeof e === "object" && e.kind === "room-retention-pass") {
							if (typeof e.epoch === "number") pass.epoch = e.epoch;
							pass.acquisition = e.acquisition;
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
		observeCanonicalCalls(undefined);
		if (descriptor === undefined) Reflect.deleteProperty(globalThis, "__warmProofEvent");
		else Object.defineProperty(globalThis, "__warmProofEvent", descriptor);
	}
	const kb = (bytes: number): number => Math.round(bytes / 1024);
	const rows = (probe.passes as Pass[]).map((pass) => ({
		seq: pass.seq,
		epoch: pass.epoch,
		acquisition: pass.acquisition,
		decodes: pass.decode.calls,
		decodeKB: kb(pass.decode.bytes),
		repeatDecodes: pass.decode.repeatCalls,
		repeatDecodeKB: kb(pass.decode.repeatBytes),
		encodes: pass.encode.calls,
		encodeKB: kb(pass.encode.bytes),
		repeatEncodes: pass.encode.repeatCalls,
		repeatEncodeKB: kb(pass.encode.repeatBytes),
	}));
	for (const row of rows) console.info(`TURNOVER_EXACT_BYTES ${JSON.stringify(row)}`);
	if (VERBOSE)
		for (const pass of probe.passes as Pass[])
			for (const [at, row] of [...pass.sites].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 25))
				console.info(`TURNOVER_EXACT_BYTES_SITE ${pass.seq} ${row.calls} ${kb(row.bytes)}KB ${at}`);
	const steady = rows.filter((row) => row.acquisition === "ledger" && (row.epoch ?? 0) >= STEADY_FROM);
	// Precondition: the member's steady passes took the ledger path (what the gate's passes take).
	expect(steady.length, JSON.stringify(rows)).toBeGreaterThanOrEqual(EPOCHS - STEADY_FROM);
	// RED: no exact byte string is decoded twice in one steady pass.
	expect(
		steady.map((row) => ({ seq: row.seq, epoch: row.epoch, repeatDecodes: row.repeatDecodes })),
		JSON.stringify(steady)
	).toEqual(steady.map((row) => ({ seq: row.seq, epoch: row.epoch, repeatDecodes: 0 })));
}, 1_800_000);
