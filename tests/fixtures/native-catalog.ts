import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import chat from "../../examples/chat/src/chat-catalog-material.json";

/**
 * Write the compiler output for both native owners and process-death children.
 * @param directories - Test-owned roots removed on teardown.
 * @param material - The original catalog and its exact base64 assets.
 * @returns The selected catalog's directory for the regular trusted catalog reader.
 */
export function materializeCatalog(
	directories: Set<string>,
	material: { catalogBytes: string; assets: Record<string, string> }
): string {
	const directory = mkdtempSync(join(tmpdir(), "native-catalog-"));
	directories.add(directory);
	writeFileSync(join(directory, "catalog.bin"), Buffer.from(material.catalogBytes, "base64"));
	for (const [name, encoded] of Object.entries(material.assets)) {
		writeFileSync(join(directory, name), Buffer.from(encoded, "base64"));
	}
	return directory;
}

/** Use the nightly override when supplied, otherwise the shipped v3 Chat catalog.
 * @param directories - Only the temporary catalog is owned by this test.
 * @returns A directory suitable for the regular trusted reader.
 */
export function shippingChatCatalogDirectory(directories: Set<string>): string {
	return process.env.SHIPPING_CHAT_CATALOG_DIR ?? materializeCatalog(directories, chat);
}
