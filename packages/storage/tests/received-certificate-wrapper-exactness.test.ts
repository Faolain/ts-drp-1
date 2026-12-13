import { encodeCanonical } from "@ts-drp/canonical";
import { observeCanonicalCalls } from "@ts-drp/canonical/instrumentation";
import { afterEach, describe, expect, it } from "vitest";

import { snapshotQuarantineContract } from "../src/snapshot-transfer.js";

// Track 50 T1 F1b (a): opening a native received-certificate wrapper decodes it and, before the fix,
// always re-encodes the decoded record to prove the stored bytes are in canonical form. The decoder
// already reports that (decodeCanonicalExactness: "An exact result lets a caller skip its re-encode
// comparison; anything else keeps it"). A received turnover pass opens about 100 wrappers (about
// 730 KB of re-encodes per steady pass in the room-retention host: TURNOVER_EXACT_BYTES_SITE, Track
// 50 T1). Exact wrappers open with no re-encode; a non-exact wrapper always re-encodes and is
// refused exactly as before. Model: packages/storage/formal/received-certificate-exactness.qnt.
const { wrapReceivedCertificate, openReceivedCertificate } = snapshotQuarantineContract;
const incarnation = "incarnation-1";
const certificate = encodeCanonical({ kind: "received-certificate", bytes: new Uint8Array(64).fill(7) });

function encodes(run: () => unknown): { readonly value: unknown; readonly encodes: number } {
	let count = 0;
	observeCanonicalCalls((kind) => {
		if (kind === "encode") count++;
	});
	try {
		return { value: run(), encodes: count };
	} finally {
		observeCanonicalCalls(undefined);
	}
}

afterEach(() => observeCanonicalCalls(undefined));

describe("opening a native received-certificate wrapper", () => {
	it("opens an exact wrapper without re-encoding it", () => {
		const wrapper = wrapReceivedCertificate(incarnation, certificate);
		const opened = encodes(() => openReceivedCertificate(incarnation, wrapper));
		expect(opened.value).toEqual(certificate);
		expect(opened.encodes).toBe(0);
	});

	it("re-encodes a non-exact wrapper and refuses it as before", () => {
		// A leading BOM in the incarnation string decodes (the decoder strips it) but is not the
		// canonical form, which omits it: the decoder reports the bytes non-exact.
		const wrapper = encodeCanonical({
			incarnation: `\uFEFF${incarnation}`,
			exactReceivedCertificateBytes: certificate,
		});
		let refusal: unknown;
		const opened = encodes(() => {
			try {
				return openReceivedCertificate(incarnation, wrapper);
			} catch (error) {
				refusal = error;
				return undefined;
			}
		});
		expect(opened.value).toBeUndefined();
		expect(String((refusal as Error).message)).toContain("snapshot received certificate wrapper is invalid");
		expect(opened.encodes).toBe(1);
	});

	it("refuses the other malformed wrappers exactly as before", () => {
		const cases: unknown[] = [
			wrapReceivedCertificate("other-incarnation", certificate),
			encodeCanonical({ incarnation, exactReceivedCertificateBytes: certificate, extra: 1 }),
			encodeCanonical({ incarnation }),
			encodeCanonical([incarnation, certificate]),
			new Uint8Array([...wrapReceivedCertificate(incarnation, certificate), 0]),
		];
		for (const wrapper of cases)
			expect(() => openReceivedCertificate(incarnation, wrapper)).toThrow(
				"snapshot received certificate wrapper is invalid"
			);
		expect(openReceivedCertificate(incarnation, null)).toBeNull();
	});
});
