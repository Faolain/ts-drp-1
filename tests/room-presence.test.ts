import { afterEach, expect, it, vi } from "vitest";

import { type PresencePort, trackPresence } from "../examples/v3-room/src/presence.js";
import {
	cmOffsetToRawOffset,
	createRichTextEphemeralCursorSync,
	createRichTextState,
	rawOffsetToCmOffset,
} from "../packages/blueprints/src/richtext/index.js";

afterEach(() => {
	vi.useRealTimers();
});
it.each([
	["t", 1, 400],
	["p", 5, 50],
] as const)("coalesces %s presence and expires each sender independently", (key, size, interval) => {
	vi.useFakeTimers();
	const sent = vi.fn(),
		unsubscribe = vi.fn();
	let receive: Parameters<PresencePort["subscribeEphemeral"]>[0];
	const active = new Map<string, Uint8Array>();
	const presence = trackPresence(
		{
			sendEphemeral: sent,
			subscribeEphemeral(listener) {
				receive = listener;
				return unsubscribe;
			},
		},
		key,
		size,
		interval,
		(peers) => {
			active.clear();
			for (const [id, value] of peers) active.set(id, value);
		}
	);
	const value = new Uint8Array(size).fill(1);
	for (let i = 0; i < 100; i++) presence.publish(value);
	expect(sent).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(interval);
	expect(sent).toHaveBeenCalledTimes(2);
	const deliver = (sender: string, payload = value): void =>
		receive({ sender, key, class: "unreliable-sequenced", payload, sequence: 1 });
	deliver("a");
	deliver("bad", new Uint8Array(size + 1));
	vi.advanceTimersByTime(1500);
	deliver("b");
	vi.advanceTimersByTime(1499);
	expect([...active.keys()]).toEqual(["a", "b"]);
	vi.advanceTimersByTime(1);
	expect([...active.keys()]).toEqual(["b"]);
	deliver("b", Uint8Array.of(0));
	expect(active.size).toBe(0);
	presence.publish(value);
	presence.publish(value);
	presence.dispose();
	deliver("late");
	vi.runAllTimers();
	expect(sent).toHaveBeenCalledTimes(3);
	expect(active.size).toBe(0);
	expect(unsubscribe).toHaveBeenCalledOnce();
});

it("keeps UTF-16 editor offsets separate from UTF-8 payload bytes and closes cursor sync once", async () => {
	const text = "😀\r\né";
	expect(rawOffsetToCmOffset(text, 5)).toBe(4);
	expect(cmOffsetToRawOffset(text, 3)).toBe(4);
	const state = createRichTextState(text);
	const unsubscribe = vi.fn(),
		publish = vi.fn(() => Promise.resolve(true));
	const sync = createRichTextEphemeralCursorSync(
		{ subscribe: () => unsubscribe, publish },
		{ getState: () => state, color: "#abcdef", name: "Zoë" }
	);
	expect(await sync.publishCursor(state, 2, 5)).toBe(true);
	sync.close();
	sync.close();
	expect(await sync.publishCursor(state, 0, 0)).toBe(false);
	expect(unsubscribe).toHaveBeenCalledOnce();
	expect(publish).toHaveBeenCalledOnce();
});
