import type { Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

/**
 * Run one independent headless Crimson session per browser. Requests are serialized
 * by the page so a response includes every preceding tick, even during catch-up.
 * @param page - Browser peer owning this simulation.
 * @param remoteSeat - Seat receiving controls from the other browser.
 * @returns Cleanup for this peer's simulator.
 */
export async function simulation(page: Page, remoteSeat: number): Promise<() => void> {
	const cwd = process.env.CRIMSON_ROOT;
	if (!cwd) throw new Error("Missing CRIMSON_ROOT");
	const child = spawn(resolve(cwd, ".venv/bin/python"), [resolve(import.meta.dirname, "replay.py"), "live"], {
		cwd,
		stdio: ["pipe", "pipe", "inherit"],
	});
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let fault: Error | undefined;
	child.on("error", (error) => {
		fault = error;
		child.stdout.destroy();
	});
	child.stdin.on("error", (error) => {
		fault = error;
	});
	const read = async (): Promise<string> => {
		const line = await lines.next();
		if (fault) throw fault;
		if (line.done) throw new Error("Crimson stopped before a verified state was available");
		return line.value;
	};
	const close = (): void => {
		child.stdin.end();
		child.kill();
	};
	try {
		if ((await read()) !== "ready") throw new Error("Could not initialize Crimson");
		await page.exposeFunction("crimsonGesture", async (control: string, x: number, y: number): Promise<unknown> => {
			child.stdin.write(JSON.stringify({ control, x, y, seat: remoteSeat }) + "\n");
			return JSON.parse(await read()) as unknown;
		});
		await page.exposeFunction("advanceCrimson", async (first: number, bytes: number[]): Promise<unknown> => {
			child.stdin.write(JSON.stringify({ first, bytes }) + "\n");
			return JSON.parse(await read()) as unknown;
		});
		return close;
	} catch (error) {
		close();
		throw error;
	}
}
