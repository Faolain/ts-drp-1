import { expect, type Page, test } from "@playwright/test";

import { connectCreatorAndMember, openArenaPage, readSnapshot, readTelemetry } from "./arena-peers";
import type { ArenaAoiTelemetry } from "../src/arena-aoi-3d";

const visible = (page: Page, id: string): Promise<boolean | undefined> =>
	page.evaluate((peer) => window.__TS_DRP_ARENA__?.isRemoteVisible(peer), id);
const stats = async (page: Page): Promise<ArenaAoiTelemetry> => (await readTelemetry(page)).aoi;

for (const mode of ["worker", "main-thread"]) {
	test(`3D AOI suppresses wire traffic and restores fresh avatars across rollover (${mode})`, async ({ browser }) => {
		const errors: string[] = [];
		const creator = await browser.newPage({ viewport: { width: 900, height: 560 } });
		const member = await browser.newPage({ viewport: { width: 900, height: 560 } });
		try {
			const path = mode === "worker" ? "/" : "/?mainThread";
			await Promise.all([openArenaPage(creator, errors, path, 90_000), openArenaPage(member, errors, path, 90_000)]);
			const { creatorPeerId, memberPeerId } = await connectCreatorAndMember(creator, member);
			for (const page of [creator, member]) {
				const t = await readTelemetry(page);
				expect(t.mode).toBe(mode);
				expect(t.webglReady).toBe(true);
				await expect
					.poll(async () => (await readSnapshot(page, true)).ephemeral.rawLinks, { timeout: 30000 })
					.toBeGreaterThan(0);
				await expect.poll(async () => (await stats(page)).subscriptionsReceived).toBeGreaterThan(0);
			}
			await expect.poll(() => visible(creator, memberPeerId)).toBe(true);
			await expect.poll(() => visible(member, creatorPeerId)).toBe(true);

			// Spawn separation is sqrt(72). Keep it inside the 8.5 exit shell at ground level.
			// A jump crosses the sphere vertically without changing either horizontal coordinate.
			await member.evaluate(() => window.__TS_DRP_ARENA__?.setAoiRadius(7));
			const before = await stats(creator);
			await expect
				.poll(async () => (await stats(creator)).subscriptionsReceived)
				.toBeGreaterThan(before.subscriptionsReceived + 1);
			expect((await stats(creator)).posesSuppressed).toBe(before.posesSuppressed);
			await creator.keyboard.press("Space");
			await expect.poll(async () => (await stats(creator)).posesSuppressed).toBeGreaterThan(before.posesSuppressed);
			await member.locator("#aoiRadius").fill("3");
			await expect(member.locator("#arenaCanvas")).toBeFocused();
			await expect.poll(() => visible(member, creatorPeerId)).toBe(false);
			await expect.poll(async () => (await stats(member)).culledPeers).toBe(1);

			// Rotate away from the member, then move while culled.
			await creator.keyboard.down("q");
			await creator.waitForFunction(() => (window.__TS_DRP_ARENA__?.telemetry().localPose.yaw ?? -1) > 0.4, undefined, {
				polling: 16,
			});
			await creator.keyboard.up("q");
			await creator.keyboard.down("s");
			await creator.waitForFunction(
				() => {
					const p = window.__TS_DRP_ARENA__?.telemetry().localPose;
					return p && Math.hypot(p.x + 3, p.z - 3) > 0.7;
				},
				undefined,
				{ polling: 16 }
			);
			await creator.keyboard.up("s");
			const received = await readTelemetry(member);
			const sent = await stats(creator);
			await creator.evaluate(() => window.__TS_DRP_ARENA__?.firePulse());
			await expect.poll(async () => (await stats(creator)).pulsesSuppressed).toBe(sent.pulsesSuppressed + 1);
			await expect.poll(async () => (await stats(creator)).posesSuppressed).toBeGreaterThan(sent.posesSuppressed + 5);
			expect((await stats(member)).posesReceived).toBe(received.aoi.posesReceived);
			// The reverse direction stays subscribed while this member is culled.
			await expect.poll(async () => (await stats(creator)).posesReceived).toBeGreaterThan(sent.posesReceived);
			expect((await readTelemetry(member)).pulsesReceived).toBe(received.pulsesReceived);
			expect((await stats(creator)).bytesSaved).toBeGreaterThan(sent.bytesSaved);

			await creator.evaluate(() => window.__TS_DRP_ARENA__?.triggerRollover());
			await expect.poll(async () => (await readSnapshot(member, true)).epoch, { timeout: 30000 }).toBeGreaterThan(0);
			const rebound = await stats(creator);
			await expect
				.poll(async () => (await stats(creator)).subscriptionsReceived)
				.toBeGreaterThan(rebound.subscriptionsReceived);
			expect((await stats(member)).enterRadius).toBe(3);
			expect((await stats(member)).posesReceived).toBe(received.aoi.posesReceived);
			await member.evaluate(() => window.__TS_DRP_ARENA__?.setAoiRadius(24));
			await expect.poll(() => visible(member, creatorPeerId)).toBe(true);
			const restored = await readTelemetry(member);
			expect(restored.aoi.posesReceived).toBeGreaterThan(received.aoi.posesReceived);
			const fresh = (await readTelemetry(creator)).localPose;
			for (const axis of ["x", "y", "z"] as const)
				expect(restored.remoteAvatars[creatorPeerId]?.[axis]).toBeCloseTo(fresh[axis], 3);
			await creator.evaluate(() => window.__TS_DRP_ARENA__?.firePulse());
			await expect
				.poll(async () => (await readTelemetry(member)).pulsesReceived)
				.toBeGreaterThan(restored.pulsesReceived);
			expect(errors).toEqual([]);
		} finally {
			await Promise.all([creator.close(), member.close()]);
		}
	});
}
