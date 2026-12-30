import type { Message } from "@ts-drp/types";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

// The facts live in private maps of the product. This file watches those maps from outside, so the product needs no
// test entry. It must run before the product's modules load, and vi.hoisted does.
const seen = vi.hoisted(() => {
	type Facts = Readonly<Record<string, unknown>>;
	const state = {
		facts: undefined as WeakMap<object, Facts> | undefined,
		plane: undefined as object | undefined,
		custody: undefined as WeakMap<object, Facts> | undefined,
		proof: undefined as object | undefined,
		source: undefined as object | undefined,
		forecast: undefined as Map<string, number | { value: number }> | undefined,
		refuse: false,
		forget: false,
	};
	const Original = globalThis.WeakMap;
	globalThis.WeakMap = class<K extends object, V> extends Original<K, V> {
		override set(key: K, value: V): this {
			super.set(key, value);
			if (value === null || typeof value !== "object") return this;
			if ("widths" in value && "rowCount" in value && "sourceIdentity" in value) {
				if (state.forget && new Error().stack?.includes("advanceCreatorOrdinaryFactsOverOwnSaves") === true)
					super.delete(key);
				state.facts = this as never;
				state.plane = key;
			} else if ("kind" in value && value.kind === "ordinary-proof") {
				state.custody = this as never;
				state.proof = key;
			} else if ("kind" in value && value.kind === "ordinary-source") {
				state.source = key;
			}
			return this;
		}
	} as typeof WeakMap;
	// The proof writes everything that its forecast compares with the byte limit into one map of named numbers.
	const set = Map.prototype.set;
	Map.prototype.set = function (key: unknown, value: unknown): typeof this {
		if (key === "material.closeAdopt") state.forecast = this as never;
		return set.call(this, key, value) as typeof this;
	};
	return state;
});

import { closeFixtures } from "./fixtures/track-m/room-retention-fixture.js";
import { readinessHoldRoom, stackHere } from "./fixtures/track-x/readiness-hold-room.js";
import { controlSaveTimer, eventually } from "./fixtures/track-x/save-timers.js";
import { linkSuccessorProtocol } from "./fixtures/track-x/successor-link.js";

// The creator's capacity facts, carried over its own saves, must be the facts that a new capture would find
// (creator-own-saves-capacity-facts.qnt, quoteSound), and must charge the same proof the same bytes: then a move that
// is refused for capacity after a new capture is refused with the carried facts too.

const execute = DatabaseSync.prototype.exec;

afterEach(async () => {
	Reflect.deleteProperty(globalThis, "__warmProofEvent");
	seen.refuse = false;
	seen.forget = false;
	DatabaseSync.prototype.exec = execute;
	expect(await closeFixtures(), "native admitted work and owners join").toEqual([]);
});

/* eslint-disable @typescript-eslint/no-explicit-any -- The watched values are the product's private records. */
type Any = any;

interface Quote {
	readonly after: string;
	readonly captures: number;
	readonly path: string;
	/** Everything in which the proof depends on the facts and that it compares with a byte limit. */
	readonly totals: Readonly<Record<string, number>>;
}

function random(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
		return (state >>> 8) % below;
	};
}

/** What the product remembered at one state: carried to it, and captured at it. */
type Pair = Record<"captured" | "carried", Record<string, unknown>>;

/**
 * The remembered numbers in one form, whether they were captured at this state or carried to it.
 * @param plane - The live plane's facts.
 * @param source - The proof source's facts.
 * @returns Comparable data.
 */
function remembered(plane: Any, source: Any): Record<string, unknown> {
	const { geometry } = source.capacity.readiness;
	const data = (value: unknown): unknown =>
		JSON.parse(
			JSON.stringify(value, (_key, inner: unknown) =>
				inner instanceof Uint8Array ? Buffer.from(inner).toString("hex") : inner
			)
		);
	return {
		plane: data({
			graphVersion: plane.graphVersion,
			rowCount: plane.rowCount,
			// A capture leaves this out until its first use.
			journalImageDigest: plane.journalImageDigest ?? geometry.journal.imageDigest,
			// Every reader asks the widths for its own maximums; it never reads those of the capture.
			widths: [1, 3, 64].map((rows) =>
				plane.widths.project({
					maxIssuerDescriptors: 7,
					maxDebtDescriptors: 7,
					maxAdditionalCurrentJournalRows: rows,
					canonicalPreimageByteLength: 900,
					canonicalEpochVertexByteLength: 1000,
					successorFencePreimageByteLength: 800,
				})
			),
			rows: plane.prepared.rows,
			vertices: plane.prepared.vertices,
			issued: plane.prepared.issued,
			issuedCarriers: plane.prepared.issuedCarriers,
			lineages: plane.prepared.lineages,
			controls: plane.prepared.controls,
			preimageLengths: plane.prepared.preimageLengths,
			maximumAuthorByteLength: plane.prepared.maximumAuthorByteLength,
		}),
		source: data({
			graphVersion: geometry.graphVersion,
			graphCount: geometry.baseGraphCount + geometry.acceptedCount,
			preimageCount: geometry.basePreimageCount + geometry.acceptedCount,
			witnessPayloadBytes: geometry.baseWitnessPayloadBytes + geometry.acceptedWitnessPayloadBytes,
			issuedRows: source.nativeIssuance.rows.issued.length + geometry.localIssuedCount,
			journal: {
				snapshot: geometry.journal.projection.snapshot,
				canonicalRows: geometry.journal.canonicalRows,
				currentRows: geometry.journal.currentRows,
				currentHeaderIndex: geometry.journal.currentHeaderIndex,
				imageDigest: geometry.journal.imageDigest,
				pending: geometry.journal.pending,
			},
		}),
	};
}

/**
 * Plays one random room.
 * @param seed - The seed of the sequence.
 * @param mode - `carry`: as shipped. `compare`: as shipped, but some proofs from carried facts are made to say no,
 * so the product captures again at the same state, and both sets of facts are compared. `forget`: the facts are
 * dropped when an own move is sent before its save and when it is saved, as before this rule.
 * @param options - `seals`: false leaves the seals out. `steps`: the length of the sequence. `strict`: the creator also makes moves that are saved before
 * they are sent.
 * @returns Every proof for a member's move.
 */
async function play(
	seed: number,
	mode: "carry" | "compare" | "forget",
	options: Readonly<{ seals?: false; steps?: number; strict?: true }> = {}
): Promise<{
	pairs: Pair[];
	quotes: Quote[];
}> {
	const next = random(seed);
	const pairs: Pair[] = [];
	seen.forget = mode === "forget";
	let carried: Pair["carried"] | undefined;
	const rememberedNow = (source: object | undefined): Record<string, unknown> =>
		remembered(seen.plane && seen.facts?.get(seen.plane), source && seen.custody?.get(source));
	// The proof's own book, and the named numbers of its forecast for this move and for the epoch's close.
	const totals = (): Record<string, number> => ({
		charged: (seen.proof as Any).accounting.chargedBytes,
		// The first forecast after a capture also builds its program, and then keeps each number with its node.
		...Object.fromEntries(
			[...(seen.forecast ?? [])].map(([name, value]) => [name, typeof value === "number" ? value : value.value])
		),
	});
	const fixture = await readinessHoldRoom({
		parameters: { authorSequenceBlocks: 1 } as never,
		scheduledLull: false,
		storageLayout: "room-database",
		wrapApplication: (zone) => {
			const genuine = zone.readOrdinaryApplicationResourceBound as Any;
			const reader = (...args: unknown[]): unknown => (seen.refuse ? undefined : genuine(...args));
			for (const [key, value] of Object.entries(genuine)) Reflect.set(reader, key, value);
			Reflect.set(reader, "createIncrementalProjection", (...args: unknown[]) => {
				const projection = genuine.createIncrementalProjection(...args);
				if (projection === undefined) return undefined;
				return {
					...projection,
					quote: (operation: unknown): unknown => {
						if (!seen.refuse) return projection.quote(operation);
						carried ??= rememberedNow((seen.proof && (seen.custody?.get(seen.proof) as Any))?.source);
						return undefined;
					},
				};
			});
			return Object.freeze({
				...zone,
				readOrdinaryApplicationResourceBound: Object.freeze(reader) as never,
				writeBehindOperationActions: Object.freeze(["placeBlock"]),
			}) as typeof zone;
		},
	});
	const outbox: Record<number, Message[]> = { 0: [], 1: [] };
	const open = (peer: number): ReturnType<typeof fixture.open> =>
		fixture.open(peer, {
			// A move that its author reviews after a displacement is saved before it is sent: only the creator saves later.
			...(peer === 0 ? {} : { policies: { placeBlock: "manual-review" } as never }),
			onNetwork: (networkNode) => {
				const publish = networkNode.publishMessage.bind(networkNode);
				networkNode.publishMessage = (topic, message): ReturnType<typeof publish> => {
					outbox[peer].push(message);
					return publish(topic, message);
				};
			},
		});
	const creator = await open(0);
	const member = await open(1);
	linkSuccessorProtocol(creator, member);
	creator.inject(await fixture.publishedAfter(1, null), 1);
	member.inject(await fixture.publishedAfter(0, null), 0);
	await eventually("both peers have the opening rows", () => creator.ingressSettled() && member.ingressSettled());
	for (const messages of Object.values(outbox)) messages.length = 0;
	const saves = controlSaveTimer("scheduleWriteBehindFlush");
	let events: Record<string, unknown>[] = [];
	Reflect.set(globalThis, "__warmProofEvent", (event: Record<string, unknown>) => {
		// A capture in answer to a refusal is a genuine new capture: the application answers again.
		if (String(event.kind).startsWith("closed-")) seen.refuse = false;
		if (event.kind === "ordinary-incremental-source-prime" && carried !== undefined) {
			// The product swallows what an observer throws, so the test compares later.
			pairs.push({ carried, captured: rememberedNow(seen.source) });
			carried = undefined;
		}
		events.push(event.kind === "creator-issuance-quote" ? { ...event, totals: totals() } : event);
	});
	const plane = (): Any => seen.plane;
	const unsaved = (): number => (plane()?.writeBehindUnsaved?.length ?? 0) + (plane()?.writeBehindInFlightCount ?? 0);
	const creatorFile = `${createHash("sha256").update('["room-database","peer-0"]').digest("hex")}.sqlite`;
	const quotes: Quote[] = [];
	let placed = 0;
	const block = (): never =>
		({ action: "placeBlock", id: `b-${placed}`, kind: "stone", x: placed % 16, y: Math.floor(placed++ / 16) }) as never;
	const count = (peer: typeof creator): number => peer.room.projection().blocks.length;
	const memberMove = async (after: string): Promise<void> => {
		const want = count(creator) + 1;
		for (const message of outbox[0].splice(0)) member.deliver(message);
		await eventually("the creator's moves reach the member", () => count(member) === want - 1);
		await member.room.issue(block());
		events = [];
		seen.forecast = undefined;
		for (const message of outbox[1].splice(0)) creator.deliver(message);
		await eventually("the member's move reaches the creator", () => count(creator) === want);
		const quote = events.filter(({ kind, received }) => kind === "creator-issuance-quote" && received === true);
		// The first call may also see the member's opening row.
		expect(quote.length, after).toBeGreaterThan(0);
		quotes.push({
			after,
			captures: events.filter(({ kind }) => kind === "ordinary-incremental-source-prime").length,
			path: String(quote.at(-1)?.path),
			totals: quote.at(-1)?.totals as Record<string, number>,
		});
	};
	const save = async (): Promise<void> => {
		while (unsaved() > 0) {
			if (saves.delays().length > 0) saves.expire();
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
	};
	await creator.room.issue(block());
	await memberMove("the first block of sequences");
	const strictMove = async (): Promise<void> => {
		const { writeBehindActions } = plane();
		plane().writeBehindActions = new Set(["none"]);
		await creator.room.issue(block());
		plane().writeBehindActions = writeBehindActions;
	};
	for (let step = 0; step < (options.steps ?? 14); step++) {
		const kind = next(12);
		const ownMoves = kind < 3 ? 0 : kind === 3 ? 17 + next(4) : 1 + next(4);
		// A move that is saved before it is sent fails with its save, so those sequences have no full device.
		const fails = ownMoves > 0 && next(5) === 0 && options.strict !== true;
		if (fails) {
			// The device is full for the creator's next save, once; the room saves the same rows again after its wait.
			let failed = false;
			DatabaseSync.prototype.exec = function (sql: string): void {
				if (
					!failed &&
					/^\s*COMMIT\b/iu.test(sql) &&
					this.location()?.endsWith(creatorFile) === true &&
					stackHere().includes("commitSingleAtomic")
				) {
					failed = true;
					throw Object.assign(new Error("no space"), { code: "ENOSPC" });
				}
				execute.call(this, sql);
			};
		}
		for (let index = 0; index < ownMoves; index++) {
			if (options.strict === true && next(3) === 0) await strictMove();
			else {
				await creator.room.issue(block());
				if (mode === "forget") seen.facts?.delete(plane());
			}
			if (next(6) === 0 || fails) await save();
		}
		DatabaseSync.prototype.exec = execute;
		const saveFirst = next(2) === 0;
		if (saveFirst) await save();
		if (mode === "compare" && ownMoves > 0 && !fails && next(2) === 0) {
			seen.refuse = true;
			carried = undefined;
			await memberMove(`compare ${ownMoves}`);
			seen.refuse = false;
			carried = undefined;
		} else await memberMove(fails ? "a failed save" : ownMoves > 0 ? `${ownMoves} own moves` : "no own move");
		if (next(6) === 0 && options.seals !== false) {
			await save();
			expect(await creator.room.sealEpoch()).toMatchObject({ ok: true });
			await creator.room.adoptCreatorSuccessor();
			const offer = await creator.room.exportCreatorSuccessor();
			await member.room.installCreatorSuccessor({ offer, peers: [creator.networkNode.peerId] });
			await memberMove("a seal");
		}
	}
	return { pairs, quotes };
}

const seeds = (preset: string): number[] => (process.env.OWN_SAVES_SEEDS ?? preset).split(",").map(Number);

it.each(seeds("1,3"))(
	"the carried facts are the facts that a new capture finds (seed %i)",
	async (seed) => {
		const { pairs, quotes } = await play(seed, "compare");
		expect(pairs.length, "not vacuous").toBeGreaterThan(1);
		for (const { captured, carried } of pairs) expect(carried).toEqual(captured);
		// The refused proof was asked again of the new capture, which said yes: nobody's move paid for the comparison.
		expect(quotes.every(({ path }) => path === "incremental")).toBe(true);
	},
	300_000
);

it.each([
	...seeds("3").map((seed) => ({ seed, options: {} })),
	...seeds("4").map((seed) => ({ seed, options: { strict: true as const } })),
	...seeds("9").map((seed) => ({ seed, options: { seals: false as const, steps: 26 } })),
])(
	"carried facts owe a limit no less than a new capture does ($seed, $options)",
	async ({ seed, options }) => {
		const { quotes: carry } = await play(seed, "carry", options);
		const { quotes: forget } = await play(seed, "forget", options);
		const captures = (quotes: readonly Quote[]): number => quotes.reduce((sum, quote) => sum + quote.captures, 0);
		if (process.env.FACTS_PRINT === "1")
			console.info("TOTALS", JSON.stringify(carry.map((quote, index) => [quote, forget[index]])));
		expect(carry.map(({ after, path }) => ({ after, path }))).toEqual(
			forget.map(({ after, path }) => ({ after, path }))
		);
		// A new capture reads the own rows, the journal and the censuses again, and its proof pays for those reads. The
		// carried facts owe them too; what they owe more, they kept from the capture before.
		const incremental = carry.flatMap((quote, index) =>
			quote.path === "incremental" ? [{ ...quote, index, forgot: forget[index].totals }] : []
		);
		const less = incremental.flatMap(({ after, forgot, index, totals }) => {
			expect(totals["material.closeAdopt"], "not vacuous").toBeGreaterThan(0);
			expect(Object.keys(totals).sort()).toEqual(Object.keys(forgot).sort());
			// A stored row says "pending" or "published", as the two runs' timing has it: two bytes.
			return Object.entries(totals)
				.filter(([name, value]) => value < forgot[name] - 16)
				.map(([name, value]) => [index, after, name, value, forgot[name]]);
		});
		expect(less).toEqual([]);
		expect(captures(carry), "not vacuous").toBeLessThan(captures(forget));
		// Without a seal the epoch fills, and both runs leave the prepared path at the same move (compared above).
		if (options.seals === false) expect(carry.at(-1)?.path).toBe("cold");
	},
	300_000
);
