import { afterEach, expect, it, vi } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";
import type * as Binding from "../examples/v3-room/src/index.js";

// Owner decision 2026-11-22 (docs/realtime-latency/README.md, Track 50): the scheduled
// recovery-pool lull (`recoveryPoolScheduledLull`) is on by default on every host, not only in the
// browser binding's default layout. A session created without the option schedules one lull per
// close right after its adoption or install; an application that passes false opts out.
//
// Track X's settlement room on the Node SQLite host (Grid zone application, the creator and one
// Writer, an explicit storage host, so the binding adds nothing). The binding is wrapped only to
// pass `recoveryPoolScheduledLull: false` to both sessions in the opt-out case; otherwise the input
// reaches the SDK exactly as the application wrote it.

let optOut = false;
vi.mock("../examples/v3-room/src/index.js", async (importOriginal) => {
	const original = await importOriginal<typeof Binding>();
	return {
		...original,
		createV3RoomSession: (
			input: Parameters<typeof Binding.createV3RoomSession>[0]
		): ReturnType<typeof Binding.createV3RoomSession> =>
			original.createV3RoomSession(optOut ? { ...input, recoveryPoolScheduledLull: false } : input),
	};
});

const EPOCHS = 3;

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	optOut = false;
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Lull = Readonly<{ trigger: unknown; epoch: unknown; result: unknown }>;

/**
 * Plays EPOCHS rollovers (Track M's settlement transition: two moves per peer, each delivered
 * before the next, seal, adoption, install) with no explicit lull call, then waits for the room to
 * go quiet.
 * @returns Every `recovery-pool-lull` observation, in order.
 */
async function playWithoutExplicitLulls(): Promise<Lull[]> {
	const lulls: Lull[] = [];
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		if (event.kind === "recovery-pool-lull")
			lulls.push({ trigger: event.trigger, epoch: event.epoch, result: event.result });
	});
	const fixture = await readinessHoldRoom();
	const room = fixture as unknown as SettlementRoom;
	const creator = await fixture.open(0);
	const writer = await fixture.open(1);
	const peers = [creator, writer] as const;
	const delivered: (number | null)[] = [null, null];
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		for (let ordinal = 0; ordinal < 4; ordinal++) {
			const index = ordinal % 2;
			await required(peers[index]).room.issue({
				action: "placeBlock",
				id: `block-${index}-${ordinal >> 1}`,
				kind: "stone",
				x: epoch,
				y: index,
			});
			const rows = await fixture.publishedAfter(index, delivered[index] ?? null);
			await required(peers[1 - index]).receive(rows, index);
			delivered[index] = required(rows.at(-1)).commit.authorSequence;
		}
		await sleep(Number(process.env.TRACK_M_SETTLE_MS ?? 300));
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		const transfer = await settlementDelivery(room);
		Reflect.set(writer.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await writer.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
	}
	// A held scheduled lull is requested at the next admission or after a short host delay; give
	// the last epoch's lulls time to run and settle.
	for (let wait = 0; wait < 100 && lulls.filter((lull) => lull.epoch === EPOCHS).length < 2; wait++) await sleep(50);
	await sleep(500);
	return lulls;
}

it("a session created without the option schedules one lull per close, on both roles", async () => {
	const lulls = await playWithoutExplicitLulls();
	console.log(`SCHEDULED_LULL_DEFAULT ${JSON.stringify(lulls)}`);
	// Each adopted epoch: the creator's lull after its adoption and the Writer's after its install.
	for (let epoch = 1; epoch <= EPOCHS; epoch++)
		expect(
			lulls.filter((lull) => lull.epoch === epoch).map((lull) => lull.trigger),
			`scheduled lulls of epoch ${epoch}`
		).toEqual(["scheduled", "scheduled"]);
	expect(lulls.every((lull) => lull.trigger === "scheduled")).toBe(true);
}, 600_000);

// The session's scheduler emits one `recovery-pool-lull` observation for every lull it runs (and
// for an explicit call it answers), so none at all means no scheduler: the opt-out session lulls
// only when the application asks, as before the default changed.
it("an explicit recoveryPoolScheduledLull: false still opts out", async () => {
	optOut = true;
	const lulls = await playWithoutExplicitLulls();
	console.log(`SCHEDULED_LULL_OPT_OUT ${JSON.stringify(lulls)}`);
	expect(lulls).toEqual([]);
}, 600_000);
