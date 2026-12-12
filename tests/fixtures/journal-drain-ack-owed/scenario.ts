import type { DurableLiveJournalStore, LiveJournalRetirementControl, LiveJournalScope } from "@ts-drp/live-journal";

import { decodeCanonical, encodeCanonical } from "../../../packages/canonical/dist/src/index.js";
import {
	decodeJournalRetirementNativeCarriers,
	encodeJournalRetirementControl,
	journalRetirementFrameDigest,
} from "../../../packages/live-journal/src/index.js";
import { anchorMaterial } from "../journal-anchor-read/material.js";
import { requiredValue } from "../required-value.js";

// One driver for both native journals (SQLite and IndexedDB): a closed scope's entries are drained under a
// completed checkpoint while its closed membership witness is kept (the drain keeps every header), the completed
// drain is acknowledged, and a genuine mutation follows. Track 50 candidate B: the acknowledgement keeps the
// journal image and leaves the drained scope owed; the next genuine mutation sheds the owed witness. Mechanism
// evidence over each adapter's own native codec, not protocol authority.

type Store = DurableLiveJournalStore &
	Required<
		Pick<
			DurableLiveJournalStore,
			"readRetirementImage" | "acquireRetirementControl" | "recordClosedMembership" | "readClosedMembership"
		>
	>;
type Result<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; kind?: string }>;

/** One adapter's native hooks: open (create or reopen) and an exact raw control overwrite while closed. */
export interface OwedAdapter {
	readonly name: "sqlite" | "indexeddb";
	open(reopen: boolean): Promise<DurableLiveJournalStore>;
	/** Overwrites the object's stored control carriers while no store is open. */
	writeRawControl(objectId: string, controlBytes: Uint8Array): Promise<void>;
	/** The object's stored control carriers (record, plan) while no store is open. */
	readRawControl(objectId: string): Promise<Readonly<{ record: Uint8Array; plan: Uint8Array | null }>>;
}

export const OLD = anchorMaterial(0);
export const PROTECTED = anchorMaterial(1);
export const CURRENT = anchorMaterial(2);
const SELECTOR = { objectId: CURRENT.scope.objectId };
// A padded witness stands in for a real closed membership (its packed vertex digests and local witnesses run to KBs);
// the default (no padding) keeps the fixture's original bytes.
const membershipBytes = (epoch: number, padding = 0): Uint8Array =>
	encodeCanonical({
		kind: "owed-scope-membership-fixture",
		epoch,
		...(padding === 0 ? {} : { padding: new Uint8Array(padding) }),
	});

function must<T>(result: Result<T>, step: string): T {
	if (!result.ok) throw new Error(`owed scenario ${step} refused: ${String(result.kind)}`);
	return result.value;
}
function ports(store: DurableLiveJournalStore): Store {
	if (
		!store.readRetirementImage ||
		!store.acquireRetirementControl ||
		!store.recordClosedMembership ||
		!store.readClosedMembership
	)
		throw new Error("journal lacks its retirement or membership surface");
	return store as Store;
}
/** Present membership bytes of one scope, or null when the witness is absent. */
export async function membership(store: DurableLiveJournalStore, scope: LiveJournalScope): Promise<Uint8Array | null> {
	const read = await ports(store).readClosedMembership({ scope, maxBytes: 4096 });
	if (!read.ok) throw new Error(`membership read refused: ${read.kind}`);
	return read.kind === "present" ? read.exactCanonicalMembershipBytes : null;
}
export async function control(store: DurableLiveJournalStore): Promise<LiveJournalRetirementControl | null> {
	return must(await ports(store).readRetirementImage(SELECTOR), "read").control;
}
export async function image(
	store: DurableLiveJournalStore
): Promise<Readonly<{ imageDigest: string; rows: readonly Uint8Array[] }>> {
	const read = must(await ports(store).readRetirementImage(SELECTOR), "read");
	return { imageDigest: read.image.imageDigest, rows: read.canonicalRows };
}
async function transition(
	store: DurableLiveJournalStore,
	step: string,
	use: (
		read: Awaited<ReturnType<Store["acquireRetirementControl"]>> extends Result<infer V> ? V : never
	) => Promise<Result<unknown>>
): Promise<void> {
	const read = must(await ports(store).acquireRetirementControl(SELECTOR), `${step} acquire`);
	try {
		must(await use(read), step);
	} finally {
		await read.release();
	}
}

/**
 * Records one scope's closed membership witness, chained on the store's current native image.
 * @param store - The store.
 * @param scope - The closed scope.
 * @param padding - Extra bytes in the witness (default none).
 */
export async function recordMembership(
	store: DurableLiveJournalStore,
	scope: LiveJournalScope,
	padding = 0
): Promise<void> {
	const journal = ports(store);
	const before = must(await journal.readRetirementImage(SELECTOR), "read");
	must(
		await journal.recordClosedMembership({
			scope,
			exactCanonicalMembershipBytes: membershipBytes(scope.epoch, padding),
			expectedNativeImage: {
				imageDigest: before.image.imageDigest,
				controlBytes: before.control === null ? null : encodeJournalRetirementControl(before.control),
			},
		}),
		"membership"
	);
}

/**
 * Commits a fence through `throughEpoch` that protects `protectedScopes`, then drains every entry of each
 * `drained` scope (its whole contiguous prefix; one scope per epoch) under that completed checkpoint. Every
 * header is kept.
 * @param store - The store.
 * @param fence - The fence and the scopes whose entries the drain removes.
 */
export async function fenceAndDrain(
	store: DurableLiveJournalStore,
	fence: Readonly<{
		throughEpoch: number;
		protectedScopes: readonly LiveJournalScope[];
		drained: readonly LiveJournalScope[];
	}>
): Promise<void> {
	const journal = ports(store);
	await transition(store, "prepare", (read) =>
		read.prepareFence({
			throughEpoch: fence.throughEpoch,
			protectedScopes: fence.protectedScopes,
			decisionDigest: "e".repeat(64),
			sourceProofDigest: "f".repeat(64),
		})
	);
	await transition(store, "commit", (read) => read.commitPrepared());
	const source = must(await journal.readRetirementImage(SELECTOR), "read");
	const baseControl = source.control;
	if (baseControl === null) throw new Error("completed checkpoint missing");
	const prefixes = fence.drained.map((scope) => {
		const rows = source.canonicalRows.flatMap((bytes) => {
			const [table, key, row] = decodeCanonical(bytes) as [string, unknown[], Record<string, unknown>];
			if ((table !== "accepted_entries" && table !== "acceptedEntries") || key[1] !== scope.epoch) return [];
			const sql = table === "accepted_entries";
			return [
				{
					journalSequence: row[sql ? "journal_sequence" : "journalSequence"] as number,
					vertexDigest: row[sql ? "vertex_digest" : "vertexDigest"] as string,
					author: row[sql ? "local_author" : "localAuthor"] as string,
					authorSequence: row[sql ? "local_author_sequence" : "localAuthorSequence"] as number,
					nativeFrameDigest: journalRetirementFrameDigest(bytes),
				},
			];
		});
		if (rows.some((row, index) => row.journalSequence !== index))
			throw new Error(`epoch ${scope.epoch} rows are not one contiguous prefix`);
		return { scope, highWatermark: rows.length, rows };
	});
	await transition(store, "begin", (read) => read.beginDrain({ baseControl, sourceImage: source.image, prefixes }));
	await transition(store, "batch", (read) => read.drainBatch());
}

/**
 * Builds the completed-drain state: OLD's two entries drained under a checkpoint through epoch 1 that protects
 * PROTECTED; OLD and PROTECTED keep their closed membership witness; CURRENT is open.
 * @param store - A fresh store.
 * @param witnessPadding - Extra bytes in each closed membership witness (default none).
 */
export async function completedDrain(store: DurableLiveJournalStore, witnessPadding = 0): Promise<void> {
	const journal = ports(store);
	must((await journal.installGenesis(OLD.install)) as Result<unknown>, "genesis");
	for (const material of [PROTECTED, CURRENT])
		must((await journal.installEpochAnchor(material.install)) as Result<unknown>, "anchor");
	const append = async (scope: LiveJournalScope, authorSequence: number, vertex: string): Promise<void> => {
		must(
			(await journal.appendAccepted({
				scope,
				sourceKind: "local-issued",
				author: "creator",
				authorSequence,
				vertexDigest: vertex.repeat(64),
			})) as Result<unknown>,
			"append"
		);
	};
	await append(OLD.scope, 0, "1");
	await append(OLD.scope, 1, "2");
	await append(PROTECTED.scope, 2, "3");
	await append(CURRENT.scope, 3, "4");
	for (const material of [OLD, PROTECTED]) await recordMembership(store, material.scope, witnessPadding);
	const drained = await countRows(store, OLD.scope);
	if (drained !== 2) throw new Error(`expected OLD's two rows, saw ${drained}`);
	await fenceAndDrain(store, { throughEpoch: 1, protectedScopes: [PROTECTED.scope], drained: [OLD.scope] });
}

async function countRows(store: DurableLiveJournalStore, scope: LiveJournalScope): Promise<number> {
	const source = must(await ports(store).readRetirementImage(SELECTOR), "read");
	return source.canonicalRows.filter((bytes) => {
		const [table, key] = decodeCanonical(bytes) as [string, unknown[]];
		return (table === "accepted_entries" || table === "acceptedEntries") && key[1] === scope.epoch;
	}).length;
}

/** Acknowledges the completed drain through the adapter's own one-use view. */
export async function acknowledge(store: DurableLiveJournalStore): Promise<LiveJournalRetirementControl> {
	let value: LiveJournalRetirementControl | undefined;
	await transition(store, "acknowledge", async (read) => {
		const result = await read.acknowledgeCompletedDrain();
		if (result.ok) value = result.value;
		return result;
	});
	return requiredValue(value);
}

/** A genuine journal mutation: one local entry on the open CURRENT scope. */
export async function mutate(store: DurableLiveJournalStore, authorSequence = 4): Promise<Result<unknown>> {
	return (await store.appendAccepted({
		scope: CURRENT.scope,
		sourceKind: "local-issued",
		author: "creator",
		authorSequence,
		vertexDigest: authorSequence.toString(16).padStart(64, "0"),
	})) as Result<unknown>;
}

/**
 * The control record a store written before candidate B leaves after acknowledging this drain: the original
 * acknowledgement was the mutation delta (revision + 1, drain dropped, nothing shed). Encoded by the canonical
 * codec alone, with the exact pre-B key set, so it does not depend on live-journal's current encoder.
 * @param completed - The completed-drain control read from the store.
 * @returns Exact pre-B control record bytes.
 */
export function preBAcknowledgedRecord(completed: LiveJournalRetirementControl): Uint8Array {
	const { kind, objectId, incarnation, revision, sequence, active, completed: checkpoint } = completed;
	return encodeCanonical({
		kind,
		objectId,
		incarnation,
		revision: revision + 1,
		sequence,
		active,
		completed: checkpoint,
		drain: null,
	});
}

export { decodeJournalRetirementNativeCarriers, encodeJournalRetirementControl };
