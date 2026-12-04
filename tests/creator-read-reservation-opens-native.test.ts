import { afterEach, expect, it } from "vitest";

// Delta program C1 (packages/storage-node/formal/native-read-reservation-session-reuse.qnt; coordinator 2026-12-03:
// "the connection opened per move (0.55 ms, flat) in acquireNativeReadReservation"). A session-bound native read
// reservation owner (the live journal, the issuance store, the room head) opened a fresh private connection for every
// acquisition and closed it on release: SQLite open, PRAGMAs, custody enforcement and statement preparation again on
// every move.
//
// Counted (node:sqlite seams, forwarding unchanged): reservation acquisitions (the reservation's own check statement,
// `SELECT name FROM sqlite_schema LIMIT 1`, run inside its BEGIN IMMEDIATE) and how many of them ran on a connection
// never seen before (a fresh open), per store file, in the driver's moves stage. The bar at mature epochs: no fresh
// reservation connection per move; the first acquisition of each owner opens, later ones reuse.

const EPOCHS = Number(process.env.RESERVATION_EPOCHS ?? 6);
const MATURE_FROM = 4;
const CHECK = /^\s*SELECT\s+name\s+FROM\s+sqlite_schema\s+LIMIT\s+1\s*$/iu;

let stage = "setup";
let stageEpoch = 0;
const seen = new WeakSet<object>();
const statementConnection = new WeakMap<object, object>();
const acquisitions: { epoch: number; stage: string; store: string; fresh: boolean }[] = [];

const storeOf = (database: object): string => {
	try {
		const location = (database as { location?: () => string | null }).location?.() ?? "";
		const match = /drp-([a-z-]+)-v1\.sqlite$/u.exec(location);
		return match?.[1] ?? (location.endsWith(".sqlite") ? "main" : "unknown");
	} catch {
		return "unknown";
	}
};

const restores: (() => void)[] = [];
const installSeams = async (): Promise<void> => {
	const sqlite = (await import("node:sqlite")) as unknown as Record<string, { prototype: Record<string, unknown> }>;
	const { DatabaseSync, StatementSync } = sqlite;
	if (DatabaseSync === undefined || StatementSync === undefined) throw new TypeError("node:sqlite lacks its classes");
	const patch = (
		target: Record<string, unknown>,
		method: string,
		wrap: (original: (...args: unknown[]) => unknown) => (this: object, ...args: unknown[]) => unknown
	): void => {
		const original = target[method] as (...args: unknown[]) => unknown;
		target[method] = wrap(original);
		restores.push(() => {
			target[method] = original;
		});
	};
	patch(
		DatabaseSync.prototype,
		"prepare",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const prepared = original.apply(this, args);
				if (typeof prepared === "object" && prepared !== null) statementConnection.set(prepared, this);
				return prepared;
			}
	);
	patch(
		StatementSync.prototype,
		"get",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const row = original.apply(this, args);
				const sql = String((this as { sourceSQL?: string }).sourceSQL ?? "");
				const connection = statementConnection.get(this);
				if (connection !== undefined && CHECK.test(sql)) {
					const fresh = !seen.has(connection);
					seen.add(connection);
					acquisitions.push({ epoch: stageEpoch, stage, store: storeOf(connection), fresh });
				}
				return row;
			}
	);
};

const { closeLongRooms, runLongRoom } = await import("./fixtures/canvas-chat-lull/node-long-room.js");

afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

it("a session-bound read reservation reuses its idle connection: no fresh open per move", async () => {
	await installSeams();
	const run = await runLongRoom(
		{
			app: "chat",
			host: "node",
			recipient: "writer",
			bound: "shipped",
			epochs: EPOCHS,
			moves: 2,
			lullMoves: 2,
			lullLocalAfter: "delivery",
		},
		{
			stage: (name, epoch) => {
				stage = name;
				stageEpoch = epoch - 1;
			},
		}
	);
	expect(run.epochs).toHaveLength(EPOCHS);
	// The check statement also runs on later check() calls of a held reservation, so the totals count checks, not
	// acquisitions; the bar is on fresh connections, which only an open makes.
	const moves = acquisitions.filter((entry) => entry.stage === "moves");
	const stores = [...new Set(moves.map((entry) => entry.store))].sort();
	const report = Object.fromEntries(
		stores.map((store) => {
			const inStore = moves.filter((entry) => entry.store === store);
			return [
				store,
				[...new Set(inStore.map((entry) => entry.epoch))].sort().map((epoch) => {
					const inEpoch = inStore.filter((entry) => entry.epoch === epoch);
					return [epoch, inEpoch.length, inEpoch.filter((entry) => entry.fresh).length];
				}),
			];
		})
	);
	console.info("RESERVATION_OPENS", JSON.stringify(report));
	const mature = moves.filter((entry) => entry.epoch >= MATURE_FROM);
	expect(mature.length, "reservation checks at mature epochs").toBeGreaterThan(0);
	expect(
		mature.filter((entry) => entry.fresh).length,
		"fresh reservation connections in the moves stage at mature epochs"
	).toBe(0);
}, 900_000);
