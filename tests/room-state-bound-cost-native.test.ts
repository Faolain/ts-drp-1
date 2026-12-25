import type { DurableIssuanceOutboxRecord } from "@ts-drp/issuance-store";
import { createOutcomeCommitAdmissionPolicy } from "@ts-drp/outcome-commit";
import { afterEach, expect, it } from "vitest";

import { closeFixtures, required } from "./fixtures/track-m/room-retention-fixture.js";
import { settlementDelivery, type SettlementRoom } from "./fixtures/track-m/settlement-room.js";
import { isControl } from "./fixtures/track-x/outside-rows-room.js";
import { readinessHoldRoom } from "./fixtures/track-x/readiness-hold-room.js";

// Measurement (room state limit, finding B): the admission-time state bound's cost per move and how
// often it falls back to refolding the epoch, on each admission path (creator issue, creator ingress,
// Writer local issue, Writer ingress), at application states of about 8, 16 and 32 KiB.
//
// Two delivery modes per state size. "sequenced": every move is delivered before the next one is
// issued, so each move depends on every tip (the running fold plus one apply). "concurrent": the
// creator and the Writer each issue a move before exchanging them, so each received move is
// concurrent with the receiver's own and does not sort last (the refold fallback).

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

const ID_BYTES = Number(process.env.STATE_BOUND_ID_BYTES ?? 200);
const ROUNDS = Number(process.env.STATE_BOUND_ROUNDS ?? 8);
const MEASURE_EPOCHS = Number(process.env.STATE_BOUND_MEASURE_EPOCHS ?? 6);
const TARGETS = [8192, 16_384, 32_768 - 2 * (ID_BYTES + 64)];
/** A pause after each install before the next move (a game's frame pacing); 0 issues at once. */
const FIRST_MOVE_DELAY_MS = Number(process.env.STATE_BOUND_FIRST_MOVE_DELAY_MS ?? 0);
/**
 * Without the application's incremental projection (no bound): every move is judged by the exact fold, the
 * path a sorts-last move takes while its plane's bound seed is pending (running fold plus one apply), so
 * its cost is sampled on every move instead of only the few that land before a seed finishes.
 */
const EXACT_ONLY = process.env.STATE_BOUND_EXACT_ONLY === "1";
/** The first moves after an install a run must sample (acceptance runs: 1000, with STATE_BOUND_MEASURE_EPOCHS=80). */
const MIN_FIRST_MOVES = Number(process.env.STATE_BOUND_MIN_FIRST_MOVES ?? 1);

/**
 * The zone application with its resource bound reader lacking the incremental projection (seed and bound).
 * @param zone - Zone application under test.
 * @returns A zone that uses the exact fold for every admission check.
 */
function withoutIncrementalProjection<Zone extends { readOrdinaryApplicationResourceBound?: unknown }>(
	zone: Zone
): Zone {
	const reader = zone.readOrdinaryApplicationResourceBound as ((...args: unknown[]) => unknown) | undefined;
	if (typeof reader !== "function") return zone;
	const stripped = (...args: unknown[]): unknown => Reflect.apply(reader, undefined, args);
	const descriptors = Object.getOwnPropertyDescriptors(reader) as Record<string, PropertyDescriptor>;
	for (const name of ["createIncrementalProjection", "beginIncrementalProjection", "length", "name", "prototype"])
		Reflect.deleteProperty(descriptors, name);
	Object.defineProperties(stripped, descriptors);
	return { ...zone, readOrdinaryApplicationResourceBound: stripped };
}

type BoundEvent = {
	mode?: "bound" | "exact";
	path: "local" | "received";
	refolded: boolean;
	admitted: boolean;
	sortsLast: boolean;
	durationUs: number;
	stateBytes?: number;
	receiver?: string;
	/** The exact path judged this move because its plane's bound seed had not finished (sorts-last candidates). */
	seedPending?: boolean;
};
/** walkerUs: synchronous seed work (a self-seed, or a pending seed finished in the admission) this admission paid. */
type Sample = BoundEvent & { site: string; phase: string; walkerUs: number; firstAfterInstall: boolean };
/** Seeds run inside an admission check (synchronous walker work); every other mode runs in its own turns. */
const SYNC_SEED_MODES = new Set(["self", "forced"]);

const explain = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function percentile(values: readonly number[], fraction: number): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((left, right) => left - right);
	return required(sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]);
}

it("the state bound's per-move cost and refold rate, per admission path and state size", async () => {
	const fixture = await readinessHoldRoom({
		writers: 1,
		...(EXACT_ONLY ? { wrapApplication: withoutIncrementalProjection } : {}),
		createOperationAdmissionPolicy: ((context: Record<string, unknown>) =>
			createOutcomeCommitAdmissionPolicy({
				aclDigest: context.aclDigest as string,
				anchorDigest: context.anchorDigest as string,
				epoch: context.epoch as number,
				objectId: context.objectId as string,
				maxEntries: 8192,
				...(context.maxApplicationStateBytes === undefined
					? {}
					: { maxApplicationStateBytes: context.maxApplicationStateBytes as number }),
				...(context.authenticatedApplicationStateBytes === undefined
					? {}
					: { authenticatedApplicationStateBytes: context.authenticatedApplicationStateBytes as Uint8Array }),
			})) as never,
	});
	const creator = await fixture.open(0);
	const writer = await fixture.open(1);
	const samples: Sample[] = [];
	type Seed = {
		covered: boolean;
		durationUs: number;
		receiver: string;
		mode: string;
		turns: number;
		maxTurnUs: number;
		wallUs: number;
		startUs: number;
		turnUs: number[];
	};
	const seeds: Seed[] = [];
	let discardedSeeds = 0;
	// Synchronous seed work paid inside the admission check now running, per receiver (its seed event precedes its admission event).
	const walkerPaid = new Map<string, number>();
	// Receivers that already admitted a move since the last install (the first one is "the first move after install").
	const movedSinceInstall = new Set<string>();
	let site = "none";
	let phase = "grow";
	let stateBytes = 0;
	const previous = Reflect.get(globalThis, "__warmProofEvent");
	Reflect.set(globalThis, "__warmProofEvent", (event: Readonly<Record<string, unknown>>) => {
		if (event.kind === "application-state-bound") {
			const bound = event as unknown as BoundEvent;
			const receiver = String(bound.receiver);
			const walkerUs = walkerPaid.get(receiver) ?? 0;
			walkerPaid.delete(receiver);
			const move = site !== "none" && site !== "seal";
			const firstAfterInstall = move && !movedSinceInstall.has(receiver);
			if (move) movedSinceInstall.add(receiver);
			samples.push({ ...bound, site, phase, walkerUs, firstAfterInstall });
			if (bound.admitted && bound.stateBytes !== undefined && site === "creator-issue") stateBytes = bound.stateBytes;
		}
		if (event.kind === "application-state-bound-seed" && SYNC_SEED_MODES.has(String(event.mode)))
			walkerPaid.set(String(event.receiver), (walkerPaid.get(String(event.receiver)) ?? 0) + Number(event.durationUs));
		if (event.kind === "application-state-bound-seed")
			seeds.push({
				covered: event.covered === true,
				durationUs: Number(event.durationUs),
				receiver: String(event.receiver),
				mode: String(event.mode),
				turns: Number(event.turns ?? 1),
				maxTurnUs: Number(event.maxTurnUs ?? event.durationUs),
				wallUs: Number(event.wallUs ?? event.durationUs),
				startUs: Number(event.startUs ?? 0),
				turnUs: Array.isArray(event.turnUs) ? (event.turnUs as number[]) : [Number(event.durationUs)],
			});
		if (event.kind === "application-state-bound-seed-discarded") discardedSeeds++;
		if (typeof previous === "function") previous(event);
	});
	const delivered: (number | null)[] = [null, null];
	const deliver = async (from: number, to: typeof creator, label: string): Promise<void> => {
		const rows: readonly DurableIssuanceOutboxRecord[] = await fixture.publishedAfter(from, delivered[from] ?? null);
		site = label;
		for (let start = 0; start < rows.length; start += 16) {
			const chunk = rows.slice(start, start + 16);
			const last = chunk.findLastIndex((row) => !isControl(row));
			if (last >= 0) await to.receive(chunk.slice(0, last + 1), from);
			to.inject(chunk.slice(last + 1), from);
		}
		if (rows.length !== 0) delivered[from] = required(rows.at(-1)).commit.authorSequence;
		site = "none";
	};
	const ordinals = [0, 0];
	let refusal: string | undefined;
	const move = (
		index: number,
		grow: boolean,
		epoch: number
	): { action: "placeBlock"; id: string; kind: string; x: number; y: number } => {
		const ordinal = required(ordinals[index]);
		const id = grow
			? `${index}-${String(ordinal).padStart(5, "0")}-${"b".repeat(ID_BYTES)}`
			: `${index}-${String(epoch % 4).padStart(5, "0")}-${"b".repeat(ID_BYTES)}`;
		// A re-placed block keeps its cell and toggles its kind, so the state never grows.
		return {
			action: "placeBlock",
			id,
			kind: grow || epoch % 2 === 0 ? "stone" : "gold",
			x: grow ? ordinal % 16 : epoch % 4,
			y: 0,
		};
	};
	const issue = async (index: number, room: typeof creator, grow: boolean, epoch: number): Promise<void> => {
		site = index === 0 ? "creator-issue" : "writer-issue";
		try {
			await room.room.issue(move(index, grow, epoch));
			if (grow) ordinals[index] = required(ordinals[index]) + 1;
		} catch (error) {
			refusal ??= explain(error);
		} finally {
			site = "none";
		}
	};
	let epoch = 0;
	const rollover = async (): Promise<void> => {
		await deliver(1, creator, "creator-ingress");
		await deliver(0, writer, "writer-ingress");
		site = "seal";
		const sealed = await creator.room.sealEpoch();
		expect((sealed as { ok?: boolean }).ok, JSON.stringify(sealed)).toBe(true);
		await creator.room.adoptCreatorSuccessor();
		const transfer = await settlementDelivery(fixture as unknown as SettlementRoom, 1);
		Reflect.set(writer.networkNode, "createSnapshotChunkProtocolHost", () => transfer.port);
		await writer.room.installCreatorSuccessor({ offer: transfer.offer, peers: transfer.peers });
		site = "none";
		movedSinceInstall.clear();
		epoch++;
		expect(writer.room.authority()?.epoch).toBe(epoch);
		if (FIRST_MOVE_DELAY_MS > 0) await new Promise((resolve) => setTimeout(resolve, FIRST_MOVE_DELAY_MS));
	};
	const runEpoch = async (grow: boolean, concurrent: boolean): Promise<void> => {
		for (let round = 0; round < ROUNDS; round++) {
			if (grow && refusal !== undefined) break;
			if (concurrent) {
				await issue(0, creator, grow, epoch);
				await issue(1, writer, grow, epoch);
				await deliver(0, writer, "writer-ingress");
				await deliver(1, creator, "creator-ingress");
			} else {
				await issue(0, creator, grow, epoch);
				await deliver(0, writer, "writer-ingress");
				await issue(1, writer, grow, epoch);
				await deliver(1, creator, "creator-ingress");
			}
		}
		await rollover();
	};
	for (const target of TARGETS) {
		phase = "grow";
		while (stateBytes < target && refusal === undefined) await runEpoch(true, false);
		const at = stateBytes;
		for (const mode of ["sequenced", "concurrent"] as const) {
			phase = `${mode}@${at}`;
			for (let count = 0; count < MEASURE_EPOCHS; count++) await runEpoch(false, mode === "concurrent");
		}
	}
	// The last size may end an epoch just below the limit: grow on until the room refuses a block.
	phase = "grow";
	while (refusal === undefined) await runEpoch(true, false);
	const summary: Record<string, unknown>[] = [];
	const groups = new Map<string, Sample[]>();
	for (const sample of samples) {
		if (sample.phase === "grow" || sample.site === "none" || sample.site === "seal") continue;
		const key = `${sample.phase} ${sample.site}`;
		groups.set(key, [...(groups.get(key) ?? []), sample]);
	}
	for (const [key, group] of groups) {
		const fast = group.filter((sample) => !sample.refolded).map((sample) => sample.durationUs);
		const all = group.map((sample) => sample.durationUs);
		summary.push({
			key,
			count: group.length,
			refolds: group.filter((sample) => sample.refolded).length,
			bound: group.filter((sample) => sample.mode === "bound").length,
			sortsLast: group.filter((sample) => sample.sortsLast).length,
			p50Us: percentile(all, 0.5),
			p95Us: percentile(all, 0.95),
			maxUs: Math.max(...all),
			fastP50Us: percentile(fast, 0.5),
			fastP95Us: percentile(fast, 0.95),
			stateBytes: Math.max(...group.map((sample) => sample.stateBytes ?? 0)),
		});
	}
	const growth = samples.filter((sample) => sample.phase === "grow" && sample.site !== "none");
	const moves = samples.filter((sample) => sample.site !== "none" && sample.site !== "seal");
	const firstMoves = moves.filter((sample) => sample.firstAfterInstall);
	const firstWalker = firstMoves.map((sample) => sample.walkerUs);
	const whilePending = moves.filter((sample) => sample.seedPending === true).map((sample) => sample.durationUs);
	// The exact path's sorts-last cost (one apply on the running fold; the first move of an epoch rebuilds it),
	// per measured state size: with EXACT_ONLY, every sorts-last move.
	const exactSortsLast = Object.fromEntries(
		[...new Set(moves.filter((sample) => sample.phase !== "grow").map((sample) => sample.phase))].map((name) => {
			const rows = moves.filter((sample) => sample.phase === name && sample.mode === "exact" && sample.sortsLast);
			const all = rows.map((sample) => sample.durationUs);
			const first = rows.filter((sample) => sample.firstAfterInstall).map((sample) => sample.durationUs);
			return [
				name,
				{
					count: all.length,
					p50Us: percentile(all, 0.5),
					p99Us: percentile(all, 0.99),
					maxUs: Math.max(0, ...all),
					firstMoveCount: first.length,
					firstMoveP99Us: percentile(first, 0.99),
					firstMoveMaxUs: Math.max(0, ...first),
				},
			];
		})
	);
	const perThousand = (count: number): number => Math.round((count * 1000 * 10) / Math.max(1, firstMoves.length)) / 10;
	const walker = {
		// Every move admission after an install, the population a pending seed can reach.
		firstMoves: firstMoves.length,
		walkerP50Us: percentile(firstWalker, 0.5),
		walkerP99Us: percentile(firstWalker, 0.99),
		walkerMaxUs: Math.max(0, ...firstWalker),
		paidPer1000: perThousand(firstWalker.filter((us) => us > 0).length),
		nonSortsLastPer1000: perThousand(firstMoves.filter((sample) => !sample.sortsLast).length),
		seedPendingPer1000: perThousand(firstMoves.filter((sample) => sample.seedPending === true).length),
		allMovesWalkerMaxUs: Math.max(0, ...moves.map((sample) => sample.walkerUs)),
		allMovesPaid: moves.filter((sample) => sample.walkerUs > 0).length,
		moves: moves.length,
		// The exact path's one apply for a sorts-last move while its plane's seed is pending.
		exactWhilePending: {
			count: whilePending.length,
			p50Us: percentile(whilePending, 0.5),
			p99Us: percentile(whilePending, 0.99),
			maxUs: Math.max(0, ...whilePending),
		},
	};
	console.log(
		`STATE_BOUND_COST ${JSON.stringify({
			idBytes: ID_BYTES,
			firstMoveDelayMs: FIRST_MOVE_DELAY_MS,
			seeds: {
				count: seeds.length,
				covered: seeds.filter((seed) => seed.covered).length,
				discarded: discardedSeeds,
				// durationUs: busy time (all turns); maxTurnUs: the longest single turn; wallUs: install to seeded.
				byMode: Object.fromEntries(
					[...new Set(seeds.map((seed) => seed.mode))].map((mode) => {
						const rows = seeds.filter((seed) => seed.mode === mode);
						return [
							mode,
							{
								count: rows.length,
								busyP50Us: percentile(
									rows.map((seed) => seed.durationUs),
									0.5
								),
								busyP95Us: percentile(
									rows.map((seed) => seed.durationUs),
									0.95
								),
								maxTurnUs: Math.max(0, ...rows.map((seed) => seed.maxTurnUs)),
								turnP50Us: percentile(
									rows.flatMap((seed) => seed.turnUs),
									0.5
								),
								turnP95Us: percentile(
									rows.flatMap((seed) => seed.turnUs),
									0.95
								),
								turnP99Us: percentile(
									rows.flatMap((seed) => seed.turnUs),
									0.99
								),
								turnsOver1ms: rows.flatMap((seed) => seed.turnUs).filter((us) => us > 1000).length,
								turnCount: rows.flatMap((seed) => seed.turnUs).length,
								firstTurnMaxUs: Math.max(0, ...rows.map((seed) => seed.turnUs[0] ?? 0)),
								lastTurnMaxUs: Math.max(0, ...rows.map((seed) => seed.turnUs.at(-1) ?? 0)),
								startP50Us: percentile(
									rows.map((seed) => seed.startUs),
									0.5
								),
								startMaxUs: Math.max(0, ...rows.map((seed) => seed.startUs)),
								turnsMax: Math.max(0, ...rows.map((seed) => seed.turns)),
								wallP50Us: percentile(
									rows.map((seed) => seed.wallUs),
									0.5
								),
								wallP95Us: percentile(
									rows.map((seed) => seed.wallUs),
									0.95
								),
								wallMaxUs: Math.max(0, ...rows.map((seed) => seed.wallUs)),
							},
						];
					})
				),
			},
			walker,
			exactOnly: EXACT_ONLY,
			exactSortsLast,
			rounds: ROUNDS,
			epochs: epoch,
			refusal,
			growth: {
				count: growth.length,
				refolds: growth.filter((sample) => sample.refolded).length,
				bySite: Object.fromEntries(
					["creator-issue", "creator-ingress", "writer-issue", "writer-ingress"].map((name) => {
						const rows = growth.filter((sample) => sample.site === name);
						return [name, { count: rows.length, refolds: rows.filter((sample) => sample.refolded).length }];
					})
				),
			},
			summary,
		})}`
	);
	expect(refusal, "growth stops at the room's limit with the typed refusal").toMatch(/application state limit/u);
	expect(summary.length).toBeGreaterThan(0);
	// Profile M: no move admission after an install pays more than 1 ms of synchronous seed (walker) work,
	// a forced finish's residual included (p50/p99 are reported alongside).
	expect(walker.firstMoves).toBeGreaterThanOrEqual(MIN_FIRST_MOVES);
	expect(
		walker.walkerP99Us,
		`synchronous seed work in move admissions after an install: ${JSON.stringify(walker)}`
	).toBeLessThanOrEqual(1000);
	expect(
		walker.walkerMaxUs,
		`synchronous seed work in move admissions after an install: ${JSON.stringify(walker)}`
	).toBeLessThanOrEqual(1000);
}, 3_600_000);
