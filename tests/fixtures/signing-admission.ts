import type { SigningNativeAdmissionFactory } from "@ts-drp/protocol-v3/internal/seal-signing-request";

// Codec tests own no durable store. Exercise real, scoped, single-use signing
// requests and check the keychain holds admission across the signature. Storage
// exclusion and crash recovery have separate native integration tests.
export const nativePremise: SigningNativeAdmissionFactory = () => {
	let checks = 0;
	return Promise.resolve({
		check(): Promise<void> {
			if (checks >= 2) throw new Error("unexpected signing admission check");
			checks++;
			return Promise.resolve();
		},
		release(): Promise<void> {
			if (checks !== 2) throw new Error("signing admission must bracket the signature");
			checks++;
			return Promise.resolve();
		},
	});
};
