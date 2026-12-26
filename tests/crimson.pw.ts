import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";

import { crimson, latency, tickMs, ticks, width } from "./fixtures/crimson/driver";
import { simulation } from "./fixtures/crimson/live";
import type {} from "../examples/threejs-arena/e2e/crimson";

test("Crimson co-op inputs stay playable through WebRTC room rollovers", async ({ browser }, info) => {
	const shared = process.env.CRIMSON_SPLIT !== "1";
	const original = crimson("inputs");
	expect(original.length).toBe(2 * ticks * width);
	const host = await browser.newPage();
	const member = await browser.newPage();
	const pages = [host, member];
	const errors: string[] = [];
	const cleanup: (() => void)[] = [];
	try {
		await Promise.all(
			pages.map(async (page, seat) => {
				page.on("pageerror", (error) => errors.push(error.message));
				page.on("console", (message) => {
					if (message.type() === "error") console.log(message.text().slice(0, 300));
				});
				cleanup.push(await simulation(page, 1 - seat));
				await page.goto("/e2e/crimson.html" + (shared ? "?shared" : ""));
				await page.waitForFunction(() => window.coop?.dialable, undefined, { timeout: 45000 });
			})
		);
		for (const room of shared ? (["bridge"] as const) : (["bridge", "inputs"] as const)) {
			const enrollment = await member.evaluate((key) => window.coop[key].snapshot().enrollment, room);
			const created = await host.evaluate(({ key, id }) => window.coop[key].create(id), { key: room, id: enrollment });
			await member.evaluate(({ key, invite }) => window.coop[key].join(invite), { key: room, invite: created.invite });
			await Promise.all(
				pages.map((page) =>
					expect
						.poll(() => page.evaluate(async (key) => (await window.coop[key].refresh()).ephemeral.rawLinks, room), {
							timeout: 30000,
						})
						.toBeGreaterThan(0)
				)
			);
		}
		// A fixed roster can settle enrollment before play. Otherwise the first
		// idle checkpoint competes with gameplay around the 30 second mark.
		if (!shared) {
			const started = Date.now();
			const checkpoint = await host.evaluate(() => window.coop.inputs.triggerRollover());
			await expect
				.poll(() => member.evaluate(async () => (await window.coop.inputs.refresh()).epoch), { timeout: 30000 })
				.toBe(checkpoint.epoch);
			console.log("Input room ready after enrollment checkpoint (ms)", Date.now() - started);
		}
		// A real key press, release and pointer event make the round trip through the
		// browser event handlers and peer presentation, separate from recorded input.
		for (const [i, from] of pages.entries()) {
			const other = pages[1 - i];
			await from.keyboard.down("w");
			await expect(other.locator("#gesture")).toHaveText("move");
			await from.keyboard.up("w");
			await expect(other.locator("#gesture")).toHaveText("stop");
			await from.mouse.click(80, 80);
			await expect(other.locator("#gesture")).toHaveText("fire");
			const events = await other.evaluate(() => window.coop.gestures);
			console.log("remote frame", events);
			expect(events.map(({ control }) => control)).toEqual(["move", "stop", "fire"]);
			expect(events[0].dy).toBeLessThan(0);
			expect(events[1].dy).toBe(0);
			expect(events[2].shots).toBe(1);
			for (const event of events) expect.soft(event.ms).toBeLessThanOrEqual(200);
		}
		const local = pages.map((_, seat) => original.filter((_, i) => Math.floor(i / width) % 2 === seat));
		const start = await host.evaluate(() => performance.timeOrigin + performance.now() + 2000);
		const playing = pages.map((page, seat) =>
			page.evaluate(({ bytes, start, period, seat }) => window.coop.play(bytes, start, period, seat), {
				bytes: Array.from(local[seat]),
				start,
				period: tickMs,
				seat,
			})
		);
		const closing = host.evaluate(async (start) => {
			const now = (): number => performance.timeOrigin + performance.now();
			const changes = [];
			for (let i = 1; i <= 4; i++) {
				await new Promise((resolve) => setTimeout(resolve, start + 6400 * i - now()));
				const before = now();
				const z = window.coop.lastAimRow;
				if (z < 0) throw new Error("No peer controls before checkpoint");
				await window.coop.bridge.placeCell({ x: i, z, style: "cyan", height: 1 });
				const result = await window.coop.bridge.triggerRollover();
				changes.push({ ...result, z, before, after: now() });
			}
			return changes;
		}, start);
		const [samples, changes] = await Promise.all([Promise.all(playing), closing]);
		console.log("transitions", changes);
		expect(changes.map((change) => change.epoch)).toEqual([1, 2, 3, 4]);
		await writeFile(
			info.outputPath("input-timing.json"),
			JSON.stringify({
				shared,
				tickMs,
				gestures: await Promise.all(pages.map((p) => p.evaluate(() => window.coop.gestures))),
				start,
				changes,
				samples: samples.map(({ captured, arrived, ready }) => ({ captured, arrived, ready })),
			})
		);
		for (const [seat, sample] of samples.entries()) {
			const sent = samples[1 - seat].captured;
			const delivery = latency(sample.arrived.map((at, i) => at - sent[i]));
			const usable = latency(sample.ready.map((at, i) => at - sent[i]));
			const ages = sample.ready.map((at, i) => at - start - i * tickMs);
			const scheduled = latency(ages);
			const worstTick = ages.indexOf(Math.max(...ages));
			const closing = latency(
				ages.filter((_, i) => changes.some((c) => start + i * tickMs >= c.before && start + i * tickMs <= c.after))
			);
			const capture = latency(sent.map((at, i) => at - start - i * tickMs));
			const snapshot = await pages[seat].evaluate(() => window.coop.bridge.refresh());
			const inputRoom = await pages[seat].evaluate(() => window.coop.inputs.refresh());
			console.log(
				JSON.stringify({
					seat,
					shared,
					delivery,
					usable,
					scheduled,
					capture,
					closing,
					worstTick,
					inputEpoch: inputRoom.epoch,
					stats: inputRoom.ephemeral.stats,
				})
			);
			expect(snapshot.epoch).toBe(4);
			expect(snapshot.blocks).toHaveLength(4);
			for (const change of changes)
				expect(snapshot.blocks).toContainEqual(expect.objectContaining({ x: change.epoch, z: change.z }));
			// Arena checkpoints idle rooms after 30 seconds, even with ephemeral traffic.
			if (shared) expect(inputRoom.epoch).toBe(4);
			else expect(inputRoom.blocks).toHaveLength(0);
			const replay = Buffer.alloc(original.length);
			for (let tick = 0; tick < ticks; tick++) {
				const from = tick * width;
				replay.set(local[seat].subarray(from, from + width), (tick * 2 + seat) * width);
				replay.set(sample.controls.slice(from, from + width), (tick * 2 + 1 - seat) * width);
			}
			// Both engines checked every state and the final result before acknowledging the last tick.
			expect(replay.equals(original)).toBe(true);
			expect.soft(scheduled.p95).toBeLessThanOrEqual(50);
			expect.soft(scheduled.p99).toBeLessThanOrEqual(100);
			expect.soft(scheduled.max).toBeLessThanOrEqual(200);
		}
		expect(errors).toEqual([]);
	} finally {
		for (const close of cleanup) close();
		await Promise.all(pages.map((page) => page.close()));
	}
});
