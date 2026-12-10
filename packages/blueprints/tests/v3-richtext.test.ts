import { encodeCanonical } from "@ts-drp/canonical";
import { describe, expect, test } from "vitest";

import {
	applyRichTextOperation,
	buildAddMarkOp,
	buildCompactAddMarkOp,
	buildCompactDeleteOp,
	buildCompactInsertOp,
	buildCompactRemoveMarkOp,
	buildCompactReplaceRangeOp,
	buildDeleteOp,
	buildInsertOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	captureRichTextOperation,
	captureRichTextState,
	compactRichTextEpoch,
	createCodeMirror6Binding,
	createRichTextState,
	createTipTapProseMirrorBinding,
	createV3RichTextDescriptor,
	decodeCompactRichTextOp,
	encodeCompactRichTextActionOp,
	encodeCompactRichTextOp,
	getItemIdAtVisibleOffset,
	getRichTextTombstoneCount,
	getRichTextVisibleLength,
	getRichTextVisibleText,
	rebaseDisplacedRichTextOp,
	resolveAnchorToVisibleOffset,
	resolveRichTextMarks,
	type RichTextAcceptedOperation,
	richTextBlueprint,
	type RichTextCompactTupleOperation,
	type RichTextEditOperation,
	richTextSyncBlueprint,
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
			const op = buildInsertOp(state, AUTHOR_A, i, i, word[i]);
			state = applyRichTextOperation(state, op);
		}
		expect(getRichTextVisibleText(state)).toBe("collaborative");
		// All 13 sequential keystrokes coalesced into 1 run!
		expect(state.runs).toHaveLength(1);
		expect(state.runs[0].len).toBe(word.length);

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
		state = applyRichTextOperation(state, buildAddMarkOp(state, AUTHOR_A, 6, 6, 11, "comment", { commentId: "c-42" }));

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

	test("compact wire format round-trips all 5 edit ops, shrinks keystroke delta >=4x, and converges identically across mixed streams", () => {
		const desc = createV3RichTextDescriptor("hello world");
		let sVerbose = desc.initialState;
		let sCompactTuple = desc.initialState;
		let sCompactAction = desc.initialState;
		const rVerbose = new Map<string, Uint8Array>();
		const rTuple = new Map<string, Uint8Array>();

		const ops: Array<{ author: string; op: RichTextEditOperation }> = [
			{ author: AUTHOR_A, op: buildInsertOp(sVerbose, AUTHOR_A, 0, 11, "!") },
		];
		sVerbose = applyRichTextOperation(sVerbose, ops[0].op);
		ops.push({ author: AUTHOR_B, op: buildInsertOp(sVerbose, AUTHOR_B, 0, 5, " brave") });
		sVerbose = applyRichTextOperation(sVerbose, ops[1].op);
		ops.push({ author: AUTHOR_A, op: buildInsertOp(sVerbose, AUTHOR_A, 1, 18, "?") });
		sVerbose = applyRichTextOperation(sVerbose, ops[2].op);
		ops.push({ author: AUTHOR_A, op: buildDeleteOp(sVerbose, AUTHOR_A, 2, 0, 1) });
		sVerbose = applyRichTextOperation(sVerbose, ops[3].op);
		ops.push({ author: AUTHOR_A, op: buildAddMarkOp(sVerbose, AUTHOR_A, 3, 0, 5, "bold") });
		sVerbose = applyRichTextOperation(sVerbose, ops[4].op);
		ops.push({
			author: AUTHOR_B,
			op: buildAddMarkOp(sVerbose, AUTHOR_B, 1, 5, 11, "link", { href: "https://drp.tech" }, "both"),
		});
		sVerbose = applyRichTextOperation(sVerbose, ops[5].op);
		ops.push({
			author: AUTHOR_A,
			op: buildAddMarkOp(sVerbose, AUTHOR_A, 4, 5, 11, "comment", { commentId: "c-99" }),
		});
		sVerbose = applyRichTextOperation(sVerbose, ops[6].op);
		ops.push({ author: AUTHOR_A, op: buildRemoveMarkOp(sVerbose, AUTHOR_A, 5, 0, 17, "bold") });
		sVerbose = applyRichTextOperation(sVerbose, ops[7].op);
		ops.push({ author: AUTHOR_B, op: buildReplaceRangeOp(sVerbose, AUTHOR_B, 2, 1, 4, "i") });
		sVerbose = applyRichTextOperation(sVerbose, ops[8].op);

		// Verify lossless round-trip AND single-keystroke wire byte reduction (>= 4x smaller than verbose v1).
		const keystrokeVerboseBytes = encodeCanonical(ops[2].op).byteLength;
		const keystrokeTupleBytes = encodeCanonical(encodeCompactRichTextOp(ops[2].op, AUTHOR_A)).byteLength;
		const keystrokeActionBytes = encodeCanonical(encodeCompactRichTextActionOp(ops[2].op, AUTHOR_A)).byteLength;
		expect(keystrokeTupleBytes).toBeLessThanOrEqual(45);
		expect(keystrokeActionBytes).toBeLessThanOrEqual(65);
		expect(keystrokeVerboseBytes / keystrokeTupleBytes).toBeGreaterThanOrEqual(4);

		// Direct compact builders match encodeCompactRichTextOp(build*Op(...)).
		expect(buildCompactInsertOp(desc.initialState, AUTHOR_A, 0, 11, "!")).toEqual(
			encodeCompactRichTextOp(ops[0].op, AUTHOR_A)
		);
		expect(buildCompactDeleteOp(sVerbose, AUTHOR_A, 10, 0, 2)).toEqual(
			encodeCompactRichTextOp(buildDeleteOp(sVerbose, AUTHOR_A, 10, 0, 2), AUTHOR_A)
		);
		expect(buildCompactAddMarkOp(sVerbose, AUTHOR_A, 11, 0, 4, "italic")).toEqual(
			encodeCompactRichTextOp(buildAddMarkOp(sVerbose, AUTHOR_A, 11, 0, 4, "italic"), AUTHOR_A)
		);
		expect(buildCompactRemoveMarkOp(sVerbose, AUTHOR_A, 12, 0, 4, "italic")).toEqual(
			encodeCompactRichTextOp(buildRemoveMarkOp(sVerbose, AUTHOR_A, 12, 0, 4, "italic"), AUTHOR_A)
		);
		expect(buildCompactReplaceRangeOp(sVerbose, AUTHOR_A, 13, 0, 2, "Z")).toEqual(
			encodeCompactRichTextOp(buildReplaceRangeOp(sVerbose, AUTHOR_A, 13, 0, 2, "Z"), AUTHOR_A)
		);

		let sProjectedVerbose = desc.initialState;
		for (let i = 0; i < ops.length; i += 1) {
			const { author, op } = ops[i];
			const compactTuple = encodeCompactRichTextOp(op, author);
			const compactAction = encodeCompactRichTextActionOp(op, author);
			expect(decodeCompactRichTextOp(compactTuple, author)).toEqual(op);
			expect(decodeCompactRichTextOp(compactAction, author)).toEqual(op);

			const vd = i.toString(16).padStart(64, "0");
			sProjectedVerbose = desc.continueAcceptedOperations({
				epoch: 0,
				state: sProjectedVerbose,
				retries: rVerbose,
				operations: [{ vertexDigest: vd, author, epoch: 0, operationIndex: 0, operation: op }],
			});
			// Apply compact tuple via descriptor, then retry the same vertex with verbose op (must deduplicate cleanly!).
			sCompactTuple = desc.continueAcceptedOperations({
				epoch: 0,
				state: sCompactTuple,
				retries: rTuple,
				operations: [
					{ vertexDigest: vd, author, epoch: 0, operationIndex: 0, operation: compactTuple },
					{ vertexDigest: vd, author, epoch: 0, operationIndex: 0, operation: op },
				],
			});
			// Apply compact action envelope via blueprint reducer + executionContext.author.
			const reducer = richTextBlueprint.reducers[compactAction.action];
			sCompactAction = reducer({
				state: sCompactAction,
				operation: compactAction,
				executionContext: { author },
			}).state;
		}

		expect(desc.canonicalStateBytes(sCompactTuple)).toEqual(desc.canonicalStateBytes(sProjectedVerbose));
		expect(desc.canonicalStateBytes(sCompactAction)).toEqual(desc.canonicalStateBytes(sProjectedVerbose));

		// Already-rebased displaced op round-trips losslessly with `[targetEpoch, origEpoch]` binding!
		const compacted = compactRichTextEpoch(sVerbose);
		const displaced = rebaseDisplacedRichTextOp(compacted, ops[0].op);
		expect(displaced).not.toBeNull();
		if (displaced === null) throw new Error("expected displaced op");
		const compactDisplaced = encodeCompactRichTextOp(displaced, AUTHOR_A);
		expect(decodeCompactRichTextOp(compactDisplaced, AUTHOR_A)).toEqual(displaced);
	});

	test("refuses compact author spoofing, missing envelopeAuthor, non-canonical tuples, and Proxy TOCTOU", () => {
		const desc = createV3RichTextDescriptor("abc");
		const opA = buildInsertOp(desc.initialState, AUTHOR_A, 0, 3, "d");
		const compactA = encodeCompactRichTextOp(opA, AUTHOR_A);

		// Compact op decoded without envelopeAuthor fails closed.
		expect(() => captureRichTextOperation(compactA)).toThrow(TypeError);
		expect(() =>
			richTextBlueprint.reducers.insert({
				state: desc.initialState,
				operation: encodeCompactRichTextActionOp(opA, AUTHOR_A),
			})
		).toThrow(TypeError);

		// Encoding an op under a different envelopeAuthor fails closed.
		expect(() => encodeCompactRichTextOp(opA, AUTHOR_B)).toThrow(TypeError);

		// Decoding compact op under AUTHOR_B binds strictly to AUTHOR_B (never AUTHOR_A).
		const decodedUnderB = decodeCompactRichTextOp(compactA, AUTHOR_B);
		expect(decodedUnderB.opId[1]).toBe(AUTHOR_B);
		if (decodedUnderB.action === "insert") {
			expect(decodedUnderB.itemId[0]).toBe(AUTHOR_B);
		}

		// Non-canonical compact tuples are rejected.
		expect(() => decodeCompactRichTextOp([0, 1, 0, [AUTHOR_A, 0], null, "x", 0, 1], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([0, 1, 0, ["", 0], null, "x", 0, 1], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([1, 1, 0, [[0, 1]], 0, 0, 1], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([2, 1, 0, 0, 0, 1, 0, 0, 3, null], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([2, 1, 0, 0, 0, 1, 0, 0, 3, null, 0], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([0, 1, 0, null, null, "x", [1, 1], 0], AUTHOR_A)).toThrow(TypeError);

		// Hostile Proxy flipping values between reads cannot cause TOCTOU divergence in retry ledger or ownership check.
		let reads = 0;
		const proxyTuple = new Proxy([...compactA], {
			get(target, prop, receiver): unknown {
				if (prop === "5") {
					reads += 1;
					return reads === 1 ? "d" : "EVIL";
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const retries = new Map<string, Uint8Array>();
		const afterProxy = desc.projectAcceptedOperations({
			epoch: 0,
			retries,
			operations: [
				{
					vertexDigest: "f".repeat(64),
					author: AUTHOR_A,
					epoch: 0,
					operationIndex: 0,
					operation: proxyTuple as unknown as RichTextCompactTupleOperation,
				},
			],
		});
		expect(getRichTextVisibleText(afterProxy)).toBe("abcd");
		// Retrying with the genuine applied op (`"d"`) matches the retry ledger; `"EVIL"` conflicts!
		expect(() =>
			desc.continueAcceptedOperations({
				epoch: 0,
				state: afterProxy,
				retries,
				operations: [
					{ vertexDigest: "f".repeat(64), author: AUTHOR_A, epoch: 0, operationIndex: 0, operation: compactA },
				],
			})
		).not.toThrow();
		const evilOp = encodeCompactRichTextOp(buildInsertOp(desc.initialState, AUTHOR_A, 0, 3, "EVIL"), AUTHOR_A);
		expect(() =>
			desc.continueAcceptedOperations({
				epoch: 0,
				state: afterProxy,
				retries,
				operations: [
					{ vertexDigest: "f".repeat(64), author: AUTHOR_A, epoch: 0, operationIndex: 0, operation: evilOp },
				],
			})
		).toThrow(TypeError);
	});

	test("immutable branching and editor adapters preserve exact state with single-owner cursor cache and emitCompactOps", () => {
		const s0 = createRichTextState("hello");
		const op1 = buildInsertOp(s0, AUTHOR_A, 0, 5, " world");
		const s1 = applyRichTextOperation(s0, op1);
		// Querying and branching from `s0` AFTER `s1` stole `s0`'s cache stays 100% exact!
		expect(getRichTextVisibleLength(s0)).toBe(5);
		expect(getRichTextVisibleText(s0)).toBe("hello");
		const op2 = buildInsertOp(s0, AUTHOR_B, 0, 0, "say ");
		const s2 = applyRichTextOperation(s0, op2);
		expect(getRichTextVisibleText(s2)).toBe("say hello");
		expect(getRichTextVisibleText(s1)).toBe("hello world");

		// Both TipTap/ProseMirror and CodeMirror 6 adapters emit compact wire tuples when `emitCompactOps` is provided.
		const pmCompact: RichTextCompactTupleOperation[] = [];
		const pmBinding = createTipTapProseMirrorBinding({
			author: AUTHOR_A,
			initialState: s0,
			emitOps: () => {},
			emitCompactOps: (ops) => pmCompact.push(...ops),
			applyRemoteSteps: () => {},
		});
		pmBinding.handleLocalTransaction({ steps: [{ stepType: "replace", from: 5, to: 5, text: "!" }] });
		expect(pmCompact).toHaveLength(1);
		expect(pmCompact[0][0]).toBe(0);
		expect(encodeCanonical(pmCompact[0]).byteLength).toBeLessThanOrEqual(45);

		const cmCompact: RichTextCompactTupleOperation[] = [];
		const cmBinding = createCodeMirror6Binding({
			author: AUTHOR_A,
			initialState: s0,
			emitOps: () => {},
			emitCompactOps: (ops) => cmCompact.push(...ops),
			dispatchRemote: () => {},
		});
		cmBinding.handleLocalUpdate({
			changes: {
				iterChanges(fn) {
					fn(5, 5, 5, 6, "?");
				},
			},
		});
		expect(cmCompact).toHaveLength(1);
		expect(cmCompact[0][0]).toBe(0);
		expect(encodeCanonical(cmCompact[0]).byteLength).toBeLessThanOrEqual(45);
	});

	test("regression: multi-run concurrent delete invalidates prefix cache before run split & builders reject non-integer offsets", () => {
		// Codex Pass-1 P1: inserting "X" inside "abcdef" splits base run, then concurrent delete of "bcde"
		// spans both halves starting inside the first run; warm index lookup must match cold uncached fold!
		const s0 = createRichTextState("abcdef");
		const insX = buildInsertOp(s0, AUTHOR_A, 0, 3, "X");
		const delBcde = buildDeleteOp(s0, AUTHOR_B, 0, 1, 5);
		const s1 = applyRichTextOperation(s0, insX);
		// Warm the prefix cache on `s1` before applying the concurrent multi-run delete.
		expect(getItemIdAtVisibleOffset(s1, 0)).toEqual(["", 0]);
		expect(getItemIdAtVisibleOffset(s1, 3)).toEqual([AUTHOR_A, 0]);
		expect(getItemIdAtVisibleOffset(s1, 6)).toEqual(["", 5]);

		const s2Warm = applyRichTextOperation(s1, delBcde);
		const s2Cold = Object.freeze({ ...s2Warm });
		expect(getRichTextVisibleText(s2Warm)).toBe("aXf");
		expect(getRichTextVisibleLength(s2Warm)).toBe(3);
		for (let i = 0; i < 3; i += 1) {
			expect(getItemIdAtVisibleOffset(s2Warm, i)).toEqual(getItemIdAtVisibleOffset(s2Cold, i));
		}
		expect(getItemIdAtVisibleOffset(s2Warm, 0)).toEqual(["", 0]);
		expect(getItemIdAtVisibleOffset(s2Warm, 1)).toEqual([AUTHOR_A, 0]);
		expect(getItemIdAtVisibleOffset(s2Warm, 2)).toEqual(["", 5]);

		// Subsequent edit on warm `s2Warm` must target the exact same characters as cold `s2Cold`.
		const followWarm = buildDeleteOp(s2Warm, AUTHOR_A, 1, 1, 2);
		const followCold = buildDeleteOp(s2Cold, AUTHOR_A, 1, 1, 2);
		expect(followWarm).toEqual(followCold);
		expect(getRichTextVisibleText(applyRichTextOperation(s2Warm, followWarm))).toBe("af");

		// Codex Pass-1 P2: builders reject fractional / NaN / Infinity offsets and invalid expand BEFORE marking proved!
		expect(() => buildInsertOp(s0, AUTHOR_A, 0, 1.5, "z")).toThrow(TypeError);
		expect(() => buildInsertOp(s0, AUTHOR_A, 0, Number.NaN, "z")).toThrow(TypeError);
		expect(() => buildInsertOp(s0, AUTHOR_A, 0, Number.POSITIVE_INFINITY, "z")).toThrow(TypeError);
		expect(() => buildCompactInsertOp(s0, AUTHOR_A, 0, 1.5, "z")).toThrow(TypeError);
		expect(() => buildDeleteOp(s0, AUTHOR_A, 0, 0.5, 2)).toThrow(TypeError);
		expect(() => buildDeleteOp(s0, AUTHOR_A, 0, 0, 2.5)).toThrow(TypeError);
		expect(() => buildAddMarkOp(s0, AUTHOR_A, 0, 0.5, 3, "bold")).toThrow(TypeError);
		expect(() => buildAddMarkOp(s0, AUTHOR_A, 0, 0, 3, "bold", undefined, "bogus" as never)).toThrow(TypeError);
		expect(() => buildRemoveMarkOp(s0, AUTHOR_A, 0, 0, 3.5, "bold")).toThrow(TypeError);
		expect(() => buildReplaceRangeOp(s0, AUTHOR_A, 0, 1.25, 3, "y")).toThrow(TypeError);

		// Codex Pass-2 P1: overlapping same-author insert ranges are rejected idempotently AND externally crafted
		// overlapping states resolve anchors identically between warm and cold caches!
		let sOverlap = createRichTextState("ab");
		sOverlap = applyRichTextOperation(sOverlap, buildInsertOp(sOverlap, AUTHOR_A, 4, 1, "uvwxyz"));
		sOverlap = applyRichTextOperation(sOverlap, buildInsertOp(sOverlap, AUTHOR_A, 2, 0, "XYZ"));
		expect(getRichTextVisibleText(sOverlap)).toBe("auvwxyzb");
		expect(resolveAnchorToVisibleOffset(sOverlap, { side: "before", itemId: [AUTHOR_A, 4] })).toBe(
			resolveAnchorToVisibleOffset(Object.freeze({ ...sOverlap }), { side: "before", itemId: [AUTHOR_A, 4] })
		);
		const craftedOverlap = Object.freeze({
			...sOverlap,
			runs: Object.freeze([
				Object.freeze({
					id: Object.freeze([AUTHOR_A, 2] as const),
					len: 3,
					text: "XYZ",
					originLeft: null,
					originRight: null,
					deleted: false,
				}),
				Object.freeze({
					id: Object.freeze([AUTHOR_A, 4] as const),
					len: 2,
					text: "uv",
					originLeft: null,
					originRight: null,
					deleted: false,
				}),
			]),
		});
		expect(resolveAnchorToVisibleOffset(craftedOverlap, { side: "before", itemId: [AUTHOR_A, 4] })).toBe(
			resolveAnchorToVisibleOffset(Object.freeze({ ...craftedOverlap }), { side: "before", itemId: [AUTHOR_A, 4] })
		);

		// Codex Pass-2 P2: Lamport overflow at MAX_SAFE_INTEGER is refused by all builders!
		const maxLamportState = Object.freeze({ ...s0, maxLamport: Number.MAX_SAFE_INTEGER });
		expect(() => buildInsertOp(maxLamportState, AUTHOR_A, 0, 0, "a")).toThrow(TypeError);
		expect(() => buildCompactInsertOp(maxLamportState, AUTHOR_A, 0, 0, "a")).toThrow(TypeError);
		expect(() => buildDeleteOp(maxLamportState, AUTHOR_A, 0, 0, 1)).toThrow(TypeError);
		expect(() => buildAddMarkOp(maxLamportState, AUTHOR_A, 0, 0, 1, "bold")).toThrow(TypeError);
		expect(() => buildRemoveMarkOp(maxLamportState, AUTHOR_A, 0, 0, 1, "bold")).toThrow(TypeError);
		expect(() => buildReplaceRangeOp(maxLamportState, AUTHOR_A, 0, 0, 1, "a")).toThrow(TypeError);

		// Codex Pass-2 P3: compact insert rejects fractional/NaN/Infinity offsets even on empty or all-tombstoned docs!
		const emptyDoc = createRichTextState("");
		expect(() => buildCompactInsertOp(emptyDoc, AUTHOR_A, 0, 0.5, "a")).toThrow(TypeError);
		expect(() => buildCompactInsertOp(emptyDoc, AUTHOR_A, 0, Number.NaN, "a")).toThrow(TypeError);
		expect(() => buildCompactInsertOp(emptyDoc, AUTHOR_A, 0, Number.POSITIVE_INFINITY, "a")).toThrow(TypeError);
		const allDeletedDoc = applyRichTextOperation(s0, buildDeleteOp(s0, AUTHOR_A, 0, 0, 6));
		expect(() => buildCompactInsertOp(allDeletedDoc, AUTHOR_A, 1, 0.5, "a")).toThrow(TypeError);

		// Codex Pass-3 P1: right-origin run split before `dest` (originLeft=null, originRight=["", 2] on "abcd")
		// invalidates prefix cache from the earliest split index so warm and cold item lookups match identically!
		const sAbcd = createRichTextState("abcd");
		expect(getItemIdAtVisibleOffset(sAbcd, 3)).toEqual(["", 3]);
		const rightSplitInsert = Object.freeze({
			action: "insert" as const,
			opId: Object.freeze([1, AUTHOR_A, 0] as const),
			itemId: Object.freeze([AUTHOR_A, 0] as const),
			originLeft: null,
			originRight: Object.freeze(["", 2] as const),
			text: "x",
			sourceEpoch: 0,
			fallbackOffset: 2,
		});
		const afterRightSplitWarm = applyRichTextOperation(sAbcd, rightSplitInsert);
		const afterRightSplitCold = Object.freeze({ ...afterRightSplitWarm });
		expect(getRichTextVisibleText(afterRightSplitWarm)).toBe("abxcd");
		for (let i = 0; i < 5; i += 1) {
			expect(getItemIdAtVisibleOffset(afterRightSplitWarm, i)).toEqual(
				getItemIdAtVisibleOffset(afterRightSplitCold, i)
			);
		}

		// Codex Pass-3 P3: compact mark decoders reject explicit `undefined` attribute slots!
		expect(() => decodeCompactRichTextOp([2, 1, 0, 0, 0, 1, 0, 0, 2, undefined], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([3, 1, 0, 0, 0, 1, 0, 0, 2, undefined], AUTHOR_A)).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([2, 1, 0, 0, 0, 1, 0, 0, 2, undefined, 2], AUTHOR_A)).toThrow(TypeError);

		// Codex Pass-4 P2: splitting a legacy overlapping run preserves sorted `byAuthor` order across warm and cold caches!
		const legacyOverlap = Object.freeze({
			...sOverlap,
			runs: Object.freeze([
				Object.freeze({
					id: Object.freeze([AUTHOR_A, 0] as const),
					len: 4,
					text: "abcd",
					originLeft: null,
					originRight: null,
					deleted: false,
				}),
				Object.freeze({
					id: Object.freeze([AUTHOR_A, 1] as const),
					len: 2,
					text: "xy",
					originLeft: null,
					originRight: null,
					deleted: false,
				}),
			]),
		});
		expect(getRichTextVisibleLength(legacyOverlap)).toBe(6); // warm index
		const splitLegacyOp = buildInsertOp(legacyOverlap, AUTHOR_B, 0, 2, "Z");
		const afterSplitLegacyWarm = applyRichTextOperation(legacyOverlap, splitLegacyOp);
		const afterSplitLegacyCold = Object.freeze({ ...afterSplitLegacyWarm });
		expect(resolveAnchorToVisibleOffset(afterSplitLegacyWarm, { side: "before", itemId: [AUTHOR_A, 2] })).toBe(
			resolveAnchorToVisibleOffset(afterSplitLegacyCold, { side: "before", itemId: [AUTHOR_A, 2] })
		);

		// Codex Pass-5 P1: disable cursor coalescing for authors in `overlapAuthors` so warm and cold apply converge identically!
		const legacyOverlap2 = Object.freeze({
			...sOverlap,
			runs: Object.freeze([
				Object.freeze({
					id: Object.freeze([AUTHOR_A, 2] as const),
					len: 4,
					text: "WXYZ",
					originLeft: null,
					originRight: null,
					deleted: false,
				}),
				Object.freeze({
					id: Object.freeze([AUTHOR_A, 4] as const),
					len: 2,
					text: "uv",
					originLeft: null,
					originRight: null,
					deleted: false,
				}),
			]),
		});
		const opP = buildInsertOp(legacyOverlap2, AUTHOR_A, 0, 0, "p");
		const opZ = Object.freeze({
			action: "insert" as const,
			opId: Object.freeze([10, AUTHOR_A, 6] as const),
			itemId: Object.freeze([AUTHOR_A, 6] as const),
			originLeft: Object.freeze([AUTHOR_A, 5] as const),
			originRight: null,
			text: "z",
			sourceEpoch: 0,
			fallbackOffset: 7,
		});
		const warm1 = applyRichTextOperation(legacyOverlap2, opP);
		const warm2 = applyRichTextOperation(warm1, opZ);
		const cold1 = applyRichTextOperation(Object.freeze({ ...legacyOverlap2 }), opP);
		const cold2 = applyRichTextOperation(Object.freeze({ ...cold1 }), opZ);
		expect(getRichTextVisibleText(warm2)).toBe(getRichTextVisibleText(cold2));
		expect(warm2).toEqual(cold2);

		// Codex Pass-7 P2: item sequence range overflow near MAX_SAFE_INTEGER is rejected on builders, compact decode, and apply!
		expect(() => buildInsertOp(s0, AUTHOR_A, Number.MAX_SAFE_INTEGER, 0, "ab")).toThrow(TypeError);
		expect(() => buildCompactInsertOp(s0, AUTHOR_A, Number.MAX_SAFE_INTEGER, 0, "ab")).toThrow(TypeError);
		expect(() => buildReplaceRangeOp(s0, AUTHOR_A, Number.MAX_SAFE_INTEGER, 0, 1, "ab")).toThrow(TypeError);
		expect(() => decodeCompactRichTextOp([0, 1, Number.MAX_SAFE_INTEGER, null, null, "ab", 0, 0], AUTHOR_A)).toThrow(
			TypeError
		);
		expect(() =>
			applyRichTextOperation(s0, {
				action: "insert",
				opId: [1, AUTHOR_A, Number.MAX_SAFE_INTEGER],
				itemId: [AUTHOR_A, Number.MAX_SAFE_INTEGER],
				originLeft: null,
				originRight: null,
				text: "ab",
				sourceEpoch: 0,
				fallbackOffset: 0,
			})
		).toThrow(TypeError);
		// Codex Pass-8 P2: captureRichTextOperation also rejects sequence-range overflow before marking proved!
		expect(() =>
			captureRichTextOperation({
				action: "insert",
				opId: [1, AUTHOR_A, Number.MAX_SAFE_INTEGER],
				itemId: [AUTHOR_A, Number.MAX_SAFE_INTEGER],
				originLeft: null,
				originRight: null,
				text: "ab",
				sourceEpoch: 0,
				fallbackOffset: 0,
			})
		).toThrow(TypeError);
		expect(() =>
			captureRichTextOperation({
				action: "replaceRange",
				opId: [1, AUTHOR_A, Number.MAX_SAFE_INTEGER],
				deleteTargets: [],
				insert: {
					itemId: [AUTHOR_A, Number.MAX_SAFE_INTEGER],
					originLeft: null,
					originRight: null,
					text: "ab",
				},
				sourceEpoch: 0,
				fallbackStart: 0,
				fallbackEnd: 0,
			})
		).toThrow(TypeError);
	});
});
