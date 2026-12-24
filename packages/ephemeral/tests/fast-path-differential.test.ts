import { describe, expect, it } from "vitest";

import {
	createEphemeralChannel,
	decodeEphemeralFrame,
	type DeliveredEphemeralFrame,
	encodeEphemeralFrame,
	type EphemeralFrame,
	type EphemeralIngress,
	type EphemeralTransportPort,
	type EphemeralTransportSendInput,
	inspectEphemeralDeliveryClass,
} from "../src/index.js";

function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i += 1) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

function referenceEncodeV1(frame: EphemeralFrame): Uint8Array {
	const code = frame.class === "unreliable-unordered" ? 1 : frame.class === "unreliable-sequenced" ? 2 : 3;
	const keyBytes = frame.key === null ? new Uint8Array(0) : new TextEncoder().encode(frame.key);
	const startBytes = code === 2 ? 8 : 0;
	const out = new Uint8Array(16 + startBytes + keyBytes.byteLength + frame.payload.byteLength);
	const view = new DataView(out.buffer);
	view.setUint8(0, 1);
	view.setUint8(1, code);
	view.setUint16(2, keyBytes.byteLength, false);
	view.setUint32(4, Math.floor(frame.sequence / 0x1_0000_0000), false);
	view.setUint32(8, frame.sequence >>> 0, false);
	view.setUint32(12, frame.payload.byteLength, false);
	if (code === 2) view.setBigUint64(16, BigInt(frame.start), false);
	out.set(keyBytes, 16 + startBytes);
	out.set(frame.payload, 16 + startBytes + keyBytes.byteLength);
	return out;
}

function referenceEncodeV2(inner: Uint8Array, epoch: number, anchorHex: string, aclHex: string): Uint8Array {
	const out = new Uint8Array(73 + inner.byteLength);
	const view = new DataView(out.buffer);
	view.setUint8(0, 2);
	view.setUint32(1, Math.floor(epoch / 0x1_0000_0000), false);
	view.setUint32(5, epoch >>> 0, false);
	out.set(hexToBytes(anchorHex), 9);
	out.set(hexToBytes(aclHex), 41);
	out.set(inner, 73);
	return out;
}

function referenceEncodeV3(
	inner: Uint8Array,
	epoch: number,
	anchorHex: string,
	aclHex: string,
	prevAnchorHex: string,
	prevAclHex: string
): Uint8Array {
	const out = new Uint8Array(137 + inner.byteLength);
	const view = new DataView(out.buffer);
	view.setUint8(0, 3);
	view.setUint32(1, Math.floor(epoch / 0x1_0000_0000), false);
	view.setUint32(5, epoch >>> 0, false);
	out.set(hexToBytes(anchorHex), 9);
	out.set(hexToBytes(aclHex), 41);
	out.set(hexToBytes(prevAnchorHex), 73);
	out.set(hexToBytes(prevAclHex), 105);
	out.set(inner, 137);
	return out;
}

describe("ephemeral zero-alloc CPU fast path differential verification", () => {
	it("preserves exact v1/v2/v3 wire bytes across ASCII, multi-byte UTF-8, max key length, and MAX_SAFE_INTEGER sequence", () => {
		const frames: EphemeralFrame[] = [
			{ class: "unreliable-unordered", key: null, payload: Uint8Array.of(1, 2, 3), sequence: 0, start: 0 },
			{ class: "reliable-unordered", key: null, payload: new Uint8Array(0), sequence: 0, start: 0 },
			{ class: "unreliable-sequenced", key: "pose", payload: Uint8Array.of(9, 8, 7, 6), sequence: 1, start: 1 },
			{
				class: "unreliable-sequenced",
				key: "a".repeat(128),
				payload: Uint8Array.of(42),
				sequence: 0x1_0000_0005,
				start: 0x1_9000_0000_0007,
			},
			{
				class: "unreliable-sequenced",
				key: "héllo-日本-🚀",
				payload: Uint8Array.of(0xde, 0xad, 0xbe, 0xef),
				sequence: Number.MAX_SAFE_INTEGER,
				start: Number.MAX_SAFE_INTEGER,
			},
		];
		const anchor = "aa".repeat(32);
		const acl = "bb".repeat(32);
		const prevAnchor = "cc".repeat(32);
		const prevAcl = "dd".repeat(32);

		for (const frame of frames) {
			const encoded = encodeEphemeralFrame(frame);
			const expected = referenceEncodeV1(frame);
			expect(encoded).toEqual(expected);
			expect(inspectEphemeralDeliveryClass(encoded)).toBe(frame.class);
			const decoded = decodeEphemeralFrame(encoded);
			expect(decoded).toEqual(frame);

			const v2 = referenceEncodeV2(encoded, 42, anchor, acl);
			expect(inspectEphemeralDeliveryClass(v2)).toBe(frame.class);

			const v3 = referenceEncodeV3(encoded, 42, anchor, acl, prevAnchor, prevAcl);
			expect(inspectEphemeralDeliveryClass(v3)).toBe(frame.class);
		}
	});

	it("inspectEphemeralDeliveryClass returns undefined for malformed headers without throwing", () => {
		const validSeq = encodeEphemeralFrame({
			class: "unreliable-sequenced",
			key: "pose",
			payload: Uint8Array.of(1, 2),
			sequence: 7,
			start: 3,
		});
		const cases: Uint8Array[] = [
			new Uint8Array(0),
			new Uint8Array(15),
			Uint8Array.of(99, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), // bad version
			Uint8Array.of(1, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), // bad class code
			validSeq.subarray(0, validSeq.byteLength - 1), // truncated payload
			Uint8Array.of(...validSeq, 0), // trailing byte
			Uint8Array.of(1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1), // sequenced with 0-len key
			Uint8Array.of(1, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x61), // sequenced with seq=0
			Uint8Array.of(1, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x61), // sequenced with start=0
			Uint8Array.of(1, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0x20, 0, 0, 0, 0, 0, 0, 0x61), // start > MAX_SAFE_INTEGER
			Uint8Array.of(1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0), // unordered with seq!=0
			Uint8Array.of(1, 3, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x61), // reliable with key!=0
			Uint8Array.of(1, 2, 0, 1, 0x00, 0x20, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x61), // seq > MAX_SAFE_INTEGER
			new Uint8Array(73 + 15).fill(2, 0, 1), // v2 truncated inner header
			new Uint8Array(137 + 15).fill(3, 0, 1), // v3 truncated inner header
		];
		for (const malformed of cases) {
			expect(inspectEphemeralDeliveryClass(malformed)).toBeUndefined();
		}
		// Non-Uint8Array defensive check
		expect(inspectEphemeralDeliveryClass(null as unknown as Uint8Array)).toBeUndefined();
	});

	it("rejects leading BOM and invalid UTF-8 keys identically on decode", () => {
		const bomBytes = new TextEncoder().encode("\uFEFFkey");
		const bomFrame = new Uint8Array(24 + bomBytes.byteLength);
		const view = new DataView(bomFrame.buffer);
		view.setUint8(0, 1);
		view.setUint8(1, 2);
		view.setUint16(2, bomBytes.byteLength, false);
		view.setUint32(8, 1, false);
		view.setBigUint64(16, 1n, false);
		bomFrame.set(bomBytes, 24);
		expect(inspectEphemeralDeliveryClass(bomFrame)).toBeUndefined();
		expect(() => decodeEphemeralFrame(bomFrame)).toThrow(TypeError);

		const badUtf8 = Uint8Array.of(0xff, 0xfe);
		const badFrame = new Uint8Array(24 + badUtf8.byteLength);
		const badView = new DataView(badFrame.buffer);
		badView.setUint8(0, 1);
		badView.setUint8(1, 2);
		badView.setUint16(2, badUtf8.byteLength, false);
		badView.setUint32(8, 1, false);
		badView.setBigUint64(16, 1n, false);
		badFrame.set(badUtf8, 24);
		expect(inspectEphemeralDeliveryClass(badFrame)).toBeUndefined();
		expect(() => decodeEphemeralFrame(badFrame)).toThrow(TypeError);
	});

	it("handles 256-slot circular ring buffer wrap-around, coalescing, capacity drops, and close drainage cleanly", async () => {
		let gate: (() => void) | undefined;
		let hold = false;
		const sent: EphemeralTransportSendInput[] = [];
		const port: EphemeralTransportPort = {
			localPeerId: "peer-a",
			authorizedPeers: () => ["peer-b"],
			isAuthorized: () => true,
			maxEnvelopeBytes: () => 65_536,
			onMessage: () => () => undefined,
			send: (input) => {
				sent.push({ bytes: input.bytes.slice(), class: input.class, recipients: input.recipients });
				if (hold) {
					return new Promise<boolean>((resolve) => {
						gate = (): void => resolve(true);
					});
				}
				return Promise.resolve(true);
			},
		};
		const ch = createEphemeralChannel(port, {
			maxMessageBytes: 1024,
			maxSequencedKeys: 16,
			maxSequencedSenders: 8,
		});
		try {
			// Wrap around 256-slot ring buffer 4 full times (1024 sends)
			for (let i = 0; i < 1024; i += 1) {
				const ok = await ch.publish({
					class: i % 2 === 0 ? "unreliable-sequenced" : "unreliable-unordered",
					key: i % 2 === 0 ? "pose" : null,
					payload: Uint8Array.of(i & 0xff),
				});
				expect(ok).toBe(true);
			}
			expect(ch.stats().published).toBe(1024);

			// Now hold the drain mid-wraparound and fill ring to exact capacity (1 active + 255 queued = 256)
			hold = true;
			const pending: Promise<boolean>[] = [];
			for (let i = 0; i < 260; i += 1) {
				pending.push(
					ch.publish({
						class: "unreliable-unordered",
						key: null,
						payload: Uint8Array.of(i & 0xff),
					})
				);
			}
			// Wait a microtask: 4 frames over capacity (260 - 256 = 4) must drop immediately
			expect(ch.stats().dropped).toBe(4);
			// Release gate and stop holding so the remaining 256 drain cleanly across the ring boundary
			hold = false;
			gate?.();
			const results = await Promise.all(pending);
			expect(results.filter(Boolean)).toHaveLength(256);
			expect(results.filter((v) => !v)).toHaveLength(4);

			// Hold again, enqueue 10 frames across wrap boundary, then close() — all 10 must settle false
			hold = true;
			const closingPending: Promise<boolean>[] = [];
			for (let i = 0; i < 10; i += 1) {
				closingPending.push(
					ch.publish({
						class: "unreliable-unordered",
						key: null,
						payload: Uint8Array.of(i),
					})
				);
			}
			ch.close();
			const closedResults = await Promise.all(closingPending);
			expect(closedResults).toEqual(Array(10).fill(false));
		} finally {
			ch.close();
		}
	});

	it("wakes lazily blocked reliable-unordered waiters on drain, resetReliable, and close", async () => {
		const releaseQueue: Array<() => void> = [];
		const port: EphemeralTransportPort = {
			localPeerId: "peer-a",
			authorizedPeers: () => ["peer-b"],
			isAuthorized: () => true,
			maxEnvelopeBytes: () => 65_536,
			onMessage: () => () => undefined,
			send: () =>
				new Promise<boolean>((resolve) => {
					releaseQueue.push(() => resolve(true));
				}),
		};
		const ch = createEphemeralChannel(port, {
			maxMessageBytes: 1024,
			maxSequencedKeys: 16,
			maxSequencedSenders: 8,
		});
		try {
			// Fill retainedEntryCount to QUEUE_CAPACITY - UNRELIABLE_QUEUE_RESERVE = 224 using unreliable frames
			const unreliables: Promise<boolean>[] = [];
			for (let i = 0; i < 224; i += 1) {
				unreliables.push(ch.publish({ class: "unreliable-unordered", key: null, payload: Uint8Array.of(1) }));
			}
			// Next reliable publish must block lazily waiting for queueSpace
			let reliableSettled = false;
			const reliableWait = ch
				.publish({ class: "reliable-unordered", key: null, payload: Uint8Array.of(2) })
				.then((ok) => {
					reliableSettled = true;
					return ok;
				});
			await Promise.resolve();
			expect(reliableSettled).toBe(false);

			// resetReliable must wake the blocked reliable waiter and settle it to false
			await ch.resetReliable();
			expect(await reliableWait).toBe(false);

			// Another blocked reliable waiter woken by draining one unreliable entry
			const reliableWait2 = ch.publish({ class: "reliable-unordered", key: null, payload: Uint8Array.of(3) });
			await Promise.resolve();
			// Release one unreliable send -> notifies lazy queueSpace -> reliableWait2 enqueues and starts draining
			releaseQueue.shift()?.();
			await Promise.resolve();
			await Promise.resolve();
			// Release the reliable send (it's now the second send in releaseQueue or next available)
			while (releaseQueue.length > 0) {
				releaseQueue.shift()?.();
				await Promise.resolve();
			}
			expect(await reliableWait2).toBe(true);
		} finally {
			ch.close();
		}
	});

	it("mutates Watermark in place and hits per-sender last-key cache across key switches and UTF-8 keys", () => {
		let onIngress: ((ingress: EphemeralIngress) => void) | undefined;
		const delivered: DeliveredEphemeralFrame[] = [];
		const port: EphemeralTransportPort = {
			localPeerId: "peer-rx",
			authorizedPeers: () => ["peer-tx"],
			isAuthorized: () => true,
			maxEnvelopeBytes: () => 65_536,
			onMessage: (cb) => {
				onIngress = cb;
				return () => {
					onIngress = undefined;
				};
			},
			send: () => Promise.resolve(true),
		};
		const ch = createEphemeralChannel(port, {
			maxMessageBytes: 1024,
			maxSequencedKeys: 16,
			maxSequencedSenders: 8,
		});
		ch.subscribe((frame) => delivered.push(frame));
		try {
			const keys = ["pose", "pose", "pose", "aim-🎯", "aim-🎯", "pose"];
			const seqs = [1, 2, 2, 1, 2, 3]; // 3rd is stale duplicate of seq 2!
			for (let i = 0; i < keys.length; i += 1) {
				const bytes = encodeEphemeralFrame({
					class: "unreliable-sequenced",
					key: keys[i] as string,
					payload: Uint8Array.of(i),
					sequence: seqs[i] as number,
					start: 1,
				});
				onIngress?.({ bytes, sender: "peer-tx" });
			}
			expect(delivered.map((f) => `${f.key}:${f.sequence}`)).toEqual([
				"pose:1",
				"pose:2",
				"aim-🎯:1",
				"aim-🎯:2",
				"pose:3",
			]);
			expect(ch.stats().stale).toBe(1);
			expect(ch.stats().delivered).toBe(5);
		} finally {
			ch.close();
		}
	});
});
