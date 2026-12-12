import { defineConfig } from "@playwright/test";

export default defineConfig({
	forbidOnly: true,
	fullyParallel: false,
	globalTimeout: 300_000,
	projects: [
		{ name: "chromium", use: { browserName: "chromium" } },
		{ name: "firefox", use: { browserName: "firefox" } },
	],
	retries: 0,
	testDir: "./tests",
	testMatch: "opfs-sahpool-real-browser.pw.ts",
	timeout: 90_000,
	use: { headless: true },
	workers: 1,
});
