import "fake-indexeddb/auto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { createRecoverableFinalitySigner } from "@ts-drp/keychain/finality";
import { installCreatorAnchorTrustRoot } from "@ts-drp/protocol-v3";
import { openCreatorSuccessorTrust } from "@ts-drp/protocol-v3/creator-close";
import { openSealAuthority, verifySealQC } from "@ts-drp/protocol-v3/seal";
import { encodeSnapshotTransfer } from "@ts-drp/protocol-v3/snapshot-transfer";
import { createCreatorSealActor } from "@ts-drp/seal/creator";
import { parseStorageObjectId } from "@ts-drp/storage";
import {
	createBrowserRoomAheDurableStore,
	createBrowserRoomDurableIssuanceStore,
	createBrowserRoomLiveJournalStore,
	openBrowserRoomSealSigningStore,
	prepareBrowserRoomDatabase,
} from "@ts-drp/storage-browser/maintenance";
import { openBrowserSealEvidenceStore } from "@ts-drp/storage-browser/seal-evidence";
import { openBrowserSealVoteStore } from "@ts-drp/storage-browser/seal-vote";
import { afterEach, describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import { acquireCoalescedNativeReadReservations } from "../packages/node/src/internal/shared-room-read-reservation.js";

const restores: (() => void)[] = [];
const closers: (() => Promise<void>)[] = [];
let seq = 0;

afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	for (const close of closers.splice(0).reverse()) await close();
});

const freshDb = (label: string): string => `w1-live-wire-${label}-${++seq}-${crypto.randomUUID()}`;

function bytesHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function digest(domain: string, bytes: Uint8Array): string {
	return bytesHex(hashDomain(domain, bytes));
}

function countIdbTransactions(): Readonly<{
	readwriteStrict: number;
	readwriteRelaxed: number;
	readonly: number;
	reset(): void;
}> {
	const counts = { readwriteStrict: 0, readwriteRelaxed: 0, readonly: 0 };
	const proto = IDBDatabase.prototype;
	const original = proto.transaction;
	proto.transaction = function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>): IDBTransaction {
		const mode = args[1] ?? "readonly";
		const opts = args[2];
		if (mode === "readwrite") {
			if (opts?.durability === "strict") counts.readwriteStrict += 1;
			else counts.readwriteRelaxed += 1;
		} else {
			counts.readonly += 1;
		}
		return Reflect.apply(original, this, args) as IDBTransaction;
	};
	restores.push(() => {
		proto.transaction = original;
	});
	return {
		get readwriteStrict(): number {
			return counts.readwriteStrict;
		},
		get readwriteRelaxed(): number {
			return counts.readwriteRelaxed;
		},
		get readonly(): number {
			return counts.readonly;
		},
		reset(): void {
			counts.readwriteStrict = 0;
			counts.readwriteRelaxed = 0;
			counts.readonly = 0;
		},
	};
}

function makeCreatorCloseFixture(options: Readonly<{ memberCount: 1 | 2 }>): Readonly<{
	authority: ReturnType<typeof openSealAuthority> extends infer R ? Extract<R, { ok: true }>["authority"] : never;
	closeInput: Readonly<Record<string, unknown>>;
	currentTrust: unknown;
	seed: Uint8Array;
}> {
	const seed = new Uint8Array(32).fill(options.memberCount === 1 ? 0x41 : 0x52);
	const secondSeed = new Uint8Array(32).fill(0x63);
	const publicKey = ed25519.getPublicKey(seed);
	const secondPublicKey = ed25519.getPublicKey(secondSeed);
	const objectId = `creator:${(options.memberCount === 1 ? "7" : "8").repeat(32)}`;
	const zeroDigest = "0".repeat(64);
	const signerSet =
		options.memberCount === 1
			? Object.freeze([Object.freeze({ publicKey: bytesHex(publicKey), signerId: "creator-finality" })])
			: Object.freeze([
					Object.freeze({ publicKey: bytesHex(publicKey), signerId: "creator-finality" }),
					Object.freeze({ publicKey: bytesHex(secondPublicKey), signerId: "backup-finality" }),
				]);
	const profile = Object.freeze({
		cryptoSuiteId: "ed25519-sha256-v3",
		profileId: "creator-trusted-v1",
		quorum: 1,
		signers: signerSet,
	});
	const parameters = Object.freeze({
		maxDependencies: 16,
		maxEpochBytes: 8_388_608,
		maxEpochVertices: 8_192,
		maxPendingBytes: 16_777_216,
		maxPendingEntries: 4_096,
		maxSnapshotBytes: 268_435_456,
		snapshotChunkBytes: 131_072,
	});
	const exactCanonicalSignerSetBytes = encodeCanonical(signerSet);
	const exactCanonicalProfileBytes = encodeCanonical(profile);
	const exactCanonicalParametersBytes = encodeCanonical(parameters);
	const anchor = Object.freeze({
		aclDigest: "2".repeat(64),
		archiveIndexRoot: "3".repeat(64),
		blueprintDigest: "4".repeat(64),
		cryptoSuiteId: "ed25519-sha256-v3",
		cutDigest: zeroDigest,
		epoch: 0,
		historyRoot: "5".repeat(64),
		historySize: 0,
		kind: "drp-epoch-anchor",
		objectId,
		parametersDigest: digest("ts-drp/parameters/v3", exactCanonicalParametersBytes),
		previousAnchor: zeroDigest,
		profileDigest: digest("ts-drp/profile/v3", exactCanonicalProfileBytes),
		protocolMajor: 3,
		signerSetDigest: digest("ts-drp/signer-set/v3", exactCanonicalSignerSetBytes),
		stateDigest: "6".repeat(64),
	});
	const exactCanonicalAnchorPreimageBytes = encodeCanonical(anchor);
	const anchorDigest = digest("ts-drp/epoch-anchor/v3", exactCanonicalAnchorPreimageBytes);
	const installed = installCreatorAnchorTrustRoot({
		detachedGenesisSignature: ed25519.sign(
			Uint8Array.from(anchorDigest.match(/../gu) ?? [], (part) => Number.parseInt(part, 16)),
			seed
		),
		exactCanonicalGenesisAnchorPreimageBytes: exactCanonicalAnchorPreimageBytes,
		exactCanonicalProfileBytes,
		exactCanonicalSignerSetBytes,
		pinnedGenesisAnchorDigest: anchorDigest,
	});
	if (!installed.ok) throw new Error(`trust fixture failed: ${installed.reason}`);

	const stateDigest = "7".repeat(64);
	const aclDigest = "8".repeat(64);
	const snapshotPayload = encodeCanonical({
		acl: { epoch: 0, members: [] },
		anchor: anchorDigest,
		application: { counter: 42 },
		archiveIndexRoot: anchor.archiveIndexRoot,
		blueprintDigest: anchor.blueprintDigest,
		epoch: 0,
		kind: "drp-snapshot-payload",
		objectId,
		protocolMajor: 3,
		schemaVersion: 1,
	});
	const snapshot = encodeSnapshotTransfer({
		aclDigest,
		anchor: anchorDigest,
		epoch: 0,
		exactCanonicalPayloadBytes: snapshotPayload,
		objectId,
		profile: { maxManifestBytes: 212_387, maxSnapshotBytes: 268_435_456, snapshotChunkBytes: 131_072 },
		schemaVersion: 1,
		stateDigest,
	});
	const openedAuthority = openSealAuthority({ signerPublicKey: publicKey, trust: installed.trust });
	if (!openedAuthority.ok) throw new Error(`seal authority fixture failed: ${openedAuthority.reason}`);
	return Object.freeze({
		authority: openedAuthority.authority,
		closeInput: Object.freeze({
			aclDigest,
			archiveIndexRoot: anchor.archiveIndexRoot,
			blueprintDigest: anchor.blueprintDigest,
			closeReason: "creator-requested",
			closeSetCount: 2,
			closeSetRoot: "9".repeat(64),
			currentTrust: installed.trust,
			exactCanonicalAvailabilityPolicyBytes: encodeCanonical({
				minLocalCopies: 1,
				minMirrorReceipts: 0,
				minRollbackGenerations: 2,
				mode: "local-only",
			}),
			exactCanonicalNextSignerSetBytes: exactCanonicalSignerSetBytes,
			exactCanonicalParametersBytes,
			exactCanonicalSnapshotManifestBytes: snapshot.exactCanonicalManifestBytes,
			historyRoot: "a".repeat(64),
			historySize: 2,
			snapshotManifestDigest: snapshot.manifestDigest,
			stateDigest,
		}),
		currentTrust: installed.trust,
		seed,
	});
}

describe("Wave 1 Step B Live Wiring: Shared Room HeldReadView & 1-of-1 Solo Seal Batch", () => {
	it("coalesces room-mode ahe/journal/issuance read reservations into 1 shared HeldReadView and caches the room connection", async () => {
		const databaseName = freshDb("shared-read");
		await prepareBrowserRoomDatabase({ databaseName });
		const ahe = await createBrowserRoomAheDurableStore({ databaseName });
		const journal = await createBrowserRoomLiveJournalStore({ databaseName });
		const issuance = await createBrowserRoomDurableIssuanceStore({ databaseName });
		closers.push(
			() => issuance.close(),
			() => journal.close(),
			() => ahe.close()
		);

		const parsedId = parseStorageObjectId(`room:${"a".repeat(32)}`);
		if (!parsedId.ok) throw new Error("invalid objectId");
		const objectId = parsedId.value;
		const counter = countIdbTransactions();

		// First acquisition: opens cached "all" room connection (1 layout check tx) + 1 shared HeldReadView tx.
		const first = requiredValue(
			await acquireCoalescedNativeReadReservations(
				[
					{ key: "ahe", owner: ahe },
					{ key: "journal", owner: journal },
					{ key: "issuance", owner: issuance },
				],
				objectId
			)
		);
		expect(first).toBeDefined();
		expect(counter.readwriteStrict).toBe(0);
		const readonlyAfterFirst = counter.readonly;
		expect(readonlyAfterFirst).toBeLessThanOrEqual(2);

		// Reading on AHE joins the shared HeldReadView with ZERO extra readonly transactions.
		expect(await ahe.readHead(objectId)).toEqual({ ok: true, value: { kind: "none", objectId } });
		expect(counter.readonly).toBe(readonlyAfterFirst);
		await Promise.all([
			requiredValue(first.get("ahe")).release(),
			requiredValue(first.get("journal")).release(),
			requiredValue(first.get("issuance")).release(),
		]);

		// Second acquisition on the same live room reuses the cached "all" connection -> EXACTLY 1 readonly tx!
		const aheSibling = await createBrowserRoomAheDurableStore({ databaseName });
		closers.push(() => aheSibling.close());
		counter.reset();
		const second = requiredValue(
			await acquireCoalescedNativeReadReservations(
				[
					{ key: "ahe", owner: ahe },
					{ key: "journal", owner: journal },
					{ key: "issuance", owner: issuance },
				],
				objectId
			)
		);
		expect(second).toBeDefined();
		expect(counter.readonly).toBe(1);
		expect(await ahe.readHead(objectId)).toEqual({ ok: true, value: { kind: "none", objectId } });
		expect(counter.readonly).toBe(1);

		// Regression (Codex Pass 4 P2): closing an unrelated store instance on the same DB+namespace
		// MUST NOT revoke or detach the participating instance's shared reservation.
		await aheSibling.close();
		await expect(requiredValue(second.get("ahe")).check()).resolves.toBeUndefined();
		expect(await ahe.readHead(objectId)).toEqual({ ok: true, value: { kind: "none", objectId } });
		expect(counter.readonly).toBe(1);

		// Closing a participating store revokes its handle cleanly while remaining owners stay valid.
		await ahe.close();
		await expect(requiredValue(second.get("ahe")).check()).rejects.toThrow();
		await expect(requiredValue(second.get("journal")).check()).resolves.toBeUndefined();
		await Promise.all([
			requiredValue(second.get("journal")).release(),
			requiredValue(second.get("issuance")).release(),
		]);

		// Wrapped/spied owner falls back to undefined cleanly so tests spying on acquireNativeReadReservation are unaffected.
		const spiedJournal = {
			...journal,
			acquireNativeReadReservation: (): ReturnType<typeof journal.acquireNativeReadReservation> =>
				journal.acquireNativeReadReservation({ objectId }),
		};
		const fallback = await acquireCoalescedNativeReadReservations(
			[
				{ key: "journal", owner: spiedJournal },
				{ key: "issuance", owner: issuance },
			],
			objectId
		);
		expect(fallback).toBeUndefined();

		// Regression (Codex Pass 1 P1): if one owner is already busy, coalesced acquisition fails fast
		// with NATIVE_READ_RESERVATION_BUSY and leaves zero dangling reservations on the other owners.
		const busyIssuance = await issuance.acquireNativeReadReservation({ objectId });
		await expect(
			acquireCoalescedNativeReadReservations(
				[
					{ key: "journal", owner: journal },
					{ key: "issuance", owner: issuance },
				],
				objectId
			)
		).rejects.toThrow("NATIVE_READ_RESERVATION_BUSY");
		await busyIssuance.release();
		// After releasing the busy owner, both independent and coalesced acquisitions succeed cleanly.
		const recovered = requiredValue(
			await acquireCoalescedNativeReadReservations(
				[
					{ key: "journal", owner: journal },
					{ key: "issuance", owner: issuance },
				],
				objectId
			)
		);
		expect(recovered).toBeDefined();
		await Promise.all([
			requiredValue(recovered.get("journal")).release(),
			requiredValue(recovered.get("issuance")).release(),
		]);
	});

	it("opens scoped shared room connection without blocking on excluded namespaces with held views and queued writers", async () => {
		const databaseName = freshDb("scoped-open-no-deadlock");
		await prepareBrowserRoomDatabase({ databaseName });
		const ahe = await createBrowserRoomAheDurableStore({ databaseName });
		const journal = await createBrowserRoomLiveJournalStore({ databaseName });
		const issuance = await createBrowserRoomDurableIssuanceStore({ databaseName });
		closers.push(
			() => ahe.close(),
			() => journal.close(),
			() => issuance.close()
		);
		const parsed = parseStorageObjectId(`creator:${"b".repeat(32)}`);
		if (!parsed.ok) throw new Error(parsed.reason);
		const objectId = parsed.value;

		// Hold an independent journal read reservation and queue a raw readwrite transaction on journal:*
		// BEFORE any shared room connection exists for this database.
		const heldJournal = await journal.acquireNativeReadReservation({ objectId });
		const rawDb = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open(databaseName);
			req.onsuccess = (): void => resolve(req.result);
			req.onerror = (): void => reject(req.error);
		});
		closers.push(() => {
			rawDb.close();
			return Promise.resolve();
		});
		let writerStarted = false;
		const queuedJournalWrite = new Promise<void>((resolve, reject) => {
			const tx = rawDb.transaction(["journal:acceptedEntries"], "readwrite");
			tx.oncomplete = (): void => resolve();
			tx.onerror = (): void => reject(tx.error);
			tx.onabort = (): void => reject(tx.error ?? new Error("aborted"));
			const req = tx.objectStore("journal:acceptedEntries").getKey("");
			req.onsuccess = (): void => {
				writerStarted = true;
			};
		});

		// Regression (Codex Pass 5 P1): first shared acquisition over ahe+issuance MUST validate only
		// ahe+issuance+room:layout and succeed immediately without waiting behind journal's queued writer.
		const coalesced = requiredValue(
			await acquireCoalescedNativeReadReservations(
				[
					{ key: "ahe", owner: ahe },
					{ key: "issuance", owner: issuance },
				],
				objectId
			)
		);
		expect(coalesced).toBeDefined();
		expect(writerStarted).toBe(false);
		expect(await ahe.readHead(objectId)).toEqual({ ok: true, value: { kind: "none", objectId } });

		await Promise.all([
			requiredValue(coalesced.get("ahe")).release(),
			requiredValue(coalesced.get("issuance")).release(),
		]);
		await heldJournal.release();
		await queuedJournalWrite;
		expect(writerStarted).toBe(true);
	});

	it("commits live 1-of-1 creator seal in 1 strict IDB tx via paired signing store while preserving conflict & reopen invariants", async () => {
		const databaseName = freshDb("solo-seal-live");
		await prepareBrowserRoomDatabase({ databaseName });
		const signing = await openBrowserRoomSealSigningStore({ databaseName });
		const fixture = makeCreatorCloseFixture({ memberCount: 1 });
		const finality = await createRecoverableFinalitySigner({ seed: fixture.seed });
		const events: string[] = [];
		const opened = await createCreatorSealActor({
			currentTrust: fixture.currentTrust,
			evidenceStore: signing.evidence.store,
			onObservation: (event) => {
				events.push(String(event.kind));
			},
			signer: finality.signer,
			storageIncarnation: signing.vote.observation.incarnation,
			voteStore: signing.vote.store,
		});
		expect(opened.ok).toBe(true);
		if (!opened.ok) throw new Error(opened.reason);
		closers.push(async () => {
			await opened.actor.stop();
			await signing.close();
		});

		const counter = countIdbTransactions();
		const closed = await opened.actor.close({ closeInput: fixture.closeInput });
		expect(closed.ok).toBe(true);
		if (!closed.ok) throw new Error(closed.reason);

		// Entire fresh 1-of-1 close collapsed into ONE strict readwrite IDB transaction (vs 10)!
		expect(counter.readwriteStrict).toBe(1);
		expect(counter.readwriteRelaxed).toBe(0);

		expect(opened.actor.status()).toEqual({ evidenceRevision: 4, phase: "finalized", terminal: false });
		expect(events).toEqual([
			"close_evidence_committed",
			"prepare_vote_committed",
			"prepare_qc_committed",
			"commit_vote_committed",
			"commit_qc_committed",
			"successor_completed",
		]);
		expect(
			verifySealQC({ authority: fixture.authority, exactCanonicalQcBytes: closed.exactCanonicalPrepareQcBytes })
		).toMatchObject({
			ok: true,
			phase: "prepare",
			valueDigest: closed.valueDigest,
		});
		expect(
			verifySealQC({ authority: fixture.authority, exactCanonicalQcBytes: closed.exactCanonicalCommitQcBytes })
		).toMatchObject({
			ok: true,
			phase: "commit",
			valueDigest: closed.valueDigest,
		});

		// Idempotent retry returns ok + duplicate with zero writes; conflicting close fails with CLOSE_CONFLICT.
		counter.reset();
		const dup = await opened.actor.close({ closeInput: fixture.closeInput });
		expect(dup).toMatchObject({ ok: true, duplicate: true, valueDigest: closed.valueDigest });
		expect(counter.readwriteStrict).toBe(0);
		const conflict = await opened.actor.close({
			closeInput: { ...fixture.closeInput, closeSetRoot: "f".repeat(64) },
		});
		expect(conflict).toEqual({ ok: false, reason: "CLOSE_CONFLICT" });
		expect(counter.readwriteStrict).toBe(0);

		// Reopening a fresh actor on the same room DB immediately sees phase="finalized", revision=4, 0 pending votes.
		await opened.actor.stop();
		await signing.close();
		closers.pop();
		const reopenedSigning = await openBrowserRoomSealSigningStore({ databaseName });
		expect(reopenedSigning.vote.observation.pendingCount).toBe(0);
		expect(reopenedSigning.evidence.observation.evidenceCount).toBe(1);
		const reopenedActor = await createCreatorSealActor({
			currentTrust: fixture.currentTrust,
			evidenceStore: reopenedSigning.evidence.store,
			onObservation: () => undefined,
			signer: finality.signer,
			storageIncarnation: reopenedSigning.vote.observation.incarnation,
			voteStore: reopenedSigning.vote.store,
		});
		expect(reopenedActor.ok).toBe(true);
		if (!reopenedActor.ok) throw new Error(reopenedActor.reason);
		closers.push(async () => {
			await reopenedActor.actor.stop();
			await reopenedSigning.close();
		});
		expect(reopenedActor.actor.status()).toEqual({ evidenceRevision: 4, phase: "finalized", terminal: false });
		const verifiedSuccessor = openCreatorSuccessorTrust({
			currentTrust: fixture.currentTrust,
			exactCanonicalCommitQcBytes: closed.exactCanonicalCommitQcBytes,
			exactCanonicalCutValueBytes: encodeCanonical({}),
			exactCanonicalTrustStateRecordBytes: closed.exactCanonicalTrustStateRecordBytes,
		});
		// Empty cut fails cleanly; reopening from persisted actor succeeds identically.
		expect(verifiedSuccessor.ok).toBe(false);
		expect(await reopenedActor.actor.close({ closeInput: fixture.closeInput })).toMatchObject({
			ok: true,
			duplicate: true,
			valueDigest: closed.valueDigest,
		});
	});

	it("keeps separate non-paired stores and mismatched evidence facets on the untouched multi-step path", async () => {
		const counter = countIdbTransactions();

		// Case 1: Separate openBrowserSealVoteStore + openBrowserSealEvidenceStore MUST stay on the step-by-step path.
		const dbSep = freshDb("separate-stores");
		const voteSep = await openBrowserSealVoteStore({ databaseName: dbSep });
		const evidenceSep = await openBrowserSealEvidenceStore({ databaseName: dbSep });
		const fixtureSep = makeCreatorCloseFixture({ memberCount: 1 });
		const finalitySep = await createRecoverableFinalitySigner({ seed: fixtureSep.seed });
		const actorSep = await createCreatorSealActor({
			currentTrust: fixtureSep.currentTrust,
			evidenceStore: evidenceSep.store,
			onObservation: () => undefined,
			signer: finalitySep.signer,
			storageIncarnation: voteSep.observation.incarnation,
			voteStore: voteSep.store,
		});
		expect(actorSep.ok).toBe(true);
		if (!actorSep.ok) throw new Error(actorSep.reason);
		closers.push(async () => {
			await actorSep.actor.stop();
			await Promise.all([voteSep.close(), evidenceSep.close()]);
		});
		counter.reset();
		const closedSep = await actorSep.actor.close({ closeInput: fixtureSep.closeInput });
		expect(closedSep.ok).toBe(true);
		expect(counter.readwriteStrict).toBeGreaterThan(1);

		// Case 2: Vote store from openBrowserRoomSealSigningStore paired with a separate evidence handle
		// MUST NOT trigger solo batching (isPairedEvidenceStore returns false -> untouched step-by-step path).
		const dbMismatch = freshDb("unpaired-room-facets");
		await prepareBrowserRoomDatabase({ databaseName: dbMismatch });
		const signingA = await openBrowserRoomSealSigningStore({ databaseName: dbMismatch });
		const signingB = await openBrowserRoomSealSigningStore({ databaseName: dbMismatch });
		const fixtureM = makeCreatorCloseFixture({ memberCount: 1 });
		const finalityM = await createRecoverableFinalitySigner({ seed: fixtureM.seed });
		const actorM = await createCreatorSealActor({
			currentTrust: fixtureM.currentTrust,
			evidenceStore: signingB.evidence.store,
			onObservation: () => undefined,
			signer: finalityM.signer,
			storageIncarnation: signingA.vote.observation.incarnation,
			voteStore: signingA.vote.store,
		});
		expect(actorM.ok).toBe(true);
		if (!actorM.ok) throw new Error(actorM.reason);
		closers.push(async () => {
			await actorM.actor.stop();
			await signingB.close();
			await signingA.close();
		});
		counter.reset();
		const closedM = await actorM.actor.close({ closeInput: fixtureM.closeInput });
		expect(closedM.ok).toBe(true);
		expect(counter.readwriteStrict).toBeGreaterThan(1);
	});
});
