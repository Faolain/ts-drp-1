// Decision row 234 (formal/ahe-retirement-admission-memo.qnt). A member's lull pass acquires the AHE coordinator's
// retirement control about nine times and compares (writes) it two to three times; before this row every one of
// those re-admitted the object's whole bounded native image (every generation record, promotion and blob, each blob
// read and hashed), about 1,100 of the pass's ~5,000 SQL statements, though nothing changed in between. The pass's
// shape is replayed here against one SQLite AHE store: the admission must be answered from the connection's exact
// revision when nothing changed, and read in full after every write and every foreign commit.
import {
	type AheBoundedRecoveryRoleStore,
	type AheGenerationPartition,
	aheRetirementGenerationIdentity,
	type AheRetirementPreparation,
	decodeGenerationRecordV1,
	digestBlob,
	type GenerationRef,
	parseGenerationId,
	parseStorageObjectId,
	type StorageObjectId,
	type StoreResult,
} from "@ts-drp/storage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";

import { createSqliteAheDurableStore } from "../src/index.js";

function must<T>(result: StoreResult<T>): T {
	if (!result.ok) throw new TypeError(`fixture failed: ${result.reason}`);
	return result.value;
}

// Every SQLite statement execution (prepared statements and exec), by kind, while `on`.
const counts = { on: false, statements: 0, blobs: 0, transactions: 0 };
const restores: (() => void)[] = [];
function countStatements(): void {
	const statement = StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	for (const method of ["get", "all", "run", "iterate"]) {
		const original = statement[method];
		statement[method] = function (this: StatementSync, ...args: unknown[]): unknown {
			if (counts.on) {
				counts.statements++;
				if (/\bFROM\s+blobs\b/iu.test(this.sourceSQL)) counts.blobs++;
			}
			return original.apply(this, args);
		};
		restores.push(() => (statement[method] = original));
	}
	const database = DatabaseSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const exec = database.exec;
	database.exec = function (this: DatabaseSync, ...args: unknown[]): unknown {
		if (counts.on) {
			counts.statements++;
			if (/^\s*BEGIN\b/iu.test(String(args[0]))) counts.transactions++;
		}
		return exec.apply(this, args);
	};
	restores.push(() => (database.exec = exec));
}
const directories: string[] = [];
afterEach(async () => {
	for (const restore of restores.splice(0)) restore();
	counts.on = false;
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const BLOBS = 6;
// The statements one use costs besides its admission (calibrated: control and head reads, revision reads, BEGIN/COMMIT).
const STATEMENTS_PER_USE = 16;

type RetirementStore = AheBoundedRecoveryRoleStore &
	Required<Pick<AheBoundedRecoveryRoleStore, "acquireRetirementControl">>;

function hasRetirementControl(store: AheBoundedRecoveryRoleStore): store is RetirementStore {
	return typeof store.acquireRetirementControl === "function";
}

async function seeded(): Promise<{
	store: RetirementStore;
	filename: string;
	objectId: StorageObjectId;
	refs: GenerationRef[];
	preparation: AheRetirementPreparation;
	generations: AheGenerationPartition;
}> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-ahe-admission-churn-"));
	directories.push(directory);
	const filename = join(directory, "store.sqlite");
	const store = createSqliteAheDurableStore({ filename });
	if (!hasRetirementControl(store)) throw new TypeError("retirement control is unavailable");
	const objectId = must(parseStorageObjectId(`admission-churn:${"a".repeat(32)}`));
	const generationId = must(parseGenerationId("a".repeat(64)));
	const payloads = Array.from({ length: BLOBS }, (_, index) => Uint8Array.of(index + 1, index + 2, index + 3));
	const refs = payloads.map((bytes) => ({ digest: must(digestBlob(bytes)), byteLength: bytes.byteLength }));
	const absent = { kind: "none" as const, objectId };
	must(await store.beginGeneration({ objectId, generationId, baseExpectedHead: absent, closure: refs }));
	for (const [index, bytes] of payloads.entries()) {
		must(await store.putCachedBlob({ objectId, generationId, digest: refs[index].digest, bytes }));
		must(await store.promoteReference({ objectId, generationId, digest: refs[index].digest }));
	}
	must(await store.completeGeneration({ objectId, generationId }));
	const head = must(await store.swapHead({ objectId, generationId, expectedHead: absent })).head;
	const raw = new DatabaseSync(filename);
	const record = raw
		.prepare("SELECT record FROM generations WHERE object_id=? AND generation_id=?")
		.get(objectId, generationId)?.record;
	raw.close();
	if (!(record instanceof Uint8Array)) throw new Error("missing generation record");
	const generation = must(decodeGenerationRecordV1(record));
	const recordDigest = must(digestBlob(record));
	const preparation: AheRetirementPreparation = {
		head,
		floorEpoch: 2,
		floorAnchor: "c".repeat(64),
		decisionDigest: "d".repeat(64),
		sourceProofDigest: "e".repeat(64),
		generationRecordDigests: [recordDigest],
		snapshotScopes: [],
		protectedIndices: [],
		retireIndices: [],
		domains: Array.from(
			{ length: 8 },
			(_, index) =>
				[
					2 ** index,
					new Uint8Array(32).fill(index + 1),
					new Uint8Array(32).fill(index + 2),
					index,
					new Uint8Array(32).fill(index + 3),
					new Uint8Array(32).fill(index + 4),
					index + 1,
				] as const
		),
	};
	const generations = {
		recordDigests: [recordDigest],
		identities: [{ generationId, identityDigest: aheRetirementGenerationIdentity(generation) }],
		protectedIndices: [0],
		retireIndices: [],
	};
	return {
		store,
		filename,
		objectId,
		refs,
		preparation,
		generations,
	};
}

test("a lull pass's coordinator acquisitions and compares admit the unchanged AHE image once per write, not once per use", async () => {
	const { store, objectId, preparation, generations } = await seeded();
	countStatements();
	const digests: string[] = [];
	const acquireRelease = async (): Promise<void> => {
		const read = must(await store.acquireRetirementControl(objectId));
		digests.push(read.imageDigest);
		await read.release();
	};
	try {
		// The control's birth (its first write) happens before the pass: a lull pass meets an existing control.
		await acquireRelease();
		counts.on = true;
		await acquireRelease();
		const one = { ...counts };
		// The pass: two acquisitions, a compare (prepare), two acquisitions, a compare (commit), four acquisitions.
		await acquireRelease();
		const prepare = must(await store.acquireRetirementControl(objectId));
		digests.push(prepare.imageDigest);
		const prepared = must(await prepare.prepareBound({ preparation, generations }));
		await prepare.release();
		expect(prepared.active?.phase).toBe("prepared");
		await acquireRelease();
		await acquireRelease();
		const commit = must(await store.acquireRetirementControl(objectId));
		digests.push(commit.imageDigest);
		const completed = must(
			await commit.commitPrepared({
				decisionDigest: preparation.decisionDigest,
				sourceProofDigest: preparation.sourceProofDigest,
			})
		);
		await commit.release();
		expect(completed.active).toBeNull();
		for (let index = 0; index < 4; index++) await acquireRelease();
		counts.on = false;
		// The image never changed: every acquisition saw the same digest.
		expect(new Set(digests).size).toBe(1);
		// Writes stay exactly as durable: the same transactions are opened as before (each acquisition one, each compare
		// its write transaction and its post-image readback).
		expect(counts.transactions).toBe(1 + 1 + (1 + 2) + 1 + 1 + (1 + 2) + 4);
		// One whole admission reads every blob (a length preflight and the bytes). Ten acquisitions and two compares
		// (each with its two admissions and its post-image readback) admitted the unchanged image 16 times before this
		// row. Now the first acquisition reads it in full, and each compare twice: its admission of the proposed control
		// (another charge) and its post-image readback after its own write; every other use is the memo's answer.
		expect(one.blobs).toBe(2 * BLOBS);
		expect(counts.blobs).toBeLessThanOrEqual((1 + 2 * 2) * one.blobs);
		// Every other statement of an admission is gone too: at most five whole admissions plus the control, head,
		// revision and transaction statements of each of the 16 uses.
		expect(counts.statements).toBeLessThanOrEqual(5 * one.statements + 16 * STATEMENTS_PER_USE);
	} finally {
		counts.on = false;
		await store.close();
	}
});

test("a foreign commit to the AHE file between acquisitions is admitted in full, never served from the memo", async () => {
	const { store, filename, objectId, refs } = await seeded();
	try {
		const first = must(await store.acquireRetirementControl(objectId));
		await first.release();
		const raw = new DatabaseSync(filename);
		try {
			// Another connection corrupts one promoted blob: the whole admission must see it.
			expect(
				raw.prepare("UPDATE blobs SET bytes=? WHERE digest=?").run(Uint8Array.of(9, 9, 9), refs[0].digest).changes
			).toBe(1);
		} finally {
			raw.close();
		}
		const after = await store.acquireRetirementControl(objectId);
		expect(after.ok).toBe(false);
	} finally {
		await store.close();
	}
});
