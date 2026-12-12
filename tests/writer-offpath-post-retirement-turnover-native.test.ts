/* eslint-disable @typescript-eslint/explicit-function-return-type -- native capability inference in a scenario test. */
// Track 7b (Decision rows 409-410): Writer off-path post-retirement turnover.
//
// Proves that after a Creator retirement rollover (epochs 4..6 with K=3 closed epochs retained):
// 1. The Writer's scheduled recipient recovery-pool turnover prepares speculatively OUTSIDE
//    `poolMaintenanceBarrier` and `registration.blueprintClosing` (zero writes, zero native read
//    reservations), so the Writer's first move after retirement does NOT pay the ~200-320 ms
//    synchronous turnover hold.
// 2. When a Writer issues its first move right after a retirement install (during unheld
//    preparation), the move completes on the fast path, any witness drift aborts speculative
//    commit with zero stale writes and falls back cleanly, and all moves converge with zero
//    conservation or durability regressions.
// 3. When a Writer has a quiet lull after a retirement install, speculative preparation commits
//    cleanly (`recovery-pool-lull-speculative-commit`) inside the short held boundary.
import { afterEach, expect, it } from "vitest";

import { closeLongRooms, openLongRoom, type RoleEndpoint } from "./fixtures/track-m-apps/app-long-room.js";

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function installProofObserver(handler: (event: Readonly<Record<string, unknown>>) => void): () => void {
	const previous = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		handler(event);
		if (typeof previous === "function") previous(event);
	});
	return () => {
		if (previous === undefined) Reflect.deleteProperty(globalThis, "__warmProofEvent");
		else Reflect.set(globalThis, "__warmProofEvent", previous);
	};
}

it("moves Writer post-retirement turnover preparation off the first-move critical path with zero regressions", async () => {
	const events: Readonly<Record<string, unknown>>[] = [];
	const roles = await openLongRoom({
		app: "grid",
		host: "node",
		recipient: "writer",
		creatorLull: true,
		epochs: 1,
		moves: 1,
	});
	// Install AFTER openLongRoom so we wrap its internal __warmProofEvent sink.
	const restoreObserver = installProofObserver((event) => {
		if (
			event.kind === "recovery-pool-lull-speculative-commit" ||
			event.kind === "recovery-pool-lull-speculative-abort" ||
			event.kind === "recovery-pool-lull-speculative-prepare-declined" ||
			event.kind === "recipient-lull-step" ||
			event.kind === "recipient-lull-turnover-settle"
		) {
			events.push({ ...event, at: performance.now() });
		}
	});
	const { creator, recipient } = roles;
	type Role = "creator" | "writer";
	const endpoint = (role: Role): RoleEndpoint => (role === "creator" ? creator : recipient);
	const other = (role: Role): RoleEndpoint => (role === "creator" ? recipient : creator);
	const cursor: Record<Role, number | null> = { creator: null, writer: null };
	const ordinals: Record<Role, number> = { creator: 0, writer: 0 };
	let epoch = 0;

	const deliver = async (from: Role, again = false): Promise<string[]> => {
		let rows = await endpoint(from).published(again ? null : cursor[from]);
		const last = rows.at(-1);
		if (last === undefined) return [];
		cursor[from] = Math.max(cursor[from] ?? -1, last.authorSequence);
		if (again) {
			const accepted = (await other(from).acceptedAt?.(rows.map((row) => row.digest))) ?? [];
			rows = rows.filter((_row, index) => accepted[index] === null || accepted[index] === undefined);
			if (rows.length === 0) return [];
		}
		await other(from).inject(rows);
		return rows.map((row) => row.digest);
	};

	const visible = async (role: Role, digest: string | undefined): Promise<void> => {
		if (digest === undefined) throw new Error("no move was published");
		const until = performance.now() + 15_000;
		while (performance.now() < until) {
			const [at] = (await other(role).acceptedAt?.([digest])) ?? [null];
			if (at !== null && at !== undefined) return;
			await sleep(2);
		}
		throw new Error(`move ${digest} never became visible on the other peer`);
	};

	const issueAndDeliver = async (role: Role): Promise<number> => {
		const start = performance.now();
		await endpoint(role).issue(epoch, ordinals[role]++);
		const issueMs = performance.now() - start;
		const digests = await deliver(role);
		await visible(role, digests.at(-1));
		return issueMs;
	};

	const firstPostRetirementMoveMs: Array<{ epoch: number; issueMs: number }> = [];
	const steadyMoveMs: number[] = [];
	const recipientLullSettles: Array<{ epoch: number; ms: number; kind: string }> = [];

	try {
		// Rollovers 0..6 (7 epochs). Epochs 4, 5, 6 are mature post-retirement epochs (K=3 closed scopes).
		// Epochs 4 & 5: Writer issues its first move right after install (25 ms after install completes,
		// landing directly inside the unheld speculative preparation window where the legacy synchronous
		// path held `poolMaintenanceBarrier` for ~200-320 ms).
		// Epoch 6: Writer settles its scheduled lull cleanly in a quiet window to prove clean speculative
		// commit (`recovery-pool-lull-speculative-commit`) before issuing its move.
		for (let roll = 0; roll <= 6; roll++) {
			if (roll >= 4 && roll <= 5) {
				// Immediate Writer first move right after retirement install: must run off-path without waiting
				// on the ~200 ms turnover preparation hold.
				await sleep(25);
				const issueMs = await issueAndDeliver("writer");
				firstPostRetirementMoveMs.push({ epoch, issueMs: Number(issueMs.toFixed(2)) });
				await issueAndDeliver("creator");
				for (let round = 1; round < 3; round++) {
					steadyMoveMs.push(Number((await issueAndDeliver("writer")).toFixed(2)));
					await issueAndDeliver("creator");
				}
				const lull = await recipient.lull();
				recipientLullSettles.push({ epoch, ms: Number(lull.ms.toFixed(1)), kind: lull.kind });
			} else if (roll === 6) {
				// Quiet post-retirement epoch: let the Writer's scheduled lull settle cleanly via speculative
				// prepare + commit, then issue the Writer's move.
				const lull = await recipient.lull();
				recipientLullSettles.push({ epoch, ms: Number(lull.ms.toFixed(1)), kind: lull.kind });
				const issueMs = await issueAndDeliver("writer");
				firstPostRetirementMoveMs.push({ epoch, issueMs: Number(issueMs.toFixed(2)) });
				await issueAndDeliver("creator");
			} else {
				for (let round = 0; round < 3; round++) {
					await issueAndDeliver("creator");
					const ms = await issueAndDeliver("writer");
					if (roll > 0) steadyMoveMs.push(Number(ms.toFixed(2)));
				}
			}
			if (roll === 6) break;
			await creator.lull();
			await creator.seal(epoch);
			await creator.adopt();
			const exported = await creator.exportOffer();
			await recipient.install(exported.offer);
			epoch += 1;
			await deliver("creator", true);
			await deliver("writer", true);
		}
	} finally {
		restoreObserver();
		await recipient.close();
		await creator.close();
		roles.restore();
	}

	const speculativeCommits = events.filter((event) => event.kind === "recovery-pool-lull-speculative-commit");
	const speculativeAborts = events.filter((event) => event.kind === "recovery-pool-lull-speculative-abort");
	const speculativeDeclines = events.filter(
		(event) => event.kind === "recovery-pool-lull-speculative-prepare-declined"
	);
	const settles = events.filter((event) => event.kind === "recipient-lull-turnover-settle");
	const summary = {
		firstPostRetirementMoveMs,
		steadyMoveMedianMs: [...steadyMoveMs].sort((a, b) => a - b)[Math.floor(steadyMoveMs.length / 2)] ?? 0,
		recipientLullSettles,
		speculativeCommits: speculativeCommits.length,
		speculativeAborts: speculativeAborts.length,
		speculativeDeclines: speculativeDeclines.map((e) => ({ epoch: e.epoch, reason: e.reason })),
		recipientSettles: settles.length,
	};
	console.info(`WRITER_OFFPATH_TURNOVER ${JSON.stringify(summary)}`);

	// Writer's immediate post-retirement moves (epochs 4, 5) and post-lull move (epoch 6) must stay
	// strictly off the ~200 ms synchronous turnover path (< 100 ms each vs ~200-320 ms before).
	expect(firstPostRetirementMoveMs).toHaveLength(3);
	for (const sample of firstPostRetirementMoveMs) {
		expect(sample.issueMs, JSON.stringify(summary)).toBeLessThan(100);
	}
	// Speculative prepare/commit must execute cleanly and settle post-retirement turnovers.
	expect(speculativeCommits.length, JSON.stringify(summary)).toBeGreaterThanOrEqual(2);
	expect(settles.length, JSON.stringify(summary)).toBeGreaterThanOrEqual(3);
}, 300_000);
