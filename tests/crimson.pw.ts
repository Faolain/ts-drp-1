import { chromium, expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

import { crimson, latency, tickMs, ticks, width } from "./fixtures/crimson/driver";
import { checkpointSession, type Confirmation, intervalMs, savePartial, target } from "./fixtures/crimson/endurance";
import { simulation } from "./fixtures/crimson/live";
import { checkPresentation, checkRoute, observePeers, probe } from "./fixtures/crimson/remote";
import type {} from "../examples/threejs-arena/e2e/crimson";

function checkLatency(ages: number[], rounds: number, label: string): void {
	const check = (values: number[], scope: string): void => {
		const result = latency(values);
		expect.soft(result.p95, scope).toBeLessThanOrEqual(50);
		expect.soft(result.p99, scope).toBeLessThanOrEqual(100);
		expect.soft(result.max, scope).toBeLessThanOrEqual(200);
	};
	expect(ages).toHaveLength(ticks * rounds);
	check(ages, label);
	if (rounds > 1) {
		for (let i = 0; i < rounds; i++) {
			check(ages.slice(i * ticks, (i + 1) * ticks), label + " match " + (i + 1));
		}
	}
}

test("Crimson co-op inputs stay playable through WebRTC room rollovers", async ({ browser }, info) => {
	const rounds = Number(process.env.CRIMSON_MATCHES ?? 1);
	if (rounds !== 1 && rounds !== 25) throw new Error("Expected 1 or 25 Crimson matches");
	const long = rounds === 25;
	if (long) test.setTimeout(1200000);
	const shared = process.env.CRIMSON_SPLIT !== "1";
	if (process.env.CRIMSON_NATURAL === "1" && process.env.CRIMSON_FRESH !== "1")
		throw new Error("Natural rollover requires fresh inputs");
	const original = crimson("inputs");
	expect(original.length).toBe(2 * ticks * width);
	if (process.env.CRIMSON_REMOTE_SIMULATOR && long) throw new Error("Remote mode requires one short match");
	const host = await browser.newPage();
	const remote = process.env.CRIMSON_REMOTE_SIMULATOR
		? await chromium.connect("ws://127.0.0.1:9222/crimson")
		: undefined;
	const member = remote ? await remote.newPage({ baseURL: "http://127.0.0.1:4182" }) : await browser.newPage();
	const pages = [host, member];
	const errors: string[] = [];
	const cleanup: (() => void)[] = [];
	let fetched = false;
	const fetchLog = async (): Promise<void> => {
		if (!remote || process.env.CRIMSON_GRAPHICS !== "1" || !process.env.CRIMSON_REMOTE_SIMULATOR) return;
		const log = execFileSync(process.env.CRIMSON_REMOTE_SIMULATOR, ["log"], {
			maxBuffer: 16 * 1024 * 1024,
			timeout: 20000,
		});
		await writeFile(info.outputPath("graphics-1.jsonl"), log);
		fetched = true;
	};
	try {
		await Promise.all(
			pages.map(async (page, seat) => {
				if (remote) await observePeers(page);
				page.on("pageerror", (error) => errors.push(error.message));
				page.on("console", (message) => {
					if (message.type() === "error") console.log(message.text().slice(0, 300));
				});
				cleanup.push(await simulation(page, 1 - seat, info.outputPath(`graphics-${seat}.jsonl`)));
				await page.goto("/e2e/crimson.html" + (shared ? "?shared" : ""));
				await page.waitForFunction(() => window.coop?.dialable, undefined, { timeout: 45000 });
			})
		);
		// The world's 30 s idle timer starts on enrollment. Finish setting up
		// the fixed input roster first so a slow input connection cannot seal
		// the world before the first scheduled marker.
		for (const room of shared ? (["bridge"] as const) : (["inputs", "bridge"] as const)) {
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
			if (room !== "inputs") continue;
			const started = Date.now();
			const checkpoint = await host.evaluate(() => window.coop.inputs.triggerRollover());
			await expect
				.poll(() => member.evaluate(async () => (await window.coop.inputs.refresh()).epoch), { timeout: 30000 })
				.toBe(checkpoint.epoch);
			console.log("Input room ready after enrollment checkpoint (ms)", Date.now() - started);
		}
		const before = remote ? await Promise.all(pages.map(probe)) : [];
		let offset = 0;
		// Keep a fixed origin throughout play, including any drift or scheduling slips.
		if (remote) {
			const [a, b] = before;
			offset = b.midpoint - a.midpoint;
			await writeFile(info.outputPath("remote.json"), JSON.stringify({ before, offset }));
			await member.evaluate((offset) => {
				window.coop.clockOffset = offset;
			}, offset);
		}
		let after: typeof before = [];
		const saveRemote = async (): Promise<void> => {
			if (!remote) return;
			after = await Promise.all(pages.map(probe));
			await writeFile(info.outputPath("remote.json"), JSON.stringify({ before, after, offset }));
			for (const [seat, measurement] of after.entries())
				expect.soft(() => checkRoute(before[seat], measurement)).not.toThrow();
			await fetchLog();
		};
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
		if (process.env.CRIMSON_FRESH === "1") {
			if (long || process.env.CRIMSON_GRAPHICS !== "1") throw new Error("Fresh input requires one graphical match");
			const { fresh } = await import("./fixtures/crimson/graphics/fresh");
			await fresh(pages, info, shared, saveRemote);
			expect(errors).toEqual([]);
			return;
		}
		const local = pages.map((_, seat) => original.filter((_, i) => Math.floor(i / width) % 2 === seat));
		const start = await host.evaluate(() => performance.timeOrigin + performance.now() + 2000);
		const playing = pages.map((page, seat) =>
			page.evaluate(
				async ({ bytes, start, period, seat, rounds }) => {
					const source = new Uint8Array(rounds * bytes.length);
					for (let i = 0; i < rounds; i++) source.set(bytes, i * bytes.length);
					const sample = await window.coop.play(source, start, period, seat);
					const pieces: string[] = [];
					for (let i = 0; i < sample.controls.length; i += 16000)
						pieces.push(String.fromCharCode(...sample.controls.slice(i, i + 16000)));
					return { ...sample, controls: btoa(pieces.join("")) };
				},
				{ bytes: Array.from(local[seat]), start, period: tickMs, seat, rounds }
			)
		);
		const confirmed: Confirmation[] = [];
		const closing = checkpointSession(pages, start, confirmed, long);
		const [samples, changes] = await Promise.all([Promise.all(playing), closing]).catch(async (error: unknown) => {
			await savePartial(pages, info, start, rounds, shared, confirmed, error);
			throw error;
		});
		const epochs = long ? target : 4;
		const end = start + rounds * ticks * tickMs;
		const pending = changes.filter((c) => c.after >= end).length;
		const lag = latency(changes.map((c) => c.before - c.due));
		console.log("Checkpoints", { epochs, pending, lag, elapsed: changes[changes.length - 1].after - start });
		expect.soft(pending, "rollovers still pending when play ended").toBe(0);
		if (long) expect.soft(lag.max, "edit delayed by at least one entire interval").toBeLessThan(intervalMs);
		expect(changes.map((change) => change.epoch)).toEqual(Array.from({ length: epochs }, (_, i) => i + 1));
		await writeFile(
			info.outputPath("input-timing.json"),
			JSON.stringify({
				shared,
				...(remote && { offset }),
				tickMs,
				gestures: await Promise.all(pages.map((p) => p.evaluate(() => window.coop.gestures))),
				start,
				changes,
				samples: samples.map(({ captured, arrived, ready }) => ({ captured, arrived, ready })),
			})
		);
		await saveRemote();
		if (process.env.CRIMSON_GRAPHICS === "1") {
			// Readbacks happen inside present(), before the renderer acknowledges the tick.
			// Compare the corresponding end-of-match frames, independent of frame batching.
			const digests = await Promise.all(
				pages.map(async (_, seat) => {
					const log = await readFile(info.outputPath(`graphics-${seat}.jsonl`), "utf8");
					const hashes: string[] = [];
					const native: number[] = [];
					for (const line of log.trim().split("\n")) {
						const [kind, index, , value] = JSON.parse(line) as unknown[];
						if (kind === "present" && typeof index === "number") {
							if (
								!Number.isSafeInteger(index) ||
								index <= native.length ||
								index > rounds * ticks ||
								typeof value !== "number" ||
								!Number.isFinite(value)
							)
								throw new Error("Invalid native presentation at " + index);
							// A single draw may cover several ticks. Measure each from its own due time.
							const wall = before[seat] ? (before[seat].wallLower + before[seat].wallUpper) / 2 : 0;
							const at = value - (seat ? offset : 0);
							while (native.length < index) {
								if (remote) checkPresentation(samples[seat], native.length, at, before[seat], after[seat]);
								native.push(at - wall - start - native.length * tickMs);
							}
						}
						if (kind !== "rgb" || typeof index !== "number" || index % ticks !== 0) continue;
						expect(index).toBe((hashes.length + 1) * ticks);
						if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new Error("Missing frame digest");
						hashes.push(value);
					}
					expect(hashes).toHaveLength(rounds);
					checkLatency(native, rounds, "native seat " + seat);
					console.log("Native presentation", JSON.stringify({ seat, scheduled: latency(native) }));
					return hashes;
				})
			);
			expect(digests[0]).toEqual(digests[1]);
		}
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
			expect(snapshot.epoch).toBe(epochs);
			expect(snapshot.blocks).toHaveLength(epochs);
			for (const change of changes) expect(snapshot.blocks).toContainEqual(expect.objectContaining({ ...change.cell }));
			// Arena checkpoints idle rooms after 30 seconds, even with ephemeral traffic.
			if (shared) expect(inputRoom.epoch).toBe(epochs);
			else expect(inputRoom.blocks).toHaveLength(0);
			const expected = Buffer.concat(Array.from({ length: rounds }, () => local[1 - seat]));
			expect(Buffer.from(sample.controls, "base64").equals(expected)).toBe(true);
			checkLatency(ages, rounds, "browser seat " + seat);
		}
		expect(errors).toEqual([]);
	} finally {
		if (!fetched && remote && cleanup.length === pages.length)
			await fetchLog().catch((error: unknown) => console.warn("Unable to save remote render log", error));
		for (const close of cleanup) close();
		await Promise.all(pages.map((page) => page.close()));
		await remote?.close();
	}
});
