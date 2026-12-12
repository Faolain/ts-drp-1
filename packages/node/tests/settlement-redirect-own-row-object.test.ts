import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import { canonicalValuesEqual, canonicalWidth } from "@ts-drp/canonical/exact";
import { normalizeSettlementSourceAuthorities, settlementSourceContextsForEntries } from "@ts-drp/issuance-store";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// cand/int7-c5 (93ee9e8ad) and ec7d04fbc, tests/app-rollover-delivery-grid-migrated-native.test.ts: the
// redirected Writer's install threw "v3 room settlement plan source differs" (mergedSettlementPlan), and
// every later install refused with it.
//
// A Writer that followed a migration live runs a redirected session: its room is the target, and its
// session keeps the source room's invite (sourceMaterial) for life. Its first target plane scans the
// source room's rows (the displaced source's native store); every later plane scans the target's own
// rows. An entry for a source-room row names that room (sourceObjectId); an entry for an own row names
// none, and the replacement owner reads it so (v3-live: entry.sourceObjectId must equal the row's
// object when it is external, else be absent).
//
// mergedSettlementPlan stamped sourceObjectId from the session (sourceMaterial present) instead of from
// the row. A receive's custody (retainCreatorAcceptedSourceCustody) writes an own fence of the closing
// epoch as `expire` with its source context and no object. When that fence misses its epoch's Cut, the
// next install's scan meets it frontier-displaced; the merge stamps it with the source room, finds the
// entry it holds names no object, and refuses. Observed (diag 3325bd53e, box run diagr-12):
//   prior "1:expire ctx", next sourceObjectId=<source room>, reasons {objectId: true}, scan ["1@2F#0"].
//
// This runs the production closures of createV3RoomSessionOwned on data, in the order
// writeMergedSettlementPlan runs them.
const path = new URL("../src/v3-room.ts", import.meta.url);
const source = readFileSync(path, "utf8");
const parsed = ts.createSourceFile(path.pathname, source, ts.ScriptTarget.Latest, true);
function closure(name: string): string {
	const found: ts.VariableDeclaration[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	if (found.length !== 1 || found[0].initializer === undefined)
		throw Error(`PRIVATE_CLOSURE_NOT_UNIQUE:${name}:${found.length}`);
	return `const ${name} = ${found[0].initializer.getText(parsed)};`;
}
const code = ["settlementWindowExpired", "completedSettlementSourcesPruned", "mergedSettlementPlan"]
	.map(closure)
	.join("\n");

const WINDOW = 4; // V3_SETTLEMENT_OWN_WINDOW_EPOCHS
const SOURCE_ROOM = "peer:source-room";
const TARGET_ROOM = "peer:target-room";
const scope = { objectId: TARGET_ROOM, author: "ee".repeat(32) };
const digest = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => Buffer.compare(left, right) === 0;
type Entry = Readonly<Record<string, unknown>> & {
	readonly sourceSequence: number;
	readonly disposition: string;
	readonly replacementSequence: number | null;
};
type Plan = Readonly<Record<string, unknown>> & { readonly entries: readonly Entry[]; readonly revision: number };
type Scanned = Readonly<{
	sequence: number;
	epoch: number;
	digest: Uint8Array;
	frontierDisplaced: boolean;
	moves: number;
	sourceObjectId?: string;
}>;
const CONTEXT = digest(0xc0);
const inheritance = Object.freeze({
	sourceObjectId: SOURCE_ROOM,
	targetObjectId: TARGET_ROOM,
	targetAuthor: "aa".repeat(32),
	targetAuthorSequence: 1,
	targetVertexDigest: digest(0xa1),
});

/** One drain's merge on a redirected session (sourceMaterial present), in writeMergedSettlementPlan's order. */
async function merge(
	current: Plan,
	active: number,
	scan: readonly Scanned[],
	unretired: ReadonlyMap<number, number> = new Map()
): Promise<Plan> {
	// The issued rows still in the store (sequence -> epoch): the scanned ones and the given unretired ones.
	const rows = new Map([...unretired, ...scan.map((row) => [row.sequence, row.epoch] as const)]);
	const context = {
		activeHandle: { epoch: active },
		V3_SETTLEMENT_OWN_WINDOW_EPOCHS: WINDOW,
		settlementScope: scope,
		// The redirected session keeps the source room's invite for its whole life.
		sourceMaterial: Object.freeze({ room: SOURCE_ROOM }),
		migrationInviteAuthority: (material: { room: string }): { objectId: string } => ({ objectId: material.room }),
		settlementDisposition: (displaced: { intents: readonly unknown[] }): "rebase" | undefined =>
			displaced.intents.length === 0 ? undefined : "rebase",
		bytes: (value: Uint8Array): Uint8Array<ArrayBufferLike> => value,
		sameBytes,
		encodeCanonical,
		canonicalWidth,
		canonicalValuesEqual,
		decodeCanonical,
		sameSettlementEntry: (left: Entry, right: Entry): boolean => left === right,
		settlementSourceContextsForEntries,
		normalizeSettlementSourceAuthorities,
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
		`${code}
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
		// The scan's row object: present only for a row of the displaced source's (external) room.
		...(row.sourceObjectId === undefined ? {} : { sourceObjectId: row.sourceObjectId }),
	}));
	return (await Function(
		...Object.keys(context),
		"data",
		`"use strict";return eval(${JSON.stringify(js)});`
	)(...Object.values(context), { current, sources })) as Plan;
}
const shape = (plan: Plan): string[] =>
	plan.entries.map(
		(entry) =>
			`${entry.sourceSequence}:${entry.disposition}${entry.sourceObjectId === undefined ? "" : ` obj=${String(entry.sourceObjectId)}`}`
	);

describe("settlement plan on a redirected session: an own row's entry names no source room", () => {
	it("keeps the custody `expire` of an own fence that missed its Cut (the migrated Grid source differs)", async () => {
		// The plan as the redirected Writer's receive left it at epoch 3 (diagr-12): two own target fences in
		// custody (`expire` with their source context; the second is the plan's fence), and its source-room
		// move, inherited by the migration.
		const plan: Plan = Object.freeze({
			entries: Object.freeze([
				Object.freeze({
					disposition: "expire",
					replacementSequence: null,
					sourceContextDigest: CONTEXT,
					sourceDigest: digest(0x40),
					sourceSequence: 0,
				}),
				Object.freeze({
					disposition: "expire",
					replacementSequence: null,
					sourceContextDigest: CONTEXT,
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
			sourceContexts: Object.freeze([
				Object.freeze({ digest: CONTEXT, exactCanonicalContextBytes: new Uint8Array([1]) }),
			]),
		});
		// The install at epoch 3 scans the target's own rows: own fence 1 (epoch 2) missed epoch 2's Cut. Own
		// fence 0 (epoch 1) is not retired yet.
		const merged = await merge(
			plan,
			3,
			[{ sequence: 1, epoch: 2, digest: digest(0x41), frontierDisplaced: true, moves: 0 }],
			new Map([[0, 1]])
		);
		expect(shape(merged)).toEqual(["0:expire", "1:expire", "2:inherited"]);
		expect(merged.entries[1].sourceContextDigest).toEqual(CONTEXT);
	});

	it("writes an own displaced move's entry with no source room, so its replacement owner can replace it", async () => {
		const plan: Plan = Object.freeze({ entries: Object.freeze([]), fenceSequence: null, revision: 7, scope });
		const merged = await merge(plan, 6, [
			{ sequence: 9, epoch: 5, digest: digest(0x09), frontierDisplaced: true, moves: 1 },
		]);
		expect(shape(merged)).toEqual(["9:rebase"]);
	});

	it("still names the source room for a row the first target plane scans from the source room's store", async () => {
		const plan: Plan = Object.freeze({ entries: Object.freeze([]), fenceSequence: null, revision: 0, scope });
		const merged = await merge(plan, 1, [
			{ sequence: 3, epoch: 0, digest: digest(0x03), frontierDisplaced: false, moves: 1, sourceObjectId: SOURCE_ROOM },
		]);
		expect(shape(merged)).toEqual([`3:rebase obj=${SOURCE_ROOM}`]);
	});

	it("refuses a scanned external row that names a room other than this session's migration source", async () => {
		const plan: Plan = Object.freeze({ entries: Object.freeze([]), fenceSequence: null, revision: 0, scope });
		await expect(
			merge(plan, 1, [
				{
					sequence: 3,
					epoch: 0,
					digest: digest(0x03),
					frontierDisplaced: false,
					moves: 1,
					sourceObjectId: "peer:other-room",
				},
			])
		).rejects.toThrow("v3 room displaced source room is not this room's migration source");
	});
});
