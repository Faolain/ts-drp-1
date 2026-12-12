/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/no-non-null-assertion -- Native fixture inference preserves the owners' signatures; optional room methods are checked before use. */
// Decision row 118: the creator admits the moves that queue behind a lull step while its live journal is
// mid-drain, and never refuses one with the close's untyped carrier-cap codec failure.
//
// A retirement pass can drain the creator's live journal and still owe a fresh pass
// ("fresh-summary-required"). The drain is then complete but unacknowledged: the journal's control keeps
// the drain plan, and every read carries drainSource, the adapter's reconstruction of the pre-drain
// journal, until a later pass acknowledges it. The store admits an ordinary append in that state (it fences
// only an incomplete drain), and the close compares a mid-drain journal by its components: control, exact
// control carriers, image and residual rows (closedJournalNativeObservationEqual). drainSource is a
// deterministic function of those components, and a residual beside its reconstruction can legitimately be
// wider than the close's 786,432-byte per-carrier cap.
//
// Row 118 releases the lull's boundary after every step, so the moves queued behind a pass that leaves the
// drain owed are admitted mid-drain. Before row 118 the whole lull was one boundary, so an admission never
// met that state. In a room of five Writers and a moving creator (bx_fh7w34pn, diag run settle-cc
// diag-c5c-1, epoch 4) the first pass drained epochs 0 and 1 (474 rows) and owed a fresh pass. The
// arrivals' acquisition checked its journal membership readback with one whole encode of the read
// (closedRetirementEqual: 184 residual rows, 284,467 B, plus the drainSource). That encode went past the cap
// and failed untyped ("canonical value exceeds byte limit"). The arrivals were retained, the next step never
// entered within its 2 s bound, and the lull ended with the acknowledgement owed. Every later acquisition met
// the same journal, and the creator's own move stopped the room (tests/app-observation-carrier-cap-native.test.ts
// on cand/int7-c5c).
//
// This case runs that room and watches the creator's native journal with a read-only SQLite peek: its
// retirement control (a drain plan is present exactly while the control holds a drain) and the head of its
// newest journal scope (next_journal_sequence, which only an append advances), read in one statement.
// - Witness, so the case is not vacuous: the creator's ingress was open while its journal held a drain.
//   Either a move was appended on a held drain, or a lull pass entered with a drain held (its step boundary
//   was released with the drain held and no move came before the next step).
//   An append on a held drain is read from two consecutive peeks: the first holds the drain, the second
//   does not and the same newest scope has grown, so a move was appended in between. The store drops a
//   completed drain's record on the next ordinary append, and only a later pass can acknowledge the drain
//   otherwise; that pass enters with the drain held, which is the other witness. Every peek is compared
//   with the one before it, so no transition is missed however long the host turn between them. The
//   appended rows name their kind: 'received' (a Writer's move) or 'local-issued' (the creator's own).
//   Since row 118's issue-tail amendment the creator's own moves are issued between lull steps as well,
//   so a released step boundary is almost always met by a move, and a pass rarely enters with the drain
//   still held (2026-12-03, a traced run at 1cadffa97: 4 of 5 held-drain windows were taken by a move whose
//   acquisition read the journal with drainSource, 1 pass entered with the drain held; the gate's run there
//   had none of the latter, and the earlier witness, an admission timed within 250 ms of the 10 ms sampler,
//   missed the former because the sampler had already overwritten the held sample).
// - Every move is admitted, the creator's included, and none is refused with the codec's untyped
//   byte-limit failure (an arrival refused that way stays retained, and the creator's own move then
//   fails the same way).
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { nativePlayNetwork } from "./fixtures/active-endurance/native-network.js";
import { creatorDeliveryRoom, sleep } from "./fixtures/track-aa/creator-delivery-room.js";
import { closeFixtures, directories, required } from "./fixtures/track-m/room-retention-fixture.js";
import { GRID_ROLLOVER_BUDGET } from "../examples/grid/src/rollover.js";
import { createV3RoomRolloverPolicy, type V3RoomRolloverPolicy } from "../examples/v3-room/src/rollover.js";
import {
	createV3RoomSuccessorChannel,
	createV3RoomSuccessorDelivery,
	type V3RoomSuccessorDelivery,
} from "../examples/v3-room/src/successor-delivery.js";

const env = process.env;
const WRITERS = Number(env.MID_DRAIN_WRITERS ?? 5);
// Moves per author per epoch (the budget). Under the Writers' 64-move undelivered bound.
const MOVES = Number(env.MID_DRAIN_MOVES ?? 55);
// Rounds of MOVES per author: the first lull that drains two collectible journal epochs runs at epoch 4.
const ROUNDS = Number(env.MID_DRAIN_ROUNDS ?? 4);
const SLOTS = 16;
const errorText = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/** One peek of the creator's live journal: drain held, and the newest scope's head. */
type JournalPeek = Readonly<{ held: boolean; epoch: number; anchor: string; next: number }> | undefined;

/**
 * A read-only view of one peer's live-journal retirement control and newest scope on the Node SQLite host.
 * @param directory - The peer's storage directory.
 * @param name - The peer's database name.
 * @returns The peek (undefined before the file or a scope exists) and the kinds of rows appended in a range.
 */
function journalDrainProbe(directory: string, name: string) {
	const file = join(
		directory,
		`${createHash("sha256")
			.update(JSON.stringify(["journal", name]))
			.digest("hex")}.sqlite.drp-live-journal-v1.sqlite`
	);
	let database: DatabaseSync | undefined;
	const open = (): DatabaseSync | undefined => {
		if (database === undefined && existsSync(file)) database = new DatabaseSync(file, { readOnly: true });
		return database;
	};
	return {
		// One statement, so one snapshot: a drain plan row is present exactly while the control holds a drain
		// (live-journal encodeJournalRetirementNativeCarriers writes planBytes iff drain != null), and the
		// newest scope's next_journal_sequence advances with every append to it (storage-node live-journal).
		peek(): JournalPeek {
			const row = open()
				?.prepare(
					"SELECT (SELECT COUNT(*) FROM retirement_controls WHERE plan_record IS NOT NULL) AS held, s.epoch AS epoch, s.anchor_digest AS anchor, s.next_journal_sequence AS next FROM (SELECT 1) LEFT JOIN (SELECT epoch, anchor_digest, next_journal_sequence FROM scopes ORDER BY epoch DESC LIMIT 1) AS s"
				)
				.get() as { held: number; epoch: number | null; anchor: string | null; next: number | null } | undefined;
			if (row === undefined || row.epoch === null || row.anchor === null || row.next === null) return undefined;
			return { held: row.held > 0, epoch: row.epoch, anchor: row.anchor, next: row.next };
		},
		// The source kind of each row appended to one scope in [from, to).
		appended(epoch: number, anchor: string, from: number, to: number): string[] {
			const rows = open()
				?.prepare(
					"SELECT source_kind AS kind FROM accepted_entries WHERE epoch=? AND anchor_digest=? AND journal_sequence>=? AND journal_sequence<?"
				)
				.all(epoch, anchor, from, to) as { kind: string }[] | undefined;
			return (rows ?? []).map((row) => row.kind);
		},
		close(): void {
			database?.close();
			database = undefined;
		},
	};
}

async function midDrainRoom(label: string) {
	const creatorMoves = true;
	const network = await nativePlayNetwork(5, WRITERS + 1);
	const ingressRefusals: string[] = [];
	const issueErrors: string[] = [];
	const errors: string[] = [];
	const policies: (V3RoomRolloverPolicy | undefined)[] = [];
	const deliveries: (V3RoomSuccessorDelivery | undefined)[] = [];
	const admitted = new Map<string, number>();
	const events: { epoch: number; trigger: string; moves: number }[] = [];
	// Lull passes that entered with the journal mid-drain (no move was appended since the step before), and
	// moves appended on a held drain, by the appended rows' kind (a Writer's 'received', the creator's own
	// 'local-issued').
	const midDrainPasses: unknown[] = [];
	const heldDrainAppends = { received: 0, local: 0, unnamed: 0 };
	let probe: ReturnType<typeof journalDrainProbe> | undefined;
	// Every peek is compared with the previous one (a 10 ms sampler, each accepted vertex and each lull step
	// event), so a held drain that an append consumed is seen whenever the next peek runs.
	let previous: JournalPeek;
	const observe = (): JournalPeek => {
		const now = probe?.peek();
		if (
			previous?.held === true &&
			now !== undefined &&
			!now.held &&
			now.epoch === previous.epoch &&
			now.anchor === previous.anchor &&
			now.next > previous.next
		) {
			const kinds = required(probe).appended(now.epoch, now.anchor, previous.next, now.next);
			if (kinds.includes("local-issued")) heldDrainAppends.local++;
			if (kinds.includes("received")) heldDrainAppends.received++;
			if (kinds.length === 0) heldDrainAppends.unnamed++;
		}
		if (now !== undefined) previous = now;
		return now;
	};
	let sampler: ReturnType<typeof setInterval> | undefined;
	let failure: unknown;
	let cleanup: unknown[] = [];
	try {
		const fixture = await creatorDeliveryRoom({
			profile: "settlement",
			network: network as never,
			peerIds: network.peerIds,
			writers: WRITERS,
			separateStorage: true,
			onIngressCapacityRefusal: (reason) => {
				ingressRefusals.push(reason);
				policies[0]?.refused(reason);
			},
			onAccepted: (receiver, _digest, author, vertex) => {
				if (vertex !== undefined)
					policies[receiver]?.observe({ ...(vertex as object), author, epoch: vertex.epoch } as never);
				if (receiver !== 0) return;
				const root = vertex?.operation as
					| { action?: string; batch?: { entries?: { operation?: unknown }[] } }
					| undefined;
				const operations = (
					root?.action === "applicationBatch" ? (root.batch?.entries ?? []).map((entry) => entry.operation) : [root]
				) as ({ action?: string; id?: string; x?: number } | undefined)[];
				for (const operation of operations)
					if (operation?.action === "placeBlock" && operation.id?.startsWith("w") === true && operation.x !== undefined)
						admitted.set(operation.id, Math.max(admitted.get(operation.id) ?? -1, operation.x));
				// An ordinary append on a held drain (complete, unacknowledged) drops the drain record (live-journal
				// advanceJournalRetirementMutationControl); an incomplete drain fences the append instead.
				try {
					observe();
				} catch (error) {
					errors.push(`probe: ${errorText(error)}`);
				}
			},
		});
		// SQLite creates the file before the schema transaction commits. Wait
		// for the creator's real open, then sample before any Writer connects.
		const peers = [await fixture.open(0)];
		probe = journalDrainProbe(join(fixture.directory, "peer-0"), "peer-0");
		expect(observe(), "creator journal initialized before sampling").toBeDefined();
		sampler = setInterval(() => {
			try {
				observe();
			} catch (error) {
				errors.push(`probe: ${errorText(error)}`);
			}
		}, 10);
		// Only the creator's lull emits these step events (creator-close.ts maintainRecoveryPool). The probe
		// is a synchronous native read at the event: the journal's state when the step boundary entered or
		// the lull ended.
		Reflect.set(globalThis, "__warmProofEvent", (event: Record<string, unknown>) => {
			try {
				if (event.kind === "recovery-pool-lull-step" && event.step === "pass" && observe()?.held === true)
					midDrainPasses.push(event.epoch);
			} catch (error) {
				errors.push(`probe: ${errorText(error)}`);
			}
		});
		for (let index = 1; index <= WRITERS; index++) peers.push(await fixture.open(index));
		const creatorPeer = required(peers[0]).peerId;
		let installTail: Promise<void> = Promise.resolve();
		// A Writer's moves reach the creator batched (up to 16 per vertex): the budget counts every move
		// of a vertex (weight), not vertices.
		const movesOf = (vertex: { operation?: unknown }) => {
			const root = vertex.operation as { action?: string; batch?: { entries?: unknown[] } } | undefined;
			return root?.action === "applicationBatch" ? (root.batch?.entries?.length ?? 1) : 1;
		};
		const budget = Object.freeze({
			...GRID_ROLLOVER_BUDGET,
			movesPerAuthor: 1_000_000,
			idleMs: 3_600_000,
			weight: Object.freeze({ perAuthor: MOVES, of: movesOf }),
		});
		for (const [index, peer] of peers.entries()) {
			const role = index === 0 ? "creator" : "member";
			const delivery = createV3RoomSuccessorDelivery({
				role,
				objectId: fixture.objectId,
				creatorPeer,
				channel: createV3RoomSuccessorChannel(network.successorNode(peer.peerId), fixture.objectId),
				hooks: { onRefused: (error) => errors.push(`delivery ${index}: ${errorText(error)}`) },
			});
			deliveries[index] = delivery;
			const policy = createV3RoomRolloverPolicy({
				role,
				budget,
				hooks: {
					publishSuccessor: (offer, successorEpoch) => delivery.publish(offer, successorEpoch),
					requestSuccessor: () => delivery.request(),
					creatorReachable: () => delivery.creatorReachable(),
					onError: (error) => errors.push(`policy ${index}: ${errorText(error)}`),
					onRollover: (event) => events.push({ epoch: event.epoch, trigger: event.trigger, moves: event.moves }),
				},
			});
			policies[index] = policy;
			policy.bind(peer.room as never);
			const room = peer.room;
			// HARNESS ARTIFACT GUARD (as realtime-scorecard-rate-native): in-process members share one
			// process-wide snapshot session bound; installs run one at a time.
			delivery.bind(
				index === 0
					? room
					: ({
							authority: () => room.authority(),
							connectedPeers: () => room.connectedPeers(),
							currencyStatement: room.currencyStatement === undefined ? undefined : () => room.currencyStatement!(),
							confirmCurrent:
								room.confirmCurrent === undefined ? undefined : (statement: never) => room.confirmCurrent!(statement),
							localIssueCurrency: room.localIssueCurrency === undefined ? undefined : () => room.localIssueCurrency!(),
							installCreatorSuccessor: (input: never) => {
								const result = installTail.then(() => room.installCreatorSuccessor(input));
								installTail = result.then(
									() => undefined,
									() => undefined
								);
								return result;
							},
						} as never)
			);
		}
		const last = new Map<string, number>();
		const started = performance.now();
		const epochs = () => peers.map((peer) => peer.room.authority()?.epoch ?? null);
		let creatorSeq = 0;
		// Each round, every Writer (and the creator, when it moves) issues MOVES moves, interleaved.
		for (let round = 0; round < ROUNDS; round++)
			for (let move = 0; move < MOVES; move++) {
				if (creatorMoves) {
					try {
						await required(policies[0]).issue({
							action: "placeBlock",
							id: `c-${creatorSeq % SLOTS}`,
							kind: "stone",
							x: creatorSeq,
							y: 0,
						});
						creatorSeq++;
					} catch (error) {
						issueErrors.push(`creator round ${round} move ${move}: ${errorText(error)}`);
						throw error;
					}
				}
				for (let writer = 1; writer <= WRITERS; writer++) {
					const seq = round * MOVES + move;
					const id = `w${writer}-${seq % SLOTS}`;
					try {
						await required(policies[writer]).issue({ action: "placeBlock", id, kind: "stone", x: seq, y: writer });
					} catch (error) {
						issueErrors.push(`writer ${writer} round ${round} move ${move}: ${errorText(error)}`);
						throw error;
					}
					last.set(id, seq);
				}
			}
		const deadline = performance.now() + 180_000;
		const missing = () => [...last].filter(([id, x]) => (admitted.get(id) ?? -1) < x);
		while (missing().length > 0 && performance.now() < deadline) await sleep(100);
		await required(policies[0]).settled();
		process.stdout.write(
			`MID_DRAIN ${JSON.stringify({
				label,
				writers: WRITERS,
				moves: MOVES,
				rounds: ROUNDS,
				seconds: Math.round((performance.now() - started) / 1000),
				rollovers: required(policies[0]).stats().rollovers,
				triggers: events.map((event) => event.trigger),
				ingressRefusals: ingressRefusals.length,
				epochs: epochs(),
				missing: missing().slice(0, 8),
				errors: errors.slice(0, 8),
				midDrainPasses,
				heldDrainAppends,
			})}\n`
		);
		// Not vacuous: the creator's ingress was open while its journal held a drain. Either a move (a
		// Writer's or the creator's own) was appended on a held drain, or a lull pass entered with one held
		// (a step released its boundary with the drain held and no move came before the next step).
		expect(
			heldDrainAppends.received + heldDrainAppends.local + heldDrainAppends.unnamed + midDrainPasses.length,
			"the creator's ingress was never open while its live journal held a drain"
		).toBeGreaterThan(0);
		expect(errors.filter((error) => !error.includes("snapshot transfer session capacity is exhausted"))).toEqual([]);
		expect(ingressRefusals.every((reason) => reason.includes("ISSUANCE_CAPACITY_FORECAST_EXCEEDED"))).toBe(true);
		expect(required(policies[0]).stats().rollovers).toBeGreaterThanOrEqual(ROUNDS - 1);
		expect(missing(), "every Writer move reaches the creator").toEqual([]);
	} catch (error) {
		failure = error;
		process.stdout.write(
			`MID_DRAIN_FAILED ${JSON.stringify({
				label,
				error: errorText(error).slice(0, 600),
				triggers: events.map((event) => event.trigger),
				ingressRefusals: ingressRefusals.length,
				issueErrors: issueErrors.slice(0, 4),
				errors: errors.slice(0, 8),
				midDrainPasses,
				heldDrainAppends,
			})}\n`
		);
		// An arrival refused on the mid-drain journal stays retained and the lull ends with the drain owed, so
		// every later acquisition fails the same way and the creator's own move is refused: name that cause.
		// (The plane logs the arrivals' refusals through a console.warn bound at load, so the case reads the
		// creator's move.)
		expect(
			errorText(error),
			`a move was refused with the close's untyped carrier-cap codec failure (mid-drain passes ${JSON.stringify(midDrainPasses)}, held-drain appends ${JSON.stringify(heldDrainAppends)})`
		).not.toMatch(/canonical value exceeds byte limit/u);
		throw error;
	} finally {
		Reflect.deleteProperty(globalThis, "__warmProofEvent");
		clearInterval(sampler);
		probe?.close();
		for (const policy of policies) policy?.close();
		for (const delivery of deliveries) delivery?.close();
		cleanup = [...(await closeFixtures()), ...(await network.close())];
		directories.clear();
	}
	if (failure === undefined && cleanup.length > 0) throw new AggregateError(cleanup, "cleanup failed");
}

it(
	"five Writers and a moving creator: moves queued behind a lull step are admitted with the creator's live journal mid-drain, never refused by the carrier cap",
	() => midDrainRoom("creator-moves-mid-drain"),
	1_800_000
);
