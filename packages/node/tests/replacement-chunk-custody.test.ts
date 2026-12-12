import { encodeCanonical } from "@ts-drp/canonical";
import { settlementEntryNamesRow } from "@ts-drp/issuance-store";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { withExactStandIns } from "../../../tests/fixtures/shared/exact-stand-ins.js";

// cand/int7-c3 settlement drain (perf/settlement-drain-amortise, step 2). A batched drain chunk
// (issueReplacementBatch) reads its recovery census once and derives every row's sign context from it
// (ownedReplacementSignContext with the shared census). Each row's derivation made two native custody
// checks (LocalReplacementCustody.check: the AHE head, every held reservation and the whole-floor image read
// again, about 10 ms each on the rs6 profile), although with a shared census nothing between them reads
// anything: the contexts are pure functions of the one census. The chunk now checks its custody once, after
// the census read, and every row's context is derived from that checked census. Each row keeps its checks
// inside the batched transaction (before its signature) and at its delivery: those are not made inside any
// snapshot the chunk's check read.
//
// The context derivation, the custody check placement and the chunk's census read are the production text
// of v3-live.ts; only the census, the custody and the source derivation are controlled.

const livePath = new URL("../src/v3-live.ts", import.meta.url);
const liveText = readFileSync(livePath, "utf8");
const liveFile = ts.createSourceFile(livePath.pathname, liveText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function nodes(root: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node[] {
	const found: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (predicate(node)) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(root);
	return found;
}
// Every generated case reads this same source tree. Walk it once, retaining
// all declarations so that duplicate production owners are still rejected.
const liveFunctions = nodes(liveFile, ts.isFunctionDeclaration);
function functionText(name: string): string | undefined {
	const found = liveFunctions.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
	if (found.length > 1) throw new Error(`CHUNK_CUSTODY_SEAM_NOT_UNIQUE:${name}`);
	return found[0]?.getText(liveFile);
}
function topLevelVariableText(name: string): string | undefined {
	const found = liveFile.statements.filter(
		(statement) =>
			ts.isVariableStatement(statement) &&
			statement.declarationList.declarations.some(
				(declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name
			)
	);
	return found[0]?.getText(liveFile);
}
const transpiled = new Map<string, string>();
function execute<T>(code: string, context: Record<string, unknown>): T {
	let js = transpiled.get(code);
	if (js === undefined) {
		js = ts.transpileModule(code, {
			compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
		}).outputText;
		transpiled.set(code, js);
	}
	return Function(
		...Object.keys(withExactStandIns(context)),
		`"use strict"; return eval(${JSON.stringify(js)});`
	)(...Object.values(withExactStandIns(context))) as T;
}

type Bytes = Uint8Array;
type SourceRow = {
	scope: { objectId: string; author: string };
	authorSequence: number;
	digest: Bytes;
	canonicalPreimageBytes: Bytes;
	signature: Bytes;
};
type Input = {
	settlementSource: { row: SourceRow };
	planEffect: { kind: "replacement"; sourceSequence: number };
	settlementCustody: unknown;
};
type Census = {
	rows: { issued: Record<string, unknown>[]; plans: Record<string, unknown>[] };
	image: { imageDigest: string };
	control: Record<string, unknown> | null;
};
type Chunk = (
	registration: unknown,
	inputs: readonly Input[],
	custody: unknown,
	maintenance: unknown
) => Promise<readonly unknown[]>;
type Single = (registration: unknown, input: Input, sharedCensus?: unknown) => Promise<unknown>;

const SCOPE = Object.freeze({ objectId: "room", author: "writer" });
const copy = (bytes: Bytes): Bytes => Uint8Array.from(bytes);
const seeded = (seed: number, length: number): Bytes =>
	Uint8Array.from({ length }, (_, index) => (seed * 37 + index * 11) & 0xff);

/**
 * A chunk of `rows` own-object replacements of rows 0..rows-1, a native census that holds them, and the
 * production derivation bound to it.
 */
function chunkFixture(
	rows: number,
	options: { seed?: number; imageDigest?: string; control?: Record<string, unknown> | null } = {}
): {
	state: {
		live: boolean;
		custodyChecks: number;
		censusReads: number;
		custodyLost: boolean;
		loseAfterRead: boolean;
		derivationRefused: number;
	};
	census: Census;
	sources: SourceRow[];
	inputs: Input[];
	chunk(): Promise<readonly unknown[]>;
	perRow(): Promise<unknown[]>;
	uncheckedShared(): Promise<unknown>;
} {
	const seed = options.seed ?? 1;
	const state = {
		live: true,
		custodyChecks: 0,
		censusReads: 0,
		custodyLost: false,
		loseAfterRead: false,
		derivationRefused: -1,
	};
	const custody = Object.freeze({
		check: (): Promise<void> => {
			state.custodyChecks++;
			if (state.custodyLost) return Promise.reject(new TypeError("replacement whole-floor image is stale"));
			return Promise.resolve();
		},
	});
	const sources: SourceRow[] = Array.from({ length: rows }, (_, index) => ({
		scope: SCOPE,
		authorSequence: index,
		digest: seeded(seed + index, 32),
		canonicalPreimageBytes: seeded(seed + 100 + index, 24 + index),
		signature: seeded(seed + 200 + index, 64),
	}));
	const census: Census = {
		rows: {
			issued: sources.map((row) => ({
				author: row.scope.author,
				objectId: row.scope.objectId,
				authorSequence: row.authorSequence,
				digest: copy(row.digest),
				canonicalPreimageBytes: copy(row.canonicalPreimageBytes),
				signature: copy(row.signature),
			})),
			plans: [
				{
					scope: SCOPE,
					fenceSequence: rows + 1,
					entries: sources.map((row) => ({
						sourceSequence: row.authorSequence,
						sourceDigest: copy(row.digest),
						sourceObjectId: undefined,
						replacementSequence: null,
						disposition: "rebase",
					})),
				},
			],
		},
		image: { imageDigest: options.imageDigest ?? "image-0" },
		control: options.control === undefined ? null : options.control,
	};
	const inputs: Input[] = sources.map((row) => ({
		settlementSource: { row },
		planEffect: { kind: "replacement", sourceSequence: row.authorSequence },
		settlementCustody: custody,
	}));
	const nativeStore = {};
	// Every census read is a fresh read of the same native state.
	const maintenance = Object.freeze({
		readBoundedRecoveryCensus: (): Promise<Census> => {
			state.censusReads++;
			const read = structuredClone(census);
			if (state.loseAfterRead) state.custodyLost = true;
			return Promise.resolve(read);
		},
	});
	const registration = { issuanceScope: SCOPE, displacedSource: undefined };
	const bindings = {
		ObjectFreeze: Object.freeze,
		Uint8ArrayConstructor: Uint8Array,
		encodeCanonical,
		hashDomain: (): Uint8Array<ArrayBuffer> => new Uint8Array(32),
		sameBytes: (a: Bytes, b: Bytes): boolean =>
			a.byteLength === b.byteLength && a.every((value, index) => value === b[index]),
		sameScope: (a: typeof SCOPE, b: typeof SCOPE): boolean => a.objectId === b.objectId && a.author === b.author,
		currentRegistration: (): boolean => state.live,
		creatorOriginalIssuanceStore: (): typeof nativeStore => nativeStore,
		durableIssuancePruningMaintenanceForStore: (store: unknown): typeof maintenance | undefined =>
			store === nativeStore ? maintenance : undefined,
		ISSUANCE_RETIREMENT_LIMITS: { maxRows: 1024, maxBytes: 1 << 20 },
		encodeIssuanceRetirementControl: (control: Record<string, unknown>): Uint8Array<ArrayBufferLike> =>
			encodeCanonical(control),
		// The plan key of decision row 119 (room and sequence): the production helper the derivation calls.
		settlementEntryNamesRow,
		// The source derivation (ACL, source authorization, permitted operations): refused for one row on demand.
		deriveOwnedReplacement: (
			_registration: unknown,
			selected: { row: SourceRow }
		): { disposition: "rebase"; transformRefusal: undefined; operations: [] } => {
			if (selected.row.authorSequence === state.derivationRefused)
				throw new TypeError("v3 settlement replacement is not source authorized");
			return { disposition: "rebase", transformRefusal: undefined, operations: [] };
		},
	};
	const single = functionText("ownedReplacementSignContext");
	if (single === undefined) throw new Error("CHUNK_CUSTODY_SEAM_MISSING:ownedReplacementSignContext");
	const checkedSet = topLevelVariableText("custodyCheckedChunkCensuses") ?? "";
	const chunkOwner = functionText("chunkReplacementSignContexts");
	// Before the fix the chunk's phase was inline in issueReplacementBatch: one census read, then every row's
	// ownedReplacementSignContext against it.
	const chunkText =
		chunkOwner ??
		`async function chunkReplacementSignContexts(registration, inputs, custody, maintenance) {
			const census = await maintenance.readBoundedRecoveryCensus({ objectId: registration.issuanceScope.objectId,
				limits: { maxRows: ISSUANCE_RETIREMENT_LIMITS.maxRows, maxBytes: ISSUANCE_RETIREMENT_LIMITS.maxBytes } });
			const contexts = [];
			for (const input of inputs) contexts.push(await ownedReplacementSignContext(registration, input, census));
			return contexts;
		}`;
	const owners = execute<{ chunk: Chunk; single: Single }>(
		`${checkedSet}\n${single}\n${chunkText}\n({ chunk: chunkReplacementSignContexts, single: ownedReplacementSignContext });`,
		bindings
	);
	const chunk = (): Promise<readonly unknown[]> => owners.chunk(registration, inputs, custody, maintenance);
	// The per-row path: each row's own census read and its own custody checks (the single issue's derivation).
	const perRow = async (): Promise<unknown[]> => {
		const contexts: unknown[] = [];
		for (const input of inputs) contexts.push(await owners.single(registration, input));
		return contexts;
	};
	// A shared census handed to the derivation directly, without the chunk's custody check after its read.
	const uncheckedShared = async (): Promise<unknown> => owners.single(registration, inputs[0], structuredClone(census));
	return { state, census, sources, inputs, chunk, perRow, uncheckedShared };
}

describe("a drain chunk's replacement custody checks", () => {
	it("a drain chunk checks its custody once for its sign contexts, for N and 2N rows", async () => {
		for (const rows of [4, 8]) {
			const fixture = chunkFixture(rows);
			const contexts = await fixture.chunk();
			expect(contexts).toHaveLength(rows);
			expect(fixture.state.censusReads, `${rows} rows: one census read`).toBe(1);
			expect(
				fixture.state.custodyChecks,
				`${rows} rows: custody checks while deriving the chunk's sign contexts (two per row before)`
			).toBe(1);
		}
	});

	it("a custody loss after the chunk's census read refuses before any context; a revoked owner or source refuses", async () => {
		const lost = chunkFixture(4);
		lost.state.loseAfterRead = true;
		await expect(lost.chunk(), "the check after the read sees the loss").rejects.toThrow("whole-floor image is stale");
		// Revocation between the drain's classification and the chunk: the registration is no longer current.
		const revoked = chunkFixture(4);
		revoked.state.live = false;
		await expect(revoked.chunk()).rejects.toThrow(/revoked|stale/u);
		// A row whose source no longer derives (ACL or source authorization changed) refuses the chunk.
		const unauthorized = chunkFixture(4);
		unauthorized.state.derivationRefused = 2;
		await expect(unauthorized.chunk()).rejects.toThrow("not source authorized");
	});

	it("a shared census that was not custody-checked after its read is refused", async () => {
		const fixture = chunkFixture(2);
		await expect(
			fixture.uncheckedShared(),
			"only the chunk's checked census stands in for a row's own read"
		).rejects.toThrow("shared replacement census");
		expect(fixture.state.custodyChecks, "and it made no check of its own").toBe(0);
	});

	it("each row keeps its custody check inside the batched transaction, before its signature, and twice at delivery", () => {
		const batch = functionText("issueReplacementBatch") ?? "";
		// The innermost arrow function that signs a row: the per-row signature admission.
		const signing = nodes(
			liveFile,
			(node) => ts.isArrowFunction(node) && node.getText(liveFile).includes("return await sign(index)")
		);
		const perSignature = signing.filter(
			(node) => !signing.some((other) => other !== node && other.pos >= node.pos && other.end <= node.end)
		);
		expect(perSignature, "one per-row signature admission").toHaveLength(1);
		const admission = perSignature[0].getText(liveFile);
		expect(batch.includes(admission)).toBe(true);
		const checked = admission.indexOf("await custody.check()");
		expect(checked, "the row's custody check").toBeGreaterThan(-1);
		expect(checked, "before the row's signature").toBeLessThan(admission.indexOf("return await sign(index)"));
		const finish = functionText("finishCommittedLocalVertex") ?? "";
		expect(finish.split("await input.settlementCustody?.check()").length - 1, "delivery checks per row").toBe(2);
	});

	// The per-row path (each row reads its own census and checks its custody twice) and the chunk path (one
	// census, one check) give byte-identical sign contexts: the transaction's inputs, so its signed output, are
	// identical. A row the per-row path refuses, the chunk refuses.
	it("the chunk's sign contexts equal the per-row path's byte for byte (property)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.integer({ min: 1, max: 8 }),
				fc.integer({ min: 1, max: 200 }),
				fc.string({ minLength: 1, maxLength: 12 }),
				fc.option(fc.record({ revision: fc.integer({ min: 0, max: 1000 }), tag: fc.string({ maxLength: 8 }) }), {
					nil: null,
				}),
				fc.option(
					fc.record({
						row: fc.nat(),
						byte: fc.nat(),
						field: fc.constantFrom("digest", "canonicalPreimageBytes", "signature"),
					}),
					{ nil: undefined }
				),
				async (rows, seed, imageDigest, control, flip) => {
					const perRow = chunkFixture(rows, { seed, imageDigest, control });
					const chunk = chunkFixture(rows, { seed, imageDigest, control });
					if (flip !== undefined) {
						for (const fixture of [perRow, chunk]) {
							const issued = fixture.census.rows.issued[flip.row % rows];
							const bytes = issued[flip.field] as Bytes;
							bytes[flip.byte % bytes.byteLength] ^= 1;
						}
					}
					const outcome = async (
						run: () => Promise<readonly unknown[]>
					): Promise<{ ok: true; bytes: number[] } | { ok: false; message: string }> => {
						try {
							return { ok: true, bytes: Array.from(encodeCanonical(await run())) };
						} catch (error) {
							return { ok: false, message: (error as Error).message };
						}
					};
					const expected = await outcome(perRow.perRow);
					const actual = await outcome(chunk.chunk);
					expect(actual).toEqual(expected);
					expect(expected.ok).toBe(flip === undefined);
				}
			),
			{ numRuns: 200 }
		);
	}, 120_000);
});
