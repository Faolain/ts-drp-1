import { expect, type Page } from "@playwright/test";

import type { ArenaCellInput } from "../../../examples/threejs-arena/src/arena-blocks";

export const intervalMs = 2600;
export const target = 300;

export interface Confirmation {
	epoch: number;
	cell: ArenaCellInput;
	due: number;
	before: number;
	after: number;
}

/**
 * Alternate writers and confirm all markers on both replicas after every seal.
 * @param pages - Creator and member in player order.
 * @param start - Browser timestamp of the first scheduled control.
 * @param changes - Retains confirmed writes if a later checkpoint fails.
 * @returns Individual write, seal and convergence timings.
 */
export async function checkpointSession(
	pages: Page[],
	start: number,
	changes: Confirmation[]
): Promise<Confirmation[]> {
	const markers: ArenaCellInput[] = [];

	for (let i = 1; i <= target; i++) {
		const seat = (i - 1) % 2;
		const due = start + i * intervalMs;
		const edit = await pages[seat].evaluate(
			async ({ i, seat, due }) => {
				const now = (): number => performance.timeOrigin + performance.now();
				while (now() < due) await new Promise((r) => setTimeout(r, due - now()));
				const before = now();
				const row = window.coop.lastAimRow;
				if (row < 0) throw new Error("No controls for checkpoint " + i);
				const cell: ArenaCellInput = {
					x: (i - 1) % 24,
					z: Math.floor((i - 1) / 24),
					height: 1 + (row % 4),
					style: seat ? "amber" : "cyan",
				};
				const out = await window.coop.bridge.placeCell(cell);
				return { cell, before, issued: now(), out };
			},
			{ i, seat, due }
		);
		markers.push(edit.cell);
		if (seat)
			await expect
				.poll(() => pages[0].evaluate(async () => (await window.coop.bridge.refresh()).blocks.length), {
					timeout: 20000,
					intervals: [40, 80, 125, 250],
				})
				.toBe(i);
		const result = await pages[0].evaluate(() => window.coop.bridge.triggerRollover());
		expect(result.epoch).toBe(i);
		const observed = await Promise.all(
			pages.map((page, replica) =>
				page.evaluate(
					async ({ i, markers, replica }) => {
						const now = (): number => performance.timeOrigin + performance.now();
						const deadline = now() + 30000;
						for (;;) {
							const snap = await window.coop.bridge.refresh();
							if (snap.epoch === i) {
								const lookup = new Map(snap.blocks.map((b) => [b.x + "," + b.z, b]));
								if (
									snap.blocks.length !== i ||
									!markers.every((m) => {
										const b = lookup.get(m.x + "," + m.z);
										return b && b.style === m.style && b.height === m.height;
									})
								)
									throw new Error("Projection mismatch at " + i + ", have " + snap.blocks.length);
								return { epoch: snap.epoch, blocks: snap.blocks.length, at: now() };
							}
							if (snap.epoch > i || now() > deadline)
								throw new Error(
									`Seat ${replica} expected epoch ${i}, has ${snap.epoch} with ${snap.blocks.length} blocks`
								);
							await new Promise((r) => setTimeout(r, 70));
						}
					},
					{ i, markers, replica }
				)
			)
		);
		const after = Math.max(...observed.map((s) => s.at));
		const entry = {
			i,
			seat,
			due,
			at: Math.round(after - start),
			took: Math.round(after - edit.before),
			...edit,
			...result,
			observed,
			after,
		};
		changes.push(entry);
		if (i % 10 === 0)
			console.log(
				"Verified epoch",
				i,
				"elapsed ms",
				entry.at,
				"storage",
				await Promise.all(pages.map((page) => page.evaluate(async () => (await navigator.storage.estimate()).usage)))
			);
	}
	return changes;
}
