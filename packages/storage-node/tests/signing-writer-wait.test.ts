import { decodeCanonical } from "@ts-drp/canonical";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import { type CurrentAnchorTrust } from "@ts-drp/protocol-v3";
import { createCreatorSealActor } from "@ts-drp/seal/creator";
import {
	type CreatorCloseEvidenceAdapter,
	type CreatorCloseEvidenceRecord,
	resolveCreatorCloseEvidenceStore,
} from "@ts-drp/seal/internal/creator-close-intent";
import {
	resolveSealStorePort,
	signingRetirementFrameDigest,
	type SigningRetirementPreparation,
} from "@ts-drp/seal/internal/storage-port";
import type { ArchiveIndexPosition, ArchiveStorage, ArchiveStorageRead } from "@ts-drp/storage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";

import { mintSealDetailRetirementIntent } from "../../seal/src/internal/seal-vote-intent.js";
import { prepareCreatorActorFixture } from "../../storage-browser/tests/assets/phase-5e-creator-actor-entry.js";
import { createNodeArchiveStorage } from "../src/archive.js";
import { LocalSessionLifetime } from "../src/internal/local-session-lifetime.js";
import { SqliteNativeReadReservationOwner } from "../src/internal/native-read-reservation.js";
import { holdNativeWriter, nativeWriterHeld } from "../src/internal/native-writer-gate.js";
import {
	acquireAllNodeRoomOwnerLocks,
	nodeRoomOwnerWriteFiles,
	prepareNodeRoomDatabase,
} from "../src/internal/room-database.js";
import { acquireSqliteSigningLease, type SqliteSigningLease } from "../src/internal/signing-lease.js";
import { readSqliteSigningImage } from "../src/internal/signing-retirement.js";
import {
	acquireNodeDisposableSessionAccount,
	createNodeRoomHeadAuthority,
	type NodeRoomHeadAuthority,
	resolveNodeDisposableSessionAccount,
	withNodeRoomGenesisCreation,
} from "../src/room-head.js";
import { openNodeSealEvidenceStore } from "../src/seal-evidence.js";
import { openNodeSealVoteStore } from "../src/seal-vote.js";

// A signing write is one synchronous transaction. While a read reservation of the same thread holds the signing
// file (legacy layout) or the room's signing lock file (room database), its BEGIN slept the only thread that could
// release the holder for the whole busy_timeout, then failed "database is locked". The voter takes that failure for
// an unknown outcome and never signs again. The write now waits for the holders first (nativeWriterWaits).
// signing-writer-wait.interleaving.property.test.ts searches the interleavings; these are the shapes by name.

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temporaryFile(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-signing-writer-wait-"));
	cleanups.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "store.sqlite");
}

function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("missing fixture value");
	return value;
}

const outcomeOf = (operation: Promise<unknown>): Promise<string> =>
	operation.then(
		(value) =>
			(value as { ok?: boolean } | undefined)?.ok === false ? String(Reflect.get(value as object, "reason")) : "ok",
		(error: unknown) => (error as Error).message
	);

const hostTurns = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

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

type Release = () => Promise<void> | void;

/**
 * Writes while a holder holds: the thread keeps running, the write ends only after the release, and succeeds.
 * @param release - Releases the holder.
 * @param write - The write.
 */
async function expectWaits(release: Release, write: () => Promise<unknown>): Promise<void> {
	const longestFreeze = watchThread();
	let ended = false;
	const written = outcomeOf(write()).finally(() => {
		ended = true;
	});
	await hostTurns(50);
	expect(ended).toBe(false);
	await release();
	expect(await written).toBe("ok");
	expect(longestFreeze()).toBeLessThan(900);
}

/**
 * Writes while a holder outlives the busy budget: the usual busy failure, at the budget's end, without a freeze.
 * @param write - The write.
 */
async function expectBusyAtBudget(write: () => Promise<unknown>): Promise<void> {
	const longestFreeze = watchThread();
	const started = performance.now();
	await expect(write()).rejects.toMatchObject({
		message: "database is locked",
		code: "ERR_SQLITE_ERROR",
		errcode: 5,
	});
	expect(performance.now() - started).toBeGreaterThanOrEqual(990);
	expect(longestFreeze()).toBeLessThan(900);
}

const LAYOUTS = {
	"legacy-six-store": { roomMode: false, files: (file: string): readonly string[] => [file] },
	"room-database": { roomMode: true, files: (file: string) => nodeRoomOwnerWriteFiles(file, "signing") },
} as const;
type Layout = keyof typeof LAYOUTS;

type VotePort = NonNullable<ReturnType<typeof resolveSealStorePort>>;
interface Signing {
	readonly file: string;
	readonly vote: Awaited<ReturnType<typeof openNodeSealVoteStore>>;
	readonly evidence: Awaited<ReturnType<typeof openNodeSealEvidenceStore>>;
	readonly votes: VotePort;
	readonly evidences: CreatorCloseEvidenceAdapter;
}

async function preparedFile(layout: Layout): Promise<Readonly<{ file: string; initialization: "create" | "reopen" }>> {
	const file = await temporaryFile();
	if (!LAYOUTS[layout].roomMode) return { file, initialization: "create" };
	prepareNodeRoomDatabase({ filename: file, initialization: "create" });
	return { file, initialization: "reopen" };
}

/**
 * The room's two signing stores, as a room host opens them: aliases of one signing database.
 * @param layout - The room's storage layout.
 * @param session - The local session that owns the stores, if any.
 * @returns The opened stores.
 */
async function open(layout: Layout, session?: LocalSessionLifetime): Promise<Signing> {
	const { roomMode } = LAYOUTS[layout];
	const { file, initialization } = await preparedFile(layout);
	const vote = await openNodeSealVoteStore({ filename: file, initialization }, session, roomMode);
	cleanups.push(() => vote.close());
	const evidence = await openNodeSealEvidenceStore({ filename: file, initialization: "reopen" }, session, roomMode);
	cleanups.push(() => evidence.close());
	const votes = required(resolveSealStorePort(vote.store));
	return { file, vote, evidence, votes, evidences: required(resolveCreatorCloseEvidenceStore(evidence.store)) };
}

const objectId = "room";
const evidenceOf = (signing: Signing, signerId: string, epoch = 0): CreatorCloseEvidenceRecord => ({
	anchor: "a".repeat(64),
	epoch,
	objectId,
	signerId,
	phase: "prepared",
	revision: 0,
	storageIncarnation: signing.evidence.observation.incarnation,
	valueDigest: "b".repeat(64),
	signerPublicKey: new Uint8Array(32),
	exactCanonicalCutValueBytes: new Uint8Array([1, 2]),
	exactCanonicalPrepareQcBytes: null,
	exactCanonicalCommitQcBytes: null,
	exactCanonicalTrustStateRecordBytes: null,
});
const preparation = (throughEpoch: number): SigningRetirementPreparation => ({
	throughEpoch,
	protectedEpochs: [],
	decisionDigest: "a".repeat(64),
	sourceProofDigest: "b".repeat(64),
});

/**
 * Two aliases of one signing database whose finalized evidence of epoch 0 is fenced and ready to drain.
 * @param layout - The room's storage layout.
 * @param session - The local session that owns the draining alias, if any.
 * @returns The aliases and the drain's plan.
 */
async function openDrain(
	layout: Layout,
	session?: LocalSessionLifetime
): Promise<
	Readonly<{
		file: string;
		drainer: SqliteSigningLease;
		other: SqliteSigningLease;
		plan: Parameters<Observation["beginEvidenceDrain"]>[0];
	}>
> {
	const { roomMode } = LAYOUTS[layout];
	const { file, initialization } = await preparedFile(layout);
	const [drainer, other] = [initialization, "reopen" as const].map((initialization) =>
		acquireSqliteSigningLease({ filename: file, initialization }, session, roomMode)
	);
	cleanups.push(() => Promise.allSettled([drainer.close(), other.close()]));
	const { database, retirement } = drainer;
	await drainer.run(true, () =>
		database.put("sealEvidence", [objectId, 0, "creator"], {
			...{ objectId, epoch: 0, signerId: "creator", revision: 0 },
			phase: "finalized",
			storageIncarnation: database.incarnation,
		})
	);
	await (await retirement.acquire({ objectId })).prepareFence(preparation(0));
	await (await retirement.acquire({ objectId })).commitPrepared();
	const image = database.transact(false, () => readSqliteSigningImage(database, objectId));
	const entries = image.frames.flatMap((bytes) => {
		const [family, key] = decodeCanonical(bytes) as [string, readonly [string, number, string]];
		return family === "sealEvidence" ? [{ key, revision: 0, frameDigest: signingRetirementFrameDigest(bytes) }] : [];
	});
	return { file, drainer, other, plan: { baseControl: image.control, entries, sourceDataDigest: image.dataDigest } };
}
const signingRows = (file: string): unknown => {
	const raw = new DatabaseSync(file, { readOnly: true });
	try {
		return raw.prepare("SELECT * FROM signing_rows").all();
	} finally {
		raw.close();
	}
};
type Observation = Awaited<ReturnType<SqliteSigningLease["retirement"]["acquire"]>>;

const holdVotes = (signing: Signing): Promise<Readonly<{ release(): Promise<void> }>> =>
	required(signing.votes.acquireSigningDependencyObservation)({ objectId });
const holdEvidence = (signing: Signing): Promise<Readonly<{ release(): Promise<void> }>> =>
	required(signing.evidences.acquireSigningDependencyObservation)({ objectId });

describe.each(Object.keys(LAYOUTS) as Layout[])("a signing write during a read reservation (%s)", (layout) => {
	const held = (signing: Signing): boolean => LAYOUTS[layout].files(signing.file).some(nativeWriterHeld);

	test.each([
		["the other store of the room", holdVotes],
		["its own store", holdEvidence],
	])("an evidence write waits for a reservation of %s, then succeeds", async (_name, hold) => {
		const signing = await open(layout);
		const reservation = await hold(signing);
		await expectWaits(
			() => reservation.release(),
			() => signing.evidences.put(evidenceOf(signing, "creator"), null)
		);
		expect(await signing.evidences.readAll()).toHaveLength(1);
		expect(held(signing)).toBe(false);
	});

	test("a creator's whole seal survives a reservation taken after each of its durable phases", async () => {
		const signing = await open(layout),
			prepared = prepareCreatorActorFixture();
		const reads: Promise<string>[] = [];
		const readFor = async (milliseconds: number): Promise<void> => {
			const read = await required(signing.evidences.acquireSigningDependencyObservation)({
				objectId: (prepared.currentTrust as CurrentAnchorTrust).objectId,
			});
			await hostTurns(milliseconds);
			await read.release();
		};
		const { signer } = await createRecoverableFinalitySigner({ seed: new Uint8Array(32).fill(0x31) });
		const opened = await createCreatorSealActor({
			currentTrust: prepared.currentTrust,
			evidenceStore: signing.evidence.store,
			signer,
			storageIncarnation: signing.vote.observation.incarnation,
			voteStore: signing.vote.store,
			onObservation: () => void reads.push(outcomeOf(readFor(20))),
		});
		if (!opened.ok) throw new Error(opened.reason);
		cleanups.push(() => opened.actor.stop());
		const longestFreeze = watchThread();
		expect(await opened.actor.close({ closeInput: prepared.closeInput })).toMatchObject({ ok: true });
		expect(opened.actor.status()).toMatchObject({ phase: "finalized", terminal: false });
		expect(reads.length).toBeGreaterThan(3);
		expect(new Set(await Promise.all(reads))).toEqual(new Set(["ok"]));
		expect(longestFreeze()).toBeLessThan(900);
	});

	test("a retirement transition releases its own read, then waits for the other store's", async () => {
		const signing = await open(layout);
		const acquire = required(signing.votes.acquireRecoveryRetirementObservation);
		for (const transition of ["prepareFence", "commitPrepared"] as const) {
			const observation = await acquire({ objectId });
			const reservation = await holdEvidence(signing);
			await expectWaits(
				() => reservation.release(),
				() => (transition === "prepareFence" ? observation.prepareFence(preparation(0)) : observation.commitPrepared())
			);
		}
	});

	test("an evidence drain releases its own read, then waits for the other store's at each step", async () => {
		const { drainer, other, plan } = await openDrain(layout);
		const { database, retirement } = drainer;
		for (const step of ["begin", "batch"]) {
			const observation = await retirement.acquire({ objectId });
			const reservation = await other.retirement.acquireDependency({ objectId });
			await expectWaits(
				() => reservation.release(),
				() => (step === "begin" ? observation.beginEvidenceDrain(plan) : observation.drainEvidenceBatch())
			);
		}
		expect(database.transact(false, () => database.rows("sealEvidence", objectId))).toEqual([]);
	});

	test("writes and reservations waiting for one holder each get their turn", async () => {
		const signing = await open(layout);
		const reservation = await holdVotes(signing);
		const longestFreeze = watchThread();
		const writes = ["a", "b", "c", "d"].map((signerId) =>
			outcomeOf(signing.evidences.put(evidenceOf(signing, signerId), null))
		);
		// A reader that joins the held group keeps it held after the first one released.
		const joined = await holdEvidence(signing);
		await reservation.release();
		await hostTurns(20);
		await joined.release();
		expect(await Promise.all(writes)).toEqual(["ok", "ok", "ok", "ok"]);
		expect(longestFreeze()).toBeLessThan(900);
		expect(await signing.evidences.readAll()).toHaveLength(4);
	});

	test("a waiting write is decided by what the writes ahead of it left, not by what it saw before", async () => {
		const signing = await open(layout);
		const acquire = required(signing.votes.acquireRecoveryRetirementObservation);
		const fence = await acquire({ objectId });
		const reservation = await holdEvidence(signing);
		const fenced = fence.prepareFence(preparation(0));
		await hostTurns(20); // it released its own read and waits
		const writes = [
			signing.evidences.put(evidenceOf(signing, "creator", 0), null),
			signing.evidences.put(evidenceOf(signing, "creator", 1), null),
			signing.evidences.put({ ...evidenceOf(signing, "creator", 1), valueDigest: "c".repeat(64) }, null),
		];
		await reservation.release();
		expect(await fenced).toMatchObject({ ok: true });
		expect(await Promise.all(writes)).toEqual([
			{ ok: false, reason: "RETIREMENT_FENCED" },
			{ ok: true, duplicate: false },
			{ ok: false, reason: "EVIDENCE_CONFLICT" },
		]);
	});

	test("an uncontended write commits in its caller's own frame", async () => {
		const signing = await open(layout);
		const other = new DatabaseSync(signing.file, { readOnly: true });
		try {
			const written = signing.evidences.put(evidenceOf(signing, "creator"), null);
			expect(other.prepare("SELECT count(*) AS n FROM signing_rows").get()).toEqual({ n: 1 });
			await written;
		} finally {
			other.close();
		}
	});

	test("a write or a transition behind a reservation that outlives the busy budget fails busy without a freeze", async () => {
		const signing = await open(layout);
		const observation = await required(signing.votes.acquireRecoveryRetirementObservation)({ objectId });
		const reservation = await holdEvidence(signing);
		await Promise.all([
			expectBusyAtBudget(() => signing.evidences.put(evidenceOf(signing, "creator"), null)),
			expectBusyAtBudget(() => observation.prepareFence(preparation(0))),
		]);
		await reservation.release();
		expect(await outcomeOf(signing.evidences.put(evidenceOf(signing, "creator"), null))).toBe("ok");
	});

	test("closing a store refuses its waiting writes as closed and joins them; the other store's still succeeds", async () => {
		const signing = await open(layout);
		const other = await openNodeSealEvidenceStore(
			{ filename: signing.file, initialization: "reopen" },
			undefined,
			LAYOUTS[layout].roomMode
		);
		cleanups.push(() => other.close());
		const fence = await required(signing.evidences.acquireRecoveryRetirementObservation)({ objectId });
		const reservation = await holdVotes(signing);
		const ended: string[] = [];
		const end = (name: string, operation: Promise<unknown>): Promise<void> =>
			outcomeOf(operation).then((outcome) => void ended.push(`${name}: ${outcome}`));
		const flows = [
			end("fence", fence.prepareFence(preparation(0))),
			end("closing store", signing.evidences.put(evidenceOf(signing, "a"), null)),
			end("other store", required(resolveCreatorCloseEvidenceStore(other.store)).put(evidenceOf(signing, "b"), null)),
		];
		await hostTurns(20);
		flows.push(end("close", signing.evidence.close()));
		await hostTurns(20);
		expect(ended).toEqual([]);
		await reservation.release();
		await Promise.all(flows);
		expect(ended.at(-1)).toBe("close: ok");
		expect(ended.toSorted()).toEqual([
			"close: ok",
			"closing store: STORE_CLOSED",
			"fence: STORE_CLOSED",
			"other store: ok",
		]);
	});

	test("closing a store joins its waiting write on its own", async () => {
		const signing = await open(layout);
		const reservation = await holdVotes(signing);
		const written = outcomeOf(signing.evidences.put(evidenceOf(signing, "creator"), null));
		const closing = outcomeOf(signing.evidence.close());
		expect(await Promise.race([closing, hostTurns(20)])).toBeUndefined();
		await reservation.release();
		expect([await written, await closing]).toEqual(["STORE_CLOSED", "ok"]);
	});

	test("closing a store refuses its waiting drain as closed", async () => {
		const { drainer, other, plan } = await openDrain(layout);
		const observation = await drainer.retirement.acquire({ objectId });
		const reservation = await other.retirement.acquireDependency({ objectId });
		const drained = outcomeOf(observation.beginEvidenceDrain(plan));
		await hostTurns(20);
		const closing = drainer.close();
		await reservation.release();
		expect(await drained).toBe("STORE_CLOSED");
		await closing;
		const { database } = other;
		expect(database.transact(false, () => database.rows("sealEvidence", objectId))).toHaveLength(1);
	});

	test("a detail retirement refuses at once, and does not wait, while its own database is being read", async () => {
		const signing = await open(layout);
		const reservation = await holdVotes(signing);
		const started = performance.now();
		const retired = required(signing.votes.retireDetails)(
			mintSealDetailRetirementIntent({
				anchor: "a".repeat(64),
				epoch: 0,
				expectedIncarnation: signing.vote.observation.incarnation,
				expectedRevision: 0,
				finalizedCommitQcBytes: null,
				highestPrepareQcBytes: new Uint8Array(1),
				imageDigest: "a".repeat(64),
				objectId,
				retiredBeforeRound: 1,
				signerId: "creator",
			})
		);
		await expect(retired).rejects.toThrow("SIGNING_READ_NOT_JOINED");
		expect(performance.now() - started).toBeLessThan(500);
		await reservation.release();
	});

	test("a synchronous write that meets a reservation is refused busy at once", async () => {
		const { roomMode } = LAYOUTS[layout];
		const { file, initialization } = await preparedFile(layout);
		const lease = acquireSqliteSigningLease({ filename: file, initialization }, undefined, roomMode);
		cleanups.push(() => lease.close());
		const reservation = await lease.retirement.acquireDependency({ objectId });
		const started = performance.now();
		expect(() => lease.database.transact(true, () => undefined)).toThrow("database is locked");
		expect(performance.now() - started).toBeLessThan(500);
		await reservation.release();
		lease.database.transact(true, () => undefined);
	});
});

describe("a write whose local session is revoked while it waits", () => {
	const newSession = (): LocalSessionLifetime =>
		new LocalSessionLifetime(
			() => undefined,
			() => ({ release: (): void => undefined })
		);

	test("is refused without having written, and the session joins it", async () => {
		const session = newSession();
		const signing = await open("legacy-six-store", session);
		const reservation = await holdVotes(signing);
		const written = outcomeOf(signing.evidences.put(evidenceOf(signing, "creator"), null));
		const joined = session.join().then(() => "joined");
		expect(await Promise.race([joined, hostTurns(20)])).toBeUndefined();
		await reservation.release();
		expect(await written).toBe("LOCAL_SESSION_REVOKED");
		expect(await joined).toBe("joined");
		expect(signingRows(signing.file)).toEqual([]);
	});

	test.each(["fence", "drain"] as const)("is refused as a retirement %s without having written", async (kind) => {
		const session = newSession();
		const { file, drainer, other, plan } = await openDrain("legacy-six-store", session);
		const { retirement } = drainer;
		const observation = await retirement.acquire({ objectId });
		const reservation = await other.retirement.acquireDependency({ objectId });
		const before = signingRows(file);
		const waiting = outcomeOf(
			kind === "fence" ? observation.prepareFence(preparation(1)) : observation.beginEvidenceDrain(plan)
		);
		await hostTurns(20);
		session.revoke();
		await reservation.release();
		expect(await waiting).toBe("LOCAL_SESSION_REVOKED");
		expect(signingRows(file)).toEqual(before);
	});
});

test("a session revoked after its store closed does not fail that close through a waiting transition", async () => {
	const session = new LocalSessionLifetime(
		() => undefined,
		() => ({ release: (): void => undefined })
	);
	const { drainer, other } = await openDrain("legacy-six-store", session);
	const observation = await drainer.retirement.acquire({ objectId });
	const reservation = await other.retirement.acquireDependency({ objectId });
	const waiting = outcomeOf(observation.prepareFence(preparation(1)));
	await hostTurns(20);
	const closing = outcomeOf(drainer.close());
	session.revoke();
	await reservation.release();
	expect([await waiting, await closing]).toEqual(["STORE_CLOSED", "ok"]);
});

describe("a signing write in a room database", () => {
	/**
	 * Holds the room file as the coordinator does: its writer lock and its gate.
	 * @param file - The room file.
	 * @returns The release.
	 */
	function holdRoomFile(file: string): () => void {
		const writer = new DatabaseSync(file);
		const releaseGate = holdNativeWriter(file);
		writer.exec("BEGIN IMMEDIATE");
		return () => {
			writer.exec("ROLLBACK");
			writer.close();
			releaseGate();
		};
	}

	test.each([
		[
			"a retirement that holds every owner's lock",
			(file: string): Promise<Release> => acquireAllNodeRoomOwnerLocks(file),
		],
		[
			"another owner's write that holds the room file",
			(file: string): Promise<Release> => Promise.resolve(holdRoomFile(file)),
		],
	])("waits for %s", async (_name, hold) => {
		const signing = await open("room-database");
		await expectWaits(await hold(signing.file), () => signing.evidences.put(evidenceOf(signing, "creator"), null));
	});

	test("has one busy budget for the signing lock file and the room file together", async () => {
		const signing = await open("room-database");
		const reservation = await holdVotes(signing);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const started = performance.now();
		const refused = outcomeOf(signing.evidences.put(evidenceOf(signing, "creator"), null)).then(
			(outcome) => `${outcome} after ${performance.now() - started}`
		);
		await vi.advanceTimersByTimeAsync(600);
		const releaseRoom = holdRoomFile(signing.file);
		await reservation.release();
		await vi.advanceTimersByTimeAsync(1100);
		expect(await refused).toBe("database is locked after 1000");
		releaseRoom();
	});
});

// The room head and the archive have no part in the signing file, but each made the same synchronous transaction
// meet read reservations of its own file.
describe("a room head write during a read reservation", () => {
	const scope = { objectId: "writer-wait-room", pinnedGenesisAnchorDigest: "0".repeat(64) };
	const stable = { objectId: scope.objectId, epoch: 0, currentAnchorDigest: scope.pinnedGenesisAnchorDigest };
	const next = { ...stable, epoch: 1, currentAnchorDigest: "1".repeat(64) };
	const fence = { decisionDigest: "a".repeat(64), sourceProofDigest: "b".repeat(64), throughEpoch: 0 };

	async function openHeads(): Promise<Readonly<{ head: NodeRoomHeadAuthority; other: NodeRoomHeadAuthority }>> {
		const filename = await temporaryFile();
		const [head, other] = (["create", "reopen"] as const).map((kind) =>
			createNodeRoomHeadAuthority({ filename, initialization: { kind } })
		);
		cleanups.push(() => Promise.all([head.close(), other.close()]));
		await head.create({ scope, stable });
		return { head, other };
	}
	const begin = (head: NodeRoomHeadAuthority): Promise<unknown> =>
		head.begin({ scope, expected: { stable, pending: null }, next });

	test("waits for its own and another authority's reservation, then succeeds", async () => {
		const { head, other } = await openHeads();
		const own = await head.acquireNativeReadReservation({ scope });
		await expectWaits(
			() => own.release(),
			() => begin(head)
		);
		const foreign = await other.acquireNativeReadReservation({ scope });
		await expectWaits(
			() => foreign.release(),
			() => head.commit({ scope, expected: { stable, pending: { previous: stable, next } } })
		);
	});

	test("a retirement transition waits for a reservation taken after it released its own", async () => {
		const { head, other } = await openHeads();
		await begin(head);
		await head.commit({ scope, expected: { stable, pending: { previous: stable, next } } });
		// The control's own release is delivered a few turns after it took effect.
		const acquire = SqliteNativeReadReservationOwner.prototype.acquire;
		const spy = vi.spyOn(SqliteNativeReadReservationOwner.prototype, "acquire").mockImplementationOnce(async function (
			this: SqliteNativeReadReservationOwner
		) {
			const held = await acquire.call(this);
			return {
				check: (): Promise<void> => held.check(),
				release: (): Promise<void> => held.release().then(() => hostTurns(20)),
			};
		});
		const control = await head.acquireRetirementControl({ scope });
		spy.mockRestore();
		const longestFreeze = watchThread();
		const fenced = required(control.fenceDecision)(fence);
		const taken = await other.acquireNativeReadReservation({ scope });
		await hostTurns(60);
		await taken.release();
		expect(await fenced).toMatchObject({ completed: fence });
		expect(longestFreeze()).toBeLessThan(900);
	});

	test("a genesis creation waits for a reservation, then runs", async () => {
		const filename = await temporaryFile();
		const [head, other] = (["create", "reopen"] as const).map((kind) =>
			createNodeRoomHeadAuthority({ filename, initialization: { kind } })
		);
		cleanups.push(() => Promise.all([head.close(), other.close()]));
		const reservation = await other.acquireNativeReadReservation({ scope });
		await expectWaits(
			() => reservation.release(),
			() => withNodeRoomGenesisCreation(head, { scope, bindingDigest: new Uint8Array(32) }, () => Promise.resolve())
		);
	});

	test("a session account's synchronous write is refused busy at once", async () => {
		const profile = { slots: 1, storeScopes: 1, handles: 8 };
		const provider = createNodeRoomHeadAuthority({
			filename: await temporaryFile(),
			initialization: { kind: "create" },
			disposableSessionProfile: profile,
		});
		cleanups.push(() => provider.close());
		const directory = dirname(await temporaryFile());
		const acquire = (): ReturnType<typeof acquireNodeDisposableSessionAccount> =>
			acquireNodeDisposableSessionAccount(provider, { kind: "create", directory, profile });
		const reservation = await provider.acquireNativeReadReservation({ scope });
		const started = performance.now();
		expect(acquire).toThrow("database is locked");
		expect(performance.now() - started).toBeLessThan(500);
		await reservation.release();
		resolveNodeDisposableSessionAccount(acquire()).release();
	});

	test("fails busy at the budget's end without a freeze, and is refused as closed when its authority closes", async () => {
		const { head, other } = await openHeads();
		const reservation = await other.acquireNativeReadReservation({ scope });
		await expectBusyAtBudget(() => begin(head));
		const waiting = outcomeOf(begin(head));
		await hostTurns(20);
		await head.close();
		const started = performance.now();
		expect(await outcomeOf(begin(head))).toBe("ROOM_HEAD_CLOSED");
		expect(performance.now() - started).toBeLessThan(500);
		expect(await waiting).toBe("ROOM_HEAD_CLOSED"); // its budget ends with the holder still there
		await reservation.release();
		expect(await other.read({ scope })).toMatchObject({ ok: true, state: { pending: null } });
	});
});

describe("an archive write during a read reservation", () => {
	const scope = { objectId: "creator:archive-writer-wait", pinnedGenesisAnchorDigest: "1".repeat(64) };
	const options = {
		...scope,
		capacity: {
			maxArtifactBytes: 4096,
			maxTotalEncodedBytes: 65536,
			maxArtifacts: 32,
			maxAppendArtifacts: 8,
			maxAppendEncodedBytes: 16384,
			maxControlBytes: 8192,
			maxReadPageEntries: 4,
			maxReadPageBytes: 8192,
			maxReadHandles: 1,
			maxQueuedCalls: 4,
		},
	};
	type Hold = (position: ArchiveIndexPosition) => Promise<ArchiveStorageRead>;
	async function openArchive(): Promise<
		Readonly<{ archive: ArchiveStorage; own: Hold; foreign: Hold; reserve(): Promise<unknown> }>
	> {
		const filename = await temporaryFile();
		const [archive, other] = (["create", "reopen"] as const).map((initialization) =>
			createNodeArchiveStorage({ filename, initialization, ...options })
		);
		cleanups.push(() => Promise.all([archive.close(), other.close()]));
		const { position } = await archive.inspect();
		const nothing = { artifactBytes: 0, artifactCount: 0, indexEntries: 0, maxArtifactBytes: 0 };
		const reserve = (): Promise<unknown> =>
			archive.reserveCapacity({
				...scope,
				sourceEpoch: 0,
				sourceAnchorDigest: "3".repeat(64),
				expected: position,
				current: nothing,
				continuation: nothing,
			});
		return {
			archive,
			own: (position) => archive.acquireRead(position),
			foreign: (position) => other.acquireRead(position),
			reserve,
		};
	}

	test("lets the open reader read on and release, then succeeds", async () => {
		const { archive, own, reserve } = await openArchive();
		const reader = await own((await archive.inspect()).position);
		await expectWaits(async () => {
			await reader.readIndexFrontier();
			await reader.release();
		}, reserve);
		expect((await archive.inspect()).capacityPromise).not.toBeNull();
	});

	test("lets the reader's operation that was queued behind it overtake", async () => {
		const { archive, own, reserve } = await openArchive();
		const reader = await own((await archive.inspect()).position);
		const longestFreeze = watchThread();
		const written = outcomeOf(reserve());
		await reader.readIndexFrontier();
		await reader.release();
		expect(await written).toBe("ok");
		expect(longestFreeze()).toBeLessThan(900);
	});

	test("keeps the overtaking operations of a reader in their own order", async () => {
		const { archive, own, reserve } = await openArchive();
		const reader = await own((await archive.inspect()).position);
		const written = outcomeOf(reserve());
		const frontier = outcomeOf(reader.readIndexFrontier());
		const missing = reader.lookupArtifact("f".repeat(64)).catch(async (error: Error) => {
			await reader.release();
			throw error;
		});
		expect(await outcomeOf(missing)).toMatch(/^ARCHIVE_ARTIFACT/);
		expect([await frontier, await written]).toEqual(["ok", "ok"]);
	});

	test("is refused for altered bytes at once, without waiting", async () => {
		const { archive, own } = await openArchive();
		const reader = await own((await archive.inspect()).position);
		const started = performance.now();
		const ref = { kind: "index-entry", digest: "d".repeat(64), byteLength: 2 } as const;
		await expect(
			archive.writeArtifact({ intentDigest: "e".repeat(64), ref, bytes: new Uint8Array(2) })
		).rejects.toThrow("ARCHIVE_ARTIFACT_MISSING_OR_ALTERED");
		expect(performance.now() - started).toBeLessThan(500);
		await reader.release();
	});

	test("keeps its place in the queue and counts against its bound", async () => {
		const { archive, own, reserve } = await openArchive();
		const reader = await own((await archive.inspect()).position);
		const written = outcomeOf(reserve());
		await hostTurns(20);
		const read = outcomeOf(reader.readIndexFrontier());
		const inspected = [archive.inspect(), archive.inspect()];
		await expect(archive.inspect()).rejects.toThrow("ARCHIVE_CAPACITY");
		expect(await read).toBe("ok");
		expect(await Promise.race([...inspected, hostTurns(20)])).toBeUndefined();
		await reader.release();
		expect(await written).toBe("ok");
		for (const { capacityPromise } of await Promise.all(inspected)) expect(capacityPromise).not.toBeNull();
	});

	test("fails busy without a freeze when a reader is never released", async () => {
		const { archive, own, reserve } = await openArchive();
		await own((await archive.inspect()).position);
		const longestFreeze = watchThread();
		const started = performance.now();
		expect(await outcomeOf(reserve())).toBe("ARCHIVE_BUSY");
		expect(performance.now() - started).toBeGreaterThanOrEqual(9_900);
		expect(longestFreeze()).toBeLessThan(900);
	}, 30_000);

	test.each(["own", "foreign"] as const)(
		"is refused as closed at once, and joined, when its archive closes behind a reader of its %s",
		async (whose) => {
			const { archive, reserve, ...holds } = await openArchive();
			const reader = await holds[whose]((await archive.inspect()).position);
			const ended: string[] = [];
			const written = outcomeOf(reserve()).then((outcome) => ended.push(outcome));
			await hostTurns(20);
			const started = performance.now();
			await archive.close();
			expect(ended).toEqual(["ARCHIVE_CLOSED"]);
			expect(performance.now() - started).toBeLessThan(500);
			await written;
			await reader.release();
		}
	);
});
