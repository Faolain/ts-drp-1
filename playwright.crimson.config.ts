import { defineConfig } from "@playwright/test";

import arena from "./examples/threejs-arena/playwright.config";
// Playwright trace snapshots run in the same processes as the latency probe.
// Raw per-tick measurements are saved by the test for both passes and failures.
export default defineConfig({
	...arena,
	// On a CPU-only machine keep Chromium's HUD off the SwiftShader compositing path.
	// This setting has no effect on the native game's renderer or its readbacks.
	projects:
		process.env.CRIMSON_SOFTWARE_HUD === "1"
			? arena.projects?.map((project) => ({
					...project,
					use: {
						...project.use,
						launchOptions: {
							...project.use?.launchOptions,
							args: [
								...(project.use?.launchOptions?.args ?? []).filter(
									(arg) => !arg.startsWith("--use-gl=") && !arg.startsWith("--use-angle=") && arg !== "--enable-webgl"
								),
								"--disable-gpu",
								"--disable-gpu-compositing",
							],
						},
					},
				}))
			: arena.projects,
	use: { ...arena.use, trace: "off" },
	testDir: "./tests",
	testMatch: /crimson\.pw\.ts$/u,
});
