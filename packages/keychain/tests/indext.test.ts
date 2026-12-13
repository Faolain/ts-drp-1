import { describe, expect, test } from "vitest";

import { Keychain } from "../src/keychain.js";

describe("Keychain tests", () => {
	test("Should be able to start without a seed", async () => {
		const keychain = new Keychain();
		await keychain.start();
		expect(keychain.secp256k1PublicKey).toBeTruthy();
		expect(keychain.secp256k1PrivateKey).toHaveLength(32);
		await expect(keychain.signWithSecp256k1("data")).resolves.toBeTruthy();
	});

	test("Should be able to start with a seed", async () => {
		const keychain = new Keychain({ private_key_seed: "seed" });
		await keychain.start();
		expect(keychain.secp256k1PublicKey).toBeTruthy();
		expect(keychain.secp256k1PrivateKey).toHaveLength(32);
		expect(keychain.localAuthorId).toMatch(/^[0-9a-f]{64}$/u);
		await expect(keychain.signWithSecp256k1("data")).resolves.toBeTruthy();
		await expect(keychain.signWithLocalAuthor(new Uint8Array(32))).resolves.toHaveLength(64);
	});

	test("Should return 65 bytes signature for secp256k1", async () => {
		const keychain = new Keychain();
		await keychain.start();
		const signature = await keychain.signWithSecp256k1("data");
		expect(signature.length).toBe(65);
	});

	test("Should not be able to sign when the keychain is not started", async () => {
		const keychain = new Keychain();
		expect(() => keychain.secp256k1PublicKey).toThrowError("Secp256k1 private key not found");
		expect(() => keychain.secp256k1PrivateKey).toThrowError("Private key not found");
		await expect(keychain.signWithSecp256k1("data")).rejects.toThrowError("Private key not found");
	});
});
