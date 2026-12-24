import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createEphemeralChannel,
	decodeEphemeralFrame,
	type DeliveredEphemeralFrame,
	encodeEphemeralFrame,
	type EphemeralChannelOptions,
	type EphemeralIngress,
	type EphemeralTransportPort,
	type EphemeralTransportSendInput,
} from "../src/index.js";

const BASE_OPTIONS: EphemeralChannelOptions = Object.freeze({
	maxMessageBytes: 65_536,
	maxSequencedKeys: 32,
	maxSequencedSenders: 32,
});

interface Deferred<T> {
	readonly promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

interface Authority {
	readonly aclDigest: string;
	readonly anchorDigest: string;
	readonly epoch: number;
	readonly objectId: string;
}

function digestHex(seed: number): string {
	const bytes = new Uint8Array(32);
	for (let index = 0; index < 32; index += 1) {
		bytes[index] = (seed * 31 + index * 17 + 5) & 0xff;
	}
	return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(32);
	for (let index = 0; index < 32; index += 1) {
		out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
	}
	return out;
}

function authorityAt(epoch: number, salt = 0): Authority {
	return {
		aclDigest: digestHex(epoch * 10 + salt + 1),
		anchorDigest: digestHex(epoch * 10 + salt + 2),
		epoch,
		objectId: "fps-room",
	};
}

interface ControlledAuthorityPort {
	readonly port: EphemeralTransportPort;
	readonly sent: EphemeralTransportSendInput[];
	inject(sender: string, bytes: Uint8Array): void;
	setAuthority(next: Authority | undefined): void;
	setWriters(next: ReadonlySet<string>): void;
}

function createControlledAuthorityPort(
	localPeerId: string,
	initialAuthority: Authority,
	roster: ReadonlyMap<string, string>,
	initialWriters: ReadonlySet<string>,
	returnFreshAuthorityObject = true
): ControlledAuthorityPort {
	let authority: Authority | undefined = initialAuthority;
	let writers = new Set(initialWriters);
	let listener: ((ingress: EphemeralIngress) => void) | undefined;
	const sent: EphemeralTransportSendInput[] = [];

	const currentAuthority = (): Authority | undefined => {
		if (authority === undefined) return undefined;
		return returnFreshAuthorityObject ? { ...authority } : authority;
	};

	const authorizedPeers = (): readonly string[] =>
		[...roster.entries()]
			.filter(([peerId, author]) => peerId !== localPeerId && writers.has(author))
			.map(([peerId]) => peerId)
			.sort();

	const port = {
		authorForPeer: (peerId: string): string | undefined => roster.get(peerId),
		authorizedPeers,
		currentAuthority,
		isAuthorized: (sender: string): boolean => {
			const author = roster.get(sender);
			return author !== undefined && writers.has(author);
		},
		isCurrentWriter: (author: string): boolean => writers.has(author),
		localPeerId,
		maxEnvelopeBytes: (): number => 65_536,
		onMessage: (cb: (ingress: EphemeralIngress) => void): (() => void) => {
			listener = cb;
			return (): void => {
				listener = undefined;
			};
		},
		onPeerDisconnect: (): (() => void) => (): void => undefined,
		send: (input: EphemeralTransportSendInput): Promise<boolean> => {
			sent.push({
				bytes: input.bytes.slice(),
				class: input.class,
				recipients: input.recipients,
			});
			return Promise.resolve(true);
		},
	} as unknown as EphemeralTransportPort;

	return {
		port,
		sent,
		inject: (sender: string, bytes: Uint8Array): void => {
			listener?.({ bytes: bytes.slice(), sender });
		},
		setAuthority: (next: Authority | undefined): void => {
			authority = next;
		},
		setWriters: (next: ReadonlySet<string>): void => {
			writers = new Set(next);
		},
	};
}

function buildExpectedV2Wire(inner: Uint8Array, authority: Authority): Uint8Array {
	const out = new Uint8Array(73 + inner.byteLength);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint8(0, 2);
	view.setUint32(1, Math.floor(authority.epoch / 0x1_0000_0000), false);
	view.setUint32(5, authority.epoch >>> 0, false);
	out.set(hexToBytes(authority.anchorDigest), 9);
	out.set(hexToBytes(authority.aclDigest), 41);
	out.set(inner, 73);
	return out;
}

function buildExpectedV3Wire(inner: Uint8Array, authority: Authority, previous: Authority): Uint8Array {
	const out = new Uint8Array(73 + 64 + inner.byteLength);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint8(0, 3);
	view.setUint32(1, Math.floor(authority.epoch / 0x1_0000_0000), false);
	view.setUint32(5, authority.epoch >>> 0, false);
	out.set(hexToBytes(authority.anchorDigest), 9);
	out.set(hexToBytes(authority.aclDigest), 41);
	out.set(hexToBytes(previous.anchorDigest), 73);
	out.set(hexToBytes(previous.aclDigest), 105);
	out.set(inner, 137);
	return out;
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("FPS ephemeral hardening: immediate coalescing, smooth rate limit, cached authority digests", () => {
	describe("(a) immediate latest-wins coalescing for unreliable-sequenced below QUEUE_CAPACITY", () => {
		it("transmits only the latest queued sequenced frame (seq 10) under backpressure and preserves reliable frames", async () => {
			const unreliableGate = deferred<boolean>();
			let holdFirstUnreliable = true;
			const sent: Array<{
				readonly bytes: Uint8Array;
				readonly class: EphemeralTransportSendInput["class"];
				readonly recipients: EphemeralTransportSendInput["recipients"];
			}> = [];
			const port: EphemeralTransportPort = {
				authorizedPeers: () => ["peer-b"],
				isAuthorized: () => true,
				localPeerId: "peer-a",
				maxEnvelopeBytes: () => 65_536,
				onMessage: () => () => undefined,
				send: (input) => {
					sent.push({ bytes: input.bytes.slice(), class: input.class, recipients: input.recipients });
					if (input.class !== "reliable-unordered" && holdFirstUnreliable) {
						holdFirstUnreliable = false;
						return unreliableGate.promise;
					}
					return Promise.resolve(true);
				},
			};
			const channel = createEphemeralChannel(port, BASE_OPTIONS);
			try {
				// Prime the unreliable lane with 1 in-flight unordered frame so all 10 sequenced frames wait in queue.
				const primer = channel.publish({
					class: "unreliable-unordered",
					key: null,
					payload: Uint8Array.of(0xff),
				});
				const sequencedPromises: Array<Promise<boolean>> = [];
				for (let step = 1; step <= 10; step += 1) {
					sequencedPromises.push(
						channel.publish({
							class: "unreliable-sequenced",
							key: "aim",
							payload: Uint8Array.of(step),
						})
					);
				}
				const reliablePromise = channel.publish({
					class: "reliable-unordered",
					key: null,
					payload: Uint8Array.of(0xaa),
				});

				unreliableGate.resolve(true);
				const [primerOk, reliableOk, ...seqResults] = await Promise.all([
					primer,
					reliablePromise,
					...sequencedPromises,
				]);

				expect(primerOk).toBe(true);
				expect(reliableOk).toBe(true);
				expect(seqResults.slice(0, 9)).toEqual(Array(9).fill(false));
				expect(seqResults[9]).toBe(true);

				const transmittedAim = sent
					.filter((item) => item.class === "unreliable-sequenced")
					.map((item) => decodeEphemeralFrame(item.bytes));
				expect(transmittedAim).toHaveLength(1);
				expect(transmittedAim[0]?.sequence).toBe(10);
				expect(transmittedAim[0]?.payload).toEqual(Uint8Array.of(10));

				const transmittedReliable = sent
					.filter((item) => item.class === "reliable-unordered")
					.map((item) => decodeEphemeralFrame(item.bytes));
				expect(transmittedReliable).toHaveLength(1);
				expect(transmittedReliable[0]?.payload).toEqual(Uint8Array.of(0xaa));
				expect(channel.stats()).toMatchObject({ dropped: 9, published: 3 });
			} finally {
				unreliableGate.resolve(false);
				channel.close();
			}
		});

		it("sends zero stale frames 2..9 when seq 1 is in-flight and frames 2..10 enqueue under backpressure", async () => {
			const unreliableGate = deferred<boolean>();
			let holdFirstUnreliable = true;
			const sent: EphemeralTransportSendInput[] = [];
			const port: EphemeralTransportPort = {
				authorizedPeers: () => ["peer-b"],
				isAuthorized: () => true,
				localPeerId: "peer-a",
				maxEnvelopeBytes: () => 65_536,
				onMessage: () => () => undefined,
				send: (input) => {
					sent.push({ bytes: input.bytes.slice(), class: input.class, recipients: input.recipients });
					if (input.class !== "reliable-unordered" && holdFirstUnreliable) {
						holdFirstUnreliable = false;
						return unreliableGate.promise;
					}
					return Promise.resolve(true);
				},
			};
			const channel = createEphemeralChannel(port, BASE_OPTIONS);
			try {
				const seqPromises: Array<Promise<boolean>> = [];
				for (let step = 1; step <= 10; step += 1) {
					seqPromises.push(
						channel.publish({
							class: "unreliable-sequenced",
							key: "aim",
							payload: Uint8Array.of(step),
						})
					);
				}
				const reliable = channel.publish({
					class: "reliable-unordered",
					key: null,
					payload: Uint8Array.of(0x55),
				});

				unreliableGate.resolve(true);
				const [reliableOk, ...seqResults] = await Promise.all([reliable, ...seqPromises]);
				expect(reliableOk).toBe(true);
				expect(seqResults[0]).toBe(true);
				expect(seqResults.slice(1, 9)).toEqual(Array(8).fill(false));
				expect(seqResults[9]).toBe(true);

				const aimSequences = sent
					.filter((item) => item.class === "unreliable-sequenced")
					.map((item) => decodeEphemeralFrame(item.bytes).sequence);
				expect(aimSequences).toEqual([1, 10]);
				expect(channel.stats()).toMatchObject({ dropped: 8, published: 3 });
			} finally {
				unreliableGate.resolve(false);
				channel.close();
			}
		});

		it("isolates immediate coalescing by exact (key, targetSet) without cross-key or cross-target drops", async () => {
			const unreliableGate = deferred<boolean>();
			let holdFirst = true;
			const sent: Array<{
				readonly frame: ReturnType<typeof decodeEphemeralFrame>;
				readonly recipients: "all" | readonly string[];
			}> = [];
			const port: EphemeralTransportPort = {
				authorizedPeers: () => ["peer-b", "peer-c"],
				isAuthorized: () => true,
				localPeerId: "peer-a",
				maxEnvelopeBytes: () => 65_536,
				onMessage: () => () => undefined,
				send: (input) => {
					sent.push({ frame: decodeEphemeralFrame(input.bytes), recipients: input.recipients });
					if (holdFirst) {
						holdFirst = false;
						return unreliableGate.promise;
					}
					return Promise.resolve(true);
				},
			};
			const channel = createEphemeralChannel(port, BASE_OPTIONS);
			try {
				const primer = channel.publish({ class: "unreliable-unordered", key: null, payload: Uint8Array.of(0) });
				const aimAll1 = channel.publish({ class: "unreliable-sequenced", key: "aim", payload: Uint8Array.of(1) });
				const moveAll1 = channel.publish({ class: "unreliable-sequenced", key: "move", payload: Uint8Array.of(2) });
				const aimB1 = channel.publishTo(["peer-b"], {
					class: "unreliable-sequenced",
					key: "aim",
					payload: Uint8Array.of(3),
				});
				const aimAll2 = channel.publish({ class: "unreliable-sequenced", key: "aim", payload: Uint8Array.of(4) });
				const aimB2 = channel.publishTo(["peer-b"], {
					class: "unreliable-sequenced",
					key: "aim",
					payload: Uint8Array.of(5),
				});

				unreliableGate.resolve(true);
				expect(await Promise.all([primer, aimAll1, moveAll1, aimB1, aimAll2, aimB2])).toEqual([
					true,
					false,
					true,
					false,
					true,
					true,
				]);

				const seqSent = sent.filter((entry) => entry.frame.class === "unreliable-sequenced");
				expect(seqSent.map((entry) => [entry.frame.key, entry.recipients, entry.frame.payload[0]])).toEqual([
					["aim", "all", 4],
					["move", "all", 2],
					["aim", ["peer-b"], 5],
				]);
				expect(channel.stats()).toMatchObject({ dropped: 2, published: 4 });
			} finally {
				unreliableGate.resolve(false);
				channel.close();
			}
		});
	});

	describe("(b) smooth continuous refill and configurable receive rate limit", () => {
		it("avoids 1-second cliff drops via continuous refill on default options while still enforcing DoS cap", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(0);
			const auth = authorityAt(0);
			const roster = new Map([
				["peer-local", "author-local"],
				["peer-writer", "author-writer"],
			]);
			const writers = new Set(["author-local", "author-writer"]);
			const senderPort = createControlledAuthorityPort("peer-writer", auth, roster, writers);
			const receiverPort = createControlledAuthorityPort("peer-local", auth, roster, writers);
			const sender = createEphemeralChannel(senderPort.port, BASE_OPTIONS);
			const receiver = createEphemeralChannel(receiverPort.port, BASE_OPTIONS);
			const delivered: DeliveredEphemeralFrame[] = [];
			receiver.subscribe((frame) => delivered.push(frame));
			try {
				await sender.publish({ class: "unreliable-unordered", key: null, payload: Uint8Array.of(1) });
				const wire = senderPort.sent[0]?.bytes;
				if (wire === undefined) throw new Error("missing encoded frame");

				// Exhaust initial 120-message burst at t = 0.
				for (let index = 0; index < 120; index += 1) receiverPort.inject("peer-writer", wire);
				expect(delivered).toHaveLength(120);
				expect(receiver.stats().rateLimited).toBe(0);

				// Advance 500 ms (half a second — old discrete 1000 ms step refill gave 0 tokens and dropped all 60!).
				vi.advanceTimersByTime(500);
				for (let index = 0; index < 60; index += 1) receiverPort.inject("peer-writer", wire);
				expect(delivered).toHaveLength(180);
				expect(receiver.stats().rateLimited).toBe(0);

				// 61st frame at t = 500 ms exceeds continuous budget and must be rate-limited.
				receiverPort.inject("peer-writer", wire);
				expect(delivered).toHaveLength(180);
				expect(receiver.stats().rateLimited).toBe(1);
			} finally {
				sender.close();
				receiver.close();
			}
		});

		it("supports bursty 128 Hz FPS streams with configurable receiveRateLimit while enforcing DoS bounds", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(0);
			const auth = authorityAt(0);
			const roster = new Map([
				["peer-local", "author-local"],
				["peer-writer", "author-writer"],
				["peer-reader", "author-reader"],
			]);
			const writers = new Set(["author-local", "author-writer"]);
			const senderPort = createControlledAuthorityPort("peer-writer", auth, roster, writers);
			const receiverPort = createControlledAuthorityPort("peer-local", auth, roster, writers);
			const sender = createEphemeralChannel(senderPort.port, BASE_OPTIONS);
			const fpsOptions = {
				...BASE_OPTIONS,
				receiveRateLimit: {
					burstMessages: 64,
					messagesPerSecond: 256,
				},
			} as EphemeralChannelOptions;
			const receiver = createEphemeralChannel(receiverPort.port, fpsOptions);
			const delivered: DeliveredEphemeralFrame[] = [];
			receiver.subscribe((frame) => delivered.push(frame));
			try {
				await sender.publish({ class: "unreliable-unordered", key: null, payload: Uint8Array.of(9) });
				const wire = senderPort.sent[0]?.bytes;
				if (wire === undefined) throw new Error("missing encoded frame");

				// 2 seconds of bursty 128 Hz FPS traffic: 16 bursts of 16 frames spaced 125 ms apart (256 frames total).
				for (let burst = 0; burst < 16; burst += 1) {
					for (let frame = 0; frame < 16; frame += 1) {
						receiverPort.inject("peer-writer", wire);
					}
					vi.advanceTimersByTime(125);
				}
				expect(delivered).toHaveLength(256);
				expect(receiver.stats().rateLimited).toBe(0);

				// After a quiet 1 s, burst capacity is capped at 64 (not 256); flooding 74 frames drops 10.
				vi.advanceTimersByTime(1_000);
				const beforeFlood = delivered.length;
				for (let index = 0; index < 74; index += 1) receiverPort.inject("peer-writer", wire);
				expect(delivered.length - beforeFlood).toBe(64);
				expect(receiver.stats().rateLimited).toBe(10);

				// Unauthorized/non-writer traffic still obeys the strict default 120-msg rejected bucket cap.
				for (let index = 0; index < 125; index += 1) receiverPort.inject("peer-reader", wire);
				expect(receiver.stats().unauthorized).toBe(120);
				expect(receiver.stats().rateLimited).toBe(15);

				// Invalid or over-cap receiveRateLimit configs throw TypeError.
				expect(() =>
					createEphemeralChannel(receiverPort.port, {
						...BASE_OPTIONS,
						receiveRateLimit: { messagesPerSecond: 0 },
					} as EphemeralChannelOptions)
				).toThrow(TypeError);
				expect(() =>
					createEphemeralChannel(receiverPort.port, {
						...BASE_OPTIONS,
						receiveRateLimit: { messagesPerSecond: 100_000 },
					} as EphemeralChannelOptions)
				).toThrow(TypeError);
				expect(() =>
					createEphemeralChannel(receiverPort.port, {
						...BASE_OPTIONS,
						receiveRateLimit: { messagesPerSecond: 128, unexpected: 1 },
					} as unknown as EphemeralChannelOptions)
				).toThrow(TypeError);
			} finally {
				sender.close();
				receiver.close();
			}
		});
	});

	describe("(c) cached 32-byte authority digests", () => {
		it("produces byte-identical v2/v3 wire frames, rejects invalid or tampered digests, and never re-parses hex per frame", async () => {
			const epoch0 = authorityAt(0);
			const epoch1 = authorityAt(1);
			const roster = new Map([
				["peer-a", "author-a"],
				["peer-b", "author-b"],
			]);
			const writers = new Set(["author-a", "author-b"]);
			const portA = createControlledAuthorityPort("peer-a", epoch0, roster, writers, true);
			const portB = createControlledAuthorityPort("peer-b", epoch0, roster, writers, true);
			const channelA = createEphemeralChannel(portA.port, BASE_OPTIONS);
			const channelB = createEphemeralChannel(portB.port, BASE_OPTIONS);
			const deliveredB: DeliveredEphemeralFrame[] = [];
			channelB.subscribe((frame) => deliveredB.push(frame));
			try {
				const expectedAim = (payload: Uint8Array, sequence: number, start: number): Uint8Array =>
					encodeEphemeralFrame({ class: "unreliable-sequenced", key: "aim", payload, sequence, start });

				// Steady-state v2 frames (epoch 0): verify byte-exact wire layout and 0 hex re-parses per frame.
				const parseIntSpy = vi.spyOn(Number, "parseInt");
				const regexSpy = vi.spyOn(RegExp.prototype, "test");
				let firstV2Wire: Uint8Array | undefined;

				for (let index = 1; index <= 100; index += 1) {
					const payload = Uint8Array.of(index & 0xff, 0x42);
					const published = await channelA.publish({
						class: "unreliable-sequenced",
						key: "aim",
						payload,
					});
					if (!published) throw new Error(`v2 publish ${index} failed`);
					const wire = portA.sent.at(-1)?.bytes;
					if (wire === undefined) throw new Error("missing v2 wire frame");
					if (index === 1) firstV2Wire = wire;
					portB.inject("peer-a", wire);
				}

				const v2ParseIntCalls = parseIntSpy.mock.calls.length;
				const v2RegexCalls = regexSpy.mock.calls.length;
				expect(v2ParseIntCalls).toBe(0);
				expect(v2RegexCalls).toBe(0);
				// The channel picks its start itself; everything else on the wire is known in advance.
				const { start } = decodeEphemeralFrame(firstV2Wire?.subarray(73) ?? new Uint8Array());
				expect(firstV2Wire).toEqual(buildExpectedV2Wire(expectedAim(Uint8Array.of(1, 0x42), 1, start), epoch0));
				expect(deliveredB).toHaveLength(100);

				// Tampering a single byte in anchorDigest or aclDigest must be rejected.
				const validV2 = portA.sent.at(-1)?.bytes;
				if (validV2 === undefined) throw new Error("missing valid v2 frame");
				const tamperedAnchor = validV2.slice();
				tamperedAnchor[9] = (tamperedAnchor[9] ?? 0) ^ 0x01;
				const tamperedAcl = validV2.slice();
				tamperedAcl[41] = (tamperedAcl[41] ?? 0) ^ 0x01;
				portB.inject("peer-a", tamperedAnchor);
				portB.inject("peer-a", tamperedAcl);
				expect(channelB.stats().authorityMismatch).toBe(2);

				// Roll over peer-a to epoch 1 (while peer-b is still on epoch 0) -> v3 adjacent frame.
				portA.setAuthority(epoch1);
				parseIntSpy.mockClear();
				regexSpy.mockClear();
				const publishedV3 = await channelA.publish({
					class: "unreliable-sequenced",
					key: "aim",
					payload: Uint8Array.of(0x77),
				});
				const parsesOnRollover = parseIntSpy.mock.calls.length;
				expect(publishedV3).toBe(true);
				const v3Wire = portA.sent.at(-1)?.bytes;
				if (v3Wire === undefined) throw new Error("missing v3 wire frame");
				expect(v3Wire).toEqual(buildExpectedV3Wire(expectedAim(Uint8Array.of(0x77), 101, start), epoch1, epoch0));
				// First publish after rollover parses the new authority's two 32-byte digests once (64 hex bytes).
				expect(parsesOnRollover).toBeLessThanOrEqual(64);

				// Subsequent steady-state v3 publishes and receives must do 0 hex re-parses.
				parseIntSpy.mockClear();
				regexSpy.mockClear();
				for (let index = 0; index < 10; index += 1) {
					const ok = await channelA.publish({
						class: "unreliable-sequenced",
						key: "aim",
						payload: Uint8Array.of(index),
					});
					if (!ok) throw new Error(`v3 publish ${index} failed`);
					const nextV3 = portA.sent.at(-1)?.bytes;
					if (nextV3 === undefined) throw new Error("missing next v3 frame");
					portB.inject("peer-a", nextV3);
				}
				const v3ParseIntCalls = parseIntSpy.mock.calls.length;
				const v3RegexCalls = regexSpy.mock.calls.length;
				expect(v3ParseIntCalls).toBe(0);
				expect(v3RegexCalls).toBe(0);
				expect(deliveredB).toHaveLength(110);

				// Invalid hex digests on currentAuthority must fail closed (rejected on send and receive).
				portA.setAuthority({ ...epoch1, anchorDigest: "ZZ".repeat(32) });
				expect(
					await channelA.publish({
						class: "unreliable-unordered",
						key: null,
						payload: Uint8Array.of(1),
					})
				).toBe(false);
				portB.setAuthority({ ...epoch0, aclDigest: epoch0.aclDigest.toUpperCase() });
				const mismatchBefore = channelB.stats().authorityMismatch;
				portB.inject("peer-a", v3Wire);
				expect(channelB.stats().authorityMismatch).toBe(mismatchBefore + 1);
			} finally {
				channelA.close();
				channelB.close();
			}
		});
	});
});
