import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const build = existsSync(resolve(__dirname, "dist/guild-trade.html")) ? "" : "pnpm run build && ";

export default defineConfig({
	testDir: "./e2e",
	testMatch: /track-s-guild-trade\.pw\.ts$/u,
	reporter: "line",
	workers: 1,
	retries: 0,
	forbidOnly: true,
	timeout: 120_000,
	expect: { timeout: 20_000 },
	use: { browserName: "chromium", trace: "retain-on-failure" },
	webServer: {
		command: build + "pnpm exec vite preview --host 127.0.0.1 --port 0",
		wait: { stdout: /127\.0\.0\.1:(?<grid_port>\d+)/u },
		timeout: 480_000,
	},
});
