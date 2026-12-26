import { expect, type Page, test } from "@playwright/test";

// The shipped page in Chromium, when one person's browser has no storage left and later has some again.

const ORIGIN = "http://127.0.0.1:4183";

test.beforeEach(async ({ request }) => {
	await request.post("http://127.0.0.1:4175/grid-control/registry/reset");
	await Promise.all([request.post("http://127.0.0.1:26000/start"), request.post("http://127.0.0.1:26002/start")]);
});

async function open(page: Page): Promise<void> {
	await page.goto("/");
	await page.waitForFunction(() => window.__richtextDebug !== undefined, undefined, { timeout: 30_000 });
	await expect
		.poll(() => page.evaluate(() => window.__richtextDebug?.telemetry().dialable), { timeout: 30_000 })
		.toBe(true);
}
const text = (page: Page): Promise<string> =>
	page.evaluate(async () => (await window.__richtextDebug?.refresh())?.visibleText ?? "");
const epoch = (page: Page): Promise<number> =>
	page.evaluate(async () => (await window.__richtextDebug?.refresh())?.epoch ?? -1);
const type = async (page: Page, typed: string): Promise<void> => {
	await page.getByTestId("editor-surface").click();
	await page.keyboard.press("End");
	await page.keyboard.type(typed);
};

for (const victim of ["creator", "member"] as const)
	test(`the ${victim}'s browser has no storage left: it says so, keeps what is typed, and goes on by itself`, async ({
		browser,
	}) => {
		test.setTimeout(300_000);
		const contexts = { creator: await browser.newContext(), member: await browser.newContext() };
		const pages = { creator: await contexts.creator.newPage(), member: await contexts.member.newPage() };
		await open(pages.creator);
		await open(pages.member);
		const enrollment = await pages.member.evaluate(() => window.__richtextDebug?.snapshot().enrollment);
		const invite = await pages.creator.evaluate(
			async (member) => (member === undefined ? "" : ((await window.__richtextDebug?.create(member))?.invite ?? "")),
			enrollment
		);
		await pages.member.evaluate((joined) => window.__richtextDebug?.join(joined), invite);
		await type(pages.creator, "before ");
		await expect.poll(() => text(pages.member), { timeout: 60_000 }).toBe("before ");

		const page = pages[victim];
		const other = pages[victim === "creator" ? "member" : "creator"];
		const devtools = await contexts[victim].newCDPSession(page);
		await devtools.send("Storage.overrideQuotaForOrigin", { origin: ORIGIN, quotaSize: 1 });
		const notice = page.getByTestId("storage-notice");
		const typed: string[] = [];
		// Chromium measures again only now and then: what is typed before that is still saved.
		await expect(async () => {
			typed.push(`[${typed.length}]`);
			await type(page, typed.at(-1) ?? "");
			await expect(notice).toContainText("This device cannot save right now", { timeout: 1_000 });
		}).toPass({ timeout: 120_000 });
		typed.push("[typed while full]");
		await type(page, "[typed while full]");
		await expect(page.getByTestId("editor-surface")).toContainText("[typed while full]");
		if (victim === "creator")
			await expect(other.getByTestId("storage-notice")).toContainText("The room's host cannot save right now", {
				timeout: 60_000,
			});

		await devtools.send("Storage.overrideQuotaForOrigin", { origin: ORIGIN });
		for (const each of [page, other])
			await expect(each.getByTestId("storage-notice")).toHaveText("", { timeout: 60_000 });
		for (const each of [page, other])
			await expect.poll(() => text(each), { timeout: 60_000 }).toBe(`before ${typed.join("")}`);

		// Both still write, and the room still closes its epoch.
		await type(other, "[other]");
		await expect.poll(() => text(page), { timeout: 60_000 }).toContain("[other]");
		const before = await epoch(pages.member);
		await pages.creator.getByTestId("btn-compact-epoch").click();
		await expect.poll(() => epoch(pages.member), { timeout: 60_000 }).toBeGreaterThan(before);
		await type(page, "[after]");
		for (const each of [page, other]) await expect.poll(() => text(each), { timeout: 60_000 }).toContain("[after]");
		await Promise.all(Object.values(contexts).map((context) => context.close()));
	});
