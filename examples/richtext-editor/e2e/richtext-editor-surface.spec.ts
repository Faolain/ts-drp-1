import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

import type {
	CompactedMarkSpan,
	ProseMirrorStepLike,
	RemotePeerCursor,
} from "../../../packages/blueprints/dist/src/richtext/index.js";
import type { createRichTextSurface, RichTextSurfaceController } from "../src/richtext-editor-surface";

declare global {
	interface Window {
		surfaceModule: { createRichTextSurface: typeof createRichTextSurface };
		fixture: {
			editor: HTMLElement;
			overlay: HTMLElement;
			surface: RichTextSurfaceController;
			steps: ProseMirrorStepLike[];
			render(text: string, marks?: readonly CompactedMarkSpan[], cursors?: ReadonlyMap<string, RemotePeerCursor>): void;
		};
	}
}

// Exercise the actual contenteditable and stylesheet without a room, relay or application server.
const bundle = buildSync({
	entryPoints: [fileURLToPath(new URL("../src/richtext-editor-surface.ts", import.meta.url))],
	bundle: true,
	write: false,
	globalName: "surfaceModule",
}).outputFiles[0].text;

test.beforeEach(async ({ page }) => {
	await page.setContent(`<div class="editor-stage">
		<div class="cursor-overlay" aria-hidden="true"></div>
		<div class="editor-surface" contenteditable="true" spellcheck="false"></div>
	</div>`);
	await page.addStyleTag({ path: fileURLToPath(new URL("../src/styles.css", import.meta.url)) });
	await page.addScriptTag({ content: bundle });
	await page.evaluate(() => {
		const editor = document.querySelector<HTMLElement>(".editor-surface");
		const overlay = document.querySelector<HTMLElement>(".cursor-overlay");
		if (!editor || !overlay) throw new Error("Missing editor fixture");
		const steps: ProseMirrorStepLike[] = [];
		const surface = window.surfaceModule.createRichTextSurface({
			editorEl: editor,
			cursorOverlayEl: overlay,
			onLocalSteps: (batch) => {
				steps.push(...batch);
				return undefined;
			},
			onSelectionChange: () => {},
		});
		window.fixture = {
			editor,
			overlay,
			surface,
			steps,
			render(text, marks = [], cursors): void {
				surface.render(
					{ version: 1, epoch: 0, base: { epoch: 0, text, marks }, runs: [], markOps: [], maxLamport: 0 },
					text,
					marks,
					cursors
				);
			},
		};
		editor.focus();
	});
});

test("overlapping marks expire before shared starts and retain order, including clipped input", async ({ page }) => {
	const result = await page.evaluate(() => {
		const { render, editor } = window.fixture;
		render("abcde", [
			{ start: 0, end: 2, markType: "bold" },
			{ start: 1, end: 3, markType: "italic" },
			{ start: 2, end: 4, markType: "underline" },
		]);
		const sorted = editor.innerHTML;
		render("abcde", [
			{ start: 2, end: 6, markType: "underline" },
			{ start: -1, end: 3, markType: "italic" },
			{ start: 1, end: 1, markType: "bold" },
		]);
		const clipped = editor.innerHTML;
		render("abc", [
			{ start: 0, end: 2, markType: "link", attrs: { href: "javascript:alert(1)" } },
			{ start: 0, end: 3, markType: "link", attrs: { href: "https://example.org/" } },
		]);
		return { sorted, clipped, links: [...editor.querySelectorAll("a")].map((link) => link.getAttribute("href")) };
	});
	expect(result).toEqual({
		sorted: "<strong>a</strong><em><strong>b</strong></em><u><em>c</em></u><u>d</u>e",
		clipped: "<em>ab</em><u><em>c</em></u><u>de</u>",
		links: ["#", "https://example.org/"],
	});
});

test("backwards UTF-16 selection uses the left leaf and survives an unmarked append and deletion", async ({ page }) => {
	const result = await page.evaluate(() => {
		const { render, editor, surface } = window.fixture;
		const marks = [{ start: 0, end: 3, markType: "bold" }] as const;
		render("A🪶bc", marks);
		const first = editor.firstChild;
		const tail = editor.lastChild;
		surface.setSelection(4, 3);
		editor.contentEditable = "true";
		return ["A🪶bc!", "A🪶bc"].map((text) => {
			render(text, marks);
			const selection = window.getSelection();
			if (!selection || !first || !tail) throw new Error("Expected a selection and two leaves");
			document.dispatchEvent(new Event("selectionchange"));
			return {
				text: editor.textContent,
				sameNodes: first === editor.firstChild && tail === editor.lastChild,
				anchor: selection.anchorNode === tail && selection.anchorOffset,
				focus: selection.focusNode === first.firstChild && selection.focusOffset,
				range: surface.getSelection(),
			};
		});
	});
	expect(result).toEqual(
		["A🪶bc!", "A🪶bc"].map((text) => ({
			text,
			sameNodes: true,
			anchor: 1,
			focus: 3,
			range: { anchor: 4, head: 3, start: 3, end: 4 },
		}))
	);
});

test("blurred tail selection survives remote suffix append and clamps cleanly on suffix delete", async ({ page }) => {
	const result = await page.evaluate(async () => {
		const { render, editor, surface } = window.fixture;
		const marks = [{ start: 0, end: 2, markType: "bold" }] as const;
		render("abcdefg", marks);
		const initialHtml = editor.innerHTML;
		const tail = editor.lastChild;
		editor.focus();
		surface.setSelection(3, 6);

		const button = document.createElement("button");
		button.type = "button";
		button.textContent = "Bold";
		document.body.appendChild(button);
		button.focus();

		const waitForSelectionChange = (): Promise<void> =>
			new Promise((resolve) => {
				setTimeout(resolve, 25);
			});

		render("abcdefg!", marks);
		await waitForSelectionChange();
		document.dispatchEvent(new Event("selectionchange"));
		const afterAppend = {
			activeTag: document.activeElement?.tagName,
			text: editor.textContent,
			reusedTail: editor.lastChild === tail,
			selection: surface.getSelection(),
		};

		render("abcde", marks);
		await waitForSelectionChange();
		document.dispatchEvent(new Event("selectionchange"));
		const afterDelete = {
			text: editor.textContent,
			reusedTail: editor.lastChild === tail,
			selection: surface.getSelection(),
		};

		button.remove();
		return { initialHtml, afterAppend, afterDelete };
	});
	expect(result).toEqual({
		initialHtml: "<strong>ab</strong>cdefg",
		afterAppend: {
			activeTag: "BUTTON",
			text: "abcdefg!",
			reusedTail: true,
			selection: { anchor: 3, head: 6, start: 3, end: 6 },
		},
		afterDelete: {
			text: "abcde",
			reusedTail: true,
			selection: { anchor: 3, head: 5, start: 3, end: 5 },
		},
	});
});

test("mixed edits, marked tails, changed attributes and native mutations force a rebuild", async ({ page }) => {
	const result = await page.evaluate(async () => {
		const { render, editor } = window.fixture;
		const marks = [{ start: 0, end: 1, markType: "comment", attrs: { commentId: "1" } }] as const;
		render("abc", marks);
		const retained: boolean[] = [];
		const update = (text: string, next: readonly CompactedMarkSpan[] = marks): void => {
			const first = editor.firstChild;
			render(text, next);
			retained.push(first === editor.firstChild);
		};
		update("axbc");
		update("axbc!", [{ ...marks[0], attrs: { commentId: "2" } }]);
		const comment = editor.querySelector("mark")?.dataset.commentId;
		editor.firstElementChild?.setAttribute("data-dirty", "true");
		update("axbc!!", [{ ...marks[0], attrs: { commentId: "2" } }]);
		const dirty = editor.firstElementChild?.hasAttribute("data-dirty");
		update("a");
		update("ab");
		if (!editor.lastChild) throw new Error("Expected a text leaf");
		editor.lastChild.nodeValue = "dirty";
		await Promise.resolve();
		update("abc");
		editor.append("extra");
		update("abcd");
		return { retained, comment, dirty, text: editor.textContent };
	});
	expect(result).toEqual({ retained: Array(7).fill(false), comment: "2", dirty: false, text: "abcd" });
});

test("same-task native edits, blocks, line breaks and CRLF use the live DOM", async ({ page }) => {
	const result = await page.evaluate(() => {
		const { render, surface, editor, steps } = window.fixture;
		render("a\r\nb");
		surface.setSelection(4);
		document.dispatchEvent(new Event("selectionchange"));
		const normalized = surface.getSelection().head;
		render("abcdef", [{ start: 0, end: 1, markType: "bold" }]);
		const marked = editor.firstChild?.firstChild;
		if (!marked) throw new Error("Expected marked text");
		marked.nodeValue = "xyz";
		surface.setSelection(2);
		const point = window.getSelection();
		if (!point) throw new Error("Expected a selection");
		const sameTask = [point.focusNode?.textContent, point.focusOffset];
		editor.innerHTML = "<p>Hi</p><div><br>there</div>";
		point.collapse(editor.lastChild?.lastChild ?? null, 5);
		editor.dispatchEvent(new InputEvent("input"));
		return { normalized, sameTask, steps, selection: surface.getSelection() };
	});
	expect(result).toEqual({
		normalized: 3,
		sameTask: ["xyz", 2],
		steps: [{ stepType: "replace", from: 0, to: 6, text: "Hi\n\nthere" }],
		selection: { anchor: 9, head: 9, start: 9, end: 9 },
	});
});

test("composition protects native text and replays deferred state after cancellation", async ({ page }) => {
	const result = await page.evaluate(() => {
		const { render, editor, surface, steps } = window.fixture;
		render("ab");
		surface.setSelection(2);
		editor.dispatchEvent(new CompositionEvent("compositionstart"));
		if (!editor.firstChild) throw new Error("Expected text before composition");
		editor.firstChild.nodeValue = "ab語";
		editor.dispatchEvent(new InputEvent("input", { isComposing: true }));
		render("abc");
		const during = editor.textContent;
		editor.firstChild.nodeValue = "ab";
		editor.dispatchEvent(new CompositionEvent("compositionend"));
		const cancelled = editor.textContent;
		surface.setSelection(3);
		editor.dispatchEvent(new CompositionEvent("compositionstart"));
		editor.firstChild.nodeValue = "abc語";
		window.getSelection()?.collapse(editor.firstChild, 4);
		editor.dispatchEvent(new CompositionEvent("compositionend"));
		return { during, cancelled, steps };
	});
	expect(result).toEqual({
		during: "ab語",
		cancelled: "abc",
		steps: [{ stepType: "replace", from: 3, to: 3, text: "語" }],
	});
});

test("remote ranges paint in one overlay replacement with geometry matching a fresh render", async ({ page }) => {
	const result = await page.evaluate(() => {
		const { render, editor, overlay, surface } = window.fixture;
		const cursors = new Map(
			["alice", "bob", "carol"].map((sender, i) => {
				const anchor = [2, 8, 4][i];
				const head = [6, 2, 4][i];
				return [
					sender,
					{
						sender,
						name: sender,
						anchor,
						head,
						epoch: 0,
						color: "#55bb77",
						resolvedAnchor: anchor,
						resolvedHead: head,
					},
				];
			})
		);
		const marks = [{ start: 0, end: 2, markType: "bold" }] as const;
		render("abcdefgh", marks, cursors);
		const changes = new MutationObserver(() => {});
		changes.observe(overlay, { childList: true });
		render("abcdefgh!", marks, cursors);
		const writes = changes.takeRecords().length;
		changes.disconnect();
		const snapshot = overlay.innerHTML;
		const carets = [...overlay.querySelectorAll(".rt-remote-caret")].map((node) => node.textContent);
		const selections = overlay.querySelectorAll(".rt-remote-selection").length;
		editor.replaceChildren();
		render("abcdefgh!", marks, cursors);
		const sameGeometry = snapshot === overlay.innerHTML;
		overlay.hidden = true;
		surface.renderRemoteCursors(cursors);
		const cleared = !overlay.firstChild;
		surface.destroy();
		return { writes, carets, selections, sameGeometry, cleared };
	});
	expect(result).toMatchObject({ writes: 1, carets: ["alice", "bob", "carol"], sameGeometry: true, cleared: true });
	expect(result.selections).toBeGreaterThanOrEqual(2);
});

for (const [draft, commit] of [
	["に", "日本"],
	["´", "é"],
	["한", "한글"],
] as const) {
	test(`Chromium IME commits ${commit} once against the displayed range`, async ({ page }) => {
		const cdp = await page.context().newCDPSession(page);
		await page.evaluate(() => {
			const { editor, render, surface } = window.fixture;
			render("A🙂B");
			surface.setSelection(1, 3);
			for (const type of ["compositionstart", "compositionupdate", "compositionend"])
				editor.addEventListener(type, (event) => {
					editor.dataset.events = (editor.dataset.events ?? "") + event.type + ",";
				});
		});
		await cdp.send("Input.imeSetComposition", {
			text: draft,
			selectionStart: draft.length,
			selectionEnd: draft.length,
		});
		expect(
			await page.evaluate(() => {
				const { render, editor, steps } = window.fixture;
				render("A🙂B!");
				return [editor.textContent, steps.length];
			})
		).toEqual([`A${draft}B`, 0]);
		await cdp.send("Input.insertText", { text: commit });
		expect(await page.evaluate(() => window.fixture.steps)).toEqual([
			{ stepType: "replace", from: 1, to: 3, text: commit },
		]);
		await expect(page.locator(".editor-surface")).toHaveAttribute(
			"data-events",
			/^compositionstart,(compositionupdate,)+compositionend,$/u
		);
		expect(await page.evaluate(() => window.fixture.surface.getSelection())).toMatchObject({
			anchor: 1 + commit.length,
			head: 1 + commit.length,
		});
	});
}

test("cancel Chromium composition restores the latest remote render and caret", async ({ page }) => {
	const cdp = await page.context().newCDPSession(page);
	await page.evaluate(() => {
		window.fixture.render("ab");
		window.fixture.surface.setSelection(1);
	});
	await cdp.send("Input.imeSetComposition", { text: "拼", selectionStart: 1, selectionEnd: 1 });
	await page.evaluate(() => {
		window.fixture.render("ab1");
		window.fixture.render("ab12");
	});
	await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
	await expect(page.locator(".editor-surface")).toHaveText("ab12");
	expect(await page.evaluate(() => window.fixture.steps)).toEqual([]);
	expect(await page.evaluate(() => window.fixture.surface.getSelection())).toMatchObject({ anchor: 1, head: 1 });
});
