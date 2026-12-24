import { expect, type Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";

import { installGridRoomHeadAuthority } from "./fixtures/phase-3a1b/grid-room-head-authority";

const SAMPLE_COUNT = 300;
const SAMPLE_INTERVAL_MS = 33;
const TARGETED_READY = readFileSync("packages/ephemeral/src/index.ts", "utf8").includes("publishTo(");
const ZONE_SOURCE = readFileSync("examples/grid/src/v3-zone.ts", "utf8");
const ROUTE_HEADER_BYTES = 33;
// Compact v4 ephemeral frame header: 1 B version (4) + 1 B flags/class + 32 B contextTag + 1 B epoch varint (saves 54 B vs v3).
const COMPACT_EPHEMERAL_HEADER_BYTES = 35;
const PROJECTION_HEADER_BYTES = 33;
const PROJECTION_RECORD_BYTES = 17;
const MAX_ENTITY_COUNT = 32;

function targetedCompositionIsOwned(): boolean {
	const start = ZONE_SOURCE.indexOf("async publishAoiPopulation(");
	const end = ZONE_SOURCE.indexOf("async rehearseMigration(", start);
	if (start < 0 || end <= start) return false;
	const owner = ZONE_SOURCE.slice(start, end);
	return (
		owner.includes("selectAoiEntityDeltas(") &&
		owner.includes("createAoiProjectionSender(") &&
		owner.includes('class: "unreliable-unordered"') &&
		owner.includes("ephemeral.publishTo(") &&
		!owner.includes("ephemeral.publish({")
	);
}

interface EntityDelta {
	readonly entityId: number;
	readonly sequence: number;
	readonly x: number;
	readonly y: number;
}

interface ZoneSnapshot {
	readonly acceptedOperationDigest: string;
	readonly aoiPopulations: Readonly<Record<string, readonly EntityDelta[]>>;
	readonly blocks: readonly Readonly<{
		readonly id: string;
		readonly kind: string;
		readonly x: number;
		readonly y: number;
	}>[];
	readonly durableVertexCount: number;
	readonly enrollment: string;
	readonly invite: string;
	readonly localPeerId: string;
	readonly rawTransport: Readonly<{
		readonly fallbackCount: 0;
		readonly links: readonly Readonly<{ readonly peerId: string }>[];
		readonly routedBytesReceived: number;
		readonly routedBytesSent: number;
	}>;
	readonly ready: boolean;
	readonly transientPositions: Readonly<Record<string, Readonly<{ readonly x: number; readonly y: number }>>>;
	readonly zoneId: string;
	readonly transportPeerAuthors: readonly { readonly peerId: string }[];
}

interface ZoneApi {
	create(memberEnrollments: string | readonly string[]): Promise<void>;
	join(invite: string): Promise<void>;
	placeBlock(
		input: Readonly<{ readonly id: string; readonly kind: string; readonly x: number; readonly y: number }>
	): Promise<void>;
	publishAoiPopulation(
		input: Readonly<{
			readonly entities: readonly EntityDelta[];
			readonly observerPeerId: string;
			readonly observerX: number;
			readonly observerY: number;
			readonly radius: number;
		}>
	): Promise<boolean>;
	snapshot(): ZoneSnapshot;
}

interface GridSessionSnapshot {
	readonly connections?: readonly Readonly<{ readonly peerId: string }>[];
	readonly controlPlaneEvents?: readonly Readonly<{ readonly kind?: string; readonly outcome?: string }>[];
	readonly relayReservations?: readonly unknown[];
}

declare global {
	interface Window {
		readonly __TS_DRP_GRID_SESSION__?: Readonly<{ snapshot(): GridSessionSnapshot }>;
		readonly __TS_DRP_V3_ZONE__?: ZoneApi;
	}
}

async function openGrid(page: Page): Promise<void> {
	// Grid hosts its zone in a room worker by default; this suite drives the main-thread zone it was
	// written against (its synchronous snapshot and the page's own node), so it opts out with
	// `?mainThread`. The worker default is covered by tests/room-worker-grid.pw.ts and the FPS gate.
	await page.goto("/?mainThread");
	await page.waitForFunction(
		() => window.__TS_DRP_GRID_SESSION__ !== undefined && window.__TS_DRP_V3_ZONE__ !== undefined
	);
	await expect(page.locator("#loadingMessage")).toBeHidden();
}

async function waitForPeerReady(page: Page): Promise<void> {
	await expect
		.poll(
			async () =>
				page.evaluate(() => {
					const session = window.__TS_DRP_GRID_SESSION__?.snapshot();
					const reservations = session?.relayReservations ?? [];
					const events = session?.controlPlaneEvents ?? [];
					const connections = session?.connections ?? [];
					return (
						reservations.length >= 1 &&
						connections.length >= 1 &&
						events.some((event) => event.kind === "rendezvous-registration" && event.outcome === "accepted")
					);
				}),
			{ timeout: 30_000 }
		)
		.toBe(true);
}

async function zone(page: Page): Promise<ZoneSnapshot> {
	return page.evaluate(() => {
		const api = window.__TS_DRP_V3_ZONE__;
		if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
		return api.snapshot();
	});
}

test.skip(!TARGETED_READY, "E4-02 GREEN is dormant until targeted publication exists");

test("one real observer receives 32 targeted entities below the routed downstream budget", async ({ browser }) => {
	test.setTimeout(300_000);
	expect(targetedCompositionIsOwned()).toBe(true);
	const creatorContext = await browser.newContext();
	const observerContext = await browser.newContext();
	const excludedContext = await browser.newContext();
	// Three distinct players, each with its own external room-head account (matching E4-03 / E5-02):
	// sharing one account across independent players causes whichever player advances the floor first
	// to lock out the others.
	await Promise.all([
		installGridRoomHeadAuthority([creatorContext]),
		installGridRoomHeadAuthority([observerContext], undefined, "create-then-reopen"),
		installGridRoomHeadAuthority([excludedContext], undefined, "create-then-reopen"),
	]);
	const creator = await creatorContext.newPage();
	const observer = await observerContext.newPage();
	const excluded = await excludedContext.newPage();
	try {
		await openGrid(creator);
		await waitForPeerReady(creator);
		await Promise.all([openGrid(observer), openGrid(excluded)]);
		await Promise.all([waitForPeerReady(observer), waitForPeerReady(excluded)]);
		const [creatorInitial, observerInitial, excludedInitial] = await Promise.all([
			zone(creator),
			zone(observer),
			zone(excluded),
		]);
		const creatorPeerId = creatorInitial.localPeerId;
		const observerPeerId = observerInitial.localPeerId;
		const excludedPeerId = excludedInitial.localPeerId;
		const observerEnrollment = observerInitial.enrollment;
		const excludedEnrollment = excludedInitial.enrollment;
		await creator.evaluate(
			async ({ excludedMember, observerMember }) => {
				const api = window.__TS_DRP_V3_ZONE__;
				if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
				await api.create([observerMember, excludedMember]);
			},
			{ excludedMember: excludedEnrollment, observerMember: observerEnrollment }
		);
		const created = await zone(creator);
		// Join observer and excluded sequentially after all peers are relay/rendezvous-ready so
		// each joiner's room-presence discovery and durable join vertex converge cleanly even on 2-vCPU CI.
		await observer.evaluate(async (invite) => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
			await api.join(invite);
		}, created.invite);
		await expect.poll(async () => (await zone(creator)).durableVertexCount, { timeout: 30_000 }).toBe(2);
		await excluded.evaluate(async (invite) => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
			await api.join(invite);
		}, created.invite);
		await expect.poll(async () => (await zone(creator)).durableVertexCount, { timeout: 30_000 }).toBe(3);
		await expect.poll(async () => (await zone(observer)).durableVertexCount, { timeout: 30_000 }).toBe(3);
		await expect.poll(async () => (await zone(excluded)).durableVertexCount, { timeout: 30_000 }).toBe(3);
		await expect
			.poll(async () => (await zone(creator)).rawTransport.links.map(({ peerId }) => peerId).sort())
			.toEqual([excludedPeerId, observerPeerId].sort());
		await expect
			.poll(async () => (await zone(observer)).rawTransport.links.map(({ peerId }) => peerId))
			.toContain(creatorPeerId);
		await expect
			.poll(async () => (await zone(excluded)).rawTransport.links.map(({ peerId }) => peerId))
			.toContain(creatorPeerId);
		const durableBaseline = (await zone(creator)).durableVertexCount;
		const senderBytesBaseline = (await zone(creator)).rawTransport.routedBytesSent;
		const receiverBytesBaseline = (await zone(observer)).rawTransport.routedBytesReceived;
		const excludedBytesBaseline = (await zone(excluded)).rawTransport.routedBytesReceived;
		const entities = Array.from({ length: 34 }, (_, index) => ({
			entityId: index + 1,
			sequence: 0,
			x: index,
			y: 0,
		}));
		const startedAt = Date.now();
		await creator.evaluate(
			async ({ campaignEntities, intervalMs, observerId, sampleCount }) => {
				const api = window.__TS_DRP_V3_ZONE__;
				if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
				const campaignStartedAt = performance.now();
				for (let sequence = 0; sequence < sampleCount; sequence += 1) {
					if (sequence > 0) {
						const dueAt = campaignStartedAt + sequence * intervalMs;
						await new Promise((resolve) => setTimeout(resolve, Math.max(0, dueAt - performance.now())));
					}
					const accepted = await api.publishAoiPopulation({
						entities: campaignEntities.map((entity) => ({ ...entity, sequence })),
						observerPeerId: observerId,
						observerX: 0,
						observerY: 0,
						radius: 64,
					});
					if (!accepted) throw new Error("E402_TARGETED_PUBLICATION_REJECTED");
				}
			},
			{
				campaignEntities: entities,
				intervalMs: SAMPLE_INTERVAL_MS,
				observerId: observerPeerId,
				sampleCount: SAMPLE_COUNT,
			}
		);
		const elapsedSeconds = Math.max((Date.now() - startedAt) / 1_000, (SAMPLE_COUNT * SAMPLE_INTERVAL_MS) / 1_000);
		await expect
			.poll(async () => (await zone(observer)).aoiPopulations[creatorPeerId]?.[0]?.sequence)
			.toBe(SAMPLE_COUNT - 1);
		const observerAfter = await zone(observer);
		const excludedAfter = await zone(excluded);
		expect(observerAfter.aoiPopulations[creatorPeerId]).toEqual(
			Array.from({ length: 32 }, (_, index) => ({
				entityId: index + 1,
				sequence: SAMPLE_COUNT - 1,
				x: index,
				y: 0,
			}))
		);
		expect(excludedAfter.aoiPopulations[creatorPeerId]).toBeUndefined();
		const routedBytesReceived = observerAfter.rawTransport.routedBytesReceived - receiverBytesBaseline;
		const routedBytesSent = (await zone(creator)).rawTransport.routedBytesSent - senderBytesBaseline;
		const excludedRoutedBytes = excludedAfter.rawTransport.routedBytesReceived - excludedBytesBaseline;
		const expectedRoutedBytesPerBatch =
			ROUTE_HEADER_BYTES +
			COMPACT_EPHEMERAL_HEADER_BYTES +
			PROJECTION_HEADER_BYTES +
			MAX_ENTITY_COUNT * PROJECTION_RECORD_BYTES;
		expect(routedBytesSent).toBe(expectedRoutedBytesPerBatch * SAMPLE_COUNT);
		expect(routedBytesReceived).toBe(routedBytesSent);
		expect(excludedRoutedBytes).toBe(0);
		expect(observerAfter.rawTransport.links.map(({ peerId }) => peerId)).toContain(creatorPeerId);
		expect(excludedAfter.rawTransport.links.map(({ peerId }) => peerId)).toContain(creatorPeerId);
		const routedBitsPerSecond = (routedBytesReceived * 8) / elapsedSeconds;
		expect(routedBitsPerSecond).toBeGreaterThan(123_360);
		expect(routedBitsPerSecond).toBeLessThan(256_000);
		for (const page of [creator, observer, excluded]) {
			expect((await zone(page)).durableVertexCount).toBe(durableBaseline);
			expect((await zone(page)).rawTransport.fallbackCount).toBe(0);
		}

		await creator.evaluate(async () => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
			await api.placeBlock({ id: "after-aoi", kind: "stone", x: 1, y: 2 });
		});
		for (const page of [creator, observer, excluded]) {
			await expect
				.poll(async () => (await zone(page)).blocks)
				.toEqual([{ id: "after-aoi", kind: "stone", x: 1, y: 2 }]);
			expect((await zone(page)).durableVertexCount).toBe(durableBaseline + 1);
		}
	} finally {
		await Promise.all([creatorContext.close(), observerContext.close(), excludedContext.close()]);
	}
});

test("four players who all move see each other", async ({ browser }) => {
	const contexts = await Promise.all(Array.from({ length: 4 }, () => browser.newContext()));
	try {
		await Promise.all(
			contexts.map((context, index) =>
				installGridRoomHeadAuthority([context], undefined, index === 0 ? undefined : "create-then-reopen")
			)
		);
		const pages: Page[] = [];
		for (const context of contexts) {
			const page = await context.newPage();
			await openGrid(page);
			await waitForPeerReady(page);
			pages.push(page);
		}
		const [creator, ...members] = pages;
		const peerIds = await Promise.all(pages.map(async (page) => (await zone(page)).localPeerId));
		const enrollments = await Promise.all(members.map(async (page) => (await zone(page)).enrollment));
		await creator.evaluate((invited) => window.__TS_DRP_V3_ZONE__?.create(invited), enrollments);
		const { invite } = await zone(creator);
		for (const [index, member] of members.entries()) {
			await member.evaluate((value) => window.__TS_DRP_V3_ZONE__?.join(value), invite);
			await expect.poll(async () => (await zone(creator)).durableVertexCount).toBe(index + 2);
		}
		// Each player takes a different number of steps, so no position can stand in for another.
		for (const [index, page] of pages.entries()) {
			for (let step = 0; step <= index; step += 1) await page.keyboard.press("d");
		}
		const positions = Object.fromEntries(peerIds.map((peerId, index) => [peerId, { x: index + 1, y: 0 }]));
		await expect
			.poll(() => Promise.all(pages.map(async (page) => (await zone(page)).transientPositions)))
			.toEqual(pages.map(() => positions));
	} finally {
		await Promise.all(contexts.map((context) => context.close()));
	}
});

test("a player who moved, reloaded the page and rejoined is seen on the first key press", async ({ browser }) => {
	test.setTimeout(120_000);
	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();
	await Promise.all([
		installGridRoomHeadAuthority([creatorContext]),
		installGridRoomHeadAuthority([memberContext], undefined, "create-then-reopen"),
	]);
	// Grid sends each move once, and only to players on the zone's list, which can arrive after the link.
	const linked = async (page: Page, peerId: string): Promise<void> => {
		await expect
			.poll(
				async () => {
					const { rawTransport, transportPeerAuthors } = await zone(page);
					return (
						rawTransport.links.some((link) => link.peerId === peerId) &&
						transportPeerAuthors.some((entry) => entry.peerId === peerId)
					);
				},
				{ timeout: 30_000 }
			)
			.toBe(true);
	};
	const join = async (page: Page, invite: string): Promise<void> => {
		await page.evaluate(async (value) => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
			await api.join(value);
		}, invite);
	};
	try {
		const creator = await creatorContext.newPage();
		await openGrid(creator);
		await waitForPeerReady(creator);
		const member = await memberContext.newPage();
		await openGrid(member);
		await waitForPeerReady(member);
		const creatorPeerId = (await zone(creator)).localPeerId;
		const { enrollment, localPeerId: memberPeerId } = await zone(member);
		const seen = async (): Promise<unknown> => (await zone(creator)).transientPositions[memberPeerId];
		await creator.evaluate(async (value) => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E402_ZONE_API_ABSENT");
			await api.create([value]);
		}, enrollment);
		const { invite } = await zone(creator);
		await join(member, invite);
		await linked(member, creatorPeerId);
		await linked(creator, memberPeerId);
		for (let x = 1; x <= 10; x += 1) {
			await member.keyboard.press("d");
			await expect.poll(seen).toEqual({ x, y: 0 });
		}

		// The creator keeps its page, and with it what it remembers of the member's ten moves.
		await openGrid(member);
		await waitForPeerReady(member);
		expect((await zone(member)).localPeerId).toBe(memberPeerId);
		await join(member, invite);
		await linked(member, creatorPeerId);
		await linked(creator, memberPeerId);
		await member.keyboard.press("w");
		await expect.poll(seen).toEqual({ x: 0, y: 1 });
	} finally {
		await Promise.all([creatorContext.close(), memberContext.close()]);
	}
});
