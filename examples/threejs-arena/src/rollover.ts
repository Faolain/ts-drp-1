import type {
	V3RoomRolloverBudget,
	V3RoomSession,
	V3RoomSuccessorDelivery,
	V3RoomSuccessorOffer,
} from "@ts-drp/example-v3-room";

/**
 * Creator rollover schedule for the 3D Arena (same proven bound as Grid).
 * Ephemeral 3D poses & pulse tracers never consume durable epoch budget.
 */
export const ARENA_ROLLOVER_BUDGET: V3RoomRolloverBudget = Object.freeze({
	movesPerAuthor: 20,
	idleMs: 30_000,
});

/**
 * Announce the activated successor while the creator finishes adoption. Its
 * projection is committed and ingress is held until the adoption tail finishes.
 * If activation cannot offer it, export the adopted successor once instead.
 * @param room - Creator session with a sealed successor.
 * @param delivery - Creator's room delivery.
 * @param epoch - Successor epoch returned by the seal.
 */
export async function announceArenaSuccessor(
	room: Pick<V3RoomSession, "adoptCreatorSuccessor" | "exportCreatorSuccessor">,
	delivery: Pick<V3RoomSuccessorDelivery, "publish">,
	epoch: number
): Promise<void> {
	let onServing!: (offer: V3RoomSuccessorOffer) => void;
	const serving = new Promise<V3RoomSuccessorOffer>((resolve) => {
		onServing = resolve;
	});
	const adoption = room.adoptCreatorSuccessor({ onServing });
	const early = await Promise.race([serving, adoption.then(() => undefined)]);
	const offer = early ?? (await room.exportCreatorSuccessor());
	// Neither a failed send nor a failed adoption may leave the other operation
	// running past a close or the next manual rollover.
	const [adopted, announced] = await Promise.allSettled([adoption, delivery.publish(offer, epoch)]);
	if (adopted.status === "rejected") throw adopted.reason;
	if (announced.status === "rejected") throw announced.reason;
}
