import { encodeCanonical } from "@ts-drp/canonical";
import { describe, expect, test } from "vitest";

import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	captureRichTextOperation,
	captureRichTextState,
	compactRichTextEpoch,
	createRichTextState,
	createV3RichTextDescriptor,
	getRichTextTombstoneCount,
	getRichTextVisibleText,
	resolveRichTextMarks,
	richTextBlueprint,
	richTextSyncBlueprint,
	type RichTextAcceptedOperation,
} from "../src/richtext/index.js";

const AUTHOR_A = "a".repeat(64);
const AUTHOR_B = "b".repeat(64);

describe("v3-richtext.v1 core kernel & blueprint contract", () => {
	test("exposes both shared-state and sync blueprint profiles with identical reducer semantics", () => {
		expect(richTextBlueprint.artifactId).toBe("v3-richtext.v1");
		expect(richTextBlueprint.runtimeProfile).toBe("ecmascript-2024-sync-shared-state-v1");
		expect(richTextSyncBlueprint.artifactId).toBe("v3-richtext.v1");
		expect(richTextSyncBlueprint.runtimeProfile).toBe("ecmascript-2024-sync-v1");

		const initial = createRichTextState();
		const op = buildInsertOp(initial, AUTHOR_A, 0, 0, "hello");
		const s1 = richTextBlueprint.reducers.insert({ state: initial, operation: op }).state;
		const s2 = richTextSyncBlueprint.reducers.insert({ state: initial, operation: op }).state;
		expect(s1).toEqual(s2);
		expect(getRichTextVisibleText(s1)).toBe("hello");
	});

	test("run-length coalesces sequential typing into a single YATA run and splits cleanly on concurrent insert", () => {
		let state = createRichTextState();
		const word = "collaborative";
		for (let i = 0; i < word.length; i += 1) {
			const op = buildInsertOp(state, AUTHOR_A, i, i, word[i]!);
			state = applyRichTextOperation(state, op);
		}
		expect(getRichTextVisibleText(state)).toBe("collaborative");
		// All 13 sequential keystrokes coalesced into 1 run!
		expect(state.runs).toHaveLength(1);
		expect(state.runs[0]!.len).toBe(word.length);

		// Concurrent insert in the middle splits the run cleanly.
		const midOp = buildInsertOp(state, AUTHOR_B, 0, 6, "-");
		const split = applyRichTextOperation(state, midOp);
		expect(getRichTextVisibleText(split)).toBe("collab-orative");
		expect(split.runs).toHaveLength(3);
	});

	test("enforces exact Peritext expand-after vs do-not-expand policies across all 7 mark types", () => {
		let state = createRichTextState("hello world");
		// Bold ("hello", [0,5)) -> expand: after
		state = applyRichTextOperation(state, buildAddMarkOp(state, AUTHOR_A, 0, 0, 5, "bold"));
		// Italic ("hello", [0,5)) -> expand: after
		state = applyRichTextOperation(state, buildAddMarkOp(state, AUTHOR_A, 1, 0, 5, "italic"));
		// Underline ("hello", [0,5)) -> expand: after
		state = applyRichTextOperation(state, buildAddMarkOp(state, AUTHOR_A, 2, 0, 5, "underline"));
		// Strike ("hello", [0,5)) -> expand: after
		state = applyRichTextOperation(state, buildAddMarkOp(state, AUTHOR_A, 3, 0, 5, "strike"));
		// Code ("world", [6,11)) -> expand: none
		state = applyRichTextOperation(state, buildAddMarkOp(state, AUTHOR_A, 4, 6, 11, "code"));
		// Link ("world", [6,11)) -> expand: none
		state = applyRichTextOperation(
			state,
			buildAddMarkOp(state, AUTHOR_A, 5, 6, 11, "link", { href: "https://drp.tech" })
		);
		// Comment ("world", [6,11)) -> expand: none
		state = applyRichTextOperation(
			state,
			buildAddMarkOp(state, AUTHOR_A, 6, 6, 11, "comment", { commentId: "c-42" })
		);

		// Type "!" right after "hello" (index 5): bold/italic/underline/strike EXPAND to [0, 6)!
		state = applyRichTextOperation(state, buildInsertOp(state, AUTHOR_A, 10, 5, "!"));
		// Type "?" right before "hello" (index 0): expand-after does NOT expand before -> stays [1, 7)!
		state = applyRichTextOperation(state, buildInsertOp(state, AUTHOR_A, 11, 0, "?"));
		// Type "." right after "world" (now at end = 13): code/link/comment do NOT expand -> stay [8, 13)!
		state = applyRichTextOperation(state, buildInsertOp(state, AUTHOR_A, 12, 13, "."));

		expect(getRichTextVisibleText(state)).toBe("?hello! world.");
		const marks = resolveRichTextMarks(state);
		const byType = new Map(marks.map((m) => [m.markType, m]));

		expect(byType.get("bold")).toEqual({ start: 1, end: 7, markType: "bold" });
		expect(byType.get("italic")).toEqual({ start: 1, end: 7, markType: "italic" });
		expect(byType.get("underline")).toEqual({ start: 1, end: 7, markType: "underline" });
		expect(byType.get("strike")).toEqual({ start: 1, end: 7, markType: "strike" });
		expect(byType.get("code")).toEqual({ start: 8, end: 13, markType: "code" });
		expect(byType.get("link")).toEqual({ start: 8, end: 13, markType: "link", attrs: { href: "https://drp.tech" } });
		expect(byType.get("comment")).toEqual({ start: 8, end: 13, markType: "comment", attrs: { commentId: "c-42" } });

		// Partial removeMark splits bold cleanly into [1, 3) (expand: after) and [5, 7) (expand: both at carved interior boundary).
		state = applyRichTextOperation(state, buildRemoveMarkOp(state, AUTHOR_B, 0, 3, 5, "bold"));
		const boldSpans = resolveRichTextMarks(state).filter((m) => m.markType === "bold");
		expect(boldSpans).toEqual([
			{ start: 1, end: 3, markType: "bold" },
			{ start: 5, end: 7, markType: "bold", expand: "both" },
		]);

		// Hard epoch compaction eliminates all active-epoch runs/markOps & tombstones while preserving exact text + marks.
		state = applyRichTextOperation(state, buildDeleteOp(state, AUTHOR_B, 1, 0, 1));
		expect(getRichTextTombstoneCount(state)).toBe(1);
		const compacted = compactRichTextEpoch(state);
		expect(compacted.epoch).toBe(1);
		expect(compacted.runs).toHaveLength(0);
		expect(compacted.markOps).toHaveLength(0);
		expect(getRichTextTombstoneCount(compacted)).toBe(0);
		expect(getRichTextVisibleText(compacted)).toBe("hello! world.");
		expect(compacted.base.marks).toEqual(resolveRichTextMarks(state));
	});

	test("descriptor projection, incremental continuation, retry dedup, and canonical snapshot roundtrip", () => {
		const desc = createV3RichTextDescriptor("start");
		const op1 = desc.createInsertOp(desc.initialState, AUTHOR_A, 0, 5, " end");
		const after1 = applyRichTextOperation(desc.initialState, op1);
		const op2 = desc.createReplaceRangeOp(after1, AUTHOR_B, 0, 0, 5, "begin");

		const row1: RichTextAcceptedOperation = {
			vertexDigest: "1".repeat(64),
			author: AUTHOR_A,
			epoch: 0,
			operationIndex: 0,
			operation: op1,
		};
		const row2: RichTextAcceptedOperation = {
			vertexDigest: "2".repeat(64),
			author: AUTHOR_B,
			epoch: 0,
			operationIndex: 0,
			operation: op2,
		};

		const retries = new Map<string, Uint8Array>();
		const s1 = desc.projectAcceptedOperations({ epoch: 0, operations: [row1, { ...row1 }], retries });
		const s2 = desc.continueAcceptedOperations({ epoch: 0, state: s1, operations: [row2], retries });
		const full = desc.projectAcceptedOperations({ epoch: 0, operations: [row1, row2] });
		expect(s2).toEqual(full);
		expect(desc.getVisibleText(s2)).toBe("begin end");

		// Canonical bytes round-trip and epoch-1 hard compaction cut (0 tombstones!).
		const bytes = desc.canonicalStateBytes(s2);
		const restored = desc.restoreState(bytes);
		expect(restored).toEqual(s2);
		expect(desc.getTombstoneCount(restored)).toBe(5);

		const epoch1 = desc.projectAcceptedOperations({
			epoch: 1,
			base: { epoch: 0, state: restored },
			operations: [],
		});
		expect(epoch1.epoch).toBe(1);
		expect(desc.getTombstoneCount(epoch1)).toBe(0);
		expect(desc.getVisibleText(epoch1)).toBe("begin end");
	});

	test("refuses hostile accessors, unpaired surrogates, leading BOM, and non-canonical snapshots", () => {
		const state = createRichTextState("ok");
		let invoked = 0;
		const hostileOp = {
			action: "insert",
			get text(): string {
				invoked += 1;
				return "bad";
			},
		};
		expect(() => captureRichTextOperation(hostileOp)).toThrow(TypeError);
		expect(invoked).toBe(0);

		expect(() => buildInsertOp(state, AUTHOR_A, 0, 0, "\uD800")).toThrow(TypeError);
		expect(() => buildInsertOp(state, AUTHOR_A, 0, 0, "\uFEFFbom")).toThrow(TypeError);
		expect(() =>
			captureRichTextState({
				...state,
				base: { epoch: 0, text: "ok", marks: [{ start: 0, end: 5, markType: "bold" }] },
			})
		).toThrow(TypeError);

		const desc = createV3RichTextDescriptor();
		expect(() => desc.restoreState(encodeCanonical({ ...state, extra: 1 }))).toThrow(TypeError);
	});
});
