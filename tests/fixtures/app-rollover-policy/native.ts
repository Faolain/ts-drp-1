/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
// Shared cases and helpers of tests/app-rollover-policy-native.part*.test.ts: the suite is split into part files
// (tests moved unchanged) so each fits one 10-minute Test Packages shard (row 271). The parts holding the
// failed-close follow-ons keep the role-transfer source fault (its vi.mock) in the test file itself.

import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";

import { restoreShippingChatSharesState } from "../../../examples/chat/src/v3-chat-shares.js";
import { ROOM_APPLICATION_STATE_BYTES } from "../../../packages/node/src/v3-live.js";
import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import { nodeHostFor } from "../track-m-apps/app-long-room.js";
import { stateLimitDeclineViolation } from "../track-m-apps/declined-move.js";
import { openRole } from "../track-m-apps/long-room-core.js";
import {
	type AppKind,
	fromBase64,
	type RecipientMode,
	type RoleEndpoint,
	successorWire,
	type WireRow,
} from "../track-m-apps/long-room-driver.js";

/** A block in the Grid zone's state. */
type BlockRow = [id: string, kind: string, x: number, y: number];

// App rollover policy: each shipped application rolls its own room over. Measured on native
// SQLite (app-rollover-ceiling-native.test.ts), one epoch admits at most 40 of the creator's own
// moves in Canvas and Grid (the creator's issuance image), and 14 of one author's short messages
// in Chat (its per-checkpoint allowance). Each case plays well past that ceiling per role with no
// harness seal: the creator's application policy must roll the room over by itself, every move
// must be accepted (none strands at the ceiling, none is lost), and both roles must converge on
// state that contains every accepted move. Successor offers travel by the pages' own delivery
// (examples/v3-room successor-delivery); the harness only carries rows and the delivery's frames.
export const MOVES: Readonly<Record<AppKind, number>> = { canvas: 100, grid: 100, chat: 35 };
// Creator-only play has a receive-only recipient, except in Grid: its members are enrolled
// Writers (a receive-only recipient is not authorised to fetch Grid's successor material), so its
// creator-only case has a Writer that issues nothing.
export type Recipient = RecipientMode | "silent-writer";
export const cases: readonly (readonly [AppKind, Recipient])[] = [
	["canvas", "receive-only"],
	["canvas", "writer"],
	["chat", "receive-only"],
	["chat", "writer"],
	["grid", "silent-writer"],
	["grid", "writer"],
];

export const track = {
	rooms: new Set<{ close(): Promise<void> }>(),
	heads: new Set<{ close(): Promise<void> }>(),
	ports: new Set<SnapshotChunkProtocolPort>(),
};
export const directories: string[] = [];
afterEach(async () => {
	await Promise.allSettled([...track.rooms].map((room) => room.close()));
	await Promise.allSettled([...track.heads].map((head) => head.close()));
	await Promise.allSettled([...track.ports].map((port) => port.close()));
	track.rooms.clear();
	track.heads.clear();
	track.ports.clear();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 *
 * @param row
 */
export const rowValue = (row: WireRow) =>
	decodeCanonical(fromBase64(row.preimage)) as { epoch: number; operation: { action: string } };

/**
 *
 * @param app
 * @param recipient
 * @param rolloverBudget
 */
export async function openApp(
	app: AppKind,
	recipient: RecipientMode,
	rolloverBudget?: Readonly<{ movesPerAuthor: number; idleMs: number }>
) {
	const directory = mkdtempSync(join(tmpdir(), `app-rollover-${app}-`));
	directories.push(directory);
	const options = {
		app,
		host: "node" as const,
		recipient,
		creatorLull: false,
		epochs: 1,
		moves: 1,
		chatFormat: "shared" as const,
		rollover: "app" as const,
		...(rolloverBudget === undefined ? {} : { rolloverBudget }),
	};
	const env = {
		host: nodeHostFor("node", directory),
		unique: directory,
		track,
		openFloor: (role: string) =>
			createNodeRoomHeadAuthority({
				filename: join(directory, `${role}-external-floor.sqlite`),
				initialization: { kind: "create" as const },
			}),
	};
	const creator = await openRole(options, 0, env);
	const other = await openRole(options, 1, { ...env, relay: (request) => creator.dispatch(request) });
	return [creator, other] as const satisfies readonly [RoleEndpoint, RoleEndpoint];
}

/**
 * Plays `moves` per role (alternating, the creator first) with no harness seal. The creator's
 * delivery announces each adopted offer and the member's delivery installs it; the harness wire
 * carries their frames in the background, concurrent with play (a Writer's move refused at
 * capacity waits for that install), and the harness carries every published row in the receiver's
 * epoch. It then checks that every move was accepted, both roles
 * converged, and the state holds every accepted move.
 * @param app - The application.
 * @param recipient - The other role.
 * @param moves - Moves per role.
 * @param rolloverBudget - Test-only trigger values replacing the application's.
 * @param creatorMoves - Which ordinals the creator moves at (default every one); a sparser creator makes a
 * Writer the hot author. Its rows carry admission evidence of the Writer's moves (their causal past).
 * @param toleratedErrors - Creator policy errors the case tolerates.
 * @param burst - Concurrent creator moves (see below).
 * @param stateLimitRefusals - When given, a move the room refuses at its application state limit with the
 * typed refusal (V3RoomStateLimitRefused) is not admitted: it is recorded here (role, ordinal and the
 * refusal's name, kind and limit) instead of failing the run, and is not counted as accepted. Any other
 * refusal still fails the run. Without it, every move must be accepted.
 * @param stateLimitDeclines - With stateLimitRefusals: a Writer move the app was told was accepted can still be
 * given back at the limit (its replay refused by the Writer's own admission once it sees the creator's
 * concurrent moves, row 97) and declined by the member's policy, which tells the app (hooks.onDeclined,
 * V3RoomMoveDeclined). Such a move leaves the accepted moves only when it was declined typed at the state
 * limit and the converged state has no room for it (stateLimitDeclineViolation); it is recorded here. Every
 * given-back or kept move must be answered by the end. Without stateLimitRefusals no move may be declined.
 * @returns The creator's policy observation.
 */
export async function playPastCeiling(
	app: AppKind,
	recipient: Recipient,
	moves: number,
	rolloverBudget?: Readonly<{ movesPerAuthor: number; idleMs: number }>,
	creatorMoves: (ordinal: number) => boolean = () => true,
	toleratedErrors?: RegExp,
	// A burst of creator moves outside the sequential loop (as a page's placements and moves keep
	// coming), started when `arm`'s callback runs: `count` moves, one every `everyMs`, not awaited
	// one by one. Every one must be accepted.
	burst?: Readonly<{
		count: number;
		everyMs: number;
		// `room` issues one creator move straight to the room (past the policy, as its own re-offer
		// does) and `track` counts a move like a burst move: accepted, or a recorded error.
		arm(
			start: () => void,
			room: Readonly<{
				issue(ordinal: number): Promise<unknown>;
				track(ordinal: number, move: Promise<unknown>): void;
			}>
		): void;
	}>,
	stateLimitRefusals?: { role: number; ordinal: number; name: string; kind: unknown; limitBytes: unknown }[],
	stateLimitDeclines?: { role: number; ordinal: number; name: string; reason: string; epoch: number }[]
) {
	const peers = await openApp(app, recipient === "receive-only" ? "receive-only" : "writer", rolloverBudget);
	const [creator, other] = peers;
	const burstMoves: Promise<void>[] = [];
	const burstErrors: string[] = [];
	const track = (ordinal: number, move: Promise<unknown>): void => {
		burstMoves.push(
			move.then(
				() => void accepted.push({ role: 0, ordinal }),
				(error: unknown) =>
					void burstErrors.push(`${ordinal}: ${error instanceof Error ? error.message : String(error)}`)
			)
		);
	};
	burst?.arm(
		() => {
			for (let index = 0; index < burst.count; index++) {
				const ordinal = 100_000 + index;
				track(
					ordinal,
					new Promise((resolve) => setTimeout(resolve, index * burst.everyMs)).then(() => creator.issue(0, ordinal))
				);
			}
		},
		{ issue: (ordinal) => creator.issueRoom(0, ordinal), track }
	);
	const writer = recipient === "writer";
	const delivered: (number | null)[] = [null, null];
	const wire = successorWire(() => peers);
	// Every new row of `from` in the receiver's current epoch, then a bounded wait for the last
	// one's acceptance. Rows of an earlier epoch are not delivered, and a row the receiver does not
	// accept is not retried here: a Writer's row the creator closed its epoch without is replaced
	// by the Writer's settlement once it installs the successor. The final state check is what
	// proves no accepted move was lost.
	const deliver = async (from: 0 | 1): Promise<void> => {
		const published = await peers[from].published(delivered[from]);
		const receiver = peers[from === 0 ? 1 : 0];
		const current = (await receiver.authorityEpoch()) ?? 0;
		// A row of an epoch the receiver has not installed yet waits for that install.
		const ahead = published.findIndex((row) => rowValue(row).epoch > current);
		const rows = ahead < 0 ? published : published.slice(0, ahead);
		const last = rows.at(-1);
		if (last === undefined) return;
		const live = rows.filter((row) => rowValue(row).epoch === current);
		delivered[from] = last.authorSequence;
		if (live.length === 0) return;
		await receiver.inject(live);
		// Control rows ($drp.*) are not application acceptance; join the last ordinary move.
		const final = live.findLast((row) => !rowValue(row).operation.action.startsWith("$drp."));
		if (final === undefined) return;
		for (const deadline = performance.now() + 5_000; performance.now() < deadline; ) {
			if ((await receiver.acceptance([final.digest]))[0] === true) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	// Like a room's sync after a reconnect: rows of the receiver's current epoch that it has not
	// accepted (a row injected while its install was replacing the live plane is dropped) are
	// offered again.
	const redeliver = async (from: 0 | 1): Promise<void> => {
		const receiver = peers[from === 0 ? 1 : 0];
		const current = (await receiver.authorityEpoch()) ?? 0;
		const rows = (await peers[from].published(null)).filter((row) => rowValue(row).epoch === current);
		if (rows.length === 0) return;
		const known = await receiver.acceptance(rows.map((row) => row.digest));
		const missing = rows.filter(
			(row, index) => known[index] !== true && !rowValue(row).operation.action.startsWith("$drp.")
		);
		const final = missing.at(-1);
		if (final === undefined) return;
		await receiver.inject(rows);
		for (const deadline = performance.now() + 5_000; performance.now() < deadline; ) {
			if ((await receiver.acceptance([final.digest]))[0] === true) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};
	const accepted: { role: number; ordinal: number }[] = [];
	// A stalled run says where it stands (which role's move, and each policy's view).
	let step = "open";
	const watchdog = setInterval(() => {
		void Promise.all([creator.rollover?.(), other.rollover?.(), other.authorityEpoch()]).then(([own, member, epoch]) =>
			process.stdout.write(
				`ROLLOVER_PROGRESS ${app}/${recipient} step=${step} creator=${JSON.stringify({ epoch: own?.epoch, rollovers: own?.rollovers, waiting: own?.waiting, errors: own?.errors })} member=${JSON.stringify({ epoch, waiting: member?.waiting })}\n`
			)
		);
	}, 30_000);
	// A move is admitted, or (with stateLimitRefusals) refused typed at the room's state limit.
	const play = async (role: 0 | 1, ordinal: number): Promise<boolean> => {
		try {
			await peers[role].issue(0, ordinal);
		} catch (error) {
			if (stateLimitRefusals === undefined || !(error instanceof Error) || error.name !== "V3RoomStateLimitRefused")
				throw error;
			stateLimitRefusals.push({
				role,
				ordinal,
				name: error.name,
				kind: Reflect.get(error, "kind"),
				limitBytes: Reflect.get(error, "limitBytes"),
			});
			return false;
		}
		accepted.push({ role, ordinal });
		return true;
	};
	try {
		for (let ordinal = 0; ordinal < moves; ordinal++) {
			if (creatorMoves(ordinal)) {
				step = `creator#${ordinal}`;
				if (await play(0, ordinal)) await deliver(0);
			}
			// The member's own rows go to the creator even when it makes no move: each install
			// publishes the member's settlement of the epoch it leaves.
			await deliver(1);
			if (!writer) continue;
			step = `writer#${ordinal}`;
			if (await play(1, ordinal)) await deliver(1);
		}
		step = "burst";
		await Promise.all(burstMoves);
		// Quiesce: the last rollover joins, its offer is installed, and every row is delivered.
		step = "quiesce";
		for (let round = 0; round < 4; round++) {
			await wire.caughtUp((await creator.rollover?.())?.epoch ?? 0);
			await new Promise((resolve) => setTimeout(resolve, 100));
			await deliver(0);
			await deliver(1);
			await redeliver(0);
			await redeliver(1);
		}
		// The books are read once the member's policy has answered every given-back or kept move: the room
		// lists a given-back move until a row offering it again consumes its record or the policy declines it.
		if (stateLimitRefusals !== undefined) {
			step = "answered";
			for (const deadline = performance.now() + 30_000; performance.now() < deadline; ) {
				const view = await other.rollover?.();
				if ((view?.kept ?? 0) === 0 && (view?.undelivered ?? 0) === 0) break;
				await new Promise((resolve) => setTimeout(resolve, 250));
				await deliver(1);
				await redeliver(1);
			}
		}
	} finally {
		clearInterval(watchdog);
		await wire.stop();
	}
	const policy = await creator.rollover?.();
	const member = await other.rollover?.();
	process.stdout.write(
		`ROLLOVER_EVENTS ${app}/${recipient} moves=${moves} ${JSON.stringify(policy?.events.map((event) => [event.epoch, event.trigger, event.moves, Math.round(event.ms)]))}\n`
	);
	const delivery = await other.successorDelivery?.();
	process.stdout.write(`ROLLOVER_DELIVERY ${app}/${recipient} ${JSON.stringify(delivery)}\n`);
	if (burst !== undefined)
		process.stdout.write(
			`ROLLOVER_BURST ${app}/${recipient} ${JSON.stringify({ moves: burstMoves.length, errors: burstErrors })}\n`
		);
	expect(burstErrors, "every concurrent creator move is accepted").toEqual([]);
	expect(delivery?.installed ?? 0, "the member's own delivery installed the successors").toBeGreaterThan(0);
	expect((policy?.errors ?? ["no creator policy"]).filter((error) => toleratedErrors?.test(error) !== true)).toEqual(
		[]
	);
	expect(member?.waiting ?? 0).toBe(0);
	expect(policy?.declined ?? [], "the creator declines no move").toEqual([]);
	const declined = member?.declined ?? [];
	if (stateLimitRefusals === undefined)
		expect(declined, "no move the app was told was accepted is declined").toEqual([]);
	else {
		expect(member?.kept ?? 0, "every kept move of the member is answered").toBe(0);
		expect(member?.undelivered ?? 0, "every given-back move of the member is answered").toBe(0);
	}
	expect(await other.authorityEpoch()).toBe(policy?.epoch);
	const [left, right] = [await creator.state(), await other.state()];
	expect(left).toBe(right);
	const stateBytes = Uint8Array.from(Buffer.from(left, "hex"));
	const state = decodeCanonical(stateBytes) as {
		counters?: number[][];
		blockChunks?: BlockRow[][];
	};
	// A move the app was told was accepted and then declined at the state limit (and only such a move) leaves
	// the accepted moves: the app was told it did not happen. Grid only (the hot writer).
	for (const move of declined) {
		const id = String(move.operation.id ?? "");
		const parsed = app === "grid" ? /^block-(\d+)-(\d+)$/u.exec(id) : null;
		expect(parsed, `a declined move of ${app}: ${JSON.stringify(move)}`).not.toBeNull();
		expect(
			stateLimitDeclineViolation(move, gridStateBytesWith(left), ROOM_APPLICATION_STATE_BYTES),
			`the decline of ${id} was forced by the state limit`
		).toBeUndefined();
		const role = Number(parsed?.[1]);
		const ordinal = Number(parsed?.[2]);
		const index = accepted.findIndex((row) => row.role === role && row.ordinal === ordinal);
		expect(index, `${id} was accepted before it was declined`).toBeGreaterThanOrEqual(0);
		accepted.splice(index, 1);
		stateLimitDeclines?.push({ role, ordinal, name: move.name, reason: move.reason, epoch: move.epoch });
	}
	if (app === "canvas")
		expect(state.counters?.reduce((sum, rgb) => sum + (rgb[0] ?? 0), 0)).toBe(
			accepted.reduce((sum, row) => sum + 1 + row.role, 0)
		);
	else if (app === "grid")
		expect(
			state.blockChunks
				?.flat()
				.map(([id]) => id)
				.sort()
		).toEqual(accepted.map((row) => `block-${row.role}-${row.ordinal}`).sort());
	else {
		// The shared v6 state stores compact wire rows. Compare all restored IDs, including multiplicity.
		const { messages } = restoreShippingChatSharesState(stateBytes, 6);
		expect(messages.map((message) => message.clientOperationId).sort()).toEqual(
			accepted.map((row) => `m-${row.role}-0-${row.ordinal}`).sort()
		);
	}
	for (const audit of [await creator.settlementAudit(), await other.settlementAudit()])
		expect(audit.missing).toEqual([]);
	return policy;
}

/**
 * The Grid state's exact canonical bytes with one placement's block added (the room's state-limit measure).
 * @param stateHex - The converged canonical state.
 * @returns The measure.
 */
export function gridStateBytesWith(stateHex: string): (operation: Readonly<Record<string, unknown>>) => number {
	const bytes = Uint8Array.from(Buffer.from(stateHex, "hex"));
	const state = decodeCanonical(bytes) as Record<string, unknown> & {
		blockChunks: BlockRow[][];
	};
	if (encodeCanonical(state).byteLength !== bytes.byteLength) throw new TypeError("grid state does not round-trip");
	return (operation) => {
		const { id, kind, x, y } = operation as { id: string; kind: string; x: number; y: number };
		const blocks = new Map(state.blockChunks.flat().map((value) => [value[0], value]));
		blocks.set(id, [id, kind, x, y]);
		const tiles = new Map<string, BlockRow[]>();
		for (const value of blocks.values()) {
			const key = Math.floor(value[2] / 16) + "," + Math.floor(value[3] / 16);
			const chunk = tiles.get(key) ?? [];
			chunk.push(value);
			tiles.set(key, chunk);
		}
		return encodeCanonical({ ...state, blockChunks: [...tiles.values()] }).byteLength;
	};
}
