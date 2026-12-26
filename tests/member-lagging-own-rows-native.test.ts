import { decodeCanonical } from "@ts-drp/canonical";
import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, hex, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { type ReadinessHoldPeer, readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// A member whose changes keep missing the creator (it is always an epoch or more behind, as when both
// write without pause) must follow for good: its own old rows never end its session, and every change
// it was allowed to make lands exactly once when it catches up.
//
// - Skipping: resolved rows wait for retirement one install after the other, and here each install is
//   several epochs. The recovery certificate must not be asked for the epochs they were signed in.
// - Never idle: each install knows of a newer checkpoint, so it leaves its replacements to the next one
//   (rule R). A change past the settlement window must still leave its old epoch: given back, or, when the
//   hand-back records are full, signed again now.
//   Before the fix, both: RECOVERY_DEPENDENCY_ANCHOR_UNCOVERED, and the room session closed.
// - Interrupted clean-up: the clean-up between two checkpoints runs in steps, and the next install comes after
//   its first step every time. The install must finish it. Before the fix the closed journal scopes piled up
//   until "journal retirement refused: malformed-input" refused every install.

afterEach(async () => {
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const valueOf = (row: DurableIssuanceOutboxRecord): { epoch: number; operation: { id?: unknown } } =>
	decodeCanonical(row.commit.envelope.canonicalPreimageBytes) as { epoch: number; operation: { id?: unknown } };

interface Lag {
	readonly installs: number;
	/** Epochs the creator closes between two installs of the member. */
	stride(install: number): number;
	/** The member's changes after each install (refused ones are not counted), and their id's length. */
	readonly moves: number;
	readonly idLength: number;
	/** Whether each install already knows of a newer checkpoint. */
	readonly newerKnown: boolean;
}

/**
 * Runs a member that never reaches the creator, then lets it catch up.
 * @param lag - The member's pace.
 */
async function lagThenCatchUp(lag: Lag): Promise<void> {
	const fixture = await readinessHoldRoom({
		scheduledLull: false,
		parameters: { maxApplicationStateBytes: 131_072 },
	});
	const creator = await fixture.open(0);
	const member = await fixture.open(1);
	const cursor: (number | null)[] = [null, null];
	const publishedSince = async (index: number): Promise<DurableIssuanceOutboxRecord[]> => {
		const all: DurableIssuanceOutboxRecord[] = [];
		for (;;) {
			const page = await fixture.publishedAfter(index, cursor[index] ?? null);
			if (page.length === 0) return all;
			all.push(...page);
			cursor[index] = required(page.at(-1)).commit.authorSequence;
		}
	};
	const epochOf = (peer: ReadinessHoldPeer): number => peer.room.authority()?.epoch ?? 0;
	const sent: DurableIssuanceOutboxRecord[] = [];
	/** The member's rows of the creator's open epoch reach the creator. */
	const carry = async (): Promise<void> => {
		const rows = (await publishedSince(1)).filter((row) => valueOf(row).epoch === epochOf(creator));
		sent.push(...rows);
		// A peer's rows are taken in bounded bursts.
		for (let start = 0; start < rows.length; start += 16) {
			const burst = rows.slice(start, start + 16);
			const last = burst.findLastIndex((row) => !isControl(row));
			if (last >= 0) await creator.receive(burst.slice(0, last + 1), 1);
			creator.inject(burst.slice(last + 1), 1);
		}
	};
	let ordinal = 0;
	const roll = async (): Promise<void> => {
		await creator.room.issue({ action: "placeBlock", id: `creator-${ordinal}`, kind: "stone", x: 1, y: ordinal++ % 8 });
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
	};
	const install = async (newerKnown: boolean): Promise<void> => {
		const transfer = await settlementDelivery(fixture as unknown as SettlementRoom);
		Reflect.set(member.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await member.room.installCreatorSuccessor({
			offer: transfer.offer,
			peers: transfer.peers,
			queued: () => newerKnown,
		});
		expect(epochOf(member)).toBe(epochOf(creator));
	};

	const accepted: string[] = [];
	for (let at = 0; at < lag.installs; at++) {
		for (let move = 0; move < lag.moves; move++) {
			const id = `member-${at}-${move}-`.padEnd(lag.idLength, "x");
			try {
				await member.room.issue({ action: "placeBlock", id, kind: "gold", x: 2 + move, y: at });
				accepted.push(id);
			} catch (error) {
				// The member holds as many undelivered changes as it may: the app keeps this one.
				expect((error as Error).name).toMatch(/^V3Room(LocalBacklogFull|AwaitingAuthorFence)$/);
			}
		}
		for (let epoch = 0; epoch < lag.stride(at); epoch++) await roll();
		await install(lag.newerKnown);
	}
	expect(accepted.length).toBeGreaterThan(lag.moves);

	// Catching up: the member offers what it was given back again, and its rows reach the creator in time.
	const landed = (): string[] =>
		(creator.room.projection() as unknown as { blocks: readonly { id: string }[] }).blocks
			.map((block) => block.id)
			.filter((id) => id.startsWith("member-"));
	for (let round = 0; round < 12 && landed().length < accepted.length; round++) {
		for (const given of required(member.room.settlementStatus?.()).undelivered)
			await member.room.issue(required(given.operations[0]), { handBack: required(given.handBack) });
		await carry();
		await sleep(200);
		await roll();
		await install(false);
	}
	expect(landed().sort(), "every accepted change landed").toEqual([...accepted].sort());
	const applied = sent
		.filter((row) => creator.accepted.has(hex(row.commit.envelope.digest)))
		.map((row) => valueOf(row).operation.id)
		.filter((id) => typeof id === "string");
	expect(applied.sort(), "each exactly once").toEqual([...accepted].sort());
}

const STRIDES = [1, 3, 2, 3, 1, 1, 1];
it("a member that skips epochs keeps following while its own old rows wait for retirement", async () => {
	await lagThenCatchUp({
		installs: 14,
		stride: (at) => required(STRIDES[at % STRIDES.length]),
		moves: 8,
		idLength: 20,
		newerKnown: false,
	});
}, 600_000);

it("a member that never idles gives its old changes back in time, each the size of a text edit", async () => {
	await lagThenCatchUp({ installs: 14, stride: () => 1, moves: 12, idLength: 400, newerKnown: true });
}, 600_000);

it("a member that never idles signs its old changes again when they are too large to give back", async () => {
	await lagThenCatchUp({ installs: 14, stride: () => 1, moves: 12, idLength: 1_500, newerKnown: true });
}, 600_000);

it("a member whose clean-up every install interrupts keeps following", async () => {
	const EPOCHS = 28;
	const fixture = await readinessHoldRoom({ scheduledLull: false });
	const creator = await fixture.open(0);
	const member = await fixture.open(1);
	// The creator works ahead, so that each checkpoint is at hand the moment the member's clean-up is between two steps.
	const epochs: { rows: DurableIssuanceOutboxRecord[]; next: Awaited<ReturnType<typeof settlementDelivery>> }[] = [];
	const carriers: Parameters<typeof settlementDelivery>[2] = new Map();
	let after: number | null = null;
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		await creator.room.issue({ action: "placeBlock", id: `creator-${epoch}`, kind: "stone", x: 1, y: epoch % 8 });
		const page: DurableIssuanceOutboxRecord[] = await fixture.publishedAfter(0, after);
		after = required(page.at(-1)).commit.authorSequence;
		expect(await creator.room.sealEpoch()).toMatchObject({ ok: true, epoch });
		await creator.room.adoptCreatorSuccessor();
		epochs.push({
			rows: page.filter((row) => valueOf(row).epoch === epoch),
			next: await settlementDelivery(fixture as unknown as SettlementRoom, 1, carriers),
		});
	}

	const previous: unknown = Reflect.get(globalThis, "__warmProofEvent");
	let betweenSteps = Promise.withResolvers<undefined>();
	Reflect.set(globalThis, "__warmProofEvent", (event: { kind?: string; reason?: string; answer?: string }) => {
		if (event.kind === "lull-step" && event.reason === "recipient-turnover" && event.answer === "more")
			betweenSteps.resolve(undefined);
	});
	let installs = 0;
	let interrupted = 0;
	try {
		// Three epochs and one in turn: the member never entered two epochs before the one it leaves, so the Cut there
		// names no scope it holds, and only a full recovery pool, which the clean-up's first step relieves, would
		// make the install's own clean-up due.
		for (let epoch = 0, target = 3; target <= EPOCHS; target += installs % 2 === 0 ? 3 : 1) {
			const { rows } = required(epochs[epoch]);
			const { next } = required(epochs[target - 1]);
			const last = rows.findLastIndex((row) => !isControl(row));
			await member.receive(rows.slice(0, last + 1), 0);
			member.inject(rows.slice(last + 1), 0);
			betweenSteps = Promise.withResolvers<undefined>();
			// Joins the clean-up that the last install interrupted, or starts one.
			const cleanUp = member.room.maintainRecoveryPool();
			if (await Promise.race([betweenSteps.promise.then(() => true), cleanUp.then(() => false)])) interrupted++;
			Reflect.set(member.networkNode, "createSnapshotChunkProtocolHost", () => next.port);
			await member.room.installCreatorSuccessor({ offer: next.offer, peers: next.peers });
			expect(member.room.authority()?.epoch).toBe(target);
			installs++;
			epoch = target;
		}
		await member.room.maintainRecoveryPool();
	} finally {
		Reflect.set(globalThis, "__warmProofEvent", previous);
	}
	expect(interrupted, "installs that came between two steps of the clean-up").toBeGreaterThan(installs / 2);
	expect(member.room.projection().state).toEqual(creator.room.projection().state);
}, 600_000);
