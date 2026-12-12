import { encodeCanonical, hashDomain } from "@ts-drp/canonical";

import { createShippingChatGenesisStateBytes } from "../../examples/chat/src/v3-chat-capacity.js";

/**
 * Prepare the exact v3 genesis and admission scope shared by the compiled reducer and native metadata tests.
 * @param authors - Enrolled writer identities in canonical order.
 * @returns The original ACL, digest, epoch and capacity ledger.
 */
export function shippingChatGenesis(authors: readonly string[]): {
	readonly aclDigest: string;
	readonly epoch: number;
	readonly exactCanonicalLatchedAclBytes: Uint8Array;
	readonly exactCanonicalGenesisStateBytes: Uint8Array;
} {
	const exactCanonicalLatchedAclBytes = encodeCanonical({
		epoch: 0,
		kind: "drp-v3-latched-acl",
		members: authors.map((author, index) => ({
			author,
			finalityKey: index === 0 ? author : null,
			groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
		})),
		objectId: "creator:0123456789abcdef0123456789abcdef",
		permissionless: false,
		version: 3,
	});
	return {
		aclDigest: Buffer.from(hashDomain("ts-drp/latched-acl/v3", exactCanonicalLatchedAclBytes)).toString("hex"),
		epoch: 0,
		exactCanonicalLatchedAclBytes,
		exactCanonicalGenesisStateBytes: createShippingChatGenesisStateBytes({ exactCanonicalLatchedAclBytes }),
	};
}
