import type { EphemeralChannel } from "@ts-drp/ephemeral";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

import { nativePlayNetwork } from "./fixtures/active-endurance/native-network.js";
import { crimson, latency, tickMs, ticks, width } from "./fixtures/crimson/driver.js";
import { creatorDeliveryRoom, eventually } from "./fixtures/track-aa/creator-delivery-room.js";
import { closeFixtures, ports, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery } from "./fixtures/track-m/settlement-room.js";

const root = process.env.CRIMSON_ROOT;
const history = 4;
// Each player sends only its own controls. Repeat the previous three ticks so a short burst of
// datagram loss need not stall lockstep. Never fill a hole from the reference or a guessed input.
function packet(reference: Buffer, seat: number, last: number): Uint8Array {
	const start = Math.max(0, last - history + 1);
	const bytes = Buffer.alloc(4 + (last - start + 1) * width);
	bytes.writeUInt32LE(start);
	for (let tick = start; tick <= last; tick++) {
		const offset = (tick * 2 + seat) * width;
		reference.copy(bytes, 4 + (tick - start) * width, offset, offset + width);
	}
	return new Uint8Array(bytes);
}

it.skipIf(!root)(
	"replays both Crimson co-op seats through dropped datagrams and room transitions",
	async () => {
		const reference = crimson("inputs");
		expect(reference.length).toBe(ticks * 2 * width);
		const network = await nativePlayNetwork();
		try {
			const fixture = await creatorDeliveryRoom({ profile: "settlement", network, peerIds: network.peerIds });
			const peers = [await fixture.open(0), await fixture.open(1)] as const;
			const [creator, writer] = peers;
			const remote = [new Map<number, Buffer>(), new Map<number, Buffer>()] as const;
			const errors: string[] = [];
			const lag: number[] = [];
			let origin = 0;
			const channels = new Map<number, EphemeralChannel>();
			const channelFor = (seat: number): EphemeralChannel => {
				const channel = required(peers[seat]).room.openEphemeral({
					maxMessageBytes: 512,
					maxSequencedKeys: 1,
					maxSequencedSenders: 2,
				});
				if (channels.get(seat) !== channel) {
					channels.set(seat, channel);
					channel.subscribe(({ payload }) => {
						const frame = Buffer.from(payload);
						if (frame.length < 4 + width || frame.length > 4 + width * history || (frame.length - 4) % width !== 0) {
							errors.push("invalid frame length " + frame.length);
							return;
						}
						const received = required(remote[seat]);
						for (let offset = 4, tick = frame.readUInt32LE(); offset < frame.length; offset += width, tick++) {
							const input = frame.subarray(offset, offset + width);
							const previous = received.get(tick);
							if (tick >= ticks || (previous && !previous.equals(input))) errors.push("conflict at tick " + tick);
							if (!previous) lag.push(performance.now() - origin - tick * tickMs);
							received.set(tick, input);
						}
					});
				}
				return channel;
			};
			// Keep the production channel, sequence checks and room authority. Only the raw datagram
			// boundary is controlled. Lose two consecutive frames and inject a late copy after recovery.
			const send = network.raw.send.bind(network.raw);
			const counts = new Map<string, number>();
			const late = new Map<string, Uint8Array>();
			let drops = 0,
				lateFrames = 0;
			network.raw.send = (sender, route, targets, bytes): boolean => {
				const n = (counts.get(sender) ?? 0) + 1;
				counts.set(sender, n);
				if (n % 53 === 15 || n % 53 === 16) {
					late.set(sender, bytes.slice());
					drops++;
					return true;
				}
				const sent = send(sender, route, targets, bytes);
				const stale = late.get(sender);
				if (stale) {
					for (const target of targets) network.raw.inject(target, route, sender, stale);
					late.delete(sender);
					lateFrames++;
				}
				return sent;
			};
			const place = async (epoch: number): Promise<void> => {
				await writer.room.issue({ action: "placeBlock", id: "tick-" + epoch, kind: "stone", x: epoch + 1, y: 1 });
				expect(await eventually(() => creator.room.projection().blocks.length === epoch + 1, 10000)).toBe(true);
			};
			await place(0);
			const exchange = async (tick: number): Promise<void> => {
				const pair = [channelFor(0), channelFor(1)];
				await Promise.all(
					pair.map((channel, seat) =>
						channel.publish({ class: "unreliable-sequenced", key: "controls", payload: packet(reference, seat, tick) })
					)
				);
			};
			const rollover = async (epoch: number): Promise<void> => {
				if (epoch > 1) await place(epoch - 1);
				expect((await creator.room.sealEpoch()).ok).toBe(true);
				await creator.room.adoptCreatorSuccessor();
				expect(creator.room.authority()?.epoch).toBe(epoch);
				expect(writer.room.authority()?.epoch ?? 0).toBe(epoch - 1);
				await delay(80);
				const transfer = await settlementDelivery(fixture);
				Reflect.set(writer.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
				try {
					await writer.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
				} finally {
					for (const port of ports) {
						await port.close();
						ports.delete(port);
					}
				}
				expect(writer.room.authority()?.epoch).toBe(epoch);
			};
			let rolling: Promise<void> | undefined;
			let transitions = 0;
			let splitTicks = 0;
			origin = performance.now();
			try {
				for (let tick = 0; tick < ticks; tick++) {
					await delay(Math.max(0, origin + tick * tickMs - performance.now()));
					if (tick > 0 && tick % 400 === 0 && transitions < 4) {
						if (rolling) await rolling;
						rolling = rollover(++transitions).catch((error: unknown) => {
							errors.push(String(error));
						});
					}
					if (creator.room.authority()?.epoch !== writer.room.authority()?.epoch) splitTicks++;
					await exchange(tick);
				}
			} finally {
				await rolling;
			}
			console.log({ splitTicks, transitions, latency: latency(lag), errors });
			expect(splitTicks).toBeGreaterThan(0);
			expect(transitions).toBe(4);
			expect(drops).toBeGreaterThan(0);
			expect(lateFrames).toBeGreaterThan(0);
			expect(errors).toEqual([]);
			await eventually(() => remote.every((received) => received.size === ticks), 2000);
			for (const [seat, received] of remote.entries()) {
				const replay = Buffer.alloc(reference.length);
				for (let tick = 0; tick < ticks; tick++) {
					const offset = (tick * 2 + seat) * width;
					reference.copy(replay, offset, offset, offset + width);
					const input = received.get(tick);
					if (!input) throw new Error("Missing remote controls at seat " + seat + " tick " + tick);
					input.copy(replay, (tick * 2 + 1 - seat) * width);
				}
				console.log({ seat, drops, lateFrames, ticks, verification: crimson("verify", replay).toString() });
				expect(replay.equals(reference)).toBe(true);
			}
		} finally {
			await closeFixtures();
			expect(await network.close()).toEqual([]);
		}
	},
	150_000
);
