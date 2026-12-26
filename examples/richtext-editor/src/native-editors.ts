import { history as cmHistory, redo as cmRedo, undo as cmUndo, historyKeymap } from "@codemirror/commands";
import { Annotation, StateEffect, StateField, Transaction } from "@codemirror/state";
import {
	Decoration as CMDecoration,
	keymap as cmKeys,
	type DecorationSet as CMSet,
	EditorView as CMView,
	WidgetType,
} from "@codemirror/view";
import { history, redo, undo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";
import { type DOMOutputSpec, Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet, EditorView } from "@tiptap/pm/view";

import type { LocalSelectionRange, RichTextSurfaceController } from "./richtext-editor-surface";
import {
	applyRemoteStepsToProseMirrorTransaction,
	cmOffsetToRawOffset,
	createCodeMirror6Binding,
	createRichTextState,
	createTipTapProseMirrorBinding,
	getRichTextVisibleText,
	rawOffsetToCmOffset,
	type RemotePeerCursor,
	resolveRichTextMarks,
	type RichTextEditOperation,
	type RichTextState,
} from "../../../packages/blueprints/dist/src/richtext/index.js";

interface Host {
	editorEl: HTMLElement;
	author: string;
	/** The first number for the author's own characters (newAuthorSeqFloor). */
	initialSeq: number;
	ready(): boolean;
	commit(ops: readonly RichTextEditOperation[], state: RichTextState, nextSeq: number): void;
	onSelectionChange(selection: LocalSelectionRange): void;
}
type Cursors = ReadonlyMap<string, RemotePeerCursor>;
function range(anchor: number, head: number): LocalSelectionRange {
	return { anchor, head, start: Math.min(anchor, head), end: Math.max(anchor, head) };
}
function caret(cursor: RemotePeerCursor): HTMLSpanElement {
	const el = document.createElement("span");
	el.dataset.cursor = cursor.sender;
	el.style.borderLeft = "2px solid " + cursor.color;
	el.title = cursor.name;
	return el;
}

// One inline textblock. Enter inserts a one-position hard break.
export const schema = new Schema({
	nodes: {
		doc: { content: "paragraph" },
		paragraph: { content: "inline*", toDOM: (): DOMOutputSpec => ["p", 0] },
		text: { group: "inline" },
		hardBreak: { inline: true, group: "inline", toDOM: (): DOMOutputSpec => ["br"] },
	},
	marks: {
		bold: { toDOM: (): DOMOutputSpec => ["strong", 0] },
		italic: { toDOM: (): DOMOutputSpec => ["em", 0] },
		strike: { toDOM: (): DOMOutputSpec => ["s", 0] },
		underline: { toDOM: (): DOMOutputSpec => ["u", 0] },
		code: { toDOM: (): DOMOutputSpec => ["code", 0] },
		link: { attrs: { href: {} }, toDOM: (m): DOMOutputSpec => ["span", { title: m.attrs.href, class: "rt-link" }, 0] },
		comment: { attrs: { commentId: {} }, toDOM: (m): DOMOutputSpec => ["mark", { title: m.attrs.commentId }, 0] },
	},
});
export function prosemirrorSurface(host: Host): RichTextSurfaceController {
	let cursors: Cursors = new Map();
	const binding = createTipTapProseMirrorBinding({
		author: host.author,
		initialState: createRichTextState(),
		initialSeq: host.initialSeq,
		docOffset: 1,
		emitOps: (ops) => host.commit(ops, binding.getState(), binding.getNextSeq()),
		applyRemoteSteps(steps) {
			const tr = view.state.tr;
			applyRemoteStepsToProseMirrorTransaction(tr, steps, schema);
			view.dispatch(tr);
		},
	});
	const view = new EditorView(host.editorEl, {
		state: EditorState.create({
			schema,
			plugins: [
				history(),
				keymap({
					"Mod-z": undo,
					"Shift-Mod-z": redo,
					"Enter": (state, dispatch) => {
						dispatch?.(state.tr.replaceSelectionWith(schema.nodes.hardBreak.create()));
						return true;
					},
				}),
			],
		}),
		editable: host.ready,
		decorations(state): DecorationSet {
			const decorations: Decoration[] = [];
			for (const cursor of cursors.values()) {
				const pos = (n: number): number => 1 + Math.min(n, state.doc.content.size - 2);
				const { start, end, head } = range(pos(cursor.resolvedAnchor), pos(cursor.resolvedHead));
				decorations.push(Decoration.widget(head, () => caret(cursor)));
				if (start < end)
					decorations.push(Decoration.inline(start, end, { style: "background:" + cursor.color + "33" }));
			}
			return DecorationSet.create(state.doc, decorations);
		},
		dispatchTransaction(tr): void {
			const next = view.state.apply(tr);
			binding.handleLocalTransaction(tr);
			view.updateState(next);
			if (tr.getMeta("addToHistory") !== false && (tr.selectionSet || tr.docChanged))
				host.onSelectionChange(getSelection());
		},
	});
	function getSelection(): LocalSelectionRange {
		const { anchor, head } = view.state.selection;
		return range(anchor - 1, head - 1);
	}
	function renderRemoteCursors(next: Cursors): void {
		cursors = next;
		view.updateState(view.state);
	}
	return {
		getSelection,
		undo: () => undo(view.state, view.dispatch),
		redo: () => redo(view.state, view.dispatch),
		renderRemoteCursors,
		setSelection(anchor, head = anchor): void {
			view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor + 1, head + 1)));
		},
		render(state, _text, _marks, next): void {
			binding.applyRemoteState(state);
			renderRemoteCursors(next ?? cursors);
		},
		destroy: () => view.destroy(),
	};
}

class RemoteCaret extends WidgetType {
	constructor(readonly cursor: RemotePeerCursor) {
		super();
	}
	toDOM(): HTMLElement {
		return caret(this.cursor);
	}
}
const remote = Annotation.define<boolean>();
const paint = StateEffect.define<CMSet>();
const layer = StateField.define<CMSet>({
	create: () => CMDecoration.none,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(paint)) return effect.value;
		return value.map(tr.changes);
	},
	provide: (field) => CMView.decorations.from(field),
});
export function codeMirrorSurface(host: Host): RichTextSurfaceController {
	let cursors: Cursors = new Map();
	const binding = createCodeMirror6Binding({
		author: host.author,
		initialState: createRichTextState(),
		initialSeq: host.initialSeq,
		emitOps: (ops) => host.commit(ops, binding.getState(), binding.getNextSeq()),
		getSelection: () => view.state.selection.main,
		dispatchRemote(changes, selection) {
			view.dispatch({ changes, selection, annotations: [remote.of(true), Transaction.addToHistory.of(false)] });
		},
	});
	const view = new CMView({
		parent: host.editorEl,
		extensions: [layer, cmHistory(), cmKeys.of(historyKeymap)],
		dispatchTransactions(transactions, editor): void {
			// Read-only holds back this user's own edits only: the binding counts a remote change as shown, so one
			// dropped here would never be shown.
			if (!host.ready() && transactions.some((tr) => tr.docChanged && !tr.annotation(remote))) return;
			editor.update(transactions);
			let changed = false;
			for (const tr of transactions) {
				if (tr.annotation(remote)) continue;
				if (tr.docChanged) binding.handleLocalUpdate({ changes: tr.changes });
				if (tr.docChanged || tr.selection) changed = true;
			}
			if (changed) host.onSelectionChange(getSelection());
		},
	});
	function getSelection(): LocalSelectionRange {
		const { anchor, head } = view.state.selection.main;
		const raw = getRichTextVisibleText(binding.getState());
		return range(cmOffsetToRawOffset(raw, anchor), cmOffsetToRawOffset(raw, head));
	}
	function pos(n: number): number {
		return rawOffsetToCmOffset(getRichTextVisibleText(binding.getState()), n);
	}
	function renderRemoteCursors(next: Cursors): void {
		cursors = next;
		const decorations = resolveRichTextMarks(binding.getState()).flatMap((mark) => {
			const from = pos(mark.start),
				to = pos(mark.end);
			return from < to ? [CMDecoration.mark({ class: "rt-" + mark.markType }).range(from, to)] : [];
		});
		for (const cursor of next.values()) {
			const { start, end, head } = range(pos(cursor.resolvedAnchor), pos(cursor.resolvedHead));
			decorations.push(CMDecoration.widget({ widget: new RemoteCaret(cursor) }).range(head));
			if (start < end)
				decorations.push(
					CMDecoration.mark({ attributes: { style: "background:" + cursor.color + "33" } }).range(start, end)
				);
		}
		view.dispatch({ effects: paint.of(CMDecoration.set(decorations, true)), annotations: remote.of(true) });
	}
	return {
		getSelection,
		undo: () => cmUndo(view),
		redo: () => cmRedo(view),
		renderRemoteCursors,
		setSelection(anchor, head = anchor): void {
			view.dispatch({ selection: { anchor: pos(anchor), head: pos(head) } });
		},
		render(state, _text, _marks, next): void {
			binding.applyRemoteState(state);
			renderRemoteCursors(next ?? cursors);
		},
		destroy: () => view.destroy(),
	};
}
