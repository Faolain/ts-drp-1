import {
	type CreatorCloseEvidenceRecord,
	resolveCreatorCloseEvidenceStore,
} from "@ts-drp/seal/internal/creator-close-intent";
import { resolveSealStorePort } from "@ts-drp/seal/internal/storage-port";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

import {
	asHostTask,
	assertDistinctInterleavings,
	driveInterleaving,
	interleavingOrder,
	interleavingParameters,
	type InterleavingScheduler,
} from "../../test-utils/src/property-harness.js";
import { nativeWriterHeld } from "../src/internal/native-writer-gate.js";
import {
	acquireAllNodeRoomOwnerLocks,
	nodeRoomOwnerWriteFiles,
	prepareNodeRoomDatabase,
} from "../src/internal/room-database.js";
import { openNodeSealEvidenceStore } from "../src/seal-evidence.js";
import { openNodeSealVoteStore } from "../src/seal-vote.js";

// One room's signing file under interleavings of its two stores: read reservations are held across their reader's
// work, a retirement transition releases its own read and then writes, and an evidence write is one synchronous
// transaction. The scheduler decides when each operation starts and when each reader finishes; the stores and SQLite
// are the real ones.
//
// Contract (SqliteSigningDatabase.writerWaits): while every holder releases well inside the busy budget, no write is
// refused busy, a conditional write is decided by the transaction order alone, and nothing is held at the end. A
// transition whose observed image another write changed after it released its read is refused for that. A read that
// arrives while the shared reservation is being released is refused at once, as before.

const directories: string[] = [];
afterAll(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

const objectId = "signing-gate-room";
type Boundary = (label: string) => Promise<void>;
interface Stores {
	readonly file: string;
	readonly votes: NonNullable<ReturnType<typeof resolveSealStorePort>>;
	/** Another store on the file: one store gives out a single read at a time. */
	readonly retirement: NonNullable<ReturnType<typeof resolveSealStorePort>>;
	readonly evidences: NonNullable<ReturnType<typeof resolveCreatorCloseEvidenceStore>>;
	readonly record: CreatorCloseEvidenceRecord;
}

type Read = (input: Readonly<{ objectId: string }>) => Promise<Readonly<{ release(): Promise<void> }>>;
async function read(name: string, acquire: Read | undefined, boundary: Boundary): Promise<string> {
	if (acquire === undefined) throw new Error("native reads are unavailable");
	const held = await acquire({ objectId });
	await boundary(`${name}: read`);
	await held.release();
	return "ok";
}
const outcome = (result: Readonly<{ ok: boolean }>): string =>
	result.ok ? "ok" : String(Reflect.get(result, "reason"));

const OPERATIONS: Readonly<Record<string, (stores: Stores, boundary: Boundary) => Promise<string>>> = {
	"vote read": ({ votes }, boundary) => read("vote read", votes.acquireSigningDependencyObservation, boundary),
	"evidence read": ({ evidences }, boundary) =>
		read("evidence read", evidences.acquireSigningDependencyObservation, boundary),
	// Both write the same row, each on condition that it is absent.
	"write A": async ({ evidences, record }) => outcome(await evidences.put(record, null)),
	"write B": async ({ evidences, record }) =>
		outcome(await evidences.put({ ...record, valueDigest: "c".repeat(64) }, null)),
	"fence": async ({ retirement }, boundary) => {
		const observation = await retirement.acquireRecoveryRetirementObservation?.({ objectId });
		if (observation === undefined) throw new Error("retirement is unavailable");
		await boundary("fence: observed");
		const fenced = await observation.prepareFence({
			throughEpoch: 0,
			protectedEpochs: [],
			decisionDigest: "a".repeat(64),
			sourceProofDigest: "b".repeat(64),
		});
		return outcome(fenced);
	},
};
const ROOM_OPERATIONS: typeof OPERATIONS = {
	...OPERATIONS,
	"room retirement": async ({ file }, boundary) => {
		const release = await acquireAllNodeRoomOwnerLocks(file);
		await boundary("room retirement: held");
		release();
		return "ok";
	},
};

const LAYOUTS = {
	"legacy-six-store": { roomMode: false, operations: OPERATIONS },
	"room-database": { roomMode: true, operations: ROOM_OPERATIONS },
} as const;
type Layout = keyof typeof LAYOUTS;

/**
 * Runs the operations on a fresh signing file under one interleaving.
 * @param layout - The room's layout.
 * @param scheduler - Decides the order.
 * @param selected - The concurrent operations.
 * @returns Each operation's outcome, the rows written, whether anything is still held, and the released order.
 */
async function interleave(
	layout: Layout,
	scheduler: InterleavingScheduler,
	selected: readonly string[]
): Promise<Readonly<{ outcomes: Record<string, string>; rows: number; held: boolean; order: string }>> {
	const { roomMode, operations } = LAYOUTS[layout];
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-signing-gate-"));
	directories.push(directory);
	const file = join(directory, "signing.sqlite");
	if (roomMode) prepareNodeRoomDatabase({ filename: file, initialization: "create" });
	const initialization = roomMode ? "reopen" : "create";
	const vote = await openNodeSealVoteStore({ filename: file, initialization }, undefined, roomMode);
	const second = await openNodeSealVoteStore({ filename: file, initialization: "reopen" }, undefined, roomMode);
	const evidence = await openNodeSealEvidenceStore({ filename: file, initialization: "reopen" }, undefined, roomMode);
	try {
		const votes = resolveSealStorePort(vote.store),
			retirement = resolveSealStorePort(second.store),
			evidences = resolveCreatorCloseEvidenceStore(evidence.store);
		if (votes === undefined || retirement === undefined || evidences === undefined)
			throw new Error("the signing stores are unavailable");
		const record: CreatorCloseEvidenceRecord = {
			anchor: "a".repeat(64),
			epoch: 1, // the fence covers epoch 0 only
			objectId,
			signerId: "creator",
			phase: "prepared",
			revision: 0,
			storageIncarnation: evidence.observation.incarnation,
			valueDigest: "b".repeat(64),
			signerPublicKey: new Uint8Array(32),
			exactCanonicalCutValueBytes: new Uint8Array([1, 2]),
			exactCanonicalPrepareQcBytes: null,
			exactCanonicalCommitQcBytes: null,
			exactCanonicalTrustStateRecordBytes: null,
		};
		const boundary: Boundary = (label) => scheduler.schedule(Promise.resolve(), label);
		const outcomes = await driveInterleaving(
			scheduler,
			Promise.all(
				selected.map(async (name): Promise<[string, string]> => {
					await boundary(`${name}: start`);
					try {
						return [name, await operations[name]({ file, votes, retirement, evidences, record }, boundary)];
					} catch (error) {
						return [name, (error as Error).message];
					}
				})
			)
		);
		const files = roomMode ? nodeRoomOwnerWriteFiles(file, "signing") : [file];
		return {
			outcomes: Object.fromEntries(outcomes),
			rows: (await evidences.readAll()).length,
			held: files.some(nativeWriterHeld),
			order: interleavingOrder(scheduler),
		};
	} finally {
		await evidence.close();
		await second.close();
		await vote.close();
	}
}

describe.each(Object.keys(LAYOUTS) as Layout[])(
	"one room's writes on its signing file (%s), in every order",
	(layout) => {
		test("a write waits for every holder, is never refused busy, and exactly one of two rivals wins", async () => {
			const orders = new Set<string>(),
				seen = new Set<string>();
			const operations = fc.shuffledSubarray(Object.keys(LAYOUTS[layout].operations), { minLength: 3 });
			await fc.assert(
				fc.asyncProperty(fc.scheduler({ act: asHostTask }), operations, async (scheduler, selected) => {
					const { outcomes, rows, held, order } = await interleave(layout, scheduler, selected);
					orders.add(order);
					const rivals = ["write A", "write B"].filter((name) => selected.includes(name));
					expect(rivals.map((name) => outcomes[name]).sort()).toEqual(
						["EVIDENCE_CONFLICT", "ok"].slice(2 - rivals.length)
					);
					for (const name of selected.filter((name) => !rivals.includes(name))) {
						const allowed = ["ok"];
						if (name !== "room retirement") allowed.push("NATIVE_READ_RESERVATION_BUSY");
						if (name === "fence" && rivals.length > 0) allowed.push("NATIVE_IMAGE_CHANGED");
						expect(allowed).toContain(outcomes[name]);
						seen.add(`${name}: ${outcomes[name]}`);
					}
					expect(rows).toBe(Math.min(rivals.length, 1));
					expect(held).toBe(false);
				}),
				// Before the wait existed a refused write slept this thread for the busy budget (1 s): do not shrink.
				{ ...interleavingParameters(layout === "room-database" ? 0x5c4ed016 : 0x5c4ed015, 60), endOnFailure: true }
			);
			assertDistinctInterleavings(orders, 30);
			// A replay or a shortened run covers fewer operations.
			if (orders.size >= 30)
				for (const name of ["vote read", "evidence read", "fence"]) expect(seen).toContain(`${name}: ok`);
		}, 60_000);
	}
);
