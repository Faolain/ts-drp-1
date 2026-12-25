import { type BrowserContext, expect, type Page, test } from "@playwright/test";

import { installGridRoomHeadAuthority } from "../../../tests/fixtures/phase-3a1b/grid-room-head-authority";

// The shipped Chat pages in Chromium, each room in its worker, when the creator's archive reaches its budget and
// when the creator's browser has no storage left. The page's own code runs, except that a smaller budget is served
// to the first case: the shipped one takes tens of thousands of checkpoints to fill.

const ORIGIN = "http://127.0.0.1:4181";
const HEAD_FACTORY = "__TS_DRP_CHAT_ROOM_HEAD_AUTHORITY_FOR_OPEN__";
/** Messages of this length soon use up a checkpoint's allowance; sending on closes one epoch after another. */
const LONG = ".".repeat(450);

test.beforeEach(async ({ request }) => {
	expect((await request.post("http://127.0.0.1:4175/grid-control/registry/reset")).ok()).toBe(true);
});

async function openPage(context: BrowserContext): Promise<Page> {
	const page = await context.newPage();
	page.on("console", (message) => {
		if (/error|warn/u.test(message.type())) console.log(`${message.type()}: ${message.text().slice(0, 500)}`);
	});
	await page.goto(ORIGIN);
	await expect(page.locator("#createRoom")).toBeEnabled({ timeout: 60_000 });
	return page;
}
async function create(page: Page): Promise<string> {
	await page.locator("#createRoom").click();
	await expect(page.locator("#chatInvite")).not.toHaveValue("", { timeout: 60_000 });
	return page.locator("#chatInvite").inputValue();
}
async function send(page: Page, text: string): Promise<void> {
	await page.locator("#messageInput").fill(text);
	await page.locator("#sendMessage").click();
	await expect(page.locator("#messageInput")).toHaveValue("", { timeout: 60_000 });
}
/** Clicks "Load older" until the page says that nothing older is kept, and counts the verified pages. */
async function walkBack(page: Page, most: number): Promise<number> {
	const label = page.locator("#archiveStatus");
	const end = "Older messages are no longer kept: the room keeps its newest history only.";
	let pages = 0;
	for (; pages < most; pages++) {
		const before = await label.textContent();
		await page.locator("#older").click();
		await expect(label).not.toHaveText(before ?? "", { timeout: 60_000 });
		await expect(label).toHaveText(/^Merkle verified · page \d+$|no longer kept/u, { timeout: 60_000 });
		if ((await label.textContent()) === end) return pages;
	}
	return pages;
}
const epochOf = async (page: Page): Promise<number> =>
	Number(/\d+/u.exec((await page.locator("#epoch").textContent()) ?? "")?.[0] ?? -1);

test("a room far past its archive's budget goes on, and Load older ends at the oldest kept page", async ({
	browser,
}) => {
	test.setTimeout(900_000);
	const context = await browser.newContext();
	await installGridRoomHeadAuthority([context], HEAD_FACTORY);
	let served = 0;
	await context.route("**/src/archive-history.ts*", async (route) => {
		const response = await route.fetch();
		const small = (await response.text())
			.replace(/maxArtifactBytes: 1048576/u, "maxArtifactBytes: 8192")
			.replace(/maxAppendEncodedBytes: 16777216/u, "maxAppendEncodedBytes: 8192")
			.replace(/CHAT_ARCHIVE_DEFAULT_BUDGET_BYTES = 134_?217_?728/u, "CHAT_ARCHIVE_DEFAULT_BUDGET_BYTES = 57344");
		if (small.includes("= 57344") && small.includes("maxAppendEncodedBytes: 8192")) served++;
		await route.fulfill({ response, body: small });
	});
	const page = await openPage(context);
	const invite = await create(page);
	expect(served, "the page runs with the small budget").toBeGreaterThan(0);
	const EPOCHS = 30;
	let sent = 0;
	for (; (await epochOf(page)) < EPOCHS; sent++) await send(page, `message ${sent} ${LONG}`);
	await expect(page.locator("#storageNotice")).toHaveText("");
	const kept = await walkBack(page, EPOCHS);
	// Someone who joins only now reads the same pages from the creator, and is told the same about the older ones.
	const late = await browser.newContext();
	await installGridRoomHeadAuthority([late], HEAD_FACTORY, "create");
	const member = await openPage(late);
	await member.locator("#roomInput").fill(invite);
	await member.locator("#joinRoom").click();
	await expect.poll(() => epochOf(member), { timeout: 120_000 }).toBeGreaterThanOrEqual(EPOCHS);
	const read = await walkBack(member, EPOCHS);
	console.log(`CHAT_ROLLING_ARCHIVE_CHROMIUM ${JSON.stringify({ epochs: EPOCHS, sent, kept, read })}`);
	expect(kept).toBeGreaterThan(2);
	expect(kept).toBeLessThan(EPOCHS - 5);
	expect(read).toBeGreaterThan(2);
	// The room closed another epoch or two by itself meanwhile.
	expect(read).toBeLessThanOrEqual(kept + 3);
	await Promise.all([context.close(), late.close()]);
});

test("a creator whose browser is out of storage says so, a member sends on, and all goes on once there is room", async ({
	browser,
}) => {
	test.setTimeout(600_000);
	const contexts = [await browser.newContext(), await browser.newContext()];
	const [creatorContext, memberContext] = contexts as [BrowserContext, BrowserContext];
	await installGridRoomHeadAuthority([creatorContext], HEAD_FACTORY);
	await installGridRoomHeadAuthority([memberContext], HEAD_FACTORY, "create-then-reopen");
	const [creator, member] = await Promise.all([openPage(creatorContext), openPage(memberContext)]);
	const invite = await create(creator);
	await member.locator("#roomInput").fill(invite);
	await member.locator("#joinRoom").click();
	await expect(member.locator("#chatId")).toHaveAttribute("data-full-id", /.+/u, { timeout: 60_000 });
	await creator.locator("#memberInput").fill((await member.locator("#authorId").getAttribute("data-author")) ?? "");
	await creator.locator("#grantWriter").click();
	await expect(creator.locator("#memberInput")).toHaveValue("", { timeout: 60_000 });
	// A new Writer sends once its share is in force and it has followed the room through a checkpoint.
	const memberInput = member.locator("#messageInput");
	for (let sent = 0, tried = 3; tried === 3 || (await memberInput.inputValue()) !== ""; sent++) {
		await send(creator, `before ${sent} ${LONG}`);
		const epoch = await epochOf(member);
		if (epoch <= tried) continue;
		tried = epoch;
		await memberInput.fill("before, from the member");
		await member.locator("#sendMessage").click();
		await expect(member.locator("#chatStatus")).toHaveText(/accepted locally|Your text is kept/u, { timeout: 60_000 });
	}
	await expect(creator.locator("#chat")).toContainText("before, from the member", { timeout: 60_000 });
	await expect.poll(() => epochOf(member), { timeout: 60_000 }).toBe(await epochOf(creator));

	const devtools = await creatorContext.newCDPSession(creator);
	await devtools.send("Storage.overrideQuotaForOrigin", { origin: ORIGIN, quotaSize: 1 });
	// Chromium measures again only now and then: the first messages after that may still be saved.
	const status = creator.locator("#chatStatus");
	const input = creator.locator("#messageInput");
	let refused = "";
	await expect(async () => {
		refused = `typed while full ${Date.now()}`;
		await input.fill(refused);
		await creator.locator("#sendMessage").click();
		await expect(status).toContainText("this device has no storage left", { timeout: 2_000 });
	}).toPass({ timeout: 120_000 });
	await expect(input).toHaveValue(refused);
	await expect(creator.locator("#storageNotice")).toContainText("This device has no storage left");
	await expect(member.locator("#storageNotice")).toContainText("The room's creator has no storage left", {
		timeout: 60_000,
	});
	// The member's page takes its messages meanwhile, and keeps them over a reload.
	const meanwhile = ["sent while the creator is full 1", "sent while the creator is full 2"];
	for (const text of meanwhile) await send(member, text);
	await expect(member.locator("#chatStatus")).toContainText("Message accepted locally");
	await member.reload();
	await expect(member.locator("#createRoom")).toBeEnabled({ timeout: 60_000 });
	await member.locator("#roomInput").fill(invite);
	await member.locator("#joinRoom").click();
	await expect(member.locator("#storageNotice")).toContainText("The room's creator has no storage left", {
		timeout: 60_000,
	});
	await expect(member.locator("#sendMessage")).toBeEnabled({ timeout: 60_000 });
	meanwhile.push("sent while the creator is full 3");
	await send(member, meanwhile[2] as string);
	for (const text of meanwhile) await expect(creator.locator("#chat").getByText(text)).toHaveCount(0);

	await devtools.send("Storage.overrideQuotaForOrigin", { origin: ORIGIN });
	await expect(creator.locator("#storageNotice")).toHaveText("", { timeout: 60_000 });
	await expect(member.locator("#storageNotice")).toHaveText("", { timeout: 60_000 });
	await expect(creator.locator("#sendMessage")).toBeEnabled({ timeout: 60_000 });
	await creator.locator("#sendMessage").click();
	await expect(creator.locator("#messageInput")).toHaveValue("", { timeout: 60_000 });
	await expect(member.locator("#chat")).toContainText(refused, { timeout: 60_000 });
	for (const page of [creator, member])
		for (const text of meanwhile)
			await expect(page.locator("#chat").getByText(text)).toHaveCount(1, { timeout: 60_000 });
	await Promise.all(contexts.map((context) => context.close()));
});
