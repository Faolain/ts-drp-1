import { expect, test } from "@playwright/test";
import { resolve } from "node:path";

import { startPhase4cBrowserServer } from "./phase-4c-browser-server.js";

test("native eviction revokes the enrolled Ed25519 voter", async ({ page }) => {
	const server = await startPhase4cBrowserServer({
		entryPoint: resolve(import.meta.dirname, "assets/eviction-entry.ts"),
	});
	try {
		await page.goto(server.origin);
		expect(await page.evaluate(() => window.evictionScenario())).toEqual({
			refused: true,
			authorized: false,
			signed: false,
		});
	} finally {
		await server.close();
	}
});
