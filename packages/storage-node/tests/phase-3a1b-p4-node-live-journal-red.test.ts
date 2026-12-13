import { build, type Plugin } from "esbuild";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { allowOutOfBandWrites } from "./fixtures/out-of-band-sqlite.js";
import {
	P4_NODE_DEATH_TUPLES,
	P4_NODE_METHODS,
	P4_NODE_NO_WRITE_DEATH_TUPLES,
	P4_NODE_SCHEMA,
	P4_NODE_SQLITE_CATALOG,
} from "./fixtures/phase-3a1b-p4-node-contract.js";
import * as nodePreload from "./fixtures/phase-3a1b-p4-node-preload.mjs";
import {
	isPhase3a1bP4NodeMutationScopeRead,
	referencesPhase3a1bP4NodeTable,
} from "./fixtures/phase-3a1b-p4-node-sql-classifier.mjs";
import { encodeCanonical, hashDomain } from "../../canonical/dist/src/index.js";

const {
	armPhase3a1bP4NodeReadbackFault,
	armPhase3a1bP4NodeReadbackInterleave,
	observePhase3a1bP4NodeOperation,
	takePhase3a1bP4NodeObservationLedger,
} = nodePreload;
const armPhase3a1bP4NodeDataVersionInterleaves = (
	nodePreload as unknown as {
		armPhase3a1bP4NodeDataVersionInterleaves(interleaves: readonly Readonly<Record<string, unknown>>[]): void;
	}
).armPhase3a1bP4NodeDataVersionInterleaves;

interface JournalStore {
	acquireNativeReadReservation(
		input: Readonly<{ objectId: string }>
	): Promise<{ check(): Promise<void>; release(): Promise<void> }>;
	appendAccepted(input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>>;
	close(): Promise<void>;
	installGenesis(input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>>;
	readiness(input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>>;
	readPage(input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>>;
}

interface Candidate {
	createNodeDurableLiveJournalStore(options: { readonly primaryFilename: string }): JournalStore;
}

interface QueryEvidence {
	readonly connection: string;
	readonly dataVersion: boolean;
	readonly dataVersionValue: number | null;
	readonly method: "all" | "get" | "run";
	readonly operation: string;
	readonly parameters: readonly unknown[];
	readonly phase: "outside" | "postcommit" | "readonly" | "writer";
	readonly role: "distinct" | "ordinary" | "target";
	readonly sql: string;
	readonly table: "accepted_entries" | "scopes" | null;
	readonly tables: readonly ("accepted_entries" | "scopes")[];
}

interface Material {
	readonly anchorDigest: string;
	readonly anchorHex: string;
	readonly objectId: string;
	readonly parametersDigest: string;
	readonly parametersHex: string;
	readonly signatureHex: string;
	readonly vertexDigest: string;
	readonly vertexHex: string;
}

interface ChildMessage {
	readonly edge?: string;
	readonly expectedRaw?: Readonly<{
		readonly rows: readonly Record<string, unknown>[];
		readonly scopes: readonly Record<string, unknown>[];
	}>;
	readonly kind: string;
	readonly message?: string;
	readonly primary?: Readonly<Record<string, unknown>>;
	readonly raw?: Readonly<{
		readonly rows: readonly Record<string, unknown>[];
		readonly scopes: readonly Record<string, unknown>[];
	}>;
	readonly unaddressed?: Readonly<Record<string, unknown>> | null;
}

const PACKAGE_DIRECTORY = path.resolve(import.meta.dirname, "..");
const CHILD = new URL("./fixtures/phase-3a1b-p4-node-death-child.mjs", import.meta.url);
const PRELOAD = new URL("./fixtures/phase-3a1b-p4-node-preload.mjs", import.meta.url);
const INTERLEAVE_WORKER = new URL("./fixtures/phase-3a1b-p4-node-interleave-worker.mjs", import.meta.url);
const DECISION_MUTANT = path.resolve(
	PACKAGE_DIRECTORY,
	"../../tests/fixtures/phase-3a1b-p4/runtime-mutants/shared-decision-runtime-mutant.ts"
);
const RUN_LONG = process.env.TS_DRP_PHASE_3A1B_P4_NODE_DEATH === "1";
const directories: string[] = [];
const sharedBundleDirectories: string[] = [];
let decisionMutantCandidatePromise: Promise<Candidate> | undefined;
let snapshotValidationCandidatePromise: Promise<SnapshotValidationObservedModule> | undefined;

afterEach(() => {
	for (const directory of directories.splice(0)) fs.rmSync(directory, { force: true, recursive: true });
});

afterAll(() => {
	decisionMutantCandidatePromise = undefined;
	snapshotValidationCandidatePromise = undefined;
	for (const directory of sharedBundleDirectories.splice(0)) fs.rmSync(directory, { force: true, recursive: true });
});

function primary(label: string): string {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `phase-3a1b-p4-node-${label}-`));
	directories.push(directory);
	return path.join(directory, "primary.sqlite");
}

async function loadCandidate(): Promise<Candidate> {
	try {
		return (await import(new URL("../dist/src/live-journal.js", import.meta.url).href)) as Candidate;
	} catch (error) {
		throw new Error("PHASE_3A1B_P4_NODE_CANDIDATE_UNAVAILABLE", { cause: error });
	}
}

async function loadDecisionMutantCandidate(): Promise<Candidate> {
	if (!decisionMutantCandidatePromise) {
		decisionMutantCandidatePromise = (async (): Promise<Candidate> => {
			const source = path.join(PACKAGE_DIRECTORY, "src/live-journal.ts");
			const shared = path.resolve(PACKAGE_DIRECTORY, "../live-journal/src/index.ts");
			const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "phase-3a1b-p4-node-decision-bundle-"));
			sharedBundleDirectories.push(directory);
			const output = path.join(directory, "candidate.mjs");
			const plugin: Plugin = {
				name: "phase-3a1b-p4-shared-decision-mutant",
				setup(builder): void {
					builder.onResolve({ filter: /^@ts-drp\/live-journal$/ }, ({ importer }) => ({
						path: path.resolve(importer) === DECISION_MUTANT ? shared : DECISION_MUTANT,
					}));
				},
			};
			await build({
				bundle: true,
				entryPoints: [source],
				format: "esm",
				outfile: output,
				platform: "node",
				plugins: [plugin],
				target: "node22",
			});
			return (await import(pathToFileURL(output).href)) as Candidate;
		})().catch((error: unknown) => {
			decisionMutantCandidatePromise = undefined;
			throw error;
		});
	}
	return decisionMutantCandidatePromise;
}

interface SnapshotValidationObservation {
	readonly kind: "create" | "readiness" | "snapshot" | "validate";
	readonly objectId?: string;
	readonly validation: object | undefined;
}

type SnapshotValidationComputations = Readonly<Record<"exactDecoded" | "validateReceived" | "rowCommitment", number>>;
interface SnapshotValidationObservedCandidate extends Candidate {
	readonly snapshotValidationComputations: SnapshotValidationComputations;
	readonly snapshotValidationObservations: SnapshotValidationObservation[];
}

interface SnapshotValidationObservedModule extends SnapshotValidationObservedCandidate {
	resetSnapshotValidationObserver(omitValidation: boolean): void;
}

// Observe the actual shared-module boundary in an isolated native-adapter
// bundle, using the same bundling seam as the decision-mutant fixture. Every
// decision still delegates to the original implementation; no global mock or
// test-supplied validation fact participates in a native read.
async function loadSnapshotValidationObservedCandidate(
	omitValidation = false
): Promise<SnapshotValidationObservedCandidate> {
	if (!snapshotValidationCandidatePromise) {
		snapshotValidationCandidatePromise = (async (): Promise<SnapshotValidationObservedModule> => {
			const source = path.join(PACKAGE_DIRECTORY, "src/live-journal.ts");
			const shared = path.resolve(PACKAGE_DIRECTORY, "../live-journal/src/index.ts");
			const contract = path.resolve(PACKAGE_DIRECTORY, "../live-journal/src/contract.ts");
			const observer = "phase-3a1b-p4-snapshot-validation-observer";
			const directory = fs.mkdtempSync(
				path.join(fs.realpathSync(os.tmpdir()), "phase-3a1b-p4-node-snapshot-validation-bundle-")
			);
			sharedBundleDirectories.push(directory);
			const output = path.join(directory, "candidate.mjs");
			const plugin: Plugin = {
				name: observer,
				setup(builder): void {
					builder.onResolve({ filter: /^@ts-drp\/live-journal$/ }, () => ({ path: observer, namespace: observer }));
					builder.onResolve({ filter: /^phase-3a1b-p4-snapshot-validation-observer$/ }, () => ({
						path: observer,
						namespace: observer,
					}));
					builder.onResolve({ filter: /^\..*\.js$/ }, ({ path: imported, importer }) => {
						const current = path.resolve(path.dirname(importer), `${imported.slice(0, -3)}.ts`);
						if (current.startsWith(path.resolve(PACKAGE_DIRECTORY, "../..") + path.sep) && fs.existsSync(current))
							return { path: current };
						return undefined;
					});
					builder.onLoad({ filter: /\/live-journal\/src\/contract\.ts$/ }, ({ path: filename }) => {
						let contents = fs.readFileSync(filename, "utf8");
						for (const name of ["exactDecoded", "validateReceived", "rowCommitment"]) {
							const entry = new RegExp(`(^function ${name}\\([\\s\\S]*?\\{)`, "gm");
							if ([...contents.matchAll(entry)].length !== 1) throw new Error(`missing original computation: ${name}`);
							contents = contents.replace(entry, `$1\n p4SnapshotValidationComputations.${name}++;`);
						}
						return {
							contents: `export const p4SnapshotValidationComputations = {exactDecoded: 0, validateReceived: 0, rowCommitment: 0};\n${contents}`,
							loader: "ts",
							resolveDir: path.dirname(filename),
						};
					});
					builder.onLoad({ filter: /.*/, namespace: observer }, () => ({
						contents: `
							import * as original from ${JSON.stringify(shared)};
							import {p4SnapshotValidationComputations} from ${JSON.stringify(contract)};
							export * from ${JSON.stringify(shared)};
							export {p4SnapshotValidationComputations as snapshotValidationComputations};
							export const snapshotValidationObservations = [];
							let omitValidationMode = false;
							export function resetSnapshotValidationObserver(nextOmitValidation) {
								omitValidationMode = Boolean(nextOmitValidation);
								snapshotValidationObservations.length = 0;
								p4SnapshotValidationComputations.exactDecoded = 0;
								p4SnapshotValidationComputations.validateReceived = 0;
								p4SnapshotValidationComputations.rowCommitment = 0;
							}
							export function createLiveJournalSnapshotValidation(...args) {
								const validation = original.createLiveJournalSnapshotValidation(...args);
								snapshotValidationObservations.push({kind: "create", validation});
								return validation;
							}
							export function deriveLiveJournalSnapshot(input) {
								const originalInput = omitValidationMode ? {...input, validation: undefined} : input;
								snapshotValidationObservations.push({kind: "snapshot", validation: originalInput.validation,
									objectId: input.durable?.scope?.scope?.objectId});
								return original.deriveLiveJournalSnapshot(originalInput);
							}
							// d2436812: the append path's addressed closure validates through
							// validateLiveJournalSnapshot instead of deriving a snapshot.
							export function validateLiveJournalSnapshot(input) {
								const originalInput = omitValidationMode ? {...input, validation: undefined} : input;
								snapshotValidationObservations.push({kind: "validate", validation: originalInput.validation,
									objectId: input.durable?.scope?.scope?.objectId});
								return original.validateLiveJournalSnapshot(originalInput);
							}
							export function deriveLiveJournalSnapshotReadiness(input) {
								const originalInput = omitValidationMode ? {...input, validation: undefined} : input;
								snapshotValidationObservations.push({kind: "readiness", validation: originalInput.validation,
									objectId: input.durable?.scope?.scope?.objectId});
								return original.deriveLiveJournalSnapshotReadiness(originalInput);
							}
						`,
						loader: "js",
						resolveDir: PACKAGE_DIRECTORY,
					}));
				},
			};
			await build({
				bundle: true,
				stdin: {
					contents: `export {createNodeDurableLiveJournalStore} from ${JSON.stringify(source)};
						export {resetSnapshotValidationObserver, snapshotValidationComputations, snapshotValidationObservations} from ${JSON.stringify(observer)};`,
					resolveDir: PACKAGE_DIRECTORY,
				},
				format: "esm",
				outfile: output,
				platform: "node",
				plugins: [plugin],
				target: "node22",
			});
			return (await import(pathToFileURL(output).href)) as SnapshotValidationObservedModule;
		})().catch((error: unknown) => {
			snapshotValidationCandidatePromise = undefined;
			throw error;
		});
	}
	const loaded = await snapshotValidationCandidatePromise;
	loaded.resetSnapshotValidationObserver(omitValidation);
	return loaded;
}

function loadMaterial(): Material {
	return JSON.parse(
		fs.readFileSync(path.resolve(PACKAGE_DIRECTORY, "../../tests/fixtures/phase-3a1b-p4/material.json"), "utf8")
	) as Material;
}

function exactInputs(material = loadMaterial()): {
	readonly install: Readonly<Record<string, unknown>>;
	readonly local: Readonly<Record<string, unknown>>;
	readonly received: Readonly<Record<string, unknown>>;
	readonly scope: Readonly<{ anchorDigest: string; epoch: 0; objectId: string }>;
} {
	const anchorBytes = Uint8Array.from(Buffer.from(material.anchorHex, "hex"));
	const parametersBytes = Uint8Array.from(Buffer.from(material.parametersHex, "hex"));
	const signature = Uint8Array.from(Buffer.from(material.signatureHex, "hex"));
	const vertexBytes = Uint8Array.from(Buffer.from(material.vertexHex, "hex"));
	const scope = { anchorDigest: material.anchorDigest, epoch: 0 as const, objectId: material.objectId };
	return {
		install: {
			detachedAnchorSignature: signature,
			exactCanonicalAnchorPreimageBytes: anchorBytes,
			exactCanonicalParametersCarrierBytes: parametersBytes,
			objectId: material.objectId,
		},
		local: {
			author: "creator",
			authorSequence: 0,
			scope,
			sourceKind: "local-issued",
			vertexDigest: material.vertexDigest,
		},
		received: {
			detachedSignature: signature,
			exactCanonicalPreimageBytes: vertexBytes,
			scope,
			sourceKind: "received",
			vertexDigest: material.vertexDigest,
		},
		scope,
	};
}

function generatedInputs(
	seed: string,
	authorSequence = 0
): {
	readonly install: Readonly<Record<string, unknown>>;
	readonly local: Readonly<Record<string, unknown>>;
	readonly received: Readonly<Record<string, unknown>>;
	readonly scope: Readonly<{ readonly anchorDigest: string; readonly epoch: 0; readonly objectId: string }>;
} {
	const zero = "0".repeat(64);
	const objectId = `creator:${seed.repeat(32)}`;
	const parametersBytes = encodeCanonical({
		maxEpochVertices: 64,
		maxEpochBytes: 1_048_576,
		maxDependencies: 8,
		snapshotChunkBytes: 65_536,
		maxSnapshotBytes: 1_048_576,
		maxPendingEntries: 64,
		maxPendingBytes: 1_048_576,
	});
	const parametersDigest = Buffer.from(hashDomain("ts-drp/parameters/v3", parametersBytes)).toString("hex");
	const anchorBytes = encodeCanonical({
		kind: "drp-epoch-anchor",
		protocolMajor: 3,
		objectId,
		epoch: 0,
		previousAnchor: zero,
		cutDigest: zero,
		stateDigest: zero,
		aclDigest: zero,
		historyRoot: zero,
		historySize: 0,
		archiveIndexRoot: zero,
		blueprintDigest: "2".repeat(64),
		signerSetDigest: "3".repeat(64),
		parametersDigest,
		profileDigest: "4".repeat(64),
		cryptoSuiteId: "ed25519-sha256-v3",
	});
	const anchorDigest = Buffer.from(hashDomain("ts-drp/epoch-anchor/v3", anchorBytes)).toString("hex");
	const vertexBytes = encodeCanonical({
		kind: "drp-vertex",
		protocolMajor: 3,
		objectId,
		epoch: 0,
		anchor: anchorDigest,
		author: `creator-${seed}`,
		authorSequence,
		logicalTime: authorSequence + 1,
		dependencies: ["5".repeat(64)],
		operation: { arguments: { value: authorSequence + 1 }, type: "append" },
	});
	const vertexDigest = Buffer.from(hashDomain("ts-drp/vertex/v3", vertexBytes)).toString("hex");
	const signature = new Uint8Array(64).fill(7);
	const scope = { anchorDigest, epoch: 0 as const, objectId };
	return {
		install: {
			detachedAnchorSignature: signature,
			exactCanonicalAnchorPreimageBytes: anchorBytes,
			exactCanonicalParametersCarrierBytes: parametersBytes,
			objectId,
		},
		local: { author: `creator-${seed}`, authorSequence, scope, sourceKind: "local-issued", vertexDigest },
		received: {
			detachedSignature: signature,
			exactCanonicalPreimageBytes: vertexBytes,
			scope,
			sourceKind: "received",
			vertexDigest,
		},
		scope,
	};
}

function takeQueryEvidence(): readonly QueryEvidence[] {
	return (
		nodePreload as unknown as {
			takePhase3a1bP4NodeQueryLedger(): readonly QueryEvidence[];
		}
	).takePhase3a1bP4NodeQueryLedger();
}

// Test-owned native materialization accounting: records original returned rows,
// not a SQL-shape estimate or a product hook. Restored after every selected call.
async function measuredPage(
	store: JournalStore,
	input: Readonly<Record<string, unknown>>,
	method: "readPage" | "readiness" = "readPage"
): Promise<{
	readonly result: Readonly<Record<string, unknown>>;
	readonly materialized: readonly { readonly sql: string; readonly rows: number }[];
}> {
	const prepare = DatabaseSync.prototype.prepare;
	const all = StatementSync.prototype.all;
	const sql = new WeakMap<StatementSync, string>();
	const materialized: { sql: string; rows: number }[] = [];
	DatabaseSync.prototype.prepare = function (query: string): StatementSync {
		const value = prepare.call(this, query);
		sql.set(value, query);
		return value;
	};
	StatementSync.prototype.all = function (this: StatementSync, ...args: Parameters<StatementSync["all"]>) {
		const rows = all.apply(this, args);
		const query = sql.get(this) ?? "";
		if (referencesPhase3a1bP4NodeTable(query, "accepted_entries")) materialized.push({ sql: query, rows: rows.length });
		return rows;
	} as StatementSync["all"];
	try {
		const result = await store[method](input);
		return { result, materialized };
	} finally {
		DatabaseSync.prototype.prepare = prepare;
		StatementSync.prototype.all = all;
	}
}

describe("bounded replay pages", () => {
	for (const operation of ["readiness", "page"] as const) {
		it(`preserves original absence precedence and requested-row failures for ${operation}`, async () => {
			const candidate = await loadCandidate();
			const name = "candidate";
			const filename = primary(`absent-scope-${operation}-${name}`);
			const store = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
			const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
			const values = exactInputs();
			try {
				expect(await store.installGenesis(values.install)).toMatchObject({ ok: true });
				expect(await store.appendAccepted(values.received)).toMatchObject({ ok: true });
				const ready = await store.readiness({ scope: values.scope });
				expect(ready).toMatchObject({ ok: true, ready: true });
				// An orphan row is still read before the original absent-header result.
				foreign.exec("DELETE FROM scopes");
				const invoke = (): Promise<Readonly<Record<string, unknown>>> =>
					operation === "readiness"
						? store.readiness({ scope: values.scope })
						: store.readPage({ scope: values.scope, snapshot: ready.snapshot });
				takeQueryEvidence();
				const result = await observePhase3a1bP4NodeOperation(`absent-scope-${operation}-${name}`, invoke);
				expect(result, name).toEqual(
					operation === "readiness"
						? { kind: "not-installed", ok: true, ready: false }
						: { kind: "not-installed", ok: false }
				);
				const reads = acceptedAll(takeQueryEvidence());
				expect(reads, name).toHaveLength(1);
				expect(reads[0].parameters, name).toEqual([
					values.scope.objectId,
					values.scope.epoch,
					values.scope.anchorDigest,
				]);
				// Requested-row decoding failures retain precedence over absence.
				foreign.exec("UPDATE accepted_entries SET received_signature=-1");
				expect(await invoke(), name).toEqual({ kind: "substrate-failure", ok: false });
			} finally {
				foreign.close();
				await store.close();
			}
		});
		it(`preserves original wrong-scope precedence and native row-read law for ${operation}`, async () => {
			const candidate = await loadCandidate();
			const name = "candidate";
			const filename = primary(`wrong-scope-${operation}-${name}`);
			const store = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
			const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
			const values = exactInputs();
			try {
				expect(await store.installGenesis(values.install)).toMatchObject({ ok: true });
				const ready = await store.readiness({ scope: values.scope });
				expect(ready).toMatchObject({ ok: true, ready: true });
				// Negative native integrity fixture. BLOB affinity permits integer -1;
				// Uint8Array(-1) throws, unlike NULL (which creates an empty array).
				foreign.exec("UPDATE scopes SET detached_anchor_signature=-1");
				const wrong = { ...values.scope, anchorDigest: "f".repeat(64) };
				takeQueryEvidence();
				const result = await observePhase3a1bP4NodeOperation(`wrong-scope-${operation}-${name}`, () =>
					operation === "readiness"
						? store.readiness({ scope: wrong })
						: store.readPage({ scope: wrong, snapshot: { ...(ready.snapshot as object), scope: wrong } })
				);
				expect(result, name).toEqual({ ok: false, kind: "wrong-scope" });
				const reads = acceptedAll(takeQueryEvidence());
				expect(reads, name).toHaveLength(1);
				expect(reads[0].phase, name).toBe("readonly");
				expect(reads[0].parameters, name).toEqual([wrong.objectId, wrong.epoch, wrong.anchorDigest]);
			} finally {
				foreign.close();
				await store.close();
			}
		});
	}
	async function populated(
		label: string,
		count = 64
	): Promise<{
		readonly store: JournalStore;
		readonly filename: string;
		readonly values: ReturnType<typeof exactInputs>;
		readonly ready: Readonly<Record<string, unknown>>;
	}> {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const filename = primary(label);
		const store = createNodeDurableLiveJournalStore({
			primaryFilename: filename,
		});
		const values = exactInputs();
		expect(await store.installGenesis(values.install)).toMatchObject({
			ok: true,
		});
		for (let i = 0; i < count; i++) {
			expect(
				await store.appendAccepted({
					...values.local,
					authorSequence: i,
					vertexDigest: i.toString(16).padStart(64, "0"),
				})
			).toMatchObject({ ok: true, journalSequence: i });
		}
		const ready = await store.readiness({ scope: values.scope });
		expect(ready).toMatchObject({ ok: true, ready: true, rowCount: count });
		return { store, filename, values, ready };
	}

	it("materializes at most limit plus one native rows after complete readiness", async () => {
		const { store, filename, values, ready } = await populated("page-bound");
		try {
			for (const afterSequence of [null, 1, 61, 63]) {
				const measured = await measuredPage(store, {
					scope: values.scope,
					snapshot: ready.snapshot,
					limit: 2,
					afterSequence,
				});
				const start = afterSequence === null ? 0 : afterSequence + 1;
				expect(measured.result).toMatchObject({
					ok: true,
					rows: Array.from({ length: Math.min(2, 64 - start) }, (_, i) => ({
						journalSequence: start + i,
					})),
				});
				expect(measured.result.nextSequence).toBe(start + 2 < 64 ? start + 1 : null);
				expect(
					measured.materialized.reduce((n, x) => n + x.rows, 0),
					JSON.stringify(measured.materialized)
				).toBeLessThanOrEqual(3);
				expect(measured.materialized).toHaveLength(1);
				expect(measured.materialized[0].sql).toMatch(/LIMIT\s+\?/u);
				const database = new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`, { readOnly: true });
				try {
					const details = database
						.prepare(`EXPLAIN QUERY PLAN ${measured.materialized[0].sql}`)
						.all(values.scope.objectId, values.scope.epoch, values.scope.anchorDigest, start - 1, 64, 3)
						.map((x) => String(x.detail));
					expect(details.some((x) => /SEARCH/u.test(x))).toBe(true);
					expect(details.some((x) => /SCAN|TEMP B-TREE/u.test(x))).toBe(false);
				} finally {
					database.close();
				}
			}
		} finally {
			await store.close();
		}
	});

	it("reuses complete readiness under native custody without rematerializing accepted rows", async () => {
		const { store, values, ready } = await populated("readiness-native-reuse", 8);
		const held = await store.acquireNativeReadReservation({ objectId: values.scope.objectId as string });
		try {
			for (let repeat = 0; repeat < 3; repeat++) {
				const measured = await measuredPage(store, { scope: values.scope }, "readiness");
				expect(measured.result).toEqual(ready);
				expect(measured.materialized, "same fully validated native image must not scan accepted rows again").toEqual(
					[]
				);
				await held.check();
			}
		} finally {
			await held.release();
			await store.close();
		}
	});

	it("does not reuse a validated older prefix as complete readiness after own append", async () => {
		const { store, values, ready } = await populated("readiness-prefix-reuse", 8);
		try {
			expect(
				await store.appendAccepted({
					...values.local,
					authorSequence: 8,
					vertexDigest: (8).toString(16).padStart(64, "0"),
				})
			).toMatchObject({ ok: true });
			expect(await store.readPage({ scope: values.scope, snapshot: ready.snapshot, limit: 1 })).toMatchObject({
				ok: true,
			});
			const refreshed = await measuredPage(store, { scope: values.scope }, "readiness");
			expect(refreshed.result).toMatchObject({ ok: true, ready: true, rowCount: 9 });
			expect(refreshed.result.snapshot).not.toEqual(ready.snapshot);
			expect(refreshed.materialized.map((row) => row.rows)).toEqual([9]);
			const repeated = await measuredPage(store, { scope: values.scope }, "readiness");
			expect(repeated.result).toEqual(refreshed.result);
			expect(repeated.materialized).toEqual([]);
		} finally {
			await store.close();
		}
	});

	it("revalidates repeated readiness after foreign off-page corruption", async () => {
		const { store, filename, values } = await populated("readiness-foreign-reuse", 8);
		const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
		try {
			// The native catalog requires each connection's own retirement predicate.
			// This negative intentionally corrupts one unfenced row, not the fence/control.
			foreign.function("journal_retirement_allows", (objectId, epoch, anchor) =>
				objectId === values.scope.objectId && epoch === values.scope.epoch && anchor === values.scope.anchorDigest
					? 1
					: 0
			);
			foreign.exec("UPDATE accepted_entries SET vertex_digest='malformed' WHERE journal_sequence=7");
			const measured = await measuredPage(store, { scope: values.scope }, "readiness");
			expect(measured.result).toEqual({ ok: false, kind: "store-poisoned" });
			expect(measured.materialized.map((row) => row.rows)).toEqual([8]);
			expect(await store.readiness({ scope: values.scope })).toEqual({ ok: false, kind: "store-poisoned" });
		} finally {
			foreign.close();
			await store.close();
		}
	});

	it("preserves prefix tokens across own append and a second public facade append", async () => {
		const { store, filename, values, ready } = await populated("page-prefix", 8);
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const other = createNodeDurableLiveJournalStore({
			primaryFilename: filename,
		});
		try {
			for (const [writer, sequence] of [
				[store, 8],
				[other, 9],
			] as const) {
				expect(
					await writer.appendAccepted({
						...values.local,
						authorSequence: sequence,
						vertexDigest: sequence.toString(16).padStart(64, "0"),
					})
				).toMatchObject({ ok: true });
				const first = await measuredPage(store, {
					scope: values.scope,
					snapshot: ready.snapshot,
					limit: 2,
					afterSequence: 6,
				});
				expect(first.result).toMatchObject({
					ok: true,
					rows: [{ journalSequence: 7 }],
					nextSequence: null,
					snapshot: ready.snapshot,
				});
				expect(first.materialized[0].rows).toBe(sequence + 1);
				const second = await measuredPage(store, {
					scope: values.scope,
					snapshot: ready.snapshot,
					limit: 2,
					afterSequence: 6,
				});
				expect(second.result).toEqual(first.result);
				expect(second.materialized[0].rows).toBe(1);
			}
		} finally {
			await Promise.all([store.close(), other.close()]);
		}
	});

	it("invalidates the basis on native version interleaves and validates a held token after reopening", async () => {
		for (const phase of ["outside", "readonly"] as const) {
			const { store, filename, values, ready } = await populated(`page-interleave-${phase}`, 8);
			try {
				armPhase3a1bP4NodeDataVersionInterleaves([
					{
						phase,
						occurrence: 1,
						callback: (): void => {
							const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
							try {
								foreign.exec("UPDATE accepted_entries SET vertex_digest='malformed' WHERE journal_sequence=7");
							} finally {
								foreign.close();
							}
						},
					},
				]);
				const result = await observePhase3a1bP4NodeOperation(`page-interleave-${phase}`, () =>
					store.readPage({
						scope: values.scope,
						snapshot: ready.snapshot,
						limit: 2,
					})
				);
				expect(result, phase).toEqual({ ok: false, kind: "store-poisoned" });
				expect(await store.readiness({ scope: values.scope })).toEqual({
					ok: false,
					kind: "store-poisoned",
				});
			} finally {
				await store.close();
			}
		}
		const { store, filename, values, ready } = await populated("page-reopen", 8);
		await store.close();
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const reopened = createNodeDurableLiveJournalStore({
			primaryFilename: filename,
		});
		try {
			const first = await measuredPage(reopened, {
				scope: values.scope,
				snapshot: ready.snapshot,
				limit: 2,
			});
			expect(first.result).toMatchObject({
				ok: true,
				rows: [{ journalSequence: 0 }, { journalSequence: 1 }],
			});
			expect(first.materialized[0].rows).toBe(8);
			const second = await measuredPage(reopened, {
				scope: values.scope,
				snapshot: ready.snapshot,
				limit: 2,
			});
			expect(second.result).toEqual(first.result);
			expect(second.materialized[0].rows).toBe(3);
		} finally {
			await reopened.close();
		}
	});

	it("does not let cached readiness hide a foreign hole, orphan, or malformed off-page row", async () => {
		for (const [label, sql] of [
			["hole", "DELETE FROM accepted_entries WHERE journal_sequence=7"],
			[
				"orphan",
				"INSERT INTO accepted_entries SELECT object_id,epoch,anchor_digest,8,source_kind,'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',received_preimage,received_signature,local_author,8 FROM accepted_entries WHERE journal_sequence=7",
			],
			["malformed", "UPDATE accepted_entries SET vertex_digest='malformed' WHERE journal_sequence=7"],
		] as const) {
			const { store, filename, values, ready } = await populated(`page-${label}`, 8);
			const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
			try {
				foreign.exec(sql);
				const measured = await measuredPage(store, {
					scope: values.scope,
					snapshot: ready.snapshot,
					limit: 2,
				});

				expect(measured.result, label).toEqual({
					ok: false,
					kind: "store-poisoned",
				});
				expect(measured.materialized[0].rows).toBe(label === "hole" ? 7 : label === "orphan" ? 9 : 8);
				expect(await store.readiness({ scope: values.scope })).toEqual({
					ok: false,
					kind: "store-poisoned",
				});
			} finally {
				foreign.close();
				await store.close();
			}
		}
	});

	it("does not hide off-page duplicate commitments when a foreign connection corrupts the catalog", async () => {
		const { store, filename, values, ready } = await populated("page-duplicate", 8);
		const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
		try {
			// Negative integrity fixture only: native UNIQUE normally forbids this.
			foreign.exec(
				"BEGIN IMMEDIATE; CREATE TABLE corrupted_entries AS SELECT * FROM accepted_entries; DROP TABLE accepted_entries; ALTER TABLE corrupted_entries RENAME TO accepted_entries; UPDATE accepted_entries SET vertex_digest=(SELECT vertex_digest FROM accepted_entries WHERE journal_sequence=6) WHERE journal_sequence=7; COMMIT"
			);
			const measured = await measuredPage(store, { scope: values.scope, snapshot: ready.snapshot, limit: 2 });
			expect(measured.result).toEqual({ ok: false, kind: "store-poisoned" });
			expect(measured.materialized[0].rows).toBe(8);
		} finally {
			foreign.close();
			await store.close();
		}
	});

	it("detaches received bytes and frozen row graphs on every bounded page", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const store = createNodeDurableLiveJournalStore({ primaryFilename: primary("page-copies") });
		const values = exactInputs();
		try {
			expect(await store.installGenesis(values.install)).toMatchObject({ ok: true });
			expect(await store.appendAccepted(values.received)).toMatchObject({ ok: true });
			const ready = await store.readiness({ scope: values.scope });
			const input = { scope: values.scope, snapshot: ready.snapshot, limit: 1 };
			const first = await measuredPage(store, input);
			const firstRow = (first.result.rows as Record<string, unknown>[])[0];
			const firstBytes = firstRow.exactCanonicalPreimageBytes as Uint8Array;
			const firstSignature = firstRow.detachedSignature as Uint8Array;
			const expectedBytes = new Uint8Array(firstBytes);
			const expectedSignature = new Uint8Array(firstSignature);
			expect(Object.isFrozen(firstRow)).toBe(true);
			expect(Object.isFrozen(firstRow.scope)).toBe(true);
			firstBytes.fill(0);
			firstSignature.fill(0);
			const second = await measuredPage(store, input);
			const secondRow = (second.result.rows as Record<string, unknown>[])[0];
			expect(secondRow).not.toBe(firstRow);
			expect(secondRow.exactCanonicalPreimageBytes).toEqual(expectedBytes);
			expect(secondRow.detachedSignature).toEqual(expectedSignature);
			expect((secondRow.exactCanonicalPreimageBytes as Uint8Array).buffer).not.toBe(firstBytes.buffer);
			expect(second.materialized[0].rows).toBe(1);
		} finally {
			await store.close();
		}
	});

	it("preserves wrong-scope, forged token, malformed input and stale high-watermark failures", async () => {
		const { store, filename, values, ready } = await populated("page-token", 8);
		const token = ready.snapshot as Readonly<Record<string, unknown>>;
		const foreign = allowOutOfBandWrites(new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`));
		try {
			expect(
				await store.readPage({
					scope: values.scope,
					snapshot: { ...token, orderedRowDigest: "f".repeat(64) },
				})
			).toEqual({ ok: false, kind: "digest-mismatch" });
			expect(
				await store.readPage({
					scope: values.scope,
					snapshot: { ...token, highWatermark: 9 },
				})
			).toEqual({ ok: false, kind: "stale-snapshot" });
			expect(
				await store.readPage({
					scope: values.scope,
					snapshot: token,
					limit: 129,
				})
			).toEqual({ ok: false, kind: "malformed-input" });
			const wrong = { ...values.scope, anchorDigest: "f".repeat(64) };
			expect(
				await store.readPage({
					scope: wrong,
					snapshot: { ...token, scope: wrong },
				})
			).toEqual({ ok: false, kind: "wrong-scope" });
			foreign.exec(
				"BEGIN IMMEDIATE; DELETE FROM accepted_entries WHERE journal_sequence=7; UPDATE scopes SET next_journal_sequence=7; COMMIT"
			);
			expect(await store.readPage({ scope: values.scope, snapshot: token })).toEqual({
				ok: false,
				kind: "stale-snapshot",
			});
		} finally {
			foreign.close();
			await store.close();
		}
	});
});

describe("SQLite bounded snapshot validation ownership", () => {
	it("reuses original leaf facts across fresh SQL captures, detaches public bytes, and starts a new owner on reopen", async () => {
		const candidate = await loadSnapshotValidationObservedCandidate();
		const filename = primary("snapshot-validation-owner");
		const values = exactInputs();
		const background = generatedInputs("9");
		const store = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
		let other: JournalStore | undefined;
		let reopened: JournalStore | undefined;
		try {
			expect(await store.installGenesis(values.install)).toMatchObject({ ok: true });
			expect(await store.appendAccepted(values.received)).toMatchObject({ ok: true, journalSequence: 0 });
			expect(await store.appendAccepted({ ...values.local, vertexDigest: "6".repeat(64) })).toMatchObject({
				ok: true,
				journalSequence: 1,
			});
			other = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
			expect(await other.installGenesis(background.install)).toMatchObject({ ok: true });
			const firstObservation = candidate.snapshotValidationObservations.length;
			const ready = await measuredPage(store, { scope: values.scope }, "readiness");
			expect(ready.result).toMatchObject({ ok: true, ready: true, rowCount: 2 });
			expect(ready.materialized).toContainEqual(expect.objectContaining({ rows: 2 }));
			const readinessObservation = candidate.snapshotValidationObservations
				.slice(firstObservation)
				.find(({ kind }) => kind === "readiness");
			const owner = readinessObservation?.validation;
			expect(owner).toBeDefined();
			expect(
				candidate.snapshotValidationObservations.some(
					({ kind, validation }) => kind === "create" && validation === owner
				)
			).toBe(true);

			const freshPage = async (authorSequence: number): Promise<Readonly<Record<string, unknown>>> => {
				// A legal second-facade commit in another scope changes SQLite's
				// data_version, forcing a complete actual read of unchanged A rows.
				expect(
					await required(other).appendAccepted({
						...background.local,
						authorSequence,
						vertexDigest: (authorSequence + 10).toString(16).padStart(64, "0"),
					})
				).toMatchObject({ ok: true });
				const before = { ...candidate.snapshotValidationComputations };
				const from = candidate.snapshotValidationObservations.length;
				const page = await measuredPage(store, { scope: values.scope, snapshot: ready.result.snapshot, limit: 2 });
				expect(page.result).toMatchObject({ ok: true, rows: [{ journalSequence: 0 }, { journalSequence: 1 }] });
				expect(page.materialized).toContainEqual(expect.objectContaining({ rows: 2 }));
				expect(candidate.snapshotValidationComputations).toEqual(before);
				expect(candidate.snapshotValidationObservations.slice(from)).toContainEqual({
					kind: "snapshot",
					objectId: values.scope.objectId,
					validation: owner,
				});
				return page.result;
			};
			const first = await freshPage(0);
			const firstRow = (first.rows as Readonly<Record<string, unknown>>[])[0];
			const expectedBytes = new Uint8Array(firstRow.exactCanonicalPreimageBytes as Uint8Array);
			const expectedSignature = new Uint8Array(firstRow.detachedSignature as Uint8Array);
			expect(Object.isFrozen(firstRow)).toBe(true);
			(firstRow.exactCanonicalPreimageBytes as Uint8Array).fill(0);
			(firstRow.detachedSignature as Uint8Array).fill(0);
			(values.received.exactCanonicalPreimageBytes as Uint8Array).fill(0);
			(values.received.detachedSignature as Uint8Array).fill(0);
			const second = await freshPage(1);
			const secondRow = (second.rows as Readonly<Record<string, unknown>>[])[0];
			expect(secondRow.exactCanonicalPreimageBytes).toEqual(expectedBytes);
			expect(secondRow.detachedSignature).toEqual(expectedSignature);
			expect((secondRow.exactCanonicalPreimageBytes as Uint8Array).buffer).not.toBe(
				(firstRow.exactCanonicalPreimageBytes as Uint8Array).buffer
			);

			expect(
				await other.appendAccepted({ ...background.local, authorSequence: 2, vertexDigest: "b".repeat(64) })
			).toMatchObject({ ok: true });
			const beforeReadiness = { ...candidate.snapshotValidationComputations };
			const fromReadiness = candidate.snapshotValidationObservations.length;
			const refreshed = await measuredPage(store, { scope: values.scope }, "readiness");
			expect(refreshed.result).toEqual(ready.result);
			expect(refreshed.materialized).toContainEqual(expect.objectContaining({ rows: 2 }));
			expect(candidate.snapshotValidationComputations).toEqual(beforeReadiness);
			expect(candidate.snapshotValidationObservations.slice(fromReadiness)).toContainEqual({
				kind: "readiness",
				objectId: values.scope.objectId,
				validation: owner,
			});
			const otherOwners = candidate.snapshotValidationObservations
				.filter(({ objectId, validation }) => objectId === background.scope.objectId && validation !== undefined)
				.map(({ validation }) => validation);
			expect(otherOwners.length).toBeGreaterThan(0);
			expect(otherOwners.every((validation) => validation !== undefined && validation !== owner)).toBe(true);

			await store.close();
			reopened = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
			const beforeReopen = { ...candidate.snapshotValidationComputations };
			const fromReopen = candidate.snapshotValidationObservations.length;
			const afterReopen = await measuredPage(reopened, {
				scope: values.scope,
				snapshot: ready.result.snapshot,
				limit: 2,
			});
			expect(afterReopen.result).toEqual(second);
			expect(afterReopen.materialized).toContainEqual(expect.objectContaining({ rows: 2 }));
			const reopenedOwner = candidate.snapshotValidationObservations
				.slice(fromReopen)
				.find(({ kind }) => kind === "snapshot")?.validation;
			expect(reopenedOwner).toBeDefined();
			expect(reopenedOwner).not.toBe(owner);
			for (const name of ["exactDecoded", "validateReceived", "rowCommitment"] as const)
				expect(candidate.snapshotValidationComputations[name], name).toBeGreaterThan(beforeReopen[name]);
		} finally {
			await reopened?.close();
			await other?.close();
			await store.close();
		}
	});

	it("avoids repeated original kernel work compared with the same native fixture's uncached derivation", async () => {
		const outcomes: {
			readonly counts: readonly SnapshotValidationComputations[];
			readonly results: readonly Readonly<Record<string, unknown>>[];
		}[] = [];
		for (const omitValidation of [false, true]) {
			// The baseline only omits the optional fact owner at the original
			// derivation seam. Both arms run original validation decisions and
			// identical native writes/reads, not timing or estimated call counts.
			const candidate = await loadSnapshotValidationObservedCandidate(omitValidation);
			const filename = primary(`snapshot-validation-ab-${omitValidation}`);
			const store = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
			const values = exactInputs();
			const background = generatedInputs("9");
			let other: JournalStore | undefined;
			try {
				expect(await store.installGenesis(values.install)).toMatchObject({ ok: true });
				expect(await store.appendAccepted(values.received)).toMatchObject({ ok: true });
				expect(await store.appendAccepted({ ...values.local, vertexDigest: "6".repeat(64) })).toMatchObject({
					ok: true,
				});
				other = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
				expect(await other.installGenesis(background.install)).toMatchObject({ ok: true });
				const ready = await store.readiness({ scope: values.scope });
				expect(ready).toMatchObject({ ok: true, ready: true, rowCount: 2 });
				const counts: SnapshotValidationComputations[] = [];
				const results: Readonly<Record<string, unknown>>[] = [];
				for (const [authorSequence, method] of (["readPage", "readiness"] as const).entries()) {
					expect(
						await other.appendAccepted({
							...background.local,
							authorSequence,
							vertexDigest: (authorSequence + 10).toString(16).padStart(64, "0"),
						})
					).toMatchObject({ ok: true });
					const before = { ...candidate.snapshotValidationComputations };
					const read = await measuredPage(
						store,
						method === "readiness"
							? { scope: values.scope }
							: { scope: values.scope, snapshot: ready.snapshot, limit: 2 },
						method
					);
					expect(read.result).toMatchObject({ ok: true });
					expect(read.materialized).toContainEqual(expect.objectContaining({ rows: 2 }));
					counts.push({
						exactDecoded: candidate.snapshotValidationComputations.exactDecoded - before.exactDecoded,
						validateReceived: candidate.snapshotValidationComputations.validateReceived - before.validateReceived,
						rowCommitment: candidate.snapshotValidationComputations.rowCommitment - before.rowCommitment,
					});
					results.push(read.result);
				}
				outcomes.push({ counts, results });
			} finally {
				await other?.close();
				await store.close();
			}
		}
		expect(outcomes[0].results).toEqual(outcomes[1].results);
		for (let index = 0; index < 2; index++) {
			expect(outcomes[0].counts[index]).toEqual({ exactDecoded: 0, validateReceived: 0, rowCommitment: 0 });
			for (const name of ["exactDecoded", "validateReceived", "rowCommitment"] as const)
				expect(outcomes[1].counts[index][name], name).toBeGreaterThan(outcomes[0].counts[index][name]);
		}
	});

	for (const [label, sql] of [
		["sequence", "UPDATE accepted_entries SET journal_sequence=3 WHERE journal_sequence=1"],
		[
			"received-preimage",
			"UPDATE accepted_entries SET received_preimage=zeroblob(length(received_preimage)) WHERE journal_sequence=0",
		],
		[
			"duplicate",
			"BEGIN IMMEDIATE; CREATE TABLE corrupted_entries AS SELECT * FROM accepted_entries; DROP TABLE accepted_entries; ALTER TABLE corrupted_entries RENAME TO accepted_entries; UPDATE accepted_entries SET vertex_digest=(SELECT vertex_digest FROM accepted_entries WHERE journal_sequence=0) WHERE journal_sequence=1; COMMIT",
		],
	] as const) {
		it(`refuses fresh native ${label} corruption after successful leaf enrollment`, async () => {
			const candidate = await loadSnapshotValidationObservedCandidate();
			const filename = primary(`snapshot-validation-${label}`);
			const store = candidate.createNodeDurableLiveJournalStore({ primaryFilename: filename });
			const values = exactInputs();
			let foreign: DatabaseSync | undefined;
			try {
				expect(await store.installGenesis(values.install)).toMatchObject({ ok: true });
				expect(await store.appendAccepted(values.received)).toMatchObject({ ok: true });
				expect(await store.appendAccepted({ ...values.local, vertexDigest: "6".repeat(64) })).toMatchObject({
					ok: true,
				});
				expect(await store.readiness({ scope: values.scope })).toMatchObject({ ok: true, ready: true, rowCount: 2 });
				const owner = candidate.snapshotValidationObservations.findLast(({ kind }) => kind === "readiness")?.validation;
				expect(owner).toBeDefined();
				foreign = new DatabaseSync(`${filename}.drp-live-journal-v1.sqlite`);
				// Negative native integrity fixture, matching the current retirement
				// tests' explicit UDF. Catalog replacement is only for bypassing
				// native UNIQUE in the duplicate-corruption case.
				foreign.function("journal_retirement_allows", (_objectId, _epoch, _anchorDigest) => 1);
				foreign.exec(sql);
				const from = candidate.snapshotValidationObservations.length;
				const measured = await measuredPage(store, { scope: values.scope }, "readiness");
				expect(measured.materialized).toContainEqual(expect.objectContaining({ rows: 2 }));
				expect(measured.result).toEqual({ ok: false, kind: "store-poisoned" });
				expect(candidate.snapshotValidationObservations.slice(from)).toContainEqual({
					kind: "readiness",
					objectId: values.scope.objectId,
					validation: owner,
				});
				expect(await store.readiness({ scope: values.scope })).toEqual({ ok: false, kind: "store-poisoned" });
			} finally {
				foreign?.close();
				await store.close();
			}
		});
	}
});

function acceptedAll(evidence: readonly QueryEvidence[]): readonly QueryEvidence[] {
	return evidence.filter(({ method, tables }) => method === "all" && tables.includes("accepted_entries"));
}

function normalizedTopology(evidence: readonly QueryEvidence[]): string {
	return JSON.stringify(
		evidence.map(({ dataVersion, method, parameters, phase, role, sql, tables }) => ({
			dataVersion,
			method,
			parameterCount: parameters.length,
			phase,
			role,
			sql: sql.trim().replace(/\s+/gu, " "),
			tables,
		}))
	);
}

function explainDetails(primaryFilename: string, evidence: QueryEvidence): readonly string[] {
	const database = new DatabaseSync(`${primaryFilename}.drp-live-journal-v1.sqlite`, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: false,
		readOnly: true,
	});
	try {
		const parameters = evidence.parameters as readonly (bigint | number | string | Uint8Array | null)[];
		return database
			.prepare(`EXPLAIN QUERY PLAN ${evidence.sql}`)
			.all(...parameters)
			.map(({ detail }) => String(detail));
	} finally {
		database.close();
	}
}

function expectIndexedFastAppend(primaryFilename: string, evidence: readonly QueryEvidence[]): void {
	expect(acceptedAll(evidence)).toEqual([]);
	const versions = evidence.filter(({ dataVersion, method }) => dataVersion && method === "get");
	expect(new Set(versions.map(({ operation }) => operation))).toEqual(
		new Set(evidence.map(({ operation }) => operation))
	);
	for (const operation of new Set(versions.map(({ operation }) => operation))) {
		const operationVersions = versions.filter((evidence) => evidence.operation === operation);
		expect(
			operationVersions.map(({ phase }) => phase),
			operation
		).toEqual(["writer", "postcommit", "readonly", "outside"]);
		expect(
			operationVersions.every(({ dataVersionValue }) => Number.isSafeInteger(dataVersionValue)),
			operation
		).toBe(true);
		expect(new Set(operationVersions.map(({ dataVersionValue }) => dataVersionValue)), operation).toHaveLength(1);
	}
	const indexed = evidence.filter(
		(item) =>
			item.method === "get" && !item.dataVersion && (item.table === "scopes" || item.table === "accepted_entries")
	);
	expect(indexed.length).toBeGreaterThanOrEqual(4);
	const planned = indexed.map((item) => ({ item, details: explainDetails(primaryFilename, item) }));
	for (const { details } of planned) {
		expect(details.some((detail) => /\bSEARCH\b/u.test(detail))).toBe(true);
		expect(details.some((detail) => /\bSCAN(?:\s+TABLE)?\s+accepted_entries\b/u.test(detail))).toBe(false);
	}
	const detailFor = (pattern: RegExp): readonly string[] =>
		planned.filter(({ item }) => pattern.test(item.sql)).flatMap(({ details }) => details);
	expect(detailFor(/\bFROM\s+(?:main\.)?scopes\b/iu).some((detail) => /USING PRIMARY KEY/iu.test(detail))).toBe(true);
	expect(detailFor(/(?:^|\W)journal_sequence\s*=\s*\?/iu).some((detail) => /USING PRIMARY KEY/iu.test(detail))).toBe(
		true
	);
	expect(detailFor(/vertex_digest\s*=\s*\?/iu).some((detail) => /accepted_entries_2/iu.test(detail))).toBe(true);
	expect(
		detailFor(/local_author\s*=\s*\?[\s\S]*local_author_sequence\s*=\s*\?/iu).some((detail) =>
			/accepted_entries_3/iu.test(detail)
		)
	).toBe(true);
}

function rawClosure(primaryFilename: string): {
	readonly rows: readonly Record<string, unknown>[];
	readonly scopes: readonly Record<string, unknown>[];
} {
	const database = new DatabaseSync(`${primaryFilename}.drp-live-journal-v1.sqlite`, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: false,
		readOnly: true,
	});
	try {
		return {
			rows: database.prepare("SELECT * FROM accepted_entries ORDER BY journal_sequence").all() as Record<
				string,
				unknown
			>[],
			scopes: database.prepare("SELECT * FROM scopes ORDER BY object_id,epoch,anchor_digest").all() as Record<
				string,
				unknown
			>[],
		};
	} finally {
		database.close();
	}
}

function corruptReceivedSignature(primaryFilename: string, objectId: string, byteLength = 63): void {
	const database = allowOutOfBandWrites(
		new DatabaseSync(`${primaryFilename}.drp-live-journal-v1.sqlite`, {
			allowExtension: false,
			enableDoubleQuotedStringLiterals: false,
			enableForeignKeyConstraints: false,
			readOnly: false,
		})
	);
	try {
		database.exec("BEGIN IMMEDIATE");
		const update = database
			.prepare(
				`UPDATE accepted_entries SET received_signature=zeroblob(${byteLength}) WHERE object_id=? AND journal_sequence=0`
			)
			.run(objectId);
		if (update.changes !== 1) throw new Error("test-owned corruption target was not unique");
		database.exec("COMMIT");
	} catch (error) {
		try {
			database.exec("ROLLBACK");
		} catch {
			// Preserve the test-owned corruption failure.
		}
		throw error;
	} finally {
		database.close();
	}
}

/**
 * The frozen p4 catalog plus the ea4eb158 native retirement additions: the nullable
 * closed_membership_bytes scope column (as SQLite spells an ADD COLUMN), the
 * retirement_controls table, and the six owner-fence triggers.
 * @returns Rows in sqlite_schema ORDER BY type,name order.
 */
function currentNodeSqliteCatalog(): readonly Record<string, unknown>[] {
	const fence = (table: string, operation: "DELETE" | "INSERT" | "UPDATE"): Record<string, unknown> => {
		const allows = (ref: string): string =>
			`journal_retirement_allows(${ref}.object_id,${ref}.epoch,${ref}.anchor_digest)=0`;
		const when =
			operation === "UPDATE" ? `${allows("OLD")} OR ${allows("NEW")}` : allows(operation === "DELETE" ? "OLD" : "NEW");
		const name = `retirement_${table}_${operation.toLowerCase()}`;
		return {
			name,
			sql: `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT,'retirement-fenced'); END`,
			tbl_name: table,
			type: "trigger",
		};
	};
	const rows: Record<string, unknown>[] = [
		...P4_NODE_SQLITE_CATALOG.map((row) =>
			row.name === "scopes"
				? {
						...row,
						sql: String(row.sql).replace(
							"exact_parameters_carrier BLOB NOT NULL,",
							"exact_parameters_carrier BLOB NOT NULL, closed_membership_bytes BLOB,"
						),
					}
				: { ...row }
		),
		{
			name: "retirement_controls",
			sql: "CREATE TABLE retirement_controls (object_id TEXT PRIMARY KEY, record BLOB NOT NULL, plan_record BLOB) WITHOUT ROWID",
			tbl_name: "retirement_controls",
			type: "table",
		},
		...["accepted_entries", "scopes"].flatMap((table) =>
			(["DELETE", "INSERT", "UPDATE"] as const).map((operation) => fence(table, operation))
		),
	];
	const key = (row: Record<string, unknown>): string => `${String(row.type)}\u0000${String(row.name)}`;
	return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function rawCatalog(primaryFilename: string): readonly Record<string, unknown>[] {
	const database = new DatabaseSync(`${primaryFilename}.drp-live-journal-v1.sqlite`, {
		allowExtension: false,
		enableDoubleQuotedStringLiterals: false,
		enableForeignKeyConstraints: false,
		readOnly: true,
	});
	try {
		return database
			.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name")
			.all() as readonly Record<string, unknown>[];
	} finally {
		database.close();
	}
}

function applyNodeReadbackFate(
	primaryFilename: string,
	operation: "append" | "install",
	fate: "exact-old" | "mixed"
): void {
	const database = allowOutOfBandWrites(
		new DatabaseSync(`${primaryFilename}.drp-live-journal-v1.sqlite`, {
			allowExtension: false,
			enableDoubleQuotedStringLiterals: false,
			enableForeignKeyConstraints: false,
			readOnly: false,
		})
	);
	try {
		database.exec("BEGIN IMMEDIATE");
		if (operation === "install") {
			if (fate === "exact-old") database.exec("DELETE FROM scopes");
			else database.exec("UPDATE scopes SET detached_anchor_signature=zeroblob(64)");
		} else if (fate === "exact-old") {
			database.exec("DELETE FROM accepted_entries");
			database.exec("UPDATE scopes SET next_journal_sequence=0");
		} else {
			database.exec("UPDATE scopes SET next_journal_sequence=0");
		}
		database.exec("COMMIT");
	} finally {
		database.close();
	}
}

function runKilled(
	tuple: (typeof P4_NODE_DEATH_TUPLES)[number],
	primaryFilename: string
): Promise<readonly ChildMessage[]> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CHILD.pathname, primaryFilename, JSON.stringify(tuple)], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		const messages: ChildMessage[] = [];
		let armed = false;
		let stderr = "";
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`${tuple.id}: death harness timeout: ${stderr}`));
		}, 10_000);
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (value: string) => (stderr += value));
		child.on("message", (message: ChildMessage) => {
			messages.push(message);
			if (message.kind === "child-error") {
				clearTimeout(timeout);
				reject(new Error(`${tuple.id}: ${message.message}`));
			} else if (message.kind === "checkpoint" && message.edge === tuple.edge && !armed) {
				armed = true;
				child.kill("SIGKILL");
			}
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			clearTimeout(timeout);
			if (!armed) reject(new Error(`${tuple.id}: exited before checkpoint (${String(code)}): ${stderr}`));
			else if (signal !== "SIGKILL") reject(new Error(`${tuple.id}: expected SIGKILL, got ${String(signal)}`));
			else resolve(messages);
		});
	});
}

function runRecovery(tuple: (typeof P4_NODE_DEATH_TUPLES)[number], primaryFilename: string): Promise<ChildMessage> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CHILD.pathname, primaryFilename, JSON.stringify(tuple), "recover"], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		});
		let recovery: ChildMessage | undefined;
		let stderr = "";
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`${tuple.id}: recovery timeout: ${stderr}`));
		}, 10_000);
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (value: string) => (stderr += value));
		child.on("message", (message: ChildMessage) => {
			if (message.kind === "recovery") recovery = message;
			else if (message.kind === "child-error") {
				clearTimeout(timeout);
				reject(new Error(`${tuple.id}: ${message.message}`));
			}
		});
		child.once("error", reject);
		child.once("exit", (code) => {
			clearTimeout(timeout);
			if (code !== 0 || recovery === undefined) {
				reject(new Error(`${tuple.id}: recovery exited ${String(code)}: ${stderr}`));
			} else resolve(recovery);
		});
	});
}

describe("D.93.34 p4-b Node strict live-journal RED", () => {
	it("classifies exact quoted and qualified SQLite journal tables without writer/readback conflation", () => {
		for (const sql of [
			"SELECT * FROM scopes",
			'SELECT * FROM main."scopes"',
			'SELECT * FROM "main"."scopes"',
			"SELECT * FROM `main`.`scopes`",
		]) {
			expect(referencesPhase3a1bP4NodeTable(sql, "scopes")).toBe(true);
			expect(isPhase3a1bP4NodeMutationScopeRead(sql)).toBe(true);
		}
		for (const sql of [
			"SELECT * FROM scope",
			"SELECT 'FROM scopes'",
			"UPDATE accepted_entries SET source_kind = 'FROM scopes'",
			"SELECT * FROM scopes_archive",
		]) {
			expect(referencesPhase3a1bP4NodeTable(sql, "scopes")).toBe(false);
		}
		expect(isPhase3a1bP4NodeMutationScopeRead("UPDATE scopes SET next_journal_sequence = 1")).toBe(false);
	});

	it("round-trips the complete SQLite catalog and forbids permissive migration sediment", () => {
		const database = new DatabaseSync(":memory:", {
			allowExtension: false,
			enableDoubleQuotedStringLiterals: false,
			enableForeignKeyConstraints: false,
			readOnly: false,
		});
		try {
			database.exec(P4_NODE_SCHEMA.scopes);
			database.exec(P4_NODE_SCHEMA.acceptedEntries);
			const rows = database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
			expect(rows).toEqual(P4_NODE_SQLITE_CATALOG);
			expect(rows.filter(({ type }) => type === "trigger" || type === "view")).toEqual([]);
			expect(Object.values(P4_NODE_SCHEMA).every((sql) => !sql.includes("IF NOT EXISTS"))).toBe(true);
		} finally {
			database.close();
		}
	});

	it("uses exactly one readonly snapshot for readiness and each page and readbacks idempotent no-write paths", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const store = createNodeDurableLiveJournalStore({ primaryFilename: primary("readonly-ledger") });
		const values = exactInputs();
		try {
			takePhase3a1bP4NodeObservationLedger();
			await observePhase3a1bP4NodeOperation("genesis-new", () => store.installGenesis(values.install));
			await observePhase3a1bP4NodeOperation("genesis-repeat", () => store.installGenesis(values.install));
			await observePhase3a1bP4NodeOperation("received-new", () => store.appendAccepted(values.received));
			await observePhase3a1bP4NodeOperation("received-repeat", () => store.appendAccepted(values.received));
			await observePhase3a1bP4NodeOperation("local-cross-kind", () => store.appendAccepted(values.local));
			const local = { ...values.local, authorSequence: 1, vertexDigest: "6".repeat(64) };
			await observePhase3a1bP4NodeOperation("local-new", () => store.appendAccepted(local));
			await observePhase3a1bP4NodeOperation("local-repeat", () => store.appendAccepted(local));
			await observePhase3a1bP4NodeOperation("local-ref-conflict", () =>
				store.appendAccepted({ ...local, vertexDigest: "7".repeat(64) })
			);
			const ready = await observePhase3a1bP4NodeOperation("readiness", () => store.readiness({ scope: values.scope }));
			await observePhase3a1bP4NodeOperation("page", () =>
				store.readPage({ afterSequence: null, limit: 64, scope: values.scope, snapshot: ready.snapshot })
			);
			const ledger = takePhase3a1bP4NodeObservationLedger();
			const expectOneSnapshot = (label: string): void => {
				const begin = ledger.filter((event) => event.startsWith(`${label}:target:readonly-begin:`));
				const commit = ledger.filter((event) => event.startsWith(`${label}:target:readonly-commit:`));
				const queries = ledger.filter((event) => event.startsWith(`${label}:target:closure-query:readonly:`));
				expect(begin).toHaveLength(1);
				expect(commit).toHaveLength(1);
				expect(queries.map((event) => event.split(":").at(-2)).sort()).toEqual(["accepted_entries", "scopes"]);
				const connections = [...begin, ...commit, ...queries].map((event) => event.split(":").at(-1));
				expect(new Set(connections).size).toBe(1);
				expect(
					ledger.filter(
						(event) =>
							event.startsWith(`${label}:target:closure-query:outside:`) ||
							event.startsWith(`${label}:target:closure-query:postcommit:`)
					)
				).toEqual([]);
				expect(ledger.filter((event) => event === `${label}:target:return`)).toHaveLength(1);
			};
			for (const label of [
				"genesis-new",
				"genesis-repeat",
				"received-new",
				"received-repeat",
				"local-cross-kind",
				"local-new",
				"local-repeat",
			]) {
				expect(ledger.filter((event) => event === `${label}:target:begin-immediate`)).toHaveLength(1);
				expect(ledger.filter((event) => event === `${label}:target:commit`)).toHaveLength(1);
				expectOneSnapshot(label);
			}
			expect(ledger.filter((event) => event === "local-ref-conflict:target:begin-immediate")).toHaveLength(1);
			expect(ledger.filter((event) => event === "local-ref-conflict:target:rollback")).toHaveLength(1);
			expectOneSnapshot("local-ref-conflict");
			expectOneSnapshot("readiness");
			expectOneSnapshot("page");
		} finally {
			await store.close();
		}
	});

	it("uses only indexed addressed evidence for validated received and local monotonic appends", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("addressed-indexes");
		const store = createNodeDurableLiveJournalStore({ primaryFilename });
		const first = generatedInputs("1", 0);
		const second = generatedInputs("1", 1);
		try {
			expect(await store.installGenesis(first.install)).toMatchObject({ ok: true });
			takeQueryEvidence();
			takePhase3a1bP4NodeObservationLedger();
			expect(
				await observePhase3a1bP4NodeOperation("addressed-received", () => store.appendAccepted(first.received))
			).toMatchObject({ idempotent: false, journalSequence: 0, ok: true, sourceKind: "received" });
			expect(
				await observePhase3a1bP4NodeOperation("addressed-local", () => store.appendAccepted(second.local))
			).toMatchObject({ idempotent: false, journalSequence: 1, ok: true, sourceKind: "local-issued" });
			const evidence = takeQueryEvidence();
			expectIndexedFastAppend(primaryFilename, evidence);
			expect(new Set(evidence.map(({ connection }) => connection))).toHaveLength(1);
			expect(
				evidence
					.filter(({ method, sql }) => method === "get" && /(?:^|\W)journal_sequence\s*=\s*\?/iu.test(sql))
					.map(({ operation, parameters }) => [operation, parameters.at(-1)])
			).toEqual([
				["addressed-received", 0],
				["addressed-local", 1],
			]);
			const topology = takePhase3a1bP4NodeObservationLedger();
			for (const label of ["addressed-received", "addressed-local"]) {
				expect(topology.filter((event) => event === `${label}:target:begin-immediate`)).toHaveLength(1);
				expect(topology.filter((event) => event === `${label}:target:commit`)).toHaveLength(1);
				expect(topology.filter((event) => event.startsWith(`${label}:target:readonly-begin:`))).toHaveLength(1);
				expect(topology.filter((event) => event.startsWith(`${label}:target:readonly-commit:`))).toHaveLength(1);
			}
		} finally {
			await store.close();
		}
	});

	it("keeps validated monotonic append statement topology constant without accepted-row materialization", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("addressed-bounded-loop");
		const store = createNodeDurableLiveJournalStore({ primaryFilename });
		try {
			await store.installGenesis(generatedInputs("3").install);
			takeQueryEvidence();
			for (let index = 0; index < 12; index += 1) {
				const values = generatedInputs("3", index);
				expect(
					await observePhase3a1bP4NodeOperation(`bounded-${index}`, () => store.appendAccepted(values.received))
				).toMatchObject({ idempotent: false, journalSequence: index, ok: true });
			}
			const evidence = takeQueryEvidence();
			expect(acceptedAll(evidence)).toEqual([]);
			const perAppendEvidence = Array.from({ length: 12 }, (_, index) =>
				evidence.filter(({ operation }) => operation === `bounded-${index}`)
			);
			const perAppend = perAppendEvidence.map((operationEvidence) => operationEvidence.length);
			expect(new Set(perAppend)).toHaveLength(1);
			expect(perAppend[0]).toBeGreaterThan(0);
			expect(perAppend[0]).toBeLessThanOrEqual(16);
			expect(new Set(perAppendEvidence.map(normalizedTopology))).toHaveLength(1);
		} finally {
			await store.close();
		}
	});

	it("fully validates one reopened append, refreshes after external drift, then returns to addressed probes", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("addressed-reopen-drift");
		const first = createNodeDurableLiveJournalStore({ primaryFilename });
		try {
			await first.installGenesis(generatedInputs("4").install);
			await first.appendAccepted(generatedInputs("4", 0).received);
		} finally {
			await first.close();
		}

		const reopened = createNodeDurableLiveJournalStore({ primaryFilename });
		try {
			takeQueryEvidence();
			expect(
				await observePhase3a1bP4NodeOperation("reopen-full", () =>
					reopened.appendAccepted(generatedInputs("4", 1).local)
				)
			).toMatchObject({ idempotent: false, journalSequence: 1, ok: true });
			expect(
				await observePhase3a1bP4NodeOperation("reopen-fast", () =>
					reopened.appendAccepted(generatedInputs("4", 2).local)
				)
			).toMatchObject({ idempotent: false, journalSequence: 2, ok: true });
			let evidence = takeQueryEvidence();
			expect(acceptedAll(evidence.filter(({ operation }) => operation === "reopen-full")).length).toBeGreaterThan(0);
			expect(acceptedAll(evidence.filter(({ operation }) => operation === "reopen-fast"))).toEqual([]);

			const other = createNodeDurableLiveJournalStore({ primaryFilename });
			try {
				expect(await other.appendAccepted(generatedInputs("4", 3).local)).toMatchObject({
					idempotent: false,
					journalSequence: 3,
					ok: true,
				});
			} finally {
				await other.close();
			}
			takeQueryEvidence();
			expect(
				await observePhase3a1bP4NodeOperation("external-drift-full", () =>
					reopened.appendAccepted(generatedInputs("4", 4).local)
				)
			).toMatchObject({ idempotent: false, journalSequence: 4, ok: true });
			expect(
				await observePhase3a1bP4NodeOperation("external-drift-fast", () =>
					reopened.appendAccepted(generatedInputs("4", 5).local)
				)
			).toMatchObject({ idempotent: false, journalSequence: 5, ok: true });
			evidence = takeQueryEvidence();
			expect(
				acceptedAll(evidence.filter(({ operation }) => operation === "external-drift-full")).length
			).toBeGreaterThan(0);
			expect(acceptedAll(evidence.filter(({ operation }) => operation === "external-drift-fast"))).toEqual([]);
		} finally {
			await reopened.close();
		}
	});

	it("keeps independently validated scope watermarks when fast appends alternate", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("addressed-two-scopes");
		const store = createNodeDurableLiveJournalStore({ primaryFilename });
		try {
			await store.installGenesis(generatedInputs("6").install);
			await store.installGenesis(generatedInputs("7").install);
			takeQueryEvidence();
			for (const [label, input] of [
				["scope-a-0", generatedInputs("6", 0).received],
				["scope-b-0", generatedInputs("7", 0).received],
				["scope-a-1", generatedInputs("6", 1).local],
				["scope-b-1", generatedInputs("7", 1).local],
			] as const) {
				expect(await observePhase3a1bP4NodeOperation(label, () => store.appendAccepted(input))).toMatchObject({
					idempotent: false,
					ok: true,
				});
			}
			const evidence = takeQueryEvidence();
			expect(acceptedAll(evidence)).toEqual([]);
			for (const [operation, scope] of [
				["scope-a-0", generatedInputs("6").scope],
				["scope-b-0", generatedInputs("7").scope],
				["scope-a-1", generatedInputs("6").scope],
				["scope-b-1", generatedInputs("7").scope],
			] as const) {
				const scopeGets = evidence.filter(
					(item) => item.operation === operation && item.method === "get" && item.table === "scopes"
				);
				expect(scopeGets.length, operation).toBeGreaterThanOrEqual(2);
				expect(
					scopeGets.map(({ parameters }) => parameters.slice(0, 3)),
					operation
				).toEqual(Array.from({ length: scopeGets.length }, () => [scope.objectId, scope.epoch, scope.anchorDigest]));
			}

			corruptReceivedSignature(primaryFilename, generatedInputs("7").scope.objectId);
			takeQueryEvidence();
			expect(
				await observePhase3a1bP4NodeOperation("scope-a-after-b-corruption", () =>
					store.appendAccepted(generatedInputs("6", 2).local)
				)
			).toMatchObject({ idempotent: false, journalSequence: 2, ok: true });
			expect(
				await observePhase3a1bP4NodeOperation("scope-b-after-corruption", () =>
					store.appendAccepted(generatedInputs("7", 2).local)
				)
			).toEqual({ kind: "store-poisoned", ok: false });
			const driftEvidence = takeQueryEvidence();
			expect(
				acceptedAll(driftEvidence.filter(({ operation }) => operation === "scope-a-after-b-corruption")).length
			).toBeGreaterThan(0);
			expect(
				acceptedAll(driftEvidence.filter(({ operation }) => operation === "scope-b-after-corruption")).length
			).toBeGreaterThan(0);
			expect(
				rawClosure(primaryFilename)
					.rows.filter(({ object_id: objectId }) => objectId === generatedInputs("7").scope.objectId)
					.map(({ journal_sequence: sequence }) => sequence)
			).toEqual([0, 1]);
		} finally {
			await store.close();
		}
	});

	it("falls back and poisons both received and local appends when prior corruption lands before or after target commit", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		for (const timing of ["before", "after"] as const) {
			for (const sourceKind of ["received", "local-issued"] as const) {
				const primaryFilename = primary(`addressed-corrupt-${timing}-${sourceKind}`);
				const store = createNodeDurableLiveJournalStore({ primaryFilename });
				const values = generatedInputs("8", 1);
				const candidate = sourceKind === "received" ? values.received : values.local;
				const corrupt = (): void => corruptReceivedSignature(primaryFilename, values.scope.objectId);
				try {
					await store.installGenesis(values.install);
					await store.appendAccepted(generatedInputs("8", 0).received);
					if (timing === "before") corrupt();
					else armPhase3a1bP4NodeReadbackFault("exact-new", corrupt);
					takeQueryEvidence();
					const result = await observePhase3a1bP4NodeOperation(`corrupt-${timing}-${sourceKind}`, () =>
						store.appendAccepted(candidate)
					);
					expect(result, `${timing}/${sourceKind}`).toEqual({ kind: "store-poisoned", ok: false });
					expect(acceptedAll(takeQueryEvidence()).length, `${timing}/${sourceKind}`).toBeGreaterThan(0);
					expect(await store.readiness({ scope: values.scope }), `${timing}/${sourceKind}`).toEqual({
						kind: "store-poisoned",
						ok: false,
					});
					const closure = rawClosure(primaryFilename);
					expect(
						closure.rows.map(({ journal_sequence: sequence }) => sequence),
						`${timing}/${sourceKind}`
					).toEqual(timing === "before" ? [0] : [0, 1]);
				} finally {
					await store.close();
				}
			}
		}
	});

	it("invalidates addressed and full-fallback evidence when another facade commits between version reads", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		for (const mode of ["inside", "fallback"] as const) {
			const primaryFilename = primary(`addressed-version-bracket-${mode}`);
			const store = createNodeDurableLiveJournalStore({ primaryFilename });
			const values = generatedInputs("9", 1);
			try {
				await store.installGenesis(values.install);
				await store.appendAccepted(generatedInputs("9", 0).received);
				armPhase3a1bP4NodeDataVersionInterleaves(
					mode === "inside"
						? [
								{
									callback: (): void => corruptReceivedSignature(primaryFilename, values.scope.objectId, 63),
									occurrence: 1,
									phase: "postcommit",
								},
							]
						: [
								{
									callback: (): void => corruptReceivedSignature(primaryFilename, values.scope.objectId, 63),
									occurrence: 1,
									phase: "readonly",
								},
								{
									callback: (): void => corruptReceivedSignature(primaryFilename, values.scope.objectId, 62),
									occurrence: 2,
									phase: "readonly",
								},
							]
				);
				takeQueryEvidence();
				takePhase3a1bP4NodeObservationLedger();
				const result = await observePhase3a1bP4NodeOperation(`version-bracket-${mode}`, () =>
					store.appendAccepted(values.local)
				);
				expect(result, mode).toEqual(
					mode === "inside" ? { kind: "store-poisoned", ok: false } : { kind: "outcome-unknown", ok: false }
				);
				const ledger = takePhase3a1bP4NodeObservationLedger();
				expect(
					ledger.filter((event) => event.startsWith(`version-bracket-${mode}:distinct:data-version-interleave:`)),
					mode
				).toHaveLength(mode === "inside" ? 1 : 2);
				const evidence = takeQueryEvidence().filter(({ operation }) => operation === `version-bracket-${mode}`);
				expect(acceptedAll(evidence).length, mode).toBeGreaterThan(0);
				expect(
					new Set(evidence.filter(({ dataVersion }) => dataVersion).map(({ dataVersionValue }) => dataVersionValue))
						.size
				).toBeGreaterThan(1);
			} finally {
				await store.close();
			}
		}
	});

	it("routes all four shared pure decisions through the real Node adapter build", async () => {
		const { createNodeDurableLiveJournalStore } = await loadDecisionMutantCandidate();
		for (const mode of ["capture", "duplicate", "snapshot", "observation"] as const) {
			const primaryFilename = primary(`decision-${mode}`);
			const store = createNodeDurableLiveJournalStore({ primaryFilename });
			const material = loadMaterial();
			const values = exactInputs(material);
			try {
				if (mode === "capture") Reflect.set(globalThis, "__TS_DRP_P4_LIVE_JOURNAL_DECISION_MUTANT__", mode);
				const installed = await store.installGenesis(values.install);
				if (mode === "capture") {
					expect(installed).toMatchObject({ ok: false });
					expect(rawClosure(primaryFilename)).toEqual({ rows: [], scopes: [] });
					continue;
				}
				expect(installed).toMatchObject({ ok: true });
				if (mode === "duplicate" || mode === "snapshot") {
					expect(await store.appendAccepted(values.received)).toMatchObject({ idempotent: false, ok: true });
				}
				Reflect.set(globalThis, "__TS_DRP_P4_LIVE_JOURNAL_DECISION_MUTANT__", mode);
				const result =
					mode === "snapshot"
						? await store.readiness({ scope: values.scope })
						: await store.appendAccepted(values.received);
				expect(result).toMatchObject({ ok: false });
				expect(result).not.toMatchObject({ idempotent: true, ok: true });
				const closure = rawClosure(primaryFilename);
				expect(closure.rows).toHaveLength(1);
				expect(closure.rows[0]).toMatchObject({
					anchor_digest: material.anchorDigest,
					epoch: 0,
					journal_sequence: 0,
					local_author: null,
					local_author_sequence: null,
					object_id: material.objectId,
					source_kind: "received",
					vertex_digest: material.vertexDigest,
				});
				expect(Buffer.from(closure.rows[0]?.received_preimage as Uint8Array).toString("hex")).toBe(material.vertexHex);
				expect(Buffer.from(closure.rows[0]?.received_signature as Uint8Array).toString("hex")).toBe(
					material.signatureHex
				);
				expect(closure.scopes).toMatchObject([
					{
						anchor_digest: material.anchorDigest,
						next_journal_sequence: 1,
						object_id: material.objectId,
						parameters_digest: material.parametersDigest,
					},
				]);
			} finally {
				Reflect.deleteProperty(globalThis, "__TS_DRP_P4_LIVE_JOURNAL_DECISION_MUTANT__");
				await store.close();
			}
		}
	});

	it("pins the exact additive package subpath, dependency, filename and unchanged root bytes", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIRECTORY, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
			exports?: Record<string, unknown>;
		};
		expect(manifest.exports?.["./live-journal"]).toEqual({
			import: "./dist/src/live-journal.js",
			types: "./dist/src/live-journal.d.ts",
		});
		expect(manifest.dependencies?.["@ts-drp/live-journal"]).toBe("0.11.0");
		// The subpath list is a governed, versioned pin (fixtures/package-export-pin.json): every change is a new
		// version with an append-only history entry citing a decision row of the log. Version 1 is this test's
		// original list; version 2 adds ./durable-worker (durability E, row 201).
		const pin = JSON.parse(
			fs.readFileSync(path.join(PACKAGE_DIRECTORY, "tests/fixtures/package-export-pin.json"), "utf8")
		) as {
			version: number;
			exports: string[];
			optional: string[];
			entries: Record<string, unknown>;
			decisionLog: string;
			history: { version: number; row: number | null; adds: string[]; removes: string[]; reason: string }[];
		};
		// Append-only: the earlier entries' bytes are frozen here (a rewrite of history fails); a new version appends.
		const entryDigest = (entry: unknown): string => createHash("sha256").update(JSON.stringify(entry)).digest("hex");
		expect(pin.history.slice(0, 2).map(entryDigest)).toEqual([
			"004bd67911a22d0cccee376320bde60e3eea88541a4d2cee870f81dc856114aa",
			"ddd8babbef6aafecfa06430c16300b3eb056367bb8b1fd476f2f8c8aa655a52a",
		]);
		expect(pin.history.map((entry) => entry.version)).toEqual(pin.history.map((_, index) => index + 1));
		expect(pin.version).toBe(pin.history.length);
		// Version 1 is exactly this test's original list (before the pin was versioned).
		expect(pin.history[0].adds).toEqual([
			".",
			"./issuance",
			"./issuance-maintenance",
			"./live-journal",
			// ea4eb158: room-head, seal evidence/vote and the shared v3 room host.
			"./room-head",
			"./seal-evidence",
			"./seal-vote",
			"./snapshot-transfer",
			"./v3-room-host",
		]);
		expect(pin.optional).toEqual(["./maintenance"]);
		// The pin is the replay of its history, and every entry after the first cites a decision row in the log.
		const replayed = new Set<string>();
		for (const entry of pin.history) {
			for (const added of entry.adds) replayed.add(added);
			for (const removed of entry.removes) replayed.delete(removed);
		}
		expect([...replayed].sort()).toEqual(pin.exports);
		const log = fs.readFileSync(path.join(PACKAGE_DIRECTORY, "../..", pin.decisionLog), "utf8");
		const rows = new Set([...log.matchAll(/^\| (\d+) \|/gmu)].map((match) => Number(match[1])));
		for (const entry of pin.history.slice(1)) {
			expect(entry.row, `history entry ${entry.version} cites no decision row`).not.toBeNull();
			expect(
				rows.has(required(entry.row)),
				`history entry ${entry.version} cites row ${entry.row}, not in ${pin.decisionLog}`
			).toBe(true);
		}
		expect(Object.keys(manifest.exports ?? {}).sort()).toEqual(
			[...pin.exports, ...pin.optional.filter((name) => Object.hasOwn(manifest.exports ?? {}, name))].sort()
		);
		for (const [name, entry] of Object.entries(pin.entries)) expect(manifest.exports?.[name]).toEqual(entry);
		expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual([
			// ea4eb158: canonical, keychain, node, protocol-v3 and seal for the room-head/seal/room-host subpaths.
			"@ts-drp/canonical",
			"@ts-drp/compaction",
			"@ts-drp/issuance-store",
			"@ts-drp/keychain",
			"@ts-drp/live-journal",
			"@ts-drp/node",
			"@ts-drp/protocol-v3",
			"@ts-drp/seal",
			"@ts-drp/storage",
		]);
		// The root changed for other owners (a116318a bounded role reader, ea4eb158 archive and
		// native read port); the live journal itself still never reaches the root entry.
		const root = fs.readFileSync(path.join(PACKAGE_DIRECTORY, "src/index.ts"), "utf8");
		expect(root).not.toMatch(/live-journal|LiveJournal/u);
		expect(createHash("sha256").update(root).digest("hex")).toBe(
			"3048a62cce8e5519ccb3cfadc70f1bffbca1dde3dd9719a4d7d56b343d88cdc2"
		);
	});

	it("opens a genuine strict facade with six methods and an injective sidecar filename", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("surface");
		const store = createNodeDurableLiveJournalStore({ primaryFilename });
		try {
			expect(Object.keys(store).sort()).toEqual(
				[
					...P4_NODE_METHODS,
					// Later additive owner ports: historical anchors (02c7b67f), native retirement,
					// read reservation and close membership (ea4eb158), membership point read (9b41a0e4).
					"importHistoricalAnchor",
					"readSignedAnchorEnvelope",
					"acquireNativeReadReservation",
					"acquireRetirementControl",
					"readRetirementImage",
					"recordClosedMembership",
					"readClosedMembership",
					// A settlement drain chunk's local rows in one write (perf/settlement-batch-transaction).
					"appendAcceptedLocalBatch",
				].sort()
			);
			expect(fs.existsSync(primaryFilename)).toBe(false);
			expect(fs.existsSync(`${primaryFilename}.drp-live-journal-v1.sqlite`)).toBe(true);
			expect(rawCatalog(primaryFilename)).toEqual(currentNodeSqliteCatalog());
		} finally {
			await store.close();
		}
	});

	it("serializes concurrent cross-kind writers to one immutable first label and sequence", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("race");
		const first = createNodeDurableLiveJournalStore({ primaryFilename });
		const second = createNodeDurableLiveJournalStore({ primaryFilename });
		const material = loadMaterial();
		const values = exactInputs(material);
		try {
			await first.installGenesis(values.install);
			const results = await Promise.all([first.appendAccepted(values.received), second.appendAccepted(values.local)]);
			expect(results.every((result) => result.ok === true && result.journalSequence === 0)).toBe(true);
			expect(new Set(results.map((result) => result.sourceKind))).toHaveLength(1);
			expect(results.filter((result) => result.idempotent === false)).toHaveLength(1);
			const closure = rawClosure(primaryFilename);
			expect(closure.rows).toHaveLength(1);
			expect(Object.keys(closure.rows[0] ?? {}).sort()).toEqual([
				"anchor_digest",
				"epoch",
				"journal_sequence",
				"local_author",
				"local_author_sequence",
				"object_id",
				"received_preimage",
				"received_signature",
				"source_kind",
				"vertex_digest",
			]);
			const row = closure.rows[0];
			expect(row).toMatchObject({
				anchor_digest: material.anchorDigest,
				epoch: 0,
				journal_sequence: 0,
				object_id: material.objectId,
				vertex_digest: material.vertexDigest,
			});
			if (row?.source_kind === "received") {
				expect(row).toMatchObject({ local_author: null, local_author_sequence: null });
				expect(Buffer.from(row.received_preimage as Uint8Array).toString("hex")).toBe(material.vertexHex);
				expect(Buffer.from(row.received_signature as Uint8Array).toString("hex")).toBe(material.signatureHex);
			} else {
				expect(row).toMatchObject({
					local_author: "creator",
					local_author_sequence: 0,
					received_preimage: null,
					received_signature: null,
					source_kind: "local-issued",
				});
			}
			expect(closure.scopes).toHaveLength(1);
			expect(Object.keys(closure.scopes[0] ?? {}).sort()).toEqual([
				"anchor_digest",
				// ea4eb158: opaque creator-close membership evidence on the scope row.
				"closed_membership_bytes",
				"detached_anchor_signature",
				"epoch",
				"exact_anchor_preimage",
				"exact_parameters_carrier",
				"next_journal_sequence",
				"object_id",
				"parameters_digest",
			]);
			expect(closure.scopes[0]).toMatchObject({
				anchor_digest: material.anchorDigest,
				next_journal_sequence: 1,
				object_id: material.objectId,
				parameters_digest: material.parametersDigest,
			});
			expect(Buffer.from(closure.scopes[0]?.exact_anchor_preimage as Uint8Array).toString("hex")).toBe(
				material.anchorHex
			);
			expect(Buffer.from(closure.scopes[0]?.exact_parameters_carrier as Uint8Array).toString("hex")).toBe(
				material.parametersHex
			);
			expect(Buffer.from(closure.scopes[0]?.detached_anchor_signature as Uint8Array).toString("hex")).toBe(
				material.signatureHex
			);
		} finally {
			await Promise.all([first.close(), second.close()]);
		}
	});

	it("executes the full duplicate/local-reference/cross-kind precedence matrix against SQLite", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		for (const firstKind of ["received", "local-issued"] as const) {
			const primaryFilename = primary(`duplicates-${firstKind}`);
			const store = createNodeDurableLiveJournalStore({ primaryFilename });
			const values = exactInputs();
			try {
				await store.installGenesis(values.install);
				const first = firstKind === "received" ? values.received : values.local;
				expect(await store.appendAccepted(first)).toMatchObject({ idempotent: false, journalSequence: 0, ok: true });
				expect(await store.appendAccepted(first)).toMatchObject({
					idempotent: true,
					journalSequence: 0,
					ok: true,
					sourceKind: firstKind,
				});
				expect(await store.appendAccepted(firstKind === "received" ? values.local : values.received)).toMatchObject({
					idempotent: true,
					journalSequence: 0,
					ok: true,
					sourceKind: firstKind,
				});
				if (firstKind === "received") {
					expect(
						await store.appendAccepted({ ...values.received, detachedSignature: new Uint8Array(64).fill(9) })
					).toEqual({ kind: "evidence-conflict", ok: false });
				} else {
					expect(await store.appendAccepted({ ...values.local, vertexDigest: "6".repeat(64) })).toEqual({
						kind: "evidence-conflict",
						ok: false,
					});
					expect(await store.appendAccepted({ ...values.local, authorSequence: 1 })).toEqual({
						kind: "evidence-conflict",
						ok: false,
					});
				}
				await store.close();
				const closure = rawClosure(primaryFilename);
				expect(closure.rows).toHaveLength(1);
				expect(closure.rows[0]).toMatchObject({ journal_sequence: 0, source_kind: firstKind });
				expect(closure.scopes[0]).toMatchObject({ next_journal_sequence: 1 });
			} finally {
				await store.close();
			}
		}
		const primaryFilename = primary("duplicates-two-index-collision");
		const store = createNodeDurableLiveJournalStore({ primaryFilename });
		const values = exactInputs();
		try {
			await store.installGenesis(values.install);
			expect(await store.appendAccepted(values.local)).toMatchObject({
				idempotent: false,
				journalSequence: 0,
				ok: true,
			});
			expect(
				await store.appendAccepted({ ...values.local, authorSequence: 1, vertexDigest: "6".repeat(64) })
			).toMatchObject({ idempotent: false, journalSequence: 1, ok: true });
			expect(await store.appendAccepted({ ...values.local, vertexDigest: "6".repeat(64) })).toEqual({
				kind: "evidence-conflict",
				ok: false,
			});
			await store.close();
			const closure = rawClosure(primaryFilename);
			expect(closure.rows).toHaveLength(2);
			expect(closure.rows.map(({ journal_sequence: sequence }) => sequence)).toEqual([0, 1]);
			expect(closure.scopes[0]).toMatchObject({ next_journal_sequence: 2 });
		} finally {
			await store.close();
		}
	});

	it("classifies the bounded exact-old/new/mixed/unreadable readback seam without leaking authority", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		for (const operation of ["install", "append"] as const) {
			for (const fate of ["exact-new", "exact-old", "mixed", "unreadable"] as const) {
				const primaryFilename = primary(`fault-${operation}-${fate}`);
				const store = createNodeDurableLiveJournalStore({ primaryFilename });
				const values = exactInputs();
				try {
					if (operation === "append") await store.installGenesis(values.install);
					armPhase3a1bP4NodeReadbackFault(
						fate,
						fate === "exact-old" || fate === "mixed"
							? (): void => applyNodeReadbackFate(primaryFilename, operation, fate)
							: undefined
					);
					const result =
						operation === "install"
							? await store.installGenesis(values.install)
							: await store.appendAccepted(values.received);
					if (fate === "exact-new") {
						expect(result).toMatchObject({ idempotent: false, ok: true });
					} else {
						expect(result).toEqual({
							kind:
								fate === "exact-old" ? "substrate-failure" : fate === "mixed" ? "store-poisoned" : "outcome-unknown",
							ok: false,
						});
					}
					if (fate === "mixed") {
						expect(await store.readiness({ scope: values.scope })).toEqual({ kind: "store-poisoned", ok: false });
					}
				} finally {
					await store.close();
				}
			}
		}
	});

	it("does not poison when a second facade legally commits a distinct row between target commit and readback", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("legal-readback-interleave");
		const first = createNodeDurableLiveJournalStore({ primaryFilename });
		const values = exactInputs();
		try {
			await first.installGenesis(values.install);
			armPhase3a1bP4NodeReadbackInterleave({
				appendInput: { ...values.local, authorSequence: 1, vertexDigest: "6".repeat(64) },
				moduleUrl: new URL("../dist/src/live-journal.js", import.meta.url).href,
				primaryFilename,
				readinessInput: { scope: values.scope },
			});
			takePhase3a1bP4NodeObservationLedger();
			expect(
				await observePhase3a1bP4NodeOperation("append", () => first.appendAccepted(values.received))
			).toMatchObject({
				idempotent: false,
				journalSequence: 0,
				ok: true,
				sourceKind: "received",
			});
			const ledger = takePhase3a1bP4NodeObservationLedger();
			expect(ledger).toEqual(
				expect.arrayContaining([
					"append:distinct:commit",
					"append:distinct:readonly-readback",
					"append:distinct:return",
				])
			);
			const targetConnections = ledger
				.filter(
					(event) =>
						event.startsWith("append:target:readonly-") || event.startsWith("append:target:closure-query:readonly:")
				)
				.map((event) => event.split(":").at(-1));
			expect(new Set(targetConnections).size).toBe(1);
			expect(
				ledger.filter(
					(event) =>
						event.startsWith("append:target:closure-query:outside:") ||
						event.startsWith("append:target:closure-query:postcommit:")
				)
			).toEqual([]);
			expect(ledger.some((event) => event.includes(":closure-query:writer:"))).toBe(false);
			const ordered = [
				ledger.indexOf("append:target:commit"),
				ledger.indexOf("append:distinct:commit"),
				ledger.indexOf("append:distinct:readonly-readback"),
				ledger.indexOf("append:distinct:return"),
				ledger.findIndex((event) => event.startsWith("append:target:readonly-begin:")),
				ledger.indexOf("append:target:return"),
			];
			expect(ordered.every((index) => index >= 0)).toBe(true);
			expect(ordered).toEqual([...ordered].sort((left, right) => left - right));
			expect(await first.readiness({ scope: values.scope })).toMatchObject({ ok: true, ready: true, rowCount: 2 });
			const closure = rawClosure(primaryFilename);
			expect(closure.rows.map(({ journal_sequence: sequence }) => sequence)).toEqual([0, 1]);
			expect(closure.scopes).toMatchObject([{ next_journal_sequence: 2 }]);
		} finally {
			await first.close();
		}
	});

	it("reopens a nonempty WAL without deleting sidecars and observes the exact durable closure", async () => {
		const { createNodeDurableLiveJournalStore } = await loadCandidate();
		const primaryFilename = primary("wal-reopen");
		const first = createNodeDurableLiveJournalStore({ primaryFilename });
		const values = exactInputs();
		try {
			await first.installGenesis(values.install);
			await first.appendAccepted(values.received);
			const wal = `${primaryFilename}.drp-live-journal-v1.sqlite-wal`;
			expect(fs.statSync(wal).size).toBeGreaterThan(0);
			const second = createNodeDurableLiveJournalStore({ primaryFilename });
			try {
				expect(await second.readiness({ scope: values.scope })).toMatchObject({ ok: true, ready: true, rowCount: 1 });
				expect(fs.statSync(wal).size).toBeGreaterThan(0);
			} finally {
				await second.close();
			}
		} finally {
			await first.close();
		}
	});

	it("freezes 18 genuine statement-boundary tuples and a private, production-unreachable preload", () => {
		expect(P4_NODE_DEATH_TUPLES).toHaveLength(36);
		expect(new Set(P4_NODE_DEATH_TUPLES.map(({ id }) => id))).toHaveLength(36);
		expect(P4_NODE_NO_WRITE_DEATH_TUPLES.map(({ scenario }) => scenario)).toEqual([
			"idempotent-genesis",
			"received-repeat",
			"local-repeat",
			"cross-kind-race",
			"local-ref-race",
		]);
		const preload = fs.readFileSync(PRELOAD, "utf8");
		const interleaveWorker = fs.readFileSync(INTERLEAVE_WORKER, "utf8");
		const child = fs.readFileSync(CHILD, "utf8");
		expect(preload).toContain("DatabaseSync.prototype.exec");
		expect(preload).toContain('observe("after-commit"');
		expect(interleaveWorker).toContain("createNodeDurableLiveJournalStore");
		expect(interleaveWorker).toContain("await store.readiness");
		expect(interleaveWorker).toContain("Atomics.notify");
		expect(child).toContain("child-error");
		expect(child).toContain("dist/src/live-journal.js");
		expect(
			JSON.stringify(JSON.parse(fs.readFileSync(path.join(PACKAGE_DIRECTORY, "package.json"), "utf8")))
		).not.toMatch(/phase-3a1b-p4-node-(?:interleave-worker|preload)/u);
	});
});

describe.skipIf(!RUN_LONG)("D.93.34 p4-b genuine Node SIGKILL roster", () => {
	it("kills every install/received/local edge before authority can escape", async () => {
		for (const tuple of P4_NODE_DEATH_TUPLES) {
			const primaryFilename = primary(tuple.id.replaceAll("/", "-"));
			const messages = await runKilled(tuple, primaryFilename);
			expect(
				messages.filter(({ kind }) => kind === "checkpoint"),
				tuple.id
			).toHaveLength(1);
			expect(
				messages.some(({ kind }) => kind === "unexpected-result"),
				tuple.id
			).toBe(false);
			const recovery = await runRecovery(tuple, primaryFilename);
			const expectedReady = tuple.terminalFate === "exact-new" || tuple.scenario !== "install-genesis";
			const expectedRows = tuple.scenario === "install-genesis" || tuple.terminalFate === "old" ? 0 : 1;
			if (expectedReady) {
				expect(recovery.primary, tuple.id).toMatchObject({ ok: true, ready: true, rowCount: expectedRows });
			} else {
				expect(recovery.primary, tuple.id).toMatchObject({ ok: true, ready: false });
				expect(Object.hasOwn(recovery.primary ?? {}, "rowCount"), tuple.id).toBe(false);
			}
			expect(recovery.raw, tuple.id).toEqual(recovery.expectedRaw);
			expect(recovery.raw?.rows, tuple.id).toHaveLength(expectedRows);
			expect(recovery.raw?.scopes, tuple.id).toHaveLength(
				(expectedReady ? 1 : 0) + (tuple.scopeScenario === "two-scopes" ? 1 : 0)
			);
			if (expectedReady) {
				const primaryScope = recovery.raw?.scopes.find((scope) => scope.object_id === loadMaterial().objectId);
				expect(primaryScope, tuple.id).toMatchObject({ next_journal_sequence: expectedRows });
			}
			if (tuple.scopeScenario === "two-scopes") {
				expect(recovery.unaddressed, tuple.id).toMatchObject({ ok: true, ready: true, rowCount: 0 });
			}
		}
	}, 180_000);

	it("kills five no-write repeat/race paths and reopens the byte-identical durable closure", async () => {
		for (const tuple of P4_NODE_NO_WRITE_DEATH_TUPLES) {
			const primaryFilename = primary(tuple.id.replaceAll("/", "-"));
			const messages = await runKilled(tuple as (typeof P4_NODE_DEATH_TUPLES)[number], primaryFilename);
			expect(
				messages.filter(({ kind }) => kind === "checkpoint"),
				tuple.id
			).toHaveLength(1);
			if (tuple.scenario === "cross-kind-race" || tuple.scenario === "local-ref-race") {
				expect(
					messages.some(({ kind }) => kind === "race-writers-invoked"),
					tuple.id
				).toBe(true);
			}
			const recovery = await runRecovery(tuple as (typeof P4_NODE_DEATH_TUPLES)[number], primaryFilename);
			const expectedRows = tuple.scenario === "idempotent-genesis" ? 0 : 1;
			expect(recovery.raw, tuple.id).toEqual(recovery.expectedRaw);
			expect(recovery.raw?.rows).toHaveLength(expectedRows);
			expect(recovery.raw?.scopes).toHaveLength(1);
			expect(recovery.raw?.scopes[0]).toMatchObject({ next_journal_sequence: expectedRows });
		}
	}, 60_000);
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected fixture value is missing");
	return value;
}
