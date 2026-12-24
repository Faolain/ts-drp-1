import { type CDPSession, expect, type Page, test } from "@playwright/test";
import { existsSync } from "node:fs";

import { installRtcObserver, resetRtcObserver, rtcObservations } from "./fixtures/e4-aoi/rtc-observer.js";
import type { RtcObservation } from "./fixtures/e4-aoi/rtc-observer.js";
import { installGridRoomHeadAuthority } from "./fixtures/phase-3a1b/grid-room-head-authority";
import { GRID_ROLLOVER_BUDGET } from "../examples/grid/src/rollover.js";

const OWNER_READY = existsSync("packages/ephemeral/src/aoi-projection.ts");
const LOSS_PERCENT = 30;
const SAMPLE_INTERVAL_MS = 33;

interface Entity {
	readonly entityId: number;
	readonly sequence: number;
	readonly x: number;
	readonly y: number;
}

interface ProjectionPacket {
	readonly baseKeyframeId: number;
	readonly baseKeyframeSequence: number;
	readonly batchId: number;
	readonly chunkCount: number;
	readonly chunkIndex: number;
	readonly generation: number;
	readonly kind: 1 | 2;
	readonly sequence: number;
}

interface ZoneSnapshot {
	readonly aoiPopulations: Readonly<Record<string, readonly Entity[]>>;
	readonly aoiProjection: Readonly<
		Record<
			string,
			Readonly<{
				readonly baseKeyframeId: number | null;
				readonly baseKeyframeSequence: number | null;
				readonly generation: number | null;
				readonly lastSequence: number | null;
				readonly waitingForKeyframe: boolean;
			}>
		>
	>;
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
	readonly outcomeContext: Readonly<{ readonly epoch: number }> | null;
	readonly rawTransport: Readonly<{
		readonly fallbackCount: 0;
		readonly links: readonly Readonly<{ readonly peerId: string }>[];
	}>;
	readonly zoneId: string;
}

interface ZoneApi {
	close(): Promise<void>;
	create(memberEnrollments: readonly string[]): Promise<void>;
	join(invite: string): Promise<void>;
	placeBlock(
		input: Readonly<{ readonly id: string; readonly kind: string; readonly x: number; readonly y: number }>
	): Promise<void>;
	publishAoiPopulation(
		input: Readonly<{
			readonly entities: readonly Entity[];
			readonly observerPeerId: string;
			readonly observerX: number;
			readonly observerY: number;
			readonly radius: number;
		}>
	): Promise<boolean>;
	snapshot(): ZoneSnapshot;
}

declare global {
	interface Window {
		readonly __TS_DRP_V3_ZONE__?: ZoneApi;
	}
}

// 0 means no limit. Chrome puts all WebRTC traffic of the page through one queue, so with a short one the page's libp2p
// traffic pushes raw AOI packets out while `packetLoss` is 0.
const PACKET_QUEUE_LENGTH = 0;
const KEYFRAME_INTERVAL = 30;
const LAST_KEYFRAME = 120;

function networkProfile(packetLoss: number): Readonly<Record<string, boolean | number | string>> {
	return Object.freeze({
		connectionType: "wifi",
		downloadThroughput: -1,
		latency: 40,
		offline: false,
		packetLoss,
		packetQueueLength: PACKET_QUEUE_LENGTH,
		packetReordering: packetLoss > 0,
		uploadThroughput: -1,
	});
}

async function emulateLoss(session: CDPSession, packetLoss: number): Promise<readonly string[]> {
	const { ruleIds } = await session.send("Network.emulateNetworkConditionsByRule", {
		matchedNetworkConditions: [{ ...networkProfile(packetLoss), urlPattern: "" }],
	});
	return ruleIds;
}

function decodeProjectionPacket(bytes: Uint8Array): ProjectionPacket | undefined {
	if (bytes.byteLength < 25 || bytes[0] !== 1 || (bytes[1] !== 1 && bytes[1] !== 2)) return undefined;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const recordCount = view.getUint8(24);
	const chunkIndex = view.getUint8(22);
	const chunkCount = view.getUint8(23);
	if (bytes.byteLength !== 25 + recordCount * 17 || chunkCount < 1 || chunkCount > 32 || chunkIndex >= chunkCount) {
		return undefined;
	}
	for (let index = 0; index < recordCount; index += 1) {
		const offset = 25 + index * 17;
		const operation = view.getUint8(offset);
		if (operation !== 1 && operation !== 2) return undefined;
		if (operation === 2 && (view.getInt32(offset + 9, false) !== 0 || view.getInt32(offset + 13, false) !== 0)) {
			return undefined;
		}
	}
	return Object.freeze({
		baseKeyframeId: view.getUint32(14, false),
		baseKeyframeSequence: view.getUint32(18, false),
		batchId: view.getUint32(6, false),
		chunkCount,
		chunkIndex,
		generation: view.getUint32(2, false),
		kind: view.getUint8(1) as 1 | 2,
		sequence: view.getUint32(10, false),
	});
}

function projectionPacketFromCarrier(carrier: readonly number[]): ProjectionPacket | undefined {
	const bytes = Uint8Array.from(carrier);
	const matches: ProjectionPacket[] = [];
	for (let offset = 0; offset <= bytes.byteLength - 25; offset += 1) {
		const decoded = decodeProjectionPacket(bytes.subarray(offset));
		if (decoded !== undefined) matches.push(decoded);
	}
	if (matches.length > 1) throw new Error("E403_AMBIGUOUS_PROJECTION_CARRIER");
	return matches[0];
}

function projectionPackets(
	records: readonly RtcObservation[],
	direction: RtcObservation["direction"]
): readonly ProjectionPacket[] {
	return records
		.filter(
			(record) =>
				record.direction === direction &&
				record.label === "ts-drp-ephemeral/1" &&
				record.maxRetransmits === 0 &&
				!record.ordered
		)
		.map(({ bytes }) => projectionPacketFromCarrier(bytes))
		.filter((packet): packet is ProjectionPacket => packet !== undefined);
}

/** The raw packets that the observer's browser received, seen before any product code handles them. */
async function receivedPackets(observer: Page): Promise<readonly ProjectionPacket[]> {
	return projectionPackets(await rtcObservations(observer), "message");
}

async function browserReceives(observer: Page, sequence: number): Promise<boolean> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		if ((await receivedPackets(observer)).some((packet) => packet.sequence === sequence)) return true;
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function openGrid(page: Page): Promise<void> {
	// Grid hosts its zone in a room worker by default; this suite drives the main-thread zone it was
	// written against (its synchronous snapshot and the page's own node), so it opts out with
	// `?mainThread`. The worker default is covered by tests/room-worker-grid.pw.ts and the FPS gate.
	await page.goto("/?mainThread");
	await page.waitForFunction(() => window.__TS_DRP_V3_ZONE__ !== undefined);
	await expect(page.locator("#loadingMessage")).toBeHidden();
}

async function zone(page: Page): Promise<ZoneSnapshot> {
	return page.evaluate(() => {
		const api = window.__TS_DRP_V3_ZONE__;
		if (api === undefined) throw new Error("E403_ZONE_API_ABSENT");
		return api.snapshot();
	});
}

async function publishCampaign(
	page: Page,
	observerPeerId: string,
	startSequence: number,
	count: number
): Promise<void> {
	await page.evaluate(
		async ({ observerId, sampleCount, sequenceStart }) => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E403_ZONE_API_ABSENT");
			for (let offset = 0; offset < sampleCount; offset += 1) {
				const sequence = sequenceStart + offset;
				const accepted = await api.publishAoiPopulation({
					entities: Array.from({ length: 34 }, (_, index) => ({
						entityId: index + 1,
						sequence,
						x: index + sequence,
						y: index,
					})),
					observerPeerId: observerId,
					observerX: sequence,
					observerY: 0,
					radius: 64,
				});
				if (!accepted) throw new Error("E403_TARGETED_PUBLICATION_REJECTED");
				await new Promise((resolve) => setTimeout(resolve, 33));
			}
		},
		{ observerId: observerPeerId, sampleCount: count, sequenceStart: startSequence }
	);
}

test.skip(!OWNER_READY, "E4-03 GREEN is dormant until the AOI projection owner exists");

test("three real clients recover targeted AOI state after raw loss without durable projection", async ({ browser }) => {
	test.setTimeout(300_000);
	const creatorContext = await browser.newContext();
	const observerContext = await browser.newContext();
	const excludedContext = await browser.newContext();
	// Three distinct players, each with its own external account (Track X's and d9346's setup): one
	// account shared by three devices advances its floor with whichever device installs a successor
	// first, and the product rightly refuses the other devices behind that floor. The observer
	// leaves and joins again, so a join reopens the floor its own account created.
	const HEAD_FACTORY = "__TS_DRP_GRID_ROOM_HEAD_AUTHORITY_FOR_OPEN__";
	await installGridRoomHeadAuthority([creatorContext], HEAD_FACTORY);
	await installGridRoomHeadAuthority([observerContext], HEAD_FACTORY, "create-then-reopen");
	await installGridRoomHeadAuthority([excludedContext], HEAD_FACTORY, "create-then-reopen");
	await Promise.all([
		creatorContext.addInitScript(installRtcObserver),
		observerContext.addInitScript(installRtcObserver),
		excludedContext.addInitScript(installRtcObserver),
	]);
	const creator = await creatorContext.newPage();
	const observer = await observerContext.newPage();
	const excluded = await excludedContext.newPage();
	const lossSession = await creatorContext.newCDPSession(creator);
	try {
		await lossSession.send("Network.enable");
		expect(await emulateLoss(lossSession, 0)).toHaveLength(1);
		await Promise.all([openGrid(creator), openGrid(observer), openGrid(excluded)]);
		const observerEnrollment = (await zone(observer)).enrollment;
		const excludedEnrollment = (await zone(excluded)).enrollment;
		await creator.evaluate(
			async ({ excludedMember, observerMember }) => {
				const api = window.__TS_DRP_V3_ZONE__;
				if (api === undefined) throw new Error("E403_ZONE_API_ABSENT");
				await api.create([observerMember, excludedMember]);
			},
			{ excludedMember: excludedEnrollment, observerMember: observerEnrollment }
		);
		const created = await zone(creator);
		await Promise.all([
			observer.evaluate((invite) => window.__TS_DRP_V3_ZONE__?.join(invite), created.invite),
			excluded.evaluate((invite) => window.__TS_DRP_V3_ZONE__?.join(invite), created.invite),
		]);
		const observerPeerId = (await zone(observer)).localPeerId;
		const excludedPeerId = (await zone(excluded)).localPeerId;
		// The shipped creator closes an epoch an idle period after its last admitted vertex (the
		// joins' vertices here); the campaign below admits none, so it runs in the epoch after that
		// rollover, once every client has installed it and the raw links are back. Otherwise the
		// rollover lands mid-campaign and resets the targeted state and the durable baseline.
		const epochOf = async (page: Page): Promise<number> => (await zone(page)).outcomeContext?.epoch ?? -1;
		const joinedEpoch = await epochOf(creator);
		await expect
			.poll(async () => Promise.all([epochOf(creator), epochOf(observer), epochOf(excluded)]), {
				timeout: GRID_ROLLOVER_BUDGET.idleMs + 60_000,
			})
			.toEqual([joinedEpoch + 1, joinedEpoch + 1, joinedEpoch + 1]);
		await expect
			.poll(async () => (await zone(creator)).rawTransport.links.map(({ peerId }) => peerId).sort())
			.toEqual([excludedPeerId, observerPeerId].sort());
		const creatorPeerId = (await zone(creator)).localPeerId;
		const durableBaseline = (await zone(creator)).durableVertexCount;

		await Promise.all([resetRtcObserver(creator), resetRtcObserver(observer)]);
		await publishCampaign(creator, observerPeerId, 0, 31);
		await expect.poll(async () => (await zone(observer)).aoiProjection[creatorPeerId]?.lastSequence).toBe(30);
		const installedSnapshot = await zone(observer);
		const installed = installedSnapshot.aoiPopulations[creatorPeerId];
		expect(installedSnapshot.aoiProjection[creatorPeerId]).toMatchObject({
			baseKeyframeId: 30,
			baseKeyframeSequence: 30,
			lastSequence: 30,
			waitingForKeyframe: false,
		});
		const initialSenderPackets = projectionPackets(await rtcObservations(creator), "send");
		const initialReceiverPackets = projectionPackets(await rtcObservations(observer), "message");
		expect(initialSenderPackets.map(({ sequence }) => sequence)).toEqual(
			Array.from({ length: 31 }, (_value, sequence) => sequence)
		);
		const initialSenderBySequence = new Map(initialSenderPackets.map((packet) => [packet.sequence, packet]));
		expect(initialReceiverPackets.length).toBeGreaterThan(0);
		expect(new Set(initialReceiverPackets.map(({ sequence }) => sequence)).size).toBe(initialReceiverPackets.length);
		for (const packet of initialReceiverPackets) expect(packet).toEqual(initialSenderBySequence.get(packet.sequence));
		expect(initialReceiverPackets.find(({ sequence }) => sequence === 30)).toMatchObject({
			baseKeyframeId: 30,
			baseKeyframeSequence: 30,
			batchId: 30,
			kind: 1,
			sequence: 30,
		});
		expect(initialSenderPackets[0]).toMatchObject({
			baseKeyframeId: 0,
			baseKeyframeSequence: 0,
			batchId: 0,
			chunkCount: 1,
			chunkIndex: 0,
			kind: 1,
			sequence: 0,
		});
		expect(
			initialSenderPackets.slice(1, 30).every(({ baseKeyframeId, kind }) => baseKeyframeId === 0 && kind === 2)
		).toBe(true);
		expect(initialSenderPackets[30]).toMatchObject({
			baseKeyframeId: 30,
			baseKeyframeSequence: 30,
			batchId: 30,
			kind: 1,
			sequence: 30,
		});

		await Promise.all([resetRtcObserver(creator), resetRtcObserver(observer)]);
		expect(await emulateLoss(lossSession, 100)).toHaveLength(1);
		await publishCampaign(creator, observerPeerId, 31, 5);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect((await zone(observer)).aoiPopulations[creatorPeerId]).toEqual(installed);
		expect(projectionPackets(await rtcObservations(creator), "send").map(({ sequence }) => sequence)).toEqual([
			31, 32, 33, 34, 35,
		]);
		expect(projectionPackets(await rtcObservations(observer), "message")).toEqual([]);

		expect(await emulateLoss(lossSession, 0)).toHaveLength(1);
		await publishCampaign(creator, observerPeerId, 36, 1);
		// Wait for 36 itself: SCTP can hold packets of the 100% phase back and send them now, and they open the gap too.
		await expect.poll(async () => (await receivedPackets(observer)).at(-1)?.sequence).toBe(36);
		await expect.poll(async () => (await zone(observer)).aoiProjection[creatorPeerId]?.waitingForKeyframe).toBe(true);
		expect((await zone(observer)).aoiPopulations[creatorPeerId]).toEqual(installed);
		const afterGapPackets = await receivedPackets(observer);
		expect(afterGapPackets.at(-1)).toMatchObject({
			baseKeyframeId: 30,
			baseKeyframeSequence: 30,
			kind: 2,
			sequence: 36,
		});

		expect(await emulateLoss(lossSession, LOSS_PERCENT)).toHaveLength(1);
		await publishCampaign(creator, observerPeerId, 37, 23);
		expect(await emulateLoss(lossSession, 0)).toHaveLength(1);
		// Nothing resends a keyframe on this channel, and one can be lost without emulated loss: when the retransmission
		// timer of a packet lost earlier expires, SCTP also gives up a message of which it has sent only a part. A player
		// then recovers on the next keyframe, so the stream goes on until the observer's browser has received one. The
		// product must install that very keyframe.
		let keyframe = 60;
		await publishCampaign(creator, observerPeerId, keyframe, 1);
		while (keyframe < LAST_KEYFRAME && !(await browserReceives(observer, keyframe))) {
			await publishCampaign(creator, observerPeerId, keyframe + 1, KEYFRAME_INTERVAL);
			keyframe += KEYFRAME_INTERVAL;
		}
		await expect.poll(async () => (await zone(observer)).aoiProjection[creatorPeerId]?.lastSequence).toBe(keyframe);
		const senderPackets = projectionPackets(await rtcObservations(creator), "send");
		const receiverPackets = projectionPackets(await rtcObservations(observer), "message");
		expect(senderPackets.map(({ sequence }) => sequence)).toEqual(
			Array.from({ length: keyframe - 30 }, (_value, index) => index + 31)
		);
		expect(receiverPackets.some(({ sequence }) => sequence >= 37 && sequence < 60)).toBe(true);
		expect(receiverPackets.filter(({ sequence }) => sequence >= 37 && sequence < 60).length).toBeLessThan(23);
		expect(receiverPackets.find(({ sequence }) => sequence === keyframe)).toMatchObject({
			baseKeyframeId: keyframe,
			baseKeyframeSequence: keyframe,
			batchId: keyframe,
			kind: 1,
			sequence: keyframe,
		});
		const recovered = await zone(observer);
		expect(recovered.aoiProjection[creatorPeerId]).toMatchObject({
			baseKeyframeId: keyframe,
			baseKeyframeSequence: keyframe,
			lastSequence: keyframe,
			waitingForKeyframe: false,
		});
		expect(recovered.aoiPopulations[creatorPeerId]).toHaveLength(32);
		expect((await zone(excluded)).aoiPopulations[creatorPeerId]).toBeUndefined();
		for (const page of [creator, observer, excluded]) {
			expect((await zone(page)).durableVertexCount).toBe(durableBaseline);
			expect((await zone(page)).rawTransport.fallbackCount).toBe(0);
		}

		await creator.evaluate(async () => {
			const api = window.__TS_DRP_V3_ZONE__;
			if (api === undefined) throw new Error("E403_ZONE_API_ABSENT");
			await api.placeBlock({ id: "e4-03-after-loss", kind: "stone", x: 4, y: 3 });
		});
		await observer.evaluate(() => window.__TS_DRP_V3_ZONE__?.close());
		await observer.evaluate((invite) => window.__TS_DRP_V3_ZONE__?.join(invite), created.invite);
		for (const page of [creator, observer, excluded]) {
			await expect
				.poll(async () => (await zone(page)).blocks)
				.toEqual([{ id: "e4-03-after-loss", kind: "stone", x: 4, y: 3 }]);
		}
	} finally {
		await emulateLoss(lossSession, 0).catch(() => []);
		await Promise.all([creatorContext.close(), observerContext.close(), excludedContext.close()]);
	}
});
