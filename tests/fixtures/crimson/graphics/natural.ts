import { expect, type Page } from "@playwright/test";

import type { ArenaCellInput } from "../../../../examples/threejs-arena/src/arena-blocks";
import { tickMs, ticks } from "../driver";
import type { Confirmation } from "../endurance";

declare global {
	interface Window {
		naturalTrace?(): unknown;
	}
}

/**
 * Alternate players at half-second intervals. Record visibility from the same
 * projections the UI sees. Neither player waits for the other or forces a seal.
 * @param pages - Enrolled creator and member.
 * @param start - First scheduled input on the creator clock.
 * @param changes - Confirmed placements for failure diagnostics.
 * @returns Timings in scheduled order with both observation clocks.
 */
export async function naturalSession(pages: Page[], start: number, changes: Confirmation[]): Promise<Confirmation[]> {
	const count = 48;
	const end = start + ticks * tickMs;
	const replicas = await Promise.all(
		pages.map((page, seat) =>
			page.evaluate(
				async ({ start, seat, count, end }) => {
					const { bridge } = window.coop;
					const now = (): number => performance.timeOrigin + performance.now() - (window.coop.clockOffset ?? 0);
					const seen = new Map<number, { at: number; epoch: number; cell: ArenaCellInput }>();
					const epochs: { epoch: number; at: number }[] = [];
					const attempts: { i: number; due: number; before: number; issued?: number }[] = [];
					window.naturalTrace = (): unknown => ({ epochs, attempts, seen: Array.from(seen.entries()) });
					const stop = bridge.onProjection((snapshot) => {
						if (snapshot.epoch !== epochs.at(-1)?.epoch) epochs.push({ epoch: snapshot.epoch, at: now() });
						for (const { x, z, height, style } of snapshot.blocks) {
							const i = z * 24 + x;
							if (!seen.has(i)) seen.set(i, { at: now(), epoch: snapshot.epoch, cell: { x, z, height, style } });
						}
					});
					let timeout: ReturnType<typeof setTimeout> | undefined;
					try {
						const placements = Array.from({ length: count / 2 }, async (_, n) => {
							const i = 2 * n + seat;
							const due = start + 1000 + i * 500;
							while (now() < due) await new Promise((r) => setTimeout(r, Math.ceil(due - now())));
							const row = window.coop.lastAimRow;
							if (row < 0) throw new Error("No controls for placement " + i);
							const cell: ArenaCellInput = {
								x: i % 24,
								z: Math.floor(i / 24),
								height: 1 + (row % 4),
								style: seat ? "amber" : "cyan",
							};
							const epoch = bridge.snapshot().epoch;
							const before = now();
							const attempt = { i, due, before, issued: undefined as number | undefined };
							attempts.push(attempt);
							const out = await bridge.placeCell(cell);
							attempt.issued = now();
							return { i, seat, due, cell, epoch, before, issued: attempt.issued, out };
						});
						const deadline = new Promise<never>((_, reject) => {
							timeout = setTimeout(
								() => reject(new Error("Unfinished natural placements for seat " + seat)),
								end - now()
							);
						});
						const edits = await Promise.race([Promise.all(placements), deadline]);
						while (seen.size < count || bridge.snapshot().epoch < 1) {
							if (now() >= end) break;
							await new Promise((r) => setTimeout(r, 50));
						}
						return { edits, epochs, seen: Array.from(seen.entries()), epoch: bridge.snapshot().epoch, at: now() };
					} finally {
						clearTimeout(timeout);
						stop();
					}
				},
				{ start, seat, count, end }
			)
		)
	);
	console.log("Natural world epochs", JSON.stringify(replicas.map((replica) => replica.epochs)));
	const observations = replicas.map((replica) => new Map(replica.seen));
	for (const edit of replicas.flatMap((replica) => replica.edits).sort((a, b) => a.i - b.i)) {
		const observed = observations.map((log) => {
			const hit = log.get(edit.i);
			if (!hit) throw new Error("Missing placement " + edit.i);
			expect(hit.cell).toEqual(edit.cell);
			return hit;
		});
		const bothSeen = Math.max(...observed.map((hit) => hit.at));
		const after = Math.max(edit.issued, bothSeen);
		const entry = { ...edit, observed, bothSeen, after };
		changes.push(entry);
		expect(after).toBeLessThan(end);
	}
	for (const replica of replicas) {
		expect(replica.edits.some((edit) => edit.epoch === 0)).toBe(true);
		expect(replica.edits.some((edit) => edit.epoch > 0)).toBe(true);
		expect(replica.epoch).toBe(replicas[0].epoch);
		expect(replica.at).toBeLessThan(end);
	}
	expect(changes).toHaveLength(count);
	return changes;
}
