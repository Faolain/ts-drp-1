import { Message, MessageType } from "@ts-drp/types";
import { afterEach, expect, it, vi } from "vitest";

import { fakeNetwork } from "./fixtures/phase-4b-v3/live-snapshot.js";
import { NodeEphemeralAdapter } from "../packages/node/src/ephemeral.js";
import { NodeRoomNetworkAdapter, type NodeRoomNetworkPort } from "../packages/node/src/room-network.js";

// Decision row 264 (owner option A; model packages/node/formal/retained-summary-settled.qnt): the room transport reads
// the room's retained summary, answers a retained-history request and decides an ask-back only once the room's
// ingress is settled (every received row saved by its durable admission), waiting at most 2 s. Settled, it answers in
// the same turn as before.

afterEach(() => {
	vi.useRealTimers();
});

const ROOM = "creator:00112233445566778899aabbccddeeff";

type Opened = Readonly<{
	adapter: NodeRoomNetworkAdapter;
	port: NodeRoomNetworkPort;
	sent: string[];
	published: (string | undefined)[];
	state: { settled: boolean };
	topics: string[];
}>;

function open(localPeerId: string, creatorPeerId: string): Opened {
	const network = fakeNetwork(localPeerId, false);
	const sent: string[] = [];
	const topics: string[] = [];
	Object.assign(network, {
		getAllPeers: () => ["writer", "creator"].filter((peer) => peer !== localPeerId),
		subscribe: (topic: string) => {
			topics.push(topic);
		},
		sendMessage: (peer: string) => {
			sent.push(peer);
			return Promise.resolve();
		},
	});
	const adapter = new NodeRoomNetworkAdapter(network, new NodeEphemeralAdapter(network, null));
	const port: NodeRoomNetworkPort = adapter.open(
		ROOM,
		creatorPeerId,
		() => Promise.resolve(),
		() => undefined
	);
	const published: (string | undefined)[] = [];
	port.setRetainedPublisher((target) => {
		published.push(target);
		return Promise.resolve();
	});
	const state = { settled: false };
	port.setRetainedSummary?.({ read: () => undefined, held: () => true, settled: () => state.settled });
	return { adapter, port, sent, published, state, topics };
}

const request = (topic: string): Message =>
	Message.create({
		type: MessageType.MESSAGE_TYPE_CUSTOM,
		objectId: topic,
		sender: "writer",
		data: new TextEncoder().encode("ts-drp-room-history-request-v1"),
	});

it("a request the room makes waits for its ingress to settle, then goes", async () => {
	vi.useFakeTimers();
	const { port, sent, state } = open("recipient", "creator");
	port.requestMissingRetainedHistory();
	await vi.advanceTimersByTimeAsync(100);
	expect(sent).toEqual([]);
	state.settled = true;
	await vi.advanceTimersByTimeAsync(10);
	expect(sent).toEqual(["creator"]);
	await port.close();
});

it("an answer waits for the answering room's ingress to settle; settled, it answers in the same turn", async () => {
	vi.useFakeTimers();
	const { adapter, port, published, state, topics } = open("creator", "creator");
	const control = topics.find((topic) => topic.startsWith("/ts-drp/room-history/"));
	expect(control).toBeDefined();
	expect(adapter.route(request(control ?? ""))).toBe(true);
	await vi.advanceTimersByTimeAsync(100);
	expect(published).toEqual([]);
	state.settled = true;
	await vi.advanceTimersByTimeAsync(10);
	expect(published).toEqual(["writer"]);
	adapter.route(request(control ?? ""));
	expect(published).toEqual(["writer", "writer"]);
	await port.close();
});

it("a room that never settles still answers after the bound", async () => {
	vi.useFakeTimers();
	const { adapter, port, published, topics } = open("creator", "creator");
	adapter.route(request(topics.find((topic) => topic.startsWith("/ts-drp/room-history/")) ?? ""));
	await vi.advanceTimersByTimeAsync(1_900);
	expect(published).toEqual([]);
	await vi.advanceTimersByTimeAsync(200);
	expect(published).toEqual(["writer"]);
	await port.close();
});
