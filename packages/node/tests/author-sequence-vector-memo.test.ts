import { describe, expect, it, vi } from "vitest";

import {
	type AuthorSequenceVector,
	AuthorSvMemo,
	type AuthorSvVertexEntry,
	buildAuthorSequenceVector,
	computeCoveredDigestFingerprint,
	diffAuthorSequenceVector,
	encodeAuthorSequenceVector,
	encodeAuthorSvDeltaBatch,
} from "../src/internal/author-sequence-vector.js";

const anchor = "f".repeat(64);
const authors = Object.freeze(["alice", "bob"]);

function row(i: number, sequence = Math.floor(i / 2)): AuthorSvVertexEntry {
	return Object.freeze({
		author: authors[i % 2],
		authorSequence: sequence,
		digest: i.toString(16).padStart(64, "0"),
		envelopeBytes: Uint8Array.of(i),
	});
}

function graphOf(rows: readonly AuthorSvVertexEntry[]): {
	graphVersion: number;
	index: { size: number; publishedSince(position: number): string[] };
	closeAuthors: Map<string, AuthorSvVertexEntry>;
	quarantinedDigests: Set<string>;
} {
	const published = [anchor, ...rows.map((r) => r.digest)];
	return {
		graphVersion: rows.length,
		index: { size: published.length, publishedSince: (position) => published.slice(position) },
		closeAuthors: new Map(rows.map((r) => [r.digest, r])),
		quarantinedDigests: new Set(),
	};
}

function vector(rows: readonly AuthorSvVertexEntry[], memo?: AuthorSvMemo): AuthorSequenceVector {
	return buildAuthorSequenceVector(
		{
			epochAnchorDigest: anchor,
			authors,
			heldSequencesByAuthor: new Map(
				authors.map((author) => [author, rows.filter((r) => r.author === author).map((r) => r.authorSequence)])
			),
			heldVertices: rows,
		},
		memo
	);
}

describe("per-registration advisory SV metadata", () => {
	it("isolates fingerprints, reuses a frozen summary and rebuilds it after a gap-filling append", () => {
		const rows = Array.from({ length: 9 }, (_, i) => row(i)).filter((r) => r.digest !== row(2).digest);
		const graph = graphOf(rows);
		const current = (): AuthorSvMemo | undefined => AuthorSvMemo.current(graph, anchor, authors);
		expect(current()).toBeUndefined();
		const memo = current();
		if (memo === undefined) throw new Error("expected live memo");
		const build = vi.fn(() => vector(rows, memo));
		const first = memo.read("ask", build);
		expect(first).toEqual(vector(rows));
		first?.coveredDigestFingerprint?.fill(0);
		const reply = current()?.read("reply", build);
		expect(reply).toEqual({ ...vector(rows), kind: "reply" });
		expect(Object.isFrozen(reply?.gaps[0])).toBe(true);
		expect(Object.isFrozen(reply?.highSeqs)).toBe(true);
		expect(build).toHaveBeenCalledTimes(1);

		const inserted = row(2);
		rows.push(inserted);
		graph.closeAuthors.set(inserted.digest, inserted);
		graph.graphVersion++;
		graph.index.size++;
		graph.index.publishedSince = (): string[] => [inserted.digest];
		expect(current()).toBe(memo);
		const next = current()?.read("ask", build);
		expect(next).toEqual(vector(rows));
		expect(next?.gaps).toHaveLength(0);
		expect(build).toHaveBeenCalledTimes(2);
	});

	it("populates only requested local contributions and shares them across different peers", () => {
		const rows = Array.from({ length: 256 }, (_, i) => row(i));
		const graph = graphOf(rows);
		const lookup = vi.spyOn(graph.closeAuthors, "has");
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
		const memo = AuthorSvMemo.current(graph, anchor, authors);
		if (memo === undefined) throw new Error("expected live memo");
		const plan = (remoteSv: AuthorSequenceVector): void => {
			const input = { localAnchorDigest: anchor, localAuthors: authors, localVertices: rows, remoteSv };
			expect(diffAuthorSequenceVector(input, memo)).toEqual(diffAuthorSequenceVector(input));
		};
		plan(vector([]));
		expect(lookup).not.toHaveBeenCalled();
		plan(vector(rows.slice(0, 192)));
		expect(lookup).toHaveBeenCalledTimes(192);
		plan(vector(rows.slice(64)));
		expect(lookup).toHaveBeenCalledTimes(256);
		expect(vector(rows, memo)).toEqual(vector(rows));
		expect(lookup).toHaveBeenCalledTimes(256);
	});

	it("matches fresh vectors, varying subsets, fallback reasons and batch bytes including clamped coverage", () => {
		const rows = Array.from({ length: 520 }, (_, i) => row(i, 2 * Math.floor(i / 2) + 1));
		rows.push(row(520, Number.MAX_SAFE_INTEGER));
		const graph = graphOf(rows);
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
		const memo = AuthorSvMemo.current(graph, anchor, authors);
		if (memo === undefined) throw new Error("expected live memo");
		const base = vector(rows);
		expect(base.truncated).toBe(true);
		const remotes: AuthorSequenceVector[] = [
			vector([]),
			...Array.from({ length: 8 }, (_, offset) => vector(rows.filter((_, i) => i % 8 !== offset))),
			base,
			{ ...base, coveredDigestFingerprint: undefined },
			{ ...base, coveredDigestFingerprint: new Uint8Array(8) },
			{ ...base, epochAnchorDigest: "0".repeat(64) },
			{ ...base, highSeqs: [...base.highSeqs, 1] },
			vector([...rows, row(521, 0)]),
		];
		for (const remoteSv of remotes) {
			const input = { localAnchorDigest: anchor, localAuthors: authors, localVertices: rows, remoteSv };
			const fresh = diffAuthorSequenceVector(input);
			const reused = diffAuthorSequenceVector(input, memo);
			expect(reused).toEqual(fresh);
			expect(reused.batches.map(encodeAuthorSvDeltaBatch)).toEqual(fresh.batches.map(encodeAuthorSvDeltaBatch));
		}
		expect(encodeAuthorSequenceVector(vector(rows, memo))).toEqual(encodeAuthorSequenceVector(base));
		const digests = [rows[0].digest, "invalid", rows[0].digest, rows[1].digest];
		expect(memo.fingerprint(new Set(digests))).toEqual(computeCoveredDigestFingerprint(digests));
		const fork = { ...rows[0], digest: "e".repeat(64) };
		const input = { localAnchorDigest: anchor, localAuthors: authors, localVertices: [...rows, fork], remoteSv: base };
		expect(diffAuthorSequenceVector(input, memo)).toEqual(diffAuthorSequenceVector(input));
	});

	it("drops reuse on changed ownership, rollback, quarantine, retirement and outside the retention bound", () => {
		const rows = Array.from({ length: 12 }, (_, i) => row(i));
		const graph = graphOf(rows);
		const current = (): AuthorSvMemo | undefined => AuthorSvMemo.current(graph, anchor, authors);
		expect(current()).toBeUndefined();
		const first = current();
		expect(first).toBeDefined();
		expect(AuthorSvMemo.current(graphOf(rows), anchor, authors)).not.toBe(first);
		expect(AuthorSvMemo.current(graph, "a".repeat(64), authors)).not.toBe(first);
		const beforeAcl = current();
		expect(AuthorSvMemo.current(graph, anchor, Object.freeze([...authors]))).not.toBe(beforeAcl);
		const beforeIndex = current();
		graph.index = { ...graph.index };
		expect(current()).not.toBe(beforeIndex);
		const beforeMap = current();
		graph.closeAuthors = new Map(graph.closeAuthors);
		expect(current()).not.toBe(beforeMap);
		const beforeRollback = current();
		graph.graphVersion--;
		graph.closeAuthors.delete(rows[0].digest);
		graph.index.size--;
		expect(current()).not.toBe(beforeRollback);
		const beforeQuarantine = current();
		graph.quarantinedDigests.add(rows[1].digest);
		expect(current()).toBeUndefined();
		graph.quarantinedDigests.clear();
		expect(current()).toBeUndefined();
		const retired = current();
		expect(retired).toBeDefined();
		expect(retired).not.toBe(beforeQuarantine);
		AuthorSvMemo.retire(graph);
		expect(current()).toBeUndefined();
		expect(current()).not.toBe(retired);
		graph.graphVersion++;
		expect(current()).toBeUndefined();
		for (const size of [1, 4097]) {
			const bypassed = graphOf(Array.from({ length: size }, (_, i) => row(i)));
			expect(AuthorSvMemo.current(bypassed, anchor, authors)).toBeUndefined();
			expect(AuthorSvMemo.current(bypassed, anchor, authors)).toBeUndefined();
		}
	});
});
