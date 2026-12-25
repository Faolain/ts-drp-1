import { encodeCanonical } from "@ts-drp/canonical";

export type Block = { action: "placeBlock"; id: string; kind: string; x: number; y: number };
export type Projection = {
	creatorAuthor: string;
	creatorPeerId: string;
	blocks: readonly Omit<Block, "action">[];
	outcomes: readonly unknown[];
	roster: readonly unknown[];
};

export const block = (prefix: string, ordinal: number, idBytes: number): Block => ({
	action: "placeBlock",
	id: `${prefix}-${String(ordinal).padStart(5, "0")}-${"b".repeat(idBytes)}`,
	kind: "stone",
	x: ordinal % 16,
	y: Math.floor(ordinal / 16) % 16,
});

/**
 * The Grid zone's exact canonical state with these placements added (the room's state-limit measure).
 * @param projection - The room's projection.
 * @param added - The placements.
 * @returns The state's canonical bytes.
 */
export function stateBytesWith(projection: Projection, added: readonly Block[]): number {
	const blocks = new Map(projection.blocks.map((value) => [value.id, value]));
	for (const { action: _action, ...value } of added) blocks.set(value.id, value);
	// The fixture generates coordinates in [0, 15] on both axes, so all blocks share one spatial tile.
	const tile = [...blocks.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
	return encodeCanonical({
		version: 3,
		creatorAuthor: projection.creatorAuthor,
		creatorPeerId: projection.creatorPeerId,
		blockChunks: tile.length === 0 ? [] : [tile.map(({ id, kind, x, y }) => [id, kind, x, y])],
		outcomes: projection.outcomes,
		roster: projection.roster,
	}).byteLength;
}
