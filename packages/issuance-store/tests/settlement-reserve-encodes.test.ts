import type * as Canonical from "@ts-drp/canonical";
import { describe, expect, it, vi } from "vitest";

import { type IssuanceRetirementRows, issuanceSettlementReplacementReserveCharge } from "../src/retirement.js";

// Track 49 (docs/realtime-latency/tracks/49-per-move-storage): a settlement Writer's admission charges one
// settlement replacement per own row of the move's epoch. Each charge took the row's and its outbox row's
// widths by encoding both, so every move paid 2 encodes per row already in its epoch: the cost grew with how deep
// into the epoch the move was. The rows were encoded as a whole a moment earlier (unsignedRowsWidth), so their
// widths follow from the codec's width rules without encoding them again.

const recorder = vi.hoisted(() => ({ on: false, rows: 0, outboxes: 0, total: 0 }));
vi.mock("@ts-drp/canonical", async (importOriginal) => {
	const original = await importOriginal<typeof Canonical>();
	return {
		...original,
		encodeCanonical: (...args: Parameters<typeof original.encodeCanonical>): Uint8Array => {
			const value = args[0] as Record<string, unknown> | null;
			if (recorder.on) {
				recorder.total++;
				if (typeof value === "object" && value !== null && Object.hasOwn(value, "authorSequence")) {
					if (Object.hasOwn(value, "canonicalPreimageBytes")) recorder.rows++;
					if (Object.hasOwn(value, "publishState")) recorder.outboxes++;
				}
			}
			return original.encodeCanonical(...args);
		},
	};
});

const { encodeCanonical, hashDomain } = await vi.importActual<typeof Canonical>("@ts-drp/canonical");
const scope = { objectId: "settlement-reserve-encodes", author: "a".repeat(64) };
const digestHex = (seed: number): string => seed.toString(16).padStart(64, "0");
const preimage = (sequence: number, epoch: number): Uint8Array =>
	encodeCanonical({
		anchor: digestHex(epoch + 1),
		author: scope.author,
		authorSequence: sequence,
		dependencies: [digestHex(1_000_000 + sequence)],
		epoch,
		kind: "drp-vertex",
		logicalTime: 1_000 + 2 * sequence,
		objectId: scope.objectId,
		operation: { action: "place", id: `block-${sequence}`, payload: "x".repeat(64), x: sequence % 16, y: 3 },
		protocolMajor: 3,
	});
const digestOf = (bytes: Uint8Array): Uint8Array => hashDomain("ts-drp/vertex/v3", bytes);
const signature = new Uint8Array(64).fill(7);

/**
 * The Writer after `count` signed own moves, all in `epoch`.
 * @param count - Own moves already issued.
 * @param epoch - Their epoch.
 * @returns The Writer's rows.
 */
function writerRows(count: number, epoch: number): IssuanceRetirementRows {
	const issued = Array.from({ length: count }, (_, authorSequence) => {
		const canonicalPreimageBytes = preimage(authorSequence, epoch);
		return { ...scope, authorSequence, canonicalPreimageBytes, digest: digestOf(canonicalPreimageBytes), signature };
	});
	return {
		lineages: [{ ...scope, next: count, exhausted: false, prunedThroughAuthorSequence: null }],
		issued,
		outbox: issued.map((row) => ({
			...scope,
			authorSequence: row.authorSequence,
			digest: row.digest,
			publishState: "published" as const,
		})),
		plans: [],
	};
}

/**
 * One admission charge of the move after `prior` own moves of the same epoch.
 * @param prior - Own moves of the epoch before this one.
 * @returns Encodes during the warm charge, and its sources.
 */
function charge(prior: number): { rows: number; outboxes: number; total: number; sources: number } {
	const epoch = 7;
	const rows = writerRows(prior, epoch);
	const bytes = preimage(prior, epoch);
	const move = { authorSequence: prior, canonicalPreimageBytes: bytes, digest: digestOf(bytes) };
	issuanceSettlementReplacementReserveCharge(rows, scope, move, { maxDependencies: 16 }); // warm
	Object.assign(recorder, { on: true, rows: 0, outboxes: 0, total: 0 });
	const { sources } = issuanceSettlementReplacementReserveCharge(rows, scope, move, { maxDependencies: 16 });
	recorder.on = false;
	return { rows: recorder.rows, outboxes: recorder.outboxes, total: recorder.total, sources };
}

describe("settlement replacement reserve: row widths cost no per-row encode (count-based)", () => {
	it("a move deep into its epoch costs no more encodes than the epoch's first move", () => {
		const early = charge(0);
		const deep = charge(40);
		expect([early.sources, deep.sources]).toEqual([1, 41]);
		expect(early.rows + early.outboxes, "row and outbox encodes, first move of the epoch").toBe(0);
		expect(deep.rows + deep.outboxes, "row and outbox encodes, 41st move of the epoch").toBe(0);
		expect(deep.total - early.total, "encodes added by 40 more own rows in the epoch").toBe(0);
	});
});
