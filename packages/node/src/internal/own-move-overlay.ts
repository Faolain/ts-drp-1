// The own-move overlay (docs/realtime-latency/tracks/47-own-move-overlay/DESIGN.md): this author's own
// accepted moves that are in neither the creator-authenticated base nor the current epoch's rows
// (displaced and awaiting their replacement, given back and awaiting their reissue, or of a closed epoch
// whose admission is not known yet), plus the moves its application keeps and never got accepted.
//
// Local view only. This ledger holds no plane, store, signer or transport capability, reads no store, and
// its only output is the rows the member's rendered view folds after the authoritative rows: nothing here
// is signed, sent, stored or hashed, and nothing here feeds the authoritative projection, admission or any
// authority check. It is bounded by the moves not settled yet, never by the epoch's or the room's history.

/** One overlay row; the room's V3RoomAcceptedOperation shape. */
export interface OwnMoveViewRow {
	readonly author: string;
	/** -1: an overlay row is no accepted vertex (accepted rows have sequences >= 0). */
	readonly authorSequence: number;
	readonly logicalTime: number;
	readonly operation: Readonly<Record<string, unknown>>;
	readonly operationCount: number;
	readonly operationIndex: number;
	/** A `pending:` marker, never a digest (as presentation's pending rows). */
	readonly vertexDigest: string;
}

/**
 * Why a move is in the overlay:
 * - "displaced": accepted, its epoch closed without it, its replacement not signed yet;
 * - "given-back": accepted, handed back by the room, not offered again yet;
 * - "kept": refused for now and kept by the application (the room never accepted it).
 */
export type OwnMoveOverlayState = "displaced" | "given-back" | "kept";

/** The overlay: its rows in the order they fold after the authoritative rows, and each row's state. */
export interface OwnMoveOverlayView {
	readonly rows: readonly OwnMoveViewRow[];
	readonly states: readonly OwnMoveOverlayState[];
}

/**
 * A move's place in author order: the author sequence and operation index of its first row. An origin
 * read from the plan (a reissueOrigins entry, or a hand-back record's originSequence) names the first row
 * only: its index is PLAN_ORIGIN_INDEX and `via` is the row it was read at, so it orders after the moves
 * of that row whose operation is known, then by that row, as the room's author order does
 * (compareSettlementHandBacks: origin, then carrier row).
 */
export type OwnMoveOrigin = Readonly<{ sequence: number; index: number; via?: number }>;

/** One operation of an own row. */
export type OwnMoveRowOperation = Readonly<{
	operation: Readonly<Record<string, unknown>>;
	operationIndex: number;
	logicalTime: number;
}>;

/** One own row: its author sequence, epoch and operations. */
export type OwnMoveRow = Readonly<{ sequence: number; epoch: number; operations: readonly OwnMoveRowOperation[] }>;

/** The key of one durable hand-back record. */
export type OwnMoveHandBack = Readonly<{ sourceSequence: number; intent: number }>;

/** One own row the settlement scan lists (displaced, or retained work whose admission is unknown). */
export type OwnMoveSource = Readonly<{
	authorSequence: number;
	epoch: number;
	intents: readonly OwnMoveRowOperation[];
}>;

/**
 * The parts of this author's durable settlement plan the ledger reads. A row of the room this one was moved
 * from has a sequence of its own (the caller's, below every own row): the two rooms' rows share ordinals.
 */
export type OwnMovePlan = Readonly<{
	entries: readonly Readonly<{
		sourceSequence: number;
		disposition: string;
		/** "frontier": the creator's frontier resolved the row, committed unless a hand-back record holds it. */
		sourceResolutionKind?: string;
		replacementSequence: number | null;
		handedBack?: Readonly<{ reason: string }>;
		replacementProgress?: Readonly<{
			chunks: readonly Readonly<{ replacementSequence: number; throughIntent: number }>[];
		}>;
	}>[];
	handBacks?: readonly Readonly<{
		/** With `intent`, the record's name (OwnMoveHandBack). */
		sourceSequence: number;
		/** Its source row, when that is a row of the room this one was moved from. */
		rowSequence?: number;
		intent: number;
		/** The move's origin when the record's source is not its first row (a move given back again). */
		originSequence?: number;
		operation: Readonly<Record<string, unknown>>;
		reissueSequence: number | null;
	}>[];
	/** Each reissued row's move origin, kept until the move settles (a merge drops consumed records). */
	reissueOrigins?: readonly Readonly<{ originSequence: number; reissueSequence: number }>[];
}>;

/**
 * A move that left the overlay for a reason other than settling or being superseded in the view:
 * - "expired": the application's expire policy ended it in the settlement plan;
 * - "superseded": the room ended it in the settlement plan because a newer own move of its identity stands;
 * - "evicted": the view's bound (a safety net);
 * - "abandoned": the application abandoned its retained row (abandonUnresolvedAcceptedWork);
 * - "declined": its given-back record was declined (V3RoomSession.declineHandBack), with the decline's
 *   `cause` (the application's reason, or "absent" when the record left the plan without this session
 *   being told). A declined move never lands: it is never counted as settled.
 */
export type OwnMoveExit = Readonly<{
	reason: "expired" | "superseded" | "evicted" | "declined" | "abandoned";
	/** Only for "declined": why the record was declined. */
	cause?: string;
	operation: Readonly<Record<string, unknown>>;
	origin: OwnMoveOrigin;
}>;

/**
 * A move of the application the room has not accepted, at its place in the application's request order:
 * "kept" (shown), "offered" (kept, and being issued again: shown), or "issuing" (a new move being issued: not
 * shown, it only holds its place). A row that commits is one of the moves being issued.
 */
export type OwnMovePending = Readonly<{
	order: number;
	operation: Readonly<Record<string, unknown>>;
	state: "kept" | "offered" | "issuing";
}>;

type Pending = OwnMovePending & Readonly<{ row: OwnMoveViewRow; identity: string | undefined }>;

type MoveState = "live" | "displaced" | "given-back";

interface Move {
	readonly origin: OwnMoveOrigin;
	readonly identity: string | undefined;
	operation: Readonly<Record<string, unknown>>;
	logicalTime: number;
	/** The own row carrying the move (sequence, operation index); undefined while given back. */
	carrier: OwnMoveOrigin | undefined;
	/** The carrier row's epoch. */
	epoch: number;
	state: MoveState;
	handBack: string | undefined;
	/** The overlay row, rebuilt only when the move's operation changes. */
	row: OwnMoveViewRow | undefined;
}

export interface OwnMoveLedger {
	/** Own moves held (live, displaced, given back), never more than the limit. */
	size(): number;
	/**
	 * An own row joined the current epoch's rows: its new moves, or a given-back move's reissue
	 * (`handBacks[i]`). Told as the row commits, so the authoritative rows show the move from then on.
	 */
	accepted(row: OwnMoveRow, handBacks?: readonly (OwnMoveHandBack | undefined)[]): readonly OwnMoveExit[];
	/**
	 * A replacement row of displaced `sourceSequence` carries its operations `replacedIndexes[fromIntent...]`
	 * (ownMoveReplacementIndexes).
	 */
	carried(sourceSequence: number, replacedIndexes: readonly number[], fromIntent: number, row: OwnMoveRow): void;
	/** The application abandoned the retained row `sequence` (it never lands): its moves leave now. */
	abandoned(sequence: number): readonly OwnMoveExit[];
	/** A creator row reached this own row: the creator admitted it, so its moves settle. */
	reached(sequence: number): void;
	/**
	 * The room installed `epoch`: every live move of an earlier epoch is settled (its row is within the
	 * creator's frontier `terminalThrough`) or displaced (above it). An unknown frontier leaves them
	 * live until the next reconcile.
	 */
	installed(epoch: number, terminalThrough: number | null | undefined): void;
	/**
	 * The given-back move of `handBack` was declined (its record dropped, it is never offered again): it
	 * leaves now, typed with `cause`, and is not settled.
	 */
	declined(handBack: OwnMoveHandBack, cause: string): readonly OwnMoveExit[];
	/** Re-derives the ledger from the settlement scan and plan (and hydrates it at open). */
	reconcile(
		input: Readonly<{
			/** The installed epoch. */
			epoch: number;
			/** This author's current-epoch rows; `reached`: a creator row reached it (its moves settled). */
			ownCurrentRows: readonly (OwnMoveRow & Readonly<{ reached?: boolean }>)[];
			sources: readonly OwnMoveSource[];
			plan: OwnMovePlan | null;
			/**
			 * Unconsumed hand-back records (`sourceSequence:intent`) of moves a newer own issued row supersedes.
			 * Read by the first reconcile: after a reload only the issued rows know a newer move that has settled.
			 */
			superseded?: ReadonlySet<string>;
		}>
	): readonly OwnMoveExit[];
	/** Replaces the application's kept moves. */
	setPending(moves: readonly OwnMovePending[]): void;
	/**
	 * The rows the member's view folds after every authoritative row: the held moves no current row
	 * carries, in author order, then the kept moves in the application's order. That is the order the
	 * room will give them: a move signed again depends on every row the member holds, so it sorts after
	 * them. A move a newer own move of its identity stands for is not among them. The same object until
	 * the ledger changes.
	 */
	overlay(): OwnMoveOverlayView;
}

const originKey = (origin: OwnMoveOrigin): string =>
	origin.via === undefined ? `${origin.sequence}:${origin.index}` : `${origin.sequence}:${origin.index}@${origin.via}`;
const compareOrigin = (left: OwnMoveOrigin, right: OwnMoveOrigin): number =>
	left.sequence - right.sequence || left.index - right.index || (left.via ?? -1) - (right.via ?? -1);
/**
 * The index of an origin read from the plan: the operation in its first row is not known. It counts as older
 * than that row's other moves: moves handed back together are offered again in their order, oldest first.
 */
const PLAN_ORIGIN_INDEX = -1;
const planOrigin = (sequence: number, via: number): OwnMoveOrigin =>
	Object.freeze({ sequence, index: PLAN_ORIGIN_INDEX, via });
const EMPTY_OVERLAY: OwnMoveOverlayView = Object.freeze({ rows: Object.freeze([]), states: Object.freeze([]) });
const handBackKey = (handBack: OwnMoveHandBack): string => `${handBack.sourceSequence}:${handBack.intent}`;
/**
 * Structural equality of canonical operation values (records, arrays, bytes, primitives).
 * @param left - One value.
 * @param right - The other value.
 * @returns True when they are equal.
 */
function sameValue(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (left instanceof Uint8Array || right instanceof Uint8Array) {
		if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
		return true;
	}
	if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
	if (Array.isArray(left) !== Array.isArray(right)) return false;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys)
		if (!Object.hasOwn(right, key) || !sameValue(Reflect.get(left, key), Reflect.get(right, key))) return false;
	return true;
}

/**
 * The operations of a displaced row that its replacement carries, in order: all but those the application's
 * "expire" policy ends (the settlement policy's own selection).
 * @param intents - The row's intents.
 * @param signedAgain - Whether an operation is signed again.
 * @returns Their operation indexes.
 */
export function ownMoveReplacementIndexes(
	intents: OwnMoveSource["intents"],
	signedAgain: (operation: Readonly<Record<string, unknown>>) => boolean
): readonly number[] {
	return intents.filter((intent) => signedAgain(intent.operation)).map((intent) => intent.operationIndex);
}

/**
 * Creates the ledger for one session's author.
 * @param input - The author, the bound on held moves, and the application's supersession identity.
 * @returns The ledger.
 */
export function createOwnMoveLedger(
	input: Readonly<{
		author: string;
		limit: number;
		identityOf(operation: Readonly<Record<string, unknown>>): string | undefined;
		/** Whether a displaced move of this operation is signed again (not ended by the "expire" policy). */
		signedAgain(operation: Readonly<Record<string, unknown>>): boolean;
	}>
): OwnMoveLedger {
	const { author, limit } = input;
	const identityOf = (operation: Readonly<Record<string, unknown>>): string | undefined => {
		try {
			const identity = input.identityOf(operation);
			return typeof identity === "string" && identity.length > 0 ? identity : undefined;
		} catch {
			return undefined;
		}
	};
	const moves = new Map<string, Move>();
	const byCarrier = new Map<string, Move>();
	const byHandBack = new Map<string, Move>();
	// The origin of own current rows that carry an older move (a replacement or a reissue). Cleared at install.
	const carrierOrigins = new Map<string, OwnMoveOrigin>();
	// The newest origin of each identity whose own move settled (in the base or the current rows).
	const settledOrigins = new Map<string, OwnMoveOrigin>();
	let pending: readonly Pending[] = Object.freeze([]);
	// Listed moves (by order) whose row landed before the application stopped listing them, and the newest such
	// place per identity: a kept move older than it never shows again, whatever became of the newer one's call.
	const landed = new Set<number>();
	const landedOrder = new Map<string, number>();
	let pendingMarkers = 0;
	// Hand-back records found at open whose newer own move only the issued rows know (it settled before).
	let supersededHandBacks: ReadonlySet<string> = new Set();
	// The installed epoch: a live move of an earlier one is in no current row.
	let currentEpoch = 0;
	// The first reconcile completes the ledger from durable state: a recovered row's origin is known then.
	let hydrated = false;
	let changes = 0;
	let cached: Readonly<{ changes: number; view: OwnMoveOverlayView }> | undefined;

	const unindex = (move: Move): void => {
		if (move.carrier !== undefined && byCarrier.get(originKey(move.carrier)) === move)
			byCarrier.delete(originKey(move.carrier));
		if (move.handBack !== undefined && byHandBack.get(move.handBack) === move) byHandBack.delete(move.handBack);
	};
	const pruneSettledOrigins = (): void => {
		if (settledOrigins.size === 0) return;
		const held = new Set<string>();
		for (const move of moves.values()) if (move.identity !== undefined) held.add(move.identity);
		for (const identity of [...settledOrigins.keys()]) if (!held.has(identity)) settledOrigins.delete(identity);
	};
	const noteSettled = (identity: string | undefined, origin: OwnMoveOrigin): void => {
		if (identity === undefined) return;
		const prior = settledOrigins.get(identity);
		if (prior === undefined || compareOrigin(origin, prior) > 0) settledOrigins.set(identity, origin);
	};
	const remove = (move: Move, settled: boolean): void => {
		unindex(move);
		moves.delete(originKey(move.origin));
		if (settled) noteSettled(move.identity, move.origin);
		changes++;
	};
	const setCarrier = (
		move: Move,
		carrier: OwnMoveOrigin | undefined,
		epoch: number,
		state: MoveState,
		handBack?: string
	): void => {
		unindex(move);
		move.handBack = handBack;
		move.carrier = carrier;
		move.epoch = epoch;
		move.state = state;
		if (carrier !== undefined) {
			byCarrier.set(originKey(carrier), move);
			if (compareOrigin(carrier, move.origin) !== 0) carrierOrigins.set(originKey(carrier), move.origin);
		}
		if (move.handBack !== undefined) byHandBack.set(move.handBack, move);
		changes++;
	};
	const add = (
		origin: OwnMoveOrigin,
		operation: Readonly<Record<string, unknown>>,
		logicalTime: number,
		carrier: OwnMoveOrigin | undefined,
		epoch: number,
		state: MoveState,
		handBack: string | undefined
	): Move => {
		const move: Move = {
			origin,
			identity: identityOf(operation),
			operation,
			logicalTime,
			carrier: undefined,
			epoch,
			state,
			handBack: undefined,
			row: undefined,
		};
		moves.set(originKey(origin), move);
		setCarrier(move, carrier, epoch, state, handBack);
		return move;
	};
	// The bound (a safety net: the room's undelivered-move bound keeps the ledger within it). A move
	// whose row is in the current epoch's rows is shown by that row, so it goes first; then the oldest.
	const enforceLimit = (): OwnMoveExit[] => {
		const exits: OwnMoveExit[] = [];
		while (moves.size > limit) {
			const ordered = [...moves.values()].sort((left, right) => compareOrigin(left.origin, right.origin));
			const victim =
				ordered.find((move) => move.state === "live" && move.epoch >= currentEpoch) ?? (ordered[0] as Move);
			remove(victim, false);
			exits.push(Object.freeze({ reason: "evicted" as const, operation: victim.operation, origin: victim.origin }));
		}
		return exits;
	};
	const overlayRow = (
		operation: Readonly<Record<string, unknown>>,
		logicalTime: number,
		marker: string
	): OwnMoveViewRow =>
		Object.freeze({
			author,
			authorSequence: -1,
			logicalTime,
			operation,
			operationCount: 1,
			operationIndex: 0,
			vertexDigest: `pending:own:${marker}`,
		});
	const moveRow = (move: Move): OwnMoveViewRow => {
		if (move.row === undefined || move.row.operation !== move.operation)
			move.row = overlayRow(move.operation, move.logicalTime, originKey(move.origin));
		return move.row;
	};
	const computeOverlay = (): OwnMoveOverlayView => {
		// The newest own move of each identity, held or settled: only it may show.
		const newest = new Map<string, OwnMoveOrigin>(settledOrigins);
		for (const move of moves.values()) {
			if (move.identity === undefined) continue;
			const prior = newest.get(move.identity);
			if (prior === undefined || compareOrigin(move.origin, prior) > 0) newest.set(move.identity, move.origin);
		}
		// A kept move is newer than every accepted own move of its identity (the application lists no kept
		// move a newer accepted one superseded), except one that landed while listed, which keeps its place
		// among them. Of several kept ones, the last stands for all.
		const kept = pending.filter(
			({ identity, order, state }) =>
				state !== "issuing" &&
				!landed.has(order) &&
				(identity === undefined || order > (landedOrder.get(identity) ?? Number.NEGATIVE_INFINITY))
		);
		const keptNewest = new Map<string, Pending>();
		for (const item of kept) if (item.identity !== undefined) keptNewest.set(item.identity, item);
		const rows: OwnMoveViewRow[] = [];
		const states: OwnMoveOverlayState[] = [];
		const held = [...moves.values()]
			.filter((move) => {
				if (move.state === "live" && move.epoch >= currentEpoch) return false;
				if (move.handBack !== undefined && supersededHandBacks.has(move.handBack)) return false;
				if (move.state !== "given-back" && !input.signedAgain(move.operation)) return false;
				if (move.identity === undefined) return true;
				return (
					!keptNewest.has(move.identity) && compareOrigin(newest.get(move.identity) as OwnMoveOrigin, move.origin) === 0
				);
			})
			.sort((left, right) => compareOrigin(left.origin, right.origin));
		for (const move of held) {
			rows.push(moveRow(move));
			states.push(move.state === "given-back" ? "given-back" : "displaced");
		}
		for (const item of kept) {
			if (item.identity !== undefined && keptNewest.get(item.identity) !== item) continue;
			rows.push(item.row);
			states.push("kept");
		}
		return rows.length === 0
			? EMPTY_OVERLAY
			: Object.freeze({ rows: Object.freeze(rows), states: Object.freeze(states) });
	};

	return Object.freeze<OwnMoveLedger>({
		size: () => moves.size,
		accepted(row: OwnMoveRow, handBacks?: readonly (OwnMoveHandBack | undefined)[]): readonly OwnMoveExit[] {
			for (const [position, item] of row.operations.entries()) {
				const carrier = Object.freeze({ sequence: row.sequence, index: item.operationIndex });
				const handBack = handBacks?.[position];
				const reissued = handBack === undefined ? undefined : byHandBack.get(handBackKey(handBack));
				const known = byCarrier.get(originKey(carrier));
				if (reissued !== undefined && reissued !== known) {
					if (known !== undefined) {
						unindex(known);
						moves.delete(originKey(known.origin));
					}
					reissued.operation = sameValue(reissued.operation, item.operation) ? reissued.operation : item.operation;
					reissued.logicalTime = item.logicalTime;
					setCarrier(reissued, carrier, row.epoch, "live");
					continue;
				}
				if (known !== undefined || moves.has(originKey(carrier))) continue;
				add(carrier, item.operation, item.logicalTime, carrier, row.epoch, "live", undefined);
				// A listed move that landed: its row shows it from here on, before the application stops listing it.
				const listed = pending.find(
					(entry) =>
						entry.state !== "kept" && !landed.has(entry.order) && sameValue(entry.row.operation, item.operation)
				);
				if (listed === undefined) continue;
				landed.add(listed.order);
				if (listed.identity !== undefined)
					landedOrder.set(listed.identity, Math.max(listed.order, landedOrder.get(listed.identity) ?? listed.order));
			}
			return enforceLimit();
		},
		carried(sourceSequence: number, replacedIndexes: readonly number[], fromIntent: number, row: OwnMoveRow): void {
			for (const [position, item] of row.operations.entries()) {
				const intent = fromIntent + position;
				const sourceIndex = replacedIndexes[intent] ?? intent;
				const source = originKey({ sequence: sourceSequence, index: sourceIndex });
				const move = byCarrier.get(source);
				if (move === undefined) continue;
				if (!sameValue(move.operation, item.operation)) move.operation = item.operation;
				move.logicalTime = item.logicalTime;
				setCarrier(move, Object.freeze({ sequence: row.sequence, index: item.operationIndex }), row.epoch, "live");
			}
		},
		reached(sequence: number): void {
			for (const move of [...moves.values()])
				if (move.carrier !== undefined && move.carrier.sequence === sequence) remove(move, true);
		},
		installed(epoch: number, terminalThrough: number | null | undefined): void {
			carrierOrigins.clear();
			currentEpoch = epoch;
			for (const move of [...moves.values()]) {
				if (move.state !== "live" || move.carrier === undefined || move.epoch >= epoch) continue;
				if (terminalThrough === undefined) continue;
				if (terminalThrough !== null && move.carrier.sequence <= terminalThrough) remove(move, true);
				else setCarrier(move, move.carrier, move.epoch, "displaced");
			}
			pruneSettledOrigins();
			changes++;
		},
		reconcile({ epoch, ownCurrentRows, sources, plan, superseded }): readonly OwnMoveExit[] {
			const exits: OwnMoveExit[] = [];
			currentEpoch = epoch;
			const opening = !hydrated;
			hydrated = true;
			if (opening) {
				carrierOrigins.clear();
				settledOrigins.clear();
			}
			const entries = plan?.entries ?? [];
			const entryOf = new Map(entries.map((entry) => [entry.sourceSequence, entry] as const));
			const handBacks = plan?.handBacks ?? [];
			const reissueOrigins = plan?.reissueOrigins ?? [];
			type HandBackRecord = (typeof handBacks)[number];
			const rowOf = (record: HandBackRecord): number => record.rowSequence ?? record.sourceSequence;
			// By name (what a given-back move holds), and by the source row and intent (what a carrier leads to).
			const recordNamed = new Map(handBacks.map((record) => [handBackKey(record), record] as const));
			const recordOf = new Map(handBacks.map((record) => [`${rowOf(record)}:${record.intent}`, record] as const));
			const sourceOf = new Map(sources.map((source) => [source.authorSequence, source] as const));
			// A source's intent k is its operation of index intents[k].operationIndex (the same when unknown).
			const intentOf = (carrier: OwnMoveOrigin): number => {
				const found = sourceOf
					.get(carrier.sequence)
					?.intents.findIndex((intent) => intent.operationIndex === carrier.index);
				return found === undefined || found < 0 ? carrier.index : found;
			};
			const indexOf = (sequence: number, intent: number): number =>
				sourceOf.get(sequence)?.intents[intent]?.operationIndex ?? intent;
			// A replacement carries its source's intents that are signed again, in order (ownMoveReplacementIndexes):
			// an operation's position among them, and back.
			const replacedIndexes = (sequence: number): readonly number[] | undefined => {
				const source = sourceOf.get(sequence);
				return source === undefined ? undefined : ownMoveReplacementIndexes(source.intents, input.signedAgain);
			};
			type Place =
				| Readonly<{ kind: "row"; carrier: OwnMoveOrigin }>
				| Readonly<{ kind: "given-back"; key: string; operation: Readonly<Record<string, unknown>> }>
				| Readonly<{ kind: "expired" | "superseded" | "ended" }>;
			// Where the move carried by `start` is now: follows consumed hand-back records (to the reissue)
			// and replacement links (whole and chunked) to its newest row, or to its hand-back record, or to
			// the plan's end of it (the application's own expire policy: "expired"; committed or inherited).
			const locate = (start: OwnMoveOrigin): Place => {
				let carrier = start;
				for (let depth = 0; depth <= 64; depth++) {
					const record = recordOf.get(`${carrier.sequence}:${intentOf(carrier)}`);
					if (record !== undefined) {
						if (record.reissueSequence === null)
							return { kind: "given-back", key: handBackKey(record), operation: record.operation };
						carrier = Object.freeze({ sequence: record.reissueSequence, index: 0 });
						continue;
					}
					const entry = entryOf.get(carrier.sequence);
					if (entry === undefined) return { kind: "row", carrier };
					let next: OwnMoveOrigin | undefined;
					const indexes = replacedIndexes(carrier.sequence);
					const intent = indexes === undefined ? carrier.index : indexes.indexOf(carrier.index);
					// Its row was replaced without it: the application's expire policy ended it there.
					if (intent < 0 && (entry.replacementProgress !== undefined || entry.replacementSequence !== null))
						return { kind: "expired" };
					if (entry.replacementProgress !== undefined) {
						let from = 0;
						for (const chunk of entry.replacementProgress.chunks) {
							if (intent >= from && intent < chunk.throughIntent) {
								next = Object.freeze({ sequence: chunk.replacementSequence, index: intent - from });
								break;
							}
							from = chunk.throughIntent;
						}
					} else if (entry.replacementSequence !== null)
						next = Object.freeze({ sequence: entry.replacementSequence, index: intent });
					if (next !== undefined) {
						carrier = next;
						continue;
					}
					if (entry.disposition === "expire" && entry.sourceResolutionKind === "frontier") return { kind: "ended" };
					if (entry.disposition === "expire")
						return { kind: entry.handedBack?.reason === "superseded" ? "superseded" : "expired" };
					if (entry.disposition === "committed" || entry.disposition === "inherited") return { kind: "ended" };
					return { kind: "row", carrier };
				}
				return { kind: "row", carrier };
			};
			// A hydrated move's origin: back along replacement links and consumed records to its first row, or
			// to a reissued row whose consumed record a merge dropped (its reissueOrigins entry names the origin).
			const originBack = (carrier: OwnMoveOrigin): OwnMoveOrigin => {
				let at = carrier;
				for (let depth = 0; depth <= 64; depth++) {
					const known = carrierOrigins.get(originKey(at));
					if (known !== undefined) return known;
					const reissue = handBacks.find((record) => record.reissueSequence === at.sequence && at.index === 0);
					if (reissue !== undefined) {
						at = Object.freeze({ sequence: rowOf(reissue), index: indexOf(rowOf(reissue), reissue.intent) });
						continue;
					}
					const reissued =
						at.index === 0 ? reissueOrigins.find((entry) => entry.reissueSequence === at.sequence) : undefined;
					if (reissued !== undefined) return planOrigin(reissued.originSequence, at.sequence);
					let back: OwnMoveOrigin | undefined;
					for (const entry of entries) {
						const replaced = (position: number): OwnMoveOrigin =>
							Object.freeze({
								sequence: entry.sourceSequence,
								index: replacedIndexes(entry.sourceSequence)?.[position] ?? position,
							});
						if (entry.replacementProgress !== undefined) {
							let from = 0;
							for (const chunk of entry.replacementProgress.chunks) {
								if (chunk.replacementSequence === at.sequence) back = replaced(from + at.index);
								from = chunk.throughIntent;
							}
						} else if (entry.replacementSequence === at.sequence) back = replaced(at.index);
						if (back !== undefined) break;
					}
					if (back === undefined) return at;
					at = back;
				}
				return at;
			};
			// The rows recovered at open were read without the plan: each move takes the origin the plan gives it.
			if (opening)
				for (const move of [...moves.values()]) {
					if (move.carrier === undefined) continue;
					const origin = originBack(move.carrier);
					if (compareOrigin(origin, move.origin) === 0) continue;
					unindex(move);
					moves.delete(originKey(move.origin));
					if (!moves.has(originKey(origin)))
						add(origin, move.operation, move.logicalTime, move.carrier, move.epoch, move.state, move.handBack);
				}
			// Every own move that is still in the room's hands, by where it is.
			type Alive = Readonly<{
				carrier: OwnMoveOrigin | undefined;
				epoch: number | undefined;
				state: MoveState;
				operation: Readonly<Record<string, unknown>>;
				logicalTime: number | undefined;
				handBack: string | undefined;
			}>;
			const alive = new Map<string, Alive>();
			for (const row of ownCurrentRows)
				for (const item of row.operations) {
					const carrier = Object.freeze({ sequence: row.sequence, index: item.operationIndex });
					if (row.reached === true) {
						const identity = identityOf(item.operation);
						if (identity !== undefined) noteSettled(identity, originBack(carrier));
						continue;
					}
					alive.set(originKey(carrier), {
						carrier,
						epoch: row.epoch,
						state: "live",
						operation: item.operation,
						logicalTime: item.logicalTime,
						handBack: undefined,
					});
				}
			for (const source of sources)
				for (const item of source.intents) {
					const place = locate(Object.freeze({ sequence: source.authorSequence, index: item.operationIndex }));
					if (place.kind === "row" && place.carrier.sequence === source.authorSequence)
						alive.set(originKey(place.carrier), {
							carrier: place.carrier,
							epoch: source.epoch,
							state: "displaced",
							operation: item.operation,
							logicalTime: item.logicalTime,
							handBack: undefined,
						});
				}
			for (const record of handBacks)
				if (record.reissueSequence === null)
					alive.set(`hb:${handBackKey(record)}`, {
						carrier: undefined,
						epoch: undefined,
						state: "given-back",
						operation: record.operation,
						logicalTime: undefined,
						handBack: handBackKey(record),
					});
			const claimed = new Set<string>();
			for (const move of [...moves.values()]) {
				let place: Place | undefined;
				if (move.handBack !== undefined) {
					const record = recordNamed.get(move.handBack);
					if (record === undefined && plan !== null) {
						// The record left the plan. A merge drops a consumed record only after its reissue row
						// exists, and reissueOrigins names that row until the move settles; with neither, no
						// row offers the move again: it was declined (by a writer of the plan this ledger was
						// not told of). Never settled: it never lands.
						const reissued = reissueOrigins.find((entry) => entry.originSequence === move.origin.sequence);
						if (reissued === undefined) {
							remove(move, false);
							exits.push(
								Object.freeze({
									reason: "declined" as const,
									cause: "absent",
									operation: move.operation,
									origin: move.origin,
								})
							);
							continue;
						}
						place = locate(Object.freeze({ sequence: reissued.reissueSequence, index: 0 }));
					} else
						place =
							record === undefined
								? undefined
								: record.reissueSequence === null
									? { kind: "given-back", key: move.handBack, operation: record.operation }
									: locate(Object.freeze({ sequence: record.reissueSequence, index: 0 }));
				} else if (move.carrier !== undefined) place = locate(move.carrier);
				if (place?.kind === "expired" || place?.kind === "superseded") {
					remove(move, false);
					exits.push(Object.freeze({ reason: place.kind, operation: move.operation, origin: move.origin }));
					continue;
				}
				const key =
					place?.kind === "row"
						? originKey(place.carrier)
						: place?.kind === "given-back"
							? `hb:${place.key}`
							: undefined;
				const found = key === undefined || claimed.has(key) ? undefined : alive.get(key);
				if (key === undefined || found === undefined) {
					// Settled: admitted (in the base or creator-reached), committed or inherited.
					remove(move, true);
					continue;
				}
				claimed.add(key);
				if (!sameValue(move.operation, found.operation)) move.operation = found.operation;
				move.logicalTime = found.logicalTime ?? move.logicalTime;
				setCarrier(move, found.carrier, found.epoch ?? move.epoch, found.state, found.handBack);
			}
			// Hydration: a move the ledger does not hold yet (at open, or one it missed).
			for (const [key, found] of alive) {
				if (claimed.has(key)) continue;
				let origin: OwnMoveOrigin;
				if (found.carrier !== undefined) origin = originBack(found.carrier);
				else {
					const record = recordNamed.get(found.handBack ?? "") as HandBackRecord;
					const sequence = rowOf(record);
					origin = originBack(Object.freeze({ sequence, index: indexOf(sequence, record.intent) }));
					// A move given back again: its record names its origin when the walk back cannot reach it.
					const named = record.originSequence;
					if (named !== undefined && origin.sequence !== named) origin = planOrigin(named, sequence);
				}
				if (moves.has(originKey(origin))) continue;
				add(
					origin,
					found.operation,
					found.logicalTime ?? 0,
					found.carrier,
					found.epoch ?? 0,
					found.state,
					found.handBack
				);
			}
			if (opening)
				supersededHandBacks = new Set(
					[...(superseded ?? [])].filter((key) => {
						// A newer own move the ledger holds decides by itself: it may still be declined.
						const older = byHandBack.get(key);
						return (
							older !== undefined &&
							![...moves.values()].some(
								(move) => move.identity === older.identity && compareOrigin(move.origin, older.origin) > 0
							)
						);
					})
				);
			pruneSettledOrigins();
			changes++;
			exits.push(...enforceLimit());
			return Object.freeze(exits);
		},
		declined(handBack: OwnMoveHandBack, cause: string): readonly OwnMoveExit[] {
			const move = byHandBack.get(handBackKey(handBack));
			if (move === undefined || move.state !== "given-back") return Object.freeze([]);
			remove(move, false);
			return Object.freeze([
				Object.freeze({ reason: "declined" as const, cause, operation: move.operation, origin: move.origin }),
			]);
		},
		abandoned(sequence: number): readonly OwnMoveExit[] {
			const exits: OwnMoveExit[] = [];
			for (const move of [...moves.values()]) {
				if (move.carrier?.sequence !== sequence) continue;
				remove(move, false);
				exits.push(Object.freeze({ reason: "abandoned" as const, operation: move.operation, origin: move.origin }));
			}
			return Object.freeze(exits);
		},
		setPending(next: readonly OwnMovePending[]): void {
			const priorOf = new Map(pending.map((item) => [item.order, item] as const));
			pending = Object.freeze(
				[...next]
					.sort((left, right) => left.order - right.order)
					.map(({ order, operation, state }): Pending => {
						// The same move keeps its row, so an unchanged list changes no view.
						const prior = priorOf.get(order);
						const same = prior !== undefined && sameValue(prior.operation, operation) ? prior : undefined;
						if (same?.state === state) return same;
						return Object.freeze({
							order,
							operation,
							state,
							row: same?.row ?? overlayRow(operation, 0, `kept:${++pendingMarkers}`),
							identity: same === undefined ? identityOf(operation) : same.identity,
						});
					})
			);
			const orders = new Set(pending.map(({ order }) => order));
			for (const order of [...landed]) if (!orders.has(order)) landed.delete(order);
			const identities = new Set(pending.map(({ identity }) => identity));
			for (const identity of [...landedOrder.keys()]) if (!identities.has(identity)) landedOrder.delete(identity);
			changes++;
		},
		overlay(): OwnMoveOverlayView {
			if (cached === undefined || cached.changes !== changes) {
				const view = computeOverlay();
				const prior = cached?.view;
				// The same rows: the same view, so an unrelated change recomputes nothing after it.
				const same =
					prior !== undefined &&
					prior.rows.length === view.rows.length &&
					prior.rows.every((row, index) => row === view.rows[index] && prior.states[index] === view.states[index]);
				cached = Object.freeze({ changes, view: same && prior !== undefined ? prior : view });
			}
			return cached.view;
		},
	});
}
