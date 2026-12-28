import "fake-indexeddb/auto";
import { beforeAll, expect, it, vi } from "vitest";

import { openGenuineCreatorAdoptionFixture } from "./fixtures/phase-6a-v3/creator-adoption-contract.js";
import {
	publishStagedCreatorSuccessorAdoption,
	stageCreatorSuccessorAdoption,
} from "../packages/node/src/creator-adoption-stage.js";

beforeAll(() => {
	Object.defineProperty(navigator, "storage", {
		configurable: true,
		value: Object.freeze({ estimate: () => Promise.resolve({ quota: 1_000_000_000_000, usage: 0 }) }),
	});
});

it("reads each distinct content-addressed blob once per fresh adoption observation", async () => {
	const fixture = await openGenuineCreatorAdoptionFixture();
	const { aheBackend, proposed, current } = fixture.evidence;
	try {
		const { handle, catalog } = fixture;
		const verified = await fixture.modules.verifyCreatorSuccessorAdoption({ handle, catalog });
		if (!verified.ok) throw new Error(verified.kind);
		const reads = vi.spyOn(aheBackend, "getBlob");
		const heads = vi.spyOn(aheBackend, "recoverActiveGeneration");
		const staged = await stageCreatorSuccessorAdoption({ handle, intent: verified.intent });
		expect(staged.ok).toBe(true);
		const result = await aheBackend.readGenerationPage({ objectId: current.head.objectId, limit: 128 });
		if (!result.ok) throw new Error(result.reason);
		const completed = result.value.generations.find(({ state }) => state === "Complete");
		if (!completed) throw new Error("missing completed successor");
		const published = await publishStagedCreatorSuccessorAdoption({ handle, capability: staged.capability });
		expect(published.ok).toBe(true);

		const pending = [...new Set([...current.references, ...proposed.references].map(({ digest }) => digest))];
		const full = [...new Set([...pending, ...completed.closure.map(({ digest }) => digest)])];
		expect(heads).toHaveBeenCalledTimes(5);
		const starts = heads.mock.invocationCallOrder;
		for (const [index, expected] of [pending, full, pending, full, full].entries()) {
			const observed = reads.mock.calls
				.filter((_, i) => {
					const position = reads.mock.invocationCallOrder[i];
					return position > starts[index] && position < (starts[index + 1] ?? Infinity);
				})
				.map(([digest]) => digest);
			expect(observed.sort()).toEqual([...expected].sort());
		}
	} finally {
		vi.restoreAllMocks();
		await fixture.close();
	}
});

it("refuses publication when a previously verified blob changes after staging", async () => {
	const fixture = await openGenuineCreatorAdoptionFixture();
	try {
		const { handle, catalog } = fixture;
		const verified = await fixture.modules.verifyCreatorSuccessorAdoption({ handle, catalog });
		if (!verified.ok) throw new Error(verified.kind);
		const staged = await stageCreatorSuccessorAdoption({ handle, intent: verified.intent });
		expect(staged.ok).toBe(true);
		const { cutValueRef } = fixture.evidence.closeResult;
		fixture.controls.blobOverrides.set(cutValueRef.digest, new Uint8Array(cutValueRef.byteLength));
		fixture.controls.aheOperationCounts.clear();
		expect(await publishStagedCreatorSuccessorAdoption({ handle, capability: staged.capability })).toMatchObject({
			ok: false,
			kind: "chain-invalid",
		});
		expect(fixture.controls.aheOperationCounts.has("swapHead")).toBe(false);
	} finally {
		await fixture.close();
	}
});
