import type { Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

/**
 * Run one independent Crimson session per browser. Responses acknowledge
 * the continuous prefix actually processed by the simulator.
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
			// Open during setup. Controls still traverse the room before they enter this local socket.
			if (window !== window.top || location.origin !== "http://127.0.0.1:4182") return;
			window.connectCrimson = (ack, fail) => {
				const peer = new WebSocket(url);
				const waiting: string[] = [];
				peer.onopen = (): void => {
					for (const message of waiting) peer.send(message);
					waiting.length = 0;
				};
				peer.onmessage = (event: MessageEvent<string>): void => {
					try {
						const { count, hp } = JSON.parse(event.data) as { count: number; hp: number[] };
						ack(count, hp);
					} catch (error) {
						fail(String(error));
					}
				};
				peer.onclose = (): void => fail("Crimson stopped", true);
				return (first, bytes): void => {
					const message = JSON.stringify({ first, bytes });
					if (peer.readyState === WebSocket.CONNECTING) waiting.push(message);
					else if (peer.readyState === WebSocket.OPEN) peer.send(message);
					else fail("Crimson unavailable");
				};
			};
		}, endpoint);
		return close;
	} catch (error) {
		close();
		throw error;
	}
}
