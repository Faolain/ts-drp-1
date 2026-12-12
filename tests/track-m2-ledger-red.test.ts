import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	closeFixtures,
	dumpDatabase,
	installEnvironment,
	lullFixture,
	type LullFixture,
	type OpenedRoom,
	required,
	rollover,
	transition,
} from "./fixtures/track-m/room-retention-fixture.js";
import { type Dump, flipped, foreignWrite, type Row, rowId, stable } from "./fixtures/track-m/room-retention-probe.js";
import type * as RetentionLedger from "../packages/node/src/internal/room-retention-ledger.js";

// Track M2, slice 14b stage 2 RED: the verified-fact ledger on the browser room database
// host with retention (fake-indexeddb: mechanism evidence; the native engines are 14f).
//
// The ledger holds only facts verified on arrival or at open, keyed by the exact bytes they
// were verified from, for one live session. Its observable surface:
// - `room-retention-pass` names where its decision's facts came from: `acquisition` is
//   "cold" (stage 1, the complete cold acquisition, which is the open verification) or
//   "ledger" (stage 2: ledger facts plus the boundary's fresh census and delta).
// - `room-retention-ledger` reports each record, decline and drop, with the ledger's
//   identity (`ledger.id`, and `ledger.generation`, the number of genuine handoffs it was
//   forked across) and the facts it holds (`facts.epochs`, `facts.bytes`).
// - `__roomRetentionLedgerMode`: "apply" (default on an opted-in host), "shadow" (stage 1
//   decides; the ledger planner plans beside it on the same pre-state and every boundary
//   reports `room-retention-ledger-shadow` with `equal`), or "off".
// - `__roomRetentionLedgerLimits`: lowered `maxEpochs`, `maxBytes`, `maxProofBytes`.

// The ledger's own facts, observed (never altered): every ledger the session creates or forks
// reports the facts each record evicts under its window (`epoch < boundaryEpoch - maxEpochs`,
// the window as specified), and every fact a stage-2 boundary trusts (a hit on a recorded
// epoch's `excluded` or `cuts` key, the only way a ledger fact replaces a fresh verification),
// each in the order it happened (`at`).
interface LedgerFact {
	readonly at: number;
	readonly ledger: number;
	readonly record: number;
	readonly epoch: number;
	readonly kind: "excluded" | "cuts";
	readonly key: string;
}
const ledgerFacts = vi.hoisted(() => {
	let clock = 0;
	const log = {
		records: [] as { ledger: number; boundaryEpoch: number; excluded: readonly string[]; maxEpochs: number }[],
		evicted: [] as LedgerFact[],
		trusted: [] as LedgerFact[],
	};
	type Facts = Readonly<{
		trusts: ReadonlyMap<string, object>;
		excluded: ReadonlySet<string>;
		cuts: ReadonlySet<string>;
		bytes: number;
	}>;
	type Record = Readonly<{ boundaryEpoch: number; excluded: readonly string[]; epochs: ReadonlyMap<number, Facts> }>;
	type Ledger = Readonly<{
		id: number;
		current(): Record | undefined;
		record(next: Record, bounds: Readonly<{ maxEpochs: number }>): unknown;
		fork(): Ledger;
	}>;
	const observedSet = (
		source: ReadonlySet<string>,
		fact: (key: string) => Omit<LedgerFact, "at">
	): ReadonlySet<string> => {
		const view = new Set(source);
		view.has = (key: string): boolean => {
			const hit = Set.prototype.has.call(source, key);
			if (hit) log.trusted.push({ ...fact(key), at: clock++ });
			return hit;
		};
		return view;
	};
	const observedRecord = (ledger: number, record: Record): Record =>
		Object.freeze({
			...record,
			epochs: new Map(
				[...record.epochs].map(([epoch, facts]) => [
					epoch,
					Object.freeze({
						...facts,
						excluded: observedSet(facts.excluded, (key) => ({
							ledger,
							record: record.boundaryEpoch,
							epoch,
							kind: "excluded",
							key,
						})),
						cuts: observedSet(facts.cuts, (key) => ({
							ledger,
							record: record.boundaryEpoch,
							epoch,
							kind: "cuts",
							key,
						})),
					}),
				])
			),
		});
	// The ledger is frozen, so a Proxy could not replace its methods (a get trap must return a
	// frozen data property's own value); this delegates to it instead.
	const observed = (target: Ledger): Ledger =>
		Object.freeze({
			id: target.id,
			get generation(): number {
				return (target as unknown as { generation: number }).generation;
			},
			get released(): boolean {
				return (target as unknown as { released: boolean }).released;
			},
			current: (): Record | undefined => {
				const record = target.current();
				return record === undefined ? undefined : observedRecord(target.id, record);
			},
			record: (next: Record, bounds: Readonly<{ maxEpochs: number }>): unknown => {
				const floor = next.boundaryEpoch - Math.max(0, bounds.maxEpochs);
				log.records.push({
					ledger: target.id,
					boundaryEpoch: next.boundaryEpoch,
					excluded: next.excluded,
					maxEpochs: bounds.maxEpochs,
				});
				for (const [epoch, facts] of next.epochs)
					if (epoch < floor)
						for (const kind of ["excluded", "cuts"] as const)
							for (const key of facts[kind])
								log.evicted.push({
									at: clock++,
									ledger: target.id,
									record: next.boundaryEpoch,
									epoch,
									kind,
									key,
								});
				return target.record(next, bounds);
			},
			drop: (): void => (target as unknown as { drop(): void }).drop(),
			fork: (): Ledger => observed(target.fork()),
			release: (): void => (target as unknown as { release(): void }).release(),
			size: (): unknown => (target as unknown as { size(): unknown }).size(),
		});
	return { log, observed };
});
vi.mock("../packages/node/src/internal/room-retention-ledger.js", async (importOriginal) => {
	const actual = await importOriginal<typeof RetentionLedger>();
	return {
		...actual,
		createRoomRetentionLedger: (): never => ledgerFacts.observed(actual.createRoomRetentionLedger() as never) as never,
	};
});

type Event = Readonly<Record<string, unknown>>;
const events: Event[] = [];
let restore: (() => void) | undefined;
beforeEach(() => {
	events.length = 0;
	ledgerFacts.log.records.length = 0;
	ledgerFacts.log.evicted.length = 0;
	ledgerFacts.log.trusted.length = 0;
	restore = installEnvironment((event) => {
		if (String(event.kind ?? "").startsWith("room-retention")) events.push(event);
	});
});
afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__roomRetentionLedgerMode");
	Reflect.deleteProperty(globalThis, "__roomRetentionLedgerLimits");
	restore?.();
	expect(await closeFixtures()).toEqual([]);
});

const STEADY = 5;
type Room = Readonly<{ fixture: LullFixture; creator: OpenedRoom; recipient: OpenedRoom }>;

async function room(seed: string, retention = true): Promise<Room> {
	const fixture = await lullFixture({ retention, creatorLull: true, seed });
	const creator = await fixture.open("creator", fixture.creator);
	const recipient = await fixture.open("observer", fixture.observer, { receiveOnly: true });
	return { fixture, creator, recipient };
}

/** The events of one call, with the index they started at. */
async function observe<T>(run: () => Promise<T>): Promise<Readonly<{ result: T | unknown; events: Event[] }>> {
	const first = events.length;
	let result: T | unknown;
	try {
		result = await run();
	} catch (error) {
		result = error;
	}
	return { result, events: events.slice(first) };
}
const passOf = (list: readonly Event[]): Event | undefined =>
	list.find((event) => event.kind === "room-retention-pass");
const ledgerOf = (list: readonly Event[]): Event[] => list.filter((event) => event.kind === "room-retention-ledger");

/** Owned rows removed between two dumps (a deletion by any owner). */
function removed(before: Dump, after: Dump): string[] {
	const right = new Set<string>();
	for (const [store, entries] of Object.entries(after)) for (const [key] of entries) right.add(rowId(store, key));
	const out: string[] = [];
	for (const [store, entries] of Object.entries(before))
		for (const [key] of entries) {
			const id = rowId(store, key);
			if (
				/^(ahe:|journal:|snapshot:|issuance:|sealEvidence |signerState |voteSlots |voteOutbox )/.test(id) &&
				!right.has(id)
			)
				out.push(id);
		}
	return out;
}

/** Steady turnover on the retention path, then one more rollover (the ledger is seeded). */
async function seeded(seed: string): Promise<Room> {
	const opened = await room(seed);
	for (let epoch = 0; epoch < STEADY; epoch++) await rollover(opened.fixture, opened.creator, opened.recipient, epoch);
	expect(
		events.some(
			(event) =>
				event.kind === "room-retention-ledger" && event.action === "recorded" && event.source === "open-verification"
		)
	).toBe(true);
	return opened;
}

/** One lull of one role, observed. */
const lull = (opened: OpenedRoom): ReturnType<typeof observe> => observe(() => opened.room.maintainRecoveryPool());

describe("Track M2 RED: the ledger decides in session", () => {
	it("after the open verification seeds the ledger, later lulls decide from the ledger without a cold acquisition", async () => {
		const opened = await seeded("track-m2-red-1");
		for (let epoch = STEADY; epoch < STEADY + 3; epoch++) {
			await transition(opened.fixture, opened.creator, opened.recipient, epoch);
			for (const who of [opened.creator, opened.recipient]) {
				const seen = await lull(who);
				expect(seen.result).toMatchObject({ kind: "maintained" });
				const pass = required(passOf(seen.events));
				expect(pass).toMatchObject({ outcome: "applied", acquisition: "ledger" });
				expect(ledgerOf(seen.events).some((event) => event.action === "recorded" && event.source === "boundary")).toBe(
					true
				);
			}
		}
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);

	it("the ledger planner's decision equals stage 1's on the same pre-state at every boundary (shadow, 16 epochs)", async () => {
		Reflect.set(globalThis, "__roomRetentionLedgerMode", "shadow");
		const opened = await room("track-m2-red-2");
		for (let epoch = 0; epoch < 16; epoch++) await rollover(opened.fixture, opened.creator, opened.recipient, epoch);
		const shadows = events.filter((event) => event.kind === "room-retention-ledger-shadow");
		// Each role's boundaries after its first applied (seeding) boundary are compared.
		expect(shadows.length).toBeGreaterThanOrEqual(2 * 10);
		for (const shadow of shadows) expect(shadow, stable(shadow)).toMatchObject({ equal: true });
		// Stage 1 decided every boundary in shadow mode.
		expect(events.filter((event) => event.kind === "room-retention-pass" && event.acquisition === "ledger")).toEqual(
			[]
		);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 1_800_000);
});

describe("Track M2 RED: durable bytes are untrusted after a fact was ledgered", () => {
	it("a ledgered survivor (a protected snapshot scope's chunk) poisoned after recording: no deletion, the ledger is dropped", async () => {
		const opened = await seeded("track-m2-red-3");
		await transition(opened.fixture, opened.creator, opened.recipient, STEADY);
		const database = opened.fixture.host.database("creator");
		const before = await dumpDatabase(database);
		// The protected survivor recorded at the previous boundary: snapshot scope STEADY - 1.
		const chunk = required((before["snapshot:chunks"] ?? []).find(([key]) => (key as unknown[])[1] === STEADY - 1));
		const poison: Row = { store: "snapshot:chunks", key: chunk[0], value: flipped(chunk[1]) };
		await foreignWrite(database, [poison]).committed;
		const seen = await lull(opened.creator);
		const after = await dumpDatabase(database);
		expect(removed(before, after)).toEqual([]);
		expect(
			seen.events.filter(
				(event) => event.kind === "room-retention-pass" && event.acquisition === "ledger" && event.outcome === "applied"
			)
		).toEqual([]);
		expect(ledgerOf(seen.events).some((event) => event.action === "dropped")).toBe(true);
		// Stage 1 then refuses the poison and the plane fails closed (as with the ledger off):
		// even with the bytes restored, the session never decides from the dropped ledger.
		await foreignWrite(database, [{ store: "snapshot:chunks", key: chunk[0], value: chunk[1] }]).committed;
		const retry = await lull(opened.creator);
		expect(
			retry.events.filter((event) => event.kind === "room-retention-pass" && event.acquisition === "ledger")
		).toEqual([]);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);

	it("a ledgered fact whose stored bytes no longer hash to its key (an AHE closure blob) is never used", async () => {
		const opened = await seeded("track-m2-red-5");
		await transition(opened.fixture, opened.creator, opened.recipient, STEADY);
		const database = opened.fixture.host.database("creator");
		const before = await dumpDatabase(database);
		// A blob of a generation the ledger verified at an earlier boundary (the oldest present).
		const blobs = before["ahe:blobs"] ?? [];
		const target = required(blobs[0]);
		await foreignWrite(database, [{ store: "ahe:blobs", key: target[0], value: flipped(target[1]) }]).committed;
		const seen = await lull(opened.creator);
		const after = await dumpDatabase(database);
		expect(removed(before, after)).toEqual([]);
		expect(
			seen.events.filter(
				(event) => event.kind === "room-retention-pass" && event.acquisition === "ledger" && event.outcome === "applied"
			)
		).toEqual([]);
		expect(ledgerOf(seen.events).some((event) => event.action === "dropped" || event.action === "declined")).toBe(true);
		await foreignWrite(database, [{ store: "ahe:blobs", key: target[0], value: target[1] }]).committed;
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);

	it("a store rolled back after recording (retired AHE rows reinserted): the ledger never decides over it", async () => {
		const opened = await seeded("track-m2-red-4");
		const database = opened.fixture.host.database("creator");
		await transition(opened.fixture, opened.creator, opened.recipient, STEADY);
		const pre = await dumpDatabase(database);
		await lull(opened.creator);
		await lull(opened.recipient);
		const post = await dumpDatabase(database);
		// The AHE rows the last creator decision retired, as they were before it.
		const retired: Row[] = [];
		for (const store of ["ahe:generations", "ahe:promotions", "ahe:blobs"]) {
			const kept = new Set((post[store] ?? []).map(([key]) => stable(key)));
			for (const [key, value] of pre[store] ?? []) if (!kept.has(stable(key))) retired.push({ store, key, value });
		}
		expect(retired.length).toBeGreaterThan(0);
		await transition(opened.fixture, opened.creator, opened.recipient, STEADY + 1);
		await foreignWrite(database, retired).committed;
		const seen = await lull(opened.creator);
		expect(
			seen.events.filter((event) => event.kind === "room-retention-pass" && event.acquisition === "ledger")
		).toEqual([]);
		expect(ledgerOf(seen.events).some((event) => event.action === "declined" || event.action === "dropped")).toBe(true);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);
});

describe("Track M2 RED: the ledger's lifetime is one live session", () => {
	it("after a close and reopen the first decision is an open verification; no fact predates the open", async () => {
		const opened = await seeded("track-m2-red-6");
		await transition(opened.fixture, opened.creator, opened.recipient, STEADY);
		await lull(opened.creator);
		await lull(opened.recipient);
		const before = ledgerOf(events).map((event) => (event.ledger as { id: number }).id);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
		const reopened = events.length;
		const creator = await opened.fixture.open("creator", opened.fixture.creator, { reopen: true });
		const recipient = await opened.fixture.open("observer", opened.fixture.observer, {
			reopen: true,
			receiveOnly: true,
		});
		await transition(opened.fixture, creator, recipient, STEADY + 1);
		await lull(creator);
		// The first pass after the reopen (the seal's own maintenance runs it when the reopened
		// session has not maintained its epoch yet) is the open verification.
		const first = { events: events.slice(reopened) };
		expect(passOf(first.events)).toMatchObject({ acquisition: "cold" });
		const recorded = ledgerOf(first.events).filter((event) => event.action === "recorded");
		expect(recorded.length).toBeGreaterThan(0);
		expect(recorded[0]).toMatchObject({ source: "open-verification", ledger: { generation: 0 } });
		for (const event of recorded) expect(before).not.toContain((event.ledger as { id: number }).id);
		await transition(opened.fixture, creator, recipient, STEADY + 2);
		const second = await lull(creator);
		expect(passOf(second.events)).toMatchObject({ acquisition: "ledger" });
		await opened.fixture.stop(recipient);
		await opened.fixture.stop(creator);
	}, 900_000);

	it("the ledger crosses only genuine handoffs: one ledger per session, its generation grows by one per handoff", async () => {
		const opened = await seeded("track-m2-red-7");
		for (let epoch = STEADY; epoch < STEADY + 2; epoch++)
			await rollover(opened.fixture, opened.creator, opened.recipient, epoch);
		const recorded = ledgerOf(events).filter((event) => event.action === "recorded");
		const byLedger = new Map<number, number[]>();
		for (const event of recorded) {
			const ledger = event.ledger as { id: number; generation: number };
			byLedger.set(ledger.id, [...(byLedger.get(ledger.id) ?? []), ledger.generation]);
		}
		// One ledger per room session (creator and recipient), each forked once per epoch.
		expect(byLedger.size).toBe(2);
		for (const generations of byLedger.values()) {
			expect(generations.length).toBeGreaterThan(2);
			for (let index = 1; index < generations.length; index++)
				expect(required(generations[index])).toBe(required(generations[index - 1]) + 1);
		}
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);
});

describe("Track M2 RED: bounds and charges (14e)", () => {
	it("an over-budget ledger decision refuses before its first plan, and the boundary runs stage 1", async () => {
		const opened = await seeded("track-m2-red-8a");
		Reflect.set(globalThis, "__roomRetentionLedgerLimits", { maxProofBytes: 64 });
		await transition(opened.fixture, opened.creator, opened.recipient, STEADY);
		const seen = await lull(opened.creator);
		expect(
			ledgerOf(seen.events).some((event) => event.action === "declined" && String(event.reason).includes("budget"))
		).toBe(true);
		expect(passOf(seen.events)).toMatchObject({ acquisition: "cold" });
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);

	it("a ledger over its byte cap is dropped, never trusted partially; the next boundary verifies cold", async () => {
		Reflect.set(globalThis, "__roomRetentionLedgerLimits", { maxBytes: 64 });
		const opened = await room("track-m2-red-8b");
		for (let epoch = 0; epoch < STEADY + 2; epoch++)
			await rollover(opened.fixture, opened.creator, opened.recipient, epoch);
		expect(events.filter((event) => event.kind === "room-retention-pass" && event.acquisition === "ledger")).toEqual(
			[]
		);
		expect(
			ledgerOf(events).some((event) => event.action === "dropped" && String(event.reason).includes("capacity"))
		).toBe(true);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);

	it("a fact evicted under the ledger's window is never trusted: the boundary falls back to a cold verified read", async () => {
		Reflect.set(globalThis, "__roomRetentionLedgerLimits", { maxEpochs: 1 });
		const opened = await room("track-m2-red-9");
		for (let epoch = 0; epoch < STEADY + 2; epoch++)
			await rollover(opened.fixture, opened.creator, opened.recipient, epoch);
		const { records, evicted, trusted } = ledgerFacts.log;
		const factId = (fact: LedgerFact): string => JSON.stringify([fact.ledger, fact.epoch, fact.kind, fact.key]);
		// A trusted fact that its ledger's window had already evicted before the trust.
		const trustedAfterEviction = (fact: LedgerFact): boolean =>
			evicted.some((gone) => factId(gone) === factId(fact) && gone.at < fact.at);
		// Each ledger's boundaries in order, one per (ledger, epoch): a boundary that declined the
		// ledger (the cold verified read then decides and records) reports `declined:<reason>`; one
		// decided from the ledger reports only `recorded:boundary`; the first, `recorded:open-verification`.
		const boundaries: { ledger: number; role: string; epoch: number; decision: string }[] = [];
		for (const event of ledgerOf(events)) {
			if (event.action !== "recorded" && event.action !== "declined") continue;
			const ledger = (event.ledger as { id: number }).id,
				epoch = Number(event.epoch);
			const decision =
				event.action === "declined" ? `declined:${String(event.reason)}` : `recorded:${String(event.source)}`;
			const known = boundaries.find((boundary) => boundary.ledger === ledger && boundary.epoch === epoch);
			if (known === undefined) boundaries.push({ ledger, role: String(event.role), epoch, decision });
			else if (event.action === "declined") known.decision = decision;
		}
		// A boundary "meets an evicted fact" when the record it reads (the last one its ledger
		// recorded before it) evicted a generation fact that record still names as excluded: the
		// boundary can authenticate that generation only freshly, never from the ledger.
		const meets = (boundary: (typeof boundaries)[number]): boolean => {
			const prior = records
				.filter((record) => record.ledger === boundary.ledger && record.boundaryEpoch < boundary.epoch)
				.at(-1);
			return (
				prior !== undefined &&
				evicted.some(
					(fact) =>
						fact.ledger === prior.ledger &&
						fact.record === prior.boundaryEpoch &&
						fact.kind === "excluded" &&
						prior.excluded.includes(fact.key)
				)
			);
		};
		process.stdout.write(
			`TRACK_M2_LEDGER_WINDOW ${JSON.stringify({
				records: records.map((record) => [
					record.ledger,
					record.boundaryEpoch,
					record.excluded.length,
					record.maxEpochs,
				]),
				evicted: evicted.map((fact) => [fact.ledger, fact.record, fact.epoch, fact.kind]),
				trusted: trusted.map((fact) => [fact.ledger, fact.record, fact.epoch, fact.kind, trustedAfterEviction(fact)]),
				boundaries: boundaries.map((boundary) => [boundary.role, boundary.epoch, boundary.decision, meets(boundary)]),
			})}\n`
		);
		// Every record ran under the lowered window.
		expect(records.length).toBeGreaterThan(2);
		expect(records.every((record) => record.maxEpochs === 1)).toBe(true);
		// Not vacuous: the window evicts generation facts the record still names as excluded.
		expect(boundaries.some(meets)).toBe(true);
		// No ledger boundary trusts an evicted fact: each trusted fact is checked against the facts
		// the window evicted before it was trusted, not against the absence of a ledger pass.
		expect(trusted.filter(trustedAfterEviction)).toEqual([]);
		// Every boundary that meets an evicted fact declines it as "missing" (the cold verified read
		// decides), and so does every later boundary of that ledger.
		for (const ledger of new Set(boundaries.map((boundary) => boundary.ledger))) {
			const chain = boundaries.filter((boundary) => boundary.ledger === ledger);
			const first = chain.findIndex(meets);
			for (const boundary of first < 0 ? [] : chain.slice(first))
				expect(boundary.decision, `${boundary.role} boundary at epoch ${boundary.epoch}`).toBe("declined:missing");
		}
		expect(
			events.filter((event) => event.kind === "room-retention-pass" && event.outcome === "applied").length
		).toBeGreaterThan(2);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);
});

describe("Track M2 RED: other hosts are unchanged", () => {
	it("a room host without retention creates no ledger", async () => {
		const opened = await room("track-m2-red-10", false);
		for (let epoch = 0; epoch < STEADY; epoch++)
			await rollover(opened.fixture, opened.creator, opened.recipient, epoch);
		expect(ledgerOf(events)).toEqual([]);
		expect(events.filter((event) => event.kind === "room-retention-ledger-shadow")).toEqual([]);
		await opened.fixture.stop(opened.recipient);
		await opened.fixture.stop(opened.creator);
	}, 900_000);
});
