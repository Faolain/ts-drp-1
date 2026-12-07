import { expect, type Page, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import type { ArenaDebugApi, ArenaPageTelemetry } from "../src/arena-page";
import type { ArenaSnapshot } from "../src/arena-room";

const SCREENSHOT_DIR = resolve(process.env.ARENA_SCREENSHOT_DIR ?? "e2e/screenshots");

async function openArenaPage(page: Page, errors: string[]): Promise<void> {
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});
	await page.goto("/");
	await page.waitForFunction(
		() => Boolean((window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__),
		undefined,
		{ timeout: 30_000 }
	);
}

async function readTelemetry(page: Page): Promise<ArenaPageTelemetry> {
	return page.evaluate(() => {
		const api = (window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("arena debug API missing");
		return api.telemetry();
	});
}

async function readSnapshot(page: Page, refresh = false): Promise<ArenaSnapshot> {
	return page.evaluate((shouldRefresh) => {
		const api = (window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("arena debug API missing");
		return shouldRefresh ? api.refresh() : Promise.resolve(api.snapshot());
	}, refresh);
}

async function sampleCanvasNonBlank(page: Page): Promise<{ width: number; height: number; distinctColors: number }> {
	return page.evaluate(() => {
		const canvas = document.getElementById("arenaCanvas") as HTMLCanvasElement | null;
		if (canvas === null) throw new Error("arenaCanvas missing");
		const probe = document.createElement("canvas");
		probe.width = 64;
		probe.height = 40;
		const ctx = probe.getContext("2d");
		if (ctx === null) throw new Error("2d context unavailable");
		ctx.drawImage(canvas, 0, 0, probe.width, probe.height);
		const pixels = ctx.getImageData(0, 0, probe.width, probe.height).data;
		const colors = new Set<string>();
		for (let i = 0; i < pixels.length; i += 4) {
			const r = (pixels[i] ?? 0) >> 3;
			const g = (pixels[i + 1] ?? 0) >> 3;
			const b = (pixels[i + 2] ?? 0) >> 3;
			colors.add(`${r},${g},${b}`);
		}
		return { width: canvas.width, height: canvas.height, distinctColors: colors.size };
	});
}

async function holdKey(page: Page, key: string, durationMs: number): Promise<void> {
	await page.keyboard.down(key);
	await page.waitForTimeout(durationMs);
	await page.keyboard.up(key);
}

test.beforeEach(async ({ request }) => {
	await request.post("http://127.0.0.1:4175/grid-control/registry/reset");
	await Promise.all([request.post("http://127.0.0.1:51000/start"), request.post("http://127.0.0.1:51002/start")]);
});

test.afterEach(async ({ request }) => {
	await Promise.allSettled([
		request.post("http://127.0.0.1:4175/grid-control/registry/reset"),
		request.post("http://127.0.0.1:51000/start"),
		request.post("http://127.0.0.1:51002/start"),
	]);
});

test("2-peer Three.js 3D Arena: real ephemeral 3D pose + pulse, durable authorSequenceBlocks:1 blocks, and live epoch rollover", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];

	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await Promise.all([openArenaPage(creatorPage, creatorErrors), openArenaPage(memberPage, memberErrors)]);

		// 1. Wait for modular P2P discovery & Three.js WebGL rendering on both peers
		await expect.poll(async () => (await readTelemetry(creatorPage)).dialable, { timeout: 30_000 }).toBe(true);
		await expect.poll(async () => (await readTelemetry(memberPage)).dialable, { timeout: 30_000 }).toBe(true);
		await expect
			.poll(async () => (await readTelemetry(creatorPage)).renderFrames, { timeout: 15_000 })
			.toBeGreaterThan(5);
		await expect
			.poll(async () => (await readTelemetry(memberPage)).renderFrames, { timeout: 15_000 })
			.toBeGreaterThan(5);

		const [creatorCanvas, memberCanvas] = await Promise.all([
			sampleCanvasNonBlank(creatorPage),
			sampleCanvasNonBlank(memberPage),
		]);
		expect(creatorCanvas.width).toBeGreaterThan(300);
		expect(creatorCanvas.distinctColors).toBeGreaterThan(8);
		expect(memberCanvas.width).toBeGreaterThan(300);
		expect(memberCanvas.distinctColors).toBeGreaterThan(8);

		const [creatorInit, memberInit] = await Promise.all([readSnapshot(creatorPage), readSnapshot(memberPage)]);
		expect(creatorInit.authorSequenceBlocks).toBe(true);
		expect(memberInit.enrollment.length).toBeGreaterThan(40);

		// 2. Creator creates v3 room enrolling Member; Member joins with Creator's signed invite
		const created = await creatorPage.evaluate((enrollment) => {
			const api = window.__TS_DRP_ARENA__;
			if (api === undefined) throw new Error("creator arena API missing");
			return api.create(enrollment);
		}, memberInit.enrollment);
		expect(created.ready).toBe(true);
		expect(created.role).toBe("creator");
		expect(created.invite.length).toBeGreaterThan(40);

		const joined = await memberPage.evaluate((inv) => {
			const api = window.__TS_DRP_ARENA__;
			if (api === undefined) throw new Error("member arena API missing");
			return api.join(inv);
		}, created.invite);
		expect(joined.ready).toBe(true);
		expect(joined.role).toBe("member");

		// Wait for both peers to discover & connect over the room network and establish raw WebRTC ephemeral links
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).ephemeral.rawLinks, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).ephemeral.rawLinks, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);

		// 3. Drive real 3D movement (WASD + Jump) on BOTH peers and verify real @ts-drp/ephemeral pose sync
		await creatorPage.locator("#arenaCanvas").click({ position: { x: 640, y: 400 } });
		await memberPage.locator("#arenaCanvas").click({ position: { x: 640, y: 400 } });

		// Wait for initial remote avatar poses to arrive
		await expect
			.poll(async () => (await readTelemetry(creatorPage)).remoteAvatars[memberInit.localPeerId]?.framesReceived ?? 0, {
				timeout: 20_000,
			})
			.toBeGreaterThanOrEqual(2);
		await expect
			.poll(async () => (await readTelemetry(memberPage)).remoteAvatars[creatorInit.localPeerId]?.framesReceived ?? 0, {
				timeout: 20_000,
			})
			.toBeGreaterThanOrEqual(2);

		const creatorRemoteBefore = (await readTelemetry(creatorPage)).remoteAvatars[memberInit.localPeerId];
		const memberRemoteBefore = (await readTelemetry(memberPage)).remoteAvatars[creatorInit.localPeerId];
		if (creatorRemoteBefore === undefined || memberRemoteBefore === undefined) {
			throw new Error("remote avatar poses missing before movement");
		}

		// Move & jump simultaneously on both peers
		await Promise.all([
			(async (): Promise<void> => {
				await holdKey(creatorPage, "w", 350);
				await holdKey(creatorPage, "d", 250);
				await creatorPage.keyboard.press("Space");
				await creatorPage.waitForTimeout(200);
			})(),
			(async (): Promise<void> => {
				await holdKey(memberPage, "w", 350);
				await holdKey(memberPage, "a", 250);
				await memberPage.keyboard.press("Space");
				await memberPage.waitForTimeout(200);
			})(),
		]);

		await expect
			.poll(
				async () => {
					const remote = (await readTelemetry(creatorPage)).remoteAvatars[memberInit.localPeerId];
					if (remote === undefined) return 0;
					return Math.hypot(remote.x - creatorRemoteBefore.x, remote.z - creatorRemoteBefore.z);
				},
				{ timeout: 15_000 }
			)
			.toBeGreaterThan(0.5);

		await expect
			.poll(
				async () => {
					const remote = (await readTelemetry(memberPage)).remoteAvatars[creatorInit.localPeerId];
					if (remote === undefined) return 0;
					return Math.hypot(remote.x - memberRemoteBefore.x, remote.z - memberRemoteBefore.z);
				},
				{ timeout: 15_000 }
			)
			.toBeGreaterThan(0.5);

		// 4. Fire 3D ephemeral pulse tracers from BOTH peers and verify receipt
		await creatorPage.evaluate(() => window.__TS_DRP_ARENA__?.firePulse());
		await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.firePulse());
		await expect
			.poll(async () => (await readTelemetry(creatorPage)).pulsesReceived, { timeout: 10_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readTelemetry(memberPage)).pulsesReceived, { timeout: 10_000 })
			.toBeGreaterThanOrEqual(1);

		// 5. Place durable 3D blocks from BOTH Creator and Member (authorSequenceBlocks: 1 write-behind!)
		const creatorIssueTimes: number[] = [];
		const memberIssueTimes: number[] = [];

		for (const cell of [
			{ x: 11, z: 11, style: "beacon" as const, height: 3 },
			{ x: 10, z: 12, style: "cyan" as const, height: 2 },
			{ x: 12, z: 10, style: "amber" as const, height: 2 },
		]) {
			const res = await creatorPage.evaluate((c) => {
				const api = window.__TS_DRP_ARENA__;
				if (api === undefined) throw new Error("creator arena API missing");
				return api.placeCell(c);
			}, cell);
			creatorIssueTimes.push(res.issueMs);
		}

		for (const cell of [
			{ x: 13, z: 13, style: "magenta" as const, height: 3 },
			{ x: 14, z: 11, style: "emerald" as const, height: 2 },
			{ x: 9, z: 10, style: "beacon" as const, height: 4 },
		]) {
			const res = await memberPage.evaluate((c) => {
				const api = window.__TS_DRP_ARENA__;
				if (api === undefined) throw new Error("member arena API missing");
				return api.placeCell(c);
			}, cell);
			memberIssueTimes.push(res.issueMs);
		}

		// Wait for exact convergence on all 6+ durable blocks (including any click block if canvas click placed one)
		await expect
			.poll(
				async () => {
					const [cSnap, mSnap] = await Promise.all([readSnapshot(creatorPage, true), readSnapshot(memberPage, true)]);
					if (cSnap.blocks.length < 6 || mSnap.blocks.length < 6) return false;
					return JSON.stringify(cSnap.blocks) === JSON.stringify(mSnap.blocks);
				},
				{ timeout: 25_000 }
			)
			.toBe(true);

		const preRolloverCreator = await readSnapshot(creatorPage, true);
		const preRolloverMember = await readSnapshot(memberPage, true);
		const preRolloverBlockCount = preRolloverCreator.blocks.length;
		expect(preRolloverBlockCount).toBeGreaterThanOrEqual(6);
		expect(preRolloverMember.blocks).toEqual(preRolloverCreator.blocks);

		// Capture crisp screenshots of both Creator & Member 3D arenas (with lobby collapsed and live pulse!)
		await mkdir(SCREENSHOT_DIR, { recursive: true });
		await Promise.all([
			creatorPage.evaluate(() => {
				document.getElementById("lobbyPanel")?.classList.add("collapsed");
				window.__TS_DRP_ARENA__?.setCameraMode("overview");
				window.__TS_DRP_ARENA__?.firePulse();
			}),
			memberPage.evaluate(() => {
				document.getElementById("lobbyPanel")?.classList.add("collapsed");
				window.__TS_DRP_ARENA__?.setCameraMode("chase");
				window.__TS_DRP_ARENA__?.firePulse();
			}),
		]);
		await creatorPage.waitForTimeout(180);
		await creatorPage.screenshot({ path: resolve(SCREENSHOT_DIR, "creator-arena.png") });
		await memberPage.screenshot({ path: resolve(SCREENSHOT_DIR, "member-arena.png") });

		// 6. Real Creator Epoch Rollover (Epoch 0 -> Epoch 1) + automatic Member install
		const preRolloverCreatorRecv = (await readTelemetry(creatorPage)).ephemeralReceived;
		const preRolloverMemberRecv = (await readTelemetry(memberPage)).ephemeralReceived;

		const rolloverResult = await creatorPage.evaluate(() => {
			const api = window.__TS_DRP_ARENA__;
			if (api === undefined) throw new Error("creator arena API missing");
			return api.triggerRollover();
		});
		expect(rolloverResult.epoch).toBeGreaterThanOrEqual(1);

		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).epoch, { timeout: 25_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).epoch, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);

		// Verify rollover rebinds happened cleanly on BOTH peers
		const postRolloverCreatorSnap = await readSnapshot(creatorPage, true);
		const postRolloverMemberSnap = await readSnapshot(memberPage, true);
		expect(postRolloverCreatorSnap.ephemeral.rolloverRebinds).toBeGreaterThanOrEqual(1);
		expect(postRolloverMemberSnap.ephemeral.rolloverRebinds).toBeGreaterThanOrEqual(1);
		const settledCreatorMismatch = postRolloverCreatorSnap.ephemeral.stats.authorityMismatch;
		const settledMemberMismatch = postRolloverMemberSnap.ephemeral.stats.authorityMismatch;

		// 7. Post-Rollover Ephemeral 3D Movement (ZERO discontinuity!) + Post-Rollover Durable 3D Blocks
		await Promise.all([holdKey(creatorPage, "a", 300), holdKey(memberPage, "d", 300)]);
		await expect
			.poll(async () => (await readTelemetry(creatorPage)).ephemeralReceived, { timeout: 15_000 })
			.toBeGreaterThan(preRolloverCreatorRecv + 3);
		await expect
			.poll(async () => (await readTelemetry(memberPage)).ephemeralReceived, { timeout: 15_000 })
			.toBeGreaterThan(preRolloverMemberRecv + 3);

		const postCreatorIssue = await creatorPage.evaluate(() => {
			const api = window.__TS_DRP_ARENA__;
			if (api === undefined) throw new Error("creator arena API missing");
			return api.placeCell({ x: 8, z: 8, style: "emerald", height: 4 });
		});
		const postMemberIssue = await memberPage.evaluate(() => {
			const api = window.__TS_DRP_ARENA__;
			if (api === undefined) throw new Error("member arena API missing");
			return api.placeCell({ x: 15, z: 15, style: "amber", height: 4 });
		});
		creatorIssueTimes.push(postCreatorIssue.issueMs);
		memberIssueTimes.push(postMemberIssue.issueMs);

		await expect
			.poll(
				async () => {
					const [cSnap, mSnap] = await Promise.all([readSnapshot(creatorPage, true), readSnapshot(memberPage, true)]);
					if (cSnap.blocks.length < preRolloverBlockCount + 2) return false;
					return JSON.stringify(cSnap.blocks) === JSON.stringify(mSnap.blocks);
				},
				{ timeout: 25_000 }
			)
			.toBe(true);

		const [finalCreatorSnap, finalMemberSnap, finalCreatorTel, finalMemberTel] = await Promise.all([
			readSnapshot(creatorPage, true),
			readSnapshot(memberPage, true),
			readTelemetry(creatorPage),
			readTelemetry(memberPage),
		]);

		// Verify 100% durable conservation across epochs & 0 post-rollover ephemeral authority mismatches
		expect(finalCreatorSnap.blocks.length).toBe(preRolloverBlockCount + 2);
		expect(finalMemberSnap.blocks).toEqual(finalCreatorSnap.blocks);
		expect(finalCreatorSnap.ephemeral.stats.authorityMismatch - settledCreatorMismatch).toBe(0);
		expect(finalMemberSnap.ephemeral.stats.authorityMismatch - settledMemberMismatch).toBe(0);
		expect(finalCreatorSnap.ephemeral.stats.rateLimited).toBe(0);
		expect(finalMemberSnap.ephemeral.stats.rateLimited).toBe(0);

		// Verify ZERO console errors and ZERO uncaught pageerrors on both peers!
		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);

		// Print structured telemetry summary for gate report
		console.log(
			"[THREEJS-ARENA-E2E-METRICS]",
			JSON.stringify({
				mode: finalCreatorTel.mode,
				webgl: { creator: creatorCanvas, member: memberCanvas },
				epoch: { creator: finalCreatorSnap.epoch, member: finalMemberSnap.epoch },
				rolloverMs: rolloverResult.rolloverMs,
				rolloverRebinds: {
					creator: finalCreatorSnap.ephemeral.rolloverRebinds,
					member: finalMemberSnap.ephemeral.rolloverRebinds,
				},
				ephemeral: {
					creatorSent: finalCreatorTel.ephemeralSent,
					creatorReceived: finalCreatorTel.ephemeralReceived,
					memberSent: finalMemberTel.ephemeralSent,
					memberReceived: finalMemberTel.ephemeralReceived,
					creatorPulsesReceived: finalCreatorTel.pulsesReceived,
					memberPulsesReceived: finalMemberTel.pulsesReceived,
					authorityMismatch: {
						creator: finalCreatorSnap.ephemeral.stats.authorityMismatch,
						member: finalMemberSnap.ephemeral.stats.authorityMismatch,
					},
				},
				durable: {
					authorSequenceBlocks: finalCreatorSnap.authorSequenceBlocks,
					blocksConverged: finalCreatorSnap.blocks.length,
					creatorIssueMs: creatorIssueTimes,
					memberIssueMs: memberIssueTimes,
				},
				errors: { creator: creatorErrors.length, member: memberErrors.length },
			})
		);
	} finally {
		await Promise.allSettled([creatorContext.close(), memberContext.close()]);
	}
});
