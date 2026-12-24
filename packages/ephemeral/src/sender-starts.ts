/**
 * Starts of one sender a receiver tells apart at a time. A page reload or a reopened channel is one
 * start, and the receiver drops them all once the sender moves on to a later epoch.
 */
export const SENDER_STARTS_MAX = 4;

const START_RANDOM_RANGE = 256;
let latestStart = 0;

/**
 * Number one start of a sender. A sender counts its packets from 1 every time it starts, so a packet
 * carries this number too; without it a receiver takes the packets of a reloaded page for old ones.
 *
 * The number comes from the clock so that starts have an order, but receivers accept any start they
 * have not seen: a clock that was set back does not silence the sender. The random part separates two
 * pages that start in the same millisecond, and starts within one page always count up.
 * @returns A positive safe integer.
 */
export function nextSenderStart(): number {
	const stamp = Date.now() * START_RANDOM_RANGE + Math.floor(Math.random() * START_RANDOM_RANGE);
	latestStart = Math.max(stamp, latestStart + 1);
	return latestStart;
}

/**
 * What a receiver keeps for each start of one sender. Older starts stay known beside the newest one,
 * because a packet of an earlier start can still arrive late and must neither be taken twice nor
 * silence the sender's present start.
 */
export class SenderStarts<State> {
	readonly states = new Map<number, State>();
	/** The highest start given up to make room. Up to it, an unknown start may be a replay. */
	floor = 0;

	/**
	 * Say whether a start may have been given up earlier.
	 * @param start Start number carried by a packet.
	 * @returns True when the start is not kept and not known to be new.
	 */
	mayBeGivenUp(start: number): boolean {
		return !this.states.has(start) && start <= this.floor;
	}

	/**
	 * Keep a new start, giving up the lowest one when there is no room.
	 * @param start Start number that is not kept yet.
	 * @param state What to keep for it.
	 * @returns What was kept for the start that was given up, if any.
	 */
	add(start: number, state: State): State | undefined {
		let dropped: State | undefined;
		if (this.states.size >= SENDER_STARTS_MAX) {
			const lowest = Math.min(...this.states.keys());
			dropped = this.states.get(lowest);
			this.states.delete(lowest);
			this.floor = Math.max(this.floor, lowest);
		}
		this.states.set(start, state);
		return dropped;
	}
}
