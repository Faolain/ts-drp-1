import { expect, type Page, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { connectCreatorAndMember, openArenaPage, readSnapshot, readTelemetry } from "./arena-peers";
const SCREENSHOT_DIR = resolve(process.env.ARENA_SCREENSHOT_DIR ?? "e2e/screenshots");
const HOST_GONE_SCREENSHOT_PATH = resolve(
	process.env.HOST_MIGRATION_SCREENSHOT_PATH ?? resolve(SCREENSHOT_DIR, "member-host-gone-3d.png")
);
const HOST_GONE = "The host has left. This room can only be viewed until the host comes back.";

/**
 * Wait until the Creator can name the member as a co-host. The page shows no control for that: a co-host could
 * not keep the room going without the Creator, so these tests use the page's debug API.
 * @param page - The Creator's tab.
 */
async function expectCoHostAvailable(page: Page): Promise<void> {
	await expect
		.poll(
			async () => {
				const { hostMigration } = await readSnapshot(page, true);
				return hostMigration.ready && hostMigration.localRole === "leader"
					? hostMigration.availablePeers.filter((peer) => peer.connected).length
					: 0;
			},
			{ timeout: 15_000 }
		)
		.toBeGreaterThanOrEqual(1);
}

/**
 * Check that a member whose room lost its creator is told so, and changes nothing.
 * @param page - The member's tab.
 */
async function expectReadOnly(page: Page): Promise<void> {
	await expect(page.getByTestId("read-only-notice")).toBeVisible({ timeout: 25_000 });
	await expect(page.getByTestId("read-only-notice")).toContainText(HOST_GONE);
	await expect(page.getByTestId("host-migration-failover-badge")).toBeHidden();
	await expect(page.locator("#rolloverBtn")).toBeDisabled();
	const before = await readSnapshot(page, true);
	const refused = await page.evaluate(async () => {
		const api = window.__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("member arena API missing");
		const outcome = (task: Promise<unknown>): Promise<string> =>
			task.then(
				() => "accepted",
				(error: unknown) => (error instanceof Error ? error.name + ": " + error.message : String(error))
			);
		return {
			place: await outcome(api.placeCell({ x: 14, z: 14, style: "emerald", height: 4 })),
			rollover: await outcome(api.triggerRollover()),
		};
	});
	expect(refused.place).toContain("V3RoomReadOnly");
	expect(refused.rollover).toContain(HOST_GONE);
	const after = await readSnapshot(page, true);
	expect(after.blocks).toEqual(before.blocks);
	expect(after.epoch).toBe(before.epoch);
	expect(after.hostMigration.epoch).toBe(before.hostMigration.epoch);
}

test("3D Arena Live Host Migration: + Backup (1/2) -> abrupt Creator tab close -> read-only room -> the returning Creator reopens it", async ({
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

		// 1. The Creator names the member as its backup (1/2).
		await expectCoHostAvailable(creatorPage);
		await creatorPage.evaluate(() => window.__TS_DRP_ARENA__?.hostMigrationBackup());

		// Verify both Creator and Member HUDs update to 1-of-2 Backup (epoch >= 1, 2 signers)
		await expect(creatorPage.getByTestId("host-migration-topology")).toHaveText("1-of-2 Backup", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("host-migration-epoch")).toContainText("2 signers", { timeout: 20_000 });

		await expect(memberPage.getByTestId("host-migration-topology")).toHaveText("1-of-2 Backup", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("2 signers", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-role")).toHaveText("Backup", { timeout: 10_000 });
		await expect(memberPage.getByTestId("host-migration-failover-badge")).toBeHidden();

		const backupSnap = await readSnapshot(memberPage, true);
		expect(backupSnap.hostMigration.epoch).toBe(1);
		expect(backupSnap.hostMigration.signerIds.length).toBe(2);
		expect(backupSnap.hostMigration.quorum).toBe(1);
		expect(backupSnap.hostMigration.localRole).toBe("backup");
		expect(backupSnap.hostMigration.signerPeers).toContain(memberPeerId);

		// 2. Abruptly close the Creator browser tab. The backup holds no key that closes the room's epochs,
		// so the room is read-only: nobody takes over in name only.
		const invite = (await readSnapshot(creatorPage)).invite;
		await creatorPage.close();
		await expectReadOnly(memberPage);

		await mkdir(dirname(HOST_GONE_SCREENSHOT_PATH), { recursive: true });
		await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.setCameraMode("overview"));
		await memberPage.waitForTimeout(220);
		await memberPage.screenshot({ path: HOST_GONE_SCREENSHOT_PATH });

		// 3. The Creator opens the arena again in the same browser: the room goes on by itself.
		const blocks = (await readSnapshot(memberPage, true)).blocks;
		const returnedPage = await creatorContext.newPage();
		await openArenaPage(returnedPage, creatorErrors);
		const returned = await returnedPage.evaluate((value) => window.__TS_DRP_ARENA__?.join(value), invite);
		expect(returned?.role).toBe("creator");
		expect(returned?.localPeerId).toBe(creatorPeerId);
		await expect(memberPage.getByTestId("read-only-notice")).toBeHidden({ timeout: 60_000 });
		await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 10, z: 14, style: "beacon", height: 4 }));
		await expect
			.poll(async () => (await readSnapshot(returnedPage, true)).blocks, { timeout: 30_000 })
			.toEqual(expect.arrayContaining([...blocks, expect.objectContaining({ x: 10, z: 14, style: "beacon" })]));
		await returnedPage.evaluate(() => window.__TS_DRP_ARENA__?.triggerRollover());
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).epoch, { timeout: 30_000 })
			.toBeGreaterThan(backupSnap.epoch);

		expect(creatorErrors).toEqual([]);
		// The member's node dials the creator that left; that this fails is the point of the test.
		expect(memberErrors.filter((error) => !error.includes("::connect:group: AggregateError"))).toEqual([]);
	} finally {
		await creatorContext.close().catch(() => undefined);
		await memberContext.close().catch(() => undefined);
	}
});

test("3D Arena Live Host Migration: Handoff (1/1) -> clean sole host transfer to Member -> Creator demoted -> read-only once the Creator leaves", async ({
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

		// The page offers no takeover: nobody could keep the room going without the Creator.
		await expect(creatorPage.getByRole("button", { name: /backup|quorum|bft|handoff/iu })).toHaveCount(0);
		await expectCoHostAvailable(creatorPage);
		await creatorPage.evaluate(() => window.__TS_DRP_ARENA__?.hostMigrationHandoff());

		// Creator is cleanly demoted to Member; Member becomes sole 1-of-1 Leader!
		await expect(creatorPage.getByTestId("host-migration-role")).toHaveText("Member", { timeout: 20_000 });
		await expect(creatorPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });

		await expect(memberPage.getByTestId("host-migration-role")).toHaveText("Leader", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-topology")).toHaveText("1-of-1 Solo", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-epoch")).toContainText("Ep 1", { timeout: 20_000 });

		// The handoff did not give the new host the key that closes the room's epochs: while the Creator is
		// connected the room goes on, and once the Creator leaves it can only be viewed.
		await memberPage.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 11, z: 12, style: "amber", height: 3 }));
		await expect.poll(async () => (await readSnapshot(creatorPage, true)).blocks.length, { timeout: 20_000 }).toBe(1);
		await creatorPage.close();
		await creatorContext.close();
		creatorClosed = true;
		await expectReadOnly(memberPage);

		expect(creatorErrors).toEqual([]);
		// The member's node dials the creator that left; that this fails is the point of the test.
		expect(memberErrors.filter((error) => !error.includes("::connect:group: AggregateError"))).toEqual([]);
	} finally {
		if (!creatorClosed) {
			await creatorContext.close().catch(() => undefined);
		}
		await memberContext.close().catch(() => undefined);
	}
});
