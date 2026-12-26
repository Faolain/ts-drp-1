import { expect, type Locator, type Page, test } from "@playwright/test";

import { installGridRoomHeadAuthority } from "./fixtures/phase-3a1b/grid-room-head-authority";

const url = "http://127.0.0.1:4181/?chess";
const factory = "__TS_DRP_CHAT_ROOM_HEAD_AUTHORITY_FOR_OPEN__";
async function join(page: Page, invite: string): Promise<void> {
	await page.locator("#joinCode").fill(invite);
	await page.locator("#join").click();
	await expect(page.locator("#table")).toBeVisible();
}
test("two players join, play, resume after a worker crash and see the same mate", async ({ browser }) => {
	const white = await browser.newPage();
	const black = await browser.newPage({ viewport: { width: 390, height: 844 } });
	const pages = [white, black];
	const errors: string[] = [];
	try {
		for (const page of pages) {
			page.on("pageerror", (error) => errors.push(error.message));
			page.on("console", (message) => {
				if (message.type() === "error") console.log(message.text().slice(0, 300));
			});
			if (process.env.CHESS_EXTERNAL_HEAD === "1")
				await installGridRoomHeadAuthority([page.context()], factory, "create-then-reopen");
		}
		await Promise.all(pages.map((page) => page.goto(url)));
		if (process.env.CHESS_MANUAL === "1") {
			test.setTimeout(0);
			await white.pause();
			return;
		}
		await white.locator("#create").click();
		await expect(white.locator("#invite")).not.toHaveValue("");
		const invite = await white.locator("#invite").inputValue();
		await join(black, invite);
		await expect(black.locator("#board button:enabled")).toHaveCount(0);
		const id = await black.locator("#player").inputValue();
		await white.locator("#opponent").fill(id);
		const start = Date.now();
		await white.locator("#grant").click();
		const line = [
			["e2", "e4", "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"],
			["e7", "e5", "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2"],
			["d1", "h5", "rnbqkbnr/pppp1ppp/8/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2"],
			["b8", "c6", "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3"],
			["f1", "c4", "r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3"],
			["g8", "f6", "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4"],
			["h5", "f7", "r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4"],
		] as const;
		for (const [index, [from, to, fen]] of line.entries()) {
			const mover = index % 2 ? black : white;
			const square = (name: string): Locator => mover.locator('[data-square="' + name + '"]');
			await expect(square(from)).toBeEnabled({ timeout: 90_000 });
			if (index === 1) {
				console.log("Black ready after grant (ms)", Date.now() - start);
				expect(Date.now() - start, "two 15s idle periods must not gate the first reply").toBeLessThan(30000);
			}
			await square(from).click();
			if (index === 0) await expect(square("e5")).toBeDisabled();
			const at = Date.now();
			await square(to).click();
			if (index === 4) {
				await expect(white.locator("#fen")).toHaveText(fen);
				await black.reload();
				await expect(black.locator("#joinCode")).toHaveValue(invite);
				await black.locator("#join").click();
				await expect(black.locator("#player")).toHaveValue(id);
			}
			await Promise.all(
				pages.map(async (page) => {
					await expect(page.locator("#fen")).toHaveText(fen);
					await expect(page.locator('[data-square="' + from + '"]')).toHaveText("");
					await expect(page.locator('[data-square="' + to + '"]')).not.toHaveText("");
				})
			);
			console.log(from + to, "both visible (ms)", Date.now() - at);
			if (index === 3) {
				await black.evaluate(() => window.__TS_DRP_CHAT_ROOM_WORKER__?.terminate());
				await expect(black.locator("#chatStatus")).toContainText("stopped");
			}
		}
		for (const page of pages) {
			await expect(page.locator("#turn")).toHaveText("White wins");
			await expect(page.locator("#board button:enabled")).toHaveCount(0);
			await expect(page.locator("#moves")).toHaveText("1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7#");
		}
		expect(errors).toEqual([]);
	} finally {
		for (const page of pages) {
			if (test.info().status !== "passed") console.log((await page.locator("body").innerText()).slice(-500));
			await page.close();
		}
	}
});
