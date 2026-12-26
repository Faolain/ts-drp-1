import { expect, it } from "vitest";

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
