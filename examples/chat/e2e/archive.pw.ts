import { expect, test } from "@playwright/test";

import { installGridRoomHeadAuthority } from "../../../tests/fixtures/phase-3a1b/grid-room-head-authority";

test("verified scrollback and local cryptographic erasure preserve later encrypted epochs", async ({
	page,
	request,
}) => {
	expect((await request.post("http://127.0.0.1:4175/grid-control/registry/reset")).ok()).toBe(true);
	await installGridRoomHeadAuthority([page.context()], "__TS_DRP_CHAT_ROOM_HEAD_AUTHORITY_FOR_OPEN__");
	page.on("console", (m) => {
		if (/error|warn/u.test(m.type())) console.log(m.text().slice(0, 400));
	});
	await page.goto("http://127.0.0.1:4181/");
	await page.locator("#createRoom").click();
	await page.locator("summary", { hasText: "Privacy" }).click();
	await expect(page.locator("#privacy")).toContainText(
		"Peers who already downloaded plaintext or keys may still hold local copies"
	);
	await page.locator("#encrypt").check();
	const file = { name: "proof.txt", mimeType: "text/plain", buffer: Buffer.from("chat attachment") };
	await page.locator("#attachment").setInputFiles(file);
	for (const [epoch, text] of ["first confidential", "second confidential"].entries()) {
		await page.locator("#messageInput").fill(text + ".".repeat(epoch === 0 ? 450 : 810));
		await page.locator("#sendMessage").click();
		await expect(page.locator("#chat")).toContainText(text);
		await expect(page.locator("#epoch")).toHaveText("Epoch " + (epoch + 1));
	}
	await page.locator("#rotate").click();
	await expect(page.locator("#privacyStatus")).toContainText("KEK rotated");
	for (const epoch of [1, 0]) {
		await page.locator("#older").click();
		await expect(page.locator("#archiveStatus")).toHaveText("Merkle verified · page " + epoch);
		await expect(page.locator("#chat")).toContainText("Merkle verified · epoch " + epoch);
	}
	// An adopted checkpoint changes the verification status even before the next archive request.
	await page.locator("#messageInput").fill("third confidential" + ".".repeat(810));
	await page.locator("#sendMessage").click();
	await expect(page.locator("#epoch")).toHaveText("Epoch 3");
	const first = page.locator(".message", { hasText: "first confidential" }).locator("small");
	await expect(first).toHaveText("Verified at an earlier checkpoint · epoch 0");
	await page.locator("#older").click();
	await expect(first).toHaveText("✓ Merkle verified · epoch 0");
	await expect(page.locator("#chat")).toContainText("Merkle verified · epoch 2");
	await page.locator('#chat input[type="file"]').setInputFiles(file);
	await expect(page.locator("#privacyStatus")).toHaveText("Attachment verified");
	page.once("dialog", (dialog) => dialog.accept());
	await page.locator("#erase").click();
	await expect(page.locator("#chat")).toContainText("Erased · epoch 0");
	await expect(page.locator("#chat")).not.toContainText("first confidential");
	await expect(page.locator("#chat")).toContainText("second confidential");
	await page.locator(".message", { hasText: "second confidential" }).getByText("Hide locally").click();
	await expect(page.locator("#chat")).not.toContainText("second confidential");
});
