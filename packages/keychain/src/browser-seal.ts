import type { Ed25519PrivateKey } from "@libp2p/interface";

import type { FinalitySigner, LocalFinalitySigningCustody } from "./finality.js";

export interface FinalitySignerState {
	privateKey: Ed25519PrivateKey | undefined;
	webCryptoKey: CryptoKey | undefined;
	readonly publicKey: Uint8Array;
	readonly localCustody?: LocalFinalitySigningCustody;
	readonly execution: {
		readonly pending: Set<Promise<Uint8Array>>;
		exclusion: object | undefined;
		retired: boolean;
		retirement: Promise<void> | undefined;
	};
}

const browserSigners = new WeakMap<FinalitySigner, FinalitySignerState>();

/**
 * Mints a seal-only capability without fallback signing or author privileges.
 * @param key - Non-extractable Ed25519 private key.
 * @param publicKey - Raw verification key.
 * @returns Opaque finality signer.
 */
export function mintBrowserSealSigner(key: CryptoKey, publicKey: Uint8Array): FinalitySigner {
	if (
		key.type !== "private" ||
		key.extractable !== false ||
		key.algorithm.name !== "Ed25519" ||
		!key.usages.includes("sign") ||
		publicKey.length !== 32
	)
		throw new Error("STORAGE_LOSS");
	const signer = Object.freeze({}) as FinalitySigner;
	browserSigners.set(signer, {
		privateKey: undefined,
		webCryptoKey: key,
		publicKey: Uint8Array.from(publicKey),
		execution: { pending: new Set(), exclusion: undefined, retired: false, retirement: undefined },
	});
	return signer;
}

/**
 * Resolves a browser capability only for registered seal requests.
 * @param signer - Opaque signer.
 * @returns Private state for this module’s own capabilities.
 */
export function resolveBrowserSealSigner(signer: FinalitySigner): FinalitySignerState | undefined {
	return browserSigners.get(signer);
}
