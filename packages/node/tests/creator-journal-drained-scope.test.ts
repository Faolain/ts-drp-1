import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { journalRetirementFrameDigest } from "@ts-drp/live-journal";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { expectPresent } from "./helpers/expect-present.js";
import { backgroundCheckpoint } from "../src/internal/cooperative-work.js";

// Track 50 T1 F3: a closed journal scope whose rows were already collected (only its signed header
// and high watermark remain, its closed membership carrier stripped with the rows) holds no entry
// in the boundary's captured complete image. The classifier retains it as "empty" from that image,
// detached or held, without a native readiness read. "empty" only ever means retain, and it is never
// remembered: whenever a captured image holds entries for the scope, the scope is classified from
// those entries exactly as before. Executes the private production classifier (as
// creator-journal-classification-compound.test.ts does); native ports are controlled premises.
// Model: packages/node/formal/turnover-drained-scope-detached.qnt.
const path = new URL("../src/internal/creator-closed-rollback-data.ts", import.meta.url);
const source = readFileSync(path, "utf8");
const parsed = ts.createSourceFile(path.pathname, source, ts.ScriptTarget.Latest, true);
const compareBytes = (a: Uint8Array, b: Uint8Array): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const equal = (a: unknown, b: unknown): boolean => compareBytes(encodeCanonical(a), encodeCanonical(b)) === 0;
function declaration(name: string): string {
	const found: ts.FunctionDeclaration[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	if (found.length !== 1) throw Error(`PRIVATE_STATEMENT_NOT_UNIQUE:${name}:${found.length}`);
	return found[0].getText(parsed);
}
const classifierCode = [
	"closedNativeJournalScopes",
	"closedJournalFrameAt",
	"closedJournalScopeHasNonLocalRows",
	"closedJournalMembershipPrefix",
	"prepareClosedJournalMembershipPrefix",
	"closedJournalProtectedReplayScopes",
	"classifyClosedJournalDetails",
	"prepareClosedJournalDetails",
	"canPrepareClosedJournalDetails",
	...(source.includes("function closedJournalScopeHasRows(") ? ["closedJournalScopeHasRows"] : []),
]
	.map(declaration)
	.join("\n");
function execute<T>(code: string, context: Record<string, unknown>): T {
	const js = ts.transpileModule(code, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	}).outputText;
	const imports = {
		backgroundCheckpoint,
		decodeCanonical,
		encodeCanonical,
		compareBytes,
		record: decodeCanonical,
		closedRetirementBytes: encodeCanonical,
		closedRetirementEqual: equal,
		closedJournalNativeObservationEqual: equal,
		journalRetirementFrameDigest,
		closedRetirementHex: (value: string): Uint8Array<ArrayBuffer> =>
			Uint8Array.from(expectPresent(value.match(/../gu)), (pair) => Number.parseInt(pair, 16)),
		bindMethod: (
			owner: Record<string, (...args: unknown[]) => unknown>,
			name: string
		): ((...args: unknown[]) => unknown) => owner[name].bind(owner),
		requireLaw: (ok: unknown, reason = "chain-invalid"): void => {
			if (!ok) throw Error(reason);
		},
		...context,
	};
	return Function(
		...Object.keys(imports),
		`"use strict";return eval(${JSON.stringify(js)});`
	)(...Object.values(imports)) as T;
}

const scope = { objectId: "room", epoch: 0, anchorDigest: "old" };
const currentScope = { objectId: "room", epoch: 6, anchorDigest: "current" };
const author = "writer",
	authorSequence = 1,
	digest = new Uint8Array(32).fill(3);
const header = encodeCanonical([
	"scopes",
	[scope.objectId, scope.epoch, scope.anchorDigest],
	{ next_journal_sequence: 1 },
]);
const localEntry = encodeCanonical([
	"accepted_entries",
	[scope.objectId, scope.epoch, scope.anchorDigest, 0],
	{
		vertex_digest: "03".repeat(32),
		source_kind: "local-issued",
		local_author: author,
		local_author_sequence: authorSequence,
	},
]);
const remoteEntry = encodeCanonical([
	"accepted_entries",
	[scope.objectId, scope.epoch, scope.anchorDigest, 0],
	{ vertex_digest: "04".repeat(32), source_kind: "remote" },
]);
const issued = {
	objectId: scope.objectId,
	author,
	authorSequence,
	digest,
	canonicalPreimageBytes: encodeCanonical({
		objectId: scope.objectId,
		epoch: scope.epoch,
		anchor: scope.anchorDigest,
		author,
		authorSequence,
	}),
};
// The member's census: its own issuance of that row, published and covered historical.
const censusBytes = encodeCanonical({
	currentJournal: { scope: currentScope },
	nativeIssuance: { rows: { issued: [issued], outbox: [{ ...issued, publishState: "published" }] } },
	rows: [
		{
			scope: { objectId: scope.objectId, author },
			authorSequence,
			digest,
			classification: "covered-historical",
			dependencyKind: "signed-settled-issuance",
		},
	],
});

interface Classification {
	retainedScopes: { scope: typeof scope; reason: string }[];
	collectiblePrefixes: { scope: typeof scope; rows: unknown[] }[];
}
/**
 * One boundary's classifier inputs over a captured image, with a counting native journal.
 * @param canonicalRows - The captured scope header and any remaining journal entries.
 * @returns Detached and held classification with native read counters.
 */
function boundary(canonicalRows: readonly Uint8Array[]): {
	counts: { readiness: number; pages: number };
	canPrepare(): boolean;
	detached(): Promise<Classification>;
	held(): Promise<Classification>;
} {
	const image = { canonicalRows, image: { rowCount: canonicalRows.length - 1, imageDigest: "native-image" } };
	const counts = { readiness: 0, pages: 0 };
	// The drained scope's native readiness refuses, as the browser journal's does once its rows are gone.
	const rows = canonicalRows.length - 1;
	const snapshot = { scope, highWatermark: rows };
	const journal = {
		readiness: (): Promise<
			| { ok: boolean; reason: string }
			| { ok: boolean; ready: boolean; scope: typeof scope; snapshot: typeof snapshot; rowCount: number }
		> => {
			counts.readiness++;
			return Promise.resolve(
				rows === 0 ? { ok: false, reason: "not-ready" } : { ok: true, ready: true, scope, snapshot, rowCount: rows }
			);
		},
		readPage: (): Promise<{
			ok: boolean;
			scope: typeof scope;
			snapshot: typeof snapshot;
			rows: object[];
			nextSequence: null;
		}> => {
			counts.pages++;
			return Promise.resolve({
				ok: true,
				scope,
				snapshot,
				rows: [
					{
						scope,
						journalSequence: 0,
						vertexDigest: "03".repeat(32),
						sourceKind: "local-issued",
						author,
						authorSequence,
					},
				],
				nextSequence: null,
			});
		},
		readRetirementImage: (): Promise<{ ok: boolean; value: typeof image }> =>
			Promise.resolve({ ok: true, value: image }),
	};
	const data = {
		objectId: scope.objectId,
		image,
		summary: { cuts: [] },
		floor: { stable: { epoch: 6, anchor: "current" }, pending: null },
		censusBytes,
		sourceTrust: undefined,
		unclassifiedReplay: false,
		protectedRoleScopes: [],
		authenticatedScopes: [scope],
		journalMembershipAuthorities: [],
		accounting: { charge: (): boolean => true },
	};
	const held = { ...data, journal, physical: image, check: async (): Promise<void> => {} };
	return {
		counts,
		canPrepare: (): boolean => execute<boolean>(`${classifierCode} canPrepareClosedJournalDetails(data);`, { data }),
		detached: (): Promise<Classification> =>
			execute<Promise<Classification>>(`${classifierCode} prepareClosedJournalDetails(data);`, { data }),
		held: (): Promise<Classification> =>
			execute<Promise<Classification>>(`${classifierCode} classifyClosedJournalDetails(held);`, { held }),
	};
}
const retained = (result: Classification): [number, string][] =>
	result.retainedScopes.map((value) => [value.scope.epoch, value.reason]);
const collected = (result: Classification): [number, number][] =>
	result.collectiblePrefixes.map((value) => [value.scope.epoch, value.rows.length]);

describe("a drained closed journal scope", () => {
	it("is retained as empty from the captured image, detached or held, without a native read", async () => {
		const drained = boundary([header]);
		expect(drained.canPrepare()).toBe(true);
		const detached = await drained.detached();
		expect(retained(detached)).toEqual([[0, "empty"]]);
		expect(collected(detached)).toEqual([]);
		const held = await drained.held();
		expect(retained(held)).toEqual([[0, "empty"]]);
		expect(collected(held)).toEqual([]);
		expect(drained.counts).toEqual({ readiness: 0, pages: 0 });
	});

	it("is classified from its entries whenever the captured image holds them", async () => {
		// The image holds the scope's local row: the ordinary path, which needs the held native pages
		// for a scope with neither carrier nor authority.
		const local = boundary([header, localEntry]);
		expect(local.canPrepare()).toBe(false);
		const held = await local.held();
		expect(collected(held)).toEqual([[0, 1]]);
		expect(retained(held)).toEqual([]);
		expect(local.counts).toEqual({ readiness: 1, pages: 1 });
		// A non-local row keeps the scope's whole prefix retained as unclassified, never "empty".
		const remote = boundary([header, remoteEntry]);
		expect(remote.canPrepare()).toBe(true);
		expect(retained(await remote.detached())).toEqual([[0, "unclassified-prefix"]]);
		expect(retained(await remote.held())).toEqual([[0, "unclassified-prefix"]]);
		expect(remote.counts).toEqual({ readiness: 0, pages: 0 });
	});

	it("is never remembered as empty: a later image holding its entries is classified from them", async () => {
		// Pass 1: drained, retained as empty from its image.
		const first = boundary([header]);
		expect(retained(await first.held())).toEqual([[0, "empty"]]);
		expect(first.counts).toEqual({ readiness: 0, pages: 0 });
		// Pass 2: the image holds the scope's local row again (a stale or later capture).
		const second = boundary([header, localEntry]);
		expect(second.canPrepare()).toBe(false);
		const held = await second.held();
		expect(collected(held)).toEqual([[0, 1]]);
		expect(retained(held)).toEqual([]);
	});
});
