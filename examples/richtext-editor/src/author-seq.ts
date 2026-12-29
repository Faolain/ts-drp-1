/** One number per UTF-16 code unit or formatting edit. A room must reopen before exceeding its reservation. */
export const AUTHOR_SEQ_COUNT = 2 ** 27;

// Above the old time-based floors. If an identity is restored without its reservation database, avoid
// deterministically restarting it at the same number. Only a shared, intact database guarantees exclusion.
function firstFloor(): number {
	const [high, low] = crypto.getRandomValues(new Uint32Array(2));
	return 2 ** 50 + (high % 2 ** 19) * 2 ** 32 + low;
}

/**
 * An edit can reach peers before the room has saved it. Reserve its numbers independently of the room,
 * serializing concurrent openings by author and waiting for durable commit before allowing any edits.
 * @param author - The authenticated local writer.
 * @returns The first number reserved for this opening.
 */
export async function reserveAuthorSeqFloor(author: string): Promise<number> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const open = indexedDB.open("ts-drp-richtext-author-seq", 1);
		open.onupgradeneeded = (): void => {
			open.result.createObjectStore("next");
		};
		open.onsuccess = (): void => resolve(open.result);
		open.onerror = (): void => reject(open.error ?? new Error("Could not open rich-text author sequence database"));
	});
	try {
		return await new Promise<number>((resolve, reject) => {
			const tx = db.transaction("next", "readwrite", { durability: "strict" });
			const store = tx.objectStore("next");
			const request = store.get(author);
			let first: number;
			tx.onabort = (): void => reject(tx.error ?? new Error("Invalid or exhausted rich-text author sequence"));
			tx.oncomplete = (): void => resolve(first);
			request.onsuccess = (): void => {
				const value: unknown = request.result === undefined ? firstFloor() : request.result;
				if (
					typeof value !== "number" ||
					!Number.isSafeInteger(value) ||
					value < 0 ||
					value > Number.MAX_SAFE_INTEGER - AUTHOR_SEQ_COUNT
				) {
					tx.abort();
					return;
				}
				first = value;
				store.put(first + AUTHOR_SEQ_COUNT, author);
			};
		});
	} finally {
		db.close();
	}
}
