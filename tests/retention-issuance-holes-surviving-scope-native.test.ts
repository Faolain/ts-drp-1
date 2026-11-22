import { decodeCanonical } from "@ts-drp/canonical";
import { afterEach, beforeEach, expect, it } from "vitest";

import { creatorCurrency } from "./fixtures/creator-currency.js";
import {
	closeFixtures,
	dumpDatabase,
	installEnvironment,
	required,
} from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, settlementRoom, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";

// Track 47 (ii), issuance holes: a journal scope at or below the issuance floor that survives a
// retention decision keeps its records as holes in that decision.
//
// A record at or below the floor is a hole while the journal the decision leaves still holds an
// accepted entry of its scope (closedIssuanceProtectedRecordsForRetirement, `physicalScopes`).
// Replay protection does not cover such a scope once the floor has passed it, so only the
// journal rule holds those records.
//
// The history is a genuine product one, on Track N's settlement room (creator plus one Writer
// recipient, both issuing). The Writer's last move of epoch LOST never reaches the creator, after
// its earlier moves of that epoch did. The Writer then issues nothing more. It is offline for the
// next two installs and skip-installs at the third. From then on the Writer's journal keeps
// scope LOST as a retained prefix (its own row there is not settled by the creator). The floor
// passes LOST, and the records of epoch LOST stay holes on the existing path at every later lull.
//
// At every lull on both peers the retention decisions are planned beside the existing path's
// first pass, from the same acquisition (plan-only probe). What must hold at every planned lull:
// - the decisions delete only rows the existing path deletes in that lull;
// - their holes are the existing path's holes after the whole lull (as a set);
// - they hold no hole that the existing first pass did not select.
// Non-vacuity: some Writer decision with a floor past LOST holds the lost row as a hole while the
// Writer's journal still holds an accepted entry of epoch LOST. Mechanism evidence only
// (fake-indexeddb).

type Dump = Record<string, [unknown, unknown][]>;
type Event = Readonly<Record<string, unknown>>;
const stable = (value: unknown): string =>
	JSON.stringify(value, (_key, item: unknown) =>
		item instanceof Uint8Array ? { $b: Buffer.from(item).toString("hex") } : (item as unknown)
	);
const rowId = (store: string, key: unknown): string => `${store} ${stable(key)}`;
function index(dump: Dump): Map<string, string> {
	const out = new Map<string, string>();
	for (const [store, entries] of Object.entries(dump))
		for (const [key, value] of entries) out.set(rowId(store, key), stable(value));
	return out;
}
const OWNED = /^(ahe:|journal:|snapshot:|issuance:|(sealEvidence|signerState|voteSlots|voteOutbox) )/;

interface Selection {
	readonly snapshot: { readonly retire: readonly { readonly scope: Record<string, unknown> }[] };
	readonly signing: { readonly summaries: readonly { readonly store: string; readonly key: unknown }[] };
	readonly ahe: {
		readonly units: readonly {
			readonly reclamation: { readonly lineageFloor: { readonly deleteGenerationIds: readonly string[] } };
		}[];
	};
	readonly issuance: { readonly protectedRecords: readonly unknown[] };
}
interface PlannedSection {
	readonly delete: readonly { readonly store: string; readonly key: unknown }[];
}

/** The rows the retention decisions name, as physical row ids of the pre-state dump. */
function predicted(event: Event, pre: Dump): Set<string> {
	const out = new Set<string>();
	const planned = event.planned as { owners: Record<string, PlannedSection | undefined> } | undefined;
	for (const [owner, section] of Object.entries(planned?.owners ?? {}))
		for (const row of section?.delete ?? []) {
			const physical = pre[`${owner}:${row.store}`] !== undefined ? `${owner}:${row.store}` : row.store;
			out.add(rowId(physical, row.key));
		}
	for (const selection of event.selections as readonly Selection[]) {
		for (const { scope } of selection.snapshot.retire)
			for (const [key, value] of pre["snapshot:scopes"] ?? []) {
				const row = value as Record<string, unknown>;
				if (!["objectId", "epoch", "anchor", "manifestDigest"].every((field) => row[field] === scope[field])) continue;
				out.add(rowId("snapshot:scopes", key));
				const prefix = stable(key).slice(0, -1);
				for (const [chunk] of pre["snapshot:chunks"] ?? [])
					if (stable(chunk).startsWith(`${prefix},`)) out.add(rowId("snapshot:chunks", chunk));
			}
		for (const entry of selection.signing.summaries) out.add(rowId(entry.store, entry.key));
		const retired = new Set(selection.ahe.units.flatMap((unit) => unit.reclamation.lineageFloor.deleteGenerationIds));
		if (retired.size === 0) continue;
		for (const [key] of pre["ahe:generations"] ?? [])
			if (retired.has(String((key as unknown[])[1]))) out.add(rowId("ahe:generations", key));
		const promotions = (pre["ahe:promotions"] ?? []).map(([key]) => key as unknown[]);
		const kept = new Set(promotions.filter((key) => !retired.has(String(key[1]))).map((key) => String(key[2])));
		for (const key of promotions)
			if (retired.has(String(key[1]))) {
				out.add(rowId("ahe:promotions", key));
				if (!kept.has(String(key[2]))) out.add(rowId("ahe:blobs", key[2]));
			}
	}
	return out;
}

interface Hole {
	readonly author: string;
	readonly authorSequence: number;
	readonly digest: string;
}
const holeOf = (hole: Readonly<{ author: string; authorSequence: number; digest: unknown }>): Hole => ({
	author: hole.author,
	authorSequence: hole.authorSequence,
	digest: hole.digest instanceof Uint8Array ? Buffer.from(hole.digest).toString("hex") : String(hole.digest),
});

/** The issuance owner's completed control in a dump (the decoded native control). */
function issuanceControl(dump: Dump): { floorEpoch: number | null; throughEpoch: number | null; holes: Hole[] } {
	for (const [, value] of dump["issuance:retirementControls"] ?? []) {
		const record = (value as { record?: unknown }).record;
		const control = (record instanceof Uint8Array ? decodeCanonical(record) : record) as {
			completed?: {
				floorEpoch?: number;
				throughEpoch?: number;
				protectedRecords?: readonly { author: string; authorSequence: number; digest: unknown }[];
			} | null;
		};
		const completed = control?.completed ?? null;
		return {
			floorEpoch: completed?.floorEpoch ?? null,
			throughEpoch: completed?.throughEpoch ?? null,
			holes: (completed?.protectedRecords ?? []).map(holeOf),
		};
	}
	return { floorEpoch: null, throughEpoch: null, holes: [] };
}

/** The epochs of the accepted entries a journal holds. */
const journalEpochs = (dump: Dump): number[] =>
	[...new Set((dump["journal:acceptedEntries"] ?? []).map(([key]) => Number((key as unknown[])[1])))].sort(
		(a, b) => a - b
	);

const observed: Event[] = [];
let armed = false;
let restore: (() => void) | undefined;
beforeEach(() => {
	observed.length = 0;
	restore = installEnvironment((event) => {
		if (event.kind === "room-retention-plan-only" || event.kind === "closed-retirement-issuance-holes")
			observed.push(event);
	});
	// The existing path runs every pass; the retention path plans beside the FIRST pass of each
	// lull and writes nothing.
	Reflect.set(globalThis, "__roomRetentionMode", () => {
		if (!armed) return "off";
		armed = false;
		return "plan-only";
	});
});
afterEach(async () => {
	armed = false;
	restore?.();
	expect(await closeFixtures()).toEqual([]);
});

const EPOCHS = 12;
/** The epoch whose last Writer move never reaches the creator; the Writer is silent after it. */
const LOST = 4;
/** The Writer misses the installs at the end of these epochs and skip-installs after them. */
const OFFLINE = new Set([LOST, LOST + 1]);

interface LullReport {
	readonly who: "creator" | "writer";
	readonly epoch: number;
	readonly planned: boolean;
	readonly unsafe: readonly string[];
	readonly holes: "equal" | "differ" | "none";
	readonly invented: readonly string[];
	readonly plannedHoles: readonly number[];
	readonly firstHoles: readonly number[] | null;
	readonly finalHoles: readonly number[];
	readonly floorEpoch: number | null;
	readonly throughEpoch: number | null;
	readonly journalEpochs: readonly number[];
	readonly lostHeld: boolean;
}

const sequences = (holes: readonly Hole[]): number[] => holes.map((hole) => hole.authorSequence).sort((a, b) => a - b);

it("a journal scope at or below the floor that survives a decision keeps its records as holes", async () => {
	const fixture: SettlementRoom = await settlementRoom({ retention: true, name: "surviving-scope" });
	const peers = [await fixture.open(0), await fixture.open(1)] as const;
	const delivered: (number | null)[] = [null, null];
	const reports: LullReport[] = [];
	let lostRow: Readonly<{ author: string; authorSequence: number }> | undefined;
	const flush = async (from: number): Promise<void> => {
		const rows = await fixture.publishedAfter(from, delivered[from] ?? null);
		if (rows.length === 0) return;
		await required(peers[1 - from]).receive(rows, from);
		delivered[from] = required(rows.at(-1)).commit.authorSequence;
	};
	const lull = async (who: "creator" | "writer", epoch: number): Promise<void> => {
		const peer = peers[who === "creator" ? 0 : 1];
		const database = fixture.database(who === "creator" ? 0 : 1);
		const pre = await dumpDatabase(database);
		const before = observed.length;
		armed = true;
		await peer.room.maintainRecoveryPool();
		armed = false;
		const post = await dumpDatabase(database);
		const events = observed.slice(before);
		const probes = events.filter((event) => event.kind === "room-retention-plan-only");
		expect(probes.length, `${who} lull ${epoch}: at most one probe`).toBeLessThanOrEqual(1);
		const probe = probes[0];
		const control = issuanceControl(post);
		const epochs = journalEpochs(post);
		const base = {
			who,
			epoch,
			finalHoles: sequences(control.holes),
			floorEpoch: control.floorEpoch,
			throughEpoch: control.throughEpoch,
			journalEpochs: epochs,
		};
		if (probe === undefined) {
			reports.push({
				...base,
				planned: false,
				unsafe: [],
				holes: "none",
				invented: [],
				plannedHoles: [],
				firstHoles: null,
				lostHeld: false,
			});
			return;
		}
		expect(probe.refused, `${who} lull ${epoch}: the first decision plans`).toBeUndefined();
		const first = events
			.slice(events.indexOf(probe) + 1)
			.find((event) => event.kind === "closed-retirement-issuance-holes");
		const preRows = index(pre);
		const postRows = index(post);
		const deleted = new Set([...preRows.keys()].filter((id) => !postRows.has(id) && OWNED.test(id)));
		const named = predicted(probe, pre);
		const plannedHoles = ((probe.selections as readonly Selection[])[0]?.issuance.protectedRecords ?? []).map((hole) =>
			holeOf(hole as Hole)
		);
		const firstHoles =
			first === undefined ? null : ((first.holes ?? []) as readonly Hole[]).map((hole) => holeOf(hole));
		const planned = new Set(plannedHoles.map(stable));
		const held = new Set(control.holes.map(stable));
		const selectedFirst = new Set((firstHoles ?? []).map(stable));
		const equal = planned.size === held.size && [...planned].every((hole) => held.has(hole));
		reports.push({
			...base,
			planned: true,
			unsafe: [...named].filter((id) => !deleted.has(id)),
			holes: equal ? "equal" : "differ",
			invented: [...planned].filter((hole) => !selectedFirst.has(hole)),
			plannedHoles: sequences(plannedHoles),
			firstHoles: firstHoles === null ? null : sequences(firstHoles),
			lostHeld:
				who === "writer" &&
				lostRow !== undefined &&
				plannedHoles.some(
					(hole) => hole.author === lostRow?.author && hole.authorSequence === lostRow.authorSequence
				) &&
				control.floorEpoch !== null &&
				control.floorEpoch >= LOST + 2 &&
				epochs.includes(LOST),
		});
	};
	for (let epoch = 0; epoch < EPOCHS; epoch++) {
		for (let ordinal = 0; ordinal < 4; ordinal++) {
			const from = ordinal % 2;
			if (from === 1 && epoch > LOST) continue;
			await required(peers[from]).room.issue({
				action: "placeBlock",
				id: `block-${from}-${epoch}-${ordinal >> 1}`,
				kind: "stone",
				x: epoch,
				y: from,
			});
			if (from === 0 && OFFLINE.has(epoch - 1)) {
				// The Writer is still at an older epoch: the creator's rows of this epoch never reach it.
				const rows = await fixture.publishedAfter(0, delivered[0] ?? null);
				if (rows.length !== 0) delivered[0] = required(rows.at(-1)).commit.authorSequence;
			} else await flush(from);
		}
		if (epoch === LOST) {
			// The Writer's last move of this epoch is lost in transit.
			await peers[1].room.issue({ action: "placeBlock", id: `lost-${epoch}`, kind: "gold", x: epoch, y: 9 });
			const lost = await fixture.publishedAfter(1, delivered[1]);
			expect(lost.length, "one lost Writer row").toBe(1);
			const row = required(lost[0]);
			lostRow = { author: row.commit.issuedRecord.scope.author, authorSequence: row.commit.authorSequence };
			delivered[1] = row.commit.authorSequence;
		}
		// Harness only, as settlementTransition: let post-admission work release the journal's read reservation.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const sealed = await peers[0].room.sealEpoch();
		if (!(sealed as { ok?: boolean }).ok) throw new TypeError(`SURVIVING_SCOPE_SEAL ${JSON.stringify(sealed)}`);
		await peers[0].room.adoptCreatorSuccessor();
		if (!OFFLINE.has(epoch)) {
			const transfer = await settlementDelivery(fixture);
			Reflect.set(peers[1].networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
			await peers[1].room.installCreatorSuccessor({
				offer: transfer.offer,
				peers: transfer.peers,
				...creatorCurrency(peers[0].room),
			});
		}
		await lull("creator", epoch + 1);
		if (!OFFLINE.has(epoch)) await lull("writer", epoch + 1);
	}
	await fixture.stop(peers[1]);
	await fixture.stop(peers[0]);
	process.stdout.write(`SURVIVING_SCOPE_HOLES ${JSON.stringify({ lostRow, reports })}\n`);
	for (const report of reports) {
		const at = `${report.who} lull at epoch ${report.epoch}`;
		expect(report.unsafe, `${at}: rows the existing path keeps`).toEqual([]);
		if (!report.planned) continue;
		expect(report.holes, `${at}: issuance holes`).toBe("equal");
		expect(report.invented, `${at}: holes the existing first pass did not select`).toEqual([]);
	}
	for (const who of ["creator", "writer"] as const)
		expect(
			reports.filter((report) => report.who === who && report.planned).length,
			`${who} planned lulls`
		).toBeGreaterThanOrEqual(6);
	// Non-vacuity: a surviving journal scope at or below the floor held the lost row as a hole.
	expect(
		reports.filter((report) => report.lostHeld).map((report) => report.epoch),
		"Writer decisions past the floor holding the lost row by its surviving journal scope"
	).not.toEqual([]);
}, 3_600_000);
