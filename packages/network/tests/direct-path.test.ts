import { multiaddr } from "@multiformats/multiaddr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDirectPathMonitor } from "../src/direct-path.js";

const PEER = "16Uiu2HAmTY71bbCHtmYD3nvVKUGbk7NWqLBbPFNng4jhaXJHi3W5";
const RELAY = "16Uiu2HAmT72TapomemeWskZbmzd4hZcakAzYnTwLtbdsvdaSUvXU";
const ADDRESS = multiaddr(`/ip4/127.0.0.1/tcp/25000/ws/p2p/${RELAY}/p2p-circuit/webrtc/p2p/${PEER}`);

type Options = Readonly<{ onProgress(event: Event): void }>;

describe("the monitor of direct connections", () => {
	let direct = false;
	/** How the next dial goes: whether the peer answers, and how long until the dial fails (or connects). */
	let next = { answers: true, lastsMs: 6_000, connects: false };
	const connectionManager = {
		async openConnection(_target: unknown, options: Options): Promise<string> {
			if (next.answers) options.onProgress(new Event("webrtc:read-ice-candidates"));
			await new Promise((resolve) => setTimeout(resolve, next.lastsMs));
			if (!next.connects) throw new Error("signal timed out");
			direct = true;
			return "connection";
		},
	};
	const watched = (): { start(): Promise<unknown>; dial(): Promise<unknown>; blocked(): readonly string[] } => {
		const manager = { ...connectionManager };
		const monitor = createDirectPathMonitor(() => direct);
		monitor.watch(manager);
		const start = (): Promise<unknown> =>
			manager.openConnection([ADDRESS], { onProgress: () => undefined }).catch(() => undefined);
		return {
			start,
			async dial(): Promise<unknown> {
				const result = start();
				await vi.advanceTimersByTimeAsync(next.lastsMs);
				return result;
			},
			blocked: () => monitor.blockedPeers(),
		};
	};

	beforeEach(() => {
		vi.useFakeTimers();
		direct = false;
		next = { answers: true, lastsMs: 6_000, connects: false };
	});
	afterEach(() => vi.useRealTimers());

	it("names a peer that keeps answering while no dial gets through, until a dial does", async () => {
		const { blocked, dial } = watched();
		await dial();
		await dial();
		expect(blocked()).toEqual([]);
		await dial();
		expect(blocked()).toEqual([PEER]);
		next = { ...next, lastsMs: 500, connects: true };
		await dial();
		expect(blocked()).toEqual([]);
	});

	it("forgets the failures once the peer connected to us instead", async () => {
		const { blocked, dial } = watched();
		for (let count = 0; count < 3; count++) await dial();
		direct = true;
		expect(blocked()).toEqual([]);
		direct = false;
		expect(blocked()).toEqual([]);
	});

	it("says nothing about a peer that never answers", async () => {
		const { blocked, dial } = watched();
		next = { ...next, answers: false };
		for (let count = 0; count < 10; count++) await dial();
		expect(blocked()).toEqual([]);
	});

	it("stops naming a peer that no longer answers", async () => {
		const { blocked, dial } = watched();
		for (let count = 0; count < 3; count++) await dial();
		expect(blocked()).toEqual([PEER]);
		next = { ...next, answers: false };
		for (let count = 0; count < 5; count++) await dial();
		expect(blocked()).toEqual([]);
	});

	it("does not count dials that ended right after the answer, nor a quick burst of dials", async () => {
		const { blocked, dial } = watched();
		next = { ...next, lastsMs: 1_000 };
		for (let count = 0; count < 20; count++) await dial();
		expect(blocked()).toEqual([]);

		const burst = watched();
		next = { ...next, lastsMs: 6_000 };
		const dials = [burst.start(), burst.start(), burst.start()];
		await vi.advanceTimersByTimeAsync(6_000);
		await Promise.all(dials);
		expect(burst.blocked()).toEqual([]);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(burst.blocked()).toEqual([]);
	});

	it("passes the caller's progress, result and failure through", async () => {
		const manager = { ...connectionManager };
		createDirectPathMonitor(() => direct).watch(manager);
		const seen: string[] = [];
		const options = { onProgress: (event: Event): void => void seen.push(event.type) };
		const failed = expect(manager.openConnection(ADDRESS, options)).rejects.toThrow("signal timed out");
		await vi.advanceTimersByTimeAsync(6_000);
		await failed;
		next = { ...next, connects: true };
		const connected = manager.openConnection(ADDRESS, options);
		await vi.advanceTimersByTimeAsync(6_000);
		await expect(connected).resolves.toBe("connection");
		expect(seen).toEqual(["webrtc:read-ice-candidates", "webrtc:read-ice-candidates"]);
	});
});
