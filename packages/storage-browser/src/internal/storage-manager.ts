/**
 * Sole internal accessor for the same-realm browser `StorageManager`.
 * Keeps `navigator.storage` single-owned inside `@ts-drp/storage-browser`.
 */
export function readBrowserStorageManager(): StorageManager | undefined {
	return globalThis.navigator?.storage;
}
