import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

import { createSqliteAheDurableStore } from "../../../packages/storage-node/src/index.js";
import { createNodeDurableIssuanceStore } from "../../../packages/storage-node/src/issuance.js";
import { createNodeDurableLiveJournalStore } from "../../../packages/storage-node/src/live-journal.js";

export { mkdtempSync, tmpdir };
export function removeFixtureDirectory(directory: string): Promise<void> {
	return new Promise((resolve) => {
		rmSync(directory, { force: true, recursive: true });
		resolve();
	});
}
export function createFixtureAheStore(
	input: Parameters<typeof createSqliteAheDurableStore>[0]
): Promise<ReturnType<typeof createSqliteAheDurableStore>> {
	return new Promise((resolve) => resolve(createSqliteAheDurableStore(input)));
}
export function createFixtureIssuanceStore(
	input: Parameters<typeof createNodeDurableIssuanceStore>[0]
): Promise<ReturnType<typeof createNodeDurableIssuanceStore>> {
	return new Promise((resolve) => resolve(createNodeDurableIssuanceStore(input)));
}
export function createFixtureJournalStore(
	input: Parameters<typeof createNodeDurableLiveJournalStore>[0]
): Promise<ReturnType<typeof createNodeDurableLiveJournalStore>> {
	return new Promise((resolve) => resolve(createNodeDurableLiveJournalStore(input)));
}
