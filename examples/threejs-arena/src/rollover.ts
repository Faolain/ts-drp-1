import type { V3RoomRolloverBudget } from "@ts-drp/example-v3-room";

/**
 * Creator rollover schedule for the 3D Arena (same proven bound as Grid).
 * Ephemeral 3D poses & pulse tracers never consume durable epoch budget.
 */
export const ARENA_ROLLOVER_BUDGET: V3RoomRolloverBudget = Object.freeze({
	movesPerAuthor: 20,
	idleMs: 30_000,
});
