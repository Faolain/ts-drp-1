import type { CurrentAnchorTrust } from "@ts-drp/protocol-v3";
import type { LatchedAclSnapshot } from "@ts-drp/protocol-v3/latched-acl";
import { expect, it } from "vitest";

import { creatorSourceRowAuthorized } from "../packages/node/src/internal/creator-source-custody.js";

// Which of its own signed rows an author keeps custody of once their epoch closed. Live admission lets every
// enrolled member issue its author fence and only a Writer issue application work; custody follows it.
const admin = "9".repeat(64);
const writer = "a".repeat(64);
const referee = "b".repeat(64);
const absent = "c".repeat(64);
const source = (
	profileId = "creator-trusted-settlement-v1"
): Readonly<{ acl: LatchedAclSnapshot; trust: CurrentAnchorTrust }> => ({
	acl: {
		epoch: 1,
		kind: "drp-v3-latched-acl",
		members: [
			{ author: admin, finalityKey: null, groups: ["admin"] },
			{ author: writer, finalityKey: null, groups: ["writer"] },
			{ author: referee, finalityKey: null, groups: ["referee"] },
		],
		objectId: `creator:${"0".repeat(32)}`,
		permissionless: false,
		version: 3,
	} as LatchedAclSnapshot,
	trust: { profileId } as CurrentAnchorTrust,
});
const fence = { action: "$drp.author-fence.v1", fenceSequence: 2, version: 1 };
const block = { action: "placeBlock", id: "one", kind: "stone", x: 0, y: 0 };

it("a member that was not a Writer keeps its own author fence and nothing else", () => {
	expect(creatorSourceRowAuthorized(source(), referee, 2, fence)).toBe(true);
	expect(creatorSourceRowAuthorized(source(), admin, 2, fence)).toBe(true);
	expect(creatorSourceRowAuthorized(source(), admin, 2, block)).toBe(false);
	for (const operation of [
		block,
		{ ...fence, version: 2 },
		{ ...fence, extra: 1 },
		{ ...fence, action: "$drp.author-gap.v1" },
		{ action: "applicationBatch", batch: { entries: [{ logicalTime: 1, operation: block }], version: 1 } },
		{ action: "acl", group: "writer", kind: "grant", target: referee },
		null,
		undefined,
	])
		expect(creatorSourceRowAuthorized(source(), referee, 2, operation), JSON.stringify(operation)).toBe(false);
	// Another row's fence, and a profile without author fences.
	expect(creatorSourceRowAuthorized(source(), referee, 3, fence)).toBe(false);
	expect(creatorSourceRowAuthorized(source("creator-trusted-v1"), referee, 2, fence)).toBe(false);
});

it("a Writer keeps any row, an author outside the epoch's ACL none", () => {
	expect(creatorSourceRowAuthorized(source(), writer, 2, block)).toBe(true);
	expect(creatorSourceRowAuthorized(source(), writer, 2, fence)).toBe(true);
	expect(creatorSourceRowAuthorized(source(), absent, 2, fence)).toBe(false);
	expect(creatorSourceRowAuthorized(source(), absent, 2, block)).toBe(false);
});
