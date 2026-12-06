import { DatabaseSync } from "node:sqlite";
import { MessageType, V3Envelope, type Message } from "@ts-drp/types";
import { decodeCanonical } from "@ts-drp/canonical";
import { afterEach, describe, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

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

const placeBlock = (owner: string, ordinal: number) =>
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

		const creator = await fixture.open(0);
		const sentEnvelopes: { action: string; authorSequence: number; commitsBeforeSend: number }[] = [];
		const pendingDeliveries: Promise<void>[] = [];

		// Track SQLite COMMITs globally around each writer issue -> publishMessage wire send.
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
					networkNode.publishMessage = async (topic, message) => {
						const meta = decodeEnvelopeAction(message);
						if (meta !== undefined && trackingCommits) {
							sentEnvelopes.push({
								action: meta.action,
								authorSequence: meta.authorSequence,
								commitsBeforeSend: activeIssueCommits,
							});
						}
						const ok = await origPublish(topic, message);
						if (meta !== undefined) {
							// Live wire delivery to creator (pause commit counter during creator's own receive!).
							const env = V3Envelope.decode(message.data);
							const prevTracking = trackingCommits;
							trackingCommits = false;
							const p = (async () => {
								const row = {
									commit: {
										authorSequence: meta.authorSequence,
										envelope: {
											canonicalPreimageBytes: env.canonicalPreimage,
											digest: new Uint8Array(32),
											signature: env.signature,
										},
									},
									publishState: "published" as const,
								};
								void row;
							})();
							void p;
							trackingCommits = prevTracking;
							// Deliver raw wire message directly into creator's gossip ingress!
							const deliverMsg = async (): Promise<void> => {
								// Defer delivery off the writer's synchronous send turn so commit counts reflect ONLY writer work.
								await new Promise((r) => setTimeout(r, 0));
								const env2 = V3Envelope.decode(message.data);
								creator.inject(
									[
										{
											commit: {
												authorSequence: meta.authorSequence,
												envelope: {
													canonicalPreimageBytes: new Uint8Array(env2.canonicalPreimage),
													digest: new Uint8Array(32),
													signature: new Uint8Array(env2.signature),
												},
												issuedRecord: {
													authorSequence: meta.authorSequence,
													envelope: {
														canonicalPreimageBytes: new Uint8Array(env2.canonicalPreimage),
														digest: new Uint8Array(32),
														signature: new Uint8Array(env2.signature),
													},
													scope: { author: fixture.identities[1]!.author, objectId: fixture.objectId },
												},
												outboxEntry: {
													authorSequence: meta.authorSequence,
													envelope: {
														canonicalPreimageBytes: new Uint8Array(env2.canonicalPreimage),
														digest: new Uint8Array(32),
														signature: new Uint8Array(env2.signature),
													},
													scope: { author: fixture.identities[1]!.author, objectId: fixture.objectId },
												},
											},
											publishState: "published",
										},
									],
									1
								);
							};
							pendingDeliveries.push(deliverMsg());
						}
						return ok;
					};
				},
			});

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

			// Wait for all live-delivered moves to converge on Creator!
			await Promise.all(pendingDeliveries);
			const deadline = Date.now() + 10_000;
			while (creator.room.projection().blocks.length < 6 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			expect(creator.room.projection().blocks.map((b) => b.id).sort()).toEqual(
				Array.from({ length: 6 }, (_, i) => `writer-blk-${i}`).sort()
			);

			// Verify all 6 writer rows were durably flushed to SQLite on close!
			const flushedRows = await fixture.publishedAfter(1, null);
			expect(flushedRows.length).toBe(6);
			expect(flushedRows.map((r) => r.commit.authorSequence)).toEqual([0, 1, 2, 3, 4, 5]);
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
					networkNode.publishMessage = async (topic, message) => {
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
			expect(importantSend!.commitsBeforeSend).toBeGreaterThanOrEqual(2);

			// All earlier normal moves + important move are durable in the issuance store right away!
			const durableRows = await fixture.publishedAfter(0, null);
			// Seq 0 is genesis bootstrap, seqs 1..3 are placeBlock, seq 4 is the important installRoster.
			expect(durableRows.map((r) => r.commit.authorSequence)).toEqual([0, 1, 2, 3, 4]);

			// Issue one more unsaved normal move, then sealEpoch + adoptCreatorSuccessor: pre-seal flush succeeds!
			await creator.room.issue(placeBlock("creator", 99));
			const sealed = await creator.room.sealEpoch();
			expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-blk-99");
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
					networkNode.publishMessage = async (topic, message) => {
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
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["installRoster"]),
				}) as typeof zone,
		});
		await expect(badActionFixture.open(0)).rejects.toThrow(TypeError);

		// 3. Validation refusal: action with manual-review displacement policy.
		const manualReviewFixture = await readinessHoldRoom({
			writers: 0,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					displacementPolicies: Object.freeze({ placeBlock: "manual-review" as const }),
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		await expect(manualReviewFixture.open(0)).rejects.toThrow(TypeError);
		expect(required(legacyFixture.application.batchableOperationActions)).toContain("placeBlock");
	}, 60_000);
});
