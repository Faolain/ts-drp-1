import { expect, it } from "vitest";

// The snapshot pull inactivity bound loads through the import cycle snapshot-transfer -> v3-live ->
// creator-adoption -> creator-successor-transport. Entering the cycle at snapshot-transfer, as
// tests/track-x-successor-serving-gate-bounds.test.ts does, evaluates creator-successor-transport before
// snapshot-transfer's own body, so a module-top read of the bound there must not depend on
// snapshot-transfer having run. RED: this file fails to load with "Cannot access
// 'SNAPSHOT_PULL_INACTIVITY_MS' before initialization". snapshot-transfer is the only static import of
// the cycle, so it is the entry whatever order the import rules sort imports into.
import { SNAPSHOT_PULL_INACTIVITY_MS } from "../packages/node/src/snapshot-transfer.js";

it("the snapshot pull inactivity bound loads through the snapshot-transfer import cycle", async () => {
	const { CREATOR_MATERIAL_SESSION_IDLE_MS } = await import(
		"../packages/node/src/internal/creator-successor-transport.js"
	);
	expect(SNAPSHOT_PULL_INACTIVITY_MS).toBe(10_000);
	expect(CREATOR_MATERIAL_SESSION_IDLE_MS, "a member's idle serving session is evicted after the pull bound").toBe(
		SNAPSHOT_PULL_INACTIVITY_MS
	);
});
