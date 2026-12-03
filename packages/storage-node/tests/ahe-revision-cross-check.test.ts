import {
	AHE_BOUNDED_READ_LIMITS,
	type AheBoundedRecoveryRoleRead,
	type AheDurableStore,
	digestBlob,
	type ExpectedHead,
	parseGenerationId,
	parseStorageObjectId,
	type StorageObjectId,
} from "@ts-drp/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import type * as Revision from "../src/internal/sqlite-revision.js";

// Delta OQ2b debug mode (coordinator decision B, 2026-12-03): with TS_DRP_REVISION_CROSS_CHECK=1 every
// revision-proven answer is cross-checked by the whole read it replaces and refuses on divergence. A sound
// revision never diverges, so each case breaks the proof on purpose: a revision frozen to one text (the currency
// proof answers "unchanged" after a foreign write), and a memo that never forgets (a stale remembered role read).
const state = vi.hoisted(() => {
	process.env.TS_DRP_REVISION_CROSS_CHECK = "1";
	return { frozen: false };
});
vi.mock("../src/internal/sqlite-revision.js", async (importOriginal) => {
	const actual = await importOriginal<typeof Revision>();
	return {
		...actual,
		connectionRevision: (database: DatabaseSync): string =>
			state.frozen ? "frozen-revision" : actual.connectionRevision(database),
	};
});

const { createSqliteAheDurableStore } = await import("../src/index.js");
const { RevisionReadMemo } = await import("../src/internal/sqlite-revision.js");

type Result<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; reason: string; cause?: unknown }>;
type Store = AheDurableStore & {
	acquireBoundedRecoveryRoleRead(
		input: Readonly<{ objectId: StorageObjectId; limits: typeof AHE_BOUNDED_READ_LIMITS }>
	): Promise<Result<AheBoundedRecoveryRoleRead>>;
};

const directories: string[] = [];
const stores: Store[] = [];
afterEach(async () => {
	state.frozen = false;
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) await store.close();
	for (const selected of directories.splice(0)) rmSync(selected, { force: true, recursive: true });
});

function must<T>(result: Result<T>): T {
	if (!result.ok) throw new TypeError(`cross-check fixture failed: ${result.reason}`);
	return result.value;
}

const OBJECT = must(parseStorageObjectId(`cross-check:${"a".repeat(32)}`));
const PAYLOAD = new TextEncoder().encode("cross-check payload");

async function seeded(): Promise<{ store: Store; filename: string; digest: string }> {
	const selected = mkdtempSync(join(tmpdir(), "ts-drp-ahe-cross-check-"));
	directories.push(selected);
	const filename = join(selected, "store.sqlite");
	const store = createSqliteAheDurableStore({ filename }) as Store;
	stores.push(store);
	const generationId = must(parseGenerationId("a".repeat(64)));
	const digest = must(digestBlob(PAYLOAD));
	const head: ExpectedHead = { kind: "none", objectId: OBJECT };
	must(
		await store.beginGeneration({
			baseExpectedHead: head,
			closure: [{ byteLength: PAYLOAD.byteLength, digest }],
			generationId,
			objectId: OBJECT,
		})
	);
	must(await store.putCachedBlob({ bytes: PAYLOAD, digest, generationId, objectId: OBJECT }));
	must(await store.promoteReference({ digest, generationId, objectId: OBJECT }));
	must(await store.completeGeneration({ generationId, objectId: OBJECT }));
	must(await store.swapHead({ expectedHead: head, generationId, objectId: OBJECT }));
	return { store, filename, digest };
}

const acquire = (store: Store): Promise<Result<AheBoundedRecoveryRoleRead>> =>
	store.acquireBoundedRecoveryRoleRead({ objectId: OBJECT, limits: AHE_BOUNDED_READ_LIMITS });

function corrupt(filename: string, digest: string): void {
	const raw = new DatabaseSync(filename);
	try {
		const bytes = Uint8Array.from(PAYLOAD, (byte) => byte ^ 1);
		expect(raw.prepare("UPDATE blobs SET bytes=? WHERE digest=?").run(bytes, digest).changes).toBe(1);
	} finally {
		raw.close();
	}
}

it("a currency check proven by a broken revision refuses when the whole read diverges", async () => {
	const { store, filename, digest } = await seeded();
	state.frozen = true;
	const reader = must(await acquire(store));
	expect(must(await reader.checkCurrency())).toEqual({ kind: "current" });
	corrupt(filename, digest);
	const verdict = await reader.checkCurrency();
	expect(verdict).toMatchObject({ ok: false, reason: "SUBSTRATE_FAILURE" });
	expect(String((verdict as { cause?: unknown }).cause)).toContain("ROLE_REVISION_PROOF_DIVERGED");
	await reader.release();
});

it("a remembered role read from a memo that never forgets refuses when the whole read diverges", async () => {
	const { store, filename, digest } = await seeded();
	const first = must(await acquire(store));
	await first.release();
	vi.spyOn(RevisionReadMemo.prototype, "clear").mockImplementation(() => undefined);
	corrupt(filename, digest);
	const stale = await acquire(store);
	expect(stale).toMatchObject({ ok: false, reason: "SUBSTRATE_FAILURE" });
	expect(String((stale as { cause?: unknown }).cause)).toContain("REVISION_READ_DIVERGED");
});
