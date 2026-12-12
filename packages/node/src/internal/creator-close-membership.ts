import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";
import { buildMerkleTree, type CloseSetHistoryCommitment, inclusionProof, verifyInclusion } from "@ts-drp/compaction";
import {
	type DurableLiveJournalStore,
	encodeJournalRetirementControl,
	LIVE_JOURNAL_RETIREMENT_LIMITS,
	type LiveJournalScope,
} from "@ts-drp/live-journal";

import { openReceivedCloseMembership, RECEIVED_CLOSE_MEMBERSHIP_KIND } from "./creator-received-close-membership.js";

export const CREATOR_CLOSE_MEMBERSHIP_KIND = "creator-close-membership-1" as const;

const ReflectApplyMembership = Reflect.apply;
const ObjectFreezeMembership = Object.freeze;
type MembershipImageResult = Awaited<ReturnType<NonNullable<DurableLiveJournalStore["readRetirementImage"]>>>;
type MembershipRecordResult = Awaited<ReturnType<NonNullable<DurableLiveJournalStore["recordClosedMembership"]>>>;
/** The image read's outcome (its failure as answered) and, when it answered ok, the CAS record's. */
export type ClosedMembershipAtImage = Readonly<{
	image: Readonly<{ ok: true }> | Extract<MembershipImageResult, { ok: false }>;
	recorded?: MembershipRecordResult;
}>;

/**
 * Row 208 (formal/durable-membership-cas.qnt): reads the journal's retirement image and records the closed membership
 * with recordClosedMembership's CAS on exactly that image (its digest and its control's canonical bytes). A durable
 * store that offers `recordClosedMembershipAtImage` (the durable worker's journal mirror) runs both as one durable
 * operation: the record is the read's continuation, still ordered behind the store's writers and still carrying the
 * CAS, so a writer between the two is refused as before; nothing of this thread ran between them in either form.
 * @param journal - The journal store (both members present).
 * @param objectId - The room object.
 * @param input - The record's scope and exact membership bytes.
 * @returns Both outcomes.
 */
export async function recordClosedMembershipAtCurrentImage(
	journal: DurableLiveJournalStore,
	objectId: string,
	input: Readonly<{ scope: LiveJournalScope; exactCanonicalMembershipBytes: Uint8Array }>
): Promise<ClosedMembershipAtImage> {
	const fused = (journal as unknown as { recordClosedMembershipAtImage?: unknown }).recordClosedMembershipAtImage;
	if (typeof fused === "function")
		return (await ReflectApplyMembership(fused, journal, [
			ObjectFreezeMembership({
				objectId,
				scope: input.scope,
				exactCanonicalMembershipBytes: input.exactCanonicalMembershipBytes,
			}),
		])) as ClosedMembershipAtImage;
	if (journal.readRetirementImage === undefined) throw new TypeError("journal retirement image reader is unavailable");
	const image = await journal.readRetirementImage({ objectId });
	if (!image.ok) return ObjectFreezeMembership({ image });
	if (journal.recordClosedMembership === undefined) throw new TypeError("journal membership writer is unavailable");
	const recorded = await journal.recordClosedMembership({
		scope: input.scope,
		exactCanonicalMembershipBytes: input.exactCanonicalMembershipBytes,
		expectedNativeImage: {
			imageDigest: image.value.image.imageDigest,
			controlBytes: image.value.control === null ? null : encodeJournalRetirementControl(image.value.control),
		},
	});
	return ObjectFreezeMembership({ image: ObjectFreezeMembership({ ok: true as const }), recorded });
}
export const CREATOR_CLOSE_MEMBERSHIP_MAX_BYTES = LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes;
/** The original full-PRE membership schema. Resource slots do not commit a
 * close set, verify original signatures, or authorize journal retirement. */
export function creatorCloseMembershipFields(
	input: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
	return {
		kind: CREATOR_CLOSE_MEMBERSHIP_KIND,
		cutValueDigest: input.cutValueDigest,
		scope: input.scope,
		historyStart: input.historyStart,
		exactCanonicalLatchedAclBytes: input.exactCanonicalLatchedAclBytes,
		orderedVertexDigests: input.orderedVertexDigests,
		localVertexWitnesses: input.localVertexWitnesses,
	};
}
const LIMITS = {
	maxBytes: LIVE_JOURNAL_RETIREMENT_LIMITS.maxImageBytes,
	maxDepth: 32,
	maxItems: 65_536,
};
const KEYS =
	"cutValueDigest,exactCanonicalLatchedAclBytes,historyStart,kind,localVertexWitnesses,orderedVertexDigests,scope";
const SCOPE_KEYS = "anchorDigest,epoch,objectId";
const ACL_KEYS = "epoch,kind,members,objectId,permissionless,version";
const WITNESS_KEYS = "detachedSignature,exactCanonicalPreimageBytes,vertexDigest";
const DIGEST = /^[0-9a-f]{64}$/u;

export interface CreatorCloseLocalVertexWitnessInput {
	readonly vertexDigest: string;
	readonly exactCanonicalPreimageBytes: Uint8Array;
	readonly detachedSignature: Uint8Array;
}

export type CreatorCloseLocalVertexWitness = CreatorCloseLocalVertexWitnessInput;

export interface CreatorCloseMembership {
	readonly scope: LiveJournalScope;
	readonly cutValueDigest: string;
	readonly historyStart: number;
	/** Original closed source ACL; its signed anchor digest is verified by the caller. */
	readonly exactCanonicalLatchedAclBytes: Uint8Array;
	/** Exact close-set order, not native journal ordinal order. */
	readonly orderedVertexDigests: readonly Uint8Array[];
	/** Only locally issued members need this retained original carrier. */
	readonly localVertexWitnesses: readonly CreatorCloseLocalVertexWitness[];
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
		? (value as Record<string, unknown>)
		: undefined;
}

function safe(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function boundedBytes(value: Uint8Array): Uint8Array {
	if (!(value instanceof Uint8Array) || value.byteLength > LIMITS.maxBytes)
		throw new TypeError("creator close membership bytes exceed the native image bound");
	return new Uint8Array(value);
}

function cutFacts(
	bytes: Uint8Array,
	maxEpochVertices: number
):
	| Readonly<{
			scope: LiveJournalScope;
			cutValueDigest: string;
			historyStart: number;
			count: number;
			root: string;
			historyRoot: unknown;
			historySize: number;
	  }>
	| undefined {
	const cut = record(decodeCanonical(bytes, LIMITS));
	const parameters = record(cut?.parameters);
	if (
		cut === undefined ||
		cut.kind !== "drp-hard-epoch-cut" ||
		cut.protocolMajor !== 3 ||
		typeof cut.objectId !== "string" ||
		cut.objectId.length === 0 ||
		cut.objectId.length > 1024 ||
		!safe(cut.epoch) ||
		typeof cut.previousAnchor !== "string" ||
		!DIGEST.test(cut.previousAnchor) ||
		!safe(cut.closeSetCount) ||
		!safe(cut.historySize) ||
		!safe(cut.previousHistorySize) ||
		cut.closeSetCount > cut.historySize ||
		cut.historySize - cut.closeSetCount !== cut.previousHistorySize ||
		!safe(maxEpochVertices) ||
		maxEpochVertices < 1 ||
		parameters?.maxEpochVertices !== maxEpochVertices ||
		cut.closeSetCount >= maxEpochVertices ||
		cut.closeSetCount > Math.floor(LIMITS.maxBytes / 32) ||
		typeof cut.closeSetRoot !== "string" ||
		!DIGEST.test(cut.closeSetRoot) ||
		typeof cut.historyRoot !== "string" ||
		!DIGEST.test(cut.historyRoot) ||
		compareBytes(bytes, encodeCanonical(cut, LIMITS)) !== 0
	)
		return undefined;
	return Object.freeze({
		scope: Object.freeze({
			objectId: cut.objectId,
			epoch: cut.epoch,
			anchorDigest: cut.previousAnchor,
		}),
		cutValueDigest: hex(hashDomain("ts-drp/hard-epoch-cut/v3", bytes)),
		historyStart: cut.historySize - cut.closeSetCount,
		count: cut.closeSetCount,
		root: cut.closeSetRoot,
		historyRoot: cut.historyRoot,
		historySize: cut.historySize,
	});
}

function historyLeaf(scope: LiveJournalScope, historyStart: number, index: number, digest: string): Uint8Array {
	return encodeCanonical(
		{
			epoch: scope.epoch,
			kind: "drp-history-leaf",
			objectId: scope.objectId,
			ordinal: historyStart + index,
			protocolMajor: 3,
			vertexHash: digest,
		},
		LIMITS
	);
}

function closedAcl(value: unknown, scope: LiveJournalScope): Uint8Array | undefined {
	if (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > LIMITS.maxBytes) return undefined;
	const bytes = boundedBytes(value);
	const acl = record(decodeCanonical(bytes, LIMITS));
	if (
		acl === undefined ||
		Object.keys(acl).sort().join(",") !== ACL_KEYS ||
		acl.kind !== "drp-v3-latched-acl" ||
		acl.objectId !== scope.objectId ||
		acl.epoch !== scope.epoch ||
		typeof acl.permissionless !== "boolean" ||
		![1, 2, 3].includes(acl.version as number) ||
		!Array.isArray(acl.members) ||
		compareBytes(bytes, encodeCanonical(acl, LIMITS)) !== 0
	)
		return undefined;
	for (const item of acl.members) {
		const member = record(item);
		if (
			member === undefined ||
			Object.keys(member).sort().join(",") !== "author,finalityKey,groups" ||
			typeof member.author !== "string" ||
			!DIGEST.test(member.author) ||
			!(member.finalityKey === null || (typeof member.finalityKey === "string" && DIGEST.test(member.finalityKey))) ||
			!Array.isArray(member.groups) ||
			member.groups.some(
				(group) => typeof group !== "string" || !["admin", "finality", "referee", "writer"].includes(group)
			)
		)
			return undefined;
	}
	return bytes;
}

function localWitnesses(
	value: unknown,
	scope: LiveJournalScope,
	members: ReadonlySet<string>,
	retainedBytes: number
): readonly CreatorCloseLocalVertexWitness[] | undefined {
	if (!Array.isArray(value) || value.length > members.size) return undefined;
	const seen = new Set<string>(),
		identities = new Set<string>();
	const result: CreatorCloseLocalVertexWitness[] = [];
	let byteCharge = members.size * 32 + retainedBytes;
	if (byteCharge > LIMITS.maxBytes) return undefined;
	for (const item of value) {
		const witness = record(item);
		if (
			witness === undefined ||
			Object.keys(witness).sort().join(",") !== WITNESS_KEYS ||
			typeof witness.vertexDigest !== "string" ||
			!DIGEST.test(witness.vertexDigest) ||
			!(witness.detachedSignature instanceof Uint8Array) ||
			witness.detachedSignature.byteLength !== 64 ||
			!(witness.exactCanonicalPreimageBytes instanceof Uint8Array)
		)
			return undefined;
		const witnessByteCharge = witness.exactCanonicalPreimageBytes.byteLength + 64 + 64;
		if (witnessByteCharge > LIMITS.maxBytes - byteCharge) return undefined;
		byteCharge += witnessByteCharge;
		const preimage = boundedBytes(witness.exactCanonicalPreimageBytes);
		const signature = boundedBytes(witness.detachedSignature);
		const hash = witness.vertexDigest;
		const vertex = record(decodeCanonical(preimage, LIMITS));
		if (
			!members.has(hash) ||
			seen.has(hash) ||
			hex(hashDomain("ts-drp/vertex/v3", preimage)) !== hash ||
			vertex === undefined ||
			compareBytes(preimage, encodeCanonical(vertex, LIMITS)) !== 0 ||
			vertex.kind !== "drp-vertex" ||
			vertex.protocolMajor !== 3 ||
			vertex.objectId !== scope.objectId ||
			vertex.epoch !== scope.epoch ||
			vertex.anchor !== scope.anchorDigest ||
			typeof vertex.author !== "string" ||
			vertex.author.length === 0 ||
			vertex.author.length > 1024 ||
			!safe(vertex.authorSequence)
		)
			return undefined;
		const identity = JSON.stringify([vertex.author, vertex.authorSequence]);
		if (identities.has(identity)) return undefined;
		seen.add(hash);
		identities.add(identity);
		result.push(
			Object.freeze({
				vertexDigest: hash,
				exactCanonicalPreimageBytes: preimage,
				detachedSignature: signature,
			})
		);
	}
	return Object.freeze(result);
}

/**
 * Opens native membership material against the caller's independently authenticated
 * Cut and its signed epoch capacity. It verifies exact membership bytes, not Cut/QC
 * signatures, original vertex signatures, dependency availability or deletion law.
 */
export async function openCreatorCloseMembership(
	input: Readonly<{
		bytes: Uint8Array;
		exactCanonicalCutValueBytes: Uint8Array;
		maxEpochVertices: number;
	}>
): Promise<CreatorCloseMembership | undefined> {
	try {
		const captured = boundedBytes(input.bytes);
		const outer = record(decodeCanonical(captured, LIMITS));
		const received = outer?.kind === RECEIVED_CLOSE_MEMBERSHIP_KIND ? openReceivedCloseMembership(captured) : undefined;
		const bytes = received?.exactCanonicalMembershipBytes ?? captured;
		const cutBytes = boundedBytes(input.exactCanonicalCutValueBytes);
		const cut = cutFacts(cutBytes, input.maxEpochVertices);
		const carrier = received === undefined ? outer : record(decodeCanonical(bytes, LIMITS));
		const scope = record(carrier?.scope);
		const packed = carrier?.orderedVertexDigests;
		if (
			cut === undefined ||
			carrier === undefined ||
			Object.keys(carrier).sort().join(",") !== KEYS ||
			carrier.kind !== CREATOR_CLOSE_MEMBERSHIP_KIND ||
			carrier.cutValueDigest !== cut.cutValueDigest ||
			carrier.historyStart !== cut.historyStart ||
			scope === undefined ||
			Object.keys(scope).sort().join(",") !== SCOPE_KEYS ||
			scope.objectId !== cut.scope.objectId ||
			scope.epoch !== cut.scope.epoch ||
			scope.anchorDigest !== cut.scope.anchorDigest ||
			!(packed instanceof Uint8Array) ||
			packed.byteLength !== cut.count * 32 ||
			compareBytes(bytes, encodeCanonical(carrier, LIMITS)) !== 0
		)
			return undefined;
		const digests: Uint8Array[] = [];
		const leaves: Uint8Array[] = [];
		const seen = new Set<string>();
		for (let index = 0; index < cut.count; index++) {
			const digest = packed.slice(index * 32, (index + 1) * 32);
			const hash = hex(digest);
			if (seen.has(hash)) return undefined;
			seen.add(hash);
			digests.push(digest);
			leaves.push(historyLeaf(cut.scope, cut.historyStart, index, hash));
		}
		const aclBytes = closedAcl(carrier.exactCanonicalLatchedAclBytes, cut.scope);
		if (aclBytes === undefined) return undefined;
		const witnesses = localWitnesses(carrier.localVertexWitnesses, cut.scope, seen, aclBytes.byteLength);
		if (witnesses === undefined) return undefined;
		if (hex((await buildMerkleTree(leaves)).root) !== cut.root) return undefined;
		return Object.freeze({
			scope: cut.scope,
			cutValueDigest: cut.cutValueDigest,
			historyStart: cut.historyStart,
			exactCanonicalLatchedAclBytes: aclBytes,
			orderedVertexDigests: Object.freeze(digests),
			localVertexWitnesses: witnesses,
		});
	} catch {
		return undefined;
	}
}

/** Original exact inclusion schema. Signed Cut facts supply the scope, history
 * ordinal and tree size; caller metadata never supplies those bindings. */
export function creatorCloseMembershipSubsetFields(
	input: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
	return {
		kind: "creator-close-membership-subset-1",
		version: 1,
		cutValueDigest: input.cutValueDigest,
		members: input.members,
	};
}
export function creatorCloseMembershipSubsetMemberFields(
	input: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
	return {
		vertexDigest: input.vertexDigest,
		leafIndex: input.leafIndex,
		treeSize: input.treeSize,
		auditPath: input.auditPath,
	};
}

/** Reopens only exact local inclusions through the original RFC 9162 verifier.
 * It proves membership, never original vertex signatures or deletion currency. */
export function openCreatorCloseMembershipSubset(
	input: Readonly<{ bytes: Uint8Array; exactCanonicalCutValueBytes: Uint8Array; maxEpochVertices: number }>
): ReadonlySet<string> | undefined {
	try {
		const bytes = boundedBytes(input.bytes),
			cut = cutFacts(boundedBytes(input.exactCanonicalCutValueBytes), input.maxEpochVertices);
		const carrier = record(decodeCanonical(bytes, LIMITS));
		if (
			cut === undefined ||
			carrier === undefined ||
			Object.keys(carrier).sort().join(",") !== "cutValueDigest,kind,members,version" ||
			carrier.kind !== "creator-close-membership-subset-1" ||
			carrier.version !== 1 ||
			carrier.cutValueDigest !== cut.cutValueDigest ||
			!Array.isArray(carrier.members) ||
			carrier.members.length < 1 ||
			carrier.members.length > cut.count ||
			compareBytes(bytes, encodeCanonical(carrier, LIMITS)) !== 0
		)
			return undefined;
		const pairs = cut.root.match(/../gu);
		if (pairs === null) return undefined;
		const result = new Set<string>(),
			root = Uint8Array.from(pairs, (byte) => Number.parseInt(byte, 16));
		let previousIndex = -1;
		for (const raw of carrier.members) {
			const member = record(raw);
			if (
				member === undefined ||
				Object.keys(member).sort().join(",") !== "auditPath,leafIndex,treeSize,vertexDigest" ||
				!(member.vertexDigest instanceof Uint8Array) ||
				member.vertexDigest.byteLength !== 32 ||
				!safe(member.leafIndex) ||
				member.leafIndex <= previousIndex ||
				member.leafIndex >= cut.count ||
				member.treeSize !== cut.count ||
				!(member.auditPath instanceof Uint8Array) ||
				member.auditPath.byteLength % 32 !== 0 ||
				member.auditPath.byteLength / 32 > Math.ceil(Math.log2(Math.max(1, cut.count))) + 1
			)
				return undefined;
			const hash = hex(member.vertexDigest),
				auditPath: Uint8Array[] = [];
			for (let offset = 0; offset < member.auditPath.byteLength; offset += 32)
				auditPath.push(member.auditPath.slice(offset, offset + 32));
			if (
				result.has(hash) ||
				!verifyInclusion(
					historyLeaf(cut.scope, cut.historyStart, member.leafIndex, hash),
					{ auditPath, leafIndex: member.leafIndex, treeSize: cut.count },
					root
				)
			)
				return undefined;
			result.add(hash);
			previousIndex = member.leafIndex;
		}
		return result;
	} catch {
		return undefined;
	}
}

/** Projects an already complete original membership into exact local inclusion
 * paths. The full list is reverified before projection; only its own tree owner
 * builds paths, and cold readers run the same original inclusion verifier. */
export async function captureCreatorCloseMembershipSubset(
	input: Readonly<{
		bytes: Uint8Array;
		exactCanonicalCutValueBytes: Uint8Array;
		maxEpochVertices: number;
		vertexDigests: readonly Uint8Array[];
	}>
): Promise<Uint8Array> {
	const bytes = boundedBytes(input.bytes),
		cut = boundedBytes(input.exactCanonicalCutValueBytes),
		maxEpochVertices = input.maxEpochVertices;
	const selected = new Set(
		input.vertexDigests.map((digest) => {
			if (!(digest instanceof Uint8Array) || digest.byteLength !== 32)
				throw new TypeError("creator completion digest is invalid");
			return hex(digest);
		})
	);
	if (selected.size === 0 || selected.size !== input.vertexDigests.length)
		throw new TypeError("creator completion selection is invalid");
	const membership = await openCreatorCloseMembership({ bytes, exactCanonicalCutValueBytes: cut, maxEpochVertices });
	if (membership === undefined) throw new TypeError("creator completion membership is invalid");
	const tree = await buildMerkleTree(
		membership.orderedVertexDigests.map((digest, index) =>
			historyLeaf(membership.scope, membership.historyStart, index, hex(digest))
		)
	);
	const members = membership.orderedVertexDigests.flatMap((vertexDigest, leafIndex) => {
		if (!selected.has(hex(vertexDigest))) return [];
		selected.delete(hex(vertexDigest));
		const proof = inclusionProof(tree, leafIndex),
			auditPath = new Uint8Array(proof.auditPath.length * 32);
		proof.auditPath.forEach((digest, index) => auditPath.set(digest, index * 32));
		return [creatorCloseMembershipSubsetMemberFields({ vertexDigest, leafIndex, treeSize: proof.treeSize, auditPath })];
	});
	if (selected.size !== 0) throw new TypeError("creator completion selection is outside the Cut");
	const subset = encodeCanonical(
		creatorCloseMembershipSubsetFields({ cutValueDigest: membership.cutValueDigest, members }),
		LIMITS
	);
	if (
		openCreatorCloseMembershipSubset({ bytes: subset, exactCanonicalCutValueBytes: cut, maxEpochVertices }) ===
		undefined
	)
		throw new TypeError("creator completion projection is invalid");
	return subset;
}

/**
 * Rebinds a verified digest list to the receiving owner's original local rows.
 * Transport uses no witnesses; a receiver supplies only its own signed member
 * rows. The signed Cut authenticates the list even when other members were never
 * delivered. Neither the list nor these witnesses confer a deletion capability.
 */
export async function rewriteCreatorCloseMembershipWitnesses(
	input: Readonly<{
		bytes: Uint8Array;
		exactCanonicalCutValueBytes: Uint8Array;
		maxEpochVertices: number;
		localVertexWitnesses: readonly CreatorCloseLocalVertexWitnessInput[];
	}>
): Promise<Uint8Array> {
	const membership = await openCreatorCloseMembership(input);
	if (membership === undefined) throw new TypeError("creator membership differs from authenticated Cut");
	const packed = new Uint8Array(membership.orderedVertexDigests.length * 32);
	for (const [index, digest] of membership.orderedVertexDigests.entries()) packed.set(digest, index * 32);
	const witnesses = localWitnesses(
		input.localVertexWitnesses,
		membership.scope,
		new Set(membership.orderedVertexDigests.map(hex)),
		membership.exactCanonicalLatchedAclBytes.byteLength
	);
	if (witnesses === undefined) throw new TypeError("creator received local witness differs from membership");
	return encodeCanonical(
		creatorCloseMembershipFields({
			cutValueDigest: membership.cutValueDigest,
			scope: membership.scope,
			historyStart: membership.historyStart,
			exactCanonicalLatchedAclBytes: membership.exactCanonicalLatchedAclBytes,
			orderedVertexDigests: packed,
			localVertexWitnesses: witnesses,
		}),
		LIMITS
	);
}

/**
 * Captures the genuine close owner's complete ordered commitment before original
 * issuance preimages disappear. The output is bounded native lifecycle material,
 * not portable authority, an AHE closure extension or a deletion capability.
 */
export async function encodeCreatorCloseMembership(
	input: Readonly<{
		exactCanonicalCutValueBytes: Uint8Array;
		commitment: CloseSetHistoryCommitment;
		maxEpochVertices: number;
		exactCanonicalLatchedAclBytes: Uint8Array;
		/** Freshly verified original close replay; no re-signing or target-context transfer. */
		localVertexWitnesses: readonly CreatorCloseLocalVertexWitnessInput[];
	}>
): Promise<Uint8Array> {
	const cutBytes = boundedBytes(input.exactCanonicalCutValueBytes);
	const cut = cutFacts(cutBytes, input.maxEpochVertices);
	// The new carrier takes an own data property, never accessor-supplied ACL authority.
	const aclProperty = Object.getOwnPropertyDescriptor(input, "exactCanonicalLatchedAclBytes");
	if (aclProperty === undefined || !("value" in aclProperty) || aclProperty.enumerable !== true || cut === undefined)
		throw new TypeError("creator close original ACL must be an own data property");
	const aclBytes = closedAcl(aclProperty.value, cut.scope);
	if (aclBytes === undefined) throw new TypeError("creator close original ACL differs from source context");
	const commitment = input.commitment;
	if (
		cut === undefined ||
		commitment.anchorHash !== cut.scope.anchorDigest ||
		commitment.closeSetCount !== cut.count ||
		commitment.closeSetRoot !== cut.root ||
		commitment.historySize !== cut.historySize ||
		commitment.historyRoot !== cut.historyRoot ||
		!Array.isArray(commitment.closeSetEntries) ||
		commitment.closeSetEntries.length !== cut.count ||
		!Array.isArray(commitment.closeSetOrder) ||
		commitment.closeSetOrder.length !== cut.count
	)
		throw new TypeError("creator close membership commitment differs from the authenticated Cut");
	const packed = new Uint8Array(cut.count * 32);
	for (let index = 0; index < cut.count; index++) {
		const entry = commitment.closeSetEntries[index];
		const digest = commitment.closeSetOrder[index];
		if (
			typeof digest !== "string" ||
			!DIGEST.test(digest) ||
			entry.vertexHash !== digest ||
			entry.ordinal !== cut.historyStart + index ||
			!(entry.exactCanonicalHistoryLeafBytes instanceof Uint8Array) ||
			compareBytes(entry.exactCanonicalHistoryLeafBytes, historyLeaf(cut.scope, cut.historyStart, index, digest)) !== 0
		)
			throw new TypeError("creator close membership entry differs from its original history leaf");
		for (let byte = 0; byte < 32; byte++)
			packed[index * 32 + byte] = Number.parseInt(digest.slice(byte * 2, byte * 2 + 2), 16);
	}
	const witnesses = localWitnesses(
		input.localVertexWitnesses,
		cut.scope,
		new Set(commitment.closeSetOrder),
		aclBytes.byteLength
	);
	if (witnesses === undefined) throw new TypeError("creator close local witness differs from original membership");
	const bytes = encodeCanonical(
		creatorCloseMembershipFields({
			cutValueDigest: cut.cutValueDigest,
			scope: cut.scope,
			historyStart: cut.historyStart,
			exactCanonicalLatchedAclBytes: aclBytes,
			orderedVertexDigests: packed,
			localVertexWitnesses: witnesses.map(({ vertexDigest, exactCanonicalPreimageBytes, detachedSignature }) => ({
				vertexDigest,
				exactCanonicalPreimageBytes,
				detachedSignature,
			})),
		}),
		LIMITS
	);
	if (
		(await openCreatorCloseMembership({
			bytes,
			exactCanonicalCutValueBytes: cutBytes,
			maxEpochVertices: input.maxEpochVertices,
		})) === undefined
	)
		throw new TypeError("creator close membership root differs from the authenticated Cut");
	return bytes;
}
