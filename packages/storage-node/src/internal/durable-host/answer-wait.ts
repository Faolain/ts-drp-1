/**
 * Blocks this thread until another thread stored `sequence` in a slot (it stores, then notifies).
 * The value it sleeps on is the one it just compared. Reading the slot a second time for the sleep loses the
 * wake-up when the answer lands between the two reads: the thread then sleeps on the answer itself, forever.
 * @param state - The shared slots.
 * @param slot - The slot the other thread answers in.
 * @param sequence - The answer waited for.
 */
export function waitForAnswer(state: Int32Array<SharedArrayBuffer>, slot: number, sequence: number): void {
	for (;;) {
		const seen = Atomics.load(state, slot);
		if (seen === sequence) return;
		Atomics.wait(state, slot, seen);
	}
}
