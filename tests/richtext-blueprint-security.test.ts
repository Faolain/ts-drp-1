import { openTrustedBlueprintCatalogBytes } from "@ts-drp/blueprint-catalog/bytes";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { requiredValue } from "./fixtures/required-value.js";
import {
	applyRichTextOperation,
	createRichTextState,
	createV3RichTextDescriptor,
} from "../packages/blueprints/src/richtext/index.js";

const ROOT = resolve(import.meta.dirname, "..");
const CATALOG_PATH = join(ROOT, "examples/richtext-editor/src/richtext-catalog-material.json");

const ALICE = "1111111111111111111111111111111111111111111111111111111111111111";
const BOB = "2222222222222222222222222222222222222222222222222222222222222222";

type ReducerInput = Readonly<{
	state: unknown;
	operation: unknown;
	executionContext?: Readonly<{ author?: string }>;
}>;

type ReducerResult = Readonly<{
	state: Readonly<{
		version: number;
		creatorAuthor: string;
		creatorPeerId: string;
		roster: readonly unknown[];
		hosts: readonly string[];
		baseEpoch: number;
		base: Readonly<{ epoch: number; text: string; marks: readonly unknown[] }>;
		ops: readonly Readonly<{ author: string; id: string; op: Record<string, unknown> }>[];
	}>;
	output: unknown;
}>;

interface CompiledRichTextBlueprint {
	readonly exportSchemaVersion: number;
	readonly artifactId: string;
	readonly runtimeProfile: string;
	readonly reducers: Readonly<Record<string, (input: ReducerInput) => ReducerResult>>;
}

function hexBytes(value: string): Uint8Array {
	return Uint8Array.from(Buffer.from(value, "hex"));
}

function makeInitialState(): ReducerResult["state"] {
	return {
		version: 1,
		creatorAuthor: ALICE,
		creatorPeerId: "peer:alice",
		roster: [
			{ author: ALICE, peerId: "peer:alice", order: 0 },
			{ author: BOB, peerId: "peer:bob", order: 1 },
		],
		hosts: [ALICE],
		baseEpoch: 0,
		base: { epoch: 0, text: "", marks: [] },
		ops: [],
	};
}

function makeInsertOp(
	author: string,
	lamport: number,
	seq: number,
	text: string,
	options?: Readonly<{
		opAuthor?: string;
		itemAuthor?: string;
		sourceEpoch?: number;
		fallbackOffset?: number;
	}>
): Record<string, unknown> {
	return {
		action: "insert",
		fallbackOffset: options?.fallbackOffset ?? 0,
		itemId: [options?.itemAuthor ?? author, seq],
		opId: [lamport, options?.opAuthor ?? author, seq],
		originLeft: null,
		originRight: null,
		sourceEpoch: options?.sourceEpoch ?? 0,
		text,
	};
}

describe("examples/richtext-editor blueprint security regressions (PR #15 Slice 15C)", () => {
	const scratch = mkdtempSync(join(tmpdir(), "richtext-blueprint-security-"));
	let blueprint: CompiledRichTextBlueprint | undefined;

	const reducer = (name: string): ((input: ReducerInput) => ReducerResult) =>
		requiredValue(requiredValue(blueprint).reducers[name]);

	beforeAll(async () => {
		const material = JSON.parse(readFileSync(CATALOG_PATH, "utf8")) as {
			catalogBytes: string;
			assets: Record<string, string>;
		};
		const catalog = openTrustedBlueprintCatalogBytes({
			catalogBytes: hexBytes(material.catalogBytes),
			assets: Object.fromEntries(Object.entries(material.assets).map(([name, value]) => [name, hexBytes(value)])),
		});
		expect(catalog.blueprintDigests).toHaveLength(1);
		const digest = requiredValue(catalog.blueprintDigests[0]);
		const artifactHex = requiredValue(material.assets[`${digest}.artifact.mjs`]);
		const artifactPath = join(scratch, "artifact.mjs");
		writeFileSync(artifactPath, hexBytes(artifactHex));
		const loaded = (await import(pathToFileURL(artifactPath).href)) as { blueprint: CompiledRichTextBlueprint };
		blueprint = loaded.blueprint;
		expect(blueprint.artifactId).toBe("v3-richtext-editor.v1");
	});

	afterAll(() => {
		rmSync(scratch, { force: true, recursive: true });
	});

	it("prevents cross-author edit censorship when Bob squats Alice's predicted operation.id", () => {
		const rtEdit = reducer("rtEdit");
		const rtCompact = reducer("rtCompact");

		const predictedId = `${ALICE.slice(0, 12)}:e0:0123456789abcdef:1`;
		const bobSquat = rtEdit({
			state: makeInitialState(),
			operation: {
				action: "rtEdit",
				id: predictedId,
				op: makeInsertOp(BOB, 1, 0, "squat"),
			},
			executionContext: { author: BOB },
		});
		expect(bobSquat.state.ops).toHaveLength(1);
		expect(bobSquat.state.ops[0]?.author).toBe(BOB);

		// Alice submits her legitimate edit with the exact same operation.id; it MUST NOT be dropped.
		const aliceLegit = rtEdit({
			state: bobSquat.state,
			operation: {
				action: "rtEdit",
				id: predictedId,
				op: makeInsertOp(ALICE, 2, 0, "Alice's real edit"),
			},
			executionContext: { author: ALICE },
		});
		expect(aliceLegit.state.ops).toHaveLength(2);
		expect(aliceLegit.state.ops.some((entry) => entry.author === ALICE && entry.id === predictedId)).toBe(true);
		expect(aliceLegit.state.ops.some((entry) => entry.author === BOB && entry.id === predictedId)).toBe(true);

		// Same-author replay MUST still be idempotently deduplicated.
		const aliceReplay = rtEdit({
			state: aliceLegit.state,
			operation: {
				action: "rtEdit",
				id: predictedId,
				op: makeInsertOp(ALICE, 2, 0, "Alice's real edit"),
			},
			executionContext: { author: ALICE },
		});
		expect(aliceReplay.state.ops).toHaveLength(2);

		// Author-scoped compaction clearing ONLY Bob's squatted op MUST preserve Alice's concurrent op with the same id.
		const compacted = rtCompact({
			state: aliceLegit.state,
			operation: {
				action: "rtCompact",
				epoch: 1,
				payload: {
					base: { epoch: 1, text: "squat", marks: [] },
					clearedIds: [`${BOB}\u001f${predictedId}`],
				},
			},
			executionContext: { author: ALICE },
		});
		expect(compacted.state.ops).toHaveLength(1);
		expect(compacted.state.ops[0]?.author).toBe(ALICE);
		expect(compacted.state.ops[0]?.id).toBe(predictedId);

		// Operation IDs containing the internal unit separator must be rejected so clearedIds cannot be spoofed.
		expect(() =>
			rtEdit({
				state: makeInitialState(),
				operation: {
					action: "rtEdit",
					id: `${ALICE}\u001fspoof`,
					op: makeInsertOp(BOB, 3, 0, "spoof"),
				},
				executionContext: { author: BOB },
			})
		).toThrow();
	});

	it("enforces strict BaseSnapshot schema (keys, marks, boundaryMarks, prevBaseRemap) and base.epoch === operation.epoch", () => {
		const rtCompact = reducer("rtCompact");
		const initial = makeInitialState();

		// Mismatched base.epoch vs operation.epoch must be rejected.
		expect(() =>
			rtCompact({
				state: initial,
				operation: {
					action: "rtCompact",
					epoch: 2,
					payload: {
						base: { epoch: 1, text: "hello", marks: [] },
						clearedIds: [],
					},
				},
				executionContext: { author: ALICE },
			})
		).toThrow();

		// Extra keys on base snapshot must be rejected.
		expect(() =>
			rtCompact({
				state: initial,
				operation: {
					action: "rtCompact",
					epoch: 1,
					payload: {
						base: { epoch: 1, text: "hello", marks: [], injected: true },
						clearedIds: [],
					},
				},
				executionContext: { author: ALICE },
			})
		).toThrow();

		// Malformed marks must be rejected (extra key, invalid markType, start >= end, end > text.length, bad attrs).
		const invalidMarks: readonly unknown[] = [
			{ start: 0, end: 3, markType: "bold", unexpected: 1 },
			{ start: 0, end: 3, markType: "blink" },
			{ start: 2, end: 2, markType: "bold" },
			{ start: 3, end: 2, markType: "bold" },
			{ start: -1, end: 2, markType: "bold" },
			{ start: 0, end: 6, markType: "bold" },
			{ start: 0, end: 3, markType: "link", attrs: { href: 123 } },
			{ start: 0, end: 3, markType: "link", attrs: { evil: "x" } },
			{ start: 0, end: 3, markType: "bold", expand: "invalid" },
			{ start: 0, end: 3, markType: "bold", order: -1 },
		];
		for (const badMark of invalidMarks) {
			expect(() =>
				rtCompact({
					state: initial,
					operation: {
						action: "rtCompact",
						epoch: 1,
						payload: {
							base: { epoch: 1, text: "hello", marks: [badMark] },
							clearedIds: [],
						},
					},
					executionContext: { author: ALICE },
				})
			).toThrow();
		}

		// Malformed boundaryMarks and prevBaseRemap must be rejected.
		const invalidBases: readonly Record<string, unknown>[] = [
			{ epoch: 1, text: "hello", marks: [], boundaryMarks: [{ pos: 6, markType: "bold" }] },
			{ epoch: 1, text: "hello", marks: [], boundaryMarks: [{ pos: 0, markType: "bold", remove: false }] },
			{
				epoch: 1,
				text: "hello",
				marks: [],
				boundaryMarks: [{ pos: 0, markType: "link", remove: true, attrs: { href: "https://example.com" } }],
			},
			{ epoch: 0, text: "hello", marks: [], prevBaseRemap: { authors: [ALICE], spans: [[0, 0, 0, 5]] } },
			{ epoch: 1, text: "hello", marks: [], prevBaseRemap: { authors: [ALICE], spans: [[1, 0, 0, 5]] } },
			{
				epoch: 1,
				text: "hello",
				marks: [],
				prevBaseRemap: {
					authors: [ALICE],
					spans: [
						[0, 0, 0, 3],
						[0, 3, 2, 2],
					],
				},
			},
		];
		for (const badBase of invalidBases) {
			expect(() =>
				rtCompact({
					state: initial,
					operation: {
						action: "rtCompact",
						epoch: badBase.epoch,
						payload: {
							base: badBase,
							clearedIds: [],
						},
					},
					executionContext: { author: ALICE },
				})
			).toThrow();
		}

		// Real output of descriptor.compactEpoch() (including marks and prevBaseRemap) MUST be accepted!
		const descriptor = createV3RichTextDescriptor("");
		let rtState = createRichTextState("", 0);
		rtState = applyRichTextOperation(rtState, descriptor.createInsertOp(rtState, ALICE, 0, 0, "hello world"));
		rtState = applyRichTextOperation(
			rtState,
			descriptor.createAddMarkOp(rtState, ALICE, 11, 0, 5, "link", { href: "https://example.com" })
		);
		const compactedRt = descriptor.compactEpoch(rtState);
		const validResult = rtCompact({
			state: initial,
			operation: {
				action: "rtCompact",
				epoch: compactedRt.base.epoch,
				payload: {
					base: compactedRt.base,
					clearedIds: [],
				},
			},
			executionContext: { author: ALICE },
		});
		expect(validResult.state.baseEpoch).toBe(1);
		expect(validResult.state.base.text).toBe("hello world");
		expect(validResult.state.base.marks).toHaveLength(1);
	});

	it("enforces consistent epoch suffix between op.opId[1] and op.itemId[0] on insert and replaceRange", () => {
		const rtEdit = reducer("rtEdit");
		const initial = makeInitialState();

		// Mismatched suffixes on insert MUST be rejected.
		const mismatchedInserts: readonly Readonly<[string, string]>[] = [
			[ALICE, `${ALICE}\u001fe0`],
			[`${ALICE}\u001fe0`, ALICE],
			[`${ALICE}\u001fe0`, `${ALICE}\u001fe1`],
		];
		for (const [opAuthor, itemAuthor] of mismatchedInserts) {
			expect(() =>
				rtEdit({
					state: initial,
					operation: {
						action: "rtEdit",
						id: "mismatch-insert",
						op: makeInsertOp(ALICE, 1, 0, "x", { opAuthor, itemAuthor }),
					},
					executionContext: { author: ALICE },
				})
			).toThrow();
		}

		// Consistent epoch suffix on insert MUST be accepted.
		const consistentInsert = rtEdit({
			state: initial,
			operation: {
				action: "rtEdit",
				id: "consistent-insert",
				op: makeInsertOp(ALICE, 1, 0, "x", {
					opAuthor: `${ALICE}\u001fe0`,
					itemAuthor: `${ALICE}\u001fe0`,
					sourceEpoch: 1,
				}),
			},
			executionContext: { author: ALICE },
		});
		expect(consistentInsert.state.ops).toHaveLength(1);

		// Mismatched suffix on replaceRange.insert MUST be rejected.
		expect(() =>
			rtEdit({
				state: initial,
				operation: {
					action: "rtEdit",
					id: "mismatch-replace",
					op: {
						action: "replaceRange",
						deleteTargets: [],
						fallbackEnd: 0,
						fallbackStart: 0,
						insert: {
							itemId: [`${ALICE}\u001fe1`, 0],
							originLeft: null,
							originRight: null,
							text: "y",
						},
						opId: [2, `${ALICE}\u001fe0`, 0],
						sourceEpoch: 1,
					},
				},
				executionContext: { author: ALICE },
			})
		).toThrow();

		// Consistent suffix on replaceRange.insert MUST be accepted.
		const consistentReplace = rtEdit({
			state: initial,
			operation: {
				action: "rtEdit",
				id: "consistent-replace",
				op: {
					action: "replaceRange",
					deleteTargets: [],
					fallbackEnd: 0,
					fallbackStart: 0,
					insert: {
						itemId: [`${ALICE}\u001fe0`, 0],
						originLeft: null,
						originRight: null,
						text: "y",
					},
					opId: [2, `${ALICE}\u001fe0`, 0],
					sourceEpoch: 1,
				},
			},
			executionContext: { author: ALICE },
		});
		expect(consistentReplace.state.ops).toHaveLength(1);
	});
});
