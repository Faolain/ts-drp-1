import { decodeCanonical, encodeCanonical } from "@ts-drp/canonical";
import {
	createEphemeralChannel,
	type EphemeralAuthorityContextInput,
	type EphemeralIngress,
	type EphemeralTransportPort,
	type EphemeralTransportSendInput,
} from "@ts-drp/ephemeral";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import {
	applyRemoteStepsToProseMirrorTransaction,
	applyRichTextOperation,
	buildAddMarkOp,
	buildDeleteOp,
	buildInsertOp,
	buildRemoveMarkOp,
	buildReplaceRangeOp,
	captureRelativeCursor,
	type CodeMirrorSelectionRange,
	compactRichTextEpoch,
	createCodeMirror6Binding,
	createRichTextEphemeralCursorSync,
	createRichTextState,
	createTipTapProseMirrorBinding,
	createV3RichTextDescriptor,
	decodeCompactRichTextOp,
	decodeRichTextCursorPayload,
	encodeCompactRichTextActionOp,
	encodeCompactRichTextOp,
	encodeRichTextCursorPayload,
	getRichTextTombstoneCount,
	getRichTextVisibleLength,
	getRichTextVisibleText,
	PROSEMIRROR_REMOTE_META_KEY,
	rebaseDisplacedRichTextOp,
	type RemotePeerCursor,
	resolveRelativeCursor,
	resolveRichTextMarks,
	RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES,
	RICHTEXT_LIMITS,
	RICHTEXT_MARK_TYPES,
	richTextBlueprint,
	richTextDeltaToProseMirrorSteps,
	type RichTextEditOperation,
	type RichTextMarkType,
	type RichTextState,
	richTextSyncBlueprint,
} from "../packages/blueprints/src/richtext/index.js";

function requireDefined<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be defined`);
	}
	return value;
}

function createPrng(seedInit: number): () => number {
	let s = seedInit >>> 0;
	return () => {
		s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
		return s / 0x1_0000_0000;
	};
}

function randInt(rng: () => number, maxExclusive: number): number {
	return Math.floor(rng() * maxExclusive);
}

const COST_GROWTH_FACTOR = 16;
/** Between linear (about 1) and quadratic (about `COST_GROWTH_FACTOR`), with a factor of 4 to spare on each side. */
const MAX_COST_GROWTH = 4;

/**
 * How much dearer one unit of work gets when the input grows `COST_GROWTH_FACTOR` times: about 1 when `run` is linear
 * (or n log n), about `COST_GROWTH_FACTOR` when it is quadratic. Both sides do the same number of units back to back,
 * so a slow or busy machine, or coverage instrumentation, slows both alike; an absolute time limit fails there.
 * Each side keeps its fastest round, because a pause (GC, preemption) can only add time. `prepare` returns a maker of
 * fresh inputs, one per run: the product caches indexes per state, and building them must count too.
 */
function perUnitCostGrowth<T>(
	largeSize: number,
	prepare: (size: number) => () => T,
	run: (input: T) => unknown
): number {
	const small = prepare(largeSize / COST_GROWTH_FACTOR);
	const large = prepare(largeSize);
	const timed = (inputs: readonly T[]): number => {
		const start = performance.now();
		for (const input of inputs) run(input);
		return performance.now() - start;
	};
	let smallMs = Infinity;
	let largeMs = Infinity;
	// At least 5 rounds, and more while they are cheap: a pause outweighs a run of 1 ms, so it takes many to miss them
	// all. A quadratic run can take 20 s; one round then shows it.
	const start = performance.now();
	const elapsed = (): number => performance.now() - start;
	for (let round = 0; elapsed() < (round < 5 ? 5_000 : 300); round += 1) {
		smallMs = Math.min(smallMs, timed(Array.from({ length: COST_GROWTH_FACTOR }, small)));
		largeMs = Math.min(largeMs, timed([large()]));
	}
	return largeMs / smallMs;
}

/** For inputs that are quick to build. */
function rebuilt<T>(build: (size: number) => T): (size: number) => () => T {
	return (size) => () => build(size);
}

/** For states that are slow to build: each input is a copy, which the product has no cached index for. */
function copiesOf(build: (size: number) => RichTextState): (size: number) => () => RichTextState {
	return (size) => {
		const state = build(size);
		return () => Object.freeze({ ...state });
	};
}

/** `count` live single-character runs whose authors alternate, so no two of them can merge. */
function alternatingRuns(count: number, authors: readonly [string, string], text: string): RichTextState["runs"] {
	const runs: RichTextState["runs"][number][] = [];
	for (let i = 0; i < count; i += 1) {
		runs.push(
			Object.freeze({
				id: Object.freeze([authors[i % 2 === 0 ? 0 : 1], Math.floor(i / 2)] as const),
				len: 1,
				text,
				originLeft: runs[i - 1]?.id ?? null,
				originRight: null,
				deleted: false,
			})
		);
	}
	return Object.freeze(runs);
}

interface CausalOpNode {
	readonly id: number;
	readonly deps: readonly number[];
	readonly op: RichTextEditOperation;
}

/** Generate a random valid topological order of `nodes` respecting `deps`. */
function randomTopologicalOrder(nodes: readonly CausalOpNode[], rng: () => number): CausalOpNode[] {
	const inDegree = new Int32Array(nodes.length);
	const children: number[][] = Array.from({ length: nodes.length }, () => []);
	for (let i = 0; i < nodes.length; i += 1) {
		const deps = requireDefined(nodes[i], "node").deps;
		inDegree[i] = deps.length;
		for (const dep of deps) {
			requireDefined(children[dep], "children[dep]").push(i);
		}
	}
	const ready: number[] = [];
	for (let i = 0; i < nodes.length; i += 1) {
		if (inDegree[i] === 0) ready.push(i);
	}
	const result: CausalOpNode[] = [];
	while (ready.length > 0) {
		const pick = randInt(rng, ready.length);
		const idx = requireDefined(ready[pick], "ready[pick]");
		ready[pick] = requireDefined(ready[ready.length - 1], "ready[last]");
		ready.pop();
		result.push(requireDefined(nodes[idx], "nodes[idx]"));
		for (const child of requireDefined(children[idx], "children[idx]")) {
			inDegree[child] = requireDefined(inDegree[child], "inDegree[child]") - 1;
			if (inDegree[child] === 0) ready.push(child);
		}
	}
	if (result.length !== nodes.length) throw new Error("cycle in causal op DAG");
	return result;
}

function alignCodePoint(text: string, offset: number): number {
	let pos = Math.max(0, Math.min(offset, text.length));
	if (pos > 0 && pos < text.length) {
		const code = text.charCodeAt(pos);
		const prev = text.charCodeAt(pos - 1);
		if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
			pos -= 1;
		}
	}
	return pos;
}

function alignCodePointEnd(text: string, start: number, rawEnd: number): number {
	let end = Math.max(start, Math.min(rawEnd, text.length));
	if (end > start && end < text.length) {
		const code = text.charCodeAt(end);
		const prev = text.charCodeAt(end - 1);
		if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
			end += 1;
		}
	}
	return end;
}

/** Create a pair of real `@ts-drp/ephemeral` `wireVersion: 4` channels connected via an in-memory wire capturing exact byte lengths. */
function createEphemeralV4Pair(authorityRef: { current: EphemeralAuthorityContextInput }): {
	chA: ReturnType<typeof createEphemeralChannel>;
	chB: ReturnType<typeof createEphemeralChannel>;
	capturedWireFrames: Uint8Array[];
} {
	const listenersA = new Set<(ingress: EphemeralIngress) => void>();
	const listenersB = new Set<(ingress: EphemeralIngress) => void>();
	const capturedWireFrames: Uint8Array[] = [];
	const authorA = "a".repeat(64);
	const authorB = "b".repeat(64);
	const peerToAuthor = new Map([
		["peer-a", authorA],
		["peer-b", authorB],
	]);

	const makePort = (
		senderPeer: string,
		remotePeer: string,
		ownListeners: Set<(ingress: EphemeralIngress) => void>,
		peerListeners: Set<(ingress: EphemeralIngress) => void>
	): EphemeralTransportPort & {
		authorForPeer(peerId: string): string | undefined;
		currentAuthority(): EphemeralAuthorityContextInput;
		isCurrentWriter(author: string): boolean;
		onPeerDisconnect(listener: (peerId: string) => void): () => void;
	} => ({
		localPeerId: senderPeer,
		authorizedPeers: () => [remotePeer],
		isAuthorized: (sender: string) => sender === remotePeer,
		authorForPeer: (peerId: string) => peerToAuthor.get(peerId),
		currentAuthority: () => authorityRef.current,
		isCurrentWriter: (author: string) => author === authorA || author === authorB,
		onPeerDisconnect: () => () => undefined,
		maxEnvelopeBytes: () => 1200,
		onMessage: (cb) => {
			ownListeners.add(cb);
			return () => ownListeners.delete(cb);
		},
		send: (input: EphemeralTransportSendInput): Promise<boolean> => {
			capturedWireFrames.push(input.bytes.slice());
			for (const cb of peerListeners) {
				cb({ bytes: input.bytes.slice(), sender: senderPeer });
			}
			return Promise.resolve(true);
		},
	});

	const chA = createEphemeralChannel(makePort("peer-a", "peer-b", listenersA, listenersB), {
		maxMessageBytes: 1200,
		maxSequencedKeys: 16,
		maxSequencedSenders: 16,
		wireVersion: 4,
	});
	const chB = createEphemeralChannel(makePort("peer-b", "peer-a", listenersB, listenersA), {
		maxMessageBytes: 1200,
		maxSequencedKeys: 16,
		maxSequencedSenders: 16,
		wireVersion: 4,
	});
	return { chA, chB, capturedWireFrames };
}

describe("Track 13c — Native Epoch-Compacted YATA/RGA + Peritext Rich-Text Blueprint (v3-richtext.v1)", () => {
	it("converges 100% across 2,000 concurrent 8-writer ops + Peritext marks + 10 hard epoch compactions (0 tombstones every cut)", () => {
		const rng = createPrng(0x13c2026);
		const desc = createV3RichTextDescriptor("Seed document for Track 13c collaborative editing.");
		const writers = Array.from({ length: 8 }, (_, i) => i.toString(16).padStart(64, "c"));
		const writerSeq = new Int32Array(writers.length);
		const numEpochs = 10;
		const opsPerEpoch = 200; // 10 * 200 = 2,000 ops total!

		let baseState = desc.initialState;
		let totalOpsExecuted = 0;

		for (let epoch = 0; epoch < numEpochs; epoch += 1) {
			// Each of the 8 writers starts from the exact compacted epoch base.
			const writerStates: RichTextState[] = writers.map(() => baseState);
			const writerSeen: Set<number>[] = writers.map(() => new Set<number>());
			const epochNodes: CausalOpNode[] = [];

			for (let step = 0; step < opsPerEpoch; step += 1) {
				const w = randInt(rng, writers.length);
				const author = requireDefined(writers[w], "writer");
				const seen = requireDefined(writerSeen[w], "writerSeen[w]");

				// Periodically gossip a subset of causal ops from other writers to simulate realistic concurrent DAG branching.
				if (epochNodes.length > 0 && rng() < 0.35) {
					const target = randInt(rng, epochNodes.length);
					// Deliver target and its transitive causal closure to writer w.
					const deliverClosure = (nodeId: number): void => {
						if (seen.has(nodeId)) return;
						const node = requireDefined(epochNodes[nodeId], "epochNode");
						for (const dep of node.deps) deliverClosure(dep);
						writerStates[w] = applyRichTextOperation(requireDefined(writerStates[w], "writerState"), node.op);
						seen.add(nodeId);
					};
					deliverClosure(target);
				}

				const st = requireDefined(writerStates[w], "writerState");
				const curSeq = requireDefined(writerSeq[w], "writerSeq[w]");
				const visText = getRichTextVisibleText(st);
				const visLen = visText.length;
				const roll = rng();
				let op: RichTextEditOperation;

				if (visLen === 0 || roll < 0.45) {
					// Insert 1..6 chars (ASCII + occasional UTF-8 / emoji).
					const chunks = ["a", "bc", "def ", "xyz!", "é", "🚀", "world "];
					const txt = requireDefined(chunks[randInt(rng, chunks.length)], "chunk");
					const pos = alignCodePoint(visText, randInt(rng, visLen + 1));
					op = buildInsertOp(st, author, curSeq, pos, txt);
					writerSeq[w] = curSeq + txt.length;
				} else if (roll < 0.65) {
					// Delete a random slice [from, to) aligned to UTF-16 codepoint boundaries.
					const from = alignCodePoint(visText, randInt(rng, visLen));
					const to = alignCodePointEnd(visText, from, from + 1 + randInt(rng, Math.min(4, visLen - from)));
					op = buildDeleteOp(st, author, curSeq, from, to);
					writerSeq[w] = curSeq + 1;
				} else if (roll < 0.78) {
					// Replace range aligned to UTF-16 codepoint boundaries.
					const from = alignCodePoint(visText, randInt(rng, visLen));
					const to = alignCodePointEnd(visText, from, from + 1 + randInt(rng, Math.min(3, visLen - from)));
					const replacement = requireDefined(["R", "ok", "★"][randInt(rng, 3)], "replacement");
					op = buildReplaceRangeOp(st, author, curSeq, from, to, replacement);
					writerSeq[w] = curSeq + replacement.length;
				} else if (roll < 0.92) {
					// Add Peritext mark across all 7 mark types.
					const from = alignCodePoint(visText, randInt(rng, visLen));
					const to = alignCodePointEnd(visText, from, from + 1 + randInt(rng, Math.min(8, visLen - from)));
					const markType: RichTextMarkType = requireDefined(
						RICHTEXT_MARK_TYPES[randInt(rng, RICHTEXT_MARK_TYPES.length)],
						"markType"
					);
					const attrs =
						markType === "link"
							? { href: `https://example.com/${step % 5}` }
							: markType === "comment"
								? { commentId: `c-${step % 4}` }
								: undefined;
					op = buildAddMarkOp(st, author, curSeq, from, to, markType, attrs);
					writerSeq[w] = curSeq + 1;
				} else {
					// Remove Peritext mark.
					const from = alignCodePoint(visText, randInt(rng, visLen));
					const to = alignCodePointEnd(visText, from, from + 1 + randInt(rng, Math.min(8, visLen - from)));
					const markType: RichTextMarkType = requireDefined(
						RICHTEXT_MARK_TYPES[randInt(rng, RICHTEXT_MARK_TYPES.length)],
						"markType"
					);
					op = buildRemoveMarkOp(st, author, curSeq, from, to, markType);
					writerSeq[w] = curSeq + 1;
				}

				const nodeId = epochNodes.length;
				const deps = Array.from(seen);
				epochNodes.push({ id: nodeId, deps, op });
				writerStates[w] = applyRichTextOperation(st, op);
				seen.add(nodeId);
				totalOpsExecuted += 1;
			}

			// Replay all 200 concurrent ops across 4 independent replicas in completely different random causal permutations!
			const replicaStates: RichTextState[] = [];
			for (let r = 0; r < 4; r += 1) {
				const order = randomTopologicalOrder(epochNodes, rng);
				let repState = baseState;
				for (const node of order) {
					repState = applyRichTextOperation(repState, node.op);
				}
				replicaStates.push(repState);
			}

			// Assert 100% convergence across all 4 independent delivery orders!
			const replica0 = requireDefined(replicaStates[0], "replicaStates[0]");
			const refText = getRichTextVisibleText(replica0);
			const refMarks = resolveRichTextMarks(replica0);
			for (let r = 1; r < 4; r += 1) {
				const replicaR = requireDefined(replicaStates[r], `replicaStates[${r}]`);
				expect(getRichTextVisibleText(replicaR)).toBe(refText);
				expect(resolveRichTextMarks(replicaR)).toEqual(refMarks);
				expect(
					Buffer.from(desc.canonicalStateBytes(replicaR)).equals(Buffer.from(desc.canonicalStateBytes(replica0)))
				).toBe(true);
			}

			// Hard epoch cut: compact into next epoch and verify EXACTLY 0 tombstones and byte-identical equivalence!
			const compacted = desc.compactEpoch(replica0);
			expect(compacted.epoch).toBe(epoch + 1);
			expect(compacted.runs).toHaveLength(0);
			expect(compacted.markOps).toHaveLength(0);
			expect(getRichTextTombstoneCount(compacted)).toBe(0);
			expect(getRichTextVisibleText(compacted)).toBe(refText);
			expect(compacted.base.marks).toEqual(refMarks);

			// Verify canonical snapshot round-trip!
			const snapBytes = desc.canonicalStateBytes(compacted);
			baseState = desc.restoreState(snapBytes);
			expect(getRichTextTombstoneCount(baseState)).toBe(0);

			// Verify every compacted mark span stays strictly within [0, base.text.length], non-empty, sorted.
			for (const span of baseState.base.marks) {
				expect(span.start).toBeGreaterThanOrEqual(0);
				expect(span.start).toBeLessThan(span.end);
				expect(span.end).toBeLessThanOrEqual(baseState.base.text.length);
			}
		}

		expect(totalOpsExecuted).toBe(2000);
		expect(baseState.epoch).toBe(10);
		expect(getRichTextTombstoneCount(baseState)).toBe(0);
	});

	it("deterministically rebases displaced offline edits across hard epoch cuts with 100% replica convergence", () => {
		const onlineAuthor = "1".repeat(64);
		const offlineAuthor = "2".repeat(64);
		const onlineAuthor2 = "3".repeat(64);

		// Epoch 0 shared state.
		const epoch0 = createRichTextState("Hello brave new world");

		// Offline writer creates edits anchored to Epoch 0 BEFORE epoch 1 compaction happens.
		const offlineInsert = buildInsertOp(epoch0, offlineAuthor, 0, 12, "very ");
		const offlineMark = buildAddMarkOp(epoch0, offlineAuthor, 10, 0, 5, "bold");
		const offlineDelete = buildDeleteOp(epoch0, offlineAuthor, 11, 16, 21); // "world" (may shift/clamp!)
		const offlineReplace = buildReplaceRangeOp(epoch0, offlineAuthor, 12, 6, 11, "bold");

		// Meanwhile online writers delete "brave new " and compact into Epoch 1!
		const online = applyRichTextOperation(epoch0, buildDeleteOp(epoch0, onlineAuthor, 0, 6, 16));
		expect(getRichTextVisibleText(online)).toBe("Hello world");
		const epoch1Base = compactRichTextEpoch(online);
		expect(epoch1Base.epoch).toBe(1);
		expect(getRichTextTombstoneCount(epoch1Base)).toBe(0);

		// Online writer 2 also makes a concurrent Epoch-1 edit ("!" at end).
		const onlineEpoch1Insert = buildInsertOp(epoch1Base, onlineAuthor2, 0, 11, "!");

		// Verify deterministic rebase produces identical rebased ops on every replica.
		const rebasedA = rebaseDisplacedRichTextOp(epoch1Base, offlineInsert);
		const rebasedB = rebaseDisplacedRichTextOp(epoch1Base, offlineInsert);
		expect(rebasedA).toEqual(rebasedB);
		expect(rebasedA?.sourceEpoch).toBe(1);

		// Replica 1 applies online Epoch-1 edit first, then displaced Epoch-0 edits.
		let r1 = applyRichTextOperation(epoch1Base, onlineEpoch1Insert);
		r1 = applyRichTextOperation(r1, offlineInsert);
		r1 = applyRichTextOperation(r1, offlineMark);
		r1 = applyRichTextOperation(r1, offlineDelete);
		r1 = applyRichTextOperation(r1, offlineReplace);

		// Replica 2 applies displaced Epoch-0 edits first, then online Epoch-1 edit.
		let r2 = applyRichTextOperation(epoch1Base, offlineInsert);
		r2 = applyRichTextOperation(r2, offlineMark);
		r2 = applyRichTextOperation(r2, offlineDelete);
		r2 = applyRichTextOperation(r2, offlineReplace);
		r2 = applyRichTextOperation(r2, onlineEpoch1Insert);

		expect(getRichTextVisibleText(r1)).toBe(getRichTextVisibleText(r2));
		expect(resolveRichTextMarks(r1)).toEqual(resolveRichTextMarks(r2));
		expect(getRichTextVisibleText(r1)).toContain("!");
		expect(getRichTextVisibleText(r1)).toContain("very ");
		expect(resolveRichTextMarks(r1).some((m) => m.markType === "bold")).toBe(true);

		// Compact Epoch 1 -> Epoch 2: 0 tombstones again!
		const epoch2 = compactRichTextEpoch(r1);
		expect(epoch2.epoch).toBe(2);
		expect(getRichTextTombstoneCount(epoch2)).toBe(0);
	});

	it("round-trips TipTap/ProseMirror & CodeMirror 6 adapters with concurrent edits, marks, cursor mapping, and loop suppression", () => {
		const authorA = "a".repeat(64);
		const authorB = "b".repeat(64);
		const initial = createRichTextState("Hello world");

		// --- 1. TipTap/ProseMirror adapter (docOffset = 1 for ProseMirror <p> wrapper) ---
		let pmDocText = "Hello world";
		let pmRemoteApplyCount = 0;
		const pmEmitted: RichTextEditOperation[] = [];
		const pmBinding = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: initial,
			docOffset: 1,
			emitOps: (ops) => pmEmitted.push(...ops),
			applyRemoteSteps: (steps, metaKey) => {
				pmRemoteApplyCount += 1;
				for (const s of steps) {
					if (s.stepType === "replace") {
						const from = s.from - 1;
						const to = s.to - 1;
						pmDocText = pmDocText.slice(0, from) + s.text + pmDocText.slice(to);
					}
				}
				// Re-feeding a remote-tagged transaction MUST NOT echo ops back (loop suppression!).
				const echoed = pmBinding.handleLocalTransaction({
					steps,
					getMeta: (k) => k === metaKey,
				});
				expect(echoed).toHaveLength(0);
			},
		});

		// Local ProseMirror edits: type "!" at end (pos 12) + add bold on "Hello" [1, 6) + link on "world" [7, 12).
		const localPmOps = pmBinding.handleLocalTransaction({
			steps: [
				{ stepType: "replace", from: 12, to: 12, text: "!" },
				{ stepType: "addMark", from: 1, to: 6, mark: { type: { name: "bold" } } },
				{ stepType: "addMark", from: 7, to: 12, mark: { type: "link", attrs: { href: "https://drp.tech" } } },
			],
		});
		pmDocText = "Hello world!";
		expect(localPmOps).toHaveLength(3);
		expect(pmEmitted).toHaveLength(3);

		// --- 2. CodeMirror 6 adapter (concurrent writer B!) ---
		let cmDocText = "Hello world";
		let cmSelection: CodeMirrorSelectionRange = { anchor: 6, head: 11 }; // selecting "world"
		const cmEmitted: RichTextEditOperation[] = [];
		const cmBinding = createCodeMirror6Binding({
			author: authorB,
			initialState: initial,
			emitOps: (ops) => cmEmitted.push(...ops),
			getSelection: () => cmSelection,
			dispatchRemote: (changes, mappedSelection, annotationKey) => {
				for (const ch of changes) {
					cmDocText = cmDocText.slice(0, ch.from) + ch.insert + cmDocText.slice(ch.to);
				}
				if (mappedSelection !== undefined) cmSelection = mappedSelection;
				// Loop suppression check.
				const echoed = cmBinding.handleLocalUpdate({
					changes: {
						iterChanges: (fn) => {
							for (const ch of changes) fn(ch.from, ch.to, ch.from, ch.from + ch.insert.length, ch.insert);
						},
					},
					annotation: (k) => k === annotationKey,
				});
				expect(echoed).toHaveLength(0);
			},
		});

		// CodeMirror 6 writer inserts "DRP " at offset 0.
		const localCmOps = cmBinding.handleLocalUpdate({
			changes: {
				iterChanges: (fn) => fn(0, 0, 0, 4, "DRP "),
			},
		});
		cmDocText = "DRP Hello world";
		cmSelection = { anchor: 10, head: 15 };
		expect(localCmOps).toHaveLength(1);

		// Cross-apply: PM gets CM's op, CM gets PM's ops -> both editors converge identically!
		let mergedForPm = pmBinding.getState();
		for (const op of cmEmitted) mergedForPm = applyRichTextOperation(mergedForPm, op);
		const remotePmSteps = pmBinding.applyRemoteState(mergedForPm);
		expect(remotePmSteps.length).toBeGreaterThan(0);
		expect(pmRemoteApplyCount).toBe(1);

		let mergedForCm = cmBinding.getState();
		for (const op of pmEmitted) mergedForCm = applyRichTextOperation(mergedForCm, op);
		cmBinding.applyRemoteState(mergedForCm);

		expect(pmDocText).toBe("DRP Hello world!");
		expect(cmDocText).toBe("DRP Hello world!");
		expect(getRichTextVisibleText(pmBinding.getState())).toBe("DRP Hello world!");
		expect(getRichTextVisibleText(cmBinding.getState())).toBe("DRP Hello world!");
		expect(resolveRichTextMarks(pmBinding.getState())).toEqual([
			{ start: 4, end: 9, markType: "bold" },
			{ start: 10, end: 15, markType: "link", attrs: { href: "https://drp.tech" } },
		]);
		// CodeMirror selection stayed mapped cleanly on "world" ([10, 15])!
		expect(cmSelection).toEqual({ anchor: 10, head: 15 });
	});

	it("syncs compact binary live cursors over real @ts-drp/ephemeral wireVersion: 4 in <= 73 B frames with relative-position & epoch-rollover mapping", async () => {
		const authorityRef: { current: EphemeralAuthorityContextInput } = {
			current: {
				aclDigest: "11".repeat(32),
				anchorDigest: "22".repeat(32),
				epoch: 0,
				objectId: "richtext-cursor-room",
			},
		};
		const { chA, chB, capturedWireFrames } = createEphemeralV4Pair(authorityRef);

		let stateA = createRichTextState("Hello collaborative world");
		let stateB = stateA;
		const receivedOnB: RemotePeerCursor[] = [];

		const cursorsA = createRichTextEphemeralCursorSync(chA, {
			color: "#3b82f6",
			name: "Alice",
			getState: () => stateA,
		});
		const cursorsB = createRichTextEphemeralCursorSync(chB, {
			color: "#ef4444",
			name: "Bob",
			getState: () => stateB,
			onRemoteCursor: (cursor) => receivedOnB.push(cursor),
		});

		try {
			// 1. Payload codec roundtrip & UTF-8 boundary truncation check.
			const longPayload = encodeRichTextCursorPayload({
				epoch: 7,
				anchor: 120,
				head: 145,
				color: "#10b981",
				name: "SuperLongDisplayNameWithEmoji🚀🚀🚀",
			});
			const decodedLong = decodeRichTextCursorPayload(longPayload);
			expect(decodedLong.epoch).toBe(7);
			expect(decodedLong.anchor).toBe(120);
			expect(decodedLong.head).toBe(145);
			expect(decodedLong.color).toBe("#10b981");
			expect(new TextEncoder().encode(decodedLong.name).byteLength).toBeLessThanOrEqual(16);

			// 2. Concurrent receiver edit BEFORE sender's cursor arrives: Bob prepends ">>> " BEFORE receiving Alice's cursor [6, 19]!
			// Because Alice transmits sender-side compact YATA anchor tags, Bob STILL resolves Alice's cursor to [10, 23] ("collaborative")!
			const prefixOp = buildInsertOp(stateB, "b".repeat(64), 0, 0, ">>> ");
			stateB = applyRichTextOperation(stateB, prefixOp);

			const sent = await cursorsA.publishCursor(stateA, 6, 19);
			expect(sent).toBe(true);
			expect(capturedWireFrames).toHaveLength(1);
			const wireFrameBytes = requireDefined(capturedWireFrames[0], "capturedWireFrames[0]").byteLength;
			// Strictly <= 73 B total wire frame on @ts-drp/ephemeral v4 EVEN WITH sender-side YATA anchor tags!
			expect(wireFrameBytes).toBeLessThanOrEqual(73);
			expect(receivedOnB).toHaveLength(1);
			const firstReceived = requireDefined(receivedOnB[0], "receivedOnB[0]");
			expect(firstReceived.name).toBe("Alice");
			expect(firstReceived.color).toBe("#3b82f6");
			expect(firstReceived.resolvedAnchor).toBe(10);
			expect(firstReceived.resolvedHead).toBe(23);

			// 3. Subsequent local edits on Bob keep tracking Alice's cursor cleanly too (+2 -> [12, 25]).
			stateB = applyRichTextOperation(stateB, buildInsertOp(stateB, "b".repeat(64), 10, 0, "!!"));
			const mappedPeers = cursorsB.getPeerCursors(stateB);
			const aliceCursor = requireDefined(mappedPeers.get("peer-a"), "aliceCursor");
			expect(aliceCursor.resolvedAnchor).toBe(12);
			expect(aliceCursor.resolvedHead).toBe(25);

			// 4. Relative cursor across hard epoch rollover (epoch 0 -> epoch 1): clamps deterministically!
			const relCursor = captureRelativeCursor(stateB, 12, 25);
			stateB = compactRichTextEpoch(stateB);
			expect(stateB.epoch).toBe(1);
			const afterRollover = resolveRelativeCursor(stateB, relCursor);
			expect(afterRollover).toEqual({ anchor: 12, head: 25 });

			// Publish collapsed cursor across real adjacent-authority rollover (epoch 0 -> 1 carries 32B previous contextTag),
			// then steady-state epoch 1 after both peers share epoch 1.
			authorityRef.current = {
				...authorityRef.current,
				epoch: 1,
				anchorDigest: "33".repeat(32),
			};
			stateA = stateB;
			await cursorsA.publishCursor(stateA, 12, 12);
			const rolloverFrameBytes = requireDefined(capturedWireFrames[1], "capturedWireFrames[1]").byteLength;
			// Adjacent-authority rollover adds 32B prevContextTag (+32B over steady-state ~52B = ~84B, still far smaller than v3's 137B+!).
			expect(rolloverFrameBytes).toBeLessThanOrEqual(105);

			console.info(
				`[RICHTEXT-EPHEMERAL-V4] steadySelectionFrameBytes=${wireFrameBytes}B (limit <=73B) rolloverCollapsedFrameBytes=${rolloverFrameBytes}B`
			);
		} finally {
			cursorsA.close();
			cursorsB.close();
		}
	});

	it("benchmarks keystroke insert/delete/mark latency (us/op) and 10,000-edit 10-epoch size with 0 tombstones", () => {
		const desc = createV3RichTextDescriptor();
		const author = "a".repeat(64);
		let state = desc.initialState;
		let seq = 0;

		// Warm up JIT.
		for (let i = 0; i < 200; i += 1) {
			const op = buildInsertOp(state, author, seq, getRichTextVisibleLength(state), "a");
			seq += 1;
			state = applyRichTextOperation(state, op);
		}
		state = desc.compactEpoch(state);

		// Measure 500 single-keystroke inserts, 100 deletes, 100 Peritext marks.
		const insertSamplesUs: number[] = [];
		for (let i = 0; i < 500; i += 1) {
			const len = getRichTextVisibleLength(state);
			const t0 = performance.now();
			const op = buildInsertOp(state, author, seq, len, "x");
			state = applyRichTextOperation(state, op);
			insertSamplesUs.push((performance.now() - t0) * 1000);
			seq += 1;
		}
		const deleteSamplesUs: number[] = [];
		for (let i = 0; i < 100; i += 1) {
			const len = getRichTextVisibleLength(state);
			const t0 = performance.now();
			const op = buildDeleteOp(state, author, seq, len - 1, len);
			state = applyRichTextOperation(state, op);
			deleteSamplesUs.push((performance.now() - t0) * 1000);
			seq += 1;
		}
		const markSamplesUs: number[] = [];
		for (let i = 0; i < 100; i += 1) {
			const t0 = performance.now();
			const op = buildAddMarkOp(state, author, seq, i % 50, (i % 50) + 10, i % 2 === 0 ? "bold" : "italic");
			state = applyRichTextOperation(state, op);
			markSamplesUs.push((performance.now() - t0) * 1000);
			seq += 1;
		}

		const pct = (arr: number[], p: number): number => {
			const sorted = [...arr].sort((a, b) => a - b);
			return requireDefined(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))], "percentile");
		};
		const insertP50 = pct(insertSamplesUs, 0.5);
		const insertP95 = pct(insertSamplesUs, 0.95);
		const deleteP50 = pct(deleteSamplesUs, 0.5);
		const deleteP95 = pct(deleteSamplesUs, 0.95);
		const markP50 = pct(markSamplesUs, 0.5);
		const markP95 = pct(markSamplesUs, 0.95);

		// 10,000-edit document across 10 hard epochs (alternating inserts, deletes, and marks -> steady ~1,500 char doc).
		let doc = createRichTextState();
		let docSeq = 0;
		const writerA = "a".repeat(64);
		const writerB = "b".repeat(64);
		for (let epoch = 0; epoch < 10; epoch += 1) {
			for (let e = 0; e < 1000; e += 1) {
				const w = e % 2 === 0 ? writerA : writerB;
				const visLen = getRichTextVisibleLength(doc);
				if (e % 5 === 4 && visLen > 200) {
					const op = buildDeleteOp(doc, w, docSeq++, Math.floor(visLen / 2), Math.floor(visLen / 2) + 3);
					doc = applyRichTextOperation(doc, op);
				} else if (e % 25 === 0 && visLen > 20) {
					const op = buildAddMarkOp(doc, w, docSeq++, 0, 20, "bold");
					doc = applyRichTextOperation(doc, op);
				} else {
					const op = buildInsertOp(doc, w, docSeq++, visLen, "a");
					doc = applyRichTextOperation(doc, op);
				}
			}
			// Before compaction there ARE tombstones (~600 deleted chars per epoch); after compaction strictly 0!
			expect(getRichTextTombstoneCount(doc)).toBeGreaterThan(0);
			doc = desc.compactEpoch(doc);
			expect(getRichTextTombstoneCount(doc)).toBe(0);
			expect(doc.runs).toHaveLength(0);
			expect(doc.markOps).toHaveLength(0);
		}
		const finalBytes = desc.canonicalStateBytes(doc);
		expect(doc.epoch).toBe(10);
		expect(getRichTextTombstoneCount(doc)).toBe(0);
		// Serialized snapshot has 0 tombstones and constant single-epoch author-interned remap (quiescent cut drops remap completely!).
		expect(finalBytes.byteLength).toBeLessThan(16_384);
		const quiescentBytes = desc.canonicalStateBytes(desc.compactEpoch(doc));
		expect(quiescentBytes.byteLength).toBeLessThan(getRichTextVisibleLength(doc) + 512);

		console.info(
			`[RICHTEXT-BENCH] insert p50=${insertP50.toFixed(1)}us p95=${insertP95.toFixed(1)}us | delete p50=${deleteP50.toFixed(1)}us p95=${deleteP95.toFixed(1)}us | mark p50=${markP50.toFixed(1)}us p95=${markP95.toFixed(1)}us | 10k-edits-10-epochs visibleLen=${getRichTextVisibleLength(doc)} serializedBytes=${finalBytes.byteLength}B tombstones=${getRichTextTombstoneCount(doc)}`
		);
		expect(insertP50).toBeLessThan(100);
		expect(deleteP50).toBeLessThan(150);
		expect(markP50).toBeLessThan(100);
	});

	it("costs of mark resolution, bulk and rebased deletes, and concurrent inserts do not grow quadratically", () => {
		const authorA = "a".repeat(64);

		// 16 (Pass-2 P2): O(M log M) sweep-line handles 2,000 overlapping marks with exact precedence and no quadratic cost!
		const overlappingMarks = (count: number): RichTextState => {
			let state = createRichTextState("x".repeat(count * 2));
			for (let m = 0; m < count; m += 1) {
				state = applyRichTextOperation(state, buildAddMarkOp(state, authorA, m, m, m + Math.floor(count / 2), "bold"));
			}
			return state;
		};
		expect(resolveRichTextMarks(overlappingMarks(2_000))).toEqual([{ start: 0, end: 2_999, markType: "bold" }]);
		expect(perUnitCostGrowth(2_000, copiesOf(overlappingMarks), resolveRichTextMarks)).toBeLessThan(MAX_COST_GROWTH);

		// 45 (Pass-8 P2): 4,000 nested conditional link removals resolve in O(M log M) (no quadratic rescan).
		const nestedRemovals = (count: number): RichTextState => {
			let state = createRichTextState("a".repeat(4_096));
			state = applyRichTextOperation(state, buildAddMarkOp(state, authorA, 0, 0, 4_096, "link", { href: "a" }));
			for (let k = 1; k <= count; k += 1) {
				state = applyRichTextOperation(
					state,
					buildRemoveMarkOp(state, authorA, k, k - 1, 4_096, "link", { href: "b" })
				);
			}
			return state;
		};
		expect(resolveRichTextMarks(nestedRemovals(4_000))).toEqual([
			{ start: 0, end: 4_096, markType: "link", attrs: { href: "a" } },
		]);
		expect(perUnitCostGrowth(4_000, copiesOf(nestedRemovals), resolveRichTextMarks)).toBeLessThan(MAX_COST_GROWTH);

		// 53 (Pass-10 P2): Bulk O(R + T log T) range deletion of 20,000 alternating single-char runs has no quadratic scan!
		const fragmented = (count: number): RichTextState =>
			Object.freeze({
				...createRichTextState(""),
				runs: alternatingRuns(count, ["a", "b"], "x"),
				maxLamport: count,
			});
		const applyDelete = ([state, op]: readonly [RichTextState, RichTextEditOperation]): RichTextState =>
			applyRichTextOperation(state, op);
		const bulkDelete = (count: number): readonly [RichTextState, RichTextEditOperation] => {
			const state = fragmented(count);
			return [state, buildDeleteOp(state, "c", 0, 0, count)];
		};
		const bulkAfter = applyDelete(bulkDelete(20_000));
		expect(getRichTextVisibleLength(bulkAfter)).toBe(0);
		expect(getRichTextTombstoneCount(bulkAfter)).toBe(20_000);
		expect(perUnitCostGrowth(20_000, rebuilt(bulkDelete), applyDelete)).toBeLessThan(MAX_COST_GROWTH);

		// 63 (Pass-14 P1): Rebased deletion of 20,000 fragmented active runs after epoch compaction is O(T log S), with no quadratic scan!
		const displacedDelete = (count: number): readonly [RichTextState, RichTextEditOperation] => {
			const [state, op] = bulkDelete(count);
			return [compactRichTextEpoch(state), op];
		};
		expect(getRichTextVisibleLength(applyDelete(displacedDelete(20_000)))).toBe(0);
		expect(perUnitCostGrowth(20_000, rebuilt(displacedDelete), applyDelete)).toBeLessThan(MAX_COST_GROWTH);

		// 68 (Pass-15 P2): O(log K) `hasLiveActiveTarget` handles 20,000 rebased fragmented active runs with no quadratic scan!
		const rebasedDelete = (count: number): readonly [RichTextState, RichTextEditOperation] => [
			Object.freeze({
				version: 1 as const,
				epoch: 1,
				base: Object.freeze({ epoch: 1, text: "", marks: Object.freeze([]) }),
				runs: alternatingRuns(count, ["a\u001fe0", "b\u001fe0"], "x"),
				markOps: Object.freeze([]),
				maxLamport: count,
			}),
			{
				action: "delete",
				opId: Object.freeze([count + 1, "c", 0] as const),
				targets: Object.freeze(
					Array.from({ length: count }, (_, i) =>
						Object.freeze([i % 2 === 0 ? "a" : "b", Math.floor(i / 2), 1] as const)
					)
				),
				sourceEpoch: 0,
				fallbackStart: 0,
				fallbackEnd: count,
			},
		];
		expect(getRichTextVisibleLength(applyDelete(rebasedDelete(20_000)))).toBe(0);
		expect(perUnitCostGrowth(20_000, rebuilt(rebasedDelete), applyDelete)).toBeLessThan(MAX_COST_GROWTH);

		// 89 (Pass-23 P2): Concurrent insertion scanning 40,000 alternating-author runs uses an O(R log R) origin index (no quadratic scan)!
		const scanState = (count: number): RichTextState =>
			Object.freeze({
				...createRichTextState(""),
				runs: alternatingRuns(count, ["a", "b"], "a"),
				maxLamport: count,
			});
		const scanOp = buildInsertOp(createRichTextState(""), "z", 0, 0, "X");
		const applyScan = (state: RichTextState): RichTextState => applyRichTextOperation(state, scanOp);
		expect(getRichTextVisibleText(applyScan(scanState(40_000))).endsWith("X")).toBe(true);
		expect(perUnitCostGrowth(40_000, rebuilt(scanState), applyScan)).toBeLessThan(MAX_COST_GROWTH);
	}, 30_000);

	it("regression suite for Codex Pass-1 P1/P2 findings (coalesce delete, canonical run partitioning, surrogate rebase, native PM steps/slices/mark mapping, CM6 disjoint selection, explicit mark expand, replaceRange cap, compactEpoch boundary)", () => {
		const desc = createV3RichTextDescriptor();
		const authorA = "a".repeat(64);
		const authorB = "b".repeat(64);

		// 1 & 2 (P1): Deleting across coalesced runs never skips runs AND 40k+40k append vs 20k delete converges byte-identically!
		const s0 = createRichTextState();
		const ins1 = buildInsertOp(s0, authorA, 0, 0, "a".repeat(40_000));
		const s1 = applyRichTextOperation(s0, ins1);
		const ins2 = buildInsertOp(s1, authorA, 40_000, 40_000, "b".repeat(40_000));
		const delFirst20k = buildDeleteOp(s1, authorB, 0, 0, 20_000);
		// Order A: append first, then delete first 20k.
		const orderA = applyRichTextOperation(applyRichTextOperation(s1, ins2), delFirst20k);
		// Order B: delete first 20k, then append.
		const orderB = applyRichTextOperation(applyRichTextOperation(s1, delFirst20k), ins2);
		expect(getRichTextVisibleLength(orderA)).toBe(60_000);
		expect(getRichTextVisibleLength(orderB)).toBe(60_000);
		expect(Buffer.from(desc.canonicalStateBytes(orderA)).equals(Buffer.from(desc.canonicalStateBytes(orderB)))).toBe(
			true
		);
		// Deleting a contiguous 60k range across previously split/coalesced deleted runs removes ALL 60k chars!
		const delAll60k = buildDeleteOp(orderA, authorB, 1, 0, 60_000);
		const emptied = applyRichTextOperation(orderA, delAll60k);
		expect(getRichTextVisibleLength(emptied)).toBe(0);

		// 3 (P1): Surrogate-pair-safe displaced rebase ("ab" -> "😀" compacted -> offline insert at offset 1 aligns cleanly!)
		const ep0 = createRichTextState("ab");
		const offlineAt1 = buildInsertOp(ep0, authorB, 0, 1, "X");
		const ep1 = compactRichTextEpoch(applyRichTextOperation(ep0, buildReplaceRangeOp(ep0, authorA, 0, 0, 2, "😀")));
		const afterRebase = applyRichTextOperation(ep1, offlineAt1);
		// Must align to valid codepoint boundary and serialize canonically with zero unpaired surrogates!
		expect(getRichTextVisibleText(afterRebase)).toBe("X😀");
		expect(desc.restoreState(desc.canonicalStateBytes(afterRebase))).toEqual(afterRebase);

		// 4, 6, 7 (P1 + P2): Native ProseMirror AddMarkStep/RemoveMarkStep (via toJSON()), formatted slices, and mapped mark removals!
		const pmStart = createRichTextState("hello");
		const emittedOps: RichTextEditOperation[] = [];
		const pm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: pmStart,
			emitOps: (ops) => emittedOps.push(...ops),
			applyRemoteSteps: () => undefined,
		});
		// Native-shaped AddMarkStep (no .stepType property, only toJSON().stepType) + formatted ReplaceStep slice!
		pm.handleLocalTransaction({
			steps: [
				{
					from: 0,
					to: 5,
					mark: { type: { name: "bold" } },
					toJSON: (): { stepType: string } => ({ stepType: "addMark" }),
				},
				{
					from: 5,
					to: 5,
					slice: {
						content: {
							forEach: (fn): void => {
								fn({ isText: true, text: " world", marks: [{ type: { name: "italic" } }] }, 0, 0);
							},
						},
					},
					toJSON: (): { stepType: string } => ({ stepType: "replace" }),
				},
			],
		});
		expect(getRichTextVisibleText(pm.getState())).toBe("hello world");
		expect(resolveRichTextMarks(pm.getState())).toEqual([
			{ start: 0, end: 5, markType: "bold" },
			{ start: 5, end: 11, markType: "italic" },
		]);

		// Remote update prepends ">>>>" AND removes bold on "hello" (now at [4, 9)!): emitted removeMark MUST target [4, 9), not [0, 5)!
		let remoteNext = applyRichTextOperation(pm.getState(), buildInsertOp(pm.getState(), authorB, 0, 0, ">>>>"));
		remoteNext = applyRichTextOperation(remoteNext, buildRemoveMarkOp(remoteNext, authorB, 1, 4, 9, "bold"));
		const remoteSteps = pm.applyRemoteState(remoteNext);
		const boldRemovals = remoteSteps.filter((s) => s.stepType === "removeMark" && s.mark.type === "bold");
		expect(boldRemovals).toContainEqual({ stepType: "removeMark", from: 4, to: 9, mark: { type: "bold" } });
		expect(boldRemovals).toContainEqual({ stepType: "removeMark", from: 0, to: 4, mark: { type: "bold" } });

		// 9 (P2): CodeMirror 6 selection preserved across disjoint remote edits ("abcdef" -> "XabcdefY", selection [2, 4) -> [3, 5)!)
		const cmInit = createRichTextState("abcdef");
		let cmSel: CodeMirrorSelectionRange = { anchor: 2, head: 4 }; // "cd"
		const cm = createCodeMirror6Binding({
			author: authorA,
			initialState: cmInit,
			emitOps: () => undefined,
			getSelection: () => cmSel,
			dispatchRemote: (_changes, mappedSelection) => {
				if (mappedSelection !== undefined) cmSel = mappedSelection;
			},
		});
		let cmRemote = applyRichTextOperation(cmInit, buildInsertOp(cmInit, authorB, 0, 0, "X"));
		cmRemote = applyRichTextOperation(cmRemote, buildInsertOp(cmRemote, authorB, 1, 7, "Y"));
		cm.applyRemoteState(cmRemote);
		expect(getRichTextVisibleText(cm.getState())).toBe("XabcdefY");
		expect(cmSel).toEqual({ anchor: 3, head: 5 });

		// 10 (P2): Explicit expand: "none" on bold survives hard epoch compaction!
		let expState = createRichTextState("bold");
		expState = applyRichTextOperation(expState, buildAddMarkOp(expState, authorA, 0, 0, 4, "bold", undefined, "none"));
		const expCompacted = compactRichTextEpoch(expState);
		expect(expCompacted.base.marks).toEqual([{ start: 0, end: 4, markType: "bold", expand: "none" }]);
		const afterAppend = applyRichTextOperation(expCompacted, buildInsertOp(expCompacted, authorA, 1, 4, "!"));
		expect(resolveRichTextMarks(afterAppend)).toEqual([{ start: 0, end: 4, markType: "bold", expand: "none" }]);

		// 11 (P2): replaceRange at maxTextLength checks post-deletion length (does not spuriously fail when replacing 1 char with 1 char!)
		const maxed = createRichTextState("z".repeat(RICHTEXT_LIMITS.maxTextLength));
		const repAtMax = buildReplaceRangeOp(maxed, authorA, 0, 0, 1, "A");
		const afterRepMax = applyRichTextOperation(maxed, repAtMax);
		expect(getRichTextVisibleLength(afterRepMax)).toBe(RICHTEXT_LIMITS.maxTextLength);
		expect(getRichTextVisibleText(afterRepMax).startsWith("Az")).toBe(true);
		// Every accepted state at maxTextLength (even 100% 3-byte CJK!) serializes and restores cleanly within snapshot limits!
		const maxedCjk = createRichTextState("漢".repeat(RICHTEXT_LIMITS.maxTextLength));
		const cjkReplaced = applyRichTextOperation(maxedCjk, buildReplaceRangeOp(maxedCjk, authorA, 0, 0, 1, "字"));
		expect(desc.restoreState(desc.canonicalStateBytes(cjkReplaced))).toEqual(cjkReplaced);

		// 12 (P2): projectAcceptedOperations rejects compactEpoch as an ordinary active-epoch operation.
		expect(() =>
			desc.projectAcceptedOperations({
				epoch: 0,
				operations: [
					{
						vertexDigest: "9".repeat(64),
						author: authorA,
						epoch: 0,
						operationIndex: 0,
						operation: { action: "compactEpoch" },
					},
				],
			})
		).toThrow(TypeError);

		// 13 (Pass-2 P1): Canonical run coalescing after concurrent insert integration (`x`, A appends `y`, B inserts `z` -> both orders yield identical `[xy, z]` canonical bytes!).
		const xInit = applyRichTextOperation(
			createRichTextState(),
			buildInsertOp(createRichTextState(), authorA, 0, 0, "x")
		);
		const opY = buildInsertOp(xInit, authorA, 1, 1, "y");
		const opZ = buildInsertOp(xInit, authorB, 0, 1, "z");
		const yThenZ = applyRichTextOperation(applyRichTextOperation(xInit, opY), opZ);
		const zThenY = applyRichTextOperation(applyRichTextOperation(xInit, opZ), opY);
		expect(getRichTextVisibleText(yThenZ)).toBe("xyz");
		expect(getRichTextVisibleText(zThenY)).toBe("xyz");
		expect(yThenZ.runs).toHaveLength(2);
		expect(zThenY.runs).toHaveLength(2);
		expect(Buffer.from(desc.canonicalStateBytes(yThenZ)).equals(Buffer.from(desc.canonicalStateBytes(zThenY)))).toBe(
			true
		);

		// 14 (Pass-2 P2): 50,000-CJK-char insertion succeeds identically through projectAcceptedOperations retry ledger!
		const bigCjkOp = buildInsertOp(desc.initialState, authorA, 0, 0, "漢".repeat(50_000));
		const bigCjkProjected = desc.projectAcceptedOperations({
			epoch: 0,
			operations: [
				{
					vertexDigest: "5".repeat(64),
					author: authorA,
					epoch: 0,
					operationIndex: 0,
					operation: bigCjkOp,
				},
			],
		});
		expect(getRichTextVisibleLength(bigCjkProjected)).toBe(50_000);

		// 15 (Pass-2 P2): Embedded U+FEFF is rejected at admission so splitting/deleting can never expose a leading BOM.
		expect(() => buildInsertOp(desc.initialState, authorA, 0, 0, "a\uFEFFb")).toThrow(TypeError);

		// 17 (Pass-3 P1): Mark attribute byte budget enforced so disjoint CJK links can never exceed snapshot limits.
		let attrDoc = createRichTextState("x".repeat(200));
		const longCjkUrl = `https://example.com/${"漢".repeat(1900)}`;
		let attrBudgetHit = false;
		for (let k = 0; k < 80; k += 1) {
			try {
				attrDoc = applyRichTextOperation(
					attrDoc,
					buildAddMarkOp(attrDoc, authorA, k, k, k + 1, "link", { href: longCjkUrl })
				);
			} catch (err) {
				if (err instanceof TypeError) {
					attrBudgetHit = true;
					break;
				}
				throw err;
			}
		}
		expect(attrBudgetHit).toBe(true);
		expect(desc.restoreState(desc.canonicalStateBytes(attrDoc))).toEqual(attrDoc);

		// 18 (Pass-3 P1): Removing current link B after superseding link A leaves NO link (never resurrects link A!).
		let linkDoc = createRichTextState("hello");
		linkDoc = applyRichTextOperation(
			linkDoc,
			buildAddMarkOp(linkDoc, authorA, 0, 0, 5, "link", { href: "https://a.test" })
		);
		linkDoc = applyRichTextOperation(
			linkDoc,
			buildAddMarkOp(linkDoc, authorA, 1, 0, 5, "link", { href: "https://b.test" })
		);
		linkDoc = applyRichTextOperation(
			linkDoc,
			buildRemoveMarkOp(linkDoc, authorA, 2, 0, 5, "link", { href: "https://b.test" })
		);
		expect(resolveRichTextMarks(linkDoc)).toEqual([]);

		// 19 (Pass-3 P2): Effective carved boundary expansion survives compaction (`bold("abc")`, remove `"b"`, insert `"X"` between `b` and `c` -> `"X"` is bold both before and after compaction!).
		let carved = createRichTextState("abc");
		carved = applyRichTextOperation(carved, buildAddMarkOp(carved, authorA, 0, 0, 3, "bold"));
		carved = applyRichTextOperation(carved, buildRemoveMarkOp(carved, authorA, 1, 1, 2, "bold"));
		const beforeCompactInsert = applyRichTextOperation(carved, buildInsertOp(carved, authorA, 2, 2, "X"));
		const afterCompact = compactRichTextEpoch(carved);
		const afterCompactInsert = applyRichTextOperation(afterCompact, buildInsertOp(afterCompact, authorA, 2, 2, "X"));
		expect(resolveRichTextMarks(beforeCompactInsert)).toEqual(resolveRichTextMarks(afterCompactInsert));
		expect(
			resolveRichTextMarks(afterCompactInsert).some((m) => m.markType === "bold" && m.start === 2 && m.end === 4)
		).toBe(true);

		// 20 (Pass-3 P2): Local builders align surrogate pairs cleanly (never splitting `😀` into unpaired surrogates!).
		const emojiDoc = createRichTextState("😀");
		const emojiIns = buildInsertOp(emojiDoc, authorA, 0, 1, "!");
		const emojiAfter = applyRichTextOperation(emojiDoc, emojiIns);
		expect(getRichTextVisibleText(emojiAfter)).toBe("!😀");
		expect(desc.restoreState(desc.canonicalStateBytes(emojiAfter))).toEqual(emojiAfter);

		// 21 (Pass-3 P2): Fragmented 5,000-run deletion encodes cleanly through projectAcceptedOperations retry ledger!
		let fragState = createRichTextState();
		for (let r = 0; r < 5_000; r += 1) {
			const w = r % 2 === 0 ? authorA : authorB;
			fragState = applyRichTextOperation(fragState, buildInsertOp(fragState, w, r, r, "a"));
		}
		const fragDel = buildDeleteOp(fragState, authorA, 99_999, 0, 5_000);
		expect(fragDel.targets.length).toBe(5_000);
		const fragProjected = desc.continueAcceptedOperations({
			epoch: 0,
			state: fragState,
			operations: [
				{
					vertexDigest: "7".repeat(64),
					author: authorA,
					epoch: 0,
					operationIndex: 0,
					operation: fragDel,
				},
			],
			retries: new Map(),
		});
		expect(getRichTextVisibleLength(fragProjected)).toBe(0);

		// 22 (Pass-3 P2): Omitted `marks` on ProseMirror JSON text nodes is treated as empty `marks: []` (does NOT inherit bold!).
		const pmJsonStart = applyRichTextOperation(
			createRichTextState("bold"),
			buildAddMarkOp(createRichTextState("bold"), authorA, 0, 0, 4, "bold")
		);
		const pmJsonBinding = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: pmJsonStart,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		pmJsonBinding.handleLocalTransaction({
			steps: [
				{
					from: 4,
					to: 4,
					slice: { content: { content: [{ isText: true, text: " plain" }] } },
					toJSON: (): { stepType: string } => ({ stepType: "replace" }),
				},
			],
		});
		expect(getRichTextVisibleText(pmJsonBinding.getState())).toBe("bold plain");
		expect(resolveRichTextMarks(pmJsonBinding.getState())).toEqual([{ start: 0, end: 4, markType: "bold" }]);

		// 23 (Pass-4 P1): Offline dependent insert `X` + delete `X` rebased after epoch cut leaves `abc` intact (never corrupts `a`!).
		const depEp0 = createRichTextState("abc");
		const offInsX = buildInsertOp(depEp0, authorB, 0, 0, "X");
		const depOffAfterIns = applyRichTextOperation(depEp0, offInsX);
		const offDelX = buildDeleteOp(depOffAfterIns, authorB, 1, 0, 1);
		const depEp1 = compactRichTextEpoch(depEp0);
		const depReplayed = applyRichTextOperation(applyRichTextOperation(depEp1, offInsX), offDelX);
		expect(getRichTextVisibleText(depReplayed)).toBe("abc");

		// 24 (Pass-4 P1): Fragmenting a single 2,000-char link via alternating removeMark enforces compacted attr budget BEFORE compaction!
		let fragLink = createRichTextState("a".repeat(200));
		fragLink = applyRichTextOperation(
			fragLink,
			buildAddMarkOp(fragLink, authorA, 0, 0, 200, "link", { href: `https://x.test/${"k".repeat(1980)}` })
		);
		let budgetRejected = false;
		for (let pos = 1; pos < 199; pos += 2) {
			try {
				fragLink = applyRichTextOperation(
					fragLink,
					buildRemoveMarkOp(fragLink, authorA, pos + 1, pos, pos + 1, "link")
				);
			} catch (err) {
				if (err instanceof TypeError) {
					budgetRejected = true;
					break;
				}
				throw err;
			}
		}
		expect(budgetRejected).toBe(true);
		const fragLinkCompacted = desc.compactEpoch(fragLink);
		expect(desc.restoreState(desc.canonicalStateBytes(fragLinkCompacted))).toEqual(fragLinkCompacted);

		// 25 (Pass-4 P2): Adjacent identical non-expanding links `[0, 3)` and `[3, 6)` stay separated across compaction so insert at 3 is NOT linked!
		let adjLinks = createRichTextState("abcdef");
		adjLinks = applyRichTextOperation(
			adjLinks,
			buildAddMarkOp(adjLinks, authorA, 0, 0, 3, "link", { href: "https://same.test" })
		);
		adjLinks = applyRichTextOperation(
			adjLinks,
			buildAddMarkOp(adjLinks, authorA, 1, 3, 6, "link", { href: "https://same.test" })
		);
		const adjCompacted = compactRichTextEpoch(adjLinks);
		expect(adjCompacted.base.marks).toEqual([
			{ start: 0, end: 3, markType: "link", attrs: { href: "https://same.test" } },
			{ start: 3, end: 6, markType: "link", attrs: { href: "https://same.test" } },
		]);
		const adjAfterIns = applyRichTextOperation(adjCompacted, buildInsertOp(adjCompacted, authorA, 2, 3, "!"));
		expect(resolveRichTextMarks(adjAfterIns)).toEqual([
			{ start: 0, end: 3, markType: "link", attrs: { href: "https://same.test" } },
			{ start: 4, end: 7, markType: "link", attrs: { href: "https://same.test" } },
		]);

		// 26 (Pass-4 P2): Capacity near maxTextLength is delivery-order-independent across concurrent inserts + delete!
		const nearMax = createRichTextState("m".repeat(RICHTEXT_LIMITS.maxTextLength - 1));
		const cIns1 = buildInsertOp(nearMax, authorA, 0, 0, "A");
		const cIns2 = buildInsertOp(nearMax, authorB, 0, 0, "B");
		const cDel1 = buildDeleteOp(nearMax, authorA, 1, 0, 1);
		const seqInsFirst = applyRichTextOperation(
			applyRichTextOperation(applyRichTextOperation(nearMax, cIns1), cIns2),
			cDel1
		);
		const seqDelMid = applyRichTextOperation(
			applyRichTextOperation(applyRichTextOperation(nearMax, cIns1), cDel1),
			cIns2
		);
		expect(getRichTextVisibleLength(seqInsFirst)).toBe(RICHTEXT_LIMITS.maxTextLength);
		expect(
			Buffer.from(desc.canonicalStateBytes(seqInsFirst)).equals(Buffer.from(desc.canonicalStateBytes(seqDelMid)))
		).toBe(true);
		expect(desc.compactEpoch(seqInsFirst).base.text.length).toBe(RICHTEXT_LIMITS.maxTextLength);

		// 27 (Pass-4 P2): Failed continuation leaves retry ledger atomically untouched!
		const atomicLedger = new Map<string, Uint8Array>();
		const validRow = {
			vertexDigest: "a".repeat(64),
			author: authorA,
			epoch: 0,
			operationIndex: 0,
			operation: buildInsertOp(desc.initialState, authorA, 0, 0, "ok"),
		};
		const failingRow = {
			vertexDigest: "b".repeat(64),
			author: authorA,
			epoch: 0,
			operationIndex: 0,
			operation: { action: "compactEpoch" as const },
		};
		expect(() =>
			desc.continueAcceptedOperations({
				epoch: 0,
				state: desc.initialState,
				operations: [validRow, failingRow],
				retries: atomicLedger,
			})
		).toThrow(TypeError);
		expect(atomicLedger.size).toBe(0);
		// Retrying validRow alone succeeds cleanly (was NOT silently skipped!).
		const retried = desc.continueAcceptedOperations({
			epoch: 0,
			state: desc.initialState,
			operations: [validRow],
			retries: atomicLedger,
		});
		expect(getRichTextVisibleText(retried)).toBe("ok");

		// 28 (Pass-4 P2): Reopening CM6 / TipTap bindings on a restored active-epoch state derives a safe next seq (never collides with seq 0!).
		const restoredActive = applyRichTextOperation(
			createRichTextState(),
			buildInsertOp(createRichTextState(), authorA, 0, 0, "hi")
		);
		const reopenedCm = createCodeMirror6Binding({
			author: authorA,
			initialState: restoredActive,
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		reopenedCm.handleLocalUpdate({ changes: { iterChanges: (fn) => fn(2, 2, 2, 3, "!") } });
		expect(getRichTextVisibleText(reopenedCm.getState())).toBe("hi!");

		const reopenedPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: restoredActive,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		reopenedPm.handleLocalTransaction({ steps: [{ stepType: "replace", from: 2, to: 2, text: "?" }] });
		expect(getRichTextVisibleText(reopenedPm.getState())).toBe("hi?");

		// 29 (Pass-5 P1): Displaced item IDs are epoch-namespaced so reopened bindings after compaction NEVER collide with earlier-epoch displaced ops!
		const e0Base = createRichTextState("base");
		const offInsE0 = buildInsertOp(e0Base, authorA, 0, 0, "X");
		const offDelE0 = buildDeleteOp(applyRichTextOperation(e0Base, offInsE0), authorA, 1, 0, 1);
		const e1Compacted = compactRichTextEpoch(e0Base);
		// Author A reopens at epoch 1 with seq 0 and inserts "Y" at offset 0.
		const freshInsE1 = buildInsertOp(e1Compacted, authorA, 0, 0, "Y");
		const order1 = applyRichTextOperation(
			applyRichTextOperation(applyRichTextOperation(e1Compacted, offInsE0), offDelE0),
			freshInsE1
		);
		const order2 = applyRichTextOperation(
			applyRichTextOperation(applyRichTextOperation(e1Compacted, freshInsE1), offInsE0),
			offDelE0
		);
		expect(getRichTextVisibleText(order1)).toBe("Ybase");
		expect(getRichTextVisibleText(order2)).toBe("Ybase");
		expect(Buffer.from(desc.canonicalStateBytes(order1)).equals(Buffer.from(desc.canonicalStateBytes(order2)))).toBe(
			true
		);

		// 30 (Pass-5 P1): Mixed displaced deletion (`abc`, offline insert `X` + delete `Xa` -> `bc`, preserving both active and base targets!).
		const mixE0 = createRichTextState("abc");
		const mixInsX = buildInsertOp(mixE0, authorB, 0, 0, "X");
		const mixDelXa = buildDeleteOp(applyRichTextOperation(mixE0, mixInsX), authorB, 1, 0, 2);
		const mixE1 = compactRichTextEpoch(mixE0);
		const mixReplayed = applyRichTextOperation(applyRichTextOperation(mixE1, mixInsX), mixDelXa);
		expect(getRichTextVisibleText(mixReplayed)).toBe("bc");

		// 31 (Pass-5 P1): 5 sequential 65,536-char inserts (327,680 chars) capture, snapshot, restore, and compact cleanly!
		let fiveIns = createRichTextState();
		for (let k = 0; k < 5; k += 1) {
			fiveIns = applyRichTextOperation(
				fiveIns,
				buildInsertOp(fiveIns, authorA, k * 65_536, k * 65_536, "q".repeat(65_536))
			);
		}
		expect(getRichTextVisibleLength(fiveIns)).toBe(327_680);
		expect(desc.restoreState(desc.canonicalStateBytes(fiveIns))).toEqual(fiveIns);
		const fiveCompacted = desc.compactEpoch(fiveIns);
		expect(desc.restoreState(desc.canonicalStateBytes(fiveCompacted))).toEqual(fiveCompacted);
		expect(() => applyRichTextOperation(fiveIns, buildInsertOp(fiveIns, authorA, 327_680, 327_680, "z"))).toThrow(
			TypeError
		);

		// 32 (Pass-5 P2): Expanding-boundary precedence between adjacent different links is preserved identically across compaction!
		let precDoc = createRichTextState("abcdef");
		// Older right link [3, 6) expands before; newer left link [0, 3) expands after -> newer left link wins at offset 3!
		precDoc = applyRichTextOperation(
			precDoc,
			buildAddMarkOp(precDoc, authorA, 0, 3, 6, "link", { href: "https://old.test" }, "before")
		);
		precDoc = applyRichTextOperation(
			precDoc,
			buildAddMarkOp(precDoc, authorA, 1, 0, 3, "link", { href: "https://new.test" }, "after")
		);
		const precBeforeCompact = applyRichTextOperation(precDoc, buildInsertOp(precDoc, authorB, 0, 3, "X"));
		const precCompacted = compactRichTextEpoch(precDoc);
		const precAfterCompact = applyRichTextOperation(precCompacted, buildInsertOp(precCompacted, authorB, 0, 3, "X"));
		expect(resolveRichTextMarks(precBeforeCompact)).toEqual(resolveRichTextMarks(precAfterCompact));
		expect(
			resolveRichTextMarks(precAfterCompact).find((m) => m.markType === "link" && m.start === 0 && m.end === 4)?.attrs
				?.href
		).toBe("https://new.test");

		// 33 (Pass-6 P1): Offline prepend `X` + delete `c` at [3, 4) rebases cleanly to `Xab` (never drops base target!).
		const coordE0 = createRichTextState("abc");
		const coordInsX = buildInsertOp(coordE0, authorB, 0, 0, "X");
		const coordDelC = buildDeleteOp(applyRichTextOperation(coordE0, coordInsX), authorB, 1, 3, 4);
		const coordE1 = compactRichTextEpoch(coordE0);
		const coordReplayed = applyRichTextOperation(applyRichTextOperation(coordE1, coordInsX), coordDelC);
		expect(getRichTextVisibleText(coordReplayed)).toBe("Xab");

		// 34 (Pass-6 P1): Offline mark spanning rebased insert + deleted-to-empty compacted base uses valid boundary anchors (never ["", -1]!).
		const emptyE0 = createRichTextState("old");
		const offInsHi = buildInsertOp(emptyE0, authorB, 0, 0, "hi");
		const offAfterHi = applyRichTextOperation(emptyE0, offInsHi);
		const offLinkSpan = buildAddMarkOp(offAfterHi, authorB, 10, 0, 5, "link", { href: "https://hi.test" });
		const emptyE1 = compactRichTextEpoch(applyRichTextOperation(emptyE0, buildDeleteOp(emptyE0, authorA, 0, 0, 3)));
		expect(getRichTextVisibleText(emptyE1)).toBe("");
		const afterEmptyMark = applyRichTextOperation(applyRichTextOperation(emptyE1, offInsHi), offLinkSpan);
		expect(getRichTextVisibleText(afterEmptyMark)).toBe("hi");
		expect(resolveRichTextMarks(afterEmptyMark)).toMatchObject([
			{ start: 0, end: 2, markType: "link", attrs: { href: "https://hi.test" } },
		]);

		// 35 (Pass-6 P1): Monotone mark-attr budget is 100% delivery-order-independent across concurrent removeMark + addMark!
		const mDoc = createRichTextState("x".repeat(100));
		const mAdd1 = buildAddMarkOp(mDoc, authorA, 0, 0, 100, "link", { href: `https://a.test/${"k".repeat(1000)}` });
		const mRem1 = buildRemoveMarkOp(mDoc, authorB, 0, 10, 11, "link");
		const mAdd2 = buildAddMarkOp(mDoc, authorB, 1, 0, 100, "link", { href: `https://b.test/${"m".repeat(1000)}` });
		const mOrd1 = applyRichTextOperation(applyRichTextOperation(applyRichTextOperation(mDoc, mAdd1), mRem1), mAdd2);
		const mOrd2 = applyRichTextOperation(applyRichTextOperation(applyRichTextOperation(mDoc, mAdd2), mRem1), mAdd1);
		expect(resolveRichTextMarks(mOrd1)).toEqual(resolveRichTextMarks(mOrd2));

		// 36 (Pass-6 P2): Boundary precedence preserved when adjacent spans have distinct ranks (`b` linkB, `a` linkA, `c` linkB)!
		let bndDoc = createRichTextState("abc");
		bndDoc = applyRichTextOperation(
			bndDoc,
			buildAddMarkOp(bndDoc, authorA, 0, 1, 2, "link", { href: "https://B.test" }, "before")
		);
		bndDoc = applyRichTextOperation(
			bndDoc,
			buildAddMarkOp(bndDoc, authorA, 1, 0, 1, "link", { href: "https://A.test" }, "after")
		);
		bndDoc = applyRichTextOperation(
			bndDoc,
			buildAddMarkOp(bndDoc, authorA, 2, 2, 3, "link", { href: "https://B.test" }, "before")
		);
		const bndBefore = applyRichTextOperation(bndDoc, buildInsertOp(bndDoc, authorB, 0, 1, "X"));
		const bndCompacted = compactRichTextEpoch(bndDoc);
		const bndAfter = applyRichTextOperation(bndCompacted, buildInsertOp(bndCompacted, authorB, 0, 1, "X"));
		expect(resolveRichTextMarks(bndBefore).find((m) => m.start === 0 && m.end === 2)?.attrs?.href).toBe(
			"https://A.test"
		);
		expect(resolveRichTextMarks(bndAfter).find((m) => m.start === 0 && m.end === 2)?.attrs?.href).toBe(
			"https://A.test"
		);

		// 37 (Pass-6 P2): Remote state containing own author's ops advances binding seq counter cleanly in both CM6 and TipTap!
		const syncBase = createRichTextState();
		const syncCm = createCodeMirror6Binding({
			author: authorA,
			initialState: syncBase,
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		const remoteWithOwnOp = applyRichTextOperation(syncBase, buildInsertOp(syncBase, authorA, 0, 0, "abc"));
		syncCm.applyRemoteState(remoteWithOwnOp);
		syncCm.handleLocalUpdate({ changes: { iterChanges: (fn) => fn(3, 3, 3, 4, "d") } });
		expect(getRichTextVisibleText(syncCm.getState())).toBe("abcd");

		const syncPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: syncBase,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		syncPm.applyRemoteState(remoteWithOwnOp);
		syncPm.handleLocalTransaction({ steps: [{ stepType: "replace", from: 3, to: 3, text: "e" }] });
		expect(getRichTextVisibleText(syncPm.getState())).toBe("abce");

		// 38 (Pass-7 P1): Displaced mark opId is epoch-namespaced so offline bold & fresh epoch-1 italic never collide!
		const mkE0 = createRichTextState("hello");
		const offBoldE0 = buildAddMarkOp(mkE0, authorA, 0, 0, 5, "bold");
		const mkE1 = compactRichTextEpoch(mkE0);
		const freshItalicE1 = buildAddMarkOp(mkE1, authorA, 0, 0, 5, "italic");
		const mkOrd1 = applyRichTextOperation(applyRichTextOperation(mkE1, offBoldE0), freshItalicE1);
		const mkOrd2 = applyRichTextOperation(applyRichTextOperation(mkE1, freshItalicE1), offBoldE0);
		expect(resolveRichTextMarks(mkOrd1)).toEqual([
			{ start: 0, end: 5, markType: "bold" },
			{ start: 0, end: 5, markType: "italic" },
		]);
		expect(resolveRichTextMarks(mkOrd2)).toEqual(resolveRichTextMarks(mkOrd1));

		// 39 (Pass-7 P1): Offline prepend `X` then insert `Y` after `a` preserves base coordinates -> `XaYbc`!
		const depInsE0 = createRichTextState("abc");
		const offX = buildInsertOp(depInsE0, authorB, 0, 0, "X");
		const offAfterX = applyRichTextOperation(depInsE0, offX);
		const offY = buildInsertOp(offAfterX, authorB, 1, 2, "Y");
		const depInsE1 = compactRichTextEpoch(depInsE0);
		const depInsReplayed = applyRichTextOperation(applyRichTextOperation(depInsE1, offX), offY);
		expect(getRichTextVisibleText(depInsReplayed)).toBe("XaYbc");

		// 40 (Pass-7 P1 + P2): Overlapping short links fragmenting a 2,000-char link AND 65 conditional removals both stay strictly within snapshot/compaction budget!
		let ovDoc = createRichTextState("a".repeat(200));
		ovDoc = applyRichTextOperation(
			ovDoc,
			buildAddMarkOp(ovDoc, authorA, 0, 0, 200, "link", { href: `https://big.test/${"k".repeat(1980)}` })
		);
		let ovBudgetHit = false;
		for (let pos = 1; pos < 199; pos += 2) {
			try {
				ovDoc = applyRichTextOperation(
					ovDoc,
					buildAddMarkOp(ovDoc, authorA, pos + 1, pos, pos + 1, "link", { href: "h" })
				);
			} catch (err) {
				if (err instanceof TypeError) {
					ovBudgetHit = true;
					break;
				}
				throw err;
			}
		}
		expect(ovBudgetHit).toBe(true);
		const ovCompacted = desc.compactEpoch(ovDoc);
		expect(desc.restoreState(desc.canonicalStateBytes(ovCompacted))).toEqual(ovCompacted);

		let remAttrDoc = createRichTextState("a".repeat(200));
		let remAttrHit = false;
		for (let k = 0; k < 70; k += 1) {
			try {
				remAttrDoc = applyRichTextOperation(
					remAttrDoc,
					buildRemoveMarkOp(remAttrDoc, authorA, k, k, k + 1, "link", { href: `https://r.test/${"z".repeat(2020)}` })
				);
			} catch (err) {
				if (err instanceof TypeError) {
					remAttrHit = true;
					break;
				}
				throw err;
			}
		}
		expect(remAttrHit).toBe(true);
		expect(desc.restoreState(desc.canonicalStateBytes(remAttrDoc))).toEqual(remAttrDoc);

		// 41 (Pass-8 P1): Online prepend + compaction records compact `prevBaseRemap` so offline base delete (`c`) deletes `c` (`Xab`),
		// and when online replaces the entire old base with `"new"`, offline delete of old base is a safe no-op!
		const rmE0 = createRichTextState("abc");
		const rmOffDelC = buildDeleteOp(rmE0, authorB, 0, 2, 3);
		const rmOnline = applyRichTextOperation(rmE0, buildInsertOp(rmE0, authorA, 0, 0, "X"));
		const rmE1 = compactRichTextEpoch(rmOnline);
		expect(getRichTextTombstoneCount(rmE1)).toBe(0);
		expect(getRichTextVisibleText(rmE1)).toBe("Xabc");
		expect(getRichTextVisibleText(applyRichTextOperation(rmE1, rmOffDelC))).toBe("Xab");
		expect(desc.restoreState(desc.canonicalStateBytes(rmE1))).toEqual(rmE1);

		const replOnline = applyRichTextOperation(
			applyRichTextOperation(rmE0, buildDeleteOp(rmE0, authorA, 0, 0, 3)),
			buildInsertOp(applyRichTextOperation(rmE0, buildDeleteOp(rmE0, authorA, 0, 0, 3)), authorA, 1, 0, "new")
		);
		const replE1 = compactRichTextEpoch(replOnline);
		expect(getRichTextVisibleText(applyRichTextOperation(replE1, rmOffDelC))).toBe("new");

		// 42 (Pass-8 P1): Explicit document-boundary origins (`null` / `start` / `end`) are always preserved on rebase!
		const bndE0 = createRichTextState("abc");
		const bndOffDelA = buildDeleteOp(bndE0, authorB, 0, 0, 1);
		const bndOffAfterDel = applyRichTextOperation(bndE0, bndOffDelA);
		const bndOffAppendY = buildInsertOp(bndOffAfterDel, authorB, 1, 2, "Y");
		expect(bndOffAppendY.originRight).toBeNull();
		const bndE1 = compactRichTextEpoch(bndE0);
		const bndReplayed = applyRichTextOperation(applyRichTextOperation(bndE1, bndOffDelA), bndOffAppendY);
		expect(getRichTextVisibleText(bndReplayed)).toBe("bcY");

		// 43 (Pass-8 P1): Delivery-order-independent run admission (`maxRuns === maxTotalRunChars` pigeonhole guarantee).
		expect(RICHTEXT_LIMITS.maxRuns).toBe(RICHTEXT_LIMITS.maxTotalRunChars);

		// 44 (Pass-8 P2): Overlapping boolean mark expansion preserved across compaction (both explicit expand & interior spanning)!
		let ovBool = createRichTextState("ab");
		ovBool = applyRichTextOperation(ovBool, buildAddMarkOp(ovBool, authorA, 0, 0, 2, "bold", undefined, "both"));
		ovBool = applyRichTextOperation(ovBool, buildAddMarkOp(ovBool, authorA, 1, 0, 2, "bold", undefined, "none"));
		const ovBoolBefore = applyRichTextOperation(ovBool, buildInsertOp(ovBool, authorB, 0, 2, "Z"));
		const ovBoolCompacted = compactRichTextEpoch(ovBool);
		const ovBoolAfter = applyRichTextOperation(ovBoolCompacted, buildInsertOp(ovBoolCompacted, authorB, 0, 2, "Z"));
		expect(resolveRichTextMarks(ovBoolBefore)).toEqual([{ start: 0, end: 3, markType: "bold", expand: "both" }]);
		expect(resolveRichTextMarks(ovBoolAfter)).toEqual(resolveRichTextMarks(ovBoolBefore));

		let intBool = createRichTextState("abc");
		intBool = applyRichTextOperation(intBool, buildAddMarkOp(intBool, authorA, 0, 0, 3, "bold", undefined, "none"));
		intBool = applyRichTextOperation(intBool, buildAddMarkOp(intBool, authorA, 1, 0, 2, "bold", undefined, "none"));
		intBool = applyRichTextOperation(intBool, buildRemoveMarkOp(intBool, authorA, 2, 2, 3, "bold"));
		const intBoolBefore = applyRichTextOperation(intBool, buildInsertOp(intBool, authorB, 0, 2, "X"));
		const intBoolCompacted = compactRichTextEpoch(intBool);
		const intBoolAfter = applyRichTextOperation(intBoolCompacted, buildInsertOp(intBoolCompacted, authorB, 0, 2, "X"));
		expect(resolveRichTextMarks(intBoolBefore)).toEqual([{ start: 0, end: 3, markType: "bold" }]);
		expect(resolveRichTextMarks(intBoolAfter)).toEqual(resolveRichTextMarks(intBoolBefore));

		// 46 (Pass-9 P1): Mixed base+active delete targets across compaction (`aXbc` -> offline delete `aX` -> `bc`, `Xabc` -> delete `Xa` -> `bc`, deleted-before-compact `aXb` -> `c`)!
		const mix2E0 = createRichTextState("abc");
		const mix2WithX = applyRichTextOperation(mix2E0, buildInsertOp(mix2E0, authorA, 0, 1, "X"));
		const mix2OffDelAX = buildDeleteOp(mix2WithX, authorB, 0, 0, 2);
		const mix2E1 = compactRichTextEpoch(mix2WithX);
		expect(getRichTextVisibleText(applyRichTextOperation(mix2E1, mix2OffDelAX))).toBe("bc");

		const mix3WithX = applyRichTextOperation(mix2E0, buildInsertOp(mix2E0, authorA, 0, 0, "X"));
		const mix3OffDelXa = buildDeleteOp(mix3WithX, authorB, 0, 0, 2);
		const mix3E1 = compactRichTextEpoch(mix3WithX);
		expect(getRichTextVisibleText(applyRichTextOperation(mix3E1, mix3OffDelXa))).toBe("bc");

		const mix4OffDelAXb = buildDeleteOp(mix2WithX, authorB, 0, 0, 3);
		const mix4WithoutX = applyRichTextOperation(mix2WithX, buildDeleteOp(mix2WithX, authorA, 1, 1, 2));
		const mix4E1 = compactRichTextEpoch(mix4WithoutX);
		expect(getRichTextVisibleText(applyRichTextOperation(mix4E1, mix4OffDelAXb))).toBe("c");

		// 47 (Pass-9 P1): Worst-case snapshot budget exceeds 327,680 fragmented 1-char runs, AND >128-byte UTF-8 authors are rejected!
		expect(RICHTEXT_LIMITS.maxSnapshotBytes).toBeGreaterThanOrEqual(
			RICHTEXT_LIMITS.maxRuns * (RICHTEXT_LIMITS.maxAuthorLength * 3 + 128) + RICHTEXT_LIMITS.maxTotalRunChars * 3
		);
		expect(() =>
			applyRichTextOperation(createRichTextState(), buildInsertOp(createRichTextState(), "€".repeat(50), 0, 0, "x"))
		).toThrow(TypeError);

		// 48 (Pass-9 P2): `bold("ab", expand="both")` + `removeMark([0, 1))` (and symmetric `[1, 2)`) matches at ALL offsets before & after compaction!
		let bndRem1 = createRichTextState("ab");
		bndRem1 = applyRichTextOperation(bndRem1, buildAddMarkOp(bndRem1, authorA, 0, 0, 2, "bold", undefined, "both"));
		bndRem1 = applyRichTextOperation(bndRem1, buildRemoveMarkOp(bndRem1, authorA, 1, 0, 1, "bold"));
		const bndRem1Comp = compactRichTextEpoch(bndRem1);
		for (const pos of [0, 1, 2]) {
			const bef = applyRichTextOperation(bndRem1, buildInsertOp(bndRem1, authorB, pos, pos, "X"));
			const aft = applyRichTextOperation(bndRem1Comp, buildInsertOp(bndRem1Comp, authorB, pos, pos, "X"));
			expect(resolveRichTextMarks(aft)).toEqual(resolveRichTextMarks(bef));
		}

		let bndRem2 = createRichTextState("ab");
		bndRem2 = applyRichTextOperation(bndRem2, buildAddMarkOp(bndRem2, authorA, 0, 0, 2, "bold", undefined, "both"));
		bndRem2 = applyRichTextOperation(bndRem2, buildRemoveMarkOp(bndRem2, authorA, 1, 1, 2, "bold"));
		const bndRem2Comp = compactRichTextEpoch(bndRem2);
		for (const pos of [0, 1, 2]) {
			const bef = applyRichTextOperation(bndRem2, buildInsertOp(bndRem2, authorB, pos, pos, "Y"));
			const aft = applyRichTextOperation(bndRem2Comp, buildInsertOp(bndRem2Comp, authorB, pos, pos, "Y"));
			expect(resolveRichTextMarks(aft)).toEqual(resolveRichTextMarks(bef));
		}

		// 49 (Pass-9 P2): Native `prosemirror-transform` base `Step[]` transaction is directly assignable with ZERO casts!
		abstract class NativeProseMirrorStepBase {
			abstract toJSON(): Record<string, unknown>;
		}
		class NativeReplaceStep extends NativeProseMirrorStepBase {
			constructor(
				readonly from: number,
				readonly to: number,
				readonly slice: { readonly content: { readonly textContent: string } }
			) {
				super();
			}
			override toJSON(): Record<string, unknown> {
				return { stepType: "replace", from: this.from, to: this.to };
			}
		}
		class NativeAttrStep extends NativeProseMirrorStepBase {
			override toJSON(): Record<string, unknown> {
				return { stepType: "attr", pos: 0, attr: "level", value: 2 };
			}
		}
		interface NativeProseMirrorTx {
			readonly steps: readonly NativeProseMirrorStepBase[];
			getMeta(key: string): unknown;
		}
		const nativePmBinding = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("hi"),
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		const nativeTx: NativeProseMirrorTx = {
			steps: [new NativeAttrStep(), new NativeReplaceStep(2, 2, { content: { textContent: "!" } })],
			getMeta: () => undefined,
		};
		const nativeEmitted = nativePmBinding.handleLocalTransaction(nativeTx);
		expect(nativeEmitted).toHaveLength(1);
		expect(getRichTextVisibleText(nativePmBinding.getState())).toBe("hi!");

		// 50 (Pass-10 P1): Displaced delete of an active-epoch char already deleted before compaction is a safe no-op (`abc`, never `ac`!),
		// while deleting a surviving active-epoch char with concurrent prepend (`ZaXbc`) deletes ONLY `X` (`Zabc`)!
		const dupDelE0 = createRichTextState("abc");
		const dupWithX = applyRichTextOperation(dupDelE0, buildInsertOp(dupDelE0, authorA, 0, 1, "X"));
		const r1DelX = buildDeleteOp(dupWithX, authorA, 1, 1, 2);
		const r2DelX = buildDeleteOp(dupWithX, authorB, 0, 1, 2);
		const r1Compacted = compactRichTextEpoch(applyRichTextOperation(dupWithX, r1DelX));
		expect(getRichTextVisibleText(r1Compacted)).toBe("abc");
		expect(getRichTextVisibleText(applyRichTextOperation(r1Compacted, r2DelX))).toBe("abc");

		const survWithZ = applyRichTextOperation(dupWithX, buildInsertOp(dupWithX, "c".repeat(64), 0, 0, "Z"));
		const survCompacted = compactRichTextEpoch(survWithZ);
		expect(getRichTextVisibleText(survCompacted)).toBe("ZaXbc");
		expect(getRichTextVisibleText(applyRichTextOperation(survCompacted, r2DelX))).toBe("Zabc");
		expect(desc.restoreState(desc.canonicalStateBytes(survCompacted))).toEqual(survCompacted);

		// 51 (Pass-10 P2): Shadowed expanding mark beneath non-expanding higher-rank mark preserves exact boundary formatting across compaction!
		let shad = createRichTextState("ab");
		shad = applyRichTextOperation(
			shad,
			buildAddMarkOp(shad, authorA, 0, 0, 2, "link", { href: "https://old.test" }, "after")
		);
		shad = applyRichTextOperation(
			shad,
			buildAddMarkOp(shad, authorA, 1, 0, 2, "link", { href: "https://new.test" }, "none")
		);
		const shadBefore = applyRichTextOperation(shad, buildInsertOp(shad, authorB, 0, 2, "X"));
		const shadComp1 = compactRichTextEpoch(shad);
		const shadComp2 = compactRichTextEpoch(shadComp1);
		const shadAfter1 = applyRichTextOperation(shadComp1, buildInsertOp(shadComp1, authorB, 0, 2, "X"));
		const shadAfter2 = applyRichTextOperation(shadComp2, buildInsertOp(shadComp2, authorB, 0, 2, "X"));
		const stripOrder = (
			spans: readonly {
				readonly start: number;
				readonly end: number;
				readonly markType: string;
				readonly attrs?: unknown;
				readonly expand?: string;
			}[]
		): Array<{ start: number; end: number; markType: string; attrs?: unknown; expand?: string }> =>
			spans.map(({ start, end, markType, attrs, expand }) => ({
				start,
				end,
				markType,
				...(attrs !== undefined ? { attrs } : {}),
				...(expand !== undefined ? { expand } : {}),
			}));
		expect(stripOrder(resolveRichTextMarks(shadBefore))).toEqual([
			{ start: 0, end: 2, markType: "link", attrs: { href: "https://new.test" } },
			{ start: 2, end: 3, markType: "link", attrs: { href: "https://old.test" }, expand: "both" },
		]);
		expect(stripOrder(resolveRichTextMarks(shadAfter1))).toEqual(stripOrder(resolveRichTextMarks(shadBefore)));
		expect(stripOrder(resolveRichTextMarks(shadAfter2))).toEqual(stripOrder(resolveRichTextMarks(shadBefore)));
		const shadBeforeY = applyRichTextOperation(shadBefore, buildInsertOp(shadBefore, authorB, 1, 2, "Y"));
		const shadAfter1Y = applyRichTextOperation(shadAfter1, buildInsertOp(shadAfter1, authorB, 1, 2, "Y"));
		expect(stripOrder(resolveRichTextMarks(shadAfter1Y))).toEqual(stripOrder(resolveRichTextMarks(shadBeforeY)));
		expect(desc.restoreState(desc.canonicalStateBytes(shadComp1))).toEqual(shadComp1);

		// 52 (Pass-10 P2): Collision-free displaced author IDs (96-byte distinct authors never collide on rebase; >96-byte fresh authors refused)!
		const longA1 = `${"a".repeat(95)}1`;
		const longA2 = `${"a".repeat(95)}2`;
		const colE0 = createRichTextState("z");
		const colIns1 = buildInsertOp(colE0, longA1, 0, 0, "P");
		const colIns2 = buildInsertOp(colE0, longA2, 0, 0, "Q");
		const colE1 = compactRichTextEpoch(colE0);
		const colOrd1 = applyRichTextOperation(applyRichTextOperation(colE1, colIns1), colIns2);
		const colOrd2 = applyRichTextOperation(applyRichTextOperation(colE1, colIns2), colIns1);
		expect(getRichTextVisibleText(colOrd1)).toBe(getRichTextVisibleText(colOrd2));
		expect(getRichTextVisibleLength(colOrd1)).toBe(3);
		expect(() => buildInsertOp(colE0, "a".repeat(97), 0, 0, "x")).toThrow(TypeError);

		// 54 (Pass-11 P1): Out-of-sequence document-order `prevBaseRemap` spans (`ab` then prepend `z` -> `zab`, offline insert `X` between `a` and `b` -> `zaXb`)!
		let oosDoc = createRichTextState("");
		oosDoc = applyRichTextOperation(oosDoc, buildInsertOp(oosDoc, authorA, 0, 0, "ab"));
		oosDoc = applyRichTextOperation(oosDoc, buildInsertOp(oosDoc, authorA, 2, 0, "z"));
		const oosOffX = buildInsertOp(oosDoc, authorB, 0, 2, "X");
		const oosCompacted = compactRichTextEpoch(oosDoc);
		expect(getRichTextVisibleText(oosCompacted)).toBe("zab");
		expect(getRichTextVisibleText(applyRichTextOperation(oosCompacted, oosOffX))).toBe("zaXb");

		// 55 (Pass-11 P1): Partially rebased deletion (`a` compacted + offline append `b` + offline delete `ab` -> `""`)!
		const partE0 = createRichTextState("");
		const partWithA = applyRichTextOperation(partE0, buildInsertOp(partE0, authorA, 0, 0, "a"));
		const partOffB = buildInsertOp(partWithA, authorA, 1, 1, "b");
		const partOffWithAB = applyRichTextOperation(partWithA, partOffB);
		const partOffDelAB = buildDeleteOp(partOffWithAB, authorA, 2, 0, 2);
		const partE1 = compactRichTextEpoch(partWithA);
		const partAfterB = applyRichTextOperation(partE1, partOffB);
		const partAfterDel = applyRichTextOperation(partAfterB, partOffDelAB);
		expect(getRichTextVisibleText(partAfterDel)).toBe("");

		// 56 (Pass-11 P2): Suppressed unformatted insertion boundary preserved across compaction (`abcde`, link B [1,4) both, link A [3,5) before, remove link A [1,4) -> insert X at 3 stays unformatted)!
		let supDoc = createRichTextState("abcde");
		supDoc = applyRichTextOperation(
			supDoc,
			buildAddMarkOp(supDoc, authorA, 0, 1, 4, "link", { href: "https://B.test" }, "both")
		);
		supDoc = applyRichTextOperation(
			supDoc,
			buildAddMarkOp(supDoc, authorA, 1, 3, 5, "link", { href: "https://A.test" }, "before")
		);
		supDoc = applyRichTextOperation(
			supDoc,
			buildRemoveMarkOp(supDoc, authorA, 2, 1, 4, "link", { href: "https://A.test" })
		);
		const supBefore = applyRichTextOperation(supDoc, buildInsertOp(supDoc, authorB, 0, 3, "X"));
		const supComp1 = compactRichTextEpoch(supDoc);
		const supComp2 = compactRichTextEpoch(supComp1);
		const supAfter1 = applyRichTextOperation(supComp1, buildInsertOp(supComp1, authorB, 0, 3, "X"));
		const supAfter2 = applyRichTextOperation(supComp2, buildInsertOp(supComp2, authorB, 0, 3, "X"));
		expect(stripOrder(resolveRichTextMarks(supAfter1))).toEqual(stripOrder(resolveRichTextMarks(supBefore)));
		expect(stripOrder(resolveRichTextMarks(supAfter2))).toEqual(stripOrder(resolveRichTextMarks(supBefore)));
		expect(resolveRichTextMarks(supAfter1).some((m) => m.start <= 3 && m.end >= 4)).toBe(false);
		expect(desc.restoreState(desc.canonicalStateBytes(supComp1))).toEqual(supComp1);

		// 57 (Pass-12 P1): Stale delete arriving after >= 2 epoch cuts never deletes unrelated text (`aXbc` -> both delete `X` -> compact twice -> `abc`, never `ac`)!
		const staleE0 = createRichTextState("abc");
		const staleWithX = applyRichTextOperation(staleE0, buildInsertOp(staleE0, authorA, 0, 1, "X"));
		const staleR1Del = buildDeleteOp(staleWithX, authorA, 1, 1, 2);
		const staleR2Del = buildDeleteOp(staleWithX, authorB, 0, 1, 2);
		const staleE2 = compactRichTextEpoch(compactRichTextEpoch(applyRichTextOperation(staleWithX, staleR1Del)));
		expect(staleE2.epoch).toBe(2);
		expect(getRichTextVisibleText(applyRichTextOperation(staleE2, staleR2Del))).toBe("abc");

		// 58 (Pass-12 P2): Deleted boundary char (`abc` bold `expand="none"`, delete `c`, append `X`) preserves identical formatting before & after compaction!
		let delBnd = createRichTextState("abc");
		delBnd = applyRichTextOperation(delBnd, buildAddMarkOp(delBnd, authorA, 0, 0, 3, "bold", undefined, "none"));
		delBnd = applyRichTextOperation(delBnd, buildDeleteOp(delBnd, authorA, 1, 2, 3));
		const delBndBefore = applyRichTextOperation(delBnd, buildInsertOp(delBnd, authorB, 0, 2, "X"));
		const delBndComp = compactRichTextEpoch(delBnd);
		const delBndAfter = applyRichTextOperation(delBndComp, buildInsertOp(delBndComp, authorB, 0, 2, "X"));
		expect(resolveRichTextMarks(delBndBefore)).toEqual([{ start: 0, end: 3, markType: "bold" }]);
		expect(resolveRichTextMarks(delBndAfter)).toEqual(resolveRichTextMarks(delBndBefore));

		// 59 (Pass-12 P2): Typing 50 keystrokes inside a 2,000-char URL link via TipTap/ProseMirror emits ZERO redundant `addMark` ops (never exhausts `maxTotalMarkAttrChars`)!
		const bigHref = `https://example.com/${"k".repeat(1_980)}`;
		let linkPmState = createRichTextState("ab");
		linkPmState = applyRichTextOperation(
			linkPmState,
			buildAddMarkOp(linkPmState, authorA, 0, 0, 2, "link", { href: bigHref })
		);
		const linkPmBinding = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: linkPmState,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		let linkAddMarkCount = 0;
		for (let k = 0; k < 50; k += 1) {
			const emitted = linkPmBinding.handleLocalTransaction({
				steps: [
					{
						stepType: "replace",
						from: 1 + k,
						to: 1 + k,
						slice: {
							content: {
								content: [{ isText: true, text: "x", marks: [{ type: "link", attrs: { href: bigHref } }] }],
							},
						},
					},
				],
			});
			for (const op of emitted) {
				if (op.action === "addMark") linkAddMarkCount += 1;
			}
		}
		expect(linkAddMarkCount).toBe(0);
		expect(getRichTextVisibleLength(linkPmBinding.getState())).toBe(52);
		expect(resolveRichTextMarks(linkPmBinding.getState())).toEqual([
			{ start: 0, end: 52, markType: "link", attrs: { href: bigHref } },
		]);

		// 60 (Pass-13 P1): Deleting alternating chars from a 262,144-char doc produces 262,144 runs that serialize AND restore cleanly within maxSnapshotItems!
		let altState = createRichTextState("a".repeat(RICHTEXT_LIMITS.maxTextLength));
		const altTargets: Array<readonly [string, number, number]> = [];
		for (let i = 0; i < RICHTEXT_LIMITS.maxTextLength; i += 2) {
			altTargets.push(Object.freeze(["", i, 1] as const));
		}
		altState = applyRichTextOperation(altState, {
			action: "delete",
			opId: Object.freeze([1, authorA, 0] as const),
			targets: Object.freeze(altTargets),
			sourceEpoch: 0,
			fallbackStart: 0,
			fallbackEnd: RICHTEXT_LIMITS.maxTextLength,
		});
		expect(altState.runs.length).toBe(RICHTEXT_LIMITS.maxTextLength);
		const altBytes = desc.canonicalStateBytes(altState);
		const altRestored = desc.restoreState(altBytes);
		expect(altRestored.runs.length).toBe(RICHTEXT_LIMITS.maxTextLength);

		// 61 (Pass-13 P1): Accumulating > 8,192 boundary marks across 3 epoch cuts serializes AND restores cleanly!
		let bmAcc = createRichTextState("a".repeat(30_000));
		let bmSeq = 0;
		for (let ep = 0; ep < 3; ep += 1) {
			const baseOff = ep * 9_000;
			for (let k = 0; k < 4_096; k += 1) {
				const p = baseOff + k * 2;
				bmAcc = applyRichTextOperation(
					bmAcc,
					buildAddMarkOp(bmAcc, authorA, bmSeq++, p, p + 1, "bold", undefined, "both")
				);
			}
			const delTs: Array<readonly [string, number, number]> = [];
			for (let k = 0; k < 4_096; k += 1) {
				delTs.push(Object.freeze(["", baseOff + k * 2, 1] as const));
			}
			bmAcc = applyRichTextOperation(bmAcc, {
				action: "delete",
				opId: Object.freeze([bmAcc.maxLamport + 1, authorA, bmSeq++] as const),
				targets: Object.freeze(delTs),
				sourceEpoch: bmAcc.epoch,
				fallbackStart: 0,
				fallbackEnd: 0,
			});
			bmAcc = desc.compactEpoch(bmAcc);
		}
		expect(bmAcc.base.boundaryMarks?.length ?? 0).toBeGreaterThan(8_192);
		expect(desc.restoreState(desc.canonicalStateBytes(bmAcc))).toEqual(bmAcc);

		// 62 (Pass-13 P2): Applying bold to `abcde` then removing bold from each char individually preserves identical insertion formatting at EVERY offset 0..5 across compaction!
		let carveAll = createRichTextState("abcde");
		carveAll = applyRichTextOperation(carveAll, buildAddMarkOp(carveAll, authorA, 0, 0, 5, "bold"));
		for (let p = 0; p < 5; p += 1) {
			carveAll = applyRichTextOperation(carveAll, buildRemoveMarkOp(carveAll, authorA, p + 1, p, p + 1, "bold"));
		}
		const carveComp = compactRichTextEpoch(carveAll);
		for (let pos = 0; pos <= 5; pos += 1) {
			const bef = applyRichTextOperation(carveAll, buildInsertOp(carveAll, authorB, pos, pos, "X"));
			const aft = applyRichTextOperation(carveComp, buildInsertOp(carveComp, authorB, pos, pos, "X"));
			expect(stripOrder(resolveRichTextMarks(aft))).toEqual(stripOrder(resolveRichTextMarks(bef)));
		}

		// 64 (Pass-14 P1): Both exported blueprints and batchReducer reserve `compactEpoch` strictly for authenticated epoch cuts!
		expect("compactEpoch" in richTextBlueprint.reducers).toBe(false);
		expect("compactEpoch" in richTextSyncBlueprint.reducers).toBe(false);
		expect(() =>
			richTextBlueprint.reducers.applicationBatch({
				state: desc.initialState,
				operation: {
					action: "applicationBatch",
					batch: {
						version: 1,
						entries: [
							{ logicalTime: 1, operation: buildInsertOp(desc.initialState, authorA, 0, 0, "a") },
							{ logicalTime: 2, operation: { action: "compactEpoch" } },
						],
					},
				},
			})
		).toThrow(TypeError);

		// 65 (Pass-14 P2): Large-offset active-run selection with 16-byte display name fits strictly <= 32 B payload (<= 80 B v4 wire frame)!
		const largeCursorPayload = encodeRichTextCursorPayload({
			epoch: 12,
			anchor: 20_000,
			head: 20_010,
			color: "#ff5500",
			name: "SixteenByteName!",
			anchorTag: { kind: "item", authorHash32: 0xdeadbeef, seq: 20_000 },
			headTag: { kind: "item", authorHash32: 0xdeadbeef, seq: 20_010 },
		});
		expect(largeCursorPayload.byteLength).toBeLessThanOrEqual(RICHTEXT_CURSOR_MAX_PAYLOAD_BYTES);
		const decodedLargeCursor = decodeRichTextCursorPayload(largeCursorPayload);
		expect(decodedLargeCursor.anchor).toBe(20_000);
		expect(decodedLargeCursor.head).toBe(20_010);
		expect(decodedLargeCursor.anchorTag?.seq).toBe(20_000);
		expect(decodedLargeCursor.headTag?.seq).toBe(20_010);

		// 66 (Pass-15 P1): Rebase insertion origins as a consistent pair (`aXb` -> offline insert `Y` between `X` and `b`, online delete `aX` + compact `b`, concurrent `Z` after `b` -> 100% convergence `YbZ` in BOTH orders)!
		const pairE0 = createRichTextState("ab");
		const pairAXb = applyRichTextOperation(pairE0, buildInsertOp(pairE0, authorA, 0, 1, "X"));
		const pairOffY = buildInsertOp(pairAXb, authorB, 0, 2, "Y");
		const pairOnlineDel = applyRichTextOperation(pairAXb, buildDeleteOp(pairAXb, authorA, 1, 0, 2));
		const pairE1 = compactRichTextEpoch(pairOnlineDel);
		expect(getRichTextVisibleText(pairE1)).toBe("b");
		const pairZ = buildInsertOp(pairE1, authorA, 0, 1, "Z");
		const pairOrd1 = applyRichTextOperation(applyRichTextOperation(pairE1, pairOffY), pairZ);
		const pairOrd2 = applyRichTextOperation(applyRichTextOperation(pairE1, pairZ), pairOffY);
		expect(getRichTextVisibleText(pairOrd1)).toBe("YbZ");
		expect(getRichTextVisibleText(pairOrd2)).toBe("YbZ");

		// 67 (Pass-15 P1): Retained parameterized `boundaryMarks` reserve compaction attribute capacity so admitted edits NEVER fail subsequent `compactRichTextEpoch`!
		let bmBudget = createRichTextState("a".repeat(200));
		bmBudget = applyRichTextOperation(
			bmBudget,
			buildAddMarkOp(bmBudget, authorA, 0, 0, 200, "link", { href: `https://big.test/${"k".repeat(1_980)}` })
		);
		let bmBudgetSeq = 1;
		let bmBudgetHit = false;
		for (let ep = 0; ep < 80; ep += 1) {
			try {
				const p = 1 + ep * 2;
				bmBudget = applyRichTextOperation(
					bmBudget,
					buildAddMarkOp(bmBudget, authorA, bmBudgetSeq++, p, p + 1, "link", { href: "h" }, "both")
				);
				bmBudget = applyRichTextOperation(bmBudget, buildDeleteOp(bmBudget, authorA, bmBudgetSeq++, p, p + 1));
				bmBudget = desc.compactEpoch(bmBudget);
			} catch (err) {
				if (err instanceof TypeError) {
					bmBudgetHit = true;
					break;
				}
				throw err;
			}
		}
		expect(bmBudgetHit).toBe(true);
		// Inserting into EVERY retained boundary mark and compacting MUST still succeed cleanly!
		const retainedBms = bmBudget.base.boundaryMarks ?? [];
		let bmInsertSeq = 10_000;
		for (let i = retainedBms.length - 1; i >= 0; i -= 1) {
			bmBudget = applyRichTextOperation(
				bmBudget,
				buildInsertOp(bmBudget, authorB, bmInsertSeq++, requireDefined(retainedBms[i], "retainedBm").pos, "q")
			);
		}
		const bmFinalComp = desc.compactEpoch(bmBudget);
		expect(desc.restoreState(desc.canonicalStateBytes(bmFinalComp))).toEqual(bmFinalComp);

		// 69 (Pass-16 P1): Missing insertion origin rebases strictly from immutable base (independent of concurrent epoch-1 inserts `Z` -> 100% convergence in both delivery orders)!
		const commE0 = createRichTextState("ab");
		const commAXb = applyRichTextOperation(commE0, buildInsertOp(commE0, authorA, 0, 1, "X"));
		const commOffY = buildInsertOp(commAXb, authorB, 0, 2, "Y");
		const commE1 = compactRichTextEpoch(applyRichTextOperation(commAXb, buildDeleteOp(commAXb, authorA, 1, 1, 2)));
		expect(getRichTextVisibleText(commE1)).toBe("ab");
		const commZ = buildInsertOp(commE1, "c".repeat(64), 0, 1, "Z");
		const commOrd1 = applyRichTextOperation(applyRichTextOperation(commE1, commOffY), commZ);
		const commOrd2 = applyRichTextOperation(applyRichTextOperation(commE1, commZ), commOffY);
		expect(getRichTextVisibleText(commOrd1)).toBe(getRichTextVisibleText(commOrd2));
		expect(getRichTextVisibleLength(commOrd1)).toBe(4);

		// 70 (Pass-16 P2): Displaced non-expanding mark whose entire target was deleted before compaction is dropped cleanly (never formats future unrelated inserts)!
		const colMkE0 = createRichTextState("a");
		const colMkLink = buildAddMarkOp(colMkE0, authorB, 0, 0, 1, "link", { href: "https://h.test" }, "none");
		const colMkE1 = compactRichTextEpoch(applyRichTextOperation(colMkE0, buildDeleteOp(colMkE0, authorA, 0, 0, 1)));
		expect(getRichTextVisibleText(colMkE1)).toBe("");
		const colMkReplayed = applyRichTextOperation(colMkE1, colMkLink);
		const colMkWithB = applyRichTextOperation(colMkReplayed, buildInsertOp(colMkReplayed, "c".repeat(64), 0, 0, "b"));
		expect(getRichTextVisibleText(colMkWithB)).toBe("b");
		expect(resolveRichTextMarks(colMkWithB)).toEqual([]);

		// 71 (Pass-17 P1): Offline link on `X` in `aXb` dropped cleanly when `X` was deleted before compaction (never transfers link onto `b`!)
		const xLinkE0 = createRichTextState("ab");
		const xLinkAXb = applyRichTextOperation(xLinkE0, buildInsertOp(xLinkE0, authorA, 0, 1, "X"));
		const xLinkOff = buildAddMarkOp(xLinkAXb, authorB, 0, 1, 2, "link", { href: "https://x.test" });
		const xLinkE1 = compactRichTextEpoch(applyRichTextOperation(xLinkAXb, buildDeleteOp(xLinkAXb, authorA, 1, 1, 2)));
		expect(getRichTextVisibleText(xLinkE1)).toBe("ab");
		const xLinkAfter = applyRichTextOperation(xLinkE1, xLinkOff);
		expect(resolveRichTextMarks(xLinkAfter)).toEqual([]);

		// 72 (Pass-17 P2): Future-epoch operation (`sourceEpoch > state.epoch`) is rejected cleanly!
		const futE1 = compactRichTextEpoch(createRichTextState("abc"));
		const futOp = buildInsertOp(futE1, authorA, 0, 1, "Z");
		expect(() => applyRichTextOperation(createRichTextState("abc"), futOp)).toThrow(TypeError);

		// 73 (Pass-17 P3): Selection with `anchorTag` but omitted `headTag` preserves numeric `[1, 3]` selection (never collapses to `[1, 1]`)!
		const partialTagBytes = encodeRichTextCursorPayload({
			epoch: 0,
			anchor: 1,
			head: 3,
			color: "#22aa88",
			name: "Alice",
			anchorTag: { kind: "base", seq: 0 },
		});
		const partialTagDecoded = decodeRichTextCursorPayload(partialTagBytes);
		expect(partialTagDecoded.anchor).toBe(1);
		expect(partialTagDecoded.head).toBe(3);
		expect(partialTagDecoded.anchorTag).toBeUndefined();
		expect(partialTagDecoded.headTag).toBeUndefined();

		// 74 (Pass-18 P1): Offline link on `abc` preserves link on surviving interior `b` even when BOTH endpoints `a` and `c` were deleted before compaction!
		const intLinkE0 = createRichTextState("abc");
		const intLinkOff = buildAddMarkOp(intLinkE0, authorB, 0, 0, 3, "link", { href: "https://keep.test" });
		let intLinkOnline = applyRichTextOperation(intLinkE0, buildDeleteOp(intLinkE0, authorA, 0, 0, 1));
		intLinkOnline = applyRichTextOperation(intLinkOnline, buildDeleteOp(intLinkOnline, authorA, 1, 1, 2));
		const intLinkE1 = compactRichTextEpoch(intLinkOnline);
		expect(getRichTextVisibleText(intLinkE1)).toBe("b");
		const intLinkAfter = applyRichTextOperation(intLinkE1, intLinkOff);
		expect(resolveRichTextMarks(intLinkAfter)).toEqual([
			{ start: 0, end: 1, markType: "link", attrs: { href: "https://keep.test" } },
		]);

		// 75 (Pass-18 P2): Retired-epoch (>= 2 cuts ago) mark targeting deleted `b` in `abc` is dropped cleanly (never formats unrelated `c`)!
		const retMkE0 = createRichTextState("abc");
		const retMkOff = buildAddMarkOp(retMkE0, authorB, 0, 1, 2, "link", { href: "https://stale.test" });
		const retMkE2 = compactRichTextEpoch(
			compactRichTextEpoch(applyRichTextOperation(retMkE0, buildDeleteOp(retMkE0, authorA, 0, 1, 2)))
		);
		expect(getRichTextVisibleText(retMkE2)).toBe("ac");
		expect(resolveRichTextMarks(applyRichTextOperation(retMkE2, retMkOff))).toEqual([]);

		// 76 (Pass-19 P1): Offline insert `Y` before `X` in `aXb` stays right after exact surviving `a` (`ZaYb`, never `YZab`) even when same author deleted `X` and prepended `Z`!
		const survOrigE0 = createRichTextState("ab");
		const survOrigAXb = applyRichTextOperation(survOrigE0, buildInsertOp(survOrigE0, authorA, 0, 1, "X"));
		const survOrigOffY = buildInsertOp(survOrigAXb, authorB, 0, 1, "Y");
		let survOrigOnline = applyRichTextOperation(survOrigAXb, buildDeleteOp(survOrigAXb, authorA, 1, 1, 2));
		survOrigOnline = applyRichTextOperation(survOrigOnline, buildInsertOp(survOrigOnline, authorA, 2, 0, "Z"));
		const survOrigE1 = compactRichTextEpoch(survOrigOnline);
		expect(getRichTextVisibleText(survOrigE1)).toBe("Zab");
		expect(getRichTextVisibleText(applyRichTextOperation(survOrigE1, survOrigOffY))).toBe("ZaYb");

		// 77 (Pass-19 P1): Offline `bold` on `X` in `aXb` (whose end anchor is exterior `before('b')`) is dropped cleanly when `X` is deleted and `Z` is prepended (never bolds `a`)!
		const extBoldOff = buildAddMarkOp(survOrigAXb, authorB, 1, 1, 2, "bold");
		expect(resolveRichTextMarks(applyRichTextOperation(survOrigE1, extBoldOff))).toEqual([]);

		// 78 (Pass-19 P2): CodeMirror 6 remaps YATA-anchored selection (`[1, 2]` -> `[2, 3]`) and dispatches selection update even when remote edits leave visible text `"aaa"` unchanged!
		const cmSame0 = createRichTextState("aaa");
		let cmSameSel: CodeMirrorSelectionRange = { anchor: 1, head: 2 };
		let cmDispatches = 0;
		const cmSameBinding = createCodeMirror6Binding({
			author: authorA,
			initialState: cmSame0,
			emitOps: () => undefined,
			getSelection: () => cmSameSel,
			dispatchRemote: (_changes, mapped) => {
				cmDispatches += 1;
				if (mapped !== undefined) cmSameSel = mapped;
			},
		});
		let cmSameRemote = applyRichTextOperation(cmSame0, buildInsertOp(cmSame0, authorB, 0, 0, "a"));
		cmSameRemote = applyRichTextOperation(cmSameRemote, buildDeleteOp(cmSameRemote, authorB, 1, 3, 4));
		expect(getRichTextVisibleText(cmSameRemote)).toBe("aaa");
		cmSameBinding.applyRemoteState(cmSameRemote);
		expect(cmDispatches).toBe(1);
		expect(cmSameSel).toEqual({ anchor: 2, head: 3 });

		// 79 (Pass-20 P1): Dependent offline insert `Y` after rebased `Z` (`aXb` -> offline insert `Z` before `X`, then `Y` after `Z`; online deletes `X` and prepends `QQQ` -> `QQQaZYb`, never `QQYQaZb`)!
		const dep2E0 = createRichTextState("ab");
		const dep2AXb = applyRichTextOperation(dep2E0, buildInsertOp(dep2E0, authorA, 0, 1, "X"));
		const dep2OffZ = buildInsertOp(dep2AXb, authorB, 0, 1, "Z");
		const dep2AfterZ = applyRichTextOperation(dep2AXb, dep2OffZ);
		const dep2OffY = buildInsertOp(dep2AfterZ, authorB, 1, 2, "Y");
		let dep2Online = applyRichTextOperation(dep2AXb, buildDeleteOp(dep2AXb, authorA, 1, 1, 2));
		dep2Online = applyRichTextOperation(dep2Online, buildInsertOp(dep2Online, authorA, 2, 0, "QQQ"));
		const dep2E1 = compactRichTextEpoch(dep2Online);
		const dep2Replayed = applyRichTextOperation(applyRichTextOperation(dep2E1, dep2OffZ), dep2OffY);
		expect(getRichTextVisibleText(dep2Replayed)).toBe("QQQaZYb");

		// 80 (Pass-20 + Pass-27 P1): Offline link on `Xb` in `aXbc` with `X` deleted and `Z` prepended before compaction
		// preserves link on surviving `b` ONLY (`[2, 3)`), NEVER formatting unrelated `a` (`[1, 2)`) or `Z` (`[0, 1)`)!
		const shiftMkE0 = createRichTextState("abc");
		const shiftMkAXbc = applyRichTextOperation(shiftMkE0, buildInsertOp(shiftMkE0, authorA, 0, 1, "X"));
		const shiftMkOff = buildAddMarkOp(shiftMkAXbc, authorB, 0, 1, 3, "link", { href: "https://xb.test" });
		let shiftMkOnline = applyRichTextOperation(shiftMkAXbc, buildDeleteOp(shiftMkAXbc, authorA, 1, 1, 2));
		shiftMkOnline = applyRichTextOperation(shiftMkOnline, buildInsertOp(shiftMkOnline, authorA, 2, 0, "Z"));
		const shiftMkE1 = compactRichTextEpoch(shiftMkOnline);
		expect(getRichTextVisibleText(shiftMkE1)).toBe("Zabc");
		const shiftMkMarks = resolveRichTextMarks(applyRichTextOperation(shiftMkE1, shiftMkOff));
		expect(shiftMkMarks).toEqual([{ start: 2, end: 3, markType: "link", attrs: { href: "https://xb.test" } }]);

		// 81 (Pass-21 P1): Concurrent displaced inserts `Y` (same author as `Z`) and `W` (other author) after rebased `Z` converge identically in BOTH delivery orders!
		const coalE0 = createRichTextState("ab");
		const coalAXb = applyRichTextOperation(coalE0, buildInsertOp(coalE0, authorA, 0, 1, "X"));
		const coalOffZ = buildInsertOp(coalAXb, authorB, 0, 1, "Z");
		const coalAfterZ = applyRichTextOperation(coalAXb, coalOffZ);
		const coalOffY = buildInsertOp(coalAfterZ, authorB, 1, 2, "Y");
		const coalOffW = buildInsertOp(coalAfterZ, "c".repeat(64), 0, 2, "W");
		const coalE1 = compactRichTextEpoch(applyRichTextOperation(coalAXb, buildDeleteOp(coalAXb, authorA, 1, 1, 2)));
		const coalWithZ = applyRichTextOperation(coalE1, coalOffZ);
		const coalOrd1 = applyRichTextOperation(applyRichTextOperation(coalWithZ, coalOffY), coalOffW);
		const coalOrd2 = applyRichTextOperation(applyRichTextOperation(coalWithZ, coalOffW), coalOffY);
		expect(getRichTextVisibleText(coalOrd1)).toBe(getRichTextVisibleText(coalOrd2));
		expect(getRichTextVisibleLength(coalOrd1)).toBe(5);

		// 82 (Pass-21 P2): Remote ProseMirror insertion adjacent to a `bold(expand="none")` span emits a corrective `removeMark` so `tr.insertText` never leaks bold!
		let noLeak0 = createRichTextState("ab");
		noLeak0 = applyRichTextOperation(noLeak0, buildAddMarkOp(noLeak0, authorA, 0, 0, 2, "bold", undefined, "none"));
		const noLeak1 = applyRichTextOperation(noLeak0, buildInsertOp(noLeak0, authorB, 0, 2, "X"));
		const noLeakSteps = richTextDeltaToProseMirrorSteps(noLeak0, noLeak1);
		expect(noLeakSteps).toContainEqual({ stepType: "replace", from: 2, to: 2, text: "X", unmarked: true });
		expect(noLeakSteps).toContainEqual({ stepType: "removeMark", from: 2, to: 3, mark: { type: "bold" } });

		// 83 (Pass-21 P2): ProseMirror `step.toJSON()` with `slice.content` as an array of node records typechecks & translates cleanly!
		const jsonPmBinding = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState(""),
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		jsonPmBinding.handleLocalTransaction({
			steps: [
				{
					stepType: "replace",
					from: 0,
					to: 0,
					slice: {
						content: [
							{ type: "text", text: "Hi", marks: [{ type: "bold" }] },
							{ type: "text", text: "!" },
						],
					},
				},
			],
		});
		expect(getRichTextVisibleText(jsonPmBinding.getState())).toBe("Hi!");
		expect(resolveRichTextMarks(jsonPmBinding.getState())).toEqual([{ start: 0, end: 2, markType: "bold" }]);

		// 84 (Pass-21 P2): `captureRichTextState` / `restoreState` rejects snapshots with unordered or duplicate `markOps` opIds!
		let ordMk = createRichTextState("ab");
		ordMk = applyRichTextOperation(ordMk, buildAddMarkOp(ordMk, authorA, 0, 0, 2, "bold"));
		ordMk = applyRichTextOperation(ordMk, buildAddMarkOp(ordMk, authorA, 1, 0, 2, "italic"));
		const markOp0 = requireDefined(ordMk.markOps[0], "ordMk.markOps[0]");
		const markOp1 = requireDefined(ordMk.markOps[1], "ordMk.markOps[1]");
		const swappedMarkState = { ...ordMk, markOps: [markOp1, markOp0] };
		const dupMarkState = { ...ordMk, markOps: [markOp0, markOp0] };
		expect(() => desc.canonicalStateBytes(swappedMarkState)).toThrow(TypeError);
		expect(() => desc.canonicalStateBytes(dupMarkState)).toThrow(TypeError);

		// 85 (Pass-22 P1): Replacing trailing base `b` with `X` then compacting `aX` preserves append `!` at the end (`aX!`, never `a!X`)!
		let replEnd = createRichTextState("ab");
		replEnd = applyRichTextOperation(replEnd, buildReplaceRangeOp(replEnd, authorA, 0, 1, 2, "X"));
		const appendBang = buildInsertOp(replEnd, authorB, 0, 2, "!");
		const replEndComp = compactRichTextEpoch(replEnd);
		expect(getRichTextVisibleText(replEndComp)).toBe("aX");
		expect(getRichTextVisibleText(applyRichTextOperation(replEndComp, appendBang))).toBe("aX!");

		// 86 (Pass-22 P2): Remotely prepending unformatted `X` to bold `ab` at offset 0 emits a corrective `removeMark` on `[0, 1)` against ProseMirror's leading `$pos.marks()` inheritance!
		let lead0 = createRichTextState("ab");
		lead0 = applyRichTextOperation(lead0, buildAddMarkOp(lead0, authorA, 0, 0, 2, "bold"));
		const lead1 = applyRichTextOperation(lead0, buildInsertOp(lead0, authorB, 0, 0, "X"));
		const leadSteps = richTextDeltaToProseMirrorSteps(lead0, lead1);
		expect(leadSteps).toContainEqual({ stepType: "replace", from: 0, to: 0, text: "X", unmarked: true });
		expect(leadSteps).toContainEqual({ stepType: "removeMark", from: 0, to: 1, mark: { type: "bold" } });

		// 87 (Pass-23 P1): Offline link on `ab` in `abc` formats ONLY `b` (never prepended `Z`) when `a` is deleted and `Z` is prepended before compaction!
		const prefMkE0 = createRichTextState("abc");
		const prefMkOff = buildAddMarkOp(prefMkE0, authorB, 0, 0, 2, "link", { href: "https://ab.test" });
		let prefMkOnline = applyRichTextOperation(prefMkE0, buildDeleteOp(prefMkE0, authorA, 0, 0, 1));
		prefMkOnline = applyRichTextOperation(prefMkOnline, buildInsertOp(prefMkOnline, authorA, 1, 0, "Z"));
		const prefMkE1 = compactRichTextEpoch(prefMkOnline);
		expect(getRichTextVisibleText(prefMkE1)).toBe("Zbc");
		expect(resolveRichTextMarks(applyRichTextOperation(prefMkE1, prefMkOff))).toEqual([
			{ start: 1, end: 2, markType: "link", attrs: { href: "https://ab.test" } },
		]);

		// 88 (Pass-23 P2): Remote ProseMirror replacement of exclusively bold `b` in `abc` with unformatted `X` emits corrective `removeMark` on `[1, 2)`!
		let replMk0 = createRichTextState("abc");
		replMk0 = applyRichTextOperation(replMk0, buildAddMarkOp(replMk0, authorA, 0, 1, 2, "bold"));
		const replMk1 = applyRichTextOperation(replMk0, buildReplaceRangeOp(replMk0, authorB, 0, 1, 2, "X"));
		expect(resolveRichTextMarks(replMk1)).toEqual([]);
		const replMkSteps = richTextDeltaToProseMirrorSteps(replMk0, replMk1);
		expect(replMkSteps).toContainEqual({ stepType: "replace", from: 1, to: 2, text: "X", unmarked: true });
		expect(replMkSteps).toContainEqual({ stepType: "removeMark", from: 1, to: 2, mark: { type: "bold" } });

		// 90 (Pass-24 P1): Offline link on `ab` in `abc` shrinks inward to ONLY `a` (never formats inserted `X` after deleted `b` in `aXc`)!
		const sufMkE0 = createRichTextState("abc");
		const sufMkOff = buildAddMarkOp(sufMkE0, authorB, 0, 0, 2, "link", { href: "https://aonly.test" });
		let sufMkOnline = applyRichTextOperation(sufMkE0, buildInsertOp(sufMkE0, authorA, 0, 2, "X"));
		sufMkOnline = applyRichTextOperation(sufMkOnline, buildDeleteOp(sufMkOnline, authorA, 1, 1, 2));
		const sufMkE1 = compactRichTextEpoch(sufMkOnline);
		expect(getRichTextVisibleText(sufMkE1)).toBe("aXc");
		expect(resolveRichTextMarks(applyRichTextOperation(sufMkE1, sufMkOff))).toEqual([
			{ start: 0, end: 1, markType: "link", attrs: { href: "https://aonly.test" } },
		]);

		// 91 (Pass-24 P2): Native ProseMirror `Node` with `type: { name: "text" }` inside `Slice`/`Fragment` passes directly to `prosemirrorStepsToRichTextOps` without casts!
		const nativeNodePm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState(""),
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		nativeNodePm.handleLocalTransaction({
			steps: [
				{
					from: 0,
					to: 0,
					slice: {
						content: {
							forEach(cb): void {
								cb({ type: { name: "text" }, isText: true, text: "ok", marks: [{ type: { name: "italic" } }] }, 0, 0);
							},
						},
					},
				},
			],
		});
		expect(getRichTextVisibleText(nativeNodePm.getState())).toBe("ok");
		expect(resolveRichTextMarks(nativeNodePm.getState())).toEqual([{ start: 0, end: 2, markType: "italic" }]);

		// 92 (Pass-25 P1): Offline insert `abc` + `bold([0, 3), expand="both")` on empty doc survives epoch compaction cleanly (never dropped by baseLen===0)!
		const emptyBoth0 = createRichTextState("");
		const ebIns = buildInsertOp(emptyBoth0, authorA, 0, 0, "abc");
		const ebBold = buildAddMarkOp(
			applyRichTextOperation(emptyBoth0, ebIns),
			authorA,
			3,
			0,
			3,
			"bold",
			undefined,
			"both"
		);
		const emptyBoth1 = compactRichTextEpoch(emptyBoth0);
		const ebReplayed = applyRichTextOperation(applyRichTextOperation(emptyBoth1, ebIns), ebBold);
		expect(getRichTextVisibleText(ebReplayed)).toBe("abc");
		expect(resolveRichTextMarks(ebReplayed)).toEqual([{ start: 0, end: 3, markType: "bold", expand: "both" }]);

		// 93 (Pass-25 P2): ProseMirror inline `hardBreak` maps 1:1 to `\n` preserving exact coordinate sync, while unsupported non-text leaf nodes fail closed!
		const hbPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("abc"),
			docOffset: 1,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		hbPm.handleLocalTransaction({
			steps: [
				{ stepType: "replace", from: 2, to: 3, slice: { content: [{ type: "hardBreak" }] } },
				{ stepType: "replace", from: 3, to: 3, text: "X" },
			],
		});
		expect(getRichTextVisibleText(hbPm.getState())).toBe("a\nXc");
		expect(() =>
			hbPm.handleLocalTransaction({
				steps: [{ stepType: "replace", from: 1, to: 1, slice: { content: [{ type: "image" }] } }],
			})
		).toThrow(TypeError);

		// 94 (Pass-25 P2): `applyRemoteStepsToProseMirrorTransaction` inserts unmarked text nodes so toggled `storedMarks` (e.g. pending bold caret) never leak onto remote text!
		const storedEvents: unknown[] = [];
		const mockPmTr = {
			storedMarks: [{ type: "bold" }],
			setStoredMarks(marks: readonly unknown[] | null): void {
				storedEvents.push(["setStoredMarks", marks]);
			},
			replaceWith(from: number, to: number, node: unknown): void {
				storedEvents.push(["replaceWith", from, to, node]);
			},
			addMark(from: number, to: number, mark: unknown): void {
				storedEvents.push(["addMark", from, to, mark]);
			},
			removeMark(from: number, to: number, mark: unknown): void {
				storedEvents.push(["removeMark", from, to, mark]);
			},
			setMeta(k: string, v: unknown): void {
				storedEvents.push(["setMeta", k, v]);
			},
		};
		const mockPmSchema = {
			marks: { bold: { create: (): { type: string } => ({ type: "bold" }) } },
			text: (text: string, marks?: readonly unknown[]): { text: string; marks: readonly unknown[] } => ({
				text,
				marks: marks ?? [],
			}),
		};
		const plainRemoteSteps = richTextDeltaToProseMirrorSteps(
			createRichTextState(""),
			applyRichTextOperation(createRichTextState(""), buildInsertOp(createRichTextState(""), authorB, 0, 0, "hi"))
		);
		applyRemoteStepsToProseMirrorTransaction(mockPmTr, plainRemoteSteps, mockPmSchema);
		expect(storedEvents).toContainEqual(["replaceWith", 0, 0, { text: "hi", marks: [] }]);
		expect(storedEvents).toContainEqual(["setMeta", PROSEMIRROR_REMOTE_META_KEY, true]);

		// 95 (Pass-26 P1): Displaced `bold('b', expand="both")` admission depends ONLY on immutable remap coordinates (converges identically regardless of whether concurrent `X` arrives before or after mark)!
		const commMk0 = createRichTextState("abc");
		const commMkOff = buildAddMarkOp(commMk0, authorB, 0, 1, 2, "bold", undefined, "both");
		const commMkE1 = compactRichTextEpoch(applyRichTextOperation(commMk0, buildDeleteOp(commMk0, authorA, 0, 0, 2)));
		expect(getRichTextVisibleText(commMkE1)).toBe("c");
		const commMkInsX = buildInsertOp(commMkE1, "c".repeat(64), 0, 0, "X");
		const commMkOrd1 = applyRichTextOperation(applyRichTextOperation(commMkE1, commMkOff), commMkInsX);
		const commMkOrd2 = applyRichTextOperation(applyRichTextOperation(commMkE1, commMkInsX), commMkOff);
		expect(getRichTextVisibleText(commMkOrd1)).toBe("Xc");
		expect(getRichTextVisibleText(commMkOrd2)).toBe("Xc");
		expect(resolveRichTextMarks(commMkOrd1)).toEqual([]);
		expect(resolveRichTextMarks(commMkOrd2)).toEqual([]);

		// 96 (Pass-26 P2): Native ProseMirror `hardBreak` leaf carrying an empty `Fragment` in `.content` maps 1:1 to `\n` (and native `isLeaf: true` non-text nodes fail closed)!
		const nativeLeafPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("abc"),
			docOffset: 1,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		const nativeHardBreak = {
			type: { name: "hardBreak" },
			isLeaf: true,
			content: { size: 0, content: [], forEach: (): undefined => undefined },
			marks: [],
		};
		nativeLeafPm.handleLocalTransaction({
			steps: [
				{
					stepType: "replace",
					from: 2,
					to: 3,
					slice: {
						content: {
							size: 1,
							forEach: (cb): void => {
								cb(nativeHardBreak, 0, 0);
							},
						},
					},
				},
				{ stepType: "replace", from: 3, to: 3, text: "X" },
			],
		});
		expect(getRichTextVisibleText(nativeLeafPm.getState())).toBe("a\nXc");
		const nativeImageLeaf = {
			type: { name: "image" },
			isLeaf: true,
			content: { size: 0, content: [], forEach: (): undefined => undefined },
			marks: [],
		};
		expect(() =>
			nativeLeafPm.handleLocalTransaction({
				steps: [
					{
						stepType: "replace",
						from: 1,
						to: 1,
						slice: {
							content: {
								size: 1,
								forEach: (cb): void => {
									cb(nativeImageLeaf, 0, 0);
								},
							},
						},
					},
				],
			})
		).toThrow(TypeError);

		// 97 (Pass-27 P2): ProseMirror paragraph split (`openStart=1, openEnd=1` or empty block containers) fails closed instead of desyncing coordinates!
		expect(() =>
			nativeLeafPm.handleLocalTransaction({
				steps: [
					{
						stepType: "replace",
						from: 2,
						to: 2,
						slice: {
							openStart: 1,
							openEnd: 1,
							content: [
								{ type: "paragraph", content: [] },
								{ type: "paragraph", content: [] },
							],
						},
					},
				],
			})
		).toThrow(TypeError);

		// 98 (Pass-27 P2): Failed remote dispatch in both TipTap/ProseMirror and CodeMirror 6 leaves binding state untouched so retrying applies the full delta!
		let pmFailOnce = true;
		let pmAppliedCount = 0;
		const retryPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("a"),
			emitOps: () => undefined,
			applyRemoteSteps: () => {
				if (pmFailOnce) {
					pmFailOnce = false;
					throw new Error("transient PM dispatch failure");
				}
				pmAppliedCount += 1;
			},
		});
		const retryTarget = applyRichTextOperation(
			createRichTextState("a"),
			buildInsertOp(createRichTextState("a"), authorB, 0, 1, "b")
		);
		expect(() => retryPm.applyRemoteState(retryTarget)).toThrow("transient PM dispatch failure");
		expect(getRichTextVisibleText(retryPm.getState())).toBe("a");
		expect(retryPm.applyRemoteState(retryTarget).length).toBeGreaterThan(0);
		expect(pmAppliedCount).toBe(1);
		expect(getRichTextVisibleText(retryPm.getState())).toBe("ab");

		let cmFailOnce = true;
		let cmAppliedCount = 0;
		const retryCm = createCodeMirror6Binding({
			author: authorA,
			initialState: createRichTextState("a"),
			emitOps: () => undefined,
			dispatchRemote: () => {
				if (cmFailOnce) {
					cmFailOnce = false;
					throw new Error("transient CM6 dispatch failure");
				}
				cmAppliedCount += 1;
			},
		});
		expect(() => retryCm.applyRemoteState(retryTarget)).toThrow("transient CM6 dispatch failure");
		expect(getRichTextVisibleText(retryCm.getState())).toBe("a");
		expect(retryCm.applyRemoteState(retryTarget).length).toBeGreaterThan(0);
		expect(cmAppliedCount).toBe(1);
		expect(getRichTextVisibleText(retryCm.getState())).toBe("ab");

		// 99 (Pass-28 P1): Stale document-wide removeMark from retired or wiped epoch MUST NOT unformat unrelated replacement text!
		let docWide0 = createRichTextState("old");
		docWide0 = applyRichTextOperation(docWide0, buildAddMarkOp(docWide0, authorA, 0, 0, 3, "bold"));
		// Offline author removes bold from the entire document (`start: "start", end: "end"`).
		const offlineRemoveAllBold = buildRemoveMarkOp(docWide0, authorB, 0, 0, 3, "bold");
		// Online replaces "old" with bold "new" and compacts twice (retiring epoch 0!).
		let onlineDoc = applyRichTextOperation(docWide0, buildDeleteOp(docWide0, authorA, 1, 0, 3));
		onlineDoc = applyRichTextOperation(onlineDoc, buildInsertOp(onlineDoc, authorA, 2, 0, "new"));
		onlineDoc = applyRichTextOperation(onlineDoc, buildAddMarkOp(onlineDoc, authorA, 5, 0, 3, "bold"));
		const onlineEpoch1 = compactRichTextEpoch(onlineDoc);
		const onlineEpoch2 = compactRichTextEpoch(onlineEpoch1);
		// Single-epoch wiped doc AND two-epoch retired doc MUST both reject the stale document-wide removeMark!
		expect(rebaseDisplacedRichTextOp(onlineEpoch1, offlineRemoveAllBold)).toBeNull();
		expect(rebaseDisplacedRichTextOp(onlineEpoch2, offlineRemoveAllBold)).toBeNull();
		const afterEpoch2Replay = applyRichTextOperation(onlineEpoch2, offlineRemoveAllBold);
		expect(getRichTextVisibleText(afterEpoch2Replay)).toBe("new");
		expect(resolveRichTextMarks(afterEpoch2Replay)).toEqual([{ start: 0, end: 3, markType: "bold" }]);
		// Even a legacy/hand-crafted document-wide removeMark WITHOUT `coveredTargets` fails closed after epoch retirement!
		const legacyDocWideRemove = Object.freeze({
			action: "removeMark" as const,
			opId: Object.freeze([99, authorB, 9] as const),
			markType: "bold" as const,
			start: Object.freeze({ side: "start" as const, itemId: null }),
			end: Object.freeze({ side: "end" as const, itemId: null }),
			sourceEpoch: 0,
			fallbackStart: 0,
			fallbackEnd: 3,
		});
		expect(rebaseDisplacedRichTextOp(onlineEpoch2, legacyDocWideRemove)).toBeNull();

		// 100 (Pass-28 P2): Displaced mark on non-base active characters whose endpoints were deleted preserves surviving interior!
		let nonBase0 = createRichTextState("");
		nonBase0 = applyRichTextOperation(nonBase0, buildInsertOp(nonBase0, authorA, 0, 0, "abc"));
		const offlineCodeAbc = buildAddMarkOp(nonBase0, authorB, 0, 0, 3, "code");
		// Online deletes `a` and `c` (leaving only non-base interior `b`), wraps with `X` and `Y`, and compacts!
		let nbOnline = applyRichTextOperation(nonBase0, buildDeleteOp(nonBase0, authorA, 3, 0, 1));
		nbOnline = applyRichTextOperation(nbOnline, buildDeleteOp(nbOnline, authorA, 4, 1, 2));
		nbOnline = applyRichTextOperation(nbOnline, buildInsertOp(nbOnline, authorA, 5, 0, "X"));
		nbOnline = applyRichTextOperation(nbOnline, buildInsertOp(nbOnline, authorA, 6, 2, "Y"));
		const nbCompacted = compactRichTextEpoch(nbOnline);
		expect(getRichTextVisibleText(nbCompacted)).toBe("XbY");
		const nbAfterMark = applyRichTextOperation(nbCompacted, offlineCodeAbc);
		expect(getRichTextVisibleText(nbAfterMark)).toBe("XbY");
		expect(resolveRichTextMarks(nbAfterMark)).toEqual([{ start: 1, end: 2, markType: "code" }]);

		// 101 (Pass-29 P1): Isolated base-gap invariant preserves 100% insertion convergence across epoch compaction (`dPQ` + concurrent `X` after `P` & `Y` before `Q`)!
		const d0 = createRichTextState("d");
		const insP = buildInsertOp(d0, authorA, 0, 1, "P");
		const insQ = buildInsertOp(d0, authorB, 0, 1, "Q");
		const withP = applyRichTextOperation(d0, insP);
		const withQ = applyRichTextOperation(d0, insQ);
		const insXAfterP = buildInsertOp(withP, "author-x", 0, 2, "X");
		const insYBeforeQ = buildInsertOp(withQ, "author-y", 0, 1, "Y");
		const dPQ = compactRichTextEpoch(applyRichTextOperation(withP, insQ));
		expect(getRichTextVisibleText(dPQ)).toBe("dPQ");
		const orderXY = applyRichTextOperation(applyRichTextOperation(dPQ, insXAfterP), insYBeforeQ);
		const orderYX = applyRichTextOperation(applyRichTextOperation(dPQ, insYBeforeQ), insXAfterP);
		const p29Desc = createV3RichTextDescriptor();
		expect(getRichTextVisibleText(orderXY)).toBe(getRichTextVisibleText(orderYX));
		expect(p29Desc.canonicalStateBytes(orderXY)).toEqual(p29Desc.canonicalStateBytes(orderYX));

		// 102 (Pass-29 P1): Displaced mark admission includes active-epoch tombstoned targets so `[mark, del, tail]` and `[del, mark, tail]` converge 100%!
		const baseA0 = createRichTextState("a");
		const p29InsX = buildInsertOp(baseA0, authorA, 0, 1, "X");
		const withP29X = applyRichTextOperation(baseA0, p29InsX);
		const p29BoldX = buildAddMarkOp(withP29X, authorB, 0, 1, 2, "bold");
		const p29DelX = buildDeleteOp(withP29X, "author-c", 0, 1, 2);
		const p29TailZ = buildInsertOp(withP29X, "author-d", 0, 2, "Z");
		const cutA = applyRichTextOperation(compactRichTextEpoch(baseA0), p29InsX);
		let orderMarkFirst = applyRichTextOperation(cutA, p29BoldX);
		orderMarkFirst = applyRichTextOperation(orderMarkFirst, p29DelX);
		orderMarkFirst = applyRichTextOperation(orderMarkFirst, p29TailZ);
		let orderDelFirst = applyRichTextOperation(cutA, p29DelX);
		orderDelFirst = applyRichTextOperation(orderDelFirst, p29BoldX);
		orderDelFirst = applyRichTextOperation(orderDelFirst, p29TailZ);
		expect(getRichTextVisibleText(orderMarkFirst)).toBe(getRichTextVisibleText(orderDelFirst));
		expect(resolveRichTextMarks(orderMarkFirst)).toEqual(resolveRichTextMarks(orderDelFirst));
		expect(p29Desc.canonicalStateBytes(orderMarkFirst)).toEqual(p29Desc.canonicalStateBytes(orderDelFirst));

		// 103 (Pass-29 P2): `applyRemoteStepsToProseMirrorTransaction` reconstructs `hardBreak` nodes for `\n` when schema supports them!
		const hbInserted: unknown[] = [];
		applyRemoteStepsToProseMirrorTransaction(
			{
				storedMarks: null,
				replaceWith: (_from, _to, content) => {
					hbInserted.push(content);
				},
				addMark: () => undefined,
				removeMark: () => undefined,
				setMeta: () => undefined,
			},
			[
				{ stepType: "replace", from: 1, to: 1, text: "a\nb", unmarked: true },
				{ stepType: "replace", from: 4, to: 4, text: "\n", unmarked: true },
			],
			{
				marks: {},
				nodes: {
					hardBreak: {
						create: (_attrs, _content, marks) => ({ type: "hardBreak", marks }),
					},
				},
				text: (t, marks) => ({ type: "text", text: t, marks }),
			}
		);
		expect(hbInserted).toEqual([
			[
				{ type: "text", text: "a", marks: [] },
				{ type: "hardBreak", marks: [] },
				{ type: "text", text: "b", marks: [] },
			],
			{ type: "hardBreak", marks: [] },
		]);

		// 104 (Pass-30 P1): Deleted base endpoint recovers surviving offline active item from `coveredTargets` instead of snapping to deleted base gap!
		const abc0 = createRichTextState("abc");
		const p30InsX = buildInsertOp(abc0, authorB, 0, 1, "X");
		const abcWithX = applyRichTextOperation(abc0, p30InsX);
		const p30CodeAx = buildAddMarkOp(abcWithX, authorB, 1, 0, 2, "code");
		// Online deletes `a` and compacts to `bc`.
		const bcCompacted = compactRichTextEpoch(applyRichTextOperation(abc0, buildDeleteOp(abc0, authorA, 0, 0, 1)));
		expect(getRichTextVisibleText(bcCompacted)).toBe("bc");
		// Replay offline `X` and `code(aX)`: must produce `Xbc` with `code` on `X` (`[0, 1)`)!
		const xbcState = applyRichTextOperation(applyRichTextOperation(bcCompacted, p30InsX), p30CodeAx);
		expect(getRichTextVisibleText(xbcState)).toBe("Xbc");
		expect(resolveRichTextMarks(xbcState)).toEqual([{ start: 0, end: 1, markType: "code" }]);

		// 105 (Pass-30 P2): ProseMirror `ReplaceAroundStep` (e.g. blockquote wrap/lift) fails closed instead of desyncing `docOffset`!
		const raPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("hello"),
			docOffset: 1,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		expect(() =>
			raPm.handleLocalTransaction({
				steps: [{ stepType: "replaceAround", from: 0, to: 7 }],
			})
		).toThrow(TypeError);
		expect(() =>
			raPm.handleLocalTransaction({
				steps: [
					{ from: 0, to: 7, gapFrom: 1, gapTo: 6 } as unknown as { stepType?: string; from?: number; to?: number },
				],
			})
		).toThrow(TypeError);

		// 106 (Pass-31 P1): Document-wide `removeMark` covering a rebased active item narrows to its surviving targets instead of unformatting unrelated online text!
		let p31Base = createRichTextState("old");
		p31Base = applyRichTextOperation(p31Base, buildAddMarkOp(p31Base, authorA, 0, 0, 3, "bold"));
		// Offline peer replaces `old` with `X` and removes bold across its entire document (`start: "start", end: "end"`).
		const p31OffReplace = buildReplaceRangeOp(p31Base, authorB, 0, 0, 3, "X");
		const p31OffWithX = applyRichTextOperation(p31Base, p31OffReplace);
		const p31OffRemoveBold = buildRemoveMarkOp(p31OffWithX, authorB, 1, 0, 1, "bold");
		// Online peer replaces `old` with bold `new` and compacts.
		let p31Online = applyRichTextOperation(p31Base, buildReplaceRangeOp(p31Base, authorA, 1, 0, 3, "new"));
		p31Online = applyRichTextOperation(p31Online, buildAddMarkOp(p31Online, authorA, 4, 0, 3, "bold"));
		const p31Compacted = compactRichTextEpoch(p31Online);
		// Replay offline replacement + bold removal: `new` MUST remain bold while `X` is unbolded!
		const p31Merged = applyRichTextOperation(applyRichTextOperation(p31Compacted, p31OffReplace), p31OffRemoveBold);
		const p31Text = getRichTextVisibleText(p31Merged);
		const newIdx = p31Text.indexOf("new");
		expect(newIdx).toBeGreaterThanOrEqual(0);
		expect(resolveRichTextMarks(p31Merged)).toEqual([{ start: newIdx, end: newIdx + 3, markType: "bold" }]);

		// 107 (Pass-31 P2): `applyRemoteStepsToProseMirrorTransaction` passes `markType` (not attribute-specific Mark) to `tr.removeMark` so untracked TipTap attrs (`target`, `rel`) never block removal!
		const removedMarks: unknown[] = [];
		const linkMarkType = {
			name: "link",
			create: (
				attrs?: Readonly<Record<string, unknown>>
			): { type: string; attrs?: Readonly<Record<string, unknown>> } => ({
				type: "link",
				attrs,
			}),
		};
		applyRemoteStepsToProseMirrorTransaction(
			{
				storedMarks: null,
				addMark: () => undefined,
				removeMark: (from, to, markOrType) => {
					removedMarks.push({ from, to, markOrType });
				},
				setMeta: () => undefined,
			},
			[{ stepType: "removeMark", from: 1, to: 5, mark: { type: "link", attrs: { href: "https://a.test" } } }],
			{
				marks: { link: linkMarkType },
				text: (t, marks) => ({ text: t, marks }),
			}
		);
		expect(removedMarks).toEqual([{ from: 1, to: 5, markOrType: linkMarkType }]);

		// 108 (Pass-32 P2): Legacy displaced doc-wide mark without `coveredTargets` survives an identity epoch cut (`prevBaseRemap === undefined`)!
		const idCut0 = createRichTextState("abc");
		const idCut1 = compactRichTextEpoch(idCut0);
		expect(idCut1.base.prevBaseRemap).toBeUndefined();
		const legacyDocWideBold = Object.freeze({
			action: "addMark" as const,
			opId: Object.freeze([10, authorB, 0] as const),
			markType: "bold" as const,
			start: Object.freeze({ side: "start" as const, itemId: null }),
			end: Object.freeze({ side: "end" as const, itemId: null }),
			expand: "both" as const,
			sourceEpoch: 0,
			fallbackStart: 0,
			fallbackEnd: 3,
		});
		const afterIdCut = applyRichTextOperation(idCut1, legacyDocWideBold);
		expect(resolveRichTextMarks(afterIdCut)).toEqual([{ start: 0, end: 3, markType: "bold", expand: "both" }]);

		// 109 (Pass-32 P2): Standard `prosemirror-schema-basic` mark names (`strong` ↔ `bold`, `em` ↔ `italic`) work bidirectionally!
		const basicPm = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("hello"),
			docOffset: 1,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		basicPm.handleLocalTransaction({
			steps: [
				{ stepType: "addMark", from: 1, to: 3, mark: { type: { name: "strong" } } },
				{ stepType: "addMark", from: 3, to: 6, mark: { type: "em" } },
			],
		});
		expect(resolveRichTextMarks(basicPm.getState())).toEqual([
			{ start: 0, end: 2, markType: "bold" },
			{ start: 2, end: 5, markType: "italic" },
		]);
		const basicRemoteApplied: unknown[] = [];
		const strongMarkType = { create: (): { type: string } => ({ type: "strong" }) };
		const emMarkType = { create: (): { type: string } => ({ type: "em" }) };
		applyRemoteStepsToProseMirrorTransaction(
			{
				storedMarks: null,
				addMark: (f, t, m) => basicRemoteApplied.push(["add", f, t, m]),
				removeMark: (f, t, m) => basicRemoteApplied.push(["rem", f, t, m]),
				setMeta: () => undefined,
			},
			[
				{ stepType: "addMark", from: 1, to: 3, mark: { type: "bold" } },
				{ stepType: "removeMark", from: 3, to: 6, mark: { type: "italic" } },
			],
			{
				marks: { strong: strongMarkType, em: emMarkType },
				text: (t, marks) => ({ text: t, marks }),
			}
		);
		expect(basicRemoteApplied).toEqual([
			["add", 1, 3, { type: "strong" }],
			["rem", 3, 6, emMarkType],
		]);

		// 110 (Pass-32 P2): CodeMirror 6 adapter translates CRLF line endings cleanly so editor offsets & selections stay 100% synced!
		let cmCrlfDoc = "";
		let cmCrlfSel: CodeMirrorSelectionRange = { anchor: 0, head: 0 };
		const cmCrlf = createCodeMirror6Binding({
			author: authorA,
			initialState: createRichTextState(""),
			emitOps: () => undefined,
			getSelection: () => cmCrlfSel,
			dispatchRemote: (changes, mappedSel) => {
				for (const ch of changes) {
					cmCrlfDoc = cmCrlfDoc.slice(0, ch.from) + ch.insert + cmCrlfDoc.slice(ch.to);
				}
				if (mappedSel !== undefined) cmCrlfSel = mappedSel;
			},
		});
		// Remote peer inserts "a\r\nb" (4 raw UTF-16 chars, 3 CM6 normalized positions: "a\nb").
		const remoteCrlfState = applyRichTextOperation(
			createRichTextState(""),
			buildInsertOp(createRichTextState(""), authorB, 0, 0, "a\r\nb")
		);
		const crlfChanges = cmCrlf.applyRemoteState(remoteCrlfState);
		expect(crlfChanges).toEqual([{ from: 0, to: 0, insert: "a\nb" }]);
		expect(cmCrlfDoc).toBe("a\nb");
		// Local CM6 edit appends "!" at CM6 offset 3 (which maps to raw CRDT offset 4, after "b"!).
		cmCrlf.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(3, 3, 3, 4, "!") },
		});
		cmCrlfDoc = "a\nb!";
		expect(getRichTextVisibleText(cmCrlf.getState())).toBe("a\r\nb!");
		// Local CM6 delete of the newline [1, 2) removes BOTH \r and \n in the CRDT!
		cmCrlf.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(1, 2, 1, 1, "") },
		});
		cmCrlfDoc = "ab!";
		expect(getRichTextVisibleText(cmCrlf.getState())).toBe("ab!");

		// 111 (Pass-33 P2): Deleting `x` in `a\rx\nb` via CM6 preserves TWO distinct line breaks (`a\n\nb`) instead of collapsing into `\r\n`!
		const cmSplitLb = createCodeMirror6Binding({
			author: authorA,
			initialState: createRichTextState("a\rx\nb"),
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		cmSplitLb.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(2, 3, 2, 2, "") },
		});
		expect(getRichTextVisibleText(cmSplitLb.getState())).toBe("a\n\nb");

		// 112 (Pass-33 P2): Surrogate-pair edits (`😀` -> `😁`) align to code-point boundaries in BOTH remote CM6 diffs AND programmatic local low-surrogate changes!
		const cmEmoji = createCodeMirror6Binding({
			author: authorA,
			initialState: createRichTextState("😀"),
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		const emojiRemoteChanges = cmEmoji.applyRemoteState(createRichTextState("😁"));
		expect(emojiRemoteChanges).toEqual([{ from: 0, to: 2, insert: "😁" }]);
		const cmEmojiLocal = createCodeMirror6Binding({
			author: authorA,
			initialState: createRichTextState("😀"),
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		cmEmojiLocal.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(1, 2, 1, 2, "\ude01") },
		});
		expect(getRichTextVisibleText(cmEmojiLocal.getState())).toBe("😁");

		// 113 (Pass-34 P2): Preserves marks on a standalone `\r` when CM6 rewrites `\rx` -> `\n` to avoid collapsing `\r\n`!
		let boldCrState = createRichTextState("a\rx\nb");
		boldCrState = applyRichTextOperation(boldCrState, buildAddMarkOp(boldCrState, authorB, 0, 1, 2, "bold"));
		const cmBoldCr = createCodeMirror6Binding({
			author: authorA,
			initialState: boldCrState,
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		cmBoldCr.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(2, 3, 2, 2, "") },
		});
		expect(getRichTextVisibleText(cmBoldCr.getState())).toBe("a\n\nb");
		expect(resolveRichTextMarks(cmBoldCr.getState())).toEqual([{ start: 1, end: 2, markType: "bold" }]);

		// 114 (Pass-34 P2): ProseMirror adapter aligns surrogate-pair replacements (`😀` -> `😁`) in BOTH remote diffs AND programmatic local low-surrogate steps!
		const pmEmojiRemote = richTextDeltaToProseMirrorSteps(createRichTextState("😀"), createRichTextState("😁"), {
			docOffset: 1,
		});
		expect(pmEmojiRemote).toEqual([{ stepType: "replace", from: 1, to: 3, text: "😁", unmarked: true }]);
		const pmEmojiLocal = createTipTapProseMirrorBinding({
			author: authorA,
			initialState: createRichTextState("😀"),
			docOffset: 1,
			emitOps: () => undefined,
			applyRemoteSteps: () => undefined,
		});
		pmEmojiLocal.handleLocalTransaction({
			steps: [{ stepType: "replace", from: 2, to: 3, text: "\ude01" }],
		});
		expect(getRichTextVisibleText(pmEmojiLocal.getState())).toBe("😁");

		// 115 (Pass-35 P2): Consecutive `\r\r` + `\n` insert at offset 2 via CM6 normalizes the entire CR run to `\n\n\n` (3 line breaks!) while preserving per-char marks!
		let dblCrState = createRichTextState("\r\r");
		dblCrState = applyRichTextOperation(dblCrState, buildAddMarkOp(dblCrState, authorB, 0, 0, 1, "bold"));
		dblCrState = applyRichTextOperation(dblCrState, buildAddMarkOp(dblCrState, authorB, 1, 1, 2, "italic"));
		const cmDblCr = createCodeMirror6Binding({
			author: authorA,
			initialState: dblCrState,
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		cmDblCr.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(2, 2, 2, 3, "\n") },
		});
		expect(getRichTextVisibleText(cmDblCr.getState())).toBe("\n\n\n");
		expect(resolveRichTextMarks(cmDblCr.getState())).toEqual([
			{ start: 0, end: 1, markType: "bold" },
			{ start: 1, end: 2, markType: "italic" },
		]);

		// 116 (Pass-36 P1): Displaced `bold(X, expand="both")` inserted between `a` and `b` survives identity epoch cut even though both base anchors map to offset 1!
		const p36Ab = createRichTextState("ab");
		const p36InsX = buildInsertOp(p36Ab, authorB, 0, 1, "X");
		const p36WithX = applyRichTextOperation(p36Ab, p36InsX);
		const p36BoldX = buildAddMarkOp(p36WithX, authorB, 1, 1, 2, "bold", undefined, "both");
		const p36AbCut = compactRichTextEpoch(p36Ab);
		const p36Merged = applyRichTextOperation(applyRichTextOperation(p36AbCut, p36InsX), p36BoldX);
		expect(getRichTextVisibleText(p36Merged)).toBe("aXb");
		expect(resolveRichTextMarks(p36Merged)).toEqual([{ start: 1, end: 2, markType: "bold", expand: "both" }]);

		// 117 (Pass-36 P2): Displaced end-boundary `removeMark` preserves boundary suppression for dependent offline insertions when no compacted base sits after it!
		const p36A = createRichTextState("a");
		const p36OffX = buildInsertOp(p36A, authorB, 0, 1, "X");
		let p36Off = applyRichTextOperation(p36A, p36OffX);
		const p36OffBold = buildAddMarkOp(p36Off, authorB, 1, 1, 2, "bold");
		p36Off = applyRichTextOperation(p36Off, p36OffBold);
		const p36OffUnbold = buildRemoveMarkOp(p36Off, authorB, 2, 1, 2, "bold");
		p36Off = applyRichTextOperation(p36Off, p36OffUnbold);
		const p36OffY = buildInsertOp(p36Off, authorB, 3, 2, "Y");
		p36Off = applyRichTextOperation(p36Off, p36OffY);
		expect(resolveRichTextMarks(p36Off)).toEqual([]);
		let p36Replayed = compactRichTextEpoch(p36A);
		p36Replayed = applyRichTextOperation(p36Replayed, p36OffX);
		p36Replayed = applyRichTextOperation(p36Replayed, p36OffBold);
		p36Replayed = applyRichTextOperation(p36Replayed, p36OffUnbold);
		p36Replayed = applyRichTextOperation(p36Replayed, p36OffY);
		expect(getRichTextVisibleText(p36Replayed)).toBe("aXY");
		expect(resolveRichTextMarks(p36Replayed)).toEqual([]);

		// 118 (Pass-36 P2): Rewriting `\r` -> `\n` in CM6 when ONLY preceding `a` is bold (`a\rx\nb` delete `x`) does NOT leak bold onto the rewritten newline!
		let p36BoldA = createRichTextState("a\rx\nb");
		p36BoldA = applyRichTextOperation(p36BoldA, buildAddMarkOp(p36BoldA, authorB, 0, 0, 1, "bold"));
		const cmBoldA = createCodeMirror6Binding({
			author: authorA,
			initialState: p36BoldA,
			emitOps: () => undefined,
			dispatchRemote: () => undefined,
		});
		cmBoldA.handleLocalUpdate({
			changes: { iterChanges: (fn) => fn(2, 3, 2, 2, "") },
		});
		expect(getRichTextVisibleText(cmBoldA.getState())).toBe("a\n\nb");
		expect(resolveRichTextMarks(cmBoldA.getState())).toEqual([{ start: 0, end: 1, markType: "bold" }]);

		// 119 (Pass-37 P2): Preserves Peritext `expand="after"` policy when rebasing a deleted end anchor onto a surviving active item!
		const p37Ab = createRichTextState("ab");
		const p37InsX = buildInsertOp(p37Ab, authorB, 0, 1, "X");
		let p37Off = applyRichTextOperation(p37Ab, p37InsX);
		const p37BoldX = buildAddMarkOp(p37Off, authorB, 1, 1, 2, "bold");
		p37Off = applyRichTextOperation(p37Off, p37BoldX);
		const p37InsY = buildInsertOp(p37Off, authorB, 2, 2, "Y");
		// Online deletes `b` and compacts to `a`.
		const p37OnlineCut = compactRichTextEpoch(applyRichTextOperation(p37Ab, buildDeleteOp(p37Ab, authorA, 0, 1, 2)));
		expect(getRichTextVisibleText(p37OnlineCut)).toBe("a");
		let p37Replayed = applyRichTextOperation(p37OnlineCut, p37InsX);
		p37Replayed = applyRichTextOperation(p37Replayed, p37BoldX);
		p37Replayed = applyRichTextOperation(p37Replayed, p37InsY);
		expect(getRichTextVisibleText(p37Replayed)).toBe("aXY");
		expect(resolveRichTextMarks(p37Replayed)).toEqual([{ start: 1, end: 3, markType: "bold" }]);

		// 120 (Pass-37 P2): Parameterized mark additions (`link`, `comment`) require non-empty `href`/`commentId`, while attribute-free `removeMark` remains valid!
		const p37Hello = createRichTextState("hello");
		expect(() => buildAddMarkOp(p37Hello, authorA, 0, 0, 5, "link")).toThrow(TypeError);
		expect(() => buildAddMarkOp(p37Hello, authorA, 0, 0, 5, "comment")).toThrow(TypeError);
		expect(() => buildRemoveMarkOp(p37Hello, authorA, 0, 0, 5, "link")).not.toThrow();
		expect(() => buildRemoveMarkOp(p37Hello, authorA, 0, 0, 5, "comment")).not.toThrow();

		// 121 (Pass-37 P2): Same-epoch rollback in CodeMirror 6 falls back to text-change mapping when speculative cursor anchor is missing (`heXllo` -> `hello`, caret 3 -> 2)!
		const p37AuthHello = createRichTextState("hello");
		let p37CmSel: CodeMirrorSelectionRange = { anchor: 3, head: 3 };
		const p37Speculative = applyRichTextOperation(p37AuthHello, buildInsertOp(p37AuthHello, authorA, 0, 2, "X"));
		const p37Cm = createCodeMirror6Binding({
			author: authorA,
			initialState: p37Speculative,
			emitOps: () => undefined,
			getSelection: () => p37CmSel,
			dispatchRemote: (_changes, mappedSel) => {
				if (mappedSel !== undefined) p37CmSel = mappedSel;
			},
		});
		p37Cm.applyRemoteState(p37AuthHello);
		expect(p37CmSel).toEqual({ anchor: 2, head: 2 });

		// 122 (Pass-38 P1): End-boundary `removeMark` after deleting suffix `b` preserves suppression for offline insertion `X` across compaction (`ab` -> bold -> del `b` -> removeBold `a` -> insert `X` => unformatted `aX`)!
		const p38Ab = createRichTextState("ab");
		const p38BoldAb = buildAddMarkOp(p38Ab, authorB, 0, 0, 2, "bold");
		let p38Off = applyRichTextOperation(p38Ab, p38BoldAb);
		const p38DelB = buildDeleteOp(p38Off, authorB, 1, 1, 2);
		p38Off = applyRichTextOperation(p38Off, p38DelB);
		const p38RemA = buildRemoveMarkOp(p38Off, authorB, 2, 0, 1, "bold");
		p38Off = applyRichTextOperation(p38Off, p38RemA);
		const p38InsX = buildInsertOp(p38Off, authorB, 3, 1, "X");
		p38Off = applyRichTextOperation(p38Off, p38InsX);
		expect(getRichTextVisibleText(p38Off)).toBe("aX");
		expect(resolveRichTextMarks(p38Off)).toEqual([]);
		let p38Replayed = compactRichTextEpoch(p38Ab);
		p38Replayed = applyRichTextOperation(p38Replayed, p38BoldAb);
		p38Replayed = applyRichTextOperation(p38Replayed, p38DelB);
		p38Replayed = applyRichTextOperation(p38Replayed, p38RemA);
		p38Replayed = applyRichTextOperation(p38Replayed, p38InsX);
		expect(getRichTextVisibleText(p38Replayed)).toBe("aX");
		expect(resolveRichTextMarks(p38Replayed)).toEqual([]);

		// 123 (Pass-39 P1): Document-start `removeMark` after deleting prefix `a` preserves start-boundary suppression across compaction (`ab` -> bold both -> del `a` -> removeBold `b` -> insert `X` at 0 => unformatted `Xb`)!
		const p39Ab = createRichTextState("ab");
		const p39BoldBoth = buildAddMarkOp(p39Ab, authorB, 0, 0, 2, "bold", undefined, "both");
		let p39Off = applyRichTextOperation(p39Ab, p39BoldBoth);
		const p39DelA = buildDeleteOp(p39Off, authorB, 1, 0, 1);
		p39Off = applyRichTextOperation(p39Off, p39DelA);
		const p39RemB = buildRemoveMarkOp(p39Off, authorB, 2, 0, 1, "bold");
		p39Off = applyRichTextOperation(p39Off, p39RemB);
		const p39InsX = buildInsertOp(p39Off, authorB, 3, 0, "X");
		p39Off = applyRichTextOperation(p39Off, p39InsX);
		expect(getRichTextVisibleText(p39Off)).toBe("Xb");
		expect(resolveRichTextMarks(p39Off)).toEqual([]);
		let p39Replayed = compactRichTextEpoch(p39Ab);
		p39Replayed = applyRichTextOperation(p39Replayed, p39BoldBoth);
		p39Replayed = applyRichTextOperation(p39Replayed, p39DelA);
		p39Replayed = applyRichTextOperation(p39Replayed, p39RemB);
		p39Replayed = applyRichTextOperation(p39Replayed, p39InsX);
		expect(getRichTextVisibleText(p39Replayed)).toBe("Xb");
		expect(resolveRichTextMarks(p39Replayed)).toEqual([]);

		// 124 (Pass-39 P2): `resolveRelativeCursor` uses clamped fallback offset when a same-epoch anchor item has not yet arrived (`heXllo` caret 3 resolved on `hello` => 3, not 5)!
		const p39Hello = createRichTextState("hello");
		const p39HeXllo = applyRichTextOperation(p39Hello, buildInsertOp(p39Hello, authorA, 0, 2, "X"));
		const p39Rel = captureRelativeCursor(p39HeXllo, 3, 3);
		expect(resolveRelativeCursor(p39Hello, p39Rel)).toEqual({ anchor: 3, head: 3 });

		// 125 (Pass-40 P2): Deleting an active-epoch prefix `X` (or suffix `Z`) before `removeMark` preserves start/end boundary suppression across compaction (`Xb` -> del `X` -> removeBold `b` -> insert `Y` at 0 => unformatted `Yb`, and symmetric `bZ` => `bY`)!
		let p40Xb = createRichTextState("b");
		p40Xb = applyRichTextOperation(p40Xb, buildInsertOp(p40Xb, authorA, 0, 0, "X"));
		p40Xb = applyRichTextOperation(p40Xb, buildAddMarkOp(p40Xb, authorA, 1, 0, 2, "bold", undefined, "both"));
		const p40DelX = buildDeleteOp(p40Xb, authorB, 0, 0, 1);
		let p40Off = applyRichTextOperation(p40Xb, p40DelX);
		const p40RemB = buildRemoveMarkOp(p40Off, authorB, 1, 0, 1, "bold");
		p40Off = applyRichTextOperation(p40Off, p40RemB);
		const p40InsY = buildInsertOp(p40Off, authorB, 2, 0, "Y");
		p40Off = applyRichTextOperation(p40Off, p40InsY);
		expect(getRichTextVisibleText(p40Off)).toBe("Yb");
		expect(resolveRichTextMarks(p40Off)).toEqual([]);
		let p40Replayed = compactRichTextEpoch(p40Xb);
		p40Replayed = applyRichTextOperation(p40Replayed, p40DelX);
		p40Replayed = applyRichTextOperation(p40Replayed, p40RemB);
		p40Replayed = applyRichTextOperation(p40Replayed, p40InsY);
		expect(getRichTextVisibleText(p40Replayed)).toBe("Yb");
		expect(resolveRichTextMarks(p40Replayed)).toEqual([]);

		// Symmetric end-boundary active suffix case (`bZ` -> del `Z` -> removeBold `b` -> insert `Y` at end => unformatted `bY`).
		let p40bZ = createRichTextState("b");
		p40bZ = applyRichTextOperation(p40bZ, buildInsertOp(p40bZ, authorA, 0, 1, "Z"));
		p40bZ = applyRichTextOperation(p40bZ, buildAddMarkOp(p40bZ, authorA, 1, 0, 2, "bold", undefined, "both"));
		const p40DelZ = buildDeleteOp(p40bZ, authorB, 0, 1, 2);
		let p40EndOff = applyRichTextOperation(p40bZ, p40DelZ);
		const p40RemEndB = buildRemoveMarkOp(p40EndOff, authorB, 1, 0, 1, "bold");
		p40EndOff = applyRichTextOperation(p40EndOff, p40RemEndB);
		const p40InsEndY = buildInsertOp(p40EndOff, authorB, 2, 1, "Y");
		p40EndOff = applyRichTextOperation(p40EndOff, p40InsEndY);
		expect(getRichTextVisibleText(p40EndOff)).toBe("bY");
		expect(resolveRichTextMarks(p40EndOff)).toEqual([]);
		let p40EndReplayed = compactRichTextEpoch(p40bZ);
		p40EndReplayed = applyRichTextOperation(p40EndReplayed, p40DelZ);
		p40EndReplayed = applyRichTextOperation(p40EndReplayed, p40RemEndB);
		p40EndReplayed = applyRichTextOperation(p40EndReplayed, p40InsEndY);
		expect(getRichTextVisibleText(p40EndReplayed)).toBe("bY");
		expect(resolveRichTextMarks(p40EndReplayed)).toEqual([]);

		// 126 (Pass-41 P1): `projectAcceptedOperations` binds CRDT `opId` and `itemId` authors to the authenticated Ed25519 `row.author` (including displaced `\u001fe<epoch>` namespace)!
		const p41Desc = createV3RichTextDescriptor();
		const spoofedInsert = buildInsertOp(p41Desc.initialState, authorB, 0, 0, "spoof");
		expect(() =>
			p41Desc.projectAcceptedOperations({
				epoch: 0,
				operations: [
					{
						vertexDigest: "a".repeat(64),
						author: authorA,
						epoch: 0,
						operationIndex: 0,
						operation: spoofedInsert,
					},
				],
			})
		).toThrow(TypeError);
		const legitInsert = buildInsertOp(p41Desc.initialState, authorA, 0, 0, "ok");
		const rebasedLegit = requireDefined(
			rebaseDisplacedRichTextOp(compactRichTextEpoch(p41Desc.initialState), legitInsert),
			"rebasedLegit"
		);
		expect(() =>
			p41Desc.projectAcceptedOperations({
				epoch: 1,
				base: { epoch: 0, state: p41Desc.initialState },
				operations: [
					{
						vertexDigest: "b".repeat(64),
						author: authorA,
						epoch: 1,
						operationIndex: 0,
						operation: rebasedLegit,
					},
				],
			})
		).not.toThrow();

		// 127 (Pass-41 P2): Zero-width range inside a UTF-16 surrogate pair (`[1, 1)` on `"😀"`) stays collapsed across `buildReplaceRangeOp`, `buildDeleteOp`, and `buildAddMarkOp`!
		const p41Emoji = createRichTextState("😀");
		const p41Repl = buildReplaceRangeOp(p41Emoji, authorA, 0, 1, 1, "X");
		expect(p41Repl.deleteTargets).toEqual([]);
		expect(getRichTextVisibleText(applyRichTextOperation(p41Emoji, p41Repl))).toBe("X😀");
		const p41Del = buildDeleteOp(p41Emoji, authorA, 1, 1, 1);
		expect(p41Del.targets).toEqual([]);
		const p41Mk = buildAddMarkOp(p41Emoji, authorA, 2, 1, 1, "bold");
		expect(resolveRichTextMarks(applyRichTextOperation(p41Emoji, p41Mk))).toEqual([]);
	}, 30_000);

	// Hosted V8 coverage can take over a minute for all 50,000 operations.
	it("50,000-op randomized differential fuzz: compact wire + incremental cursor cache matches verbose + cold uncached fold bit-for-bit across 8 writers, all 7 marks, 10 epoch cuts, and displaced rebases", async () => {
		const desc = createV3RichTextDescriptor("Seed text for 50k rich-text differential fuzz. ");
		const writers = Array.from({ length: 8 }, (_, i) => (i + 1).toString(16).repeat(64));
		const seqs = new Int32Array(8);
		let seed = 0x50cafe14;
		const nextRand = (): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed;
		};
		const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 .,!?";

		// Replica 1: compact wire tuple + incremental YATA cursor-cached fold.
		let sCompactCached: RichTextState = desc.initialState;
		// Replica 2: verbose v1 ops + cold uncached fold (breaks WeakMap cache identity on verified checkpoints + full window!).
		let sVerboseCold: RichTextState = desc.initialState;
		// Replica 3: descriptor `continueAcceptedOperations` receiving mixed compact tuples & compact action envelopes.
		let sDescriptorMixed: RichTextState = desc.initialState;
		let descRetries = new Map<string, Uint8Array>();

		const assertBytesEqual = (a: Uint8Array, b: Uint8Array): void => {
			expect(a.byteLength).toBe(b.byteLength);
			for (let k = 0; k < a.byteLength; k += 1) {
				if (a[k] !== b[k]) {
					throw new Error(`canonical byte mismatch at offset ${k}: ${a[k]} !== ${b[k]}`);
				}
			}
		};

		const displacedQueue: Array<{ author: string; op: RichTextEditOperation }> = [];
		const TOTAL_OPS = 50_000;
		const EPOCHS = 10;
		const OPS_PER_EPOCH = TOTAL_OPS / EPOCHS;
		let appliedCount = 0;
		let displacedApplied = 0;

		for (let ep = 0; ep < EPOCHS; ep += 1) {
			// Keep Vitest's worker channel responsive without interrupting an epoch's edit sequence.
			await setImmediate();
			for (let i = 0; i < OPS_PER_EPOCH; i += 1) {
				const globalIdx = ep * OPS_PER_EPOCH + i;
				const wIdx = nextRand() & 7;
				const author = requireDefined(writers[wIdx], "writer");
				const curSeq = requireDefined(seqs[wIdx], "seqs[wIdx]");
				const visLen = getRichTextVisibleLength(sCompactCached);
				const roll = nextRand() % 100;

				let op: RichTextEditOperation;
				if (roll < 55 || visLen < 24) {
					// Mix sequential typing (end), mid-doc typing, and random offset inserts.
					const posRoll = nextRand() % 10;
					const pos = posRoll < 4 ? visLen : posRoll < 7 ? Math.floor(visLen / 2) : nextRand() % (visLen + 1);
					const chLen = 1 + (nextRand() % 3);
					let txt = "";
					for (let c = 0; c < chLen; c += 1) txt += alphabet.charAt(nextRand() % alphabet.length);
					op = buildInsertOp(sCompactCached, author, curSeq, pos, txt);
					seqs[wIdx] = curSeq + txt.length;
				} else if (roll < 82) {
					const delLen = 1 + (nextRand() % 3);
					const start = nextRand() % Math.max(1, visLen - delLen);
					op = buildDeleteOp(sCompactCached, author, curSeq, start, start + delLen);
					seqs[wIdx] = curSeq + 1;
				} else if (roll < 90) {
					const delLen = 1 + (nextRand() % 2);
					const start = nextRand() % Math.max(1, visLen - delLen);
					const txt = alphabet.charAt(nextRand() % alphabet.length);
					op = buildReplaceRangeOp(sCompactCached, author, curSeq, start, start + delLen, txt);
					seqs[wIdx] = curSeq + txt.length;
				} else if (roll < 97) {
					const start = nextRand() % Math.max(1, visLen - 8);
					const end = start + 1 + (nextRand() % Math.min(8, visLen - start));
					const markType = requireDefined(RICHTEXT_MARK_TYPES[nextRand() % RICHTEXT_MARK_TYPES.length], "markType");
					const attrs =
						markType === "link"
							? { href: `https://drp.tech/${globalIdx % 17}` }
							: markType === "comment"
								? { commentId: `c-${globalIdx % 23}` }
								: undefined;
					op = buildAddMarkOp(sCompactCached, author, curSeq, start, end, markType, attrs);
					seqs[wIdx] = curSeq + 1;
				} else {
					const start = nextRand() % Math.max(1, visLen - 8);
					const end = start + 1 + (nextRand() % Math.min(8, visLen - start));
					const markType = requireDefined(RICHTEXT_MARK_TYPES[nextRand() % RICHTEXT_MARK_TYPES.length], "markType");
					const attrs =
						markType === "link" && nextRand() % 2 === 0 ? { href: `https://drp.tech/${globalIdx % 17}` } : undefined;
					op = buildRemoveMarkOp(sCompactCached, author, curSeq, start, end, markType, attrs);
					seqs[wIdx] = curSeq + 1;
				}

				// Capture 3 displaced offline edits near the end of each epoch to replay after epoch compaction!
				if (ep < EPOCHS - 1 && i >= OPS_PER_EPOCH - 3) {
					displacedQueue.push({ author, op });
					continue;
				}

				// Encode to compact wire tuple, canonical wire round-trip, and decode bound to `author`.
				const compactTuple = encodeCompactRichTextOp(op, author);
				const wireBytes = encodeCanonical(compactTuple);
				const decodedCompact = decodeCompactRichTextOp(decodeCanonical(wireBytes), author);
				if (
					decodedCompact.action !== op.action ||
					decodedCompact.opId[0] !== op.opId[0] ||
					decodedCompact.opId[1] !== author
				) {
					throw new Error(`compact decode mismatch at op ${globalIdx}`);
				}
				if (globalIdx < 200 || globalIdx % 250 === 0) {
					expect(decodedCompact).toEqual(op);
				}

				// Apply on Replica 1 (compact + incremental cursor cache).
				sCompactCached = applyRichTextOperation(sCompactCached, decodedCompact);

				// Apply on Replica 2 (verbose v1 + cold uncached fold: break WeakMap cache on first 500 ops & every 50th op!).
				const coldInput: RichTextState =
					globalIdx < 500 || globalIdx % 50 === 0 ? Object.freeze({ ...sVerboseCold }) : sVerboseCold;
				sVerboseCold = applyRichTextOperation(coldInput, op);

				// Apply on Replica 3 (descriptor `continueAcceptedOperations` with mixed tuple + action envelope).
				const wireOp = globalIdx % 2 === 0 ? compactTuple : encodeCompactRichTextActionOp(op, author);
				sDescriptorMixed = desc.continueAcceptedOperations({
					epoch: ep,
					state: sDescriptorMixed,
					retries: descRetries,
					operations: [
						{
							vertexDigest: globalIdx.toString(16).padStart(64, "0"),
							author,
							epoch: ep,
							operationIndex: 0,
							operation: wireOp,
						},
					],
				});
				appliedCount += 1;
			}

			// Verify bit-for-bit convergence before hard epoch compaction!
			expect(getRichTextVisibleText(sCompactCached)).toBe(getRichTextVisibleText(sVerboseCold));
			const preCompactColdBytes = desc.canonicalStateBytes(sVerboseCold);
			assertBytesEqual(desc.canonicalStateBytes(sCompactCached), preCompactColdBytes);
			assertBytesEqual(desc.canonicalStateBytes(sDescriptorMixed), preCompactColdBytes);

			// Hard epoch compaction: strictly 0 tombstones!
			sCompactCached = desc.compactEpoch(sCompactCached);
			sVerboseCold = compactRichTextEpoch(Object.freeze({ ...sVerboseCold }));
			sDescriptorMixed = desc.compactEpoch(sDescriptorMixed);
			descRetries = new Map<string, Uint8Array>();

			expect(getRichTextTombstoneCount(sCompactCached)).toBe(0);
			expect(sCompactCached.runs).toHaveLength(0);
			expect(sCompactCached.markOps).toHaveLength(0);
			const postCompactColdBytes = desc.canonicalStateBytes(sVerboseCold);
			assertBytesEqual(desc.canonicalStateBytes(sCompactCached), postCompactColdBytes);
			assertBytesEqual(desc.canonicalStateBytes(sDescriptorMixed), postCompactColdBytes);

			// Replay displaced offline edits from prior epoch onto new compacted epoch (both verbose & compact)!
			while (displacedQueue.length > 0) {
				const item = requireDefined(displacedQueue.shift(), "displacedQueue item");
				const compactDisp = encodeCompactRichTextOp(item.op, item.author);
				const decodedDisp = decodeCompactRichTextOp(decodeCanonical(encodeCanonical(compactDisp)), item.author);
				sCompactCached = applyRichTextOperation(sCompactCached, decodedDisp);
				sVerboseCold = applyRichTextOperation(Object.freeze({ ...sVerboseCold }), item.op);
				sDescriptorMixed = desc.continueAcceptedOperations({
					epoch: ep + 1,
					state: sDescriptorMixed,
					retries: descRetries,
					operations: [
						{
							vertexDigest: (1_000_000 + displacedApplied).toString(16).padStart(64, "0"),
							author: item.author,
							epoch: ep + 1,
							operationIndex: 0,
							operation: compactDisp,
						},
					],
				});
				displacedApplied += 1;
			}
			const postDispColdBytes = desc.canonicalStateBytes(sVerboseCold);
			assertBytesEqual(desc.canonicalStateBytes(sCompactCached), postDispColdBytes);
			assertBytesEqual(desc.canonicalStateBytes(sDescriptorMixed), postDispColdBytes);
		}

		expect(appliedCount + displacedApplied).toBe(TOTAL_OPS);
		expect(displacedApplied).toBe((EPOCHS - 1) * 3);
		expect(sCompactCached.epoch).toBe(EPOCHS);
		expect(getRichTextTombstoneCount(sCompactCached)).toBe(0);
		const finalColdBytes = desc.canonicalStateBytes(sVerboseCold);
		assertBytesEqual(desc.canonicalStateBytes(sCompactCached), finalColdBytes);
		assertBytesEqual(desc.canonicalStateBytes(sDescriptorMixed), finalColdBytes);
	}, 120_000);
});
