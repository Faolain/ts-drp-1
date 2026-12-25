/**
 * After a migration the source room stays open beside its target in the same page: its plane keeps
 * replaying retained history to members that are not redirected yet and appending the rows that still
 * reach it, while the target holds custody of the source's stores for its recovery dependencies and its
 * unsettled work. Both take the source stores' single native read reservation, and the store refuses the
 * second one (NATIVE_READ_RESERVATION_BUSY). Each plane serializes only its own work, so the two take
 * turns here.
 *
 * A custody announces itself at once and waits for the plane's turns under way; a plane's turn waits
 * until no custody is announced. Custodies never wait for each other, nor a plane's turns (the store's
 * own exclusion still applies there), and neither side waits while it holds one of these reservations.
 */
interface Turns {
	readonly plane: Set<Promise<void>>;
	readonly custodies: Set<Promise<void>>;
}
const turnsOf = new WeakMap<object, Turns>();

function turnsFor(journal: object): Turns {
	const existing = turnsOf.get(journal);
	if (existing !== undefined) return existing;
	const created: Turns = { plane: new Set(), custodies: new Set() };
	turnsOf.set(journal, created);
	return created;
}

function enter(entries: Set<Promise<void>>): () => void {
	let leave!: () => void;
	const entry = new Promise<void>((resolve) => {
		leave = resolve;
	});
	entries.add(entry);
	return () => {
		entries.delete(entry);
		leave();
	};
}

/**
 * Takes the turn of a target's custody over its migration source.
 * @param sourceJournal - The source room's live journal store, which both planes hold.
 * @returns Ends the turn; call it once the reservations are released.
 */
export async function enterMigrationSourceCustody(sourceJournal: object): Promise<() => void> {
	const turns = turnsFor(sourceJournal);
	const leave = enter(turns.custodies);
	await Promise.all(turns.plane);
	return leave;
}

/**
 * Takes the turn of a plane's own reservation of its stores.
 * @param journal - The plane's live journal store.
 * @returns Ends the turn; call it once the reservations are released.
 */
export async function enterSourcePlaneTurn(journal: object): Promise<() => void> {
	const turns = turnsFor(journal);
	while (turns.custodies.size > 0) await Promise.all(turns.custodies);
	return enter(turns.plane);
}
