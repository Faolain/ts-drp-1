/* eslint-disable @typescript-eslint/explicit-function-return-type -- Test helpers keep clean inferred types. */
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssueCommit, DurableIssueScope } from "@ts-drp/issuance-store";
import { durableIssuanceSequenceBlocksForStore } from "@ts-drp/issuance-store/maintenance";
import { AUTHOR_GAP_ACTION } from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { Message, MessageType, V3Envelope } from "@ts-drp/types";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { closeFixtures, directories, hex, required } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer, owedGapOnDisk } from "./fixtures/track-x/save-timers.js";
import { linkSuccessorProtocol } from "./fixtures/track-x/successor-link.js";
import { deriveCreatorIssuanceRetirementBoundary } from "../packages/node/src/internal/creator-issuance-retirement-boundary.js";
import registryJson from "../packages/protocol-v3/registry/registry-v1.json" with { type: "json" };
import { createNodeDurableIssuanceStore } from "../packages/storage-node/src/issuance.js";

// Track 2f SB6–SB10 (Owner #35, decision rows 216–221):
// End-to-end native verification covering:
//   - SB8: `deriveCreatorAuthorSettlementFrontier` gap-stepping (`slots.has(next) || gapCovered(next)`),
//          never skipping unexplained holes, never voiding admitted rows inside `[from, to)`, and
//          `deriveCreatorIssuanceRetirementBoundary` dense modulo gap records + open reservation tail
//          (plus Track 0g hygiene: skipping `inspectSequenceBlockState` when `authorSequenceBlocks` is OFF).
//   - SB6 + SB7 + SB10 (G28): real child-process `SIGKILL` crash while unsaved write-behind normal moves
//          are in flight -> reopen emits `$drp.author-gap.v1` at `next` covering `[issuedThrough, next)`
//          via `issueGapAndReserve` + live journal + broadcast, never reuses `[issuedThrough, next)`,
//          re-adopts peer-delivered own move byte-for-byte via R1 `adoptIssued` (never re-signing, never
//          superseding!), converges 100%, refuses equivocated/tampered own rows OUTSIDE abandoned ranges,
//          advances settlement frontier across gap, seals & adopts Epoch 0 -> Epoch 1 -> Epoch 2 cleanly!
//   - SB9: epoch-boundary rollover activation & mixed-version negotiation — existing room activates
//          `authorSequenceBlocks: 1` ONLY at an epoch boundary when ALL current members advertise support,
//          stays save-then-send when an old member is present, and old readers fail closed on activated cuts!
//   - SB10: sustained steady-state normal moves make 0 pre-send SQLite commits across crash + gap + rollovers!

const INNER = process.env.SB10_SIGKILL_INNER === "1";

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

// Inner SIGKILL worker: opens the sequence-block room in `SB10_SIGKILL_DIR`, issues 3 unsaved
// write-behind normal moves (signed in memory with 0 pre-send commits!), writes their exact wire
// envelopes to `sent.json`, and terminates itself with kernel `SIGKILL`. Its save timer never expires, so none
// of the moves is saved (seq-blocks-room-database-native.test.ts crashes with 1 and 2 moves saved).
it.runIf(INNER)(
	"inner SIGKILL worker: sign unsaved write-behind burst and die via SIGKILL",
	async () => {
		const dir = required(process.env.SB10_SIGKILL_DIR);
		const role = required(process.env.SB10_SIGKILL_ROLE) as "creator" | "writer";
		controlSaveTimer("scheduleWriteBehindFlush");
		const fixture = await readinessHoldRoom({
			directory: dir,
			writers: 1,
			parameters: { authorSequenceBlocks: 1 } as never,
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});
		const peerIndex = role === "creator" ? 0 : 1;
		const captured: CapturedChildEnvelope[] = [];
		const peer = await fixture.open(peerIndex, {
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
			await peer.room.issue(placeBlock(`${role}-sigkill`, i));
		}
		writeFileSync(
			join(dir, "sent.json"),
			JSON.stringify({
				author: required(fixture.identities[peerIndex]).author,
				objectId: fixture.objectId,
				envelopes: captured,
			})
		);
		// Real kernel SIGKILL while the 3 normal moves are unsaved in process memory!
		process.kill(process.pid, "SIGKILL");
	},
	60_000
);

async function runSigkillCrashChild(
	directory: string,
	role: "creator" | "writer"
): Promise<Readonly<{ author: string; objectId: string; envelopes: readonly CapturedChildEnvelope[] }>> {
	const child = spawn(
		"npx",
		["vitest", "run", fileURLToPath(import.meta.url), "--no-file-parallelism", "--coverage.enabled=false"],
		{
			env: {
				...process.env,
				SB10_SIGKILL_INNER: "1",
				SB10_SIGKILL_DIR: directory,
				SB10_SIGKILL_ROLE: role,
			},
			stdio: ["ignore", "pipe", "pipe"],
		}
	);
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		output += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		output += chunk.toString("utf8");
	});
	await new Promise<void>((resolvePromise) => child.on("exit", () => resolvePromise()));
	const sentFile = join(directory, "sent.json");
	if (!existsSync(sentFile)) {
		throw new Error(`SB10 SIGKILL child did not produce sent.json (${role}):\n${output.slice(-4000)}`);
	}
	return JSON.parse(readFileSync(sentFile, "utf8")) as {
		author: string;
		objectId: string;
		envelopes: CapturedChildEnvelope[];
	};
}

describe.skipIf(INNER)(
	"SB8: settlement frontier gap-stepping & creator retirement boundary density modulo gaps",
	() => {
		it("deriveCreatorAuthorSettlementFrontier steps over genuine $drp.author-gap.v1 ranges, keeps admitted rows inside gap, and never skips unexplained holes", async () => {
			const { deriveCreatorAuthorSettlementFrontier } = await import("../packages/node/src/creator-close.js");
			const author = "aa".repeat(32);
			const other = "bb".repeat(32);

			// 1. Gap [1, 4) committed at slot 4, with NO rows at 1..3, plus normal rows at 0 and 5.
			const slotsWithGap = new Map<number, string>([
				[0, "d0"],
				[4, "d4"],
				[5, "d5"],
			]);
			const verticesWithGap = new Map([
				["d0", { operation: { action: "placeBlock", id: "b0" } }],
				["d4", { operation: { action: AUTHOR_GAP_ACTION, from: 1, to: 4, version: 1 } }],
				["d5", { operation: { action: "placeBlock", id: "b5" } }],
			]);
			expect(
				deriveCreatorAuthorSettlementFrontier({
					author,
					issuanceAuthor: other,
					admissionEpoch: 0,
					boundary: null,
					slots: slotsWithGap,
					duplicate: false,
					vertices: verticesWithGap,
				})
			).toEqual([author, 0, 5]);

			// 2. Late/pre-crash genuine row at slot 2 inside gap [1, 4): row is NOT voided, and frontier is identical (5)!
			const slotsWithLateInGap = new Map<number, string>([
				[0, "d0"],
				[2, "d2"],
				[4, "d4"],
				[5, "d5"],
			]);
			const verticesWithLateInGap = new Map([
				...verticesWithGap,
				["d2", { operation: { action: "placeBlock", id: "b2" } }],
			]);
			expect(
				deriveCreatorAuthorSettlementFrontier({
					author,
					issuanceAuthor: other,
					admissionEpoch: 0,
					boundary: null,
					slots: slotsWithLateInGap,
					duplicate: false,
					vertices: verticesWithLateInGap,
				})
			).toEqual([author, 0, 5]);
			expect(slotsWithLateInGap.has(2)).toBe(true);

			// 3. Unexplained hole at slot 1 (gap covers only [2, 4) at slot 4): frontier MUST stop at 0!
			const slotsUnexplained = new Map<number, string>([
				[0, "d0"],
				[4, "d4"],
				[5, "d5"],
			]);
			const verticesUnexplained = new Map([
				["d0", { operation: { action: "placeBlock", id: "b0" } }],
				["d4", { operation: { action: AUTHOR_GAP_ACTION, from: 2, to: 4, version: 1 } }],
				["d5", { operation: { action: "placeBlock", id: "b5" } }],
			]);
			expect(
				deriveCreatorAuthorSettlementFrontier({
					author,
					issuanceAuthor: other,
					admissionEpoch: 0,
					boundary: null,
					slots: slotsUnexplained,
					duplicate: false,
					vertices: verticesUnexplained,
				})
			).toEqual([author, 0, 0]);
		});

		it("deriveCreatorIssuanceRetirementBoundary accepts gap-covered ranges + adopted row + open tail, fails closed on unexplained hole, and skips inspectSequenceBlockState when OFF", async () => {
			const dir = mkdtempSync(join(tmpdir(), "sb8-retire-boundary-"));
			directories.add(dir);
			const dbFile = join(dir, "issuance.sqlite");
			const seed = new Uint8Array(32).fill(0x41);
			const pub = ed25519.getPublicKey(seed);
			const author = hex(pub);
			const objectId = "creator:" + "cc".repeat(16);
			const anchor = "11".repeat(32);
			const scope: DurableIssueScope = Object.freeze({ author, objectId });

			const makeCommit = (authorSequence: number, operation: Record<string, unknown>): DurableIssueCommit => {
				const canonicalPreimageBytes = encodeCanonical({
					anchor,
					author,
					authorSequence,
					dependencies: [anchor],
					epoch: 0,
					kind: "drp-vertex",
					logicalTime: authorSequence + 1,
					objectId,
					operation,
					protocolMajor: 3,
				});
				const digest = hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes);
				const signature = ed25519.sign(digest, seed);
				const envelope = Object.freeze({ canonicalPreimageBytes, digest, signature });
				return Object.freeze({
					authorSequence,
					envelope,
					issuedRecord: Object.freeze({ authorSequence, envelope, scope }),
					outboxEntry: Object.freeze({ authorSequence, envelope, scope }),
				});
			};

			const store = createNodeDurableIssuanceStore({ primaryFilename: dbFile, initialization: "create" });
			try {
				const sb = required(durableIssuanceSequenceBlocksForStore(store));
				// Reserve [0, 6), sign seq 0 + flush seq 0, sign seq 1 in memory (not flushed!), then reopen (simulating crash).
				await sb.reserveBlock({ blockSize: 6, maxRowBytes: 4_096, scope });
				const c0 = await sb.signFromBlock({
					scope,
					buildAndSign: (s) => makeCommit(s, { action: "placeBlock", id: "b0" }),
				});
				await sb.flushIssued({ commits: [c0], publishState: "published", scope });
				const c1Lost = await sb.signFromBlock({
					scope,
					buildAndSign: (s) => makeCommit(s, { action: "placeBlock", id: "b1" }),
				});
				await store.close();

				// Reopen: owedRange = [1, 6). Issue gap at seq 6 + reserve open tail [7, 13), then adopt c1Lost inside [1, 6)!
				const reopened = createNodeDurableIssuanceStore({ primaryFilename: dbFile, initialization: "reopen" });
				try {
					const sb2 = required(durableIssuanceSequenceBlocksForStore(reopened));
					const gapRes = await sb2.issueGapAndReserve({
						nextBlockSize: 6,
						maxRowBytes: 4_096,
						scope,
						buildAndSignGap: ({ authorSequence, from, to }) =>
							makeCommit(authorSequence, { action: AUTHOR_GAP_ACTION, from, to, version: 1 }),
					});
					await sb2.adoptIssued({
						authorPublicKey: pub,
						authorSequence: 1,
						envelope: c1Lost.envelope,
						expectedAnchor: anchor,
						scope,
					});
					const c7 = await sb2.signFromBlock({
						scope,
						buildAndSign: (s) => makeCommit(s, { action: "placeBlock", id: "b7" }),
					});
					await sb2.flushIssued({ commits: [c7], publishState: "published", scope });

					const digests = new Set<string>([
						hex(c0.envelope.digest),
						hex(c1Lost.envelope.digest),
						hex(gapRes.gapCommit.envelope.digest),
						hex(c7.envelope.digest),
					]);

					// Boundary walks: 0 (row) -> 1 (adopted row) -> [2..5] (gap jump!) -> 6 (gap row) -> 7 (row), open tail [8..13)!
					const boundary = await deriveCreatorIssuanceRetirementBoundary({
						authorSequenceBlocks: true,
						currentAnchorDigest: anchor,
						currentEpoch: 0,
						graphVertexDigests: digests,
						issuanceScope: scope,
						issuanceStore: reopened,
						maxEpochVertices: 100,
						priorAdmittedAuthorSequence: null,
					});
					expect(boundary.admittedAuthorSequence).toBe(7);
					expect(boundary.observedLineage.next).toBe(13);

					// Track 0g hygiene: when authorSequenceBlocks: false, inspectSequenceBlockState is NOT called
					// (0 SQLite queries touch sequence_block_state / sequence_block_gaps, and it fails closed!).
					let sbQueries = 0;
					const origPrepare = DatabaseSync.prototype.prepare;
					DatabaseSync.prototype.prepare = function (sql: string) {
						if (/sequence_block_/iu.test(sql)) sbQueries += 1;
						return origPrepare.call(this, sql);
					};
					try {
						await expect(
							deriveCreatorIssuanceRetirementBoundary({
								authorSequenceBlocks: false,
								currentAnchorDigest: anchor,
								currentEpoch: 0,
								graphVertexDigests: digests,
								issuanceScope: scope,
								issuanceStore: reopened,
								maxEpochVertices: 100,
								priorAdmittedAuthorSequence: null,
							})
						).rejects.toThrow();
					} finally {
						DatabaseSync.prototype.prepare = origPrepare;
					}
					expect(sbQueries).toBe(0);
				} finally {
					await reopened.close();
				}
			} finally {
				await store.close().catch(() => undefined);
			}
		});
	}
);

describe.skipIf(INNER)(
	"SB6 + SB7 + SB10 (G28): SIGKILL crash recovery, $drp.author-gap.v1, exact-byte R1 adoption, and multi-epoch convergence",
	() => {
		it("SIGKILL mid-burst on Creator: reopen emits $drp.author-gap.v1, re-adopts peer-held pre-crash move byte-for-byte via R1 (never re-signing/superseding), refuses outside-abandoned equivocation, and seals/rolls cleanly through Epoch 2", async () => {
			const dir = mkdtempSync(join(tmpdir(), "sb10-sigkill-creator-"));
			directories.add(dir);

			// 1. Spawn real child Creator process and SIGKILL it while 3 write-behind moves are unsaved!
			const crashed = await runSigkillCrashChild(dir, "creator");
			expect(crashed.envelopes.length).toBe(3);
			const preCrashSeq1 = required(crashed.envelopes[0]);
			const baseSeq = preCrashSeq1.authorSequence;
			expect(baseSeq).toBeGreaterThanOrEqual(1);
			expect(crashed.envelopes.map((e) => e.authorSequence)).toEqual([baseSeq, baseSeq + 1, baseSeq + 2]);

			// 2. Open same room directory in parent:
			const fixture = await readinessHoldRoom({
				directory: dir,
				writers: 1,
				parameters: { authorSequenceBlocks: 1 } as never,
				wrapApplication: (zone) =>
					Object.freeze({
						...zone,
						writeBehindOperationActions: Object.freeze(["placeBlock"]),
					}) as typeof zone,
			});

			// The gap record is owed from the first number that is not on disk; here that is the first of the three moves.
			const owed = owedGapOnDisk({
				author: required(fixture.identities[0]).author,
				directory: dir,
				layout: "legacy-six-store",
				objectId: fixture.objectId,
				peer: 0,
			});
			expect(owed).toEqual({ from: baseSeq, to: baseSeq + 64 });

			const broadcastMetas: Array<{ action: string; authorSequence: number; from?: number; to?: number }> = [];
			const creator = await fixture.open(0, {
				reopen: true,
				onNetwork: (networkNode) => {
					const origPublish = networkNode.publishMessage.bind(networkNode);
					networkNode.publishMessage = async (topic, message) => {
						const meta = decodeEnvelopeMeta(message);
						if (meta !== undefined) broadcastMetas.push(meta);
						return origPublish(topic, message);
					};
				},
			});

			// Verify SB6: reopen IMMEDIATELY emitted and broadcast `$drp.author-gap.v1 { from: baseSeq, to: baseSeq + 64 }` at slot baseSeq + 64!
			const gapBroadcast = broadcastMetas.find((m) => m.action === AUTHOR_GAP_ACTION);
			expect(gapBroadcast).toBeDefined();
			expect(gapBroadcast).toMatchObject({
				action: AUTHOR_GAP_ACTION,
				authorSequence: owed.to,
				...owed,
			});

			// Verify next normal move signs at slot baseSeq + 65 (NEVER reusing any slot in [baseSeq, baseSeq + 64)!)
			await creator.room.issue(placeBlock("creator-post-crash", 0));
			const postCrashSent = broadcastMetas.find((m) => m.action === "placeBlock");
			expect(postCrashSent?.authorSequence).toBe(baseSeq + 65);

			// 3. Open Writer, link successor protocol, deliver Creator's durable prefix (< baseSeq) + pre-crash move to Writer!
			const writer = await fixture.open(1);
			const link = linkSuccessorProtocol(creator, writer);
			const creatorBootstrap = (await fixture.publishedAfter(0, null)).filter((r) => r.commit.authorSequence < baseSeq);
			if (creatorBootstrap.length > 0) {
				writer.inject(creatorBootstrap, 0);
				await new Promise((r) => setTimeout(r, 150));
			}

			// Deliver pre-crash move wire envelope to Writer first (so Writer holds it + places a dependent move on top!)
			const seq1Preimage = new Uint8Array(Buffer.from(preCrashSeq1.canonicalPreimageHex, "hex"));
			const seq1Digest = hex(hashDomain("ts-drp/vertex/v3", seq1Preimage));
			const seq1Wire = new Uint8Array(Buffer.from(preCrashSeq1.wireHex, "hex"));
			const topic = preCrashSeq1.topic;
			const deliverRawWire = async (
				target: Awaited<ReturnType<typeof fixture.open>>,
				wireBytes: Uint8Array,
				senderIndex: number,
				until?: () => boolean,
				timeoutMs = 5_000
			) => {
				const msg = Message.create({
					data: wireBytes,
					objectId: topic,
					sender: required(fixture.roster[senderIndex]).peerId,
					type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
				});
				target.deliver(msg);
				if (until === undefined) {
					await new Promise((r) => setTimeout(r, 150));
					return;
				}
				const deadline = Date.now() + timeoutMs;
				while (!until() && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 20));
				}
			};
			await deliverRawWire(writer, seq1Wire, 0, () =>
				writer.room.projection().blocks.some((b) => b.id === "creator-sigkill-blk-0")
			);
			expect(writer.room.projection().blocks.map((b) => b.id)).toContain("creator-sigkill-blk-0");

			// Writer issues a move depending on Creator's pre-crash move!
			await writer.room.issue(placeBlock("writer-on-seq1", 0));

			// 4. Peer delivers Creator's pre-crash move back to reopened Creator!
			//    SB7: Creator R1 recognizes baseSeq is inside abandoned range [baseSeq, baseSeq + 64), verifies sig/preimage/lineage,
			//    re-adopts EXACT BYTES via `adoptIssued` (never re-signing, never superseding!), and admits it!
			await deliverRawWire(creator, seq1Wire, 1, () =>
				creator.room.projection().blocks.some((b) => b.id === "creator-sigkill-blk-0")
			);
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-sigkill-blk-0");
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-post-crash-blk-0");

			// Verify exact bytes in Creator's durable issuance store match pre-crash move byte-for-byte!
			const creatorDurableRows = await fixture.publishedAfter(0, null);
			const adoptedRow = required(creatorDurableRows.find((r) => r.commit.authorSequence === baseSeq));
			expect(hex(adoptedRow.commit.envelope.digest)).toBe(seq1Digest);
			expect(Buffer.from(adoptedRow.commit.envelope.signature).toString("hex")).toBe(preCrashSeq1.signatureHex);
			// Moves baseSeq+1 and baseSeq+2 (never reached any peer) are ABSENT — covered by gap at baseSeq+64!
			expect(creatorDurableRows.some((r) => r.commit.authorSequence === baseSeq + 1)).toBe(false);
			expect(creatorDurableRows.some((r) => r.commit.authorSequence === baseSeq + 2)).toBe(false);
			expect(creatorDurableRows.some((r) => r.commit.authorSequence === baseSeq + 64)).toBe(true);

			// 5. Verify Writer's dependent move on seq 1 is admitted cleanly by Creator (NOT refused by R1!).
			await fixture.stop(writer);
			const writerRows = await fixture.publishedAfter(1, null);
			await creator.receive(writerRows, 1);
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("writer-on-seq1-blk-0");

			// 6. Seal Epoch 0 -> Adopt Epoch 1 -> Install on reopened Writer -> 100% convergence!
			const seal0 = await creator.room.sealEpoch();
			expect((seal0 as { ok?: boolean }).ok, JSON.stringify(seal0)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-sigkill-blk-0");
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("creator-post-crash-blk-0");
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("writer-on-seq1-blk-0");

			const writer2 = await fixture.open(1, { reopen: true });
			link.rebindWriter(writer2.networkNode);
			const offer1 = await creator.room.exportCreatorSuccessor();
			await writer2.room.installCreatorSuccessor({
				currency: creator.room.currencyStatement(),
				offer: offer1,
				peers: [required(fixture.roster[0]).peerId],
			});
			expect(
				writer2.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			).toEqual(
				creator.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			);

			// 8. Steady-state burst of 12 normal write-behind moves in Epoch 1: 0 pre-send SQLite commits + low p50!
			// Let writer2's post-install background fence/checkpoint settle before hooking global SQLite commits.
			await new Promise((r) => setTimeout(r, 100));
			// The save timer does not expire within the window: a COMMIT during a move is the move's own.
			const saveTimer = controlSaveTimer("scheduleWriteBehindFlush");
			let activeCommits = 0;
			let tracking = false;
			const commitCounts: number[] = [];
			const latenciesMs: number[] = [];
			const origExec = DatabaseSync.prototype.exec;
			DatabaseSync.prototype.exec = function (sql: string): void {
				if (tracking && /^\s*COMMIT\b/iu.test(sql)) activeCommits += 1;
				return origExec.call(this, sql);
			};
			try {
				for (let i = 0; i < 12; i += 1) {
					activeCommits = 0;
					tracking = true;
					const t0 = performance.now();
					await creator.room.issue(placeBlock("epoch1-steady", i));
					latenciesMs.push(performance.now() - t0);
					tracking = false;
					commitCounts.push(activeCommits);
				}
			} finally {
				tracking = false;
				DatabaseSync.prototype.exec = origExec;
				saveTimer.release();
			}
			expect(commitCounts.slice(1)).toEqual(Array(11).fill(0));
			const sorted = [...latenciesMs].sort((a, b) => a - b);
			const p50 = required(sorted[Math.floor(sorted.length / 2)]);
			expect(p50).toBeLessThan(25);

			// Seal Epoch 1 -> Adopt Epoch 2 -> Install on Writer -> full convergence + clean retirement!
			const seal1 = await creator.room.sealEpoch();
			expect((seal1 as { ok?: boolean }).ok, JSON.stringify(seal1)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			const offer2 = await creator.room.exportCreatorSuccessor();
			await writer2.room.installCreatorSuccessor({ offer: offer2, peers: [required(fixture.roster[0]).peerId] });
			expect(
				writer2.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			).toEqual(
				creator.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			);
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("epoch1-steady-blk-11");

			// 9. Verify genuine-signed Creator own-key row OUTSIDE any abandoned range (seq 200 in Epoch 2)
			//    is STRICTLY REFUSED by R1 and latches `creator-superseded` (never adopted!).
			const creatorSeed = required(fixture.identities[0]).seed;
			const creatorAuthor = required(fixture.identities[0]).author;
			const epoch2Stmt = creator.room.currencyStatement();
			const outsidePreimage = encodeCanonical({
				anchor: epoch2Stmt.anchorDigest,
				author: creatorAuthor,
				authorSequence: 200,
				dependencies: [epoch2Stmt.anchorDigest],
				epoch: epoch2Stmt.epoch,
				kind: "drp-vertex",
				logicalTime: 999,
				objectId: fixture.objectId,
				operation: placeBlock("evil-other-incarnation", 200),
				protocolMajor: 3,
			});
			const outsideDigest = hashDomain("ts-drp/vertex/v3", outsidePreimage);
			const outsideSig = ed25519.sign(outsideDigest, creatorSeed);
			const outsideWire = V3Envelope.encode({ canonicalPreimage: outsidePreimage, signature: outsideSig }).finish();
			await deliverRawWire(
				creator,
				outsideWire,
				1,
				() => creator.room.creatorSupersession?.()?.state === "awaiting-resume"
			);
			expect(creator.room.projection().blocks.map((b) => b.id)).not.toContain("evil-other-incarnation-blk-200");
			await expect(creator.room.issue(placeBlock("blocked-after-supersession", 0))).rejects.toThrow(
				/creator-superseded/iu
			);
		}, 120_000);

		it("SIGKILL mid-burst on Writer: move reaching Creator survives & is re-adopted byte-for-byte by restarted Writer, lost move is covered by $drp.author-gap.v1, and Creator frontier crosses the gap cleanly", async () => {
			const dir = mkdtempSync(join(tmpdir(), "sb10-sigkill-writer-"));
			directories.add(dir);

			// 1. Spawn real child Writer process and SIGKILL it while 3 unsaved write-behind moves are in flight!
			const crashed = await runSigkillCrashChild(dir, "writer");
			expect(crashed.envelopes.length).toBe(3);
			const preCrashMove0 = required(crashed.envelopes[0]);
			const baseSeq = preCrashMove0.authorSequence;
			expect(crashed.envelopes.map((e) => e.authorSequence)).toEqual([baseSeq, baseSeq + 1, baseSeq + 2]);

			// 2. Open Creator + reopened Writer over the exact same SQLite directory!
			const fixture = await readinessHoldRoom({
				directory: dir,
				writers: 1,
				parameters: { authorSequenceBlocks: 1 } as never,
				wrapApplication: (zone) =>
					Object.freeze({
						...zone,
						writeBehindOperationActions: Object.freeze(["placeBlock"]),
					}) as typeof zone,
			});

			// The gap record is owed from the first number that is not on disk; here that is the first of the three moves.
			const owed = owedGapOnDisk({
				author: required(fixture.identities[1]).author,
				directory: dir,
				layout: "legacy-six-store",
				objectId: fixture.objectId,
				peer: 1,
			});
			expect(owed).toEqual({ from: baseSeq, to: baseSeq + 64 });

			const creator = await fixture.open(0);
			// Deliver Writer's durable startup rows (< baseSeq) to Creator first so move0's causal dependencies are installed!
			// Note: startup rows end with `$drp.author-fence.v1` (control op), which does not trigger `onAcceptedVertex`, so inject + settle!
			const writerStartupRows = (await fixture.publishedAfter(1, null)).filter(
				(r) => r.commit.authorSequence < baseSeq
			);
			if (writerStartupRows.length > 0) {
				creator.inject(writerStartupRows, 1);
				await new Promise((r) => setTimeout(r, 150));
			}
			// Creator received Writer's pre-crash move 0 BEFORE Writer crashed (moves 1 & 2 never reached anyone!).
			const move0Preimage = new Uint8Array(Buffer.from(preCrashMove0.canonicalPreimageHex, "hex"));
			const move0Digest = hex(hashDomain("ts-drp/vertex/v3", move0Preimage));
			const move0Wire = new Uint8Array(Buffer.from(preCrashMove0.wireHex, "hex"));
			const topic = preCrashMove0.topic;
			const deliverRawWire = async (
				target: Awaited<ReturnType<typeof fixture.open>>,
				wireBytes: Uint8Array,
				senderIndex: number,
				until?: () => boolean,
				timeoutMs = 5_000
			) => {
				const msg = Message.create({
					data: wireBytes,
					objectId: topic,
					sender: required(fixture.roster[senderIndex]).peerId,
					type: MessageType.MESSAGE_TYPE_V3_ENVELOPE,
				});
				target.deliver(msg);
				if (until === undefined) {
					await new Promise((r) => setTimeout(r, 150));
					return;
				}
				const deadline = Date.now() + timeoutMs;
				while (!until() && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 20));
				}
			};
			await deliverRawWire(creator, move0Wire, 1, () =>
				creator.room.projection().blocks.some((b) => b.id === "writer-sigkill-blk-0")
			);
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("writer-sigkill-blk-0");

			// 3. Reopen crashed Writer (fixture confirms currency with Creator automatically -> SB6 emits gap!).
			const writerBroadcasts: Array<{ action: string; authorSequence: number; from?: number; to?: number }> = [];
			const writer = await fixture.open(1, {
				reopen: true,
				onNetwork: (networkNode) => {
					const origPublish = networkNode.publishMessage.bind(networkNode);
					networkNode.publishMessage = async (t, message) => {
						const meta = decodeEnvelopeMeta(message);
						if (meta !== undefined) writerBroadcasts.push(meta);
						return origPublish(t, message);
					};
				},
			});
			const link = linkSuccessorProtocol(creator, writer);

			// Issue a post-crash move from Writer: slot MUST be >= baseSeq + 65!
			await writer.room.issue(placeBlock("writer-post-crash", 0));
			const gapBroadcast = writerBroadcasts.find((m) => m.action === AUTHOR_GAP_ACTION);
			expect(gapBroadcast).toBeDefined();
			expect(gapBroadcast).toMatchObject({
				action: AUTHOR_GAP_ACTION,
				authorSequence: owed.to,
				...owed,
			});
			const postCrashMove = writerBroadcasts.find((m) => m.action === "placeBlock");
			expect(postCrashMove?.authorSequence).toBe(baseSeq + 65);

			// 4. Creator delivers Writer's own pre-crash move 0 back to restarted Writer -> Writer re-adopts EXACT bytes!
			await deliverRawWire(writer, move0Wire, 0, () =>
				writer.room.projection().blocks.some((b) => b.id === "writer-sigkill-blk-0")
			);
			expect(writer.room.projection().blocks.map((b) => b.id)).toContain("writer-sigkill-blk-0");
			await fixture.stop(writer);

			const writerDurable = await fixture.publishedAfter(1, null);
			const adopted = required(writerDurable.find((r) => r.commit.authorSequence === baseSeq));
			expect(hex(adopted.commit.envelope.digest)).toBe(move0Digest);
			expect(Buffer.from(adopted.commit.envelope.signature).toString("hex")).toBe(preCrashMove0.signatureHex);
			// Moves baseSeq+1 and baseSeq+2 (lost, never reached anyone) are absent & covered by gap at baseSeq+64!
			expect(writerDurable.some((r) => r.commit.authorSequence === baseSeq + 1)).toBe(false);
			expect(writerDurable.some((r) => r.commit.authorSequence === baseSeq + 2)).toBe(false);
			expect(writerDurable.some((r) => r.commit.authorSequence === baseSeq + 64)).toBe(true);

			// 5. Deliver Writer's gap record + post-crash move to Creator -> Creator admits BOTH and seals Epoch 0 cleanly!
			const postGapRows = writerDurable.filter((r) => r.commit.authorSequence >= baseSeq + 64);
			await creator.receive(postGapRows, 1);
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("writer-sigkill-blk-0");
			expect(creator.room.projection().blocks.map((b) => b.id)).toContain("writer-post-crash-blk-0");

			const seal0 = await creator.room.sealEpoch();
			expect((seal0 as { ok?: boolean }).ok, JSON.stringify(seal0)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			const offer1 = await creator.room.exportCreatorSuccessor();
			const writer2 = await fixture.open(1, { reopen: true });
			link.rebindWriter(writer2.networkNode);
			await writer2.room.installCreatorSuccessor({
				currency: creator.room.currencyStatement(),
				offer: offer1,
				peers: [required(fixture.roster[0]).peerId],
			});
			expect(
				writer2.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			).toEqual(
				creator.room
					.projection()
					.blocks.map((b) => b.id)
					.sort()
			);
		}, 120_000);
	}
);

describe.skipIf(INNER)("SB9: epoch-boundary rollover activation & mixed-version negotiation", () => {
	it("existing room stays save-then-send when an old member has not advertised support, activates authorSequenceBlocks: 1 at epoch boundary once all current members advertise support, and old readers fail closed on activated cut", async () => {
		// 1. Existing room created WITHOUT `authorSequenceBlocks` in genesis parameters!
		const advertised = new Set<string>();
		const fixture = await readinessHoldRoom({
			writers: 1,
			parameters: {},
			wrapApplication: (zone) =>
				Object.freeze({
					...zone,
					writeBehindOperationActions: Object.freeze(["placeBlock"]),
				}) as typeof zone,
		});

		// The hook sees every database of the process. The member's recovery work goes on in the background
		// after it installs a successor; its commits are not the creator's moves' own.
		const memberWork = new AsyncLocalStorage<true>();
		const asMember = <Result>(run: () => Promise<Result>): Promise<Result> => memberWork.run(true, run);
		let activeCommits = 0;
		let tracking = false;
		const origExec = DatabaseSync.prototype.exec;
		DatabaseSync.prototype.exec = function (sql: string): void {
			if (tracking && memberWork.getStore() === undefined && /^\s*COMMIT\b/iu.test(sql)) activeCommits += 1;
			return origExec.call(this, sql);
		};

		try {
			const creator = await fixture.open(0, {
				authorSequenceBlocksRollout: true,
				memberSequenceBlocksSupport: () => advertised,
			});
			const writer = await asMember(() => fixture.open(1));
			linkSuccessorProtocol(creator, writer);
			const creatorPeerId = required(fixture.roster[0]).peerId;

			// Epoch 0: rule is OFF -> normal move commits BEFORE sending (save-then-send!).
			activeCommits = 0;
			tracking = true;
			await creator.room.issue(placeBlock("ep0", 0));
			tracking = false;
			expect(activeCommits).toBeGreaterThanOrEqual(3);

			// Case A: Writer has NOT advertised support (simulating an old build!).
			// Seal Epoch 0 -> cut MUST NOT activate authorSequenceBlocks!
			const seal0 = await creator.room.sealEpoch();
			expect((seal0 as { ok?: boolean }).ok, JSON.stringify(seal0)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			const offer1 = await creator.room.exportCreatorSuccessor();
			const cut0 = decodeCanonical(offer1.exactCanonicalCutValueBytes) as Record<string, unknown>;
			expect(Object.hasOwn(cut0, "authorSequenceBlocks")).toBe(false);
			await asMember(() => writer.room.installCreatorSuccessor({ offer: offer1, peers: [creatorPeerId] }));

			// Epoch 1 still stays save-then-send because old member was present at boundary!
			activeCommits = 0;
			tracking = true;
			await creator.room.issue(placeBlock("ep1-old-member", 0));
			tracking = false;
			expect(activeCommits).toBeGreaterThanOrEqual(3);

			// Case B: Now ALL current members advertise authorSequenceBlocks support!
			advertised.add(required(fixture.identities[1]).author);
			// Mid-epoch 1 STILL stays save-then-send (never switches before an epoch boundary!).
			activeCommits = 0;
			tracking = true;
			await creator.room.issue(placeBlock("ep1-still-before-boundary", 1));
			tracking = false;
			expect(activeCommits).toBeGreaterThanOrEqual(3);

			// Seal Epoch 1 -> Epoch 2 boundary: cut activates `authorSequenceBlocks: 1`!
			const seal1 = await creator.room.sealEpoch();
			expect((seal1 as { ok?: boolean }).ok, JSON.stringify(seal1)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			const offer2 = await creator.room.exportCreatorSuccessor();
			const cut1 = decodeCanonical(offer2.exactCanonicalCutValueBytes) as Record<string, unknown>;
			expect(cut1.authorSequenceBlocks).toBe(1);

			// Case C: Old reader (accepting ONLY registry-v1.json cutValue keys) fails closed on cut1!
			const registeredCutFields = new Set(
				(registryJson.kinds.cutValue.fields as ReadonlyArray<{ name: string }>).map((f) => f.name)
			);
			const oldReaderAcceptsCut = (cutRecord: Record<string, unknown>): boolean =>
				Reflect.ownKeys(cutRecord).every((key) => typeof key === "string" && registeredCutFields.has(key));
			expect(oldReaderAcceptsCut(cut0)).toBe(true);
			expect(oldReaderAcceptsCut(cut1)).toBe(false);

			// New Writer installs Epoch 2 successor cleanly -> activates write-behind on Epoch 2!
			await asMember(() => writer.room.installCreatorSuccessor({ offer: offer2, peers: [creatorPeerId] }));

			// Issue 6 normal moves on Creator in Epoch 2: move 0 reserves block, moves 1..5 make ZERO pre-send commits!
			// The save timer does not expire within the window: a COMMIT during a move is the move's own.
			const saveTimer = controlSaveTimer("scheduleWriteBehindFlush");
			const ep2Commits: number[] = [];
			for (let i = 0; i < 6; i += 1) {
				activeCommits = 0;
				tracking = true;
				await creator.room.issue(placeBlock("ep2-active", i));
				tracking = false;
				ep2Commits.push(activeCommits);
			}
			saveTimer.release();
			expect(ep2Commits.slice(1)).toEqual([0, 0, 0, 0, 0]);

			// Monotonicity check: Epoch 2 -> Epoch 3 cut keeps `authorSequenceBlocks: 1` even if advertisement map clears!
			advertised.clear();
			const seal2 = await creator.room.sealEpoch();
			expect((seal2 as { ok?: boolean }).ok, JSON.stringify(seal2)).toBe(true);
			await creator.room.adoptCreatorSuccessor();
			const offer3 = await creator.room.exportCreatorSuccessor();
			const cut2 = decodeCanonical(offer3.exactCanonicalCutValueBytes) as Record<string, unknown>;
			expect(cut2.authorSequenceBlocks).toBe(1);
		} finally {
			tracking = false;
			DatabaseSync.prototype.exec = origExec;
		}
	}, 120_000);
});
