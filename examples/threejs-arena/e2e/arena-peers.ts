import { expect, type Page, test } from "@playwright/test";

import type { ArenaDebugApi, ArenaPageTelemetry } from "../src/arena-page";
import type { ArenaSnapshot } from "../src/arena-room";

/**
 * Open the arena and wait for the debug API.
 * @param page - Arena browser tab.
 * @param errors - Collector for uncaught exceptions and console errors.
 * @param path - Arena URL relative to the test server.
 * @param startupTimeout - Milliseconds to wait for the debug API.
 */
export async function openArenaPage(page: Page, errors: string[], path = "/", startupTimeout = 30_000): Promise<void> {
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});
	await page.goto(path);
	await page.waitForFunction(
		() => Boolean((window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__),
		undefined,
		{ timeout: startupTimeout }
	);
}

/**
 * Read local counters and avatar state.
 * @param page - Arena browser tab.
 * @returns Current page telemetry.
 */
export async function readTelemetry(page: Page): Promise<ArenaPageTelemetry> {
	return page.evaluate(() => {
		const api = (window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("arena debug API missing");
		return api.telemetry();
	});
}

/**
 * Read the room projection.
 * @param page - Arena browser tab.
 * @param refresh - Fetch a new snapshot from the bridge.
 * @returns Cached or refreshed room snapshot.
 */
export async function readSnapshot(page: Page, refresh = false): Promise<ArenaSnapshot> {
	return page.evaluate((shouldRefresh) => {
		const api = (window as typeof window & { __TS_DRP_ARENA__?: ArenaDebugApi }).__TS_DRP_ARENA__;
		if (api === undefined) throw new Error("arena debug API missing");
		return shouldRefresh ? api.refresh() : Promise.resolve(api.snapshot());
	}, refresh);
}

/**
 * Connect two dialable arena tabs.
 * @param creatorPage - Tab that creates the room.
 * @param memberPage - Tab that joins by invitation.
 * @returns Peer IDs for both participants.
 */
export async function connectCreatorAndMember(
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
							event.kind === "rendezvous-registration" && (event.outcome === "accepted" || event.outcome === "partial")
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
	await Promise.all([request.post("http://127.0.0.1:26000/start"), request.post("http://127.0.0.1:26002/start")]);
});

test.afterEach(async ({ request }) => {
	await Promise.allSettled([
		request.post("http://127.0.0.1:4175/grid-control/registry/reset"),
		request.post("http://127.0.0.1:26000/start"),
		request.post("http://127.0.0.1:26002/start"),
	]);
});
