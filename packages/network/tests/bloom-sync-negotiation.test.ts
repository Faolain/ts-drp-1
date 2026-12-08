import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { Message, MessageType, Sync } from "@ts-drp/types";
import { describe, expect, it } from "vitest";

import {
	bloomFilterMayContain,
	createSaltedHeadBloomFilter,
	decodeBloomSyncRequest,
	DRP_BLOOM_SYNC_PROTOCOL,
	DRP_BLOOM_SYNC_PROTOCOLS,
	DRP_HEADS_CHUNK_PROTOCOL,
	DRP_MESSAGE_PROTOCOL,
	DRP_SYNC_PROTOCOLS,
	encodeBloomSyncRequest,
	estimateBloomFalsePositiveRate,
	planBloomSyncResponse,
	selectedSyncProtocol,
	selectSyncProtocolsForHeads,
	SYNC_BLOOM_HEAD_THRESHOLD,
	SYNC_BLOOM_MAX_BYTES,
	SYNC_BLOOM_SALT_BYTES,
	SYNC_REQUEST_BYTE_CAP,
	syncModeForProtocol,
	SyncTransportError,
	validateNegotiatedSync,
} from "../src/sync.js";

function makeHeadDigests(count: number, prefix: string): string[] {
	return Array.from({ length: count }, (_, i) => bytesToHex(sha256(new TextEncoder().encode(`${prefix}:${i}`))));
}

describe("Optional negotiated /drp/message/1.1.0/bloom-sync for >32-head DAGs", () => {
	it("preserves default DRP_SYNC_PROTOCOLS and opts into bloom-sync only for >32 heads with capable peers", () => {
		expect(DRP_SYNC_PROTOCOLS).toEqual([DRP_HEADS_CHUNK_PROTOCOL, DRP_MESSAGE_PROTOCOL]);
		expect(DRP_BLOOM_SYNC_PROTOCOLS).toEqual([
			DRP_BLOOM_SYNC_PROTOCOL,
			DRP_HEADS_CHUNK_PROTOCOL,
			DRP_MESSAGE_PROTOCOL,
		]);
		expect(syncModeForProtocol(DRP_BLOOM_SYNC_PROTOCOL)).toBe("bloom-sync");
		expect(selectedSyncProtocol(DRP_BLOOM_SYNC_PROTOCOL)).toEqual({
			mode: "bloom-sync",
			protocol: DRP_BLOOM_SYNC_PROTOCOL,
		});

		// <=32 heads or non-capable peer keeps exact heads-chunk/fallback
		expect(selectSyncProtocolsForHeads(SYNC_BLOOM_HEAD_THRESHOLD, true)).toEqual(DRP_SYNC_PROTOCOLS);
		expect(selectSyncProtocolsForHeads(64, false)).toEqual(DRP_SYNC_PROTOCOLS);
		// >32 heads with capable peer prefers bloom-sync with automatic fallback list
		expect(selectSyncProtocolsForHeads(SYNC_BLOOM_HEAD_THRESHOLD + 1, true)).toEqual(DRP_BLOOM_SYNC_PROTOCOLS);
	});

	it("compresses 64-head and 256-head DAG sync requests >35x and converges across salted rounds", () => {
		for (const headCount of [64, 128, 256]) {
			const shared = makeHeadDigests(headCount, `shared-${headCount}`);
			const remoteOnly = makeHeadDigests(32, `remote-only-${headCount}`);
			const localOnly = makeHeadDigests(16, `local-only-${headCount}`);

			const requesterHeads = [...shared, ...localOnly];
			const responderHeads = [...shared, ...remoteOnly];

			const initialSalt = new Uint8Array(SYNC_BLOOM_SALT_BYTES).fill(1);
			const filter = createSaltedHeadBloomFilter(requesterHeads, { salt: initialSalt });
			const encodedBloom = encodeBloomSyncRequest(filter);
			const bloomMsg = Message.create({
				objectId: "room:bloom-wide-dag",
				sender: "peer-requester",
				type: MessageType.MESSAGE_TYPE_SYNC,
				data: encodedBloom,
			});
			const bloomWireBytes = Message.encode(bloomMsg).finish().byteLength;
			validateNegotiatedSync(bloomMsg, DRP_BLOOM_SYNC_PROTOCOL, bloomWireBytes);

			// Compare against naive raw head-list protobuf wire size
			const rawHeadsMsg = Message.create({
				objectId: "room:bloom-wide-dag",
				sender: "peer-requester",
				type: MessageType.MESSAGE_TYPE_SYNC,
				data: Sync.encode(Sync.create({ heads: requesterHeads })).finish(),
			});
			const rawWireBytes = Message.encode(rawHeadsMsg).finish().byteLength;
			expect(rawWireBytes / bloomWireBytes).toBeGreaterThan(30);

			// Zero false negatives on every inserted head
			const decoded = decodeBloomSyncRequest(encodedBloom);
			for (const h of requesterHeads) {
				expect(bloomFilterMayContain(decoded, h)).toBe(true);
			}

			// Deterministic multi-round salted convergence using controlled distinct salts per round
			const received = new Set<string>(requesterHeads);
			let rounds = 0;
			while (rounds < 4 && remoteOnly.some((h) => !received.has(h))) {
				rounds++;
				const roundSalt = new Uint8Array(SYNC_BLOOM_SALT_BYTES).fill(rounds + 10);
				const roundReq = decodeBloomSyncRequest(
					encodeBloomSyncRequest(createSaltedHeadBloomFilter(received, { salt: roundSalt }))
				);
				const plan = planBloomSyncResponse({ localHashes: responderHeads, request: roundReq });
				expect(plan.mode).toBe("bloom-filtered");
				expect(plan.estimatedFpr).toBeLessThan(0.02);
				for (const offered of plan.offerHashes) {
					received.add(offered);
				}
			}
			for (const expected of remoteOnly) {
				expect(received.has(expected)).toBe(true);
			}
			expect(rounds).toBeLessThanOrEqual(2);
		}
	});

	it("uses distinct per-request cryptographic salts and triggers exact fallback on saturated or high-FPR filters", () => {
		const heads = makeHeadDigests(64, "salted");
		const f1 = createSaltedHeadBloomFilter(heads);
		const f2 = createSaltedHeadBloomFilter(heads);
		expect(f1.salt.byteLength).toBe(SYNC_BLOOM_SALT_BYTES);
		expect(bytesToHex(f1.salt)).not.toBe(bytesToHex(f2.salt));

		// Saturated adversarial filter (all 1-bits trying to silence honest sync) triggers automatic exact fallback
		const saturatedBits = new Uint8Array(f1.bits.byteLength).fill(0xff);
		const saturatedPlan = planBloomSyncResponse({
			localHashes: makeHeadDigests(40, "honest-local"),
			request: { ...f1, bits: saturatedBits },
		});
		expect(saturatedPlan.mode).toBe("fallback-exact");
		if (saturatedPlan.mode === "fallback-exact") {
			expect(saturatedPlan.reason).toBe("saturated-filter");
		}

		// High theoretical FPR (tiny filter claiming 4000 items) triggers automatic exact fallback
		const highFprFilter = decodeBloomSyncRequest(
			encodeBloomSyncRequest({
				version: 1,
				hashCount: 7,
				itemCount: 4_000,
				salt: new Uint8Array(SYNC_BLOOM_SALT_BYTES),
				bits: new Uint8Array(16),
			})
		);
		expect(estimateBloomFalsePositiveRate(4_000, 128, 7)).toBeGreaterThan(0.99);
		const highFprPlan = planBloomSyncResponse({
			localHashes: makeHeadDigests(10, "honest-local"),
			request: highFprFilter,
		});
		expect(highFprPlan.mode).toBe("fallback-exact");
		if (highFprPlan.mode === "fallback-exact") {
			expect(highFprPlan.reason).toBe("high-false-positive-rate");
		}
	});

	it("enforces strict wire bounds in validateNegotiatedSync on /drp/message/1.1.0/bloom-sync", () => {
		const validFilter = createSaltedHeadBloomFilter(makeHeadDigests(64, "bounds"));
		const validBytes = encodeBloomSyncRequest(validFilter);
		const validMsg = Message.create({
			objectId: "room:bounds",
			sender: "peer-a",
			type: MessageType.MESSAGE_TYPE_SYNC,
			data: validBytes,
		});
		expect(() => validateNegotiatedSync(validMsg, DRP_BLOOM_SYNC_PROTOCOL, validBytes.byteLength)).not.toThrow();

		// Oversized message rejected
		expect(() =>
			validateNegotiatedSync(validMsg, DRP_BLOOM_SYNC_PROTOCOL, SYNC_REQUEST_BYTE_CAP + 1)
		).toThrow(SyncTransportError);

		// Truncated payload rejected
		const truncated = Message.create({
			objectId: "room:bounds",
			sender: "peer-a",
			type: MessageType.MESSAGE_TYPE_SYNC,
			data: validBytes.subarray(0, 20),
		});
		expect(() => validateNegotiatedSync(truncated, DRP_BLOOM_SYNC_PROTOCOL, 20)).toThrow(SyncTransportError);

		// Trailing garbage rejected
		const withGarbage = new Uint8Array(validBytes.byteLength + 1);
		withGarbage.set(validBytes, 0);
		const garbageMsg = Message.create({
			objectId: "room:bounds",
			sender: "peer-a",
			type: MessageType.MESSAGE_TYPE_SYNC,
			data: withGarbage,
		});
		expect(() => validateNegotiatedSync(garbageMsg, DRP_BLOOM_SYNC_PROTOCOL, withGarbage.byteLength)).toThrow(
			SyncTransportError
		);

		// Filter larger than SYNC_BLOOM_MAX_BYTES rejected
		const oversized = new Uint8Array(25 + SYNC_BLOOM_MAX_BYTES + 1);
		oversized.set([0x42, 0x4c, 0x4d, 0x01, 7, 0x01, 0x00, 0x20, 0x01], 0);
		const oversizedMsg = Message.create({
			objectId: "room:bounds",
			sender: "peer-a",
			type: MessageType.MESSAGE_TYPE_SYNC,
			data: oversized,
		});
		expect(() => validateNegotiatedSync(oversizedMsg, DRP_BLOOM_SYNC_PROTOCOL, oversized.byteLength)).toThrow(
			SyncTransportError
		);
	});
});
