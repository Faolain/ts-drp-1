import { expect, type Page, test } from "@playwright/test";

import type { ArenaDebugApi, ArenaPageTelemetry } from "../src/arena-page";
import type { ArenaSnapshot } from "../src/arena-room";

async function openArenaPage(page: Page, errors: string[]): Promise<void> {
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});
	await page.goto("/");
	await page.waitForFunction(
		() => Boolean((window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__),
		undefined,
		{ timeout: 90_000 }
	);
}

async function readTelemetry(page: Page): Promise<ArenaPageTelemetry> {
	return page.evaluate(() => {
		const api = window.__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("arena debug API missing");
		return api.telemetry();
	});
}

async function readSnapshot(page: Page, refresh = false): Promise<ArenaSnapshot> {
	return page.evaluate((shouldRefresh) => {
		const api = window.__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("arena debug API missing");
		return shouldRefresh ? api.refresh() : Promise.resolve(api.snapshot());
	}, refresh);
}

test.beforeEach(async ({ request }) => {
	await request.post("http://127.0.0.1:4175/grid-control/registry/reset");
	await Promise.all([request.post("http://127.0.0.1:26000/start"), request.post("http://127.0.0.1:26002/start")]);
});

test.afterEach(async ({ request }) => {
	await Promise.allSettled([
		request.post("http://127.0.0.1:4175/grid-control/registry/reset"),
		request.post("http://127.0.0.1:26000/start"),
		request.post("http://127.0.0.1:26002/start"),
	]);
});

test("Solo 3D Arena indefinite run: >= 105 blocks across >= 5 auto-rollover epochs with fast latency (< 50 ms median), flat O(1) perf, and live WASD", async ({
	browser,
}) => {
	test.setTimeout(240_000);
	const errors: string[] = [];
	const context = await browser.newContext();
	try {
		const page = await context.newPage();
		await openArenaPage(page, errors);

		await expect.poll(async () => (await readTelemetry(page)).dialable, { timeout: 30_000 }).toBe(true);
		await expect
			.poll(async () => (await readTelemetry(page)).renderFrames, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(2);

		const created = await page.evaluate(() => window.__TS_DRP_ARENA__?.create(""));
		if (created === undefined) throw new Error("create failed");
		expect(created.ready).toBe(true);
		expect(created.authorSequenceBlocks).toBe(true);

		const styles = ["cyan", "magenta", "amber", "emerald", "beacon"] as const;
		const issueTimes: number[] = [];

		// Place 105 durable blocks across the 24x24 arena:
		// - Crosses Block #29 & Epoch 4+ recovery-pool maintenance
		// - Crosses >64 sequence-block wrap
		// - Drives >= 5 automatic epoch rollovers (budget = 20 movesPerAuthor)
		for (let i = 0; i < 105; i += 1) {
			const cell = {
				x: i % 24,
				z: Math.floor(i / 24) % 24,
				style: styles[i % styles.length] ?? "cyan",
				height: (i % 4) + 1,
			};
			const res = await page.evaluate((c) => {
				const api = window.__TS_DRP_ARENA__;
				if (api === undefined) throw new Error("arena API missing");
				return api.placeCell(c);
			}, cell);
			issueTimes.push(res.issueMs);
		}

		// Wait for the 5th auto-rollover (triggered at move #100) to finish!
		await expect
			.poll(async () => (await readSnapshot(page, true)).epoch, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(5);

		const finalSnap = await readSnapshot(page, true);
		expect(finalSnap.epoch).toBeGreaterThanOrEqual(5);
		expect(finalSnap.blocks.length).toBe(105);

		// Verify WASD movement still works smoothly after 105 blocks & 5+ epochs!
		const beforeMove = (await readTelemetry(page)).localPose;
		await page.locator("#arenaCanvas").click({ position: { x: 640, y: 400 } });
		await page.keyboard.down("w");
		await page.waitForTimeout(350);
		await page.keyboard.up("w");
		const afterMove = (await readTelemetry(page)).localPose;
		const movedDist = Math.hypot(afterMove.x - beforeMove.x, afterMove.z - beforeMove.z);
		expect(movedDist).toBeGreaterThan(0.5);

		const median = (arr: readonly number[]): number => {
			const sorted = [...arr].sort((a, b) => a - b);
			return sorted[Math.floor(sorted.length / 2)] ?? 0;
		};
		const p90 = (arr: readonly number[]): number => {
			const sorted = [...arr].sort((a, b) => a - b);
			return sorted[Math.floor(sorted.length * 0.9)] ?? 0;
		};
		const overallMedianMs = median(issueTimes);
		const earlyMedianMs = median(issueTimes.slice(5, 30));
		const lateMedianMs = median(issueTimes.slice(75, 100));

		console.log(
			"[THREEJS-ARENA-INDEFINITE-RUN-METRICS]",
			JSON.stringify({
				blocksPlaced: issueTimes.length,
				finalEpoch: finalSnap.epoch,
				rollovers: finalSnap.rollovers,
				overallMedianMs,
				p90Ms: p90(issueTimes),
				earlyMedianMs,
				lateMedianMs,
				maxMs: Math.max(...issueTimes),
				wasdMovedDist: Math.round(movedDist * 100) / 100,
				errors: errors.length,
			})
		);

		// Solo write-behind placement MUST be fast (< 50 ms median, down from ~1,010 ms!) and flat O(1).
		expect(overallMedianMs).toBeLessThan(50);
		expect(lateMedianMs).toBeLessThan(Math.max(50, earlyMedianMs * 3));
		expect(errors).toEqual([]);
	} finally {
		await context.close().catch(() => undefined);
	}
});
