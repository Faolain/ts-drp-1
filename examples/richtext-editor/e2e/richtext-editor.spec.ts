import { expect, type Page, test } from "@playwright/test";

import type { RichTextDebugApi, RichTextPageTelemetry } from "../src/richtext-page";
import type { RichTextRoomSnapshot } from "../src/richtext-room";

async function openEditorPage(page: Page, errors: string[], url = "/"): Promise<void> {
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});
	await page.goto(url);
	await page.waitForFunction(
		() => Boolean((window as typeof window & { __richtextDebug?: RichTextDebugApi }).__richtextDebug),
		undefined,
		{ timeout: 30_000 }
	);
}

async function readTelemetry(page: Page): Promise<RichTextPageTelemetry> {
	return page.evaluate(() => {
		const api = window.__richtextDebug;
		if (api === undefined) throw new Error("__richtextDebug missing");
		return api.telemetry();
	});
}

async function readSnapshot(page: Page, refresh = false): Promise<RichTextRoomSnapshot> {
	return page.evaluate((shouldRefresh) => {
		const api = window.__richtextDebug;
		if (api === undefined) throw new Error("__richtextDebug missing");
		return shouldRefresh ? api.refresh() : Promise.resolve(api.snapshot());
	}, refresh);
}

async function waitForPeerReady(page: Page): Promise<void> {
	await expect.poll(async () => (await readTelemetry(page)).dialable, { timeout: 30_000 }).toBe(true);
	await expect
		.poll(
			async () =>
				page.evaluate(async () => {
					const session = (await window.__richtextDebug?.session()) as
						| {
								readonly controlPlaneEvents?: readonly { readonly kind?: string; readonly outcome?: string }[];
								readonly relayReservations?: readonly unknown[];
						  }
						| undefined;
					const reservations = session?.relayReservations ?? [];
					const events = session?.controlPlaneEvents ?? [];
					return (
						reservations.length >= 1 &&
						events.some((event) => event.kind === "rendezvous-registration" && event.outcome === "accepted")
					);
				}),
			{ timeout: 20_000 }
		)
		.toBe(true);
	await expect
		.poll(async () => (await readTelemetry(page)).networkPeers.length, { timeout: 20_000 })
		.toBeGreaterThanOrEqual(1);
}

async function connectCreatorAndMember(
	creatorPage: Page,
	memberPage: Page
): Promise<Readonly<{ readonly creatorPeerId: string; readonly memberPeerId: string }>> {
	await waitForPeerReady(creatorPage);
	await waitForPeerReady(memberPage);

	const [creatorInit, memberInit] = await Promise.all([readSnapshot(creatorPage), readSnapshot(memberPage)]);

	const created = await creatorPage.evaluate((enrollment) => {
		const api = window.__richtextDebug;
		if (api === undefined) throw new Error("creator __richtextDebug missing");
		return api.create(enrollment);
	}, memberInit.enrollment);
	expect(created.ready).toBe(true);
	expect(created.role).toBe("creator");

	const joined = await memberPage.evaluate((inv) => {
		const api = window.__richtextDebug;
		if (api === undefined) throw new Error("member __richtextDebug missing");
		return api.join(inv);
	}, created.invite);
	expect(joined.ready).toBe(true);
	expect(joined.role).toBe("member");

	await expect
		.poll(async () => (await readSnapshot(creatorPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
		.toBeGreaterThanOrEqual(1);
	await expect
		.poll(async () => (await readSnapshot(memberPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
		.toBeGreaterThanOrEqual(1);

	await expect
		.poll(
			async () => {
				const c = (await readSnapshot(creatorPage, true)).hostMigration;
				const m = (await readSnapshot(memberPage, true)).hostMigration;
				return c.ready && m.ready && c.availablePeers.some((p) => p.peerId === memberInit.localPeerId && p.connected);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);

	return Object.freeze({ creatorPeerId: creatorInit.localPeerId, memberPeerId: memberInit.localPeerId });
}

test.beforeEach(async ({ request }) => {
	await request.post("http://127.0.0.1:4175/grid-control/registry/reset");
	await Promise.all([request.post("http://127.0.0.1:26000/start"), request.post("http://127.0.0.1:26002/start")]);
});

test.afterEach(async ({ request }) => {
	await Promise.allSettled([
		request.post("http://127.0.0.1:4175/grid-control/registry/reset"),
		request.post("http://127.0.0.1:26000/start"),
		request.post("http://127.0.0.1:26002/start"),
	]);
});

test("Test 1: 2 Chromium peers sync v3-richtext.v1 text + Peritext marks + v4 cursors (<= 80 B) on opfs-sqlite-strict and compact tombstones N -> 0", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];

	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await openEditorPage(creatorPage, creatorErrors);
		await waitForPeerReady(creatorPage);
		await openEditorPage(memberPage, memberErrors);
		const { creatorPeerId, memberPeerId } = await connectCreatorAndMember(creatorPage, memberPage);

		const [cTel0, mTel0] = await Promise.all([readTelemetry(creatorPage), readTelemetry(memberPage)]);
		expect(cTel0.mode).toBe("worker");
		expect(mTel0.mode).toBe("worker");
		expect(cTel0.storageBackend).toBe("opfs-sqlite-strict");
		expect(mTel0.storageBackend).toBe("opfs-sqlite-strict");
		expect(cTel0.crossOriginIsolated).toBe(false);
		expect(mTel0.crossOriginIsolated).toBe(false);

		// Creator inserts initial sentence & Member sees it.
		await creatorPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "Hello temporary DRP rich-text!" })
		);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe("Hello temporary DRP rich-text!");

		// Concurrent edits: Member deletes "temporary " (creating 10 tombstones!) and applies Bold + Italic + Link;
		// Creator concurrently inserts " world" at the end and applies Code mark.
		await Promise.all([
			memberPage.evaluate(async () => {
				await window.__richtextDebug?.applyEdit({ kind: "delete", start: 6, end: 16 });
				await window.__richtextDebug?.applyEdit({ kind: "addMark", start: 0, end: 5, markType: "bold" });
				await window.__richtextDebug?.applyEdit({ kind: "addMark", start: 6, end: 9, markType: "italic" });
				await window.__richtextDebug?.applyEdit({
					kind: "addMark",
					start: 6,
					end: 9,
					markType: "link",
					attrs: { href: "https://drp.tech" },
				});
			}),
			creatorPage.evaluate(async () => {
				await window.__richtextDebug?.applyEdit({ kind: "insert", offset: 30, text: " zero-tombstones" });
			}),
		]);

		const expectedText = "Hello DRP rich-text! zero-tombstones";
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedText);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedText);

		// Verify converged marks (Bold, Italic, Link) on both peers!
		await expect
			.poll(
				async () => {
					const cMarks = (await readSnapshot(creatorPage, true)).marks;
					const mMarks = (await readSnapshot(memberPage, true)).marks;
					return (
						cMarks.length >= 3 &&
						JSON.stringify(cMarks) === JSON.stringify(mMarks) &&
						cMarks.some((m) => m.markType === "bold") &&
						cMarks.some((m) => m.markType === "italic") &&
						cMarks.some((m) => m.markType === "link" && m.attrs?.href === "https://drp.tech")
					);
				},
				{ timeout: 20_000 }
			)
			.toBe(true);

		// Verify tombstones > 0 before hard epoch compaction!
		const preCompactCreator = await readSnapshot(creatorPage, true);
		const preCompactMember = await readSnapshot(memberPage, true);
		expect(preCompactCreator.tombstones).toBeGreaterThan(0);
		expect(preCompactMember.tombstones).toBeGreaterThan(0);

		// Wait for both peers' sibling raw WebRTC DataChannel (`ts-drp-ephemeral/1`) to finish
		// its handshake before sending unreliable v4 cursor frames (same gate as threejs-arena).
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).ephemeral.rawLinks, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).ephemeral.rawLinks, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);

		// Publish live v4 cursor/selections and verify remote sync with wire frame <= 80 B!
		// Re-emit on each poll miss because v4 cursors use unreliable (`maxRetransmits: 0`) frames.
		await Promise.all([
			creatorPage.evaluate(() => window.__richtextDebug?.setCursor(0, 5)),
			memberPage.evaluate(() => window.__richtextDebug?.setCursor(6, 9)),
		]);

		await expect
			.poll(
				async () => {
					const tel = await readTelemetry(creatorPage);
					if (tel.remoteCursors[memberPeerId] !== undefined && (tel.lastRecvCursorWireBytes ?? 999) <= 80) {
						return true;
					}
					await memberPage.evaluate(() => window.__richtextDebug?.setCursor(6, 9));
					return false;
				},
				{ timeout: 20_000 }
			)
			.toBe(true);
		await expect
			.poll(
				async () => {
					const tel = await readTelemetry(memberPage);
					if (tel.remoteCursors[creatorPeerId] !== undefined && (tel.lastRecvCursorWireBytes ?? 999) <= 80) {
						return true;
					}
					await creatorPage.evaluate(() => window.__richtextDebug?.setCursor(0, 5));
					return false;
				},
				{ timeout: 20_000 }
			)
			.toBe(true);

		const [cTelCursor, mTelCursor] = await Promise.all([readTelemetry(creatorPage), readTelemetry(memberPage)]);
		expect(cTelCursor.lastRecvCursorWireBytes).not.toBeNull();
		expect(cTelCursor.lastRecvCursorWireBytes ?? 999).toBeLessThanOrEqual(80);
		expect(mTelCursor.lastRecvCursorWireBytes).not.toBeNull();
		expect(mTelCursor.lastRecvCursorWireBytes ?? 999).toBeLessThanOrEqual(80);

		// Trigger live hard epoch rollover and verify Tombstones drop N -> 0 on BOTH peers with exact text + marks preserved!
		const rolloverResult = await creatorPage.evaluate(() => window.__richtextDebug?.triggerRollover());
		expect(rolloverResult).toBeDefined();
		if (rolloverResult === undefined) throw new Error("expected rolloverResult");
		expect(rolloverResult.epoch).toBeGreaterThanOrEqual(1);
		expect(rolloverResult.tombstonesBefore).toBeGreaterThan(0);
		expect(rolloverResult.tombstonesAfter).toBe(0);

		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).epoch, { timeout: 25_000 })
			.toBeGreaterThanOrEqual(1);
		await expect.poll(async () => (await readSnapshot(memberPage, true)).tombstones, { timeout: 20_000 }).toBe(0);

		const postCreator = await readSnapshot(creatorPage, true);
		const postMember = await readSnapshot(memberPage, true);
		expect(postCreator.tombstones).toBe(0);
		expect(postMember.tombstones).toBe(0);
		expect(postCreator.visibleText).toBe(expectedText);
		expect(postMember.visibleText).toBe(expectedText);
		expect(postCreator.marks).toEqual(postMember.marks);

		// Regression 1: typing multiple characters inside a Bold span MUST preserve post-edit caret
		// across mark-expansion re-renders (no +1 caret shift!).
		await creatorPage.locator('[data-testid="editor-surface"]').click();
		await creatorPage.evaluate(() => window.__richtextDebug?.setCursor(2, 2));
		await creatorPage.keyboard.type("XY");
		const expectedAfterBoldType = "HeXYllo DRP rich-text! zero-tombstones";
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedAfterBoldType);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedAfterBoldType);

		// Regression 2: an oversized paste (> 65,536 chars) that fails synchronous step conversion
		// MUST be caught cleanly (0 console/page errors) and restore the authoritative editor DOM!
		const domAfterRejectedPaste = await creatorPage.evaluate(() => {
			const editor = document.querySelector('[data-testid="editor-surface"]') as HTMLElement | null;
			if (editor === null) throw new Error("editor surface missing");
			const huge = "Z".repeat(70_000);
			editor.appendChild(document.createTextNode(huge));
			editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: huge }));
			return editor.textContent ?? "";
		});
		expect(domAfterRejectedPaste).toBe(expectedAfterBoldType);
		await creatorPage.keyboard.type("!");
		const expectedAfterPasteRecovery = "HeXY!llo DRP rich-text! zero-tombstones";
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedAfterPasteRecovery);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedAfterPasteRecovery);

		// Regression 3: pasting formatted HTML into an unmarked region MUST normalize the local DOM
		// back to canonical shared marks (no lingering unshared <b> tag locally!).
		const unsharedBoldCount = await creatorPage.evaluate(() => {
			const editor = document.querySelector('[data-testid="editor-surface"]') as HTMLElement | null;
			if (editor === null) throw new Error("editor surface missing");
			const bold = document.createElement("b");
			bold.textContent = " plain";
			editor.appendChild(bold);
			editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: " plain" }));
			return editor.querySelectorAll("b").length;
		});
		expect(unsharedBoldCount).toBe(0);
		const expectedAfterHtmlPaste = `${expectedAfterPasteRecovery} plain`;
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedAfterHtmlPaste);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe(expectedAfterHtmlPaste);

		console.log(
			JSON.stringify({
				scenario: "richtext-e2e-test1-sync-cursors-compaction",
				storageBackend: cTel0.storageBackend,
				crossOriginIsolated: cTel0.crossOriginIsolated,
				tombstonesBefore: rolloverResult.tombstonesBefore,
				tombstonesAfterCreator: postCreator.tombstones,
				tombstonesAfterMember: postMember.tombstones,
				rolloverMs: rolloverResult.rolloverMs,
				cursorWireBytesCreatorRecv: cTelCursor.lastRecvCursorWireBytes,
				cursorWireBytesMemberRecv: mTelCursor.lastRecvCursorWireBytes,
				marksCount: postCreator.marks.length,
			})
		);

		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);
	} finally {
		await Promise.allSettled([creatorContext.close(), memberContext.close()]);
	}
});

test("Test 2: Live + Backup (1/2) — Creator closes tab abruptly, the room is read-only for the backup, and goes on when the Creator returns", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];

	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await openEditorPage(creatorPage, creatorErrors);
		await waitForPeerReady(creatorPage);
		await openEditorPage(memberPage, memberErrors);
		const { memberPeerId } = await connectCreatorAndMember(creatorPage, memberPage);

		await creatorPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "Before failover." })
		);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe("Before failover.");

		// 1. The Creator names the member as its backup (1/2). The page offers no takeover, as nobody could keep the
		// room going without the Creator, so this uses the page's debug API.
		await expect(creatorPage.getByRole("button", { name: /backup|quorum|bft|handoff/iu })).toHaveCount(0);
		await expect
			.poll(
				async () => {
					const { hostMigration } = await readSnapshot(creatorPage, true);
					return hostMigration.ready && hostMigration.localRole === "leader"
						? hostMigration.availablePeers.filter((peer) => peer.connected).length
						: 0;
				},
				{ timeout: 15_000 }
			)
			.toBeGreaterThanOrEqual(1);
		await creatorPage.evaluate(() => window.__richtextDebug?.hostMigrationBackup());

		await expect(creatorPage.getByTestId("host-migration-topology")).toHaveText("1-of-2 Backup", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-topology")).toHaveText("1-of-2 Backup", { timeout: 20_000 });
		await expect(memberPage.getByTestId("host-migration-role")).toHaveText("Backup", { timeout: 10_000 });
		await expect
			.poll(
				async () => {
					const snap = await readSnapshot(memberPage, true);
					return snap.authorizedHosts.includes(snap.localAuthor);
				},
				{ timeout: 15_000 }
			)
			.toBe(true);

		const preFailover = await readSnapshot(memberPage, true);
		expect(preFailover.hostMigration.epoch).toBe(1);
		expect(preFailover.hostMigration.signerPeers).toContain(memberPeerId);

		// 2. Abruptly close Creator's tab. The backup holds no key that closes the room's epochs, so the
		// room is read-only: nobody takes over in name only.
		const invite = (await readSnapshot(creatorPage)).invite;
		await creatorPage.close();
		const notice = memberPage.getByTestId("read-only-notice");
		await expect(notice).toBeVisible({ timeout: 25_000 });
		await expect(notice).toContainText("The host has left. This room can only be viewed until the host comes back.");
		await expect(memberPage.getByTestId("host-migration-failover-badge")).toBeHidden();
		await expect(memberPage.getByTestId("btn-compact-epoch")).toBeDisabled();
		await expect(memberPage.locator("#editorSurface")).toHaveAttribute("contenteditable", "false");
		const refused = await memberPage.evaluate(async () => {
			const outcome = (task: Promise<unknown> | undefined): Promise<string> | undefined =>
				task?.then(
					() => "accepted",
					(error: unknown) => (error instanceof Error ? error.message : String(error))
				);
			return outcome(window.__richtextDebug?.triggerRollover());
		});
		expect(refused).toContain("The host has left.");
		const alone = await readSnapshot(memberPage, true);
		expect(alone).toMatchObject({ epoch: preFailover.epoch, visibleText: "Before failover." });
		expect(alone.hostMigration.epoch).toBe(preFailover.hostMigration.epoch);

		// 3. The Creator opens the document again in the same browser: editing goes on by itself.
		const returnedPage = await creatorContext.newPage();
		await openEditorPage(returnedPage, creatorErrors);
		const returned = await returnedPage.evaluate((value) => window.__richtextDebug?.join(value), invite);
		expect(returned?.role).toBe("creator");
		await expect(notice).toBeHidden({ timeout: 60_000 });
		await expect(memberPage.locator("#editorSurface")).toHaveAttribute("contenteditable", "true");
		await memberPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "insert", offset: 16, text: " Continued." })
		);
		await expect
			.poll(async () => (await readSnapshot(returnedPage, true)).visibleText, { timeout: 30_000 })
			.toBe("Before failover. Continued.");

		expect(creatorErrors).toEqual([]);
		// The member's node dials the creator that left; that this fails is the point of the test.
		expect(memberErrors.filter((error) => !error.includes("::connect:group: AggregateError"))).toEqual([]);
	} finally {
		await creatorContext.close().catch(() => undefined);
		await memberContext.close().catch(() => undefined);
	}
});

test("Test 3: Live Phase 7a/7c version history browse + cryptographic DEK key erasure fail-closed while live editing continues", async ({
	browser,
}) => {
	test.setTimeout(180_000);
	const creatorErrors: string[] = [];
	const memberErrors: string[] = [];

	const creatorContext = await browser.newContext();
	const memberContext = await browser.newContext();

	try {
		const creatorPage = await creatorContext.newPage();
		const memberPage = await memberContext.newPage();

		await openEditorPage(creatorPage, creatorErrors);
		await waitForPeerReady(creatorPage);
		await openEditorPage(memberPage, memberErrors);
		await connectCreatorAndMember(creatorPage, memberPage);

		// Epoch 0 edits -> seal & archive Epoch 0.
		await creatorPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "Epoch 0 confidential draft." })
		);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe("Epoch 0 confidential draft.");

		await creatorPage.evaluate(() => window.__richtextDebug?.triggerRollover());
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).archive.entries.length, { timeout: 20_000 })
			.toBeGreaterThanOrEqual(1);

		// Epoch 1 edits -> seal & archive Epoch 1.
		await creatorPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "replaceRange", start: 0, end: 27, text: "Epoch 1 public revision." })
		);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).visibleText, { timeout: 20_000 })
			.toBe("Epoch 1 public revision.");

		await creatorPage.evaluate(() => window.__richtextDebug?.triggerRollover());
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).archive.entries.length, { timeout: 20_000 })
			.toBeGreaterThanOrEqual(2);

		// 1. Inspect archived Epoch 0 (drp-columnar-v1 v2 content-only + RFC 9162 Merkle proof).
		const readEp0Before = await creatorPage.evaluate(() => window.__richtextDebug?.readArchivedEpoch(0));
		expect(readEp0Before?.status).toBe("ok");
		expect(readEp0Before?.merkleVerified).toBe(true);
		expect(readEp0Before?.text).toBe("Epoch 0 confidential draft.");
		expect(readEp0Before?.contentChunkBytes).toBeGreaterThan(0);

		// 2. Trigger Phase 7c cryptographic DEK key erasure on Epoch 0 via UI button!
		const eraseBtn = creatorPage.getByTestId("btn-erase-epoch-0");
		await expect(eraseBtn).toBeEnabled({ timeout: 10_000 });
		await eraseBtn.click();

		await expect(creatorPage.getByTestId("archive-preview")).toHaveAttribute("data-status", "erased", {
			timeout: 10_000,
		});
		await expect(creatorPage.getByTestId("archive-preview")).toHaveAttribute("data-merkle-verified", "true");

		// 3. Programmatically verify Epoch 0 is permanently irrecoverable (fail-closed) while Epoch 1 remains readable!
		const readEp0After = await creatorPage.evaluate(() => window.__richtextDebug?.readArchivedEpoch(0));
		expect(readEp0After?.status).toBe("erased");
		expect(readEp0After?.merkleVerified).toBe(true);
		expect(readEp0After?.text).toBeNull();

		const readEp1 = await creatorPage.evaluate(() => window.__richtextDebug?.readArchivedEpoch(1));
		expect(readEp1?.status).toBe("ok");
		expect(readEp1?.merkleVerified).toBe(true);
		expect(readEp1?.text).toBe("Epoch 1 public revision.");

		// 4. Verify live editing in Epoch 2 continues seamlessly across both peers!
		await memberPage.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "insert", offset: 24, text: " Live epoch 2!" })
		);
		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).visibleText, { timeout: 20_000 })
			.toBe("Epoch 1 public revision. Live epoch 2!");

		console.log(
			JSON.stringify({
				scenario: "richtext-e2e-test3-archive-and-7c-erasure",
				epoch0V2ContentBytes: readEp0Before?.contentChunkBytes ?? 0,
				epoch0RawV1Bytes: readEp0Before?.rawV1Bytes ?? 0,
				epoch0PostErasureStatus: readEp0After?.status ?? "missing",
				epoch0MerkleVerified: readEp0After?.merkleVerified ?? false,
				epoch1Readable: readEp1?.status === "ok",
				liveEpoch2Text: (await readSnapshot(creatorPage, true)).visibleText,
			})
		);

		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);
	} finally {
		await Promise.allSettled([creatorContext.close(), memberContext.close()]);
	}
});

test("TipTap ProseMirror and CodeMirror 6 exchange edits, marks, local undo and live selections", async ({
	browser,
}) => {
	const errors: string[] = [];
	const a = await browser.newContext(),
		b = await browser.newContext();
	try {
		const pm = await a.newPage(),
			cm = await b.newPage();
		await openEditorPage(pm, errors, "/?editor=prosemirror");
		await waitForPeerReady(pm);
		await openEditorPage(cm, errors, "/?editor=codemirror");
		await connectCreatorAndMember(pm, cm);
		const left = pm.locator(".ProseMirror"),
			right = cm.locator(".cm-content");
		await left.click();
		await pm.keyboard.insertText("A😀éBCD");
		await expect(right).toHaveText("A😀éBCD");
		const select = async (page: Page, anchor: number, head = anchor): Promise<void> =>
			page.evaluate(([start, end]) => window.__richtextDebug?.setCursor(start, end), [anchor, head]);
		await Promise.all([select(pm, 0, 5), select(cm, 3, 7)]);
		await expect(left.locator("[data-cursor]")).toHaveCount(1);
		await expect(right.locator("[data-cursor]")).toHaveCount(1);
		await Promise.all([pm.locator('[data-mark-type="bold"]').click(), cm.locator('[data-mark-type="italic"]').click()]);
		for (const page of [pm, cm])
			await expect
				.poll(async () => (await readSnapshot(page, true)).marks.map((m) => m.markType).sort())
				.toEqual(["bold", "italic"]);
		await expect(left.locator("strong em, em strong")).toContainText("éB");
		await expect(right.locator(".rt-bold.rt-italic, .rt-bold .rt-italic, .rt-italic .rt-bold")).toContainText("éB");
		await Promise.all([left.focus(), right.focus()]);
		await Promise.all([select(pm, 0), select(cm, 7)]);
		// Both editors undo touching edits made within 500 ms as one, and the next undo is to take back "X" alone.
		await pm.waitForTimeout(600);
		await Promise.all([pm.keyboard.insertText("X"), cm.keyboard.insertText("Y")]);
		for (const editor of [left, right]) await expect(editor).toHaveText("XA😀éBCDY");
		await cm.keyboard.press("ControlOrMeta+z");
		await expect(left).toHaveText("XA😀éBCD");
		await pm.keyboard.press("ControlOrMeta+z");
		await expect(right).toHaveText("A😀éBCD");
		const snapshots = await Promise.all([readSnapshot(pm, true), readSnapshot(cm, true)]);
		expect(snapshots[0].marks).toEqual(snapshots[1].marks);
		expect(errors).toEqual([]);
	} finally {
		await Promise.allSettled([a.close(), b.close()]);
	}
});

test("a composition and its local history survive edits by a live peer", async ({ browser }) => {
	const local = await browser.newPage();
	const remote = await browser.newPage();
	const errors: string[] = [];
	try {
		await openEditorPage(local, errors);
		await waitForPeerReady(local);
		await openEditorPage(remote, errors);
		await connectCreatorAndMember(local, remote);
		const editor = local.getByTestId("editor-surface");
		const insert = async (offset: number, text: string): Promise<void> => {
			await remote.evaluate(({ offset, text }) => window.__richtextDebug?.applyEdit({ kind: "insert", offset, text }), {
				offset,
				text,
			});
		};
		const converged = async (text: string): Promise<void> => {
			await expect(editor).toHaveText(text);
			await expect.poll(async () => (await readSnapshot(remote, true)).visibleText).toBe(text);
		};
		await insert(0, "ab");
		await converged("ab");
		await editor.focus();
		await local.evaluate(() => window.__richtextDebug?.setCursor(1));
		const cdp = await local.context().newCDPSession(local);
		await cdp.send("Input.imeSetComposition", { text: "ni", selectionStart: 2, selectionEnd: 2 });
		await insert(2, "!");
		await expect.poll(async () => (await readSnapshot(local, true)).visibleText).toBe("ab!");
		await expect(editor).toHaveText("anib");
		await cdp.send("Input.insertText", { text: "你" });
		await converged("a你b!");
		await insert(0, "R");
		await converged("Ra你b!");
		await local.keyboard.press("ControlOrMeta+z");
		await converged("Rab!");
		expect(await local.evaluate(() => window.getSelection()?.focusOffset)).toBe(2);
		await insert(4, "?");
		await converged("Rab!?");
		expect(await local.evaluate(() => window.__richtextDebug?.redo())).toBe(true);
		await converged("Ra你b!?");
		expect(await local.evaluate(() => window.getSelection()?.focusOffset)).toBe(3);
		expect(await local.evaluate(() => window.__richtextDebug?.undo())).toBe(true);
		await converged("Rab!?");
		await local.keyboard.press("ControlOrMeta+Shift+z");
		await converged("Ra你b!?");
		for (const inputType of ["historyUndo", "historyRedo"]) {
			expect(
				await editor.evaluate(
					(el, inputType) =>
						el.dispatchEvent(new InputEvent("beforeinput", { inputType, cancelable: true, bubbles: true })),
					inputType
				)
			).toBe(false);
			await converged(inputType === "historyUndo" ? "Rab!?" : "Ra你b!?");
		}
		expect(errors).toEqual([]);
	} finally {
		await Promise.all([local.close(), remote.close()]);
	}
});
