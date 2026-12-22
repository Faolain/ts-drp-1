import { test as base, expect, type Locator, type Page, type WebSocket } from "@playwright/test";
import type { DelegatedChannelState } from "@ts-drp/sharding";
import { randomUUID } from "node:crypto";
import { WebSocket as Relay } from "ws";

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
	for (const label of [
		"Local replica auditor",
		"CONSERVED (OK)",
		"sword-1: 1",
		"shield-2: 1",
		"gem-3: 1",
		"zoneAssets: 0",
	])
		await check(pages, "conservation-auditor", label);
}
// Read Chromium's store independently of the page's render state.
function persisted(page: Page): Promise<{
	acl: NonNullable<DelegatedChannelState["guildAcl"]>;
	aclDigest: string;
	revision: number;
	sessionId: string;
	lastFrame: number[];
	pair: number[];
	signatures: number;
	town: number[];
	epoch?: number;
	tombstone?: string;
	archive?: string;
}> {
	return page.evaluate(async () => {
		const params = new URLSearchParams(location.search);
		const name = "grid-guild-" + params.get("room") + "-" + params.get("player");
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(name);
			request.onsuccess = (): void => resolve(request.result);
			request.onerror = (): void => reject(request.error);
		});
		try {
			const { channel, checkpoint, revision, sessionId, outbox, zones } = await new Promise<{
				channel: DelegatedChannelState;
				checkpoint: Checkpoint;
				revision: number;
				sessionId: string;
				outbox: Uint8Array[];
				zones: Uint8Array[];
			}>((resolve, reject) => {
				const request = db.transaction("replica").objectStore("replica").get("state");
				request.onsuccess = (): void => resolve(request.result);
				request.onerror = (): void => reject(request.error);
			});
			const cert = channel.latestGuildCert;
			if (!cert || !channel.guildAcl || !checkpoint.owned.byteLength || !checkpoint.pair.byteLength)
				throw new Error("Incomplete IndexedDB state");
			const proof = checkpoint.progress.archive?.cutProof;
			return {
				revision,
				sessionId,
				acl: channel.guildAcl,
				aclDigest: cert.aclDigest,
				town: Array.from(zones[0]),
				lastFrame: Array.from(outbox.at(-1) ?? []),
				epoch: checkpoint.progress.archive?.epoch,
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
					context.on("page", (page) => {
						page.on("console", (m) => {
							if (m.type() === "error") errors.push(m.text());
						});
						page.on("pageerror", (e) => errors.push(e.message));
						page.on("websocket", (ws) => {
							if (ws.url().includes("/guild-relay/")) sockets.set(page, ws);
						});
					});
					await context.addInitScript(() => {
						new MutationObserver(() => {
							if (document.querySelector("aside.bad,body[data-failed]"))
								console.error("Conservation or session failure");
						}).observe(document, { subtree: true, attributes: true, attributeFilter: ["class", "data-failed"] });
					});
					const page = await context.newPage();
					const player = i === 0 ? "Alice" : "Bob";
					await page.goto(`http://127.0.0.1:${process.env.GRID_PORT}/guild-trade.html?room=${room}&player=${player}`);
					await check([page], "network", "Connected");
					return page;
				})
			);
			expect(sockets.size).toBe(2);
			await check([alice, bob], "conservation-auditor", "Peer digest matches");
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
	const epoch = (await persisted(alice)).epoch;
	expect(epoch).toBeDefined();
	for (const page of both) {
		const state = await sourceInventory(page);
		expect(state.cuts.map((c) => c.seal.epoch)).toContain(epoch);
		expect(state.escrows.map((e) => e.record.reserveEpoch)).toContain(epoch);
	}
	await click(alice, "prune");
	await check(both, "trade-status", "compaction unblocked · epoch pruned");
	await reload(alice);
	for (const page of both) {
		const state = await sourceInventory(page);
		expect(state.cuts.map((c) => c.seal.epoch)).not.toContain(epoch);
		expect(state.escrows.map((e) => e.record.reserveEpoch)).not.toContain(epoch);
		expect(state.pruned).toContainEqual({ nonce: "archived", finalizedAssetId: "gem-3" });
	}
	await active(both, "Alice", ["sword-1"]);
	await active(both, "Bob", ["shield-2", "gem-3"]);
});

interface SourceInventory {
	cuts: { seal: { epoch: number } }[];
	escrows: { record: { reserveEpoch: number } }[];
	pruned: { nonce: string; finalizedAssetId: string | null }[];
}

async function sourceInventory(page: Page): Promise<SourceInventory> {
	const { decodeCanonical } = await import("@ts-drp/canonical");
	const { pair } = decodeCanonical(Uint8Array.from((await persisted(page)).pair)) as { pair: Uint8Array[] };
	return (decodeCanonical(pair[0]) as { state: SourceInventory }).state;
}

test("H1 · partitioned duplicate Alice cannot roll back a settled pair", async ({ party: { alice, bob } }) => {
	const stale = await alice.context().newPage();
	await stale.goto(alice.url());
	await check([stale], "network", "Connected");
	await click(stale, "partition");
	await check([stale], "network", "Partitioned");
	const before = await persisted(stale);
	const both = [alice, bob];
	await click(alice, "offer");
	await check(both, "trade-status", "Waiting for Bob");
	await click(bob, "accept");
	await check(both, "trade-status", "both reserved");
	await click(alice, "sword");
	await check(both, "trade-status", "Swap finalized");
	await check(both, "conservation-auditor", "Peer digest matches");
	const settled = await persisted(alice);
	expect(settled.revision).toBeGreaterThan(before.revision);
	await click(stale, "cell-3-3");
	await check([stale], "network", "stale-tab · Reload required");
	expect(await persisted(stale)).toEqual(settled);
	await reload(alice);
	await active(both, "Alice", ["gem-3", "shield-2"]);
	await active(both, "Bob", ["sword-1"]);
	for (const page of both) expect((await persisted(page)).pair).toEqual(settled.pair);
});

test("H2 · Alice orders revocation before Bob's disconnected post and crossing", async ({ party: { alice, bob } }) => {
	const both = [alice, bob];
	await click(bob, "partition");
	await check([bob], "network", "Partitioned");
	await click(alice, "revoke");
	await check([alice], "guild", "Bob revoked");
	await post(bob, "Forbidden");
	await check([bob], "result", "post · awaiting Alice");
	await click(bob, "portal");
	await check([bob], "result", "portal · awaiting Alice");
	await reload(bob, true);
	await click(bob, "partition");
	await check(both, "result", "Bob · Dungeon · author-revoked-or-unauthorized");
	async function converged(): Promise<void> {
		await check(both, "guild", "Epoch 1 · Creator · Bob revoked");
		await check(both, "zone", "Town Square");
		for (const page of both) {
			await expect(field(page, "cell-4-2").locator(".bob")).toHaveText("B");
			await expect(field(page, "messages")).not.toContainText("Forbidden");
		}
	}
	await converged();
	await Promise.all(both.map((page) => reload(page)));
	await converged();
});

// Send through the same origin-checked relay as the tabs, without bypassing authentication.
async function inject(page: Page, bytes: Uint8Array): Promise<void> {
	const url = new URL(page.url());
	const wire = new Relay("ws://" + url.host + "/guild-relay/" + url.searchParams.get("room"), { origin: url.origin });
	await new Promise<void>((resolve, reject) => {
		wire.on("error", reject);
		wire.on("open", () => wire.send(bytes, (error) => (error ? reject(error) : resolve())));
	});
	wire.close();
}

async function signed(body: unknown, seed: number): Promise<Uint8Array> {
	const { encodeCanonical } = await import("@ts-drp/canonical");
	const { signDomainPayload } = await import("@ts-drp/sharding");
	return encodeCanonical({ body, signature: signDomainPayload("grid/relay/v1", body, new Uint8Array(32).fill(seed)) });
}

test("M4 · both replicas reject a signed (100, 100) move and reload safely", async ({ party: { alice, bob } }) => {
	const both = [alice, bob];
	const { decodeCanonical } = await import("@ts-drp/canonical");
	await click(bob, "partition");
	await check([bob], "network", "Partitioned");
	await click(bob, "cell-1-1");
	await check([bob], "result", "move · awaiting Alice");
	const { body } = decodeCanonical(Uint8Array.from((await persisted(bob)).lastFrame)) as {
		body: { message: { event: { kind: string; pos: { x: number; y: number } } } };
	};
	expect(body.message.event.kind).toBe("move");
	body.message.event.pos = { x: 100, y: 100 };
	await inject(bob, await signed(body, 2));
	await check([alice], "result", "Bob · move · out-of-range");
	await click(bob, "partition");
	await check(both, "result", "Bob · move · out-of-range");
	for (const page of both) {
		await expect(field(page, "cell-4-2").locator(".bob")).toHaveText("B");
		await reload(page);
		await expect(field(page, "cell-4-2").locator(".bob")).toHaveText("B");
	}
	await click(alice, "cell-0-0");
	for (const page of both) await expect(field(page, "cell-0-0").locator(".alice")).toHaveText("A");
	await click(bob, "cell-5-4");
	for (const page of both) await expect(field(page, "cell-5-4").locator(".bob")).toHaveText("B");
});

test("M5 · unsigned garbage reaches both browsers without stopping either", async ({
	party: { alice, bob, sockets },
}) => {
	const both = [alice, bob];
	for (const bytes of [Uint8Array.of(0xff), Uint8Array.of(0xa0)]) {
		const received = both.map((page) => {
			const ws = sockets.get(page);
			if (!ws) throw new Error("Missing socket");
			return ws.waitForEvent(
				"framereceived",
				(frame) => typeof frame.payload !== "string" && frame.payload.equals(bytes)
			);
		});
		await inject(alice, bytes);
		await Promise.all(received);
	}
	await post(alice, "Still connected");
	await check(both, "messages", "Still connected");
	await post(bob, "Confirmed");
	await check(both, "messages", "Confirmed");
});

test("M7 · a valid relay signature cannot redeem a tampered TransferCert", async ({ party: { alice, bob } }) => {
	const { decodeCanonical } = await import("@ts-drp/canonical");
	await click(alice, "partition");
	await check([alice], "network", "Partitioned");
	await click(alice, "archive");
	await check([alice], "trade-status", "ROLLBACK_PINNED");
	const original = await persisted(bob);
	const { body } = decodeCanonical(Uint8Array.from((await persisted(alice)).lastFrame)) as {
		body: { message: { event: { cert: { kind: string; reservation: { assetId: string } } } } };
	};
	const cert = body.message.event.cert;
	expect(cert.kind).toBe("ts-drp-transfer-cert");
	expect(cert.reservation.assetId).toBe("gem-3");
	cert.reservation.assetId = "sword-1";
	await inject(alice, await signed(body, 1));
	await check([bob], "trade-status", "Rejected TransferCert");
	await expect(field(bob, "redeem")).toBeDisabled();
	await active([bob], "Bob", ["shield-2"]);
	expect(await persisted(bob)).toEqual(original);
	await reload(bob);
	await check([bob], "trade-status", "Ready");
	await click(alice, "partition");
	await check([bob], "trade-status", "ROLLBACK_PINNED");
	await expect(field(bob, "redeem")).toBeEnabled();
});

type Edit =
	| "clear"
	| "forgetMessages"
	| "restore"
	| { acl: DelegatedChannelState["guildAcl"]; aclBytes: number[]; digest: string }
	| { town: number[] };
async function editStore(page: Page, edit: Edit): Promise<void> {
	await page.evaluate(async (change) => {
		const params = new URLSearchParams(location.search);
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open("grid-guild-" + params.get("room") + "-" + params.get("player"));
			req.onsuccess = (): void => resolve(req.result);
			req.onerror = (): void => reject(req.error);
		});
		try {
			await new Promise<void>((resolve, reject) => {
				const tx = db.transaction("replica", "readwrite");
				tx.oncomplete = (): void => resolve();
				tx.onabort = (): void => reject(tx.error);
				const store = tx.objectStore("replica");
				if (change === "clear") {
					store.clear();
					return;
				}
				const read = store.get(change === "restore" ? "backup" : "state");
				read.onsuccess = (): void => {
					const state = read.result as { channel: DelegatedChannelState; zones: Uint8Array[] };
					if (change !== "restore") store.put(state, "backup");
					if (change === "forgetMessages") state.channel = { ...state.channel, messages: [] };
					else if (typeof change === "object") {
						if ("town" in change) state.zones[0] = Uint8Array.from(change.town);
						else {
							const cert = state.channel.latestGuildCert;
							if (!cert) throw new Error("Missing certificate");
							state.channel = {
								...state.channel,
								guildAcl: change.acl,
								guildAclDigest: change.digest,
								latestGuildCert: {
									...cert,
									exactCanonicalAclBytes: Uint8Array.from(change.aclBytes),
									aclDigest: change.digest,
								},
							};
						}
					}
					store.put(state, "state");
				};
			});
		} finally {
			db.close();
		}
	}, edit);
}

test("M6 · clearing a peer DB surfaces a reset before sequence deduplication", async ({ party: { alice, bob } }) => {
	await post(bob, "Before reset");
	await check([alice, bob], "messages", "Before reset");
	const original = await persisted(bob);
	await reload(bob);
	expect((await persisted(bob)).sessionId).toBe(original.sessionId);
	await editStore(bob, "clear");
	await bob.reload();
	await check([bob], "network", "Connected");
	expect((await persisted(bob)).sessionId).not.toBe(original.sessionId);
	await check([alice], "network", "peer reset");
	await expect(field(alice, "offer")).toBeDisabled();
	await check([alice], "messages", "Before reset");
});

test("H2 · digest mismatch repairs Bob even when sequence numbers agree", async ({ party: { alice, bob } }) => {
	await post(alice, "Canonical message");
	await check([alice, bob], "messages", "Canonical message");
	await click(bob, "partition");
	await check([bob], "network", "Partitioned");
	await editStore(bob, "forgetMessages");
	await reload(bob, true);
	await expect(field(bob, "messages")).toBeEmpty();
	await click(bob, "partition");
	await check([bob], "result", "Synced with Alice");
	await check([bob], "messages", "Canonical message");
	await reload(bob);
	await check([bob], "messages", "Canonical message");
});

test("M7 · changed GuildStateCert ACL and digest fail closed without a valid seal", async ({
	party: { alice, bob, sockets },
}) => {
	const { encodeCanonicalGuildAclSnapshot } = await import("@ts-drp/sharding");
	const initial = await persisted(bob);
	await click(alice, "revoke");
	await check([alice, bob], "guild", "Bob revoked");
	const revoked = await persisted(bob);
	const changed = encodeCanonicalGuildAclSnapshot({ ...revoked.acl, members: initial.acl.members });
	expect(changed.aclDigest).not.toBe(revoked.aclDigest);
	await editStore(bob, {
		acl: changed.acl,
		aclBytes: Array.from(changed.exactCanonicalAclBytes),
		digest: changed.aclDigest,
	});
	const previous = sockets.get(bob);
	await bob.reload();
	await check([bob], "network", "Restore rejected");
	await expect(field(bob, "storage")).toHaveText("guild-cert-state-invalid:guild-seal-acl-digest-mismatch");
	await expect(field(bob, "post")).toBeDisabled();
	expect(sockets.get(bob)).toBe(previous);
	await editStore(bob, "restore");
	await reload(bob);
	await check([bob], "guild", "Bob revoked");
});

test("L3 · static hosts enter offline preview without attempting a socket", async ({ party: { alice, sockets } }) => {
	const preview = await alice.context().newPage();
	let probes = 0;
	await preview.route("**/guild-relay/*", async (route) => {
		probes++;
		await route.fulfill({ status: 200, body: "" });
	});
	await preview.goto(alice.url().replace(/room=[^&]+/u, "room=" + randomUUID()));
	await check([preview], "network", "Relay unavailable (offline preview)");
	await click(preview, "cell-0-0");
	await check([preview], "coords", "(0, 0)");
	await audit(preview);
	expect(probes).toBe(1);
	expect(sockets.has(preview)).toBe(false);
});

test("M4 · restore refuses an out-of-board position before rendering the map", async ({ party: { bob } }) => {
	const { decodeCanonical, encodeCanonical } = await import("@ts-drp/canonical");
	const zone = decodeCanonical(Uint8Array.from((await persisted(bob)).town)) as {
		playerPositions: [string, { x: number; y: number }][];
	};
	zone.playerPositions[0][1].x = 6;
	await editStore(bob, { town: Array.from(encodeCanonical(zone)) });
	await bob.reload();
	await check([bob], "network", "Restore rejected");
	await check([bob], "storage", "Invalid player position");
	await expect(field(bob, "portal")).toBeDisabled();
	await editStore(bob, "restore");
	await reload(bob);
});
