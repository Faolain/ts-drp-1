import type { Libp2p, PeerId } from "@libp2p/interface";
import { expect, test, vi } from "vitest";

import { createConnectionAdmissionController } from "../src/connection-budget.js";
import { DRPNetworkNode, type FanoutLink, FanoutRelaySfu } from "../src/index.js";

class Channel extends EventTarget {
	bufferedAmount = 0;
	readyState = "open";
	maxRetransmits = 0;
	ordered = false;
	send = vi.fn((_frame: ArrayBuffer): void => {});
	close(): void {
		this.readyState = "closed";
		this.dispatchEvent(new Event("close"));
	}
	receive(...bytes: number[]): void {
		this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer }));
	}
	link(peerId: string): FanoutLink {
		return { peerId, connectionId: "bound", channel: this as unknown as RTCDataChannel };
	}
}

test("one exact T4 upload delivers to 96 subscribers, with no echo or cross-room/AOI delivery", () => {
	const sfu = new FanoutRelaySfu(({ peerId }) => ({
		room: peerId === "outside" ? "other" : "arena",
		topics: peerId === "far" ? [2] : [1],
	}));
	const source = new Channel();
	sfu.subscribe(source.link("sender"));
	const recipients = Array.from({ length: 96 }, (_, i) => {
		const channel = new Channel();
		sfu.subscribe(channel.link(String(i)));
		return channel;
	});
	const outside = new Channel();
	const far = new Channel();
	sfu.subscribe(outside.link("outside"));
	sfu.subscribe(far.link("far"));
	const node = new DRPNetworkNode({});
	const admission = createConnectionAdmissionController(
		{ role: "browser", maxConnections: 3, maxParallelDials: 1 },
		{ prioritySlots: 1 }
	);
	node["_connectionAdmission"] = admission;
	const host = Object.assign(new EventTarget(), { getConnections: () => [] });
	admission.attach(host as unknown as Libp2p);
	const remotePeer = { toString: () => "relay" } as PeerId;
	const connection = { remotePeer, id: "bound" };
	const ticket = admission.createPriorityTicket(remotePeer);
	if (!ticket) throw new Error("missing priority ticket");
	expect(admission.connectionGater.denyOutboundUpgradedConnection?.(remotePeer, connection as never)).toBe(false);
	host.dispatchEvent(new CustomEvent("connection:open", { detail: connection }));
	expect(admission.bindPriorityConnection(ticket, "relay", { connectionId: "bound", created: true })).toBe(true);
	const browser = new Channel();
	browser.send.mockImplementation((data) => source.receive(...new Uint8Array(data)));
	const link = browser.link("relay");
	const payload = Uint8Array.of(42);
	expect(node.sendFanout(link, 1, payload)).toBe(false);
	admission.reconcileRelayReservations([{ peerId: "relay", priorityTicket: ticket }]);
	expect(node.sendFanout({ ...link, connectionId: "unrelated" }, 1, payload)).toBe(false);
	expect(node.sendFanout(link, 1, payload)).toBe(true);
	expect(node.getPeerSelectionSnapshot()).toMatchObject({ live: 1, priority: 1 });
	admission.reconcileRelayReservations([]);
	expect(node.sendFanout(link, 1, payload)).toBe(false);
	expect(browser.send).toHaveBeenCalledTimes(1);
	for (const recipient of recipients) expect(recipient.send).toHaveBeenCalledWith(Uint8Array.of(1, 42).buffer);
	for (const excluded of [outside, far, source]) expect(excluded.send).not.toHaveBeenCalled();
	expect(sfu.snapshot()).toMatchObject({ received: 1, forwarded: 96 });
	sfu.close();
	admission.stop();
	expect(sfu.snapshot()).toMatchObject({ peers: 0, rooms: 0 });
});

test("denies unverified, duplicate and excess peers and revokes on disconnect", () => {
	const sfu = new FanoutRelaySfu(({ peerId }) => (peerId === "bad" ? undefined : { room: peerId[0], topics: [3] }), {
		maxRooms: 1,
		maxRoomPeers: 2,
		maxPeers: 3,
	});
	const join = (id: string): (() => void) | undefined => sfu.subscribe(new Channel().link(id));
	expect(join("bad")).toBeUndefined();
	const leave = join("a");
	expect(leave).toBeDefined();
	expect(join("a")).toBeUndefined();
	expect(join("b")).toBeUndefined();
	const second = new Channel();
	sfu.subscribe(second.link("a2"));
	expect(join("a3")).toBeUndefined();
	leave?.();
	second.close();
	expect(join("b")).toBeDefined();
	sfu.close();
	expect(join("a")).toBeUndefined();
});

test("drains only newest buffered frames, isolating slow and failed recipients", () => {
	const sfu = new FanoutRelaySfu(() => ({ room: "arena", topics: [1] }), { maxQueuedFrames: 2 });
	const [source, slow, failed, fast] = Array.from({ length: 4 }, (_, i) => {
		const peer = new Channel();
		sfu.subscribe(peer.link(String(i)));
		return peer;
	});
	slow.bufferedAmount = 65536;
	failed.send.mockImplementation(() => {
		throw new Error("broken");
	});
	source.receive(2, 42);
	for (const n of [1, 2, 3]) source.receive(1, n);
	expect(fast.send).toHaveBeenCalledTimes(3);
	expect(slow.send).not.toHaveBeenCalled();
	slow.bufferedAmount = 0;
	slow.dispatchEvent(new Event("bufferedamountlow"));
	expect(slow.send.mock.calls.map(([frame]) => new Uint8Array(frame)[1])).toEqual([2, 3]);
	expect(sfu.snapshot()).toMatchObject({ dropped: 3, peers: 3 });
	sfu.close();
});

test.each([{ framesPerSecond: 1 }, { bytesPerSecond: 2 }])(
	"meters each ingress and egress independently %o",
	(limits) => {
		const sfu = new FanoutRelaySfu(() => ({ room: "r", topics: [1] }), { ...limits, maxPeers: 3 });
		const peers = [new Channel(), new Channel(), new Channel()];
		peers.forEach((peer, i) => sfu.subscribe(peer.link(String(i))));
		expect(sfu.subscribe(new Channel().link("excess"))).toBeUndefined();
		peers[0].receive(1, 1);
		peers[0].receive(1, 2);
		peers[1].receive(1, 3);
		expect(sfu.snapshot()).toMatchObject({ received: 2, forwarded: 3, dropped: 2 });
		sfu.close();
	}
);
