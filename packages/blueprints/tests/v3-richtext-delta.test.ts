import { describe, expect, test } from "vitest";

import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	captureRichTextState,
	type CompactedMarkSpan,
	createRichTextState,
	getRichTextVisibleText,
	richTextDeltaToProseMirrorSteps,
	type RichTextState,
} from "../src/richtext/index.js";

function snapshot(text: string, marks: readonly CompactedMarkSpan[]): RichTextState {
	const state = createRichTextState(text);
	return captureRichTextState({ ...state, base: { ...state.base, marks } });
}

describe("rich-text ProseMirror deltas", () => {
	test("matches every equal-start candidate in both directions, including out-of-order base snapshots", () => {
		const bold = { start: 1, end: 3, markType: "bold" } as const;
		const italic = { start: 1, end: 4, markType: "italic" } as const;
		const code = { start: 4, end: 6, markType: "code" } as const;
		const link = { start: 1, end: 4, markType: "link", attrs: { href: "old" } } as const;
		const updated = { ...link, attrs: { href: "new" } };
		const previous = [
			[bold, italic, link, code],
			[code, bold, link, italic],
		];
		const next = [
			[italic, updated, bold, code],
			[code, updated, italic, bold],
		];
		for (const before of previous) {
			for (const after of next) {
				const steps = richTextDeltaToProseMirrorSteps(snapshot("abcdef", before), snapshot("abcdef", after));
				expect(steps).toStrictEqual([
					{ stepType: "removeMark", from: 1, to: 4, mark: { type: "link", attrs: link.attrs } },
					{ stepType: "addMark", from: 1, to: 4, mark: { type: "link", attrs: updated.attrs } },
				]);
			}
		}
	});

	test("preserves removal order when distinct starts map to the same UTF-16 replacement boundary", () => {
		const before = snapshot("abcdefg", [
			{ start: 0, end: 7, markType: "bold" },
			{ start: 0, end: 7, markType: "link", attrs: { href: "old" } },
			{ start: 1, end: 6, markType: "italic" },
			{ start: 3, end: 7, markType: "code" },
		]);
		const after = snapshot("a🌍fg", [
			{ start: 0, end: 5, markType: "bold" },
			{ start: 0, end: 5, markType: "link", attrs: { href: "new" } },
			{ start: 3, end: 4, markType: "italic" },
			{ start: 3, end: 5, markType: "code" },
		]);
		const steps = richTextDeltaToProseMirrorSteps(before, after, { docOffset: 1 });
		expect(steps).toStrictEqual([
			{ stepType: "replace", from: 2, to: 6, text: "🌍", unmarked: true },
			{ stepType: "removeMark", from: 1, to: 6, mark: { type: "link", attrs: { href: "old" } } },
			{ stepType: "removeMark", from: 2, to: 4, mark: { type: "link", attrs: { href: "old" } } },
			{ stepType: "removeMark", from: 2, to: 4, mark: { type: "italic" } },
			{ stepType: "removeMark", from: 2, to: 4, mark: { type: "code" } },
			{ stepType: "addMark", from: 1, to: 6, mark: { type: "bold" } },
			{ stepType: "addMark", from: 1, to: 6, mark: { type: "link", attrs: { href: "new" } } },
			{ stepType: "addMark", from: 4, to: 5, mark: { type: "italic" } },
			{ stepType: "addMark", from: 4, to: 6, mark: { type: "code" } },
		]);
		expect(Object.isFrozen(steps)).toBe(true);
		expect(
			steps.every((step) => Object.isFrozen(step) && (step.stepType === "replace" || Object.isFrozen(step.mark)))
		).toBe(true);
	});

	test("an inherited mark must cover the entire insertion, including at document start", () => {
		const before = snapshot("ab", [{ start: 0, end: 2, markType: "bold" }]);
		const after = snapshot("xyab", [
			{ start: 0, end: 1, markType: "bold" },
			{ start: 2, end: 4, markType: "bold" },
		]);
		expect(richTextDeltaToProseMirrorSteps(before, after)).toStrictEqual([
			{ stepType: "replace", from: 0, to: 0, text: "xy", unmarked: true },
			{ stepType: "removeMark", from: 0, to: 2, mark: { type: "bold" } },
			{ stepType: "addMark", from: 0, to: 1, mark: { type: "bold" } },
			{ stepType: "addMark", from: 2, to: 4, mark: { type: "bold" } },
		]);
	});

	test("NaN start in uncaptured base marks does not poison span matching or emit spurious mark steps", () => {
		const bold = { start: 0, end: 2, markType: "bold" } as const;
		const italic = { start: 3, end: 5, markType: "italic" } as const;
		const code = { start: 5, end: 6, markType: "code" } as const;
		const nanStart = { start: Number.NaN, end: 4, markType: "underline" } as const;
		const uncaptured = (text: string, marks: readonly CompactedMarkSpan[]): RichTextState => {
			const state = createRichTextState(text);
			return { ...state, base: { ...state.base, marks } };
		};
		const poisoned = uncaptured("abcdef", [italic, nanStart, bold]);
		const clean = snapshot("abcdef", [bold, italic]);
		expect(richTextDeltaToProseMirrorSteps(poisoned, clean)).toStrictEqual([]);
		expect(richTextDeltaToProseMirrorSteps(clean, poisoned)).toStrictEqual([]);

		const poisonedWithCode = uncaptured("abcdef", [italic, nanStart, bold, code]);
		expect(richTextDeltaToProseMirrorSteps(poisonedWithCode, clean)).toStrictEqual([
			{ stepType: "removeMark", from: 5, to: 6, mark: { type: "code" } },
		]);
		expect(richTextDeltaToProseMirrorSteps(clean, poisonedWithCode)).toStrictEqual([
			{ stepType: "addMark", from: 5, to: 6, mark: { type: "code" } },
		]);
	});
});

test("editing a captured frozen run and mark history preserves its parent and canonical operation order", () => {
	const a = "a".repeat(64);
	const b = "b".repeat(64);
	const base = createRichTextState("abcd");
	const inserted = applyRichTextOperation(base, buildInsertOp(base, a, 0, 2, "X"));
	const first = buildAddMarkOp(inserted, a, 1, 0, 2, "bold");
	const second = buildAddMarkOp(inserted, b, 0, 3, 5, "italic");
	const parent = captureRichTextState({ ...applyRichTextOperation(inserted, second) });
	const marked = applyRichTextOperation(parent, first);
	const edited = applyRichTextOperation(marked, buildDeleteOp(marked, b, 1, 1, 4));
	expect(marked.markOps.map((op) => op.opId)).toEqual([first.opId, second.opId]);
	expect(marked.markOps[1]).toBe(parent.markOps[0]);
	expect(parent.markOps).toHaveLength(1);
	expect(getRichTextVisibleText(parent)).toBe("abXcd");
	expect(getRichTextVisibleText(edited)).toBe("ad");
	expect(edited.runs).not.toBe(parent.runs);
	expect(edited.markOps).not.toBe(parent.markOps);
	expect(Object.isFrozen(edited.runs)).toBe(true);
	expect(Object.isFrozen(edited.markOps)).toBe(true);
});

test("snapshot capture rejects sparse or custom-iterated arrays before they can be copied", () => {
	const state = createRichTextState("abc");
	let calls = 0;
	const custom = Object.defineProperty([], Symbol.iterator, {
		value() {
			calls += 1;
			return [][Symbol.iterator]();
		},
	});
	for (const field of ["runs", "markOps"]) {
		expect(() => captureRichTextState({ ...state, [field]: new Array(1) })).toThrow(TypeError);
		expect(() => captureRichTextState({ ...state, [field]: custom })).toThrow(TypeError);
	}
	expect(calls).toBe(0);
});
