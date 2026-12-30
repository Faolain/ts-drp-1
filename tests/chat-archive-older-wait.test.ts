/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the scripted scene. */
import type { ArchiveManifest } from "@ts-drp/node/v3-room";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
	type ChatArchiveHistoryClient,
	loadOlderChatPage,
	olderChatPageNotice,
} from "../examples/chat/src/archive-history.js";

// How long "Load older" waits for a page that is unavailable because the room is moving to its next checkpoint. The
// clock, the room and its archive are scripted: how slow a real device is does not matter here.

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const root = (size: number): string => size.toString(16).padStart(64, "0");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// A room and its archive, each at a number of pages of its own, and a click that takes `slow` ms per request.
function scene(slow = 0, added = false) {
	const at = { room: 5, archive: 5, serves: true, peers: true, pin: undefined as number | undefined, asked: 0 };
	const manifest = (size: number): ArchiveManifest => ({
		objectId: "room",
		epoch: size,
		archiveRootDigest: root(size),
		archiveIndexSize: size,
		lastArchivedOrdinal: size,
		revision: size,
	});
	const history = {
		inspect: () => ({
			bootstrapped: at.pin !== undefined,
			pin: at.pin === undefined ? null : { archiveIndexRoot: root(at.pin), archiveIndexSize: at.pin },
			maxCachePages: 8,
		}),
		bootstrapFromSession: () => {
			if (at.archive !== at.room)
				return Promise.resolve({ ok: false, code: "ARCHIVE_PIN_INVALID", detail: "technical" });
			at.pin = at.room;
			return Promise.resolve({ ok: true });
		},
		loadOlderPage: async () => {
			at.asked++;
			await sleep(slow);
			return at.serves && at.pin === at.archive
				? { ok: true, leafIndex: at.archive - 1, added }
				: { ok: false, code: "CERTIFIED_UNAVAILABLE", detail: "technical" };
		},
	} as unknown as ChatArchiveHistoryClient;
	const click = async (signal?: AbortSignal): Promise<{ notice: string; ms: number }> => {
		const start = Date.now();
		const loading = loadOlderChatPage(
			history,
			{
				objectId: "room",
				archiveRootDigest: () => root(at.room),
				createArchiveSegmentTransport: () => ({
					getManifest: () => Promise.resolve(at.peers ? manifest(at.archive) : null),
					getSegment: () => Promise.reject(new Error("not asked here")),
				}),
			},
			{ mayStillCome: () => at.peers, ...(signal === undefined ? {} : { signal }) }
		).then((loaded) => ({ notice: olderChatPageNotice(loaded), ms: Date.now() - start }));
		const [result] = await Promise.all([loading, vi.advanceTimersByTimeAsync(1_000_000)]);
		return result;
	};
	return { at, click };
}
const LATER = "Older messages cannot be loaded right now. Please try again in a moment.";

it.each([true, false])("waits for a room that adopts slowly, a page read before: %s", async (readBefore) => {
	const { at, click } = scene();
	if (readBefore) at.pin = 5;
	at.archive = 6;
	setTimeout(() => (at.room = 6), 60_000);
	const { notice, ms } = await click();
	expect(notice).toBe("Merkle verified · page 5");
	expect(ms).toBeGreaterThanOrEqual(60_000);
	expect(ms).toBeLessThan(61_000);
	expect(at.asked).toBeLessThanOrEqual(2);
});

it("goes on when the room keeps moving on before a busy archive comes to the request", async () => {
	const { at, click } = scene(4_000);
	for (let turn = 1; turn <= 10; turn++) setTimeout(() => (at.room = at.archive = 5 + turn), turn * 3_900);
	const { notice, ms } = await click();
	expect(notice).toBe("Merkle verified · page 14");
	expect(ms).toBeGreaterThan(39_000);
	expect(ms).toBeLessThan(48_000);
});

it("ends in plain words when the room never follows its archive", async () => {
	const { at, click } = scene();
	at.archive = 6;
	const { notice, ms } = await click();
	expect(notice).toBe(LATER);
	expect(ms).toBeGreaterThanOrEqual(300_000);
	expect(ms).toBeLessThan(301_000);
});

it("does not wait that long when the room is not moving on, and not at all when nobody could serve the page", async () => {
	const { at, click } = scene();
	at.serves = false;
	const standing = await click();
	expect(standing.notice).toBe(LATER);
	expect(standing.ms).toBeGreaterThanOrEqual(10_000);
	expect(standing.ms).toBeLessThan(11_000);
	at.peers = false;
	expect(await click()).toEqual({ notice: LATER, ms: 0 });
});

it("shares the rollover limit across all pages added during a click", async () => {
	const { at, click } = scene(100_000, true);
	expect((await click()).ms).toBe(300_000);
	expect(at.asked).toBe(3);
});

it("starts no further reads when the room closes during a slow catch-up page", async () => {
	const { at, click } = scene(4_000, true);
	const closing = new AbortController();
	setTimeout(() => closing.abort(), 1_000);
	await expect(click(closing.signal)).rejects.toMatchObject({ name: "AbortError" });
	expect(at.asked).toBe(1);
});
