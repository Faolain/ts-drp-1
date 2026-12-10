/**
 * Interactive Rich-Text DOM surface + Peritext mark renderer + live remote cursor overlay.
 *
 * Bridges a real browser `contenteditable` editor surface directly to `@ts-drp/blueprints`'s
 * `v3-richtext.v1` state via structural ProseMirror `ReplaceStep`s, `captureRelativeCursor`,
 * and `resolveRelativeCursor`.
 */
import {
	captureRelativeCursor,
	type CompactedMarkSpan,
	type ProseMirrorStepLike,
	type RemotePeerCursor,
	resolveRelativeCursor,
	type RichTextMarkType,
	type RichTextState,
} from "../../../packages/blueprints/dist/src/richtext/index.js";

export interface LocalSelectionRange {
	readonly anchor: number;
	readonly head: number;
	readonly start: number;
	readonly end: number;
}

export interface RichTextSurfaceOptions {
	readonly editorEl: HTMLElement;
	readonly cursorOverlayEl: HTMLElement;
	onLocalSteps(steps: readonly ProseMirrorStepLike[], anchorState: RichTextState | null): void;
	onSelectionChange(selection: LocalSelectionRange): void;
}

export interface RichTextSurfaceController {
	render(state: RichTextState, visibleText: string, marks: readonly CompactedMarkSpan[]): void;
	renderRemoteCursors(cursors: ReadonlyMap<string, RemotePeerCursor>): void;
	getSelection(): LocalSelectionRange;
	setSelection(anchor: number, head?: number): void;
	destroy(): void;
}

interface TextSegment {
	readonly start: number;
	readonly end: number;
	readonly text: string;
	readonly marks: readonly CompactedMarkSpan[];
}

function sanitizeHref(raw: string): string {
	const trimmed = raw.trim();
	if (/^(https?:|mailto:)/iu.test(trimmed)) return trimmed;
	return "#";
}

function sliceTextByMarks(visibleText: string, marks: readonly CompactedMarkSpan[]): readonly TextSegment[] {
	const len = visibleText.length;
	if (len === 0) return [];
	const boundaries = new Set<number>([0, len]);
	for (const mark of marks) {
		const s = Math.max(0, Math.min(mark.start, len));
		const e = Math.max(s, Math.min(mark.end, len));
		if (e > s) {
			boundaries.add(s);
			boundaries.add(e);
		}
	}
	const sorted = [...boundaries].sort((a, b) => a - b);
	const segments: TextSegment[] = [];
	for (let i = 0; i + 1 < sorted.length; i += 1) {
		const start = sorted[i];
		const end = sorted[i + 1];
		if (start === undefined || end === undefined || end <= start) continue;
		const active = marks.filter((m) => m.start <= start && m.end >= end);
		segments.push({ start, end, text: visibleText.slice(start, end), marks: active });
	}
	return segments;
}

function createMarkedNode(segment: TextSegment): Node {
	let node: Node = document.createTextNode(segment.text);
	const order: readonly RichTextMarkType[] = ["bold", "italic", "underline", "strike", "code", "link", "comment"];
	for (const markType of order) {
		const found = segment.marks.find((m) => m.markType === markType);
		if (found === undefined) continue;
		let wrapper: HTMLElement;
		switch (markType) {
			case "bold":
				wrapper = document.createElement("strong");
				break;
			case "italic":
				wrapper = document.createElement("em");
				break;
			case "underline":
				wrapper = document.createElement("u");
				break;
			case "strike":
				wrapper = document.createElement("s");
				break;
			case "code":
				wrapper = document.createElement("code");
				wrapper.className = "rt-inline-code";
				break;
			case "link": {
				const anchor = document.createElement("a");
				anchor.className = "rt-inline-link";
				anchor.href = sanitizeHref(found.attrs?.href ?? "https://drp.tech");
				anchor.target = "_blank";
				anchor.rel = "noopener noreferrer";
				wrapper = anchor;
				break;
			}
			case "comment":
				wrapper = document.createElement("mark");
				wrapper.className = "rt-inline-comment";
				if (found.attrs?.commentId !== undefined) {
					wrapper.dataset.commentId = found.attrs.commentId;
					wrapper.title = `Comment: ${found.attrs.commentId}`;
				}
				break;
		}
		wrapper.appendChild(node);
		node = wrapper;
	}
	return node;
}

function computeMinimalReplaceStep(
	prevText: string,
	nextText: string,
	preSelection?: LocalSelectionRange | null,
	postSelection?: LocalSelectionRange | null
): ProseMirrorStepLike | null {
	if (prevText === nextText) return null;
	const minLen = Math.min(prevText.length, nextText.length);
	// Anchor the diff to the browser's pre-mutation and post-mutation caret/selection range so
	// repeated-character edits (e.g. deleting the first bold 'a' in "aaa") target the intended character.
	let maxPrefix = minLen;
	if (preSelection !== undefined && preSelection !== null) {
		maxPrefix = Math.min(maxPrefix, preSelection.start);
	}
	if (postSelection !== undefined && postSelection !== null) {
		maxPrefix = Math.min(maxPrefix, postSelection.start);
	}
	let prefix = 0;
	while (prefix < maxPrefix && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
		prefix += 1;
	}
	let minPrevEnd = prefix;
	let minNextEnd = prefix;
	if (preSelection !== undefined && preSelection !== null) {
		minPrevEnd = Math.max(minPrevEnd, Math.min(prevText.length, preSelection.end));
	}
	if (postSelection !== undefined && postSelection !== null) {
		minNextEnd = Math.max(minNextEnd, Math.min(nextText.length, postSelection.end));
	}
	let prevEnd = prevText.length;
	let nextEnd = nextText.length;
	while (
		prevEnd > minPrevEnd &&
		nextEnd > minNextEnd &&
		prevText.charCodeAt(prevEnd - 1) === nextText.charCodeAt(nextEnd - 1)
	) {
		prevEnd -= 1;
		nextEnd -= 1;
	}
	return Object.freeze({
		stepType: "replace" as const,
		from: prefix,
		to: prevEnd,
		text: nextText.slice(prefix, nextEnd),
	});
}

const BLOCK_TAGS = new Set(["DIV", "P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE"]);

function normalizeLineEndings(value: string): string {
	return value.replace(/\r\n?/gu, "\n");
}

function isEmptyEditorPlaceholder(editorEl: HTMLElement): boolean {
	let brCount = 0;
	let hasText = false;
	const inspect = (node: Node): void => {
		if (hasText || brCount > 1) return;
		if (node.nodeType === Node.TEXT_NODE) {
			if ((node.nodeValue ?? "").length > 0) hasText = true;
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as HTMLElement;
		if (el.tagName === "BR") {
			brCount += 1;
			return;
		}
		for (let i = 0; i < el.childNodes.length; i += 1) {
			const child = el.childNodes[i];
			if (child !== undefined) inspect(child);
		}
	};
	inspect(editorEl);
	return !hasText && brCount === 1;
}

function readPlainTextFromEditor(editorEl: HTMLElement): string {
	if (isEmptyEditorPlaceholder(editorEl)) return "";
	let out = "";
	const walk = (node: Node, isRoot: boolean): void => {
		if (node.nodeType === Node.TEXT_NODE) {
			out += normalizeLineEndings(node.nodeValue ?? "");
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as HTMLElement;
		if (el.tagName === "BR") {
			out += "\n";
			return;
		}
		const isBlock = !isRoot && BLOCK_TAGS.has(el.tagName);
		if (isBlock && out.length > 0 && !out.endsWith("\n")) {
			out += "\n";
		}
		for (let i = 0; i < el.childNodes.length; i += 1) {
			const child = el.childNodes[i];
			if (child !== undefined) walk(child, false);
		}
	};
	walk(editorEl, true);
	return out;
}

function domPointToOffset(editorEl: HTMLElement, targetNode: Node, targetOffset: number): number | null {
	if (!editorEl.contains(targetNode)) return null;
	if (isEmptyEditorPlaceholder(editorEl)) return 0;
	let count = 0;
	let endsWithNewline = false;
	let found = false;
	const walk = (node: Node, isRoot: boolean): void => {
		if (found) return;
		if (node === targetNode && node.nodeType === Node.TEXT_NODE) {
			const normalized = normalizeLineEndings((node.nodeValue ?? "").slice(0, targetOffset));
			count += normalized.length;
			if (normalized.length > 0) endsWithNewline = normalized.endsWith("\n");
			found = true;
			return;
		}
		if (node.nodeType === Node.TEXT_NODE) {
			const normalized = normalizeLineEndings(node.nodeValue ?? "");
			count += normalized.length;
			if (normalized.length > 0) endsWithNewline = normalized.endsWith("\n");
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as HTMLElement;
		if (el.tagName === "BR") {
			if (node === targetNode && targetOffset === 0) {
				found = true;
				return;
			}
			count += 1;
			endsWithNewline = true;
			if (node === targetNode) found = true;
			return;
		}
		const isBlock = !isRoot && BLOCK_TAGS.has(el.tagName);
		if (isBlock && count > 0 && !endsWithNewline) {
			count += 1;
			endsWithNewline = true;
		}
		const limit = node === targetNode ? Math.min(targetOffset, el.childNodes.length) : el.childNodes.length;
		for (let i = 0; i < limit; i += 1) {
			const child = el.childNodes[i];
			if (child !== undefined) walk(child, false);
			if (found) return;
		}
		if (node === targetNode) {
			found = true;
		}
	};
	walk(editorEl, true);
	return count;
}

function offsetToDomPoint(editorEl: HTMLElement, offset: number): Readonly<{ node: Node; offset: number }> {
	const clamped = Math.max(0, offset);
	const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
	let remaining = clamped;
	let current = walker.nextNode();
	let lastText: Node | null = null;
	while (current !== null) {
		const text = current.nodeValue ?? "";
		if (remaining <= text.length) {
			return { node: current, offset: remaining };
		}
		remaining -= text.length;
		lastText = current;
		current = walker.nextNode();
	}
	if (lastText !== null) {
		return { node: lastText, offset: (lastText.nodeValue ?? "").length };
	}
	return { node: editorEl, offset: 0 };
}

export function createRichTextSurface(options: RichTextSurfaceOptions): RichTextSurfaceController {
	const { editorEl, cursorOverlayEl, onLocalSteps, onSelectionChange } = options;
	let lastState: RichTextState | null = null;
	let lastRenderedText = "";
	let lastRenderedMarks: readonly CompactedMarkSpan[] = Object.freeze([]);
	let lastRenderedMarksJson = "";
	let domDirtyFromNativeInput = false;
	let lastSelection: LocalSelectionRange = { anchor: 0, head: 0, start: 0, end: 0 };
	let latestCursors: ReadonlyMap<string, RemotePeerCursor> = new Map();
	let rendering = false;

	const readDomSelection = (maxLen = lastRenderedText.length): LocalSelectionRange => {
		const sel = window.getSelection();
		if (sel === null || sel.rangeCount === 0 || sel.anchorNode === null || sel.focusNode === null) {
			return lastSelection;
		}
		const a = domPointToOffset(editorEl, sel.anchorNode, sel.anchorOffset);
		const h = domPointToOffset(editorEl, sel.focusNode, sel.focusOffset);
		if (a === null || h === null) return lastSelection;
		const anchor = Math.max(0, Math.min(a, maxLen));
		const head = Math.max(0, Math.min(h, maxLen));
		return {
			anchor,
			head,
			start: Math.min(anchor, head),
			end: Math.max(anchor, head),
		};
	};

	const applyDomSelection = (anchor: number, head: number): void => {
		const maxLen = lastRenderedText.length;
		const a = Math.max(0, Math.min(anchor, maxLen));
		const h = Math.max(0, Math.min(head, maxLen));
		lastSelection = { anchor: a, head: h, start: Math.min(a, h), end: Math.max(a, h) };
		if (document.activeElement !== editorEl) return;
		const sel = window.getSelection();
		if (sel === null) return;
		const startPt = offsetToDomPoint(editorEl, a);
		const endPt = offsetToDomPoint(editorEl, h);
		try {
			sel.setBaseAndExtent(startPt.node, startPt.offset, endPt.node, endPt.offset);
		} catch {
			const range = document.createRange();
			range.setStart(startPt.node, startPt.offset);
			range.setEnd(endPt.node, endPt.offset);
			sel.removeAllRanges();
			sel.addRange(range);
		}
	};

	const paintRemoteCursors = (): void => {
		cursorOverlayEl.replaceChildren();
		const overlayRect = cursorOverlayEl.getBoundingClientRect();
		if (overlayRect.width === 0 && overlayRect.height === 0) return;

		for (const cursor of latestCursors.values()) {
			const start = Math.max(
				0,
				Math.min(Math.min(cursor.resolvedAnchor, cursor.resolvedHead), lastRenderedText.length)
			);
			const end = Math.max(
				start,
				Math.min(Math.max(cursor.resolvedAnchor, cursor.resolvedHead), lastRenderedText.length)
			);

			if (end > start && lastRenderedText.length > 0) {
				const range = document.createRange();
				const startPt = offsetToDomPoint(editorEl, start);
				const endPt = offsetToDomPoint(editorEl, end);
				range.setStart(startPt.node, startPt.offset);
				range.setEnd(endPt.node, endPt.offset);
				for (const rect of Array.from(range.getClientRects())) {
					const hl = document.createElement("div");
					hl.className = "rt-remote-selection";
					hl.dataset.peerSender = cursor.sender;
					hl.style.left = `${rect.left - overlayRect.left}px`;
					hl.style.top = `${rect.top - overlayRect.top}px`;
					hl.style.width = `${Math.max(2, rect.width)}px`;
					hl.style.height = `${Math.max(16, rect.height)}px`;
					hl.style.backgroundColor = `${cursor.color}38`;
					cursorOverlayEl.appendChild(hl);
				}
			}

			// Draw caret + floating peer badge at head offset.
			const headOffset = Math.max(0, Math.min(cursor.resolvedHead, lastRenderedText.length));
			let caretLeft = 18;
			let caretTop = 18;
			let caretHeight = 22;
			if (lastRenderedText.length > 0) {
				const pt = offsetToDomPoint(editorEl, headOffset);
				const caretRange = document.createRange();
				caretRange.setStart(pt.node, pt.offset);
				caretRange.collapse(true);
				const rects = caretRange.getClientRects();
				const rect = rects[0] ?? caretRange.getBoundingClientRect();
				if (rect.height > 0 || rect.left > 0 || rect.top > 0) {
					caretLeft = rect.left - overlayRect.left;
					caretTop = rect.top - overlayRect.top;
					caretHeight = Math.max(18, rect.height || 22);
				}
			} else {
				const edRect = editorEl.getBoundingClientRect();
				caretLeft = edRect.left - overlayRect.left + 20;
				caretTop = edRect.top - overlayRect.top + 18;
			}

			const caret = document.createElement("div");
			caret.className = "rt-remote-caret";
			caret.dataset.testid = "remote-peer-caret";
			caret.dataset.peerSender = cursor.sender;
			caret.dataset.peerName = cursor.name || cursor.sender.slice(0, 8);
			caret.style.left = `${caretLeft}px`;
			caret.style.top = `${caretTop}px`;
			caret.style.height = `${caretHeight}px`;
			caret.style.backgroundColor = cursor.color;

			const label = document.createElement("span");
			label.className = "rt-remote-caret-label";
			label.style.backgroundColor = cursor.color;
			label.textContent = cursor.name || cursor.sender.slice(0, 8);
			caret.appendChild(label);
			cursorOverlayEl.appendChild(caret);
		}
	};

	let preInputRange: LocalSelectionRange | null = null;
	let composing = false;

	const handleBeforeInput = (event: InputEvent): void => {
		if (rendering || composing || event.isComposing) return;
		if (event.inputType.startsWith("format")) {
			event.preventDefault();
			return;
		}
		const ranges = typeof event.getTargetRanges === "function" ? event.getTargetRanges() : [];
		const target = ranges[0];
		if (target !== undefined) {
			const start = domPointToOffset(editorEl, target.startContainer, target.startOffset);
			const end = domPointToOffset(editorEl, target.endContainer, target.endOffset);
			if (start !== null && end !== null) {
				const lo = Math.min(start, end);
				const hi = Math.max(start, end);
				preInputRange = { anchor: start, head: end, start: lo, end: hi };
				return;
			}
		}
		preInputRange = readDomSelection();
	};

	let pendingLocalSelection: Readonly<{
		readonly expectedText: string;
		readonly selection: LocalSelectionRange;
		readonly fallbackSelection: LocalSelectionRange;
	}> | null = null;

	let deferredRender: Readonly<{
		readonly state: RichTextState;
		readonly visibleText: string;
		readonly marks: readonly CompactedMarkSpan[];
	}> | null = null;

	const renderCanonicalDom = (
		state: RichTextState,
		visibleText: string,
		marks: readonly CompactedMarkSpan[],
		marksJson: string,
		resolved: Readonly<{ anchor: number; head: number }>
	): void => {
		rendering = true;
		try {
			const frag = document.createDocumentFragment();
			const segments = sliceTextByMarks(visibleText, marks);
			for (const seg of segments) {
				frag.appendChild(createMarkedNode(seg));
			}
			editorEl.replaceChildren(frag);
			lastState = state;
			lastRenderedText = visibleText;
			lastRenderedMarks = marks;
			lastRenderedMarksJson = marksJson;
			domDirtyFromNativeInput = false;
			applyDomSelection(resolved.anchor, resolved.head);
		} finally {
			rendering = false;
		}
		paintRemoteCursors();
	};

	const renderState = (state: RichTextState, visibleText: string, marks: readonly CompactedMarkSpan[]): void => {
		if (composing) {
			deferredRender = { state, visibleText, marks };
			return;
		}
		deferredRender = null;
		const marksJson = JSON.stringify(marks);
		if (
			!domDirtyFromNativeInput &&
			visibleText === lastRenderedText &&
			marksJson === lastRenderedMarksJson &&
			lastState !== null
		) {
			lastState = state;
			pendingLocalSelection = null;
			paintRemoteCursors();
			return;
		}
		let resolved: Readonly<{ anchor: number; head: number }>;
		if (pendingLocalSelection !== null) {
			const pending = pendingLocalSelection;
			pendingLocalSelection = null;
			if (visibleText === pending.expectedText) {
				resolved = pending.selection;
			} else {
				const relCursor =
					lastState !== null
						? captureRelativeCursor(lastState, pending.fallbackSelection.anchor, pending.fallbackSelection.head)
						: null;
				resolved = relCursor !== null ? resolveRelativeCursor(state, relCursor) : pending.fallbackSelection;
			}
		} else {
			const relCursor =
				lastState !== null ? captureRelativeCursor(lastState, lastSelection.anchor, lastSelection.head) : null;
			resolved = relCursor !== null ? resolveRelativeCursor(state, relCursor) : lastSelection;
		}

		renderCanonicalDom(state, visibleText, marks, marksJson, resolved);
	};

	const handleCompositionStart = (): void => {
		if (rendering) return;
		composing = true;
		preInputRange = readDomSelection();
	};

	const handleInput = (event: Event): void => {
		if (rendering) return;
		const isCompositionEnd = event.type === "compositionend";
		if (isCompositionEnd) {
			composing = false;
		}
		const isComposing =
			!isCompositionEnd && (composing || ("isComposing" in event && (event as InputEvent).isComposing === true));
		if (isComposing) return;
		const domText = readPlainTextFromEditor(editorEl);
		const postSelection = readDomSelection(domText.length);
		const prevSelection = preInputRange ?? lastSelection;
		const step = computeMinimalReplaceStep(lastRenderedText, domText, prevSelection, postSelection);
		preInputRange = null;
		lastSelection = postSelection;
		domDirtyFromNativeInput = true;
		const pendingDeferred = deferredRender;
		deferredRender = null;
		if (step !== null) {
			const anchorState = lastState;
			lastRenderedText = domText;
			pendingLocalSelection = {
				expectedText: domText,
				selection: postSelection,
				fallbackSelection: prevSelection,
			};
			try {
				onLocalSteps([step], anchorState);
			} finally {
				pendingLocalSelection = null;
			}
		} else if (pendingDeferred !== null) {
			renderState(pendingDeferred.state, pendingDeferred.visibleText, pendingDeferred.marks);
		} else if (lastState !== null) {
			renderCanonicalDom(lastState, lastRenderedText, lastRenderedMarks, lastRenderedMarksJson, postSelection);
		}
		onSelectionChange(lastSelection);
	};

	const handleSelection = (): void => {
		if (rendering || composing) return;
		const next = readDomSelection();
		if (next.anchor !== lastSelection.anchor || next.head !== lastSelection.head) {
			lastSelection = next;
			onSelectionChange(next);
		}
	};

	const handleKeyDown = (event: KeyboardEvent): void => {
		if (event.key === "Enter" && !composing && !event.isComposing) {
			event.preventDefault();
			const sel = readDomSelection();
			const step: ProseMirrorStepLike = Object.freeze({
				stepType: "replace" as const,
				from: sel.start,
				to: sel.end,
				text: "\n",
			});
			const nextPos = sel.start + 1;
			const nextSelection: LocalSelectionRange = { anchor: nextPos, head: nextPos, start: nextPos, end: nextPos };
			pendingLocalSelection = {
				expectedText: `${lastRenderedText.slice(0, sel.start)}\n${lastRenderedText.slice(sel.end)}`,
				selection: nextSelection,
				fallbackSelection: sel,
			};
			const anchorState = lastState;
			lastSelection = nextSelection;
			try {
				onLocalSteps([step], anchorState);
			} finally {
				pendingLocalSelection = null;
			}
			onSelectionChange(lastSelection);
		}
	};

	editorEl.addEventListener("beforeinput", handleBeforeInput);
	editorEl.addEventListener("compositionstart", handleCompositionStart);
	editorEl.addEventListener("input", handleInput);
	editorEl.addEventListener("compositionend", handleInput);
	editorEl.addEventListener("keydown", handleKeyDown);
	document.addEventListener("selectionchange", handleSelection);
	window.addEventListener("resize", paintRemoteCursors);

	return {
		render(state: RichTextState, visibleText: string, marks: readonly CompactedMarkSpan[]): void {
			renderState(state, visibleText, marks);
		},
		renderRemoteCursors(cursors: ReadonlyMap<string, RemotePeerCursor>): void {
			latestCursors = cursors;
			paintRemoteCursors();
		},
		getSelection(): LocalSelectionRange {
			return lastSelection;
		},
		setSelection(anchor: number, head = anchor): void {
			applyDomSelection(anchor, head);
			onSelectionChange(lastSelection);
		},
		destroy(): void {
			editorEl.removeEventListener("beforeinput", handleBeforeInput);
			editorEl.removeEventListener("compositionstart", handleCompositionStart);
			editorEl.removeEventListener("input", handleInput);
			editorEl.removeEventListener("compositionend", handleInput);
			editorEl.removeEventListener("keydown", handleKeyDown);
			document.removeEventListener("selectionchange", handleSelection);
			window.removeEventListener("resize", paintRemoteCursors);
		},
	};
}
