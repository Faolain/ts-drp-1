import { expect, it } from "vitest";

import { latency } from "./fixtures/crimson/driver.js";
import { ControlStream, width } from "../examples/threejs-arena/e2e/crimson-controls.js";

it("repairs a long blackout and a lost final packet, keeping original arrival times", () => {
	const a = new ControlStream(160),
		b = new ControlStream(160);
	for (let tick = 0; tick < 160; tick++) {
		a.capture(Array(width).fill(tick));
		b.capture(Array(width).fill(255 - tick));
		if (tick < 4 || (tick >= 135 && tick < 159)) {
			const frame = a.packet();
			expect(frame.length).toBeLessThanOrEqual(1024);
			b.receive(frame, tick);
		}
		a.receive(b.packet(), tick);
	}
	expect(b.arrived[4]).toBe(135);
	expect(b.arrived[159]).toBeUndefined();
	expect(a.complete).toBe(false);
	b.receive(a.packet(), 160);
	a.receive(b.packet(), 161);
	expect(a.complete && b.complete).toBe(true);
	expect(b.arrived[159]).toBe(160);
	for (let i = 0; i < 160; i++) {
		expect(b.controls[i * width]).toBe(i);
		expect(a.controls[i * width]).toBe(255 - i);
	}
});

it("refuses conflicting duplicates and acknowledgements of uncaptured controls", () => {
	const a = new ControlStream(2),
		b = new ControlStream(2);
	a.capture(Array(width).fill(1));
	const frame = a.packet();
	b.receive(frame, 0);
	frame[8] = 2;
	expect(() => b.receive(frame, 1)).toThrow("Conflicting controls");
	frame[4] = 1;
	expect(() => b.receive(frame, 2)).toThrow("Invalid input range");
});

it("preserves 25 recordings of typed input views through reordering and bounded gap repairs", () => {
	const ticks = 2050 * 25;
	const a = new ControlStream(ticks);
	const b = new ControlStream(ticks);
	const backing = new Uint8Array(width + 2);
	const frame = backing.subarray(1, width + 1);
	let largest = 0;
	let delayed: Uint8Array | undefined;
	for (let i = 0; i < ticks; i++) {
		frame.fill(i);
		a.capture(frame);
		frame.fill(255 - i);
		b.capture(frame);
		const packet = a.packet();
		largest = Math.max(largest, packet.length);
		if (i % 2050 >= 130) {
			b.receive(packet, i);
			if (delayed) b.receive(delayed, i);
			delayed = i % 2050 === 130 ? packet : undefined;
		}
		a.receive(b.packet(), i);
	}
	b.receive(a.packet(), ticks);
	expect(largest).toBeLessThanOrEqual(1024);
	expect(a.complete && b.complete).toBe(true);
	expect(b.arrived[0]).toBe(130);
	expect(b.arrived[2050]).toBe(2180);
	expect(b.controls.every((v, i) => v === (Math.floor(i / width) & 255))).toBe(true);
	expect(a.controls.every((v, i) => v === 255 - (Math.floor(i / width) & 255))).toBe(true);
});

it("compares nearest-rank latency to the exact budget before rounding", () => {
	const samples = [...Array<number>(94).fill(12), ...Array<number>(4).fill(50.01), 100.01, 200.01];
	expect(latency(samples)).toEqual({ p50: 12, p95: 50.01, p99: 100.01, max: 200.01 });
});
