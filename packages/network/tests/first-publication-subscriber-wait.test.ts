import { Message, MessageType } from "@ts-drp/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DRPNetworkNode } from "../src/node.js";

// A publication to a topic nobody subscribes to waits at most 1000 ms for a subscriber. A solo room must
// not pay that on every publication, but the first one after a change still waits: a peer may be joining.

const TOPIC = "room";
const BOUND_MS = 1_000;

interface Publisher {
	readonly network: DRPNetworkNode;
	/** The peers subscribed to the topic; a test adds to it. */
	readonly subscribers: string[];
	/** The peers each completed publication reached. */
	readonly reached: string[][];
	/** Publishes once; resolves with the time it took. */
	publish(): Promise<number>;
}

function publisher(outboundReady = true): Publisher {
	const network = new DRPNetworkNode({ bootstrap_peers: [], listen_addresses: [], log_config: { level: "silent" } });
	const subscribers: string[] = [];
	const reached: string[][] = [];
	// subscribe() does nothing on a node that has not started.
	Reflect.set(network, "_node", {});
	Reflect.set(network, "_pubsub", {
		getSubscribers: (): unknown[] => subscribers.map((id) => ({ toString: (): string => id })),
		streamsOutbound: { has: (id: string): boolean => outboundReady && subscribers.includes(id) },
		subscribe: (): void => undefined,
		publish: (): Promise<unknown> => {
			reached.push([...subscribers]);
			return Promise.resolve({ recipients: [] });
		},
	});
	const publish = async (): Promise<number> => {
		const started = performance.now();
		await network.publishMessage(
			TOPIC,
			Message.create({ type: MessageType.MESSAGE_TYPE_CUSTOM, objectId: TOPIC, data: new Uint8Array([1]) })
		);
		return performance.now() - started;
	};
	return { network, subscribers, reached, publish };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it.each([
	["no subscribers", false],
	["a subscriber without an outbound stream", true],
] as const)("a backwards clock jump cannot extend the wait with %s", async (_, subscribed) => {
	const { network, subscribers, reached, publish } = publisher(false);
	network.subscribe(TOPIC);
	if (subscribed) subscribers.push("joiner");
	const published = publish();
	const elapsed = 100;
	await vi.advanceTimersByTimeAsync(elapsed);
	// Correct the system clock backwards by a day while the publication is waiting.
	vi.setSystemTime(Date.now() - 86_400_000);
	await vi.advanceTimersByTimeAsync(BOUND_MS - elapsed - 1);
	expect(reached).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(reached).toHaveLength(1);
	expect(await published).toBe(BOUND_MS);
});

it("the first publication waits for a peer that is joining, long after the topic was subscribed", async () => {
	const { network, subscribers, reached, publish } = publisher();
	network.subscribe(TOPIC);
	await vi.advanceTimersByTimeAsync(10 * BOUND_MS);
	setTimeout(() => subscribers.push("joiner"), BOUND_MS / 2);
	const published = publish();
	await vi.advanceTimersByTimeAsync(BOUND_MS);
	expect(await published).toBeLessThan(BOUND_MS);
	expect(reached).toEqual([["joiner"]]);
});

it("a solo room waits once, not on every publication", async () => {
	const { network, publish } = publisher();
	network.subscribe(TOPIC);
	await vi.advanceTimersByTimeAsync(10 * BOUND_MS);
	const first = publish();
	await vi.advanceTimersByTimeAsync(2 * BOUND_MS);
	const waited = await first;
	expect(waited).toBeGreaterThanOrEqual(BOUND_MS);
	expect(waited).toBeLessThan(BOUND_MS + 100);
	expect([await publish(), await publish(), await publish()]).toEqual([0, 0, 0]);
});

it("a new subscription makes the next publication wait again", async () => {
	const { network, subscribers, reached, publish } = publisher();
	network.subscribe(TOPIC);
	const alone = publish();
	await vi.advanceTimersByTimeAsync(2 * BOUND_MS);
	await alone;
	network.subscribe(TOPIC);
	setTimeout(() => subscribers.push("joiner"), BOUND_MS / 2);
	const published = publish();
	await vi.advanceTimersByTimeAsync(BOUND_MS);
	await published;
	expect(reached).toEqual([[], ["joiner"]]);
});
