/**
 * P3 (docs/realtime-latency/README.md row 184): a test-only count of the room's projection-order work per move.
 * No sink is installed in production; every note is then one undefined check. Not exported from the package.
 *
 * Kinds (each counts items, not calls):
 * - ordered: vertices the full ordering ranked and sorted;
 * - validated: order digests validated (the full validation, or the inserted digests of a carried lineage);
 * - copied: order digests or accepted vertices copied (detached plane reads, map copies, the inserted log slice);
 * - expanded: rows assembled from ordered vertices;
 * - compared: carried rows compared by identity (the fold's prefix check);
 * - tail: new vertices the carried order appended;
 * - rebuilt: stages that fell back to the full ordering while a carry was held;
 * - crossChecked: debug full orderings compared with the carried one;
 * - diverged: debug cross-checks that found a difference (each then throws and refuses the move).
 */
export type RoomOrderWorkKind =
	| "ordered"
	| "validated"
	| "copied"
	| "expanded"
	| "compared"
	| "tail"
	| "rebuilt"
	| "crossChecked"
	| "diverged";

let sink: ((kind: RoomOrderWorkKind, items: number) => void) | undefined;

/**
 * Installs (or, with undefined, removes) the test sink.
 * @param next - Receives each note.
 */
export function installRoomOrderWorkSink(next: ((kind: RoomOrderWorkKind, items: number) => void) | undefined): void {
	sink = next;
}

/**
 * Notes room order work for an installed test sink.
 * @param kind - What was done.
 * @param items - How many items.
 */
export function noteRoomOrderWork(kind: RoomOrderWorkKind, items: number): void {
	if (sink !== undefined) sink(kind, items);
}

/**
 * Test-only fault injection for the carried order's debug cross-check. `tailOnly` makes the carried order append a
 * new vertex even when it ranks before the carried last vertex (the model's tailOnly mutant); the debug cross-check
 * must then refuse the move. Never set outside tests.
 */
export const roomOrderTailFaults: { tailOnly: boolean } = { tailOnly: false };
