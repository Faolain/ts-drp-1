import { afterEach, beforeEach, expect, it } from "vitest";

import { closeFixtures, installEnvironment } from "./fixtures/track-m/room-retention-fixture.js";
import { stable } from "./fixtures/track-m/room-retention-probe.js";
import { settlementRoom, settlementTransition } from "./fixtures/track-m/settlement-room.js";

// A settlement recipient holds one target per native publication row. Both the
// ledger planner and the stage-1 acquisition must accept that shape, including
// the pass after an old generation carrying a retained cut becomes historical.

type Event = Readonly<Record<string, unknown>>;
const ledger: Event[] = [];
const shadows: Event[] = [];
let restore: (() => void) | undefined;
beforeEach(() => {
	ledger.length = 0;
	shadows.length = 0;
	restore = installEnvironment((event) => {
		if (event.kind === "room-retention-ledger") ledger.push(event);
		if (event.kind === "room-retention-ledger-shadow") shadows.push(event);
	});
});
afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__roomRetentionLedgerMode");
	restore?.();
	expect(await closeFixtures()).toEqual([]);
});

const EPOCHS = 8;

// At the first full recovery window (epoch 7), a lull can leave an unprotected
// journal header at its edge. The same lull takes another pass to retire that
// header. Earlier epochs can settle in one pass, and an unchanged settled lull
// returns immediately. Exercise the real repeat path at the window edge.
it("the ledger plans a repeat pass for a settlement-v1 recipient at the full recovery window", async () => {
	Reflect.set(globalThis, "__roomRetentionLedgerMode", "shadow");
	const fixture = await settlementRoom({ retention: true, name: "m2-native-repeat-pass" });
	const peers = [await fixture.open(0), await fixture.open(1)] as const;
	const delivered: (number | null)[] = [null, null];
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		await settlementTransition(fixture, peers, delivered, epoch);
		await peers[0].room.maintainRecoveryPool();
		await peers[1].room.maintainRecoveryPool();
	}
	await fixture.stop(peers[1]);
	await fixture.stop(peers[0]);
	const dropped = ledger.filter((event) => event.role === "recipient" && event.action === "dropped");
	expect(dropped.map(stable), "recipient ledger dropped at a boundary").toEqual([]);
	for (const shadow of shadows) expect(shadow, stable(shadow)).toMatchObject({ equal: true });
	// Both passes of one recipient boundary compared: the repeat pass is the ledger's too.
	const perEpoch = new Map<unknown, number>();
	for (const shadow of shadows.filter((shadow) => shadow.role === "recipient"))
		perEpoch.set(shadow.epoch, (perEpoch.get(shadow.epoch) ?? 0) + 1);
	expect(
		[...perEpoch.values()].some((count) => count >= 2),
		stable(Object.fromEntries(perEpoch))
	).toBe(true);
}, 3_600_000);

it(`the ledger planner plans a settlement-v1 recipient's native-publication boundary (${EPOCHS} epochs)`, async () => {
	Reflect.set(globalThis, "__roomRetentionLedgerMode", "shadow");
	const fixture = await settlementRoom({ retention: true, name: "m2-native-publication" });
	const peers = [await fixture.open(0), await fixture.open(1)] as const;
	const delivered: (number | null)[] = [null, null];
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		await settlementTransition(fixture, peers, delivered, epoch);
		await peers[0].room.maintainRecoveryPool();
		await peers[1].room.maintainRecoveryPool();
	}
	await fixture.stop(peers[1]);
	await fixture.stop(peers[0]);
	const refused = ledger.filter(
		(event) => event.role === "recipient" && String(event.reason ?? "").startsWith("refused:")
	);
	expect(refused.map(stable), "recipient ledger boundaries refused instead of planned or declined").toEqual([]);
	for (const shadow of shadows) expect(shadow, stable(shadow)).toMatchObject({ equal: true });
	expect(shadows.filter((shadow) => shadow.role === "recipient").length).toBeGreaterThanOrEqual(1);
}, 3_600_000);
