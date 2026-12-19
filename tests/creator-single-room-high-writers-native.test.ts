import { expect, it } from "vitest";

import { LARGE_ROOM_ORDINARY_PROOF_BYTES } from "../packages/node/src/internal/creator-capacity.js";
import {
	R10_MAINTENANCE_PROOF_LIMIT_BYTES,
	runR10Subprocess,
} from "../scripts/production-hardening/phase-6c-r-64writer-endurance.mjs";

it.each([128, 256])(
	"rolls one %i-writer SQLite room and reopens its creator",
	async (writers) => {
		const result = await runR10Subprocess({
			writers,
			mode: "single",
			singleRoomRollover: true,
			storageLayout: "room-database",
		});
		console.info("single-room rollover", result);
		expect(result).toMatchObject({ writers, totalMovesAdmitted: writers, epoch: 1, proofExhaustions: 0 });
		expect(result.peakOrdinaryProofBytes).toBeGreaterThan(0);
		expect(result.peakOrdinaryProofBytes).toBeLessThanOrEqual(LARGE_ROOM_ORDINARY_PROOF_BYTES);
		expect(result.peakMaintenanceProofBytes).toBeGreaterThan(0);
		expect(result.peakMaintenanceProofBytes).toBeLessThanOrEqual(R10_MAINTENANCE_PROOF_LIMIT_BYTES);
		expect(result.unionBytes).toBeGreaterThan(result.frontierBytes);
		expect(result.frontierBytes).toBeGreaterThan(0);
		expect(result.frontierBytes).toBeLessThan(64 * writers);
		expect(result.snapshotBytes).toBeGreaterThan(0);
		expect(result.snapshotBytes).toBeLessThan(result.canonicalSnapshotBytes);
		expect(result.peakWrites).toBeGreaterThan(0);
		expect(result.peakWrites).toBeLessThanOrEqual(2048);
	},
	720_000
);
