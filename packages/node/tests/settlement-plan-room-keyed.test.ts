import { decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import * as issuance from "@ts-drp/issuance-store";
import { issuanceSettlementPlanStorageByteLength } from "@ts-drp/issuance-store/maintenance";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { assertPresent, expectPresent } from "./helpers/expect-present.js";
import { withExactStandIns } from "../../../tests/fixtures/shared/exact-stand-ins.js";
import { creatorIssuanceUnionBytes } from "../src/internal/creator-capacity.js";

// cand/int7 at 5c0e1d465, tests/app-rollover-delivery-grid-migrated-native.test.ts: the redirected Writer
// refuses every offer from about epoch 3 on (APP_ROLLOVER_MIGRATED_TIMEOUT); each receive throws
// "creator source custody plan conflicts". Observed (diag ac43c641f, 7 of 50 box runs, every failure the
// same):
//   issuedSequence 2, issuedKind "current", issuedAction "$drp.author-fence.v1", epoch 2, targetEpoch 3,
//   existing {sequence 2, disposition "inherited", inheritance.source <source room>},
//   plan ["0:committed", "1:committed", "2:inherited@<source room>"], ownIssued [0, 1, 2].
//
// A Writer that followed a migration live keeps one settlement plan for its target scope. That plan holds
// entries for its own target rows and for its source room's rows: an inherited entry (the migration carried
// a source row still pending at the redirect) or an external one (sourceObjectId). The target lineage
// restarts at author sequence 0, so an own row and a source-room row share ordinals. The plan keyed its
// entries by the sequence alone: the receive's custody looked the own fence up by its sequence, found the
// source room's entry, and refused. The race: the inherited entry exists only when the Writer's source row
// was still pending at the redirect, so the failure is intermittent.
//
// These run production code on data: the store contract (issuance-store), the room merge's closures
// (v3-room), and the receive's custody (v3-live retainCreatorAcceptedSourceCustody).

const SOURCE_ROOM = "peer:source-room";
const TARGET_ROOM = "peer:target-room";
const AUTHOR = "ee".repeat(32);
const scope = Object.freeze({ objectId: TARGET_ROOM, author: AUTHOR });
const digest = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => Buffer.compare(left, right) === 0;
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const contextBytes = new Uint8Array([1, 2, 3]);
const context = Object.freeze({
	digest: hashDomain("ts-drp/settlement-source-context/v1", contextBytes),
	exactCanonicalContextBytes: contextBytes,
});
const inheritance = Object.freeze({
	sourceObjectId: SOURCE_ROOM,
	targetObjectId: TARGET_ROOM,
	targetAuthor: "aa".repeat(32),
	targetAuthorSequence: 3,
	targetVertexDigest: digest(0xa1),
});
type Entry = Readonly<Record<string, unknown>> & {
	readonly sourceSequence: number;
	readonly disposition: string;
	readonly replacementSequence: number | null;
};
type Plan = Readonly<Record<string, unknown>> & {
	readonly entries: readonly Entry[];
	readonly revision: number;
	readonly fenceSequence: number | null;
};
const shape = (plan: Plan): string[] =>
	plan.entries.map((entry) => {
		const room =
			(entry.sourceObjectId as string | undefined) ??
			(entry.inheritance as { sourceObjectId?: string } | undefined)?.sourceObjectId;
		return `${entry.sourceSequence}:${entry.disposition}${room === undefined ? "" : `@${room}`}`;
	});

/** The redirected Writer's plan as its receive at epoch 3 meets it: two own fences, one inherited source row.
 * @returns The plan before settlement in the target room.
 */
function redirectedPlan(): Plan {
	return Object.freeze({
		entries: Object.freeze([
			Object.freeze({
				disposition: "expire",
				replacementSequence: null,
				sourceContextDigest: context.digest,
				sourceDigest: digest(0x40),
				sourceSequence: 0,
			}),
			Object.freeze({
				disposition: "expire",
				replacementSequence: null,
				sourceContextDigest: context.digest,
				sourceDigest: digest(0x41),
				sourceSequence: 1,
			}),
			Object.freeze({
				disposition: "inherited",
				inheritance,
				replacementSequence: null,
				sourceDigest: digest(0x12),
				sourceSequence: 2,
			}),
		]),
		fenceSequence: 1,
		revision: 5,
		scope,
		sourceContexts: Object.freeze([context]),
	});
}

describe("settlement plan keys an entry by its row's room and sequence (redirected session)", () => {
	it("the store holds an own row and a source-room row at the same ordinal, one entry per row", () => {
		const own = {
			disposition: "expire",
			replacementSequence: null,
			sourceContextDigest: context.digest,
			sourceDigest: digest(0x42),
			sourceSequence: 2,
		};
		const base = redirectedPlan();
		const entries = [...base.entries.slice(0, 2), own, base.entries[2]];
		const plan = issuance.copySettlementPlan({ ...base, entries }, scope) as Plan | undefined;
		expect(plan === undefined ? undefined : shape(plan)).toEqual([
			"0:expire",
			"1:expire",
			"2:expire",
			`2:inherited@${SOURCE_ROOM}`,
		]);
		// Still one entry per row, in one order: the own row first.
		expect(
			issuance.copySettlementPlan({ ...base, entries: [...base.entries.slice(0, 2), base.entries[2], own] }, scope)
		).toBeUndefined();
		expect(
			issuance.copySettlementPlan({ ...base, entries: [...base.entries, base.entries[2]] }, scope)
		).toBeUndefined();
		expect(
			issuance.copySettlementPlan(
				{ ...base, entries: [...base.entries.slice(0, 2), own, { ...own, sourceDigest: digest(0x43) }] },
				scope
			)
		).toBeUndefined();
	});

	it("a replacement of a source-room row names that room, never the own row at its ordinal", () => {
		const external = {
			disposition: "rebase",
			replacementSequence: null,
			sourceDigest: digest(0x22),
			sourceObjectId: SOURCE_ROOM,
			sourceSequence: 2,
		};
		const own = { disposition: "rebase", replacementSequence: null, sourceDigest: digest(0x42), sourceSequence: 2 };
		const plan = issuance.copySettlementPlan(
			{ entries: [own, external], fenceSequence: null, revision: 1, scope },
			scope
		);
		expect(plan).toBeDefined();
		const effect = issuance.copySettlementPlanEffect({
			kind: "replacement",
			sourceSequence: 2,
			sourceObjectId: SOURCE_ROOM,
		});
		expect(effect).toBeDefined();
		const next = issuance.applySettlementPlanEffect(expectPresent(plan), expectPresent(effect), 7);
		expect(next?.entries.map((entry) => entry.replacementSequence)).toEqual([null, 7]);
		const ownEffect = issuance.copySettlementPlanEffect({ kind: "replacement", sourceSequence: 2 });
		const ownNext = issuance.applySettlementPlanEffect(expectPresent(plan), expectPresent(ownEffect), 8);
		expect(ownNext?.entries.map((entry) => entry.replacementSequence)).toEqual([8, null]);
	});

	it("the receive's custody writes the own current fence beside the inherited source row (the custody plan conflict)", async () => {
		const { plan, error } = await custody();
		expect(error).toBeUndefined();
		expect(plan === undefined ? undefined : shape(plan)).toEqual([
			"0:expire",
			"1:expire",
			"2:expire",
			`2:inherited@${SOURCE_ROOM}`,
		]);
		assertPresent(plan);
		expect(plan.entries[2].sourceDigest).toEqual(digest(0x42));
		expect(plan.entries[2].sourceContextDigest).toEqual(context.digest);
		expect(plan.entries[3].sourceDigest).toEqual(digest(0x12));
	});

	it("the next install merges an own displaced row beside the inherited source row at its ordinal", async () => {
		// The target scan meets own row 2 (an own move of epoch 3 that missed its Cut).
		const merged = await merge(
			redirectedPlan(),
			4,
			[{ sequence: 2, epoch: 3, digest: digest(0x42), frontierDisplaced: true, moves: 1 }],
			new Map([
				[0, 1],
				[1, 2],
			])
		);
		expect(shape(merged)).toEqual(["0:expire", "1:expire", "2:rebase", `2:inherited@${SOURCE_ROOM}`]);
		expect(merged.entries[2].sourceDigest).toEqual(digest(0x42));
		expect(merged.entries[3].sourceDigest).toEqual(digest(0x12));
	});
});

// ---- v3-live retainCreatorAcceptedSourceCustody, run on data ----

const liveSource = readFileSync(new URL("../src/v3-live.ts", import.meta.url), "utf8");
const liveParsed = ts.createSourceFile("v3-live.ts", liveSource, ts.ScriptTarget.Latest, true);
function liveFunction(name: string): string {
	const found: ts.FunctionDeclaration[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name?.text === name) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(liveParsed);
	if (found.length !== 1) throw Error(`PRIVATE_FUNCTION_NOT_UNIQUE:${name}:${found.length}`);
	return found[0].getText(liveParsed);
}

const FENCE = "$drp.author-fence.v1";
const ANCHOR = "anchor-epoch-2";

async function custody(): Promise<{ plan?: Plan; error?: unknown }> {
	// The target's own rows: fences 0 (epoch 1) and 1 (epoch 2) in custody, and fence 2, the current fence of
	// the closing epoch 2. Their digests are the entries' (0x40, 0x41) and a new one (0x42).
	const issuedRow = (
		sequence: number,
		fill: number
	): Readonly<{
		objectId: "peer:target-room";
		author: string;
		authorSequence: number;
		canonicalPreimageBytes: Uint8Array;
		signature: Uint8Array<ArrayBuffer>;
		digest: Uint8Array;
	}> =>
		Object.freeze({
			objectId: TARGET_ROOM,
			author: AUTHOR,
			authorSequence: sequence,
			canonicalPreimageBytes: encodeCanonical({ sequence }),
			signature: new Uint8Array(64).fill(fill),
			digest: digest(fill),
		});
	const issued = [issuedRow(0, 0x40), issuedRow(1, 0x41), issuedRow(2, 0x42)];
	const outbox = issued.map((row) =>
		Object.freeze({
			objectId: row.objectId,
			author: row.author,
			authorSequence: row.authorSequence,
			digest: row.digest,
			publishState: "published",
		})
	);
	let stored: Plan = redirectedPlan();
	const read = (): Promise<{
		rows: { issued: typeof issued; outbox: typeof outbox; plans: Plan[]; lineages: never[] };
	}> => Promise.resolve({ rows: { issued, outbox, plans: [stored], lineages: [] } });
	const store = {
		transactWriteSettlementPlan: (input: {
			expectedRevision: number | null;
			plan: Plan;
			scope: unknown;
		}): Promise<Plan> =>
			new Promise((resolve) => {
				const captured = issuance.captureSettlementPlanWriteInput(input);
				if (captured.expectedRevision !== stored.revision) throw Error("revision changed");
				issuance.assertSettlementPlanProgressTransition(stored as never, captured.plan, undefined);
				stored = captured.plan as unknown as Plan;
				resolve(stored);
			}),
	};
	const payload = {
		provenance: { objectId: TARGET_ROOM, epoch: 2, anchorDigest: ANCHOR, blueprintDigest: "blueprint" },
		trust: { trust: { genesisAnchorDigest: "genesis", profileId: "profile" } },
		input: { exactCanonicalParametersCarrierBytes: new Uint8Array([7]), catalog: {} },
	};
	const authorization = { kind: "latched-acl", value: { acl: true } };
	const registration = {
		payload,
		authorization,
		issuanceScope: scope,
		receivedTransition: true,
		blueprintClosing: true,
		terminalState: "active",
		historicalIssuance: undefined,
		displacedSource: undefined,
		vertexFacts: undefined,
	};
	const targetTrust = { objectId: TARGET_ROOM, genesisAnchorDigest: "genesis", currentEpoch: 3, profileId: "profile" };
	const contextFor = {
		currentRegistration: (): boolean => true,
		readCreatorSettlementSourceAnchor: (): { anchorPreimage: Uint8Array } => ({
			anchorPreimage: encodeCanonical({ aclDigest: "acl" }),
		}),
		decodeCanonical,
		encodeCanonical,
		openCanonicalLatchedAclSnapshot: (): { ok: boolean; snapshot: object } => ({ ok: true, snapshot: {} }),
		authorizeLatchedApplicationWrite: (): { ok: boolean; authorized: boolean } => ({ ok: true, authorized: true }),
		inspectCreatorClosedCutSuccessorBinding: (): { ok: boolean } => ({ ok: false }),
		creatorOriginalIssuanceStore: (): typeof store => store,
		durableIssuancePruningMaintenanceForStore: (): { readBoundedRecoveryCensus: typeof read } => ({
			readBoundedRecoveryCensus: read,
		}),
		ISSUANCE_RETIREMENT_LIMITS: { maxRows: 4096 },
		AHE_BOUNDED_READ_LIMITS: { maxUnionBytes: 1 << 24 },
		creatorIssuanceUnionBytes,
		sameScope: (left: typeof scope, right: typeof scope): boolean =>
			left.author === right.author && left.objectId === right.objectId,
		captureCreatorSourceContext: (): Readonly<{
			digest: Uint8Array;
			exactCanonicalContextBytes: Uint8Array<ArrayBuffer>;
		}> => context,
		openCreatorSourceCustody: (): undefined => undefined,
		captureCreatorSourceCompletion: (): never => {
			throw Error("no completion in this receive");
		},
		lowerHexDigest: hex,
		refreshSettlementSourceAuthorities: (): undefined => undefined,
		prepareCreatorRetainedSourceContracts: (): Promise<Map<unknown, unknown>> => Promise.resolve(new Map()),
		resolveVerifiedCreatorHistoricalIssuance: (): undefined => undefined,
		captureCreatorMemberFrontier: (): undefined => undefined,
		ObjectFreeze: Object.freeze,
		sameBytes,
		authenticateRetainedSourceVertex: (): undefined => undefined,
		// Fences 0 and 1 are of older epochs (displaced); fence 2 is the closing epoch's current fence.
		classifyRebaseRow: (
			_registration: unknown,
			row: { authorSequence: number; digest: Uint8Array }
		): {
			row: { authorSequence: number; digest: Uint8Array };
			kind: string;
			authenticated: {
				digest: string;
				admitted: { epoch: number; anchor: string };
				vertex: {
					epoch: number;
					anchor: string;
					operation: { action: string; fenceSequence: number; version: number };
				};
			};
		} => {
			const epoch = row.authorSequence === 2 ? 2 : row.authorSequence + 1;
			return {
				row,
				kind: row.authorSequence === 2 ? "current" : "displaced",
				authenticated: {
					digest: hex(row.digest),
					admitted: { epoch, anchor: epoch === 2 ? ANCHOR : `anchor-epoch-${epoch}` },
					vertex: {
						epoch,
						anchor: epoch === 2 ? ANCHOR : `anchor-epoch-${epoch}`,
						operation: { action: FENCE, fenceSequence: row.authorSequence, version: 1 },
					},
				},
			};
		},
		validRebaseRow: (): boolean => true,
		snapshotClosedRecord: (value: unknown): unknown => value,
		AUTHOR_FENCE_ACTION: FENCE,
		displacedSourceFor: (): undefined => undefined,
		settlementSourceAuthorityRecordFor: (): undefined => undefined,
		rebaseIntents: (): never[] => [],
		Uint8ArrayConstructor: Uint8Array,
		copySettlementPlan: issuance.copySettlementPlan,
		normalizeSettlementSourceAuthorities: issuance.normalizeSettlementSourceAuthorities,
		issuanceSettlementPlanStorageByteLength,
		// Store helpers the fixed function reads (absent before it: undefined, never called there).
		compareSettlementEntries: (issuance as Record<string, unknown>).compareSettlementEntries,
		settlementEntryNamesOwnRow: (issuance as Record<string, unknown>).settlementEntryNamesOwnRow,
	};
	const js = ts.transpileModule(
		`${liveFunction("retainCreatorAcceptedSourceCustody")}
		retainCreatorAcceptedSourceCustody(data.registration, data.targetTrust, new Uint8Array([9]));`,
		{ compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
	).outputText;
	try {
		await (Function(
			...Object.keys(withExactStandIns(contextFor)),
			"data",
			`"use strict";return eval(${JSON.stringify(js)});`
		)(...Object.values(withExactStandIns(contextFor)), { registration, targetTrust }) as Promise<unknown>);
		return { plan: stored };
	} catch (error) {
		return { error: error instanceof Error ? error.message : error };
	}
}

// ---- v3-room merge closures, run on data (the pattern of settlement-redirect-own-row-object.test.ts) ----

const roomSource = readFileSync(new URL("../src/v3-room.ts", import.meta.url), "utf8");
const roomParsed = ts.createSourceFile("v3-room.ts", roomSource, ts.ScriptTarget.Latest, true);
function closure(name: string): string {
	const found: ts.VariableDeclaration[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(roomParsed);
	if (found.length !== 1 || found[0].initializer === undefined)
		throw Error(`PRIVATE_CLOSURE_NOT_UNIQUE:${name}:${found.length}`);
	return `const ${name} = ${found[0].initializer.getText(roomParsed)};`;
}
const mergeCode = ["settlementWindowExpired", "completedSettlementSourcesPruned", "mergedSettlementPlan"]
	.map(closure)
	.join("\n");
type Scanned = Readonly<{
	sequence: number;
	epoch: number;
	digest: Uint8Array;
	frontierDisplaced: boolean;
	moves: number;
	sourceObjectId?: string;
}>;

async function merge(
	current: Plan,
	active: number,
	scan: readonly Scanned[],
	unretired: ReadonlyMap<number, number>
): Promise<Plan> {
	const rows = new Map([...unretired, ...scan.map((row) => [row.sequence, row.epoch] as const)]);
	const contextFor = {
		activeHandle: { epoch: active },
		V3_SETTLEMENT_OWN_WINDOW_EPOCHS: 4,
		settlementScope: scope,
		sourceMaterial: Object.freeze({ room: SOURCE_ROOM }),
		migrationInviteAuthority: (material: { room: string }): { objectId: string } => ({ objectId: material.room }),
		settlementDisposition: (displaced: { intents: readonly unknown[] }): "rebase" | undefined =>
			displaced.intents.length === 0 ? undefined : "rebase",
		bytes: (value: Uint8Array): Uint8Array<ArrayBufferLike> => value,
		sameBytes,
		encodeCanonical,
		decodeCanonical,
		sameSettlementEntry: (left: Entry, right: Entry): boolean => left === right,
		settlementSourceContextsForEntries: issuance.settlementSourceContextsForEntries,
		normalizeSettlementSourceAuthorities: issuance.normalizeSettlementSourceAuthorities,
		issuanceStore: {
			readIssued: (
				_scope: unknown,
				sequence: number
			): Promise<{ authorSequence: number; envelope: { canonicalPreimageBytes: Uint8Array } } | null> => {
				const epoch = rows.get(sequence);
				return Promise.resolve(
					epoch === undefined
						? null
						: {
								authorSequence: sequence,
								envelope: { canonicalPreimageBytes: encodeCanonical({ epoch, logicalTime: sequence }) },
							}
				);
			},
		},
	};
	const js = ts.transpileModule(
		`${mergeCode}
		(async () => {
			const current = data.current;
			const sources = data.sources;
			const windowExpired = await settlementWindowExpired(current, sources);
			const pruned = await completedSettlementSourcesPruned(current, sources);
			return mergedSettlementPlan(sources, current, new Map(), pruned, windowExpired, {
				handBacks: undefined,
				reissueOrigins: undefined,
			})(undefined, undefined);
		})();`,
		{ compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
	).outputText;
	const sources = scan.map((row) => ({
		author: scope.author,
		authorSequence: row.sequence,
		epoch: row.epoch,
		frontierDisplaced: row.frontierDisplaced,
		intents: Array.from({ length: row.moves }, (_, index) => ({
			logicalTime: row.sequence,
			operation: { action: "place", at: row.sequence, index },
			operationCount: row.moves,
			operationIndex: index,
		})),
		vertexDigest: row.digest,
		...(row.sourceObjectId === undefined ? {} : { sourceObjectId: row.sourceObjectId }),
	}));
	return (await Function(
		...Object.keys(withExactStandIns(contextFor)),
		"data",
		`"use strict";return eval(${JSON.stringify(js)});`
	)(...Object.values(withExactStandIns(contextFor)), { current, sources })) as Plan;
}
