import { compareBytes, decodeCanonical, encodeCanonical, hashDomain } from "@ts-drp/canonical";

import { binaryAclV4ToLatchedAclV3, decodeBinaryAclV4, encodeBinaryAclV4 } from "../binary-acl-v4.js";
import { decodeCompactFrontiers, encodeCompactFrontiers } from "../compact-frontiers.js";
import type { CreatorAuthorSettlementFrontier } from "../creator-author-issuance-frontiers.js";
import type { LatchedAclSnapshot } from "../latched-acl.js";

/** The successor floor can open a settlement without fetching a separate ACL. */
export function encodeSettlementFrontiers(
	frontiers: readonly CreatorAuthorSettlementFrontier[],
	successor: unknown
): unknown {
	if (successor === undefined || frontiers.length <= 64) return frontiers;
	if (!(successor instanceof Uint8Array) || successor.byteLength > 65536) throw new TypeError("invalid successor ACL");
	const acl = encodeBinaryAclV4(decodeCanonical(successor) as LatchedAclSnapshot);
	const opened = decodeBinaryAclV4(acl);
	if (!opened.ok) throw new TypeError("invalid binary successor ACL");
	return { acl, entries: encodeCompactFrontiers({ acl: opened.acl, frontiers }) };
}

/** For an unchanged roster the dictionary and bitmap are fixed. Bound each counter by its longest legal varint. */
export function compactSettlementWidths(
	current: Readonly<Record<string, unknown>>
): Readonly<{ acl: number; entries: number }> {
	const epoch = Number(current.epoch) + 1;
	if (!Array.isArray(current.members)) throw new TypeError("missing settlement members");
	const tuples = current.members.map(
		({ author }): CreatorAuthorSettlementFrontier => [author, epoch, Number.MAX_SAFE_INTEGER]
	);
	const encoded = encodeSettlementFrontiers(tuples, encodeCanonical({ ...current, epoch })) as {
		acl: Uint8Array;
		entries: Uint8Array;
	};
	return { acl: encoded.acl.byteLength, entries: encoded.entries.byteLength };
}

/** Resolve only the signed dictionary and index vector. Authority still requires the checkpoint opener. */
export function decodeSettlementFrontiers(
	record: Readonly<Record<string, unknown>>
): readonly CreatorAuthorSettlementFrontier[] | undefined {
	const value = record.frontiers;
	if (
		record.version !== 2 ||
		!value ||
		typeof value !== "object" ||
		Object.keys(value).length !== 2 ||
		!("acl" in value) ||
		!(value.acl instanceof Uint8Array) ||
		!("entries" in value) ||
		!(value.entries instanceof Uint8Array) ||
		typeof record.objectId !== "string" ||
		typeof record.successorEpoch !== "number"
	)
		return undefined;
	const opened = decodeBinaryAclV4(value.acl, {
		expectedEpoch: record.successorEpoch,
		expectedObjectId: record.objectId,
	});
	if (!opened.ok || opened.acl.memberCount <= 64 || opened.acl.memberCount > 256) return undefined;
	const acl = binaryAclV4ToLatchedAclV3(opened.acl);
	if (!acl || acl.version !== 3 || compareBytes(encodeBinaryAclV4(acl), value.acl) !== 0) return undefined;
	const digest = Array.from(hashDomain("ts-drp/latched-acl/v3", encodeCanonical(acl)), (b) =>
		b.toString(16).padStart(2, "0")
	).join("");
	if (digest !== record.successorAclDigest) return undefined;
	const result = decodeCompactFrontiers({ acl: opened.acl, bytes: value.entries });
	const frontiers = result.ok ? result.decoded.settlementFrontiers : null;
	if (
		!frontiers ||
		frontiers.length !== opened.acl.memberCount ||
		compareBytes(encodeCompactFrontiers({ acl: opened.acl, frontiers }), value.entries) !== 0
	)
		return undefined;
	return frontiers;
}
