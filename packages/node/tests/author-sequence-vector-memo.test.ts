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

	it("carries digest contributions across multi-append bursts without re-hashing cached rows", () => {
		const rows = Array.from({ length: 64 }, (_, i) => row(i));
		const published = [anchor, ...rows.map((r) => r.digest)];
		const graph = {
			graphVersion: rows.length,
			index: { size: published.length, publishedSince: (position: number): string[] => published.slice(position) },
			closeAuthors: new Map(rows.map((r) => [r.digest, r])),
			quarantinedDigests: new Set<string>(),
		};
		const appendBurst = (count: number): void => {
			for (let i = 0; i < count; i++) {
				const next = row(rows.length);
				rows.push(next);
				published.push(next.digest);
				graph.closeAuthors.set(next.digest, next);
				graph.graphVersion++;
				graph.index.size++;
			}
		};

		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
		const memo = AuthorSvMemo.current(graph, anchor, authors);
		if (memo === undefined) throw new Error("expected live memo");
		const initial = memo.read("ask", () => vector(rows, memo));
		expect(initial).toStrictEqual(vector(rows));

		const lookup = vi.spyOn(graph.closeAuthors, "has");
		for (const step of [0, 1, 2, 4, 8, 32]) {
			lookup.mockClear();
			appendBurst(step);
			const active = AuthorSvMemo.current(graph, anchor, authors);
			expect(active).toBe(memo);
			const built = active?.read("ask", () => vector(rows, active));
			const fresh = vector(rows);
			expect(built).toStrictEqual(fresh);
			expect(built).toBeDefined();
			if (built === undefined) throw new Error("expected vector");
			expect(encodeAuthorSequenceVector(built)).toStrictEqual(encodeAuthorSequenceVector(fresh));

			// Previously cached rows stay in `#offsets`: only the `step` newly appended digests
			// are checked in `current()` and inserted once in `fingerprint()`.
			expect(lookup).toHaveBeenCalledTimes(step * 2);

			const remoteSv = vector(rows.slice(0, Math.max(0, rows.length - Math.max(step, 1))));
			const diffInput = { localAnchorDigest: anchor, localAuthors: authors, localVertices: rows, remoteSv };
			expect(diffAuthorSequenceVector(diffInput, active)).toStrictEqual(diffAuthorSequenceVector(diffInput));
		}
	});

	it("falls back to a fresh memo when multi-append carry-forward preconditions fail", () => {
		const makeLive = (): {
			rows: AuthorSvVertexEntry[];
			published: string[];
			graph: {
				graphVersion: number;
				index: { size: number; publishedSince(position: number): string[] };
				closeAuthors: Map<string, AuthorSvVertexEntry>;
				quarantinedDigests: Set<string>;
			};
			memo: AuthorSvMemo;
		} => {
			const rows = Array.from({ length: 12 }, (_, i) => row(i));
			const published = [anchor, ...rows.map((r) => r.digest)];
			const graph = {
				graphVersion: rows.length,
				index: { size: published.length, publishedSince: (position: number): string[] => published.slice(position) },
				closeAuthors: new Map(rows.map((r) => [r.digest, r])),
				quarantinedDigests: new Set<string>(),
			};
			expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
			const memo = AuthorSvMemo.current(graph, anchor, authors);
			if (memo === undefined) throw new Error("expected live memo");
			expect(memo.read("ask", () => vector(rows, memo))).toStrictEqual(vector(rows));
			return { rows, published, graph, memo };
		};

		// 1. Duplicate digest within the burst.
		{
			const { rows, published, graph, memo } = makeLive();
			const a = row(12);
			const b = row(13);
			rows.push(a, b);
			graph.closeAuthors.set(a.digest, a);
			graph.closeAuthors.set(b.digest, b);
			published.push(a.digest, a.digest);
			graph.graphVersion += 2;
			graph.index.size += 2;
			const next = AuthorSvMemo.current(graph, anchor, authors);
			expect(next).toBeDefined();
			expect(next).not.toBe(memo);
		}

		// 2. Digest already cached in `#offsets`.
		{
			const { rows, published, graph, memo } = makeLive();
			const a = row(12);
			const b = row(13);
			rows.push(a, b);
			graph.closeAuthors.set(a.digest, a);
			graph.closeAuthors.set(b.digest, b);
			published.push(rows[0].digest, b.digest);
			graph.graphVersion += 2;
			graph.index.size += 2;
			const next = AuthorSvMemo.current(graph, anchor, authors);
			expect(next).toBeDefined();
			expect(next).not.toBe(memo);
		}

		// 3. Published digest missing from `closeAuthors`.
		{
			const { rows, published, graph, memo } = makeLive();
			const a = row(12);
			const b = row(13);
			rows.push(a, b);
			graph.closeAuthors.set(a.digest, a);
			graph.closeAuthors.set(b.digest, b);
			published.push(a.digest, "e".repeat(64));
			graph.graphVersion += 2;
			graph.index.size += 2;
			const next = AuthorSvMemo.current(graph, anchor, authors);
			expect(next).toBeDefined();
			expect(next).not.toBe(memo);
		}

		// 4. `publishedSince` length does not match `delta`.
		{
			const { rows, graph, memo } = makeLive();
			const a = row(12);
			const b = row(13);
			rows.push(a, b);
			graph.closeAuthors.set(a.digest, a);
			graph.closeAuthors.set(b.digest, b);
			graph.graphVersion += 2;
			graph.index.size += 2;
			graph.index.publishedSince = (): string[] => [a.digest];
			const next = AuthorSvMemo.current(graph, anchor, authors);
			expect(next).toBeDefined();
			expect(next).not.toBe(memo);
		}

		// 5. `index.size` delta diverges from `graphVersion` delta.
		{
			const { rows, published, graph, memo } = makeLive();
			const a = row(12);
			const b = row(13);
			rows.push(a, b);
			graph.closeAuthors.set(a.digest, a);
			graph.closeAuthors.set(b.digest, b);
			published.push(a.digest, b.digest, "d".repeat(64));
			graph.graphVersion += 2;
			graph.index.size += 3;
			const next = AuthorSvMemo.current(graph, anchor, authors);
			expect(next).toBeDefined();
			expect(next).not.toBe(memo);
		}
	});

	it("handles 7 -> 8 -> ... -> 4096 -> 4097 retention boundaries including multi-append crossings", () => {
		const rows = Array.from({ length: 7 }, (_, i) => row(i));
		const published = [anchor, ...rows.map((r) => r.digest)];
		const graph = {
			graphVersion: rows.length,
			index: { size: published.length, publishedSince: (position: number): string[] => published.slice(position) },
			closeAuthors: new Map(rows.map((r) => [r.digest, r])),
			quarantinedDigests: new Set<string>(),
		};
		const appendTo = (targetSize: number): void => {
			while (rows.length < targetSize) {
				const next = row(rows.length);
				rows.push(next);
				published.push(next.digest);
				graph.closeAuthors.set(next.digest, next);
				graph.graphVersion++;
				graph.index.size++;
			}
		};

		// Below lower bound (7): never allocates or promotes.
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();

		// Crossing 7 -> 8: first hit arms promotion, second creates memo.
		appendTo(8);
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
		const memo = AuthorSvMemo.current(graph, anchor, authors);
		if (memo === undefined) throw new Error("expected memo at 8 rows");
		expect(memo.read("ask", () => vector(rows, memo))).toStrictEqual(vector(rows));

		// Multi-append bursts growing `#bytes` all the way to the 4096 upper bound.
		for (const target of [16, 64, 512, 4090, 4096]) {
			appendTo(target);
			const active = AuthorSvMemo.current(graph, anchor, authors);
			expect(active).toBe(memo);
			expect(active?.read("ask", () => vector(rows, active))).toStrictEqual(vector(rows));
		}

		// Crossing 4096 -> 4097 evicts the memo cleanly.
		appendTo(4097);
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();

		// Multi-append burst jumping directly across 4096 (4090 -> 4097) also evicts cleanly.
		const jumpRows = Array.from({ length: 4090 }, (_, i) => row(i));
		const jumpPublished = [anchor, ...jumpRows.map((r) => r.digest)];
		const jumpGraph = {
			graphVersion: jumpRows.length,
			index: {
				size: jumpPublished.length,
				publishedSince: (position: number): string[] => jumpPublished.slice(position),
			},
			closeAuthors: new Map(jumpRows.map((r) => [r.digest, r])),
			quarantinedDigests: new Set<string>(),
		};
		expect(AuthorSvMemo.current(jumpGraph, anchor, authors)).toBeUndefined();
		const jumpMemo = AuthorSvMemo.current(jumpGraph, anchor, authors);
		if (jumpMemo === undefined) throw new Error("expected memo at 4090 rows");
		expect(jumpMemo.read("ask", () => vector(jumpRows, jumpMemo))).toStrictEqual(vector(jumpRows));
		for (let i = 0; i < 7; i++) {
			const next = row(jumpRows.length);
			jumpRows.push(next);
			jumpPublished.push(next.digest);
			jumpGraph.closeAuthors.set(next.digest, next);
			jumpGraph.graphVersion++;
			jumpGraph.index.size++;
		}
		expect(AuthorSvMemo.current(jumpGraph, anchor, authors)).toBeUndefined();
	});

	it("omits coveredDigestFingerprint from read() results when absent to match buildAuthorSequenceVector", () => {
		const rows = Array.from({ length: 10 }, (_, i) => row(i));
		const graph = graphOf(rows);
		expect(AuthorSvMemo.current(graph, anchor, authors)).toBeUndefined();
		const memo = AuthorSvMemo.current(graph, anchor, authors);
		if (memo === undefined) throw new Error("expected live memo");

		const buildNoFp = (kind: "ask" | "reply" = "ask"): AuthorSequenceVector =>
			buildAuthorSequenceVector({
				epochAnchorDigest: anchor,
				authors,
				heldSequencesByAuthor: new Map(
					authors.map((author) => [author, rows.filter((r) => r.author === author).map((r) => r.authorSequence)])
				),
				kind,
			});

		const freshAsk = buildNoFp("ask");
		const freshReply = buildNoFp("reply");
		expect(Object.hasOwn(freshAsk, "coveredDigestFingerprint")).toBe(false);

		const readAsk = memo.read("ask", () => buildNoFp("ask"));
		const readReply = memo.read("reply", () => buildNoFp("reply"));
		expect(readAsk).toStrictEqual(freshAsk);
		expect(readReply).toStrictEqual(freshReply);
		expect(Object.hasOwn(readAsk as object, "coveredDigestFingerprint")).toBe(false);
		expect(Object.hasOwn(readReply as object, "coveredDigestFingerprint")).toBe(false);

		// Also strip an explicit `coveredDigestFingerprint: undefined` own property from custom builders.
		const graph2 = graphOf(rows);
		expect(AuthorSvMemo.current(graph2, anchor, authors)).toBeUndefined();
		const memo2 = AuthorSvMemo.current(graph2, anchor, authors);
		if (memo2 === undefined) throw new Error("expected live memo");
		const readStripped = memo2.read("ask", () => Object.freeze({ ...freshAsk, coveredDigestFingerprint: undefined }));
		expect(readStripped).toStrictEqual(freshAsk);
		expect(Object.hasOwn(readStripped as object, "coveredDigestFingerprint")).toBe(false);
	});
});
