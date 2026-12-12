// Vertical Slice A (rows 293-296):
//   1. Carrying exact canonical bytes of DurableIssuanceRecoveryCensus from readBoundedRecoveryCensus
//      through captureCurrentProbe under a held native read reservation and exact SQLite
//      (total_changes, data_version, schema_version) bracket eliminates redundant census encodes
//      on probe capture and warm-source charging, while failing closed on observation mutation,
//      lease release, revision change, reopen, or over-cap width (G5, G10, G11, G22).
//   2. Memoizing verified rawPending bytes in rawLineage keyed by exact raw bytes eliminates
//      redundant decode+re-encode verification on repeated reads of unchanged pending_unsigned,
//      while failing closed on corrupted bytes, wrong scope, or mismatched lineage state (G5).
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import type { DurableIssuanceStore, DurableIssueCommit } from "@ts-drp/issuance-store";
import {
	durableIssuancePruningMaintenanceForStore,
	type DurableIssuanceRecoveryCensus,
	type DurableIssuanceRecoveryCensusCurrentProbe,
	ISSUANCE_RETIREMENT_LIMITS,
} from "@ts-drp/issuance-store/maintenance";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";

import { d109bCommit, d109bIssue } from "../../../tests/fixtures/phase-6b/issuance-retention-contract.js";
import { createNodeDurableIssuanceStore } from "../src/issuance.js";

type CarryLimits = Readonly<{ maxBytes: number; maxItems: number; maxDepth: number }>;
type ProbeWithCarry = DurableIssuanceRecoveryCensusCurrentProbe & {
	readCarriedExactBytes?(
		observation: DurableIssuanceRecoveryCensus,
		limits: CarryLimits
	): Uint8Array | "exceeded" | undefined;
};

const CLOSED_CAP: CarryLimits = Object.freeze({
	maxBytes: 786_432,
	maxItems: 65_536,
	maxDepth: 128,
});

const directories: string[] = [];
const stores: DurableIssuanceStore[] = [];
const closers: (() => void)[] = [];

afterEach(async () => {
	observeCanonicalCalls(undefined);
	for (const close of closers.splice(0)) close();
	await Promise.all(stores.splice(0).map((store) => store.close()));
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const scope = { objectId: "census-bytes-carry-room", author: "writer-a" };
const otherScope = { objectId: "census-bytes-carry-room", author: "writer-b" };
const censusInput = { objectId: scope.objectId, limits: ISSUANCE_RETIREMENT_LIMITS };

const contextBytes = encodeCanonical({ historicalSource: new Uint8Array(2_048).map((_, index) => index % 251) });
const context = {
	digest: hashDomain("ts-drp/settlement-source-context/v1", contextBytes),
	exactCanonicalContextBytes: contextBytes,
};

async function populatedStore(): Promise<{
	store: DurableIssuanceStore;
	primaryFilename: string;
	commits: DurableIssueCommit[];
}> {
	const directory = await mkdtemp(join(tmpdir(), "issuance-census-carry-"));
	directories.push(directory);
	const primaryFilename = join(directory, "primary.sqlite");
	const store = createNodeDurableIssuanceStore({ primaryFilename });
	stores.push(store);
	const commits: DurableIssueCommit[] = [];
	for (let epoch = 0; epoch < 4; epoch++) commits.push(await d109bIssue(store, scope, epoch));
	await store.transactWriteSettlementPlan({
		scope,
		expectedRevision: null,
		plan: {
			scope,
			revision: 0,
			fenceSequence: 3,
			sourceContexts: [context],
			entries: [0, 1].map((sequence) => ({
				sourceContextDigest: context.digest,
				sourceSequence: sequence,
				sourceDigest: commits[sequence].envelope.digest,
				disposition: "rebase" as const,
				replacementSequence: sequence + 2,
			})),
		},
	});
	return { store, primaryFilename, commits };
}

function rawConnection(primaryFilename: string): DatabaseSync {
	const database = new DatabaseSync(`${primaryFilename}.drp-issuance-v1.sqlite`);
	database.exec("PRAGMA busy_timeout=5000");
	database.function("issuance_retirement_connection", (_objectId) => 1);
	database.function("issuance_retirement_record", (_o, _a, _s, _p, _d) => 1);
	closers.push(() => database.close());
	return database;
}

async function held<T>(store: DurableIssuanceStore, run: () => Promise<T>): Promise<T> {
	const reservation = await (
		store as unknown as {
			acquireNativeReadReservation(input: { objectId: string }): Promise<{ release(): Promise<void> }>;
		}
	).acquireNativeReadReservation({ objectId: scope.objectId });
	try {
		return await run();
	} finally {
		await reservation.release();
	}
}

async function countCanonical<T>(run: () => Promise<T> | T): Promise<{
	result: T;
	encodes: number;
	decodes: number;
	encodedBytes: number;
	decodedBytes: number;
}> {
	let encodes = 0;
	let decodes = 0;
	let encodedBytes = 0;
	let decodedBytes = 0;
	observeCanonicalCalls((kind, byteLength) => {
		if (kind === "encode") {
			encodes++;
			encodedBytes += byteLength;
		} else {
			decodes++;
			decodedBytes += byteLength;
		}
	});
	try {
		const result = await run();
		return { result, encodes, decodes, encodedBytes, decodedBytes };
	} finally {
		observeCanonicalCalls(undefined);
	}
}

it("census read + probe capture performs 0 encodes; carried exact bytes encodes once and reuses across unchanged revision", async () => {
	const { store } = await populatedStore();
	const reader = required(required(durableIssuancePruningMaintenanceForStore(store)).readBoundedRecoveryCensus);

	await held(store, async () => {
		// Count whole-census encodes (excluding per-row image hashing inside issuanceRetirementImage).
		let censusEnrollEncodes = 0;
		let probeEncodes = 0;
		const prevLimit = Error.stackTraceLimit;
		Error.stackTraceLimit = 40;
		observeCanonicalCalls((kind) => {
			if (kind !== "encode") return;
			const stack = new Error().stack ?? "";
			if (stack.includes("captureRecoveryCensusCurrentProbe")) probeEncodes++;
			else if (
				stack.includes("readBoundedRecoveryCensus") &&
				!stack.includes("issuanceRetirementImage") &&
				!stack.includes("issuanceRetirementRowFact") &&
				!stack.includes("retirementRows")
			) {
				censusEnrollEncodes++;
			}
		});
		let observation: DurableIssuanceRecoveryCensus;
		let probe: ProbeWithCarry | undefined;
		try {
			observation = await reader(censusInput);
			probe = reader.captureCurrentProbe?.call(reader, censusInput, observation) as ProbeWithCarry | undefined;
		} finally {
			observeCanonicalCalls(undefined);
			Error.stackTraceLimit = prevLimit;
		}
		expect(probe).toBeDefined();
		expect(censusEnrollEncodes, "readBoundedRecoveryCensus must not eagerly encode whole census").toBe(0);
		expect(probeEncodes, "captureRecoveryCensusCurrentProbe must not re-encode whole census").toBe(0);

		const firstCharge = await countCanonical(() => required(probe).readCarriedExactBytes?.(observation, CLOSED_CAP));
		expect(firstCharge.result).toBeInstanceOf(Uint8Array);
		expect(firstCharge.encodes, "first carried bytes materialization encodes once").toBe(1);
		const expectedBytes = encodeCanonical(observation, CLOSED_CAP);
		expect(firstCharge.result).toEqual(expectedBytes);
		// Returned buffer is a private copy: mutating it never alters the store's carried bytes.
		(firstCharge.result as Uint8Array)[0] ^= 0xff;

		const secondCharge = await countCanonical(() => required(probe).readCarriedExactBytes?.(observation, CLOSED_CAP));
		expect(secondCharge.result).toEqual(expectedBytes);
		expect(secondCharge.encodes, "repeat carried bytes inside same hold performs 0 encodes").toBe(0);
	});

	// A new reservation on the same connection with unchanged SQLite revision reuses exact bytes with 0 encodes.
	await held(store, async () => {
		const observation = await reader(censusInput);
		const probe = reader.captureCurrentProbe?.call(reader, censusInput, observation) as ProbeWithCarry | undefined;
		expect(probe).toBeDefined();
		const crossHold = await countCanonical(() => required(probe).readCarriedExactBytes?.(observation, CLOSED_CAP));
		expect(crossHold.result).toEqual(encodeCanonical(observation, CLOSED_CAP));
		expect(crossHold.encodes, "unchanged SQLite revision on same connection performs 0 encodes").toBe(0);
	});
}, 60_000);

it("census carried bytes fail closed on observation mutation, release, foreign write, reopen, and over-cap width (G5/G10/G11/G22)", async () => {
	const { store, primaryFilename } = await populatedStore();
	const reader = required(required(durableIssuancePruningMaintenanceForStore(store)).readBoundedRecoveryCensus);

	let releasedProbe: ProbeWithCarry | undefined;
	let releasedObservation: DurableIssuanceRecoveryCensus | undefined;

	await held(store, async () => {
		// Mutation BEFORE captureCurrentProbe is refused.
		const mutatedBefore = await reader(censusInput);
		mutatedBefore.rows.issued[0].signature[0] ^= 1;
		expect(reader.captureCurrentProbe?.call(reader, censusInput, mutatedBefore)).toBeUndefined();

		// Mutation AFTER captureCurrentProbe is refused by readCarriedExactBytes.
		const observation = await reader(censusInput);
		const probe = reader.captureCurrentProbe?.call(reader, censusInput, observation) as ProbeWithCarry | undefined;
		expect(probe).toBeDefined();
		const expectedBytes = encodeCanonical(observation, CLOSED_CAP);
		expect(required(probe).readCarriedExactBytes?.(observation, CLOSED_CAP)).toEqual(expectedBytes);

		// G22: over-cap limits return "exceeded", never under-charged bytes.
		expect(
			required(probe).readCarriedExactBytes?.(observation, { maxBytes: 64, maxItems: 65_536, maxDepth: 128 }),
			"over-cap carried census must signal exceeded"
		).toBe("exceeded");

		// Tamper after probe capture: fail closed (undefined).
		observation.rows.issued[0].signature[0] ^= 1;
		expect(required(probe).readCarriedExactBytes?.(observation, CLOSED_CAP)).toBeUndefined();
		// Restore byte so we can test post-release refusal on the exact object.
		observation.rows.issued[0].signature[0] ^= 1;
		expect(required(probe).readCarriedExactBytes?.(observation, CLOSED_CAP)).toEqual(expectedBytes);
		releasedProbe = probe;
		releasedObservation = observation;
	});

	// After lease release: probe carried bytes must fail closed (G10/G11).
	expect(required(releasedProbe).readCarriedExactBytes?.(required(releasedObservation), CLOSED_CAP)).toBeUndefined();

	// Foreign/writer commit between reservations moves SQLite data_version: must NOT return stale bytes.
	await d109bIssue(store, scope, 9);
	await held(store, async () => {
		const fresh = await reader(censusInput);
		const freshProbe = reader.captureCurrentProbe?.call(reader, censusInput, fresh) as ProbeWithCarry | undefined;
		expect(freshProbe).toBeDefined();
		const afterCommit = await countCanonical(() => required(freshProbe).readCarriedExactBytes?.(fresh, CLOSED_CAP));
		expect(afterCommit.result).toEqual(encodeCanonical(fresh, CLOSED_CAP));
		expect(afterCommit.encodes, "changed revision must re-encode fresh census bytes").toBe(1);
		expect(afterCommit.result).not.toEqual(encodeCanonical(required(releasedObservation), CLOSED_CAP));
	});

	// Reopen (new connection): connection-local bytes cache starts empty (G11).
	const reopened = createNodeDurableIssuanceStore({ primaryFilename, initialization: "reopen" });
	stores.push(reopened);
	const reopenedReader = required(
		required(durableIssuancePruningMaintenanceForStore(reopened)).readBoundedRecoveryCensus
	);
	await held(reopened, async () => {
		const obs = await reopenedReader(censusInput);
		const probe = reopenedReader.captureCurrentProbe?.call(reopenedReader, censusInput, obs) as
			| ProbeWithCarry
			| undefined;
		expect(probe).toBeDefined();
		const afterReopen = await countCanonical(() => required(probe).readCarriedExactBytes?.(obs, CLOSED_CAP));
		expect(afterReopen.result).toEqual(encodeCanonical(obs, CLOSED_CAP));
		expect(afterReopen.encodes, "reopened connection must encode fresh bytes").toBe(1);
	});
}, 60_000);

it("rawLineage memoizes verified rawPending by exact bytes and fails closed on corruption, wrong scope, or bad lineage", async () => {
	const { store, primaryFilename } = await populatedStore();
	const raw = rawConnection(primaryFilename);

	// Capture a genuine pending_unsigned blob mid-issue while reserve+enter have persisted
	// phase="entered" in SQLite, then persist it via raw SQLite for repeated readLineage tests.
	const abortSentinel = new Error("STOP_WITH_PENDING_UNSIGNED");
	let capturedNext = -1;
	let validPending: Uint8Array | undefined;
	await expect(
		store.transactIssue(scope, async (authorSequence, admit) => {
			const preimage = d109bCommit(scope, authorSequence, 4).envelope.canonicalPreimageBytes;
			await required(admit)(preimage, () => {
				const live = raw
					.prepare("SELECT next, pending_unsigned FROM lineages WHERE object_id=? AND author=?")
					.get(scope.objectId, scope.author) as { next: number; pending_unsigned: Uint8Array | null };
				capturedNext = live.next;
				if (live.pending_unsigned instanceof Uint8Array) validPending = new Uint8Array(live.pending_unsigned);
				return Promise.reject(abortSentinel);
			});
			throw abortSentinel;
		})
	).rejects.toThrow();

	expect(validPending).toBeInstanceOf(Uint8Array);
	if (validPending === undefined) throw new Error("expected captured pending_unsigned");
	const pendingBytes: Uint8Array = validPending;
	raw
		.prepare("UPDATE lineages SET pending_unsigned=? WHERE object_id=? AND author=?")
		.run(pendingBytes, scope.objectId, scope.author);
	const rowBefore = { next: capturedNext };

	// First readLineage verifies pending_unsigned; 10 subsequent reads of unchanged bytes perform 0 encodes and 0 decodes.
	const firstRead = await store.readLineage(scope);
	expect(firstRead.next).toBe(rowBefore.next);
	const repeated = await countCanonical(async () => {
		for (let i = 0; i < 10; i++) {
			const lineage = await store.readLineage(scope);
			expect(lineage.next).toBe(rowBefore.next);
		}
	});
	expect(repeated.encodes, "10 repeated rawLineage reads of unchanged pending_unsigned must perform 0 encodes").toBe(0);
	expect(repeated.decodes, "10 repeated rawLineage reads of unchanged pending_unsigned must perform 0 decodes").toBe(0);

	// Tamper 1: copy valid pending_unsigned bytes into another author's scope -> must fail closed (wrong scope).
	raw
		.prepare("INSERT INTO lineages (object_id, author, next, exhausted, pending_unsigned) VALUES (?, ?, ?, 0, ?)")
		.run(otherScope.objectId, otherScope.author, rowBefore.next, pendingBytes);
	await expect(store.readLineage(otherScope), "valid bytes under wrong scope must be refused").rejects.toThrow();

	// Tamper 2: mutate `next` while keeping identical pending_unsigned bytes -> must fail closed.
	raw
		.prepare("UPDATE lineages SET next=? WHERE object_id=? AND author=?")
		.run(rowBefore.next + 1, scope.objectId, scope.author);
	await expect(
		store.readLineage(scope),
		"mismatched lineage.next with identical pending_unsigned must be refused"
	).rejects.toThrow();
	raw
		.prepare("UPDATE lineages SET next=? WHERE object_id=? AND author=?")
		.run(rowBefore.next, scope.objectId, scope.author);

	// Tamper 3: flip one byte in pending_unsigned -> must fail closed (never hit memo).
	const corrupted = new Uint8Array(pendingBytes);
	corrupted[corrupted.length - 1] ^= 0xff;
	raw
		.prepare("UPDATE lineages SET pending_unsigned=? WHERE object_id=? AND author=?")
		.run(corrupted, scope.objectId, scope.author);
	await expect(store.readLineage(scope), "corrupted pending_unsigned bytes must be refused").rejects.toThrow();
}, 60_000);

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected fixture value is missing");
	return value;
}
