import { expect, type Page, test } from "@playwright/test";

import type { RichTextDebugApi, RichTextPageTelemetry } from "../src/richtext-page";
import type { RichTextRoomSnapshot } from "../src/richtext-room";

async function openEditorPage(page: Page, errors: string[]): Promise<void> {
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (msg) => {
		if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
	});
	await page.goto("/");
	await page.waitForFunction(
		() => Boolean((window as typeof window & { __richtextDebug?: RichTextDebugApi }).__richtextDebug),
		undefined,
		{ timeout: 90_000 }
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
		.poll(async () => (await readTelemetry(page)).networkPeers.length, { timeout: 20_000 })
		.toBeGreaterThanOrEqual(1);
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

test("Solo immediate reload preserves Bold mark durably in opfs-sqlite-strict", async ({ browser }) => {
	test.setTimeout(120_000);
	const errors: string[] = [];
	const context = await browser.newContext();
	try {
		const page = await context.newPage();
		await openEditorPage(page, errors);
		await waitForPeerReady(page);

		const created = await page.evaluate(() => window.__richtextDebug?.create(""));
		if (created === undefined) throw new Error("expected created snapshot");
		expect(created.ready).toBe(true);
		expect(created.storageBackend).toBe("opfs-sqlite-strict");
		const roomInvite = created.invite;

		// Insert text, then immediately toggle Bold via applyEdit (which flushes mark toggles durably!)
		await page.evaluate(async () => {
			await window.__richtextDebug?.applyEdit({ kind: "insert", offset: 0, text: "Bold survives reload!" });
			await window.__richtextDebug?.applyEdit({ kind: "addMark", start: 0, end: 4, markType: "bold" });
		});

		// Immediately reload with zero artificial sleep!
		await page.reload();
		await page.waitForFunction(
			() => Boolean((window as typeof window & { __richtextDebug?: RichTextDebugApi }).__richtextDebug),
			undefined,
			{ timeout: 30_000 }
		);
		await waitForPeerReady(page);

		// Reopen the exact same room from OPFS SQLite using its invite.
		const reopened = await page.evaluate((inv) => window.__richtextDebug?.join(inv), roomInvite);
		if (reopened === undefined) throw new Error("expected reopened snapshot");
		expect(reopened.ready).toBe(true);
		expect(reopened.storageBackend).toBe("opfs-sqlite-strict");
		expect(reopened.visibleText).toBe("Bold survives reload!");
		expect(reopened.marks.some((m) => m.markType === "bold" && m.start === 0 && m.end === 4)).toBe(true);
		expect(errors).toEqual([]);
	} finally {
		await context.close().catch(() => undefined);
	}
});

test("2-peer indefinite writing: >= 120 edits across >= 8 auto-rollovers on opfs-sqlite-strict with 0 errors and bounded state", async ({
	browser,
}) => {
	test.setTimeout(240_000);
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
		await waitForPeerReady(memberPage);

		const memberInit = await readSnapshot(memberPage);
		const created = await creatorPage.evaluate(
			(enrollment) => window.__richtextDebug?.create(enrollment),
			memberInit.enrollment
		);
		if (created === undefined) throw new Error("creator create failed");
		expect(created.storageBackend).toBe("opfs-sqlite-strict");

		const joined = await memberPage.evaluate((inv) => window.__richtextDebug?.join(inv), created.invite);
		if (joined === undefined) throw new Error("member join failed");
		expect(joined.storageBackend).toBe("opfs-sqlite-strict");

		await expect
			.poll(async () => (await readSnapshot(creatorPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);
		await expect
			.poll(async () => (await readSnapshot(memberPage, true)).connectedRoomPeers.length, { timeout: 30_000 })
			.toBeGreaterThanOrEqual(1);

		// Drive 164 edits across both Creator (104) and Member (60):
		// crosses Edit #33, crosses Epoch 4+ recovery-pool turnover on BOTH Creator and Member,
		// crosses >64 sequence-block wrap, and drives >= 8 automatic rollovers (104 / 12 = 8+)!
		const creatorIssueMs: number[] = [];
		const memberIssueMs: number[] = [];
		let maxCanonicalBytes = 0;
		// Characters written minus characters deleted: what both pages show once every accepted edit reached them.
		let expectedLength = 0;

		for (let round = 0; round < 52; round += 1) {
			const c1 = await creatorPage.evaluate((r) => {
				const api = window.__richtextDebug;
				if (api === undefined) throw new Error("creator API missing");
				const text = api.snapshot().visibleText;
				return api.applyEdit({ kind: "insert", offset: text.length, text: `C${r} ` });
			}, round);
			creatorIssueMs.push(c1.issueMs);
			expectedLength += `C${round} `.length;

			// Delete a small prefix periodically so tombstones are created and compacted across epochs!
			const c2 = await creatorPage.evaluate(async (r) => {
				const api = window.__richtextDebug;
				if (api === undefined) throw new Error("creator API missing");
				const text = api.snapshot().visibleText;
				if (text.length > 80) {
					return { ...(await api.applyEdit({ kind: "delete", start: 0, end: 3 })), lengthChange: -3 };
				}
				const added = `c${r}.`;
				const issued = await api.applyEdit({ kind: "insert", offset: text.length, text: added });
				return { ...issued, lengthChange: added.length };
			}, round);
			creatorIssueMs.push(c2.issueMs);
			expectedLength += c2.lengthChange;

			if (round < 30) {
				const m1 = await memberPage.evaluate((r) => {
					const api = window.__richtextDebug;
					if (api === undefined) throw new Error("member API missing");
					const text = api.snapshot().visibleText;
					return api.applyEdit({ kind: "insert", offset: text.length, text: `M${r} ` });
				}, round);
				memberIssueMs.push(m1.issueMs);
				expectedLength += `M${round} `.length;

				const m2 = await memberPage.evaluate(async (r) => {
					const api = window.__richtextDebug;
					if (api === undefined) throw new Error("member API missing");
					const text = api.snapshot().visibleText;
					if (r % 5 === 0 && text.length >= 6) {
						return {
							...(await api.applyEdit({ kind: "addMark", start: 0, end: 4, markType: "bold" })),
							lengthChange: 0,
						};
					}
					const added = `m${r}.`;
					const issued = await api.applyEdit({ kind: "insert", offset: text.length, text: added });
					return { ...issued, lengthChange: added.length };
				}, round);
				memberIssueMs.push(m2.issueMs);
				expectedLength += m2.lengthChange;
			}

			if (round % 8 === 7) {
				const snap = await readSnapshot(creatorPage, true);
				if (snap.canonicalStateBytes > maxCanonicalBytes) maxCanonicalBytes = snap.canonicalStateBytes;
			}
		}

		// Wait for full convergence and >= 8 auto-rollovers across both peers!
		await expect
			.poll(
				async () => {
					const [cSnap, mSnap] = await Promise.all([readSnapshot(creatorPage, true), readSnapshot(memberPage, true)]);
					return {
						creatorEpochAtLeast8: cSnap.epoch >= 8,
						memberEpochAtLeast8: mSnap.epoch >= 8,
						textNonEmpty: cSnap.visibleText.length > 0,
						textMatch: cSnap.visibleText === mSnap.visibleText,
						marksMatch: JSON.stringify(cSnap.marks) === JSON.stringify(mSnap.marks),
					};
				},
				{ timeout: 60_000 }
			)
			.toEqual({
				creatorEpochAtLeast8: true,
				memberEpochAtLeast8: true,
				textNonEmpty: true,
				textMatch: true,
				marksMatch: true,
			});

		// Final rollover to prove tombstones compact to 0 even at Epoch 8+!
		const finalRoll = await creatorPage.evaluate(() => window.__richtextDebug?.triggerRollover());
		expect(finalRoll?.tombstonesAfter).toBe(0);

		// Equal texts do not show yet that every edit arrived: one that met a closing epoch is on neither page until its
		// writer issues it again in the next epoch, and if that one closes too, in the one after the 30 s idle rollover.
		const readBoth = (): Promise<[RichTextRoomSnapshot, RichTextRoomSnapshot]> =>
			Promise.all([readSnapshot(creatorPage, true), readSnapshot(memberPage, true)]);
		await expect
			.poll(
				async () => {
					const [cSnap, mSnap] = await readBoth();
					return {
						textLength: cSnap.visibleText.length,
						textMatch: cSnap.visibleText === mSnap.visibleText,
						marksMatch: JSON.stringify(cSnap.marks) === JSON.stringify(mSnap.marks),
					};
				},
				{ timeout: 90_000 }
			)
			.toEqual({ textLength: expectedLength, textMatch: true, marksMatch: true });
		const [finalCreator, finalMember] = await readBoth();
		expect(finalCreator.epoch).toBeGreaterThanOrEqual(8);
		expect(finalCreator.tombstones).toBe(0);
		expect(finalCreator.canonicalStateBytes).toBeLessThan(16_384);

		const median = (arr: readonly number[]): number => {
			const sorted = [...arr].sort((a, b) => a - b);
			return sorted[Math.floor(sorted.length / 2)] ?? 0;
		};
		console.log(
			"[RICHTEXT-INDEFINITE-RUN-METRICS]",
			JSON.stringify({
				totalEdits: creatorIssueMs.length + memberIssueMs.length,
				creatorEdits: creatorIssueMs.length,
				memberEdits: memberIssueMs.length,
				creatorEpoch: finalCreator.epoch,
				memberEpoch: finalMember.epoch,
				creatorMedianMs: median(creatorIssueMs),
				memberMedianMs: median(memberIssueMs),
				finalCanonicalStateBytes: finalCreator.canonicalStateBytes,
				maxCanonicalBytes,
				tombstonesAfter: finalCreator.tombstones,
				creatorErrors: creatorErrors.length,
				memberErrors: memberErrors.length,
			})
		);

		expect(creatorErrors).toEqual([]);
		expect(memberErrors).toEqual([]);
	} finally {
		await Promise.allSettled([creatorContext.close(), memberContext.close()]);
	}
});

test("creator quota exhaustion pauses both editors and retries the unsaved edit without reloading", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
	try {
		const [creator, member] = await Promise.all(contexts.map((context) => context.newPage()));
		const pages = [creator, member];
		const errors: string[] = [];
		for (const page of pages) {
			await openEditorPage(page, errors);
			await waitForPeerReady(page);
		}
		const enrollment = (await readSnapshot(member)).enrollment;
		const created = await creator.evaluate((value) => window.__richtextDebug?.create(value), enrollment);
		if (created === undefined) throw new Error("missing creator snapshot");
		const joined = await member.evaluate((value) => window.__richtextDebug?.join(value), created.invite);
		for (const snap of [created, joined]) expect(snap?.storageBackend).toBe("opfs-sqlite-strict");
		const states = (): Promise<RichTextRoomSnapshot[]> => Promise.all(pages.map((page) => readSnapshot(page, true)));
		await expect
			.poll(async () => (await states()).every((s) => s.connectedRoomPeers.length > 0), { timeout: 30_000 })
			.toBe(true);
		const append = (page: Page, text: string): ReturnType<RichTextDebugApi["applyEdit"]> =>
			page.evaluate((text) => {
				const api = window.__richtextDebug;
				if (api === undefined) throw new Error("missing editor API");
				return api.applyEdit({ kind: "insert", offset: api.snapshot().visibleText.length, text });
			}, text);
		const flush = (page: Page): Promise<void> =>
			page.evaluate(() => {
				const api = window.__richtextDebug;
				if (api === undefined) throw new Error("missing editor API");
				return api.flush();
			});
		const converged = async (text: string, epoch: number): Promise<void> => {
			await expect
				.poll(
					async () =>
						(await states()).map((s) => [s.visibleText, s.epoch, s.marks.map((m) => [m.markType, m.start, m.end])]),
					{ timeout: 25_000 }
				)
				.toEqual(pages.map(() => [text, epoch, [["bold", 0, 4]]]));
		};
		await append(creator, "HEAD ");
		await creator.evaluate(() =>
			window.__richtextDebug?.applyEdit({ kind: "addMark", start: 0, end: 4, markType: "bold" })
		);
		await converged("HEAD ", 0);
		await creator.evaluate(() => window.__richtextDebug?.triggerRollover());
		await converged("HEAD ", 1);
		await append(member, "M ");
		await flush(member);
		await converged("HEAD M ", 1);
		await creator.evaluate(() => window.__richtextDebug?.triggerRollover());
		await converged("HEAD M ", 2);
		const origin = new URL(creator.url()).origin;
		const devtools = await creator.context().newCDPSession(creator);
		let expected = "HEAD M ";
		const quotaWrites = (): string[] =>
			errors.filter((msg) => msg.includes("QuotaExceededError") && msg.includes("FileSystemSyncAccessHandle"));
		// Chromium can still accept writes in pages already allocated to SQLite.
		// Require both a real OPFS write failure and a failed flush, then keep
		// the quota low until the first automatic retry has also failed.
		await devtools.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1 });
		try {
			let failedFlush: unknown;
			for (let i = 0; i < 8; i++) {
				const text = "Q" + i + " ";
				expect((await append(creator, text)).opCount).toBe(1);
				expected += text;
				try {
					await flush(creator);
				} catch (error) {
					failedFlush = error;
					break;
				}
			}
			expect(String(failedFlush)).toContain("no storage left");
			await expect.poll(() => quotaWrites().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
			await expect(creator.locator("#storageNotice")).toContainText("This device", { timeout: 10_000 });
			await expect(member.locator("#storageNotice")).toContainText("creator", { timeout: 10_000 });
			for (const page of pages)
				await expect(page.locator("#editorSurface")).toHaveAttribute("contenteditable", "false");
		} finally {
			await devtools.send("Storage.overrideQuotaForOrigin", { origin });
		}
		for (const p of pages) {
			await expect(p.locator("#storageNotice")).toBeHidden({ timeout: 20_000 });
			await expect(p.locator("#editorSurface")).toHaveAttribute("contenteditable", "true");
		}
		await flush(creator);
		await converged(expected, 2);
		for (const [p, text] of [
			[member, "member "],
			[creator, "creator "],
		] as const) {
			expect((await append(p, text)).opCount).toBe(1);
			await flush(p);
			expected += text;
			await converged(expected, 2);
		}
		await creator.evaluate(() => window.__richtextDebug?.triggerRollover());
		await converged(expected, 3);
		expect(errors.filter((message) => !quotaWrites().includes(message))).toEqual([]);
	} finally {
		await Promise.allSettled(contexts.map((context) => context.close()));
	}
});
