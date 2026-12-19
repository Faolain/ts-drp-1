import { EditorState as CodeState } from "@codemirror/state";
import { closeHistory, history, undo } from "@tiptap/pm/history";
import { EditorState } from "@tiptap/pm/state";
import { expect, it, vi } from "vitest";

import { schema } from "../src/native-editors";
import {
	applyRemoteStepsToProseMirrorTransaction,
	applyRichTextOperation,
	createCodeMirror6Binding,
	createRichTextState,
	createTipTapProseMirrorBinding,
	getRichTextVisibleText,
	resolveRichTextMarks,
} from "../../../packages/blueprints/dist/src/richtext/index.js";

it("applies native marked transactions and disjoint ChangeSets without echo or remote history", () => {
	const initialState = createRichTextState();
	let pm = EditorState.create({ schema, plugins: [history()] });
	let cm = CodeState.create();
	const sendA = vi.fn(),
		sendB = vi.fn();
	const a = createTipTapProseMirrorBinding({
		author: "a".repeat(64),
		initialState,
		docOffset: 1,
		emitOps: sendA,
		applyRemoteSteps(steps) {
			const tr = pm.tr;
			applyRemoteStepsToProseMirrorTransaction(tr, steps, schema);
			pm = pm.apply(tr);
			expect(a.handleLocalTransaction(tr)).toEqual([]);
		},
	});
	const b = createCodeMirror6Binding({
		author: "b".repeat(64),
		initialState,
		emitOps: sendB,
		dispatchRemote(changes) {
			const tr = cm.update({ changes });
			cm = tr.state;
			expect(b.handleLocalUpdate({ changes: tr.changes })).toEqual([]);
		},
	});
	const first = pm.tr
		.insertText("a😀éz", 1)
		.addMark(1, 5, schema.marks.bold.create())
		.addMark(2, 6, schema.marks.italic.create());
	pm = pm.apply(first);
	a.handleLocalTransaction(first);
	b.applyRemoteState(a.getState());
	expect(cm.doc.toString()).toBe("a😀éz");
	expect(resolveRichTextMarks(b.getState())).toHaveLength(2);
	const left = closeHistory(pm.tr.insertText("L", 1));
	pm = pm.apply(left);
	const right = cm.update({
		changes: [
			{ from: 1, insert: "中" },
			{ from: 4, to: 5, insert: "\nR" },
		],
	});
	cm = right.state;
	const opsA = a.handleLocalTransaction(left),
		opsB = b.handleLocalUpdate({ changes: right.changes });
	a.applyRemoteState(opsB.reduce(applyRichTextOperation, a.getState()));
	b.applyRemoteState(opsA.reduce(applyRichTextOperation, b.getState()));
	expect(getRichTextVisibleText(a.getState())).toBe("La中😀é\nR");
	expect(cm.doc.toString()).toBe(getRichTextVisibleText(a.getState()));
	expect(pm.doc.textBetween(0, pm.doc.content.size, "", "\n")).toBe(cm.doc.toString());
	expect(resolveRichTextMarks(a.getState())).toEqual(resolveRichTextMarks(b.getState()));
	expect(sendA).toHaveBeenCalledTimes(2);
	expect(sendB).toHaveBeenCalledOnce();
	expect(
		undo(pm, (tr) => {
			pm = pm.apply(tr);
			a.handleLocalTransaction(tr);
			b.applyRemoteState(a.getState());
		})
	).toBe(true);
	expect(cm.doc.toString()).toBe("a中😀é\nR");
});
