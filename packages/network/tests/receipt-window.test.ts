import type { Connection, Stream } from "@libp2p/interface";
import { lpStream, streamPair } from "@libp2p/utils";
import { Message, MessageType } from "@ts-drp/types";
import { afterEach, expect, it, vi } from "vitest";

import {
	applyRichTextOperation,
	buildInsertOp,
	createRichTextState,
	getRichTextVisibleText,
} from "../../blueprints/dist/src/richtext/index.js";
import { DirectMessageSessions } from "../src/direct-sessions.js";
import { DRPNetworkNode } from "../src/node.js";
import { receiptLimit, receiptWindows, type SyncFrame } from "../src/receipt-window.js";
import { SYNC_RESPONSE_BYTE_CAP } from "../src/sync.js";

const peer = "16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5";
const author = "a".repeat(64);
let expected = createRichTextState();
const batches = Array.from("abcdefghijkl", (letter, index) => {
	const op = buildInsertOp(expected, author, index, index, letter);
	expected = applyRichTextOperation(expected, op);
	return {
		vertices: 1,
		message: Message.create({
			objectId: String(index),
			type: MessageType.MESSAGE_TYPE_CUSTOM,
			data: new TextEncoder().encode(JSON.stringify(op)),
		}),
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it("shares exact byte, vertex and frame ceilings, draining before and after bulk", () => {
	for (const n of [0, -1, 1.5, NaN, 5]) expect(() => receiptLimit(n)).toThrow(RangeError);
	const frame = (vertices: number, size = 100): SyncFrame => ({ vertices, bytes: new Uint8Array(size) });
	const frames = [
		frame(16),
		frame(16),
		frame(1),
		frame(1, SYNC_RESPONSE_BYTE_CAP),
		...Array.from({ length: 5 }, () => frame(1)),
	];
	expect([...receiptWindows(frames, 4)].map((w) => w.length)).toEqual([2, 1, 1, 4, 1]);
	for (const oversized of [frame(33), frame(1, SYNC_RESPONSE_BYTE_CAP + 1)])
		expect(() => [...receiptWindows([oversized], 4)]).toThrow(RangeError);
});

function fixture(delay = 0): {
	send(maxInFlight?: number, signal?: AbortSignal, timeoutMs?: number, target?: string): Promise<void>;
	admitted: number[];
	connections: Connection[];
	state(): typeof expected;
	close(): void;
} {
	const sender = new DRPNetworkNode({ bootstrap_peers: [], listen_addresses: [], log_config: { level: "silent" } });
	let state = createRichTextState();
	const admitted: number[] = [];
	const inbound = new DirectMessageSessions((bytes) => {
		const message = Message.decode(bytes);
		const index = Number(message.objectId);
		if (index !== admitted.length) return Promise.reject(new Error("missing causal predecessor"));
		state = applyRichTextOperation(state, JSON.parse(new TextDecoder().decode(message.data)));
		admitted.push(index);
		return Promise.resolve();
	});
	const connections: Connection[] = [];
	vi.spyOn(sender, "safeDial").mockImplementation((addresses) => {
		const connection = Object.assign(new EventTarget(), {
			status: "open",
			remotePeer: String(addresses),
			async newStream(protocol: string): Promise<Stream> {
				const [a, b] = await streamPair({ protocol, delay: 0, capacity: 64 });
				// Independent propagation delay, without serializing writes behind a timer.
				for (const stream of [a, b]) {
					const endpoint = stream as typeof stream & { onData(data: Uint8Array): void };
					const receive = endpoint.onData.bind(endpoint);
					endpoint.onData = (data): void => {
						setTimeout(() => {
							if (endpoint.status === "open") receive(data);
						}, delay);
					};
				}
				void inbound.serve(b, connection as unknown as Connection, "rt");
				return a;
			},
		});
		connections.push(connection as unknown as Connection);
		return Promise.resolve(connections[connections.length - 1]);
	});
	const send = (
		maxInFlight = 4,
		signal = new AbortController().signal,
		timeoutMs = 2000,
		target = peer
	): Promise<void> =>
		sender.sendSyncBatches(target, batches.slice(admitted.length), { signal, timeoutMs, maxInFlight });
	return { send, admitted, connections, state: (): typeof expected => state, close: (): void => inbound.closeAll() };
}

it("delivers bit-identical causal room state in three instead of twelve 100ms round trips", async () => {
	vi.useFakeTimers();
	const run = async (limit: number): Promise<{ elapsed: number; image: string }> => {
		const f = fixture(50);
		const start = Date.now();
		const done = f.send(limit).then(() => Date.now() - start);
		await vi.advanceTimersByTimeAsync(1800);
		const elapsed = await done;
		expect(f.connections).toHaveLength(1);
		expect(f.admitted).toEqual(batches.map((_, i) => i));
		expect(getRichTextVisibleText(f.state())).toBe("abcdefghijkl");
		expect(f.state()).toEqual(expected);
		f.close();
		return { elapsed, image: JSON.stringify(f.state()) };
	};
	const serial = await run(1);
	const concurrent = await run(4);
	expect(concurrent.image).toBe(serial.image);
	expect(concurrent.elapsed).toBeGreaterThanOrEqual(300);
	expect(concurrent.elapsed).toBeLessThan(serial.elapsed / 3);
});

it.each(["cancel", "timeout", "disconnect"])(
	"joins the partial window on %s and resumes from the admitted prefix",
	async (fault) => {
		const f = fixture(10);
		const controller = new AbortController();
		const pending = f.send(4, controller.signal, fault === "timeout" ? 5 : 2000);
		const rejected = expect(pending).rejects.toBeDefined();
		await expect(f.send()).rejects.toMatchObject({ code: "DIRECT_SEND_QUEUE_FULL" });
		if (fault !== "timeout") {
			await vi.waitFor(() => expect(f.admitted.length).toBeGreaterThan(0), { interval: 2 });
			if (fault === "cancel") controller.abort();
			else f.connections[0].dispatchEvent(new Event("close"));
		}
		await rejected;
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(f.admitted.length).toBeLessThan(batches.length);
		const backup = "16Uiu2HAmT72TapomemeWskZbmzd4hZcakAzYnTwLtbdsvdaSUvXU";
		await f.send(4, undefined, undefined, fault === "disconnect" ? backup : peer);
		expect(f.connections).toHaveLength(2);
		expect(f.state()).toEqual(expected);
		f.close();
	}
);

it("a duplicate credit cannot acknowledge a different outstanding frame or a future window", async () => {
	const [local, remote] = await streamPair({ delay: 0 });
	const connection = Object.assign(new EventTarget(), {
		status: "open",
		newStream: (): Promise<Stream> => Promise.resolve(local),
	}) as unknown as Connection;
	const sessions = new DirectMessageSessions(() => Promise.resolve());
	const lp = lpStream(remote);
	const result = sessions.sendWindow(connection, [new Uint8Array(7), new Uint8Array(9)], new AbortController().signal);
	const failed = expect(result).rejects.toMatchObject({ code: "DIRECT_SESSION_RESET" });
	expect((await lp.read()).byteLength).toBe(7);
	expect((await lp.read()).byteLength).toBe(9);
	await lp.write(Uint8Array.of(1, 7));
	await lp.write(Uint8Array.of(1, 7));
	await failed;
	sessions.closeAll();
});

it("out-of-order and repeated completion callbacks cannot release the next window early", async () => {
	const f = fixture();
	const completions: (() => void)[] = [];
	vi.spyOn(DirectMessageSessions.prototype, "send").mockImplementation(
		(_connection, _bytes, options) =>
			new Promise<void>((resolve) => {
				completions.push(resolve);
				options?.onWriteStart?.({} as Stream);
			})
	);
	const done = f.send();
	for (let base = 0; base < 12; base += 4) {
		await vi.waitFor(() => expect(completions).toHaveLength(base + 4));
		for (const offset of [3, 2, 1, 3]) completions[base + offset]();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(completions).toHaveLength(base + 4);
		completions[base]();
	}
	await done;
	f.close();
});
