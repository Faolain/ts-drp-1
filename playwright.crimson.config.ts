import { defineConfig } from "@playwright/test";

import arena from "./examples/threejs-arena/playwright.config";
// Playwright trace snapshots run in the same processes as the latency probe.
// Raw per-tick measurements are saved by the test for both passes and failures.
export default defineConfig({
	...arena,
	use: { ...arena.use, trace: "off" },
	testDir: "./tests",
	testMatch: /crimson\.pw\.ts$/u,
});
