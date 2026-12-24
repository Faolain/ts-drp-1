import type { CanonicalResourceFootprint } from "@ts-drp/canonical/resource";
import type { OutcomeCommitAdmissionOperation } from "@ts-drp/outcome-commit";

/** Complete original source material, supplied by its owner. No field asserts
 * authentication, native currency, operation validity or completeness. */
export interface ZonePlacementGrowthMaterial {
	readonly exactCanonicalBaseStateBytes: readonly Uint8Array[];
	readonly currentOperations: readonly unknown[];
	readonly protectedOperations: readonly unknown[];
	readonly recoveryOperations: readonly unknown[];
	readonly candidateOperation: unknown;
}

export interface ZonePlacementGrowthBound extends CanonicalResourceFootprint {
	readonly blockCount: number;
}

/** Private numerical max-per-ID projection. No original carriers/operations
 * are retained. Candidate quotes never advance the accepted projection. */
export interface ZonePlacementGrowthProjection {
	advance(operations: readonly unknown[]): boolean;
	quote(candidateOperation: unknown): ZonePlacementGrowthBound | undefined;
	/** Numerical existing-material bound only, not an operation classifier. */
	quoteWithoutApplicationCandidate(): ZonePlacementGrowthBound | undefined;
	/** Uniform complete-material ceiling for any supported future operations in
	 * this aggregate canonical whole-operation byte / validated action window.
	 * Batch entries each spend one action; no candidate or reducer is executed. */
	quoteWindow(
		input: Readonly<{ maxAdditionalActions: number; maxAdditionalOperationBytes: number }>
	): CanonicalResourceFootprint | undefined;
}

/** The resumable seed of a {@link ZonePlacementGrowthProjection}: step walks at most about
 * `byteBudget` more base bytes (true once every base is captured); finish returns exactly what
 * createPlacementGrowthProjection returns for the same material. */
export interface ZonePlacementGrowthSeed {
	step(byteBudget: number): boolean;
	finish(): ZonePlacementGrowthProjection | undefined;
}

export interface ZoneBlock {
	readonly id: string;
	readonly kind: string;
	readonly x: number;
	readonly y: number;
}

/** A block in the spatial state: [id, kind, x, y]. */
export type ZoneBlockRow = readonly [id: string, kind: string, x: number, y: number];

export interface ZoneState {
	readonly version: 2;
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly blocks: readonly ZoneBlock[];
	readonly outcomes: readonly OutcomeCommitAdmissionOperation[];
	readonly roster: readonly Readonly<{ readonly author: string; readonly peerId: string; readonly order: number }>[];
}

export interface ZonePlainOutcome {
	readonly action: "commit-outcome-v1";
	readonly proof: Readonly<{
		readonly action: "commit-outcome-v1";
		readonly approvals: readonly Readonly<{ readonly signer: string; readonly signature: string }>[];
		readonly clientOperationId: string;
		readonly exactCanonicalIntentBytes: string;
		readonly exactCanonicalPayloadBytes: string;
	}>;
}

/** The chunked state; its blocks are rows in the spatial state and records in the other. */
export interface ZoneStateV3<Entry = ZoneBlockRow> {
	readonly version: 3;
	readonly creatorAuthor: string;
	readonly creatorPeerId: string;
	readonly blockChunks: readonly (readonly Entry[])[];
	readonly outcomes: readonly ZonePlainOutcome[];
	readonly roster: readonly Readonly<{ readonly author: string; readonly peerId: string; readonly order: number }>[];
}

export interface ChunkedZoneStateKernel<Entry = ZoneBlockRow> {
	emptyState(): ZoneStateV3<Entry>;
	apply(
		state: ZoneStateV3<Entry>,
		operation: Readonly<Record<string, unknown>>,
		author?: string
	): Readonly<{ readonly state: ZoneStateV3<Entry>; readonly output: unknown }>;
	captureState(value: unknown, allowUninstalledRoster?: boolean): ZoneStateV3<Entry>;
	encodeCanonicalState(state: ZoneStateV3<Entry>): Uint8Array;
	materializeBlocks(state: ZoneState | ZoneStateV3<Entry>): ZoneBlock[];
	blockForOperation(operation: unknown): ZoneBlock | undefined;
	readonly blueprint: Readonly<{
		readonly exportSchemaVersion: 1;
		readonly artifactId: "v3-zone.v3";
		readonly runtimeProfile: "ecmascript-2024-sync-shared-state-v1";
		readonly reducers: Readonly<Record<string, (input: unknown) => unknown>>;
	}>;
	readonly reducers: Readonly<
		Record<
			string,
			(
				input: Readonly<{
					readonly state: ZoneStateV3<Entry>;
					readonly operation: Readonly<Record<string, unknown>>;
					readonly executionContext?: Readonly<{ readonly author: string }>;
				}>
			) => Readonly<{ readonly state: ZoneStateV3<Entry>; readonly output: unknown }>
		>
	>;
}

export interface ZoneStateKernel {
	readonly spatial?: ChunkedZoneStateKernel;
	emptyState(): ZoneState;
	apply(
		state: ZoneState,
		operation: Readonly<Record<string, unknown>>,
		author?: string
	): Readonly<{ readonly state: ZoneState; readonly output: unknown }>;
	captureState(value: unknown): ZoneState;
	blockForOperation(operation: unknown): ZoneState["blocks"][number] | undefined;
	/** Pure placement/roster-declaration/causalJoin resource upper bound, not admission. */
	readPlacementGrowthBound(material: ZonePlacementGrowthMaterial): ZonePlacementGrowthBound | undefined;
	createPlacementGrowthProjection(
		material: Omit<ZonePlacementGrowthMaterial, "candidateOperation">
	): ZonePlacementGrowthProjection | undefined;
	/** The same projection, seeded in bounded byte steps; step throws on a refused base. */
	beginPlacementGrowthProjection(
		material: Omit<ZonePlacementGrowthMaterial, "candidateOperation">
	): ZonePlacementGrowthSeed | undefined;
	readonly reducers: Readonly<
		Record<
			string,
			(
				input: Readonly<{
					readonly state: ZoneState;
					readonly operation: Readonly<Record<string, unknown>>;
					readonly executionContext?: Readonly<{ readonly author: string }>;
				}>
			) => Readonly<{ readonly state: ZoneState; readonly output: unknown }>
		>
	>;
}

export const ZONE_STATE_V3_CHUNK_MAX: 16;
export function createZoneStateKernel(
	creatorAuthor: string,
	creatorPeerId: string,
	artifactVersion?: "current" | "predecessor" | "spatial"
): ZoneStateKernel;
export function emptyZoneState(creatorAuthor: string, creatorPeerId: string): ZoneState;
export function createChunkedZoneStateKernel(
	creatorAuthor: string,
	creatorPeerId: string
): ChunkedZoneStateKernel<ZoneBlock>;
export function emptyZoneStateV3<Entry = ZoneBlockRow>(
	creatorAuthor: string,
	creatorPeerId: string
): ZoneStateV3<Entry>;
export function encodeZoneStateV3Canonical(state: ZoneStateV3 | ZoneStateV3<ZoneBlock>): Uint8Array;
export function materializeZoneBlocks(state: ZoneState | ZoneStateV3 | ZoneStateV3<ZoneBlock>): ZoneBlock[];
export function zoneStateV2ToV3(state: ZoneState, spatial: true): ZoneStateV3;
export function zoneStateV2ToV3(state: ZoneState, spatial?: false): ZoneStateV3<ZoneBlock>;
export function zoneStateV3ToV2(state: ZoneStateV3<ZoneBlock>): ZoneState;
export function zoneChunkDigest(chunk: readonly (ZoneBlock | ZoneBlockRow)[]): string;
export function zoneBinaryOutcomes(values: ZoneStateV3["outcomes"]): ZoneState["outcomes"];
