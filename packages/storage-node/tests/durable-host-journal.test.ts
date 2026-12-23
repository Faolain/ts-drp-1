import { encodeCanonical } from "@ts-drp/canonical";
import { encodeJournalRetirementControl } from "@ts-drp/live-journal";
import fc from "fast-check";
import { createHash } from "node:crypto";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import { createNodeDurableLiveJournalStore } from "../src/live-journal.js";
import {
	armDurableHostFault,
	durableHostStatistics,
	DurableHostUnknownOutcomeError,
	enableDurableHostTestControls,
	openDurableJournalStore,
	terminateDurableHost,
} from "../src/test-instrumentation.js";
import { createNodeV3RoomStorageHost } from "../src/v3-room-host.js";

// Durability E, decision row 200 (approved by the owner 2026-12-04 (durability E; B and D under standing
// rule #28)). The room host's live journal lives in the durable worker: its synchronous FULL commits, and
// their fsyncs, run off the JS thread, and an append still resolves only once its COMMIT returned
// (durable). Model: packages/storage-node/formal/durable-off-thread.qnt (ackedDurable, noDoubleIssue,
// journalUnique, publishedDurable).

enableDurableHostTestControls();

type Journal = ReturnType<typeof createNodeDurableLiveJournalStore>;
type Store = Journal & Required<Pick<Journal, "readRetirementImage" | "acquireRetirementControl">>;

const directories: string[] = [];
afterAll(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});
async function directory(label: string): Promise<string> {
	const created = await mkdtemp(join(tmpdir(), `ts-drp-durable-host-${label}-`));
	directories.push(created);
	return created;
}
function must<R extends Readonly<{ ok: boolean }>>(
	result: R
): R extends Readonly<{ ok: true; value: infer V }> ? V : Extract<R, { ok: true }> {
	if (!result.ok) throw new Error(`fixture refused: ${JSON.stringify(result)}`);
	return ("value" in result ? result.value : result) as never;
}
const material = anchorMaterial(0);
type AnchorScope = typeof material.scope;
const epochs = [material, anchorMaterial(1), anchorMaterial(2)] as const;
const selector = { objectId: material.scope.objectId };
const append = (
	sequence: number,
	digestSeed = sequence,
	scope: AnchorScope = material.scope
): Readonly<{
	scope: typeof material.scope;
	sourceKind: "local-issued";
	author: string;
	authorSequence: number;
	vertexDigest: string;
}> => ({
	scope,
	sourceKind: "local-issued" as const,
	author: "creator",
	authorSequence: sequence,
	vertexDigest: digestSeed.toString(16).padStart(64, "0"),
});
/** The room host's journal file (the host's private filesystem address, sha256 of family and name). */
function journalFile(root: string, name: string): string {
	return join(
		root,
		`${createHash("sha256")
			.update(JSON.stringify(["journal", name]))
			.digest("hex")}.sqlite.drp-live-journal-v1.sqlite`
	);
}
/** The journal's primary filename (its file is this plus ".drp-live-journal-v1.sqlite"), for a second store on it. */
function journalPrimary(root: string, name: string): string {
	return journalFile(root, name).replace(/\.drp-live-journal-v1\.sqlite$/u, "");
}
/** Rows a separate connection sees committed right now. */
function committedRows(filename: string): number {
	const raw = new DatabaseSync(filename, { readOnly: true });
	try {
		return Number((raw.prepare("SELECT count(*) AS n FROM accepted_entries").get() as { n: number }).n);
	} finally {
		raw.close();
	}
}
async function roomJournal(root: string, name: string, initialization: "create" | "reopen"): Promise<Store> {
	const host = createNodeV3RoomStorageHost({ directory: root, initialization: () => initialization });
	return (await host.openJournal(name)) as Store;
}

describe("the room host's journal commits off the JS thread", () => {
	test("RED: an append's commit is not visible synchronously inside the call; it is once the call resolves", async () => {
		const root = await directory("visibility");
		const journal = await roomJournal(root, "room", "create");
		must(await journal.installGenesis(material.install));
		const file = journalFile(root, "room");
		expect(committedRows(file)).toBe(0);
		// The worker's commit is held back: on a fast disk it could otherwise land before the look below.
		await armDurableHostFault("appendAccepted", "slowCommit", 1000);
		const appended = journal.appendAccepted(append(0));
		// Inline, the store ran BEGIN..COMMIT (and its fsync) inside this very call, on this thread.
		expect(committedRows(file)).toBe(0);
		expect(await appended).toMatchObject({ ok: true, idempotent: false, journalSequence: 0 });
		// Resolved means committed (WAL + synchronous=FULL: a visible commit is a durable commit).
		expect(committedRows(file)).toBe(1);
		await journal.close();
	});

	test("a slow commit never blocks the event loop, and the append resolves only after it", async () => {
		const root = await directory("slow");
		const journal = await roomJournal(root, "room", "create");
		must(await journal.installGenesis(material.install));
		await armDurableHostFault("appendAccepted", "slowCommit", 400);
		const gaps: number[] = [];
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			gaps.push(now - last);
			last = now;
		}, 5);
		const started = performance.now();
		const appended = journal.appendAccepted(append(0));
		const callMs = performance.now() - started;
		const result = await appended;
		const elapsed = performance.now() - started;
		clearInterval(timer);
		expect(result).toMatchObject({ ok: true });
		expect(elapsed).toBeGreaterThanOrEqual(400); // resolved only after the (slow) COMMIT returned
		expect(callMs).toBeLessThan(50); // the call itself only posted a message
		expect(gaps.length).toBeGreaterThanOrEqual(20); // timers kept running through the commit
		expect(Math.max(...gaps)).toBeLessThan(150);
		expect(committedRows(journalFile(root, "room"))).toBe(1);
		await journal.close();
	});

	test("one append is one message each way", async () => {
		const root = await directory("messages");
		const journal = await roomJournal(root, "room", "create");
		must(await journal.installGenesis(material.install));
		const before = await durableHostStatistics();
		for (let sequence = 0; sequence < 20; sequence++) must((await journal.appendAccepted(append(sequence))) as never);
		const after = await durableHostStatistics();
		expect(after.posted - before.posted).toBe(20);
		expect(after.received - before.received).toBe(20);
		await journal.close();
	});
});

// Through the worker every journal await is a task boundary, so room flows meet each other's holds (on the
// JS thread a hold settled inside the caller's job). Model: durable-off-thread.qnt, durableOffThreadInterleave
// (busy and timedWait violate noRoomBusy and workerNeverSleeps; fifo holds them with G12).
describe("journal writers are ordered in the worker: no BUSY, no sleeping worker", () => {
	test("RED: a second flow's reservation and another flow's append wait for a hold, then succeed in arrival order", async () => {
		const root = await directory("interleave");
		const journal = await roomJournal(root, "room", "create");
		const other = await roomJournal(root, "other", "create");
		must(await journal.installGenesis(material.install));
		must(await other.installGenesis(material.install));
		const order: string[] = [];
		const first = await journal.acquireNativeReadReservation(selector);
		const second = journal.acquireNativeReadReservation(selector).then((lease) => (order.push("second"), lease));
		const appended = journal.appendAccepted(append(0)).then((result) => (order.push("append"), result));
		// Another store on the same worker answers while both wait: the worker thread is not asleep.
		const otherStarted = performance.now();
		expect(await other.appendAccepted(append(0))).toMatchObject({ ok: true });
		const otherMs = performance.now() - otherStarted;
		// Hold past the 1000 ms busy budget: a bounded wait would have refused by now.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(order).toEqual([]);
		order.push("release-first");
		await first.release();
		const held = await second;
		await held.check();
		expect(order).toEqual(["release-first", "second"]);
		order.push("release-second");
		await held.release();
		expect(await appended).toMatchObject({ ok: true, idempotent: false, journalSequence: 0 });
		expect(order).toEqual(["release-first", "second", "release-second", "append"]);
		expect(otherMs).toBeLessThan(500);
		expect(committedRows(journalFile(root, "room"))).toBe(1);
		await journal.close();
		await other.close();
	}, 20_000);
});

// Route A (decision row 201, formal/durable-hold-mirror.qnt): a proven hold's check() is answered on the JS thread
// from a grant the acquisition's reply carries; the worker pushes "unhold" at the hold's first state-changing event
// (before any later reply), and the JS side drops the grant when it calls release or close, or the worker dies.
// Every other check is posted, so each failure is the native one.
describe("route A: a proven hold's check() is answered on the JS thread", () => {
	test("checks after the acquisition post nothing; after release the check is the native refusal", async () => {
		const root = await directory("hold-mirror");
		const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
		const remote = await roomJournal(root, "room", "create");
		for (const store of [inline, remote]) must(await store.installGenesis(material.install));
		const lease = await remote.acquireNativeReadReservation(selector);
		const before = await durableHostStatistics();
		for (let i = 0; i < 10; i++) await lease.check();
		const after = await durableHostStatistics();
		// durableHostStatistics itself posts nothing; ten checks, zero messages.
		expect(after.posted - before.posted).toBe(0);
		expect(after.received - before.received).toBe(0);
		expect(after.localChecks - before.localChecks).toBe(10);
		// The release is posted; the push for this hold precedes the release's reply.
		const releasing = lease.release();
		// Called after release() (inline: synchronously revoked): posted, and refused natively.
		const late = lease.check();
		await releasing;
		expect((await durableHostStatistics()).unholds - after.unholds).toBe(1);
		const inlineLease = await inline.acquireNativeReadReservation(selector);
		await inlineLease.check();
		const inlineReleasing = inlineLease.release();
		const inlineLate = inlineLease.check();
		await inlineReleasing;
		await expect(inlineLate).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await expect(late).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await expect(lease.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await inline.close();
		await remote.close();
	});

	test("a store close drops the grant: a later check is posted and refused as inline", async () => {
		const root = await directory("hold-mirror-close");
		const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
		const remote = await roomJournal(root, "room", "create");
		const outcomes: string[] = [];
		for (const store of [inline, remote]) {
			must(await store.installGenesis(material.install));
			const lease = await store.acquireNativeReadReservation(selector);
			await lease.check();
			const closing = store.close();
			outcomes.push(
				await lease.check().then(
					() => "ok",
					(error: unknown) => (error as Error).message
				)
			);
			await closing;
		}
		expect(outcomes[0]).toBe("NATIVE_READ_RESERVATION_RELEASED");
		expect(outcomes[1]).toBe(outcomes[0]);
	});

	test("row 251: another store's close keeps this hold's grant and snapshot; the hold's own store's close drops them", async () => {
		const root = await directory("hold-mirror-other-close");
		const remote = await roomJournal(root, "room", "create");
		must(await remote.installGenesis(material.install));
		const lease = await remote.acquireNativeReadReservation(selector);
		await lease.check();
		const image = must(await remote.readRetirementImage(selector));
		// A second store on the same journal file (a successor export opens and closes one), opened and closed while
		// the hold stands: its close ends none of this hold's native state.
		const other = await openDurableJournalStore<Store>({
			primaryFilename: journalPrimary(root, "room"),
			initialization: "reopen",
		});
		const otherRead = await other.readRetirementImage(selector);
		await other.close();
		const before = await durableHostStatistics();
		for (let i = 0; i < 5; i++) await lease.check();
		const again = must(await remote.readRetirementImage(selector));
		const after = await durableHostStatistics();
		expect(after.posted - before.posted).toBe(0);
		expect(after.localChecks - before.localChecks).toBe(5);
		expect(encodeCanonical(again)).toEqual(encodeCanonical(image));
		expect(otherRead.ok).toBe(true);
		// The hold's own store's close still drops its grant synchronously: the check is posted and refused natively.
		const closing = remote.close();
		await expect(lease.check()).rejects.toThrow("NATIVE_READ_RESERVATION_RELEASED");
		await closing;
	});

	test("worker death drops the grant: a later check has an unknown outcome, never a local success", async () => {
		const root = await directory("hold-mirror-death");
		const remote = await roomJournal(root, "room", "create");
		must(await remote.installGenesis(material.install));
		const lease = await remote.acquireNativeReadReservation(selector);
		await lease.check();
		await terminateDurableHost();
		await expect(lease.check()).rejects.toBeInstanceOf(DurableHostUnknownOutcomeError);
	});

	test("random interleavings of check, release and close: every check answers as the inline store", async () => {
		const root = await directory("hold-mirror-fc");
		let n = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom("check", "check", "release", "close", "acquire"), { maxLength: 12 }),
				async (ops) => {
					const name = `fc-${n++}`;
					const inline = createNodeDurableLiveJournalStore({
						primaryFilename: join(root, `${name}-inline.sqlite`),
					}) as Store;
					const remote = await openDurableJournalStore<Store>({ primaryFilename: join(root, `${name}-remote.sqlite`) });
					const answers: string[][] = [[], []];
					for (const [side, store] of [inline, remote].entries()) {
						must(await store.installGenesis(material.install));
						let lease = await store.acquireNativeReadReservation(selector);
						let closed = false;
						const pending: Promise<unknown>[] = [];
						for (const op of ops) {
							// Each answer at its call's index: completion order differs between the threads, answers must not.
							const record = (label: string, run: () => Promise<unknown>): void => {
								const at = answers[side].push(`${label}:pending`) - 1;
								pending.push(
									run().then(
										() => (answers[side][at] = `${label}:ok`),
										(error: unknown) => (answers[side][at] = `${label}:${(error as Error).message}`)
									)
								);
							};
							if (op === "check") record("check", () => lease.check());
							else if (op === "release") record("release", () => lease.release());
							else if (op === "close") {
								closed = true;
								record("close", () => store.close());
							} else if (!closed) {
								// A new hold only after this one settles (the owner's slot); awaited, as the room awaits it.
								await Promise.allSettled(pending);
								await lease.release();
								lease = await store.acquireNativeReadReservation(selector);
							}
						}
						await Promise.allSettled(pending);
						await lease.release().catch(() => undefined);
						if (!closed) await store.close();
					}
					expect(answers[1]).toEqual(answers[0]);
				}
			),
			{ numRuns: 40 }
		);
	}, 120_000);
});

// Row 202 (formal/durable-birth-gate.qnt): the retirement control's birth write is a FIFO writer in the worker. Behind
// another flow's hold it waits for the ROLLBACK; before, its BEGIN IMMEDIATE slept the worker in the busy handler for
// the whole busy budget and failed.
describe("row 208: a pure read repeated under a granted hold is answered from the hold's memo", () => {
	// Model: packages/storage-node/formal/durable-hold-snapshot.qnt (localExact; memoPreGrant and noReleaseDrop
	// violate). The hold freezes the file, so a repeated pure read under it answers what the native read answers.
	test("the repeat posts nothing and equals the native answer; reads before the hold (after a commit) and after its release are posted", async () => {
		const root = await directory("hold-memo");
		const remote = await roomJournal(root, "room", "create");
		const scope = material.scope;
		must(await remote.installGenesis(material.install));
		must(await remote.appendAccepted(append(0)));
		const early = await remote.readiness({ scope });
		// An own commit after the early read (row 252: its revision no longer equals the lock's, so it seeds nothing).
		must(await remote.appendAccepted(append(1)));
		const lease = await remote.acquireNativeReadReservation(selector);
		const s0 = await durableHostStatistics();
		const first = await remote.readiness({ scope });
		const s1 = await durableHostStatistics();
		// Posted before the hold, with a commit between it and the lock: not kept, so the first read under the hold is posted.
		expect(s1.calls - s0.calls).toBe(1);
		expect(first).not.toEqual(early);
		const second = await remote.readiness({ scope });
		const s2 = await durableHostStatistics();
		expect(s2.calls - s1.calls).toBe(0);
		expect(s2.localReads - s1.localReads).toBe(1);
		expect(second).toEqual(first);
		expect(second).not.toBe(first);
		await lease.release();
		const s3 = await durableHostStatistics();
		expect(await remote.readiness({ scope })).toEqual(first);
		expect((await durableHostStatistics()).calls - s3.calls).toBe(1);
		must(await remote.appendAccepted(append(2)));
		expect(await remote.readiness({ scope })).not.toEqual(first);
		await remote.close();
	});

	// Row 252 (formal/durable-hold-snapshot.qnt revision seed; seedNoRevision and ownBlind violate): the worker brackets
	// a pure read with the store connection's revision and reads it again under a granted hold's lock; an equal revision
	// proves no connection committed in between, so the read seeds the hold's memo.
	test("row 252: a read before the hold with no commit before the lock seeds the hold's memo; a foreign commit between does not", async () => {
		const root = await directory("hold-seed");
		const remote = await roomJournal(root, "room", "create");
		const scope = material.scope;
		must(await remote.installGenesis(material.install));
		must(await remote.appendAccepted(append(0)));
		const early = await remote.readiness({ scope });
		// The seed is taken when the acquisition's reply arrives (its revision under the lock equals the read's).
		const sA = await durableHostStatistics();
		const lease = await remote.acquireNativeReadReservation(selector);
		const s0 = await durableHostStatistics();
		expect(s0.seededReads - sA.seededReads).toBeGreaterThanOrEqual(1);
		const first = await remote.readiness({ scope });
		const s1 = await durableHostStatistics();
		expect(s1.calls - s0.calls).toBe(0);
		expect(s1.localReads - s0.localReads).toBe(1);
		expect(first).toEqual(early);
		expect(first).not.toBe(early);
		await lease.release();
		// A commit by another connection to the same file (data_version moves on store connection) between the read and
		// the next hold: the read seeds nothing, and the first read under that hold is posted (the native answer).
		const before = await remote.readiness({ scope });
		const other = await openDurableJournalStore<Store>({
			primaryFilename: journalPrimary(root, "room"),
			initialization: "reopen",
		});
		must(await other.appendAccepted(append(1)));
		await other.close();
		const again = await remote.acquireNativeReadReservation(selector);
		const s2 = await durableHostStatistics();
		const fresh = await remote.readiness({ scope });
		expect((await durableHostStatistics()).calls - s2.calls).toBe(1);
		expect(fresh).not.toEqual(before);
		await again.release();
		await remote.close();
	});

	test("row 333: callsByStore attributes posted round trips strictly to each opened store", async () => {
		const root = await directory("per-store-stats");
		const fileA = join(root, "store-a.sqlite");
		const fileB = join(root, "store-b.sqlite");
		const storeA = await openDurableJournalStore<Store>({ primaryFilename: fileA });
		const storeB = await openDurableJournalStore<Store>({ primaryFilename: fileB });
		const callsFor = (stats: Awaited<ReturnType<typeof durableHostStatistics>>, file: string): number =>
			Object.values(stats.callsByStore)
				.filter((entry) => entry.file === file)
				.reduce((sum, entry) => sum + entry.calls, 0);
		try {
			const s0 = await durableHostStatistics();
			expect(callsFor(s0, fileA)).toBe(1);
			expect(callsFor(s0, fileB)).toBe(1);
			await storeA.installGenesis(material.install);
			const s1 = await durableHostStatistics();
			expect(callsFor(s1, fileA) - callsFor(s0, fileA)).toBe(1);
			expect(callsFor(s1, fileB) - callsFor(s0, fileB)).toBe(0);
			expect(s1.calls - s0.calls).toBe(1);
			await storeB.installGenesis(material.install);
			const s2 = await durableHostStatistics();
			expect(callsFor(s2, fileA) - callsFor(s1, fileA)).toBe(0);
			expect(callsFor(s2, fileB) - callsFor(s1, fileB)).toBe(1);
			expect(s2.calls - s1.calls).toBe(1);
		} finally {
			await storeA.close();
			await storeB.close();
		}
	});
});

describe("row 208: the closed-membership image read and its CAS record are one durable operation", () => {
	// Model: packages/storage-node/formal/durable-membership-cas.qnt (casHolds, fresh; noCas and early violate).
	test("one round trip, answering as the inline store's image read then CAS record", async () => {
		const root = await directory("membership-cas");
		const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
		const remote = await roomJournal(root, "room", "create");
		const fused = (remote as unknown as { recordClosedMembershipAtImage?(input: unknown): Promise<unknown> })
			.recordClosedMembershipAtImage;
		expect(typeof fused).toBe("function");
		const results: unknown[][] = [[], []];
		for (const [index, store] of [inline, remote].entries()) {
			must(await store.installGenesis(material.install));
			must(await store.appendAccepted(append(0)));
			for (const round of [0, 1]) {
				const input = {
					scope: material.scope,
					exactCanonicalMembershipBytes: encodeCanonical({ kind: "row-208-test", round }),
				};
				if (store === inline) {
					const image = must(await store.readRetirementImage(selector));
					const recorded = await required(store.recordClosedMembership).call(store, {
						...input,
						expectedNativeImage: {
							imageDigest: image.image.imageDigest,
							controlBytes: image.control === null ? null : encodeJournalRetirementControl(image.control),
						},
					});
					results[index].push({ image: { ok: true }, recorded });
				} else {
					const before = await durableHostStatistics();
					results[index].push(await required(fused).call(remote, { objectId: selector.objectId, ...input }));
					expect((await durableHostStatistics()).calls - before.calls).toBe(1);
				}
				results[index].push(must(await store.readRetirementImage(selector)).image.imageDigest);
			}
		}
		expect(results[1]).toEqual(results[0]);
		await inline.close();
		await remote.close();
	});
});

describe("row 260: a retirement control read's release takes no round trip; every acquisition is posted", () => {
	// Model: packages/storage-node/formal/durable-control-read.qnt (releaseJoined, releasedExact, rowsExact, acqFresh;
	// releaseInflight, noForward, keepRows and speculate (rows 261/262, reverted) violate).
	let root = "";
	async function pair(label: string): Promise<readonly [Store, Store]> {
		root = await directory(label);
		const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
		const remote = await openDurableJournalStore<Store>({ primaryFilename: join(root, "remote.sqlite") });
		for (const store of [inline, remote]) {
			must(await store.installGenesis(material.install));
			for (const later of epochs.slice(1)) must(await store.installEpochAnchor(later.install));
			for (let sequence = 0; sequence < 2; sequence++)
				must((await store.appendAccepted(append(sequence, sequence, epochs[1].scope))) as never);
		}
		return [inline, remote];
	}
	const preparation = {
		throughEpoch: 1,
		protectedScopes: [epochs[1].scope],
		decisionDigest: "e".repeat(64),
		sourceProofDigest: "f".repeat(64),
	};
	// The control's incarnation is random per store: compare what does not carry it.
	const shape = (read: Awaited<ReturnType<Store["acquireRetirementControl"]>>): unknown =>
		read.ok
			? {
					revision: read.value.control.revision,
					sequence: read.value.control.sequence,
					active: read.value.control.active === null ? null : read.value.control.active.preparation.throughEpoch,
					completed: read.value.control.completed?.throughEpoch ?? null,
					rows: read.value.readExactCanonicalRows().map((bytes) => Buffer.from(bytes).toString("hex")),
				}
			: read;
	// A CAS member's answer, its control's random incarnation masked.
	const cas = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(cas)
			: value !== null && typeof value === "object" && !(value instanceof Uint8Array)
				? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "incarnation" ? "*" : cas(item)]))
				: value;
	const stats = async (): Promise<{ calls: number; localReleases: number }> => {
		const value = await durableHostStatistics();
		return { calls: value.calls, localReleases: value.localReleases };
	};

	test("row 260: the release posts nothing and answers as the store's: rows unreadable, a later change refused", async () => {
		const [inline, remote] = await pair("local-release");
		const outcomes: unknown[][] = [];
		for (const store of [inline, remote]) {
			const out: unknown[] = [];
			outcomes.push(out);
			const read = must(await store.acquireRetirementControl(selector));
			out.push(read.readExactCanonicalRows().length);
			const before = await stats();
			out.push(await read.release());
			if (store === remote) {
				const after = await stats();
				expect(after.calls - before.calls).toBe(0);
				expect(after.localReleases - before.localReleases).toBe(1);
			}
			out.push(
				((): number | string => {
					try {
						return read.readExactCanonicalRows().length;
					} catch (error) {
						return (error as Error).message;
					}
				})()
			);
			// The worker ran the release before this call: the store answers "released".
			out.push(await read.prepareFence(preparation));
			out.push(await read.release());
		}
		expect(outcomes[1]).toEqual(outcomes[0]);
		expect(outcomes[0]).toEqual([
			epochs.length + 2,
			undefined,
			"retirement-released",
			{ ok: false, kind: "retirement-released" },
			undefined,
		]);
		await inline.close();
		await remote.close();
	});

	test("rows 261/262 (reverted): a write a connection on this thread commits between a CAS and the next acquisition is seen by it", async () => {
		const [inline, remote] = await pair("foreign-between");
		const outcomes: unknown[][] = [];
		for (const store of [inline, remote]) {
			const out: unknown[] = [];
			outcomes.push(out);
			const first = must(await store.acquireRetirementControl(selector));
			out.push(cas(await first.prepareFence(preparation)));
			await first.release();
			const between = must(await store.acquireRetirementControl(selector));
			const control = between.control;
			await between.release();
			// A foreign connection on this thread commits a changed control (no durable call is posted).
			const foreign = new DatabaseSync(
				join(root, `${store === inline ? "inline" : "remote"}.sqlite.drp-live-journal-v1.sqlite`)
			);
			try {
				foreign
					.prepare("UPDATE retirement_controls SET record=? WHERE object_id=?")
					.run(encodeJournalRetirementControl({ ...control, revision: control.revision + 1 }), selector.objectId);
			} finally {
				foreign.close();
			}
			const next = await store.acquireRetirementControl(selector);
			out.push(shape(next));
			if (next.ok) await next.value.release();
		}
		expect(outcomes[1]).toEqual(outcomes[0]);
		await inline.close();
		await remote.close();
	});

	test("random sequences of acquisitions, CAS members, releases, rows reads, late calls and other writes answer as the inline store", async () => {
		type Op = "acquire" | "prepare" | "commit" | "abort" | "release" | "rows" | "append" | "turn";
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom<Op>("acquire", "prepare", "commit", "abort", "release", "rows", "append", "turn"), {
					minLength: 4,
					maxLength: 24,
				}),
				async (ops): Promise<void> => {
					const [inline, remote] = await pair("control-random");
					const outcomes: unknown[][] = [];
					for (const store of [inline, remote]) {
						const out: unknown[] = [];
						outcomes.push(out);
						let read: Awaited<ReturnType<Store["acquireRetirementControl"]>> | undefined;
						let sequence = 20;
						for (const op of ops) {
							const view = read?.ok === true ? read.value : undefined;
							if (op === "acquire") out.push(shape((read = await store.acquireRetirementControl(selector))));
							else if (op === "prepare")
								out.push(view === undefined ? null : cas(await view.prepareFence(preparation)));
							else if (op === "commit") out.push(view === undefined ? null : cas(await view.commitPrepared()));
							else if (op === "abort") out.push(view === undefined ? null : cas(await view.abortPrepared()));
							else if (op === "release") out.push(view === undefined ? null : await view.release());
							else if (op === "rows")
								out.push(
									view === undefined
										? null
										: ((): number | string => {
												try {
													return view.readExactCanonicalRows().length;
												} catch (error) {
													return (error as Error).message;
												}
											})()
								);
							else if (op === "append")
								out.push((await store.appendAccepted(append(sequence, sequence++, epochs[1].scope))).ok);
							else await new Promise((resolve) => setImmediate(resolve));
						}
						if (read?.ok === true) await read.value.release();
					}
					expect(outcomes[1]).toEqual(outcomes[0]);
					await inline.close();
					await remote.close();
				}
			),
			{ numRuns: 25 }
		);
	}, 120_000);
});

describe("row 202: a retirement control birth behind a hold waits; the worker never sleeps", () => {
	test("RED: the birth resolves after the hold's release, and another store answers meanwhile", async () => {
		const root = await directory("birth-gate");
		const journal = await roomJournal(root, "room", "create");
		const other = await roomJournal(root, "other", "create");
		must(await journal.installGenesis(material.install));
		must(await other.installGenesis(material.install));
		const hold = await journal.acquireNativeReadReservation(selector);
		let settled = false;
		const born = journal.acquireRetirementControl(selector).then((result) => ((settled = true), result));
		const otherStarted = performance.now();
		expect(await other.appendAccepted(append(0))).toMatchObject({ ok: true });
		const otherMs = performance.now() - otherStarted;
		// Past the 1000 ms busy budget: a sleeping worker would have failed the birth by now.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(settled).toBe(false);
		await hold.release();
		const result = await born;
		expect(result).toMatchObject({ ok: true });
		expect(otherMs).toBeLessThan(500);
		await journal.close();
		await other.close();
	}, 20_000);
});

describe("rule C1: an idle connection's close failure surfaces at store close", () => {
	test("inline and through the worker, the store's close rejects with the native close failure", async () => {
		const root = await directory("c1");
		const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
		const remote = await openDurableJournalStore<Store>({ primaryFilename: join(root, "remote.sqlite") });
		for (const store of [inline, remote]) {
			must(await store.installGenesis(material.install));
			// A clean release keeps the reservation's private connection idle (row 121); close must close it.
			await (await store.acquireNativeReadReservation(selector)).release();
		}
		const original = DatabaseSync.prototype.close;
		DatabaseSync.prototype.close = function (this: DatabaseSync): void {
			DatabaseSync.prototype.close = original;
			throw new Error("controlled native close failure");
		};
		try {
			await expect(inline.close()).rejects.toThrow("controlled native close failure");
		} finally {
			DatabaseSync.prototype.close = original;
		}
		await armDurableHostFault("close", "closeFails");
		const closing = remote.close();
		expect(remote.close()).toBe(closing); // one stable close promise
		await expect(closing).rejects.toThrow("controlled native close failure");
	});
});

describe("worker death resolves by operation identity", () => {
	for (const point of ["before", "mid", "afterCommit", "terminate"] as const) {
		test(`killed ${point === "terminate" ? "by terminate during a slow commit" : point}: the acked move survives, the unknown move lands exactly once`, async () => {
			const root = await directory(`death-${point}`);
			const journal = await roomJournal(root, "room", "create");
			must(await journal.installGenesis(material.install));
			// Move A is acknowledged before the death: it must survive.
			expect(await journal.appendAccepted(append(0))).toMatchObject({ ok: true, idempotent: false });
			// Move B's outcome is unknown to the JS thread when the worker dies.
			let unknown: Promise<unknown>;
			if (point === "terminate") {
				await armDurableHostFault("appendAccepted", "slowCommit", 2000);
				unknown = journal.appendAccepted(append(1));
				setTimeout(() => void terminateDurableHost(), 100);
			} else {
				await armDurableHostFault("appendAccepted", point);
				unknown = journal.appendAccepted(append(1));
			}
			await expect(unknown).rejects.toBeInstanceOf(DurableHostUnknownOutcomeError);
			// The dead worker's stores are poisoned: no later call pretends to know.
			await expect(journal.readRetirementImage(selector)).rejects.toBeInstanceOf(DurableHostUnknownOutcomeError);
			// A close on a dead worker's store has an unknown outcome too (model: closeDiesWithWorkerRejectsTest).
			await expect(journal.close()).rejects.toBeInstanceOf(DurableHostUnknownOutcomeError);
			// Recovery by identity: reopen (a new worker) and re-append B. It lands exactly once: fresh if the
			// commit never happened, idempotent if it did.
			const reopened = await roomJournal(root, "room", "reopen");
			const again = await reopened.appendAccepted(append(1));
			expect(again).toMatchObject({ ok: true, idempotent: point === "afterCommit", journalSequence: 1 });
			expect(await reopened.appendAccepted(append(1))).toMatchObject({
				ok: true,
				idempotent: true,
				journalSequence: 1,
			});
			expect(await reopened.appendAccepted(append(0))).toMatchObject({
				ok: true,
				idempotent: true,
				journalSequence: 0,
			});
			const image = must(await reopened.readRetirementImage(selector));
			expect(image.image.rowCount).toBe(2);
			expect(committedRows(journalFile(root, "room"))).toBe(2);
			await reopened.close();
		});
	}
});

describe("the worker is the package's built entry, never a file beside the source", () => {
	test("a stale compiled worker.js beside worker.ts is never loaded", async () => {
		const source = join(dirname(fileURLToPath(import.meta.url)), "../src/internal/durable-host");
		const stale = join(source, "worker.js");
		await writeFile(stale, 'throw new Error("STALE_WORKER_LOADED");\n', { flag: "wx" });
		try {
			await terminateDurableHost(); // the next open spawns a new worker
			const root = await directory("stale");
			const journal = await roomJournal(root, "room", "create");
			must(await journal.installGenesis(material.install));
			expect(await journal.appendAccepted(append(0))).toMatchObject({ ok: true });
			const { workerUrl } = await durableHostStatistics();
			expect(workerUrl).toMatch(/\/packages\/storage-node\/dist\/src\/internal\/durable-host\/worker\.js$/u);
			expect(fileURLToPath(workerUrl)).not.toBe(stale);
			const resolved = createRequire(join(source, "host.ts")).resolve("@ts-drp/storage-node/durable-worker");
			expect(resolved).toMatch(/\/dist\/src\/internal\/durable-host\/worker\.js$/u);
			await journal.close();
		} finally {
			await unlink(stale);
		}
	});
});

describe("synchronous members answer as the store's own", () => {
	async function pair(label: string, rows: number): Promise<readonly [Store, Store]> {
		const root = await directory(label);
		const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
		const remote = await openDurableJournalStore<Store>({ primaryFilename: join(root, "remote.sqlite") });
		for (const store of [inline, remote]) {
			must(await store.installGenesis(material.install));
			for (const later of epochs.slice(1)) must(await store.installEpochAnchor(later.install));
			for (let sequence = 0; sequence < rows; sequence++)
				must((await store.appendAccepted(append(sequence, sequence, epochs[1].scope))) as never);
		}
		return [inline, remote];
	}
	const preparation = {
		throughEpoch: 1,
		protectedScopes: [epochs[1].scope],
		decisionDigest: "e".repeat(64),
		sourceProofDigest: "f".repeat(64),
	};

	test("a control read's exact rows: same rows, same receiver check, refused once a change is attempted", async () => {
		const [inline, remote] = await pair("rows", 3);
		for (const store of [inline, remote]) {
			const read = must(await store.acquireRetirementControl(selector));
			const detached = read.readExactCanonicalRows;
			expect(() => detached()).toThrow("malformed-input");
			const rows = read.readExactCanonicalRows();
			expect(Object.isFrozen(rows)).toBe(true);
			expect(rows.length).toBe(epochs.length + 3);
			(store === inline ? inlineRows : remoteRows).push(rows.map((bytes) => Buffer.from(bytes).toString("hex")));
			const settled = await read.prepareFence({} as never);
			expect(settled).toEqual({ ok: false, kind: "malformed-input" });
			// A refused transition is not a native attempt: the rows stay readable (after the reply, remotely).
			expect(read.readExactCanonicalRows().length).toBe(epochs.length + 3);
			const changing = read.prepareFence(preparation);
			expect(() => read.readExactCanonicalRows()).toThrow("retirement-released"); // synchronously, both
			expect(await changing).toMatchObject({ ok: true });
			expect(() => read.readExactCanonicalRows()).toThrow("retirement-released");
			await read.release();
		}
		expect(remoteRows).toEqual(inlineRows);
	});
	const inlineRows: string[][] = [],
		remoteRows: string[][] = [];

	test("the probe capture: once, for the exact delivered observation under a held lease, never for a changed one", async () => {
		const [inline, remote] = await pair("probe", 2);
		for (const store of [inline, remote]) {
			const read = store.readRetirementImage;
			expect(Object.isFrozen(read)).toBe(true);
			const method = Object.getOwnPropertyDescriptor(read, "captureCurrentProbe");
			expect(method !== undefined && "value" in method && typeof method.value === "function").toBe(true);
			const unheld = must(await read(selector));
			expect(read.captureCurrentProbe?.call(read, unheld)).toBeUndefined();
			const lease = await store.acquireNativeReadReservation(selector);
			const held = must(await read(selector));
			expect(read.captureCurrentProbe?.call(undefined as never, held)).toBeUndefined();
			const probe = read.captureCurrentProbe?.call(read, held);
			expect(probe).toBeDefined();
			expect(read.captureCurrentProbe?.call(read, held)).toBeUndefined();
			expect(await required(probe).checkCurrent()).toEqual({ ok: true, value: null });
			const tampered = must(await read(selector));
			tampered.canonicalRows[0][0] ^= 1;
			expect(read.captureCurrentProbe?.call(read, tampered)).toBeUndefined();
			const release = lease.release();
			expect(await required(probe).checkCurrent()).toEqual({ ok: false, kind: "retirement-released" });
			await release;
			await store.close();
		}
	});
});

describe("the worker store answers exactly as the inline store (differential)", () => {
	type Operation =
		| Readonly<{ kind: "append"; sequence: number; digest: number; author: "creator" | "peer" }>
		| Readonly<{ kind: "malformed"; field: "vertexDigest" | "authorSequence" | "getter" }>
		| Readonly<{ kind: "image" }>;
	const operation: fc.Arbitrary<Operation> = fc.oneof(
		{
			weight: 6,
			arbitrary: fc.record({
				kind: fc.constant("append" as const),
				sequence: fc.integer({ min: 0, max: 5 }),
				digest: fc.integer({ min: 0, max: 7 }),
				author: fc.constantFrom("creator" as const, "peer" as const),
			}),
		},
		{
			weight: 1,
			arbitrary: fc.record({
				kind: fc.constant("malformed" as const),
				field: fc.constantFrom("vertexDigest" as const, "authorSequence" as const, "getter" as const),
			}),
		},
		{ weight: 1, arbitrary: fc.constant({ kind: "image" as const }) }
	);
	let getterRuns = 0;
	const input = (op: Operation): unknown => {
		if (op.kind === "append") return { ...append(op.sequence, op.digest), author: op.author };
		if (op.kind === "malformed" && op.field === "getter")
			return Object.defineProperty({ ...append(0) }, "vertexDigest", {
				enumerable: true,
				get: () => {
					getterRuns++;
					return "0".repeat(64);
				},
			});
		return {
			...append(0),
			[op.kind === "malformed" ? op.field : "x"]:
				op.kind === "malformed" && op.field === "vertexDigest" ? "not-a-digest" : -1,
		};
	};

	test("random appends, duplicates, conflicts and malformed inputs", async () => {
		await fc.assert(
			fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 12 }), async (operations) => {
				const root = await directory("differential");
				const inline = createNodeDurableLiveJournalStore({ primaryFilename: join(root, "inline.sqlite") }) as Store;
				const remote = await openDurableJournalStore<Store>({ primaryFilename: join(root, "remote.sqlite") });
				try {
					expect(await remote.installGenesis(material.install)).toEqual(await inline.installGenesis(material.install));
					for (const op of operations) {
						if (op.kind === "image") {
							expect(await remote.readRetirementImage(selector)).toEqual(await inline.readRetirementImage(selector));
							continue;
						}
						const expected = await inline.appendAccepted(input(op) as never);
						const actual = await remote.appendAccepted(input(op) as never);
						expect(actual).toEqual(expected);
					}
					expect(await remote.readRetirementImage(selector)).toEqual(await inline.readRetirementImage(selector));
					expect(getterRuns).toBe(0); // neither path ran the caller's getter
				} finally {
					await inline.close();
					await remote.close();
				}
			}),
			{ numRuns: 25 }
		);
	});
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected fixture value is missing");
	return value;
}
