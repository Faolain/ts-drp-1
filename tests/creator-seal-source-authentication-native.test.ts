import type * as CreatorCheckpoint from "@ts-drp/protocol-v3/creator-checkpoint";
import type * as CreatorClose from "@ts-drp/protocol-v3/creator-close";
import type * as VertexAuthentication from "@ts-drp/protocol-v3/internal/received-vertex-authentication";
import { afterEach, expect, it, vi } from "vitest";

import type * as RollbackData from "../packages/node/src/internal/creator-closed-rollback-data.js";

// Track 49 (per-move cost), seal source reuse, RED first. A seal acquires its recovery source, releases it
// before the native membership write ("no authority survives the write boundary") and acquires it again.
// The second acquisition reads every native row again and re-runs every native, currency and floor check;
// that stays. It also re-runs every signature/closure authentication over the same exact bytes. This drives
// the shipped Canvas and Chat compositions through genuine seals on the default Node SQLite host and counts
// the deterministic authentication opens each sealed source acquisition makes (the signed-anchor openers:
// checkpoint, successor and settlement-source trust), by acquisition. Required: within one seal, an
// acquisition that follows an earlier one over unchanged source rows makes no authentication open, so a
// seal authenticates its sources once (2 acquisitions -> 1 authentication).

const counted = vi.hoisted(() => {
	const state = { acquisition: 0, next: 0, opens: new Map<number, number>() };
	return {
		state,
		open(): void {
			if (state.acquisition !== 0) state.opens.set(state.acquisition, (state.opens.get(state.acquisition) ?? 0) + 1);
		},
		emit(kind: string): void {
			const sink = Reflect.get(globalThis, "__warmProofEvent") as ((event: unknown) => void) | undefined;
			if (sink !== undefined) sink({ kind });
		},
	};
});

function countedOpener<T extends (...args: never[]) => unknown>(original: T): T {
	return ((...args: never[]) => {
		counted.open();
		return original(...args);
	}) as unknown as T;
}

vi.mock("@ts-drp/protocol-v3/creator-checkpoint", async (importOriginal) => {
	const real = await importOriginal<typeof CreatorCheckpoint>();
	return {
		...real,
		openCreatorCheckpointTrust: countedOpener(real.openCreatorCheckpointTrust),
		openCreatorForwardPromotionCheckpointTrust: countedOpener(real.openCreatorForwardPromotionCheckpointTrust),
	};
});
vi.mock("@ts-drp/protocol-v3/creator-close", async (importOriginal) => {
	const real = await importOriginal<typeof CreatorClose>();
	return {
		...real,
		openCreatorSuccessorTrust: countedOpener(real.openCreatorSuccessorTrust),
		openCreatorForwardPromotionSuccessorTrust: countedOpener(real.openCreatorForwardPromotionSuccessorTrust),
	};
});
vi.mock("@ts-drp/protocol-v3/internal/received-vertex-authentication", async (importOriginal) => {
	const real = await importOriginal<typeof VertexAuthentication>();
	return { ...real, openCreatorSettlementSourceTrust: countedOpener(real.openCreatorSettlementSourceTrust) };
});
vi.mock("../packages/node/src/internal/creator-closed-rollback-data.ts", async (importOriginal) => {
	const real = await importOriginal<typeof RollbackData>();
	const acquire = real.acquireCreatorForwardPromotionSource;
	return {
		...real,
		acquireCreatorForwardPromotionSource: (async (...args: Parameters<typeof acquire>) => {
			if (args[2]?.sealed !== true) return acquire(...args);
			// Sealed acquisitions run one at a time inside the close; each is numbered and filed under its window.
			const ordinal = ++counted.state.next;
			counted.state.acquisition = ordinal;
			counted.emit(`sealed-source-acquisition:${ordinal}`);
			try {
				return await acquire(...args);
			} finally {
				counted.state.acquisition = 0;
			}
		}) as typeof acquire,
	};
});

const { closeLongRooms, runLongRoom } = await import("./fixtures/canvas-chat-lull/node-long-room.js");

afterEach(async () => {
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

it.each([
	["canvas", "receive-only"],
	["chat", "writer"],
] as const)(
	"a seal authenticates its unchanged recovery source once: %s (%s)",
	async (app, recipient) => {
		counted.state.opens.clear();
		const run = await runLongRoom({
			app,
			host: "node",
			recipient,
			bound: "shipped",
			epochs: 6,
			moves: 2,
			lullMoves: 0,
		});
		const seals = run.epochs.map((record) => {
			const acquisitions = Object.keys(record.windows.seal.kinds)
				.filter((kind) => kind.startsWith("sealed-source-acquisition:"))
				.map((kind) => Number(kind.split(":")[1]))
				.sort((left, right) => left - right);
			return { epoch: record.epoch, opens: acquisitions.map((ordinal) => counted.state.opens.get(ordinal) ?? 0) };
		});
		const summary = JSON.stringify(seals);
		process.stdout.write(`SEAL_SOURCE_AUTHENTICATION ${app} ${summary}\n`);
		const reacquiring = seals.filter((seal) => seal.opens.length >= 2);
		// Control: the detector sees seals that acquire the source twice, and their first acquisition authenticates.
		expect(reacquiring.length, summary).toBeGreaterThanOrEqual(3);
		for (const seal of reacquiring) expect(seal.opens[0], summary).toBeGreaterThan(0);
		// Each later acquisition of the same seal over unchanged rows makes no authentication open.
		expect(
			reacquiring.map((seal) => seal.opens.slice(1).reduce((sum, opens) => sum + opens, 0)),
			summary
		).toEqual(reacquiring.map(() => 0));
	},
	1_800_000
);
