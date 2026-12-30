import { encodeCanonical } from "@ts-drp/canonical";
import type * as Canonical from "@ts-drp/canonical";
import {
	createEphemeralChannel,
	decodeEntityDeltaBatch,
	decodeEphemeralFrame,
	encodeEntityDeltaBatch,
	encodeEphemeralFrame,
	type EphemeralChannel,
	type EphemeralChannelOptions,
	type EphemeralIngress,
} from "@ts-drp/ephemeral";
import type { createV3RoomSession, V3RoomHeadAuthority } from "@ts-drp/example-v3-room";
import type { DRPNode } from "@ts-drp/node";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createV3ZoneApi,
	type V3ZoneApi,
	ZONE_INVITED_MEMBER_LIMIT,
	type ZoneSnapshot,
	type ZoneTransientSnapshot,
} from "./v3-zone";
import { Keychain } from "../../../packages/keychain/dist/src/index.js";

function currentRoom(rooms: RoomProbe[]): RoomProbe {
	const room = rooms.at(-1);
	if (room === undefined) throw new Error("No Grid room has opened");
	return room;
}

type RoomInput = Parameters<typeof createV3RoomSession>[0];
interface RoomProbe {
	input: RoomInput;
	channel: EphemeralChannel;
	receive(ingress: EphemeralIngress): void;
	preview: ReturnType<typeof vi.fn>;
	issue: ReturnType<typeof vi.fn>;
	/** `reachable: false` is a room whose roster or link is not there yet: a publish has no recipient. */
	state: { authorized: boolean; epoch: number; reachable: boolean };
	sent: Uint8Array[];
}
interface RoomStub {
	objectId: string;
	roomId: string;
	invite: string;
	close(): Promise<undefined>;
	previewLatchedAcl: RoomProbe["preview"];
	openEphemeral(options: EphemeralChannelOptions): EphemeralChannel;
	issue: RoomProbe["issue"];
}
const probe: {
	history: Set<unknown>;
	historyEncodes: number;
	create: ((input: RoomInput) => RoomStub) | undefined;
} = vi.hoisted(() => ({
	history: new Set<unknown>(),
	historyEncodes: 0,
	create: undefined,
}));
vi.mock("@ts-drp/canonical", async (original) => {
	const actual = await original<typeof Canonical>();
	return {
		...actual,
		encodeCanonical: (
			...args: Parameters<typeof actual.encodeCanonical>
		): ReturnType<typeof actual.encodeCanonical> => {
			if (probe.history.has(args[0])) probe.historyEncodes++;
			return actual.encodeCanonical(...args);
		},
	};
});
vi.mock("@ts-drp/example-v3-room", async (original) => ({
	...(await original<Record<string, unknown>>()),
	createV3RoomSession: (input: RoomInput): Promise<RoomStub> => {
		if (probe.create === undefined) throw new Error("Missing Grid room factory");
		return Promise.resolve(probe.create(input));
	},
}));

const identities: Keychain[] = [],
	zones: V3ZoneApi[] = [];
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(zones.splice(0).map((zone) => zone.close()));
	await Promise.all(identities.splice(0).map((identity) => identity.stop()));
	probe.history.clear();
	probe.historyEncodes = 0;
	probe.create = undefined;
});
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
function authority(): V3RoomHeadAuthority {
	const unavailable = (): Promise<{ ok: false; reason: "unavailable" }> =>
		Promise.resolve({ ok: false as const, reason: "unavailable" as const });
	return {
		initialization: { kind: "create" },
		begin: unavailable,
		commit: unavailable,
		create: unavailable,
		migrate: unavailable,
		read: unavailable,
	};
}
async function fixture(transient = true): Promise<{
	zone: V3ZoneApi;
	full: ZoneSnapshot[];
	positions: ZoneTransientSnapshot[];
	rooms: RoomProbe[];
	project(acceptedDigests: readonly string[], blocks?: ZoneSnapshot["blocks"]): void;
	deliver(sequence: number, x: number, payload?: Uint8Array, selected?: RoomProbe, sender?: string): void;
}> {
	const keychain = new Keychain({ private_key_seed: "grid-transient-presentation-owner" });
	await keychain.start();
	identities.push(keychain);
	const other = new Keychain({ private_key_seed: "grid-transient-presentation-recipient" });
	await other.start();
	identities.push(other);
	const full: ZoneSnapshot[] = [],
		positions: ZoneTransientSnapshot[] = [],
		rooms: RoomProbe[] = [];
	probe.create = (input): RoomStub => {
		let receive!: (ingress: EphemeralIngress) => void;
		const sent: Uint8Array[] = [];
		const state = { authorized: true, epoch: 0, reachable: true },
			preview = vi.fn(() => ({ current: { epoch: state.epoch } })),
			issue = vi.fn(() => Promise.resolve(undefined));
		const port: Parameters<typeof createEphemeralChannel>[0] = {
			localPeerId: "creator",
			authorizedPeers: () => ["recipient"],
			isAuthorized: () => state.authorized,
			maxEnvelopeBytes: () => 65_536,
			onMessage: (listener) => {
				receive = listener;
				return (): undefined => undefined;
			},
			send: ({ bytes }) => {
				if (state.reachable) sent.push(bytes);
				return Promise.resolve(state.reachable);
			},
		};
		let channel: EphemeralChannel | undefined;
		// The limits are the ones Grid asks for; this fixture's frames are the plain, unversioned kind.
		const openEphemeral = ({
			maxMessageBytes,
			maxSequencedKeys,
			maxSequencedSenders,
		}: EphemeralChannelOptions): EphemeralChannel => {
			if (channel !== undefined) return channel;
			channel = createEphemeralChannel(port, { maxMessageBytes, maxSequencedKeys, maxSequencedSenders });
			rooms.push({ input, channel, receive: (ingress) => receive(ingress), preview, issue, state, sent });
			return channel;
		};
		return {
			objectId: input.objectId,
			roomId: "a".repeat(64),
			invite:
				typeof input.creatorInvite === "string"
					? input.creatorInvite
					: hex(encodeCanonical({ ...input.creatorInvite, kind: "ts-drp-example-v3-room-creator-invite", version: 1 })),
			close: (): Promise<undefined> => Promise.resolve(undefined),
			previewLatchedAcl: preview,
			openEphemeral,
			issue,
		};
	};
	const node = {
		keychain,
		networkNode: { peerId: "creator" },
		ephemeralUnreliableWebRtcSnapshot: vi.fn(() => undefined),
	} as unknown as DRPNode;
	const zone = createV3ZoneApi(
		node,
		(snapshot) => full.push(snapshot),
		authority,
		undefined,
		transient ? (snapshot): number => positions.push(snapshot) : undefined
	);
	zones.push(zone);
	// Use the application's own enrollment encoder, avoiding fixture wire guesses.
	const recipient = createV3ZoneApi(
		{
			keychain: other,
			networkNode: { peerId: "recipient" },
			ephemeralUnreliableWebRtcSnapshot: () => undefined,
		} as unknown as DRPNode,
		() => undefined,
		authority
	);
	zones.push(recipient);
	await zone.create(recipient.snapshot().enrollment);
	const project = (acceptedDigests: readonly string[], blocks: ZoneSnapshot["blocks"] = Object.freeze([])): void => {
		probe.history.add(acceptedDigests);
		const value = Object.freeze({
			acceptedDigests,
			blocks,
			outcomes: Object.freeze([]),
			creatorAuthor: keychain.localAuthorId,
			creatorPeerId: "creator",
			roster: Object.freeze([]),
			transportPeerAuthors: Object.freeze([]),
			writerAuthors: Object.freeze([]),
		}) as never;
		const { input } = currentRoom(rooms);
		input.onProjection(value);
		// As the room does: its view follows every projection, the same one while no own move is pending.
		input.onViewProjection?.(value, Object.freeze([]));
	};
	const deliver = (
		sequence: number,
		x: number,
		payload?: Uint8Array,
		selected = currentRoom(rooms),
		sender = "recipient"
	): void =>
		selected.receive({
			sender,
			bytes: encodeEphemeralFrame({
				class: "unreliable-sequenced",
				key: sender,
				sequence,
				start: 1,
				payload: payload ?? encodeEntityDeltaBatch([{ entityId: 0, sequence, x, y: 2 }]),
			}),
		});
	return { zone, full, positions, rooms, project, deliver };
}

describe("Grid transient presentation owner", () => {
	it("moves and receives without durable history encoding, ACL preview or full projection notification", async () => {
		const f = await fixture(),
			history = Object.freeze(["c".repeat(64)]);
		f.project(history);
		const before = probe.historyEncodes,
			room = f.rooms[0];
		room.preview.mockClear();
		f.full.length = 0;
		for (let i = 0; i < 5; i++) {
			f.zone.move(1, 0);
			f.deliver(i + 1, i);
		}
		expect(f.positions).toHaveLength(10);
		expect(f.full).toHaveLength(0);
		expect(room.preview).not.toHaveBeenCalled();
		expect(room.issue).not.toHaveBeenCalled();
		expect(probe.historyEncodes).toBe(before);
		expect(f.positions.at(-1)?.transientPositions.creator).toEqual({ x: 5, y: 0 });
		expect(f.positions.at(-1)?.transientPositions.recipient).toEqual({ x: 4, y: 2 });
		expect(() => {
			(f.positions[0].transientPositions.creator as { x: number }).x = 999;
		}).toThrow();
		expect(f.zone.snapshot().transientPositions.creator).toEqual({ x: 5, y: 0 });
	});

	it("updates durable facts only on projection installation while explicit snapshots keep current context fresh", async () => {
		const f = await fixture(),
			first = Object.freeze(["c".repeat(64)]),
			second = Object.freeze(["c".repeat(64), "d".repeat(64)]);
		f.project(first);
		const a = f.zone.snapshot();
		expect(probe.historyEncodes).toBe(1);
		f.rooms[0].state.epoch = 4;
		const b = f.zone.snapshot();
		expect(b.outcomeContext?.epoch).toBe(4);
		expect(b.acceptedOperationDigest).toBe(a.acceptedOperationDigest);
		f.project(second);
		const c = f.zone.snapshot();
		expect(c.acceptedOperationDigest).not.toBe(a.acceptedOperationDigest);
		expect(c.durableVertexCount).toBe(2);
		expect(probe.historyEncodes).toBe(2);
	});

	it("preserves sequenced stale/refusal behavior and prevents closed-channel callbacks repainting same-room reopen", async () => {
		const f = await fixture();
		f.deliver(3, 30);
		const count = f.positions.length;
		f.deliver(2, 20);
		f.deliver(3, 31);
		f.deliver(4, 40, Uint8Array.of(255));
		expect(f.positions).toHaveLength(count);
		expect(f.rooms[0].channel.stats().stale).toBe(2);
		f.rooms[0].state.authorized = false;
		f.deliver(5, 50);
		expect(f.positions).toHaveLength(count);
		expect(f.rooms[0].channel.stats().unauthorized).toBe(1);
		const invite = f.zone.snapshot().invite,
			old = f.rooms[0];
		await f.zone.close();
		await f.zone.join(invite);
		const reopened = f.zone.snapshot();
		old.state.authorized = true;
		f.deliver(100, 100, undefined, old);
		expect(f.zone.snapshot().transientPositions).toEqual({});
		expect(reopened.zoneId).toBe(f.positions[0].zoneId);
		f.deliver(1, 1);
		expect(f.zone.snapshot().transientPositions.recipient).toEqual({ x: 1, y: 2 });
	});

	it("shows every other player of a full zone", async () => {
		const f = await fixture();
		const others = Array.from({ length: ZONE_INVITED_MEMBER_LIMIT }, (_, index) => `player-${String(index)}`);
		others.forEach((player, index) => f.deliver(1, index, undefined, undefined, player));
		expect(f.zone.snapshot().transientPositions).toEqual(
			Object.fromEntries(others.map((player, index) => [player, { x: index, y: 2 }]))
		);
		expect(currentRoom(f.rooms).channel.stats().overLimit).toBe(0);
	});

	it("invites no more players than it can show", async () => {
		const f = await fixture();
		await f.zone.close();
		await expect(f.zone.create(Array(ZONE_INVITED_MEMBER_LIMIT + 1).fill("00"))).rejects.toThrow(
			"member enrollment count differs"
		);
	});

	it("preserves full projection notifications for consumers without a transient observer", async () => {
		const f = await fixture(false),
			before = f.full.length;
		f.zone.move(1, 0);
		f.deliver(1, 4);
		expect(f.full).toHaveLength(before + 2);
		expect(f.positions).toHaveLength(0);
		expect(() => f.zone.move(0.5, 0)).toThrow("integer range");
	});

	describe("repeats the local position, because one packet can be lost or have no recipient yet", () => {
		const sentPositions = (room: RoomProbe): Array<{ x: number; y: number }> =>
			room.sent.map((bytes) => {
				const [entity] = decodeEntityDeltaBatch(decodeEphemeralFrame(bytes).payload);
				return { x: entity.x, y: entity.y };
			});
		const quiet = async (): Promise<Awaited<ReturnType<typeof fixture>>> => {
			const f = await fixture();
			vi.useFakeTimers();
			return f;
		};

		it("delivers a move made before anyone was reachable, without another key press", async () => {
			const f = await quiet(),
				room = currentRoom(f.rooms);
			room.state.reachable = false;
			f.zone.move(1, 0);
			await vi.advanceTimersByTimeAsync(200);
			expect(room.sent).toHaveLength(0);
			room.state.reachable = true;
			await vi.advanceTimersByTimeAsync(50);
			expect(sentPositions(room)).toEqual([{ x: 1, y: 0 }]);
		});

		it("answers a newly seen player quickly and settles to one packet every two seconds", async () => {
			const f = await quiet(),
				room = currentRoom(f.rooms);
			f.zone.move(1, 0);
			await vi.advanceTimersByTimeAsync(20_000);
			room.sent.length = 0;
			await vi.advanceTimersByTimeAsync(20_000);
			expect(room.sent).toHaveLength(10);
			f.deliver(1, 7);
			room.sent.length = 0;
			await vi.advanceTimersByTimeAsync(250);
			expect(sentPositions(room)).toEqual([{ x: 1, y: 0 }]);
			f.deliver(2, 8);
			await vi.advanceTimersByTimeAsync(499);
			expect(room.sent).toHaveLength(1);
		});

		it("says nothing for a player that never moved, nor after the zone closes", async () => {
			const f = await quiet(),
				room = currentRoom(f.rooms);
			f.deliver(1, 7);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(room.sent).toHaveLength(0);
			f.zone.move(1, 0);
			await f.zone.close();
			room.sent.length = 0;
			await vi.advanceTimersByTimeAsync(10_000);
			expect(room.sent).toHaveLength(0);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("does not repaint for a repeat of a position already shown", async () => {
			const f = await fixture();
			f.deliver(1, 7);
			const count = f.positions.length;
			f.deliver(2, 7);
			expect(f.positions).toHaveLength(count);
			f.deliver(3, 8);
			expect(f.positions).toHaveLength(count + 1);
		});

		it("always shows the last position within one steady interval of the network healing", async () => {
			const step = fc.oneof(
				fc.record({ dx: fc.integer({ min: -1, max: 1 }), dy: fc.integer({ min: -1, max: 1 }) }),
				fc.record({ reachable: fc.boolean() }),
				fc.record({ waitMs: fc.integer({ min: 0, max: 5_000 }) })
			);
			await fc.assert(
				fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
					vi.useRealTimers();
					const f = await quiet(),
						room = currentRoom(f.rooms);
					let x = 1,
						y = 0;
					f.zone.move(1, 0);
					for (const next of steps) {
						if ("dx" in next) {
							f.zone.move(next.dx, next.dy);
							x += next.dx;
							y += next.dy;
						} else if ("reachable" in next) room.state.reachable = next.reachable;
						else await vi.advanceTimersByTimeAsync(next.waitMs);
					}
					await vi.advanceTimersByTimeAsync(0);
					room.state.reachable = true;
					room.sent.length = 0;
					await vi.advanceTimersByTimeAsync(2_000);
					expect(sentPositions(room).at(-1)).toEqual({ x, y });
				}),
				{ numRuns: 50 }
			);
		});
	});
});
