import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCanonical, hashDomain } from "@ts-drp/canonical";

import type { AuthoritySet, AuthoritySignature } from "./types.js";

const DIGEST_HEX_RE = /^[0-9a-f]{64}$/u;
const IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const OBJECT_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/u;

export function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) {
		out += byte.toString(16).padStart(2, "0");
	}
	return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
	if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-f]*$/u.test(hex)) return null;
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.byteLength; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

export function isDigestHex(value: unknown): value is string {
	return typeof value === "string" && DIGEST_HEX_RE.test(value);
}

export function isValidIdentifier(value: unknown): value is string {
	return typeof value === "string" && IDENTIFIER_RE.test(value);
}

export function isValidObjectId(value: unknown): value is string {
	return typeof value === "string" && OBJECT_ID_RE.test(value);
}

export function copyBytes(bytes: Uint8Array): Uint8Array {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy;
}

export function canonicalDomainHashBytes(domain: string, payload: unknown): Uint8Array {
	const encoded = encodeCanonical(payload);
	return hashDomain(domain, encoded);
}

export function canonicalDomainHashHex(domain: string, payload: unknown): string {
	return bytesToHex(canonicalDomainHashBytes(domain, payload));
}

export function signDomainPayload(domain: string, payload: unknown, secretKey: Uint8Array): Uint8Array {
	if (!(secretKey instanceof Uint8Array) || secretKey.byteLength !== 32) {
		throw new TypeError("Ed25519 secretKey must be a 32-byte Uint8Array");
	}
	const digest = canonicalDomainHashBytes(domain, payload);
	return copyBytes(ed25519.sign(digest, secretKey));
}

export function verifyDomainPayload(
	domain: string,
	payload: unknown,
	signature: Uint8Array,
	publicKey: Uint8Array
): boolean {
	if (
		!(signature instanceof Uint8Array) ||
		signature.byteLength !== 64 ||
		!(publicKey instanceof Uint8Array) ||
		publicKey.byteLength !== 32
	) {
		return false;
	}
	try {
		const digest = canonicalDomainHashBytes(domain, payload);
		return ed25519.verify(copyBytes(signature), digest, copyBytes(publicKey), { zip215: false });
	} catch {
		return false;
	}
}

function isNonNullRecord(value: unknown): boolean {
	return typeof value === "object" && value !== null;
}

export function validateAuthoritySet(authority: AuthoritySet): string | null {
	if (!isNonNullRecord(authority)) return "invalid-authority-set";
	if (authority.profile !== "creator-certified" && authority.profile !== "bft-quorum") {
		return "invalid-authority-profile";
	}
	if (!Array.isArray(authority.signers) || authority.signers.length === 0) {
		return "empty-authority-signers";
	}
	if (!Number.isSafeInteger(authority.quorum) || authority.quorum < 1 || authority.quorum > authority.signers.length) {
		return "invalid-authority-quorum";
	}
	if (authority.profile === "creator-certified" && (authority.signers.length !== 1 || authority.quorum !== 1)) {
		return "creator-certified-requires-single-signer";
	}
	const seenIds = new Set<string>();
	const seenKeys = new Set<string>();
	for (const signer of authority.signers) {
		if (!isNonNullRecord(signer)) return "invalid-signer-entry";
		if (!isValidIdentifier(signer.id)) return "invalid-signer-id";
		if (!(signer.publicKey instanceof Uint8Array) || signer.publicKey.byteLength !== 32) {
			return "invalid-signer-public-key";
		}
		if (seenIds.has(signer.id)) return "duplicate-signer-id";
		seenIds.add(signer.id);
		const keyHex = bytesToHex(signer.publicKey);
		if (seenKeys.has(keyHex)) return "duplicate-signer-public-key";
		seenKeys.add(keyHex);
	}
	return null;
}

export function verifyQuorumSignatures(
	domain: string,
	payload: unknown,
	signatures: readonly AuthoritySignature[],
	authority: AuthoritySet
):
	| { readonly ok: true; readonly verifiedSigners: readonly string[] }
	| { readonly ok: false; readonly reason: string } {
	const authorityError = validateAuthoritySet(authority);
	if (authorityError !== null) return { ok: false, reason: authorityError };
	if (!Array.isArray(signatures) || signatures.length < authority.quorum) {
		return { ok: false, reason: "insufficient-quorum-signatures" };
	}
	const signerMap = new Map<string, Uint8Array>();
	for (const signer of authority.signers) {
		signerMap.set(signer.id, signer.publicKey);
	}
	const seen = new Set<string>();
	const verifiedSigners: string[] = [];
	for (const entry of signatures) {
		if (!isNonNullRecord(entry)) return { ok: false, reason: "invalid-signature-entry" };
		if (!isValidIdentifier(entry.signerId)) return { ok: false, reason: "invalid-signature-signer-id" };
		if (seen.has(entry.signerId)) return { ok: false, reason: "duplicate-quorum-signer" };
		const publicKey = signerMap.get(entry.signerId);
		if (publicKey === undefined) return { ok: false, reason: "unknown-quorum-signer" };
		if (!verifyDomainPayload(domain, payload, entry.signature, publicKey)) {
			return { ok: false, reason: "invalid-quorum-signature" };
		}
		seen.add(entry.signerId);
		verifiedSigners.push(entry.signerId);
	}
	if (verifiedSigners.length < authority.quorum) {
		return { ok: false, reason: "insufficient-quorum-signatures" };
	}
	return { ok: true, verifiedSigners };
}
