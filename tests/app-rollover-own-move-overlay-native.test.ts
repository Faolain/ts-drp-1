/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native room helpers retain fixture types. */
import { decodeCanonical } from "@ts-drp/canonical";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { installEnvironment, nodeHostFor } from "./fixtures/track-m-apps/app-long-room.js";
import { openRole } from "./fixtures/track-m-apps/long-room-core.js";
import {
	fromBase64,
	type RoleEndpoint,
	successorWire,
	type WireRow,
} from "./fixtures/track-m-apps/long-room-driver.js";
import { createNodeRoomHeadAuthority } from "../packages/storage-node/src/room-head.js";

// A Grid member sees its own accepted and kept moves (docs/realtime-latency/tracks/47-own-move-overlay), here
// through the application's rollover policy and the presentation overlay; the room's own cases are in
// own-move-view-native.test.ts. From a move's acceptance (or keeping) on, every view shows the member's
// newest placement of each block, never an older one and never none. The authoritative projection
// (`onProjection`) stays exactly the application's projection of the authenticated rows.

const track = {
	rooms: new Set<{ close(): Promise<void> }>(),
	heads: new Set<{ close(): Promise<void> }>(),
	ports: new Set<SnapshotChunkProtocolPort>(),
};
const directories: string[] = [];
afterEach(async () => {
	await Promise.allSettled([...track.rooms].map((room) => room.close()));
	await Promise.allSettled([...track.heads].map((head) => head.close()));
	await Promise.allSettled([...track.ports].map((port) => port.close()));
	track.rooms.clear();
	track.heads.clear();
	track.ports.clear();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type RowValue = { epoch: number; author: string; authorSequence: number; operation: Record<string, unknown> };
const rowValue = (row: WireRow) => decodeCanonical(fromBase64(row.preimage)) as RowValue;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A driver endpoint (or value) the role must have: absent is a fixture defect, reported by name. */
function need<T>(value: T | undefined, what: string): T {
	if (value === undefined) throw new Error(`fixture role has no ${what}`);
	return value;
}

async function openPair(
	directory: string,
	writerEnvironment: Readonly<{ viewProjectorThrows?: true; presentation?(event: unknown): void }> = {}
) {
	const options = {
		app: "grid" as const,
		host: "node" as const,
		recipient: "writer" as const,
		creatorLull: false,
		epochs: 1,
		moves: 1,
		chatFormat: "shares" as const,
		rollover: "app" as const,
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
	const creator = await openRole(options, 0, { ...env, recordViews: true });
	const writer = await openRole(options, 1, {
		...env,
		...writerEnvironment,
		recordViews: true,
		relay: (request) => creator.dispatch(request),
	});
	return { creator, writer };
}

/** The scripted row wire: each side's rows reach the other only in the receiver's current epoch. */
function rowWire(creator: RoleEndpoint, writer: RoleEndpoint) {
	const cursor = { creator: null as number | null, writer: null as number | null };
	const carry = async (from: RoleEndpoint, to: RoleEndpoint, key: "creator" | "writer") => {
		const published = await from.published(cursor[key]);
		if (published.length === 0) return;
		const current = (await to.authorityEpoch()) ?? 0;
		const ahead = published.findIndex((row) => rowValue(row).epoch > current);
		const rows = ahead < 0 ? published : published.slice(0, ahead);
		if (rows.length === 0) return;
		await to.inject(rows.filter((row) => rowValue(row).epoch === current));
		cursor[key] = rows.at(-1)?.authorSequence ?? cursor[key];
	};
	let carrying: Promise<void> = Promise.resolve();
	const serial = (run: () => Promise<void>) => (carrying = carrying.then(run, run));
	return {
		toWriter: () => serial(() => carry(creator, writer, "creator")),
		toCreator: () => serial(() => carry(writer, creator, "writer")),
	};
}

/** Creator moves (its rows carried to the Writer) until its policy rolls the epoch. */
async function rollCreator(creator: RoleEndpoint, carry: () => Promise<void>, ordinal: { next: number }) {
	const before = (await creator.rollover?.())?.epoch ?? 0;
	for (;;) {
		await creator.issue(0, ordinal.next++);
		await carry();
		const epoch = (await creator.rollover?.())?.epoch ?? 0;
		if (epoch > before) return epoch;
	}
}

async function waitFor<T>(label: string, read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 90_000) {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (done(value)) return value;
		if (performance.now() > deadline) throw new Error(`${label}: timed out at ${JSON.stringify(value).slice(0, 2000)}`);
		await sleep(100);
	}
}

type Placement = Readonly<{ action: "placeBlock"; id: string; kind: string; x: number; y: number }>;
const placement = (id: string, x: number): Placement =>
	Object.freeze({ action: "placeBlock", id, kind: "stone", x, y: 7 });

/**
 * Every rendered view from each placement's acceptance (or keeping) on that does not show the
 * member's newest placement of that block: an older placement shown again, or the block missing.
 * @param writer - The member.
 * @param placed - Each placement with the time it was accepted or kept, in the order it was made.
 * @returns The violations (empty when the view never reverts) and the view's source.
 */
async function reverts(writer: RoleEndpoint, placed: readonly Readonly<{ at: number; move: Placement }>[]) {
	const views = await need(writer.views, "views").call(writer);
	const violations: { at: number; id: string; expected: number; shown: number | null }[] = [];
	for (const view of views.emissions) {
		const newest = new Map<string, number>();
		for (const [index, { at, move }] of placed.entries()) if (at <= view.at) newest.set(move.id, index);
		for (const [id, index] of newest) {
			const shown = view.blocks.find((block) => block.id === id);
			// The view may already show a newer placement (rendered before its call returned); never an
			// older one, and never none.
			const shownIndex = placed.findIndex(({ move }) => move.id === id && move.x === shown?.x);
			if (shown === undefined || shownIndex < index)
				violations.push({
					at: Math.round(view.at),
					id,
					expected: need(placed[index], "placed move").move.x,
					shown: shown?.x ?? null,
				});
		}
	}
	return { source: views.source, emissions: views.emissions.length, violations };
}

/** The Writer's own rows of the current projection carrying `id` at `x`. */
const ownRowsOf = async (writer: RoleEndpoint, writerAuthor: string, id: string, x: number) =>
	(await writer.projectionAudit()).operations.filter(
		({ author, operation }) => author === writerAuthor && operation.id === id && operation.x === x
	).length;

const writerAuthorOf = async (writer: RoleEndpoint) => {
	const vertices = (await writer.acceptedVertices?.()) ?? [];
	const own = vertices.find((vertex) => vertex.operation.includes("own-"));
	if (own === undefined) throw new Error("the writer has no own vertex yet");
	return own.author;
};

it("a member's own displaced moves stay in its view across the install that displaces them, newest placement last", async () => {
	const restore = await installEnvironment("node", () => undefined);
	const directory = mkdtempSync(join(tmpdir(), "own-move-overlay-displaced-"));
	directories.push(directory);
	try {
		const { creator, writer } = await openPair(directory);
		const wire = successorWire(() => [creator, writer] as const);
		const rows = rowWire(creator, writer);
		const ordinal = { next: 0 };
		try {
			const first = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(first);
			await rows.toWriter();
			// Two placements of one block and one of another. Their rows never reach the creator in this
			// epoch: the creator closes it without them, and the install displaces them.
			const placed: { at: number; move: Placement }[] = [];
			for (const move of [placement("own-a", 1), placement("own-a", 2), placement("own-b", 3)]) {
				const result = await need(writer.issueMove, "issueMove").call(writer, move);
				expect(result, `the member's placement ${move.id} at x=${move.x} is accepted`).toEqual({ ok: true });
				placed.push({ at: performance.now(), move });
			}
			const writerAuthor = await writerAuthorOf(writer);
			const second = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(second);
			// The install's drain replaces the displaced moves in the new epoch, in author order.
			await waitFor(
				"the member's replacements",
				async () => [
					await ownRowsOf(writer, writerAuthor, "own-a", 2),
					await ownRowsOf(writer, writerAuthor, "own-b", 3),
				],
				(counts) => counts.every((count) => count > 0)
			);
			// The replacements reach the creator; the next epoch settles them.
			await rows.toCreator();
			const third = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(third);
			await sleep(500);
			const observed = await reverts(writer, placed);
			expect(observed.emissions, "the member rendered views through the install").toBeGreaterThan(3);
			expect(observed.violations, `the member's view (${observed.source}) never reverts its own blocks`).toEqual([]);
			for (const role of [creator, writer])
				expect(
					await need(role.authoritativeAudit, "authoritativeAudit").call(role),
					"the authoritative projection is the application's, over authenticated rows only"
				).toMatchObject({
					missingInput: 0,
					predictedInInput: 0,
					mismatches: 0,
				});
			// Convergence: both replicas hold the same authoritative state.
			expect(await writer.state()).toBe(await creator.state());
		} finally {
			await wire.stop();
		}
	} finally {
		restore();
	}
}, 300_000);

it("a member's kept move is in its view from the moment the policy keeps it until it lands", async () => {
	const restore = await installEnvironment("node", () => undefined);
	const directory = mkdtempSync(join(tmpdir(), "own-move-overlay-kept-"));
	directories.push(directory);
	try {
		const { creator, writer } = await openPair(directory);
		const wire = successorWire(() => [creator, writer] as const);
		const rows = rowWire(creator, writer);
		const ordinal = { next: 0 };
		try {
			const first = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(first);
			await rows.toWriter();
			const placed: { at: number; move: Placement }[] = [];
			const accepted = placement("own-k", 4);
			expect(await need(writer.issueMove, "issueMove").call(writer, accepted)).toEqual({ ok: true });
			placed.push({ at: performance.now(), move: accepted });
			await rows.toCreator();
			// The creator becomes unreachable: the member is read-only and its rollover policy keeps the
			// next placement of the block (V3RoomReadOnly) instead of issuing it.
			await need(writer.setPeerConnected, "setPeerConnected").call(writer, false);
			const kept = placement("own-k", 5);
			const refusal = await need(writer.issueMove, "issueMove").call(writer, kept);
			expect(refusal, "the policy keeps the move while the creator is unreachable").toMatchObject({
				ok: false,
				name: "V3RoomReadOnly",
			});
			placed.push({ at: performance.now(), move: kept });
			await sleep(300);
			// The creator is back; the room installs a later epoch and the policy offers the kept move again.
			await need(writer.setPeerConnected, "setPeerConnected").call(writer, true);
			const second = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(second);
			const writerAuthor = await writerAuthorOf(writer);
			await waitFor(
				"the kept move's row",
				async () => {
					await rows.toWriter();
					return ownRowsOf(writer, writerAuthor, "own-k", 5);
				},
				(count) => count > 0
			);
			await sleep(300);
			const observed = await reverts(writer, placed);
			expect(observed.violations, `the member's view (${observed.source}) shows its kept move`).toEqual([]);
			expect(await need(writer.authoritativeAudit, "authoritativeAudit").call(writer)).toMatchObject({
				missingInput: 0,
				predictedInInput: 0,
				mismatches: 0,
			});
		} finally {
			await wire.stop();
		}
	} finally {
		restore();
	}
}, 300_000);

it("with presentation on, staged moves over displaced and kept own moves never show a revert, and the view's layers overlap", async () => {
	// Both speculative paths at once (one view, docs/realtime-latency/tracks/47-own-move-overlay): the
	// own-move view's displaced and kept moves, and presentation's pending staged moves as its tail.
	const restore = await installEnvironment("node", () => undefined);
	const directory = mkdtempSync(join(tmpdir(), "own-move-overlay-cross-"));
	directories.push(directory);
	try {
		const { creator, writer } = await openPair(directory, { presentation: () => undefined });
		const wire = successorWire(() => [creator, writer] as const);
		const rows = rowWire(creator, writer);
		const ordinal = { next: 0 };
		try {
			const first = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(first);
			await rows.toWriter();
			const placed: { at: number; move: Placement }[] = [];
			// Accepted, never reaching the creator in this epoch: displaced by the next install.
			for (const move of [placement("own-a", 1), placement("own-a", 2), placement("own-b", 3)]) {
				expect(await need(writer.issueMove, "issueMove").call(writer, move)).toEqual({ ok: true });
				placed.push({ at: performance.now(), move });
			}
			const writerAuthor = await writerAuthorOf(writer);
			// Kept by the rollover policy while the creator is unreachable; offered again after the install.
			await need(writer.setPeerConnected, "setPeerConnected").call(writer, false);
			const kept = placement("own-k", 5);
			expect(await need(writer.issueMove, "issueMove").call(writer, kept)).toMatchObject({
				ok: false,
				name: "V3RoomReadOnly",
			});
			placed.push({ at: performance.now(), move: kept });
			await need(writer.setPeerConnected, "setPeerConnected").call(writer, true);
			const second = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(second);
			// Right after the install, while the displaced moves wait for their replacements and the kept
			// move for its offer: a burst of staged moves, one a newer placement of a displaced block.
			const staged = [placement("own-a", 4), placement("own-p", 6), placement("own-a", 7)];
			const issueStaged = need(writer.issueStaged, "issueStaged");
			const shown = await Promise.all(staged.map((move) => issueStaged.call(writer, move)));
			for (const [index, move] of staged.entries()) {
				expect(shown[index]?.shown, `the staged ${move.id} at x=${move.x} is shown before it is durable`).toBe(true);
				placed.push({ at: need(shown[index], "shown").at, move });
			}
			expect(
				(await need(writer.stagedSettled, "stagedSettled").call(writer)).map(({ ok }) => ok),
				"every staged move is accepted durably (no typed refusal in this run)"
			).toEqual([true, true, true]);
			await waitFor(
				"the member's replacements, kept offer and staged rows",
				async () => {
					await rows.toWriter();
					return [
						await ownRowsOf(writer, writerAuthor, "own-b", 3),
						await ownRowsOf(writer, writerAuthor, "own-k", 5),
						await ownRowsOf(writer, writerAuthor, "own-a", 7),
						await ownRowsOf(writer, writerAuthor, "own-p", 6),
					];
				},
				(counts) => counts.every((count) => count > 0)
			);
			await rows.toCreator();
			const third = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(third);
			await sleep(500);
			const views = await need(writer.views, "views").call(writer);
			// The layers really overlapped: some view folded the speculative tail over own-move rows.
			const layered = views.emissions.filter((view) => view.speculative.length > 0 && view.predicted.length > 0);
			expect(layered.length, "a view composed staged moves over displaced or kept own moves").toBeGreaterThan(0);
			const observed = await reverts(writer, placed);
			expect(observed.violations, `the member's view (${observed.source}) never reverts its own blocks`).toEqual([]);
			// The last view and the authoritative state agree on the newest placements.
			const last = need(views.emissions.at(-1), "last view").blocks;
			for (const [id, x] of [
				["own-a", 7],
				["own-b", 3],
				["own-k", 5],
				["own-p", 6],
			] as const)
				expect(last.find((block) => block.id === id)?.x, `the last view shows ${id} at x=${x}`).toBe(x);
			for (const role of [creator, writer])
				expect(await need(role.authoritativeAudit, "authoritativeAudit").call(role)).toMatchObject({
					missingInput: 0,
					predictedInInput: 0,
					mismatches: 0,
				});
			expect(await writer.state()).toBe(await creator.state());
		} finally {
			await wire.stop();
		}
	} finally {
		restore();
	}
}, 300_000);

it("a projector that throws on the view input is reported typed; the view falls back and the authoritative projection is unaffected", async () => {
	const restore = await installEnvironment("node", () => undefined);
	const directory = mkdtempSync(join(tmpdir(), "own-move-overlay-throw-"));
	directories.push(directory);
	try {
		const { creator, writer } = await openPair(directory, { viewProjectorThrows: true });
		const wire = successorWire(() => [creator, writer] as const);
		const rows = rowWire(creator, writer);
		const ordinal = { next: 0 };
		try {
			const first = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(first);
			await rows.toWriter();
			for (const move of [placement("own-t", 1), placement("own-u", 2)])
				expect(await need(writer.issueMove, "issueMove").call(writer, move)).toEqual({ ok: true });
			const writerAuthor = await writerAuthorOf(writer);
			// The install displaces both: the view input has them, and the projector refuses it.
			const second = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(second);
			await waitFor(
				"the member's replacements",
				async () => [
					await ownRowsOf(writer, writerAuthor, "own-t", 1),
					await ownRowsOf(writer, writerAuthor, "own-u", 2),
				],
				(counts) => counts.every((count) => count > 0)
			);
			await rows.toCreator();
			const third = await rollCreator(creator, rows.toWriter, ordinal);
			await wire.caughtUp(third);
			await sleep(500);
			const diagnostics = await need(writer.diagnostics, "diagnostics").call(writer);
			const refused = diagnostics.filter((event) => event.kind === "view-projection-refused");
			expect(refused.length, "the projector's refusal of the view input is reported").toBeGreaterThan(0);
			for (const event of refused) expect(event.reason).toBe("TypeError: fixture projector refuses the overlay rows");
			expect(
				refused.map(({ operation }) => (operation as { id: string }).id),
				"each refused move once"
			).toEqual(["own-t", "own-u"]);
			// The view still renders (the authoritative projection) and the session never failed.
			expect((await need(writer.views, "views").call(writer)).source).toBe("view");
			expect(await need(writer.authoritativeAudit, "authoritativeAudit").call(writer)).toMatchObject({
				missingInput: 0,
				predictedInInput: 0,
				mismatches: 0,
			});
			expect(await writer.state()).toBe(await creator.state());
		} finally {
			await wire.stop();
		}
	} finally {
		restore();
	}
}, 300_000);
