import { expect, type Page, type TestInfo } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { naturalSession } from "./natural";
import { latency, tickMs, ticks, width } from "../driver";
import { checkpointSession, type Confirmation, savePartial } from "../endurance";
import type {} from "../../../../examples/threejs-arena/e2e/crimson";

/**
 * Drive one Chromium window with Playwright input events throughout the match.
 * @param page - Local input surface.
 * @param seat - Zero-based player index.
 * @param start - Shared epoch in milliseconds.
 */
async function drive(page: Page, seat: number, start: number): Promise<void> {
	const wait = (at: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, start + at - Date.now()));
	const cycle = seat ? ["a", "w", "d", "s"] : ["d", "s", "a", "w"];
	for (let i = 0; i < 32; i++) {
		await wait(i * 1000 + 100);
		// Take two strides per side. Turning after every stride can leave both
		// players surrounded and end survival before all 2,050 ticks are drawn.
		const key = cycle[Math.floor(i / 2) % cycle.length];
		const angle = (i * Math.PI) / 5 + seat * Math.PI;
		await page.keyboard.down(key);
		await page.mouse.move(512 + 310 * Math.cos(angle), 384 + 300 * Math.sin(angle));
		await page.mouse.down();
		await wait(i * 1000 + 820);
		await page.keyboard.up(key);
		await page.mouse.up();
	}
}

/**
 * Exercise both players without recorded inputs and verify both renders.
 * @param pages - Enrolled peers immediately after the gesture checks.
 * @param info - Output directory for graphics and timing evidence.
 * @param shared - Whether both kinds of input travel in the same room.
 * @param saveRemote - Collect remote clocks and the member render log before the audit.
 */
export async function fresh(
	pages: Page[],
	info: TestInfo,
	shared: boolean,
	saveRemote: () => Promise<void>
): Promise<void> {
	const cwd = process.env.CRIMSON_ROOT;
	if (!cwd) throw new Error("Missing CRIMSON_ROOT");
	const start = await pages[0].evaluate(() => performance.timeOrigin + performance.now() + 2000);
	const matches = Promise.all(
		pages.map((page, seat) =>
			page.evaluate(
				async ({ start, seat, ticks, period, width }) => {
					const keys = new Set<string>();
					let fire = false,
						pressed = false,
						x = 512,
						y = 384,
						next = 0;
					const events: { type: string; key: string; at: number; tick: number; x: number; y: number }[] = [];
					const listen = (e: KeyboardEvent | PointerEvent): void => {
						// Replace the preflight gesture handlers only during continuous play.
						e.stopImmediatePropagation();
						if (e instanceof KeyboardEvent) {
							if (e.type === "keydown") keys.add(e.code);
							else keys.delete(e.code);
						} else {
							if (e.type === "pointerdown") fire = pressed = true;
							if (e.type === "pointerup") fire = false;
							x = e.clientX;
							y = e.clientY;
						}
						events.push({
							type: e.type,
							key: e instanceof KeyboardEvent ? e.code : "",
							at: performance.timeOrigin + e.timeStamp - (window.coop.clockOffset ?? 0),
							tick: next,
							x,
							y,
						});
					};
					const eventTypes = ["keydown", "keyup", "pointerdown", "pointerup", "pointermove"] as const;
					const bytes = new Uint8Array(ticks * width);
					const view = new DataView(bytes.buffer);
					window.coop.freshTrace = (): unknown => ({ events, sent: Array.from(bytes.subarray(0, next * width)) });
					const source = {
						ticks,
						capture(tick: number): Uint8Array {
							if (tick !== next) throw new Error("Skipped local input");
							const from = tick * width;
							// Crimson's packed mouse aim, static movement, explicit move keys.
							const flags =
								0x1508 |
								Number(fire) |
								(Number(pressed) << 1) |
								(Number(keys.has("KeyW")) << 4) |
								(Number(keys.has("KeyS")) << 5) |
								(Number(keys.has("KeyA")) << 6) |
								(Number(keys.has("KeyD")) << 7);
							view.setFloat32(from + 8, x, true);
							view.setFloat32(from + 12, y, true);
							view.setUint32(from + 16, flags, true);
							pressed = false;
							next++;
							return bytes.subarray(from, from + width);
						},
					};
					for (const name of eventTypes) window.addEventListener(name, listen, true);
					try {
						const sample = await window.coop.play(source, start, period, seat);
						return { ...sample, sent: Array.from(bytes), events };
					} finally {
						for (const name of eventTypes) window.removeEventListener(name, listen, true);
					}
				},
				{ start, seat, ticks, period: tickMs, width }
			)
		)
	);
	const players = Promise.all(pages.map((page, seat) => drive(page, seat, start)));
	const confirmed: Confirmation[] = [];
	const natural = process.env.CRIMSON_NATURAL === "1";
	const writes = natural ? naturalSession(pages, start, confirmed) : checkpointSession(pages, start, confirmed, false);
	const [samples, changes] = await Promise.all([matches, writes, players]).catch(async (error: unknown) => {
		await savePartial(pages, info, start, 1, shared, confirmed, error);
		throw error;
	});
	const path = info.outputPath("fresh.json");
	await writeFile(path, JSON.stringify({ start, tickMs, samples, changes, natural }));
	await saveRemote();
	if (!natural) expect(changes.map((change) => change.epoch)).toEqual([1, 2, 3, 4]);
	const states = await Promise.all(pages.map((page) => page.evaluate(() => window.coop.bridge.refresh())));
	for (const [seat, sample] of samples.entries()) {
		const other = samples[1 - seat];
		expect(Buffer.from(sample.controls).equals(Buffer.from(other.sent))).toBe(true);
		const state = states[seat];
		expect(state.epoch).toBe(natural ? states[0].epoch : 4);
		expect(state.epoch).toBeGreaterThan(0);
		expect(state.blocks).toHaveLength(natural ? 48 : 4);
		for (const change of changes) expect(state.blocks).toContainEqual(expect.objectContaining({ ...change.cell }));
		const scheduled = latency(sample.ready.map((at, i) => at - start - i * tickMs));
		const delivery = latency(sample.arrived.map((at, i) => at - other.captured[i]));
		const usable = latency(sample.ready.map((at, i) => at - other.captured[i]));
		console.log("Fresh inputs", JSON.stringify({ seat, scheduled, delivery, usable }));
		expect.soft(scheduled.p95).toBeLessThanOrEqual(50);
		expect.soft(scheduled.p99).toBeLessThanOrEqual(100);
		expect.soft(scheduled.max).toBeLessThanOrEqual(200);
	}
	console.log(
		execFileSync(resolve(cwd, ".venv/bin/python"), [resolve(import.meta.dirname, "audit.py"), path], {
			cwd,
			encoding: "utf8",
		})
	);
}
