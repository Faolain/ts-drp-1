import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { anchorMaterial } from "./fixtures/journal-anchor-read/material.js";
import {
	acknowledge,
	completedDrain,
	control,
	CURRENT,
	decodeJournalRetirementNativeCarriers,
	fenceAndDrain,
	image,
	membership,
	mutate,
	OLD,
	type OwedAdapter,
	preBAcknowledgedRecord,
	PROTECTED,
} from "./fixtures/journal-drain-ack-owed/scenario.js";
import { decodeCanonical, encodeCanonical, hashDomain } from "../packages/canonical/dist/src/index.js";
import {
	acknowledgeJournalRetirementDrainControl,
	captureJournalRetirementControl,
	type DurableLiveJournalStore,
	encodeJournalRetirementNativeCarriers,
	journalRetirementCanonicalRow,
	journalRetirementOwedSizingControl,
	journalRetirementOwedSizingMargin,
	LIVE_JOURNAL_RETIREMENT_CONTROL_MAX_BYTES,
	LIVE_JOURNAL_RETIREMENT_LIMITS,
	LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX,
	type LiveJournalRetirementControl,
	type LiveJournalRetirementResult,
	type LiveJournalScope,
} from "../packages/live-journal/src/index.js";
import { createBrowserDurableLiveJournalStore } from "../packages/storage-browser/src/live-journal.js";
import { createNodeDurableLiveJournalStore } from "../packages/storage-node/src/live-journal.js";

const NEXT = anchorMaterial(3);

async function requiredControl(store: DurableLiveJournalStore): Promise<LiveJournalRetirementControl> {
	const current = await control(store);
	if (current === null) throw new Error("expected a persisted journal retirement control");
	return current;
}

// Track 50 candidate B (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md, rejoin retention):
// acknowledging a completed journal drain keeps the journal image (the acknowledgement is the completed
// workflow's terminal step) and leaves the drained scopes owed in the control; the next genuine mutation sheds
// their closed membership witness. Before B the acknowledgement dropped the drain record and shed nothing, so a
// drained scope whose drain a lull acknowledged first kept its witness for good. Both native journals run the
// same driver; the fake IndexedDB run is mechanism evidence, not native browser evidence (G28).

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function sqliteAdapter(): OwedAdapter {
	const directory = mkdtempSync(join(tmpdir(), "journal-owed-"));
	const primaryFilename = join(directory, "journal.sqlite");
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	const raw = <T>(use: (database: DatabaseSync) => T): Promise<T> =>
		Promise.resolve().then((): T => {
			const database = new DatabaseSync(`${primaryFilename}.drp-live-journal-v1.sqlite`);
			try {
				return use(database);
			} finally {
				database.close();
			}
		});
	return {
		name: "sqlite",
		open: (reopen): Promise<DurableLiveJournalStore> =>
			Promise.resolve().then((): DurableLiveJournalStore => {
				const store = createNodeDurableLiveJournalStore({
					primaryFilename,
					...(reopen ? { initialization: "reopen" as const } : {}),
				});
				cleanups.push(() => store.close());
				return store;
			}),
		writeRawControl: (objectId, controlBytes): Promise<void> =>
			raw((database) => {
				database
					.prepare("UPDATE retirement_controls SET record=?, plan_record=NULL WHERE object_id=?")
					.run(controlBytes, objectId);
			}),
		readRawControl: (objectId): ReturnType<OwedAdapter["readRawControl"]> =>
			raw((database) => {
				const row = database
					.prepare("SELECT record, plan_record FROM retirement_controls WHERE object_id=?")
					.get(objectId) as { record: Uint8Array; plan_record: Uint8Array | null };
				return {
					record: new Uint8Array(row.record),
					plan: row.plan_record === null ? null : new Uint8Array(row.plan_record),
				};
			}),
	};
}

let databases = 0;
function indexedDbAdapter(): OwedAdapter {
	const primaryDatabaseName = `journal-owed-${process.pid}-${++databases}`;
	const name = `${primaryDatabaseName}--drp-live-journal-v1`;
	const raw = async <T>(
		mode: IDBTransactionMode,
		use: (store: IDBObjectStore) => IDBRequest<T> | undefined
	): Promise<T | undefined> => {
		const database = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(name);
			request.onsuccess = (): void => resolve(request.result);
			request.onerror = (): void => reject(request.error);
		});
		try {
			const storeName = [...database.objectStoreNames].find((candidate) => candidate.endsWith("retirementControls"));
			if (storeName === undefined) throw new Error("no retirement control store");
			const transaction = database.transaction(storeName, mode);
			const request = use(transaction.objectStore(storeName));
			await new Promise<void>((resolve, reject) => {
				transaction.oncomplete = (): void => resolve();
				transaction.onerror = (): void => reject(transaction.error);
			});
			return request?.result;
		} finally {
			database.close();
		}
	};
	return {
		name: "indexeddb",
		open: async (): Promise<DurableLiveJournalStore> => {
			const store = await createBrowserDurableLiveJournalStore({ primaryDatabaseName });
			cleanups.push(() => store.close());
			return store;
		},
		writeRawControl: async (objectId, controlBytes): Promise<void> => {
			await raw("readwrite", (store) => store.put({ objectId, record: controlBytes }));
		},
		readRawControl: async (objectId): ReturnType<OwedAdapter["readRawControl"]> => {
			const value = (await raw("readonly", (store) => store.get(objectId))) as {
				record: Uint8Array;
				planRecord?: Uint8Array;
			};
			return {
				record: new Uint8Array(value.record),
				plan: value.planRecord === undefined ? null : new Uint8Array(value.planRecord),
			};
		},
	};
}

const adapters = [
	["sqlite", sqliteAdapter],
	["indexeddb", indexedDbAdapter],
] as const;

describe.each(adapters)("%s journal", (_name, makeAdapter) => {
	it("an acknowledged drain keeps the image and the witness; the next genuine mutation sheds it", async () => {
		const adapter = makeAdapter();
		let store = await adapter.open(false);
		await completedDrain(store);
		const before = await image(store);
		const completed = await requiredControl(store);
		expect(await membership(store, OLD.scope)).not.toBeNull();
		const acknowledged = await acknowledge(store);
		// The acknowledgement changes no data or header bytes: the image is the completed drain's.
		expect(await image(store)).toEqual(before);
		expect(await membership(store, OLD.scope)).not.toBeNull();
		expect(acknowledged).toEqual({
			...completed,
			revision: completed.revision + 1,
			drain: null,
			owedScopes: [OLD.scope],
		});
		await store.close();
		store = await adapter.open(true);
		expect(await control(store)).toEqual(acknowledged);
		expect((await mutate(store)).ok).toBe(true);
		// The genuine mutation shed the owed witness, kept the protected one, and owes nothing.
		expect(await membership(store, OLD.scope)).toBeNull();
		expect(await membership(store, PROTECTED.scope)).not.toBeNull();
		const advanced = await requiredControl(store);
		expect(advanced.owedScopes).toBeUndefined();
		expect(advanced).toEqual({ ...completed, revision: completed.revision + 2, drain: null });
	});

	it("a record written before B decodes as owing nothing, the room keeps working, and a completed drain still releases", async () => {
		// (i) The completed-drain record owes nothing, so it is still written in the pre-B format exactly.
		const adapter = makeAdapter();
		let store = await adapter.open(false);
		await completedDrain(store);
		const completed = await requiredControl(store);
		await store.close();
		const stored = await adapter.readRawControl(OLD.scope.objectId);
		const { drain, ...base } = completed;
		expect(Object.keys(base).sort()).toEqual([
			"active",
			"completed",
			"incarnation",
			"kind",
			"objectId",
			"revision",
			"sequence",
		]);
		if (!drain) throw new Error("expected a completed drain with a persisted plan");
		const plan = encodeCanonical(drain.plan);
		expect(stored.plan).toEqual(plan);
		const planDigest = Array.from(hashDomain("ts-drp/live-journal-retirement-native-plan/v1", plan), (byte) =>
			byte.toString(16).padStart(2, "0")
		).join("");
		expect(stored.record).toEqual(
			encodeCanonical({
				...base,
				kind: "v3-live-journal-retirement-native-control-1",
				drain: {
					planDigest,
					planByteLength: plan.byteLength,
					cursor: drain.cursor,
					batches: drain.batches,
					residualImageDigest: drain.residualImageDigest,
				},
			})
		);
		// (ii) That pre-B completed drain is released by the next genuine mutation, as before.
		store = await adapter.open(true);
		expect((await mutate(store)).ok).toBe(true);
		expect(await membership(store, OLD.scope)).toBeNull();
		await store.close();

		// (iii) A pre-B acknowledgement record (drain dropped, nothing owed) decodes as owing nothing and the room works.
		const legacy = makeAdapter();
		store = await legacy.open(false);
		await completedDrain(store);
		const legacyCompleted = await requiredControl(store);
		await store.close();
		const preB = preBAcknowledgedRecord(legacyCompleted);
		await legacy.writeRawControl(OLD.scope.objectId, preB);
		expect(decodeJournalRetirementNativeCarriers(preB)).toEqual({
			...legacyCompleted,
			revision: legacyCompleted.revision + 1,
			drain: null,
		});
		store = await legacy.open(true);
		const decoded = await requiredControl(store);
		expect(decoded.owedScopes).toBeUndefined();
		expect(decoded).toEqual({ ...legacyCompleted, revision: legacyCompleted.revision + 1, drain: null });
		expect((await mutate(store)).ok).toBe(true);
		expect((await mutate(store, 5)).ok).toBe(true);
		expect((await requiredControl(store)).revision).toBe(legacyCompleted.revision + 3);
		// What a pre-B acknowledgement already kept is not recorded anywhere; the next drain acknowledgement owes
		// it from the journal image (the next test).
	});

	it("a witness a pre-B acknowledgement kept is owed by the next drain acknowledgement and shed by the next mutation", async () => {
		// The leak: OLD drained, its witness kept, and a pre-B acknowledgement record that owes nothing.
		const legacy = makeAdapter();
		let store = await legacy.open(false);
		await completedDrain(store);
		const completed = await requiredControl(store);
		await store.close();
		await legacy.writeRawControl(OLD.scope.objectId, preBAcknowledgedRecord(completed));
		store = await legacy.open(true);
		expect((await requiredControl(store)).owedScopes).toBeUndefined();
		expect(await membership(store, OLD.scope)).not.toBeNull();
		// A later turnover: NEXT opens, a fence through epoch 2 (PROTECTED kept) drains CURRENT, and is acknowledged.
		expect((await store.installEpochAnchor(NEXT.install)).ok).toBe(true);
		await fenceAndDrain(store, { throughEpoch: 2, protectedScopes: [PROTECTED.scope], drained: [CURRENT.scope] });
		const acknowledged = await acknowledge(store);
		// OLD is drained (no rows, next sequence 2), witnessed and refused by the completed checkpoint: owed with
		// CURRENT. PROTECTED is protected (and keeps its entry): not owed.
		expect(acknowledged.owedScopes).toEqual([OLD.scope, CURRENT.scope]);
		expect(await membership(store, OLD.scope)).not.toBeNull();
		expect(
			(
				await store.appendAccepted({
					scope: NEXT.scope,
					sourceKind: "local-issued",
					author: "creator",
					authorSequence: 9,
					vertexDigest: "9".repeat(64),
				})
			).ok
		).toBe(true);
		expect(await membership(store, OLD.scope)).toBeNull();
		expect(await membership(store, PROTECTED.scope)).not.toBeNull();
		expect((await requiredControl(store)).owedScopes).toBeUndefined();
	});

	it("the acknowledgement owes only drained, fenced, witnessed headers, ascending, up to the bound", async () => {
		const store = await makeAdapter().open(false);
		await completedDrain(store);
		const completed = await requiredControl(store);
		const rows = (await image(store)).rows;
		const decoded = rows.map((bytes) => decodeCanonical(bytes) as [string, unknown[], Record<string, unknown>]);
		const old = decoded.find(([table, key]) => table === "scopes" && key[1] === OLD.scope.epoch);
		if (!old) throw new Error("missing old journal scope header");
		const sql = Object.hasOwn(old[2], "object_id");
		const [anchorField, nextField, witnessField] = sql
			? ["anchor_digest", "next_journal_sequence", "closed_membership_bytes"]
			: ["anchorDigest", "nextJournalSequence", "closedMembershipBytes"];
		// A header like OLD's (drained: next sequence 2, no rows, witnessed) at another anchor of a fenced epoch.
		const header = (epoch: number, anchor: string, change: Record<string, unknown> = {}, drop?: string): Uint8Array => {
			const row: Record<string, unknown> = { ...old[2], epoch, [anchorField]: anchor, ...change };
			if (drop !== undefined) delete row[drop];
			return journalRetirementCanonicalRow("scopes", [OLD.scope.objectId, epoch, anchor], row);
		};
		const anchor = (n: number): string => n.toString(16).padStart(64, "0");
		const scope = (epoch: number, n: number): LiveJournalScope => ({
			objectId: OLD.scope.objectId,
			epoch,
			anchorDigest: anchor(n),
		});
		const entryOf = (epoch: number, n: number): Uint8Array => {
			const entry = decoded.find(([table]) => table !== "scopes");
			if (!entry) throw new Error("expected a journal entry outside the scope table");
			return journalRetirementCanonicalRow(entry[0], [OLD.scope.objectId, epoch, anchor(n), 0], entry[2]);
		};
		const owedWith = (extra: readonly Uint8Array[]): readonly LiveJournalScope[] | undefined =>
			acknowledgeJournalRetirementDrainControl(completed, [...rows, ...extra]).owedScopes;
		// Without the image (the pre-change call), only the plan's prefix is owed.
		expect(acknowledgeJournalRetirementDrainControl(completed).owedScopes).toEqual([OLD.scope]);
		expect(owedWith([])).toEqual([OLD.scope]);
		// Not leaked: no witness; next sequence 0 (never held an entry); an entry left; epoch above the checkpoint.
		expect(
			owedWith([
				header(0, anchor(1), {}, witnessField),
				header(0, anchor(2), { [nextField]: 0 }),
				header(0, anchor(3)),
				entryOf(0, 3),
				header(2, anchor(4)),
			])
		).toEqual([OLD.scope]);
		// Leaked: owed in ascending order with the plan's prefix, up to the bound; the rest wait.
		const leaked = Array.from({ length: LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX + 1 }, (_, i) =>
			header(1, anchor(16 + i))
		);
		const owed = owedWith(leaked.reverse());
		expect(owed).toHaveLength(LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX);
		expect(owed).toEqual([
			OLD.scope,
			...Array.from({ length: LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX - 1 }, (_, i) => scope(1, 16 + i)),
		]);
		await store.close();
	});

	it("a drain whose acknowledgement would owe more than the bound does not begin until a genuine mutation sheds what is owed", async () => {
		const adapter = makeAdapter();
		let store = await adapter.open(false);
		await completedDrain(store);
		await acknowledge(store);
		const owing = await requiredControl(store);
		// Fill the owed list to its bound with scopes of closed epochs (no header needs to exist to be owed).
		const filler: LiveJournalScope[] = Array.from({ length: LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX - 1 }, (_, i) => ({
			objectId: OLD.scope.objectId,
			epoch: 1,
			anchorDigest: (i + 1).toString(16).padStart(64, "a"),
		}));
		const full = captureJournalRetirementControl({ ...owing, owedScopes: [OLD.scope, ...filler] });
		expect(full.owedScopes).toHaveLength(LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX);
		expect(() =>
			captureJournalRetirementControl({
				...owing,
				owedScopes: [OLD.scope, ...filler, { objectId: OLD.scope.objectId, epoch: 1, anchorDigest: "f".repeat(64) }],
			})
		).toThrow("malformed-input");
		await store.close();
		await adapter.writeRawControl(OLD.scope.objectId, encodeJournalRetirementNativeCarriers(full).controlBytes);
		store = await adapter.open(true);
		expect(await control(store)).toEqual(full);
		// A one-scope plan (a closed, unprotected scope) would make its acknowledgement owe eight: the transition
		// refuses it at the owed bound, before any effect. With one owed scope fewer the same plan passes the bound
		// and is refused later, at its native frame correspondence (the scope has no rows), so the refusal is the bound.
		const extra = { objectId: OLD.scope.objectId, epoch: 0, anchorDigest: "0".repeat(64) };
		const sites: string[] = [];
		const begin = async (
			base: LiveJournalRetirementControl
		): Promise<LiveJournalRetirementResult<LiveJournalRetirementControl>> => {
			if (!store.readRetirementImage || !store.acquireRetirementControl) throw new Error("missing retirement hooks");
			const source = await store.readRetirementImage({ objectId: OLD.scope.objectId });
			if (!source.ok) throw new Error("read refused");
			const read = await store.acquireRetirementControl({ objectId: OLD.scope.objectId });
			if (!read.ok) throw new Error("acquire refused");
			Reflect.set(globalThis, "__warmProofEvent", (event: { kind?: string; site?: string }) => {
				if (event.kind === "native-journal-drain-refused" && event.site !== undefined) sites.push(event.site);
			});
			try {
				return await read.value.beginDrain({
					baseControl: base,
					sourceImage: source.value.image,
					prefixes: [
						{
							scope: extra,
							highWatermark: 1,
							rows: [
								{
									journalSequence: 0,
									vertexDigest: "a".repeat(64),
									author: "creator",
									authorSequence: 0,
									nativeFrameDigest: "b".repeat(64),
								},
							],
						},
					],
				});
			} finally {
				Reflect.deleteProperty(globalThis, "__warmProofEvent");
				await read.value.release();
			}
		};
		expect(await begin(full)).toEqual({ ok: false, kind: "retirement-transition" });
		expect(sites).toEqual(["owed-bound"]);
		expect(await control(store)).toEqual(full);
		const six = captureJournalRetirementControl({ ...owing, owedScopes: [OLD.scope, ...filler.slice(1)] });
		await store.close();
		await adapter.writeRawControl(OLD.scope.objectId, encodeJournalRetirementNativeCarriers(six).controlBytes);
		store = await adapter.open(true);
		expect(await begin(six)).toEqual({ ok: false, kind: "retirement-transition" });
		expect(sites).toEqual(["owed-bound", "native-frame-correspondence"]);
		expect(await control(store)).toEqual(six);
		expect((await mutate(store)).ok).toBe(true);
		expect((await requiredControl(store)).owedScopes).toBeUndefined();
		expect(await membership(store, OLD.scope)).toBeNull();
	});
});

describe("cross-adapter conformance", () => {
	it("SQLite and IndexedDB write identical owed control bytes and each decodes and sheds the other's", async () => {
		const sqlite = sqliteAdapter(),
			browser = indexedDbAdapter();
		const records: Record<string, Uint8Array> = {};
		for (const adapter of [sqlite, browser]) {
			const store = await adapter.open(false);
			await completedDrain(store);
			await acknowledge(store);
			await store.close();
			records[adapter.name] = (await adapter.readRawControl(OLD.scope.objectId)).record;
		}
		// Each record is the shared codec's encoding of its own control (incarnations differ per birth).
		for (const [name, bytes] of Object.entries(records)) {
			const decoded = decodeJournalRetirementNativeCarriers(bytes);
			expect(decoded.owedScopes, name).toEqual([OLD.scope]);
			expect(encodeJournalRetirementNativeCarriers(decoded).controlBytes, name).toEqual(bytes);
		}
		// Swap: each adapter reads the other's exact record, sheds it on its next mutation, and both then write
		// byte-identical advanced records from the same input.
		const advanced: Record<string, Uint8Array> = {};
		for (const [adapter, foreign] of [
			[sqlite, records.indexeddb],
			[browser, records.sqlite],
		] as const) {
			await adapter.writeRawControl(OLD.scope.objectId, foreign);
			const store = await adapter.open(true);
			expect(await control(store)).toEqual(decodeJournalRetirementNativeCarriers(foreign));
			expect((await mutate(store)).ok).toBe(true);
			expect(await membership(store, OLD.scope)).toBeNull();
			await store.close();
			advanced[`${adapter.name}<-${foreign === records.sqlite ? "sqlite" : "indexeddb"}`] = (
				await adapter.readRawControl(OLD.scope.objectId)
			).record;
		}
		const { owedScopes: _sqliteOwed, ...fromSqlite } = decodeJournalRetirementNativeCarriers(records.sqlite);
		expect(advanced["indexeddb<-sqlite"]).toEqual(
			encodeJournalRetirementNativeCarriers({
				...fromSqlite,
				revision: fromSqlite.revision + 1,
			}).controlBytes
		);
		const { owedScopes: _browserOwed, ...fromBrowser } = decodeJournalRetirementNativeCarriers(records.indexeddb);
		expect(advanced["sqlite<-indexeddb"]).toEqual(
			encodeJournalRetirementNativeCarriers({
				...fromBrowser,
				revision: fromBrowser.revision + 1,
			}).controlBytes
		);
	});
});

describe("owed sizing (G22)", () => {
	// Deterministic xorshift so a failure names its seed.
	function random(seed: number): () => number {
		let x = seed >>> 0 || 1;
		return () => {
			x ^= x << 13;
			x >>>= 0;
			x ^= x >>> 17;
			x ^= x << 5;
			x >>>= 0;
			return x / 0x1_0000_0000;
		};
	}
	const hex = (next: () => number): string =>
		Array.from({ length: 64 }, () => Math.floor(next() * 16).toString(16)).join("");
	function controlOf(next: () => number, owed: number): LiveJournalRetirementControl {
		const objectId = "room-" + "x".repeat(Math.floor(next() * 200));
		const throughEpoch = Math.floor(next() * Number.MAX_SAFE_INTEGER);
		const scope = (epoch: number): LiveJournalScope => ({ objectId, epoch, anchorDigest: hex(next) });
		const protectedScopes = Array.from(
			{ length: Math.floor(next() * (LIVE_JOURNAL_RETIREMENT_LIMITS.maxScopes + 1)) },
			() => scope(Math.floor(next() * throughEpoch))
		).sort((a, b) => a.epoch - b.epoch || (a.anchorDigest < b.anchorDigest ? -1 : 1));
		const completed = { decisionDigest: hex(next), sourceProofDigest: hex(next), throughEpoch, protectedScopes };
		const owedScopes = Array.from({ length: owed }, () => scope(Math.floor(next() * (throughEpoch + 1)))).sort(
			(a, b) => a.epoch - b.epoch || (a.anchorDigest < b.anchorDigest ? -1 : 1)
		);
		const revision = Math.floor(next() * 1_000_000);
		return captureJournalRetirementControl({
			kind: "v3-live-journal-retirement-control-2",
			objectId,
			incarnation: hex(next),
			revision,
			sequence: Math.floor(next() * 1000),
			active: null,
			completed,
			drain: null,
			...(owed === 0 ? {} : { owedScopes }),
		});
	}

	it("sizing by the bound covers every owed list a later acknowledgement can write, for random controls", () => {
		expect(LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX).toBe(LIVE_JOURNAL_RETIREMENT_LIMITS.maxScopes);
		expect(LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX).toBe(7);
		// The bound does not change the control byte ceiling (the image bound dominates).
		expect(LIVE_JOURNAL_RETIREMENT_CONTROL_MAX_BYTES).toBe(LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes);
		for (let seed = 1; seed <= 400; seed++) {
			const next = random(seed);
			const quoted = controlOf(next, Math.floor(next() * (LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX + 1)));
			const completed = quoted.completed;
			if (completed === null) throw new Error("expected a completed sizing control");
			const sized = encodeCanonical(journalRetirementOwedSizingControl(quoted)).byteLength;
			const nativeBound =
				encodeJournalRetirementNativeCarriers(quoted).controlBytes.byteLength +
				journalRetirementOwedSizingMargin(quoted.objectId, quoted.owedScopes);
			// Any owed list up to the bound over the same object and frontier: what an acknowledgement may write.
			for (let count = 0; count <= LIVE_JOURNAL_RETIREMENT_OWED_SCOPES_MAX; count++) {
				const writtenNext = random(seed * 31 + count);
				const owedScopes = Array.from(
					{ length: count },
					(): LiveJournalScope => ({
						objectId: quoted.objectId,
						epoch: Math.floor(writtenNext() * (completed.throughEpoch + 1)),
						anchorDigest: hex(writtenNext),
					})
				).sort((a, b) => a.epoch - b.epoch || (a.anchorDigest < b.anchorDigest ? -1 : 1));
				const { owedScopes: _prior, ...rest } = quoted;
				const written = captureJournalRetirementControl({ ...rest, ...(count === 0 ? {} : { owedScopes }) });
				const writtenBytes = encodeJournalRetirementNativeCarriers(written).controlBytes.byteLength;
				expect(sized, `seed ${seed} count ${count}`).toBeGreaterThanOrEqual(encodeCanonical(written).byteLength);
				expect(nativeBound, `seed ${seed} count ${count}`).toBeGreaterThanOrEqual(writtenBytes);
			}
		}
	});
});

void CURRENT;
