import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type * as Ephemeral from "../src/index.js";

// A sender counts its packets from 1 every time it starts: on a page reload, and when a channel is
// reopened within a page. Receivers keep running, so they must follow the new count at once, without
// taking anything twice that they already took from an earlier start.

type EphemeralModule = typeof Ephemeral;
type EphemeralChannel = Ephemeral.EphemeralChannel;
type EphemeralIngress = Ephemeral.EphemeralIngress;
type Wire = "plain" | 3 | 4;

const SENDER = "peer-s";
const RECEIVER = "peer-r";
/** How many starts of one sender a receiver tells apart. */
const STARTS_KEPT = 4;
const PAGES = 12;
const WIRES: readonly Wire[] = ["plain", 3, 4];
const RATE = { burstMessages: 1_000, messagesPerSecond: 1_000 } as const;

/** Every page load runs the module afresh, so no start can lean on what an earlier one remembers. */
const pages: EphemeralModule[] = [];
let now = 1_700_000_000_000;

beforeAll(async () => {
	for (let index = 0; index < PAGES; index += 1) {
		vi.resetModules();
		pages.push(await import("../src/index.js"));
	}
	vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterAll(() => {
	vi.restoreAllMocks();
});
beforeEach(() => {
	now += 1_000_000_000;
});

function digest(value: number): string {
	return (value % 256).toString(16).padStart(2, "0").repeat(32);
}

interface Packet {
	readonly bytes: Uint8Array;
	readonly label: string;
}

class Link {
	readonly delivered: string[] = [];
	readonly sent: Uint8Array[] = [];
	senderEpoch = 1;
	receiverEpoch = 1;
	readonly receiver: EphemeralChannel;
	#listener: ((ingress: EphemeralIngress) => void) | undefined;
	readonly #loadedAt = new Set<number>();
	#pagesOpened = 0;
	#label = 0;

	constructor(readonly wire: Wire) {
		this.receiver = this.#open(pages[0], RECEIVER, SENDER, () => this.receiverEpoch);
		this.receiver.subscribe(({ payload }) => {
			this.delivered.push(new TextDecoder().decode(payload));
		});
	}

	#open(page: EphemeralModule | undefined, local: string, remote: string, epoch: () => number): EphemeralChannel {
		if (page === undefined) throw new Error("no page left");
		const plain = {
			authorizedPeers: (): string[] => [remote],
			isAuthorized: (): boolean => true,
			localPeerId: local,
			maxEnvelopeBytes: (): number => 1_024,
			onMessage: (listener: (ingress: EphemeralIngress) => void): (() => void) => {
				if (local === RECEIVER) this.#listener = listener;
				return (): void => undefined;
			},
			send: ({ bytes }: { readonly bytes: Uint8Array }): Promise<boolean> => {
				this.sent.push(bytes.slice());
				return Promise.resolve(true);
			},
		};
		const bound = {
			...plain,
			authorForPeer: (peerId: string): string => `author-${peerId}`,
			currentAuthority: (): Ephemeral.EphemeralAuthorityContextInput => ({
				aclDigest: digest(epoch() * 2),
				anchorDigest: digest(epoch() * 2 + 1),
				epoch: epoch(),
				objectId: "restart-room",
			}),
			isCurrentWriter: (): boolean => true,
			onPeerDisconnect: (): (() => void) => (): void => undefined,
		};
		return page.createEphemeralChannel(this.wire === "plain" ? plain : bound, {
			maxMessageBytes: 512,
			maxSequencedKeys: 2,
			maxSequencedSenders: 2,
			receiveRateLimit: RATE,
			...(this.wire === "plain" ? {} : { wireVersion: this.wire }),
		});
	}

	// Load the sender's page; an earlier one stays open unless the caller closes it.
	load(): EphemeralChannel {
		this.#pagesOpened += 1;
		// No two loads share a millisecond here: only a random number would tell those apart.
		do now += 1;
		while (this.#loadedAt.has(now));
		this.#loadedAt.add(now);
		return this.reopen(pages[this.#pagesOpened]);
	}

	reopen(page: EphemeralModule | undefined): EphemeralChannel {
		return this.#open(page, SENDER, RECEIVER, () => this.senderEpoch);
	}

	// Send one packet and return its bytes and label; it does not arrive until `arrive` is called.
	async send(page: EphemeralChannel, key = "position"): Promise<Packet> {
		this.#label += 1;
		const label = `m${this.#label}`;
		await page.publish({ class: "unreliable-sequenced", key, payload: new TextEncoder().encode(label) });
		const bytes = this.sent.at(-1);
		if (bytes === undefined) throw new Error("nothing was sent");
		return { bytes, label };
	}

	// Let a packet arrive; true when the receiver passed it on.
	arrive({ bytes }: Packet): boolean {
		const before = this.delivered.length;
		this.#listener?.({ bytes: bytes.slice(), sender: SENDER });
		return this.delivered.length > before;
	}
}

describe.each(WIRES)("a sender that starts again (wire %s)", (wire) => {
	it("is heard from its first packet after a reload, without repeating the earlier start", async () => {
		const link = new Link(wire);
		const first = link.load();
		const earlier: Packet[] = [];
		for (let index = 0; index < 100; index += 1) earlier.push(await link.send(first));
		for (const packet of earlier) expect(link.arrive(packet)).toBe(true);
		const late = await link.send(first);
		first.close();

		const second = link.load();
		expect(link.arrive(await link.send(second))).toBe(true);
		for (const packet of earlier) expect(link.arrive(packet)).toBe(false);
		// The last packet of the closed page was still on its way. It is new, and it silences nobody.
		expect(link.arrive(late)).toBe(true);
		expect(link.arrive(late)).toBe(false);
		expect(link.arrive(await link.send(second))).toBe(true);
	});

	it("is heard when its clock was set back between the two loads", async () => {
		const link = new Link(wire);
		const first = link.load();
		for (let index = 0; index < 5; index += 1) link.arrive(await link.send(first));
		now -= 3_600_000;
		expect(link.arrive(await link.send(link.load()))).toBe(true);
	});

	it("is heard from two pages that are open at the same time", async () => {
		const link = new Link(wire);
		const tabs = [link.load(), link.load()];
		for (let round = 0; round < 5; round += 1) {
			for (const tab of tabs) expect(link.arrive(await link.send(tab))).toBe(true);
		}
	});

	it("is heard when a page closes its channel and opens another", async () => {
		const link = new Link(wire);
		for (let round = 0; round < 10; round += 1) {
			const channel = link.reopen(pages[1]);
			for (let index = 0; index < 3; index += 1) expect(link.arrive(await link.send(channel))).toBe(true);
			channel.close();
		}
	});

	it("takes a bounded amount of memory, and nothing twice, however often it starts", async () => {
		const link = new Link(wire);
		const packets: Packet[] = [];
		for (let index = 0; index < PAGES - 1; index += 1) {
			now += 1_000;
			const page = link.load();
			const packet = await link.send(page);
			packets.push(packet);
			expect(link.arrive(packet)).toBe(true);
			page.close();
		}
		expect(link.receiver.stats().remoteSequencedKeys).toBe(STARTS_KEPT);
		for (const packet of packets) expect(link.arrive(packet)).toBe(false);
	});
});

describe.each([3, 4] as const)("a sender with more starts than a receiver keeps (wire %s)", (wire) => {
	it("has nothing taken twice after the receiver follows it into the next epoch", async () => {
		const link = new Link(wire);
		const tabs = Array.from({ length: STARTS_KEPT + 2 }, () => link.load());
		// The sender moves on first, so its packets already carry the epoch the receiver is about to enter.
		link.senderEpoch = 2;
		const packets: Packet[] = [];
		for (const tab of tabs) packets.push(await link.send(tab));
		for (const packet of packets) expect(link.arrive(packet)).toBe(true);
		link.receiverEpoch = 2;
		const newest = tabs.at(-1);
		if (newest === undefined) throw new Error("no page");
		expect(link.arrive(await link.send(newest))).toBe(true);
		for (const packet of packets) expect(link.arrive(packet)).toBe(false);
	});

	it("is heard again from the next epoch on when its clock was set back", async () => {
		const link = new Link(wire);
		for (let index = 0; index < STARTS_KEPT + 2; index += 1) {
			now += 1_000;
			expect(link.arrive(await link.send(link.load()))).toBe(true);
		}
		now -= 3_600_000;
		const page = link.load();
		expect(link.arrive(await link.send(page))).toBe(false);
		link.senderEpoch = 2;
		link.receiverEpoch = 2;
		expect(link.arrive(await link.send(page))).toBe(true);
		expect(link.arrive(await link.send(link.load()))).toBe(true);
	});
});

it("adds 7 bytes to a sequenced v4 packet and none to the others", async () => {
	const link = new Link(4);
	const page = link.load();
	const { bytes, label } = await link.send(page, "k");
	// version, flags, context tag, epoch, start, sequence, key length, key, payload
	expect(bytes.byteLength).toBe(1 + 1 + 32 + 1 + 7 + 1 + 1 + 1 + label.length);
	await page.publish({ class: "unreliable-unordered", key: null, payload: new Uint8Array(3) });
	expect(link.sent.at(-1)?.byteLength).toBe(1 + 1 + 32 + 1 + 3);
	expect(page.maxEnvelopeBytes?.("unreliable-sequenced")).toBe(512 - (1 + 1 + 32 + 1 + 7 + 1 + 1));
});

const action = fc.oneof(
	{
		weight: 8,
		arbitrary: fc.record({
			kind: fc.constant("send" as const),
			fate: fc.constantFrom("arrives", "arrives", "lost", "late"),
			key: fc.constantFrom("a", "b"),
			page: fc.nat(PAGES),
		}),
	},
	{ weight: 5, arbitrary: fc.record({ kind: fc.constant("replay" as const), packet: fc.nat(100) }) },
	{
		weight: 3,
		arbitrary: fc.record({
			kind: fc.constant("load" as const),
			clock: fc.constantFrom(0, 0, 5_000, -3, -5_000),
			closeOthers: fc.boolean(),
		}),
	},
	{ weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("sender-epoch" as const, "receiver-epoch" as const) }) }
);

it.each(WIRES)(
	"hears every start at once and takes nothing twice under loss, reordering and epochs (wire %s)",
	async (wire) => {
		const covered = { epochs: 0, manyStarts: 0, replays: 0, restarts: 0 };
		await fc.assert(
			fc.asyncProperty(fc.array(action, { maxLength: 60, minLength: 10, size: "max" }), async (actions) => {
				now += 1_000_000_000;
				const link = new Link(wire);
				let open = [link.load()];
				let starts = 1;
				let clockWentBack = false;
				const packets: Packet[] = [];
				const hearNewest = async (key: string): Promise<void> => {
					const newest = open.at(-1);
					if (newest === undefined) return;
					const packet = await link.send(newest, key);
					packets.push(packet);
					const heard = link.arrive(packet);
					// A page that loaded in the next epoch can't be understood by a receiver that has not got
					// there yet. Otherwise its packet passes, unless the receiver gave up a later clock's start.
					const understood = wire === "plain" || link.receiverEpoch >= link.senderEpoch;
					if (understood && (!clockWentBack || starts <= STARTS_KEPT)) expect(heard).toBe(true);
				};
				for (const step of actions) {
					if (step.kind === "send") {
						if (step.fate === "arrives") await hearNewest(step.key);
						else {
							const page = open[step.page % open.length];
							if (page === undefined) continue;
							const packet = await link.send(page, step.key);
							if (step.fate === "late") packets.push(packet);
						}
					} else if (step.kind === "replay") {
						const packet = packets[step.packet % Math.max(1, packets.length)];
						if (packet !== undefined) {
							covered.replays += 1;
							link.arrive(packet);
						}
					} else if (step.kind === "load") {
						if (starts >= PAGES - 1) continue;
						if (step.clock < 0) clockWentBack = true;
						now += step.clock;
						if (step.closeOthers) {
							for (const page of open) page.close();
							open = [];
						}
						open.push(link.load());
						starts += 1;
						covered.restarts += 1;
						if (starts > STARTS_KEPT) covered.manyStarts += 1;
						await hearNewest("a");
					} else if (step.kind === "sender-epoch" && link.senderEpoch <= link.receiverEpoch) {
						link.senderEpoch += 1;
						covered.epochs += 1;
					} else if (step.kind === "receiver-epoch" && link.receiverEpoch <= link.senderEpoch) {
						link.receiverEpoch += 1;
						// A channel looks at the room's epoch when it sends or receives something.
						await link.receiver.publish({ class: "unreliable-unordered", key: null, payload: new Uint8Array() });
						covered.epochs += 1;
					}
					expect(new Set(link.delivered).size).toBe(link.delivered.length);
				}
				expect(link.receiver.stats().remoteSequencedKeys).toBeLessThanOrEqual(STARTS_KEPT * 2);
			}),
			{ numRuns: 300, seed: 20_261_224 }
		);
		for (const count of Object.values(covered)) expect(count).toBeGreaterThan(300);
	}
);

describe("an AOI sender that starts again", () => {
	const entities = (x: number): { entityId: number; sequence: number; x: number; y: number }[] => [
		{ entityId: 1, sequence: 0, x, y: 0 },
	];

	it("is shown from its first batch, and a late batch of the earlier start is not taken twice", () => {
		const receiver = pages[0]?.createAoiProjectionReceiver({ authorityGeneration: 1 });
		if (receiver === undefined) throw new Error("no page");
		const ingest = (bytes: Uint8Array | undefined): boolean =>
			receiver.ingest({ authorityGeneration: 1, bytes: bytes ?? new Uint8Array(), receivedAtMs: 1 });
		const load = (page: number): ((sequence: number) => Uint8Array | undefined) => {
			// As in Link.load, no two loads share a millisecond.
			now += 1;
			const sender = pages[page]?.createAoiProjectionSender({ generation: 1, maxPayloadBytes: 512 });
			return (sequence) => sender?.encode({ entities: entities(page * 100 + sequence), sequence })[0];
		};
		const first = load(1);
		const earlier = Array.from({ length: 40 }, (_, sequence) => first(sequence));
		for (const bytes of earlier) expect(ingest(bytes)).toBe(true);
		const second = load(2);
		expect(ingest(second(0))).toBe(true);
		expect(receiver.snapshot().entities).toMatchObject([{ x: 200 }]);
		for (const bytes of earlier) expect(ingest(bytes)).toBe(false);
		expect(receiver.snapshot().entities).toMatchObject([{ x: 200 }]);
		expect(ingest(second(1))).toBe(true);
		expect(receiver.snapshot().entities).toMatchObject([{ x: 201 }]);
	});
});
