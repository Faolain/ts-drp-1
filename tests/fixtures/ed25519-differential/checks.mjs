/* eslint-disable @typescript-eslint/explicit-function-return-type, jsdoc/require-jsdoc, jsdoc/require-param, jsdoc/require-returns -- plain Node ESM evidence fixture (no TypeScript syntax); its shapes are checked by the differential test */
// Differential checks of acceptance profile ts-drp-ed25519-acceptance-v2: one case through noble zip215:false (the
// executable definition), the product wrapper (packages/protocol-v3/src/internal/ed25519-strict-native.ts) and the two
// claims its construction rests on; and a tally that merges across workers.
import { createPublicKey, verify as nodeVerify } from "node:crypto";

const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const sized = (c) => c.sig.byteLength === 64 && c.pub.byteLength === 32;
const le = (bytes, start, end) => {
	let value = 0n;
	for (let index = end - 1; index >= start; index--) value = (value << 8n) | BigInt(bytes[index]);
	return value;
};

/**
 * "accept", "refuse" or "throw": the tri-state answer of a verify call.
 */
const outcome = (run) => {
	try {
		return run() ? "accept" : "refuse";
	} catch {
		return "throw";
	}
};

/**
 * Raw node:crypto with no pre-check (informative: where OpenSSL alone differs from noble).
 */
export function verifyNodeRaw(sig, msg, pub) {
	try {
		const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, pub]), format: "der", type: "spki" });
		return nodeVerify(null, msg, key, sig);
	} catch {
		return false;
	}
}

/**
 * noble's own byte-level refusal, from noble's primitives (claim ii): a non-canonical y or x = 0 with the sign bit for A
 * or R (Point.fromBytes strict errors other than "invalid y coordinate"), S >= L, or a decoded small-order A. A point
 * that is not on the curve is not a byte-level refusal (it needs a square root).
 */
export function nobleByteRefusal(ed25519, sig, pub) {
	const decode = (bytes) => {
		try {
			return { point: ed25519.Point.fromBytes(bytes, false) };
		} catch (error) {
			return { error: String(error?.message ?? error) };
		}
	};
	const A = decode(pub);
	const R = decode(sig.subarray(0, 32));
	const byteLevel = (d) => d.error !== undefined && !/invalid y coordinate/u.test(d.error);
	if (byteLevel(A) || byteLevel(R)) return true;
	if (le(sig, 32, 64) >= L) return true;
	return A.point !== undefined && A.point.isSmallOrder();
}

export function newTally() {
	return {
		cases: 0,
		nobleAccepted: 0,
		nobleThrew: 0,
		disagreements: [],
		claimI: [],
		claimII: [],
		cofactoredOnly: { cases: 0, fallbackWithNobleAnswer: 0, violations: [] },
		wycheproofExpectedVsNoble: 0,
		groups: {},
	};
}

const keep = (list, entry) => list.push(list.length < 50 ? entry : { group: entry.group });

/**
 * @param tally - newTally()
 * @param c - { group, sig, msg, pub, expected?, id? }
 * @param ed25519 - noble's ed25519 (the instance the product depends on)
 * @param product - { verifyEd25519StrictTraced, ed25519StrictByteRefusal }
 */
export function check(tally, c, ed25519, product) {
	const noble = outcome(() => ed25519.verify(c.sig, c.msg, c.pub, { zip215: false }));
	let traced;
	try {
		traced = product.verifyEd25519StrictTraced(c.sig, c.msg, c.pub);
	} catch {
		traced = { answer: undefined, path: "noble" };
	}
	const wrapped = traced.answer === undefined ? "throw" : traced.answer ? "accept" : "refuse";
	const raw = sized(c) ? verifyNodeRaw(c.sig, c.msg, c.pub) : false;
	const dump = () => ({
		group: c.group,
		id: c.id,
		noble,
		wrapped,
		path: traced.path,
		raw,
		sig: hex(c.sig),
		msg: hex(c.msg),
		pub: hex(c.pub),
	});
	tally.cases++;
	if (noble === "accept") tally.nobleAccepted++;
	if (noble === "throw") tally.nobleThrew++;
	const g = (tally.groups[c.group] ??= { cases: 0, nobleAccepted: 0, rawNodeDiffers: 0, paths: {} });
	g.cases++;
	if (noble === "accept") g.nobleAccepted++;
	if (sized(c) && raw !== (noble === "accept")) g.rawNodeDiffers++;
	g.paths[traced.path] = (g.paths[traced.path] ?? 0) + 1;
	if (wrapped !== noble) keep(tally.disagreements, dump());
	if (c.expected !== undefined && c.expected !== "acceptable" && (c.expected === "valid") !== (noble === "accept"))
		tally.wycheproofExpectedVsNoble++;
	if (!sized(c)) return;
	const preRefused = product.ed25519StrictByteRefusal(c.sig, c.pub);
	// Claim (i): every signature the native engine accepts after the pre-check, noble accepts.
	if (!preRefused && raw && noble !== "accept") keep(tally.claimI, dump());
	// Claim (ii): the pre-check refuses exactly noble's byte-level refusals.
	const byteRefusal = nobleByteRefusal(ed25519, c.sig, c.pub);
	if (preRefused !== byteRefusal) keep(tally.claimII, { ...dump(), preRefused, byteRefusal });
	// Valid cofactored, invalid cofactorless: must take the noble fallback and get noble's answer.
	if (noble === "accept" && !raw) {
		tally.cofactoredOnly.cases++;
		if (traced.path === "noble" && wrapped === noble) tally.cofactoredOnly.fallbackWithNobleAnswer++;
		else keep(tally.cofactoredOnly.violations, dump());
	}
}

export function merge(into, from) {
	for (const field of ["cases", "nobleAccepted", "nobleThrew", "wycheproofExpectedVsNoble"]) into[field] += from[field];
	into.disagreements.push(...from.disagreements);
	into.claimI.push(...from.claimI);
	into.claimII.push(...from.claimII);
	into.cofactoredOnly.cases += from.cofactoredOnly.cases;
	into.cofactoredOnly.fallbackWithNobleAnswer += from.cofactoredOnly.fallbackWithNobleAnswer;
	into.cofactoredOnly.violations.push(...from.cofactoredOnly.violations);
	for (const [name, g] of Object.entries(from.groups)) {
		const t = (into.groups[name] ??= { cases: 0, nobleAccepted: 0, rawNodeDiffers: 0, paths: {} });
		t.cases += g.cases;
		t.nobleAccepted += g.nobleAccepted;
		t.rawNodeDiffers += g.rawNodeDiffers;
		for (const [p, n] of Object.entries(g.paths)) t.paths[p] = (t.paths[p] ?? 0) + n;
	}
	return into;
}
