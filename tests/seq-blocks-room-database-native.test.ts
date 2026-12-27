/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers keep clean inferred types. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import { durableIssuanceSequenceBlocksForStore } from "@ts-drp/issuance-store/maintenance";
import { AUTHOR_GAP_ACTION } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { Message, MessageType, V3Envelope } from "@ts-drp/types";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { closeFixtures, directories, hex, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import {
	controlSaveTimer,
	eventually,
	holdSaves,
	owedGapOnDisk,
	type OwnRows,
	savedSequences,
} from "./fixtures/track-x/save-timers.js";
import { linkSuccessorProtocol } from "./fixtures/track-x/successor-link.js";
import { createNodeV3RoomStorageHost } from "../packages/storage-node/src/v3-room-host.js";

// Track 0i cross-feature regression suite (cand/int7-c16):
// Proves Node SQLite Slice 14b (`storageLayout: "room-database"`, single-DB + roomRetention)
// composes seamlessly with Reserved Sequence Blocks SB1-SB10 (`authorSequenceBlocks: 1`),
// including single-DB schema tables (`issuance_sequence_block_lineages`, `issuance_sequence_block_gaps`),
// write-behind 0-commit moves, cold reopen + SIGKILL gap recovery with 0, 1 or 2 of the 3 moves already
// saved by the idle flush + R1 exact-byte adopt,
// settlement frontier gap-stepping, and multi-epoch rollover with single-tx room retirement.

const INNER = process.env.C16_ROOM_DB_SB_SIGKILL_INNER === "1";
const SEQUENCE_BLOCK_SIZE = 64;

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const placeBlock = (owner: string, ordinal: number) =>
	Object.freeze({
		action: "placeBlock" as const,
		id: `${owner}-blk-${ordinal}`,
		kind: "stone",
		x: ordinal % 16,
		y: Math.floor(ordinal / 16),
	});

function decodeEnvelopeMeta(message: Message):
	| {
			action: string;
			authorSequence: number;
			canonicalPreimageHex: string;
			from?: number;
			signatureHex: string;
			to?: number;
			topic: string;
			wireHex: string;
	  }
	| undefined {
	if (message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE) return undefined;
	try {
		const env = V3Envelope.decode(message.data);
		const pre = decodeCanonical(env.canonicalPreimage) as Record<string, unknown>;
		const op = pre.operation as Record<string, unknown> | undefined;
		if (typeof op?.action !== "string" || typeof pre.authorSequence !== "number") return undefined;
		return {
			action: op.action,
			authorSequence: pre.authorSequence,
			canonicalPreimageHex: Buffer.from(env.canonicalPreimage).toString("hex"),
			signatureHex: Buffer.from(env.signature).toString("hex"),
			topic: message.objectId,
			wireHex: Buffer.from(message.data).toString("hex"),
			...(typeof op.from === "number" ? { from: op.from } : {}),
			...(typeof op.to === "number" ? { to: op.to } : {}),
		};
	} catch {
		return undefined;
	}
}

interface CapturedChildEnvelope {
	readonly action: string;
	readonly authorSequence: number;
	readonly canonicalPreimageHex: string;
	readonly signatureHex: string;
	readonly topic: string;
	readonly wireHex: string;
}

it.runIf(INNER)(
	"inner SIGKILL worker (room-database): sign a write-behind burst, save its first moves, and die via SIGKILL",
	async () => {
		const savedBeforeCrash = Number(required(process.env.C16_ROOM_DB_SB_SIGKILL_SAVED));
		const saveTimer = controlSaveTimer("scheduleWriteBehindFlush");
		const dir = required(process.env.C16_ROOM_DB_SB_SIGKILL_DIR);
		const fixture = await readinessHoldRoom({
			directory: dir,
			storageLayout: "room-database",
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		const captured: CapturedChildEnvelope[] = [];
		const writer = await fixture.open(1, {
			onNetwork: (networkNode) => {
				const origPublish = networkNode.publishMessage.bind(networkNode);
				networkNode.publishMessage = async (topic, message) => {
					const meta = decodeEnvelopeMeta(message);
					if (meta !== undefined && meta.action === "placeBlock") {
						captured.push({
							action: meta.action,
							authorSequence: meta.authorSequence,
							canonicalPreimageHex: meta.canonicalPreimageHex,
							signatureHex: meta.signatureHex,
							topic: meta.topic,
							wireHex: meta.wireHex,
						});
					}
					return origPublish(topic, message);
				};
			},
		});
		for (let i = 0; i < 3; i += 1) {
			await writer.room.issue(placeBlock("roomdb-sigkill", i));
			if (i + 1 !== savedBeforeCrash) continue;
			saveTimer.expire();
			const own = ownRows(dir, 1, fixture);
			await eventually(`${savedBeforeCrash} moves saved`, () =>
				savedSequences(own).includes(required(captured[i]).authorSequence)
			);
		}
		writeFileSync(
			join(dir, "sent.json"),
			JSON.stringify({
				author: required(fixture.identities[1]).author,
				objectId: fixture.objectId,
				envelopes: captured,
			})
		);
		process.kill(process.pid, "SIGKILL");
	},
	60_000
);

const ownRows = (
	directory: string,
	peer: number,
	{ identities, objectId }: Pick<Awaited<ReturnType<typeof readinessHoldRoom>>, "identities" | "objectId">
): OwnRows =>
	Object.freeze({
		author: required(identities[peer]).author,
		directory,
		layout: "room-database" as const,
		objectId,
		peer,
	});

async function runRoomDbSigkillChild(
	directory: string,
	savedBeforeCrash: number
): Promise<Readonly<{ author: string; objectId: string; envelopes: readonly CapturedChildEnvelope[] }>> {
	const child = spawn(
		"npx",
		["vitest", "run", fileURLToPath(import.meta.url), "--no-file-parallelism", "--coverage.enabled=false"],
		{
			env: {
				...process.env,
				C16_ROOM_DB_SB_SIGKILL_INNER: "1",
				C16_ROOM_DB_SB_SIGKILL_DIR: directory,
				C16_ROOM_DB_SB_SIGKILL_SAVED: String(savedBeforeCrash),
			},
			stdio: ["ignore", "pipe", "pipe"],
		}
	);
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
		child.on("error", reject);
		child.on("exit", (code, signal) => resolve({ code, signal }));
	});
	const sentPath = join(directory, "sent.json");
	if (!existsSync(sentPath)) {
		throw new Error(
			`room-database SIGKILL child did not produce sent.json (code=${String(result.code)}, signal=${String(result.signal)}): ${stderr.slice(-1500)}`
		);
	}
	return JSON.parse(readFileSync(sentPath, "utf8")) as {
		author: string;
		objectId: string;
		envelopes: CapturedChildEnvelope[];
	};
}

function makeSignedCommit(
	seed: Uint8Array,
	scope: DurableIssueScope,
	anchor: string,
	authorSequence: number,
	operation: Record<string, unknown>
): DurableIssueCommit {
	const preimageBytes = encodeCanonical({
		anchor,
		author: scope.author,
		authorSequence,
		dependencies: [anchor],
		epoch: 0,
		kind: "drp-vertex",
		logicalTime: authorSequence + 1,
		objectId: scope.objectId,
		operation,
		protocolMajor: 3,
	});
	const digest = hashDomain("ts-drp/vertex/v3", preimageBytes);
	const signature = ed25519.sign(digest, seed);
	const envelope = Object.freeze({
		canonicalPreimageBytes: preimageBytes,
		digest,
		signature,
	});
	return Object.freeze({
		authorSequence,
		envelope,
		issuedRecord: Object.freeze({ authorSequence, envelope, scope }),
		outboxEntry: Object.freeze({ authorSequence, envelope, scope }),
	});
}

/**
 * Crashes a Writer by SIGKILL after 3 write-behind moves of which the idle flush saved the first `savedBeforeCrash`,
 * reopens it next to a Creator, and has it re-adopt the first unsaved move, which reached the Creator.
 * @param savedBeforeCrash - How many of the 3 moves are saved at the crash.
 * @returns The two peers, the owed gap read from disk after the crash, and the gap records the Writer sent.
 */
async function recoverAfterSigkill(savedBeforeCrash: 0 | 1 | 2) {
	const dir = mkdtempSync(join(tmpdir(), "c16-roomdb-sb-e2e-"));
	directories.add(dir);

	// 1. Real child-process SIGKILL with unsaved write-behind normal moves on room-database!
	const crashed = await runRoomDbSigkillChild(dir, savedBeforeCrash);
	const baseSeq = required(crashed.envelopes[0]).authorSequence;
	expect(crashed.envelopes.map((envelope) => envelope.authorSequence)).toEqual([baseSeq, baseSeq + 1, baseSeq + 2]);

	const fixture = await readinessHoldRoom({
		directory: dir,
		storageLayout: "room-database",
		writers: 1,
		parameters: { authorSequenceBlocks: 1 } as never,
		wrapApplication: (zone) =>
			Object.freeze({
				...zone,
				writeBehindOperationActions: Object.freeze(["placeBlock"]),
			}) as typeof zone,
	});

	// What the crash left on disk decides the gap: the saved prefix ends inside the block the moves were signed in.
	const own = ownRows(dir, 1, fixture);
	const owed = owedGapOnDisk(own);
	expect(owed).toEqual({ from: baseSeq + savedBeforeCrash, to: baseSeq + SEQUENCE_BLOCK_SIZE });
	const savedRows = await fixture.publishedAfter(1, null);
	expect(savedRows).toHaveLength(owed.from);

	// 2. Open Creator + Reopen Writer on room-database!
	const creator = await fixture.open(0);
	// Deliver one escaped wire envelope (the first unsaved crashed move) directly to Creator BEFORE writer reopens.
	const escaped = Object.freeze({
		blockId: `roomdb-sigkill-blk-${savedBeforeCrash}`,
		envelope: required(crashed.envelopes[savedBeforeCrash]),
	});
	expect(escaped.envelope.authorSequence).toBe(owed.from);
	const escapedWire = new Uint8Array(Buffer.from(escaped.envelope.wireHex, "hex"));
	const gapBroadcasts: Array<{ authorSequence: number; from?: number; to?: number }> = [];
	const signing: { before?(): Promise<void> } = {};
	const writer = await fixture.open(1, {
		reopen: true,
		onNetwork: (networkNode) => {
			const origPublish = networkNode.publishMessage.bind(networkNode);
			networkNode.publishMessage = async (topic, message) => {
				const meta = decodeEnvelopeMeta(message);
				if (meta?.action === AUTHOR_GAP_ACTION) {
					gapBroadcasts.push({ authorSequence: meta.authorSequence, from: meta.from, to: meta.to });
				}
				return origPublish(topic, message);
			};
		},
		sign: async (digest, _request, sign) => {
			await signing.before?.();
			return sign(digest);
		},
	});

	linkSuccessorProtocol(creator, writer);

	const deliverEscaped = async (target: typeof creator, senderIndex: number): Promise<void> => {
		target.deliver(
			Message.create({
				data: escapedWire,
				objectId: escaped.envelope.topic,
				sender: required(fixture.roster[senderIndex]).peerId,
				type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
			})
		);
		await eventually(`${target.name} projects ${escaped.blockId}`, () =>
			target.room.projection().blocks.some((block) => block.id === escaped.blockId)
		);
	};

	// Deliver writer's saved rows (startup rows, then the moves saved before the crash) + escaped wire envelope.
	creator.inject(savedRows, 1);
	await new Promise((r) => setTimeout(r, 150));
	await deliverEscaped(creator, 1);

	// Deliver escaped own envelope back to reopened writer -> R1 exact-byte adopt!
	await deliverEscaped(writer, 0);

	/**
	 * Stops the Writer after `issued` more moves and checks its gap record against the disk state at the crash.
	 * @param issued - How many moves the Writer issued since it reopened.
	 * @returns The Writer's durable rows.
	 */
	const stopAndCheckGap = async (issued: number) => {
		// Every gap record it sent is the one the disk owed: exactly the unsaved rest of the block.
		expect(gapBroadcasts.length).toBeGreaterThanOrEqual(1);
		for (const gap of gapBroadcasts) expect(gap).toEqual({ authorSequence: owed.to, ...owed });
		await fixture.stop(writer);
		const rows = await fixture.publishedAfter(1, null);
		// No number is reused and none is missing without an explanation: the saved prefix, the one re-adopted row,
		// the gap record, then the new moves.
		expect(rows.map((row) => row.commit.authorSequence)).toEqual([
			...Array.from({ length: owed.from + 1 }, (_, sequence) => sequence),
			...Array.from({ length: 1 + issued }, (_, index) => owed.to + index),
		]);
		const signature = (row: (typeof rows)[number] | undefined): string => hex(required(row).commit.envelope.signature);
		expect(rows.slice(0, owed.from).map(signature), "the saved rows are untouched").toEqual(savedRows.map(signature));
		expect(signature(rows[owed.from]), "the escaped row is adopted, not signed again").toBe(
			escaped.envelope.signatureHex
		);
		return rows;
	};
	return { creator, dir, fixture, own, signing, stopAndCheckGap, writer };
}

describe.runIf(!INNER)("Cross-feature: Slice 14b room-database x Reserved Sequence Blocks SB1-SB10", () => {
	it("bounds unpruned abandoned slots across restarts and does not reserve on idle reopen", async () => {
		const fixture = await readinessHoldRoom({
			writers: 0,
			storageLayout: "room-database",
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		const scope = { objectId: fixture.objectId, author: required(fixture.identities[0]).author };
		const state = async () => {
			const store = await fixture.openIssuance(0);
			try {
				return await required(durableIssuanceSequenceBlocksForStore(store)).inspectSequenceBlockState(scope);
			} finally {
				await store.close();
			}
		};
		for (let i = 0; i < 8; i++) {
			const writer = await fixture.open(0, { reopen: i > 0 });
			await writer.room.issue(placeBlock("restart", i));
			await fixture.stop(writer);
			const idle = await fixture.open(0, { reopen: true });
			expect(idle.room.projection().blocks).toHaveLength(i + 1);
			await fixture.stop(idle);
			const snapshot = await state();
			expect(snapshot.owedRange).toBeNull();
			expect(snapshot.abandonedRanges.length).toBeGreaterThan(0);
			expect(snapshot.abandonedRanges.reduce((n, gap) => n + gap.to - gap.from, 0)).toBeLessThanOrEqual(
				2 * SEQUENCE_BLOCK_SIZE
			);
			const again = await fixture.open(0, { reopen: true });
			await fixture.stop(again);
			expect(await state()).toEqual(snapshot);
		}
	}, 90_000);

	it("single-DB room-database store supports reserveBlock, signFromBlock, flushIssued, reopen gap recovery, and G5 adoptIssued", async () => {
		const dir = mkdtempSync(join(tmpdir(), "c16-roomdb-sb-store-"));
		directories.add(dir);

		const seed = new Uint8Array(32).fill(0x42);
		const pubKey = ed25519.getPublicKey(seed);
		const author = hex(pubKey);
		const objectId = `roomdb-sb:${"c".repeat(32)}`;
		const anchor = "a".repeat(64);
		const scope: DurableIssueScope = Object.freeze({ author, objectId });

		const host = createNodeV3RoomStorageHost({
			directory: dir,
			initialization: () => "create",
			storageLayout: "room-database",
		});
		expect(host.roomRetention).toBe(true);
		const store = await host.openIssuance("room-sb-peer");
		const sb = required(durableIssuanceSequenceBlocksForStore(store));
		expect(sb).toBeDefined();

		const block = await sb.reserveBlock({ blockSize: 8, maxRowBytes: 4096, scope });
		expect(block.from).toBe(0);
		expect(block.to).toBe(8);

		// Sign 3 rows in memory; flush only rows 0..1 and leave row 2 (plus 3..7) unflushed to simulate crash.
		const c0 = await sb.signFromBlock({
			scope,
			buildAndSign: (seq) =>
				Promise.resolve(makeSignedCommit(seed, scope, anchor, seq, { action: "placeBlock", n: seq })),
		});
		const c1 = await sb.signFromBlock({
			scope,
			buildAndSign: (seq) =>
				Promise.resolve(makeSignedCommit(seed, scope, anchor, seq, { action: "placeBlock", n: seq })),
		});
		const escapedC2 = await sb.signFromBlock({
			scope,
			buildAndSign: (seq) =>
				Promise.resolve(makeSignedCommit(seed, scope, anchor, seq, { action: "placeBlock", n: seq })),
		});
		const flushed = await sb.flushIssued({ commits: [c0, c1], publishState: "published", scope });
		expect(flushed.map((c) => c.authorSequence)).toEqual([0, 1]);
		await store.close();

		// Verify ONE room SQLite file exists with the prefixed sequence-block tables populated.
		const sqliteFiles = readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
		expect(sqliteFiles).toHaveLength(1);
		const rawDb = new DatabaseSync(join(dir, sqliteFiles[0]), { readOnly: true });
		try {
			const sbRow = rawDb
				.prepare(
					"SELECT issued_through, reserved_max_row_bytes FROM issuance_sequence_block_lineages WHERE object_id=? AND author=?"
				)
				.get(objectId, author) as { issued_through?: number; reserved_max_row_bytes?: number } | undefined;
			expect(sbRow?.issued_through).toBe(2);
			expect(sbRow?.reserved_max_row_bytes).toBe(4096);
		} finally {
			rawDb.close();
		}

		// Cold reopen on room-database sees owedRange [2, 8), emits gap at seq 8, reserves next block [9, 17).
		const reopenHost = createNodeV3RoomStorageHost({
			directory: dir,
			initialization: () => "reopen",
			storageLayout: "room-database",
		});
		const reopened = await reopenHost.openIssuance("room-sb-peer");
		try {
			const sb2 = required(durableIssuanceSequenceBlocksForStore(reopened));
			const stateBefore = await sb2.inspectSequenceBlockState(scope);
			expect(stateBefore.owedRange).toEqual({ from: 2, to: 8 });

			const gapResult = await sb2.issueGapAndReserve({
				scope,
				nextBlockSize: 8,
				maxRowBytes: 4096,
				buildAndSignGap: ({ authorSequence: gapSequence, from, to }) =>
					Promise.resolve(
						makeSignedCommit(seed, scope, anchor, gapSequence, {
							action: AUTHOR_GAP_ACTION,
							from,
							to,
							version: 1,
						})
					),
			});
			expect(gapResult.gapRange).toEqual({ from: 2, gapSequence: 8, to: 8 });
			expect(gapResult.reservedBlock?.from).toBe(9);
			expect(gapResult.reservedBlock?.to).toBe(17);

			// G5 exact-byte adopt of escaped row seq 2 inside abandoned range [2, 8).
			const adopted = await sb2.adoptIssued({
				authorPublicKey: pubKey,
				authorSequence: 2,
				envelope: escapedC2.envelope,
				expectedAnchor: anchor,
				scope,
			});
			expect(adopted.adopted).toBe(true);

			// Out-of-range adopt (seq 10 inside live reservation, not abandoned) must fail closed!
			const liveRow = makeSignedCommit(seed, scope, anchor, 10, { action: "placeBlock", n: 10 });
			await expect(
				sb2.adoptIssued({
					authorPublicKey: pubKey,
					authorSequence: 10,
					envelope: liveRow.envelope,
					expectedAnchor: anchor,
					scope,
				})
			).rejects.toThrow(/outside any durable abandoned range/u);

			const stateAfter = await sb2.inspectSequenceBlockState(scope);
			expect(stateAfter.abandonedRanges).toEqual([{ from: 2, gapSequence: 8, to: 8 }]);
			expect(stateAfter.owedRange).toBeNull();
			expect(stateAfter.issuedThrough).toBe(9);
		} finally {
			await reopened.close();
		}
	}, 30_000);

	it.each([1, 2] as const)(
		"a SIGKILL after the idle flush saved %i of 3 moves: the gap record covers exactly the unsaved rest of the block",
		async (savedBeforeCrash) => {
			const { creator, stopAndCheckGap, writer } = await recoverAfterSigkill(savedBeforeCrash);
			await writer.room.issue(placeBlock("post-crash-roomdb", 0));
			await creator.receive(await stopAndCheckGap(1), 1);
			expect(
				creator.room
					.projection()
					.blocks.map((block) => block.id)
					.sort()
			).toEqual([
				"post-crash-roomdb-blk-0",
				...Array.from({ length: savedBeforeCrash + 1 }, (_, i) => `roomdb-sigkill-blk-${i}`),
			]);
		},
		90_000
	);

	it("v3-room on room-database + authorSequenceBlocks: 1 survives SIGKILL, gap recovery, R1 adopt, and multi-epoch single-tx retirement", async () => {
		const { creator, dir, own, signing, stopAndCheckGap, writer } = await recoverAfterSigkill(0);

		// Track SQLite COMMITs and the saved rows at the send of steady-state post-recovery write-behind moves.
		const saveTimer = controlSaveTimer("scheduleWriteBehindFlush");
		const sends: { commits: number; sequence: number; saved: number }[] = [];
		let commits = 0;
		const originalExec = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (/^\s*COMMIT\b/iu.test(sql)) commits += 1;
			return originalExec.call(this, sql);
		};
		const lastSaved = () => required(savedSequences(own).at(-1));
		let releaseSaves: (() => void) | undefined;
		try {
			const origPub = writer.networkNode.publishMessage.bind(writer.networkNode);
			writer.networkNode.publishMessage = async (topic, message) => {
				const meta = decodeEnvelopeMeta(message);
				if (meta?.action === "placeBlock") {
					sends.push({ commits, sequence: meta.authorSequence, saved: lastSaved() });
				}
				return origPub(topic, message);
			};
			const issue = async (ordinal: number) => {
				commits = 0;
				await writer.room.issue(placeBlock("post-crash-roomdb", ordinal));
				return required(sends[ordinal]);
			};

			// The save timer does not expire, so any COMMIT here is the move's own: it makes none, before or after its send.
			for (let i = 0; i < 4; i += 1) {
				await issue(i);
				if (i > 0) expect(commits, `move ${i} commits nothing`).toBe(0);
			}
			expect(sends.slice(1).map((send) => send.commits)).toEqual([0, 0, 0]);

			// The timer expires while move 4 is being signed, and the save lands before the send. That one COMMIT is the
			// earlier moves': the move is sent although its own row is not saved.
			signing.before = async () => {
				delete signing.before;
				saveTimer.expire();
				await eventually("the idle flush commits", () => commits > 0);
			};
			const overlapped = await issue(4);
			expect(overlapped).toEqual({ commits: 1, sequence: overlapped.sequence, saved: overlapped.sequence - 1 });
			expect(lastSaved()).toBe(overlapped.sequence - 1);

			// The timer expires while move 5 is being signed, and the save cannot finish until it is released below: the
			// move is sent all the same.
			signing.before = () => {
				delete signing.before;
				releaseSaves = holdSaves(own);
				saveTimer.expire();
				return Promise.resolve();
			};
			const moving = issue(5);
			await eventually("move 5 is sent while the save waits", () => sends.length === 6);
			releaseSaves?.();
			const unblocked = await moving;
			expect(unblocked).toEqual({ commits: 0, sequence: overlapped.sequence + 1, saved: overlapped.sequence - 1 });
			await eventually("the waiting save commits", () => lastSaved() >= overlapped.sequence);
		} finally {
			DatabaseSync.prototype.exec = originalExec;
			releaseSaves?.();
			saveTimer.release();
		}

		// Flush writer moves by closing & reopening cleanly or issuing an important sync point, then deliver to Creator.
		await creator.receive(await stopAndCheckGap(6), 1);
		for (let i = 0; i < 6; i += 1) {
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain(`post-crash-roomdb-blk-${i}`);
		}

		// Seal & adopt Epoch 0 -> Epoch 1 -> Epoch 2 cleanly on single-DB room-database!
		await creator.room.issue(placeBlock("creator-ep0", 0));
		const seal0 = await creator.room.sealEpoch();
		expect((seal0 as { ok?: boolean }).ok, JSON.stringify(seal0)).toBe(true);
		await creator.room.adoptCreatorSuccessor();

		await creator.room.issue(placeBlock("creator-ep1", 0));
		const seal1 = await creator.room.sealEpoch();
		expect((seal1 as { ok?: boolean }).ok, JSON.stringify(seal1)).toBe(true);
		await creator.room.adoptCreatorSuccessor();

		expect(creator.room.projection().blocks.map((b) => b.id)).toEqual(
			expect.arrayContaining([
				"roomdb-sigkill-blk-0",
				"post-crash-roomdb-blk-0",
				"post-crash-roomdb-blk-3",
				"creator-ep0-blk-0",
				"creator-ep1-blk-0",
			])
		);

		// Confirm room-database layout: only single-DB room sqlite files + external floor files exist (no legacy 6-store suffixes).
		const files = readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
		expect(files.some((f) => f.includes(".drp-issuance-v1.sqlite"))).toBe(false);
		expect(files.some((f) => f.includes(".drp-live-journal-v1.sqlite"))).toBe(false);
		expect(files.some((f) => f.includes(".drp-snapshot-quarantine-v1.sqlite"))).toBe(false);
	}, 90_000);
});
