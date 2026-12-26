import {
	type AheBoundedRecoveryRoleStore,
	type AheDurableStore,
	digestBlob,
	parseGenerationId,
	parseStorageObjectId,
} from "@ts-drp/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { SqliteCrashCheckpoint } from "../src/internal/create-scaffold.js";
import { createInstrumentedSqliteAheDurableStore } from "../src/test-instrumentation.js";

// A whole generation is staged in one transaction: complete, or nothing of it.

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const clean of cleanup.splice(0).reverse()) await clean();
});

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false }>): T {
	if (!result.ok) throw new TypeError(`batch fixture failed: ${JSON.stringify(result)}`);
	return result.value;
}

const OBJECT = must(parseStorageObjectId(`staged-batch:${"a".repeat(32)}`));
const GENERATION = must(parseGenerationId("b".repeat(64)));
const BLOBS = ["first", "second"].map((text) => {
	const bytes = new TextEncoder().encode(text);
	return { bytes, digest: must(digestBlob(bytes)) };
});
const WHOLE = {
	objectId: OBJECT,
	generationId: GENERATION,
	baseExpectedHead: { kind: "none", objectId: OBJECT },
	closure: BLOBS.map(({ bytes, digest }) => ({ byteLength: bytes.byteLength, digest })),
	blobs: BLOBS,
	promotedDigests: BLOBS.map(({ digest }) => digest),
};

function open(observe?: (checkpoint: SqliteCrashCheckpoint) => void): {
	store: AheDurableStore;
	stage(input: object): Promise<Readonly<{ ok: boolean }>>;
} {
	const directory = mkdtempSync(join(tmpdir(), "ts-drp-staged-batch-"));
	const { store } = createInstrumentedSqliteAheDurableStore({ filename: join(directory, "store.sqlite") }, observe, {
		crashCheckpoints: "expanded",
	});
	cleanup.push(
		() => rmSync(directory, { force: true, recursive: true }),
		() => store.close()
	);
	return {
		store,
		stage: (input) =>
			(
				Reflect.get(store, Symbol.for("ts-drp.storage-browser.aheCommitStagedGenerationBatch")) as (
					input: object
				) => Promise<Readonly<{ ok: boolean }>>
			).call(store, input),
	};
}

const generations = async (store: AheDurableStore): Promise<readonly unknown[]> =>
	must(await (store as AheBoundedRecoveryRoleStore).readGenerationPage({ objectId: OBJECT, limit: 16 })).generations;

it("stages, completes and lets a generation be published", async () => {
	const { store, stage } = open();
	expect(await stage(WHOLE)).toMatchObject({
		ok: true,
		value: { generation: { generationId: GENERATION, state: "Complete" }, stepResults: Array(6).fill({ ok: true }) },
	});
	must(
		await store.swapHead({
			objectId: OBJECT,
			generationId: GENERATION,
			expectedHead: { kind: "none", objectId: OBJECT },
		})
	);
	expect(await generations(store)).toMatchObject([{ state: "Adopted" }]);
});

it("leaves nothing of a generation one step of which is refused, and takes it afterwards", async () => {
	const { store, stage } = open();
	expect(await stage({ ...WHOLE, blobs: BLOBS.slice(0, 1) })).toMatchObject({
		ok: false,
		failedStepKind: "promoteReference",
		failedStepIndex: 1,
	});
	expect(await generations(store)).toEqual([]);
	expect(await stage(WHOLE)).toMatchObject({ ok: true });
});

it("leaves nothing of a generation when it is cut off before the commit", async () => {
	let cut = true;
	const { store, stage } = open(({ operation, edge }) => {
		if (cut && operation === "completeGeneration" && edge === "before-commit") throw new Error("cut off");
	});
	expect(await stage(WHOLE).catch(() => ({ ok: false }))).toMatchObject({ ok: false });
	cut = false;
	expect(await generations(store).catch(() => [])).toEqual([]);
});
