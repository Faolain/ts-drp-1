import { encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import type { DetachedClosureCandidate } from "@ts-drp/control-plane";
import { digestBlob } from "@ts-drp/storage";
import { afterEach, describe, expect, it } from "vitest";

import { reconstructCreatorReattachmentCheckpoint } from "../src/internal/creator-transition-advance.js";

// Track 50 allocation, item 1 (docs/realtime-latency/tracks/50-turnover-off-close/DESIGN.md): per maintained lull the
// canonical codec allocates 235 MB; uniqueCreatorTransitionCandidate is its largest first-party caller (31.4 MB) and
// reconstructCreatorReattachmentCheckpoint its largest caller in the heap profiles (tooc-attr4a heap1-3: creator
// 3.6 MB per lull, recipient about 5 MB per lull through each of several openers). One call selects three kinds from
// the same candidates, each selection fully decoding every candidate, then decodes the selected proof, current trust
// and ACL again for their canonical form: 3N + 4 decodes for N candidates. Inside one call every candidate needs one
// decode (its exactness answers the canonical-form check); the predecessor trust inside the proof needs one more.
// Nothing is kept across calls: default callers stay uncached.

afterEach(() => observeCanonicalCalls(undefined));

function reattachmentClosure(extra = 5): Readonly<{
	candidates: readonly DetachedClosureCandidate[];
	closure: readonly DetachedClosureCandidate["ref"][];
}> {
	const candidate = (value: unknown): DetachedClosureCandidate => {
		const bytes = encodeCanonical(value);
		const digest = digestBlob(bytes);
		if (!digest.ok) throw new TypeError("digest");
		return Object.freeze({ bytes, ref: Object.freeze({ digest: digest.value, byteLength: bytes.byteLength }) });
	};
	const records: unknown[] = [
		{
			kind: "creator-reattachment-proof-1",
			version: 1,
			exactCanonicalPredecessorTrustStateRecordBytes: encodeCanonical({
				kind: "drp-anchor-trust-state",
				currentEpoch: 3,
				objectId: "room",
			}),
			exactCanonicalPredecessorSettlementBytes: encodeCanonical({ kind: "settlement", rows: [] }),
		},
		{ kind: "drp-v3-latched-acl", epoch: 3, members: ["a", "b"] },
		{ kind: "drp-anchor-trust-state", currentEpoch: 4, objectId: "room" },
		...Array.from({ length: extra }, (_, index) => ({
			kind: `other-${index}`,
			epoch: 4,
			payload: new Uint8Array(1024),
		})),
	];
	const candidates = Object.freeze(records.map(candidate));
	return Object.freeze({ candidates, closure: Object.freeze(candidates.map((value) => value.ref)) });
}

describe("reconstructCreatorReattachmentCheckpoint decodes", () => {
	it("decodes each closure candidate once per call, plus the proof's predecessor trust", () => {
		const closure = reattachmentClosure();
		let decodes = 0;
		observeCanonicalCalls((kind) => {
			if (kind === "decode") decodes++;
		});
		reconstructCreatorReattachmentCheckpoint(closure);
		observeCanonicalCalls(undefined);
		// 8 candidates: 3 x 8 selection decodes, the proof, current trust and ACL again, the predecessor trust and the
		// checkpoint encoder's own check = 29 before. Once per candidate plus those last two = 10.
		expect(decodes).toBeLessThanOrEqual(closure.candidates.length + 2);
	});
});
