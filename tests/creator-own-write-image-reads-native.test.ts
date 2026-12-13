import { afterEach, expect, it } from "vitest";

import { callSite, withWorkerCallSite } from "./fixtures/perf-counts/counts.js";
import {
	type DurableWorkerSqlEvent,
	observeDurableWorkerSql,
} from "../packages/storage-node/src/test-instrumentation.js";

// Durability E (row 200): the live journal runs in the durable worker. Its statements reach the same counters as the
// JS thread's (the issuance store's) through the worker's statement observer, in the order the worker made them and
// each before its operation's reply; worker connections are counted as stable per-connection stand-ins.

// Delta program Q1 (packages/storage-node/formal/journal-own-append-image.qnt; coordinator 2026-12-03: "the journal
// post-image and post-commit readback after our own append ... become the own delta applied inside the write
// transaction and only after commit (row 91's form, under D-Q)"). Every source-bound append to the live journal (a
// received move and the local issue's own row) read the object's whole retirement image twice after its own write:
// the post-image inside the write transaction (the scope header changed, so the verify-once memo diverged at the first
// row and captured every row again) and the post-commit readback (a full scan matched against that capture). Both
// grow with the journal's retained rows (5 to 39 in the chat long room): 2.0 ms and 0.65 ms per move at epochs 4+.
//
// Counted (node:sqlite seams, forwarding unchanged): rows returned by ordered scans of the image tables (scopes,
// accepted_entries ... ORDER BY) on the connection that ran an own INSERT INTO accepted_entries, split into
//   inWrite - between that INSERT and its transaction's COMMIT (the post-image);
//   after   - from that COMMIT until the connection's next BEGIN IMMEDIATE (the post-commit readback, custody, the
//             next quote's reads on the same connection), while the driver is in its moves stage;
//   boundary - the same window's scans in the epoch's other stages (seal, adoption, install, lulls, census): epoch
//             work charged to the epoch's last append on that connection, reported per epoch and stage, not per move.
// Each own append is attributed to its epoch and source kind from the INSERT itself. The bar, at mature epochs, for
// both source kinds: no image row is scanned in the write, and the scans after it do not grow with the journal.
//
// The local issue's sign admission (node-issuance-store #transactIssue) also re-read the object's complete issuance
// retirement rows (lineages, issued records, outbox, settlement plans) at every phase: the quote proof, the reserved
// and entered post-images and their re-checks, and the final unsigned charge. In chat the object holds settlement
// plans, so the bracketed ("ordinary") path never applied: 6 to 7 complete reads per issue, each growing with the
// object's issued records. Counted: complete reads (one per retirement census, its first count statement) and the rows
// they scan, on the issue's own writer connection up to its candidate INSERT INTO issued_records. The bar, at mature
// epochs: one complete read per issue (the quote's proof in the write transaction, or for an unquoted issue the
// reserve's own read), every later phase answered by that transaction's bracket and its own delta.

const EPOCHS = Number(process.env.OWN_WRITE_EPOCHS ?? 6);
const MATURE_FROM = 4;

type Append = {
	epoch: number;
	source: string;
	inWrite: number;
	after: number;
	committed: boolean;
	sites: Map<string, number>;
};
let stage = "setup";
let stageEpoch = 0;
const boundary = new Map<string, number>();
type Issue = { epoch: number; stage: string; reads: number; rows: number };
const issues: Issue[] = [];
const issuanceWork = new WeakMap<object, { reads: number; rows: number }>();
const issuanceCensus = /^\s*SELECT\s+count\(\*\)\s+AS\s+n\s+FROM\s+lineages\s+WHERE\s+object_id=\?\s*$/iu;
const issuanceScan =
	/^\s*SELECT\s+\*\s+FROM\s+(?:lineages|issued_records|issuance_outbox|settlement_plans)\s+WHERE\s+object_id=\?\s+ORDER\s+BY\b/iu;
const issuedInsert = /^\s*INSERT\s+INTO\s+issued_records\b/iu;
const issuanceSites = new Map<string, number>();
const issuance = (database: object | undefined, reads: number, rows: number): void => {
	if (database === undefined) return;
	// OWN_WRITE_STACKS=1: name the code of each complete read in the moves stage (diagnosis only).
	if (reads > 0 && stage === "moves" && process.env.OWN_WRITE_STACKS === "1") {
		const site = callSite(6);
		issuanceSites.set(site, (issuanceSites.get(site) ?? 0) + reads);
	}
	const work = issuanceWork.get(database) ?? { reads: 0, rows: 0 };
	work.reads += reads;
	work.rows += rows;
	issuanceWork.set(database, work);
};
type Connection = { current?: Append; writing: boolean };

const appends: Append[] = [];
const connections = new WeakMap<object, Connection>();
const statementConnection = new WeakMap<object, object>();
const imageScan = /\bFROM\s+(?:main\.)?(?:scopes|accepted_entries)\s+WHERE\b[\s\S]*\bORDER\s+BY\b/iu;
const ownInsert =
	/^\s*INSERT\s+INTO\s+accepted_entries\s*\([^)]*\)\s*VALUES\s*\(\s*'(?:[^']|'')*'\s*,\s*(\d+)\s*,\s*'(?:[^']|'')*'\s*,\s*\d+\s*,\s*'([a-z-]+)'/iu;

const state = (database: object): Connection => {
	let found = connections.get(database);
	if (found === undefined) {
		found = { writing: false };
		connections.set(database, found);
	}
	return found;
};

const count = (database: object | undefined, rows: number, sql = ""): void => {
	if (database === undefined || rows === 0) return;
	const selected = connections.get(database);
	const current = selected?.current;
	if (selected === undefined || current === undefined) return;
	if (current.committed && stage !== "moves") {
		const key = `${current.epoch} ${stage}`;
		boundary.set(key, (boundary.get(key) ?? 0) + rows);
		return;
	}
	if (current.committed) current.after += rows;
	else current.inWrite += rows;
	// OWN_WRITE_STACKS=1: the site also names the calling code (diagnosis only).
	const site = `${current.committed ? "after" : "inWrite"} ${sql.replace(/\s+/gu, " ").slice(0, 100)}${
		process.env.OWN_WRITE_STACKS === "1" ? ` @ ${callSite(7)}` : ""
	}`;
	current.sites.set(site, (current.sites.get(site) ?? 0) + rows);
};

// Probe statements per move in the driver's moves stage (reported, not asserted; coordinator 2026-12-04: count probes
// per store per move). Each moves stage holds MOVES room moves.
const MOVES = 2;
const PROBES: readonly (readonly [string, RegExp])[] = [
	["revision", /^\s*SELECT\s+total_changes\(\).*data_version.*schema_version/isu],
	["data_version", /^\s*PRAGMA\s+(?:main\.)?data_version\s*$/iu],
	["total_changes", /^\s*SELECT\s+total_changes\(\)(?:\s+AS\s+\w+)?\s*$/iu],
	["schema_version", /^\s*PRAGMA\s+(?:main\.)?schema_version\s*$/iu],
	["reservation-check", /^\s*SELECT\s+name\s+FROM\s+sqlite_schema\s+LIMIT\s+1\s*$/iu],
];
const probes = new Map<number, Map<string, number>>();
// PROBE_SITES=1 (diagnosis only): also name each mature probe's store file family and calling code.
const probeSites = new Map<string, number>();
const storeFamily = (connection: object | undefined): string => {
	try {
		const location = String((connection as { location?(): string | null } | undefined)?.location?.() ?? "?");
		const base = location.split("/").slice(-1)[0] ?? "?";
		return /drp-([a-z-]+)-v1/u.exec(base)?.[1] ?? base.replace(/^[^-]*-/u, "").replace(/\.sqlite.*$/u, "");
	} catch {
		return "?";
	}
};
// PROBE_SITES=1 also says whether another connection held a BEGIN IMMEDIATE on the probed file at the probe ("held":
// no connection could commit to it then, the G12 exclusion a per-hold proof rests on) or not ("free").
const immediateHolders = new Map<string, Set<object>>();
const fileOf = (connection: object | undefined): string => {
	try {
		return String((connection as { location?(): string | null } | undefined)?.location?.() ?? "?");
	} catch {
		return "?";
	}
};
const heldBy = (connection: object | undefined): string => {
	const holders = immediateHolders.get(fileOf(connection));
	if (holders === undefined) return "free";
	for (const holder of holders)
		if (holder !== connection && (holder as { isTransaction?: boolean }).isTransaction === true) return "held";
	return "free";
};
const probe = (sql: string, connection?: object): void => {
	if (stage !== "moves") return;
	const kind = PROBES.find(([, pattern]) => pattern.test(sql))?.[0];
	if (kind === undefined) return;
	const inEpoch = probes.get(stageEpoch) ?? new Map<string, number>();
	inEpoch.set(kind, (inEpoch.get(kind) ?? 0) + 1);
	probes.set(stageEpoch, inEpoch);
	if (process.env.PROBE_SITES === "1" && stageEpoch >= MATURE_FROM) {
		const site = `${kind} | ${storeFamily(connection)} | ${heldBy(connection)} | ${callSite(Number(process.env.PROBE_DEPTH ?? 5))}`;
		probeSites.set(site, (probeSites.get(site) ?? 0) + 1);
	}
};

// The seams' bodies, shared by the JS thread's node:sqlite seams and the durable worker's statement reports.
const onExec = (connection: object, sql: string): void => {
	const selected = state(connection);
	if (process.env.PROBE_SITES === "1") {
		const file = fileOf(connection);
		if (/^\s*BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b/iu.test(sql)) {
			const holders = immediateHolders.get(file) ?? new Set<object>();
			holders.add(connection);
			immediateHolders.set(file, holders);
		} else if (/^\s*(?:COMMIT|END|ROLLBACK)\b/iu.test(sql)) immediateHolders.get(file)?.delete(connection);
	}
	const insert = ownInsert.exec(sql);
	if (insert !== null) {
		const append: Append = {
			epoch: Number(insert[1]),
			source: insert[2] ?? "",
			inWrite: 0,
			after: 0,
			committed: false,
			sites: new Map(),
		};
		appends.push(append);
		selected.current = append;
	} else if (/^\s*BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b/iu.test(sql)) {
		selected.current = undefined;
		selected.writing = true;
	} else if (/^\s*(?:COMMIT|END|ROLLBACK)\b/iu.test(sql) && selected.writing) {
		selected.writing = false;
		if (selected.current !== undefined) selected.current.committed = true;
	}
};
const onAll = (connection: object | undefined, sql: string, rows: number): void => {
	count(imageScan.test(sql) ? connection : undefined, rows, sql);
	if (issuanceScan.test(sql)) issuance(connection, 0, rows);
};
const onGet = (connection: object | undefined, sql: string, rows: number): void => {
	probe(sql, connection);
	count(imageScan.test(sql) ? connection : undefined, rows, sql);
	if (issuanceCensus.test(sql)) issuance(connection, 1, 0);
};
const onRun = (connection: object | undefined, sql: string): void => {
	if (connection !== undefined && issuedInsert.test(sql)) {
		const work = issuanceWork.get(connection) ?? { reads: 0, rows: 0 };
		issues.push({ epoch: stageEpoch, stage, reads: work.reads, rows: work.rows });
		issuanceWork.delete(connection);
	}
};
const onRow = (connection: object | undefined, sql: string): void => {
	if (imageScan.test(sql)) count(connection, 1, sql);
	if (issuanceScan.test(sql)) issuance(connection, 0, 1);
};

// A worker connection's stand-in: its file, and whether it is in a transaction (as node:sqlite's isTransaction).
const workerConnections = new Map<number, { location(): string | null; isTransaction: boolean }>();
const onWorkerSql = (event: DurableWorkerSqlEvent): void => {
	let connection = workerConnections.get(event.connection);
	if (connection === undefined) {
		const location = event.location;
		connection = { location: (): string | null => location, isTransaction: false };
		workerConnections.set(event.connection, connection);
	}
	const target = connection;
	withWorkerCallSite(event.stack, () => {
		if (event.method === "exec") {
			if (/^\s*BEGIN\b/iu.test(event.sql)) target.isTransaction = true;
			else if (/^\s*(?:COMMIT|END|ROLLBACK)\b/iu.test(event.sql)) target.isTransaction = false;
			onExec(target, event.sql);
		} else if (event.method === "all") onAll(target, event.sql, event.rows);
		else if (event.method === "get") onGet(target, event.sql, event.rows);
		else if (event.method === "run") onRun(target, event.sql);
		else if (event.method === "row") onRow(target, event.sql);
	});
};

const restores: (() => void)[] = [];
const installSeams = async (): Promise<void> => {
	const sqlite = (await import("node:sqlite")) as unknown as Record<string, { prototype: Record<string, unknown> }>;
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
	const { DatabaseSync, StatementSync } = sqlite;
	if (DatabaseSync === undefined || StatementSync === undefined) throw new TypeError("node:sqlite lacks its classes");
	const database = DatabaseSync.prototype,
		statement = StatementSync.prototype;
	patch(
		database,
		"prepare",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const prepared = original.apply(this, args);
				if (typeof prepared === "object" && prepared !== null) statementConnection.set(prepared, this);
				return prepared;
			}
	);
	patch(
		database,
		"exec",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const result = original.apply(this, args);
				onExec(this, String(args[0] ?? ""));
				return result;
			}
	);
	const sqlOf = (self: object): string => String((self as { sourceSQL?: string }).sourceSQL ?? "");
	patch(
		statement,
		"all",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const rows = original.apply(this, args);
				onAll(statementConnection.get(this), sqlOf(this), Array.isArray(rows) ? rows.length : 0);
				return rows;
			}
	);
	patch(
		statement,
		"get",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const row = original.apply(this, args);
				onGet(statementConnection.get(this), sqlOf(this), row === undefined ? 0 : 1);
				return row;
			}
	);
	patch(
		statement,
		"run",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const result = original.apply(this, args);
				onRun(statementConnection.get(this), sqlOf(this));
				return result;
			}
	);
	patch(
		statement,
		"iterate",
		(original) =>
			function (this: object, ...args: unknown[]): unknown {
				const iterator = original.apply(this, args) as IterableIterator<unknown>;
				const connection = statementConnection.get(this),
					sql = sqlOf(this);
				if (!imageScan.test(sql) && !issuanceScan.test(sql)) return iterator;
				const next = iterator.next.bind(iterator);
				iterator.next = (...values: [] | [unknown]): IteratorResult<unknown> => {
					const step = next(...values);
					if (step.done !== true) onRow(connection, sql);
					return step;
				};
				return iterator;
			}
	);
	await observeDurableWorkerSql(onWorkerSql);
	restores.push(() => void observeDurableWorkerSql(undefined));
};

const { closeLongRooms, runLongRoom } = await import("./fixtures/canvas-chat-lull/node-long-room.js");

afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	expect(await closeLongRooms()).toEqual([]);
}, 300_000);

const mean = (values: readonly number[]): number =>
	values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

it("an own journal append scans no image row in its write, and no more after it as the journal grows", async () => {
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
				// The driver numbers epochs from 1; the protocol epoch its moves are issued in is one less.
				stageEpoch = epoch - 1;
			},
		}
	);
	expect(run.epochs).toHaveLength(EPOCHS);
	const report: Record<string, unknown> = {};
	for (const source of ["received", "local-issued"]) {
		const selected = appends.filter((append) => append.source === source);
		const early = selected.filter((append) => append.epoch >= 1 && append.epoch < MATURE_FROM);
		const mature = selected.filter((append) => append.epoch >= MATURE_FROM);
		report[source] = {
			appends: selected.length,
			early: { n: early.length, inWrite: mean(early.map((a) => a.inWrite)), after: mean(early.map((a) => a.after)) },
			mature: {
				n: mature.length,
				inWrite: mean(mature.map((a) => a.inWrite)),
				after: mean(mature.map((a) => a.after)),
			},
			// Where the mature scans come from (statement text, rows per append).
			sites: Object.fromEntries(
				[
					...mature.reduce((sum, a) => {
						for (const [site, rows] of a.sites) sum.set(site, (sum.get(site) ?? 0) + rows);
						return sum;
					}, new Map<string, number>()),
				]
					.sort((x, y) => y[1] - x[1])
					.slice(0, process.env.OWN_WRITE_STACKS === "1" ? 14 : 6)
					.map(([site, rows]) => [site, rows / Math.max(1, mature.length)])
			),
			byEpoch: [...new Set(selected.map((a) => a.epoch))].map((epoch) => {
				const inEpoch = selected.filter((a) => a.epoch === epoch);
				return [epoch, mean(inEpoch.map((a) => a.inWrite)), mean(inEpoch.map((a) => a.after))];
			}),
		};
		// Not vacuous: own appends of this kind happen at mature epochs.
		expect(mature.length, source).toBeGreaterThan(0);
	}
	report.boundary = Object.fromEntries(boundary);
	const issueMoves = issues.filter((issue) => issue.stage === "moves");
	report.issuance = {
		issues: issues.length,
		byEpoch: [...new Set(issueMoves.map((issue) => issue.epoch))].map((epoch) => {
			const inEpoch = issueMoves.filter((issue) => issue.epoch === epoch);
			return [epoch, inEpoch.length, mean(inEpoch.map((i) => i.reads)), mean(inEpoch.map((i) => i.rows))];
		}),
		otherStages: issues.filter((issue) => issue.stage !== "moves").map((i) => [i.epoch, i.stage, i.reads, i.rows]),
		sites: Object.fromEntries(issuanceSites),
	};
	console.info("OWN_WRITE_IMAGE_READS", JSON.stringify(report));
	console.info(
		"PROBES_PER_MOVE",
		JSON.stringify(
			[...probes]
				.sort((x, y) => x[0] - y[0])
				.map(([epoch, kinds]) => [epoch, Object.fromEntries([...kinds].map(([kind, n]) => [kind, n / MOVES]))])
		)
	);
	if (process.env.PROBE_SITES === "1") {
		const matureMoves = MOVES * Math.max(1, [...probes.keys()].filter((epoch) => epoch >= MATURE_FROM).length);
		console.info(
			"PROBE_SITES",
			JSON.stringify([...probeSites].sort((x, y) => y[1] - x[1]).map(([site, n]) => [site, n / matureMoves]))
		);
	}
	// TS_DRP_DEBUG_QUOTE_STATE=1 also reads every derived image and carried row set in full and refuses any divergence:
	// there the completed run is the check, and the counts (which then include those reads) are reported only.
	if (process.env.TS_DRP_DEBUG_QUOTE_STATE === "1") return;
	for (const source of ["received", "local-issued"]) {
		const mature = appends.filter((append) => append.source === source && append.epoch >= MATURE_FROM);
		const early = appends.filter(
			(append) => append.source === source && append.epoch >= 1 && append.epoch < MATURE_FROM
		);
		expect(Math.max(...mature.map((append) => append.inWrite)), `${source} post-image rows`).toBe(0);
		expect(mean(mature.map((append) => append.after)), `${source} rows after the write`).toBeLessThanOrEqual(
			1.25 * mean(early.map((append) => append.after)) + 2
		);
	}
	const matureIssues = issueMoves.filter((issue) => issue.epoch >= MATURE_FROM);
	expect(matureIssues.length, "local issues at mature epochs").toBeGreaterThan(0);
	expect(
		Math.max(...matureIssues.map((issue) => issue.reads)),
		"complete issuance reads per issue"
	).toBeLessThanOrEqual(1);
}, 900_000);
