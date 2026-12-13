/**
 * Durable 3D voxel block mapping over Grid's governed zone-state `placeBlock` cells.
 *
 * Each cell `(x, z)` in the 24x24 arena maps deterministically to a cell-keyed block
 * (`id = "cell:${x}:${z}"`, `x`, `y = z`, `kind = "${style}:${height}"`). Because cell ids are
 * bounded and replace-by-id, durable application state stays strictly bounded forever.
 */

export const ARENA_GRID_SIZE = 24;
export const ARENA_MAX_HEIGHT = 4;
export const ARENA_HALF_EXTENT = ARENA_GRID_SIZE / 2;

export const ARENA_BLOCK_STYLES = ["cyan", "amber", "magenta", "emerald", "beacon"] as const;
export type ArenaBlockStyle = (typeof ARENA_BLOCK_STYLES)[number];

export interface ArenaStyleSpec {
	readonly style: ArenaBlockStyle;
	readonly label: string;
	readonly colorHex: number;
	readonly emissiveHex: number;
	readonly cssColor: string;
}

export const ARENA_STYLE_SPECS: Readonly<Record<ArenaBlockStyle, ArenaStyleSpec>> = Object.freeze({
	cyan: Object.freeze({
		style: "cyan",
		label: "Cyan Crystal",
		colorHex: 0x00d9ff,
		emissiveHex: 0x004e66,
		cssColor: "#00d9ff",
	}),
	amber: Object.freeze({
		style: "amber",
		label: "Solar Amber",
		colorHex: 0xffab00,
		emissiveHex: 0x5c3700,
		cssColor: "#ffab00",
	}),
	magenta: Object.freeze({
		style: "magenta",
		label: "Neon Prism",
		colorHex: 0xff2e88,
		emissiveHex: 0x590b30,
		cssColor: "#ff2e88",
	}),
	emerald: Object.freeze({
		style: "emerald",
		label: "Emerald Pillar",
		colorHex: 0x00e676,
		emissiveHex: 0x004d26,
		cssColor: "#00e676",
	}),
	beacon: Object.freeze({
		style: "beacon",
		label: "Beacon Spire",
		colorHex: 0xffe047,
		emissiveHex: 0x7a5900,
		cssColor: "#ffe047",
	}),
});

export interface ArenaCellInput {
	readonly x: number;
	readonly z: number;
	readonly style: ArenaBlockStyle;
	readonly height: number;
}

export interface ArenaVoxelBlock {
	readonly id: string;
	readonly x: number;
	readonly z: number;
	readonly style: ArenaBlockStyle;
	readonly height: number;
	readonly kind: string;
}

export interface RawZoneBlock {
	readonly id: string;
	readonly kind: string;
	readonly x: number;
	readonly y: number;
}

/**
 *
 * @param value
 */
export function isArenaBlockStyle(value: unknown): value is ArenaBlockStyle {
	return typeof value === "string" && (ARENA_BLOCK_STYLES as readonly string[]).includes(value);
}

/**
 *
 * @param x
 * @param z
 */
export function isValidArenaCell(x: number, z: number): boolean {
	return (
		Number.isSafeInteger(x) && Number.isSafeInteger(z) && x >= 0 && x < ARENA_GRID_SIZE && z >= 0 && z < ARENA_GRID_SIZE
	);
}

/**
 * Encodes a 3D block style and stack height into a compact printable ASCII `kind` (<= 16 bytes)
 * accepted by the governed zone-state reducer.
 * @param style - Visual block material style.
 * @param height - Stack height `0` (clear/remove) or `1..4`.
 * @returns Encoded `kind` string.
 */
export function encodeArenaBlockKind(style: ArenaBlockStyle, height: number): string {
	if (!Number.isSafeInteger(height) || height < 0 || height > ARENA_MAX_HEIGHT) {
		throw new TypeError(`arena block height must be an integer in 0..${ARENA_MAX_HEIGHT}`);
	}
	if (height === 0) return "clear:0";
	if (!isArenaBlockStyle(style)) throw new TypeError(`unknown arena block style: ${String(style)}`);
	return `${style}:${height}`;
}

/**
 * Decodes a durable zone block `kind` into a 3D block style and height.
 * Returns `{ style: "cyan", height: 0 }` for cleared cells, or `undefined` for unrecognized kinds.
 * @param kind - Governed block kind string.
 * @returns Decoded style and height, or undefined.
 */
export function decodeArenaBlockKind(kind: string): Readonly<{ style: ArenaBlockStyle; height: number }> | undefined {
	if (typeof kind !== "string" || kind.length === 0 || kind.length > 16) return undefined;
	if (kind === "clear:0" || kind === "clear") return Object.freeze({ style: "cyan", height: 0 });
	const match = /^([a-z]+):([0-4])$/u.exec(kind);
	if (match === null) return undefined;
	const style = match[1];
	const height = Number(match[2]);
	if (!isArenaBlockStyle(style) || !Number.isSafeInteger(height) || height < 0 || height > ARENA_MAX_HEIGHT) {
		return undefined;
	}
	return Object.freeze({ style, height });
}

/**
 * Builds the governed `placeBlock` wire operation for a 3D arena cell.
 * @param input - Cell coordinates, style, and height (`0` clears the cell).
 * @returns Frozen `placeBlock` operation.
 */
export function arenaCellPlacement(
	input: ArenaCellInput
): Readonly<{ action: "placeBlock"; id: string; kind: string; x: number; y: number }> {
	if (!isValidArenaCell(input.x, input.z)) {
		throw new TypeError(`arena cell (${input.x}, ${input.z}) is outside 0..${ARENA_GRID_SIZE - 1}`);
	}
	const kind = encodeArenaBlockKind(input.style, input.height);
	return Object.freeze({
		action: "placeBlock" as const,
		id: `cell:${input.x}:${input.z}`,
		kind,
		x: input.x,
		y: input.z,
	});
}

/**
 * Projects raw governed zone blocks into sorted live 3D voxel columns (excluding cleared `height === 0` cells).
 * @param rawBlocks - Durable zone blocks from the authenticated projection.
 * @returns Sorted immutable list of 3D voxel blocks.
 */
export function projectArenaBlocks(rawBlocks: readonly RawZoneBlock[]): readonly ArenaVoxelBlock[] {
	const result: ArenaVoxelBlock[] = [];
	for (const block of rawBlocks) {
		if (!isValidArenaCell(block.x, block.y)) continue;
		const decoded = decodeArenaBlockKind(block.kind);
		if (decoded === undefined || decoded.height === 0) continue;
		result.push(
			Object.freeze({
				id: block.id,
				x: block.x,
				z: block.y,
				style: decoded.style,
				height: decoded.height,
				kind: block.kind,
			})
		);
	}
	result.sort((a, b) => (a.x !== b.x ? a.x - b.x : a.z - b.z));
	return Object.freeze(result);
}

/**
 * Converts a discrete grid cell `(gx, gz)` into centered Three.js world `(wx, wz)` coordinates.
 * @param gx - Grid X coordinate `0..23`.
 * @param gz - Grid Z coordinate `0..23`.
 * @returns World center coordinates.
 */
export function gridCellToWorld(gx: number, gz: number): Readonly<{ wx: number; wz: number }> {
	return Object.freeze({
		wx: gx - ARENA_HALF_EXTENT + 0.5,
		wz: gz - ARENA_HALF_EXTENT + 0.5,
	});
}

/**
 * Converts Three.js world `(wx, wz)` coordinates into a discrete grid cell, or `undefined` if outside the arena.
 * @param wx - World X coordinate.
 * @param wz - World Z coordinate.
 * @returns Grid coordinates or undefined.
 */
export function worldToGridCell(wx: number, wz: number): Readonly<{ x: number; z: number }> | undefined {
	if (!Number.isFinite(wx) || !Number.isFinite(wz)) return undefined;
	const x = Math.floor(wx + ARENA_HALF_EXTENT);
	const z = Math.floor(wz + ARENA_HALF_EXTENT);
	if (!isValidArenaCell(x, z)) return undefined;
	return Object.freeze({ x, z });
}
