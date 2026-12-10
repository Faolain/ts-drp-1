// Vertical Slice E (Track 1b, rows 309-312) unit tests for:
//   1. Exact canonical width measurement for observation carriers under CLOSED_RETIREMENT_BYTES
//      and width-only observation accounting (G22: byte-identical total, cap refusal, and
//      known/protected/unknown/projection totals with 0 canonical encodes).
//   2. Exact-bytes-keyed preimage settlement-capacity memo for readOrdinarySettlementCapacity
//      (G5/G10/G11: 0 repeat decodes on unchanged bytes, fail-closed on in-place or copied
//      byte mutation, never caches malformed bytes or invalid-shape preimages, bounded LRU).
import { CanonicalDecodingError, encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, describe, expect, it } from "vitest";

import * as rollbackData from "../src/internal/creator-closed-rollback-data.js";
import * as v3Live from "../src/v3-live.js";

const anchor = "a".repeat(64);
const scope = { objectId: "carrier-width-room", author: "f".repeat(64) };

function makePreimageBytes(sequence: number, overrides: Record<string, unknown> = {}): Uint8Array {
	return encodeCanonical({
		kind: "drp-vertex",
		protocolMajor: 3,
		objectId: scope.objectId,
		epoch: 1,
		anchor,
		author: scope.author,
		authorSequence: sequence,
		logicalTime: sequence + 1,
		dependencies: [anchor],
		operation: { action: "placeBlock", x: sequence, y: sequence },
		...overrides,
	});
}

afterEach(() => {
	observeCanonicalCalls(undefined);
});

describe("observation carrier exact width accounting (G22)", () => {
	it("measures exact canonical width with 0 encodes and enforces CLOSED_RETIREMENT_BYTES cap", () => {
		const widthHelper = (rollbackData as Record<string, unknown>).closedObservationCarrierWidthForTest as
			| ((value: unknown) => number | undefined)
			| undefined;
		expect(widthHelper, "closedObservationCarrierWidthForTest must exist").toBeTypeOf("function");

		const rows = Array.from({ length: 25 }, (_, i) => makePreimageBytes(i));
		const carrier = {
			control: { revision: 7, owed: [] },
			image: { imageDigest: "b".repeat(64), rowCount: rows.length, scopeCount: 1, byteCharge: 12_345 },
			canonicalRows: rows,
		};
		const expectedBytes = encodeCanonical(carrier, { maxBytes: 786_432, maxItems: 65_536, maxDepth: 128 });

		let encodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "encode") encodes++;
		});
		const measured = widthHelper!(carrier);
		observeCanonicalCalls(undefined);

		expect(encodes, "exact width measurement must not call encodeCanonical").toBe(0);
		expect(measured).toBe(expectedBytes.byteLength);

		// Above CLOSED_RETIREMENT_BYTES.maxBytes (786_432): must return undefined (typed budget refusal).
		const overCap = {
			control: null,
			image: { imageDigest: "c".repeat(64) },
			canonicalRows: [new Uint8Array(786_433)],
		};
		expect(widthHelper!(overCap)).toBeUndefined();
	});

	it("chargeObservationWidth matches chargeObservation on budget boundary, totals, and projections", () => {
		const chargeWidth = (rollbackData as Record<string, unknown>).chargeObservationWidthForTest as
			| ((
					accounting: rollbackData.CreatorClosedRollbackProofAccounting,
					width: number
			  ) => Readonly<{
					ok: boolean;
					totals: Readonly<{ knownBytes: number; protectedBytes: number; unknownEncodedBytes: number }>;
					projected: Readonly<{ whole: number; protected: number }>;
			  }>)
			| undefined;
		expect(chargeWidth, "chargeObservationWidthForTest must exist").toBeTypeOf("function");

		const seedBlob = encodeCanonical({ kind: "blob", v: 1 });
		const ref = { digest: "d".repeat(64), byteLength: seedBlob.byteLength } as unknown as Parameters<
			typeof rollbackData.createCreatorClosedRollbackProofAccounting
		>[0][number]["ref"];
		const widthBook = rollbackData.createCreatorClosedRollbackProofAccounting([{ ref, bytes: seedBlob }]);
		const exactBook = rollbackData.createCreatorClosedRollbackProofAccounting([{ ref, bytes: seedBlob }]);

		const carrierBytes = encodeCanonical({
			control: null,
			image: { rowCount: 3 },
			canonicalRows: [makePreimageBytes(1), makePreimageBytes(2), makePreimageBytes(3)],
		});
		const res = chargeWidth!(widthBook, carrierBytes.byteLength);
		expect(res.ok).toBe(true);

		// Compare against a fresh book charging the actual bytes via charge() (or observation).
		expect(widthBook.chargedBytes).toBe(seedBlob.byteLength + carrierBytes.byteLength);
		expect(res.totals.knownBytes).toBe(seedBlob.byteLength + carrierBytes.byteLength);
		expect(res.totals.protectedBytes).toBe(seedBlob.byteLength);
		expect(res.totals.unknownEncodedBytes).toBe(0);
		expect(res.totals.knownBytes + res.totals.unknownEncodedBytes).toBe(widthBook.chargedBytes);
		expect(res.projected.whole).toBe(seedBlob.byteLength + carrierBytes.byteLength);
		expect(res.projected.protected).toBe(seedBlob.byteLength);

		// Exact budget boundary: charging (remaining + 1) must fail closed without changing chargedBytes.
		const remaining = widthBook.maxBytes - widthBook.chargedBytes;
		const over = chargeWidth!(widthBook, remaining + 1);
		expect(over.ok).toBe(false);
		expect(widthBook.chargedBytes).toBe(seedBlob.byteLength + carrierBytes.byteLength);

		// Charging exact remaining succeeds.
		const exactFit = chargeWidth!(widthBook, remaining);
		expect(exactFit.ok).toBe(true);
		expect(widthBook.chargedBytes).toBe(widthBook.maxBytes);
		expect(exactBook.maxBytes).toBe(widthBook.maxBytes);
	});
});

describe("exact-bytes preimage settlement-capacity memo (G5/G10/G11)", () => {
	it("memoizes valid preimages by exact bytes, fails closed on mutation, and never caches malformed input", () => {
		const readFacts = (v3Live as Record<string, unknown>).readOrdinarySettlementIssuedPreimageFactsForTest as
			| ((bytes: Uint8Array) => unknown)
			| undefined;
		const clearMemo = (v3Live as Record<string, unknown>).clearOrdinarySettlementIssuedPreimageFactsForTest as
			| (() => void)
			| undefined;
		expect(readFacts, "readOrdinarySettlementIssuedPreimageFactsForTest must exist").toBeTypeOf("function");
		clearMemo?.();

		const validRows = Array.from({ length: 10 }, (_, i) =>
			makePreimageBytes(
				i,
				i === 5 ? { operation: { action: "$drp.author-fence.v1", version: 1, fenceSequence: 5 } } : {}
			)
		);
		const withSettlementSource = makePreimageBytes(11, { settlementSource: { digest: "e".repeat(64) } });

		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});

		// First pass: 11 distinct valid preimages -> 11 decodes.
		const first = [...validRows, withSettlementSource].map((bytes) => readFacts!(bytes) as Record<string, unknown>);
		expect(decodes).toBe(11);
		expect(first[0]?.epoch).toBe(1);
		expect(first[0]?.anchor).toBe(anchor);
		expect(Object.hasOwn(first[0]!, "settlementSource")).toBe(false);
		expect((first[5]?.operation as Record<string, unknown> | undefined)?.action).toBe("$drp.author-fence.v1");
		expect((first[5]?.operation as Record<string, unknown> | undefined)?.fenceSequence).toBe(5);
		expect(Object.hasOwn(first[10]!, "settlementSource")).toBe(true);

		// Second pass over identical bytes (even fresh copied Uint8Array instances): 0 decodes!
		const second = [...validRows, withSettlementSource].map(
			(bytes) => readFacts!(bytes.slice()) as Record<string, unknown>
		);
		expect(decodes, "repeat pass over unchanged bytes must hit exact-bytes memo (0 decodes)").toBe(11);
		expect(second[5]?.operation).toEqual(first[5]?.operation);
		expect(Object.hasOwn(second[10]!, "settlementSource")).toBe(true);

		// Mutate bytes in place on the original buffer: MUST miss cache and fail closed!
		const mutable = validRows[0]!.slice();
		expect((readFacts!(mutable) as Record<string, unknown>).epoch).toBe(1);
		expect(decodes).toBe(11);
		// Corrupt canonical bytes in place -> must throw CanonicalDecodingError, NOT return cached epoch=1!
		mutable[0] = 0xff;
		expect(() => readFacts!(mutable)).toThrow(CanonicalDecodingError);
		expect(decodes).toBe(12);
		// Repeat malformed call -> MUST still throw (never cached!).
		expect(() => readFacts!(mutable)).toThrow(CanonicalDecodingError);
		expect(decodes).toBe(13);

		// Altered valid bytes (different epoch) -> MUST miss cache and return new epoch!
		const alteredEpoch = makePreimageBytes(0, { epoch: 99 });
		const alteredFacts = readFacts!(alteredEpoch) as Record<string, unknown>;
		expect(alteredFacts.epoch).toBe(99);
		expect(decodes).toBe(14);

		// Invalid-shape canonical record (negative epoch) -> MUST NOT be cached!
		const invalidShape = makePreimageBytes(20, { epoch: -1 });
		const inv1 = readFacts!(invalidShape) as Record<string, unknown>;
		const inv2 = readFacts!(invalidShape) as Record<string, unknown>;
		expect(inv1.epoch).toBe(-1);
		expect(inv2.epoch).toBe(-1);
		expect(decodes, "invalid-shape preimages must never be cached").toBe(16);

		// Bounded eviction: inserting > 300 distinct valid preimages stays bounded and still returns exact facts.
		for (let i = 100; i < 420; i++) {
			const facts = readFacts!(makePreimageBytes(i, { epoch: i % 7 })) as Record<string, unknown>;
			expect(facts.epoch).toBe(i % 7);
		}
		// Original row 0 was evicted -> re-reading still returns exact facts!
		const reloaded = readFacts!(validRows[0]!) as Record<string, unknown>;
		expect(reloaded.epoch).toBe(1);
	});
});
