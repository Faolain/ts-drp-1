import "fake-indexeddb/auto";
import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import type { DurableIssueCommit } from "@ts-drp/issuance-store";
import { durableIssuancePruningMaintenanceForStore } from "@ts-drp/issuance-store/maintenance";
import {
	AHE_BOUNDED_READ_LIMITS,
	digestBlob,
	type ExpectedHead,
	parseGenerationId,
	parseStorageObjectId,
} from "@ts-drp/storage";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { required, requireMethods } from "./fixtures/requirements.js";
import { createBrowserRoomAheDurableStore } from "../src/internal/idb-adapter.js";
import { acquireSharedRoomReadReservation } from "../src/internal/native-read-reservation.js";
import { prepareBrowserRoomDatabase } from "../src/internal/schema-idb.js";
import { createBrowserRoomDurableIssuanceStore } from "../src/issuance.js";
import { createBrowserRoomLiveJournalStore } from "../src/live-journal.js";
import { openBrowserRoomSealSigningStore } from "../src/seal-signing.js";
import { createBrowserRoomSnapshotQuarantineStore } from "../src/snapshot-transfer.js";

// Nightly track-w2-chat-membership, 2026-12-22 and 2026-12-23: `creator successor bounded native export
// source changed`. Nothing had changed. The export's currency read had joined the room read view an
// unrelated reader was holding, and that reader released the view while the currency read was still
// running, which turned a finished, consistent read into NATIVE_READ_RESERVATION_RELEASED
// (SUBSTRATE_FAILURE). held-view-release-red.test.ts covers a read still waiting for its turn; here
// the read is already running. The sweep releases the holder's view at EVERY native request of each
// read in turn, so the result cannot depend on where the release lands. fake-indexeddb is mechanism
// evidence only.

type Settled = Readonly<{ ok: unknown; error?: unknown }>;
type RequestMethod = "count" | "get" | "getAll" | "getAllKeys" | "getKey" | "openCursor" | "openKeyCursor";
const REQUEST_METHODS: readonly RequestMethod[] = [
	"count",
	"get",
	"getAll",
	"getAllKeys",
	"getKey",
	"openCursor",
	"openKeyCursor",
];

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Calls `act` once, while a later native store request is being issued.
 * @param turn - Which request from now, counted from 1.
 * @param act - What to do then.
 * @returns Restores the native methods.
 */
function atRequest(turn: number, act: () => void): () => void {
	const prototype = IDBObjectStore.prototype as unknown as Record<RequestMethod, (...args: unknown[]) => unknown>;
	const originals = REQUEST_METHODS.map((name) => [name, prototype[name]] as const);
	let remaining = turn;
	for (const [name, original] of originals)
		prototype[name] = function (this: IDBObjectStore, ...args: unknown[]): unknown {
			const request = Reflect.apply(original, this, args);
			if (--remaining === 0) act();
			return request;
		};
	return () => {
		for (const [name, original] of originals) prototype[name] = original;
	};
}

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason?: unknown }>): T {
	if (!result.ok) throw new TypeError(`fixture failed: ${String(result.reason)}`);
	return result.value;
}

const settle = (read: Promise<unknown>): Promise<Settled> =>
	read.then(
		(ok) => ({ ok }),
		(error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : error })
	);

const OBJECT = must(parseStorageObjectId(`successor-export:${"b".repeat(32)}`));
const HOLDER = `holder:${"a".repeat(32)}`;
const AUTHOR = { objectId: OBJECT, author: "writer" };
const archived = JSON.parse(
	readFileSync(new URL("../../../tests/fixtures/phase-3a1b-p4/material.json", import.meta.url), "utf8")
) as { anchorHex: string; objectId: string; parametersHex: string; signatureHex: string };
const hex = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, "hex"));
const JOURNAL_SCOPE = {
	objectId: archived.objectId,
	epoch: (decodeCanonical(hex(archived.anchorHex)) as { epoch: number }).epoch,
	anchorDigest: Buffer.from(hashDomain("ts-drp/epoch-anchor/v3", hex(archived.anchorHex))).toString("hex"),
};

let counter = 0;
async function room(): Promise<{
	databaseName: string;
	reads: Record<string, () => Promise<unknown>>;
	adoptNext(): Promise<void>;
}> {
	const databaseName = `held-view-in-progress-${++counter}`;
	await prepareBrowserRoomDatabase({ databaseName });
	const ahe = await createBrowserRoomAheDurableStore({ databaseName });
	cleanups.push(() => ahe.close());
	const issuance = await createBrowserRoomDurableIssuanceStore({ databaseName });
	cleanups.push(() => issuance.close());
	const journal = await createBrowserRoomLiveJournalStore({ databaseName });
	cleanups.push(() => journal.close());
	const signing = await openBrowserRoomSealSigningStore({ databaseName });
	cleanups.push(() => signing.close());
	const snapshot = await createBrowserRoomSnapshotQuarantineStore({ databaseName });
	cleanups.push(() => snapshot.close());
	requireMethods(ahe, "acquireBoundedRecoveryRoleRead", "readRetirementAdmissionImage", "readRetirementControl");
	requireMethods(issuance, "readSettlementPlan");
	const census = required(durableIssuancePruningMaintenanceForStore(issuance), "issuance maintenance");
	requireMethods(census, "readBoundedRecoveryCensus");
	requireMethods(journal, "readClosedMembership", "readRetirementImage");

	let head: ExpectedHead = { kind: "none", objectId: OBJECT };
	let generation = 0;
	const adoptNext = async (): Promise<void> => {
		generation++;
		const generationId = must(parseGenerationId(generation.toString(16).padStart(64, "0")));
		const bytes = encodeCanonical({ generation });
		const digest = must(digestBlob(bytes));
		must(
			await ahe.beginGeneration({
				objectId: OBJECT,
				generationId,
				baseExpectedHead: head,
				closure: [{ digest, byteLength: bytes.byteLength }],
			})
		);
		must(await ahe.putCachedBlob({ objectId: OBJECT, generationId, digest, bytes }));
		must(await ahe.promoteReference({ objectId: OBJECT, generationId, digest }));
		must(await ahe.completeGeneration({ objectId: OBJECT, generationId }));
		head = must(await ahe.swapHead({ objectId: OBJECT, generationId, expectedHead: head })).head;
	};
	await adoptNext();
	expect(
		await journal.installGenesis({
			objectId: archived.objectId,
			exactCanonicalAnchorPreimageBytes: hex(archived.anchorHex),
			detachedAnchorSignature: hex(archived.signatureHex),
			exactCanonicalParametersCarrierBytes: hex(archived.parametersHex),
		})
	).toMatchObject({ ok: true });

	const envelope = ((): DurableIssueCommit["envelope"] => {
		const canonicalPreimageBytes = encodeCanonical({
			author: AUTHOR.author,
			authorSequence: 0,
			epoch: 0,
			kind: "drp-vertex",
			objectId: OBJECT,
			protocolMajor: 3,
		});
		return {
			canonicalPreimageBytes,
			digest: hashDomain("ts-drp/vertex/v3", canonicalPreimageBytes),
			signature: new Uint8Array(64).fill(1),
		};
	})();
	await issuance.transactIssue(AUTHOR, async (authorSequence, admission) => {
		if (admission === undefined) throw new Error("native sign admission is unavailable");
		await admission(envelope.canonicalPreimageBytes, () => Promise.resolve(envelope.signature));
		const row = { authorSequence, envelope, scope: AUTHOR };
		return { authorSequence, envelope, issuedRecord: row, outboxEntry: row };
	});

	const acquireRole = ahe.acquireBoundedRecoveryRoleRead.bind(ahe);
	const role = must(await acquireRole({ objectId: OBJECT, limits: AHE_BOUNDED_READ_LIMITS }));
	const limits = { maxRows: 1024, maxBytes: 1024 * 1024 };
	return {
		databaseName,
		adoptNext,
		reads: {
			"the recovery role's currency check": () => role.checkCurrency(),
			"a recovery role read": async (): Promise<unknown> => {
				const read = await acquireRole({ objectId: OBJECT, limits: AHE_BOUNDED_READ_LIMITS });
				return read.ok ? { ok: true, generations: read.value.generations.length } : read;
			},
			"the active head": () => ahe.readHead(OBJECT),
			"the retirement control": () => ahe.readRetirementControl(OBJECT),
			"the retirement admission image": () => ahe.readRetirementAdmissionImage(OBJECT),
			"blob presence": () => ahe.probeBlobPresence([must(digestBlob(encodeCanonical({ generation: 1 })))]),
			"the issuance outbox": () => issuance.readOutboxPage(),
			"the issuance lineage": () => issuance.readLineage(AUTHOR),
			"an issued row": () => issuance.readIssued(AUTHOR, 0),
			"the settlement plan": () => issuance.readSettlementPlan(AUTHOR),
			"the issuance recovery census": () => census.readBoundedRecoveryCensus({ objectId: OBJECT, limits }),
			"journal readiness": () => journal.readiness({ scope: JOURNAL_SCOPE }),
			"the journal anchor": () => journal.readAnchorPreimage({ scope: JOURNAL_SCOPE, maxBytes: 4096 }),
			"the journal retirement image": () => journal.readRetirementImage({ objectId: archived.objectId }),
			"the journal closed membership": () => journal.readClosedMembership({ scope: JOURNAL_SCOPE, maxBytes: 65536 }),
		},
	};
}

describe("a holder's release does not fail a read already running on its view", () => {
	const NAMES = [
		"the recovery role's currency check",
		"a recovery role read",
		"the active head",
		"the retirement control",
		"the retirement admission image",
		"blob presence",
		"the issuance outbox",
		"the issuance lineage",
		"an issued row",
		"the settlement plan",
		"the issuance recovery census",
		"journal readiness",
		"the journal anchor",
		"the journal retirement image",
		"the journal closed membership",
	];
	it.each(NAMES)("%s", async (name) => {
		const { databaseName, reads } = await room();
		const read = reads[name];
		const expected = await settle(read());
		expect(expected.error).toBeUndefined();
		expect(expected.ok).not.toMatchObject({ ok: false });
		// `warm` first runs the read once on the view, so a second one also covers what the store keeps per view.
		for (const warm of [false, true]) {
			for (let turn = 1; ; turn++) {
				const held = await acquireSharedRoomReadReservation({ databaseName, objectId: HOLDER });
				if (warm) expect(await settle(read())).toEqual(expected);
				let released: Promise<void> | undefined;
				const restore = atRequest(turn, () => {
					released = held.release();
				});
				let ranOut: boolean;
				let outcome: Settled;
				try {
					outcome = await settle(read());
				} finally {
					restore();
					ranOut = released === undefined;
					await (released ?? held.release());
				}
				expect({ warm, turn, outcome }).toEqual({ warm, turn, outcome: expected });
				if (ranOut) break;
				if (turn > 400) throw new Error("the read never finished before the release");
			}
		}
	});
});

describe("what a release still does not allow", () => {
	it("the currency check reports a generation adopted after the release, never the earlier answer", async () => {
		const { databaseName, reads, adoptNext } = await room();
		const held = await acquireSharedRoomReadReservation({ databaseName, objectId: HOLDER });
		const check = reads["the recovery role's currency check"];
		expect(await check()).toMatchObject({ ok: true });
		await held.release();
		await adoptNext();
		expect(await check()).toMatchObject({ ok: false, reason: "READ_STALE_ROLE_VIEW" });
	});

	it("a read is not answered from a view whose transaction was aborted", async () => {
		const { databaseName, reads } = await room();
		const held = await acquireSharedRoomReadReservation({ databaseName, objectId: HOLDER });
		const original = IDBObjectStore.prototype.get;
		let aborted = false;
		IDBObjectStore.prototype.get = function (this: IDBObjectStore, ...args): IDBRequest {
			const request = Reflect.apply(original, this, args) as IDBRequest;
			if (!aborted) {
				aborted = true;
				this.transaction.abort();
			}
			return request;
		};
		let outcome: Settled;
		try {
			outcome = await settle(reads["the active head"]());
		} finally {
			IDBObjectStore.prototype.get = original;
		}
		expect(aborted).toBe(true);
		expect(outcome.ok).toMatchObject({ ok: false, reason: "SUBSTRATE_FAILURE" });
		await held.release().catch(() => undefined);
	});

	it("the holder itself is still refused after its own release", async () => {
		const { databaseName } = await room();
		const held = await acquireSharedRoomReadReservation({ databaseName, objectId: HOLDER });
		const checking = held.check();
		const released = held.release();
		await expect(checking).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await expect(held.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await released;
	});
});
