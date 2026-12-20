import {
	materializeZoneBlocks,
	zoneBinaryOutcomes,
	type ZoneBlock,
	type ZoneState,
	zoneStateV2ToV3,
	type ZoneStateV3,
} from "../../examples/grid/src/zone-state.js";

export {
	createV3ZoneApplication,
	GRID_ZONE_ROOM_PARAMETERS,
	GRID_ZONE_STATE_LIMIT_BYTES,
} from "../../examples/grid/src/v3-zone.js";
export { materializeZoneBlocks };

/** Rebuild spatial chunks because a displaced move can cross tile boundaries. */
export function worldWithDisplacedBlock(
	world: ZoneState | ZoneStateV3,
	displacedBlock: ZoneBlock
): ZoneState | ZoneStateV3 {
	const blocks = materializeZoneBlocks(world).map((entry) =>
		entry.id === displacedBlock.id ? { ...entry, ...displacedBlock } : entry
	);
	if (world.version === 2) return { ...world, blocks };
	blocks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return zoneStateV2ToV3(
		{
			version: 2,
			creatorAuthor: world.creatorAuthor,
			creatorPeerId: world.creatorPeerId,
			blocks,
			outcomes: zoneBinaryOutcomes(world.outcomes),
			roster: world.roster,
		},
		true
	);
}
