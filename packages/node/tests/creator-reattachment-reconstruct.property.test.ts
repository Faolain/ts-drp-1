import { encodeCanonical } from "@ts-drp/canonical";
import { decodeCanonicalExactness } from "@ts-drp/canonical/exact";
import type { DetachedClosureCandidate } from "@ts-drp/control-plane";
import { CREATOR_AUTHOR_SETTLEMENT_MAX_RECORD_BYTES } from "@ts-drp/protocol-v3/creator-author-issuance-frontiers";
import { encodeCreatorReattachmentCheckpoint } from "@ts-drp/protocol-v3/creator-checkpoint";
import { capturePromotionBytes, capturePromotionRecord } from "@ts-drp/protocol-v3/internal/creator-forward-promotion";
import { digestBlob } from "@ts-drp/storage";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { canonicalCreatorDataRecord } from "../src/internal/creator-snapshot-data.js";
import {
	CREATOR_CHECKPOINT_PROOF_MAX_BYTES,
	exactCreatorTransitionOccurrence,
	reconstructCreatorReattachmentCheckpoint,
	uniqueCreatorTransitionCandidate,
} from "../src/internal/creator-transition-advance.js";

// reconstructCreatorReattachmentCheckpoint decodes each candidate once per call. Its result must be byte-identical to
// the original's (below, verbatim over the same exported helpers): three uniqueCreatorTransitionCandidate selections,
// then canonicalCreatorDataRecord of the selected proof, current trust and ACL. Closures mix valid and broken
// proofs, epochs off by one, duplicated kinds, non-records, malformed bytes, decodable but non-exact bytes (a leading
// BOM), exotic byte views, and refs missing from or repeated in the closure.

type Closure = Readonly<{
	candidates: readonly DetachedClosureCandidate[];
	closure: readonly DetachedClosureCandidate["ref"][];
}>;

function original(closure: Closure): Uint8Array | undefined {
	try {
		const proof = uniqueCreatorTransitionCandidate(closure.candidates, "creator-reattachment-proof-1");
		const acl = uniqueCreatorTransitionCandidate(closure.candidates, "drp-v3-latched-acl");
		if (
			proof === undefined ||
			acl === undefined ||
			proof.bytes.byteLength > CREATOR_CHECKPOINT_PROOF_MAX_BYTES ||
			!exactCreatorTransitionOccurrence(closure.closure, proof) ||
			!exactCreatorTransitionOccurrence(closure.closure, acl)
		)
			return undefined;
		const record = capturePromotionRecord(canonicalCreatorDataRecord(proof.bytes), [
			"kind",
			"version",
			"exactCanonicalPredecessorTrustStateRecordBytes",
			"exactCanonicalPredecessorSettlementBytes",
		]);
		if (record === undefined || record.kind !== "creator-reattachment-proof-1" || record.version !== 1)
			return undefined;
		const trust = capturePromotionBytes(record.exactCanonicalPredecessorTrustStateRecordBytes, 8192),
			settlement = capturePromotionBytes(
				record.exactCanonicalPredecessorSettlementBytes,
				CREATOR_AUTHOR_SETTLEMENT_MAX_RECORD_BYTES
			);
		if (trust === undefined || settlement === undefined) return undefined;
		const current = uniqueCreatorTransitionCandidate(closure.candidates, "drp-anchor-trust-state"),
			currentEpoch = current === undefined ? undefined : canonicalCreatorDataRecord(current.bytes)?.currentEpoch,
			previousEpoch = canonicalCreatorDataRecord(trust)?.currentEpoch;
		if (
			typeof currentEpoch !== "number" ||
			previousEpoch !== currentEpoch - 1 ||
			canonicalCreatorDataRecord(acl.bytes)?.epoch !== previousEpoch
		)
			return undefined;
		return encodeCreatorReattachmentCheckpoint({
			exactCanonicalPredecessorTrustStateRecordBytes: trust,
			exactCanonicalPredecessorSettlementBytes: settlement,
			exactCanonicalPredecessorAclBytes: acl.bytes,
		});
	} catch {
		return undefined;
	}
}

class ExoticBytes extends Uint8Array {}
const BOM = "﻿";

// Each perturbation is rare (mostly(good, ...rare): about 1 in 20 per rare value) so complete reconstructions are
// common, while every refusal path is still reached.
const mostly = <T>(good: T, ...rare: T[]): fc.Arbitrary<T> =>
	fc.oneof(
		{ weight: 20, arbitrary: fc.constant(good) },
		...rare.map((value) => ({ weight: 1, arbitrary: fc.constant(value) }))
	);
const proof = fc
	.record({
		previous: mostly(3, 2, 4),
		version: mostly(1, 2),
		settlement: mostly(true, false),
		bom: mostly(false, true),
	})
	.map(({ previous, version, settlement, bom }) => ({
		kind: "creator-reattachment-proof-1",
		version,
		exactCanonicalPredecessorTrustStateRecordBytes: encodeCanonical({
			kind: "drp-anchor-trust-state",
			currentEpoch: previous,
			...(bom ? { objectId: `${BOM}room` } : {}),
		}),
		...(settlement ? { exactCanonicalPredecessorSettlementBytes: encodeCanonical({ rows: [] }) } : {}),
	}));
const acl = fc
	.record({ epoch: mostly(3, 2, 4), bom: mostly(false, true) })
	.map(({ epoch, bom }) => ({ kind: "drp-v3-latched-acl", epoch, members: [bom ? `${BOM}a` : "a"] }));
const trust = fc.record({ epoch: mostly(4, 3, 5), bom: mostly(false, true) }).map(({ epoch, bom }) => ({
	kind: "drp-anchor-trust-state",
	currentEpoch: epoch,
	objectId: bom ? `${BOM}room` : "room",
}));
const noise = fc.oneof(
	{ weight: 1, arbitrary: proof },
	{ weight: 1, arbitrary: acl },
	{ weight: 1, arbitrary: trust },
	{
		weight: 6,
		arbitrary: fc.record({ kind: fc.constantFrom("other", "drp-seal-qc"), epoch: fc.integer({ min: 2, max: 5 }) }),
	},
	{ weight: 3, arbitrary: fc.oneof(fc.integer(), fc.string(), fc.array(fc.integer())) }
);
type RawCandidate = Readonly<{ value: unknown; malformed: boolean; exotic: boolean; inClosure: number; order: number }>;
const candidateArbitrary = (value: fc.Arbitrary<unknown>): fc.Arbitrary<RawCandidate> =>
	fc.record({
		value,
		malformed: mostly(false, true),
		exotic: mostly(false, true),
		inClosure: mostly(1, 0, 2),
		order: fc.integer(),
	});
const closureArbitrary = fc
	.tuple(
		fc.option(candidateArbitrary(proof), { freq: 20 }),
		fc.option(candidateArbitrary(acl), { freq: 20 }),
		fc.option(candidateArbitrary(trust), { freq: 20 }),
		fc.array(candidateArbitrary(noise), { maxLength: 3 })
	)
	.map(([first, second, third, rest]) =>
		[first, second, third, ...rest]
			.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
			.sort((left, right) => left.order - right.order)
	);

function build(raw: readonly { value: unknown; malformed: boolean; exotic: boolean; inClosure: number }[]): Closure {
	const candidates: DetachedClosureCandidate[] = [];
	const closure: DetachedClosureCandidate["ref"][] = [];
	for (const { value, malformed, exotic, inClosure } of raw) {
		let bytes = encodeCanonical(value);
		if (malformed) bytes = bytes.subarray(0, Math.max(0, bytes.byteLength - 1)).slice();
		const digest = digestBlob(bytes);
		if (!digest.ok) continue;
		const ref = Object.freeze({ digest: digest.value, byteLength: bytes.byteLength });
		candidates.push(Object.freeze({ bytes: exotic ? new ExoticBytes(bytes) : bytes, ref }));
		for (let index = 0; index < inClosure; index++) closure.push(ref);
	}
	return Object.freeze({ candidates: Object.freeze(candidates), closure: Object.freeze(closure) });
}

const same = (left: Uint8Array | undefined, right: Uint8Array | undefined): boolean =>
	left === undefined || right === undefined
		? left === right
		: left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

describe("reconstructCreatorReattachmentCheckpoint, one decode per candidate", () => {
	it("returns exactly the original's bytes or undefined", () => {
		let reconstructed = 0;
		fc.assert(
			fc.property(closureArbitrary, (raw) => {
				const closure = build(raw);
				const expected = original(closure);
				if (expected !== undefined) reconstructed++;
				expect(same(reconstructCreatorReattachmentCheckpoint(closure), expected)).toBe(true);
			}),
			{ numRuns: 1500 }
		);
		// Not vacuous: the generator reaches complete reconstructions.
		expect(reconstructed).toBeGreaterThan(150);
	});

	it("the canonical-form read follows the selected record, not its decode (non-exact control)", () => {
		const parts = [
			{
				kind: "creator-reattachment-proof-1",
				version: 1,
				exactCanonicalPredecessorTrustStateRecordBytes: encodeCanonical({
					kind: "drp-anchor-trust-state",
					currentEpoch: 3,
				}),
				exactCanonicalPredecessorSettlementBytes: encodeCanonical({ rows: [] }),
			},
			{ kind: "drp-anchor-trust-state", currentEpoch: 4 },
		];
		const results = [["a"], [`${BOM}a`]].map((members) => {
			const value = { kind: "drp-v3-latched-acl", epoch: 3, members };
			const closure = build(
				[...parts, value].map((entry) => ({ value: entry, malformed: false, exotic: false, inClosure: 1 }))
			);
			const expected = original(closure);
			expect(same(reconstructCreatorReattachmentCheckpoint(closure), expected)).toBe(true);
			return { expected, exact: decodeCanonicalExactness(encodeCanonical(value)).exact };
		});
		// The control: the leading BOM decodes (stripped) but not exactly, and both functions refuse it the same way.
		expect(results.map(({ exact }) => exact)).toEqual([true, false]);
		expect(results[0]?.expected).toBeDefined();
		expect(results[1]?.expected).toBeUndefined();
		expect(results).toHaveLength(2);
	});
});
