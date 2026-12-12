import type { DurableLiveJournalStore, LiveJournalScope } from "@ts-drp/live-journal";

import { encodeJournalRetirementControl } from "../../../packages/live-journal/src/index.js";
import { anchorMaterial } from "../journal-anchor-read/material.js";
import { fenceAndDrain, OLD, PROTECTED } from "../journal-drain-ack-owed/scenario.js";
import { requiredValue } from "../required-value.js";

// One driver for both native journals: a mutation's writer commits (or refuses), then, before its post-write
// readback runs, a fence through epoch 2 commits and OLD's entries are drained (the import's gap also appends
// to the imported scope first, so that its drained header carries a next sequence above zero). Each adapter
// supplies the gap hook: IndexedDB holds the writer transaction's terminal event (the adapter awaits between
// writer and readback in one page), SQLite holds the writer's COMMIT/ROLLBACK return while another connection
// runs the gap (the adapter is synchronous in-process; only another connection can land there).

export const HIST = anchorMaterial(2);
export const CURRENT = anchorMaterial(3);
export const FENCED = Object.freeze({ kind: "retirement-fenced", ok: false });
export const digest = (ordinal: number): string => ordinal.toString(16).padStart(2, "0").repeat(32);

export type Outcome = Readonly<{ ok: boolean; kind?: string }>;
type NativeImage = Readonly<{ imageDigest: string; controlBytes: Uint8Array | null }>;
type Store = DurableLiveJournalStore & {
	appendAcceptedLocalBatch?(
		input: Readonly<{
			scope: LiveJournalScope;
			rows: readonly Readonly<{ author: string; authorSequence: number; vertexDigest: string }>[];
			expectedNativeImage: NativeImage;
		}>
	): Promise<Outcome>;
};
export type GapKind = "old" | "import";

function append(
	store: Store,
	scope: LiveJournalScope,
	authorSequence: number,
	vertex = digest(authorSequence + 1)
): Promise<Outcome> {
	return store.appendAccepted({
		scope,
		sourceKind: "local-issued",
		author: "creator",
		authorSequence,
		vertexDigest: vertex,
	}) as Promise<Outcome>;
}
async function nativeImage(store: Store): Promise<NativeImage> {
	const read = await requiredValue(store.readRetirementImage).call(store, { objectId: OLD.scope.objectId });
	if (!read.ok) throw new Error(`image refused: ${read.kind}`);
	return {
		imageDigest: read.value.image.imageDigest,
		controlBytes: read.value.control === null ? null : encodeJournalRetirementControl(read.value.control),
	};
}

/**
 * OLD (epoch 0) with two entries, PROTECTED (1) with one, CURRENT (3) open with one. Epoch 2 is free for the import.
 * @param store - A fresh store.
 */
export async function seed(store: Store): Promise<void> {
	const ok = (result: Outcome, step: string): void => {
		if (!result.ok) throw new Error(`${step} refused: ${String(result.kind)}`);
	};
	ok((await store.installGenesis(OLD.install)) as Outcome, "genesis");
	for (const material of [PROTECTED, CURRENT])
		ok((await store.installEpochAnchor(material.install)) as Outcome, "anchor");
	ok(await append(store, OLD.scope, 0), "append");
	ok(await append(store, OLD.scope, 1), "append");
	ok(await append(store, PROTECTED.scope, 2), "append");
	ok(await append(store, CURRENT.scope, 3), "append");
}

/**
 * What lands in the gap: a fence through epoch 2 protecting PROTECTED, and the drain of OLD (and of the
 * imported scope, after one entry is appended to it).
 * @param store - The store (or another connection to the same journal).
 * @param kind - Which gap.
 */
export async function gap(store: Store, kind: GapKind): Promise<void> {
	if (kind === "import") {
		const appended = await append(store, HIST.scope, 20);
		if (!appended.ok) throw new Error(`gap append refused: ${String(appended.kind)}`);
	}
	await fenceAndDrain(store, {
		throughEpoch: 2,
		protectedScopes: [PROTECTED.scope],
		drained: kind === "import" ? [OLD.scope, HIST.scope] : [OLD.scope],
	});
}

/** Each case: its gap, and a builder (run before the gap is armed) for the mutation itself. */
export const CASES: readonly (readonly [string, GapKind, (store: Store) => Promise<() => Promise<Outcome>>])[] = [
	[
		"install (idempotent, over entries)",
		"old",
		(store): Promise<() => Promise<Outcome>> =>
			Promise.resolve((): Promise<Outcome> => store.installGenesis(OLD.install) as Promise<Outcome>),
	],
	[
		"install refused (genesis conflict)",
		"old",
		(store): Promise<() => Promise<Outcome>> =>
			Promise.resolve(
				(): Promise<Outcome> =>
					store.installGenesis({
						...OLD.install,
						detachedAnchorSignature: OLD.install.detachedAnchorSignature.map((byte) => byte ^ 0xff),
					}) as Promise<Outcome>
			),
	],
	[
		"append",
		"old",
		(store): Promise<() => Promise<Outcome>> => Promise.resolve((): Promise<Outcome> => append(store, OLD.scope, 10)),
	],
	[
		"append refused (sequence conflict)",
		"old",
		(store): Promise<() => Promise<Outcome>> =>
			Promise.resolve((): Promise<Outcome> => append(store, OLD.scope, 1, digest(99))),
	],
	[
		"local batch",
		"old",
		async (store) => {
			const image = await nativeImage(store);
			return () =>
				requiredValue(store.appendAcceptedLocalBatch).call(store, {
					scope: OLD.scope,
					rows: [{ author: "creator", authorSequence: 10, vertexDigest: digest(11) }],
					expectedNativeImage: image,
				});
		},
	],
	[
		"local batch refused (sequence conflict)",
		"old",
		async (store) => {
			const image = await nativeImage(store);
			return () =>
				requiredValue(store.appendAcceptedLocalBatch).call(store, {
					scope: OLD.scope,
					rows: [{ author: "creator", authorSequence: 1, vertexDigest: digest(99) }],
					expectedNativeImage: image,
				});
		},
	],
	[
		"historical import",
		"import",
		(store): Promise<() => Promise<Outcome>> =>
			Promise.resolve(
				(): Promise<Outcome> =>
					store.importHistoricalAnchor({ envelope: HIST.install, maxBytes: 8192 }) as Promise<Outcome>
			),
	],
];

/** The open scope still takes an entry: the store is not poisoned. */
export function appendCurrent(store: Store, authorSequence: number): Promise<Outcome> {
	return append(store, CURRENT.scope, authorSequence);
}
