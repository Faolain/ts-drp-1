/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import "fake-indexeddb/auto";
import { decodeCanonical } from "@ts-drp/canonical";
import { type ArchiveManifest, type ArchiveSegmentFetchResult, type ColdJoinArchivePin } from "@ts-drp/node/v3-room";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	LIMITS,
	rollover,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import { createChatArchiveHistoryClient, loadOlderChatPage } from "../examples/chat/src/archive-history.js";
import { buildMerkleTree, inclusionProof } from "../packages/compaction/src/ct-merkle.js";

// Someone walks back through old messages while the room archives more epochs. The loaded pages and the place stay;
// the pages added since come first. The archive is a real room's, served here at any size, under any tree.

type Page = Extract<ArchiveSegmentFetchResult, { status: "ok" }>;
const PAGES = 14;
const real: { "objectId": string; "full": Page[]; "content-only": Page[] } = {
	"objectId": "",
	"full": [],
	"content-only": [],
};
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

beforeAll(async () => {
	const room = await creatorRoom(directoryFor("keeps-place"), {}, { chatFormat: "v7" });
	for (let epoch = 0; epoch < PAGES; epoch++) await rollover(room.role, epoch);
	const transport = room.room.createArchiveSegmentTransport?.();
	const manifest = await room.room.readArchiveManifest?.({});
	if (transport === undefined || !manifest) throw new TypeError("the room serves no archive");
	const { archiveRootDigest, archiveIndexSize } = manifest;
	real.objectId = room.scope().objectId;
	expect(archiveIndexSize).toBe(PAGES);
	for (const readMode of ["full", "content-only"] as const) {
		for (let leafIndex = 0; leafIndex < PAGES; leafIndex++) {
			const page = await transport.getSegment({
				objectId: real.objectId,
				archiveRootDigest,
				archiveIndexSize,
				leafIndex,
				readMode,
			});
			if (page.status !== "ok") throw new TypeError(`page ${leafIndex} is ${page.status}`);
			real[readMode].push(page);
		}
	}
	await room.close();
}, 300_000);
afterAll(closeCreatorRooms, 300_000);

async function reader(readMode: "full" | "content-only", size: number, maxCachePages?: number) {
	/** Which real page each leaf of the archive holds. */
	let leaves = Array.from({ length: size }, (_, index) => index);
	let epoch = size;
	let deletedBelow = 0;
	let answer = (page: ArchiveSegmentFetchResult): ArchiveSegmentFetchResult => page;
	const asked: number[] = [];
	const entry = (leaf: number): Uint8Array => (real[readMode][leaf] as Page).exactCanonicalEntryBytes;
	const tree = () => buildMerkleTree(leaves.map(entry));
	const pin = async (): Promise<ColdJoinArchivePin> => ({
		objectId: real.objectId,
		epoch,
		archiveIndexRoot: hex((await tree()).root),
		archiveIndexSize: leaves.length,
		lastArchivedOrdinal: (decodeCanonical(entry(leaves.length - 1)) as { endOrdinal: number }).endOrdinal,
	});
	const history = createChatArchiveHistoryClient({
		objectId: real.objectId,
		limits: LIMITS,
		readMode,
		...(maxCachePages === undefined ? {} : { maxCachePages }),
		transport: {
			getManifest: () => Promise.resolve(null),
			getSegment: async ({ leafIndex, archiveRootDigest }) => {
				asked.push(leafIndex);
				const now = await tree();
				if (hex(now.root) !== archiveRootDigest) return { status: "unavailable" };
				if (leafIndex < deletedBelow) return { status: "no-longer-kept" };
				const page = real[readMode][leaves[leafIndex] as number] as Page;
				return answer({ ...page, merkleProof: inclusionProof(now, leafIndex) });
			},
		},
	});
	const adopt = async (): Promise<void> => expect(history.bootstrapFromPin(await pin())).toMatchObject({ ok: true });
	await adopt();
	const load = async (): Promise<number | string> => {
		const loaded = await history.loadOlderPage();
		return loaded.ok ? loaded.leafIndex : loaded.code;
	};
	return {
		history,
		asked,
		load,
		walk: async (steps: number) => {
			const seen: (number | string)[] = [];
			for (let step = 0; step < steps; step++) seen.push(await load());
			return seen;
		},
		// The room archives more epochs, and the reader learns the new root.
		rollOver: async (epochs: number) => {
			for (let turn = 0; turn < epochs; turn++, epoch++) leaves.push(leaves.length);
			await adopt();
		},
		// The same, but the new root has other pages where the old ones were.
		rollOverForged: async () => {
			leaves = [1, 0, ...leaves.slice(2), leaves.length];
			epoch++;
			await adopt();
		},
		keepFrom: (leaf: number) => {
			deletedBelow = leaf;
		},
		answerWith: (next?: typeof answer) => {
			answer = next ?? ((page) => page);
		},
		// The epochs whose messages the page shows, each message once.
		shown: () => {
			const messages = history.loadedMessages();
			expect(new Set(messages.map(({ key }) => key)).size).toBe(messages.length);
			const perEpoch = new Map<number, number>();
			for (const { epoch: of } of messages) perEpoch.set(of, (perEpoch.get(of) ?? 0) + 1);
			expect([...perEpoch.values()].every((count) => count === 2)).toBe(true);
			return [...perEpoch.keys()];
		},
		// The click: the session knows the newest root, as the room does after it has adopted it.
		click: async (roomEpochs: number) => {
			for (; leaves.length < roomEpochs; epoch++) leaves.push(leaves.length);
			const { archiveIndexRoot, ...rest } = await pin();
			const manifest: ArchiveManifest = { ...rest, archiveRootDigest: archiveIndexRoot, revision: 0 };
			const loaded = await loadOlderChatPage(
				history,
				{
					objectId: real.objectId,
					archiveRootDigest: () => archiveIndexRoot,
					readArchiveManifest: () => Promise.resolve(manifest),
				},
				{ mayStillCome: () => false }
			);
			return loaded.ok ? (loaded as { leafIndex: number }).leafIndex : loaded.code;
		},
	};
}

describe.each(["content-only", "full"] as const)("Load older across checkpoints (%s pages)", (readMode) => {
	it("keeps the pages and the place when the room archives another epoch in mid-walk", async () => {
		const { asked, walk, rollOver, shown } = await reader(readMode, 8);
		expect(await walk(3)).toEqual([7, 6, 5]);
		await rollOver(1);
		expect(shown()).toEqual([5, 6, 7]);
		expect(await walk(2)).toEqual([8, 4]);
		expect(shown()).toEqual([4, 5, 6, 7, 8]);
		expect(asked).toEqual([7, 6, 5, 8, 4]);
	});

	it("closes the gap after several epochs, also when more are archived before it is closed", async () => {
		const { asked, history, walk, rollOver, shown } = await reader(readMode, 5);
		expect(await walk(2)).toEqual([4, 3]);
		await rollOver(3);
		expect(await walk(1)).toEqual([5]);
		await rollOver(1);
		await rollOver(1);
		expect(await walk(5)).toEqual([6, 7, 8, 9, 2]);
		expect(shown()).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
		expect(asked).toEqual([4, 3, 5, 6, 7, 8, 9, 2]);
		// The kept pages are now served as pages of the new root, without another request.
		const { pin } = history.inspect();
		expect(await history.loadPage(3)).toMatchObject({
			fromCache: true,
			page: { archiveIndexRoot: pin?.archiveIndexRoot, archiveIndexSize: 10 },
		});
	});

	it("drops the pages and starts over when they are not in the archive of the new root", async () => {
		const { asked, history, walk, rollOver, rollOverForged, shown } = await reader(readMode, 4);
		expect(await walk(3)).toEqual([3, 2, 1]);
		await rollOver(1);
		expect(await walk(1)).toEqual([4]);
		await rollOverForged();
		// Page 5 has a valid proof under the new root, and that very proof gives the change away.
		expect(await walk(1)).toEqual([5]);
		expect(shown()).toEqual([5]);
		expect(history.inspect().carriedLeafIndices).toEqual([]);
		expect(await walk(4)).toEqual([4, 3, 2, 1]);
		expect(asked).toEqual([3, 2, 1, 4, 5, 5, 4, 3, 2, 1]);
		expect(shown()).toEqual([0, 2, 3, 4, 5]);
	});

	it("ends the walk when older pages were deleted meanwhile, and starts over when the loaded ones were", async () => {
		const { walk, rollOver, keepFrom, shown } = await reader(readMode, 8);
		expect(await walk(3)).toEqual([7, 6, 5]);
		await rollOver(1);
		keepFrom(5);
		expect(await walk(3)).toEqual([8, "ARCHIVE_NO_LONGER_KEPT", "ARCHIVE_NO_LONGER_KEPT"]);
		expect(shown()).toEqual([5, 6, 7, 8]);
		await rollOver(3);
		keepFrom(10);
		expect(await walk(3)).toEqual([11, 10, "ARCHIVE_NO_LONGER_KEPT"]);
		expect(shown()).toEqual([10, 11]);
	});

	it("keeps the place when the added page does not come, or comes damaged", async () => {
		const { history, walk, rollOver, answerWith, shown } = await reader(readMode, 6);
		expect(await walk(2)).toEqual([5, 4]);
		const earlier = (roomRoot?: string) =>
			history
				.loadedMessages(roomRoot)
				.filter((message) => message.earlierCheckpoint)
				.map((message) => message.epoch);
		const previous = history.loadedMessages().map((message) => message.epoch);
		expect(earlier()).toEqual([]);
		// The room may move before the next click (or its new manifest may not be available yet).
		expect(earlier("f".repeat(64))).toEqual(previous);
		await rollOver(1);
		answerWith(() => ({ status: "unavailable" }));
		expect(await walk(1)).toEqual(["CERTIFIED_UNAVAILABLE"]);
		expect(earlier()).toEqual(previous);
		answerWith((page) =>
			page.status === "ok"
				? {
						...page,
						merkleProof: {
							...page.merkleProof,
							auditPath: page.merkleProof.auditPath.map((node) => node.map((byte) => byte ^ 1)),
						},
					}
				: page
		);
		expect(await walk(1)).toEqual(["ARCHIVE_PROOF_INVALID"]);
		// Nothing has proven the loaded pages under the new root yet, so none is served as one of its pages.
		expect(history.inspect()).toMatchObject({ cachedLeafIndices: [], carriedLeafIndices: [5, 4] });
		expect(earlier()).toEqual(previous);
		answerWith();
		expect(await walk(2)).toEqual([6, 3]);
		expect(earlier()).toEqual([]);
		expect(shown()).toEqual([3, 4, 5, 6]);
	});

	it("applies edits and deletions to the kept pages before and after they are proven again", async () => {
		const { history, walk, rollOver } = await reader(readMode, 6);
		expect(await walk(2)).toEqual([5, 4]);
		const [first, second, third] = history.loadedMessages();
		if (first === undefined || second === undefined || third === undefined) throw new TypeError("no messages");
		const texts = () => new Map(history.loadedMessages().map(({ key, text }) => [key, text]));
		await rollOver(1);
		history.applyTombstone({ key: first.key, version: 1 });
		history.applyEdit({ ...second, text: "edited meanwhile", version: 1 });
		expect(history.loadedMessages().every((message) => message.earlierCheckpoint)).toBe(true);
		expect(texts().has(first.key)).toBe(false);
		expect(texts().get(second.key)).toBe("edited meanwhile");
		expect(await walk(1)).toEqual([6]);
		history.applyTombstone({ key: third.key, version: 1 });
		expect(texts().has(first.key)).toBe(false);
		expect(texts().get(second.key)).toBe("edited meanwhile");
		expect(texts().has(third.key)).toBe(false);
		expect(texts().size).toBe(4);
	});

	it("never holds more pages than the cache may", async () => {
		const { history, load, rollOver, shown } = await reader(readMode, 8, 3);
		const held = () => {
			const { cachedLeafIndices, carriedLeafIndices } = history.inspect();
			expect(shown()).toEqual([...cachedLeafIndices, ...carriedLeafIndices].sort((a, b) => a - b));
			return shown().length;
		};
		const seen: (number | string)[] = [];
		for (let step = 0; step < 9; step++) {
			if (step === 4 || step === 5) await rollOver(2);
			seen.push(await load());
			expect(held()).toBeLessThanOrEqual(3);
		}
		expect(seen).toEqual([7, 6, 5, 4, 8, 9, 10, 11, 3]);
	});

	it("keeps the new messages even when the older walk is already complete", async () => {
		const { asked, click, shown } = await reader(readMode, 1);
		expect(await click(1)).toBe(0);
		expect(await click(3)).toBe("ARCHIVE_NO_OLDER_PAGES");
		expect(shown()).toEqual([0, 1, 2]);
		expect(await click(3)).toBe("ARCHIVE_NO_OLDER_PAGES");
		expect(asked).toEqual([0, 1, 2]);
	});

	it("loads the added pages and then an older one with one click, but no more than fit at once", async () => {
		const { asked, click, shown } = await reader(readMode, 4);
		expect(await click(4)).toBe(3);
		expect(await click(6)).toBe(2);
		expect(asked).toEqual([3, 4, 5, 2]);
		expect(shown()).toEqual([2, 3, 4, 5]);
		const small = await reader(readMode, 4, 3);
		expect(await small.click(4)).toBe(3);
		expect(await small.click(9)).toBe(6);
		expect(await small.click(9)).toBe(2);
		expect(small.asked).toEqual([3, 4, 5, 6, 7, 8, 2]);
	});
});
