import { test as base, expect, type Locator, type Page, type WebSocket } from "@playwright/test";
import type { DelegatedChannelState } from "@ts-drp/sharding";
import { randomUUID } from "node:crypto";

import type { Checkpoint } from "../src/guild-trade-inventory";

interface Party {
	alice: Page;
	bob: Page;
	sockets: Map<Page, WebSocket>;
}

function field(page: Page, id: string): Locator {
	return page.getByTestId(id);
}
async function click(page: Page, id: string): Promise<void> {
	await field(page, id).click();
}
async function check(pages: Page[], id: string, text: string): Promise<void> {
	for (const page of pages) await expect(field(page, id)).toContainText(text);
}
async function audit(...pages: Page[]): Promise<void> {
	for (const label of ["CONSERVED (OK)", "sword-1: 1", "shield-2: 1", "gem-3: 1", "zoneAssets: 0"])
		await check(pages, "conservation-auditor", label);
}
// Read Chromium's store independently of the page's render state.
function persisted(page: Page): Promise<{ pair: number[]; signatures: number; tombstone?: string; archive?: string }> {
	return page.evaluate(async () => {
		const params = new URLSearchParams(location.search);
		const name = "grid-guild-" + params.get("room") + "-" + params.get("player");
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(name);
			request.onsuccess = (): void => resolve(request.result);
			request.onerror = (): void => reject(request.error);
		});
		try {
			const { channel, checkpoint } = await new Promise<{ channel: DelegatedChannelState; checkpoint: Checkpoint }>(
				(resolve, reject) => {
					const request = db.transaction("replica").objectStore("replica").get("state");
					request.onsuccess = (): void => resolve(request.result);
					request.onerror = (): void => reject(request.error);
				}
			);
			const cert = channel.latestGuildCert;
			if (!cert || !checkpoint.owned.byteLength || !checkpoint.pair.byteLength)
				throw new Error("Incomplete IndexedDB state");
			const proof = checkpoint.progress.archive?.cutProof;
			return {
				pair: Array.from(checkpoint.pair),
				signatures: cert.sealCert.signatures.length,
				tombstone: checkpoint.progress.proof?.nonce,
				archive: proof?.mode === "archived" ? proof.archiveRootSealCert.archiveIndexRoot : undefined,
			};
		} finally {
			db.close();
		}
	});
}
async function reload(page: Page, partition = false): Promise<void> {
	await page.reload();
	await expect(field(page, "storage")).toHaveText("IndexedDB restored · pair & guild certificate verified");
	await check([page], "network", partition ? "Partitioned" : "Connected");
	await audit(page);
}
async function post(page: Page, body: string): Promise<void> {
	await field(page, "message").fill(body);
	await click(page, "post");
}
async function active(pages: Page[], owner: string, assets: string[]): Promise<void> {
	for (const page of pages) await expect(field(page, owner).locator(".active")).toHaveText(assets);
}

const test = base.extend<{ party: Party }>({
	party: async ({ browser }, use) => {
		const room = randomUUID();
		const errors: string[] = [];
		const sockets = new Map<Page, WebSocket>();
		const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
		try {
			const [alice, bob] = await Promise.all(
				contexts.map(async (context, i) => {
					const page = await context.newPage();
					page.on("console", (m) => {
						if (m.type() === "error") errors.push(m.text());
					});
					page.on("pageerror", (e) => errors.push(e.message));
					page.on("websocket", (ws) => {
						if (ws.url().endsWith("/guild-relay/" + room)) sockets.set(page, ws);
					});
					await page.addInitScript(() => {
						new MutationObserver(() => {
							if (document.querySelector("aside.bad,body[data-failed]"))
								console.error("Conservation or session failure");
						}).observe(document, { subtree: true, attributes: true, attributeFilter: ["class", "data-failed"] });
					});
					const player = i === 0 ? "Alice" : "Bob";
					await page.goto(`http://127.0.0.1:${process.env.GRID_PORT}/guild-trade.html?room=${room}&player=${player}`);
					await check([page], "network", "Connected");
					return page;
				})
			);
			expect(sockets.size).toBe(2);
			await audit(alice, bob);
			await use({ alice, bob, sockets });
			await audit(alice, bob);
		} finally {
			await Promise.all(contexts.map((c) => c.close()));
			expect(errors).toEqual([]);
		}
	},
});

test("S1 · guild revocation, stale and retired proofs, durable delegated ACL", async ({ party: { alice, bob } }) => {
	const both = [alice, bob];
	await post(alice, "Gather at the portal");
	await check(both, "messages", "Gather at the portal");
	await post(bob, "Ready");
	await check(both, "messages", "Ready");
	await click(alice, "revoke");
	await check(both, "guild", "Epoch 1 · Creator · Bob revoked");
	async function denied(): Promise<void> {
		await post(bob, "Forbidden");
		await check(both, "result", "Bob · post · author-revoked-or-unauthorized");
		await click(bob, "portal");
		await check(both, "result", "Bob · Dungeon · author-revoked-or-unauthorized");
		await check([bob], "zone", "Town Square");
		for (const page of both) await expect(field(page, "messages")).not.toContainText("Forbidden");
	}
	await denied();
	await click(bob, "stale");
	await check(both, "result", "stale-guild-epoch");
	await click(alice, "rotate");
	await check(both, "guild", "Epoch 2 · 2-of-3 BFT · Bob revoked");
	await click(alice, "retired");
	await check(both, "result", "guild-authority-superseded");
	await Promise.all(both.map((page) => reload(page)));
	await check(both, "guild", "Epoch 2 · 2-of-3 BFT · Bob revoked");
	await check(both, "messages", "Ready");
	for (const page of both) expect((await persisted(page)).signatures).toBe(2);
	await denied();
	await click(bob, "retired");
	await check(both, "result", "guild-authority-superseded");
});

test("S4 + S2 + S3 · both cross mid-swap, recover joint checkpoint and deduplicate", async ({
	party: { alice, bob },
}) => {
	const both = [alice, bob];
	await click(alice, "cell-2-3");
	await check([alice], "coords", "(2, 3)");
	await click(alice, "offer");
	await check(both, "trade-status", "Waiting for Bob");
	await click(bob, "accept");
	await check(both, "trade-status", "both reserved");
	await check(both, "Alice", "sword-1 · locked");
	await check(both, "Bob", "shield-2 · locked");
	await audit(...both);
	const reserved = (await persisted(alice)).pair;
	for (const page of both) {
		const pointer = await field(page, "pointer").innerText();
		await click(page, "portal");
		await check([page], "zone", "Dungeon");
		await expect(field(page, "pointer")).toHaveText(pointer);
		await audit(...both);
	}
	await reload(bob);
	await check(both, "zone", "Dungeon");
	for (const page of both) expect((await persisted(page)).pair).toEqual(reserved);
	await check(both, "trade-status", "both reserved");
	await check(both, "Bob", "shield-2 · locked");
	await click(alice, "sword");
	await check(both, "trade-status", "Swap finalized · duplicate idempotent");
	await active(both, "Alice", ["gem-3", "shield-2"]);
	await active(both, "Bob", ["sword-1"]);
	await audit(...both);
	await reload(alice);
	await active([alice], "Alice", ["gem-3", "shield-2"]);
	await click(alice, "portal");
	await check([alice], "zone", "Town Square");
});

test("I4 · isolated Bob persists tombstone, Alice reclaims, late certificate fails", async ({
	party: { alice, bob, sockets },
}) => {
	const both = [alice, bob];
	await click(alice, "reserve");
	await check(both, "trade-status", "Gem sealed");
	await check(both, "Alice", "gem-3 · locked");
	await audit(...both);
	const ws = sockets.get(bob);
	if (!ws) throw new Error("Missing Bob socket");
	await click(bob, "partition");
	await check([bob], "network", "Partitioned");
	await expect.poll(() => ws.isClosed()).toBe(true);
	await click(bob, "attest");
	await check([bob], "trade-status", "tombstone recorded");
	await reload(bob, true);
	expect(sockets.get(bob)).toBe(ws);
	expect((await persisted(bob)).tombstone).toBe("delayed");
	await check([bob], "trade-status", "tombstone recorded");
	await check([alice], "trade-status", "Gem sealed");
	await expect(field(alice, "abort")).toBeDisabled();
	await audit(...both);
	await click(bob, "partition");
	await check(both, "trade-status", "tombstone recorded");
	expect(sockets.get(bob)).not.toBe(ws);
	await click(alice, "abort");
	await check(both, "trade-status", "gem reclaimed");
	await active(both, "Alice", ["sword-1", "gem-3"]);
	await audit(...both);
	await click(alice, "late");
	await check([bob], "trade-status", "tombstoned-non-redeemed");
	await active(both, "Bob", ["shield-2"]);
});

test("S2 · offline archive delivery, pinned epoch and authenticated redemption after reload", async ({
	party: { alice, bob },
}) => {
	const both = [alice, bob];
	await click(bob, "partition");
	await check([bob], "network", "Partitioned");
	await click(alice, "archive");
	await check([alice], "trade-status", "ROLLBACK_PINNED");
	await expect(field(alice, "prune")).toBeDisabled();
	await expect(field(alice, "proof")).toHaveText(/^archiveIndexRoot · [a-f0-9]{64}$/u);
	await audit(...both);
	await reload(bob, true);
	await reload(alice);
	await check([bob], "trade-status", "Ready");
	await click(bob, "partition");
	await check(both, "trade-status", "ROLLBACK_PINNED");
	await reload(bob);
	await expect(field(bob, "proof")).toHaveText(await field(alice, "proof").innerText());
	const root = (await persisted(bob)).archive;
	expect(root).toMatch(/^[a-f0-9]{64}$/u);
	expect(root).toBe((await persisted(alice)).archive);
	await click(bob, "redeem");
	await check(both, "trade-status", "Archive redeemed");
	await active(both, "Bob", ["shield-2", "gem-3"]);
	await audit(...both);
	await click(alice, "prune");
	await check(both, "trade-status", "compaction unblocked · epoch pruned");
	await reload(alice);
	await active(both, "Alice", ["sword-1"]);
	await active(both, "Bob", ["shield-2", "gem-3"]);
});
