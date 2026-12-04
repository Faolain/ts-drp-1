/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc, jsdoc/require-param, jsdoc/require-returns -- plain Node ESM evidence fixture (no TypeScript syntax); its shapes are checked by the differential test */
// Differential corpus of acceptance profile ts-drp-ed25519-acceptance-v2 (governed evidence; see
// docs/protocol/ed25519-acceptance-profile-v3-successor-v2.md). Every case is { group, sig, msg, pub } with Uint8Array
// fields. Sources: Wycheproof ed25519_test.json (Apache-2.0), djb's sign.input as shipped in @noble/curves' test vectors
// (vectors.txt; lines 1-3 are RFC 8032 section 7.1 TEST 1-3), ZIP 215 (hdevalence/ed25519consensus), "Taming the many
// EdDSAs" edge cases (edge-cases.json), generated malleations over keys the corpus holds, and a random fuzz.
import { ed25519 } from "@noble/curves/ed25519.js";
import { createHash, createPrivateKey, createPublicKey, sign as nodeSign, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const P = 2n ** 255n - 19n;
export const L = 2n ** 252n + 27742317777372353535851937790883648493n;

const here = import.meta.dirname;
const hex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const Point = ed25519.Point;
const B = Point.BASE;
const T8 = Point.fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a");
export const TORSION = Array.from({ length: 8 }, (_, k) => (k === 0 ? Point.ZERO : T8.multiplyUnsafe(BigInt(k))));

const leBytes = (value, length = 32) => {
	const out = new Uint8Array(length);
	for (let index = 0; index < length; index++) {
		out[index] = Number(value & 0xffn);
		value >>= 8n;
	}
	if (value !== 0n) throw new RangeError("E1_LE_OVERFLOW");
	return out;
};
const leNumber = (bytes) => {
	let value = 0n;
	for (let index = bytes.length - 1; index >= 0; index--) value = (value << 8n) | BigInt(bytes[index]);
	return value;
};
const mod = (value, m) => ((value % m) + m) % m;
const challenge = (R, A, msg) => mod(leNumber(createHash("sha512").update(R).update(A).update(msg).digest()), L);
const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
};

/**
 * A key we hold: secret scalar a, A = aB.
 */
export function key(seed = randomBytes(32)) {
	const extended = ed25519.utils.getExtendedPublicKey(Uint8Array.from(seed));
	return { seed: Uint8Array.from(seed), a: extended.scalar, A: extended.point, pub: extended.pointBytes };
}

/**
 * A signature with a chosen R point (r known) over chosen public-key bytes; S may be left unreduced.
 * @param root0.a
 * @param root0.pubBytes
 * @param root0.msg
 * @param root0.r
 * @param root0.torsionR
 * @param root0.Rbytes
 * @param root0.sPlus
 */
export function craft({
	a,
	pubBytes,
	msg,
	r = mod(leNumber(randomBytes(64)), L),
	torsionR = Point.ZERO,
	Rbytes,
	sPlus = 0n,
}) {
	const R = Rbytes ?? B.multiplyUnsafe(r).add(torsionR).toBytes();
	const k = challenge(R, pubBytes, msg);
	const S = mod(r + k * a, L) + sPlus;
	return concat(R, leBytes(S));
}

export function wycheproof() {
	const doc = JSON.parse(readFileSync(join(here, "ed25519_test.json"), "utf8"));
	const out = [];
	for (const group of doc.testGroups)
		for (const test of group.tests)
			out.push({
				group: `wycheproof:${test.result}`,
				sig: hex(test.sig),
				msg: hex(test.msg),
				pub: hex(group.publicKey.pk),
				expected: test.result,
				id: `tc${test.tcId}`,
			});
	return out;
}

/** djb's sign.input (noble's vectors.txt): sk||pk : pk : msg : sig||msg. Lines 1-3 are RFC 8032 section 7.1 TEST 1-3. */
export function signInput() {
	const out = [];
	for (const line of readFileSync(join(here, "vectors.txt"), "utf8").split("\n")) {
		if (!line.trim()) continue;
		const [, pk, msg, sigMsg] = line.split(":");
		out.push({ group: "sign.input", sig: hex(sigMsg.slice(0, 128)), msg: hex(msg), pub: hex(pk) });
	}
	return out;
}

export const RFC8032 = [
	// RFC 8032 section 7.1 TEST 1, 2, 3 (public key, message, signature).
	{
		pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
		msg: "",
		sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
	},
	{
		pub: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
		msg: "72",
		sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
	},
	{
		pub: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
		msg: "af82",
		sig: "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
	},
].map((v) => ({ group: "rfc8032", sig: hex(v.sig), msg: hex(v.msg), pub: hex(v.pub) }));

export function zip215() {
	// ZIP 215 vectors (hdevalence/ed25519consensus): every case signs the message "Zcash".
	const msg = Uint8Array.from(Buffer.from("Zcash"));
	return JSON.parse(readFileSync(join(here, "zip215.json"), "utf8")).map((v, index) => ({
		group: "zip215",
		sig: hex(v.sig_bytes),
		msg,
		pub: hex(v.vk_bytes),
		id: `z${index}`,
	}));
}

export function edgeCases() {
	return JSON.parse(readFileSync(join(here, "edge-cases.json"), "utf8")).map((v, index) => ({
		group: "edge-cases",
		sig: hex(v.signature),
		msg: hex(v.message),
		pub: hex(v.pub_key),
		id: `e${index}`,
	}));
}

/** Encodings with y in [0, 19): their y + p twins are the only non-canonical y < 2^255 encodings. */
export function nonCanonicalTwins() {
	const out = [];
	for (let y = 0n; y < 19n; y++)
		for (const sign of [0, 1]) {
			const canonical = leBytes(y);
			canonical[31] |= sign << 7;
			const twin = leBytes(y + P);
			twin[31] |= sign << 7;
			let decodes = false;
			try {
				Point.fromBytes(canonical, true);
				decodes = true;
			} catch {
				decodes = false;
			}
			out.push({ y, sign, canonical, twin, decodes });
		}
	return out;
}

/**
 * Generated malleations over keys we hold.
 */
export function malleations(count = 64) {
	const out = [];
	const twins = nonCanonicalTwins();
	for (let i = 0; i < count; i++) {
		const { a, A, pub } = key();
		const msg = randomBytes(i % 70);
		const valid = craft({ a, pubBytes: pub, msg });
		out.push({ group: "gen:valid", sig: valid, msg, pub });
		// Non-canonical S: S + L and S + 2L, S + 15L when they fit in 256 bits.
		for (const n of [1n, 2n, 15n]) {
			const S = leNumber(valid.slice(32)) + n * L;
			if (S < 1n << 256n) out.push({ group: "gen:S+nL", sig: concat(valid.slice(0, 32), leBytes(S)), msg, pub });
		}
		// Mixed-order R: R = rB + T (T of order 2, 4, 8); cofactored-valid, cofactorless-invalid.
		for (let j = 1; j < 8; j++)
			out.push({ group: "gen:mixed-R", sig: craft({ a, pubBytes: pub, msg, torsionR: TORSION[j] }), msg, pub });
		// Small-order R: R = T (r = 0), S = k a.
		for (let j = 0; j < 8; j++)
			out.push({
				group: "gen:small-R",
				sig: craft({ a, pubBytes: pub, msg, Rbytes: TORSION[j].toBytes(), r: 0n }),
				msg,
				pub,
			});
		// Mixed-order A: A' = aB + T; S = r + k a with k over A' bytes.
		for (let j = 1; j < 8; j++) {
			const mixed = A.add(TORSION[j]).toBytes();
			out.push({ group: "gen:mixed-A", sig: craft({ a, pubBytes: mixed, msg }), msg, pub: mixed });
			out.push({
				group: "gen:mixed-A+mixed-R",
				sig: craft({ a, pubBytes: mixed, msg, torsionR: TORSION[(j * 3) % 8] }),
				msg,
				pub: mixed,
			});
		}
		// Small-order A with small-order R and S = 0 or random.
		for (let j = 0; j < 8; j++) {
			const smallA = TORSION[j].toBytes();
			for (let m = 0; m < 8; m++)
				out.push({ group: "gen:small-A", sig: concat(TORSION[m].toBytes(), leBytes(0n)), msg, pub: smallA });
			out.push({
				group: "gen:small-A",
				sig: concat(TORSION[j].toBytes(), leBytes(mod(leNumber(randomBytes(32)), L))),
				msg,
				pub: smallA,
			});
		}
		// Non-canonical encodings: R or A replaced by its y + p twin, and x = 0 with the sign bit.
		for (const twin of twins) {
			if (!twin.decodes) continue;
			out.push({ group: "gen:noncanonical-A", sig: valid, msg, pub: twin.twin });
			// r = 0: S = k a, which satisfies the cofactored equation exactly when the twin's point is of small order.
			out.push({
				group: "gen:noncanonical-R",
				sig: craft({ a, pubBytes: pub, msg, Rbytes: twin.twin, r: 0n }),
				msg,
				pub,
			});
			out.push({
				group: "gen:canonical-twin-R",
				sig: craft({ a, pubBytes: pub, msg, Rbytes: twin.canonical, r: 0n }),
				msg,
				pub,
			});
		}
		// Bit flips of a valid case.
		for (const field of ["sig", "msg", "pub"]) {
			const base = { sig: valid, msg, pub };
			if (base[field].length === 0) continue;
			const flipped = Uint8Array.from(base[field]);
			const bit = Number(leNumber(randomBytes(4)) % BigInt(flipped.length * 8));
			flipped[bit >> 3] ^= 1 << (bit & 7);
			out.push({ group: `gen:flip-${field}`, ...base, [field]: flipped });
		}
		// S with high bits set; random S.
		out.push({
			group: "gen:S-high",
			sig: concat(
				valid.slice(0, 32),
				(() => {
					const s = Uint8Array.from(valid.slice(32));
					s[31] |= 0xe0;
					return s;
				})()
			),
			msg,
			pub,
		});
	}
	return out;
}

const DER_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
/**
 * One fuzz case: valid (node:crypto signs; Ed25519 signing is deterministic, so these are the bytes noble signs) or
 * invalid (a bit flip in the signature, message or key; S + L; or random bytes).
 */
export function fuzzCase(index) {
	const seed = randomBytes(32);
	const msg = Uint8Array.from(randomBytes(index % 97));
	const priv = createPrivateKey({ key: Buffer.concat([DER_PREFIX, seed]), format: "der", type: "pkcs8" });
	const pub = Uint8Array.from(createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(12));
	const sig = Uint8Array.from(nodeSign(null, msg, priv));
	const kind = index % 10;
	if (kind < 5) return { group: "fuzz:valid", sig, msg, pub };
	const mutate = (bytes) => {
		const out = Uint8Array.from(bytes);
		const bit = randomBytes(4).readUInt32LE() % (out.length * 8);
		out[bit >> 3] ^= 1 << (bit & 7);
		return out;
	};
	if (kind === 5) return { group: "fuzz:flip-sig", sig: mutate(sig), msg, pub };
	if (kind === 6) return { group: "fuzz:flip-msg", sig, msg: msg.length ? mutate(msg) : Uint8Array.of(1), pub };
	if (kind === 7) return { group: "fuzz:flip-pub", sig, msg, pub: mutate(pub) };
	if (kind === 8)
		return { group: "fuzz:S+L", sig: concat(sig.slice(0, 32), leBytes(leNumber(sig.slice(32)) + L)), msg, pub };
	return { group: "fuzz:random", sig: Uint8Array.from(randomBytes(64)), msg, pub: Uint8Array.from(randomBytes(32)) };
}

/**
 * A crafted adversarial case: random torsion on R and/or A over a key we hold (cofactored-valid, mostly
 * cofactorless-invalid), optionally with S + L.
 */
export function adversarialCase(index) {
	const { a, A, pub } = key();
	const msg = Uint8Array.from(randomBytes(index % 41));
	const tR = TORSION[index % 8],
		tA = TORSION[(index >> 3) % 8];
	const pubBytes = tA === TORSION[0] ? pub : A.add(tA).toBytes();
	const sig = craft({ a, pubBytes, msg, torsionR: tR, sPlus: index % 5 === 0 ? L : 0n });
	return { group: "fuzz:adversarial", sig, msg, pub: pubBytes };
}
