import { decodeCanonical } from "@ts-drp/canonical";
import { type Message, MessageType, V3Envelope } from "@ts-drp/types";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { expectedTargetObjectId } from "./fixtures/phase-3h/migration-rehearsal-fixture.js";
import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { type HookPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer } from "./fixtures/track-x/save-timers.js";

// Track 2e SB4 (Owner #35, decision row 215):
// End-to-end native verification of `authorSequenceBlocks: 1` + host-local
// `writeBehindOperationActions` wired through `v3-room` and `v3-live`:
//   1. Normal write-behind moves sign in memory via `signFromBlock` (0 pre-send SQLite commits on
//      steady-state moves vs 4 at base), send immediately, achieve 100% state convergence between
//      writer and creator, and flush durably in the background (1 issuance + 1 journal batch txn).
//   2. Important actions / control ops flush ALL unsaved normal prefix rows + commit their own row
//      durably BEFORE sending on the wire (`importantDurable` + `importantPrefix`).
//   3. Clean flush runs before `sealEpoch` / `adoptCreatorSuccessor` and `close()`.
//   4. Legacy rooms without `authorSequenceBlocks` remain 100% unchanged save-then-send.
//   5. `writeBehindOperationActions` validation refuses non-batchable actions and `manual-review`.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const placeBlock = (
	owner: string,
	ordinal: number
): Readonly<{ action: "placeBlock"; id: `${string}-blk-${number}`; kind: "stone"; x: number; y: number }> =>
	Object.freeze({
		action: "placeBlock" as const,
		id: `${owner}-blk-${ordinal}`,
		kind: "stone",
		x: ordinal % 16,
		y: Math.floor(ordinal / 16),
	});

function decodeEnvelopeAction(message: Message): { action: string; authorSequence: number } | undefined {
	if (message.type !== MessageType.MESSAGE_TYPE_V3_ENVELOPE) return undefined;
	try {
		const env = V3Envelope.decode(message.data);
		const pre = decodeCanonical(env.canonicalPreimage) as Record<string, unknown>;
		const op = pre.operation as Record<string, unknown> | undefined;
		if (typeof op?.action !== "string" || typeof pre.authorSequence !== "number") return undefined;
		return { action: op.action, authorSequence: pre.authorSequence };
	} catch {
		return undefined;
	}
}

describe("SB4: v3-live / v3-room normal-move signFromBlock + write-behind batch flush", () => {
	it("reports the moved Grid room's quota failure and recovery through the original session", async () => {
		const fixture = await readinessHoldRoom({
			writers: 0,
			storageLayout: "room-database",
			parameters: { authorSequenceBlocks: 1 } as never,
		});
		controlSaveTimer("scheduleWriteBehindFlush");
		let moved: Awaited<HookPeer["session"]> | undefined;
		const { room } = await fixture.open(0, {
			onMigrationTarget: (session) => {
				moved = session;
			},
		});
		const before: string[] = [];
		const after: string[] = [];
		const removed: string[] = [];
		room.onHistoryStorage?.((status) => before.push(status.state));
		const stop = room.onHistoryStorage?.((status) => removed.push(status.state));
		const rehearsalNonce = new Uint8Array(32).fill(0x72);
		const target = expectedTargetObjectId(fixture.objectId, rehearsalNonce);
		const targetCreatorInvite = await fixture.material(target);
		const rehearsal = await room.rehearseMigration({ rehearsalNonce, targetCreatorInvite });
		await room.activateMigration({
			exactCanonicalRecordBytes: rehearsal.exactCanonicalRecordBytes,
			recordVertexDigest: rehearsal.recordVertexDigest,
			targetCreatorInvite,
		});
		expect(room.objectId).toBe(target);
		room.onHistoryStorage?.((status) => after.push(status.state));
		if (room.flushWriteBehind === undefined) throw new Error("missing flushWriteBehind");
		await required(moved).issue(placeBlock("target", 0));

		const original = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (/^\s*COMMIT\b/iu.test(sql)) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			return original.call(this, sql);
		};
		try {
			await expect(room.flushWriteBehind()).rejects.toThrow();
			expect(room.historyStorage?.()).toEqual({ state: "full", reason: "device-storage" });
			stop?.();
		} finally {
			DatabaseSync.prototype.exec = original;
		}
		await room.flushWriteBehind();
		expect(room.historyStorage?.()).toEqual({ state: "ready" });
		expect(removed).toEqual(["full"]);
		expect(before).toEqual(["full", "ready"]);
		expect(after).toEqual(["full", "ready"]);
	}, 60_000);

	it.each(["peer edit", "explicit flush"] as const)(
		"keeps a peer's only delivery across a quota halt triggered by %s",
		async (trigger) => {
			const fixture = await readinessHoldRoom({
				writers: 1,
				storageLayout: "room-database",
				parameters: { authorSequenceBlocks: 1 } as never,
				wrapApplication: (zone) =>
					Object.freeze({ ...zone, writeBehindOperationActions: Object.freeze(["placeBlock"]) }) as typeof zone,
			});
			controlSaveTimer("scheduleWriteBehindFlush");
			const creator = await fixture.open(0);
			const writer = await fixture.open(1);
			await writer.room.issue(placeBlock("writer", 3));
			await writer.room.issue(placeBlock("writer", 1));
			await fixture.stop(writer);
			const rows = await fixture.publishedAfter(1, null);
			// Deliver the writer's earlier rows first so the edit has no missing dependencies.
			await creator.receive(rows.slice(0, -1), 1);
			await creator.room.issue(placeBlock("creator", 0));
			const { room } = creator;
			if (room.flushWriteBehind === undefined) throw new Error("missing flushWriteBehind");
			const original = DatabaseSync.prototype.exec;
			DatabaseSync.prototype.exec = function (sql: string): void {
				if (/^\s*COMMIT\b/iu.test(sql)) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
				return original.call(this, sql);
			};
			try {
				if (trigger === "explicit flush") await expect(room.flushWriteBehind()).rejects.toThrow();
				// Direct retained delivery queues synchronously. Wait for that job while the disk is still full.
				creator.injectRetained(rows.slice(-1), 1);
				expect(creator.ingressSettled()).toBe(false);
				await expect.poll(creator.ingressSettled).toBe(true);
				expect(room.historyStorage?.().state).toBe("full");
				expect(room.projection().blocks.map(({ id }) => id)).not.toContain("writer-blk-1");
			} finally {
				DatabaseSync.prototype.exec = original;
			}
			await room.flushWriteBehind();
			const expected = ["creator-blk-0", "writer-blk-1", "writer-blk-3"];
			await expect
				.poll(() =>
					room
						.projection()
						.blocks.map(({ id }) => id)
						.sort()
				)
				.toEqual(expected);
			await fixture.stop(creator);
			const reopened = await fixture.open(0, { reopen: true });
			expect(
				reopened.room
					.projection()
					.blocks.map(({ id }) => id)
					.sort()
			).toEqual(expected);
		},
		60_000
	);

	it.each(["retry", "automatic retry", "hard failure"] as const)(
		"atomic quota halt: %s",
		async (outcome) => {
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
			const saveTimer = controlSaveTimer("scheduleWriteBehindFlush");
			const { room } = await fixture.open(0);
			const initial = (await fixture.publishedAfter(0, null)).length;
			if (room.flushWriteBehind === undefined) throw new Error("missing flushWriteBehind");
			const events: string[] = [];
			room.onHistoryStorage?.((status) => events.push(status.state));
			await room.issue(placeBlock("creator", 0));
			await room.issue(placeBlock("creator", 1));

			// Refuse the atomic commit, not reservation or signing. A non-quota failure
			// during the retry must keep admission halted even after a later flush.
			const original = DatabaseSync.prototype.exec;
			let code = "ENOSPC";
			DatabaseSync.prototype.exec = function (sql: string): void {
				if (/^\s*COMMIT\b/iu.test(sql)) throw Object.assign(new Error(code), { code });
				return original.call(this, sql);
			};
			try {
				await expect(room.flushWriteBehind()).rejects.toThrow();
				expect(room.historyStorage?.()).toEqual({ state: "full", reason: "device-storage" });
				await expect(room.issue(placeBlock("creator", 2))).rejects.toThrow(/halted/u);
				if (outcome === "hard failure") code = "EIO";
				if (outcome === "automatic retry") {
					expect(saveTimer.delays()).toEqual([1_000]);
					saveTimer.expire();
					await expect.poll(saveTimer.delays).toEqual([2_000]);
				} else {
					await expect(room.flushWriteBehind()).rejects.toThrow();
				}
				expect(events).toEqual(["full"]);
			} finally {
				DatabaseSync.prototype.exec = original;
			}
			if (outcome === "automatic retry") {
				saveTimer.expire();
				await expect.poll(() => room.historyStorage?.().state).toBe("ready");
				expect(saveTimer.delays()).toEqual([]);
			} else {
				await room.flushWriteBehind();
			}
			if (outcome === "hard failure") {
				await expect(room.issue(placeBlock("creator", 2))).rejects.toThrow(/halted/u);
				expect(events).toEqual(["full"]);
				return;
			}
			expect(events).toEqual(["full", "ready"]);
			await room.issue(placeBlock("creator", 2));
			await room.flushWriteBehind();
			const rows = (await fixture.publishedAfter(0, null)).slice(initial);
			const operations = rows.map(
				({ commit }) => (decodeCanonical(commit.envelope.canonicalPreimageBytes) as { operation: unknown }).operation
			);
			// The native coordinator abandons the unused tail on rollback. After replaying
			// the exact prefix, the next issue covers that tail once and continues.
			expect(operations).toEqual([
				placeBlock("creator", 0),
				placeBlock("creator", 1),
				expect.objectContaining({
					action: "$drp.author-gap.v1",
					from: initial + 2,
					to: rows[2]?.commit.authorSequence,
				}),
				placeBlock("creator", 2),
			]);
		},
		60_000
	);

	it("normal moves with authorSequenceBlocks: 1 + writeBehindOperationActions make 0 pre-send commits, converge 100%, and flush cleanly on close", async () => {
		const fixture = await readinessHoldRoom({
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});

		// The save timer does not expire, so a COMMIT during a move is the move's own.
		controlSaveTimer("scheduleWriteBehindFlush");
		const creator = await fixture.open(0);
		const sentEnvelopes: { action: string; authorSequence: number; commitsBeforeSend: number }[] = [];
		const capturedMessages: Message[] = [];

		// Track SQLite COMMITs around each writer issue -> publishMessage wire send.
		let activeIssueCommits = 0;
		let trackingCommits = false;
		const originalExec = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (trackingCommits && /^\s*COMMIT\b/iu.test(sql)) activeIssueCommits += 1;
			return originalExec.call(this, sql);
		};

		try {
			const writer = await fixture.open(1, {
				onNetwork: (networkNode) => {
					const origPublish = networkNode.publishMessage.bind(networkNode);
					networkNode.publishMessage = async (topic, message): Promise<true> => {
						const meta = decodeEnvelopeAction(message);
						if (meta !== undefined) {
							capturedMessages.push(message);
							if (trackingCommits) {
								sentEnvelopes.push({
									action: meta.action,
									authorSequence: meta.authorSequence,
									commitsBeforeSend: activeIssueCommits,
								});
							}
						}
						return origPublish(topic, message);
					};
				},
			});

			const writerBaseCount = (await fixture.publishedAfter(1, null)).length;

			// Issue 6 normal write-behind moves from Writer one by one.
			// Move 0 reserves the 64-slot block (1 commit); moves 1..5 MUST make ZERO pre-send SQLite commits!
			for (let i = 0; i < 6; i += 1) {
				activeIssueCommits = 0;
				trackingCommits = true;
				await writer.room.issue(placeBlock("writer", i));
				trackingCommits = false;
			}

			// Verify every move was sent on the wire, and steady-state moves 1..5 had ZERO pre-send SQLite commits!
			const writerSent = sentEnvelopes.filter((e) => e.action === "placeBlock");
			expect(writerSent.length).toBe(6);
			expect(writerSent.slice(1).map((e) => e.commitsBeforeSend)).toEqual([0, 0, 0, 0, 0]);

			// Close writer -> flushes any unsaved write-behind rows cleanly to SQLite before closing!
			await writer.room.close();

			// Verify all 6 writer rows were durably flushed to SQLite on close!
			const flushedRows = await fixture.publishedAfter(1, null);
			expect(flushedRows.length).toBe(writerBaseCount + 6);
			expect(flushedRows.map((r) => r.commit.authorSequence)).toEqual(
				Array.from({ length: writerBaseCount + 6 }, (_, i) => i)
			);

			// Deliver flushed rows (including bootstrap + fence + all 6 moves) to Creator and verify 100% state convergence!
			await creator.receive(flushedRows, 1);
			expect(
				creator.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			).toEqual(Array.from({ length: 6 }, (_, i) => `writer-blk-${i}`).sort());
			expect(capturedMessages.length).toBeGreaterThanOrEqual(6);
		} finally {
			trackingCommits = false;
			DatabaseSync.prototype.exec = originalExec;
		}
	}, 60_000);

	it("important actions flush unsaved normal prefix + commit own row BEFORE sending, and seal/rollover flushes cleanly", async () => {
		const fixture = await readinessHoldRoom({
			writers: 0,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});

		// The save timer does not expire: a COMMIT during a move is the move's own, and the important action below
		// finds all three normal moves unsaved.
		const saveTimer = controlSaveTimer("scheduleWriteBehindFlush");
		const sentLog: { action: string; authorSequence: number; commitsBeforeSend: number }[] = [];
		let activeCommits = 0;
		let tracking = false;
		const originalExec = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (tracking && /^\s*COMMIT\b/iu.test(sql)) activeCommits += 1;
			return originalExec.call(this, sql);
		};

		try {
			const creator = await fixture.open(0, {
				onNetwork: (networkNode) => {
					const origPublish = networkNode.publishMessage.bind(networkNode);
					networkNode.publishMessage = async (topic, message): Promise<true> => {
						const meta = decodeEnvelopeAction(message);
						if (meta !== undefined && tracking) {
							sentLog.push({
								action: meta.action,
								authorSequence: meta.authorSequence,
								commitsBeforeSend: activeCommits,
							});
						}
						return origPublish(topic, message);
					};
				},
			});

			const baseCount = (await fixture.publishedAfter(0, null)).length;

			// Issue 3 normal write-behind moves (placeBlock): move 0 reserves block, moves 1..2 do 0 pre-send commits!
			for (let i = 0; i < 3; i += 1) {
				activeCommits = 0;
				tracking = true;
				await creator.room.issue(placeBlock("creator", i));
				tracking = false;
			}
			expect(sentLog.slice(1).map((e) => e.commitsBeforeSend)).toEqual([0, 0]);

			// Immediately issue an IMPORTANT action (installRoster, NOT in writeBehindOperationActions).
			// It MUST flush the unsaved normal prefix + commit itself durably BEFORE sending!
			activeCommits = 0;
			tracking = true;
			await creator.room.issue(fixture.application.bootstrapOperation);
			tracking = false;

			const importantSend = sentLog.find((e) => e.action === "installRoster");
			expect(importantSend).toBeDefined();
			// At least 1 issuance commit + 1 journal commit happened BEFORE installRoster hit the wire!
			expect(required(importantSend).commitsBeforeSend).toBeGreaterThanOrEqual(2);

			// All earlier normal moves + important move are durable in the issuance store right away!
			const durableRows = await fixture.publishedAfter(0, null);
			expect(durableRows.map((r) => r.commit.authorSequence)).toEqual(
				Array.from({ length: baseCount + 4 }, (_, i) => i)
			);

			saveTimer.release();
			// Issue one more unsaved normal move, then sealEpoch + adoptCreatorSuccessor: pre-seal flush succeeds!
			await creator.room.issue(placeBlock("creator", 99));
			const sealed = await creator.room.sealEpoch();
			expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-blk-99");
			// Issuing another normal write-behind move in Epoch 1 adopts the remaining open sequence block cleanly!
			await creator.room.issue(placeBlock("creator", 100));
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-blk-100");
		} finally {
			tracking = false;
			DatabaseSync.prototype.exec = originalExec;
		}
	}, 60_000);

	it("preserves unchanged save-then-send behavior when authorSequenceBlocks is absent, and refuses invalid writeBehindOperationActions", async () => {
		// 1. Legacy room WITHOUT authorSequenceBlocks: even with writeBehindOperationActions declared,
		//    every normal move still commits BEFORE sending (save-then-send unchanged!).
		const legacyFixture = await readinessHoldRoom({
			writers: 1,
			parameters: {},
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		await legacyFixture.open(0);
		const legacyCommitsBeforeSend: number[] = [];
		let activeCommits = 0;
		let tracking = false;
		const originalExec = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (tracking && /^\s*COMMIT\b/iu.test(sql)) activeCommits += 1;
			return originalExec.call(this, sql);
		};
		try {
			const legacyWriter = await legacyFixture.open(1, {
				onNetwork: (networkNode) => {
					const origPublish = networkNode.publishMessage.bind(networkNode);
					networkNode.publishMessage = async (topic, message): Promise<true> => {
						const meta = decodeEnvelopeAction(message);
						if (meta?.action === "placeBlock" && tracking) {
							legacyCommitsBeforeSend.push(activeCommits);
						}
						return origPublish(topic, message);
					};
				},
			});
			for (let i = 0; i < 3; i += 1) {
				activeCommits = 0;
				tracking = true;
				await legacyWriter.room.issue(placeBlock("legacy", i));
				tracking = false;
			}
			expect(legacyCommitsBeforeSend.length).toBe(3);
			for (const c of legacyCommitsBeforeSend) {
				expect(c).toBeGreaterThanOrEqual(3);
			}
		} finally {
			tracking = false;
			DatabaseSync.prototype.exec = originalExec;
		}

		// 2. Validation refusal: action not in batchableOperationActions.
		const badActionFixture = await readinessHoldRoom({
			writers: 0,
			parameters: {},
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["installRoster"]),
				}) as typeof zone,
		});
		await expect(badActionFixture.open(0)).rejects.toThrow(/write-behind operation actions/iu);

		// 3. Validation refusal: action with manual-review displacement policy.
		const manualReviewFixture = await readinessHoldRoom({
			writers: 0,
			parameters: {},
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					displacementPolicies: Object.freeze({ placeBlock: "manual-review" as const }),
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		await expect(manualReviewFixture.open(0)).rejects.toThrow(/write-behind operation actions/iu);
		expect(required(legacyFixture.application.batchableOperationActions)).toContain("placeBlock");
	}, 60_000);
});
