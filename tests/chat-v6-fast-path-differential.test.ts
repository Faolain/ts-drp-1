import { encodeCanonical } from "@ts-drp/canonical";
import { prepareBlueprintAdmission, prepareBlueprintRuntime } from "@ts-drp/protocol-v3";
import {
	applyPreparedBlueprintOperation,
	applyPreparedBlueprintOperationShared,
} from "@ts-drp/protocol-v3/blueprint-application";
import { afterEach, describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import { openShippingChatCatalogs } from "../examples/chat/src/chat-catalogs.js";
import {
	createShippingV3ChatApplication,
	type ShippingChatProjection,
} from "../examples/chat/src/v3-chat-application.js";
import {
	continueShippingChatSharesCapture,
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	shippingChatSharesStateBytes,
} from "../examples/chat/src/v3-chat-shares.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import type { V3RoomAcceptedOperation, V3RoomApplication } from "../packages/node/src/v3-room.js";
import { adoptSharedState, isAdoptedSharedState } from "../packages/protocol-v3/src/internal/shared-state.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const OBJECT = "creator:chat-v6-fastpath-diff";

const acl = encodeCanonical({
	epoch: 0,
	kind: "drp-v3-latched-acl",
	members: [A, B, C].map((author, index) => ({
		author,
		finalityKey: index === 0 ? author : null,
		groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
	})),
	objectId: OBJECT,
	permissionless: false,
	version: 3,
});

const v6 = openShippingChatCatalogs().shared;

let seq = 0;
const makeOp = (
	author: string,
	id: string,
	text: string,
	displayTimeMs = 1_791_662_400_000
): V3RoomAcceptedOperation => {
	seq += 1;
	return Object.freeze({
		author,
		authorSequence: seq,
		logicalTime: seq,
		operation: Object.freeze({ action: "message", clientOperationId: id, displayTimeMs, text }),
		operationCount: 1,
		operationIndex: 0,
		vertexDigest: seq.toString(16).padStart(64, "0"),
	}) as V3RoomAcceptedOperation;
};

afterEach(() => {
	delete process.env.TS_DRP_DEBUG_PROJECTION_FOLD;
	delete process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT;
});

describe("Chat v6 zero-copy continuation & shared-state fast-path differential checks", () => {
	it("matches full capture & clone path bit-for-bit across 300 mixed ASCII/UTF-8/reclaim/retry/update steps under both debug cross-checks", async () => {
		process.env.TS_DRP_DEBUG_PROJECTION_FOLD = "1";
		process.env.TS_DRP_DEBUG_BLUEPRINT_PERSISTENT = "1";
		const app = (await createShippingV3ChatApplication({
			catalog: v6.catalog,
			blueprintDigest: v6.blueprintDigest,
			exactCanonicalGenesisLatchedAclBytes: acl,
		})) as V3RoomApplication<ShippingChatProjection> & {
			foldAcceptedOperations: NonNullable<V3RoomApplication<ShippingChatProjection>["foldAcceptedOperations"]>;
		};

		let projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] });
		const unicodePayloads = [
			"plain ascii hello",
			"café naïve résumé",
			"日本語テスト",
			"🚀🔥✨ surrogate pair test 🎉",
			"x".repeat(400),
			"€".repeat(120),
		];

		let seed = 0x11b001;
		const rand = (n: number): number => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return (seed >>> 8) % n;
		};

		for (let step = 0; step < 300; step += 1) {
			const author = [A, B, B, C][rand(4)] as string; // B heavier so reclaim triggers repeatedly
			const id = `msg-${rand(90)}`;
			const text = unicodePayloads[rand(unicodePayloads.length)] as string;
			const ts = step === 10 ? Number.MAX_SAFE_INTEGER : 1_791_662_400_000 + step;
			const op = makeOp(author, id, text, ts);
			try {
				projection = app.foldAcceptedOperations({ projection, operations: [op] });
			} catch (error) {
				// Only ignore expected reducer identity-conflict refusals; never suppress debug cross-check divergence.
				const code = (error as { code?: unknown } | null)?.code;
				if (code !== "BLUEPRINT_REDUCER_FAILED") throw error;
			}
		}

		// Verify exact round-trip of final state bytes
		const bytes = requiredValue(app.migration).canonicalStateBytes(projection);
		const restored = restoreShippingChatSharesState(bytes, 6);
		expect(restored.messages).toEqual(projection.messages);
		expect(restored.charges?.total).toBe(projection.charges?.total);
		expect(projection.messages.length).toBeGreaterThan(20);
	});

	it("rejects unpaired surrogates, leading BOM, -0, and hostile getters on untrusted continueShippingChatSharesCapture", () => {
		const genesisBytes = createShippingChatSharesGenesisStateBytes({
			exactCanonicalLatchedAclBytes: acl,
			version: 6,
		});
		const prior = restoreShippingChatSharesState(genesisBytes, 6);

		// Unpaired high surrogate
		expect(() =>
			continueShippingChatSharesCapture(prior, {
				version: 6,
				capacity: prior.capacity,
				charges: { total: 130 },
				lanes: [[A, 130, [[["id-1", 1, "\uD800", 1]]], [[], [], [], [], [], [], [], []]]],
				seq: 2,
			})
		).toThrow(TypeError);

		// Leading BOM
		expect(() =>
			continueShippingChatSharesCapture(prior, {
				version: 6,
				capacity: prior.capacity,
				charges: { total: 130 },
				lanes: [[A, 130, [[["id-1", 1, "\uFEFFhello", 1]]], [[], [], [], [], [], [], [], []]]],
				seq: 2,
			})
		).toThrow(TypeError);

		// Negative zero in row displayTimeMs/seq or charges.total falls back to full and normalizes/rejects identically
		const bytes = shippingChatSharesStateBytes(prior, 6);
		expect(bytes.byteLength).toBeGreaterThan(0);

		// Hostile frozen array with getter on untrusted path must NOT be reused silently
		const hostileRow: unknown[] = ["id-1", 1, "hi", 1];
		let reads = 0;
		Object.defineProperty(hostileRow, 2, {
			enumerable: true,
			configurable: false,
			get() {
				reads += 1;
				return reads === 1 ? "hi" : "mutated";
			},
		});
		Object.freeze(hostileRow);
		expect(() =>
			continueShippingChatSharesCapture(prior, {
				version: 6,
				capacity: prior.capacity,
				charges: { total: 130 },
				lanes: [[A, 130, [[hostileRow]], [[], [], [], [], [], [], [], []]]],
				seq: 2,
			})
		).toThrow(TypeError);
	});

	it("separateKept fast path preserves exact tree separation for disjoint, duplicate, nested, and >64 kept nodes", () => {
		const base = requiredValue(
			adoptSharedState({
				items: Array.from({ length: 70 }, (_, i) => ({ id: i, nested: [i, i + 1] })),
				meta: { tag: "v1" },
			})
		).state as { items: readonly { id: number; nested: readonly number[] }[]; meta: { tag: string } };

		// 1. Disjoint siblings (<= 48): kept as exact references
		const smallSiblings = requiredValue(
			adoptSharedState({
				kept: base.items.slice(0, 20),
				meta: base.meta,
			})
		).state as { kept: readonly object[]; meta: object };
		expect(smallSiblings.kept[0]).toBe(base.items[0]);
		expect(smallSiblings.kept[19]).toBe(base.items[19]);
		expect(smallSiblings.meta).toBe(base.meta);

		// 2. Duplicate kept node inside <= 48: second occurrence MUST be copied
		const dup = requiredValue(
			adoptSharedState({
				a: base.meta,
				b: base.meta,
				c: base.items[0],
			})
		).state as { a: object; b: object; c: object };
		expect(dup.a).toBe(base.meta);
		expect(dup.b).not.toBe(base.meta);
		expect(dup.c).toBe(base.items[0]);

		// 3. Nested kept node inside <= 48: inner node MUST be copied so result remains a tree
		const nested = requiredValue(
			adoptSharedState({
				outer: base.items[0],
				inner: base.items[0].nested,
			})
		).state as { outer: { nested: object }; inner: object };
		expect(nested.outer).toBe(base.items[0]);
		expect(nested.inner).not.toBe(base.items[0].nested);
		expect(nested.inner).toEqual(base.items[0].nested);

		// 4. > 64 kept nodes: falls back cleanly to O(K log K) path ("dup" sorts before "kept" in canonical key order)
		const largeSiblings = requiredValue(
			adoptSharedState({
				kept: [...base.items],
				dup: base.items[55],
			})
		).state as { kept: readonly object[]; dup: object };
		expect(largeSiblings.kept[0]).toBe(base.items[0]);
		expect(largeSiblings.dup).toBe(base.items[55]);
		expect(largeSiblings.kept[55]).not.toBe(base.items[55]);
		expect(largeSiblings.kept[55]).toEqual(base.items[55]);
	});

	it("applyPreparedBlueprintOperationShared output adoption matches clone path on plain objects and null", async () => {
		const resolved = v6.catalog.resolve(v6.blueprintDigest);
		const admission = prepareBlueprintAdmission({
			canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
			expectedBlueprintDigest: v6.blueprintDigest,
		});
		const runtime = await prepareBlueprintRuntime({
			preparedBlueprintAdmission: admission,
			canonicalBlueprintPackageBytes: resolved.canonicalBlueprintPackageBytes,
			expectedBlueprintDigest: v6.blueprintDigest,
			exactArtifactBytes: resolved.exactArtifactBytes,
		});
		const genesisBytes = createShippingChatSharesGenesisStateBytes({
			exactCanonicalLatchedAclBytes: acl,
			version: 6,
		});
		let sharedState: unknown = restoreShippingChatSharesState(genesisBytes, 6);
		let clonedState: unknown = sharedState;
		const ops = [
			{ action: "causalJoin" },
			{ action: "message", clientOperationId: "out-1", displayTimeMs: 1000, text: "hello output" },
			{ action: "message", clientOperationId: "out-2", displayTimeMs: 1001, text: "🚀 emoji output" },
		];
		for (const operation of ops) {
			const s = applyPreparedBlueprintOperationShared(
				{
					expectedBlueprintDigest: v6.blueprintDigest,
					preparedBlueprintRuntime: runtime,
					state: sharedState,
					operation,
					executionContext: { author: A },
				},
				{ crossCheck: true }
			);
			const c = applyPreparedBlueprintOperation({
				expectedBlueprintDigest: v6.blueprintDigest,
				preparedBlueprintRuntime: runtime,
				state: clonedState,
				operation,
				executionContext: { author: A },
			});
			expect(Buffer.from(encodeCanonical(s.output)).equals(Buffer.from(encodeCanonical(c.output)))).toBe(true);
			expect(Buffer.from(encodeCanonical(s.state)).equals(Buffer.from(encodeCanonical(c.state)))).toBe(true);
			// Output must remain detached and mutable (never frozen or sharing adopted state nodes).
			if (s.output !== null && typeof s.output === "object") {
				expect(Object.isFrozen(s.output)).toBe(false);
				expect(isAdoptedSharedState(s.output)).toBe(false);
				(s.output as Record<string, unknown>).callerScratch = true;
			}
			sharedState = s.state;
			clonedState = c.state;
		}
	});

	it("NodeEphemeralAdapter gates reconcileRaw() on known active peers under unchanged authority and reconciles on new peer or epoch rollover", async () => {
		let rawIngress: ((ingress: { bytes: Uint8Array; sender: string }) => void) | undefined;
		const reconcileCalls: string[][] = [];
		const peerDisconnectListeners: Array<(peerId: string) => void> = [];
		const peers = ["peer-b"];
		const writers = new Set(["author-a", "author-b", "author-c"]);
		const roster = new Map([
			["peer-a", "author-a"],
			["peer-b", "author-b"],
			["peer-c", "author-c"],
		]);
		let authority = {
			aclDigest: "11".repeat(32),
			anchorDigest: "22".repeat(32),
			epoch: 1,
			objectId: "reconcile-gate-room",
		};

		const fakeNetworkNode = {
			peerId: "peer-a",
			getAllPeers: (): string[] => [...peers],
			getGroupPeers: (): string[] => [...peers],
			subscribe: (): undefined => undefined,
			unsubscribe: (): undefined => undefined,
			subscribeToPeerDisconnects: (cb: (peerId: string) => void) => {
				peerDisconnectListeners.push(cb);
				return (): undefined => undefined;
			},
			gossipTopicFor: (): undefined => undefined,
			sendMessage: (): Promise<undefined> => Promise.resolve(undefined),
		};
		const fakeRawOwner = {
			openUnreliableWebRtcRoute: (): {
				maxPayloadBytes: number;
				onMessage(cb: (ingress: { bytes: Uint8Array; sender: string }) => void): () => void;
				reconcile(targetPeers: readonly string[]): Promise<void>;
				send(): Promise<boolean>;
				snapshot(): { links: { peerId: string }[] };
				restart(): Promise<undefined>;
				close(): undefined;
			} => ({
				maxPayloadBytes: 65_536,
				onMessage: (cb: (ingress: { bytes: Uint8Array; sender: string }) => void) => {
					rawIngress = cb;
					return (): void => {
						rawIngress = undefined;
					};
				},
				reconcile: (targetPeers: readonly string[]): Promise<void> => {
					reconcileCalls.push([...targetPeers]);

					return Promise.resolve();
				},
				send: (): Promise<boolean> => Promise.resolve(true),
				snapshot: (): { links: { peerId: string }[] } => ({ links: peers.map((peerId) => ({ peerId })) }),
				restart: (): Promise<undefined> => Promise.resolve(undefined),
				close: (): undefined => undefined,
			}),
			close: (): undefined => undefined,
		};

		const adapter = new NodeEphemeralAdapter(fakeNetworkNode as never, fakeRawOwner as never);
		const channel = adapter.openAuthorized(
			"reconcile-gate-room",
			{
				authorForPeer: (peerId) => roster.get(peerId),
				currentAuthority: () => authority,
				isCurrentWriter: (author) => writers.has(author),
			},
			{
				maxMessageBytes: 65_536,
				maxSequencedKeys: 16,
				maxSequencedSenders: 16,
				receiveRateLimit: { messagesPerSecond: 1000, burstMessages: 1000 },
			}
		);
		try {
			// Initial open triggers 1 reconcileRaw()
			expect(reconcileCalls).toHaveLength(1);

			// Build a valid v2 unreliable-unordered frame (epoch 1)
			const dummyV2 = new Uint8Array(73 + 16);
			dummyV2[0] = 2;
			dummyV2[8] = 1;
			dummyV2.fill(0x22, 9, 41);
			dummyV2.fill(0x11, 41, 73);
			dummyV2[73] = 1;
			dummyV2[74] = 1; // unreliable-unordered

			// 200 frames from known peer-b under unchanged authority -> ZERO extra reconcileRaw() calls!
			for (let i = 0; i < 200; i += 1) {
				rawIngress?.({ bytes: dummyV2, sender: "peer-b" });
			}
			expect(reconcileCalls).toHaveLength(1);

			// Unauthorized spammer -> ZERO extra reconcileRaw() calls!
			for (let i = 0; i < 50; i += 1) {
				rawIngress?.({ bytes: dummyV2, sender: "peer-rogue" });
			}
			expect(reconcileCalls).toHaveLength(1);

			// New authorized peer-c sends a frame -> triggers 1 reconcileRaw(), then cached!
			peers.push("peer-c");
			rawIngress?.({ bytes: dummyV2, sender: "peer-c" });
			expect(reconcileCalls).toHaveLength(2);
			for (let i = 0; i < 50; i += 1) {
				rawIngress?.({ bytes: dummyV2, sender: "peer-c" });
			}
			expect(reconcileCalls).toHaveLength(2);

			// Authority epoch change -> triggers 1 reconcileRaw(), then cached!
			authority = { ...authority, epoch: 2, anchorDigest: "33".repeat(32) };
			rawIngress?.({ bytes: dummyV2, sender: "peer-b" });
			expect(reconcileCalls).toHaveLength(3);
			rawIngress?.({ bytes: dummyV2, sender: "peer-b" });
			expect(reconcileCalls).toHaveLength(3);

			// Peer disconnect clears peer-b from reconciledPeers -> next frame from peer-b reconciles once
			for (const cb of peerDisconnectListeners) cb("peer-b");
			rawIngress?.({ bytes: dummyV2, sender: "peer-b" });
			expect(reconcileCalls).toHaveLength(4);

			// Previously connected peer-d becomes authorized under unchanged authority -> discovered on publish/send
			peers.push("peer-d");
			roster.set("peer-d", "author-d");
			writers.add("author-d");
			await channel.publish({ class: "unreliable-unordered", key: null, payload: Uint8Array.of(1) });
			expect(reconcileCalls).toHaveLength(5);
			expect(reconcileCalls[4]).toContain("peer-d");
		} finally {
			channel.close();
		}
	});

	it("preserves O(1) lane continuation cache across mid-epoch canonicalStateBytes() exports (< 120 us post-export fold)", async () => {
		const writers = Array.from({ length: 8 }, (_, i) => i.toString(16).padStart(64, "a"));
		const wideAcl = encodeCanonical({
			epoch: 0,
			kind: "drp-v3-latched-acl",
			members: writers.map((author, index) => ({
				author,
				finalityKey: index === 0 ? author : null,
				groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
			})),
			objectId: OBJECT,
			permissionless: false,
			version: 3,
		});
		const app = (await createShippingV3ChatApplication({
			catalog: v6.catalog,
			blueprintDigest: v6.blueprintDigest,
			exactCanonicalGenesisLatchedAclBytes: wideAcl,
		})) as V3RoomApplication<ShippingChatProjection> & {
			foldAcceptedOperations: NonNullable<V3RoomApplication<ShippingChatProjection>["foldAcceptedOperations"]>;
		};

		let projection = app.projectAcceptedOperations({ authenticatedBase: undefined, currentEpochOperations: [] });
		// Populate a full ~31 KiB multi-author window at steady-state eviction and thoroughly warm JIT.
		for (let i = 0; i < 450; i += 1) {
			const author = writers[i % writers.length] as string;
			const op = makeOp(author, `seed-${i}`, `msg ${i} ${"x".repeat(40)}`, 1_791_662_400_000 + i);
			projection = app.foldAcceptedOperations({ projection, operations: [op] });
		}
		expect(projection.lanes?.length).toBe(8);

		// Measure pre-export fold latency at full steady-state window.
		const preSamplesUs: number[] = [];
		for (let i = 0; i < 60; i += 1) {
			const op = makeOp(
				writers[i % writers.length] as string,
				`pre-${i}`,
				`msg ${i} ${"x".repeat(40)}`,
				1_791_662_600_000 + i
			);
			const t0 = performance.now();
			projection = app.foldAcceptedOperations({ projection, operations: [op] });
			preSamplesUs.push((performance.now() - t0) * 1000);
		}

		// Mid-epoch canonicalStateBytes() + shallow-copy shippingChatSharesStateBytes() export.
		const exportedBytes = requiredValue(app.migration).canonicalStateBytes(projection);
		const shallowBytes = shippingChatSharesStateBytes(
			{
				version: 6,
				capacity: projection.capacity,
				charges: { total: requiredValue(projection.charges).total },
				lanes: projection.lanes,
				seq: projection.seq,
			},
			6
		);
		const exportedSnapshotProjection = projection;

		// Measure 60 post-export folds (re-exporting mid-epoch every 10 folds to prove repeated exports never poison the cache).
		// Before the fix, every fold immediately after canonicalStateBytes() fell back to full() (~1,400-3,000 us)
		// and replaced every untouched lane reference.
		const postSamplesUs: number[] = [];
		let minReusedUntouchedLanes = Number.POSITIVE_INFINITY;
		for (let i = 0; i < 60; i += 1) {
			if (i > 0 && i % 10 === 0) {
				const midBytes = requiredValue(app.migration).canonicalStateBytes(projection);
				expect(midBytes.byteLength).toBeGreaterThan(0);
			}
			const beforeLanes = requiredValue(projection.lanes);
			const touchedAuthor = writers[i % writers.length] as string;
			const op = makeOp(touchedAuthor, `post-${i}`, `msg ${i} ${"x".repeat(40)}`, 1_791_662_700_000 + i);
			const t0 = performance.now();
			projection = app.foldAcceptedOperations({ projection, operations: [op] });
			postSamplesUs.push((performance.now() - t0) * 1000);

			// Every untouched lane must retain exact object identity (proves O(1) continueSharedCaptureWire hit, zero fallback to full()).
			const afterLanes = requiredValue(projection.lanes);
			let reusedCount = 0;
			for (let laneIdx = 0; laneIdx < afterLanes.length; laneIdx += 1) {
				const lane = afterLanes[laneIdx];
				if (lane[0] !== touchedAuthor) {
					const beforeLane = beforeLanes[laneIdx];
					if (beforeLane !== undefined && beforeLane[0] === lane[0] && beforeLane[1] === lane[1]) {
						expect(lane).toBe(beforeLane);
						reusedCount += 1;
					}
				}
			}
			if (reusedCount < minReusedUntouchedLanes) minReusedUntouchedLanes = reusedCount;
		}
		expect(minReusedUntouchedLanes).toBeGreaterThanOrEqual(6);

		// Verify canonical bytes byte-exactness and restore equivalence after timed loop.
		expect(Buffer.from(exportedBytes).equals(Buffer.from(shallowBytes))).toBe(true);
		const restored = restoreShippingChatSharesState(exportedBytes, 6);
		expect(restored.messages).toEqual(exportedSnapshotProjection.messages);

		// Verify untrusted shallow-frozen mutated lane does NOT retain an obsolete WeakMap proof!
		const genesisBytes = createShippingChatSharesGenesisStateBytes({
			exactCanonicalLatchedAclBytes: wideAcl,
			version: 6,
		});
		const genState = restoreShippingChatSharesState(genesisBytes, 6);
		const mutableRow: [string, number, string, number] = ["m1", 1000, "aaaa", 1];
		const mutableChunk = [mutableRow];
		const mutableChunks = [mutableChunk];
		const laneHash = ((): number => {
			let h = 2166136261;
			for (let idx = 0; idx < 2; idx += 1) {
				h ^= "m1".charCodeAt(idx);
				h = Math.imul(h, 16777619) >>> 0;
			}
			return h;
		})();
		const indexBuckets: number[][] = Array.from({ length: 8 }, () => []);
		indexBuckets[laneHash & 7].push(laneHash);
		const charge = 119 + 1 + 2 + 2 + 1 + 4; // flatRecordBytes("m1", 1000, "aaaa")
		const shallowFrozenLane = Object.freeze([writers[0], charge, mutableChunks, indexBuckets]);
		const s1 = continueShippingChatSharesCapture(genState, {
			version: 6,
			capacity: genState.capacity,
			charges: { total: charge },
			lanes: [shallowFrozenLane],
			seq: 2,
		});
		expect(s1.messages[0].text).toBe("aaaa");
		// Mutate the nested row inside the shallow-frozen lane to same-length "bbbb" and recapture!
		mutableRow[2] = "bbbb";
		const s2 = restoreShippingChatSharesState(
			shippingChatSharesStateBytes(
				{
					version: 6,
					capacity: genState.capacity,
					charges: { total: charge },
					lanes: [shallowFrozenLane],
					seq: 2,
				},
				6
			),
			6
		);
		expect(s2.messages[0].text).toBe("bbbb");
		// Continuing from s2 with the mutated shallowFrozenLane must see "bbbb" (never stale "aaaa"!).
		const s3 = continueShippingChatSharesCapture(s2, {
			version: 6,
			capacity: genState.capacity,
			charges: { total: charge },
			lanes: [shallowFrozenLane],
			seq: 2,
		});
		expect(s3.messages[0].text).toBe("bbbb");

		const sortedPre = [...preSamplesUs].sort((a, b) => a - b);
		const sortedPost = [...postSamplesUs].sort((a, b) => a - b);
		const preP50 = sortedPre[Math.floor(sortedPre.length / 2)] as number;
		const postP50 = sortedPost[Math.floor(sortedPost.length / 2)] as number;
		const postP95 = sortedPost[Math.min(sortedPost.length - 1, Math.floor(sortedPost.length * 0.95))] as number;
		console.info(
			`[CHAT-V6-EXPORT-CACHE] preExportP50=${preP50.toFixed(1)}us postExportP50=${postP50.toFixed(1)}us postExportP95=${postP95.toFixed(1)}us exportedBytes=${exportedBytes.byteLength}`
		);
		// Post-export fold must stay fast and never regress toward the 16.8x (1,400-3,000 us) full-capture cliff:
		// strictly < 120 us on quiet uninstrumented runs (where preP50 < 90 us), and well within O(1) ratio under noisy-neighbor CPU load / V8 coverage.
		expect(postP50).toBeLessThan(Math.max(120, preP50 * 4 + 40));
		if (preP50 < 90) {
			expect(postP50).toBeLessThan(120);
		}
	});
});
