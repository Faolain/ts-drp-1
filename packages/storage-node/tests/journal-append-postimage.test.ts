import type * as canonicalModule from "@ts-drp/canonical";
import type * as encodingCaptureModule from "@ts-drp/canonical/encoding-capture";
import { type AppendAcceptedVertexResult, encodeJournalRetirementControl } from "@ts-drp/live-journal";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { anchorMaterial } from "../../../tests/fixtures/journal-anchor-read/material.js";
import type * as sqliteIteratorModule from "../src/internal/sqlite-iterator.js";
import { createNodeDurableLiveJournalStore } from "../src/live-journal.js";

// Delta program S4 (decision row 128). A source-bound append (the creator's journal append of a settled
// move) checks the object's whole retirement image before and after its row, inside its write
// transaction, and reads it back after COMMIT. The postimage is the verified preimage plus the one
// appended row and the one header row it advanced, so the append's work must not grow with the
// journal: the same rows scanned, rows captured and image hashes whether the journal holds 8 rows or 48.

// Native rows the store iterates (a full image scan reads each scope and accepted row once).
const scans = vi.hoisted(() => ({ rows: 0 }));
vi.mock("../src/internal/sqlite-iterator.js", async (importOriginal) => {
	const original = await importOriginal<typeof sqliteIteratorModule>();
	return {
		...original,
		iterateSqliteRows: function* (
			...args: Parameters<typeof original.iterateSqliteRows>
		): ReturnType<typeof original.iterateSqliteRows> {
			for (const row of original.iterateSqliteRows(...args)) {
				scans.rows++;
				yield row;
			}
		},
	};
});
// Canonical captures and encodes of the retirement image codec (one or more per captured row), public
// canonical encodes (the image assembly's per-frame prefix checks among them) and image hashes.
const work = vi.hoisted(() => ({ captured: 0, encodes: 0, imageHash: 0 }));
vi.mock("@ts-drp/canonical/encoding-capture", async (importOriginal) => {
	const original = await importOriginal<typeof encodingCaptureModule>();
	return {
		...original,
		createCanonicalEncodingCapture: (): ReturnType<typeof original.createCanonicalEncodingCapture> => {
			const owner = original.createCanonicalEncodingCapture();
			return Object.freeze({
				capture: (...args: Parameters<typeof owner.capture>) => {
					work.captured++;
					return owner.capture(...args);
				},
				encode: (...args: Parameters<typeof owner.encode>) => {
					work.captured++;
					return owner.encode(...args);
				},
				release: () => owner.release(),
			});
		},
	};
});
vi.mock("@ts-drp/canonical", async (importOriginal) => {
	const original = await importOriginal<typeof canonicalModule>();
	return {
		...original,
		encodeCanonical: (...args: Parameters<typeof original.encodeCanonical>): Uint8Array<ArrayBufferLike> => {
			work.encodes++;
			return original.encodeCanonical(...args);
		},
		hashDomain: (...args: Parameters<typeof original.hashDomain>): Uint8Array<ArrayBufferLike> => {
			if (args[0] === "ts-drp/live-journal-retirement-image/v1") work.imageHash++;
			return original.hashDomain(...args);
		},
	};
});

function must<T>(result: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false }>): T {
	if (!result.ok) throw new Error(`fixture refused: ${JSON.stringify(result)}`);
	return result.value;
}
type Work = Readonly<{ scanned: number; captured: number; encodes: number; imageHash: number }>;

/** One more source-bound append to a journal of `rows` rows, and the work it and its next image read did. */
async function appendWork(rows: number): Promise<Readonly<{ append: Work; readback: Work; rowCount: number }>> {
	const directory = await mkdtemp(join(tmpdir(), "ts-drp-journal-append-postimage-"));
	const current = anchorMaterial(0),
		selector = { objectId: current.scope.objectId };
	const store = createNodeDurableLiveJournalStore({ primaryFilename: join(directory, "journal.sqlite") });
	if (!store.readRetirementImage) throw new Error("journal retirement unavailable");
	const readImage = store.readRetirementImage.bind(store);
	const sourceBound = async (ordinal: number): Promise<Extract<AppendAcceptedVertexResult, { ok: true }>> => {
		const before = must(await readImage(selector));
		const appended = await store.appendAccepted({
			scope: current.scope,
			sourceKind: "local-issued",
			author: "creator",
			authorSequence: ordinal,
			vertexDigest: ordinal.toString(16).padStart(64, "a"),
			expectedNativeImage: {
				imageDigest: before.image.imageDigest,
				controlBytes: before.control === null ? null : encodeJournalRetirementControl(before.control),
			},
		});
		if (!appended.ok || appended.nativeImage === undefined)
			throw new Error(`source-bound append refused: ${JSON.stringify(appended)}`);
		return appended;
	};
	const measured = async <T>(operation: () => Promise<T>): Promise<[T, Work]> => {
		scans.rows = 0;
		work.captured = 0;
		work.encodes = 0;
		work.imageHash = 0;
		const result = await operation();
		return [result, { scanned: scans.rows, captured: work.captured, encodes: work.encodes, imageHash: work.imageHash }];
	};
	try {
		expect(await store.installGenesis(current.install)).toMatchObject({ ok: true });
		for (let ordinal = 0; ordinal < rows - 1; ordinal++)
			expect(
				await store.appendAccepted({
					scope: current.scope,
					sourceKind: "local-issued",
					author: "creator",
					authorSequence: ordinal,
					vertexDigest: ordinal.toString(16).padStart(64, "0"),
				})
			).toMatchObject({ ok: true });
		// A first source-bound append settles the steady state (addressed watermark, verified image).
		await sourceBound(rows - 1);
		const [appended, append] = await measured(() => sourceBound(rows));
		const [after, readback] = await measured(async () => must(await readImage(selector)));
		expect(after.image.imageDigest).toBe(required(appended.nativeImage).imageDigest);
		return { append, readback, rowCount: after.image.rowCount };
	} finally {
		await store.close();
		await rm(directory, { recursive: true, force: true });
	}
}

describe("source-bound journal append work is independent of the journal's length", () => {
	test("an append to 8 rows and to 48 rows scans, captures, encodes and hashes the same", async () => {
		const small = await appendWork(8);
		const large = await appendWork(48);
		console.info("source-bound append work", JSON.stringify({ small, large }));
		expect(small.rowCount).toBe(9);
		expect(large.rowCount).toBe(49);
		// The append's window includes the caller's own source check (an image read, answered unchanged
		// after the previous append's readback). The append must not grow with the journal, and the image
		// read after it must answer without a scan:
		expect(large.append).toEqual(small.append);
		expect(large.readback).toEqual({ scanned: 0, captured: 0, encodes: 0, imageHash: 0 });
		expect(large.append.imageHash).toBeLessThanOrEqual(1);
	});
});

describe("a derived append postimage equals a full native capture", () => {
	test("appends across two scopes (the older scope's row lands before the newer scope's rows) cross-check in full", async () => {
		// Row 128's derivation is subsumed by row 136 (Q1): the append derives through Q1's own-append image, whose
		// counts and debug cross-check (TS_DRP_DEBUG_QUOTE_STATE=1) this case reads (coordinator ruling 2026-12-04).
		const { journalOwnAppendImageCounts } = await import("../src/internal/journal-own-append-image.js");
		const directory = await mkdtemp(join(tmpdir(), "ts-drp-journal-append-crosscheck-"));
		const old = anchorMaterial(0),
			current = anchorMaterial(1),
			selector = { objectId: current.scope.objectId };
		const store = createNodeDurableLiveJournalStore({ primaryFilename: join(directory, "journal.sqlite") });
		if (!store.readRetirementImage || !store.acquireRetirementControl)
			throw new Error("journal retirement unavailable");
		const readImage = store.readRetirementImage.bind(store);
		const previous = process.env.TS_DRP_DEBUG_QUOTE_STATE;
		process.env.TS_DRP_DEBUG_QUOTE_STATE = "1";
		try {
			expect(await store.installGenesis(old.install)).toMatchObject({ ok: true });
			for (let ordinal = 0; ordinal < 3; ordinal++)
				expect(
					await store.appendAccepted({
						scope: old.scope,
						sourceKind: "local-issued",
						author: "creator",
						authorSequence: ordinal,
						vertexDigest: ordinal.toString(16).padStart(64, "0"),
					})
				).toMatchObject({ ok: true });
			expect(await store.installEpochAnchor(current.install)).toMatchObject({ ok: true });
			for (let ordinal = 0; ordinal < 2; ordinal++)
				expect(
					await store.appendAccepted({
						scope: current.scope,
						sourceKind: "local-issued",
						author: "creator",
						authorSequence: ordinal,
						vertexDigest: ordinal.toString(16).padStart(64, "1"),
					})
				).toMatchObject({ ok: true });
			// The store's retirement control is settled; each append also advances it (outside the image).
			await must(await store.acquireRetirementControl(selector)).release();
			const sourceBound = async (
				scope: typeof current.scope,
				ordinal: number,
				digit: string
			): Promise<AppendAcceptedVertexResult> => {
				const before = must(await readImage(selector));
				const appended = await store.appendAccepted({
					scope,
					sourceKind: "local-issued",
					author: "creator",
					authorSequence: ordinal,
					vertexDigest: ordinal.toString(16).padStart(64, digit),
					expectedNativeImage: {
						imageDigest: before.image.imageDigest,
						controlBytes: before.control === null ? null : encodeJournalRetirementControl(before.control),
					},
				});
				return appended;
			};
			const start = journalOwnAppendImageCounts();
			const appendedCurrent = await sourceBound(current.scope, 2, "2");
			expect(appendedCurrent).toMatchObject({ ok: true });
			const appendedOld = await sourceBound(old.scope, 3, "3");
			const counts = journalOwnAppendImageCounts();
			console.info(
				"cross-checked append derivations",
				JSON.stringify({ start, counts, oldScopeAppend: appendedOld.ok })
			);
			// Every derivation was captured in full and compared (a divergence throws and the append fails).
			expect(counts.crossChecked - start.crossChecked).toBe(counts.derived - start.derived);
			expect(counts.derived - start.derived).toBe(appendedOld.ok ? 2 : 1);
			const final = must(await readImage(selector));
			expect(final.image.rowCount).toBe(appendedOld.ok ? 7 : 6);
		} finally {
			if (previous === undefined) delete process.env.TS_DRP_DEBUG_QUOTE_STATE;
			else process.env.TS_DRP_DEBUG_QUOTE_STATE = previous;
			await store.close();
			await rm(directory, { recursive: true, force: true });
		}
	});
});

function required<T>(value: T | null | undefined): T {
	if (value === null || value === undefined) throw new Error("expected fixture value is missing");
	return value;
}
