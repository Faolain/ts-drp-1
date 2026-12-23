import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssuanceStore, DurableIssueCommit } from "@ts-drp/issuance-store";
import {
	closeIssuanceRetirementProtectedRecords,
	durableIssuanceSequenceBlocksForStore,
	ISSUANCE_RETIREMENT_LIMITS,
	issuanceRetirementPreparationWithPlanRewrite,
	nativeIssuanceSignAdmissionForStore,
} from "@ts-drp/issuance-store/maintenance";
import { encodeJournalRetirementControl } from "@ts-drp/live-journal";
import { backgroundCheckpoint, runInBackgroundLane } from "@ts-drp/node/cooperative-work";
import { resolveCreatorCloseEvidenceStore } from "@ts-drp/seal/internal/creator-close-intent";
import {
	aheRetirementGenerationIdentity,
	decodeGenerationRecordV1,
	digestBlob,
	parseGenerationId,
	parseStorageObjectId,
} from "@ts-drp/storage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";

import { retirementMaintenanceForStore } from "./issuance-retirement-maintenance.js";
import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { createSnapshotQuarantineFixture } from "../../../tests/fixtures/phase-4c-v3/snapshot-quarantine-contract.js";
import {
	D109C_OBJECT,
	d109cBoundedCheckpoint,
	d109cMust,
} from "../../../tests/fixtures/phase-6b/ahe-reclamation-contract.js";
import { d109bIssue } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { fixture, receiptFor } from "../../../tests/fixtures/snapshot-recovery-owner/contract.js";
import { createNodeRoomAheDurableStore } from "../src/internal/create-scaffold.js";
import { holdNativeWriter, nativeWriterHeld } from "../src/internal/native-writer-gate.js";
import { createNodeRoomDurableIssuanceStore } from "../src/internal/node-issuance-store.js";
import {
	isNodeRoomOwnerLockHeldInProcess,
	NODE_ROOM_LOCK_OWNERS,
	NodeRoomOwnerReadReservation,
	openNodeRoomRetirementSession,
	prepareNodeRoomDatabase,
	resolveNodeRoomSingleCommitCoordinator,
} from "../src/internal/room-database.js";
import { createNodeRoomLiveJournalStore } from "../src/live-journal.js";
import { resolveNodeAheReclamationMaintenance } from "../src/maintenance.js";
import { openNodeSealEvidenceStore } from "../src/seal-evidence.js";
import { createNodeRoomSnapshotQuarantineStore } from "../src/snapshot-transfer.js";

// Every owner of a room database writes the ONE room file. An issue holds that file's writer reservation across its
// signature. It registered only the issuance owner's lock with the in-process gate, so another owner's BEGIN
// IMMEDIATE met the reservation in SQLite's busy handler: it slept the only thread the signature could arrive on for
// the whole busy budget (1 s), then failed "database is locked". Every writer now waits for the room file's gate in
// the frame in which it begins (native-writer-gate.ts).

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Watches this thread's timers.
 * @returns Stops, and answers the longest time they were not served, in ms (a busy handler sleeping the thread for
 * busy_timeout shows as 1000).
 */
function watchThread(): () => number {
	let last = performance.now();
	let longestFreezeMs = 0;
	const tick = (): void => {
		const now = performance.now();
		longestFreezeMs = Math.max(longestFreezeMs, now - last);
		last = now;
	};
	const ticker = setInterval(tick, 5);
	return () => {
		tick();
		clearInterval(ticker);
		return longestFreezeMs;
	};
}

function must<T>(value: T | null | undefined, name: string): T {
	if (value === null || value === undefined) throw new Error(`${name} is unavailable`);
	return value;
}

/**
 * One word for an operation's end, whichever way its owner reports a refusal.
 * @param operation - The operation.
 * @returns "ok", the refusal's kind, reason or code (with the substrate cause), or the rejection's message.
 */
async function outcomeOf(operation: Promise<unknown>): Promise<string> {
	try {
		const result = await operation;
		if (typeof result !== "object" || result === null || Reflect.get(result, "ok") !== false) return "ok";
		const cause = Reflect.get(result, "cause") as Error | undefined;
		return [Reflect.get(result, "kind") ?? Reflect.get(result, "reason"), cause?.message].filter(Boolean).join(": ");
	} catch (error) {
		return String(Reflect.get(error as Error, "code") ?? (error as Error).message);
	}
}

const material = anchorMaterial(0);
const objectId = material.scope.objectId;
const AUTHOR = "author";

function commitFor(authorSequence: number, author = AUTHOR): DurableIssueCommit {
	const scope = { objectId, author };
	const canonicalPreimageBytes = encodeCanonical({
		author,
		authorSequence,
		epoch: 0,
		kind: "drp-vertex",
		objectId,
		protocolMajor: 3,
	});
	const envelope = {
		canonicalPreimageBytes,
		digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
		signature: new Uint8Array(64).fill(authorSequence + 1),
	};
	return {
		authorSequence,
		envelope,
		issuedRecord: { authorSequence, envelope, scope },
		outboxEntry: { authorSequence, envelope, scope },
	};
}

interface Room {
	readonly filename: string;
	readonly issuance: ReturnType<typeof createNodeRoomDurableIssuanceStore>;
	readonly ahe: ReturnType<typeof createNodeRoomAheDurableStore>;
	readonly journal: ReturnType<typeof createNodeRoomLiveJournalStore>;
	readonly snapshots: ReturnType<typeof createNodeRoomSnapshotQuarantineStore>;
}

async function openRoom(): Promise<Room> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-room-file-gate-"));
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	const filename = join(directory, "room.sqlite");
	prepareNodeRoomDatabase({ filename, initialization: "create" });
	const room = {
		filename,
		issuance: createNodeRoomDurableIssuanceStore({ filename }),
		ahe: createNodeRoomAheDurableStore({ filename }),
		journal: createNodeRoomLiveJournalStore({ filename }),
		snapshots: createNodeRoomSnapshotQuarantineStore({ filename }),
	};
	for (const store of [room.issuance, room.ahe, room.journal, room.snapshots]) cleanups.push(() => store.close());
	expect(await outcomeOf(room.journal.installGenesis(material.install))).toBe("ok");
	return room;
}

/** An operation that has entered its signature, which arrives when the test says so. */
interface Signing {
	readonly entered: Promise<void>;
	sign(): void;
	readonly done: Promise<string>;
}

function signing(run: (signature: () => Promise<void>) => Promise<unknown>): Signing {
	let enter!: () => void;
	let sign!: () => void;
	const entered = new Promise<void>((resolve) => (enter = resolve));
	const arrived = new Promise<void>((resolve) => (sign = resolve));
	const done = outcomeOf(
		run(() => {
			enter();
			return arrived;
		})
	);
	return { entered: Promise.race([entered, done.then(() => undefined)]), sign, done };
}

function issue(store: DurableIssuanceStore, room = false, author = AUTHOR): Signing {
	return signing((signature) =>
		store.transactIssue({ objectId, author }, async (sequence, own) => {
			const commit = commitFor(sequence, author);
			const admit = must(room ? nativeIssuanceSignAdmissionForStore(store, { objectId, author }) : own, "admission");
			await admit(commit.envelope.canonicalPreimageBytes, async () => {
				await signature();
				return commit.envelope.signature;
			});
			return commit;
		})
	);
}

function issueBatch(store: DurableIssuanceStore): Signing {
	return signing((signature) =>
		must(store.transactIssueBatch, "transactIssueBatch").call(
			store,
			{ scope: { objectId, author: AUTHOR }, count: 2, expectedPlanRevision: null },
			async (first, admit) => {
				const commits = [commitFor(first), commitFor(first + 1)];
				await must(admit, "batch admission")(
					commits.map(({ envelope }) => ({ exactCanonicalUnsignedVertexBytes: envelope.canonicalPreimageBytes })),
					async (index) => {
						await signature();
						return commits[index].envelope.signature;
					}
				);
				return commits;
			}
		)
	);
}

/**
 * Watches the room's writes begin, until the mocks are restored.
 * @param room - The room.
 * @returns For each BEGIN IMMEDIATE, the owners whose lock (which other processes see) is held at that moment.
 */
function watchBegins(room: Room): readonly (readonly string[])[] {
	const exec = DatabaseSync.prototype.exec;
	const begun: string[][] = [];
	vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string): void {
		if (sql === "BEGIN IMMEDIATE")
			begun.push(NODE_ROOM_LOCK_OWNERS.filter((owner) => isNodeRoomOwnerLockHeldInProcess(room.filename, owner)));
		exec.call(this, sql);
	});
	return begun;
}

async function reserveBlock(store: DurableIssuanceStore, author = AUTHOR): Promise<void> {
	const blocks = must(durableIssuanceSequenceBlocksForStore(store), "sequence blocks");
	await blocks.reserveBlock({ scope: { objectId, author }, blockSize: 4 });
}

// Every in-process hold of the room file across a signature.
const HOLDERS: Readonly<Record<string, (room: Room) => Promise<Signing>>> = {
	"an issue": ({ issuance }) => Promise.resolve(issue(issuance)),
	"a batch": ({ issuance }) => Promise.resolve(issueBatch(issuance)),
	"an issue from a sequence block": async ({ issuance }) => {
		await reserveBlock(issuance);
		return issue(issuance);
	},
};

const aheObject = d109cMust(parseStorageObjectId(`room:${"a".repeat(32)}`));

function beginGeneration({ ahe }: Room, ordinal = 1): Promise<unknown> {
	return ahe.beginGeneration({
		objectId: aheObject,
		generationId: d109cMust(parseGenerationId(String(ordinal).repeat(64))),
		baseExpectedHead: { kind: "none", objectId: aheObject },
		closure: [{ digest: d109cMust(digestBlob(new Uint8Array([1]))), byteLength: 1 }],
	});
}

function append({ journal }: Room, authorSequence = 0): Promise<unknown> {
	return journal.appendAccepted({
		scope: material.scope,
		sourceKind: "local-issued",
		author: AUTHOR,
		authorSequence,
		vertexDigest: (authorSequence + 1).toString(16).padStart(64, "0"),
	});
}

type Write = () => Promise<unknown>;
const fence = { throughEpoch: 1, decisionDigest: "e".repeat(64), sourceProofDigest: "f".repeat(64) };

async function openScope(
	{ snapshots }: Room,
	name: string
): Promise<Awaited<ReturnType<Room["snapshots"]["openScope"]>>> {
	return snapshots.openScope(fixture(name).declaration);
}
async function retain({ snapshots }: Room, name: string, selected = fixture(name)): Promise<void> {
	const scope = await snapshots.openScope(selected.declaration);
	await scope.complete(await receiptFor(scope as never, selected));
	await scope.retainForRecovery();
}

// Every other writer of the room file, at each of its BEGIN IMMEDIATEs. Each is prepared first; the write is what
// meets the holder.
const WRITERS: Readonly<Record<string, (room: Room) => Promise<Write>>> = {
	"signing evidence": async ({ filename }) => {
		const evidence = await openNodeSealEvidenceStore({ filename, initialization: "reopen" }, undefined, true);
		cleanups.push(() => evidence.close());
		const port = must(resolveCreatorCloseEvidenceStore(evidence.store), "evidence store");
		return () =>
			port.put(
				{
					anchor: "a".repeat(64),
					epoch: 0,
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
				},
				null
			);
	},
	"AHE beginGeneration": (room) => Promise.resolve(() => beginGeneration(room)),
	"AHE recoverActiveGeneration": ({ ahe }) => Promise.resolve(() => ahe.recoverActiveGeneration(aheObject)),
	"AHE retirement control": async ({ ahe }) => {
		await d109cBoundedCheckpoint(ahe);
		return () => must(ahe.acquireRetirementControl, "control").call(ahe, D109C_OBJECT);
	},
	"AHE retirement control CAS": async ({ ahe, filename }) => {
		// One active generation, protected by the preparation.
		const generationId = d109cMust(parseGenerationId("1".repeat(64)));
		const digest = d109cMust(digestBlob(new Uint8Array([1])));
		const generation = { objectId: aheObject, generationId };
		const absent = { kind: "none", objectId: aheObject } as const;
		const closure = [{ digest, byteLength: 1 }];
		d109cMust(await ahe.beginGeneration({ ...generation, baseExpectedHead: absent, closure }));
		d109cMust(await ahe.putCachedBlob({ ...generation, digest, bytes: new Uint8Array([1]) }));
		d109cMust(await ahe.promoteReference({ ...generation, digest }));
		d109cMust(await ahe.completeGeneration(generation));
		const { head } = d109cMust(await ahe.swapHead({ ...generation, expectedHead: absent }));
		const raw = new DatabaseSync(filename);
		const { record } = raw.prepare("SELECT record FROM ahe_generations").get() as { record: Uint8Array };
		raw.close();
		const recordDigest = d109cMust(digestBlob(record));
		const identityDigest = aheRetirementGenerationIdentity(d109cMust(decodeGenerationRecordV1(record)));
		const read = d109cMust(await must(ahe.acquireRetirementControl, "control").call(ahe, aheObject));
		return () =>
			read.prepareBound({
				preparation: {
					head,
					floorEpoch: 2,
					floorAnchor: "c".repeat(64),
					decisionDigest: fence.decisionDigest,
					sourceProofDigest: fence.sourceProofDigest,
					generationRecordDigests: [recordDigest],
					snapshotScopes: [],
					protectedIndices: [],
					retireIndices: [],
					domains: Array.from({ length: 8 }, (_, index) => {
						const bytes = (offset: number): Uint8Array => new Uint8Array(32).fill(index + offset);
						return [2 ** index, bytes(1), bytes(2), index, bytes(3), bytes(4), index + 1] as const;
					}),
				},
				generations: {
					recordDigests: [recordDigest],
					identities: [{ generationId, identityDigest }],
					protectedIndices: [0],
					retireIndices: [],
				},
			});
	},
	"journal installGenesis": ({ journal }) => Promise.resolve(() => journal.installGenesis(material.install)),
	"journal installEpochAnchor": ({ journal }) =>
		Promise.resolve(() => must(journal.installEpochAnchor, "install").call(journal, anchorMaterial(1).install)),
	"journal importHistoricalAnchor": ({ journal }) =>
		Promise.resolve(() =>
			must(journal.importHistoricalAnchor, "import").call(journal, {
				envelope: anchorMaterial(2).install,
				maxBytes: 8192,
			})
		),
	"journal appendAccepted": (room) => Promise.resolve(() => append(room)),
	"journal appendAcceptedLocalBatch": ({ journal }) =>
		Promise.resolve(() =>
			must(journal.appendAcceptedLocalBatch, "batch").call(journal, {
				scope: material.scope,
				rows: [{ author: AUTHOR, authorSequence: 0, vertexDigest: "1".repeat(64) }],
			} as never)
		),
	"journal recordClosedMembership": async ({ journal }) => {
		const image = await must(journal.readRetirementImage, "image").call(journal, { objectId });
		if (!image.ok) throw new Error(image.kind);
		return () =>
			must(journal.recordClosedMembership, "record").call(journal, {
				scope: material.scope,
				exactCanonicalMembershipBytes: encodeCanonical({ kind: "room-file-gate" }),
				expectedNativeImage: {
					imageDigest: image.value.image.imageDigest,
					controlBytes: image.value.control === null ? null : encodeJournalRetirementControl(image.value.control),
				},
			});
	},
	"journal retirement control birth": ({ journal }) =>
		Promise.resolve(() => must(journal.acquireRetirementControl, "control").call(journal, { objectId })),
	"journal retirement control CAS": async ({ journal }) => {
		const read = await must(journal.acquireRetirementControl, "control").call(journal, { objectId });
		if (!read.ok) throw new Error(read.kind);
		return () => read.value.prepareFence({ ...fence, throughEpoch: 0, protectedScopes: [material.scope] });
	},
	"snapshot openScope": (room) => Promise.resolve(() => openScope(room, "gate-snapshot")),
	"snapshot inspectRecovery": ({ snapshots }) =>
		Promise.resolve(() => snapshots.inspectRecovery(fixture("gate-snapshot").declaration)),
	"snapshot status": async (room) => {
		const scope = await openScope(room, "gate-snapshot");
		return () => scope.status();
	},
	"snapshot missingIndices": async (room) => {
		const scope = await openScope(room, "gate-snapshot");
		return () => scope.missingIndices();
	},
	"snapshot chunk writes and reads": async (room) => {
		const scope = await openScope(room, "gate-snapshot");
		return () => receiptFor(scope as never, fixture("gate-snapshot"));
	},
	"snapshot complete": async (room) => {
		const scope = await openScope(room, "gate-snapshot");
		const receipt = await receiptFor(scope as never, fixture("gate-snapshot"));
		return () => scope.complete(receipt);
	},
	"snapshot retainForRecovery": async (room) => {
		const scope = await openScope(room, "gate-snapshot");
		await scope.complete(await receiptFor(scope as never, fixture("gate-snapshot")));
		return () => scope.retainForRecovery();
	},
	"snapshot cancel": async (room) => {
		const scope = await openScope(room, "gate-snapshot");
		return () => scope.cancel();
	},
	"snapshot sweepExpired": ({ snapshots }) => Promise.resolve(() => snapshots.sweepExpired()),
	"snapshot dependency protection": async (room) => {
		await retain(room, "gate-snapshot");
		return async () => {
			const held = await must(
				room.snapshots.acquireRecoveryDependencyProtection,
				"protection"
			)(fixture("gate-snapshot").declaration.scope);
			if (held.kind !== "held") throw new Error(held.kind);
			await held.protection.release();
		};
	},
	"snapshot role reconciliation": async (room) => {
		await retain(room, "gate-snapshot");
		const inventory = await must(
			room.snapshots.captureRecoveryRoleInventory,
			"inventory"
		)({
			objectId: fixture("gate-snapshot").declaration.scope.objectId,
		});
		return () =>
			must(
				room.snapshots.reconcileRecoveryRoles,
				"reconcile"
			)({
				custody: inventory.custody,
				protectedScopes: inventory.scopes.map(({ scope }) => scope),
			} as never);
	},
	"snapshot retirement control birth": async (room) => {
		await retain(room, "gate-snapshot");
		const { scope } = fixture("gate-snapshot").declaration;
		return () =>
			must(
				room.snapshots.acquireRetirementControl,
				"control"
			)({
				objectId: scope.objectId,
			});
	},
	"snapshot retirement control CAS": async (room) => {
		await retain(room, "gate-snapshot");
		const { scope } = fixture("gate-snapshot").declaration;
		const read = await must(room.snapshots.acquireRetirementControl, "control")({ objectId: scope.objectId });
		return () =>
			read.prepareFence({ ...fence, throughEpoch: scope.epoch, protectedScopes: read.image.scopes } as never);
	},
	"opening another owner of the room": ({ filename }) =>
		Promise.resolve(async () => {
			await Promise.resolve();
			prepareNodeRoomDatabase({ filename, initialization: "create" });
			await createNodeRoomLiveJournalStore({ filename }).close();
		}),
	"issuance mark by another store": async ({ filename, issuance }) => {
		const seeded = await issuance.transactIssue({ objectId, author: "other" }, (sequence) =>
			Promise.resolve(commitFor(sequence, "other"))
		);
		const other = createNodeRoomDurableIssuanceStore({ filename });
		cleanups.push(() => other.close());
		return () =>
			other.compareAndMarkOutboxPublished({
				scope: { objectId, author: "other" },
				authorSequence: seeded.authorSequence,
				digest: seeded.envelope.digest,
			});
	},
	"issuance retirement control CAS": async ({ issuance }) => {
		const scope = { objectId: "retired-room", author: "writer" };
		for (let epoch = 0; epoch < 3; epoch++) await d109bIssue(issuance, scope, epoch);
		const maintenance = retirementMaintenanceForStore(issuance);
		const read = await maintenance.acquireRetirementControl({ objectId: scope.objectId });
		const { rows } = await maintenance.readBoundedRecoveryCensus({
			objectId: scope.objectId,
			limits: ISSUANCE_RETIREMENT_LIMITS,
		});
		const { throughEpoch, decisionDigest, sourceProofDigest } = fence;
		const protectedRecords = closeIssuanceRetirementProtectedRecords({
			control: read.control,
			rows,
			throughEpoch,
			protectedRecords: [],
		});
		const preparation = issuanceRetirementPreparationWithPlanRewrite(
			read.control,
			{ throughEpoch, decisionDigest, sourceProofDigest, protectedRecords },
			rows
		);
		return () => read.prepareFence(preparation);
	},
};

const expectFree = (filename: string): void => {
	expect(nativeWriterHeld(filename)).toBe(false);
	for (const owner of NODE_ROOM_LOCK_OWNERS) expect(isNodeRoomOwnerLockHeldInProcess(filename, owner)).toBe(false);
};

/**
 * Writes while a signature is outstanding.
 * @param room - The room.
 * @param holder - The operation that signs.
 * @param writes - The writes that meet it.
 */
async function expectWaits(room: Room, holder: Signing, writes: readonly Write[]): Promise<void> {
	await holder.entered;
	const longestFreeze = watchThread();
	let ended = 0;
	const written = writes.map((write) => outcomeOf(write()).finally(() => ended++));
	await pause(60);
	const endedWhileSigning = ended;
	holder.sign();
	const outcomes = await Promise.all([holder.done, ...written]);
	expect(outcomes).toEqual(outcomes.map(() => "ok"));
	expect(longestFreeze()).toBeLessThan(900);
	expect(endedWhileSigning).toBe(0);
	expectFree(room.filename);
}

describe("a write of the room file during an in-process signature", () => {
	test.each(Object.entries(WRITERS))("%s waits for the issue, then succeeds", async (name, prepare) => {
		const room = await openRoom();
		const write = await prepare(room);
		if (name !== "opening another owner of the room") {
			await expectWaits(room, issue(room.issuance), [write]);
			return;
		}
		// A room that is ready already needs no write to open: it need not even wait.
		const holder = issue(room.issuance);
		await holder.entered;
		const longestFreeze = watchThread();
		expect(await outcomeOf(write())).toBe("ok");
		expect(longestFreeze()).toBeLessThan(900);
		holder.sign();
		expect(await holder.done).toBe("ok");
	});

	test("AHE reclamation waits for the issue, then answers on its merits", async () => {
		const room = await openRoom();
		const { source } = await d109cBoundedCheckpoint(room.ahe);
		const maintenance = must(resolveNodeAheReclamationMaintenance(room.ahe), "AHE maintenance");
		const holder = issue(room.issuance);
		await holder.entered;
		const longestFreeze = watchThread();
		const reclaimed = outcomeOf(maintenance.reclaimClosedEpoch(source.reclamation));
		await pause(60);
		holder.sign();
		expect(await holder.done).toBe("ok");
		// The checkpoint's completed retirement fences it, which only its own transaction can tell.
		expect(await reclaimed).toBe("AHE_RECLAMATION_RETRY_REQUIRED");
		expect(longestFreeze()).toBeLessThan(900);
	});

	test("a journal control's birth looks at the room file again after its host turn", async () => {
		const room = await openRoom();
		// With its lane's slice spent, the acquisition takes a host turn after it took the journal owner's lock.
		const { holder, born } = await runInBackgroundLane(async () => {
			await Promise.resolve();
			void backgroundCheckpoint();
			for (const spent = performance.now() + 50; performance.now() < spent; );
			const born = outcomeOf(must(room.journal.acquireRetirementControl, "control")({ objectId }));
			expect(isNodeRoomOwnerLockHeldInProcess(room.filename, "journal")).toBe(true);
			expect(nativeWriterHeld(room.filename)).toBe(false);
			return { holder: issue(room.issuance), born };
		});
		await holder.entered;
		const longestFreeze = watchThread();
		await pause(60);
		expect(isNodeRoomOwnerLockHeldInProcess(room.filename, "journal")).toBe(true);
		holder.sign();
		expect(await Promise.all([holder.done, born])).toEqual(["ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
		expectFree(room.filename);
	});

	test.each(Object.entries(HOLDERS))("several writers of several owners wait for %s", async (_name, hold) => {
		const room = await openRoom();
		await expectWaits(room, await hold(room), [
			(): Promise<unknown> => beginGeneration(room, 1),
			(): Promise<unknown> => append(room, 0),
			(): Promise<unknown> => beginGeneration(room, 2),
			(): Promise<unknown> => append(room, 1),
			(): Promise<unknown> => openScope(room, "gate-snapshot"),
		]);
	});

	test("a room's native sign admission reads only: other owners write during its signature", async () => {
		const room = await openRoom();
		const holder = issue(room.issuance, true);
		await holder.entered;
		expect(nativeWriterHeld(room.filename)).toBe(false);
		expect(await Promise.all([beginGeneration(room), append(room)].map(outcomeOf))).toEqual(["ok", "ok"]);
		holder.sign();
		expect(await holder.done).toBe("ok");
	});

	test("acquiring a retirement control that needs no birth does not wait", async () => {
		const room = await openRoom();
		await retain(room, "gate-snapshot");
		const journal = must(room.journal.acquireRetirementControl, "journal control");
		const snapshot = must(room.snapshots.acquireRetirementControl, "snapshot control");
		const installed = { objectId: fixture("gate-snapshot").declaration.scope.objectId };
		expect(await Promise.all([journal({ objectId }), snapshot(installed)].map(outcomeOf))).toEqual(["ok", "ok"]);
		const holder = issue(room.issuance);
		await holder.entered;
		const reads = [journal({ objectId }), snapshot(installed), snapshot({ objectId: "not-installed" })];
		expect(await Promise.race([Promise.all(reads.map(outcomeOf)), pause(500).then(() => "waited")])).toEqual([
			"ok",
			"ok",
			"incomplete",
		]);
		holder.sign();
		expect(await holder.done).toBe("ok");
	});

	test.each([
		["journal", "journal retirement control CAS", "ok"],
		["issuance", "issuance retirement control CAS", "ok"],
		["ahe", "AHE reclamation", "AHE_RECLAMATION_RETRY_REQUIRED"],
	] as const)("a %s reservation taken during the wait is respected by: %s", async (owner, name, outcome) => {
		const room = await openRoom();
		let write: Write;
		if (name === "AHE reclamation") {
			const { source } = await d109cBoundedCheckpoint(room.ahe);
			const maintenance = must(resolveNodeAheReclamationMaintenance(room.ahe), "AHE maintenance");
			write = (): Promise<unknown> => maintenance.reclaimClosedEpoch(source.reclamation);
		} else write = await WRITERS[name](room);
		// An issue holds the issuance lock itself, so its owner's reservation is simply there first.
		const holder = owner === "issuance" ? undefined : issue(room.issuance);
		await holder?.entered;
		const reserve = (): Promise<{ release(): Promise<void> }> =>
			new NodeRoomOwnerReadReservation(room.filename, owner).acquire();
		const first = holder === undefined ? await reserve() : undefined;
		let ended = false;
		const written = outcomeOf(write()).finally(() => (ended = true));
		await pause(20);
		const reservation = first ?? (await reserve());
		holder?.sign();
		expect(await (holder?.done ?? "ok")).toBe("ok");
		await pause(60);
		expect(ended).toBe(false);
		const begun = watchBegins(room);
		try {
			await reservation.release();
			expect(await written).toBe(outcome);
			expect(begun).toEqual([[owner]]);
		} finally {
			vi.restoreAllMocks();
		}
		expectFree(room.filename);
	});

	test("reads of the other owners do not wait", async () => {
		const room = await openRoom();
		await append(room);
		await retain(room, "gate-snapshot");
		const holder = issue(room.issuance);
		await holder.entered;
		const { scope } = fixture("gate-snapshot").declaration;
		const reads = [
			room.ahe.readHead(aheObject),
			room.journal.readPage({ scope: material.scope, afterJournalSequence: -1, limit: 1 } as never),
			room.snapshots.lookupRecoveryDeclaration(scope),
			room.snapshots.recoveryStatus(),
		];
		expect(await Promise.race([Promise.allSettled(reads).then(() => "read"), pause(500).then(() => "waited")])).toBe(
			"read"
		);
		holder.sign();
		expect(await holder.done).toBe("ok");
	});
});

describe("a write of the room file that cannot begin", () => {
	const WAITING: Readonly<Record<string, readonly [refusal: string, write: (room: Room) => Promise<unknown>]>> = {
		AHE: ["SUBSTRATE_FAILURE: database is locked", beginGeneration],
		journal: ["substrate-failure", append],
		snapshot: ["storage-failed", (room): Promise<unknown> => openScope(room, "gate-snapshot")],
	};

	test.each(Object.entries(WAITING))(
		"%s: a signature that outlives the busy budget gives the usual busy failure, without a freeze",
		async (_name, [refusal, write]) => {
			const room = await openRoom();
			const holder = issue(room.issuance);
			await holder.entered;
			const longestFreeze = watchThread();
			const started = performance.now();
			expect(await outcomeOf(write(room))).toBe(refusal);
			expect(performance.now() - started).toBeGreaterThanOrEqual(990);
			expect(longestFreeze()).toBeLessThan(900);
			holder.sign();
			expect(await holder.done).toBe("ok");
			expect(await outcomeOf(write(room))).toBe("ok");
			expectFree(room.filename);
		}
	);

	test.each(["ahe", "journal"] as const)(
		"%s: one busy budget spans the owner's lock and the room file",
		async (owner) => {
			const room = await openRoom();
			const held = await new NodeRoomOwnerReadReservation(room.filename, owner).acquire();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
			const started = performance.now();
			const refused = outcomeOf(owner === "ahe" ? beginGeneration(room) : append(room)).then(
				(refusal) => `${refusal} after ${performance.now() - started}`
			);
			await vi.advanceTimersByTimeAsync(600);
			const release = holdNativeWriter(room.filename);
			await held.release();
			await vi.advanceTimersByTimeAsync(1100);
			expect(await refused).toBe(
				`${owner === "ahe" ? "SUBSTRATE_FAILURE: database is locked" : "substrate-failure"} after 1000`
			);
			release();
		}
	);

	test("a journal control birth has one busy budget too", async () => {
		const room = await openRoom();
		const birth = await WRITERS["journal retirement control birth"](room);
		const held = await new NodeRoomOwnerReadReservation(room.filename, "journal").acquire();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const started = performance.now();
		const refused = outcomeOf(birth()).then((refusal) => `${refusal} after ${performance.now() - started}`);
		await vi.advanceTimersByTimeAsync(600);
		const release = holdNativeWriter(room.filename);
		await held.release();
		await vi.advanceTimersByTimeAsync(1100);
		expect(await refused).toBe("substrate-failure after 1000");
		release();
	});

	test("a journal write behind a reservation of its own owner is refused as before", async () => {
		const room = await openRoom();
		const held = await new NodeRoomOwnerReadReservation(room.filename, "journal").acquire();
		expect(await outcomeOf(append(room))).toBe("ERR_SQLITE_ERROR");
		await held.release();
		expect(await outcomeOf(append(room))).toBe("ok");
	});

	test("a store that closes during the wait refuses as closed, and the writer behind it still writes", async () => {
		const room = await openRoom();
		const behind = createNodeRoomLiveJournalStore({ filename: room.filename });
		cleanups.push(() => behind.close());
		const cas = await WRITERS["journal retirement control CAS"](room);
		const holder = issue(room.issuance);
		await holder.entered;
		const flows = [
			beginGeneration(room),
			append(room),
			cas(),
			openScope(room, "gate-snapshot"),
			append({ ...room, journal: behind }, 1),
		].map(outcomeOf);
		await pause(20);
		const closed = [room.ahe, room.journal, room.snapshots].map((store) => store.close());
		holder.sign();
		expect(await Promise.all([holder.done, ...flows])).toEqual([
			"ok",
			"STORE_CLOSED",
			"store-closed",
			"store-closed",
			"ok", // the snapshot store joins its scheduled operations before it closes
			"ok",
		]);
		await Promise.all(closed);
		expectFree(room.filename);
	});
});

describe("a wait that its operation outlives", () => {
	test("a snapshot operation aborted or released meanwhile says so, however long the signature takes", async () => {
		const room = await openRoom();
		const scope = await openScope(room, "gate-snapshot");
		const released = await openScope(room, "gate-snapshot");
		await scope.complete(await receiptFor(scope as never, fixture("gate-snapshot")));
		const abort = new AbortController();
		const { signal } = abort;
		const holder = issue(room.issuance);
		await holder.entered;
		const flows = [
			scope.retainForRecovery({ signal }),
			scope.status({ signal }),
			room.snapshots.sweepExpired({ signal }),
			room.snapshots.inspectRecovery(fixture("gate-snapshot").declaration, { signal }),
			released.status(),
		].map(outcomeOf);
		const freed = released.release();
		abort.abort();
		// None of them waits first: the holder is still signing.
		expect(await Promise.race([Promise.all(flows), pause(500).then(() => "waited")])).toEqual([
			"aborted",
			"aborted",
			"aborted",
			"aborted",
			"closed",
		]);
		await freed;
		holder.sign();
		expect(await holder.done).toBe("ok");
		expectFree(room.filename);
	});

	test("a snapshot operation aborted during its wait is aborted, not busy, when the wait expires", async () => {
		const room = await openRoom();
		const abort = new AbortController();
		const holder = issue(room.issuance);
		await holder.entered;
		const swept = outcomeOf(room.snapshots.sweepExpired({ signal: abort.signal }));
		await pause(20);
		abort.abort();
		expect(await swept).toBe("aborted");
		holder.sign();
		expect(await holder.done).toBe("ok");
		expectFree(room.filename);
	});

	test("a role reconciliation aborted before it has its dependency locks is aborted, not busy", async () => {
		const room = await openRoom();
		await retain(room, "gate-snapshot");
		await retain(
			room,
			"gate-snapshot",
			createSnapshotQuarantineFixture({ objectId: "gate-snapshot", epoch: 5, chunks: [Uint8Array.of(1)] })
		);
		const { objectId } = fixture("gate-snapshot").declaration.scope;
		const inventory = await must(room.snapshots.captureRecoveryRoleInventory, "inventory")({ objectId });
		expect(inventory.scopes).toHaveLength(2);
		const abort = new AbortController();
		const holder = issue(room.issuance);
		await holder.entered;
		const reconciled = outcomeOf(
			must(room.snapshots.reconcileRecoveryRoles, "reconcile")(
				{ custody: inventory.custody, protectedScopes: [inventory.scopes[0].scope] } as never,
				{ signal: abort.signal }
			)
		);
		await pause(20);
		abort.abort();
		expect(await reconciled).toBe("aborted");
		holder.sign();
		expect(await holder.done).toBe("ok");
		expectFree(room.filename);
	});

	test("a journal control birth whose store closed meanwhile is closed, not busy, when the wait expires", async () => {
		const room = await openRoom();
		const holder = issue(room.issuance);
		await holder.entered;
		const born = outcomeOf((await WRITERS["journal retirement control birth"](room))());
		await pause(20);
		const closed = room.journal.close();
		expect(await born).toBe("store-closed");
		holder.sign();
		expect(await holder.done).toBe("ok");
		await closed;
	});

	test("a journal write whose store closed meanwhile takes no lock", async () => {
		const room = await openRoom();
		const holder = issue(room.issuance);
		await holder.entered;
		const written = outcomeOf(append(room));
		await pause(20);
		const closed = room.journal.close();
		const lock = await new NodeRoomOwnerReadReservation(room.filename, "journal").acquire();
		holder.sign();
		expect(await holder.done).toBe("ok");
		// It neither waits for the reservation nor takes the lock after it.
		expect(await Promise.race([written, pause(500).then(() => "waited")])).toBe("store-closed");
		await lock.release();
		await closed;
	});
});

describe("a transition whose owner lock fails to release", () => {
	test.each([
		["journal retirement control CAS", "ok", 1],
		["issuance retirement control CAS", "ok", 1],
		["AHE reclamation", "AHE_RECLAMATION_RETRY_REQUIRED", 2], // its own ROLLBACK comes first
	] as const)("%s still reports its native outcome", async (name, outcome, nth) => {
		const room = await openRoom();
		let write: Write;
		if (name === "AHE reclamation") {
			const { source } = await d109cBoundedCheckpoint(room.ahe);
			const maintenance = must(resolveNodeAheReclamationMaintenance(room.ahe), "AHE maintenance");
			write = (): Promise<unknown> => maintenance.reclaimClosedEpoch(source.reclamation);
		} else write = await WRITERS[name](room);
		const exec = DatabaseSync.prototype.exec;
		let rollbacks = 0;
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string): void {
			if (sql === "ROLLBACK" && ++rollbacks === nth) throw new Error("lock rollback failed");
			exec.call(this, sql);
		});
		try {
			expect(await outcomeOf(write())).toBe(outcome);
			expect(rollbacks).toBeGreaterThanOrEqual(nth);
		} finally {
			vi.restoreAllMocks();
		}
		expectFree(room.filename);
	});
});

describe("the issue that holds the room file", () => {
	test("registers it from its first BEGIN to its end, whatever the end", async () => {
		const room = await openRoom();
		const seen: boolean[] = [];
		const run = (sign: () => Promise<Uint8Array>): Promise<string> =>
			outcomeOf(
				room.issuance.transactIssue({ objectId, author: AUTHOR }, async (sequence, admit) => {
					const commit = commitFor(sequence);
					const signed = must(admit, "admission")(commit.envelope.canonicalPreimageBytes, sign);
					seen.push(nativeWriterHeld(room.filename)); // in the very frame of its BEGIN
					commit.envelope.signature.set(await signed);
					seen.push(nativeWriterHeld(room.filename));
					return commit;
				})
			);
		expect(await run(() => Promise.reject(new Error("signer refused")))).toBe("ISSUANCE_OUTCOME_UNKNOWN");
		expectFree(room.filename);
		expect(await run(() => Promise.resolve(commitFor(0).envelope.signature))).toBe("ok");
		expectFree(room.filename);
		// The idle writer it parked holds nothing, and the next issue reuses it.
		expect(await run(() => Promise.resolve(commitFor(1).envelope.signature))).toBe("ok");
		expectFree(room.filename);
		expect(seen).toEqual([true, true, true, true, true]);
	});

	test("releases it when its store closes during the signature", async () => {
		const room = await openRoom();
		const holder = issue(room.issuance);
		await holder.entered;
		const written = outcomeOf(append(room));
		await pause(20);
		const closed = room.issuance.close();
		holder.sign();
		expect(await holder.done).toBe("ISSUANCE_STORE_CLOSED");
		await closed;
		expect(await written).toBe("ok");
		expectFree(room.filename);
	});

	test("releases it when a phase commit fails", async () => {
		const room = await openRoom();
		const exec = DatabaseSync.prototype.exec;
		let fail = true;
		vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string): void {
			if (fail && sql === "COMMIT") {
				fail = false;
				throw new Error("disk full");
			}
			exec.call(this, sql);
		});
		try {
			const holder = issue(room.issuance);
			expect(await holder.done).not.toBe("ok");
		} finally {
			vi.restoreAllMocks();
		}
		expectFree(room.filename);
		expect(await outcomeOf(append(room))).toBe("ok");
	});

	test("never waits for itself: marks, plans, blocks and commits of its own store follow it", async () => {
		const room = await openRoom();
		const longestFreeze = watchThread();
		const first = issue(room.issuance);
		await first.entered;
		const second = issue(room.issuance, false, "second");
		const block = outcomeOf(reserveBlock(room.issuance, "third"));
		const own = outcomeOf(
			room.issuance.transactIssue({ objectId, author: "fourth" }, (sequence) =>
				Promise.resolve(commitFor(sequence, "fourth"))
			)
		);
		await pause(20);
		first.sign();
		second.sign();
		expect(await Promise.all([first.done, second.done, block, own])).toEqual(["ok", "ok", "ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
		expectFree(room.filename);
	});
});

describe("the other in-process holders of the room file", () => {
	test("a retirement session and an issue take turns, and other owners wait for both", async () => {
		const room = await openRoom();
		const session = await openNodeRoomRetirementSession({ filename: room.filename });
		const holder = issue(room.issuance);
		await holder.entered;
		const longestFreeze = watchThread();
		let finish!: () => void;
		const retired = outcomeOf(
			session.runWrite(() => new Promise<void>((resolve) => (finish = resolve))).then(() => session.commit())
		);
		const writes = [beginGeneration(room), append(room), openScope(room, "gate-snapshot")].map(outcomeOf);
		await pause(20);
		holder.sign();
		expect(await holder.done).toBe("ok");
		while (finish === undefined) await pause(5);
		const late = outcomeOf(append(room, 1));
		await pause(20);
		finish();
		expect(await Promise.all([retired, ...writes, late])).toEqual(["ok", "ok", "ok", "ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
		expectFree(room.filename);
	});

	test("the single-commit coordinator waits for an issue", async () => {
		const room = await openRoom();
		const coordinator = must(resolveNodeRoomSingleCommitCoordinator(room.issuance, room.journal), "coordinator");
		await reserveBlock(room.issuance);
		const holder = issue(room.issuance, false, "second");
		await holder.entered;
		const longestFreeze = watchThread();
		const canonicalPreimageBytes = encodeCanonical({
			anchor: material.scope.anchorDigest,
			author: AUTHOR,
			authorSequence: 0,
			epoch: 0,
			kind: "drp-vertex",
			objectId,
			protocolMajor: 3,
		});
		const scope = { objectId, author: AUTHOR };
		const envelope = {
			canonicalPreimageBytes,
			digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
			signature: new Uint8Array(64).fill(1),
		};
		const commit = {
			authorSequence: 0,
			envelope,
			issuedRecord: { authorSequence: 0, envelope, scope },
			outboxEntry: { authorSequence: 0, envelope, scope },
		};
		const committed = outcomeOf(
			coordinator.commitSingleAtomic({
				issuance: { scope, commits: [commit], publishState: "pending" },
				journal: {
					scope: material.scope,
					rows: [{ author: AUTHOR, authorSequence: 0, vertexDigest: Buffer.from(envelope.digest).toString("hex") }],
				},
			})
		);
		const appended = outcomeOf(append(room, 5));
		await pause(20);
		holder.sign();
		expect(await Promise.all([holder.done, committed, appended])).toEqual(["ok", "ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
		expectFree(room.filename);
	});
});

describe("an uncontended write", () => {
	test("begins in its caller's frame, under its owner's lock", async () => {
		const room = await openRoom();
		const begun = watchBegins(room);
		try {
			const writes = [beginGeneration(room), append(room)];
			expect(begun).toEqual([["ahe"], ["journal"]]);
			expect(await Promise.all(writes.map(outcomeOf))).toEqual(["ok", "ok"]);
		} finally {
			vi.restoreAllMocks();
		}
	});
});
