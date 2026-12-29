import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

import type { RichTextState } from "../../../packages/blueprints/dist/src/richtext/index.js";
import type * as NativeEditors from "../src/native-editors";

declare global {
	interface Window {
		nativeEditors: typeof NativeEditors;
		readOnlyFixture: { ready: boolean; commits: number; render(text: string): void };
	}
}

// The actual TipTap ProseMirror and CodeMirror 6 editors, without a room, relay or application server.
const bundle = buildSync({
	entryPoints: [fileURLToPath(new URL("../src/native-editors.ts", import.meta.url))],
	bundle: true,
	write: false,
	globalName: "nativeEditors",
}).outputFiles[0].text;

for (const { name, create, content } of [
	{ name: "ProseMirror", create: "prosemirrorSurface", content: ".ProseMirror" },
	{ name: "CodeMirror", create: "codeMirrorSurface", content: ".cm-content" },
] as const) {
	// A member is read-only until it has reached the host, and again while the host is away.
	test(`${name} shows a peer's edits while the room is read-only, and refuses this user's`, async ({ page }) => {
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await page.setContent(`<div id="editor"></div>`);
		await page.addScriptTag({ content: bundle });
		await page.evaluate((factory) => {
			const editorEl = document.getElementById("editor");
			if (editorEl === null) throw new Error("Missing editor fixture");
			window.readOnlyFixture = {
				ready: false,
				commits: 0,
				render(text): void {
					const state: RichTextState = {
						version: 1,
						epoch: 0,
						base: { epoch: 0, text, marks: [] },
						runs: [],
						markOps: [],
						maxLamport: 0,
					};
					surface.render(state, text, []);
				},
			};
			const surface = window.nativeEditors[factory]({
				editorEl,
				author: "a".repeat(64),
				initialSeq: 0,
				ready: () => window.readOnlyFixture.ready,
				commit: () => void window.readOnlyFixture.commits++,
				onSelectionChange: () => undefined,
			});
		}, create);
		const editor = page.locator(content);
		const render = (text: string): Promise<void> => page.evaluate((next) => window.readOnlyFixture.render(next), text);

		await render("first");
		await expect(editor).toHaveText("first");
		await render("first and second");
		await expect(editor).toHaveText("first and second");

		await editor.focus();
		await page.keyboard.insertText("mine");
		await expect(editor).toHaveText("first and second");
		expect(await page.evaluate(() => window.readOnlyFixture.commits)).toBe(0);

		await page.evaluate(() => void (window.readOnlyFixture.ready = true));
		await render("first and second, third");
		await expect(editor).toHaveText("first and second, third");
		expect(errors).toEqual([]);
	});
}
