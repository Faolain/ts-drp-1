/* eslint-disable @typescript-eslint/explicit-function-return-type -- Transparent fixture inference preserves the native capability signatures. */
import { expect } from "vitest";

import type { CHAT_ARCHIVE_OPERATION_LIMITS as OperationLimits } from "../../../examples/chat/src/archive-history.js";
import { minimumRollingArchiveBytes, rollingArchivePolicy } from "../../../packages/storage/src/archive-retention.js";
import type { readArchive } from "../canvas-chat-lull/creator-archive-room.js";

// A real Chat creator's room on SQLite whose archive has the smallest budget a rolling archive may have.

/** The shipped limits with a small append, so that a small budget is a valid one. */
export const SMALL: typeof OperationLimits = Object.freeze({
	maxArtifactBytes: 8192,
	maxAppendArtifacts: 64,
	maxAppendEncodedBytes: 8192,
	maxControlBytes: 16_384,
	maxReadPageEntries: 64,
	maxReadPageBytes: 4_194_304,
	maxReadHandles: 4,
	maxQueuedCalls: 16,
});
export const BUDGET = minimumRollingArchiveBytes(SMALL);
export const ROLLING = { ...rollingArchivePolicy(SMALL, BUDGET), chatFormat: "v7" as const };
export const sentIn = (epoch: number) => [`m-0-${epoch}-0`, `m-0-${epoch}-1`];
/** The messages of the newest epochs an archive kept, all of them and nothing else. */
export function expectNewest(read: Awaited<ReturnType<typeof readArchive>>, epochs: number): void {
	const first = read.epochs[0];
	expect(read.epochs).toEqual(Array.from({ length: epochs - first }, (_, index) => first + index));
	expect(read.messages).toEqual(read.epochs.flatMap(sentIn).sort());
}
export const refusalOf = (work: Promise<unknown>) =>
	work.then(
		() => undefined,
		(error: unknown) => error
	);
