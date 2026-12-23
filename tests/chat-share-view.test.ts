import { encodeCanonical } from "@ts-drp/canonical";
import { expect, it } from "vitest";

import { renderShareHints, unsharedWriterHint } from "../examples/chat/src/chat-share-view.js";
import {
	chatShareTelemetry,
	createShippingChatSharesGenesisStateBytes,
	restoreShippingChatSharesState,
	shareShippingChatWindow,
} from "../examples/chat/src/v3-chat-shares.js";

it.each([7, 6] as const)("renders only overflow writers as blocked by the v%i share limit", (version) => {
	const limit = version === 7 ? 64 : 16;
	const authorAt = (index: number): string => index.toString(16).padStart(64, "0");
	const members = Array.from({ length: limit + 1 }, (_, index) => {
		const author = authorAt(index);
		return {
			author,
			finalityKey: index === 0 ? author : null,
			groups: index === 0 ? ["admin", "finality", "writer"] : ["writer"],
		};
	});
	const acl = {
		epoch: 0,
		objectId: "a".repeat(52) + ":" + "0".repeat(32),
		kind: "drp-v3-latched-acl",
		permissionless: false,
		version: 3,
		members: members.slice(0, 1),
	};
	const genesis = createShippingChatSharesGenesisStateBytes({
		version,
		exactCanonicalLatchedAclBytes: encodeCanonical(acl),
	});
	const { capacity } = restoreShippingChatSharesState(genesis, version);
	const current = { ...acl, epoch: 1, members };
	const shares = chatShareTelemetry(capacity, current);
	const next = shareShippingChatWindow({ capacity, exactCanonicalLatchedAclBytes: encodeCanonical(current) });
	expect(shares.shareHoldersCount).toBe(1);
	expect(shares.shareCapReached).toBe(true);
	expect(shares.unsharedWriters).toHaveLength(limit);
	const overflow = authorAt(limit);
	const waiting = authorAt(version === 7 ? 19 : 10);
	expect(next.allocations.map(([author]) => author)).toEqual(members.slice(0, limit).map((m) => m.author));
	expect(shares.overflowWriters).toEqual([overflow]);
	const nodes = new Map(["shareWarning", "sendHint"].map((id) => [id, { textContent: "" }]));
	const root = { getElementById: (id: string): { textContent: string } | null => nodes.get(id) ?? null };
	renderShareHints(root, { ...shares, admin: true });
	expect(nodes.get("shareWarning")?.textContent).toBe(
		`Share limit reached (1/${limit} installed). Writers beyond the limit (1) — ${overflow}`
	);
	renderShareHints(root, { ...shares, admin: false, sendBlocked: unsharedWriterHint(shares, overflow) });
	expect(nodes.get("shareWarning")?.textContent).toBe("");
	expect(nodes.get("sendHint")?.textContent).toContain(`reached its limit of ${limit} share holders`);
	renderShareHints(root, { ...shares, admin: false, sendBlocked: unsharedWriterHint(shares, waiting) });
	expect(nodes.get("sendHint")?.textContent).toContain("waiting for the admin's page");
	renderShareHints(root, undefined);
	expect(nodes.get("sendHint")?.textContent).toBe("");
});
