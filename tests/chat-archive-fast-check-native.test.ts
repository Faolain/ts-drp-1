/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import {
	type ArchivePolicy,
	CAPACITY,
	closeCreatorRooms,
	creatorRoom,
	directoryFor,
	LIMITS,
	openNodeArchive,
	preserveArchive,
	readArchive,
	rollover,
	type Scope,
	type Store,
} from "./fixtures/canvas-chat-lull/creator-archive-room.js";
import { closeLongRooms, type LongRoomOptions, runLongRoom } from "./fixtures/canvas-chat-lull/node-long-room.js";
import * as closedRollbackData from "../packages/node/src/internal/creator-closed-rollback-data.js";

// Before it accepts a message, a creator proves the epoch can still be closed, adopted, cleaned up and archived
// within its fixed limits, and durably reserves the archive space that takes. That proof has a fast form and a
// slow one. Every shipped Chat creator keeps a live archive, and until this test an archive forced the slow form
// on every message.
//
// The slow proof is the reference. `judgeBySlowProof` runs the fast proof in full on each real message, records
// its answer and then declines it, so the slow proof decides the same message in the same state.

afterEach(async () => {
	vi.restoreAllMocks();
	await closeCreatorRooms();
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

type Declaration = Parameters<Store["reserveCapacity"]>[0];
interface Quote {
	readonly epoch: number;
	readonly path: string;
	readonly planEffect: string | null;
	readonly received: boolean;
}
const quoteOf = (event: Readonly<Record<string, unknown>>): Quote | undefined =>
	event.kind !== "creator-issuance-quote"
		? undefined
		: {
				epoch: Number(event.epoch),
				path: String(event.path),
				planEffect: event.planEffect as string | null,
				received: Boolean(event.received),
			};
const archiveOpener =
	(policy: ArchivePolicy, wrap: (store: Store) => Store = (store) => store) =>
	(directory: string) =>
	(scope: Scope) =>
		Promise.resolve({
			store: wrap(openNodeArchive(directory, scope, policy.capacity)),
			limits: policy.limits ?? LIMITS,
			schemaVersion: policy.schemaVersion ?? (2 as const),
		});
/** A two-writer Chat room of the format the page signs for new rooms. */
const ROOM: LongRoomOptions = Object.freeze({
	app: "chat",
	chatFormat: "v7",
	host: "node",
	recipient: "writer",
	bound: "shipped",
	epochs: 6,
	moves: 3,
	lullMoves: 0,
	reopenAfter: 4,
});

it("a Chat creator with its archive proves ordinary messages the same fast way as one without", async () => {
	const quotesOf = async (archive: boolean): Promise<readonly Quote[]> => {
		const quotes: Quote[] = [];
		await runLongRoom(ROOM, {
			...(archive ? { creatorArchive: archiveOpener({}) } : {}),
			onEvent: (role, event) => {
				const quote = quoteOf(event);
				if (role === "creator" && quote !== undefined) quotes.push(quote);
			},
		});
		return quotes;
	};
	const without = await quotesOf(false);
	const withArchive = await quotesOf(true);
	const ordinary = withArchive.filter((quote) => quote.planEffect === null);
	const summary = JSON.stringify(withArchive);
	for (const received of [false, true])
		expect(
			ordinary.filter((quote) => quote.received === received && quote.path === "incremental").length,
			summary
		).toBeGreaterThanOrEqual(15);
	expect(withArchive).toEqual(without);
}, 900_000);

interface Judged {
	/** The fast proof's answer, when it would have accepted. */
	fast?: Readonly<{ envelope: number; declaration: Declaration }>;
	slow?: Readonly<{ envelope: number; declaration?: Declaration }>;
}
/** Every message the fast proof judged from now on, each then decided by the slow proof on the same state. */
function judgeBySlowProof(): Judged[] {
	const judged: Judged[] = [];
	const reserve = closedRollbackData.reserveCreatorOrdinaryFinishingCapacity;
	vi.spyOn(closedRollbackData, "reserveCreatorOrdinaryFinishingCapacity").mockImplementation(async (...input) => {
		const row: Judged = {};
		judged.push(row);
		const answer = await reserve(...input);
		if (answer !== undefined) {
			if (answer.archiveDeclaration === undefined) throw new TypeError("the fast proof sized no archive");
			row.fast = {
				envelope: Math.max(...answer.fullFutureProofEnvelopeByteLengths),
				declaration: answer.archiveDeclaration,
			};
		}
		return undefined;
	});
	const compose = closedRollbackData.readProspectiveCreatorMaintenancePrefixesForSizing;
	vi.spyOn(closedRollbackData, "readProspectiveCreatorMaintenancePrefixesForSizing").mockImplementation(
		async (...input) => {
			const answer = await compose(...input);
			const row = judged.at(-1);
			if (answer.ok && row !== undefined && row.slow === undefined && input[0].planEffect === undefined)
				row.slow = { envelope: Math.max(...answer.fullFutureProofEnvelopeByteLengths) };
			return answer;
		}
	);
	return judged;
}
/** Records what the slow proof reserves for the message it is deciding. */
const recordReservations =
	(judged: Judged[]) =>
	(store: Store): Store => ({
		...store,
		reserveCapacity: async (declaration) => {
			const promise = await store.reserveCapacity(declaration);
			const row = judged.at(-1);
			if (row?.slow !== undefined && row.slow.declaration === undefined) row.slow = { ...row.slow, declaration };
			return promise;
		},
	});
const BOUND = ["artifactBytes", "artifactCount", "indexEntries", "maxArtifactBytes"] as const;
/** The fast proof never needs less than the slow one: a larger future, the same append and a slightly larger fence. */
function expectFastCovers(row: Judged): void {
	const { fast, slow } = row;
	if (fast === undefined || slow?.declaration === undefined) throw new TypeError("the message was not judged twice");
	expect(fast.envelope).toBeGreaterThanOrEqual(slow.envelope);
	const { continuation: fastFence, ...fastRest } = fast.declaration;
	const { continuation: slowFence, ...slowRest } = slow.declaration;
	expect(fastRest).toEqual(slowRest);
	for (const field of BOUND) expect(fastFence[field]).toBeGreaterThanOrEqual(slowFence[field]);
	expect(fastFence.artifactBytes - slowFence.artifactBytes).toBeLessThanOrEqual(FENCE_SLACK_BYTES);
}

/** A small deterministic generator, so a failing history can be run again by its seed. */
function seeded(seed: number): (below: number) => number {
	let state = Math.imul(seed, 2_654_435_761) >>> 0;
	return (below) => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return Math.floor((state / 0x1_0000_0000) * below);
	};
}
it.each([1, 2, 3, 4, 5, 6, 7, 8])(
	"whatever the fast proof accepts, the slow proof accepts with no larger need (random history %i)",
	async (seed) => {
		const random = seeded(seed);
		const policy: ArchivePolicy = {
			limits: {
				maxSegmentBytes: [16_384, 65_536][random(2)] as number,
				maxRecordsPerSegment: [5, 9, 4096][random(3)] as number,
				chunkBytes: [1024, 4096, 16_384][random(3)] as number,
				maxChunks: 64,
				maxSegments: 64,
			},
			schemaVersion: random(2) === 0 ? 1 : 2,
			capacity: { ...CAPACITY, maxControlBytes: [16_384, 65_536][random(2)] as number },
		};
		const judged = judgeBySlowProof();
		const lengths = new Map<string, number>();
		await runLongRoom(
			{
				...ROOM,
				epochs: 3 + random(4),
				moves: 1 + random(5),
				lullMoves: random(2),
				// A member reopened before its first lull has no signing file for this host's strict reopen.
				reopenAfter: 2 + random(3),
				lullEvery: 1 + random(2),
			},
			{
				creatorArchive: archiveOpener(policy, recordReservations(judged)),
				chatText: (...message) => {
					const key = message.join("-");
					const length = lengths.get(key) ?? 1 + random(160);
					lengths.set(key, length);
					return "x".repeat(length);
				},
			}
		);
		const accepted = judged.filter((row) => row.fast !== undefined);
		process.stdout.write(
			`CHAT_ARCHIVE_DIFFERENTIAL ${JSON.stringify({
				seed,
				...policy.limits,
				schema: policy.schemaVersion,
				judged: judged.length,
				accepted: accepted.length,
				slack: Math.max(...accepted.map(({ fast, slow }) => (fast?.envelope ?? 0) - (slow?.envelope ?? 0))),
			})}\n`
		);
		expect(accepted.length).toBeGreaterThan(0);
		for (const row of accepted) expectFastCovers(row);
	},
	900_000
);

it("at the proof's own limits the fast proof stops first and the slow proof still decides", async () => {
	let control: number | undefined;
	let slowDeclaration: Declaration | undefined;
	const judged = judgeBySlowProof();
	const room = await creatorRoom(
		directoryFor("limits"),
		{
			wrap: (store) => ({
				...store,
				// A larger control record makes the archive's own work larger, in both proofs.
				inspect: async () => {
					const status = await store.inspect();
					return control === undefined ? status : { ...status, maxControlByteLength: control };
				},
				// A probe ends here, where the slow proof has accepted: nothing is written, so every probe
				// judges the same message on the same state.
				reserveCapacity: (declaration) => {
					if (control === undefined) return store.reserveCapacity(declaration);
					slowDeclaration = declaration;
					return Promise.reject(new Error("probe"));
				},
			}),
		},
		{ chatFormat: "v7" }
	);
	for (const epoch of [0, 1]) await rollover(room.role, epoch);
	/** Who would accept the next message when the archive's control records may be this large. */
	const at = async (bytes: number) => {
		control = bytes;
		judged.length = 0;
		slowDeclaration = undefined;
		await expect(room.role.issue(2, 0)).rejects.toThrow();
		control = undefined;
		// With no row the archive's work was too large even to prepare the fast proof, which is its refusal.
		const row = judged[0];
		if (row?.fast !== undefined) {
			expect(slowDeclaration, `the slow proof refused what the fast one accepts at ${bytes}`).toBeDefined();
			expectFastCovers({
				fast: row.fast,
				slow: { envelope: row.slow?.envelope ?? Number.NaN, declaration: slowDeclaration },
			});
		}
		return { fast: row?.fast !== undefined, slow: slowDeclaration !== undefined };
	};
	// Any numerical decline leaves the fast proof unprepared until the next epoch, so its limit is walked up to.
	let fast = 0;
	for (let bytes = CAPACITY.maxControlBytes; (await at(bytes)).fast; bytes += 1024) fast = bytes;
	let slow = fast,
		refused = 4_194_304;
	expect((await at(slow)).slow).toBe(true);
	expect((await at(refused)).slow).toBe(false);
	while (refused - slow > 1) {
		const middle = Math.floor((slow + refused) / 2);
		if ((await at(middle)).slow) slow = middle;
		else refused = middle;
	}
	process.stdout.write(`CHAT_ARCHIVE_LIMITS ${JSON.stringify({ fast, slow })}\n`);
	expect(fast).toBeGreaterThan(CAPACITY.maxControlBytes);
	expect(fast).toBeLessThan(slow);
	// The room is unharmed: it sends, closes and archives, and its next epoch is judged by the fast proof again.
	await rollover(room.role, 2);
	judged.length = 0;
	await rollover(room.role, 3);
	expect(judged.map((row) => row.fast !== undefined)).toEqual([true, true]);
	await room.close();
}, 900_000);

const sentIn = (epoch: number, count: number) => Array.from({ length: count }, (_, index) => `m-0-${epoch}-${index}`);

/** The fast proof reserves the next fence at its upper bound, this much above the slow proof's. */
const FENCE_SLACK_BYTES = 1456;
it("a nearly full archive refuses at most the fence's slack earlier, and archives all it accepted", async () => {
	/** Fills one archive; returns what was accepted in the epoch it filled up. */
	const fill = async (label: string, slowOnly: boolean, maxTotalEncodedBytes: number) => {
		let full = false;
		const directory = directoryFor(label);
		const policy: ArchivePolicy = { capacity: { ...CAPACITY, maxTotalEncodedBytes } };
		const paths: string[] = [];
		if (slowOnly) judgeBySlowProof();
		const room = await creatorRoom(
			directory,
			{
				chatText: () => "x".repeat(40),
				wrap: (store) => ({
					...store,
					reserveCapacity: (declaration) =>
						store.reserveCapacity(declaration).catch((error: unknown) => {
							full = String(error).includes("ARCHIVE_CAPACITY");
							throw error;
						}),
				}),
				event: (event) => {
					const quote = quoteOf(event);
					if (quote?.planEffect === null) paths.push(quote.path);
				},
			},
			{ ...policy, chatFormat: "v7" }
		);
		await rollover(room.role, 0);
		let accepted = 0;
		let refusal = "";
		while (refusal === "" && accepted < 11)
			await room.role.issue(1, accepted).then(
				() => accepted++,
				(error: unknown) => (refusal = String(error))
			);
		expect(refusal, "the message was refused").not.toBe("");
		expect(full, "by the archive").toBe(true);
		await room.role.seal(1);
		await room.role.adopt();
		await room.close();
		vi.restoreAllMocks();
		expect((await readArchive(directory, room.scope(), policy)).messages).toEqual(
			[...sentIn(0, 2), ...sentIn(1, accepted)].sort()
		);
		return { accepted, paths };
	};
	// One message takes about 700 bytes: from room for a few to room for most of an epoch.
	for (const total of [26_350, 27_050, 27_750, 28_450, 29_150]) {
		const slow = await fill("full-slow", true, total);
		const fast = await fill("full-fast", false, total);
		const roomier = await fill("full-roomier", false, total + FENCE_SLACK_BYTES);
		process.stdout.write(
			`CHAT_ARCHIVE_FULL ${JSON.stringify({ total, slow: slow.accepted, fast: fast.accepted, roomier: roomier.accepted })}\n`
		);
		expect(fast.paths).toContain("incremental");
		expect(fast.accepted).toBeLessThanOrEqual(slow.accepted);
		expect(roomier.accepted).toBeGreaterThanOrEqual(slow.accepted);
	}
}, 900_000);

it("an epoch too large for one archive segment falls back to the slow proof, and the next epoch is fast again", async () => {
	const directory = directoryFor("segments");
	const policy: ArchivePolicy = { limits: { ...LIMITS, maxRecordsPerSegment: 5 } };
	const paths: string[] = [];
	const room = await creatorRoom(
		directory,
		{
			event: (event) => {
				const quote = quoteOf(event);
				if (quote?.planEffect === null) paths.push(quote.path);
			},
		},
		{ ...policy, chatFormat: "v7" }
	);
	await rollover(room.role, 0);
	const sent = sentIn(0, 2);
	for (const epoch of [1, 2]) {
		paths.length = 0;
		for (let ordinal = 0; ordinal < 8; ordinal++) await room.role.issue(epoch, ordinal);
		sent.push(...sentIn(epoch, 8));
		expect(paths.slice(0, 3)).toEqual(["incremental", "incremental", "incremental"]);
		expect(paths.slice(-3)).toEqual(["cold", "cold", "cold"]);
		await room.role.seal(epoch);
		await room.role.adopt();
	}
	await room.close();
	expect((await readArchive(directory, room.scope(), policy)).messages).toEqual(sent.sort());
}, 900_000);

it("the archive is read again for every message, and one that is behind, busy or silent is never answered from memory", async () => {
	let answer: "real" | "pending" | "behind" | "silent" = "real";
	let inspections = 0,
		reservations = 0;
	const paths: string[] = [];
	const room = await creatorRoom(
		directoryFor("stale"),
		{
			event: (event) => {
				const quote = quoteOf(event);
				if (quote?.planEffect === null) paths.push(quote.path);
			},
			wrap: (store) => ({
				...store,
				reserveCapacity: (declaration) => {
					reservations++;
					return store.reserveCapacity(declaration);
				},
				inspect: async () => {
					inspections++;
					const status = await store.inspect();
					if (answer === "silent") throw Object.assign(new Error("ARCHIVE_CAPACITY"), { code: "ARCHIVE_CAPACITY" });
					if (answer === "pending") return { ...status, pending: { intentDigest: "0".repeat(64), prepared: true } };
					if (answer === "behind")
						return {
							...status,
							position: { ...status.position, root: "1".repeat(64), lastOrdinal: status.position.lastOrdinal - 1 },
						};
					return status;
				},
			}),
		},
		{ chatFormat: "v7" }
	);
	await rollover(room.role, 0);
	let ordinal = 0;
	for (const wrong of ["pending", "behind", "silent"] as const) {
		for (let index = 0; index < 2; index++) {
			const before = { inspections, reservations };
			await room.role.issue(1, ordinal++);
			expect(paths.at(-1)).toBe("incremental");
			expect(inspections).toBeGreaterThan(before.inspections);
			expect(reservations, "each message reserves for itself").toBe(before.reservations + 1);
		}
		answer = wrong;
		const before = reservations;
		await expect(room.role.issue(1, ordinal), wrong).rejects.toThrow();
		expect(reservations, wrong).toBe(before);
		answer = "real";
	}
	await room.role.issue(1, ordinal++);
	expect(paths.at(-1)).toBe("incremental");
	await room.role.seal(1);
	await room.role.adopt();
	await room.close();
}, 900_000);

it("a process killed at any point of a fast message reopens, keeps what was accepted and can still close", async () => {
	const directory = directoryFor("kill");
	const images = new Map<string, Readonly<{ at: string; directory: string }>>();
	const labels: string[] = [];
	const paths: string[] = [];
	let stage: string | undefined;
	// Every observer event and archive call is synchronous with the native writes around it, so copying the files
	// here gives exactly what a kill at this point leaves. Identical images are kept once.
	const capture = (at: string) => {
		if (stage === undefined) return;
		labels.push(`${stage}: ${at}`);
		const digest = createHash("sha256");
		for (const name of readdirSync(directory).sort())
			if (name.endsWith(".sqlite") || name.endsWith("-wal"))
				digest.update(name).update(readFileSync(join(directory, name)));
		const key = digest.digest("hex");
		if (!images.has(key)) images.set(key, { at: `${stage}: ${at}`, directory: preserveArchive(directory) });
	};
	const room = await creatorRoom(
		directory,
		{
			event: (event) => {
				if (stage !== undefined && event.kind === "creator-issuance-quote") paths.push(String(event.path));
				capture(String(event.kind));
			},
			wrap: (store) => ({
				...store,
				reserveCapacity: async (declaration) => {
					capture("before reserveCapacity");
					const promise = await store.reserveCapacity(declaration);
					capture("after reserveCapacity");
					return promise;
				},
			}),
		},
		{ chatFormat: "v7" }
	);
	await rollover(room.role, 0);
	const texts = 3;
	for (let ordinal = 0; ordinal < texts; ordinal++) {
		stage = `message ${ordinal}`;
		capture("start");
		await room.role.issue(1, ordinal);
		capture("accepted");
	}
	stage = undefined;
	const scope = room.scope();
	await room.close();
	expect(paths).toEqual(["incremental", "incremental", "incremental"]);
	const points = [...images.values()];
	process.stdout.write(`CHAT_ARCHIVE_FAST_KILL_POINTS ${JSON.stringify(points.map(({ at }) => at))}\n`);
	for (let ordinal = 0; ordinal < texts; ordinal++) {
		// Reserved first: the reservation returned before anything reported the message accepted.
		const reserved = labels.indexOf(`message ${ordinal}: after reserveCapacity`);
		expect(reserved).toBeGreaterThanOrEqual(0);
		expect(reserved).toBeLessThan(labels.indexOf(`message ${ordinal}: accepted`));
	}
	expect(points.some(({ at }) => at.endsWith("after reserveCapacity"))).toBe(true);
	for (const point of points) {
		try {
			const reopened = await creatorRoom(point.directory, {}, { chatFormat: "v7" });
			// A reservation whose message was never written is simply still there: the room sends, closes and archives.
			await reopened.role.issue(1, 7);
			await reopened.role.seal(1);
			await reopened.role.adopt();
			await rollover(reopened.role, 2);
			await reopened.close();
			const { messages } = await readArchive(point.directory, scope);
			const [, at, name] = /^message (\d+): (.*)$/u.exec(point.at) ?? [];
			const before = sentIn(1, Number(at));
			const during = `m-0-1-${at}`;
			const expected = [...sentIn(0, 2), ...before, "m-0-1-7", ...sentIn(2, 2)];
			if (name === "accepted") expected.push(during);
			else if (messages.includes(during)) {
				// Written but not yet reported: a reopened creator keeps it. Never at or before the reservation.
				expect(name).not.toMatch(/reserveCapacity|^start$/u);
				expected.push(during);
			}
			expect(messages).toEqual(expected.sort());
		} catch (cause) {
			throw new Error(`killed at ${point.at}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		}
	}
}, 1_800_000);
