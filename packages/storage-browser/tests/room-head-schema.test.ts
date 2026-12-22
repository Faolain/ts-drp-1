import "fake-indexeddb/auto";
import { expect, it } from "vitest";

import { createBrowserRoomHeadAuthority } from "../src/room-head.js";

function request<T>(r: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		r.onsuccess = (): void => resolve(r.result);
		r.onerror = (): void => reject(r.error);
	});
}

it("reopens a version-1 floor without changing its image or schema", async () => {
	const databaseName = crypto.randomUUID();
	const scope = { objectId: "room", pinnedGenesisAnchorDigest: "0".repeat(64) };
	const stable = { objectId: scope.objectId, epoch: 0, currentAnchorDigest: scope.pinnedGenesisAnchorDigest };
	const authority = await createBrowserRoomHeadAuthority({ databaseName, initialization: { kind: "create" } });
	const before = await authority.create({ scope, stable }).finally(() => authority.close());
	expect(before.ok).toBe(true);
	const reopened = await createBrowserRoomHeadAuthority({ databaseName, initialization: { kind: "reopen" } });
	try {
		expect(await reopened.read({ scope })).toEqual(before);
	} finally {
		await reopened.close();
	}
	const db = await request(indexedDB.open(databaseName));
	try {
		expect(db.version).toBe(1);
		expect([...db.objectStoreNames]).toEqual(["floor"]);
	} finally {
		db.close();
	}
});
