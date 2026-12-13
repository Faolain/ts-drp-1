import type { V3RoomRolloverBudget } from "@ts-drp/example-v3-room";

/**
 * Creator rollover schedule for the Rich-Text Editor.
 * Ephemeral v4 cursor frames never consume durable epoch budget.
 */
export const RICHTEXT_ROLLOVER_BUDGET: V3RoomRolloverBudget = Object.freeze({
	movesPerAuthor: 12,
	idleMs: 30_000,
});
