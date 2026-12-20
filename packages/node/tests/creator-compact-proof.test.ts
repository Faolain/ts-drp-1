import { encodeCanonical, hashDomain } from "@ts-drp/canonical";
import {
	compactSettlementWidths,
	readSettlementFrontiers,
} from "@ts-drp/protocol-v3/creator-author-issuance-frontiers";
import { AHE_BOUNDED_READ_LIMITS, digestBlob } from "@ts-drp/storage";
import { expect, it } from "vitest";

import { encodeSettlementFrontiers } from "../../protocol-v3/src/internal/compact-settlement.js";
import {
	creatorIssuanceUnionBytes,
	LARGE_ROOM_MAINTENANCE_PROOF_BYTES,
	LARGE_ROOM_ORDINARY_PROOF_BYTES,
} from "../src/internal/creator-capacity.js";
import {
	createCreatorClosedRollbackProofAccounting,
	CREATOR_MAINTENANCE_PROOF_MAX_BYTES,
	CREATOR_ORDINARY_PROOF_MAX_BYTES,
} from "../src/internal/creator-closed-rollback-data.js";
import { compactProofSnapshot } from "../src/internal/creator-proof-snapshot.js";

it.each([64, 65, 128, 256])("preserves exact settlement and snapshot identity with %i members", (count) => {
	const objectId = "room:compact";
	const digest = "a".repeat(64);
	const members = Array.from({ length: count }, (_, i) => {
		const author = (i + 1).toString(16).padStart(64, "0");
		return {
			author,
			finalityKey: i === 0 ? author : null,
			groups: i === 0 ? ["admin", "finality", "writer"] : ["writer"],
		};
	});
	const acl = { kind: "drp-v3-latched-acl", version: 3, objectId, permissionless: false, epoch: 1, members };
	const bytes = encodeCanonical(acl);
	const frontiers = members.map(({ author }, i) => [author, 0, i % 2 === 0 ? null : i] as const);
	const encoded = encodeSettlementFrontiers(frontiers, bytes);
	const record = {
		objectId,
		successorEpoch: 1,
		version: count > 64 ? 2 : 1,
		frontiers: encoded,
		successorAclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", bytes)).toString("hex"),
	};
	expect(readSettlementFrontiers(record)).toEqual(frontiers);
	const blob = digestBlob(bytes);
	if (!blob.ok) throw new Error("invalid fixture ACL");
	const book = createCreatorClosedRollbackProofAccounting([
		{ bytes, ref: { byteLength: bytes.byteLength, digest: blob.value } },
	]);
	expect(book.maxBytes).toBe(count > 64 ? LARGE_ROOM_ORDINARY_PROOF_BYTES : CREATOR_ORDINARY_PROOF_MAX_BYTES);
	const maintenance = createCreatorClosedRollbackProofAccounting([], true, bytes);
	expect(maintenance.maxBytes).toBe(
		count > 64 ? LARGE_ROOM_MAINTENANCE_PROOF_BYTES : CREATOR_MAINTENANCE_PROOF_MAX_BYTES
	);
	expect(maintenance.chargeUnknownEncodedLength(maintenance.maxBytes)).toBe(true);
	expect(maintenance.charge(bytes)).toBe(false);
	expect(book.charge(bytes.slice())).toBe(true);
	expect(book.chargedBytes).toBe(bytes.length);
	expect(book.chargeUnknownEncodedLength(book.maxBytes - bytes.length)).toBe(true);
	expect(book.chargeUnknownEncodedLength(1)).toBe(false);
	const payload = encodeCanonical({
		kind: "drp-snapshot-payload",
		protocolMajor: 3,
		schemaVersion: 1,
		epoch: 0,
		objectId,
		anchor: digest,
		archiveIndexRoot: digest,
		blueprintDigest: digest,
		acl,
		application: { members },
	});
	const snapshot = compactProofSnapshot(payload);
	if (count === 64) {
		expect(snapshot).toBeUndefined();
		expect(encoded).toEqual(frontiers);
		expect(creatorIssuanceUnionBytes(count)).toBe(AHE_BOUNDED_READ_LIMITS.maxUnionBytes);
		return;
	}
	expect(creatorIssuanceUnionBytes(count)).toBeGreaterThan(AHE_BOUNDED_READ_LIMITS.maxUnionBytes);
	expect(snapshot?.byteLength).toBeLessThan(payload.length);
	expect(snapshot?.open()).toEqual(payload);
	expect(encodeCanonical(encoded).length).toBeLessThan(encodeCanonical(frontiers).length);
	expect(readSettlementFrontiers({ ...record, successorEpoch: 2 })).toBeUndefined();
	expect(readSettlementFrontiers({ ...record, successorAclDigest: digest })).toBeUndefined();
	const { acl: dictionary, entries } = encoded as { acl: Uint8Array; entries: Uint8Array };
	const bound = compactSettlementWidths({ ...acl, epoch: 0 });
	expect(bound.acl).toBe(dictionary.byteLength);
	expect(bound.entries).toBeGreaterThanOrEqual(entries.byteLength);
	expect(
		readSettlementFrontiers({ ...record, frontiers: { acl: dictionary, entries: entries.slice(1) } })
	).toBeUndefined();
});
