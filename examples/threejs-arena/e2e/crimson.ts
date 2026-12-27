import { ControlStream, width } from "./crimson-controls";
import type { ArenaTransportBridge } from "../src/arena-page";
import { mainWithRoomWorker } from "../src/arena-worker-page";

interface Sample {
	controls: number[];
	captured: number[];
	arrived: number[];
	ready: number[];
}
interface Probe {
	bridge: ArenaTransportBridge;
	inputs: ArenaTransportBridge;
	lastAimRow: number;
	gestures: { control: string; dy: number; shots: number; ms: number }[];
	dialable: boolean;
	play(source: number[], start: number, period: number, seat: number): Promise<Sample>;
}
declare global {
	interface Window {
		coop: Probe;
		crimsonGesture(control: string, x: number, y: number): Promise<{ dy: number; shots: number }>;
		advanceCrimson(first: number, bytes: number[]): Promise<{ count: number; hp: number[] }>;
	}
}

const now = (): number => performance.timeOrigin + performance.now();

// Use the browser's monotonic timeline, shared by the two tabs on the same host. Send only the
// local seat. On every animation frame consume the continuous prefix available to lockstep.
async function play(
	bridge: ArenaTransportBridge,
	source: number[],
	start: number,
	period: number,
	seat: number
): Promise<Sample> {
	const ticks = source.length / width;
	const stream = new ControlStream(ticks);
	const { controls, arrived } = stream;
	const captured: number[] = [],
		ready: number[] = [];
	const output = document.querySelector("output") as HTMLOutputElement;
	let fault = "";
	let simulated = 0;
	let advancing = false;
	let health: number[] = [];
	// Never run ahead of either player's controls. Drain any waiting prefix in a single
	// request after a stalled frame. Each engine checks each intermediate state as well.
	function pump(): void {
		if (advancing || fault) return;
		let end = simulated;
		while (end < captured.length && arrived[end] !== undefined) end++;
		if (end === simulated) return;
		const bytes = [];
		for (let i = simulated; i < end; i++) {
			const mine = source.slice(i * width, (i + 1) * width);
			const theirs = controls.subarray(i * width, (i + 1) * width);
			if (seat === 0) bytes.push(...mine, ...theirs);
			else bytes.push(...theirs, ...mine);
		}
		advancing = true;
		void window
			.advanceCrimson(simulated, bytes)
			.then(({ count, hp }) => {
				if (count !== end || hp.length !== 2) throw new Error("Unexpected simulation state");
				health = hp;
				simulated = count;
				advancing = false;
				pump();
			})
			.catch((error: unknown) => {
				fault = String(error);
			});
	}

	const stop = bridge.subscribeEphemeral(({ payload, key }) => {
		if (key !== "controls") return;
		try {
			stream.receive(payload, now());
			pump();
		} catch (error) {
			fault = String(error);
		}
	});
	const transmit = (): void => {
		bridge.sendEphemeral({ class: "unreliable-sequenced", key: "controls", payload: stream.packet(), transfer: true });
	};
	let raf = 0;
	const draw = (): void => {
		const at = now();
		while (ready.length < simulated) ready.push(at);
		if (ready.length) {
			const aimY = new DataView(controls.buffer).getFloat32((ready.length - 1) * width + 12, true);
			window.coop.lastAimRow = Math.max(0, Math.min(23, Math.floor(aimY / 32)));
		}
		output.value =
			"Tick " +
			ready.length +
			" / " +
			ticks +
			" · checkpoint " +
			window.coop.bridge.snapshot().epoch +
			" · Health " +
			health.map(Math.ceil).join(" / ");
		raf = requestAnimationFrame(draw);
	};
	draw();
	try {
		for (let tick = 0; tick < ticks; tick++) {
			const due = start + tick * period;
			while (now() < due) await new Promise((resolve) => setTimeout(resolve, due - now()));
			captured.push(now());
			stream.capture(source.slice(tick * width, (tick + 1) * width));
			transmit();
			pump();
			if (fault) throw new Error(fault);
		}
		const deadline = now() + 2000;
		// Keep the final packet and acknowledgement available even when a peer
		// has no more events to send. A late repair still counts against the budget.
		let confirmations = 0;
		while (!fault && now() < deadline && (ready.length < ticks || confirmations < 3)) {
			await new Promise((resolve) => setTimeout(resolve, period));
			transmit();
			if (stream.complete) confirmations++;
		}
		if (!stream.complete && !fault) throw new Error("Incomplete input exchange at tick " + ready.length);
		if (fault) throw new Error(fault);
		if (ready.length !== ticks) throw new Error("First stalled tick " + ready.length + " of " + ticks);
		return { controls: Array.from(controls), captured, arrived, ready };
	} finally {
		cancelAnimationFrame(raf);
		stop();
	}
}

// Each player owns their own enrolled identities. A private, fixed two-seat input room
// can keep a different worker available while the world room installs a checkpoint.
async function open(): Promise<ArenaTransportBridge> {
	let opened: ArenaTransportBridge | undefined;
	await mainWithRoomWorker(
		(): never => {
			throw new Error("Room worker required");
		},
		(bridge) => {
			opened = bridge;
			return (): void => {};
		}
	);
	if (!opened) throw new Error("Missing bridge");
	return opened;
}

function controls(inputs: ArenaTransportBridge): void {
	const output = document.querySelector("#gesture") as HTMLOutputElement;
	function send(control: string, timeStamp: number, x = 0, y = 0): void {
		const payload = new TextEncoder().encode(JSON.stringify([control, performance.timeOrigin + timeStamp, x, y]));
		inputs.sendEphemeral({ class: "unreliable-sequenced", key: "gesture", payload });
	}
	window.addEventListener("keydown", (e) => {
		if (e.code === "KeyW" && !e.repeat) send("move", e.timeStamp);
	});
	window.addEventListener("keyup", (e) => {
		if (e.code === "KeyW") send("stop", e.timeStamp);
	});
	window.addEventListener("pointerdown", (e) => send("fire", e.timeStamp, e.clientX, e.clientY));
	inputs.subscribeEphemeral(({ payload, key }) => {
		if (key !== "gesture") return;
		let data: unknown;
		try {
			data = JSON.parse(new TextDecoder().decode(payload));
		} catch {
			return;
		}
		if (!Array.isArray(data) || data.length !== 4) return;
		const [control, at, x, y] = data as unknown[];
		if (
			(control !== "move" && control !== "stop" && control !== "fire") ||
			typeof at !== "number" ||
			!Number.isFinite(at) ||
			typeof x !== "number" ||
			typeof y !== "number"
		)
			return;
		void window.crimsonGesture(control, x, y).then(({ dy, shots }) => {
			requestAnimationFrame(() => {
				output.value = control;
				window.coop.gestures.push({ control, dy, shots, ms: now() - at });
			});
		});
	});
}
async function start(): Promise<void> {
	const bridge = await open();
	const inputs = location.search === "?shared" ? bridge : await open();
	window.coop = {
		bridge,
		inputs,
		dialable: false,
		lastAimRow: -1,
		gestures: [],
		play: (source, start, period, seat): Promise<Sample> => play(inputs, source, start, period, seat),
	};
	controls(inputs);
	const active = new Set<ArenaTransportBridge>();
	const rooms = new Set([bridge, inputs]);
	for (const room of rooms)
		room.onNetwork((net) => {
			if (net.dialable) active.add(room);
			else active.delete(room);
			window.coop.dialable = active.size === rooms.size;
		});
}
void start();
