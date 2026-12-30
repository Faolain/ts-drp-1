import { expect, type Page, type TestInfo } from "@playwright/test";
import { writeFile } from "node:fs/promises";

import { tickMs, ticks } from "./driver";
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
 * Confirm every marker on both replicas after each seal, alternating writers in continuous play.
 * @param pages - Creator and member in player order.
 * @param start - Browser timestamp of the first scheduled control.
 * @param changes - Retains confirmed writes if a later checkpoint fails.
 * @param long - Run the continuous schedule instead of the four creator edits.
 * @returns Individual write, seal and convergence timings.
 */
export async function checkpointSession(
	pages: Page[],
	start: number,
	changes: Confirmation[],
	long: boolean
): Promise<Confirmation[]> {
	if (long) return runEdits(pages, start, changes, long);
	// Compare browser timestamps to the exact scheduled end. Leave a short margin
	// for Playwright to return the observation, even if a worker RPC never settles.
	const end = start + ticks * tickMs;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const stalled = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error("Missing checkpoint confirmation by the end of play")),
				end - Date.now() + 1000
			);
		});
		const confirmed = await Promise.race([runEdits(pages, start, changes, long), stalled]);
		for (const edit of confirmed) {
			if (edit.after >= end) throw new Error("Late checkpoint confirmation at epoch " + edit.epoch);
		}
		return confirmed;
	} finally {
		clearTimeout(timer);
	}
}

async function runEdits(pages: Page[], start: number, changes: Confirmation[], long: boolean): Promise<Confirmation[]> {
	const markers: ArenaCellInput[] = [];

	for (let i = 1; i <= (long ? target : 4); i++) {
		const seat = long ? (i - 1) % 2 : 0;
		const due = start + i * (long ? intervalMs : 6400);
		const edit = await pages[seat].evaluate(
			async ({ i, seat, due, long }) => {
				const now = (): number => performance.timeOrigin + performance.now() - (window.coop.clockOffset ?? 0);
				while (now() < due) await new Promise((r) => setTimeout(r, Math.ceil(due - now())));
				const before = now();
				const row = window.coop.lastAimRow;
				if (row < 0) throw new Error("No controls for checkpoint " + i);
				const cell: ArenaCellInput = long
					? {
							x: (i - 1) % 24,
							z: Math.floor((i - 1) / 24),
							height: 1 + (row % 4),
							style: seat ? "amber" : "cyan",
						}
					: { x: i, z: row, height: 1, style: "cyan" };
				const out = await window.coop.bridge.placeCell(cell);
				return { cell, before, issued: now(), out };
			},
			{ i, seat, due, long }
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
						const now = (): number => performance.timeOrigin + performance.now() - (window.coop.clockOffset ?? 0);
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
			...(!long && { z: edit.cell.z }),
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

/**
 * Retain evidence on failure without asking the blocked worker for another refresh.
 * @param pages - Creator and member in player order.
 * @param info - Playwright output directory.
 * @param start - First scheduled tick.
 * @param rounds - Scheduled match count.
 * @param shared - Whether inputs and world edits use the same room.
 * @param confirmed - Confirmed edits before the interruption.
 * @param error - Original error, rethrown by the caller.
 */
export async function savePartial(
	pages: Page[],
	info: TestInfo,
	start: number,
	rounds: number,
	shared: boolean,
	confirmed: Confirmation[],
	error: unknown
): Promise<void> {
	// Use cached views. A blocked room worker cannot answer another refresh.
	const partial = await Promise.all(
		pages.map((page) =>
			page
				.evaluate(() => {
					const view = window.coop.bridge.snapshot();
					return {
						epoch: view.epoch,
						blocks: view.blocks.length,
						peers: view.connectedRoomPeers.length,
						rollover: view.rolloverStatus,
						timing: window.coop.timing,
						fresh: window.coop.freshTrace?.(),
						natural: window.naturalTrace?.(),
					};
				})
				.catch(() => null)
		)
	);
	await writeFile(
		info.outputPath("input-timing-incomplete.json"),
		JSON.stringify({
			complete: false,
			error: String(error),
			start,
			tickMs,
			rounds,
			shared,
			confirmed,
			partial,
		})
	).catch((failure: unknown) => console.warn("Cannot save partial timings", failure));
}
