import { defineConfig } from "@playwright/test";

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
		env: { GRID_TRACK_S_ONLY: "1" },
		command: "pnpm run build && pnpm exec vite preview --host 127.0.0.1 --port 0",
		wait: { stdout: /127\.0\.0\.1:(?<grid_port>\d+)/u },
		timeout: 480_000,
	},
});
