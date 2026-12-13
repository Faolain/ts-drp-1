import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";

import { makeAdmissionContext } from "./admission-context-fixture.js";
import {
	decodeCanonical,
	encodeCanonical,
	signIdentityDigest,
	vertexDigest,
	type VertexInput,
	vertexPreimage,
} from "../src/index.js";
import { protocolRegistry } from "../src/registry.js";

const IDENTITY_DOMAIN = "ts-drp/vertex/v2";
const PRIVATE_KEY_SEED = fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
const PUBLIC_KEY = ed25519.getPublicKey(PRIVATE_KEY_SEED);
const registry = protocolRegistry();
const context = makeAdmissionContext({ objectId: "room-sequence" });

type SequencedVertexInput = VertexInput & {
	readonly authorSequence: number;
};

function fromHex(value: string): Uint8Array {
	return Uint8Array.from(value.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16));
}

function input(authorSequence: number): SequencedVertexInput {
	return {
		anchor: context.currentAnchor,
		author: "peer-sequence",
		authorSequence,
		dependencies: [context.currentAnchor],
		epoch: context.currentEpoch,
		logicalTime: 1,
		objectId: context.objectId,
		operation: { action: "append", value: "same-payload" },
		protocolMajor: context.protocolMajor,
	};
}

// The signed field and local issuer moved to v3 before registration. The v3 tests
// protocol-v3-registered-byte-0g2t and protocol-v3-transactional-issuance-0g2i
// cover the sequence boundaries, interleavings and signature tampering.
describe("Phase 0g(ii) v2 compatibility", () => {
	it("keeps authorSequence out of the frozen v2 signing preimage", () => {
		const fields = registry.kinds.vertex?.fields.map(({ name }) => name);
		expect(fields).not.toContain("authorSequence");
		const preimage = vertexPreimage(input(0));
		expect(Object.keys(preimage)).toEqual(fields);
		expect(encodeCanonical(preimage)).toEqual(encodeCanonical(vertexPreimage(input(1))));
		expect(vertexDigest(input(0))).toEqual(vertexDigest(input(1)));
	});

	it("rejects duplicate and non-minimal sequence wire representations at canonical decode", () => {
		const key = "050e617574686f7253657175656e6365";
		const duplicateSequenceKey = fromHex(`0802${key}0300${key}0302`);
		const nonMinimalZero = fromHex(`0801${key}038000`);
		const trailingBytes = Uint8Array.from([...encodeCanonical({ authorSequence: 0 }), 0xff]);

		expect(() => decodeCanonical(duplicateSequenceKey)).toThrow(/canonical order or are duplicated/);
		expect(() => decodeCanonical(nonMinimalZero)).toThrow(/non-minimal varuint/);
		expect(() => decodeCanonical(trailingBytes)).toThrow(/trailing bytes/);
	});

	it("uses the existing vertex signature domain for the registered v2 digest", () => {
		const fields = input(7);
		const digest = vertexDigest(fields);
		const signature = signIdentityDigest(PRIVATE_KEY_SEED, digest);

		expect(ed25519.verify(signature, digest, PUBLIC_KEY, { zip215: false })).toBe(true);
		expect(IDENTITY_DOMAIN).toBe(registry.domains.vertex);
	});
});
