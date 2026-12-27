import { decodeCanonical } from "@ts-drp/canonical";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";

import { chatSharesRoomFixture, closeChatSharesRooms } from "./fixtures/chat-membership-shares/room.js";
import { damageDisk, freeDisk, installDisk, refuseWrites } from "./fixtures/full-disk/disk.js";
import { controlSaveTimer, eventually } from "./fixtures/track-x/save-timers.js";
import { createShippingChatWindowGenesisStateBytes } from "../examples/chat/src/v3-chat-window.js";
import { V3_ROOM_LOCAL_BACKLOG_LIMIT, V3RoomLocalBacklogFull } from "../packages/node/src/v3-room.js";

// A member's message is signed and saved, but its disk is full before the room has noted it as accepted. The page's
// call stays open until the room knows. It must then be told the truth, whatever happened meanwhile: a page that is
// told "nothing was accepted" sends the message again.

const directories: string[] = [];
beforeAll(installDisk);
afterEach(async () => {
	for (const directory of directories) freeDisk(directory);
	expect(await closeChatSharesRooms()).toEqual([]);
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const message = (text: string): { action: string; clientOperationId: string; displayTimeMs: number; text: string } => ({
	action: "message",
	clientOperationId: text,
	displayTimeMs: 1_791_662_400_000,
	text,
});
/**
 * @param peer - The room's creator (0) or its member (1).
 * @returns The file name of its store of accepted changes.
 */
const journal = (peer: number): RegExp =>
	new RegExp(
		createHash("sha256")
			.update(JSON.stringify(["journal", `peer-${peer}`]))
			.digest("hex"),
		"u"
	);

type Room = Awaited<ReturnType<typeof chatSharesRoomFixture>>;
type Peer = Awaited<ReturnType<Room["open"]>>;

interface Undecided {
	readonly f: Room;
	readonly creator: Peer;
	readonly member: Peer;
	/** The author's room. */
	readonly room: Peer["room"];
	readonly recovery: ReturnType<typeof controlSaveTimer>;
	readonly directory: string;
	/** The creator closes the epoch. */
	roll(): Promise<void>;
	texts(peer: Peer): string[];
	/** What the page was told; undefined while its call is open. */
	answer(): string | undefined;
}

/**
 * A room of two, and a message "undecided" of one of them whose call is still open.
 * @param author - Who sent it: the creator (0) or the member (1).
 * @param beforeFloorRead - Runs before each read of a peer's room-head service.
 * @returns The room and the open call.
 */
async function undecided(author = 1, beforeFloorRead?: (peer: number) => void): Promise<Undecided> {
	const directory = mkdtempSync(join(tmpdir(), "undecided-"));
	directories.push(directory);
	const recovery = controlSaveTimer("scheduleSaveRecovery");
	const f = await chatSharesRoomFixture({
		directory,
		members: ["genesis"],
		format: "window",
		genesisStateBytes: createShippingChatWindowGenesisStateBytes,
		...(beforeFloorRead === undefined ? {} : { beforeFloorRead }),
	});
	const creator = await f.open(0);
	const member = await f.open(1);
	const roll = async (): Promise<void> => {
		await creator.room.issue(message(`creator-${creator.room.authority()?.epoch ?? 0}`));
		expect((await creator.room.sealEpoch()).ok).toBe(true);
		await creator.room.adoptCreatorSuccessor();
	};
	await roll();
	await f.install(member);
	const { room } = author === 0 ? creator : member;
	refuseWrites(directory, journal(author));
	let answer: string | undefined;
	void room.issue(message("undecided")).then(
		() => (answer = "accepted"),
		(error: Error) => (answer = `refused: ${error.name}: ${error.message}`)
	);
	await eventually("the disk is full", () => room.historyStorage?.().state === "full");
	expect(answer).toBeUndefined();
	const texts = (peer: Peer): string[] => JSON.stringify(peer.room.projection()).match(/"text":"[^"]*"/gu) ?? [];
	return { f, creator, member, room, roll, recovery, directory, texts, answer: () => answer };
}

it("releases the recovered change's backlog slot when a creator row reaches it", async () => {
	const t = await undecided();
	freeDisk(t.directory);
	t.recovery.expire();
	await eventually("the call is answered", () => t.answer() !== undefined);
	expect(t.answer()).toBe("accepted");

	const rows = await t.f.issuedAfter(1, null);
	// The recovered message still occupies one slot until the creator confirms it.
	for (let i = 1; i < V3_ROOM_LOCAL_BACKLOG_LIMIT; i++) await t.room.issue(message(`pending-${i}`));
	await expect(t.room.issue(message("overflow"))).rejects.toBeInstanceOf(V3RoomLocalBacklogFull);

	// Confirm only the recovered message, without installing a new epoch or confirming the later messages.
	expect(await t.creator.receive(rows, 1)).toBe(true);
	await t.creator.room.issue(message("ack"));
	expect(await t.member.receive(await t.f.issuedAfter(0, null), 0)).toBe(true);
	await t.room.issue(message("last-slot"));
	await expect(t.room.issue(message("overflow-again"))).rejects.toBeInstanceOf(V3RoomLocalBacklogFull);
}, 60_000);

it.each([0, 1].flatMap((author) => [1, 2, 3, 4, 5].map((failing) => ({ author, failing }))))(
	"peer $author goes on although its account's service does not reply to read $failing after there is room again",
	async ({ author, failing }) => {
		let reads = Number.NEGATIVE_INFINITY;
		const t = await undecided(author, (peer) => {
			if (peer !== author) return;
			reads += 1;
			if (reads === failing) throw new Error("the account's service does not reply");
		});
		freeDisk(t.directory);
		reads = 0;
		const until = Date.now() + 15_000;
		while (t.room.historyStorage?.().state === "full" && Date.now() < until) {
			try {
				t.recovery.expire();
			} catch {
				// An attempt is under way.
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await eventually("the call is answered", () => t.answer() !== undefined);
		expect(t.answer()).toBe("accepted");
		await t.room.issue(message("after"));
		refuseWrites(t.directory, journal(author));
		void t.room.issue(message("full-again")).catch(() => undefined);
		await eventually("the next full disk is told", () => t.room.historyStorage?.().state === "full");
	},
	60_000
);

it.each([
	{ before: "it reached the creator, whose epoch closed with it", delivered: true },
	{ before: "it is carried into the next epoch", delivered: false },
])(
	"tells the page that a change was accepted when $before before the room could tell",
	async ({ delivered }) => {
		const t = await undecided();
		const rows = await t.f.issuedAfter(1, null);
		freeDisk(t.directory);
		if (delivered) expect(await t.creator.receive(rows, 1)).toBe(true);
		await t.roll();
		// The plane that could not save takes no epoch; the page's next try rebuilds it first.
		await expect(t.f.install(t.member)).rejects.toThrow("creator recipient current authority is unavailable");
		await t.f.install(t.member);
		expect(t.member.room.authority()?.epoch).toBe(2);
		t.recovery.expire();
		await eventually("the call is answered", () => t.answer() !== undefined);
		expect(t.answer()).toBe("accepted");
		expect(t.texts(t.member).filter((text) => text.includes("undecided"))).toHaveLength(1);
	},
	60_000
);

it("answers the open call when the room cannot go on", async () => {
	const t = await undecided();
	freeDisk(t.directory);
	damageDisk(t.directory);
	t.recovery.expire();
	await eventually("the call is answered", () => t.answer() !== undefined);
	expect(t.answer()).toBe("accepted");
	expect(t.member.room.historyStorage?.().state).toBe("ready");
	await expect(t.member.room.issue(message("after"))).rejects.toThrow();
}, 60_000);

it.each([1, 2, 3, 4, 5])(
	"a member goes on when its account's service loses an epoch's last step and then read %i of the next try",
	async (failing) => {
		let lose = false;
		let reads = Number.NEGATIVE_INFINITY;
		const silent = (): never => {
			throw new Error("the account's service does not reply");
		};
		const directory = mkdtempSync(join(tmpdir(), "undecided-"));
		directories.push(directory);
		const f = await chatSharesRoomFixture({
			directory,
			members: ["genesis"],
			format: "window",
			genesisStateBytes: createShippingChatWindowGenesisStateBytes,
			beforeFloorRead: (peer) => {
				if (peer === 1 && (reads += 1) === failing) silent();
			},
			beforeFloorWrite: (peer, phase) => {
				if (!lose || peer !== 1 || phase !== "commit") return;
				lose = false;
				silent();
			},
		});
		const creator = await f.open(0);
		const member = await f.open(1);
		const roll = async (): Promise<void> => {
			await creator.room.issue(message(`creator-${creator.room.authority()?.epoch ?? 0}`));
			expect((await creator.room.sealEpoch()).ok).toBe(true);
			await creator.room.adoptCreatorSuccessor();
		};
		await roll();
		await f.install(member);
		await roll();
		lose = true;
		await expect(f.install(member)).rejects.toThrow("D110C_FLOOR_UNAVAILABLE");
		reads = 0;
		await f.install(member).catch(() => undefined);
		const sent = Date.now();
		for (;;) {
			try {
				await member.room.issue(message("after"));
				break;
			} catch (error) {
				if (Date.now() - sent > 10_000) throw error;
				await f.install(member).catch(() => undefined);
			}
		}
		expect(member.room.authority()?.epoch).toBe(2);
		const written = (await f.issuedAfter(1, null))
			.map(
				(row) =>
					decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as {
						epoch: number;
						operation: { action: string; text?: string };
					}
			)
			.filter(({ epoch }) => epoch === 2)
			.map(({ operation }) => operation.text ?? operation.action);
		expect(written).toEqual(["$drp.author-fence.v1", "after"]);
	},
	60_000
);
