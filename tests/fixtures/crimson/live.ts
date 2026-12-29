import type { Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

/**
 * Run one independent Crimson session per browser. Requests are serialized
 * by the page so a response includes every preceding tick, even during catch-up.
 * @param page - Browser peer owning this simulation.
 * @param remoteSeat - Seat receiving controls from the other browser.
 * @param log - Per-seat evidence from the optional graphical simulator.
 * @returns Cleanup for this peer's simulator.
 */
export async function simulation(page: Page, remoteSeat: number, log: string): Promise<() => void> {
	const cwd = process.env.CRIMSON_ROOT;
	if (!cwd) throw new Error("Missing CRIMSON_ROOT");
	const graphical = process.env.CRIMSON_GRAPHICS === "1";
	const script = graphical ? "graphics/runner.py" : "replay.py";
	const remote = remoteSeat === 0 && process.env.CRIMSON_REMOTE_SIMULATOR;
	const child = spawn(
		remote || resolve(cwd, ".venv/bin/python"),
		remote ? [] : [resolve(import.meta.dirname, script), "live"],
		{
			cwd,
			env: { ...process.env, CRIMSON_SEAT: String(1 - remoteSeat), CRIMSON_GRAPHICS_LOG: log },
			stdio: ["pipe", "pipe", "inherit"],
		}
	);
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
		const endpoint = await read();
		if (!endpoint.startsWith("ws://127.0.0.1:")) throw new Error("Could not initialize Crimson");
		await page.exposeFunction("crimsonGesture", async (control: string, x: number, y: number): Promise<unknown> => {
			child.stdin.write(JSON.stringify({ control, x, y, seat: remoteSeat }) + "\n");
			return JSON.parse(await read()) as unknown;
		});
		await page.addInitScript((url) => {
			// Keep the Playwright control channel off the per-tick path. One
			// outstanding batch preserves lockstep and bounds request memory.
			if (window !== window.top || location.origin !== "http://127.0.0.1:4182") return;
			let socket: WebSocket | undefined;
			window.advanceCrimson = (first, bytes): Promise<{ count: number; hp: number[] }> =>
				new Promise((resolve, reject) => {
					const peer = (socket ??= new WebSocket(url));
					const send = (): void => peer.send(JSON.stringify({ first, bytes }));
					peer.onmessage = (event: MessageEvent<string>): void => {
						try {
							resolve(JSON.parse(event.data) as { count: number; hp: number[] });
						} catch (error) {
							reject(error);
						}
					};
					peer.onclose = (): void => reject(new Error("Crimson stopped at tick " + first));
					if (peer.readyState === WebSocket.CONNECTING) peer.onopen = send;
					else if (peer.readyState === WebSocket.OPEN) send();
					else reject(new Error("Crimson unavailable at tick " + first));
				});
		}, endpoint);
		return close;
	} catch (error) {
		close();
		throw error;
	}
}
