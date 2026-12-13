import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { describe, expect, it } from "vitest";

import {
	parameterBytes,
	parameterDigest,
	parameterFrame,
} from "./fixtures/phase-6b-d110c-registry-current/parameters-oracle.mjs";
import registry from "../packages/protocol-v3/conformance/vectors/registry-v1.json" with { type: "json" };
import oracle from "../specs/current-registry-governance/oracle-vectors.json" with { type: "json" };

// These eight D110c controls are independent of the proposed registry checker.
// Keep the literal byte and digest checks on the current production codec.
describe("protocol-v3 parameter identity", () => {
	it.each(oracle.cases)("matches the independent $id vector", (vector) => {
		const bytes = parameterBytes(vector.input);
		expect(bytes.length).toBe(vector.byteLength);
		expect(bytes.toString("hex")).toBe(vector.canonicalHex);
		expect(parameterDigest(vector.input)).toBe(vector.digestHex);
		expect(parameterFrame(bytes).subarray(0, 4).toString("hex")).toBe("44525000");
		if (vector.id === "absent") {
			expect(registry.vectors.find(({ id }) => id === "parameters-basic")).toMatchObject({
				canonicalHex: vector.canonicalHex,
				digestHex: vector.digestHex,
			});
		}
		const actual = encodeCanonical(vector.input);
		expect(Buffer.from(actual).toString("hex")).toBe(vector.canonicalHex);
		expect(Buffer.from(hashDomain(oracle.domain, actual)).toString("hex")).toBe(vector.digestHex);
	});

	const [absent, four] = oracle.cases;
	const dropped = Object.fromEntries(Object.entries(four.input).filter(([key]) => key !== "authorShareMultiplier"));
	it.each([
		{ name: "insertion order", input: Object.fromEntries(Object.entries(four.input).reverse()), same: true },
		{ name: "absence", input: absent.input, same: false },
		{ name: "changed multiplier", input: { ...four.input, authorShareMultiplier: 5 }, same: false },
		{ name: "v2 domain", input: four.input, domain: "ts-drp/parameters/v2", same: false },
		{ name: "dropped multiplier", input: dropped, same: false },
		{ name: "injected default", input: { ...absent.input, authorShareMultiplier: 4 }, same: true },
	])("checks the digest under $name", ({ input, domain = oracle.domain, same }) => {
		const actual = Buffer.from(hashDomain(domain, encodeCanonical(input))).toString("hex");
		expect(actual).toBe(parameterDigest(input, domain));
		expect(actual === four.digestHex).toBe(same);
		if (same) expect(actual).not.toBe(absent.digestHex);
	});
});
