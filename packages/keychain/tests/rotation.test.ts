import { expect, it } from "vitest";

import { acquireFinalitySigningExclusion } from "../src/finality.js";
import { Keychain } from "../src/keychain.js";
import { verifyAuthorRotation } from "../src/rotation.js";

const scope = { objectId: "room", epoch: 4 };
it("retires old custody, preserves transport and verifies immutable history", async () => {
	const keys = new Keychain({ private_key_seed: "first" });
	await keys.start();
	const transport = keys.secp256k1PublicKey;
	const old = keys.localAuthorId;
	const raw = (keys as unknown as { _localAuthorPrivateKey: { raw: Uint8Array } })._localAuthorPrivateKey.raw;
	const signer = await keys.acquireLocalAuthorFinalitySigner();
	const first = await keys.rotation.rotate(scope);
	expect(raw.every((byte) => byte === 0)).toBe(true);
	await expect(acquireFinalitySigningExclusion({ signer })).rejects.toThrow("finality signer is retired");
	expect(await keys.acquireLocalAuthorFinalitySigner()).not.toBe(signer);
	expect(first.oldPublicKey).toBe(old);
	expect(first.newPublicKey).toBe(keys.localAuthorId);
	expect(keys.secp256k1PublicKey).toBe(transport);
	const second = await keys.rotation.rotate({ ...scope, epoch: 5 });
	expect(second.oldPublicKey).toBe(first.newPublicKey);
	expect(second.nonce).not.toBe(first.nonce);
	await keys.stop();
	expect(keys.rotation.history()).toEqual([first, second]);
	expect(Object.isFrozen(first)).toBe(true);
	for (const entry of keys.rotation.history()) expect(await verifyAuthorRotation(entry, entry)).toBe(true);
	for (const patch of [
		{ timestamp: first.timestamp + 1 },
		{ nonce: second.nonce },
		{ newPublicKey: second.newPublicKey },
		{ signature: second.signature },
		{ objectId: "other" },
		{ epoch: 5 },
	]) {
		expect(await verifyAuthorRotation({ ...first, ...patch }, scope)).toBe(false);
	}
	await expect(keys.start()).rejects.toThrow();
});
it("fails closed on self rotation and shutdown during generation", async () => {
	const seed = new Uint8Array(32).fill(7);
	const keys = new Keychain({ private_key_seed: "peer", local_author_seed: seed });
	await keys.start();
	await expect(keys.rotation.rotate(scope, seed)).rejects.toThrow();
	const pending = keys.rotation.rotate(scope);
	await keys.stop();
	await expect(pending).rejects.toThrow();
	expect(keys.rotation.history()).toEqual([]);
	expect(() => keys.localAuthorId).toThrow();
});
