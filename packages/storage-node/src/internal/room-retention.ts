import {
	createRoomRetentionProofBook,
	ROOM_RETENTION_LIMITS,
	ROOM_RETENTION_OWNERS,
	type RoomRetentionApplied,
	roomRetentionControlDigest,
	type RoomRetentionDecision,
	roomRetentionDecisionDigest,
	type RoomRetentionKey,
	type RoomRetentionLabels,
	type RoomRetentionOwner,
	type RoomRetentionOwnerDecision,
	type RoomRetentionPlanned,
	type RoomRetentionProofBook,
	RoomRetentionRefusal,
	roomRetentionRowBytes,
	roomRetentionRowDigest,
	type RoomRetentionSelection,
	roomRetentionSourceDigest,
	type RoomRetentionTransactionLimits,
	roomRetentionWriteCount,
} from "@ts-drp/storage/room-head";

import type { NodeRoomRetirementSession } from "./room-database.js";

/**
 * Node SQLite Slice 14b/14e Step B generic executor (mirrors packages/storage-browser/src/internal/room-retention.ts).
 *
 * - `planNodeRoomRetention` runs inside a read-only SQLite snapshot (`runRead`) with zero writes.
 * - `applyNodeRoomRetention` runs inside ONE `BEGIN IMMEDIATE` + `synchronous=FULL` SQLite transaction
 *   (`runWrite`), re-plans every owner section inside that transaction (G9), verifies the re-planned
 *   decision digest byte-for-byte equals `labels.decisionDigest` (G5/G8), charges every read byte
 *   before the first write (G22), and writes every owner's deletes, rewrites, and target controls
 *   atomically (G14/G15/G16). Any refusal rolls back the entire SQLite transaction with zero writes.
 */

export interface NodeRoomRetentionDraftDelete {
	readonly store: string;
	readonly key: RoomRetentionKey;
	readonly digest: string;
}

export interface NodeRoomRetentionDraftRewrite {
	readonly store: string;
	readonly key: RoomRetentionKey;
	readonly before: string;
	readonly after: string;
	readonly value: unknown;
}

export interface NodeRoomRetentionTarget {
	readonly digest: string;
	readonly value: unknown;
	readonly control: string;
}

export interface NodeRoomRetentionSectionDraft {
	readonly owner: RoomRetentionOwner;
	readonly base: string;
	readonly control: string;
	readonly through: number;
	readonly census?: string;
	readonly deletes: readonly NodeRoomRetentionDraftDelete[];
	readonly rewrites: readonly NodeRoomRetentionDraftRewrite[];
	compose(labels: RoomRetentionLabels): Promise<NodeRoomRetentionTarget>;
	write(target: NodeRoomRetentionTarget, book: RoomRetentionProofBook): Promise<void>;
}

export interface NodeRoomRetentionContext {
	snapshotSurvivors?: readonly Readonly<{
		scope: Readonly<{ objectId: string; epoch: number; anchor: string; manifestDigest: string }>;
		incarnation: string;
	}>[];
}

export interface NodeRoomRetentionSection {
	readonly owner: RoomRetentionOwner;
	prepare(
		input: Readonly<{
			session: NodeRoomRetirementSession;
			selection: RoomRetentionSelection;
			book: RoomRetentionProofBook;
			context: NodeRoomRetentionContext;
			mode: "plan" | "apply";
		}>
	): Promise<NodeRoomRetentionSectionDraft>;
}

export type NodeRoomRetentionSections = Readonly<Record<RoomRetentionOwner, NodeRoomRetentionSection>>;

export function retentionRowBytes(store: string, key: RoomRetentionKey, value: unknown): Uint8Array {
	try {
		return roomRetentionRowBytes(store, key, value);
	} catch {
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", `row:${store}:${JSON.stringify(key)}`);
	}
}

export function chargeRetentionRow(
	book: RoomRetentionProofBook,
	owner: RoomRetentionOwner,
	store: string,
	key: RoomRetentionKey,
	value: unknown,
	charge = true
): string {
	const bytes = retentionRowBytes(store, key, value);
	if (charge) book.charge(owner, bytes.byteLength);
	return roomRetentionRowDigest(bytes);
}

export function retentionValueDigest(store: string, key: RoomRetentionKey, value: unknown): string {
	return roomRetentionRowDigest(retentionRowBytes(store, key, value));
}

export const RETENTION_ABSENT_BASE: string = roomRetentionControlDigest(null);

export function retentionStale(detail: string): never {
	throw new RoomRetentionRefusal("RETENTION_STALE", detail);
}

function checkLimits(limits: RoomRetentionTransactionLimits | undefined): RoomRetentionTransactionLimits {
	if (limits === undefined) return ROOM_RETENTION_LIMITS;
	if (
		!Number.isSafeInteger(limits.maxWrites) ||
		!Number.isSafeInteger(limits.maxChargedBytes) ||
		limits.maxWrites < 0 ||
		limits.maxChargedBytes < 0 ||
		limits.maxWrites > ROOM_RETENTION_LIMITS.maxWrites ||
		limits.maxChargedBytes > ROOM_RETENTION_LIMITS.maxChargedBytes
	)
		throw new TypeError("INVALID_ARGUMENT");
	return limits;
}

function checkSelection(selection: RoomRetentionSelection): void {
	if (
		selection === null ||
		typeof selection !== "object" ||
		selection.version !== 1 ||
		typeof selection.objectId !== "string" ||
		!Number.isSafeInteger(selection.stableEpoch) ||
		!Number.isSafeInteger(selection.throughEpoch) ||
		selection.throughEpoch < 0 ||
		selection.throughEpoch >= selection.stableEpoch
	)
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "selection");
	for (const owner of ROOM_RETENTION_OWNERS)
		if (
			selection[owner] === null ||
			typeof selection[owner] !== "object" ||
			selection.controls === null ||
			typeof selection.controls !== "object" ||
			typeof selection.controls[owner] !== "string"
		)
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", `selection:${owner}`);
}

async function draftAll(
	session: NodeRoomRetirementSession,
	sections: NodeRoomRetentionSections,
	selection: RoomRetentionSelection,
	book: RoomRetentionProofBook,
	mode: "plan" | "apply"
): Promise<readonly NodeRoomRetentionSectionDraft[]> {
	const context: NodeRoomRetentionContext = {};
	const drafts: NodeRoomRetentionSectionDraft[] = [];
	for (const owner of ROOM_RETENTION_OWNERS) {
		const draft = await sections[owner].prepare({ session, selection, book, context, mode });
		if (draft.owner !== owner || draft.through !== selection.throughEpoch)
			throw new RoomRetentionRefusal("RETENTION_CORRUPT", `draft:${owner}`);
		if (draft.control !== selection.controls[owner]) retentionStale(`${owner}:control`);
		drafts.push(draft);
	}
	return drafts;
}

function decisionOf(
	selection: RoomRetentionSelection,
	drafts: readonly NodeRoomRetentionSectionDraft[],
	targets?: ReadonlyMap<RoomRetentionOwner, string>
): RoomRetentionDecision {
	const owners: Partial<Record<RoomRetentionOwner, RoomRetentionOwnerDecision>> = {};
	for (const draft of drafts)
		owners[draft.owner] = Object.freeze({
			base: draft.base,
			target: targets?.get(draft.owner) ?? "",
			through: draft.through,
			...(draft.census === undefined ? {} : { census: draft.census }),
			delete: Object.freeze(
				draft.deletes.map((row) => Object.freeze({ store: row.store, key: row.key, digest: row.digest }))
			),
			rewrite: Object.freeze(
				draft.rewrites.map((row) =>
					Object.freeze({ store: row.store, key: row.key, before: row.before, after: row.after })
				)
			),
		});
	return Object.freeze({
		version: 1,
		kind: "room-retention-decision-1",
		objectId: selection.objectId,
		stableEpoch: selection.stableEpoch,
		owners: Object.freeze(owners),
	});
}

export async function planNodeRoomRetention(
	session: NodeRoomRetirementSession,
	sections: NodeRoomRetentionSections,
	selection: RoomRetentionSelection,
	limits?: RoomRetentionTransactionLimits
): Promise<RoomRetentionPlanned> {
	checkSelection(selection);
	const bounds = checkLimits(limits);
	const book = createRoomRetentionProofBook(bounds.maxChargedBytes);
	return session.runRead(async () => {
		const drafts = await draftAll(session, sections, selection, book, "plan");
		const decision = decisionOf(selection, drafts);
		return Object.freeze({
			decision,
			decisionDigest: roomRetentionDecisionDigest(decision),
			writes: roomRetentionWriteCount(decision),
			charged: book.charged(),
		});
	});
}

export async function applyNodeRoomRetention(
	session: NodeRoomRetirementSession,
	sections: NodeRoomRetentionSections,
	selection: RoomRetentionSelection,
	labels: RoomRetentionLabels,
	limits?: RoomRetentionTransactionLimits
): Promise<RoomRetentionApplied> {
	checkSelection(selection);
	const bounds = checkLimits(limits);
	if (
		labels === null ||
		typeof labels !== "object" ||
		labels.throughEpoch !== selection.throughEpoch ||
		labels.sourceProofDigest !== roomRetentionSourceDigest(selection) ||
		typeof labels.decisionDigest !== "string"
	)
		throw new RoomRetentionRefusal("RETENTION_CORRUPT", "labels");
	const book = createRoomRetentionProofBook(bounds.maxChargedBytes);
	return session.runWrite(async () => {
		const drafts = await draftAll(session, sections, selection, book, "apply");
		const planned = decisionOf(selection, drafts);
		if (roomRetentionDecisionDigest(planned) !== labels.decisionDigest) retentionStale("decision");
		const writes = roomRetentionWriteCount(planned);
		if (writes > bounds.maxWrites)
			throw new RoomRetentionRefusal("RETENTION_CAPACITY", `${writes}>${bounds.maxWrites}`);
		const targets = new Map<RoomRetentionOwner, NodeRoomRetentionTarget>();
		for (const draft of drafts) targets.set(draft.owner, await draft.compose(labels));
		for (const draft of drafts) {
			const target = targets.get(draft.owner);
			if (target === undefined) throw new RoomRetentionRefusal("RETENTION_CORRUPT", `target:${draft.owner}`);
			await draft.write(target, book);
		}
		const decision = decisionOf(
			selection,
			drafts,
			new Map([...targets].map(([owner, target]) => [owner, target.digest]))
		);
		return Object.freeze({
			decision,
			decisionDigest: labels.decisionDigest,
			writes,
			charged: book.charged(),
			trace: book.trace(),
			controls: Object.freeze(
				Object.fromEntries([...targets].map(([owner, target]) => [owner, target.control]))
			) as RoomRetentionApplied["controls"],
		});
	});
}
