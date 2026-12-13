import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	type DurableIssuancePendingUnsignedIntent,
	type IssuanceRetirementRows,
	issuanceSettlementReplacementReserveCharge,
	issuanceSettlementReserveFixed,
	issuanceSettlementReserveRefusal,
	issuanceSettlementReserveSource,
	issuanceUnsignedPostimageCharge,
} from "../src/retirement.js";
import { settlementReserveRowWidths } from "../src/settlement-reserve-width.js";

// Track 49: a settlement Writer's reserve takes an ordinary own row's and its outbox row's widths from the codec's
// width rules (settlement-reserve-width.ts) instead of encoding them. The charge must stay exactly the encoding
// charge (G21/G22). (1) The row and outbox widths equal a real encode, across every varuint width class of the
// sequence, the preimage, the digest and the signature, and any scope strings; any other row is refused to the
// encoding fallback. (2) The whole charge equals the encoding charge (issuanceSettlementReserveSource per own row
// of the epoch, unchanged) across row counts, earlier-epoch rows, signed and unsigned rows and an empty epoch.

const varuintClassLength = fc.oneof(
	fc.integer({ min: 0, max: 127 }),
	fc.integer({ min: 128, max: 16_383 }),
	fc.integer({ min: 16_384, max: 20_000 }),
	fc.constantFrom(0, 127, 128, 16_383, 16_384)
);
const sequence = fc.oneof(
	fc.integer({ min: 0, max: 63 }),
	fc.integer({ min: 64, max: 8_191 }),
	fc.integer({ min: 8_192, max: 2 ** 31 }),
	fc.constantFrom(0, 63, 64, 8_191, 8_192, 2 ** 31, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER)
);
const scopeArb = fc.record({
	author: fc.string({ unit: "grapheme", maxLength: 80 }),
	objectId: fc.string({ maxLength: 300 }),
});

describe("settlement reserve row widths: arithmetic equals the codec (property)", () => {
	it("an ordinary row's and its outbox row's widths equal encodeCanonical of each", () => {
		fc.assert(
			fc.property(
				scopeArb,
				sequence,
				varuintClassLength,
				fc.integer({ min: 0, max: 200 }),
				fc.option(varuintClassLength, { nil: undefined }),
				(scope, authorSequence, preimageLength, digestLength, signatureLength) => {
					const row = {
						...scope,
						authorSequence,
						canonicalPreimageBytes: new Uint8Array(preimageLength),
						digest: new Uint8Array(digestLength).fill(1),
						...(signatureLength === undefined ? {} : { signature: new Uint8Array(signatureLength) }),
					};
					const outbox = { ...scope, authorSequence, digest: row.digest, publishState: "published" };
					expect(settlementReserveRowWidths(scope)?.(row)).toEqual({
						source: encodeCanonical(row).byteLength,
						outbox: encodeCanonical(outbox).byteLength,
						signed: signatureLength !== undefined,
					});
				}
			),
			{ numRuns: 400 }
		);
	});

	it("any other row or scope answers undefined (the caller encodes it)", () => {
		const scope = { author: "a", objectId: "o" };
		const row = { ...scope, authorSequence: 1, canonicalPreimageBytes: new Uint8Array(3), digest: new Uint8Array(32) };
		const measure = settlementReserveRowWidths(scope);
		expect(measure?.(row)).toBeDefined();
		for (const other of [
			{ ...row, extra: 1 },
			{ ...row, signature: undefined },
			{ ...row, signature: "s" },
			{ ...row, author: "b" },
			{ ...row, authorSequence: -1 },
			{ ...row, authorSequence: 1.5 },
			{ ...row, digest: [1, 2] },
			{ ...row, canonicalPreimageBytes: new Uint16Array(2) },
			{ author: "a", objectId: "o", authorSequence: 1, digest: new Uint8Array(32) },
		])
			expect(measure?.(other), JSON.stringify(Object.keys(other))).toBeUndefined();
		expect(settlementReserveRowWidths({ ...scope, extra: "x" } as typeof scope)).toBeUndefined();
		expect(settlementReserveRowWidths({ ...scope, [Symbol("s")]: 1 } as typeof scope)).toBeUndefined();
	});
});

const chargeScope = { objectId: "settlement-reserve-width", author: "a".repeat(64) };
const digestHex = (seed: number): string => seed.toString(16).padStart(64, "0");
const preimage = (authorSequence: number, epoch: number, payload: number): Uint8Array =>
	encodeCanonical({
		anchor: digestHex(epoch + 1),
		author: chargeScope.author,
		authorSequence,
		dependencies: [digestHex(1_000_000 + authorSequence)],
		epoch,
		kind: "drp-vertex",
		logicalTime: 1_000 + 2 * authorSequence,
		objectId: chargeScope.objectId,
		operation: { action: "place", id: `block-${authorSequence}`, payload: "x".repeat(payload), x: 1, y: 3 },
		protocolMajor: 3,
	});
const digestOf = (bytes: Uint8Array): Uint8Array => hashDomain("ts-drp/vertex/v3", bytes);
// Payloads that put the preimage in each varuint width class of its length (1, 2 and 3 bytes).
const payload = fc.constantFrom(0, 40, 300, 16_200, 16_500);

describe("settlement reserve charge: equal to the encoding charge (property)", () => {
	it("across row counts, earlier-epoch rows, signed/unsigned rows, every varuint class and an empty epoch", () => {
		let compared = 0;
		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 6 }),
				fc.integer({ min: 0, max: 12 }),
				fc.array(fc.tuple(payload, fc.boolean()), { minLength: 19, maxLength: 19 }),
				fc.constantFrom(0, 60, 8_000, 2 ** 31),
				payload,
				fc.constantFrom(1, 16, 200),
				(earlier, inEpoch, shapes, firstSequence, movePayload, maxDependencies) => {
					const epoch = 7;
					const issued = Array.from({ length: earlier + inEpoch }, (_, index) => {
						const authorSequence = firstSequence + index;
						const [bytes, signed] = shapes[index] as [number, boolean];
						const canonicalPreimageBytes = preimage(authorSequence, index < earlier ? epoch - 1 : epoch, bytes);
						return {
							...chargeScope,
							authorSequence,
							canonicalPreimageBytes,
							digest: digestOf(canonicalPreimageBytes),
							...(signed ? { signature: new Uint8Array(64).fill(7) } : {}),
						};
					});
					const next = firstSequence + issued.length;
					const rows: IssuanceRetirementRows = {
						lineages: [{ ...chargeScope, next, exhausted: false, prunedThroughAuthorSequence: null }],
						issued,
						outbox: issued.map((row) => ({
							...chargeScope,
							authorSequence: row.authorSequence,
							digest: row.digest,
							publishState: "published" as const,
						})),
						plans: [],
					};
					const bytes = preimage(next, epoch, movePayload);
					const move = { authorSequence: next, canonicalPreimageBytes: bytes, digest: digestOf(bytes) };
					// The encoding charge: every own row of the epoch, and the move's own unsigned row, encoded.
					const sources = [...issued.slice(earlier), { ...chargeScope, ...move }];
					const fixed = issuanceSettlementReserveFixed(false, maxDependencies);
					const reference = sources.reduce(
						(sum, source) => {
							const charge = issuanceSettlementReserveSource(chargeScope, source, maxDependencies);
							return { rowCount: sum.rowCount + charge.rowCount, logicalBytes: sum.logicalBytes + charge.logicalBytes };
						},
						{ rowCount: fixed.rowCount, logicalBytes: fixed.logicalBytes }
					);
					const final = issuanceUnsignedPostimageCharge(
						rows,
						chargeScope,
						move as unknown as DurableIssuancePendingUnsignedIntent
					);
					const refused = issuanceSettlementReserveRefusal(final, reference);
					if (refused !== undefined) {
						expect(() =>
							issuanceSettlementReplacementReserveCharge(rows, chargeScope, move, { maxDependencies })
						).toThrow(`unsigned postimage exceeds ${refused} bound with its settlement replacement reserve`);
						return;
					}
					expect(issuanceSettlementReplacementReserveCharge(rows, chargeScope, move, { maxDependencies })).toEqual({
						...reference,
						sources: sources.length,
					});
					compared++;
				}
			),
			{ numRuns: 150 }
		);
		expect(compared, "admitted charges compared (the rest were refused by both)").toBeGreaterThan(100);
	});
});
