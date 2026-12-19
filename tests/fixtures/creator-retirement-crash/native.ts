/* eslint-disable @typescript-eslint/explicit-function-return-type -- Native probe inference. */
// Shared cases and helpers of tests/creator-retirement-crash-native.part*.test.ts: the suite is split into part
// files (tests moved unchanged) so each fits one 10-minute Test Packages shard (row 271).

import { decodeCanonical } from "@ts-drp/canonical";
import type { SnapshotChunkProtocolPort } from "@ts-drp/network/snapshot-transfer";
import { decodeAheRetirementControl } from "@ts-drp/storage";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";

import { createNodeRoomHeadAuthority } from "../../../packages/storage-node/src/room-head.js";
import {
	takeDurableWorkerCommit,
	watchDurableWorkerCommits,
} from "../../../packages/storage-node/src/test-instrumentation.js";
import { nodeHostFor } from "../track-m-apps/app-long-room.js";
import { openRole } from "../track-m-apps/long-room-core.js";
import { fromBase64, type RoleEndpoint, type WireRow } from "../track-m-apps/long-room-driver.js";

// Durability E (row 200): the creator's live journal commits on the durable worker. Its commits reach the commit
// hook through the worker's commit watch (the worker pauses right after each COMMIT until the hook ran on this
// thread), and this thread's hook takes any paused worker commit before it runs a statement, so k counts the
// same creator commits, in their true order, and the kill lands right after the k-th whichever thread ran it.

// fix/browser-rollover-member-stall, box m39 (red-cold at d2100df7 failed once, in 11.5 s, with
// "creator snapshot role reconciliation refused: chain-invalid"; m42 passed it 3/3). That check is the
// creator's closed-retirement law: a durable ACTIVE AHE retirement preparation must re-derive the same
// source and decision digests from the census when it resumes. red-cold kills the whole process (the
// creator too) at a member's drain signature, which lands inside the creator's recovery maintenance at
// a varying point; the DIAGC probes of the passing runs show the kill landing just after a maintenance
// pass began, before its preparation (no active preparation at the kill, none seen on reopen).
//
// This RED kills the CREATOR deterministically inside that window: SIGKILL right after a real SQLite
// COMMIT of the creator, counted from the COMMIT that saved a fresh ACTIVE retirement preparation in its
// AHE store (k = 0: that commit; k = n: the n-th creator commit after it while the preparation is still
// active, any store; if that preparation ends first, the count goes on in the next active window).
// Nothing native is mocked. The same directory reopens; the creator must resume or
// redo the interrupted retirement, keep closing epochs, the member must follow, and every acknowledged
// member move must be admitted by the creator exactly once (counted by admitted row, not by move id) with
// equal states. The kill takes the whole process, the writer too: a move whose issue() had not settled is
// expected once if its row is committed in the writer's outbox and never otherwise
// (packages/node/formal/creator-crash-admission-accounting.qnt, the FIXED oracle). No rule-R deferral is set up: the
// member is plain, so the outcome does not depend on the cold-reopen settlement path.
export const INNER = process.env.RUN_CREATOR_RETIREMENT_CRASH === "1";
// The part file that holds the inner test every SIGKILL case forks (`vitest run <it>` with RUN_CREATOR_RETIREMENT_CRASH=1).
export const INNER_TEST_FILE = fileURLToPath(
	new URL("../../creator-retirement-crash-native.part1.test.ts", import.meta.url)
);
export const EDGES = [0, 1, 2, 3, 4, 5] as const;
// Epochs closed and followed before the hook arms (the creator's maintenance retires older epochs from
// epoch 3 on, as in red-cold's death at creator epoch 4).
export const WARM = 3;
// The child gives up (edge not reached) after this many epochs.
export const MAX_EPOCHS = 14;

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
	if (!INNER) for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

export type RowValue = { epoch: number; author: string; authorSequence: number; operation: Record<string, unknown> };
/**
 *
 * @param row
 */
export const rowValue = (row: WireRow) => decodeCanonical(fromBase64(row.preimage)) as RowValue;
/**
 *
 * @param ms
 */
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 *
 * @param operation
 */
export const movesOf = (operation: unknown): string[] => {
	if (operation === null || typeof operation !== "object") return [];
	const id = Reflect.get(operation, "id");
	if (typeof id === "string") return [id];
	const entries = Reflect.get(Reflect.get(operation, "batch") ?? {}, "entries");
	return Array.isArray(entries) ? entries.flatMap((entry) => movesOf(Reflect.get(entry, "operation"))) : [];
};
// Block ids in a role's projected Grid state (examples/grid/src/v3-zone.ts canonicalZoneStateBytes:
// blocks are kept sorted by id, one per id). The reopened projection is rebuilt from the role's durable
// stores, so this is the durable record of every admitted move.
/**
 *
 * @param role
 */
export const creatorBlocks = async (role: RoleEndpoint): Promise<string[]> => {
	const state = decodeCanonical(Buffer.from(await role.state(), "hex")) as { blockChunks: { id?: unknown }[][] };
	return state.blockChunks
		.flat()
		.map((block) => String(block.id))
		.sort();
};
// The creator's native files (tests/fixtures/track-m-apps/app-long-room.ts sqliteFile; the AHE owner
// opens "<name>--ahe").
export const FAMILIES = ["ahe", "issuance", "journal", "snapshots", "signing"] as const;
export const creatorFiles = new Map(
	FAMILIES.flatMap((family) =>
		["creator", "creator--ahe"].map(
			(name) =>
				[
					createHash("sha256")
						.update(JSON.stringify([family, name]))
						.digest("hex"),
					family,
				] as const
		)
	)
);
/**
 *
 * @param location
 */
export const creatorFamily = (location: string | null) =>
	location === null ? undefined : creatorFiles.get(basename(location).slice(0, 64));

// node:sqlite DatabaseSync.location() (present at runtime; absent from this @types/node).
/**
 *
 * @param database
 */
export const locationOf = (database: DatabaseSync) => (database as unknown as { location(): string | null }).location();

/**
 *
 * @param directory
 * @param reopen
 */
export async function openPair(directory: string, reopen: boolean) {
	const options = {
		app: "grid" as const,
		host: "node" as const,
		recipient: "writer" as const,
		creatorLull: false,
		epochs: 1,
		moves: 1,
		chatFormat: "shared" as const,
		rollover: "app" as const,
	};
	const env = {
		host: nodeHostFor("node", directory, reopen),
		unique: directory,
		track,
		openFloor: (role: string) =>
			createNodeRoomHeadAuthority({
				filename: join(directory, `${role}-external-floor.sqlite`),
				initialization: { kind: reopen ? ("reopen" as const) : ("create" as const) },
			}),
	};
	const creator = await openRole(options, 0, env);
	const writer = await openRole(options, 1, {
		...env,
		relay: (request: string) => creator.dispatch(request),
	});
	return { creator, writer };
}

/**
 *
 * @param creator
 * @param writer
 */
export function rowWire(creator: RoleEndpoint, writer: RoleEndpoint) {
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

/**
 *
 * @param creator
 * @param carry
 * @param ordinal
 * @param ordinal.next
 */
export async function rollCreator(creator: RoleEndpoint, carry: () => Promise<void>, ordinal: { next: number }) {
	const before = (await creator.rollover?.())?.epoch ?? 0;
	for (;;) {
		await creator.issue(0, ordinal.next++);
		await carry();
		const epoch = (await creator.rollover?.())?.epoch ?? 0;
		if (epoch > before) return epoch;
	}
}

/**
 *
 * @param label
 * @param read
 * @param done
 * @param timeoutMs
 */
export async function waitFor<T>(
	label: string,
	read: () => Promise<T>,
	done: (value: T) => boolean,
	timeoutMs = 120_000
) {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (done(value)) return value;
		if (performance.now() > deadline) throw new Error(`${label}: timed out at ${JSON.stringify(value).slice(0, 3000)}`);
		await sleep(50);
	}
}

export type Death = {
	edge: number;
	family: string;
	creatorEpoch: number;
	writerAuthor: string;
	ids: string[];
	nextMove: number;
	ordinal: number;
	preparation: { sourceProofDigest: string; decisionDigest: string; throughEpoch: unknown };
	creatorAdmitted: string[];
	// The child's in-memory record of the creator's admissions as [move id, row digest] pairs (stale by
	// design: admission is asynchronous).
	creatorAdmittedRows: [string, string][];
	// Member moves whose writer.issue() settled before the kill (acknowledged).
	resolved: string[];
	// The member move whose writer.issue() was called and had not settled at the kill, if any: the kill
	// takes the whole process, so its row is either committed in the writer's outbox or never signed.
	inFlight: string | null;
};

/**
 * Installs the commit hook: tracks the creator AHE store's retirement control as each transaction
 * commits, and calls `kill` after the k-th creator COMMIT counted from the commit that saved a fresh
 * active preparation.
 * @param edge - k.
 * @param armed - Whether the hook may fire now.
 * @param kill - Called synchronously after the chosen COMMIT returned.
 * @returns The restore function.
 */
export function installCommitHook(
	edge: number,
	armed: () => boolean,
	kill: (family: string, preparation: Death["preparation"]) => void
) {
	const prepare = DatabaseSync.prototype.prepare,
		run = StatementSync.prototype.run,
		exec = DatabaseSync.prototype.exec;
	const statements = new WeakMap<StatementSync, { database: DatabaseSync; sql: string }>();
	// Per AHE connection: the control written in its open transaction (undefined: none written).
	const staged = new WeakMap<DatabaseSync, { active: Death["preparation"] | null }>();
	const state = { active: null as Death["preparation"] | null, count: -1 };
	DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
		const statement = prepare.call(this, sql);
		statements.set(statement, { database: this, sql });
		return statement;
	} as typeof DatabaseSync.prototype.prepare;
	StatementSync.prototype.run = function (this: StatementSync, ...args: unknown[]) {
		const result = (run as (...values: unknown[]) => ReturnType<typeof run>).apply(this, args);
		const source = statements.get(this);
		if (
			source !== undefined &&
			/retirement_controls/.test(source.sql) &&
			creatorFamily(locationOf(source.database)) === "ahe"
		) {
			const record = /^\s*UPDATE/i.test(source.sql) ? args[0] : args[1];
			if (record instanceof Uint8Array) {
				const decoded = decodeAheRetirementControl(record);
				if (decoded.ok) {
					const active = decoded.value.active;
					staged.set(source.database, {
						active:
							active === null
								? null
								: {
										sourceProofDigest: active.preparation.sourceProofDigest,
										decisionDigest: active.preparation.decisionDigest,
										throughEpoch: Reflect.get(active.preparation, "throughEpoch") ?? null,
									},
					});
				}
			}
		}
		return result;
	} as typeof StatementSync.prototype.run;
	// One creator COMMIT returned (on this thread, or on the durable worker: no AHE control is staged there).
	const committed = (family: string, database: DatabaseSync | undefined): void => {
		const wasActive = state.active;
		const written = database === undefined ? undefined : staged.get(database);
		if (database !== undefined) staged.delete(database);
		if (written !== undefined) state.active = written.active;
		if (!armed()) return;
		if (state.count < 0) {
			// A fresh preparation: the control turned active in this commit.
			if (wasActive === null && state.active !== null) state.count = 0;
		} else if (wasActive !== null) state.count++;
		const preparation = wasActive ?? state.active;
		if (state.count === edge && preparation !== null) kill(family, preparation);
	};
	watchDurableWorkerCommits((commit) => {
		const family = creatorFamily(commit.location);
		if (family !== undefined) committed(family, undefined);
	});
	DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
		takeDurableWorkerCommit();
		const family = creatorFamily(locationOf(this));
		const result = exec.call(this, sql);
		if (family === undefined) return result;
		if (/ROLLBACK/i.test(sql)) staged.delete(this);
		if (!(sql === "COMMIT" || sql.endsWith("COMMIT"))) return result;
		committed(family, this);
		return result;
	} as typeof DatabaseSync.prototype.exec;
	return () => {
		DatabaseSync.prototype.prepare = prepare;
		StatementSync.prototype.run = run;
		DatabaseSync.prototype.exec = exec;
	};
}
