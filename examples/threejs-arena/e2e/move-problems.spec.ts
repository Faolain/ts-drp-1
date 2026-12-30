import { type BrowserContext, expect, type Page, test } from "@playwright/test";

import { connectCreatorAndMember, openArenaPage, readSnapshot } from "./arena-peers";

// A placement returns before it is saved, and before the host accepts it. When it is lost after that, or waits long,
// the player must see it, in both modes. Each test counts the injected refusals, so that a refusal which hits nothing fails the test.

test.use({ actionTimeout: 10_000 });

interface Faults {
	refused: number;
	failHandBack?: boolean;
}

/**
 * Lets a test make the real room refuse one given-back placement for good. The rest is the shipped code: rollover
 * policy, Arena room, worker boundary and page.
 * @param context - The browser context, which also serves the worker's modules.
 */
async function serveRefusableRoom(context: BrowserContext): Promise<void> {
	await context.route(/\/v3-room\/src\/rollover\.ts/u, async (route) => {
		const response = await route.fetch();
		const source = await response.text();
		const body = source.replace(
			"room = selected;",
			`{
				const faults = (globalThis.__arenaFaults ??= { refused: 0 });
				const handBack = { sourceSequence: 1, intent: 0 };
				room = Object.create(selected, {
					settlementStatus: { value: () => {
						const status = selected.settlementStatus?.();
						if (!faults.failHandBack || status === undefined) return status;
						const operation = { action: "placeBlock", id: "cell:5:6", kind: "cyan:1", x: 5, y: 6 };
						return { ...status, undelivered: [{ handBack, operations: [operation] }] };
					} },
					issue: { value: (operation, options) => {
						if (options?.handBack !== handBack) return selected.issue(operation, options);
						faults.refused += 1;
						return Promise.reject(Object.assign(new TypeError("v3 room issue failed: application-state-limit: full"), {
							name: "V3RoomHandBackRefused", handBack, reason: "application-state-limit",
						}));
					} },
					declineHandBack: { value: () => { faults.failHandBack = false; return Promise.resolve(); } },
				});
			}`
		);
		if (body === source) throw new Error("the rollover policy no longer binds its room here");
		await route.fulfill({ response, body });
	});
}

/**
 * Refuses every write of the room's database from now on, in the page or in its room worker.
 * @param name - The name of the refusal's error.
 */
function refuseWrites(name: string): void {
	const faults: Faults = { refused: 0 };
	Reflect.set(globalThis, "__arenaFaults", faults);
	const refuse = (): never => {
		faults.refused += 1;
		throw new DOMException("the test refuses this write", name);
	};
	const handle = Reflect.get(globalThis, "FileSystemSyncAccessHandle") as { prototype: { write: unknown } } | undefined;
	if (handle !== undefined) handle.prototype.write = refuse;
	const { transaction } = IDBDatabase.prototype;
	IDBDatabase.prototype.transaction = function (names, mode, options): IDBTransaction {
		return mode === "readwrite" ? refuse() : transaction.call(this, names, mode, options);
	};
}

type RoomHost = Pick<Page, "evaluate">;
const roomHost = (page: Page, mode: string): RoomHost => {
	if (mode === "main-thread") return page;
	const worker = page.workers().find((candidate) => candidate.url().includes("arena-worker"));
	if (worker === undefined) throw new Error("the Arena has no room worker");
	return worker as unknown as RoomHost;
};
const refusals = (host: RoomHost): Promise<number> =>
	host.evaluate(() => (Reflect.get(globalThis, "__arenaFaults") as Faults | undefined)?.refused ?? 0);

for (const mode of ["worker", "main-thread"]) {
	const path = mode === "worker" ? "/" : "/?mainThread";

	test(`shows the placements that this device could not save (${mode})`, async ({ page }) => {
		await openArenaPage(page, [], path, 90_000);
		await page.locator("#createArenaBtn").click();
		await expect.poll(async () => (await readSnapshot(page)).ready, { timeout: 60_000 }).toBe(true);
		// Join collapses the panel with the status line; a notice in there would not be seen.
		await page.evaluate(() => document.getElementById("lobbyPanel")?.classList.add("collapsed"));
		await page.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 3, z: 4, style: "cyan", height: 1 }));
		// It is saved at the latest one second later, so the refusals below hit the next placement only.
		await page.waitForTimeout(2_000);
		await expect(page.locator("#moveNotice")).toBeHidden();
		const host = roomHost(page, mode);
		await host.evaluate(refuseWrites, "UnknownError");

		const placed = await page.evaluate(async () => {
			const started = performance.now();
			const place = async (z: number): Promise<string> => {
				try {
					await window.__TS_DRP_ARENA__?.placeCell({ x: 5, z, style: "cyan", height: 1 });
					return "placed";
				} catch (error) {
					return String(error);
				}
			};
			return { first: await place(6), ms: performance.now() - started };
		});
		const notice = page.locator("#moveNotice");
		await expect(notice).toBeVisible({ timeout: 5_000 });
		await page.screenshot({ path: test.info().outputPath(`unsaved-${mode}.png`) });
		console.log(mode, JSON.stringify({ placed, refused: await refusals(host), notice: await notice.textContent() }));
		expect(placed.first).toBe("placed");
		await expect(notice).toContainText("could not save");
		await expect(notice).toContainText("block at (5, 6)");
		await expect(notice.getByRole("button")).toBeHidden();
		expect(await refusals(host)).toBeGreaterThan(0);

		// The next placement is refused at once; it does not stay pending.
		const next = await page.evaluate(() =>
			Promise.race([
				window.__TS_DRP_ARENA__?.placeCell({ x: 7, z: 6, style: "cyan", height: 1 }).then(
					() => "placed",
					(error: unknown) => `refused: ${String(error)}`
				),
				new Promise((resolve) => setTimeout(resolve, 5_000, "pending")),
			])
		);
		expect(next).toMatch(/^refused: .*halted/u);

		// A placement by key fails in the page itself, whose status line is inside the collapsed panel.
		await expect(page.locator("#statusToast")).toBeHidden();
		await page.keyboard.press("b");
		await expect(page.locator("#statusToast")).toBeVisible();
		await expect(page.locator("#statusToast")).toContainText("Block placement failed");
	});

	test(`shows a placement that waits for a rollover this device cannot save (${mode})`, async ({ page }) => {
		await openArenaPage(page, [], path, 90_000);
		await page.locator("#createArenaBtn").click();
		await expect.poll(async () => (await readSnapshot(page)).ready, { timeout: 60_000 }).toBe(true);
		const host = roomHost(page, mode);
		// Only the room head's own database refuses: the creator can save placements, but cannot end the epoch.
		await host.evaluate(() => {
			const faults: Faults = { refused: 0 };
			Reflect.set(globalThis, "__arenaFaults", faults);
			const { transaction } = IDBDatabase.prototype;
			IDBDatabase.prototype.transaction = function (names, transactionMode, options): IDBTransaction {
				if (transactionMode === "readwrite" && this.name.includes("-head--")) {
					faults.refused += 1;
					throw new DOMException("the test refuses this write", "UnknownError");
				}
				return transaction.call(this, names, transactionMode, options);
			};
		});
		await page.evaluate(() => {
			// Placements fill the epoch's budget; the one that meets the failing rollover waits.
			void (async (): Promise<void> => {
				for (let ordinal = 0; ordinal < 60; ordinal += 1)
					await window.__TS_DRP_ARENA__?.placeCell({
						x: ordinal % 16,
						z: Math.floor(ordinal / 16),
						style: "cyan",
						height: 1,
					});
			})().catch(() => undefined);
		});
		const notice = page.locator("#moveNotice");
		await expect(notice).toContainText(/Still waiting for the room to confirm: block at \(\d+, \d+\)\./u, {
			timeout: 30_000,
		});
		expect(await refusals(host)).toBeGreaterThan(0);
	});

	test(`shows a given-back placement that the room refuses for good (${mode})`, async ({ browser }) => {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		try {
			await serveRefusableRoom(context);
			const [creator, member] = [await context.newPage(), await context.newPage()];
			await Promise.all([openArenaPage(creator, [], path, 90_000), openArenaPage(member, [], path, 90_000)]);
			await connectCreatorAndMember(creator, member);
			await member.evaluate(() => document.getElementById("lobbyPanel")?.classList.add("collapsed"));
			const host = roomHost(member, mode);
			await host.evaluate(() => {
				(Reflect.get(globalThis, "__arenaFaults") as Faults).failHandBack = true;
			});
			const notice = member.locator("#moveNotice");
			await expect(notice).toBeVisible({ timeout: 15_000 });
			await expect(notice).toContainText("Refused, because this room is full: block at (5, 6).");
			expect(await refusals(host)).toBe(1);
			await expect(creator.locator("#moveNotice")).toBeHidden();
			await member.screenshot({ path: test.info().outputPath(`refused-${mode}.png`) });
			await notice.getByRole("button", { name: "Dismiss" }).click();
			await expect(notice).toBeHidden();
			await member.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 2, z: 2, style: "cyan", height: 1 }));
			await expect(notice).toBeHidden();
		} finally {
			await context.close();
		}
	});
}

test("shows a full device while the room retries the save by itself (worker)", async ({ page }) => {
	await openArenaPage(page, [], "/", 90_000);
	await page.locator("#createArenaBtn").click();
	await expect.poll(async () => (await readSnapshot(page)).ready, { timeout: 60_000 }).toBe(true);
	await page.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 3, z: 4, style: "cyan", height: 1 }));
	await page.waitForTimeout(2_000);
	const host = roomHost(page, "worker");
	await host.evaluate(() => {
		const { prototype } = Reflect.get(globalThis, "FileSystemSyncAccessHandle") as { prototype: { write: unknown } };
		Reflect.set(globalThis, "__arenaWrite", prototype.write);
	});
	await host.evaluate(refuseWrites, "QuotaExceededError");
	await page.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 5, z: 6, style: "cyan", height: 1 }));
	await expect(page.locator("#storageNotice")).toBeVisible({ timeout: 5_000 });
	await expect(page.locator("#moveNotice")).toBeHidden();
	expect(await refusals(host)).toBeGreaterThan(0);

	await host.evaluate(() => {
		const { prototype } = Reflect.get(globalThis, "FileSystemSyncAccessHandle") as { prototype: { write: unknown } };
		prototype.write = Reflect.get(globalThis, "__arenaWrite");
	});
	await expect(page.locator("#storageNotice")).toBeHidden({ timeout: 30_000 });
	await expect(page.locator("#moveNotice")).toBeHidden();
	await page.evaluate(() => window.__TS_DRP_ARENA__?.placeCell({ x: 7, z: 6, style: "cyan", height: 1 }));
});
