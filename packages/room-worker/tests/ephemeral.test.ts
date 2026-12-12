import {
	call,
	defineRoomWorkerContract,
	latest,
	parsePageMessage,
	parseWorkerMessage,
	ROOM_WORKER_PROTOCOL,
	RoomWorkerClosed,
	RoomWorkerCrashed,
	type RoomWorkerEphemeralFrame,
	type RoomWorkerEphemeralPublishInput,
	type RoomWorkerPort,
} from "@ts-drp/room-worker";
import { createRoomWorkerClient } from "@ts-drp/room-worker/page";
import { createRoomWorkerServer, defineRoomWorkerApp, type RoomWorkerContext } from "@ts-drp/room-worker/worker";
import { afterEach, describe, expect, it } from "vitest";

import { settle } from "./fixture.js";

const header = { p: ROOM_WORKER_PROTOCOL, s: 11 };

const contract = defineRoomWorkerContract({
	name: "ephemeral-bridge-test",
	version: 1,
	commands: { ping: call() },
	streams: { state: latest() },
	hooks: [],
});

interface EphemeralTestCommands {
	ping(): Promise<string>;
	[name: string]: (...args: never[]) => unknown;
}

interface EphemeralHarness {
	readonly client: ReturnType<typeof createRoomWorkerClient<EphemeralTestCommands>>;
	readonly page: MessagePort;
	readonly worker: MessagePort;
	readonly published: RoomWorkerEphemeralPublishInput[];
	readonly subChanges: boolean[];
	context(): RoomWorkerContext;
	setAcceptPublish(accept: boolean): void;
}

function asPort(port: MessagePort): RoomWorkerPort {
	port.start();
	return port as unknown as RoomWorkerPort;
}

const openPorts: MessagePort[] = [];

function createEphemeralHarness(): EphemeralHarness {
	const channel = new MessageChannel();
	openPorts.push(channel.port1, channel.port2);
	const published: RoomWorkerEphemeralPublishInput[] = [];
	const subChanges: boolean[] = [];
	let captured: RoomWorkerContext | undefined;
	let acceptPublish = true;

	const app = defineRoomWorkerApp({
		contract,
		open(context) {
			captured = context;
			return {
				info: { ok: true },
				commands: { ping: (): string => "pong" },
				ephemeral: {
					publish: (input): boolean => {
						published.push({
							...input,
							payload: input.payload.slice(),
						});
						return acceptPublish;
					},
					onSubscriptionChange: (active): void => {
						subChanges.push(active);
					},
				},
			};
		},
	});
	createRoomWorkerServer({ port: asPort(channel.port2), app });
	const client = createRoomWorkerClient<EphemeralTestCommands>({
		contract,
		port: asPort(channel.port1),
		init: {},
	});
	return {
		client,
		page: channel.port1,
		worker: channel.port2,
		published,
		subChanges,
		context: (): RoomWorkerContext<unknown> => {
			if (captured === undefined) throw new Error("worker not open");
			return captured;
		},
		setAcceptPublish: (accept: boolean): void => {
			acceptPublish = accept;
		},
	};
}

afterEach(() => {
	for (const port of openPorts.splice(0)) port.close();
});

describe("room worker ephemeral wire grammar and bridge", () => {
	it("parses valid ephemeral wire messages and rejects malformed or wrong-session ones", () => {
		const validPub = {
			...header,
			k: "eph-pub",
			id: 1,
			class: "unreliable-sequenced",
			key: "aim",
			payload: Uint8Array.of(1, 2, 3),
			recipients: null,
		};
		expect(parsePageMessage(validPub, 11)).toMatchObject({ k: "eph-pub", key: "aim" });
		expect(parsePageMessage(validPub, 12)).toBeUndefined();
		expect(parsePageMessage({ ...validPub, class: "bogus" }, 11)).toBeUndefined();
		expect(parsePageMessage({ ...validPub, key: null }, 11)).toBeUndefined();
		expect(parsePageMessage({ ...validPub, class: "unreliable-unordered", key: "bad" }, 11)).toBeUndefined();
		expect(parsePageMessage({ ...validPub, payload: new Uint8Array(65_537) }, 11)).toBeUndefined();
		expect(parsePageMessage({ ...validPub, recipients: [] }, 11)).toBeUndefined();
		expect(
			parsePageMessage({ ...validPub, recipients: Array.from({ length: 9 }, (_, i) => `p${i}`) }, 11)
		).toBeUndefined();
		expect(parsePageMessage({ ...validPub, extra: 1 }, 11)).toBeUndefined();

		expect(parsePageMessage({ ...header, k: "eph-sub", active: true }, 11)).toMatchObject({
			k: "eph-sub",
			active: true,
		});
		expect(parsePageMessage({ ...header, k: "eph-sub", active: "yes" }, 11)).toBeUndefined();

		const validFrame = {
			...header,
			k: "eph-frame",
			class: "unreliable-sequenced",
			key: "aim",
			payload: Uint8Array.of(7, 8),
			sequence: 5,
			sender: "peer-1",
		};
		expect(parseWorkerMessage(validFrame, 11)).toMatchObject({ k: "eph-frame", sequence: 5 });
		expect(parseWorkerMessage(validFrame, 99)).toBeUndefined();
		expect(parseWorkerMessage({ ...validFrame, sequence: 0 }, 11)).toBeUndefined();
		expect(parseWorkerMessage({ ...header, k: "eph-pub-result", id: 1, ok: true, accepted: true }, 11)).toMatchObject({
			k: "eph-pub-result",
			accepted: true,
		});
	});

	it("proxies copy-safe and transferable Uint8Array payloads and keeps zero overhead when unsubscribed", async () => {
		const h = createEphemeralHarness();
		await h.client.ready;

		// Existing RPC stays 100% intact.
		await expect(h.client.call("ping")).resolves.toBe("pong");

		// Zero overhead when unsubscribed: emitEphemeral does not post across the port.
		expect(h.context().ephemeralSubscribed).toBe(false);
		let rawPageMessages = 0;
		const spy = (): void => {
			rawPageMessages += 1;
		};
		h.page.addEventListener("message", spy);
		h.context().emitEphemeral({
			class: "unreliable-sequenced",
			key: "aim",
			payload: Uint8Array.of(1),
			sequence: 1,
			sender: "peer-x",
		});
		await settle();
		expect(rawPageMessages).toBe(0);
		h.page.removeEventListener("message", spy);

		// Subscribe activates worker forwarding (0 -> 1) and delivers detached Uint8Array payloads.
		const received: RoomWorkerEphemeralFrame[] = [];
		const unsub = h.client.subscribeEphemeral((frame) => received.push(frame));
		await settle();
		expect(h.context().ephemeralSubscribed).toBe(true);
		expect(h.subChanges).toEqual([true]);

		const workerPayload = Uint8Array.of(4, 5, 6);
		h.context().emitEphemeral({
			class: "unreliable-sequenced",
			key: "aim",
			payload: workerPayload,
			sequence: 2,
			sender: "peer-x",
		});
		// Worker-owned buffer remains intact after emitEphemeral.
		expect(Array.from(workerPayload)).toEqual([4, 5, 6]);
		await settle();
		expect(received).toHaveLength(1);
		expect(Array.from(received[0].payload)).toEqual([4, 5, 6]);

		// Copy-safe publish preserves caller's Uint8Array; transfer:true transfers zero-copy.
		const copySafeBuf = Uint8Array.of(11, 22, 33);
		await expect(
			h.client.publishEphemeral({ class: "unreliable-sequenced", key: "aim", payload: copySafeBuf })
		).resolves.toBe(true);
		expect(Array.from(copySafeBuf)).toEqual([11, 22, 33]);

		const transferableBuf = new Uint8Array([44, 55, 66]);
		await expect(
			h.client.publishEphemeral({
				class: "unreliable-sequenced",
				key: "aim",
				payload: transferableBuf,
				transfer: true,
			})
		).resolves.toBe(true);
		expect(transferableBuf.byteLength).toBe(0);

		// Subarray with transfer:true must NOT detach sibling bytes in the backing buffer.
		const sharedBacking = new Uint8Array([1, 2, 3, 4, 5, 6]);
		const sliceView = sharedBacking.subarray(2, 5);
		await expect(
			h.client.publishEphemeral({
				class: "unreliable-unordered",
				key: null,
				payload: sliceView,
				transfer: true,
			})
		).resolves.toBe(true);
		expect(Array.from(sharedBacking)).toEqual([1, 2, 3, 4, 5, 6]);

		// Unreliable refusal returns false (no silent reliable fallback).
		h.setAcceptPublish(false);
		await expect(
			h.client.publishEphemeral({ class: "unreliable-sequenced", key: "aim", payload: Uint8Array.of(9) })
		).resolves.toBe(false);

		expect(h.published.map((entry) => [entry.class, entry.key, Array.from(entry.payload)])).toEqual([
			["unreliable-sequenced", "aim", [11, 22, 33]],
			["unreliable-sequenced", "aim", [44, 55, 66]],
			["unreliable-unordered", null, [3, 4, 5]],
			["unreliable-sequenced", "aim", [9]],
		]);

		// Unsubscribe notifies worker (1 -> 0) and stops forwarding.
		unsub();
		await settle();
		expect(h.context().ephemeralSubscribed).toBe(false);
		expect(h.subChanges).toEqual([true, false]);
	});

	it("enforces G4 closed-port refusal after close and crash and drops stale-session frames", async () => {
		const h = createEphemeralHarness();
		await h.client.ready;
		const received: RoomWorkerEphemeralFrame[] = [];
		h.client.subscribeEphemeral((frame) => received.push(frame));
		await settle();

		// Forged frame with wrong session is dropped.
		h.worker.postMessage({
			p: ROOM_WORKER_PROTOCOL,
			s: h.client.session + 1,
			k: "eph-frame",
			class: "unreliable-sequenced",
			key: "aim",
			payload: Uint8Array.of(1),
			sequence: 1,
			sender: "forged",
		});
		await settle();
		expect(received).toHaveLength(0);

		await h.client.close();
		expect(h.context().ephemeralSubscribed).toBe(false);
		await expect(
			h.client.publishEphemeral({ class: "unreliable-sequenced", key: "aim", payload: Uint8Array.of(1) })
		).rejects.toBeInstanceOf(RoomWorkerClosed);
		expect(() =>
			h.client.sendEphemeral({ class: "unreliable-sequenced", key: "aim", payload: Uint8Array.of(1) })
		).toThrow(RoomWorkerClosed);
		expect(() => h.client.subscribeEphemeral(() => undefined)).toThrow(RoomWorkerClosed);

		// Late worker emit after close is dropped.
		h.context().emitEphemeral({
			class: "unreliable-sequenced",
			key: "aim",
			payload: Uint8Array.of(2),
			sequence: 2,
			sender: "late",
		});
		await settle();
		expect(received).toHaveLength(0);

		// Crash path enforces RoomWorkerCrashed G4 refusal.
		const h2 = createEphemeralHarness();
		await h2.client.ready;
		h2.client.crash("disconnected");
		await expect(
			h2.client.publishEphemeral({ class: "unreliable-unordered", key: null, payload: Uint8Array.of(3) })
		).rejects.toBeInstanceOf(RoomWorkerCrashed);
		expect(() => h2.client.subscribeEphemeral(() => undefined)).toThrow(RoomWorkerCrashed);
	});
});
