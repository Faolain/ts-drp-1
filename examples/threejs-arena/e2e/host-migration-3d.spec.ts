import { expect, type Page, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { ArenaDebugApi, ArenaPageTelemetry } from "../src/arena-page";
import type { ArenaSnapshot } from "../src/arena-room";

const SCREENSHOT_DIR = resolve(process.env.ARENA_SCREENSHOT_DIR ?? "e2e/screenshots");
const FAILOVER_SCREENSHOT_PATH = resolve(
	process.env.HOST_MIGRATION_SCREENSHOT_PATH ?? resolve(SCREENSHOT_DIR, "member-failover-3d.png")
);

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

async function connectCreatorAndMember(
	creatorPage: Page,
	memberPage: Page
): Promise<Readonly<{ readonly creatorPeerId: string; readonly memberPeerId: string }>> {
	await expect.poll(async () => (await readTelemetry(creatorPage)).dialable, { timeout: 30_000 }).toBe(true);
	await expect.poll(async () => (await readTelemetry(memberPage)).dialable, { timeout: 30_000 }).toBe(true);
	await expect
		.poll(
			async () =>
				creatorPage.evaluate(async () => {
					const session = await window.__TS_DRP_ARENA__?.session();
					const events = (session?.controlPlaneEvents ?? []) as readonly { kind?: string; outcome?: string }[];
					return events.some(
						(event) =>
							event.kind === "rendezvous-registration" &&
							(event.outcome === "accepted" || event.outcome === "partial")
					);
				}),
			{ timeout: 20_000 }
		)
		.toBe(true);
	await expect
		.poll(async () => (await readTelemetry(creatorPage)).renderFrames, { timeout: 15_000 })
		.toBeGreaterThan(5);
	await expect.poll(async () => (await readTelemetry(memberPage)).renderFrames, { timeout: 15_000 }).toBeGreaterThan(5);

	const [creatorInit, memberInit] = await Promise.all([readSnapshot(creatorPage), readSnapshot(memberPage)]);

	const created = await creatorPage.evaluate((enrollment) => {
		const api = window.__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("creator arena API missing");
		return api.create(enrollment);
	}, memberInit.enrollment);
	expect(created.ready).toBe(true);
	expect(created.role).toBe("creator");

	const joined = await memberPage.evaluate((inv) => {
		const api = window.__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("member arena API missing");
		return api.join(inv);
	}, created.invite);
	expect(joined.ready).toBe(true);
	expect(joined.role).toBe("member");

	await expect
		.poll(async () => (await readSnapshot(creatorPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
		.toBeGreaterThanOrEqual(1);
	await expect
		.poll(async () => (await readSnapshot(memberPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
		.toBeGreaterThanOrEqual(1);

	// Wait until host-migration handshake completes on both peers and Creator sees Member as a connected target peer.
	await expect
		.poll(
			async () => {
				const c = (await readSnapshot(creatorPage, true)).hostMigration;
				const m = (await readSnapshot(memberPage, true)).hostMigration;
				return c.ready && m.ready && c.availablePeers.some((p) => p.peerId === memberInit.localPeerId && p.connected);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);

	return Object.freeze({ creatorPeerId: creatorInit.localPeerId, memberPeerId: memberInit.localPeerId });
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

test("3D Arena Live Host Migration: click + Backup (1/2) -> abrupt Creator tab close -> automatic Member pacemaker failover + continued 3D building", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];

	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();
	let creatorClosed = false;

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await Promise.all([openArenaPage(creatorPage, creatorErrors), openArenaPage(memberPage, memberErrors)]);
		const { creatorPeerId, memberPeerId } = await connectCreatorAndMember(creatorPage, memberPage);

		// Verify live ephemeral 3D poses & durable blocks before host migration
		await expect
			.poll(async () => (await readTelemetry(memberPage)).remoteAvatars[creatorPeerId]?.framesReceived ?? 0, {
				timeout: 20_000,
			})
			.toBeGreaterThanOrEqual(1);

		for (const cell of [
			{ x: 11, z: 11, style: "beacon" as const, height: 3 },
			{ x: 12, z: 10, style: "cyan" as const, height: 2 },
		]) {
			await creatorPage.evaluate((c) => window.__TS_DRP_ARENA__?.placeCell(c), cell);
		}
		await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 13, z: 12, style: "magenta", height: 3 }));

		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).blocks.length, { timeout: 20_000 })
			.toBeGreaterThanOrEqual(3);

		// Collapse lobby panels for an unobstructed 3D viewport
		await Promise.all([
			creatorPage.evaluate(() => document.getElementById("lobbyPanel")?.classList.add("collapsed")),
			memberPage.evaluate(() => document.getElementById("lobbyPanel")?.classList.add("collapsed")),
		]);

		// 1. Click "+ Backup (1/2)" right in the Creator's live 3D Arena HUD!
		const backupBtn = creatorPage.getByTestId("btn-backup-1of2");
		await expect(backupBtn).toBeEnabled({ timeout: 15_000 });
		await backupBtn.click();

		// Verify both Creator and Member HUDs update to 1-of-2 Backup (epoch >= 1, 2 signers)
		await expect(creatorPage.getByTestId("host-migration-topology")).toHaveText("1-of-2 Backup", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("host-migration-epoch")).toContainText("2 signers", { timeout: 20_000 });

		await expect(memberPage.getByTestId("host-migration-topology")).toHaveText("1-of-2 Backup", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("2 signers", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-role")).toHaveText("Backup", { timeout: 10_000 });
		await expect(memberPage.getByTestId("host-migration-failover-badge")).toBeHidden();

		const preFailoverMemberSnap = await readSnapshot(memberPage, true);
		expect(preFailoverMemberSnap.hostMigration.epoch).toBe(1);
		expect(preFailoverMemberSnap.hostMigration.signerIds.length).toBe(2);
		expect(preFailoverMemberSnap.hostMigration.quorum).toBe(1);
		expect(preFailoverMemberSnap.hostMigration.localRole).toBe("backup");
		expect(preFailoverMemberSnap.hostMigration.signerPeers).toContain(memberPeerId);

		// 2. Abruptly close the Creator browser tab!
		await creatorPage.close();
		await creatorContext.close();
		creatorClosed = true;

		// 3. Verify Member tab automatically runs real pacemaker failover -> promotes to active host/leader!
		await expect(memberPage.getByTestId("host-migration-failover-badge")).toBeVisible({ timeout: 25_000 });
		await expect(memberPage.getByTestId("host-migration-failover-badge")).toContainText("FAILOVER ACTIVE");
		await expect(memberPage.getByTestId("host-migration-role")).toHaveText("Leader", { timeout: 15_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 2", { timeout: 15_000 });

		const postFailoverSnap = await readSnapshot(memberPage, true);
		expect(postFailoverSnap.hostMigration.failoverActive).toBe(true);
		expect(postFailoverSnap.hostMigration.failoverCount).toBeGreaterThanOrEqual(1);
		expect(postFailoverSnap.hostMigration.localRole).toBe("leader");
		expect(postFailoverSnap.hostMigration.epoch).toBeGreaterThanOrEqual(2);
		expect(postFailoverSnap.hostMigration.lastTransition?.failoverOccurred).toBe(true);
		expect(postFailoverSnap.hostMigration.lastTransition?.round).toBeGreaterThanOrEqual(1);

		// 4. Member continues placing durable 3D blocks after Creator is gone AND seals next epoch cleanly!
		const blocksBefore = postFailoverSnap.blocks.length;
		await memberPage.evaluate(async () => {
			const api = window.__TS_DRP_ARENA__;
			if (api === undefined) throw new Error("member arena API missing");
			await api.placeCell({ x: 14, z: 14, style: "emerald", height: 4 });
			await api.placeCell({ x: 10, z: 14, style: "beacon", height: 4 });
		});

		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).blocks.length, { timeout: 15_000 })
			.toBeGreaterThanOrEqual(blocksBefore + 2);

		const sealedNext = await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.triggerRollover());
		expect(sealedNext?.epoch).toBeGreaterThanOrEqual(3);
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 3", { timeout: 15_000 });

		// 5. Capture crisp screenshot of Member's live 3D Arena after automatic failover!
		await mkdir(dirname(FAILOVER_SCREENSHOT_PATH), { recursive: true });
		await memberPage.evaluate(() => {
			window.__TS_DRP_ARENA__?.setCameraMode("overview");
			window.__TS_DRP_ARENA__?.firePulse();
		});
		await memberPage.waitForTimeout(220);
		await memberPage.screenshot({ path: FAILOVER_SCREENSHOT_PATH });

		console.log(
			JSON.stringify({
				scenario: "3d-arena-backup-1of2-failover",
				preFailoverEpoch: preFailoverMemberSnap.hostMigration.epoch,
				postFailoverEpoch: postFailoverSnap.hostMigration.epoch,
				postFailoverNextEpoch: sealedNext?.epoch,
				failoverCount: postFailoverSnap.hostMigration.failoverCount,
				failoverRound: postFailoverSnap.hostMigration.lastTransition?.round,
				blocksAfterFailover: (await readSnapshot(memberPage, true)).blocks.length,
				screenshot: FAILOVER_SCREENSHOT_PATH,
			})
		);

		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);
	} finally {
		if (!creatorClosed) {
			await creatorContext.close().catch(() => undefined);
		}
		await memberContext.close().catch(() => undefined);
	}
});

test("3D Arena Live Host Migration: click Handoff (1/1) -> clean sole host transfer to Member -> Creator demoted", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];

	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();
	let creatorClosed = false;

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await Promise.all([openArenaPage(creatorPage, creatorErrors), openArenaPage(memberPage, memberErrors)]);
		await connectCreatorAndMember(creatorPage, memberPage);

		// Click "Handoff (1/1)" right in the Creator's live 3D Arena HUD!
		const handoffBtn = creatorPage.getByTestId("btn-handoff-1of1");
		await expect(handoffBtn).toBeEnabled({ timeout: 15_000 });
		await handoffBtn.click();

		// Creator is cleanly demoted to Member; Member becomes sole 1-of-1 Leader!
		await expect(creatorPage.getByTestId("host-migration-role")).toHaveText("Member", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("btn-handoff-1of1")).toBeDisabled();

		await expect(memberPage.getByTestId("host-migration-role")).toHaveText("Leader", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-topology")).toHaveText("1-of-1 Solo", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });

		// Original Creator leaves gracefully; NewHost continues placing 3D blocks and sealing epochs cleanly!
		await creatorPage.close();
		await creatorContext.close();
		creatorClosed = true;

		await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 11, z: 12, style: "amber", height: 3 }));
		const sealed = await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.triggerRollover());
		expect(sealed?.epoch).toBeGreaterThanOrEqual(2);
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 2", { timeout: 15_000 });

		const finalMember = await readSnapshot(memberPage, true);
		expect(finalMember.hostMigration.localRole).toBe("leader");
		expect(finalMember.hostMigration.failoverActive).toBe(false);
		expect(finalMember.blocks.length).toBeGreaterThanOrEqual(1);

		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);
	} finally {
		if (!creatorClosed) {
			await creatorContext.close().catch(() => undefined);
		}
		await memberContext.close().catch(() => undefined);
	}
});
