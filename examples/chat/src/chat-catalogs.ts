import { openTrustedBlueprintCatalogBytes, type TrustedBlueprintCatalog } from "@ts-drp/blueprint-catalog/bytes";

import lifetimeMaterial from "./chat-catalog-material.json" with { type: "json" };
import sharedMaterial from "./chat-shared-catalog-material.json" with { type: "json" };
import sharesMaterial from "./chat-shares-catalog-material.json" with { type: "json" };
import v7Material from "./chat-v7-catalog-material.json" with { type: "json" };
import windowMaterial from "./chat-window-catalog-material.json" with { type: "json" };

/** One embedded single-blueprint catalog and its only blueprint digest. */
export interface ShippingChatCatalog {
	readonly catalog: TrustedBlueprintCatalog;
	readonly blueprintDigest: string;
}

/** New rooms sign v7. Older rooms always open their original signed catalog. */
export interface ShippingChatCatalogs {
	readonly v7: ShippingChatCatalog;
	readonly shared: ShippingChatCatalog;
	readonly shares: ShippingChatCatalog;
	readonly window: ShippingChatCatalog;
	readonly lifetime: ShippingChatCatalog;
}

interface CatalogMaterial {
	readonly catalogBytes: string;
	readonly assets: Readonly<Record<string, string>>;
}

function decodeBase64(value: string): Uint8Array {
	return Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
}

function openEmbedded(material: CatalogMaterial): ShippingChatCatalog {
	const catalog = openTrustedBlueprintCatalogBytes({
		catalogBytes: decodeBase64(material.catalogBytes),
		assets: Object.fromEntries(Object.entries(material.assets).map(([name, value]) => [name, decodeBase64(value)])),
	});
	const blueprintDigest = catalog.blueprintDigests[0];
	if (blueprintDigest === undefined || catalog.blueprintDigests.length !== 1)
		throw new TypeError("Chat requires its exact shipping catalogs");
	return Object.freeze({ catalog, blueprintDigest });
}

let opened: ShippingChatCatalogs | undefined;

/**
 * Opens (once) and returns the embedded catalogs.
 * @returns The new-room catalog and its predecessors.
 */
export function openShippingChatCatalogs(): ShippingChatCatalogs {
	opened ??= Object.freeze({
		v7: openEmbedded(v7Material),
		shared: openEmbedded(sharedMaterial),
		shares: openEmbedded(sharesMaterial),
		window: openEmbedded(windowMaterial),
		lifetime: openEmbedded(lifetimeMaterial),
	});
	return opened;
}
